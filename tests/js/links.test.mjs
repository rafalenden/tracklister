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
  for (const [name, key] of [['BPM line', 'tempoLine'], ['3Band waveform', 'bands']]) {
    test(`the ${name} shows until it is switched off, also with settings from before it was there`, async () => {
      const shownWith = async (prefs) => (await loadContent({ storage: fakeStorage(prefs && { prefs }) })).prefs[key];
      assert.equal(await shownWith(), true);
      assert.equal(await shownWith({ services: [], skipUncertain: true }), true);
      assert.equal(await shownWith({ services: [], [key]: false }), false);
    });
  }
  test('only a color is taken for the color of the BPM line', async () => {
    const colorWith = async (tempoColor) => (await loadContent({ storage: fakeStorage({ prefs: { services: [], tempoColor } }) })).prefs.tempoColor;
    for (const color of ['#39ff14', 'rainbow']) assert.equal(await colorWith(color), color);
    for (const other of [undefined, null, 'red', 'Rainbow', '#fff', '#39ff14; }']) assert.equal(await colorWith(other), null);
  });
  test('defaults stay when storage fails', async () => {
    const storage = { ...fakeStorage(), get: () => Promise.reject(new Error('no storage')) };
    const { prefs } = await loadContent({ storage });
    assert.deepEqual(prefs.services.filter((s) => !s.on).map((s) => s.id), ['Deezer', 'Discogs', 'Songlink']);
    assert.equal(prefs.flipped, false);
  });
});
