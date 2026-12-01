import * as THREE from 'three';
import { TILE_INFO, FLORA_INFO, SEA_LEVEL, SHALLOW_DEPTH, TILE } from '../world/constants.js';
import { powerIcon, uiIcon, tileTint, hasIcon, vehicleIconName } from './icons.js';
import { getPower } from '../powers/registry.js';
import { el, esc, safe, hexCss, fmtNum, realmColourText } from './dom.js';
import { traitDef, statusDef, modLines, prettyId, eraNames, techDef, techList, ERA_ICON } from './depth.js';
import { kingdomOf, eraOf, researchOf } from './TechPanel.js';
import { CULTURES } from '../sim/civ/cultures.js';
import { buildingLabel, BUILDING_TYPES } from '../sim/civ/catalog.js';
import { BUILDING } from '../core/scale.js';
import { Editor } from './Editor.js';
import { bannerURL } from './banner.js';
import { YEAR } from '../core/time.js';
import { favOf } from './favorites.js';
import { MOVER_PX } from '../core/Picker.js';

const TRAIT_ICON = { body: 'heart', mind: 'sparkle', spirit: 'fire', gift: 'good', scar: 'shield', trait: 'sparkle' };
const STATUS_ICON = {
  burning: 'fire',
  sick: 'plague',
  blessed: 'bless',
  inspired: 'sparkle',
  enraged: 'war',
  chilled: 'weather-snow',
  starving: 'bad',
  exhausted: 'night',
  wounded: 'heal',
  mourning: 'kill',
  frightened: 'bad',
  sleeping: 'night',
};
const SLOT_ICON = { weapon: 'sword', armor: 'shield', tool: 'build', trinket: 'sparkle' };
const INV = {
  food: ['plant-wheat', 'Food'],
  wood: ['job-woodcutter', 'Wood'],
  stone: ['plant-rocks', 'Stone'],
  ore: ['job-miner', 'Ore'],
  gold: ['gold', 'Gold'],
  tools: ['build', 'Tools'],
  weapons: ['sword', 'Weapons'],
  armor: ['shield', 'Armor'],
};

const TILE_POWER = {
  [TILE.GRASS]: 'paint-grass',
  [TILE.FOREST]: 'paint-forest',
  [TILE.JUNGLE]: 'paint-jungle',
  [TILE.SAVANNA]: 'paint-savanna',
  [TILE.DESERT]: 'paint-desert',
  [TILE.SAND]: 'paint-sand',
  [TILE.SWAMP]: 'paint-swamp',
  [TILE.TUNDRA]: 'paint-tundra',
  [TILE.SNOW]: 'paint-snow',
  [TILE.SOIL]: 'paint-soil',
  [TILE.ROCK]: 'paint-rock',
  [TILE.LAVA]: 'paint-lava',
  [TILE.ASH]: 'paint-ash',
  [TILE.FARMLAND]: 'paint-farmland',
  [TILE.ROAD]: 'paint-road',
  [TILE.ICE]: 'paint-ice',
};
const KIND_LABEL = { unit: 'Creature', building: 'Building', plot: 'Building plot', village: 'Village', kingdom: 'Realm', flora: 'Flora', tile: 'Land', info: 'Detail', vessel: 'Vessel', vehicle: 'Vehicle' };
// Fleets (game.fleet.inspect): cargo lines with an icon each
const CARGO_ICON = { settlers: 'found-village', army: 'job-soldier', fish: 'spawn-fish', food: 'plant-wheat', wood: 'plant-tree', stone: 'mountain', ore: 'job-miner', gold: 'gold', goods: 'trade' };
// (round 31) a land craft whose title already names its kind gets its purpose
// (round 35: "Sanitation" and "Deliveries", short enough for the kind row
// beside the star and close buttons, which set "SANITATION / SERVICE")
const CRAFT_ROLE = { truck: 'Freight truck', car: 'Town car', taxi: 'Taxi service', van: 'Deliveries', garbage: 'Sanitation', bus: 'City bus', tram: 'Streetcar', fireengine: 'Fire service', ambulance: 'Medical service', tractor: 'Farm vehicle', oxcart: 'Goods cart', caravan: 'Trade convoy', train: 'Railway', maglev: 'Railway', tank: 'Armor', cannon: 'Siege gun', artillery: 'Siege gun' };
// (round 31) about how tall a building stands (world units, for the pin):
// a one-tile hut is under a unit, towers and monuments keep the old 3.2
const roofOf = (b) => {
  const def = BUILDING_TYPES[b?.type];
  if (!def) return 1.6;
  if (def.wall) return 0.7;
  if (def.monument || def.kind === 'skyscraper' || b.type === 'skyscraper' || b.type === 'arcology') return 3.2;
  const lv = Math.max(1, Math.min(b.level || 1, def.levels || 1));
  const span = Math.max(def.dw ?? def.w ?? 1, def.dh ?? def.h ?? 1);
  const design = def.modern ? 3 + 0.6 * span : 1.2 + 0.35 * (lv - 1) + 0.4 * (span - 1);
  return Math.min(3.2, design * BUILDING.scale * (b.constructing ? Math.max(0.3, b.progress || 0) : 1));
};
// (round 31) what a craft that ended its trip has done, by class
const ARRIVED_WORD = { land: 'Arrived', sea: 'In port', air: 'Landed', space: 'In orbit' };
const ARRIVED_TOAST = { land: 'reached its stop', sea: 'reached port', air: 'has landed', space: 'reached orbit' };
// the fleet's reason for a trip's end (v.endedWhy), in the card's words
// (round 35) a town's bus, van or garbage truck goes "Off duty", never "Laid up"
const ENDED_WORD = { arrived: null, 'last stop': 'Last stop', 'back at the station': 'Back at the station', 'field done': 'Field done', 'laid up': 'Laid up', 'off duty': 'Off duty', retired: 'Retired' };
const ENDED_TOAST = { 'last stop': 'reached its last stop', 'back at the station': 'is back at the station', 'field done': 'finished its field', 'laid up': 'was laid up', 'off duty': 'went off duty', retired: 'was retired' };
// (round 33) a spent booster that flew back is "Landed", not "In orbit"
const arrivedWord = (c) => ENDED_WORD[c.endedWhy] || (c.stageV === 2 ? 'Landed' : ARRIVED_WORD[c.def?.cls || c.cls]) || 'Arrived';
// where a craft that ended its trip stopped, in words ("Arrived at Khaveh")
const STOP_WORD = { land: 'Arrived at', sea: 'In port at', air: 'Landed at' };
const arrivedToast = (c) => ENDED_TOAST[c.endedWhy] || ARRIVED_TOAST[c.def?.cls || c.cls] || 'reached its stop';
const isCraft = (r) => !!r?.vessel || r?.kind === 'vessel' || r?.kind === 'vehicle';
const JOB = {
  woodcutter: ['job-woodcutter', '#d9a466', 'Woodcutter'],
  farmer: ['job-farmer', '#f0cf6a', 'Farmer'],
  builder: ['job-builder', '#e0b47a', 'Builder'],
  miner: ['job-miner', '#b8c4d0', 'Miner'],
  soldier: ['job-soldier', '#ff8a7a', 'Soldier'],
  fisher: ['job-fisher', '#7fc8ff', 'Fisher'],
  king: ['job-king', '#ffd36a', 'Ruler'],
  child: ['job-child', '#ffc3a6', 'Child'],
};
const BUILDING_ICON = [
  [/hall|keep|castle|palace|citadel/, 'found-kingdom', '#ffd36a'],
  [/barrack|tower|wall|gate|fort/, 'job-soldier', '#ff8a7a'],
  [/farm|field|mill|granar|barn/, 'farmland', '#f0cf6a'],
  [/market|trade|shop/, 'trade', '#9fd0ff'],
  [/temple|shrine|chapel|church|monument/, 'bless', '#ffe08a'],
  [/mine|quarry/, 'job-miner', '#b8c4d0'],
  [/lumber|saw|wood/, 'job-woodcutter', '#d9a466'],
  [/dock|pier|fish|harbo/, 'job-fisher', '#7fc8ff'],
  [/smith|forge|work/, 'build', '#e0b47a'],
  [/store|warehouse|treasur/, 'gold', '#ffd36a'],
];
const HIDE_STATS = /^(mood|traits?|level)$/i;
// key stats first: health, then what the subject is doing / its status
const STAT_RANK = [/^(health|hp)$/i, /^(doing|activity|status|state)$/i, /^job$/i, /^(hunger|food)$/i, /^energy$/i, /^(population|age)$/i];
const rankOf = (k) => {
  const i = STAT_RANK.findIndex((re) => re.test(String(k)));
  return i < 0 ? 99 : i;
};

function kindOf(r) {
  if (!r) return 'info';
  if (r.kind) return r.kind;
  if (r.unit) return 'unit';
  if (r.building) return 'building';
  if (r.village) return 'village';
  if (r.kingdom != null && typeof r.kingdom === 'object') return 'kingdom';
  return 'info';
}
const word = (v, words) => words[Math.min(words.length - 1, Math.max(0, Math.floor(v * words.length)))];
const cap = (v) => (typeof v === 'string' && /^[a-z]/.test(v) ? v[0].toUpperCase() + v.slice(1) : v);
const isPhone = () => matchMedia('(max-width: 720px)').matches;

