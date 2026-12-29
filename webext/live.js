// A live stream has no end to scan up to, so it is listened to as it plays: every
// half minute the last seconds that were heard are asked about, and the list grows.
// It is saved as it goes, so that a reload carries on with the same list. Once the
// stream is over and YouTube has it as a video, that is scanned whole like any
// other set, which also finds what was played before the page was opened.
'use strict';

globalThis.tracklisterLive = ({ CFG, ext, site, ui, rules: { songsHeard }, app, sleep, clockTime, beginScan, setNowPlaying, start, coverFinder, copyAction }) => {
  const { wordsFor, nativeIdentify, appTrouble } = app;

  async function listen(track) {
    const samples = [];
    const { cacheKey, alive, save } = beginScan(track, samples, () => ({ live: true }));
    const entries = () => songsHeard(samples);
    // The song is the one playing if it was in the last piece that was heard.
    const mark = () => setNowPlaying(samples.at(-1)?.match ? samples.at(-1).time : null);
    const show = (note = '') => {
      const list = entries();
      ui.showEntries(list, () => {}, 'Listening… songs are listed as they play.', { timeOf: clockTime, live: true });
      ui.setStatus(`${note ? '' : 'live · '}${list.length} tracks${note && ` · ${note}`}`, { busy: !note, whole: !!note });
      ui.setActions(list.length ? [copyAction(entries, clockTime)] : []);
    };
    const findCovers = coverFinder(samples, alive, () => show(), save);

    try {
      const cached = (await ext.storage.local.get(cacheKey))[cacheKey];
      if (!alive()) return;
      const since = Date.now() / 1000 - CFG.liveKeep;
      if (Array.isArray(cached?.samples)) samples.push(...cached.samples.filter((s) => s.time > since));
      show();
      findCovers();
      const trouble = await appTrouble();
      if (!alive()) return;
      if (trouble) throw new Error(trouble);

      let failures = 0;
      let quiet = 0;
      for (;;) {
        const heard = await site.hear(track);
        if (!alive()) return;
        if (heard?.ended) break;
        if (!heard) {
          // An ad, or the player is paused. The first seconds are not said to be either.
          if (++quiet === 10) show('waiting for the stream');
          await sleep(CFG.liveRetry);
          if (!alive()) return;
          continue;
        }
        quiet = 0;
        const { time, ...slice } = heard;
        const res = await nativeIdentify({ ...slice, window: CFG.window });
        if (res?.ok) {
          failures = 0;
          // Kept even if the page was left meanwhile.
          const sample = { time, match: res.match ?? null };
          if (res.rate) sample.rate = res.rate;
          if (res.weak) sample.weak = true;
          if (res.match) sample.bpm = res.bpm ?? null;
          samples.push(sample);
          save();
        } else {
          failures += 1;
          if (res?.native === false || failures >= 4) throw new Error(res?.error || 'The native app did not answer.');
        }
        if (!alive()) return;
        mark();
        show();
        findCovers();
        await sleep(CFG.step * 1000);
        if (!alive()) return;
      }

      setNowPlaying(null);
      show('stream ended');
      // YouTube takes a while to turn a stream into a video.
      await sleep(CFG.recordingAfter);
      for (let i = 0; i < CFG.recordingTries && alive(); i++) {
        const recording = await site.recordingOf(track).catch(() => null);
        if (!alive()) return;
        if (recording) {
          start(recording);
          return;
        }
        await sleep(CFG.recordingEvery);
      }
    } catch (err) {
      if (!alive()) return;
      setNowPlaying(null);
      const message = wordsFor(err);
      const list = entries();
      if (list.length) show(`interrupted: ${message}`);
      else {
        ui.showMessage(message, true);
        ui.setStatus('failed');
      }
      ui.setActions([...(list.length ? [copyAction(entries, clockTime)] : []), { label: 'Try again', primary: !list.length, onClick: () => listen(track) }]);
    }
  }

  return { listen };
};
