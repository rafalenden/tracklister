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

  // The artist and the title, as one would type them into a search.
  const searchText = ({ artist, title }) => `${artist ?? ''} ${title ?? ''}`.trim();

  const PLACEHOLDER = /\{(\w+)\}/g;
  // These would run or show something of their own instead of leading somewhere.
  const BLOCKED = new Set(['javascript:', 'vbscript:', 'data:', 'blob:', 'about:', 'file:']);

  // An address that the user made, with the song in place of {artist}, {title}, or {query} for
  // both. Null for one that asks for anything else, or that leads to no website and no app.
  function fillLink(address, match) {
    const values = { artist: match.artist ?? '', title: match.title ?? '', query: searchText(match) };
    const link = address.trim().replace(PLACEHOLDER, (all, name) => (Object.hasOwn(values, name) ? encodeURIComponent(values[name]) : all));
    if (link.search(PLACEHOLDER) >= 0) return null;
    try {
      return BLOCKED.has(new URL(link).protocol) ? null : link;
    } catch {
      return null;
    }
  }
  const EXAMPLE = { artist: 'Artist', title: 'Title' };
  const isLink = (address) => fillLink(address, EXAMPLE) !== null;
  const isWeb = (link) => /^https?:/i.test(link);

  // What a service is called. A link of the user's own without a name goes by its website or
  // the app that it opens, and has no name before it leads anywhere.
  function serviceName({ id, name, url }) {
    if (url === undefined) return id;
    const link = name.trim() ? null : fillLink(url, EXAMPLE);
    if (!link) return name.trim();
    const { hostname, protocol } = new URL(link);
    return isWeb(link) ? hostname.replace(/^www\./, '') : protocol.slice(0, -1);
  }

  // One that the user added, as below. Some apps can be opened by a link but not told what to
  // search for: without a place for the song in it, the song is copied, to be pasted there.
  function ownLink(service, match) {
    const link = fillLink(service.url, match);
    if (!link) return null;
    const name = serviceName(service);
    const copy = service.url.search(PLACEHOLDER) < 0 ? searchText(match) : null;
    return [service.id, link, copy ? `Open ${name} and copy artist and title` : `Search on ${name}`, { name, copy, web: isWeb(link) }];
  }

  // Links for one matched song, in the user's order and without the services
  // they switched off. Apple Music and Shazam are exact (they come from the
  // match); the others open that service's search for the song, and Songlink
  // has the exact page on many services. "Copy song"
  // has the text to copy in place of an address. The user's own come with what
  // else there is to know about them.
  function serviceLinks(match) {
    const https = (u) => (/^https:\/\//.test(u ?? '') ? u : null);
    const q = encodeURIComponent(searchText(match));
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
    const linkTo = (service) => {
      if (service.url !== undefined) return q && ownLink(service, match);
      const { id } = service;
      return urls[id] && [id, urls[id], titles[id] ?? (exact.has(id) ? id : `Search on ${id}`)];
    };
    return prefs.services.filter((x) => x.on).map(linkTo).filter(Boolean);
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

  return { serviceLinks, serviceName, isLink, copyText, copyAction };
};
