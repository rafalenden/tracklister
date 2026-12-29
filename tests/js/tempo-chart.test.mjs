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
    getBoundingClientRect: () => (width ? { left: 100, width, height } : self.parentNode.getBoundingClientRect()),
  };
  return self;
}

function setup() {
  const made = [];
  const shared = {};
  const page = { box: node('', 1000, 100) };
  const create = (_ns, name) => (made.push([name, node()]), made.at(-1)[1]);
  const document = { createElementNS: create, createElement: (name) => create(null, name) };
  run(readWebext('tempo-chart.js'), { globalThis: shared, document });
  const el = (_tag, cls, text) => Object.assign(node(cls ?? ''), { textContent: text ?? '' });
  const prefs = { tempoLine: true, tempoColor: null };
  const chart = shared.tracklisterTempoChart({ el, prefs, color: '#ff5500', waveform: () => page.box && { box: page.box, end: page.end ?? page.box.getBoundingClientRect().width } });
  const host = () => page.box.children[0];
  const inside = () => host().shadow.children[1];
  return {
    ...chart,
    page,
    prefs,
    host,
    color: () => inside().style['--color'],
    isBlack: () => inside().classList.contains('black'),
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
    for (const [color, black] of [['#000000', true], ['#1a1a1a', true], ['#0022cc', false], ['#ffe600', false], [null, false]]) {
      c.prefs.tempoColor = color;
      c.settle();
      assert.equal(c.isBlack(), black, color);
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
  test('does not reach the edges where there is no beat for long', () => {
    const c = setup();
    c.show(course([400, 130], [500, 135], [600, 140]), 1000);
    assert.equal(c.line(), 'M400.0 50.0L500.0 33.0L600.0 16.0');
  });
  test('is drawn again when the waveform changes its size', () => {
    const c = setup();
    c.show(course([0, 130], [100, 140]), 1000);
    c.page.box.getBoundingClientRect = () => ({ left: 0, width: 500, height: 100 });
    c.settle();
    assert.equal(c.line(), 'M2.5 50.0L50.0 16.0');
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
