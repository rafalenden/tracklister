import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadContent, readWebext, response, run } from './load.mjs';

const ORIGIN = 'https://www.mixcloud.com';

// ------------------------------------------------------------- MP4 pieces

const u32 = (...values) => values.flatMap((v) => [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const box = (type, ...parts) => {
  const body = parts.flat();
  return [...u32(body.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...body];
};
const initOf = (codec = 'mp4a') => [
  ...box('ftyp', u32(1)),
  ...box('moov',
    box('trak', box('mdia', box('mdhd', u32(0, 0, 0, 1000, 0)), box('minf', box('stbl', box('stsd', u32(0, 1), box(codec, u32(0))))))),
    box('mvex', box('trex', u32(0, 1, 1, 20, 0, 0)))),
];
// Ten seconds from `start`.
const fragment = (start, number = 1) => [
  ...box('moof', box('mfhd', u32(0, number)), box('traf', box('tfhd', u32(0, 1)), box('tfdt', u32(0, start * 1000)), box('trun', u32(0, 500)))),
  ...box('mdat', [start & 255]),
];

// mixcloud-page.js in its hidden frame, with a pretend player of a show of 600 seconds. It
// loads 100 seconds from where it is, once its button is pressed.
function hiddenFrame({ name = 'tracklister-audio', starts = 0, backwards = true, locked = false, codec, number = () => 1, navigation = 'navigate' } = {}) {
  let receive;
  let clock = 1e6; // goes on with every wait, so that waiting takes no time here
  const replies = [];
  const parent = { postMessage: (msg) => msg.tracklister === 'audio' && replies.push(msg) };
  const window = { name, parent, addEventListener: (type, fn) => type === 'message' && (receive = fn), localStorage: 'shared', sessionStorage: 'shared', BroadcastChannel: 'shared' };
  class HTMLMediaElement {}
  class SourceBuffer {
    timestampOffset = 0;
    mode = 'segments';
    addEventListener(_type, fn) {
      this.taken = fn;
    }
    appendBuffer() {}
    abort() {}
    changeType() {}
  }
  class MediaSource {
    readyState = 'open';
    duration = 600;
    addSourceBuffer() {
      return new SourceBuffer();
    }
  }
  window.MediaSource = MediaSource;
  const did = [];
  let buffer = null;
  let time = starts;
  const add = (...bytes) => buffer.appendBuffer(new Uint8Array(bytes.flat()));
  const load = () => {
    const first = Math.floor(time / 10) * 10;
    for (let start = first; start < Math.min(600, first + 100); start += 10) add(fragment(start, number(start)));
  };
  const audio = {
    get duration() {
      return buffer ? 600 : NaN;
    },
    get currentTime() {
      return time;
    },
    set currentTime(sec) {
      did.push(sec);
      time = sec;
      load();
    },
  };
  const sized = (width, more) => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width, height: 80 }), ...more });
  const button = sized(100, {
    click: () => {
      did.push('play');
      buffer = new MediaSource().addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
      add(initOf(codec));
      load();
    },
  });
  const waveform = sized(600, {
    dispatchEvent: ({ type, clientX }) => {
      if (type !== 'mouseup') return;
      did.push('waveform');
      if (backwards) [time] = [clientX - 1, load()];
      if (backwards) load();
    },
  });
  const hidden = sized(0, { click: () => did.push('wrong button') });
  const shown = { 'play-button': locked ? [] : [hidden, button], 'restricted-play-button': locked ? [sized(100)] : [], 'waveform-container': [waveform] };
  const document = {
    querySelector: () => (buffer ? audio : null),
    querySelectorAll: (selector) => shown[/data-testid="([a-z-]+)"\]$/.exec(selector)[1]],
  };
  const source = ['recorder.js', 'hidden-page.js', 'mixcloud-player.js', 'mixcloud-page.js'].map(readWebext).join('');
  run(source, {
    window,
    globalThis: window,
    HTMLMediaElement,
    SourceBuffer,
    document,
    location: { origin: ORIGIN, reload: () => did.push('reload') },
    performance: { now: () => clock, getEntriesByType: () => [{ type: navigation }] },
    MouseEvent: class {
      constructor(type, init) {
        Object.assign(this, init, { type });
      }
    },
    setTimeout: (fn, ms = 0) => {
      clock += ms;
      return setTimeout(fn, 0);
    },
    Date: { now: () => clock },
  });
  const ask = async (from, to = from + 16, rounds = 200) => {
    receive({ source: parent, origin: ORIGIN, data: { tracklister: 'audio?', id: 'x', path: PATH, from, to, length: 600 } });
    for (let i = 0; i < rounds && !replies.length; i++) await new Promise((r) => setTimeout(r, 0));
    return replies.pop();
  };
  return { window, HTMLMediaElement, did, ask, receive, sourceBuffer: () => buffer, add };
}

