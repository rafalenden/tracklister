import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fakeStorage, loadContent, response } from './load.mjs';

const track = {
  id: 1,
  kind: 'track',
  duration: 20 * 60 * 1000,
  media: { transcodings: [{ url: 'https://api-v2.soundcloud.com/media/1', format: { protocol: 'hls', mime_type: 'audio/mpeg' } }] },
};
const KEY = 'tl1:1';
const PLAYLIST = Array.from({ length: 120 }, (_, i) => `#EXTINF:10,\n${i}.mp3`).join('\n'); // 40 samples
const song = (artist = 'A', title = 'One') => ({ ok: true, match: { artist, title, matchOffset: 0 } });

// Loads the script with its panel replaced by a recorder and scans `track`.
async function setup({ identify = async () => song(), stored = {} } = {}) {
  const storage = fakeStorage(stored);
  const sent = [];
  let resolved = 0;
  const api = await loadContent({
    storage,
    sendMessage: async (msg) => {
      sent.push(msg);
      return identify(msg, sent.length);
    },
    fetch: async (url) => {
      if (String(url).startsWith('https://api-v2.')) return response({ url: `https://cdn.sndcdn.com/${++resolved}/p.m3u8` });
      return response(PLAYLIST);
    },
  });
  const panel = { status: '', message: null, entries: [], actions: [] };
  Object.assign(api.ui, {
    setStatus: (text) => (panel.status = text),
    setActions: (defs) => (panel.actions = defs),
    showMessage: (text, isError = false) => (panel.message = { text, isError }),
    showEntries: (entries) => (panel.entries = entries),
  });
  api.setCurrent({ track, clientId: 'client' });
  return { api, panel, sent, storage, labels: () => panel.actions.map((a) => a.label), playlists: () => resolved };
}

