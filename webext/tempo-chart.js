// The line chart of how fast a set is played, over the waveform on its page. For the sites
// that show one, which say where it is and in what color:
//   waveform(seconds)  the waveform of a set of that length, or null while there is none:
//                      { box, end }, the positioned box that it fills and how many pixels
//                      into that its last bar ends
//   color              of the line as #rrggbb, until the user picks another, or 'rainbow'
// The user can also switch it off, see prefs in content.js.
'use strict';

globalThis.tracklisterTempoChart = ({ el, prefs, waveform, color }) => {
  const SMALLEST = 6; // BPM from top to bottom at least, or a steady set would look wild
  const GAP = 5 * 60; // seconds without a beat that the line is not drawn across
  const STEP = 30; // seconds between the points of the line in an intro or outro without a beat
  // Where the line runs, as parts of the height: over the upper half, where the bars are.
  // The comments are in the lower one.
  const [TOP, BOTTOM] = [0.16, 0.5];
  const WIDTH = 5; // of the line in pixels
  // The line is drawn from left to right, a whole set in this many ms, and slows down over this
  // many where it ends. While a set is scanned, it goes on like that with every answer.
  const [PACE, EASE] = [1500, 250];
  const LIGHT = 60; // pixels around the waveform that the light of the line reaches
  const FADE = 30; // pixels in which the end of the line fades away while it is drawn
  const RAINBOW = ['#ff5500', '#ffe600', '#39ff14', '#00d5ff', '#a64dff', '#ff2d95']; // from the beginning of a set to its end

  // Like a glow stick: a bright core in a tube of the color, and light around it. The shadow
  // under that is the dark that it glows in, or it would not show on light pages, nor over the
  // bars that were played, which have its color on SoundCloud. The filter is on the whole
  // svg, as Safari has none for the shapes in it. Black gives no light, so it is the other way
  // round there: a black core in white light. The tempo looks like SoundCloud's own label for
  // the time.
  // A shadow has only one color, so the light of a rainbow is the line itself, wider and blurred.
  // Safari needs 50 ms to work out the light, so the line is not drawn anew for each frame while
  // it grows. It is all there, behind a mask that slides to the right, and is itself moved back by
  // as much. Browsers do that with the finished pictures of both. Once the line is whole, there is
  // no mask any more.
  const STYLE = `
    :host { all: initial; position: absolute; inset: 0; pointer-events: none; }
    div { --core: color-mix(in srgb, var(--color) 8%, #fff); --tube: color-mix(in srgb, var(--color), #fff 12%); --light: var(--color); --shadow: rgba(0,0,0,.55); }
    div.black { --core: var(--color); --tube: #fff; --light: #fff; --shadow: transparent; }
    section { position: absolute; inset: 0; }
    :not(.whole) > .mask { inset: -${LIGHT}px calc(-1 * var(--beside)) -${LIGHT}px -${LIGHT}px; overflow: hidden; mask: linear-gradient(to left, transparent, #000 ${FADE}px); will-change: transform; }
    :not(.whole) > .mask > section { inset: ${LIGHT}px var(--beside) ${LIGHT}px ${LIGHT}px; will-change: transform; }
    svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible;
      filter: drop-shadow(0 0 2px var(--light)) drop-shadow(0 0 6px var(--light)) drop-shadow(0 0 14px var(--light)) drop-shadow(0 0 10px var(--shadow)); }
    path { fill: none; stroke: var(--core); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
    path.tube { stroke: var(--tube); stroke-width: ${WIDTH}; }
    .black path:not(.tube) { stroke-width: 3; }
    div.rainbow { --core: #fff; }
    .rainbow svg { filter: none; }
    .rainbow .near { filter: blur(2.5px); }
    .rainbow .far { filter: blur(8px) drop-shadow(0 0 10px var(--shadow)); }
    .rainbow path.tube { stroke: url(#rainbow); }
    .near path.tube { stroke-width: 6; }
    .far path.tube { stroke-width: 11; }
    :not(.rainbow) > section > section > .light { display: none; }
    .rainbow i { --tube: var(--here); --light: var(--here); }
    span { position: absolute; translate: -50% calc(-100% - 7px); padding: 0 4px; border-radius: 2px; background: #111; color: #fff;
      font: 600 10px/14px -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; font-variant-numeric: tabular-nums; white-space: nowrap; }
    i { position: absolute; width: 8px; height: 8px; margin: -4px 0 0 -4px; border-radius: 50%; background: var(--core); box-shadow: 0 0 0 2px var(--tube), 0 0 10px 3px var(--light); }
    div:not(.pointing) > .here { display: none; }
  `;

  let course = [];
  let duration = 0;
  let label = '';
  let host = null;
  let size = ''; // of the waveform that it is drawn for
  let hover = null;
  let pointer = null; // the last event of the one over the waveform
  let xOf, yOf, hiddenAt;
  // How far into the set the line is seen, the BPM at the top and how many there are from there
  // to the bottom: as it is now, and as it will be.
  let now = null;
  let goal = null;
  let last = false; // whether nothing more is waited for, and the line is whole when it gets there
  let frame = 0;
  const parts = {};

  // Whole numbers, unless it was clearly set to something in between: 133.5.
  const write = (bpm) => (Math.abs(bpm - Math.round(bpm)) < 0.25 ? String(Math.round(bpm)) : bpm.toFixed(1));

  const put = (node, x, y) => {
    node.style.left = `${x.toFixed(1)}px`;
    node.style.top = `${y.toFixed(1)}px`;
  };

  function fit(width, height, end) {
    // The light goes on beside the waveform, but not beyond the page, which could then be scrolled.
    const beside = Math.max(0, Math.min(LIGHT + FADE, host.ownerDocument.documentElement.clientWidth - host.getBoundingClientRect().right));
    parts.box.style.setProperty('--beside', `${beside}px`);
    hiddenAt = (time) => Math.max(0, width + beside - (time / duration) * width);
    // The round ends of the line touch the edges of the waveform from the inside.
    xOf = (time) => Math.min(end - WIDTH / 2, Math.max(WIDTH / 2, (time / duration) * width));
    // While it makes room for a faster or slower part, that one waits at the edge.
    yOf = (bpm) => (TOP + Math.min(1, Math.max(0, (now.top - bpm) / now.span)) * (BOTTOM - TOP)) * height;
  }

  function draw() {
    const line = course.map((x, i) =>
      `${i && x.time - course[i - 1].time <= GAP ? 'L' : 'M'}${xOf(x.time).toFixed(1)} ${yOf(x.bpm).toFixed(1)}`).join('');
    for (const path of parts.paths) path.setAttribute('d', line);
    reveal();
  }

  function reveal() {
    const whole = last && now.end === goal.end;
    const hidden = hiddenAt(now.end).toFixed(1);
    parts.box.classList.toggle('whole', whole);
    parts.mask.style.transform = whole ? '' : `translateX(-${hidden}px)`;
    parts.behind.style.transform = whole ? '' : `translateX(${hidden}px)`;
    if (pointer) point(pointer);
  }

  // One frame of the way from how the line is now to how it will be. No frames come while the
  // tab is in the background, and the line goes on from there afterwards.
  function move(at, before = at) {
    frame = 0;
    if (!host?.parentNode || !now) return; // goes on in settle
    const passed = Math.min(50, at - before);
    const part = 1 - Math.exp(-passed / EASE);
    const rest = goal.end - now.end;
    const scaled = now.top !== goal.top || now.span !== goal.span;
    now.end += Math.sign(rest) * Math.min(Math.abs(rest) * part, (duration * passed) / PACE);
    now.top += (goal.top - now.top) * part;
    now.span += (goal.span - now.span) * part;
    if (Math.abs(goal.top - now.top) + Math.abs(goal.span - now.span) < 0.1) Object.assign(now, { top: goal.top, span: goal.span });
    if (Math.abs(goal.end - now.end) < duration / 1000) now.end = goal.end;
    if (scaled) draw();
    else reveal();
    if (unlike()) frame = requestAnimationFrame((next) => move(next, at));
  }
  const unlike = () => Object.keys(goal).some((key) => now[key] !== goal[key]);

  // Says the tempo where the waveform is pointed at, and only there. The pointer itself is left
  // to the page.
  function point(e) {
    pointer = e;
    const { left, width } = host.getBoundingClientRect();
    const time = ((e.clientX - left) / width) * duration;
    const near = course.reduce((a, b) => (Math.abs(b.time - time) < Math.abs(a.time - time) ? b : a));
    const drawn = near.time <= now.end && (Math.abs(near.time - time) <= 30 ||
      course.some((x, i) => x.time <= time && course[i + 1]?.time >= time && course[i + 1].time - x.time <= GAP));
    parts.box.classList.toggle('pointing', drawn);
    if (!drawn) return;
    parts.says.textContent = `${write(near.bpm)} BPM`;
    for (const node of [parts.dot, parts.says]) put(node, xOf(near.time), yOf(near.bpm));
    parts.dot.style.setProperty('--here', rainbowAt(near.time / duration));
  }

  function rainbowAt(part) {
    const at = part * (RAINBOW.length - 1);
    const i = Math.min(Math.floor(at), RAINBOW.length - 2);
    return `color-mix(in srgb, ${RAINBOW[i + 1]} ${((at - i) * 100).toFixed(1)}%, ${RAINBOW[i]})`;
  }

  function paint(color) {
    parts.box.style.setProperty('--color', color);
    const rainbow = color === 'rainbow';
    const brightest = Math.max(...[1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)));
    parts.box.classList.toggle('black', !rainbow && brightest < 64);
    parts.box.classList.toggle('rainbow', rainbow);
  }

  function make() {
    host = document.createElement('tracklister-tempo');
    host.setAttribute('role', 'img');
    const shape = (name, attributes, ...inside) => {
      const node = document.createElementNS('http://www.w3.org/2000/svg', name);
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
      node.append(...inside);
      return node;
    };
    parts.paths = ['tube', 'tube', 'tube', 'core'].map((name) => shape('path', { class: name }));
    const [far, near, ...line] = parts.paths;
    const stops = RAINBOW.map((color, i) => shape('stop', { offset: i / (RAINBOW.length - 1), 'stop-color': color }));
    parts.mask = el('section', 'mask');
    parts.behind = el('section');
    parts.behind.append(
      shape('svg', { class: 'light far' }, far),
      shape('svg', { class: 'light near' }, near),
      // In the units of the waveform, or a level line would have no rainbow.
      shape('svg', {}, shape('linearGradient', { id: 'rainbow', gradientUnits: 'userSpaceOnUse', x2: '100%' }, ...stops), ...line),
    );
    parts.mask.append(parts.behind);
    parts.box = el('div');
    parts.dot = el('i', 'here');
    parts.says = el('span', 'here');
    parts.box.append(parts.mask, parts.dot, parts.says);
    host.attachShadow({ mode: 'closed' }).append(el('style', null, STYLE), parts.box);
  }

  // Keeps the line over the waveform, also after the site draws that anew or in another size.
  function settle() {
    const { box, end } = (prefs.tempoLine && course.length > 1 && waveform(duration)) || {};
    if (!box) {
      host?.remove();
      hover?.abort();
      pointer = null;
      return;
    }
    if (!host) make();
    host.setAttribute('aria-label', label);
    paint(prefs.tempoColor ?? color);
    if (host.parentNode !== box) {
      hover?.abort();
      pointer = null;
      hover = new AbortController();
      const listen = { capture: true, passive: true, signal: hover.signal };
      box.addEventListener('pointermove', point, listen);
      box.addEventListener('pointerleave', () => {
        pointer = null;
        parts.box.classList.remove('pointing');
      }, { signal: hover.signal });
      parts.box.classList.remove('pointing');
      box.append(host);
    }
    const { width, height } = box.getBoundingClientRect();
    if (size !== `${width} ${height} ${end}`) {
      size = `${width} ${height} ${end}`;
      fit(width, height, end);
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) now = { ...goal };
      draw();
    }
    if (unlike() && !frame) frame = requestAnimationFrame((at) => move(at));
  }

  // Shows a course as tempoCourse in tracklist.js gives it, of a set of `seconds`, but only what is
  // before `until`. An intro without a beat has the tempo of the beat after it if that goes on for
  // longer than the intro, and an outro that of the one before it. So the line reaches both ends of
  // the set, unless most of what is there has no beat: a tempo that is heard for some minutes of an
  // hour of drones is not that of the hour.
  function show(points, seconds, until = Infinity) {
    course = points.filter((x) => x.time < until);
    if (course.length < 2) course = [];
    last = until > seconds;
    const pieces = []; // of the line, which has gaps between them
    for (const x of course) {
      if (x.time - pieces.at(-1)?.at(-1).time <= GAP) pieces.at(-1).push(x);
      else pieces.push([x]);
    }
    const lasts = (piece) => piece.at(-1).time - piece[0].time;
    // Whether the first beat goes on for longer than the intro may not be known yet. The line waits
    // for that, or its beginning would be added later.
    if (!last && pieces.length === 1 && course[0].time > lasts(course)) course = [];
    duration = seconds;
    size = '';
    if (course.length) {
      const [from, to] = [course[0], course.at(-1)];
      const steps = (length, piece) => Array.from({ length: length <= lasts(piece) ? Math.ceil(length / STEP) : 0 }, (_, i) => i * STEP);
      course.unshift(...steps(from.time, pieces[0]).map((time) => ({ ...from, time })));
      if (last) course.push(...steps(seconds - to.time, pieces.at(-1)).reverse().map((left) => ({ ...to, time: seconds - left })));
      const tempos = course.map((x) => x.bpm);
      const [low, high] = [Math.min(...tempos), Math.max(...tempos)];
      const span = Math.max(high - low, SMALLEST);
      // Past the end of the line there is still its light.
      goal = { end: course.at(-1).time + (last ? seconds / 5 : 0), top: (low + high + span) / 2, span };
      now ??= { ...goal, end: course[0].time };
      label = `Tempo of the set: ${[...new Set([low, high].map(write))].join(' to ')} BPM`;
    } else now = null; // the next one is drawn from its beginning
    settle();
  }

  return { show, settle, color, rainbow: `linear-gradient(to right, ${RAINBOW})` };
};
