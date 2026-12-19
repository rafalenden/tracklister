import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadContent, readWebext, run } from './load.mjs';

const ORIGIN = 'https://www.youtube.com';
const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------- MP4 pieces

const u32 = (...values) => values.flatMap((v) => [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const box = (type, ...parts) => {
  const body = parts.flat();
  return [...u32(body.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...body];
};
const RATE = 1000;
const initOf = (codec = 'mp4a') => [
  ...box('ftyp', u32(1)),
  ...box(
    'moov',
    box('trak', box('mdia', box('mdhd', u32(0, 0, 0, RATE, 0)), box('minf', box('stbl', box('stsd', u32(0, 1), box(codec, u32(0))))))),
    box('mvex', box('trex', u32(0, 1, 1, 20, 0, 0)))
  ),
];
// Ten seconds from `start`: 500 frames of 20 ms. `mark` is the sound.
const fragment = (start, mark = start) => [
  ...box('moof', box('traf', box('tfhd', u32(0, 1)), box('tfdt', u32(0, start * RATE)), box('trun', u32(0, 500)))),
  ...box('mdat', [mark, mark, mark]),
];

// youtube-page.js in its hidden frame, with a pretend player.
function hiddenFrame({ length = 100, loads } = {}) {
  let receive;
  const replies = [];
  const parent = { postMessage: (msg) => replies.push(msg) };
  const window = { name: 'tracklister-audio', parent, addEventListener: (_type, fn) => (receive = fn) };
  class HTMLMediaElement {
    play() {
      return Promise.resolve('played');
    }
  }
  class SourceBuffer {
    timestampOffset = 0;
    appendBuffer() {}
    abort() {}
    changeType() {}
  }
  class MediaSource {
    static isTypeSupported() {
      return true;
    }
    constructor(duration) {
      this.duration = duration;
    }
    addSourceBuffer() {
      return new SourceBuffer();
    }
  }
  window.MediaSource = MediaSource;
  const seeks = [];
  const state = { ad: false };
  const player = {
    classList: { contains: (name) => name === 'ad-showing' && state.ad },
    getPlayerResponse: () => ({ videoDetails: { videoId: 'abc', lengthSeconds: String(length) } }),
    seekTo: (sec) => {
      seeks.push(sec);
      loads?.(sec);
    },
  };
  run(readWebext('youtube-page.js'), {
    window,
    HTMLMediaElement,
    SourceBuffer,
    location: { origin: ORIGIN },
    document: { querySelector: () => player },
    setTimeout: (fn) => setTimeout(fn, 0),
  });
  const ask = async (from, to, event = {}) => {
    receive({ source: parent, origin: ORIGIN, data: { tracklister: 'audio?', id: 'x', video: 'abc', from, to, length }, ...event });
    for (let i = 0; i < 50 && !replies.length; i++) await pause();
    return replies.pop();
  };
  return { HTMLMediaElement, MediaSource, state, seeks, ask };
}
const AAC = 'audio/mp4; codecs="mp4a.40.2"';

describe('the hidden player', () => {
  test('nothing is ever played, and only AAC is asked for', async () => {
    const { HTMLMediaElement, MediaSource } = hiddenFrame();
    await assert.rejects(new HTMLMediaElement().play(), { name: 'NotAllowedError' });
    assert.equal(MediaSource.isTypeSupported(AAC), true);
    assert.equal(MediaSource.isTypeSupported('video/webm; codecs="vp9"'), true);
    assert.equal(MediaSource.isTypeSupported('audio/webm; codecs="opus"'), false);
  });

  test('audio is handed over however it was cut up', async () => {
    const { MediaSource, ask, seeks } = hiddenFrame();
    const buffer = new MediaSource(100).addSourceBuffer(AAC);
    const all = [...initOf(), ...fragment(10), ...fragment(20), ...fragment(30)];
    for (let i = 0; i < all.length; i += 37) buffer.appendBuffer(new Uint8Array(all.slice(i, i + 37)));
    const { start, data, error } = await ask(12, 28);
    assert.equal(error, undefined);
    assert.equal(start, 10);
    assert.deepEqual([...new Uint8Array(data)], [...initOf(), ...fragment(10), ...fragment(20)]);
    assert.deepEqual(seeks, []);
  });

  test('the player is sent to what it has not loaded yet', async () => {
    let buffer;
    const { MediaSource, ask, seeks } = hiddenFrame({
      loads: () => buffer.appendBuffer(new Uint8Array([...fragment(50), ...fragment(60)]).buffer),
    });
    buffer = new MediaSource(100).addSourceBuffer(AAC);
    buffer.appendBuffer(new Uint8Array(initOf()));
    assert.equal((await ask(50, 66)).start, 50);
    assert.deepEqual(seeks, [50]);
  });

  test('a box cut off by a jump does not spoil what follows', async () => {
    const { MediaSource, ask } = hiddenFrame();
    const buffer = new MediaSource(100).addSourceBuffer(AAC);
    buffer.appendBuffer(new Uint8Array([...initOf(), ...fragment(10).slice(0, -2)]));
    buffer.abort();
    buffer.appendBuffer(new Uint8Array([...fragment(40), ...fragment(50)]));
    assert.equal((await ask(40, 56)).start, 40);
  });

  test('an ad is waited for and never mistaken for the video', async () => {
    const { MediaSource, ask, seeks, state } = hiddenFrame();
    const video = new MediaSource(100);
    const before = video.addSourceBuffer(AAC);
    before.appendBuffer(new Uint8Array([...initOf(), ...fragment(0, 1)]));
    // The ad takes over: the video's own source is closed.
    video.duration = NaN;
    state.ad = true;
    new MediaSource(30).addSourceBuffer(AAC).appendBuffer(new Uint8Array([...initOf(), ...fragment(0, 7), ...fragment(10, 7)]));
    const answer = ask(0, 16);
    await pause(5);
    assert.deepEqual(seeks, []);
    state.ad = false;
    new MediaSource(100).addSourceBuffer(AAC).appendBuffer(new Uint8Array([...initOf(), ...fragment(10, 2)]));
    const { data } = await answer;
    assert.deepEqual([...new Uint8Array(data)], [...initOf(), ...fragment(0, 1), ...fragment(10, 2)]);
  });

  test('copy-protected audio is refused', async () => {
    const { MediaSource, ask } = hiddenFrame();
    new MediaSource(100).addSourceBuffer(AAC).appendBuffer(new Uint8Array([...initOf('enca'), ...fragment(0), ...fragment(10)]));
    assert.match((await ask(0, 16)).error, /copy-protected/);
  });

  test('only the page around it is answered', async () => {
    const { ask } = hiddenFrame();
    assert.equal(await ask(0, 16, { source: {} }), undefined);
    assert.equal(await ask(0, 16, { origin: 'https://example.com' }), undefined);
  });
});

// youtube-page.js on the page that is being watched. `page` is what YouTube has loaded
// for it, which arrives after the player has the video.
function watchedPage({ details, category = 'Music', page } = {}) {
  let receive;
  const answers = [];
  const window = { name: '', addEventListener: (_type, fn) => (receive = fn), postMessage: (msg) => answers.push(msg) };
  window.parent = window;
  const player = { getPlayerResponse: () => ({ videoDetails: details, microformat: { playerMicroformatRenderer: { category } } }) };
  const manager = { getCurrentData: () => page };
  const querySelector = (selector) => (selector === '#movie_player' ? player : selector === 'ytd-page-manager' ? manager : null);
  run(readWebext('youtube-page.js'), { window, location: { origin: ORIGIN }, document: { querySelector } });
  receive({ source: window, data: { tracklister: 'video?', id: 'q' } });
  return { video: answers.pop().video };
}
// What YouTube has for a page: the cards under "Music" in the description, among others.
const pageData = (videoId, ...lists) => ({
  playerResponse: { videoDetails: { videoId } },
  response: {
    engagementPanels: [
      { engagementPanelSectionListRenderer: { content: { structuredDescriptionContentRenderer: { items: lists.map((cards) => ({ horizontalCardListRenderer: { cards } })) } } } },
    ],
  },
});
const song = (title, subtitle = 'Artist') => ({ videoAttributeViewModel: { title, subtitle } });

describe('the video being watched', () => {
  const details = { videoId: 'abc', title: 'A set', lengthSeconds: '3600', shortDescription: '0:00 A - B' };

  test('is described with what YouTube knows about it', () => {
    const page = pageData('abc', [song('One'), song('Two'), song('Two'), song('Two', 'Someone else')], [{ videoViewModel: {} }, song('Three')]);
    assert.deepEqual(watchedPage({ details, page }).video, {
      id: 'abc', title: 'A set', seconds: 3600, live: false, upcoming: false, music: true, description: '0:00 A - B', songs: 3,
    });
    assert.equal(watchedPage({ details, category: 'Comedy', page: pageData('abc') }).video.music, false);
    assert.equal(watchedPage({ details, page: pageData('abc') }).video.songs, 0);
    assert.equal(watchedPage({ details: { ...details, isLive: true }, page }).video.live, true);
    assert.equal(watchedPage({ details: { ...details, isUpcoming: true }, page }).video.upcoming, true);
  });

  test('has no songs yet while YouTube still has the page of the video before', () => {
    assert.equal(watchedPage({ details, page: pageData('previous', [song('One')]) }).video.songs, null);
    assert.equal(watchedPage({ details, page: undefined }).video.songs, null);
  });
});

// A window on which youtube-page.js answers with `video`, or with what it returns.
function pageWindow(video) {
  const listeners = new Set();
  const window = {
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
    postMessage: ({ id }) => {
      const data = { tracklister: 'video', id, video: typeof video === 'function' ? video() : video };
      for (const fn of [...listeners]) fn({ source: window, origin: ORIGIN, data });
    },
  };
  return window;
}
const onYouTube = (options = {}) => loadContent({ location: new URL(ORIGIN), window: pageWindow(null), ...options });

describe('a YouTube page', () => {
  test('is told apart by its video', async () => {
    const at = async (path) => (await onYouTube({ location: new URL(path, ORIGIN) })).site.pageKey();
    assert.equal(await at('/watch?v=abc&t=10'), 'abc');
    assert.equal(await at('/watch?list=x&v=abc'), 'abc');
    assert.equal(await at('/feed/history?v=abc'), '/feed/history');
  });

  const video = { id: 'abc', title: 'Somebody at Some Club', seconds: 3600, live: false, music: true, description: '', songs: 0 };
  const tracklist = ['Tracklist:', '00:00 Intro', '[02:10] A - One', '05:40 - 09:00 B & C – Two (D Remix)', '3. 12:00 E - Three', '1:02:03 F — Four', '1:10:00 | G - Five'].join('\n');

  test('gives a track for a set, and nothing for other videos', async () => {
    const load = async (video) => (await onYouTube({ window: pageWindow(video) })).loadVideo('abc', () => true);
    assert.deepEqual(await load({ ...video, songs: 8 }), { id: 'yt:abc', videoId: 'abc', title: video.title, duration: 3600e3 });
    assert.equal(await load(video), null);
    assert.equal(await load({ ...video, songs: 8, live: true }), null);
    assert.equal(await load({ ...video, songs: 8, upcoming: true }), null);
    assert.equal(await load({ ...video, songs: 8, id: 'previous' }), null);
  });

  test('waits for what YouTube found in the video, but not forever', async () => {
    const answers = [null, { ...video, songs: null }, { ...video, songs: null }, { ...video, songs: 8 }];
    let asked = 0;
    const api = await onYouTube({ window: pageWindow(() => answers[Math.min(asked++, answers.length - 1)]) });
    assert.equal((await api.loadVideo('abc', () => true)).videoId, 'abc');
    assert.equal(asked, 4);

    const unknown = await onYouTube({ window: pageWindow({ ...video, songs: null, description: tracklist }) });
    assert.equal((await unknown.loadVideo('abc', () => true)).videoId, 'abc');
  });

  test('is a set when YouTube found a few songs in it', async () => {
    const { isSet } = await onYouTube();
    assert.equal(isSet({ ...video, music: false, songs: 3 }), true);
    assert.equal(isSet({ ...video, songs: 2 }), false);
    assert.equal(isSet({ ...video, songs: 8, seconds: 500 }), false);
  });

  test('is a set when its description has a tracklist with times', async () => {
    const { isSet, timedSongs } = await onYouTube();
    assert.equal(timedSongs(tracklist), 5);
    assert.equal(isSet({ ...video, music: false, description: tracklist }), true);
    const chapters = ['0:00 - Introduction', '1:52 - Nietzsche and music', '12:53 - His approach with artists', '20:00 Fuel', '25:10 The end - at last', 'Camera - Sony', 'Lights - Aputure', 'Sound - Rode', 'Edit - Final Cut', 'Music - Epidemic'].join('\n');
    assert.equal(timedSongs(chapters), 1);
    assert.equal(isSet({ ...video, description: chapters }), false);
    assert.equal(timedSongs(undefined), 0);
  });

  test('is a set when it is long music that is called a mix or a set', async () => {
    const { isSet } = await onYouTube();
    const called = (title, more) => isSet({ ...video, title, ...more });
    assert.equal(called('Melodic Techno Mix 2026'), true);
    assert.equal(called('Someone B2B Someone - Full Set'), true);
    assert.equal(called('DJ-SET at the lake'), true);
    assert.equal(called('lofi mix', { music: false, songs: 1 }), true);
    assert.equal(called('Sunset in the mountains'), false);
    assert.equal(called('Remixing a classic'), false);
    assert.equal(called('How to mix concrete', { music: false }), false);
    assert.equal(called('A Song (Extended Mix)', { seconds: 1500 }), false);
    assert.equal(called('Relaxing Sleep Music', { seconds: 36000 }), false);
  });

  test('is sampled from beginning to end', async () => {
    const api = await onYouTube();
    const pl = await api.openAudio({ videoId: 'abc', duration: 125e3 });
    assert.equal(pl.duration, 125);
    assert.deepEqual(pl.segments.at(-1), { start: 120, duration: 5 });
    assert.deepEqual(api.planSamples(pl).map((i) => pl.segments[i].start), [10, 40, 70, 100]);
  });

  test('has the panel first in the sidebar, or above the other videos in a narrow window', async () => {
    const node = (width, extra) => ({ getBoundingClientRect: () => ({ width }), ...extra });
    const place = async (sidebar, related) => {
      const querySelector = (s) => (s.endsWith('#secondary-inner') ? sidebar : s.endsWith('#related') ? related : null);
      return (await onYouTube({ document: { cookie: '', querySelector, querySelectorAll: () => [] } })).topOfSidebar();
    };
    const related = node(400, { parentNode: 'below' });
    const wide = node(400, { firstElementChild: 'panels', contains: () => true });
    assert.deepEqual(await place(wide, related), [wide, 'panels']);
    assert.deepEqual(await place(node(0, { contains: () => false }), related), ['below', related]);
    assert.equal(await place(null, null), null);
  });

  test('puts the panel back on top when YouTube rearranges the sidebar, but not forever', async () => {
    const sidebar = {
      children: [{ name: 'panels' }, { name: 'related' }],
      getBoundingClientRect: () => ({ width: 400 }),
      contains: () => true,
      get firstElementChild() {
        return this.children[0];
      },
      insertBefore(node, before) {
        this.children = this.children.filter((x) => x !== node);
        this.children.splice(this.children.indexOf(before), 0, node);
        node.parentNode = this;
      },
    };
    const querySelector = (s) => (s.endsWith('#secondary-inner') ? sidebar : null);
    const document = { cookie: '', querySelector, querySelectorAll: () => [], documentElement: { hasAttribute: () => true } };
    const { site } = await onYouTube({ document });
    const host = { style: {}, get nextElementSibling() { return sidebar.children[sidebar.children.indexOf(this) + 1]; } };
    const { settle } = site.layOut({ host, root: { append() {} }, els: { panel: { classList: { toggle() {} } }, body: {} } });
    settle();
    assert.equal(sidebar.children[0], host);
    let restored = 0;
    for (let i = 0; i < 20; i++) {
      sidebar.children = [...sidebar.children.filter((x) => x !== host), host];
      settle();
      if (sidebar.children[0] === host) restored += 1;
    }
    assert.equal(restored, 10);
  });
});

test('both sites have everything that content.js calls', async () => {
  const needed = ['pageKey', 'loadTrack', 'openAudio', 'seek', 'position', 'layOut'];
  for (const { site } of [await loadContent(), await onYouTube()]) {
    for (const name of needed) assert.equal(typeof site[name], 'function', name);
    assert.equal(typeof site.STYLE, 'string');
  }
});
