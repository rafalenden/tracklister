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
    getBoundingClientRect: () => (width ? { left: 100, right: 100 + width, top: 200, width, height } : self.parentNode.getBoundingClientRect()),
  };
  return self;
}

// `still` is for users who want no motion.
function setup({ still = false, timeLabel, range, color = () => '#ff5500' } = {}) {
  const made = [];
  let waiting = [];
  let clock = 5000;
  const shared = {};
  const page = { box: node('', 1000, 100) };
  const create = (_ns, name) => (made.push([name, node()]), made.at(-1)[1]);
  const document = { createElementNS: create, createElement: (name) => create(null, name) };
  run(readWebext('tempo-chart.js'), {
    globalThis: shared, document, matchMedia: () => ({ matches: still }), requestAnimationFrame: (fn) => waiting.push(fn), performance: { now: () => clock },
    // The page can show all of this larger than it is, which only its own sizes tell.
    getComputedStyle: (x) => ({ width: `${x.getBoundingClientRect().width / (page.scale ?? 1)}px` }),
  });
  const el = (_tag, cls, text) => Object.assign(node(cls ?? ''), { textContent: text ?? '' });
  const prefs = { tempoLine: true, tempoColor: null };
  const chart = shared.tracklisterTempoChart({ el, prefs, timeLabel, range, color, waveform: () => page.box && { box: page.box, end: page.end ?? page.box.getBoundingClientRect().width, bar: page.bar } });
  const host = () => page.box.children[0];
  const inside = () => host().shadow.children[1];
  const part = (name) => inside().children[['bars', 'played', 'ahead', 'mask', 'ball', 'dot', 'says'].indexOf(name)];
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
      const [mask, behind] = [part('mask'), part('mask').children[0]].map((x) => Number(x.style.transform.match(/^translateX\((-?[\d.]+)px\)$/)[1]));
      assert.equal(mask, -behind, 'the line itself stays where it is');
      return page.box.getBoundingClientRect().width + parseFloat(inside().style['--beside']) - behind;
    },
    page,
    prefs,
    host,
    color: () => inside().style['--color'],
    isBlack: () => inside().classList.contains('black'),
    isRainbow: () => inside().classList.contains('rainbow'),
    dot: () => part('dot').style['--here'],
    line: () => made.find(([name]) => name === 'path')[1].attributes.d,
    saysAt: () => ['left', 'top'].map((side) => parseFloat(part('says').style[side])),
    // The heights of the bars that are drawn here, and how much of the right of those is cut off that are colored as played.
    bars: () => part('bars').children[1].attributes.d.match(/v-\d+/g)?.map((x) => Number(x.slice(2))) ?? [],
    unplayed: () => Number(part('played').style.clipPath.match(/^inset\(0 ([\d.]+)px 0 0\.0px\)$/)[1]),
    // From where to where they are in the light color, or null when nowhere.
    light: () => {
      const [right, left] = part('ahead').style.clipPath.match(/^inset\(0 ([\d.]+)px 0 ([\d.]+)px\)$/).slice(1).map(Number);
      const to = page.box.getBoundingClientRect().width - right;
      return to > left ? [left, to] : null;
    },
    dotAt: () => ['left', 'top'].map((side) => parseFloat(part('dot').style[side])),
    // Where the ball is that shows how far the set was played, or null when there is none.
    ballAt: () => (part('ball').hidden ? null : ['left', 'top'].map((side) => parseFloat(part('ball').style[side]))),
    says: () => (inside().classList.contains('pointing') ? part('says').textContent : null),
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
  test('has no ball on the waveform of a site, which shows itself how far it was played', () => {
    const c = setup();
    c.show(course([0, 120], [30, 120]), 1000);
    assert.equal(c.ballAt(), null);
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
  test('follows the site when that changes its color', () => {
    let site = '#5000ff';
    const c = setup({ color: () => site });
    c.show(course([0, 120], [30, 120]), 1000);
    assert.equal(c.color(), '#5000ff');
    site = '#c0c3f7';
    c.settle();
    assert.equal(c.color(), '#c0c3f7');
    c.prefs.tempoColor = '#39ff14';
    site = '#5000ff';
    c.settle();
    assert.equal(c.color(), '#39ff14', 'the color that the user picked stays');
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
  test('runs lower where the site says so', () => {
    const c = setup({ range: [0.5, 0.84] });
    c.show(course([0, 130], [100, 140], [500, 140], [1000, 130]), 1000);
    assert.equal(c.line(), 'M2.5 84.0L100.0 50.0M500.0 50.0M997.5 84.0');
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
    // It is known as soon as too little of the set is left for that, and at the end of the set.
    c.show(course([600, 130], [630, 130]), 1000, 660);
    assert.equal(c.line(), 'M600.0 33.0L630.0 33.0');
    c.show(course([600, 130], [630, 130]), 1000);
    assert.equal(c.line(), 'M600.0 33.0L630.0 33.0');
  });
  describe('without a beat for a long time', () => {
    const beat = (from, to, bpm) => Array.from({ length: (to - from) / 30 + 1 }, (_, i) => [from + i * 30, bpm]);
    const pieces = (c) => c.line().match(/M/g).length;

    test('goes on if the beat before or after that is longer', () => {
      const c = setup();
      // A talk of six and a half minutes, with something like a beat in its first one.
      c.show(course(...beat(0, 30, 98.2), ...beat(420, 990, 98.4)), 1000);
      assert.equal(pieces(c), 1);
      assert.match(c.line(), /^M2\.5 .*L997\.5 /);
      assert.equal(new Set(c.line().match(/ [\d.]+/g)).size, 1, 'and straight');
      c.page.box.listeners.pointermove({ clientX: 100 + 200 });
      assert.equal(c.says(), '98.4 BPM');
      c.show(course(...beat(0, 510, 120), ...beat(900, 990, 126)), 1000);
      assert.equal(pieces(c), 1);
      assert.match(c.line(), /L870\.0 50\.0L900\.0 16\.0/, 'at the tempo of the longer one');
    });
    test('has the same tempo there during the whole scan, also when the beat after it gets longer than the one before', () => {
      const c = setup();
      const points = course(...beat(0, 330, 120), ...beat(660, 990, 126), [1020, 126]);
      for (let until = 690; until <= 1050; until += 30) {
        c.show(points, 1200, until);
        c.page.box.listeners.pointermove({ clientX: 100 + 400 });
        assert.equal(c.says(), '120 BPM', `at ${until}`);
      }
    });
    test('also from the very beginning, when what sounded like a beat came a bit later', () => {
      const c = setup();
      c.show(course(...beat(60, 90, 98.2), ...beat(420, 990, 98.4)), 1000);
      assert.equal(pieces(c), 1);
      assert.match(c.line(), /^M2\.5 /);
      assert.equal(new Set(c.line().match(/ [\d.]+/g)).size, 1, 'and straight');
    });
    test('but stops if both are shorter', () => {
      const c = setup();
      c.show(course(...beat(0, 300, 120), ...beat(660, 990, 120)), 1000);
      assert.equal(pieces(c), 2);
      c.page.box.listeners.pointermove({ clientX: 100 + 480 });
      assert.equal(c.says(), null);
    });
    test('waits there until that is known, and never adds anything behind its end', () => {
      const c = setup();
      const points = course(...beat(0, 30, 98), ...beat(420, 990, 98));
      const ends = [];
      let before = [''];
      for (let until = 90; until <= 1020; until += 30) {
        c.show(points, 1000, until);
        const now = c.line().match(/[ML][\d.]+/g);
        assert.deepEqual(now.slice(0, before.length - 1), before.slice(0, -1), `at ${until}`);
        ends.push(parseFloat(now.at(-1).slice(1)));
        before = now;
      }
      assert.deepEqual([...new Set(ends)].slice(0, 3), [30, 810, 840]);
    });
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
    test('and glides to the next answer where those come slowly, instead of stopping after each', () => {
      const after = (gap) => {
        const c = setup();
        const upTo = (n) => c.begin(course(...Array.from({ length: n + 1 }, (_, i) => [i * 10, 130])), 1000, n * 10 + 1);
        for (let n = 10; n < 20; n++) { upTo(n); c.wait(gap); }
        upTo(20);
        const from = c.seen();
        c.wait(gap / 2);
        const halfway = c.seen();
        c.wait(gap / 2);
        return [halfway - from, c.seen() - halfway];
      };
      const [first, second] = after(1500);
      assert.ok(first > second && second > first / 3, `still on its way: ${first}, ${second}`);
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
  test('has its dot on the line right at the pointer, also between two places where the tempo was measured', () => {
    const c = setup();
    c.show(course([0, 130], [100, 130], [200, 140], [300, 140], [900, 140], [1000, 140]), 1000);
    const at = (x) => (c.page.box.listeners.pointermove({ clientX: 100 + x }), c.dotAt());
    assert.deepEqual([at(40), at(125), at(150), at(260)], [[40, 50], [125, 41.5], [150, 33], [260, 16]]);
    assert.deepEqual([at(320), at(880)], [[300, 16], [900, 16]], 'but not beside the line, where there is no beat');
  });
  test('stays on the waveform and at the pointer where the page shows that larger than it is', () => {
    const c = setup();
    Object.assign(c.page, { box: node('', 1250, 125), scale: 1.25 });
    c.show(course([0, 120], [250, 125], [500, 130], [750, 130], [1000, 130]), 1000);
    assert.equal(c.line(), 'M2.5 50.0L250.0 33.0L500.0 16.0L750.0 16.0L997.5 16.0', 'in its own pixels, which are enlarged with the rest');
    c.page.box.listeners.pointermove({ clientX: 100 + 750, clientY: 250 });
    assert.deepEqual(c.dotAt(), [600, 16], '750 pixels of the page');
    assert.deepEqual(c.saysAt(), [600, 16]);
  });

  test('says the tempo right at the line everywhere on a waveform', () => {
    const c = setup();
    c.show(course([0, 130], [30, 130], [970, 130], [1000, 130]), 1000);
    assert.equal(c.host().style.cssText, '');
    for (const x of [1, 999]) {
      c.page.box.listeners.pointermove({ clientX: 100 + x });
      assert.deepEqual(c.saysAt(), c.dotAt());
    }
  });
  test('stays on top of the time that the site shows at the pointer, and in line with that', () => {
    const c = setup({ timeLabel: { style: 'color: red', above: 24 } });
    c.show(course(...Array.from({ length: 11 }, (_, i) => [i * 100, 130])), 1000);
    const bottoms = [210, 230, 250, 290].map((clientY) => {
      c.page.box.listeners.pointermove({ clientX: 100 + 520, clientY });
      const [x, y] = c.saysAt();
      assert.deepEqual([x, c.dotAt()[0]], [520, 520]);
      const bottom = 200 + y - 7;
      assert.ok(bottom <= clientY - 24 - 2, 'it does not touch the time');
      return bottom;
    });
    assert.deepEqual(bottoms.slice(0, 2), [184, 204], 'goes up with the pointer');
    assert.equal(bottoms.at(-1), 200 + c.dotAt()[1] - 7, 'but not down over the line');
  });
  describe('over a waveform that is drawn here, in place of the bar of a player', () => {
    // 1000 seconds, of which the first half is at 130 and the second at 140, on 300 pixels, which are 100 bars.
    const points = Array.from({ length: 41 }, (_, i) => [i * 25, i < 20 ? 130 : 140]);
    const start = (options) => {
      const c = setup(options);
      let played = 0;
      Object.assign(c.page, { box: node('', 300, 6), bar: { height: 43, played: () => played } });
      c.play = (x) => ((played = x), c.follow());
      return c;
    };
    const loud = (tell) => Array.from({ length: 500 }, (_, i) => tell(i * 2)); // for every two seconds
    test('has its own height there, whatever that of the bar is', () => {
      const c = start();
      c.show(course(...points), 1000, undefined, loud(() => 250));
      assert.match(c.line(), /^M2\.5 40\.5L.*L297\.5 18\.1$/);
      assert.equal(c.host().style.cssText, 'top: auto; height: 43px;');
      const before = c.line();
      c.page.box.getBoundingClientRect = () => ({ left: 100, right: 400, top: 200, width: 300, height: 9 });
      c.settle();
      assert.equal(c.line(), before);
    });
    test('has the line at the bottom of the bars where the set is slowest, also when it hardly changes', () => {
      const c = start();
      c.show(course([0, 128], [250, 129], [500, 128], [750, 128], [1000, 128]), 1000, undefined, loud(() => 250));
      const ys = c.line().match(/ [\d.]+/g).map(Number);
      assert.deepEqual([ys[0], ys.at(-1)], [40.5, 40.5]);
      assert.ok(ys[1] > 35 && ys[1] < 38, `a little up where it is a little faster: ${ys[1]}`);
    });
    test('has a bar for every three pixels, as high as the set is loud there next to the loudest part', () => {
      const c = start();
      c.show(course(...points), 1000, undefined, loud((time) => (time < 500 ? 75 : time < 750 ? 300 : 0)));
      assert.deepEqual(c.bars(), [...Array(50).fill(23), ...Array(25).fill(43), ...Array(25).fill(3)]);
    });
    test('goes on across a short part that is not known, but is low where nothing is known yet', () => {
      const c = start();
      c.show(course(...points), 1000, 700, loud((time) => (time < 100 || (time >= 120 && time < 700) ? 300 : null)));
      assert.deepEqual(c.bars(), [...Array(70).fill(43), ...Array(30).fill(3)]);
      c.show(course(...points), 1000, 700, loud((time) => (time < 100 || (time >= 200 && time < 700) ? 300 : null)));
      assert.deepEqual(c.bars().slice(9, 21), [43, ...Array(10).fill(3), 43]);
    });
    test('is there before any tempo is known, with bars that rise', () => {
      const c = start();
      c.begin([], 1000, 0, loud(() => null));
      assert.deepEqual(c.bars(), Array(100).fill(3));
      c.begin([], 1000, 100, loud((time) => (time < 100 ? 300 : null)));
      c.wait(100);
      const [first, , last] = [c.bars()[0], 0, c.bars()[99]];
      assert.ok(first > 5 && first < 40, `on its way up: ${first}`);
      assert.equal(last, 3);
      c.wait(3000);
      assert.equal(c.bars()[0], 43);
      assert.equal(c.frames(), 0);
      c.page.box.listeners.pointermove({ clientX: 200, clientY: 0 });
      assert.equal(c.says(), null);
      // The next page, until something is known of what is on it.
      c.show([]);
      assert.equal(c.host(), undefined);
    });
    test('has them at their height at once when the player changes its size, or for those who want no motion', () => {
      const c = start();
      c.show(course(...points), 1000, undefined, loud(() => 300));
      c.page.box.getBoundingClientRect = () => ({ left: 100, right: 700, top: 200, width: 600, height: 6 });
      c.settle();
      assert.deepEqual(c.bars(), Array(200).fill(43));
      const still = start({ still: true });
      still.begin(course(...points), 1000, undefined, loud(() => 300));
      assert.deepEqual(still.bars(), Array(100).fill(43));
    });
    test('is drawn from left to right like on the waveform of a site', () => {
      const c = start();
      c.show(course(...points), 1000, 610, loud(() => 300));
      assert.equal(c.seen(), 180);
      c.begin(course(...points), 1000, undefined, loud(() => 300));
      c.wait(200);
      assert.ok(c.seen() > 186 && c.seen() < 270, `goes on from there: ${c.seen()}`);
      c.wait(5000);
      assert.equal(c.seen(), null);
    });
    test('is colored as far as the set was played', () => {
      const c = start();
      c.show(course(...points), 1000, 610, loud(() => 300));
      assert.equal(c.unplayed(), 300);
      c.play(120.5);
      assert.equal(c.unplayed(), 179.5);
      c.play(301);
      assert.equal(c.unplayed(), 0);
    });
    test('has a ball on the line where the set is played, also while nothing points at it', () => {
      const c = start();
      c.show(course(...points), 1000, undefined, loud(() => 300));
      assert.deepEqual(c.ballAt(), [2.5, 40.5]);
      c.play(75);
      assert.deepEqual(c.ballAt(), [75, 40.5]);
      c.play(146.25); // half way up to the faster part
      assert.deepEqual(c.ballAt(), [146.3, 29.3]);
      c.play(225);
      assert.deepEqual(c.ballAt(), [225, 18.1]);
      c.page.box.listeners.pointermove({ clientX: 100 + 30 });
      assert.deepEqual([c.ballAt(), c.dotAt()], [[225, 18.1], [30, 40.5]], 'stays there when another place is pointed at');
      c.page.box.listeners.pointerleave();
      c.play(301);
      assert.deepEqual(c.ballAt(), [297.5, 18.1]);
    });
    test('has the ball also where there is no line', () => {
      const c = start();
      c.begin([], 1000, 0, loud(() => null));
      c.play(150);
      assert.deepEqual(c.ballAt(), [150, 40.5], 'at the bottom before any tempo is known');
      c.show(course(...points), 1000, 610, loud(() => 300));
      c.play(240);
      assert.deepEqual(c.ballAt(), [240, 18.1], 'as high as the end of the line while that is on its way');
      // Without a beat from 300 to 700.
      c.show(course(...points.filter(([time]) => time <= 300 || time >= 700)), 1000, undefined, loud(() => 300));
      c.play(150);
      assert.deepEqual(c.ballAt(), [150, 29.3]);
    });
    test('is light from there to the pointer, forward or back, and only while there is one', () => {
      const c = start();
      const { listeners } = c.page.box;
      c.begin([], 1000, 0, loud(() => null)); // before any tempo is known
      c.play(120);
      assert.equal(c.light(), null);
      listeners.pointermove({ clientX: 100 + 200 });
      assert.deepEqual(c.light(), [120, 200]);
      c.play(130);
      assert.deepEqual(c.light(), [130, 200], 'goes on as the set is played');
      listeners.pointermove({ clientX: 100 + 50 });
      assert.deepEqual(c.light(), [50, 130]);
      assert.equal(c.unplayed(), 170);
      listeners.pointermove({ clientX: 100 + 320 });
      assert.deepEqual(c.light(), [130, 300]);
      listeners.pointerleave();
      assert.equal(c.light(), null);
      // The player takes the waveform away under the pointer, as for an ad, and it comes back.
      listeners.pointermove({ clientX: 100 + 200 });
      const { box } = c.page;
      c.page.box = null;
      c.settle();
      c.page.box = box;
      c.settle();
      assert.equal(c.light(), null);
    });
    test('says the tempo right over the bars, in line with the pointer and within the width of the player', () => {
      const c = start();
      c.show(course(...points), 1000, undefined, loud(() => 300));
      for (const [x, dot, says] of [[1, 2.5, 44], [151, 151, 151], [299, 297.5, 256]]) {
        c.page.box.listeners.pointermove({ clientX: 100 + x });
        assert.deepEqual([c.dotAt()[0], ...c.saysAt()], [dot, says, 7]);
      }
    });
    test('says the tempo in line with the time that the site shows, also when that moves after the pointer', () => {
      let time = null;
      const c = start({ timeLabel: { style: '', place: () => time } });
      c.show(course(...points), 1000, undefined, loud(() => 300));
      c.page.box.listeners.pointermove({ clientX: 110 });
      assert.deepEqual(c.saysAt(), [44, 7], 'at the pointer while there is none');
      time = { left: 200, width: 40 };
      c.follow();
      assert.deepEqual(c.saysAt(), [120, 7]);
    });
    test('follows nothing while it is not on the page', () => {
      const c = start();
      c.show(course(...points), 1000);
      c.page.box = null;
      c.settle();
      assert.doesNotThrow(() => c.play(500));
    });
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

describe('the waveform on Mixcloud', () => {
  test('is the one at the top of the page that shows, up to the outline of its last bar', async () => {
    const [hidden, shown] = [node('', 1290, 82), node('', 1290, 82)];
    hidden.getBoundingClientRect = () => ({ width: 0 });
    const find = async (boxes) => {
      const document = { cookie: '', querySelector: () => null, querySelectorAll: (x) => (x === '[data-testid="playerHero"] [data-testid="waveform-container"]' ? boxes : []) };
      return (await loadContent({ document, window: { addEventListener() {} }, location: new URL('https://www.mixcloud.com/dj/show/') })).waveform(3600);
    };
    assert.deepEqual(await find([hidden, shown]), { box: shown, end: 1291 });
    assert.equal(await find([hidden]), null);
  });
});

describe('the place of the line on YouTube', () => {
  const find = async ({ max = 4304, width = 943, ad = false, bar = true, scrubber = true, time = null } = {}) => {
    const watched = [];
    const tooltip = { style: { getPropertyValue: () => tooltip.style.up ?? '' }, querySelector: () => time && { getBoundingClientRect: () => time } };
    const styles = [];
    const knob = { getBoundingClientRect: () => ({ left: 300, width: 12 }) };
    const box = {
      getAttribute: (name) => (name === 'aria-valuemax' ? String(max) : null),
      getBoundingClientRect: () => ({ left: 100, width, height: 6, bottom: 556 }),
      querySelector: (x) => (x === '.ytp-scrubber-container' && scrubber ? knob : null),
    };
    const document = {
      cookie: '',
      head: { append: (x) => styles.push(x.textContent) },
      createElement: () => ({}),
      querySelector: (x) => (x.startsWith('#movie_player .ytp-progress-bar') ? (bar ? box : null) : x === '#movie_player.ad-showing' && ad ? {} : x === '#movie_player .ytp-tooltip' ? tooltip : null),
      querySelectorAll: () => [],
    };
    let moved;
    class MutationObserver { constructor(fn) { moved = fn; } observe(x) { watched.push(x === knob ? 'knob' : x === tooltip && 'time'); } disconnect() {} }
    const getComputedStyle = () => ({ translate: tooltip.style.up ? `0px ${tooltip.style.up}` : 'none' });
    const { waveform } = await loadContent({ document, MutationObserver, getComputedStyle, window: { addEventListener() {} }, location: new URL('https://www.youtube.com/') });
    waveform(4304);
    const found = waveform(4304);
    return { found: found && { ...found, box: found.box === box }, watched, styles, tooltip, moved: () => moved() };
  };
  test('is that of the bar of the player, which is hidden, and its knob is followed', async () => {
    const { found, watched, styles } = await find();
    const { played, ...place } = found.bar;
    assert.deepEqual([found.box, found.end, { ...place }], [true, 943, { height: 40 }]);
    assert.equal(played(), 206);
    assert.deepEqual(watched, ['knob', 'time'], 'once, however often it is looked for');
    assert.equal(styles.length, 1);
    assert.match(styles[0], /:has\(> tracklister-tempo\) > :not\(tracklister-tempo\) \{ opacity: 0/);
  });
  test('has the time moved up just as far as the tempo needs to fit in under it, wherever YouTube has it', async () => {
    // From the bottom of the bar: 40 pixels of bars, 31 of the tempo and 4 in between.
    for (const [bottom, up] of [[517, '-36px'], [531, '-50px']]) {
      const time = { bottom, height: 31 };
      const { tooltip, moved } = await find({ time });
      let changes = 0;
      tooltip.style.setProperty = (_name, value) => ((tooltip.style.up = value), changes++, (time.bottom = bottom + parseFloat(value)));
      moved();
      assert.equal(tooltip.style.up, up);
      assert.equal(time.bottom, 556 - 75);
      moved();
      assert.equal(changes, 1, 'and not again, as that would never end');
    }
    const { tooltip, moved } = await find({ time: { bottom: 0, height: 0 } });
    moved();
    assert.equal(tooltip.style.up, undefined, 'the label of a button is left where it is');
  });
  test('is nowhere while the bar is that of an ad or another video, or there is none', async () => {
    for (const other of [{ ad: true }, { max: 15 }, { width: 0 }, { bar: false }, { scrubber: false }]) {
      const { found, styles } = await find(other);
      assert.equal(found, null);
      assert.deepEqual(styles, []);
    }
  });
});
