import { SEA_LEVEL, TILE } from '../../world/constants.js';
import { mulberry32 } from '../../core/Random.js';
import { WaterNav, pathLength } from './nav.js';
import { KINDS, AIR_KINDS, SEA_KINDS, SERVICE_KINDS, shipName, craftName, cargoText } from './kinds.js';
import { missions } from './missions.js';
import { land } from './land.js';
import { war } from './war.js';
import { air } from './air.js';
import { modern } from './modern.js';
import { traffic } from './traffic.js';
import { town } from './town.js';
import { hullR, hullHalf, segDist, HULL_GAP, PIER, BERTH, pierEnd, DEEP_WATER } from './hull.js';
import { geoDist, geoWrapOn } from '../../world/geo.js';
import { seaIceOf, freezeLevel, NAV_PAD, LEVEL_MAX } from '../../world/seaIce.js';
import { VEHICLE, PICK_PX } from '../../core/scale.js';

const _SD = { x: 0, z: 0 };

const YEAR = 30; // == YEAR_SECONDS
const FAR_ROAD = 90; // overview at the coarsest step: ships beyond this update every fourth tick (Life's FAR8_DIST)
// overview: road vehicles beyond this update at the far rate, as every person
// in the overview does (Life's OVERVIEW_DIST schedule); round 25 measured 90
// here, which on a Medium map held nearly every vehicle on the move
const OV_ROAD = 24;
// land vehicle groups for the shares of the world's land limit (landRoom)
const LAND_GROUP = { train: 'rail', maglev: 'rail', ambulance: 'aid', fireengine: 'aid', bus: 'transit', tram: 'transit', tractor: 'transit' };
const ROT_DIR = [
  [0, 1],
  [1, 0],
  [0, -1],
  [-1, 0],
];

// Fleets: every vehicle in the world, on water and on land (docs/TECH-UNLOCKS.md).
// Simulation only (no three.js): src/render/fleet/FleetRenderer.js draws it.
//
// PUBLIC CONTRACT (game.fleet)
//   requestVoyage({kind, kingdom, from, to, cargo}) -> vessel | null
//       kind: 'fishing'|'cog'|'transport'|'galley'|'explorer'|'carrack'
//       from: harbour id (a docks building id; a village id also works)
//       to:   harbour id | {x, z} (a land site for settlers or armies, or a
//             point at sea). cargo: {gold, food, wood, stone, ore, settlers, army, ...}
//       A transport sent beyond its range sails as an exploration ship
//       (Astronomy) or a carrack (Navigation); refused otherwise
//       (fleet.lastRefusal says why).
//   events 'fleet:launched' {vessel, kind, kingdom}
//          'fleet:arrived'  {vessel, id, kind, kingdom, from, to, cargo, x, z, landing}
//              x, z: where the cargo is delivered (a land point for settlers
//              and armies, else the harbour). Civ applies the cargo when it
//              listens (civ._onFleetArrived); otherwise Fleets applies a
//              default (goods to the harbour town, settlers found a village).
//          'fleet:lost'     {vessel, id, kind, kingdom, cargo, cause, x, z}
//          'fleet:ended'    {vehicle, id, kind, kingdom, why, x, z}  a land
//              vehicle that finished its trip and went out of service (round
//              31: v.endedTrip = true, v.endedWhy = why; never for a wreck)
//          'fleet:delivered' {vehicle, kind, kingdom, from, to, cargo}  (carts, caravans, fish)
//   vehicles() -> live vehicles (vessels and land vehicles), count(kingdom?, kind?)
//   harbours(kingdomId) -> [{id, building, village, kingdom, level, harbour, x, z, berth, water}]
//   requestCart({kingdom, from: villageId, to: villageId, cargo}) -> cart | null
//   requestCaravan({kingdom, from: villageId, to: villageId}) -> caravan | null
//   nav (WaterNav), lanes() (trade routes for the renderer), debris, stones
//   inspect(hit), stats(), tick(step), reset()
//   auto = {fishing, trade, colonize, naval, explore, carts, caravans, siege}:
//       the self-driven scheduler for each family (Civ may switch any off when
//       it takes the decision). Sea trade and colonies step aside on their own
//       when Civ makes those decisions (civ._fleetDecisions).
// Vehicle fields read by the renderer: id, kind, cls, kingdom, x, z, px, pz,
//   heading, ph, speed, state, hp, maxHp, sink (0..1), burning (0..1), anim
//   {row, wheel, arm, fill, furl, oar, walk, cargoType}, alive.
// World Laws honoured: fleetSailing, fleetNaval, fleetColonize, worldWrap.
// Round world (docs/ROUND-WORLD.md): on the whole-Earth World Map with the
// setting on, routes cross the Atlantic seam (nav.js) and a vessel that sails
// off one edge comes back on at the other (_wrapVessel); positions stay on
// the map while the route being followed runs on continuously. Distances
// between places are measured the short way round (dist()). Every crossing
// is logged in fleet.crossings and announced as 'fleet:crossed'
// {vessel, id, kind, kingdom, x, z, dir: 'east'|'west'}.
export class Fleet {
  constructor(game) {
    this.game = game;
    this.world = game.world;
    this.list = [];
    this.byId = new Map();
    this.debris = [];
    this.stones = [];
    this.shots = [];
    this.auto = { fishing: true, trade: true, colonize: true, naval: true, explore: true, carts: true, caravans: true, siege: true };
    this.version = 0;
    this._init();
    game.events.on('world:height', (r) => {
      this.nav?.markDirty(r);
      this._heightDirty = true;
    });
    // (ice painted on the water or thawed off it, and the seasons' ice, reach
    // the ships through the shared sea-ice keys: _iceCheck)
    game.events.on('laws', ({ key }) => this._onLaw(key));
    this._wrapDamage();
  }

  _init() {
    const w = this.world;
    // which water tiles are frozen over: the ice the water shader draws, from
    // the same per-tile keys and freeze level (src/world/seaIce.js), with a
    // small pad so a keel keeps clear of the sheet's ragged edge
    this.seaIce = seaIceOf(this.game);
    this.seaIce.invalidate();
    this._ice = new Uint8Array(w.w * w.h);
    this._iceVer = -1;
    this._iceLevel = NaN;
    this._iceCand = null;
    this._iceMask();
    this.nav = new WaterNav(w, 4, this._ice);
    this.rng = mulberry32(((this.game.params?.seed ?? 1) * 7919 + 101) >>> 0);
    this._nextId = 1;
    this._timers = { sched: 0.5, war: 0, hazard: 0, land: 1, siege: 0.3, debris: 0, ice: 0 };
    this.firsts = new Set();
    this.charts = new Map(); // kingdom -> Set of charted cells
    this._berths = new Map();
    this.blockades = new Map(); // harbour building id -> until
    this._navWait = 0;
    this.crossings = { n: 0, log: [] }; // ships across the Atlantic seam (Round world)
    this.lastRefusal = '';
    this.totals = { launched: 0, sunk: 0, colonies: 0, trades: 0, catches: 0, hauls: 0, caravans: 0, stones: 0 };
    this._hash = new Map();
    const area = (w.w * w.h) / (256 * 256);
    // budgets: vessels and land vehicles in the whole world (scaled with the
    // map; MORE: the smaller world scale holds more of them, docs/WORLD-SCALE.md)
    const MORE = 1.7;
    this.budget = {
      sea: Math.round(Math.min(220, 70 * Math.pow(area, 0.6)) * MORE), // ships (fishing boats apart)
      fishing: Math.round(Math.min(200, 60 * Math.pow(area, 0.6)) * MORE),
      land: Math.round(Math.min(120, 36 * Math.pow(area, 0.55)) * MORE),
      debris: 240,
      air: Math.round(Math.min(60, 18 * Math.pow(area, 0.5))), // aircraft and rockets (air.js)
      traffic: Math.round(Math.min(300, 110 * Math.pow(area, 0.5))), // cars in town streets (traffic.js)
    };
    this.air = []; // aircraft and rockets in flight (air.js)
    this.orbit = []; // satellites and stations circling the world
    this.traffic = []; // cars in the streets of Modern towns (traffic.js)
  }

  reset() {
    // nobody is left aboard a ship that no longer exists
    for (const v of this.list) if (v.alive && v.cls === 'sea') this.disembarkAll(v);
    // (a street car's handle, followed or on a card, sees it has gone)
    for (const c of this.traffic || []) c.gone = true;
    this.list.length = 0;
    this.byId.clear();
    this.debris.length = 0;
    this.stones.length = 0;
    this.shots.length = 0;
    this._init();
    this.version++;
  }

  // ------------------------------------------------------------------ helpers
  law(key, def = true) {
    const v = this.game.laws?.[key];
    return v == null ? def : v;
  }
  hasTech(kid, id) {
    return !!this.game.civ?.hasTech?.(kid, id);
  }
  // May a realm build this kind: its art learned and (for the modern kinds
  // that carry one) its era reached.
  canUse(kid, kind) {
    const d = KINDS[kind] || AIR_KINDS[kind];
    if (!d || !this.hasTech(kid, d.tech)) return false;
    return !d.era || (this.kingdom(kid)?.era ?? 0) >= d.era;
  }
  kingdom(kid) {
    return this.game.civ?.kingdoms?.[kid] || null;
  }
  kname(kid) {
    const k = this.kingdom(kid);
    if (!k) return 'a lost realm';
    const n = k.name || 'Kingdom';
    return k.plain || /^the /i.test(n) ? n : 'the ' + n; // real realms (World Map) carry plain names
  }
  atWar(a, b) {
    return a !== b && a >= 0 && b >= 0 && !!this.game.civ?.atWar?.(a, b);
  }
  // Distance between two places (the short way round a Round world)
  dist(ax, az, bx, bz) {
    return geoDist(this.world, ax, az, bx, bz);
  }
  // Chronicle: through the civ chronicle when present (de-duplicated by key).
  note(text, kind = 'info', pos = null, key = null, cooldown = 45) {
    const civ = this.game.civ;
    if (civ?._note) return civ._note(text, kind, pos, key, cooldown);
    this.game.notify?.(text, kind, pos);
    return true;
  }
  history(text, kind = 'info', pos = null) {
    const civ = this.game.civ;
    if (civ?._history) civ._history(text, kind, pos);
  }
  // A realm's first use of a vehicle kind is announced once.
  first(kid, kind, pos) {
    const key = kid + '|' + kind;
    if (this.firsts.has(key)) return;
    this.firsts.add(key);
    const k = this.kingdom(kid);
    if (!k) return;
    const what = {
      fishing: 'launches its first fishing boats',
      cog: 'launches its first trading cog',
      transport: 'launches its first transport ship',
      galley: 'launches its first war galleys',
      explorer: 'sends out its first exploration ship',
      carrack: 'launches its first great carrack',
      oxcart: 'sends its first ox carts along the roads',
      caravan: 'sends its first trade caravan abroad',
      ram: 'brings a battering ram to war',
      catapult: 'brings catapults to war',
      // modern and future (stubs until they have models of their own)
      steamer: 'launches its first steamship',
      freighter: 'launches its first motor freighter',
      container: 'launches its first container ship',
      ironclad: 'launches its first ironclad',
      battleship: 'launches its first battleship',
      carrier: 'launches its first aircraft carrier',
      train: 'runs its first steam train',
      maglev: 'runs its first maglev train',
      truck: 'sends its first trucks along the roads',
      car: 'sees its first cars in the streets',
      cannon: 'brings cannon to war',
      tank: 'brings tanks to war',
      artillery: 'brings artillery to war',
      plane: 'flies its first transport plane',
      biplane: 'sends its first biplanes to war',
      airliner: 'flies its first jet airliner',
      jet: 'sends its first jet fighters to war',
      drone: 'sends its first delivery drones over its towns',
      skytaxi: 'flies its first sky taxis between its towns',
      rocket: 'launches its first rocket',
      tanker: 'launches its first tanker',
      liner: 'launches its first cruise liner, lit from stem to stern',
      icebreaker: 'sends an icebreaker into the frozen sea',
      submarine: 'sends its first submarines on patrol',
      patrol: 'launches its first destroyers',
      hovercraft: 'runs its first hovercraft over the shallows',
      hydrofoil: 'runs its first hydrofoil ferries',
      research: 'sends out its first research vessel',
      trimaran: 'launches its first solar trimarans',
      autocargo: 'launches its first crewless cargo ships',
      fireengine: 'sends its first fire engines racing to a fire',
      ambulance: 'sends its first ambulances through the streets',
      tractor: 'puts its first tractors in the fields',
      tram: 'runs its first trams through its towns',
      bus: 'runs its first buses through its towns',
      van: 'sends its first delivery vans through its towns',
      garbage: 'sends its first garbage trucks round its streets',
      helicopter: 'flies its first rescue helicopter to a disaster',
    }[kind];
    if (!what) return;
    const n = this.kname(kid);
    this.note(`✨ ${n[0].toUpperCase() + n.slice(1)} ${what}`, 'good', pos, 'fleetfirst' + key, 1);
  }
  isNight() {
    const g = this.game;
    return (g.env?.daylight ?? 1) < 0.16;
  }
  storm() {
    const wt = this.game.env?.weather;
    return wt && wt.type === 'storm' ? wt.intensity ?? 1 : 0;
  }
  // How much wider the seas are than a Medium map's (1 there, about 1.8 on
  // the World Map and its regions): reaches and lookouts scale with it.
  seaScale() {
    return Math.sqrt(Math.max(1, this.game.view?.worldScale ?? this.world.w / 256));
  }
  // Sea range of a realm's ship (path length in tiles).
  range(kid, kind) {
    if (kind === 'fishing') return 26;
    if (kind === 'carrack' || this.hasTech(kid, 'navigation')) return Infinity;
    const base = 150 * this.seaScale();
    if (kind === 'explorer') return base * 4;
    if (kind === 'galley') return base * (this.hasTech(kid, 'astronomy') ? 1.6 : 1);
    return base * (this.hasTech(kid, 'astronomy') ? 2.5 : 1);
  }

