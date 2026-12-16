// Loads the extension's scripts, unmodified on disk, with fake browser globals.
import { readFileSync } from 'node:fs';

const webext = new URL('../../webext/', import.meta.url);
export const readWebext = (name) => readFileSync(new URL(name, webext), 'utf8');
export const fixtures = JSON.parse(readFileSync(new URL('../fixtures/tracklist.json', import.meta.url), 'utf8'));

// Runs `source` with `globals` shadowing the real ones.
export function run(source, globals) {
  new Function(...Object.keys(globals), source)(...Object.values(globals));
}

// An in-memory browser.storage.local.
export function fakeStorage(initial = {}) {
  const data = structuredClone(initial);
  return {
    data,
    get: async (key) => (key in data ? { [key]: structuredClone(data[key]) } : {}),
    set: async (items) => void Object.assign(data, structuredClone(items)),
    remove: async (key) => void delete data[key],
  };
}

const EXPORTS = [
  'CFG', 'prefs', 'ui', 'fmtTime', 'looksLikeTrackPath', 'getCookie', 'loadHydration', 'clientIdFromPage',
  'pickTranscoding', 'parsePlaylist', 'resolvePlaylist', 'planSamples', 'sliceFor', 'buildTracklist', 'listedSongs', 'isListedAs', 'namesFor', 'findCover', 'loadPrefs',
  'SERVICE_IDS', 'songLink', 'serviceLinks', 'trackPath', 'samePath', 'isLoadedInPlayer', 'playerPosition',
  'heroButton', 'pageCover', 'standInPlace', 'turnPage', 'seekTo', 'toText', 'scan', 'onPage', 'linkifyTimestamps',
];

// Everything content.js declares is private to its closure, so a line that
// hands the functions over is added to the end of the closure here.
export async function loadContent({ storage = fakeStorage(), sendMessage, ...overrides } = {}) {
  const source = readWebext('content.js');
  const end = source.lastIndexOf('})();');
  if (end < 0) throw new Error('content.js no longer ends with "})();"');
  let api;
  const globals = {
    globalThis: { browser: { storage: { local: storage }, runtime: { sendMessage } } },
    document: { cookie: '', querySelector: () => null, querySelectorAll: () => [] },
    location: new URL('https://soundcloud.com/'),
    window: {},
    performance: { getEntriesByType: () => [] },
    navigator: {},
    fetch: async (url) => {
      throw new Error(`Unexpected request: ${url}`);
    },
    // The page's polling loops are not wanted here, and waits need not be real.
    setInterval: () => 0,
    setTimeout: (fn) => setTimeout(fn, 0),
    MouseEvent: class {
      constructor(type, init) {
        Object.assign(this, init, { type });
      }
    },
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    ...overrides,
    __export: (x) => (api = x),
  };
  const hook = `__export({ ${EXPORTS.join(', ')}, setCurrent: (c) => (current = c) });`;
  run(source.slice(0, end) + hook + source.slice(end), globals);
  await new Promise((r) => setImmediate(r)); // let the start-up code finish
  return api;
}

export const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
  json: async () => body,
});