describe('mixcloud-page.js in the hidden frame', () => {
  test('presses the button itself and hands over what the player loads, without playing', async () => {
    const { HTMLMediaElement, did, ask } = hiddenFrame({ number: (start) => (start >= 20 ? start : 0) });
    const { start, data, error } = await ask(12);
    assert.equal(error, undefined);
    assert.equal(start, 10);
    // Numbered one after the other, whatever they had: a decoder leaves out the rest.
    assert.deepEqual([...new Uint8Array(data)], [...initOf(), ...fragment(10, 1), ...fragment(20, 2)]);
    assert.deepEqual(did, ['play']);
    await assert.rejects(new HTMLMediaElement().play(), { name: 'NotAllowedError' });
  });

  test('jumps straight to what is not loaded yet, only once for what is loaded with it', async () => {
    const { did, ask } = hiddenFrame();
    for (const from of [0, 50, 200, 250, 280]) assert.ok((await ask(from)).data);
    assert.deepEqual(did, ['play', 200.08]);
    assert.equal((await ask(590, 600)).start, 590);
  });

  test('goes back the way the site does, and starts over where that is not allowed', async () => {
    const back = hiddenFrame({ starts: 300 });
    assert.equal((await back.ask(100)).start, 100);
    assert.deepEqual(back.did.slice(0, 2), ['play', 'waveform']);
    const only = hiddenFrame({ starts: 300, backwards: false });
    await only.ask(100, 116, 150);
    assert.deepEqual(only.did.slice(0, 3), ['play', 'waveform', 'reload']);
    // Once is enough.
    const again = hiddenFrame({ starts: 300, backwards: false, navigation: 'reload' });
    assert.match((await again.ask(100)).error, /go back/);
  });

  test('says at once that a show is locked or copy-protected', async () => {
    const locked = hiddenFrame({ locked: true });
    assert.match((await locked.ask(0)).error, /does not let this show be played/);
    assert.deepEqual(locked.did, []);
    assert.match((await hiddenFrame({ codec: 'enca' }).ask(0)).error, /show is copy-protected/);
  });

  test('has nothing to do with the players of other pages', () => {
    const { window } = hiddenFrame();
    assert.equal(window.localStorage.getItem('mx:player:local_player_queue'), null);
    window.localStorage.setItem('a', 1);
    assert.deepEqual([window.localStorage.getItem('a'), window.localStorage.length, window.sessionStorage.length], ['1', 1, 0]);
    assert.notEqual(window.BroadcastChannel, 'shared');
    new window.BroadcastChannel('mx:comms:').postMessage({});
  });

  test('leaves every other page as it is', () => {
    const { window, HTMLMediaElement, receive } = hiddenFrame({ name: '' });
    assert.deepEqual([window.localStorage, window.BroadcastChannel, HTMLMediaElement.prototype.play, receive], ['shared', 'shared', undefined, undefined]);
    for (const name of ['tracklisterRecorder', 'tracklisterHiddenPage', 'tracklisterMixcloud']) assert.equal(name in window, false);
  });

  test('goes by where the browser puts a piece, not by where the player asked for it', async () => {
    const { ask, sourceBuffer, add, did } = hiddenFrame();
    await ask(0);
    const buffer = sourceBuffer();
    buffer.mode = 'sequence';
    // The player is sent to 300 seconds: that piece goes there, and the browser finds the
    // offset for it, which is none.
    buffer.timestampOffset = 300;
    add(fragment(300));
    buffer.timestampOffset = 0;
    buffer.taken();
    add(fragment(310));
    buffer.taken();
    // A piece that is given up does not count.
    add(fragment(320));
    buffer.abort();
    buffer.taken();
    assert.equal((await ask(302)).start, 300);
    assert.deepEqual(did, ['play']);
  });

  test('has what the player put somewhere last', async () => {
    const { ask, sourceBuffer, add } = hiddenFrame();
    await ask(0);
    // Almost at the same place as what is there.
    sourceBuffer().timestampOffset = -99.95;
    add(fragment(120));
    assert.deepEqual([...new Uint8Array((await ask(21, 29)).data)], [...initOf(), ...fragment(120, 1)]);
  });
});

