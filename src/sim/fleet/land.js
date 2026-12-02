import { TILE, FLORA_INFO } from '../../world/constants.js';
import { civPath } from '../civ/pathing.js';
import { BUILDING_TYPES } from '../civ/catalog.js';
import { USE } from '../civ/util.js';
import { SERVICE_KINDS } from './kinds.js';
import { BUILDING, VEHICLE } from '../../core/scale.js';
import { RH, roadHwFrame, hwPoint } from '../civ/modern.js';

// Land vehicles (mixed into Fleet): ox carts that pool a realm's goods along
// its roads (The Wheel), trade caravans between realms at peace (Banking),
// and battering rams and catapults that roll with armies (Siegecraft).
// raiders leave these alone: rail and transit, as the ambulances and fire
// engines (SERVICE_KINDS); trucks and cars are fair game only off their own
// realm's land (round 29)
const RAID_SPARED = new Set(['train', 'maglev', 'tram', 'bus', 'tractor', 'van', 'garbage']);
const ROAD_OWN = new Set(['truck', 'car']);
const ROAD_NODES = 2500; // across country (the laid roads are searched first, cheaply)
const GAP_MAX = 12; // a motor route may lay at most this many tiles of new road to close a gap
const BATTERY_RANGE = 10.5; // a catapult throws at most this far from its battery

