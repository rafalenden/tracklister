import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readWebext, run } from './load.mjs';

const settle = () => new Promise((r) => setImmediate(r));

// Loads background.js as Chrome or Firefox does. `app` is called for every connection and
// gives what to do with a message that is sent over it: `reply` answers, `die` ends it.
function setup(app, { os = 'mac', scheme = 'chrome-extension' } = {}) {
  const event = () => {
    const listeners = [];
    return { listeners, addListener: (fn) => listeners.push(fn), fire: (...args) => listeners.forEach((fn) => fn(...args)) };
  };
  const events = { onMessage: event(), onInstalled: event(), onStartup: event(), onClicked: event() };
  // What it tells the app by itself while it is loaded.
  const reports = [];
  let loading = true;
  const connections = [];
  const opened = [];
  const timers = [];
  const runtime = {
    getURL: (path) => `${scheme}://1/${path}`,
    getPlatformInfo: async () => ({ os }),
    onMessage: events.onMessage,
    onInstalled: events.onInstalled,
    onStartup: events.onStartup,
    connectNative(name) {
      const port = { name, onMessage: event(), onDisconnect: event(), closed: false, sent: [], disconnect: () => (port.closed = true) };
      const die = (message) => {
        if (port.closed) return;
        port.closed = true;
        port.error = { message };
        port.onDisconnect.fire(port);
      };
      if (loading) {
        port.postMessage = (msg) => port.sent.push(msg);
        reports.push(port);
        return port;
      }
      const handle = app({ number: connections.push(port), reply: (msg) => port.closed || port.onMessage.fire(msg), die });
      port.postMessage = (msg) => {
        if (port.closed) throw new Error('The port is closed');
        port.sent.push(msg);
        handle?.(msg);
      };
      return port;
    },
  };
  const browser = { runtime, action: { onClicked: events.onClicked }, tabs: { create: ({ url }) => opened.push(url) } };
  run(readWebext('background.js'), {
    globalThis: { browser },
    console: { warn() {} },
    setTimeout: (fn, ms) => timers.push({ fn, ms }) && timers.at(-1),
    clearTimeout: (timer) => timers.includes(timer) && timers.splice(timers.indexOf(timer), 1),
  });
  // No app answers that, also not when it is sent once more. The tests begin after it.
  for (const port of reports) port.onDisconnect.fire(port);
  loading = false;
  const ask = (msg) => new Promise((resolve) => events.onMessage.fire(msg, null, resolve));
  return { ask, events, reports, connections, opened, timers };
}