// ---------------------------------------------------------------- the page

const PATH = '/dj/some-show';
const track = { id: `mc:${PATH}`, path: PATH, title: 'Some show', duration: 600e3 };

// Mixcloud's page with a player that has `loaded` in it, and what is pressed on it.
function pretendPage({ loaded = PATH, at = 0, paused = false, backwards = true } = {}) {
  const audio = { currentTime: at, duration: 600, readyState: 4, paused };
  const presses = [];
  const link = { href: `${ORIGIN}${loaded}/` };
  const sized = (width, more = {}) => ({ getBoundingClientRect: () => ({ left: 100, top: 0, width, height: 80 }), ...more });
  const waveform = sized(600, {
    dispatchEvent: ({ type, clientX }) => {
      presses.push(type);
      // As on the site, it lands a little early.
      if (type === 'mouseup' && backwards) audio.currentTime = clientX - 100 - 1;
    },
  });
  const button = sized(100, {
    click: () => {
      presses.push('play');
      if (link.href !== `${ORIGIN}${PATH}/`) [link.href, audio.currentTime] = [`${ORIGIN}${PATH}/`, 0];
      audio.paused = false;
    },
  });
  // One that does not show in this width of the window comes first.
  const hidden = sized(0, { click: () => presses.push('wrong button'), dispatchEvent: () => presses.push('wrong waveform') });
  const document = {
    querySelector: (selector) => (selector.startsWith('audio') ? audio : null),
    querySelectorAll: (selector) =>
      selector.includes('player-container') ? [link] : selector.includes('play-button') ? [hidden, button] : selector.includes('waveform-container') ? [hidden, waveform] : [],
  };
  return { audio, presses, document };
}
const onMixcloud = (options = {}) => loadContent({ location: new URL(ORIGIN), window: { addEventListener() {}, removeEventListener() {}, postMessage() {} }, ...options });

