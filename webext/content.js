// Tracklister content script.
// On the page of a DJ set it picks short slices spread across the whole set, and asks
// the native app extension to identify each slice with ShazamKit. Nothing is played.
// This puts the parts together and follows the page and its player. The manifest runs the
// scripts with the parts before it:
//   soundcloud.js, youtube.js, mixcloud.js   where the audio comes from and everything else
//                                            that depends on the site; see "the site" below
//   scan.js, live.js                         listening to a set, and to a live stream
//   app.js                                   asking the native app
//   tracklist.js, tempo.js                   making a list of songs out of the answers
//   panel.js, icons.js                       showing it
//   links.js, covers.js, settings.js         what comes with it
(() => {
  'use strict';

  const ext = globalThis.browser ?? globalThis.chrome;

  const CFG = {
    step: 30, // seconds between samples
    window: 12, // seconds of audio per sample (Shazam's maximum query length)
    levelEvery: 2, // seconds for which it is measured how loud they are, where the page has no waveform
    autoMinDuration: 10 * 60, // auto-scan tracks at least this long
    concurrency: 6, // slices identified at once
    blend: 150, // seconds a song may play underneath another before Shazam names it
    lead: 40, // a song heard within this many seconds of its beginning was played from there
    guesses: 8, // a set with more doubtful songs than this for every sure one is music Shazam does not know
    cachePrefix: 'tl1:',
    waitCheck: 500, // ms between looks at what the audio is waiting for
    replacing: 1500, // ms that Safari has to replace the extension, after it ended the app's process
    stillThere: 5000, // ms that the extension has to say that it is, after an empty answer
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
      if (writers.get(cacheKey) === id) store({ [cacheKey]: { v: 6, at: Date.now(), ...state(), samples } });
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

  const { ICONS, CHECK, NOTE } = globalThis.tracklisterIcons;
  const { prefs, loadPrefs, store, savePrefs, newLink, followServices } = globalThis.tracklisterSettings({ ext, ICONS });
  const { serviceLinks, serviceName, isLink, copyText, copyAction } = globalThis.tracklisterLinks({ prefs, fmtTime });
  const rules = globalThis.tracklisterRules(CFG);
  const { wordsOf, hasWord, isListedAs } = rules;
  const { coverFinder } = globalThis.tracklisterCovers({ rules });

  // ------------------------------------------------------------- the site
  // What differs from one site to the other is in soundcloud.js, youtube.js and
  // mixcloud.js. The manifest has the one for the page run before this script. It has:
  //   pageKey()               tells one page from another, whatever else is in its address,
  //                           and on a playlist one track from another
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
  //   tempo                   the chart of how the tempo changes, on the page: { show(course,
  //                           seconds, until, levels), settle(), color(), heading, loudness, bringUp() }, where
  //                           course is as from tempoCourse, color() is the one it has until the user
  //                           picks another, heading is over its settings in place of "Waveform",
  //                           loudness is whether it needs levels, as the page has no waveform, and
  //                           bringUp() shows it for some seconds where it is hidden at times (optional)
  //   STYLE, layOut(panel)    the look and the place of the panel
  //   coverFirst              whether a single song shows its cover until the panel is
  //                           turned over (optional)
  //   listeningNote           added to what the panel says before the first song (optional)

  // Whether there is a saved tracklist for the track with this id.
  const saved = async (id) => !!(await ext.storage.local.get(CFG.cachePrefix + id).catch(() => ({})))[CFG.cachePrefix + id];
  const site = globalThis.tracklisterSite({
    CFG, sleep, el, icon, NOTE, prefs, savePrefs, wordsOf, hasWord, isListedAs, saved,
  });

  const ui = globalThis.tracklisterPanel({
    site, el, icon, prefs, savePrefs, newLink, ICONS, CHECK, NOTE, copyText, serviceLinks, serviceName, isLink, fmtTime,
  });
  followServices(ui.showServices);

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

  // ------------------------------------------------------------- listening

  const app = globalThis.tracklisterApp({ CFG, ext, sleep });
  const { scan } = globalThis.tracklisterScan({ CFG, ext, site, ui, rules, app, beginScan, seekTo, coverFinder, copyAction });
  const { listen } = globalThis.tracklisterLive({
    CFG, ext, site, ui, rules, app, sleep, clockTime, beginScan, start, coverFinder, copyAction,
    setNowPlaying: (time) => (nowPlaying = time),
  });

  // ------------------------------------------------------------ navigation

  async function onPage() {
    const id = ++runId;
    const alive = () => id === runId;
    current = null;
    nowPlaying = null;
    seekTarget = null;
    site.leave?.(ui);
    site.tempo?.show([]);
    const track = await site.loadTrack(alive);
    if (!alive()) return;
    if (track) start(track);
    else ui.unmount();
  }

  // Tells of a newer app, once for each page that is loaded. The app only looks for one itself
  // while it is open, which it may never be for someone who just uses the extension.
  let askedForUpdate = false;
  async function tellOfUpdate() {
    if (askedForUpdate) return;
    askedForUpdate = true;
    const [version, { hiddenUpdate }] = await Promise.all([app.newerVersion(), ext.storage.local.get('hiddenUpdate')]);
    if (!version || version === hiddenUpdate) return;
    const onHide = () => {
      ui.showUpdate(null);
      store({ hiddenUpdate: version });
    };
    const onOpen = async () => {
      if (await app.openApp()) ui.showUpdate(null);
      else ui.showUpdate({ text: `Open Tracklister to install ${version}`, onHide });
    };
    ui.showUpdate({ text: `Tracklister ${version} is out`, onOpen, onHide });
  }

  function start(track) {
    current = track;
    tellOfUpdate().catch(() => {});
    const single = !track.live && track.duration / 1000 < CFG.autoMinDuration;
    if (track.live) {
      listen(track);
    } else if (!single) {
      scan(track);
    } else {
      // Probably a single song: only scanned when asked.
      ui.setStatus('single track');
      ui.showMessage('This looks like a single track, not a set.');
      ui.setActions([{ label: 'Identify anyway', primary: true, onClick: () => scan(track) }]);
    }
    ui.coverFirst(single && !!site.coverFirst);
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
  setInterval(() => {
    ui.settle();
    site.tempo?.settle();
  }, 300);
  setInterval(showPlaying, 500);
})();
