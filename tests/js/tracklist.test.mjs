import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fixtures, loadContent, response } from './load.mjs';

const api = await loadContent();
const toSamples = (list) => list.map(({ time, weak, rate, extra, checked, under, ...match }) => ({ time, match, weak, rate, extra, checked, under }));

// The same cases run against FileScanner in tests/swift.
describe('rules shared with the app', () => {
  for (const { genres, bpm, expected } of fixtures.tempos) {
    test(`tempo of ${genres.join(', ') || 'unknown genre'} at ${bpm} BPM`, () => {
      const [entry] = api.buildTracklist([{ time: 0, bpm, match: { artist: 'A', title: 'One', matchOffset: 0, genres } }]);
      assert.equal(entry.tempo.own, expected);
    });
  }
  for (const { seconds, text } of fixtures.timestamps) {
    test(`${seconds}s is shown as ${text}`, () => assert.equal(api.fmtTime(seconds), text));
  }
  for (const { name, samples, expected } of fixtures.tracklists) {
    test(name, () => {
      const got = api.buildTracklist(toSamples(samples)).map(({ match, start, first, last, hits, sure }) => ({
        artist: match.artist, title: match.title, start, first, last, hits, sure,
      }));
      assert.deepEqual(got, expected);
    });
  }
  for (const { name, samples, expected } of fixtures.heard) {
    test(name, () => {
      assert.deepEqual(api.songsHeard(toSamples(samples)).map(({ match, sure }) => ({ title: match.title, sure })), expected);
    });
  }
  test('copied text', () => {
    assert.equal(api.toText(api.buildTracklist(toSamples(fixtures.text.samples))), fixtures.text.expected);
  });
});

test('samples without a match are ignored', () => {
  assert.deepEqual(api.buildTracklist([{ time: 10, match: null }]), []);
});

test('a missing match offset starts the song at the sample', () => {
  assert.equal(api.buildTracklist([{ time: 40, match: { artist: 'A', title: 'One' } }])[0].start, 40);
});

test('building a tracklist leaves the samples in their order', () => {
  const samples = [{ time: 70, match: null }, { time: 10, match: null }];
  api.buildTracklist(samples);
  assert.deepEqual(samples.map((s) => s.time), [70, 10]);
});

describe('half or double the tempo', () => {
  // Samples of one song, half a minute apart, that play `speed` times as fast as it is.
  const tempo = (bpms, genres, speed = 1) =>
    api.buildTracklist(
      bpms.map((bpm, i) => ({ time: 10 + 30 * i, bpm, match: { artist: 'A', title: 'One', matchOffset: 30 * i * speed, ...(genres && { genres }) } }))
    )[0].tempo;

  test('dance music is counted the way DJs do', () => {
    assert.equal(tempo([87, 87], ['Dance']).own, 174);
    assert.equal(tempo([174, 174], ["Jungle/Drum'n'bass", 'Music']).own, 174);
    assert.equal(tempo([70, 70], ['Electronic']).own, 140);
    assert.equal(tempo([125, 125], ['Deep House']).own, 125);
  });
  test('other music is not', () => {
    assert.equal(tempo([180, 180], ['Hip-Hop/Rap']).own, 90);
    assert.equal(tempo([90, 90], ['Hip-Hop/Rap', 'Dance']).own, 90);
    assert.equal(tempo([172, 172], ['Pop']).own, 86);
    assert.equal(tempo([180, 180], ['Dancehall']).own, 90);
    assert.equal(tempo([176, 176], ['Downtempo', 'Electronic']).own, 88);
  });
  test('a song nothing is known about counts as dance music', () => {
    assert.equal(tempo([87, 87]).own, 174);
    assert.equal(tempo([87, 87], []).own, 174);
  });
  test('samples measured at half and at double agree', () => {
    // As scans saved earlier have them, with one that is off.
    assert.equal(tempo([116, 174, 87, 87.2], ['Dance']).own, 174);
    assert.equal(tempo([116, 174, 87, 87.2], ['Hip-Hop/Rap']).own, 87);
  });
  test('the tempo as played is doubled along with it', () => {
    // Drum and bass played 3% faster, measured at half its tempo.
    const { own, played, exact } = tempo([89.6, 89.6], ['Dance'], 1.03);
    assert.ok(Math.abs(own - 179.2 / 1.03) < 0.01, `${own}`);
    assert.equal(played, 179.2);
    assert.equal(exact, true);
  });
});

