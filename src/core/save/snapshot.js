import { Encoder, Decoder } from './serializer.js';
import { FORMAT, JsonWriter, packPayload, packFile, unpackFile, SaveError } from './format.js';
import { itemSeq, setItemSeq } from '../../sim/units/items.js';
import { earthRegion } from '../../world/data/regions.js';
import { EARTH_SIZES, WORLD_SIZES } from '../params.js';

// A whole game as a .wsave file and back (round 45). serializer.js walks the
// simulation; this file adds the few things that live on `game` itself (speed,
// camera, the frame counter, favorites) and the summary a slot card shows.

/* global __WS_BUILD__ */
export const BUILD = typeof __WS_BUILD__ === 'object' && __WS_BUILD__ ? __WS_BUILD__ : { commit: 'dev', date: '' };
const PRESET_NAMES = { continent: 'Continent', pangaea: 'Pangaea', archipelago: 'Archipelago', islands: 'Islands', earth: 'World Map' };

// "Japan", "World Map · Vast", "Continent · Medium"
export function worldLabel(p, w) {
  if (p.preset === 'earth' && p.region) return earthRegion(p.region)?.name || 'World Map';
  if (p.preset === 'earth') return `World Map · ${EARTH_SIZES.find((z) => !z.region && z.size === p.size)?.name || p.size}`;
  return `${PRESET_NAMES[p.preset] || 'World'} · ${WORLD_SIZES.find((z) => z.size === w)?.name || w}`;
}

export function summarize(game) {
  const p = game.params;
  const s = (() => {
    try {
      return game.civ?.stats?.() || {};
    } catch {
      return {};
    }
  })();
  let population = 0;
  try {
    population = game.units?.list?.reduce((n, u) => n + (u && u.alive !== false && u.species === 'human' ? 1 : 0), 0) || 0;
  } catch {
    /* (a count for the card only) */
  }
  return {
    format: FORMAT,
    build: BUILD,
    savedAt: Date.now(),
    name: worldLabel(p, game.world.w),
    preset: p.preset || 'continent',
    region: p.region || null,
    size: p.preset === 'earth' ? p.size : game.world.w,
    w: game.world.w,
    h: game.world.h,
    seed: p.seed,
    wrap: game.laws?.worldWrap !== false,
    civs: p.civs ?? 3,
    year: Math.floor(game.time.year) + 1,
    era: s.era || null,
    realms: s.kingdoms ?? 0,
    villages: s.villages ?? 0,
    population,
  };
}

function extraState(game) {
  const rig = game.cameraRig;
  const toDeg = (r) => (r * 180) / Math.PI;
  let favorites = null;
  try {
    favorites = game.favorites?.serialize?.() || null;
  } catch {
    /* favorites are optional */
  }
  return {
    speed: game.speed,
    paused: !!game.paused,
    frame: game.frame,
    cam: rig ? { x: rig.goal.x, z: rig.goal.z, dist: rig.goal.dist, yaw: toDeg(rig.goal.yaw), pitch: rig.manualPitch == null ? null : toDeg(rig.manualPitch) } : null,
    items: itemSeq(),
    favorites,
  };
}

// Snapshot the game, a slice at a time: each slice runs up to `slice` ms,
// then `wait()` gives the frame back (SaveManager); with no wait it runs at
// once. The simulation must not tick until `onEncoded` has run (after that
// the work is on copies).
// -> { summary, blob (the .wsave file), stats }
export async function capture(game, { slice = 12, wait = null, onEncoded = null, thumb = null } = {}) {
  const t0 = performance.now();
  const slices = [];
  const budget = wait ? slice : Infinity;
  // run(deadline) until it says done; each slice's own main-thread time is
  // kept (the frames between are not counted)
  let started = false;
  const sliced = async (name, job) => {
    if (started && wait) await wait(); // (each job starts in a frame of its own)
    started = true;
    for (;;) {
      const a = performance.now();
      const done = job(a + budget);
      slices.push([name, Math.round((performance.now() - a) * 10) / 10]);
      if (done) return;
      await wait();
    }
  };
  const summary = summarize(game);
  if (thumb) summary.thumb = thumb;
  const E = new Encoder(game);
  await sliced('walk', (d) => E.run(d));
  const extra = extraState(game);
  const holdMs = performance.now() - t0;
  onEncoded?.();
  const tree = E.result();
  // the JSON, a slice at a time, as Blob parts
  const W1 = new JsonWriter(tree.roots, '{"v":1,"shapes":' + JSON.stringify(tree.shapes) + ',"extra":' + JSON.stringify(extra) + ',"roots":', ',"later":');
  await sliced('json', (d) => W1.run(d));
  const W2 = new JsonWriter(tree.later, '', '}');
  await sliced('json', (d) => W2.run(d));
  const jsonBytes = W1.bytes + W2.bytes;
  // (the grids' bytes are Blobs already: the walk copied them)
  let payload;
  await sliced('pack', () => ((payload = packPayload([...W1.parts, ...W2.parts], E.blobs)), true));
  const a = performance.now();
  const blob = await packFile(summary, payload, undefined, wait ? () => new Promise((r) => setTimeout(r, 0)) : null);
  const zipMs = performance.now() - a;
  if (E.warn.size) console.warn('[save] not saved:', Object.fromEntries(E.warn));
  return {
    summary,
    blob,
    stats: {
      holdMs: Math.round(holdMs), // the world held still this long (wall time)
      workMs: Math.round(slices.reduce((n, s) => n + s[1], 0)), // main-thread time of every slice
      totalMs: Math.round(performance.now() - t0),
      zipMs: Math.round(zipMs), // compression (the browser's streams, off the slices)
      maxSliceMs: Math.max(0, ...slices.map((s) => s[1])),
      nSlices: slices.length,
      slices: slices.length > 40 ? slices.filter((s) => s[1] >= 8) : slices,
      json: jsonBytes,
      raw: payload.size,
      size: blob.size,
      objects: E.n,
      warnings: Object.fromEntries(E.warn),
    },
  };
}

