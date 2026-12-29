import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadContent, readWebext, run } from './load.mjs';

// Just enough of an element for the chart.
function node(cls = '', width = 0, height = 0) {
  const classes = new Set(cls.split(' ').filter(Boolean));
  const listeners = {};
  const self = {
    children: [], parentNode: null, style: { setProperty(name, value) { self.style[name] = value; } }, attributes: {}, textContent: '', listeners,
    classList: { toggle: (name, on) => void (on ? classes.add(name) : classes.delete(name)), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
    append(...nodes) {
      for (const x of nodes) (x.remove?.(), (x.parentNode = self), self.children.push(x));
    },
    remove() {
      if (self.parentNode) self.parentNode.children = self.parentNode.children.filter((x) => x !== self);
      self.parentNode = null;
    },
    setAttribute(name, value) { self.attributes[name] = value; },
    addEventListener(type, fn, { signal } = {}) {
      listeners[type] = fn;
      signal?.addEventListener('abort', () => delete listeners[type]);
    },
    attachShadow() { return (self.shadow = node()); },
    ownerDocument: { documentElement: { clientWidth: 1300 } },
    getBoundingClientRect: () => (width ? { left: 100, right: 100 + width, width, height } : self.parentNode.getBoundingClientRect()),
  };
  return self;
}

// `still` is for users who want no motion.
function setup({ still = false } = {}) {
  const made = [];
  let waiting = [];
  let clock = 5000;
  const shared = {};
  const page = { box: node('', 1000, 100) };
  const create = (_ns, name) => (made.push([name, node()]), made.at(-1)[1]);
  const document = { createElementNS: create, createElement: (name) => create(null, name) };
  run(readWebext('tempo-chart.js'), {
    globalThis: shared, document, matchMedia: () => ({ matches: still }), requestAnimationFrame: (fn) => waiting.push(fn),
  });
  const el = (_tag, cls, text) => Object.assign(node(cls ?? ''), { textContent: text ?? '' });
  const prefs = { tempoLine: true, tempoColor: null };
  const chart = shared.tracklisterTempoChart({ el, prefs, color: '#ff5500', waveform: () => page.box && { box: page.box, end: page.end ?? page.box.getBoundingClientRect().width } });
  const host = () => page.box.children[0];
  const inside = () => host().shadow.children[1];
  // Lets the browser draw for that many ms, at 50 frames a second.
  const wait = (ms) => {
    for (const end = clock + ms; clock < end; clock += 20) for (const fn of waiting.splice(0)) fn(clock);
  };
  return {
    ...chart,
    // Shows a course and waits until it is drawn, unless that is what the test is about.
    show: (...args) => (chart.show(...args), wait(5000)),
    begin: chart.show,
    wait,
    away: (ms) => (clock += ms),
    frames: () => waiting.length,
    // Up to which pixel of the waveform the line can be seen, or null when nothing hides it.
    seen: () => {
      if (inside().classList.contains('whole')) return null;
      const [mask, behind] = [inside().children[0], inside().children[0].children[0]].map((x) => Number(x.style.transform.match(/^translateX\((-?[\d.]+)px\)$/)[1]));
      assert.equal(mask, -behind, 'the line itself stays where it is');
      return page.box.getBoundingClientRect().width + parseFloat(inside().style['--beside']) - behind;
    },
    page,
    prefs,
    host,
    color: () => inside().style['--color'],
    isBlack: () => inside().classList.contains('black'),
    isRainbow: () => inside().classList.contains('rainbow'),
    dot: () => inside().children[1].style['--here'],
    line: () => made.find(([name]) => name === 'path')[1].attributes.d,
    says: () => (inside().classList.contains('pointing') ? inside().children.at(-1).textContent : null),
  };
}
const course = (...points) => points.map(([time, bpm]) => ({ time, bpm }));

describe('the tempo chart', () => {
  test('is on the page only while there is a line to draw and a waveform to draw it on', () => {
    const c = setup();
    c.show(course([0, 120]), 1000);
    assert.equal(c.host(), undefined);
    c.show(course([0, 120], [30, 120]), 1000);
    assert.ok(c.host());
    const { box } = c.page;
    c.page.box = null;
    c.settle();
    assert.equal(box.children.length, 0);
    assert.deepEqual(box.listeners, {}, 'the old waveform is left alone');
    c.page.box = node('', 500, 100);
    c.settle();
    assert.ok(c.host() && c.page.box.listeners.pointermove);
    c.show([]);
    assert.equal(c.host(), undefined);
  });
  test('can be switched off and on again', () => {
    const c = setup();
    c.prefs.tempoLine = false;
    c.show(course([0, 120], [30, 120]), 1000);
    assert.equal(c.host(), undefined);
    c.prefs.tempoLine = true;
    c.settle();
    assert.ok(c.host());
    c.prefs.tempoLine = false;
    c.settle();
    assert.equal(c.host(), undefined);
    assert.deepEqual(c.page.box.listeners, {});
  });
  test('has the color of the site until the user picks another', () => {
    const c = setup();
    c.show(course([0, 120], [30, 120]), 1000);
    assert.equal(c.color(), '#ff5500');
    c.prefs.tempoColor = '#39ff14';
    c.settle();
    assert.equal(c.color(), '#39ff14');
    c.prefs.tempoColor = null;
    c.settle();
    assert.equal(c.color(), '#ff5500');
  });
  test('black is drawn as a black line in white light, all others as light of their color', () => {
    const c = setup();
    c.show(course([0, 120], [30, 120]), 1000);
    for (const [color, black] of [['#000000', true], ['#1a1a1a', true], ['#0022cc', false], ['#ffe600', false], ['rainbow', false], [null, false]]) {
      c.prefs.tempoColor = color;
      c.settle();
      assert.equal(c.isBlack(), black, color);
      assert.equal(c.isRainbow(), color === 'rainbow', color);
    }
  });
  test('the dot in a rainbow has the color that the line has there', () => {
    const c = setup();
    c.prefs.tempoColor = 'rainbow';
    c.show(course(...Array.from({ length: 41 }, (_, i) => [i * 25, 130])), 1000);
    for (const [x, color] of [[0, '#ffe600 0.0%, #ff5500'], [100, '#ffe600 50.0%, #ff5500'], [600, '#a64dff 0.0%, #00d5ff'], [1000, '#ff2d95 100.0%, #a64dff']]) {
      c.page.box.listeners.pointermove({ clientX: 100 + x });
      assert.equal(c.dot(), `color-mix(in srgb, ${color})`);
    }
  });
  test('goes from the fastest to the slowest in the upper half, with a gap where there is no beat for long', () => {
    const c = setup();
    c.show(course([0, 130], [100, 140], [500, 140], [1000, 130]), 1000);
    assert.equal(c.line(), 'M2.5 50.0L100.0 16.0M500.0 16.0M997.5 50.0');
    assert.equal(c.host().attributes['aria-label'], 'Tempo of the set: 130 to 140 BPM');
  });
  test('goes from the first bar to the end of the last, though the samples do not', () => {
    const c = setup();
    c.page.end = 998;
    c.show(course([20, 130], [300, 135], [580, 135], [860, 140], [970, 140]), 1000);
    assert.match(c.line(), /^M2\.5 50\.0L20\.0 50\.0/);
    assert.match(c.line(), /L970\.0 16\.0L995\.5 16\.0$/);
    c.page.end = 996;
    c.settle();
    assert.match(c.line(), /L993\.5 16\.0$/, 'and follows the last bar');
  });
  test('reaches the edges also after a long intro and before a long outro, and says the tempo there', () => {
    const c = setup();
    c.show(course([300.0018, 130], [500, 135], [690, 140]), 1000);
    assert.match(c.line(), /^M2\.5 50\.0L30\.0 50\.0L/);
    assert.match(c.line(), /L970\.0 16\.0L997\.5 16\.0$/);
    assert.equal(c.line().match(/M/g).length, 1, 'in one piece');
    for (const [x, says] of [[151, '130 BPM'], [850, '140 BPM']]) {
      c.page.box.listeners.pointermove({ clientX: 100 + x });
      assert.equal(c.says(), says);
    }
  });
  test('but not where the beat next to them is shorter than they are', () => {
    const c = setup();
    c.show(course([400, 130], [500, 135], [600, 140]), 1000);
    assert.equal(c.line(), 'M400.0 50.0L500.0 33.0L600.0 16.0');
    // Only the beat right after the intro counts, not another one much later.
    c.show(course([200, 130], [230, 130], [600, 130], [800, 130]), 1000);
    assert.equal(c.line().match(/M/g).length, 2);
    assert.match(c.line(), /^M200\.0 .*L997\.5 33\.0$/);
  });
  test('waits until it is known whether the beat is longer than the intro', () => {
    const c = setup();
    const points = course(...Array.from({ length: 24 }, (_, i) => [300 + i * 30, 130]));
    c.show(points, 1000, 590);
    assert.equal(c.host(), undefined);
    c.show(points, 1000, 610);
    assert.match(c.line(), /^M2\.5 33\.0L.*L600\.0 33\.0$/, 'and does not go on to the end of the set');
    // It is known as soon as that beat is over, and at the end of the set.
    c.show(course([200, 130], [230, 130], [600, 130], [630, 130]), 1000, 660);
    assert.match(c.line(), /^M200\.0 33\.0L230\.0 33\.0M600\.0/);
    c.show(course([600, 130], [630, 130]), 1000);
    assert.equal(c.line(), 'M600.0 33.0L630.0 33.0');
  });
  test('is drawn again when the waveform changes its size', () => {
    const c = setup();
    c.show(course([0, 130], [100, 140]), 1000);
    c.page.box.getBoundingClientRect = () => ({ left: 0, width: 500, height: 100 });
    c.settle();
    assert.equal(c.line(), 'M2.5 50.0L50.0 16.0');
  });
  describe('is drawn from left to right', () => {
    const end = (c) => c.seen() ?? 1090; // with its light
    const steady = course(...Array.from({ length: 34 }, (_, i) => [i * 30, 130 + i / 10]));

    test('when it is shown, in about two seconds, and then rests', () => {
      const c = setup();
      c.begin(steady, 1000);
      const ends = Array.from({ length: 30 }, () => (c.wait(100), end(c)));
      assert.ok(ends[0] < 100, `${ends[0]}`);
      assert.ok(ends[9] > 550 && ends[9] < 700, `${ends[9]}`);
      assert.ok(ends.every((x, i) => !i || (x >= ends[i - 1] && x - ends[i - 1] < 75)), `${ends}`);
      assert.equal(c.seen(), null);
      assert.equal(c.frames(), 0);
    });
    test('and goes on from its end when more is known', () => {
      const c = setup();
      c.show(steady.slice(0, 11), 1000, 330);
      assert.equal(end(c), 300);
      c.begin(steady, 1000);
      assert.equal(end(c), 300);
      c.wait(200);
      assert.ok(end(c) > 300 && end(c) < 500, `${end(c)}`);
      c.wait(3000);
      assert.equal(c.seen(), null);
    });
    test('and its light goes on beside the waveform, but not beyond the page', () => {
      for (const [clientWidth, most] of [[1300, 1090], [1120, 1020], [1100, 1000], [900, 1000]]) {
        const c = setup();
        c.page.box = node('', 1000, 100);
        c.begin(steady, 1000);
        c.host().ownerDocument.documentElement.clientWidth = clientWidth;
        c.begin(steady, 1000);
        const ends = Array.from({ length: 200 }, () => (c.wait(20), c.seen()));
        assert.equal(Math.max(...ends), most, `${clientWidth}`);
        assert.equal(ends.at(-1), null);
      }
    });
    test('and moves up or down to make room for a faster part', () => {
      const c = setup();
      c.show(course([0, 130], [30, 130]), 1000, 60);
      const heights = [];
      const height = () => {
        const all = [...c.line().matchAll(/ (-?[\d.]+)/g)].map(([, y]) => Number(y));
        assert.ok(all.every((y) => y >= 16 && y <= 50), `${all}`);
        return all[0];
      };
      heights.push(height());
      c.begin(course([0, 130], [30, 130], [60, 150]), 1000, 90);
      for (let i = 0; i < 100; i++) (c.wait(20), heights.push(height()));
      assert.equal(heights[0], 33);
      assert.equal(heights.at(-1), 50);
      assert.ok(heights.every((x, i) => !i || Math.abs(x - heights[i - 1]) < 4), `${heights}`);
    });
    test('from its beginning again for another set, but not when the page draws its waveform anew', () => {
      const c = setup();
      c.begin(steady, 1000);
      c.wait(600);
      const before = end(c);
      c.page.box = null;
      c.settle();
      c.wait(500);
      c.page.box = node('', 1000, 100);
      c.settle();
      assert.equal(end(c), before);
      c.wait(3000);
      assert.equal(c.seen(), null);
      c.show([]);
      c.begin(steady, 1000);
      c.wait(100);
      assert.ok(end(c) < 100);
    });
    test('and goes on where it was when the tab comes back from the background', () => {
      const c = setup();
      c.begin(steady, 1000);
      c.wait(400);
      const before = end(c);
      c.away(60000);
      c.wait(20);
      assert.ok(end(c) - before < 50, `${before} to ${end(c)}`);
      c.wait(3000);
      assert.equal(c.seen(), null);
    });
    test('and says no tempo where it has not been drawn yet', () => {
      const c = setup();
      c.begin(steady, 1000);
      c.wait(100);
      c.page.box.listeners.pointermove({ clientX: 100 + 600 });
      assert.equal(c.says(), null);
      c.wait(3000);
      assert.equal(c.says(), '132 BPM', 'but as soon as it gets there');
    });
    test('but is there at once for those who want no motion', () => {
      const c = setup({ still: true });
      c.begin(steady, 1000);
      assert.equal(c.seen(), null);
      assert.equal(c.frames(), 0);
    });
  });
  test('ends before what is still waited for', () => {
    const c = setup();
    const points = course([10, 130], [130, 130], [250, 130], [490, 136], [730, 136], [970, 136]);
    c.show(points, 1000, 10);
    assert.equal(c.host(), undefined);
    c.show(points, 1000, 370);
    assert.equal(c.line(), 'M2.5 33.0L10.0 33.0L130.0 33.0L250.0 33.0');
    c.show(points, 1000, 980);
    assert.match(c.line(), /L970\.0 16\.0$/, 'and does not go on to the end of the set');
  });
  test('a steady set is close to a level line', () => {
    const c = setup();
    c.show(course([0, 144], [100, 144.2]), 1000);
    assert.equal(c.line(), 'M2.5 33.6L100.0 32.4');
  });
  test('says the tempo only where the waveform is pointed at', () => {
    const c = setup();
    c.show(course([20, 130], [50, 133.5], [980, 140]), 1000);
    assert.equal(c.says(), null);
    const { listeners } = c.page.box;
    listeners.pointermove({ clientX: 100 + 45 });
    assert.equal(c.says(), '133.5 BPM');
    listeners.pointermove({ clientX: 100 + 500 }); // no beat
    assert.equal(c.says(), null);
    listeners.pointermove({ clientX: 100 + 990 });
    assert.equal(c.says(), '140 BPM');
    listeners.pointerleave();
    assert.equal(c.says(), null);
  });
});

describe('the waveform on SoundCloud', async () => {
  const box = node('', 784, 100);
  const slider = (max, parentElement = box, bar = null) => ({ getAttribute: () => String(max), parentElement, querySelector: () => bar });
  const find = async ({ classic = null, sliders = [], seconds = 3647 }) => {
    const document = { cookie: '', querySelector: (x) => (x.includes('waveformWrapper') ? classic : null), querySelectorAll: () => sliders };
    return (await loadContent({ document })).waveform(seconds);
  };
  test('signed out: the one with a name', async () => assert.deepEqual(await find({ classic: box }), { box, end: 784 }));
  test('signed in: around the slider that is as long as the track', async () => {
    const bar = { getBoundingClientRect: () => ({ right: 100 + 782 }) };
    assert.deepEqual(await find({ sliders: [slider(1, node('', 40, 10)), slider(200000, node('', 700, 80)), slider(3647120, box, bar)] }), { box, end: 782 });
    assert.deepEqual(await find({ sliders: [slider(3647120)] }), { box, end: 784 });
    assert.equal(await find({ sliders: [slider(1), slider(200000)] }), null);
  });
});
