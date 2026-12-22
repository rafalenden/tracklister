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

  async function loadTrack() {
    if (!looksLikeTrackPath(location.pathname)) return null;
    let hydration;
    try {
      hydration = await loadHydration(location.origin + location.pathname);
    } catch {
      hydration = [];
    }
    const track = hydration.find((h) => h.hydratable === 'sound')?.data;
    if (!track || track.kind !== 'track') return null;
    clientId = clientIdFromPage(hydration);
    return track;
  }

  // ----------------------------------------------------------------- the audio

  const getCookie = (name) => {
    const hit = document.cookie.split('; ').find((c) => c.startsWith(name + '='));
    return hit ? decodeURIComponent(hit.slice(name.length + 1)) : null;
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

  // ----------------------------------------------------------------- the panel

  const STYLE = `
    /* Over the cover, which shows through until the panel is pointed at: blurred, so
       that its details do not get in the way of the text. Then it opens down to the
       player. */
    .panel {
      background: rgba(20,20,20,.72); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);
      /* It stays solid until the corner is on its way back. */
      border-radius: 10px; pointer-events: auto; transition: background-color .15s .15s, clip-path .15s ease;
      /* Without the corner that is folded over. */
      clip-path: polygon(0 0, 100% 0, 100% calc(100% - var(--fold)), calc(100% - var(--fold)) 100%, 0 100%);
    }
    .panel.open { background: #212121; transition: background-color .15s; }
    .panel.flat { clip-path: none; }
    /* What the panel is seen through while it opens: see move(). */
    .sheet { position: absolute; inset: 0 0 auto; overflow: hidden; border-radius: 10px; pointer-events: none; }
    .sheet.moving .actions { position: relative; z-index: 1; background: #212121; box-shadow: 0 2px #212121; }
    /* Turned over, so that the cover can be seen and clicked. */
    .panel.flipped:not(.turning) { visibility: hidden; }
    /* The folded corner: of the list, with the cover under it, or the other way round. */
    :host { --fold: 34px; }
    /* Hangs from its bottom edge, so that it stays in the corner whatever its size is.
       Its shadow may only fall on the paper, not outside the box. */
    .flip { position: absolute; z-index: 1; right: 0; top: var(--paper); translate: 0 -100%; width: var(--fold); height: var(--fold);
      padding: 0; clip-path: inset(-9px 0 0 -9px); transition: width .15s ease, height .15s ease; pointer-events: auto; }
    .flip, .flip:hover { background: none; }
    .flip i { position: absolute; inset: 0; border-radius: 7px 0 10px; -webkit-backface-visibility: hidden; backface-visibility: hidden; }
    /* What is under the open panel: a box has no shadow under itself. */
    .flip .ground { background: linear-gradient(135deg, transparent 50%, rgba(0,0,0,.35) 50%); border-bottom-right-radius: 7px; opacity: 0; }
    /* The shadow at the crease, on what is under the paper. */
    .flip .fold { background: linear-gradient(135deg, transparent 50%, rgba(0,0,0,.6) 50%, transparent 78%); }
    .flip.flipped .fold { background-color: #2b2b2b; }
    /* The two sides of the corner, up to the crease. It swings over that while the panel
       opens, until its front lies flat. */
    .flip .back { background: linear-gradient(135deg, #f4f4f4 10%, #d0d0d0 36%, #8a8a8a 50%, transparent 50%); box-shadow: -3px -3px 4px rgba(0,0,0,.35); }
    .flip .front { background: linear-gradient(135deg, transparent calc(50% - 1px), #212121 calc(50% - 1px)); transform: rotate3d(1, -1, 0, -180deg); }
    .flip:hover, .flip:hover ~ .sheet { --fold: 46px; }
    .flip.open { pointer-events: none; }
    .flip.flat { opacity: 0; }
    /* While the page turns, it has no folded corner: that grows back afterwards. */
    .flip.turning, .flip.turning ~ .sheet { --fold: 0px; }
    .flip.turning { visibility: hidden; }
    .panel.turning { transition: none; pointer-events: none; }
    .page { display: none; position: absolute; z-index: 2; inset: 0 0 auto; border-radius: 10px; pointer-events: none; }
    .flip.turning ~ .page { display: block; }
    /* The shadow of the open panel, which would cut off its own. As a filter around the
       panel it would turn off the blur at once, and the bare cover would flash up. */
    .shade { position: absolute; inset: 0 0 auto; border-radius: 10px; box-shadow: 0 8px 30px rgba(0,0,0,.5);
      opacity: 0; transform-origin: top; pointer-events: none; transition: opacity .15s; }
    .shade.open { opacity: 1; }
    .flip.turning ~ .shade { display: none; }
    @media (prefers-reduced-motion: reduce) { .panel, .panel.open, .flip, .shade { transition: none; } }
    .panel:not(.open) .bar { background: rgba(255,255,255,.12); }
    .panel:not(.open) .row { border-top-color: rgba(255,255,255,.1); }
    .panel:not(.open) .status, .panel:not(.open) .artist, .panel:not(.open) .gear, .panel:not(.open) .bpm { color: #e0e0e0; }
    /* More room for songs. Messages keep their buttons: those are the way on. */
    .panel:not(.open) .body:not(:has(.msg)) ~ .actions { display: none; }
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

  function layOut({ host, root, els, revealCurrent }) {
    const { panel, header, bar, body, actions, settings } = els;
    // The cover the panel is over, and since when the page has had none on show.
    let cover = null;
    let missingSince = null;
    // The cover made for a page that has none.
    let standIn = null;
    // Whether the panel is being pointed at, for long enough to open.
    let pointed = false;
    // Whether the panel is being turned over.
    let turning = false;

    // Outside the shadow root, so it counts for whatever document the panel is in.
    host.append(el('style', null, PAGE_STYLE));

    // Turns the panel over to show the cover, and back. It comes first, so that
    // pointing at it can fold the corner of the panel further.
    const flip = el('button', 'flip');
    const [back, front] = [el('i', 'back'), el('i', 'front')];
    const ground = el('i', 'ground');
    flip.append(ground, el('i', 'fold'), back, front);
    const sheet = el('div', 'sheet');
    sheet.append(panel);
    const page = el('div', 'page');
    const shade = el('div', 'shade');
    const showFlip = (flipped) => {
      panel.classList.toggle('flipped', flipped);
      flip.classList.toggle('flipped', flipped);
      flip.title = flipped ? 'Show tracklist' : 'Show cover';
      flip.setAttribute('aria-label', flip.title);
    };
    showFlip(prefs.flipped);
    // The page on top is turned: the panel, or the cover with the panel under it.
    const turn = () => {
      if (turning) return;
      land();
      const toCover = !panel.classList.contains('flipped');
      prefs.flipped = toCover;
      savePrefs();
      const done = () => {
        turning = false;
        pointed = false;
        showFlip(toCover);
        panel.classList.remove('turning');
        panel.style.clipPath = '';
        fit(true);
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
    root.append(flip, shade, sheet, page);
    for (const type of ['mouseleave', 'focusin', 'focusout']) panel.addEventListener(type, () => fit());
    flip.addEventListener('mouseleave', () => fit());
    // The folded corner unfolds as the panel opens. So that it does not slip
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
    const watcher = new MutationObserver(() => fit());
    watcher.observe(panel, { childList: true, subtree: true, attributeFilter: ['class'] });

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
        land();
        const scroll = body.scrollTop;
        parent.append(host);
        body.scrollTop = scroll;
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

    // The height of the panel, whether its corner is unfolded, and the animation that
    // is on its way there.
    let size = null;
    let motion = null;

    // Changes the height of the panel. Animating the height itself would lay out all
    // songs and blur the cover again for every frame, which stutters. So the panel gets
    // the larger height at once and is pushed up behind the top edge of the sheet, out of
    // sight, while its contents are pushed down by as much and so stay where they are.
    // Only finished layers move that way, the corner and the shadow along with them.
    function move(height, open, scroll, instant) {
      // Rounding can make a pixel of difference, which is not worth another animation.
      if (size?.open === open && Math.abs(size.height - height) <= (open ? 1 : 0)) return;
      const last = size;
      const seen = motion ? panel.getBoundingClientRect().bottom - sheet.getBoundingClientRect().top : last?.height;
      const angle = motion ? motion.angle() : last?.open ? 180 : 0;
      const late = motion?.slack() ?? 0;
      motion?.stop();
      motion = null;
      size = { height, open };
      const lie = () => {
        for (const box of [panel, sheet, shade]) box.style.height = `${height}px`;
        flip.style.setProperty('--paper', `${height}px`);
        for (const box of [panel, flip]) box.classList.toggle('flat', open);
        sheet.classList.remove('moving');
      };
      if (!last || instant || (!open && !last.open) || matchMedia('(prefers-reduced-motion: reduce)').matches) return lie();
      const tall = Math.max(seen, height);
      for (const box of [panel, sheet, shade]) box.style.height = `${tall}px`;
      flip.style.setProperty('--paper', `${tall}px`);
      for (const box of [panel, flip]) box.classList.remove('flat');
      sheet.classList.add('moving');
      const [from, to] = [tall - seen, tall - height];
      const timing = { duration: 300, easing: 'cubic-bezier(.37,0,.63,1)', fill: 'both' };
      const slide = (a, b) => ({ transform: [`translateY(${a}px)`, `translateY(${b}px)`] });
      const swing = (a, b) => ({ transform: [a, b].map((x) => `rotate3d(1, -1, 0, ${x}deg)`) });
      // With more room the list may no longer be scrolled as far. It gets there on the way.
      const slack = late + Math.max(0, scroll - (body.scrollHeight - body.clientHeight));
      const main = panel.animate(slide(-from, -to), timing);
      const moves = [
        main,
        flip.animate(slide(-from, -to), timing),
        ...[header, bar, settings].map((box) => box.animate(slide(from, to), timing)),
        body.animate(slack
          ? { ...slide(from - slack, to), clipPath: [`inset(${slack}px 0 0)`, 'inset(0)'] }
          : slide(from, to), timing),
        shade.animate({ transform: [`scaleY(${seen / tall})`, `scaleY(${height / tall})`] }, timing),
        back.animate(swing(angle, open ? 180 : 0), timing),
        front.animate(swing(angle - 180, open ? 0 : -180), timing),
        ground.animate({ opacity: open ? [angle ? 1 : 0, 1, 1] : [1, 1, 0], offset: [0, 0.3, 1] }, timing),
      ];
      const done = () => main.effect.getComputedTiming().progress ?? 1;
      motion = {
        angle: () => angle + ((open ? 180 : 0) - angle) * done(),
        slack: () => slack * (1 - done()),
        stop: () => moves.forEach((x) => x.cancel()),
        end() {
          motion.stop();
          motion = null;
          lie();
          // Back to the song playing now, once the panel has its small size again.
          if (!open) revealCurrent();
        },
      };
      const { end } = motion;
      main.onfinish = () => motion?.end === end && end();
    }

    // Ends the animation at once.
    const land = () => motion?.end();

    // The panel is as large as the cover. While pointed at (or used with the keyboard)
    // it may reach down to the player, as far as its songs need.
    function fit(instant = false) {
      // It keeps its size while it is turned over.
      if (turning || !cover) return;
      pointed &&= panel.matches(':hover') || flip.matches(':hover');
      const open = pointed || !!panel.querySelector(':focus-visible');
      const scroll = body.scrollTop;
      for (const box of [panel, shade, flip]) box.classList.toggle('open', open);
      const at = cover.getBoundingClientRect();
      const room = open ? Math.max(at.height, viewBottom(pageFrame()) - 16 - at.top) : at.height;
      const content = header.offsetHeight + bar.offsetHeight + body.scrollHeight + settings.scrollHeight + actions.offsetHeight;
      move(Math.round(Math.max(at.height, Math.min(room, content + 1))), open, scroll, instant);
      watcher.takeRecords();
    }

    function remove() {
      removeStandIn();
      motion?.stop();
      cover = null;
    }

    return { settle, remove };
  }

  return {
    pageKey: () => location.pathname,
    loadTrack,
    openAudio,
    findUploads,
    seek,
    position,
    tend: linkifyTimestamps,
    STYLE,
    layOut,
  };
};