// The .wsave bytes -> a snapshot ready for the Game constructor. Throws SaveError.
export async function open(bytes) {
  const f = await unpackFile(bytes);
  if (!f.data || f.data.v !== 1 || !Array.isArray(f.data.roots) || !Array.isArray(f.data.shapes)) throw new SaveError('The save file is damaged (its contents are not a world).');
  const names = new Set(f.data.roots.map((r) => r?.[0]));
  for (const need of ['world', 'time', 'civ', 'units']) if (!names.has(need)) throw new SaveError('The save file is damaged (part of the world is missing).');
  const s = f.summary;
  if (!(s.w > 0 && s.h > 0) || s.seed == null) throw new SaveError('The save file is damaged (no world size or seed).');
  return f; // { summary, data, blobs }
}

// The world's grid goes back first: right after the land is grown and before
// the terrain, water and plants are built from it (Game constructor).
export function restoreWorld(game, snap) {
  const t0 = performance.now();
  const D = new Decoder(game, snap.data, snap.blobs);
  snap.decoder = D;
  if (game.world.w !== snap.summary.w || game.world.h !== snap.summary.h) throw new SaveError('The saved world does not fit this map size.');
  D.bind({ world: game.world });
  D.typed = []; // (put back again once every system is built: restoreGame)
  D.root('world');
  snap.timing = { ...(snap.timing || {}), worldMs: Math.round(performance.now() - t0) };
}

// Everything else, once every system exists (end of the Game constructor).
export function restoreGame(game, snap) {
  const t0 = performance.now();
  const D = snap.decoder;
  const roots = {
    world: game.world,
    time: game.time,
    laws: game.laws,
    age: game.age,
    rng: game.rng,
    ages: game.ages,
    civ: game.civ,
    units: game.units,
    fleet: game.fleet,
    flora: game.flora,
    disasters: game.disasters,
    weather: game.atmosphere?.weather,
    chronicle: game.ui?.chronicle?.entries,
  };
  D.bind(roots);
  for (const name of Object.keys(roots)) if (name !== 'world') D.root(name);
  D.later();
  D.finish();
  // the world's grids as saved, again: a system's constructor may have
  // tidied them (the plants' first settling) after the world was read
  const W = game.world;
  const layer = { height: 'height', type: 'type', flora: 'flora', floraGrowth: 'flora', owner: 'owner', fire: 'fire' };
  const keyOf = new Map(Object.keys(W).map((k) => [W[k], k]));
  const moved = [];
  for (const [a, lo, hi] of D.resyncTyped()) {
    const k = keyOf.get(a);
    if (layer[k] && a.length === W.size) W.markDirty(layer[k], 0, Math.floor(lo / W.w), W.w - 1, Math.floor(hi / W.w));
    moved.push(k || '?');
  }
  const x = snap.data.extra || {};
  // the clock's companions on `game`
  if (Number.isFinite(x.frame)) game.frame = x.frame;
  if (x.speed > 0) game.speed = x.speed;
  game.paused = !!x.paused;
  if (Number.isFinite(x.items)) setItemSeq(x.items);
  // the settings that follow the laws
  game.settings.dayNight = !!game.laws.skyDayNight && game.params.hour == null;
  game.settings.autoWeather = !!game.laws.skyWeather;
  game.world.wrapTravel = game.laws.worldWrap !== false;
  if (x.cam && Number.isFinite(x.cam.x)) game.cameraRig.set(x.cam.x, x.cam.z, x.cam.dist, x.cam.yaw, x.cam.pitch, true);
  try {
    game.atmosphere?.snapAge?.();
  } catch {
    /* the look eases in instead */
  }
  const ui = game.ui;
  if (ui?.enabled) {
    ui._startFramed = true; // (the saved view, not the first-view framing)
    try {
      const ch = ui.chronicle;
      ch.countEl.textContent = String(ch.entries.length);
      ch.updateCounts?.();
    } catch {
      /* the count catches up with the next entry */
    }
    const F = game.favorites;
    if (F && x.favorites) {
      try {
        F._restored = true;
        F._worldKey = F.worldKey();
        F.map.clear();
        F.restore(x.favorites, { match: true });
      } catch (err) {
        console.error('[save] favorites', err);
      }
    }
  }
  // the play / pause button and the "Time is paused" pill follow
  try {
    game.ui?.topbar?.syncSpeed?.();
  } catch {
    /* the next speed change redraws it */
  }
  if (D.warn.size) console.warn('[save] load notes:', Object.fromEntries(D.warn));
  snap.decoder = null;
  snap.blobs = null;
  snap.data = null;
  snap.timing = { ...(snap.timing || {}), gameMs: Math.round(performance.now() - t0), warnings: Object.fromEntries(D.warn), resynced: moved };
  game.events.emit('save:loaded', { summary: snap.summary, timing: snap.timing });
}
