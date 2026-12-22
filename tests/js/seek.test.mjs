import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadContent } from './load.mjs';

const ORIGIN = 'https://soundcloud.com';
const track = { permalink_url: `${ORIGIN}/user/set`, duration: 3600 * 1000 };
const clockText = (s) => `Current time: ${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// A pretend SoundCloud player. `direct` is whether soundcloud-page.js can reach the audio
// element; `lag` is how many seconds short the progress bar lands; `drawn` is
// whether the page already shows its play button; `blocked` is the browser
// refusing to start audio; `frame` is the address of the iframe that holds the
// track page for signed-in users.
async function player({ href = '/user/set', playing = true, direct = true, lag = 0, length = 3600, drawn = true, blocked = false, frame = null } = {}) {
  const state = { pos: 100, playing, href, scrubs: 0, presses: 0, drawn, blocked };
  const listeners = new Set();
  const button = (onClick) => ({
    classList: { contains: (name) => name === 'sc-button-pause' && state.playing && state.href === '/user/set' },
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    dispatchEvent: (e) => {
      if (e.type === 'click') {
        state.presses += 1;
        onClick();
      }
    },
  });
  const pagePlay = () => button(() => Object.assign(state, { href: '/user/set', playing: !state.blocked, pos: 0 }));
  // The framed page: the play button comes right before the heading, and the
  // play buttons of other tracks come after it.
  const framePage = () => {
    const at = (order, node) => ({ ...node, order, compareDocumentPosition: (o) => (o.order > order ? 4 : 2) });
    const main = at(1, { ...pagePlay(), disabled: !state.drawn });
    const other = at(3, { ...button(() => (state.href = '/other/song')), disabled: false });
    const heading = at(2, { getBoundingClientRect: () => ({ width: 10 }), parentElement: { querySelectorAll: () => [other, main] } });
    return { location: new URL(frame, ORIGIN), querySelectorAll: () => [heading] };
  };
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
    '.playControls__play': () => button(() => (state.playing = !state.playing && !state.blocked)),
    '.fullHero .sc-button-play, .l-listen-hero .sc-button-play': () =>
      state.drawn && !frame ? pagePlay() : null,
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
    document: { cookie: '', querySelector: (s) => elements[s]?.() ?? null, querySelectorAll: (s) => (frame && s.startsWith('iframe.webiIframe') ? [{ contentDocument: framePage() }] : []) },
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
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
  test('a jump made before the page has its play button still happens', async () => {
    const { api, state } = await player({ href: null, playing: false, drawn: false });
    const jump = api.seekTo(1800, track);
    await pause();
    assert.equal(state.presses, 0);
    state.drawn = true;
    assert.equal(await jump, true);
    assert.equal(state.presses, 1);
    assert.ok(state.pos >= 1800 && state.pos < 1805, `landed on ${state.pos}`);
  });
  test('a jump waits for play to be pressed when the browser blocks the audio', async () => {
    const { api, state } = await player({ href: null, playing: false, blocked: true });
    const jump = api.seekTo(1800, track);
    await pause();
    assert.ok(state.pos < 1800);
    Object.assign(state, { blocked: false, playing: true });
    assert.equal(await jump, true);
    assert.ok(state.pos >= 1800 && state.pos < 1805, `landed on ${state.pos}`);
  });
  test('signed-in users’ play button is found inside SoundCloud’s frame', async () => {
    const { api, state } = await player({ href: null, playing: false, drawn: false, frame: '/n/user/set?theme=dark' });
    const jump = api.seekTo(1800, track);
    await pause();
    assert.equal(state.presses, 0);
    state.drawn = true;
    assert.equal(await jump, true);
    assert.equal(state.href, '/user/set');
    assert.equal(state.presses, 1);
    assert.ok(state.pos >= 1800 && state.pos < 1805, `landed on ${state.pos}`);
  });
  test('a frame still showing another track is left alone', async () => {
    const { api } = await player({ href: null, playing: false, frame: '/n/user/previous' });
    assert.equal(api.heroButton(), null);
  });
  test('a newer jump replaces one that is still waiting', async () => {
    const { api, state } = await player({ href: null, playing: false, drawn: false });
    const older = api.seekTo(600, track);
    const newer = api.seekTo(1800, track);
    state.drawn = true;
    assert.deepEqual(await Promise.all([older, newer]), [false, true]);
    assert.equal(state.presses, 1);
    assert.ok(state.pos >= 1800 && state.pos < 1805, `landed on ${state.pos}`);
  });
});

describe('marking the song that was jumped to', () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
  // A set that is not playing yet, with a note of every place that gets marked.
  async function waiting() {
    const { api, state } = await player({ href: null, playing: false, blocked: true });
    const marks = [];
    api.ui.highlight = (at) => marks.push(at);
    api.setCurrent(track);
    return { api, state, marks };
  }

  test('it is marked at once, and not the song that the set starts with', async () => {
    const { api, state, marks } = await waiting();
    const jump = api.seekTo(1800.7, track);
    assert.deepEqual(marks, [1800]);
    // The set is in the player by now, at its beginning.
    await pause();
    assert.ok(api.site.position(track) < 5);
    api.showPlaying();
    assert.deepEqual(marks, [1800, 1800]);
    Object.assign(state, { blocked: false, playing: true });
    assert.equal(await jump, true);
  });
  test('the player decides again once the jump has landed', async () => {
    const { api, state, marks } = await waiting();
    const jump = api.seekTo(1800, track);
    Object.assign(state, { blocked: false, playing: true });
    await jump;
    state.pos = 2400;
    api.showPlaying();
    assert.ok(marks.at(-1) >= 2400 && marks.at(-1) < 2405, `marked ${marks.at(-1)}`);
  });
  test('an older jump that gives up leaves the mark of the newer one', async () => {
    const { api, state, marks } = await waiting();
    const older = api.seekTo(600, track);
    const newer = api.seekTo(1800, track);
    assert.equal(await older, false);
    api.showPlaying();
    assert.equal(marks.at(-1), 1800);
    Object.assign(state, { blocked: false, playing: true });
    assert.equal(await newer, true);
  });
  test('a jump that never lands gives the mark back to the player', async () => {
    const { api, marks } = await waiting();
    const realNow = Date.now;
    const jump = api.seekTo(1800, track);
    await pause();
    // Long after the jump has stopped waiting for the set to start.
    Date.now = () => realNow() + 60000;
    try {
      assert.equal(await jump, false);
    } finally {
      Date.now = realNow;
    }
    api.showPlaying();
    assert.ok(marks.at(-1) < 5, `marked ${marks.at(-1)}`);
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
    api.linkifyTimestamps({ duration: duration * 1000 }, () => {});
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
