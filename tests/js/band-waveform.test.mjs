import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readWebext, run } from './load.mjs';

// Just enough of a page for it. The box is as many pixels wide as asked for, and 100 high.
function setup({ width = 10, scale = 1 } = {}) {
  const rects = []; // what is drawn, as { color, x, y, height }
  const node = (name) => {
    const self = {
      name, children: [], parentNode: null, style: {}, attributes: {}, textContent: '',
      ownerDocument: { defaultView: { get devicePixelRatio() { return page.scale; } } },
      append: (...nodes) => nodes.forEach((x) => self.insertBefore(x, null)),
      insertBefore(x, before) {
        x.remove();
        self.children.splice(before ? self.children.indexOf(before) : self.children.length, 0, x);
        x.parentNode = self;
      },
      remove() {
        if (self.parentNode) self.parentNode.children = self.parentNode.children.filter((x) => x !== self);
        self.parentNode = null;
      },
      setAttribute: (key, value) => void (self.attributes[key] = value),
      attachShadow: () => (self.shadow = node('shadow')),
      getBoundingClientRect: () => ({ width: page.width, height: 100 }),
      getContext: () => ({
        set fillStyle(color) { this.color = color; },
        fillRect(x, y, _w, height) { rects.push({ color: this.color, x, y, height }); },
      }),
    };
    return self;
  };
  const page = { width, scale, there: true };
  const [bars, comments, layer] = ['canvas', 'comments', 'layer'].map(node);
  layer.append(bars, comments);
  const shared = {};
  const prefs = { bands: true };
  run(readWebext('band-waveform.js'), { globalThis: shared });
  const bands = shared.tracklisterBandWaveform({
    el: (name, _cls, text) => Object.assign(node(name), { textContent: text ?? '' }),
    prefs,
    waveform: () => (page.there ? { layer, before: comments, base: 0.5, hidden: '.bars' } : null),
  });
  const host = () => layer.children.find((x) => x.name === 'tracklister-bands');
  return {
    ...bands, show: (known, seconds, outline = [100]) => bands.show(known, seconds, outline), prefs, page, layer, comments, host, rects,
    played: () => host().shadow.children[2].style,
    // How high the lows, mids and highs reach in each column of the last drawing.
    reach: () => {
      const last = rects.slice(-3 * Math.round(page.width * page.scale));
      return Array.from({ length: last.length / 3 }, (_, x) => ['#2053d9', '#f2aa3c', '#fff'].map((color) => last.find((r) => r.x === x && r.color === color).height));
    },
  };
}
// As many equal parts of a set of 1000 seconds as there are pixels.
const parts = (of) => Array.from({ length: 10 }, (_, i) => of(i));