describe('background.js in other browsers', () => {
  test('passes on the questions that the app knows, and no others', async () => {
    const b = setup(({ reply }) => (msg) => reply({ id: msg.id, ok: true, type: msg.type }));
    for (const type of ['identify', 'hello', 'update', 'openApp']) assert.deepEqual(await b.ask({ type }), { ok: true, type });
    assert.deepEqual(b.events.onMessage.listeners.map((listen) => listen({ type: 'other' }, null, () => {})), [undefined]);
  });

  test('replies in any order reach the request they are for', async () => {
    const held = [];
    const b = setup(({ reply }) => (msg) => held.push(() => reply({ id: msg.id, ok: true, for: msg.n })));
    const replies = Promise.all([1, 2, 3].map((n) => b.ask({ type: 'identify', n })));
    held.reverse().forEach((send) => send());
    assert.deepEqual(await replies, [1, 2, 3].map((n) => ({ ok: true, for: n })));
    assert.equal(b.connections.length, 1);
    assert.equal(b.connections[0].name, 'com.enden.tracklister');
  });

  test('a missing app is told apart from one that fails, and says what to do', async () => {
    const b = setup(({ die }) => () => queueMicrotask(() => die('Specified native messaging host not found.')));
    const reply = await b.ask({ type: 'identify' });
    assert.equal(reply.native, false);
    assert.match(reply.error, /Open it from your Applications folder/);
    assert.equal(b.connections.length, 2);
  });

  test('other computers are told that it needs a Mac', async () => {
    const b = setup(({ die }) => () => queueMicrotask(() => die('Specified native messaging host not found.')), { os: 'win' });
    assert.match((await b.ask({ type: 'identify' })).error, /only works on a Mac/);
  });

  test('what an app that stops had not answered yet is asked again', async () => {
    const b = setup(({ number, reply, die }) => (msg) => {
      if (number === 1 && msg.n === 2) queueMicrotask(() => die('Native host has exited.'));
      else if (number === 2) queueMicrotask(() => reply({ id: msg.id, ok: true, for: msg.n }));
    });
    assert.deepEqual(await Promise.all([1, 2].map((n) => b.ask({ type: 'identify', n }))), [{ ok: true, for: 1 }, { ok: true, for: 2 }]);
    assert.equal(b.connections.length, 2);
  });

  test('a request that ends the app every time fails, and the ones after it work', async () => {
    const b = setup(({ reply, die }) => (msg) =>
      queueMicrotask(() => (msg.bad ? die('Native host has exited.') : reply({ id: msg.id, ok: true }))));
    assert.deepEqual(await b.ask({ type: 'identify' }), { ok: true });
    const bad = await b.ask({ type: 'identify', bad: true });
    assert.equal(bad.ok, false);
    // Not a reason to end the scan: only this slice is lost.
    assert.equal(bad.native, undefined);
    assert.deepEqual(await b.ask({ type: 'identify' }), { ok: true });
  });

  test('an app that was there and is gone counts as missing when it is looked for', async () => {
    const b = setup(({ number, reply, die }) => (msg) =>
      queueMicrotask(() => (number === 1 ? reply({ id: msg.id, ok: true }) : die('Specified native messaging host not found.'))));
    assert.deepEqual(await b.ask({ type: 'identify' }), { ok: true });
    b.connections[0].onDisconnect.fire();
    const reply = await b.ask({ type: 'hello' });
    assert.equal(reply.native, false);
    assert.match(reply.error, /Open it from your Applications folder/);
  });

  test('the app is let go when nothing is asked for a while, and started again after that', async () => {
    const b = setup(({ reply }) => (msg) => queueMicrotask(() => reply({ id: msg.id, ok: true })));
    await b.ask({ type: 'identify' });
    await b.ask({ type: 'identify' });
    assert.deepEqual(b.timers.map((t) => t.ms), [60000]);
    b.timers.pop().fn();
    assert.equal(b.connections[0].closed, true);
    assert.deepEqual(await b.ask({ type: 'identify' }), { ok: true });
    assert.equal(b.connections.length, 2);
  });

  test('it is not let go while a request is waiting', async () => {
    let answer;
    const b = setup(({ reply }) => (msg) => (msg.slow ? (answer = () => reply({ id: msg.id, ok: true })) : reply({ id: msg.id, ok: true })));
    const slow = b.ask({ type: 'identify', slow: true });
    await b.ask({ type: 'identify' });
    assert.deepEqual(b.timers.map((t) => t.ms), [120000]);
    answer();
    assert.deepEqual(await slow, { ok: true });
    assert.deepEqual(b.timers.map((t) => t.ms), [60000]);
  });

  test('an app that hangs is started again, and asked once more', async () => {
    const b = setup(({ number, reply }) => (msg) => number > 1 && queueMicrotask(() => reply({ id: msg.id, ok: true })));
    const answer = b.ask({ type: 'identify' });
    b.timers.pop().fn();
    assert.equal(b.connections[0].closed, true);
    assert.deepEqual(await answer, { ok: true });
    assert.equal(b.connections.length, 2);
  });

  test('the app is told that the extension is on whenever the browser is opened', () => {
    const b = setup(() => () => {});
    assert.deepEqual(b.reports[0].sent.map((msg) => msg.type), ['hello']);
    // Without a listener the browser does not start the script by itself.
    assert.equal(b.events.onStartup.listeners.length, 1);
  });

  test('Safari does not have to tell the app, which can ask it', () => {
    const b = setup(() => () => {}, { scheme: 'safari-web-extension' });
    assert.equal(b.reports.length, 0);
    assert.equal(b.events.onStartup.listeners.length, 0);
  });

  test('the setup page opens once after installing, and from the button', async () => {
    const b = setup(() => () => {});
    b.events.onInstalled.fire({ reason: 'update' });
    assert.deepEqual(b.opened, []);
    b.events.onInstalled.fire({ reason: 'install' });
    b.events.onClicked.fire();
    assert.deepEqual(b.opened, Array(2).fill('chrome-extension://1/setup.html'));
  });
});

