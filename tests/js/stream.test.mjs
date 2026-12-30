import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadContent, response } from './load.mjs';

const api = await loadContent();
const transcoding = (mime_type, protocol = 'hls', extra = {}) => ({
  url: 'https://api-v2.soundcloud.com/media/1/stream/hls', format: { mime_type, protocol }, ...extra,
});
const playlistOf = (count, duration) => {
  const segments = Array.from({ length: count }, (_, i) => ({ url: `s${i}`, start: i * duration, duration }));
  return { segments, duration: count * duration };
};

describe('track page detection', () => {
  for (const path of ['/user/track', '/user/track/', '/user/track/s-secret']) {
    test(`${path} is a track`, () => assert.ok(api.looksLikeTrackPath(path)));
  }
  for (const path of ['/', '/user', '/user/sets', '/user/sets/mix', '/discover/sets', '/you/library', '/user/track/recommended', '/a/b/s-c/d']) {
    test(`${path} is not a track`, () => assert.ok(!api.looksLikeTrackPath(path)));
  }
});

describe('page data', () => {
  const load = async (body, status) => {
    const { loadHydration } = await loadContent({ fetch: async () => response(body, status) });
    return loadHydration('https://soundcloud.com/user/track');
  };

  test('hydration is read out of the page', async () => {
    const html = '<script>window.__sc_hydration = [{"hydratable":"sound","data":{"id":1,"tags":["a"]}}];</script>';
    assert.deepEqual(await load(html), [{ hydratable: 'sound', data: { id: 1, tags: ['a'] } }]);
  });
  test('missing or broken hydration gives an empty list', async () => {
    assert.deepEqual(await load('<html></html>'), []);
    assert.deepEqual(await load('<script>window.__sc_hydration = [oops];</script>'), []);
  });
  test('an HTTP error is reported', () => assert.rejects(load('', 404), /HTTP 404/));

  test('the client id comes from hydration first, then from past requests', async () => {
    const { clientIdFromPage } = await loadContent({
      performance: {
        getEntriesByType: () => [
          { name: 'https://example.com/?client_id=wrong' },
          { name: 'https://api-v2.soundcloud.com/me' },
          { name: 'https://api-v2.soundcloud.com/tracks?client_id=used' },
        ],
      },
    });
    assert.equal(clientIdFromPage([{ hydratable: 'apiClient', data: { id: 'hydrated' } }]), 'hydrated');
    assert.equal(clientIdFromPage([]), 'used');
    assert.equal(api.clientIdFromPage([]), null);
  });

  test('a set comes with the heights of its waveform, if they can be had', async () => {
    const asked = [];
    const load = async (minutes, waveform) => {
      const sound = { id: 1, kind: 'track', duration: minutes * 60_000, waveform_url: 'https://wave.sndcdn.com/a_m.json' };
      const html = `<script>window.__sc_hydration = ${JSON.stringify([{ hydratable: 'sound', data: sound }])};</script>`;
      const location = new URL('https://soundcloud.com/');
      const { site } = await loadContent({
        location,
        fetch: async (url) => (asked.push(url), url === sound.waveform_url ? waveform() : response(html)),
      });
      location.pathname = '/user/track';
      return (await site.loadTrack()).outline;
    };
    assert.deepEqual(await load(60, () => response({ samples: [3, 9] })), [3, 9]);
    const failures = [() => response('', 404), () => response({}), () => response({ samples: [] }), () => Promise.reject(new Error('offline'))];
    for (const waveform of failures) assert.equal(await load(60, waveform), null);
    asked.length = 0;
    assert.equal(await load(5, () => response({ samples: [3, 9] })), undefined);
    assert.equal(asked.length, 1, 'a song has no use for it');
  });
});

describe('choosing a stream', () => {
  const pick = (...transcodings) => api.pickTranscoding({ media: { transcodings } });

  test('MP3 is preferred over AAC', () => {
    const mp3 = transcoding('audio/mpeg');
    assert.equal(pick(transcoding('audio/mp4; codecs="mp4a.40.2"'), mp3), mp3);
  });
  test('the adaptive audio/mpegurl preset is not mistaken for MP3', () => {
    assert.equal(pick(transcoding('audio/mpegurl')), null);
  });
  test('Opus, encrypted and progressive streams are not used', () => {
    assert.equal(pick(transcoding('audio/ogg; codecs="opus"'), transcoding('audio/mp4', 'cbc-encrypted-hls'), transcoding('audio/mpeg', 'progressive')), null);
  });
  test('a track without media has no stream', () => assert.equal(api.pickTranscoding({}), null));
});

