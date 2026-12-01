// Weighted grid A* used by the civilization: villagers prefer roads, avoid
// trampling crops and never cut through buildings. Also used to plan roads.
// Returns tile indices excluding the start, or null.

let N = 0;
let g = null,
  from = null,
  seen = null,
  done = null,
  cstamp = null,
  cval = null,
  stampId = 0;
let heapI = new Int32Array(1024),
  heapF = new Float32Array(1024),
  heapN = 0;

function ensure(n) {
  if (N === n) return;
  N = n;
  g = new Float32Array(n);
  from = new Int32Array(n);
  seen = new Uint32Array(n);
  done = new Uint32Array(n);
  // each tile's step cost, asked once per search (a tile is a neighbour of up
  // to eight expanded tiles and a corner of four diagonal steps)
  cstamp = new Uint32Array(n);
  cval = new Float64Array(n);
  stampId = 0;
}
function hpush(i, f) {
  if (heapN >= heapI.length) {
    const ni = new Int32Array(heapI.length * 2);
    ni.set(heapI);
    heapI = ni;
    const nf = new Float32Array(heapF.length * 2);
    nf.set(heapF);
    heapF = nf;
  }
  let c = heapN++;
  while (c > 0) {
    const p = (c - 1) >> 1;
    if (heapF[p] <= f) break;
    heapI[c] = heapI[p];
    heapF[c] = heapF[p];
    c = p;
  }
  heapI[c] = i;
  heapF[c] = f;
}
function hpop() {
  const top = heapI[0];
  const li = heapI[--heapN],
    lf = heapF[heapN];
  let c = 0;
  for (;;) {
    const l = c * 2 + 1;
    if (l >= heapN) break;
    let m = l;
    if (l + 1 < heapN && heapF[l + 1] < heapF[l]) m = l + 1;
    if (heapF[m] >= lf) break;
    heapI[c] = heapI[m];
    heapF[c] = heapF[m];
    c = m;
  }
  heapI[c] = li;
  heapF[c] = lf;
  return top;
}

const SQ2 = Math.SQRT2;

// cost(i) -> step cost multiplier (>= minCost) or Infinity for impassable.
// goalTest(i) optional: accept any tile satisfying it as the goal.
// cross optional {m, bit, c(i)}: a step onto a tile flagged in m (m[i] & bit)
// from one not flagged costs c(i) instead (round 21: a walker steps onto a
// level crossing at the street's price and pays the railway's only to walk
// along it; the dearer crossing step made every search through a rail town
// spread round each line)
// climb optional {h, g, k} (round 33): a step whose grade over the heights h
// (a smoothed copy of the ground) is steeper than g costs k more per unit of
// excess grade, so rail and highway surveys keep to gentle ground and go
// round a hill instead of over it (a per-tile slope cost cannot tell a run
// along a contour from one straight up the face)
// (round 39) partialOnCap: a search stopped by maxNodes (not one that ran out
// of ground to search) returns the way to the tile it came closest to the
// goal from, however far that is, and civPathCut is set; the caller walks
// that far and asks again from there (a long walk across the country used to
// spend up to 32,000 tiles in one search, 190 ms in one tick).
export let civPathCut = false;
export function civPath(world, sx, sy, gx, gy, rawCost, maxNodes = 4000, minCost = 0.5, goalTest = null, cross = null, climb = null, partialOnCap = false) {
  civPathCut = false;
  const W = world.w;
  ensure(world.size);
  stampId++;
  const cs = cstamp,
    cv = cval,
    stamp = stampId;
  const cost = (i) => {
    if (cs[i] === stamp) return cv[i];
    cs[i] = stamp;
    return (cv[i] = rawCost(i));
  };
  heapN = 0;
  const Hh = world.h;
  const start = sy * W + sx;
  const goal = gy * W + gx;
  if (start === goal) return [goal];
  const hk = minCost * 1.15;
  const h = (i) => {
    const x = i % W,
      y = (i / W) | 0;
    const dx = Math.abs(x - gx),
      dy = Math.abs(y - gy);
    return (dx + dy + (SQ2 - 2) * Math.min(dx, dy)) * hk;
  };
  seen[start] = stampId;
  g[start] = 0;
  from[start] = -1;
  hpush(start, h(start));
  let expanded = 0;
  let found = -1;
  let capped = false;
  let best = start,
    bestH = h(start);
  const h0 = bestH;
  while (heapN) {
    const cur = hpop();
    if (done[cur] === stamp) continue;
    done[cur] = stamp;
    if (cur === goal || (goalTest && goalTest(cur))) {
      found = cur;
      break;
    }
    if (++expanded > maxNodes) {
      capped = true;
      break;
    }
    const cx = cur % W,
      cy = (cur / W) | 0;
    const gc = g[cur];
    const xm = cross && !(cross.m[cur] & cross.bit) ? cross.m : null;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = cy + dy;
      if (ny < 0 || ny >= Hh) continue;
      const ady = Math.abs(ny - gy);
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = cx + dx;
        if (nx < 0 || nx >= W) continue;
        const ni = ny * W + nx;
        if (done[ni] === stamp) continue;
        let c;
        if (cs[ni] === stamp) c = cv[ni];
        else {
          cs[ni] = stamp;
          c = cv[ni] = rawCost(ni);
        }
        if (xm && xm[ni] & cross.bit && c !== Infinity) c = cross.c(ni, c);
        if (ni === goal) c = Math.min(c, 2);
        if (c === Infinity) continue;
        if (climb) {
          const gr = Math.abs(climb.h[ni] - climb.h[cur]) * (dx && dy ? 1 / SQ2 : 1);
          if (gr > climb.g) c += (gr - climb.g) * climb.k;
        }
        if (dx && dy) {
          // (a diagonal step never cuts a blocked corner)
          if (cost(cy * W + nx) === Infinity || cost(ny * W + cx) === Infinity) continue;
        }
        const ng = gc + c * (dx && dy ? SQ2 : 1);
        if (seen[ni] !== stamp || ng < g[ni]) {
          seen[ni] = stamp;
          g[ni] = ng;
          from[ni] = cur;
          const adx = Math.abs(nx - gx);
          const hh = (adx + ady + (SQ2 - 2) * Math.min(adx, ady)) * hk;
          if (hh < bestH) {
            bestH = hh;
            best = ni;
          }
          hpush(ni, ng + hh);
        }
      }
    }
  }
  let end = found;
  if (end < 0) {
    // partial path only if we got reasonably close (or, cut short by the
    // cap and asked for, as far as the search got, if that is a few tiles
    // nearer)
    if (bestH > 6 * hk) {
      if (!(partialOnCap && capped && h0 - bestH > 4 * hk)) return null;
      civPathCut = true;
    }
    end = best;
  }
  if (end === start) return null;
  const path = [];
  for (let i = end; i !== start && i !== -1; i = from[i]) path.push(i);
  path.reverse();
  return path;
}

