import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { CHROME_KEY, FIREFOX_ID, filesOf, manifestFor } from '../../scripts/extensions.mjs';
import { readWebext } from './load.mjs';

const safari = JSON.parse(readWebext('manifest.json'));
const chrome = manifestFor('chrome', safari);
const firefox = manifestFor('firefox', safari);
const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const browsers = read('Tracklister/Tracklister/Browsers.swift');

describe('the packages for Chrome and Firefox', () => {
  test('run the same scripts on the same pages as in Safari', () => {
    for (const manifest of [chrome, firefox]) {
      assert.deepEqual(manifest.content_scripts, safari.content_scripts);
      assert.deepEqual(manifest.host_permissions, safari.host_permissions);
      assert.equal(manifest.version, safari.version);
    }
  });

  test('have every file they need', () => {
    for (const manifest of [chrome, firefox]) {
      const files = filesOf(manifest);
      for (const file of files) assert.ok(existsSync(new URL(`webext/${file}`, root)), file);
      assert.ok(files.includes('background.js') && files.includes('content.js') && files.includes('setup.html'));
    }
  });

  test('start the background script in the way each browser knows', () => {
    assert.deepEqual(chrome.background, { service_worker: 'background.js' });
    assert.deepEqual(firefox.background, { scripts: ['background.js'] });
  });

  test('keep to the limits of the stores', () => {
    for (const manifest of [chrome, firefox]) assert.ok(manifest.description.length <= 132, `${manifest.description.length} characters`);
    assert.equal('key' in manifestFor('chrome', safari, { store: true }), false);
    // Firefox counts what the app is given as data that leaves the browser.
    assert.deepEqual(firefox.browser_specific_settings.gecko.data_collection_permissions, { required: ['websiteContent'] });
  });
});

describe('the app', () => {
  const constant = (name) => browsers.match(new RegExp(`static let ${name} = "([^"]+)"`))[1];

  test('lets in the extensions that are packaged', () => {
    // The id is the start of the key's hash, with letters from a to p for its digits.
    const hash = createHash('sha256').update(Buffer.from(CHROME_KEY, 'base64')).digest('hex').slice(0, 32);
    assert.equal(constant('chromeExtension'), hash.replace(/./g, (digit) => 'abcdefghijklmnop'[parseInt(digit, 16)]));
    assert.equal(constant('firefoxExtension'), FIREFOX_ID);
  });

  test('has the name that the extension calls it by', () => {
    const name = read('Tracklister/Tracklister/NativeHost.swift').match(/static let name = "([^"]+)"/)[1];
    assert.ok(readWebext('background.js').includes(`'${name}'`));
  });

  test('may write its own file for every browser that it knows, and nothing else there', () => {
    const allowed = [...read('Tracklister/Tracklister/Tracklister Browsers.entitlements').matchAll(/<string>\/Library\/Application Support\/(.+)<\/string>/g)].map((m) => m[1]);
    const folders = new Set([...browsers.matchAll(/folder: "([^"]+)"/g)].map((m) => m[1]));
    assert.ok(folders.size >= 5);
    // The folder itself, to make it. With a slash at the end it would be all that is in it.
    const wanted = [...folders].flatMap((folder) => [`${folder}/NativeMessagingHosts`, `${folder}/NativeMessagingHosts/com.enden.tracklister.json`]);
    // These may not be there yet: Firefox only makes its folder for files like this one, and
    // Brave and Opera look in Chrome's, even on a Mac without Chrome.
    assert.deepEqual(allowed.sort(), ['Google', 'Google/Chrome', 'Mozilla', ...wanted].sort());
  });

  test('has nothing of this in the build for the Mac App Store', () => {
    assert.ok(!read('Tracklister/Tracklister/Tracklister.entitlements').includes('temporary-exception'));
  });
});

test('Swift and the extension share tempo settings', async () => {
  const { swift } = await import('../../scripts/tempo.mjs');
  assert.equal(read('Tracklister/Shared/TempoRules.swift'), swift, 'Run npm run tempo to update TempoRules.swift');
});
