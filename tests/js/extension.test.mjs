import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { readWebext, run } from './load.mjs';

describe('soundcloud-page.js', () => {
  function setup() {
    let receive;
    const replies = [];
    const window = { addEventListener: (_type, fn) => (receive = fn), postMessage: (msg) => replies.push(msg) };
    class HTMLMediaElement {
      constructor(duration) {
        Object.assign(this, { duration, paused: true, currentTime: 0 });
      }
      play() {
        this.paused = false;
        return 'played';
      }
    }
    run(readWebext('soundcloud-page.js'), { window, HTMLMediaElement, location: { origin: 'https://soundcloud.com' } });
    const seek = (data, source = window) => {
      receive({ source, data: { tracklister: 'seek', id: 'x', ...data } });
      return replies.pop();
    };
    return { HTMLMediaElement, seek };
  }

  test('play() still works and the playing element is moved', () => {
    const { HTMLMediaElement, seek } = setup();
    const media = new HTMLMediaElement(3600);
    assert.equal(media.play(), 'played');
    assert.deepEqual(seek({ time: 90, duration: 3601 }), { tracklister: 'seeked', id: 'x', ok: true });
    assert.equal(media.currentTime, 90);
  });
  test('a playing element wins over a paused one of the same length', () => {
    const { HTMLMediaElement, seek } = setup();
    const [playing, paused] = [new HTMLMediaElement(3600), new HTMLMediaElement(3600)];
    playing.play();
    paused.play();
    paused.paused = true;
    seek({ time: 90, duration: 3600 });
    assert.deepEqual([playing.currentTime, paused.currentTime], [90, 0]);
  });
  test('another track, a bad time, or nothing played is refused', () => {
    const { HTMLMediaElement, seek } = setup();
    assert.equal(seek({ time: 90, duration: 3600 }).ok, false);
    const media = new HTMLMediaElement(3600);
    media.play();
    for (const data of [{ time: 90, duration: 200 }, { time: -1, duration: 3600 }, { time: 'x', duration: 3600 }, { time: 3601, duration: 3600 }]) {
      assert.equal(seek(data).ok, false, JSON.stringify(data));
    }
    assert.equal(media.currentTime, 0);
  });
  test('messages from other windows are ignored', () => {
    const { seek } = setup();
    assert.equal(seek({ time: 90, duration: 3600 }, {}), undefined);
  });
});

describe('background.js in Safari', () => {
  function setup(sendNativeMessage) {
    let listener;
    const runtime = { getURL: (path) => `safari-web-extension://1/${path}`, onMessage: { addListener: (fn) => (listener = fn) }, sendNativeMessage };
    run(readWebext('background.js'), { globalThis: { browser: { runtime } } });
    return listener;
  }
  const ask = (native) => new Promise((resolve) => assert.equal(setup(native)({ type: 'identify', window: 12 }, null, resolve), true));

  test('identify requests are passed to the app and its answer back', async () => {
    let sent;
    const reply = await ask(async (_id, msg) => ((sent = msg), { ok: true }));
    assert.deepEqual(sent, { type: 'identify', window: 12 });
    assert.deepEqual(reply, { ok: true });
  });
  test('failures are answered too', async () => {
    assert.deepEqual(await ask(async () => Promise.reject(new Error('gone'))), { ok: false, native: false, error: 'gone' });
    assert.equal((await ask(async () => null)).ok, false);
  });
  test('other messages are not handled', () => {
    assert.equal(setup(() => assert.fail('sent to the app'))({ type: 'other' }), undefined);
  });
});

test('every file the manifest names exists and is bundled in the Safari app', () => {
  const manifest = JSON.parse(readWebext('manifest.json'));
  const scripts = [...manifest.background.scripts, ...manifest.content_scripts.flatMap((c) => c.js)];
  const root = new URL('../../', import.meta.url);
  for (const file of [...scripts, ...Object.values(manifest.icons)]) assert.ok(existsSync(new URL(`webext/${file}`, root)), file);
  const project = readFileSync(new URL('Tracklister/Tracklister.xcodeproj/project.xcproj', root), 'utf8');
  for (const file of scripts) assert.ok(project.includes(`webext/${file}"`), `${file} is not in the Xcode project`);
});
