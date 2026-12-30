// Has Mozilla sign the extension for Firefox, which installs no other for good. It is not
// listed anywhere: Mozilla checks the zip and gives back a file to hand on. The Release
// workflow runs this after a release, with the key and the secret from
// https://addons.mozilla.org/developers/addon/api/key/
//
//   node scripts/firefox.mjs           signs build/extensions/tracklister-firefox-<version>.zip,
//                                      made by `npm run extensions`, into build/release
//   node scripts/firefox.mjs --check   only whether Mozilla accepts the key
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIREFOX_ID } from './extensions.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// See https://mozilla.github.io/addons-server/topics/api/addons.html
export function mozilla({ key, secret, api = 'https://addons.mozilla.org/api/v5/', pause = 5000, patience = 30 * 60e3 }) {
  const encode = (part) => Buffer.from(JSON.stringify(part)).toString('base64url');
  // Each request has a token of its own, which is valid for a minute.
  function token() {
    const now = Math.floor(Date.now() / 1000);
    const text = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ iss: key, jti: randomUUID(), iat: now, exp: now + 60 })}`;
    return `${text}.${createHmac('sha256', secret).update(text).digest('base64url')}`;
  }
  async function ask(path, { json, ...options } = {}) {
    const headers = { Authorization: `JWT ${token()}`, ...(json && { 'Content-Type': 'application/json' }) };
    const response = await fetch(new URL(path, api), { ...options, headers, ...(json && { body: JSON.stringify(json) }) });
    if (!response.ok) throw Object.assign(new Error(`Mozilla answered HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`), { status: response.status });
    return response;
  }
  const read = async (...request) => (await ask(...request)).json();
  async function until(done, what) {
    for (const end = Date.now() + patience; Date.now() < end; await sleep(pause)) {
      const result = await done();
      if (result) return result;
    }
    throw new Error(`${what} is taking long. Run this again later: it goes on from there.`);
  }

  async function versionOf(number) {
    try {
      const { results } = await read(`addons/addon/${FIREFOX_ID}/versions/?filter=all_with_unlisted&page_size=50`);
      return results.find(({ version }) => version === number);
    } catch (error) {
      if (error.status === 404) return undefined; // the very first one
      throw error;
    }
  }

  async function submit(zip, name) {
    const body = new FormData();
    body.set('channel', 'unlisted');
    body.set('upload', new File([zip], name));
    const { uuid } = await read('addons/upload/', { method: 'POST', body });
    const upload = await until(async () => {
      const state = await read(`addons/upload/${uuid}/`);
      return state.processed && state;
    }, 'Mozilla’s check');
    if (!upload.valid) {
      const mistakes = (upload.validation?.messages ?? []).filter(({ type }) => type === 'error').map(({ message }) => message);
      throw new Error(`Mozilla refused the extension: ${mistakes.join('; ') || 'no reason given'}`);
    }
    await read(`addons/addon/${FIREFOX_ID}/`, { method: 'PUT', json: { version: { upload: uuid } } });
  }

  return {
    check: () => read('accounts/profile/'),
    // The picture on Mozilla's own pages, which it does not take from the extension. Its
    // page to edit it leaves that out for one that is not listed.
    async icon(png) {
      const body = new FormData();
      body.set('icon', new File([png], 'icon.png', { type: 'image/png' }));
      await ask(`addons/addon/${FIREFOX_ID}/`, { method: 'PATCH', body });
    },
    // The signed file. A version can only be handed in once, so one that is there already
    // is only waited for.
    async sign(zip, version) {
      if (!(await versionOf(version))) await submit(zip, `tracklister-${version}.zip`);
      const { url } = await until(async () => {
        const file = (await versionOf(version))?.file;
        if (file?.status === 'disabled') throw new Error(`Mozilla has turned version ${version} off.`);
        return file?.status === 'public' && file;
      }, 'Signing');
      return Buffer.from(await (await ask(url)).arrayBuffer());
    },
  };
}

async function run() {
  const { FIREFOX_JWT_ISSUER: key, FIREFOX_JWT_SECRET: secret } = process.env;
  if (!key || !secret) throw new Error('FIREFOX_JWT_ISSUER and FIREFOX_JWT_SECRET are not set, see RELEASING.md.');
  const amo = mozilla({ key, secret });
  await amo.check();
  console.log('Mozilla accepts the key.');
  if (process.argv.includes('--check')) return;
  const { version } = JSON.parse(readFileSync(join(root, 'webext', 'manifest.json'), 'utf8'));
  const signed = await amo.sign(readFileSync(join(root, 'build', 'extensions', `tracklister-firefox-${version}.zip`)), version);
  const file = join(root, 'build', 'release', `Tracklister-for-Firefox-${version}.xpi`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, signed);
  console.log(`Signed: ${file}`);
  // Only the developer sees it, so a release does not fail over it.
  await amo.icon(readFileSync(join(root, 'webext', 'images', 'icon-128.png'))).catch(({ message }) => console.warn(`Mozilla did not take the icon. ${message}`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await run().catch(({ message }) => {
    console.error(process.env.GITHUB_ACTIONS ? `::error::${message}` : message);
    process.exit(1);
  });
}
