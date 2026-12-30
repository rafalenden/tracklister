import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fakeStorage, loadContent } from './load.mjs';

const track = { id: 'yt:abc:live', videoId: 'abc', title: 'A station', live: true };
const KEY = 'tl1:yt:abc:live';
const NOW = Date.now() / 1000;
const song = (title, matchOffset) => ({ ok: true, bpm: 124, match: { artist: 'A', title, matchOffset, artworkURL: 'https://example.com/a.jpg' } });
// Two songs, each heard twice, half a minute apart.
const HEARD = [song('One', 10), song('One', 40), song('Two', 5), song('Two', 35)];

// Loads the script for YouTube with its panel replaced by a recorder, and listens to a
// stream of which `pieces` are heard before it ends. A piece that is null is a moment
// with nothing new.
async function setup({ app = async () => ({ ok: true }), pieces = HEARD.length, identify = async (_msg, n) => HEARD[n - 1], stored = {}, recordings = [], onHear = () => {} } = {}) {
  const storage = fakeStorage(stored);
  const sent = [];
  const window = { addEventListener() {}, removeEventListener() {}, postMessage() {} };
  const api = await loadContent({
    location: new URL('https://www.youtube.com/watch?v=abc'),
    window,
    storage,
    sendMessage: async (msg) => {
      if (msg.type === 'hello') return app();
      sent.push(msg);
      return identify(msg, sent.length);
    },
  });
  const statuses = [];
  const panel = { status: '', message: null, entries: [], options: null, actions: [] };
  Object.assign(api.ui, {
    setStatus: (text) => statuses.push((panel.status = text)),
    setActions: (defs) => (panel.actions = defs),
    showMessage: (text, isError = false) => (panel.message = { text, isError }),
    showEntries: (entries, _onSeek, _empty, options) => Object.assign(panel, { entries, options }),
  });
  const queue = Array.isArray(pieces) ? [...pieces] : Array.from({ length: pieces }, (_, i) => i);
  let n = 0;
  let asked = 0;
  api.site.hear = async () => {
    asked += 1;
    onHear(panel, asked);
    if (!queue.length) return { ended: true };
    return queue.shift() === null ? null : { audio: 'AQID', skip: 2, ext: 'mp4', time: NOW + 30 * n++ };
  };
  let looked = 0;
  api.site.recordingOf = async () => recordings[looked++] ?? null;
  return { api, panel, statuses, sent, storage, labels: () => panel.actions.map((a) => a.label), asked: () => asked, looked: () => looked };
}

