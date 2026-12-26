// Runs inside YouTube's own page (not the extension's isolated world) so it can
// talk to the player. On the page that is being watched it tells which video that
// is and what YouTube knows about it, and of a live stream it hands over the audio
// that was just heard. The content script also opens the same page in a hidden
// frame, where this jumps through the video and hands over the audio that the
// player loads. Nothing is ever played there.
(() => {
  'use strict';

  const player = () => document.querySelector('#movie_player');

  function describeVideo() {
    const details = player()?.getPlayerResponse?.()?.videoDetails;
    if (!details) return null;
    return {
      id: details.videoId,
      title: details.title,
      seconds: Number(details.lengthSeconds) || 0,
      live: !!details.isLive,
      upcoming: !!details.isUpcoming,
    };
  }

  // How many songs YouTube itself has found in a video: it shows them as cards under
  // "Music" in the description. Null while the page does not have them yet, as they
  // arrive after the player has the video.
  function songsFound(videoId) {
    const page = document.querySelector('ytd-page-manager')?.getCurrentData?.();
    if (page?.playerResponse?.videoDetails?.videoId !== videoId) return null;
    let most = 0;
    const look = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 12) return;
      const cards = node.horizontalCardListRenderer?.cards;
      if (Array.isArray(cards)) {
        const songs = cards.map((card) => card?.videoAttributeViewModel).filter(Boolean);
        most = Math.max(most, new Set(songs.map((song) => `${song.title}\n${song.subtitle}`)).size);
      }
      for (const key in node) look(node[key], depth + 1);
    };
    look(page.response?.engagementPanels, 0);
    return most;
  }

  // The video with what tells a set from other videos.
  function describeForPanel() {
    const video = describeVideo();
    if (!video) return null;
    const response = player().getPlayerResponse();
    return {
      ...video,
      music: response.microformat?.playerMicroformatRenderer?.category === 'Music',
      description: response.videoDetails.shortDescription ?? '',
      channel: response.videoDetails.author ?? '',
      songs: songsFound(video.id),
    };
  }

  const inFrame = window.name === 'tracklister-audio' && window.parent !== window;
  const sources = [window.MediaSource, window.ManagedMediaSource].filter(Boolean);

  if (inFrame) {
    // Like a browser that does not allow autoplay. The player loads audio all the same.
    HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException('Not allowed here', 'NotAllowedError'));

    // Of the formats YouTube has, macOS can only decode AAC from a file.
    const readable = (type) => !/^audio\//.test(type) || /mp4a/.test(type);
    for (const Source of sources) {
      if (!Object.hasOwn(Source, 'isTypeSupported')) continue;
      const original = Source.isTypeSupported;
      Source.isTypeSupported = function isTypeSupported(type) {
        return readable(type) && original.call(this, type);
      };
    }
  }

  // ---------------------------------------------------------- the recorder
  // Keeps the audio that the player is given. In the hidden frame that is all of it.
  // On the page that is being watched it is the last minutes of a live stream, and
  // nothing of other videos.

  // Where each audio buffer of the player is: what it was given of a box that is not
  // complete yet, and the recording that the rest goes to.
  const tapes = new Map();
  // All audio so far, as { length, init, timescale, frameLength, protected, size,
  // parts: [{ start, end, data }] }. In the hidden frame the player starts a new buffer
  // after every ad, which carries on with the recording of the same stream.
  const recordings = [];
  const MAX_BYTES = 150e6; // far more than the player itself keeps
  const LIVE_SECONDS = 300; // what is kept of a live stream: the player can be well ahead of what is heard

  const join = (a, b) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // The boxes that an MP4 file, or the inside of one of its boxes, consists of. The
  // last one may be incomplete.
  function* boxesIn(bytes) {
    const view = viewOf(bytes);
    for (let at = 0; at + 8 <= bytes.length; ) {
      const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
      let [size, head] = [view.getUint32(at), 8];
      if (size === 1) {
        if (at + 16 > bytes.length) return;
        [size, head] = [Number(view.getBigUint64(at + 8)), 16];
      }
      if (size < head) return;
      yield { type, all: bytes.subarray(at, at + size), body: bytes.subarray(at + head, at + size), complete: at + size <= bytes.length };
      at += size;
    }
  }
  const inside = (bytes, ...path) =>
    path.reduce((found, type) => found && [...boxesIn(found)].find((b) => b.type === type)?.body, bytes);

  function recordingOf(init, moov, length) {
    const known = inFrame && recordings.find((r) => same(r.init, init) && Math.abs(r.length - length) <= 3);
    if (known) return known;
    const mdhd = viewOf(inside(moov, 'trak', 'mdia', 'mdhd'));
    const trex = inside(moov, 'mvex', 'trex');
    const stsd = inside(moov, 'trak', 'mdia', 'minf', 'stbl', 'stsd');
    const recording = {
      length,
      init,
      timescale: mdhd.getUint32(mdhd.getUint8(0) === 1 ? 20 : 12),
      frameLength: trex ? viewOf(trex).getUint32(12) : 0,
      protected: !!stsd && String.fromCharCode(...stsd.subarray(12, 16)) === 'enca',
      size: 0,
      parts: [],
    };
    if (inFrame) recordings.push(recording);
    return recording;
  }

  // When a fragment plays, in seconds.
  function readTimes({ timescale, frameLength }, moof) {
    const traf = inside(moof, 'traf');
    const tfdt = viewOf(inside(traf, 'tfdt'));
    const start = tfdt.getUint8(0) === 1 ? Number(tfdt.getBigUint64(4)) : tfdt.getUint32(4);
    const tfhd = viewOf(inside(traf, 'tfhd'));
    const has = tfhd.getUint32(0);
    const each = has & 0x8 ? tfhd.getUint32(8 + (has & 0x1 ? 8 : 0) + (has & 0x2 ? 4 : 0)) : frameLength;
    let length = 0;
    for (const { type, body } of boxesIn(traf)) {
      if (type !== 'trun') continue;
      const trun = viewOf(body);
      const flags = trun.getUint32(0);
      const count = trun.getUint32(4);
      if (!(flags & 0x100)) {
        length += count * each;
        continue;
      }
      const first = 8 + (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0);
      const stride = [0x100, 0x200, 0x400, 0x800].filter((f) => flags & f).length * 4;
      for (let i = 0; i < count; i++) length += trun.getUint32(first + i * stride);
    }
    return { start: start / timescale, end: (start + length) / timescale };
  }

  // Takes in what the player adds to its buffer, which can be cut up anywhere.
  function record(tape, bytes, offset) {
    tape.rest = join(tape.rest, bytes);
    let used = 0;
    for (const { type, all, body, complete } of boxesIn(tape.rest)) {
      if (!complete) break;
      used += all.length;
      if (type === 'ftyp') tape.head = all.slice();
      else if (type === 'moov') {
        // Of what is being watched, only live streams are kept.
        if (!inFrame && !describeVideo()?.live) {
          tape.dropped = true;
          return;
        }
        // A live stream repeats this with every piece.
        const init = join(tape.head, all);
        if (!tape.recording || !same(tape.recording.init, init)) tape.recording = recordingOf(init, body, tape.source.duration);
      } else if (type === 'moof') tape.moof = all.slice();
      else if (type === 'mdat' && tape.moof && tape.recording) {
        const { recording } = tape;
        const { start, end } = readTimes(recording, inside(tape.moof, 'moof'));
        const data = join(tape.moof, all);
        tape.moof = null;
        if (recording.parts.some((p) => Math.abs(p.start - start - offset) < 0.01)) continue;
        recording.parts.push({ start: start + offset, end: end + offset, data });
        recording.size += data.length;
        while (recording.size > MAX_BYTES || (!inFrame && recording.parts[0].end < end + offset - LIVE_SECONDS)) {
          recording.size -= recording.parts.shift().data.length;
        }
      }
    }
    tape.rest = tape.rest.slice(used);
  }

  // `unreadable` is audio in a format that macOS cannot decode from a file.
  const startTape = (buffer, source, type) => {
    // What the player is done with is forgotten, as the page stays open for long.
    if (!inFrame) for (const [old, tape] of tapes) if (tape.source?.readyState === 'closed') tapes.delete(old);
    const empty = new Uint8Array();
    if (/^audio\/mp4/.test(type)) tapes.set(buffer, { source, recording: null, head: empty, moof: null, rest: empty });
    else if (!inFrame && /^audio\//.test(type)) tapes.set(buffer, { source, unreadable: true });
    else tapes.delete(buffer);
  };
  for (const Source of sources) {
    if (!Object.hasOwn(Source.prototype, 'addSourceBuffer')) continue;
    const original = Source.prototype.addSourceBuffer;
    Source.prototype.addSourceBuffer = function addSourceBuffer(type) {
      const buffer = original.call(this, type);
      try {
        startTape(buffer, this, type);
      } catch {
        // The player goes on, without a recording.
      }
      return buffer;
    };
  }
  let lastLoaded = 0; // when the player was last given anything, picture or sound
  const { appendBuffer, abort, changeType } = SourceBuffer.prototype;
  SourceBuffer.prototype.appendBuffer = function (data) {
    const result = appendBuffer.call(this, data);
    lastLoaded = Date.now();
    const tape = tapes.get(this);
    if (tape && !tape.unreadable) {
      try {
        record(tape, ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data), this.timestampOffset);
        if (tape.dropped) tapes.delete(this);
      } catch {
        tape.rest = new Uint8Array();
      }
    }
    return result;
  };
  SourceBuffer.prototype.abort = function () {
    const tape = tapes.get(this);
    if (tape && !tape.unreadable) [tape.rest, tape.moof] = [new Uint8Array(), null];
    return abort.call(this);
  };
  SourceBuffer.prototype.changeType = function (type) {
    changeType.call(this, type);
    try {
      startTape(this, tapes.get(this)?.source, type);
    } catch {
      // As above.
    }
  };

  // The parts of a recording with `from` to `to` seconds, or null if there is a gap
  // before `need`.
  function partsFor(recording, from, to, need = to) {
    const parts = recording.parts.filter((p) => p.end > from && p.start < to).sort((a, b) => a.start - b.start);
    let until = from;
    for (const p of parts) if (p.start <= until + 0.1) until = Math.max(until, p.end);
    return parts.length && parts[0].start <= from + 0.1 && until >= need ? parts : null;
  }
  const fileOf = (recording, parts) => parts.reduce((all, p) => join(all, p.data), recording.init);

  // The same for a live stream. There every piece is a file of its own and counts as
  // the first, and a decoder leaves out all but one of those. So they are numbered.
  function liveFileOf(recording, parts) {
    const numbered = parts.map((p, i) => {
      const data = p.data.slice();
      const mfhd = inside(data, 'moof', 'mfhd');
      if (mfhd?.length >= 8) viewOf(mfhd).setUint32(4, i + 1);
      return { data };
    });
    return fileOf(recording, numbered);
  }

  // ------------------------------------------------- the page being watched

  // The last `seconds` that were heard of the live stream `video`, as
  // { from, start, at, data }: an MP4 file that starts at `start`, of which the part
  // from `from` up to `at`, where the player is, is meant. Without `data` while there
  // is nothing to hand over, such as during an ad. Times are the player's own.
  function lastHeard(video, seconds) {
    const playing = player()?.querySelector?.('video');
    if (!playing || describeVideo()?.id !== video) return {};
    if (player().getPlayerState?.() === 0) return { ended: true };
    if (player().classList.contains('ad-showing')) return {};
    const at = playing.currentTime;
    const from = at - seconds;
    const open = [...tapes.values()].filter((tape) => tape.source?.readyState !== 'closed');
    for (const { recording } of open) {
      // Up to where the player is: a part is added whole, some seconds ahead.
      const parts = recording && partsFor(recording, from, at, at - 0.1);
      if (!parts) continue;
      if (recording.protected) return { error: 'This stream is copy-protected and cannot be analysed.' };
      return { from, start: parts[0].start, at, data: liveFileOf(recording, parts) };
    }
    if (open.length && open.every((tape) => tape.unreadable)) return { error: 'The sound of this stream is in a format that cannot be analysed.' };
    return {};
  }

  if (!inFrame) {
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (event.source !== window) return;
      if (msg?.tracklister === 'video?') {
        window.postMessage({ tracklister: 'video', id: msg.id, video: describeForPanel() }, location.origin);
      } else if (msg?.tracklister === 'live?') {
        const { data, ...heard } = lastHeard(msg.video, msg.seconds);
        window.postMessage({ tracklister: 'live', id: msg.id, ...heard, data: data?.buffer }, location.origin, data ? [data.buffer] : []);
      }
    });
    return;
  }

  // ------------------------------------------------------- the hidden frame

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // The recorded audio from `from` to `to` seconds, or null while there are gaps. The
  // player can also have something else loaded, such as an ad: that has another length.
  function recorded(from, to, length) {
    for (const recording of recordings) {
      if (!(Math.abs(recording.length - length) <= 3)) continue;
      // The sound can end slightly before the picture does.
      const parts = partsFor(recording, from, to, Math.min(to, length - 2));
      if (!parts) continue;
      if (recording.protected) throw new Error('This video is copy-protected and cannot be analysed.');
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

  // How long the player may be quiet, in ms, before it is asked again. After many jumps in
  // a row it can stop loading for good. Jumps do not help then, so from the third time on
  // the video is started anew. That throws away what is on its way, so a slow connection
  // is given more time every time.
  const PAUSES = [0, 3000, 3000, 9000, 27000];

  // What the audio is waiting for: the player, an ad, or the audio itself. The page
  // around the frame is told when that changes, so that it can say so.
  let waitingFor = null;
  const wait = (what) => {
    if (what === waitingFor) return;
    waitingFor = what;
    window.parent.postMessage({ tracklister: 'waiting', what }, location.origin);
  };

  async function load({ video, from, to, length }) {
    let deadline = 0;
    let stage = null;
    let tries = 0; // how often the player was asked
    let since = 0; // when it was asked last, or did something
    let reached = from; // how far the audio went then
    for (;;) {
      const found = recorded(from, to, length);
      if (found) return found;
      const there = !!player()?.seekTo && describeVideo()?.id === video;
      const ready = there && !player().classList.contains('ad-showing');
      const now = !there ? 'player' : ready ? 'audio' : 'ad';
      wait(now);
      // A tab that was opened in the background may load nothing until it is looked at.
      const unseen = document.hidden && !recordings.length;
      // The patience is for each of them: the player, the ads and the audio.
      if (now !== stage || unseen) deadline = Date.now() + PATIENCE;
      stage = now;
      if (Date.now() > deadline) throw new Error(there ? 'YouTube’s player did not load the audio.' : 'YouTube’s player did not load.');
      // Only the time counts in which the player could load the audio and did not.
      if (tries) since = !ready || unseen ? Date.now() : Math.max(since, lastLoaded);
      if (ready && !unseen && Date.now() - since > PAUSES[tries]) {
        // Straight to what is missing: while it has some seconds to go on with, a paused
        // player loads nothing more.
        const missing = firstMissing(from, length);
        // It has got further, so it still does what it is told.
        if (missing > reached) [tries, reached] = [Math.min(tries, 1), missing];
        if (tries < 2) player().seekTo(missing, true);
        else player().loadVideoById({ videoId: video, startSeconds: missing });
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
})();
