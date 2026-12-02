import { TILE, TILE_INFO, FLORA, FLORA_INFO, SEA_LEVEL } from '../../world/constants.js';
import { CULTURES, personName, placeName, baseCulture } from './cultures.js';
import { BUILDING_TYPES, buildingLabel, costOf, canAfford, pay } from './catalog.js';
import { USE, YEAR, ADULT_AGE, ROT, ROT_DIR, SPIRAL, spiralCount, clamp } from './util.js';
import { geoDist } from '../../world/geo.js';
import { planner } from './planner.js';
import { brain } from './brain.js';
import { politics, relKey, WOUND_YEARS } from './politics.js';
import { editing } from './editing.js';
import { unlocks } from './unlocks.js';
import { tech, ERAS, TECHS, techById, LAST_ERA } from './tech.js';
import { modern } from './modern.js';
import { breadth } from './breadth.js';
import { renewal } from './renewal.js';
import { culture, TRAIT_INFO } from './culture.js';
import { realms } from './realms.js';
import { FOOTPRINT } from '../../core/scale.js';

// Civilization simulation: villages that grow from hamlets into walled
// cities, kingdoms with rulers, borders, diplomacy and war.
//
// PUBLIC CONTRACT (keep stable, others call these):
//   game.civ.kingdoms                    array of kingdom objects {id, name, color (hex), capital, alive, ...}
//   game.civ.villages                    array of village objects {id, name, kingdom, x, z, population, ...}
//   game.civ.buildings                   array of building objects (see BuildingRenderer)
//   game.civ.kingdomName(id) -> string
//   game.civ.kingdomColor(id) -> hex number
//   game.civ.foundVillage(tx, ty, opts?) -> village|null   (spawns settlers)
//       opts: {culture, kingdom, settlers, starter, silent, name}
//   game.civ.damageArea(x, z, radius, amount, cause)       (buildings take damage / burn)
//   game.civ.seedInitial(n)              create n starting settlements
// Building object fields read by BuildingRenderer:
//   {id, type, tx, ty, w, h (footprint tiles), x, z, rotation, kingdom, village,
//    level, progress (0..1 construction), hp, maxHp, burning (0..1), alive, style}
//   plus: y (levelled ground height), groundMin, upgrading, upgradeProgress, ruin, seed, rot (0..3)
// Extra helpers (additive): declareWar(a,b,reason), makePeace(a,b), rebel(village),
//   goldenAge(kingdomId), villageAt(x,z), kingdomAt(tx,ty), atWar(a,b), allied(a,b),
//   grantPlenty(village), version / stateVersion / fieldVersion / colorVersion counters.

// Growth budget: the world stays lively but bounded (performance target is
// about 1,000 units and 300-400 buildings on a 256 map).
// Budgets scale with map area (a = w*h / 256^2): a Huge 512 map tops out near
// 900 people and 900 buildings.
const VILLAGE_MAX_POP = 64; // legacy reference size (a town)
// the eight neighbours of a tile, in the order the territory fill visits them
// (round 37) milliseconds of town planning on any one tick (at least one
// town plans, and more when planning has cost more of late: see tick)
const PLAN_MS = 3;
// (round 43) a rail survey's slice of a tick (_realmJobs)
const RAIL_MS = 3;
// (round 43) game seconds a town waits after a field search found no room (_plan)
const PLOT_RETRY = 15;
// (round 37) milliseconds of a territory refresh on any one tick
const TERR_SLICE_MS = 2.5;
const TERR_DX = [1, -1, 0, 0, 1, 1, -1, -1];
const TERR_DY = [0, 0, 1, -1, 1, -1, 1, -1];
const TIER_POP = [40, 70, 115]; // village, town, city (capitals and ports grow larger)
// A town under this many people is small: births and newcomers favor it in a
// full world (_villageTick).
const SMALL_TOWN = 20;
// A town in want (on rations, not in famine) has children at this share of
// the usual rate (_villageTick).
const WANT_BIRTH = 0.35;
// What each finished monument gives its realm (techMod / techAdd keys).
const MONUMENT_FX = {
  vale: { mods: { 'loyalty+': 6, build: 1.15 }, text: 'its provinces hold fast to the crown' },
  dune: { mods: { gold: 1.5, 'loyalty+': 2 }, text: 'caravans come from every road' },
  frost: { mods: { research: 1.35 }, text: 'scholars gather to read its runes' },
  mire: { mods: { harvest: 1.15, birth: 1.15 }, text: 'the fields and the families flourish' },
  colossus: { mods: { 'loyalty+': 3, research: 1.1, march: 1.05 }, text: 'the people stand taller beneath it' },
};

// Each realm raises its own design (see archetypes wonder/statue variants).
const MONUMENT_TITLES = {
  wonder: {
    vale: ['Great Spire', 'Sky Cathedral', 'Bell Minster'],
    dune: ['Sun Pillar', 'Obelisk Court', 'Orb of Dawn'],
    frost: ['Rune Tower', 'Storm Hall', 'Four-Spired Hold'],
    mire: ['Sky Totem', 'Thunder Pole', 'Sun-Bird Mast'],
  },
};
function monumentTitle(type, style, variant) {
  return MONUMENT_TITLES[type]?.[style]?.[variant % 3] || null;
}

// Round 14 (docs/WORLD-SCALE.md): at the smaller world scale a village takes
// about a third of the land it did, so the world holds more of them: the
// people, building and village budgets grow by BUDGET (people 1.6x, villages
// 1.8x, buildings 1.7x per map area).
const BUDGET = { humans: 1.6, buildings: 1.7, villages: 1.8, start: 1.34 };
const BIG_EXP = 0.25,
  BIG_MAX = 1;
function budgets(w, h, area = w * h) {
  const a = area / (256 * 256);
  // (round 15) a big map holds more people, villages and buildings with its
  // land, moderately (the fourth root of the area beyond a Medium map, at
  // most +40%, for the Vast tick): the World Map (Vast, about 5x a Medium
  // map's habitable land) reached its cap of 1440 by Year 100, barely more
  // people than a Medium map. (Held at 1 for now: at +25% the Vast tick ran
  // about twice its budget; raise BIG_MAX again once it fits.)
  const big = a > 1 ? Math.min(BIG_MAX, Math.pow(a, BIG_EXP)) : 1;
  const humans = Math.round(Math.min(900, 850 * Math.pow(a, 0.04)) * big * BUDGET.humans);
  return {
    area: a,
    humans,
    buildings: Math.round(Math.min(920 * big, 300 * Math.pow(a, 0.8)) * BUDGET.buildings),
    // the people budget hardly grows with the map, so neither may the number
    // of villages sharing it: about 23 people a village on a Medium map
    // (the World Map had 55 villages of 15 and no cities)
    villages: Math.round(Math.min(30 * Math.pow(a, 0.55), humans / BUDGET.humans / 26) * BUDGET.villages),
    startVillages: Math.max(1, Math.round(3 * Math.pow(a, 0.7) * BUDGET.start)),
  };
}

export class Civilization {
  constructor(game) {
    this.game = game;
    this.world = game.world;
    this.kingdoms = [];
    this.villages = [];
    this.buildings = [];
    this.armies = [];
    this.expeditions = [];
    this.relations = new Map();
    this.version = 0; // structural changes (buildings added/removed/levelled)
    this.stateVersion = 0; // hp / progress / burning changes
    this.fieldVersion = 0; // plots / roads changed
    this.colorVersion = 0; // kingdom colours / ownership of villages changed
    this._init();
    game.units?.registerBrain?.('human', (u, dt) => this.think(u, dt));
    game.events.on('unit:death', ({ unit, cause }) => this._onDeath(unit, cause));
    game.events.on('world:height', (r) => this._onHeight(r));
    // Fleets (optional module) reports voyages; Civ applies the cargo
    game.events.on('fleet:arrived', (e) => this._onFleetArrived?.(e));
    // aircraft land and rockets reach orbit (Fleets air.js; modern.js applies them)
    game.events.on('fleet:landed', (e) => this._onAirLanded?.(e));
    game.events.on('fleet:orbit', (e) => this._onOrbit?.(e));
    game.events.on('fleet:lost', (e) => {
      const k = this.kingdoms[e?.kingdom ?? e?.vessel?.kingdom];
      if (k && (e?.cargo?.settlers || e?.cargo?.army)) this._history(`A ship of ${this._kn(k)} is lost at sea with all aboard`, 'bad', null);
    });
    game.events.on('laws', ({ key, value }) => {
      if ((key === 'civWars' || key == null) && !this.law('civWars')) this._endAllWars();
      if ((key === 'civDiplomacy' || key == null) && !this.law('civDiplomacy')) for (const r of this.relations.values()) r.ally = false;
      // settlers on the road turn back home
      if ((key === 'civExpansion' || key == null) && !this.law('civExpansion')) for (const e of [...this.expeditions]) this._abortExpedition(e);
    });
  }

  _init() {
    const w = this.world;
    this.rng = this.game.rng.fork('civ');
    this.budget = budgets(w.w, w.h, w.meta?.budgetArea); // World Map: scaled by habitable land
    this.use = new Uint8Array(w.size);
    this.plotOf = new Int16Array(w.size).fill(-1);
    this.reservedBy = new Int32Array(w.size);
    this.reservedT = new Float32Array(w.size);
    this.landId = new Int32Array(w.size);
    this._landSizes = new Map();
    this._terrBest = new Float32Array(w.size);
    this._terrOwner = new Int16Array(w.size);
    this._tPrevN = -1; // the next territory fill sweeps the whole map
    this._tFill = null; // (a territory fill under way, in slices)
    this._borders = new Map();
    this._bById = new Map();
    this.rockHits = new Map();
    this.regrow = [];
    this.usedNames = new Set();
    this._places = null; // real places on a World Map world (realms.js)
    this._nextBid = 1;
    this._nextPlot = 1;
    this._nextArmy = 1;
    this._nextExp = 1;
    this._timers = { b: 0, terr: 0, dip: 0, war: 0, regrow: 0, land: 0, loyal: 0 };
    this._pathBudget = 16;
    this._longBudget = 2;
    this._fxBudget = 0;
    this._seenFrame = -1;
    this._ticksSinceFrame = 0;
    this._famineNote = new Map();
    this._noteT = new Map();
    this.history = []; // full civ chronicle: {t, text, kind, x, z}
    this._techFirst = new Set();
    this._eraFirstY = null; // (tech.js: the year the first realm entered each era, for this world)
    this._eraLog = null; // (tech.js: the modern eras' latest entries, ENTRY_CAP)
    this._eraYearC = null; // (tech.js: this world's era years, ERA_JITTER)
    this._initModern(); // rails, power lines (modern.js)
    this._initCultures();
    this.battles = [];
    this._computeLand();
  }

  // (round 45) a loaded save: every townsperson's sense of who is an enemy
  // (a function, so not in the save) comes back at once
  onLoad() {
    for (const u of this.game.units?.list || []) if (u?.data?.civ && !u.data.hostile) u.data.hostile = (o) => this.hostileTo(u, o);
    this._modernOnLoad?.(); // (round 45: the realm survey under way, the highway maps)
  }

  reset() {
    this.kingdoms.length = 0;
    this.villages.length = 0;
    this.buildings.length = 0;
    this.armies.length = 0;
    this.expeditions.length = 0;
    this.relations.clear();
    this._warChanged();
    this._jobQ = null;
    this.__walkCost = null;
    this.__roadCost = null;
    this._wcDirty = true; // (the walkers' map of pieces: brain.js _walkComp)
    this._init();
    this.version++;
    this.stateVersion++;
    this.fieldVersion++;
    this.colorVersion++;
  }

