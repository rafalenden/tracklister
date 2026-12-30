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
// Where in the set a request is about, in seconds.
const placeOf = (msg) => Number(msg.segments[0].match(/(\d+)\.mp3$/)[1]) * 10;
// The answer for a song that began `from` seconds into the set and plays on, or for one
// that is always named at the same place, as wrong guesses are.
const song = (artist = 'A', title = 'One', from = 0) => ({ ok: true, match: { artist, title }, from });
const guess = (artist, title) => ({ ok: true, match: { artist, title, matchOffset: 0 } });

// Loads the script with its panel replaced by a recorder and scans `track`.
async function setup({ identify = async () => song(), app = async () => ({ ok: true }), stored = {}, uploads = [], set = track, covers = async () => [] } = {}) {
  const storage = fakeStorage(stored);
  const sent = [];
  let resolved = 0;
  const api = await loadContent({
    storage,
    sendMessage: async (msg) => {
      if (msg.type === 'hello') return app();
      sent.push(msg);
      const reply = await identify(msg, sent.length);
      if (!reply) return reply;
      const { from, ...answer } = reply;
      return from === undefined ? answer : { ...answer, match: { ...answer.match, matchOffset: placeOf(msg) - from } };
    },
    fetch: async (url) => {
      if (String(url).startsWith('https://itunes.')) return response({ results: await covers(url) });
      if (String(url).includes('/search/tracks')) return response({ collection: uploads });
      if (String(url).includes('/media/song')) return response({ url: 'https://cdn.sndcdn.com/song/p.m3u8' });
      if (String(url).startsWith('https://api-v2.')) return response({ url: `https://cdn.sndcdn.com/${++resolved}/p.m3u8` });
      return response(String(url).includes('/song/') ? PLAYLIST.split('\n').slice(0, 40).join('\n') : PLAYLIST);
    },
  });
  const statuses = [];
  const panel = { status: '', message: null, entries: [], actions: [] };
  Object.assign(api.ui, {
    setStatus: (text) => statuses.push((panel.status = text)),
    setActions: (defs) => (panel.actions = defs),
    showMessage: (text, isError = false) => (panel.message = { text, isError }),
    showEntries: (entries) => (panel.entries = entries),
  });
  const drawn = []; // up to where the line went, and the samples of it
  api.site.tempo = {
    show: (course, duration, until = Infinity, levels) => {
      panel.tempo = { course, duration, until, levels: levels && [...levels] };
      drawn.push(course.map((x) => x.time).filter((time) => time < until));
    },
    settle() {},
  };
  api.setCurrent(set);
  api.setClientId('client');
  return { api, panel, statuses, drawn, sent, storage, labels: () => panel.actions.map((a) => a.label), playlists: () => resolved };
}

