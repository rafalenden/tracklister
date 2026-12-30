import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generateNotes } from '@semantic-release/release-notes-generator';
import config from '../../release.config.mjs';
import { PLACES, setVersion } from '../../scripts/version.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('the app and the extension have the same version', () => {
  const versions = PLACES.flatMap(({ file, line }) => [...read(file).matchAll(line)].map((m) => m[2]));
  assert.equal(versions.length, 3);
  assert.equal(new Set(versions).size, 1, versions.join());
});

test('a new version changes nothing but the version', () => {
  for (const place of PLACES) {
    const before = read(place.file);
    const old = [...before.matchAll(place.line)][0][2];
    const after = setVersion(before, '12.34.56', place);
    assert.equal(after.split('12.34.56').length - 1, place.times);
    assert.equal(after.replaceAll('12.34.56', old), before);
  }
  assert.throws(() => setVersion('{}', '1.2.3', PLACES[0]), /Expected 1/);
});

test('the release notes leave out what was reverted', async () => {
  const [, options] = config.plugins.find(([name]) => name === '@semantic-release/release-notes-generator');
  const commit = (letter, message) => ({ hash: letter.repeat(40), message, committerDate: '2026-12-30T12:00:00Z' });
  const notes = await generateNotes(options, {
    commits: [
      commit('c', `revert: show a wave\n\nThis reverts commit ${'a'.repeat(40)}.`),
      commit('b', 'fix: keep the list open'),
      commit('a', 'feat: show a wave'),
    ],
    lastRelease: { gitTag: 'v1.0.0' },
    nextRelease: { gitTag: 'v1.1.0', version: '1.1.0' },
    options: { repositoryUrl: 'https://github.com/rafalenden/tracklister.git' },
    cwd: new URL('../../', import.meta.url).pathname,
  });
  assert.match(notes, /keep the list open/);
  assert.doesNotMatch(notes, /show a wave/);
});
