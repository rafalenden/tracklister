import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fakeStorage, loadContent, readWebext, response, run } from './load.mjs';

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
// Ten seconds from `start`: 500 frames of 20 ms. `mark` is the sound, and `number`
// which piece of the file it says it is.
const fragment = (start, mark = start, number = 1) => [
  ...box('moof', box('mfhd', u32(0, number)), box('traf', box('tfhd', u32(0, 1)), box('tfdt', u32(0, start * RATE)), box('trun', u32(0, 500)))),
  ...box('mdat', [mark, mark, mark]),
];

// youtube-page.js in its hidden frame, with a pretend player.
function hiddenFrame({ length = 100, loads, restarts } = {}) {
  let receive;
  let clock = 1e6; // goes on with every wait, so that waiting takes no time here
  const replies = [];
  const said = []; // what it tells unasked: that it is there, and what it waits for
  const parent = { postMessage: (msg) => (msg.tracklister === 'audio' ? replies : said).push(msg) };
  const window = { name: 'tracklister-audio', parent, addEventListener: (_type, fn) => (receive = fn) };
  class HTMLMediaElement {
    play() {
      return Promise.resolve('played');
    }
  }
  class SourceBuffer {
    timestampOffset = 0;
    addEventListener() {}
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
  const ownJSON = { parse: JSON.parse };
  class Response {
    constructor(text) {
      this.text = text;
    }
    async json() {
      return JSON.parse(this.text);
    }
  }
  const seeks = [];
  const state = { ad: false, hidden: false };
  const player = {
    classList: { contains: (name) => name === 'ad-showing' && state.ad },
    getPlayerResponse: () => ({ videoDetails: { videoId: 'abc', lengthSeconds: String(length) } }),
    seekTo: (sec) => {
      seeks.push(sec);
      loads?.(sec);
    },
    loadVideoById: (what) => restarts(what),
  };
  run(readWebext('recorder.js') + readWebext('hidden-page.js') + readWebext('youtube-page.js'), {
    window,
    HTMLMediaElement,
    SourceBuffer,
    location: { origin: ORIGIN },
    document: { querySelector: () => player, get hidden() { return state.hidden; } },
    JSON: ownJSON,
    Response,
    setTimeout: (fn, ms = 0) => {
      clock += ms;
      return setTimeout(fn, 0);
    },
    Date: { now: () => clock },
  });
  const ask = async (from, to, event = {}, rounds = 50) => {
    receive({ source: parent, origin: ORIGIN, data: { tracklister: 'audio?', id: 'x', video: 'abc', from, to, length }, ...event });
    for (let i = 0; i < rounds && !replies.length; i++) await pause();
    return replies.pop();
  };
  return { window, JSON: ownJSON, Response, HTMLMediaElement, MediaSource, state, seeks, ask, said };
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

  test('the player never hears of ads, whichever way it is told about a video', async () => {
    const { window, JSON: own, Response } = hiddenFrame();
    const about = { videoDetails: { videoId: 'abc' }, streamingData: {} };
    const told = JSON.stringify({ ...about, adPlacements: [{}], playerAds: [{}], adSlots: [{}], adBreakHeartbeatParams: 'x' });
    window.ytInitialPlayerResponse = JSON.parse(told);
    assert.deepEqual(window.ytInitialPlayerResponse, about);
    assert.deepEqual(own.parse(told), about);
    assert.deepEqual(own.parse(`{ "playerResponse": ${told} }`), { playerResponse: about });
    assert.deepEqual(await new Response(told).json(), about);
    // Everything else is as it was.
    for (const other of ['null', '"text"', '[1]', '{"adPlacements":true}']) assert.deepEqual(own.parse(other), JSON.parse(other));
    assert.equal(own.parse('{"a":1}', (key, value) => (key === 'a' ? 2 : value)).a, 2);
  });

  test('the video that is being watched keeps its ads', () => {
    const { parse } = JSON;
    watchedPage();
    assert.equal(JSON.parse, parse);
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

  test('only what is still missing is asked for', async () => {
    let buffer;
    const { MediaSource, ask, seeks } = hiddenFrame({ loads: () => buffer.appendBuffer(new Uint8Array(fragment(60)).buffer) });
    buffer = new MediaSource(100).addSourceBuffer(AAC);
    buffer.appendBuffer(new Uint8Array([...initOf(), ...fragment(50)]));
    assert.equal((await ask(52, 68)).start, 50);
    assert.deepEqual(seeks, [60]);
  });

  test('a player that no longer loads anything is started anew', async () => {
    let buffer;
    const started = [];
    const { MediaSource, ask, seeks } = hiddenFrame({
      restarts: (what) => {
        started.push(what);
        buffer.appendBuffer(new Uint8Array([...fragment(50), ...fragment(60)]).buffer);
      },
    });
    buffer = new MediaSource(100).addSourceBuffer(AAC);
    buffer.appendBuffer(new Uint8Array(initOf()));
    assert.equal((await ask(50, 66, {}, 1000))?.start, 50);
    assert.deepEqual(seeks, [50, 50]);
    assert.deepEqual(started, [{ videoId: 'abc', startSeconds: 50 }]);
  });

  // Has the player show an ad, or not, for a number of looks at it, which are 50 ms apart.
  const during = (state, looks, ad, then) => {
    let left = looks;
    const look = () => {
      if (left-- > 0) return ad;
      then?.();
      then = null;
      return false;
    };
    Object.defineProperty(state, 'ad', { configurable: true, get: look });
  };

  test('a player that YouTube has wait for 20 seconds is not started anew', async () => {
    let buffer;
    const started = [];
    const { MediaSource, ask, state } = hiddenFrame({ restarts: (what) => started.push(what) });
    buffer = new MediaSource(100).addSourceBuffer(AAC);
    buffer.appendBuffer(new Uint8Array(initOf()));
    during(state, 400, false, () => buffer.appendBuffer(new Uint8Array([...fragment(50), ...fragment(60)]).buffer));
    assert.equal((await ask(50, 66, {}, 2000))?.start, 50);
    assert.deepEqual(started, []);
  });

  test('a player that was started anew gets the time that it needs', async () => {
    let buffer;
    const started = [];
    const { MediaSource, ask, state } = hiddenFrame({
      restarts: (what) => {
        started.push(what);
        // Six seconds until the audio is there.
        during(state, 120, false, () => buffer.appendBuffer(new Uint8Array([...fragment(50), ...fragment(60)]).buffer));
      },
    });
    buffer = new MediaSource(100).addSourceBuffer(AAC);
    buffer.appendBuffer(new Uint8Array(initOf()));
    assert.equal((await ask(50, 66, {}, 2000))?.start, 50);
    assert.equal(started.length, 1);
  });

  test('an ad that comes with a new start is waited for, and does not bring another start', async () => {
    let buffer;
    const started = [];
    const { MediaSource, ask, state } = hiddenFrame({
      loads: () => started.length && buffer.appendBuffer(new Uint8Array([...fragment(50), ...fragment(60)]).buffer),
      restarts: (what) => {
        started.push(what);
        during(state, 200, true); // ten seconds
      },
    });
    buffer = new MediaSource(100).addSourceBuffer(AAC);
    buffer.appendBuffer(new Uint8Array(initOf()));
    // The audio comes once the ad has passed, as the player goes on with what it was told.
    during(state, 0, false);
    const answer = ask(50, 66, {}, 6000);
    for (let i = 0; i < 6000 && !started.length; i++) await pause();
    during(state, 200, true, () => buffer.appendBuffer(new Uint8Array([...fragment(50), ...fragment(60)]).buffer));
    assert.equal((await answer)?.start, 50);
    assert.equal(started.length, 1);
  });

  test('a video that never loads is given up, also when it is started anew', async () => {
    const started = [];
    const { ask, state } = hiddenFrame({
      restarts: (what) => {
        started.push(what);
        during(state, 200, true); // an ad every time
      },
    });
    assert.match((await ask(50, 66, {}, 8000))?.error ?? 'still waiting', /did not load the audio/);
    assert.equal(started.length, 2);
  });

  test('a tab that was opened in the background waits until it is looked at', async () => {
    let buffer;
    const { MediaSource, ask, seeks, state } = hiddenFrame({
      loads: () => buffer.appendBuffer(new Uint8Array([...initOf(), ...fragment(50), ...fragment(60)]).buffer),
    });
    buffer = new MediaSource(100).addSourceBuffer(AAC);
    state.hidden = true;
    // Several minutes, far beyond its patience.
    assert.equal(await ask(50, 66, {}, 4000), undefined);
    assert.deepEqual(seeks, []);
    state.hidden = false;
    await pause(5);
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

  test('says that it is there, and what the audio waits for', async () => {
    let buffer;
    const { MediaSource, ask, said, state } = hiddenFrame({
      loads: () => buffer.appendBuffer(new Uint8Array([...fragment(50), ...fragment(60)]).buffer),
    });
    assert.deepEqual(said, [{ tracklister: 'frame' }]);
    buffer = new MediaSource(100).addSourceBuffer(AAC);
    buffer.appendBuffer(new Uint8Array(initOf()));
    state.ad = true;
    const answer = ask(50, 66);
    await pause(5);
    state.ad = false;
    await answer;
    assert.deepEqual(said.slice(1).map((msg) => msg.what), ['ad', 'audio']);
    // Not again for the next piece, which waits for the same.
    await ask(50, 66);
    assert.equal(said.length, 3);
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
// for it, which arrives after the player has the video. `state` can be changed
// afterwards: { at, ad, over } is where the player is and what it shows.
function watchedPage({ details, category = 'Music', page } = {}) {
  let receive;
  const answers = [];
  const window = { name: '', addEventListener: (_type, fn) => (receive = fn), postMessage: (msg) => answers.push(msg) };
  window.parent = window;
  class SourceBuffer {
    timestampOffset = 0;
    addEventListener() {}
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
  const state = { at: 0, ad: false, over: false };
  const player = {
    getPlayerResponse: () => ({ videoDetails: details, microformat: { playerMicroformatRenderer: { category } } }),
    getPlayerState: () => (state.over ? 0 : 1),
    classList: { contains: (name) => name === 'ad-showing' && state.ad },
    querySelector: () => ({ currentTime: state.at }),
  };
  const manager = { getCurrentData: () => page };
  const querySelector = (selector) => (selector === '#movie_player' ? player : selector === 'ytd-page-manager' ? manager : null);
  run(readWebext('recorder.js') + readWebext('hidden-page.js') + readWebext('youtube-page.js'), { window, SourceBuffer, location: { origin: ORIGIN }, document: { querySelector } });
  const ask = (data) => {
    receive({ source: window, data: { id: 'q', ...data } });
    return answers.pop();
  };
  // The player's buffer for audio in a format, in a media source of its own.
  const audio = (type = 'audio/mp4; codecs="mp4a.40.2"') => {
    const source = new MediaSource();
    return { source, buffer: source.addSourceBuffer(type) };
  };
  const heard = (seconds = 16) => ask({ tracklister: 'live?', video: details.videoId, seconds });
  return { video: ask({ tracklister: 'video?' }).video, state, ask, audio, heard };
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
  const details = { videoId: 'abc', title: 'A set', lengthSeconds: '3600', shortDescription: '0:00 A - B', author: 'Someone' };

  test('is described with what YouTube knows about it', () => {
    const page = pageData('abc', [song('One'), song('Two'), song('Two'), song('Two', 'Someone else')], [{ videoViewModel: {} }, song('Three')]);
    assert.deepEqual(watchedPage({ details, page }).video, {
      id: 'abc', title: 'A set', seconds: 3600, live: false, upcoming: false, music: true, description: '0:00 A - B', channel: 'Someone', songs: 3,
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

describe('a live stream being watched', () => {
  const details = { videoId: 'abc', title: 'A station', lengthSeconds: '0', isLive: true };
  // In a live stream every piece is a file of its own: it repeats the start of the
  // file and says that it is the first piece.
  const piece = (start) => new Uint8Array([...initOf(), ...fragment(start)]);
  const add = (buffer, start) => buffer.appendBuffer(piece(start));
  const playing = (...starts) => {
    const page = watchedPage({ details });
    const { buffer, source } = page.audio();
    for (const start of starts) add(buffer, start);
    return { ...page, buffer, source };
  };

  test('hands over what was just heard, as a file that plays by itself', () => {
    const { state, heard } = playing(100, 110, 120, 130);
    state.at = 128;
    const { tracklister, id, from, start, at, data } = heard(16);
    assert.deepEqual({ tracklister, id, from, start, at }, { tracklister: 'live', id: 'q', from: 112, start: 110, at: 128 });
    // In the file the pieces are numbered.
    assert.deepEqual([...new Uint8Array(data)], [...initOf(), ...fragment(110, 110, 1), ...fragment(120, 120, 2)]);
  });

  test('has nothing while too little was heard, during an ad, or for another video', () => {
    const { state, heard, ask } = playing(100, 110, 120);
    state.at = 105;
    assert.equal(heard().data, undefined);
    state.at = 128;
    assert.ok(heard().data);
    assert.equal(ask({ tracklister: 'live?', video: 'other', seconds: 16 }).data, undefined);
    state.ad = true;
    assert.equal(heard().data, undefined);
  });

  test('does not take a gap for sound', () => {
    const { state, heard } = playing(100, 120);
    state.at = 128;
    assert.equal(heard().data, undefined);
  });

  test('keeps only the last minutes', () => {
    const { state, heard } = playing(...Array.from({ length: 60 }, (_, i) => i * 10));
    state.at = 100;
    assert.equal(heard().data, undefined);
    state.at = 590;
    assert.ok(heard().data);
  });

  test('leaves out what the player is done with, such as an ad', () => {
    const { state, heard, source, audio } = playing(100, 110, 120);
    state.at = 128;
    source.readyState = 'closed';
    assert.equal(heard().data, undefined);
    const next = audio();
    for (const start of [100, 110, 120]) add(next.buffer, start);
    assert.ok(heard().data);
  });

  test('says when the stream is over', () => {
    const { state, heard } = playing(100, 110, 120);
    state.over = true;
    assert.equal(heard().ended, true);
  });

  test('says when the sound is in a format that cannot be read', () => {
    const page = watchedPage({ details });
    page.audio('audio/webm; codecs="opus"').buffer.appendBuffer(new Uint8Array([1, 2, 3]));
    page.state.at = 128;
    assert.match(page.heard().error, /cannot be analysed/);
  });

  test('records nothing of a video that is not live', () => {
    const page = watchedPage({ details: { ...details, isLive: false, lengthSeconds: '3600' } });
    const { buffer } = page.audio();
    for (const start of [100, 110, 120]) add(buffer, start);
    page.state.at = 128;
    assert.deepEqual(page.heard(), { tracklister: 'live', id: 'q', data: undefined });
  });
});

// A window on which youtube-page.js answers with `video`, or with what it returns. When
// asked about a live stream it answers with what `heard` returns.
function pageWindow(video, heard = () => ({})) {
  const listeners = new Set();
  const window = {
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
    postMessage: ({ tracklister, id, ...asked }) => {
      const data =
        tracklister === 'live?'
          ? { tracklister: 'live', id, ...heard(asked) }
          : { tracklister: 'video', id, video: typeof video === 'function' ? video() : video };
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

  const video = { id: 'abc', title: 'Somebody at Some Club', seconds: 3600, live: false, music: true, description: '', channel: 'Somebody', songs: 0 };
  const tracklist = ['Tracklist:', '00:00 Intro', '[02:10] A - One', '05:40 - 09:00 B & C – Two (D Remix)', '3. 12:00 E - Three', '1:02:03 F — Four', '1:10:00 | G - Five'].join('\n');

  test('gives a track for a set, and nothing for other videos', async () => {
    const load = async (video) => (await onYouTube({ window: pageWindow(video) })).loadVideo('abc', () => true);
    assert.deepEqual(await load({ ...video, songs: 8 }), { id: 'yt:abc', videoId: 'abc', title: video.title, duration: 3600e3 });
    assert.equal(await load(video), null);
    assert.equal(await load({ ...video, songs: 8, id: 'previous' }), null);
  });

  test('gives a live stream as a track of its own, if it is music', async () => {
    const load = async (video) => (await onYouTube({ window: pageWindow(video) })).loadVideo('abc', () => true);
    const stream = { ...video, seconds: 0, live: true };
    assert.deepEqual(await load(stream), { id: 'yt:abc:live', videoId: 'abc', title: video.title, live: true });
    assert.equal(await load({ ...stream, music: false, title: 'Tennis live: set 3' }), null);
    assert.equal(await load({ ...stream, live: false, upcoming: true }), null);
  });

  test('takes what was listened to as a live stream for a set afterwards', async () => {
    const storage = fakeStorage({ 'tl1:yt:abc:live': { v: 5, live: true, samples: [] } });
    const load = async (id, options) => (await onYouTube({ window: pageWindow({ ...video, id }), ...options })).loadVideo(id, () => true);
    assert.deepEqual(await load('abc', { storage }), { id: 'yt:abc', videoId: 'abc', title: video.title, duration: 3600e3 });
    assert.equal(await load('other', { storage }), null);
    assert.equal(await load('abc'), null);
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

  test('has the panel under the chat on a live stream', async () => {
    const chat = { name: 'chat', height: 500 };
    const sidebar = {
      children: [{ name: 'panels' }, chat, { name: 'related' }],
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
    const after = (node) => sidebar.children[sidebar.children.indexOf(node) + 1];
    Object.assign(chat, { parentNode: sidebar, getBoundingClientRect: () => ({ height: chat.height }), get nextElementSibling() { return after(chat); } });
    const querySelector = (s) => (s.endsWith('#secondary-inner') ? sidebar : s.endsWith('#chat-container') ? chat : null);
    const document = { cookie: '', querySelector, querySelectorAll: () => [], documentElement: { hasAttribute: () => true } };
    const host = { style: {}, get nextElementSibling() { return sidebar.children.includes(host) ? after(host) : null; } };
    const names = () => sidebar.children.map((x) => (x === host ? 'tracklist' : x.name));
    const lay = async (video) => {
      sidebar.children = sidebar.children.filter((x) => x !== host);
      delete host.parentNode;
      const api = await onYouTube({ document, window: pageWindow(video) });
      await api.loadVideo('abc', () => true);
      const { settle } = api.site.layOut({ host, root: { append() {} }, els: { panel: { classList: { toggle() {} } }, body: {} } });
      settle();
      settle();
      return names();
    };
    assert.deepEqual(await lay({ ...video, seconds: 0, live: true }), ['panels', 'chat', 'tracklist', 'related']);
    assert.deepEqual(await lay({ ...video, songs: 8 }), ['tracklist', 'panels', 'chat', 'related']);
    // A stream without a chat has it on top like any video.
    chat.height = 0;
    assert.deepEqual(await lay({ ...video, seconds: 0, live: true }), ['tracklist', 'panels', 'chat', 'related']);
  });

  test('is a set when YouTube found a few songs in it', async () => {
    const { isSet } = await onYouTube();
    assert.equal(isSet({ ...video, music: false, songs: 3 }), true);
    assert.equal(isSet({ ...video, songs: 8, seconds: 500 }), false);
    // Two are enough in a long video, where they cannot be one song in two versions.
    assert.equal(isSet({ ...video, music: false, songs: 2 }), true);
    assert.equal(isSet({ ...video, songs: 2, seconds: 1500 }), false);
    assert.equal(isSet({ ...video, songs: 1 }), false);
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

  test('is a set when it is long music from those who mostly show sets', async () => {
    const { isSet } = await onYouTube();
    const from = (title, channel, more) => isSet({ ...video, title, channel, ...more });
    assert.equal(from('MÉTARAPH | Boiler Room: Tbilisi', 'Boiler Room'), true);
    assert.equal(from('Somebody at Some Club', 'HÖR BERLIN'), true);
    assert.equal(from('Somebody | Boiler Room x Somewhere', 'Somebody'), true);
    assert.equal(from('Somebody for Cercle', 'Somebody'), true);
    assert.equal(from('Somebody at Some Club', 'Somebody'), false);
    assert.equal(from('The boiler in my room', 'Plumbing'), false);
    assert.equal(from('Boiler room tour', 'Boiler Room', { music: false }), false);
    assert.equal(from('Somebody | Boiler Room: Somewhere (Highlights)', 'Boiler Room', { seconds: 900 }), false);
    assert.equal(from('Somebody at Some Club', undefined), false);
  });

  test('hands over what was just heard of a live stream, once', async () => {
    const pieces = [{}, { from: 112, start: 110, at: 128, data: new Uint8Array([1, 2, 3]).buffer }];
    const asked = [];
    const { site } = await onYouTube({ window: pageWindow(null, (question) => (asked.push(question), pieces[0])) });
    const track = { videoId: 'abc', live: true };
    assert.equal(await site.hear(track), null);
    assert.deepEqual(asked[0], { video: 'abc', seconds: 16 });
    pieces.shift();
    const before = Date.now() / 1000;
    const { time, ...slice } = await site.hear(track);
    assert.deepEqual(slice, { audio: 'AQID', skip: 2, ext: 'mp4' });
    // It began 16 seconds ago.
    assert.ok(time >= before - 16 && time <= Date.now() / 1000 - 16);
    // While the player stands still, as when it is paused, there is nothing new.
    assert.equal(await site.hear(track), null);
    pieces[0] = { ...pieces[0], from: 142, start: 140, at: 158 };
    assert.equal((await site.hear(track)).skip, 2);
  });

  test('says when a live stream is over or cannot be read', async () => {
    const hearing = async (answer) => (await onYouTube({ window: pageWindow(null, () => answer) })).site.hear({ videoId: 'abc' });
    assert.deepEqual(await hearing({ ended: true }), { ended: true });
    await assert.rejects(hearing({ error: 'No good.' }), /No good/);
  });

  test('finds the video that a live stream has become', async () => {
    const page = (details) => `<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"abc","title":"A \\"great\\" set","lengthSeconds":${details},"keywords":[]}};</script>{"videoDetails":{"videoId":"other","title":"x","lengthSeconds":"99"}`;
    const requests = [];
    const recordingOf = async (details) => {
      const fetch = async (url) => (requests.push(url), response(page(details)));
      return (await onYouTube({ fetch })).site.recordingOf({ videoId: 'abc', title: 'A station', live: true });
    };
    assert.deepEqual(await recordingOf('"7200"'), { id: 'yt:abc', videoId: 'abc', title: 'A station', duration: 7200e3 });
    assert.deepEqual(requests, ['/watch?v=abc']);
    assert.equal(await recordingOf('"0","isLive":true'), null);
    assert.equal(await recordingOf('"7200","isLive":true'), null);
    assert.equal(await recordingOf('"0"'), null);
  });

  test('is sampled from beginning to end', async () => {
    const api = await onYouTube();
    const pl = await api.openAudio({ videoId: 'abc', duration: 125e3 });
    assert.equal(pl.duration, 125);
    assert.deepEqual(pl.segments.at(-1), { start: 120, duration: 5 });
    assert.deepEqual(api.planSamples(pl).map((i) => pl.segments[i].start), [10, 40, 70, 100]);
  });

  test('asks the hidden player as soon as it is there, and says what the audio waits for', async () => {
    const listeners = new Set();
    const window = { addEventListener: (_type, fn) => listeners.add(fn), removeEventListener: (_type, fn) => listeners.delete(fn), postMessage() {} };
    const asked = [];
    const inFrame = { postMessage: (msg) => asked.push(msg) };
    const frame = { style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, remove() {}, contentWindow: inFrame };
    const document = { cookie: '', querySelector: () => null, querySelectorAll: () => [], createElement: () => frame, body: { append() {} } };
    let now = 0;
    const api = await loadContent({ location: new URL(ORIGIN), window, document, Date: { now: () => now }, setTimeout: () => 0 });
    const tell = (data, source = inFrame) => {
      for (const fn of [...listeners]) fn({ origin: ORIGIN, source, data });
    };
    const { waitingFor } = api.site;
    assert.equal(waitingFor(), null);

    const audio = api.hiddenPlayer.load({ video: 'abc', from: 0, to: 16, length: 100 });
    assert.equal(waitingFor(), null);
    now = 1500;
    assert.equal(waitingFor(), 'opening the video');
    // Nothing is asked before the script in the frame is there, whoever says so.
    tell({ tracklister: 'frame' }, {});
    assert.equal(asked.length, 0);
    tell({ tracklister: 'frame' });
    assert.deepEqual(asked.map((msg) => [msg.tracklister, msg.video, msg.from]), [['audio?', 'abc', 0]]);

    tell({ tracklister: 'waiting', what: 'ad' });
    assert.equal(waitingFor(), 'waiting for an ad to pass');
    tell({ tracklister: 'waiting', what: 'audio' });
    assert.equal(waitingFor(), null);
    now = 6000;
    assert.equal(waitingFor(), 'loading the audio');
    tell({ tracklister: 'waiting', what: 'ad' }, {});
    assert.equal(waitingFor(), 'loading the audio');

    // Should the page in the frame start anew, it is asked again.
    tell({ tracklister: 'frame' });
    assert.equal(asked.length, 2);
    tell({ tracklister: 'audio', id: asked[0].id, start: 0, data: new ArrayBuffer(1) });
    assert.equal((await audio).start, 0);
    assert.equal(waitingFor(), null);
  });

  test('gives up on the audio at once when the scan is stopped', async () => {
    const window = { addEventListener() {}, removeEventListener() {}, postMessage() {} };
    const frames = [];
    const createElement = () => {
      const frame = { style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, remove: () => (frame.removed = true) };
      frames.push(frame);
      return frame;
    };
    const document = { cookie: '', querySelector: () => null, querySelectorAll: () => [], createElement, body: { append() {} } };
    const api = await loadContent({ location: new URL(ORIGIN), window, document, setTimeout: () => 0 });
    const request = { video: 'abc', from: 0, to: 16, length: 100 };
    const audio = [api.hiddenPlayer.load(request), api.hiddenPlayer.load(request)];
    assert.equal(frames.length, 1);
    api.site.closeAudio();
    for (const one of audio) await assert.rejects(one, /stopped/);
    assert.equal(frames[0].removed, true);
    assert.equal(api.site.waitingFor(), null);
    // Continue opens it again.
    api.hiddenPlayer.load(request);
    assert.equal(frames.length, 2);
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

  test('has the panel in the sidebar when only the other videos are below the video', async () => {
    const place = async (visible, twoColumns) => {
      const sidebar = {
        firstElementChild: 'playlist', contains: () => false,
        getBoundingClientRect: () => ({ width: 400 }), checkVisibility: () => visible,
      };
      const related = { parentNode: 'below', getBoundingClientRect: () => ({ width: 900 }) };
      const querySelector = (s) =>
        s.endsWith('#secondary-inner') ? sidebar : s.endsWith('#related') ? related : s.endsWith('[is-two-columns_]') && twoColumns ? {} : null;
      const [parent] = (await onYouTube({ document: { cookie: '', querySelector, querySelectorAll: () => [] } })).topOfSidebar();
      return parent === sidebar ? 'sidebar' : parent;
    };
    assert.equal(await place(true, true), 'sidebar');
    // Nothing is open in it.
    assert.equal(await place(false, true), 'below');
    // A narrow window.
    assert.equal(await place(true, false), 'below');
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

test('all sites have everything that content.js calls', async () => {
  const needed = ['pageKey', 'loadTrack', 'openAudio', 'seek', 'position', 'layOut'];
  for (const { site } of [await loadContent(), await onYouTube(), await loadContent({ location: new URL('https://www.mixcloud.com/'), window: { addEventListener() {} } })]) {
    for (const name of needed) assert.equal(typeof site[name], 'function', name);
    assert.equal(typeof site.STYLE, 'string');
  }
  // Only YouTube gives live tracks, which need these.
  for (const name of ['hear', 'recordingOf']) assert.equal(typeof (await onYouTube()).site[name], 'function', name);
});

describe('a jump to another place in the video', () => {
  test('goes on playing from there, and shows the bar of the player', async () => {
    const events = [];
    const video = { readyState: 4, currentTime: 0, play: async () => void events.push('play') };
    const player = {
      getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 400 }),
      dispatchEvent: ({ type, clientX, clientY }) => events.push([type, clientX, clientY, video.currentTime]),
    };
    const document = {
      cookie: '', querySelectorAll: () => [],
      querySelector: (x) => ({ '#movie_player': player, '#movie_player video': video })[x] ?? null,
    };
    const { site } = await onYouTube({ document });
    assert.equal(await site.seek(300, {}, () => false), true);
    assert.equal(video.currentTime, 300);
    // Again once it plays, as it may have had to load for longer than the bar is shown. Not at the
    // same place, or YouTube would not take it for a move.
    assert.deepEqual(events, [['mousemove', 501, 250, 300], 'play', ['mousemove', 500, 250, 300]]);
  });
});

describe('the settings of the BPM line', () => {
  // `later` lets a second pass, and `shown` counts how often the bar of the player was brought up since.
  const setup = async () => {
    let waiting = new Map();
    let moves = 0;
    const player = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 400 }), dispatchEvent: () => void (moves += 1) };
    const { keepInSight } = await onYouTube({
      document: { cookie: '', querySelectorAll: () => [], querySelector: (x) => (x === '#movie_player' ? player : null) },
      setTimeout: (fn) => (waiting.set(fn, fn), fn),
      clearTimeout: (fn) => waiting.delete(fn),
    });
    waiting.clear();
    const listeners = {};
    const settings = { hovered: false, matches: (x) => x === ':hover' && settings.hovered, addEventListener: (type, fn) => (listeners[type] = fn) };
    keepInSight(settings);
    return {
      settings,
      send: (type, input) => listeners[type]({ target: { type: input } }),
      shown: () => [moves, (moves = 0)][0],
      later: () => {
        const due = [...waiting.values()];
        waiting = new Map();
        for (const fn of due) fn();
      },
    };
  };

  test('show the bar of the player when something is changed, but not before', async () => {
    const { settings, send, shown, later } = await setup();
    settings.hovered = true;
    later();
    assert.equal(shown(), 0);
    for (const input of ['radio', 'checkbox', 'color']) {
      send('input', input);
      assert.equal(shown(), 1, input);
    }
  });

  test('keep it there while the pointer is on them', async () => {
    const { settings, send, shown, later } = await setup();
    settings.hovered = true;
    send('input', 'radio');
    send('change', 'radio');
    for (let i = 0; i < 10; i++) later();
    assert.equal(shown(), 11);
    settings.hovered = false;
    for (let i = 0; i < 3; i++) later();
    assert.equal(shown(), 0);
  });

  test('keep it there while the color picker is open, which is outside of the page', async () => {
    for (const end of ['change', 'focusout']) {
      const { send, shown, later } = await setup();
      send('input', 'color');
      for (let i = 0; i < 10; i++) later();
      assert.equal(shown(), 11);
      send(end, 'color');
      for (let i = 0; i < 3; i++) later();
      assert.equal(shown(), 0, end);
    }
  });
});
