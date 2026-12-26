// Tracklister content script.
// On the page of a DJ set it picks short slices spread across the whole set, and asks
// the native app extension to identify each slice with ShazamKit. Nothing is played.
// Where the audio comes from and everything else that depends on the site is in
// soundcloud.js and youtube.js; see "the site" below.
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
    guesses: 8, // a set with more doubtful songs than this for every sure one is music Shazam does not know
    cachePrefix: 'tl1:',
    waitCheck: 500, // ms between looks at what the audio is waiting for
    liveKeep: 12 * 3600, // seconds that the songs of a live stream are remembered
    liveRetry: 3000, // ms until a live stream is asked again when it had nothing new
    recordingAfter: 2 * 60e3, // ms after a stream ended until its recording is first looked for,
    recordingEvery: 5 * 60e3, // then between looks,
    recordingTries: 24, // and how often
  };

  let runId = 0;
  // A scan can finish saving after navigation, until another scan owns that key.
  const writers = new Map();
  function beginScan(track, samples, state) {
    const id = ++runId;
    const cacheKey = CFG.cachePrefix + track.id;
    writers.set(cacheKey, id);
    const save = () => {
      if (writers.get(cacheKey) === id) store({ [cacheKey]: { v: 5, at: Date.now(), ...state(), samples } });
    };
    return { cacheKey, alive: () => id === runId, save };
  }
  let current = null; // the track on the page
  let nowPlaying = null; // of a live stream: when the song that plays right now was heard last

  // ---------------------------------------------------------------- helpers

  const fmtTime = (sec) => {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  };

  // The time of day of a moment given in seconds, as on a clock: "18:05".
  const clockTime = (sec) => new Date(sec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  const icon = (d) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
    return svg;
  };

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
    if (pl.inOrder) return idxs;
    // Coarse-to-fine order: the whole set gets an outline first, then detail.
    const order = [];
    for (const [mod, rem] of [[4, 0], [4, 2], [2, 1]]) {
      idxs.forEach((segIdx, k) => {
        if (k % mod === rem) order.push(segIdx);
      });
    }
    return order;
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
    return moved > 0 && passed > 0 && passed <= 120 && Math.abs(moved - passed / (b.rate ?? a.rate ?? 1)) <= passed * 0.12 + 1;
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

  // Half and double a tempo fit the same beat, and which of them a song is said
  // to have is a habit that goes with its style: DJs count dance music between
  // 95 and 190 (drum and bass at 174, not at 87), and other music is counted
  // between 80 and 160 (hip-hop at 90, not at 180). Nothing known about a song
  // counts as dance music, which is what DJ sets mostly are.
  const DANCE = ['dance', 'electro', 'house', 'techno', 'trance', 'drum', 'jungle', 'break', 'garage', 'hardcore', 'dubstep', 'bass'];
  // Not counted that way, even when Shazam files them under dance as well.
  const NOT_DANCE = ['hip-hop', 'hip hop', 'rap', 'r&b', 'reggae', 'dancehall', 'downtempo', 'ambient', 'lounge', 'chill'];
  function tempoRange(genres) {
    const names = genres.map((g) => String(g).toLowerCase());
    const has = (words) => names.some((name) => words.some((word) => name.includes(word)));
    return !names.length || (has(DANCE) && !has(NOT_DANCE)) ? [95, 190] : [80, 160];
  }
  // Half or double `tempo`, as often as it takes to be within the range.
  function foldTempo(tempo, [low, high]) {
    if (!Number.isFinite(tempo) || !(tempo > 0)) return tempo;
    while (tempo < low) tempo *= 2;
    while (tempo >= high) tempo /= 2;
    return tempo;
  }

  // Tempo of a song in beats per minute: `own` at its normal speed and `played`
  // as it plays in the set. What is measured is the latter; how fast its
  // samples move through the song tells the former. Unless that is known
  // (`exact`), `own` can be a few percent off.
  function tempoOf(samples) {
    // Underneath another song, that one's beat is measured.
    const own = samples.filter((s) => !s.under);
    // Single measurements can be off, during a transition for instance, so the
    // one most samples agree on counts. Half and double are the same tempo
    // here: each sample is compared at the doubling nearest to the other.
    const tempos = own.map((s) => s.bpm).filter((x) => Number.isFinite(x) && x > 0);
    const groups = tempos.map((x) => {
      const near = tempos.map((y) => [y, y / 2 ** Math.round(Math.log2(y / x))]).filter(([, moved]) => Math.abs(moved / x - 1) <= 0.02);
      return { tempos: near.map(([, moved]) => moved), unchanged: near.filter(([y, moved]) => y === moved).length };
    });
    if (!groups.length) return null;
    // Among the largest groups, the one most samples were measured at.
    const most = groups.reduce((a, b) =>
      b.tempos.length > a.tempos.length || (b.tempos.length === a.tempos.length && b.unchanged > a.unchanged) ? b : a
    );
    const measured = median(most.tempos);
    const speeds = own.flatMap((a) =>
      own.filter((b) => b.time > a.time && inStep(a, b)).map((b) => (b.match.matchOffset - a.match.matchOffset) / (b.time - a.time))
    );
    const speed = speeds.length ? median(speeds) : 1 / (own[0].rate ?? 1);
    // The song's style says whether it is this tempo or half of it.
    if (!(speed > 0) || !Number.isFinite(measured / speed)) return null;
    const tempo = foldTempo(measured / speed, tempoRange(own.flatMap((s) => s.match.genres ?? [])));
    // Doubled or halved along with it.
    return { own: tempo, played: measured * (tempo / (measured / speed)), exact: speeds.length > 0 };
  }

  // The samples of each song, also of those that are only guesses.
  function groupSamples(samples) {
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
      e.playsOn = e.samples.some((a, i) => e.samples.some((b, k) => k > i && inStep(a, b)));
      e.sure = e.playsOn || e.hits > 2;
      e.tempo = tempoOf(e.samples);
      // Shazam's own match has more links than one made from an upload.
      const named = e.samples.find((s) => !s.original)?.match;
      const soundcloudURL = e.samples.find((s) => s.match.soundcloudURL)?.match.soundcloudURL;
      if (named) e.match = { ...named, ...(soundcloudURL && { soundcloudURL }) };
      // Samples can name different releases of a song, not all with a cover.
      const artworkURL = e.match.artworkURL ?? e.samples.find((s) => s.match.artworkURL)?.match.artworkURL;
      if (artworkURL) e.match = { ...e.match, artworkURL };
    }
    return entries;
  }

  function buildTracklist(samples) {
    return tracksFromGroups(groupSamples(samples));
  }

  function tracksFromGroups(entries) {
    const kept = entries.filter(
      (e) =>
        e.sure ||
        // Doubtful, and the samples next to it did not back it up.
        (!e.samples.every((s) => s.checked || s.extra) &&
          // Doubtful, in the middle of a song that was heard both before and
          // after it: almost always a wrong guess.
          !entries.some((o) => o.hits > 1 && o !== e && o.first < e.first && o.last > e.last))
    );
    // Guesses in the middle of a song can make two entries of it. With those left out, the
    // two are next to each other, and are one again if no more than a blend is between them.
    for (let i = kept.length - 1; i > 0; i--) {
      const [a, b] = [kept[i - 1], kept[i]];
      if (a.key !== b.key || b.first - a.last > CFG.blend) continue;
      a.samples = [...a.samples, ...b.samples].sort((x, y) => x.time - y.time);
      a.hits += b.hits;
      a.first = Math.min(a.first, b.first);
      a.last = Math.max(a.last, b.last);
      a.playsOn ||= b.playsOn;
      a.sure = a.playsOn || a.hits > 2;
      a.tempo = tempoOf(a.samples);
      kept.splice(i, 1);
    }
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

  // The songs to show. Shazam names some song or other for many pieces of music that it
  // does not know, such as what a live act plays, each time another one. A few of those
  // come up again by chance, and look sure. So where there are far more guesses than
  // sure songs, only one that plays on is believed, as that does not happen by chance,
  // or one that the description names as well. (A live act that Shazam does know has few
  // guesses, but its loops do not play on.)
  function songsHeard(samples) {
    const entries = groupSamples(samples);
    const sure = entries.filter((e) => e.sure).length;
    if (entries.length - sure <= sure * CFG.guesses) return tracksFromGroups(entries);
    return buildTracklist(entries.filter((e) => e.playsOn || e.samples.some((s) => s.listed)).flatMap((e) => e.samples));
  }

  // ------------------------------------------------- tracklist in the text

  // Some tracklists have a line the wrong way round ("Title - Artist"). The
  // upload's own title, when it reads "Artist - Title", tells.
  function namesFor(listed, uploadTitle) {
    const m = (uploadTitle ?? '').match(/^(.+?) [-–—] (.+)$/);
    const within = (name, text) => wordsOf(name).every((w) => hasWord(wordsOf(text), w));
    const swapped = m && within(listed.title, m[1]) && within(listed.artist, m[2]);
    return swapped ? { artist: listed.title, title: listed.artist } : { artist: listed.artist, title: listed.title };
  }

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
      // Songlink's own logo, without the ring around it, which leaves too little room for the rest.
      "Songlink": "M10.98 .13l-2.93 .11l-.19 .1c-.11 .06-.25 .18-.32 .28c-.25 .35-.32 .01 1.25 6.48c.77 3.2 1.42 5.84 1.43 5.87c.01 .04-.01 .05-.05 .03c-.24-.09-.7-.16-1.13-.16c-.65 .01-4.11 .49-4.59 .64c-.78 .26-1.49 .77-1.96 1.43c-.22 .31-.51 .92-.6 1.25c-.17 .66-.17 1.05-.02 2.1c.13 .91 .37 1.51 .87 2.13c.72 .92 2.01 1.51 3.16 1.43c.42-.03 3.82-.5 4.16-.58c.87-.2 1.76-.83 2.28-1.6c.34-.49 .58-1.13 .64-1.71c.03-.22 .02-.24-.05-.24c-.04 0-.45 .05-.9 .11l-.83 .11l-.09 .25c-.23 .62-.74 1.12-1.34 1.29c-.36 .11-4 .61-4.23 .58c-.51-.07-1.03-.34-1.35-.7c-.3-.34-.45-.69-.54-1.32c-.17-1.15-.06-1.65 .47-2.22c.27-.29 .52-.46 .85-.58c.35-.11 4.03-.62 4.29-.59c.1 .02 .32 .07 .49 .13l.3 .09l1.19-.15c.66-.09 1.2-.17 1.21-.18c.01-.01-.53-2.21-1.18-4.88c-.66-2.68-1.19-4.89-1.18-4.89c.01-.02 1.23-.07 2.69-.12c2.67-.1 2.67-.1 2.88-.2c.25-.12 .4-.32 .47-.61c.04-.2 .02-.28-.33-1.67c-.2-.8-.4-1.52-.43-1.6c-.08-.19-.28-.38-.47-.46c-.19-.08-.26-.08-3.92 .05zM17.1 5.82c-2.9 .11-2.91 .11-3.11 .21c-.24 .12-.45 .4-.48 .66c-.03 .15 .14 .87 .99 4.32c.56 2.28 1.02 4.15 1.02 4.16c0 .01-.14-.01-.3-.05c-.23-.07-.43-.09-.88-.09c-.52 0-.83 .04-2.44 .27c-1.06 .16-1.96 .31-2.11 .36c-1.48 .48-2.5 1.73-2.7 3.31l-.03 .22l.12-.02c.06-.01 .47-.07 .9-.13c.44-.05 .79-.1 .8-.11c0 0 .03-.1 .07-.22c.16-.47 .62-.99 1.09-1.22c.31-.15 .44-.17 2.65-.48l1.7-.23l.31 .06c.67 .14 1.21 .55 1.51 1.15c.14 .28 .17 .4 .24 .9c.04 .31 .08 .67 .08 .79c0 .83-.59 1.67-1.39 1.95c-.13 .04-1.03 .19-2.18 .35l-1.95 .27l-.32-.06c-.17-.04-.39-.1-.49-.15l-.17-.08l-1.07 .18c-.58 .1-1.07 .19-1.08 .2c-.03 .04 .24 .37 .53 .64c.47 .44 1.05 .76 1.69 .93c.24 .07 .45 .09 .89 .09c.49 0 .8-.03 2.35-.25c.99-.14 1.94-.29 2.11-.33c.83-.21 1.68-.81 2.18-1.55c.43-.64 .69-1.47 .69-2.21c0-.58-.14-1.21-1.13-5.25c-.56-2.25-1.01-4.1-1-4.12c.01 0 1.21-.06 2.67-.11c2.92-.1 2.88-.1 3.14-.37c.17-.17 .28-.51 .24-.73c-.02-.08-.18-.75-.37-1.49c-.37-1.44-.42-1.56-.72-1.75c-.15-.11-.19-.12-.65-.12c-.28-.01-1.8 .04-3.4 .1z",
      // Not a service: copies the song's name. From Material Icons, like the gear.
      "Copy song": "M16 1H4a2 2 0 00-2 2v14h2V3h12V1zm3 4H8a2 2 0 00-2 2v14a2 2 0 002 2h11a2 2 0 002-2V7a2 2 0 00-2-2zm0 16H8V7h11v14z"
  };

  const CHECK = 'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z';
  const NOTE = 'M12 3v10.55A4 4 0 1 0 14 17V7h4V3z';

  // User preferences, shared by every page.
  const SERVICE_IDS = Object.keys(ICONS);
  // Offered in the settings, but switched off until the user wants them.
  const OFF_BY_DEFAULT = new Set(['Deezer', 'Discogs', 'Songlink']);
  const byDefault = (id) => ({ id, on: !OFF_BY_DEFAULT.has(id) });
  const prefs = { services: SERVICE_IDS.map(byDefault), flipped: false, skipUncertain: false };

  async function loadPrefs() {
    try {
      const saved = (await ext.storage.local.get('prefs')).prefs;
      if (!saved) return;
      const known = (saved.services ?? [])
        .map((x) => (x?.id === 'More…' ? { ...x, id: 'Songlink' } : x)) // its name before
        .filter((x) => SERVICE_IDS.includes(x?.id));
      const missing = SERVICE_IDS.filter((id) => !known.some((x) => x.id === id));
      prefs.services = [...known.map((x) => ({ id: x.id, on: x.on !== false })), ...missing.map(byDefault)];
      prefs.flipped = !!saved.flipped;
      prefs.skipUncertain = !!saved.skipUncertain;
    } catch {
      // Keep the defaults.
    }
  }
  // Nothing waits for this. In a page that is open while the extension is updated, Chrome
  // never answers at that moment, and throws at once from then on.
  const store = async (items) => {
    try {
      await ext.storage.local.set(items);
    } catch {
      // The next visit does without it.
    }
  };
  const savePrefs = () => store({ prefs });

  // "Artist - Title" on one line.
  const songName = (match) => [match.artist, match.title].filter(Boolean).join(' - ').replace(/\s+/g, ' ').trim();

  // Links for one matched song, in the user's order and without the services
  // they switched off. Apple Music and Shazam are exact (they come from the
  // match); the others open that service's search for the song, and Songlink
  // has the exact page on many services. "Copy song"
  // has the text to copy in place of an address.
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
      Songlink: apple && songLink(apple),
      'Copy song': songName(match),
    };
    const titles = { Songlink: 'More services on Songlink', 'Copy song': 'Copy artist and title' };
    const exact = new Set(['Apple Music', 'Shazam', ...(original ? ['SoundCloud'] : [])]);
    return prefs.services
      .filter((x) => x.on && urls[x.id])
      .map(({ id }) => [id, urls[id], titles[id] ?? (exact.has(id) ? id : `Search on ${id}`)]);
  }

  // How the panel looks on every site. Each adds its own style to it. No colour here
  // belongs to one of them: what stands out does so in greys.
  const STYLE = `
    :host { all: initial; }
    .panel {
      position: relative; display: flex; flex-direction: column; overflow: hidden;
      font: 13px/1.35 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; color: #f2f2f2;
      /* What stands out, the same pointed at, what is written on it, and its tint behind a row. */
      --mark: #e6e6e6; --mark-hover: #fff; --mark-ink: #0f0f0f; --mark-tint: rgba(255,255,255,.13);
    }
    header { display: flex; align-items: center; gap: 8px; padding: 12px 16px; user-select: none; }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--mark); flex: none; }
    .dot.busy { animation: pulse 1s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: .25; } }
    .title { font-weight: 600; }
    .status { color: #a0a0a0; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    button {
      font: inherit; color: #f2f2f2; background: #333; border: 0; border-radius: 6px;
      padding: 4px 9px; cursor: pointer;
    }
    button:hover { background: #444; }
    button.primary { background: var(--mark); color: var(--mark-ink); }
    button.primary:hover { background: var(--mark-hover); }
    .bar { height: 2px; background: #333; }
    .bar > i { display: block; height: 100%; width: 0; background: var(--mark); transition: width .2s; }
    .body, .settings { overflow-y: auto; overscroll-behavior: contain; }
    .msg { padding: 16px; color: #c8c8c8; }
    .msg.error { color: #ff8a80; }
    .row { display: flex; align-items: center; gap: 12px; padding: 8px 16px; cursor: pointer; border-top: 1px solid #2c2c2c; }
    /* A live stream cannot be moved to a song. */
    .panel.live .row { cursor: default; }
    .row:hover { background: rgba(255,255,255,.05); }
    .row.current { position: relative; background: var(--mark-tint); }
    /* The mark of the row that plays stands clear of the row's edges, so that on
       the first row it does not run into the bar above it. */
    .row.current::before { content: ""; position: absolute; left: 0; top: 10px; bottom: 10px; width: 3px;
      border-radius: 0 3px 3px 0; background: var(--mark); }
    .row.weak .song, .row.weak .artist, .row.weak .bpm, .row.weak .art img, .row.weak .art svg { opacity: .6; }
    .art { position: relative; display: grid; place-items: center; flex: none; width: 40px; height: 40px; padding: 0;
      border-radius: 4px; overflow: hidden; }
    .art, .art:hover { background: linear-gradient(135deg, #4a4a4a, #2b2b2b); }
    .time { position: absolute; z-index: 1; inset: 0; display: grid; place-items: center; background: rgba(0,0,0,.7); color: #fff;
      font-size: 10px; font-weight: 600; font-variant-numeric: tabular-nums; opacity: 0; transition: opacity .12s; }
    .art:hover .time, .art:focus-visible .time { opacity: 1; }
    /* The badge follows the last word of the title. After one that does not fit on
       two lines it has a place of its own, so that it is not cut off with the title. */
    .head .song { margin-right: 8px; }
    .head.long { display: flex; align-items: flex-end; }
    .bpm { display: inline-block; flex: none; padding: 0 5px; border-radius: 4px; background: rgba(255,255,255,.1); color: #c8c8c8;
      font-size: 10px; font-weight: 600; line-height: 15px; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .bpm:empty { display: none; }
    .art svg { width: 16px; height: 16px; fill: #8c8c8c; }
    /* A cover that is dimmed lets through what is behind it. */
    .art:has(img:not([hidden])) svg { visibility: hidden; }
    .art img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .meta { position: relative; min-width: 0; flex: 1; }
    .names { overflow-wrap: anywhere; }
    .long .song, .artist { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
    .links a { text-decoration: none; }
    .song { font-weight: 600; }
    /* Has its line also without a name, so that the services never cover the title. */
    .artist { margin-top: 2px; min-height: 18px; color: #a0a0a0; }
    /* The services show at the right while the song is pointed at. They lie over the end
       of the artist's last line, which fades out before them, so that they need no room
       of their own and nothing moves. Each is 20 pixels wide, and all of them fit on one
       line in the 320 pixels of the smaller cover. The padding reaches the edges of the
       row, so that a click just beside a service does not jump to the song. */
    .links { position: absolute; right: -16px; bottom: -8px; height: 18px; padding: 4px 13px 8px 6px; cursor: default; display: flex; align-items: center; opacity: 0; pointer-events: none; }
    .row:is(:hover, :has(:focus-visible)) .links { opacity: 1; pointer-events: auto; }
    .row:is(:hover, :has(:focus-visible)) .names:not(:has(+ .links:empty)) .artist {
      --clear: calc(var(--services) * 20px);
      mask: linear-gradient(#000 0 0) top / 100% calc(100% - 18px) no-repeat,
        linear-gradient(to left, transparent var(--clear), #000 calc(var(--clear) + 28px)) bottom / 100% 18px no-repeat;
    }
    .links:empty { display: none; }
    /* No gaps in between, where a click would do nothing. */
    .links a, .links button { display: inline-flex; padding: 2px 3px; color: #a0a0a0; overflow: visible; }
    .links button { background: none; border-radius: 0; }
    .links a:hover, .links button:hover, .links button.copied { color: var(--mark-hover); }
    .links svg { width: 14px; height: 14px; fill: currentColor; display: block; }
    .gear { background: none; padding: 2px 4px; display: flex; color: #a0a0a0; }
    .gear:hover, .gear.on { background: none; color: var(--mark-hover); }
    .gear svg { width: 15px; height: 15px; fill: currentColor; display: block; }
    .settings { display: none; padding: 6px 0; }
    .panel.configuring .settings { display: block; }
    .panel.configuring .body, .panel.configuring .actions { display: none; }
    .settings h4 { margin: 10px 16px 6px; font-size: 11px; font-weight: 600; color: #a0a0a0; text-transform: uppercase; letter-spacing: .04em; }
    .svc { display: flex; align-items: center; padding: 0 10px 0 16px; }
    .svc.dragging { background: #2e2e2e; }
    .svc .toggle { display: flex; align-items: center; gap: 8px; flex: 1; padding: 5px 0; cursor: pointer; }
    .svcs .toggle { cursor: grab; user-select: none; -webkit-user-select: none; }
    .svc.off .name, .svc.off .toggle svg { opacity: .4; }
    .svc svg { width: 15px; height: 15px; fill: #c8c8c8; flex: none; }
    .svc .grip { display: flex; padding: 5px 6px; cursor: grab; touch-action: none; }
    .svc .grip svg { fill: #6f6f6f; }
    .svc .grip:hover svg, .svc.dragging .grip svg { fill: var(--mark-hover); }
    /* A box of our own, since the browser's is light whether it is ticked or not:
       an empty outline when off, filled with a tick on it when on. */
    .svc input {
      appearance: none; -webkit-appearance: none; box-sizing: border-box; flex: none;
      display: grid; place-content: center; width: 14px; height: 14px; margin: 0;
      border: 1.5px solid #8a8a8a; border-radius: 4px; background: none; cursor: pointer;
    }
    .svc input:hover { border-color: var(--mark-hover); }
    .svc input:checked { border-color: var(--mark); background: var(--mark); }
    .svc input:checked:hover { border-color: var(--mark-hover); background: var(--mark-hover); }
    .svc input:checked::after {
      content: ""; width: 3px; height: 7px; margin-top: -2px;
      border: solid var(--mark-ink); border-width: 0 2px 2px 0; transform: rotate(45deg);
    }
    .svc input:focus-visible { outline: 2px solid var(--mark-hover); outline-offset: 2px; }
    .status.wrap { white-space: normal; user-select: text; font-size: 11px; }
    .actions { display: flex; gap: 8px; margin-top: auto; padding: 12px 16px; border-top: 1px solid #2c2c2c; }
    .actions:empty { display: none; }
    /* An action stays as wide as the label it came with, whatever it says later
       ("Copied"), so the ones beside it do not move. */
    .actions button { display: grid; }
    .actions button::after { content: attr(data-label); height: 0; overflow: hidden; visibility: hidden; }
  `;

  // The panel can live in either document, and the clipboard belongs to the
  // one that was clicked.
  const copyText = (text, from) => (from.ownerDocument.defaultView ?? window).navigator.clipboard.writeText(text);

  // ------------------------------------------------------------- the site
  // What differs from one site to the other is in soundcloud.js and youtube.js. The
  // manifest has the one for the page run before this script. It has:
  //   pageKey()               tells one page from another, whatever else is in its address
  //   leave(ui)               the page is being left (optional)
  //   loadTrack(alive)        the track on the page as { id, title, duration, description },
  //                           in milliseconds, or null if there is none. A live stream
  //                           has { live: true } in place of a duration
  //   openAudio(track)        its audio as { duration, segments: [{ start, duration }],
  //                           inOrder, snipped, slice(segIdx), whole() }
  //   waitingFor()            what the audio is waiting for, in a few words, when it is
  //                           slow to come; null otherwise (optional)
  //   findUploads(song, not)  uploads that may be a song (optional)
  //   hear(track)             of a live stream: what was just heard, as a slice with the
  //                           `time` on the clock that it began; null if nothing new,
  //                           { ended } once it is over
  //   recordingOf(track)      the track that a live stream has become afterwards, or null
  //   seek(sec, track, stale) moves the site's player; resolves whether it got there
  //   position(track)         where the player is in the track, or null
  //   tend(track, jump)       run now and then for the page itself (optional)
  //   STYLE, layOut(panel)    the look and the place of the panel
  //   listeningNote           added to what the panel says before the first song (optional)
  // Whether there is a saved tracklist for the track with this id.
  const saved = async (id) => !!(await ext.storage.local.get(CFG.cachePrefix + id).catch(() => ({})))[CFG.cachePrefix + id];
  const site = globalThis.tracklisterSite({
    CFG, sleep, el, icon, NOTE, prefs, savePrefs, wordsOf, hasWord, isListedAs, saved,
  });

  const ui = (() => {
    let host, root, els;
    // The site's part: where the panel is and how large.
    let layout;

    const GEAR =
      'M19.14 12.94a7.4 7.4 0 000-1.88l2.03-1.58a.5.5 0 00.12-.64l-1.92-3.32a.5.5 0 00-.61-.22l-2.39.96a7 7 0 00-1.62-.94l-.36-2.54A.5.5 0 0013.9 2h-3.8a.5.5 0 00-.49.42l-.36 2.54a7 7 0 00-1.62.94l-2.39-.96a.5.5 0 00-.61.22L2.71 8.48a.5.5 0 00.12.64l2.03 1.58a7.4 7.4 0 000 1.88l-2.03 1.58a.5.5 0 00-.12.64l1.92 3.32c.13.22.39.3.61.22l2.39-.96c.5.38 1.04.7 1.62.94l.36 2.54c.04.24.25.42.49.42h3.8c.24 0 .45-.18.49-.42l.36-2.54a7 7 0 001.62-.94l2.39.96c.22.08.48 0 .61-.22l1.92-3.32a.5.5 0 00-.12-.64zM12 15.5a3.5 3.5 0 110-7 3.5 3.5 0 010 7z';
    const GRIP = 'M9 5a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm6 0a1.5 1.5 0 110 3 1.5 1.5 0 010-3zM9 10.5a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm6 0a1.5 1.5 0 110 3 1.5 1.5 0 010-3zM9 16a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm6 0a1.5 1.5 0 110 3 1.5 1.5 0 010-3z';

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
          grip.append(icon(GRIP));
          makeDraggable(row, toggle, grip, () => {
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

    // Drag a row by its grip, icon or name: the row follows the pointer by swapping
    // places with its neighbours, and `onDrop` runs once when it is released.
    // A press on the icon or name that stays put is still a click on the checkbox.
    function makeDraggable(row, toggle, grip, onDrop) {
      const SLOP = 4; // pixels a press may wander and still be a click
      let dragged = false;
      // Letting go of a drag over the label must not tick the box. (A key press
      // on the box arrives here as a click too, with a `detail` of 0.)
      toggle.addEventListener('click', (e) => {
        if (dragged && e.detail) e.preventDefault();
      });
      row.addEventListener('pointerdown', (down) => {
        dragged = false;
        if (down.button !== 0 || down.target.matches('input')) return;
        const view = row.ownerDocument.defaultView;
        // The hand stays closed wherever the pointer goes: between two swaps it is
        // over a neighbour, and it may leave the list or the panel altogether.
        const hands = [row.getRootNode(), row.ownerDocument.documentElement].map((within) => {
          const style = el('style', null, '* { cursor: grabbing !important; }');
          return { show: () => within.append(style), hide: () => style.remove() };
        });
        const start = () => {
          dragged = true;
          row.classList.add('dragging');
          for (const hand of hands) hand.show();
        };
        if (grip.contains(down.target)) {
          down.preventDefault();
          start();
        }
        let moved = false;
        const onMove = (e) => {
          if (!dragged) {
            if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < SLOP) return;
            start();
          }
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
          for (const hand of hands) hand.hide();
          if (moved) onDrop();
        };
        // Listen on the window: moving the row in the DOM mid-drag would drop
        // a pointer capture held by anything in it.
        view.addEventListener('pointermove', onMove, true);
        view.addEventListener('pointerup', onUp, true);
        view.addEventListener('pointercancel', onUp, true);
      });
    }

    function mount() {
      if (host) {
        settle();
        return;
      }
      // Firefox also runs a new version of the extension in pages that are open. The panel of
      // the old version is still there then, and no longer does anything.
      for (const doc of [document, ...[...document.querySelectorAll('iframe')].map((frame) => frame.contentDocument)]) {
        for (const old of doc?.querySelectorAll('tracklister-panel, tracklister-tab, tracklister-cover') ?? []) old.remove();
      }
      host = document.createElement('tracklister-panel');
      root = host.attachShadow({ mode: 'closed' });
      root.append(el('style', null, STYLE + site.STYLE));
      const panel = el('div', 'panel');
      const header = el('header');
      const dot = el('span', 'dot');
      const status = el('span', 'status');
      const gear = el('button', 'gear');
      gear.setAttribute('aria-label', 'Settings');
      gear.append(icon(GEAR));
      header.append(dot, el('span', 'title', 'Tracklist'), status, gear);
      const bar = el('div', 'bar');
      const fill = el('i');
      bar.append(fill);
      const body = el('div', 'body');
      const actions = el('div', 'actions');
      const settings = el('div', 'settings');
      panel.append(header, bar, settings, body, actions);
      gear.addEventListener('click', () => {
        const on = panel.classList.toggle('configuring');
        gear.classList.toggle('on', on);
        if (on) renderSettings();
      });
      els = { panel, header, bar, dot, status, fill, body, actions, settings };
      layout = site.layOut({ host, root, els, revealCurrent });
      settle();
    }

    const settle = () => host && layout.settle();

    function unmount() {
      host?.remove();
      if (host) layout.remove?.();
      host = null;
      rows?.clear();
      currentRow = null;
    }

    // `whole` is for what has to be read to the end, even if it takes a few lines.
    function setStatus(text, { busy = false, progress = null, whole = false } = {}) {
      mount();
      els.status.textContent = text;
      els.status.classList.toggle('wrap', whole);
      els.dot.classList.toggle('busy', busy);
      els.fill.style.width = progress == null ? '0' : `${Math.round(progress * 100)}%`;
    }

    function setActions(defs) {
      mount();
      els.actions.replaceChildren(
        ...defs.map((d) => {
          const b = el('button', d.primary ? 'primary' : null, d.label);
          b.dataset.label = d.label;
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

    // Whether the title and the badge take more than two lines depends on the width of
    // the panel and the font of the site, so it is measured, again whenever that changes.
    let fitting = null;
    function fit(head) {
      head.classList.remove('long');
      head.classList.toggle('long', head.offsetHeight > 2.5 * parseFloat(getComputedStyle(head).lineHeight));
    }

    function createRow(e) {
      // All of it jumps to the song, except for the services and the edge around them.
      // By the path of the click, as the copy button may have changed its icon by now,
      // and an icon that is gone is no longer inside anything.
      const row = el('div', 'row');
      row.addEventListener('click', (event) => {
        if (!event.composedPath().includes(links)) seekHandler(Number(row.dataset.start));
      });
      const bpm = el('div', 'bpm');
      const song = el('span', 'song', e.match.title || 'Unknown title');
      const artist = el('span', 'artist', e.match.artist || '');
      const head = el('div', 'head');
      head.append(song, bpm);
      const setTempo = (tempo) => {
        const label = tempo ? `${Math.round(tempo.own)} BPM` : '';
        if (bpm.textContent !== label) bpm.textContent = label;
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
      fitting ??= new ResizeObserver((changes) => changes.forEach((change) => fit(change.target)));
      fitting.observe(head);
      names.append(head, artist);
      meta.append(names);
      const links = el('div', 'links');
      const copyButton = (text, title) => {
        const b = el('button');
        const show = (copied) => {
          b.replaceChildren(icon(copied ? CHECK : ICONS['Copy song']));
          b.classList.toggle('copied', copied);
          b.title = copied ? 'Copied' : title;
          b.setAttribute('aria-label', b.title);
        };
        show(false);
        b.addEventListener('click', async () => {
          await copyText(text, b);
          show(true);
          setTimeout(() => show(false), 1500);
        });
        return b;
      };
      const renderLinks = () => {
        links.replaceChildren(
          ...serviceLinks(e.match).map(([label, href, title]) => {
            if (label === 'Copy song') return copyButton(href, title);
            const a = el('a');
            a.append(icon(ICONS[label]));
            a.setAttribute('aria-label', title);
            a.href = href;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.title = title;
            return a;
          })
        );
        meta.style.setProperty('--services', links.childElementCount);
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

    // `timeOf` writes the time of a song. `live` is for a list that cannot be jumped in.
    function showEntries(entries, onSeek, emptyText, { timeOf = fmtTime, live = false } = {}) {
      mount();
      seekHandler = onSeek;
      els.panel.classList.toggle('live', live);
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
        item.setTime(timeOf(e.start));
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

    return { settle, mount, unmount, setStatus, setActions, showMessage, showEntries, highlight };
  })();

  // ------------------------------------------------------------------ seek

  let seekCount = 0;
  // Where a jump that has not landed yet is going. Until it has, the player is
  // somewhere else: a set that was not playing starts at its beginning first.
  let seekTarget = null;

  // Moves the site's own player, never reloading the page. Resolves whether it got there.
  // This has to reach the player right here in the user's click, without waiting for
  // anything first: browsers only allow audio to start from one.
  function seekTo(sec, track) {
    // Only the newest jump counts, and only while its page is still open: an
    // older one that is still waiting must not move the player afterwards.
    const seq = ++seekCount;
    const page = site.pageKey();
    const stale = () => seq !== seekCount || page !== site.pageKey();
    // Whole seconds: that is what the list shows and what the player's clock
    // can confirm. (Start times are stored with fractions.)
    const target = Math.floor(sec);
    // The song is marked at once, not only when the player has got there.
    seekTarget = target;
    showPlaying();
    const landed = () => {
      if (seq === seekCount) seekTarget = null;
    };
    return site.seek(target, track, stale).finally(landed);
  }

  // Marks the song that plays right now, or the one a jump is on its way to.
  function showPlaying() {
    ui.highlight(!current ? null : current.live ? nowPlaying : seekTarget ?? site.position(current));
  }

  // ------------------------------------------------------------------ scan

  // What an error says to the user. In Chrome, a page that was open while the extension was
  // updated keeps the old script, which cannot reach the rest of the extension any more.
  const isCutOff = (err) => /context invalidated|message channel closed/i.test(err?.message);
  const wordsFor = (err) => (isCutOff(err) ? 'Tracklister was updated. Reload this page to go on.' : String(err?.message ?? err));

  // At an update, Chrome refuses what was asked, but never answers what is asked in the next
  // few milliseconds. So the first refusal is the answer to every request.
  let refuse;
  const refused = new Promise((resolve) => (refuse = resolve));
  const askApp = async (msg) => {
    try {
      return await Promise.race([ext.runtime.sendMessage(msg), refused]);
    } catch (err) {
      const answer = { ok: false, native: false, error: wordsFor(err) };
      if (isCutOff(err)) refuse(answer);
      return answer;
    }
  };
  const nativeIdentify = (payload) => askApp({ type: 'identify', ...payload });

  // Why the app cannot be asked about anything, or null if it can. This is asked first: on
  // YouTube it can take a minute until there is any audio to ask about.
  async function appTrouble() {
    const res = await askApp({ type: 'hello' });
    return res?.ok ? null : res?.error || 'The native app did not answer.';
  }

  // Asks about the slice that starts with one segment. `extra` says what to ask.
  async function identifySlice(pl, segIdx, extra) {
    try {
      const slice = await pl.slice(segIdx);
      return await nativeIdentify({ ...slice, window: CFG.window, ...extra });
    } catch (err) {
      return { ok: false, fatal: true, error: wordsFor(err) };
    }
  }

  // One "1:05:30 Artist - Title" line per song: the bare timestamp at the start
  // of the line is the form SoundCloud turns into a link that seeks the track.
  // With the "skip uncertain" setting on, the dimmed rows are left out.
  const toText = (entries, timeOf = fmtTime) =>
    entries.filter((e) => !prefs.skipUncertain || e.sure).map((e) => `${timeOf(e.start)} ${songName(e.match)}`).join('\n');

  // The button that copies what `entries()` gives at that moment.
  const copyAction = (entries, timeOf) => ({
    label: 'Copy tracklist',
    primary: true,
    onClick: async (btn) => {
      await copyText(toText(entries(), timeOf), btn);
      btn.textContent = 'Copied';
      setTimeout(() => (btn.textContent = 'Copy tracklist'), 1500);
    },
  });

  function finishedActions(track, entries) {
    ui.setActions([copyAction(() => entries), { label: 'Rescan', onClick: () => scan(track, { force: true }) }]);
  }

  // Looks up the covers Shazam did not have, one by one and once per visit, without
  // holding up what calls it. `show` and `save` are run for each one found.
  function coverFinder(samples, alive, show, save) {
    const asked = new Set();
    let finding = false;
    return async () => {
      if (finding) return;
      finding = true;
      try {
        while (alive()) {
          const entry = songsHeard(samples).find((e) => !e.match.artworkURL && !asked.has(e.key));
          if (!entry) break;
          asked.add(entry.key);
          const artworkURL = await findCover(entry.match);
          if (!alive()) return;
          if (!artworkURL) continue;
          for (const s of samples) {
            if (s.match && keyOf(s.match) === entry.key) s.match.artworkURL ??= artworkURL;
          }
          show();
          save();
        }
      } catch {
        // No answer: the next visit tries again.
        return;
      }
      finding = false;
    };
  }

  async function scan(track, { force = false } = {}) {
    // Nothing is shown for a jump that did not land: seekTo already retried,
    // and the next click (which replaces any jump still waiting) tries again.
    const onSeek = (sec) => seekTo(sec, track);

    // Results are written to the cache while the scan runs, so a reload or a
    // later visit picks up where it stopped instead of starting over.
    const samples = [];
    let saveTimer = null;
    let complete = false;
    const { cacheKey, alive, save } = beginScan(track, samples, () => ({ complete }));
    let stopped = false;
    const saveNow = () => {
      clearTimeout(saveTimer);
      saveTimer = null;
      save();
    };
    const saveSoon = () => {
      saveTimer ??= setTimeout(saveNow, 1500);
    };
    const timeKey = (t) => Math.round(t * 10);

    const findCovers = coverFinder(samples, alive, () => ui.showEntries(songsHeard(samples), onSeek, ''), () => saveNow());

    // Measures the tempo of songs from scans saved before that was done. A few
    // samples of each are enough. This is a bonus: it says nothing when it
    // fails, and the next visit tries again.
    const PER_SONG = 5;
    const unmeasured = () =>
      songsHeard(samples).flatMap((e) => {
        const own = e.samples.filter((s) => !s.under);
        const todo = own.filter((s) => s.bpm === undefined);
        return todo.slice(0, Math.max(0, PER_SONG - (own.length - todo.length)));
      });
    const findTempos = async () => {
      const queue = unmeasured();
      if (!queue.length) return;
      const pl = await site.openAudio(track);
      const segmentAt = new Map(pl.segments.map((x, i) => [timeKey(x.start), i]));
      const measure = async () => {
        while (alive() && queue.length) {
          const sample = queue.shift();
          const i = segmentAt.get(timeKey(sample.time));
          if (i === undefined) continue;
          const res = await identifySlice(pl, i, { measure: true });
          if (!res?.ok) return;
          sample.bpm = res.bpm ?? null;
          saveSoon();
          if (alive()) ui.showEntries(songsHeard(samples), onSeek, '');
        }
      };
      await Promise.all(Array.from({ length: CFG.concurrency }, measure));
    };

    // What the panel shows when the scan cannot go on.
    const showInterrupted = (entries, reason) => {
      if (entries.length) ui.setStatus(`${entries.length} tracks · interrupted: ${reason}`, { whole: true });
      else {
        ui.showMessage(reason, true);
        ui.setStatus('failed');
      }
      ui.setActions([
        { label: 'Continue', primary: true, onClick: () => scan(track) },
        { label: 'Start over', onClick: () => scan(track, { force: true }) },
      ]);
    };

    try {
      if (force) {
        // The saved list is only given up when there can be a new one. Where there is none,
        // the reason takes its place.
        const trouble = await appTrouble();
        const saved = trouble && (await ext.storage.local.get(cacheKey))[cacheKey]?.samples;
        if (!alive()) return;
        if (trouble) {
          if (songsHeard(saved ?? []).length) ui.setStatus(trouble, { whole: true });
          else showInterrupted([], trouble);
          return;
        }
        await ext.storage.local.remove(cacheKey);
        if (!alive()) return;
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
            const entries = songsHeard(samples);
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
        ui.showEntries(songsHeard(samples), onSeek, 'Resuming…');
        ui.setStatus('resuming…', { busy: true });
      } else {
        ui.showMessage('Locating the audio stream…');
        ui.setStatus('starting…', { busy: true });
      }

      const trouble = force ? null : await appTrouble();
      if (!alive()) return;
      if (trouble) {
        showInterrupted(songsHeard(samples), trouble);
        return;
      }

      let pl = await site.openAudio(track);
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
      let refreshing = null;
      let generation = 0;

      const refresh = (seenGeneration) => {
        if (seenGeneration !== generation) return refreshing ?? Promise.resolve();
        refreshing ??= site
          .openAudio(track)
          .then((fresh) => {
            if (fresh.segments.length === pl.segments.length) pl = fresh;
            generation += 1;
          })
          .finally(() => (refreshing = null));
        return refreshing;
      };

      // While the audio is slow to come, the status says what it is waiting for in
      // place of the number of tracks, which the list shows anyway.
      let waitingFor = null;
      const showStatus = (tracks) => {
        // A sample without a match is only half done until its second pass.
        let settled = 0;
        for (const x of sampleAt.values()) settled += x.match || x.tempos ? 1 : 0.5;
        waitingFor = site.waitingFor?.() ?? null;
        ui.setStatus(`${done}/${plan.length} ${pass.label} · ${waitingFor ? `${waitingFor}…` : `${tracks} tracks`}`, {
          busy: true,
          progress: Math.min(1, settled / (fullPlan.length + extras)),
        });
      };
      let trackCount = 0;
      const render = () => {
        const entries = songsHeard(samples);
        trackCount = entries.length;
        ui.showEntries(entries, onSeek, `Listening… nothing recognised yet.${site.listeningNote ?? ''}`);
        showStatus(entries.length);
        findCovers();
      };

      // What the panel shows of a scan that can be carried on with.
      const showUnfinished = (entries, note) => {
        ui.setStatus(`${entries.length} tracks (${note})`);
        ui.setActions([
          { label: 'Continue', primary: true, onClick: () => scan(track) },
          { label: 'Start over', onClick: () => scan(track, { force: true }) },
          ...(entries.length ? [{ ...copyAction(() => entries), primary: false }] : []),
        ]);
      };

      // The scan is over right at the click. What was already asked can take many more
      // seconds to be answered: that is not waited for, and the answers are dropped, so
      // that they do not get in the way of the scan that Continue starts.
      const stop = () => {
        stopped = true;
        site.closeAudio?.();
        saveNow();
        const entries = songsHeard(samples);
        ui.showEntries(entries, onSeek, 'Stopped before anything was recognised.');
        showUnfinished(entries, 'stopped early');
        findCovers();
      };
      ui.setActions([{ label: 'Stop', onClick: stop }]);

      const worker = async () => {
        while (alive() && !fatal && !stopped && cursor < plan.length) {
          const segIdx = plan[cursor++];
          let res;
          for (let attempt = 0; attempt < 2 && !stopped; attempt++) {
            const gen = generation;
            res = await identifySlice(pl, segIdx, pass.tempos && { tempos: true });
            if (res?.ok || stopped || ![401, 403, 410].includes(res?.status)) break;
            // Signed segment URLs expire; fetch a fresh playlist and retry once.
            await refresh(gen).catch(() => {});
          }
          if (stopped) return;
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
          if (res?.match) render();
          else showStatus(trackCount);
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
        // No sample comes back while the audio is waited for, so that is looked at apart.
        const watch = setInterval(() => {
          if (going() && (site.waitingFor?.() ?? null) !== waitingFor) showStatus(trackCount);
        }, CFG.waitCheck);
        try {
          await Promise.all(Array.from({ length: CFG.concurrency }, worker));
        } finally {
          clearInterval(watch);
        }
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
          const entries = songsHeard(samples);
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
          let found = false;
          const candidates = await site.findUploads(song, track.id).catch(() => []);
          for (const upload of candidates) {
            const match = {
              ...namesFor(song, upload.title),
              artworkURL: upload.artworkURL,
              soundcloudURL: upload.soundcloudURL,
            };
            // About every 20 seconds is enough: a song plays for longer than that.
            const hits = await locate(upload, match, segments, 19).catch(() => []);
            if (!going()) return;
            if (!hits.length) continue;
            samples.push(...hits);
            saveSoon();
            found = true;
            break;
          }
          if (found) continue;
          // What Shazam named among many guesses is none if the description has it too.
          for (const s of buildTracklist(samples).find((e) => isListedAs(song, e.match))?.samples ?? []) s.listed = true;
        }
      };

      // Asks about one slice for the steps below. A request that fails, as some
      // do, is tried once more, or a song could be missed.
      const askAbout = async (segIdx, extra) => {
        let res;
        for (let attempt = 0; attempt < 2 && !res?.ok && going(); attempt++) {
          const gen = generation;
          res = await identifySlice(pl, segIdx, extra);
          if ([401, 403, 410].includes(res?.status)) await refresh(gen).catch(() => {});
        }
        return res;
      };

      // Where `upload` plays within `segments` of the set, as samples of `match`
      // that are at least `apart` seconds apart.
      const locate = async (upload, match, segments, apart) => {
        const own = await site.openAudio(upload.track);
        if (own.snipped || own.segments.length > 90) return [];
        const reference = own.whole();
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
        const late = songsHeard(samples).filter((e) => e.sure && e.first - courseOf(e.samples).begin > CFG.lead);
        let n = 0;
        const showCount = () => ui.setStatus(`validating timestamps ${n}/${late.length}`, { busy: true, progress: 1 });
        const findStart = async ({ key }) => {
          const entry = songsHeard(samples).find((e) => e.key === key);
          if (!entry?.sure) return;
          const { begin, speed } = courseOf(entry.samples);
          if (entry.first - begin <= CFG.lead) return;
          const onCourse = (time, match) => Math.abs(match.matchOffset - (time - begin) * speed) <= 3;
          const earliest = Math.max(begin - 10, entry.first - CFG.blend);
          const between = (from, to) => allSegments.filter((i) => pl.segments[i].start >= from && pl.segments[i].start <= to);
          const add = (hits) => {
            if (!going()) return;
            const known = new Set(entry.samples.filter((s) => s.original || s.under).map((s) => timeKey(s.time)));
            for (const h of hits) {
              if (known.has(timeKey(h.time))) continue;
              known.add(timeKey(h.time));
              samples.push({ ...h, under: true });
            }
            saveSoon();
            ui.showEntries(songsHeard(samples), onSeek, '');
          };

          const title = (entry.match.title ?? '').replace(/\s*[([](feat|ft|with|radio edit|original|.*remaster)[^)\]]*[)\]]/gi, '');
          const uploads = (await site.findUploads?.({ artist: entry.match.artist ?? '', title }, track.id).catch(() => [])) ?? [];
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

      if (going() && site.findUploads) await findOriginals();
      if (going()) await findStarts();

      // The panel and what is saved may be those of the next scan by now.
      if (stopped) return;
      complete = !fatal && alive() && failed === 0;
      saveNow();
      if (!alive()) return;

      const entries = songsHeard(samples);
      ui.showEntries(entries, onSeek, 'Shazam did not recognise anything in this set.');
      findCovers();
      if (complete) findTempos().catch(() => {});
      if (fatal) {
        showInterrupted(entries, fatal);
        return;
      }
      if (!complete) {
        showUnfinished(entries, `${failed} samples failed`);
        return;
      }
      ui.setStatus(`${entries.length} tracks${pl.snipped ? ' · preview only' : ''}`);
      finishedActions(track, entries);
    } catch (err) {
      if (stopped) return;
      if (samples.length) saveNow();
      if (!alive()) return;
      ui.showMessage(wordsFor(err), true);
      ui.setStatus('failed');
      ui.setActions([{ label: 'Try again', primary: true, onClick: () => scan(track) }]);
    }
  }

  // ------------------------------------------------------------------ live
  // A live stream has no end to scan up to, so it is listened to as it plays: every
  // half minute the last seconds that were heard are asked about, and the list grows.
  // It is saved as it goes, so that a reload carries on with the same list. Once the
  // stream is over and YouTube has it as a video, that is scanned whole like any
  // other set, which also finds what was played before the page was opened.

  async function listen(track) {
    const samples = [];
    const { cacheKey, alive, save } = beginScan(track, samples, () => ({ live: true }));
    const entries = () => songsHeard(samples);
    // The song is the one playing if it was in the last piece that was heard.
    const mark = () => (nowPlaying = samples.at(-1)?.match ? samples.at(-1).time : null);
    const show = (note = '') => {
      const list = entries();
      ui.showEntries(list, () => {}, 'Listening… songs are listed as they play.', { timeOf: clockTime, live: true });
      ui.setStatus(`${note ? '' : 'live · '}${list.length} tracks${note && ` · ${note}`}`, { busy: !note, whole: !!note });
      ui.setActions(list.length ? [copyAction(entries, clockTime)] : []);
    };
    const findCovers = coverFinder(samples, alive, () => show(), save);

    try {
      const cached = (await ext.storage.local.get(cacheKey))[cacheKey];
      if (!alive()) return;
      const since = Date.now() / 1000 - CFG.liveKeep;
      if (Array.isArray(cached?.samples)) samples.push(...cached.samples.filter((s) => s.time > since));
      show();
      findCovers();
      const trouble = await appTrouble();
      if (!alive()) return;
      if (trouble) throw new Error(trouble);

      let failures = 0;
      let quiet = 0;
      for (;;) {
        const heard = await site.hear(track);
        if (!alive()) return;
        if (heard?.ended) break;
        if (!heard) {
          // An ad, or the player is paused. The first seconds are not said to be either.
          if (++quiet === 10) show('waiting for the stream');
          await sleep(CFG.liveRetry);
          if (!alive()) return;
          continue;
        }
        quiet = 0;
        const { time, ...slice } = heard;
        const res = await nativeIdentify({ ...slice, window: CFG.window });
        if (res?.ok) {
          failures = 0;
          // Kept even if the page was left meanwhile.
          const sample = { time, match: res.match ?? null };
          if (res.rate) sample.rate = res.rate;
          if (res.weak) sample.weak = true;
          if (res.match) sample.bpm = res.bpm ?? null;
          samples.push(sample);
          save();
        } else {
          failures += 1;
          if (res?.native === false || failures >= 4) throw new Error(res?.error || 'The native app did not answer.');
        }
        if (!alive()) return;
        mark();
        show();
        findCovers();
        await sleep(CFG.step * 1000);
        if (!alive()) return;
      }

      nowPlaying = null;
      show('stream ended');
      // YouTube takes a while to turn a stream into a video.
      await sleep(CFG.recordingAfter);
      for (let i = 0; i < CFG.recordingTries && alive(); i++) {
        const recording = await site.recordingOf(track).catch(() => null);
        if (!alive()) return;
        if (recording) {
          start(recording);
          return;
        }
        await sleep(CFG.recordingEvery);
      }
    } catch (err) {
      if (!alive()) return;
      nowPlaying = null;
      const message = wordsFor(err);
      const list = entries();
      if (list.length) show(`interrupted: ${message}`);
      else {
        ui.showMessage(message, true);
        ui.setStatus('failed');
      }
      ui.setActions([...(list.length ? [copyAction(entries, clockTime)] : []), { label: 'Try again', primary: !list.length, onClick: () => listen(track) }]);
    }
  }

  // ------------------------------------------------------------ navigation

  async function onPage() {
    const id = ++runId;
    const alive = () => id === runId;
    current = null;
    nowPlaying = null;
    seekTarget = null;
    site.leave?.(ui);
    const track = await site.loadTrack(alive);
    if (!alive()) return;
    if (track) start(track);
    else ui.unmount();
  }

  function start(track) {
    current = track;
    if (track.live) {
      listen(track);
    } else if (track.duration / 1000 >= CFG.autoMinDuration) {
      scan(track);
    } else {
      // Probably a single song: only scanned when asked.
      ui.setStatus('single track');
      ui.showMessage('This looks like a single track, not a set.');
      ui.setActions([{ label: 'Identify anyway', primary: true, onClick: () => scan(track) }]);
    }
  }

  const jump = (sec) => current && seekTo(sec, current);
  setInterval(() => current && site.tend?.(current, jump), 1500);

  // Both sites are single-page apps, so watch for in-page navigation.
  let lastPage = null;
  const tick = () => {
    if (site.pageKey() === lastPage) return;
    lastPage = site.pageKey();
    onPage();
  };
  loadPrefs().finally(() => {
    tick();
    setInterval(tick, 700);
  });

  // Follow the site's player: highlight the song playing right now.
  setInterval(() => ui.settle(), 300);
  setInterval(showPlaying, 500);
})();
