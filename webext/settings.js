// What the user has chosen, and how anything is saved in the browser.
'use strict';

globalThis.tracklisterSettings = ({ ext, ICONS }) => {
  // User preferences, shared by every page but for `tempoColor`, which each site has its own of.
  const SERVICE_IDS = Object.keys(ICONS);
  // Offered in the settings, but switched off until the user wants them.
  const OFF_BY_DEFAULT = new Set(['Deezer', 'Discogs', 'Songlink']);
  const byDefault = (id) => ({ id, on: !OFF_BY_DEFAULT.has(id) });
  const prefs = { services: SERVICE_IDS.map(byDefault), flipped: false, skipUncertain: false, tempoLine: true, tempoColor: null };
  // What a site has of its own is not saved with the rest: a page of another site that is
  // open too would put back what it had read before.
  const SITE_KEY = `prefs:${location.hostname}`;
  let oldColor = null; // from when all sites had the same, for those where none was picked since

  async function loadPrefs() {
    try {
      const { prefs: saved, [SITE_KEY]: own = saved } = await ext.storage.local.get(['prefs', SITE_KEY]);
      if (!saved) return;
      const known = (saved.services ?? [])
        .map((x) => (x?.id === 'More…' ? { ...x, id: 'Songlink' } : x)) // its name before
        .filter((x) => SERVICE_IDS.includes(x?.id));
      const missing = SERVICE_IDS.filter((id) => !known.some((x) => x.id === id));
      prefs.services = [...known.map((x) => ({ id: x.id, on: x.on !== false })), ...missing.map(byDefault)];
      prefs.flipped = !!saved.flipped;
      prefs.skipUncertain = !!saved.skipUncertain;
      prefs.tempoLine = saved.tempoLine !== false;
      oldColor = saved.tempoColor;
      if (own.tempoColor === 'rainbow' || /^#[0-9a-f]{6}$/i.test(own.tempoColor)) prefs.tempoColor = own.tempoColor;
    } catch {
      // Keep the defaults.
    }
  }
  // Nothing waits for this. In a page that is open while the extension is updated, Chrome
  // never answers at that moment, and throws at once from then on.
  const store = async (items) => {
    try {
      await ext.storage.local.set(items);
    } catch {
      // The next visit does without it.
    }
  };
  const savePrefs = () => {
    const { tempoColor } = prefs;
    return store({ prefs: { ...prefs, tempoColor: oldColor }, [SITE_KEY]: { tempoColor } });
  };

  return { prefs, loadPrefs, store, savePrefs };
};