  // ------------------------------------------------------------------ harbours
  // Harbour sites of a realm: every finished jetty (docks), with the berth
  // where ships moor (the water at the end of its pier).
  harbours(kid) {
    const now = this.game.time.total;
    const civ = this.game.civ;
    let C = this._hc;
    if (!C || now - C.t > 1 || C.n !== (civ?.buildings?.length ?? 0) || C.v !== civ?.version || C.nav !== this.nav.version) {
      C = this._hc = { t: now, n: civ?.buildings?.length ?? 0, v: civ?.version, nav: this.nav.version, all: [], by: new Map() };
      for (const b of civ?.buildings || []) {
        if (!b.alive || b.constructing || b.type !== 'docks') continue;
        const h = this.harbourInfo(b.id);
        if (!h) continue;
        C.all.push(h);
        let L = C.by.get(h.kingdom);
        if (!L) C.by.set(h.kingdom, (L = []));
        L.push(h);
      }
    }
    return kid == null ? C.all.slice() : (C.by.get(kid) || []).slice();
  }
  // Can a ship sail between two harbours (or a harbour and a point)?
  canReach(from, to) {
    const a = this.resolveHarbour(from);
    if (!a) return false;
    if (to && typeof to === 'object' && to.x != null) {
      const L = this.nav.isWater(to.x, to.z) ? { x: to.x, z: to.z } : this.nav.landingNear(to.x, to.z, 14, a.water);
      return !!L && this.nav.comp(L.x, L.z) === a.water;
    }
    const b = this.resolveHarbour(to);
    return !!b && b.water === a.water;
  }
  harbourInfo(bid) {
    const civ = this.game.civ;
    const b = civ?.buildingById?.(bid) || civ?._bById?.get(bid);
    if (!b || !b.alive || b.type !== 'docks') return null;
    let h = this._berths.get(bid);
    if (h && h.navV === this.nav.version && h.level === b.level) {
      h.kingdom = b.kingdom;
      return h.berth ? h : null;
    }
    const nav = this.nav;
    const dir = ROT_DIR[b.rot ?? 0] || [0, 1];
    let berth = null;
    for (const d0 of [3.9, 3.2, 4.6, 2.6]) {
      const d = d0 * PIER;
      const px = b.x + dir[0] * d + dir[1] * 0.85 * PIER,
        pz = b.z + dir[1] * d + dir[0] * 0.85 * PIER;
      berth = nav.waterNear(px, pz, 3, 1);
      if (berth) break;
    }
    if (!berth) berth = nav.waterNear(b.x, b.z, 6, 1);
    const water = berth ? nav.comp(berth.x, berth.z) : -1;
    const v = civ.villages?.[b.village];
    h = {
      id: b.id,
      building: b.id,
      village: b.village,
      kingdom: b.kingdom,
      level: b.level,
      harbour: b.level >= 2,
      x: b.x,
      z: b.z,
      dirX: dir[0],
      dirZ: dir[1],
      berth: berth && water >= 0 ? berth : null,
      water,
      name: v?.name || 'the harbor',
      landId: v?.landId ?? -1,
      navV: nav.version,
    };
    this._berths.set(bid, h);
    return h.berth ? h : null;
  }
  // A harbour from an id, a building, a village id or a harbour object.
  resolveHarbour(ref, kid = null) {
    const civ = this.game.civ;
    if (ref == null) return null;
    if (typeof ref === 'object') {
      if (ref.berth) return ref;
      if (ref.building != null) return this.harbourInfo(ref.building);
      if (ref.id != null && ref.type === 'docks') return this.harbourInfo(ref.id);
      if (ref.village != null) ref = { villageId: ref.village };
      else return null;
    }
    if (typeof ref === 'number') {
      const b = civ?.buildingById?.(ref) || civ?._bById?.get(ref);
      if (b && b.type === 'docks') return this.harbourInfo(ref);
      ref = { villageId: ref };
    }
    const v = civ?.villages?.[ref.villageId];
    if (!v) return null;
    let best = null;
    for (const b of v.buildings || []) {
      if (!b.alive || b.constructing || b.type !== 'docks') continue;
      const h = this.harbourInfo(b.id);
      if (h && (!best || h.level > best.level)) best = h;
    }
    if (best && kid != null && best.kingdom !== kid) return best;
    return best;
  }
  blockaded(h) {
    const until = this.blockades.get(h.id);
    return until != null && until > this.game.time.total;
  }

  // ------------------------------------------------------------------ vehicles
  vehicles() {
    return this.list.filter((v) => v.alive);
  }
  count(kid = null, kind = null) {
    let n = 0;
    for (const v of this.list) if (v.alive && (kid == null || v.kingdom === kid) && (kind == null || v.kind === kind || v.role === kind)) n++;
    return n;
  }
  get(id) {
    return this.byId.get(id) || null;
  }
  // ships against the sea budget (fishing boats have a budget of their own)
  seaCount() {
    let n = 0;
    for (const v of this.list) if (v.alive && v.cls === 'sea' && v.role !== 'fishing') n++;
    return n;
  }
  fishCount() {
    let n = 0;
    for (const v of this.list) if (v.alive && v.role === 'fishing') n++;
    return n;
  }
  // land vehicles that count against the world's land budget: armour laid up
  // in a barracks yard in peace does not (it would otherwise crowd out the
  // trains, trucks, buses and ambulances of modern realms)
  landCount() {
    return this.landTally().all;
  }
  // The same, by group (counted once a tick and again whenever a vehicle
  // comes or goes): trains and maglevs ('rail'), ambulances and fire engines
  // ('aid'), buses, trams and tractors ('transit'), everything else ('other').
  landTally() {
    const c = this._lt;
    if (c && c.ver === this.version && c.tick === this._gwTick) return c;
    const t = (this._lt = c || {});
    t.ver = this.version;
    t.tick = this._gwTick;
    t.all = t.rail = t.aid = t.transit = t.other = t.tractor = t.town = t.hw = 0;
    for (const v of this.list) {
      if (!v.alive || v.cls !== 'land' || v.parkAt != null) continue;
      // tractors work their own town's fields and stay by them: they have a
      // limit of their own, outside the world's land limit (round 22: one
      // tractor served 378 farmers at Year 600)
      if (v.kind === 'tractor') {
        t.tractor++;
        continue;
      }
      // (round 33) a town's own bus, delivery van and garbage truck keep to
      // its streets, with a limit of their own (town.js)
      if (v.town != null) {
        t.town = (t.town || 0) + 1;
        continue;
      }
      // (round 45) a car or truck on a trip along a highway between towns
      // (land.js _scheduleHighways), with a limit of its own
      if (v.hwTrip != null) {
        t.hw = (t.hw || 0) + 1;
        continue;
      }
      t.all++;
      t[LAND_GROUP[v.kind] || 'other']++;
    }
    return t;
  }
  // Towns (tier 1+) of realms in the Modern era or later, and the cities
  // among them (tier 2+), counted every few seconds: the land limit and the
  // buses' and trams' room grow with them.
  _modernTowns() {
    const now = this.game.time.total;
    const c = this._mt || (this._mt = { t: -1e9, towns: 0, cities: 0 });
    if (now - c.t < 5) return c;
    c.t = now;
    c.towns = c.cities = 0;
    const civ = this.game.civ;
    for (const v of civ?.villages || []) {
      if (!v.alive || (v.tier || 0) < 1 || (civ.kingdoms[v.kingdom]?.era || 0) < 5) continue;
      c.towns++;
      if (v.tier >= 2) c.cities++;
    }
    return c;
  }
  // Room under the world's land limit for one more vehicle of this kind.
  // (Round 29: trains and maglevs now have a quota of their own, outside
  // the road limit: see below.)
  // The limit is shared by quota, not first come first served (round 18: at
  // Year 600 the trains and caravans had taken every place and no realm sent
  // out an ambulance or a fire engine): trains and maglevs hold at most 30%
  // of it, everything else (trucks, caravans, carts, cars, armour) at most
  // 45%, the two together 75%; the last quarter is the services' own:
  // ambulances and fire engines take up to 12% of the limit (with a little
  // room even over it), and buses, trams and tractors the rest of the
  // quarter, whatever the others hold (round 21: they had to wait for the
  // whole limit to fall below 58 of 61, and at Year 600 one bus and no
  // tractor ran in the world). A quarter of the transit room is kept for
  // the tractors, which the buses and trams would otherwise always beat.
  // (round 23) Tractors are outside the limit, with a cap of their own (one
  // to a town at most, Fleet modern.js), and the limit grows with the Modern
  // towns and cities: each adds room for a bus or a tram (at Year 600 three
  // buses served 43 towns), up to two fifths more than the map's limit.
  landRoom(kind) {
    const L0 = this.budget.land;
    const t = this.landTally();
    if (kind === 'tractor') return t.tractor < Math.max(4, Math.round(L0 * 0.4));
    const mt = this._modernTowns();
    const extra = Math.min(Math.round(L0 * 0.4), mt.cities + Math.round(mt.towns * 0.5));
    const L = L0 + extra;
    const g = LAND_GROUP[kind] || 'other';
    // (round 29) trains and maglevs run on rails of their own, off the
    // streets: they have a quota of their own, one train to a line on a
    // short network and about three to every five lines on a long one,
    // outside the road limit (round 28: rail and the trucks shared three
    // quarters of the limit, the trucks and road units held 30 of its 46
    // places and 12 trains ran on 31 lines at Year 600)
    // (round 37) the quota alone (within the whole land limit, as a last
    // bound): two fifths of the land limit capped it below the quota on a
    // long network (24 trains against a quota of 27 on 36 lines at Year 600,
    // and 183 of 313 requests refused for land room)
    if (g === 'rail') return t.rail < Math.min(this._railQuota(), Math.max(4, L0));
    const road = t.all - t.rail;
    const over = road >= Math.ceil(L * 1.06);
    if (g === 'aid') return !over && t.aid < Math.max(4, Math.round(L0 * 0.12));
    if (g === 'transit') return !over && t.transit < Math.max(4, Math.round(L0 * 0.14)) + extra;
    if (road >= L) return false;
    return t.other < Math.max(3, Math.min(Math.round(L * 0.45), Math.round(L0 * 0.62)));
  }
  // Trains the world's rail lines may hold at once (counted every few
  // seconds): every line with track while there are four or fewer, then
  // three to every four lines.
  _railQuota() {
    const now = this.game.time.total;
    const c = this._rq || (this._rq = { t: -1e9, n: 0 });
    if (now - c.t < 5) return c.n;
    c.t = now;
    let lines = 0;
    for (const l of this.game.civ?.rails || []) if (l.pts && l.pts.length >= 4) lines++;
    // (round 31: three in four, up from three in five: 8 trains ran on 20
    // lines at Year 400)
    c.n = lines <= 4 ? lines : Math.max(4, Math.ceil(lines * 0.75));
    return c.n;
  }
  // per-realm caps (a realm with many harbours keeps more ships)
  cap(kid, kind) {
    const civ = this.game.civ;
    const k = this.kingdom(kid);
    const villages = k?.villages?.length || 1;
    switch (kind) {
      case 'fishing':
        return Math.min(18, 3 + villages * 2);
      case 'cog':
        return 2 + (this.hasTech(kid, 'banking') ? 1 : 0) + Math.min(2, villages >> 2);
      case 'transport':
        return 2;
      case 'galley':
        return Math.min(3, 1 + (villages >> 3) + (this.hasTech(kid, 'navigation') ? 1 : 0));
      case 'explorer':
        return 1;
      case 'carrack':
        return 3;
      case 'oxcart':
        return Math.min(8, villages + 1);
      case 'caravan':
        return 2;
      default:
        void civ;
        return 4;
    }
  }

