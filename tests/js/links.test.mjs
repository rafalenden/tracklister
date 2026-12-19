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
  test('every service is offered by default, in order', async () => {
    const { serviceLinks, SERVICE_IDS } = await loadContent();
    assert.deepEqual(serviceLinks(match).map(([id]) => id), SERVICE_IDS);
  });
  test('searches are escaped', async () => {
    const { serviceLinks } = await loadContent();
    const links = Object.fromEntries(serviceLinks(match));
    assert.equal(links.Spotify, 'https://open.spotify.com/search/AC%2FDC%20Who%20%26%20What%3F');
    assert.equal(new URL(links.YouTube).searchParams.get('search_query'), 'AC/DC Who & What?');
  });
  test('only https links from a match are used', async () => {
    const { serviceLinks } = await loadContent();
    const ids = serviceLinks({ ...match, appleMusicURL: 'javascript:alert(1)', webURL: 'http://shazam.com' }).map(([id]) => id);
    for (const id of ['Apple Music', 'Shazam', 'More…']) assert.ok(!ids.includes(id), id);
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
  });
  test('defaults stay when storage fails', async () => {
    const storage = { ...fakeStorage(), get: () => Promise.reject(new Error('no storage')) };
    const { prefs } = await loadContent({ storage });
    assert.ok(prefs.services.every((s) => s.on));
    assert.equal(prefs.flipped, false);
  });
});
