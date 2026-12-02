import { capture, open } from './snapshot.js';
import { FORMAT, readSummary, SaveError } from './format.js';
import { SLOTS, listSlots, getMeta, putSlot, getSlotBytes, deleteSlot, latestSlot, patchMeta } from './storage.js';

// Saving and loading (round 45): game.saves.
//
//   save(slot)          snapshot the world into a slot ('auto', '1', '2', '3')
//   load(slot)          reload the page into that save (the world is grown from
//                       its seed again, then the saved state is poured in)
//   quickSave()         Ctrl/Cmd+S: the last slot used, or the autosave slot
//   exportSlot(slot)    download it as a .wsave file
//   importFile(file, slot)  a .wsave file into a slot (checked first)
//   slots() / latest() / remove(slot)
//
// Autosave: every 5 minutes of play (the world running, the page in view, no
// title screen) and when the page is hidden. While a save is written the
// simulation holds still (game.saveHold); drawing, the camera and the
// interface keep going, and each slice of the work gets its own frame.

export const AUTOSAVE_MS = 5 * 60 * 1000;
const LOAD_KEY = 'worldseed.load';
const LAST_KEY = 'worldseed.lastSlot';
const ERR_KEY = 'worldseed.loadError';
const BUSY_MS = 300;
const SLICE_MS = 12; // main-thread work between two frames while saving
const THUMB_W = 160,
  THUMB_H = 90;

export const slotName = (id) => (id === 'auto' ? 'Autosave' : `Slot ${id}`);

// A frame, or a short timer when frames are not coming (a hidden tab).
const nextFrame = () =>
  new Promise((r) => {
    let done = false;
    const f = () => {
      if (done) return;
      done = true;
      r();
    };
    if (document.visibilityState !== 'hidden') requestAnimationFrame(f);
    setTimeout(f, 40);
  });

const ss = {
  get(k) {
    try {
      return sessionStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      if (v == null) sessionStorage.removeItem(k);
      else sessionStorage.setItem(k, v);
    } catch {
      /* private window: the value lasts for this page */
    }
  },
};

// The save the page was asked to open (main.js), taken once.
export function takePendingLoad() {
  const id = ss.get(LOAD_KEY);
  if (id) ss.set(LOAD_KEY, null);
  return id && SLOTS.includes(id) ? id : null;
}
export async function readPendingSnapshot(id) {
  const bytes = await getSlotBytes(id);
  if (!bytes) throw new SaveError(`${slotName(id)} is empty.`);
  return open(bytes);
}
export function noteLoadError(msg) {
  ss.set(ERR_KEY, msg);
}

export class SaveManager {
  constructor(game) {
    this.game = game;
    this.busy = false;
    this.lastSlot = ss.get(LAST_KEY) || null;
    this.lastStats = null;
    this.playMs = 0;
    this._savedT = game.time.total; // game time of the last save (or the load)
    this._thumb = null; // the last picture taken
    this._thumbWait = [];
    this.log = [];
    let last = performance.now();
    // the autosave clock counts real play only
    this._timer = setInterval(() => {
      const now = performance.now();
      const dt = Math.min(5000, now - last);
      last = now;
      if (!this.canAutosave() || game.paused || document.visibilityState === 'hidden') return;
      this.playMs += dt;
      if (this.playMs >= AUTOSAVE_MS) this.autosave('timer');
    }, 1000);
    this._onHide = () => {
      if (document.visibilityState === 'hidden') this.autosave('hidden');
    };
    addEventListener('visibilitychange', this._onHide);
    addEventListener('pagehide', () => {
      this.leaving = true;
      clearInterval(this._timer);
    });
    // a load that failed on the way in says so once the world is up (and
    // the boot splash, index.html, has faded away)
    const err = ss.get(ERR_KEY);
    if (err) {
      ss.set(ERR_KEY, null);
      const t0 = Date.now();
      const show = () => (document.getElementById('boot') && Date.now() - t0 < 30000 ? setTimeout(show, 250) : this.toast(err, 9000, true));
      setTimeout(show, 800);
    }
  }

  toast(text, ms = 2200, note = false) {
    const ui = this.game.ui;
    if (!ui?.enabled) return;
    const t = ui.toastEl;
    t?.classList.toggle('is-note', !!note);
    ui.toast(text, ms);
  }

