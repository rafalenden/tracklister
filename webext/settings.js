// What the user has chosen, and how anything is saved in the browser.
'use strict';

globalThis.tracklisterSettings = ({ ext, ICONS }) => {
  // User preferences, shared by every page.
  const SERVICE_IDS = Object.keys(ICONS);
  // Offered in the settings, but switched off until the user wants them.
  const OFF_BY_DEFAULT = new Set(['Deezer', 'Discogs', 'Songlink']);
  const byDefault = (id) => ({ id, on: !OFF_BY_DEFAULT.has(id) });
  const prefs = { services: SERVICE_IDS.map(byDefault), flipped: false, skipUncertain: false, tempoLine: true, tempoColor: null, bands: true };

  async function loadPrefs() {
    try {
      const saved = (await ext.storage.local.get('prefs')).prefs;
      if (!saved) return;
      const known = (saved.services ?? [])
        .map((x) => (x?.id === 'More…' ? { ...x, id: 'Songlink' } : x)) // its name before
        .filter((x) => SERVICE_IDS.includes(x?.id));
      const missing = SERVICE_IDS.filter((id) => !known.some((x) => x.id === id));
      prefs.services = [...known.map((x) => ({ id: x.id, on: x.on !== false })), ...missing.map(byDefault)];
      prefs.flipped = !!saved.flipped;
      prefs.skipUncertain = !!saved.skipUncertain;
      prefs.tempoLine = saved.tempoLine !== false;
      prefs.bands = saved.bands !== false;
      if (saved.tempoColor === 'rainbow' || /^#[0-9a-f]{6}$/i.test(saved.tempoColor)) prefs.tempoColor = saved.tempoColor;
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
  const savePrefs = () => store({ prefs });

  return { prefs, loadPrefs, store, savePrefs };
};
