// Runs inside the page of a site (not the extension's isolated world), before the site's
// own script there, which takes this function off the page again. It keeps the audio that
// the site's player is given, so that it can be handed over as a file.
//   wanted()   whether what the player starts with is to be kept
//   seconds    how much is kept, up to what came last
//   joined     a new buffer of the player carries on with the recording of the same stream,
//              as after an ad
'use strict';

window.tracklisterRecorder = ({ wanted = () => true, seconds = Infinity, joined = false } = {}) => {
  // Where each audio buffer of the player is: what it was given of a box that is not
  // complete yet, and the recording that the rest goes to.
  const tapes = new Map();
  // All audio so far, as { length, init, timescale, frameLength, protected, size,
  // parts: [{ start, end, data }] }. Only kept here if they are `joined`.
  const recordings = [];
  const MAX_BYTES = 150e6; // far more than the player itself keeps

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
    const known = joined && recordings.find((r) => same(r.init, init) && Math.abs(r.length - length) <= 3);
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
    if (joined) recordings.push(recording);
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
        if (!wanted()) {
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
        // What was already there is kept, and what is put in its place replaces it.
        const at = recording.parts.findIndex((p) => Math.abs(p.start - start - offset) < 0.2);
        if (at >= 0) {
          if (Math.abs(recording.parts[at].start - start - offset) < 0.01) continue;
          recording.size -= recording.parts.splice(at, 1)[0].data.length;
        }
        recording.parts.push({ start: start + offset, end: end + offset, data });
        recording.size += data.length;
        while (recording.size > MAX_BYTES || recording.parts[0].end < end + offset - seconds) {
          recording.size -= recording.parts.shift().data.length;
        }
      }
    }
    tape.rest = tape.rest.slice(used);
  }

  // What was given last, if it has to wait. A player can leave it to the browser to put a
  // piece after the one before or at the time it was sent to, whatever time is in the piece
  // ("sequence"). The buffer has the right offset only once it has taken the piece in.
  const waiting = new WeakMap();
  function takeIn(buffer) {
    const bytes = waiting.get(buffer);
    waiting.delete(buffer);
    if (bytes) keep(buffer, bytes);
  }
  function keep(buffer, bytes) {
    const tape = tapes.get(buffer);
    if (!tape || tape.unreadable) return;
    try {
      record(tape, bytes, buffer.timestampOffset);
      if (tape.dropped) tapes.delete(buffer);
    } catch {
      tape.rest = new Uint8Array();
    }
  }

  // `unreadable` is audio in a format that macOS cannot decode from a file.
  const startTape = (buffer, source, type) => {
    // What the player is done with is forgotten, as the page stays open for long.
    if (!joined) for (const [old, tape] of tapes) if (tape.source?.readyState === 'closed') tapes.delete(old);
    const empty = new Uint8Array();
    if (/^audio\/mp4/.test(type)) tapes.set(buffer, { source, recording: null, head: empty, moof: null, rest: empty });
    else if (!joined && /^audio\//.test(type)) tapes.set(buffer, { source, unreadable: true });
    else tapes.delete(buffer);
  };
  for (const Source of [window.MediaSource, window.ManagedMediaSource].filter(Boolean)) {
    if (!Object.hasOwn(Source.prototype, 'addSourceBuffer')) continue;
    const original = Source.prototype.addSourceBuffer;
    Source.prototype.addSourceBuffer = function addSourceBuffer(type) {
      const buffer = original.call(this, type);
      try {
        startTape(buffer, this, type);
        // Before the player listens, as it may move on at once.
        buffer.addEventListener('updateend', () => takeIn(buffer));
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
    if (tapes.has(this)) {
      const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
      if (this.mode === 'sequence') waiting.set(this, bytes.slice());
      else keep(this, bytes);
    }
    return result;
  };
  SourceBuffer.prototype.abort = function () {
    const tape = tapes.get(this);
    waiting.delete(this);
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
  // before `need`. One that only has the first moment is left out, as they seldom start
  // exactly on the second.
  function partsFor(recording, from, to, need = to) {
    const parts = recording.parts.filter((p) => p.end > from + 0.1 && p.start < to).sort((a, b) => a.start - b.start);
    let until = from;
    for (const p of parts) if (p.start <= until + 0.1) until = Math.max(until, p.end);
    return parts.length && parts[0].start <= from + 0.1 && until >= need ? parts : null;
  }
  const fileOf = (recording, parts) => parts.reduce((all, p) => join(all, p.data), recording.init);

  // The same for parts that are not numbered one after the other, as a decoder leaves out
  // what does not follow: in a live stream every piece is a file of its own and counts as
  // the first, and in others a number is missing where the player has jumped.
  function numberedFileOf(recording, parts) {
    const numbered = parts.map((p, i) => {
      const data = p.data.slice();
      const mfhd = inside(data, 'moof', 'mfhd');
      if (mfhd?.length >= 8) viewOf(mfhd).setUint32(4, i + 1);
      return { data };
    });
    return fileOf(recording, numbered);
  }

  return { tapes, recordings, partsFor, fileOf, numberedFileOf, lastLoaded: () => lastLoaded };
};
