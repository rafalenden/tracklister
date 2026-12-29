// Scans a set: asks about samples from all over it, then about what is still open, and
// shows and saves the songs as they come.
'use strict';

globalThis.tracklisterScan = ({ CFG, ext, site, ui, rules, app, beginScan, seekTo, coverFinder, copyAction }) => {
  const { planSamples, keyOf, inStep, courseOf, buildTracklist, songsHeard, tempoCourse, namesFor, listedSongs, isListedAs } = rules;
  const { wordsFor, appTrouble, identifySlice } = app;

  function finishedActions(track, entries) {
    ui.setActions([copyAction(() => entries), { label: 'Rescan', onClick: () => scan(track, { force: true }) }]);
  }

  async function scan(track, { force = false } = {}) {
    // Nothing is shown for a jump that did not land: seekTo already retried,
    // and the next click (which replaces any jump still waiting) tries again.
    const onSeek = (sec) => seekTo(sec, track);

    // Results are written to the cache while the scan runs, so a reload or a
    // later visit picks up where it stopped instead of starting over.
    const samples = [];
    let saveTimer = null;
    let complete = false;
    // Samples that have their tempo from before version 6, when techno was often measured at four
    // thirds of it. They are measured again, and keep what they have until then.
    const outdated = new Set();
    const { cacheKey, alive, save } = beginScan(track, samples, () => ({ complete, ...(outdated.size && { v: 5 }) }));
    let stopped = false;
    const saveNow = () => {
      clearTimeout(saveTimer);
      saveTimer = null;
      save();
    };
    const saveSoon = () => {
      saveTimer ??= setTimeout(saveNow, 1500);
    };
    const timeKey = (t) => Math.round(t * 10);

    // One song has nothing to chart.
    const charted = !!site.tempo && track.duration / 1000 >= CFG.autoMinDuration;

    // The places in the set, as timeKeys, that the line of the chart waits for. Answers come out
    // of order, so it goes only as far as the first of these, or there would be pieces of it
    // ahead of its end. Null until it is known what there is to wait for.
    let awaited = null;

    // Shows the songs found so far, and returns them.
    const showSongs = (emptyText = '') => {
      const entries = songsHeard(samples);
      ui.showEntries(entries, onSeek, emptyText);
      if (charted && awaited) site.tempo.show(tempoCourse(samples, entries), track.duration / 1000, Math.min(...awaited) / 10);
      return entries;
    };

    const findCovers = coverFinder(samples, alive, () => showSongs(), () => saveNow());

    // Measures the tempo of songs from scans saved before that was done. A few
    // samples of each are enough, but the chart needs them all, also those without
    // a song. This is a bonus: it says nothing when it fails, and the next visit
    // tries again.
    const PER_SONG = 5;
    const unmeasured = () => {
      if (charted) return samples.filter((s) => !s.under && (s.bpm === undefined || outdated.has(s))).sort((a, b) => a.time - b.time);
      return songsHeard(samples).flatMap((e) => {
        const own = e.samples.filter((s) => !s.under);
        const todo = own.filter((s) => s.bpm === undefined);
        return todo.slice(0, Math.max(0, PER_SONG - (own.length - todo.length)));
      });
    };
    const findTempos = async () => {
      const queue = unmeasured();
      if (!queue.length) return;
      const pl = await site.openAudio(track);
      const segmentAt = new Map(pl.segments.map((x, i) => [timeKey(x.start), i]));
      const measure = async () => {
        while (alive() && queue.length) {
          const sample = queue.shift();
          const i = segmentAt.get(timeKey(sample.time));
          const res = i !== undefined && (await identifySlice(pl, i, { measure: true }));
          if (res && !res.ok) return;
          outdated.delete(sample);
          if (!res) continue;
          sample.bpm = res.bpm ?? null;
          awaited.delete(timeKey(sample.time));
          saveSoon();
          if (alive()) showSongs();
        }
      };
      await Promise.all(Array.from({ length: CFG.concurrency }, measure));
    };

    // What the panel shows when the scan cannot go on.
    const showInterrupted = (entries, reason) => {
      if (entries.length) ui.setStatus(`${entries.length} tracks · interrupted: ${reason}`, { whole: true });
      else {
        ui.showMessage(reason, true);
        ui.setStatus('failed');
      }
      ui.setActions([
        { label: 'Continue', primary: true, onClick: () => scan(track) },
        { label: 'Start over', onClick: () => scan(track, { force: true }) },
      ]);
    };

    try {
      if (force) {
        // The saved list is only given up when there can be a new one. Where there is none,
        // the reason takes its place.
        const trouble = await appTrouble();
        const saved = trouble && (await ext.storage.local.get(cacheKey))[cacheKey]?.samples;
        if (!alive()) return;
        if (trouble) {
          if (songsHeard(saved ?? []).length) ui.setStatus(trouble, { whole: true });
          else showInterrupted([], trouble);
          return;
        }
        await ext.storage.local.remove(cacheKey);
        if (!alive()) return;
      } else {
        const cached = (await ext.storage.local.get(cacheKey))[cacheKey];
        if (!alive()) return;
        if (Array.isArray(cached?.samples)) {
          samples.push(...cached.samples);
          // Measuring takes seconds here, but on the other sites it would take their hidden player.
          if (charted && !(cached.v >= 6)) for (const s of samples) if (!s.under) outdated.add(s);
          // Older scans tried fewer tempos and did not check doubtful songs,
          // so they carry on with that instead of counting as finished. The same
          // goes for version 4, which did not listen for where songs start.
          if (!(cached.v >= 4)) {
            for (const s of samples) {
              if (s.match && !s.weak) continue;
              s.match = null;
              delete s.weak;
              delete s.tempos;
            }
          } else if (cached.v >= 5 && cached.complete) {
            complete = true;
            awaited = new Set(unmeasured().map((s) => timeKey(s.time)));
            const entries = showSongs('Shazam did not recognise anything in this set.');
            ui.setStatus(`${entries.length} tracks (saved)`);
            finishedActions(track, entries);
            findCovers();
            // What could not be measured is not waited for any longer.
            findTempos().catch(() => {}).finally(() => {
              if (!awaited.size) return;
              awaited.clear();
              if (alive()) showSongs();
            });
            return;
          }
        }
      }

      ui.setActions([]);
      if (samples.length) {
        showSongs('Resuming…');
        ui.setStatus('resuming…', { busy: true });
      } else {
        ui.showMessage('Locating the audio stream…');
        site.tempo?.show([]);
        ui.setStatus('starting…', { busy: true });
      }

      const trouble = force ? null : await appTrouble();
      if (!alive()) return;
      if (trouble) {
        awaited = new Set();
        showInterrupted(showSongs(), trouble);
        return;
      }

      let pl = await site.openAudio(track);
      if (!alive()) return;

      const sampleAt = new Map(samples.filter((s) => !s.original && !s.under).map((s) => [timeKey(s.time), s]));
      const sampleOf = (segIdx) => sampleAt.get(timeKey(pl.segments[segIdx].start));
      const fullPlan = planSamples(pl);
      // The outline of the set comes first, up to where the plan goes back to its beginning.
      const back = fullPlan.findIndex((x, k) => x < fullPlan[k - 1]);
      const outline = back < 0 ? fullPlan : fullPlan.slice(0, back);
      awaited = new Set(outline.filter((i) => !sampleOf(i)).map((i) => timeKey(pl.segments[i].start)));
      let plan = []; // segments the current pass asks about
      let pass = {}; // { label, tempos, extra }
      let extras = 0;
      let cursor = 0;
      let done = 0;
      let failures = 0;
      let failed = 0;
      let fatal = null;
      let refreshing = null;
      let generation = 0;

      const refresh = (seenGeneration) => {
        if (seenGeneration !== generation) return refreshing ?? Promise.resolve();
        refreshing ??= site
          .openAudio(track)
          .then((fresh) => {
            if (fresh.segments.length === pl.segments.length) pl = fresh;
            generation += 1;
          })
          .finally(() => (refreshing = null));
        return refreshing;
      };

      // While the audio is slow to come, the status says what it is waiting for in
      // place of the number of tracks, which the list shows anyway.
      let waitingFor = null;
      const showStatus = (tracks) => {
        // A sample without a match is only half done until its second pass.
        let settled = 0;
        for (const x of sampleAt.values()) settled += x.match || x.tempos ? 1 : 0.5;
        waitingFor = site.waitingFor?.() ?? null;
        ui.setStatus(`${done}/${plan.length} ${pass.label} · ${waitingFor ? `${waitingFor}…` : `${tracks} tracks`}`, {
          busy: true,
          progress: Math.min(1, settled / (fullPlan.length + extras)),
        });
      };
      let trackCount = 0;
      const render = () => {
        const entries = showSongs(`Listening… nothing recognised yet.${site.listeningNote ?? ''}`);
        trackCount = entries.length;
        showStatus(entries.length);
        findCovers();
      };

      // What the panel shows of a scan that can be carried on with.
      const showUnfinished = (entries, note) => {
        ui.setStatus(`${entries.length} tracks (${note})`);
        ui.setActions([
          { label: 'Continue', primary: true, onClick: () => scan(track) },
          { label: 'Start over', onClick: () => scan(track, { force: true }) },
          ...(entries.length ? [{ ...copyAction(() => entries), primary: false }] : []),
        ]);
      };

      // The scan is over right at the click. What was already asked can take many more
      // seconds to be answered: that is not waited for, and the answers are dropped, so
      // that they do not get in the way of the scan that Continue starts.
      const stop = () => {
        stopped = true;
        site.closeAudio?.();
        saveNow();
        const entries = showSongs('Stopped before anything was recognised.');
        showUnfinished(entries, 'stopped early');
        findCovers();
      };
      ui.setActions([{ label: 'Stop', onClick: stop }]);

      const worker = async () => {
        while (alive() && !fatal && !stopped && cursor < plan.length) {
          const segIdx = plan[cursor++];
          let res;
          for (let attempt = 0; attempt < 2 && !stopped; attempt++) {
            const gen = generation;
            res = await identifySlice(pl, segIdx, pass.tempos && { tempos: true });
            if (res?.ok || stopped || ![401, 403, 410].includes(res?.status)) break;
            // Signed segment URLs expire; fetch a fresh playlist and retry once.
            await refresh(gen).catch(() => {});
          }
          if (stopped) return;
          const time = pl.segments[segIdx].start;
          awaited.delete(timeKey(time));
          if (res?.ok) {
            // Keep the result even if the user has navigated away meanwhile.
            let sample = sampleOf(segIdx);
            if (!sample) {
              sample = { time };
              if (pass.extra) sample.extra = true;
              samples.push(sample);
              sampleAt.set(timeKey(time), sample);
            }
            sample.match = res.match ?? null;
            if (pass.tempos) sample.tempos = true;
            if (res.rate) sample.rate = res.rate;
            if (res.weak) sample.weak = true;
            if (res.match || res.bpm) sample.bpm = res.bpm ?? null; // null: no steady beat
            saveSoon();
          }
          if (!alive()) return;
          done += 1;
          if (res?.ok) {
            failures = 0;
          } else {
            failures += 1;
            failed += 1;
            // Shazam's 401s can be transient, so only give up on them when
            // nothing has ever matched or they keep coming.
            const hopeless = res?.fatal && (samples.length === 0 ? failures >= 2 : failures >= 6);
            if (res?.native === false || hopeless || failures >= 8) fatal = res?.error || 'The native app did not answer.';
          }
          if (res?.match || res?.bpm) render();
          else showStatus(trackCount);
        }
      };
      const going = () => alive() && !fatal && !stopped;
      const runPass = async (segments, nextPass) => {
        if (!going() || !segments.length) return;
        plan = segments;
        pass = nextPass;
        cursor = 0;
        done = 0;
        render();
        // No sample comes back while the audio is waited for, so that is looked at apart.
        const watch = setInterval(() => {
          if (going() && (site.waitingFor?.() ?? null) !== waitingFor) showStatus(trackCount);
        }, CFG.waitCheck);
        try {
          await Promise.all(Array.from({ length: CFG.concurrency }, worker));
        } finally {
          clearInterval(watch);
        }
      };
      const allSegments = pl.segments.map((_, i) => i);
      const runPasses = async (segments, label, extra = false) => {
        // While resuming, what was already sampled is skipped.
        await runPass(segments.filter((i) => !sampleOf(i)), { label, extra });
        // Samples without a match are tried again at other tempos, because DJs
        // speed songs up or slow them down further than Shazam allows.
        const blank = (i) => sampleOf(i) && !sampleOf(i).match && !sampleOf(i).tempos;
        await runPass(allSegments.filter(blank), { label: 'gaps', tempos: true });
      };

      // Songs named in the description that Shazam did not find (it may not
      // have them at all) are compared with their own upload on SoundCloud.
      // This is a bonus: when it fails, the scan still counts as finished.
      const findOriginals = async () => {
        const listed = listedSongs(track.description);
        for (const [n, song] of listed.entries()) {
          if (!going()) return;
          const entries = songsHeard(samples);
          const entryOf = (x) => entries.find((e) => isListedAs(x, e.match));
          const known = entryOf(song);
          if (known) {
            for (const s of known.samples) s.listed = true;
            continue;
          }
          ui.setStatus(`finding missing songs ${n + 1}/${listed.length}`, { busy: true, progress: 1 });
          // It plays somewhere between the songs listed around it, and may
          // go on for a while underneath the next one.
          const from = listed.slice(0, n).map(entryOf).findLast(Boolean)?.start ?? 0;
          const to = (listed.slice(n + 1).map(entryOf).find(Boolean)?.first ?? pl.duration) + 60;
          const segments = allSegments.filter((i) => {
            const x = pl.segments[i];
            return x.start >= from && x.start <= to && x.start + CFG.window / 2 < pl.duration;
          });
          let found = false;
          const candidates = await site.findUploads(song, track.id).catch(() => []);
          for (const upload of candidates) {
            const match = {
              ...namesFor(song, upload.title),
              artworkURL: upload.artworkURL,
              soundcloudURL: upload.soundcloudURL,
            };
            // About every 20 seconds is enough: a song plays for longer than that.
            const hits = await locate(upload, match, segments, 19).catch(() => []);
            if (!going()) return;
            if (!hits.length) continue;
            samples.push(...hits);
            saveSoon();
            found = true;
            break;
          }
          if (found) continue;
          // What Shazam named among many guesses is none if the description has it too.
          for (const s of buildTracklist(samples).find((e) => isListedAs(song, e.match))?.samples ?? []) s.listed = true;
        }
      };

      // Asks about one slice for the steps below. A request that fails, as some
      // do, is tried once more, or a song could be missed.
      const askAbout = async (segIdx, extra) => {
        let res;
        for (let attempt = 0; attempt < 2 && !res?.ok && going(); attempt++) {
          const gen = generation;
          res = await identifySlice(pl, segIdx, extra);
          if ([401, 403, 410].includes(res?.status)) await refresh(gen).catch(() => {});
        }
        return res;
      };

      // Where `upload` plays within `segments` of the set, as samples of `match`
      // that are at least `apart` seconds apart.
      const locate = async (upload, match, segments, apart) => {
        const own = await site.openAudio(upload.track);
        if (own.snipped || own.segments.length > 90) return [];
        const reference = own.whole();
        const hits = [];
        const queue = [];
        for (const i of segments) {
          if (!queue.length || pl.segments[i].start >= pl.segments[queue.at(-1)].start + apart) queue.push(i);
        }
        const listen = async () => {
          while (going() && queue.length) {
            const i = queue.shift();
            const { start: time } = pl.segments[i];
            const res = await askAbout(i, { reference });
            if (!res?.match) continue;
            hits.push({ time, match: { ...match, matchOffset: res.match.matchOffset }, rate: res.rate, bpm: res.bpm ?? null, original: true });
          }
        };
        const tried = new Set(queue);
        await Promise.all(Array.from({ length: CFG.concurrency }, listen));
        // A position on its own proves nothing yet: listen right around it.
        const alone = hits.filter((a) => !hits.some((b) => b !== a && inStep(a, b)));
        for (const { time } of alone) {
          const i = pl.segments.findIndex((x) => x.start === time);
          for (const k of [i - 1, i + 1, i + 2]) {
            if (segments.includes(k) && !tried.has(k)) {
              tried.add(k);
              queue.push(k);
            }
          }
        }
        await Promise.all(Array.from({ length: CFG.concurrency }, listen));
        // Only positions that move along with the set are the song itself, and
        // not just a sound it shares with another one.
        return hits.filter((a) => hits.some((b) => b !== a && inStep(a, b)));
      };

      // A song first recognised well into it was either mixed in quietly or
      // started partway through. Which one is settled by listening for it from
      // where its beginning would be: by comparing with an upload of the song,
      // or, if there is none, by asking Shazam with the louder song held back.
      // This is a bonus too.
      const findStarts = async () => {
        // Also of a song that is uncertain although it was named a few times: heard in its own
        // upload, it is certain.
        const settled = (e) => e?.sure || e?.hits > 2;
        const late = songsHeard(samples).filter((e) => settled(e) && e.first - courseOf(e.samples).begin > CFG.lead);
        let n = 0;
        const showCount = () => ui.setStatus(`validating timestamps ${n}/${late.length}`, { busy: true, progress: 1 });
        const findStart = async ({ key }) => {
          const entry = songsHeard(samples).find((e) => e.key === key);
          if (!settled(entry)) return;
          const { begin, speed } = courseOf(entry.samples);
          if (entry.first - begin <= CFG.lead) return;
          const onCourse = (time, match) => Math.abs(match.matchOffset - (time - begin) * speed) <= 3;
          const earliest = Math.max(begin - 10, entry.first - CFG.blend);
          const between = (from, to) => allSegments.filter((i) => pl.segments[i].start >= from && pl.segments[i].start <= to);
          const add = (hits) => {
            if (!going()) return;
            const known = new Set(entry.samples.filter((s) => s.original || s.under).map((s) => timeKey(s.time)));
            for (const h of hits) {
              if (known.has(timeKey(h.time))) continue;
              known.add(timeKey(h.time));
              samples.push({ ...h, under: true });
            }
            saveSoon();
            showSongs();
          };

          const title = (entry.match.title ?? '').replace(/\s*[([](feat|ft|with|radio edit|original|.*remaster)[^)\]]*[)\]]/gi, '');
          const uploads = (await site.findUploads?.({ artist: entry.match.artist ?? '', title }, track.id).catch(() => [])) ?? [];
          let hits = [];
          for (const upload of uploads) {
            if (!going()) return;
            const compare = async (from, to) => (await locate(upload, entry.match, between(from, to), 9).catch(() => []))
              .filter((h) => onCourse(h.time, h.match));
            // Around the first sample to begin with: an upload that is not
            // heard there is another version and proves nothing.
            hits = await compare(entry.first - 5, entry.first + 25);
            if (!hits.length) continue;
            hits.push(...(await compare(earliest, entry.first + 5)));
            break;
          }
          if (!going()) return;
          if (hits.length) {
            add(hits);
            return;
          }

          const listen = async (i) => {
            const { start: time } = pl.segments[i];
            const res = await askAbout(i, { under: speed });
            const match = res?.matches?.find((m) => keyOf(m) === key && onCourse(time, m));
            return match && { time, match: { ...entry.match, matchOffset: match.matchOffset }, rate: 1 / speed };
          };
          // The earliest place counts, so a few are asked about at a time.
          const places = between(earliest, entry.first - 5);
          while (going() && places.length) {
            const heard = (await Promise.all(places.splice(0, 3).map(listen))).find(Boolean);
            if (heard) return add([heard]);
          }
        };
        const queue = [...late];
        const next = async () => {
          while (going() && queue.length) {
            await findStart(queue.shift());
            n += 1;
            if (going()) showCount();
          }
        };
        if (late.length) showCount();
        await Promise.all([next(), next(), next()]);
      };

      await runPasses(fullPlan, 'samples');

      // A doubtful song is settled by listening right before and after it.
      const doubtful = buildTracklist(samples).filter((e) => !e.sure).flatMap((e) => e.samples);
      const around = new Set();
      for (const { time } of doubtful) {
        around.add(pl.segments.findLastIndex((x) => x.start <= time - 8));
        around.add(pl.segments.findIndex((x) => x.start >= time + 8 && x.start + CFG.window / 2 < pl.duration));
      }
      const nearby = [...around].filter((i) => i >= 0 && !sampleOf(i));
      extras = nearby.length;
      await runPasses(nearby, 'checks', true);
      if (going() && failed === 0) for (const x of doubtful) x.checked = true;

      if (going() && site.findUploads) await findOriginals();
      if (going()) await findStarts();

      // The panel and what is saved may be those of the next scan by now.
      if (stopped) return;
      complete = !fatal && alive() && failed === 0;
      saveNow();
      if (!alive()) return;

      const entries = showSongs('Shazam did not recognise anything in this set.');
      findCovers();
      if (complete) findTempos().catch(() => {});
      if (fatal) {
        showInterrupted(entries, fatal);
        return;
      }
      if (!complete) {
        showUnfinished(entries, `${failed} samples failed`);
        return;
      }
      ui.setStatus(`${entries.length} tracks${pl.snipped ? ' · preview only' : ''}`);
      finishedActions(track, entries);
    } catch (err) {
      if (stopped) return;
      if (samples.length) saveNow();
      if (!alive()) return;
      ui.showMessage(wordsFor(err), true);
      ui.setStatus('failed');
      ui.setActions([{ label: 'Try again', primary: true, onClick: () => scan(track) }]);
    }
  }

  return { scan };
};