describe('the songs to show', () => {
  const heard = (list) => list.map(([time, artist, title, matchOffset]) => ({ time, match: { artist, title, matchOffset } }));
  const titles = (list) => api.songsHeard(heard(list)).map((e) => e.match.title);
  // Songs that were named once each.
  const guesses = (count) => Array.from({ length: count }, (_, i) => [90 + 100 * i, `Artist ${i}`, `Guess ${i}`, (i * 71) % 300]);
  // What came up more than twice in a live set of an artist that Shazam knows nothing by,
  // next to some 50 guesses: https://soundcloud.com/platform/stef
  const BY_CHANCE = [
    [2420, 'Mtizozo', 'Rural Soul', 214], [2430, 'Mtizozo', 'Rural Soul', 165], [2460, 'Mtizozo', 'Rural Soul', 220], [2470, 'Mtizozo', 'Rural Soul', 249],
    [2559, 'Kicks Like a Mule', 'The Bouncer', 354], [2640, 'Kicks Like a Mule', 'The Bouncer', 348], [2820, 'Kicks Like a Mule', 'The Bouncer', 355],
    [4740, 'Stooki Sound', 'Let Go', 10], [4980, 'Stooki Sound', 'Let Go', 14], [5010, 'Stooki Sound', 'Let Go', 11],
  ];
  // Loops of songs in a live set of the same artist, which had two or three guesses for
  // each: https://soundcloud.com/intercell/stef-mendesidis-live-at-intercell-x-bcco-ade
  const LOOPS = [
    [660, 'Stef Mendesidis', 'Cyberfox', 37], [690, 'Stef Mendesidis', 'Cyberfox', 17], [720, 'Stef Mendesidis', 'Cyberfox', 18], [780, 'Stef Mendesidis', 'Cyberfox', 95],
    [2880, 'Stef Mendesidis', 'Kinio', 162], [2910, 'Stef Mendesidis', 'Kinio', 45], [2970, 'Stef Mendesidis', 'Kinio', 105], [3030, 'Stef Mendesidis', 'Kinio', 49],
  ];

  test('are none where Shazam only guesses', () => {
    assert.deepEqual(titles([...guesses(50), ...BY_CHANCE]), []);
    assert.deepEqual(titles(guesses(1)), []);
    assert.deepEqual(titles([]), []);
  });
  test('are only those that play on where it mostly guesses', () => {
    const list = api.songsHeard(heard([...guesses(50), ...BY_CHANCE, [3400, 'A', 'One', 90], [3430, 'A', 'One', 120]]));
    assert.deepEqual(list.map((e) => [e.match.title, e.sure]), [['One', true]]);
    // A guess from before it says nothing about when it was started.
    assert.equal(list[0].start, 3310);
  });
  test('are certain if the description has them, even if they never play on', () => {
    const { samples } = fixtures.heard[0];
    const listed = toSamples(samples).map((s) => ({ ...s, listed: true }));
    assert.deepEqual(api.songsHeard(listed).map((e) => e.sure), [true, true, true]);
  });
  test('are also the loops of a live act that it knows', () => {
    const list = api.songsHeard(heard([...guesses(5), ...LOOPS]));
    assert.deepEqual(list.filter((e) => e.sure).map((e) => e.match.title), ['Cyberfox', 'Kinio']);
    assert.equal(list.length, 7, 'and the guesses, which are still to be checked');
  });
});

