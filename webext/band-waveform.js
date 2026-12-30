// The waveform of a set as rekordbox draws it with "3Band": the lows in blue, the mids on top of
// them in amber and the highs on top of those in white. It takes the place of the one on the page.
// The site says where that is:
//   waveform(seconds)  the waveform of a set of that length, or null while there is none:
//                      { layer, before, base, hidden }, the positioned box that has the bars, what
//                      in there is to stay above them (the comments), how far down the bars
//                      stand, as a part of its height, and a selector of the site's own bars
// The user can also switch it off, see prefs in settings.js.
'use strict';

globalThis.tracklisterBandWaveform = ({ el, prefs, waveform }) => {
  // The lows, mids and highs: their colors in rekordbox, and how much of the height a loudness makes.
  // With these there is as much of each color as in rekordbox, on average over a hundred tracks.
  const BANDS = [['#2053d9', 1], ['#f2aa3c', 1], ['#fff', 2.5]];
  const FULL = 0.92; // of the height is taken by the loudest parts
  const GAP = 150; // seconds without a level that are filled in. The first round of a scan leaves gaps of about 100.
  // What a gap is filled with: a place counts for a third if it is this much louder or quieter,
  // as a part of the loudest, or this many seconds away. Further than the last it does not count.
  const [ALIKE, NEAR, REACH] = [0.02, 60, 300];

  const STYLE = `
    :host { all: initial; position: absolute; inset: 0 0 auto; pointer-events: none; background: #000; border-radius: 3px; overflow: hidden; }
    canvas { display: block; width: 100%; height: 100%; transform-origin: bottom; animation: rise .5s ease-out; }
    @keyframes rise { from { transform: scaleY(0); } }
    @media (prefers-reduced-motion: reduce) { canvas { animation: none; } }
    div { position: absolute; inset: 0 auto 0 0; box-sizing: border-box; background: rgba(0,0,0,.6); border-right: 1px solid #fff; }
  `;

  let levels = null; // [low, mid, high] for each equal part of the set, without gaps
  let duration = 0;
  let host = null;
  let drawn = ''; // the size that it is drawn in
  const parts = {};

  // Fills the gaps. What was not measured sounds like the places near it that are as loud in the
  // site's own waveform, `outline`: a break has no bass there either. Null if there is too little
  // to go by.
  function whole(known, seconds, outline) {
    const every = seconds / known.length;
    let missing = 0;
    for (const level of known) {
      missing = level ? 0 : missing + every;
      if (missing > GAP) return null;
    }
    const loudest = Math.max(1, ...outline);
    const loud = known.map((_, i) => outline[Math.floor(((i + 0.5) * outline.length) / known.length)] / loudest);
    const reach = Math.ceil(REACH / every);
    return known.map((level, i) => {
      if (level) return level;
      const sum = [0, 0, 0];
      let all = 0;
      for (let k = Math.max(0, i - reach); k <= Math.min(known.length - 1, i + reach); k++) {
        if (!known[k]) continue;
        const weight = Math.exp(-Math.abs(loud[i] - loud[k]) / ALIKE - (Math.abs(i - k) * every) / NEAR);
        all += weight;
        known[k].forEach((x, band) => (sum[band] += weight * x));
      }
      return sum.map((x) => x / all);
    });
  }

  // How high the lows, mids and highs reach in each of `count` columns, as parts of the height.
  function columns(count) {
    const rows = Array.from({ length: count }, (_, x) => {
      const from = Math.floor((x * levels.length) / count);
      const those = levels.slice(from, Math.max(from + 1, Math.floor(((x + 1) * levels.length) / count)));
      let top = 0;
      return BANDS.map(([, weight], band) => (top += (weight * those.reduce((sum, level) => sum + level[band], 0)) / those.length));
    });
    // A single bang does not make all the rest small.
    const loud = rows.map((row) => row[2]).sort((a, b) => a - b)[Math.floor(count * 0.98)] || 1;
    return rows.map((row) => row.map((top) => Math.min(1, (top / loud) * FULL)));
  }

  function draw(width, height) {
    const { canvas } = parts;
    [canvas.width, canvas.height] = [width, height];
    const context = canvas.getContext('2d');
    const rows = columns(width);
    for (let band = 2; band >= 0; band--) {
      context.fillStyle = BANDS[band][0];
      rows.forEach((row, x) => {
        const high = Math.round(row[band] * height);
        context.fillRect(x, height - high, 1, high);
      });
    }
  }

  function make() {
    host = el('tracklister-bands');
    host.setAttribute('aria-hidden', 'true');
    parts.canvas = el('canvas');
    parts.played = el('div');
    parts.page = el('style'); // for the page itself, as long as the host is in there
    host.append(parts.page);
    host.attachShadow({ mode: 'closed' }).append(el('style', null, STYLE), parts.canvas, parts.played);
  }

  // Keeps it in the page, also after the site draws its waveform anew or in another size, and
  // shows how far the set was played: `position` in seconds, or null.
  function settle(position = null) {
    const place = prefs.bands && levels && waveform(duration);
    if (!place?.layer) return void host?.remove();
    if (!host) make();
    const { layer, before, base, hidden } = place;
    if (host.parentNode !== layer) {
      parts.page.textContent = `${hidden} { opacity: 0 !important; }`;
      layer.insertBefore(host, before);
      drawn = '';
    }
    const { width, height } = layer.getBoundingClientRect();
    const scale = host.ownerDocument.defaultView.devicePixelRatio;
    const size = [Math.round(width * scale), Math.round(height * base * scale)];
    if (drawn !== `${size}`) {
      drawn = `${size}`;
      host.style.height = `${base * 100}%`;
      draw(...size);
    }
    parts.played.style.display = position > 0 ? '' : 'none';
    parts.played.style.width = `${(Math.min(1, position / duration) * 100).toFixed(3)}%`;
  }

  // `known` has [low, mid, high] for each equal part of a set of `seconds`, or null where that is
  // not known, and `outline` the heights of the site's own waveform. Until enough is known, or
  // without an outline, that one stays.
  function show(known, seconds, outline) {
    duration = seconds;
    levels = known && outline && whole(known, seconds, outline);
    drawn = '';
    if (!levels) settle();
  }

  return { show, settle };
};