  canAutosave() {
    const g = this.game;
    return !this.busy && !g._reloading && !g.disposed && !this.leaving && !g.ui?.title?.active;
  }

  autosave(why = 'timer') {
    const g = this.game;
    if (!this.canAutosave()) return Promise.resolve(false);
    // nothing has happened since the last save (a paused world left alone)
    if (Math.abs(g.time.total - this._savedT) < 1e-6) {
      this.playMs = 0;
      return Promise.resolve(false);
    }
    return this.save('auto', { auto: why });
  }

  quickSave() {
    return this.save(this.lastSlot || 'auto', { quick: true });
  }

  // A small picture of the view, taken right after a frame is drawn (the
  // canvas keeps no picture between frames). -> a data URL, or null when no
  // frame is drawn within `timeout` ms (a hidden page, a slow software GPU).
  grabThumb(timeout = 4000) {
    const g = this.game;
    const canvas = g.pipeline?.renderer?.domElement;
    if (!canvas || document.visibilityState === 'hidden' || window.__hold) return Promise.resolve(null);
    return new Promise((resolve) => {
      const w = { resolve, t: 0 };
      w.t = setTimeout(() => {
        this._thumbWait = this._thumbWait.filter((x) => x !== w);
        resolve(null);
      }, timeout);
      this._thumbWait.push(w);
      // one picture for everyone waiting, after the next drawn frame
      g._afterRender = () => {
        const all = this._thumbWait.splice(0);
        if (!all.length) return; // (every one gave up waiting)
        let v = null;
        try {
          const c = document.createElement('canvas');
          c.width = THUMB_W;
          c.height = THUMB_H;
          const x = c.getContext('2d');
          // the middle of the view at 16:9
          const W = canvas.width,
            H = canvas.height;
          let sw = W,
            sh = (W * 9) / 16;
          if (sh > H) {
            sh = H;
            sw = (H * 16) / 9;
          }
          x.drawImage(canvas, (W - sw) / 2, (H - sh) / 2, sw, sh, 0, 0, THUMB_W, THUMB_H);
          v = c.toDataURL('image/jpeg', 0.72);
          this._thumb = v;
        } catch {
          v = null;
        }
        for (const x of all) clearTimeout(x.t), x.resolve(v);
      };
    });
  }

  // -> summary on success, null when busy; throws on failure (quiet: no toast)
  async save(slot, { auto = null, quick = false, quiet = false } = {}) {
    const g = this.game;
    if (!SLOTS.includes(slot)) throw new Error('no such slot ' + slot);
    if (this.busy) return null;
    this.busy = true;
    const t0 = performance.now();
    let busyT = 0;
    const visible = !auto || auto === 'timer';
    if (visible && !quiet) busyT = setTimeout(() => this.toast(auto ? 'Autosaving…' : 'Saving…', 60000), BUSY_MS);
    g.events.emit('save:busy', { on: true, slot });
    try {
      // (a hidden page draws nothing: the last picture taken stands in)
      const fresh = auto === 'hidden' ? null : await this.grabThumb();
      const thumb = fresh || this._thumb;
      // the world holds still while it is written down
      g.saveHold = true;
      // slices of SLICE_MS with a frame between (a hidden page draws
      // nothing: there it runs straight through)
      const r = await capture(g, {
        thumb,
        slice: SLICE_MS,
        wait: auto === 'hidden' ? null : nextFrame,
        onEncoded: () => (g.saveHold = false),
      });
      g.saveHold = false;
      await putSlot(slot, r.summary, r.blob);
      // no frame was drawn in time for the picture (a slow software-drawn
      // view): the card gets the next one drawn
      if (!fresh && auto !== 'hidden') this.lateThumb(slot, r.summary.savedAt);
      this._savedT = g.time.total;
      if (slot === 'auto') this.playMs = 0;
      if (!auto) {
        this.lastSlot = slot;
        ss.set(LAST_KEY, slot);
      }
      this.lastStats = { slot, auto, ms: Math.round(performance.now() - t0), ...r.stats };
      this.log.push(this.lastStats);
      if (this.log.length > 20) this.log.shift();
      clearTimeout(busyT);
      if (!quiet && visible) this.toast(auto ? `Autosaved (Year ${r.summary.year})` : `Saved (Year ${r.summary.year})${quick && slot !== 'auto' ? ` · ${slotName(slot)}` : ''}`, 2000);
      g.events.emit('save:done', { slot, summary: r.summary });
      return r.summary;
    } catch (err) {
      clearTimeout(busyT);
      console.error('[save]', err);
      if (!quiet && visible) this.toast(`Could not save: ${err?.message || err}`, 5000, true);
      throw err;
    } finally {
      g.saveHold = false;
      this.busy = false;
      g.events.emit('save:busy', { on: false, slot });
    }
  }