export const land = {
  // ------------------------------------------------------------------ API
  requestCart(o = {}) {
    const civ = this.game.civ;
    const kid = o.kingdom;
    const a = civ?.villages?.[o.from],
      b = civ?.villages?.[o.to];
    if (!a?.alive || !b?.alive || a === b) return null;
    // Combustion: trucks take over the hauling (no more ox carts)
    const model = o.model || this.cartModel(kid ?? a.kingdom);
    if (!this.landRoom(model || 'oxcart')) return null;
    // (round 31: a truck keeps to the roads: no run where none links the towns)
    const path = this._roadPath(a, b, ROAD_NODES, !!model);
    if (!path) return null;
    const cargo = {};
    let any = 0;
    for (const [r, amt] of Object.entries(o.cargo || {})) {
      const take = Math.max(0, Math.min(amt, a[r] || 0));
      if (take <= 0) continue;
      a[r] -= take;
      cargo[r] = take;
      any += take;
    }
    const v = this.spawn('oxcart', kid ?? a.kingdom, path[0], path[1], { home: a.id, state: 'move', heading: Math.atan2(path[3] - path[1], path[2] - path[0]), model });
    v.cargo = any ? cargo : null;
    v.anim.cargoType = cargo.wood ? 0 : cargo.stone ? 1 : cargo.ore ? 3 : 2;
    v.mission = { type: 'haul', phase: 'out', from: a.id, to: b.id };
    v.voyage = { from: a.id, to: b.id, fromName: a.name, toName: b.name };
    this.setPath(v, path);
    this.totals.hauls++;
    return v;
  },

  requestCaravan(o = {}) {
    const civ = this.game.civ;
    const a = civ?.villages?.[o.from],
      b = civ?.villages?.[o.to];
    if (!a?.alive || !b?.alive || a === b) return null;
    if (!this.landRoom('caravan')) return null;
    // (a big map's towns lie further apart: the caravan masters look further)
    const reach = this._landReach();
    const kid = o.kingdom ?? a.kingdom;
    // a realm that knows Combustion sends its trade by truck (the camels and
    // pack oxen of the caravans are gone from the Industrial era on)
    const truck = this.hasTech(kid, 'combustion');
    const path = this._roadPath(a, b, Math.round(5000 * reach * reach), truck);
    if (!path) return null;
    const v = this.spawn('caravan', kid, path[0], path[1], { home: a.id, state: 'move', heading: Math.atan2(path[3] - path[1], path[2] - path[0]), model: truck ? 'truck' : null });
    if (!v) return null;
    v.cargo = { goods: 24 };
    if (truck) {
      v.role = 'caravan'; // (a truck on the caravan's trade run)
      v.anim.cargoType = 2;
    } else {
      const style = civ.cultureDef?.(a.culture)?.style || '';
      v.anim.cargoType = /dune/.test(style) || /dune/.test(a.culture || '') ? 2 : 0; // camels in the desert realms
      v.trail = [];
    }
    v.mission = { type: 'caravan', phase: 'out', from: a.id, to: b.id, partner: b.kingdom };
    v.voyage = { from: a.id, to: b.id, fromName: a.name, toName: b.name };
    this.setPath(v, path);
    this.totals.caravans++;
    return v;
  },

  // ------------------------------------------------------------------ highways
  // (round 45) The highways between towns (Civ modern.js _roadHwG) carry
  // cars and trucks between their two towns: every few seconds a realm
  // sends one onto each highway with room on it (two at a time, three on a
  // long one, one by night), from a street by one town's square out along
  // the highway's right-hand lanes to a street by the other's, where it
  // ends its trip. They have a limit of their own, outside the land limit
  // (round 44: no vehicle ever drove on a highway). The highways beside the
  // rail lines carry them too, where a run is long enough (_railHwRuns).
  _scheduleHighways(k) {
    const civ = this.game.civ;
    if (!civ || !this.hasTech(k.id, 'combustion')) return;
    const L = [...(civ.roadHighways?.(k.id) || []), ...this._railHwRuns(k)];
    if (!L.length) return;
    const on = new Map();
    let all = 0;
    for (const v of this.list) {
      if (!v.alive || v.hwTrip == null) continue;
      all++;
      on.set(v.hwTrip, (on.get(v.hwTrip) || 0) + 1);
    }
    const capAll = Math.max(6, Math.round((this.budget.land || 40) * 0.35));
    const hr = this.game.time.hour ?? 12;
    const night = hr < 5 || hr >= 23;
    for (const h of L) {
      if (all >= capAll) return;
      const room = night ? 1 : h.len > 26 ? 3 : 2;
      if ((on.get(h.id) || 0) >= room || this.rng() < 0.3) continue;
      if (this.requestHighwayTrip({ kingdom: k.id, hw: h, reverse: this.rng() < 0.5 })) all++;
    }
  },
  // The runs of highway beside realm k's rail lines (a deck at every point,
  // RH.MIN tiles or more) as highways to drive: their centre lines, and the
  // realm's towns nearest each end (none where both ends are one town's)
  _railHwRuns(k) {
    const civ = this.game.civ;
    const out = [];
    const segs = civ.railSegs?.() || [];
    const towns = k.villages.map((id) => civ.villages[id]).filter((v) => v?.alive);
    if (towns.length < 2) return out;
    const near = (x, z) => {
      let b = null,
        bd = 26 * 26;
      for (const v of towns) {
        const d = (v.cx - x) ** 2 + (v.cz - z) ** 2;
        if (d < bd) (bd = d), (b = v);
      }
      return b;
    };
    for (const s of segs) {
      if (s.kingdom !== k.id || !s.hw || !s.hy) continue;
      const P = s.pts,
        n = P.length >> 1;
      for (let i = 0; i < n; ) {
        if (!(s.hw[i] && Number.isFinite(s.hy[i]))) {
          i++;
          continue;
        }
        const Q = [];
        let j = i,
          len = 0;
        while (j < n && s.hw[j] && Number.isFinite(s.hy[j])) {
          const [x, z] = hwPoint(P, j);
          if (Q.length) len += Math.hypot(x - Q[Q.length - 2], z - Q[Q.length - 1]);
          Q.push(x, z);
          j++;
        }
        if (len >= RH.MIN) {
          const A = near(Q[0], Q[1]),
            B = near(Q[Q.length - 2], Q[Q.length - 1]);
          if (A && B && A !== B) out.push({ id: 'r' + Math.round(Q[0] * 4) + ':' + Math.round(Q[1] * 4), kingdom: k.id, a: A.id, b: B.id, pts: Float32Array.from(Q), len, rail: true });
        }
        i = j;
      }
    }
    return out;
  },
  requestHighwayTrip(o = {}) {
    const civ = this.game.civ;
    const h = o.hw;
    if (!h || !civ) return null;
    const A = civ.villages[o.reverse ? h.b : h.a],
      B = civ.villages[o.reverse ? h.a : h.b];
    if (!A?.alive || !B?.alive) return null;
    const truck = this.rng() < 0.4;
    const lane = truck ? RH.OUTER : this.rng() < 0.6 ? RH.INNER : RH.OUTER;
    const path = this._hwTripPath(h, A, B, !!o.reverse, lane);
    if (!path) return null;
    const v = this.spawn('oxcart', o.kingdom ?? A.kingdom, path[0], path[1], { home: A.id, state: 'move', heading: Math.atan2(path[3] - path[1], path[2] - path[0]), model: truck ? 'truck' : 'car' });
    if (!v) return null;
    v.hwTrip = h.id;
    if (truck) v.anim.cargoType = 2;
    v.mission = { type: 'drive', phase: 'out', from: A.id, to: B.id, highway: true };
    v.voyage = { from: A.id, to: B.id, fromName: A.name, toName: B.name };
    this.setPath(v, path);
    this.totals.hwTrips = (this.totals.hwTrips || 0) + 1;
    return v;
  },
  // The way from a street by A's square along highway h (run backwards when
  // rev) to a street by B's: the streets tile by tile, the highway along
  // its lane (lane tiles right of its centre line; nearer the centre where
  // it narrows at its ends)
  _hwTripPath(h, A, B, rev, lane) {
    const civ = this.game.civ;
    const w = this.world;
    const W = w.w;
    const lp = this._hwLanePts(h, rev, lane, 0, (h.pts.length >> 1) - 1);
    if (!lp) return null;
    const P = h.pts,
      n = P.length >> 1;
    const e0 = rev ? n - 1 : 0,
      e1 = rev ? 0 : n - 1;
    const t0 = Math.floor(P[e0 * 2 + 1]) * W + Math.floor(P[e0 * 2]),
      t1 = Math.floor(P[e1 * 2 + 1]) * W + Math.floor(P[e1 * 2]);
    const use = civ.use;
    const sq = civ.keepClear;
    const streets = (i) => (use[i] === USE.ROAD && !(sq && sq[i]) ? 1 : Infinity);
    // (a short way through each town's streets, or none: the trip starts or ends at the highway's end)
    const leg = (a, b) => {
      if (a === b) return [];
      const q = civPath(w, a % W, (a / W) | 0, b % W, (b / W) | 0, streets, 900, 1);
      return q && q[q.length - 1] === b ? q : null;
    };
    const [ax, az] = this._depot(A, B),
      [bx, bz] = this._depot(B, A);
    const sa = w.inBounds(ax, az) ? az * W + ax : t0,
      sb = w.inBounds(bx, bz) ? bz * W + bx : t1;
    const inA = leg(sa, t0);
    const outB = leg(t1, sb);
    const out = [];
    if (inA && inA.length) {
      out.push((sa % W) + 0.5, ((sa / W) | 0) + 0.5);
      for (let k = 0; k + 1 < inA.length; k++) out.push((inA[k] % W) + 0.5, ((inA[k] / W) | 0) + 0.5);
    }
    for (const v of lp) out.push(v);
    if (outB) for (const i of outB) out.push((i % W) + 0.5, ((i / W) | 0) + 0.5);
    return out.length >= 4 ? out : null;
  },
  // Highway h's lane points from centre point i0 to i1 (in its order, or
  // reversed when rev), lane to the right of the way driven
  _hwLanePts(h, rev, lane, i0, i1) {
    const F = roadHwFrame(h);
    const P = h.pts;
    const out = [];
    const s = rev ? -1 : 1;
    const a = rev ? Math.max(i0, i1) : Math.min(i0, i1),
      b = rev ? Math.min(i0, i1) : Math.max(i0, i1);
    for (let i = a; rev ? i >= b : i <= b; i += s) {
      // (the frame's normal is to the right of the highway's own way, the
      // side the street cars keep to: a car driving it backwards keeps the other side)
      const o = s * lane * F.wf[i] * F.M[i];
      out.push(P[i * 2] + F.Nx[i] * o, P[i * 2 + 1] + F.Nz[i] * o);
    }
    return out.length >= 4 ? out : null;
  },
  // A truck's route (tiles q after start) as points, its stretches along a
  // highway between towns (three tiles or more of its road) along the
  // highway's right-hand outer lane; null when it runs on none
  _hwSplice(start, q) {
    const civ = this.game.civ;
    if (!civ?.roadHwAt || !civ.roadHw?.length) return null;
    const W = this.world.w;
    const T = [start, ...q];
    const out = [];
    let any = false;
    for (let k = 0; k < T.length; ) {
      const a = civ.roadHwAt(T[k]);
      let j = k;
      if (a) while (j + 1 < T.length && civ.roadHwAt(T[j + 1])?.h === a.h) j++;
      if (a && j - k >= 2) {
        const b = civ.roadHwAt(T[j]);
        const rev = b.i < a.i;
        const lp = this._hwLanePts(a.h, rev, RH.OUTER, a.i, b.i);
        if (lp) {
          for (const v of lp) out.push(v);
          any = true;
          k = j + 1;
          continue;
        }
      }
      out.push((T[k] % W) + 0.5, ((T[k] / W) | 0) + 0.5);
      k++;
    }
    return any ? out : null;
  },

  // How much further apart towns lie than on a Medium map (1 there; Civ
  // spreads a big map's villages wider).
  _landReach() {
    return this.game.civ?._villageSpread?.() ?? 1;
  },

  // ------------------------------------------------------------------ roads
  _door(v) {
    const h = v.hall;
    if (h && h.alive !== false && h.doorX != null) return [Math.floor(h.doorX), Math.floor(h.doorZ)];
    return [Math.floor(v.cx), Math.floor(v.cz)];
  },
  // (round 31) Where a road vehicle starts and ends its run in a town: the
  // street tile nearest the hall door that is off the square and the parade
  // pad (a truck set out from the hall door and crossed the paved square
  // among the people), refreshed now and then; the door with no such street.
  // (round 37) toward: the other town of the run; the street is then picked
  // on the side of the square that faces it (one of eight ways, each kept),
  // so a cart bound east no longer sets out west of the square and crosses it
  _depot(v, toward = null) {
    const now = this.game.time.total;
    let oct = -1,
      ux = 0,
      uz = 0;
    if (toward && Number.isFinite(toward.cx) && Number.isFinite(v.cx)) {
      const a = Math.atan2(toward.cz - v.cz, toward.cx - v.cx);
      oct = ((Math.round(a / (Math.PI / 4)) % 8) + 8) % 8;
      ux = Math.cos((oct * Math.PI) / 4);
      uz = Math.sin((oct * Math.PI) / 4);
    }
    const cache = (v._depots ||= {});
    const c = oct < 0 ? (v._depot ? { p: v._depot, t: v._depotT } : null) : cache[oct];
    if (c && now - c.t < 30) return c.p;
    const civ = this.game.civ;
    const w = this.world;
    const use = civ.use;
    const [dx0, dz0] = this._door(v);
    const sq = this._squareTest?.(v);
    // (round 37) on a street that leads on away from the square, not on a
    // stub whose only way on is across it (an ox cart cut over the lawn)
    const off = (x, z) => w.inBounds(x, z) && use[z * w.w + x] === USE.ROAD && !(sq && sq(x, z));
    let best = null,
      bd = Infinity;
    for (let dz = -9; dz <= 9; dz++)
      for (let dx = -9; dx <= 9; dx++) {
        const x = dx0 + dx,
          z = dz0 + dz;
        if (!off(x, z)) continue;
        const d = dx * dx + dz * dz + (off(x + 1, z) || off(x - 1, z) || off(x, z + 1) || off(x, z - 1) ? 0 : 60) - 6 * (dx * ux + dz * uz);
        if (d < bd) (bd = d), (best = [x, z]);
      }
    const at = best || [dx0, dz0];
    if (oct < 0) {
      v._depot = at;
      v._depotT = now;
    } else cache[oct] = { p: at, t: now };
    return at;
  },
  // Road-loving route between two villages (tile centres), cached a while.
  // motor (round 31): a truck or a car keeps to the laid roads. A short gap
  // in them (an intercity road broken by a plot, the stretch between the
  // town's streets and the road out) is closed with a few tiles of new road,
  // laid where the vehicle will drive; a run that would cross open country
  // is not made (a truck crossed open grass with no road anywhere).
  _roadPath(a, b, maxNodes = ROAD_NODES, motor = false) {
    const civ = this.game.civ;
    const w = this.world;
    if (!civ._roadCost) return null;
    if (a.landId != null && b.landId != null && a.landId !== b.landId) return null;
    this._rp = this._rp || new Map();
    const key = a.id + '>' + b.id + (motor ? 'm' : '');
    const now = this.game.time.total;
    const c = this._rp.get(key);
    if (c && (c.path ? now - c.t < 120 && (c.fv === civ.fieldVersion || now - c.t < 20) : now - c.t < 240)) return c.path;
    // the way back is the way there, reversed
    const rc = this._rp.get(b.id + '>' + a.id + (motor ? 'm' : ''));
    if (rc && rc.path && now - rc.t < 120) return reversePath(rc.path);
    // one long road search per tick at most
    if (this._roadBudget <= 0) return null;
    this._roadBudget--;
    // (round 37) an ox cart sets out from (and draws up at) the street
    // beside the square too, as a truck does: carts left from the hall door
    // and crossed the paved square at a trot among the people (24 of 67
    // samples of carts on a haul were on a village square)
    const [sx, sy] = this._depot(a, b),
      [gx, gy] = this._depot(b, a);
    if (!w.inBounds(sx, sy) || !w.inBounds(gx, gy)) return null;
    // first along the laid roads only (cheap: few tiles), then across country
    const use = civ.use;
    // (every town's paving on the way: a truck crosses none it can drive round)
    const kc = this._paveMask ? this._paveMask() : civ.keepClear;
    const base = civ._roadCost();
    const nearEnds = (i) => {
      const x = i % w.w,
        y = (i / w.w) | 0;
      return Math.abs(x - sx) + Math.abs(y - sy) <= 3 || Math.abs(x - gx) + Math.abs(y - gy) <= 3;
    };
    // (a town's square and parade pad only where there is no other way:
    // round 37, closed on the first search, and open at a hundred road tiles
    // a tile on a second only when the first finds no way round; the
    // streets beside it, inside the paving round the hall door, a little
    // dear; the open ground by either end dear, so a cart keeps to the
    // streets out of town instead of cutting over the lawns beside them)
    let SQ = Infinity;
    const sqr = civ.keepClear?.length === use?.length ? civ.keepClear : null;
    const street = (i) => (sqr && sqr[i] ? SQ : kc && kc[i] ? 3 : 0.4);
    const roadsOnly = use
      ? (i) => {
          if (use[i] === USE.ROAD) return street(i);
          if (!nearEnds(i)) return Infinity;
          const c = base(i);
          return c === Infinity ? c : c + 12 + (kc && kc[i] ? SQ : 0);
        }
      : null;
    const reaches = (q) => {
      if (!q || !q.length) return false;
      const last = q[q.length - 1];
      return Math.hypot((last % w.w) - gx, ((last / w.w) | 0) - gy) <= (motor ? 1.5 : 3);
    };
    let p = null;
    if (motor && use) {
      // the laid roads, the open ground very dear (a step off the road costs
      // as much as thirty along it) but not closed, so a diagonal run of a
      // surveyed road (its tiles meet at the corners) is followed, and a
      // short gap in the roads is found and closed with new road; a route
      // needing more than a few tiles of new road is not driven
      const motorCost = (i) => {
        if (use[i] === USE.ROAD) return street(i);
        const c = base(i);
        if (c === Infinity) return c;
        return use[i] === USE.FREE ? c + 12 : 60;
      };
      // (5000 nodes: a realm's road network and a little round it; a pair
      // with no road between them is refused, and remembered a while)
      let q = civPath(w, sx, sy, gx, gy, motorCost, 5000, 0.4);
      if (!reaches(q) && sqr) {
        SQ = 40;
        q = civPath(w, sx, sy, gx, gy, motorCost, 5000, 0.4);
      }
      const open = (r) => r.some((i) => use[i] !== USE.ROAD && !nearEnds(i));
      if (reaches(q) && this._closeGaps(q, sy * w.w + sx)) {
        p = q;
        // (the new road was laid in straight runs: the way along it)
        if (open(q)) {
          const r = civPath(w, sx, sy, gx, gy, motorCost, 5000, 0.4);
          if (reaches(r) && !open(r)) p = r;
        }
      }
    } else {
      p = roadsOnly ? civPath(w, sx, sy, gx, gy, roadsOnly, 9000, 0.4) : null;
      if (!reaches(p) && roadsOnly && sqr) {
        SQ = 40;
        p = civPath(w, sx, sy, gx, gy, roadsOnly, 9000, 0.4);
      }
      if (!reaches(p)) p = null;
      // (round 37) the few open tiles it crosses by either end (between the
      // street beside the square and the road out) are laid as road, where
      // they may be, as a truck's are: carts cut over the lawn there
      else this._closeGaps(p, sy * w.w + sx);
    }
    // (across country, round 37: round a town's square and the paving by its
    // hall door too, as on the roads; carts took the straight line over them)
    const country = (i) => {
      const c = base(i);
      return c === Infinity ? c : c + (sqr && sqr[i] ? 40 : kc && kc[i] ? 3 : 0);
    };
    if (!p && !motor && Math.hypot(gx - sx, gy - sy) < maxNodes / 60) p = civPath(w, sx, sy, gx, gy, country, maxNodes, 0.75);
    let path = null;
    if (p && p.length > 3 && reaches(p)) {
      // (round 45) a stretch along a highway between towns follows its lanes
      path = motor ? this._hwSplice(sy * w.w + sx, p) : null;
      if (!path) {
        path = [sx + 0.5, sy + 0.5];
        for (const i of p) path.push((i % w.w) + 0.5, ((i / w.w) | 0) + 0.5);
      }
      // (a street route is followed tile by tile: rounding its corners cut
      // them across the lawns; a country track is still smoothed)
      if (!motor) path = chaikin(path);
    }
    this._rp.set(key, { path, t: now, fv: civ.fieldVersion });
    if (this._rp.size > 200) this._rp.delete(this._rp.keys().next().value);
    return path;
  },
  // Lay new road over the open tiles of route q (tile indices) where they
  // are few, as straight runs (Civ._straightPath); false (nothing laid) when
  // there are too many or one of them may not take a road.
  _closeGaps(q, start) {
    const civ = this.game.civ;
    const w = this.world;
    const use = civ.use;
    const gap = [];
    for (const i of q) if (use[i] !== USE.ROAD) gap.push(i);
    if (!gap.length) return true;
    if (gap.length > GAP_MAX) return false;
    const lay = [];
    let run = [];
    const flush = (end) => {
      if (!run.length) return;
      if (end != null) run.push(end);
      for (const i of civ._straightPath ? civ._straightPath(run) : run) if (use[i] !== USE.ROAD) lay.push(i);
      run = [];
    };
    let prev = start;
    for (const i of q) {
      if (use[i] === USE.ROAD) {
        flush(i);
        prev = i;
        continue;
      }
      if (!run.length && prev != null) run.push(prev);
      run.push(i);
    }
    flush(null);
    if (lay.length > GAP_MAX * 2) return false;
    for (const i of lay) {
      if (use[i] !== USE.FREE || civ.keepClear?.[i] || civ.railMask?.[i] || civ.airZone?.[i]) return false;
      if (civ._roadOK && !civ._roadOK(i % w.w, (i / w.w) | 0)) return false;
    }
    for (const i of lay) civ.layRoad(null, i);
    civ.fieldVersion = (civ.fieldVersion || 0) + 1;
    this.totals.roadsLaid = (this.totals.roadsLaid || 0) + lay.length;
    return true;
  },

  // ------------------------------------------------------------------ scheduler
  _scheduleLand(k) {
    const kid = k.id;
    const civ = this.game.civ;
    const t = this._kt(kid);
    const now = this.game.time.total;
    // ox carts: surplus goes to the capital, or to the realm's neediest town
    if (this.auto.carts && this.hasTech(kid, 'wheel') && k.villages.length >= 2 && now - t.cart > 9) {
      t.cart = now;
      if (this.count(kid, 'oxcart') < this.cap(kid, 'oxcart') && this.landRoom(this.cartModel(kid) || 'oxcart')) this._sendCart(k);
    }
    // (round 45) cars and trucks between the towns of a highway, on it
    if (now - (t.hwTrip ?? -1e9) > 3) {
      t.hwTrip = now;
      this._scheduleHighways(k);
    }
    // caravans to a neighbour at peace
    if (this.auto.caravans && this.hasTech(kid, 'banking') && now - t.caravan > 24) {
      t.caravan = now;
      if (this.count(kid, 'caravan') < this.cap(kid, 'caravan') && this.landRoom('caravan')) this._sendCaravan(k);
    }
    // Combustion: the realm's last ox carts and caravans are retired (trucks
    // and freight trains carry its goods now): one standing at a stop, or out
    // of sight, goes at once; one on the road in view at its next stop
    if (this.hasTech(kid, 'combustion') && now - (t.retire ?? -999) > 4) {
      t.retire = now;
      const cam = this.game.cameraRig?.cur;
      for (const v of this.list) {
        if (!v.alive || v.kingdom !== kid || !this._retired(v)) continue;
        // (and any still about a year on: a long road, or a stuck one)
        if (v._retT == null) v._retT = now;
        if (v.state === 'rest' || now - v._retT > 30 || !cam || Math.max(Math.abs(v.x - cam.x), Math.abs(v.z - cam.z)) > Math.max(50, cam.dist * 1.8 + 24)) this._retireNow(v);
      }
    }
    void civ;
  },
  // An ox cart or a caravan of a realm that knows Combustion
  _retired(v) {
    return (v.kind === 'oxcart' || v.kind === 'caravan') && !v.keep && this.hasTech(v.kingdom, 'combustion');
  },
  _retireNow(v) {
    // a caravan on its way home brings its takings with it
    const m = v.mission;
    if (v.kind === 'caravan' && m?.phase === 'home') {
      const home = this.game.civ?.villages?.[m.from];
      if (home?.alive) home.gold = (home.gold || 0) + 10 * (this.game.civ.techMod?.(v.kingdom, 'gold') ?? 1) * 0.67;
    }
    this.remove(v, 'retired');
  },

  // Ox carts even out a realm's stores. Food goes by need: from the town with
  // most to eat per head to the one with least (hungry towns first). Wood,
  // stone and ore go from the fullest store (relative to what a town can keep)
  // to the emptiest, the capital first: late in the game towns spend those on
  // arms and great works and rarely sit above a fixed mark, yet one is always
  // richer than another.
  _sendCart(k) {
    const civ = this.game.civ;
    const vs = k.villages.map((id) => civ.villages[id]).filter((v) => v?.alive);
    if (vs.length < 2) return;
    const cap = civ.villages[k.capital];
    const capOf = (v, r) => (r === 'wood' ? v.woodCap || 120 : r === 'stone' ? v.stoneCap || 100 : 60);
    const fill = (v, r) => (v[r] || 0) / Math.max(1, capOf(v, r));
    const perHead = (v) => (v.food || 0) / Math.max(4, v.pop || 0);
    let best = null,
      bs = 0;
    for (const from of vs) {
      for (const to of vs) {
        if (to === from || to.landId !== from.landId) continue;
        // towns linked by rail send their goods by train (civ._railTrains)
        if (civ.railBetween?.(from.id, to.id)) continue;
        const d = this.dist(to.cx, to.cz, from.cx, from.cz);
        if (d < 8 || d > 110) continue;
        // food: days of bread per mouth, the hungry and the low first
        const reserve = (from.pop || 0) * 3 + 25;
        if ((from.food || 0) > reserve + 10) {
          const ph = perHead(from),
            pt = perHead(to);
          let need = (ph - pt) / Math.max(1, ph);
          if (to.starving) need += 0.8;
          if ((to.food || 0) < (to.pop || 0) * 2.5 + 6) need += 0.4;
          if ((to.food || 0) > (to.foodCap || 200) * 0.85) need -= 1;
          const sc = need * 1.2 - d * 0.002 + this.rng() * 0.08;
          if (need > 0.3 && sc > bs) {
            bs = sc;
            best = { from, to, r: 'food', amt: Math.min(30, ((from.food || 0) - reserve) * 0.5, Math.max(8, ((from.foodCap || 200) - (to.food || 0)) * 0.5)) };
          }
        }
        for (const r of ['wood', 'stone', 'ore']) {
          if ((from[r] || 0) < 18) continue;
          const gap = fill(from, r) - fill(to, r) + (to === cap ? 0.15 : 0);
          if (gap < 0.22) continue;
          const sc = gap - d * 0.002 + this.rng() * 0.08;
          if (sc > bs) {
            bs = sc;
            best = { from, to, r, amt: Math.min(24, (from[r] || 0) * 0.4, gap * 0.5 * capOf(to, r)) };
          }
        }
      }
    }
    if (!best) return;
    const amt = Math.floor(best.amt);
    if (amt < 4) return;
    this.requestCart({ kingdom: k.id, from: best.from.id, to: best.to.id, cargo: { [best.r]: amt } });
  },

  _sendCaravan(k) {
    const civ = this.game.civ;
    const reach = this._landReach();
    let best = null,
      bd = Infinity;
    for (const o of civ.kingdoms) {
      if (!o.alive || o.id === k.id || this.atWar(o.id, k.id)) continue;
      const r = civ.relations?.get?.(k.id < o.id ? k.id * 4096 + o.id : o.id * 4096 + k.id);
      if (r && !r.ally && (r.opinion ?? 0) < -10) continue;
      for (const va of k.villages) {
        const a = civ.villages[va];
        if (!a?.alive) continue;
        for (const vb of o.villages) {
          const b = civ.villages[vb];
          if (!b?.alive || b.landId !== a.landId) continue;
          const d = this.dist(a.cx, a.cz, b.cx, b.cz) - (r?.ally ? 20 : 0);
          if (d < bd && d < 120 * reach) {
            bd = d;
            best = { a, b };
          }
        }
      }
    }
    if (best) this.requestCaravan({ kingdom: k.id, from: best.a.id, to: best.b.id });
  },

  // ------------------------------------------------------------------ motion
  _landTick(v, step) {
    const a = v.anim;
    const mt = v.mission?.type;
    if (mt === 'train' && v._lineP !== undefined) {
      this._trainResnap(v);
      if (!v.alive) return;
    }
    if (v.def.siege && mt !== 'drive' && mt !== 'park' && mt !== 'rounds' && v.state !== 'parked') this._siegeMove(v, step);
    else if (v.state === 'move' && v.path) {
      v.settleH = null;
      if (v.mission?.town) {
        this._townDriveCheck(v, step);
        if (!v.alive || v.state !== 'move' || !v.path) return;
      }
      // (round 25) a vehicle updated every second or fourth tick (far from
      // the camera, see Fleet.tick) covers the time in tick-sized strides, so
      // it keeps its pace along a winding road instead of stopping at each
      // waypoint
      const n = step > 0.3 ? Math.min(8, Math.ceil(step / 0.27)) : 1;
      for (let k = 0; k < n && v.path; k++) this._follow(v, step / n, v.def.speed);
      if (v.path == null) this._landArrive(v);
    } else if (v.state === 'work') {
      // (round 33: a town's own bus, van or garbage truck at a stop, town.js)
      if (v.mission?.town) this._townWork(v, step);
      else this._serviceWork(v, step);
    } else if (v.state === 'rest') {
      if (v.stateT > 3) {
        if ((v.mission?.phase === 'home' || v.mission?.type === 'train') && v.path) v.state = 'move';
        else if (v.keep) this._findWork(v);
        else this._ended(v, 'arrived');
      }
    } else if (v.state === 'parked') {
      v.speed = 0;
      // (round 23) squaring up to its parking line (see _settleTo)
      if (v.settleH != null) {
        v.heading = turnTo(v.heading, v.settleH, step * 2.5);
        if (Math.abs(Math.sin((v.heading - v.settleH) / 2)) < 0.01) v.settleH = null;
      }
      // an ambulance or a fire engine on standby goes back in after a while
      if (v.standby != null && this.game.time.total > v.standby) return this._ended(v, 'back at the station');
      // a train with no railway looks again for one now and then
      if (v.def.rail && v.stateT > 6) {
        v.stateT = 0;
        if (this._railJoin(v)) v.state = 'move';
      }
    }
    if (!v.alive) return;
    a.wheel -= (v.speed * step) / 0.2;
    a.walk += v.speed * step * 5;
    if (v.trail) {
      const L = v.trail;
      const lx = L.length ? L[L.length - 2] : null,
        lz = L.length ? L[L.length - 1] : null;
      if (lx == null || Math.hypot(v.x - lx, v.z - lz) > 0.25) {
        L.push(v.x, v.z);
        if (L.length > 40) L.splice(0, 2);
      }
    }
    // raiders fall on carts and caravans of an enemy realm
    // (round 25: only a vehicle of a realm at war looks for raiders; see
    // Fleet.tick's _warAny)
    // (round 27: never an ambulance or a fire engine on its call; a third of
    // the ambulances, sent to the wounded of a war, were taken by raiders)
    // (round 29: nor a train, a maglev, a tram, a bus or a tractor, on
    // their own rails and streets; and a truck or a car only away from its
    // own realm's land: by Year 600 raiders had taken 40 trains, 108 buses
    // and 146 trucks)
    if (!v.def.siege && !SERVICE_KINDS.has(v.kind) && !RAID_SPARED.has(v.kind) && (v.raidT = (v.raidT || 0) - step) <= 0 && (v.raidT = 1) && (!this._warAny || this._warAny[v.kingdom]) && !(ROAD_OWN.has(v.kind) && this._ownGround(v))) {
      const U = this.game.units;
      const foe = U?.nearest?.(v.x, v.z, 1.3, (o) => o.alive && o.species === 'human' && o.job === 'soldier' && this.atWar(o.kingdom, v.kingdom));
      if (foe) {
        const civ = this.game.civ;
        const rv = civ?.villages?.[foe.village];
        if (rv?.alive && v.cargo) for (const [r, n] of Object.entries(v.cargo)) if (typeof rv[r] === 'number') rv[r] += n;
        this.lose(v, 'raided', { id: foe.id, kind: 'soldier', kingdom: foe.kingdom });
      }
    }
  },

  // (round 31) A land vehicle done with its trip goes out of service: marked
  // as arrived (v.endedTrip, v.endedWhy, 'fleet:ended'), never as lost.
  _ended(v, why = 'arrived') {
    if (!v.alive) return;
    this.remove(v, why);
    this.game.events.emit('fleet:ended', { vehicle: v, id: v.id, kind: v.kind, model: v.model, kingdom: v.kingdom, why, x: v.x, z: v.z });
  },

  // On its own realm's land (a truck there is under the realm's protection)
  _ownGround(v) {
    const w = this.world;
    const tx = Math.floor(v.x),
      ty = Math.floor(v.z);
    if (tx < 0 || ty < 0 || tx >= w.w || ty >= w.h) return false;
    return w.owner[ty * w.w + tx] === v.kingdom;
  },

  // (round 23) A vehicle that has stopped squares up to its parking line
  // (heading h, or the opposite way if that is nearer) over the next moment
  // instead of snapping round in one frame.
  _settleTo(v, h) {
    let d = h - v.heading;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    if (!v.def.siege && d > Math.PI / 2) h -= Math.PI;
    else if (!v.def.siege && d < -Math.PI / 2) h += Math.PI;
    v.settleH = h;
  },

  // Follow v.path at speed (faster on roads, slower uphill).
  _follow(v, step, speed) {
    const P = v.path;
    const w = this.world;
    let tx = P[v.pi],
      tz = P[v.pi + 1];
    let d = Math.hypot(tx - v.x, tz - v.z);
    // (round 23: a waypoint already left behind the vehicle's nose is passed
    // too, so it never loops back round a corner it cut)
    const hc = Math.cos(v.heading),
      hs = Math.sin(v.heading);
    while ((d < 0.35 || (!v.def.rail && d < 0.9 && (tx - v.x) * hc + (tz - v.z) * hs < 0 && v.speed > 0.2)) && v.pi < P.length - 2) {
      v.pi += 2;
      tx = P[v.pi];
      tz = P[v.pi + 1];
      d = Math.hypot(tx - v.x, tz - v.z);
    }
    if (v.pi >= P.length - 2 && d < 0.3) {
      if (v.def.rail) v.donePath = P; // (its cars stay on the rails while it stands)
      v.path = null;
      v.speed = 0;
      return true;
    }
    const want = Math.atan2(tz - v.z, tx - v.x);
    let diff = want - v.heading;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    v.heading += Math.max(-v.def.turn * step, Math.min(v.def.turn * step, diff));
    const ti = w.idx(w.clampTx(Math.floor(v.x)), w.clampTy(Math.floor(v.z)));
    const road = w.type[ti] === TILE.ROAD ? 1.35 : 1;
    const slope = Math.min(0.5, w.slopeAt(Math.floor(v.x), Math.floor(v.z)) * 0.35);
    // (round 23) the vehicle goes where its nose points, give or take a
    // little: it slows right down to swing round a sharp corner instead of
    // sliding sideways round it with its body still facing the old way
    let left = want - v.heading;
    while (left > Math.PI) left -= Math.PI * 2;
    while (left < -Math.PI) left += Math.PI * 2;
    const al = Math.cos(left);
    const target = speed * road * (1 - slope) * (v.def.rail ? (Math.abs(diff) > 1.2 ? 0.4 : 1) : al > 0.94 ? 1 : Math.max(0.32, al));
    v.speed += (target - v.speed) * Math.min(1, step * (target < v.speed ? 6 : 3));
    const s = Math.min(d, v.speed * step);
    // (a train keeps exactly to its rails)
    const md = v.def.rail ? want : v.heading + Math.max(-0.3, Math.min(0.3, left));
    v.x += Math.cos(md) * s;
    v.z += Math.sin(md) * s;
    return false;
  },

  _landArrive(v) {
    const civ = this.game.civ;
    const m = v.mission;
    if (!m) return this.remove(v);
    if (m.town) return this._townArrive(v);
    // a gift of the gods' train runs its line back and forth
    if (m.type === 'train' && v.keep) return this._trainShuttle(v, m);
    if (m.type === 'park') {
      v.state = 'parked';
      v.speed = 0;
      if (v.parkHeading != null) this._settleTo(v, v.parkHeading);
      // armour at its barracks: garaged inside (FleetRenderer skips it)
      if (v.def.siege && v.parkAt != null) v.garaged = true;
      return;
    }
    if (m.type === 'rounds') {
      v.state = 'work';
      v.stateT = 0;
      v.speed = 0;
      return;
    }
    if (m.phase === 'home') {
      if ((m.type === 'fire' || m.type === 'medic') && v.base) return this._standBy(v);
      if (m.type === 'train' && this._trainAgain(v, m)) return;
      if (v.role === 'caravan') {
        const home = civ.villages[m.from];
        if (home?.alive) home.gold = (home.gold || 0) + 10 * (civ.techMod?.(v.kingdom, 'gold') ?? 1) * 0.67;
      }
      v.state = 'rest';
      v.stateT = 0;
      v.mission = null;
      return;
    }
    const to = civ.villages[m.to];
    if (m.type === 'train') return this._trainArrive(v, m, to);
    if (m.type === 'drive') return v.keep ? this._findWork(v) : this._ended(v, 'arrived');
    if (v.role === 'service' && this._serviceArrive(v)) return;
    if (v.role === 'oxcart') {
      if (to?.alive && v.cargo) for (const [r, n] of Object.entries(v.cargo)) to[r] = (to[r] || 0) + n;
      this.game.events.emit('fleet:delivered', { vehicle: v, kind: v.kind, kingdom: v.kingdom, from: m.from, to: m.to, cargo: v.cargo });
      v.cargo = null;
      if (this._retired(v)) return this.remove(v, 'retired');
      // trundle home empty
      m.phase = 'home';
      const back = civ.villages[m.from];
      const p = back?.alive ? this._roadPath(to, back, ROAD_NODES, v.model === 'truck' || v.model === 'car') : null;
      if (p) {
        this.setPath(v, p);
        v.state = 'rest';
        v.stateT = 0;
      } else this.remove(v);
      return;
    }
    if (v.role === 'caravan') {
      if (to?.alive) {
        to.gold = (to.gold || 0) + 8;
        const r = civ.rel?.(v.kingdom, to.kingdom);
        if (r && !r.war) r.opinion = Math.min(100, (r.opinion || 0) + 3);
      }
      this.game.events.emit('fleet:delivered', { vehicle: v, kind: v.kind, kingdom: v.kingdom, from: m.from, to: m.to, cargo: v.cargo });
      const kp = this.kname(v.kingdom);
      if (to) this.history(`A caravan of ${kp} trades in ${to.name}`, 'info', { x: to.cx, z: to.cz });
      v.cargo = { gold: 10 };
      m.phase = 'home';
      if (this._retired(v)) return this._retireNow(v);
      const back = civ.villages[m.from];
      const p = back?.alive && to ? this._roadPath(to, back, 5000, v.model === 'truck') : null;
      if (p) {
        this.setPath(v, p);
        v.state = 'rest';
        v.stateT = 0;
      } else this.remove(v);
    }
  },

  // Armour in peace: to the yard of its realm's nearest barracks (the town
  // hall's square when there is none), parked side by side in front of it
  // until an army calls it out. Four to a yard; more are laid up.
  _parkEngine(v) {
    const civ = this.game.civ;
    const k = this.kingdom(v.kingdom);
    if (!k || !civ) return this.remove(v);
    let best = null,
      bd = Infinity;
    for (const vid of k.villages || []) {
      const t = civ.villages[vid];
      if (!t?.alive) continue;
      const bk = (t.buildings || []).find((b) => b.alive && !b.constructing && b.type === 'barracks');
      // (garaged in a barracks only: parked at a hall door, a peacetime tank
      // stood at the edge of the main plaza; a realm with no barracks lays
      // its armour up)
      const base = bk;
      if (!base) continue;
      const d = this.dist(base.x, base.z, v.x, v.z);
      if (d < bd) (bd = d), (best = { t, b: base });
    }
    if (!best) return this.remove(v);
    // a realm in peace keeps a small standing armour park (2, plus one for
    // every three towns); the rest are laid up for good
    let kept = 0;
    for (const o of this.list) if (o.alive && o !== v && o.parkAt != null && o.kingdom === v.kingdom) kept++;
    if (kept >= 2 + Math.floor((k.villages?.length || 0) / 3)) return this.remove(v);
    const b = best.b;
    let slot = 0;
    for (const o of this.list) if (o.alive && o !== v && o.parkAt === b.id) slot++;
    if (slot >= 4) return this.remove(v);
    const door = { x: b.doorX ?? b.x, z: b.doorZ ?? b.z };
    let ux = door.x - b.x,
      uz = door.z - b.z;
    const L = Math.hypot(ux, uz) || 1;
    ux /= L;
    uz /= L;
    // (round 22: a tank and a gun stood out on a lawn in a Future block in
    // peacetime; now they drive up to the barracks door and are garaged
    // inside it, out of sight, until an army calls them out)
    const off = (slot - 1.5) * 0.12;
    const px = door.x + ux * 0.3 - uz * off,
      pz = door.z + uz * 0.3 + ux * off;
    const path = this._streetPath?.(v.x, v.z, px, pz, 4000) || [v.x, v.z, px, pz];
    v.parkAt = b.id;
    v.army = null;
    v.siegeTarget = null;
    v.abandon = 0;
    v.parkHeading = Math.atan2(uz, ux);
    v.mission = { type: 'park', phase: 'out', from: best.t.id, to: best.t.id };
    v.voyage = { from: best.t.id, to: best.t.id, fromName: best.t.name, toName: best.t.name };
    v.state = 'move';
    this.setPath(v, path);
  },

  // ------------------------------------------------------------------ siege
  _siegeTick(dt) {
    const civ = this.game.civ;
    this._siege = this._siege || new Map(); // army id -> [engines]
    this._trail = this._trail || new Map();
    const alive = new Set();
    for (const army of civ.armies || []) {
      alive.add(army.id);
      if (!this.auto.siege || army.dead || army.state === 'gather' || !army.units?.size) continue;
      if (!this.hasTech(army.kingdom, 'siegecraft')) continue;
      if (this._siege.has(army.id)) continue;
      if ((army.size0 || army.units.size) < 6 || !this.landRoom('tank')) continue;
      const bearer = this.game.units?.byId?.get(army.bearer);
      const c = bearer || civ._armyCentre?.(army);
      if (!c) continue;
      const list = [];
      for (const kind of ['ram', 'catapult']) {
        // Gunpowder: cannon replace catapults; Battleships: tanks and artillery
        // armour parked in a barracks yard nearby rolls out first
        const model = this.siegeModel(army.kingdom, kind);
        let v = model ? this.list.find((o) => o.alive && o.kingdom === army.kingdom && o.kind === model && o.mission?.type === 'park' && this.dist(o.x, o.z, c.x, c.z) < 60) : null;
        if (v) {
          v.state = 'siege';
          v.path = null;
          v.parkAt = null;
          v.garaged = false;
        } else v = this.spawn(kind, army.kingdom, c.x - 1 - list.length, c.z - 1, { state: 'siege', home: army.home, model });
        if (!v) continue;
        v.army = army.id;
        v.ti = 0;
        v.mission = { type: 'siege', phase: 'out' };
        const tv = civ.villages[army.target];
        v.voyage = { from: army.home, to: army.target, fromName: civ.villages[army.home]?.name, toName: tv?.name };
        list.push(v);
      }
      this._siege.set(army.id, list);
      this._trail.set(army.id, [c.x, c.z]);
    }
    for (const [id, list] of this._siege) {
      if (alive.has(id)) continue;
      // the army is gone: modern armour and guns drive to the barracks yard;
      // older engines are left behind and broken up
      for (const v of list) {
        if (!v.alive || v.mission?.type === 'park') continue;
        if (v.def.gun && v.kind !== 'cannon' && v.alive) {
          this._parkEngine(v);
          continue;
        }
        v.abandon = (v.abandon || 0) + dt;
        v.siegeTarget = null;
        if (v.abandon > 12) this.remove(v);
      }
      if (list.every((v) => !v.alive || v.mission?.type === 'park')) {
        this._siege.delete(id);
        this._trail.delete(id);
      }
    }
    // defenders hack at engines in reach
    const U = this.game.units;
    for (const list of this._siege.values())
      for (const v of list) {
        if (!v.alive) continue;
        const foes = U?.query?.(v.x, v.z, 1.2, (o) => o.alive && o.species === 'human' && o.job === 'soldier' && this.atWar(o.kingdom, v.kingdom)) || [];
        if (foes.length) this.hurt(v, foes.length * 5 * dt, 'battle', { kingdom: foes[0].kingdom });
      }
  },

  _siegeMove(v, step) {
    const civ = this.game.civ;
    const a = v.anim;
    const army = civ.armies?.find((x) => x.id === v.army);
    a.arm = Math.max(0, a.arm - step * 0.8);
    a.ram = Math.max(0, a.ram - step * 2.5);
    if (!army) {
      v.speed *= Math.exp(-step * 2);
      return;
    }
    // record the standard-bearer's march: the engines roll in its tracks
    const trail = this._trail.get(army.id);
    const bearer = this.game.units?.byId?.get(army.bearer);
    if (bearer && trail) {
      const lx = trail[trail.length - 2],
        lz = trail[trail.length - 1];
      if (Math.hypot(bearer.x - lx, bearer.z - lz) > 0.6) {
        trail.push(bearer.x, bearer.z);
        if (trail.length > 1200) {
          trail.splice(0, 200);
          v.ti = Math.max(0, v.ti - 200);
        }
      }
    }
    const target = civ.villages[army.target];
    // in the siege: find something to batter
    let b = null;
    // before the walls (the army's siege, or already in sight of the town on the march)
    const close = target?.alive && Math.hypot(target.cx - v.x, target.cz - v.z) < (target.radius || 9) + 14;
    if (target?.alive && (army.state === 'siege' || (army.state === 'march' && close))) {
      if ((v.pickT = (v.pickT || 0) - step) <= 0 || !v.siegeTarget?.alive) {
        v.pickT = 1.5;
        v.siegeTarget = this._siegePick(v, target);
      }
      b = v.siegeTarget;
    } else v.siegeTarget = null;
    const w = this.world;
    if (b) {
      const d = Math.hypot(b.x - v.x, b.z - v.z);
      const edge = Math.max(b.w, b.h) * 0.5;
      if (v.role === 'catapult') {
        if (this._battery(v, b, target, step)) return;
        // no battery to be had: shoot only from open ground fit for one
        if (d <= 10 && d >= 3.5 && this._batteryGround(v.x, v.z, target, true) >= 3) {
          v.speed *= Math.exp(-step * 3);
          v.heading = turnTo(v.heading, Math.atan2(b.z - v.z, b.x - v.x), step * 1.5);
          if ((v.fireT = (v.fireT ?? 1) - step) <= 0) {
            v.fireT = 4.5 + this.rng();
            this._launchStone(v, b);
          }
          return;
        }
      } else if (d <= edge + 0.9) {
        v.speed *= Math.exp(-step * 4);
        v.heading = turnTo(v.heading, Math.atan2(b.z - v.z, b.x - v.x), step * 1.5);
        if ((v.fireT = (v.fireT ?? 0.5) - step) <= 0) {
          v.fireT = 2.2;
          a.ram = 1;
          const mod = civ.techMod?.(v.kingdom, 'siege') ?? 1;
          civ.damageBuilding?.(b, Math.max(24 * mod, (b.maxHp || 100) * (BUILDING_TYPES[b.type]?.wall ? 0.2 : 0.12) * mod), 'siege');
          this._fx('debris', b.x, b.z, 0.6);
          this._fx('dust', v.x + Math.cos(v.heading) * 0.8, v.z + Math.sin(v.heading) * 0.8, 0.5);
          this._sfx('hit', b.x, b.z, 0.5);
          this._siegeBreach(v, b);
        }
        return;
      }
      // roll straight at it when the ground allows
      const want = Math.atan2(b.z - v.z, b.x - v.x);
      const nx = v.x + Math.cos(want) * 0.6,
        nz = v.z + Math.sin(want) * 0.6;
      if (w.isWalkable(Math.floor(nx), Math.floor(nz)) || w.building[w.idx(Math.floor(nx), Math.floor(nz))] >= 0) {
        v.heading = turnTo(v.heading, want, step * v.def.turn);
        v.speed += (v.def.speed - v.speed) * Math.min(1, step * 2);
        const sx = v.x + Math.cos(want) * v.speed * step,
          sz = v.z + Math.sin(want) * v.speed * step;
        if (w.isWalkable(Math.floor(sx), Math.floor(sz))) {
          v.x = sx;
          v.z = sz;
        }
        return;
      }
    }
    // otherwise follow the march, keeping behind the front ranks
    if (!trail || v.ti >= trail.length - 2) {
      v.speed *= Math.exp(-step * 2);
      return;
    }
    if (bearer && Math.hypot(bearer.x - v.x, bearer.z - v.z) < (v.role === 'ram' ? 2.5 : 4.5) && army.state !== 'siege') {
      v.speed *= Math.exp(-step * 2);
      return;
    }
    const tx = trail[v.ti],
      tz = trail[v.ti + 1];
    const d = Math.hypot(tx - v.x, tz - v.z);
    if (d < 0.4) {
      v.ti += 2;
      return;
    }
    const behind = (trail.length - v.ti) / 2;
    const want = Math.atan2(tz - v.z, tx - v.x);
    v.heading = turnTo(v.heading, want, step * v.def.turn);
    const tgt = v.def.speed * (behind > 24 ? 1.7 : behind > 10 ? 1.25 : 1);
    v.speed += (tgt - v.speed) * Math.min(1, step * 2);
    const s = Math.min(d, v.speed * step);
    v.x += Math.cos(want) * s;
    v.z += Math.sin(want) * s;
  },

  // A catapult works from a battery: open, level ground before the town it
  // besieges, a few houses' lengths from its nearest buildings (close enough
  // that town and engine share one view), off every field, and clear of any
  // house that is not the target's: never in its own realm's farms and
  // streets, nor in a third realm's. It rolls there, sets up facing the town
  // and shoots at what lies in range.
  // Returns false when no battery can be found (then the old way applies).
  _battery(v, b, village, step) {
    const w = this.world;
    if (!v.battery || v.battery.vid !== village.id || (v.batT = (v.batT ?? 0) - step) <= 0 || v.battery.stuck > 8) {
      v.batT = 14;
      // (a search that found nothing is remembered for a few seconds too: it
      // ran every tick for every engine before a town without room for one)
      v.battery = this._batterySite(v, village) || { none: true, vid: village.id, stuck: 0 };
      if (v.battery.none) v.batT = 4;
    }
    const bt = v.battery;
    if (!bt || bt.none) return false;
    const dx = bt.x - v.x,
      dz = bt.z - v.z;
    const d = Math.hypot(dx, dz);
    if (d > 0.6) {
      // roll out to the battery, steering round what stands in the way
      const want = Math.atan2(dz, dx);
      let moved = false;
      for (const off of [0, 0.5, -0.5, 1.0, -1.0, 1.6, -1.6]) {
        const a = want + off;
        const sp = Math.max(0.3, v.speed);
        const nx = v.x + Math.cos(a) * sp * step,
          nz = v.z + Math.sin(a) * sp * step;
        const lx = v.x + Math.cos(a) * 0.7,
          lz = v.z + Math.sin(a) * 0.7;
        if (!w.isWalkable(Math.floor(nx), Math.floor(nz)) || !w.isWalkable(Math.floor(lx), Math.floor(lz))) continue;
        // round houses, not through them (unless boxed in among them)
        if ((bt.stuck || 0) < 4 && w.building[w.idx(Math.floor(lx), Math.floor(lz))] >= 0) continue;
        v.heading = turnTo(v.heading, a, step * v.def.turn);
        v.speed += (v.def.speed - v.speed) * Math.min(1, step * 2);
        v.x = nx;
        v.z = nz;
        moved = true;
        break;
      }
      if (!moved) {
        v.speed *= Math.exp(-step * 3);
        bt.stuck = (bt.stuck || 0) + step;
      }
      return true;
    }
    // in battery: the chosen mark if it is in range, else the nearest
    // building of the town in range (walls first)
    v.speed *= Math.exp(-step * 3);
    const inRange = (o) => {
      const od = Math.hypot(o.x - v.x, o.z - v.z);
      return od <= BATTERY_RANGE && od >= 3.5;
    };
    let tgt = b && b.alive && b.village === village.id && inRange(b) ? b : null;
    if (!tgt) {
      let bs = Infinity;
      for (const o of village.buildings || []) {
        if (!o.alive || o.constructing || !inRange(o)) continue;
        const sc = Math.hypot(o.x - v.x, o.z - v.z) - (BUILDING_TYPES[o.type]?.wall ? 3 : 0);
        if (sc < bs) {
          bs = sc;
          tgt = o;
        }
      }
      if (tgt) v.siegeTarget = tgt;
    }
    if (!tgt) {
      v.batT = Math.min(v.batT, 1); // nothing in reach any more: find a closer battery
      return true;
    }
    v.heading = turnTo(v.heading, Math.atan2(tgt.z - v.z, tgt.x - v.x), step * 1.5);
    if ((v.fireT = (v.fireT ?? 1) - step) <= 0) {
      v.fireT = 4.5 + this.rng();
      this._launchStone(v, tgt);
    }
    return true;
  },

  // The best battery before a town: candidates on rings round it, kept when
  // the town's nearest building lies 4-7 tiles off and the ground is about
  // level with it (relaxed once if none is found), scored for the roll
  // there, a throw of about five tiles, level ground, and not sitting on the
  // attacker's own land.
  _batterySite(v, village) {
    const B = (village.buildings || []).filter((o) => o.alive);
    if (!B.length) return null;
    const w = this.world;
    const cx = village.cx,
      cz = village.cz;
    let ext = 0;
    for (const o of B) ext = Math.max(ext, Math.hypot(o.x - cx, o.z - cz) + Math.max(o.w || 1, o.h || 1) * 0.5);
    // each building's distance from the town's centre and half its size
    const dO = B.map((o) => Math.hypot(o.x - cx, o.z - cz)),
      half = B.map((o) => Math.max(o.w || 1, o.h || 1) * 0.5);
    const ring = [];
    for (const [lo, hi, strict] of [
      [4, 7, true],
      [3.5, 9, false],
    ]) {
      let best = null,
        bs = Infinity;
      for (let r = 3; r <= ext + hi + 1; r += 1) {
        const n = Math.max(12, Math.min(48, Math.round(r * 1.6)));
        // (round 37) only the buildings that can lie within hi of the ring
        // count (the nearest of all is one of them whenever it is that
        // close, and a candidate is refused otherwise): the same answer for
        // a fraction of the work in a big town
        ring.length = 0;
        for (let j = 0; j < B.length; j++) if (Math.abs(dO[j] - r) <= hi + half[j]) ring.push(j);
        if (!ring.length) continue;
        for (let k = 0; k < n; k++) {
          const ang = (k / n) * Math.PI * 2 + r * 0.37;
          const x = cx + Math.cos(ang) * r,
            z = cz + Math.sin(ang) * r;
          let near = Infinity,
            nb = null;
          for (const j of ring) {
            const o = B[j];
            const od = Math.hypot(o.x - x, o.z - z) - half[j];
            if (od < near) (near = od), (nb = o);
          }
          if (near < lo || near > hi) continue;
          // on a level with the town, not up on a crag above it or down below
          const dh = Math.abs(w.heightAt(x, z) - w.heightAt(nb.x, nb.z));
          if (strict && dh > 2.5) continue;
          const g = this._batteryGround(x, z, village, strict);
          if (g < 0) continue;
          const tx = Math.floor(x),
            tz = Math.floor(z);
          const own = w.owner[tz * w.w + tx] === v.kingdom;
          const sc = Math.hypot(x - v.x, z - v.z) * 0.15 + Math.abs(near - 5) * 0.8 + dh * 0.6 + (own ? 5 : 0);
          if (sc < bs) {
            bs = sc;
            best = { x, z, vid: village.id, stuck: 0 };
          }
        }
      }
      if (best) return best;
    }
    return null;
  },

  // Is (x, z) fit for a battery before `village`? Open, level, walkable ground
  // on the town's own land mass, off every field (strict) or at least off
  // other towns' fields, with no house right beside it and no house of any
  // other town (the attacker's own, a third realm's) within six tiles
  // (five when not strict).
  // Returns the edge distance to the town's nearest building, or -1.
  _batteryGround(x, z, village, strict = true) {
    const w = this.world;
    const civ = this.game.civ;
    const tx = Math.floor(x),
      tz = Math.floor(z);
    if (!w.inBounds(tx, tz) || !w.isWalkable(tx, tz) || !this._openGround(x, z)) return -1;
    const i0 = tz * w.w + tx;
    if (civ.landId && village.landId != null && civ.landId[i0] !== village.landId) return -1;
    for (let dz = -6; dz <= 6; dz++)
      for (let dx = -6; dx <= 6; dx++) {
        const xx = tx + dx,
          zz = tz + dz;
        if (!w.inBounds(xx, zz)) continue;
        const r2 = dx * dx + dz * dz;
        if (r2 > 36) continue;
        const i = zz * w.w + xx;
        if (r2 <= 5 && civ.use?.[i] === USE.PLOT && (strict || civ.plotOf?.[i] !== village.id)) return -1;
        const bid = w.building[i];
        if (bid < 0) continue;
        if (r2 <= 4) return -1;
        const o = civ.buildingById?.(bid);
        if (o && o.village !== village.id && (strict || r2 <= 25)) return -1;
      }
    let near = Infinity;
    for (const o of village.buildings || []) {
      if (!o.alive) continue;
      const od = Math.hypot(o.x - x, o.z - z) - Math.max(o.w || 1, o.h || 1) * 0.5;
      if (od < near) near = od;
    }
    return near === Infinity ? -1 : near;
  },

  // Clear, level ground (no trees close by): where a catapult can work and be seen.
  _openGround(x, z) {
    const w = this.world;
    const tx = Math.floor(x),
      tz = Math.floor(z);
    if (w.slopeAt(tx, tz) > 0.6) return false;
    // no tree within two tiles (the engine is nearly two tiles long)
    for (let dz = -2; dz <= 2; dz++)
      for (let dx = -2; dx <= 2; dx++) {
        if (!w.inBounds(tx + dx, tz + dz) || dx * dx + dz * dz > 5) continue;
        if (FLORA_INFO[w.flora[w.idx(tx + dx, tz + dz)]]?.isTree) return false;
      }
    return true;
  },

  _siegePick(v, village) {
    let best = null,
      bs = Infinity;
    for (const b of village.buildings || []) {
      if (!b.alive || b.constructing) continue;
      const def = BUILDING_TYPES[b.type];
      const d = Math.hypot(b.x - v.x, b.z - v.z);
      if (d > 26) continue;
      let sc = d;
      if (def?.wall) sc -= b.type === 'gate' ? (v.role === 'ram' ? 12 : 4) : 6;
      else if (b.type === 'hall') sc -= 3;
      else if (b.type === 'watchtower') sc -= 2;
      if (sc < bs) {
        bs = sc;
        best = b;
      }
    }
    return best;
  },

  _launchStone(v, b) {
    const civ = this.game.civ;
    const w = this.world;
    const ax = v.x + Math.cos(v.heading) * 0.2,
      az = v.z + Math.sin(v.heading) * 0.2;
    const jx = (this.rng() - 0.5) * 0.8,
      jz = (this.rng() - 0.5) * 0.8;
    const d = Math.hypot(b.x - ax, b.z - az);
    v.anim.arm = 1;
    this.stones.push({ x0: ax, z0: az, y0: w.heightAt(ax, az) + 0.9 * VEHICLE.land, x1: b.x + jx, z1: b.z + jz, y1: (b.y ?? w.heightAt(b.x, b.z)) + 0.6 * BUILDING.scale, t: 0, dur: 1.6 + d * 0.1, peak: 1.2 + d * 0.22, b: b.id, kingdom: v.kingdom, dmg: Math.max(38, (b.maxHp || 100) * (BUILDING_TYPES[b.type]?.wall ? 0.24 : 0.14)) * (civ.techMod?.(v.kingdom, 'siege') ?? 1), from: v.id });
    this.totals.stones++;
    this._sfx('chop', v.x, v.z, 0.5);
  },

  _stonesTick(step) {
    if (!this.stones.length) return;
    const civ = this.game.civ;
    const keep = [];
    for (const s of this.stones) {
      s.t += step;
      if (s.t < s.dur) {
        keep.push(s);
        continue;
      }
      const b = civ?.buildingById?.(s.b) || civ?._bById?.get(s.b);
      if (b?.alive && Math.hypot(b.x - s.x1, b.z - s.z1) < Math.max(b.w, b.h) + 0.8) {
        civ.damageBuilding?.(b, s.dmg, 'siege');
        this._siegeBreach({ kingdom: s.kingdom, kind: 'catapult' }, b);
      }
      this._fx('explosion', s.x1, s.z1, 0.42, { y: s.y1 });
      this._fx('debris', s.x1, s.z1, 1.5, { y: s.y1 });
      this._fx('dust', s.x1, s.z1, 1.6);
      this._fx('dust', s.x1 + (this.rng() - 0.5), s.z1 + (this.rng() - 0.5), 1.1);
      this.game.fx?.shake?.(s.x1, s.z1, 0.15);
      this._sfx('hit', s.x1, s.z1, 0.7);
    }
    this.stones = keep;
  },

  _siegeBreach(v, b) {
    if (b.alive) return;
    const civ = this.game.civ;
    const vil = civ.villages?.[b.village];
    if (!vil) return;
    const def = BUILDING_TYPES[b.type];
    const what = def?.wall ? 'walls' : b.type === 'hall' ? 'great hall' : null;
    if (!what) return;
    const n = this.kname(v.kingdom);
    const by = v.role === 'catapult' ? 'Catapult stones' : 'A battering ram';
    this.note(`⚔ ${by} of ${n} ${v.role === 'catapult' ? 'breach' : 'breaches'} the ${what} of ${vil.name}`, 'war', { x: b.x, z: b.z }, 'breach' + vil.id, 120);
  },
};

function reversePath(p) {
  const out = new Array(p.length);
  for (let i = 0; i < p.length; i += 2) {
    out[p.length - 2 - i] = p[i];
    out[p.length - 1 - i] = p[i + 1];
  }
  return out;
}

function turnTo(h, want, maxStep) {
  let d = want - h;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return h + Math.max(-maxStep, Math.min(maxStep, d));
}

// One pass of corner cutting so carts round the corners of the tile path.
function chaikin(p) {
  const n = p.length / 2;
  if (n < 3) return p;
  const out = [p[0], p[1]];
  for (let i = 0; i < n - 1; i++) {
    const ax = p[i * 2],
      az = p[i * 2 + 1],
      bx = p[i * 2 + 2],
      bz = p[i * 2 + 3];
    out.push(ax * 0.75 + bx * 0.25, az * 0.75 + bz * 0.25, ax * 0.25 + bx * 0.75, az * 0.25 + bz * 0.75);
  }
  out.push(p[p.length - 2], p[p.length - 1]);
  return out;
}
