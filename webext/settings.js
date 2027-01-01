// What the user has chosen, and how anything is saved in the browser.
'use strict';

globalThis.tracklisterSettings = ({ ext, ICONS }) => {
  // User preferences, shared by every page but for `tempoColor`, which each site has its own of.
  const SERVICE_IDS = Object.keys(ICONS);
  // Offered in the settings, but switched off until the user wants them.
  const OFF_BY_DEFAULT = new Set(['Deezer', 'Discogs', 'Songlink']);
  const byDefault = (id) => ({ id, on: !OFF_BY_DEFAULT.has(id) });
  // Among the services are the links that the user added: { id, on, name, url }. See links.js.
  const newLink = () => ({ id: `own-${Date.now()}`, on: true, name: '', url: '' });
  const prefs = { services: SERVICE_IDS.map(byDefault), flipped: false, skipUncertain: false, tempoLine: true, tempoColor: null };
  // What a site has of its own is not saved with the rest: a page of another site that is
  // open too would put back what it had read before.
  const SITE_KEY = `prefs:${location.hostname}`;
  let oldColor = null; // from when all sites had the same, for those where none was picked since

  // The services as they were saved, without those that are gone and with those that are new.
  function servicesFrom(saved) {
    const known = (saved ?? [])
      .map((x) => (x?.id === 'More…' ? { ...x, id: 'Songlink' } : x)) // its name before
      .map((x) => {
        if (SERVICE_IDS.includes(x?.id)) return { id: x.id, on: x.on !== false };
        const { id, on, name, url } = x ?? {};
        return [id, name, url].every((text) => typeof text === 'string') ? { id, on: on !== false, name, url } : null;
      })
      .filter(Boolean);
    const missing = SERVICE_IDS.filter((id) => !known.some((x) => x.id === id));
    return [...known, ...missing.map(byDefault)];
  }

  async function loadPrefs() {
    try {
      const { prefs: saved, [SITE_KEY]: own = saved } = await ext.storage.local.get(['prefs', SITE_KEY]);
      if (!saved) return;
      prefs.services = servicesFrom(saved.services);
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
  const PAGE = Math.random();
  const savePrefs = () => {
    const { tempoColor } = prefs;
    return store({ prefs: { ...prefs, tempoColor: oldColor, by: PAGE }, [SITE_KEY]: { tempoColor } });
  };

  // Follows what other pages do to the services, and tells `then`. Otherwise the next thing that
  // is saved here would put back the old ones, and a link that was added there would be lost.
  function followServices(then) {
    ext.storage.onChanged.addListener(({ prefs: changed }) => {
      const { by, services } = changed?.newValue ?? {};
      if (!services || by === PAGE) return;
      prefs.services = servicesFrom(services);
      then();
    });
  }

  return { prefs, loadPrefs, store, savePrefs, newLink, followServices };
};