describe('the setup page', () => {
  async function state({ os = 'mac', replies }) {
    const body = { dataset: { state: 'looking' } };
    const again = [];
    const runtime = { getPlatformInfo: async () => ({ os }), sendMessage: async () => replies.shift() };
    run(readWebext('setup.js'), { globalThis: { browser: { runtime } }, document: { body }, setTimeout: (fn) => again.push(fn) });
    await settle();
    return { body, again };
  }

  test('says when the app is missing, and notices once it is there', async () => {
    const { body, again } = await state({ replies: [{ ok: false, native: false }, { ok: true, version: 1 }] });
    assert.equal(body.dataset.state, 'missing');
    again.pop()();
    await settle();
    assert.equal(body.dataset.state, 'ready');
    assert.equal(again.length, 0);
  });

  test('does not look for the app on other computers', async () => {
    const { body, again } = await state({ os: 'win', replies: [] });
    assert.equal(body.dataset.state, 'elsewhere');
    assert.equal(again.length, 0);
  });

  test('has a part for every state that it can be in', () => {
    const html = readWebext('setup.html');
    for (const name of ['looking', 'ready', 'missing', 'elsewhere']) {
      assert.ok(html.includes(`<section class="${name}">`) && html.includes(`[data-state="${name}"] .${name}`), name);
    }
  });
});

// What Chrome does with a new version in a folder that it has loaded: the manifest is the new
// one at once, this script the one from before until the extension is loaded anew.
describe('background.js after the app brought a new version', () => {
  async function start({ stored, state = 'activated' }) {
    const store = { ...stored };
    const events = {};
    let reloads = 0;
    const silent = { addListener() {} };
    const port = { onMessage: silent, onDisconnect: silent, postMessage() {}, disconnect() {} };
    run(readWebext('background.js'), {
      globalThis: {
        serviceWorker: { state },
        addEventListener: (name, fn) => (events[name] = fn),
        chrome: {
          runtime: { getURL: (path) => `chrome-extension://1/${path}`, getManifest: () => ({ version: '2.0.0' }), reload: () => (reloads += 1), connectNative: () => port, onMessage: silent, onInstalled: silent, onStartup: silent },
          storage: { local: { get: async (key) => ({ [key]: store[key] }), set: async (items) => void Object.assign(store, items) } },
          action: { onClicked: silent },
        },
      },
      setTimeout: () => 0,
      clearTimeout() {},
    });
    if (state !== 'activated') { let done; events.install({ waitUntil: (x) => (done = x) }); await done; }
    await settle();
    return { store, reloads };
  }

  test('loads the extension anew, once', async () => {
    const first = await start({ stored: { script: '1.0.0' } });
    assert.deepEqual(first, { store: { script: '2.0.0' }, reloads: 1 });
    assert.equal((await start({ stored: first.store })).reloads, 0);
  });

  test('leaves a new script and one that is up to date alone', async () => {
    assert.deepEqual(await start({ stored: { script: '1.0.0' }, state: 'parsed' }), { store: { script: '2.0.0' }, reloads: 0 });
    assert.equal((await start({ stored: {} })).reloads, 0);
  });
});
