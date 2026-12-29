// How to find and move Mixcloud's player. For mixcloud.js, which has the one that is being
// listened to, and mixcloud-page.js, which has the one in the hidden frame.
'use strict';

globalThis.tracklisterMixcloud = (() => {
  const audio = () => document.querySelector('audio[data-testid="audioTag"]');

  // What the top of the page has by this name. It has some things once for every width of the
  // window, of which one shows.
  const inHero = (name) =>
    [...document.querySelectorAll(`[data-testid="playerHero"] [data-testid="${name}"]`)].find((x) => x.getBoundingClientRect().width > 0);

  // Jumps like the user does, with a press on the waveform: Mixcloud does not let everyone go
  // back in every show, and that stays up to Mixcloud. It is only exact to a few seconds.
  async function pressWaveform(sec) {
    const waveform = inHero('waveform-container');
    if (!waveform) return;
    const box = waveform.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, button: 0, clientX: box.left + (box.width * sec) / audio().duration, clientY: box.top + box.height / 2 };
    waveform.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 60)); // it hears the release only after it has drawn the press
    waveform.dispatchEvent(new MouseEvent('mouseup', init));
  }

  return { audio, inHero, pressWaveform };
})();
