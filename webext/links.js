// What the user can take a song elsewhere with: its links on other services, and the
// tracklist as text.
'use strict';

globalThis.tracklisterLinks = ({ prefs, fmtTime }) => {
  // "Artist - Title" on one line.
  const songName = (match) => [match.artist, match.title].filter(Boolean).join(' - ').replace(/\s+/g, ' ').trim();

  // song.link's page for an Apple Music link. The song id form is used when
  // the link has one, so the address never carries a second URL inside it.
  function songLink(apple) {
    try {
      const id = new URL(apple).searchParams.get('i');
      if (/^\d+$/.test(id ?? '')) return `https://song.link/i/${id}`;
    } catch {
      // Fall through to the generic form.
    }
    return `https://song.link/${encodeURIComponent(apple)}`;
  }

  // Links for one matched song, in the user's order and without the services
  // they switched off. Apple Music and Shazam are exact (they come from the
  // match); the others open that service's search for the song, and Songlink
  // has the exact page on many services. "Copy song"
  // has the text to copy in place of an address.
  function serviceLinks(match) {
    const https = (u) => (/^https:\/\//.test(u ?? '') ? u : null);
    const q = encodeURIComponent(`${match.artist ?? ''} ${match.title ?? ''}`.trim());
    const apple = https(match.appleMusicURL);
    const shazam = https(match.webURL);
    const original = https(match.soundcloudURL);
    const urls = {
      'Apple Music': apple,
      Shazam: shazam,
      Spotify: q && `https://open.spotify.com/search/${q}`,
      YouTube: q && `https://www.youtube.com/results?search_query=${q}`,
      Bandcamp: q && `https://bandcamp.com/search?q=${q}&item_type=t`,
      Beatport: q && `https://www.beatport.com/search?q=${q}`,
      SoundCloud: original ?? (q && `https://soundcloud.com/search/sounds?q=${q}`),
      Tidal: q && `https://tidal.com/search?q=${q}`,
      Deezer: q && `https://www.deezer.com/search/${q}`,
      Discogs: q && `https://www.discogs.com/search/?q=${q}&type=all`,
      Songlink: apple && songLink(apple),
      'Copy song': songName(match),
    };
    const titles = { Songlink: 'More services on Songlink', 'Copy song': 'Copy artist and title' };
    const exact = new Set(['Apple Music', 'Shazam', ...(original ? ['SoundCloud'] : [])]);
    return prefs.services
      .filter((x) => x.on && urls[x.id])
      .map(({ id }) => [id, urls[id], titles[id] ?? (exact.has(id) ? id : `Search on ${id}`)]);
  }

  const copyText = (text, from) => (from.ownerDocument.defaultView ?? window).navigator.clipboard.writeText(text);

  // One "1:05:30 Artist - Title" line per song: the bare timestamp at the start
  // of the line is the form SoundCloud turns into a link that seeks the track.
  // With the "skip uncertain" setting on, the dimmed rows are left out.
  const toText = (entries, timeOf = fmtTime) =>
    entries.filter((e) => !prefs.skipUncertain || e.sure).map((e) => `${timeOf(e.start)} ${songName(e.match)}`).join('\n');

  // The button that copies what `entries()` gives at that moment.
  const copyAction = (entries, timeOf) => ({
    label: 'Copy tracklist',
    primary: true,
    onClick: async (btn) => {
      await copyText(toText(entries(), timeOf), btn);
      btn.textContent = 'Copied';
      setTimeout(() => (btn.textContent = btn.dataset.label), 1500);
    },
  });

  return { serviceLinks, copyText, copyAction };
};