test('uncertain songs are copied unless the setting leaves them out', async () => {
  const { prefs, toText } = await loadContent();
  const entries = [
    { start: 10, sure: true, match: { artist: 'A', title: 'One' } },
    { start: 70, sure: false, match: { artist: 'B', title: 'Two' } },
  ];
  assert.equal(toText(entries), '0:10 A - One\n1:10 B - Two');
  prefs.skipUncertain = true;
  assert.equal(toText(entries), '0:10 A - One');
});

describe('tracklist in the description', () => {
  test('lines are read with numbers, times and mentions removed', () => {
    const text = 'My set\n\nTracklist:\n1. Yes Stanley - K?\n02) Nuri @nurivibes & The Lazy Jesus @thelazyjesus — Dutya\n[1:02:03] A-B – C\n4:20 D - E (F - G Remix)\n50 Cent - In Da Club';
    assert.deepEqual(api.listedSongs(text), [
      { artist: 'Yes Stanley', title: 'K?' },
      { artist: 'Nuri & The Lazy Jesus', title: 'Dutya' },
      { artist: 'A-B', title: 'C' },
      { artist: 'D', title: 'E (F - G Remix)' },
      { artist: '50 Cent', title: 'In Da Club' },
    ]);
  });
  test('ordinary text is not a tracklist', () => {
    assert.deepEqual(api.listedSongs('Recorded live - enjoy\nBooking: me@example.com'), []);
    assert.deepEqual(api.listedSongs(null), []);
  });
  test('recognised songs are found despite different spelling', () => {
    const same = (artist, title, gotArtist, gotTitle) => api.isListedAs({ artist, title }, { artist: gotArtist, title: gotTitle });
    assert.ok(same('Yes Stanley', 'K?', 'Donija', 'K? (Yes Stanley Remix)'));
    assert.ok(same('Banoozled', 'Khan VIP', 'Banoozled', 'Khan (VIP)'));
    assert.ok(same('djit', 'natfo', 'Dijit', 'Natfo (feat. SD)'));
    assert.ok(same('Mfinity', 'Contra & Saturna — What I Can Do (Mfinity Remix)', 'Saturna & CØNTRA', 'What I Can Do (Mfinity Remix)'));
    assert.ok(!same('Kursa & Alicia Kiah', 'Krubera', 'Kursa & Alicia Kiah', 'Benedict'));
    assert.ok(!same('Coen', 'Yokozuna', 'Someone', 'Yokozuna'));
  });
  test('a line written the wrong way round follows the upload', () => {
    assert.deepEqual(api.namesFor({ artist: 'Aliens', title: 'Jook & Boofy' }, 'Jook & Boofy - Aliens (Out now)'), { artist: 'Jook & Boofy', title: 'Aliens' });
    assert.deepEqual(api.namesFor({ artist: 'djit', title: 'natfo' }, 'PREMIERE : Dijit - Natfo'), { artist: 'djit', title: 'natfo' });
  });
});

describe('a song that guesses had cut in two', () => {
  const hits = (title, times, offset = (t) => t) => times.map((time) => ({ time, match: { artist: 'A', title, matchOffset: offset(time) } }));
  // Shazam's guesses, each of them once and found wrong.
  const guesses = (times) => times.map((time) => ({ time, checked: true, match: { artist: 'X', title: `Guess ${time}`, matchOffset: 0 } }));
  // The second half starts over, as when the DJ jumps back in the song.
  const back = (t) => t - 150;
  const list = (samples) => api.buildTracklist(samples).map((e) => [e.match.title, e.start, e.last, e.hits, e.sure]);

  test('is listed once', () => {
    assert.deepEqual(list([...hits('One', [10, 40]), ...guesses([70, 100, 130]), ...hits('One', [160, 190], back)]), [['One', 0, 190, 4, true]]);
  });
  test('is listed again after another song', () => {
    const between = hits('Two', [70, 100, 130, 160, 190], (t) => t - 70);
    assert.deepEqual(list([...hits('One', [10, 40]), ...between, ...guesses([195, 200, 205]), ...hits('One', [210, 240], back)]).map(([title]) => title), ['One', 'Two', 'One']);
  });
  test('is listed again after a long time', () => {
    const later = hits('One', [400, 430], (t) => t - 390);
    assert.deepEqual(list([...hits('One', [10, 40]), ...guesses([100, 200, 300]), ...later]).map(([title]) => title), ['One', 'One']);
  });
});