describe('HLS playlists', () => {
  const base = 'https://cf-hls-media.sndcdn.com/playlist/x/playlist.m3u8?sig=1';

  test('segments get absolute addresses and running start times', () => {
    const pl = api.parsePlaylist('#EXTM3U\r\n#EXTINF:10.5,\r\na.mp3?k=1\r\n#EXTINF:4,\r\nhttps://other.sndcdn.com/b.mp3\r\n#EXT-X-ENDLIST', base);
    assert.deepEqual(pl, {
      variant: null,
      init: null,
      encrypted: false,
      duration: 14.5,
      segments: [
        { url: 'https://cf-hls-media.sndcdn.com/playlist/x/a.mp3?k=1', start: 0, duration: 10.5 },
        { url: 'https://other.sndcdn.com/b.mp3', start: 10.5, duration: 4 },
      ],
    });
  });
  test('the fMP4 init segment is found', () => {
    assert.equal(api.parsePlaylist('#EXT-X-MAP:URI="init.mp4"', base).init, 'https://cf-hls-media.sndcdn.com/playlist/x/init.mp4');
  });
  test('encryption is detected, METHOD=NONE is not encryption', () => {
    assert.equal(api.parsePlaylist('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"', base).encrypted, true);
    assert.equal(api.parsePlaylist('#EXT-X-KEY:METHOD=NONE', base).encrypted, false);
  });
  test('a master playlist points to its first variant', () => {
    const pl = api.parsePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nhigh.m3u8', base);
    assert.equal(pl.variant, 'https://cf-hls-media.sndcdn.com/playlist/x/low.m3u8');
  });
});

describe('resolving a stream', () => {
  const track = { track_authorization: 'auth', media: { transcodings: [transcoding('audio/mpeg', 'hls', { snipped: true })] } };
  const resolve = async (playlists, { cookie = '', status = 200 } = {}) => {
    const requests = [];
    const { resolvePlaylist } = await loadContent({
      document: { cookie, querySelector: () => null },
      fetch: async (url, init) => {
        requests.push({ url: String(url), headers: init?.headers });
        if (requests.length === 1) return response({ url: 'https://cdn.sndcdn.com/first.m3u8' }, status);
        return response(playlists[String(url)]);
      },
    });
    return { pl: await resolvePlaylist(track, 'client'), requests };
  };

  test('credentials are sent to the API only, and a variant is followed', async () => {
    const { pl, requests } = await resolve(
      {
        'https://cdn.sndcdn.com/first.m3u8': '#EXT-X-STREAM-INF:BANDWIDTH=1\nsecond.m3u8',
        'https://cdn.sndcdn.com/second.m3u8': '#EXTINF:10,\na.mp3',
      },
      { cookie: 'a=b; oauth_token=tok%2Den' }
    );
    const api = new URL(requests[0].url);
    assert.equal(api.searchParams.get('client_id'), 'client');
    assert.equal(api.searchParams.get('track_authorization'), 'auth');
    assert.equal(requests[0].headers.Authorization, 'OAuth tok-en');
    assert.ok(requests.slice(1).every((r) => !r.headers));
    assert.equal(pl.segments[0].url, 'https://cdn.sndcdn.com/a.mp3');
    assert.equal(pl.ext, 'mp3');
    assert.equal(pl.snipped, true);
  });
  test('unusable streams are refused with a reason', async () => {
    const first = 'https://cdn.sndcdn.com/first.m3u8';
    await assert.rejects(resolve({ [first]: '#EXT-X-KEY:METHOD=AES-128\n#EXTINF:1,\na' }), /encrypted/);
    await assert.rejects(resolve({ [first]: '#EXTM3U' }), /empty/);
    await assert.rejects(resolve({}, { status: 403 }), /HTTP 403/);
    await assert.rejects(api.resolvePlaylist({}, 'client'), /no stream/);
  });
});

describe('sample plan', () => {
  test('one sample per step, coarse to fine, each segment at most once', () => {
    const pl = playlistOf(30, 10); // 5 minutes
    const plan = api.planSamples(pl);
    const times = plan.map((i) => pl.segments[i].start);
    assert.deepEqual([...times].sort((a, b) => a - b), [10, 40, 70, 100, 130, 160, 190, 220, 250, 280]);
    assert.deepEqual(times, [10, 130, 250, 70, 190, 40, 100, 160, 220, 280]);
  });
  test('nothing is sampled too close to the end', () => {
    const pl = playlistOf(5, 10);
    assert.ok(api.planSamples(pl).every((i) => pl.segments[i].start + api.CFG.window / 2 < pl.duration));
  });
  test('a very short track still gets a sample', () => {
    assert.deepEqual(api.planSamples(playlistOf(1, 8)), [0]);
  });
  test('a slice has enough segments for one window, and no more than 12', () => {
    assert.deepEqual(api.sliceFor(playlistOf(10, 5), 2), { time: 10, segments: ['s2', 's3', 's4'] });
    assert.deepEqual(api.sliceFor(playlistOf(10, 5), 9).segments, ['s9']);
    assert.equal(api.sliceFor(playlistOf(100, 0.5), 0).segments.length, 12);
  });
});
