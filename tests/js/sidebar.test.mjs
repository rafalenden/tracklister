import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadContent } from './load.mjs';

const CLEAR = 'rgba(0, 0, 0, 0)';

function node({ name = 'div', width = 336, color = CLEAR, href, children = [] } = {}) {
  const self = { localName: name, color, children, getBoundingClientRect: () => ({ width }) };
  if (href) self.pathname = new URL(href, 'https://soundcloud.com').pathname;
  for (const child of children) child.parentElement = self;
  return self;
}

async function topOf({ classic = null, links = [] }) {
  const { sidebarTop } = await loadContent({ location: new URL('https://soundcloud.com/Artist/set') });
  return sidebarTop({
    defaultView: { getComputedStyle: (x) => ({ backgroundColor: x.color }) },
    querySelector: () => classic,
    querySelectorAll: () => links,
  });
}

describe('where the panel goes in the sidebar', () => {
  test('signed in: in front of the artist card, not another one or a hidden copy', async () => {
    const link = (href, width) => node({ name: 'a', href, width });
    const [other, hidden, own] = [link('/fan/followers'), link('/artist/followers', 0), link('/artist/followers')];
    const card = node({ color: 'rgb(33, 33, 33)', children: [node({ children: [own] })] });
    node({ name: 'main', color: 'rgb(18, 18, 18)', children: [node({ children: [card] })] });
    assert.equal(await topOf({ links: [other, hidden, own] }), card);
  });
  test('signed out: in front of everything else, without counting the panel itself', async () => {
    const first = node({ name: 'article' });
    assert.equal(await topOf({ classic: node({ children: [node({ name: 'tracklister-panel' }), first] }) }), first);
  });
  test('a hidden sidebar is told from one that is not drawn yet', async () => {
    assert.equal(await topOf({ classic: node({ width: 0, children: [node()] }) }), null);
    assert.equal(await topOf({ links: [node({ name: 'a', href: '/artist/followers', width: 0 })] }), null);
    assert.equal(await topOf({}), undefined);
    assert.equal(await topOf({ classic: node() }), undefined);
    const loose = node({ name: 'a', href: '/artist/followers' });
    node({ name: 'main', color: 'rgb(18, 18, 18)', children: [loose] });
    assert.equal(await topOf({ links: [loose] }), undefined);
  });
});
