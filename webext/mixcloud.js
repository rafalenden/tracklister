// What Tracklister needs to know about Mixcloud: which show is on the page, how to get at
// the audio that its player loads, how to move the player, and where the panel goes.
// content.js calls this and says what the functions at the end are for.
'use strict';

globalThis.tracklisterSite = ({ CFG, sleep, el, icon, NOTE, prefs, savePrefs }) => {
  // ------------------------------------------------------------------ the show

  // "/creator/show" of an address, which Mixcloud writes in different ways.
  const pathOf = (href) => new URL(href, location.origin).pathname.replace(/\/+$/, '').toLowerCase();
  const pageKey = () => pathOf(location.href);

  // Mixcloud's public API has every page under the same address, and only shows have a length.
  async function loadTrack(alive) {
    const key = pageKey();
    if (!/^\/[^/]+\/[^/]+$/.test(key)) return null;
    let res = null;
    // One that fails is asked again: without an answer there would be no panel at all.
    for (let i = 0; i < 5 && alive() && !res?.ok && res?.status !== 404; i++) {
      if (i) await sleep(i * 1000);
      res = await fetch(`https://api.mixcloud.com${key}/`, { credentials: 'omit' }).catch(() => null);
    }
    const show = res?.ok ? await res.json().catch(() => null) : null;
    if (!(show?.audio_length > 0)) return null;
    return { id: `mc:${key}`, path: key, title: show.name, duration: show.audio_length * 1000 };
  }

  // ----------------------------------------------------------------- the audio
  // Mixcloud only gives audio to its own player: see hidden-player.js.

  const hiddenPlayer = globalThis.tracklisterHiddenPlayer({
    CFG,
    site: 'Mixcloud',
    opening: 'opening the show',
    addressOf: ({ path }) => `${path}/`,
  });
  const openAudio = async (track) => hiddenPlayer.openAudio(track, { path: track.path });

  // ---------------------------------------------------------------- the player
  // It stays at the bottom of the window from page to page, so it can have another show.

  const { audio, inHero, pressWaveform } = globalThis.tracklisterMixcloud;
  const hasShow = (track) =>
    Math.abs(audio()?.duration - track.duration / 1000) <= 3 &&
    [...document.querySelectorAll('[data-testid="player-container"] a[href]')].some((a) => pathOf(a.href) === track.path);
  const position = (track) => (hasShow(track) ? audio().currentTime : null);

  async function seek(sec, track, stale) {
    // Another show, or none, is in the player until this one is played.
    if (!hasShow(track)) inHero('play-button')?.click();
    for (let i = 0; !(hasShow(track) && audio().readyState > 0); i++) {
      if (i === 150) return false;
      await sleep(200);
      if (stale()) return false;
    }
    if (audio().currentTime > sec) {
      await pressWaveform(sec);
      for (let i = 0; i < 20 && audio().currentTime > sec + 5; i++) await sleep(100);
      if (stale()) return false;
    }
    // Ahead, the player goes wherever it is sent.
    if (audio().currentTime < sec) audio().currentTime = sec;
    if (audio().paused) inHero('play-button')?.click();
    return Math.abs(audio().currentTime - sec) <= 10;
  }

  // ----------------------------------------------------------------- the panel

  // The show's cover, which narrow windows have too small to hold the panel.
  const pageCover = () =>
    [...document.querySelectorAll('[data-testid="playerHero"] img')].find((x) => x.getBoundingClientRect().width >= 240) ?? null;

  // Where a stand-in goes: the top of the sidebar, or of what is beside it once a narrow
  // window has the sidebar below that.
  function placeOnPage() {
    const sidebar = document.querySelector('main aside');
    const beside = sidebar?.previousElementSibling;
    if (!beside) return sidebar;
    return sidebar.getBoundingClientRect().top > beside.getBoundingClientRect().top + 50 ? beside : sidebar;
  }

  // The bars go from one side of it to the other, and the outline of the last one a pixel further.
  function waveform() {
    const box = inHero('waveform-container');
    return box ? { box, end: box.getBoundingClientRect().width + 1 } : null;
  }

  // That of the button and the progress bar in the player: violet in the light theme, lilac in the
  // dark one. The page can go from one to the other at any time.
  function accent() {
    const color = getComputedStyle(document.documentElement).getPropertyValue('--color-core-primary').trim();
    return /^#[0-9a-f]{6}$/i.test(color) ? color : '#c0c3f7';
  }

  const { STYLE, layOut } = globalThis.tracklisterCoverPanel({
    el, icon, NOTE, prefs, savePrefs,
    round: 8,
    // Keeps the levels of the page to itself, so that the panel is above all of them with the
    // lowest one, and below the menus of the header.
    pageStyle: 'main:has(> tracklister-panel) > :not(tracklister-panel) { isolation: isolate; }',
    look: () => ({
      doc: document,
      cover: pageCover(),
      level: 1,
      standIn: () => {
        const box = placeOnPage();
        return box && { box, first: true, css: 'width: 100%; height: 320px; margin: 0 0 32px;' };
      },
    }),
    // The page scrolls in there, between the header and the player.
    viewBottom: () => document.querySelector('main').getBoundingClientRect().bottom,
  });

  return {
    pageKey,
    leave: (ui) => {
      hiddenPlayer.close();
      ui.unmount();
    },
    loadTrack,
    openAudio,
    closeAudio: () => hiddenPlayer.close('The scan was stopped.'),
    waitingFor: hiddenPlayer.waitingFor,
    seek,
    position,
    tempo: globalThis.tracklisterTempoChart({
      el, prefs, waveform,
      color: accent,
      range: [0.5, 0.84], // below the tops of nearly all bars
      timeLabel: {
        style: 'padding: 2px 4px; border-radius: 4px; background: #121212; font: 500 11px/1.4 Menlo, Monaco, Consolas, "Courier New", monospace; -webkit-font-smoothing: antialiased;',
        above: 24,
      },
    }),
    STYLE,
    layOut,
  };
};