describe('a Mixcloud page', () => {
  test('gives a track for a show, whatever its length, and nothing for other pages', async () => {
    const pages = {
      '/dj/some-show/': { name: 'Some show', audio_length: 600 },
      '/dj/playlists/': { name: 'Playlists', data: [] },
    };
    const asked = [];
    const fetch = async (url) => {
      const { host, pathname } = new URL(url);
      assert.equal(host, 'api.mixcloud.com');
      asked.push(pathname);
      return pages[pathname] ? response(pages[pathname]) : response({ error: {} }, 404);
    };
    const load = async (path, answer = fetch) => {
      const location = new URL(ORIGIN);
      const { site } = await onMixcloud({ location, fetch: answer });
      location.href = new URL(path, ORIGIN).href;
      return site.loadTrack(() => true);
    };
    assert.deepEqual(await load('/DJ/Some-Show/?play=1'), track);
    assert.equal(await load('/dj/playlists/'), null);
    assert.equal(await load('/dj/gone/'), null);
    asked.length = 0;
    assert.equal(await load('/dj/'), null);
    assert.equal(await load('/'), null);
    assert.deepEqual(asked, []);
    assert.equal(await load('/dj/some-show/', async () => { throw new TypeError('offline'); }), null);
    // One that fails is asked again, but not for ever.
    let tries = 0;
    const later = async (url) => {
      tries += 1;
      if (tries === 1) throw new TypeError('offline');
      return tries === 2 ? response({}, 503) : fetch(url);
    };
    assert.deepEqual(await load('/dj/some-show/', later), track);
    assert.equal(tries, 3);
  });

  test('tells where the player is only while it has this show', async () => {
    const at = async (options) => {
      const { site } = await onMixcloud({ document: pretendPage(options).document });
      return site.position(track);
    };
    assert.equal(await at({ at: 90 }), 90);
    assert.equal(await at({ at: 90, loaded: '/dj/another' }), null);
  });

  test('jumps ahead to the second', async () => {
    const { audio, presses, document } = pretendPage({ at: 90 });
    const { site } = await onMixcloud({ document });
    assert.equal(await site.seek(300, track, () => false), true);
    assert.equal(audio.currentTime, 300);
    assert.deepEqual(presses, []);
  });

  test('jumps back by the waveform, and then to the second', async () => {
    const { audio, presses, document } = pretendPage({ at: 400 });
    const { site } = await onMixcloud({ document });
    assert.equal(await site.seek(300, track, () => false), true);
    assert.equal(audio.currentTime, 300);
    assert.deepEqual(presses, ['mousedown', 'mouseup']);
  });

  test('stays where it is when Mixcloud does not let it go back', async () => {
    const { audio, document } = pretendPage({ at: 400, backwards: false });
    const { site } = await onMixcloud({ document });
    assert.equal(await site.seek(300, track, () => false), false);
    assert.equal(audio.currentTime, 400);
  });

  test('starts the show first when the player has another one or is paused', async () => {
    const other = pretendPage({ at: 90, loaded: '/dj/another' });
    assert.equal(await (await onMixcloud({ document: other.document })).site.seek(300, track, () => false), true);
    assert.deepEqual([other.presses, other.audio.currentTime], [['play'], 300]);
    const paused = pretendPage({ at: 90, paused: true });
    assert.equal(await (await onMixcloud({ document: paused.document })).site.seek(300, track, () => false), true);
    assert.deepEqual([paused.presses, paused.audio.paused], [['play'], false]);
  });

  test('gets the audio from a hidden copy of the page', async () => {
    const listeners = new Set();
    const window = { addEventListener: (_type, fn) => listeners.add(fn), removeEventListener() {} };
    const frame = { style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, remove: () => (frame.removed = true), contentWindow: { postMessage: (msg) => queueMicrotask(() => answer(msg)) } };
    const tell = (data) => listeners.forEach((fn) => fn({ origin: ORIGIN, source: frame.contentWindow, data }));
    const answer = ({ id, from }) => tell({ tracklister: 'audio', id, start: from - 5, data: new Uint8Array([1, 2, 3]).buffer });
    const document = { querySelector: () => null, querySelectorAll: () => [], createElement: () => frame, body: { append: () => queueMicrotask(() => tell({ tracklister: 'frame' })) } };
    const { site, ui } = await onMixcloud({ window, document, setTimeout: () => 0 });
    const audio = await site.openAudio(track);
    assert.deepEqual([audio.duration, audio.segments.length, audio.inOrder], [600, 60, true]);
    assert.deepEqual(await audio.slice(30), { audio: 'AQID', skip: 5, ext: 'mp4' });
    assert.deepEqual([frame.src, frame.name], [`${PATH}/`, 'tracklister-audio']);
    ui.unmount = () => {};
    site.leave(ui);
    assert.equal(frame.removed, true);
  });

  test('has the panel over the cover, unless a narrow window has that too small', async () => {
    const img = (width) => ({ getBoundingClientRect: () => ({ width, height: width }) });
    const coverOf = async (...images) => (await onMixcloud({ document: { querySelector: () => null, querySelectorAll: () => images } })).pageCover();
    const cover = img(290);
    // The pictures of those who left a comment are next to it.
    assert.equal(await coverOf(img(20), cover), cover);
    assert.equal(await coverOf(img(180), img(20)), null);
  });

  test('gives the BPM line the accent color of the theme that is on', async () => {
    let value;
    const getComputedStyle = () => ({ getPropertyValue: (name) => (name === '--color-core-primary' ? value : '') });
    const { accent } = await onMixcloud({ getComputedStyle });
    for (const [given, color] of [['#5000ff', '#5000ff'], [' #c0c3f7', '#c0c3f7'], ['', '#c0c3f7'], ['rgb(80 0 255)', '#c0c3f7']]) {
      value = given;
      assert.equal(accent(), color);
    }
  });
  test('has a stand-in cover in the sidebar, or above the rest when a narrow window has that below', async () => {
    const at = (top) => ({ getBoundingClientRect: () => ({ top }) });
    const place = async (sidebar) => (await onMixcloud({ document: { querySelector: () => sidebar, querySelectorAll: () => [] } })).placeOnPage();
    const beside = at(100);
    const wide = { ...at(100), previousElementSibling: beside };
    const narrow = { ...at(900), previousElementSibling: beside };
    assert.equal(await place(wide), wide);
    assert.equal(await place(narrow), beside);
    assert.equal(await place(null), null);
  });
});
