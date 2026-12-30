// Puts into the app what the browsers other than Safari need, so that it is all in one download:
//
//   Browser Extension/Tracklister for Chrome       the folder that Chrome and those based on it load
//   Browser Extension/Tracklister for Firefox.xpi  the newest file that Mozilla has signed
//
// The one for Firefox is mostly from the release before, as Mozilla signs after a release. It
// then updates itself. The app has to be signed after this: node scripts/embed.mjs <app>
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIREFOX_ID, DOWNLOADS } from './extensions.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function signedForFirefox(get = fetch) {
  const load = async (url) => {
    const response = await get(url);
    if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
    return response;
  };
  const { update_link: link, update_hash: hash } = (await (await load(`${DOWNLOADS}updates.json`)).json()).addons[FIREFOX_ID].updates[0];
  const file = Buffer.from(await (await load(link)).arrayBuffer());
  if (hash !== `sha256:${createHash('sha256').update(file).digest('hex')}`) throw new Error(`${link} is not the file that updates.json tells of.`);
  return file;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const resources = join(process.argv[2], 'Contents', 'Resources');
  execFileSync(process.execPath, [join(root, 'scripts', 'extensions.mjs')], { stdio: ['ignore', 'ignore', 'inherit'] });
  // In a folder of their own, so that the Finder shows nothing else of the app. Chrome remembers
  // this path: if it changes, everybody has to give the browser the folder again.
  const folder = join(resources, 'Browser Extension', 'Tracklister for Chrome');
  rmSync(dirname(folder), { recursive: true, force: true });
  mkdirSync(dirname(folder), { recursive: true });
  cpSync(join(root, 'build', 'extensions', 'chrome'), folder, { recursive: true });
  writeFileSync(join(resources, 'Browser Extension', 'Tracklister for Firefox.xpi'), await signedForFirefox());
}
