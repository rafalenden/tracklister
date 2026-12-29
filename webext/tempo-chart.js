// The line chart of how fast a set is played, over the waveform on its page. For the sites
// that show one, which say where it is and in what color:
//   waveform(seconds)  the waveform of a set of that length, or null while there is none:
//                      { box, end }, the positioned box that it fills and how many pixels
//                      into that its last bar ends
//   color              of the line as #rrggbb, until the user picks another
// The user can also switch it off, see prefs in content.js.
'use strict';

globalThis.tracklisterTempoChart = ({ el, prefs, waveform, color }) => {
  const SMALLEST = 6; // BPM from top to bottom at least, or a steady set would look wild
  const GAP = 5 * 60; // seconds without a beat that the line is not drawn across
  // Where the line runs, as parts of the height: over the upper half, where the bars are.
  // The comments are in the lower one.
  const [TOP, BOTTOM] = [0.16, 0.5];
  const WIDTH = 5; // of the line in pixels

  // Like a glow stick: a bright core in a tube of the color, and light around it. The shadow
  // under that is the dark that it glows in, or it would not show on light pages, nor over the
  // bars that were played, which have its color on SoundCloud. The filter is on the whole
  // svg, as Safari has none for the shapes in it. Black gives no light, so it is the other way
  // round there: a black core in white light. The tempo looks like SoundCloud's own label for
  // the time.
  const STYLE = `
    :host { all: initial; position: absolute; inset: 0; pointer-events: none; }
    div { --core: color-mix(in srgb, var(--color) 8%, #fff); --tube: color-mix(in srgb, var(--color), #fff 12%); --light: var(--color); --shadow: rgba(0,0,0,.55); }
    div.black { --core: var(--color); --tube: #fff; --light: #fff; --shadow: transparent; }
    svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible;
      filter: drop-shadow(0 0 2px var(--light)) drop-shadow(0 0 6px var(--light)) drop-shadow(0 0 14px var(--light)) drop-shadow(0 0 10px var(--shadow)); }
    path { fill: none; stroke: var(--core); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
    path.tube { stroke: var(--tube); stroke-width: ${WIDTH}; }
    .black path:not(.tube) { stroke-width: 3; }
    span { position: absolute; translate: -50% calc(-100% - 7px); padding: 0 4px; border-radius: 2px; background: #111; color: #fff;
      font: 600 10px/14px -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; font-variant-numeric: tabular-nums; white-space: nowrap; }
    i { position: absolute; width: 8px; height: 8px; margin: -4px 0 0 -4px; border-radius: 50%; background: var(--core); box-shadow: 0 0 0 2px var(--tube), 0 0 10px 3px var(--light); }
    div:not(.pointing) > .here { display: none; }
  `;

  let course = [];
  let duration = 0;
  let host = null;
  let size = ''; // of the waveform that it is drawn for
  let hover = null;
  let xOf, yOf;
  const parts = {};

  // Whole numbers, unless it was clearly set to something in between: 133.5.
  const write = (bpm) => (Math.abs(bpm - Math.round(bpm)) < 0.25 ? String(Math.round(bpm)) : bpm.toFixed(1));

  const put = (node, x, y) => {
    node.style.left = `${x.toFixed(1)}px`;
    node.style.top = `${y.toFixed(1)}px`;
  };

  function draw(width, height, end) {
    const tempos = course.map((x) => x.bpm);
    const [low, high] = [Math.min(...tempos), Math.max(...tempos)];
    const span = Math.max(high - low, SMALLEST);
    const top = (low + high + span) / 2;
    // The round ends of the line touch the edges of the waveform from the inside.
    xOf = (time) => Math.min(end - WIDTH / 2, Math.max(WIDTH / 2, (time / duration) * width));
    yOf = (bpm) => (TOP + ((top - bpm) / span) * (BOTTOM - TOP)) * height;
    const line = course.map((x, i) =>
      `${i && x.time - course[i - 1].time <= GAP ? 'L' : 'M'}${xOf(x.time).toFixed(1)} ${yOf(x.bpm).toFixed(1)}`).join('');
    for (const path of parts.paths) path.setAttribute('d', line);
    host.setAttribute('aria-label', `Tempo of the set: ${[...new Set([low, high].map(write))].join(' to ')} BPM`);
  }

  // Says the tempo where the waveform is pointed at, and only there. The pointer itself is left
  // to the page.
  function point(e) {
    const { left, width } = host.getBoundingClientRect();
    const time = ((e.clientX - left) / width) * duration;
    const near = course.reduce((a, b) => (Math.abs(b.time - time) < Math.abs(a.time - time) ? b : a));
    const drawn = Math.abs(near.time - time) <= 30 ||
      course.some((x, i) => x.time <= time && course[i + 1]?.time >= time && course[i + 1].time - x.time <= GAP);
    parts.box.classList.toggle('pointing', drawn);
    if (!drawn) return;
    parts.says.textContent = `${write(near.bpm)} BPM`;
    for (const node of [parts.dot, parts.says]) put(node, xOf(near.time), yOf(near.bpm));
  }

  function paint(color) {
    parts.box.style.setProperty('--color', color);
    const brightest = Math.max(...[1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)));
    parts.box.classList.toggle('black', brightest < 64);
  }

  function make() {
    host = document.createElement('tracklister-tempo');
    host.setAttribute('role', 'img');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    parts.paths = ['tube', 'core'].map((name) => {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('class', name);
      return path;
    });
    svg.append(...parts.paths);
    parts.box = el('div');
    parts.dot = el('i', 'here');
    parts.says = el('span', 'here');
    parts.box.append(svg, parts.dot, parts.says);
    host.attachShadow({ mode: 'closed' }).append(el('style', null, STYLE), parts.box);
  }

  // Keeps the line over the waveform, also after the site draws that anew or in another size.
  function settle() {
    const { box, end } = (prefs.tempoLine && course.length > 1 && waveform(duration)) || {};
    if (!box) {
      host?.remove();
      hover?.abort();
      return;
    }
    if (!host) make();
    paint(prefs.tempoColor ?? color);
    if (host.parentNode !== box) {
      hover?.abort();
      hover = new AbortController();
      const listen = { capture: true, passive: true, signal: hover.signal };
      box.addEventListener('pointermove', point, listen);
      box.addEventListener('pointerleave', () => parts.box.classList.remove('pointing'), { signal: hover.signal });
      parts.box.classList.remove('pointing');
      box.append(host);
    }
    const { width, height } = box.getBoundingClientRect();
    if (size === `${width} ${height} ${end}`) return;
    size = `${width} ${height} ${end}`;
    draw(width, height, end);
  }

  // Shows a course as tempoCourse in tracklist.js gives it, of a set of `seconds`. The first and
  // the last sample are not at the very ends of the set, but their tempos hold until there.
  function show(points, seconds) {
    course = points.length > 1 ? [...points] : [];
    const [first, last] = [course[0], course.at(-1)];
    if (first?.time > 0 && first.time <= GAP) course.unshift({ ...first, time: 0 });
    if (last?.time < seconds && seconds - last.time <= GAP) course.push({ ...last, time: seconds });
    duration = seconds;
    size = '';
    settle();
  }

  return { show, settle, color };
};
