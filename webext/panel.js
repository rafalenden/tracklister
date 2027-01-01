// The shared tracklist panel. Each site supplies its own layout.
'use strict';

globalThis.tracklisterPanel = ({
  site, el, icon, prefs, savePrefs, newLink, ICONS, CHECK, NOTE, copyText, serviceLinks, serviceName, isLink, fmtTime,
}) => {
  // How the panel looks on every site. Each adds its own style to it. No colour here
  // belongs to one of them: what stands out does so in greys.
  const STYLE = `
    :host { all: initial; }
    .panel {
      position: relative; display: flex; flex-direction: column; overflow: hidden;
      font: 13px/1.35 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; color: #f2f2f2; color-scheme: dark;
      /* What stands out, the same pointed at, what is written on it, and its tint behind a row. */
      --mark: #e6e6e6; --mark-hover: #fff; --mark-ink: #0f0f0f; --mark-tint: rgba(255,255,255,.13);
      --wrong: #ff8a80;
    }
    header { display: flex; align-items: center; gap: 8px; padding: 12px 16px; user-select: none; }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--mark); flex: none; }
    .dot.busy { animation: pulse 1s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: .25; } }
    .title { font-weight: 600; }
    .status { color: #a0a0a0; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    button {
      font: inherit; color: #f2f2f2; background: #333; border: 0; border-radius: 6px;
      padding: 4px 9px; cursor: pointer;
    }
    button:hover { background: #444; }
    button.primary { background: var(--mark); color: var(--mark-ink); }
    button.primary:hover { background: var(--mark-hover); }
    .bar { height: 2px; background: #333; }
    .bar > i { display: block; height: 100%; width: 0; background: var(--mark); transition: width .2s; }
    /* No strip behind the scrollbar. Older Safaris do not know this and draw a dark one. */
    .body, .settings { overflow-y: auto; overscroll-behavior: contain;
      scrollbar-color: color-mix(in srgb, currentColor 40%, transparent) transparent; }
    /* One line about a newer version of the app. Its tint is weaker than that of a song that
       plays, which may be right below it. */
    .update { display: flex; align-items: center; gap: 8px; flex: none; padding: 7px 8px 7px 16px;
      background: color-mix(in srgb, var(--mark-tint) 45%, transparent); }
    .update[hidden] { display: none; }
    .update span { flex: 1; min-width: 0; }
    .update button { flex: none; }
    .panel .update .hide { display: flex; padding: 5px; background: none; color: #a0a0a0; }
    .panel .update .hide:hover { color: var(--mark-hover); }
    .update .hide svg { width: 12px; height: 12px; fill: currentColor; display: block; }
    .msg { padding: 16px; color: #c8c8c8; }
    .msg.error { color: var(--wrong); }
    .row { display: flex; align-items: center; gap: 12px; padding: 8px 16px; cursor: pointer; border-top: 1px solid #2c2c2c; }
    /* A live stream cannot be moved to a song. */
    .panel.live .row { cursor: default; }
    .row:hover { background: rgba(255,255,255,.05); }
    .row.current { position: relative; background: var(--mark-tint); }
    /* The mark of the row that plays stands clear of the row's edges, so that on
       the first row it does not run into the bar above it. */
    .row.current::before { content: ""; position: absolute; left: 0; top: 10px; bottom: 10px; width: 3px;
      border-radius: 0 3px 3px 0; background: var(--mark); }
    .row.weak .song, .row.weak .artist, .row.weak .bpm, .row.weak .art img, .row.weak .art svg { opacity: .6; }
    .art { position: relative; display: grid; place-items: center; flex: none; width: 40px; height: 40px; padding: 0;
      border-radius: 4px; overflow: hidden; }
    .art, .art:hover { background: linear-gradient(135deg, #4a4a4a, #2b2b2b); }
    .time { position: absolute; z-index: 1; inset: 0; display: grid; place-items: center; background: rgba(0,0,0,.7); color: #fff;
      font-size: 10px; font-weight: 600; font-variant-numeric: tabular-nums; opacity: 0; transition: opacity .12s; }
    .art:hover .time, .art:focus-visible .time { opacity: 1; }
    /* The badge follows the last word of the title. After one that does not fit on
       two lines it has a place of its own, so that it is not cut off with the title. */
    .head .song { margin-right: 8px; }
    .head.long { display: flex; align-items: flex-end; }
    .bpm { display: inline-block; flex: none; padding: 0 5px; border-radius: 4px; background: rgba(255,255,255,.1); color: #c8c8c8;
      font-size: 10px; font-weight: 600; line-height: 15px; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .bpm:empty { display: none; }
    .art svg { width: 16px; height: 16px; fill: #8c8c8c; }
    /* A cover that is dimmed lets through what is behind it. */
    .art:has(img:not([hidden])) svg { visibility: hidden; }
    .art img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .meta { position: relative; min-width: 0; flex: 1; }
    .names { overflow-wrap: anywhere; }
    .long .song, .artist { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
    .links a { text-decoration: none; }
    .song { font-weight: 600; }
    /* Has its line also without a name, so that the services never cover the title. */
    .artist { margin-top: 2px; min-height: 18px; color: #a0a0a0; }
    /* The services show at the right while the song is pointed at, over the end of the
       artist's last line, which fades out before them, so that they need no room of their
       own and nothing moves. Of more than five, the last three show in full, the one before
       them at half strength and the one before that barely, which shows that there are more.
       Pointed at themselves, all of them unfold to the left. Each is 20 pixels wide, or less
       where not all of them fit beside the cover: with links that the user added there can
       be any number. The padding reaches the edges of the row, so that a click just beside
       a service does not jump to the song. */
    .meta { container-type: inline-size; --one: min(20px, (100cqw + 3px) / var(--services)); --all: calc(var(--services) * var(--one)); --shown: min(var(--all), 100px); }
    .meta:has(.links:hover, .links :focus-visible) { --shown: var(--all); }
    /* The fade is 50 pixels long: 16 and 36 are the middles of the two services in it. While
       nothing is folded up it lies outside, to the left. */
    .links { --out: calc(50px - clamp(0px, (var(--all) - var(--shown)) * 10, 50px));
      position: absolute; right: -16px; bottom: -8px; width: var(--shown); height: 18px; padding: 4px 13px 8px 6px; cursor: default;
      display: flex; justify-content: flex-end; align-items: center; overflow: clip; opacity: 0; pointer-events: none;
      mask: linear-gradient(to right, transparent, rgba(0,0,0,.15) 16px, rgba(0,0,0,.5) 36px, #000 50px) right / calc(100% + var(--out)) 100% no-repeat;
      transition: width .2s ease, mask-size .2s ease; }
    .row:is(:hover, :has(:focus-visible)) .links { opacity: 1; pointer-events: auto; }
    .row:is(:hover, :has(:focus-visible)) .names:not(:has(+ .links:empty)) .artist {
      mask: linear-gradient(#000 0 0) top / 100% calc(100% - 18px) no-repeat,
        linear-gradient(to left, transparent, #000 28px) left bottom / calc(100% - var(--shown)) 18px no-repeat;
      transition: mask-size .2s ease;
    }
    @media (prefers-reduced-motion: reduce) { .row .links, .row .names .artist { transition: none !important; } }
    .links:empty { display: none; }
    /* No gaps in between, where a click would do nothing. */
    .links a, .links button { display: grid; place-items: center; flex: none; width: var(--one); padding: 2px 0; color: #a0a0a0; overflow: visible; }
    .links button { background: none; border-radius: 0; }
    .links a:hover, .links button:hover, .links button.copied { color: var(--mark-hover); }
    .links :is(svg, .letter) { width: min(14px, 100%); }
    .links svg { height: 14px; fill: currentColor; display: block; }
    /* Stands in for the logo of a link that the user added. */
    .letter { display: grid; place-items: center; flex: none; width: 14px; height: 14px; border-radius: 3px; background: currentColor;
      font-size: 10px; font-weight: 700; line-height: 1; -webkit-text-fill-color: var(--mark-ink); }
    /* A square, for the tint while the settings are open. The margin keeps the header low. */
    .gear { background: none; margin: -2px 0; padding: 4px; display: flex; color: #a0a0a0; }
    .gear:hover { background: none; color: var(--mark-hover); }
    .gear.on { background: var(--mark-tint); color: var(--mark-hover); }
    .gear svg { width: 15px; height: 15px; fill: currentColor; display: block; }
    .settings { display: none; padding: 6px 0; }
    .panel.configuring .settings { display: block; }
    .panel.configuring .body, .panel.configuring .actions { display: none; }
    .settings h4 { margin: 10px 16px 6px; font-size: 11px; font-weight: 600; color: #a0a0a0; text-transform: uppercase; letter-spacing: .04em; }
    .svc { display: flex; flex-wrap: wrap; align-items: center; padding: 0 10px 0 16px; }
    .svc.dragging { background: #2e2e2e; }
    .svc .toggle { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; padding: 5px 0; cursor: pointer; }
    .svcs .toggle { cursor: grab; user-select: none; -webkit-user-select: none; }
    .svcs .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .svc.off :is(.name, .letter, .toggle svg) { opacity: .4; }
    .svc svg { width: 15px; height: 15px; fill: #c8c8c8; flex: none; }
    .svc .letter { width: 15px; height: 15px; color: #c8c8c8; }
    .svc .grip { display: flex; padding: 5px 6px; cursor: grab; touch-action: none; }
    .svc button { display: flex; padding: 5px; }
    .settings button, .settings button:hover { background: none; }
    .svc :is(.grip, button) svg { fill: #6f6f6f; }
    .svc :is(.grip, button):hover svg, .svc.dragging .grip svg { fill: var(--mark-hover); }
    .svc button svg { width: 14px; height: 14px; }
    /* The name and the address of a link that the user added, below its row. */
    .fields { box-sizing: border-box; flex: 1 0 100%; display: grid; gap: 6px; padding: 2px 6px 8px 22px; }
    .svc.dragging .fields { display: none; }
    .fields input { box-sizing: border-box; width: 100%; margin: 0; padding: 5px 8px; border: 0; border-radius: 6px;
      background: var(--mark-tint); color: inherit; font: inherit; }
    .fields input:focus { outline: 2px solid var(--mark); }
    .fields input[aria-invalid=true] { outline: 2px solid var(--wrong); }
    /* As high as the longest of what it says, so that nothing below it moves. */
    .fields p { margin: 0; min-height: 2lh; font-size: 11px; color: #a0a0a0; }
    .fields [aria-invalid=true] + p { color: var(--wrong); }
    .add { display: flex; align-items: center; gap: 8px; width: 100%; padding: 5px 16px; color: #a0a0a0; }
    .add:hover { color: var(--mark-hover); }
    .add svg { width: 14px; height: 14px; fill: currentColor; }
    /* A box of our own, since the browser's is light whether it is ticked or not:
       an empty outline when off, filled with a tick on it when on. */
    .toggle input {
      appearance: none; -webkit-appearance: none; box-sizing: border-box; flex: none;
      display: grid; place-content: center; width: 14px; height: 14px; margin: 0;
      border: 1.5px solid #8a8a8a; border-radius: 4px; background: none; cursor: pointer;
    }
    .toggle input:hover { border-color: var(--mark-hover); }
    .toggle input:checked { border-color: var(--mark); background: var(--mark); }
    .toggle input:checked:hover { border-color: var(--mark-hover); background: var(--mark-hover); }
    .toggle input:checked::after {
      content: ""; width: 3px; height: 7px; margin-top: -2px;
      border: solid var(--mark-ink); border-width: 0 2px 2px 0; transform: rotate(45deg);
    }
    .toggle input:focus-visible { outline: 2px solid var(--mark-hover); outline-offset: 2px; }
    .colors { display: flex; gap: 11px; padding: 6px 18px 8px; }
    .colors input {
      appearance: none; -webkit-appearance: none; box-sizing: border-box; width: 18px; height: 18px; margin: 0; padding: 0;
      border: 0; border-radius: 50%; background: var(--color); cursor: pointer;
      box-shadow: inset 0 0 0 1px rgba(255,255,255,.3); /* or black would not show */
    }
    .colors input:checked, .colors input.picked, .colors input:focus-visible { outline: 2px solid var(--mark); outline-offset: 2px; }
    /* The last one opens the browser's color picker. Behind its icon is the color that was picked. */
    .picker { position: relative; display: flex; }
    .picker input:not(.picked) { background: #444; }
    .picker svg { position: absolute; inset: 0; margin: auto; width: 12px; height: 12px; fill: #f2f2f2; pointer-events: none; }
    .picker .picked.light + svg { fill: var(--mark-ink); }
    .colors ::-webkit-color-swatch-wrapper { padding: 0; }
    .colors ::-webkit-color-swatch { border: 0; opacity: 0; }
    .colors ::-moz-color-swatch { border: 0; opacity: 0; }
    .status.wrap { white-space: normal; user-select: text; font-size: 11px; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: auto; padding: 12px 16px; border-top: 1px solid #2c2c2c; }
    .actions:empty { display: none; }
    /* An action stays as wide as the label it came with, whatever it says later
       ("Copied"), so the ones beside it do not move. */
    .actions button { display: grid; white-space: nowrap; }
    .actions button::after { content: attr(data-label); height: 0; overflow: hidden; visibility: hidden; }
  `;

  // The panel can live in either document, and the clipboard belongs to the
  // one that was clicked.
  let host, root, els;
  // The site's part: where the panel is and how large.
  let layout;

  const GEAR =
    'M19.14 12.94a7.4 7.4 0 000-1.88l2.03-1.58a.5.5 0 00.12-.64l-1.92-3.32a.5.5 0 00-.61-.22l-2.39.96a7 7 0 00-1.62-.94l-.36-2.54A.5.5 0 0013.9 2h-3.8a.5.5 0 00-.49.42l-.36 2.54a7 7 0 00-1.62.94l-2.39-.96a.5.5 0 00-.61.22L2.71 8.48a.5.5 0 00.12.64l2.03 1.58a7.4 7.4 0 000 1.88l-2.03 1.58a.5.5 0 00-.12.64l1.92 3.32c.13.22.39.3.61.22l2.39-.96c.5.38 1.04.7 1.62.94l.36 2.54c.04.24.25.42.49.42h3.8c.24 0 .45-.18.49-.42l.36-2.54a7 7 0 001.62-.94l2.39.96c.22.08.48 0 .61-.22l1.92-3.32a.5.5 0 00-.12-.64zM12 15.5a3.5 3.5 0 110-7 3.5 3.5 0 010 7z';
  const GRIP = 'M9 5a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm6 0a1.5 1.5 0 110 3 1.5 1.5 0 010-3zM9 10.5a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm6 0a1.5 1.5 0 110 3 1.5 1.5 0 010-3zM9 16a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm6 0a1.5 1.5 0 110 3 1.5 1.5 0 010-3z';

  const CROSS = 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z';

  const PLUS = 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6z';

  const PENCIL = 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75z';

  const DROPPER = 'M20.71 5.63l-2.34-2.34a1 1 0 00-1.41 0l-3.12 3.12-1.93-1.91-1.41 1.41 1.42 1.42L3 16.25V21h4.75l8.92-8.92 1.42 1.42 1.41-1.41-1.92-1.92 3.12-3.12a1 1 0 00.01-1.42zM6.92 19L5 17.08l8.06-8.06 1.92 1.92z';

  // The first is the site's own.
  const COLORS = { Default: null, Green: '#39ff14', Aqua: '#00d5ff', Purple: '#a64dff', Pink: '#ff2d95', Yellow: '#ffe600', Black: '#000000', Rainbow: 'rainbow' };

  // The color of the line over the waveform.
  function colorOption() {
    const row = el('div', 'colors');
    row.setAttribute('role', 'radiogroup');
    row.setAttribute('aria-label', 'Color of the BPM line');
    const input = (type, name, color) => {
      const node = el('input');
      node.type = type;
      node.title = name;
      node.setAttribute('aria-label', name);
      node.style.setProperty('--color', color);
      row.append(node);
      return node;
    };
    const show = () => {
      const color = /^#/.test(prefs.tempoColor) ? prefs.tempoColor : site.tempo.color();
      const listed = Object.values(COLORS).indexOf(prefs.tempoColor);
      radios.forEach((radio, i) => (radio.checked = i === listed));
      const [red, green, blue] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
      other.classList.toggle('picked', listed < 0);
      other.classList.toggle('light', red * 0.299 + green * 0.587 + blue * 0.114 > 140); // as bright as it looks
      other.style.setProperty('--color', color);
      other.value = color;
      site.tempo.settle();
    };
    const radios = Object.entries(COLORS).map(([name, color]) => {
      const radio = input('radio', name, color === 'rainbow' ? site.tempo.rainbow : color ?? site.tempo.color());
      radio.name = 'tempo-color';
      radio.addEventListener('change', () => {
        prefs.tempoColor = color;
        savePrefs();
        show();
      });
      return radio;
    });
    const other = input('color', 'Other color…');
    const picker = el('span', 'picker');
    row.append(picker);
    picker.append(other, icon(DROPPER));
    // Safari does not do this by itself. The panel stays open for it, see cover-panel.js.
    other.addEventListener('click', () => other.focus());
    // The line follows while the user is still looking for a color.
    other.addEventListener('input', () => {
      prefs.tempoColor = other.value;
      show();
    });
    other.addEventListener('change', savePrefs);
    show();
    return row;
  }

  // On YouTube the line comes and goes with the controls of the player. From a change in its
  // settings on these stay, for as long as the pointer is on the settings or the color picker is open.
  function keepInSight(settings) {
    let choosing = false; // in the color picker, which is outside of the page
    let timer;
    const show = () => {
      clearTimeout(timer);
      site.tempo.bringUp();
      timer = setTimeout(() => (choosing || settings.matches(':hover')) && show(), 1000);
    };
    settings.addEventListener('input', (e) => {
      choosing = e.target.type === 'color';
      show();
    });
    for (const type of ['change', 'focusout']) settings.addEventListener(type, () => (choosing = false));
  }

  // The first letter of a name.
  function letter(name) {
    const node = el('span', 'letter', (name.match(/[\p{L}\p{N}]/u)?.[0] ?? [...name][0] ?? '').toUpperCase());
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  const renderLinks = () => {
    for (const item of rows.values()) item.renderLinks();
  };

  // After a change to the services, here or on another page.
  function showServices() {
    if (host && els.panel.classList.contains('configuring')) renderSettings();
    renderLinks();
  }

  // Which of the user's own links has its fields open, by its id.
  let edited = null;
  function edit(id) {
    edited = id;
    renderSettings();
    els.settings.querySelector('.fields input')?.focus();
  }

  // The name and the address of a link that the user added. They count as they are typed.
  function linkFields(svc, onInput) {
    const fields = el('div', 'fields');
    const hint = el('p');
    const check = () => {
      const wrong = !!svc.url.trim() && !isLink(svc.url);
      address.setAttribute('aria-invalid', String(wrong));
      hint.textContent = wrong
        ? 'Start with https:// or the scheme of an app. Only {query}, {artist} and {title} can be filled in.'
        : '{query} becomes the artist and title. {artist} and {title} work too. With none, the song is copied.';
    };
    const field = (key, label, placeholder) => {
      const input = el('input');
      Object.assign(input, { type: 'text', value: svc[key], placeholder, autocomplete: 'off', autocapitalize: 'off', spellcheck: false });
      input.setAttribute('autocorrect', 'off');
      input.setAttribute('aria-label', label);
      input.addEventListener('input', () => {
        svc[key] = input.value;
        savePrefs();
        onInput();
        // An address that is not finished yet is no mistake.
        if (isLink(svc.url)) check();
      });
      input.addEventListener('change', check);
      // The sites have shortcuts on many keys, and cannot see that a field is being typed in.
      for (const type of ['keydown', 'keypress', 'keyup']) input.addEventListener(type, (e) => e.stopPropagation());
      input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.isComposing) return;
        if (isLink(svc.url)) edit(null);
        else address.focus();
      });
      return input;
    };
    const name = field('name', 'Name', 'Name');
    const address = field('url', 'Link', 'https://…?q={query}');
    fields.append(name, address, hint);
    check();
    return fields;
  }

  function renderSettings() {
    const list = prefs.services;
    const changed = () => {
      savePrefs();
      showServices();
    };
    const tool = (name, shape, onClick) => {
      const button = el('button');
      button.title = name;
      button.setAttribute('aria-label', name);
      button.append(icon(shape));
      button.addEventListener('click', onClick);
      return button;
    };
    // The services sit in their own container so dragging stays among them.
    const services = el('div', 'svcs');
    services.append(
      ...list.map((svc) => {
        const row = el('div', svc.on ? 'svc' : 'svc off');
        row.dataset.id = svc.id;
        const toggle = el('label', 'toggle');
        const box = el('input');
        box.type = 'checkbox';
        box.checked = svc.on;
        box.addEventListener('change', () => {
          svc.on = box.checked;
          changed();
        });
        const own = svc.url !== undefined;
        const label = () => {
          const name = serviceName(svc);
          return [own ? letter(name) : icon(ICONS[svc.id]), el('span', 'name', name || 'New link')];
        };
        toggle.append(box, ...label());
        const grip = el('span', 'grip');
        grip.append(icon(GRIP));
        makeDraggable(row, toggle, grip, () => {
          const order = [...services.querySelectorAll('.svc')].map((r) => r.dataset.id);
          list.sort((x, y) => order.indexOf(x.id) - order.indexOf(y.id));
          changed();
        });
        row.append(toggle);
        if (own) {
          const open = svc.id === edited;
          const pencil = tool('Edit', PENCIL, () => edit(open ? null : svc.id));
          pencil.setAttribute('aria-expanded', String(open));
          const remove = tool('Delete', CROSS, () => {
            list.splice(list.indexOf(svc), 1);
            changed();
          });
          row.append(pencil, remove);
        }
        row.append(grip);
        if (own && svc.id === edited) {
          row.append(linkFields(svc, () => {
            toggle.replaceChildren(box, ...label());
            renderLinks();
          }));
        }
        return row;
      })
    );
    const add = el('button', 'add');
    add.append(icon(PLUS), 'Add a link');
    add.addEventListener('click', () => {
      const link = newLink();
      list.push(link);
      savePrefs();
      edit(link.id);
    });
    const option = (name, key, after) => {
      const row = el('div', 'svc');
      const toggle = el('label', 'toggle');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = prefs[key];
      box.addEventListener('change', () => {
        prefs[key] = box.checked;
        savePrefs();
        after?.();
      });
      toggle.append(box, el('span', 'name', name));
      row.append(toggle);
      return row;
    };
    const line = el('div');
    if (site.tempo) line.append(el('h4', null, site.tempo.heading ?? 'Waveform'), option('Show BPM line', 'tempoLine', site.tempo.settle), colorOption());
    if (site.tempo?.bringUp) keepInSight(line);
    els.settings.replaceChildren(
      line,
      el('h4', null, 'Services · drag to reorder'),
      services,
      add,
      el('h4', null, 'Copy tracklist'),
      option('Skip uncertain (dimmed) tracks', 'skipUncertain')
    );
  }

  // Drag a row by its grip, icon or name: the row follows the pointer by swapping
  // places with its neighbours, and `onDrop` runs once when it is released.
  // A press on the icon or name that stays put is still a click on the checkbox.
  function makeDraggable(row, toggle, grip, onDrop) {
    const SLOP = 4; // pixels a press may wander and still be a click
    let dragged = false;
    // Letting go of a drag over the label must not tick the box. (A key press
    // on the box arrives here as a click too, with a `detail` of 0.)
    toggle.addEventListener('click', (e) => {
      if (dragged && e.detail) e.preventDefault();
    });
    row.addEventListener('pointerdown', (down) => {
      dragged = false;
      if (down.button !== 0 || down.target.closest('input, button, .fields')) return;
      const view = row.ownerDocument.defaultView;
      // The hand stays closed wherever the pointer goes: between two swaps it is
      // over a neighbour, and it may leave the list or the panel altogether.
      const hands = [row.getRootNode(), row.ownerDocument.documentElement].map((within) => {
        const style = el('style', null, '* { cursor: grabbing !important; }');
        return { show: () => within.append(style), hide: () => style.remove() };
      });
      const start = () => {
        dragged = true;
        row.classList.add('dragging');
        for (const hand of hands) hand.show();
      };
      if (grip.contains(down.target)) {
        down.preventDefault();
        start();
      }
      let moved = false;
      const onMove = (e) => {
        if (!dragged) {
          if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < SLOP) return;
          start();
        }
        const others = [...row.parentElement.querySelectorAll('.svc')].filter((r) => r !== row);
        const next = others.find((r) => {
          const box = r.getBoundingClientRect();
          return e.clientY < box.top + box.height / 2;
        });
        if (next ? row.nextElementSibling !== next : row !== row.parentElement.lastElementChild) {
          row.parentElement.insertBefore(row, next ?? null);
          moved = true;
        }
      };
      const onUp = () => {
        view.removeEventListener('pointermove', onMove, true);
        view.removeEventListener('pointerup', onUp, true);
        view.removeEventListener('pointercancel', onUp, true);
        row.classList.remove('dragging');
        for (const hand of hands) hand.hide();
        if (moved) onDrop();
      };
      // Listen on the window: moving the row in the DOM mid-drag would drop
      // a pointer capture held by anything in it.
      view.addEventListener('pointermove', onMove, true);
      view.addEventListener('pointerup', onUp, true);
      view.addEventListener('pointercancel', onUp, true);
    });
  }

  function mount() {
    if (host) {
      settle();
      return;
    }
    // Firefox also runs a new version of the extension in pages that are open. The panel of
    // the old version is still there then, and no longer does anything.
    for (const doc of [document, ...[...document.querySelectorAll('iframe')].map((frame) => frame.contentDocument)]) {
      for (const old of doc?.querySelectorAll('tracklister-panel, tracklister-tab, tracklister-cover, tracklister-tempo') ?? []) old.remove();
    }
    host = document.createElement('tracklister-panel');
    root = host.attachShadow({ mode: 'closed' });
    root.append(el('style', null, STYLE + site.STYLE));
    const panel = el('div', 'panel');
    const header = el('header');
    const dot = el('span', 'dot');
    const status = el('span', 'status');
    const gear = el('button', 'gear');
    gear.setAttribute('aria-label', 'Settings');
    gear.append(icon(GEAR));
    header.append(dot, el('span', 'title', 'Tracklist'), status, gear);
    const bar = el('div', 'bar');
    const fill = el('i');
    bar.append(fill);
    const body = el('div', 'body');
    const actions = el('div', 'actions');
    const settings = el('div', 'settings');
    const news = el('div', 'update');
    panel.append(header, bar, news, settings, body, actions);
    gear.addEventListener('click', () => {
      const on = panel.classList.toggle('configuring');
      gear.classList.toggle('on', on);
      if (on) edit(null);
    });
    els = { panel, header, bar, dot, status, fill, news, body, actions, settings };
    renderUpdate();
    layout = site.layOut({ host, root, els, revealCurrent });
    settle();
  }

  // What the line under the header says, if there is a newer app: { text, onOpen, onHide }.
  let update = null;
  function showUpdate(next) {
    update = next;
    if (host) renderUpdate();
  }

  function renderUpdate() {
    els.news.hidden = !update;
    if (!update) return;
    const button = (cls, label, onClick) => {
      const node = el('button', cls, label);
      node.addEventListener('click', (e) => {
        e.stopPropagation();
        onClick();
      });
      return node;
    };
    const hide = button('hide', null, update.onHide);
    hide.setAttribute('aria-label', 'Hide');
    hide.append(icon(CROSS));
    els.news.replaceChildren(el('span', null, update.text), ...(update.onOpen ? [button('primary', 'Update…', update.onOpen)] : []), hide);
  }

  const settle = () => host && layout.settle();
  const coverFirst = (on) => host && layout.coverFirst?.(on);

  function unmount() {
    host?.remove();
    if (host) layout.remove?.();
    host = null;
    rows?.clear();
    currentRow = null;
  }

  // `whole` is for what has to be read to the end, even if it takes a few lines.
  function setStatus(text, { busy = false, progress = null, whole = false } = {}) {
    mount();
    els.status.textContent = text;
    els.status.classList.toggle('wrap', whole);
    els.dot.classList.toggle('busy', busy);
    els.fill.style.width = progress == null ? '0' : `${Math.round(progress * 100)}%`;
  }

  function setActions(defs) {
    mount();
    els.actions.replaceChildren(
      ...defs.map((d) => {
        const b = el('button', d.primary ? 'primary' : null, d.label);
        b.dataset.label = d.label;
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          d.onClick(b);
        });
        return b;
      })
    );
  }

  function showMessage(text, isError = false) {
    mount();
    clearRows();
    els.body.replaceChildren(el('div', isError ? 'msg error' : 'msg', text));
  }

  // Rows are kept and updated in place, keyed by song. Rebuilding the list
  // on every new sample made it flicker and swallowed clicks mid-press.
  const rows = new Map();
  let seekHandler = () => {};

  // Whether the title and the badge take more than two lines depends on the width of
  // the panel and the font of the site, so it is measured, again whenever that changes.
  let fitting = null;
  function fit(head) {
    head.classList.remove('long');
    head.classList.toggle('long', head.offsetHeight > 2.5 * parseFloat(getComputedStyle(head).lineHeight));
  }

  function createRow(e) {
    // All of it jumps to the song, except for the services and the edge around them.
    // By the path of the click, as the copy button may have changed its icon by now,
    // and an icon that is gone is no longer inside anything.
    const row = el('div', 'row');
    row.addEventListener('click', (event) => {
      if (!event.composedPath().includes(links)) seekHandler(Number(row.dataset.start));
    });
    const bpm = el('div', 'bpm');
    const song = el('span', 'song', e.match.title || 'Unknown title');
    const artist = el('span', 'artist', e.match.artist || '');
    const head = el('div', 'head');
    head.append(song, bpm);
    const setTempo = (tempo) => {
      const label = tempo ? `${Math.round(tempo.own)} BPM` : '';
      if (bpm.textContent !== label) bpm.textContent = label;
    };
    // A note stands in for the cover until it has loaded, or for good when
    // there is none. (Safari outlines an image that has nothing to show.)
    const art = el('button', 'art');
    const time = el('span', 'time');
    art.append(icon(NOTE), time);
    const setTime = (label) => {
      if (time.textContent === label) return;
      time.textContent = label;
      art.title = `Jump to ${label}`;
      art.setAttribute('aria-label', art.title);
    };
    let artURL = null;
    const setArt = (url) => {
      if (url === artURL || !/^https:\/\//.test(url ?? '')) return;
      artURL = url;
      art.querySelector('img')?.remove();
      const img = el('img');
      img.alt = '';
      img.hidden = true;
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('load', () => (img.hidden = false));
      img.addEventListener('error', () => img.remove());
      img.src = url;
      art.append(img);
    };
    setArt(e.match.artworkURL);
    const meta = el('div', 'meta');
    const names = el('div', 'names');
    fitting ??= new ResizeObserver((changes) => changes.forEach((change) => fit(change.target)));
    fitting.observe(head);
    names.append(head, artist);
    meta.append(names);
    const links = el('div', 'links');
    const copyButton = (text, title) => {
      const b = el('button');
      const show = (copied) => {
        b.replaceChildren(icon(copied ? CHECK : ICONS['Copy song']));
        b.classList.toggle('copied', copied);
        b.title = copied ? 'Copied' : title;
        b.setAttribute('aria-label', b.title);
      };
      show(false);
      b.addEventListener('click', async () => {
        await copyText(text, b);
        show(true);
        setTimeout(() => show(false), 1500);
      });
      return b;
    };
    const renderLinks = () => {
      links.replaceChildren(
        ...serviceLinks(e.match).map(([label, href, title, own]) => {
          if (label === 'Copy song') return copyButton(href, title);
          const a = el('a');
          a.append(own ? letter(own.name) : icon(ICONS[label]));
          a.setAttribute('aria-label', title);
          a.href = href;
          // An app opens without a tab. A frame may not open one, but the page around it may.
          a.target = own && !own.web ? '_top' : '_blank';
          if (own?.copy) a.addEventListener('click', () => copyText(own.copy, a).catch(() => {}));
          a.rel = 'noopener noreferrer';
          a.title = title;
          return a;
        })
      );
      meta.style.setProperty('--services', links.childElementCount);
    };
    renderLinks();
    meta.append(links);
    row.append(art, meta);
    return { row, setTime, renderLinks, setArt, setTempo };
  }

  function clearRows() {
    currentRow = null;
    rows.clear();
  }

  // `timeOf` writes the time of a song. `live` is for a list that cannot be jumped in.
  function showEntries(entries, onSeek, emptyText, { timeOf = fmtTime, live = false } = {}) {
    mount();
    seekHandler = onSeek;
    els.panel.classList.toggle('live', live);
    if (!entries.length) {
      // Left alone while it stays the same, as it may be under the pointer.
      if (els.body.querySelector(':scope > .msg')?.textContent !== emptyText) showMessage(emptyText);
      return;
    }
    els.body.querySelector(':scope > .msg')?.remove();

    const seen = new Map();
    const wanted = [];
    for (const e of entries) {
      // The same song can legitimately appear twice in a set.
      const n = seen.get(e.key) ?? 0;
      seen.set(e.key, n + 1);
      const id = `${e.key}#${n}`;
      let item = rows.get(id);
      if (!item) {
        item = createRow(e);
        rows.set(id, item);
      }
      item.setArt(e.match.artworkURL);
      item.setTempo(e.tempo);
      item.setTime(timeOf(e.start));
      item.row.dataset.start = String(e.start);
      item.row.classList.toggle('weak', !e.sure);
      wanted.push([id, item.row]);
    }
    const keep = new Set(wanted.map(([id]) => id));
    for (const [id, item] of rows) {
      if (!keep.has(id)) {
        if (item.row === currentRow) currentRow = null;
        item.row.remove();
        rows.delete(id);
      }
    }
    wanted.forEach(([, row], i) => {
      if (els.body.children[i] !== row) els.body.insertBefore(row, els.body.children[i] ?? null);
    });
  }

  // Marks the row for the song at `position` seconds, and scrolls to it
  // whenever the current song changes (not on every tick, so the list can
  // still be scrolled by hand).
  let currentRow = null;
  function highlight(position) {
    if (!host?.isConnected) return;
    let match = null;
    if (Number.isFinite(position)) {
      for (const row of els.body.children) {
        if (!row.dataset?.start) continue;
        if (Number(row.dataset.start) <= position + 1) match = row;
        else break;
      }
    }
    if (match === currentRow) return;
    currentRow?.classList.remove('current');
    currentRow = match;
    if (!match) return;
    match.classList.add('current');
    revealCurrent();
  }

  function revealCurrent(behavior = 'smooth') {
    if (!host?.isConnected || !currentRow) return;
    const top = currentRow.offsetTop - els.body.offsetTop;
    els.body.scrollTo({ top: Math.max(0, top - els.body.clientHeight / 3), behavior });
  }

  return { settle, coverFirst, mount, unmount, setStatus, setActions, showMessage, showUpdate, showServices, showEntries, highlight };
};
