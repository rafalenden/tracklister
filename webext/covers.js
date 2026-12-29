// Finds covers for the songs that Shazam has none for.
'use strict';

globalThis.tracklisterCovers = ({ rules: { keyOf, songsHeard, wordsOf, hasWord } }) => {
  // Shazam has no cover for some songs that Apple's iTunes catalogue does have
  // one for. Returns null when it has none either, and throws when it does not
  // answer (it allows about 20 searches a minute).
  async function findCover({ artist, title }) {
    const bare = (text) => wordsOf((text ?? '').replace(/[([].*?[)\]]/g, ' '));
    const within = (a, b) => a.length > 0 && a.every((w) => hasWord(b, w));
    const same = (a, b) => within(a, b) && within(b, a);
    if (!bare(title).length || !wordsOf(artist).length) return null;
    const u = new URL('https://itunes.apple.com/search');
    u.searchParams.set('term', [...wordsOf(artist), ...bare(title)].join(' '));
    u.searchParams.set('entity', 'song');
    u.searchParams.set('limit', '10');
    const res = await fetch(u, { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!res.ok) throw new Error(`iTunes answered HTTP ${res.status}`);
    // A wrong cover is worse than none, so the whole title has to fit. Artists
    // may be written in part ("Rhodes Kids" and "The Rhodes Kids").
    const found = ((await res.json()).results ?? []).filter((x) => {
      const [a, b] = [wordsOf(artist), wordsOf(x.artistName)];
      return x.artworkUrl100 && same(bare(title), bare(x.trackName)) && (within(a, b) || within(b, a));
    });
    const best = found.find((x) => same(wordsOf(title), wordsOf(x.trackName))) ?? found[0];
    return best?.artworkUrl100 ?? null;
  }

  // Looks up the covers Shazam did not have, one by one and once per visit, without
  // holding up what calls it. `show` and `save` are run for each one found.
  function coverFinder(samples, alive, show, save) {
    const asked = new Set();
    let finding = false;
    return async () => {
      if (finding) return;
      finding = true;
      try {
        while (alive()) {
          const entry = songsHeard(samples).find((e) => !e.match.artworkURL && !asked.has(e.key));
          if (!entry) break;
          asked.add(entry.key);
          const artworkURL = await findCover(entry.match);
          if (!alive()) return;
          if (!artworkURL) continue;
          for (const s of samples) {
            if (s.match && keyOf(s.match) === entry.key) s.match.artworkURL ??= artworkURL;
          }
          show();
          save();
        }
      } catch {
        // No answer: the next visit tries again.
        return;
      }
      finding = false;
    };
  }

  return { coverFinder };
};
