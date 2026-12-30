// Collects the files of all releases for GitHub Pages, into build/downloads. The repository is
// private, so nobody else can download from its releases. There is no page to look at:
//
//   Tracklister.zip   the newest app, where enden.com/download/tracklister leads to
//   files/<version>/  the files of each release
//   appcast.xml       what the app looks at once a day. It only accepts what is signed with
//                     SPARKLE_PRIVATE_KEY
//   updates.json      the same for Firefox
//
// The workflow "Downloads" puts them online. To look at them first: `npm run downloads`.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOWNLOADS, FIREFOX_ID } from './extensions.mjs';
import { buildOf } from './version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'build', 'downloads');
const repo = process.env.GITHUB_REPOSITORY ?? 'rafalenden/tracklister';

// The files of a release. Older ones also had a separate one for Chrome.
const MAC = { is: /^Tracklister-\d.*\.zip$/, name: 'Mac' };
const FIREFOX = { is: /^Tracklister-for-Firefox-.*\.xpi$/, name: 'Firefox' };
const CHROME = { is: /^Tracklister-for-Chrome-.*\.zip$/, name: 'Chrome' };
const KINDS = [MAC, FIREFOX, CHROME];
const NEWEST = 'Tracklister.zip';

const SECTIONS = { Features: 'New', 'Bug Fixes': 'Fixed', 'Performance Improvements': 'Faster' };
// The scopes of commits that are names, as `fix(soundcloud): ...` begins with it.
const NAMES = { soundcloud: 'SoundCloud', youtube: 'YouTube', mixcloud: 'Mixcloud', safari: 'Safari', chrome: 'Chrome', firefox: 'Firefox' };

const escape = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const versionOf = (release) => release.tag_name.replace(/^v/, '');
const fileOf = (release, { is }) => release.assets.find(({ name }) => is.test(name));
const pathOf = (release, file) => `files/${versionOf(release)}/${file.name}`;

// The notes of semantic-release as [{ title, items }], without the links to the commits.
export function notesOf(body) {
  const sections = [];
  for (const line of (body ?? '').split(/\r?\n/)) {
    const [, title] = line.match(/^### +(.+)/) ?? [];
    const [, item] = line.match(/^[*-] +(.+)/) ?? [];
    if (title) sections.push({ title: SECTIONS[title] ?? title, items: [] });
    if (!item || !sections.length) continue;
    const text = item.replace(/,? \(\[[0-9a-f]{7,40}\]\([^)]*\)\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/^\*\*(\w+):\*\*/, (_, scope) => `${NAMES[scope] ?? scope}:`).replace(/\*\*/g, '');
    sections.at(-1).items.push(text[0].toUpperCase() + text.slice(1));
  }
  return sections.filter(({ items }) => items.length);
}

const notes = (release) => notesOf(release.body).map(({ title, items }) => `<h3>${escape(title)}</h3>
      <ul>${items.map((item) => `<li>${escape(item)}</li>`).join('')}</ul>`).join('\n      ');

// Sparkle's private key is 32 bytes in base64. Its public half is in the app's Info.plist.
export function signer(secret) {
  const seed = Buffer.from(secret.trim(), 'base64');
  if (seed.length !== 32) throw new Error('SPARKLE_PRIVATE_KEY is not a key as Sparkle’s generate_keys exports it.');
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  return { publicKey, sign: (data) => sign(null, data, key).toString('base64') };
}

// What the app reads, see https://sparkle-project.org/documentation/publishing
export function appcastOf([latest], signatureOf) {
  const file = fileOf(latest, MAC);
  const version = versionOf(latest);
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Tracklister</title>
    <item>
      <title>${escape(version)}</title>
      <pubDate>${new Date(latest.published_at).toUTCString()}</pubDate>
      <sparkle:version>${buildOf(version)}</sparkle:version>
      <sparkle:shortVersionString>${escape(version)}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>14.0</sparkle:minimumSystemVersion>
      <description>${escape(notes(latest))}</description>
      <enclosure url="${escape(DOWNLOADS + pathOf(latest, file))}" length="${file.size}" type="application/octet-stream" sparkle:edSignature="${signatureOf(latest, file)}"/>
    </item>
  </channel>
</rss>
`;
}

// What Firefox reads: the newest version that Mozilla has signed.
export function updatesOf(releases, hashOf) {
  const signed = releases.find((release) => fileOf(release, FIREFOX));
  const updates = signed ? [signed].map((release) => {
    const file = fileOf(release, FIREFOX);
    return { version: versionOf(release), update_link: DOWNLOADS + pathOf(release, file), update_hash: `sha256:${hashOf(release, file)}` };
  }) : [];
  return JSON.stringify({ addons: { [FIREFOX_ID]: { updates } } }, null, 2);
}

function build() {
  const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1e8 });
  const releases = JSON.parse(gh('api', `repos/${repo}/releases?per_page=100`))
    .filter(({ draft, prerelease }) => !draft && !prerelease)
    .map((release) => ({ ...release, assets: release.assets.filter(({ name }) => KINDS.some(({ is }) => is.test(name))) }))
    .filter(({ assets }) => assets.length)
    .sort((a, b) => b.published_at.localeCompare(a.published_at));
  if (!releases.length) throw new Error('There is no release with files yet.');
  rmSync(target, { recursive: true, force: true });
  for (const release of releases) {
    const folder = join(target, 'files', versionOf(release));
    mkdirSync(folder, { recursive: true });
    gh('release', 'download', release.tag_name, '--repo', repo, '--dir', folder, ...release.assets.flatMap(({ name }) => ['--pattern', name]));
  }
  const read = (release, file) => readFileSync(join(target, pathOf(release, file)));
  writeFileSync(join(target, NEWEST), read(releases[0], fileOf(releases[0], MAC)));
  writeFileSync(join(target, 'updates.json'), updatesOf(releases, (...file) => createHash('sha256').update(read(...file)).digest('hex')));
  if (process.env.SPARKLE_PRIVATE_KEY) {
    const { publicKey, sign: signed } = signer(process.env.SPARKLE_PRIVATE_KEY);
    const plist = readFileSync(join(root, 'Tracklister', 'Tracklister', 'Info.plist'), 'utf8');
    if (!plist.includes(`<string>${publicKey}</string>`)) throw new Error('SPARKLE_PRIVATE_KEY does not belong to SUPublicEDKey in Info.plist: the app would refuse every update.');
    writeFileSync(join(target, 'appcast.xml'), appcastOf(releases, (...file) => signed(read(...file))));
  } else {
    console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : ''}Without SPARKLE_PRIVATE_KEY the app does not find updates, see RELEASING.md.`);
  }
  console.log(`${target}: ${releases.map(versionOf).join(', ')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) build();