describe('the 3Band waveform', () => {
  test('has the lows at the bottom, the mids on top of them and the highs on top of those', () => {
    const w = setup();
    w.show(parts(() => [200, 100, 25]), 1000);
    w.settle();
    assert.ok(w.reach().every(([low, mid, high]) => low === 25 && mid === 38 && high === 46), JSON.stringify(w.reach()[0]));
    assert.ok(w.rects.every((r) => r.y + r.height === 50), 'all stand on the same ground');
    const colors = [...new Set(w.rects.map((r) => r.color))];
    assert.deepEqual(colors, ['#fff', '#f2aa3c', '#2053d9'], 'what is lower is drawn later, or it would be covered');
  });
  test('shows a part without bass as one', () => {
    const w = setup();
    w.show(parts((i) => (i < 5 ? [200, 100, 25] : [0, 100, 25])), 1000);
    w.settle();
    assert.deepEqual([w.reach()[4], w.reach()[5]], [[25, 38, 46], [0, 13, 21]]);
  });
  test('is as fine as the screen', () => {
    const w = setup({ scale: 2 });
    w.show(parts(() => [200, 100, 25]), 1000);
    w.settle();
    assert.equal(w.reach().length, 20);
    assert.equal(w.reach()[0][2], 92);
  });
  test('fills a gap with the places near it that are as loud in the waveform of the site', () => {
    const [beat, breakdown] = [[100, 50, 20], [0, 50, 0]];
    const w = setup();
    const quiet = new Set([3, 4, 7]);
    w.show(parts((i) => (i === 4 || i === 6 || i === 9 ? null : quiet.has(i) ? breakdown : beat)), 1000, parts((i) => (quiet.has(i) ? 30 : 90)));
    w.settle();
    assert.deepEqual(w.reach().map(([low]) => low), [23, 23, 23, 0, 0, 23, 23, 0, 23, 23], 'without bass in the break only');
  });
  test('takes the nearest of the places that are as loud', () => {
    const w = setup();
    w.show(parts((i) => (i === 2 ? null : [i < 2 ? 100 : i === 3 ? 50 : 0, 0, 0])), 1000);
    w.settle();
    const lows = w.reach().map(([low]) => low);
    assert.ok(lows[2] > 23 && lows[2] < 46, `between its neighbours, not as further away: ${lows}`);
  });
  test('leaves the waveform of the site until enough is known', () => {
    const w = setup();
    for (const known of [null, parts(() => null), parts((i) => (i < 8 ? [1, 1, 1] : null)), parts((i) => (i === 4 || i === 5 ? null : [1, 1, 1]))]) {
      w.show(known, 1000);
      w.settle();
      assert.equal(w.host(), undefined);
    }
    w.show(parts(() => [1, 1, 1]), 1000);
    w.settle();
    assert.ok(w.host());
    w.show(null);
    assert.equal(w.host(), undefined, 'also when the page is left');
    w.show(parts(() => [1, 1, 1]), 1000, null);
    w.settle();
    assert.equal(w.host(), undefined, 'and where it is not known how that looks');
  });
  test('draws silence as nothing', () => {
    const w = setup();
    w.show(parts(() => [0, 0, 0]), 1000);
    w.settle();
    assert.ok(w.reach().flat().every((x) => x === 0));
  });
  test('is under the comments, hides the bars of the site and comes back when those are drawn anew', () => {
    const w = setup();
    w.show(parts(() => [1, 1, 1]), 1000);
    w.settle();
    assert.deepEqual(w.layer.children.map((x) => x.name), ['canvas', 'tracklister-bands', 'comments']);
    assert.equal(w.host().children[0].textContent, '.bars { opacity: 0 !important; }');
    assert.equal(w.host().style.height, '50%');
    w.host().remove();
    w.settle();
    assert.equal(w.layer.children.length, 3);
    w.page.there = false;
    w.settle();
    assert.equal(w.layer.children.length, 2);
  });
  test('can be switched off and on again', () => {
    const w = setup();
    w.prefs.bands = false;
    w.show(parts(() => [200, 100, 25]), 1000);
    w.settle();
    assert.equal(w.host(), undefined);
    w.prefs.bands = true;
    w.settle();
    assert.ok(w.host(), 'without another scan');
    w.prefs.bands = false;
    w.settle();
    assert.deepEqual(w.layer.children.map((x) => x.name), ['canvas', 'comments'], 'the page is as it was');
  });
  test('is only drawn anew when there is something new to draw', () => {
    const w = setup();
    const draws = () => w.rects.splice(0).length / 3;
    w.show(parts(() => [1, 1, 1]), 1000);
    w.settle();
    assert.equal(draws(), 10);
    w.settle(500);
    assert.equal(draws(), 0);
    w.page.width = 20;
    w.settle();
    assert.equal(draws(), 20);
    w.show(parts(() => [2, 1, 1]), 1000);
    w.settle();
    assert.equal(draws(), 20);
  });
  test('shows how far the set was played', () => {
    const w = setup();
    w.show(parts(() => [1, 1, 1]), 1000);
    w.settle();
    assert.equal(w.played().display, 'none');
    w.settle(250);
    assert.deepEqual([w.played().display, w.played().width], ['', '25.000%']);
    w.settle(1001);
    assert.equal(w.played().width, '100.000%');
    w.settle(null);
    assert.equal(w.played().display, 'none');
  });
});
