import { TILE, TILE_INFO, FLORA, FLORA_INFO, SEA_LEVEL } from '../../world/constants.js';
import { BUILDING_TYPES } from './catalog.js';
import { USE, YEAR, ADULT_AGE, SPIRAL, spiralCount, ROT_DIR } from './util.js';
import { geoDist } from '../../world/geo.js';
import { civPath, civPathCut } from './pathing.js';
import { MOVE_OWN, MOVE_CROSS } from './realms.js';

// The human brain: villagers pick up their job's work loop and visibly do it
// (Life renders unit.state 'work' + unit.data.workAnim and unit.carry).
// Mixed into Civilization.prototype.

const ARRIVED = 1,
  WALKING = 2,
  FAIL = 3,
  WAIT = 4;

const CARRY_MAX = { wood: 32, stone: 18, food: 40, gold: 3 };
const FAR_PATHS = 10; // of a tick's 16 searches, most a far walker takes at coarse steps on a big map
const CHILD_AGE_RATE = 1.7; // extra years per year while a child (childhood ~6 game years)
// (round 41) the school day as units/daily.js keeps it (SCHOOL_H0 to
// SCHOOL_END): no child's chore in it; and the hour a child's light chores
// end for the day
const SCHOOL_H0 = 7.5,
  SCHOOL_END = 15.2,
  CHORE_END = 15.5;
// (round 39) the tiles one long walk's search may spend (it was 32,000, up to
// 190 ms in one tick); a walk cut short goes as far as the search got and asks
// again from there, up to LONG_LEGS times for the same goal
const LONG_NODES = 12000;
const LONG_LEGS = 12;

// trades that stop at bedtime (soldiers keep the watch, kings and messengers their own hours)
const NIGHT_SHUT = new Set(['woodcutter', 'farmer', 'builder', 'miner', 'fisher']);