describe('scanning', () => {
  test('says what the audio is waiting for while it is slow to come', async () => {
    const s = await setup();
    let asked = 0;
    s.api.site.waitingFor = () => (asked++ ? null : 'waiting for an ad to pass');
    await s.api.scan(track);
    assert.match(s.statuses.find((text) => text.includes('waiting')), /^0\/\d+ samples · waiting for an ad to pass…$/);
    assert.ok(s.statuses.some((text) => /^1\/\d+ samples · \d+ tracks$/.test(text)));
  });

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
    const samples = [10, 40].map((time) => ({ time, match: { ...song().match, matchOffset: time }, bpm: 124 }));
    const s = await setup({ stored: { [KEY]: { v: 6, complete: true, samples } } });
    await s.api.scan(track);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.sent.length, 0);
    assert.equal(s.panel.entries.length, 1);
    assert.equal(s.panel.status, '1 tracks (saved)');
  });

  test('a saved scan that has a song under two spellings lists it once, with the links of both', async () => {
    const upload = { artist: 'En:vy', title: 'Damaio', soundcloudURL: 'https://soundcloud.com/envy/damaio' };
    const named = { artist: 'Envy', title: 'Damaio', shazamID: '7', appleMusicURL: 'https://music.apple.com/7' };
    const samples = [
      { time: 10, match: { ...upload, matchOffset: 2 }, original: true },
      { time: 30, match: { ...upload, matchOffset: 22 }, original: true },
      { time: 40, match: { ...named, matchOffset: 32 } },
      { time: 70, match: { ...named, matchOffset: 62 } },
    ];
    const s = await setup({ stored: { [KEY]: { v: 5, complete: true, samples } } });
    await s.api.scan(track);
    assert.equal(s.panel.entries.length, 1);
    const { match, start } = s.panel.entries[0];
    assert.equal(start, 8);
    assert.deepEqual([match.artist, match.shazamID, match.appleMusicURL, match.soundcloudURL], ['Envy', '7', named.appleMusicURL, upload.soundcloudURL]);
  });

  describe('tempo', () => {
    const at = (msg) => Number(msg.segments[0].match(/(\d+)\.mp3$/)[1]) * 10;
    // One song, played 5% faster than it is.
    const faster = (msg) => ({ ok: true, match: { artist: 'A', title: 'One', matchOffset: at(msg) * 1.05 }, bpm: 126 });

    test('is that of the song at its normal speed', async () => {
      const s = await setup({ identify: async (msg) => ({ ...faster(msg), ...(at(msg) === 40 && { bpm: 63 }) }) });
      await s.api.scan(track);
      const { tempo } = s.panel.entries[0];
      assert.ok(Math.abs(tempo.own - 120) < 0.01, `${tempo.own}`);
      assert.equal(tempo.played, 126);
      assert.equal(tempo.exact, true);
      assert.ok(!s.sent.some((m) => m.measure));
    });

    test('is left out when there is no steady beat', async () => {
      const s = await setup();
      await s.api.scan(track);
      assert.equal(s.panel.entries[0].tempo, null);
      assert.ok(s.storage.data[KEY].samples.every((x) => x.bpm === null));
    });

    test('is approximate when the speed is not known', async () => {
      const samples = [
        ...[10, 40].map((time) => ({ time, match: { ...song().match, matchOffset: time }, bpm: 124 })),
        { time: 100, match: guess('B', 'Two').match, rate: 0.965, bpm: 130 },
      ];
      const s = await setup({ stored: { [KEY]: { v: 5, complete: true, samples } } });
      await s.api.scan(track);
      assert.equal(s.panel.entries[1].tempo.exact, false);
      assert.equal(Math.round(s.panel.entries[1].tempo.own), 125);
    });

    test('is added to a scan saved without it, from a few samples where there is no chart', async () => {
      const samples = Array.from({ length: 20 }, (_, i) => ({ time: 10 + 30 * i, match: { ...song().match, matchOffset: 30 * i } }));
      const s = await setup({
        stored: { [KEY]: { v: 5, complete: true, samples } },
        identify: async (msg) => (msg.measure ? { ok: true, bpm: 124 } : { ok: false }),
      });
      s.api.site.tempo = undefined;
      await s.api.scan(track);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(s.sent.length, 5);
      assert.equal(s.panel.entries[0].tempo.own, 124);
      assert.equal(s.storage.data[KEY].samples.filter((x) => x.bpm === 124).length, 5);
      assert.equal(s.storage.data[KEY].complete, true);
      assert.equal(s.panel.tempo, undefined);
    });

    test('is charted over the whole set, also where Shazam knows nothing', async () => {
      const s = await setup({ identify: async (msg) => ({ ...(at(msg) < 600 ? faster(msg) : { ok: true }), bpm: at(msg) < 600 ? 126 : 130 }) });
      await s.api.scan(track);
      const { course, duration } = s.panel.tempo;
      assert.equal(duration, 1200);
      assert.deepEqual(course.map((x) => x.bpm), [...Array(20).fill(126), ...Array(20).fill(130)]);
      assert.ok(!s.sent.some((m) => m.measure), 'nothing is asked about twice for it');
    });

    test('is charted for a scan saved without it, from every sample', async () => {
      const samples = Array.from({ length: 20 }, (_, i) => ({ time: 10 + 30 * i, match: i % 2 ? null : { ...song().match, matchOffset: 30 * i } }));
      const s = await setup({
        stored: { [KEY]: { v: 5, complete: true, samples } },
        identify: async (msg) => ({ ok: true, ...(at(msg) !== 40 && { bpm: 124 }) }),
      });
      await s.api.scan(track);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(s.sent.filter((m) => m.measure).length, 20);
      assert.equal(s.panel.tempo.course.length, 19);
      // What has no beat is not asked about at the next visit.
      assert.ok(s.storage.data[KEY].samples.every((x) => x.bpm !== undefined));
    });

    describe('of a scan from before techno was measured right', () => {
      const saved = (complete = true) => ({ [KEY]: { v: 5, complete, samples: Array.from({ length: complete ? 40 : 25 }, (_, i) => ({ time: 10 + 30 * i, match: { ...song().match, matchOffset: 30 * i }, bpm: 179 })) } });
      const visit = async (identify, change, complete) => {
        const s = await setup({ stored: saved(complete), identify });
        change?.(s.api.site);
        await s.api.scan(track);
        await new Promise((r) => setTimeout(r, 50));
        return s;
      };
      const bpms = (s) => [...new Set(s.storage.data[KEY].samples.map((x) => x.bpm))];

      test('is measured again, once', async () => {
        const s = await visit(async () => ({ ok: true, bpm: 134 }));
        assert.ok(s.sent.length === 40 && s.sent.every((m) => m.measure));
        assert.deepEqual([...new Set(s.panel.tempo.course.map((x) => x.bpm))], [134]);
        assert.deepEqual([bpms(s), s.storage.data[KEY].v, s.storage.data[KEY].complete], [[134], 6, true]);
      });

      test('is measured again too when the scan was not finished, once it is', async () => {
        const s = await visit(async (msg) => ({ ...(msg.measure ? { ok: true } : song('A', 'One', at(msg))), bpm: 134 }), null, false);
        assert.deepEqual([s.sent.filter((m) => !m.measure).length, s.sent.filter((m) => m.measure).length], [15, 25]);
        assert.deepEqual([...new Set(s.panel.tempo.course.map((x) => x.bpm))], [134]);
        assert.deepEqual([bpms(s), s.storage.data[KEY].v, s.storage.data[KEY].complete], [[134], 6, true]);
      });

      test('stays as it is while that is not possible, for the next visit to try again', async () => {
        const s = await visit(async () => ({ ok: false, error: 'not now' }));
        assert.deepEqual([...new Set(s.panel.tempo.course.map((x) => x.bpm))], [179]);
        assert.deepEqual([bpms(s), s.storage.data[KEY].v], [[179], 5]);
      });

      test('stays as it is where there is no chart', async () => {
        const s = await visit(async () => ({ ok: true, bpm: 134 }), (site) => (site.tempo = undefined));
        assert.equal(s.sent.length, 0);
      });
    });

    describe('in one line that grows from left to right', () => {
      // The outline has a sample every two minutes, so there is a hole where more is missing.
      const inOnePiece = (times) => times.every((time, i) => time - (times[i - 1] ?? 0) <= 130);
      const later = (ms) => new Promise((r) => setTimeout(r, ms));
      // The second of every six answers takes long, and the others come at once.
      const uneven = async (msg, n) => {
        await later(n % 6 === 2 ? 15 : 1);
        return { ...faster(msg), bpm: 126 };
      };
      const unmeasured = () => Array.from({ length: 40 }, (_, i) => ({ time: 10 + 30 * i, match: { ...song().match, matchOffset: 30 * i }, ...(i % 9 === 8 && { bpm: 126 }) }));

      test('while the answers come out of order', async () => {
        const s = await setup({ identify: uneven });
        await s.api.scan(track);
        assert.ok(s.drawn.length > 10);
        assert.deepEqual(s.drawn.filter((x) => !inOnePiece(x)), []);
        assert.equal(s.drawn.at(-1).length, 40);
        assert.equal(s.panel.tempo.until, Infinity);
      });
      test('also when a request fails, which is not waited for', async () => {
        const s = await setup({ identify: async (msg, n) => (at(msg) === 250 ? { ok: false, error: 'no' } : uneven(msg, n)) });
        await s.api.scan(track);
        assert.equal(s.panel.tempo.until, Infinity);
        assert.equal(s.drawn.at(-1).length, 39);
      });
      test('also when a scan goes on that was left in its outline', async () => {
        const samples = [10, 130, 490].map((time) => ({ time, match: { ...song().match, matchOffset: time }, bpm: 126 }));
        const s = await setup({ stored: { [KEY]: { v: 5, complete: false, samples } }, identify: uneven });
        await s.api.scan(track);
        assert.deepEqual(s.drawn.filter((x) => !inOnePiece(x)), []);
        assert.equal(s.drawn.at(-1).length, 40);
      });
      test('at once when a scan goes on that only has to find where songs start', async () => {
        // The second song was first heard 90 seconds into it.
        const songAt = (time) => (time < 310 ? { ...song().match, matchOffset: time } : { ...song('B', 'Two').match, matchOffset: time - 220 });
        const samples = Array.from({ length: 40 }, (_, i) => 10 + 30 * i).map((time) => ({ time, match: songAt(time), bpm: 126 }));
        let before;
        const s = await setup({
          stored: { [KEY]: { v: 6, complete: false, samples } },
          identify: async (msg) => {
            assert.ok(msg.under);
            before ??= s.drawn.at(-1)?.length;
            return { ok: true, matches: [] };
          },
        });
        await s.api.scan(track);
        assert.ok(s.statuses.includes('validating timestamps 0/1'));
        assert.equal(before, 40);
      });
      test('also when a saved scan has only some of the tempos', async () => {
        const s = await setup({ stored: { [KEY]: { v: 5, complete: true, samples: unmeasured() } }, identify: uneven });
        await s.api.scan(track);
        await later(200);
        assert.deepEqual(s.drawn[0], [], 'the first one is still to be measured');
        assert.deepEqual(s.drawn.filter((x) => !inOnePiece(x)), []);
        assert.equal(s.drawn.at(-1).length, 40);
      });
      test('and shows what there is when the rest cannot be known', async () => {
        const s = await setup({ stored: { [KEY]: { v: 5, complete: true, samples: unmeasured() } }, identify: async () => ({ ok: false }) });
        await s.api.scan(track);
        await later(50);
        assert.equal(s.panel.tempo.until, Infinity);
        assert.equal(s.drawn.at(-1).length, 4);
        const stuck = await setup({
          stored: { [KEY]: { v: 5, complete: false, samples: unmeasured().slice(0, 20).map((x) => ({ ...x, bpm: 126 })) } },
          app: async () => ({ ok: false, native: false, error: 'not running' }),
        });
        await stuck.api.scan(track);
        assert.equal(stuck.drawn.at(-1)?.length, 20);
      });
    });

    describe('over a waveform that is made of how loud the set is', () => {
      const visit = async (identify, stored) => {
        const s = await setup({ stored: stored && { [KEY]: stored }, identify });
        s.api.site.tempo.loudness = true;
        await s.api.scan(track);
        await new Promise((r) => setTimeout(r, 50));
        return s;
      };
      // Six numbers for the 12 seconds of a slice, each how many minutes into the set that is.
      const answer = async (msg) => ({ ...faster(msg), bpm: 126, ...(msg.levels && { levels: Array(6).fill(Math.floor(at(msg) / 60)) }) });
      const samples = Array.from({ length: 40 }, (_, i) => ({ time: 10 + 30 * i, match: { ...song().match, matchOffset: 30 * i }, bpm: 124 }));

      test('which is asked for with the samples, and saved', async () => {
        const s = await visit(async (msg) => (at(msg) < 600 || msg.tempos ? answer(msg) : { ok: true, levels: msg.levels && Array(6).fill(9) }));
        assert.ok(s.sent.every((m) => (m.tempos ? !m.levels : m.levels === 2)));
        assert.ok(!s.sent.some((m) => m.measure), 'nothing is asked about twice for it');
        const { levels } = s.storage.data[KEY];
        assert.equal(levels.length, 600);
        assert.deepEqual(levels.slice(0, 25), [...Array(5).fill(null), ...Array(6).fill(0), ...Array(9).fill(null), ...Array(5).fill(0)]);
        assert.equal(levels[155], 5);
        assert.deepEqual(s.panel.tempo.levels, levels);
      });

      test('which is measured for a scan saved without it, once, and leaves the tempo as it is', async () => {
        const s = await visit(answer, { v: 6, complete: true, samples });
        assert.ok(s.sent.length === 40 && s.sent.every((m) => m.measure && m.levels === 2));
        assert.equal(s.drawn[0].length, 40, 'the line is there from the beginning');
        assert.ok(s.storage.data[KEY].samples.every((x) => x.bpm === 124));
        assert.equal(s.panel.tempo.levels[155], 5);
        const again = await visit(answer, s.storage.data[KEY]);
        assert.equal(again.sent.length, 0);
        assert.equal(again.panel.tempo.levels[155], 5);
      });

      test('and is left out where the app does not tell that yet', async () => {
        const old = async (msg) => ({ ...faster(msg), bpm: 126 });
        const s = await visit(old, { v: 6, complete: true, samples });
        assert.ok(s.sent.length <= 6, `it is not asked for everywhere: ${s.sent.length}`);
        assert.equal(s.storage.data[KEY].levels, null);
        assert.equal((await visit(old, s.storage.data[KEY])).sent.length, 0);
      });

      test('but not on pages that have a waveform', async () => {
        const s = await setup({ identify: answer });
        await s.api.scan(track);
        assert.ok(!s.sent.some((m) => 'levels' in m));
        assert.ok(!('levels' in s.storage.data[KEY]));
      });
    });

    test('is not charted for a single song', async () => {
      const s = await setup({ set: { ...track, duration: 5 * 60 * 1000 } });
      await s.api.scan({ ...track, duration: 5 * 60 * 1000 });
      assert.deepEqual(s.panel.tempo?.course ?? [], []);
    });
  });

  describe('covers Shazam does not have', () => {
    const found = { artistName: 'A', trackName: 'One', artworkUrl100: 'https://img/one.jpg' };
    const saved = () => ({
      [KEY]: { v: 5, complete: true, samples: [10, 40].map((time) => ({ time, match: { ...song().match, matchOffset: time } })) },
    });
    const settle = () => new Promise((r) => setTimeout(r, 20));

    test('are looked up once, shown and saved', async () => {
      let asked = 0;
      const s = await setup({ stored: saved(), covers: async () => (asked++, [found]) });
      await s.api.scan(track);
      await settle();
      assert.equal(asked, 1);
      assert.equal(s.panel.entries[0].match.artworkURL, found.artworkUrl100);
      assert.equal(s.storage.data[KEY].complete, true);
      assert.ok(s.storage.data[KEY].samples.every((x) => x.match.artworkURL === found.artworkUrl100));
      await s.api.scan(track);
      await settle();
      assert.equal(asked, 1);
    });

    test('do not matter when the search fails', async () => {
      const s = await setup({ stored: saved(), covers: async () => Promise.reject(new Error('offline')) });
      await s.api.scan(track);
      await settle();
      assert.equal(s.panel.entries.length, 1);
      assert.equal(s.panel.status, '1 tracks (saved)');
    });
  });

  test('an unfinished scan only identifies what is missing', async () => {
    const samples = [10, 40, 70].map((time) => ({ time, match: song().match }));
    const s = await setup({ stored: { [KEY]: { v: 5, complete: false, samples } } });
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
      identify: async (msg, n) => (msg.tempos ? { ...guess('B', 'Two'), weak: true } : n <= 3 ? song() : { ok: true }),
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
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(s.storage.data[KEY].v, 6);
    assert.equal(s.storage.data[KEY].complete, true);
  });

  test('a set of which Shazam knows nothing has no songs, whatever it guesses', async () => {
    // Another song for every piece, apart from one that comes up three times.
    const s = await setup({ identify: async (msg) => ([400, 700, 1000].includes(placeOf(msg)) ? guess('X', 'Wrong') : guess('Y', `${placeOf(msg)}`)) });
    let most = 0;
    s.api.ui.showEntries = (entries) => (most = Math.max(most, (s.panel.entries = entries).length));
    await s.api.scan(track);
    assert.equal(most, 0, 'not while it is scanned either');
    assert.equal(s.panel.status, '0 tracks');
    assert.equal(s.storage.data[KEY].complete, true);
  });

  test('a doubtful song is checked right before and after, then dropped', async () => {
    const at = (msg) => Number(msg.segments[0].match(/(\d+)\.mp3$/)[1]) * 10;
    const s = await setup({ identify: async (msg) => (at(msg) === 400 ? guess('X', 'Wrong') : at(msg) < 400 ? song() : song('B', 'Two', 410)) });
    await s.api.scan(track);
    assert.equal(s.sent.length, 42);
    assert.deepEqual(s.sent.slice(40).map(at).sort(), [390, 410]);
    assert.deepEqual(s.panel.entries.map((e) => e.match.artist), ['A', 'B']);
    assert.equal(s.storage.data[KEY].complete, true);
  });

  describe('songs listed in the description', () => {
    const at = (msg) => Number(msg.segments[0].match(/(\d+)\.mp3$/)[1]) * 10;
    const set = { ...track, description: '1. A - One\n2. B - Two\n3. C - Three' };
    const media = { transcodings: [{ ...track.media.transcodings[0], url: 'https://api-v2.soundcloud.com/media/song' }] };
    const uploads = [
      { ...track, media, id: 1, duration: 200e3, title: 'B - Two', user: { username: 'me' } }, // the set itself
      { ...track, media, id: 2, duration: 200e3, title: 'Something else', user: { username: 'B' } },
      { ...track, media, id: 3, duration: 200e3, title: 'B - Two (Original)', user: { username: 'label' }, permalink_url: 'https://soundcloud.com/label/two' },
    ];
    const shazam = (msg) => (at(msg) < 500 ? song('A', 'One') : at(msg) < 700 ? { ok: true } : song('C', 'Three', 700));

    test('are compared with their upload, between their neighbours', async () => {
      const inSet = (t) => t >= 500 && t < 700;
      const s = await setup({
        set, uploads,
        identify: async (msg) => {
          if (!msg.reference) return shazam(msg);
          return { ok: true, ...(inSet(at(msg)) && { match: { matchOffset: at(msg) - 500 }, rate: 1 }) };
        },
      });
      await s.api.scan(set);
      const compared = s.sent.filter((m) => m.reference);
      assert.ok(compared.length > 5);
      assert.ok(compared.every((m) => at(m) <= 790), 'not far past the start of the next listed song');
      assert.deepEqual(s.panel.entries.map((e) => [e.match.artist, e.sure]), [['A', true], ['B', true], ['C', true]]);
      assert.ok(compared.every((m) => m.reference.segments.length === 20));
      assert.equal(s.panel.entries[1].match.soundcloudURL, 'https://soundcloud.com/label/two');
      assert.equal(s.storage.data[KEY].complete, true);
    });

    test('are found when only one of the spots compared first matches', async () => {
      const s = await setup({
        set, uploads,
        identify: async (msg) => {
          if (!msg.reference) return shazam(msg);
          const heard = at(msg) === 560 || at(msg) === 570 || at(msg) === 580;
          return { ok: true, ...(heard && { match: { matchOffset: at(msg) - 500 }, rate: 1 }) };
        },
      });
      await s.api.scan(set);
      assert.deepEqual(s.panel.entries.map((e) => e.match.artist), ['A', 'B', 'C']);
    });

    test('are left out when the positions do not fit', async () => {
      const s = await setup({
        set, uploads,
        identify: async (msg) => (msg.reference ? { ok: true, match: { matchOffset: 1500 - at(msg) }, rate: 1 } : shazam(msg)),
      });
      await s.api.scan(set);
      assert.deepEqual(s.panel.entries.map((e) => e.match.artist), ['A', 'C']);
    });

    describe('of a set in which Shazam mostly guesses', () => {
      // B is named three times, always at the same place in it, among many other songs.
      const guessing = (msg) => ([520, 550, 580].includes(at(msg)) ? guess('B', 'Two') : guess('Y', `${at(msg)}`));
      const scanned = async (more) => {
        const s = await setup({
          set, ...more,
          identify: async (msg) => {
            if (!msg.reference) return guessing(msg);
            return { ok: true, ...(at(msg) >= 500 && at(msg) < 700 && { match: { matchOffset: at(msg) - 500 }, rate: 1 }) };
          },
        });
        await s.api.scan(set);
        assert.equal(s.storage.data[KEY].complete, true);
        return s;
      };

      test('are compared although Shazam named them', async () => {
        const s = await scanned({ uploads });
        assert.ok(s.sent.some((m) => m.reference));
        assert.deepEqual(s.panel.entries.map((e) => [e.match.artist, e.start]), [['B', 500]]);
        assert.equal(s.panel.entries[0].match.soundcloudURL, 'https://soundcloud.com/label/two');
      });
      test('are listed when Shazam named them and there is no upload', async () => {
        const s = await scanned({ uploads: [] });
        assert.deepEqual(s.panel.entries.map((e) => [e.match.artist, e.sure]), [['B', true]]);
        // Also from what was saved.
        const again = await setup({ set, stored: s.storage.data });
        await again.api.scan(set);
        assert.equal(again.sent.length, 0);
        assert.deepEqual(again.panel.entries.map((e) => e.match.artist), ['B']);
      });
    });

    test('that cannot be compared do not spoil the scan', async () => {
      const s = await setup({ set, uploads, identify: async (msg) => (msg.reference ? { ok: false, error: 'no' } : shazam(msg)) });
      await s.api.scan(set);
      assert.equal(s.storage.data[KEY].complete, true);
      assert.deepEqual(s.labels(), ['Copy tracklist', 'Rescan']);
    });
  });

  // B is first named at 310, 120 seconds into it; A is heard until 280.
  describe('a song first recognised far into it', () => {
    const at = (msg) => Number(msg.segments[0].match(/(\d+)\.mp3$/)[1]) * 10;
    const media = { transcodings: [{ ...track.media.transcodings[0], url: 'https://api-v2.soundcloud.com/media/song' }] };
    const uploads = [{ ...track, media, id: 3, duration: 200e3, title: 'B - Two', user: { username: 'label' } }];
    const named = (artist, title, matchOffset) => ({ ok: true, match: { artist, title, matchOffset } });
    const shazam = (msg) => (at(msg) < 310 ? named('A', 'One', at(msg)) : named('B', 'Two', at(msg) - 190));
    const startOfB = (s) => s.panel.entries.find((e) => e.match.artist === 'B').start;
    const comparing = (from, shift = 0) => async (msg) => {
      if (msg.under) return { ok: true, matches: [] };
      if (!msg.reference) return shazam(msg);
      return { ok: true, ...(at(msg) >= from && { match: { matchOffset: at(msg) - 190 + shift }, rate: 1 }) };
    };

    test('starts at its beginning when its upload is heard from there', async () => {
      const s = await setup({ uploads, identify: comparing(200) });
      await s.api.scan(track);
      assert.equal(startOfB(s), 190);
      assert.ok(!s.sent.some((m) => m.under));
      assert.ok(s.statuses.includes('validating timestamps 1/1'));
      assert.equal(s.storage.data[KEY].complete, true);
    });

    test('starts where its upload is first heard when it was started partway through', async () => {
      const s = await setup({ uploads, identify: comparing(240) });
      await s.api.scan(track);
      assert.ok(Math.abs(startOfB(s) - 240) <= 10);
    });

    test('is not judged by an upload of another version', async () => {
      const s = await setup({ uploads, identify: comparing(200, 50) });
      await s.api.scan(track);
      assert.equal(startOfB(s), 280);
      assert.ok(s.sent.some((m) => m.under));
    });

    test('is listened for with Shazam when there is no upload', async () => {
      const s = await setup({
        identify: async (msg) => {
          if (!msg.under) return shazam(msg);
          const wrong = { artist: 'B', title: 'Two', matchOffset: 5 };
          return { ok: true, matches: at(msg) < 220 ? [wrong] : [named('A', 'One', 0).match, { ...wrong, matchOffset: at(msg) - 190 }] };
        },
      });
      await s.api.scan(track);
      assert.equal(startOfB(s), 190);
      assert.ok(Math.max(...s.sent.filter((m) => m.under).map(at)) <= 240, 'stops once it is found');
    });

    test('is found although a request fails now and then', async () => {
      const failed = new Set();
      const fine = comparing(200);
      const s = await setup({
        uploads,
        identify: async (msg) => {
          if (!msg.reference || failed.has(at(msg))) return fine(msg);
          failed.add(at(msg));
          return { ok: false, error: 'The request timed out.' };
        },
      });
      await s.api.scan(track);
      assert.equal(startOfB(s), 190);
    });

    test('follows the previous song when it is not heard earlier', async () => {
      const s = await setup({ identify: async (msg) => (msg.under ? { ok: false, error: 'no' } : shazam(msg)) });
      await s.api.scan(track);
      assert.equal(startOfB(s), 280);
      assert.equal(s.storage.data[KEY].complete, true);
    });
  });

  test('gaps already checked are not checked again', async () => {
    const samples = Array.from({ length: 40 }, (_, i) => ({ time: 10 + 30 * i, match: null, tempos: i < 35 }));
    // The last five are of one song, from its beginning.
    const s = await setup({ identify: async () => song('A', 'One', 1060), stored: { [KEY]: { v: 5, complete: false, samples } } });
    await s.api.scan(track);
    assert.equal(s.sent.length, 5);
  });

  test('a rescan ignores what was saved', async () => {
    const s = await setup({ stored: { [KEY]: { v: 5, complete: true, samples: [{ time: 10, match: song('Old').match }] } } });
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
    assert.deepEqual(s.labels(), ['Continue', 'Start over', 'Copy list']);
    assert.equal(s.storage.data[KEY].complete, false);
    assert.equal(s.storage.data[KEY].samples.length, 39);
  });

  describe('without the app', () => {
    const app = async () => ({ ok: false, native: false, error: 'The app did not answer.' });
    const samples = [10, 40].map((time) => ({ time, match: { ...song().match, matchOffset: time }, bpm: 124 }));

    test('that is said before any audio is looked for', async () => {
      const s = await setup({ app });
      await s.api.scan(track);
      assert.deepEqual(s.panel.message, { text: 'The app did not answer.', isError: true });
      assert.deepEqual(s.labels(), ['Continue', 'Start over']);
      assert.equal(s.playlists(), 0);
    });

    test('a saved list is shown all the same', async () => {
      const s = await setup({ app, stored: { [KEY]: { v: 5, complete: true, samples } } });
      await s.api.scan(track);
      assert.equal(s.panel.status, '1 tracks (saved)');
      assert.equal(s.panel.entries.length, 1);
    });

    test('a rescan leaves the saved list alone', async () => {
      const s = await setup({ app, stored: { [KEY]: { v: 5, complete: true, samples } } });
      await s.api.scan(track);
      await s.api.scan(track, { force: true });
      assert.equal(s.panel.status, 'The app did not answer.');
      assert.equal(s.panel.entries.length, 1);
      assert.deepEqual(s.labels(), ['Copy tracklist', 'Rescan']);
      assert.deepEqual(s.storage.data[KEY].samples, samples);
    });

    test('starting over with no list to keep says it once, in its place', async () => {
      const s = await setup({ app });
      await s.api.scan(track);
      await s.api.scan(track, { force: true });
      assert.deepEqual(s.panel.message, { text: 'The app did not answer.', isError: true });
      assert.equal(s.panel.status, 'failed');
      assert.deepEqual(s.labels(), ['Continue', 'Start over']);
    });

    test('a scan that was interrupted keeps what it had', async () => {
      const s = await setup({ app, stored: { [KEY]: { v: 5, complete: false, samples } } });
      await s.api.scan(track);
      assert.equal(s.panel.status, '1 tracks · interrupted: The app did not answer.');
      assert.equal(s.panel.entries.length, 1);
      assert.equal(s.storage.data[KEY].samples.length, 2);
    });
  });

  test('a page from before an update of the extension says to reload it', async () => {
    const s = await setup({
      app: () => {
        throw new Error('Extension context invalidated.');
      },
    });
    await s.api.scan(track);
    assert.deepEqual(s.panel.message, { text: 'Tracklister was updated. Reload this page to go on.', isError: true });
  });

  test('so does one that is being scanned during the update', { timeout: 2000 }, async () => {
    // Chrome drops what it was asked and never answers what comes right after that. A few
    // milliseconds later it refuses everything at once.
    const drop = async () => {
      throw new Error('A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received');
    };
    const ignore = () => new Promise(() => {});
    const refuse = () => {
      throw new Error('Extension context invalidated.');
    };
    // Safari answers with nothing instead, and then never again.
    const nothing = async () => undefined;
    for (const [first, next] of [[drop, ignore], [refuse, refuse], [nothing, ignore]]) {
      let updated = false;
      const s = await setup({
        app: () => (updated ? next() : { ok: true }),
        identify: async (_msg, count) => {
          if (count < 10) return song();
          updated = true;
          s.storage.set = next;
          return count === 10 ? first() : next();
        },
      });
      await s.api.scan(track);
      assert.deepEqual([s.panel.status, s.labels()], ['1 tracks · interrupted: Tracklister was updated. Reload this page to go on.', ['Continue', 'Start over']]);
    }
  });

  test('so does one that asks for the first time at that moment', async () => {
    let asked = 0;
    const s = await setup({ app: () => (asked++ ? new Promise(() => {}) : undefined) });
    await s.api.scan(track);
    assert.deepEqual(s.panel.message, { text: 'Tracklister was updated. Reload this page to go on.', isError: true });
  });

  describe('when Safari loses the process of the app', () => {
    const lost = { ok: false, native: false, error: 'Invalid call to runtime.sendNativeMessage(). The operation couldn’t be completed. (SFErrorDomain error 3.).' };

    test('because of an update, the page says to reload it', async () => {
      let updated = false;
      const s = await setup({
        app: () => (updated ? new Promise(() => {}) : { ok: true }),
        identify: async (_msg, n) => (n < 10 ? song() : ((updated = true), lost)),
      });
      await s.api.scan(track);
      assert.equal(s.panel.status, '1 tracks · interrupted: Tracklister was updated. Reload this page to go on.');
    });

    test('and it starts again, that is only a failed sample', async () => {
      const s = await setup({ identify: async (_msg, n) => (n === 5 ? lost : song()) });
      await s.api.scan(track);
      assert.equal(s.panel.status, '1 tracks (1 samples failed)');
      assert.equal(s.storage.data[KEY].samples.length, 39);
    });

    test('and it does not start again, the page says what to do', async () => {
      const s = await setup({ app: async () => lost });
      await s.api.scan(track);
      assert.deepEqual(s.panel.message, { text: 'The browser does not get through to Tracklister. Quit it, open it again and reload this page.', isError: true });
    });
  });

  test('a page that never gets through is not told that an update was the reason', async () => {
    const s = await setup({ app: async () => undefined });
    await s.api.scan(track);
    assert.deepEqual(s.panel.message, { text: 'The browser does not get through to Tracklister. Quit it, open it again and reload this page.', isError: true });
  });

  test('an empty answer is only a failed sample while the extension is still there', async () => {
    const s = await setup({ identify: async (_msg, n) => (n === 5 ? undefined : song()) });
    await s.api.scan(track);
    assert.equal(s.panel.status, '1 tracks (1 samples failed)');
    assert.equal(s.storage.data[KEY].samples.length, 39);
  });

  test('a missing native app ends the scan with its error', async () => {
    const s = await setup({ identify: async () => Promise.reject(new Error('no native app')) });
    await s.api.scan(track);
    assert.ok(s.sent.length <= s.api.CFG.concurrency, `${s.sent.length} requests`);
    assert.deepEqual(s.panel.message, { text: 'no native app', isError: true });
    assert.deepEqual(s.labels(), ['Continue', 'Start over']);
  });

  describe('Stop', () => {
    const settle = () => new Promise((r) => setTimeout(r, 20));
    const press = (s, label) => s.panel.actions.find((a) => a.label === label).onClick();
    // A scan with `answered` samples done, of which all other requests are still open.
    async function underway(answered, { late = guess('B', 'Late') } = {}) {
      const open = [];
      let holding = true;
      const s = await setup({
        identify: (_msg, n) => (n <= answered || !holding ? song() : new Promise((resolve) => open.push(() => resolve(late)))),
      });
      const scanning = s.api.scan(track);
      await settle();
      assert.equal(open.length, s.api.CFG.concurrency);
      const release = () => {
        holding = false;
        open.splice(0).forEach((answer) => answer());
      };
      return { s, scanning, release };
    }

    test('ends the scan at the click and keeps what was found', async () => {
      const { s, scanning, release } = await underway(10);
      const closed = [];
      s.api.site.closeAudio = () => closed.push(s.panel.status);
      press(s, 'Stop');
      // Without waiting for anything.
      assert.equal(s.panel.status, '1 tracks (stopped early)');
      assert.deepEqual(s.labels(), ['Continue', 'Start over', 'Copy list']);
      assert.equal(closed.length, 1);
      await settle();
      assert.equal(s.storage.data[KEY].complete, false);
      assert.equal(s.storage.data[KEY].samples.length, 10);

      // What is answered later changes nothing, and nothing more is asked.
      const { length } = s.sent;
      release();
      await scanning;
      await settle();
      assert.equal(s.sent.length, length);
      assert.equal(s.panel.status, '1 tracks (stopped early)');
      assert.deepEqual(s.panel.entries.map((e) => e.match.artist), ['A']);
      assert.equal(s.storage.data[KEY].samples.length, 10);
    });

    test('says so when nothing was recognised yet', async () => {
      const { s, scanning, release } = await underway(0);
      const notes = [];
      s.api.ui.showEntries = (entries, _onSeek, note) => notes.push([entries.length, note]);
      press(s, 'Stop');
      release();
      await scanning;
      assert.equal(s.panel.status, '0 tracks (stopped early)');
      assert.deepEqual(notes, [[0, 'Stopped before anything was recognised.']]);
      // There is nothing to copy.
      assert.deepEqual(s.labels(), ['Continue', 'Start over']);
    });

    test('does not ask again with fresh addresses', async () => {
      const { s, scanning, release } = await underway(10, { late: { ok: false, status: 403, error: 'expired' } });
      press(s, 'Stop');
      const { length } = s.sent;
      release();
      await scanning;
      assert.equal(s.sent.length, length);
      assert.equal(s.playlists(), 1);
    });

    test('can be followed by a scan from the beginning', async () => {
      const { s, scanning, release } = await underway(10);
      press(s, 'Stop');
      const before = s.sent.length;
      press(s, 'Start over');
      await settle();
      assert.deepEqual(s.labels(), ['Stop']);
      release();
      await scanning;
      await settle();
      assert.equal(s.sent.length - before, 40);
      assert.equal(s.storage.data[KEY].complete, true);
      assert.equal(s.storage.data[KEY].samples.length, 40);
    });

    test('can be pressed again after Continue', async () => {
      const { s, scanning, release } = await underway(10);
      press(s, 'Stop');
      press(s, 'Continue');
      await settle();
      press(s, 'Stop');
      assert.equal(s.panel.status, '1 tracks (stopped early)');
      release();
      await scanning;
      await settle();
      assert.equal(s.panel.status, '1 tracks (stopped early)');
      assert.equal(s.storage.data[KEY].samples.length, 10);
      press(s, 'Continue');
      await settle();
      assert.equal(s.storage.data[KEY].complete, true);
    });

    test('leaves the scan that Continue starts alone', async () => {
      const { s, scanning, release } = await underway(10);
      press(s, 'Stop');
      const before = s.sent.length;
      press(s, 'Continue');
      await settle();
      assert.deepEqual(s.labels(), ['Stop']);
      release();
      await scanning;
      await settle();
      assert.equal(s.sent.length - before, 30, 'what was dropped is asked again');
      assert.equal(s.storage.data[KEY].complete, true);
      assert.equal(s.storage.data[KEY].samples.length, 40);
      assert.deepEqual(s.labels(), ['Copy tracklist', 'Rescan']);
    });
  });

  test('a page without a client id shows an error', async () => {
    const s = await setup();
    s.api.setClientId(null);
    await s.api.scan(track);
    assert.match(s.panel.message.text, /client id/);
    assert.deepEqual(s.labels(), ['Try again']);
  });
});

test('late answers cannot overwrite a newer scan of the same track', async () => {
  const { promise, resolve } = Promise.withResolvers();
  let delayed = true;
  const s = await setup({ identify: () => delayed ? promise : song('New') });
  const first = s.api.scan(track);
  await new Promise((done) => setImmediate(done));
  assert.ok(s.sent.length);
  delayed = false;
  await s.api.scan(track, { force: true });
  resolve(song('Old'));
  await first;
  const saved = s.storage.data[KEY];
  assert.equal(saved.complete, true);
  assert.equal(saved.samples.length, 40);
  assert.ok(saved.samples.every((s) => s.match.artist === 'New'));
});

test('empty samples update progress without redrawing the list', async () => {
  const s = await setup({ identify: async () => ({ ok: true }) });
  let draws = 0;
  s.api.ui.showEntries = () => draws++;
  await s.api.scan(track);
  assert.equal(s.sent.length, 80);
  assert.ok(draws < 6);
  assert.equal(s.panel.status, '0 tracks');
});
