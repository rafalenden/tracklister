import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fixtures, loadContent } from './load.mjs';

const api = await loadContent();
const toSamples = (list) => list.map(({ time, weak, ...match }) => ({ time, match, weak }));

// The same cases run against FileScanner in tests/swift.
describe('rules shared with the app', () => {
  for (const { seconds, text } of fixtures.timestamps) {
    test(`${seconds}s is shown as ${text}`, () => assert.equal(api.fmtTime(seconds), text));
  }
  for (const { name, samples, expected } of fixtures.tracklists) {
    test(name, () => {
      const got = api.buildTracklist(toSamples(samples)).map(({ match, start, first, last, hits }) => ({
        artist: match.artist, title: match.title, start, first, last, hits,
      }));
      assert.deepEqual(got, expected);
    });
  }
  test('copied text', () => {
    assert.equal(api.toText(api.buildTracklist(toSamples(fixtures.text.samples))), fixtures.text.expected);
  });
});

test('samples without a match are ignored', () => {
  assert.deepEqual(api.buildTracklist([{ time: 10, match: null }]), []);
});

test('a missing match offset starts the song at the sample', () => {
  assert.equal(api.buildTracklist([{ time: 40, match: { artist: 'A', title: 'One' } }])[0].start, 40);
});

test('building a tracklist leaves the samples in their order', () => {
  const samples = [{ time: 70, match: null }, { time: 10, match: null }];
  api.buildTracklist(samples);
  assert.deepEqual(samples.map((s) => s.time), [70, 10]);
});

test('uncertain songs are copied unless the setting leaves them out', async () => {
  const { prefs, toText } = await loadContent();
  const entries = [
    { start: 10, hits: 2, match: { artist: 'A', title: 'One' } },
    { start: 70, hits: 1, match: { artist: 'B', title: 'Two' } },
  ];
  assert.equal(toText(entries), '0:10 A - One\n1:10 B - Two');
  prefs.skipUncertain = true;
  assert.equal(toText(entries), '0:10 A - One');
});
