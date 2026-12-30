// Asks the native app, by way of background.js, and says what went wrong when it does not
// answer.
'use strict';

globalThis.tracklisterApp = ({ CFG, ext, sleep }) => {
  // What an error says to the user. A page that was open while the extension was updated keeps
  // the old script, which cannot reach the rest of the extension any more.
  const isCutOff = (err) => /context invalidated|message channel closed/i.test(err?.message);
  const wordsFor = (err) => (isCutOff(err) ? 'Tracklister was updated. Reload this page to go on.' : String(err?.message ?? err));

  // At an update, Chrome refuses what was asked, but never answers what is asked in the next
  // few milliseconds. So the first refusal is the answer to every request. Safari gives an empty
  // answer to what was asked, and none to anything after that. The extension itself never gives
  // an empty one, so then it is asked whether it is still there. Another empty answer means that
  // Safari does not get through to it, also from a page that was just loaded.
  // Safari can also end the app's process first, which it answers with an error of its own, and
  // replace the rest of the extension a moment later. So it is only asked after that.
  const gotThrough = (reply) => reply && !/SFErrorDomain/.test(reply.error);
  let refuse;
  const refused = new Promise((resolve) => (refuse = resolve));
  const askApp = async (msg) => {
    try {
      const reply = await Promise.race([ext.runtime.sendMessage(msg), refused]);
      if (gotThrough(reply)) return reply;
      if (reply) await sleep(CFG.replacing);
      const silence = {};
      const again = await Promise.race([ext.runtime.sendMessage({ type: 'hello' }), sleep(CFG.stillThere).then(() => silence)]);
      if (again === silence) throw new Error('Extension context invalidated.');
      if (gotThrough(again)) return { ok: false, error: 'The app did not answer.' };
      return { ok: false, native: false, error: 'The browser does not get through to Tracklister. Quit it, open it again and reload this page.' };
    } catch (err) {
      const answer = { ok: false, native: false, error: wordsFor(err) };
      if (isCutOff(err)) refuse(answer);
      return answer;
    }
  };
  const nativeIdentify = (payload) => askApp({ type: 'identify', ...payload });

  // Why the app cannot be asked about anything, or null if it can. This is asked first: on
  // YouTube it can take a minute until there is any audio to ask about.
  async function appTrouble() {
    const res = await askApp({ type: 'hello' });
    return res?.ok ? null : res?.error || 'The native app did not answer.';
  }

  // The version of a newer app, or null if this one is the newest or cannot tell.
  const newerVersion = async () => (await askApp({ type: 'update' }))?.update ?? null;
  // Resolves whether the app was opened. It looks for the update itself then.
  const openApp = async () => !!(await askApp({ type: 'openApp' }))?.ok;

  // Asks about the slice that starts with one segment. `extra` says what to ask.
  async function identifySlice(pl, segIdx, extra) {
    try {
      const slice = await pl.slice(segIdx);
      const res = await nativeIdentify({ ...slice, window: CFG.window, ...extra });
      // When in the set they begin: with the audio that was sent, and that can be before the slice.
      if (res?.levels) res.levelsFrom = pl.segments[segIdx].start - (slice.skip ?? 0);
      return res;
    } catch (err) {
      return { ok: false, fatal: true, error: wordsFor(err) };
    }
  }

  return { wordsFor, nativeIdentify, appTrouble, newerVersion, openApp, identifySlice };
};
