import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fakeStorage, loadContent } from './load.mjs';

const match = {
  artist: 'AC/DC',
  title: 'Who & What?',
  appleMusicURL: 'https://music.apple.com/us/album/x/1?i=42',
  webURL: 'https://www.shazam.com/track/7',
};

describe('service links', () => {
  test('every service but Deezer, Discogs and Songlink is on by default, in order', async () => {
    const { serviceLinks, SERVICE_IDS } = await loadContent();
    const off = ['Deezer', 'Discogs', 'Songlink'];
    assert.deepEqual(serviceLinks(match).map(([id]) => id), SERVICE_IDS.filter((id) => !off.includes(id)));
  });
  test('copying the song comes last, after Songlink', async () => {
    const { prefs, serviceLinks } = await loadContent();
    for (const s of prefs.services) s.on = true;
    assert.deepEqual(serviceLinks(match).slice(-2).map(([id]) => id), ['Songlink', 'Copy song']);
  });
  test('searches are escaped', async () => {
    const { serviceLinks } = await loadContent();
    const links = Object.fromEntries(serviceLinks(match));
    assert.equal(links.Spotify, 'https://open.spotify.com/search/AC%2FDC%20Who%20%26%20What%3F');
    assert.equal(new URL(links.YouTube).searchParams.get('search_query'), 'AC/DC Who & What?');
  });
  test('only https links from a match are used', async () => {
    const { prefs, serviceLinks } = await loadContent();
    for (const s of prefs.services) s.on = true;
    const ids = serviceLinks({ ...match, appleMusicURL: 'javascript:alert(1)', webURL: 'http://shazam.com' }).map(([id]) => id);
    for (const id of ['Apple Music', 'Shazam', 'Songlink']) assert.ok(!ids.includes(id), id);
  });
  test('a song found through its SoundCloud upload links to it', async () => {
    const { serviceLinks } = await loadContent();
    const link = serviceLinks({ artist: 'A', title: 'One', soundcloudURL: 'https://soundcloud.com/a/one' }).find(([id]) => id === 'SoundCloud');
    assert.deepEqual(link, ['SoundCloud', 'https://soundcloud.com/a/one', 'SoundCloud']);
  });
  test('a song is copied as one line with its artist', async () => {
    const { serviceLinks } = await loadContent();
    const text = (m) => serviceLinks(m).find(([id]) => id === 'Copy song')?.[1];
    assert.equal(text(match), 'AC/DC - Who & What?');
    assert.equal(text({ artist: 'A\nB', title: ' One ' }), 'A B - One');
    assert.equal(text({ title: 'One' }), 'One');
  });
  test('a match without a name has no searches', async () => {
    const { serviceLinks } = await loadContent();
    assert.deepEqual(serviceLinks({}), []);
  });
  test('song.link uses the song id when there is one', async () => {
    const { songLink } = await loadContent();
    assert.equal(songLink(match.appleMusicURL), 'https://song.link/i/42');
    assert.equal(songLink('https://music.apple.com/album/1'), 'https://song.link/https%3A%2F%2Fmusic.apple.com%2Falbum%2F1');
  });
});

