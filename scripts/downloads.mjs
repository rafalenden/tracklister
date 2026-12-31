// Makes what installed copies look at for a new version. Both are files of the release, as
// GitHub gives out those of the newest release at one address (DOWNLOADS in extensions.mjs):
//
//   appcast.xml   for the app. It only accepts what is signed with SPARKLE_PRIVATE_KEY
//   updates.json  for Firefox
//
// release.config.mjs has them made before a release. Mozilla only signs after it, so until then
// updates.json is the one from the release before. The Release workflow then runs this, which
// puts the file that Mozilla has signed into it: node scripts/downloads.mjs
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOWNLOADS, RELEASES, SIGNED } from './extensions.mjs';
import { buildOf } from './version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const folder = join(root, 'build', 'release');
// The app for Mac.
const APP = 'Tracklister.zip';

const SECTIONS = { Features: 'New', 'Bug Fixes': 'Fixed', 'Performance Improvements': 'Faster' };
// The scopes of commits that are names, as `fix(soundcloud): ...` begins with it.
const NAMES = { soundcloud: 'SoundCloud', youtube: 'YouTube', mixcloud: 'Mixcloud', safari: 'Safari', chrome: 'Chrome', firefox: 'Firefox' };

const escape = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// A file of one release, which stays the same when there is a newer one.
const linkTo = (version, name) => `${RELEASES}download/v${version}/${name}`;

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

const list = (body) => notesOf(body).map(({ title, items }) => `<h3>${escape(title)}</h3>
      <ul>${items.map((item) => `<li>${escape(item)}</li>`).join('')}</ul>`).join('\n      ');

// Sparkle's private key is 32 bytes in base64. Its public half is in the app's Info.plist.
export function signer(secret) {
  const seed = Buffer.from(secret.trim(), 'base64');
  if (seed.length !== 32) throw new Error('SPARKLE_PRIVATE_KEY is not a key as Sparkle’s generate_keys exports it.');
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  return { publicKey, sign: (data) => sign(null, data, key).toString('base64') };
}

// The key of the Release workflow, if installed copies accept what it signs.
export function updateKey(secret = process.env.SPARKLE_PRIVATE_KEY) {
  if (!secret) throw new Error('SPARKLE_PRIVATE_KEY is not set, see RELEASING.md.');
  const key = signer(secret);
  const plist = readFileSync(join(root, 'Tracklister', 'Tracklister', 'Info.plist'), 'utf8');
  if (!plist.includes(`<string>${key.publicKey}</string>`)) throw new Error('SPARKLE_PRIVATE_KEY does not belong to SUPublicEDKey in Info.plist: the app would refuse every update.');
  return key;
}

// What the app reads, see https://sparkle-project.org/documentation/publishing
export function appcastOf({ version, notes }, { length, signature, date = new Date() }) {
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Tracklister</title>
    <item>
      <title>${escape(version)}</title>
      <pubDate>${date.toUTCString()}</pubDate>
      <sparkle:version>${buildOf(version)}</sparkle:version>
      <sparkle:shortVersionString>${escape(version)}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>14.0</sparkle:minimumSystemVersion>
      <description>${escape(list(notes))}</description>
      <enclosure url="${escape(linkTo(version, APP))}" length="${length}" type="application/octet-stream" sparkle:edSignature="${signature}"/>
    </item>
  </channel>
</rss>
`;
}

// What Firefox reads: `before` with the files of this version in it, as [id, data].
export function updatesOf(before, version, files) {
  const updates = files.map(([id, data]) => [id, {
    updates: [{ version, update_link: linkTo(version, SIGNED[id]), update_hash: `sha256:${createHash('sha256').update(data).digest('hex')}` }],
  }]);
  return `${JSON.stringify({ addons: { ...before.addons, ...Object.fromEntries(updates) } }, null, 2)}\n`;
}

// Before a release, when the app is built: `release` is what semantic-release calls nextRelease.
export async function prepare(release) {
  const zip = readFileSync(join(folder, APP));
  writeFileSync(join(folder, 'appcast.xml'), appcastOf(release, { length: zip.length, signature: updateKey().sign(zip) }));
  const response = await fetch(`${DOWNLOADS}updates.json`);
  if (!response.ok) throw new Error(`${DOWNLOADS}updates.json answered HTTP ${response.status}`);
  writeFileSync(join(folder, 'updates.json'), await response.text());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = join(folder, 'updates.json');
  const { version } = JSON.parse(readFileSync(join(root, 'webext', 'manifest.json'), 'utf8'));
  const signed = Object.entries(SIGNED).map(([id, name]) => [id, join(folder, name)]).filter(([, path]) => existsSync(path));
  writeFileSync(file, updatesOf(JSON.parse(readFileSync(file, 'utf8')), version, signed.map(([id, path]) => [id, readFileSync(path)])));
  console.log(`${file}: ${signed.length} new`);
}
