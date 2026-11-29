import { el } from './dom.js';

// One shared description popover in the floating layer.
//  * mouse: hovering a [data-tip] inside a scrolling panel (inspector, tech,
//    side panels, dialogs) shows it here, so it is never clipped;
//  * touch: tapping an informational [data-tip] (chips, slots, cards) toggles
//    it; long-pressing a button shows its tip without triggering the button.
const SCROLLERS = '.ws-insp, .ws-tech, .ws-side, .ws-modal, .ws-chron__list';
const INTERACTIVE = 'button, [role=button], input, select, label, a';

export class Popover {
  constructor(ui) {
    this.ui = ui;
    this.el = el('div', { class: 'ws-pop', role: 'tooltip' });
    // mounted on the UI root above the dialogs (the floating layer is its own
    // stacking context at z 40, so tips inside World Laws, tech and settings were hidden)
    (ui.root || ui.layer).append(this.el);
    this.target = null;
    const root = ui.root;
    root.addEventListener('pointerover', (e) => {
      if (e.pointerType === 'touch') return;
      const t = e.target.closest?.('[data-tip]');
      if (!t || !t.closest(SCROLLERS)) return;
      clearTimeout(this._hov);
      this._hov = setTimeout(() => this.show(t), 220);
    });
    root.addEventListener('pointerout', (e) => {
      if (e.pointerType === 'touch') return;
      const t = e.target.closest?.('[data-tip]');
      if (t && t.contains(e.relatedTarget)) return;
      clearTimeout(this._hov);
      if (t === this.target) this.hide();
    });
    // Long-press on a control explains it. Robust under load: the hold is
    // measured from the events' own timestamps (a late timer still counts),
    // a drag of more than 10 px cancels it, and the click that follows is
    // swallowed only briefly.
    const LONG = 450,
      SLOP = 10;
    root.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return;
      const t = e.target.closest?.('[data-tip]');
      clearTimeout(this._lp);
      this._swallow = false;
      this._lpShown = false;
      this._press = null;
      if (!t || !t.dataset.tip) return this.hide();
      // (round 41) a tap on a tech card opens the card itself in place, with
      // its full text; a floating tip over it would only repeat that text
      if (t.classList.contains('ws-techcard')) return this.hide();
      if (t.closest(INTERACTIVE)) {
        this._press = { t: e.timeStamp, x: e.clientX, y: e.clientY, el: t, id: e.pointerId };
        this._lp = setTimeout(() => {
          if (!this._press || this._press.el !== t) return;
          this._lpShown = true;
          this._swallow = true;
          this.show(t, 2600);
        }, LONG);
      } else this._tap = t;
    });
    root.addEventListener('pointermove', (e) => {
      const pr = this._press;
      if (!pr || e.pointerId !== pr.id) return;
      if (Math.hypot(e.clientX - pr.x, e.clientY - pr.y) > SLOP) {
        clearTimeout(this._lp);
        this._press = null;
        this._tap = null;
      }
    });
    // the browser's own long-press gesture can cancel the pointer (and send
    // contextmenu) before a late timer runs: that also counts as the hold
    const held = (pr, e) => pr && !this._lpShown && pr.el.isConnected && e.timeStamp - pr.t >= LONG - 60;
    const longPress = (pr) => {
      clearTimeout(this._lp);
      this._lpShown = true;
      this._swallow = true;
      clearTimeout(this._swT);
      this._swT = setTimeout(() => (this._swallow = false), 1200);
      this.show(pr.el, 2600);
    };
    const cancel = (e) => {
      const pr = this._press;
      clearTimeout(this._lp);
      if (e && held(pr, e)) longPress(pr);
      this._press = null;
    };
    root.addEventListener('pointerup', (e) => {
      const pr = this._press;
      clearTimeout(this._lp);
      this._press = null;
      if (e.pointerType === 'touch' && pr && !this._lpShown && pr.el.isConnected && e.timeStamp - pr.t >= LONG && Math.hypot(e.clientX - pr.x, e.clientY - pr.y) <= SLOP) {
        // the timer was late (a busy frame): the hold still counts
        this._swallow = true;
        this.show(pr.el, 2600);
      }
      this._lpShown = false;
      if (this._swallow) {
        clearTimeout(this._swT);
        this._swT = setTimeout(() => (this._swallow = false), 700);
      }
      if (e.pointerType !== 'touch' || !this._tap) return;
      let t = this._tap;
      this._tap = null;
      // the panel may have re-rendered under the finger: find the element again
      if (!t.isConnected) t = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('[data-tip]');
      if (!t) return;
      if (this.target === t && this.el.classList.contains('is-shown')) this.hide();
      else this.show(t, 3200);
    });
    // no system callout or context menu on a long-pressed control
    root.addEventListener('contextmenu', (e) => {
      const t = e.target.closest?.('[data-tip]');
      if (!t || !t.closest(INTERACTIVE)) return;
      e.preventDefault();
      const pr = this._press;
      if (pr && pr.el === t && !this._lpShown) longPress(pr);
    });
    root.addEventListener('pointercancel', cancel);
    root.addEventListener(
      'click',
      (e) => {
        if (!this._swallow) return;
        this._swallow = false;
        e.preventDefault();
        e.stopPropagation();
      },
      true,
    );
    // only a scroll that moves the target hides it (not unrelated panels)
    addEventListener(
      'scroll',
      (e) => {
        const t = this.target;
        if (t && (e.target === document || e.target === window || e.target?.contains?.(t))) this.hide();
      },
      true,
    );
  }

  show(t, ms = 0) {
    const text = t?.dataset?.tip;
    if (!text || !t.isConnected) return;
    const rr = t.getBoundingClientRect();
    if (!rr.width && !rr.height) return; // never pin to a detached or hidden element
    this.target = t;
    // on touch, a control's label without its keyboard key ("Realms", not "Realms · K")
    this.el.textContent = this.ui.root?.classList.contains('is-touch') ? text.replace(/ · (?:[A-Z0-9]|Space|Esc|`|1–5)$/, '') : text;
    this.el.classList.add('is-shown');
    const r = t.getBoundingClientRect();
    const vw = innerWidth;
    const w = Math.min(280, vw - 16);
    this.el.style.maxWidth = w + 'px';
    const pw = this.el.offsetWidth,
      ph = this.el.offsetHeight;
    let x = r.left + r.width / 2 - pw / 2;
    x = Math.max(8, Math.min(vw - pw - 8, x));
    let y = r.top - ph - 8;
    // inside a dialog with a sticky header (the tech panel), a tip never opens
    // up over that header: it opens below the card, or beside it if there is
    // no room below
    let ceil = 8;
    const sticky = t.closest('.ws-modal__body')?.querySelector('.ws-tech__top');
    if (sticky && !sticky.contains(t)) ceil = Math.max(ceil, sticky.getBoundingClientRect().bottom + 4);
    // (round 25) a tech card's tip stays in the card's own column: just below
    // the card, as wide as it (or just above when there is no room below), so it
    // never covers the next column's cards; beside the card only as a last resort
    const side = sticky && t.closest('.ws-tech__grid');
    const roomR = r.right + 8 + pw <= vw - 8,
      roomL = r.left - pw - 8 >= 8;
    // (round 33) of the places round a tech card (below, above, beside), the
    // one that hides the least of the other cards, and never the art being
    // studied: beside a left-column card the tip covered Skyscrapers next door
    const spot = side ? this.techSpot(t, r, w, ceil) : null;
    if (spot) {
      this.el.style.maxWidth = spot.maxW + 'px';
      x = spot.x;
      y = spot.y;
    } else if (side && t.classList.contains('ws-techcard')) {
      // (round 41) no room above or below: still in the card's own column,
      // as low as the dialog allows
      this.el.style.maxWidth = Math.max(200, Math.round(r.width) - 28) + 'px';
      const floor = Math.min(innerHeight, t.closest('.ws-modal__body')?.getBoundingClientRect().bottom ?? innerHeight) - 6;
      x = Math.max(8, Math.min(vw - this.el.offsetWidth - 8, r.left + 14));
      y = Math.max(ceil, Math.min(floor - this.el.offsetHeight, r.bottom + 9));
    } else if (side && (roomR || roomL)) {
      // (round 29) beside the card first: below it, the tip lay over the next
      // card in the column (Computing, the art being studied)
      this.el.style.maxWidth = Math.min(w, 260) + 'px';
      const pw3 = this.el.offsetWidth,
        ph3 = this.el.offsetHeight;
      const fitsR = r.right + 8 + pw3 <= vw - 8;
      x = fitsR ? r.right + 8 : Math.max(8, r.left - pw3 - 8);
      y = Math.max(ceil, Math.min(innerHeight - ph3 - 8, r.top));
    } else if (side) {
      this.el.style.maxWidth = Math.max(200, Math.round(r.width)) + 'px';
      const pw2 = this.el.offsetWidth,
        ph2 = this.el.offsetHeight;
      const floor = Math.min(innerHeight, t.closest('.ws-modal__body')?.getBoundingClientRect().bottom ?? innerHeight) - 6;
      x = Math.max(8, Math.min(vw - pw2 - 8, r.left));
      if (r.bottom + 6 + ph2 <= floor) y = r.bottom + 6;
      else if (r.top - 6 - ph2 >= ceil) y = r.top - 6 - ph2;
      else if (roomR || roomL) {
        this.el.style.maxWidth = w + 'px';
        x = roomR ? r.right + 8 : r.left - this.el.offsetWidth - 8;
        y = Math.max(ceil, Math.min(innerHeight - this.el.offsetHeight - 8, r.top));
      } else y = Math.max(ceil, Math.min(innerHeight - ph2 - 8, r.bottom + 6));
    } else if (y < ceil) {
      y = r.bottom + 8;
      if (y + ph > innerHeight - 8 && sticky) {
        y = Math.max(ceil, Math.min(innerHeight - ph - 8, r.top));
        x = r.right + 8 + pw <= vw - 8 ? r.right + 8 : Math.max(8, r.left - pw - 8);
      }
    }
    this.el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    // (round 35) a tech card's tip has its own lighter, gold-edged look and a
    // caret pointing at the card it explains: drawn like a card, a tip above
    // Combustion Engine read as the Electricity card's text having changed
    this.el.classList.toggle('is-tech', !!side);
    delete this.el.dataset.caret;
    if (side) {
      const tw = this.el.offsetWidth,
        th = this.el.offsetHeight;
      const ccx = (r.left + r.right) / 2,
        ccy = (r.top + r.bottom) / 2;
      let caret = null;
      if (y >= r.bottom - 1) caret = 'up';
      else if (y + th <= r.top + 1) caret = 'down';
      else if (x >= r.right - 1) caret = 'left';
      else if (x + tw <= r.left + 1) caret = 'right';
      if (caret) {
        this.el.dataset.caret = caret;
        this.el.style.setProperty('--cx', `${Math.round(Math.max(14, Math.min(tw - 14, ccx - x)))}px`);
        this.el.style.setProperty('--cy', `${Math.round(Math.max(12, Math.min(th - 12, ccy - y)))}px`);
      }
    }
    clearTimeout(this._hide);
    if (ms) this._hide = setTimeout(() => this.hide(), ms);
    // watchdog: a tip never outlives its target (dialog closed, panel re-rendered, hidden)
    clearInterval(this._watch);
    this._watch = setInterval(() => {
      const tg = this.target;
      if (!tg) return this.hide();
      const b = tg.isConnected ? tg.getBoundingClientRect() : null;
      if (!b || (!b.width && !b.height) || tg.closest('[hidden], [inert]')) this.hide();
    }, 250);
  }
  // (round 33) The spot round a tech card where its tip hides least: each
  // place (below, beside, above) is scored by the area of the other cards it
  // would cover, the art being studied counting twelve times and the arts
  // ready to study twice; places off the screen or over the panel's header
  // are out. Returns { x, y, maxW } or null.
  techSpot(t, r, w, ceil) {
    const vw = innerWidth;
    const floor = Math.min(innerHeight, t.closest('.ws-modal__body')?.getBoundingClientRect().bottom ?? innerHeight) - 6;
    const cards = [];
    // (round 39) the cards of its own column count three times: the tip
    // over Combustion Engine hid Electricity above it, the next card read
    // down the column; beside the column it hides less that is being read
    const col = t.closest('.ws-tech__col');
    for (const c of t.closest('.ws-tech__grid')?.querySelectorAll('.ws-techcard') || []) {
      if (c === t) continue;
      const b = c.getBoundingClientRect();
      if (!b.width || b.bottom <= ceil || b.top >= floor) continue;
      cards.push({ b, wgt: (c.classList.contains('is-now') ? 12 : c.classList.contains('is-ready') ? 2 : 1) * (col && c.closest('.ws-tech__col') === col ? 3 : 1) });
    }
    const size = (maxW) => {
      this.el.style.maxWidth = maxW + 'px';
      return [this.el.offsetWidth, this.el.offsetHeight];
    };
    const sideW = Math.min(w, 260),
      [sw, sh] = size(sideW);
    // (round 35) a little narrower than the card and set in from its edges,
    // with room for the caret that points at it
    const colW = Math.max(200, Math.round(r.width) - 28),
      [cw, ch] = size(colW);
    const cx = Math.max(8, Math.min(vw - cw - 8, r.left + 14)),
      sy = Math.max(ceil, Math.min(floor - sh, r.top));
    // (round 41) a card's tip stays in its own column, just under the card
    // (above it only when there is no room below): beside the column it hid
    // the next column's titles (Combustion Engine's over Rocketry, Rocketry's
    // over Maglev, Radio's over Container Shipping)
    const own = t.classList.contains('ws-techcard');
    const spots = [
      { x: cx, y: r.bottom + 9, w: cw, h: ch, maxW: colW, pref: 0 },
      own ? null : { x: r.right + 10, y: sy, w: sw, h: sh, maxW: sideW, pref: 1 },
      { x: cx, y: r.top - 9 - ch, w: cw, h: ch, maxW: colW, pref: own ? 1 : 2 },
      own ? null : { x: r.left - sw - 10, y: sy, w: sw, h: sh, maxW: sideW, pref: 3 },
    ].filter(Boolean);
    let best = null;
    for (const s of spots) {
      if (s.x < 8 || s.x + s.w > vw - 8 || s.y < ceil || s.y + s.h > floor) continue;
      let cover = 0;
      for (const { b, wgt } of cards) {
        const ix = Math.min(s.x + s.w, b.right) - Math.max(s.x, b.left),
          iy = Math.min(s.y + s.h, b.bottom) - Math.max(s.y, b.top);
        if (ix > 0 && iy > 0) cover += ix * iy * wgt;
      }
      s.score = cover + s.pref * 400;
      if (!best || s.score < best.score) best = s;
    }
    this.el.style.maxWidth = w + 'px';
    return best;
  }
  hide() {
    clearTimeout(this._hide);
    clearTimeout(this._hov);
    clearInterval(this._watch);
    this.el.classList.remove('is-shown');
    this.target = null;
  }
}
