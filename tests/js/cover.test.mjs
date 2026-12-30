import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fakeStorage, loadContent, readWebext } from './load.mjs';

function node({ name = 'div', width = 336, height = width, flow = 'column', children = [] } = {}) {
  const self = { localName: name, flow, children, getBoundingClientRect: () => ({ width, height }) };
  const all = (list) => list.flatMap((x) => [x, ...all(x.children)]);
  self.querySelectorAll = (wanted) => all(children).filter((x) => x.localName === wanted);
  for (const child of children) child.parentElement = self;
  return self;
}
const img = (width, height) => node({ name: 'img', width, height });

const { pageCover, standInPlace, turnPage } = await loadContent();
const coverOf = ({ classic = null, headings = [] }) => pageCover({ querySelector: () => classic, querySelectorAll: () => headings });

describe('the cover that the panel goes over', () => {
  test('signed in: the large square image next to the heading on show', () => {
    const [hidden, heading] = [node({ name: 'h1', width: 0 }), node({ name: 'h1' })];
    const cover = img(336);
    // The avatar is too small, and the picture behind the waveform is not square.
    const hero = node({ children: [node({ children: [heading, img(40)] }), img(900, 336), cover] });
    node({ name: 'main', children: [node({ children: [hidden, img(300)] }), hero, node({ children: [img(400)] })] });
    assert.equal(coverOf({ headings: [hidden, heading] }), cover);
  });
  test('signed out: the one with a name', () => {
    const cover = node({ width: 320 });
    assert.equal(coverOf({ classic: cover }), cover);
  });
  test('none while it is hidden, too small or not drawn yet', () => {
    assert.equal(coverOf({ classic: node({ width: 0 }) }), null);
    assert.equal(coverOf({}), null);
    const heading = node({ name: 'h1' });
    node({ name: 'main', children: [node({ children: [heading, img(120)] }), img(336)] });
    assert.equal(coverOf({ headings: [heading] }), null);
  });
});

describe('the place for a stand-in cover', () => {
  const placeOf = ({ sidebar = null, headings = [], innerWidth = 1200 }) =>
    standInPlace({
      defaultView: { innerWidth, getComputedStyle: (box) => ({ display: 'flex', flexDirection: box.flow }) },
      querySelector: () => sidebar,
      querySelectorAll: () => headings,
    });
  const heading = node({ name: 'h1' });
  const names = node({ flow: 'row', children: [heading] });
  const hero = node({ flow: 'row', children: [node({ children: [names] })] });
  node({ name: 'main', children: [node({ flow: 'row', height: 3000, children: [hero] })] });

  test('signed in: the row across the top, not the one with just the names or the whole page', () => {
    assert.equal(placeOf({ headings: [heading] }), hero);
  });
  test('signed out: the sidebar', () => {
    const sidebar = node();
    assert.equal(placeOf({ sidebar }), sidebar);
  });
  test('none in a narrow window or before the page is drawn', () => {
    assert.equal(placeOf({ headings: [heading], innerWidth: 700 }), null);
    assert.equal(placeOf({}), null);
  });
});

