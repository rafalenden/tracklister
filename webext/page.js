// Runs inside SoundCloud's own page (not the extension's isolated world) so it
// can reach the audio element the player uses, which is never added to the
// document. Its only job is to move that element to an exact second when the
// content script asks.
(() => {
  'use strict';

  // The elements SoundCloud has played, most recent last.
  const played = [];
  const remember = (media) => {
    const at = played.indexOf(media);
    if (at >= 0) played.splice(at, 1);
    played.push(media);
    if (played.length > 6) played.shift();
  };
  const originalPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function play(...args) {
    remember(this);
    return originalPlay.apply(this, args);
  };

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (event.source !== window || msg?.tracklister !== 'seek') return;
    const time = Number(msg.time);
    const duration = Number(msg.duration);
    let ok = false;
    if (Number.isFinite(time) && time >= 0) {
      // Only the element holding the expected track is touched.
      const matches = played.filter((m) => Math.abs(m.duration - duration) <= 2 && time < m.duration);
      const media = matches.findLast((m) => !m.paused) ?? matches.at(-1);
      if (media) {
        try {
          media.currentTime = time;
          ok = true;
        } catch {
          ok = false;
        }
      }
    }
    window.postMessage({ tracklister: 'seeked', id: msg.id, ok }, location.origin);
  });
})();