// Path that must reach the goal exactly (no partial results).
export function civPathStrict(world, sx, sy, gx, gy, cost, maxNodes, minCost = 0.5, goalTest = null) {
  const p = civPath(world, sx, sy, gx, gy, cost, maxNodes, minCost, goalTest);
  if (!p || !p.length) return null;
  const last = p[p.length - 1];
  if (goalTest ? !goalTest(last) && last !== gy * world.w + gx : last !== gy * world.w + gx) return null;
  return p;
}

// (round 43) civPath as a generator for the rail survey (modern.js
// _railBranchG): the same search, step for step and tie for tie, on grids of
// its own (so the walkers' searches can run while it waits), yielding after
// every STEP_NODES tiles expanded; the caller takes it up again on a later
// tick. A rail branch's search may expand 16,000 tiles (about 20 ms on a
// Year 600 map), too much for one tick's slice. Only one runs at a time.
const STEP_NODES = 1500;
const J = { busy: false, N: 0, g: null, from: null, seen: null, done: null, cstamp: null, cval: null, stamp: 0, heapI: new Int32Array(1024), heapF: new Float32Array(1024), heapN: 0 };
function jEnsure(n) {
  if (J.N === n) return;
  J.N = n;
  J.g = new Float32Array(n);
  J.from = new Int32Array(n);
  J.seen = new Uint32Array(n);
  J.done = new Uint32Array(n);
  J.cstamp = new Uint32Array(n);
  J.cval = new Float64Array(n);
  J.stamp = 0;
}
function jPush(i, f) {
  if (J.heapN >= J.heapI.length) {
    const ni = new Int32Array(J.heapI.length * 2);
    ni.set(J.heapI);
    J.heapI = ni;
    const nf = new Float32Array(J.heapF.length * 2);
    nf.set(J.heapF);
    J.heapF = nf;
  }
  const hI = J.heapI,
    hF = J.heapF;
  let c = J.heapN++;
  while (c > 0) {
    const p = (c - 1) >> 1;
    if (hF[p] <= f) break;
    hI[c] = hI[p];
    hF[c] = hF[p];
    c = p;
  }
  hI[c] = i;
  hF[c] = f;
}
function jPop() {
  const hI = J.heapI,
    hF = J.heapF;
  const top = hI[0];
  const li = hI[--J.heapN],
    lf = hF[J.heapN];
  const n = J.heapN;
  let c = 0;
  for (;;) {
    const l = c * 2 + 1;
    if (l >= n) break;
    let m = l;
    if (l + 1 < n && hF[l + 1] < hF[l]) m = l + 1;
    if (hF[m] >= lf) break;
    hI[c] = hI[m];
    hF[c] = hF[m];
    c = m;
  }
  hI[c] = li;
  hF[c] = lf;
  return top;
}
// (one suspended in a survey under way, and a second asked for in between,
// say by a plain call that runs a survey to its end: that one runs as civPath)
export function civPathGReset() {
  J.busy = false;
}
export function* civPathG(world, sx, sy, gx, gy, rawCost, maxNodes = 4000, minCost = 0.5, goalTest = null, cross = null, climb = null) {
  if (J.busy) return civPath(world, sx, sy, gx, gy, rawCost, maxNodes, minCost, goalTest, cross, climb);
  J.busy = true;
  try {
    return yield* civPathRun(world, sx, sy, gx, gy, rawCost, maxNodes, minCost, goalTest, cross, climb);
  } finally {
    J.busy = false;
  }
}
function* civPathRun(world, sx, sy, gx, gy, rawCost, maxNodes, minCost, goalTest, cross, climb) {
  const W = world.w;
  jEnsure(world.size);
  const stamp = ++J.stamp;
  const g = J.g,
    from = J.from,
    seen = J.seen,
    done = J.done,
    cs = J.cstamp,
    cv = J.cval;
  const cost = (i) => {
    if (cs[i] === stamp) return cv[i];
    cs[i] = stamp;
    return (cv[i] = rawCost(i));
  };
  J.heapN = 0;
  const Hh = world.h;
  const start = sy * W + sx;
  const goal = gy * W + gx;
  if (start === goal) return [goal];
  const hk = minCost * 1.15;
  const h = (i) => {
    const x = i % W,
      y = (i / W) | 0;
    const dx = Math.abs(x - gx),
      dy = Math.abs(y - gy);
    return (dx + dy + (SQ2 - 2) * Math.min(dx, dy)) * hk;
  };
  seen[start] = stamp;
  g[start] = 0;
  from[start] = -1;
  jPush(start, h(start));
  let expanded = 0;
  let found = -1;
  let best = start,
    bestH = h(start);
  while (J.heapN) {
    const cur = jPop();
    if (done[cur] === stamp) continue;
    done[cur] = stamp;
    if (cur === goal || (goalTest && goalTest(cur))) {
      found = cur;
      break;
    }
    if (++expanded > maxNodes) break;
    // (the heap and grids are this search's own: they wait as they are)
    if (expanded % STEP_NODES === 0) yield;
    const cx = cur % W,
      cy = (cur / W) | 0;
    const gc = g[cur];
    const xm = cross && !(cross.m[cur] & cross.bit) ? cross.m : null;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = cy + dy;
      if (ny < 0 || ny >= Hh) continue;
      const ady = Math.abs(ny - gy);
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = cx + dx;
        if (nx < 0 || nx >= W) continue;
        const ni = ny * W + nx;
        if (done[ni] === stamp) continue;
        let c;
        if (cs[ni] === stamp) c = cv[ni];
        else {
          cs[ni] = stamp;
          c = cv[ni] = rawCost(ni);
        }
        if (xm && xm[ni] & cross.bit && c !== Infinity) c = cross.c(ni, c);
        if (ni === goal) c = Math.min(c, 2);
        if (c === Infinity) continue;
        if (climb) {
          const gr = Math.abs(climb.h[ni] - climb.h[cur]) * (dx && dy ? 1 / SQ2 : 1);
          if (gr > climb.g) c += (gr - climb.g) * climb.k;
        }
        if (dx && dy) {
          if (cost(cy * W + nx) === Infinity || cost(ny * W + cx) === Infinity) continue;
        }
        const ng = gc + c * (dx && dy ? SQ2 : 1);
        if (seen[ni] !== stamp || ng < g[ni]) {
          seen[ni] = stamp;
          g[ni] = ng;
          from[ni] = cur;
          const adx = Math.abs(nx - gx);
          const hh = (adx + ady + (SQ2 - 2) * Math.min(adx, ady)) * hk;
          if (hh < bestH) {
            bestH = hh;
            best = ni;
          }
          jPush(ni, ng + hh);
        }
      }
    }
  }
  let end = found;
  if (end < 0) {
    if (bestH > 6 * hk) return null;
    end = best;
  }
  if (end === start) return null;
  const path = [];
  for (let i = end; i !== start && i !== -1; i = from[i]) path.push(i);
  path.reverse();
  return path;
}
