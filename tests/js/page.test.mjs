import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { FIREFOX_ID, PAGE } from '../../scripts/extensions.mjs';
import { appcastOf, notesOf, pageOf, signer, updatesOf } from '../../scripts/page.mjs';

const link = (hash) => `([${hash}](https://github.com/rafalenden/tracklister/commit/${hash}0000000000))`;
const body = `## [1.2.0](https://github.com/rafalenden/tracklister/compare/v1.1.0...v1.2.0) (2026-12-30)

### Features

* show <b> & more ${link('abc1234')}

### Bug Fixes

* **panel:** keep [the list](https://github.com/rafalenden/tracklister/issues/1) open ${link('def5678')}
`;
const files = (version, names = ['Tracklister-V.zip', 'Tracklister-for-Chrome-V.zip', 'Tracklister-for-Firefox-V.xpi']) => names.map((name) => ({ name: name.replace('V', version), size: 1151460 }));
const release = (version, more) => ({ tag_name: `v${version}`, published_at: '2026-12-30T17:48:02Z', body, assets: files(version), ...more });

describe('the page with the downloads', () => {
  test('has the notes without links to the code', () => {
    assert.deepEqual(notesOf(body), [{ title: 'New', items: ['Show <b> & more'] }, { title: 'Fixed', items: ['Panel: keep the list open'] }]);
    assert.deepEqual(notesOf(null), []);
  });

  test('offers the newest version, and older ones below it', () => {
    const page = pageOf([release('1.2.0'), release('1.1.0')]);
    const links = [...page.matchAll(/href="(files\/[^"]+)"/g)].map(([, path]) => path);
    assert.deepEqual(links, ['1.2.0', '1.1.0'].flatMap((v) => [`files/${v}/Tracklister-${v}.zip`, `files/${v}/Tracklister-for-Firefox-${v}.xpi`, `files/${v}/Tracklister-for-Chrome-${v}.zip`]));
    assert.match(page, /Version 1\.2\.0, 30 December 2026/);
    assert.match(page, /1\.2 MB/);
    assert.match(page, /Show &lt;b&gt; &amp; more/);
    assert.doesNotMatch(page, /github/i);
  });

  test('says so when Mozilla has not signed the file yet', () => {
    const page = pageOf([release('1.2.0', { assets: files('1.2.0', ['Tracklister-V.zip', 'Tracklister-for-Chrome-V.zip']) })]);
    assert.equal(page.match(/Not there yet/g).length, 1);
    assert.doesNotMatch(page, /\.xpi|Older versions|undefined/);
  });

  test('tells the app of the newest version, signed so that it accepts it', () => {
    const key = signer(Buffer.alloc(32, 7).toString('base64'));
    const zip = Buffer.from('the app');
    const appcast = appcastOf([release('1.2.0'), release('1.1.0')], () => key.sign(zip));
    assert.match(appcast, /<sparkle:version>1002000<.*\n.*<sparkle:shortVersionString>1\.2\.0</);
    assert.match(appcast, /url="https:\/\/rafalenden\.github\.io\/tracklister\/files\/1\.2\.0\/Tracklister-1\.2\.0\.zip" length="1151460"/);
    assert.doesNotMatch(appcast, /1\.1\.0|commit/);
    const signature = Buffer.from(appcast.match(/edSignature="([^"]+)"/)[1], 'base64');
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(key.publicKey, 'base64')]);
    assert.ok(verify(null, zip, createPublicKey({ key: spki, format: 'der', type: 'spki' }), signature));
    assert.throws(() => signer('c2hvcnQ='), /not a key/);
  });

  test('tells Firefox of the newest version that Mozilla has signed', () => {
    const waiting = release('1.2.0', { assets: files('1.2.0', ['Tracklister-V.zip']) });
    const { updates } = JSON.parse(updatesOf([waiting, release('1.1.0')], () => 'abc')).addons[FIREFOX_ID];
    assert.deepEqual(updates, [{ version: '1.1.0', update_link: 'https://rafalenden.github.io/tracklister/files/1.1.0/Tracklister-for-Firefox-1.1.0.xpi', update_hash: 'sha256:abc' }]);
    assert.deepEqual(JSON.parse(updatesOf([waiting], () => 'abc')).addons[FIREFOX_ID].updates, []);
  });

  test('is where the app and the extension look', () => {
    const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
    const plist = read('Tracklister/Tracklister/Info.plist');
    const [, feed] = plist.match(/<key>SUFeedURL<\/key>\s*<string>([^<]*)</);
    const [, key] = plist.match(/<key>SUPublicEDKey<\/key>\s*<string>([^<]*)</);
    assert.equal(feed, `${PAGE}appcast.xml`);
    assert.equal(Buffer.from(key, 'base64').length, 32);
    assert.ok(read('webext/setup.html').includes(`href="${PAGE}"`));
  });
});
