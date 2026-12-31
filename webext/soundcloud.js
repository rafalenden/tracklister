// What Tracklister needs to know about SoundCloud: where the track's HLS stream is, how
// to move the player, and how to lay the panel over the track's cover. content.js
// calls this and says what the functions at the end are for.
'use strict';

globalThis.tracklisterSite = ({ CFG, sleep, el, icon, NOTE, prefs, savePrefs, wordsOf, hasWord, isListedAs }) => {
  // The id that SoundCloud's own page uses for its API calls.
  let clientId = null;

  // ----------------------------------------------------------------- the track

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

  const looksLikeTrackPath = (pathname) => {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length < 2 || parts.length > 3) return false;
    if (RESERVED.has(parts[0]) || PROFILE_TABS.has(parts[1])) return false;
    return parts.length === 2 || parts[2].startsWith('s-');
  };

  // "/user/sets/playlist", with the secret token that a shared private one has at the end.
  const looksLikePlaylistPath = (pathname) => {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length < 3 || parts.length > 4) return false;
    if (RESERVED.has(parts[0]) || parts[1] !== 'sets') return false;
    return parts.length === 3 || parts[3].startsWith('s-');
  };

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

  // What the page at this path is about: a 'sound' or a 'playlist'.
  async function loadPage(pathname, hydratable) {
    let hydration;
    try {
      hydration = await loadHydration(location.origin + pathname);
    } catch {
      hydration = [];
    }
    const data = hydration.find((h) => h.hydratable === hydratable)?.data;
    return { data, clientId: clientIdFromPage(hydration) };
  }

  // The same from SoundCloud's API, which also knows what only this user can see.
  async function resolvePage(pathname, clientId) {
    const u = new URL('https://api-v2.soundcloud.com/resolve');
    u.searchParams.set('url', location.origin + pathname);
    u.searchParams.set('client_id', clientId);
    const res = await fetch(u, { headers: signedIn() });
    return res.ok ? res.json() : null;
  }

  async function loadTrack() {
    if (looksLikePlaylistPath(location.pathname)) return loadFromPlaylist();
    if (!looksLikeTrackPath(location.pathname)) return null;
    const page = await loadPage(location.pathname, 'sound');
    if (page.data?.kind !== 'track') return null;
    clientId = page.clientId;
    return page.data;
  }

  // ------------------------------------------------------------- a playlist
  // The page of a playlist shows the cover and the waveform of the track in it that the
  // player holds, so that is the one listened to. Before there is one it is the first,
  // which is what the page's play button starts.

  // The path of that track, if the player has it from the playlist on this page. Its link
  // ends in "?in=user/sets/playlist" then.
  function playedFromHere() {
    const href = document.querySelector('.playbackSoundBadge__titleLink')?.getAttribute('href');
    if (!href) return null;
    const link = new URL(href, location.origin);
    const from = trackPath(link.searchParams.get('in') ?? '', 3);
    return from === trackPath(location.pathname, 3) ? link.pathname : null;
  }

  // The playlist on the page, which of its tracks was taken last (undefined until it is
  // known), and how often another one has been since: that makes it a different page.
  let playlist = {};
  function playlistOnPage() {
    if (playlist.page !== location.pathname) playlist = { page: location.pathname, taken: undefined, turn: 0 };
    return playlist;
  }

  function pageKey() {
    if (!looksLikePlaylistPath(location.pathname)) return location.pathname;
    const here = playlistOnPage();
    const played = playedFromHere();
    if (played && here.taken !== undefined && here.taken !== trackPath(played)) {
      here.taken = trackPath(played);
      here.turn += 1;
    }
    return `${here.page} ${here.turn}`;
  }

  async function loadFromPlaylist() {
    const here = playlistOnPage();
    const played = playedFromHere();
    if (played) here.taken = trackPath(played);
    const [path, hydratable] = played ? [played, 'sound'] : [here.page, 'playlist'];
    const page = await loadPage(path, hydratable);
    const data = page.data ?? (page.clientId && (await resolvePage(path, page.clientId).catch(() => null)));
    const track = played ? data : data?.tracks?.[0];
    if (!played) here.taken = trackPath(track?.permalink_url ?? '');
    if (track?.kind !== 'track') return null;
    clientId = page.clientId;
    return track;
  }

  // ----------------------------------------------------------------- the audio

  const getCookie = (name) => {
    const hit = document.cookie.split('; ').find((c) => c.startsWith(name + '='));
    return hit ? decodeURIComponent(hit.slice(name.length + 1)) : null;
  };

  // For requests to SoundCloud's API in the name of the user, if they are signed in.
  const signedIn = () => {
    const token = getCookie('oauth_token');
    return token ? { Authorization: `OAuth ${token}` } : {};
  };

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
    const res = await fetch(u, { headers: signedIn() });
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
      pl.slice = async (segIdx) => ({ init: pl.init, segments: sliceFor(pl, segIdx).segments, ext: pl.ext });
      pl.whole = () => ({ init: pl.init, segments: pl.segments.map((x) => x.url), ext: pl.ext });
      return pl;
    }
    throw new Error('Unexpected stream playlist layout.');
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

  async function openAudio(track) {
    if (!clientId) throw new Error('Could not find the SoundCloud client id on this page. Reload and try again.');
    return resolvePlaylist(track, clientId);
  }

  // Uploads on SoundCloud that may be the song on a tracklist line. The audio
  // decides in the end, so this only has to keep the list short.
  async function findUploads(listed, setId) {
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
      .slice(0, 3)
      .map((t) => ({ track: t, title: t.title, artworkURL: t.artwork_url ?? t.user?.avatar_url, soundcloudURL: t.permalink_url }));
  }

  // ---------------------------------------------------------------- the player
  // Seeks SoundCloud's own player in place (never reloads the page) by
  // replaying the mouse gestures its waveform and timeline respond to.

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
  // and the secret token private tracks carry as a third segment. That of a
  // playlist has one part more.
  const trackPath = (href, parts = 2) => {
    try {
      const path = decodeURIComponent(new URL(href, location.origin).pathname);
      return path.toLowerCase().split('/').filter(Boolean).slice(0, parts).join('/');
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

  // Asks soundcloud-page.js to put the player's audio element on an exact second.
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
  const whereItLanded = async (sec, before) => {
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

  async function seek(sec, track, stale) {
    const trace = [];
    const finish = (ok) => {
      seek.lastTrace = `wanted ${Math.round(sec)}s, player length ${playerDuration()}s: ${trace.join(', ')}`;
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
      pos = await whereItLanded(sec, playerPosition());
      trace.push(`direct: →${pos}`);
    }
    if (!direct) trace.push('direct seek unavailable');
    for (let attempt = 0; !direct && attempt < 4 && !stale() && !onTarget(pos, sec); attempt++) {
      const before = playerPosition();
      if (!scrubTo(timeline(), aim / length)) {
        trace.push('bar has no size');
        break;
      }
      pos = await whereItLanded(sec, before);
      trace.push(`${Math.round(aim)}: ${before}→${pos}`);
      if (stale()) break;
      if (!Number.isFinite(pos) || Math.abs(pos - before) <= 3) continue; // did not move yet; try again
      if (pos < sec) {
        if (!early || pos > early.pos) early = { aim, pos };
        aim = Math.min(length - 1, aim + (sec - pos) + 0.5);
      } else if (pos > sec + 5) {
        if (early) {
          scrubTo(timeline(), early.aim / length);
          pos = await whereItLanded(sec, pos);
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

  const position = (track) => (isLoadedInPlayer(track) ? playerPosition() : null);

  // ------------------------------------------------- timestamps on the page
  // SoundCloud shows a pasted tracklist as plain text. Lines that start with
  // a timestamp ("4:20 Artist - Title") in the description or in comments are
  // made clickable here, jumping the player the same way the panel does.

  const STAMP = /(^|\n)([ \t]*)((?:\d{1,2}:)?\d{1,2}:\d{2})(?=[ \t]+\S)/g;
  const SKIP = 'a, button, input, textarea, select, script, style, [contenteditable], .playControls, tracklister-panel';

  function linkifyTimestamps(track, jump) {
    // The text on the page of a playlist is about no track in particular.
    if (looksLikePlaylistPath(location.pathname)) return;
    const scope = document.querySelector('#content') ?? document.body;
    if (!scope) return;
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
          jump(sec);
        });
        parts.append(link);
        last = start + m[3].length;
      }
      if (!last) continue;
      parts.append(text.slice(last));
      node.replaceWith(parts);
    }
  }

  return {
    pageKey,
    loadTrack,
    openAudio,
    findUploads,
    seek,
    position,
    tend: linkifyTimestamps,
    ...globalThis.tracklisterSoundCloudPanel({ el, icon, NOTE, prefs, savePrefs }),
  };
};
