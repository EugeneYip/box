import '@fontsource/cinzel/600.css';
import '@fontsource/cinzel/800.css';
import '@fontsource-variable/inter';
import './ui/style.css';
import { readParams } from './core/params.js';
import { Game } from './core/Game.js';
import { takePendingLoad, readPendingSnapshot, noteLoadError } from './core/save/SaveManager.js';

const container = document.getElementById('viewport');

function start(params) {
  const game = new Game(container, params);
  window.game = game;
  game.start();
  // Signal to tooling that the first frames are about to render.
  requestAnimationFrame(() => requestAnimationFrame(() => (window.__ready = true)));
}

// (round 45) Opening a save: the page was reloaded with a slot to open
// (SaveManager.load). The world is grown from the save's seed, then the saved
// state is poured in (Game constructor). A save that cannot be opened leaves
// the plain world of that seed and a note saying why.
async function boot() {
  const params = readParams();
  const slot = takePendingLoad();
  if (slot) {
    try {
      const t0 = performance.now();
      const snap = await readPendingSnapshot(slot);
      snap.timing = { readMs: Math.round(performance.now() - t0) }; // (read, uncompress, parse)
      const s = snap.summary;
      Object.assign(params, {
        seed: s.seed,
        preset: s.preset,
        region: s.region || null,
        size: s.size,
        wrap: s.preset === 'earth' && !s.region ? s.wrap !== false : null,
        civs: 0,
        title: false,
        cam: null,
        ff: 0,
        snapshot: snap,
      });
    } catch (err) {
      console.error('[save] load', err);
      noteLoadError(`Could not open the save: ${err?.message || err}`);
    }
  }
  if (!params.snapshot) return start(params);
  try {
    start(params);
  } catch (err) {
    // the save did not fit this world: start again without it
    console.error('[save] load', err);
    noteLoadError(`Could not open the save: ${err?.message || err}`);
    window.game?.dispose?.();
    location.reload();
  }
}
boot();
