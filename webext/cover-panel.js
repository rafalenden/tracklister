// The panel over the cover of a set: its look, resizing and page-turn animation. For the
// sites that show a cover large enough, which say where it is:
//   round         the radius of the cover's corners
//   pageStyle     for the page itself while the panel is in it
//   look()        { doc, cover, level, standIn() }: the document that the set is in, its cover
//                 if that is on show and large enough, the z-index the panel needs, and for a
//                 page without a cover where one can be made: { box, first, css }, or null
//   viewBottom()  how far down that document can be seen
'use strict';

globalThis.tracklisterCoverPanel = ({ el, icon, NOTE, prefs, savePrefs, round, pageStyle, look, viewBottom }) => {
  const STYLE = `
    /* Over the cover, which shows through until the panel is pointed at: blurred, so
       that its details do not get in the way of the text. Then it opens down to the
       player. */
    .panel {
      background: rgba(20,20,20,.72); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);
      /* It stays solid until the corner is on its way back. */
      border-radius: ${round}px; pointer-events: auto; transition: background-color .15s .15s, clip-path .15s ease;
      /* Without the corner that is folded over. */
      clip-path: polygon(0 0, 100% 0, 100% calc(100% - var(--fold)), calc(100% - var(--fold)) 100%, 0 100%);
    }
    .panel.open { background: #212121; transition: background-color .15s; }
    .panel.flat { clip-path: none; }
    /* What the panel is seen through while it opens: see move(). */
    .sheet { position: absolute; inset: 0 0 auto; overflow: hidden; border-radius: ${round}px; pointer-events: none; }
    .sheet.moving .actions { position: relative; z-index: 1; background: #212121; box-shadow: 0 2px #212121; }
    /* Lets the list scroll as far as it can once the panel is small. Never seen itself. */
    .sheet.moving .panel:not(.open) .body::after { content: ""; display: block; height: var(--more); }
    /* Turned over, so that the cover can be seen and clicked. */
    .panel.flipped:not(.turning) { visibility: hidden; }
    /* The folded corner: of the list, with the cover under it, or the other way round. */
    :host { --fold: 34px; }
    /* Hangs from its bottom edge, so that it stays in the corner whatever its size is.
       Its shadow may only fall on the paper, not outside the box. */
    .flip { position: absolute; z-index: 1; right: 0; top: var(--paper); translate: 0 -100%; width: var(--fold); height: var(--fold);
      padding: 0; clip-path: inset(-9px 0 0 -9px); transition: width .15s ease, height .15s ease; pointer-events: auto; }
    .flip, .flip:hover { background: none; }
    .flip i { position: absolute; inset: 0; border-radius: 7px 0 ${round}px; -webkit-backface-visibility: hidden; backface-visibility: hidden; }
    /* What is under the open panel: a box has no shadow under itself. */
    .flip .ground { background: linear-gradient(135deg, transparent 50%, rgba(0,0,0,.35) 50%); border-bottom-right-radius: 7px; opacity: 0; }
    /* The shadow at the crease, on what is under the paper. */
    .flip .fold { background: linear-gradient(135deg, transparent 50%, rgba(0,0,0,.6) 50%, transparent 78%); }
    .flip.flipped .fold { background-color: #2b2b2b; }
    /* The two sides of the corner, up to the crease. It swings over that while the panel
       opens, until its front lies flat. */
    .flip .back { background: linear-gradient(135deg, #f4f4f4 10%, #d0d0d0 36%, #8a8a8a 50%, transparent 50%); box-shadow: -3px -3px 4px rgba(0,0,0,.35); }
    .flip .front { background: linear-gradient(135deg, transparent calc(50% - 1px), #212121 calc(50% - 1px)); transform: rotate3d(1, -1, 0, -180deg); }
    .flip:hover, .flip:hover ~ .sheet { --fold: 46px; }
    .flip.open { pointer-events: none; }
    .flip.flat { opacity: 0; }
    /* While the page turns, it has no folded corner: that grows back afterwards. */
    .flip.turning, .flip.turning ~ .sheet { --fold: 0px; }
    .flip.turning { visibility: hidden; }
    .panel.turning { transition: none; pointer-events: none; }
    .page { display: none; position: absolute; z-index: 2; inset: 0 0 auto; border-radius: ${round}px; pointer-events: none; }
    .flip.turning ~ .page { display: block; }
    /* The shadow of the open panel, which would cut off its own. As a filter around the
       panel it would turn off the blur at once, and the bare cover would flash up. */
    .shade { position: absolute; inset: 0 0 auto; border-radius: ${round}px; box-shadow: 0 8px 30px rgba(0,0,0,.5);
      opacity: 0; transform-origin: top; pointer-events: none; transition: opacity .15s; }
    .shade.open { opacity: 1; }
    .flip.turning ~ .shade { display: none; }
    @media (prefers-reduced-motion: reduce) { .panel, .panel.open, .flip, .shade { transition: none; } }
    /* Small, it only scrolls by itself, back to the song that plays: nothing to drag. The
       scrollbar keeps its room, so that the songs do not move as it goes. */
    .panel:not(.open) :is(.body, .settings) { scrollbar-color: transparent transparent; }
    .panel:not(.open) .bar { background: rgba(255,255,255,.12); }
    .panel:not(.open) .row { border-top-color: rgba(255,255,255,.1); }
    .panel:not(.open) .status, .panel:not(.open) .artist, .panel:not(.open) .gear, .panel:not(.open) .bpm { color: #e0e0e0; }
    /* More room for songs. Messages keep their buttons: those are the way on. */
    .panel:not(.open) .body:not(:has(.msg)) ~ .actions { display: none; }
  `;

  // A page of the given size that is being turned by its bottom right corner, from
  // folded over by `fold` (at 0) until it is gone (at 1). The crease moves to the
  // left and stands up on the way, like in a book. Returns clip paths for what
  // still lies flat and for what has been uncovered, and the back of the paper with
  // its shadow: where that is, and what it looks like.
  function turnPage(width, height, fold, progress) {
    const angle = ((45 + 35 * progress) * Math.PI) / 180;
    const foot = width - fold - progress * (width - fold + height / Math.tan(angle));
    // How far a point is past the crease, along the direction that it faces.
    const [nx, ny] = [Math.sin(angle), Math.cos(angle)];
    const past = ([x, y]) => (x - foot) * nx + (y - height) * ny;
    const corners = [[0, 0], [width, 0], [width, height], [0, height]];
    const part = (side) =>
      corners.flatMap((a, i) => {
        const b = corners[(i + 1) % 4];
        const [from, to] = [past(a) * side, past(b) * side];
        const cross = from * to < 0 ? [a.map((v, k) => v + ((b[k] - v) * from) / (from - to))] : [];
        return from >= 0 ? [a, ...cross] : cross;
      });
    const path = (points) => `M${points.map((p) => p.map((v) => v.toFixed(1)).join(' ')).join('L') || '0 0'}Z`;
    const uncovered = part(1);
    const back = uncovered.map((p) => [p[0] - 2 * past(p) * nx, p[1] - 2 * past(p) * ny]);
    // The gradient runs across the crease, which is this far from where it starts.
    const crease = (width * nx + height * ny) / 2 - past([width / 2, height / 2]);
    const depth = Math.min(past([width, height]), 120);
    const at = (x) => `${(crease + x * depth).toFixed(1)}px`;
    return {
      flat: `path("${path(part(-1))}")`,
      uncovered: `path("${path(uncovered)}")`,
      back: `path("${path(back)}${path(uncovered)}")`,
      paper: `linear-gradient(${(180 - (angle * 180) / Math.PI).toFixed(1)}deg, #a6a6a6 ${at(-2.5)}, #f4f4f4 ${at(-0.8)}, #d0d0d0 ${at(-0.3)}, #8a8a8a ${at(0)}, rgba(0,0,0,.6) ${at(0)}, transparent ${at(0.55)})`,
    };
  }

  function layOut({ host, root, els, revealCurrent }) {
    const { panel, header, bar, news, body, actions, settings } = els;
    // The cover the panel is over, and since when the page has had none on show.
    let cover = null;
    let missingSince = null;
    // The cover made for a page that has none.
    let standIn = null;
    // Whether the panel is being pointed at, for long enough to open.
    let pointed = false;
    // Where the pointer is while the panel is open, as seen from the document it is in.
    let pointer = null;
    let following = null;
    // Whether the panel is being turned over.
    let turning = false;
    // Whether the page is one that starts with its cover on show, whatever was chosen last.
    let ownSide = false;

    // Outside the shadow root, so it counts for whatever document the panel is in.
    host.append(el('style', null, pageStyle));

    // Turns the panel over to show the cover, and back. It comes first, so that
    // pointing at it can fold the corner of the panel further.
    const flip = el('button', 'flip');
    const [back, front] = [el('i', 'back'), el('i', 'front')];
    const ground = el('i', 'ground');
    flip.append(ground, el('i', 'fold'), back, front);
    const sheet = el('div', 'sheet');
    sheet.append(panel);
    const paper = el('div', 'page');
    const shade = el('div', 'shade');
    const showFlip = (flipped) => {
      panel.classList.toggle('flipped', flipped);
      flip.classList.toggle('flipped', flipped);
      flip.title = flipped ? 'Show tracklist' : 'Show cover';
      flip.setAttribute('aria-label', flip.title);
    };
    showFlip(prefs.flipped);
    const showSide = (flipped) => {
      turning = false;
      pointed = false;
      showFlip(flipped);
      panel.classList.remove('turning');
      panel.style.clipPath = '';
      fit(true);
      // Lets the corner fold over again from nothing.
      flip.getBoundingClientRect();
      flip.classList.remove('turning');
    };
    // For the page that the panel is on now: the cover comes first, and turning the panel
    // over counts for this page only. Otherwise it is as the user left it on the last one.
    function coverFirst(on) {
      ownSide = on;
      const flipped = on || prefs.flipped;
      if (turning || flipped !== panel.classList.contains('flipped')) showSide(flipped);
    }
    // The page on top is turned: the panel, or the cover with the panel under it.
    const turn = () => {
      if (turning) return;
      land();
      const toCover = !panel.classList.contains('flipped');
      if (!ownSide) {
        prefs.flipped = toCover;
        savePrefs();
      }
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) return showSide(toCover);
      const fold = flip.offsetWidth;
      const width = panel.offsetWidth;
      const height = toCover ? panel.offsetHeight : cover.getBoundingClientRect().height;
      paper.style.height = `${height}px`;
      turning = true;
      let start = null;
      const frame = (now) => {
        if (!turning || !paper.isConnected) return;
        start ??= now;
        const t = Math.min(1, (now - start) / 700);
        if (t === 1) return showSide(toCover);
        const look = turnPage(width, height, fold, t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2);
        panel.style.clipPath = toCover ? look.flat : look.uncovered;
        paper.style.clipPath = look.back;
        paper.style.background = look.paper;
        panel.classList.add('turning');
        flip.classList.add('turning');
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    };
    flip.addEventListener('click', turn);
    root.append(flip, shade, sheet, paper);
    for (const type of ['focusin', 'focusout']) panel.addEventListener(type, () => fit());
    // Below the open panel still counts as pointing at it, however far: its buttons are at
    // its bottom edge, which the pointer easily slips over. To its sides does not. The
    // rounded corners are not part of the panel, so below starts where they do.
    const isPointedAt = () => {
      if (panel.matches(':hover') || flip.matches(':hover')) return true;
      const { left, right, bottom } = panel.getBoundingClientRect();
      return !!pointer && pointer.x >= left && pointer.x <= right && pointer.y >= bottom - round;
    };
    // Follows the pointer on the page until the panel folds up. If the panel is in a frame,
    // the player is below that, in the document around it.
    const follow = () => {
      following?.abort();
      following = new AbortController();
      const view = host.ownerDocument.defaultView ?? window;
      const listen = { capture: true, passive: true, signal: following.signal };
      for (const from of new Set([view, window])) {
        const track = (e) => {
          const frame = from === view ? null : view.frameElement?.getBoundingClientRect();
          const gone = e.type === 'mouseout' && !e.relatedTarget && from === window;
          pointer = gone ? null : { x: e.clientX - (frame?.left ?? 0), y: e.clientY - (frame?.top ?? 0) };
          if (!isPointedAt()) fit();
        };
        for (const type of ['mousemove', 'mouseout']) from.addEventListener(type, track, listen);
      }
    };
    const unfollow = () => {
      following?.abort();
      following = null;
      pointer = null;
    };
    // The folded corner unfolds as the panel opens. So that it does not slip
    // away from a pointer on its way there, opening takes a moment, and does not
    // happen at all close to the corner.
    let opening = null;
    const open = () => {
      clearTimeout(opening);
      opening = null;
      pointed = true;
      follow();
      fit();
    };
    const point = (e) => {
      if (pointed) return;
      const box = panel.getBoundingClientRect();
      if (box.right - e.clientX < 70 && box.bottom - e.clientY < 70) {
        clearTimeout(opening);
        opening = null;
      } else opening ??= setTimeout(open, 200);
    };
    // It can also turn up under a pointer that does not move.
    panel.addEventListener('mouseover', point);
    panel.addEventListener('mousemove', point);
    panel.addEventListener('mouseleave', () => {
      clearTimeout(opening);
      opening = null;
    });
    panel.addEventListener('wheel', () => pointed || open(), { passive: true });
    // Scrolling in the panel never scrolls the page: not at either end of the list,
    // and not over what does not scroll at all.
    panel.addEventListener('wheel', (e) => {
      if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const list = [body, settings].find((x) => x.contains(e.target));
      const left = !list ? 0 : e.deltaY < 0 ? list.scrollTop : list.scrollHeight - list.clientHeight - list.scrollTop;
      if (left < 1) e.preventDefault();
    }, { passive: false });
    // Songs that come in and the settings change its height.
    // What fit() changes itself must not count: it would call itself forever,
    // which freezes the page.
    const watcher = new MutationObserver(() => fit());
    watcher.observe(panel, { childList: true, subtree: true, attributeFilter: ['class'] });

    // A cover for a page without one, in a colour of the set's own.
    function addStandIn({ box, first, css }) {
      const hue = [...location.pathname].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 360, 7);
      standIn = el('tracklister-cover');
      standIn.style.cssText = `display: grid; place-items: center; box-sizing: border-box; flex: none; position: relative; z-index: 2; ${css} border-radius: ${round}px; background: linear-gradient(135deg, hsl(${hue} 45% 45%), hsl(${(hue + 50) % 360} 50% 22%));`;
      const note = icon(NOTE);
      note.style.cssText = 'width: 45%; height: 45%; fill: rgba(255,255,255,.35);';
      standIn.append(note);
      if (first) box.prepend(standIn);
      else box.append(standIn);
      return standIn;
    }

    function removeStandIn() {
      standIn?.remove();
      standIn = null;
    }

    // Keeps the panel over the page's cover, also after the site redraws it. The
    // scan starts before the cover is drawn, so the panel stays out of sight until
    // then. A page without a cover gets a stand-in. Without room for that either, such
    // as in a narrow window, the panel stays hidden.
    function settle() {
      const page = look();
      let found = page.cover;
      if (found) removeStandIn();
      else if (standIn?.isConnected && standIn.ownerDocument === page.doc && standIn.getBoundingClientRect().width > 0) found = standIn;
      if (!found) {
        removeStandIn();
        // Once the page is there, that only has to outlast a redraw.
        const place = page.standIn();
        missingSince = place ? missingSince ?? Date.now() : null;
        if (place && Date.now() - missingSince >= 600) found = addStandIn(place);
      }
      cover = found;
      if (!cover) {
        host.style.cssText = 'display: none;';
        host.dataset.style = '';
        return;
      }
      missingSince = null;
      const parent = cover.closest('main, #content');
      if (host.parentNode !== parent) {
        land();
        pointer = null;
        const scroll = body.scrollTop;
        parent.append(host);
        body.scrollTop = scroll;
      }
      const at = cover.getBoundingClientRect();
      const around = parent.getBoundingClientRect();
      const style = `display: block; position: absolute; z-index: ${page.level}; top: ${(at.top - around.top + parent.scrollTop).toFixed(1)}px; left: ${(at.left - around.left).toFixed(1)}px; width: ${at.width.toFixed(1)}px; height: ${at.height.toFixed(1)}px; pointer-events: none;`;
      if (host.dataset.style !== style) {
        host.dataset.style = style;
        host.style.cssText = style;
      }
      fit();
    }

    // The height of the panel, whether its corner is unfolded, and the animation that
    // is on its way there.
    let size = null;
    let motion = null;

    // Changes the height of the panel. Animating the height itself would lay out all
    // songs and blur the cover again for every frame, which stutters. So the panel gets
    // the larger height at once and is pushed up behind the top edge of the sheet, out of
    // sight, while its contents are pushed down by as much and so stay where they are.
    // Only finished layers move that way, the corner and the shadow along with them.
    // As it folds up, the list also scrolls back to the song playing now, in one movement.
    function move(height, open, scroll, instant) {
      // Rounding can make a pixel of difference, which is not worth another animation.
      if (size?.open === open && Math.abs(size.height - height) <= (open ? 1 : 0)) return;
      const last = size;
      const seen = motion ? panel.getBoundingClientRect().bottom - sheet.getBoundingClientRect().top : last?.height;
      const angle = motion ? motion.angle() : last?.open ? 180 : 0;
      const late = motion?.slack() ?? 0;
      const folds = !open && !!(motion || last?.open);
      motion?.stop();
      motion = null;
      size = { height, open };
      const lie = () => {
        for (const box of [panel, sheet, shade]) box.style.height = `${height}px`;
        flip.style.setProperty('--paper', `${height}px`);
        for (const box of [panel, flip]) box.classList.toggle('flat', open);
        sheet.classList.remove('moving');
        body.style.removeProperty('--more');
      };
      // Where the list is scrolled to, and where it has to be once the panel is small. Only
      // then can it be told how far that is, so the panel gets that size for a moment.
      const start = scroll + late;
      let goal = start;
      if (folds) {
        lie();
        body.scrollTop = start;
        revealCurrent('instant');
        goal = body.scrollTop;
      }
      if (!last || instant || (!open && !last.open) || matchMedia('(prefers-reduced-motion: reduce)').matches) return lie();
      const tall = Math.max(seen, height);
      for (const box of [panel, sheet, shade]) box.style.height = `${tall}px`;
      flip.style.setProperty('--paper', `${tall}px`);
      for (const box of [panel, flip]) box.classList.remove('flat');
      sheet.classList.add('moving');
      const [from, to] = [tall - seen, tall - height];
      const timing = { duration: 300, easing: 'cubic-bezier(.37,0,.63,1)', fill: 'both' };
      const slide = (a, b) => ({ transform: [`translateY(${a}px)`, `translateY(${b}px)`] });
      const swing = (a, b) => ({ transform: [a, b].map((x) => `rotate3d(1, -1, 0, ${x}deg)`) });
      // With more room the list may no longer be scrolled as far. It gets there on the way.
      const end = body.scrollHeight - body.clientHeight;
      const slack = open ? late + Math.max(0, scroll - end) : 0;
      if (folds) {
        body.style.setProperty('--more', `${Math.max(0, Math.ceil(Math.max(start, goal) - end) + 1)}px`);
        body.scrollTop = start;
      }
      const main = panel.animate(slide(-from, -to), timing);
      const moves = [
        main,
        flip.animate(slide(-from, -to), timing),
        ...[header, bar, news, settings].map((box) => box.animate(slide(from, to), timing)),
        body.animate(slack
          ? { ...slide(from - slack, to), clipPath: [`inset(${slack}px 0 0)`, 'inset(0)'] }
          : slide(from, to), timing),
        shade.animate({ transform: [`scaleY(${seen / tall})`, `scaleY(${height / tall})`] }, timing),
        back.animate(swing(angle, open ? 180 : 0), timing),
        front.animate(swing(angle - 180, open ? 0 : -180), timing),
        ground.animate({ opacity: open ? [angle ? 1 : 0, 1, 1] : [1, 1, 0], offset: [0, 0.3, 1] }, timing),
      ];
      const done = () => main.effect.getComputedTiming().progress ?? 1;
      motion = {
        angle: () => angle + ((open ? 180 : 0) - angle) * done(),
        slack: () => slack * (1 - done()),
        stop: () => moves.forEach((x) => x.cancel()),
        end() {
          motion.stop();
          motion = null;
          lie();
          if (open) return;
          body.scrollTop = goal;
          // In case another song has begun on the way.
          revealCurrent();
        },
      };
      const { end: finish } = motion;
      const current = () => motion?.end === finish;
      main.onfinish = () => current() && finish();
      if (!folds || goal === start) return;
      const follow = () => {
        if (!current()) return;
        body.scrollTop = start + (goal - start) * done();
        requestAnimationFrame(follow);
      };
      requestAnimationFrame(follow);
    }

    // Ends the animation at once.
    const land = () => motion?.end();

    // The panel is as large as the cover. While pointed at (or used with the keyboard)
    // it may reach down to the player, as far as its songs need. So it does while a color
    // is picked, for which the pointer goes to a window of the browser.
    function fit(instant = false) {
      // It keeps its size while it is turned over.
      if (turning || !cover) return;
      pointed &&= isPointedAt();
      if (!pointed) unfollow();
      const open = pointed || !!panel.querySelector(':focus-visible, input[type="color"]:focus');
      const scroll = body.scrollTop;
      for (const box of [panel, shade, flip]) box.classList.toggle('open', open);
      const at = cover.getBoundingClientRect();
      const room = open ? Math.max(at.height, viewBottom() - 16 - at.top) : at.height;
      const content = header.offsetHeight + bar.offsetHeight + news.offsetHeight + body.scrollHeight + settings.scrollHeight + actions.offsetHeight;
      move(Math.round(Math.max(at.height, Math.min(room, content + 1))), open, scroll, instant);
      watcher.takeRecords();
    }

    function remove() {
      removeStandIn();
      unfollow();
      motion?.stop();
      cover = null;
    }

    return { settle, remove, coverFirst };
  }

  return { STYLE, layOut };
};
