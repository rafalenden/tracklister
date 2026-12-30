// Scans a set: asks about samples from all over it, then about what is still open, and
// shows and saves the songs as they come. scan() at the end has the steps in their order.
'use strict';

globalThis.tracklisterScan = ({ CFG, ext, site, ui, rules, app, beginScan, seekTo, coverFinder, copyAction }) => {
  const { planSamples, keyOf, inStep, courseOf, buildTracklist, songsHeard, tempoCourse, namesFor, listedSongs, isListedAs } = rules;
  const { wordsFor, appTrouble, identifySlice } = app;

  const timeKey = (t) => Math.round(t * 10);
  // Does the same work as many times at once as there may be slices asked about.
  const allAtOnce = (work) => Promise.all(Array.from({ length: CFG.concurrency }, work));

  // ------------------------------------------------------------- one scan
  // What the steps of a scan share:
  //   track, samples      the set, and what is known of it so far
  //   alive()             whether the page still shows this scan
  //   going()             whether to ask about anything more
  //   stopped, fatal      why not, if not: the user stopped it, or the words for what went wrong
  //   complete            whether there is nothing left to do
  //   failed, failures    samples without an answer: all of them, and those in a row
  //   saveNow, saveSoon, showSongs, findCovers
  // and once the audio is open:
  //   pl                  the audio, as from openAudio of the site
  //   allSegments, plan   the segments of it, and those to ask about first
  //   planned             how many samples there will be
  //   sampleAt            the samples from the set itself by their time, as timeKey gives it
  //   sampleOf(segIdx)    the one that begins with a segment, if there is one
  function newRun(track) {
    // Nothing is shown for a jump that did not land: seekTo already retried,
    // and the next click (which replaces any jump still waiting) tries again.
    const onSeek = (sec) => seekTo(sec, track);

    // Results are written to the cache while the scan runs, so a reload or a
    // later visit picks up where it stopped instead of starting over.
    const samples = [];
    let saveTimer = null;
    const run = {
      track,
      samples,
      stopped: false,
      fatal: null,
      complete: false,
      failed: 0,
      failures: 0,
      // Samples that have their tempo from before version 6, when techno was often measured at four
      // thirds of it. They are measured again, and keep what they have until then.
      outdated: new Set(),
      // One song has nothing to chart.
      charted: !!site.tempo && track.duration / 1000 >= CFG.autoMinDuration,
      // The places in the set, as timeKeys, that the line of the chart waits for. Answers come out
      // of order, so it goes only as far as the first of these, or there would be pieces of it
      // ahead of its end. Null until it is known what there is to wait for.
      awaited: null,
      // How loud the set is, a number for every CFG.levelEvery seconds or null where that is not
      // known. Only where a waveform is drawn, and not from an app that does not tell it. For the
      // one of site.bands it is [low, mid, high] in place of a number.
      levels: null,
      pl: null,
      // How often the addresses of its segments have been renewed, and that being done.
      generation: 0,
      refreshing: null,
      going: () => run.alive() && !run.fatal && !run.stopped,
      saveNow() {
        clearTimeout(saveTimer);
        saveTimer = null;
        run.save();
      },
      saveSoon() {
        saveTimer ??= setTimeout(run.saveNow, 1500);
      },
      // Shows the songs found so far, and returns them.
      showSongs(emptyText = '') {
        const entries = songsHeard(samples);
        ui.showEntries(entries, onSeek, emptyText);
        if (run.charted && run.awaited) site.tempo.show(tempoCourse(samples, entries), track.duration / 1000, Math.min(...run.awaited) / 10, site.tempo.loudness && run.levels);
        if (run.charted) site.bands?.show(run.levels, track.duration / 1000, track.outline);
        return entries;
      },
      sampleOf: (segIdx) => run.sampleAt.get(timeKey(run.pl.segments[segIdx].start)),
    };
    // Gives it cacheKey, alive and save.
    if (run.charted && (site.tempo.loudness || site.bands)) run.levels = Array(Math.ceil(track.duration / 1000 / CFG.levelEvery)).fill(null);
    const measured = !!run.levels;
    Object.assign(run, beginScan(track, samples, () => ({
      complete: run.complete, ...(run.outdated.size && { v: 5 }), ...(measured && { levels: run.levels }),
    })));
    run.findCovers = coverFinder(samples, run.alive, () => run.showSongs(), () => run.saveNow());
    return run;
  }

  // ------------------------------------------- what the panel says at an end

  function showFinished(run, entries, note = '') {
    ui.setStatus(`${entries.length} tracks${note}`);
    ui.setActions([copyAction(() => entries), { label: 'Rescan', onClick: () => scan(run.track, { force: true }) }]);
  }

  const goOn = ({ track }) => [
    { label: 'Continue', primary: true, onClick: () => scan(track) },
    { label: 'Start over', onClick: () => scan(track, { force: true }) },
  ];

  // Of a scan that can be carried on with.
  function showUnfinished(run, entries, note) {
    ui.setStatus(`${entries.length} tracks (${note})`);
    // Short, so that the three fit on one line over a small cover.
    ui.setActions([...goOn(run), ...(entries.length ? [{ ...copyAction(() => entries), label: 'Copy list', primary: false }] : [])]);
  }

  // When the scan cannot go on.
  function showInterrupted(run, entries, reason) {
    if (entries.length) ui.setStatus(`${entries.length} tracks · interrupted: ${reason}`, { whole: true });
    else {
      ui.showMessage(reason, true);
      ui.setStatus('failed');
    }
    ui.setActions(goOn(run));
  }

  // ------------------------------------------------------- what was saved

  // The saved list is only given up when there can be a new one. Where there is none,
  // the reason takes its place. Resolves whether there is something to scan.
  async function startOver(run) {
    const { cacheKey, alive } = run;
    const trouble = await appTrouble();
    const saved = trouble && (await ext.storage.local.get(cacheKey))[cacheKey]?.samples;
    if (!alive()) return false;
    if (trouble) {
      if (songsHeard(saved ?? []).length) ui.setStatus(trouble, { whole: true });
      else showInterrupted(run, [], trouble);
      return false;
    }
    await ext.storage.local.remove(cacheKey);
    return alive();
  }

  // Takes over what an earlier scan has saved, and shows it if that one was finished.
  // Resolves whether there is something left to scan.
  async function loadSaved(run) {
    const { cacheKey, samples, outdated } = run;
    const cached = (await ext.storage.local.get(cacheKey))[cacheKey];
    if (!run.alive()) return false;
    if (!Array.isArray(cached?.samples)) return true;
    samples.push(...cached.samples);
    // Of scans from before that was measured there is nothing, and null where the app did not tell it.
    if (run.levels && cached.levels !== undefined) run.levels = cached.levels;
    // On SoundCloud this takes seconds. The other sites need their hidden player for it, but only once for a set.
    if (run.charted && !(cached.v >= 6)) for (const s of samples) if (!s.under) outdated.add(s);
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
      return true;
    }
    if (!(cached.v >= 5 && cached.complete)) return true;
    showSaved(run);
    return false;
  }

  function showSaved(run) {
    run.complete = true;
    const awaited = (run.awaited = new Set(unmeasured(run).filter((s) => !run.charted || hasNoTempo(run, s)).map((s) => timeKey(s.time))));
    showFinished(run, run.showSongs('Shazam did not recognise anything in this set.'), ' (saved)');
    run.findCovers();
    // What could not be measured is not waited for any longer.
    findTempos(run).catch(() => {}).finally(() => {
      if (!awaited.size) return;
      awaited.clear();
      if (run.alive()) run.showSongs();
    });
  }

  // ------------------------------------------------------------- the audio

  // Opens the audio and says which samples to take of it.
  async function openSet(run) {
    const pl = await site.openAudio(run.track);
    const plan = planSamples(pl);
    run.pl = pl;
    run.allSegments = pl.segments.map((_, i) => i);
    run.sampleAt = new Map(run.samples.filter((s) => !s.original && !s.under).map((s) => [timeKey(s.time), s]));
    run.plan = plan;
    run.planned = plan.length;
    // The outline of the set comes first, up to where the plan goes back to its beginning.
    const back = plan.findIndex((x, k) => x < plan[k - 1]);
    const outline = back < 0 ? plan : plan.slice(0, back);
    run.awaited = new Set(outline.filter((i) => !run.sampleOf(i)).map((i) => timeKey(pl.segments[i].start)));
  }

  const segmentsBetween = ({ pl, allSegments }, from, to) => allSegments.filter((i) => pl.segments[i].start >= from && pl.segments[i].start <= to);

  // Signed segment URLs expire, which their status tells. Then a fresh playlist is fetched,
  // once for all that were asked with the same one, which `seenGeneration` tells.
  const isExpired = (res) => [401, 403, 410].includes(res?.status);
  function refresh(run, seenGeneration) {
    if (seenGeneration !== run.generation) return run.refreshing ?? Promise.resolve();
    run.refreshing ??= site
      .openAudio(run.track)
      .then((fresh) => {
        if (fresh.segments.length === run.pl.segments.length) run.pl = fresh;
        run.generation += 1;
      })
      .finally(() => (run.refreshing = null));
    return run.refreshing;
  }

  // Asks about one slice for the steps after the samples. A request that fails, as some
  // do, is tried once more, or a song could be missed.
  async function askAbout(run, segIdx, extra) {
    let res;
    for (let attempt = 0; attempt < 2 && !res?.ok && run.going(); attempt++) {
      const gen = run.generation;
      res = await identifySlice(run.pl, segIdx, extra);
      if (isExpired(res)) await refresh(run, gen).catch(() => {});
    }
    return res;
  }

  // ----------------------------------------------------------- the samples

  // Keeps the answer about the slice that starts with one segment.
  function keepSample(run, segIdx, res, { tempos, extra }) {
    const time = run.pl.segments[segIdx].start;
    let sample = run.sampleOf(segIdx);
    if (!sample) {
      sample = { time };
      if (extra) sample.extra = true;
      run.samples.push(sample);
      run.sampleAt.set(timeKey(time), sample);
    }
    sample.match = res.match ?? null;
    if (tempos) sample.tempos = true;
    if (res.rate) sample.rate = res.rate;
    if (res.weak) sample.weak = true;
    if (res.match || res.bpm) sample.bpm = res.bpm ?? null; // null: no steady beat
    run.saveSoon();
  }

  const askForLevels = (run) => run.levels && { levels: CFG.levelEvery, ...(site.bands && { bands: true }) };
  // Keeps how loud the audio of a slice is.
  function keepLevels(run, { levels, levelsFrom }) {
    if (!run.levels) return;
    if (!levels) return void (run.levels = null); // an app from before that was measured
    levels.forEach((level, i) => {
      const at = Math.round(levelsFrom / CFG.levelEvery) + i;
      if (at < run.levels.length) run.levels[at] = level;
    });
  }

  // Counts what gets no answer, and gives the scan up when that is hopeless.
  function countFailure(run, res) {
    run.failures += 1;
    run.failed += 1;
    // Shazam's 401s can be transient, so only give up on them when
    // nothing has ever matched or they keep coming.
    const hopeless = res?.fatal && (run.samples.length === 0 ? run.failures >= 2 : run.failures >= 6);
    if (res?.native === false || hopeless || run.failures >= 8) run.fatal = res?.error || 'The native app did not answer.';
  }

  // Asks about all of `segments`, and shows how far that is as `label`. With `tempos` they
  // are tried at other tempos, and with `extra` they are not from the plan.
  async function runPass(run, segments, { label, tempos = false, extra = false }) {
    if (!run.going() || !segments.length) return;
    let cursor = 0;
    let done = 0;
    let trackCount = 0;

    // While the audio is slow to come, the status says what it is waiting for in
    // place of the number of tracks, which the list shows anyway.
    let waitingFor = null;
    const showStatus = () => {
      // A sample without a match is only half done until its second pass.
      let settled = 0;
      for (const x of run.sampleAt.values()) settled += x.match || x.tempos ? 1 : 0.5;
      waitingFor = site.waitingFor?.() ?? null;
      ui.setStatus(`${done}/${segments.length} ${label} · ${waitingFor ? `${waitingFor}…` : `${trackCount} tracks`}`, {
        busy: true,
        progress: Math.min(1, settled / run.planned),
      });
    };
    const render = () => {
      trackCount = run.showSongs(`Listening… nothing recognised yet.${site.listeningNote ?? ''}`).length;
      showStatus();
      run.findCovers();
    };

    const worker = async () => {
      while (run.going() && cursor < segments.length) {
        const segIdx = segments[cursor++];
        let res;
        for (let attempt = 0; attempt < 2 && !run.stopped; attempt++) {
          const gen = run.generation;
          res = await identifySlice(run.pl, segIdx, tempos ? { tempos: true } : askForLevels(run));
          if (res?.ok || run.stopped || !isExpired(res)) break;
          await refresh(run, gen).catch(() => {});
        }
        if (run.stopped) return;
        run.awaited.delete(timeKey(run.pl.segments[segIdx].start));
        // Keep the result even if the user has navigated away meanwhile.
        if (res?.ok) keepSample(run, segIdx, res, { tempos, extra });
        if (res?.ok && !tempos) keepLevels(run, res);
        if (!run.alive()) return;
        done += 1;
        if (res?.ok) run.failures = 0;
        else countFailure(run, res);
        if (res?.match || res?.bpm || res?.levels) render();
        else showStatus();
      }
    };

    render();
    // No sample comes back while the audio is waited for, so that is looked at apart.
    const watch = setInterval(() => {
      if (run.going() && (site.waitingFor?.() ?? null) !== waitingFor) showStatus();
    }, CFG.waitCheck);
    try {
      await allAtOnce(worker);
    } finally {
      clearInterval(watch);
    }
  }

  // Takes a sample at each of `segments`.
  async function takeSamples(run, segments, label, extra = false) {
    // While resuming, what was already sampled is skipped.
    await runPass(run, segments.filter((i) => !run.sampleOf(i)), { label, extra });
    // Samples without a match are tried again at other tempos, because DJs
    // speed songs up or slow them down further than Shazam allows.
    const blank = (i) => run.sampleOf(i) && !run.sampleOf(i).match && !run.sampleOf(i).tempos;
    await runPass(run, run.allSegments.filter(blank), { label: 'gaps', tempos: true });
  }

  // A doubtful song is settled by listening right before and after it.
  async function checkDoubtful(run) {
    const { segments, duration } = run.pl;
    const doubtful = buildTracklist(run.samples).filter((e) => !e.sure).flatMap((e) => e.samples);
    const around = new Set();
    for (const { time } of doubtful) {
      around.add(segments.findLastIndex((x) => x.start <= time - 8));
      around.add(segments.findIndex((x) => x.start >= time + 8 && x.start + CFG.window / 2 < duration));
    }
    const nearby = [...around].filter((i) => i >= 0 && !run.sampleOf(i));
    run.planned += nearby.length;
    await takeSamples(run, nearby, 'checks', true);
    if (run.going() && run.failed === 0) for (const x of doubtful) x.checked = true;
  }

  // --------------------------------------------------- songs by their upload

  // Where `upload` plays within `segments` of the set, as samples of `match`
  // that are at least `apart` seconds apart.
  async function locate(run, upload, match, segments, apart) {
    const own = await site.openAudio(upload.track);
    if (own.snipped || own.segments.length > 90) return [];
    const reference = own.whole();
    const hits = [];
    const queue = [];
    for (const i of segments) {
      if (!queue.length || run.pl.segments[i].start >= run.pl.segments[queue.at(-1)].start + apart) queue.push(i);
    }
    const listen = async () => {
      while (run.going() && queue.length) {
        const i = queue.shift();
        const { start: time } = run.pl.segments[i];
        const res = await askAbout(run, i, { reference });
        if (!res?.match) continue;
        hits.push({ time, match: { ...match, matchOffset: res.match.matchOffset }, rate: res.rate, bpm: res.bpm ?? null, original: true });
      }
    };
    const tried = new Set(queue);
    await allAtOnce(listen);
    // A position on its own proves nothing yet: listen right around it.
    const alone = hits.filter((a) => !hits.some((b) => b !== a && inStep(a, b)));
    for (const { time } of alone) {
      const i = run.pl.segments.findIndex((x) => x.start === time);
      for (const k of [i - 1, i + 1, i + 2]) {
        if (segments.includes(k) && !tried.has(k)) {
          tried.add(k);
          queue.push(k);
        }
      }
    }
    await allAtOnce(listen);
    // Only positions that move along with the set are the song itself, and
    // not just a sound it shares with another one.
    return hits.filter((a) => hits.some((b) => b !== a && inStep(a, b)));
  }

  // Songs named in the description that Shazam did not find (it may not
  // have them at all) are compared with their own upload on SoundCloud.
  // This is a bonus: when it fails, the scan still counts as finished.
  async function findMissing(run) {
    const { track, samples } = run;
    const listed = listedSongs(track.description);
    for (const [n, song] of listed.entries()) {
      if (!run.going()) return;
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
      const to = (listed.slice(n + 1).map(entryOf).find(Boolean)?.first ?? run.pl.duration) + 60;
      const segments = segmentsBetween(run, from, to).filter((i) => run.pl.segments[i].start + CFG.window / 2 < run.pl.duration);
      let found = false;
      const candidates = await site.findUploads(song, track.id).catch(() => []);
      for (const upload of candidates) {
        const match = {
          ...namesFor(song, upload.title),
          artworkURL: upload.artworkURL,
          soundcloudURL: upload.soundcloudURL,
        };
        // About every 20 seconds is enough: a song plays for longer than that.
        const hits = await locate(run, upload, match, segments, 19).catch(() => []);
        if (!run.going()) return;
        if (!hits.length) continue;
        samples.push(...hits);
        run.saveSoon();
        found = true;
        break;
      }
      if (found) continue;
      // What Shazam named among many guesses is none if the description has it too.
      for (const s of buildTracklist(samples).find((e) => isListedAs(song, e.match))?.samples ?? []) s.listed = true;
    }
  }

  // ------------------------------------------------------- where songs start
  // A song first recognised well into it was either mixed in quietly or
  // started partway through. Which one is settled by listening for it from
  // where its beginning would be: by comparing with an upload of the song,
  // or, if there is none, by asking Shazam with the louder song held back.
  // This is a bonus too.

  // Also of a song that is uncertain although it was named a few times: heard in its own
  // upload, it is certain.
  const isLate = (e) => (e?.sure || e?.hits > 2) && e.first - courseOf(e.samples).begin > CFG.lead;

  async function findStarts(run) {
    const queue = songsHeard(run.samples).filter(isLate);
    const count = queue.length;
    if (!count) return;
    let n = 0;
    const showCount = () => ui.setStatus(`validating timestamps ${n}/${count}`, { busy: true, progress: 1 });
    const next = async () => {
      while (run.going() && queue.length) {
        await findStart(run, queue.shift().key);
        n += 1;
        if (run.going()) showCount();
      }
    };
    showCount();
    await Promise.all([next(), next(), next()]);
  }

  async function findStart(run, key) {
    const entry = songsHeard(run.samples).find((e) => e.key === key);
    if (!isLate(entry)) return;
    const { begin, speed } = courseOf(entry.samples);
    const late = {
      entry,
      speed,
      earliest: Math.max(begin - 10, entry.first - CFG.blend),
      onCourse: (time, match) => Math.abs(match.matchOffset - (time - begin) * speed) <= 3,
    };
    let hits = await heardInUploads(run, late);
    if (!hits.length) hits = await heardUnderneath(run, late);
    if (!run.going() || !hits.length) return;
    const known = new Set(entry.samples.filter((s) => s.original || s.under).map((s) => timeKey(s.time)));
    for (const h of hits) {
      if (known.has(timeKey(h.time))) continue;
      known.add(timeKey(h.time));
      run.samples.push({ ...h, under: true });
    }
    run.saveSoon();
    run.showSongs();
  }

  // Where a late song plays before it was recognised, by the first upload that is the same
  // version of it.
  async function heardInUploads(run, { entry, earliest, onCourse }) {
    const title = (entry.match.title ?? '').replace(/\s*[([](feat|ft|with|radio edit|original|.*remaster)[^)\]]*[)\]]/gi, '');
    const uploads = (await site.findUploads?.({ artist: entry.match.artist ?? '', title }, run.track.id).catch(() => [])) ?? [];
    for (const upload of uploads) {
      if (!run.going()) return [];
      const compare = async (from, to) => (await locate(run, upload, entry.match, segmentsBetween(run, from, to), 9).catch(() => []))
        .filter((h) => onCourse(h.time, h.match));
      // Around the first sample to begin with: an upload that is not
      // heard there is another version and proves nothing.
      const hits = await compare(entry.first - 5, entry.first + 25);
      if (hits.length) return [...hits, ...(await compare(earliest, entry.first + 5))];
    }
    return [];
  }

  // The first place where Shazam hears a late song under the one before it.
  async function heardUnderneath(run, { entry, speed, earliest, onCourse }) {
    const listen = async (i) => {
      const { start: time } = run.pl.segments[i];
      const res = await askAbout(run, i, { under: speed });
      const match = res?.matches?.find((m) => keyOf(m) === entry.key && onCourse(time, m));
      return match && { time, match: { ...entry.match, matchOffset: match.matchOffset }, rate: 1 / speed };
    };
    // The earliest place counts, so a few are asked about at a time.
    const places = segmentsBetween(run, earliest, entry.first - 5);
    while (run.going() && places.length) {
      const heard = (await Promise.all(places.splice(0, 3).map(listen))).find(Boolean);
      if (heard) return [heard];
    }
    return [];
  }

  // ------------------------------------------------------------- the tempo
  // Measures the tempo of songs from scans saved before that was done, and how loud the set
  // is where the chart needs that. A few samples of each song are enough, but the chart needs
  // them all, also those without a song. This is a bonus: it says nothing when it fails, and
  // the next visit tries again.

  const PER_SONG = 5;
  const hasNoTempo = ({ outdated }, s) => s.bpm === undefined || outdated.has(s);
  const hasNoLevel = ({ levels }, s) => !!levels && levels[Math.floor(s.time / CFG.levelEvery) + 1] === null;
  function unmeasured(run) {
    const { samples, charted } = run;
    if (charted) return samples.filter((s) => !s.under && (hasNoTempo(run, s) || hasNoLevel(run, s))).sort((a, b) => a.time - b.time);
    return songsHeard(samples).flatMap((e) => {
      const own = e.samples.filter((s) => !s.under);
      const todo = own.filter((s) => s.bpm === undefined);
      return todo.slice(0, Math.max(0, PER_SONG - (own.length - todo.length)));
    });
  }

  async function findTempos(run) {
    const queue = unmeasured(run);
    if (!queue.length) return;
    const pl = await site.openAudio(run.track);
    const segmentAt = new Map(pl.segments.map((x, i) => [timeKey(x.start), i]));
    const measure = async () => {
      while (run.alive() && queue.length) {
        const sample = queue.shift();
        const i = segmentAt.get(timeKey(sample.time));
        // The audio of the one before can have gone on until here.
        if (!hasNoTempo(run, sample) && !hasNoLevel(run, sample)) continue;
        const res = i !== undefined && (await identifySlice(pl, i, { measure: true, ...askForLevels(run) }));
        if (res && !res.ok) return;
        const known = !hasNoTempo(run, sample);
        run.outdated.delete(sample);
        if (!res) continue;
        if (!known) sample.bpm = res.bpm ?? null;
        keepLevels(run, res);
        run.awaited.delete(timeKey(sample.time));
        run.saveSoon();
        if (run.alive()) run.showSongs();
      }
    };
    await allAtOnce(measure);
  }

  // -------------------------------------------------------------- the scan

  // The scan is over right at the click. What was already asked can take many more
  // seconds to be answered: that is not waited for, and the answers are dropped, so
  // that they do not get in the way of the scan that Continue starts.
  function stop(run) {
    run.stopped = true;
    site.closeAudio?.();
    run.saveNow();
    showUnfinished(run, run.showSongs('Stopped before anything was recognised.'), 'stopped early');
    run.findCovers();
  }

  function finish(run) {
    // The panel and what is saved may be those of the next scan by now.
    if (run.stopped) return;
    run.complete = !run.fatal && run.alive() && run.failed === 0;
    run.saveNow();
    if (!run.alive()) return;
    const entries = run.showSongs('Shazam did not recognise anything in this set.');
    run.findCovers();
    if (run.complete) findTempos(run).catch(() => {});
    if (run.fatal) showInterrupted(run, entries, run.fatal);
    else if (!run.complete) showUnfinished(run, entries, `${run.failed} samples failed`);
    else showFinished(run, entries, run.pl.snipped ? ' · preview only' : '');
  }

  async function scan(track, { force = false } = {}) {
    const run = newRun(track);
    try {
      if (!(await (force ? startOver(run) : loadSaved(run)))) return;

      ui.setActions([]);
      if (run.samples.length) {
        run.showSongs('Resuming…');
        ui.setStatus('resuming…', { busy: true });
      } else {
        ui.showMessage('Locating the audio stream…');
        site.tempo?.show([]);
        ui.setStatus('starting…', { busy: true });
      }

      const trouble = force ? null : await appTrouble();
      if (!run.alive()) return;
      if (trouble) {
        run.awaited = new Set();
        showInterrupted(run, run.showSongs(), trouble);
        return;
      }

      await openSet(run);
      if (!run.alive()) return;
      ui.setActions([{ label: 'Stop', onClick: () => stop(run) }]);

      await takeSamples(run, run.plan, 'samples');
      await checkDoubtful(run);
      if (run.going() && site.findUploads) await findMissing(run);
      if (run.going()) await findStarts(run);
      finish(run);
    } catch (err) {
      if (run.stopped) return;
      if (run.samples.length) run.saveNow();
      if (!run.alive()) return;
      ui.showMessage(wordsFor(err), true);
      ui.setStatus('failed');
      ui.setActions([{ label: 'Try again', primary: true, onClick: () => scan(track) }]);
    }
  }

  return { scan };
};
