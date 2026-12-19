// What Tracklister needs to know about YouTube: which videos are sets, how to get at
// the audio of a video or a live stream, how to move the player, and where the panel
// goes in the sidebar. content.js calls this
// and says what the functions at the end are for.
'use strict';

globalThis.tracklisterSite = ({ CFG, sleep, wordsOf, saved }) => {
  // ----------------------------------------------------------------- the video

  // The video that is being watched on YouTube, or null on other pages.
  const videoOnPage = () => (location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null);

  // Asks youtube-page.js on this page about `what`. Null if it does not answer.
  function ask(what, more, patience = 500) {
    return new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2);
      const done = (answer) => {
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
        resolve(answer);
      };
      const onMessage = (e) => {
        if (e.source === window && e.data?.tracklister === what && e.data.id === id) done(e.data);
      };
      window.addEventListener('message', onMessage);
      const timer = setTimeout(() => done(null), patience);
      window.postMessage({ tracklister: `${what}?`, id, ...more }, location.origin);
    });
  }
  // Which video the player has.
  const askForVideo = async () => (await ask('video'))?.video ?? null;

  // ------------------------------------------------------------------ is it a set?
  // Most videos have no music, and a single song has nothing to list, so the panel is
  // only for videos with several songs in them. Any of these tells:
  //   - YouTube itself has found a few songs in the video, or two in a long one;
  //   - the description has a tracklist with times;
  //   - it is music of half an hour or more that is called a mix or a set, or that
  //     comes from one of those who mostly show sets.
  // Concerts, albums and such only pass by the first two. A live stream has none of
  // this yet: there it is enough that YouTube lists it as music.

  const SET_WORDS = new Set(['mix', 'mixed', 'mixes', 'mixtape', 'megamix', 'minimix', 'set', 'sets', 'liveset', 'dj', 'b2b']);
  const SET_WORDS_FROM = 30 * 60; // seconds; shorter ones are mostly a "radio mix" of one song
  // Who mostly shows sets, by the words in the title or the name of the channel. Their
  // sets are often called by the artist and the place only.
  const SET_NAMES = ['boiler room', 'hor berlin', 'cercle', 'mixmag', 'dj mag', 'keep hush', 'the lot radio', 'tomorrowland', 'awakenings', 'defqon', 'defected'];

  const TIME = String.raw`[[(]?\d{1,2}(?::\d{2}){1,2}[\])]?`;
  const TIMED = new RegExp(String.raw`^\s*(?:\d{1,3}\s*[.)]\s*)?${TIME}(?:\s*[-–—]\s*${TIME})?[\s\-–—|:]*(.*)$`);

  // How many lines of a description are "1:02:03 Artist - Title". Chapters of other
  // videos have a time too, but rarely a dash after it.
  const timedSongs = (description) =>
    (description ?? '').split(/\r?\n/).filter((line) => line.length <= 150 && /^.+? [-–—] .+$/.test(line.match(TIMED)?.[1].trim() ?? '')).length;

  function isSet(video) {
    if (video.upcoming) return false;
    if (video.live) return !!video.music;
    if (video.seconds < CFG.autoMinDuration) return false;
    if (video.songs >= 3 || timedSongs(video.description) >= 5) return true;
    if (video.seconds < SET_WORDS_FROM) return false;
    // Two songs that YouTube tells apart are no single song of this length.
    if (video.songs >= 2) return true;
    if (!video.music && !(video.songs >= 1)) return false;
    const title = wordsOf(video.title);
    if (title.some((word) => SET_WORDS.has(word))) return true;
    const names = ` ${[...title, '|', ...wordsOf(video.channel)].join(' ')} `;
    return SET_NAMES.some((name) => names.includes(` ${name} `));
  }

  const liveId = (videoId) => `yt:${videoId}:live`;
  let onLive = false; // whether the page is a live stream, which has the panel elsewhere

  // The video on the page as a track, once the player has it. Null if it is no set.
  async function loadVideo(videoId, alive) {
    // What YouTube found in the video comes a moment after the player has it. Should
    // it never come, the rest decides.
    let patience = 20;
    for (let i = 0; i < 60 && alive(); i++) {
      const video = await askForVideo();
      if (video?.id === videoId && (video.songs != null || --patience < 0)) {
        const track = { videoId, title: video.title };
        onLive = video.live;
        if (video.live) return isSet(video) ? { ...track, id: liveId(videoId), live: true } : null;
        // What was listened to as a live stream is a set afterwards too.
        const set = isSet(video) || (video.seconds > 0 && !video.upcoming && (await saved(liveId(videoId))));
        return set ? { ...track, id: `yt:${videoId}`, duration: video.seconds * 1000 } : null;
      }
      await sleep(500);
    }
    return null;
  }

  async function loadTrack(alive) {
    const videoId = videoOnPage();
    return videoId ? loadVideo(videoId, alive) : null;
  }

  // ----------------------------------------------------------------- the audio
  // YouTube only gives audio to its own player. So the page is opened once more in a
  // hidden frame, where youtube-page.js has the player jump through the video, without
  // playing it, and hands over what it loads. The video being watched is left alone.

  const hiddenPlayer = (() => {
    const IDLE = 30000; // ms without a request after which the frame goes away
    const SLOW = 4000; // ms without audio after which the panel says that it is being loaded
    let frame = null;
    let timer = null;
    const waiting = new Map(); // requests by id: { request, resolve, reject }
    let stage = null; // what the player in the frame waits for: 'player', 'ad' or 'audio'
    let since = 0; // when the oldest request was made, or the last one answered

    const send = (id) => frame.contentWindow.postMessage({ tracklister: 'audio?', id, ...waiting.get(id).request }, location.origin);

    function close(reason = 'The page was left.') {
      clearTimeout(timer);
      frame?.remove();
      frame = null;
      stage = null;
      for (const { reject } of waiting.values()) reject(new Error(reason));
      waiting.clear();
    }

    function open(videoId) {
      frame = document.createElement('iframe');
      frame.name = 'tracklister-audio';
      frame.tabIndex = -1;
      frame.setAttribute('aria-hidden', 'true');
      // Small, so that the player picks the smallest picture.
      frame.style.cssText = 'position: fixed; left: -1000px; top: 0; width: 320px; height: 240px; border: 0; visibility: hidden; pointer-events: none;';
      frame.src = `/watch?v=${encodeURIComponent(videoId)}`;
      frame.dataset.loaded = '';
      stage = 'player';
      timer = setTimeout(() => close('YouTube’s player did not load.'), 30000);
      // Normally the script in the frame has said that it is there long before this.
      frame.addEventListener('load', () => {
        if (frame && !frame.dataset.loaded) ready();
      });
      document.body.append(frame);
    }

    // The script in the frame hears requests now. It says so as soon as it runs, which
    // is well before the page has loaded everything, and again should the page in the
    // frame reload itself: then it is asked again.
    function ready() {
      frame.dataset.loaded = 'yes';
      clearTimeout(timer);
      for (const id of waiting.keys()) send(id);
    }

    const onMessage = (e) => {
      if (e.origin !== location.origin) return;
      const fromFrame = frame && e.source === frame.contentWindow;
      if (fromFrame && e.data?.tracklister === 'frame') ready();
      if (fromFrame && e.data?.tracklister === 'waiting') stage = e.data.what;
      const request = e.data?.tracklister === 'audio' && waiting.get(e.data.id);
      if (!request) return;
      waiting.delete(e.data.id);
      since = Date.now();
      if (e.data.error) request.reject(new Error(e.data.error));
      else request.resolve(e.data);
      if (waiting.size) return;
      clearTimeout(timer);
      timer = setTimeout(() => close(), IDLE);
    };
    window.addEventListener('message', onMessage);

    // An MP4 file with at least the given seconds of the video, and when it starts.
    function load(request) {
      return new Promise((resolve, reject) => {
        const id = Math.random().toString(36).slice(2);
        if (!waiting.size) since = Date.now();
        waiting.set(id, { request, resolve, reject });
        if (!frame) open(request.video);
        else if (frame.dataset.loaded) {
          clearTimeout(timer);
          send(id);
        }
      });
    }
    // What is being waited for, in a few words, when that takes a while: it is seconds
    // until the player is there, and some ten more for every ad. Null otherwise.
    function waitingFor() {
      if (!waiting.size || Date.now() - since < 1000) return null;
      if (stage === 'ad') return 'waiting for an ad to pass';
      if (stage === 'player') return 'opening the video';
      return Date.now() - since < SLOW ? null : 'loading the audio';
    }
    return { load, close, waitingFor };
  })();

  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
  }

  // The video in the form that parsePlaylist has for a stream, in steps of 10 seconds.
  async function openAudio(track) {
    const STEP = 10;
    const length = track.duration / 1000;
    const segments = [];
    for (let start = 0; start < length; start += STEP) segments.push({ start, duration: Math.min(STEP, length - start) });
    const slice = async (segIdx) => {
      const from = segments[segIdx].start;
      // Somewhat more than one window, for songs that are played faster.
      const to = Math.min(length, from + CFG.window + 4);
      const { start, data } = await hiddenPlayer.load({ video: track.videoId, from, to, length });
      return { audio: toBase64(data), skip: Math.max(0, from - start), ext: 'mp4' };
    };
    // The player is quickest when it goes straight through.
    return { segments, duration: length, inOrder: true, slice };
  }

  // ------------------------------------------------------------- a live stream
  // There the audio comes from the player that is being watched: youtube-page.js keeps
  // the last of what it was given.

  let lastHeard = null; // where the last piece began, in the player's time

  // The seconds that were just heard as { audio, skip, ext, time }, `time` being when
  // they began on the clock, in seconds. Null while there is nothing new, as during an
  // ad or while the player is paused, and { ended } once the stream is over.
  async function hear(track) {
    const heard = await ask('live', { video: track.videoId, seconds: CFG.window + 4 }, 2000);
    if (heard?.error) throw new Error(heard.error);
    if (heard?.ended) return { ended: true };
    if (!heard?.data || (lastHeard !== null && Math.abs(heard.from - lastHeard) < 1)) return null;
    lastHeard = heard.from;
    return { audio: toBase64(heard.data), skip: Math.max(0, heard.from - heard.start), ext: 'mp4', time: Date.now() / 1000 - (heard.at - heard.from) };
  }

  // The video that a stream has become once it is over, as a track. Null while YouTube
  // does not have it yet, which can take a while.
  async function recordingOf(track) {
    const page = await (await fetch(`/watch?v=${encodeURIComponent(track.videoId)}`)).text();
    const about = new RegExp(String.raw`"videoDetails":\{"videoId":"${track.videoId}","title":"(?:[^"\\]|\\.)*","lengthSeconds":"(\d+)"(,"isLive":true)?`).exec(page);
    const seconds = Number(about?.[1]);
    if (!about || about[2] || !(seconds > 0)) return null;
    return { id: `yt:${track.videoId}`, videoId: track.videoId, title: track.title, duration: seconds * 1000 };
  }

  // ---------------------------------------------------------------- the player

  const mainVideo = () => document.querySelector('#movie_player video');
  const adIsShowing = () => !!document.querySelector('#movie_player.ad-showing');

  // Moves the video that is being watched. An ad is waited for.
  async function seek(sec, track, stale) {
    for (let pressed = false; ; pressed = true) {
      const video = mainVideo();
      if (video?.readyState > 0 && !adIsShowing()) break;
      // Without autoplay nothing is loaded until play is pressed.
      if (!pressed && !adIsShowing()) document.querySelector('#movie_player .ytp-large-play-button')?.click();
      await sleep(200);
      if (stale()) return false;
    }
    const video = mainVideo();
    video.currentTime = sec;
    await video.play()?.catch(() => {});
    return true;
  }

  const position = (track) => (track.live || adIsShowing() ? null : mainVideo()?.currentTime);

  // ----------------------------------------------------------------- the panel

  const STYLE = `
    /* In YouTube's sidebar it is a card among the others, in YouTube's colours. */
    .panel { border-radius: 12px; max-height: min(70vh, 620px); background: #272727; font-family: Roboto, Arial, sans-serif; }
    .panel :is(.row, .actions) { border-top-color: rgba(255,255,255,.1); }
    .panel :is(.bar, button:not(.primary, .gear, .art, .links button)) { background: rgba(255,255,255,.1); }
    .panel button:not(.primary, .gear, .art, .links button):hover { background: rgba(255,255,255,.2); }
    .panel.light { color: #0f0f0f; background: #f2f2f2; --mark: #303030; --mark-hover: #0f0f0f; --mark-ink: #fff; --mark-tint: rgba(0,0,0,.1); }
    .panel.light button:not(.primary, .art) { color: #0f0f0f; }
    .panel.light :is(.row, .actions) { border-top-color: rgba(0,0,0,.1); }
    .panel.light :is(.bar, button:not(.primary, .gear, .art, .links button)) { background: rgba(0,0,0,.06); }
    .panel.light button:not(.primary, .gear, .art, .links button):hover { background: rgba(0,0,0,.12); }
    .panel.light .row:hover { background: rgba(0,0,0,.05); }
    .panel.light .row.current { background: var(--mark-tint); }
    .panel.light :is(.status, .artist, .msg, .gear, .links a, .links button, .settings h4) { color: #606060; }
    .panel.light :is(.gear:hover, .gear.on, .links a:hover, .links button:hover, .links button.copied) { color: var(--mark-hover); }
    .panel.light .bpm { background: rgba(0,0,0,.07); color: #606060; }
    .panel.light .msg.error { color: #c00; }
    .panel.light .svc svg { fill: #606060; }
    .panel.light .svc.dragging { background: #e0e0e0; }
  `;

  // The top of the sidebar, as [parent, first element]. In narrow windows YouTube moves
  // what is in the sidebar below the video.
  function topOfSidebar() {
    const shown = (node) => node?.getBoundingClientRect().width > 0;
    const sidebar = document.querySelector('ytd-watch-flexy #secondary-inner');
    const related = document.querySelector('ytd-watch-flexy #related');
    if (shown(sidebar) && (!related || sidebar.contains(related))) return [sidebar, sidebar.firstElementChild];
    return shown(related) ? [related.parentNode, related] : null;
  }

  // The chat of a live stream, if it has one that shows.
  function liveChat() {
    const chat = document.querySelector('ytd-watch-flexy #chat-container');
    return chat?.getBoundingClientRect().height > 0 ? chat : null;
  }

  function layOut({ host, root, els }) {
    root.append(els.panel);
    // YouTube can still rearrange its sidebar after the panel is in it. Should another
    // extension want the same place too, this one gives in at some point.
    let moves = 0;
    const settle = () => {
      // On a live stream the chat comes first, and the panel right under it.
      const chat = onLive ? liveChat() : null;
      const place = chat ? [chat.parentNode, chat.nextElementSibling] : topOfSidebar();
      host.style.cssText = place ? 'display: block; margin-bottom: 16px;' : 'display: none;';
      els.panel.classList.toggle('light', !document.documentElement.hasAttribute('dark'));
      if (!place) return;
      const [parent, before] = place;
      const inside = host.parentNode === parent;
      if (inside && (host === before || host.nextElementSibling === before || moves >= 10)) return;
      if (inside) moves += 1;
      const scroll = els.body.scrollTop;
      parent.insertBefore(host, before);
      els.body.scrollTop = scroll;
    };
    return { settle };
  }

  return {
    pageKey: () => videoOnPage() || location.pathname,
    leave: (ui) => {
      hiddenPlayer.close();
      lastHeard = null;
      onLive = false;
      ui.unmount();
    },
    loadTrack,
    openAudio,
    waitingFor: hiddenPlayer.waitingFor,
    hear,
    recordingOf,
    seek,
    position,
    STYLE,
    layOut,
    listeningNote: ' Videos with ads take longer.',
  };
};