  // ------------------------------------------------------------------ contract
  kingdomName(id) {
    return this.kingdoms[id]?.name || 'Wanderers';
  }
  kingdomColor(id) {
    return this.kingdoms[id]?.color ?? 0xffffff;
  }
  village(id) {
    return this.villages[id] || null;
  }
  buildingById(id) {
    return this._bById.get(id) || null;
  }
  kingdomAt(tx, ty) {
    const w = this.world;
    if (!w.inBounds(tx, ty)) return null;
    const o = w.owner[w.idx(tx, ty)];
    return o >= 0 ? this.kingdoms[o] || null : null;
  }
  villageAt(x, z, maxD = 30) {
    let best = null,
      bd = maxD;
    for (const v of this.villages) {
      if (!v.alive) continue;
      const d = geoDist(this.world, v.cx, v.cz, x, z);
      if (d < bd) {
        bd = d;
        best = v;
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ people
  spawnHuman(v, x, z, opts = {}) {
    const g = this.game;
    const rng = this.rng;
    const sex = opts.sex || (rng.chance(0.5) ? 'm' : 'f');
    const culture = opts.culture || v.culture;
    const given = personName(culture, sex, rng);
    const w = this.world;
    // make sure we stand on walkable ground
    let sx = x,
      sz = z;
    if (!w.isWalkable(Math.floor(sx), Math.floor(sz))) {
      const n = spiralCount(4);
      for (let k = 0; k < n; k++) {
        const [dx, dy] = SPIRAL[k];
        if (w.isWalkable(Math.floor(x) + dx, Math.floor(z) + dy)) {
          sx = Math.floor(x) + dx + 0.5;
          sz = Math.floor(z) + dy + 0.5;
          break;
        }
      }
    }
    const u = g.units.spawn('human', sx, sz, {
      kingdom: v.kingdom,
      village: v.id,
      age: opts.age ?? rng.float(18, 34),
      sex,
      name: given,
      data: { culture, civ: { task: null, given, home: opts.home ?? -1, lastBirth: -999 } },
    });
    if (!u) return null;
    u.data.hostile = (o) => this.hostileTo(u, o);
    v.members.add(u);
    return u;
  }

  _moveMember(u, v) {
    const old = this.villages[u.village];
    old?.members.delete(u);
    v.members.add(u);
    u.village = v.id;
    u.kingdom = v.kingdom;
    if (u.data.civ) {
      u.data.civ.task = null;
      u.data.civ.army = null;
    }
    if (u.job === 'king' && this.kingdoms[v.kingdom]?.ruler !== u.id) u.job = null;
  }

  _removeMember(u) {
    const old = this.villages[u.village];
    old?.members.delete(u);
    u.village = -1;
    if (u.job !== 'child') u.job = null;
    if (u.data.civ) u.data.civ.task = null;
  }

  _onDeath(u, cause) {
    if (!u || u.species !== 'human') return;
    this._deathNote(u, cause);
    const v = this.villages[u.village];
    v?.members.delete(u);
    const t = u.data?.civ?.task;
    if (t && t.i != null) this._release(t.i, u);
    const k = this.kingdoms[u.kingdom];
    if (k) {
      if (cause === 'killed') k.warLosses++;
      if (k.alive && k.ruler === u.id) {
        this._lastRulerId = u.id;
        // keep a short record of how reigns end (inspect / tuning)
        const rs = this.reignEnds || (this.reignEnds = []);
        rs.push({ cause, age: Math.floor(u.age), reign: Math.round((this.game.time.total - (u.data.civ?.crownedAt ?? this.game.time.total)) / YEAR) });
        if (rs.length > 40) rs.shift();
        this._succession(k, u.name || 'The ruler');
        this._lastRulerId = null;
      }
    }
  }

  // ------------------------------------------------------------------ founding
  _newVillage(k, culture, hx, hy, name = null) {
    const v = {
      id: this.villages.length,
      name: name || placeName(culture, this.rng, this.usedNames),
      kingdom: k.id,
      culture,
      alive: true,
      tx: hx,
      ty: hy,
      cx: hx + 1.5,
      cz: hy + 1.5,
      x: hx + 1.5,
      z: hy + 1.5,
      hall: null,
      buildings: [],
      members: new Set(),
      pop: 0,
      population: 0,
      adults: 0,
      children: 0,
      housing: 0,
      food: 50,
      wood: 24,
      stone: 10,
      gold: 0,
      foodCap: 160,
      plots: [],
      fieldCount: 0,
      roadTiles: [],
      radius: 9 * FOOTPRINT.scale,
      buildRadius: 7 * FOOTPRINT.scale,
      tier: 0,
      founded: this.game.time.total,
      lastExpand: this.game.time.total,
      lastImmigrant: this.game.time.total,
      loyalty: 80,
      starving: false,
      jobCount: {},
      produced: {},
      landId: this.landId[hy * this.world.w + hx],
      cultureMix: { [culture]: 1 },
      ore: 0,
      _acc: this.rng.next(),
      _planAcc: this.rng.next() * 3,
      _jobAcc: this.rng.next() * 2.5,
      _loyAcc: this.rng.next() * 5,
      _plotFailT: -1e9, // (round 43: the last field search that found no room, _plan)
    };
    this.villages.push(v);
    k.villages.push(v.id);
    if (k.capital < 0) k.capital = v.id;
    return v;
  }

  foundVillage(tx, ty, opts = {}) {
    const g = this.game;
    const w = this.world;
    if (!w.inBounds(tx, ty)) return null;
    const spot = this._hallSpotNear(tx, ty, opts.searchR ?? 7);
    if (!spot) {
      if (!opts.silent) g.notify('There is no room to found a village here.', 'bad', { x: tx + 0.5, z: ty + 0.5 });
      return null;
    }
    const [hx, hy] = spot;
    const culture = opts.culture || this._cultureAt(hx + 1, hy + 1);
    let k = opts.kingdom != null ? this.kingdoms[opts.kingdom] : null;
    const newKingdom = !k || !k.alive;
    // World Map: villages take the real names of the cities around them
    const vname = opts.name || this._realPlaceName(newKingdom ? null : k, hx + 1, hy + 1, opts.nameFrom) || placeName(culture, this.rng, this.usedNames);
    if (opts.name) this.usedNames.add(opts.name);
    if (newKingdom) {
      // a real realm (World Map) keeps its plain name: "Japan", not "Kingdom of Japan"
      k = this.createKingdom(culture, { baseName: opts.realmName || vname, name: opts.realmName, color: opts.color, x: hx + 1.5, z: hy + 1.5, parent: opts.parent, wanderers: opts.wanderers });
      if (opts.realmName) {
        k.plain = true;
        k.realm = opts.realmIdx ?? -1;
      }
    }
    const v = this._newVillage(k, culture, hx, hy, vname);

    // hall faces the most open direction
    let bestRot = 0,
      bestFree = -1;
    for (let r = 0; r < 4; r++) {
      const [dx, dz] = ROT_DIR[r];
      let free = 0;
      for (let s = 2; s <= 7; s++)
        for (let o = -3; o <= 3; o++) {
          const x = hx + 1 + dx * s + dz * o,
            y = hy + 1 + dz * s + dx * o;
          if (w.inBounds(x, y) && this._tileFree(y * w.w + x) && w.slopeAt(x, y) < 0.9) free++;
        }
      if (free > bestFree) {
        bestFree = free;
        bestRot = r;
      }
    }
    const hallDone = opts.hallProgress == null || opts.hallProgress >= 1;
    const hall = this.addBuilding(v, 'hall', hx, hy, bestRot, { complete: hallDone, progress: opts.hallProgress ?? 1 });
    // main street along the hall front, plus a lane leading away
    const [dx, dz] = ROT_DIR[bestRot];
    const fx = hx + 1 + dx * 2,
      fy = hy + 1 + dz * 2;
    const px = dz,
      pz = dx;
    const sl = (n) => FOOTPRINT.cells(n, 3);
    this._street(v, fx, fy, px, pz, sl(6));
    this._street(v, fx - px, fy - pz, -px, -pz, sl(5));
    this._street(v, fx + dx, fy + dz, dx, dz, sl(5));
    if (this.rng.chance(0.6)) {
      // a back lane so the village does not grow on one side only
      const bx = hx + 1 - dx * 2,
        by = hy + 1 - dz * 2;
      this._street(v, bx, by, -dx, -dz, sl(4));
    }

    if (opts.starter) {
      const nHouses = opts.houses ?? 3;
      for (let i = 0; i < nHouses; i++) {
        const b = this.placeAlongRoad(v, 'house');
        if (b) this._completeInstantly(b);
      }
      const p = this._planPlot(v);
      if (p) this._tillInstantly(v, p, true);
      const p2 = this._planPlot(v);
      if (p2 && opts.houses !== 1) this._tillInstantly(v, p2, this.rng.chance(0.5));
      v.food = 70;
      v.wood = 30;
      v.stone = 14;
    }
    this._updateVillageDerived(v);

    // settlers
    const settlers = opts.units || [];
    if (settlers.length) {
      for (const u of settlers) if (u.alive) this._moveMember(u, v);
    } else {
      const n = opts.settlers ?? 10;
      const houses = v.buildings.filter((b) => b.type === 'house');
      const ages = [this.rng.float(34, 52)];
      for (let i = 1; i < n; i++) ages.push(i < n - 3 ? this.rng.float(17, 34) : i < n - 1 ? this.rng.float(11, 15) : this.rng.float(3, 9));
      for (let i = 0; i < n; i++) {
        const a = this.rng.float(0, Math.PI * 2);
        const r = this.rng.float(0.8, 2.6);
        const home = houses.length ? houses[i % houses.length].id : -1;
        this.spawnHuman(v, hall.doorX + Math.cos(a) * r, hall.doorZ + Math.sin(a) * r, { age: ages[i], sex: i % 2 ? 'f' : 'm', home });
      }
      if (!opts.silent) g.fx?.burst?.('spawn', { x: hall.doorX, z: hall.doorZ }, 6);
    }
    if (newKingdom) {
      let ruler = null;
      for (const u of v.members) if (u.age >= ADULT_AGE + 2 && (!ruler || u.age > ruler.age)) ruler = u;
      if (ruler) this.crown(k, ruler);
      if (!opts.silent) this._note(`${k.plain ? k.name : 'The ' + k.name} rises at ${v.name}`, 'good', { x: v.cx, z: v.cz });
      if (!opts.silent) this._sfx('bell', v.cx, v.cz, 0, true);
    }
    this._assignJobs(v);
    this._territory(v);
    this.colorVersion++;
    return v;
  }

  _completeInstantly(b) {
    b.progress = 1;
    b.constructing = false;
    b.hp = b.maxHp;
    this.version++;
  }

  _tillInstantly(v, plot, plant) {
    const w = this.world;
    for (const i of plot.tiles) {
      const x = i % w.w,
        y = (i / w.w) | 0;
      w.setType(x, y, TILE.FARMLAND);
      if (plant) w.setFlora(x, y, FLORA.WHEAT, 0.25 + this.rng.next() * 0.65);
      else w.setFlora(x, y, FLORA.NONE);
    }
    this.fieldVersion++;
  }

  seedInitial(n = 3) {
    // "Latest era" is kept with one world only (laws.js perWorld): a new
    // world made in the same page starts at Future again, and says so (a cap
    // of Hearth carried over silently froze research on a fresh seed)
    const cap = Math.round(this.law('civEraCap', LAST_ERA));
    if (cap < LAST_ERA) {
      if (this.game.setLaw) this.game.setLaw('civEraCap', LAST_ERA);
      else if (this.game.laws) this.game.laws.civEraCap = LAST_ERA;
      this.game.notify?.(`World Law "Latest era" was ${ERAS[cap]?.name || 'Hearth'} on the last world; this new world may reach ${ERAS[LAST_ERA]?.name || 'Future'}`, 'info');
    }
    // the default of three starting villages grows with the map
    const explicit = this.game.params?.raw?.has?.('civs');
    if (!explicit && (n == null || n === 3)) n = this.budget.startVillages;
    n = n ?? 3;
    if (!(n > 0)) return;
    this._computeLand();
    // World Map: real countries at their capitals and largest cities
    if (this.seedRealRealms(explicit ? n : null)) {
      this._territory();
      this.world.flushDirty?.();
      return;
    }
    const sites = this._pickStartSites(n);
    for (const s of sites) {
      this.foundVillage(s.tx, s.ty, { culture: s.culture, starter: true, settlers: 10 + this.rng.int(0, 2), silent: true });
    }
    this._kingdomTotals?.(); // realm cards show their people from the first frame
    this._territory();
    this.world.flushDirty?.();
  }

  // ------------------------------------------------------------------ expansion
  _tryExpand(v) {
    const now = this.game.time.total;
    if (!this._kLaw(v.kingdom, 'civExpansion')) return false;
    if (v.pop < (this._crowd() < 0.3 ? 18 : 24) || v.food < 50 || v.starving) return false;
    const crowd = this._crowd();
    if (now - v.lastExpand < YEAR * (5 + crowd * 10)) return false;
    const k = this.kingdoms[v.kingdom];
    if (!k || now - (k.lastExpand || -999) < YEAR * (2.5 + crowd * 6)) return false;
    const aliveVillages = this.villages.filter((o) => o.alive).length;
    if (aliveVillages >= this.budget.villages || k.villages.length >= 14 || (aliveVillages >= 12 && k.villages.length >= 5 && k.villages.length > 0.33 * aliveVillages)) return false; // a hegemon stops growing (only in a settled world)
    // a full world founds no more hamlets: they would only dwindle and be
    // merged away (round 22: 123 of 180 founded were; _villageTick)
    // (founding stops, and the merging starts, at nine tenths of the village
    // limit: at four fifths the world kept only 44 towns)
    if (aliveVillages >= this.budget.villages * 0.9 && (this.game.units.count?.('human') ?? 0) > this._humanCap() * 0.85) return false;
    if (this.expeditions.some((e) => e.from === v.id)) return false;
    v.lastExpand = now;
    const site = this._findExpansionSite(v);
    if (!site) return false;
    return this._startExpedition(v, site);
  }

  _findExpansionSite(v) {
    const rng = this.rng;
    const w = this.world;
    let best = null,
      bs = -Infinity;
    // first choice: resettle an abandoned village nearby (its fields and roads remain)
    for (const o of this.villages) {
      if (o.alive || o.resettled) continue;
      const d = geoDist(this.world, o.cx, o.cz, v.cx, v.cz);
      const F = FOOTPRINT.scale;
      if (d < 14 * F || d > 60 * F || o.landId !== v.landId) continue;
      const i = Math.floor(o.cz) * w.w + Math.floor(o.cx);
      if (w.owner[i] >= 0 && w.owner[i] !== v.kingdom) continue;
      if (this.villages.some((x) => x.alive && geoDist(this.world, x.cx, x.cz, o.cx, o.cz) < 14 * F)) continue;
      const sc = 400 - d;
      if (sc > bs) {
        bs = sc;
        best = { tx: Math.floor(o.cx), ty: Math.floor(o.cz), resettle: o.id };
      }
    }
    if (best) return best;
    // (a big map's settlers go further: the same villages cover wider land)
    // (villages are FOOTPRINT-sized: they settle closer together, more of them)
    const spread = this._villageSpread() * FOOTPRINT.scale;
    const reach = (this._crowd() > 0.6 ? 70 : 44) * spread; // a full realm looks further afield
    const gap = 18 * spread;
    for (let k = 0; k < 90; k++) {
      const a = rng.float(0, Math.PI * 2),
        r = rng.float(20 * spread, reach);
      const tx = Math.floor(v.cx + Math.cos(a) * r),
        ty = Math.floor(v.cz + Math.sin(a) * r);
      if (!w.inBounds(tx, ty)) continue;
      const i = ty * w.w + tx;
      if (this.landId[i] !== v.landId) continue;
      if (w.owner[i] >= 0 && w.owner[i] !== v.kingdom) continue;
      let tooClose = false;
      for (const o of this.villages) if (o.alive && geoDist(this.world, o.cx, o.cz, tx, ty) < gap) tooClose = true;
      for (const e of this.expeditions) if (geoDist(this.world, e.site.tx, e.site.ty, tx, ty) < gap) tooClose = true;
      if (tooClose) continue;
      const s = this._scoreSite(tx, ty, { kingdom: v.kingdom, minSpace: 95 });
      if (s < 0) continue;
      // unclaimed land is the prize
      const sc = s - Math.abs(r - 27 * spread) * 1.2 + (w.owner[i] < 0 ? 40 : 0) + rng.next() * 10;
      if (sc > bs) {
        bs = sc;
        best = { tx, ty };
      }
    }
    return best;
  }

  _startExpedition(v, site) {
    const adults = [...v.members].filter((u) => u.alive && u.age >= ADULT_AGE && u.job !== 'king' && u.job !== 'soldier' && !u.data.civ?.army);
    const kids = [...v.members].filter((u) => u.alive && u.age < ADULT_AGE && u.age > 6);
    const men = adults.filter((u) => u.sex === 'm'),
      women = adults.filter((u) => u.sex === 'f');
    const take = [...men.slice(0, 3), ...women.slice(0, 3), ...kids.slice(0, 1)];
    if (take.length < 5) return false;
    const exp = { id: this._nextExp++, kingdom: v.kingdom, from: v.id, site, members: new Set(take), leader: take[0].id, t: this.game.time.total, village: null };
    for (const u of take) {
      v.members.delete(u);
      u.job = u.age >= ADULT_AGE ? null : 'child';
      u.data.civ.task = { kind: 'migrate', exp: exp.id };
    }
    this.expeditions.push(exp);
    this.kingdoms[v.kingdom].lastExpand = this.game.time.total;
    return true;
  }

  _settleExpedition(exp, u) {
    if (exp.village != null) return;
    const from = this.villages[exp.from];
    const k = this.kingdoms[exp.kingdom];
    const members = [...exp.members].filter((m) => m.alive);
    // far-flung colonies sometimes strike out on their own as a new realm
    const cap = k ? this.villages[k.capital] : null;
    const far = cap ? geoDist(this.world, cap.cx, cap.cz, u.x, u.z) : 0;
    // (distance measured in this map's village spacing, so big maps' wider
    // settling reach does not make every colony a new realm)
    const independent = !k || !k.alive || (this.law('civNewKingdoms') && this.rng.chance(this._splinterOdds(k, far / this._villageSpread())));
    if (exp.site.resettle != null) {
      const old = this.villages[exp.site.resettle];
      if (old) {
        old.resettled = true;
        this._clearRuins(old.cx, old.cz, 9);
      }
    }
    const nv = this.foundVillage(Math.floor(u.x), Math.floor(u.z), {
      kingdom: independent ? null : k.id,
      parent: independent && k ? k.id : undefined,
      nameFrom: exp.kingdom,
      culture: from?.culture,
      units: members,
      hallProgress: 0.12,
      searchR: 9,
      silent: true,
    });
    if (!nv) return this._abortExpedition(exp);
    exp.village = nv.id;
    this._sfx('bell', nv.cx, nv.cz, 2);
    nv.food = 30;
    nv.wood = 26;
    nv.stone = 6;
    if (from && from.alive) {
      const p = Math.min(from.food * 0.2, 30);
      from.food -= p;
      nv.food += p;
    }
    for (const m of members) {
      m.data.civ.task = null;
      if (m.age >= ADULT_AGE) m.job = 'builder';
    }
    this.expeditions = this.expeditions.filter((e) => e !== exp);
    if (from && from.alive) this.connectVillages(from, nv);
    const kk = this.kingdoms[nv.kingdom];
    if (independent && kk) {
      kk.parent = exp.kingdom;
      this._note(`Settlers from ${from?.name || 'afar'} found ${this._theK(kk)}`, 'good', { x: nv.cx, z: nv.cz });
      this._noteT.set('settle' + exp.kingdom, this.game.time.total);
    } else this._note(`Settlers found ${nv.name}`, 'good', { x: nv.cx, z: nv.cz }, 'settle' + nv.kingdom, 150);
  }

  _clearRuins(x, z, r) {
    const w = this.world;
    for (const b of this.buildings) {
      if (b.alive || b.gone || Math.hypot(b.x - x, b.z - z) > r) continue;
      b.gone = true;
      for (let y = b.ty; y < b.ty + b.h; y++)
        for (let xx = b.tx; xx < b.tx + b.w; xx++) {
          const i = y * w.w + xx;
          if (this.use[i] === USE.RUIN) this.use[i] = USE.FREE;
        }
      this._bById.delete(b.id);
    }
    this.buildings = this.buildings.filter((b) => !b.gone);
    this.version++;
  }

  _abortExpedition(exp) {
    const from = this.villages[exp.from];
    for (const m of exp.members) {
      if (!m.alive) continue;
      if (from && from.alive) {
        from.members.add(m);
        m.village = from.id;
        m.kingdom = from.kingdom;
      } else m.village = -1;
      m.data.civ.task = null;
    }
    this.expeditions = this.expeditions.filter((e) => e !== exp);
  }

  // ------------------------------------------------------------------ tick
  tick(step) {
    const g = this.game;
    this._pathBudget = 16;
    this._longBudget = 2;
    // big maps at coarse steps (8x and above): see the village passes below
    // (and brain._pathTo: walkers far from the camera take at most
    // FAR_PATHS of a tick's searches)
    const coarseBig = step > 0.1 && this.world.size > 65536 * 2 && !globalThis.__lod8Off;
    this._coarseBig = coarseBig;
    // (round 21) smaller maps at the coarsest step (4/15, 16x and above) take
    // the big map's coarse intervals for the village tick and plan, the
    // buildings pass, territory and research (each covering its longer
    // interval as above); far walkers' path share stays big-map only
    const coarse = coarseBig || (step > 0.2 && !globalThis.__lod8Off);
    if (g.frame !== this._seenFrame) {
      this._seenFrame = g.frame;
      this._ticksSinceFrame = 0;
    } else this._ticksSinceFrame++;
    this._fxBudget = Math.min(6, this._fxBudget + step * (g.settings?.powerSaver ? 12 : 25));
    // Many villages (Medium holds about twice round 13's): the village tick,
    // job assignment and planning run up to half as often, each call covering
    // the longer interval (the village tick takes it as its dt, planning may
    // start proportionally more works), so towns grow as before for less
    // work; each village keeps its own phase, so the work stays spread.
    let nv = 0;
    for (const v of this.villages) if (v.alive) nv++;
    this._aliveN = nv;
    // big maps at coarse steps (8x and above): the village passes run a
    // further half as often, each covering the longer interval as above, and
    // the realm-wide passes below (buildings, research, unlocks, territory)
    // run less often or on ticks of their own, so the coarse tick holds its
    // budget
    const base = clamp(nv / 32, 1, 2);
    const rate = base * (coarse ? 1.5 : 1);
    // (job assignment keeps the big-map-only stretch: idle hands wait no longer on a smaller map)
    const jobRate = base * (coarseBig ? 1.5 : 1);
    this._planMul = rate;
    // (round 35) at most a slice of the towns plan on any one tick: half as
    // many again as the turns would bring on average, and never fewer than
    // one. A big modern town's plan (its unlocks and modern works) costs a
    // few milliseconds, and towns whose turns fell together planned in one
    // tick (the Year 600 midday ticks of 16-21 ms). A town held back plans
    // on a following tick and its next turn counts from then, so the turns
    // spread out over the round instead of meeting again.
    const planEvery = 3 * rate;
    const planDue = this._planDue || (this._planDue = []);
    planDue.length = 0;
    for (const v of this.villages) {
      if (!v.alive) continue;
      if ((v._acc += step) >= rate) {
        v._acc -= rate;
        this._villageTick(v, rate);
        if (!v.alive) continue;
      }
      if ((v._jobAcc += step) >= 2.5 * jobRate) {
        v._jobAcc -= 2.5 * jobRate;
        this._assignJobs(v);
      }
      // (a plan cut short after a stage goes on at its next stage)
      if ((v._planAcc += step) >= planEvery || v._planStage) planDue.push(v);
      if ((v._loyAcc += step) >= 5) {
        v._loyAcc -= 5;
        this._loyalty(v);
      }
    }
    // (round 37) The slice is a budget in milliseconds, not a count of
    // towns: a tick plans towns until PLAN_MS have gone, or half as much
    // again as planning has cost a tick of late if that is more (so over the
    // round every town plans as often as before), and always at least one.
    // A count let three big modern towns plan in one tick (single plans of
    // up to 40 ms, Year 600 ticks of 16-20 ms).
    let planMs = 0;
    if (planDue.length) {
      const budget = globalThis.__planCapOff ? Infinity : Math.max(PLAN_MS, (this._planAvg || 0) * 1.5);
      // (those held back or cut short on an earlier tick first)
      if (planDue.length > 1) planDue.sort((a, b) => (b._planHeld || b._planStage ? 1 : 0) - (a._planHeld || a._planStage ? 1 : 0));
      const t0 = performance.now();
      let planned = 0;
      for (const v of planDue) {
        if (!v.alive) continue;
        if (planned && performance.now() - t0 >= budget) {
          if (!v._planStage) v._planHeld = true;
          continue;
        }
        if (!v._planStage) {
          v._planAcc = v._planHeld ? 0 : v._planAcc - planEvery;
          v._planHeld = false;
        }
        // (round 39) and the budget can stop a plan after one of its stages
        this._plan(v, t0 + budget);
        planned++;
      }
      planMs = performance.now() - t0;
    }
    this._planAvg = (this._planAvg || 0) * 0.97 + planMs * 0.03;
    if (this._railRun || this._jobQ?.length) this._realmJobs();
    const T = this._timers;
    if ((T.b += step) >= (coarse ? 1 : 0.5)) {
      this._buildingsTick(T.b);
      T.b = 0;
    }
    // (bigger maps refresh territory less often: the fill grows with the map,
    // about as fast as its area; at most every 12 s, under half a year)
    // (round 23: at the coarse steps a Medium map looks every 4 s instead of 2)
    // (round 37) a refresh under way goes on by a slice a tick
    if (this._tFill && !globalThis.__terrSliceOff) this._tFillRun(this._tFill, TERR_SLICE_MS);
    else if ((T.terr += step) >= 2 * Math.min(6, Math.max(coarse ? 2 : 1, this.world.size / 65536))) {
      T.terr = 0;
      // the full flood fill is costly on big maps: only when the realms changed
      // (round 25: at the coarse steps a change redraws at most every 8 s, a
      // half second of real time at 16x; a new or lost village still redraws
      // on the next look)
      this._territoryIfChanged(coarse ? 60 : 30, coarse ? 8 : 0);
    }
    if ((T.dip += step) >= 4) {
      T.dip = 0;
      this._diplomacy();
    }
    if ((T.war += step) >= 1) {
      T.war = 0;
      this._wars();
    }
    if ((T.cart = (T.cart || 0) + step) >= 8) {
      T.cart = 0;
      this._cartFood();
      this._retireOldKinds();
    }
    if ((T.regrow += step) >= 5) {
      T.regrow = 0;
      this._regrowTick();
    }
    if ((T.tower = (T.tower || 0) + step) >= 1) {
      T.tower = 0;
      this._towerTick();
    }
    // (research and the realm's stores on one tick, its unlocks and works
    // half an interval later, so the two passes never share a tick)
    const techEvery = coarse ? 3 : 2;
    if ((T.tech = (T.tech || 0) + step) >= techEvery) {
      this._researchTick(T.tech);
      T.tech = 0;
    }
    // (round 25) the realm's stores and gear on a timer of their own: at the
    // coarse steps every 6 s (a few tenths of a second of real time at 16x),
    // covering the interval (the smiths' work accrues by it), on a phase
    // apart from research and the unlocks
    // (round 37) each realm on a phase of its own (they all came due on one
    // tick: 16 ms calls on a Year 600 Medium map), as often as before, each
    // pass covering the time since that realm's last
    const invEvery = coarse ? 6 : techEvery;
    if (globalThis.__invTurnsOff) {
      if ((T.inv = (T.inv ?? 1.5) + step) >= invEvery) {
        this._inventoryTick(T.inv);
        T.inv = 0;
      }
    } else {
      const now = g.time.total;
      for (const k of this.kingdoms) {
        if (!k.alive) continue;
        if (k._invT == null) k._invT = now - 1.5 - ((k.id * 0.618034) % 1) * invEvery;
        const due = now - k._invT;
        if (due < invEvery) continue;
        k._invT = now;
        this._inventoryRealm(k, Math.min(due, invEvery * 3));
      }
    }
    if ((T.unl = (T.unl ?? 1) + step) >= techEvery) {
      this._wonderFx();
      this._unlockTick(T.unl);
      this._worksTick();
      T.unl = 0;
    }
    if ((T.cult = (T.cult || 0) + step) >= 5) {
      T.cult = 0;
      this._cultureTick();
    }
    if ((T.wander = (T.wander || 0) + step) >= 20) {
      T.wander = 0;
      this._wanderers();
    }
    if ((T.land += step) >= 30) {
      T.land = 0;
      this._computeLand();
    }
  }

  // (round 35) A realm's rail survey (a trial route for a new line, and the
  // network laid again) costs 7-20 ms on a Year 600 Medium map, and every
  // realm with railways is due one each 20 s (the power grid each 15 s). The
  // realms came due together on the same tick, every few seconds: Year 600
  // ticks of 40-80 ms of which the surveys took 20-58. Each now waits in a
  // queue and one runs a tick, at most a few ticks late, as often as before.
  _realmJob(type, k) {
    const q = this._jobQ || (this._jobQ = []);
    if (globalThis.__realmJobsOff) return type === 'rail' ? this._surveyRail(k) : type === 'hw' ? this._roadHw(k) : this._powerGrid(k);
    for (const j of q) if (j.type === type && j.k === k.id) return;
    q.push({ type, k: k.id });
  }
  // (round 43) A survey that lays a network still cost up to 80 ms after
  // Year 600, in one tick (its trial build tries each branch with up to
  // eight grid searches). It now runs as a generator (modern.js
  // _surveyRailG) for RAIL_MS a tick, taking up where it stopped on the
  // next, one at a time; the jobs behind it wait their turn as before. A
  // tick that has time left over takes the next jobs in the queue.
  _realmJobs() {
    const t0 = performance.now();
    // (globalThis.__railSliceOff: one job a tick, run to its end, as before)
    const whole = !!globalThis.__railSliceOff;
    const budget = whole ? Infinity : RAIL_MS;
    for (let first = true; ; first = false) {
      const R = this._railRun;
      if (R) {
        let r;
        do r = R.gen.next();
        while (!r.done && performance.now() - t0 < budget);
        if (!r.done) return;
        this._railRun = null;
        continue;
      }
      if (!this._jobQ?.length || (!first && (whole || performance.now() - t0 >= budget))) return;
      const j = this._jobQ.shift();
      const k = this.kingdoms[j.k];
      // (round 45: 'hw', a realm's highway between two of its towns, modern.js _roadHwG)
      if (!k?.alive || !k.villages?.length || (j.type !== 'hw' && !k.techs?.has(j.type === 'rail' ? 'railways' : 'electricity'))) continue;
      if (j.type === 'rail') this._railRun = { gen: this._surveyRailG(k), k: k.id };
      else if (j.type === 'hw') this._railRun = { gen: this._roadHwG(k), k: k.id };
      else this._powerGrid(k);
    }
  }

  _updateVillageDerived(v) {
    let housing = 0,
      foodCap = 90,
      houses = 0;
    v.hasWell = v.hasWindmill = v.hasWorkshop = v.hasForge = v.hasBarracks = false;
    v.docks = 0;
    for (const b of v.buildings) {
      if (!b.alive || b.constructing) continue;
      const def = BUILDING_TYPES[b.type];
      if (def.housing) housing += def.housing[b.level - 1] || 0;
      if (b.type === 'house') houses++;
      if (b.type === 'granary') foodCap += def.foodCap;
      if (b.type === 'hall') foodCap += 50 * b.level;
      if (b.type === 'well') v.hasWell = true;
      if (b.type === 'windmill') v.hasWindmill = true;
      if (b.type === 'workshop') {
        v.hasWorkshop = true;
        if (b.level >= 2) v.hasForge = true;
      }
      if (b.type === 'barracks') v.hasBarracks = true;
      if (b.type === 'docks') v.docks++;
    }
    v.housing = housing;
    v.houses = houses;
    v.foodCap = Math.round(foodCap * this.techMod(v.kingdom, 'foodCap'));
    // (design distances to tiles: villages pack into smaller circles at the world's scale)
    const F = FOOTPRINT.scale;
    v.buildRadius = (7 + v.tier * 2.5 + Math.sqrt(v.buildings.length) * 0.9) * F;
    v.radius = clamp(7 + 2.1 * Math.sqrt(v.pop) + v.tier * 2, 8, 24) * F;
    v.population = v.pop;
    v.x = v.cx;
    v.z = v.cz;
  }

  _villageTick(v, dt) {
    const g = this.game;
    const now = g.time.total;
    const w = this.world;
    let pop = 0,
      adults = 0,
      kids = 0;
    const jc = {};
    for (const u of v.members) {
      if (!u.alive) {
        v.members.delete(u);
        continue;
      }
      pop++;
      if (u.age >= ADULT_AGE) adults++;
      else kids++;
      if (u.job) jc[u.job] = (jc[u.job] || 0) + 1;
    }
    v.pop = pop;
    v.adults = adults;
    v.children = kids;
    v.jobCount = jc;
    this._updateVillageDerived(v);

    if (pop === 0 && !this.expeditions.some((e) => e.village === v.id)) {
      if (now - v.founded > 20) this._abandon(v, v.razed ? 'razed' : 'empty');
      return;
    }

    // food
    const golden = now < (this.kingdoms[v.kingdom]?.goldenUntil || 0);
    const season = g.time.season ?? 1.5;
    const winter = season >= 3;
    const mods = g.age?.mods || {};
    // winter: hearths burn and nothing grows, the granaries carry the village
    const yearNeed = (adults * 2 + kids * 1.3) * (winter ? v.winterNeed ?? 1.2 : 1); // (cold building and vertical farms ease it: breadth.js)
    // rationing: the cooks keep a reserve of a year and a half of food, more
    // through the long winter, in a war or a lean age; below it meals are
    // smaller (hunger settles higher, up to about 0.6) and the store lasts
    // longer. Nobody starves until the store is empty.
    const reserve = 1.5 + (winter ? 1.5 : 0) + (v.jobCount.soldier && this.warCount(v.kingdom) > 0 ? 1 : 0) + (this._easedMods().fertility < 0.9 ? 1 : 0);
    v.ration = Math.max(0.45, Math.min(1, 0.45 + (0.55 * v.food) / Math.max(1, yearNeed * reserve)));
    const eat = (yearNeed / YEAR) * dt * (0.4 + 0.6 * v.ration);
    v.food -= eat;
    // upkeep: firewood for every hearth and timber to keep roofs mended
    const nb = v.buildings.length;
    v.wood = Math.max(0, v.wood - ((pop * (winter ? 0.2 * (v.winterNeed ?? 1.2) / 1.2 : 0.09) + nb * 0.035) / YEAR) * dt);
    // storage: what does not fit in the stores rots or is carted off
    v.woodCap = 90 + (v.hasWorkshop ? 90 : 0) + (v.hall ? v.hall.level * 40 : 0) + v.tier * 40;
    v.stoneCap = 70 + (v.hasWorkshop ? 80 : 0) + (v.hall ? v.hall.level * 35 : 0) + v.tier * 40;
    // food spoils: a little always, a lot when the granaries are full to bursting
    v.food -= v.food * ((0.03 + (v.food > v.foodCap * 0.8 ? 0.12 : 0)) * (v.spoil ?? 1) / YEAR) * dt; // (Preservation keeps it: breadth.js)
    if (v.wood > v.woodCap) {
      const extra = v.wood - v.woodCap;
      v.wood = v.woodCap;
      let poor = null;
      for (const vid of this.kingdoms[v.kingdom]?.villages || []) {
        const o = this.villages[vid];
        if (o?.alive && o !== v && o.landId === v.landId && o.wood < (o.woodCap || 90) * 0.5 && (!poor || o.wood < poor.wood)) poor = o;
      }
      if (poor) poor.wood += extra * 0.8;
    }
    if (v.stone > v.stoneCap) v.stone = v.stoneCap;
    // gold: markets trade, road links carry merchants, soldiers draw pay
    const markets = v.buildings.reduce((n, b) => n + (b.alive && b.type === 'market' && !b.constructing ? 1 : 0), 0);
    v.gold += ((markets * (0.8 + pop * 0.02) * this.techMod(v.kingdom, 'gold') * (this.hasCultureTrait(v.culture, 'Mercantile') ? 1.4 : 1) + (v.tradeLinks || 0) * 0.35) / YEAR) * dt;
    if (markets && this.rng.chance(0.06 * dt)) {
      const m = v.buildings.find((b) => b.alive && b.type === 'market' && !b.constructing);
      if (m) this._sfx('coin', m.x, m.z, 3);
    }
    v.gold = Math.max(0, v.gold - (((v.jobCount.soldier || 0) * 0.04) / YEAR) * dt);
    v.gold = Math.min(v.gold, 30 + v.tier * 30);
    v.foodCap = Math.max(v.foodCap, 60);
    if (v.food > v.foodCap) v.food = v.foodCap;
    if (v.food <= 0) {
      v.food = 0;
      v.emptyT = (v.emptyT || 0) + dt;
      // only a true famine: stores empty for a while and no kin can send grain
      // (the town's need unmet: never while a store holds food)
      if (!v.starving && v.emptyT > 12) {
        v.starving = true;
        v.famineT = now;
        this._note(`Famine in ${v.name}`, 'bad', { x: v.cx, z: v.cz }, 'famine' + v.id, 400);
      }
    } else {
      v.emptyT = 0;
      if (v.food > pop * 0.6 + 3) v.starving = false;
    }
    // famine strikes hard but never wipes out a settlement: relief caravans and
    // foraging keep the last families alive
    // (enough to end the famine in a few years, not just to linger in it)
    // (a larger town forages too, if not enough to feed everyone)
    if (v.starving) v.food += ((pop <= 12 ? 3 : 1.5) * pop / YEAR) * dt;

    // crops ripen (farmers plant and harvest; growth is helped along here)
    const rain = g.env.weather?.type === 'rain' || g.env.weather?.type === 'storm';
    // the fields follow the year: green in spring, golden by autumn, reaped
    // and fallow under the winter snow (the granaries and root cellars feed
    // the village while the farmers thresh and mend)
    const seasonGrow = winter ? 0 : season < 1 ? 1.15 : season >= 2 ? 1.3 : 1;
    const fert = 1 + (this._easedMods().fertility - 1) * 0.5;
    // a drought (the Drought power) parches the fields: next to nothing grows
    const dry = now < (v.droughtUntil || 0);
    // (round 31) each new year of a drought spoils part of the stores again
    // (the first year's loss comes with the drought itself: drought())
    if (dry) {
      const yr = Math.floor(now / YEAR);
      if (v._dryYr == null) v._dryYr = yr;
      else if (yr !== v._dryYr) {
        v._dryYr = yr;
        v.food *= 0.7;
      }
    } else if (v._dryYr != null) v._dryYr = null;
    const growRate = (dt / 42) * (golden ? 1.3 : 1) * (rain ? 1.25 : 1) * seasonGrow * fert * this.techMod(v.kingdom, 'harvest') * (dry ? 0.04 : 1);
    if (winter && !dry) v.food += (v.jobCount.farmer || 0) * 0.6 * dt * fert;
    // spring sowing: seed is broadcast on the bare tilled fields of the village
    // (a handful of farmers could never resow every field one by one after the
    // winter, and a small town with wide fields went hungry until summer)
    const sow = season < 1.8 && !winter && !dry ? 0.05 * dt : 0;
    for (const p of v.plots) {
      let dirty = false;
      for (const i of p.tiles) {
        if (sow && w.flora[i] === FLORA.NONE && w.type[i] === TILE.FARMLAND && this.use[i] === USE.PLOT && this.rng.chance(sow)) {
          w.flora[i] = FLORA.WHEAT;
          w.floraGrowth[i] = 0.04;
          dirty = true;
          continue;
        }
        if (w.flora[i] !== FLORA.WHEAT) continue;
        if (winter && w.floraGrowth[i] < 0.98) {
          // unripe stalks wither: the field lies bare
          if (this.rng.chance(0.06 * dt)) {
            w.flora[i] = FLORA.NONE;
            w.floraGrowth[i] = 0;
            dirty = true;
          }
          continue;
        }
        const gOld = w.floraGrowth[i];
        if (gOld >= 1) continue;
        const gNew = Math.min(1, gOld + growRate * (0.6 + 0.4 * TILE_INFO[w.type[i]].fertile));
        w.floraGrowth[i] = gNew;
        if (Math.floor(gNew * 5) !== Math.floor(gOld * 5)) dirty = true;
      }
      if (dirty) w.markDirty('flora', p.x0, p.y0, p.x1, p.y1);
    }

    // births
    const humans = g.units.count?.('human') ?? 0;
    const crowd = this._crowd();
    const popCrowd = this._popCrowd || 0;
    const fullWorld = humans > this._humanCap() * 0.85;
    // the last places under the people limit are kept for the small towns:
    // in a full world every death was refilled by a birth in a big town, and
    // a lone hamlet of a dozen dwindled away (round 23)
    const tiny = pop < SMALL_TOWN;
    // (round 35) a town in want, on rations but not in famine, still sees a
    // child now and then (WANT_BIRTH of the usual rate): births stopped with
    // the stores below a year's worth, and a canning town in want through a
    // long drought lost a quarter of its people to old age alone
    // (round 37) ...and one the realm's tinned food has reached within the
    // year has children as a fed town does: an old canning town in want had
    // none in eight years of drought and lost 39% of its people to old age,
    // while towns of its size outside the drought held their numbers
    const fed = v.food > pop * 1.2 + (tiny ? 4 : 8) || now - (v._tinT ?? -1e9) < YEAR;
    if (pop < v.housing && pop < this._popCap(v) && !(fullWorld && pop > this._fullWorldRoom(v)) && (fed || v.food > pop * 0.2) && !v.starving && humans < this._humanCap() * (tiny ? 1 : 0.97) && this.rng.chance(Math.min(1, (1 - popCrowd * 0.85) * this._kLaw(v.kingdom, 'civGrowth', 1) * (v.policy?.growth ?? 1) * (fed ? 1 : WANT_BIRTH)))) {
      let father = false;
      for (const u of v.members) if (u.sex === 'm' && u.age >= 18 && u.age < 60) father = true;
      if (father) {
        for (const u of v.members) {
          if (u.sex !== 'f' || u.age < 18 || u.age > 45) continue;
          const d = u.data.civ;
          if (now - (d.lastBirth ?? -999) < YEAR * 2.5) continue;
          if (!this.rng.chance(0.022 * dt * (golden ? 1.8 : 1) * (tiny ? 1.5 : 1) * this._kLaw(v.kingdom, 'civGrowth', 1) * (v.policy?.growth ?? 1) * (mods.birth ?? 1) * this.techMod(v.kingdom, 'birth'))) continue;
          d.lastBirth = now;
          if (!d.spouse) {
            let mate = null;
            for (const m of v.members) if (m.sex === 'm' && m.age >= 18 && !m.data.civ?.spouse && (!mate || Math.abs(m.age - u.age) < Math.abs(mate.age - u.age))) mate = m;
            if (mate) {
              d.spouse = mate.id;
              mate.data.civ.spouse = u.id;
              this._bio(u, `Married ${mate.name} in ${v.name}`);
              this._bio(mate, `Married ${u.name} in ${v.name}`);
            }
          }
          const home = this._homeFor(v, u);
          // (round 35) born at home, at the family's door: a newborn appeared
          // beside its mother in the fields or the mine and spent its first
          // years "Toddling home" across town
          const bx = home && home.doorX != null ? home.doorX : u.x,
            bz = home && home.doorZ != null ? home.doorZ : u.z;
          const child = this.spawnHuman(v, bx + this.rng.float(-0.3, 0.3), bz + this.rng.float(-0.3, 0.3), { age: 0, home: home ? home.id : -1, culture: u.data.culture });
          if (child) {
            child.job = 'child';
            // remember the family, so grief stays within it
            if (child.data.civ) {
              child.data.civ.mother = u.id;
              if (d.spouse != null) child.data.civ.father = d.spouse;
            }
            this._fx('heal', child.x, child.z, 0.6);
          }
          break;
        }
      }
    }

    // in a full world, young families leave the crowded cities of the realm
    // for its hamlets (people move; the total stays within the budget)
    if (pop < 18 && v.housing - pop >= 2 && v.food > pop + 10 && fullWorld && now - (v.lastSettlers || 0) > YEAR * 4 && this.rng.chance(0.05 * dt)) {
      v.lastSettlers = now;
      let src = null;
      for (const vid of this.kingdoms[v.kingdom]?.villages || []) {
        const o = this.villages[vid];
        if (o?.alive && o !== v && o.pop > (this.budget.area > 1.5 ? 90 : 40) && o.landId === v.landId && (!src || o.pop > src.pop) && this._moveReach(o, v)) src = o;
      }
      if (src) {
        let moved = 0;
        for (const u of [...src.members]) {
          if (moved >= 3) break;
          if (!u.alive || u.age < ADULT_AGE || u.age > 40 || u.job === 'king' || u.job === 'soldier' || u.data?.civ?.army) continue;
          this._moveMember(u, v);
          moved++;
        }
        if (moved) this._history(`Families from ${src.name} settle in ${v.name}`, 'info', { x: v.cx, z: v.cz });
      }
    }
    // a dwindling hamlet in a full world gives up: its last families move to
    // the nearest town of the realm (nothing comes to refill a hamlet once the
    // world is full, and a dozen such remnants held the World Map's village
    // places while its towns stayed small); a village the player has named or
    // given policies is left alone
    if (fullWorld && pop <= 6 && now - v.founded > YEAR * 15 && !this._keyHeld?.(v) && this._aliveVillageCount() >= this.budget.villages * 0.9 && this.kingdoms[v.kingdom]?.capital !== v.id && !(v.colony && now - v.founded < YEAR * 30) && !v.player && !(v.policy && Object.keys(v.policy).length) && this.rng.chance(0.012 * dt)) {
      let to = null,
        td = 70 * Math.sqrt(this.budget.area);
      for (const vid of this.kingdoms[v.kingdom]?.villages || []) {
        const o = this.villages[vid];
        if (!o?.alive || o === v || o.landId !== v.landId || o.pop < 12 || o.starving || !this._moveReach(v, o)) continue;
        const d = geoDist(this.world, o.cx, o.cz, v.cx, v.cz);
        if (d < td) (td = d), (to = o);
      }
      if (to) {
        for (const u of [...v.members]) {
          if (!u.alive) continue;
          this._moveMember(u, to);
          if (u.data.civ) u.data.civ.task = { kind: 'arrive' };
        }
        this._history(`The last families of ${v.name} move to ${to.name}`, 'info', { x: to.cx, z: to.cz });
        this._abandon(v, 'silent');
        return;
      }
    }
    // newcomers drawn to prosperous settlements
    // (a camp short of hands or of a partner calls kin in sooner)
    const small = pop < 10;
    if ((v.housing - pop >= 3 || (small && v.housing - pop >= 1)) && v.food > pop * 2 + (small ? 6 : 20) && pop < 40 && now - v.lastImmigrant > (small ? 7 : 18) && humans < this._humanCap() * (small ? 0.99 : 0.8) && this.rng.chance((small ? 0.08 : 0.035) * dt * (1 - popCrowd * (small ? 0.5 : 1)) * this._kLaw(v.kingdom, 'civGrowth', 1) * (v.policy?.growth ?? 1))) {
      v.lastImmigrant = now;
      const a = this.rng.float(0, Math.PI * 2);
      const r = v.radius + 3;
      const x = v.cx + Math.cos(a) * r,
        z = v.cz + Math.sin(a) * r;
      if (w.isWalkable(Math.floor(x), Math.floor(z)) && this.landId[Math.floor(z) * w.w + Math.floor(x)] === v.landId) {
        const u = this.spawnHuman(v, x, z, { age: this.rng.float(17, 30) });
        if (u) u.data.civ.task = { kind: 'arrive' };
      }
    }

    // a kingdom's new era spreads through its towns building by building
    const K0 = this.kingdoms[v.kingdom];
    let era = Math.min(LAST_ERA, K0?.era ?? 0);
    if (era < 1 && K0 && this.hasTech(K0.id, 'masonry')) era = 1; // masons build in stone from the start
    // a realm of masters gilds its capital and cities (b.gilded: gold leaf,
    // bright plaster and banners, in whatever era it builds)
    const gild = (K0?.mastery || 0) >= 4 && (K0.capital === v.id || v.tier >= 1);
    if (this.rng.chance(0.06 * dt)) {
      const old = v.buildings.find((b) => b.alive && !b.constructing && !b.heritage && ((b.era ?? 0) < era || (gild && !b.gilded))); // (heritage keeps its era's look)
      if (old) {
        if ((old.era ?? 0) < era) old.era = Math.min(era, (old.era ?? 0) + 1);
        else old.gilded = true;
        this.version++;
        this._fx('sparkle', old.x, old.z, 0.8);
      }
    }
    // hungry or unhappy villagers leave in search of better lands
    if (this.law('harmonyMigration') && (v.starving || v.loyalty < 30) && pop > 6 && this.rng.chance(0.02 * dt)) {
      let best = null,
        bd = Infinity;
      for (const o of this.villages) {
        if (!o.alive || o === v || o.starving || o.landId !== v.landId || o.pop >= o.housing) continue;
        if (this.atWar(o.kingdom, v.kingdom)) continue;
        // (round 31: on the World Map within the realm or to a neighbor)
        if (this._migrantFrom && !this._migrantFrom(v, o)) continue;
        const dd = geoDist(this.world, o.cx, o.cz, v.cx, v.cz);
        if (dd < bd && dd < 80) {
          bd = dd;
          best = o;
        }
      }
      const mover = best && [...v.members].find((u) => u.alive && u.age >= ADULT_AGE && u.job !== 'king' && u.job !== 'soldier');
      if (mover) {
        this._moveMember(mover, best);
        mover.data.civ.task = { kind: 'arrive' };
        this._mixAdd(best, mover.data.culture || v.culture, 0.04);
        this._bio(mover, `Left ${v.name} for ${best.name}`);
      }
    }
    // forestry: when the woods around a settlement thin out, groves are replanted
    if (now - (v.groveCheck || 0) > 12) {
      v.groveCheck = now;
      let mature = 0,
        young = 0;
      w.forEachInRadius(v.cx, v.cz, Math.min(28, v.buildRadius + 14 * FOOTPRINT.scale), (x, y, d, i) => {
        const f = w.flora[i];
        if (f && FLORA_INFO[f].isTree) {
          if (w.floraGrowth[i] >= 0.6) mature++;
          else young++;
        }
      });
      v.trees = mature;
      const want = (95 + v.tier * 20) * FOOTPRINT.scale;
      if (mature + young < want) {
        const species = { vale: [FLORA.OAK, FLORA.BIRCH], dune: [FLORA.PALM, FLORA.ACACIA], frost: [FLORA.PINE, FLORA.PINE], mire: [FLORA.JUNGLE_TREE, FLORA.SWAMP_TREE] }[baseCulture(v.culture)] || [FLORA.OAK];
        if (v.groveAngle == null) v.groveAngle = this.rng.float(0, Math.PI * 2);
        let planted = 0;
        for (let k = 0; k < 80 && planted < 14; k++) {
          const a = v.groveAngle + this.rng.float(-1.3, 1.3);
          const r = v.buildRadius + (2 + this.rng.next() * 9) * FOOTPRINT.scale;
          const x = Math.floor(v.cx + Math.cos(a) * r),
            y = Math.floor(v.cz + Math.sin(a) * r);
          if (!w.inBounds(x, y)) continue;
          const i = y * w.w + x;
          if (w.flora[i] || this.use[i] !== USE.FREE || w.height[i] < SEA_LEVEL + 0.1) continue;
          const t = w.type[i];
          if (t === TILE.ROAD || t === TILE.FARMLAND || t === TILE.ROCK || t === TILE.SAND || t === TILE.DESERT) continue;
          w.setFlora(x, y, species[(this.rng.next() * species.length) | 0], 0.2);
          planted++;
        }
      }
    }
    // shrinking towns let empty houses crumble rather than stand as ghost towns
    if (v.housing > pop * 1.6 + 8 && now - (v.lastDecay || 0) > 12 && v.policy?.buildings !== false) { // (a village closed to new building keeps its houses)
      v.lastDecay = now;
      let far = null,
        fd = -1;
      for (const b of v.buildings) {
        if (!b.alive || b.type !== 'house' || b.constructing || b.abandoned || b.heritage) continue;
        const d = Math.hypot(b.x - v.cx, b.z - v.cz);
        if (d > fd) {
          fd = d;
          far = b;
        }
      }
      if (far) far.abandoned = true;
    }
    // tiers
    const houses = v.houses || 0;
    const prevTier = v.tier;
    // (a town is measured by its homes: a few fine houses count as many cottages)
    if (v.tier === 0 && pop >= 22 && (houses >= 5 || v.housing >= 24)) v.tier = 1;
    else if (v.tier === 1 && pop >= 50 && (houses >= 9 || v.housing >= 54) && v.hall?.level >= 2) v.tier = 2;
    else if (v.tier > 0 && pop < 8 + v.tier * 8) v.tier--;
    if (v.tier > prevTier) {
      const k = this.kingdoms[v.kingdom];
      this._note(`${v.name} grows into a ${v.tier === 1 ? 'town' : 'city'}`, 'good', { x: v.cx, z: v.cz }, 'tier' + v.id + v.tier, 600);
    }
  }

  // 0 = empty world .. 1 = at the performance budget (units and buildings)
  _crowd() {
    const t = this.game.time.total;
    // (re-counted at most twice a game second: with the round-14 budgets it walks
    // well over a thousand buildings, and every tick asked)
    if (this._crowdT != null && t >= this._crowdT && t - this._crowdT < 0.5) return this._crowdV;
    const humans = this.game.units.count?.('human') ?? 0;
    let blds = 0;
    for (const b of this.buildings) if (b.alive && !BUILDING_TYPES[b.type].wall) blds++; // walls are capped separately
    this._crowdT = t;
    const hc = this._humanCap();
    this._popCrowd = clamp((humans - hc * 0.55) / (hc * 0.45), 0, 1);
    this._bldCrowd = clamp((blds - this.budget.buildings * 0.5) / (this.budget.buildings * 0.5), 0, 1);
    this._crowdV = Math.max(this._popCrowd, this._bldCrowd);
    return this._crowdV;
  }

  // Kingdom inventory: stockpiles summed from the villages, plus the armoury
  // of real items. Smiths at forges turn ore (or stone, early on) and wood into
  // weapons, armour, tools and trinkets of the best material the kingdom
  // knows; soldiers are armed and armoured first, workers get tools, and gear
  // recovered from the fallen is reissued (legendary pieces keep their story).
  _inventoryTick(dt) {
    for (const k of this.kingdoms) if (k.alive) this._inventoryRealm(k, dt);
  }
  // (round 37) One realm's stores and gear, covering dt seconds (the tick
  // calls each realm in turn: see tick)
  _inventoryRealm(k, dt) {
    const g = this.game;
    const U = g.units;
    const real = typeof U.makeItem === 'function' && typeof U.equip === 'function';
    const gearOK = g.laws?.lifeEquipment !== false;
    {
      const inv = k.inventory || (k.inventory = { food: 0, wood: 0, stone: 0, ore: 0, gold: 0, tools: 0, weapons: 0, armor: 0, trinkets: 0 });
      const armory = k.armory || (k.armory = []);
      let food = 0,
        wood = 0,
        stone = 0,
        ore = 0,
        gold = 0,
        forges = 0;
      const vs = [];
      for (const vid of k.villages) {
        const v = this.villages[vid];
        if (!v?.alive) continue;
        vs.push(v);
        food += v.food;
        wood += v.wood;
        stone += v.stone;
        ore += v.ore || 0;
        gold += v.gold;
        if (v.hasForge) forges += 1;
        else if (v.hasWorkshop) forges += 0.75; // (an early workshop smith keeps both soldiers and workers in kit)
      }
      // what the realm's people still lack
      let needW = 0,
        needA = 0,
        needT = 0,
        needTr = 0,
        upW = 0,
        upA = 0,
        soldiers = 0;
      const topMat = this.bestMaterial(k.id);
      const MP = { wood: 0.6, stone: 0.8, bronze: 1, iron: 1.3, steel: 1.6, starsteel: 2.4 };
      const topP = MP[topMat] || 1;
      const old = (it) => it && !it.legendary && (MP[it.material] || 1) < topP - 0.2;
      for (const v of vs)
        for (const u of v.members) {
          if (!u.alive || u.age < ADULT_AGE) continue;
          const e = this._gearOf(u);
          if (u.job === 'soldier') {
            soldiers++;
            if (!e.weapon) needW++;
            else if (old(e.weapon)) upW++;
            if (!e.armor) needA++;
            else if (old(e.armor)) upA++;
          } else if (u.job && u.job !== 'king' && u.job !== 'child' && !e.tool) needT++;
          if (!e.trinket && this._trinketWorthy(u)) needTr++;
        }
      const stockOf = (slot) => armory.reduce((n, it) => n + (it.slot === slot ? 1 : 0), 0);
      const freshOf = (slot) => armory.reduce((n, it) => n + (it.slot === slot && it.material === topMat ? 1 : 0), 0);
      // the smiths at work
      k.forgeT = (k.forgeT || 0) + dt * forges;
      while (gearOK && k.forgeT >= 7) {
        k.forgeT -= 7;
        // the best-stocked smithy takes the order, so no one town is stripped bare
        let smithy = null,
          ss = -1;
        for (const o of vs) {
          if (!(o.hasForge || o.hasWorkshop) || o.wood < ((k.era || 0) < 2 ? 6 : 30)) continue; // early tools matter more than a full woodshed
          const sc = (o.ore || 0) * 3 + o.stone + (o.hasForge ? 10 : 0);
          if (sc > ss) (ss = sc), (smithy = o);
        }
        if (!smithy) break;
        if (armory.length >= 90) {
          // melt down the poorest common piece to make room
          let wi = -1,
            wp = Infinity;
          for (let i = 0; i < armory.length; i++) if (!armory[i].legendary && (armory[i].power || 0) < wp) (wp = armory[i].power || 0), (wi = i);
          if (wi < 0) break;
          armory.splice(wi, 1);
        }
        let slot;
        const w = needW - stockOf('weapon'),
          a = needA - stockOf('armor'),
          t = Math.min(needT, 12) - stockOf('tool');
        const metalOK = (smithy.ore || 0) >= 2 && topMat !== 'wood' && topMat !== 'stone';
        // every third order goes to tools while workers lack them (tools came
        // only after every soldier had arms and armour: 54 of 363 workers had
        // one at Year 48); at peace, armed soldiers wait for armour behind tools
        k.forgeN = (k.forgeN || 0) + 1;
        if (t > 0 && (k.forgeN % 3 === 0 || (w <= 0 && !this.warCount(k.id)))) slot = 'tool';
        else if (w > 0 && w >= a) slot = 'weapon';
        else if (a > 0) slot = 'armor';
        else if (t > 0) slot = 'tool';
        else if (metalOK && Math.min(upW, 10) - freshOf('weapon') > 0) slot = 'weapon';
        else if (metalOK && Math.min(upA, 10) - freshOf('armor') > 0) slot = 'armor';
        else if (smithy.gold >= 10 && smithy.buildings.some((b) => b.alive && b.type === 'market') && (k.era || 0) >= 1 && Math.min(needTr, 3 + vs.length) - stockOf('trinket') > 0) slot = 'trinket';
        else if (stockOf('weapon') < 3) slot = 'weapon';
        else if (stockOf('armor') < 3) slot = 'armor';
        else break;
        if (slot === 'tool') k.forgeT += 3.5; // a tool takes half the work of a blade or a mail shirt
        // ore for metal, stone for the humble early kit
        let mat = slot === 'trinket' ? (k.era >= 3 ? 'steel' : 'bronze') : this.bestMaterial(k.id);
        const metal = mat === 'bronze' || mat === 'iron' || mat === 'steel';
        // stone for kit only from a town with stone to spare (more so while the
        // realm saves for a wonder); otherwise humble wooden gear
        const reserve = (k.era || 0) >= 3 && !k.wonder ? 70 : 30;
        if (metal && slot !== 'trinket') {
          if ((smithy.ore || 0) >= 2) smithy.ore -= 2;
          else if (smithy.stone >= reserve + 3) {
            smithy.stone -= 3;
            mat = 'stone';
          } else if (slot === 'tool' || needW + needA > 0) mat = 'wood';
          else break;
        } else if (slot === 'trinket') smithy.gold -= 10;
        else if (smithy.stone >= reserve + 3) smithy.stone -= 3;
        else mat = 'wood';
        smithy.wood -= 2;
        const quality = this.rng.chance(0.06 + (k.era || 0) * 0.04) ? 'fine' : this.rng.chance(0.02 * (k.era || 0)) ? 'masterwork' : 'common';
        const kb = baseCulture(k.culture);
        const kindOf = { weapon: kb === 'frost' ? 'axe' : kb === 'mire' ? 'spear' : 'sword', armor: (k.era || 0) >= 2 ? 'plate' : 'mail', tool: 'hammer', trinket: this.rng.chance(0.5) ? 'amulet' : 'ring' };
        const item = real ? U.makeItem({ slot, kind: kindOf[slot], material: mat, quality, origin: smithy.name }) : { id: 'ci' + this._nextBid++, slot, kind: kindOf[slot], material: mat, quality, power: { weapon: 6, armor: 5, tool: 4, trinket: 2 }[slot] * ({ wood: 0.6, stone: 0.8, bronze: 1, iron: 1.3, steel: 1.6 }[mat] || 1), name: `${mat} ${kindOf[slot]}` };
        armory.push(item);
        // the smith learns the craft
        const smith = [...smithy.members].find((u) => u.alive && (u.job === 'builder' || u.job === 'miner') && u.age >= ADULT_AGE);
        if (smith) U.addXP?.(smith, 1.5);
      }
      // issue gear: soldiers first (weapon, armour), then workers' tools, the ruler a trinket
      if (armory.length && gearOK) {
        const bestPow = { weapon: 0, armor: 0, tool: 0, trinket: 0 };
        for (const it of armory) if ((it.power || 0) > (bestPow[it.slot] ?? 0)) bestPow[it.slot] = it.power || 0;
        for (const v of vs) {
          for (const u of v.members) {
            if (!u.alive || u.age < ADULT_AGE || !armory.length) continue;
            const e = this._gearOf(u);
            const wants = u.job === 'soldier' ? ['weapon', 'armor'] : u.job === 'king' ? ['trinket', 'weapon'] : u.job && u.job !== 'child' ? ['tool'] : [];
            if (u.job !== 'king' && this._trinketWorthy(u)) wants.push('trinket');
            for (const slot of wants) {
              const cur = e[slot];
              if (cur && (cur.legendary || bestPow[slot] <= (cur.power || 0) * 1.2)) continue;
              let bi = -1,
                bp = cur ? (cur.power || 0) * 1.2 : -1;
              for (let i = 0; i < armory.length; i++) if (armory[i].slot === slot && (armory[i].power || 0) > bp) (bp = armory[i].power || 0), (bi = i);
              if (bi < 0) continue;
              const it = armory.splice(bi, 1)[0];
              if (slot === 'tool') it.kind = { farmer: 'sickle', woodcutter: 'axe', miner: 'pick', builder: 'hammer', fisher: 'hammer' }[u.job] || it.kind;
              this._giveItem(u, it);
              bestPow[slot] = 0;
              for (const o of armory) if (o.slot === slot && (o.power || 0) > bestPow[slot]) bestPow[slot] = o.power || 0;
            }
          }
        }
      }
      Object.assign(inv, {
        food: Math.floor(food),
        wood: Math.floor(wood),
        stone: Math.floor(stone),
        ore: Math.floor(ore),
        gold: Math.floor(gold),
        weapons: stockOf('weapon'),
        armor: stockOf('armor'),
        tools: stockOf('tool'),
        trinkets: stockOf('trinket'),
        armedSoldiers: soldiers - needW,
        soldiers,
      });
    }
  }

  // Rings and amulets are for the court: the ruler, the heir, the great
  // veterans and the heroes of the songs.
  _trinketWorthy(u) {
    if (u.job === 'king' || u.data?.civ?.royal) return true;
    const k = this.kingdoms[u.kingdom];
    if (k && k.heir === u.id) return true;
    if ((u.level || 1) >= 8) return true;
    return !!this.game.units.hasTrait?.(u, 'hero');
  }

  _gearOf(u) {
    if (u.equipment) return u.equipment;
    return u.data.civ?.gear || (u.data.civ.gear = {});
  }

  // Put an item on a unit. With Life's item system the item itself carries the
  // power (combat reads equipment); otherwise apply our own simple bonus.
  _giveItem(u, it) {
    const U = this.game.units;
    if (typeof U.equip === 'function') {
      const old = U.equip(u, it);
      if (old) this.depositItem(u.village, old, u);
      // clear any fallback bonus so gear is never counted twice
      if (u.data.civ?.power) u.data.civ.power = null;
      if (u.legendary || it.legendary) this._bio(u, `Was given ${it.name}`);
      return;
    }
    const gear = u.data.civ.gear || (u.data.civ.gear = {});
    gear[it.slot] = it;
    const tier = { wood: 0, stone: 0.1, bronze: 0.25, iron: 0.5, steel: 0.8 }[it.material] || 0;
    if (it.slot === 'weapon') u.data.civ.power = 6.5 * (1 + tier);
    else if (it.slot === 'armor') {
      u.maxHp = Math.round(64 * (1 + tier * 0.6));
      u.hp = Math.min(u.maxHp, u.hp + 10);
    }
  }

  // Life calls this when a unit dies with gear: it goes to the village's
  // kingdom armoury as a real item and is issued again later.
  depositItem(villageId, item, unit = null) {
    if (!item) return false;
    const v = this.villages[villageId];
    const k = v && v.alive ? this.kingdoms[v.kingdom] : unit ? this.kingdoms[unit.kingdom] : null;
    if (!k || !k.alive) return false;
    const armory = k.armory || (k.armory = []);
    if (item.legendary && !item.history) item.history = `recovered at ${v ? v.name : 'the field'}`;
    if (item.legendary) {
      // a realm keeps a few legends in its armoury; the rest are enshrined as
      // relics and leave circulation (named once in the chronicle, never again)
      let legends = 0;
      for (const it of armory) if (it.legendary) legends++;
      if (legends >= 3) {
        const relics = k.relics || (k.relics = []);
        if (!relics.includes(item.name)) relics.push(item.name);
        if (relics.length > 12) relics.shift();
        if (!item.chronicled) {
          item.chronicled = true;
          this._history(`${item.name} is enshrined as a relic of ${this._kn(k)}`, 'info', v ? { x: v.cx, z: v.cz } : null);
        }
        return true;
      }
    }
    armory.push(item);
    if (armory.length > 90) {
      // the realm keeps its best and its legends
      armory.sort((a, b) => (b.legendary ? 99 : b.power || 0) - (a.legendary ? 99 : a.power || 0));
      armory.length = 90;
    }
    if (item.legendary && !item.chronicled) {
      item.chronicled = true;
      this._history(`${item.name} is laid in the armory of ${this._kn(k)}`, 'info', v ? { x: v.cx, z: v.cz } : null);
    }
    return true;
  }

  // Biography lines without repeats: an identical recent line gains a count.
  _bio(u, text) {
    if (!u || !text) return;
    const bio = u.bio;
    if (bio && bio.length) {
      for (let i = bio.length - 1; i >= Math.max(0, bio.length - 8); i--) {
        const m = bio[i].text.match(/^(.*?)(?: \(×(\d+)\))?$/);
        if (m && m[1] === text) {
          bio[i].text = `${text} (×${(+m[2] || 1) + 1})`;
          bio[i].t = this.game.time.total;
          return;
        }
      }
    }
    this.game.units.log?.(u, text);
  }

  // Wanderers: small bands arrive on empty fertile land and found a village.
  _wanderers() {
    if (!this.law('spawnWanderers', false)) return;
    if (this._crowd() > 0.8 || !this.rng.chance(0.25)) return;
    const w = this.world;
    for (let k = 0; k < 40; k++) {
      const tx = this.rng.int(16, w.w - 17),
        ty = this.rng.int(16, w.h - 17);
      if (w.owner[ty * w.w + tx] >= 0) continue;
      if (this.villages.some((v) => v.alive && geoDist(this.world, v.cx, v.cz, tx, ty) < 30 * FOOTPRINT.scale)) continue;
      if (this._scoreSite(tx, ty, { minSpace: 110 }) < 0) continue;
      const cultureId = this._realCultureAt?.(tx, ty) || this._cultureAt(tx, ty);
      const v = this.foundVillage(tx, ty, { culture: cultureId, settlers: this.rng.int(6, 9), silent: true, kingdom: null, wanderers: true });
      if (v) this._note(`🧭 Wanderers settle the empty land at ${v.name}`, 'good', { x: v.cx, z: v.cz });
      return;
    }
  }

  // Grain carts: surplus villages feed hungry kin of the same kingdom.
  _cartFood() {
    for (const k of this.kingdoms) {
      if (!k.alive || k.villages.length < 2) continue;
      const vs = k.villages.map((id) => this.villages[id]).filter((v) => v && v.alive);
      const needy = vs.filter((v) => v.food < v.pop * 2.5 + 6).sort((a, b) => a.food - b.food);
      if (!needy.length) continue;
      const rich = vs.filter((v) => v.food > v.pop * 5 + 30).sort((a, b) => b.food - a.food);
      for (const to of needy) {
        const from = rich.find((r) => r.landId === to.landId && geoDist(this.world, r.cx, r.cz, to.cx, to.cz) < 90 * Math.sqrt(Math.max(1, this.budget.area))); // (towns lie further apart on a big map)
        if (!from) continue;
        // (round 23) a town in a drought gets a cart every half year at most,
        // each a few months' meals: the cart every 8 s, up to four meals a
        // head, refilled a drought-struck town within 10 s of its stores
        // spoiling, and no want was ever felt for the tinned food to answer
        const dry = this.game.time.total < (to.droughtUntil || 0);
        if (dry && this.game.time.total - (to._cartT ?? -1e9) < 15) continue;
        // (round 31: a cart of 1.2 meals a head every half year more than fed
        // a drought town, and kin with full stores kept every Future-era
        // town out of want through three droughts: about half its need now)
        const amt = Math.min(from.food - (from.pop * 5 + 20), dry ? to.pop * 0.5 : to.pop * 4 + 20);
        if (amt <= 4) continue;
        if (dry) to._cartT = this.game.time.total;
        from.food -= amt;
        to.food += amt * 0.9; // a tenth is eaten on the road
        to.emptyT = 0;
      }
    }
  }

  // Population ceiling of a settlement: its tier, lifted by a fertile age.
  // Age modifiers as felt by the peoples: they drift toward the age's values
  // over several years, so a new age never snaps the caps shut overnight.
  _easedMods() {
    const m = this.game.age?.mods || {};
    const t = this.game.time.total;
    const e = this._ease || (this._ease = { birth: m.birth ?? 1, fertility: m.fertility ?? 1, t });
    const dt = Math.max(0, t - e.t);
    e.t = t;
    const k = Math.min(1, dt / (YEAR * 6));
    e.birth += ((m.birth ?? 1) - e.birth) * k;
    e.fertility += ((m.fertility ?? 1) - e.fertility) * k;
    return e;
  }
  _popCap(v) {
    const m = this._easedMods();
    const great = v.tier >= 2 && (this.kingdoms[v.kingdom]?.capital === v.id || v.coastal || v.buildings.some((b) => b.alive && b.type === 'market' && b.level >= 2)) ? 1.6 : 1;
    // taller towns: waterworks, apartment blocks, skyscrapers and arcologies (modern.js)
    return Math.round(TIER_POP[v.tier || 0] * great * Math.max(1, Math.min(1.35, m.birth * 0.6 + m.fertility * 0.4)) * (v.tallMul || 1));
  }
  // How big a settlement may still grow once the world is full. The realm's
  // capital and its port and market cities grow on (a capital already as a
  // town: it could never reach the 50 people a city needs otherwise); other
  // villages level off near their share of the people, which is 45 on a
  // Medium map and less where many villages share them.
  // On a Medium map ports stop at 120 and a capital must be a city first, so
  // the people stay spread over a middle of towns (with the World Map's rules
  // Medium polarised into three cities of 170 and twenty hamlets).
  _fullWorldRoom(v) {
    const k = this.kingdoms[v.kingdom];
    const seat = k?.capital === v.id;
    const big = this.budget.area > 1.5;
    const tall = v.tallMul || 1;
    if (v.tier >= 2 && seat) return Math.round(170 * tall);
    if (v.tier >= 2 && v.coastal) return Math.round((big ? 170 : 120) * tall);
    if (v.tier >= 1 && seat && big) return Math.round(170 * tall);
    return Math.round(clamp(Math.round((1.6 * this._humanCap()) / Math.max(1, this._aliveVillageCount())), 14, 45) * tall);
  }
  // May a village add a new house (rather than only enlarge old ones)? In a
  // crowded world towns may, and so may a hamlet up to 26 places while the
  // building budget has room (it was stuck at 16, so it never became a town).
  // On a Medium map a city at the building budget only builds up: its new
  // houses used to take every free place, draining the middle into three
  // cities of 170 and twenty hamlets.
  _maySprawl(v, crowded) {
    if (crowded < 0.97 || v.housing < 16) return true;
    const bc = this._bldCrowd || 0;
    if (v.tier === 0) return v.housing < 26 && bc < 1;
    if (v.tier >= 2 && this.budget.area <= 1.5) return bc < 0.9 || v.housing < v.pop;
    return true;
  }
  _aliveVillageCount() {
    const t = this.game.time.total;
    if (this._aliveVT !== t) {
      this._aliveVT = t;
      let n = 0;
      for (const v of this.villages) if (v.alive) n++;
      this._aliveVN = n;
    }
    return this._aliveVN;
  }
  _humanCap() {
    const b = this._easedMods().birth;
    return Math.round(this.budget.humans * Math.max(0.9, Math.min(1.25, b)) * (1 + this._modernPeople()));
  }

  _homeFor(v, u) {
    const own = this._bById.get(u.data.civ?.home);
    // (round 35: a house of this town; a mother who had moved kept her old
    // town's house, and her newborn was sent home across the realm)
    if (own && own.alive && own.type === 'house' && own.village === v.id) return own;
    const houses = v.buildings.filter((b) => b.alive && b.type === 'house' && !b.constructing);
    if (!houses.length) return v.hall;
    const h = houses[(this.rng.next() * houses.length) | 0];
    if (u.data.civ) u.data.civ.home = h.id;
    return h;
  }

  _abandon(v, why = 'empty') {
    if (!v.alive) return;
    if (why !== 'razed' && this._holdKeyCity?.(v)) return; // a World Map key city is refilled (realms.js)
    v.alive = false;
    const k = this.kingdoms[v.kingdom];
    for (const u of [...v.members]) this._removeMember(u);
    this._releasePlots(v);
    for (const b of v.buildings) if (b.alive) b.abandoned = true;
    if (k) {
      k.villages = k.villages.filter((id) => id !== v.id);
      if (k.alive) {
        if (!k.villages.length) this._killKingdom(k, why === 'razed' ? 'razed' : 'abandoned');
        else if (k.capital === v.id) this._chooseCapital(k);
      }
    }
    if (why !== 'silent' && v.pop0 !== 0) this._note(`${v.name} has been ${why === 'razed' ? 'razed and abandoned' : 'abandoned'}.`, why === 'razed' ? 'war' : 'bad', { x: v.cx, z: v.cz });
    this.version++;
    this.colorVersion++;
  }

  // ------------------------------------------------------------------ jobs
  _assignJobs(v) {
    if (!v.alive) return;
    const members = [...v.members].filter((u) => u.alive && u.age >= ADULT_AGE && u.job !== 'king' && u.data.civ?.task?.kind !== 'migrate');
    const n = members.length;
    for (const b of v.buildings) b._crew = 0;
    for (const u of members) {
      const t = u.data.civ?.task;
      if (u.job === 'builder' && t && t.kind === 'build') {
        const b = this._bById.get(t.b);
        if (b) b._crew++;
      }
    }
    if (!n) return;
    let sites = 0,
      repairs = 0;
    for (const b of v.buildings) {
      if (!b.alive) continue;
      if (b.constructing || b.upgrading) sites += BUILDING_TYPES[b.type].wall ? 0.25 : 1;
      else if (b.burning > 0.05 || b.hp < b.maxHp * 0.85) repairs++;
    }
    const atWar = this.warCount(v.kingdom) > 0;
    const want = { farmer: 0, builder: 0, woodcutter: 0, fisher: 0, soldier: 0, miner: 0, healer: 0, messenger: 0 };
    let left = n;
    const give = (job, k) => {
      k = Math.max(0, Math.min(left, Math.round(k)));
      want[job] += k;
      left -= k;
    };
    const foodLow = v.food < Math.min(v.foodCap * 0.5, v.pop * 2 + 12);
    const foodFull = v.food > v.foodCap * 0.85;
    const woodFull = v.wood > 120 + v.tier * 140;
    const stoneFull = v.stone > 60 + v.tier * 120;
    const ctr = (t) => this.hasCultureTrait(v.culture, t);
    // the realm's messenger keeps riding; a healer's house keeps its healer
    give('messenger', members.filter((u) => u.job === 'messenger').length);
    if (n >= 8 && v.buildings.some((b) => b.alive && b.type === 'healer' && !b.constructing)) give('healer', 1);
    // with the clock running villagers keep a day's rhythm (daily life: a full
    // night's sleep, meals, evenings off), so more hands share the fields: a
    // farmer's day is about half as long as when they worked until tired
    const shift = this.game.settings?.dayNight ? 1.6 : 1;
    give('farmer', v.fieldCount ? Math.max(1, Math.min(Math.ceil((v.fieldCount * shift) / ((foodFull ? 14 : ctr('Pastoral') ? 7 : 9) * (v.farmEase || 1))), n * (shift > 1 ? 0.6 : 0.5))) : 0); // (tractors: fewer farmers, breadth.js)
    // a martial people keeps its warband before any other trade but the fields
    // (on the World Map's big farming towns the woodcutters and builders took
    // the hands first, and Martial towns kept no more soldiers than others)
    const lean = ctr('Martial') ? 2.1 : ctr('Pastoral') || ctr('Scholarly') ? 0.6 : 1;
    // (a lighter watch since round 15: soldiers were 26-30% of all people
    // from Year 100 to 300)
    // (round 27) the early eras keep smaller warbands: soldiers were 17% of
    // all people at Year 100 and combat outkilled old age; the ages of iron
    // and after may field more
    const kEra = this.kingdoms[v.kingdom]?.era || 0;
    const warShare = kEra <= 1 ? 0.2 : kEra === 2 ? 0.25 : kEra === 3 ? 0.32 : 0.45;
    const peaceGuard = () => Math.min(n * (kEra <= 2 ? 0.13 : 0.2) + 1, Math.max(1, n * 0.08 * lean) + (v.hasBarracks ? 1 : 0) + (ctr('Martial') && v.tier >= 1 ? 2 : 0));
    const martialFirst = ctr('Martial') && !atWar && n >= 5;
    if (martialFirst) give('soldier', peaceGuard());
    give('fisher', v.docks ? Math.min(v.docks * (ctr('Seafaring') ? 3 : 2), 1 + n * (ctr('Seafaring') ? 0.25 : 0.15)) : foodLow && n >= 5 && v.coastal ? 1 : 0);
    const drafting = this.game.time.total - (v.draft ?? -99) < 45;
    // a people's ways show in its trades: martial folk keep many under arms
    // (round 31) the industrial ages fight with guns, tanks and artillery:
    // a smaller standing share at war outside a draft (soldiers were 16% of
    // all people at Year 600)
    if (atWar) give('soldier', Math.min(n * warShare + 1, Math.max(kEra <= 2 ? 2 : 3, n * Math.min(warShare, (drafting ? 0.26 : kEra >= 4 ? 0.13 : 0.16) * lean)) + (v.hasBarracks ? 2 : 0)));
    give('builder', sites ? Math.min(Math.max(1, Math.ceil(sites * 1.1 * shift)), 1 + Math.floor((n * shift) / 6)) : repairs ? 1 : 0);
    // an empty woodshed stops all building: send more hands to the woods
    const woodsCap = (v.trees ?? 99) < 20 ? 1 : (v.trees ?? 99) < 45 ? 2 : (v.trees ?? 99) < 75 ? 3 : 9;
    give('woodcutter', Math.min(woodsCap, woodFull ? (n >= 6 ? 1 : 0) : v.wood < 15 ? 1 + Math.floor(n / 7) : v.wood < 40 + v.tier * 30 ? 1 + Math.floor(n / 9) : n >= 4 ? 1 + Math.floor(n / 16) : 0));
    if (!atWar && n >= 5 && !martialFirst) give('soldier', peaceGuard());
    if (v.hasRock !== false || v.quarry >= 0) give('miner', stoneFull ? 0 : v.stone < 12 ? 2 + Math.floor(n / 7) : v.stone < 30 + v.tier * 50 ? 1 + Math.floor(n / (ctr('Masons') ? 6 : 9)) : ctr('Masons') ? 2 : 1);
    // the rest go where they are most useful; anyone left over keeps the town lively
    let guard = 0;
    while (left > 0 && guard++ < 200) {
      if (v.fieldCount * shift > want.farmer * 7 && !foodFull) give('farmer', 1);
      else if (sites * shift > want.builder * 1.5) give('builder', 1);
      else if (!stoneFull && (v.hasRock !== false || v.quarry >= 0) && want.miner < 2 + n / 8) give('miner', 1);
      else if (!woodFull && want.woodcutter < 2 + n / 6) give('woodcutter', 1);
      else if (v.docks && want.fisher < v.docks * 3 && !foodFull) give('fisher', 1);
      else if (v.fieldCount * shift > want.farmer * 4) give('farmer', 1);
      else if (want.builder < 2 + n / 10) give('builder', 1);
      else break;
    }
    // current
    const cur = {};
    for (const u of members) if (u.job) cur[u.job] = (cur[u.job] || 0) + 1;
    const free = [];
    const now = this.game.time.total;
    let moves = 0;
    for (const u of members) {
      const j = u.job;
      if (!j || want[j] == null) free.push(u);
    }
    // only move settled workers when there is a real shortage elsewhere
    let shortage = 0;
    for (const job of Object.keys(want)) shortage += Math.max(0, want[job] - (cur[job] || 0));
    shortage -= free.length;
    // demobilise once the war is over
    if (!atWar && (cur.soldier || 0) > want.soldier + 1) {
      for (const u of members) {
        if ((cur.soldier || 0) <= want.soldier) break;
        if (u.job !== 'soldier' || u.data.civ?.army) continue;
        cur.soldier--;
        this._setJob(u, null);
        free.push(u);
      }
    }
    for (const u of members) {
      if (shortage <= 0 || moves >= 2) break;
      const j = u.job;
      if (!j || want[j] == null || u.data.civ?.army) continue;
      if ((cur[j] || 0) <= want[j]) continue;
      if (now - (u.data.civ?.jobSince ?? -99) < 20 && !(j === 'soldier' && want.soldier === 0)) continue;
      cur[j]--;
      free.push(u);
      moves++;
      shortage--;
    }
    const woundGap = YEAR * WOUND_YEARS;
    const fit = (u) => !(now - (u.data.civ?.woundedAt ?? -1e9) < woundGap);
    for (const job of Object.keys(want)) {
      while ((cur[job] || 0) < want[job] && free.length) {
        // prefer someone empty-handed (and no soldier still healing from war)
        let idx = job === 'soldier' ? free.findIndex((u) => !u.carry && fit(u)) : free.findIndex((u) => !u.carry);
        if (idx < 0 && job === 'soldier') idx = free.findIndex(fit);
        if (idx < 0 && job === 'soldier') break;
        if (idx < 0) idx = 0;
        const u = free.splice(idx, 1)[0];
        this._setJob(u, job);
        cur[job] = (cur[job] || 0) + 1;
      }
    }
    for (const u of free) if (u.job && u.job !== 'builder') this._setJob(u, null);
  }

  _setJob(u, job) {
    if (u.job === job) return;
    const d = u.data.civ || (u.data.civ = {});
    if (d.task && d.task.i != null) this._release(d.task.i, u);
    d.task = null;
    if (u.job === 'soldier') {
      u.maxHp = u.def.hp;
      u.hp = Math.min(u.hp, u.maxHp);
      d.power = null;
      if (d.army != null) {
        const a = this.armyOf(u);
        a?.units.delete(u);
        d.army = null;
      }
    }
    u.job = job;
    d.jobSince = this.game.time.total;
    if (job === 'soldier') {
      u.maxHp = 64;
      u.hp = Math.max(u.hp, 50);
      d.power = 6.5;
    }
    u.data.workAnim = null;
  }

  // ------------------------------------------------------------------ planning
  // (round 39) A plan runs in three stages: the town's own needs (homes,
  // fields, civic works), the works its techs unlock (unlocks.js, modern.js),
  // and the great works, walls and growth. Past `until` (performance.now())
  // after a stage, the plan stops there and the town takes up the next stage
  // on a following tick (v._planStage): a big town's plan could take 300 ms in
  // one tick, as the planning budget could not cut a single town short.
  _plan(v, until = Infinity) {
    const stage = v._planStage || 0;
    v._planStage = 0;
    if (!v.alive || v.razed) return;
    const g = this.game;
    const now = g.time.total;
    if (v.coastal == null) v.coastal = this._isCoastalVillage(v);
    if (v.hasRock == null) v.hasRock = this._hasRockNear(v);
    // lost the hall? rebuild one
    if (!v.hall || !v.hall.alive) {
      if (v.pop >= 3 && v.wood >= 8) {
        const spot = this._hallSpotNear(Math.floor(v.cx), Math.floor(v.cz), 9);
        if (spot) {
          v.wood = Math.max(0, v.wood - 20);
          const b = this.addBuilding(v, 'hall', spot[0], spot[1], this.rng.int(0, 3), { progress: 0.05 });
          this._connectToRoads(v, Math.floor(b.doorX), Math.floor(b.doorZ));
        }
      }
      return;
    }
    this._keepClear(v); // the square and the parade pad stay open (planner.js)
    const frozen = v.policy?.buildings === false; // the gods forbid new building here
    if (frozen && v.frozenHousing == null) {
      v.frozenHousing = v.housing;
      // what stood when building was forbidden may be raised again if lost
      v.frozenCounts = {};
      for (const b of v.buildings) if (b.alive && !b.constructing && !BUILDING_TYPES[b.type].wall) v.frozenCounts[b.type] = (v.frozenCounts[b.type] || 0) + 1;
    }
    if (!frozen) v.frozenHousing = v.frozenCounts = null;
    // a site the builders cannot reach is given up (it held a building slot
    // for ever: a frozen village showed one construction always pending)
    for (const b of v.buildings) if (b.alive && b.constructing && (b.unreachable || 0) > 6 && !BUILDING_TYPES[b.type].monument && b.type !== 'hall') this.destroyBuilding(b, 'abandoned');
    let sites = 0;
    for (const b of v.buildings) if (b.alive && (b.constructing || b.upgrading) && !BUILDING_TYPES[b.type].wall) sites++;
    const maxSites = 1 + Math.floor(v.adults / 7);
    // (the town's buildings by type, counted once and again only after a
    // building is added, lost or changed: the plan asks dozens of times)
    let cnt = null,
      cntN = -1,
      cntV = -1;
    const count = (type) => {
      if (!cnt || cntN !== v.buildings.length || cntV !== this.version) {
        cnt = new Map();
        cntN = v.buildings.length;
        cntV = this.version;
        for (const b of v.buildings) if (b.alive) cnt.set(b.type, (cnt.get(b.type) || 0) + 1);
      }
      return cnt.get(type) || 0;
    };
    let actions = stage ? v._planActs || 0 : 0;
    const room = () => sites < maxSites && actions < 2 * (this._planMul || 1);
    // past the time after a stage: the rest waits for a following tick
    const pause = (next) => {
      if (performance.now() < until) return false;
      v._planStage = next;
      v._planActs = actions;
      return true;
    };
    const build = (type, placer) => {
      if (frozen && !(type === 'house' && v.housing < (v.frozenHousing ?? 0)) && !(type === 'granary' && count('granary') === 0) && !(count(type) < (v.frozenCounts?.[type] || 0))) return false;
      const cost = costOf(type, 1, v.culture);
      if (!canAfford(v, cost)) {
        v.need = type;
        return false;
      }
      const b = placer ? placer() : this.placeAlongRoad(v, type, this._bias(v, type));
      if (!b) {
        this._extendRoads(v);
        return false;
      }
      pay(v, cost);
      sites++;
      actions++;
      return true;
    };
    const upgrade = (b) => {
      if (!b || b.upgrading || b.constructing || frozen) return false;
      const def = BUILDING_TYPES[b.type];
      if (b.level >= def.levels) return false;
      const cost = costOf(b.type, b.level + 1, v.culture);
      if (!canAfford(v, cost)) {
        v.need = b.type;
        return false;
      }
      pay(v, cost);
      b.upgrading = true;
      b.upgradeProgress = 0;
      sites++;
      actions++;
      this.version++;
      return true;
    };
    const pop = v.pop;
    const crowded = this._crowd();
    const kid = v.kingdom;
    const K = this.kingdoms[kid];
    if (stage === 0) {
      v.need = null;
      if (room() && pop >= 8 && count('granary') === 0 && v.food > v.foodCap * 0.7) build('granary');
      // a village packed beyond its homes always gets a new house first, even
      // while other works are under way (small towns were stuck at their housing)
      if (!frozen && pop >= v.housing - 1 && v.housing < this._popCap(v) + 6 && sites >= maxSites) sites = maxSites - 1;
      // 1 housing (bounded: big towns upgrade instead of sprawling)
      if (room() && v.housing - pop < 2 + v.tier && v.housing < this._popCap(v) + 6) {
        // a crowded world builds up, not out: cottages become timber houses
        const full = crowded >= 0.6;
        const cand = v.tier >= 1 || full ? v.buildings.find((b) => b.alive && b.type === 'house' && !b.constructing && !b.upgrading && b.level < Math.min(3, v.tier + 2)) : null;
        if (!(cand && (full || this.rng.chance(0.5)) && upgrade(cand)) && this._maySprawl(v, crowded)) build('house');
      }
      // 2 fields (no cost); an Industrial town sows outer plots for the inner
      // ones it will give up (modern.js) before it gives them up
      const targetFields = 8 + pop * 1.1 + ((this.kingdoms[v.kingdom]?.era || 0) >= 4 ? v.innerFields || 0 : 0);
      // (round 43) a search that found no room for a field (90 tries) is
      // not made again for PLOT_RETRY s: a hemmed-in Modern town searched
      // on every plan, up to three times a plan
      if (!(now - v._plotFailT < PLOT_RETRY))
        for (let r = Math.round(this._planMul || 1); r > 0; r--) {
          if (!(v.fieldCount < targetFields && v.plots.filter((p) => p.tiles.some((i) => this.world.type[i] !== TILE.FARMLAND)).length < 2)) break;
          if (!this._planPlot(v)) {
            v._plotFailT = now;
            break;
          }
        }
      // 3 civic buildings by size
      if (room() && pop >= 10 && count('granary') === 0) build('granary');
      if (room() && pop >= 12 && count('well') < 1 + Math.floor(pop / 35)) build('well', () => this.placeAlongRoad(v, 'well', this._bias(v, 'well')));
      if (room() && pop >= (this.hasCultureTrait(v.culture, 'Seafaring') ? 6 : 8) && v.coastal && count('docks') < (pop >= 30 ? 2 : 1)) build('docks', () => this._placeDocks(v));
      if (room() && pop >= 14 && count('workshop') === 0) build('workshop');
      if (room() && pop >= 14 && v.fieldCount >= 20 && count('windmill') === 0) build('windmill');
      if (room() && v.hall.level < v.tier + 1) upgrade(v.hall);
      if (room() && v.tier >= 1 && count('market') === 0) build('market');
      const ct = (t) => this.hasCultureTrait(v.culture, t);
      if (room() && pop >= (ct('Mystic') ? 14 : 26) && count('temple') === 0) build('temple');
      if (room() && pop >= (ct('Scholarly') ? 12 : 20) && this.hasTech(kid, 'writing') && count('library') === 0) build('library');
      // a realm's first observatory and aqueduct rise in its capital as soon as it
      // is a town (World Map capitals of 20-30 waited decades for 30 and 34 people)
      const firstWork = (type) => this.kingdoms[kid]?.capital === v.id && v.tier >= 1 && !this.buildings.some((b) => b.alive && b.kingdom === kid && b.type === type);
      if (room() && (pop >= 30 || firstWork('observatory')) && this.hasTech(kid, 'astronomy') && count('observatory') === 0) build('observatory', () => this._placeOutskirts(v, 'observatory', 4, v.buildRadius, null, null));
      if (room() && (pop >= 34 || firstWork('aqueduct')) && this.hasTech(kid, 'architecture') && count('aqueduct') === 0) build('aqueduct', () => this._placeOutskirts(v, 'aqueduct', 5, v.buildRadius + 3, null, null));
      if (pause(1)) return;
    }
    if (stage <= 1) {
      this._planUnlocks(v, K, room, build, upgrade, count, crowded);
      if (pause(2)) return;
    }
    // monuments: the realm's great works rise stage by stage; masters raise more
    if (K && sites <= maxSites) {
      const mine = v.buildings.find((b) => b.alive && BUILDING_TYPES[b.type].monument);
      if (mine) {
        // stalled works: after a dozen idle years the realm sends masons and
        // stone (a work well begun), or gives the footings up
        const prog = mine.constructing ? mine.progress : mine.upgrading ? mine.upgradeProgress || 0 : -1;
        if (prog >= 0) {
          if (mine.lastProg == null || prog > mine.lastProg + 0.004) {
            mine.lastProg = prog;
            mine.progT = now;
          } else if (now - (mine.progT ?? now) > YEAR * 12) {
            mine.progT = now;
            if (mine.constructing && mine.progress < 0.3) {
              this._note(`🏚 The works on the ${buildingLabel({ ...mine, level: 3 })} at ${v.name} are given up`, 'info', { x: mine.x, z: mine.z }, 'monquit' + mine.id, 1);
              v.stone += 40;
              v.wood += 20;
              this.destroyBuilding(mine, 'cancelled');
            } else {
              if (mine.constructing) mine.progress = Math.min(0.99, mine.progress + 0.2);
              else mine.upgradeProgress = Math.min(0.99, (mine.upgradeProgress || 0) + 0.25);
              mine.lastProg = null;
              this._note(`🏗 Masons from across ${this._kn(K)} take up the stalled works at ${v.name}`, 'info', { x: mine.x, z: mine.z }, 'monfund' + mine.id, 30);
            }
          }
        }
        if (mine.alive && !mine.constructing && !mine.upgrading && mine.level < 3 && this._poolForWonder(K, v, costOf(mine.type, mine.level + 1, v.culture))) upgrade(mine);
      } else if ((K.era || 0) >= 3 && (this.hasTech(kid, 'engineering') || (K.mastery || 0) >= 2) && (K.capital === v.id || v.tier >= 1)) {
        let have = 0,
          world = 0,
          capHas = false;
        for (const b of this.buildings)
          if (b.alive && BUILDING_TYPES[b.type].monument) {
            world++;
            if (b.kingdom === kid) {
              have++;
              if (b.village === K.capital) capHas = true;
            }
          }
        const slots = Math.min(3, 1 + Math.floor((K.mastery || 0) / 3));
        const type = have % 2 === 0 ? 'wonder' : 'colossus';
        // great works stand apart: none within a long walk of another
        let crowdedWorks = false;
        for (const b of this.buildings) if (b.alive && BUILDING_TYPES[b.type].monument && Math.hypot(b.x - v.cx, b.z - v.cz) < 30) crowdedWorks = true;
        if (!crowdedWorks && have < slots && world < 14 && (K.capital === v.id || capHas) && this._poolForWonder(K, v, costOf(type, 1, v.culture))) {
          const def = BUILDING_TYPES[type];
          const place = () => this._placeOutskirts(v, type, 4, v.buildRadius, null, null) || this._placeOutskirts(v, type, v.buildRadius, v.buildRadius + 10, null, null);
          if (build(type, place)) {
            K.wonder = true;
            const b = v.buildings[v.buildings.length - 1];
            if (b && b.type === type) {
              // a realm's own design: variant and name drawn from its line
              b.variant = (K.id * 5 + have * 3 + this.rng.int(0, 2)) % 3;
              b.title = monumentTitle(type, b.style, b.variant);
            }
            this._note(`🏛 ${v.name} lays the footings of a great work: the ${buildingLabel({ type, style: b?.style || v.culture, level: 3 })} of ${this._kn(K)}`, 'good', { x: v.cx, z: v.cz }, 'wonder' + kid + '-' + have, 1);
            void def;
          }
        }
      }
    }
    // mastery tiers each bring something to see: statues (2), gilded halls (4),
    // academies (6), busy harbours (8), lamp-lit grand roads (10)
    if (room() && K && (K.mastery || 0) >= 6 && (K.capital === v.id || v.tier >= 2) && count('academy') === 0 && v.stone > 70) build('academy', () => this._placeOutskirts(v, 'academy', 3, v.buildRadius, null, null));
    // mastery shows in the streets: statues in the capital and the great cities
    if (room() && K && (K.mastery || 0) >= 2 && (K.capital === v.id || v.tier >= 2)) {
      const want = K.capital === v.id ? Math.min(4, Math.floor(K.mastery / 2)) : Math.min(2, Math.floor(K.mastery / 4));
      if (count('statue') < want && v.stone > 40 && build('statue', () => this.placeAlongRoad(v, 'statue', this._bias(v, 'well')))) {
        const s = v.buildings[v.buildings.length - 1];
        if (s?.type === 'statue') s.variant = this.rng.int(0, 2);
      }
    }
    if (room() && this.hasTech(kid, 'sailing')) {
      const dk = v.buildings.find((b) => b.alive && b.type === 'docks' && b.level < 2 && !b.constructing);
      if (dk) upgrade(dk);
    }
    const atWar = this.warCount(v.kingdom) > 0;
    if (room() && count('barracks') === 0 && (v.tier >= 1 || (atWar && pop >= 16))) build('barracks');
    if (room() && this.law('civWalls') && v.policy?.walls !== false && v.tier >= 1 && count('watchtower') < v.tier + (atWar ? 1 : 0)) {
      const foe = this._nearestForeignVillage(v);
      build('watchtower', () => this._placeOutskirts(v, 'watchtower', v.radius * 0.55, v.radius * 0.85, foe?.cx, foe?.cz));
    }
    if (room() && v.tier >= 1) {
      const ws = v.buildings.find((b) => b.alive && b.type === 'workshop' && b.level < 2 && !b.constructing);
      if (ws) upgrade(ws);
    }
    if (room() && v.tier >= 2) {
      const t = v.buildings.find((b) => b.alive && b.type === 'temple' && b.level < 2 && !b.constructing);
      if (t) upgrade(t);
    }
    // only royal capitals raise curtain walls (each section is a building)
    const wallPol = v.policy?.walls;
    const canWall = wallPol === false ? false : wallPol === true ? true : this.law('civWalls') && (this.hasTech(v.kingdom, 'fortification') || (this.kingdoms[v.kingdom]?.era ?? 0) >= 2 || this.law('civTechnology') === false);
    const isCap = this.kingdoms[v.kingdom]?.capital === v.id;
    if (canWall && !v.wallsPlanned && v.stone >= 50 && (wallPol === true || (isCap && v.tier >= 1) || (v.tier >= 2 && (this.hasCultureTrait(v.culture, 'Masons') || crowded < 0.7)))) {
      // walls draw on a world budget: a ring per city, never a maze of them
      let walls = 0;
      for (const b of this.buildings) if (b.alive && BUILDING_TYPES[b.type].wall) walls++;
      const room = Math.round(this.budget.buildings * 0.8) - walls;
      const cap = Math.min(room, isCap ? 110 : 80);
      if (cap >= 28) this._planWalls(v, cap);
      else v.wallsPlanned = true; // no room: the town relies on its towers
    }
    if (v.wallsPlanned && v.wallPlan?.length && !frozen && wallPol !== false && (wallPol ?? this.law('civWalls'))) this._advanceWalls(v, 3);
    if (room() && v.tier >= 1) {
      const cand = v.buildings.find((b) => b.alive && b.type === 'house' && !b.constructing && !b.upgrading && b.level < Math.min(3, v.tier + 1));
      if (cand && v.wood > 40) upgrade(cand);
    }
    if (room() && v.wood > (pop < 12 ? 14 : 45) && v.housing < pop + 6 && v.housing < this._popCap(v) && (crowded < 0.6 || v.housing < 16)) build('house');
    // keep a few streets in hand for growth
    if (actions === 0 && this.rng.chance(0.25)) this._extendRoads(v);
    this._tryExpand(v);
  }

  // A wonder is the whole realm's work: its provinces send stone, timber and
  // coin to the capital until the first course can be laid.
  _poolForWonder(K, v, cost = costOf('wonder', 1, v.culture)) {
    let ok = true;
    for (const r in cost) {
      let have = 0;
      for (const vid of K.villages) have += this.villages[vid]?.alive ? this.villages[vid][r] || 0 : 0;
      if (have < cost[r] * 1.15) ok = false;
    }
    if (!ok) return false;
    for (const r in cost) {
      let need = cost[r] - (v[r] || 0);
      for (const vid of K.villages) {
        if (need <= 0) break;
        const o = this.villages[vid];
        if (!o?.alive || o === v) continue;
        const take = Math.min(need, (o[r] || 0) * 0.6);
        o[r] -= take;
        v[r] = (v[r] || 0) + take;
        need -= take;
      }
      if (need > 0) return false;
    }
    return true;
  }

  _bias(v, type) {
    switch (type) {
      case 'well':
      case 'market':
      case 'temple':
        return (cx, cz) => -0.4 * Math.max(0, 8 - Math.hypot(cx - v.cx, cz - v.cz));
      case 'granary':
      case 'windmill':
        return (cx, cz) => {
          let best = 99;
          for (const p of v.plots) best = Math.min(best, Math.hypot(cx - (p.x0 + p.x1) / 2, cz - (p.y0 + p.y1) / 2));
          return best * 0.8 - Math.hypot(cx - v.cx, cz - v.cz) * (type === 'windmill' ? 0.6 : 0.3);
        };
      case 'barracks':
        return (cx, cz) => -Math.hypot(cx - v.cx, cz - v.cz) * 0.8;
      default:
        return null;
    }
  }

  _nearestForeignVillage(v) {
    let best = null,
      bd = Infinity;
    for (const o of this.villages) {
      if (!o.alive || o.kingdom === v.kingdom) continue;
      const d = geoDist(this.world, o.cx, o.cz, v.cx, v.cz);
      if (d < bd) {
        bd = d;
        best = o;
      }
    }
    return bd < 90 ? best : null;
  }

  _isCoastalVillage(v) {
    const w = this.world;
    const n = spiralCount(Math.min(30, v.buildRadius + 7));
    let water = 0;
    for (let k = 0; k < n; k++) {
      const [dx, dy] = SPIRAL[k];
      const x = Math.floor(v.cx) + dx,
        y = Math.floor(v.cz) + dy;
      if (w.inBounds(x, y) && w.height[y * w.w + x] < SEA_LEVEL - 0.5) water++;
    }
    return water >= 10;
  }

  _hasRockNear(v) {
    const w = this.world;
    const n = spiralCount(Math.min(30, v.buildRadius + 16));
    for (let k = 0; k < n; k++) {
      const [dx, dy] = SPIRAL[k];
      const x = Math.floor(v.cx) + dx,
        y = Math.floor(v.cz) + dy;
      if (!w.inBounds(x, y)) continue;
      const i = y * w.w + x;
      const f = w.flora[i];
      if (f === FLORA.BOULDER || f === FLORA.ROCK_SMALL || (w.type[i] === TILE.ROCK && w.height[i] >= 0)) return true;
    }
    return false;
  }

  // Great works never stall for ever: every 2 s the realm checks its building
  // sites; one idle for ten years is finished by masons sent from across the
  // realm (the stage completes), or, if barely begun, given up and refunded.
  _worksTick() {
    const now = this.game.time.total;
    for (const b of this.buildings) {
      if (!b.alive || !BUILDING_TYPES[b.type]?.monument) continue;
      const prog = b.constructing ? b.progress : b.upgrading ? b.upgradeProgress || 0 : -1;
      if (prog < 0) {
        b.lastProg = null;
        continue;
      }
      if (b.lastProg == null || prog > b.lastProg + 0.004) {
        b.lastProg = prog;
        b.progT = now;
        continue;
      }
      if (now - (b.progT ?? now) < YEAR * 10) continue;
      const v = this.villages[b.village];
      const K = this.kingdoms[b.kingdom];
      b.lastProg = null;
      b.progT = now;
      if (b.constructing && b.progress < 0.2) {
        if (v) {
          this._note(`🏚 The works on the ${buildingLabel({ ...b, level: 3 })} at ${v.name} are given up`, 'info', { x: b.x, z: b.z }, 'monquit' + b.id, 1);
          v.stone += 40;
          v.wood += 20;
        }
        this.destroyBuilding(b, 'cancelled');
        continue;
      }
      if (v && K) this._note(`🏗 Masons from across ${this._kn(K)} finish the stalled works at ${v.name}`, 'info', { x: b.x, z: b.z }, 'monfund' + b.id, 30);
      if (b.constructing) this._finishBuilding(b);
      else this._finishUpgrade(b);
    }
  }

  _finishBuilding(b) {
    b.era = Math.max(b.era ?? 0, this.kingdoms[b.kingdom]?.era ?? 0);
    b.builtEra = this.kingdoms[b.kingdom]?.era ?? 0;
    b.constructing = false;
    b.progress = 1;
    b.hp = b.maxHp;
    this.version++;
    const v = this.villages[b.village];
    if (v) this._updateVillageDerived(v);
    if (BUILDING_TYPES[b.type].monument && v) this._monumentStage(b, v);
    this._firstBuild?.(b);
    if (b.type === 'temple' && v) this._note(`${v.name} completes its ${buildingLabel(b).toLowerCase()}.`, 'info', { x: b.x, z: b.z }, 'temple' + v.id, 600);
    this._fx('sparkle', b.x, b.z, 0.8);
  }

  _finishUpgrade(b) {
    const def = BUILDING_TYPES[b.type];
    b.upgrading = false;
    b.upgradeProgress = 0;
    b.level = Math.min(def.levels, b.level + 1);
    b.era = Math.max(b.era ?? 0, this.kingdoms[b.kingdom]?.era ?? 0);
    b.maxHp = def.hp[b.level - 1] ?? b.maxHp;
    b.hp = b.maxHp;
    this.version++;
    const v = this.villages[b.village];
    if (v) this._updateVillageDerived(v);
    this._sfx('bell', b.x, b.z, 1.5);
    if (b.type === 'hall' && v) this._note(`${v.name} raises a ${buildingLabel(b).toLowerCase()}.`, 'good', { x: b.x, z: b.z });
    if (def.monument && v) this._monumentStage(b, v);
    this._firstBuild?.(b);
    this._fx('sparkle', b.x, b.z, 1);
  }

  // A stage of a monument is finished: the chronicle marks it, and the last
  // stage brings the realm its gift.
  _monumentStage(b, v) {
    const K = this.kingdoms[b.kingdom];
    const name = buildingLabel({ ...b, level: 3 });
    if (b.level >= 3) {
      const fx = MONUMENT_FX[b.type === 'colossus' ? 'colossus' : b.style] || MONUMENT_FX.vale;
      this._note(`🏛 The ${name} of ${v.name} stands complete, glory of ${K ? this._theK(K) : 'the realm'}: ${fx.text}`, 'good', { x: b.x, z: b.z }, 'wonderdone' + b.id, 1);
      this._fx('magic', b.x, b.z, 2);
      this._sfx('bell', b.x, b.z, 0, true);
    } else this._note(`🏗 The ${name} of ${v.name} rises: stage ${b.level} of 3 stands`, 'info', { x: b.x, z: b.z }, 'monlvl' + b.id + b.level, 1);
    this._wonderFx();
  }

  // Each realm's gifts from its finished monuments (partial stages give part).
  _wonderFx() {
    for (const k of this.kingdoms) if (k.wonderFx) k.wonderFx = null;
    for (const b of this.buildings) {
      if (!b.alive || !(BUILDING_TYPES[b.type]?.monument || (b.type === 'academy' && !b.constructing))) continue;
      const k = this.kingdoms[b.kingdom];
      if (!k?.alive) continue;
      const done = (b.constructing ? 0 : b.upgrading ? b.level - 1 : b.level) / 3;
      if (done <= 0) continue;
      const fx = MONUMENT_FX[b.type === 'colossus' ? 'colossus' : b.style] || MONUMENT_FX.vale;
      const out = k.wonderFx || (k.wonderFx = {});
      if (b.type === 'academy') {
        out.research = (out.research || 1) * 1.08;
        continue;
      }
      for (const [key, val] of Object.entries(fx.mods)) {
        if (key.endsWith('+')) out[key] = (out[key] || 0) + val * done;
        else out[key] = (out[key] || 1) * (1 + (val - 1) * done);
      }
    }
  }

  // ------------------------------------------------------------------ damage
  // Buildings near a point, from a coarse grid of the building list (rebuilt
  // when the list changes; buildings never move): indices into
  // this.buildings in list order, a superset of those within r of (x, z).
  _buildingsNear(x, z, r) {
    const list = this.buildings;
    const C = 16;
    let G = this._bGrid;
    if (!G || G.list !== list || G.n !== list.length) {
      const W = this.world;
      const gw = Math.ceil(W.w / C) + 1,
        gh = Math.ceil(W.h / C) + 1;
      const cells = new Array(gw * gh);
      for (let k = 0; k < list.length; k++) {
        const b = list[k];
        const cx0 = Math.max(0, Math.floor(b.tx / C)),
          cx1 = Math.min(gw - 1, Math.floor((b.tx + b.w) / C)),
          cy0 = Math.max(0, Math.floor(b.ty / C)),
          cy1 = Math.min(gh - 1, Math.floor((b.ty + b.h) / C));
        for (let cy = cy0; cy <= cy1; cy++)
          for (let cx = cx0; cx <= cx1; cx++) (cells[cy * gw + cx] || (cells[cy * gw + cx] = [])).push(k);
      }
      G = this._bGrid = { list, n: list.length, gw, gh, cells, out: [] };
    }
    const out = G.out;
    out.length = 0;
    const cx0 = Math.max(0, Math.floor((x - r) / C)),
      cx1 = Math.min(G.gw - 1, Math.floor((x + r) / C)),
      cy0 = Math.max(0, Math.floor((z - r) / C)),
      cy1 = Math.min(G.gh - 1, Math.floor((z + r) / C));
    for (let cy = cy0; cy <= cy1; cy++)
      for (let cx = cx0; cx <= cx1; cx++) {
        const c = G.cells[cy * G.gw + cx];
        if (c) for (const k of c) out.push(k);
      }
    if (cx1 > cx0 || cy1 > cy0) {
      out.sort((a, b) => a - b);
      let n = 0;
      for (let k = 0; k < out.length; k++) if (!n || out[k] !== out[n - 1]) out[n++] = out[k];
      out.length = n;
    }
    return out.slice();
  }

  // A drought (the Drought power): the towns within radius of (x, z) see
  // their unripe crops wither and their stores spoil, and for some
  // years their fields bear next to nothing, so a famine follows unless kin
  // send grain. Returns the towns struck.
  drought(x, z, radius, years = 4) {
    const w = this.world;
    const now = this.game.time.total;
    const hit = [];
    for (const v of this.villages) {
      if (!v.alive || geoDist(w, v.cx, v.cz, x, z) > radius + (v.radius || 6) * 0.5) continue;
      v.droughtUntil = Math.max(v.droughtUntil || 0, now + YEAR * years);
      // the stores spoil, most of them: a famine follows once what is left
      // is eaten and no kin or cannery can send more (round 29: the stores
      // were emptied and a famine declared at once, while a town still
      // held 950 meals a moment before)
      v.food *= 0.3;
      for (const p of v.plots) {
        let dirty = false;
        for (const i of p.tiles)
          if (w.flora[i] === FLORA.WHEAT && w.floraGrowth[i] < 1) {
            w.flora[i] = FLORA.NONE;
            w.floraGrowth[i] = 0;
            dirty = true;
          }
        if (dirty) w.markDirty('flora', p.x0, p.y0, p.x1, p.y1);
      }
      hit.push(v);
    }
    if (w.wetness) w.forEachInRadius(x, z, radius, (tx, ty, d, i) => (w.wetness[i] = 0));
    return hit;
  }

  damageArea(x, z, radius, amount, cause = 'disaster') {
    // (only the buildings the grid puts near the point, in list order: the
    // same buildings as a pass over the whole list; NaN or huge radii fall back)
    const all = !(radius < 256) || !Number.isFinite(x) || !Number.isFinite(z);
    const list = this.buildings;
    const near = all ? null : this._buildingsNear(x, z, radius);
    const n = all ? list.length : near.length;
    for (let q = 0; q < n; q++) {
      const b = all ? list[q] : list[near[q]];
      if (!b || !b.alive) continue;
      const nx = clamp(x, b.tx, b.tx + b.w),
        nz = clamp(z, b.ty, b.ty + b.h);
      const d = Math.hypot(nx - x, nz - z);
      if (d > radius) continue;
      const k = 1 - (d / Math.max(radius, 0.001)) * 0.6;
      const mult = BUILDING_TYPES[b.type].wall ? 0.5 : 1;
      if (cause === 'fire' || cause === 'lava' || cause === 'lightning' || cause === 'meteor' || cause === 'explosion') {
        b.burning = Math.max(b.burning, cause === 'lava' ? 1 : cause === 'fire' ? 0.5 : 0.6);
      }
      this.damageBuilding(b, amount * k * mult * this._bGuard(b, cause), cause);
    }
  }

  damageBuilding(b, amount, cause = 'damage') {
    if (!b || !b.alive) return;
    b.hp -= amount;
    this.stateVersion++;
    if ((cause === 'siege' || cause === 'killed') && b.hp < b.maxHp * 0.45 && !BUILDING_TYPES[b.type].wall) b.burning = Math.max(b.burning, 0.35 + (1 - b.hp / b.maxHp) * 0.5);
    if (b.hp <= 0) this.destroyBuilding(b, cause);
  }

  destroyBuilding(b, cause = 'destroyed') {
    if (!b.alive) return;
    const w = this.world;
    b.alive = false;
    b.ruin = true;
    b.ruinT = this.game.time.total;
    this._lossNote(b, cause);
    if (!this.law('miscRuins')) b.ruinT -= YEAR * 10; // no lasting ruins: cleared on the next sweep
    b.hp = 0;
    b.constructing = false;
    b.upgrading = false;
    b.burning = cause === 'fire' || cause === 'lava' ? 0.5 : b.burning * 0.5;
    for (let y = b.ty; y < b.ty + b.h; y++)
      for (let x = b.tx; x < b.tx + b.w; x++) {
        const i = y * w.w + x;
        if (w.building[i] === b.id) w.building[i] = -1;
        this.use[i] = USE.RUIN;
      }
    const v = this.villages[b.village];
    if (BUILDING_TYPES[b.type]?.monument && cause === 'cancelled') {
      b.ruinT -= YEAR * 10; // only footings: cleared on the next sweep
      this._wonderFx();
    } else if (BUILDING_TYPES[b.type]?.monument) {
      // a fallen monument may be raised again
      if (v) this._note(`🏚 The ${buildingLabel({ ...b, level: 3 })} of ${v.name} has fallen`, 'bad', { x: b.x, z: b.z }, 'wonderfell' + b.id, 1);
      this._wonderFx();
    }
    if (v) {
      v.buildings = v.buildings.filter((o) => o !== b);
      if (v.hall === b) v.hall = null;
      this._updateVillageDerived(v);
    }
    this._fx('debris', b.x, b.z, 1.2, true);
    this._fx('dust', b.x, b.z, 1.6, true);
    this._fx('smoke', b.x, b.z, 1.2, true);
    if (b.type === 'hall' && v && v.alive && !b.abandoned) this._note(`The ${buildingLabel(b).toLowerCase()} of ${v.name} has been destroyed!`, b.besieged && this.game.time.total - b.besieged < 30 ? 'war' : 'bad', { x: b.x, z: b.z });
    this.version++;
    if (v && v.alive && !v.buildings.some((o) => o.alive && !BUILDING_TYPES[o.type].wall) && (v.razed || v.pop < 3)) this._abandon(v, v.razed ? 'razed' : 'empty');
  }

  _buildingsTick(dt) {
    const g = this.game;
    const w = this.world;
    const now = g.time.total;
    const weather = g.env.weather || {};
    const wet = weather.type === 'rain' || weather.type === 'storm' || weather.type === 'snow' ? weather.intensity ?? 1 : 0;
    let removed = false;
    for (const b of this.buildings) {
      if (!b.alive) {
        if (b.burning > 0) b.burning = Math.max(0, b.burning - dt * 0.03);
        if (now - b.ruinT > YEAR * 2) {
          b.gone = true;
          removed = true;
        }
        continue;
      }
      // tile fire
      let f = 0;
      for (let y = b.ty; y < b.ty + b.h; y++)
        for (let x = b.tx; x < b.tx + b.w; x++) {
          const fi = w.fire[y * w.w + x];
          if (fi > f) f = fi;
        }
      if (f > 0.15 && b.burning < f * 0.8) {
        b.burning = f * 0.8;
        this.stateVersion++;
      }
      if (b.abandoned) {
        this.damageBuilding(b, dt * b.maxHp * 0.02, 'decay');
        if (!b.alive) continue;
      }
      if (b.burning > 0) {
        const def = BUILDING_TYPES[b.type];
        // fire brigades and fire engines (breadth.js: the town's fire guard)
        const fg = this.villages[b.village]?.guard?.fire || 0;
        this.damageBuilding(b, b.burning * (def.wall ? 1.5 : 4.5) * (1 - 0.5 * fg) * dt, 'fire');
        if (!b.alive) continue;
        b.burning = clamp(b.burning + (wet ? -0.15 * wet : 0.015) * dt - fg * 0.35 * dt, 0, 1);
        if (b.burning > 0.55 && this.rng.chance(0.04 * dt)) {
          const tx = b.tx + this.rng.int(-1, b.w),
            ty = b.ty + this.rng.int(-1, b.h);
          if (w.inBounds(tx, ty)) g.disasters?.ignite?.(tx, ty, 0.5);
        }
        this.stateVersion++;
      }
      // flooded
      const ci = Math.floor(b.z) * w.w + Math.floor(b.x);
      if (b.type !== 'docks' && w.height[ci] < SEA_LEVEL - 0.15 - (this.villages[b.village]?.guard?.flood || 0) * 0.8) this.destroyBuilding(b, 'flood'); // (levees hold the water back)
    }
    if (removed) {
      for (const b of this.buildings) {
        if (!b.gone) continue;
        for (let y = b.ty; y < b.ty + b.h; y++)
          for (let x = b.tx; x < b.tx + b.w; x++) {
            const i = y * w.w + x;
            if (this.use[i] === USE.RUIN) this.use[i] = USE.FREE;
          }
        this._bById.delete(b.id);
      }
      this.buildings = this.buildings.filter((b) => !b.gone);
      this.version++;
    }
  }

  _onHeight(r) {
    // new land where the walkers' map of pieces had water (brain.js
    // _walkComp): rebuilt before it is next asked (a look over the changed
    // rectangle costs far less than rebuilding the map at every edit)
    const L = this._wcl;
    if (L && !this._wcDirty) {
      const w = this.world,
        H = w.height;
      for (let y = r.y0; y <= r.y1 && !this._wcDirty; y++)
        for (let x = r.x0, i = y * w.w + r.x0; x <= r.x1; x++, i++)
          if (L[i] === -1 && H[i] >= SEA_LEVEL) {
            this._wcDirty = true;
            break;
          }
    }
    if (this._flattening) return;
    this._terrDirty = true;
    const w = this.world;
    for (const b of this.buildings) {
      if (!b.alive) continue;
      if (b.tx + b.w < r.x0 - 1 || b.tx > r.x1 + 1 || b.ty + b.h < r.y0 - 1 || b.ty > r.y1 + 1) continue;
      let sum = 0,
        n = 0,
        hmin = Infinity,
        hmax = -Infinity;
      for (let y = b.ty; y < b.ty + b.h; y++)
        for (let x = b.tx; x < b.tx + b.w; x++) {
          const h = w.height[y * w.w + x];
          sum += h;
          n++;
          hmin = Math.min(hmin, h);
          hmax = Math.max(hmax, h);
        }
      const avg = sum / n;
      if (Math.abs(avg - b.y) > 0.2) {
        if (hmax - hmin > 2.2) this.damageBuilding(b, b.maxHp * 0.6 * this._bGuard(b, 'quake'), 'quake');
        if (!b.alive) continue;
        b.y = avg;
      }
      b.groundMin = this._groundMin(b);
    }
    this.version++;
  }

  _regrowTick() {
    const w = this.world;
    const now = this.game.time.total;
    if (!this.regrow.length) return;
    const keep = [];
    for (const r of this.regrow) {
      if (r.at > now) {
        keep.push(r);
        continue;
      }
      if (w.flora[r.i] !== FLORA.STUMP || this.use[r.i] !== USE.FREE) continue;
      const x = r.i % w.w,
        y = (r.i / w.w) | 0;
      if (r.flora) w.setFlora(x, y, r.flora, 0.12);
      else w.setFlora(x, y, FLORA.NONE);
    }
    this.regrow = keep.length > 4000 ? keep.slice(-4000) : keep;
  }

  // ------------------------------------------------------------------ land & territory
  _computeLand() {
    const w = this.world;
    const W = w.w,
      H = w.h;
    const id = this.landId;
    id.fill(-1);
    this._landSizes = new Map();
    const stack = new Int32Array(w.size);
    let next = 0;
    for (let s = 0; s < w.size; s++) {
      if (id[s] !== -1 || w.height[s] < SEA_LEVEL) continue;
      let sp = 0;
      stack[sp++] = s;
      id[s] = next;
      let size = 0;
      while (sp) {
        const i = stack[--sp];
        size++;
        const x = i % W,
          y = (i / W) | 0;
        if (x > 0 && id[i - 1] === -1 && w.height[i - 1] >= SEA_LEVEL) {
          id[i - 1] = next;
          stack[sp++] = i - 1;
        }
        if (x < W - 1 && id[i + 1] === -1 && w.height[i + 1] >= SEA_LEVEL) {
          id[i + 1] = next;
          stack[sp++] = i + 1;
        }
        if (y > 0 && id[i - W] === -1 && w.height[i - W] >= SEA_LEVEL) {
          id[i - W] = next;
          stack[sp++] = i - W;
        }
        if (y < H - 1 && id[i + W] === -1 && w.height[i + W] >= SEA_LEVEL) {
          id[i + W] = next;
          stack[sp++] = i + W;
        }
      }
      this._landSizes.set(next, size);
      next++;
    }
    for (const v of this.villages) if (v.alive) v.landId = id[Math.floor(v.cz) * W + Math.floor(v.cx)];
  }

  // Territory spreads from every village across the land by travel cost:
  // slopes, ridges, forest and especially water are expensive, so rivers and
  // mountain chains become natural borders. Multi-source Dijkstra; each tile
  // goes to the source that reaches it cheapest relative to its strength.
  // Territory changes only when settlements grow, shrink, change hands or the
  // land itself is reshaped; otherwise skip the map-wide flood fill (a refresh
  // still runs every 30 s for the slow incumbency drift).
  _territoryIfChanged(every = 30, gap = 0) {
    let sig = this.villages.length * 7919;
    // (radius in two-tile steps: a birth or a death no longer redraws the map)
    for (const v of this.villages) if (v.alive) sig = (Math.imul(sig, 31) + v.id * 131 + v.kingdom * 977 + Math.round(v.radius / 2) * 17 + v.tier * 5) | 0;
    for (const b of this.buildings) if (b.alive && !b.constructing && (b.type === 'watchtower' || b.type === 'tower')) sig = (Math.imul(sig, 31) + b.id) | 0;
    const now = this.game.time.total;
    if (sig === this._terrSig && !this._terrDirty && now - (this._terrT ?? -1e9) < every) return;
    // (round 31: a changed shore or a town's own claim spread on founding,
    // the dirty mark, waits out the same gap; it forced a whole fill at every
    // look, and the fill had grown to 7% of the coarse tick in a busy century)
    if (gap && this._aliveN === this._terrAliveN && now - (this._terrT ?? -1e9) < gap) return;
    this._terrAliveN = this._aliveN;
    this._terrSig = sig;
    this._terrDirty = false;
    this._terrT = now;
    this._territory(null, globalThis.__terrSliceOff ? Infinity : TERR_SLICE_MS);
  }

  // addV: a village just founded. Its claim is spread into the last fill's
  // map at once (the rest stands until the next scheduled refresh, which the
  // new village's arrival triggers within seconds) instead of a whole new fill.
  // budgetMs (round 37): a scheduled refresh runs in slices of about that
  // many milliseconds, one a tick, and the realms' borders change when the
  // fill is done (a whole fill took about 53 ms on a Year 600 Medium map).
  // A village founded meanwhile joins the fill under way.
  _territory(addV = null, budgetMs = Infinity) {
    const w = this.world;
    const F0 = this._tFill;
    if (F0) {
      if (addV) {
        this._tSeedVillage(F0, addV);
        return;
      }
      // a whole fill asked for at once: the one under way is dropped (the
      // tiles it reached are reset; the last fill's list stands)
      for (let k = 0; k < F0.nt; k++) {
        const i = F0.touch[k];
        this._terrBest[i] = 1e9;
        this._terrOwner[i] = -1;
      }
      this._tFill = null;
    }
    const best = this._terrBest; // normalised cost (cost / strength)
    const own = this._terrOwner;
    // Only the tiles the last fill reached can hold a cost or an owner: reset
    // those (and later publish only those and the newly reached ones) instead
    // of sweeping the whole map, the same result for a fraction of the work on
    // a big map whose realms cover a small share of it. The first fill after
    // a (re)start sweeps everything.
    if (!this._tTouch || this._tTouch.length !== w.size) {
      this._tTouch = new Int32Array(w.size);
      this._tPrev = new Int32Array(w.size);
      this._tPrevN = -1;
    }
    const prev = this._tPrev,
      prevN = this._tPrevN;
    const full = prevN < 0 || this._tWorld !== w.owner;
    if (addV && full) addV = null; // (no fill to add to yet: a whole one)
    const add = !!addV;
    if (!add && full) {
      best.fill(1e9);
      own.fill(-1);
    } else if (!add)
      for (let k = 0; k < prevN; k++) {
        const i = prev[k];
        best[i] = 1e9;
        own[i] = -1;
      }
    if (!this._tq || this._tq.length < w.size * 2) {
      this._tq = new Int32Array(w.size * 2);
      this._tqf = new Float32Array(w.size * 2);
      this._tlim = new Float32Array(w.size);
    }
    // per-source strength lives in a parallel array keyed by tile
    if (!this._tstr || this._tstr.length !== w.size) this._tstr = new Float32Array(w.size);
    // (adding: newly reached tiles join the last fill's list, reset next time)
    const F = {
      add,
      full,
      chg: add ? [] : null,
      touch: add ? prev : this._tTouch,
      nt: add ? prevN : 0,
      prevN,
      n: 0,
      // (on a big map the same number of villages holds wider country)
      reach: this._territoryReach(),
    };
    for (const v of add ? [addV] : this.villages) this._tSeedVillage(F, v);
    if (!add) this._tFill = F;
    this._tFillRun(F, add ? Infinity : budgetMs);
  }

  // a village's claim as sources of a fill: the town and its towers
  _tSeedVillage(F, v) {
    if (!v.alive) return;
    const k = this.kingdoms[v.kingdom];
    if (!k || !k.alive) return;
    const strength = 1 + v.tier * 0.25 + (k.capital === v.id ? 0.15 : 0);
    this._tSeed(F, v.cx, v.cz, (v.radius * 1.05 + v.tier * 4) * F.reach, v.kingdom, strength); // towns and cities hold the countryside around them
    for (const b of v.buildings) if (b.alive && !b.constructing && (b.type === 'watchtower' || b.type === 'tower')) this._tSeed(F, b.x, b.z, b.type === 'watchtower' ? 7 : 4, v.kingdom, 0.9);
  }
  _tSeed(F, cx, cz, R, kid, strength) {
    const w = this.world;
    const best = this._terrBest;
    const tx = Math.floor(cx),
      ty = Math.floor(cz);
    if (!w.inBounds(tx, ty)) return;
    const i = ty * w.w + tx;
    if (best[i] <= 0) return;
    if (best[i] === 1e9) F.touch[F.nt++] = i;
    if (F.add) F.chg.push(i);
    best[i] = 0;
    this._terrOwner[i] = kid;
    this._tstr[i] = strength;
    this._tlim[i] = R;
    // into the queue at cost 0
    const qi = this._tq,
      qf = this._tqf;
    if (F.n >= qi.length) return;
    let c = F.n++;
    while (c > 0) {
      const pp = (c - 1) >> 1;
      if (qf[pp] <= 0) break;
      qi[c] = qi[pp];
      qf[c] = qf[pp];
      c = pp;
    }
    qi[c] = i;
    qf[c] = 0;
  }

  // Spread the fill's claims for about budgetMs; publish when it is done.
  _tFillRun(F, budgetMs = Infinity) {
    const w = this.world;
    const W = w.w;
    const best = this._terrBest,
      own = this._terrOwner;
    const add = F.add,
      chg = F.chg,
      touch = F.touch;
    let nt = F.nt;
    const qi = this._tq,
      qf = this._tqf,
      lim = this._tlim,
      str = this._tstr;
    let n = F.n;
    const push = (i, f) => {
      if (n >= qi.length) return;
      let c = n++;
      while (c > 0) {
        const pp = (c - 1) >> 1;
        if (qf[pp] <= f) break;
        qi[c] = qi[pp];
        qf[c] = qf[pp];
        c = pp;
      }
      qi[c] = i;
      qf[c] = f;
    };
    const pop = () => {
      const top = qi[0];
      const li = qi[--n],
        lf = qf[n];
      let c = 0;
      for (;;) {
        const l = c * 2 + 1;
        if (l >= n) break;
        let m = l;
        if (l + 1 < n && qf[l + 1] < qf[l]) m = l + 1;
        if (qf[m] >= lf) break;
        qi[c] = qi[m];
        qf[c] = qf[m];
        c = m;
      }
      qi[c] = li;
      qf[c] = lf;
      return top;
    };
    const H = w.height,
      type = w.type,
      owner0 = w.owner,
      Hh = w.h;
    const timed = budgetMs < Infinity;
    const t0 = timed ? performance.now() : 0;
    let pops = 0;
    while (n) {
      // (the clock is read every few hundred tiles)
      if (timed && (++pops & 511) === 0 && performance.now() - t0 > budgetMs) break;
      const f0 = qf[0];
      const i = pop();
      const ci = best[i];
      // a tile reached again more cheaply since this entry was queued has
      // already spread from there (relaxing it again changes nothing)
      if (f0 > ci) continue;
      const kid = own[i];
      const sr = str[i],
        R = lim[i];
      const x = i % W,
        y = (i / W) | 0;
      const h0 = H[i];
      for (let d = 0; d < 8; d++) {
        const dx = TERR_DX[d],
          dy = TERR_DY[d];
        const nx = x + dx,
          ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= Hh) continue;
        const j = ny * W + nx;
        const hj = H[j];
        let c = dx && dy ? 1.414 : 1;
        if (hj < SEA_LEVEL) c += 7; // water: rivers and straits are borders
        else {
          const climb = hj - h0;
          c += Math.abs(climb) * 1.1 + Math.max(0, climb) * 0.8;
          const t = type[j];
          if (t === TILE.ROCK || t === TILE.SNOW) c += 1.2;
          else if (t === TILE.FOREST || t === TILE.JUNGLE || t === TILE.SWAMP) c += 0.25;
        }
        if (owner0[j] === kid) c *= 0.9; // incumbency
        const nc = ci + c / sr;
        const bj = best[j];
        if (nc > R || nc >= bj) continue;
        if (bj === 1e9) touch[nt++] = j;
        if (add) chg.push(j);
        best[j] = nc;
        own[j] = kid;
        str[j] = sr;
        lim[j] = R;
        push(j, nc);
      }
    }
    F.n = n;
    F.nt = nt;
    if (n) return false; // (more on the next tick)
    if (this._tFill === F) this._tFill = null;
    this._tPublish(F);
    return true;
  }

  // The fill is done: publish the owners (only what changed), the label
  // anchors and the border lengths.
  _tPublish(F) {
    const w = this.world;
    const W = w.w;
    const best = this._terrBest,
      own = this._terrOwner;
    const H = w.height;
    const add = F.add,
      chg = F.chg,
      touch = F.touch,
      nt = F.nt,
      full = F.full;
    const prev = this._tPrev,
      prevN = F.prevN;
    if (add) {
      // publish only what the newcomer took; labels and border lengths wait
      // for the next refresh
      const owner = w.owner;
      let x0 = W,
        y0 = w.h,
        x1 = -1,
        y1 = -1;
      for (const i of chg) {
        let o = own[i];
        if (o >= 0 && H[i] < SEA_LEVEL) own[i] = o = -1;
        if (owner[i] === o) continue;
        owner[i] = o;
        const x = i % W,
          y = (i / W) | 0;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      if (x1 >= 0) w.markDirty('owner', x0, y0, x1, y1);
      this._tPrevN = nt;
      this._terrDirty = true;
      return;
    }
    // land only; publish the changes; sum each realm's land for its label
    // (over the tiles reached now and the ones reached last time: every tile
    // that can hold an owner, or lose one)
    const K = this.kingdoms.length;
    const sx = new Float64Array(K),
      sz = new Float64Array(K),
      cnt = new Float64Array(K);
    // only the land the capital stands on counts (colonies across the sea
    // would pull the centre out into the ocean)
    const capLand = this.kingdoms.map((k) => (k.alive && this.villages[k.capital] ? this.villages[k.capital].landId : -2));
    const landId = this.landId;
    const owner = w.owner;
    const Hh2 = w.h;
    let x0 = W,
      y0 = Hh2,
      x1 = -1,
      y1 = -1;
    const mark = (i) => {
      const x = i % W,
        y = (i / W) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    };
    // tiles that lost their owner (reached last time or, on a full sweep, anywhere)
    if (full) {
      for (let i = 0, n2 = w.size; i < n2; i++) if (owner[i] >= 0 && best[i] === 1e9) (owner[i] = -1), mark(i);
    } else
      for (let k = 0; k < prevN; k++) {
        const i = prev[k];
        if (best[i] === 1e9 && owner[i] !== -1) (owner[i] = -1), mark(i);
      }
    for (let k = 0; k < nt; k++) {
      const i = touch[k];
      let o = own[i];
      if (o >= 0 && H[i] < SEA_LEVEL) own[i] = o = -1;
      if (owner[i] !== o) (owner[i] = o), mark(i);
      if (o < 0 || (capLand[o] >= 0 && landId[i] !== capLand[o])) continue;
      sx[o] += i % W;
      sz[o] += (i / W) | 0;
      cnt[o]++;
    }
    if (x1 >= 0) w.markDirty('owner', x0, y0, x1, y1);
    // label anchors: the realm's own land nearest the centre of its territory
    // (ties go to the first tile in map order); border lengths between kingdoms
    const near = new Float64Array(K).fill(Infinity);
    const at = new Int32Array(K).fill(-1);
    for (let k = 0; k < K; k++)
      if (cnt[k]) {
        sx[k] /= cnt[k];
        sz[k] /= cnt[k];
      }
    const borders = this._borders;
    borders.clear();
    const last = Hh2 - 1;
    for (let k = 0; k < nt; k++) {
      const i = touch[k];
      const o = own[i];
      if (o < 0) continue;
      const x = i % W,
        y = (i / W) | 0;
      if (cnt[o] && H[i] >= SEA_LEVEL + 0.1 && !(capLand[o] >= 0 && landId[i] !== capLand[o])) {
        const d = (x - sx[o]) ** 2 + (y - sz[o]) ** 2;
        if (d < near[o] || (d === near[o] && i < at[o])) (near[o] = d), (at[o] = i);
      }
      if (y === last || x === W - 1) continue;
      const r = own[i + 1],
        dn = own[i + W];
      if (r >= 0 && r !== o) borders.set(relKey(o, r), (borders.get(relKey(o, r)) || 0) + 1);
      if (dn >= 0 && dn !== o) borders.set(relKey(o, dn), (borders.get(relKey(o, dn)) || 0) + 1);
    }
    // this fill's tiles are the next one's to reset
    this._tPrev = touch;
    this._tTouch = prev;
    this._tPrevN = nt;
    this._tWorld = owner;
    for (const k of this.kingdoms) {
      if (at[k.id] >= 0) {
        k.labelX = (at[k.id] % W) + 0.5;
        k.labelZ = ((at[k.id] / W) | 0) + 0.5;
      } else k.labelX = k.labelZ = null;
    }
  }

  // ------------------------------------------------------------------ helpers
  // Notifications, de-duplicated: the same key (or text) within `cooldown`
  // seconds is dropped, and the feed is limited to meaningful events.
  law(key, def = true) {
    const v = this.game.laws?.[key];
    return v == null ? def : v;
  }

  _noteCollapse(cause) {
    this.collapses = this.collapses || {};
    this.collapses[cause] = (this.collapses[cause] || 0) + 1;
  }

  // Everything notable goes to the civ chronicle; _note also posts to the feed.
  _history(text, kind = 'info', pos = null) {
    const e = { t: this.game.time.total, year: Math.floor(this.game.time.total / YEAR), text, kind, x: pos?.x, z: pos?.z };
    this.history.push(e);
    if (this.history.length > 800) this.history.splice(0, this.history.length - 800);
    this.game.events.emit('civ:history', e);
  }

  _note(text, kind = 'info', pos = null, key = null, cooldown = 45) {
    const now = this.game.time.total;
    const k = key || text;
    const last = this._noteT.get(k);
    if (last != null && now - last < cooldown) return false;
    this._noteT.set(k, now);
    if (this._noteT.size > 400) for (const [kk, t] of this._noteT) if (now - t > 600) this._noteT.delete(kk);
    this.noteCount = (this.noteCount || 0) + 1;
    this._history(text, kind, pos);
    this.game.notify(text, kind, pos);
    return true;
  }

  // Positional sound, throttled per sound name and skipped off-screen or
  // while fast-forwarding.
  _sfx(name, x, z, minGap = 0.4, force = false) {
    const g = this.game;
    if (!g.audio?.play || this._ticksSinceFrame > 45) return;
    const now = g.time.realTime ?? 0;
    const last = this._sfxT?.get(name) ?? -99;
    if (now - last < minGap) return;
    if (!force) {
      const rig = g.cameraRig;
      if (rig && Math.hypot(rig.cur.x - x, rig.cur.z - z) > rig.cur.dist * 0.9 + 10) return;
    }
    (this._sfxT || (this._sfxT = new Map())).set(name, now);
    try {
      g.audio.play(name, { pos: { x, z } });
    } catch {
      /* audio is optional */
    }
  }

  _fx(type, x, z, scale = 1, force = false) {
    const g = this.game;
    if (!g.fx?.emit) return;
    if (this._ticksSinceFrame > 45) return; // fast-forwarding
    if (!force) {
      if (this._fxBudget < 1) return;
      const rig = g.cameraRig;
      if (rig) {
        const dd = Math.hypot(rig.cur.x - x, rig.cur.z - z);
        if (dd > rig.cur.dist * 1.1 + 15) return;
      }
      this._fxBudget -= 1;
    }
    g.fx.emit(type, { x, z }, { scale });
  }

  grantPlenty(v) {
    if (!v || !v.alive) return false;
    const w = this.world;
    v.food = Math.max(v.food, v.foodCap);
    v.starving = false;
    for (const p of v.plots) {
      for (const i of p.tiles) {
        const x = i % w.w,
          y = (i / w.w) | 0;
        if (w.type[i] !== TILE.FARMLAND) w.setType(x, y, TILE.FARMLAND);
        w.setFlora(x, y, FLORA.WHEAT, 1);
      }
    }
    v.loyaltyBoost = 20;
    this.fieldVersion++;
    this.game.fx?.burst?.('sparkle', { x: v.cx, z: v.cz }, 16, { scale: 2 });
    this.game.fx?.burst?.('heal', { x: v.cx, z: v.cz }, 6, { scale: 1.5 });
    this._note(`A season of plenty blesses ${v.name}: granaries overflow and the fields stand ripe.`, 'good', { x: v.cx, z: v.cz });
    return true;
  }

  // ------------------------------------------------------------------ inspect & stats
  _buildingAtPoint(x, z) {
    const w = this.world;
    const tx = Math.floor(x),
      ty = Math.floor(z);
    if (w.inBounds(tx, ty)) {
      const b = this._bById.get(w.building[w.idx(tx, ty)]);
      if (b) return b;
    }
    for (const b of this.buildings) if (x >= b.tx - 0.2 && x <= b.tx + b.w + 0.2 && z >= b.ty - 0.2 && z <= b.ty + b.h + 0.2) return b;
    return null;
  }

  inspect(hit) {
    if (!hit) return null;
    const b = this._buildingAtPoint(hit.x, hit.z);
    if (b) {
      const v = this.villages[b.village];
      const k = this.kingdoms[b.kingdom];
      const def = BUILDING_TYPES[b.type];
      let status = 'Standing';
      if (!b.alive) status = 'Ruins';
      else if (b.constructing) status = `Under construction (${Math.round(b.progress * 100)}%)`;
      else if (b.upgrading) status = `Being upgraded (${Math.round(b.upgradeProgress * 100)}%)`;
      if (b.alive && b.burning > 0.05) status = 'On fire!';
      const stats = [
        ['Status', status],
        ['Health', `${Math.max(0, Math.ceil(b.hp))} / ${b.maxHp}`],
        ['Style', this.cultureName(b.culture) || b.style],
      ];
      if (def.housing && b.alive) stats.push(['Houses', `${def.housing[b.level - 1]} people`]);
      if (def.levels > 1) stats.push(['Level', `${b.level} / ${def.levels}`]);
      // the building's own era (the realm's era is shown by the UI separately)
      const be = Math.min(b.builtEra ?? b.era ?? 0, k?.era ?? LAST_ERA);
      stats.push(['Built in', `${ERAS[be]?.name || 'Hearth'} era${b.gilded ? ', since gilded' : ''}`]);
      if (b.heritage) stats.push(['Heritage', `built Year ${b.heritage.built ?? Math.floor((b.builtAt || 0) / YEAR)}`]);
      if (b.type === 'hall' && v) {
        // wood / stone / gold / ore appear in the UI's "Village stores" section
        stats.push(['Population', v.pop], ['Food', `${Math.floor(v.food)} / ${v.foodCap}`]);
      }
      return {
        priority: 20,
        kind: 'building',
        building: b,
        village: v,
        kingdom: k,
        title: buildingLabel(b) + (b.alive ? '' : ' (ruins)'),
        subtitle: `${v ? v.name : 'Abandoned'}${k ? ' · ' + k.name : ''}`,
        stats,
      };
    }
    const v = this.villageAt(hit.x, hit.z, 6);
    if (v) return this._inspectVillage(v, 6);
    const k = this.kingdomAt(hit.tx, hit.ty);
    if (k) return this._inspectKingdom(k, 2);
    return null;
  }

  _inspectVillage(v, priority) {
    const k = this.kingdoms[v.kingdom];
    const tier = ['Village', 'Town', 'City'][v.tier];
    return {
      priority,
      kind: 'village',
      village: v,
      kingdom: k,
      title: v.name,
      subtitle: `${tier} of ${k ? this._theK(k) : 'the unclaimed lands'} · ${this.cultureName(v.culture)}`,
      stats: [
        ['Population', `${v.pop} (${v.children} children)`],
        ['Housing', v.housing],
        ['Food', `${Math.floor(v.food)} / ${v.foodCap}${v.starving ? ' (famine)' : ''}`],
        ['Buildings', v.buildings.filter((b) => b.alive).length],
        ['Fields', `${v.fieldCount} plots`],
        ['Loyalty', `${Math.round(v.loyalty)}%`],
        ['Culture', Object.entries(v.cultureMix || { [v.culture]: 1 }).sort((a, b) => b[1] - a[1]).map(([id, f]) => `${this.cultureName(id)} ${Math.round(f * 100)}%`).join(', ')],
      ],
    };
  }

  _inspectKingdom(k, priority) {
    const cap = this.villages[k.capital];
    const wars = this.enemiesOf(k.id).map((e) => this.kingdoms[e]?.name).filter(Boolean);
    const allies = [];
    for (const r of this.relations.values()) if (r.ally && (r.a === k.id || r.b === k.id)) allies.push(this.kingdoms[r.a === k.id ? r.b : r.a]?.name);
    return {
      priority,
      kind: 'kingdom',
      kingdom: k,
      title: k.name,
      subtitle: `${this.cultureName(k.culture)} realm · banner of ${k.colorName}`,
      color: k.color,
      banner: k.banner ? { ...k.banner } : null,
      motto: k.motto || '',
      stats: [
        ...(k.motto ? [['Motto', `“${k.motto}”`]] : []),
        ['Ruler', this.rulerLabel(k)],
        ['Capital', cap ? cap.name : '—'],
        ['Villages', k.villages.length],
        ['Population', this._kingdomPop?.(k) ?? k.population],
        ['Soldiers', k.soldiers],
        ['At war with', wars.length ? wars.join(', ') : 'nobody'],
        ['Allies', allies.length ? allies.join(', ') : 'none'],
        ['Founded', `year ${Math.floor(k.founded / YEAR)}`],
        // era, research, culture, arms (treasury) and ruler traits are shown by
        // the UI in dedicated sections; mastery only once it has been earned
        ...((k.mastery || 0) > 0 ? [['Mastery', k.mastery]] : []),
      ],
    };
  }

  stats() {
    let kingdoms = 0,
      villages = 0,
      towns = 0,
      cities = 0,
      buildings = 0,
      wars = 0,
      alliances = 0;
    for (const k of this.kingdoms) if (k.alive) kingdoms++;
    for (const v of this.villages) {
      if (!v.alive) continue;
      villages++;
      if (v.tier === 1) towns++;
      if (v.tier === 2) cities++;
    }
    let walls = 0;
    for (const b of this.buildings)
      if (b.alive) {
        buildings++;
        if (BUILDING_TYPES[b.type].wall) walls++;
      }
    for (const r of this.relations.values()) {
      if (r.war) wars++;
      if (r.ally) alliances++;
    }
    let topEra = 0;
    for (const k of this.kingdoms) if (k.alive) topEra = Math.max(topEra, k.era || 0);
    return { kingdoms, villages, towns, cities, buildings, wallSections: walls, wars, alliances, armies: this.armies.length, era: ERAS[topEra].name, cultures: this.livingCultures().length };
  }
}

Object.assign(Civilization.prototype, planner, brain, politics, tech, culture, editing, unlocks, realms, modern, breadth, renewal);
export { ERAS, TECHS, techById, TRAIT_INFO };
