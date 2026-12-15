// Relays identify requests from the content script to the native app extension,
// which downloads the audio slice and matches it with ShazamKit.
const ext = globalThis.browser ?? globalThis.chrome;

ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'identify') return undefined;
  ext.runtime.sendNativeMessage('application.id', msg).then(
    (reply) => sendResponse(reply ?? { ok: false, error: 'Empty reply from the native app' }),
    (err) => sendResponse({ ok: false, native: false, error: String(err?.message ?? err) })
  );
  return true;
});
