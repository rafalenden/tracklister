// Makes the public page with the downloads, into build/page: https://rafalenden.github.io/tracklister
// The repository is private, so nobody else can download from its releases. The page has a
// copy of their files instead, and nothing that leads back to the code. The workflow "Page"
// puts it online. To look at it first: `npm run page`.
//
// It also has what installed copies look at once a day: appcast.xml for the app, which only
// accepts what is signed with SPARKLE_PRIVATE_KEY, and updates.json for Firefox.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIREFOX_ID, PAGE } from './extensions.mjs';
import { buildOf } from './version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'build', 'page');
const repo = process.env.GITHUB_REPOSITORY ?? 'rafalenden/tracklister';

// The files of a release. Older ones also had a separate one for Chrome.
const MAC = { is: /^Tracklister-\d.*\.zip$/, name: 'Mac' };
const FIREFOX = { is: /^Tracklister-for-Firefox-.*\.xpi$/, name: 'Firefox' };
const CHROME = { is: /^Tracklister-for-Chrome-.*\.zip$/, name: 'Chrome' };
const DOWNLOADS = [MAC, FIREFOX, CHROME];
// The newest app is also here, for links that stay the same: enden.com/download/tracklister leads to it.
const NEWEST = 'Tracklister.zip';

// How to switch the extension on. For Chrome the app has the details, see InstallSteps.
const BROWSERS = [
  { name: 'Safari', steps: ['Open Safari’s settings and choose Extensions.', 'Switch Tracklister on.'] },
  {
    name: 'Chrome, Edge, Brave, Arc, Vivaldi, Opera',
    steps: ['In Tracklister, click the puzzle piece, then <b>Install…</b> next to your browser.', 'Follow the steps it shows.'],
    note: 'Leave the app in your Applications folder, as the browser loads the extension from there.',
  },
  { name: 'Firefox', steps: ['In Tracklister, click the puzzle piece, then <b>Install…</b> next to Firefox.', 'Follow the steps it shows.'], note: 'Firefox 140 or later' },
];
const SECTIONS = { Features: 'New', 'Bug Fixes': 'Fixed', 'Performance Improvements': 'Faster' };