// Inspector panel (desktop card / phone bottom sheet). Shows the top result
// of game.inspect(hit), the other things under the cursor as chips, refreshes
// live, can follow a unit, implements the Selection hook (game.selected +
// 'select') and pins the selection on screen so it stays findable under
// canopy or behind hills.
export class Inspector {
  constructor(ui) {
    this.ui = ui;
    this.game = ui.game;
    this.el = el('aside', { class: 'ws-insp ws-glass', 'aria-live': 'polite' });
    this.pin = el('div', { class: 'ws-pin' }, el('span', { class: 'ws-pin__label' }), el('span', { class: 'ws-pin__stem' }));
    ui.layer.append(this.pin);
    this.hit = null;
    this.results = [];
    this.index = 0;
    this._t = 0;
    this._v = new THREE.Vector3();
    this.expanded = false;
    this.portraits = new WeakMap();
    this.editor = new Editor(this);
    this.editing = null;
    this.game.events.on('inspect', (hit) => (hit ? this.show(hit) : this.close()));
    // (round 31) a vehicle that ends its trip and leaves the map has "Arrived";
    // only a real wreck is "Lost"
    this._lost = new WeakSet();
    this._arrived = new WeakSet();
    const mark = (set) => (e) => {
      const v = e && (e.vessel || e.vehicle || e.flight);
      if (v && typeof v === 'object') set.add(v);
    };
    this.game.events.on('fleet:lost', mark(this._lost));
    for (const ev of ['fleet:arrived', 'fleet:delivered', 'fleet:landed', 'fleet:ended']) this.game.events.on(ev, mark(this._arrived));
    this.bindSheet();
    this.el.addEventListener('pointerdown', () => (this._ptr = true));
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) this.el.addEventListener(ev, () => (this._ptr = false));
  }

  get open() {
    return this.el.classList.contains('is-open');
  }

  tileResult(hit) {
    const g = this.game;
    const W = g.world;
    const tx = Math.max(0, Math.min(W.w - 1, hit.tx ?? Math.floor(hit.x))),
      ty = Math.max(0, Math.min(W.h - 1, hit.ty ?? Math.floor(hit.z)));
    const i = W.idx(tx, ty);
    const hh = W.height[i];
    const water = hh < SEA_LEVEL;
    const info = TILE_INFO[W.type[i]] || TILE_INFO[1];
    const o = W.owner[i];
    const kname = o >= 0 ? safe(() => g.civ.kingdomName(o), null) : null;
    const f = W.flora[i];
    const stats = [];
    stats.push(['Elevation', water ? `${Math.round(-hh * 100).toLocaleString('en-US')} m deep` : `${Math.round(hh * 100).toLocaleString('en-US')} m`]);
    if (!water) {
      stats.push(['Climate', word(W.temperature[i] ?? 0.5, ['Frozen', 'Cold', 'Temperate', 'Warm', 'Scorching'])]);
      stats.push(['Moisture', Math.round((W.moisture[i] ?? 0) * 100) + '%']);
      stats.push(['Fertility', Math.round((info.fertile ?? 0) * 100) + '%']);
      if (f) stats.push(['Growth', FLORA_INFO[f]?.name || 'Plants']);
    }
    if (W.fire[i] > 0) stats.push(['Fire', Math.round(W.fire[i] * 100) + '%']);
    stats.push(['Location', `${tx}, ${ty}`]);
    return {
      priority: -100,
      kind: 'tile',
      tile: { tx, ty, type: W.type[i], water, owner: o },
      title: water ? (hh < SEA_LEVEL - SHALLOW_DEPTH ? 'Deep Ocean' : 'Shallow Water') : info.name,
      subtitle: kname ? `Territory of ${g.civ.kingdoms?.[o]?.plain ? kname : 'the ' + kname.replace(/^the\s+/i, '')}` : water ? 'Open waters' : 'Unclaimed wilds',
      stats,
      x: tx + 0.5,
      z: ty + 0.5,
    };
  }

  collect(hit) {
    const g = this.game;
    const list = (safe(() => g.inspect(hit), []) || []).filter(Boolean);
    // a building's village gets its own card too (not only a word in the subtitle)
    if (!list.some((r) => kindOf(r) === 'village')) {
      const bi = list.findIndex((r) => kindOf(r) === 'building' && r.building && !isCraft(r));
      const v = bi >= 0 ? list[bi].village || g.civ?.villages?.[list[bi].building.village] : null;
      const vr = v && v.alive !== false ? safe(() => g.civ._inspectVillage?.(v, 6), null) : null;
      if (vr) list.splice(bi + 1, 0, vr);
    }
    if (!list.some((r) => kindOf(r) === 'kingdom')) {
      const v = list.map((r) => r.village || (r.building ? g.civ?.villages?.[r.building.village] : null)).find(Boolean);
      const k = v ? kingdomOf(g, v.kingdom) : null;
      if (k && k.alive !== false) {
        const r = safe(() => g.civ._inspectKingdom?.(k, 1), null) || { priority: 1, kind: 'kingdom', kingdom: k, title: k.name, subtitle: 'Realm', stats: [] };
        list.splice(Math.max(1, list.findIndex((x) => kindOf(x) === 'tile')), 0, r);
      }
    }
    if (!list.some((r) => kindOf(r) === 'tile')) list.push(this.tileResult(hit));
    for (const r of list) if (kindOf(r) === 'building' && r.building && !isCraft(r)) safe(() => this.siteRows(r), null);
    safe(() => this.preferBuilding(list, hit), null);
    return list;
  }
  // (round 25) Inside a building's footprint the building takes the click: a
  // creature or vehicle nearby wins only when its body is within MOVER_PX of
  // the cursor on screen (it stays one tap away among the "Also here" chips).
  preferBuilding(list, hit) {
    const pk = this.game.picker;
    if (hit?.sx == null || !pk?.moverPx || list.length < 2) return;
    const bi = list.findIndex((r) => kindOf(r) === 'building' && r.building && !isCraft(r));
    if (bi <= 0) return;
    const b = list[bi].building;
    if (b.alive === false || !(hit.x >= b.tx && hit.x <= b.tx + (b.w || 1) && hit.z >= b.ty && hit.z <= b.ty + (b.h || 1))) return;
    for (let i = 0; i < bi; i++) {
      const o = list[i];
      const m = o.unit || (isCraft(o) ? o.vessel || o.building : null);
      if (!m) continue;
      if (pk.moverPx(m, hit.sx, hit.sy) <= (pk.moverRadius?.() ?? MOVER_PX)) {
        if (i > 0) list.unshift(list.splice(i, 1)[0]);
        return;
      }
    }
    list.unshift(list.splice(bi, 1)[0]);
  }
  // (round 35) When the click opened a building, a village or the land but
  // a person or vehicle stands within the touch radius of it on screen
  // (Picker.moverRadius: 16 px with a mouse, 26 on touch), that comes first:
  // on a phone a tap 8 px off a person opened the house behind them, and a
  // click on a walking person at 25 tiles opened the village.
  // (round 37) Over a village, a realm or the land (not a building), a
  // person drawn within that radius in the last few frames counts too.
  preferMover(list, hit) {
    const pk = this.game.picker;
    if (hit?.sx == null || !pk?.moverAt || !list.length) return;
    const top = list[0];
    if (top.unit || isCraft(top)) return;
    const m = pk.moverAt(hit, undefined, kindOf(top) !== 'building' && kindOf(top) !== 'plot');
    if (!m) return;
    const i = list.findIndex((o) => o.unit === m.ref || (isCraft(o) && (o.vessel === m.ref || o.building === m.ref)));
    if (i > 0) return void list.unshift(list.splice(i, 1)[0]);
    const F = this.game.fleet;
    const r = m.kind === 'unit' ? this.unitResult(m.ref) : m.ref.streetCar ? F?.describeCar?.(m.ref) : F?.describe?.(m.ref);
    if (r) list.unshift(r);
  }
  // (round 37) When a person wins a tap or click inside a building's
  // footprint, that building stays among the person's "Here" chips while the
  // card is on them: the card is re-collected round the person as they walk
  // (refresh), and on a phone a tap on a building site in a busy town opened
  // a farmer whose chips no longer held the site, which could not be reached.
  noteHere() {
    const r = this.track;
    const h = this.hit;
    if (!r?.unit || !h) return;
    const b = this.game.picker?.buildingAt?.(h.x, h.z);
    if (!b) return;
    const br = this.results.find((o) => kindOf(o) === 'building' && o.building === b && !isCraft(o));
    if (br) this._hereB = { unit: r.unit, r: br };
  }
  // (round 23) A building site says who is at work on it and, when urban
  // renewal raises it, what it replaces.
  siteRows(r) {
    const b = r.building;
    if (!b.alive || !(b.constructing || b.upgrading) || !Array.isArray(r.stats)) return;
    const v = this.game.civ?.villages?.[b.village];
    let n = 0;
    for (const u of v?.members || []) {
      const t = u?.alive !== false ? u.data?.civ?.task : null;
      if (t && t.kind === 'build' && t.b === b.id) n++;
    }
    // (round 25) progress reads as one "Built N%" bar, not as health plus a
    // status meter; what it will house is a promise, not a fact yet
    const site = !!b.constructing;
    const pct = Math.round(Math.max(0, Math.min(1, site ? b.progress ?? 0 : b.upgradeProgress ?? 0)) * 100);
    const si = r.stats.findIndex((s) => s?.[0] === 'Status');
    // (round 29) the header already says "Building site": the status tells
    // how far the work has come, or what holds it up
    const stage = (b.unreachable || 0) > 2 ? 'Builders cannot reach it' : !n ? 'Waiting for builders' : pct < 15 ? 'Laying the foundations' : pct < 55 ? 'Raising the walls' : pct < 85 ? 'Putting on the roof' : 'Finishing touches';
    if (si >= 0 && /^(under construction|being upgraded)/i.test(String(r.stats[si][1]))) r.stats[si] = ['Status', site ? stage : 'Being upgraded'];
    if (site) {
      const hi = r.stats.findIndex((s) => /^health$/i.test(String(s?.[0])));
      if (hi >= 0 && !(b.burning > 0.05)) r.stats.splice(hi, 1);
      const ho = r.stats.findIndex((s) => s?.[0] === 'Houses');
      if (ho >= 0) r.stats[ho] = ['Will house', String(r.stats[ho][1])];
    }
    const at = Math.max(0, r.stats.findIndex((s) => s?.[0] === 'Status')) + 1;
    const rows = [[site ? 'Built' : 'Upgraded', `${pct}%`]];
    if (n || !site) rows.push(['Builders', n ? `${n} at work` : 'None yet']);
    const was = b.replaces;
    if (was) {
      const era = eraNames()[was.era];
      rows.push(['Replaces', `${buildingLabel({ type: was.type, level: was.level, style: was.style })}${era ? ` (${era} era)` : ''}`]);
    }
    r.stats.splice(at, 0, ...rows);
  }
  // (round 25) The card of a plot cleared by urban renewal: what stood here and
  // what rises next, without the old building's stats.
  plotResult(b, v) {
    const P = v?.renewPend?.home === b.id ? v.renewPend : null;
    const was = buildingLabel(b);
    const era = eraNames()[b.builtEra ?? b.era ?? 0];
    const next = P ? buildingLabel({ type: P.type, level: P.level, style: P.was?.style ?? b.style }) : null;
    const k = v ? kingdomOf(this.game, v.kingdom) : null;
    const stats = [
      ['Status', P ? 'Cleared for a new building' : 'Cleared'],
      ['Was', `${was}${era ? ` (${era} era)` : ''}`],
    ];
    if (next) stats.push(['Next', next], ['Builders', 'Laying out the site']);
    return {
      priority: 20,
      kind: 'plot',
      plotOf: b,
      pendFor: P ? b.id : null,
      village: v || null,
      kingdom: k || null,
      title: 'Cleared plot',
      // (round 27: no subtitle; the Was and Next rows say it once)
      subtitle: '',
      stats,
      x: b.x,
      z: b.z,
    };
  }
  // The building urban renewal raised in place of building b (or null).
  successorOf(b) {
    if (!b?.gone) return null;
    for (const o of this.game.civ?.buildings || []) if (o?.alive && o.replaces?.id === b.id) return o;
    return null;
  }

  show(hit, keepIndex = false) {
    if (!hit) return this.close();
    // (round 25) px (world units per screen pixel) and the cursor (sx, sy) travel
    // with the hit: Units.inspect / Fleet.inspect keep a minimum click radius in
    // pixels, and the building-versus-creature tie-break is measured on screen
    this.hit = { x: hit.x, z: hit.z, tx: hit.tx ?? Math.floor(hit.x), ty: hit.ty ?? Math.floor(hit.z), px: hit.px, sx: hit.sx, sy: hit.sy };
    this.results = this.collect(this.hit);
    // (round 35) a person or vehicle within the touch radius of the click
    // comes before a building, village or patch of land
    if (!keepIndex) safe(() => this.preferMover(this.results, this.hit), null, 'prefer mover');
    if (!keepIndex) this.index = 0;
    this.track = this.results[this.index];
    if (!keepIndex) {
      this._hereB = null;
      safe(() => this.noteHere(), null, 'here chip');
    }
    this._deadShown = false;
    this._scrollTop = 0;
    this.editing = null;
    this.render();
    this.el.classList.add('is-open');
    this.ui.root.classList.add('has-insp');
    this._scrollTop = 0;
    this.applySelection();
    this.queuePortrait();
    if (isPhone()) {
      // (round 25) a short peek first (about 220 px), not half the screen
      this.setExpanded('peek');
      this.frameAboveSheet();
    }
    this.game.audio?.play?.('ui-open', { volume: 0.35 });
  }

  focusIndex(i) {
    this.index = i;
    this.track = this.results[i];
    this._scrollTop = 0;
    this.render();
    this.applySelection();
    this.queuePortrait();
  }

  // One small render of the selection, cached per entity (never continuous).
  queuePortrait() {
    const r = this.track;
    const ref = r?.unit || r?.building;
    if (!ref || this.portraits.has(ref)) return;
    clearTimeout(this._portraitT);
    const same = () => (this.track?.unit || this.track?.building) === ref;
    this._portraitT = setTimeout(async () => {
      if (!same() || this.portraits.has(ref)) return;
      this.portraits.set(ref, ''); // in flight: never render the same subject twice
      let url = null;
      try {
        url = await this.renderPortrait(ref, r.unit ? 'unit' : isCraft(r) ? 'vessel' : 'building');
      } catch (err) {
        safe(() => {
          throw err;
        }, null, 'portrait');
      }
      if (url) this.portraits.set(ref, url);
      if (url && same()) {
        if (this.editing) this.patchPortrait(url);
        else this.render();
      }
    }, 90);
  }
  async renderPortrait(ref, kind) {
    const g = this.game;
    const renderer = g.pipeline?.renderer;
    if (!renderer?.readRenderTargetPixels || ref.x == null) return null;
    const S = 112;
    if (!this._rt) {
      this._rt = new THREE.WebGLRenderTarget(S, S, { depthBuffer: true });
      this._rt.texture.colorSpace = THREE.SRGBColorSpace;
      this._pcam = new THREE.PerspectiveCamera(30, 1, 0.05, 600);
      this._pbuf = new Uint8Array(S * S * 4);
      this._pcv = document.createElement('canvas');
      this._pcv.width = this._pcv.height = S;
    }
    const W = g.world;
    const sz = (ref.scale || 1) * (ref.def?.size || 1);
    // (round 43) a creature framed by its figure as drawn (the picker's
    // drawnHeight, a hat's room above): 0.9 x size + 0.2 framed a half-size
    // person 2.6 times too wide, and the portrait was a patch of ground
    const hu = kind === 'unit' ? (g.picker?.drawnHeight ? g.picker.drawnHeight(ref) : 0.6 * sz) * 1.15 : 0;
    const h = kind === 'unit' ? hu : kind === 'vessel' ? 0.9 + (ref.def?.length || 1) * 0.45 : 2.6;
    const y0 = ref.y ?? W.surfaceAt(ref.x, ref.z);
    const c = new THREE.Vector3(ref.x, y0 + h * 0.5, ref.z);
    const main = g.cameraRig.camera.position;
    const d = new THREE.Vector3(main.x - c.x, 0, main.z - c.z);
    if (d.lengthSq() < 1e-4) d.set(0, 0, 1);
    d.normalize();
    const dist = kind === 'unit' ? h * 2.6 + 0.06 : kind === 'vessel' ? 3.2 + (ref.def?.length || 1) * 2.2 : 7 + Math.max(ref.w || 2, ref.h || 2) * 1.6;
    const cam = this._pcam;
    cam.position.set(c.x + d.x * dist, c.y + dist * 0.42, c.z + d.z * dist);
    cam.lookAt(c);
    cam.updateProjectionMatrix();
    const prevRT = renderer.getRenderTarget();
    const prevAuto = renderer.shadowMap.autoUpdate;
    renderer.shadowMap.autoUpdate = false; // reuse this frame's shadow maps
    let pending = null;
    try {
      renderer.setRenderTarget(this._rt);
      renderer.clear();
      renderer.render(g.scene, cam);
      // async readback (PBO + fence) avoids a GPU pipeline stall
      if (renderer.readRenderTargetPixelsAsync) pending = renderer.readRenderTargetPixelsAsync(this._rt, 0, 0, S, S, this._pbuf);
      else renderer.readRenderTargetPixels(this._rt, 0, 0, S, S, this._pbuf);
    } finally {
      renderer.setRenderTarget(prevRT);
      renderer.shadowMap.autoUpdate = prevAuto;
    }
    if (pending) await pending;
    const ctx = this._pcv.getContext('2d');
    const img = ctx.createImageData(S, S);
    for (let yy = 0; yy < S; yy++) img.data.set(this._pbuf.subarray((S - 1 - yy) * S * 4, (S - yy) * S * 4), yy * S * 4);
    ctx.putImageData(img, 0, 0);
    return this._pcv.toDataURL('image/png');
  }

  close() {
    if (!this.open) return;
    this.editing = null;
    this.ui.popover?.hide?.();
    this.el.classList.remove('is-open');
    this.ui.root.classList.remove('has-insp');
    const rig = this.game.cameraRig;
    const fu = this.track?.unit || (isCraft(this.track) ? this.track.vessel || this.track.building : null);
    if (fu && rig.follow === fu) rig.follow = null;
    this.track = null;
    this.hit = null;
    this._hereB = null;
    this.setSelected(null);
    this.pin.classList.remove('is-shown');
  }

  applySelection() {
    const r = this.track;
    if (r?.unit) this.setSelected({ kind: 'unit', ref: r.unit });
    else if (isCraft(r)) this.setSelected({ kind: 'vessel', ref: r.vessel || r.building });
    else if (r?.building) this.setSelected({ kind: 'building', ref: r.building });
    else this.setSelected(null);
  }

  setSelected(sel) {
    const g = this.game;
    const prev = g.selected || null;
    if (prev === sel || (prev && sel && prev.ref === sel.ref)) return;
    g.selected = sel;
    g.events.emit('select', sel);
  }

  kingdomTint(r) {
    const u = r.unit;
    const kid = u?.kingdom ?? r.building?.kingdom ?? r.village?.kingdom ?? (typeof r.kingdom === 'object' ? r.kingdom?.id : null) ?? (kindOf(r) === 'tile' ? r.tile?.owner : null);
    if (kid == null || kid < 0) return null;
    return hexCss(safe(() => this.game.civ.kingdomColor(kid), null));
  }

  iconFor(r) {
    const k = kindOf(r);
    if (k === 'unit' && r.unit) {
      const u = r.unit;
      const job = JOB[u.job] || (u.def?.kind === 'humanoid' && u.age < (u.def?.maturity ?? 0) ? JOB.child : null);
      if (job) return { svg: uiIcon(job[0]), tint: job[1], label: job[2] };
      const sp = u.species || u.def?.id;
      const p = getPower('spawn-' + sp) || { id: 'spawn-' + sp, name: u.def?.name || sp, category: 'life' };
      return powerIcon(p);
    }
    if (k === 'tile') {
      if (r.tile?.water) return powerIcon({ id: 'ocean', category: 'terrain' });
      const pid = TILE_POWER[r.tile?.type] || 'paint-grass';
      return { svg: powerIcon({ id: pid, category: 'biome' }).svg, tint: tileTint(r.tile?.type) };
    }
    if (k === 'flora') return powerIcon({ id: hasIcon('plant-' + String(r.title || '').toLowerCase()) ? 'plant-' + String(r.title).toLowerCase() : 'plant-tree', category: 'nature' });
    if (k === 'building') {
      const t = String(r.building?.type || r.title || '').toLowerCase();
      const hit = BUILDING_ICON.find(([re]) => re.test(t));
      return hit ? { svg: uiIcon(hit[1]), tint: hit[2] } : { svg: uiIcon('house'), tint: '#9fbcff' };
    }
    if (isCraft(r)) {
      const v = r.vessel || r.building;
      const sea = v?.cls === 'sea' || r.kind === 'vessel';
      const def = v?.def ? { ...v.def, kind: v.def.kind || v.kind, cls: v.def.cls || v.cls } : { kind: v?.kind, cls: v?.cls || (sea ? 'sea' : 'land') };
      const air = def.cls === 'air' || def.cls === 'space';
      return { svg: uiIcon(vehicleIconName(sea ? { ...def, cls: 'sea' } : def)), tint: def.war || def.siege ? '#ff8a7a' : sea ? '#7fc8ff' : air ? '#b9d4ff' : '#d9a466' };
    }
    if (k === 'plot') return { svg: uiIcon('build'), tint: '#e0b47a' };
    if (k === 'village') return { svg: uiIcon('found-village'), tint: this.kingdomTint(r) || '#9fbcff' };
    if (k === 'kingdom') return { svg: uiIcon('banner'), tint: this.kingdomTint(r) || '#ffd36a' };
    return { svg: uiIcon('info'), tint: '#7fdcec' };
  }

  // A stat value like "32 / 40" or "45%" (or "Well fed (76%)") renders as a meter.
  meter(v) {
    const s = String(v);
    let m = s.match(/^\s*(-?[\d.]+)\s*\/\s*([\d.]+)\s*$/);
    if (m) return Math.max(0, Math.min(1, +m[1] / Math.max(1e-6, +m[2])));
    m = s.match(/(-?[\d.]+)\s*%\s*\)?\s*$/);
    if (m) return Math.max(0, Math.min(1, +m[1] / 100));
    return null;
  }

  // (round 31) a craft that left the world: wrecked ("Lost") or done with its
  // trip ("Arrived"). The fleet may flag it (v.endedTrip) or report it
  // ('fleet:arrived'); else a despawn with no damage is an arrival.
  craftEnded(c) {
    if (!c || c.alive !== false) return false;
    // the fleet's own word first (round 31: endedTrip true on a trip's end, false on a wreck)
    if (c.endedTrip === true) return true;
    if (c.endedTrip === false) return false;
    if (this._lost.has(c) || c.state === 'sinking' || c.state === 'wrecked' || c.state === 'crashed' || c.phase === 'crash' || c.wrecked || c.destroyed) return false;
    if (c.endedTrip || this._arrived.has(c)) return true;
    return !(Number.isFinite(c.hp) && c.hp <= 0);
  }

  // (round 33) Where a craft that ended its trip stopped: back home, at the
  // end of its route, or somewhere on the way (laid up, retired). The route
  // bar of a homeward trip that ended at home was drawn as the outbound route
  // with the dot near its start, under an "Arrived" chip.
  // Returns { home, line, from } or null (stopped on the way: the bar stays).
  craftStop(c) {
    if (!c) return null;
    const civ = this.game.civ;
    const cls = c.def?.cls || c.cls;
    if (cls === 'space') {
      const pad = this.airPlace(c.from);
      if (c.stageV === 2) return { home: true, line: 'Landed back on its pad', from: null, toast: 'landed back on its pad' };
      return { home: false, line: c.payload === 'starship' ? 'Gone to the stars' : 'Reached orbit', from: pad ? `launched from ${pad}` : null };
    }
    if (cls === 'air' && !c.voyage) {
      const from = this.airPlace(c.from),
        to = this.airPlace(c.to);
      const fb = c.from?.building,
        tb = c.to?.building;
      // (a diverted flight came down short of where it was going)
      if (c.diverted || !to) return { home: false, line: 'Landed early', from: from ? `from ${from}` : null };
      if (fb != null && fb === tb) return { home: true, chip: 'Home', line: `Back home in ${to}`, from: null, toast: `is back home in ${to}` };
      return { home: false, line: `${STOP_WORD.air} ${to}`, from: from ? `from ${from}` : null, toast: `landed at ${to}` };
    }
    const vo = c.voyage;
    const place = (ref) => (ref && typeof ref === 'object' ? ref : civ?.villages?.[ref]);
    const homeV = place(c.home) || place(vo?.from);
    const toV = place(vo?.to);
    const homeName = homeV?.name || vo?.fromName || null;
    // (a ship's open-sea goal is a spot, not a port: no "In port at uncharted waters")
    const toName = toV && toV !== homeV && toV.name ? toV.name : null;
    // a town car's drive along its own streets
    if (c.mission?.type === 'drive') return homeName ? { home: false, line: `Parked in ${homeName}`, from: null, toast: `parked in ${homeName}` } : null;
    if (vo && vo.from === vo.to && vo.from != null) return homeName ? { home: true, chip: 'Home', line: `Back home in ${homeName}`, from: null, toast: `is back home in ${homeName}` } : null;
    const at = (p) => (p ? Math.hypot((p.cx ?? p.x) - c.x, (p.cz ?? p.z) - c.z) : Infinity);
    const dHome = at(homeV),
      dTo = toV && toV !== homeV ? at(toV) : Infinity;
    if (!Number.isFinite(dHome) && !Number.isFinite(dTo)) return null;
    const home = dHome <= dTo;
    const total = homeV && toV && toV !== homeV ? Math.hypot((toV.cx ?? toV.x) - (homeV.cx ?? homeV.x), (toV.cz ?? toV.z) - (homeV.cz ?? homeV.z)) : 0;
    const near = Math.min(dHome, dTo) <= Math.max(6, total * 0.3);
    // laid up or retired out on the road: the bar shows where it stopped
    if (!near && c.endedWhy && c.endedWhy !== 'arrived') return null;
    if (home) return homeName ? { home: true, chip: 'Home', line: `Back home in ${homeName}`, from: toName ? `from ${toName}` : null, toast: `is back home in ${homeName}` } : null;
    const reached = { land: 'arrived at', sea: 'reached port at', air: 'landed at' }[cls] || 'arrived at';
    return toName ? { home: false, line: `${STOP_WORD[cls] || STOP_WORD.land} ${toName}`, from: homeName ? `from ${homeName}` : null, toast: `${reached} ${toName}` } : null;
  }
  // the town of an airfield, a pad or a carrier (an aircraft's from / to)
  airPlace(p) {
    const civ = this.game.civ;
    if (!p) return null;
    if (p.vessel != null) return 'a carrier at sea';
    const b = p.building != null ? civ?._bById?.get?.(p.building) : null;
    return (b && civ?.villages?.[b.village]?.name) || null;
  }

  render() {
    const r = this.track;
    if (!r) return;
    const k = kindOf(r);
    const ic = this.iconFor(r);
    const u = r.unit;
    const craft = isCraft(r) ? r.vessel || r.building : null;
    // names on a craft's route ("Ruareva → Oromoku"): shown there, so not again
    const vrow = craft ? (r.stats || []).find((s) => /^voyage$/i.test(String(s?.[0]))) : null;
    const routeNames = new Set(vrow ? String(vrow[1]).split('→').map((x) => x.trim().toLowerCase()) : []);
    const ended = !!craft && this.craftEnded(craft);
    const stop = ended ? safe(() => this.craftStop(craft), null, 'craft stop') : null;
    const dead = (u && u.alive === false) || (craft && !ended && (craft.alive === false || craft.state === 'sinking'));
    const kTint = this.kingdomTint(r);
    // a building's own era only matters when it differs from its realm's
    let realmEraName = null;
    if (k === 'building' || k === 'village') {
      const kk = (typeof r.kingdom === 'object' && r.kingdom) || kingdomOf(this.game, (r.village || this.game.civ?.villages?.[r.building?.village])?.kingdom);
      if (kk) realmEraName = `${eraNames()[eraOf(this.game, kk)] || ''} era`.toLowerCase();
    }
    const stats = (r.stats || [])
      .filter((s) => Array.isArray(s) && s.length >= 2 && !HIDE_STATS.test(String(s[0])))
      .filter((s) => !(realmEraName && /^built in$/i.test(String(s[0])) && String(s[1]).toLowerCase() === realmEraName))
      .filter((s) => !(craft && /^(voyage|cargo)$/i.test(String(s[0]))))
      // a craft that has arrived is no longer "Driving through the streets"
      .filter((s) => !((ended || dead) && /^(doing|status|activity|state)$/i.test(String(s[0]))))
      .filter((s) => !(craft && /^home( port)?$/i.test(String(s[0])) && routeNames.has(String(s[1]).toLowerCase())))
      .map((s, i) => [s, i])
      .sort((a, b) => rankOf(a[0][0]) - rankOf(b[0][0]) || a[1] - b[1])
      .map(([s]) => {
        // a ruler's job is her realm's own title ("Queen", "High Chieftess"), not "King"
        if (u && /^job$/i.test(String(s[0])) && /^king$/i.test(String(s[1]))) {
          const kk = kingdomOf(this.game, u.kingdom);
          const t = kk ? safe(() => this.game.civ?._rulerTitle?.(kk, u.sex), null) : null;
          if (t) return [s[0], t, ...s.slice(2)];
          if (u.sex === 'f') return [s[0], 'Queen', ...s.slice(2)];
        }
        // "Heritage: Built Year 0" is the year it was raised, not the heritage switch
        if (/^heritage$/i.test(String(s[0])) && /^built\s+/i.test(String(s[1]))) return ['Raised in', String(s[1]).replace(/^built\s+/i, ''), ...s.slice(2)];
        return s;
      });
    // lay out cells two per row; a half cell left alone on its row spans both
    // (round 29) the header names a person's job (and a side duty such as
    // police work, "Builder · Police officer"), so the grid no longer repeats
    // the job or contradicts the header with a different "Role"
    let roleBase = null;
    if (u) {
      const ri = stats.findIndex((s) => /^role$/i.test(String(s[0])));
      if (ri >= 0) {
        const rv = String(stats[ri][1]);
        roleBase = rv.replace(/\s*\(.*\)\s*$/, '');
        if (rv === roleBase) stats.splice(ri, 1);
      }
      const ji = stats.findIndex((s) => /^job$/i.test(String(s[0])));
      if (ji >= 0 && ic.label && String(stats[ji][1]).toLowerCase() === String(ic.label).toLowerCase()) stats.splice(ji, 1);
    }
    // (round 29) what a creature or craft is doing is the card's main live
    // fact: always a full-width row ("Carrying food t…" was cut in a half cell)
    const wideOf = stats.map(([key, v]) => this.meter(cap(v)) != null || String(cap(v)).length > 16 || /^doing$/i.test(String(key)));
    let col = 0;
    for (let i = 0; i < wideOf.length; i++) {
      if (wideOf[i]) {
        if (col === 1) wideOf[i - 1] = true;
        col = 0;
      } else col ^= 1;
    }
    if (col === 1) wideOf[wideOf.length - 1] = true;
    const cells = stats
      .map(([key, v], ci) => {
        v = cap(v);
        const lower = String(key).toLowerCase();
        const m = this.meter(v);
        const bad = /damage|fire|danger/.test(lower);
        const hp = /health|hp/.test(lower);
        const shown = m != null && /\(\s*[\d.]+%\s*\)\s*$/.test(String(v)) ? String(v).replace(/\s*\(\s*[\d.]+%\s*\)\s*$/, '') : v;
        if (m != null)
          return `<div class="ws-cell ws-cell--meter" data-k="${esc(key)}"><span class="ws-cell__k">${esc(key)}</span><span class="ws-cell__v">${esc(shown)}</span><span class="ws-meter ${bad ? 'is-bad' : hp ? 'is-hp' : ''}"><i style="width:${(m * 100).toFixed(1)}%"></i></span></div>`;
        return `<div class="ws-cell${wideOf[ci] ? ' ws-cell--wide' : ''}" data-k="${esc(key)}"><span class="ws-cell__k">${esc(key)}</span><span class="ws-cell__v">${esc(v)}</span></div>`;
      })
      .join('');
    // people listed under "Inside" are not repeated among the chips
    const occIds = kindOf(r) === 'building' && r.building ? new Set((safe(() => this.occupants(r.building), []) || []).map((o) => o.id)) : null;
    // one chip per thing: the same name may stand for different things (a realm named
    // after its capital, "Taipei" the realm and "Taipei" the city), and each stays reachable
    const nameKey = (o) => String(o.title || '').trim().toLowerCase();
    const seen = new Set([`${kindOf(r)}:${nameKey(r)}`]);
    // the ground under a building, village, realm, creature or craft is not a chip
    // there: its two cards ("Forest Floor" land and detail) belong to tile cards
    const onGround = kindOf(r) === 'tile' || kindOf(r) === 'info';
    const terrainNames = new Set(this.results.filter((o) => kindOf(o) === 'tile').map(nameKey));
    const chipList = this.results
      .map((o, i) => ({ o, i }))
      .filter(({ o, i }) => {
        const key = `${kindOf(o)}:${nameKey(o)}`;
        if (i === this.index || seen.has(key)) return false;
        if (occIds && o.unit && occIds.has(o.unit.id)) return false;
        // a cart's realm and home town are not things standing here
        if (craft && (kindOf(o) === 'kingdom' || kindOf(o) === 'village')) return false;
        // (round 35) nor a sheep or a house it drives past: a vehicle's card
        // lists only other vehicles ("Here: Sheep" on a followed bus)
        if (craft && !isCraft(o)) return false;
        if (!onGround && (kindOf(o) === 'tile' || (kindOf(o) === 'info' && terrainNames.has(nameKey(o))))) return false;
        seen.add(key);
        return true;
      });
    // names shared by things of different kinds say which is which
    const kindsByName = new Map();
    for (const o of [r, ...chipList.map((c) => c.o)]) {
      const n = nameKey(o);
      if (!kindsByName.has(n)) kindsByName.set(n, new Set());
      kindsByName.get(n).add(kindOf(o));
    }
    const kindWord = (o) => {
      const kk = kindOf(o);
      if (kk === 'village') return (['village', 'town', 'city'][o.village?.tier] || 'village');
      if (kk === 'kingdom') return 'realm';
      return String(KIND_LABEL[kk] || '').toLowerCase();
    };
    const chips = chipList
      .map(({ o, i }) => {
        const c = this.iconFor(o);
        const shared = o.title && kindsByName.get(nameKey(o))?.size > 1;
        // a building site says so ("Granary (site)")
        const site = kindOf(o) === 'building' && o.building?.alive && !isCraft(o) && (o.building.constructing || o.building.upgrading) ? (o.building.constructing ? 'site' : 'upgrading') : null;
        const label = o.title ? (site ? `${o.title} (${site})` : shared ? `${o.title} (${kindWord(o)})` : o.title) : KIND_LABEL[kindOf(o)];
        // a realm's chip carries its banner
        const ko = kindOf(o) === 'kingdom' && typeof o.kingdom === 'object' ? o.kingdom : null;
        const ico = ko?.banner ? `<img class="ws-chip2__banner" alt="" src="${bannerURL(ko.banner, ko.color, 28)}">` : c.svg;
        return `<button class="ws-chip2" type="button" data-i="${i}" style="--tint:${c.tint}" title="${esc(KIND_LABEL[kindOf(o)] || '')}"><span class="ws-chip2__ico">${ico}</span><span>${esc(label)}</span></button>`;
      })
      .join('');
    // each fact once: names shown as chips leave the subtitle and the realm line
    this._chipNames = new Set(chipList.map(({ o }) => nameKey(o)).filter(Boolean));
    this._routeNames = routeNames;
    let subShown = r.subtitle ? this.subText(r) : '';
    // (round 31) an arrived craft is no longer "driving through the streets"
    if ((ended || (craft && dead)) && subShown.includes(' · ')) subShown = subShown.slice(0, subShown.lastIndexOf(' · '));
    const following = (u || craft) && this.game.cameraRig.follow === (u || craft);
    const actions = [];
    if ((u || craft) && !dead && !ended) actions.push(`<button class="ws-btn ws-btn--sm ${following ? 'is-on' : ''}" type="button" data-act="follow">${uiIcon('follow')}<span>${following ? 'Following' : 'Follow'}</span><kbd class="ws-key">F</kbd></button>`);
    actions.push(`<button class="ws-btn ws-btn--sm ws-btn--ghost" type="button" data-act="focus">${uiIcon('focus')}<span>Focus</span></button>`);
    let kindLabel = k === 'tile' && r.tile?.water ? 'Waters' : u && ic.label ? ic.label : craft ? (craft.name && craft.def?.name ? craft.def.name : craft.def?.war ? 'Warship' : craft.def?.siege ? 'Siege engine' : KIND_LABEL[k]) : KIND_LABEL[k] || 'Detail';
    // the kind line never repeats the title ("Rescue helicopter" over "Rescue helicopter of …")
    if (craft && kindLabel && String(this.titleOf(r) || '').toLowerCase().startsWith(String(kindLabel).toLowerCase())) {
      const cls = craft.def?.cls || craft.cls;
      // (round 31) say what kind of craft it is ("Freight truck" over "Truck of
      // Elderley"), not a bare "Vehicle"
      kindLabel = CRAFT_ROLE[craft.kind || craft.def?.kind] || (cls === 'air' ? 'Aircraft' : cls === 'space' ? 'Spacecraft' : cls === 'sea' || r.kind === 'vessel' ? 'Vessel' : craft.def?.rail ? 'Train' : craft.def?.siege ? 'Siege engine' : craft.def?.road ? 'Road vehicle' : 'Vehicle');
    }
    const pref = u || r.building;
    // a realm shows its banner (the same drawing as its flags) in place of a portrait
    const kObj = !pref && kindOf(r) === 'kingdom' && typeof r.kingdom === 'object' ? r.kingdom : null;
    const portrait = pref ? this.portraits.get(pref) : kObj?.banner ? bannerURL(kObj.banner, kObj.color, 72) : null;
    const editable = !!(u ? u.alive !== false : k === 'kingdom' || k === 'village' || (k === 'building' && (r.village || this.game.civ?.villages?.[r.building?.village])));
    const editing = !!this.editing && editable && this.editTarget(r) === this.editing;
    const depth = safe(() => (u ? this.unitDepth(u) : craft ? this.craftDepth(craft, r) : k === 'village' || k === 'kingdom' || k === 'building' ? this.realmDepth(r) : ''), '', 'inspector depth') || '';
    // (round 25) the level badge only once a creature has risen above level 1
    const level = u && Number.isFinite(u.level) && u.level > 1 ? u.level : null;
    const ownerK = craft ? kingdomOf(this.game, craft.kingdom) : null;
    // the epithet ("the Fierce") only when the title does not carry it already
    const ep0 = u ? u.title || u.data?.title || null : null;
    const epithet = ep0 && !String(r.title || '').toLowerCase().includes(String(ep0).toLowerCase()) ? ep0 : null;
    // the star (Favorites, P): creatures, villages, realms and vehicles
    const favT = favOf(r);
    const fav = this.isFav(favT);
    const starBtn = favT ? this.starHtml(favT, fav, r) : '';
    // (round 27) an unfinished building is a "Building site": no Technology
    // button and no Heritage switch until it stands
    const isSite = k === 'building' && !craft && !!r.building?.alive && !!r.building.constructing;
    if (isSite) kindLabel = 'Building site';
    // (round 33) a side duty ("Police officer" beside a builder's job) is a
    // chip on the line under the name: in the kind row beside the edit, star
    // and close buttons it wrapped to three lines ("BUILDER · / POLICE / OFFICER")
    const duty = u && roleBase && ic.label && roleBase.toLowerCase() !== String(ic.label).toLowerCase() ? roleBase : null;
    // (round 35) a vehicle's state ("Lost", "Arrived", "Back home") is a chip
    // at the start of the line under the name: in the kind row beside the
    // star and close buttons it wrapped ("DELIVERY SERVICE / LAID UP")
    // (round 37) a town vehicle no longer wanted, parked or driving back to
    // its depot until it is out of sight, is "Off duty" there too
    const stateChip = craft && dead ? '<em class="ws-insp__dead ws-insp__state">Lost</em>' : ended ? `<em class="ws-insp__dead ws-insp__state is-arrived${stop?.chip ? ' is-home' : ''}">${esc(ENDED_WORD[craft.endedWhy] || stop?.chip || arrivedWord(craft))}</em>` : craft?.mission?.town && craft.mission.retire ? '<em class="ws-insp__dead ws-insp__state is-off">Off duty</em>' : '';
    const realmK = !u && !isSite && (k === 'village' || k === 'kingdom' || k === 'building') ? (typeof r.kingdom === 'object' && r.kingdom) || kingdomOf(this.game, (r.village || this.game.civ?.villages?.[r.building?.village])?.kingdom) : null;
    if (realmK) actions.unshift(`<button class="ws-btn ws-btn--sm" type="button" data-act="tech" data-k="${realmK.id}">${uiIcon('chronicle')}<span>Technology</span></button>`);
    // a building may be marked or unmarked as heritage (never replaced by renewal)
    const hb = k === 'building' && r.building?.alive && !isSite && !craft && this.game.civ?.setHeritage ? r.building : null;
    // (its own full-width row: a facade icon and an explicit On/Off switch, never the Favorites star)
    if (hb) actions.push(`<button class="ws-btn ws-btn--sm ws-btn--ghost ws-insp__heritage${hb.heritage ? ' is-on' : ''}" type="button" role="switch" aria-checked="${hb.heritage ? 'true' : 'false'}" data-act="heritage" data-tip="${hb.heritage ? 'A heritage site: urban renewal never rebuilds it. Click to turn off' : 'Make it a heritage site: urban renewal will never rebuild it'}">${uiIcon('heritage')}<span>Heritage site</span><i class="ws-insp__sw" aria-hidden="true"><b></b></i><em>${hb.heritage ? 'On' : 'Off'}</em></button>`);

    // (round 43) on an upright phone the edit and star buttons sit at the end
    // of the action row, so the name shares the badge's rows with the kind
    // line and the close button (it had a row of its own under the kind
    // line's three 44 px buttons: about 45 px lost); while editing, the
    // "Done" button stays in the header (the action row is hidden then)
    const editBtn = editable ? `<button class="ws-iconbtn ws-iconbtn--sm ws-insp__edit${editing ? ' is-on' : ''}" type="button" aria-label="${editing ? 'Done editing' : 'Edit'}" data-tip="${editing ? 'Done editing' : 'Edit name, colors and more'}" data-act="${editing ? 'edit-done' : 'edit'}">${uiIcon(editing ? 'check' : 'edit')}</button>` : '';
    const phoneHead = isPhone() && !editing;
    if (phoneHead && (editBtn || starBtn)) actions.push(`<span class="ws-insp__acticons">${editBtn}${starBtn}</span>`);
    this.el.classList.toggle('is-phonehead', phoneHead);
    this.el.style.setProperty('--tint', ic.tint);
    this.el.innerHTML = `
      <div class="ws-insp__grab" data-act="sheet" aria-hidden="true"><i></i></div>
      <header class="ws-insp__head">
        <span class="ws-insp__badge${portrait ? ' has-portrait' : ''}${kObj?.banner ? ' has-banner' : ''}">${level != null ? `<i class="ws-lvl" title="Level ${level} of 10" data-tip="Level ${level} of 10: experience from work, fights and the years" aria-label="Level ${level}"><small>Lv</small>${level}</i>` : ''}${portrait ? `<img class="ws-insp__portrait" src="${portrait}" alt=""><span class="ws-insp__glyph">${ic.svg}</span>` : ic.svg}${kTint && !(u && subShown) ? `<i class="ws-insp__kdot" style="--k:${kTint}"></i>` : ''}</span>
        <div class="ws-insp__titles">
          <div class="ws-insp__kind">${esc(kindLabel)}${dead && !craft ? ` <em class="ws-insp__dead">Fallen</em>` : ''}</div>
          <h3 class="ws-insp__title">${esc(this.titleOf(r) || 'Unknown')}${epithet ? ` <span class="ws-insp__epithet">${esc(epithet)}</span>` : ''}</h3>
          <div class="ws-insp__fact" data-fact>${esc(this.factLine(r))}</div>
          ${subShown || duty || stateChip ? `<div class="ws-insp__sub" data-sub>${stateChip}${subShown ? `${craft && ownerK?.banner ? `<img class="ws-crest ws-crest--banner" alt="" src="${bannerURL(ownerK.banner, ownerK.color, 28)}">` : kTint ? `<i class="ws-crest" style="--k:${kTint}"></i>` : ''}<span>${esc(subShown)}</span>` : ''}${duty ? `<em class="ws-insp__duty" data-tip="${esc(`Side duty: also serves as ${/^[aeiou]/i.test(duty) ? 'an' : 'a'} ${duty.toLowerCase()}`)}">${esc(duty)}</em>` : ''}</div>` : ''}
        </div>
        ${phoneHead ? '' : editBtn}
        ${phoneHead ? '' : starBtn}
        <button class="ws-iconbtn ws-iconbtn--sm ws-insp__x" type="button" aria-label="Close (Esc)" data-act="close">${uiIcon('close')}</button>
      </header>
      ${chips ? `<div class="ws-insp__also" aria-label="Also here"><span class="ws-insp__alsok" aria-hidden="true">Here</span>${chips}</div>` : ''}
      ${editing ? '<div class="ws-insp__scroll ws-insp__editwrap"></div>' : `${cells || depth ? `<div class="ws-insp__scroll">${cells ? `<div class="ws-insp__grid">${cells}</div>` : ''}${depth}</div>` : ''}
      <div class="ws-insp__actions">${actions.join('')}</div>`}`;
    const th = this.el.querySelector('.ws-insp__title');
    if (th) this.sizeTitle(th, this.titleOf(r));
    // a sideways-scrolling chip row drops its edge fade once scrolled to the end (or when it all fits)
    const also = this.el.querySelector('.ws-insp__also');
    if (also) {
      const end = () => also.classList.toggle('is-end', also.scrollLeft + also.clientWidth >= also.scrollWidth - 2);
      also.addEventListener('scroll', end, { passive: true });
      end();
      requestAnimationFrame(end);
    }
    if (editing) {
      this.el.querySelector('.ws-insp__also')?.remove();
      this.el.querySelector('.ws-insp__editwrap').append(this.editor.build(r));
      this.el.classList.add('is-editing');
    } else this.el.classList.remove('is-editing');
    const sc = this.el.querySelector('.ws-insp__scroll');
    // the people inside come first: on short screens they are the reason to open a building
    const inside = sc?.querySelector(':scope .ws-dsec.is-inside');
    if (inside) sc.prepend(inside);
    if (sc && this.isCompact()) {
      const more = document.createElement('div');
      more.className = 'ws-insp__more';
      const cells = [...sc.querySelectorAll('.ws-insp__grid > .ws-cell')];
      if (cells.length > 4) {
        const g2 = document.createElement('div');
        g2.className = 'ws-insp__grid';
        for (const c of cells.slice(4)) g2.append(c);
        more.append(g2);
      }
      for (const sec of [...sc.querySelectorAll('.ws-dsec')]) if (!/inside|traits|conditions|learning|realm|^era$|voyage|hold/i.test(sec.querySelector('h5')?.textContent || '')) more.append(sec);
      if (more.childElementCount) {
        more.hidden = !this.moreOpen;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ws-insp__morebtn';
        btn.dataset.act = 'more';
        btn.innerHTML = `<span>${this.moreOpen ? 'Fewer details' : 'More details'}</span>${uiIcon(this.moreOpen ? 'chev-up' : 'chev-down')}`;
        sc.append(btn, more);
      }
    }
    if (sc) {
      sc.scrollTop = this._scrollTop || 0;
      const hint = () => {
        this._scrollTop = sc.scrollTop;
        sc.classList.toggle('can-scroll', sc.scrollHeight - sc.clientHeight - sc.scrollTop > 4);
        sc.classList.toggle('is-scrolled', sc.scrollTop > 4);
      };
      sc.addEventListener('scroll', hint, { passive: true });
      requestAnimationFrame(hint);
    }
    this.el.onclick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.i != null) return this.focusIndex(+b.dataset.i);
      const act = b.dataset.act;
      if (act === 'close') this.close();
      else if (act === 'edit') {
        this.editing = this.editTarget(this.track);
        if (this.isCompact()) this.setExpanded(true);
        this.render();
        return;
      } else if (act === 'edit-done') {
        this.stopEdit();
        return;
      } else if (act === 'more') {
        this.moreOpen = !this.moreOpen;
        const m = this.el.querySelector('.ws-insp__more');
        if (m) m.hidden = !this.moreOpen;
        b.innerHTML = `<span>${this.moreOpen ? 'Fewer details' : 'More details'}</span>${uiIcon(this.moreOpen ? 'chev-up' : 'chev-down')}`;
        return;
      } else if (act === 'fav' && favT) {
        const store = this.ui.favorites;
        if (store) store.toggle(favT.kind, favT.ref);
        else if (u) {
          u.data = u.data || {};
          if (typeof this.game.units?.setFavorite === 'function') safe(() => this.game.units.setFavorite(u, !u.data.favorite), null, 'favorite');
          else u.data.favorite = !u.data.favorite;
        }
        const on = this.isFav(favT);
        const name = this.titleOf(this.track) || 'It';
        this.ui.toast(on ? `${name} added to Favorites${this.ui.root.classList.contains('is-touch') ? '' : ' · P'}` : `${name} removed from Favorites`, 1800);
        if (this.editing) {
          // keep the edit card: flip the star in place
          const tmp = document.createElement('div');
          tmp.innerHTML = this.starHtml(favT, on, this.track);
          b.replaceWith(tmp.firstElementChild);
        } else this.render();
      } else if (act === 'heritage' && r.building) {
        const bld = r.building;
        safe(() => this.game.civ.setHeritage(bld, !bld.heritage), null, 'heritage');
        const fresh = safe(() => this.game.civ.inspect({ x: bld.x, z: bld.z, tx: Math.floor(bld.x), ty: Math.floor(bld.z) }), null);
        if (fresh?.building === bld) r.stats = fresh.stats;
        this.render();
      } else if (act === 'tech') this.ui.modals.open('tech', { kingdom: +b.dataset.k });
      else if (act === 'occupant') {
        const id = +b.dataset.uid;
        const U = this.game.units;
        const who = U?.byId?.get?.(id) || U?.list?.find?.((o) => o.id === id);
        this.showUnit(who);
        return;
      }
      else if (act === 'follow') this.toggleFollow();
      else if (act === 'focus') this.focusCamera();
      this.game.audio?.play?.('ui-click', { volume: 0.45 });
    };
    this._sig = this.signature();
    this._vsig = this.valueSignature();
    this.pin.querySelector('.ws-pin__label').textContent = this.titleOf(r) || '';
    this.pin.style.setProperty('--tint', ic.tint);
  }

  // ---- the Favorites star
  isFav(t) {
    if (!t) return false;
    const store = this.ui.favorites;
    return store ? store.has(t.kind, t.ref) : !!t.ref?.data?.favorite;
  }
  starHtml(t, on, r) {
    const noun = t.kind === 'unit' ? ((t.ref?.def || t.ref?.unit?.def)?.kind === 'humanoid' ? 'person' : 'creature') : t.kind === 'realm' ? 'realm' : t.kind === 'village' ? ['village', 'town', 'city'][t.ref?.tier] || 'village' : t.ref?.cls === 'sea' ? 'ship' : t.ref?.cls === 'air' || t.ref?.cls === 'space' ? 'aircraft' : 'vehicle';
    const name = this.titleOf(r) || `this ${noun}`;
    const label = on ? `Unstar ${name} (remove from Favorites)` : `Star this ${noun} (add to Favorites)`;
    const tip = on ? 'In your Favorites · click to unstar' : 'Star: add to Favorites';
    return `<button class="ws-iconbtn ws-iconbtn--sm ws-insp__fav${on ? ' is-on' : ''}" type="button" aria-label="${esc(label)}" aria-pressed="${on ? 'true' : 'false'}" data-tip="${esc(tip)}" data-act="fav">${uiIcon(on ? 'star-on' : 'star')}</button>`;
  }

  // ---- depth sections (all fields guarded: Life / Civ add them over time)
  chip(text, tip, cls = '', icon = null) {
    return `<span class="ws-tchip ${cls}" ${tip ? `data-tip="${esc(tip)}"` : ''}>${icon ? uiIcon(icon) : ''}<span>${esc(text)}</span></span>`;
  }
  traitChips(ids) {
    const g = this.game;
    return (ids || [])
      .map((id) => {
        const def = traitDef(g, id) || {};
        const cat = def.category || 'trait';
        const tip = [def.description, modLines(def.mods).map((l) => l.text).join(', ')].filter(Boolean).join(' — ');
        const rare = cat === 'gift' || def.rarity === 'rare' || (typeof def.rarity === 'number' && def.rarity > 0 && def.rarity <= 0.015);
        return this.chip(def.name || prettyId(id), tip, `is-${cat}${rare ? ' is-rare' : ''}`, TRAIT_ICON[cat] || 'sparkle');
      })
      .join('');
  }
  // Vessels and vehicles: the voyage as a route with progress, and the cargo hold.
  craftDepth(v, r = null) {
    const g = this.game;
    const civ = g.civ;
    let html = '';
    const vo = v.voyage;
    // the route follows Fleets' own account: none in port, reversed on the way home
    const hasVoyage = r?.stats ? r.stats.some((s) => /^voyage$/i.test(String(s?.[0]))) : !!vo && v.state !== 'moored';
    // (round 33) a trip that has ended says where it stopped instead of a
    // route bar with the dot part way along
    const stop = this.craftEnded(v) ? safe(() => this.craftStop(v), null, 'craft stop') : null;
    if (stop) {
      const cls = v.def?.cls || v.cls;
      html += `<section class="ws-dsec"><h5>${cls === 'land' ? 'Route' : cls === 'air' || cls === 'space' ? 'Flight' : 'Voyage'}</h5><div class="ws-voyend${stop.home ? ' is-home' : ''}">${uiIcon('check')}<span><b>${esc(stop.line)}</b>${stop.from ? ` <small>${esc(stop.from)}</small>` : ''}</span></div></section>`;
    } else if (vo && hasVoyage) {
      const homeward = v.mission?.phase === 'home' || v.mission?.type === 'home';
      const homeV = civ?.villages?.[v.home];
      const place = (ref) => (ref && typeof ref === 'object' ? ref : civ?.villages?.[ref]);
      const toRef = place(vo.to);
      const a = homeward ? toRef : place(vo.from) || homeV;
      const b = homeward ? homeV || place(vo.from) : toRef;
      const ax = a?.cx ?? a?.x,
        az = a?.cz ?? a?.z,
        bx = b?.cx ?? b?.x,
        bz = b?.cz ?? b?.z;
      let pct = null;
      if (ax != null && bx != null) {
        const total = Math.hypot(bx - ax, bz - az);
        const left = Math.hypot(bx - v.x, bz - v.z);
        if (total > 1) pct = Math.max(0, Math.min(1, 1 - left / total));
      }
      const fromName = homeward ? vo.toName || 'abroad' : vo.fromName || '—';
      const toName = homeward ? homeV?.name || vo.fromName || 'home' : vo.toName || 'open sea';
      html += `<section class="ws-dsec"><h5>${homeward ? 'Homeward' : v.cls === 'land' ? 'Route' : v.cls === 'air' || v.cls === 'space' ? 'Flight' : 'Voyage'}</h5><div class="ws-voyage"><span class="ws-voyage__end">${esc(fromName)}</span><i class="ws-voyage__track">${pct != null ? `<b style="left:${(pct * 100).toFixed(1)}%"></b>` : ''}</i><span class="ws-voyage__end is-to">${esc(toName)}</span></div></section>`;
    }
    const c = v.cargo;
    if (v.def?.capacity || c) {
      const parts = [];
      if (c) {
        const n = (x) => (Array.isArray(x) ? x.length : x);
        if (c.settlers) parts.push(['settlers', `${n(c.settlers)} settlers`]);
        if (c.army) parts.push(['army', `${n(c.army)} soldiers`]);
        for (const k of ['fish', 'food', 'wood', 'stone', 'ore', 'gold', 'goods']) if (c[k] > 0) parts.push([k, `${Math.round(c[k])} ${k}`]);
      }
      const cap = v.def?.capacity ? ` <small>of ${v.def.capacity}</small>` : '';
      html += `<section class="ws-dsec"><h5>Hold${cap}</h5><div class="ws-chips">${parts.length ? parts.map(([k, t]) => this.chip(t, '', 'is-cargo', CARGO_ICON[k] || 'trade')).join('') : `<span class="ws-insp__muted">Empty</span>`}</div></section>`;
    }
    return html;
  }
  unitDepth(u) {
    const g = this.game;
    let html = '';
    const traits = Array.isArray(u.traits) ? u.traits : [];
    // divine blessings set from the editor (units.setUnitFlag)
    const fl = u.flags || {};
    const bless = [
      fl.immortal && this.chip('Immortal', 'Blessed by the gods: no death from age, hunger or wounds', 'is-blessing', 'sparkle'),
      fl.pacifist && this.chip('Pacifist', 'Sworn to peace: never starts a fight', 'is-blessing', 'peace'),
      fl.frozenAge && this.chip('Ageless', 'Time no longer touches them', 'is-blessing', 'night'),
    ].filter(Boolean);
    if (bless.length) html += `<section class="ws-dsec"><h5>Blessings</h5><div class="ws-chips">${bless.join('')}</div></section>`;
    if (traits.length) html += `<section class="ws-dsec"><h5>Traits</h5><div class="ws-chips">${this.traitChips(traits)}</div></section>`;
    const shown = new Set((this.track?.stats || []).map((s) => String(s[0]).toLowerCase()));
    const st = (u.statuses instanceof Map ? [...u.statuses.entries()] : u.statuses && typeof u.statuses === 'object' ? Object.entries(u.statuses) : []).filter(
      ([id]) => !((id === 'exhausted' && shown.has('energy')) || (id === 'starving' && shown.has('hunger'))),
    );
    if (st.length) {
      html += `<section class="ws-dsec"><h5>Conditions</h5><div class="ws-chips">${st
        .map(([id, secs]) => {
          const def = statusDef(g, id) || {};
          const left = Number.isFinite(secs) ? (secs >= YEAR ? `${Math.ceil(secs / YEAR)}y` : `${Math.ceil(secs)}s`) : '';
          return `<span class="ws-tchip is-status" data-st="${esc(id)}" data-tip="${esc(def.description || '')}">${uiIcon(STATUS_ICON[id] || 'info')}<span>${esc(def.name || prettyId(id))}</span>${left ? `<small>${left}</small>` : ''}</span>`;
        })
        .join('')}</div></section>`;
    }
    const eq = u.equipment && typeof u.equipment === 'object' ? u.equipment : null;
    if (eq) {
      const slots = ['weapon', 'armor', 'tool', 'trinket'];
      const worn = slots.filter((x) => eq[x]);
      const empty = slots.length - worn.length;
      html += `<section class="ws-dsec"><h5>Equipment</h5>${worn.length ? '' : '<div class="ws-gearnone">Carries no gear</div>'}<div class="ws-slots">${worn
        .map((slot) => {
          const it = eq[slot];
          const q = String(it.quality || 'common').toLowerCase();
          const mat = it.material ? prettyId(it.material) : '';
          const hist = it.history ? `<em class="ws-slot__hist">${esc(it.history)}</em>` : '';
          return `<div class="ws-slot is-${q}" data-tip="${esc([it.name, mat, prettyId(q), it.power != null ? `power ${it.power}` : ''].filter(Boolean).join(' · '))}"><span class="ws-slot__ico">${uiIcon(SLOT_ICON[it.slot || slot] || 'sparkle')}</span><span class="ws-slot__txt"><b>${esc(it.name || prettyId(it.kind || slot))}</b><small><i class="ws-q"></i>${esc([mat, prettyId(q)].filter(Boolean).join(' · '))}</small>${hist}</span></div>`;
        })
        .join('')}</div>${worn.length && empty ? `<div class="ws-gearnone">${empty} empty slot${empty > 1 ? 's' : ''}</div>` : ''}</section>`;
    }
    const bio = Array.isArray(u.bio) ? u.bio.slice(-10).reverse() : [];
    if (bio.length) {
      html += `<section class="ws-dsec"><h5>Life story</h5><ol class="ws-bio">${bio
        .map((b) => `<li><span class="ws-bio__y">Y${Math.floor((b.t ?? 0) / YEAR) + 1}</span><span class="ws-bio__t">${esc(b.text || '')}</span></li>`)
        .join('')}</ol></section>`;
    }
    return html;
  }
  cultureOf(id) {
    if (!id) return null;
    if (typeof id === 'object') return id;
    const live = safe(() => this.game.civ?.cultureDef?.(id), null);
    if (live) return live;
    const C = this.game.civ?.cultures;
    const found = C instanceof Map ? C.get(id) : Array.isArray(C) ? C.find((c) => c && (c.id === id || c.name === id)) : C?.[id];
    return found || (CULTURES[id] ? { id, name: CULTURES[id].name, traits: CULTURES[id].traits || [] } : { id, name: prettyId(id), traits: [] });
  }
  // People inside or standing in a building (the king in his hall): chips that open their card.
  occupants(b) {
    const U = this.game.units;
    if (!U?.list || b.tx == null) return [];
    const x0 = b.tx - 0.3,
      z0 = b.ty - 0.3,
      x1 = b.tx + (b.w || 1) + 0.3,
      z1 = b.ty + (b.h || 1) + 0.3;
    const cx = (x0 + x1) / 2,
      cz = (z0 + z1) / 2,
      rr = Math.max(x1 - x0, z1 - z0);
    const out = [];
    const take = (u) => {
      if (!u?.alive || u.def?.kind !== 'humanoid' || u.data?.aboard != null) return;
      if (u.x >= x0 && u.x <= x1 && u.z >= z0 && u.z <= z1) out.push(u);
    };
    if (typeof U.forEachNear === 'function') U.forEachNear(cx, cz, rr, (u) => take(u));
    else for (const u of U.list) take(u);
    // someone who just stepped out stays listed a moment, so a chip never
    // vanishes under a finger that is already on its way to it
    const now = performance.now();
    const st = this._occSticky?.b === b ? this._occSticky : (this._occSticky = { b, seen: new Map() });
    for (const u of out) st.seen.set(u, now);
    for (const [u, t] of st.seen) {
      if (now - t > 2500 || !u.alive) st.seen.delete(u);
      else if (!out.includes(u)) out.push(u);
    }
    out.sort((a, b2) => (b2.job === 'king') - (a.job === 'king') || (b2.data?.inside === true) - (a.data?.inside === true) || a.id - b2.id);
    return out;
  }
  occupantsHtml(b) {
    const list = safe(() => this.occupants(b), [], 'occupants') || [];
    if (!list.length) return '';
    const chips = list
      .slice(0, 8)
      .map((u) => {
        const job = JOB[u.job] || (u.age < (u.def?.maturity ?? 0) ? JOB.child : null);
        return `<button class="ws-tchip ws-occ" type="button" data-act="occupant" data-uid="${u.id}" style="--tint:${job?.[1] || '#c9b88a'}" aria-label="Show ${esc(u.name || 'this person')}">${uiIcon(job?.[0] || 'spawn-human')}<span>${esc(u.name || job?.[2] || 'Someone')}</span>${uiIcon('chev-right')}</button>`;
      })
      .join('');
    const more = list.length > 8 ? `<span class="ws-insp__muted">+${list.length - 8} more</span>` : '';
    return `<section class="ws-dsec is-inside"><h5>Inside · ${list.length}</h5><div class="ws-chips">${chips}${more}</div></section>`;
  }
  // The inspector result for one exact creature (Units.inspect picks the one
  // nearest a point, which may be a neighbour standing on the same spot).
  unitResult(u) {
    const U = this.game.units;
    if (!u || typeof U?.inspect !== 'function') return null;
    if (typeof U.forEachNear !== 'function') return safe(() => U.inspect({ x: u.x, z: u.z }), null, 'unit result');
    const own = Object.prototype.hasOwnProperty.call(U, 'forEachNear');
    const prev = U.forEachNear;
    // a creature asleep indoors or aboard a ship is not pickable on the map,
    // but its own card (from Favorites or a list) still opens: hide the flags
    // for the length of this one call
    const d = u.data;
    const keep = d ? { inside: [Object.prototype.hasOwnProperty.call(d, 'inside'), d.inside], aboard: [Object.prototype.hasOwnProperty.call(d, 'aboard'), d.aboard] } : null;
    const hid = u._hid;
    try {
      if (d) {
        d.inside = null;
        d.aboard = null;
      }
      if (hid) u._hid = false;
      U.forEachNear = (x, z, r, fn) => fn(u, 0);
      const res = U.inspect({ x: u.x, z: u.z, tx: Math.floor(u.x), ty: Math.floor(u.z) });
      return res && res.unit === u ? res : null;
    } catch (err) {
      console.warn('[ui] unit result', err);
      return null;
    } finally {
      if (d)
        for (const k of ['inside', 'aboard']) {
          if (keep[k][0]) d[k] = keep[k][1];
          else delete d[k];
        }
      if (hid) u._hid = hid;
      if (own) U.forEachNear = prev;
      else delete U.forEachNear;
    }
  }
  showUnit(u) {
    if (!u || u.alive === false) return;
    const r = this.unitResult(u);
    this.show({ x: u.x, z: u.z });
    let i = this.results.findIndex((o) => o.unit === u);
    if (i < 0 && r) {
      this.results.unshift(r);
      i = 0;
    }
    if (i >= 0) this.focusIndex(i);
  }
  realmDepth(r) {
    const g = this.game;
    const isKingdom = kindOf(r) === 'kingdom';
    const v = isKingdom ? null : r.village || (r.building ? g.civ?.villages?.[r.building.village] : null);
    const k = (typeof r.kingdom === 'object' && r.kingdom) || (v ? kingdomOf(g, v.kingdom) : null);
    if (!k && !v) return '';
    let html = '';
    if (kindOf(r) === 'building' && r.building) html += this.occupantsHtml(r.building);
    if (isKingdom && k.motto && !(r.stats || []).some((s) => /motto/i.test(String(s[0])))) html += `<p class="ws-motto">“${esc(String(k.motto))}”</p>`;
    if (k && !isKingdom) {
      const era = eraOf(g, k);
      // (round 37) with the realm's name already a chip above, the row is
      // its "Era" (a building's card read "REALM · HEARTH ERA", no realm)
      // (round 39) "Realm's era": under a cottage's "Built in · Hearth era"
      // a bare "Era · Modern era" read as a contradiction
      const named = !this._chipNames?.has(String(k.name || '').toLowerCase());
      html += `<section class="ws-dsec"><h5>${named ? 'Realm' : "Realm's era"}</h5><div class="ws-realm__line"><span class="ws-era is-era${era}">${uiIcon(ERA_ICON[era] || 'chronicle')}<span>${esc(eraNames()[era] || '')} era</span></span>${named ? `<span class="ws-realm__of">${esc(String(k.name || ''))}</span>` : ''}</div></section>`;
    }
    if (k && isKingdom) {
      const era = eraOf(g, k);
      const res = researchOf(g, k);
      const nT = k.techs instanceof Set ? k.techs.size : Array.isArray(k.techs) ? k.techs.length : 0;
      const all = techList(g);
      const tot = all.length;
      const knows = (id) => (k.techs instanceof Set ? k.techs.has(id) : Array.isArray(k.techs) ? k.techs.includes(id) : !!k.techs?.[id]);
      // the tech panel's wording: main arts carry the realm between eras, side arts are studied beside them
      const mainAll = all.filter((t) => !t.side);
      const sideAll = all.filter((t) => t.side);
      const artsHtml = sideAll.length
        ? `<span data-tip="Main arts carry the realm from era to era">${uiIcon('chronicle')}${mainAll.filter((t) => knows(t.id)).length} of ${mainAll.length} main arts</span><span data-tip="Side arts (food, medicine, land, city and urban planning) are studied beside the main art">${sideAll.filter((t) => knows(t.id)).length} of ${sideAll.length} side arts</span>`
        : `<span data-tip="Technologies this realm has learned">${uiIcon('chronicle')}${nT}${tot ? ` of ${tot}` : ''} learned</span>`;
      const mastery = k.mastery || 0;
      html += `<section class="ws-dsec"><h5>Learning</h5><div class="ws-realm__era"><span class="ws-era is-era${era}">${uiIcon(ERA_ICON[era] || 'chronicle')}<span>${esc(eraNames()[era] || '')} era</span></span>${
        res ? `<span class="ws-realm__res"><small>Studying ${esc(res.name)}${res.pct != null ? ` · ${Math.round(res.pct * 100)}%` : ''}</small>${res.pct != null ? `<span class="ws-meter"><i style="width:${(res.pct * 100).toFixed(1)}%"></i></span>` : ''}</span>` : `<span class="ws-realm__res"><small>${nT && tot && nT >= tot ? 'Every technology is known' : 'No research under way'}</small></span>`
      }</div><div class="ws-realm__facts">${artsHtml}${mastery > 0 ? `<span data-tip="Mastery: refinements earned after every technology is known. Each level adds 3% to work, harvests and building.">${uiIcon('crown')}Mastery ${mastery}</span>` : ''}</div></section>`;
    }
    const cult = this.cultureOf(v?.culture ?? k?.culture);
    if (cult) {
      const traits = (cult.traits || []).map((t) => this.chip(typeof t === 'string' ? prettyId(t) : t.name || prettyId(t.id), typeof t === 'object' ? t.description : '', 'is-culture', 'banner')).join('');
      // villages list their culture mix as a stat row; here only the traits
      const hasMix = (r.stats || []).some((s) => /^culture$/i.test(String(s[0])));
      if (traits || !hasMix) html += `<section class="ws-dsec"><h5>${hasMix ? 'Culture traits' : 'Culture'}</h5><div class="ws-chips">${hasMix ? '' : this.chip(cult.name || prettyId(cult.id), cult.language ? `Tongue: ${cult.language}` : '', 'is-culture-name', 'chronicle')}${traits}</div></section>`;
    }
    const inv = isKingdom ? k?.inventory || null : null;
    // food is already a meter in the stats above, so stores list the rest
    const src = inv || (v ? { wood: v.wood, stone: v.stone, ore: v.ore, gold: v.gold } : null);
    if (src) {
      const cells = Object.entries(INV)
        .filter(([key]) => src[key] != null)
        .map(([key, [icon, label]]) => `<span class="ws-inv" data-tip="${label}">${uiIcon(icon)}<b>${fmtNum(src[key])}</b><small>${label}</small></span>`)
        .join('');
      if (cells) html += `<section class="ws-dsec"><h5>${inv ? 'Realm treasury' : 'Village stores'}</h5><div class="ws-invgrid">${cells}</div></section>`;
      if (isKingdom && k) {
        const n = k.techs instanceof Set ? k.techs.size : Array.isArray(k.techs) ? k.techs.length : 0;
        if (n) html += `<section class="ws-dsec"><h5>Latest discoveries</h5><div class="ws-chips">${[...(k.techs instanceof Set ? k.techs : k.techs || [])].slice(-6).map((id) => this.chip(techDef(g, id)?.name || prettyId(id), techDef(g, id)?.description || '', 'is-tech', 'good')).join('')}</div></section>`;
      }
    }
    const ruler = k && isKingdom ? g.units?.byId?.get?.(k.ruler) : null;
    if (ruler && Array.isArray(ruler.traits) && ruler.traits.length) {
      html += `<section class="ws-dsec"><h5>Ruler · ${esc(ruler.name || k.rulerName || '')}</h5><div class="ws-chips">${this.traitChips(ruler.traits)}</div></section>`;
    }
    return html;
  }

  signature() {
    const r = this.track;
    const u = r?.unit;
    const st = u?.statuses instanceof Map ? [...u.statuses.keys()] : u?.statuses ? Object.keys(u.statuses) : null;
    const eq = u?.equipment ? Object.values(u.equipment).map((i) => i?.name || i?.id || 0) : null;
    const k = typeof r?.kingdom === 'object' ? r.kingdom : null;
    const keys = (r?.stats || []).map((s) => s?.[0]);
    return r ? JSON.stringify([r.title, r.subtitle, keys, u?.alive, this.game.cameraRig.follow === u, this.results.map((o) => o.title), u?.job, u?.traits, st, eq, u?.level, u?.bio?.length, this.isFav(favOf(r)), u?.flags, u?.name, k ? [k.motto, k.color, k.name, k.banner?.symbol, k.banner?.field] : null, k?.era, k?.researching, k?.techs?.size, !!(u || r.building) && !!this.portraits.get(u || r.building), this.isCompact(), isPhone(), kindOf(r) === 'building' && r.building ? safe(() => this.occupants(r.building).map((o) => o.id).join(','), '') : '']) : '';
  }
  valueSignature() {
    const r = this.track;
    const u = r?.unit;
    const st = u?.statuses instanceof Map ? [...u.statuses.values()].map((v) => Math.ceil(v)) : null;
    return r ? JSON.stringify([r.stats, st]) : '';
  }
  // Update live values in place (no innerHTML rewrite: taps and popovers survive).
  patchValues() {
    const r = this.track;
    if (!r) return;
    for (const s of r.stats || []) {
      if (!Array.isArray(s) || s.length < 2) continue;
      const cell = this.el.querySelector(`.ws-cell[data-k="${CSS.escape(String(s[0]))}"]`);
      if (!cell) continue;
      let v = s[1];
      if (typeof v === 'string' && /^[a-z]/.test(v)) v = v[0].toUpperCase() + v.slice(1);
      const m = this.meter(v);
      const shown = m != null && /\(\s*[\d.]+%\s*\)\s*$/.test(String(v)) ? String(v).replace(/\s*\(\s*[\d.]+%\s*\)\s*$/, '') : String(v);
      const ve = cell.querySelector('.ws-cell__v');
      if (ve && ve.textContent !== shown) ve.textContent = shown;
      const bar = cell.querySelector('.ws-meter i');
      if (bar && m != null) bar.style.width = (m * 100).toFixed(1) + '%';
    }
    const u = r.unit;
    if (u?.statuses instanceof Map)
      for (const [id, secs] of u.statuses) {
        const sm = this.el.querySelector(`.ws-tchip[data-st="${CSS.escape(id)}"] small`);
        if (sm && Number.isFinite(secs)) sm.textContent = secs >= YEAR ? `${Math.ceil(secs / YEAR)}y` : `${Math.ceil(secs)}s`;
      }
    const fe = this.el.querySelector('[data-fact]');
    if (fe) {
      const t = this.factLine(r);
      if (fe.textContent !== t) fe.textContent = t;
    }
    this._vsig = this.valueSignature();
  }
  // (round 27) One line of facts for the phone peek: "Resting · Ruler ·
  // 150/150" for a creature, "Built 72% · 1 builder" for a building site.
  factLine(r) {
    if (!r) return '';
    const row = (key) => {
      const s = (r.stats || []).find((x) => Array.isArray(x) && String(x[0]).toLowerCase() === key);
      return s ? String(s[1]) : '';
    };
    const cap = (t) => (t ? t[0].toUpperCase() + t.slice(1) : t);
    const hp = (t) => t.replace(/\s*\/\s*/, '/');
    const k = kindOf(r);
    const parts = [];
    if (r.unit) {
      const u = r.unit;
      // (round 29) the job is the kind line right above, so the fact line
      // does not repeat it ("FARMER / Celian / Having lunch · Farmer · 40/40")
      parts.push(cap(row('doing')));
      const h = hp(row('health'));
      parts.push(h ? `${h} HP` : '');
    } else if (k === 'building' && r.building?.alive && !isCraft(r) && (r.building.constructing || r.building.upgrading)) {
      const b = r.building;
      const site = !!b.constructing;
      const pct = Math.round(Math.max(0, Math.min(1, site ? b.progress ?? 0 : b.upgradeProgress ?? 0)) * 100);
      const m = /^(\d+)/.exec(row('builders'));
      const n = m ? +m[1] : 0;
      parts.push(`${site ? 'Built' : 'Upgraded'} ${pct}%`, n ? `${n} builder${n === 1 ? '' : 's'}` : 'No builders yet');
    } else if (k === 'plot') parts.push(row('status'), row('next') ? `Next: ${row('next')}` : '');
    else if (k === 'building') parts.push(row('status').replace(/\s*\(.*\)$/, ''), row('level') ? `Level ${row('level').replace(/\s*\/\s*/, '/')}` : '', hp(row('health')));
    else if (isCraft(r) || k === 'vessel' || k === 'vehicle') parts.push(cap(row('doing')), row('health') ? `${hp(row('health'))} HP` : '');
    else if (k === 'village') parts.push(row('population') ? `Population ${row('population')}` : '');
    return parts.filter(Boolean).join(' · ');
  }
  // No structural re-render while a finger/pointer is down in the panel or a popover is open on it.
  frozen() {
    const pop = this.ui.popover;
    if (this._ptr || !!(pop?.target && pop.el.classList.contains('is-shown') && this.el.contains(pop.target))) return true;
    // nor while the mouse rests on one of its buttons (the Heritage switch, Follow…),
    // so a click always lands on the button the player aimed at, nor while a
    // keyboard user has focus on one
    const hov = this.el.matches(':hover') && this.el.querySelector('button:hover, [role="switch"]:hover, input:hover');
    const ae = document.activeElement;
    const kbd = ae && ae !== this.el && this.el.contains(ae) && safe(() => ae.matches(':focus-visible'), false);
    return !!(hov || kbd);
  }

  /** The person or craft the F key / Follow button would follow, or null. */
  followTarget() {
    const u = this.track?.unit || (isCraft(this.track) ? this.track.vessel || this.track.building : null);
    if (!u || u.alive === false || u.state === 'sinking') return null;
    return u;
  }

  toggleFollow() {
    const u = this.followTarget();
    if (!u) return;
    const rig = this.game.cameraRig;
    if (rig.follow === u) rig.follow = null;
    else {
      rig.follow = u;
      rig.goal.dist = Math.min(rig.goal.dist, 34);
    }
    this.render();
  }

  focusCamera() {
    const r = this.track;
    const o = r?.unit || r?.building || r?.plotOf || r?.village;
    const x = o?.x ?? o?.cx ?? r?.x ?? this.hit?.x,
      z = o?.z ?? o?.cz ?? r?.z ?? this.hit?.z;
    if (x != null) this.game.focus(x, z, Math.min(this.game.cameraRig.goal.dist, 40));
  }

  isCompact() {
    return matchMedia('(max-width: 720px), (max-height: 500px)').matches;
  }

  // ---- phone bottom sheet: drag the grip / header between peek and full
  bindSheet() {
    let start = null;
    this.el.addEventListener('pointerdown', (e) => {
      if (!isPhone() || !e.target.closest('.ws-insp__grab, .ws-insp__head') || e.target.closest('button')) return;
      start = { y: e.clientY, h: this.el.getBoundingClientRect().height, moved: false };
      this.el.setPointerCapture?.(e.pointerId);
      this.el.classList.add('is-dragging');
    });
    this.el.addEventListener('pointermove', (e) => {
      if (!start) return;
      const dy = e.clientY - start.y;
      if (Math.abs(dy) > 4) start.moved = true;
      const h = Math.max(110, Math.min(innerHeight * 0.74, start.h - dy));
      this.el.style.height = h + 'px';
    });
    const end = (e) => {
      if (!start) return;
      const dy = e.clientY - start.y;
      this.el.classList.remove('is-dragging');
      this.el.style.height = '';
      // three snap points: peek, half (default) and full
      const order = ['peek', false, true];
      const cur = order.indexOf(this.expanded);
      if (!start.moved) this.setExpanded(this.expanded === true ? false : true);
      else if (dy > 90 && this.expanded === 'peek') this.close();
      else this.setExpanded(order[Math.max(0, Math.min(2, cur + (dy < -30 ? 1 : dy > 30 ? -1 : 0)))]);
      start = null;
    };
    this.el.addEventListener('pointerup', end);
    this.el.addEventListener('pointercancel', end);
  }
  setExpanded(x) {
    this.expanded = x;
    this.el.classList.toggle('is-expanded', x === true);
    this.el.classList.toggle('is-peek', x === 'peek');
  }
  // Phones: slide the view so the inspected subject sits above the sheet.
  frameAboveSheet() {
    const r = this.track;
    const o = r?.unit || r?.building;
    const rig = this.game.cameraRig;
    if (!o || o.x == null || rig.follow) return;
    const d = rig.goal.dist * (this.expanded === "peek" ? 0.13 : 0.24);
    this.game.focus(o.x + Math.sin(rig.goal.yaw) * d, o.z + Math.cos(rig.goal.yaw) * d);
  }

  editTarget(r) {
    if (!r) return null;
    if (r.unit) return r.unit;
    if (kindOf(r) === 'kingdom') return typeof r.kingdom === 'object' ? r.kingdom : null;
    return r.village || this.game.civ?.villages?.[r.building?.village] || null;
  }
  stopEdit() {
    if (!this.editing) return;
    this.editing = null;
    this._sig = '';
    this.render();
  }
  // portrait arrived while editing: drop it into the header, leave the card alone
  patchPortrait(url) {
    const b = this.el.querySelector('.ws-insp__badge');
    if (!b || b.querySelector('.ws-insp__portrait')) return;
    const img = document.createElement('img');
    img.className = 'ws-insp__portrait';
    img.src = url;
    img.alt = '';
    const svg = b.querySelector(':scope > svg');
    b.classList.add('has-portrait');
    if (svg) {
      const glyph = document.createElement('span');
      glyph.className = 'ws-insp__glyph';
      svg.replaceWith(img);
      glyph.append(svg);
      img.after(glyph);
    } else b.prepend(img);
  }
  // After an edit (or its Undo): re-query the subject and refresh the header in
  // place (title, subtitle such as "banner of Maroon", crest, banner badge),
  // leaving the edit card untouched.
  patchHeader() {
    const r0 = this.track;
    if (!r0 || !this.hit) return;
    const k0 = kindOf(r0);
    const tgt = this.editTarget(r0);
    const list = safe(() => this.collect(this.hit), null) || [];
    const r = list.find((o) => kindOf(o) === k0 && (r0.unit ? o.unit === r0.unit : r0.building ? o.building === r0.building : this.editTarget(o) === tgt));
    if (!r) return;
    this.results = list;
    this.index = list.indexOf(r);
    this.track = r;
    const h = this.el.querySelector('.ws-insp__title');
    if (h && h.firstChild) h.firstChild.textContent = this.titleOf(r) || '';
    if (h) this.sizeTitle(h, this.titleOf(r));
    const sub = this.el.querySelector('.ws-insp__sub span');
    if (sub && r.subtitle) sub.textContent = this.subText(r);
    const tint = this.kingdomTint(r);
    if (tint) this.el.querySelectorAll('.ws-insp__head .ws-crest, .ws-insp__kdot').forEach((i) => i.style.setProperty('--k', tint));
    const kObj = kindOf(r) === 'kingdom' && typeof r.kingdom === 'object' ? r.kingdom : null;
    const hb = kObj?.banner && this.el.querySelector('.ws-insp__badge.has-banner .ws-insp__portrait');
    if (hb) hb.src = bannerURL(kObj.banner, kObj.color, 72);
    const pin = this.pin?.querySelector('.ws-pin__label');
    if (pin) pin.textContent = this.titleOf(r) || '';
    this._sig = this.signature();
  }
  // A named vessel or vehicle shows its kind in the label above, so the title
  // drops it: "Old Wain of Briargate (ox cart)" -> "Old Wain of Briargate".
  titleOf(r) {
    const c = isCraft(r) ? r.vessel || r.building : null;
    const t = String(r?.title || '');
    if (!c?.def?.name) return t;
    const kind = c.def.name;
    const esc2 = kind.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const t1 = t.replace(new RegExp(`\\s*\\(${esc2}\\)\\s*$`, 'i'), '');
    // (round 29) an unnamed craft whose title already starts with its kind
    // drops the repeat too: "Truck of Elderley (truck)" -> "Truck of Elderley"
    if (!c.name) return new RegExp(`^${esc2}\\b`, 'i').test(t1) ? t1 : t;
    // "Tank of Ruareva" keeps its noun: the kind leaves only a name that stands alone
    const t2 = t1.replace(new RegExp(`^${esc2}\\s+`, 'i'), '');
    return (/^(of|from|at|in|on|the)\b/i.test(t2) ? t1 : t2) || t;
  }
  // subtitle with a custom realm colour named plainly ("banner of deep teal")
  subText(r) {
    const k = typeof r.kingdom === 'object' && r.kingdom ? r.kingdom : null;
    // carts and caravans rest in a village; only ships lie in port
    const c = isCraft(r) ? r.vessel || r.building : null;
    let text = k ? realmColourText(r.subtitle, k.color) : String(r.subtitle || '');
    if (c && c.cls === 'land') text = text.replace(' · in port at ', ' · resting at ');
    // each fact once: drop parts the chips or the route already show
    const chips = this._chipNames || new Set();
    const route = this._routeNames || new Set();
    const parts = text.split(' · ').filter((seg) => {
      const low = seg.trim().toLowerCase();
      if (chips.has(low)) return false;
      const m = low.match(/^(?:returning to|bound for)\s+(.+)$/);
      if (m && route.has(m[1])) return false;
      return true;
    });
    return parts.join(' · ');
  }
  // long names step down a size instead of breaking mid-word
  sizeTitle(h, title) {
    // (two lines at most; the full name is in the tooltip)
    if (title && h.title !== String(title)) h.title = String(title);
    const n = String(title || '').length;
    h.classList.toggle('is-long', n > 16 && n <= 24);
    h.classList.toggle('is-vlong', n > 24);
    h.classList.remove('is-xlong');
    // (round 31) never cut a name that fits the card: when a word would break
    // or a third line would be clamped, step the size down
    this.fitTitle(h);
    requestAnimationFrame(() => this.fitTitle(h));
  }
  fitTitle(h) {
    if (!h?.isConnected || !(h.clientWidth > 0)) return;
    const steps = ['', 'is-long', 'is-vlong', 'is-xlong'];
    let i = h.classList.contains('is-xlong') ? 3 : h.classList.contains('is-vlong') ? 2 : h.classList.contains('is-long') ? 1 : 0;
    h.style.overflowWrap = 'normal';
    const over = () => h.scrollWidth > h.clientWidth + 1 || h.scrollHeight > h.clientHeight + 1;
    while (i < 3 && over()) {
      if (steps[i]) h.classList.remove(steps[i]);
      h.classList.add(steps[++i]);
    }
    h.style.overflowWrap = '';
  }
  // after a rename: update the header without touching the edit card
  patchTitle(text) {
    // a village edited from one of its buildings keeps the building's title
    if (kindOf(this.track) === 'building') return;
    const h = this.el.querySelector('.ws-insp__title');
    if (h && h.firstChild) h.firstChild.textContent = text;
    this.pin.querySelector('.ws-pin__label').textContent = text;
  }

  // Re-query the tracked entity so stats stay live.
  refresh() {
    const r = this.track;
    if (!r) return;
    if (this.editing) {
      // never rebuild the card under the player; leave edit mode only if the subject is gone
      if (this.editing.alive === false) this.stopEdit();
      return;
    }
    const u = r.unit,
      b = r.building || r.plotOf;
    let at = this.hit;
    if (u) at = { x: u.x, z: u.z, tx: Math.floor(u.x), ty: Math.floor(u.z) };
    else if (b && b.x != null) at = { x: b.x, z: b.z, tx: Math.floor(b.x), ty: Math.floor(b.z) };
    const list = this.collect(at);
    let idx = list.findIndex((o) => (u && o.unit === u) || (b && o.building === b) || (!u && !b && kindOf(o) === kindOf(r) && o.title === r.title));
    // (round 23) a house pulled down by urban renewal: the card stays on its
    // cleared plot and moves on to the new building when its site is laid out,
    // instead of jumping to whatever else is there
    if (idx < 0 && b?.gone && !isCraft(r)) {
      const nb = this.successorOf(b);
      if (nb) {
        const l2 = this.collect({ x: nb.x, z: nb.z, tx: Math.floor(nb.x), ty: Math.floor(nb.z) });
        const i2 = l2.findIndex((o) => o.building === nb);
        if (i2 >= 0) {
          this.hit = { x: nb.x, z: nb.z, tx: Math.floor(nb.x), ty: Math.floor(nb.z) };
          this.results = l2;
          this.index = i2;
          this.track = l2[i2];
          this.render();
          return;
        }
      }
      // (round 25) until then the card is the cleared plot itself, never the
      // pulled-down house with its old health and housing
      const vv = this.game.civ?.villages?.[b.village];
      if (!r.plotOf || (vv?.renewPend?.home === b.id ? b.id : null) !== r.pendFor) {
        const plot = this.plotResult(b, vv);
        this.results = [plot, ...list.filter((o) => kindOf(o) !== 'building' || o.building !== b)];
        this.index = 0;
        this.track = plot;
        this._scrollTop = 0;
        this.applySelection();
        this.render();
      }
      return;
    }
    if (idx < 0 && u && u.alive !== false) {
      const own = this.unitResult(u);
      if (own) {
        list.unshift(own);
        idx = 0;
      }
    }
    if (idx < 0) {
      if (isCraft(r)) {
        if (!this._deadShown) {
          this._deadShown = true;
          const c = r.vessel || r.building;
          if (this.game.cameraRig.follow === b || this.game.cameraRig.follow === c) this.game.cameraRig.follow = null;
          this.render();
          // (round 31) the car is gone from view: say where it went
          if (this.craftEnded(c)) {
            const name = String(this.titleOf(r) || '').trim() || 'The vehicle';
            // (round 33) where it stopped: "… is back home in Sulsun"
            const st = ENDED_TOAST[c.endedWhy] ? null : safe(() => this.craftStop(c), null);
            safe(() => this.ui.toast(`${name} ${st?.toast || arrivedToast(c)}`, 2200));
          }
        }
        return;
      }
      if (u) {
        if (u.alive === false && !this._deadShown) {
          this._deadShown = true;
          this.render();
        }
        return;
      }
      idx = 0;
    }
    // (round 37) the building first tapped stays a chip on this person's card (noteHere)
    const hb = this._hereB;
    if (u && hb && hb.unit === u && hb.r.building?.alive !== false && !hb.r.building?.gone && !list.some((o) => o.building === hb.r.building)) list.splice(idx + 1, 0, hb.r);
    this._deadShown = false;
    this.results = list;
    this.index = idx;
    this.track = list[idx];
    if (u) this.hit = at;
    if (this.signature() !== this._sig) {
      if (this.frozen()) this._pending = true;
      else {
        this._pending = false;
        this.render();
      }
    } else if (this.valueSignature() !== this._vsig) this.patchValues();
  }

  // Screen-space pin over the selection: visible through canopy and hills.
  updatePin() {
    const ref = this.game.selected?.ref;
    const pin = this.pin;
    if (!this.open || !ref || ref.alive === false || ref.x == null || this.ui.root.classList.contains('is-photo')) {
      pin.classList.remove('is-shown');
      return;
    }
    const W = this.game.world;
    const kind = this.game.selected.kind;
    // (round 27) a creature's or craft's pin sits just over its head (the old
    // fixed 1.6 floated far above a half-size person at the closest zoom),
    // and never less than ~14 px above its feet
    const y0 = ref.y ?? W.surfaceAt(ref.x, ref.z);
    let y;
    const cam = this.game.cameraRig.camera;
    const d = Math.max(0.5, cam.position.distanceTo(this._v.set(ref.x, y0, ref.z)));
    const px = (2 * d * Math.tan((cam.fov * Math.PI) / 360)) / Math.max(1, innerHeight);
    // (round 31) a building's pin sits on its roof plus about 12 px, like a
    // vehicle's (a fixed 3.2 floated ~120 px over a one-tile hut at 22)
    if (kind === 'building') y = y0 + Math.max(roofOf(ref) + 12 * px, 18 * px);
    else {
      const bh = this.game.picker?.bodyHeight ? this.game.picker.bodyHeight(ref) : 0.18;
      // (round 29) over a craft: its roof (the picker's body height runs low
      // for a box truck, hence 1.6x) plus about 12 px; 2.3 x the body height
      // floated ~90 px over a truck at the closest zoom
      // (round 31) and a creature's pin clears its head by ~5 px more (its
      // pointer covered a followed person's head at 2.5 on phones)
      // (round 39) a person is drawn about 3 times the picker's body
      // height, hat included (a ruler's crown reaches a little higher):
      // at 2.3 the caret still sat on a followed farmer's straw hat at 2.5 on
      // phone portrait
      const top = bh * (ref.job === 'king' ? 3.7 : 3.2);
      y = kind === 'vessel' ? y0 + Math.max(bh * 1.6 + 12 * px, 14 * px) : y0 + Math.max(top + 5 * px, 19 * px);
    }
    const v = this._v.set(ref.x, y, ref.z).project(this.game.cameraRig.camera);
    if (v.z > 1 || v.z < -1) {
      pin.classList.remove('is-shown');
      return;
    }
    const x = Math.max(16, Math.min(innerWidth - 16, (v.x * 0.5 + 0.5) * innerWidth));
    const sy = Math.max(70, Math.min(innerHeight - 40, (-v.y * 0.5 + 0.5) * innerHeight));
    // keep the pin out of every HUD panel (top bar, dock, overview, map, ...)
    const now = performance.now();
    if (!this._hudRects || now - this._hudT > 500) {
      this._hudT = now;
      this._hudRects = [...this.ui.root.querySelectorAll('.ws-brand, .ws-clock, .ws-stats, .ws-agechip, .ws-dock__panel, .ws-brush.is-shown, .ws-overview, .ws-mapwrap:not(.is-off), .ws-insp.is-open, .ws-side.is-open, .ws-campad, .ws-feed__item')]
        .map((e) => e.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0);
    }
    const over = (b) => this._hudRects.some((r) => b.l < r.right && b.r > r.left && b.t < r.bottom && b.b > r.top);
    // (round 39) only the marker itself under a panel hides the pin: a
    // selected bus's whole pin went whenever its name tag touched the age
    // chip, a news line or the card, so at 47 and 9 tiles it showed none.
    // The name tag now moves aside, clear of the panel, or gives way to the
    // marker alone.
    if (over({ l: x - 8, r: x + 8, t: sy - 18, b: sy + 2 })) {
      pin.classList.remove('is-shown');
      return;
    }
    // a followed or hidden creature keeps its name tag; otherwise show the marker only
    // (round 37: a selected vehicle keeps its name tag too: at 26-30 tiles a
    // selected bus was a 12 px ring among its loop's stop rings)
    let label = this.game.cameraRig.follow === ref || kind === 'building' || kind === 'vessel';
    const lab = pin.firstChild;
    const lw = lab.offsetWidth || 60;
    const half = Math.max(10, lw / 2) + 4;
    let dx = 0,
      dy = 0;
    if (label) {
      const tagAt = (o, v = 0) => ({ l: x + o - half, r: x + o + half, t: sy - 42 + v, b: sy - 15 + v });
      if (over(tagAt(0))) {
        label = false;
        // (round 43) or beside the marker, level with it: a selected bus
        // under the age chip or a news card lost its name tag and showed a
        // bare caret among its route's stop names (E07c)
        const side = half + 10;
        for (const [o, v] of [
          [half, 0],
          [-half, 0],
          [2 * half, 0],
          [-2 * half, 0],
          [side, 24],
          [-side, 24],
        ])
          if (x + o - half > 8 && x + o + half < innerWidth - 8 && !over(tagAt(o, v))) {
            dx = o;
            dy = v;
            label = true;
            break;
          }
      }
    }
    pin.style.transform = `translate(${x.toFixed(1)}px, ${sy.toFixed(1)}px)`;
    const shift = Math.max(8, Math.min(innerWidth - 8 - lw, x + dx - lw / 2)) - (x - lw / 2);
    lab.style.transform = `translate(calc(-50% + ${shift.toFixed(0)}px), ${dy}px)`;
    pin.classList.add('is-shown');
    pin.classList.toggle('has-label', label);
  }

  update(dt) {
    if (!this.open) return;
    this.updatePin();
    // (round 25) a building pulled down under the card is answered on the next
    // frame, not at the next timed refresh
    const tb = this.track?.building;
    if (tb && tb.gone && !isCraft(this.track) && !this.editing) this._t = 0;
    this._t -= dt;
    if (this._t <= 0) {
      this._t = 0.35;
      safe(() => this.refresh(), null, 'inspector refresh');
    }
  }
}
