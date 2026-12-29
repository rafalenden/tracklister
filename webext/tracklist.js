// Sampling, recognition rules and tracklist parsing shared by all sites.
'use strict';

globalThis.tracklisterRules = (CFG) => {
  // ----------------------------------------------------------- sample plan

  // One sample per `step` seconds, snapped to a segment boundary so no audio
  // has to be downloaded just to be skipped.
  function planSamples(pl) {
    const idxs = [];
    let next = Math.min(10, pl.duration / 2);
    pl.segments.forEach((seg, i) => {
      if (seg.start + seg.duration > next && seg.start + CFG.window / 2 < pl.duration) {
        idxs.push(i);
        next = Math.max(next + CFG.step, seg.start + CFG.step);
      }
    });
    if (pl.inOrder) return idxs;
    // Coarse-to-fine order: the whole set gets an outline first, then detail.
    const order = [];
    for (const [mod, rem] of [[4, 0], [4, 2], [2, 1]]) {
      idxs.forEach((segIdx, k) => {
        if (k % mod === rem) order.push(segIdx);
      });
    }
    return order;
  }

  // ------------------------------------------------------------- tracklist

  // Shazam returns a different id for each release of the same recording, so
  // songs are told apart by artist and title instead. Only letters and digits
  // count, because "En:vy" and "Envy" are the same artist.
  const plain = (text) =>
    (text ?? '').normalize('NFD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') || (text ?? '').trim().toLowerCase();
  const keyOf = (m) => `${plain(m.artist)}|${plain(m.title)}`;

  // Shazam also says where in the song a sample sits. Two samples of a song
  // that is really playing move through it in step with the set (allowing for
  // the tempo it was recognised at); wrong guesses land on random positions.
  function inStep(a, b) {
    if (a.time > b.time) [a, b] = [b, a];
    const passed = b.time - a.time;
    const moved = b.match.matchOffset - a.match.matchOffset;
    return moved > 0 && passed > 0 && passed <= 120 && Math.abs(moved - passed / (b.rate ?? a.rate ?? 1)) <= passed * 0.12 + 1;
  }

  // How a song moves through the set: when its very beginning played (or would
  // have, if it was started partway through) and its speed. Two samples in step
  // tell precisely; otherwise it is the tempo the first one was recognised at.
  function courseOf(samples) {
    let a = samples[0];
    let b = null;
    for (const x of samples) {
      b = samples.findLast((y) => y.time > x.time && inStep(x, y));
      if (b) {
        a = x;
        break;
      }
    }
    const offset = Number.isFinite(a.match.matchOffset) ? a.match.matchOffset : 0;
    const speed = b ? (b.match.matchOffset - offset) / (b.time - a.time) : 1 / (a.rate ?? 1);
    return { begin: a.time - Math.max(0, offset) / speed, speed };
  }

  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };

  // Half and double a tempo fit the same beat, and which of them a song is said
  // to have is a habit that goes with its style: DJs count dance music between
  // 95 and 190 (drum and bass at 174, not at 87), and other music is counted
  // between 80 and 160 (hip-hop at 90, not at 180). Nothing known about a song
  // counts as dance music, which is what DJ sets mostly are.
  const rules = globalThis.tracklisterTempo;
  function tempoRange(genres) {
    const names = genres.map((g) => String(g).toLowerCase());
    const has = (words) => names.some((name) => words.some((word) => name.includes(word)));
    return !names.length || (has(rules.danceWords) && !has(rules.otherWords)) ? rules.dance : rules.other;
  }
  // Half or double `tempo`, as often as it takes to be within the range.
  function foldTempo(tempo, [low, high]) {
    if (!Number.isFinite(tempo) || !(tempo > 0)) return tempo;
    while (tempo < low) tempo *= 2;
    while (tempo >= high) tempo /= 2;
    return tempo;
  }

  // Tempo of a song in beats per minute: `own` at its normal speed and `played`
  // as it plays in the set. What is measured is the latter; how fast its
  // samples move through the song tells the former. Unless that is known
  // (`exact`), `own` can be a few percent off.
  function tempoOf(samples) {
    // Underneath another song, that one's beat is measured.
    const own = samples.filter((s) => !s.under);
    // Single measurements can be off, during a transition for instance, so the
    // one most samples agree on counts. Half and double are the same tempo
    // here: each sample is compared at the doubling nearest to the other.
    const tempos = own.map((s) => s.bpm).filter((x) => Number.isFinite(x) && x > 0);
    const groups = tempos.map((x) => {
      const near = tempos.map((y) => [y, y / 2 ** Math.round(Math.log2(y / x))]).filter(([, moved]) => Math.abs(moved / x - 1) <= rules.tolerance);
      return { tempos: near.map(([, moved]) => moved), unchanged: near.filter(([y, moved]) => y === moved).length };
    });
    if (!groups.length) return null;
    // Among the largest groups, the one most samples were measured at.
    const most = groups.reduce((a, b) =>
      b.tempos.length > a.tempos.length || (b.tempos.length === a.tempos.length && b.unchanged > a.unchanged) ? b : a
    );
    const measured = median(most.tempos);
    const speeds = own.flatMap((a) =>
      own.filter((b) => b.time > a.time && inStep(a, b)).map((b) => (b.match.matchOffset - a.match.matchOffset) / (b.time - a.time))
    );
    const speed = speeds.length ? median(speeds) : 1 / (own[0].rate ?? 1);
    // The song's style says whether it is this tempo or half of it.
    if (!(speed > 0) || !Number.isFinite(measured / speed)) return null;
    const tempo = foldTempo(measured / speed, tempoRange(own.flatMap((s) => s.match.genres ?? [])));
    // Doubled or halved along with it.
    return { own: tempo, played: measured * (tempo / (measured / speed)), exact: speeds.length > 0 };
  }

  // The tempo that the set is played at over time, as [{ time, bpm }]. `tracks` are its songs,
  // which tell half a tempo from double. A beat is sometimes also read at two thirds or four
  // thirds of what it is, for one sample or for minutes, and in a quiet part anything can come
  // out. Read the right way, such a sample has the very tempo of those around it, and a real
  // change does not. So the course with the fewest changes is the one, and of those the one with
  // the smallest. A sample that is not read as it was measured counts as a twentieth of a change:
  // what lasts is believed. Half and double count less, as only the style hints at which it is: that
  // of the song, or of most songs in the set where none was recognised.
  // A tempo that no sample was measured at counts as a change more: 160 and 143 can both be read as
  // 107, which would otherwise be the course without any.
  const READINGS = [1, 1 / 2, 2, 2 / 3, 4 / 3, 3 / 4, 3 / 2];
  const LASTS = 2 * 60; // seconds that a tempo without a song has to be played
  function tempoCourse(samples, tracks) {
    const played = new Map(tracks.flatMap((e) => e.samples.map((s) => [s, e.tempo?.played])));
    const measured = samples.filter((s) => !s.under && Number.isFinite(s.bpm) && s.bpm > 0).sort((a, b) => a.time - b.time);
    const ended = (path) => path.cost + (path.measured ? 0 : 1);
    const cheapest = (some, cost = (x) => x.cost) => some.reduce((a, b) => (cost(b) < cost(a) ? b : a), { cost: Infinity });
    const ranges = tracks.map((e) => tempoRange(e.match.genres ?? []));
    const usual = ranges.filter((x) => x === rules.other).length * 2 > ranges.length ? rules.other : rules.dance;
    let paths = [];
    for (const s of measured) {
      const song = played.get(s);
      const bpm = song ? s.bpm * 2 ** Math.round(Math.log2(song / s.bpm)) : foldTempo(s.bpm, usual);
      paths = READINGS.flatMap((times) => {
        const octave = Number.isInteger(Math.log2(times));
        const price = times === 1 ? 0 : octave ? 0.02 : 0.05;
        const point = { time: s.time, bpm: bpm * times };
        const ways = paths.map((path) => {
          const change = Math.abs(Math.log2(point.bpm / path.point.bpm));
          const goesOn = change <= rules.tolerance;
          const cost = (goesOn ? path.cost : ended(path)) + Math.min(1, change / rules.tolerance) + change / 2;
          return { point, cost: cost + price, before: path, measured: octave || (goesOn && path.measured) };
        });
        if (!ways.length) return [{ point, cost: price, measured: octave }];
        // One that was not measured yet may still be, so the best of both kinds go on.
        return [true, false].map((kind) => cheapest(ways.filter((x) => x.measured === kind))).filter((x) => x.point);
      });
    }
    const course = [];
    let path = cheapest(paths, ended);
    for (; path?.point; path = path.before) course.unshift(path.point);
    // What neither the sample before nor the one after agrees with is no tempo.
    const agree = (a, b) => !!b && Math.abs(a.bpm / b.bpm - 1) <= rules.tolerance;
    // Nor is one that is soon over and that no song was heard at: the faint pulse of an intro
    // without a beat, for instance, can be read as one several times in a row.
    const stretches = [];
    for (const x of course.filter((x, i) => agree(x, course[i - 1]) || agree(x, course[i + 1]))) {
      if (agree(x, stretches.at(-1)?.at(-1))) stretches.at(-1).push(x);
      else stretches.push([x]);
    }
    const named = new Set(measured.filter((s) => played.has(s)).map((s) => s.time));
    // Each sample stands for one step, give or take the audio that it had to be fitted to.
    const lasts = (all) => all.at(-1).time - all[0].time + 1.5 * CFG.step > LASTS;
    const lasting = stretches.filter((all) => lasts(all) || all.some((x) => named.has(x.time)));
    // The middle one of three takes out small errors, and leaves changes as they are.
    return (lasting.length ? lasting : stretches)
      .flat()
      .map((x, i, all) => (all[i - 1] && all[i + 1] ? { ...x, bpm: median([all[i - 1].bpm, x.bpm, all[i + 1].bpm]) } : x));
  }

  // The samples of each song, also of those that are only guesses.
  function groupSamples(samples) {
    const sorted = samples.filter((s) => s.match).sort((a, b) => a.time - b.time);
    const sameSong = new Map();
    for (const s of sorted) {
      const key = keyOf(s.match);
      if (!sameSong.has(key)) sameSong.set(key, []);
      sameSong.get(key).push(s);
    }
    const entries = [];
    // Samples from underneath another song come last and only extend the entry
    // their song already has.
    for (const s of [...sorted.filter((x) => !x.under), ...sorted.filter((x) => x.under)]) {
      const key = keyOf(s.match);
      // A weak match (named at one tempo only) needs support: the song is
      // clearly heard elsewhere, or another weak match is in step with it.
      if (s.weak && !sameSong.get(key).some((o) => !o.weak || inStep(o, s))) continue;
      // Tolerate a couple of foreign hits in between (transitions, misfires),
      // and any number while the song just plays on.
      const recent = (!s.under && entries.slice(-3).find((e) => e.key === key)) ||
        entries.findLast((e) => e.key === key && e.samples.some((o) => inStep(o, s))) ||
        (s.under && entries.find((e) => e.key === key));
      if (recent) {
        recent.hits += 1;
        recent.first = Math.min(recent.first, s.time);
        recent.last = Math.max(recent.last, s.time);
        recent.samples.push(s);
        if (s.under) recent.samples.sort((a, b) => a.time - b.time);
      } else {
        entries.push({ key, match: s.match, start: s.time, first: s.time, last: s.time, hits: 1, samples: [s] });
      }
    }
    for (const e of entries) {
      e.playsOn = e.samples.some((a, i) => e.samples.some((b, k) => k > i && inStep(a, b)));
      e.sure = e.playsOn || e.hits > 2;
      e.tempo = tempoOf(e.samples);
      // Shazam's own match has more links than one made from an upload.
      const named = e.samples.find((s) => !s.original)?.match;
      const soundcloudURL = e.samples.find((s) => s.match.soundcloudURL)?.match.soundcloudURL;
      if (named) e.match = { ...named, ...(soundcloudURL && { soundcloudURL }) };
      // Samples can name different releases of a song, not all with a cover.
      const artworkURL = e.match.artworkURL ?? e.samples.find((s) => s.match.artworkURL)?.match.artworkURL;
      if (artworkURL) e.match = { ...e.match, artworkURL };
    }
    return entries;
  }

  function buildTracklist(samples) {
    return tracksFromGroups(groupSamples(samples));
  }

  function tracksFromGroups(entries) {
    const kept = entries.filter(
      (e) =>
        e.sure ||
        // Doubtful, and the samples next to it did not back it up.
        (!e.samples.every((s) => s.checked || s.extra) &&
          // Doubtful, in the middle of a song that was heard both before and
          // after it: almost always a wrong guess.
          !entries.some((o) => o.hits > 1 && o !== e && o.first < e.first && o.last > e.last))
    );
    // Guesses in the middle of a song can make two entries of it, and so can another song that
    // Shazam names in turns with it. They are one again if no more than a blend is between them.
    for (let i = kept.length - 1; i > 0; i--) {
      const b = kept[i];
      const a = kept.slice(0, i).findLast((e) => e.key === b.key);
      if (!a || b.first - a.last > CFG.blend) continue;
      a.samples = [...a.samples, ...b.samples].sort((x, y) => x.time - y.time);
      a.hits += b.hits;
      a.first = Math.min(a.first, b.first);
      a.last = Math.max(a.last, b.last);
      a.playsOn ||= b.playsOn;
      a.sure = a.playsOn || a.hits > 2;
      a.tempo = tempoOf(a.samples);
      kept.splice(i, 1);
    }
    // Shazam names the louder song, so one that is mixed in is caught late and
    // its start has to be back-dated. Only songs in the list count as the one
    // before it, not guesses left out above, nor one that was still underneath.
    for (const e of kept) {
      let before = 0;
      for (const o of kept) {
        if (o !== e) for (const s of o.samples) if (!s.under && s.time < e.first) before = Math.max(before, s.time);
      }
      const { begin } = courseOf(e.samples);
      // Far into the song, it may as well have been started partway through: then
      // it counts from where it was heard underneath the previous one, if it was
      // compared with its own upload, or else from where that one was last heard.
      const compared = e.samples.some((s) => s.original && s.time <= e.first + 1);
      const start = e.sure && e.first - begin <= CFG.lead ? begin : compared ? e.first : Math.max(before, begin);
      e.start = Math.min(e.first, Math.max(0, start));
    }
    return kept.sort((a, b) => a.start - b.start || a.first - b.first);
  }

  // The songs to show. Shazam names some song or other for many pieces of music that it
  // does not know, such as what a live act plays, each time another one. A few of those
  // come up again by chance, and look sure. So where there are far more guesses than
  // sure songs, only one that plays on is believed, as that does not happen by chance,
  // or one that the description names as well. (A live act that Shazam does know has few
  // guesses, but its loops do not play on.)
  function songsHeard(samples) {
    const entries = groupSamples(samples);
    const sure = entries.filter((e) => e.sure).length;
    const believed = (e) => e.playsOn || e.samples.some((s) => s.listed);
    if (entries.length - sure > sure * CFG.guesses) return buildTracklist(entries.filter(believed).flatMap((e) => e.samples));
    const tracks = tracksFromGroups(entries);
    // A DJ plays songs, and those play on. One that Shazam names time and again without that is
    // mostly the song it takes for another one with a similar sound. Which one that is changes
    // with the slightest difference in the audio, as between two uploads of a set, so it stays
    // uncertain. Where most songs do not play on, it is a live act with loops of its own.
    const certain = tracks.filter((e) => e.sure);
    if (certain.filter(believed).length * 2 > certain.length) for (const e of tracks) e.sure = believed(e);
    return tracks;
  }

  // ------------------------------------------------- tracklist in the text

  // Some tracklists have a line the wrong way round ("Title - Artist"). The
  // upload's own title, when it reads "Artist - Title", tells.
  function namesFor(listed, uploadTitle) {
    const m = (uploadTitle ?? '').match(/^(.+?) [-–—] (.+)$/);
    const within = (name, text) => wordsOf(name).every((w) => hasWord(wordsOf(text), w));
    const swapped = m && within(listed.title, m[1]) && within(listed.artist, m[2]);
    return swapped ? { artist: listed.title, title: listed.artist } : { artist: listed.artist, title: listed.title };
  }

  // Punctuation inside a word does not split it: "L.F.T." is "LFT", "En:vy" is "Envy".
  const wordsOf = (text) =>
    (text ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/(?<=[\p{L}\p{N}])[.:'’](?=[\p{L}\p{N}])/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

  // Equal, or one typo apart ("djit" and "Dijit").
  function sameWord(a, b) {
    if (a === b) return true;
    if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    const rest = (x, skip) => x.slice(i + skip);
    return rest(a, 1) === rest(b, 1) || rest(a, 1) === rest(b, 0) || rest(a, 0) === rest(b, 1);
  }
  const hasWord = (words, word) => words.some((w) => sameWord(w, word));

  // The "Artist - Title" lines of a description, or [] if it has no tracklist.
  function listedSongs(description) {
    const songs = [];
    for (const raw of (description ?? '').split(/\r?\n/)) {
      const line = raw
        .replace(/(^|\s)@[\w-]+/g, '$1') // mentions
        .replace(/^\s*(\d{1,3}\s*[.)]\s*)?([[(]?\d{1,2}(:\d{2}){1,2}[\])]?)?[\s\-–—|]*/, '') // "12." and "[1:02:03]"
        .replace(/\s+/g, ' ')
        .trim();
      const m = line.match(/^(.+?) [-–—] (.+)$/);
      if (m && line.length <= 150 && wordsOf(m[1]).length && wordsOf(m[2]).length) songs.push({ artist: m[1], title: m[2] });
    }
    return songs.length >= 3 ? songs : [];
  }

  // Whether a recognised song is the one written on a line. Names are rarely
  // spelled the same, so the title has to fit and one artist word is enough.
  function isListedAs(listed, match) {
    const line = wordsOf(`${listed.artist} ${listed.title}`);
    const bare = (title) => wordsOf((title ?? '').replace(/[([].*?[)\]]/g, ' '));
    const name = wordsOf(`${match.artist} ${match.title}`);
    const fits = (words, within) => words.length > 0 && words.every((w) => hasWord(within, w));
    return (
      (fits(bare(match.title), line) || fits(bare(listed.title), wordsOf(match.title))) &&
      wordsOf(listed.artist).some((w) => hasWord(name, w))
    );
  }

  return { planSamples, keyOf, inStep, courseOf, buildTracklist, songsHeard, tempoCourse, namesFor, wordsOf, hasWord, listedSongs, isListedAs };
};