describe('links that the user added', () => {
  // What a song has for one of them, or undefined.
  const linkFor = async (url, { name = '', song = match } = {}) => {
    const { prefs, serviceLinks } = await loadContent();
    prefs.services = [{ id: 'own-1', on: true, name, url }];
    return serviceLinks(song)[0];
  };

  test('have the song in place of {query}, {artist} and {title}', async () => {
    const [id, href, title, own] = await linkFor('https://www.example.com/?q={query}', { name: ' Example ' });
    assert.deepEqual([id, href, title], ['own-1', 'https://www.example.com/?q=AC%2FDC%20Who%20%26%20What%3F', 'Search on Example']);
    assert.deepEqual(own, { name: 'Example', copy: null, web: true });
    assert.equal((await linkFor('https://example.com/{artist}/{title}'))[1], 'https://example.com/AC%2FDC/Who%20%26%20What%3F');
  });
  test('can open an app', async () => {
    const [, href, title, own] = await linkFor('spotify:search:{query}');
    assert.deepEqual([href, title, own.web], ['spotify:search:AC%2FDC%20Who%20%26%20What%3F', 'Search on spotify', false]);
  });
  test('copy the song where there is no place for it in the address', async () => {
    const [, href, title, own] = await linkFor('myapp://open', { name: 'My app' });
    assert.deepEqual([href, title, own.copy], ['myapp://open', 'Open My app and copy artist and title', 'AC/DC Who & What?']);
  });
  test('go by their website or app without a name', async () => {
    const { serviceName } = await loadContent();
    const nameOf = (url, name = '') => serviceName({ id: 'own-1', name, url });
    assert.equal(nameOf('https://www.example.com/?q={query}'), 'example.com');
    assert.equal(nameOf('myapp:search:{query}'), 'myapp');
    assert.equal(nameOf('https://example.com', 'Mine'), 'Mine');
    assert.equal(nameOf('exam'), '');
  });
  test('are left out while they lead nowhere, ask for something else or would run a script', async () => {
    const { isLink } = await loadContent();
    for (const url of [
      '', 'example.com/{query}', 'https://', 'https://example.com/?q={qeury}', 'https://example.com/{toString}',
      'javascript:alert("{query}")', ' JavaScript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,{query}', 'file:///etc/hosts',
    ]) {
      assert.equal(await linkFor(url), undefined, url);
      assert.equal(isLink(url), false, url);
    }
    // Nor can a song make a script out of an address.
    assert.equal(await linkFor('{artist}:{title}', { song: { artist: 'javascript', title: 'alert(1)' } }), undefined);
    assert.equal(await linkFor('https://example.com/?q={query}', { song: {} }), undefined);
  });
  test('stay in their place among the services, with their switch', async () => {
    const own = { id: 'own-1', on: true, name: 'Mine', url: 'https://example.com/{query}' };
    const off = { ...own, id: 'own-2', on: false };
    const broken = [{ id: 'own-3', on: true }, { id: 'own-4', on: true, name: 'No address' }, null];
    const storage = fakeStorage({ prefs: { services: [{ id: 'Tidal', on: true }, own, off, ...broken, { id: 'Spotify', on: true }] } });
    const { prefs, serviceLinks, SERVICE_IDS } = await loadContent({ storage });
    assert.deepEqual(prefs.services.slice(0, 4), [{ id: 'Tidal', on: true }, own, off, { id: 'Spotify', on: true }]);
    assert.equal(prefs.services.length, SERVICE_IDS.length + 2);
    assert.deepEqual(serviceLinks(match).slice(0, 3).map(([id]) => id), ['Tidal', 'own-1', 'Spotify']);
  });
  test('are there on the other open pages too, which do not put back the old services', async () => {
    const storage = fakeStorage();
    const [one, other] = [await loadContent({ storage }), await loadContent({ storage })];
    const link = Object.assign(one.newLink(), { name: 'Mine', url: 'https://example.com/{query}' });
    one.prefs.services.push(link);
    const kept = one.prefs.services;
    await one.savePrefs();
    assert.equal(one.prefs.services, kept, 'the page that saved goes on with what it has');
    assert.deepEqual(other.prefs.services.at(-1), link);
    other.prefs.flipped = true;
    await other.savePrefs();
    assert.deepEqual((await loadContent({ storage })).prefs.services.at(-1), link);
  });
});