describe('scanning', () => {
  test('a finished scan shows the songs and is saved', async () => {
    const s = await setup();
    await s.api.scan(track);
    assert.equal(s.sent.length, 40);
    assert.deepEqual(Object.keys(s.sent[0]).sort(), ['ext', 'init', 'segments', 'type', 'window']);
    assert.equal(s.panel.status, '1 tracks');
    assert.deepEqual(s.labels(), ['Copy tracklist', 'Rescan']);
    assert.equal(s.storage.data[KEY].complete, true);
    assert.equal(s.storage.data[KEY].samples.length, 40);
  });

  test('a saved scan is shown without identifying anything', async () => {
    const samples = [{ time: 10, match: song().match }];
    const s = await setup({ stored: { [KEY]: { v: 3, complete: true, samples } } });
    await s.api.scan(track);
    assert.equal(s.sent.length, 0);
    assert.equal(s.panel.entries.length, 1);
    assert.equal(s.panel.status, '1 tracks (saved)');
  });

  test('an unfinished scan only identifies what is missing', async () => {
    const samples = [10, 40, 70].map((time) => ({ time, match: song().match }));
    const s = await setup({ stored: { [KEY]: { v: 3, complete: false, samples } } });
    await s.api.scan(track);
    assert.equal(s.sent.length, 37);
    assert.equal(s.storage.data[KEY].samples.length, 40);
    assert.equal(s.storage.data[KEY].complete, true);
  });

  test('samples without a match are tried again at other tempos', async () => {
    const s = await setup({
      identify: async (msg) => (msg.tempos ? song('B', 'Two') : msg.segments[0].endsWith('/0.mp3') ? song() : { ok: true }),
    });
    await s.api.scan(track);
    assert.equal(s.sent.filter((m) => !m.tempos).length, 40);
    const unmatched = s.sent.filter((m) => !m.tempos && !m.segments[0].endsWith('/0.mp3')).map((m) => m.segments[0]);
    assert.deepEqual(s.sent.filter((m) => m.tempos).map((m) => m.segments[0]).sort(), unmatched.sort());
    assert.ok(s.sent.slice(0, 40).every((m) => !m.tempos), 'the first pass goes first');
    assert.ok(s.panel.entries.some((e) => e.match.artist === 'B'));
    assert.equal(s.storage.data[KEY].complete, true);
    assert.equal(s.storage.data[KEY].samples.length, 40);
  });

  test('a song only ever named at one tempo is left out', async () => {
    const s = await setup({
      identify: async (msg, n) => (msg.tempos ? { ...song('B', 'Two'), weak: true } : n <= 2 ? song() : { ok: true }),
    });
    await s.api.scan(track);
    assert.deepEqual(s.panel.entries.map((e) => e.match.artist), ['A']);
  });

  test('a scan saved before the tempo pass only has its gaps checked', async () => {
    const samples = Array.from({ length: 40 }, (_, i) => ({ time: 10 + 30 * i, match: i < 35 ? song().match : null }));
    const s = await setup({ stored: { [KEY]: { v: 2, complete: true, samples } } });
    await s.api.scan(track);
    assert.equal(s.sent.length, 5);
    assert.ok(s.sent.every((m) => m.tempos));
    assert.equal(s.storage.data[KEY].v, 3);
    assert.equal(s.storage.data[KEY].complete, true);
  });

  test('gaps already checked are not checked again', async () => {
    const samples = Array.from({ length: 40 }, (_, i) => ({ time: 10 + 30 * i, match: null, tempos: i < 35 }));
    const s = await setup({ stored: { [KEY]: { v: 3, complete: false, samples } } });
    await s.api.scan(track);
    assert.equal(s.sent.length, 5);
  });

  test('a rescan ignores what was saved', async () => {
    const s = await setup({ stored: { [KEY]: { v: 3, complete: true, samples: [{ time: 10, match: song('Old').match }] } } });
    await s.api.scan(track, { force: true });
    assert.equal(s.sent.length, 40);
    assert.deepEqual(s.panel.entries.map((e) => e.match.artist), ['A']);
  });

  test('expired addresses are refreshed once and the samples retried', async () => {
    const s = await setup({
      identify: async (msg) => (msg.segments[0].includes('/1/') ? { ok: false, status: 403, error: 'expired' } : song()),
    });
    await s.api.scan(track);
    assert.equal(s.playlists(), 2);
    assert.equal(s.storage.data[KEY].complete, true);
  });

  test('a few failed samples leave the scan open to continue', async () => {
    const s = await setup({ identify: async (_msg, n) => (n === 5 ? { ok: false, error: 'blip' } : song()) });
    await s.api.scan(track);
    assert.equal(s.panel.status, '1 tracks (1 samples failed)');
    assert.deepEqual(s.labels(), ['Continue', 'Copy tracklist']);
    assert.equal(s.storage.data[KEY].complete, false);
    assert.equal(s.storage.data[KEY].samples.length, 39);
  });

  test('a missing native app ends the scan with its error', async () => {
    const s = await setup({ identify: async () => Promise.reject(new Error('no native app')) });
    await s.api.scan(track);
    assert.ok(s.sent.length <= 3, `${s.sent.length} requests`);
    assert.deepEqual(s.panel.message, { text: 'no native app', isError: true });
    assert.deepEqual(s.labels(), ['Continue', 'Start over']);
  });

  test('Stop ends the scan early and keeps what was found', async () => {
    let s;
    s = await setup({
      identify: async (_msg, n) => {
        if (n === 6) s.panel.actions.find((a) => a.label === 'Stop').onClick();
        return song();
      },
    });
    await s.api.scan(track);
    assert.ok(s.sent.length < 12, `${s.sent.length} requests`);
    assert.equal(s.panel.status, '1 tracks (stopped early)');
    assert.equal(s.storage.data[KEY].complete, false);
    assert.equal(s.storage.data[KEY].samples.length, s.sent.length);
  });

  test('a page without a client id shows an error', async () => {
    const s = await setup();
    s.api.setCurrent({ track, clientId: null });
    await s.api.scan(track);
    assert.match(s.panel.message.text, /client id/);
    assert.deepEqual(s.labels(), ['Try again']);
  });
});
