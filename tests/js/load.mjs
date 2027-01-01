// Loads the extension's scripts, unmodified on disk, with fake browser globals.
import { readFileSync } from 'node:fs';

const webext = new URL('../../webext/', import.meta.url);
export const readWebext = (name) => readFileSync(new URL(name, webext), 'utf8');
export const fixtures = JSON.parse(readFileSync(new URL('../fixtures/tracklist.json', import.meta.url), 'utf8'));

// Runs `source` with `globals` shadowing the real ones.
export function run(source, globals) {
  new Function(...Object.keys(globals), source)(...Object.values(globals));
}

// An in-memory browser.storage.local, which tells every page that uses it of what is saved.
export function fakeStorage(initial = {}) {
  const data = structuredClone(initial);
  const listeners = [];
  return {
    data,
    onChanged: { addListener: (fn) => listeners.push(fn) },
    get: async (keys) => structuredClone(Object.fromEntries([keys].flat().filter((key) => key in data).map((key) => [key, data[key]]))),
    set: async (items) => {
      Object.assign(data, structuredClone(items));
      const changes = Object.fromEntries(Object.entries(items).map(([key, newValue]) => [key, { newValue }]));
      for (const fn of listeners) fn(structuredClone(changes), 'local');
    },
    remove: async (key) => void delete data[key],
  };
}

// The functions that the tests call, by the script that has them.
const EXPORTS = {
  'soundcloud.js': [
    'looksLikeTrackPath', 'looksLikePlaylistPath', 'getCookie', 'loadHydration', 'clientIdFromPage', 'pickTranscoding', 'parsePlaylist', 'resolvePlaylist', 'sliceFor',
    'trackPath', 'samePath', 'isLoadedInPlayer', 'playerPosition', 'heroButton', 'linkifyTimestamps', 'setClientId: (id) => (clientId = id)',
  ],
  'soundcloud-panel.js': ['pageCover', 'standInPlace', 'waveform'],
  'cover-panel.js': ['turnPage'],
  'panel.js': ['keepInSight'],
  'youtube.js': ['isSet', 'timedSongs', 'loadVideo', 'openAudio', 'topOfSidebar', 'hiddenPlayer', 'waveform'],
  'mixcloud.js': ['pathOf', 'hasShow', 'pageCover', 'placeOnPage', 'waveform', 'accent'],
  'tracklist.js': ['planSamples', 'buildTracklist', 'songsHeard', 'tempoCourse', 'listedSongs', 'isListedAs', 'namesFor'],
  'settings.js': ['prefs', 'loadPrefs', 'savePrefs', 'newLink', 'SERVICE_IDS'],
  'links.js': ['songLink', 'serviceLinks', 'serviceName', 'isLink', 'toText'],
  'covers.js': ['findCover'],
  'scan.js': ['scan'],
  'live.js': ['listen'],
  'content.js': ['CFG', 'ui', 'site', 'fmtTime', 'clockTime', 'seekTo', 'showPlaying', 'onPage', 'tellOfUpdate', 'setCurrent: (track) => (current = track)'],
};
const SITES = { 'soundcloud.com': 'soundcloud.js', 'www.youtube.com': 'youtube.js', 'www.mixcloud.com': 'mixcloud.js' };

// `source` with a line of its own before the last `end`.
function insertBefore(source, end, line) {
  const at = source.lastIndexOf(end);
  if (at < 0) throw new Error(`The script no longer ends with "${end.trim()}"`);
  return `${source.slice(0, at)}\n${line}\n${source.slice(at)}`;
}

// Everything the scripts declare is private to their closures, so a line that
// hands the functions over is added to the end of each closure here. Loads what the
// manifest has for the address in `location`.
export async function loadContent({ storage = fakeStorage(), sendMessage, ...overrides } = {}) {
  const api = {};
  const globals = {
    globalThis: { browser: { storage: { local: storage, onChanged: storage.onChanged }, runtime: { sendMessage } } },
    document: { cookie: '', querySelector: () => null, querySelectorAll: () => [] },
    location: new URL('https://soundcloud.com/'),
    window: {},
    performance: { getEntriesByType: () => [], now: () => 0 },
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
    __export: (x) => Object.assign(api, x),
  };
  const manifest = JSON.parse(readWebext('manifest.json'));
  const scripts = manifest.content_scripts.find(({ js }) => js.includes(SITES[globals.location.hostname])).js;
  for (const script of scripts) {
    const names = EXPORTS[script];
    const end = script === 'content.js' ? '})();' : '\n  return {';
    run(names ? insertBefore(readWebext(script), end, `__export({ ${names.join(', ')} });`) : readWebext(script), globals);
  }
  await new Promise((r) => setImmediate(r)); // let the start-up code finish
  return api;
}

export const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
  json: async () => body,
});