describe('preferences', () => {
  test('saved order and switches are applied; unknown services go, new ones are added', async () => {
    const storage = fakeStorage({
      prefs: { services: [{ id: 'Tidal', on: true }, { id: 'Napster', on: true }, { id: 'Spotify', on: false }], flipped: true, skipUncertain: true },
    });
    const { prefs, serviceLinks, SERVICE_IDS } = await loadContent({ storage });
    assert.deepEqual(prefs.services.slice(0, 2), [{ id: 'Tidal', on: true }, { id: 'Spotify', on: false }]);
    assert.deepEqual(prefs.services.map((s) => s.id).sort(), [...SERVICE_IDS].sort());
    assert.equal(prefs.flipped, true);
    assert.equal(prefs.skipUncertain, true);
    const ids = serviceLinks(match).map(([id]) => id);
    assert.equal(ids[0], 'Tidal');
    assert.ok(!ids.includes('Spotify'));
    assert.equal(prefs.services.find((s) => s.id === 'Deezer').on, false);
  });
  test('a service that is off by default stays on once the user switched it on', async () => {
    const storage = fakeStorage({ prefs: { services: [{ id: 'Discogs', on: true }] } });
    const { prefs } = await loadContent({ storage });
    assert.deepEqual(prefs.services[0], { id: 'Discogs', on: true });
  });
  test('Songlink keeps the place and the switch it had as "More…"', async () => {
    const storage = fakeStorage({ prefs: { services: [{ id: 'More…', on: false }, { id: 'Tidal', on: true }] } });
    const { prefs } = await loadContent({ storage });
    assert.deepEqual(prefs.services.slice(0, 2), [{ id: 'Songlink', on: false }, { id: 'Tidal', on: true }]);
    assert.equal(prefs.services.filter((s) => s.id === 'Songlink').length, 1);
  });
  test('the BPM line shows until it is switched off, also with settings from before it was there', async () => {
    const lineWith = async (prefs) => (await loadContent({ storage: fakeStorage(prefs && { prefs }) })).prefs.tempoLine;
    assert.equal(await lineWith(), true);
    assert.equal(await lineWith({ services: [], skipUncertain: true }), true);
    assert.equal(await lineWith({ services: [], tempoLine: false }), false);
  });
  test('only a color is taken for the color of the BPM line', async () => {
    const colorWith = async (tempoColor) => (await loadContent({ storage: fakeStorage({ prefs: { services: [], tempoColor } }) })).prefs.tempoColor;
    for (const color of ['#39ff14', 'rainbow']) assert.equal(await colorWith(color), color);
    for (const other of [undefined, null, 'red', 'Rainbow', '#fff', '#39ff14; }']) assert.equal(await colorWith(other), null);
  });
  describe('the color of the BPM line', () => {
    const SOUNDCLOUD = 'https://soundcloud.com/';
    const YOUTUBE = 'https://www.youtube.com/';
    const MIXCLOUD = 'https://www.mixcloud.com/';
    const open = (storage, address) => loadContent({ storage, location: new URL(address), window: { addEventListener() {} } });
    const colorsIn = (storage) => Promise.all([SOUNDCLOUD, YOUTUBE, MIXCLOUD].map(async (address) => (await open(storage, address)).prefs.tempoColor));
    const pick = (page, color) => {
      page.prefs.tempoColor = color;
      return page.savePrefs();
    };

    test('is picked for one site, also while pages of the others are open', async () => {
      const storage = fakeStorage();
      const [soundcloud, youtube] = [await open(storage, SOUNDCLOUD), await open(storage, YOUTUBE)];
      await pick(soundcloud, '#39ff14');
      assert.deepEqual(await colorsIn(storage), ['#39ff14', null, null]);
      await pick(youtube, 'rainbow');
      assert.deepEqual(await colorsIn(storage), ['#39ff14', 'rainbow', null]);
      await pick(soundcloud, null);
      assert.deepEqual(await colorsIn(storage), [null, 'rainbow', null]);
    });
    test('stays what it was on all sites until another is picked there', async () => {
      const storage = fakeStorage({ prefs: { services: [], tempoColor: '#39ff14' } });
      const [soundcloud, youtube] = [await open(storage, SOUNDCLOUD), await open(storage, YOUTUBE)];
      await pick(soundcloud, null);
      assert.deepEqual(await colorsIn(storage), [null, '#39ff14', '#39ff14']);
      await pick(youtube, '#ffe600');
      assert.deepEqual(await colorsIn(storage), [null, '#ffe600', '#39ff14']);
    });
    test('is the only setting that a site has of its own', async () => {
      const storage = fakeStorage();
      const soundcloud = await open(storage, SOUNDCLOUD);
      Object.assign(soundcloud.prefs, { tempoLine: false, skipUncertain: true });
      await soundcloud.savePrefs();
      const { prefs } = await open(storage, YOUTUBE);
      assert.deepEqual([prefs.tempoLine, prefs.skipUncertain], [false, true]);
    });
  });
  test('defaults stay when storage fails', async () => {
    const storage = { ...fakeStorage(), get: () => Promise.reject(new Error('no storage')) };
    const { prefs } = await loadContent({ storage });
    assert.deepEqual(prefs.services.filter((s) => !s.on).map((s) => s.id), ['Deezer', 'Discogs', 'Songlink']);
    assert.equal(prefs.flipped, false);
  });
});
