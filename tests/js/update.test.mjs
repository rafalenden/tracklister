import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fakeStorage, loadContent } from './load.mjs';

// The page of an extension whose app answers with `replies`, by the type of the message.
async function page(replies, storage = fakeStorage()) {
  const asked = [];
  const sendMessage = async (msg) => {
    asked.push(msg.type);
    return replies[msg.type] ?? { ok: false, error: 'Unknown message type.' };
  };
  const { ui, tellOfUpdate } = await loadContent({ storage, sendMessage });
  const shown = [];
  ui.showUpdate = (update) => shown.push(update);
  return { asked, shown, storage, tellOfUpdate };
}
const newer = { update: { ok: true, update: '1.2.0' }, openApp: { ok: true } };

describe('the line about a newer app', () => {
  test('shows once for each page, and opens the app', async () => {
    const { asked, shown, tellOfUpdate } = await page(newer);
    await tellOfUpdate();
    await tellOfUpdate();
    assert.deepEqual(shown.map((x) => x.text), ['Tracklister 1.2.0 is out']);
    await shown[0].onOpen();
    assert.deepEqual(asked, ['update', 'openApp']);
    assert.equal(shown.at(-1), null);
  });

  test('says what to do if the app cannot be opened', async () => {
    const { shown, tellOfUpdate } = await page({ update: newer.update });
    await tellOfUpdate();
    await shown[0].onOpen();
    assert.equal(shown.at(-1).text, 'Open Tracklister to install 1.2.0');
    assert.equal(shown.at(-1).onOpen, undefined);
  });

  test('stays hidden for a version that the user has closed it for', async () => {
    const first = await page(newer);
    await first.tellOfUpdate();
    first.shown[0].onHide();
    assert.equal(first.shown.at(-1), null);
    await new Promise((r) => setImmediate(r));
    const same = await page(newer, first.storage);
    await same.tellOfUpdate();
    assert.deepEqual(same.shown, []);
    const next = await page({ update: { ok: true, update: '1.3.0' } }, first.storage);
    await next.tellOfUpdate();
    assert.equal(next.shown.length, 1);
  });

  test('says nothing with the newest app, an older one that cannot tell, or none', async () => {
    for (const update of [{ ok: true, update: null }, undefined, { ok: false, native: false, error: 'No app' }]) {
      const { shown, tellOfUpdate } = await page({ update });
      await tellOfUpdate();
      assert.deepEqual(shown, []);
    }
  });
});