describe('turning the page', () => {
  test('it starts as the folded corner', () => {
    const { flat, uncovered, back } = turnPage(300, 200, 30, 0);
    assert.equal(flat, 'path("M0.0 0.0L300.0 0.0L300.0 170.0L270.0 200.0L0.0 200.0Z")');
    assert.equal(uncovered, 'path("M300.0 170.0L300.0 200.0L270.0 200.0Z")');
    // The corner itself lies on the page now.
    assert.match(back, /^path\("M300.0 170.0L270.0 170.0L270.0 200.0Z/);
  });
  test('it ends with everything uncovered', () => {
    const { flat, uncovered } = turnPage(300, 200, 30, 1);
    assert.match(uncovered, /^path\("M0.0 0.0L300.0 0.0L300.0 200.0L0.0 200.0/);
    const numbers = flat.match(/-?[\d.]+/g).map(Number);
    assert.ok(numbers.filter((_, i) => i % 2 === 0).every((x) => Math.abs(x) < 0.1), flat);
  });
});

describe('a single song on SoundCloud', () => {
  test('starts with its cover on show, and a set as it was left', async () => {
    const asked = async (location, page) => {
      const { site, ui, onPage } = await loadContent({ location: new URL(location), window: { addEventListener() {}, removeEventListener() {} } });
      const calls = [];
      Object.assign(site, { loadTrack: async () => page, leave() {} });
      Object.assign(ui, { setStatus() {}, showMessage() {}, setActions() {}, coverFirst: (on) => calls.push(on) });
      await onPage();
      return calls;
    };
    assert.deepEqual(await asked('https://soundcloud.com/dj/song', { id: 1, duration: 4 * 60e3 }), [true]);
    assert.deepEqual(await asked('https://soundcloud.com/dj/set', { id: 1, duration: 60 * 60e3 }), [false]);
    assert.deepEqual(await asked('https://www.mixcloud.com/dj/song/', { id: 1, duration: 4 * 60e3 }), [false]);
  });

  test('can be turned over to the tracklist, which changes nothing for sets', async () => {
    const box = (tag) => {
      const classes = new Set();
      const listeners = {};
      return {
        tag, listeners, style: {}, append() {}, setAttribute() {}, getBoundingClientRect: () => ({}),
        addEventListener: (type, fn) => (listeners[type] = fn),
        classList: {
          contains: (name) => classes.has(name),
          remove: (name) => classes.delete(name),
          toggle: (name, on) => void (on ? classes.add(name) : classes.delete(name)),
        },
      };
    };
    const storage = fakeStorage();
    const { site, prefs } = await loadContent({
      storage,
      document: { cookie: '', querySelector: () => null, querySelectorAll: () => [], createElement: box },
      MutationObserver: class { observe() {} },
      matchMedia: () => ({ matches: true }), // turns at once
    });
    const [panel, parts] = [box('div'), []];
    const { coverFirst } = site.layOut({ host: box('div'), root: { append: (...all) => parts.push(...all) }, els: { panel } });
    const [corner] = parts;
    const shown = () => [panel.classList.contains('flipped') ? 'cover' : 'list', corner.title];
    const [cover, list] = [['cover', 'Show tracklist'], ['list', 'Show cover']];

    coverFirst(true);
    assert.deepEqual(shown(), cover);
    corner.listeners.click();
    assert.deepEqual(shown(), list);
    assert.equal(prefs.flipped, false);
    assert.equal(storage.data.prefs, undefined);
    // The next song has its cover on show again, and a set after that its list.
    coverFirst(true);
    assert.deepEqual(shown(), cover);
    coverFirst(false);
    assert.deepEqual(shown(), list);
    // Turned over there, it stays so.
    corner.listeners.click();
    assert.deepEqual(shown(), cover);
    assert.equal(storage.data.prefs.flipped, true);
    coverFirst(false);
    assert.deepEqual(shown(), cover);
  });
});

// The panel is pushed up while it opens, and everything in it down by as much. What is left out
// flies away.
test('every part of the panel stays in place while it opens', () => {
  const [, parts] = readWebext('panel.js').match(/panel\.append\(([^)]+)\);/);
  const cover = readWebext('cover-panel.js');
  const [, moved] = cover.match(/\.\.\.\[([^\]]+)\]\.map\(\(box\) => box\.animate\(slide\(from, to\)/);
  const [, counted] = cover.match(/const content = ([^;]+);/);
  for (const part of parts.split(', ')) {
    assert.ok(counted.includes(`${part}.`), `${part} counts for the height`);
    // The songs move in a way of their own, and the buttons stay at the bottom edge.
    if (!['body', 'actions'].includes(part)) assert.ok(moved.split(', ').includes(part), `${part} stays in place`);
  }
});
