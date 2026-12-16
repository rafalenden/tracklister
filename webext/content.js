// Tracklister content script.
// On a SoundCloud track page it locates the track's HLS stream, picks short
// slices spread across the whole set, and asks the native app extension to
// identify each slice with ShazamKit. Nothing is played.
(() => {
  'use strict';

  const ext = globalThis.browser ?? globalThis.chrome;

  const CFG = {
    step: 30, // seconds between samples
    window: 12, // seconds of audio per sample (Shazam's maximum query length)
    autoMinDuration: 10 * 60, // auto-scan tracks at least this long
    concurrency: 6, // slices identified at once
    blend: 150, // seconds a song may play underneath another before Shazam names it
    lead: 40, // a song heard within this many seconds of its beginning was played from there
    cachePrefix: 'tl1:',
  };

  // First path segments that are never a user profile.
  const RESERVED = new Set([
    'you', 'discover', 'stream', 'search', 'upload', 'settings', 'messages',
    'notifications', 'charts', 'people', 'pages', 'jobs', 'imprint', 'feed',
    'library', 'mobile', 'pro', 'tags', 'stations', 'logout', 'signin',
    'connect', 'creators', 'getstarted', 'premium', 'go', 'checkout', 'home',
    'terms-of-use', 'community-guidelines', 'press', 'directory', 'popular',
  ]);
  const PROFILE_TABS = new Set([
    'sets', 'tracks', 'albums', 'reposts', 'likes', 'followers', 'following',
    'popular-tracks', 'comments', 'toptracks', 'stats', 'recommended',
  ]);

  let runId = 0;
  let current = null; // { track, state }

  // ---------------------------------------------------------------- helpers

  const fmtTime = (sec) => {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  };

  const looksLikeTrackPath = (pathname) => {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length < 2 || parts.length > 3) return false;
    if (RESERVED.has(parts[0]) || PROFILE_TABS.has(parts[1])) return false;
    return parts.length === 2 || parts[2].startsWith('s-');
  };

  const getCookie = (name) => {
    const hit = document.cookie.split('; ').find((c) => c.startsWith(name + '='));
    return hit ? decodeURIComponent(hit.slice(name.length + 1)) : null;
  };

  // ------------------------------------------------------- SoundCloud access

  async function loadHydration(url) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`Could not load the track page (HTTP ${res.status})`);
    const html = await res.text();
    const m = html.match(/window\.__sc_hydration\s*=\s*(\[[\s\S]*?\]);\s*<\/script>/);
    if (!m) return [];
    try {
      return JSON.parse(m[1]);
    } catch {
      return [];
    }
  }

  function clientIdFromPage(hydration) {
    const fromHydration = hydration.find((h) => h.hydratable === 'apiClient')?.data?.id;
    if (fromHydration) return fromHydration;
    // Fall back to the id the page itself is already using for its API calls.
    for (const e of performance.getEntriesByType('resource')) {
      if (!e.name.includes('api-v2.soundcloud.com')) continue;
      const id = new URL(e.name).searchParams.get('client_id');
      if (id) return id;
    }
    return null;
  }

  // Note 'audio/mpegurl' (the adaptive abr_sq preset) is not MP3.
  const isMp3 = (mime) => /^audio\/mpeg\s*(;|$)/.test(mime ?? '');

  function pickTranscoding(track) {
    const list = (track.media?.transcodings ?? []).filter((t) => t.format?.protocol === 'hls');
    const rank = (t) => {
      const mime = t.format?.mime_type ?? '';
      if (isMp3(mime)) return 0;
      if (mime.startsWith('audio/mp4')) return 1;
      return 9; // Opus in Ogg etc. cannot be decoded natively
    };
    const usable = list.filter((t) => rank(t) < 9).sort((a, b) => rank(a) - rank(b));
    return usable[0] ?? null;
  }

  function parsePlaylist(text, baseUrl) {
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    let init = null;
    let encrypted = false;
    let variant = null;
    const segments = [];
    let dur = null;
    let start = 0;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('#EXT-X-STREAM-INF')) {
        variant = new URL(lines[i + 1], baseUrl).href;
        break;
      } else if (l.startsWith('#EXT-X-MAP')) {
        const uri = l.match(/URI="([^"]+)"/)?.[1];
        if (uri) init = new URL(uri, baseUrl).href;
      } else if (l.startsWith('#EXT-X-KEY') && !/METHOD=NONE/.test(l)) {
        encrypted = true;
      } else if (l.startsWith('#EXTINF:')) {
        dur = parseFloat(l.slice(8));
      } else if (l && !l.startsWith('#') && dur != null) {
        segments.push({ url: new URL(l, baseUrl).href, start, duration: dur });
        start += dur;
        dur = null;
      }
    }
    return { variant, init, encrypted, segments, duration: start };
  }

  async function resolvePlaylist(track, clientId) {
    const tr = pickTranscoding(track);
    if (!tr) throw new Error('This track has no stream that can be analysed (only DRM-protected or Opus streams).');
    const u = new URL(tr.url);
    u.searchParams.set('client_id', clientId);
    if (track.track_authorization) u.searchParams.set('track_authorization', track.track_authorization);
    const headers = {};
    const token = getCookie('oauth_token');
    if (token) headers.Authorization = `OAuth ${token}`;
    const res = await fetch(u, { headers });
    if (!res.ok) throw new Error(`SoundCloud refused the stream request (HTTP ${res.status})`);
    let playlistUrl = (await res.json()).url;
    for (let hop = 0; hop < 2; hop++) {
      const pres = await fetch(playlistUrl);
      if (!pres.ok) throw new Error(`Could not load the stream playlist (HTTP ${pres.status})`);
      const pl = parsePlaylist(await pres.text(), playlistUrl);
      if (pl.variant) {
        playlistUrl = pl.variant;
        continue;
      }
      if (pl.encrypted) throw new Error('This stream is encrypted and cannot be analysed.');
      if (!pl.segments.length) throw new Error('The stream playlist is empty.');
      pl.ext = isMp3(tr.format.mime_type) ? 'mp3' : 'mp4';
      pl.snipped = !!tr.snipped;
      return pl;
    }
    throw new Error('Unexpected stream playlist layout.');
  }

  // Some tracklists have a line the wrong way round ("Title - Artist"). The
  // upload's own title, when it reads "Artist - Title", tells.
  function namesFor(listed, uploadTitle) {
    const m = (uploadTitle ?? '').match(/^(.+?) [-–—] (.+)$/);
    const within = (name, text) => wordsOf(name).every((w) => hasWord(wordsOf(text), w));
    const swapped = m && within(listed.title, m[1]) && within(listed.artist, m[2]);
    return swapped ? { artist: listed.title, title: listed.artist } : { artist: listed.artist, title: listed.title };
  }

  // Uploads on SoundCloud that may be the song on a tracklist line. The audio
  // decides in the end, so this only has to keep the list short.
  async function searchOriginals(listed, setId, clientId) {
    const words = wordsOf(`${listed.artist} ${listed.title}`);
    const u = new URL('https://api-v2.soundcloud.com/search/tracks');
    u.searchParams.set('q', `${listed.artist} ${listed.title}`.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim());
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('limit', '10');
    const res = await fetch(u);
    if (!res.ok) return [];
    const found = (await res.json()).collection ?? [];
    return found
      .filter((t) => t.id !== setId && t.duration > 45e3 && t.duration < 12 * 60e3)
      .filter((t) => isListedAs(listed, { artist: t.user?.username, title: t.title }) ||
        words.every((w) => hasWord(wordsOf(`${t.user?.username} ${t.title} ${t.permalink ?? ''}`), w)))
      .slice(0, 3);
  }

  // ----------------------------------------------------------- sample plan

  // One sample per `step` seconds, snapped to a segment boundary so no audio
  // has to be downloaded just to be skipped.
  function planSamples(pl) {
    const idxs = [];
    let next = Math.min(10, pl.duration / 2);
    pl.segments.forEach((seg, i) => {
      if (seg.start + seg.duration > next && seg.start + CFG.window / 2 < pl.duration) {
        idxs.push(i);
        next = Math.max(next + CFG.step, seg.start + CFG.step);
      }
    });
    // Coarse-to-fine order: the whole set gets an outline first, then detail.
    const order = [];
    for (const [mod, rem] of [[4, 0], [4, 2], [2, 1]]) {
      idxs.forEach((segIdx, k) => {
        if (k % mod === rem) order.push(segIdx);
      });
    }
    return order;
  }

  function sliceFor(pl, segIdx) {
    const urls = [];
    let covered = 0;
    for (let i = segIdx; i < pl.segments.length && covered < CFG.window && urls.length < 12; i++) {
      urls.push(pl.segments[i].url);
      covered += pl.segments[i].duration;
    }
    return { time: pl.segments[segIdx].start, segments: urls };
  }

  // ------------------------------------------------------------- tracklist

  // Shazam returns a different id for each release of the same recording, so
  // songs are told apart by artist and title instead. Only letters and digits
  // count, because "En:vy" and "Envy" are the same artist.
  const plain = (text) =>
    (text ?? '').normalize('NFD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') || (text ?? '').trim().toLowerCase();
  const keyOf = (m) => `${plain(m.artist)}|${plain(m.title)}`;

  // Shazam also says where in the song a sample sits. Two samples of a song
  // that is really playing move through it in step with the set (allowing for
  // the tempo it was recognised at); wrong guesses land on random positions.
  function inStep(a, b) {
    if (a.time > b.time) [a, b] = [b, a];
    const passed = b.time - a.time;
    const moved = b.match.matchOffset - a.match.matchOffset;
    return passed > 0 && passed <= 120 && Math.abs(moved - passed / (b.rate ?? a.rate ?? 1)) <= passed * 0.12 + 1;
  }

  // How a song moves through the set: when its very beginning played (or would
  // have, if it was started partway through) and its speed. Two samples in step
  // tell precisely; otherwise it is the tempo the first one was recognised at.
  function courseOf(samples) {
    let a = samples[0];
    let b = null;
    for (const x of samples) {
      b = samples.findLast((y) => y.time > x.time && inStep(x, y));
      if (b) {
        a = x;
        break;
      }
    }
    const offset = Number.isFinite(a.match.matchOffset) ? a.match.matchOffset : 0;
    const speed = b ? (b.match.matchOffset - offset) / (b.time - a.time) : 1 / (a.rate ?? 1);
    return { begin: a.time - Math.max(0, offset) / speed, speed };
  }

  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };

  // Tempo of a song in beats per minute: `own` at its normal speed and `played`
  // as it plays in the set. What is measured is the latter; how fast its
  // samples move through the song tells the former. Unless that is known
  // (`exact`), `own` can be a few percent off.
  function tempoOf(samples) {
    // Underneath another song, that one's beat is measured.
    const own = samples.filter((s) => !s.under);
    // Single measurements can be off, usually by a factor of two or during a
    // transition, so the one most samples agree on counts.
    const tempos = own.map((s) => s.bpm).filter((x) => x > 0);
    const groups = tempos.map((x) => tempos.filter((y) => Math.abs(y / x - 1) <= 0.02));
    if (!groups.length) return null;
    const played = median(groups.reduce((a, b) => (b.length > a.length ? b : a)));
    const speeds = own.flatMap((a) =>
      own.filter((b) => b.time > a.time && inStep(a, b)).map((b) => (b.match.matchOffset - a.match.matchOffset) / (b.time - a.time))
    );
    const speed = speeds.length ? median(speeds) : 1 / (own[0].rate ?? 1);
    return { own: played / speed, played, exact: speeds.length > 0 };
  }

  function buildTracklist(samples) {
    const sorted = samples.filter((s) => s.match).sort((a, b) => a.time - b.time);
    const sameSong = new Map();
    for (const s of sorted) {
      const key = keyOf(s.match);
      if (!sameSong.has(key)) sameSong.set(key, []);
      sameSong.get(key).push(s);
    }
    const entries = [];
    // Samples from underneath another song come last and only extend the entry
    // their song already has.
    for (const s of [...sorted.filter((x) => !x.under), ...sorted.filter((x) => x.under)]) {
      const key = keyOf(s.match);
      // A weak match (named at one tempo only) needs support: the song is
      // clearly heard elsewhere, or another weak match is in step with it.
      if (s.weak && !sameSong.get(key).some((o) => !o.weak || inStep(o, s))) continue;
      // Tolerate a couple of foreign hits in between (transitions, misfires),
      // and any number while the song just plays on.
      const recent = (!s.under && entries.slice(-3).find((e) => e.key === key)) ||
        entries.findLast((e) => e.key === key && e.samples.some((o) => inStep(o, s))) ||
        (s.under && entries.find((e) => e.key === key));
      if (recent) {
        recent.hits += 1;
        recent.first = Math.min(recent.first, s.time);
        recent.last = Math.max(recent.last, s.time);
        recent.samples.push(s);
        if (s.under) recent.samples.sort((a, b) => a.time - b.time);
      } else {
        entries.push({ key, match: s.match, start: s.time, first: s.time, last: s.time, hits: 1, samples: [s] });
      }
    }
    for (const e of entries) {
      e.sure = e.hits > 2 || e.samples.some((a, i) => e.samples.some((b, k) => k > i && inStep(a, b)));
      e.tempo = tempoOf(e.samples);
      // Shazam's own match has more links than one made from an upload.
      const named = e.samples.find((s) => !s.original)?.match;
      const soundcloudURL = e.samples.find((s) => s.match.soundcloudURL)?.match.soundcloudURL;
      if (named) e.match = { ...named, ...(soundcloudURL && { soundcloudURL }) };
      // Samples can name different releases of a song, not all with a cover.
      const artworkURL = e.match.artworkURL ?? e.samples.find((s) => s.match.artworkURL)?.match.artworkURL;
      if (artworkURL) e.match = { ...e.match, artworkURL };
    }
    const kept = entries.filter(
      (e) =>
        e.sure ||
        // Doubtful, and the samples next to it did not back it up.
        (!e.samples.every((s) => s.checked || s.extra) &&
          // Doubtful, in the middle of a song that was heard both before and
          // after it: almost always a wrong guess.
          !entries.some((o) => o.hits > 1 && o !== e && o.first < e.first && o.last > e.last))
    );
    // Shazam names the louder song, so one that is mixed in is caught late and
    // its start has to be back-dated. Only songs in the list count as the one
    // before it, not guesses left out above, nor one that was still underneath.
    for (const e of kept) {
      let before = 0;
      for (const o of kept) {
        if (o !== e) for (const s of o.samples) if (!s.under && s.time < e.first) before = Math.max(before, s.time);
      }
      const { begin } = courseOf(e.samples);
      // Far into the song, it may as well have been started partway through: then
      // it counts from where it was heard underneath the previous one, if it was
      // compared with its own upload, or else from where that one was last heard.
      const compared = e.samples.some((s) => s.original && s.time <= e.first + 1);
      const start = e.sure && e.first - begin <= CFG.lead ? begin : compared ? e.first : Math.max(before, begin);
      e.start = Math.min(e.first, Math.max(0, start));
    }
    return kept.sort((a, b) => a.start - b.start || a.first - b.first);
  }

  // ------------------------------------------------- tracklist in the text

  // Punctuation inside a word does not split it: "L.F.T." is "LFT", "En:vy" is "Envy".
  const wordsOf = (text) =>
    (text ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/(?<=[\p{L}\p{N}])[.:'’](?=[\p{L}\p{N}])/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

  // Equal, or one typo apart ("djit" and "Dijit").
  function sameWord(a, b) {
    if (a === b) return true;
    if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    const rest = (x, skip) => x.slice(i + skip);
    return rest(a, 1) === rest(b, 1) || rest(a, 1) === rest(b, 0) || rest(a, 0) === rest(b, 1);
  }
  const hasWord = (words, word) => words.some((w) => sameWord(w, word));

  // The "Artist - Title" lines of a description, or [] if it has no tracklist.
  function listedSongs(description) {
    const songs = [];
    for (const raw of (description ?? '').split(/\r?\n/)) {
      const line = raw
        .replace(/(^|\s)@[\w-]+/g, '$1') // mentions
        .replace(/^\s*(\d{1,3}\s*[.)]\s*)?([[(]?\d{1,2}(:\d{2}){1,2}[\])]?)?[\s\-–—|]*/, '') // "12." and "[1:02:03]"
        .replace(/\s+/g, ' ')
        .trim();
      const m = line.match(/^(.+?) [-–—] (.+)$/);
      if (m && line.length <= 150 && wordsOf(m[1]).length && wordsOf(m[2]).length) songs.push({ artist: m[1], title: m[2] });
    }
    return songs.length >= 3 ? songs : [];
  }

  // Whether a recognised song is the one written on a line. Names are rarely
  // spelled the same, so the title has to fit and one artist word is enough.
  function isListedAs(listed, match) {
    const line = wordsOf(`${listed.artist} ${listed.title}`);
    const bare = (title) => wordsOf((title ?? '').replace(/[([].*?[)\]]/g, ' '));
    const name = wordsOf(`${match.artist} ${match.title}`);
    const fits = (words, within) => words.length > 0 && words.every((w) => hasWord(within, w));
    return (
      (fits(bare(match.title), line) || fits(bare(listed.title), wordsOf(match.title))) &&
      wordsOf(listed.artist).some((w) => hasWord(name, w))
    );
  }

  // ---------------------------------------------------------------- covers

  // Shazam has no cover for some songs that Apple's iTunes catalogue does have
  // one for. Returns null when it has none either, and throws when it does not
  // answer (it allows about 20 searches a minute).
  async function findCover({ artist, title }) {
    const bare = (text) => wordsOf((text ?? '').replace(/[([].*?[)\]]/g, ' '));
    const within = (a, b) => a.length > 0 && a.every((w) => hasWord(b, w));
    const same = (a, b) => within(a, b) && within(b, a);
    if (!bare(title).length || !wordsOf(artist).length) return null;
    const u = new URL('https://itunes.apple.com/search');
    u.searchParams.set('term', [...wordsOf(artist), ...bare(title)].join(' '));
    u.searchParams.set('entity', 'song');
    u.searchParams.set('limit', '10');
    const res = await fetch(u, { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!res.ok) throw new Error(`iTunes answered HTTP ${res.status}`);
    // A wrong cover is worse than none, so the whole title has to fit. Artists
    // may be written in part ("Rhodes Kids" and "The Rhodes Kids").
    const found = ((await res.json()).results ?? []).filter((x) => {
      const [a, b] = [wordsOf(artist), wordsOf(x.artistName)];
      return x.artworkUrl100 && same(bare(title), bare(x.trackName)) && (within(a, b) || within(b, a));
    });
    const best = found.find((x) => same(wordsOf(title), wordsOf(x.trackName))) ?? found[0];
    return best?.artworkUrl100 ?? null;
  }

  // -------------------------------------------------------------------- UI

  // Brand glyphs from Simple Icons (CC0), 24x24 path data.
  const ICONS = {
      "Apple Music": "M23.994 6.124a9.23 9.23 0 00-.24-2.19c-.317-1.31-1.062-2.31-2.18-3.043a5.022 5.022 0 00-1.877-.726 10.496 10.496 0 00-1.564-.15c-.04-.003-.083-.01-.124-.013H5.986c-.152.01-.303.017-.455.026-.747.043-1.49.123-2.193.4-1.336.53-2.3 1.452-2.865 2.78-.192.448-.292.925-.363 1.408-.056.392-.088.785-.1 1.18 0 .032-.007.062-.01.093v12.223c.01.14.017.283.027.424.05.815.154 1.624.497 2.373.65 1.42 1.738 2.353 3.234 2.801.42.127.856.187 1.293.228.555.053 1.11.06 1.667.06h11.03a12.5 12.5 0 001.57-.1c.822-.106 1.596-.35 2.295-.81a5.046 5.046 0 001.88-2.207c.186-.42.293-.87.37-1.324.113-.675.138-1.358.137-2.04-.002-3.8 0-7.595-.003-11.393zm-6.423 3.99v5.712c0 .417-.058.827-.244 1.206-.29.59-.76.962-1.388 1.14-.35.1-.706.157-1.07.173-.95.045-1.773-.6-1.943-1.536a1.88 1.88 0 011.038-2.022c.323-.16.67-.25 1.018-.324.378-.082.758-.153 1.134-.24.274-.063.457-.23.51-.516a.904.904 0 00.02-.193c0-1.815 0-3.63-.002-5.443a.725.725 0 00-.026-.185c-.04-.15-.15-.243-.304-.234-.16.01-.318.035-.475.066-.76.15-1.52.303-2.28.456l-2.325.47-1.374.278c-.016.003-.032.01-.048.013-.277.077-.377.203-.39.49-.002.042 0 .086 0 .13-.002 2.602 0 5.204-.003 7.805 0 .42-.047.836-.215 1.227-.278.64-.77 1.04-1.434 1.233-.35.1-.71.16-1.075.172-.96.036-1.755-.6-1.92-1.544-.14-.812.23-1.685 1.154-2.075.357-.15.73-.232 1.108-.31.287-.06.575-.116.86-.177.383-.083.583-.323.6-.714v-.15c0-2.96 0-5.922.002-8.882 0-.123.013-.25.042-.37.07-.285.273-.448.546-.518.255-.066.515-.112.774-.165.733-.15 1.466-.296 2.2-.444l2.27-.46c.67-.134 1.34-.27 2.01-.403.22-.043.442-.088.663-.106.31-.025.523.17.554.482.008.073.012.148.012.223.002 1.91.002 3.822 0 5.732z",
      "Shazam": "M12 0C5.373 0-.001 5.371-.001 12c0 6.625 5.374 12 12.001 12s12-5.375 12-12c0-6.629-5.373-12-12-12M9.872 16.736c-1.287 0-2.573-.426-3.561-1.281-1.214-1.049-1.934-2.479-2.029-4.024-.09-1.499.42-2.944 1.436-4.067C6.86 6.101 8.907 4.139 8.993 4.055c.555-.532 1.435-.511 1.966.045.53.557.512 1.439-.044 1.971-.021.02-2.061 1.976-3.137 3.164-.508.564-.764 1.283-.719 2.027.049.789.428 1.529 1.07 2.086.844.73 2.51.891 3.553-.043.619-.559 1.372-1.377 1.38-1.386.52-.567 1.4-.603 1.965-.081.565.52.603 1.402.083 1.969-.035.035-.852.924-1.572 1.572-1.005.902-2.336 1.357-3.666 1.357m8.41-.099c-1.143 1.262-3.189 3.225-3.276 3.309-.27.256-.615.385-.96.385-.368 0-.732-.145-1.006-.43-.531-.559-.512-1.439.044-1.971.021-.02 2.063-1.977 3.137-3.166.508-.563.764-1.283.719-2.027-.048-.789-.428-1.529-1.07-2.084-.844-.73-2.51-.893-3.552.044-.621.556-1.373 1.376-1.38 1.384-.521.566-1.399.604-1.966.084-.564-.521-.604-1.404-.082-1.971.034-.037.85-.926 1.571-1.573 1.979-1.778 5.221-1.813 7.227-.077 1.214 1.051 1.935 2.48 2.028 4.025.092 1.497-.419 2.945-1.434 4.068",
      "Spotify": "M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z",
      "YouTube": "M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z",
      "Bandcamp": "M0 18.75l7.437-13.5H24l-7.438 13.5H0z",
      "Beatport": "M21.429 17.055a7.114 7.114 0 0 1-.794 3.246 6.917 6.917 0 0 1-2.181 2.492 6.698 6.698 0 0 1-3.063 1.163 6.653 6.653 0 0 1-3.239-.434 6.796 6.796 0 0 1-2.668-1.932 7.03 7.03 0 0 1-1.481-2.983 7.124 7.124 0 0 1 .049-3.345 7.015 7.015 0 0 1 1.566-2.937l-4.626 4.73-2.421-2.479 5.201-5.265a3.791 3.791 0 0 0 1.066-2.675V0h3.41v6.613a7.172 7.172 0 0 1-.519 2.794 7.02 7.02 0 0 1-1.559 2.353l-.153.156a6.768 6.768 0 0 1 3.49-1.725 6.687 6.687 0 0 1 3.845.5 6.873 6.873 0 0 1 2.959 2.564 7.118 7.118 0 0 1 1.118 3.8Zm-3.089 0a3.89 3.89 0 0 0-.611-2.133 3.752 3.752 0 0 0-1.666-1.424 3.65 3.65 0 0 0-2.158-.233 3.704 3.704 0 0 0-1.92 1.037 3.852 3.852 0 0 0-1.031 1.955 3.908 3.908 0 0 0 .205 2.213c.282.7.76 1.299 1.374 1.721a3.672 3.672 0 0 0 2.076.647 3.637 3.637 0 0 0 2.635-1.096c.347-.351.622-.77.81-1.231.188-.461.285-.956.286-1.456Z",
      "SoundCloud": "M23.999 14.165c-.052 1.796-1.612 3.169-3.4 3.169h-8.18a.68.68 0 0 1-.675-.683V7.862a.747.747 0 0 1 .452-.724s.75-.513 2.333-.513a5.364 5.364 0 0 1 2.763.755 5.433 5.433 0 0 1 2.57 3.54c.282-.08.574-.121.868-.12.884 0 1.73.358 2.347.992s.948 1.49.922 2.373ZM10.721 8.421c.247 2.98.427 5.697 0 8.672a.264.264 0 0 1-.53 0c-.395-2.946-.22-5.718 0-8.672a.264.264 0 0 1 .53 0ZM9.072 9.448c.285 2.659.37 4.986-.006 7.655a.277.277 0 0 1-.55 0c-.331-2.63-.256-5.02 0-7.655a.277.277 0 0 1 .556 0Zm-1.663-.257c.27 2.726.39 5.171 0 7.904a.266.266 0 0 1-.532 0c-.38-2.69-.257-5.21 0-7.904a.266.266 0 0 1 .532 0Zm-1.647.77a26.108 26.108 0 0 1-.008 7.147.272.272 0 0 1-.542 0 27.955 27.955 0 0 1 0-7.147.275.275 0 0 1 .55 0Zm-1.67 1.769c.421 1.865.228 3.5-.029 5.388a.257.257 0 0 1-.514 0c-.21-1.858-.398-3.549 0-5.389a.272.272 0 0 1 .543 0Zm-1.655-.273c.388 1.897.26 3.508-.01 5.412-.026.28-.514.283-.54 0-.244-1.878-.347-3.54-.01-5.412a.283.283 0 0 1 .56 0Zm-1.668.911c.4 1.268.257 2.292-.026 3.572a.257.257 0 0 1-.514 0c-.241-1.262-.354-2.312-.023-3.572a.283.283 0 0 1 .563 0Z",
      "Tidal": "M12.012 3.992L8.008 7.996 4.004 3.992 0 7.996 4.004 12l4.004-4.004L12.012 12l-4.004 4.004 4.004 4.004 4.004-4.004L12.012 12l4.004-4.004-4.004-4.004zM16.042 7.996l3.979-3.979L24 7.996l-3.979 3.979z",
      "Deezer": "M.693 10.024c.381 0 .693-1.256.693-2.807 0-1.55-.312-2.807-.693-2.807C.312 4.41 0 5.666 0 7.217s.312 2.808.693 2.808ZM21.038 1.56c-.364 0-.684.805-.91 2.096C19.765 1.446 19.184 0 18.526 0c-.78 0-1.464 2.036-1.784 5-.312-2.158-.788-3.536-1.325-3.536-.745 0-1.386 2.704-1.62 6.472-.442-1.932-1.083-3.145-1.793-3.145s-1.35 1.213-1.793 3.145c-.242-3.76-.874-6.463-1.628-6.463-.537 0-1.013 1.378-1.325 3.535C6.938 2.036 6.262 0 5.474 0c-.658 0-1.247 1.447-1.602 3.665-.217-1.291-.546-2.105-.91-2.105-.675 0-1.221 2.807-1.221 6.272 0 3.466.546 6.273 1.221 6.273.277 0 .537-.476.736-1.273.32 2.928.996 4.938 1.776 4.938.606 0 1.143-1.204 1.507-3.11.251 3.622.875 6.195 1.602 6.195.46 0 .875-1.023 1.187-2.677C10.142 21.6 11 24 12.004 24c1.005 0 1.863-2.4 2.235-5.822.312 1.654.727 2.677 1.186 2.677.728 0 1.352-2.573 1.603-6.195.364 1.906.9 3.11 1.507 3.11.78 0 1.455-2.01 1.775-4.938.208.797.46 1.273.737 1.273.675 0 1.22-2.807 1.22-6.273-.008-3.457-.553-6.272-1.23-6.272ZM23.307 10.024c.381 0 .693-1.256.693-2.807 0-1.55-.312-2.807-.693-2.807-.381 0-.693 1.256-.693 2.807s.312 2.808.693 2.808Z",
      "Discogs": "M1.7422 11.982c0-5.6682 4.61-10.2782 10.2758-10.2782 1.8238 0 3.5372.48 5.0251 1.3175l.8135-1.4879C16.1768.588 14.2474.036 12.1908.0024h-.1944C5.4091.0144.072 5.3107 0 11.886v.1152c.0072 3.4389 1.4567 6.5345 3.7748 8.7207l1.1855-1.2814c-1.9798-1.8743-3.218-4.526-3.218-7.4585zM20.362 3.4053l-1.1543 1.2406c1.903 1.867 3.0885 4.4636 3.0885 7.3361 0 5.6658-4.61 10.2758-10.2758 10.2758-1.783 0-3.4605-.456-4.922-1.2575l-.8542 1.5214c1.7086.9384 3.6692 1.4735 5.7546 1.4759C18.6245 23.9976 24 18.6246 24 11.9988c-.0048-3.3717-1.399-6.4146-3.638-8.5935zM1.963 11.982c0 2.8701 1.2119 5.4619 3.146 7.2953l1.1808-1.2767c-1.591-1.5166-2.587-3.6524-2.587-6.0186 0-4.586 3.7293-8.3152 8.3152-8.3152 1.483 0 2.875.3912 4.082 1.0751l.8351-1.5262C15.481 2.395 13.8034 1.927 12.018 1.927 6.4746 1.9246 1.963 6.4362 1.963 11.982zm18.3702 0c0 4.586-3.7293 8.3152-8.3152 8.3152-1.4327 0-2.7837-.3648-3.962-1.0055l-.852 1.5166c1.4303.7823 3.0718 1.2287 4.814 1.2287 5.5434 0 10.055-4.5116 10.055-10.055 0-2.8077-1.1567-5.3467-3.0165-7.1729l-1.183 1.2743c1.519 1.507 2.4597 3.5924 2.4597 5.8986zm-1.9486 0c0 3.5109-2.8558 6.3642-6.3642 6.3642a6.3286 6.3286 0 01-3.0069-.756l-.8471 1.507c1.147.624 2.4597.9768 3.854.9768 4.4636 0 8.0944-3.6308 8.0944-8.0944 0-2.239-.9143-4.2692-2.3902-5.7378l-1.1783 1.267c1.1351 1.152 1.8383 2.731 1.8383 4.4732zm-14.4586 0c0 2.3014.9671 4.382 2.515 5.8578l1.1734-1.2695c-1.207-1.159-1.9606-2.786-1.9606-4.5883 0-3.5108 2.8557-6.3642 6.3642-6.3642 1.1423 0 2.215.3048 3.1437.8352l.8303-1.5167c-1.1759-.6647-2.5317-1.0487-3.974-1.0487-4.4612 0-8.092 3.6308-8.092 8.0944zm12.5292 0c0 2.4502-1.987 4.4372-4.4372 4.4372a4.4192 4.4192 0 01-2.0614-.5088l-.8351 1.4879a6.1135 6.1135 0 002.8965.727c3.3885 0 6.1434-2.7548 6.1434-6.1433 0-1.6774-.6767-3.1989-1.7686-4.3076l-1.1615 1.2503c.7559.7967 1.2239 1.8718 1.2239 3.0573zm-10.5806 0c0 1.7374.7247 3.3069 1.8886 4.4252L8.92 15.1569l.0144.0144c-.8351-.8063-1.3559-1.9366-1.3559-3.1869 0-2.4502 1.9846-4.4372 4.4372-4.4372.8087 0 1.5646.2184 2.2174.5976l.8207-1.4975a6.097 6.097 0 00-3.0381-.8063c-3.3837-.0048-6.141 2.7525-6.141 6.141zm6.681 0c0 .2952-.2424.5351-.5376.5351-.2952 0-.5375-.24-.5375-.5351 0-.2976.24-.5375.5375-.5375.2952 0 .5375.24.5375.5375zm-3.9405 0c0-1.879 1.5239-3.4029 3.4005-3.4029 1.879 0 3.4005 1.5215 3.4005 3.4029 0 1.879-1.5239 3.4005-3.4005 3.4005S8.6151 13.861 8.6151 11.982zm.1488 0c.0048 1.7974 1.4567 3.2493 3.2517 3.2517 1.795 0 3.254-1.4567 3.254-3.2517-.0023-1.7974-1.4566-3.2517-3.254-3.254-1.795 0-3.2517 1.4566-3.2517 3.254Z",
      "More…": "M5 10a2 2 0 100 4 2 2 0 000-4zm7 0a2 2 0 100 4 2 2 0 000-4zm7 0a2 2 0 100 4 2 2 0 000-4z"
  };

  const NOTE = 'M12 3v10.55A4 4 0 1 0 14 17V7h4V3z';

  // User preferences, shared by every SoundCloud page.
  const SERVICE_IDS = Object.keys(ICONS);
  const prefs = { services: SERVICE_IDS.map((id) => ({ id, on: true })), flipped: false, skipUncertain: false };

  async function loadPrefs() {
    try {
      const saved = (await ext.storage.local.get('prefs')).prefs;
      if (!saved) return;
      const known = (saved.services ?? []).filter((x) => SERVICE_IDS.includes(x?.id));
      const missing = SERVICE_IDS.filter((id) => !known.some((x) => x.id === id));
      prefs.services = [...known.map((x) => ({ id: x.id, on: x.on !== false })), ...missing.map((id) => ({ id, on: true }))];
      prefs.flipped = !!saved.flipped;
      prefs.skipUncertain = !!saved.skipUncertain;
    } catch {
      // Keep the defaults.
    }
  }
  const savePrefs = () => ext.storage.local.set({ prefs }).catch(() => {});

  // Links for one matched song, in the user's order and without the services
  // they switched off. Apple Music and Shazam are exact (they come from the
  // match); the others open that service's search for the song, and "More"
  // opens song.link, which resolves the exact page on many services.
  // song.link's page for an Apple Music link. The song id form is used when
  // the link has one, so the address never carries a second URL inside it.
  function songLink(apple) {
    try {
      const id = new URL(apple).searchParams.get('i');
      if (/^\d+$/.test(id ?? '')) return `https://song.link/i/${id}`;
    } catch {
      // Fall through to the generic form.
    }
    return `https://song.link/${encodeURIComponent(apple)}`;
  }

  function serviceLinks(match) {
    const https = (u) => (/^https:\/\//.test(u ?? '') ? u : null);
    const q = encodeURIComponent(`${match.artist ?? ''} ${match.title ?? ''}`.trim());
    const apple = https(match.appleMusicURL);
    const shazam = https(match.webURL);
    const original = https(match.soundcloudURL);
    const urls = {
      'Apple Music': apple,
      Shazam: shazam,
      Spotify: q && `https://open.spotify.com/search/${q}`,
      YouTube: q && `https://www.youtube.com/results?search_query=${q}`,
      Bandcamp: q && `https://bandcamp.com/search?q=${q}&item_type=t`,
      Beatport: q && `https://www.beatport.com/search?q=${q}`,
      SoundCloud: original ?? (q && `https://soundcloud.com/search/sounds?q=${q}`),
      Tidal: q && `https://tidal.com/search?q=${q}`,
      Deezer: q && `https://www.deezer.com/search/${q}`,
      Discogs: q && `https://www.discogs.com/search/?q=${q}&type=all`,
      'More…': apple && songLink(apple),
    };
    const exact = new Set(['Apple Music', 'Shazam', ...(original ? ['SoundCloud'] : [])]);
    return prefs.services
      .filter((x) => x.on && urls[x.id])
      .map(({ id }) => [id, urls[id], id === 'More…' ? 'More services (song.link)' : exact.has(id) ? id : `Search on ${id}`]);
  }

  const STYLE = `
    :host { all: initial; }
    /* Over the cover, which shows through until the panel is pointed at: blurred, so
       that its details do not get in the way of the text. Then it opens down to the
       player. */
    .panel {
      position: relative; display: flex; flex-direction: column; overflow: hidden;
      font: 13px/1.35 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif;
      color: #f2f2f2; background: rgba(20,20,20,.72); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);
      border-radius: 10px; pointer-events: auto; transition: height .2s ease, background-color .15s, clip-path .15s;
      /* Without the corner that is folded over. */
      clip-path: polygon(0 0, 100% 0, 100% calc(100% - var(--fold)), calc(100% - var(--fold)) 100%, 0 100%);
    }
    /* Turned over, so that the cover can be seen and clicked. */
    .panel.flipped:not(.turning) { visibility: hidden; }
    /* The folded corner: of the list, with the cover under it, or the other way round. */
    :host { --fold: 34px; }
    .flip { position: absolute; z-index: 1; right: 0; top: calc(var(--paper) - var(--fold)); width: var(--fold); height: var(--fold);
      padding: 0; border-radius: 7px 0 10px; box-shadow: -3px -3px 5px rgba(0,0,0,.35);
      transition: top .2s ease, width .15s, height .15s; pointer-events: auto; }
    /* The back of the paper up to the crease, then its shadow on what is under it. */
    .flip, .flip:hover { background: linear-gradient(135deg, #f4f4f4 10%, #d0d0d0 36%, #8a8a8a 50%, rgba(0,0,0,.6) 50%, transparent 78%); }
    .flip.flipped { background-color: #2b2b2b; }
    .flip:hover, .flip:hover ~ .panel { --fold: 46px; }
    /* While the page turns, it has no folded corner: that grows back afterwards. */
    .flip.turning, .flip.turning ~ .panel { --fold: 0px; }
    .flip.turning { visibility: hidden; }
    .panel.turning { transition: none; pointer-events: none; }
    .page { display: none; position: absolute; z-index: 2; inset: 0 0 auto; border-radius: 10px; pointer-events: none; }
    .flip.turning ~ .page { display: block; }
    .panel.open { background: #212121; }
    /* The shadow of the open panel, which would cut off its own. As a filter around the
       panel it would turn off the blur at once, and the bare cover would flash up. */
    .shade { position: absolute; inset: 0 0 auto; border-radius: 10px; box-shadow: 0 8px 30px rgba(0,0,0,.5);
      opacity: 0; pointer-events: none; transition: height .2s ease, opacity .15s; }
    .shade.open { opacity: 1; }
    .flip.turning ~ .shade { display: none; }
    @media (prefers-reduced-motion: reduce) { .panel, .flip, .shade { transition: none; } }
    .panel:not(.open) .bar { background: rgba(255,255,255,.12); }
    .panel:not(.open) .row { border-top-color: rgba(255,255,255,.1); }
    .panel:not(.open) .status, .panel:not(.open) .artist, .panel:not(.open) .gear, .panel:not(.open) .bpm { color: #e0e0e0; }
    /* More room for songs. Messages keep their buttons: those are the way on. */
    .panel:not(.open) .body:not(:has(.msg)) ~ .actions { display: none; }
    /* Nothing to see until it is pointed at. */
    .panel.brief:not(.open) :is(.body, .actions, .gear, .settings) { display: none; }
    header { display: flex; align-items: center; gap: 8px; padding: 12px 16px; user-select: none; }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: #f50; flex: none; }
    .dot.busy { animation: pulse 1s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: .25; } }
    .title { font-weight: 600; }
    .status { color: #a0a0a0; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    button {
      font: inherit; color: #f2f2f2; background: #333; border: 0; border-radius: 6px;
      padding: 4px 9px; cursor: pointer;
    }
    button:hover { background: #444; }
    button.primary { background: #f50; }
    button.primary:hover { background: #ff6a1f; }
    .bar { height: 2px; background: #333; }
    .bar > i { display: block; height: 100%; width: 0; background: #f50; transition: width .2s; }
    .body, .settings { overflow-y: auto; overscroll-behavior: contain; }
    .msg { padding: 16px; color: #c8c8c8; }
    .msg.error { color: #ff8a80; }
    .row { display: flex; align-items: center; gap: 12px; padding: 8px 16px; cursor: pointer; border-top: 1px solid #2c2c2c; }
    .row:hover { background: rgba(255,255,255,.05); }
    .row.current { background: rgba(255,85,0,.16); box-shadow: inset 3px 0 #f50; }
    .row.weak .song, .row.weak .artist, .row.weak .bpm, .row.weak .art img, .row.weak .art svg { opacity: .6; }
    .art { position: relative; display: grid; place-items: center; flex: none; width: 40px; height: 40px; padding: 0;
      border-radius: 4px; overflow: hidden; }
    .art, .art:hover { background: linear-gradient(135deg, #4a4a4a, #2b2b2b); }
    .time { position: absolute; z-index: 1; inset: 0; display: grid; place-items: center; background: rgba(0,0,0,.7); color: #fff;
      font-size: 10px; font-weight: 600; font-variant-numeric: tabular-nums; opacity: 0; transition: opacity .12s; }
    .art:hover .time, .art:focus-visible .time { opacity: 1; }
    /* The badge follows the last word of the artist. After a very long one it has
       a place of its own, so that it is not cut off with the name. */
    .by { margin-top: 2px; }
    .by .artist { margin-right: 8px; }
    .by.long { display: flex; align-items: flex-end; }
    .bpm { display: inline-block; flex: none; padding: 0 5px; border-radius: 4px; background: rgba(255,255,255,.1); color: #c8c8c8;
      font-size: 10px; font-weight: 600; line-height: 15px; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .by > :empty { display: none; }
    .art svg { width: 16px; height: 16px; fill: #8c8c8c; }
    .art img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .meta { position: relative; min-width: 0; flex: 1; }
    .names { overflow-wrap: anywhere; }
    .song, .long .artist { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
    .links a { text-decoration: none; }
    .song { font-weight: 600; }
    .artist { color: #a0a0a0; }
    /* The services take the place of the artist while the song is pointed at, so
       that they need no room of their own and nothing moves. All of them fit on one
       line in the 320 pixels of the smaller cover. */
    .links { position: absolute; left: -3px; bottom: 0; height: 18px; display: flex; align-items: center; opacity: 0; pointer-events: none; }
    .row:is(:hover, :has(:focus-visible)) .links { opacity: 1; pointer-events: auto; }
    .row:is(:hover, :has(:focus-visible)) .names:not(:has(+ .links:empty)) .by { visibility: hidden; }
    /* No gaps in between: those would jump to the song. */
    .links a { display: inline-flex; padding: 2px 3px; color: #a0a0a0; overflow: visible; }
    .links a:hover { color: #f50; }
    .links svg { width: 14px; height: 14px; fill: currentColor; display: block; }
    .gear { background: none; padding: 2px 4px; display: flex; color: #a0a0a0; }
    .gear:hover, .gear.on { background: none; color: #f50; }
    .gear svg { width: 15px; height: 15px; fill: currentColor; display: block; }
    .settings { display: none; padding: 6px 0; }
    .panel.configuring .settings { display: block; }
    .panel.configuring .body, .panel.configuring .actions { display: none; }
    .settings h4 { margin: 10px 16px 6px; font-size: 11px; font-weight: 600; color: #a0a0a0; text-transform: uppercase; letter-spacing: .04em; }
    .svc { display: flex; align-items: center; padding: 0 10px 0 16px; }
    .svc.dragging { background: #2e2e2e; }
    .svc .toggle { display: flex; align-items: center; gap: 8px; flex: 1; padding: 5px 0; cursor: pointer; }
    .svc.off .name, .svc.off .toggle svg { opacity: .4; }
    .svc svg { width: 15px; height: 15px; fill: #c8c8c8; flex: none; }
    .svc .grip { display: flex; padding: 5px 6px; cursor: grab; touch-action: none; }
    .svc .grip svg { fill: #6f6f6f; }
    .svc .grip:hover svg, .svc.dragging .grip svg { fill: #f50; }
    .svc.dragging .grip { cursor: grabbing; }
    .svc input { accent-color: #f50; margin: 0; }
    .status.wrap { white-space: normal; user-select: text; font-size: 11px; }
    .actions { display: flex; gap: 8px; margin-top: auto; padding: 12px 16px; border-top: 1px solid #2c2c2c; }
    .actions:empty { display: none; }
  `;

  // For the page itself while the panel is over its cover. The panel is placed
  // relative to the part of the page that it is in. SoundCloud's tabs over the
  // list of fans stick to the top without a background, so the list showed through
  // them; they scroll along with it instead. Their z-index, above all else in the
  // page, has to go too: in a flex box it counts for static elements.
  const PAGE_STYLE = `
    :is(main, #content):has(> tracklister-panel) { position: relative; }
    main:has(> tracklister-panel) .MuiTabs-root { position: static; z-index: auto; }
  `;

  // Signed-in users get the track page, with its Edit Track sidebar, inside an
  // iframe of SoundCloud's own. Returns that frame while it is on show.
  function pageFrame() {
    const frame = document.querySelector('iframe.webiIframe, iframe#__WEBI_IFRAME_PRELOADED__');
    if (!frame || frame.classList.contains('sc-hidden') || !frame.offsetHeight) return null;
    const doc = frame.contentDocument;
    return doc?.readyState === 'complete' && doc.querySelector('main') ? frame : null;
  }

  // What is around the heading of the track page that is on show, from the inside
  // out, up to the whole block at the top of the page. Class names in the frame of
  // signed-in users are generated, so this is how to find anything there.
  function aroundHeading(doc) {
    const heading = [...doc.querySelectorAll('main h1')].find((node) => node.getBoundingClientRect().width > 0);
    const boxes = [];
    for (let box = heading?.parentElement; box && box.localName !== 'main'; box = box.parentElement) {
      if (box.getBoundingClientRect().height > 700) break;
      boxes.push(box);
    }
    return boxes;
  }

  // The track's cover on the page, if it is on show and large enough to hold the
  // panel: the large square image around the heading. It has a name on the classic
  // page, which signed-out users have.
  function pageCover(doc) {
    const fits = (node) => {
      const { width, height } = node.getBoundingClientRect();
      return width >= 240 && Math.abs(width - height) < 3;
    };
    const classic = doc.querySelector('#content .fullHero__artwork');
    if (classic) return fits(classic) ? classic : null;
    for (const box of aroundHeading(doc)) {
      const cover = [...box.querySelectorAll('img')].find(fits);
      if (cover) return cover;
    }
    return null;
  }

  // Where a stand-in goes on a page without a cover, such as one with a wide
  // banner: at the end of the row that the cover is otherwise in, or on top of the
  // classic page's sidebar. Narrow windows have no room for one.
  function standInPlace(doc) {
    const view = doc.defaultView;
    if (view.innerWidth < 768) return null;
    const sidebar = doc.querySelector('#content .l-sidebar-right');
    if (sidebar) return sidebar.getBoundingClientRect().width > 0 ? sidebar : null;
    const isRow = (box) => {
      const { display, flexDirection } = view.getComputedStyle(box);
      return display === 'flex' && flexDirection === 'row';
    };
    return aroundHeading(doc).findLast(isRow) ?? null;
  }

  // How far down the document with the track page can be seen: to SoundCloud's
  // player.
  function viewBottom(frame) {
    const player = document.querySelector('.playControls');
    const shown = player?.offsetHeight > 0 && getComputedStyle(player).visibility !== 'hidden';
    const outer = frame ? frame.getBoundingClientRect() : { top: 0, bottom: innerHeight };
    return Math.min(outer.bottom, shown ? player.getBoundingClientRect().top : innerHeight) - outer.top;
  }

  // A page of the given size that is being turned by its bottom right corner, from
  // folded over by `fold` (at 0) until it is gone (at 1). The crease moves to the
  // left and stands up on the way, like in a book. Returns clip paths for what
  // still lies flat and for what has been uncovered, and the back of the paper with
  // its shadow: where that is, and what it looks like.
  function turnPage(width, height, fold, progress) {
    const angle = ((45 + 35 * progress) * Math.PI) / 180;
    const foot = width - fold - progress * (width - fold + height / Math.tan(angle));
    // How far a point is past the crease, along the direction that it faces.
    const [nx, ny] = [Math.sin(angle), Math.cos(angle)];
    const past = ([x, y]) => (x - foot) * nx + (y - height) * ny;
    const corners = [[0, 0], [width, 0], [width, height], [0, height]];
    const part = (side) =>
      corners.flatMap((a, i) => {
        const b = corners[(i + 1) % 4];
        const [from, to] = [past(a) * side, past(b) * side];
        const cross = from * to < 0 ? [a.map((v, k) => v + ((b[k] - v) * from) / (from - to))] : [];
        return from >= 0 ? [a, ...cross] : cross;
      });
    const path = (points) => `M${points.map((p) => p.map((v) => v.toFixed(1)).join(' ')).join('L') || '0 0'}Z`;
    const uncovered = part(1);
    const back = uncovered.map((p) => [p[0] - 2 * past(p) * nx, p[1] - 2 * past(p) * ny]);
    // The gradient runs across the crease, which is this far from where it starts.
    const crease = (width * nx + height * ny) / 2 - past([width / 2, height / 2]);
    const depth = Math.min(past([width, height]), 120);
    const at = (x) => `${(crease + x * depth).toFixed(1)}px`;
    return {
      flat: `path("${path(part(-1))}")`,
      uncovered: `path("${path(uncovered)}")`,
      back: `path("${path(back)}${path(uncovered)}")`,
      paper: `linear-gradient(${(180 - (angle * 180) / Math.PI).toFixed(1)}deg, #a6a6a6 ${at(-2.5)}, #f4f4f4 ${at(-0.8)}, #d0d0d0 ${at(-0.3)}, #8a8a8a ${at(0)}, rgba(0,0,0,.6) ${at(0)}, transparent ${at(0.55)})`,
    };
  }

  // The panel can live in either document, and the clipboard belongs to the
  // one that was clicked.
  const copyText = (text, from) => (from.ownerDocument.defaultView ?? window).navigator.clipboard.writeText(text);

  const ui = (() => {
    let host, root, els;
    // The cover the panel is over, and since when the page has had none on show.
    let cover = null;
    let missingSince = null;
    // The cover made for a page that has none.
    let standIn = null;
    // Whether the panel is being pointed at, for long enough to open.
    let pointed = false;
    // Whether the panel is being turned over.
    let turning = false;

    const GEAR =
      'M19.14 12.94a7.4 7.4 0 000-1.88l2.03-1.58a.5.5 0 00.12-.64l-1.92-3.32a.5.5 0 00-.61-.22l-2.39.96a7 7 0 00-1.62-.94l-.36-2.54A.5.5 0 0013.9 2h-3.8a.5.5 0 00-.49.42l-.36 2.54a7 7 0 00-1.62.94l-2.39-.96a.5.5 0 00-.61.22L2.71 8.48a.5.5 0 00.12.64l2.03 1.58a7.4 7.4 0 000 1.88l-2.03 1.58a.5.5 0 00-.12.64l1.92 3.32c.13.22.39.3.61.22l2.39-.96c.5.38 1.04.7 1.62.94l.36 2.54c.04.24.25.42.49.42h3.8c.24 0 .45-.18.49-.42l.36-2.54a7 7 0 001.62-.94l2.39.96c.22.08.48 0 .61-.22l1.92-3.32a.5.5 0 00-.12-.64zM12 15.5a3.5 3.5 0 110-7 3.5 3.5 0 010 7z';
    const GRIP = 'M9 5a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm6 0a1.5 1.5 0 110 3 1.5 1.5 0 010-3zM9 10.5a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm6 0a1.5 1.5 0 110 3 1.5 1.5 0 010-3zM9 16a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm6 0a1.5 1.5 0 110 3 1.5 1.5 0 010-3z';

    const icon = (d) => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.append(path);
      return svg;
    };

    function renderSettings() {
      const list = prefs.services;
      const changed = () => {
        savePrefs();
        renderSettings();
        for (const item of rows.values()) item.renderLinks();
      };
      // The services sit in their own container so dragging stays among them.
      const services = el('div', 'svcs');
      services.append(
        ...list.map((svc) => {
          const row = el('div', svc.on ? 'svc' : 'svc off');
          row.dataset.id = svc.id;
          const toggle = el('label', 'toggle');
          const box = el('input');
          box.type = 'checkbox';
          box.checked = svc.on;
          box.addEventListener('change', () => {
            svc.on = box.checked;
            changed();
          });
          toggle.append(box, icon(ICONS[svc.id]), el('span', 'name', svc.id));
          const grip = el('span', 'grip');
          grip.title = 'Drag to reorder';
          grip.append(icon(GRIP));
          makeDraggable(row, grip, () => {
            const order = [...services.querySelectorAll('.svc')].map((r) => r.dataset.id);
            list.sort((x, y) => order.indexOf(x.id) - order.indexOf(y.id));
            changed();
          });
          row.append(toggle, grip);
          return row;
        })
      );
      const skipRow = el('div', 'svc');
      const skipToggle = el('label', 'toggle');
      const skipBox = el('input');
      skipBox.type = 'checkbox';
      skipBox.checked = prefs.skipUncertain;
      skipBox.addEventListener('change', () => {
        prefs.skipUncertain = skipBox.checked;
        savePrefs();
      });
      skipToggle.append(skipBox, el('span', 'name', 'Skip uncertain (dimmed) tracks'));
      skipRow.append(skipToggle);
      els.settings.replaceChildren(
        el('h4', null, 'Services · drag to reorder'),
        services,
        el('h4', null, 'Copy tracklist'),
        skipRow
      );
    }

    // Drag a row by its grip: the row follows the pointer by swapping places
    // with its neighbours, and `onDrop` runs once when it is released.
    function makeDraggable(row, grip, onDrop) {
      grip.addEventListener('pointerdown', (down) => {
        if (down.button !== 0) return;
        down.preventDefault();
        const view = row.ownerDocument.defaultView;
        row.classList.add('dragging');
        let moved = false;
        const onMove = (e) => {
          const others = [...row.parentElement.querySelectorAll('.svc')].filter((r) => r !== row);
          const next = others.find((r) => {
            const box = r.getBoundingClientRect();
            return e.clientY < box.top + box.height / 2;
          });
          if (next ? row.nextElementSibling !== next : row !== row.parentElement.lastElementChild) {
            row.parentElement.insertBefore(row, next ?? null);
            moved = true;
          }
        };
        const onUp = () => {
          view.removeEventListener('pointermove', onMove, true);
          view.removeEventListener('pointerup', onUp, true);
          view.removeEventListener('pointercancel', onUp, true);
          row.classList.remove('dragging');
          if (moved) onDrop();
        };
        // Listen on the window: moving the row in the DOM mid-drag would drop
        // a pointer capture held by its grip.
        view.addEventListener('pointermove', onMove, true);
        view.addEventListener('pointerup', onUp, true);
        view.addEventListener('pointercancel', onUp, true);
      });
    }

    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };

    function mount() {
      if (host) {
        settle();
        return;
      }
      host = document.createElement('tracklister-panel');
      // Outside the shadow root, so it counts for whatever document the panel is in.
      host.append(el('style', null, PAGE_STYLE));
      root = host.attachShadow({ mode: 'closed' });
      root.append(el('style', null, STYLE));
      const panel = el('div', 'panel');
      const header = el('header');
      const dot = el('span', 'dot');
      const status = el('span', 'status');
      const gear = el('button', 'gear');
      gear.title = 'Settings';
      gear.append(icon(GEAR));
      header.append(dot, el('span', 'title', 'Tracklist'), status, gear);
      const bar = el('div', 'bar');
      const fill = el('i');
      bar.append(fill);
      const body = el('div', 'body');
      const actions = el('div', 'actions');
      const settings = el('div', 'settings');
      panel.append(header, bar, settings, body, actions);
      // Turns the panel over to show the cover, and back. It comes first, so that
      // pointing at it can fold the corner of the panel further.
      const flip = el('button', 'flip');
      const page = el('div', 'page');
      const shade = el('div', 'shade');
      const showFlip = (flipped) => {
        panel.classList.toggle('flipped', flipped);
        flip.classList.toggle('flipped', flipped);
        flip.title = flipped ? 'Show tracklist' : 'Show cover';
        flip.setAttribute('aria-label', flip.title);
      };
      turning = false;
      showFlip(prefs.flipped);
      // The page on top is turned: the panel, or the cover with the panel under it.
      const turn = () => {
        if (turning) return;
        const toCover = !panel.classList.contains('flipped');
        prefs.flipped = toCover;
        savePrefs();
        const done = () => {
          turning = false;
          pointed = false;
          showFlip(toCover);
          panel.classList.remove('turning');
          panel.style.clipPath = '';
          fit();
          // Lets the corner fold over again from nothing.
          flip.getBoundingClientRect();
          flip.classList.remove('turning');
        };
        if (matchMedia('(prefers-reduced-motion: reduce)').matches) return done();
        const fold = flip.offsetWidth;
        const width = panel.offsetWidth;
        const height = toCover ? panel.offsetHeight : cover.getBoundingClientRect().height;
        page.style.height = `${height}px`;
        turning = true;
        let start = null;
        const frame = (now) => {
          if (!turning || !page.isConnected) return;
          start ??= now;
          const t = Math.min(1, (now - start) / 700);
          if (t === 1) return done();
          const look = turnPage(width, height, fold, t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2);
          panel.style.clipPath = toCover ? look.flat : look.uncovered;
          page.style.clipPath = look.back;
          page.style.background = look.paper;
          panel.classList.add('turning');
          flip.classList.add('turning');
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      };
      flip.addEventListener('click', turn);
      root.append(flip, shade, panel, page);
      gear.addEventListener('click', () => {
        const on = panel.classList.toggle('configuring');
        gear.classList.toggle('on', on);
        if (on) renderSettings();
      });
      els = { panel, flip, shade, header, bar, dot, status, fill, body, actions, settings };
      for (const type of ['mouseleave', 'focusin', 'focusout']) panel.addEventListener(type, () => fit());
      flip.addEventListener('mouseleave', () => fit());
      // The folded corner moves down as the panel opens. So that it does not run
      // away from a pointer on its way there, opening takes a moment, and does not
      // happen at all close to the corner.
      let opening = null;
      const open = () => {
        clearTimeout(opening);
        opening = null;
        pointed = true;
        fit();
      };
      const point = (e) => {
        if (pointed) return;
        const box = panel.getBoundingClientRect();
        if (box.right - e.clientX < 70 && box.bottom - e.clientY < 70) {
          clearTimeout(opening);
          opening = null;
        } else opening ??= setTimeout(open, 200);
      };
      // It can also turn up under a pointer that does not move.
      panel.addEventListener('mouseover', point);
      panel.addEventListener('mousemove', point);
      panel.addEventListener('mouseleave', () => {
        clearTimeout(opening);
        opening = null;
      });
      panel.addEventListener('wheel', () => pointed || open(), { passive: true });
      // Scrolling in the panel never scrolls the page: not at either end of the list,
      // and not over what does not scroll at all.
      panel.addEventListener('wheel', (e) => {
        if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
        const list = [body, settings].find((x) => x.contains(e.target));
        const left = !list ? 0 : e.deltaY < 0 ? list.scrollTop : list.scrollHeight - list.clientHeight - list.scrollTop;
        if (left < 1) e.preventDefault();
      }, { passive: false });
      // Songs that come in and the settings change its height.
      // What fit() changes itself must not count: it would call itself forever,
      // which freezes the page.
      const watcher = new MutationObserver(() => {
        fit();
        watcher.takeRecords();
      });
      watcher.observe(panel, { childList: true, subtree: true, attributeFilter: ['class'] });
      settle();
    }

    // A cover for a page without one, in a colour of the track's own.
    function addStandIn(place) {
      const classic = place.matches('.l-sidebar-right');
      const hue = [...location.pathname].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 360, 7);
      standIn = el('tracklister-cover');
      standIn.style.cssText = `display: grid; place-items: center; box-sizing: border-box; flex: none; position: relative; z-index: 2; width: ${classic ? 320 : 336}px; height: ${classic ? 320 : 336}px; margin: ${classic ? '0 0 24px' : '0 0 0 auto'}; border-radius: 10px; background: linear-gradient(135deg, hsl(${hue} 45% 45%), hsl(${(hue + 50) % 360} 50% 22%));`;
      const note = icon(NOTE);
      note.style.cssText = 'width: 45%; height: 45%; fill: rgba(255,255,255,.35);';
      standIn.append(note);
      if (classic) place.prepend(standIn);
      else place.append(standIn);
      return standIn;
    }

    function removeStandIn() {
      standIn?.remove();
      standIn = null;
    }

    // Keeps the panel over the page's cover, also after SoundCloud redraws it. The
    // scan starts before the cover is drawn, so the panel stays out of sight until
    // then. A page without a cover gets a stand-in. Without room for that either, such
    // as in a narrow window, the panel stays hidden.
    function settle() {
      if (!host) return;
      const frame = pageFrame();
      const home = frame?.contentDocument ?? document;
      let found = pageCover(home);
      if (found) removeStandIn();
      else if (standIn?.isConnected && standIn.ownerDocument === home && standIn.getBoundingClientRect().width > 0) found = standIn;
      if (!found) {
        removeStandIn();
        // The frame of signed-in users can take long to load, and its cover comes
        // with it. Once the rest of the page is there, that only has to outlast a redraw.
        const loading = !frame && document.querySelector('iframe.webiIframe:not(.sc-hidden)')?.offsetHeight > 0;
        const place = loading ? null : standInPlace(home);
        missingSince = place ? missingSince ?? Date.now() : null;
        if (place && Date.now() - missingSince >= 600) found = addStandIn(place);
      }
      cover = found;
      if (!cover) {
        host.style.cssText = 'display: none;';
        host.dataset.style = '';
        return;
      }
      missingSince = null;
      const parent = cover.closest('main, #content');
      if (host.parentNode !== parent) {
        const scroll = els.body.scrollTop;
        parent.append(host);
        els.body.scrollTop = scroll;
      }
      // SoundCloud's own levels: content 100, menus 900, header 1000, player 1001,
      // dialogs 2000. In the frame it goes above anything in the page (tabs have 1300),
      // but not above SoundCloud's drawers: the page as a whole is below those.
      const at = cover.getBoundingClientRect();
      const around = parent.getBoundingClientRect();
      const style = `display: block; position: absolute; z-index: ${frame ? 1301 : 850}; top: ${(at.top - around.top).toFixed(1)}px; left: ${(at.left - around.left).toFixed(1)}px; width: ${at.width.toFixed(1)}px; height: ${at.height.toFixed(1)}px; pointer-events: none;`;
      if (host.dataset.style !== style) {
        host.dataset.style = style;
        host.style.cssText = style;
      }
      fit();
    }

    // The panel is as large as the cover. While pointed at (or used with the keyboard)
    // it may reach down to the player, as far as its songs need.
    function fit() {
      // It keeps its size while it is turned over.
      if (turning || !cover) return;
      const { panel, flip, shade, header, bar, body, settings, actions } = els;
      pointed &&= panel.matches(':hover') || flip.matches(':hover');
      const open = pointed || !!panel.querySelector(':focus-visible');
      const closing = panel.classList.contains('open') && !open;
      panel.classList.toggle('open', open);
      shade.classList.toggle('open', open);
      const at = cover.getBoundingClientRect();
      const room = open ? Math.max(at.height, viewBottom(pageFrame()) - 16 - at.top) : at.height;
      const content = header.offsetHeight + bar.offsetHeight + body.scrollHeight + settings.scrollHeight + actions.offsetHeight;
      const least = panel.classList.contains('brief') && !open ? 0 : at.height;
      const height = `${Math.round(Math.max(least, Math.min(room, content + 1)))}px`;
      panel.style.height = height;
      shade.style.height = height;
      flip.style.setProperty('--paper', panel.classList.contains('flipped') ? `${at.height}px` : height);
      // Back to the song playing now, once the panel has its small size again.
      if (closing) setTimeout(revealCurrent, 250);
    }

    function unmount() {
      host?.remove();
      host = null;
      removeStandIn();
      cover = null;
      missingSince = null;
      rows?.clear();
      currentRow = null;
    }

    function setStatus(text, { busy = false, progress = null } = {}) {
      mount();
      els.status.textContent = text;
      els.dot.classList.toggle('busy', busy);
      els.fill.style.width = progress == null ? '0' : `${Math.round(progress * 100)}%`;
    }

    function setActions(defs) {
      mount();
      els.actions.replaceChildren(
        ...defs.map((d) => {
          const b = el('button', d.primary ? 'primary' : null, d.label);
          b.addEventListener('click', (e) => {
            e.stopPropagation();
            d.onClick(b);
          });
          return b;
        })
      );
    }

    function showMessage(text, isError = false) {
      mount();
      clearRows();
      els.body.replaceChildren(el('div', isError ? 'msg error' : 'msg', text));
    }

    // Rows are kept and updated in place, keyed by song. Rebuilding the list
    // on every new sample made it flicker and swallowed clicks mid-press.
    const rows = new Map();
    let seekHandler = () => {};

    function createRow(e) {
      // All of it jumps to the song, except for the services.
      const row = el('div', 'row');
      row.addEventListener('click', (event) => {
        if (!event.target.closest('.links > *')) seekHandler(Number(row.dataset.start));
      });
      const bpm = el('div', 'bpm');
      const song = el('span', 'song', e.match.title || 'Unknown title');
      const artist = el('span', 'artist', e.match.artist || '');
      const setTempo = (tempo) => {
        const label = tempo ? `${Math.round(tempo.own)} BPM` : '';
        if (bpm.textContent !== label) bpm.textContent = label;
        const exactly = tempo && `${tempo.exact ? '' : 'About '}${tempo.own.toFixed(1)} BPM, played here at ${tempo.played.toFixed(1)}`;
        // In full, also what is cut off after two lines or behind the services.
        song.title = [e.match.title, e.match.artist, exactly].filter(Boolean).join('\n');
      };
      // A note stands in for the cover until it has loaded, or for good when
      // there is none. (Safari outlines an image that has nothing to show.)
      const art = el('button', 'art');
      const time = el('span', 'time');
      art.append(icon(NOTE), time);
      const setTime = (label) => {
        if (time.textContent === label) return;
        time.textContent = label;
        art.title = `Jump to ${label}`;
        art.setAttribute('aria-label', art.title);
      };
      let artURL = null;
      const setArt = (url) => {
        if (url === artURL || !/^https:\/\//.test(url ?? '')) return;
        artURL = url;
        art.querySelector('img')?.remove();
        const img = el('img');
        img.alt = '';
        img.hidden = true;
        img.referrerPolicy = 'no-referrer';
        img.addEventListener('load', () => (img.hidden = false));
        img.addEventListener('error', () => img.remove());
        img.src = url;
        art.append(img);
      };
      setArt(e.match.artworkURL);
      const meta = el('div', 'meta');
      const names = el('div', 'names');
      const by = el('div', artist.textContent.length > 45 ? 'by long' : 'by');
      by.append(artist, bpm);
      names.append(song, by);
      meta.append(names);
      const links = el('div', 'links');
      const renderLinks = () => {
        links.replaceChildren(
          ...serviceLinks(e.match).map(([label, href, title]) => {
            const a = el('a');
            a.append(icon(ICONS[label] ?? ICONS['More…']));
            a.setAttribute('aria-label', title);
            a.href = href;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.title = title;
            return a;
          })
        );
      };
      renderLinks();
      meta.append(links);
      row.append(art, meta);
      return { row, setTime, renderLinks, setArt, setTempo };
    }

    function clearRows() {
      currentRow = null;
      rows.clear();
    }

    function showEntries(entries, onSeek, emptyText) {
      mount();
      seekHandler = onSeek;
      if (!entries.length) {
        // Left alone while it stays the same, as it may be under the pointer.
        if (els.body.querySelector(':scope > .msg')?.textContent !== emptyText) showMessage(emptyText);
        return;
      }
      els.body.querySelector(':scope > .msg')?.remove();

      const seen = new Map();
      const wanted = [];
      for (const e of entries) {
        // The same song can legitimately appear twice in a set.
        const n = seen.get(e.key) ?? 0;
        seen.set(e.key, n + 1);
        const id = `${e.key}#${n}`;
        let item = rows.get(id);
        if (!item) {
          item = createRow(e);
          rows.set(id, item);
        }
        item.setArt(e.match.artworkURL);
        item.setTempo(e.tempo);
        item.setTime(fmtTime(e.start));
        item.row.dataset.start = String(e.start);
        item.row.classList.toggle('weak', !e.sure);
        wanted.push([id, item.row]);
      }
      const keep = new Set(wanted.map(([id]) => id));
      for (const [id, item] of rows) {
        if (!keep.has(id)) {
          if (item.row === currentRow) currentRow = null;
          item.row.remove();
          rows.delete(id);
        }
      }
      wanted.forEach(([, row], i) => {
        if (els.body.children[i] !== row) els.body.insertBefore(row, els.body.children[i] ?? null);
      });
    }

    // Marks the row for the song at `position` seconds, and scrolls to it
    // whenever the current song changes (not on every tick, so the list can
    // still be scrolled by hand).
    let currentRow = null;
    function highlight(position) {
      if (!host?.isConnected) return;
      let match = null;
      if (Number.isFinite(position)) {
        for (const row of els.body.children) {
          if (!row.dataset?.start) continue;
          if (Number(row.dataset.start) <= position + 1) match = row;
          else break;
        }
      }
      if (match === currentRow) return;
      currentRow?.classList.remove('current');
      currentRow = match;
      if (!match) return;
      match.classList.add('current');
      revealCurrent();
    }

    function revealCurrent() {
      if (!host?.isConnected || !currentRow) return;
      const top = currentRow.offsetTop - els.body.offsetTop;
      els.body.scrollTo({ top: Math.max(0, top - els.body.clientHeight / 3), behavior: 'smooth' });
    }

    // Shows only the header, until the panel is pointed at.
    const brief = (on) => {
      mount();
      els.panel.classList.toggle('brief', on);
    };

    const expandStatus = (on) => els?.status.classList.toggle('wrap', on);

    return { settle, expandStatus, mount, unmount, setStatus, setActions, showMessage, showEntries, brief, highlight };
  })();

  // ------------------------------------------------------------------ seek
  // Seeks SoundCloud's own player in place (never reloads the page) by
  // replaying the mouse gestures its waveform and timeline respond to.

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const timeline = () => document.querySelector('.playbackTimeline__progressWrapper');
  // Read times from the clock the user sees ("1:05:30"); the progress bar's
  // aria values are on a different scale from the real duration.
  const clock = (selector) => {
    const text = document.querySelector(selector)?.textContent ?? '';
    const m = text.match(/(?:(\d+):)?(\d{1,2}):(\d{2})\s*$/);
    return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
  };
  const playerPosition = () => clock('.playbackTimeline__timePassed');
  const playerDuration = () => clock('.playbackTimeline__duration');
  const isPlaying = () => !!document.querySelector('.playControls__play.playing');
  // "/user/track" of a link, ignoring the host, query, case, a trailing slash
  // and the secret token private tracks carry as a third segment.
  const trackPath = (href) => {
    try {
      const path = decodeURIComponent(new URL(href, location.origin).pathname);
      return path.toLowerCase().split('/').filter(Boolean).slice(0, 2).join('/');
    } catch {
      return '';
    }
  };
  const samePath = (a, b) => !!a && !!b && trackPath(a) === trackPath(b);
  const isLoadedInPlayer = (track) => {
    const href = document.querySelector('.playbackSoundBadge__titleLink')?.getAttribute('href');
    if (samePath(href, track.permalink_url) || samePath(href, location.href)) return true;
    // The player's link can differ from the page's (renamed or private
    // tracks); the same length to the second is then the tell.
    const length = playerDuration();
    return !!href && length > 0 && Math.abs(length - track.duration / 1000) <= 1.5;
  };

  // Asks page.js to put the player's audio element on an exact second.
  // Resolves false if it is not there or does not hold this track.
  function pageSeek(sec, duration) {
    return new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2);
      const done = (ok) => {
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
        resolve(ok);
      };
      const onMessage = (e) => {
        if (e.source === window && e.data?.tracklister === 'seeked' && e.data.id === id) done(!!e.data.ok);
      };
      window.addEventListener('message', onMessage);
      const timer = setTimeout(() => done(false), 500);
      window.postMessage({ tracklister: 'seek', id, time: sec, duration }, location.origin);
    });
  }

  // SoundCloud's play buttons ignore a bare click(): they only react to a
  // whole mouse press (down, up, click) at a point on the button.
  function press(target) {
    if (!target) return false;
    const r = target.getBoundingClientRect();
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: target.ownerDocument?.defaultView ?? window,
      button: 0,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
    };
    for (const type of ['mousedown', 'mouseup', 'click']) target.dispatchEvent(new MouseEvent(type, init));
    return true;
  }

  // SoundCloud's progress bar starts a scrub on mousedown and seeks on the
  // next mouseup, to (clientX - bar left) / bar width of the media duration.
  function scrubTo(bar, fraction) {
    const r = bar.getBoundingClientRect();
    if (!r.width) return false;
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: 0,
      clientX: r.left + r.width * Math.min(0.9995, Math.max(0, fraction)),
      clientY: r.top + r.height / 2,
    };
    bar.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }));
    bar.dispatchEvent(new MouseEvent('mouseup', init));
    return true;
  }

  // A seek counts as on target when the clock shows the song's start or just
  // after it; landing even a second early would show the previous song.
  const onTarget = (pos, sec) => pos >= sec && pos <= sec + 5;

  // Waits for the player clock to react to a seek and returns it.
  const settle = async (sec, before) => {
    let pos = NaN;
    let moved = 0;
    for (let i = 0; i < 24; i++) {
      await sleep(125);
      pos = playerPosition();
      if (onTarget(pos, sec)) break;
      // Away from where it was, and holding still: the seek has landed.
      if (Number.isFinite(pos) && Math.abs(pos - before) > 3 && ++moved >= 3) break;
    }
    return pos;
  };

  // Signed-in users get the track page inside an iframe of SoundCloud's own, at
  // /n/<user>/<track>. Its class names are generated, so the big play button is
  // told by its place: it comes right before the page's main heading. It stays
  // disabled until the track has loaded.
  function framedHeroButton() {
    const visible = (node) => node.getBoundingClientRect().width > 0;
    for (const frame of document.querySelectorAll('iframe.webiIframe:not(.sc-hidden)')) {
      const doc = frame.contentDocument;
      const path = doc?.location?.pathname ?? '';
      // While navigating, the frame can still hold the previous track's page.
      if (!path.startsWith('/n/') || !samePath(path.slice(2), location.href)) continue;
      const heading = [...doc.querySelectorAll('main h1')].find(visible);
      for (let box = heading?.parentElement; box && box !== doc.body; box = box.parentElement) {
        const before = (node) => node.compareDocumentPosition(heading) & 4; // DOCUMENT_POSITION_FOLLOWING
        const button = [...box.querySelectorAll('button')].find((b) => visible(b) && before(b));
        if (button) return button.disabled ? null : button;
      }
    }
    return null;
  }
  // The page's own big play button, or null while there is none to press.
  const heroButton = () =>
    framedHeroButton() ?? document.querySelector('.fullHero .sc-button-play, .l-listen-hero .sc-button-play');
  const showsPause = (button) =>
    button.classList.contains('sc-button-pause') || /pause/i.test(button.getAttribute('aria-label') ?? '');
  const START_LIMIT = 30000; // ms a jump waits for the track to start playing
  let seekCount = 0;

  async function seekTo(sec, track) {
    // Only the newest jump counts, and only while its page is still open: an
    // older one that is still waiting must not move the player afterwards.
    const seq = ++seekCount;
    const page = location.pathname;
    const stale = () => seq !== seekCount || page !== location.pathname;
    // Whole seconds: that is what the list shows and what the player's clock
    // can confirm. (Start times are stored with fractions.)
    sec = Math.floor(sec);
    const trace = [];
    const finish = (ok) => {
      seekTo.lastTrace = `wanted ${Math.round(sec)}s, player length ${playerDuration()}s: ${trace.join(', ')}`;
      return ok;
    };

    // The progress bar only controls the track that is in the player, and
    // ignores scrubbing until that track has started playing. So playback is
    // started first, right here in the user's click (browsers only allow
    // audio to start from one), and the jump follows once it is running.
    //
    // Right after a page load SoundCloud may not have drawn its play button
    // yet, or may ignore it, so the press is repeated until it takes. If the
    // browser refuses to start the audio that late, the jump keeps waiting and
    // happens as soon as play is pressed by hand.
    const start = () => {
      if (isLoadedInPlayer(track)) {
        trace.push('started from the player');
        return press(document.querySelector('.playControls__play'));
      }
      const hero = heroButton();
      if (!hero || showsPause(hero)) return false;
      trace.push('started from the page');
      return press(hero);
    };
    const deadline = Date.now() + START_LIMIT;
    let presses = 0;
    let nextPress = 0;
    let from = NaN; // clock reading when the track was first seen playing
    let since = 0;
    for (;;) {
      if (stale()) return finish(false);
      const now = Date.now();
      if (isLoadedInPlayer(track) && isPlaying() && timeline()) {
        // Wait for the clock to tick once: only then is the audio really loaded.
        if (!since) {
          since = now;
          from = playerPosition();
        } else if (playerPosition() !== from || now - since > 3000) {
          break;
        }
      } else {
        since = 0;
        if (now > deadline) {
          trace.push('track did not start');
          return finish(false);
        }
        if (presses < 4 && now >= nextPress && start()) {
          presses += 1;
          nextPress = now + 2500;
        }
      }
      await sleep(100);
    }

    const length = playerDuration() || track.duration / 1000;
    // The player can land a few seconds short of where it was asked to go
    // (it snaps back to the start of an audio chunk), so each retry asks for
    // that much more. If that overshoots the song's start by a lot, go back
    // to the closest landing that was still before it.
    const first = Math.min(length - 1, sec + 0.5);
    let aim = first;
    let pos = NaN;
    let early = null; // closest landing before the start: { aim, pos }

    // First choice: set the audio position itself, which lands on the exact
    // second. The progress-bar gesture below is the fallback.
    let direct = false;
    for (let attempt = 0; attempt < 3 && !stale() && !onTarget(pos, sec); attempt++) {
      if (!(await pageSeek(sec, length))) break;
      direct = true;
      pos = await settle(sec, playerPosition());
      trace.push(`direct: →${pos}`);
    }
    if (!direct) trace.push('direct seek unavailable');
    for (let attempt = 0; !direct && attempt < 4 && !stale() && !onTarget(pos, sec); attempt++) {
      const before = playerPosition();
      if (!scrubTo(timeline(), aim / length)) {
        trace.push('bar has no size');
        break;
      }
      pos = await settle(sec, before);
      trace.push(`${Math.round(aim)}: ${before}→${pos}`);
      if (stale()) break;
      if (!Number.isFinite(pos) || Math.abs(pos - before) <= 3) continue; // did not move yet; try again
      if (pos < sec) {
        if (!early || pos > early.pos) early = { aim, pos };
        aim = Math.min(length - 1, aim + (sec - pos) + 0.5);
      } else if (pos > sec + 5) {
        if (early) {
          scrubTo(timeline(), early.aim / length);
          pos = await settle(sec, pos);
          trace.push(`back to ${Math.round(early.aim)}: →${pos}`);
        }
        break;
      }
    }

    // Whatever happened above, the song should be playing afterwards.
    for (let i = 0; i < 6 && !isPlaying(); i++) await sleep(150);
    if (stale()) return finish(false);
    if (!isPlaying()) press(document.querySelector('.playControls__play'));
    return finish(Math.abs(pos - sec) <= 10);
  }

  // ------------------------------------------------------------------ scan

  const nativeIdentify = (payload) =>
    ext.runtime.sendMessage({ type: 'identify', ...payload }).catch((err) => ({
      ok: false,
      native: false,
      error: String(err?.message ?? err),
    }));

  // One "1:05:30 Artist - Title" line per song: the bare timestamp at the start
  // of the line is the form SoundCloud turns into a link that seeks the track.
  // With the "skip uncertain" setting on, the dimmed rows are left out.
  const toText = (entries) =>
    entries.filter((e) => !prefs.skipUncertain || e.sure).map((e) => `${fmtTime(e.start)} ${[e.match.artist, e.match.title].filter(Boolean).join(' - ')}`).join('\n');

  function finishedActions(track, entries) {
    ui.setActions([
      {
        label: 'Copy tracklist',
        primary: true,
        onClick: async (btn) => {
          await copyText(toText(entries), btn);
          btn.textContent = 'Copied';
          setTimeout(() => (btn.textContent = 'Copy tracklist'), 1500);
        },
      },
      { label: 'Rescan', onClick: () => scan(track, { force: true }) },
    ]);
  }

  async function scan(track, { force = false } = {}) {
    const id = ++runId;
    const alive = () => id === runId;
    const cacheKey = CFG.cachePrefix + track.id;
    // Nothing is shown for a jump that did not land: seekTo already retried,
    // and the next click (which replaces any jump still waiting) tries again.
    const onSeek = (sec) => seekTo(sec, track);

    // Results are written to the cache while the scan runs, so a reload or a
    // later visit picks up where it stopped instead of starting over.
    const samples = [];
    let saveTimer = null;
    let complete = false;
    const saveNow = () => {
      clearTimeout(saveTimer);
      saveTimer = null;
      return ext.storage.local
        .set({ [cacheKey]: { v: 5, at: Date.now(), complete, samples } })
        .catch(() => {});
    };
    const saveSoon = () => {
      saveTimer ??= setTimeout(saveNow, 1500);
    };
    const timeKey = (t) => Math.round(t * 10);

    // Looks up the covers Shazam did not have, one by one and once per visit,
    // without holding up the scan.
    const asked = new Set();
    let finding = false;
    const findCovers = async () => {
      if (finding) return;
      finding = true;
      try {
        while (alive()) {
          const entry = buildTracklist(samples).find((e) => !e.match.artworkURL && !asked.has(e.key));
          if (!entry) break;
          asked.add(entry.key);
          const artworkURL = await findCover(entry.match);
          if (!alive()) return;
          if (!artworkURL) continue;
          for (const s of samples) {
            if (s.match && keyOf(s.match) === entry.key) s.match.artworkURL ??= artworkURL;
          }
          ui.showEntries(buildTracklist(samples), onSeek, '');
          await saveNow();
        }
      } catch {
        // No answer: the next visit tries again.
        return;
      }
      finding = false;
    };

    // Measures the tempo of songs from scans saved before that was done. A few
    // samples of each are enough. This is a bonus: it says nothing when it
    // fails, and the next visit tries again.
    const PER_SONG = 5;
    const unmeasured = () =>
      buildTracklist(samples).flatMap((e) => {
        const own = e.samples.filter((s) => !s.under);
        const todo = own.filter((s) => s.bpm === undefined);
        return todo.slice(0, Math.max(0, PER_SONG - (own.length - todo.length)));
      });
    const findTempos = async () => {
      const queue = unmeasured();
      if (!queue.length) return;
      const pl = await resolvePlaylist(track, current.clientId);
      const segmentAt = new Map(pl.segments.map((x, i) => [timeKey(x.start), i]));
      const measure = async () => {
        while (alive() && queue.length) {
          const sample = queue.shift();
          const i = segmentAt.get(timeKey(sample.time));
          if (i === undefined) continue;
          const { segments } = sliceFor(pl, i);
          const res = await nativeIdentify({ init: pl.init, segments, ext: pl.ext, window: CFG.window, measure: true });
          if (!res?.ok) return;
          sample.bpm = res.bpm ?? null;
          saveSoon();
          if (alive()) ui.showEntries(buildTracklist(samples), onSeek, '');
        }
      };
      await Promise.all(Array.from({ length: CFG.concurrency }, measure));
    };

    try {
      if (force) {
        await ext.storage.local.remove(cacheKey);
      } else {
        const cached = (await ext.storage.local.get(cacheKey))[cacheKey];
        if (!alive()) return;
        if (Array.isArray(cached?.samples)) {
          samples.push(...cached.samples);
          // Older scans tried fewer tempos and did not check doubtful songs,
          // so they carry on with that instead of counting as finished. The same
          // goes for version 4, which did not listen for where songs start.
          if (!(cached.v >= 4)) {
            for (const s of samples) {
              if (s.match && !s.weak) continue;
              s.match = null;
              delete s.weak;
              delete s.tempos;
            }
          } else if (cached.v >= 5 && cached.complete) {
            complete = true;
            const entries = buildTracklist(samples);
            ui.showEntries(entries, onSeek, 'Shazam did not recognise anything in this set.');
            ui.setStatus(`${entries.length} tracks (saved)`);
            finishedActions(track, entries);
            findCovers();
            findTempos().catch(() => {});
            return;
          }
        }
      }

      ui.setActions([]);
      if (samples.length) {
        ui.showEntries(buildTracklist(samples), onSeek, 'Resuming…');
        ui.setStatus('resuming…', { busy: true });
      } else {
        ui.showMessage('Locating the audio stream…');
        ui.setStatus('starting…', { busy: true });
      }

      const clientId = current.clientId;
      if (!clientId) throw new Error('Could not find the SoundCloud client id on this page. Reload and try again.');
      let pl = await resolvePlaylist(track, clientId);
      if (!alive()) return;

      const sampleAt = new Map(samples.filter((s) => !s.original && !s.under).map((s) => [timeKey(s.time), s]));
      const sampleOf = (segIdx) => sampleAt.get(timeKey(pl.segments[segIdx].start));
      const fullPlan = planSamples(pl);
      let plan = []; // segments the current pass asks about
      let pass = {}; // { label, tempos, extra }
      let extras = 0;
      let cursor = 0;
      let done = 0;
      let failures = 0;
      let failed = 0;
      let fatal = null;
      let stopped = false;
      let refreshing = null;
      let generation = 0;

      const refresh = (seenGeneration) => {
        if (seenGeneration !== generation) return refreshing ?? Promise.resolve();
        refreshing ??= resolvePlaylist(track, clientId)
          .then((fresh) => {
            if (fresh.segments.length === pl.segments.length) pl = fresh;
            generation += 1;
          })
          .finally(() => (refreshing = null));
        return refreshing;
      };

      const render = () => {
        const entries = buildTracklist(samples);
        ui.showEntries(entries, onSeek, 'Listening… nothing recognised yet.');
        // A sample without a match is only half done until its second pass.
        let settled = 0;
        for (const x of sampleAt.values()) settled += x.match || x.tempos ? 1 : 0.5;
        ui.setStatus(`${done}/${plan.length} ${pass.label} · ${entries.length} tracks`, {
          busy: true,
          progress: Math.min(1, settled / (fullPlan.length + extras)),
        });
        findCovers();
      };

      ui.setActions([{ label: 'Stop', onClick: () => (stopped = true) }]);

      const worker = async () => {
        while (alive() && !fatal && !stopped && cursor < plan.length) {
          const segIdx = plan[cursor++];
          let res;
          for (let attempt = 0; attempt < 2; attempt++) {
            const gen = generation;
            const slice = sliceFor(pl, segIdx);
            const request = { init: pl.init, segments: slice.segments, ext: pl.ext, window: CFG.window };
            if (pass.tempos) request.tempos = true;
            res = await nativeIdentify(request);
            if (res?.ok || ![401, 403, 410].includes(res?.status)) break;
            // Signed segment URLs expire; fetch a fresh playlist and retry once.
            await refresh(gen).catch(() => {});
          }
          const time = pl.segments[segIdx].start;
          if (res?.ok) {
            // Keep the result even if the user has navigated away meanwhile.
            let sample = sampleOf(segIdx);
            if (!sample) {
              sample = { time };
              if (pass.extra) sample.extra = true;
              samples.push(sample);
              sampleAt.set(timeKey(time), sample);
            }
            sample.match = res.match ?? null;
            if (pass.tempos) sample.tempos = true;
            if (res.rate) sample.rate = res.rate;
            if (res.weak) sample.weak = true;
            if (res.match) sample.bpm = res.bpm ?? null; // null: no steady beat
            saveSoon();
          }
          if (!alive()) return;
          done += 1;
          if (res?.ok) {
            failures = 0;
          } else {
            failures += 1;
            failed += 1;
            // Shazam's 401s can be transient, so only give up on them when
            // nothing has ever matched or they keep coming.
            const hopeless = res?.fatal && (samples.length === 0 ? failures >= 2 : failures >= 6);
            if (res?.native === false || hopeless || failures >= 8) fatal = res?.error || 'The native app did not answer.';
          }
          render();
        }
      };
      const going = () => alive() && !fatal && !stopped;
      const runPass = async (segments, nextPass) => {
        if (!going() || !segments.length) return;
        plan = segments;
        pass = nextPass;
        cursor = 0;
        done = 0;
        render();
        await Promise.all(Array.from({ length: CFG.concurrency }, worker));
      };
      const allSegments = pl.segments.map((_, i) => i);
      const runPasses = async (segments, label, extra = false) => {
        // While resuming, what was already sampled is skipped.
        await runPass(segments.filter((i) => !sampleOf(i)), { label, extra });
        // Samples without a match are tried again at other tempos, because DJs
        // speed songs up or slow them down further than Shazam allows.
        const blank = (i) => sampleOf(i) && !sampleOf(i).match && !sampleOf(i).tempos;
        await runPass(allSegments.filter(blank), { label: 'gaps', tempos: true });
      };

      // Songs named in the description that Shazam did not find (it may not
      // have them at all) are compared with their own upload on SoundCloud.
      // This is a bonus: when it fails, the scan still counts as finished.
      const findOriginals = async () => {
        const listed = listedSongs(track.description);
        for (const [n, song] of listed.entries()) {
          if (!going()) return;
          const entries = buildTracklist(samples);
          const entryOf = (x) => entries.find((e) => isListedAs(x, e.match));
          if (entryOf(song)) continue;
          ui.setStatus(`finding missing songs ${n + 1}/${listed.length}`, { busy: true, progress: 1 });
          // It plays somewhere between the songs listed around it, and may
          // go on for a while underneath the next one.
          const from = listed.slice(0, n).map(entryOf).findLast(Boolean)?.start ?? 0;
          const to = (listed.slice(n + 1).map(entryOf).find(Boolean)?.first ?? pl.duration) + 60;
          const segments = allSegments.filter((i) => {
            const x = pl.segments[i];
            return x.start >= from && x.start <= to && x.start + CFG.window / 2 < pl.duration;
          });
          const candidates = await searchOriginals(song, track.id, clientId).catch(() => []);
          for (const upload of candidates) {
            const match = {
              ...namesFor(song, upload.title),
              artworkURL: upload.artwork_url ?? upload.user?.avatar_url,
              soundcloudURL: upload.permalink_url,
            };
            // About every 20 seconds is enough: a song plays for longer than that.
            const hits = await locate(upload, match, segments, 19).catch(() => []);
            if (!going()) return;
            if (!hits.length) continue;
            samples.push(...hits);
            saveSoon();
            break;
          }
        }
      };

      // Asks about one slice for the steps below. A request that fails, as some
      // do, is tried once more, or a song could be missed.
      const askAbout = async (segIdx, extra) => {
        let res;
        for (let attempt = 0; attempt < 2 && !res?.ok && going(); attempt++) {
          const gen = generation;
          const { segments } = sliceFor(pl, segIdx);
          res = await nativeIdentify({ init: pl.init, segments, ext: pl.ext, window: CFG.window, ...extra });
          if ([401, 403, 410].includes(res?.status)) await refresh(gen).catch(() => {});
        }
        return res;
      };

      // Where `upload` plays within `segments` of the set, as samples of `match`
      // that are at least `apart` seconds apart.
      const locate = async (upload, match, segments, apart) => {
        const own = await resolvePlaylist(upload, clientId);
        if (own.snipped || own.segments.length > 90) return [];
        const reference = { init: own.init, segments: own.segments.map((x) => x.url), ext: own.ext };
        const hits = [];
        const queue = [];
        for (const i of segments) {
          if (!queue.length || pl.segments[i].start >= pl.segments[queue.at(-1)].start + apart) queue.push(i);
        }
        const listen = async () => {
          while (going() && queue.length) {
            const i = queue.shift();
            const { start: time } = pl.segments[i];
            const res = await askAbout(i, { reference });
            if (!res?.match) continue;
            hits.push({ time, match: { ...match, matchOffset: res.match.matchOffset }, rate: res.rate, bpm: res.bpm ?? null, original: true });
          }
        };
        const tried = new Set(queue);
        await Promise.all(Array.from({ length: CFG.concurrency }, listen));
        // A position on its own proves nothing yet: listen right around it.
        const alone = hits.filter((a) => !hits.some((b) => b !== a && inStep(a, b)));
        for (const { time } of alone) {
          const i = pl.segments.findIndex((x) => x.start === time);
          for (const k of [i - 1, i + 1, i + 2]) {
            if (segments.includes(k) && !tried.has(k)) {
              tried.add(k);
              queue.push(k);
            }
          }
        }
        await Promise.all(Array.from({ length: CFG.concurrency }, listen));
        // Only positions that move along with the set are the song itself, and
        // not just a sound it shares with another one.
        return hits.filter((a) => hits.some((b) => b !== a && inStep(a, b)));
      };

      // A song first recognised well into it was either mixed in quietly or
      // started partway through. Which one is settled by listening for it from
      // where its beginning would be: by comparing with an upload of the song,
      // or, if there is none, by asking Shazam with the louder song held back.
      // This is a bonus too.
      const findStarts = async () => {
        const late = buildTracklist(samples).filter((e) => e.sure && e.first - courseOf(e.samples).begin > CFG.lead);
        let n = 0;
        const showCount = () => ui.setStatus(`validating timestamps ${n}/${late.length}`, { busy: true, progress: 1 });
        const findStart = async ({ key }) => {
          const entry = buildTracklist(samples).find((e) => e.key === key);
          if (!entry?.sure) return;
          const { begin, speed } = courseOf(entry.samples);
          if (entry.first - begin <= CFG.lead) return;
          const onCourse = (time, match) => Math.abs(match.matchOffset - (time - begin) * speed) <= 3;
          const earliest = Math.max(begin - 10, entry.first - CFG.blend);
          const between = (from, to) => allSegments.filter((i) => pl.segments[i].start >= from && pl.segments[i].start <= to);
          const add = (hits) => {
            const known = new Set(entry.samples.filter((s) => s.original || s.under).map((s) => timeKey(s.time)));
            for (const h of hits) {
              if (known.has(timeKey(h.time))) continue;
              known.add(timeKey(h.time));
              samples.push({ ...h, under: true });
            }
            saveSoon();
            ui.showEntries(buildTracklist(samples), onSeek, '');
          };

          const title = (entry.match.title ?? '').replace(/\s*[([](feat|ft|with|radio edit|original|.*remaster)[^)\]]*[)\]]/gi, '');
          const uploads = await searchOriginals({ artist: entry.match.artist ?? '', title }, track.id, clientId).catch(() => []);
          let hits = [];
          for (const upload of uploads) {
            if (!going()) return;
            const compare = async (from, to) => (await locate(upload, entry.match, between(from, to), 9).catch(() => []))
              .filter((h) => onCourse(h.time, h.match));
            // Around the first sample to begin with: an upload that is not
            // heard there is another version and proves nothing.
            hits = await compare(entry.first - 5, entry.first + 25);
            if (!hits.length) continue;
            hits.push(...(await compare(earliest, entry.first + 5)));
            break;
          }
          if (!going()) return;
          if (hits.length) {
            add(hits);
            return;
          }

          const listen = async (i) => {
            const { start: time } = pl.segments[i];
            const res = await askAbout(i, { under: speed });
            const match = res?.matches?.find((m) => keyOf(m) === key && onCourse(time, m));
            return match && { time, match: { ...entry.match, matchOffset: match.matchOffset }, rate: 1 / speed };
          };
          // The earliest place counts, so a few are asked about at a time.
          const places = between(earliest, entry.first - 5);
          while (going() && places.length) {
            const heard = (await Promise.all(places.splice(0, 3).map(listen))).find(Boolean);
            if (heard) return add([heard]);
          }
        };
        const queue = [...late];
        const next = async () => {
          while (going() && queue.length) {
            await findStart(queue.shift());
            n += 1;
            if (going()) showCount();
          }
        };
        if (late.length) showCount();
        await Promise.all([next(), next(), next()]);
      };

      await runPasses(fullPlan, 'samples');

      // A doubtful song is settled by listening right before and after it.
      const doubtful = buildTracklist(samples).filter((e) => !e.sure).flatMap((e) => e.samples);
      const around = new Set();
      for (const { time } of doubtful) {
        around.add(pl.segments.findLastIndex((x) => x.start <= time - 8));
        around.add(pl.segments.findIndex((x) => x.start >= time + 8 && x.start + CFG.window / 2 < pl.duration));
      }
      const nearby = [...around].filter((i) => i >= 0 && !sampleOf(i));
      extras = nearby.length;
      await runPasses(nearby, 'checks', true);
      if (going() && failed === 0) for (const x of doubtful) x.checked = true;

      if (going()) await findOriginals();
      if (going()) await findStarts();

      complete = !fatal && !stopped && alive() && failed === 0;
      await saveNow();
      if (!alive()) return;

      const entries = buildTracklist(samples);
      ui.showEntries(entries, onSeek, 'Shazam did not recognise anything in this set.');
      findCovers();
      if (complete) findTempos().catch(() => {});
      if (fatal) {
        if (!entries.length) ui.showMessage(fatal, true);
        ui.setStatus(entries.length ? `${entries.length} tracks · interrupted: ${fatal}` : 'failed');
        ui.setActions([
          { label: 'Continue', primary: true, onClick: () => scan(track) },
          { label: 'Start over', onClick: () => scan(track, { force: true }) },
        ]);
        return;
      }
      if (!complete) {
        ui.setStatus(`${entries.length} tracks (${stopped ? 'stopped early' : `${failed} samples failed`})`);
        ui.setActions([
          { label: 'Continue', primary: true, onClick: () => scan(track) },
          {
            label: 'Copy tracklist',
            onClick: async (btn) => {
              await copyText(toText(entries), btn);
              btn.textContent = 'Copied';
              setTimeout(() => (btn.textContent = 'Copy tracklist'), 1500);
            },
          },
        ]);
        return;
      }
      ui.setStatus(`${entries.length} tracks${pl.snipped ? ' · preview only' : ''}`);
      finishedActions(track, entries);
    } catch (err) {
      if (samples.length) await saveNow();
      if (!alive()) return;
      ui.showMessage(String(err?.message ?? err), true);
      ui.setStatus('failed');
      ui.setActions([{ label: 'Try again', primary: true, onClick: () => scan(track) }]);
    }
  }

  // ------------------------------------------------------------ navigation

  async function onPage() {
    const id = ++runId;
    current = null;
    if (!looksLikeTrackPath(location.pathname)) {
      ui.unmount();
      return;
    }
    let hydration;
    try {
      hydration = await loadHydration(location.origin + location.pathname);
    } catch {
      hydration = [];
    }
    if (id !== runId) return;
    const track = hydration.find((h) => h.hydratable === 'sound')?.data;
    if (!track || track.kind !== 'track') {
      ui.unmount();
      return;
    }
    current = { track, clientId: clientIdFromPage(hydration) };

    if (track.duration / 1000 >= CFG.autoMinDuration) {
      ui.brief(false);
      scan(track);
    } else {
      // Probably a single song: stay out of the way unless asked.
      ui.setStatus('single track');
      ui.showMessage('This looks like a single track, not a set.');
      const identify = () => {
        ui.brief(false);
        scan(track);
      };
      ui.setActions([{ label: 'Identify anyway', primary: true, onClick: identify }]);
      ui.brief(true);
    }
  }

  // ------------------------------------------------- timestamps on the page
  // SoundCloud shows a pasted tracklist as plain text. Lines that start with
  // a timestamp ("4:20 Artist - Title") in the description or in comments are
  // made clickable here, jumping the player the same way the panel does.

  const STAMP = /(^|\n)([ \t]*)((?:\d{1,2}:)?\d{1,2}:\d{2})(?=[ \t]+\S)/g;
  const SKIP = 'a, button, input, textarea, select, script, style, [contenteditable], .playControls, tracklister-panel';

  function linkifyTimestamps() {
    const track = current?.track;
    const scope = document.querySelector('#content') ?? document.body;
    if (!track || !scope) return;
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.nodeValue.includes(':') && !node.parentElement?.closest(SKIP)
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT,
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const text = node.nodeValue;
      STAMP.lastIndex = 0;
      if (!STAMP.test(text)) continue;
      STAMP.lastIndex = 0;
      const parts = document.createDocumentFragment();
      let last = 0;
      for (let m; (m = STAMP.exec(text)); ) {
        const start = m.index + m[1].length + m[2].length;
        const [a, b, c] = m[3].split(':').map(Number);
        const sec = c === undefined ? a * 60 + b : a * 3600 + b * 60 + c;
        if (sec * 1000 > track.duration) continue;
        parts.append(text.slice(last, start));
        const link = document.createElement('a');
        link.textContent = m[3];
        link.href = `#t=${m[3]}`;
        link.title = 'Jump to this point';
        link.style.cssText = 'color: #f50; cursor: pointer; text-decoration: none;';
        link.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (current?.track) seekTo(sec, current.track);
        });
        parts.append(link);
        last = start + m[3].length;
      }
      if (!last) continue;
      parts.append(text.slice(last));
      node.replaceWith(parts);
    }
  }
  setInterval(linkifyTimestamps, 1500);

  // SoundCloud is a single-page app, so watch for in-page navigation.
  let lastPath = null;
  const tick = () => {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    onPage();
  };
  loadPrefs().finally(() => {
    tick();
    setInterval(tick, 700);
  });

  // Follow SoundCloud's player: highlight the song playing right now.
  setInterval(() => ui.settle(), 300);
  setInterval(() => {
    const track = current?.track;
    ui.highlight(track && isLoadedInPlayer(track) ? playerPosition() : null);
  }, 500);
})();
