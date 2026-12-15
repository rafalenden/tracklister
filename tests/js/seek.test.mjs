import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadContent } from './load.mjs';

const ORIGIN = 'https://soundcloud.com';
const track = { permalink_url: `${ORIGIN}/user/set`, duration: 3600 * 1000 };
const clockText = (s) => `Current time: ${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// A pretend SoundCloud player. `direct` is whether page.js can reach the audio
// element; `lag` is how many seconds short the progress bar lands.
async function player({ href = '/user/set', playing = true, direct = true, lag = 0, length = 3600 } = {}) {
  const state = { pos: 100, playing, href, scrubs: 0, presses: 0 };
  const listeners = new Set();
  const button = (onClick) => ({
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    dispatchEvent: (e) => {
      if (e.type === 'click') {
        state.presses += 1;
        onClick();
      }
    },
  });
  const bar = {
    getBoundingClientRect: () => ({ left: 50, top: 0, width: 1000, height: 4 }),
    dispatchEvent: (e) => {
      if (e.type !== 'mouseup') return;
      state.scrubs += 1;
      state.pos = ((e.clientX - 50) / 1000) * length - lag;
    },
  };
  const elements = {
    '.playbackTimeline__progressWrapper': () => bar,
    '.playbackTimeline__timePassed': () => {
      if (state.playing) state.pos += 0.05;
      return { textContent: clockText(state.pos) };
    },
    '.playbackTimeline__duration': () => ({ textContent: clockText(length) }),
    '.playControls__play.playing': () => (state.playing ? {} : null),
    '.playControls__play': () => button(() => (state.playing = !state.playing)),
    '.fullHero .sc-button-play, .l-listen-hero .sc-button-play': () =>
      button(() => Object.assign(state, { href: '/user/set', playing: true, pos: 0 })),
    '.playbackSoundBadge__titleLink': () => (state.href ? { getAttribute: () => state.href } : null),
  };
  const window = {
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
    postMessage: (msg) => {
      if (direct) state.pos = msg.time;
      for (const fn of [...listeners]) fn({ source: window, data: { tracklister: 'seeked', id: msg.id, ok: direct } });
    },
  };
  const api = await loadContent({
    window,
    location: new URL(`${ORIGIN}/user/set`),
    document: { cookie: '', querySelector: (s) => elements[s]?.() ?? null, querySelectorAll: () => [] },
    // Start-up would otherwise load the page it finds itself on.
    fetch: async () => ({ ok: false, status: 500 }),
  });
  return { api, state, listeners };
}

describe('jumping to a song', () => {
  test('the audio position is set directly when possible', async () => {
    const { api, state, listeners } = await player();
    assert.equal(await api.seekTo(1800.7, track), true);
    assert.ok(state.pos >= 1800 && state.pos < 1805, `landed on ${state.pos}`);
    assert.equal(state.scrubs, 0);
    assert.equal(listeners.size, 0);
  });
  test('the progress bar is the fallback', async () => {
    const { api, state } = await player({ direct: false });
    assert.equal(await api.seekTo(1800, track), true);
    assert.ok(state.pos >= 1800 && state.pos < 1806, `landed on ${state.pos}`);
  });
  test('a progress bar that lands short is corrected', async () => {
    const { api, state } = await player({ direct: false, lag: 6 });
    assert.equal(await api.seekTo(1800, track), true);
    assert.equal(state.scrubs, 2);
    assert.ok(state.pos >= 1800 && state.pos < 1806, `landed on ${state.pos}`);
  });
  test('a paused player is started first', async () => {
    const { api, state } = await player({ playing: false });
    assert.equal(await api.seekTo(1800, track), true);
    assert.equal(state.playing, true);
    assert.equal(state.presses, 1);
  });
  test('the page’s track replaces another one in the player', async () => {
    const { api, state } = await player({ href: '/other/song', length: 3600 - 100 });
    assert.equal(await api.seekTo(1800, track), true);
    assert.equal(state.href, '/user/set');
  });
});

describe('recognising the track in the player', () => {
  test('links are compared by user and track only', async () => {
    const { samePath } = (await player()).api;
    assert.ok(samePath('/User/Set/', `${ORIGIN}/user/set?in=x#t=1`));
    assert.ok(samePath('/user/set/s-secret', '/user/set'));
    assert.ok(!samePath('/user/set', '/user/other'));
    assert.ok(!samePath(null, null));
  });
  test('a different link of the same length counts as the same track', async () => {
    const { api } = await player({ href: '/user/renamed' });
    assert.ok(api.isLoadedInPlayer(track));
    assert.ok(!api.isLoadedInPlayer({ ...track, permalink_url: `${ORIGIN}/a/b`, duration: 1000 }));
  });
  test('an empty player holds nothing', async () => {
    const { api } = await player({ href: null });
    assert.ok(!api.isLoadedInPlayer(track));
  });
});

describe('timestamps on the page', () => {
  // Returns the text with each link written as [4:20].
  async function linkify(text, duration = 3600) {
    let result = text;
    const node = { nodeValue: text, parentElement: null, replaceWith: (f) => (result = f.parts.map((p) => p.textContent ? `[${p.textContent}]` : p).join('')) };
    const api = await loadContent({
      document: {
        cookie: '',
        body: {},
        querySelector: () => null,
        createDocumentFragment: () => ({ parts: [], append(p) { this.parts.push(p); } }),
        createElement: () => ({ style: {}, addEventListener() {} }),
        createTreeWalker: (_scope, _what, filter) => {
          const queue = [node].filter((n) => filter.acceptNode(n) === 1);
          return { nextNode() { return (this.currentNode = queue.shift()); } };
        },
      },
    });
    api.setCurrent({ track: { duration: duration * 1000 } });
    api.linkifyTimestamps();
    return result;
  }

  test('timestamps that start a line become links', async () => {
    assert.equal(await linkify('Tracklist:\n0:00 A - One\n  4:20 B - Two\n1:00:00 C'), 'Tracklist:\n[0:00] A - One\n  [4:20] B - Two\n[1:00:00] C');
  });
  test('other times are left alone', async () => {
    for (const text of ['live at 4:20 today', '4:20', 'ratio 4:2 x', 'a: b']) assert.equal(await linkify(text), text);
  });
  test('times past the end of the track are left alone', async () => {
    assert.equal(await linkify('1:00 A\n9:00 B', 120), '[1:00] A\n9:00 B');
  });
});
