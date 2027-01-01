// What Tracklister needs to know about YouTube: which videos are sets, how to get at
// the audio of a video or a live stream, how to move the player, and where the panel
// goes in the sidebar. content.js calls this
// and says what the functions at the end are for.
'use strict';

globalThis.tracklisterSite = ({ CFG, sleep, el, icon, prefs, wordsOf, saved }) => {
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
  // YouTube only gives audio to its own player: see hidden-player.js. The video being
  // watched is left alone.

  const hiddenPlayer = globalThis.tracklisterHiddenPlayer({
    CFG,
    site: 'YouTube',
    opening: 'opening the video',
    addressOf: ({ video }) => `/watch?v=${encodeURIComponent(video)}`,
  });
  const { toBase64 } = hiddenPlayer;
  const openAudio = async (track) => hiddenPlayer.openAudio(track, { video: track.videoId });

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

  // Shows the controls with the bar for some seconds, as when the pointer moves over the video.
  // YouTube does not count it as a move when it is where the last one was.
  let aside = 0; // pixels
  function showControls() {
    const player = document.querySelector('#movie_player');
    const { left, top, width, height } = player.getBoundingClientRect();
    aside = 1 - aside;
    player.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: left + width / 2 + aside, clientY: top + height / 2 }));
  }

  // Moves the video that is being watched, and shows on its bar where it goes. An ad is waited for.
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
    showControls();
    await video.play()?.catch(() => {});
    if (!stale()) showControls(); // it may have had to load for longer than they are shown
    return true;
  }

  const position = (track) => (track.live || adIsShowing() ? null : mainVideo()?.currentTime);

  // YouTube has no waveform, so one is drawn in place of the bar of the player, and comes and goes
  // with the controls. YouTube's own bar is still there and takes the clicks, now as high as the
  // waveform, but cannot be seen. The curve of what is replayed most would be right behind the
  // waveform, so it is left out.
  const HEIGHT = 40; // pixels
  const BAR_STYLE = `
    .ytp-progress-bar:has(> tracklister-tempo) > :not(tracklister-tempo) { opacity: 0 !important; }
    .ytp-progress-bar:has(> tracklister-tempo) .ytp-progress-bar-padding { height: ${HEIGHT}px !important; }
    .ytp-progress-bar-container:has(tracklister-tempo) .ytp-heat-map-container { display: none !important; }
    #movie_player:has(tracklister-tempo) .ytp-tooltip-progress-bar-style { translate: 0 var(--tracklister-up, 0); }
  `;
  let knob = null; // YouTube's own, which it moves as the video plays and while it is dragged
  let tooltip = null; // the time where the bar is pointed at, with a picture over it
  let moves = null;

  const timeInTooltip = () => {
    const time = tooltip?.querySelector('.ytp-tooltip-progress-bar-pill')?.getBoundingClientRect();
    return time?.height > 0 ? time : null;
  };
  // Moves the tooltip up just as far as the tempo needs to fit in between the time and the bars.
  // YouTube has it higher on some videos than on others.
  const [TEMPO, APART] = [31, 4]; // pixels, how high the tempo is and from there to the time
  function makeRoom() {
    const time = timeInTooltip();
    const bar = document.querySelector('#movie_player .ytp-progress-bar:has(> tracklister-tempo)');
    if (!time || !bar) return;
    const already = parseFloat(getComputedStyle(tooltip).translate.split(' ')[1]) || 0;
    const up = `${Math.round(already + bar.getBoundingClientRect().bottom - HEIGHT - TEMPO - APART - time.bottom)}px`;
    if (tooltip.style.getPropertyValue('--tracklister-up') !== up) tooltip.style.setProperty('--tracklister-up', up);
  }
  function waveform(seconds) {
    const bar = document.querySelector('#movie_player .ytp-progress-bar');
    // An ad has the same bar, but in its own length.
    if (!bar || adIsShowing() || Math.abs(Number(bar.getAttribute('aria-valuemax')) - seconds) > 2) return null;
    const { width } = bar.getBoundingClientRect();
    const found = bar.querySelector('.ytp-scrubber-container');
    if (!width || !found) return null;
    const label = document.querySelector('#movie_player .ytp-tooltip');
    if (found !== knob || label !== tooltip) {
      if (!knob) document.head.append(el('style', null, BAR_STYLE));
      [knob, tooltip] = [found, label];
      moves?.disconnect();
      moves = new MutationObserver(() => {
        makeRoom();
        tempo.follow();
      });
      for (const node of [knob, tooltip]) if (node) moves.observe(node, { attributes: true, attributeFilter: ['style'] });
    }
    const played = () => {
      const { left, width } = knob.getBoundingClientRect();
      return left + width / 2 - bar.getBoundingClientRect().left;
    };
    return { box: bar, end: width, bar: { height: HEIGHT, played } };
  }
  const tempo = globalThis.tracklisterTempoChart({
    el, prefs, waveform,
    color: () => '#ff0033',
    timeLabel: {
      style: `padding: 8px 16px; border-radius: 18px; background: rgba(0,0,0,.3); color: #eee; text-shadow: 0 0 2px #000;
        font: 500 12.98px/15px "YouTube Noto", Roboto, Arial, Helvetica, sans-serif; -webkit-font-smoothing: antialiased;`,
      place: timeInTooltip,
    },
  });

  // ----------------------------------------------------------------- the panel

  const STYLE = `
    /* In YouTube's sidebar it is a card among the others, in YouTube's colours. */
    .panel { border-radius: 12px; max-height: min(70vh, 620px); background: #272727; font-family: Roboto, Arial, sans-serif; }
    /* A sidebar that is as high as the window is shared with what else is open in it. */
    .panel.sharing { max-height: min(45vh, 620px); }
    /* With a tab of its own it has the whole sidebar. */
    :host(.tab) .panel { box-sizing: border-box; height: 100%; max-height: none; border: 1px solid rgba(255,255,255,.2); background: #0f0f0f; }
    :host(.tab) .panel.light { border-color: rgba(0,0,0,.1); background: #fff; }
    .panel :is(.row, .actions) { border-top-color: rgba(255,255,255,.1); }
    .panel :is(.bar, button:not(.primary, .gear, .hide, .art, .links button, .settings button)) { background: rgba(255,255,255,.1); }
    .panel button:not(.primary, .gear, .hide, .art, .links button, .settings button):hover { background: rgba(255,255,255,.2); }
    .panel.light { color: #0f0f0f; color-scheme: light; background: #f2f2f2; --mark: #303030; --mark-hover: #0f0f0f; --mark-ink: #fff; --mark-tint: rgba(0,0,0,.1); --wrong: #c00; }
    .panel.light button:not(.primary, .art) { color: #0f0f0f; }
    .panel.light :is(.row, .actions) { border-top-color: rgba(0,0,0,.1); }
    .panel.light :is(.bar, button:not(.primary, .gear, .hide, .art, .links button, .settings button)) { background: rgba(0,0,0,.06); }
    .panel.light button:not(.primary, .gear, .hide, .art, .links button, .settings button):hover { background: rgba(0,0,0,.12); }
    .panel.light .row:hover { background: rgba(0,0,0,.05); }
    .panel.light .row.current { background: var(--mark-tint); }
    .panel.light :is(.status, .artist, .msg, .gear, .hide, .links a, .links button, .settings h4, .settings button, .fields p) { color: #606060; }
    .panel.light :is(.gear:hover, .gear.on, .hide:hover, .links a:hover, .links button:hover, .links button.copied, .settings button:hover) { color: var(--mark-hover); }
    .panel.light .bpm { background: rgba(0,0,0,.07); color: #606060; }
    .panel.light :is(.msg.error, .fields [aria-invalid=true] + p) { color: var(--wrong); }
    .panel.light .svc svg { fill: #606060; }
    .panel.light .svc .letter { color: #606060; }
    .panel.light .svc.dragging { background: #e0e0e0; }
  `;

  // Whether the page has this attribute, by which YouTube tells its layouts apart.
  const laidOut = (attribute) => !!document.querySelector(`ytd-watch-flexy[${attribute}]`);

  // The top of the sidebar, as [parent, first element]. In narrow windows YouTube moves
  // what is in the sidebar below the video. In the layout with a row of buttons at the
  // side only the other videos go there, and the sidebar stays for what was opened
  // with the buttons; it is invisible when that is nothing. (The panel only comes here
  // in that layout when it finds no place for its tab.)
  function topOfSidebar() {
    const sidebar = sidebarNode();
    const related = document.querySelector('ytd-watch-flexy #related');
    if (isVisible(sidebar) && (!related || sidebar.contains(related) || laidOut('is-two-columns_'))) return [sidebar, sidebar.firstElementChild];
    return isVisible(related) ? [related.parentNode, related] : null;
  }

  // The chat of a live stream, if it has one that shows.
  function liveChat() {
    const chat = document.querySelector('ytd-watch-flexy #chat-container');
    return chat?.getBoundingClientRect().height > 0 ? chat : null;
  }

  // ------------------------------------------------------------------ the tab
  // In one of its layouts YouTube has a rail at the side of the window, with a tab for
  // each of the things that the sidebar can show. There the tracklist is one of them.

  const TAB_ICON = 'M3 5h12v2H3V5zm0 5h12v2H3v-2zm0 5h8v2H3v-2zm14-10h5v3h-3v8.5a3 3 0 11-2-2.83V5z';
  const TAB_STYLE = `
    :host { all: initial; }
    button { all: unset; display: block; width: 100%; margin-bottom: 16px; color: #f1f1f1; text-align: center; cursor: pointer;
      font: 400 10px/16px Roboto, Arial, sans-serif; }
    span { display: grid; place-items: center; width: 48px; height: 48px; margin: 0 auto; border-radius: 8px; }
    svg { width: 24px; height: 24px; fill: currentColor; }
    button:hover span, button[aria-selected=true] span { background: rgba(255,255,255,.1); }
    button:focus-visible span { outline: 2px solid currentColor; }
    button.light { color: #0f0f0f; }
    button.light:hover span, button.light[aria-selected=true] span { background: rgba(0,0,0,.05); }
  `;
  // While the tracklist shows, what YouTube has open in the sidebar stays open under it,
  // but does not show, and neither does its tab as the selected one.
  const OPEN = 'data-tracklister-open';
  const OPEN_STYLE = `
    [${OPEN}] ytd-watch-flexy #secondary-inner > :not(tracklister-panel) { display: none !important; }
    [${OPEN}] ytd-watch-flexy #fixed-side-menu [role=tab][aria-selected=true]:not(:hover) { background: none !important; }
  `;

  const isVisible = (node) => node?.getBoundingClientRect().width > 0 && node.checkVisibility?.({ visibilityProperty: true }) !== false;
  const sidebarNode = () => document.querySelector('ytd-watch-flexy #secondary-inner');
  const tabsOfRail = () => {
    const tabs = document.querySelector('ytd-watch-flexy #fixed-side-menu [role=tablist]');
    return isVisible(tabs) ? tabs : null;
  };

  // Whether the tracklist's tab is selected. It stays so from one set to the next.
  let tabIsOpen = false;

  function makeTab({ host, onOpen }) {
    const holder = document.createElement('tracklister-tab');
    const button = el('button');
    button.setAttribute('role', 'tab');
    const box = el('span');
    box.append(icon(TAB_ICON));
    button.append(box, 'Tracklist');
    holder.attachShadow({ mode: 'closed' }).append(el('style', null, TAB_STYLE), button);
    const pageStyle = el('style', null, OPEN_STYLE);
    // Until when the sidebar may still be on its way.
    let opening = 0;

    const show = () => {
      host.style.display = tabIsOpen ? 'block' : 'none';
      button.setAttribute('aria-selected', String(tabIsOpen));
      document.documentElement.toggleAttribute(OPEN, tabIsOpen);
    };
    button.addEventListener('click', () => {
      tabIsOpen = !tabIsOpen;
      // Only YouTube can open its sidebar, which it does for any of its own tabs. The
      // first one can be for the videos below the video, so this takes the last.
      if (tabIsOpen && !isVisible(sidebarNode())) {
        opening = Date.now() + 1500;
        [...holder.parentNode.querySelectorAll('[role=tab]')].at(-1)?.click();
      }
      settle(holder.parentNode);
      if (tabIsOpen) onOpen();
    });
    // Another tab takes the place of the tracklist. The one that is open under it would
    // close at a click, so that one is only uncovered.
    const onClick = (e) => {
      if (!tabIsOpen || !e.isTrusted) return;
      const tab = e.target.closest?.('#fixed-side-menu [role=tab]');
      if (!tab) return;
      tabIsOpen = false;
      show();
      if (tab.getAttribute('aria-selected') !== 'true') return;
      e.stopImmediatePropagation();
      e.preventDefault();
    };
    window.addEventListener('click', onClick, true);

    function settle(tabs) {
      if (tabs.lastElementChild !== holder) tabs.append(holder);
      if (!pageStyle.isConnected) document.head.append(pageStyle);
      button.classList.toggle('light', !document.documentElement.hasAttribute('dark'));
      const sidebar = sidebarNode();
      if (sidebar && host.parentNode !== sidebar) sidebar.prepend(host);
      host.classList.add('tab');
      host.style.cssText = 'flex: 1 1 0; min-height: 0; height: 100%; box-sizing: border-box; padding-bottom: 16px;';
      if (isVisible(sidebar)) opening = 0;
      else if (Date.now() > opening) tabIsOpen = false;
      show();
    }
    // Takes away what this has put on the page, apart from the panel.
    function remove() {
      holder.remove();
      host.classList.remove('tab');
      document.documentElement.removeAttribute(OPEN);
    }
    return {
      settle,
      remove,
      destroy() {
        remove();
        pageStyle.remove();
        window.removeEventListener('click', onClick, true);
      },
    };
  }

  function layOut({ host, root, els, revealCurrent }) {
    root.append(els.panel);
    let tab = null;
    // YouTube can still rearrange its sidebar after the panel is in it. Should another
    // extension want the same place too, this one gives in at some point.
    let moves = 0;
    const settle = () => {
      const tabs = tabsOfRail();
      if (tabs) {
        els.panel.classList.toggle('light', !document.documentElement.hasAttribute('dark'));
        tab ??= makeTab({ host, onOpen: () => revealCurrent?.() });
        tab.settle(tabs);
        return;
      }
      tab?.remove();
      // On a live stream the chat comes first, and the panel right under it.
      const chat = onLive ? liveChat() : null;
      const place = chat ? [chat.parentNode, chat.nextElementSibling] : topOfSidebar();
      host.style.cssText = place ? 'display: block; margin-bottom: 16px;' : 'display: none;';
      els.panel.classList.toggle('light', !document.documentElement.hasAttribute('dark'));
      els.panel.classList.toggle('sharing', laidOut('split-scroll'));
      if (!place) return;
      const [parent, before] = place;
      const inside = host.parentNode === parent;
      if (inside && (host === before || host.nextElementSibling === before || moves >= 10)) return;
      if (inside) moves += 1;
      const scroll = els.body.scrollTop;
      parent.insertBefore(host, before);
      els.body.scrollTop = scroll;
    };
    return { settle, remove: () => tab?.destroy() };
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
    closeAudio: () => hiddenPlayer.close('The scan was stopped.'),
    waitingFor: hiddenPlayer.waitingFor,
    hear,
    recordingOf,
    seek,
    position,
    tempo: { ...tempo, heading: 'Player', loudness: true, bringUp: showControls },
    STYLE,
    layOut,
    listeningNote: ' YouTube sometimes takes a while to start.',
  };
};
