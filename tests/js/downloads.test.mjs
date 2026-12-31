import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import config from '../../release.config.mjs';
import { signedForFirefox } from '../../scripts/embed.mjs';
import { DOWNLOADS, FIREFOX_ID, SIGNED } from '../../scripts/extensions.mjs';
import { appcastOf, notesOf, signer, updateKey, updatesOf } from '../../scripts/downloads.mjs';

const link = (hash) => `([${hash}](https://github.com/rafalenden/tracklister/commit/${hash}0000000000))`;
const body = `## [1.2.0](https://github.com/rafalenden/tracklister/compare/v1.1.0...v1.2.0) (2026-12-30)

### Features

* show <b> & more ${link('abc1234')}
* **soundcloud:** show the cover ${link('abc5678')}

### Bug Fixes

* **panel:** keep [the list](https://github.com/rafalenden/tracklister/issues/1) open ${link('def5678')}
`;
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const hashOf = (data) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

describe('the files for updates', () => {
  test('has the notes without links to the code', () => {
    assert.deepEqual(notesOf(body), [{ title: 'New', items: ['Show <b> & more', 'SoundCloud: show the cover'] }, { title: 'Fixed', items: ['Panel: keep the list open'] }]);
    assert.deepEqual(notesOf(null), []);
  });

  test('tells the app of the newest version, signed so that it accepts it', () => {
    const key = signer(Buffer.alloc(32, 7).toString('base64'));
    const zip = Buffer.from('the app');
    const appcast = appcastOf({ version: '1.2.0', notes: body }, { length: zip.length, signature: key.sign(zip) });
    assert.match(appcast, /<sparkle:version>1002000<.*\n.*<sparkle:shortVersionString>1\.2\.0</);
    assert.match(appcast, /url="https:\/\/github\.com\/rafalenden\/tracklister\/releases\/download\/v1\.2\.0\/Tracklister\.zip" length="7"/);
    assert.match(appcast, /Show &amp;lt;b&amp;gt; &amp;amp; more/);
    assert.doesNotMatch(appcast, /1\.1\.0|commit/);
    const signature = Buffer.from(appcast.match(/edSignature="([^"]+)"/)[1], 'base64');
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(key.publicKey, 'base64')]);
    assert.ok(verify(null, zip, createPublicKey({ key: spki, format: 'der', type: 'spki' }), signature));
    assert.throws(() => signer('c2hvcnQ='), /not a key/);
  });

  test('are not made with a key that the app does not know', () => {
    assert.throws(() => updateKey(''), /not set/);
    assert.throws(() => updateKey(Buffer.alloc(32, 7).toString('base64')), /does not belong/);
  });

  test('tells Firefox of the newest version that Mozilla has signed', () => {
    const before = JSON.parse(updatesOf({}, '1.1.0', [[FIREFOX_ID, 'old']]));
    const at = (version, name, data) => ({ updates: [{ version, update_link: `https://github.com/rafalenden/tracklister/releases/download/v${version}/${name}`, update_hash: hashOf(data) }] });
    assert.deepEqual(before.addons, { [FIREFOX_ID]: at('1.1.0', 'Tracklister-for-Firefox.xpi', 'old') });
    assert.deepEqual(JSON.parse(updatesOf(before, '1.2.0', [[FIREFOX_ID, 'new']])).addons, { [FIREFOX_ID]: at('1.2.0', 'Tracklister-for-Firefox.xpi', 'new') });
    // The new one is still with Mozilla, so the older one stays.
    assert.deepEqual(JSON.parse(updatesOf(before, '1.2.0', [])), before);
  });

  test('are where the app and the extension look', () => {
    const plist = read('Tracklister/Tracklister/Info.plist');
    const [, feed] = plist.match(/<key>SUFeedURL<\/key>\s*<string>([^<]*)</);
    const [, key] = plist.match(/<key>SUPublicEDKey<\/key>\s*<string>([^<]*)</);
    assert.equal(feed, `${DOWNLOADS}appcast.xml`);
    assert.ok(read('Tracklister/Shared/UpdateNotice.swift').includes(`"${feed}"`));
    assert.equal(Buffer.from(key, 'base64').length, 32);
    assert.ok(read('webext/setup.html').includes('href="https://enden.com/download/tracklister"'));
    // The app looks for what embed.mjs puts into it.
    const [, folder, file] = read('Tracklister/Tracklister/Browsers.swift').match(/inside\("([^"]+)", isFolder: true[^]*inside\("([^"]+)", isFolder: false/);
    const embed = read('scripts/embed.mjs');
    for (const path of [folder, file]) assert.ok(embed.includes(path.split('/').map((part) => `'${part}'`).join(', ')), path);
  });

  test('are in every release, under the names that are looked for', () => {
    const [, { assets }] = config.plugins.filter(Array.isArray).find(([name]) => name === '@semantic-release/github');
    const names = [...assets.map(({ path }) => path.replace('build/release/', '')), ...Object.values(SIGNED)];
    for (const name of ['Tracklister.zip', 'appcast.xml', 'updates.json']) assert.ok(names.includes(name), name);
    assert.ok(read('scripts/package.sh').includes('file=$out/Tracklister.zip'));
    // Every link to the newest release leads to one of them.
    for (const path of ['README.md', 'RELEASING.md', 'webext/setup.html', 'webext/PUBLISHING.md']) {
      const text = read(path);
      assert.doesNotMatch(text, /github\.io\/tracklister/, path);
      for (const [, name] of text.matchAll(/releases\/latest\/download\/([\w.-]+)/g)) assert.ok(names.includes(name), `${path}: ${name}`);
    }
  });

  test('gives the app the file for Firefox only if it is the right one', async () => {
    const answer = (hash) => async (url) => url.endsWith('updates.json')
      ? Response.json({ addons: { [FIREFOX_ID]: { updates: [{ update_link: `${DOWNLOADS}x.xpi`, update_hash: hash }] } } })
      : new Response(url === `${DOWNLOADS}x.xpi` ? 'signed' : null);
    assert.equal(String(await signedForFirefox(answer(hashOf('signed')))), 'signed');
    await assert.rejects(signedForFirefox(answer('sha256:other')), /is not the file/);
    await assert.rejects(signedForFirefox(async () => new Response('', { status: 404 })), /HTTP 404/);
  });
});