describe('a live stream', () => {
  test('is listed song by song as it plays, and saved', async () => {
    const s = await setup();
    await s.api.listen(track);
    assert.equal(s.sent.length, 4);
    assert.deepEqual(Object.keys(s.sent[0]).sort(), ['audio', 'ext', 'skip', 'type', 'window']);
    assert.deepEqual(s.panel.entries.map((e) => e.match.title), ['One', 'Two']);
    assert.equal(s.panel.options.live, true);
    assert.ok(s.statuses.includes('live · 1 tracks'));
    assert.ok(s.statuses.includes('live · 2 tracks'));
    assert.equal(s.storage.data[KEY].live, true);
    assert.deepEqual(s.storage.data[KEY].samples.map((x) => [Math.round(x.time - NOW), x.match.title, x.bpm]), [[0, 'One', 124], [30, 'One', 124], [60, 'Two', 124], [90, 'Two', 124]]);
  });

  test('shows the time of day of each song, also in the copied list', async () => {
    const s = await setup();
    await s.api.listen(track);
    const { clockTime } = s.api;
    assert.equal(s.panel.options.timeOf, clockTime);
    assert.match(clockTime(NOW), /^\d{1,2}[:.]\d{2}/);
    let copied;
    const button = { dataset: {}, ownerDocument: { defaultView: { navigator: { clipboard: { writeText: async (text) => (copied = text) } } } } };
    assert.deepEqual(s.labels(), ['Copy tracklist']);
    await s.panel.actions[0].onClick(button);
    const [first, second] = s.panel.entries;
    assert.equal(copied, `${clockTime(first.start)} A - One\n${clockTime(second.start)} A - Two`);
  });

  test('carries on with the saved list after a reload, without the songs of long ago', async () => {
    const samples = [
      { time: NOW - 13 * 3600, match: song('Yesterday', 10).match },
      { time: NOW - 13 * 3600 + 30, match: song('Yesterday', 40).match },
      { time: NOW - 600, match: song('Before', 10).match },
      { time: NOW - 570, match: song('Before', 40).match },
    ];
    let first;
    const s = await setup({ stored: { [KEY]: { v: 5, live: true, samples } }, onHear: (panel, asked) => asked === 1 && (first = panel.entries.map((e) => e.match.title)) });
    await s.api.listen(track);
    assert.deepEqual(first, ['Before']);
    assert.deepEqual(s.panel.entries.map((e) => e.match.title), ['Before', 'One', 'Two']);
    assert.equal(s.storage.data[KEY].samples.length, 6);
  });

  test('waits while there is nothing new, as during an ad or a pause', async () => {
    const s = await setup({ pieces: [...Array(12).fill(null), 0, 1] });
    await s.api.listen(track);
    assert.equal(s.asked(), 15);
    assert.equal(s.sent.length, 2);
    assert.ok(s.statuses.includes('0 tracks · waiting for the stream'));
    assert.equal(s.statuses.at(-1), '1 tracks · stream ended');
  });

  test('keeps a moment that Shazam did not recognise, without a song', async () => {
    const s = await setup({ pieces: 2, identify: async () => ({ ok: true }) });
    await s.api.listen(track);
    assert.deepEqual(s.storage.data[KEY].samples.map((x) => x.match), [null, null]);
    assert.deepEqual(s.panel.entries, []);
    assert.deepEqual(s.labels(), []);
  });

  test('is scanned whole once it is over and YouTube has it as a video', async () => {
    const recording = { id: 'yt:abc', videoId: 'abc', title: 'A station', duration: 20 * 60 * 1000 };
    const s = await setup({ recordings: [null, null, recording], identify: async (_msg, n) => HEARD[n - 1] ?? song('Earlier', 0) });
    const segments = Array.from({ length: 120 }, (_, i) => ({ start: i * 10, duration: 10 }));
    let scanned;
    s.api.site.openAudio = async (which) => {
      scanned = which;
      return { segments, duration: 1200, inOrder: true, slice: async () => ({ audio: 'AQID', skip: 0, ext: 'mp4' }) };
    };
    await s.api.listen(track);
    for (let i = 0; i < 200 && !s.storage.data['tl1:yt:abc']?.complete; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(s.looked(), 3);
    assert.equal(scanned, recording);
    assert.equal(s.storage.data['tl1:yt:abc'].complete, true);
    assert.equal(s.panel.options, undefined);
    // What was heard live is still there.
    assert.equal(s.storage.data[KEY].samples.length, 4);
  });

  test('gives up looking for the video after a while', async () => {
    const s = await setup();
    await s.api.listen(track);
    assert.equal(s.looked(), s.api.CFG.recordingTries);
    assert.equal(s.statuses.at(-1), '2 tracks · stream ended');
  });

  test('says at once when the app is missing', async () => {
    const s = await setup({ app: async () => ({ ok: false, native: false, error: 'No app.' }) });
    await s.api.listen(track);
    assert.deepEqual(s.panel.message, { text: 'No app.', isError: true });
    assert.equal(s.asked(), 0);
    assert.deepEqual(s.labels(), ['Try again']);
  });

  test('says when the app does not answer, and can be tried again', async () => {
    const s = await setup({ identify: async () => ({ ok: false, native: false, error: 'No app.' }) });
    await s.api.listen(track);
    assert.deepEqual(s.panel.message, { text: 'No app.', isError: true });
    assert.equal(s.panel.status, 'failed');
    assert.deepEqual(s.labels(), ['Try again']);
  });

  test('keeps the list when it is interrupted', async () => {
    const s = await setup({ pieces: 8, identify: async (_msg, n) => HEARD[n - 1] ?? { ok: false, error: 'Shazam said no.' } });
    await s.api.listen(track);
    assert.equal(s.sent.length, 8);
    assert.equal(s.panel.status, '2 tracks · interrupted: Shazam said no.');
    assert.deepEqual(s.labels(), ['Copy tracklist', 'Try again']);
    assert.equal(s.storage.data[KEY].samples.length, 4);
  });

  test('says when the sound cannot be read', async () => {
    const s = await setup();
    s.api.site.hear = async () => {
      throw new Error('The sound of this stream is in a format that cannot be analysed.');
    };
    await s.api.listen(track);
    assert.match(s.panel.message.text, /cannot be analysed/);
  });
});
