// Runs inside Mixcloud's own page (not the extension's isolated world), before its scripts,
// and only does something in the hidden frame that hidden-player.js opens: there it has
// Mixcloud's player load the show without playing it. It uses nothing but what that player
// loads, and leaves copy-protected shows alone.
(() => {
  'use strict';

  const { tracklisterRecorder: makeRecorder, tracklisterHiddenPage: servePage, tracklisterMixcloud } = window;
  delete window.tracklisterRecorder;
  delete window.tracklisterHiddenPage;
  delete window.tracklisterMixcloud;
  if (window.name !== 'tracklister-audio' || window.parent === window) return;

  // The players of all open Mixcloud pages are one: what is played in one of them, and where
  // it is, is told to the others and remembered. This one has to stay out of that, or it
  // would move the player that is being listened to.
  const memory = () => {
    const items = new Map();
    return {
      getItem: (key) => items.get(String(key)) ?? null,
      setItem: (key, value) => void items.set(String(key), String(value)),
      removeItem: (key) => void items.delete(String(key)),
      clear: () => items.clear(),
      key: (i) => [...items.keys()][i] ?? null,
      get length() {
        return items.size;
      },
    };
  };
  for (const name of ['localStorage', 'sessionStorage']) {
    const own = memory();
    Object.defineProperty(window, name, { configurable: true, get: () => own });
  }
  window.addEventListener('storage', (event) => event.stopImmediatePropagation(), true);
  window.BroadcastChannel = class extends EventTarget {
    constructor(name) {
      super();
      this.name = name;
    }
    postMessage() {}
    close() {}
  };

  // The page waits for these, which a frame that is not seen may not get.
  window.requestAnimationFrame = (run) => setTimeout(() => run(performance.now()), 16);
  window.cancelAnimationFrame = (id) => clearTimeout(id);

  const { audio, inHero, pressWaveform } = tracklisterMixcloud;

  // The show is only loaded once its button is pressed, which does nothing before the page
  // is ready. The player shows up when it has been heard.
  let pressed = 0;
  function press() {
    if (Date.now() - pressed < (audio() ? 8000 : 500)) return;
    const button = inHero('play-button');
    if (!button) return;
    pressed = Date.now();
    button.click();
  }

  const recorder = makeRecorder({ joined: true });
  servePage({
    site: 'Mixcloud',
    thing: 'show',
    recorder,
    fileOf: recorder.numberedFileOf,
    stage: ({ length }) => {
      if (inHero('restricted-play-button')) throw new Error('Mixcloud does not let this show be played here, so there is nothing to listen to.');
      if (Math.abs(audio()?.duration - length) <= 3) return 'audio';
      press();
      return 'player';
    },
    jump: (sec, tries) => {
      // Slightly further, or it would first load the piece before, which ends there.
      if (sec >= audio().currentTime - 1) audio().currentTime = sec + 0.08;
      // It can start where the show was left, and is sent back for what is missing of a scan
      // that was interrupted. Where Mixcloud does not let it go back, it starts over.
      else if (!tries) pressWaveform(sec);
      else if (performance.getEntriesByType('navigation')[0]?.type !== 'reload') location.reload();
      else throw new Error('Mixcloud does not let its player go back in this show.');
    },
  });
})();