  lateThumb(slot, savedAt) {
    this.grabThumb(30000)
      .then((t) => t && patchMeta(slot, savedAt, { thumb: t }))
      .then((ok) => ok && this.game.events.emit('save:thumb', { slot }))
      .catch(() => {});
  }

  slots() {
    return listSlots();
  }
  latest() {
    return latestSlot().catch(() => null);
  }
  remove(slot) {
    if (this.lastSlot === slot) {
      this.lastSlot = null;
      ss.set(LAST_KEY, null);
    }
    return deleteSlot(slot);
  }

  // Can this build open the save? -> null, or a plain message
  problem(meta) {
    if (!meta) return 'This slot is empty.';
    if (meta.format !== FORMAT) return `This save was made by a ${meta.format > FORMAT ? 'newer' : 'older'} version of Worldseed and cannot be opened by this one.`;
    if (!(meta.w > 0 && meta.h > 0) || meta.seed == null) return 'This save is damaged.';
    return null;
  }

  // Reload into a save: the address takes its world, the next page reads the slot.
  async load(slot) {
    const g = this.game;
    if (this.busy) throw new SaveError('A save is being written. Try again in a moment.');
    const meta = await getMeta(slot);
    const why = this.problem(meta);
    if (why) throw new SaveError(why);
    const q = new URLSearchParams(location.search);
    q.set('seed', meta.seed);
    q.set('preset', meta.preset);
    if (meta.region) {
      q.set('region', meta.region);
      q.delete('size');
    } else {
      q.set('size', meta.size);
      q.delete('region');
    }
    if (meta.preset === 'earth' && !meta.region && meta.wrap === false) q.set('wrap', '0');
    else q.delete('wrap');
    q.delete('civs');
    for (const k of ['cam', 'hour', 'ff', 'weather', 'speed']) q.delete(k);
    q.set('title', '0');
    ss.set(LOAD_KEY, slot);
    if (slot !== 'auto') ss.set(LAST_KEY, slot);
    this.leaving = true;
    g._reloading = true;
    const text = `Opening ${meta.name || 'your world'} · Year ${meta.year}`;
    ss.set('worldseed.boot', JSON.stringify({ label: text, t: Date.now() })); // (the boot splash names it)
    const ui = g.ui;
    if (ui?.enabled) {
      ui.modals?.close?.();
      const label = ui.veil?.querySelector('.ws-veil__label');
      if (label) label.textContent = text;
      ui.veil?.classList.add('is-shown');
    }
    setTimeout(() => {
      if (location.search === '?' + q.toString()) location.reload();
      else location.search = q.toString();
    }, 280);
    return meta;
  }

  async exportSlot(slot) {
    const meta = await getMeta(slot);
    const bytes = meta && (await getSlotBytes(slot));
    if (!bytes) throw new SaveError(`${slotName(slot)} is empty.`);
    const name = `worldseed-${String(meta.name || 'world').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-seed${meta.seed}-year${meta.year}.wsave`;
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    return name;
  }

  // A .wsave file (File, Blob or bytes) into a slot. Checked through and
  // through before it replaces anything. -> summary; throws SaveError.
  async importFile(file, slot) {
    if (!SLOTS.includes(slot)) throw new SaveError('There is no such slot.');
    let bytes;
    try {
      bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
    } catch {
      throw new SaveError('The file could not be read.');
    }
    if (bytes.length > 512 * 1024 * 1024) throw new SaveError('The file is too large to be a Worldseed save.');
    const head = readSummary(bytes); // (not a save at all: says so)
    const why = this.problem({ ...head.summary, format: head.format });
    if (why) throw new SaveError(why.replace('This slot is empty.', 'The file holds no world.'), 'version');
    await open(bytes); // the whole file reads cleanly
    const summary = { ...head.summary, imported: Date.now() };
    await putSlot(slot, summary, bytes);
    return summary;
  }
}