export const brain = {
  think(u, dt) {
    try {
      this._think(u, dt);
    } catch (err) {
      if (!this._brainErr) {
        this._brainErr = true;
        console.error('[civ brain]', err);
      }
    }
  },

  hostileTo(u, o) {
    if (!o || !o.alive || o === u) return false;
    if (o.species === 'human') {
      if (!(u.kingdom >= 0 && o.kingdom >= 0 && this.atWar(u.kingdom, o.kingdom))) return false;
      // war is fought between soldiers; villagers are spared
      return o.job === 'soldier' || (u.job === 'soldier' && o.job === 'king' && o.hp < o.maxHp * 0.999);
    }
    return !!(o.def?.aggressive && o.def.kind !== 'humanoid');
  },

  _think(u, dt) {
    const g = this.game;
    const d = u.data.civ || (u.data.civ = { task: null });
    if (!u.data.hostile) u.data.hostile = (o) => this.hostileTo(u, o);
    const v = this.villages[u.village];
    const now = g.time.total;
    // a fight in progress is driven by the creature module's combat system
    if (u.combat) {
      const foe = g.units.byId.get(u.combat.target);
      if (foe && foe.alive) {
        if (this.rng.chance(0.25) && Math.hypot(foe.x - u.x, foe.z - u.z) < 1.4) this._fx('sparks', (foe.x + u.x) / 2, (foe.z + u.z) / 2, 0.5);
        return;
      }
    }
    // a crown lost by any road (an heir crowned, the capital conquered, a
    // rebellion, a union, the realm fallen): the title and the royal standing go
    if ((d.royal || (d.given && u.name !== d.given)) && this.kingdoms[u.kingdom]?.ruler !== u.id) this._uncrown(u);
    if (!v || !v.alive) return this._homeless(u, d, dt);
    if (!u.data.culture) u.data.culture = v.culture;
    if (u.kingdom !== v.kingdom) u.kingdom = v.kingdom;

    // hunger is managed by the village store: full meals while it holds,
    // smaller ones while it is rationed (hunger settles higher), none in famine
    if (v.starving) {
      if (u.hunger >= 0.97 && !d.royal && v.pop > 8) g.units.damage(u, dt * 0.25);
    } else {
      const meal = 0.12 + (1 - (v.ration ?? 1)) * 0.8;
      if (u.hunger > Math.max(0.3, meal + 0.1)) u.hunger = meal + this.rng.next() * 0.1;
    }
    if (!u.alive) return;

    // migrations / arrivals have priority
    if (d.task && d.task.kind === 'migrate') return this._migrate(u, d, dt);
    if (d.task && d.task.kind === 'arrive') {
      const r = this._go(u, v.hall ? v.hall.doorX : v.cx, v.hall ? v.hall.doorZ : v.cz, 1.2, true);
      if (r !== WALKING && r !== WAIT) d.task = null;
      return;
    }

    // children
    if (u.age < ADULT_AGE) {
      if (!u.flags?.frozenAge && !u.data?.frozenAge) u.age += (dt / YEAR) * CHILD_AGE_RATE;
      u.job = 'child';
      return this._child(u, v, d, dt);
    }
    if (u.job === 'child') {
      u.job = null;
      d.task = null;
    }

    // danger
    if ((d.threatT = (d.threatT || 0) - dt) <= 0) {
      d.threatT = 1.2;
      d.threat = null;
      if (u.job !== 'soldier') {
        const t = g.units.nearest(u.x, u.z, 5.5, (o) => o.species === 'human' && o.job === 'soldier' && this.atWar(u.kingdom, o.kingdom));
        if (t) d.threat = t.id;
      }
    }
    if (d.threat != null && u.job !== 'soldier') {
      const t = g.units.byId.get(d.threat);
      if (t && t.alive) return this._flee(u, v, d, t);
      d.threat = null;
    }

    // (round 21) no trade after bedtime outside an emergency: Life's needs
    // (units/needs.js) send people home first on every think, and this keeps
    // the job routine from starting a walk to the fields, woods, mine or site
    // in the small hours for anyone that check let through
    if (NIGHT_SHUT.has(u.job) && g.settings?.dayNight && g.units._bedtime?.(u) && !g.units._nightEmergency?.(u, now)) {
      if (d.task) d.task = null;
      if (u.state === 'work') u.state = 'idle';
      return this._idle(u);
    }
    switch (u.job) {
      case 'woodcutter':
        return this._jobWood(u, v, d, dt);
      case 'farmer':
        return this._jobFarm(u, v, d, dt);
      case 'builder':
        return this._jobBuild(u, v, d, dt);
      case 'miner':
        return this._jobMine(u, v, d, dt);
      case 'fisher':
        return this._jobFish(u, v, d, dt);
      case 'soldier':
        return this._jobSoldier(u, v, d, dt);
      case 'king':
        return this._jobKing(u, v, d, dt);
      case 'healer':
        return this._jobHealer(u, v, d, dt);
      case 'messenger':
        return this._jobMessenger(u, v, d, dt);
      default:
        return this._jobIdle(u, v, d, dt);
    }
  },

  // Medicine: the healer walks to the sick and the wounded and tends them.
  _jobHealer(u, v, d, dt) {
    const U = this.game.units;
    let t = d.task;
    if (!t || t.kind !== 'heal') {
      if ((d.scanT = (d.scanT || 0) - dt) > 0) return this._jobIdle(u, v, d, dt);
      d.scanT = 2;
      let best = null,
        bd = Infinity;
      for (const m of v.members) {
        if (!m.alive || m === u) continue;
        if (!(U.hasStatus?.(m, 'sick') || U.hasStatus?.(m, 'wounded') || m.hp < m.maxHp * 0.5)) continue;
        const dd = Math.hypot(m.x - u.x, m.z - u.z);
        if (dd < bd && dd < 40) (bd = dd), (best = m);
      }
      if (!best) return this._jobIdle(u, v, d, dt);
      t = d.task = { kind: 'heal', id: best.id, phase: 'go', t: 0 };
    }
    const m = U.byId.get(t.id);
    if (!m || !m.alive) {
      d.task = null;
      return;
    }
    if (t.phase === 'go') {
      const close = Math.hypot(m.x - u.x, m.z - u.z) < 1.2;
      if (!close) {
        const r = this._go(u, m.x, m.z, 0.9);
        if (r === FAIL) d.task = null;
        if (r !== ARRIVED) return;
      }
      t.phase = 'tend';
      t.t = 2.2;
    }
    this._work(u, 'harvest', m.x, m.z);
    t.t -= dt;
    if (t.t > 0) return;
    U.removeStatus?.(m, 'sick');
    m.hp = Math.min(m.maxHp, m.hp + m.maxHp * 0.35);
    this._fx('heal', m.x, m.z, 0.7);
    this._xp(u, 1.5);
    this._firstUse?.(this.kingdoms[v.kingdom], 'healers', { x: m.x, z: m.z });
    d.task = null;
    this._idle(u);
  },

  // Horsemanship: the mounted messenger rides between the realm's towns.
  _jobMessenger(u, v, d, dt) {
    const k = this.kingdoms[v.kingdom];
    let t = d.task;
    if (!t || t.kind !== 'ride') {
      const vs = (k?.villages || []).map((id) => this.villages[id]).filter((o) => o?.alive && o.landId === v.landId);
      if (vs.length < 2) return this._jobIdle(u, v, d, dt);
      t = d.task = { kind: 'ride', vid: vs[(this.rng.next() * vs.length) | 0].id };
    }
    const dest = this.villages[t.vid];
    if (!dest?.alive) {
      d.task = null;
      return;
    }
    const r = this._go(u, dest.cx + 1.5, dest.cz + 1.5, 2.2, true);
    if (r === ARRIVED || r === FAIL) {
      d.task = null;
      // news from the crown steadies the province
      if (r === ARRIVED && dest.id !== k?.capital) dest.loyaltyBoost = Math.max(dest.loyaltyBoost || 0, 2);
    }
  },

  // ------------------------------------------------------------------ motion
  _walkCost() {
    if (this.__walkCost) return this.__walkCost;
    const w = this.world;
    this.__walkCost = (i) => {
      if (w.height[i] < SEA_LEVEL) return this.use[i] === USE.ROAD ? 0.6 : Infinity; // bridges carry the road
      const t = w.type[i];
      if (!TILE_INFO[t].walkable) return Infinity;
      const f = w.flora[i];
      if (f && FLORA_INFO[f].blocksMovement) return Infinity;
      const use = this.use[i];
      // a railway at grade: crossed on a street (a level crossing), never
      // walked along (people kept to the tracks where a line ran down a
      // street or over a square); a viaduct overhead (8) is no matter
      const rail = this.railMask?.[i] & 1;
      if (use === USE.ROAD) return rail ? 2.5 : 0.5;
      if (rail) return 6;
      const H = w.height;
      const sl = i + w.w < H.length && (i + 1) % w.w ? Math.abs(H[i + 1] - H[i]) + Math.abs(H[i + w.w] - H[i]) : 0;
      if (sl > 2.6) return Infinity;
      const steep = sl > 1.3 ? 3 : 0;
      if (use === USE.BUILDING) {
        const b = this._bById.get(w.building[i]);
        if (!b) return 1;
        if (b.type === 'gate') return 0.55;
        return Infinity; // never cut through houses
      }
      if (use === USE.PLOT) return 1.4 + steep;
      if (w.fire[i] > 0.3) return 8;
      return 1 + steep;
    };
    return this.__walkCost;
  },

  // (round 21) the level crossing for civPath: stepping onto a street tile a
  // railway runs over from off the line costs the street's 0.5, not the 2.5
  // of walking along the line (_walkCost); off-street track keeps its 6
  _levelCrossing() {
    const m = this.railMask;
    if (!m || m.length !== this.world.size || globalThis.__lod8Off) return null;
    let X = this.__lx;
    if (!X || X.m !== m) {
      X = this.__lx = { m, bit: 1, c: (i, c) => (this.use[i] === USE.ROAD ? 0.5 : c) };
    }
    return X;
  },

  _pathTo(u, x, z, long = false) {
    const w = this.world;
    const sx = Math.floor(u.x),
      sy = Math.floor(u.z);
    const gx = Math.floor(x),
      gy = Math.floor(z);
    if (!w.inBounds(gx, gy)) return false;
    if (Math.abs(sx - gx) + Math.abs(sy - gy) <= 2) {
      u.path = null;
      u.target = { x, z };
      return true;
    }
    // cached paths: villagers walk the same few routes (home, field, store,
    // woods) over and over; a route found in the last few game seconds from
    // the same tile to the same tile is reused (paths are read-only; a
    // walker blocked by something new simply asks again)
    // (round 33) Routes are kept 20-40 s whatever is built meanwhile, in
    // two generations (the older one is dropped every 20 s). In a growing
    // town the realm changes every few seconds, and every change used to
    // throw all routes away after 3 s, while a walker asks again for the same
    // goal about 16 s later: the morning commute missed 83% of the time. A
    // route handed out again is checked tile by tile first, and a building, a
    // fire or water across it since sends the walker to a new search. "No
    // route" answers still go when the realm changes, at most 6 s on (a new
    // bridge or street may open one).
    const now = this.game.time.total;
    let PC = this._pathCache || (this._pathCache = new Map());
    const PN = this._pathNone || (this._pathNone = new Map());
    if (now - (this._pathCacheT ?? -1e9) > 20 || PC.size + PN.size > 6000) {
      this._pathCacheOld = PC;
      PC = this._pathCache = new Map();
      PN.clear();
      this._trunksOld = this._trunks;
      this._trunks = new Map();
      this._routesToOld = this._routesTo;
      this._routesTo = new Map();
      this._corrOld = this._corr;
      this._corr = new Map();
      this._pathCacheT = now;
      this._pathCacheV = this.version;
      this._pathCacheVT = now;
    } else if (this._pathCacheV !== this.version && now - (this._pathCacheVT ?? -1e9) > 6) {
      PN.clear();
      this._pathCacheV = this.version;
      this._pathCacheVT = now;
    }
    const key = (w.clampTy(sy) * w.w + w.clampTx(sx)) * w.size + gy * w.w + gx + (long ? 0.5 : 0);
    let hit = PC.get(key);
    if (hit === undefined && this._pathCacheOld) {
      hit = this._pathCacheOld.get(key);
      if (hit !== undefined) this._pathCacheOld.delete(key);
    }
    if (hit !== undefined) {
      if (this._routeOk(hit)) {
        PC.set(key, hit);
        u.path = hit;
        u.pathIdx = 0;
        u.target = { x, z };
        return true;
      }
      PC.delete(key);
    }
    // (round 33) a search from the same 4-tile cell toward the same 4-tile
    // cell that came back empty a moment ago: no route from here either (a
    // failed search spends its full 3,200 tiles; nearly a third of the
    // morning's search work went to walkers in one corner of a town asking
    // again for the same unreachable spot)
    const fkey = long ? 0 : -1 - (((w.clampTy(sy) >> 2) * 4096 + (w.clampTx(sx) >> 2)) * 131072 + (gy >> 2) * 512 + (gx >> 2));
    if (PN.has(key) || (fkey && PN.has(fkey))) {
      u.target = null;
      u.path = null;
      return false;
    }
    // (round 31) a walk to a tile some route found in the last few seconds
    // also ends at, from a tile on that route or next to it (the morning
    // commute to the same field, the deposit at the granary, the walk to
    // the square): the rest of that route, no new search
    const sp0 = this._routeRest(w.clampTx(sx), w.clampTy(sy), gy * w.w + gx);
    if (sp0 && this._routeOk(sp0)) {
      PC.set(key, sp0);
      u.path = sp0;
      u.pathIdx = 0;
      u.target = { x, z };
      return true;
    }
    // (round 33) a recent route that passes by both ends of this walk
    if (!long) {
      const cp = this._corridor(w.clampTx(sx), w.clampTy(sy), gx, gy);
      if (cp) {
        PC.set(key, cp);
        u.path = cp;
        u.pathIdx = 0;
        u.target = { x, z };
        return true;
      }
    }
    // a long walk toward a place others are already headed (an army's rally
    // or its column, settlers to their site, newcomers to the hall): join a
    // route found for one of them in the last few seconds instead of a fresh
    // search across the country (short searches onto and off that route)
    if (long && this._pathBudget > 0) {
      const sp = this._joinTrunk(w.clampTx(sx), w.clampTy(sy), gx, gy);
      if (sp) {
        this._pathBudget--;
        u.path = sp;
        u.pathIdx = 0;
        // (round 39) along a leg cut short for someone else: as far as it goes
        if (sp.cut) {
          const e = sp[sp.length - 1];
          u.target = { x: (e % w.w) + 0.5, z: ((e / w.w) | 0) + 0.5 };
          if (u.data.civ) u.data.civ.leg = (u.data.civ.leg || 0) + 1;
          return true;
        }
        if (u.data.civ) u.data.civ.leg = 0;
        PC.set(key, sp);
        u.target = { x, z };
        return true;
      }
    }
    // a goal across the water from every tile the walker could reach: the
    // search would only come back empty (after up to 32,000 tiles)
    if (this._cutOff(w.clampTx(sx), w.clampTy(sy), gx, gy)) {
      PN.set(key, 1);
      u.target = null;
      u.path = null;
      return false;
    }
    if (long ? this._longBudget <= 0 : this._pathBudget <= 0) return WAIT;
    // (big maps at coarse steps: a walker far from the camera leaves the
    // last searches of the tick to those near it, and asks again shortly)
    if (!long && u._far && this._coarseBig && this._pathBudget <= 16 - FAR_PATHS) {
      if (u.thinkT > 0.6) u.thinkT = 0.3 + this.rng.next() * 0.5;
      return WAIT;
    }
    // (round 31) a goal no walker can step next to (a fisher's spot out in
    // the water, a builder's inside a site): the search used to run to its
    // last node and then give the route to the nearest tile it had seen; it
    // now stops at the first tile as near the goal as any open tile there is
    // (the same nearness, for a fraction of the work). Nothing open within
    // six tiles: no route, as before, without the search.
    const ring = this._goalRing(gx, gy);
    if (ring === null) {
      PN.set(key, 1);
      u.target = null;
      u.path = null;
      return false;
    }
    if (long) this._longBudget--;
    else this._pathBudget--;
    const p = civPath(w, w.clampTx(sx), w.clampTy(sy), gx, gy, this._walkCost(), long ? LONG_NODES : 3200, 0.5, ring || null, this._levelCrossing(), null, long);
    const cut = long && civPathCut;
    if (long && u.data.civ) u.data.civ.leg = cut ? (u.data.civ.leg || 0) + 1 : 0;
    if (p) {
      if (!cut) PC.set(key, p);
    } else {
      PN.set(key, 1);
      if (fkey) PN.set(fkey, 1);
    }
    if (long && p && p.length > 24 && p[p.length - 1] === gy * w.w + gx) this._addTrunk(w.clampTx(sx), w.clampTy(sy), gx, gy, p);
    // (round 39) a leg cut short is shared too: the next walkers to that goal
    // (an army's column) join it and go as far as it goes
    else if (cut && p.length > 24) {
      p.cut = 1;
      this._addTrunk(w.clampTx(sx), w.clampTy(sy), gx, gy, p);
    }
    if (p && p.length > 3 && p[p.length - 1] === gy * w.w + gx) {
      this._addRoute(gy * w.w + gx, p);
      if (!long) this._addCorr(p);
    }
    if (!p) {
      u.target = null;
      u.path = null;
      return false;
    }
    u.path = p;
    u.pathIdx = 0;
    // (a leg cut short ends where its search got: the walker stops there and
    // asks again, rather than heading straight for the goal off the path)
    const end = p[p.length - 1];
    u.target = cut ? { x: (end % w.w) + 0.5, z: ((end / w.w) | 0) + 0.5 } : { x, z };
    return true;
  },

  // Pieces of the map a walker could ever cross between, at their most
  // generous: land and road over water, 4-connected (a walk never cuts a
  // blocked corner), with buildings, rock, steep ground and thickets left
  // open. Built again after new land or a new bridge appears (_wcDirty, set
  // by Civilization._onHeight and the bridge builder) and every 120 s.
  _walkComp() {
    const w = this.world;
    const now = this.game.time.total;
    let L = this._wcl;
    if (L && L.length === w.size && !this._wcDirty && now >= this._wcT && now - this._wcT < 120) return L;
    if (!L || L.length !== w.size) L = this._wcl = new Int32Array(w.size);
    this._wcDirty = false;
    this._wcT = now;
    const W = w.w,
      H = w.h,
      size = w.size;
    const hh = w.height,
      use = this.use,
      ROAD = USE.ROAD;
    L.fill(-1);
    const st = this._wcStack && this._wcStack.length === size ? this._wcStack : (this._wcStack = new Int32Array(size));
    let next = 0;
    for (let s = 0; s < size; s++) {
      if (L[s] !== -1 || (hh[s] < SEA_LEVEL && use[s] !== ROAD)) continue;
      let sp = 0;
      st[sp++] = s;
      L[s] = next;
      while (sp) {
        const i = st[--sp];
        const x = i % W;
        if (x > 0 && L[i - 1] === -1 && (hh[i - 1] >= SEA_LEVEL || use[i - 1] === ROAD)) (L[i - 1] = next), (st[sp++] = i - 1);
        if (x < W - 1 && L[i + 1] === -1 && (hh[i + 1] >= SEA_LEVEL || use[i + 1] === ROAD)) (L[i + 1] = next), (st[sp++] = i + 1);
        if (i >= W && L[i - W] === -1 && (hh[i - W] >= SEA_LEVEL || use[i - W] === ROAD)) (L[i - W] = next), (st[sp++] = i - W);
        if (i < size - W && L[i + W] === -1 && (hh[i + W] >= SEA_LEVEL || use[i + W] === ROAD)) (L[i + W] = next), (st[sp++] = i + W);
      }
      next++;
    }
    void H;
    return L;
  },

  // True when a civPath search from (sx,sy) to (gx,gy) can only fail: no tile
  // the walker could reach lies within six tiles of the goal (the most a
  // search may stop short and still give a path). Never true for a walk that
  // could succeed.
  _cutOff(sx, sy, gx, gy) {
    const dx = Math.abs(sx - gx),
      dy = Math.abs(sy - gy);
    if (Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy) <= 6.5) return false;
    const w = this.world;
    const W = w.w,
      H = w.h;
    const L = this._walkComp();
    // the walker's own pieces: its tile and the eight round it (a walker on
    // a jetty or in the shallows steps off onto any of them)
    let a = -1,
      b = -1,
      c = -1,
      n = 0;
    for (let oy = -1; oy <= 1; oy++)
      for (let ox = -1; ox <= 1; ox++) {
        const x = sx + ox,
          y = sy + oy;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const l = L[y * W + x];
        if (l < 0 || l === a || l === b || l === c) continue;
        if (n === 0) a = l;
        else if (n === 1) b = l;
        else if (n === 2) c = l;
        else return false; // (more pieces than kept: no verdict)
        n++;
      }
    if (!n) return false;
    const x0 = Math.max(0, gx - 6),
      x1 = Math.min(W - 1, gx + 6),
      y0 = Math.max(0, gy - 6),
      y1 = Math.min(H - 1, gy + 6);
    for (let y = y0; y <= y1; y++)
      for (let x = x0, i = y * W + x0; x <= x1; x++, i++) {
        const l = L[i];
        if (l >= 0 && (l === a || l === b || l === c)) return false;
      }
    return true;
  },

  // For a search toward (gx,gy): false when a walker may step onto the goal
  // (it or one of the eight round it is open: the search as ever); null when
  // no open tile lies within six tiles of it (the search could only fail);
  // else a goal test that takes any tile as near the goal as the nearest open
  // one (octile distance, as the search measures it)
  _goalRing(gx, gy) {
    const w = this.world;
    const W = w.w,
      H = w.h;
    const cost = this._walkCost();
    for (let oy = -1; oy <= 1; oy++)
      for (let ox = -1; ox <= 1; ox++) {
        const x = gx + ox,
          y = gy + oy;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        if (cost(y * W + x) !== Infinity) return false;
      }
    const oct = (x, y) => {
      const dx = Math.abs(x - gx),
        dy = Math.abs(y - gy);
      return dx + dy + (Math.SQRT2 - 2) * Math.min(dx, dy);
    };
    let dm = Infinity;
    for (let y = Math.max(0, gy - 6); y <= Math.min(H - 1, gy + 6); y++)
      for (let x = Math.max(0, gx - 6); x <= Math.min(W - 1, gx + 6); x++) {
        const d = oct(x, y);
        if (d < dm && d <= 6 && cost(y * W + x) !== Infinity) dm = d;
      }
    if (dm === Infinity) return null;
    const lim = dm + 1e-6;
    return (i) => oct(i % W, (i / W) | 0) <= lim;
  },

  // (round 33) A cached route still walkable: every tile but the goal (a
  // goal may be the spot in the water or the site a walker works beside)
  _routeOk(p) {
    const cost = this._walkCost();
    for (let i = 0, n = p.length - 1; i < n; i++) if (cost(p[i]) === Infinity) return false;
    return true;
  },

  // (round 33) Routes found in the last few seconds, by every 4-tile cell
  // they pass through (the last eight through each; cleared with the path
  // cache).
  _addCorr(p) {
    const C = this._corr || (this._corr = new Map());
    const W = this.world.w;
    let last = -1;
    for (let k = 0; k < p.length; k++) {
      const c = (((p[k] / W) | 0) >> 2) * 4096 + ((p[k] % W) >> 2);
      if (c === last) continue;
      last = c;
      let a = C.get(c);
      if (!a) C.set(c, (a = []));
      if (a[a.length - 1] === p) continue;
      if (a.length >= 8) a.shift();
      a.push(p);
    }
  },

  // (round 33) A walk from (sx,sy) to (gx,gy) along a recent route that passes
  // within two tiles of both ends, in either direction: a short search (or a
  // single step) onto the route, the route between, and a short search off
  // it to the goal. A part of a shortest route is itself a shortest route,
  // and a town's walks mostly run along the same few streets, so most of the
  // morning commute needs no full search. Every tile is checked as walkable
  // and the joins never cut a blocked corner. Null when no route serves.
  _corridor(sx, sy, gx, gy) {
    const C = this._corr,
      C0 = this._corrOld;
    if (!C?.size && !C0?.size) return null;
    const W = this.world.w;
    const cost = this._walkCost();
    const G = gy * W + gx;
    if (cost(G) === Infinity) return null; // (a goal off the walkable ground keeps the full search and its ring)
    // the routes through the cells within two tiles of the goal, both generations
    const lists = this._corrL || (this._corrL = []);
    lists.length = 0;
    const cx0 = (gx - 2) >> 2,
      cx1 = (gx + 2) >> 2,
      cy0 = (gy - 2) >> 2,
      cy1 = (gy + 2) >> 2;
    for (let cy = cy0; cy <= cy1; cy++)
      for (let cx = cx0; cx <= cx1; cx++) {
        const a = C?.get(cy * 4096 + cx),
          b = C0?.get(cy * 4096 + cx);
        if (a) lists.push(a);
        if (b) lists.push(b);
      }
    if (!lists.length) return null;
    const stamp = (this._corrStamp = (this._corrStamp || 0) + 1);
    let best = null,
      bi = -1,
      bj = -1,
      bs = 99;
    for (let li = 0; li < lists.length && bs > 0; li++) {
      const list = lists[li];
      for (let r = list.length - 1; r >= 0; r--) {
        const p = list[r];
        if (p._cs === stamp) continue; // (a route through several of the cells)
        p._cs = stamp;
        let i = -1,
          di = 3,
          j = -1,
          dj = 3;
        for (let k = 0; k < p.length; k++) {
          const t = p[k];
          const x = t % W,
            y = (t / W) | 0;
          const dg = Math.max(Math.abs(x - gx), Math.abs(y - gy));
          if (dg < dj) (dj = dg), (j = k);
          const ds = Math.max(Math.abs(x - sx), Math.abs(y - sy));
          if (ds < di) (di = ds), (i = k);
        }
        if (i < 0 || j < 0 || Math.abs(i - j) < 2) continue;
        if (di + dj < bs) {
          bs = di + dj;
          best = p;
          bi = i;
          bj = j;
          if (bs === 0) break;
        }
      }
    }
    if (!best) return null;
    const out = [];
    if (!this._joinStep(out, sx, sy, best[bi], cost)) return null;
    const dir = bj > bi ? 1 : -1;
    for (let k = bi + dir; k !== bj + dir; k += dir) {
      const t = best[k];
      if (cost(t) === Infinity) return null;
      out.push(t);
    }
    const J = best[bj];
    if (!this._joinStep(out, J % W, (J / W) | 0, G, cost)) return null;
    return out.length ? out : null;
  },

  // the tiles from (ax,ay) to tile B (excluding the first) onto `out`: a
  // single step when they touch (never across a blocked corner), else a
  // search of a few dozen tiles; false when there is no such way
  _joinStep(out, ax, ay, B, cost) {
    const W = this.world.w;
    const bx = B % W,
      by = (B / W) | 0;
    if (ax === bx && ay === by) return true;
    const dx = bx - ax,
      dy = by - ay;
    if (dx >= -1 && dx <= 1 && dy >= -1 && dy <= 1) {
      if (cost(B) === Infinity) return false;
      if (dx && dy && (cost(ay * W + bx) === Infinity || cost(by * W + ax) === Infinity)) return false;
      out.push(B);
      return true;
    }
    const h = civPath(this.world, ax, ay, bx, by, cost, 48, 0.5, null, this._levelCrossing());
    if (!h || h[h.length - 1] !== B) return false;
    for (let k = 0; k < h.length; k++) out.push(h[k]);
    return true;
  },

  // Routes found in the last few seconds that reach their goal, by goal tile
  // (cleared with the path cache; the last four to each goal).
  _addRoute(G, p) {
    const R = this._routesTo || (this._routesTo = new Map());
    let a = R.get(G);
    if (!a) R.set(G, (a = []));
    if (a.length >= 4) a.shift();
    a.push(p);
  },

  // The rest of a recent route to goal tile G for a walker on tile (sx,sy):
  // from that tile on the route, or else from the route's tile nearest the
  // goal among the eight round it (a step onto the route that never cuts a
  // blocked corner). Null when no route passes. A part of a shortest route
  // is itself a shortest route, so the walker goes the way a search would.
  _routeRest(sx, sy, G) {
    const a1 = this._routesTo?.get(G),
      a0 = this._routesToOld?.get(G);
    const a = a1 && a0 ? a0.concat(a1) : a1 || a0;
    if (!a) return null;
    const W = this.world.w;
    const S = sy * W + sx;
    for (let r = a.length - 1; r >= 0; r--) {
      const p = a[r];
      const k = p.indexOf(S);
      if (k >= 0) return k < p.length - 1 ? p.slice(k + 1) : null;
    }
    let best = null,
      bk = -1,
      br = Infinity;
    for (let r = a.length - 1; r >= 0; r--) {
      const p = a[r];
      for (let k = p.length - 2; k >= 0; k--) {
        const i = p[k];
        const dx = (i % W) - sx,
          dy = ((i / W) | 0) - sy;
        if (dx < -1 || dx > 1 || dy < -1 || dy > 1) continue;
        if (p.length - k < br) {
          br = p.length - k;
          best = p;
          bk = k;
        }
        break;
      }
    }
    if (!best) return null;
    const J = best[bk];
    const jx = J % W,
      jy = (J / W) | 0;
    if (jx !== sx && jy !== sy) {
      const cost = this._walkCost();
      if (cost(sy * W + jx) === Infinity || cost(jy * W + sx) === Infinity) return null;
    }
    return best.slice(bk);
  },

  // Long routes found in the last few seconds, by the 8-tile block of their
  // goal (cleared with the path cache).
  _addTrunk(sx, sy, gx, gy, p) {
    const T = this._trunks || (this._trunks = new Map());
    const k = (gy >> 3) * 4096 + (gx >> 3);
    let a = T.get(k);
    if (!a) T.set(k, (a = []));
    if (a.length >= 6) a.shift();
    a.push(p);
  },

  // A route for a long walk from (sx,sy) to (gx,gy) along one found for
  // someone else: the walker steps onto it at its tile nearest them (within
  // six tiles), follows it, and steps off to their own goal (within six tiles
  // of its end). Null when no such route is at hand.
  _joinTrunk(sx, sy, gx, gy) {
    const T1 = this._trunks,
      T0 = this._trunksOld;
    if (!T1?.size && !T0?.size) return null;
    const T = { get: (k) => { const a = T1?.get(k), b = T0?.get(k); return a && b ? b.concat(a) : a || b; } };
    const w = this.world;
    const W = w.w;
    const bx = gx >> 3,
      by = gy >> 3;
    let best = null,
      bk = -1,
      bd = 7;
    for (let oy = -1; oy <= 1; oy++)
      for (let ox = -1; ox <= 1; ox++) {
        const a = T.get((by + oy) * 4096 + bx + ox);
        if (!a) continue;
        for (const p of a) {
          const G = p[p.length - 1];
          // (a leg cut short ends wherever its search got: round 39)
          if (!p.cut && Math.max(Math.abs((G % W) - gx), Math.abs(((G / W) | 0) - gy)) > 6) continue;
          // (the later tile on a tie: never back along the route)
          // (a leg cut short is no help to one already at its end)
          const n = p.cut ? p.length - 4 : p.length;
          for (let i = 0; i < n; i++) {
            const d = Math.max(Math.abs((p[i] % W) - sx), Math.abs(((p[i] / W) | 0) - sy));
            if (d < bd || (d === bd && p === best)) {
              bd = d;
              bk = i;
              best = p;
            }
          }
        }
      }
    if (!best) return null;
    const cost = this._walkCost();
    const J = best[bk];
    const out = [];
    if (sy * W + sx !== J) {
      const h = civPath(w, sx, sy, J % W, (J / W) | 0, cost, 400, 0.5);
      if (!h || h[h.length - 1] !== J) return null;
      for (let i = 0; i < h.length; i++) out.push(h[i]);
    }
    for (let i = bk + 1; i < best.length; i++) out.push(best[i]);
    const G = best[best.length - 1],
      goal = gy * W + gx;
    if (best.cut && G !== goal) {
      if (!out.length) return null;
      out.cut = 1;
      return out;
    }
    if (G !== goal) {
      const t = civPath(w, G % W, (G / W) | 0, gx, gy, cost, 400, 0.5);
      if (!t || t[t.length - 1] !== goal) return null;
      for (let i = 0; i < t.length; i++) out.push(t[i]);
    }
    return out.length ? out : null;
  },

  // Walk toward (x,z). Returns ARRIVED / WALKING / FAIL / WAIT.
  _go(u, x, z, near = 0.4, long = false) {
    const d = u.data.civ;
    const dx = x - u.x,
      dz = z - u.z;
    if (dx * dx + dz * dz <= near * near) {
      if (d.gx === x && d.gz === z) {
        u.target = null;
        u.path = null;
      }
      d.gx = null;
      return ARRIVED;
    }
    if (u.target && d.gx === x && d.gz === z) {
      if (u.state !== 'run') u.state = 'walk';
      if (this.game.time.total - d.gt > (long ? 400 : 60)) {
        d.gx = null;
        return FAIL;
      }
      return WALKING;
    }
    if (d.gx === x && d.gz === z) {
      // (round 39) the end of a leg of a long walk whose search was cut
      // short: on to the next leg (a few of them make one long walk)
      if (!(long && d.leg > 0 && d.leg <= LONG_LEGS) && ++d.repath > 5) {
        d.gx = null;
        return FAIL;
      }
    } else {
      d.repath = 0;
      d.leg = 0;
      d.gt = this.game.time.total;
    }
    const r = this._pathTo(u, x, z, long);
    if (r === WAIT) {
      u.state = 'idle';
      return WAIT;
    }
    if (!r) {
      d.gx = null;
      return FAIL;
    }
    d.gx = x;
    d.gz = z;
    if (u.state !== 'run') u.state = 'walk';
    return WALKING;
  },

  _work(u, anim, faceX, faceZ) {
    u.target = null;
    u.path = null;
    u.moving = false;
    u.state = 'work';
    u.data.workAnim = anim;
    if (faceX != null) {
      const dx = faceX - u.x,
        dz = faceZ - u.z;
      if (dx * dx + dz * dz > 1e-4) u.heading = Math.atan2(dx, dz);
    }
  },

  _idle(u) {
    if (!u.target) u.state = 'idle';
    u.data.workAnim = null;
  },

  _wanderNear(u, x, z, r, chance = 0.35) {
    if (u.target || !this.rng.chance(chance)) {
      if (!u.target) u.state = 'idle';
      return;
    }
    const w = this.world;
    for (let k = 0; k < 6; k++) {
      let tx = x + this.rng.float(-r, r),
        tz = z + this.rng.float(-r, r);
      const ix = Math.floor(tx),
        iz = Math.floor(tz);
      if (!w.isWalkable(ix, iz)) continue;
      const use = this.use[iz * w.w + ix];
      if (use === USE.BUILDING) continue;
      // (round 37) never to stand in a street's roadway: its sidewalk instead
      if (use === USE.ROAD) {
        const kb = this.game.units?._kerbSpot?.(tx, tz, u.id);
        if (kb) (tx = kb.x), (tz = kb.z);
      }
      const res = this._pathTo(u, tx, tz);
      if (res === true) {
        u.state = 'walk';
        u.data.workAnim = null;
      }
      return;
    }
  },

  _speed(v) {
    let s = 1;
    const k = this.kingdoms[v.kingdom];
    if (k && this.game.time.total < k.goldenUntil) s *= 1.45;
    if (v.hasForge) s *= 1.2;
    else if (v.hasWorkshop) s *= 1.1;
    if (v.starving) s *= 0.6;
    return s;
  },

  // How fast this worker works: village (golden age, forge, famine), the
  // worker's traits and statuses (Green-thumbed, Inventive, Inspired,
  // Exhausted, Sick...), the tool in hand and the kingdom's metallurgy.
  _workMul(u, v) {
    const U = this.game.units;
    let m = this._speed(v) * (U.traitMod?.(u, 'work') ?? 1) * this.techMod(v.kingdom, 'work');
    const tool = u.equipment?.tool || u.data.civ?.gear?.tool;
    if (tool) m *= 1 + Math.min(0.4, (tool.power || 3) * 0.035);
    return Math.max(0.25, m);
  },
  _xp(u, n) {
    this.game.units.addXP?.(u, n);
  },

  _reserve(i, u, secs = 30) {
    this.reservedBy[i] = u.id;
    this.reservedT[i] = this.game.time.total + secs;
  },
  _reservedByOther(i, u) {
    return this.reservedBy[i] !== 0 && this.reservedBy[i] !== u.id && this.reservedT[i] > this.game.time.total;
  },
  _release(i, u) {
    if (i != null && i >= 0 && this.reservedBy[i] === u.id) this.reservedBy[i] = 0;
  },

  // ------------------------------------------------------------------ storage
  _storageFor(v, type, u) {
    let best = null,
      bd = Infinity;
    for (const b of v.buildings) {
      if (!b.alive || b.constructing) continue;
      const def = BUILDING_TYPES[b.type];
      if (!def.storage) continue;
      if (type === 'food' && b.type === 'workshop') continue;
      if (type !== 'food' && b.type === 'granary') continue;
      const dd = (b.doorX - u.x) ** 2 + (b.doorZ - u.z) ** 2;
      if (dd < bd) {
        bd = dd;
        best = b;
      }
    }
    return best || v.hall;
  },

  _deposit(u, v, d) {
    const c = u.carry;
    if (!c) return false;
    const st = this._storageFor(v, c.type, u);
    const x = st ? st.doorX : v.cx,
      z = st ? st.doorZ : v.cz;
    const r = this._go(u, x, z, 0.55);
    if (r === ARRIVED || r === FAIL) {
      if (r === ARRIVED || Math.hypot(u.x - v.cx, u.z - v.cz) < v.radius) {
        if (c.type === 'food') v.food = Math.min(v.foodCap, v.food + c.amount);
        else if (c.type === 'wood') v.wood += c.amount;
        else if (c.type === 'stone') v.stone += c.amount;
        else if (c.type === 'gold') v.gold += c.amount;
        else if (c.type === 'ore') v.ore = Math.min(80, (v.ore || 0) + c.amount);
        v.produced[c.type] = (v.produced[c.type] || 0) + c.amount;
      }
      u.carry = null;
      this._idle(u);
    }
    return true;
  },

  // ------------------------------------------------------------------ jobs
  _jobWood(u, v, d, dt) {
    const w = this.world;
    if (u.carry && u.carry.type !== 'wood') return this._deposit(u, v, d);
    if (u.carry && u.carry.amount >= CARRY_MAX.wood) return this._deposit(u, v, d);
    let t = d.task;
    if ((!t || t.kind !== 'chop') && v.wood > (v.woodCap || 200) * 0.6 && (v.trees ?? 99) < 60) return this._forester(u, v, d, dt);
    if (!t || t.kind !== 'chop') {
      const i = this._findTree(u, v);
      if (i < 0) {
        if (u.carry) return this._deposit(u, v, d);
        return this._forester(u, v, d, dt);
      }
      const tx = i % w.w,
        ty = (i / w.w) | 0;
      const cx = tx + 0.5,
        cz = ty + 0.5;
      const dx = u.x - cx,
        dz = u.z - cz;
      const l = Math.hypot(dx, dz) || 1;
      t = d.task = { kind: 'chop', i, x: cx + (dx / l) * 0.5, z: cz + (dz / l) * 0.5, cx, cz, phase: 'go', t: 0 };
      this._reserve(i, u, 60);
    }
    if (t.phase === 'go') {
      const r = this._go(u, t.x, t.z, 0.35);
      if (r === FAIL) {
        this._release(t.i, u);
        this.reservedBy[t.i] = -1; // remember as unreachable for a while
        this.reservedT[t.i] = this.game.time.total + 40;
        d.task = null;
        return;
      }
      if (r !== ARRIVED) return;
      t.phase = 'work';
      t.t = 9 / this._workMul(u, v);
    }
    const f = w.flora[t.i];
    if (!FLORA_INFO[f]?.isTree) {
      this._release(t.i, u);
      d.task = null;
      return;
    }
    this._work(u, 'chop', t.cx, t.cz);
    t.t -= dt;
    if (t.t > 0) {
      if (this.rng.chance(0.15)) this._fx('leaves', t.cx, t.cz, 0.5);
      if (this.rng.chance(0.5)) this._sfx('chop', t.cx, t.cz, 0.45);
      return;
    }
    const tx = t.i % w.w,
      ty = (t.i / w.w) | 0;
    const wood = Math.max(4, FLORA_INFO[f].wood || 2) * 2;
    w.setFlora(tx, ty, FLORA.STUMP, 1);
    this._fx('debris', t.cx, t.cz, 0.4);
    if (this.rng.chance(0.95)) this.regrow.push({ i: t.i, at: this.game.time.total + YEAR * (1.5 + this.rng.next() * 2), flora: f });
    else this.regrow.push({ i: t.i, at: this.game.time.total + YEAR * 3, flora: FLORA.NONE });
    this._release(t.i, u);
    u.carry = { type: 'wood', amount: Math.min(CARRY_MAX.wood, (u.carry?.amount || 0) + Math.round(wood * (this.game.units.traitMod?.(u, 'work') ?? 1))) };
    this._xp(u, 1.5);
    d.task = null;
  },

  // No mature trees in reach: plant a woodlot on the outskirts.
  _forester(u, v, d, dt) {
    const w = this.world;
    let t = d.task;
    if (!t || t.kind !== 'plant-tree') {
      const species = { vale: [FLORA.OAK, FLORA.BIRCH], dune: [FLORA.PALM, FLORA.ACACIA], frost: [FLORA.PINE, FLORA.PINE], mire: [FLORA.JUNGLE_TREE, FLORA.SWAMP_TREE] }[String(v.culture).split('~')[0]] || [FLORA.OAK];
      let spot = -1;
      // woodlots cluster on one side of the village so they read as groves
      if (v.groveAngle == null) v.groveAngle = this.rng.float(0, Math.PI * 2);
      for (let k = 0; k < 24; k++) {
        const a = v.groveAngle + this.rng.float(-1.1, 1.1) + (k > 12 ? this.rng.float(-2, 2) : 0);
        const r = v.buildRadius + 1 + this.rng.next() * 8;
        const x = Math.floor(v.cx + Math.cos(a) * r),
          y = Math.floor(v.cz + Math.sin(a) * r);
        if (!w.inBounds(x, y)) continue;
        const i = y * w.w + x;
        const f = w.flora[i];
        const clutter = f === FLORA.ROCK_SMALL || f === FLORA.FLOWERS || f === FLORA.BUSH || f === FLORA.STUMP || f === FLORA.REEDS;
        if (!this._tileFree(i) || (f && !clutter) || w.type[i] === TILE.FARMLAND || w.type[i] === TILE.ROAD || w.type[i] === TILE.ROCK) continue;
        if (w.owner[i] >= 0 && w.owner[i] !== v.kingdom) continue;
        spot = i;
        break;
      }
      if (spot < 0) return this._jobIdle(u, v, d, dt);
      t = d.task = { kind: 'plant-tree', i: spot, x: (spot % w.w) + 0.5, z: ((spot / w.w) | 0) + 0.5 + 0.4, phase: 'go', t: 0, flora: species[(this.rng.next() * species.length) | 0] };
    }
    if (t.phase === 'go') {
      const r = this._go(u, t.x, t.z, 0.4);
      if (r === FAIL) {
        d.task = null;
        return;
      }
      if (r !== ARRIVED) return;
      t.phase = 'work';
      t.t = 2.2;
    }
    this._work(u, 'dig', t.x, t.z - 0.4);
    t.t -= dt;
    if (t.t > 0) return;
    const x = t.i % w.w,
      y = (t.i / w.w) | 0;
    const f0 = w.flora[t.i];
    if ((!f0 || !FLORA_INFO[f0].isTree) && this.use[t.i] === USE.FREE) w.setFlora(x, y, t.flora, 0.18);
    d.task = null;
  },

  _findTree(u, v) {
    const w = this.world;
    const W = w.w;
    // search outward from the woodcutter while working inside the village lands
    const nearHome = Math.hypot(u.x - v.cx, u.z - v.cz) < v.radius + 10;
    const cx = Math.floor(nearHome ? u.x : v.cx),
      cy = Math.floor(nearHome ? u.z : v.cz);
    const n = spiralCount(30);
    const coreR = 3.5;
    let best = -1,
      bd = Infinity;
    let found = 0;
    for (let k = 0; k < n; k++) {
      const [dx, dy, dd] = SPIRAL[k];
      if (dd < coreR) continue;
      const x = cx + dx,
        y = cy + dy;
      if (x < 0 || y < 0 || x >= W || y >= w.h) continue;
      const i = y * W + x;
      const f = w.flora[i];
      if (!f || !FLORA_INFO[f].isTree || w.floraGrowth[i] < 0.6) continue;
      // keep shade trees in town and never strip the last of a grove
      if (dd < 5 && this.use[i] !== USE.PLOT) continue;
      if ((v.trees ?? 99) < 30 && this.use[i] !== USE.PLOT && w.floraGrowth[i] < 0.95) continue;
      if (this._reservedByOther(i, u)) continue;
      if (this.use[i] === USE.PLOT && u.job !== 'farmer') continue;
      if (w.owner[i] >= 0 && w.owner[i] !== v.kingdom) continue;
      const du = (x + 0.5 - u.x) ** 2 + (y + 0.5 - u.z) ** 2;
      const score = du + dd * dd * 0.3;
      if (score < bd) {
        bd = score;
        best = i;
      }
      if (++found > 14) break;
    }
    return best;
  },

  _jobFarm(u, v, d, dt) {
    const w = this.world;
    if (u.carry && u.carry.type !== 'food') return this._deposit(u, v, d);
    let t = d.task;
    if (!t || t.kind !== 'farm') {
      if (u.carry && u.carry.amount >= CARRY_MAX.food) return this._deposit(u, v, d);
      const pick = this._pickFieldTile(u, v);
      if (!pick) {
        if (u.carry) return this._deposit(u, v, d);
        // nothing to do: forage berries or tend the crop
        return this._forage(u, v, d, dt);
      }
      const tx = pick.i % w.w,
        ty = (pick.i / w.w) | 0;
      t = d.task = { kind: 'farm', act: pick.act, i: pick.i, x: tx + 0.5 + this.rng.float(-0.2, 0.2), z: ty + 0.5 + this.rng.float(-0.2, 0.2), phase: 'go', t: 0 };
      this._reserve(pick.i, u, 40);
    }
    if (t.phase === 'go') {
      const r = this._go(u, t.x, t.z, 0.3);
      if (r === FAIL) {
        this._release(t.i, u);
        d.task = null;
        return;
      }
      if (r !== ARRIVED) return;
      t.phase = 'work';
      const sp = this._workMul(u, v);
      t.t = (t.act === 'harvest' ? 6 : t.act === 'till' ? 6 : t.act === 'chop' ? 8 : t.act === 'tend' ? 8 : 5) / sp;
    }
    const anim = t.act === 'harvest' || t.act === 'tend' ? 'harvest' : t.act === 'chop' ? 'chop' : 'dig';
    this._work(u, anim, t.x + Math.sin(u.id) * 0.3, t.z + Math.cos(u.id) * 0.3);
    t.t -= dt;
    if (t.t > 0) {
      if (t.act === 'till' && this.rng.chance(0.2)) this._fx('dust', t.x, t.z, 0.35);
      return;
    }
    const i = t.i,
      tx = i % w.w,
      ty = (i / w.w) | 0;
    const f = w.flora[i];
    switch (t.act) {
      case 'harvest':
        if (f === FLORA.WHEAT && w.floraGrowth[i] >= 0.98) {
          // reap and resow in one pass, except at the year's end: the last
          // harvest of autumn leaves the field to lie fallow through winter
          const se = this.game.time.season ?? 1.5;
          if (se >= 2.7) w.setFlora(tx, ty, FLORA.NONE);
          else w.setFlora(tx, ty, FLORA.WHEAT, 0.05);
          let y = 5 * (1 + ((this._easedMods?.().fertility ?? this.game.age?.mods?.fertility ?? 1) - 1) * 0.5) * this.techMod(v.kingdom, 'harvest');
          if (v.hasWindmill) y += 2;
          if (this.game.time.total < (this.kingdoms[v.kingdom]?.goldenUntil || 0)) y += 1;
          y *= this.game.units.traitMod?.(u, 'work') ?? 1;
          u.carry = { type: 'food', amount: (u.carry?.amount || 0) + Math.round(y) };
          this._xp(u, 1.2);
        }
        break;
      case 'chop':
        if (FLORA_INFO[f]?.isTree) {
          w.setFlora(tx, ty, FLORA.NONE);
          v.wood += Math.max(1, FLORA_INFO[f].wood >> 1);
        }
        break;
      case 'till':
        if (this.use[i] === USE.PLOT) {
          if (f) w.setFlora(tx, ty, FLORA.NONE);
          w.setType(tx, ty, TILE.FARMLAND);
          this.fieldVersion++;
        }
        break;
      case 'plant':
        if (this.use[i] === USE.PLOT && w.type[i] === TILE.FARMLAND && (f === FLORA.NONE || !FLORA_INFO[f].isTree)) w.setFlora(tx, ty, FLORA.WHEAT, 0.04);
        break;
      case 'tend':
        if (f === FLORA.WHEAT) {
          w.floraGrowth[i] = Math.min(1, w.floraGrowth[i] + 0.08);
          w.markDirty('flora', tx, ty);
        }
        break;
    }
    this._release(i, u);
    d.task = null;
    this._idle(u);
  },

  _pickFieldTile(u, v) {
    const w = this.world;
    let best = null,
      bs = Infinity;
    for (const p of v.plots) {
      for (const i of p.tiles) {
        if (this._reservedByOther(i, u)) continue;
        const f = w.flora[i];
        let act = null,
          pri = 0;
        if (w.type[i] !== TILE.FARMLAND) {
          if (FLORA_INFO[f]?.isTree) {
            act = 'chop';
            pri = 2;
          } else {
            act = 'till';
            pri = 3;
          }
        } else if (f === FLORA.WHEAT) {
          if (w.floraGrowth[i] >= 0.98) {
            act = 'harvest';
            pri = 0;
          } else continue;
        } else if (f === FLORA.NONE || !FLORA_INFO[f].isTree) {
          const se = this.game.time.season ?? 1.5;
          if (se >= 2.85 && se < 3.92) continue; // no sowing from late autumn until the thaw
          act = 'plant';
          pri = 1;
        } else {
          act = 'chop';
          pri = 2;
        }
        const x = i % w.w,
          y = (i / w.w) | 0;
        const dd = Math.hypot(x + 0.5 - u.x, y + 0.5 - u.z);
        const s = pri * 30 + dd;
        if (s < bs) {
          bs = s;
          best = { i, act };
        }
      }
    }
    return best;
  },

  _forage(u, v, d, dt) {
    const w = this.world;
    // tend a growing crop (farmers stay inside their fences)
    if (v.plots.length) {
      const p = v.plots[(this.rng.next() * v.plots.length) | 0];
      const i = p.tiles[(this.rng.next() * p.tiles.length) | 0];
      if (i != null && w.flora[i] === FLORA.WHEAT && w.floraGrowth[i] < 0.98 && !this._reservedByOther(i, u)) {
        const tx = i % w.w,
          ty = (i / w.w) | 0;
        d.task = { kind: 'farm', act: 'tend', i, x: tx + 0.5, z: ty + 0.5, phase: 'go', t: 0 };
        this._reserve(i, u, 20);
        return;
      }
      if (v.fieldCount >= 8) return this._jobIdle(u, v, d, dt);
    }
    // berries
    const cx = Math.floor(v.cx),
      cy = Math.floor(v.cz);
    const n = spiralCount(Math.min(26, v.buildRadius + 10));
    for (let k = 0; k < n; k += 2) {
      const [dx, dy] = SPIRAL[k];
      const x = cx + dx,
        y = cy + dy;
      if (!w.inBounds(x, y)) continue;
      const i = y * w.w + x;
      if (w.flora[i] !== FLORA.BERRY_BUSH || w.floraGrowth[i] < 0.9 || this._reservedByOther(i, u)) continue;
      d.task = { kind: 'berry', i, x: x + 0.5, z: y + 0.5 + 0.45, phase: 'go', t: 0 };
      this._reserve(i, u, 30);
      break;
    }
    const t = d.task;
    if (!t || t.kind !== 'berry') return this._jobIdle(u, v, d, dt);
    if (t.phase === 'go') {
      const r = this._go(u, t.x, t.z, 0.35);
      if (r === FAIL) {
        this._release(t.i, u);
        d.task = null;
        return;
      }
      if (r !== ARRIVED) return;
      t.phase = 'work';
      t.t = 2.5;
    }
    this._work(u, 'harvest', t.x, t.z - 0.45);
    t.t -= dt;
    if (t.t > 0) return;
    if (w.flora[t.i] === FLORA.BERRY_BUSH) {
      w.floraGrowth[t.i] = 0.2;
      w.markDirty('flora', t.i % w.w, (t.i / w.w) | 0);
      u.carry = { type: 'food', amount: (u.carry?.amount || 0) + 3 };
    }
    this._release(t.i, u);
    d.task = null;
  },

  _jobBuild(u, v, d, dt) {
    if (u.carry) return this._deposit(u, v, d);
    let t = d.task;
    let b = t && t.kind === 'build' ? this._bById.get(t.b) : null;
    if (!b || !b.alive || !this._needsWork(b)) {
      b = this._pickSite(u, v);
      if (!b) {
        // no site: mend roofs and walls of the nearest standing building
        let t2 = d.task;
        if (!t2 || t2.kind !== 'upkeep') {
          let near = null,
            nd = Infinity;
          for (const o of v.buildings) {
            if (!o.alive || o.constructing) continue;
            const dd = Math.hypot(o.x - u.x, o.z - u.z) + this.rng.next() * 4;
            if (dd < nd) {
              nd = dd;
              near = o;
            }
          }
          if (!near) return this._jobIdle(u, v, d, dt);
          const spot = this._workSpot(near, u);
          t2 = d.task = { kind: 'upkeep', b: near.id, x: spot[0], z: spot[1], phase: 'go', t: 0, bx: near.x, bz: near.z };
        }
        if (t2.phase === 'go') {
          const r = this._go(u, t2.x, t2.z, 0.45);
          if (r === FAIL) d.task = null;
          if (r !== ARRIVED) return;
          t2.phase = 'work';
          t2.t = 12 + this.rng.next() * 10;
        }
        this._work(u, 'hammer', t2.bx, t2.bz);
        t2.t -= dt;
        if (t2.t <= 0) d.task = null;
        return;
      }
      const spot = this._workSpot(b, u);
      t = d.task = { kind: 'build', b: b.id, x: spot[0], z: spot[1], phase: 'go', t: 0 };
    }
    if (t.phase === 'go') {
      const r = this._go(u, t.x, t.z, 0.45);
      if (r === FAIL) {
        // try another side next time
        t.fails = (t.fails || 0) + 1;
        if (t.fails > 2) {
          d.task = null;
          b.unreachable = (b.unreachable || 0) + 1;
          return;
        }
        const spot = this._workSpot(b, u, t.fails);
        t.x = spot[0];
        t.z = spot[1];
        return;
      }
      if (r !== ARRIVED) return;
      t.phase = 'work';
      t.t = 2;
    }
    const fire = b.burning > 0.05;
    this._work(u, fire ? 'harvest' : 'hammer', b.x, b.z);
    b.lastWorked = this.game.time.total;
    t.t -= dt;
    if (t.t > 0) return;
    t.t = 2;
    const sp = this._workMul(u, v) * this.techMod(v.kingdom, 'build') * (this.hasCultureTrait(v.culture, 'Masons') ? 1.2 : 1);
    const def = BUILDING_TYPES[b.type];
    this._xp(u, 0.45);
    if (fire) {
      b.burning = Math.max(0, b.burning - (v.hasWell ? 0.22 : 0.14));
      this._fx('steam', b.x, b.z, 0.6);
    } else if (b.constructing) {
      const bt = def.buildTime[(b.level || 1) - 1] || 20;
      b.progress = Math.min(1, b.progress + (2 * sp) / bt);
      b.hp = Math.max(b.hp, b.maxHp * (0.3 + 0.7 * b.progress));
      this._fx('build', b.x + this.rng.float(-0.5, 0.5), b.z + this.rng.float(-0.5, 0.5), 0.7);
      this._sfx('build', b.x, b.z, 0.5);
      if (b.progress >= 1) this._finishBuilding(b);
    } else if (b.upgrading) {
      const bt = def.buildTime[Math.min(def.levels, b.level + 1) - 1] || 25;
      b.upgradeProgress = Math.min(1, b.upgradeProgress + (2 * sp) / bt);
      this._fx('build', b.x + this.rng.float(-0.5, 0.5), b.z + this.rng.float(-0.5, 0.5), 0.7);
      if (b.upgradeProgress >= 1) this._finishUpgrade(b);
    } else if (b.hp < b.maxHp) {
      b.hp = Math.min(b.maxHp, b.hp + 10 * sp);
    }
    this.stateVersion++;
  },

  _needsWork(b) {
    return b.constructing || b.upgrading || b.burning > 0.05 || b.hp < b.maxHp * 0.85;
  },

  _pickSite(u, v) {
    let best = null,
      bs = Infinity;
    for (const b of v.buildings) {
      if (!b.alive || !this._needsWork(b)) continue;
      if ((b.unreachable || 0) > 6) continue;
      const crew = b._crew || 0;
      const cap = b.burning > 0.05 ? 6 : BUILDING_TYPES[b.type].wall ? 1 : b.type === 'hall' ? 4 : 3;
      if (crew >= cap && !(d0(u, b) < 2)) continue;
      let s = Math.hypot(b.x - u.x, b.z - u.z) + crew * 6;
      if (b.burning > 0.05) s -= 40;
      if (b.type === 'house') s -= 4;
      if (b.type === 'hall') s -= 8;
      if (s < bs) {
        bs = s;
        best = b;
      }
    }
    if (best) best._crew = (best._crew || 0) + 1;
    return best;
  },

  _workSpot(b, u, k = 0) {
    const w = this.world;
    const hw = b.w / 2 + 0.35,
      hh = b.h / 2 + 0.35;
    const opts = [];
    const n = 8;
    for (let j = 0; j < n; j++) {
      const a = ((u.id * 2.39 + j + k * 3) % n) / n * Math.PI * 2;
      let x = b.x + Math.cos(a) * hw * 1.3,
        z = b.z + Math.sin(a) * hh * 1.3;
      x = Math.max(b.x - hw, Math.min(b.x + hw, x));
      z = Math.max(b.z - hh, Math.min(b.z + hh, z));
      const ix = Math.floor(x),
        iz = Math.floor(z);
      if (!w.isWalkable(ix, iz)) continue;
      if (this.use[iz * w.w + ix] === USE.BUILDING && w.building[iz * w.w + ix] !== b.id) continue;
      opts.push([x, z]);
    }
    if (!opts.length) return [b.doorX, b.doorZ];
    return opts[0];
  },

  _jobMine(u, v, d, dt) {
    const w = this.world;
    if (u.carry && (u.carry.type === 'wood' || u.carry.type === 'food' || (u.carry.type === 'ore' && u.carry.amount >= 3))) return this._deposit(u, v, d);
    if (u.carry && u.carry.amount >= CARRY_MAX.stone) return this._deposit(u, v, d);
    let t = d.task;
    if (!t || t.kind !== 'mine') {
      const r = this._findRock(u, v) || this._quarry(u, v);
      if (!r) {
        if (u.carry) return this._deposit(u, v, d);
        return this._jobIdle(u, v, d, dt);
      }
      t = d.task = { kind: 'mine', ...r, phase: 'go', t: 0 };
      this._reserve(r.i, u, 60);
    }
    if (t.phase === 'go') {
      const r = this._go(u, t.x, t.z, 0.4);
      if (r === FAIL) {
        this._release(t.i, u);
        this.reservedBy[t.i] = -1;
        this.reservedT[t.i] = this.game.time.total + 60;
        d.task = null;
        return;
      }
      if (r !== ARRIVED) return;
      t.phase = 'work';
      t.t = 14 / this._workMul(u, v);
    }
    this._work(u, 'dig', t.cx, t.cz);
    t.t -= dt;
    if (t.t > 0) {
      if (this.rng.chance(0.2)) this._fx('dust', t.cx, t.cz, 0.4);
      if (this.rng.chance(0.5)) this._sfx('mine', t.cx, t.cz, 0.6);
      return;
    }
    const i = t.i,
      tx = i % w.w,
      ty = (i / w.w) | 0;
    const f = w.flora[i];
    let stone = 0,
      gold = 0;
    if (f === FLORA.BOULDER) {
      stone = 3;
      const hits = (this.rockHits.get(i) || 0) + 1;
      this.rockHits.set(i, hits);
      if (hits >= 4) {
        w.setFlora(tx, ty, FLORA.ROCK_SMALL, 1);
        this.rockHits.delete(i);
      }
      if (this.rng.chance(0.04)) gold = 1;
    } else if (f === FLORA.ROCK_SMALL) {
      stone = 2;
      const hits = (this.rockHits.get(i) || 0) + 1;
      this.rockHits.set(i, hits);
      if (hits >= 2) {
        w.setFlora(tx, ty, FLORA.NONE);
        this.rockHits.delete(i);
      }
    } else if (w.type[i] === TILE.ROCK) {
      stone = 3;
      if (this.rng.chance(0.08)) gold = 1;
    }
    this._release(i, u);
    d.task = null;
    stone = Math.round(stone * this.techMod(v.kingdom, 'stone') * (this.game.units.traitMod?.(u, 'work') ?? 1));
    this._xp(u, 1.5);
    const ore = !gold && stone && this.rng.chance(f === FLORA.BOULDER || w.type[i] === TILE.ROCK ? 0.38 : v.quarry === i || this.use[i] === USE.QUARRY ? 0.25 : 0.14);
    if (u.carry?.type === 'ore') {
      // already hauling ore: stone goes straight on the pile, more ore into the sack
      v.stone += stone;
      if (ore) u.carry.amount++;
      return;
    }
    if (ore) {
      if (u.carry?.type === 'stone') v.stone += u.carry.amount;
      u.carry = { type: 'ore', amount: 1 };
      return;
    }
    if (gold) u.carry = { type: 'gold', amount: gold };
    else if (stone) u.carry = { type: 'stone', amount: Math.min(CARRY_MAX.stone, (u.carry?.type === 'stone' ? u.carry.amount : 0) + stone) };
  },

  _findRock(u, v, near = -1) {
    const w = this.world;
    const W = w.w;
    const cx = near >= 0 ? near % W : Math.floor(v.cx),
      cy = near >= 0 ? (near / W) | 0 : Math.floor(v.cz);
    const n = spiralCount(near >= 0 ? 3 : Math.min(30, v.buildRadius + 16));
    for (let k = 0; k < n; k++) {
      const [dx, dy] = SPIRAL[k];
      const x = cx + dx,
        y = cy + dy;
      if (x < 1 || y < 1 || x >= W - 1 || y >= w.h - 1) continue;
      const i = y * W + x;
      const f = w.flora[i];
      const isRock = f === FLORA.BOULDER || f === FLORA.ROCK_SMALL;
      const face = !isRock && w.type[i] === TILE.ROCK && w.height[i] >= SEA_LEVEL;
      if (!isRock && !face) continue;
      if (this._reservedByOther(i, u)) continue;
      if (w.owner[i] >= 0 && w.owner[i] !== v.kingdom) continue;
      // stand on a walkable neighbour
      let sx = -1,
        sy = -1;
      if (f === FLORA.ROCK_SMALL && w.isWalkable(x, y)) {
        sx = x;
        sy = y;
      } else {
        for (const [ox, oy] of ROT_DIR) {
          if (w.isWalkable(x + ox, y + oy) && w.type[(y + oy) * W + x + ox] !== TILE.ROCK) {
            sx = x + ox;
            sy = y + oy;
            break;
          }
        }
        if (sx < 0)
          for (const [ox, oy] of ROT_DIR)
            if (w.isWalkable(x + ox, y + oy)) {
              sx = x + ox;
              sy = y + oy;
              break;
            }
      }
      if (sx < 0) continue;
      const px = sx + 0.5 + (x - sx) * 0.35,
        pz = sy + 0.5 + (y - sy) * 0.35;
      return { i, x: px, z: pz, cx: x + 0.5, cz: y + 0.5 };
    }
    return null;
  },

  // No loose stone nearby: open a quarry pit on the outskirts.
  _quarry(u, v) {
    const w = this.world;
    const W = w.w;
    if (v.quarry == null) {
      const cx = Math.floor(v.cx),
        cy = Math.floor(v.cz);
      const n = spiralCount(Math.min(30, v.buildRadius + 9));
      let best = -1,
        bs = -Infinity;
      for (let k = 0; k < n; k += 3) {
        const [dx, dy, dd] = SPIRAL[k];
        if (dd < v.buildRadius * 0.8) continue;
        const x = cx + dx,
          y = cy + dy;
        if (x < 3 || y < 3 || x >= W - 4 || y >= w.h - 4) continue;
        let ok = true;
        for (let oy = 0; oy < 2 && ok; oy++)
          for (let ox = 0; ox < 2; ox++) {
            const i = (y + oy) * W + x + ox;
            if (!this._tileFree(i, false) || w.type[i] === TILE.FARMLAND || w.height[i] < SEA_LEVEL + 0.3) ok = false;
          }
        if (!ok) continue;
        const s = w.height[y * W + x] * 0.6 + w.slopeAt(x, y) * 2 - dd * 0.3 + this.rng.next();
        if (s > bs) {
          bs = s;
          best = y * W + x;
        }
      }
      if (best < 0) {
        v.quarry = -1;
        return null;
      }
      v.quarry = best;
      const x = best % W,
        y = (best / W) | 0;
      for (let oy = 0; oy < 2; oy++)
        for (let ox = 0; ox < 2; ox++) {
          const i = (y + oy) * W + x + ox;
          this.use[i] = USE.QUARRY;
          if (w.flora[i]) w.setFlora(x + ox, y + oy, FLORA.NONE);
          w.setType(x + ox, y + oy, TILE.ROCK);
          if ((ox + oy) % 2 === 0) w.setFlora(x + ox, y + oy, FLORA.ROCK_SMALL, 1);
        }
      this.fieldVersion++;
    }
    if (v.quarry < 0) return null;
    return this._findRock(u, v, v.quarry);
  },

  _jobFish(u, v, d, dt) {
    const w = this.world;
    if (u.carry && (u.carry.type !== 'food' || u.carry.amount >= 20)) return this._deposit(u, v, d);
    let t = d.task;
    if (!t || t.kind !== 'fish') {
      const docks = v.buildings.filter((b) => b.alive && b.type === 'docks' && !b.constructing);
      if (docks.length) {
        const b = docks[u.id % docks.length];
        const [fx, fz] = ROT_DIR[b.rot];
        const side = ((u.id >> 1) % 2 ? 1 : -1) * 0.4;
        t = d.task = { kind: 'fish', x: b.x + fx * 0.75 + fz * side, z: b.z + fz * 0.75 + fx * side, fx: b.x + fx * 3, fz: b.z + fz * 3, phase: 'go', t: 0, dock: true };
      } else {
        const spot = this._findShore(u, v);
        if (!spot) {
          u.job = null;
          return this._jobIdle(u, v, d, dt);
        }
        t = d.task = { kind: 'fish', ...spot, phase: 'go', t: 0, dock: false };
      }
    }
    if (t.phase === 'go') {
      const r = this._go(u, t.x, t.z, 0.4);
      if (r === FAIL) {
        d.task = null;
        return;
      }
      if (r !== ARRIVED) return;
      t.phase = 'work';
      t.t = (t.dock ? 14 : 16) / this._workMul(u, v);
    }
    this._work(u, 'harvest', t.fx, t.fz);
    t.t -= dt;
    if (t.t > 0) {
      if (this.rng.chance(0.06)) this._fx('splash', t.fx, t.fz, 0.3);
      return;
    }
    u.carry = { type: 'food', amount: (u.carry?.amount || 0) + Math.round((t.dock ? 5 : 3) * this.techMod(v.kingdom, 'fish') * (this.game.units.traitMod?.(u, 'work') ?? 1)) };
    this._xp(u, 1.5);
    d.task = null;
  },

  _findShore(u, v) {
    const w = this.world;
    const W = w.w;
    const cx = Math.floor(v.cx),
      cy = Math.floor(v.cz);
    const n = spiralCount(18);
    const start = (u.id * 7) % 20;
    for (let k = start; k < n; k++) {
      const [dx, dy] = SPIRAL[k];
      const x = cx + dx,
        y = cy + dy;
      if (!w.isWalkable(x, y)) continue;
      if (this.use[y * W + x] === USE.BUILDING) continue;
      for (const [ox, oy] of ROT_DIR) {
        if (w.inBounds(x + ox, y + oy) && w.height[(y + oy) * W + x + ox] < SEA_LEVEL - 0.2) {
          return { x: x + 0.5 + ox * 0.3, z: y + 0.5 + oy * 0.3, fx: x + 0.5 + ox * 2, fz: y + 0.5 + oy * 2 };
        }
      }
    }
    return null;
  },

  _jobSoldier(u, v, d, dt) {
    const g = this.game;
    const now = g.time.total;
    const army = this.armyOf(u);
    const sight = army ? 9 : 8;
    // enemies first
    if ((d.scanT = (d.scanT || 0) - dt) <= 0) {
      d.scanT = 0.9;
      let foe = g.units.nearest(u.x, u.z, sight, (o) => o.species === 'human' && o.job === 'soldier' && this.hostileTo(u, o));
      if (!foe && (army?.state === 'siege' || this._inOwnTerritory(u)))
        foe = g.units.nearest(u.x, u.z, army ? 6 : sight, (o) => this.hostileTo(u, o) && (o.species === 'human' || this._inOwnTerritory(o)));
      d.foe = foe ? foe.id : null;
    }
    if (d.foe != null) {
      const foe = g.units.byId.get(d.foe);
      if (foe && foe.alive && Math.hypot(foe.x - u.x, foe.z - u.z) < sight + 3) return this._fight(u, d, foe, now);
      d.foe = null;
      d.engaged = null;
    }
    if (army) return this._armyOrders(u, v, d, dt, army);
    // an enemy army bears down on us: form a shield line before the hall
    const threat = this._threatTo(v);
    if (threat) {
      const c = this._armyCentre(threat);
      const hx = v.hall ? v.hall.x : v.cx,
        hz = v.hall ? v.hall.z : v.cz;
      const dx = c.x - hx,
        dz = c.z - hz;
      const L = Math.hypot(dx, dz) || 1;
      const ux = dx / L,
        uz = dz / L;
      const rank = d.lineRank ?? (d.lineRank = (u.id * 7) % 11);
      const off = (rank % 2 ? 1 : -1) * Math.ceil(rank / 2) * 0.7;
      const row = rank > 8 ? 1 : 0;
      const dx0 = v.hall ? v.hall.doorX : hx,
        dz0 = v.hall ? v.hall.doorZ : hz;
      const sx = dx0 + ux * (1.4 - row * 0.7) - uz * off,
        sz = dz0 + uz * (1.4 - row * 0.7) + ux * off;
      const r = this._go(u, sx, sz, 0.5);
      if (r === ARRIVED) {
        this._idle(u);
        u.heading = Math.atan2(ux, uz);
      }
      return;
    }
    // ---- peacetime duty (docs/DAILY-LIFE.md) ------------------------------
    // Half the soldiers are on duty (even ids, as in units/needs.js and
    // units/roles.js): by day they walk between the posts, stand guard and
    // drill; at night most sleep in the barracks and only a few keep the night
    // watch. The off-duty half rest in the barracks or drill in its yard
    // (units/roles.js); without a barracks they rest at home, drill on the
    // square or guard the hall (units/daily.js). Any of them takes up the
    // woodcutter's work only while the town is short of wood.
    // (Drilling used to be the woodcutter's swing with no label of its own,
    // so the inspector read "Chopping wood" for a third of a soldier's day,
    // and the guards drilled through the night.)
    const U = g.units;
    const war = this.warCount(v.kingdom) > 0;
    const onDuty = (u.id & 1) === 0;
    const live = !!g.settings?.dayNight;
    const pl = U._dlPlaces ? U._dlPlaces(v) : null;
    // the night watch: one guard in four, a different quarter each night (a
    // night counts from noon to noon, so the watch holds past midnight)
    // (round 29) in war one guard in two, not all of them (a soldier in
    // four of a realm at war; soldiers asleep at night fell to 58%)
    const nightNo = (g.time.day | 0) - ((g.time.hour ?? 12) < 12 ? 1 : 0);
    if (onDuty && live && U._bedtime && U._bedtime(u) && ((u.id >> 1) + nightNo) % (war ? 2 : 4) !== 0) {
      // to bed: the barracks, else home (the night watch, one guard in four, stays up)
      if (u.carry) return this._deposit(u, v, d);
      d.task = null;
      const b = (pl?.barracks?.alive && pl.barracks) || U._homeOf?.(u, v);
      if (!b || !U._goInside) return this._idle(u);
      u._bedT = now;
      u._bedB = b.type === 'barracks';
      const r = this._go(u, b.doorX, b.doorZ, 0.7);
      // (round 29: within a short walk of the door they slip in anyway, as
      // everyone does at bedtime, instead of a nap in the street)
      if (r === ARRIVED || (r === FAIL && Math.hypot(b.doorX - u.x, b.doorZ - u.z) < 6)) U._goInside(u, b);
      else if (r === FAIL) U._nap0?.(u);
      return;
    }
    const night = live && U._bedtime && U._bedtime(u);
    // wood is short: lend a hand with the axe (by day, in peace)
    // (a tree is looked for at most every fifteen seconds; with none in reach, back to duty)
    if (!war && !night) {
      if (d.task?.kind === 'chop') return this._jobWood(u, v, d, dt);
      if (!onDuty && !u.carry && !(d.woodT > now) && v.wood < Math.max(15, (v.woodCap || 90) * 0.2)) {
        d.woodT = now + 15;
        this._jobWood(u, v, d, dt);
        if (d.task?.kind === 'chop') return;
        if (d.task && d.task.kind !== 'patrol') d.task = null;
      }
    }
    if (u.carry) return this._deposit(u, v, d);
    // patrol: walk to a post, then guard it or drill there (a daily episode,
    // so the inspector names it and the far camera costs a label)
    let t = d.task;
    // (round 21) in the drill hours half the guards' new rounds are a drill
    // in the ranks on the parade square while it has room for twelve
    if ((!t || t.kind !== 'patrol') && !war && !night && pl && U._drillJoin && this.rng.chance(0.5) && U._drillJoin(u, v, pl, 12)) return;
    if (!t || t.kind !== 'patrol') {
      const posts = v.buildings.filter((b) => b.alive && !b.constructing && b.doorX != null && (b.type === 'watchtower' || b.type === 'tower' || b.type === 'gate' || b.type === 'wall' || b.type === 'barracks'));
      let x,
        z,
        post = 'round',
        fx = null,
        fz = null,
        bid = null,
        side = -1;
      const r0 = this.rng.next();
      // guards stand in pairs, one each side of a gate, the hall, the barracks
      // or a tower door: a lone guard's post is taken first (round 19)
      const GP = v._gp || (v._gp = new Map());
      const onPost = (id, b) => {
        const o = U.byId.get(id);
        if (!o || !o.alive || o === u) return false;
        const od = o.data.civ;
        return (o._dl && o._dl.k === 'guard' && o._dl.bid === b) || (od && od.task && od.task.kind === 'patrol' && od.task.bid === b);
      };
      let pair = null;
      const cands = v.hall && v.hall.alive !== false && v.hall.doorX != null ? [...posts, v.hall] : posts;
      for (const b of cands) {
        if (b.type === 'wall') continue;
        const e = GP.get(b.id);
        if (!e) continue;
        const a0 = onPost(e[0], b.id),
          a1 = onPost(e[1], b.id);
        if (a0 !== a1) {
          pair = b;
          side = a0 ? 1 : 0;
          break;
        }
      }
      if (!pair && r0 < (night ? 0.75 : 0.62)) {
        const pp = cands.filter((b) => b.type !== 'wall');
        if (pp.length) {
          const b = pp[(this.rng.next() * pp.length) | 0];
          const e = GP.get(b.id);
          const a0 = e ? onPost(e[0], b.id) : false,
            a1 = e ? onPost(e[1], b.id) : false;
          if (!a0 || !a1) {
            pair = b;
            side = a0 ? 1 : 0;
          }
        }
      }
      if (pair) {
        const b = pair;
        const e = GP.get(b.id) || [-1, -1];
        e[side] = u.id;
        GP.set(b.id, e);
        const ddx = b.doorX - (b.x ?? b.doorX),
          ddz = b.doorZ - (b.z ?? b.doorZ);
        const L = Math.hypot(ddx, ddz) || 1;
        const ox = ddx / L,
          oz = ddz / L;
        const sgn = side ? 1 : -1;
        x = b.doorX + ox * 0.3 - oz * 0.42 * sgn;
        z = b.doorZ + oz * 0.3 + ox * 0.42 * sgn;
        post = b === v.hall ? 'hall' : b.type;
        bid = b.id;
        fx = x + ox * 4;
        fz = z + oz * 4;
        // the barracks or the hall by day: often the ranks on the parade square instead
        if (!night && !war && (b.type === 'barracks' || b === v.hall) && this.rng.chance(U._drillHours?.() ? 0.75 : 0.3)) {
          e[side] = -1;
          bid = null;
          post = b === v.hall ? 'hall' : 'barracks';
        }
      } else if (posts.length && r0 < (night ? 0.85 : 0.7)) {
        const b = posts[(this.rng.next() * posts.length) | 0];
        x = b.doorX + this.rng.float(-0.4, 0.4);
        z = b.doorZ + this.rng.float(-0.4, 0.4);
        post = b.type;
        // face out from the town
        fx = x + (x - v.cx);
        fz = z + (z - v.cz);
      } else if (r0 < 0.85 && v.hall) {
        const a = this.rng.float(0, Math.PI * 2);
        x = v.hall.doorX + Math.sin(a) * this.rng.float(0.8, 2.2);
        z = v.hall.doorZ + Math.cos(a) * this.rng.float(0.8, 2.2);
        post = 'hall';
        fx = x + Math.sin(a);
        fz = z + Math.cos(a);
      } else {
        const a = this.rng.float(0, Math.PI * 2),
          r = v.radius * this.rng.float(0.35, 0.75);
        x = v.cx + Math.cos(a) * r;
        z = v.cz + Math.sin(a) * r;
        fx = x + Math.cos(a);
        fz = z + Math.sin(a);
      }
      t = d.task = { kind: 'patrol', x, z, phase: 'go', t: 0, post, fx, fz, bid };
    }
    if (t.phase === 'go') {
      const r = this._go(u, t.x, t.z, t.bid != null ? 0.25 : 0.6);
      if (r === FAIL) d.task = null;
      if (r !== ARRIVED) return;
    }
    d.task = null;
    if (!U._dlStart) return this._idle(u);
    const era = this.kingdoms[v.kingdom]?.era || 0;
    // drill by day: in the ranks on the parade square before the barracks
    // (or the hall), in step with the others (daily.js _parade, poses.js)
    if (!night && !war && t.bid == null && (t.post === 'barracks' || t.post === 'hall') && U._parade) {
      const pb = t.post === 'barracks' ? pl?.barracks : v.hall;
      const pd = pb && pb.alive !== false ? U._parade(v, pb) : null;
      const spot = pd ? U._paradeSlot(pd, u) : null;
      if (spot) {
        const lab = t.post === 'barracks' ? 'Drilling on the parade square' : era >= 4 ? 'Drilling on the parade ground' : 'Drilling on the square';
        const dl = U._dlStart(u, 'drill', 26 + this.rng.next() * 16, { lab, act: null, x: spot.x, z: spot.z, free: true, fx: spot.fx, fz: spot.fz, go: 'Falling in for drill' });
        dl.anim = 'drill';
        dl.nt = false;
        dl.pd = pd;
        if (dl.ph === 'do') U._dlArrive(u, dl);
        return;
      }
    }
    const lab = night
      ? 'Keeping the night watch'
      : t.post === 'watchtower' || t.post === 'tower'
        ? 'Keeping watch from the tower'
        : t.post === 'gate'
          ? 'Guarding the gate'
          : t.post === 'wall'
            ? 'Guarding the walls'
            : t.post === 'barracks'
              ? 'Guarding the barracks'
              : t.post === 'hall'
                ? 'Guarding the hall'
                : 'Keeping watch';
    // at war a guard looks round more often (the brain answers threats between spells)
    const dur = war ? 8 + this.rng.next() * 6 : t.post === 'round' ? 8 + this.rng.next() * 8 : 22 + this.rng.next() * 22;
    const gd = U._dlStart(u, 'guard', dur, { lab, act: 'wait', fx: t.fx, fz: t.fz });
    gd.nt = !!night;
    gd.bid = t.bid;
  },

  _threatTo(v) {
    for (const a of this.armies) {
      if (a.dead || a.target !== v.id || a.state === 'gather') continue;
      const c = this._armyCentre(a);
      if (geoDist(this.world, c.x, c.z, v.cx, v.cz) < v.radius + 18) return a;
    }
    return null;
  },

  _inOwnTerritory(o) {
    const w = this.world;
    const i = Math.floor(o.z) * w.w + Math.floor(o.x);
    return i >= 0 && i < w.size && w.owner[i] >= 0;
  },

  _fight(u, d, foe, now) {
    const g = this.game;
    const dx = foe.x - u.x,
      dz = foe.z - u.z;
    const dist = Math.hypot(dx, dz) || 0.001;
    const canEngage = typeof g.units.engage === 'function' && !(d.noEngage > now);
    if (canEngage) {
      if (d.engaged !== foe.id) {
        let res;
        try {
          res = g.units.engage(u, foe);
        } catch (e) {
          res = false;
        }
        if (res === false) d.noEngage = now + 20;
        else {
          d.engaged = foe.id;
          d.engT = now;
          d.engHp = foe.hp;
          d.engDist = dist;
          return;
        }
      } else {
        if (now - d.engT > 5) {
          // stalled? fall back to our own melee for a while
          if (foe.hp >= d.engHp - 0.01 && dist >= d.engDist - 0.3 && u.state !== 'attack') d.noEngage = now + 20;
          d.engT = now;
          d.engHp = foe.hp;
          d.engDist = dist;
        }
        if (!(d.noEngage > now)) return;
      }
    }
    // musketeers and the soldiers after them shoot from a few paces (modern.js gear)
    const range = Math.max(u.def.attackRange || 0.8, u.data.reach || 0) + 0.15;
    if (dist > range) {
      u.state = 'run';
      u.path = null;
      u.data.workAnim = null;
      u.target = { x: foe.x - (dx / dist) * 0.45, z: foe.z - (dz / dist) * 0.45 };
      return;
    }
    u.state = 'attack';
    u.target = null;
    u.path = null;
    u.heading = Math.atan2(dx, dz);
    if (u.attackCd <= 0) {
      const v = this.villages[u.village];
      const dmg = (u.data.civ.power || u.def.damage || 4) * (v?.hasForge ? 1.25 : 1) * (0.8 + this.rng.next() * 0.4);
      g.units.damage(foe, dmg, u);
      u.attackCd = u.def.attackCooldown || 1.2;
      this._fx('blood', foe.x, foe.z, 0.5);
      this._fx('sparks', u.data.reach ? u.x + (dx / dist) * 0.4 : (foe.x + u.x) / 2, u.data.reach ? u.z + (dz / dist) * 0.4 : (foe.z + u.z) / 2, 0.5); // a muzzle flash
      if (!foe.alive) {
        d.foe = null;
        d.engaged = null;
      }
    }
  },

  _armyOrders(u, v, d, dt, army) {
    const now = this.game.time.total;
    const idx = (u.id * 7) % 23;
    const ang = idx * 2.39996;
    const rad = 1.2 + (idx % 5) * 0.55;
    if (army.state === 'gather') {
      const x = army.rally.x + Math.cos(ang) * rad,
        z = army.rally.z + Math.sin(ang) * rad;
      const r = this._go(u, x, z, 0.7, true);
      if (r === ARRIVED) this._idle(u);
      return;
    }
    const tv = this.villages[army.target];
    if (!tv) return;
    if (army.state === 'march') {
      const bearer = this.game.units.byId.get(army.bearer);
      if (!bearer || !bearer.alive || bearer === u) {
        // the standard-bearer leads the column straight for the enemy hall
        const r = this._go(u, tv.cx + 1.5, tv.cz + 1.5, 2.5, true);
        if (r === FAIL) {
          d.armyFail = (d.armyFail || 0) + 1;
          if (d.armyFail > 3) {
            army.units.delete(u);
            d.army = null;
          }
        }
        if (r === ARRIVED) this._idle(u);
        if (this.rng.chance(0.35)) this._fx('dust', u.x, u.z, 0.9);
        return;
      }
      // everyone else falls in behind in ranks of three, deploying into a
      // wide battle line once the enemy is close
      const rank = d.rank ?? (d.rank = [...army.units].indexOf(u));
      const near = Math.hypot(bearer.x - tv.cx, bearer.z - tv.cz) < tv.radius + 10;
      const per = near ? 6 : 3;
      const row = (near ? 0 : 1) + Math.floor(rank / per),
        col = (rank % per) - (per - 1) / 2;
      let hx = Math.sin(bearer.heading),
        hz = Math.cos(bearer.heading);
      if (near) {
        const L = Math.hypot(tv.cx - bearer.x, tv.cz - bearer.z) || 1;
        hx = (tv.cx - bearer.x) / L;
        hz = (tv.cz - bearer.z) / L;
      }
      const sx = bearer.x - hx * row * 0.8 + hz * col * 0.7,
        sz = bearer.z - hz * row * 0.8 - hx * col * 0.7;
      const far = Math.hypot(sx - u.x, sz - u.z);
      if (far > 7) this._go(u, sx, sz, 1.0, true);
      else if (far > 0.25) {
        u.path = null;
        u.target = { x: sx, z: sz };
        u.state = far > 2 ? 'run' : 'walk';
        d.gx = null;
      } else this._idle(u);
      if (this.rng.chance(0.12)) this._fx('dust', u.x, u.z, 0.7);
      void ang;
      void rad;
      return;
    }
    // siege: strike the nearest enemy building (hall first when close)
    let t = d.task;
    let b = t && t.kind === 'siege' ? this._bById.get(t.b) : null;
    if (!b || !b.alive || b.kingdom === u.kingdom) {
      b = null;
      let bd = Infinity;
      const breach = (d.breachUntil || 0) > now;
      for (const o of tv.buildings) {
        if (!o.alive || o.kingdom === u.kingdom) continue;
        let s = Math.hypot(o.x - u.x, o.z - u.z);
        if (breach) s -= BUILDING_TYPES[o.type].wall ? 40 : 0; // no way in: batter the wall
        else if (o.type === 'hall') s -= 60;
        if (s < bd) {
          bd = s;
          b = o;
        }
      }
      if (!b) return this._idle(u);
      const spot = this._workSpot(b, u);
      t = d.task = { kind: 'siege', b: b.id, x: spot[0], z: spot[1], phase: 'go', t: 0 };
    }
    if (t.phase === 'go') {
      const r = this._go(u, t.x, t.z, 0.6, true);
      if (r === FAIL) {
        d.task = null;
        d.breachUntil = now + 25;
        return;
      }
      if (r !== ARRIVED) return;
      t.phase = 'hit';
      t.t = 0;
    }
    this._work(u, 'hammer', b.x, b.z);
    u.state = 'attack';
    t.t -= dt;
    if (t.t <= 0) {
      t.t = 1.3;
      let ring = 0;
      if (b.type === 'hall') for (const o of army.units) if (Math.hypot(o.x - b.x, o.z - b.z) < Math.max(b.w, b.h) * 0.5 + 1.6) ring++;
      const mult = b.type === 'hall' ? 1 + Math.min(4, ring) * 0.6 : BUILDING_TYPES[b.type].wall ? 1.6 : 1;
      // Gunpowder and Battleships: shot and shell breach walls sooner
      this.damageBuilding(b, (6 + this.rng.next() * 4) * mult * this.techMod(army.kingdom, 'siegeFire'), 'siege');
      b.besieged = this.game.time.total;
      if (this.rng.chance(0.14)) b.burning = Math.max(b.burning, 0.45);
      this._fx('debris', b.x + this.rng.float(-0.5, 0.5), b.z + this.rng.float(-0.5, 0.5), 0.4);
      if (this.rng.chance(0.4)) this._fx('sparks', (u.x + b.x) / 2, (u.z + b.z) / 2, 0.6);
    }
  },

  _flee(u, v, d, t) {
    const hall = v.hall;
    let x, z;
    const dxh = hall ? hall.doorX - t.x : 0,
      dzh = hall ? hall.doorZ - t.z : 0;
    if (hall && hall.alive && Math.hypot(dxh, dzh) > 6) {
      x = hall.doorX;
      z = hall.doorZ;
    } else {
      const ax = u.x - t.x,
        az = u.z - t.z;
      const l = Math.hypot(ax, az) || 1;
      x = u.x + (ax / l) * 7;
      z = u.z + (az / l) * 7;
    }
    u.state = 'run';
    d.task = null;
    if (!u.target || this.rng.chance(0.3)) {
      const w = this.world;
      const ix = Math.floor(x),
        iz = Math.floor(z);
      if (w.isWalkable(ix, iz)) {
        u.path = null;
        u.target = { x, z };
      } else this._pathTo(u, x, z);
    }
    u.state = 'run';
  },

  _jobKing(u, v, d, dt) {
    const h = v.hall;
    const x = h ? h.doorX : v.cx,
      z = h ? h.doorZ : v.cz;
    // in war or famine the ruler keeps to the hall
    const danger = this.warCount(v.kingdom) > 0 || v.starving;
    if (u.hp < u.maxHp) u.hp = Math.min(u.maxHp, u.hp + dt * 2);
    if (Math.hypot(u.x - x, u.z - z) > (danger ? 1.2 : 5)) {
      this._go(u, x, z, danger ? 0.5 : 1.0);
      return;
    }
    if (danger) return this._idle(u);
    this._wanderNear(u, x, z, 2.5, 0.08);
  },

  _jobIdle(u, v, d, dt) {
    // labourers lend a hand on building sites, otherwise mill about the square
    if (u.job == null) {
      const site = v.buildings.find((b) => b.alive && (b.constructing || b.burning > 0.1) && (b._crew || 0) < 2);
      if (site && this.rng.chance(0.5)) {
        u.job = 'builder';
        return;
      }
    }
    if (u.carry) return this._deposit(u, v, d);
    const h = v.hall;
    const x = h ? h.doorX : v.cx,
      z = h ? h.doorZ : v.cz;
    if (Math.hypot(u.x - x, u.z - z) > 9) {
      this._go(u, x, z, 2.5);
      return;
    }
    this._wanderNear(u, x, z, 3, 0.08);
  },

  _child(u, v, d, dt) {
    // (round 35) a toddler keeps to the house its day's routine calls home
    // (units/needs.js _homeOf: its family's), not to the town's middle
    const home = (u.age < 5 && this.game.units._homeOf?.(u, v)) || this._bById.get(d.home);
    const x = home && home.alive ? home.doorX : v.cx,
      z = home && home.alive ? home.doorZ : v.cz;
    if (Math.hypot(u.x - x, u.z - z) > 16) {
      this._go(u, x, z, 2.5);
      return;
    }
    // (round 41) The older children help lightly, as the daily round has
    // them do (units/daily.js _dlHelp: water from the well, the hens fed,
    // the animals minded), never in the fields, and not in school hours. The
    // chore here used to send them onto the town's plots to dig or harvest,
    // read "Mining" or "Harvesting" (0.78% of the school day's samples), and
    // ran on past the school bell. A chore of the old kind left on a child
    // ends here.
    if (d.task?.kind === 'chore') {
      d.task = null;
      if (u.state === 'work') u.state = 'idle';
      u.data.workAnim = null;
    }
    if (u.age >= 8) {
      const U = this.game.units;
      const h = this.game.time.hour ?? 12;
      const school = !!this.game.settings?.dayNight && h >= SCHOOL_H0 && h < SCHOOL_END && !!U._dlSchool?.(v);
      if (!school && !u.target && h < CHORE_END && U._dlHelp && this.rng.chance(0.12)) {
        if (U._dlHelp(u, v, U._dlPlaces(v), U._homeOf?.(u, v), () => this.rng.next())) return;
      }
    }
    if (!u.target && this.rng.chance(0.05)) {
      this._wanderNear(u, x, z, 2.5, 1);
      if (u.target && this.rng.chance(0.5)) u.state = 'run';
    } else if (!u.target) u.state = 'idle';
  },

  _migrate(u, d, dt) {
    const exp = this.expeditions.find((e) => e.id === d.task.exp);
    if (!exp) {
      d.task = null;
      return;
    }
    if (exp.village != null) {
      const nv = this.villages[exp.village];
      if (nv && nv.alive) {
        this._moveMember(u, nv);
        d.task = { kind: 'arrive' };
        return;
      }
    }
    const x = exp.site.tx + 0.5,
      z = exp.site.ty + 0.5;
    const leader = exp.leader === u.id;
    const r = this._go(u, leader ? x : x + Math.sin(u.id) * 1.5, leader ? z : z + Math.cos(u.id) * 1.5, 2.5, true);
    if (r === ARRIVED || (r === FAIL && Math.hypot(u.x - x, u.z - z) < 6)) {
      this._settleExpedition(exp, u);
    } else if (r === FAIL) {
      exp.fails = (exp.fails || 0) + 1;
      if (exp.fails > 8) this._abortExpedition(exp);
    }
    if (this.game.time.total - exp.t > 400) this._abortExpedition(exp);
  },

  _homeless(u, d, dt) {
    if (u.age < ADULT_AGE && !u.flags?.frozenAge && !u.data?.frozenAge) u.age += (dt / YEAR) * CHILD_AGE_RATE;
    if ((d.homelessT = (d.homelessT || 0) - dt) > 0) {
      if (!u.target) this.game.units.wander?.(u, 4);
      return;
    }
    d.homelessT = 4;
    let best = null,
      bd = Infinity;
    // (round 35: on a World Map world within MOVE_OWN tiles of the realm's
    // towns, MOVE_CROSS of another's)
    const real = this._realMapOn?.();
    for (const v of this.villages) {
      if (!v.alive || v.razed) continue;
      let dd = geoDist(this.world, v.cx, v.cz, u.x, u.z);
      if (real && dd > (v.kingdom === u.kingdom ? MOVE_OWN : MOVE_CROSS)) continue;
      if (v.kingdom === u.kingdom) dd *= 0.5;
      if (u.kingdom >= 0 && this.atWar(u.kingdom, v.kingdom)) continue;
      if (dd < bd) {
        bd = dd;
        best = v;
      }
    }
    if (best && bd < 90 * Math.sqrt(Math.max(1, this.budget.area))) {
      this._moveMember(u, best);
      d.task = { kind: 'arrive' };
    } else if (!u.target) this.game.units.wander?.(u, 5);
  },
};

function d0(u, b) {
  return Math.hypot(u.x - b.x, u.z - b.z);
}

export { ARRIVED, WALKING, FAIL, WAIT };
