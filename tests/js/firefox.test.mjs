import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { afterEach, describe, test } from 'node:test';
import { FIREFOX_ID } from '../../scripts/extensions.mjs';
import { mozilla } from '../../scripts/firefox.mjs';

let server;
afterEach(() => server?.close());

// Mozilla's side: `versions` that are there, each signed after it was asked for `slow` times.
async function pretend({ versions = null, valid = true, slow = 1, status = 'public' } = {}) {
  const asked = [];
  let looks = 0;
  server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const path = request.url.replace(/\?.*/, '');
    asked.push(`${request.method} ${path}`);
    const answer = (code, data) => response.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    const [head, claims, signature] = request.headers.authorization.replace(/^JWT /, '').split('.');
    const { iss, iat, exp } = JSON.parse(Buffer.from(claims, 'base64url'));
    if (iss !== 'user:1:2' || exp - iat > 300 || createHmac('sha256', 'secret').update(`${head}.${claims}`).digest('base64url') !== signature) return answer(401, { detail: 'Unknown JWT iss.' });
    if (path === '/accounts/profile/') return answer(200, {});
    if (path === '/addons/upload/') {
      assert.match(body, /name="channel"\r\n\r\nunlisted/);
      assert.match(body, /the zip/);
      return answer(201, { uuid: 'abc' });
    }
    if (path === '/addons/upload/abc/') return answer(200, { processed: asked.filter((x) => x.endsWith('/abc/')).length > 1, valid, validation: { messages: [{ type: 'warning', message: 'fine' }, { type: 'error', message: 'broken' }] } });
    if (path === `/addons/addon/${FIREFOX_ID}/` && request.method === 'PUT') {
      assert.deepEqual(JSON.parse(body), { version: { upload: 'abc' } });
      versions = [...(versions ?? []), '0.3.0'];
      return answer(200, {});
    }
    if (path === `/addons/addon/${FIREFOX_ID}/` && request.method === 'PATCH') {
      assert.match(request.headers['content-type'], /^multipart\/form-data; boundary=/);
      assert.match(body, /name="icon"; filename="icon.png"\r\nContent-Type: image\/png\r\n\r\nthe icon/);
      return answer(200, {});
    }
    if (path === `/addons/addon/${FIREFOX_ID}/versions/`) {
      assert.match(request.url, /filter=all_with_unlisted/);
      if (!versions) return answer(404, { detail: 'Not found.' });
      if (versions.includes('0.3.0')) looks += 1;
      const url = `http://localhost:${server.address().port}/file.xpi`;
      return answer(200, { results: versions.map((version) => ({ version, file: { url, status: looks > slow ? status : 'unreviewed' } })) });
    }
    if (path === '/file.xpi') return response.end('the signed file');
    return answer(500, {});
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  const amo = (more) => mozilla({ key: 'user:1:2', secret: 'secret', api: `http://localhost:${server.address().port}/`, pause: 1, patience: 2000, ...more });
  return { asked, amo };
}
const zip = Buffer.from('the zip');

describe('signing the extension for Firefox', () => {
  test('hands in the first version and fetches it once it is signed', async () => {
    const { asked, amo } = await pretend({ slow: 2 });
    assert.equal(String(await amo().sign(zip, '0.3.0')), 'the signed file');
    assert.equal(asked.filter((x) => x === 'POST /addons/upload/').length, 1);
    assert.equal(asked.at(-1), 'GET /file.xpi');
  });

  test('hands in a new version next to older ones', async () => {
    const { asked, amo } = await pretend({ versions: ['0.2.0'] });
    assert.equal(String(await amo().sign(zip, '0.3.0')), 'the signed file');
    assert.ok(asked.includes(`PUT /addons/addon/${FIREFOX_ID}/`));
  });

  test('does not hand in a version twice', async () => {
    const { asked, amo } = await pretend({ versions: ['0.2.0', '0.3.0'] });
    assert.equal(String(await amo().sign(zip, '0.3.0')), 'the signed file');
    assert.ok(asked.every((x) => x.startsWith('GET ')));
  });

  test('says why Mozilla refuses it, and does not hand it in', async () => {
    const { asked, amo } = await pretend({ valid: false });
    await assert.rejects(amo().sign(zip, '0.3.0'), /refused the extension: broken$/);
    assert.ok(!asked.some((x) => x.startsWith('PUT ')));
  });

  test('gives up after a while, and on a version that was turned off', async () => {
    const { amo } = await pretend({ slow: Infinity });
    await assert.rejects(amo({ patience: 60 }).sign(zip, '0.3.0'), /Run this again later/);
    server.close();
    const off = await pretend({ versions: ['0.3.0'], status: 'disabled' });
    await assert.rejects(off.amo().sign(zip, '0.3.0'), /turned version 0\.3\.0 off/);
  });

  test('gives Mozilla the icon for its own pages', async () => {
    const { asked, amo } = await pretend({ versions: ['0.3.0'] });
    await amo().icon(Buffer.from('the icon'));
    assert.deepEqual(asked, [`PATCH /addons/addon/${FIREFOX_ID}/`]);
  });

  test('tells a wrong key from a right one', async () => {
    const { amo } = await pretend();
    await amo().check();
    await assert.rejects(amo({ secret: 'other' }).check(), /HTTP 401/);
  });
});