test('a song takes its cover from any of its samples', () => {
  const at = (time, artworkURL) => ({ time, match: { artist: 'A', title: 'One', matchOffset: time, artworkURL } });
  assert.equal(api.buildTracklist([at(10), at(40, 'https://img/one.jpg')])[0].match.artworkURL, 'https://img/one.jpg');
});

describe('cover search', () => {
  const search = async (song, results, status = 200) => {
    const { findCover } = await loadContent({
      fetch: async () => response({ results: results.map(([artistName, trackName, artworkUrl100]) => ({ artistName, trackName, artworkUrl100 })) }, status),
    });
    return findCover(song);
  };
  test('accepts the same song with the artist written differently', async () => {
    assert.equal(await search({ artist: 'Rhodes Kids', title: 'Winter Wonderland' }, [['The Rhodes Kids', 'Winter Wonderland', 'a']]), 'a');
  });
  test('rejects other songs and other artists', async () => {
    assert.equal(await search({ artist: 'Leroy Holmes', title: 'Good King Wenceslas' }, [['Ben Heppner', 'Good King Wenceslas', 'a']]), null);
    assert.equal(await search({ artist: 'A', title: 'One' }, [['A', 'One More Time', 'a']]), null);
  });
  test('prefers the exact version', async () => {
    assert.equal(await search({ artist: 'A', title: 'One (B Remix)' }, [['A', 'One', 'a'], ['A', 'One (B Remix)', 'b']]), 'b');
  });
  test('tells a refusal from an empty answer', async () => {
    await assert.rejects(search({ artist: 'A', title: 'One' }, [], 403));
  });
});

test('punctuation inside a name does not make it another artist', () => {
  assert.ok(api.isListedAs({ artist: 'En:vy', title: 'Damaio' }, { artist: 'Envy', title: 'Damaio' }));
  assert.ok(api.isListedAs({ artist: 'L.F.T.', title: 'Cursed Ship' }, { artist: 'LFT', title: 'Cursed Ship' }));
});

test('stationary offsets do not determine speed', () => {
  const samples = [10, 11].map((time) => ({ time, bpm: 120, match: { artist: 'A', title: 'One', matchOffset: 5 } }));
  const [entry] = api.buildTracklist(samples);
  assert.deepEqual(entry.tempo, { own: 120, played: 120, exact: false });
  assert.equal(entry.start, 5);
});

