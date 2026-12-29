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
  'CFG', 'prefs', 'ui', 'site', 'fmtTime', 'planSamples', 'buildTracklist', 'songsHeard', 'tempoCourse', 'listedSongs', 'isListedAs', 'namesFor', 'findCover', 'loadPrefs',
  'SERVICE_IDS', 'songLink', 'serviceLinks', 'seekTo', 'showPlaying', 'toText', 'scan', 'listen', 'clockTime', 'onPage',
];
// The same for the script of each site.
const SITES = {
  'soundcloud.com': ['soundcloud.js', [
    'looksLikeTrackPath', 'getCookie', 'loadHydration', 'clientIdFromPage', 'pickTranscoding', 'parsePlaylist', 'resolvePlaylist', 'sliceFor',
    'trackPath', 'samePath', 'isLoadedInPlayer', 'playerPosition', 'heroButton', 'linkifyTimestamps',
  ]],
  'www.youtube.com': ['youtube.js', ['isSet', 'timedSongs', 'loadVideo', 'openAudio', 'topOfSidebar', 'hiddenPlayer']],
  'www.mixcloud.com': ['mixcloud.js', ['pathOf', 'hasShow', 'pageCover', 'placeOnPage']],
};

// `source` with a line of its own before the last `end`.
function insertBefore(source, end, line) {
  const at = source.lastIndexOf(end);
  if (at < 0) throw new Error(`The script no longer ends with "${end.trim()}"`);
  return `${source.slice(0, at)}\n${line}\n${source.slice(at)}`;
}

// Everything the scripts declare is private to their closures, so a line that
// hands the functions over is added to the end of each closure here. Loads what the
// manifest has for the address in `location`: the site's script, then content.js.
export async function loadContent({ storage = fakeStorage(), sendMessage, ...overrides } = {}) {
  const api = {};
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
    __export: (x) => Object.assign(api, x),
  };
  const [file, names] = SITES[globals.location.hostname];
  const setClientId = file === 'soundcloud.js' ? ', setClientId: (id) => (clientId = id)' : '';
  const manifest = JSON.parse(readWebext('manifest.json'));
  const scripts = manifest.content_scripts.find(({ js }) => js.includes(file)).js;
  for (const script of scripts.slice(0, -1)) {
    let source = readWebext(script);
    if (script === 'soundcloud-panel.js') {
      source = insertBefore(source, '\n  return {', '__export({ pageCover, standInPlace, waveform });');
    } else if (script === 'cover-panel.js') {
      source = insertBefore(source, '\n  return {', '__export({ turnPage });');
    }
    run(script === file ? insertBefore(source, '\n  return {', `__export({ ${names.join(', ')}${setClientId} });`) : source, globals);
  }
  run(insertBefore(readWebext('content.js'), '})();', `__export({ ${EXPORTS.join(', ')}, setCurrent: (track) => (current = track) });`), globals);
  await new Promise((r) => setImmediate(r)); // let the start-up code finish
  return api;
}

export const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
  json: async () => body,
});
