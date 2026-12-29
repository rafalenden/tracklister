import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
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
