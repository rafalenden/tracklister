// Relays what the content script asks to the Tracklister app, which downloads the
// audio slice and matches it with ShazamKit.
const ext = globalThis.browser ?? globalThis.chrome;

// Safari has the extension from the app, and starts the app's part of it for every
// message. (It has connectNative too, but no reply ever comes through that.)
const inSafari = ext.runtime.getURL('').startsWith('safari-web-extension:');

// ---------------------------------------------------------------- other browsers
// These start the app themselves, as the app has told them where it is, and keep it
// for as long as there is a connection. Replies come in any order, so they carry the id
// of their request.

const APP = 'com.enden.tracklister';
const IDLE = 60000; // ms without a request after which the app is let go
const SILENCE = 120000; // ms without a word from an app that still has to answer

let connection = null; // { port, waiting: the requests by id, timer }
let answered = false; // whether the app has ever answered
let lastId = 0;

function connect() {
  const opened = { port: ext.runtime.connectNative(APP), waiting: new Map(), timer: null };
  opened.port.onMessage.addListener(({ id, ...reply }) => {
    answered = true;
    opened.waiting.get(id)?.resolve(reply);
    opened.waiting.delete(id);
    watch(opened);
  });
  opened.port.onDisconnect.addListener(() => {
    console.warn('The connection with the app is closed:', opened.port.error?.message ?? ext.runtime.lastError?.message);
    end(opened);
  });
  return opened;
}

// Ends the connection once it has been quiet for long: nothing is asked any more, or the
// app hangs.
function watch(opened) {
  clearTimeout(opened.timer);
  opened.timer = setTimeout(() => {
    opened.port.disconnect();
    end(opened);
  }, opened.waiting.size ? SILENCE : IDLE);
}

function end(opened) {
  clearTimeout(opened.timer);
  if (connection === opened) connection = null;
  const lost = [...opened.waiting.values()];
  opened.waiting.clear();
  // The app may have been updated or have crashed, so what it still had to answer is asked
  // once more. That does no harm: a request changes nothing.
  for (const request of lost) {
    if (request.repeated) giveUp(request);
    else send({ ...request, repeated: true });
  }
}

function send(request) {
  connection ??= connect();
  const opened = connection;
  opened.waiting.set(++lastId, request);
  watch(opened);
  opened.port.postMessage({ ...request.msg, id: lastId });
}

// An app that has answered before may do so again with the next slice. One that never has
// is not there, or was not opened yet, which is when it tells browsers where it is:
// `native: false` ends a scan at once.
// The same goes for one that does not even say `hello` any more.
async function giveUp({ msg, resolve }) {
  if (answered && msg.type !== 'hello') return resolve({ ok: false, error: 'The Tracklister app stopped unexpectedly.' });
  const { os } = await ext.runtime.getPlatformInfo();
  const error = os === 'mac'
    ? 'The Tracklister app did not answer. Open it from your Applications folder and try again. If you do not have it yet, download it from enden.com/download/tracklister.'
    : 'Tracklister only works on a Mac, where its app recognises the songs.';
  resolve({ ok: false, native: false, error });
}

const ask = inSafari
  ? (msg) => ext.runtime.sendNativeMessage('application.id', msg)
  : (msg) => new Promise((resolve) => send({ msg, resolve }));

// `hello` only asks whether the app is there, `update` for the newest version if that is newer
// than the app, and `openApp` opens it. Older apps do not know the last two, and say so.
const QUESTIONS = ['identify', 'hello', 'update', 'openApp'];
ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!QUESTIONS.includes(msg?.type)) return undefined;
  ask(msg).then(
    (reply) => sendResponse(reply ?? { ok: false, error: 'Empty reply from the native app' }),
    (err) => sendResponse({ ok: false, native: false, error: String(err?.message ?? err) })
  );
  return true;
});

// Says what is still missing, after installing and whenever the button is clicked.
if (!inSafari) {
  const showSetup = () => ext.tabs.create({ url: ext.runtime.getURL('setup.html') });
  ext.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === 'install') showSetup();
  });
  ext.action.onClicked.addListener(showSetup);

  // The app lists the browsers that the extension is on in. It cannot look into them, but it
  // notes which one starts it. So that is done whenever this script starts: after installing
  // or switching on, and when the browser is opened, which it needs the listener for.
  ext.runtime.onStartup.addListener(() => {});
  ask({ type: 'hello' });
  finishUpdate();
}

// Chrome loads the folder inside the app again at every start, so a new version is there once
// the app was updated. Only this script stays the one from before, until the extension is
// loaded anew. That is done once: `install` is for a script that Chrome does not have yet.
function finishUpdate() {
  const worker = globalThis.serviceWorker; // Firefox has none, and updates everything
  if (!worker) return;
  const { version } = ext.runtime.getManifest();
  const note = () => ext.storage.local.set({ script: version });
  globalThis.addEventListener('install', (event) => event.waitUntil(note()));
  if (worker.state !== 'activated') return;
  ext.storage.local.get('script').then(async ({ script }) => {
    if (!script || script === version) return;
    await note();
    ext.runtime.reload();
  });
}
