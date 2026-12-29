// The other end of hidden-player.js: runs in the page in the hidden frame, before the site's
// own script there, which takes this function off the page again. It has the site's player
// jump through a set, and hands over the audio that it loads. Nothing is ever played.
//   site, thing    whose player it is, and what it plays, for what is said when it fails
//   recorder       what tracklisterRecorder gave
//   fileOf         which of its functions makes the file
//   stage(request) what stands between the player and the audio: 'player' while it is not
//                  there with the right set, 'ad', or 'audio' if it can load it
//   jump(sec, tries, request)  sends the player there, for the first time or once more
'use strict';

window.tracklisterHiddenPage = ({ site, thing, recorder: { recordings, partsFor, lastLoaded }, fileOf, stage: stageOf, jump }) => {
  // Like a browser that does not allow autoplay. The player loads audio all the same.
  HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException('Not allowed here', 'NotAllowedError'));

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // The recorded audio from `from` to `to` seconds, or null while there are gaps. The
  // player can also have something else loaded, such as an ad: that has another length.
  function recorded(from, to, length) {
    for (const recording of recordings) {
      if (!(Math.abs(recording.length - length) <= 3)) continue;
      // The sound can end slightly before the picture does.
      const parts = partsFor(recording, from, to, Math.min(to, length - 2));
      if (!parts) continue;
      if (recording.protected) throw new Error(`This ${thing} is copy-protected and cannot be analysed.`);
      return { start: parts[0].start, data: fileOf(recording, parts) };
    }
    return null;
  }

  // The first second from `from` on that has not been recorded yet.
  function firstMissing(from, length) {
    let missing = from;
    for (const recording of recordings) {
      if (!(Math.abs(recording.length - length) <= 3)) continue;
      const parts = [...recording.parts].sort((a, b) => a.start - b.start);
      missing = Math.max(missing, parts.reduce((until, p) => (p.start <= until + 0.1 ? Math.max(until, p.end) : until), from));
    }
    return missing;
  }

  // An ad that comes first cannot start, as nothing plays here. YouTube's player gives
  // up on it after some 10 seconds, and there can be a few in a row.
  const PATIENCE = 60000;

  // How long the player may be quiet, in ms, before it is asked again. The second time is
  // only another jump. After that it is started anew, which throws away what is on its way,
  // and YouTube can have a player wait for 20 seconds, which would start anew as well.
  const PAUSES = [0, 3000, 25000, 27000];

  // What the audio is waiting for: the player, an ad, or the audio itself. The page
  // around the frame is told when that changes, so that it can say so.
  let waitingFor = null;
  const wait = (what) => {
    if (what === waitingFor) return;
    waitingFor = what;
    window.parent.postMessage({ tracklister: 'waiting', what }, location.origin);
  };

  async function load(request) {
    const { from, to, length } = request;
    let deadline = 0;
    let stage = null;
    let tries = 0; // how often the player was asked
    let since = 0; // when it was asked last, or did something
    let reached = from; // how far the audio went then
    for (;;) {
      const found = recorded(from, to, length);
      if (found) return found;
      const now = stageOf(request);
      const ready = now === 'audio';
      wait(now);
      // A tab that was opened in the background may load nothing until it is looked at.
      const unseen = document.hidden && !recordings.length;
      // The patience is for each of them: the player, the ads and the audio.
      if (now !== stage || unseen) deadline = Date.now() + PATIENCE;
      stage = now;
      if (Date.now() > deadline) throw new Error(now === 'player' ? `${site}’s player did not load.` : `${site}’s player did not load the audio.`);
      // Only the time counts in which the player could load the audio and did not.
      if (tries) since = !ready || unseen ? Date.now() : Math.max(since, lastLoaded());
      if (ready && !unseen && Date.now() - since > PAUSES[tries]) {
        // Straight to what is missing: while it has some seconds to go on with, a paused
        // player loads nothing more.
        const missing = firstMissing(from, length);
        // It has got further, so it still does what it is told.
        if (missing > reached) [tries, reached] = [Math.min(tries, 1), missing];
        jump(missing, tries, request);
        tries += 1;
        since = Date.now();
      }
      await sleep(50);
    }
  }

  // One after another: the player can only be in one place.
  let queue = Promise.resolve();
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (event.source !== window.parent || event.origin !== location.origin || msg?.tracklister !== 'audio?') return;
    const reply = (answer, transfer = []) =>
      window.parent.postMessage({ tracklister: 'audio', id: msg.id, ...answer }, location.origin, transfer);
    queue = queue.then(() => load(msg)).then(
      ({ start, data }) => reply({ start, data: data.buffer }, [data.buffer]),
      (err) => reply({ error: String(err?.message ?? err) })
    );
  });
  // From here on requests are heard. The page itself may take much longer to load all
  // that belongs to it, which the audio does not need.
  window.parent.postMessage({ tracklister: 'frame' }, location.origin);
};