describe('the tempo of a set over time', () => {
  const { tempoCourse, songsHeard } = api;
  // One sample every half minute, of music without a name unless `genres` are given.
  const course = (bpms, genres) => {
    const samples = bpms.map((bpm, i) => ({ time: 30 * i, bpm, match: genres?.[i] ? { artist: 'A', title: genres[i], matchOffset: 30 * i, genres: [genres[i]] } : null }));
    return tempoCourse(samples, songsHeard(samples));
  };
  const tempos = (...args) => course(...args).map((x) => Math.round(x.bpm * 10) / 10);
  const times = (n, bpm) => Array(n).fill(bpm);

  test('follows what the DJ does, in small steps and large ones', () => {
    for (const bpms of [
      [...times(6, 145), ...times(6, 147), ...times(4, 152), ...times(4, 160)],
      [...times(8, 100), ...times(8, 130), ...times(8, 100)],
      [130, 131, 132, 133, 134, 135, 136],
    ]) assert.deepEqual(tempos(bpms), bpms);
  });
  test('takes no notice of a beat read at two thirds, four thirds, half or double of what it is', () => {
    const wrong = [...times(5, 146), 97.33, 146, 194.67, 146, 73, 146, 109.5, ...times(12, 97.33), ...times(5, 146), 97.33];
    assert.deepEqual(tempos(wrong), times(wrong.length, 146));
  });
  test('believes such a jump when it lasts', () => {
    const bpms = [...times(30, 96), ...times(30, 144)];
    assert.deepEqual(tempos(bpms), bpms);
  });
  test('leaves out what no other sample agrees with, and smooths small errors', () => {
    assert.deepEqual(course([...times(4, 144), 114.4, ...times(4, 144), 122]).map((x) => x.time), [0, 30, 60, 90, 150, 180, 210, 240]);
    assert.deepEqual(tempos([133, 133, 132.6, 133, 133]), times(5, 133));
    assert.deepEqual(tempos([null, undefined, 120, null]), []);
  });
  test('is never at a tempo that nothing was measured at', () => {
    // Both can be read as 107.
    const bpms = [...times(4, 160.5), ...times(4, 143)];
    assert.deepEqual(tempos(bpms), bpms);
    assert.deepEqual(tempos([97.33, 146, 146, 97.33, 146]), times(5, 146));
  });
  test('leaves out a tempo that is soon over, unless a song was heard at it', () => {
    // The intro of a set at 143, with a faint pulse and no beat.
    const intro = [160.55, 160.49, ...times(10, 143)];
    assert.deepEqual(course(intro).map((x) => x.time), Array.from({ length: 10 }, (_, i) => 60 + 30 * i));
    assert.deepEqual(tempos(intro), times(10, 143));
    assert.deepEqual(tempos([...times(8, 143), ...times(3, 160), ...times(8, 143)]), times(16, 143));
    for (const [bpms, songs] of [
      [[...times(2, 160), ...times(10, 143)], times(2, 'Techno')],
      [[...times(4, 160), ...times(10, 143)]],
      [times(2, 160)], // nothing else is known yet
    ]) assert.deepEqual(tempos(bpms, songs), bpms);
  });
  test('counts hip-hop at 90, also where it has no name', () => {
    const rap = 'Hip-Hop/Rap';
    assert.deepEqual(tempos(times(8, 180), [rap, rap, null, null, null, rap, rap, null]), times(8, 90));
  });
  test('counts what has no name like most songs of the set', () => {
    // Reggae at 85, which is measured as 170. Few of its songs are known.
    const bpms = [...times(6, 170), ...times(12, 166), ...times(12, 174)];
    const known = (genre) => bpms.map((_, i) => (i % 10 === 2 ? genre : null));
    assert.deepEqual(tempos(bpms, known('Reggae')), bpms.map((x) => x / 2));
    assert.deepEqual(tempos(bpms, known('Techno')), bpms);
    assert.deepEqual(tempos(bpms), bpms);
  });
  test('is as measured where nothing is known, not at half of it to make the changes smaller', () => {
    const bpms = [...times(20, 183), ...times(20, 100)];
    assert.deepEqual(tempos(bpms), bpms);
  });
  test('does not fall to half when a song of such a style is played fast', () => {
    const bpms = [...times(10, 152), ...times(6, 160)];
    assert.deepEqual(tempos(bpms, [...times(10, 'Techno'), 'Rap', 'Rap', 'Rap', null, null, null]), bpms);
  });
  test('goes by the samples in order of time, without those underneath another song', () => {
    const samples = [{ time: 60, bpm: 120 }, { time: 0, bpm: 120 }, { time: 30, bpm: 90, under: true }].map((s) => ({ ...s, match: null }));
    assert.deepEqual(tempoCourse(samples, []), [{ time: 0, bpm: 120 }, { time: 60, bpm: 120 }]);
  });
});
