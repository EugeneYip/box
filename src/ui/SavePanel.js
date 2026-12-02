import { el, esc, safe } from './dom.js';
import { uiIcon } from './icons.js';
import { SLOTS } from '../core/save/storage.js';
import { slotName } from '../core/save/SaveManager.js';

// Save & Load (round 45): the autosave slot and three slots of the player's
// own, each with a picture of the view, the world, its year and realms, and
// when it was saved. Opened from Settings, New World, the title screen and the
// short-screen menu (game.ui.modals.open('saves')); Ctrl/Cmd+S saves quickly.

const fmtWhen = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  const day = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return `${day}, ${time}`;
};
const fmtSize = (b) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} kB`);
const btn = (icon, text, onclick, cls = '') => el('button', { class: `ws-btn ws-btn--sm ${cls}`.trim(), type: 'button', onclick }, el('span', { html: uiIcon(icon) }), el('span', { text }));

export function savePanel(ui) {
  const g = ui.game;
  const S = g.saves;
  const inGame = !ui.title?.active;
  const status = el('p', { class: 'ws-saves__status', role: 'status', 'aria-live': 'polite' });
  const list = el('ul', { class: 'ws-saves__list', 'aria-label': 'Save slots' });
  const file = el('input', { type: 'file', accept: '.wsave,application/octet-stream', class: 'ws-saves__file', tabindex: '-1', 'aria-hidden': 'true' });
  let metas = {};
  let busySlot = null;
  let importTo = null;

  const say = (text, kind = '') => {
    status.textContent = text || '';
    status.className = 'ws-saves__status' + (kind ? ' is-' + kind : '');
    // (the list may be scrolled down to the slot that was used)
    if (text && kind && status.isConnected) status.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  // an inline question in a slot's card: [yes] [Cancel]
  const ask = (card, text, yes, fn) => {
    const box = card.querySelector('.ws-slot__ask');
    box.replaceChildren(
      el('span', { class: 'ws-slot__q', text }),
      el('span', { class: 'ws-slot__qbtns' }, el('button', { class: 'ws-btn ws-btn--sm ws-btn--warn', type: 'button', text: yes, onclick: () => (close(), fn()) }), el('button', { class: 'ws-btn ws-btn--sm ws-btn--ghost', type: 'button', text: 'Cancel', onclick: () => close(true) })),
    );
    const close = (refocus) => {
      box.hidden = true;
      card.classList.remove('is-asking');
      if (refocus) card.querySelector('.ws-slot__acts button')?.focus();
    };
    box.hidden = false;
    card.classList.add('is-asking');
    box.querySelector('button')?.focus();
  };

  const doSave = async (id) => {
    busySlot = id;
    draw();
    say(`Saving to ${slotName(id)}…`);
    try {
      const s = await S.save(id, { quiet: true });
      if (s) say(`Saved to ${slotName(id)} · Year ${s.year}`, 'good');
      else say('A save is already being written.', 'bad');
    } catch (err) {
      say(`Could not save: ${err?.message || err}`, 'bad');
    }
    busySlot = null;
    refresh();
  };
  const doLoad = async (id) => {
    say(`Opening ${slotName(id)}…`);
    try {
      await S.load(id);
    } catch (err) {
      say(err?.message || String(err), 'bad');
    }
  };
  const doExport = async (id) => {
    try {
      const name = await S.exportSlot(id);
      say(`Exported ${name}`, 'good');
    } catch (err) {
      say(err?.message || String(err), 'bad');
    }
  };
  const doDelete = async (id) => {
    try {
      await S.remove(id);
      say(`${slotName(id)} is empty now.`);
    } catch (err) {
      say(err?.message || String(err), 'bad');
    }
    refresh();
  };
  const doImport = async (id, f) => {
    say(`Reading ${f.name}…`);
    busySlot = id;
    draw();
    try {
      const s = await S.importFile(f, id);
      say(`Imported ${s.name || 'a world'} (Year ${s.year}) into ${slotName(id)}`, 'good');
    } catch (err) {
      say(`${f.name}: ${err?.message || err}`, 'bad');
    }
    busySlot = null;
    refresh();
  };
  file.addEventListener('change', () => {
    const f = file.files?.[0];
    const id = importTo;
    file.value = '';
    if (!f || !id) return;
    const card = list.querySelector(`[data-slot="${id}"]`);
    if (metas[id] && card) ask(card, `Replace ${slotName(id)} with ${f.name}?`, 'Replace', () => doImport(id, f));
    else doImport(id, f);
  });

  const card = (id) => {
    const m = metas[id];
    const problem = m ? S.problem(m) : null;
    const c = el('li', { class: 'ws-slot' + (m ? '' : ' is-empty') + (id === 'auto' ? ' is-auto' : '') + (busySlot === id ? ' is-busy' : ''), 'data-slot': id });
    const thumb = m?.thumb ? el('img', { class: 'ws-slot__img', src: m.thumb, alt: '', width: 160, height: 90, draggable: 'false' }) : el('span', { class: 'ws-slot__none', html: uiIcon(id === 'auto' ? 'hourglass' : 'save-world') });
    const acts = el('div', { class: 'ws-slot__acts' });
    const busy = !!busySlot;
    const add = (b) => {
      if (busy) b.disabled = true;
      acts.append(b);
      return b;
    };
    if (id !== 'auto' && inGame) add(btn('save-world', m ? 'Save' : 'Save here', () => (m ? ask(c, `Replace the save in ${slotName(id)} (Year ${m.year}, ${m.name})?`, 'Replace', () => doSave(id)) : doSave(id)), m ? '' : 'ws-btn--gold'));
    if (m) {
      const lb = add(btn('load-world', inGame ? 'Load' : 'Continue', () => (inGame ? ask(c, 'Open this save? The world you are playing now will be replaced.', 'Open', () => doLoad(id)) : doLoad(id)), inGame ? '' : 'ws-btn--gold'));
      if (problem) lb.disabled = true;
      add(btn('download', 'Export', () => doExport(id)));
    }
    if (id !== 'auto')
      add(
        btn('upload', 'Import', () => {
          importTo = id;
          file.click();
        }),
      );
    if (m) add(btn('trash', 'Delete', () => ask(c, `Delete the save in ${slotName(id)}? This cannot be undone.`, 'Delete', () => doDelete(id)), 'ws-btn--ghost'));
    const head = el('div', { class: 'ws-slot__head' }, el('span', { class: 'ws-slot__name', text: slotName(id) }), m ? el('span', { class: 'ws-slot__when', text: fmtWhen(m.savedAt) }) : null);
    const info = el(
      'div',
      { class: 'ws-slot__info' },
      head,
      m
        ? [
            el('div', { class: 'ws-slot__world', text: m.name || 'A world' }),
            el('div', { class: 'ws-slot__meta', html: [`Seed ${esc(m.seed)}`, `Year ${esc(m.year)}`, m.era ? `${esc(m.era)} era` : null, `${esc(m.realms)} realm${m.realms === 1 ? '' : 's'}`].filter(Boolean).join(' · ') + (m.bytes ? ` <span class="ws-slot__size">· ${esc(fmtSize(m.bytes))}</span>` : '') }),
            problem ? el('div', { class: 'ws-slot__warn', text: problem }) : null,
          ]
        : el('div', { class: 'ws-slot__world ws-slot__world--empty', text: id === 'auto' ? 'No autosave yet: one is made every 5 minutes of play' : 'Empty' }),
      busySlot === id ? el('div', { class: 'ws-slot__busy' }, el('span', { class: 'ws-veil__spin' }), el('span', { text: 'Working…' })) : acts,
      el('div', { class: 'ws-slot__ask', hidden: true, role: 'group', 'aria-label': 'Confirm' }),
    );
    c.append(el('div', { class: 'ws-slot__thumb' }, thumb), info);
    return c;
  };

  const draw = () => {
    const had = document.activeElement && list.contains(document.activeElement) ? document.activeElement.closest('[data-slot]')?.dataset.slot : null;
    list.replaceChildren(...SLOTS.map(card));
    if (had) list.querySelector(`[data-slot="${had}"] .ws-slot__acts button:not([disabled])`)?.focus();
  };
  const refresh = async () => {
    try {
      metas = await S.slots();
    } catch (err) {
      metas = {};
      say(`Saves are not available in this browser window: ${err?.message || err}`, 'bad');
    }
    draw();
  };

  draw();
  refresh().then(() => {
    // keyboard focus starts on the first thing to do
    const first = list.querySelector('.ws-slot__acts button:not([disabled])');
    if (first && body.isConnected && !body.contains(document.activeElement)) first.focus({ preventScroll: true });
  });
  const offs = ['save:done', 'save:thumb'].map((n) => g.events.on(n, () => body.isConnected && !busySlot && refresh()));
  const off = () => offs.forEach((f) => f?.());

  const body = el(
    'div',
    { class: 'ws-saves' },
    el('p', { class: 'ws-saves__lede', html: `Worlds are kept in this browser. An autosave is made every 5 minutes of play${inGame ? ` · <kbd class="ws-key">Ctrl</kbd>+<kbd class="ws-key">S</kbd> saves at once` : ''}.` }),
    status,
    list,
    file,
  );

  // keyboard: Tab stays inside the dialog (Escape closes it: UI.onKeyCapture).
  // Set up as soon as the dialog is on the page (a microtask: animation
  // frames can be seconds apart on a software-drawn view), on the window, so
  // a Tab from outside the dialog comes back into it too.
  queueMicrotask(() => {
    const dlg = body.closest('.ws-modal');
    if (!dlg) return off();
    dlg.classList.add('ws-modal--saves');
    const trap = (e) => {
      if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey) return;
      if (!dlg.isConnected) return stop();
      const f = [...dlg.querySelectorAll('button, [href], input:not([type="file"]), select, textarea, [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled && x.offsetParent !== null);
      if (!f.length) return;
      const a = f[0],
        z = f[f.length - 1];
      const at = document.activeElement;
      const inside = dlg.contains(at);
      if (e.shiftKey && (at === a || !inside)) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && (at === z || !inside)) {
        e.preventDefault();
        a.focus();
      }
    };
    addEventListener('keydown', trap, true);
    // stop listening once the dialog is gone
    const mo = new MutationObserver(() => !dlg.isConnected && stop());
    const stop = () => {
      removeEventListener('keydown', trap, true);
      mo.disconnect();
      off();
    };
    if (dlg.parentNode) mo.observe(dlg.parentNode, { childList: true });
  });

  return { title: 'Save & Load', icon: 'save-world', body, wide: true };
}

// The quick-save key, Ctrl/Cmd+S (the browser's own save dialog never opens).
export function installSaveKeys(game) {
  addEventListener(
    'keydown',
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.code !== 'KeyS') return;
      e.preventDefault();
      e.stopPropagation(); // (not a camera key)
      if (e.repeat) return;
      const ui = game.ui;
      if (ui?.title?.active) return safe(() => ui.toast('Begin a world to save it', 1600), null, 'save key');
      game.saves?.quickSave().catch(() => {});
    },
    true,
  );
}
