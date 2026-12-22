import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fixtures, loadContent, response } from './load.mjs';

const api = await loadContent();
const toSamples = (list) => list.map(({ time, weak, rate, extra, checked, under, ...match }) => ({ time, match, weak, rate, extra, checked, under }));

// The same cases run against FileScanner in tests/swift.
describe('rules shared with the app', () => {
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
