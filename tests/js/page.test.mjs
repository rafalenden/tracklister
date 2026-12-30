import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { signedForFirefox } from '../../scripts/embed.mjs';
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

  test('has one download, and all files of older versions', () => {
    const page = pageOf([release('1.2.0', { assets: files('1.2.0', ['Tracklister-V.zip', 'Tracklister-for-Firefox-V.xpi']) }), release('1.1.0')]);
    const links = [...page.matchAll(/href="(files\/[^"]+)"/g)].map(([, path]) => path);
    assert.deepEqual(links, ['files/1.2.0/Tracklister-1.2.0.zip', ...['.zip', '-F.xpi', '-C.zip'].map((end) => `files/1.1.0/Tracklister${end.replace(/-(.)\./, (_, x) => ({ F: '-for-Firefox-1.1.0.', C: '-for-Chrome-1.1.0.' })[x]).replace(/^\.zip/, '-1.1.0.zip')}`)]);
    assert.match(page, /Version 1\.2\.0, 30 December 2026/);
    assert.match(page, /1\.2 MB/);
    assert.match(page, /Show &lt;b&gt; &amp; more/);
    assert.doesNotMatch(page, /github|undefined/i);
    assert.doesNotMatch(pageOf([release('1.2.0')]), /Older versions/);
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
    // The app looks for what embed.mjs puts into it.
    const [, folder, file] = read('Tracklister/Tracklister/Browsers.swift').match(/inside\("([^"]+)", isFolder: true[^]*inside\("([^"]+)", isFolder: false/);
    const embed = read('scripts/embed.mjs');
    for (const path of [folder, file]) assert.ok(embed.includes(path.split('/').map((part) => `'${part}'`).join(', ')), path);
  });

  test('gives the app the file for Firefox only if it is the right one', async () => {
    const answer = (hash) => async (url) => url.endsWith('updates.json')
      ? Response.json({ addons: { [FIREFOX_ID]: { updates: [{ update_link: `${PAGE}x.xpi`, update_hash: hash }] } } })
      : new Response(url === `${PAGE}x.xpi` ? 'signed' : null);
    const { createHash } = await import('node:crypto');
    assert.equal(String(await signedForFirefox(answer(`sha256:${createHash('sha256').update('signed').digest('hex')}`))), 'signed');
    await assert.rejects(signedForFirefox(answer('sha256:other')), /is not the file/);
    await assert.rejects(signedForFirefox(async () => new Response('', { status: 404 })), /HTTP 404/);
  });
});
