// For sites that only give audio to their own player. The page of a set is opened once more
// in a hidden frame, where hidden-page.js has the player jump through the set, without
// playing it, and hands over what it loads. The page itself is left alone.
//   site         whose player it is
//   opening      what the panel says while the page in the frame opens
//   addressOf    the page for a request
'use strict';

globalThis.tracklisterHiddenPlayer = ({ CFG, site, opening, addressOf }) => {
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

  function open(request) {
    frame = document.createElement('iframe');
    frame.name = 'tracklister-audio';
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    // Small, so that a player with a picture picks the smallest one. Within the window, though
    // it does not show: beside it, Safari lets the timers of the player run only once a second.
    frame.style.cssText = 'position: fixed; left: 0; top: 0; width: 320px; height: 240px; border: 0; visibility: hidden; pointer-events: none;';
    frame.src = addressOf(request);
    frame.dataset.loaded = '';
    stage = 'player';
    timer = setTimeout(() => close(`${site}’s player did not load.`), 30000);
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

  // An MP4 file with at least the seconds `from` to `to` of a set, and when it starts.
  // What else is in the request is for the site's script in the frame.
  function load(request) {
    return new Promise((resolve, reject) => {
      const id = Math.random().toString(36).slice(2);
      if (!waiting.size) since = Date.now();
      waiting.set(id, { request, resolve, reject });
      if (!frame) open(request);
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
    if (stage === 'player') return opening;
    return Date.now() - since < SLOW ? null : 'loading the audio';
  }

  function toBase64(buffer) {
    // What comes from the page has to be copied before Firefox lets it be read.
    const bytes = new Uint8Array(structuredClone(buffer));
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
  }

  // The set in the form that parsePlaylist has for a stream, in steps of 10 seconds.
  function openAudio(track, request) {
    const STEP = 10;
    const length = track.duration / 1000;
    const segments = [];
    for (let start = 0; start < length; start += STEP) segments.push({ start, duration: Math.min(STEP, length - start) });
    const slice = async (segIdx) => {
      const from = segments[segIdx].start;
      // Somewhat more than one window, for songs that are played faster.
      const to = Math.min(length, from + CFG.window + 4);
      const { start, data } = await load({ ...request, from, to, length });
      return { audio: toBase64(data), skip: Math.max(0, from - start), ext: 'mp4' };
    };
    // The player is quickest when it goes straight through.
    return { segments, duration: length, inOrder: true, slice };
  }

  return { load, close, waitingFor, openAudio, toBase64 };
};