  spawn(kind, kid, x, z, opts = {}) {
    // a modern kind may be asked for in place of the old kind whose routine it
    // runs (spawn('galley', ..., {model: 'ironclad'})): it is born as itself,
    // with `role` naming the routine (kinds.js)
    const model = opts.model && KINDS[opts.model] ? opts.model : null;
    if (model) kind = model;
    const def = KINDS[kind];
    if (!def) return null;
    const modern = def.role !== kind;
    const v = {
      id: this._nextId++,
      kind,
      role: def.role,
      model: kind,
      def,
      cls: def.cls,
      _gw: null, // cached give-way (see _giveWayCached)
      kingdom: kid,
      name: def.cls === 'sea' ? shipName(this.rng, def.role) : modern ? `${def.name}${opts.home != null && this.game.civ?.villages?.[opts.home] ? ' of ' + this.game.civ.villages[opts.home].name : ''}` : craftName(this.rng, kind, this.game.civ?.villages?.[opts.home]?.name),
      home: opts.home ?? -1,
      harbour: opts.harbour ?? null,
      village: opts.home ?? -1,
      x,
      z,
      px: x,
      pz: z,
      y: 0,
      heading: opts.heading ?? this.rng() * Math.PI * 2,
      ph: 0,
      speed: 0,
      hp: def.hp,
      maxHp: def.hp,
      crew: def.crew,
      cargo: opts.cargo || null,
      state: opts.state || 'moored',
      mission: null,
      path: null,
      pi: 0,
      born: this.game.time.total,
      stateT: 0,
      idleT: 0,
      alive: true,
      sink: 0,
      burning: 0,
      stuck: 0,
      w: def.size * 1.6,
      h: def.size * 1.6,
      seed: this.rng(),
      anim: { row: this.rng() * 6, wheel: 0, arm: 0, fill: 0, furl: 1, oar: 0, walk: this.rng() * 6, cargoType: 0, ram: 0 },
      voyage: null,
    };
    v.ph = v.heading;
    this.list.push(v);
    this.byId.set(v.id, v);
    this.totals.launched++;
    this.version++;
    this.first(kid, kind, { x, z });
    this.game.events.emit('fleet:launched', { vessel: v, kind, model: v.model, kingdom: kid });
    return v;
  }

  // Take a vessel out of the world (laid up, culled, lost its way). Anyone
  // still aboard steps ashore first, and the voyage's end is reported.
  // (round 31) v.endedTrip: true when it simply went out of service (a town
  // car home from its drive, a bus off its last run, a truck home, a ship
  // laid up), false when it was wrecked or sunk (lose()); v.endedWhy says
  // why ('arrived', 'laid up', 'retired', ...). The inspector reads these
  // to say "Arrived" instead of "Lost" for a vehicle that finished its trip.
  remove(v, why = 'laid up') {
    if (!v.alive) return;
    v.endedTrip = v.state !== 'wrecked' && v.state !== 'sinking';
    v.endedWhy = v.endedTrip ? why : v.lostCause || 'lost';
    if (v.cls === 'sea' && v.state !== 'sinking') {
      const n = this.disembarkAll(v);
      if (n || (v.mission && v.mission.phase === 'out' && (v.cargo?.settlers || v.cargo?.army))) {
        const p = this._landPoint(v.x, v.z, v);
        this.game.events.emit('fleet:returned', { vessel: v, id: v.id, kind: v.kind, kingdom: v.kingdom, cargo: v.cargo, x: p.x, z: p.z, aborted: true, why, passengers: n });
      }
    }
    v.alive = false;
    this.byId.delete(v.id);
    this.version++;
  }

