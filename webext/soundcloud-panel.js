// Where the panel goes on SoundCloud: over the cover of the track, see cover-panel.js. And
// where the waveform is, for the chart of the tempo and the waveform that takes the place of
// SoundCloud's own: see tempo-chart.js and band-waveform.js.
'use strict';

globalThis.tracklisterSoundCloudPanel = (shared) => {
  // For the page itself while the panel is over its cover. The panel is placed
  // relative to the part of the page that it is in. SoundCloud's tabs over the
  // list of fans stick to the top without a background, so the list showed through
  // them; they scroll along with it instead. Their z-index, above all else in the
  // page, has to go too: in a flex box it counts for static elements.
  const pageStyle = `
    :is(main, #content):has(> tracklister-panel) { position: relative; }
    main:has(> tracklister-panel) .MuiTabs-root { position: static; z-index: auto; }
  `;

  // Signed-in users get the track page, with its Edit Track sidebar, inside an
  // iframe of SoundCloud's own. Returns that frame while it is on show.
  function pageFrame() {
    const frame = document.querySelector('iframe.webiIframe, iframe#__WEBI_IFRAME_PRELOADED__');
    if (!frame || frame.classList.contains('sc-hidden') || !frame.offsetHeight) return null;
    const doc = frame.contentDocument;
    return doc?.readyState === 'complete' && doc.querySelector('main') ? frame : null;
  }

  // What is around the heading of the track page that is on show, from the inside
  // out, up to the whole block at the top of the page. Class names in the frame of
  // signed-in users are generated, so this is how to find anything there.
  function aroundHeading(doc) {
    const heading = [...doc.querySelectorAll('main h1')].find((node) => node.getBoundingClientRect().width > 0);
    const boxes = [];
    for (let box = heading?.parentElement; box && box.localName !== 'main'; box = box.parentElement) {
      if (box.getBoundingClientRect().height > 700) break;
      boxes.push(box);
    }
    return boxes;
  }

  // The track's cover on the page, if it is on show and large enough to hold the
  // panel: the large square image around the heading. It has a name on the classic
  // page, which signed-out users have.
  function pageCover(doc) {
    const fits = (node) => {
      const { width, height } = node.getBoundingClientRect();
      return width >= 240 && Math.abs(width - height) < 3;
    };
    const classic = doc.querySelector('#content .fullHero__artwork');
    if (classic) return fits(classic) ? classic : null;
    for (const box of aroundHeading(doc)) {
      const cover = [...box.querySelectorAll('img')].find(fits);
      if (cover) return cover;
    }
    return null;
  }

  // Where a stand-in goes on a page without a cover, such as one with a wide
  // banner: at the end of the row that the cover is otherwise in, or on top of the
  // classic page's sidebar. Narrow windows have no room for one.
  function standInPlace(doc) {
    const view = doc.defaultView;
    if (view.innerWidth < 768) return null;
    const sidebar = doc.querySelector('#content .l-sidebar-right');
    if (sidebar) return sidebar.getBoundingClientRect().width > 0 ? sidebar : null;
    const isRow = (box) => {
      const { display, flexDirection } = view.getComputedStyle(box);
      return display === 'flex' && flexDirection === 'row';
    };
    return aroundHeading(doc).findLast(isRow) ?? null;
  }

  // How far down the document with the track page can be seen: to SoundCloud's
  // player.
  function viewBottom() {
    const frame = pageFrame();
    const player = document.querySelector('.playControls');
    const shown = player?.offsetHeight > 0 && getComputedStyle(player).visibility !== 'hidden';
    const outer = frame ? frame.getBoundingClientRect() : { top: 0, bottom: innerHeight };
    return Math.min(outer.bottom, shown ? player.getBoundingClientRect().top : innerHeight) - outer.top;
  }

  function look() {
    const frame = pageFrame();
    const doc = frame?.contentDocument ?? document;
    const standIn = () => {
      // The frame of signed-in users can take long to load, and its cover comes with it.
      if (!frame && document.querySelector('iframe.webiIframe:not(.sc-hidden)')?.offsetHeight > 0) return null;
      const box = standInPlace(doc);
      if (!box) return null;
      return box.matches('.l-sidebar-right')
        ? { box, first: true, css: 'width: 320px; height: 320px; margin: 0 0 24px;' }
        : { box, first: false, css: 'width: 336px; height: 336px; margin: 0 0 0 auto;' };
    };
    // SoundCloud's own levels: content 100, menus 900, header 1000, player 1001,
    // dialogs 2000. In the frame it goes above anything in the page (tabs have 1300),
    // but not above SoundCloud's drawers: the page as a whole is below those.
    return { doc, cover: pageCover(doc), level: frame ? 1301 : 850, standIn };
  }

  // The waveform of the track. Signed-in users have a slider there, up to the length of the
  // track in milliseconds, which tells it from others. Only whole bars fit into that, so the
  // last one mostly ends before it does.
  function waveform(seconds) {
    const doc = pageFrame()?.contentDocument ?? document;
    const lasts = (slider) => Math.abs(Number(slider.getAttribute('aria-valuemax')) / 1000 - seconds) < 2;
    const classic = doc.querySelector('#content .fullHero__waveform .waveformWrapper');
    const slider = classic ? null : [...doc.querySelectorAll('main [role="slider"]')].find(lasts);
    const box = classic ?? slider?.parentElement;
    const { left, width } = box?.getBoundingClientRect() ?? {};
    if (!width) return null;
    const bar = slider?.querySelector('svg g g > rect:last-child')?.getBoundingClientRect();
    const end = bar ? bar.right - left : width;
    // The bars have a reflection under them, with the comments on it. Those are drawn on their own,
    // on the classic page in a canvas between the ones of the bars.
    const scene = classic?.querySelector('.waveform__scene');
    if (!classic) return { box, end, layer: box, before: slider.nextSibling, base: 0.5, hidden: ':has(> tracklister-bands) > [role="slider"] > *' };
    return { box, end, layer: scene, before: scene?.querySelector('.waveformCommentsNode'), base: 0.7, hidden: ':has(> tracklister-bands) > canvas:first-child' };
  }

  return {
    ...globalThis.tracklisterCoverPanel({ ...shared, round: 10, pageStyle, look, viewBottom }),
    tempo: globalThis.tracklisterTempoChart({ el: shared.el, prefs: shared.prefs, waveform, color: '#ff5500' }),
    bands: globalThis.tracklisterBandWaveform({ el: shared.el, prefs: shared.prefs, waveform }),
  };
};
