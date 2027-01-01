// The line chart of how fast a set is played, over the waveform on its page. Where there is no
// waveform, that is drawn as well, in place of the bar of the player. The sites say where that is
// and in what color:
//   waveform(seconds)  the waveform of a set of that length, or null while there is none:
//                      { box, end, bar }, the positioned box that it fills, how many pixels into
//                      that its last bar ends, and where it is to be drawn: { height, played },
//                      how high from the bottom of the box, and a function that gives how many
//                      pixels of it were played
//   color()            that of the site as #rrggbb, which can change with its theme. The line has it
//                      until the user picks another, or 'rainbow'.
//   range              where the line runs, from the fastest to the slowest part of a set, as parts of
//                      the height of the waveform: [top, bottom]. Without it that is the upper half,
//                      as the comments on SoundCloud are in the lower one.
//   timeLabel          the site's own label for the time: { style, above, place }, its CSS, so that
//                      the tempo looks like it, and if it follows the pointer, how many pixels
//                      above that it begins. The tempo then stays on top of it and in line. Or a
//                      function that gives the box of it on the page, to be in line with, or null.
// The user can also switch it off, see prefs in content.js.
'use strict';

globalThis.tracklisterTempoChart = ({ el, prefs, waveform, color, range = [0.16, 0.5], timeLabel }) => {
  const SMALLEST = 6; // BPM from top to bottom at least, or a steady set would look wild
  const GAP = 5 * 60; // seconds without a beat that the line is always drawn across
  const STEP = 30; // seconds between the points of the line in a longer part without a beat
  const SAME = 0.25; // BPM, a smaller difference is one of measuring
  // The bars that are drawn here are low, and it would hide their tops there. So it is at the very
  // bottom of them where the set is slowest, and goes up to here.
  const HIGHEST = 0.42;
  const WIDTH = 5; // of the line in pixels
  const BALL = 12; // pixels, of the ball on the line where the set is played, on a waveform that is drawn here
  // The line is drawn from left to right, a whole set in this many ms, and slows down over this
  // many where it ends. While a set is scanned, it goes on like that with every answer. Where those
  // come slowly it takes as long as from one to the next, up to the last number, so that it does not
  // stop and go.
  const [PACE, EASE, SLOWEST] = [1500, 250, 2000];
  const ASIDE = 44; // pixels from the middle of the tempo to both ends of a player at least, which has no room beside it
  const [AWAY, APART] = [7, 2]; // pixels from the line to the tempo, and at least from there to what is under it
  const LIGHT = 60; // pixels around the waveform that the light of the line reaches
  const FADE = 30; // pixels in which the end of the line fades away while it is drawn
  // Of a waveform that is drawn here, in pixels: from one bar to the next, how wide they are, and how
  // high where nothing is heard or not known yet.
  const [PITCH, BAR, LOWEST] = [3, 2, 3];
  const UNKNOWN = 30; // seconds without a level that the bars go on across, from one side to the other
  const RAINBOW = ['#ff5500', '#ffe600', '#39ff14', '#00d5ff', '#a64dff', '#ff2d95']; // from the beginning of a set to its end

  // Like a glow stick: a bright core in a tube of the color, and light around it. The shadow
  // under that is the dark that it glows in, or it would not show on light pages, nor over the
  // bars that were played, which have its color on SoundCloud. The filter is on the whole
  // svg, as Safari has none for the shapes in it. Black gives no light, so it is the other way
  // round there: a black core in white light. The tempo looks like SoundCloud's own label for
  // the time, unless the site has given its own.
  // A shadow has only one color, so the light of a rainbow is the line itself, wider and blurred.
  // Safari needs 50 ms to work out the light, so the line is not drawn anew for each frame while
  // it grows. It is all there, behind a mask that slides to the right, and is itself moved back by
  // as much. Browsers do that with the finished pictures of both. Once the line is whole, there is
  // no mask any more, but the line is still a picture of its own. Without that Safari works out the
  // light again for everything that moves next to it, like the dot or the bars.
  // The bars are there three times: the second time in the color of the site and only as far as the set
  // was played, and the third time in a light one, from there to the pointer. What is dark between them
  // keeps them apart from a bright video.
  const STYLE = `
    :host { all: initial; position: absolute; inset: 0; pointer-events: none; }
    div { --core: color-mix(in srgb, var(--color) 8%, #fff); --tube: color-mix(in srgb, var(--color), #fff 12%); --light: var(--color); --shadow: rgba(0,0,0,.55); }
    div.black { --core: var(--color); --tube: #fff; --light: #fff; --shadow: transparent; }
    section { position: absolute; inset: 0; }
    .mask { will-change: transform; }
    :not(.whole) > .mask { inset: -${LIGHT}px calc(-1 * var(--beside)) -${LIGHT}px -${LIGHT}px; overflow: hidden; mask: linear-gradient(to left, transparent, #000 ${FADE}px); }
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
    span { position: absolute; translate: -50% calc(-100% - ${AWAY}px); padding: 0 4px; border-radius: 2px; background: #111; color: #fff;
      font: 600 10px/14px -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; font-variant-numeric: tabular-nums; white-space: nowrap; ${timeLabel?.style ?? ''} }
    svg.bars { filter: none; }
    .bars path:not(.tube) { stroke: #d9d9d9; stroke-width: ${BAR}; stroke-linecap: butt; }
    .bars path.between { stroke: rgba(0,0,0,.45); stroke-width: ${PITCH + 1}; }
    .played path:not(.tube) { stroke: var(--site); }
    .ahead path:not(.tube) { stroke: color-mix(in srgb, var(--site), #fff 50%); }
    i { position: absolute; width: 8px; height: 8px; margin: -4px 0 0 -4px; border-radius: 50%; background: var(--core); box-shadow: 0 0 0 2px var(--tube), 0 0 10px 3px var(--light); }
    i.ball { width: ${BALL}px; height: ${BALL}px; margin: ${-BALL / 2}px 0 0 ${-BALL / 2}px; }
    div:not(.pointing) > .here { display: none; }
  `;

  let course = [];
  let duration = 0;
  let levels = null; // how loud the set is, in as many equal parts as there are numbers, null where that is not known
  let [bars, full] = [[], []]; // how high the bars are now, and will be
  let label = '';
  let host = null;
  let size = ''; // of the waveform that it is drawn for
  let hover = null;
  let pointer = null; // the last event of the one over the waveform
  let xOf, yOf, hiddenAt;
  let bar = null; // of the player, where the waveform is drawn here, as the site gave it
  let wide, high; // pixels
  // How many pixels of the page one of the chart takes. That is not 1 where a part of the page is
  // enlarged. What the page says of sizes and of the pointer is in its own pixels, and all that is
  // drawn here is enlarged with the rest.
  let scale = 1;
  let playedTo = 0; // pixels
  // How far into the set the line is seen, the BPM at the top and how many there are from there
  // to the bottom: as it is now, and as it will be.
  let now = null;
  let goal = null;
  let [ease, answeredAt] = [EASE, 0]; // for how far it is seen, and when that last became more
  let last = false; // whether nothing more is waited for, and the line is whole when it gets there
  let frame = 0;
  const parts = {};

  // Whole numbers, unless it was clearly set to something in between: 133.5.
  const write = (bpm) => (Math.abs(bpm - Math.round(bpm)) < SAME ? String(Math.round(bpm)) : bpm.toFixed(1));

  const put = (node, x, y) => {
    node.style.left = `${x.toFixed(1)}px`;
    node.style.top = `${y.toFixed(1)}px`;
  };

  function fit(width, height, end) {
    [wide, high] = [width, height];
    // The light goes on beside the waveform, but not beyond the page, which could then be scrolled.
    const beside = Math.max(0, Math.min(LIGHT + FADE, (host.ownerDocument.documentElement.clientWidth - host.getBoundingClientRect().right) / scale));
    parts.box.style.setProperty('--beside', `${beside}px`);
    hiddenAt = (x) => Math.max(0, width + beside - x);
    // The round ends of the line touch the edges of the waveform from the inside.
    xOf = (time) => Math.min(end - WIDTH / 2, Math.max(WIDTH / 2, (time / duration) * width));
    const [top, bottom] = bar ? [HIGHEST, 1 - WIDTH / 2 / height] : range;
    // While it makes room for a faster or slower part, that one waits at the edge.
    yOf = (bpm) => (top + Math.min(1, Math.max(0, (now.top - bpm) / now.span)) * (bottom - top)) * height;
  }

  // How high each of the bars is, from how loud its part of the set is next to the loudest one. The
  // square root of that comes very close to the waveforms of SoundCloud.
  function heights(width, height) {
    const each = ((levels?.length ?? 0) * PITCH) / width; // levels to a bar
    const heard = Array.from({ length: Math.floor(width / PITCH) }, (_, i) => {
      const from = Math.floor(i * each);
      const known = (levels ?? []).slice(from, Math.max(from + 1, Math.round((i + 1) * each))).filter((x) => x !== null);
      return known.length ? known.reduce((a, b) => a + b) / known.length : null;
    });
    const loudest = Math.max(1, ...heard);
    let before = Infinity;
    heard.forEach((level, i) => {
      if (level === null) return;
      if (((i - before) * PITCH * duration) / width <= UNKNOWN) {
        for (let k = before + 1; k < i; k++) heard[k] = heard[before] + ((level - heard[before]) * (k - before)) / (i - before);
      }
      before = i;
    });
    return heard.map((level) => LOWEST + Math.round((height - LOWEST) * Math.sqrt((level ?? 0) / loudest)));
  }

  function drawBars() {
    const shape = bars.map((h, i) => `M${i * PITCH + BAR / 2} ${high}v${-Math.round(h)}`).join('');
    for (const path of parts.bars) path.setAttribute('d', shape);
  }

  function drawLine() {
    const line = course.map((x, i) =>
      `${i && x.time - course[i - 1].time <= GAP ? 'L' : 'M'}${xOf(x.time).toFixed(1)} ${yOf(x.bpm).toFixed(1)}`).join('');
    for (const path of parts.paths) path.setAttribute('d', line);
    reveal();
  }

  function reveal() {
    if (!now) return;
    const whole = last && now.end === goal.end;
    const hidden = hiddenAt((now.end / duration) * wide).toFixed(1);
    parts.box.classList.toggle('whole', whole);
    parts.mask.style.transform = whole ? '' : `translateX(-${hidden}px)`;
    parts.behind.style.transform = whole ? '' : `translateX(${hidden}px)`;
    if (pointer) point(pointer);
    else if (bar) placeBall();
  }

  // Shows how far the set was played, whenever that changes.
  function follow() {
    if (!host?.parentNode || !bar) return;
    if (pointer) point(pointer); // the site's label for the time may have moved
    else colorBars();
  }

  // As far as the set was played, and what a click at the pointer would skip, forward or back.
  function colorBars() {
    const within = (x) => Math.min(wide, Math.max(0, x));
    const played = within(bar.played() / scale);
    const pointed = pointer ? within((pointer.clientX - host.getBoundingClientRect().left) / scale) : played;
    const only = (part, from, to) => (part.style.clipPath = `inset(0 ${(wide - to).toFixed(1)}px 0 ${from.toFixed(1)}px)`);
    only(parts.played, 0, played);
    only(parts.ahead, Math.min(played, pointed), Math.max(played, pointed));
    playedTo = played;
    placeBall();
  }

  // The ball is on the line where the set is played. Where there is none it goes straight on to the
  // next part of it, or stays as high as the last one, and is at the bottom before there is any.
  function placeBall() {
    const time = (playedTo / wide) * duration;
    put(parts.ball, xOf(time), now ? yOf(tempoAt(time)) : high - WIDTH / 2);
    parts.ball.style.setProperty('--here', rainbowAt(time / duration));
  }

  function tempoAt(time) {
    const next = course.findIndex((x) => x.time > time);
    if (next < 1) return course.at(next).bpm; // before the first one, or after the last
    const [a, b] = [course[next - 1], course[next]];
    return a.bpm + ((b.bpm - a.bpm) * (time - a.time)) / (b.time - a.time);
  }

  // One frame of the way from how the line is now to how it will be. No frames come while the
  // tab is in the background, and the line goes on from there afterwards.
  function move(at, before = at) {
    frame = 0;
    if (!host?.parentNode) return; // goes on in settle
    const passed = Math.min(50, at - before);
    const partIn = (ms) => 1 - Math.exp(-passed / ms);
    const part = partIn(EASE);
    if (rising()) {
      bars = bars.map((h, i) => (Math.abs(full[i] - h) < 0.5 ? full[i] : h + (full[i] - h) * part));
      drawBars();
    }
    if (growing()) {
      const rest = goal.end - now.end;
      const scaled = now.top !== goal.top || now.span !== goal.span;
      now.end += Math.sign(rest) * Math.min(Math.abs(rest) * partIn(ease), (duration * passed) / PACE);
      now.top += (goal.top - now.top) * part;
      now.span += (goal.span - now.span) * part;
      if (Math.abs(goal.top - now.top) + Math.abs(goal.span - now.span) < 0.1) Object.assign(now, { top: goal.top, span: goal.span });
      if (Math.abs(goal.end - now.end) < duration / 1000) now.end = goal.end;
      if (scaled) drawLine();
      else reveal();
    }
    if (rising() || growing()) frame = requestAnimationFrame((next) => move(next, at));
  }
  const growing = () => !!now && Object.keys(goal).some((key) => now[key] !== goal[key]);
  const rising = () => bars.some((h, i) => h !== full[i]);

  // Says the tempo where the waveform is pointed at, and only there. The pointer itself is left
  // to the page.
  function point(e) {
    pointer = e;
    if (bar) colorBars();
    if (!now) return void parts.box.classList.remove('pointing');
    const { left, top, width } = host.getBoundingClientRect();
    const time = ((e.clientX - left) / width) * duration;
    const near = course.reduce((a, b) => (Math.abs(b.time - time) < Math.abs(a.time - time) ? b : a));
    const across = course.some((x, i) => x.time <= time && course[i + 1]?.time >= time && course[i + 1].time - x.time <= GAP);
    const drawn = near.time <= now.end && (across || Math.abs(near.time - time) <= 30);
    parts.box.classList.toggle('pointing', drawn);
    if (!drawn) return;
    parts.says.textContent = `${write(near.bpm)} BPM`;
    // On the line right at the pointer, and at the end of the line when that is just beside it.
    const there = across ? Math.min(time, now.end) : near.time;
    const [x, y] = [xOf(there), yOf(tempoAt(there))];
    put(parts.dot, x, y);
    const at = (e.clientX - left) / scale;
    const beside = timeLabel?.place?.();
    if (beside) put(parts.says, (beside.left + beside.width / 2 - left) / scale, AWAY); // right over the bars
    else if (bar) put(parts.says, Math.min(wide - ASIDE, Math.max(ASIDE, at)), AWAY);
    else if (timeLabel?.above) put(parts.says, at, Math.min(y, (e.clientY - top) / scale - timeLabel.above - APART + AWAY));
    else put(parts.says, x, y);
    parts.dot.style.setProperty('--here', rainbowAt(there / duration));
  }

  function rainbowAt(part) {
    const at = part * (RAINBOW.length - 1);
    const i = Math.min(Math.floor(at), RAINBOW.length - 2);
    return `color-mix(in srgb, ${RAINBOW[i + 1]} ${((at - i) * 100).toFixed(1)}%, ${RAINBOW[i]})`;
  }

  function paint() {
    const site = color();
    const picked = prefs.tempoColor ?? site;
    parts.box.style.setProperty('--site', site);
    parts.box.style.setProperty('--color', picked);
    const rainbow = picked === 'rainbow';
    const brightest = Math.max(...[1, 3, 5].map((i) => parseInt(picked.slice(i, i + 2), 16)));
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
    parts.bars = ['between', 'bar', 'bar', 'bar'].map((name) => shape('path', { class: name }));
    const [between, bar, played, ahead] = parts.bars;
    parts.played = shape('svg', { class: 'bars played' }, played);
    parts.ahead = shape('svg', { class: 'bars ahead' }, ahead);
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
    parts.ball = el('i', 'ball');
    parts.dot = el('i', 'here');
    parts.says = el('span', 'here');
    parts.box.append(shape('svg', { class: 'bars' }, between, bar), parts.played, parts.ahead, parts.mask, parts.ball, parts.dot, parts.says);
    host.attachShadow({ mode: 'closed' }).append(el('style', null, STYLE), parts.box);
  }

  // Keeps the line over the waveform, also after the site draws that anew or in another size.
  function settle() {
    const { box, end, bar: found = null } = (prefs.tempoLine && (course.length > 1 || levels) && waveform(duration)) || {};
    if (!box) {
      host?.remove();
      hover?.abort();
      pointer = null;
      return;
    }
    if (!host) make();
    host.setAttribute('aria-label', label);
    paint();
    if (host.parentNode !== box) {
      hover?.abort();
      pointer = null;
      hover = new AbortController();
      const listen = { capture: true, passive: true, signal: hover.signal };
      box.addEventListener('pointermove', point, listen);
      box.addEventListener('pointerleave', () => {
        pointer = null;
        parts.box.classList.remove('pointing');
        follow();
      }, { signal: hover.signal });
      parts.box.classList.remove('pointing');
      box.append(host);
    }
    bar = found;
    host.style.cssText = bar ? `top: auto; height: ${bar.height}px;` : '';
    parts.ball.hidden = !bar;
    scale = host.getBoundingClientRect().width / parseFloat(getComputedStyle(host).width) || 1;
    const shown = box.getBoundingClientRect();
    const [width, height] = [shown.width / scale, bar ? bar.height : shown.height / scale];
    if (size !== `${width} ${height} ${end} ${scale}`) {
      size = `${width} ${height} ${end} ${scale}`;
      const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (still && now) now = { ...goal };
      fit(width, height, end / scale);
      drawLine();
      full = bar ? heights(width, height) : [];
      // They rise when they are new, but not when the player changes its size.
      if (still || bars.length !== full.length) bars = still || bars.length ? [...full] : full.map(() => LOWEST);
      drawBars();
    }
    follow();
    if ((rising() || growing()) && !frame) frame = requestAnimationFrame((at) => move(at));
  }

  // The line through `points`, with what it needs to go on where there is no beat. A quiet part, be it
  // the intro, the outro or in between, has the tempo of the beat next to it if there is a beat that
  // goes on for longer than it takes from there to the other side of the quiet. In between that is the
  // one before it if that is long enough, and else the one after it. So a talk at the beginning leaves
  // no gap, also when something in it sounded like a beat, but a tempo that is heard for some minutes
  // of an hour of drones is not that of the hour.
  function bridge(points, seconds, until) {
    if (!points.length) return [];
    const pieces = [];
    for (const x of points) {
      if (x.time - pieces.at(-1)?.at(-1).time <= GAP) pieces.at(-1).push(x);
      else pieces.push([x]);
    }
    const lasts = (piece) => piece.at(-1).time - piece[0].time;
    const bridged = (from, to) =>
      pieces.some((piece) => lasts(piece) >= (piece[0].time >= to ? piece[0].time - from : to - piece.at(-1).time));
    // While a set is scanned, the beat that goes on now, or else the next one, may still turn out to
    // be long enough. The line waits for that, or a part of it would be added behind its end later.
    const next = until - points.at(-1).time <= GAP ? pieces.at(-1)[0].time : until;
    const undecided = (from) => until <= seconds && seconds - next > next - from;
    const line = [];
    for (const [i, piece] of pieces.entries()) {
      const before = pieces[i - 1];
      const [from, to] = [before?.at(-1).time ?? 0, piece[0].time];
      if (bridged(from, to)) {
        const goesOn = before && lasts(before) >= to - from;
        const { bpm } = goesOn ? before.at(-1) : piece[0];
        // What was heard for a moment before the quiet would be a little hook in the line.
        const since = goesOn ? Infinity : (pieces[i - 2]?.at(-1).time ?? -1);
        line.forEach((x, k) => {
          if (x.time > since && Math.abs(x.bpm - bpm) < SAME) line[k] = { ...x, bpm };
        });
        for (let time = before ? from + STEP : 0; time < to; time += STEP) line.push({ time, bpm });
      } else if (undecided(from)) return line;
      line.push(...piece);
    }
    const { time: from, bpm } = points.at(-1);
    if (until > seconds && bridged(from, seconds)) {
      const outro = [];
      for (let time = seconds; time > from; time -= STEP) outro.unshift({ time, bpm });
      line.push(...outro);
    }
    return line;
  }

  // Shows a course as tempoCourse in tracklist.js gives it, of a set of `seconds`, but only what is
  // before `until`. `loudness` is for a waveform that is drawn here, see `levels` above.
  function show(points, seconds, until = Infinity, loudness = null) {
    course = bridge(points.filter((x) => x.time < until), seconds, until);
    if (course.length < 2) course = [];
    last = until > seconds;
    duration = seconds;
    levels = loudness;
    if (!levels) bars = [];
    size = '';
    if (course.length) {
      const tempos = course.map((x) => x.bpm);
      const [low, high] = [Math.min(...tempos), Math.max(...tempos)];
      const span = Math.max(high - low, SMALLEST);
      // Past the end of the line there is still its light.
      const before = now && goal.end;
      goal = { end: course.at(-1).time + (last ? seconds / 5 : 0), top: levels ? low + span : (low + high + span) / 2, span };
      if (goal.end !== before) {
        ease = before && !last ? Math.min(SLOWEST, Math.max(EASE, performance.now() - answeredAt)) : EASE;
        answeredAt = performance.now();
      }
      now ??= { ...goal, end: course[0].time };
      label = `Tempo of the set: ${[...new Set([low, high].map(write))].join(' to ')} BPM`;
    } else [now, label] = [null, '']; // the next one is drawn from its beginning
    settle();
  }

  return { show, settle, follow, color, rainbow: `linear-gradient(to right, ${RAINBOW})` };
};