const escape = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const versionOf = (release) => release.tag_name.replace(/^v/, '');
const sizeOf = (bytes) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} KB` : `${(bytes / 1e6).toFixed(1)} MB`);
const dateOf = (release) => new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(release.published_at));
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
    const text = item.replace(/,? \(\[[0-9a-f]{7,40}\]\([^)]*\)\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*/g, '');
    sections.at(-1).items.push(text[0].toUpperCase() + text.slice(1));
  }
  return sections.filter(({ items }) => items.length);
}

const notes = (release) => notesOf(release.body).map(({ title, items }) => `<h3>${escape(title)}</h3>
      <ul>${items.map((item) => `<li>${escape(item)}</li>`).join('')}</ul>`).join('\n      ');

const card = ({ name, steps, note }) => `<section>
      <h3>${name}</h3>
      <ol>${steps.map((step) => `<li>${step}</li>`).join('')}</ol>${note ? `\n      <p class="soft">${note}</p>` : ''}
    </section>`;

const older = (release) => `<details>
      <summary><b>${escape(versionOf(release))}</b> <span class="soft">${dateOf(release)}</span></summary>
      <p>${DOWNLOADS.map((download) => [download, fileOf(release, download)]).filter(([, file]) => file).map(([{ name }, file]) => `<a href="${escape(pathOf(release, file))}">${name}</a>`).join(' · ')}</p>
      ${notes(release)}
    </details>`;

// `releases` as GitHub's API gives them, the newest first.
export function pageOf([latest, ...others]) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Tracklister</title>
  <meta name="description" content="Finds out what was played in a DJ set">
  <link rel="icon" href="icon-48.png">
  <style>
    :root { color-scheme: light dark; --text: #1d1d1f; --soft: #6e6e73; --card: #fff; --page: #f5f5f7; --line: #d2d2d7; --link: #06c; }
    @media (prefers-color-scheme: dark) { :root { --text: #f5f5f7; --soft: #a1a1a6; --card: #1d1d1f; --page: #000; --line: #424245; --link: #2997ff; } }
    * { box-sizing: border-box; }
    body { margin: 0 auto; padding: 56px 20px; max-width: 1000px; background: var(--page); color: var(--text); font: 16px/1.5 system-ui, sans-serif; }
    header { display: flex; gap: 20px; align-items: center; margin-bottom: 36px; }
    header img { width: 80px; height: 80px; }
    h1 { margin: 0; font-size: 32px; line-height: 1.2; }
    h2 { margin: 0 0 4px; font-size: 21px; }
    h3 { margin: 20px 0 6px; font-size: 16px; }
    .box h3:first-child { margin-top: 0; }
    p { margin: 0; }
    a { color: var(--link); }
    .soft { color: var(--soft); font-size: 14px; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(270px, 1fr)); gap: 16px; }
    section, .box { padding: 24px; border: 1px solid var(--line); border-radius: 18px; background: var(--card); }
    section h3 { margin-top: 0; }
    .button { display: inline-block; margin: 0 14px 0 0; padding: 12px 28px; border-radius: 12px; background: #0071e3; color: #fff; font-size: 18px; font-weight: 600; text-decoration: none; }
    .button:hover { background: #0077ed; }
    .button small { margin-left: 4px; font-weight: 400; }
    ol, ul { margin: 0; padding-left: 20px; }
    ol { margin-bottom: 16px; }
    li { margin-bottom: 4px; }
    .box { margin-bottom: 36px; }
    .box ol { margin: 20px 0 0; }
    main > h2 { margin-bottom: 12px; }
    .cards { margin-bottom: 36px; }
    code { font: 14px ui-monospace, monospace; }
    details { padding: 14px 4px; border-top: 1px solid var(--line); }
    summary { cursor: pointer; }
    details p { margin-top: 8px; }
    footer { margin-top: 36px; }
  </style>
</head>
<body>
  <header>
    <img src="icon-256.png" alt="">
    <div>
      <h1>Tracklister</h1>
      <p>Finds out what was played in a DJ set on SoundCloud, YouTube or Mixcloud.</p>
      <p class="soft">Version ${escape(versionOf(latest))}, ${dateOf(latest)}</p>
    </div>
  </header>
  <main>
    <div class="box">
      <a class="button" href="${escape(pathOf(latest, fileOf(latest, MAC)))}">Download for Mac</a>
      <span class="soft">${sizeOf(fileOf(latest, MAC).size)}, macOS 14 or later</span>
      <ol>
        <li>Unzip it, and move Tracklister to your Applications folder.</li>
        <li>Open it.</li>
        <li>Switch the extension on in your browser, as below. Then open a DJ set.</li>
      </ol>
    </div>
    <h2>In your browser</h2>
    <div class="cards">
    ${BROWSERS.map(card).join('\n    ')}
    </div>
    <h2>What is new in ${escape(versionOf(latest))}</h2>
    <div class="box">
      ${notes(latest)}
    </div>
    ${others.length ? `<h2>Older versions</h2>\n    ${others.map(older).join('\n    ')}` : ''}
  </main>
  <footer class="soft">Tracklister is an independent project. It is not affiliated with SoundCloud, YouTube, Mixcloud, Shazam or Apple.</footer>
</body>
</html>
`;
}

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
      <enclosure url="${escape(PAGE + pathOf(latest, file))}" length="${file.size}" type="application/octet-stream" sparkle:edSignature="${signatureOf(latest, file)}"/>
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
    return { version: versionOf(release), update_link: PAGE + pathOf(release, file), update_hash: `sha256:${hashOf(release, file)}` };
  }) : [];
  return JSON.stringify({ addons: { [FIREFOX_ID]: { updates } } }, null, 2);
}

function build() {
  const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1e8 });
  const releases = JSON.parse(gh('api', `repos/${repo}/releases?per_page=100`))
    .filter(({ draft, prerelease }) => !draft && !prerelease)
    .map((release) => ({ ...release, assets: release.assets.filter(({ name }) => DOWNLOADS.some(({ is }) => is.test(name))) }))
    .filter(({ assets }) => assets.length)
    .sort((a, b) => b.published_at.localeCompare(a.published_at));
  if (!releases.length) throw new Error('There is no release with files yet.');
  rmSync(target, { recursive: true, force: true });
  for (const release of releases) {
    const folder = join(target, 'files', versionOf(release));
    mkdirSync(folder, { recursive: true });
    gh('release', 'download', release.tag_name, '--repo', repo, '--dir', folder, ...release.assets.flatMap(({ name }) => ['--pattern', name]));
  }
  for (const icon of ['icon-48.png', 'icon-256.png']) cpSync(join(root, 'webext', 'images', icon), join(target, icon));
  writeFileSync(join(target, 'index.html'), pageOf(releases));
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
