// Makes the extension for Chrome and Firefox out of the one for Safari in webext/, into
// build/extensions: a folder for each, to load while working on it, and a zip of each to
// upload to the store. Run with `npm run extensions`.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'webext');
const target = join(root, 'build', 'extensions');

export const FIREFOX_ID = 'tracklister@enden.com';
export const RELEASES = 'https://github.com/rafalenden/tracklister/releases/';
// The files of the newest release. Copies that are installed look there for new versions, see
// downloads.mjs, so it has to stay at this address, and the files have to keep their names.
export const DOWNLOADS = `${RELEASES}latest/download/`;
// What Mozilla has signed.
export const SIGNED = { [FIREFOX_ID]: 'Tracklister-for-Firefox.xpi' };
// Gives the folder for Chrome the id that Browsers.swift lets in. The Chrome Web Store
// chooses an id and a key of its own for the first upload. From then on its public key
// belongs here (Package > View public key) and its id in Browsers.swift.
export const CHROME_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApP1CQj3sLcj9wibSUOKp5hYxeevlUQw8IUTyB2JrdA3NO2Gn0M/KLEmxHSG7KXLtGiJIOOQ6sVHv4CoYdk7rtbHda4TN8yomhBG3ZJY1yU+H8kepHCPQ7e9GA6tRtk+t6WqJ7XRSGso/OfLPw/5FGwjvnrgcvsIvCiw71e09ZziXMNtrdg+7tc6Yi7ZJmGm8FqBZtzYvPeHPxQKTdZ38bXr/foRe4msG4FrMNcu0nHaRgPWDZ2EvKQTAHxH3PxZlo6oTgFGvUU4iJPRzXfQetbQDT7oJ0AREihFjpadygSPlsWwMGgy66+8bABS5yFEAvTUQg6Pcodzs9asHIoj6nwIDAQAB';

// What the manifest does not name.
const PAGES = ['setup.html', 'setup.js'];

export function manifestFor(browser, safari, { store = false } = {}) {
  const { background, ...rest } = safari;
  const manifest = {
    ...rest,
    description: `${safari.description} Needs the Tracklister app for Mac.`,
    action: { default_title: 'Set up Tracklister' },
  };
  if (browser === 'firefox') {
    return {
      ...manifest,
      background: { scripts: background.scripts },
      browser_specific_settings: {
        gecko: {
          id: FIREFOX_ID,
          update_url: `${DOWNLOADS}updates.json`,
          strict_min_version: '140.0', // the first to ask about the data below when installing
          // The app is given the audio of the page, and Shazam a fingerprint of it. Apple's
          // iTunes search is asked for covers that Shazam does not have.
          data_collection_permissions: { required: ['websiteContent'] },
        },
      },
    };
  }
  return {
    ...manifest,
    background: { service_worker: background.scripts[0] },
    // A saved tracklist can take over 100 KB, and Chrome only allows 10 MB otherwise.
    permissions: [...safari.permissions, 'unlimitedStorage'],
    minimum_chrome_version: '111', // for "world" in content_scripts
    // Not in what is uploaded: the store adds its own.
    ...(!store && { key: CHROME_KEY }),
  };
}

export function filesOf(manifest) {
  const scripts = [...(manifest.background.scripts ?? []), manifest.background.service_worker, ...manifest.content_scripts.flatMap((c) => c.js)];
  return [...new Set([...scripts.filter(Boolean), ...Object.values(manifest.icons), ...PAGES])];
}

function write(folder, manifest) {
  rmSync(folder, { recursive: true, force: true });
  for (const file of filesOf(manifest)) cpSync(join(source, file), join(folder, file));
  writeFileSync(join(folder, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

function build() {
  const safari = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
  mkdirSync(target, { recursive: true });
  for (const browser of ['chrome', 'firefox']) {
    const folder = join(target, browser);
    write(folder, manifestFor(browser, safari));
    const upload = join(target, `${browser}-upload`);
    write(upload, manifestFor(browser, safari, { store: true }));
    const zip = join(target, `tracklister-${browser}-${safari.version}.zip`);
    rmSync(zip, { force: true });
    execFileSync('/usr/bin/zip', ['-q', '-X', '-r', zip, '.'], { cwd: upload });
    rmSync(upload, { recursive: true });
    console.log(`${browser}: load ${folder}\n  upload ${zip}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) build();
