// Runs inside YouTube's own page (not the extension's isolated world) so it can
// talk to the player. On the page that is being watched it tells which video that
// is and what YouTube knows about it, and of a live stream it hands over the audio
// that was just heard. The content script also opens the same page in a hidden
// frame, where this jumps through the video and hands over the audio that the
// player loads. Nothing is ever played there.
(() => {
  'use strict';

  const player = () => document.querySelector('#movie_player');

  function describeVideo() {
    const details = player()?.getPlayerResponse?.()?.videoDetails;
    if (!details) return null;
    return {
      id: details.videoId,
      title: details.title,
      seconds: Number(details.lengthSeconds) || 0,
      live: !!details.isLive,
      upcoming: !!details.isUpcoming,
    };
  }

  // How many songs YouTube itself has found in a video: it shows them as cards under
  // "Music" in the description. Null while the page does not have them yet, as they
  // arrive after the player has the video.
  function songsFound(videoId) {
    const page = document.querySelector('ytd-page-manager')?.getCurrentData?.();
    if (page?.playerResponse?.videoDetails?.videoId !== videoId) return null;
    let most = 0;
    const look = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 12) return;
      const cards = node.horizontalCardListRenderer?.cards;
      if (Array.isArray(cards)) {
        const songs = cards.map((card) => card?.videoAttributeViewModel).filter(Boolean);
        most = Math.max(most, new Set(songs.map((song) => `${song.title}\n${song.subtitle}`)).size);
      }
      for (const key in node) look(node[key], depth + 1);
    };
    look(page.response?.engagementPanels, 0);
    return most;
  }

  // The video with what tells a set from other videos.
  function describeForPanel() {
    const video = describeVideo();
    if (!video) return null;
    const response = player().getPlayerResponse();
    return {
      ...video,
      music: response.microformat?.playerMicroformatRenderer?.category === 'Music',
      description: response.videoDetails.shortDescription ?? '',
      channel: response.videoDetails.author ?? '',
      songs: songsFound(video.id),
    };
  }

  const inFrame = window.name === 'tracklister-audio' && window.parent !== window;
  const sources = [window.MediaSource, window.ManagedMediaSource].filter(Boolean);

  if (inFrame) {
    // Of the formats YouTube has, macOS can only decode AAC from a file.
    const readable = (type) => !/^audio\//.test(type) || /mp4a/.test(type);
    for (const Source of sources) {
      if (!Object.hasOwn(Source, 'isTypeSupported')) continue;
      const original = Source.isTypeSupported;
      Source.isTypeSupported = function isTypeSupported(type) {
        return readable(type) && original.call(this, type);
      };
    }

    // No ads: as nothing plays here, the player would only sit out every one of them, for 10
    // seconds or more. The list of them is in what YouTube tells about a video, which comes
    // with the page, and later as an answer to the player. YouTube then has it wait at the
    // start, but not always, and only there.
    const withoutAds = (answer) => {
      const about = answer?.playerResponse ?? answer;
      if (about?.videoDetails) for (const ads of ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams']) delete about[ads];
      return answer;
    };
    let first;
    Object.defineProperty(window, 'ytInitialPlayerResponse', { configurable: true, get: () => first, set: (answer) => (first = withoutAds(answer)) });
    const { parse } = JSON;
    JSON.parse = (...what) => withoutAds(parse(...what));
    const { json } = Response.prototype;
    Response.prototype.json = async function () {
      return withoutAds(await json.call(this));
    };
  }

  // ---------------------------------------------------------- the recorder
  // In the hidden frame all audio is kept. On the page that is being watched it is the last
  // minutes of a live stream, as the player can be well ahead of what is heard, and nothing
  // of other videos.

  const recorder = window.tracklisterRecorder(inFrame ? { joined: true } : { wanted: () => !!describeVideo()?.live, seconds: 300 });
  const { tapes, partsFor, fileOf, numberedFileOf } = recorder;
  const servePage = window.tracklisterHiddenPage;
  delete window.tracklisterRecorder;
  delete window.tracklisterHiddenPage;

  // ------------------------------------------------- the page being watched

  // The last `seconds` that were heard of the live stream `video`, as
  // { from, start, at, data }: an MP4 file that starts at `start`, of which the part
  // from `from` up to `at`, where the player is, is meant. Without `data` while there
  // is nothing to hand over, such as during an ad. Times are the player's own.
  function lastHeard(video, seconds) {
    const playing = player()?.querySelector?.('video');
    if (!playing || describeVideo()?.id !== video) return {};
    if (player().getPlayerState?.() === 0) return { ended: true };
    if (player().classList.contains('ad-showing')) return {};
    const at = playing.currentTime;
    const from = at - seconds;
    const open = [...tapes.values()].filter((tape) => tape.source?.readyState !== 'closed');
    for (const { recording } of open) {
      // Up to where the player is: a part is added whole, some seconds ahead.
      const parts = recording && partsFor(recording, from, at, at - 0.1);
      if (!parts) continue;
      if (recording.protected) return { error: 'This stream is copy-protected and cannot be analysed.' };
      return { from, start: parts[0].start, at, data: numberedFileOf(recording, parts) };
    }
    if (open.length && open.every((tape) => tape.unreadable)) return { error: 'The sound of this stream is in a format that cannot be analysed.' };
    return {};
  }

  if (!inFrame) {
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (event.source !== window) return;
      if (msg?.tracklister === 'video?') {
        window.postMessage({ tracklister: 'video', id: msg.id, video: describeForPanel() }, location.origin);
      } else if (msg?.tracklister === 'live?') {
        const { data, ...heard } = lastHeard(msg.video, msg.seconds);
        window.postMessage({ tracklister: 'live', id: msg.id, ...heard, data: data?.buffer }, location.origin, data ? [data.buffer] : []);
      }
    });
    return;
  }

  // ------------------------------------------------------- the hidden frame

  servePage({
    site: 'YouTube',
    thing: 'video',
    recorder,
    fileOf,
    stage: ({ video }) => {
      if (!player()?.seekTo || describeVideo()?.id !== video) return 'player';
      return player().classList.contains('ad-showing') ? 'ad' : 'audio';
    },
    // After many jumps in a row the player can stop loading for good. Jumps do not help
    // then, so from the third time on the video is started anew.
    jump: (sec, tries, { video }) => {
      if (tries < 2) player().seekTo(sec, true);
      else player().loadVideoById({ videoId: video, startSeconds: sec });
    },
  });
})();