  // ------------------------------------------------------------------ passengers
  // Real people ride the transports (Life's units.board / disembark).
  aboard(v) {
    const U = this.game.units;
    return U?.aboard ? U.aboard(v.id) : [];
  }
  // A land point near (x, z) to put people ashore: the nearest dry tile, else
  // the vessel's home town.
  _landPoint(x, z, v = null) {
    const w = this.world;
    const cx = Math.floor(x),
      cz = Math.floor(z);
    let best = null,
      bd = Infinity;
    for (let r = 0; r <= 14 && !best; r++)
      for (let dz = -r; dz <= r; dz++)
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          const tx = cx + dx,
            tz = cz + dz;
          if (!w.inBounds(tx, tz) || !w.isWalkable(tx, tz)) continue;
          const d = dx * dx + dz * dz;
          if (d < bd) {
            bd = d;
            best = { x: tx + 0.5, z: tz + 0.5 };
          }
        }
    if (best) return best;
    const home = this.game.civ?.villages?.[v?.home];
    if (home?.alive) return { x: home.hall?.doorX ?? home.cx, z: home.hall?.doorZ ?? home.cz };
    return { x, z };
  }
  disembarkAll(v, x = null, z = null) {
    const U = this.game.units;
    const list = this.aboard(v);
    if (!list.length || !U?.disembark) return 0;
    const p = x != null ? { x, z } : this._landPoint(v.x, v.z, v);
    for (const u of list) U.disembark(u, p.x + (this.rng() - 0.5) * 1.2, p.z + (this.rng() - 0.5) * 1.2);
    return list.length;
  }
  // Settlers or soldiers of the home town go aboard at departure.
  _embark(v, h) {
    const U = this.game.units;
    const civ = this.game.civ;
    const c = v.cargo;
    if (!U?.board || !c || (!c.settlers && !c.army)) return 0;
    const home = civ?.villages?.[h.village];
    if (!home?.alive) return 0;
    const want = Math.min(Array.isArray(c.settlers) ? c.settlers.length : c.settlers || 0, v.def.capacity || 10) || Math.min(Array.isArray(c.army) ? c.army.length : c.army || 0, 14);
    const army = !c.settlers;
    const picked = [];
    if (Array.isArray(c.settlers) || Array.isArray(c.army)) {
      for (const u of c.settlers || c.army) if (u?.alive && u.data?.aboard == null) picked.push(u);
    } else {
      let kids = 0;
      for (const u of home.members) {
        if (picked.length >= want) break;
        if (!u.alive || u.data?.aboard != null || u.job === 'king' || u.data?.civ?.army || u.data?.civ?.task?.kind === 'migrate') continue;
        if (army ? u.job !== 'soldier' : u.job === 'soldier') continue;
        if (u.age < 16) {
          if (army || kids >= 2 || u.age < 6) continue;
          kids++;
        }
        picked.push(u);
      }
      // a town of peasants still sends its settlers; an army needs soldiers
      if (picked.length < (army ? 4 : 3)) return 0;
    }
    for (const u of picked) U.board(u, v);
    v.passengers = picked.length;
    return picked.length;
  }

  // ------------------------------------------------------------------ paths
  setPath(v, path) {
    // (Round world: a route given in map positions, such as a straight run to a
    // ship across the seam, is made one continuous line from where she lies)
    const nav = this.nav;
    if (path && nav.wrap && path.length >= 2) {
      const W = this.world.w;
      let off = 0;
      while (path[0] + off - v.x > W / 2) off -= W;
      while (path[0] + off - v.x < -W / 2) off += W;
      let jump = off !== 0;
      for (let i = 2; i < path.length && !jump; i += 2) if (Math.abs(path[i] - path[i - 2]) > W / 2) jump = true;
      if (jump) {
        path = path.slice();
        if (off) for (let i = 0; i < path.length; i += 2) path[i] += off;
        nav.unwrap(path);
      }
    }
    // (a road vehicle stops short of a town's square or parade pad)
    if (path && v.cls === 'land' && this._trimSquare) path = this._trimSquare(v, path);
    v.path = path;
    v.pi = path ? Math.min(2, path.length - 2) : 0;
    v.stuck = 0;
    v.navV = this.nav.version;
  }
  // Water route for a vessel from where it is to (gx, gz).
  seaPath(v, gx, gz, maxLen = Infinity) {
    const big = !!(v.def.big || v.role === 'galley' || v.role === 'carrack');
    // a channel at least the hull's beam plus two tiles wide (round 25: a
    // carrier sailed up a river and lay with her stern on the bank)
    const chan = (v.def.beam || 0) * 0.5 + 1;
    const minClear = v.def.clear ? Math.max(v.def.clear, chan) : 0;
    // the great hulls (carrier, liner, battleship, tanker, container ships)
    // keep to deep water: a goal in a river or a narrow inlet is moved out to
    // the nearest open water they may lie in
    if (DEEP_WATER.has(v.kind) && this.nav.clearAt(gx, gz) < minClear) {
      const o = this.nav.waterNear(gx, gz, 14, minClear);
      if (o && this.nav.comp(o.x, o.z) === this.nav.comp(gx, gz)) (gx = o.x), (gz = o.z);
    }
    let p = this.nav.findPath(v.x, v.z, gx, gz, { big, maxLen, minClear });
    // cogs and transports may thread a channel to get home; great ships may not
    if (!p && minClear > 0 && minClear < 2.5 && !DEEP_WATER.has(v.kind)) p = this.nav.findPath(v.x, v.z, gx, gz, { big: false, maxLen, minClear: Math.max(1, chan) });
    return p;
  }

  // ------------------------------------------------------------------ tick
  tick(step) {
    this._gwTick = (this._gwTick || 0) + 1;
    const g = this.game;
    if (!g.civ) return;
    // terrain edits: patch the water graph (debounced)
    if (this.nav.dirty) {
      this._navWait += step;
      // (round 43: the rest of a long patch, made a strip at a time, goes on next tick)
      if (this._navWait > 0.3 || this.nav.splitting) {
        this._navWait = 0;
        const r = this.nav.update();
        if (r) this._afterTerrain(r);
      }
    }
    const T = this._timers;
    // (sea ice comes and goes with the seasons: a look every few seconds is
    // plenty, and each look that finds a change re-plans the water graph over
    // the whole span of the changes, poles apart on a big map)
    if ((T.ice += step) >= 4) {
      T.ice = 0;
      this._iceCheck();
    }
    this._roadBudget = 1;
    // per-tick shared state (night, storm, who sails by the stars)
    this._nightNow = this.isNight() && g.settings?.dayNight !== false;
    this._stormNow = this.storm();
    const ks = g.civ.kingdoms;
    const A = this._astro || (this._astro = []);
    A.length = ks.length;
    for (let i = 0; i < ks.length; i++) A[i] = !!ks[i]?.techs?.has?.('astronomy');
    // (round 25) which realms are at war with anyone: a cart or a bus of a
    // realm at peace has no raiders to look out for (land.js)
    const WA = this._warAny || (this._warAny = []);
    WA.length = ks.length;
    WA.fill(0);
    const rel = g.civ.relations;
    if (rel) for (const r of rel.values()) if (r.war) (WA[r.a] = 1), (WA[r.b] = 1);
    this._buildHash();
    // movement and per-vehicle logic. Update rate by distance from the camera
    // (as Life does for people): a ship far off steers, gives way and runs
    // her mission every second tick (every fourth when farther still, or
    // lying in port), gliding on along her heading in between; her mission
    // gets the time it missed. Fights, sinkings and hovercraft run every tick.
    const cam = g.cameraRig?.cur;
    // (capped: zoomed out over a big map every hull is a few pixels long, so
    // ships beyond a fixed radius take the cheap path even in the overview)
    const lodR = cam ? Math.min(140, Math.max(60, cam.dist * 0.9)) * (g.settings?.powerSaver ? 0.7 : 1) : 60;
    const lodR2 = lodR * lodR;
    const gwt = this._gwTick;
    // Land vehicles think less often where it cannot be seen: one parked or
    // resting every fourth tick, one on the road beyond the drawn radius
    // (FleetRenderer: the camera's distance x 1.7 + 24, and a margin) every
    // second tick, with the time it missed. Siege engines in the field run
    // every tick. (fleet._noLod turns this off, for measuring.)
    const landLod = cam && !this._noLod;
    const landR = cam ? cam.dist * 1.7 + 36 : 0;
    // (round 21) ships in the overview (camera farther than Life's
    // OVERVIEW_DIST, 110, where a hull is a few pixels long) take the far
    // rates even inside the radius: every second tick, every fourth beyond
    // it or lying in port. On a Medium map the radius (capped at 140) held
    // nearly every ship, so all of them ran every tick.
    const seaOv = cam && cam.dist > 110 && !this._noLod && !globalThis.__lod8Off;
    // (round 25) at the coarsest step (4/15, 16x and above) a vehicle on the
    // road far from the camera's target (beyond the drawn radius; in the
    // overview, where a vehicle is a few pixels long, beyond OV_ROAD of the
    // target, as Life's distant walkers) updates every fourth tick with the
    // time it missed, and glides along its last stride in even steps between
    // updates, so it moves smoothly at its full pace. Trains and siege
    // engines keep their schedule; near the camera everything runs as before.
    // (globalThis.__fleetQ25Off turns it off, for measuring)
    // At the finer steps in the overview the same holds at half rate.
    const q25 = landLod && !globalThis.__lod8Off && !globalThis.__fleetQ25Off;
    const quarter = q25 && step > 0.2;
    const farR = q25 && cam.dist > 110 ? OV_ROAD : quarter ? landR : Infinity;
    const farMask = quarter ? 3 : 1;
    // (and ships in the overview, gliding on their heading between updates,
    // every fourth tick beyond FAR_ROAD of the target instead of the radius)
    const seaQ2 = Math.min(lodR2, FAR_ROAD * FAR_ROAD);
    for (let i = 0; i < this.list.length; i++) {
      const v = this.list[i];
      if (!v.alive) continue;
      v.px = v.x;
      v.pz = v.z;
      v.ph = v.heading;
      v.stateT += step;
      if (v.cls === 'sea') {
        v._skip = false;
        if (cam && v.state !== 'sinking' && v.state !== 'break' && !v.chase && v.target == null && v.role !== 'hover' && !(v.burning > 0)) {
          const d2 = (v.x - cam.x) ** 2 + (v.z - cam.z) ** 2;
          if (d2 > lodR2 || seaOv) {
            const mask = d2 > lodR2 * 4 || v.state === 'moored' || (seaOv && d2 > (quarter ? seaQ2 : lodR2)) ? 3 : 1;
            if (((gwt + v.id) & mask) !== 0) {
              v._skip = true;
              v._lodAcc = (v._lodAcc || 0) + step;
              if (v.speed > 0.01 && v.state !== 'moored') {
                const nx = v.x + Math.cos(v.heading) * v.speed * step,
                  nz = v.z + Math.sin(v.heading) * v.speed * step;
                if (this.nav.isWater(nx, nz)) {
                  v.x = nx;
                  v.z = nz;
                  this._wrapVessel(v);
                } else (v._skip = false), (v._lodAcc -= step);
              }
              if (v._skip) continue;
            }
          }
        }
        this._seaTick(v, step);
      } else {
        let st = step;
        let glide = 0;
        v._skip = false;
        if (landLod && !(v.def.siege && v.state !== 'parked')) {
          const idle = (v.state === 'parked' && v.settleH == null) || v.state === 'rest'; // (still squaring up: every tick)
          const dx = Math.abs(v.x - cam.x),
            dz = Math.abs(v.z - cam.z);
          let mask = idle ? 3 : dx > landR || dz > landR ? 1 : 0;
          if (!idle && (dx > farR || dz > farR) && !v.def.rail && v.state === 'move') mask = glide = Math.max(mask, farMask);
          if (mask) {
            v._lodAcc = (v._lodAcc || 0) + step;
            if (((gwt + v.id) & mask) !== 0) {
              v._skip = true;
              if (v._mvn > 0) {
                v.x += v._mvx;
                v.z += v._mvz;
                v.y += v._mvy;
                v._mvn--;
              }
              continue;
            }
            st = v._lodAcc;
          }
          v._lodAcc = 0;
        }
        if (v._mvn > 0) {
          // (the rest of a glide cut short: caught up before the update)
          v.x += v._mvx * v._mvn;
          v.z += v._mvz * v._mvn;
          v._mvn = 0;
        }
        const y0 = v.y;
        this._landTick(v, st);
        v.y = this.world.heightAt(v.x, v.z);
        if (glide && v.alive && (v.x !== v.px || v.z !== v.pz) && Math.abs(v.x - v.px) + Math.abs(v.z - v.pz) < 12) {
          // shown over the ticks until its next update (see the skip above)
          const n = glide + 1;
          v._mvx = (v.x - v.px) / n;
          v._mvz = (v.z - v.pz) / n;
          v._mvy = (v.y - y0) / n;
          v._mvn = n - 1;
          v.x = v.px + v._mvx;
          v.z = v.pz + v._mvz;
          v.y = y0 + v._mvy;
        }
      }
    }
    if (this.air.length || this.orbit.length) this._airTick(step);
    if (this.traffic.length) this._trafficTick(step);
    if ((T.traffic = (T.traffic || 0) + step) >= 2) {
      T.traffic = 0;
      this._trafficPlan();
      this._townPlan();
    }
    this._separate(step);
    if ((T.airport = (T.airport || 0) + step) >= 2) {
      this._airportOps?.(T.airport);
      T.airport = 0;
    }
    if ((T.war += step) >= 0.5) {
      this._warTick(T.war);
      this._carrierOps(T.war);
      T.war = 0;
    }
    if ((T.hazard += step) >= 1) {
      this._hazardTick(T.hazard);
      T.hazard = 0;
    }
    if ((T.sched += step) >= 2) {
      this._schedule(T.sched);
      T.sched = 0;
    }
    if ((T.siege += step) >= 1) {
      this._siegeTick(T.siege);
      T.siege = 0;
    }
    this._stonesTick(step);
    this._shotsTick(step);
    this._debrisTick(step);
    // drop the dead
    if (this.list.some((v) => !v.alive)) this.list = this.list.filter((v) => v.alive);
  }

  // the map tile under a point (-1 off the map; the Round world's seam wraps)
  _tileOf(x, z) {
    const w = this.world;
    let tx = Math.floor(x);
    const tz = Math.floor(z);
    if (this.nav.wrap && (tx < 0 || tx >= w.w)) tx = ((tx % w.w) + w.w) % w.w;
    return tx < 0 || tz < 0 || tx >= w.w || tz >= w.h ? -1 : tz * w.w + tx;
  }

  // Bring the frozen-tile mask up to date with the sea-ice keys and the
  // season's freeze level. Returns the bounds of the tiles that changed, one
  // rect per half of the map (north, south), or null.
  _iceMask() {
    const w = this.world,
      M = this._ice;
    const si = this.seaIce;
    const key = si.ensure();
    const level = freezeLevel(this.game);
    const rebuilt = si.version !== this._iceVer;
    // (round 35) a step of 0.004 still leaves the ships two thirds of their
    // pad clear of the drawn edge, and halves the re-plans as the season turns
    if (!rebuilt && Math.abs(level - this._iceLevel) < 0.004) return null;
    const was = this._iceLevel + NAV_PAD;
    this._iceVer = si.version;
    this._iceLevel = level;
    const thr = level + NAV_PAD;
    const h = w.height,
      W = w.w;
    const mid = w.h >> 1;
    const B = [
      [Infinity, Infinity, -1, -1],
      [Infinity, Infinity, -1, -1],
    ];
    const look = (i) => {
      const f = h[i] < SEA_LEVEL && key[i] < thr ? 1 : 0;
      if (f === M[i]) return;
      M[i] = f;
      const x = i % W,
        y = (i / W) | 0;
      const b = B[y < mid ? 0 : 1];
      if (x < b[0]) b[0] = x;
      if (y < b[1]) b[1] = y;
      if (x > b[2]) b[2] = x;
      if (y > b[3]) b[3] = y;
    };
    if (rebuilt || !this._iceCand) {
      // every tile once; then only those any age could ever freeze, in order
      // of their keys
      const cand = [];
      const top = LEVEL_MAX + NAV_PAD;
      for (let i = 0; i < M.length; i++) {
        look(i);
        if (h[i] < SEA_LEVEL && key[i] < top) cand.push(i);
      }
      const C = Int32Array.from(cand).sort((a, b) => key[a] - key[b]);
      const K = new Float32Array(C.length);
      for (let j = 0; j < C.length; j++) K[j] = key[C[j]];
      this._iceCand = C;
      this._iceKeys = K;
    } else {
      // (round 35) the level moved from one threshold to another: only the
      // tiles keyed between the two can have frozen or thawed. Walking every
      // candidate (80 000 on the Vast World Map) took 15-60 ms a look.
      const C = this._iceCand,
        K = this._iceKeys;
      const lo = lowerBound(K, Math.min(was, thr)),
        hi = lowerBound(K, Math.max(was, thr));
      for (let j = lo; j < hi; j++) look(C[j]);
    }
    return B;
  }

  // The season turned, or the ice was painted or broken: patch the water
  // graph where water froze over or thawed.
  _iceCheck() {
    const B = this._iceMask();
    if (!B) return;
    // the northern and southern halves are patched separately: ice forming
    // round both poles at once must not re-plan the whole ocean in between
    if (B[0][2] >= 0 && B[1][2] >= 0 && !this.nav.dirty) {
      // patch the north now; the south waits for the usual debounced update
      this.nav.markDirty({ x0: B[0][0], y0: B[0][1], x1: B[0][2], y1: B[0][3] });
      const rr = this.nav.update();
      if (rr) this._afterTerrain(rr);
      B[0][2] = -1;
    }
    for (const b of B) if (b[2] >= 0) this.nav.markDirty({ x0: b[0], y0: b[1], x1: b[2], y1: b[3] });
  }

  _buildHash() {
    const gw = (this._gw = Math.ceil(this.world.w / 8) + 1),
      gh = (this._gh = Math.ceil(this.world.h / 8) + 1);
    if (!this._hHead || this._hHead.length !== gw * gh) this._hHead = new Int32Array(gw * gh);
    this._hHead.fill(-1);
    const L = this.list;
    if (!this._hNext || this._hNext.length < L.length) this._hNext = new Int32Array(Math.max(64, L.length * 2));
    this._hList = L;
    for (let i = 0; i < L.length; i++) {
      const v = L[i];
      this._hNext[i] = -1;
      if (!v.alive || v.state === 'sinking') continue;
      const c = Math.min(gh - 1, Math.max(0, v.z >> 3)) * gw + Math.min(gw - 1, Math.max(0, v.x >> 3));
      this._hNext[i] = this._hHead[c];
      this._hHead[c] = i;
    }
  }
  // Hulls never sit inside one another: neighbours drift apart (on water only).
  _separate(step) {
    const nav = this.nav;
    const w = this.world;
    for (const a of this.list) {
      if (!a.alive || a.state === 'sinking' || a._skip) continue;
      if (a.cls === 'land') {
        // siege engines and carts do not stack up either
        if (!a.def.siege && a.speed > 0.2) continue;
        this.near(a.x, a.z, 1.6, (b, d, ox) => {
          if (ox) return;
          if (b === a || b.cls !== 'land' || b.id < a.id) return;
          const min = (a.def.length + b.def.length) * 0.45;
          if (d >= min || d < 1e-3) return;
          const push = Math.min(0.3, (min - d) * 0.5) * Math.min(1, step * 3);
          const ux = ((b.x - a.x) / d) * push,
            uz = ((b.z - a.z) / d) * push;
          if (w.isWalkable(Math.floor(a.x - ux), Math.floor(a.z - uz))) {
            a.x -= ux;
            a.z -= uz;
          }
          if (w.isWalkable(Math.floor(b.x + ux), Math.floor(b.z + uz))) {
            b.x += ux;
            b.z += uz;
          }
        });
        continue;
      }
      // hulls as capsules (keel line plus beam): two ships never overlap, end
      // to end or side by side; most of any overlap is undone each tick
      const ra = hullR(a),
        ha = hullHalf(a);
      const ax = Math.cos(a.heading),
        az = Math.sin(a.heading);
      const k = Math.min(1, step * 8);
      this.near(a.x, a.z, a.def.length * 0.5 + 1.4, (b, cd, ox = 0) => {
        if (b === a || b.cls !== 'sea' || b.id < a.id || b.state === 'sinking') return;
        const rb = hullR(b),
          hb = hullHalf(b);
        const min = ra + rb + HULL_GAP;
        if (cd >= ha + hb + min) return;
        const d = segDist(a.x, a.z, ax, az, ha, b.x + ox, b.z, Math.cos(b.heading), Math.sin(b.heading), hb, _SD);
        if (d >= min) return;
        // (nx, nz): the unit push direction, from a towards b
        let nx, nz;
        if (d > 1e-3) {
          nx = -_SD.x / d;
          nz = -_SD.z / d;
        } else {
          let dx = b.x + ox - a.x,
            dz = b.z - a.z,
            l = Math.hypot(dx, dz);
          if (l < 1e-3) {
            dx = Math.cos(a.seed * 6.3);
            dz = Math.sin(a.seed * 6.3);
            l = 1;
          }
          nx = dx / l;
          nz = dz / l;
        }
        const push = Math.min(0.3 * Math.max(1, step * 15), (min - d) * 0.5 * k);
        const ux = nx * push,
          uz = nz * push;
        // a moored ship holds its berth; the newcomer gives way
        // (against the shore, the other one takes the whole of it)
        const both = a.state === 'moored' && b.state === 'moored';
        let wa = both ? 1 : a.state === 'moored' ? 0 : b.state === 'moored' ? 2 : 1,
          wb = both ? 1 : b.state === 'moored' ? 0 : a.state === 'moored' ? 2 : 1;
        if (wa && wb && !nav.isWater(a.x - ux * wa, a.z - uz * wa)) (wa = 0), (wb = 2);
        else if (wa && wb && !nav.isWater(b.x + ux * wb, b.z + uz * wb)) (wb = 0), (wa = 2);
        if (wa && nav.isWater(a.x - ux * wa, a.z - uz * wa)) {
          a.x -= ux * wa;
          a.z -= uz * wa;
        }
        if (wb && nav.isWater(b.x + ux * wb, b.z + uz * wb)) {
          b.x += ux * wb;
          b.z += uz * wb;
        }
      });
    }
  }

  // A ship under way gives way to any hull she is closing on (moored, at
  // anchor or moving; not the enemy she is closing to grapple, nor a wreck):
  // when her course (`want`) runs into another hull she bears away to the
  // first free heading on the far side of it (two ships meeting bow to bow
  // both turn the same way and pass), and she eases off with the room left
  // ahead on her present heading. Coming in to her own spot (a berth or a
  // place in the roads, chosen free), she creeps on past ships lying still
  // and lets them shoulder her into place. Returns {want, f}: the course to
  // steer and the share of speed to keep.
  // Give-way, re-judged every second tick near the camera and every fourth
  // farther off (a sea of smaller hulls made it the fleet's dearest step); in
  // between a ship keeps her last bearing-off and pace.
  _giveWayCached(v, want) {
    const n = (this._gwTick || 0) + v.id;
    const cam = this.game.cameraRig?.cur;
    const far = cam ? (v.x - cam.x) ** 2 + (v.z - cam.z) ** 2 > 3600 : true;
    const C = v._gw || (v._gw = { d: 0, f: 1, ok: false });
    if (!C.ok || (n & (far ? 3 : 1)) === 0) {
      const G = this._giveWay(v, want);
      C.d = G.want - want;
      C.f = G.f;
      C.ok = true;
    }
    const G = this._gwOut2 || (this._gwOut2 = { want: 0, f: 1 });
    G.want = want + C.d;
    G.f = C.f;
    return G;
  }

  _giveWay(v, want) {
    const G = this._gwOut || (this._gwOut = { want: 0, f: 1 });
    G.want = want;
    G.f = 1;
    const look = Math.max(0.35, v.speed * 0.9) + 0.15;
    const foe = v.chase ? v.target : null;
    const home = !!v.dest && v.state === 'sail' && this.dist(v.dest.x, v.dest.z, v.x, v.z) < 2.5;
    const O = this._gwList || (this._gwList = []);
    O.length = 0;
    // (each hull's x offset: a ship across the Round world's seam lies a map width over)
    const OX = this._gwOx || (this._gwOx = []);
    OX.length = 0;
    this.near(v.x, v.z, v.def.length * 0.5 + look + 1.4 * BERTH, (o, od, ox = 0) => {
      if (o === v || o.cls !== 'sea' || o.id === foe || o.state === 'sinking') return;
      if (home && (o.state === 'moored' || o.state === 'fish' || o.speed < 0.1)) return;
      O.push(o);
      OX.push(ox);
    });
    if (!O.length) return G;
    const ra = hullR(v),
      ha = hullHalf(v);
    // room left on heading h: how far she may sail before she is closing
    // on a hull (Infinity when it is clear), and the hull in the way
    let block = null,
      blockX = 0;
    const room = (h) => {
      const ux = Math.cos(h),
        uz = Math.sin(h);
      let best = Infinity;
      block = null;
      for (let j = 0; j < O.length; j++) {
        const o = O[j],
          oxx = o.x + OX[j];
        const wx = Math.cos(o.heading),
          wz = Math.sin(o.heading),
          hb = hullHalf(o);
        const min = ra + hullR(o) + HULL_GAP + 0.06 * VEHICLE.rel;
        const d0 = segDist(v.x, v.z, ux, uz, ha, oxx, o.z, wx, wz, hb, _SD);
        if (d0 > min + look) continue;
        const d1 = segDist(v.x + ux * look, v.z + uz * look, ux, uz, ha, oxx, o.z, wx, wz, hb, _SD);
        if (d1 >= min || d1 >= d0 - 1e-4) continue; // not closing on it
        const r = Math.max(0, d0 - min);
        if (r < best) {
          best = r;
          block = o;
          blockX = oxx;
        }
      }
      return best;
    };
    // the course: straight on if it is clear, else bear away
    if (room(want) < Infinity && block) {
      const across = (blockX - v.x) * -Math.sin(want) + (block.z - v.z) * Math.cos(want);
      const side = across > 0.12 ? -1 : across < -0.12 ? 1 : -1;
      let pick = null;
      for (const off of [0.55, 1.0, -0.55, 1.5, -1.0, 2.1]) {
        const h = want + side * off;
        if (room(h) === Infinity) {
          pick = h;
          break;
        }
      }
      G.want = pick ?? want + side * 2.1;
      if (pick == null) G.f = 0; // boxed in: wait for the other to move off
    }
    // the pace: by the room ahead on her present heading
    const r = room(v.heading);
    if (r < Infinity) G.f = Math.min(G.f, r <= 0 ? 0 : Math.max(0.2, Math.min(1, r / look) * 0.85));
    return G;
  }

  // vehicles within r of a point (from the per-tick hash): fn(v, d, ox), ox
  // the x offset to add to v.x (a map width when v lies across the Round
  // world's seam from the point, so ships there still give way and keep apart)
  near(x, z, r, fn) {
    if (!this._hHead) return;
    this._nearScan(x, z, r, fn, x, 0);
    const W = this.nav.wrap ? this.world.w : 0;
    if (W && x - r < 0) this._nearScan(x, z, r, fn, x + W, -W);
    else if (W && x + r >= W) this._nearScan(x, z, r, fn, x - W, W);
  }
  _nearScan(x, z, r, fn, qx, ox) {
    const head = this._hHead,
      next = this._hNext,
      L = this._hList;
    const gw = this._gw,
      gh = this._gh;
    const x0 = Math.max(0, Math.floor((qx - r) / 8)),
      x1 = Math.min(gw - 1, Math.floor((qx + r) / 8)),
      z0 = Math.max(0, Math.floor((z - r) / 8)),
      z1 = Math.min(gh - 1, Math.floor((z + r) / 8));
    for (let cz = z0; cz <= z1; cz++)
      for (let cx = x0; cx <= x1; cx++) {
        for (let i = head[cz * gw + cx]; i >= 0; i = next[i]) {
          const v = L[i];
          if (!v || !v.alive) continue;
          const d = Math.hypot(v.x + ox - x, v.z - z);
          if (d <= r + v.def.size) fn(v, d, ox);
        }
      }
  }

  // Vessel motion: follow the path, steer with a turning limit, ride the
  // wind, never leave the water.
  _seaTick(v, step) {
    const def = v.def;
    const a = v.anim;
    const night = this._nightNow && !this._astro?.[v.kingdom];
    if (v.role === 'hover' && v.state !== 'sinking') return this._hoverTick(v, step);
    if (v.state === 'break') return this._iceTick(v, step);
    if (v.state === 'sinking') {
      const W = v.wreckTo;
      if (W) {
        // holed at a jetty: she drifts out of the berths, low and listing,
        // before she goes down (a wreck never lies in a berth)
        const dx = W.x - v.x,
          dz = W.z - v.z,
          d = Math.hypot(dx, dz);
        const sp = Math.min(1.3, 0.35 + d * 0.5) * step;
        const nx = v.x + (dx / (d || 1)) * Math.min(d, sp),
          nz = v.z + (dz / (d || 1)) * Math.min(d, sp);
        if (d < 0.25 || v.stateT > 14 || !this.nav.isWater(nx, nz)) v.wreckTo = null;
        else {
          v.x = nx;
          v.z = nz;
          v.heading += angDiff(Math.atan2(dz, dx), v.heading) * Math.min(1, step * 0.8);
          v.speed = sp / step;
        }
        v.sink = Math.min(0.32, v.sink + step / 14);
        if (!v.wreckTo) this._wreckDebris(v);
        return;
      }
      v.sink = Math.min(1, v.sink + step / 6);
      v.speed *= Math.exp(-step * 1.5);
      v.x += Math.cos(v.heading) * v.speed * step;
      v.z += Math.sin(v.heading) * v.speed * step;
      this._wrapVessel(v);
      if (v.sink >= 1) this.remove(v);
      return;
    }
    if (v.burning > 0) {
      v.burning = Math.max(0, v.burning - step * 0.05);
      this.hurt(v, step * 3 * v.burning, 'fire');
      if (!v.alive || v.state === 'sinking') return;
    }
    // the ground rose beneath the keel, or the sea froze round it
    if (!this.nav.isWater(v.x, v.z)) {
      const ti = this._tileOf(v.x, v.z);
      const frozen = ti >= 0 && this.world.height[ti] < SEA_LEVEL;
      if (!frozen || (v._besetT = (v._besetT || 0) - step) <= 0) {
        // (caught by the ice: it works out to the nearest open water)
        const wpt = this.nav.waterNear(v.x, v.z, frozen ? 9 : 2, 0.5);
        if (wpt) {
          v.x = wpt.x;
          v.z = wpt.z;
          v._besetT = 0;
        } else if (!frozen) return this.lose(v, 'aground');
        else v._besetT = 3; // beset: it waits for the thaw (looks again in a while)
      }
    }
    this._missionTick(v, step + (v._lodAcc || 0), night); // (with the time a distant ship's last skipped ticks missed)
    v._lodAcc = 0;
    if (!v.alive) return;
    if (v.state === 'moored') {
      // at rest: sails furled, oars shipped, nothing to steer, no wake
      v.track = null;
      a.furl += (1 - a.furl) * Math.min(1, step * 1.2);
      a.oar *= Math.exp(-step * 2);
      a.fill = 0;
      return;
    }
    if (!v.alive) return;
    let target = 0,
      give = 1;
    if (v.state === 'sail' && v.path) {
      // next waypoint
      const P = v.path;
      let tx = P[v.pi],
        tz = P[v.pi + 1];
      let dd = Math.hypot(tx - v.x, tz - v.z);
      while (dd < (v.pi >= P.length - 2 ? 0.45 : 1.1) && v.pi < P.length - 2) {
        v.pi += 2;
        tx = P[v.pi];
        tz = P[v.pi + 1];
        dd = Math.hypot(tx - v.x, tz - v.z);
      }
      if (v.pi >= P.length - 2 && dd < 0.6) {
        v.path = null;
        this._arrive(v);
        if (!v.alive) return;
      } else {
        // (bearing away from any hull in the way)
        const gw = this._giveWayCached(v, Math.atan2(tz - v.z, tx - v.x));
        const want = gw.want;
        give = gw.f;
        let diff = angDiff(want, v.heading);
        const turn = def.turn * (v.speed < 0.5 ? 1.6 : 1) * step;
        v.heading += Math.max(-turn, Math.min(turn, diff));
        diff = angDiff(want, v.heading);
        target = def.speed * this._windFactor(v) * (1 - Math.min(0.75, Math.abs(diff) / Math.PI) * 0.9);
        if (dd < 2.5 && v.pi >= v.path.length - 2) target *= 0.35 + dd * 0.26;
        if (v.chase) target *= 1.12;
        if (v.grappled > this.game.time.total) target *= 0.25;
        if (night) target = 0;
        const st = this._stormNow;
        if (st > 0.4) target *= 1 - st * 0.25;
      }
    } else if (v.state === 'fish') {
      // drift and turn slowly over the shoal while the nets are out
      v.heading += step * 0.18;
      target = 0.12;
    } else if (v.state === 'patrol') {
      v.heading += step * 0.35;
      target = def.speed * (v.grappled > this.game.time.total ? 0.08 : 0.3);
      const gw = this._giveWayCached(v, v.heading);
      const turn = def.turn * step;
      v.heading += Math.max(-turn, Math.min(turn, angDiff(gw.want, v.heading)));
      give = gw.f;
    }
    // keep clear of other hulls: ease off with the room ahead
    target *= give;
    // accelerate / brake
    const acc = target > v.speed ? 0.7 : 1.4;
    v.speed += Math.max(-acc * step, Math.min(acc * step, target - v.speed));
    if (v.speed > 0.01) {
      const nx = v.x + Math.cos(v.heading) * v.speed * step,
        nz = v.z + Math.sin(v.heading) * v.speed * step;
      const bow = Math.min(1, def.length * 0.4);
      let deepOK = def.clear < 2 || this.world.heightAt(nx + Math.cos(v.heading) * bow, nz + Math.sin(v.heading) * bow) < -(def.draft || 0.3) * 0.5;
      // (round 31) a great hull on patrol circles in open water only: a
      // carrier lay in the shallows beside a beach
      if (deepOK && v.state === 'patrol' && DEEP_WATER.has(v.kind) && this.nav.clearAt(nx + Math.cos(v.heading) * bow, nz + Math.sin(v.heading) * bow) < 2) deepOK = false;
      if (deepOK && this.nav.isWater(nx, nz) && this.nav.isWater(nx + Math.cos(v.heading) * bow, nz + Math.sin(v.heading) * bow)) {
        v.x = nx;
        v.z = nz;
        v.stuck = Math.max(0, v.stuck - step);
        this._wrapVessel(v);
      } else {
        v.speed *= 0.3;
        v.stuck += step;
        if (v.stuck > 3 && v.state === 'sail' && v.dest) {
          // re-plan around the obstacle
          v.stuck = 0;
          const p = this.seaPath(v, v.dest.x, v.dest.z);
          if (p) this.setPath(v, p);
          else if (v.state !== 'moored') this._failMission(v);
        }
      }
    }
    // the recent track, for the wake that follows the course
    const T = v.track || (v.track = []);
    const tl = T.length;
    const td = tl ? Math.hypot(v.x - T[tl - 2], v.z - T[tl - 1]) : 0;
    if (!tl || td > Math.max(0.15, def.length * 0.12)) {
      if (td > 3) T.length = 0; // a jump (snapped off a shoal): start afresh
      T.push(v.x, v.z);
      if (T.length > 48) T.splice(0, 2);
    }
    // animation state
    const sailing = v.state === 'sail' || v.state === 'patrol';
    a.furl += ((sailing && !night ? 0 : 1) - a.furl) * Math.min(1, step * 1.2);
    a.fill = this._sailFill(v);
    const rowing = def.oars && (v.state === 'sail' || v.state === 'patrol') && (v.role === 'galley' || v.speed > 0.1);
    a.oar += ((rowing ? 1 : 0) - a.oar) * Math.min(1, step * 2);
    a.row += step * (v.role === 'galley' ? 3.2 : 2.4) * (0.4 + Math.min(1, v.speed / def.speed));
  }

  // Round world: a vessel that sails off one edge of the whole-Earth map comes
  // back on at the other. Her position (and the one she had a tick ago, which
  // the renderer blends from), the route still to sail and her wake move by
  // one map width together, so nothing jumps; the crossing is logged.
  _wrapVessel(v) {
    const W = this.world.w;
    if ((v.x >= 0 && v.x < W) || !this.nav.wrap) return;
    const s = v.x < 0 ? W : -W;
    v.x += s;
    v.px += s;
    if (v.path) v.path = v.path.map((p, i) => (i & 1 ? p : p + s)); // (routes may be shared: a copy)
    const T = v.track;
    if (T) for (let i = 0; i < T.length; i += 2) T[i] += s;
    const C = this.crossings;
    C.n++;
    const dir = s < 0 ? 'east' : 'west';
    const rec = { t: this.game.time.total, year: Math.floor(this.game.time.total / YEAR), id: v.id, kind: v.kind, kingdom: v.kingdom, mission: v.mission?.type || null, z: +v.z.toFixed(1), dir, from: v.voyage?.fromName || null, to: v.voyage?.toName || null };
    C.log.push(rec);
    if (C.log.length > 400) C.log.shift();
    this.game.events.emit('fleet:crossed', { vessel: v, id: v.id, kind: v.kind, kingdom: v.kingdom, x: v.x, z: v.z, dir });
    // a realm's first ship across the ocean seam is remembered
    if (v.role !== 'fishing' && !this.firsts.has(v.kingdom + '|cross')) {
      this.firsts.add(v.kingdom + '|cross');
      const n = this.kname(v.kingdom);
      const nm = v.name ? `the ${v.def.name.toLowerCase()} ${v.name}` : `a ${v.def.name.toLowerCase()}`;
      this.note(`🧭 ${nm[0].toUpperCase() + nm.slice(1)} of ${n} sails ${dir} across the Atlantic, round the world`, 'good', { x: v.x, z: v.z }, 'cross' + v.kingdom, 1);
    }
  }
  // The Round world setting changed: relink the seam, and send every ship
  // whose route runs across a seam that has just closed (or could now be
  // shorter) on a fresh course.
  _syncWrap() {
    if (!this.nav.setWrap(geoWrapOn(this.world))) return;
    this._routes?.clear?.();
    this._berths.clear();
    const W = this.world.w;
    for (const v of this.list) {
      if (!v.alive || v.cls !== 'sea' || !v.path || !v.dest || v.state === 'sinking') continue;
      if (this.nav.wrap ? v.state !== 'sail' : !v.path.some((p, i) => !(i & 1) && (p < 0 || p >= W))) continue;
      const p = this.seaPath(v, v.dest.x, v.dest.z);
      if (p) this.setPath(v, p);
      else this._failMission(v);
    }
  }

  _windFactor(v) {
    const def = v.def;
    const wind = this.game.env?.wind || { x: 1, z: 0, strength: 0.3 };
    const along = Math.cos(v.heading) * (wind.x || 0) + Math.sin(v.heading) * (wind.z || 0);
    const s = wind.strength ?? 0.3;
    // engines: steam and motor ships care little for the wind
    if (def.sail === false) return 1.05;
    let f = 0.8 + (along * 0.5 + 0.5) * 0.35 * (0.6 + s);
    if (def.oars) f = Math.max(f, v.role === 'galley' ? 1 : 0.95);
    return Math.max(0.6, Math.min(1.3, f));
  }
  _sailFill(v) {
    const wind = this.game.env?.wind || { x: 1, z: 0, strength: 0.3 };
    const along = Math.cos(v.heading) * (wind.x || 0) + Math.sin(v.heading) * (wind.z || 0);
    return Math.max(0.4, Math.min(1, (0.55 + along * 0.35) * (0.6 + (wind.strength ?? 0.3))));
  }

  // ------------------------------------------------------------------ damage
  hurt(v, amount, cause = 'damage', by = null) {
    if (!v.alive || v.state === 'sinking' || !(amount > 0)) return;
    v.hp -= amount;
    v.lastHit = this.game.time.total;
    v.lastCause = cause;
    if (by) v.lastBy = by;
    if (v.hp <= 0) {
      v.hp = 0;
      this.lose(v, cause, by);
    }
  }

  // A vessel sinks (or a land vehicle is wrecked): debris, the event, the chronicle.
  lose(v, cause = 'lost', by = null) {
    if (!v.alive || v.state === 'sinking') return;
    const g = this.game;
    v.lostCause = cause;
    const info = { vessel: v, vehicle: v, id: v.id, kind: v.kind, kingdom: v.kingdom, cargo: v.cargo, cause, x: v.x, z: v.z, by: by ? { id: by.id, kind: by.kind, kingdom: by.kingdom } : null, voyage: v.voyage };
    if (v.cls === 'sea') {
      v.state = 'sinking';
      v.sink = 0.01;
      v.path = null;
      v.stateT = 0;
      this.totals.sunk++;
      // struck in a jetty's berths: the wreck drifts clear first (its
      // wreckage is strewn where she goes down, out of the way)
      const hb = this._inBerth(v.x, v.z, 0.5);
      v.wreckTo = hb ? this._wreckSpot(v, hb) : null;
      if (!v.wreckTo) this._wreckDebris(v);
      this._fx('splash', v.x, v.z, 0.8 + v.def.length * 0.4);
      // a grey-white pall over the water (the dark land smoke reads as brown there)
      if (cause === 'fire' || cause === 'battle' || cause === 'meteor' || cause === 'lightning') this._fx('smoke', v.x, v.z, 1.1, { dark: false, count: 2, y: 0.5 });
      this._sfx('splash', v.x, v.z);
    } else {
      v.state = 'wrecked';
      this._fx('debris', v.x, v.z, 0.9);
      this._fx('dust', v.x, v.z, 0.8);
      this.remove(v);
    }
    g.events.emit('fleet:lost', info);
    this._chronicleLoss(v, cause, by);
  }

  _chronicleLoss(v, cause, by) {
    const pos = { x: v.x, z: v.z };
    const who = this.kname(v.kingdom);
    const nm = v.name ? `the ${v.def.name.toLowerCase()} ${v.name}` : `a ${v.def.name.toLowerCase()}`;
    const Who = who[0].toUpperCase() + who.slice(1);
    if (v.cls === 'land') {
      if (cause === 'raided') this.note(`⚔ Raiders of ${by ? this.kname(by.kingdom) : 'the enemy'} seize ${nm} of ${who}`, 'war', pos, 'raid' + v.kingdom, 60);
      else if (v.def.siege) this.history(`${Who} loses ${nm} before the walls`, 'war', pos);
      return;
    }
    if (cause === 'battle' && by && v.role === 'fishing') {
      this.history(`${Who}'s fishing boat is sunk by ${by.kind === 'galley' ? 'galleys' : 'warships'} of ${this.kname(by.kingdom)}`, 'war', pos);
    } else if (cause === 'battle' && by && (v.role === 'galley' || v.role === 'cog')) {
      const key = 'sunkh' + v.kingdom + '-' + by.kingdom;
      const now = this.game.time.total;
      this._histT = this._histT || new Map();
      if (now - (this._histT.get(key) ?? -1e9) > 300) {
        this._histT.set(key, now);
        this.history(`${nm[0].toUpperCase() + nm.slice(1)} of ${who} is sunk by ${by.kind === 'galley' ? 'galleys' : 'warships'} of ${this.kname(by.kingdom)}`, 'war', pos);
      }
    } else if (cause === 'battle' && by) {
      this.note(`⚓ ${nm[0].toUpperCase() + nm.slice(1)} of ${who} is sunk by ${by.kind === 'galley' ? 'galleys' : 'warships'} of ${this.kname(by.kingdom)}`, 'war', pos, 'sunk' + v.kingdom + '-' + by.kingdom, 400);
    } else if (cause === 'storm' || cause === 'lightning') {
      this.note(`🌊 ${nm[0].toUpperCase() + nm.slice(1)} of ${who} founders in the storm`, 'disaster', pos, 'stormsink' + v.kingdom, 60);
    } else if (cause === 'serpent' || cause === 'monster') {
      this.note(`🌊 A sea monster drags ${nm} of ${who} beneath the waves`, 'disaster', pos, 'serpent' + v.kingdom, 60);
    } else if (v.role !== 'fishing' || cause === 'meteor' || cause === 'smite' || cause === 'tornado') {
      const why = { meteor: 'struck by a falling star', smite: 'smitten by the heavens', tornado: 'torn apart by a waterspout', tsunami: 'swamped by a great wave', aground: 'runs aground and breaks up', fire: 'burns to the waterline' }[cause] || 'is lost at sea';
      this.note(`🌊 ${nm[0].toUpperCase() + nm.slice(1)} of ${who} ${why.startsWith('runs') || why.startsWith('burns') || why.startsWith('is') ? why : 'is ' + why}`, 'disaster', pos, 'lost' + v.kingdom + cause, 60);
    }
  }

  // Disasters damage units in an area; ships and carts there take it too.
  damageArea(x, z, r, amount, cause = 'disaster') {
    if (!(amount > 0)) return;
    const mul = { meteor: 1.4, smite: 3, tornado: 2.4, lightning: 1.2, tsunami: 2, volcano: 1, earthquake: 0.6, golem: 0.8, fire: 0.6 }[cause] ?? 1;
    // aircraft in the sky over it: lightning, meteors and whirlwinds bring them down
    if (this.air.length && (cause === 'meteor' || cause === 'lightning' || cause === 'smite' || cause === 'tornado' || cause === 'volcano' || cause === 'storm'))
      for (const f of this.air) {
        if (!f.alive || f.cls !== 'air' || f.phase === 'crash') continue;
        const d = this.dist(f.x, f.z, x, z);
        if (d > r + 1.5) continue;
        f.hp -= amount * mul * 1.5 * Math.max(0.3, 1 - d / (r + 1.5));
        f.burning = 1;
        if (f.hp <= 0) this._crash(f, cause);
      }
    if (!this.list.length) return;
    for (const v of this.list) {
      if (!v.alive || v.state === 'sinking') continue;
      const d = this.dist(v.x, v.z, x, z);
      const R = r + v.def.size;
      if (d > R) continue;
      if (v.cls === 'sea' && (cause === 'earthquake' || cause === 'fire' || cause === 'lava')) continue;
      // (round 27) a fire engine or an ambulance at a burning town is built
      // and crewed for it: half the fire engines and a third of the
      // ambulances were lost, most of them where they were sent
      if (cause === 'fire' && SERVICE_KINDS.has(v.kind)) continue;
      const f = Math.max(0.25, 1 - d / Math.max(0.5, R));
      this.hurt(v, amount * mul * f, cause);
      if ((cause === 'meteor' || cause === 'lightning' || cause === 'smite') && v.alive && v.state !== 'sinking') v.burning = Math.min(1, v.burning + 0.5);
    }
  }
  _wrapDamage() {
    const U = this.game.units;
    if (!U || typeof U.damageArea !== 'function' || U.__fleetWrapped) return;
    const orig = U.damageArea.bind(U);
    U.damageArea = (x, z, r, amount, cause, ...rest) => {
      try {
        this.game.fleet?.damageArea?.(x, z, r, amount, cause);
      } catch (err) {
        console.error('[fleet] damageArea', err);
      }
      return orig(x, z, r, amount, cause, ...rest);
    };
    U.__fleetWrapped = true;
  }

  // ------------------------------------------------------------------ terrain
  _afterTerrain(r) {
    this._berths.clear();
    for (const v of this.list) {
      if (!v.alive || v.cls !== 'sea' || !v.path) continue;
      // re-check the remaining route where the land changed
      const P = v.path;
      let hit = false;
      for (let i = Math.max(0, v.pi - 2); i < P.length - 2 && !hit; i += 2) {
        const minx = Math.min(P[i], P[i + 2]),
          maxx = Math.max(P[i], P[i + 2]),
          minz = Math.min(P[i + 1], P[i + 3]),
          maxz = Math.max(P[i + 1], P[i + 3]);
        if (maxz < r.y0 - 1 || minz > r.y1 + 1) continue;
        // (a route across the Round world's seam runs on past the map's sides)
        const W = this.world.w;
        let inX = false;
        for (const s of this.nav.wrap ? [0, -W, W] : [0]) if (!(maxx + s < r.x0 - 1 || minx + s > r.x1 + 1)) inX = true;
        if (!inX) continue;
        if (!this.nav.los(P[i], P[i + 1], P[i + 2], P[i + 3], 0)) hit = true;
      }
      if (hit && v.dest) {
        const p = this.seaPath(v, v.dest.x, v.dest.z);
        if (p) this.setPath(v, p);
        else this._failMission(v);
      }
    }
  }

  // ------------------------------------------------------------------ effects
  _fx(type, x, z, scale = 1, opts = {}) {
    const g = this.game;
    if (!g.fx?.emit) return;
    const rig = g.cameraRig;
    if (rig && Math.hypot(rig.cur.x - x, rig.cur.z - z) > rig.cur.dist * 1.2 + 15) return;
    try {
      g.fx.emit(type, { x, y: opts.y, z }, { scale, ...opts });
    } catch {
      /* effects are optional */
    }
  }
  _sfx(name, x, z, vol = 0.6) {
    const g = this.game;
    const rig = g.cameraRig;
    if (!g.audio?.play || !rig || Math.hypot(rig.cur.x - x, rig.cur.z - z) > rig.cur.dist * 0.9 + 10) return;
    const now = g.time.realTime ?? 0;
    this._sfxT = this._sfxT || new Map();
    if (now - (this._sfxT.get(name) ?? -9) < 0.5) return;
    this._sfxT.set(name, now);
    try {
      g.audio.play(name, { pos: { x, z }, volume: vol });
    } catch {
      /* audio is optional */
    }
  }

  // Arrows and fire pots between ships: a splash when they miss, sparks or
  // flames where they strike.
  _shotsTick(step) {
    if (!this.shots.length) return;
    const keep = [];
    for (const s of this.shots) {
      s.t += step;
      if (s.t < s.dur) {
        keep.push(s);
        continue;
      }
      if (s.hit) {
        const v = this.byId.get(s.target);
        if (s.pot && v && v.alive && v.state !== 'sinking') v.burning = Math.min(1, v.burning + 0.45);
        if (s.pot) this._fx('fireball', s.x1, s.z1, 0.5, { y: 0.5 });
        else this._fx('sparks', s.x1, s.z1, 0.5, { y: 0.5 });
      } else if (this.nav.isWater(s.x1, s.z1)) this._fx('splash', s.x1, s.z1, s.pot ? 0.65 : 0.42);
    }
    this.shots = keep;
  }

  // Wreckage strewn where a ship goes down (once).
  _wreckDebris(v) {
    if (v._strewn) return;
    v._strewn = true;
    const n = Math.round(4 + v.def.length * 3);
    for (let i = 0; i < n; i++) this._addDebris(v.x + (this.rng() - 0.5) * v.def.length, v.z + (this.rng() - 0.5) * v.def.length * 0.6, i);
  }
  // Open water off a jetty, out of its berths, for a ship holed in them to
  // drift to: beyond the pier head, on the side she lay.
  _wreckSpot(v, h) {
    const nav = this.nav;
    const ex = h.x + h.dirX * pierEnd(h),
      ez = h.z + h.dirZ * pierEnd(h);
    const px = -h.dirZ,
      pz = h.dirX;
    const ac = (v.x - ex) * px + (v.z - ez) * pz;
    const side = ac > 0.2 ? 1 : ac < -0.2 ? -1 : v.seed > 0.5 ? 1 : -1;
    const comp = nav.comp(v.x, v.z);
    for (const [f, sd] of [
      [6.5, 3.6 * side],
      [7.5, 0],
      [3, 4.4 * side],
      [8.5, 4.5 * side],
      [6.5, -3.6 * side],
      [10, 0],
    ]) {
      const p = nav.waterNear(ex + h.dirX * f * BERTH + px * sd * BERTH, ez + h.dirZ * f * BERTH + pz * sd * BERTH, 2, 0.5);
      if (!p || nav.comp(p.x, p.z) !== comp || this._inBerth(p.x, p.z, 0.3)) continue;
      if (Math.hypot(p.x - v.x, p.z - v.z) > 12 || !nav.los(v.x, v.z, p.x, p.z, 0)) continue;
      return p;
    }
    return null;
  }

  _addDebris(x, z, i) {
    if (this.debris.length >= this.budget.debris) this.debris.shift();
    if (!this.nav.isWater(x, z)) return;
    // nothing floats in a berth: a ram's splinters there are carried out past the pier head
    const h = this._inBerth(x, z);
    if (h) {
      const al = (x - h.x - h.dirX * pierEnd(h)) * h.dirX + (z - h.z - h.dirZ * pierEnd(h)) * h.dirZ;
      const nx = x + h.dirX * (5.6 * BERTH - al),
        nz = z + h.dirZ * (5.6 * BERTH - al);
      if (!this.nav.isWater(nx, nz)) return;
      x = nx;
      z = nz;
    }
    this.debris.push({ x, z, rot: this.rng() * 6.3, spin: (this.rng() - 0.5) * 0.4, vx: (this.rng() - 0.5) * 0.6, vz: (this.rng() - 0.5) * 0.6, age: 0, life: 70 + this.rng() * 60, size: (0.6 + this.rng() * 0.7) * BERTH, type: i % 4, seed: this.rng() });
  }
  _debrisTick(step) {
    if (!this.debris.length) return;
    const wind = this.game.env?.wind || { x: 1, z: 0, strength: 0.3 };
    // wreckage the wind carries into a jetty's berths drifts back out
    if ((this._dbT = (this._dbT || 0) + step) >= 1) {
      this._dbT = 0;
      for (const d of this.debris) {
        const h = this._inBerth(d.x, d.z);
        if (h) {
          d.vx = d.vx * 0.3 + h.dirX * 1.1;
          d.vz = d.vz * 0.3 + h.dirZ * 1.1;
        }
      }
    }
    const keep = [];
    for (const d of this.debris) {
      d.age += step;
      if (d.age > d.life) continue;
      d.vx = d.vx * Math.exp(-step * 0.6) + wind.x * 0.04 * step;
      d.vz = d.vz * Math.exp(-step * 0.6) + wind.z * 0.04 * step;
      const nx = d.x + d.vx * step,
        nz = d.z + d.vz * step;
      if (this.nav.isWater(nx, nz)) {
        d.x = nx;
        d.z = nz;
      } else {
        d.vx = -d.vx * 0.3;
        d.vz = -d.vz * 0.3;
      }
      d.rot += d.spin * step;
      keep.push(d);
    }
    this.debris = keep;
  }

  _onLaw(key) {
    if (key == null || key === 'worldWrap') this._syncWrap();
    if (key == null || key === 'fleetSailing' || key === 'fleetNaval' || key === 'fleetColonize') {
      for (const v of this.list) if (v.alive && v.cls === 'sea' && v.state !== 'sinking') this._lawCheck(v);
    }
  }

  // ------------------------------------------------------------------ inspect & stats
  inspect(hit) {
    if (!hit) return null;
    const a = this.inspectAir?.(hit);
    if (a) return a;
    if (!this.list.length && !this.traffic.length) return null;
    let best = null,
      bd = Infinity;
    const pxR = Math.min(2.5, (hit.px || 0) * PICK_PX);
    for (const v of this.list) {
      if (!v.alive || v.state === 'sinking') continue;
      const d = Math.hypot(v.x - hit.x, v.z - hit.z);
      // (round 24: half-size craft) a world floor at close zoom, PICK_PX
      // screen pixels further out
      const r = Math.max(0.9 * VEHICLE.rel, v.def.size * (v.cls === 'sea' ? 1.1 : 0.9), pxR);
      if (d < r && d < bd) {
        bd = d;
        best = v;
      }
    }
    // (round 33) the street cars too, by the same rule (a light card)
    const car = this.carAt(hit.x, hit.z, Math.min(bd, Math.max(0.9 * VEHICLE.rel, KINDS.car.size * 0.9, pxR)));
    if (car) return this.describeCar(this.carHandle(car.c));
    if (!best) return null;
    return this.describe(best);
  }

  describe(v) {
    const civ = this.game.civ;
    const k = this.kingdom(v.kingdom);
    const def = v.def;
    const home = civ?.villages?.[v.home];
    const stats = [['Health', `${Math.max(0, Math.ceil(v.hp))} / ${v.maxHp}`], ['Doing', this.doingText(v)], ['Crew', v.kind === 'galley' ? `${v.crew} oarsmen and marines` : v.crew === 0 ? 'None (it steers itself)' : v.crew]];
    if (def.capacity || v.cargo) stats.push(['Cargo', cargoText(v.cargo)]);
    const aboard = v.cls === 'sea' ? this.aboard(v).length : 0;
    if (aboard) stats.push(['Aboard', `${aboard} ${v.cargo?.army ? 'soldiers' : 'passengers'}`]);
    const homeward = v.mission?.phase === 'home' || v.mission?.type === 'home';
    const homeName = home?.name || v.voyage?.fromName || 'home';
    if (v.voyage && v.state !== 'moored') stats.push(['Voyage', homeward ? `${v.voyage.toName || 'abroad'} → ${homeName}` : `${v.voyage.fromName || '—'} → ${v.voyage.toName || 'open sea'}`]);
    if (home) stats.push([v.cls === 'sea' ? 'Home port' : 'Home', home.name]);
    // speed only when it is really moving (a ship turning or waiting at anchor shows none)
    // (round 35: "paces/s"; a bare "15 paces" had no time in it)
    if (v.speed > 0.05 && v.alive) stats.push(['Speed', `${Math.max(1, Math.round(v.speed * 10))} ${v.cls === 'sea' ? 'knots' : 'paces/s'}`]);
    if (v.town != null) this._townRows(v, stats);
    stats.push(['Built', `year ${Math.floor(v.born / YEAR) + 1}`]);
    if (v.cls === 'sea' && this.hasTech(v.kingdom, 'astronomy')) stats.push(['Charts', 'sails by the stars, day and night']);
    return {
      // a craft outranks people merely standing beside it (units are 25)
      priority: v.cls === 'sea' ? 26 : 27,
      kind: v.cls === 'sea' ? 'vessel' : 'vehicle',
      building: v, // tracked by the inspector (it follows ref.x / ref.z)
      vessel: v,
      title: v.cls === 'sea' ? `${def.name} ${v.name}` : `${v.name} (${def.name.toLowerCase()})`,
      subtitle: `${k ? k.name : 'No realm'}${v.state === 'moored' ? ' · in port at ' + homeName : homeward ? ' · returning to ' + homeName : v.voyage?.toName ? ' · bound for ' + v.voyage.toName : ''}`,
      stats,
      x: v.x,
      z: v.z,
    };
  }

  doingText(v) {
    const m = v.mission;
    if (v.state === 'sinking') return 'Sinking!';
    if (m?.town) return this._townDoing(v);
    if (v.state === 'moored') return v.cls === 'sea' ? 'Moored at the jetty' : 'Resting';
    if (v.state === 'anchored') return this.isNight() ? 'At anchor for the night' : 'At anchor';
    if (v.state === 'fish') return 'Hauling nets over the shoal';
    if (v.state === 'break') return 'Cutting a channel through the ice';
    if (v.state === 'beach') return 'Drawn up on the beach';
    if (v.state === 'work') return m?.type === 'fire' ? 'Fighting the fire' : m?.type === 'medic' ? 'Tending the hurt' : m?.type === 'transit' ? 'At a stop' : 'At work';
    if (!m) return 'Under way';
    if (v.state === 'sail' && v.speed < 0.05) return this.isNight() && !this.hasTech(v.kingdom, 'astronomy') ? 'Waiting for daylight' : v.grappled > this.game.time.total ? 'Locked in a fight' : 'Coming about';
    switch (m.type) {
      case 'fish':
        return m.phase === 'home' ? 'Bringing the catch home' : 'Sailing out to the fishing grounds';
      case 'trade':
        return m.phase === 'home' ? 'Sailing home with silver' : 'Carrying goods to a friendly port';
      case 'colony':
        return m.phase === 'home' ? 'Returning home' : 'Carrying settlers to a new land';
      case 'army':
        return m.phase === 'home' ? 'Returning home' : 'Carrying an army across the water';
      case 'chart':
        return m.phase === 'home' ? 'Returning with new charts' : 'Charting distant coasts';
      case 'patrol':
        return v.target ? 'Engaging the enemy' : m.blockade != null ? 'Blockading an enemy harbor' : 'Patrolling the sea lanes';
      case 'voyage':
        return m.phase === 'home' ? 'Returning home' : 'On a voyage';
      case 'home':
        return 'Returning to port';
      case 'haul':
        return m.phase === 'home' ? 'Returning empty' : `Hauling ${cargoText(v.cargo)}`;
      case 'caravan':
        return m.phase === 'home' ? 'Returning with coin' : 'Bringing goods to a neighbor';
      case 'siege':
        if (v.def.gun && v.siegeTarget) return v.role === 'catapult' ? 'Shelling the walls' : 'Firing on the gates';
        return v.siegeTarget ? (v.role === 'catapult' ? 'Hurling stones at the walls' : 'Battering the gates') : 'Rolling with the army';
      case 'train':
        return m.phase === 'home' ? 'Running back down the line' : `Carrying ${cargoText(v.cargo)} along the line`;
      case 'drive':
        return 'Driving through the streets';
      case 'ice':
        return m.phase === 'home' ? 'Returning from the ice' : 'Bound for the ice';
      case 'ferry':
        return m.phase === 'home' ? 'Skimming home over the shallows' : 'Ferrying passengers to the beach';
      case 'cruise':
        return m.phase === 'home' ? 'Returning to port' : 'Patrolling its home waters';
      case 'fire':
        return m.phase === 'home' ? 'Returning to the station' : 'Racing to a fire';
      case 'medic':
        return m.phase === 'home' ? 'Taking the patient to care' : 'Racing to the hurt';
      case 'farm':
        return 'Working the fields';
      case 'transit':
        return 'Running its route';
      default:
        return 'Under way';
    }
  }

  stats() {
    let vessels = 0,
      vehicles = 0;
    for (const v of this.list) {
      if (!v.alive) continue;
      if (v.cls === 'sea') vessels++;
      else vehicles++;
    }
    return { vessels, vehicles };
  }

  // Trade lanes (for the renderer): routes of trading ships under way.
  lanes() {
    const out = [];
    for (const v of this.list) {
      if (!v.alive || !v.path || v.state !== 'sail') continue;
      if (v.role !== 'cog' && v.role !== 'carrack') continue;
      out.push({ id: v.id, kingdom: v.kingdom, path: v.path });
    }
    return out;
  }
}

export function angDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

// the first index of the sorted array a whose value is not below x
function lowerBound(a, x) {
  let lo = 0,
    hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

Object.assign(Fleet.prototype, missions, land, war, air, modern, traffic, town);
export { KINDS, SEA_KINDS, pathLength, SEA_LEVEL };
