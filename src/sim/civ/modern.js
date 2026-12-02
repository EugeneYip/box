import { TILE, SEA_LEVEL, FLORA, FLORA_INFO } from '../../world/constants.js';
import { BUILDING_TYPES } from './catalog.js';
import { USE, YEAR, clamp } from './util.js';
import { civPathG, civPathGReset } from './pathing.js';
import { TECHS } from './tech.js';
import { BREADTH_FIRST } from './breadth.js';
import { BUILDING } from '../../core/scale.js';
import { isTreeId } from '../flora/species.js';

// Modern and future eras (docs/MODERN-ERAS.md, the parts owned by Civ):
// the buildings of eras 4-7 and where the planner puts them, taller towns,
// sanitation against plague, factory haze, rail and maglev lines, highways
// and power lines (as data for the renderers), soldiers' gear by era, and
// the decisions that ask Fleets for steamers, trains, trucks, cars, aircraft,
// rockets and starships. Every Fleets call is optional (game.fleet?.): the
// simulation runs without it.
//
// PUBLIC CONTRACT (additions to game.civ)
//   railLines(kid?) -> [{id, kind 'rail'|'maglev', kingdom, a, b (village ids),
//                        pts [x, z, x, z, ...] (the route through the realm's
//                        network, on the centre of the drawn track), highway, built}]
//   railSegs() -> the drawn network (one entry per stretch of track, see below;
//                 xing [[x, z, angle, angle2]]: where a rail crosses another)
//   railMask  Uint8Array per tile: 1 under a rail track, 2 under a guideway
//   railLine(id), railBetween(villageA, villageB) -> bool
//   powerLines(kid?) -> [{id, kingdom, from (power building id), to (village id),
//                         pts [x0, z0, x1, z1], pylons [x, z, ...]}]
//   highways(kid?) -> rail lines whose roads were widened (era 6+)
//   haze() -> [{x, z, r, s (0..1), kingdom}]  smoke over factories and power stations
//   plagueResist(unit) -> 0..1  how hard plague bites (sanitation, waterworks)
//   infraVersion  bumps whenever rails, highways or power lines change
// Village fields: tallMul (growth cap multiplier), powered, powerFrom.
// Kingdom fields: satellites, orbitalStation, starships, knowRate.
// Unit fields (soldiers): data.gear 'musket'|'rifle'|'fatigues'|'suit',
//   data.reach (tiles: ranged soldiers shoot from there). Wall towers of a
//   gunpowder realm: building.bastion = true (star-shaped bastions).

// "The Kingdom of X ..." — the first time a realm uses a modern unlock
export const MODERN_FIRST = {
  factory: 'opens its first factory',
  rowhouse: 'houses its workers in its first row houses',
  waterworks: 'opens its first waterworks and sewers',
  powerstation: 'switches on its first power station',
  pylon: 'carries power to a town on its first pylons',
  radiomast: 'raises its first radio mast',
  apartment: 'builds its first apartment block',
  campus: 'opens its first research campus',
  skyscraper: 'raises its first skyscraper',
  nuclear: 'opens its first nuclear power plant',
  fusion: 'lights its first fusion plant: the factory haze begins to clear',
  arcology: 'completes its first arcology',
  station: 'opens its first railway station',
  airfield: 'opens its first airfield',
  airport: 'opens its first airport',
  containerport: 'opens its first container port',
  launchpad: 'builds its first launch pad',
  spaceport: 'opens its first spaceport',
  rail: 'lays its first railway between its towns',
  maglev: 'opens its first maglev line',
  highway: 'widens its roads into highways',
  musket: 'arms its first musketeers',
  rifle: 'arms its soldiers with rifles and helmets',
  fatigues: 'dresses its soldiers in modern fatigues',
  suit: 'clads its soldiers in armored suits',
  bastion: 'raises star-shaped bastions on its walls',
  satellite: 'puts its first satellite into orbit',
  orbitalStation: 'builds an orbital station in the sky',
  starship: 'launches a colony starship to the stars',
  airtrade: 'flies its first cargo between towns',
  sortie: 'sends aircraft against its enemies',
  ...BREADTH_FIRST,
};

const MODERN_TECHS = TECHS.filter((t) => t.era >= 4).map((t) => t.id);
const FARM_WORKS = new Set(['pasture', 'silo', 'barn', 'granary']);
const REACH = { musket: 2.6, rifle: 3.4, fatigues: 3.8, suit: 4.4 };
// (round 43) game seconds the realms' counts of modern buildings are kept (_realmTypeCount)
const RTC_EVERY = 2;

// ------------------------------------------------------------ rail geometry
// per kind: minimum curve radius, how straight the country run is kept
// (tolerance in tiles), and the lead a branch runs along its trunk or out of
// a platform before it curves away
const NET = {
  rail: { R: 3.2, eps: 0.7, lead: 1.6 },
  maglev: { R: 5, eps: 1.3, lead: 2.6 },
};
const SPACING = 0.4;
// the station model's track: along the back of its platform (design units)
const ST_Z = -0.66,
  ST_HALF = 1.35;
// a flyover lifts one guideway this far (design units) over another
const MAG_LIFT = 0.6;
// the highway's centre, right of the track (tiles)
export const HW_OFF = 1.15;
// Track levels (round 33): the rail bed, the guideway deck and the highway
// keep a grade cap, as rise per tile in world units (a tile is one unit
// across, a storey about 0.23 units tall): rail 1:12, guideway 1:10, road
// 1:8. A line never climbs a hill or swoops down a cliff with the ground
// (round 32: viaducts curled up and over cliffs like roller coasters and
// highways climbed hills on walls many storeys tall); it rides a level
// between the all-cut and the all-fill profiles: on an embankment over a
// dip, on slim piers over a valley, and through a tunnel where it meets a
// ridge (a cut too shallow for a tunnel is filled instead: the line rides
// over the rise at the grade, on short embankments either side).
export const GRADE = { rail: 1 / 12, maglev: 1 / 10, road: 1 / 8 };
export const STOREY = 0.38 * BUILDING.scale;
// an embankment (or a highway's side wall) stands at most this high; past
// it the line rides on a bridge deck on slim piers
export const EMB_MAX = 1.5 * STOREY;
// a track this far under the ground runs in a tunnel (its trains out of sight);
// a highway's deck needs a little more cover for its trucks
export const TUN_COVER = 0.26;
export const HW_COVER = 0.32;
// a highway's run's last stretch dips this far into the ground at a ramp
// (round 35; round 39: a raised end comes down to its street on the ramp
// rather than being cut back until the deck stood low over the ground)
const HW_RAMP_DIP = 0.06;
// (round 39) a run whose end lies within HW_OPEN tiles of a bore, or that
// is shorter than HW_RUN_MIN tiles, is not built; (round 41) nor one whose
// end stands where the ground falls more than HW_END_CROSS across its deck
// (round 39 cut such an end back off its street, at most 1.5 tiles)
const HW_END_CROSS = 0.16;
// (round 43) nor where the ground 0.8 tiles past its end stands more than
// this over or under the ground at the end
const HW_PAST = 0.45;
const HW_OPEN = 2;
// (round 45: 12, it was 4; a piece of 7 tiles read as a stray strip of
// runway beside the rail, round 44)
const HW_RUN_MIN = 12;
// (round 41) the longest street (tiles) laid on from a highway's end to its
// town's streets where none lies on its line (_hwMask; round 43: 6, it
// was 4)
const HW_ACCESS = 6;
// (round 41) a highway's end stands on a town's road at most this far
// (tiles) past the edge of the town's paving
const HW_TOWN = 2.5;
// (round 41) the climb a highway run may break its grade by (units), and
// the last stretch of a run (tiles) where its deck turns to lie on the
// ground across (InfraRenderer HW_END_T)
const HW_SLACK = 0.12;
const HW_END_T = 1.0;
// (round 39) a highway never runs within this of another's centre line
const HW_TWIN = 0.7;
// (round 43) a run that cannot be laid whole is cut back to its longest
// clean piece at least HW_PIECE tiles long between two of its ends
// (hwLevels), levelling it at most HW_TRIES times
const HW_PIECE = 12;
const HW_TRIES = 48;
// the deck's half width, shoulders and all (InfraRenderer: HW_W / 2 + 0.14)
const HW_HALF = 0.45;
// (round 45) The highways between towns (_roadHwG): in the Atomic era a
// realm joins two of its towns by a divided highway across the country,
// from a street of one to a street of the other, on the ground at the
// road's grade (round 44: the highways beside the rail lines stood on 0
// to 2 runs a world by Year 600, ending in fields, and carried no traffic).
// Sizes in tiles (world units): the deck's half width with its shoulders
// (HALF), the carriageways' outer edge (CW), the median's half width
// (MED), the line between each carriageway's two lanes (LANE), the lanes'
// centres (inner, outer), the half width of the street an end tapers down
// to over END tiles and keeps for its last NECK tiles (so it leaves its
// street between the houses either side), the deck over the ground under
// it (SKIN), the centre line's point spacing (STEP), the shortest highway
// kept (MIN, tiles along its centre line), the most a realm lays (MAX) and
// its grade (along); the survey's steepest step across open ground
// (SLOPE, over a tile), its price on bare rock (ROCK, half again on snow),
// the built-up middle of a town it passes (OTHER, of its build radius) and
// its margin round the two towns (BOX); the deepest cutting or bank its bed
// is graded to (CUT, at its centre line) and the half width of that bed
// (BED: the ground level across under the deck's whole width).
export const RH = Object.freeze({
  HALF: 0.58,
  CW: 0.49,
  MED: 0.06,
  LANE: 0.275,
  INNER: 0.17,
  OUTER: 0.38,
  STREET: 0.4,
  NECK: 0.75,
  END: 1.5,
  SKIN: 0.025,
  STEP: 0.5,
  MIN: 12,
  MAX: 4,
  GRADE: 1 / 8,
  SLOPE: 1.2,
  CUT: 1,
  BED: 1.15,
  ROCK: 3,
  OTHER: 0.6,
  BOX: 30,
});
// (round 37) a line's end stands at most this far off its level over the
// ground (the bed on the ground, a guideway at its usual height): a line
// end with no station is pulled back along the line to dry land at grade,
// and a station's end must meet its platform (round 36: a platform and
// buffer stop on a viaduct stub over the surf, a tile off a bluff, and
// line ends lifted over a town's core on a stub of viaduct)
const END_RISE = 0.5 * STOREY;
// the stretch behind a line end without a station that holds its platform
const END_PLAT = 1.2;
// (round 39) a clean line end stands no deeper than END_CUT in a cut, with
// no water within END_SEA tiles; its platform's centre line stands
// PLAT_OFF off the track's (InfraRenderer: beside the ballast)
const END_CUT = 0.05;
const END_SEA = 1.3;
const PLAT_OFF = 0.18;
// a cut becomes a tunnel where it reaches this deep (a shallower one is filled)
const TUN_DEEP = 0.45;
// the approach to a station's platform or a switch may be this much steeper
// than the open line (rail about 1:8, as steep as a road), so towns a little
// above or below the trunk are still reached; the open line keeps the cap
const APPROACH = 1.5;
// inside a tunnel a line that must may climb this much steeper (out of
// sight: its trains are too)
const BORE = 5;
// the longest approach to a bore (tiles): the stretch below the ground with
// too little over it for a bore. Its mouth stands where the line goes under,
// at the foot of a slope steep enough that the ground stands a storey over
// the line within about half a tile; on a gentler rise the line is raised
// to ride over it (round 33: 1.2, drawn as a covered way, a concrete box
// that stood out of level fields at the foot of a hill)
const PORTAL_LEN = 0.6;
// (round 37) the shortest bore (tiles under cover); a shorter one is filled
const BORE_MIN = 2;
// (round 41) the ground over a mouth, within PORTAL_LEN of where the line
// goes under, stands this many times a bore's cover over the line: over
// the headwall's arch (InfraRenderer._mouthGroup: rail about 0.26 over the
// bed, a highway's about 0.38 over its deck)
const MOUTH_K = 1.3;
// (round 39) no bore's mouth opens within this far of the water (tiles)
const MOUTH_WET = 1.3;
// where a level sits between the all-cut (0) and the all-fill (1) profile:
// nearer the cut, since a tunnel is out of sight and a tall viaduct is not
const CUT_BIAS = 0.3;
// a route whose level still breaks the grade by more than this (units of
// climb summed over the steep stretches: between its two stations, say)
// is refused; the survey looks for a gentler way or gives the pair up
const GRADE_SLACK = { rail: 1.5, maglev: 1.8 };
// the climb price of a survey's grid search (see civPath's climb)
const CLIMB_K = { rail: 14, maglev: 11 };
// a guideway's least height over open ground outside a tunnel
const MAG_MIN = 0.25 * BUILDING.scale;
export const MAG_CLEAR = 0.95 * BUILDING.scale; // a guideway's deck over the ground
export const RAIL_BRIDGE_Y = SEA_LEVEL + 0.3 * BUILDING.scale; // a rail bridge's deck over water
// a line that must cross a town's core rides over it on a viaduct this high
// (the bed's top over the street: people and cars pass under its girders)
export const CORE_LIFT = 0.9 * BUILDING.scale;
// the tallest pier a route may stand on over the level it would like (the
// ground, or a guideway's usual height over it): round 20's viaducts on
// piers as tall as towers marched through an Atomic downtown, round 29's
// guideway plunged down a cliff face. A route that needs more is refused,
// like one that breaks the grade.
const FILL_MAX = { rail: 14 * STOREY, maglev: 14 * STOREY };
// the clear zone round an airport's plot (tiles): no track, guideway or
// highway is routed through it
const AIR_CLEAR = 3;
const yKey = (x, z) => Math.round(x * 50) * 131072 + Math.round(z * 50);
// the smallest (up) or largest (!up) function over f that changes by at
// most rs[i] between points i - 1 and i (the grade times their distance)
function gradeEnv(f, rs, up) {
  const n = f.length;
  const y = Float32Array.from(f);
  if (up) {
    for (let i = 1; i < n; i++) y[i] = Math.max(y[i], y[i - 1] - rs[i]);
    for (let i = n - 2; i >= 0; i--) y[i] = Math.max(y[i], y[i + 1] - rs[i + 1]);
  } else {
    for (let i = 1; i < n; i++) y[i] = Math.min(y[i], y[i - 1] + rs[i]);
    for (let i = n - 2; i >= 0; i--) y[i] = Math.min(y[i], y[i + 1] + rs[i + 1]);
  }
  return y;
}
// raise y to lo where lo is higher, keeping the grade down from each raised point
function gradeRaise(y, lo, rs) {
  const n = y.length;
  for (let i = 0; i < n; i++) if (lo[i] > y[i]) y[i] = lo[i];
  for (let i = 1; i < n; i++) y[i] = Math.max(y[i], y[i - 1] - rs[i]);
  for (let i = n - 2; i >= 0; i--) y[i] = Math.max(y[i], y[i + 1] - rs[i + 1]);
}
// hold point k at level v: the rest stays within the grade's reach of it (rp)
function gradePin(y, rp, k, v) {
  const n = y.length;
  y[k] = v;
  let d = 0;
  for (let i = k + 1; i < n; i++) {
    d += rp[i];
    y[i] = clamp(y[i], v - d, v + d);
  }
  d = 0;
  for (let i = k - 1; i >= 0; i--) {
    d += rp[i + 1];
    y[i] = clamp(y[i], v - d, v + d);
  }
}
// The level of a run of points under a grade cap (round 33). g: the ground
// the line must clear (its surface outside a tunnel), gc: the ground over a
// tunnel (its cover), f: the level the line would like (on the ground or a
// bridge's deck over water), lo: the least it may ride (a bridge over water,
// a viaduct over a town's core), clr: its least height over g outside a
// tunnel, ends pinned at y0 / y1. Returns {y, tun (1: in a tunnel), ex (the
// climb that still breaks the grade), fill (the highest it rides over the
// ground)}. A town on a plateau above the trunk (or below it) cannot be met
// within the grade on a short branch: a second try lets the line climb
// steeper (BORE times the grade) inside its tunnels, out of sight, the way
// a mountain railway climbs in a bore (round 33: refusing those routes
// left 8 lines at Year 400).
function gradeLevels(g, gc, f, lo, land, ds, G, clr, cover, y0, y1, wetGap = true) {
  let r = gradeLevels1(g, gc, f, lo, land, ds, G, clr, cover, y0, y1, null, wetGap);
  const n = f.length;
  // (where a bore may climb: under its tunnels so far, and wherever the
  // ground stands over a straight climb from one end to the other)
  let tot = 0;
  for (let i = 1; i < n; i++) tot += Math.min(ds[i], 40);
  for (let pass = 0; pass < 2 && r.ex > 0.05; pass++) {
    const steep = new Uint8Array(n);
    let arc = 0,
      any = false;
    for (let i = 1; i < n; i++) {
      arc += Math.min(ds[i], 40);
      const line = y0 + ((y1 - y0) * arc) / (tot || 1);
      if (r.tun?.[i] || r.tun?.[i - 1] || (land[i] && gc[i] > line + cover * 0.5)) steep[i] = 1;
      any = any || !!steep[i];
    }
    if (!any) break;
    const r2 = gradeLevels1(g, gc, f, lo, land, ds, G, clr, cover, y0, y1, steep, wetGap);
    if (r2.ex >= r.ex) break;
    r = r2;
  }
  return r;
}
function gradeLevels1(g, gc, f, lo, land, ds, G, clr, cover, y0, y1, steep, wetGap = true) {
  const n = f.length;
  // (the ends: a station's platform or the trunk's switch, met by an
  // approach ramp of up to APPROACH times the grade)
  const Ga = G * APPROACH,
    Gb = G * BORE;
  const rs = new Float32Array(n),
    rp = new Float32Array(n);
  for (let i = 1; i < n; i++) {
    rs[i] = (steep?.[i] ? Gb : G) * ds[i];
    rp[i] = (steep?.[i] ? Gb : Ga) * ds[i];
  }
  const U = gradeEnv(f, rs, true),
    L = gradeEnv(f, rs, false);
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = L[i] + CUT_BIAS * (U[i] - L[i]);
  gradePin(y, rp, 0, y0);
  gradePin(y, rp, n - 1, y1);
  gradeRaise(y, lo, rs);
  // a cut run deep enough is a tunnel; a shallow one is filled to the ground
  const lo2 = Float32Array.from(lo);
  const tun = new Uint8Array(n);
  let anyTun = false,
    wetRaised = false;
  // (the last pass only marks the bores of the level it settled on)
  for (let it = 0; it < 8; it++) {
    const last = it === 7;
    let raised = false;
    tun.fill(0);
    anyTun = false;
    for (let i = 0; i < n; ) {
      if (!land[i] || y[i] >= g[i] + clr - 1e-4) {
        i++;
        continue;
      }
      let j = i,
        deep = 0,
        arc = 0;
      while (j < n && land[j] && y[j] < g[j] + clr - 1e-4) {
        deep = Math.max(deep, gc[j] - y[j]);
        if (j > i) arc += Math.min(ds[j], 3);
        j++;
      }
      // (round 33: a deep cut through a narrow ridge too: filled, the line
      // rode over its crest and stood on piers as tall as the cliff past it)
      // the bore: from the first point with cover over it to the last
      // (a shallow stretch between two deep ones stays in the bore)
      let a = i,
        b = j - 1,
        bl = 0;
      if (deep >= TUN_DEEP && arc >= 0.5) {
        while (gc[a] - y[a] < cover) a++;
        while (gc[b] - y[b] < cover) b--;
        for (let m = a + 1; m <= b; m++) bl += Math.min(ds[m], 3);
      }
      // (round 37) a bore shorter than BORE_MIN is filled like a shallow
      // cut: its two headwalls stood back to back a tile apart on a narrow
      // ridge (the last pass keeps it a bore rather than leave the line
      // under the ground)
      // (round 41) the ground over a mouth stands over its arch: from where
      // the line goes under, the ground must rise MOUTH_K times a bore's
      // cover over it (the headwall's arch and a little earth over it)
      // within PORTAL_LEN; where it never does, the bore is filled like a
      // short one (round 40: the cover a bore needed, less than its arch's
      // height, so a headwall stood with its arch over the meadow behind
      // it, a free-standing wall with no hill)
      let aA = a,
        bA = b;
      if (bl > 0) {
        const arch = cover * MOUTH_K;
        while (aA <= b && gc[aA] - y[aA] < arch) aA++;
        while (bA >= a && gc[bA] - y[bA] < arch) bA--;
        if (aA > bA && !last) bl = 0;
        if (aA > bA) (aA = a), (bA = b);
      }
      if (bl >= BORE_MIN || (last && bl > 0)) {
        for (let m = a; m <= b; m++) tun[m] = 1;
        anyTun = true;
        // its approaches, below the ground with too little over them for a
        // bore, are at most PORTAL_LEN long (the mouth stands at their outer
        // end, InfraRenderer); past that the line comes up to the ground
        // (round 33: a covered way ran for many tiles over a gentle hillside
        // like a grey pipe). Round 41: measured to where the ground stands
        // over the arch (aA, bA), not to the first point with a bore's cover
        for (const [from, to, st] of [
          [aA - 1, i - 1, -1],
          [bA + 1, j, 1],
        ]) {
          let d = 0;
          for (let m = from; m !== to; m += st) {
            d += Math.min(ds[st > 0 ? m : m + 1], 3);
            if (d > PORTAL_LEN && !last) {
              lo2[m] = Math.max(lo2[m], g[m] + clr);
              raised = true;
            }
          }
        }
        // (round 39) a mouth never opens within MOUTH_WET of the water: the
        // line is raised out of the ground for that far in from the shore,
        // so it rides up the bank on its bridge and goes under further in
        // (round 38: a viaduct ran across a river into the foot of a bluff,
        // or over the surf into a sea cliff, where no headwall may stand,
        // and the deck stopped at the rock)
        if (!last && wetGap)
          for (const [from, st] of [
            [i, 1],
            [j - 1, -1],
          ]) {
            let wetNear = false;
            for (let k = from - st, d = 0; k >= 0 && k < n; k -= st) {
              d += Math.min(ds[st > 0 ? k + 1 : k], 3);
              if (d > MOUTH_WET) break;
              if (!land[k]) {
                wetNear = true;
                break;
              }
            }
            if (!wetNear) continue;
            for (let m = from, d = 0; m >= i && m < j; m += st) {
              if (m !== from) d += Math.min(ds[st > 0 ? m : m + 1], 3);
              if (d > MOUTH_WET) break;
              lo2[m] = Math.max(lo2[m], g[m] + clr);
              raised = wetRaised = true;
            }
          }
      } else if (!last) {
        for (let m = i; m < j; m++) lo2[m] = Math.max(lo2[m], g[m] + clr);
        raised = true;
      }
      i = j;
    }
    if (!raised) break;
    gradeRaise(y, lo2, rs);
  }
  let ex = 0,
    fill = 0;
  // (steeper only where both points are in a bore, out of sight)
  for (let i = 1; i < n; i++) if (ds[i] < 40) ex += Math.max(0, Math.abs(y[i] - y[i - 1]) - (tun[i] && tun[i - 1] ? Gb : Ga) * ds[i] * 1.02);
  // (ends too far apart in height for the grade: the level cannot meet both,
  // and that counts as breaking it)
  ex += Math.max(0, Math.abs(y[0] - y0) - 0.08) + Math.max(0, Math.abs(y[n - 1] - y1) - 0.08);
  for (let i = 0; i < n; i++) if (land[i] && !tun[i]) fill = Math.max(fill, y[i] - f[i]);
  return { y, tun: anyTun ? tun : null, ex, fill, wet: wetRaised };
}
// (round 39) gradeLevels with mouths kept back from the water (MOUTH_WET),
// unless that breaks the grade or the pier cap a route is held to (ex, fill
// over these) where the level without it does not: then the old level (a
// line is never refused for it)
function gradeLevelsW(ex, fill, ...a) {
  const r = gradeLevels(...a, true);
  if (!r.wet || (r.ex <= ex && r.fill <= fill)) return r;
  const r2 = gradeLevels(...a, false);
  return r2.ex <= ex && r2.fill <= fill ? r2 : r.ex + r.fill <= r2.ex + r2.fill ? r : r2;
}
// (round 43) The bores [i, j) of a line's level y whose mouths (as
// InfraRenderer._portals finds them: where the bed comes up to the ground
// out of the bore) open onto a viaduct, the point outside standing higher
// than a bank over the ground (a guideway: than a bank over its usual
// height) or over the water, or that stand under less than an arch's
// height of ground (MOUTH_K bores' cover) half a tile in. Round 42 drew
// their headwalls as blades in a gully with no hill over them, a portal
// perched between two viaducts, a viaduct's deck through a headwall.
function badBores(g, y, tun, land, ds, mag) {
  const out = [];
  if (!tun) return out;
  const n = y.length;
  const hi = mag ? MAG_CLEAR + EMB_MAX : EMB_MAX;
  for (let i = 0; i < n; ) {
    if (!tun[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && tun[j]) j++;
    let bad = false;
    for (const [edge, st] of [
      [i, -1],
      [j - 1, 1],
    ]) {
      let m = edge;
      while (m + st >= 0 && m + st < n && !tun[m + st] && g[m + st] - y[m + st] > 0.01 && Math.abs(m + st - edge) < 6) m += st;
      const o = m + st;
      if (o < 0 || o >= n) continue;
      if (!land[o] || y[o] - g[o] > hi) bad = true;
      let k = m,
        d = 0;
      while (d < 0.5) {
        const q = k - st;
        if (q < 0 || q >= n) break;
        d += Math.min(st > 0 ? ds[k] : ds[q], 3);
        k = q;
      }
      if (g[k] - y[k] < TUN_COVER * MOUTH_K) bad = true;
    }
    if (bad) out.push([i, j]);
    i = j;
  }
  return out;
}
// (round 43) gradeLevelsW for a line, and where its level leaves a bad
// bore (badBores) the level with those bores filled (the line riding over
// the rise on its bank or viaduct) when that keeps the grade and the pier
// cap a route is held to and leaves fewer bad bores; else the first
function mouthFix(kind, g, f, lo, land, ds, G, clr, y0, y1) {
  const ex = GRADE_SLACK[kind],
    cap = FILL_MAX[kind];
  const mag = kind === 'maglev';
  const r = gradeLevelsW(ex, cap, g, g, f, lo, land, ds, G, clr, TUN_COVER, y0, y1);
  const bad = badBores(g, r.y, r.tun, land, ds, mag);
  if (!bad.length || r.ex > ex) return r;
  const lo2 = Float32Array.from(lo);
  for (const [i, j] of bad) for (let m = Math.max(0, i - 4); m < Math.min(lo.length, j + 4); m++) if (land[m]) lo2[m] = Math.max(lo2[m], g[m] + clr);
  const r2 = gradeLevelsW(ex, cap, g, g, f, lo2, land, ds, G, clr, TUN_COVER, y0, y1);
  return r2.ex <= ex && r2.fill <= cap && badBores(g, r2.y, r2.tun, land, ds, mag).length < bad.length ? r2 : r;
}
// seg.ys: the level of each point (rail: the top of the bed; maglev: the
// deck) under the grade cap (gradeLevels); a branch leaves its trunk at the
// trunk's level. seg.tun: 1 where it runs in a tunnel (or null); seg.gradeX:
// the climb that breaks the grade; seg.fillMax: its highest pier or bank
function trackLevels(w, seg, up) {
  const P = seg.pts;
  const n = P.length / 2;
  const mag = seg.kind === 'maglev';
  const G = GRADE[seg.kind];
  const g = new Float32Array(n),
    f = new Float32Array(n),
    lo = new Float32Array(n).fill(-Infinity),
    ds = new Float32Array(n),
    land = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const h = w.heightAt(P[i * 2], P[i * 2 + 1]);
    g[i] = h;
    const wet = h < SEA_LEVEL + 0.02;
    land[i] = wet ? 0 : 1;
    if (mag) {
      f[i] = wet ? SEA_LEVEL + MAG_CLEAR * 0.8 : h + MAG_CLEAR;
      if (wet) lo[i] = f[i];
    } else {
      f[i] = wet ? RAIL_BRIDGE_Y : h + 0.02;
      if (wet) lo[i] = f[i];
      // (a rail across a town's core: on a viaduct over its streets)
      if (seg.core?.[i]) f[i] = lo[i] = Math.max(f[i], Math.max(h, SEA_LEVEL) + CORE_LIFT);
    }
    if (i) {
      const d = Math.hypot(P[i * 2] - P[i * 2 - 2], P[i * 2 + 1] - P[i * 2 - 1]);
      ds[i] = d > 40 ? 1e3 : d; // (the seam of a round world)
    }
  }
  // (a branch starts at its trunk's level)
  let y0 = up?.ys && seg.at < up.ys.length ? up.ys[seg.at] : f[0];
  // (round 37) where it starts along another stretch of its network (its
  // trunk past the switch, or an earlier line out of the same platform) it
  // keeps that one's level until its bed is clear of the other's: round
  // 36's twin decks crossed through each other at an angle at a junction
  const sh = shareLevels(seg, up);
  const m0 = sh ? Math.min(sh.m, n - 2) : 0;
  let r = null;
  const k = m0 - 1;
  if (m0 >= 2) {
    const sub = (a) => a.subarray(k);
    const ds2 = Float32Array.from(sub(ds));
    ds2[0] = 0;
    r = mouthFix(seg.kind, sub(g), sub(f), sub(lo), sub(land), ds2, G, mag ? MAG_MIN : 0.02, sh.y[k], f[n - 1]);
    // (where its own level cannot start from the other's, a bridge's deck
    // or a bank lifting it there, it keeps its own level all along: it
    // stepped up from one to the other between two points)
    if (Math.abs(r.y[0] - sh.y[k]) > 0.03) r = null;
  }
  if (r) {
    const ys = new Float32Array(n);
    ys.set(sh.y.subarray(0, k));
    ys.set(r.y, k);
    // (in the other's bore where it runs in one: one bore, one mouth)
    let tun = null;
    if (r.tun || sh.any) {
      tun = new Uint8Array(n);
      tun.set(sh.t.subarray(0, k));
      if (r.tun) tun.set(r.tun, k);
    }
    seg.ys = ys;
    seg.tun = tun;
    seg.gradeX = r.ex;
    seg.fillMax = r.fill;
    return;
  }
  r = mouthFix(seg.kind, g, f, lo, land, ds, G, mag ? MAG_MIN : 0.02, y0, f[n - 1]);
  seg.ys = r.y;
  seg.tun = r.tun;
  seg.gradeX = r.ex;
  seg.fillMax = r.fill;
}
// (round 37) how far a stretch starts along another of its network's
// (seg.share: the stretches laid before it) with its track within SHARE of
// the other's, and the other's level and bore at each of those points:
// {m, y, t, any (a bore among them)} (the longest such run), or null
const SHARE = 0.4;
function shareLevels(seg, up) {
  const list = seg.share || (up ? [up] : null);
  if (!list?.length) return null;
  const P = seg.pts,
    n = P.length / 2;
  let best = null;
  for (const o of list) {
    if (!o?.ys || o === seg) continue;
    const Q = o.pts,
      nq = Q.length / 2;
    // (the point of the other nearest the stretch's first)
    let j = 0;
    if (o === up && seg.at < nq) j = seg.at;
    else {
      let bd = Infinity;
      for (let q = 0; q < nq; q++) {
        const d = (Q[q * 2] - P[0]) ** 2 + (Q[q * 2 + 1] - P[1]) ** 2;
        if (d < bd) (bd = d), (j = q);
      }
      if (bd > SHARE * SHARE) continue;
    }
    const y = new Float32Array(n),
      t = new Uint8Array(n);
    let m = 0,
      any = false;
    for (; m < n; m++) {
      const x = P[m * 2],
        z = P[m * 2 + 1];
      let bd = Infinity,
        by = 0,
        bj = j;
      for (let q = Math.max(0, j - 4); q < Math.min(nq - 1, j + 8); q++) {
        const ax = Q[q * 2],
          az = Q[q * 2 + 1],
          dx = Q[q * 2 + 2] - ax,
          dz = Q[q * 2 + 3] - az;
        if (Math.abs(dx) > 3) continue;
        const L2 = dx * dx + dz * dz;
        const t = L2 > 1e-9 ? clamp(((x - ax) * dx + (z - az) * dz) / L2, 0, 1) : 0;
        const d = Math.hypot(ax + dx * t - x, az + dz * t - z);
        if (d < bd) (bd = d), (by = o.ys[q] + (o.ys[q + 1] - o.ys[q]) * t), (bj = q);
      }
      if (bd > SHARE) break;
      y[m] = by;
      if (o.tun?.[bj] && o.tun?.[bj + 1]) (t[m] = 1), (any = true);
      j = bj;
    }
    if (m >= 2 && (!best || m > best.m)) best = { m, y, t, any };
  }
  return best;
}
// The highway's deck beside a track (round 33): level across at the highest
// ground under it, under the road's grade cap along it, each run starting
// and ending at grade where it meets its streets. seg.hy (NaN off the
// runs), seg.htun (1: in a tunnel, or null), seg.hwWhy (the runs refused or
// cut back, and why: the probes read it).
// Round 43: a run that cannot be laid whole (an end in a dip it cannot ramp
// down into at the road's grade, a hill past its end, a bore near it) is
// cut back to its longest clean piece of at least HW_PIECE tiles between
// two of the ends _hwMask found along it (seg.hwCand: the near side of
// each street it crosses, or a point a short street can be laid on from to
// the town's), and the pieces left either side are tried too (round 41
// refused the whole run, and no highway stood on either test seed by Year
// 600). A build keeps its pieces (seg.hwM); a relevel after a ground edit
// levels those again, each whole, and one that fails is left out only
// until the next relevel (round 41 levelled the mask the last levelling
// left, so a run refused once, by a plot levelled beside its end say, was
// gone for good).
function hwLevels(w, seg) {
  const P = seg.pts;
  const n = P.length / 2;
  const fresh = !!seg._hwFresh;
  if (!fresh && seg.hwM && seg.hwM.length === n) seg.hw = Uint8Array.from(seg.hwM);
  const hw = seg.hw;
  const M = Uint8Array.from(hw);
  const hy = new Float32Array(n).fill(NaN);
  const why = fresh && seg._hwMaskWhy ? seg._hwMaskWhy.slice() : [];
  let htun = null;
  const SO = HW_HALF;
  // (a branch whose road joins its trunk's at the switch: round 39, only
  // where the trunk's deck runs on past the switch either way, out in the
  // open, and the branch's deck starts at its level; round 38's ran on to
  // a trunk's road that ended a few tiles short of the switch, or met it a
  // step up or down, a deck ending in mid-air)
  const joinY = hwJoin(seg);
  const joins = joinY != null;
  // the ground at each point: under the deck's centre (gc), its highest
  // and lowest across it (h3, glo), the highest across halfway to the
  // point before (mp), the step from it (ds)
  const gc = new Float32Array(n),
    h3 = new Float32Array(n),
    glo = new Float32Array(n),
    mp = new Float32Array(n).fill(-Infinity),
    ds = new Float32Array(n);
  let px = 0,
    pz = 0,
    pnx = 0,
    pnz = 0;
  for (let i = 0; i < n; i++) {
    const [x, z] = hwPoint(P, i);
    const [tx, tz] = tanAt(P, i);
    const nx = -tz,
      nz = tx;
    const hc = w.heightAt(x, z),
      hl = w.heightAt(x + nx * SO, z + nz * SO),
      hr = w.heightAt(x - nx * SO, z - nz * SO);
    gc[i] = hc;
    h3[i] = Math.max(hc, hl, hr);
    glo[i] = Math.min(hc, hl, hr);
    if (i) {
      const d = Math.hypot(x - px, z - pz);
      ds[i] = d > 40 ? 1e3 : d;
      if (Math.abs(x - px) <= 3) {
        const mx = (x + px) / 2,
          mz = (z + pz) / 2;
        // (across at both points' normals: the two steps' own widths)
        for (const o of [0, SO, -SO]) mp[i] = Math.max(mp[i], w.heightAt(mx + nx * o, mz + nz * o), w.heightAt(mx + pnx * o, mz + pnz * o));
      }
    }
    (px = x), (pz = z), (pnx = nx), (pnz = nz);
  }
  // Level the run from a to b (points, inclusive) as one piece at least
  // minLen tiles long: {y, tun}, or why not {why, at} (at: 'a' its start
  // end, 'b' its far end, or the point inside it that broke it)
  const no = (why, at) => ({ why, at });
  const fit = (a, b, minLen) => {
    const m = b - a + 1;
    if (m < 2) return no('short', 'a');
    const g = new Float32Array(m),
      gk = new Float32Array(m),
      f = new Float32Array(m),
      lo = new Float32Array(m).fill(-Infinity),
      dk = new Float32Array(m),
      land = new Uint8Array(m);
    for (let k = 0; k < m; k++) {
      const i = a + k;
      let hm = h3[i];
      if (k) hm = Math.max(hm, mp[i]);
      if (k < m - 1) hm = Math.max(hm, mp[i + 1]);
      const wet = M[i] === 2 || gc[i] < SEA_LEVEL;
      g[k] = hm;
      gk[k] = gc[i];
      land[k] = wet ? 0 : 1;
      f[k] = wet ? Math.max(SEA_LEVEL + 0.3 * BUILDING.scale, hm + 0.035) : hm + 0.035;
      if (wet) lo[k] = f[k];
      if (k) dk[k] = ds[i];
    }
    const joinA = a === 0 && joins;
    // (round 41: a highway keeps its grade; round 40 let a run break it
    // by as much as a railway may, and its deck draped down hillsides
    // over the ground, the grass poking through its edge)
    const y0 = joinA ? joinY : f[0];
    const r = gradeLevelsW(HW_SLACK, FILL_MAX.rail, g, gk, f, lo, land, dk, GRADE.road, 0.035, HW_COVER, y0, f[m - 1]);
    if (r.ex > HW_SLACK) {
      // (the step inside that breaks the grade most; or, where the level
      // cannot come down or up to an end, the point past the stretch it
      // climbs at the grade's cap to meet it, a crest or a dip it stands
      // clear of: no piece runs across it)
      const e0 = Math.abs(r.y[0] - y0),
        e1 = Math.abs(r.y[m - 1] - f[m - 1]);
      let worst = 0,
        wk = 1;
      for (let k = 1; k < m; k++) {
        const e = Math.abs(r.y[k] - r.y[k - 1]) - (r.tun?.[k] && r.tun[k - 1] ? GRADE.road * BORE : GRADE.road * APPROACH) * dk[k];
        if (e > worst) (worst = e), (wk = k);
      }
      if (Math.max(e0, e1) - 0.08 >= worst) {
        const st = e0 >= e1 ? 1 : -1;
        let k = st > 0 ? 1 : m - 2;
        while (k > 0 && k < m - 1 && Math.abs(r.y[k] - r.y[k - st]) >= 0.85 * GRADE.road * dk[st > 0 ? k : k + 1]) k += st;
        wk = k;
      }
      return no('grade', a + wk);
    }
    if (r.fill > FILL_MAX.rail) {
      let wk = 0;
      for (let k = 0; k < m; k++) if (land[k] && !r.tun?.[k] && r.y[k] - f[k] > r.y[wk] - f[wk]) wk = k;
      return no('fill', a + wk);
    }
    const y = Float32Array.from(r.y);
    // (round 41) each end stands where the sim chose it, on the near side
    // of a town's street (_hwMask), and is never cut back off it: a piece
    // whose end is over the water, on ground falling steeply across the
    // deck, within HW_OPEN of a bore or in one is not built, nor a stub
    // too short. The last stretch comes down to the street on a ramp at
    // the road's approach grade, its centre a little into the ground at
    // the end; a piece whose ramp would run into the ground short of its
    // last tile (where the deck turns to lie on the ground across,
    // InfraRenderer) is not built either.
    const k0 = 0,
      k1 = m - 1;
    // (round 43: nor where the ground just past the end rises or falls
    // steeply, a street climbing a cliff, the deck's end against its foot)
    const past = (k) => {
      const q = k === k0 ? a - 2 : b + 2;
      return q >= 0 && q < n && Math.abs(gc[q] - gc[a + k]) > HW_PAST;
    };
    const endBad = (k) => !land[k] || g[k] - glo[a + k] > HW_END_CROSS || past(k);
    let runLen = 0;
    for (let k = k0 + 1; k <= k1; k++) runLen += Math.min(dk[k], 3);
    if (k1 - k0 < 6 || runLen < minLen) return no('short', 'a');
    if (r.tun) {
      if (r.tun[k0]) return no('bore', 'a');
      if (r.tun[k1]) return no('bore', 'b');
      for (const [e, st] of [
        [k0, 1],
        [k1, -1],
      ]) {
        if (st > 0 && joinA) continue;
        for (let k = e, d = 0; k >= k0 && k <= k1 && d <= HW_OPEN; k += st) {
          if (k !== e) d += Math.min(dk[st > 0 ? k : k + 1], 3);
          if (r.tun[k]) return no('bore', st > 0 ? 'a' : 'b');
        }
      }
    }
    if (!joinA && endBad(k0)) return no('end', 'a');
    if (endBad(k1)) return no('end', 'b');
    let bad = false;
    const ramp = (e, dir) => {
      const t = gk[e] - HW_RAMP_DIP;
      let d = 0;
      for (let k = e; k >= k0 && k <= k1; k += dir) {
        if (k !== e) d += Math.min(dk[dir > 0 ? k : k + 1], 3);
        const v = t + d * GRADE.road * 1.5;
        if (v >= y[k]) break;
        if (d > HW_END_T && v < g[k] + 0.01) bad = true;
        y[k] = v;
      }
    };
    if (!joinA) ramp(k0, 1);
    if (bad) return no('ramp', 'a');
    ramp(k1, -1);
    if (bad) return no('ramp', 'b');
    return { y, tun: r.tun };
  };
  const pieces = [];
  const cands = fresh ? seg.hwCand || [] : [];
  const arc = (a, b) => {
    let d = 0;
    for (let k = a + 1; k <= b; k++) d += Math.min(ds[k], 3);
    return d;
  };
  for (let a = 0; a < n; ) {
    if (!hw[a]) {
      a++;
      continue;
    }
    let b = a;
    while (b < n && hw[b]) b++;
    const lo = a,
      hi = b - 1;
    a = b;
    const c = cands.find((e) => e.a === lo && e.b === hi);
    if (!c) {
      // (a relevel: the piece the build kept, whole)
      const r = fit(lo, hi, HW_RUN_MIN);
      if (r.why) why.push(r.why);
      else pieces.push([lo, hi, r]);
      continue;
    }
    // the run between the ends _hwMask chose first; failing that, its
    // longest clean piece between two candidate ends, then the longest in
    // what is left either side of it (a point apart, so each stays a run).
    // A piece refused at one of its ends rules that end out; one refused
    // inside, every piece across that point
    let tries = 0;
    const badS = new Set(),
      badE = new Set(),
      cross = [];
    const solve = (p, q) => {
      const S = c.S.filter((k) => k >= p && k <= q),
        E = c.E.filter((k) => k >= p && k <= q);
      const pairs = [];
      for (const s of S)
        for (const e of E) {
          if (e - s < 6) continue;
          const L = arc(s, e);
          if (L >= HW_PIECE) pairs.push([s, e, L]);
        }
      pairs.sort((u, v) => v[2] - u[2]);
      for (const [s, e] of pairs) {
        if (badS.has(s) || badE.has(e) || cross.some((t) => t > s && t < e)) continue;
        if (tries++ >= HW_TRIES) return;
        const r = fit(s, e, HW_PIECE);
        if (r.why) {
          // (a point at an end: that end)
          if (r.at === 'a' || r.at === s) badS.add(s);
          else if (r.at === 'b' || r.at === e) badE.add(e);
          else cross.push(r.at);
          continue;
        }
        pieces.push([s, e, r]);
        why.push('cut');
        solve(p, s - 2);
        solve(e + 2, q);
        return;
      }
    };
    if (c.a0 >= 0 && c.b0 >= 0) {
      tries++;
      const r = fit(c.a0, c.b0, HW_RUN_MIN);
      if (!r.why) {
        pieces.push([c.a0, c.b0, r]);
        continue;
      }
      why.push(r.why);
      if (r.at === 'a') badS.add(c.a0);
      else if (r.at === 'b') badE.add(c.b0);
      else cross.push(r.at);
    } else why.push('noend');
    const n0 = pieces.length;
    solve(lo, hi);
    if (pieces.length === n0) why.push('none');
  }
  hw.fill(0);
  const acc = [];
  for (const [s, e, r] of pieces) {
    for (let k = s; k <= e; k++) {
      hw[k] = M[k];
      hy[k] = r.y[k - s];
    }
    if (r.tun) {
      if (!htun) htun = new Uint8Array(n);
      for (let k = s; k <= e; k++) htun[k] = r.tun[k - s];
    }
    // (the short streets laid on from its ends, _hwAccessLay)
    for (const c of cands) for (const k of [s, e]) if (c.acc?.has(k)) acc.push({ k, tiles: c.acc.get(k) });
  }
  seg.hy = hy;
  seg.htun = htun;
  seg.hwWhy = why;
  if (fresh) {
    seg.hwM = Uint8Array.from(hw);
    seg._hwAcc = acc;
    seg._hwFresh = false;
    seg.hwCand = null;
    seg._hwMaskWhy = null;
  }
}

// (round 39) the level of the trunk's highway deck at a branch's switch
// when the branch's road may join it there: the trunk's deck runs on a
// point either side of the switch, out of any bore; else null
export function hwJoin(seg) {
  const up = seg.up;
  if (!seg.junction || !up?.hw || !up.hy) return null;
  const k = seg.at;
  for (const j of [k - 1, k, k + 1]) if (!up.hw[j] || !Number.isFinite(up.hy[j]) || up.htun?.[j]) return null;
  return up.hy[k];
}

// (round 43) run one of the rail survey's steppable passes (a generator that
// yields between its searches) to its end in one go
function runGen(g) {
  let r;
  do r = g.next();
  while (!r.done);
  return r.value;
}
function revPts(p) {
  const out = new Array(p.length);
  for (let i = 0; i < p.length; i += 2) {
    out[p.length - 2 - i] = p[i];
    out[p.length - 1 - i] = p[i + 1];
  }
  return out;
}
function tanAt(P, i) {
  const n = P.length / 2;
  const a = Math.max(0, i - 1),
    b = Math.min(n - 1, i + 1);
  const dx = P[b * 2] - P[a * 2],
    dz = P[b * 2 + 1] - P[a * 2 + 1];
  const L = Math.hypot(dx, dz) || 1;
  return [dx / L, dz / L];
}
// (round 45) A highway between towns as both renderers draw it: at each
// point of its centre line the cross-section's direction (the bisector of
// the steps either side, Nx/Nz: to the right of the way it runs, x east
// and z south, the side traffic keeps to), the mitre's
// stretch (M), the distance along it to its nearer end (dE), its width
// there (wf: 1, narrowing to a street's width over RH.END tiles,
// smoothly, then a street's width for the last RH.NECK) and how far its cross-section has turned to lie on the ground
// (ew: 0 out on the run, 1 at an end, where it meets its street flush).
export function roadHwFrame(h) {
  if (h.__fr && h.__fr.pts === h.pts) return h.__fr;
  const P = h.pts,
    n = P.length / 2;
  const Nx = new Float32Array(n),
    Nz = new Float32Array(n),
    M = new Float32Array(n),
    dE = new Float32Array(n),
    wf = new Float32Array(n),
    ew = new Float32Array(n);
  const acc = new Float32Array(n);
  for (let i = 1; i < n; i++) acc[i] = acc[i - 1] + Math.hypot(P[i * 2] - P[i * 2 - 2], P[i * 2 + 1] - P[i * 2 - 1]);
  const L = acc[n - 1];
  const s0 = RH.STREET / RH.HALF;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1),
      b = Math.min(n - 1, i + 1);
    const dx = P[b * 2] - P[a * 2],
      dz = P[b * 2 + 1] - P[a * 2 + 1];
    const l = Math.hypot(dx, dz) || 1;
    Nx[i] = -dz / l;
    Nz[i] = dx / l;
    let m = 1;
    if (i > 0 && i < n - 1) {
      const sx = P[i * 2 + 2] - P[i * 2],
        sz = P[i * 2 + 3] - P[i * 2 + 1];
      const sl = Math.hypot(sx, sz) || 1;
      m = 1 / Math.max(0.7, (sx * dx + sz * dz) / (sl * l));
    }
    M[i] = m;
    const d = Math.min(acc[i], L - acc[i]);
    dE[i] = d;
    const t = Math.min(1, Math.max(0, d - RH.NECK) / RH.END);
    const s = t * t * (3 - 2 * t);
    wf[i] = s0 + (1 - s0) * s;
    ew[i] = 1 - s;
  }
  return (h.__fr = { pts: P, n, Nx, Nz, M, dE, wf, ew, len: L });
}
// The deck's level at point i of highway h, o across it (+ right, before
// the taper): level across at h.ys[i] on the run, turning to lie on the ground
// at its ends, never under the ground
export function roadHwY(w, h, i, o) {
  const F = roadHwFrame(h);
  const P = h.pts;
  const x = P[i * 2] + F.Nx[i] * o * F.wf[i] * F.M[i],
    z = P[i * 2 + 1] + F.Nz[i] * o * F.wf[i] * F.M[i];
  const g = Math.max(w.heightAt(x, z), SEA_LEVEL);
  let y = h.ys[i];
  const e = F.ew[i];
  if (e > 0) y += (g + RH.SKIN - y) * e;
  return Math.max(y, g + RH.SKIN * 0.5);
}
// The levels of a laid highway between towns along centre line P (flat),
// again after the ground under it moved (roadHwRelevel): over the highest
// ground under its width at each point and halfway to the next, eased along
// so it rides small bumps, and held to the road's grade by banking the deck
// up over a dip (never cut down into a rise); each end on the ground at its
// street. {ys}
function roadHwLevels(w, P) {
  const n = P.length / 2;
  const F = roadHwFrame({ pts: P });
  const gmax = new Float32Array(n),
    gc = new Float32Array(n);
  const O = [0, RH.HALF * 0.5, -RH.HALF * 0.5, RH.HALF, -RH.HALF];
  for (let i = 0; i < n; i++) {
    let hi = -Infinity;
    const at = [[P[i * 2], P[i * 2 + 1]]];
    if (i + 1 < n) at.push([(P[i * 2] + P[i * 2 + 2]) / 2, (P[i * 2 + 1] + P[i * 2 + 3]) / 2]);
    for (const [x, z] of at)
      for (const o of O) hi = Math.max(hi, w.heightAt(x + F.Nx[i] * o * F.wf[i], z + F.Nz[i] * o * F.wf[i]), SEA_LEVEL);
    gmax[i] = hi;
    gc[i] = Math.max(w.heightAt(P[i * 2], P[i * 2 + 1]), SEA_LEVEL);
  }
  const base = new Float32Array(n);
  for (let i = 0; i < n; i++) base[i] = gmax[i] + RH.SKIN;
  let y = Float32Array.from(base);
  for (let pass = 0; pass < 3; pass++) {
    const y2 = Float32Array.from(y);
    for (let i = 1; i + 1 < n; i++) y2[i] = Math.max(base[i], (y[i - 1] + 2 * y[i] + y[i + 1]) / 4);
    y = y2;
  }
  // the ends on the ground at their streets
  y[0] = gc[0] + RH.SKIN;
  y[n - 1] = gc[n - 1] + RH.SKIN;
  const step = (i) => Math.hypot(P[i * 2] - P[i * 2 - 2], P[i * 2 + 1] - P[i * 2 - 1]);
  for (let i = 1; i < n - 1; i++) y[i] = Math.max(y[i], y[i - 1] - RH.GRADE * step(i));
  for (let i = n - 2; i > 0; i--) y[i] = Math.max(y[i], y[i + 1] - RH.GRADE * step(i + 1));
  return { ys: y };
}
// (round 45) The graded bed of a highway between towns along centre line P
// (flat): the ground along it eased, held to the road's grade, each end at
// its street's ground; the ground under it is then cut or banked to that
// level (_roadHwGrade). {ys (the deck's levels), bed (the ground's)} or {why}:
// 'grade' where it cannot keep to the grade between its ends, 'cut' where
// its bed would lie deeper or higher than RH.CUT off the ground at its
// centre (half again under its edges).
function roadHwBed(w, P) {
  const n = P.length / 2;
  const F = roadHwFrame({ pts: P });
  const gc = new Float32Array(n);
  for (let i = 0; i < n; i++) gc[i] = Math.max(w.heightAt(P[i * 2], P[i * 2 + 1]), SEA_LEVEL + 0.05);
  let y = Float32Array.from(gc);
  for (let pass = 0; pass < 10; pass++) {
    const y2 = Float32Array.from(y);
    for (let i = 1; i + 1 < n; i++) y2[i] = (y[i - 1] + 2 * y[i] + y[i + 1]) / 4;
    y = y2;
  }
  y[0] = gc[0];
  y[n - 1] = gc[n - 1];
  const step = (i) => Math.hypot(P[i * 2] - P[i * 2 - 2], P[i * 2 + 1] - P[i * 2 - 1]);
  for (let it = 0; it < 6; it++) {
    for (let i = 1; i < n - 1; i++) {
      const g = RH.GRADE * step(i);
      y[i] = Math.min(y[i - 1] + g, Math.max(y[i - 1] - g, y[i]));
    }
    for (let i = n - 2; i > 0; i--) {
      const g = RH.GRADE * step(i + 1);
      y[i] = Math.min(y[i + 1] + g, Math.max(y[i + 1] - g, y[i]));
    }
  }
  for (let i = 1; i < n; i++) if (Math.abs(y[i] - y[i - 1]) > RH.GRADE * 1.15 * step(i) + 0.005) return { why: 'grade' };
  for (let i = 0; i < n; i++) {
    if (Math.abs(y[i] - gc[i]) > RH.CUT) return { why: 'cut' };
    for (const o of [-RH.BED, RH.BED]) {
      const g = Math.max(w.heightAt(P[i * 2] + F.Nx[i] * o * F.wf[i], P[i * 2 + 1] + F.Nz[i] * o * F.wf[i]), SEA_LEVEL);
      if (Math.abs(y[i] - g) > RH.CUT * 1.5) return { why: 'cut' };
    }
  }
  const ys = new Float32Array(n);
  for (let i = 0; i < n; i++) ys[i] = y[i] + RH.SKIN;
  return { ys, bed: y };
}
// the highway's centre beside point i of a track
export function hwPoint(P, i) {
  const [tx, tz] = tanAt(P, i);
  return [P[i * 2] + tz * HW_OFF, P[i * 2 + 1] - tx * HW_OFF];
}
function segHit(ax, az, bx, bz, cx, cz, dx, dz) {
  const d1 = (bx - ax) * (cz - az) - (bz - az) * (cx - ax),
    d2 = (bx - ax) * (dz - az) - (bz - az) * (dx - ax),
    d3 = (dx - cx) * (az - cz) - (dz - cz) * (ax - cx),
    d4 = (dx - cx) * (bz - cz) - (dz - cz) * (bx - cx);
  return d1 * d2 < 0 && d3 * d4 < 0;
}
// Ramer-Douglas-Peucker: the grid path's stair steps become straight runs
function rdp(P, eps) {
  if (P.length < 3) return P.slice();
  const keep = new Uint8Array(P.length);
  keep[0] = keep[P.length - 1] = 1;
  const stack = [[0, P.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, az] = P[a],
      [bx, bz] = P[b];
    const dx = bx - ax,
      dz = bz - az,
      L = Math.hypot(dx, dz) || 1;
    let md = 0,
      mi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((P[i][0] - ax) * dz - (P[i][1] - az) * dx) / L;
      if (d > md) (md = d), (mi = i);
    }
    if (md > eps) {
      keep[mi] = 1;
      stack.push([a, mi], [mi, b]);
    }
  }
  return P.filter((_, i) => keep[i]);
}
// (round 45) corners cut it times (Chaikin), the two ends kept
function chaikinKeep(P, it) {
  let Q = P;
  for (let r = 0; r < it && Q.length > 2; r++) {
    const out = [Q[0]];
    for (let i = 0; i + 1 < Q.length; i++) {
      const [ax, az] = Q[i],
        [bx, bz] = Q[i + 1];
      if (i > 0) out.push([ax * 0.75 + bx * 0.25, az * 0.75 + bz * 0.25]);
      if (i + 2 < Q.length) out.push([ax * 0.25 + bx * 0.75, az * 0.25 + bz * 0.75]);
    }
    out.push(Q[Q.length - 1]);
    Q = out;
  }
  return Q;
}
// a polyline's points every step along it (both ends kept), flat [x, z, ...]
function resampleFlat(P, step) {
  const out = [P[0][0], P[0][1]];
  let carry = 0;
  for (let i = 0; i + 1 < P.length; i++) {
    const [ax, az] = P[i],
      [bx, bz] = P[i + 1];
    const L = Math.hypot(bx - ax, bz - az);
    if (L < 1e-6) continue;
    let d = step - carry;
    while (d < L - 1e-6) {
      out.push(ax + ((bx - ax) * d) / L, az + ((bz - az) * d) / L);
      d += step;
    }
    carry = L - (d - step);
  }
  const lx = P[P.length - 1][0],
    lz = P[P.length - 1][1];
  const n = out.length;
  // (the last point lands on the end: one too close to it is dropped)
  if (Math.hypot(out[n - 2] - lx, out[n - 1] - lz) < step * 0.4 && n > 2) out.length = n - 2;
  out.push(lx, lz);
  return out;
}
// corners rounded with a radius up to R, sampled every SPACING
function fillet(P0, R) {
  const Q = [P0[0]];
  for (let i = 1; i < P0.length; i++) {
    const l = Q[Q.length - 1];
    if (Math.hypot(P0[i][0] - l[0], P0[i][1] - l[1]) > 0.08) Q.push(P0[i]);
  }
  const n = Q.length;
  if (n < 2) return null;
  // the tangent length each corner wants, then shared out where two corners
  // compete for one straight run
  const T = new Float64Array(n);
  const len = [];
  for (let i = 0; i + 1 < n; i++) len.push(Math.hypot(Q[i + 1][0] - Q[i][0], Q[i + 1][1] - Q[i][1]));
  for (let i = 1; i < n - 1; i++) {
    const ux = (Q[i][0] - Q[i - 1][0]) / len[i - 1],
      uz = (Q[i][1] - Q[i - 1][1]) / len[i - 1],
      vx = (Q[i + 1][0] - Q[i][0]) / len[i],
      vz = (Q[i + 1][1] - Q[i][1]) / len[i];
    const th = Math.acos(Math.max(-1, Math.min(1, ux * vx + uz * vz)));
    T[i] = R * Math.tan(Math.min(th, 2.6) / 2);
  }
  for (let pass = 0; pass < 3; pass++)
    for (let i = 0; i + 1 < n; i++) {
      const sum = T[i] + T[i + 1];
      if (sum > len[i] * 0.98) {
        const f = (len[i] * 0.98) / sum;
        T[i] *= f;
        T[i + 1] *= f;
      }
    }
  const out = [Q[0][0], Q[0][1]];
  const line = (ax, az, bx, bz) => {
    const L = Math.hypot(bx - ax, bz - az);
    if (L < 1e-3) return;
    const k = Math.max(1, Math.ceil(L / SPACING));
    for (let s = 1; s <= k; s++) out.push(ax + ((bx - ax) * s) / k, az + ((bz - az) * s) / k);
  };
  let cx = Q[0][0],
    cz = Q[0][1];
  for (let i = 1; i < n - 1; i++) {
    const [qx, qz] = Q[i];
    const ux = (qx - Q[i - 1][0]) / len[i - 1],
      uz = (qz - Q[i - 1][1]) / len[i - 1],
      vx = (Q[i + 1][0] - qx) / len[i],
      vz = (Q[i + 1][1] - qz) / len[i];
    const t = T[i];
    if (t < 0.02) {
      line(cx, cz, qx, qz);
      cx = qx;
      cz = qz;
      continue;
    }
    const ax = qx - ux * t,
      az = qz - uz * t,
      bx = qx + vx * t,
      bz = qz + vz * t;
    line(cx, cz, ax, az);
    const k = Math.max(2, Math.ceil((2 * t) / SPACING));
    for (let s = 1; s <= k; s++) {
      const u = s / k,
        a = (1 - u) * (1 - u),
        b = 2 * u * (1 - u),
        c = u * u;
      out.push(a * ax + b * qx + c * bx, a * az + b * qz + c * bz);
    }
    cx = bx;
    cz = bz;
  }
  line(cx, cz, Q[n - 1][0], Q[n - 1][1]);
  return out;
}

export const modern = {
  _initModern() {
    this.rails = [];
    this.power = [];
    this.infraVersion = 0;
    this._nextLine = 1;
    this._hazeC = null;
    // (round 43) the rail survey under way, a slice a tick (Civilization._realmJobs)
    this._railRun = null;
    this._railTrial = null;
    this._railPend = null;
    this._railPendT = null;
    // (round 45) the highways between towns (_roadHwG)
    this.roadHw = [];
    this.hwRoadMask = null;
    this.__rhTile = null;
    this.__rhKeep = null;
    civPathGReset();
  },

  // ------------------------------------------------------------ queries
  railLines(kid = null) {
    return kid == null ? this.rails : this.rails.filter((l) => l.kingdom === kid);
  },
  railLine(id) {
    return this.rails.find((l) => l.id === id) || null;
  },
  railBetween(a, b) {
    for (const l of this.rails) if ((l.a === a && l.b === b) || (l.a === b && l.b === a)) return true;
    return false;
  },
  // the level a train runs at on point k of its route P (a line's pts) at
  // (x, z): the rail bed (ground level: trains add their wheels) or the
  // guideway's deck (with a flyover's lift); null off the drawn network
  railDeckAt(kind, P, k, x, z) {
    // (round 35: a steam or diesel train asks as 'train', its track is
    // 'rail'; the lookup missed, so every train ran on the ground: under its
    // viaducts, out of the cliffs its tunnels bore through, through piers)
    const M = this._railYMap?.[kind === 'train' ? 'rail' : kind];
    if (!M || !P || P.length < 4) return null;
    const n = P.length / 2;
    const i = Math.max(0, Math.min(n - 2, k >> 1)),
      j = i + 1;
    const ya = M.get(yKey(P[i * 2], P[i * 2 + 1])),
      yb = M.get(yKey(P[j * 2], P[j * 2 + 1]));
    if (ya == null || yb == null) return ya ?? yb ?? null;
    const dx = P[j * 2] - P[i * 2],
      dz = P[j * 2 + 1] - P[i * 2 + 1];
    const L2 = dx * dx + dz * dz;
    const t = L2 > 1e-9 ? clamp(((x - P[i * 2]) * dx + (z - P[i * 2 + 1]) * dz) / L2, 0, 1) : 0;
    return ya + (yb - ya) * t;
  },
  // the ground under the tracks changed (terraforming, a crater, a plot
  // levelled for a building): new levels for the stretches named (every
  // stretch when none are) and the branches that leave them, which start at
  // their trunk's level. Returns the set of stretches relevelled (or null).
  railRelevel(segs = null) {
    const net = this.railNet || [];
    const set = segs ? new Set(segs) : null;
    if (set)
      for (let grew = true; grew; ) {
        grew = false;
        for (const s of net)
          if (!set.has(s) && ((s.up && set.has(s.up)) || s.share?.some((o) => set.has(o)))) {
            set.add(s);
            grew = true;
          }
      }
    // (a realm's tree lists each trunk before its branches)
    for (const s of net) {
      if (set && !set.has(s)) continue;
      trackLevels(this.world, s, s.up);
      if (s.hw) hwLevels(this.world, s);
    }
    this._railYIndex();
    return set;
  },
  _railYIndex() {
    const M = (this._railYMap = { rail: new Map(), maglev: new Map() });
    for (const s of this.railNet || []) {
      if (!s.ys) continue;
      const m = M[s.kind];
      for (let i = 0; i < s.ys.length; i++) m.set(yKey(s.pts[i * 2], s.pts[i * 2 + 1]), s.kind === 'rail' ? s.ys[i] - 0.02 : s.ys[i] + (s.lift ? s.lift[i] : 0));
    }
  },
  powerLines(kid = null) {
    return kid == null ? this.power : this.power.filter((l) => l.kingdom === kid);
  },
  highways(kid = null) {
    return this.rails.filter((l) => l.highway && (kid == null || l.kingdom === kid));
  },
  haze() {
    const now = this.game.time.total;
    if (this._hazeC && now - this._hazeC.t < 2) return this._hazeC.list;
    const list = [];
    for (const b of this.buildings) {
      if (!b.alive || b.constructing) continue;
      const def = BUILDING_TYPES[b.type];
      if (!def.smoke) continue;
      const k = this.kingdoms[b.kingdom];
      // Fusion: the realm's haze fades over fifteen years
      let s = def.smoke;
      if (k?.fusionAt != null) s *= Math.max(0, 1 - (now - k.fusionAt) / (YEAR * 15));
      // (round 25: a tighter haze round the works themselves; it drifted
      // out over the town's ordinary blocks as puffs)
      if (s > 0.02) list.push({ x: b.x, z: b.z, r: 1.6 + def.smoke * 2, s, kingdom: b.kingdom });
    }
    this._hazeC = { t: now, list };
    return list;
  },
  // (plagueResist: physicians, sewers and clean water, hospitals: breadth.js)
  // A modern world holds a few more people (its towns grow taller): up to
  // 12% over the people budget once a realm reaches the Future.
  _modernPeople() {
    const t = this.game.time.total;
    if (this._mpT === t) return this._mpV;
    let top = 0;
    for (const k of this.kingdoms) if (k.alive && (k.era || 0) > top) top = k.era;
    this._mpT = t;
    this._mpV = 0.03 * clamp(top - 3, 0, 4);
    return this._mpV;
  },
  _anyModern(k) {
    if (!k?.techs || (k.era || 0) < 3) return false;
    for (const t of MODERN_TECHS) if (k.techs.has(t)) return true;
    return false;
  },

  // ------------------------------------------------------------ building plan
  // Called from _planUnlocks with the planner's helpers. The rarer works go
  // to the capital and the cities, once per realm; the common ones to towns.
  _planModern(v, K, room, build, upgrade, count) {
    // an Industrial town shows its industry first (a 35-building Industrial
    // town had no factory and no station: the newer branches took every
    // builder): the factory with its stack, workers' rows, the station
    // (a village saving up for its factory or station spends on nothing newer)
    // a Modern or Future town keeps its paving free of farming before any
    // other plan (it ran after the Industrial core, which returns early
    // while a town saves up for its factory or station: fenced fields and
    // pens stayed among the apartments)
    if ((K.era || 0) >= 5) this._clearTownFarms(v);
    if (this._anyModern(K) && this._planIndustry(v, K, room, build, count)) return;
    // the food, medicine, land, city and planning branches (breadth.js)
    this._planBreadth(v, K, room, build, upgrade, count);
    if (!this._anyModern(K)) return;
    const kid = K.id;
    const has = (t) => K.techs.has(t);
    const pop = v.pop;
    const town = v.tier >= 1;
    const city = v.tier >= 2;
    // a busy village (about 20 people) builds the common works of its era
    // too: a workshop-factory, a block of flats, its powered street, so a
    // whole realm reads as its era, not only its capital and cities
    const busy = town || pop >= 20;
    const isCap = K.capital === v.id;
    const now = this.game.time.total;
    const realm = this._realmTypeCount(kid);
    const rc = (t) => realm.get(t) || 0;
    let towns = 0;
    for (const vid of K.villages) if (this.villages[vid]?.tier >= 1) towns++;
    // a footprint that found no room waits a while before the next search
    const fail = v.modernFail || (v.modernFail = {});
    const ok = (type) => !(now - (fail[type] ?? -1e9) < 40);
    const tryBuild = (type, placer) => {
      if (!ok(type)) return false;
      const before = v.buildings.length;
      const r = build(type, placer);
      if (!r && v.need !== type && v.buildings.length === before) fail[type] = now;
      if (r) realm.set(type, rc(type) + 1);
      return r;
    };
    const out = (type, minR, extra) => () => this._placeOutskirts(v, type, Math.max(minR, v.radius * 0.6), v.buildRadius + extra, null, null) || this._placeWide(v, type, v.buildRadius * 0.7, v.buildRadius + extra + 10);
    // Sanitation: waterworks and sewers
    if (room() && has('sanitation') && (town || pop >= 30) && count('waterworks') === 0) tryBuild('waterworks', () => this._placeByWater(v, 'waterworks') || this.placeAlongRoad(v, 'waterworks'));
    // Industry: factories on the edge of town, row houses for their workers
    // (Zoning: the factories stand well away from the homes, in their own district)
    const zoned = has('zoning');
    if (room() && has('industry') && busy && count('factory') < (city ? 2 : 1)) tryBuild('factory', out('factory', zoned ? 7 : 4, zoned ? 9 : 5));
    if (room() && has('industry') && busy && count('factory') > 0 && count('rowhouse') < 1 + v.tier && (v.housing - pop < 4 || count('rowhouse') === 0)) tryBuild('rowhouse');
    // Electricity: a power station for every few towns; later the atom and fusion
    const plants = rc('powerstation') + rc('nuclear') + rc('fusion');
    if (room() && has('electricity') && town && count('powerstation') === 0 && plants < Math.max(1, Math.ceil(towns / 3)) && !has('nuclear')) tryBuild('powerstation', out('powerstation', 4, 6));
    if (room() && has('nuclear') && (city || isCap) && rc('nuclear') === 0 && !has('fusion')) tryBuild('nuclear', out('nuclear', 5, 8));
    if (room() && has('fusion') && (city || isCap) && rc('fusion') === 0) tryBuild('fusion', out('fusion', 5, 8));
    // a town fed by a power line raises a pylon where the line comes in
    if (room() && has('electricity') && v.powerFrom != null && count('pylon') === 0) {
      const src = this._bById.get(v.powerFrom);
      if (src && src.village !== v.id) tryBuild('pylon', () => this._placeOutskirts(v, 'pylon', this._townEdge(v) - 1.5, this._townEdge(v) + 2, src.x, src.z));
    }
    // Radio
    if (room() && has('radio') && town && count('radiomast') === 0) tryBuild('radiomast', out('radiomast', 3, 2));
    // Reinforced Concrete: apartment blocks (and taller ones in the cities)
    if (room() && has('concrete') && busy && (v.housing - pop < 6 + v.tier * 2 || count('apartment') === 0) && count('apartment') < 1 + v.tier * 2) tryBuild('apartment');
    else if (room() && has('concrete') && city) {
      const a = v.buildings.find((b) => b.alive && b.type === 'apartment' && !b.constructing && !b.upgrading && b.level < 2);
      if (a && v.housing - pop < 6) upgrade(a);
    }
    // A paved town's streets are for houses, not wheat: from the Industrial
    // era a field plot inside the paving (planner _pavedRadius) is given up
    // at a time and turns to grass (mown lawn from the Modern era, Terrain);
    // new plots go out beyond the paving (_planPlot). Fenced fields stood
    // between the apartments of Modern towns.
    // The handover waits for the new fields (round 22: the inner plots went
    // years before the outer ones were sown, and the Industrial century lost
    // 14-17% of its people for fifty years): the town keeps sowing outer
    // plots for the inner ones it holds (v.innerFields raises its field
    // target, Civilization._planVillage), and an inner plot goes only once
    // the rest would still meet the target with no outer plot still being
    // tilled, or while the granary is near full.
    if ((K.era || 0) >= 4 && v.plots?.length) {
      const core = this._pavedRadius(v);
      const w = this.world;
      let p = null,
        inner = 0,
        sowing = 0;
      for (const q of v.plots) {
        if (Math.hypot((q.x0 + q.x1 + 1) / 2 - v.cx, (q.y0 + q.y1 + 1) / 2 - v.cz) < core) {
          inner += q.tiles.length;
          if (!p) p = q;
        } else if (q.tiles.some((i) => w.type[i] !== TILE.FARMLAND)) sowing++;
      }
      v.innerFields = inner;
      const target = 8 + v.pop * 1.1;
      const rest = p ? v.fieldCount - p.tiles.length : 0;
      const fed = (sowing === 0 && rest >= target) || (v.food >= (v.foodCap || 1e9) * 0.85 && !v.starving && rest >= target * 0.75);
      if (!(p && fed && this.rng.chance((K.era || 0) >= 5 ? 1 : 0.5))) p = null;
      if (p) {
        v.innerFields -= p.tiles.length;
        const w = this.world;
        for (const i of [...p.tiles]) {
          this._removePlotTile(i);
          const x = i % w.w,
            y = (i / w.w) | 0;
          if (w.flora[i] === FLORA.WHEAT) w.setFlora(x, y, FLORA.NONE);
          if (w.type[i] === TILE.FARMLAND) w.setType(x, y, TILE.GRASS);
        }
      }
    }
    // ...and its farm works: a pen, silo, barn or granary inside the paved
    // town is given up (a herd grazed among the towers, silos stood in the
    // capital's square, cows by an Industrial town's square); a new one goes
    // out beyond the paving (planner.js)
    if ((K.era || 0) >= 4 && this.rng.chance(0.3)) {
      const core = this._pavedRadius(v) - 1.5;
      const e5 = (K.era || 0) >= 5;
      const p = v.buildings.find((b) => b.alive && (b.type === 'pasture' || (e5 && (b.type === 'silo' || b.type === 'barn' || b.type === 'granary'))) && !b.constructing && Math.hypot(b.x - v.cx, b.z - v.cz) < core);
      if (p) {
        this.destroyBuilding(p, 'cancelled');
        p.ruinT -= YEAR * 10; // they leave no ruin: cleared on the next sweep
      }
    }
    // Railways: a station in each town a line reaches
    if (room() && has('railways') && v.railEnds > 0 && count('station') === 0) tryBuild('station', () => this._placeStation(v));
    // Computing: a research campus in the capital and the cities
    if (room() && has('computing') && (city || isCap) && count('campus') === 0) tryBuild('campus', out('campus', 3, 4));
    // Skyscrapers rise at city centres (one office tower in a big town)
    if (room() && has('skyscrapers') && (city || (town && pop >= 40)) && count('skyscraper') < (isCap ? 3 : city ? 2 : 1) && v.housing - pop < 10) tryBuild('skyscraper', () => this.placeAlongRoad(v, 'skyscraper', this._bias(v, 'market')));
    // Arcology: a whole city in one green tower
    if (room() && has('arcology') && (isCap || city) && count('arcology') === 0 && rc('arcology') < 2) tryBuild('arcology', out('arcology', 4, 7));
    // Flight: airfields; Jets: airports
    if (room() && has('flight') && (isCap || city) && count('airfield') + count('airport') === 0 && rc('airfield') + rc('airport') < Math.max(1, Math.ceil(towns / 3))) tryBuild('airfield', out('airfield', 5, 8)) && this._airZoneBuild();
    if (room() && has('jets') && (isCap || city) && count('airport') === 0 && rc('airport') < (towns >= 6 ? 2 : 1)) tryBuild('airport', () => this._placeAirport(v));
    // Container Shipping: a port with cranes in a harbour town
    if (room() && has('containers') && v.coastal && town && count('docks') > 0 && count('containerport') === 0) tryBuild('containerport', () => this._placeDocks(v, 'containerport'));
    // Rocketry: a launch pad; Orbital Industry: a spaceport (far out of town)
    if (room() && has('rocketry') && (isCap || city) && rc('launchpad') === 0) tryBuild('launchpad', out('launchpad', 6, 12));
    if (room() && has('orbital') && (isCap || city) && rc('spaceport') === 0) tryBuild('spaceport', out('spaceport', 6, 12));
  },
  // Fields, pens and farm works inside a Modern or Future town's paving
  // (planner _pavedRadius) are given up, a few at a time (its plots and any
  // neighbour's: a hamlet's plots lay inside a grown town), and so are
  // plots round a wonder (fenced fields stood by a Future wonder).
  // A plot is judged by its nearest tile, not its centre (plots straddling
  // the edge kept their inner half). New plots stay out (planner _planPlot).
  _clearTownFarms(v) {
    const w = this.world;
    const core = this._pavedRadius(v);
    const near = (q, x, z, r) => Math.hypot(Math.max(q.x0 - x, 0, x - q.x1 - 1), Math.max(q.y0 - z, 0, z - q.y1 - 1)) < r;
    const mons = [];
    for (const b of v.buildings) if (b.alive && BUILDING_TYPES[b.type]?.monument) mons.push(b);
    let n = 0;
    const nearV = [];
    for (const u of this.villages) if (u?.alive && Math.abs(u.cx - v.cx) < core + 30 && Math.abs(u.cz - v.cz) < core + 30) nearV.push(u);
    for (const u of nearV) {
      if (!u.plots?.length) continue;
      for (const p of [...u.plots]) {
        let drop = near(p, v.cx, v.cz, core);
        for (const m of mons) if (!drop && Math.max(p.x0 - (m.tx + m.w), m.tx - p.x1 - 1, p.y0 - (m.ty + m.h), m.ty - p.y1 - 1) < 3) drop = true;
        if (!drop) continue;
        for (const i of [...p.tiles]) {
          this._removePlotTile(i);
          const x = i % w.w,
            y = (i / w.w) | 0;
          if (w.flora[i] === FLORA.WHEAT) w.setFlora(x, y, FLORA.NONE);
          if (w.type[i] === TILE.FARMLAND) w.setType(x, y, TILE.GRASS);
        }
        if (++n >= 2) return;
      }
    }
    // its pens, silos, barns and granaries inside the paving, out to its
    // edge (they were kept within a tile and a half of it, by the
    // apartments); they are raised again beyond it (planner _placeOutskirts)
    const p = v.buildings.find((b) => b.alive && FARM_WORKS.has(b.type) && !b.constructing && Math.hypot(b.x - v.cx, b.z - v.cz) < core);
    if (p) {
      this.destroyBuilding(p, 'cancelled');
      p.ruinT -= YEAR * 10; // no ruin: cleared on the next sweep
    }
  },
  // The Industrial core of a busy village (about 20 people) of an era-4+
  // realm: a brick factory on the edge of town, a terrace of row houses for
  // its workers, and a station where a rail line ends in town. These come
  // before the newer branches (they used to be starved by them), and a
  // footprint that will not fit is tried again by the wider search.
  _planIndustry(v, K, room, build, count) {
    if ((K.era || 0) < 4) return false;
    const has = (t) => K.techs.has(t);
    const town = v.tier >= 1;
    const city = v.tier >= 2;
    if (!(town || v.pop >= 18)) return false;
    const now = this.game.time.total;
    const fail = v.modernFail || (v.modernFail = {});
    const ok = (type) => !(now - (fail[type] ?? -1e9) < 25);
    const tryBuild = (type, placer) => {
      if (!ok(type)) return false;
      const before = v.buildings.length;
      const r = build(type, placer);
      if (!r && v.need !== type && v.buildings.length === before) fail[type] = now;
      return r;
    };
    const zoned = has('zoning');
    const industry = has('industry') || (K.era || 0) >= 5;
    if (room() && industry && count('factory') < (city ? 2 : 1)) {
      const minR = Math.max(zoned ? 7 : 3, v.radius * 0.5),
        maxR = v.buildRadius + (zoned ? 9 : 5);
      tryBuild('factory', () => this._placeOutskirts(v, 'factory', minR, maxR, null, null) || this.placeAlongRoad(v, 'factory', this._bias(v, 'workshop')) || this._placeWide(v, 'factory', v.buildRadius * 0.6, v.buildRadius + 10));
    }
    // (a terrace row for each block of the main street: one or two row
    // houses left a 42-building Industrial town reading as a village)
    if (room() && industry && count('factory') > 0 && count('rowhouse') < 2 + 2 * v.tier && (v.housing - v.pop < 6 || count('rowhouse') < 2)) tryBuild('rowhouse');
    if (room() && has('railways') && v.railEnds > 0 && count('station') === 0) {
      // at the edge of town where the line comes in (never in the core)
      tryBuild('station', () => this._placeStation(v));
    }
    // short of the gold or stone for them: save up (true skips the newer works)
    return v.need === 'factory' || v.need === 'station';
  },
  // A big footprint (airport, arcology, spaceport) beyond the fields: more
  // tries than _placeOutskirts, on ground that may be levelled more.
  _placeWide(v, type, minR, maxR) {
    const def = BUILDING_TYPES[type];
    const rng = this.rng;
    let best = null,
      bs = Infinity;
    for (let k = 0; k < 140; k++) {
      const a = rng.float(0, Math.PI * 2);
      const r = rng.float(minR, maxR);
      const x = Math.floor(v.cx + Math.cos(a) * r),
        y = Math.floor(v.cz + Math.sin(a) * r);
      const rot = rng.int(0, 3);
      const fw = rot & 1 ? def.h : def.w,
        fh = rot & 1 ? def.w : def.h;
      if (!this.world.inBounds(x, y) || this.landId[y * this.world.w + x] !== v.landId) continue;
      if (!this._footprintOK(x, y, fw, fh, 0.6 + 0.3 * Math.max(fw, fh))) continue;
      const st = this._footprintStats(x, y, fw, fh);
      const s = st.slope * 2 + st.trees * 0.5 + r * 0.15 + rng.next() * 2;
      if (s < bs) (bs = s), (best = { x, y, rot });
    }
    if (!best) return null;
    const b = this.addBuilding(v, type, best.x, best.y, best.rot);
    const dx = Math.floor(b.doorX),
      dz = Math.floor(b.doorZ);
    if (this.world.inBounds(dx, dz)) this._connectToRoads(v, dx, dz);
    return b;
  },
  // A town's railway station: at the edge of town where its line comes in
  // (the line's buffer stop out there, until the station stands), its
  // platform turned along the way the line runs in; never in the core.
  _placeStation(v) {
    const def = BUILDING_TYPES.station;
    const w = this.world;
    // where the line ends in this town now
    let ex = null,
      ez = null,
      bd = Infinity;
    for (const s of this.railNet || []) {
      if (s.kind !== 'rail' || s.kingdom !== v.kingdom) continue;
      const n = s.pts.length / 2;
      const ends = [];
      if (s.town === v.id) ends.push(n - 1);
      if (s.parent < 0) ends.push(0);
      for (const i of ends) {
        const x = s.pts[i * 2],
          z = s.pts[i * 2 + 1];
        const d = Math.hypot(x - v.cx, z - v.cz);
        if (d < bd && d < ((this._conurbs().get(v.id)?.n || 1) > 1 ? 45 : (v.buildRadius || 8) * 1.8 + 6)) (bd = d), (ex = x), (ez = z);
      }
    }
    const R0 = Math.max(4, (v.buildRadius || v.radius || 6) * 0.8);
    const inConurb = (this._conurbs().get(v.id)?.n || 1) > 1;
    if (ex == null) return inConurb ? null : this._placeOutskirts(v, 'station', R0, (v.buildRadius || 6) + 3, null, null);
    // the way out of town at that end (the platform runs along it)
    const ox = ex - v.cx,
      oz = ez - v.cz;
    const oL = Math.hypot(ox, oz) || 1;
    const ux = ox / oL,
      uz = oz / oL;
    const rc = Math.max(3, (v.radius || 6) * 0.55);
    const conurb = (this._conurbs().get(v.id)?.n || 1) > 1;
    if (conurb) this._railBlocks();
    let best = null,
      bs = Infinity;
    for (let dz = -5; dz <= 5; dz++)
      for (let dx = -5; dx <= 5; dx++)
        for (const rot of [0, 1]) {
          const fw = rot & 1 ? def.h : def.w,
            fh = rot & 1 ? def.w : def.h;
          const x = Math.floor(ex + dx - fw / 2 + 0.5),
            y = Math.floor(ez + dz - fh / 2 + 0.5);
          const cx = x + fw / 2,
            cz = y + fh / 2;
          const dc = Math.hypot(cx - v.cx, cz - v.cz);
          // (round 25: at the edge of town, not in among its blocks, so the
          // line never has to wind in through them)
          if (dc < Math.max(rc + 1.5, (v.buildRadius || v.radius || 6) * 0.8)) continue;
          // (round 27: in a conurbation, on its outer edge only)
          if (conurb && this._deepInConurb(cx, cz, 2.5)) continue;
          if (!this._footprintOK(x, y, fw, fh, 0.9)) continue;
          // the long side along the way out (rot 0: along x)
          const ax = rot & 1 ? 0 : 1,
            az = rot & 1 ? 1 : 0;
          const across = Math.abs(ax * uz - az * ux);
          const st = this._footprintStats(x, y, fw, fh);
          const sc = Math.hypot(cx - ex, cz - ez) + across * 2.5 + st.slope * 3 + st.trees * 0.3 + this.rng.next() * 0.5;
          if (sc < bs) (bs = sc), (best = { x, y, rot, ax, az });
        }
    if (!best) return conurb ? null : this._placeOutskirts(v, 'station', R0, (v.buildRadius || 6) + 3, ex, ez);
    // the door (+Z of the model) faces the town; the track runs behind it
    let rot = best.rot;
    const [fx, fz] = rot === 0 ? [0, 1] : [1, 0];
    if (fx * (v.cx - (best.x + 0.5)) + fz * (v.cz - (best.y + 0.5)) < 0) rot += 2;
    const b = this.addBuilding(v, 'station', best.x, best.y, rot);
    const dx = Math.floor(b.doorX),
      dz = Math.floor(b.doorZ);
    if (w.inBounds(dx, dz)) this._connectToRoads(v, dx, dz);
    return b;
  },
  // An airport on flat, open ground beyond the town: its whole plot and a
  // ring round it level, dry and clear of buildings, no track or highway
  // within its clear zone, and no hill rising off either end of the runway
  // (round 18: a short strip squeezed into a canyon floor under cliffs,
  // wrapped by a rail loop).
  _placeAirport(v, type = 'airport') {
    const def = BUILDING_TYPES[type];
    const w = this.world;
    const W = w.w;
    const rng = this.rng;
    const minR = Math.max(6, (v.buildRadius || 8) * 0.8),
      maxR = (v.buildRadius || 8) + 30;
    const M = AIR_CLEAR;
    let best = null,
      bs = Infinity;
    // (flat ground first; a little rougher if a realm has none near)
    for (let k = 0; k < 480 && !(k === 320 && best); k++) {
      const L = k < 320 ? { fp: 0.5, ring: 1.1, rise: 1.4 } : { fp: 0.9, ring: 1.9, rise: 2.4 };
      const a = rng.float(0, Math.PI * 2);
      const r = rng.float(minR, maxR);
      const rot = rng.int(0, 3);
      const fw = rot & 1 ? def.h : def.w,
        fh = rot & 1 ? def.w : def.h;
      const x = Math.floor(v.cx + Math.cos(a) * r - fw / 2),
        y = Math.floor(v.cz + Math.sin(a) * r - fh / 2);
      if (x < M + 2 || y < M + 2 || x + fw + M + 2 > w.w || y + fh + M + 2 > w.h) continue;
      if (this.landId[y * W + x] !== v.landId) continue;
      // (open ground or the town's own fields: an airport may take over
      // field plots, which ringed every town and left no room)
      let fmin = Infinity,
        fmax = -Infinity,
        ok = true;
      for (let yy = y; yy < y + fh && ok; yy++)
        for (let xx = x; xx < x + fw; xx++) {
          const i = yy * W + xx;
          if (!(this._tileFree(i) || (this.use[i] === USE.PLOT && !this.railMask?.[i] && w.height[i] >= SEA_LEVEL + 0.05))) {
            ok = false;
            break;
          }
          fmin = Math.min(fmin, w.height[i]);
          fmax = Math.max(fmax, w.height[i]);
        }
      if (!ok || fmax - fmin > L.fp) continue;
      // the plot and its clear zone: level, open, no line, no building
      let hmin = Infinity,
        hmax = -Infinity,
        trees = 0,
        bad = false;
      for (let yy = y - M; yy < y + fh + M && !bad; yy++)
        for (let xx = x - M; xx < x + fw + M; xx++) {
          const i = yy * W + xx;
          if (this.railMask?.[i]) {
            bad = true;
            break;
          }
          const inner = xx >= x - 1 && xx <= x + fw && yy >= y - 1 && yy <= y + fh;
          if (inner && this.use[i] === USE.BUILDING) {
            bad = true;
            break;
          }
          const h = w.height[i];
          if (h < SEA_LEVEL) continue;
          if (h < hmin) hmin = h;
          if (h > hmax) hmax = h;
          if (FLORA_INFO[w.flora[i]]?.isTree) trees++;
        }
      if (bad || hmax - hmin > L.ring) continue;
      // the runway's approaches: four tiles off each end, no rise over it
      const base = w.height[(y + (fh >> 1)) * W + x + (fw >> 1)];
      const along = fw >= fh;
      let rise = 0;
      for (let e = 1; e <= 5 && !bad; e++)
        for (const sd of [-1, 1]) {
          const px = along ? (sd < 0 ? x - M - e : x + fw + M + e - 1) : x + (fw >> 1),
            py = along ? y + (fh >> 1) : sd < 0 ? y - M - e : y + fh + M + e - 1;
          if (!w.inBounds(px, py)) continue;
          rise = Math.max(rise, w.height[py * W + px] - base);
        }
      if (rise > L.rise) continue;
      // no street or building off either end of the runway, and few beside it
      let roads = 0;
      for (let yy = y - M; yy < y + fh + M && !bad; yy++)
        for (let xx = x - M - 2; xx < x + fw + M + 2; xx++) {
          if (yy < y - M || !w.inBounds(xx, yy)) continue;
          const u = this.use[yy * W + xx];
          if (u !== USE.ROAD && u !== USE.BUILDING) continue;
          const ox = xx < x ? x - xx : xx >= x + fw ? xx - x - fw + 1 : 0,
            oy = yy < y ? y - yy : yy >= y + fh ? yy - y - fh + 1 : 0;
          const end = along ? ox > 0 && oy <= 1 : oy > 0 && ox <= 1;
          if (end) bad = true;
          else if (ox <= M && oy <= M) roads++;
        }
      if (!along)
        for (let yy = y - M - 2; yy < y + fh + M + 2 && !bad; yy++)
          for (let xx = x - 1; xx <= x + fw; xx++) {
            if (!w.inBounds(xx, yy) || (yy >= y && yy < y + fh)) continue;
            const u = this.use[yy * W + xx];
            if (u === USE.ROAD || u === USE.BUILDING) bad = true;
          }
      if (bad) continue;
      const st = this._footprintStats(x, y, fw, fh);
      const sc = st.slope * 4 + (hmax - hmin) * 2 + rise * 1.5 + trees * 0.05 + roads * 0.15 + r * 0.06 + rng.next();
      if (sc < bs) (bs = sc), (best = { x, y, rot });
    }
    if (!best) return null;
    {
      const fw = best.rot & 1 ? def.h : def.w,
        fh = best.rot & 1 ? def.w : def.h;
      for (let yy = best.y; yy < best.y + fh; yy++)
        for (let xx = best.x; xx < best.x + fw; xx++) {
          const i = yy * W + xx;
          if (this.use[i] !== USE.PLOT) continue;
          this._removePlotTile(i);
          if (w.flora[i] === FLORA.WHEAT) w.setFlora(xx, yy, FLORA.NONE);
        }
    }
    const b = this.addBuilding(v, type, best.x, best.y, best.rot);
    this._airZoneBuild();
    const dx = Math.floor(b.doorX),
      dz = Math.floor(b.doorZ);
    if (w.inBounds(dx, dz)) this._connectToRoads(v, dx, dz);
    return b;
  },
  // The clear zone round every airport and airfield (round 20: a street ran
  // right up to the runway's end and a cluster of silos stood beside the
  // apron): airZone[i] 1 beside the plot (no building or plot; a street
  // only at a high price: planner._tileFree, _roadCost), 2 off either end of
  // the runway (no street at all)
  _airZoneBuild() {
    const w = this.world;
    const W = w.w,
      N = W * w.h;
    if (!this.airZone || this.airZone.length !== N) this.airZone = new Uint8Array(N);
    const Z = this.airZone;
    Z.fill(0);
    for (const b of this.buildings) {
      if (!b.alive || (b.type !== 'airport' && b.type !== 'airfield')) continue;
      const M = b.type === 'airport' ? AIR_CLEAR : 2;
      const E = M + (b.type === 'airport' ? 3 : 2); // the approaches off the ends
      const along = b.w >= b.h; // the runway runs along the plot's long side
      for (let y = b.ty - E; y < b.ty + b.h + E; y++)
        for (let x = b.tx - E; x < b.tx + b.w + E; x++) {
          if (!w.inBounds(x, y)) continue;
          if (x >= b.tx && x < b.tx + b.w && y >= b.ty && y < b.ty + b.h) continue;
          const ox = x < b.tx ? b.tx - x : x >= b.tx + b.w ? x - b.tx - b.w + 1 : 0,
            oy = y < b.ty ? b.ty - y : y >= b.ty + b.h ? y - b.ty - b.h + 1 : 0;
          // off an end: beyond the short side, within a tile of the runway's line
          const end = along ? ox > 0 && oy <= 1 : oy > 0 && ox <= 1;
          if (end && (along ? ox : oy) <= E) Z[y * W + x] = 2;
          else if (Math.max(ox, oy) <= M && Z[y * W + x] < 1) Z[y * W + x] = 1;
        }
      // round 25: no tree stands on the plot or within two tiles of it, so
      // the half-size jets on the apron do not park under tree crowns
      for (let y = b.ty - 2; y < b.ty + b.h + 2; y++)
        for (let x = b.tx - 2; x < b.tx + b.w + 2; x++) {
          if (!w.inBounds(x, y)) continue;
          const f = w.flora[y * W + x];
          if (f && (isTreeId(f) || f === FLORA.DEAD_TREE || f === FLORA.STUMP)) w.setFlora(x, y, FLORA.NONE);
        }
    }
  },
  // buildings of each modern type a realm has (cached for a moment)
  // (round 43: counted again at most every RTC_EVERY s, not on every
  // building change: a Year 600 world counted its 3,000 buildings for each
  // town's plan; the planners add what they build to the counts, so only a
  // building lost meanwhile is still counted, for a second or two)
  _realmTypeCount(kid) {
    const t = this.game.time.total;
    const C = this._rtc || (this._rtc = { t: -1, v: -1, by: new Map() });
    if (C.t > t || t - C.t >= RTC_EVERY) {
      C.t = t;
      C.by.clear();
      for (const b of this.buildings) {
        if (!b.alive || !BUILDING_TYPES[b.type].modern) continue;
        let m = C.by.get(b.kingdom);
        if (!m) C.by.set(b.kingdom, (m = new Map()));
        m.set(b.type, (m.get(b.type) || 0) + 1);
      }
    }
    let m = C.by.get(kid);
    if (!m) C.by.set(kid, (m = new Map()));
    return m;
  },

  // ------------------------------------------------------------ the realm at large
  // Every 2 s (from _unlockTick).
  _modernTick(dt) {
    const now = this.game.time.total;
    // taller towns, clean water, factories at work
    for (const v of this.villages) {
      if (!v.alive) continue;
      let ww = false,
        apt = 0,
        sky = 0,
        arc = 0,
        fac = 0;
      for (const b of v.buildings) {
        if (!b.alive || b.constructing) continue;
        switch (b.type) {
          case 'waterworks':
            ww = true;
            break;
          case 'apartment':
            apt += b.level;
            break;
          case 'skyscraper':
            sky++;
            break;
          case 'arcology':
            arc++;
            break;
          case 'factory':
            fac++;
            break;
        }
      }
      v.hasWaterworks = ww;
      v.tallMul = Math.min(2, 1 + (ww ? 0.1 : 0) + Math.min(4, apt) * 0.08 + Math.min(3, sky) * 0.12 + Math.min(1, arc) * 0.45);
      // a factory's wares sell in the realm's markets
      if (fac && !(v.blackoutUntil > now)) v.gold += fac * 0.05 * dt * this.techMod(v.kingdom, 'gold'); // (idle in a blackout)
    }
    const F = this.game.fleet;
    for (const k of this.kingdoms) {
      if (!k.alive || !k.villages.length || !this._anyModern(k)) continue;
      const has = (t) => k.techs.has(t);
      const T = k.modT || (k.modT = { rail: now - 10, power: 0, train: 0, car: 0, air: 0, space: 0 });
      this._gearUp(k);
      if (has('fusion') && k.fusionAt == null) k.fusionAt = now;
      // (round 35) the rail survey and the power grid wait their turn: one
      // realm's a tick (Civilization._realmJobs)
      if (has('railways') && now - T.rail > 20) {
        T.rail = now;
        this._realmJob('rail', k);
      }
      if (has('electricity') && now - T.power > 15) {
        T.power = now;
        this._realmJob('power', k);
      }
      // (round 45) the Atomic era's highways between towns, a realm's turn
      if ((k.era || 0) >= 6 && now - (T.hw ?? -1e9) > 30) {
        T.hw = now;
        this._realmJob('hw', k);
      }
      if (F?.requestTrain && now - T.train > 8) {
        T.train = now;
        for (const l of this.rails) if (l.kingdom === k.id && this.rng.chance(0.5)) F.requestTrain({ kingdom: k.id, line: l.id, reverse: this.rng.chance(0.5) });
      }
      if (has('combustion') && F?.requestCar && now - T.car > 12) {
        T.car = now;
        let cars = 0;
        for (const x of F.list) if (x.alive && x.kingdom === k.id && x.model === 'car') cars++;
        for (const vid of k.villages) {
          const v = this.villages[vid];
          if (!v?.alive || v.tier < 1 || cars >= 1 + k.villages.length / 3) continue;
          if (this.rng.chance(0.5) && F.requestCar({ kingdom: k.id, village: vid })) cars++;
        }
      }
      if (has('flight') && now - T.air > 15) {
        T.air = now;
        this._airDecisions(k);
      }
      if (has('rocketry') && now - T.space > 10) {
        T.space = now;
        this._spaceDecisions(k);
      }
    }
    // lines whose towns are gone are taken up
    let gone = null;
    for (const l of this.rails) {
      const a = this.villages[l.a],
        b = this.villages[l.b];
      if (!a?.alive || !b?.alive) {
        l.dead = true;
        (gone || (gone = new Set())).add(l.kingdom);
      } else if (a.kingdom === b.kingdom && a.kingdom !== l.kingdom) l.kingdom = a.kingdom; // conquered with its towns
    }
    if (gone) {
      this.rails = this.rails.filter((l) => !l.dead);
      this._railEnds(gone);
      this.infraVersion++;
    }
    this._breadthTick(dt);
  },

  // ------------------------------------------------------------ soldiers
  // Gear follows the era: muskets, then rifles and helmets, fatigues, and
  // armoured suits. Musketeers and their heirs shoot from a few paces off.
  _gearUp(k) {
    const era = k.era || 0;
    const gear = era >= 7 ? 'suit' : era >= 6 ? 'fatigues' : era >= 5 ? 'rifle' : k.techs.has('gunpowder') ? 'musket' : null;
    if (!gear) return;
    let n = 0;
    for (const vid of k.villages) {
      const v = this.villages[vid];
      if (!v?.alive) continue;
      for (const u of v.members) {
        if (!u.alive || !u.data) continue;
        if (u.job === 'soldier') {
          if (u.data.gear !== gear) {
            u.data.gear = gear;
            u.data.reach = REACH[gear];
          }
          n++;
        } else if (u.data.gear) {
          delete u.data.gear;
          delete u.data.reach;
        }
      }
      // Gunpowder: the wall towers become star-shaped bastions
      if (v.wallsPlanned)
        for (const b of v.buildings)
          if (b.alive && b.type === 'tower' && !b.bastion) {
            b.bastion = true;
            this.version++;
            this._firstUse(k, 'bastion', { x: b.x, z: b.z });
          }
    }
    if (n) this._firstUse(k, gear);
  },

  // ------------------------------------------------------------ railways
  // Each realm's lines form one network per kind (rail on the ground, maglev
  // on a raised guideway): a tree grown from the station of the town most
  // lines start from. A town is joined to the nearest point of its realm's
  // network by a branch that leaves the trunk at a switch and runs on gentle
  // curves (a minimum radius) to the platform of its station, so lines that
  // share a corridor share one track and end at a buffer stop by a platform.
  // Maglev: lines between cities move onto a guideway of their own (straight
  // country, wide curves, a flyover where two guideways cross). Atomic era:
  // a highway beside the lines, a tile off the rail bed.
  // (round 43) The survey, the trial build and the network build are
  // generators that yield between their searches: the realm's turn
  // (Civilization._realmJobs) runs them a few milliseconds a tick, taking
  // up where they stopped, so a survey of 80 ms no longer lands in one
  // tick. The routes are the same; the plain calls run them to the end.
  _surveyRail(k) {
    return runGen(this._surveyRailG(k));
  },
  *_surveyRailG(k) {
    const cap = this.villages[k.capital];
    if (!cap?.alive) return;
    // (round 37) at most one network build a survey: a realm whose network
    // had to be laid again first tries its new line on its next turn, a few
    // ticks on (round 35: a survey could lay the network three times in one
    // tick, and every realm's again in the next frame)
    if ((yield* this._railNetCheckG(k)) && this._railAgain(k)) return;
    const reach = 90 * Math.sqrt(Math.max(1, this.budget.area));
    // 1. a new line
    let best = null,
      bd = Infinity;
    // (round 37: a town whose line was refused lately is passed over for
    // the next nearest; it held up every other line of its realm for good)
    const fails0 = k.railFail || {};
    for (const vid of k.villages) {
      const v = this.villages[vid];
      if (!v?.alive || v === cap || v.landId !== cap.landId || this.railBetween(cap.id, v.id) || this._sameConurb(cap.id, v.id)) continue;
      if (v.pop < 14 && !k.roadLinks?.has(vid)) continue;
      if (this.game.time.total - (fails0[vid] ?? -1e9) < YEAR * 8) continue;
      const d = Math.hypot(v.cx - cap.cx, v.cz - cap.cz) - (k.roadLinks?.has(vid) ? 20 : 0);
      if (d < bd && d < reach) (bd = d), (best = v);
    }
    if (best) {
      const fails = k.railFail || (k.railFail = {});
      if (!(this.game.time.total - (fails[best.id] ?? -1e9) < YEAR * 8)) {
        const l = { id: this._nextLine++, kind: 'rail', kingdom: k.id, a: cap.id, b: best.id, pts: null, highway: false, built: this.game.time.total, survey: true };
        this.rails.push(l);
        // (round 33) a trial: the new line is kept only when every line the
        // realm already runs is still laid with it (round 32: a new line's
        // track took the corridor of an old one, which was dropped as dead,
        // and the network shrank to half its size as pairs traded places)
        // (round 37: the network as it stood is put back as it was when
        // the trial fails, not laid again; when it holds, the trial's network
        // is the realm's, and no other realm's is laid again)
        const saved = this._railSave(k);
        const broke = yield* this._railTryG(k);
        l.survey = false;
        if (l.pts && !broke) {
          this._railEnds();
          this.infraVersion++;
          this._firstUse(k, 'rail', { x: (cap.cx + best.cx) / 2, z: (cap.cz + best.cz) / 2 });
          return;
        }
        this.rails = this.rails.filter((x) => x !== l);
        this._railRestore(k, saved);
        fails[best.id] = this.game.time.total;
        if (this._railAgain(k)) return;
      }
    }
    // 2. Maglev: a line between cities moves onto a guideway
    // (one trunk to the farthest city, then at most one branch: never a web)
    if (k.techs.has('maglev') && this.rails.filter((x) => x.kingdom === k.id && x.kind === 'maglev').length < 2) {
      let l = null,
        ld = 14;
      for (const x of this.rails) {
        if (x.kingdom !== k.id || x.kind !== 'rail' || x.noMaglev || !x.pts) continue;
        const A = this.villages[x.a],
          B = this.villages[x.b];
        if (!(A?.tier >= 1 && B?.tier >= 1)) continue;
        const d = Math.hypot(A.cx - B.cx, A.cz - B.cz);
        if (d > ld) (ld = d), (l = x);
      }
      if (l) {
        const saved = this._railSave(k);
        l.kind = 'maglev';
        l.maglevAt = this.game.time.total;
        // (round 33: a trial, as a new line: a guideway that could not be
        // laid, or whose corridor broke another line, goes back to rail and
        // is never tried as a guideway again)
        if ((yield* this._railTryG(k)) || !l.pts) {
          l.kind = 'rail';
          l.noMaglev = true;
          this._railRestore(k, saved);
        }
        this.infraVersion++;
        if (l.kind === 'maglev') this._firstUse(k, 'maglev', { x: l.pts?.[0] ?? cap.cx, z: l.pts?.[1] ?? cap.cz });
        return;
      }
    }
    // 3. Atomic era: highways beside the lines
    if ((k.era || 0) >= 6 && this.law('civRoads')) {
      const l = this.rails.find((x) => x.kingdom === k.id && !x.highway && x.kind === 'rail');
      if (l) {
        l.highway = true;
        yield* this._railNetBuildG(k);
        const n = this._widenAlong(k);
        this.infraVersion++;
        if (n > 6) this._firstUse(k, 'highway', { x: l.pts?.[0] ?? cap.cx, z: l.pts?.[1] ?? cap.cz });
      }
    }
  },
  // the number of lines ending in each town (a station rises where one
  // does); dirty: the realms (ids) whose networks are laid again before
  // they are next drawn (round 37: every realm's was, on any change)
  _railEnds(dirty = null) {
    for (const v of this.villages) v.railEnds = 0;
    for (const l of this.rails) {
      const a = this.villages[l.a],
        b = this.villages[l.b];
      if (a) a.railEnds++;
      if (b) b.railEnds++;
    }
    const D = this._netDirtyK || (this._netDirtyK = new Set());
    for (const kid of dirty || []) D.add(kid);
    this._netDirty = true;
  },
  // (round 37) a survey that did its network build this turn carries on in
  // a later tick (Civilization._realmJob); false when the realms do not
  // take turns
  _railAgain(k) {
    if (globalThis.__realmJobsOff || !this._realmJob) return false;
    this._realmJob('rail', k);
    return true;
  },
  // (round 37) the realm's network as it stands, to put back after a trial
  _railSave(k) {
    return { net: this.railNet || [], sig: this._netSig?.[k.id], pts: this.rails.filter((l) => l.kingdom === k.id).map((l) => [l, l.pts]) };
  },
  _railRestore(k, S) {
    this.railNet = S.net;
    for (const [l, p] of S.pts) l.pts = p;
    (this._netSig || (this._netSig = {}))[k.id] = S.sig;
    this._railYIndex();
    this._railMaskBuild();
  },
  // The drawn network: [{kind, kingdom, pts [x, z, ...] (track centre, a
  // point every 0.4 tiles), junction (leaves its parent at a switch),
  // start / end {x, z, station} (a terminus: buffer stop, and a platform
  // unless the town's station has one), lift [..] (maglev: height added at
  // each point for a flyover) or null, hw (0/1 per point: a highway beside
  // it, HW_OFF to the right) or null}]
  railSegs() {
    // (round 43: not while a survey is under way: it holds the network's
    // scratch grids, and its build replaces the realm's stretches anyway)
    if (this._netDirty && !this._railRun) {
      this._netDirty = false;
      const ks = new Set(this.rails.map((l) => l.kingdom));
      const n0 = (this.railNet || []).length;
      this.railNet = (this.railNet || []).filter((s) => ks.has(s.kingdom));
      const D = this._netDirtyK;
      if (D?.size) {
        for (const kid of D) if (ks.has(kid) && this.kingdoms[kid]) this._railNetBuild(this.kingdoms[kid]);
        D.clear();
      } else if (this.railNet.length !== n0) {
        this._railYIndex();
        this._railMaskBuild();
      }
    }
    return this.railNet || [];
  },
  // rebuild a realm's network when its lines or their stations change
  // (true when it did)
  _railNetCheck(k) {
    return runGen(this._railNetCheckG(k));
  },
  *_railNetCheckG(k) {
    if (this._conurbTidy(k)) this.infraVersion++;
    if ((this._netSig || {})[k.id] !== this._railSig(k)) {
      yield* this._railNetBuildG(k);
      this.infraVersion++;
      return true;
    }
    return false;
  },
  _railSig(k) {
    // (and the size of the realm's towns: a town that grows out over a
    // line has it re-routed round its new edge)
    let s = '';
    for (const vid of k.villages) {
      const v = this.villages[vid];
      if (v?.alive) s += Math.round(Math.max(v.radius || 6, (v.buildRadius || 0) + 1) / 2) + '.';
    }
    s += '|';
    for (const l of this.rails) {
      if (l.kingdom !== k.id) continue;
      s += l.id + l.kind[0] + (l.highway ? 'h' : '');
      for (const vid of [l.a, l.b]) s += ':' + (this._stationOf(this.villages[vid])?.id ?? '-');
      s += ',';
    }
    return s;
  },
  _stationOf(v) {
    if (!v?.buildings) return null;
    for (const b of v.buildings) if (b.alive && b.type === 'station') return b;
    return null;
  },
  // where a line ends in a town: along the back of its station's platform,
  // or (no station yet) at the hall door
  _railTerm(kind, v) {
    let s = this._stationOf(v);
    if (s && this._deepInConurb(s.x, s.z, 3)) s = null;
    if (s) {
      const r = s.rotation || 0,
        S = BUILDING.scale;
      return { x: s.x + Math.sin(r) * ST_Z * S, z: s.z + Math.cos(r) * ST_Z * S, dx: Math.cos(r), dz: -Math.sin(r), half: ST_HALF * S, station: true };
    }
    const x = v.hall?.alive ? v.hall.doorX : v.cx,
      z = v.hall?.alive ? v.hall.doorZ : v.cz;
    // (no station yet: the line stops at the edge of town, where the
    // station will stand, instead of running in to the square)
    return { x, z, dx: 0, dz: 0, half: 0, station: false, stop: clamp((v.buildRadius || v.radius || 6) * 0.95, 4, 14), conurb: (this._conurbs().get(v.id)?.n || 1) > 1 };
  },
  // a terminus turned toward (qx, qz): [buffer, platform entry], the unit
  // vector out of it and the lead point the line curves in from
  _railOrient(T, qx, qz, lead) {
    if (T.station) {
      const sg = (qx - T.x) * T.dx + (qz - T.z) * T.dz >= 0 ? 1 : -1;
      const ex = T.dx * sg,
        ez = T.dz * sg;
      const E = [T.x + ex * T.half, T.z + ez * T.half];
      return { pts: [[T.x - ex * T.half, T.z - ez * T.half], E], lead: [E[0] + ex * lead, E[1] + ez * lead] };
    }
    const L = Math.hypot(qx - T.x, qz - T.z) || 1;
    const ex = (qx - T.x) / L,
      ez = (qz - T.z) / L;
    let st = Math.min(T.stop || 0, T.conurb ? L - 2 : L * 0.6);
    // the buffer stop never stands in a street or on a plot: on along the
    // way out to the first open ground
    const w = this.world;
    // (round 27: in a conurbation, on out to its outer edge)
    for (let k = 0; k < 50; k++) {
      const tx = Math.floor(T.x + ex * st),
        tz = Math.floor(T.z + ez * st);
      if (!w.inBounds(tx, tz)) break;
      const u = this.use[tz * w.w + tx];
      const b = this._railBlk?.[tz * w.w + tx];
      if (b === 253 && st < L - 1) {
        st += 0.6;
        continue;
      }
      if (k >= 10 || (u !== USE.ROAD && u !== USE.BUILDING && !(b >= 254))) break;
      st += 0.6;
    }
    // (round 35) never out over the water: a town on a shore met from the
    // sea side had its buffer stop and platform on a bridge stub in the
    // strait; back toward the town to dry land
    while (st > 0.4 && w.heightAt(T.x + ex * st, T.z + ez * st) < SEA_LEVEL + 0.05) st -= 0.4;
    const x = T.x + ex * st,
      z = T.z + ez * st;
    return { pts: [[x, z]], lead: [x + ex * lead * 0.6, z + ez * lead * 0.6] };
  },
  _railNetBuild(k, depth = 0) {
    return runGen(this._railNetBuildG(k, depth));
  },
  // (round 43) Yields after the town grid, each search and each stretch's
  // levels. The lines take their new routes, and the network its new
  // stretches, together at the end: until then trains and the renderer see
  // the network as it stood; the planner keeps clear of the stretches laid
  // so far (_railPend).
  *_railNetBuildG(k, depth = 0) {
    const w = this.world;
    const N = w.w * w.h;
    if (!this._railTmp || this._railTmp.length !== N) this._railTmp = new Uint8Array(N);
    const mask = this._railTmp;
    mask.fill(0);
    // (the tiles one to three off this network's own track: _railCost)
    if (!this._railNear || this._railNear.length !== N) this._railNear = new Uint8Array(N);
    this._railNear.fill(0);
    (this._netSig || (this._netSig = {}))[k.id] = this._railSig(k);
    const out = (this.railNet || []).filter((s) => s.kingdom !== k.id);
    const routes = new Map();
    this._railBlocks();
    yield;
    for (const kind of ['rail', 'maglev']) {
      const lines = this.rails.filter((l) => l.kingdom === k.id && l.kind === kind);
      if (!lines.length) continue;
      this._railCorridor(k, kind, out);
      yield;
      const cnt = new Map();
      for (const l of lines) cnt.set(l.a, (cnt.get(l.a) || 0) + 1);
      let root = lines[0].a;
      for (const [vid, c] of cnt) if (c > cnt.get(root)) root = vid;
      const R = this.villages[root];
      if (!R) continue;
      const towns = [];
      for (const l of lines) for (const t of [l.a, l.b]) if (t !== root && !towns.includes(t) && this.villages[t]) towns.push(t);
      const d2 = (t) => Math.hypot(this.villages[t].cx - R.cx, this.villages[t].cz - R.cz);
      towns.sort((a, b) => d2(a) - d2(b));
      const tree = [];
      const at = new Map();
      for (const t of towns) {
        // (round 31: a branch that cannot be laid is tried once more with
        // the last-resort rules, see _railBranch's retry; a quarter of the
        // lines had no track at Year 600 and stayed listed for good)
        // (round 33: a town whose lines all run already is held to the looser limit)
        const loose = lines.every((l) => (l.a !== t && l.b !== t) || !l.survey);
        const seg = (yield* this._railBranchG(kind, k, R, this.villages[t], tree, mask, false, loose)) || (yield* this._railBranchG(kind, k, R, this.villages[t], tree, mask, true, loose));
        if (!seg) continue;
        this._railPendMark(seg);
        at.set(t, tree.length);
        tree.push(seg);
      }
      // the route from the root to the end of each segment
      const pre = (si) => {
        const s = tree[si];
        if (s.parent < 0) return [];
        return pre(s.parent).concat(tree[s.parent].pts.slice(0, s.at * 2));
      };
      const route = (t) => (at.has(t) ? pre(at.get(t)).concat(tree[at.get(t)].pts) : null);
      for (const l of lines) {
        let P = null;
        if (l.a === root) P = route(l.b);
        else if (l.b === root) P = route(l.a) && revPts(route(l.a));
        else if (route(l.a) && route(l.b)) P = revPts(route(l.a)).concat(route(l.b));
        routes.set(l, P && P.length >= 4 ? P : null); // (trains run on these points: the track's centre)
        // a highway along the whole way to the line's town
        const far = l.b === root ? l.a : l.b;
        if (l.highway && at.has(far)) for (let si = at.get(far); si >= 0; si = tree[si].parent) tree[si].hwOn = true;
      }
      // a second line out of the root's station runs on through its
      // platform past the first line's end: no buffer stop across the rails
      const roots = tree.filter((s) => s.parent < 0 && s.start);
      if (roots.length > 1)
        for (const s of roots)
          for (const o of roots) {
            if (o === s) continue;
            const P = o.pts;
            for (let i = 0; i + 1 < Math.min(P.length, 60); i += 2)
              if (Math.hypot(P[i] - s.start.x, P[i + 1] - s.start.z) < 0.4) {
                s.start.through = true;
                break;
              }
          }
      for (const s of tree) {
        s.up = s.parent >= 0 ? tree[s.parent] : null;
        if (kind === 'rail') s.core = this._railCoreRuns(s);
        trackLevels(w, s, s.up);
        if (s.hwOn) {
          s.hw = this._hwMask(s, out.concat(tree));
          hwLevels(w, s);
          // (round 41: the access streets of the runs built)
          const A = [];
          for (const e of s._hwAcc || []) if (s.hw[e.k] && Number.isFinite(s.hy[e.k])) for (const t of e.tiles) A.push(t);
          s.hwAccess = A.length ? A : null;
          s._hwAcc = null;
        }
        out.push(s);
        yield;
      }
    }
    for (const [l, P] of routes) l.pts = P;
    this.railNet = out;
    this._railYIndex();
    if (depth < 3 && this._railDrop(k)) {
      // (round 37) the lines dropped had no track of their own: when no
      // guideway went back to rail and every stretch laid still serves a
      // line, the network stands as laid (round 35 laid it again, up to
      // three more times in one tick)
      if (this._railDropMag || !this._railNetServes(k)) return yield* this._railNetBuildG(k, depth + 1);
      this._netSig[k.id] = this._railSig(k);
    }
    this._railMaskBuild();
    this._railPendClear();
    if (!this._railTrial) this._hwAccessLay(k);
  },
  // (round 43) the tiles under the stretches of a network build under way,
  // laid in an earlier tick: no building is placed there before the build
  // ends (planner._tileFree); cleared when it does
  _railPendMark(seg) {
    const w = this.world;
    const N = w.w * w.h;
    if (!this._railPend || this._railPend.length !== N) (this._railPend = new Uint8Array(N)), (this._railPendT = []);
    const M = this._railPend,
      T = this._railPendT,
      P = seg.pts;
    for (let i = 0; i + 1 < P.length; i += 2) {
      const tx = Math.floor(P[i]),
        tz = Math.floor(P[i + 1]);
      if (!w.inBounds(tx, tz)) continue;
      const t = tz * w.w + tx;
      if (!M[t]) (M[t] = 1), T.push(t);
    }
  },
  _railPendClear() {
    const M = this._railPend,
      T = this._railPendT;
    if (!M || !T.length) return;
    for (const t of T) M[t] = 0;
    T.length = 0;
  },
  // the tiles under the tracks (trams and buses keep to other streets)
  _railMaskBuild() {
    const w = this.world;
    const N = w.w * w.h;
    const out = this.railNet || [];
    if (!this.railMask || this.railMask.length !== N) this.railMask = new Uint8Array(N);
    this.railMask.fill(0);
    // (8: the rail rides over this tile on a bridge or a viaduct: people
    // and cars pass under it)
    for (const s of out)
      for (let i = 0; i + 1 < s.pts.length; i += 2) {
        const tx = Math.floor(s.pts[i]),
          tz = Math.floor(s.pts[i + 1]);
        if (!w.inBounds(tx, tz)) continue;
        const t = tz * w.w + tx;
        // (round 33: a tunnel under the tile is no matter on the surface)
        if (s.tun?.[i >> 1]) {
          this.railMask[t] |= 8;
          continue;
        }
        if (s.kind !== 'rail') {
          this.railMask[t] |= 2;
          continue;
        }
        const raised = s.ys && s.ys[i >> 1] - Math.max(w.height[t], SEA_LEVEL) > 0.3;
        this.railMask[t] |= raised ? 8 : 1;
      }
    // (round 43) the tiles a raised deck's width overhangs either side of
    // its track (a bridge's girders, a viaduct over a town's core, a
    // guideway): no new building stands there (planner._tileFree reads
    // deckMask; round 42 put a row of houses beside a viaduct, the deck
    // through their roofs)
    if (!this.deckMask || this.deckMask.length !== N) this.deckMask = new Uint8Array(N);
    this.deckMask.fill(0);
    for (const s of out) {
      if (!s.ys) continue;
      const P = s.pts,
        n = P.length / 2;
      for (let i = 0; i < n; i++) {
        if (s.tun?.[i]) continue;
        const x = P[i * 2],
          z = P[i * 2 + 1];
        const tx0 = Math.floor(x),
          tz0 = Math.floor(z);
        if (!w.inBounds(tx0, tz0)) continue;
        if (s.kind === 'rail' && s.ys[i] - Math.max(w.height[tz0 * w.w + tx0], SEA_LEVEL) <= 0.3) continue;
        const [ux, uz] = tanAt(P, i);
        const half = s.kind === 'rail' ? 0.27 : 0.15;
        for (const o of [-half, half]) {
          const ax = Math.floor(x + uz * o),
            az = Math.floor(z - ux * o);
          if (w.inBounds(ax, az)) this.deckMask[az * w.w + ax] = 1;
        }
      }
    }
    // (round 43) the strip a highway would take beside each line, outside
    // the towns' cores (hwStrip): no new building or field takes it, so
    // that when the realm widens its roads (Atomic era) the highway finds
    // its way clear (round 42: farm works, pastures and civic works built
    // beside the lines over two centuries cut every run into stubs)
    if (!this.hwStrip || this.hwStrip.length !== N) this.hwStrip = new Uint8Array(N);
    this.hwStrip.fill(0);
    const core = new Uint8Array(N);
    for (const v of this.villages) {
      if (!v?.alive) continue;
      const r = (v.radius || 6) * 0.85;
      for (let z = Math.max(0, Math.floor(v.cz - r)); z <= Math.min(w.h - 1, Math.ceil(v.cz + r)); z++)
        for (let x = Math.max(0, Math.floor(v.cx - r)); x <= Math.min(w.w - 1, Math.ceil(v.cx + r)); x++) if ((x + 0.5 - v.cx) ** 2 + (z + 0.5 - v.cz) ** 2 < r * r) core[z * w.w + x] = 1;
    }
    for (const s of out) {
      if ((this.kingdoms[s.kingdom]?.era || 0) < 4) continue;
      const P = s.pts,
        n = P.length / 2;
      for (let i = 0; i < n; i++) {
        if (s.tun?.[i]) continue;
        const [hx, hz] = hwPoint(P, i);
        const [ux, uz] = tanAt(P, i);
        for (const o of [-HW_HALF, 0, HW_HALF]) {
          const tx = Math.floor(hx + uz * o),
            tz = Math.floor(hz - ux * o);
          if (!w.inBounds(tx, tz)) continue;
          const t = tz * w.w + tx;
          if (!core[t]) this.hwStrip[t] = 1;
        }
      }
    }
    // and the highway's whole width beside them (4): no building stands on
    // its strip (planner._tileFree reads the mask)
    for (const s of out) {
      if (!s.hw) continue;
      for (let i = 0; i < s.hw.length; i++) {
        if (!s.hw[i] || s.htun?.[i]) continue;
        const [hx, hz] = hwPoint(s.pts, i);
        const [ux, uz] = tanAt(s.pts, i);
        for (const o of [-0.45, 0, 0.45]) {
          const tx = Math.floor(hx + uz * o),
            tz = Math.floor(hz - ux * o);
          if (w.inBounds(tx, tz)) this.railMask[tz * w.w + tx] |= 4;
        }
      }
    }
  },
  // (round 33) Build the realm's network with a change on trial: the
  // number of lines already running (not the one being surveyed) that it
  // could not lay; nothing is dropped meanwhile. The caller undoes the
  // change and builds again when it is not zero.
  _railTry(k) {
    return runGen(this._railTryG(k));
  },
  *_railTryG(k) {
    this._railTrial = { broke: 0 };
    let broke = 0;
    try {
      yield* this._railNetBuildG(k);
      broke = this._railTrial.broke;
      return broke;
    } finally {
      this._railTrial = null;
      // (round 41) a trial that holds lays its highways' access streets
      if (!broke) this._hwAccessLay(k);
    }
  },
  // (round 31) Lines a rebuild could not lay even on the second try, with
  // both towns standing: a guideway goes back to plain rail (and is never
  // tried as a guideway again); a rail line is taken up, with its station
  // when no other line ends there, and the pair is not surveyed again for
  // a while (railFail). A line being surveyed (_surveyRail) is left to its
  // caller. True when the realm's lines changed (the network is rebuilt).
  _railDrop(k) {
    // (round 33) in a trial build (_railTry) nothing is dropped: the lines
    // it could not lay are only counted
    if (this._railTrial) {
      for (const l of this.rails) if (l.kingdom === k.id && !l.survey && !(l.pts && l.pts.length >= 4) && this.villages[l.a]?.alive && this.villages[l.b]?.alive) this._railTrial.broke++;
      return false;
    }
    let changed = false;
    this._railDropMag = false;
    const now = this.game.time.total;
    for (const l of this.rails) {
      if (l.kingdom !== k.id || l.survey || (l.pts && l.pts.length >= 4)) continue;
      const a = this.villages[l.a],
        b = this.villages[l.b];
      if (!a?.alive || !b?.alive) continue;
      changed = true;
      if (l.kind === 'maglev') {
        l.kind = 'rail';
        l.noMaglev = true;
        this._railDropMag = true;
        continue;
      }
      l.dead = true;
      const fails = k.railFail || (k.railFail = {});
      fails[l.a] = fails[l.b] = now;
    }
    if (!changed) return false;
    const gone = this.rails.filter((l) => l.dead);
    if (gone.length) {
      this.rails = this.rails.filter((l) => !l.dead);
      this._railEnds();
      // its station goes too when no line ends in the town now
      for (const l of gone)
        for (const vid of [l.a, l.b]) {
          const v = this.villages[vid];
          if (!v?.alive || v.railEnds > 0) continue;
          const st = this._stationOf(v);
          if (st) {
            this._fx?.('dust', st.x, st.z, 1.2, true);
            this._unbuild(st, USE.FREE);
          }
        }
    }
    this.infraVersion++;
    return true;
  },
  // (round 37) every stretch of the realm's network still leads to a town
  // with a line of its kind
  _railNetServes(k) {
    const T = { rail: new Set(), maglev: new Set() };
    for (const l of this.rails) if (l.kingdom === k.id) T[l.kind].add(l.a).add(l.b);
    for (const s of this.railNet || []) if (s.kingdom === k.id && !T[s.kind].has(s.town)) return false;
    return true;
  },
  // Round 27: towns whose built footprints touch form one conurbation:
  // vid -> {g (the group's first town), n (towns in it)}; cached per tick
  _conurbs() {
    const now = this.game.time.total;
    if (this._conurbM && this._conurbT === now && this._conurbN === this.villages.length) return this._conurbM;
    const V = this.villages.filter((v) => v?.alive && Number.isFinite(v.cx));
    const par = new Map(V.map((v) => [v.id, v.id]));
    const find = (a) => {
      while (par.get(a) !== a) a = par.get(a);
      return a;
    };
    // (the built ground only: blocks and streets that actually meet; the
    // wider town radius chained fifteen towns into one)
    const R = (v) => (v.buildRadius || (v.radius || 6) * 0.7) + 0.5;
    for (let i = 0; i < V.length; i++)
      for (let j = i + 1; j < V.length; j++) {
        const a = V[i],
          b = V[j];
        const lim = R(a) + R(b);
        if (Math.abs(a.cx - b.cx) > lim || Math.abs(a.cz - b.cz) > lim) continue;
        if (Math.hypot(a.cx - b.cx, a.cz - b.cz) < lim) {
          const ra = find(a.id),
            rb = find(b.id);
          if (ra !== rb) par.set(ra, rb);
        }
      }
    const cnt = new Map();
    for (const v of V) {
      const g = find(v.id);
      cnt.set(g, (cnt.get(g) || 0) + 1);
    }
    const M = new Map();
    for (const v of V) {
      const g = find(v.id);
      M.set(v.id, { g, n: cnt.get(g) });
    }
    this._conurbM = M;
    this._conurbT = now;
    this._conurbN = this.villages.length;
    return M;
  },
  _sameConurb(a, b) {
    const M = this._conurbs();
    const A = M.get(a),
      B = M.get(b);
    return !!(A && B && A.n > 1 && A.g === B.g);
  },
  // (x, z) deep inside a conurbation's closed area: no open ground outside
  // it within r tiles (B: _railBlk)
  _deepInConurb(x, z, r = 3) {
    const w = this.world;
    const B = this._railBlk;
    if (!B) return false;
    const at = (px, pz) => {
      const tx = Math.floor(px),
        tz = Math.floor(pz);
      return w.inBounds(tx, tz) ? B[tz * w.w + tx] : 0;
    };
    const b0 = at(x, z);
    if (b0 !== 253 && b0 !== 255) return false;
    for (let a = 0; a < 16; a++) {
      const c = Math.cos((a / 16) * Math.PI * 2),
        s = Math.sin((a / 16) * Math.PI * 2);
      for (let d = 0.5; d <= r; d += 0.5) {
        const b = at(x + c * d, z + s * d);
        if (b !== 253 && b !== 255 && b !== 2 && b !== 1) return false;
      }
    }
    return true;
  },
  // a conurbation's lines between its own towns are dropped (it is one
  // place), and a station left deep inside it by the merger is cleared (the
  // line's new end on the outer edge gets a station of its own)
  _conurbTidy(k) {
    let changed = false;
    const keep = this.rails.filter((l) => !(l.kingdom === k.id && this._sameConurb(l.a, l.b)));
    if (keep.length !== this.rails.length) {
      this.rails = keep;
      this._railEnds();
      changed = true;
    }
    const CB = this._conurbs();
    let blk = false;
    for (const vid of k.villages) {
      const v = this.villages[vid];
      if (!v?.alive || (CB.get(vid)?.n || 1) < 2) continue;
      const st = this._stationOf(v);
      if (!st || st.constructing) continue;
      if (!blk) {
        this._railBlocks();
        blk = true;
      }
      if (!this._deepInConurb(st.x, st.z, 3)) continue;
      this._fx?.('dust', st.x, st.z, 1.2, true);
      this._unbuild(st, USE.FREE);
      changed = true;
    }
    return changed;
  },
  // Where a track may not run, or runs at a price (rebuilt with each
  // network): 255 a town's square (never: a line never crosses the paving
  // before a hall), 254 an airport's clear zone (never; dear when nothing
  // else is found), 2 a town's core (a line keeps round it, or crosses it
  // on a viaduct), 1 the rest of a town (dear: round 20, lines ran
  // diagonally through blocks and lawns and braided through the streets),
  // 3 a ring round the town's edge (cheap: the way round a town)
  _railBlocks() {
    const w = this.world;
    const W = w.w,
      H = w.h,
      N = W * H;
    if (!this._railBlk || this._railBlk.length !== N) this._railBlk = new Uint8Array(N);
    const B = this._railBlk;
    B.fill(0);
    this._airZoneBuild();
    const CB = this._conurbs();
    // the square before the hall and a tile round it
    // (round 29: a rail line crossed an Industrial town's main square past
    // its fountain, which stands up to six tiles out from the door: the
    // whole open plaza before the hall, out past the fountain, is closed,
    // in a conurbation's towns too)
    const markHall = (v) => {
      const h = v.hall;
      if (!h?.alive) return;
      {
        const cx = Math.floor(h.doorX),
          cz = Math.floor(h.doorZ);
        let ux = h.doorX - (h.x ?? h.doorX),
          uz = h.doorZ - (h.z ?? h.doorZ);
        const uL = Math.hypot(ux, uz) || 1;
        ux /= uL;
        uz /= uL;
        const fx = h.doorX + ux * 3.5,
          fz = h.doorZ + uz * 3.5;
        for (let dz = -7; dz <= 7; dz++)
          for (let dx = -7; dx <= 7; dx++) {
            const x = cx + dx,
              y = cz + dz;
            if (!w.inBounds(x, y)) continue;
            const px = x + 0.5,
              pz = y + 0.5;
            if ((Math.abs(dx) <= 3 && Math.abs(dz) <= 3) || (px - h.doorX) ** 2 + (pz - h.doorZ) ** 2 < 20.25 || (px - fx) ** 2 + (pz - fz) ** 2 < 20.25) B[y * W + x] = 255;
          }
      }
    };
    for (const v of this.villages) {
      if (!v?.alive || !Number.isFinite(v.cx)) continue;
      const R = Math.max(v.radius || 6, (v.buildRadius || 0) + 1);
      const rc = Math.max(3, (v.radius || 6) * 0.55);
      // (round 27) a town grown into its neighbours: the merged footprint
      // is one closed area (253): a line keeps round its outside, and its
      // stations stand on its outer edge (one town's edge was the next
      // town's downtown, and trestles braided its main streets)
      if ((CB.get(v.id)?.n || 1) > 1) {
        const x0 = Math.max(0, Math.floor(v.cx - R - 2)),
          x1 = Math.min(W - 1, Math.ceil(v.cx + R + 2)),
          y0 = Math.max(0, Math.floor(v.cz - R - 2)),
          y1 = Math.min(H - 1, Math.ceil(v.cz + R + 2));
        // (round 39: squared distances, no hypot per tile)
        const R2 = R * R,
          RO2 = (R + 2) * (R + 2);
        for (let y = y0; y <= y1; y++)
          for (let x = x0; x <= x1; x++) {
            const d2 = (x + 0.5 - v.cx) ** 2 + (y + 0.5 - v.cz) ** 2;
            const i = y * W + x;
            if (d2 < R2) B[i] = B[i] >= 254 ? B[i] : 253;
            else if (d2 < RO2 && B[i] === 0) B[i] = 3;
          }
        // (round 29: its squares are closed outright too)
        markHall(v);
        continue;
      }
      const x0 = Math.max(0, Math.floor(v.cx - R - 2)),
        x1 = Math.min(W - 1, Math.ceil(v.cx + R + 2)),
        y0 = Math.max(0, Math.floor(v.cz - R - 2)),
        y1 = Math.min(H - 1, Math.ceil(v.cz + R + 2));
      const rc2 = rc * rc,
        R2 = R * R,
        RO2 = (R + 2) * (R + 2);
      for (let y = y0; y <= y1; y++)
        for (let x = x0; x <= x1; x++) {
          const d2 = (x + 0.5 - v.cx) ** 2 + (y + 0.5 - v.cz) ** 2;
          const i = y * W + x;
          if (B[i] === 253) continue;
          if (d2 < rc2) B[i] = B[i] === 3 ? 2 : Math.max(B[i], 2);
          else if (d2 < R2) B[i] = B[i] === 3 ? 1 : Math.max(B[i], 1);
          else if (d2 < RO2 && B[i] === 0) B[i] = 3;
        }
      markHall(v);
    }
    for (const b of this.buildings) {
      if (!b.alive) continue;
      const air = b.type === 'airport' || b.type === 'airfield';
      if (!air && b.type !== 'plaza' && b.type !== 'park' && b.type !== 'forum') continue;
      // (an airport's zone a tile wider for the track: its highway runs
      // beside it, and keeps the clear zone too)
      const m = b.type === 'airport' ? AIR_CLEAR + 1 : air ? 2 : 1;
      for (let y = b.ty - m; y < b.ty + b.h + m; y++)
        for (let x = b.tx - m; x < b.tx + b.w + m; x++) {
          if (!w.inBounds(x, y)) continue;
          const i = y * W + x;
          const inside = x >= b.tx && x < b.tx + b.w && y >= b.ty && y < b.ty + b.h;
          if (air && !inside) B[i] = Math.max(B[i], 254);
          else B[i] = 255;
        }
    }
  },
  // The other lines near a route (other realms' tracks and this realm's
  // other kind, and the highways beside them): 1 on one, 2 right beside
  // one, 3 two or three tiles off. A new line runs right beside an old one
  // (one corridor) or keeps well away, never a few tiles off it in parallel.
  _railCorridor(k, kind, segs) {
    const w = this.world;
    const W = w.w,
      N = W * w.h;
    if (!this._railCor || this._railCor.length !== N) this._railCor = new Uint8Array(N);
    const C = this._railCor;
    C.fill(0);
    // (only near this realm's towns: a World Map holds many networks)
    let x0 = Infinity,
      x1 = -Infinity,
      z0 = Infinity,
      z1 = -Infinity;
    for (const vid of k.villages) {
      const v = this.villages[vid];
      if (!v?.alive) continue;
      x0 = Math.min(x0, v.cx);
      x1 = Math.max(x1, v.cx);
      z0 = Math.min(z0, v.cz);
      z1 = Math.max(z1, v.cz);
    }
    x0 -= 40;
    x1 += 40;
    z0 -= 40;
    z1 += 40;
    let last = -1;
    const mark = (x, z) => {
      if (x < x0 || x > x1 || z < z0 || z > z1) return;
      const tx = Math.floor(x),
        tz = Math.floor(z);
      const t0 = tz * W + tx;
      if (t0 === last || !w.inBounds(tx, tz)) return;
      last = t0;
      for (let dz = -3; dz <= 3; dz++)
        for (let dx = -3; dx <= 3; dx++) {
          if (!w.inBounds(tx + dx, tz + dz)) continue;
          const d = Math.max(Math.abs(dx), Math.abs(dz));
          const c = d === 0 ? 1 : d === 1 ? 2 : 3;
          const t = (tz + dz) * W + tx + dx;
          if (!C[t] || C[t] > c) C[t] = c;
        }
    };
    for (const s of segs) {
      if (s.kingdom === k.id && s.kind === kind) continue;
      const P = s.pts;
      last = -1;
      for (let i = 0; i + 1 < P.length; i += 2) mark(P[i], P[i + 1]);
      if (s.hw) {
        last = -1;
        for (let i = 0; i < s.hw.length; i++) if (s.hw[i]) mark(...hwPoint(P, i));
      }
    }
  },
  // the stretches of a rail segment across a town's core (its points get
  // lifted onto a viaduct there): runs of three points or more, eased two
  // points either side, never at a station's platform
  _railCoreRuns(s) {
    const w = this.world;
    const B = this._railBlk;
    const P = s.pts;
    const n = P.length / 2;
    if (!B) return null;
    const f = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const tx = Math.floor(P[i * 2]),
        tz = Math.floor(P[i * 2 + 1]);
      if (w.inBounds(tx, tz) && (B[tz * w.w + tx] === 2 || B[tz * w.w + tx] === 255)) f[i] = 1;
    }
    const arc = new Float32Array(n);
    for (let i = 1; i < n; i++) arc[i] = arc[i - 1] + Math.min(3, Math.hypot(P[i * 2] - P[i * 2 - 2], P[i * 2 + 1] - P[i * 2 - 1]));
    // (round 27: the platform, then the ramp at the bed's grade, stays at
    // ground level: a deck met a station's canopy at deck height over
    // tracks at grade)
    // (round 37: a line end with no station too: the core was lifted out to
    // its buffer stop, which stood on a stub of viaduct over the streets)
    const ramp = ST_HALF * 2 * BUILDING.scale + CORE_LIFT / GRADE.rail + 1.2;
    const keepS = s.start ? ramp : s.junction ? 1.5 : 0,
      keepE = s.end ? ramp : 0;
    const out = new Uint8Array(n);
    let any = false;
    for (let i = 0; i < n; ) {
      if (!f[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j < n && f[j]) j++;
      if (j - i >= 3)
        for (let m = Math.max(0, i - 2); m < Math.min(n, j + 2); m++)
          if (arc[m] >= keepS && arc[n - 1] - arc[m] >= keepE) {
            out[m] = 1;
            any = true;
          }
      i = j;
    }
    return any ? out : null;
  },
  // one branch of a network: from the nearest point of the tree (or the
  // root's station) to the town's station
  // (round 31) retry: the last resort for a branch the usual rules could
  // not lay: the other way of joining (a switch on the tree instead of a
  // line of its own from the root, or the other way round), short spans
  // over water for a rail line, and the curves drawn tighter, down to the
  // pulled path itself; still never across a square, a core or a building
  _railBranch(kind, k, root, v, tree, mask, retry = false, loose = false) {
    return runGen(this._railBranchG(kind, k, root, v, tree, mask, retry, loose));
  },
  // (round 43: yields after each grid search and each try at the levels)
  *_railBranchG(kind, k, root, v, tree, mask, retry = false, loose = false) {
    const w = this.world;
    const W = w.w;
    const C = NET[kind];
    const T = this._railTerm(kind, v);
    let head,
      parent = -1,
      at = 0,
      lead;
    // The nearest point of the network where a branch may leave it: out in
    // the country (never inside a town, where a second track would braid
    // through its blocks) and with the town ahead, so the branch runs on
    // away from the root instead of doubling back in a hairpin beside the
    // trunk (round 22). A town with no such point is reached by a line of
    // its own out of the root's station (the far end of its platform when
    // the town lies the other way: a through station).
    let bs = -1,
      bj = 0,
      bd = Infinity;
    const Bk = this._railBlk;
    for (let si = 0; si < tree.length; si++) {
      const p = tree[si].pts;
      const n = p.length / 2;
      const tun = tree[si].tun;
      for (let j = tree[si].lock0; j <= tree[si].lock1; j++) {
        // (round 35) never a switch in or by a tunnel: a branch that left its
        // trunk underground ran on under level fields until it could climb
        // out, its mouths boxes on the flat
        // (round 37: nor where the trunk goes under while the branch still
        // runs beside it, out along the trunk from the switch and curving
        // away: two mouths side by side a tile apart, the branch's open
        // track between them, round 36)
        if (tun) {
          let near = false;
          for (let m = Math.max(0, j - 10); m <= Math.min(n - 1, j + 16) && !near; m++) near = !!tun[m];
          if (near) continue;
        }
        const tx = Math.floor(p[j * 2]),
          tz = Math.floor(p[j * 2 + 1]);
        if (Bk && w.inBounds(tx, tz)) {
          const b = Bk[tz * W + tx];
          if (b === 1 || b === 2 || b >= 253) continue;
        }
        const a = Math.max(0, j - 2),
          c = Math.min(n - 1, j + 2);
        const ux = p[c * 2] - p[a * 2],
          uz = p[c * 2 + 1] - p[a * 2 + 1];
        const vx = T.x - p[j * 2],
          vz = T.z - p[j * 2 + 1];
        const L = Math.hypot(vx, vz) || 1;
        if ((ux * vx + uz * vz) / ((Math.hypot(ux, uz) || 1) * L) < 0.15) continue;
        const d = vx * vx + vz * vz;
        if (d < bd) (bd = d), (bs = si), (bj = j);
      }
    }
    // (a line of its own from the root when that is much the shorter way)
    const RT = this._railTerm(kind, root);
    const dRoot = Math.hypot(RT.x - T.x, RT.z - T.z);
    if (retry) bs = bs >= 0 && Math.sqrt(bd) > dRoot * 0.8 + 6 ? bs : -1;
    else if (bs >= 0 && Math.sqrt(bd) > dRoot * 0.8 + 6) bs = -1;
    if (bs < 0) {
      const o = this._railOrient(RT, T.x, T.z, C.lead);
      head = o.pts;
      lead = o.lead;
    } else {
      const s = tree[bs],
        p = s.pts;
      const n = p.length / 2;
      const tan = (j) => {
        const a = Math.max(0, j - 1),
          b = Math.min(n - 1, j + 1);
        const dx = p[b * 2] - p[a * 2],
          dz = p[b * 2 + 1] - p[a * 2 + 1];
        const L = Math.hypot(dx, dz) || 1;
        return [dx / L, dz / L];
      };
      const [tx0, tz0] = tan(bj);
      const sg = (T.x - p[bj * 2]) * tx0 + (T.z - p[bj * 2 + 1]) * tz0 >= 0 ? 1 : -1;
      // the switch a little before the foot, the branch leaving along the trunk
      const jj = clamp(bj - sg * Math.round(C.lead / SPACING), s.lock0, s.lock1);
      const [tx, tz] = tan(jj);
      const J = [p[jj * 2], p[jj * 2 + 1]];
      parent = bs;
      at = jj;
      head = [J];
      lead = [J[0] + tx * sg * C.lead, J[1] + tz * sg * C.lead];
    }
    const o2 = this._railOrient(T, lead[0], lead[1], C.lead);
    const tail = [o2.lead, ...o2.pts.slice().reverse()];
    // the way between the two lead points
    const sx = Math.floor(lead[0]),
      sy = Math.floor(lead[1]),
      gx = Math.floor(o2.lead[0]),
      gy = Math.floor(o2.lead[1]);
    if (!w.inBounds(sx, sy) || !w.inBounds(gx, gy)) return null;
    // (round 33) the grid search pays for climbing (civPath's climb, over a
    // smoothed copy of the ground), and the laid route's level is held to
    // the grade cap (trackLevels): a route that still breaks the grade, or
    // would stand on piers taller than FILL_MAX, is searched again with
    // climbing dearer still, and refused if it breaks it again (round 32:
    // last-resort routes were drawn anyway, up and over cliffs)
    const hs = this._railHS();
    const grid = sx !== gx || sy !== gy;
    let seg = null;
    for (const kc of grid ? [1, 4] : [1]) {
      const climb = { h: hs, g: GRADE[kind], k: CLIMB_K[kind] * kc };
      let mid = [];
      if (grid) {
        const near = (q) => q?.length && Math.hypot((q[q.length - 1] % W) - gx, ((q[q.length - 1] / W) | 0) - gy) <= 2;
        const mc = kind === 'rail' ? 0.75 : 0.8;
        // (strict first: no track over a town's blocks at all, only along
        // its streets or round its edge; then the old dear-but-open price)
        const ends = [sx, sy, gx, gy];
        let cost = this._railCost(kind, mask, false, ends);
        let q = yield* civPathG(w, sx, sy, gx, gy, cost, 14000, mc, null, null, climb);
        yield;
        if (!near(q)) {
          q = yield* civPathG(w, sx, sy, gx, gy, (cost = this._railCost(kind, mask, false, null, ends)), 14000, mc, null, null, climb);
          yield;
        }
        if (!near(q)) {
          q = yield* civPathG(w, sx, sy, gx, gy, (cost = this._railCost(kind, mask, true, null, ends)), 16000, mc, null, null, climb);
          yield;
        }
        if (!near(q) && retry && kind === 'rail') {
          const c0 = this._railCost(kind, mask, true, null, ends);
          const wet = (i) => {
            const c = c0(i);
            if (c !== Infinity) return c;
            const h = w.height[i];
            const b = this._railBlk?.[i];
            return h < SEA_LEVEL + 0.03 && h > SEA_LEVEL - 2.6 && this.use[i] !== USE.BUILDING && !(b >= 253) && b !== 2 ? 6 : Infinity;
          };
          q = yield* civPathG(w, sx, sy, gx, gy, (cost = wet), 16000, mc, null, null, climb);
          yield;
        }
        if (!near(q)) return null;
        mid = this._railPull(q, cost, hs, GRADE[kind] * APPROACH)
          .slice(0, -1)
          .map((i) => [(i % W) + 0.5, ((i / W) | 0) + 0.5]);
        yield;
      }
      // (round 29) the straightened, rounded line keeps off every town's
      // square and core too: a corner cut across one is drawn tighter, and a
      // line that still crosses one is not laid
      let pts = null;
      const FS = retry ? [1, 0.5, 0.25, 0.12, 0.05] : [1, 0.5, 0.25];
      for (const f of FS) {
        const way = rdp([lead, ...mid, o2.lead], C.eps * f);
        pts = fillet([...head, ...way.slice(0, -1), ...tail], C.R * f);
        if (!pts || pts.length < 4) return null;
        if (!this._railInTown(pts)) break;
        if (f === FS[FS.length - 1]) return null;
      }
      const n = pts.length / 2;
      // no switch on a platform or right at a station's throat
      const arc = [0];
      for (let i = 1; i < n; i++) arc.push(arc[i - 1] + Math.hypot(pts[i * 2] - pts[i * 2 - 2], pts[i * 2 + 1] - pts[i * 2 - 1]));
      const keepS = parent < 0 ? (head.length > 1 ? Math.hypot(head[0][0] - head[1][0], head[0][1] - head[1][1]) : 0) + C.lead : C.lead * 1.5;
      const keepE = (T.station ? T.half * 2 : 0) + C.lead;
      let lock0 = 0,
        lock1 = n - 1;
      while (lock0 < n - 1 && arc[lock0] < keepS) lock0++;
      while (lock1 > lock0 && arc[n - 1] - arc[lock1] < keepE) lock1--;
      seg = {
        kind,
        kingdom: k.id,
        town: v.id,
        pts,
        parent,
        at,
        lock0,
        lock1,
        junction: parent >= 0,
        start: parent < 0 ? { x: pts[0], z: pts[1], station: !!this._railTerm(kind, root).station } : null,
        end: { x: pts[n * 2 - 2], z: pts[n * 2 - 1], station: T.station },
        lift: null,
        hw: null,
      };
      seg.up = parent >= 0 ? tree[parent] : null;
      // (round 37: the stretches it may start along, see shareLevels: its
      // trunk, a line out of the same platform, or a branch that left the
      // trunk just before it the same way)
      seg.share = tree.slice();
      if (kind === 'rail') seg.core = this._railCoreRuns(seg);
      trackLevels(w, seg, seg.up);
      // (a line already running is held to a looser limit when its network
      // is rebuilt, so one laid is not dropped for a hair's change)
      // (round 37) and its ends come down to the ground: see _railEndsFit
      if (seg.gradeX <= GRADE_SLACK[kind] * (loose ? 2 : 1) && seg.fillMax <= FILL_MAX[kind] * (loose ? 1.3 : 1) && this._railEndsFit(seg, loose)) break;
      // (a tally for the probes: routes refused, and why)
      const R = this._gradeRef || (this._gradeRef = { n: 0, ex: 0, fill: 0, last: [] });
      R.n++;
      if (seg.gradeX > GRADE_SLACK[kind]) R.ex++;
      else if (seg.fillMax > FILL_MAX[kind]) R.fill++;
      else R.end = (R.end || 0) + 1;
      R.last.push([+seg.gradeX.toFixed(2), +seg.fillMax.toFixed(2), n]);
      if (R.last.length > 40) R.last.shift();
      seg = null;
      yield;
    }
    if (!seg) return null;
    const pts = seg.pts;
    const n = pts.length / 2;
    const arc = [0];
    for (let i = 1; i < n; i++) arc.push(arc[i - 1] + Math.hypot(pts[i * 2] - pts[i * 2 - 2], pts[i * 2 + 1] - pts[i * 2 - 1]));
    // a guideway crossing another rises over it; rails cross on a diamond
    {
      const lift = new Float32Array(n);
      let any = false;
      for (const o of tree) {
        const q = o.pts;
        for (let i = 0; i + 1 < n; i++) {
          if (arc[i] < C.lead * 2) continue;
          const ax = pts[i * 2],
            az = pts[i * 2 + 1],
            bx = pts[i * 2 + 2],
            bz = pts[i * 2 + 3];
          for (let j = 0; j + 3 < q.length; j += 2) {
            if (Math.abs(q[j] - ax) > 1 || Math.abs(q[j + 1] - az) > 1) continue;
            if (!segHit(ax, az, bx, bz, q[j], q[j + 1], q[j + 2], q[j + 3])) continue;
            any = true;
            if (kind === 'rail') {
              (seg.xing || (seg.xing = [])).push([ax, az, Math.atan2(bz - az, bx - ax), Math.atan2(q[j + 3] - q[j + 1], q[j + 2] - q[j])]);
              continue;
            }
            for (let m = 0; m < n; m++) {
              const d = Math.abs(arc[m] - arc[i]);
              if (d < 4) lift[m] = Math.max(lift[m], MAG_LIFT * BUILDING.scale * (d < 1.2 ? 1 : 0.5 + 0.5 * Math.cos(((d - 1.2) / 2.8) * Math.PI)));
            }
          }
        }
      }
      if (any && kind === 'maglev') seg.lift = lift;
    }
    const Nr = this._railNear;
    let lastT = -1;
    for (let i = 0; i < n; i++) {
      const tx = Math.floor(pts[i * 2]),
        tz = Math.floor(pts[i * 2 + 1]);
      if (!w.inBounds(tx, tz)) continue;
      mask[tz * W + tx] |= kind === 'rail' ? 1 : 2;
      const t0 = tz * W + tx;
      if (kind !== 'rail' || !Nr || t0 === lastT) continue;
      lastT = t0;
      for (let dz = -3; dz <= 3; dz++)
        for (let dx = -3; dx <= 3; dx++) {
          if (!w.inBounds(tx + dx, tz + dz)) continue;
          const t = (tz + dz) * W + tx + dx;
          const c = Math.max(Math.abs(dx), Math.abs(dz)) + 1;
          if (!Nr[t] || Nr[t] > c) Nr[t] = c;
        }
    }
    return seg;
  },
  // (round 37) A new stretch's ends, once its levels are set: a line end at
  // a station must meet the platform (within an embankment's height,
  // EMB_MAX, twice that for a line already running); a line end with no
  // station is pulled back along the line to the first point over dry land
  // at grade (within END_RISE), its platform's length behind it too, out
  // of any tunnel (round 36: a buffer stop on a viaduct stub over the surf,
  // a tile off a bluff); where there is none within a few tiles, to the
  // nearest on no more than a low bank.
  // False when an end cannot be met (the route is refused like one that
  // breaks the grade).
  _railEndsFit(seg, loose) {
    for (const atStart of [false, true]) {
      const info = atStart ? seg.start : seg.end;
      if (!info) continue;
      const R = this._gradeRef || (this._gradeRef = { n: 0, ex: 0, fill: 0, last: [] });
      if (!info.station) {
        if (!this._railTrim(seg, atStart)) {
          R.endTrim = (R.endTrim || 0) + 1;
          return false;
        }
        continue;
      }
      const n = seg.pts.length / 2,
        e = atStart ? 0 : n - 1;
      if (Math.abs(this._railEndOff(seg, e)) > EMB_MAX * (loose ? 2 : 1)) {
        R.endSt = (R.endSt || 0) + 1;
        return false;
      }
    }
    return true;
  },
  // how far point i of a stretch rides off its usual level over the ground
  // (+ over it); Infinity over the water
  _railEndOff(seg, i) {
    const h = this.world.heightAt(seg.pts[i * 2], seg.pts[i * 2 + 1]);
    if (h < SEA_LEVEL + 0.05) return Infinity;
    return seg.ys[i] - (h + (seg.kind === 'maglev' ? MAG_CLEAR : 0.02));
  },
  // Pull the end of a stretch with no station (atStart: its start) back
  // along it to the first point fit for a buffer stop (_railEndsFit), and
  // level it again. False when no such point is left past its switch or
  // its other end's platform.
  _railTrim(seg, atStart) {
    const w = this.world;
    for (let pass = 0; pass < 4; pass++) {
      const P = seg.pts,
        n = P.length / 2,
        tun = seg.tun;
      const arc = new Float32Array(n);
      for (let i = 1; i < n; i++) arc[i] = arc[i - 1] + Math.min(3, Math.hypot(P[i * 2] - P[i * 2 - 2], P[i * 2 + 1] - P[i * 2 - 1]));
      // (the buffer stop: over dry land, out of a tunnel, at most `up` over
      // the ground and not deep in a cut; the platform's stretch behind it
      // at most `up` over the ground, a cutting, the mouth of a bore or the
      // end of a bridge over the water there being no matter)
      const off = (m) => this._railEndOff(seg, m);
      const fitEnd = (m, up) => !tun?.[m] && off(m) <= up && off(m) >= -2 * END_RISE;
      const fitPlat = (m, up) => off(m) <= up || off(m) === Infinity;
      const st = atStart ? 1 : -1,
        e = atStart ? 0 : n - 1;
      // (round 39) a clean end: on the ground, not down in a cut (the
      // ground is not dug out for it: a buffer stop in a cut was out of
      // sight and its platform stood out of the slope as a pale slab), no
      // water within END_SEA (on a sea cliff the platform hung over the
      // surf), off the streets and plots, with room for its platform on
      // the ground beside the line one side or the other (round 38: a
      // platform and buffer stop jutted over the curb into a street, across
      // a plot)
      const strictOk = (m) => {
        if (off(m) < -END_CUT || off(m) > END_RISE) return false;
        const x = P[m * 2],
          z = P[m * 2 + 1];
        if (this._railEndBlocked(x, z)) return false;
        for (let r = 0.4; r <= END_SEA + 1e-6; r += 0.45)
          for (let k = 0; k < 8; k++) if (w.heightAt(x + Math.cos((k * Math.PI) / 4) * r, z + Math.sin((k * Math.PI) / 4) * r) < SEA_LEVEL + 0.02) return false;
        return this._railPlatSide(P, m, st, seg.ys[m]) !== 0;
      };
      // (never past the switch, nor into the last 2 tiles of the stretch)
      const ok = (m) => (atStart ? m <= seg.lock1 && arc[n - 1] - arc[m] >= 2 : m >= seg.lock0 && arc[m] >= 2);
      const find = (up, reach, strict = false) => {
        for (let m = e; m >= 0 && m < n && ok(m) && Math.abs(arc[m] - arc[e]) <= reach; m += st) {
          if (!fitEnd(m, up) || (strict && !strictOk(m))) continue;
          let good = true;
          for (let q = m + st; good && q >= 0 && q < n && Math.abs(arc[q] - arc[m]) <= END_PLAT; q += st) good = fitPlat(q, up);
          if (good) return m;
        }
        return -1;
      };
      // a clean end within a few tiles back (round 39), a little further;
      // else at grade within a few tiles back; else the nearest end on no
      // more than a low bank (EMB_MAX: never a viaduct's end in mid-air nor
      // over the water); else at grade however far back
      let found = find(END_RISE, 4, true);
      if (found < 0) found = find(END_RISE, 7, true);
      if (found < 0) found = find(END_RISE, 4);
      if (found < 0) found = find(EMB_MAX, Infinity);
      if (found < 0) found = find(END_RISE, Infinity);
      if (found < 0) return false;
      if (found === e) return true;
      if (atStart) {
        const keepS = arc[seg.lock0];
        seg.pts = P.slice(found * 2);
        let l0 = found;
        while (l0 < n - 1 && arc[l0] - arc[found] < keepS) l0++;
        seg.lock0 = l0 - found;
        seg.lock1 = Math.max(seg.lock0, seg.lock1 - found);
        seg.start.x = seg.pts[0];
        seg.start.z = seg.pts[1];
      } else {
        const keepE = arc[n - 1] - arc[seg.lock1];
        seg.pts = P.slice(0, (found + 1) * 2);
        let l1 = found;
        while (l1 > seg.lock0 && arc[found] - arc[l1] < keepE) l1--;
        seg.lock1 = l1;
        seg.end.x = seg.pts[found * 2];
        seg.end.z = seg.pts[found * 2 + 1];
      }
      if (seg.kind === 'rail') seg.core = this._railCoreRuns(seg);
      trackLevels(w, seg, seg.up);
    }
    const n = seg.pts.length / 2,
      e = atStart ? 0 : n - 1;
    return !seg.tun?.[e] && this._railEndOff(seg, e) <= EMB_MAX;
  },
  // (round 39) a street, a building or a plot under a point (or off the map)
  _railEndBlocked(x, z) {
    const w = this.world;
    const tx = Math.floor(x),
      tz = Math.floor(z);
    if (!w.inBounds(tx, tz)) return true;
    const u = this.use[tz * w.w + tx];
    return u === USE.ROAD || u === USE.BUILDING || u === USE.PLOT;
  },
  // (round 39) the side of a line end (point m of P, st: +1 when the line
  // runs on toward higher points) where a buffer stop's short platform
  // fits on the ground beside the track at the bed's level y, off the
  // streets and plots: +1 left, -1 right (of the line's heading at m), 0
  // neither. The renderer draws it there (InfraRenderer._terminus).
  _railPlatSide(P, m, st, y) {
    const w = this.world;
    const [tx, tz] = tanAt(P, m);
    const bx = tx * st,
      bz = tz * st; // back along the line from its end
    for (const s of [1, -1]) {
      let good = true;
      for (const d of [0.1, 0.6, 1.1]) {
        const x = P[m * 2] + bx * d - tz * s * PLAT_OFF,
          z = P[m * 2 + 1] + bz * d + tx * s * PLAT_OFF;
        const h = w.heightAt(x, z);
        if (h < SEA_LEVEL + 0.02 || h < y - 0.11 || h > y + 0.06 || this._railEndBlocked(x, z)) {
          good = false;
          break;
        }
      }
      if (good) return s;
    }
    return 0;
  },
  // a drawn line over a town's square (255) or a single town's core (2)
  // away from its own ends (_railBlocks)
  _railInTown(pts) {
    const w = this.world;
    const B = this._railBlk;
    if (!B) return false;
    const n = pts.length / 2;
    const sx = pts[0],
      sz = pts[1],
      ex = pts[n * 2 - 2],
      ez = pts[n * 2 - 1];
    for (let i = 0; i < n; i++) {
      const x = pts[i * 2],
        z = pts[i * 2 + 1];
      const tx = Math.floor(x),
        tz = Math.floor(z);
      if (!w.inBounds(tx, tz)) continue;
      const b = B[tz * w.w + tx];
      if (b !== 255 && b !== 2) continue;
      const dE = Math.min(Math.hypot(x - sx, z - sz), Math.hypot(x - ex, z - ez));
      if (b === 255 ? dE > 1.5 : dE > 3.5) return true;
    }
    return false;
  },
  // A grid path pulled taut: each run goes straight on to the farthest
  // point it can see over ground no dearer than the path's own (a line used
  // to wind down a slope in a staircase of short zigzags); the curves are
  // rounded after. (round 33, hs: the smoothed ground, see _railHS: nor
  // over a rise or a dip the path went round)
  _railPull(q, cost, hs = null, gmax = Infinity) {
    const n = q.length;
    if (n < 3) return q;
    const cs = q.map((i) => cost(i));
    const out = [q[0]];
    let i = 0;
    while (i < n - 1) {
      let best = i + 1,
        mx = cs[i];
      const lim = Math.min(n - 1, i + 48);
      for (let j = i + 1; j <= lim; j++) {
        mx = Math.max(mx, cs[j]);
        if (j >= i + 2 && this._railSight(q[i], q[j], Math.min(mx, 4.5) + 0.6, cost, hs, gmax)) best = j;
      }
      out.push(q[best]);
      i = best;
    }
    return out;
  },
  _railSight(a, b, maxC, cost, hs = null, gmax = Infinity) {
    const W = this.world.w;
    const ax = (a % W) + 0.5,
      az = ((a / W) | 0) + 0.5,
      bx = (b % W) + 0.5,
      bz = ((b / W) | 0) + 0.5;
    const k = Math.ceil(Math.hypot(bx - ax, bz - az) / 0.3);
    // (round 33: nor straight up a slope the path wound its way up)
    if (hs && Math.abs(hs[b] - hs[a]) > gmax * Math.hypot(bx - ax, bz - az)) return false;
    let last = -1;
    const ha = hs ? hs[a] : 0,
      hb = hs ? hs[b] : 0;
    for (let s = 0; s <= k; s++) {
      const t = Math.floor(az + ((bz - az) * s) / k) * W + Math.floor(ax + ((bx - ax) * s) / k);
      if (t === last) continue;
      last = t;
      if (!(cost(t) <= maxC)) return false;
      if (hs && Math.abs(hs[t] - (ha + ((hb - ha) * s) / k)) > 0.3) return false;
    }
    return true;
  },
  // (round 33) the ground smoothed over a few tiles (the sea at its
  // surface): what a survey's climb price reads, so a bump a cutting or a
  // short bank would take does not steer the line; kept until the ground moves
  _railHS() {
    const w = this.world;
    const W = w.w,
      H = w.h,
      N = W * H;
    if (!this._hsOn) {
      this._hsOn = true;
      for (const e of ['world:height', 'world:regenerated']) this.game.events?.on?.(e, () => (this._hsDirty = true));
    }
    if (this._hs && this._hs.length === N && !this._hsDirty && this._hsW === w) return this._hs;
    this._hsDirty = false;
    this._hsW = w;
    const a = new Float32Array(N);
    const b = new Float32Array(N);
    for (let i = 0; i < N; i++) a[i] = Math.max(w.height[i], SEA_LEVEL);
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < H; y++) {
        const r = y * W;
        for (let x = 0; x < W; x++) b[r + x] = (a[r + Math.max(0, x - 1)] + a[r + x] + a[r + Math.min(W - 1, x + 1)]) / 3;
      }
      for (let y = 0; y < H; y++) {
        const u = Math.max(0, y - 1) * W,
          r = y * W,
          d = Math.min(H - 1, y + 1) * W;
        for (let x = 0; x < W; x++) a[r + x] = (b[u + x] + b[r + x] + b[d + x]) / 3;
      }
    }
    this._hs = a;
    return a;
  },
  _railCost(kind, mask, relaxed, ends = null, endsC = ends) {
    const w = this.world;
    const W = w.w;
    const use = this.use;
    const B = this._railBlk;
    // strict (ends given): inside a town a line runs only along a street or
    // within a few tiles of its own terminus (round 22: tracks braided and
    // looped through a Modern town's blocks and a trestle crossed an
    // Industrial centre); the ring round the edge is the way past it
    const nearEnd = (i) => {
      if (!ends) return true;
      const x = i % W,
        y = (i / W) | 0;
      return (Math.abs(x - ends[0]) <= 3 && Math.abs(y - ends[1]) <= 3) || (Math.abs(x - ends[2]) <= 3 && Math.abs(y - ends[3]) <= 3);
    };
    const Cr = this._railCor;
    const Nr = kind === 'rail' ? this._railNear : null;
    // a town, an airport's clear zone and the other lines nearby (see
    // _railBlocks and _railCorridor), on top of the ground's own price
    const nearC = (i) => {
      if (!endsC) return false;
      const x = i % W,
        y = (i / W) | 0;
      return (Math.abs(x - endsC[0]) <= 3 && Math.abs(y - endsC[1]) <= 3) || (Math.abs(x - endsC[2]) <= 3 && Math.abs(y - endsC[3]) <= 3);
    };
    const near = (i, c) => {
      const b = B ? B[i] : 0;
      if (b === 255) return Infinity;
      // (round 27) a conurbation's closed area, in every pass: only within
      // a few tiles of the line's own ends (its station on the outer edge)
      if (b === 253) {
        if (use[i] === USE.BUILDING || !nearC(i)) return Infinity;
        return c + (use[i] === USE.ROAD ? 8 : 16);
      }
      if (b === 254) return relaxed ? c + 40 : Infinity;
      // (inside a town a line keeps out of the blocks: crossing a street
      // costs a little less than a lawn, and the ring round its edge is
      // the cheap way past it)
      // (round 25: the blocks of a Modern or Future town are closed to every
      // kind of line in every pass: tracks, viaducts and guideways wound
      // across blocks and lawns, and viaducts crossed downtown and passed
      // through a factory. A line keeps round a town's core and over its
      // blocks only along a street, at grade; near its own station only it
      // may cross the town's open ground. 'relaxed' is the last resort of a
      // town hemmed in on every side.)
      if (b === 1 || b === 2) {
        const ne = nearEnd(i);
        if (use[i] === USE.BUILDING) return Infinity;
        // (round 29: a single town's core is closed like a conurbation's, in
        // every pass: a line reaches only its own station on the edge; a
        // track on a low viaduct crossed an Industrial town's main square)
        if (b === 2 && !nearC(i)) return Infinity;
        if (use[i] === USE.ROAD) c += b === 2 ? 8 : 4;
        else if (ends && !ne) return Infinity;
        else c += b === 2 ? 16 : relaxed ? 9 : 12;
      } else if (b === 3) c *= 0.9;
      // another line: right beside it (one shared corridor) is cheap, two or
      // three tiles off it (a second line braided along it) dear
      const k = Cr ? Cr[i] : 0;
      if (k === 1) c += 1.5;
      else if (k === 2) c *= 0.7;
      else if (k === 3) c += 4.5;
      // this network's own track: a branch leaves it at its switch and
      // keeps away, never running along it a tile or three off
      // (Nr: 1 on it, 2 right beside it, 3 and 4 two and three tiles off)
      const nr = Nr ? Nr[i] : 0;
      if (nr === 2) c += 2.5;
      else if (nr === 3) c += 2;
      else if (nr === 4) c += 1;
      return c;
    };
    const base0 = this._railCost0(kind, mask, relaxed);
    return (i) => {
      const c = base0(i);
      return c === Infinity ? c : near(i, c);
    };
  },
  _railCost0(kind, mask, relaxed) {
    const w = this.world;
    const use = this.use;
    // steep ground costs dear: a line keeps to a gentle grade and goes round
    // a cliff or a mesa rather than up its face
    const steep = (i, from, k) => {
      const sl = w.slopeAt(i % w.w, (i / w.w) | 0);
      return sl > from ? (sl - from) * k : 0;
    };
    // (round 45) a highway between towns is crossed, never followed
    const hm = this.hwRoadMask;
    if (kind === 'rail') {
      const base = this._roadCost();
      return (i) => {
        if (mask[i] & 1) return 2.4; // beside its own track: join it at a switch instead
        const hc = hm && hm[i] ? 6 : 0;
        // along a street only where it must (it crosses streets freely)
        if (use[i] === USE.ROAD) return (w.height[i] < SEA_LEVEL + 0.03 ? 2 : 1 + steep(i, 0.3, 9)) + hc;
        const c = base(i);
        if (c === Infinity) return c;
        return c + steep(i, 0.3, 9) + hc;
      };
    }
    return (i) => {
      if (mask[i] & 2) return 3;
      if (w.height[i] < SEA_LEVEL) return 1.5;
      // (a guideway S-looped over lawns and a dome block: never over a building)
      if (use[i] === USE.BUILDING || this.airZone?.[i]) return Infinity;
      return 1 + w.slopeAt(i % w.w, (i / w.w) | 0) * 0.8 + steep(i, 0.45, 7) + (hm && hm[i] ? 6 : 0);
    };
  },
  // A highway beside a track wherever it runs outside the towns and on land
  // (1; 2 on a bridge over a short stretch of water). It never ends in a
  // field: each end runs on into its town until it meets a street, or meets
  // its trunk's highway at a junction (or a road crossing it); an end that
  // finds neither is cut back to the last road it crossed, or dropped.
  _hwMask(s, segs = null) {
    const w = this.world;
    const W = w.w;
    const P = s.pts;
    const n = P.length / 2;
    const hw = new Uint8Array(n);
    const towns = this.villages.filter((v) => v?.alive);
    const C = [];
    // 0 blocked (a building), 1 open country, 2 in a town, 3 water
    const st = new Uint8Array(n);
    // (round 41) a building or a ruin anywhere under the deck's width
    // blocks it (round 40 read only the tile under its centre line: a deck
    // ran under the edge of a block). Round 43: a farm's plot does not: the
    // highway takes its strip of the field, the plot's tiles under its
    // deck given up when it is laid (_hwAccessLay); round 41 refused a run
    // over any plot, and the fields round every town cut each run short
    const lot = (x, z) => {
      const tx = Math.floor(x),
        tz = Math.floor(z);
      if (!w.inBounds(tx, tz)) return false;
      const u = this.use[tz * W + tx];
      // (round 45: nor over a highway between towns, _roadHwG)
      return u === USE.BUILDING || u === USE.RUIN || !!this.hwRoadMask?.[tz * W + tx];
    };
    for (let i = 0; i < n; i++) C[i] = hwPoint(P, i);
    for (let i = 0; i < n; i++) {
      const [x, z] = C[i];
      const tx = Math.floor(x),
        tz = Math.floor(z);
      if (!w.inBounds(tx, tz)) continue;
      const [ux, uz] = tanAt(P, i);
      let blocked = false;
      for (const o of [0, HW_HALF, -HW_HALF]) {
        if (lot(x + uz * o, z - ux * o)) blocked = true;
        // (and halfway to the next point)
        if (i + 1 < n && Math.abs(C[i + 1][0] - x) < 3) {
          const mx = (x + C[i + 1][0]) / 2,
            mz = (z + C[i + 1][1]) / 2;
          if (lot(mx + uz * o, mz - ux * o)) blocked = true;
        }
      }
      if (w.heightAt(x, z) < SEA_LEVEL + 0.05) st[i] = 3;
      else if (blocked) st[i] = 0;
      else {
        st[i] = 1;
        for (const v of towns) if (Math.abs(v.cx - x) < v.radius && Math.hypot(v.cx - x, v.cz - z) < v.radius * 0.85) st[i] = 2;
      }
    }
    // (round 43) nor on the inside of a bend tighter than its offset: the
    // road's centre line there runs back on itself (each step much shorter
    // than the track's, or reversed), and its deck folded over into a
    // knot of dark slivers beside a station's loop
    for (let i = 0; i + 1 < n; i++) {
      const tx = P[i * 2 + 2] - P[i * 2],
        tz = P[i * 2 + 3] - P[i * 2 + 1];
      const L2 = tx * tx + tz * tz;
      if (L2 < 1e-8 || L2 > 9) continue;
      if ((C[i + 1][0] - C[i][0]) * tx + (C[i + 1][1] - C[i][1]) * tz < 0.55 * L2) for (let m = Math.max(0, i - 3); m <= Math.min(n - 1, i + 4); m++) st[m] = 0;
    }
    // (round 29) the highway never runs along over another track: where a
    // branch turned off to the left, its road (on the right of its track)
    // ran across its trunk's rails at a shallow angle into a jagged knot of
    // decks. A short stretch over a track is a level crossing; a long one
    // is blocked, so the road keeps a gap from the other corridor
    if (segs) {
      const Hm = new Map();
      let x0 = Infinity,
        x1 = -Infinity,
        z0 = Infinity,
        z1 = -Infinity;
      for (const [x, z] of C) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        z0 = Math.min(z0, z);
        z1 = Math.max(z1, z);
      }
      for (const o of segs) {
        // (only the trunk a branch leaves: blocking every other line's
        // track as well cut most highways into stubs)
        if (o === s || o.kind !== 'rail' || o !== s.up) continue;
        const Q = o.pts;
        // (a branch of this line leaves it at its switch: that stretch never
        // breaks this line's own highway)
        let j0 = 0;
        if (o.junction && o.kingdom === s.kingdom)
          for (let m = 0; m + 1 < P.length; m += 2)
            if (Math.abs(P[m] - Q[0]) < 0.3 && Math.abs(P[m + 1] - Q[1]) < 0.3) {
              j0 = Math.round(5 / SPACING) * 2;
              break;
            }
        for (let j = j0; j + 1 < Q.length; j += 2) {
          const x = Q[j],
            z = Q[j + 1];
          if (x < x0 - 2 || x > x1 + 2 || z < z0 - 2 || z > z1 + 2) continue;
          const k = Math.floor(x) * 65536 + Math.floor(z);
          let a = Hm.get(k);
          if (!a) Hm.set(k, (a = []));
          a.push(x, z);
        }
      }
      if (Hm.size) {
        const over = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
          if (st[i] !== 1 && st[i] !== 3) continue;
          const [x, z] = C[i];
          const fx = Math.floor(x),
            fz = Math.floor(z);
          for (let dx = -1; dx <= 1 && !over[i]; dx++)
            for (let dz = -1; dz <= 1 && !over[i]; dz++) {
              const a = Hm.get((fx + dx) * 65536 + fz + dz);
              if (a) for (let m = 0; m < a.length; m += 2) if (Math.abs(a[m] - x) < 0.75 && Math.hypot(a[m] - x, a[m + 1] - z) < 0.75) over[i] = 1;
            }
        }
        for (let i = 0; i < n; ) {
          if (!over[i]) {
            i++;
            continue;
          }
          let j = i;
          while (j < n && over[j]) j++;
          if (j - i > 6) for (let m = i; m < j; m++) st[m] = 0;
          i = j;
        }
      }
      // (round 39) nor along another stretch's highway: where this road
      // would run within HW_TWIN of a road already laid (two lines out of
      // one platform, a branch along its trunk), that road serves (round
      // 38: two decks lay one over the other, their markings flickering)
      const Tw = new Map();
      for (const o of segs) {
        if (o === s || !o.hw || !o.hy) continue;
        const Q = o.pts,
          nq = Q.length / 2;
        for (let j = 0; j < nq; j++) {
          if (!o.hw[j] || !Number.isFinite(o.hy[j])) continue;
          const [x, z] = hwPoint(Q, j);
          if (x < x0 - 2 || x > x1 + 2 || z < z0 - 2 || z > z1 + 2) continue;
          const k = Math.floor(x) * 65536 + Math.floor(z);
          let a = Tw.get(k);
          if (!a) Tw.set(k, (a = []));
          a.push(x, z, o === s.up ? 1 : 0);
        }
      }
      // (a branch's road leaves its trunk's at the switch: there the two
      // run together for a few tiles)
      const JOIN_N = Math.round(5 / SPACING);
      // (a road crossing another's passes over it on a few points: only a
      // longer run beside it counts)
      const tw = new Uint8Array(n);
      if (Tw.size)
        for (let i = 0; i < n; i++) {
          const [x, z] = C[i];
          const fx = Math.floor(x),
            fz = Math.floor(z);
          let hit = false;
          for (let dx = -1; dx <= 1 && !hit; dx++)
            for (let dz = -1; dz <= 1 && !hit; dz++) {
              const a = Tw.get((fx + dx) * 65536 + fz + dz);
              if (a) for (let m = 0; m < a.length && !hit; m += 3) if ((!a[m + 2] || i > JOIN_N) && Math.abs(a[m] - x) < HW_TWIN && Math.hypot(a[m] - x, a[m + 1] - z) < HW_TWIN) hit = true;
            }
          if (hit) tw[i] = 1;
        }
      for (let i = 0; i < n; ) {
        if (!tw[i]) {
          i++;
          continue;
        }
        let j = i;
        while (j < n && tw[j]) j++;
        if (j - i > 4) for (let m = i; m < j; m++) st[m] = 0;
        i = j;
      }
    }
    // (round 41) the tiles under the other highways already laid (this
    // build's): an end never stops on another road's deck
    const other = new Set();
    for (const o of segs || []) {
      if (o === s || !o.hw || !o.hy) continue;
      const Q = o.pts,
        nq = Q.length / 2;
      for (let j = 0; j < nq; j++) {
        if (!o.hw[j] || !Number.isFinite(o.hy[j])) continue;
        const [x, z] = hwPoint(Q, j);
        const [ux, uz] = tanAt(Q, j);
        for (const o2 of [0, HW_HALF, -HW_HALF]) {
          const tx = Math.floor(x + uz * o2),
            tz = Math.floor(z - ux * o2);
          if (w.inBounds(tx, tz)) other.add(tz * W + tx);
        }
      }
    }
    // (round 41) point i stands on a town's street: the tile under its
    // centre line is a road of a paved town (Industrial or later, at most
    // HW_TOWN past its paving's edge, planner _pavedRadius: the terrain
    // draws its road tiles as paved streets there, worn roads past it), not
    // under another highway's deck, with a road beside it (round 40 took
    // any road within a tile of the point, among them the lone squares of
    // a surveyed road's diagonal steps and the worn paths out of town, but
    // none under its own deck of the last build, the streets it had crossed
    // among them: ends stopped on a lawn a tile past a street they had run
    // across, or at a field's edge by a path)
    const paved = [];
    for (const v of towns) if ((this.kingdoms[v.kingdom]?.era || 0) >= 4 && v.roadTiles?.length) paved.push([v.cx, v.cz, this._pavedRadius(v) + HW_TOWN]);
    const inPaving = (tx, tz) => paved.some(([x, z, R]) => (tx + 0.5 - x) ** 2 + (tz + 0.5 - z) ** 2 <= R * R);
    // (round 43: not a road laid under a highway's own deck, _widenAlong:
    // after a rebuild an end walked along its own old road to the edge of
    // the paving, and every point of it read as a street)
    const own = this._hwRoad;
    const isStreet = (t) => this.use[t] === USE.ROAD && w.height[t] >= SEA_LEVEL + 0.02 && !own?.has(t);
    const street = (i) => {
      const tx = Math.floor(C[i][0]),
        tz = Math.floor(C[i][1]);
      if (!w.inBounds(tx, tz) || tx < 1 || tz < 1 || tx >= W - 1 || tz >= w.h - 1) return false;
      const t = tz * W + tx;
      if (!isStreet(t) || other.has(t)) return false;
      if (!inPaving(tx, tz)) return false;
      return isStreet(t - 1) || isStreet(t + 1) || isStreet(t - W) || isStreet(t + W);
    };
    // (round 41) where no street lies on its line, a run may end at point
    // i inside a paved town on open ground from which a short street of at
    // most HW_ACCESS tiles over open ground in the paving reaches one of
    // the town's: that street is laid with the highway (its tiles, from
    // the deck's end on), so the deck ends on a street running on into the
    // town (_hwAccessLay). Null, or the tiles.
    // (round 43: over a farm's plot too, which gives up the tiles, layRoad,
    // and from a deck's end just past the paving's edge: only the street it
    // reaches must be the paved town's; round 41's short streets stopped at
    // the fields round every town, and a run out of a town whose last
    // houses stood beside its line found no end at all)
    const free = (t) => this.use[t] === USE.FREE || this.use[t] === USE.PLOT;
    const open = (t, tx, tz) => !other.has(t) && !(this.railMask?.[t] & 11) && !this.keepClear?.[t] && !this.airZone?.[t] && (this.use[t] === USE.PLOT ? w.height[t] >= SEA_LEVEL + 0.05 : this._roadOK(tx, tz));
    const access = (i) => {
      const tx = Math.floor(C[i][0]),
        tz = Math.floor(C[i][1]);
      if (!w.inBounds(tx, tz)) return null;
      const t0 = tz * W + tx;
      if (!free(t0) || !open(t0, tx, tz)) return null;
      const prev = new Map([[t0, -1]]);
      let ring = [t0];
      for (let d = 0; d < HW_ACCESS && ring.length; d++) {
        const nx = [];
        for (const t of ring) {
          const x = t % W,
            z = (t / W) | 0;
          for (const [ox, oz] of [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
          ]) {
            const u = (z + oz) * W + x + ox;
            if (prev.has(u) || !w.inBounds(x + ox, z + oz)) continue;
            if (isStreet(u) && !other.has(u) && inPaving(x + ox, z + oz)) {
              const path = [];
              for (let q = t; q >= 0; q = prev.get(q)) path.push(q);
              return path;
            }
            if (!free(u) || !open(u, x + ox, z + oz)) continue;
            prev.set(u, t);
            nx.push(u);
          }
        }
        ring = nx;
      }
      return null;
    };
    // (each tile's short street, once)
    const accT = new Map();
    const accessAt = (k) => {
      const t = Math.floor(C[k][1]) * W + Math.floor(C[k][0]);
      if (!accT.has(t)) accT.set(t, access(k));
      return accT.get(t);
    };
    // (round 43) each run's ends: the two chosen below (a0, b0), and the
    // others along it where a piece of it could end should it not be laid
    // whole (hwLevels): S where a piece may start, E where one may end
    // (the near side of each street it crosses, or a point a short street
    // can be laid on from), with each point's short street (acc)
    const cand = [],
      whyM = [];
    // a branch starts on its trunk: its highway joins the trunk's there
    // (round 39: where the trunk's deck runs past the switch, hwJoin)
    const jA = hwJoin(s) != null;
    for (let i = 0; i < n; ) {
      if (st[i] !== 1) {
        i++;
        continue;
      }
      let j = i;
      while (j < n) {
        if (st[j] === 1) {
          j++;
          continue;
        }
        if (st[j] === 3) {
          let m = j;
          while (m < n && st[m] === 3) m++;
          if (m < n && st[m] === 1 && m - j <= 10) {
            j = m;
            continue;
          }
        }
        break;
      }
      // (round 41) each end stops on the near side of the first street it
      // comes to: out into the town as far as a street (through open ground
      // in it, never over a building or a plot), else back along the run
      // to the street nearest its end, at the edge of that street the deck
      // comes from (round 40: an end ran on across a street to the lawn on
      // the far side, its kerb walls over the carriageway)
      const A = new Map();
      const endAt = (from, st1, lim) => {
        // (k short of lim, back along the run from its end)
        const ok = (k) => k >= 0 && k < n && (st1 < 0 ? k < lim : k > lim);
        // (the edge of the street at point k that the run comes from)
        const inner = (k) => {
          while (ok(k - st1) && street(k - st1)) k -= st1;
          return k;
        };
        const viaAccess = (k) => {
          const path = accessAt(k);
          if (path) A.set(k, path);
          return !!path;
        };
        // out from the run (from: its last point, st1: the way out) to a
        // street; else to a short street laid on to the town's
        for (const lay of [false, true])
          for (let k = from, c = 0; k >= 0 && k < n && c <= 40; k += st1, c++) {
            if (k !== from && st[k] !== 2) break;
            if (!lay && street(k)) return inner(k);
            if (lay && viaAccess(k)) return k;
          }
        // back along the run: the street nearest the end; else a short
        // street laid on from a point near the end
        for (let k = from - st1; ok(k); k -= st1) if (street(k)) return inner(k);
        for (let k = from - st1, c = 0; ok(k) && c < 10; k -= st1, c++) if (viaAccess(k)) return k;
        return -1;
      };
      const a = i === 0 && jA ? 0 : endAt(i, -1, j);
      const b = endAt(j - 1, 1, a >= 0 ? a : i - 1);
      const lo = a >= 0 ? a : i,
        hi = b >= 0 ? b : j - 1;
      const S = a >= 0 ? [a] : [],
        E = b >= 0 ? [b] : [];
      if (hi - lo >= 8) {
        for (let k = lo; k <= hi; ) {
          if (!street(k)) {
            k++;
            continue;
          }
          let q = k;
          while (q < hi && street(q + 1)) q++;
          if (k > lo) E.push(k);
          if (q < hi) S.push(q);
          k = q + 1;
        }
        for (let k = lo; k <= hi; k++) {
          if (st[k] === 3 || street(k)) continue;
          const path = accessAt(k);
          if (path) {
            A.set(k, path);
            S.push(k);
            E.push(k);
          }
        }
      }
      const S2 = [...new Set(S)].sort((u, v) => u - v),
        E2 = [...new Set(E)].sort((u, v) => u - v);
      if (S2.length && E2.length && E2[E2.length - 1] - S2[0] >= 8) {
        for (let m = lo; m <= hi; m++) hw[m] = st[m] === 3 ? 2 : 1;
        cand.push({ a: lo, b: hi, a0: a, b0: b, S: S2, E: E2, acc: A });
      } else if (j - i >= 8) whyM.push('noend');
      i = Math.max(j, hi + 1);
    }
    // (hwLevels levels the runs, cuts them back to pieces between these
    // ends where it must, and keeps the short streets of the ends it uses)
    s.hwCand = cand;
    s._hwMaskWhy = whyM;
    s._hwFresh = true;
    s._hwAcc = null;
    return hw;
  },
  // (round 41) Lay the access streets of a realm's highways (_hwMask): the
  // tiles from each deck's end to its town's street, on open ground.
  // Round 43: and give up the farm plot tiles under each deck's width (as
  // _hwMask reads it: the deck's edges and centre at each point and halfway
  // to the next), so no deck stands over a field's crops
  _hwAccessLay(k) {
    const w = this.world;
    const W = w.w;
    let laid = 0;
    for (const s of this.railNet || []) {
      if (s.kingdom !== k.id || !s.hw || !s.hy) continue;
      const P = s.pts,
        n = P.length / 2;
      for (let i = 0; i < n; i++) {
        if (!s.hw[i] || !Number.isFinite(s.hy[i]) || s.htun?.[i]) continue;
        const [x, z] = hwPoint(P, i);
        const [ux, uz] = tanAt(P, i);
        const at = [[x, z]];
        if (i + 1 < n && s.hw[i + 1]) {
          const [x2, z2] = hwPoint(P, i + 1);
          if (Math.abs(x2 - x) < 3) at.push([(x + x2) / 2, (z + z2) / 2]);
        }
        for (const [cx, cz] of at)
          for (const o of [0, HW_HALF, -HW_HALF]) {
            const tx = Math.floor(cx + uz * o),
              tz = Math.floor(cz - ux * o);
            if (!w.inBounds(tx, tz)) continue;
            const t = tz * W + tx;
            if (this.use[t] !== USE.PLOT) continue;
            this._removePlotTile(t);
            if (w.flora[t] === FLORA.WHEAT) w.setFlora(tx, tz, FLORA.NONE);
            if (w.type[t] === TILE.FARMLAND) w.setType(tx, tz, TILE.GRASS);
          }
      }
    }
    for (const s of this.railNet || []) {
      if (s.kingdom !== k.id || !s.hwAccess?.length) continue;
      for (const t of s.hwAccess) {
        const u = this.use[t];
        if (u === USE.PLOT ? w.height[t] < SEA_LEVEL + 0.05 : u !== USE.FREE || !this._roadOK(t % W, (t / W) | 0)) continue;
        const x = t % W,
          z = (t / W) | 0;
        let v = null,
          bd = Infinity;
        for (const vid of k.villages) {
          const u = this.villages[vid];
          const d = u?.alive ? Math.hypot(u.cx - x, u.cz - z) : Infinity;
          if (d < bd) (bd = d), (v = u);
        }
        // (round 45: laid as no town's street, so its town's planner never
        // takes it up again as a dead-end spur: round 44's access streets
        // were pruned tile by tile, and the deck ended in a meadow)
        if (v && this.layRoad(null, t)) laid++;
      }
    }
    // (round 45) and the road under each run's deck (_widenAlong), on every
    // build: round 44 laid it only when a line first became a highway, and
    // not at all, its tiles already marked as the highway's strip
    laid += this._widenAlong(k);
    if (laid) this.fieldVersion++;
    return laid;
  },
  // Highways: road tiles laid under the highway beside each track.
  _widenAlong(k) {
    const w = this.world;
    const W = w.w;
    let n = 0;
    for (const s of this.railNet || []) {
      if (s.kingdom !== k.id || !s.hw) continue;
      for (let i = 0; i < s.hw.length; i++) {
        if (!s.hw[i] || s.htun?.[i]) continue; // (no street over its tunnels)
        const [x, z] = hwPoint(s.pts, i);
        const tx = Math.floor(x),
          tz = Math.floor(z);
        if (!w.inBounds(tx, tz)) continue;
        const t = tz * W + tx;
        // (round 45: the strip's own mark, 4, is no bar to its road)
        if (this.use[t] !== USE.FREE || this.railMask?.[t] & 3 || w.height[t] < SEA_LEVEL + 0.05 || w.type[t] === TILE.ROCK || w.type[t] === TILE.SNOW) continue;
        let v = null,
          bd = Infinity;
        for (const vid of k.villages) {
          const u = this.villages[vid];
          const d = u?.alive ? Math.hypot(u.cx - x, u.cz - z) : Infinity;
          if (d < bd) (bd = d), (v = u);
        }
        if (v && this.layRoad(v, t)) {
          n++;
          (this._hwRoad || (this._hwRoad = new Set())).add(t);
        }
      }
    }
    if (n) this.fieldVersion++;
    return n;
  },
  // ------------------------------------------------------------ highways between towns
  // (round 45) The Atomic era's highways: a realm's turn (Civilization.
  // _realmJobs, a slice a tick) picks two of its towns with none between
  // them, nearest first (towns already joined by rail or a surveyed road
  // before others), searches a way from the street of one nearest the other
  // to any street of the other over open country (round hills at the road's
  // grade, off buildings, ruins, squares, the water and every other town's
  // paving, crossing a railway where it must), smooths it into gentle
  // curves and lays it on the ground: a road under its centre line, joined
  // to both towns' streets, its deck's strip kept clear of buildings, fields
  // and trees (hwRoadMask). A pair refused is tried again ten years on.
  roadHighways(kid = null) {
    const L = this.roadHw || [];
    return kid == null ? L : L.filter((h) => h.kingdom === kid);
  },
  // the highway whose road runs over tile t (its centre line's nearest point: {h, i}), or null
  roadHwAt(t) {
    return this.__rhTile?.get(t) || null;
  },
  _roadHw(k) {
    return runGen(this._roadHwG(k));
  },
  *_roadHwG(k) {
    if ((k.era || 0) < 6 || !this.law('civRoads')) return;
    if (!this.roadHw) this.roadHw = [];
    this._roadHwPrune();
    const W = this.world.w;
    const towns = k.villages.map((id) => this.villages[id]).filter((v) => v?.alive && v.roadTiles?.length);
    if (towns.length < 2) return;
    const mine = this.roadHw.filter((h) => h.kingdom === k.id).length;
    if (mine >= Math.min(RH.MAX, 1 + (towns.length >> 1))) return;
    const now = this.game.time.total;
    const fail = k.hwFail || (k.hwFail = {});
    const reach = 70 * Math.sqrt(Math.max(1, this.budget.area));
    const cap = this.villages[k.capital];
    const joined = (A, B) => this.railBetween(A.id, B.id) || (cap && ((A === cap && k.roadLinks?.has(B.id)) || (B === cap && k.roadLinks?.has(A.id))));
    const has = (v) => this.roadHw.some((h) => h.a === v.id || h.b === v.id);
    let best = null,
      bs = Infinity;
    for (let i = 0; i < towns.length; i++)
      for (let j = i + 1; j < towns.length; j++) {
        const A = towns[i],
          B = towns[j];
        if (A.landId !== B.landId || Math.abs(A.cx - B.cx) > W / 2) continue;
        const key = Math.min(A.id, B.id) + ':' + Math.max(A.id, B.id);
        if (now - (fail[key] ?? -1e9) < YEAR * 10) continue;
        if (this.roadHw.some((h) => (h.a === A.id && h.b === B.id) || (h.a === B.id && h.b === A.id))) continue;
        const d = Math.hypot(A.cx - B.cx, A.cz - B.cz);
        if (d > reach || d - this._pavedRadius(A) - this._pavedRadius(B) < RH.MIN - 3) continue;
        const s = d - (joined(A, B) ? 15 : 0) - (has(A) && has(B) ? -20 : !has(A) && !has(B) ? 6 : 0);
        if (s < bs) (bs = s), (best = { A, B, key });
      }
    if (!best) return;
    const r = yield* this._roadHwSurvey(best.A, best.B);
    const why = this.hwRoadWhy || (this.hwRoadWhy = {});
    if (!r || r.why) {
      fail[best.key] = now;
      const y = r?.why || 'path';
      why[y] = (why[y] || 0) + 1;
      return;
    }
    // (the world moved on while the search ran: the strip is checked again)
    const bad = this._roadHwClearOf(r.pts, best.A, best.B, null, r.st);
    if (bad) {
      fail[best.key] = now;
      why[bad] = (why[bad] || 0) + 1;
      return;
    }
    why.laid = (why.laid || 0) + 1;
    this._roadHwLay(k, best.A, best.B, r);
  },
  // the built-up middles of the towns other than A and B near a box (their
  // outskirts, fields and lanes may be passed: their buildings never are)
  _roadHwOthers(A, B, x0, z0, x1, z1) {
    const out = [];
    for (const v of this.villages) {
      if (!v?.alive || v === A || v === B) continue;
      const P = this._pavedRadius(v),
        R = Math.min(P, (v.buildRadius || v.radius || 6) * RH.OTHER);
      if (v.cx + P < x0 || v.cx - P > x1 || v.cz + P < z0 || v.cz - P > z1) continue;
      out.push([v.cx, v.cz, R, P]);
    }
    return out;
  },
  // The way from a street of A to a street of B: {pts (the smoothed centre
  // line, flat), ys (its levels), len} or {why}
  *_roadHwSurvey(A, B) {
    const w = this.world;
    const W = w.w,
      H = w.h;
    const use = this.use;
    const RA = this._pavedRadius(A),
      RB = this._pavedRadius(B);
    const d2 = (v, i) => ((i % W) + 0.5 - v.cx) ** 2 + (((i / W) | 0) + 0.5 - v.cz) ** 2;
    // a town's streets: the roads within its paving joined edge to edge to
    // its own (the roads out to its station, its fields and the next town
    // among them), never another highway's
    const streets = (v, R) => {
      const S = new Set();
      const ok = (i) => use[i] === USE.ROAD && d2(v, i) <= R * R && w.height[i] >= SEA_LEVEL + 0.02 && !this.__rhTile?.has(i) && !this.hwRoadMask?.[i] && !(this.railMask?.[i] & 4);
      const st = [];
      for (const i of v.roadTiles) if (!S.has(i) && ok(i)) S.add(i), st.push(i);
      while (st.length) {
        const i = st.pop();
        const x = i % W;
        for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, i - W, i + W]) if (j >= 0 && j < w.size && !S.has(j) && ok(j)) S.add(j), st.push(j);
      }
      return S;
    };
    const Aset = streets(A, RA),
      Bset = streets(B, RB);
    for (const i of Aset) if (Bset.has(i)) Aset.delete(i);
    const ST = new Set([...Aset, ...Bset]);
    if (!Aset.size || !Bset.size) return { why: 'street' };
    // the start: A's street nearest B (its edge facing B); the search ends
    // on any of B's streets, aimed at B's nearest A
    let s0 = -1,
      g0 = -1,
      bd = Infinity;
    for (const i of Aset) {
      const d = d2(B, i);
      if (d < bd) (bd = d), (s0 = i);
    }
    bd = Infinity;
    for (const i of Bset) {
      const d = d2(A, i);
      if (d < bd) (bd = d), (g0 = i);
    }
    const BM = RH.BOX;
    const x0 = Math.max(2, Math.floor(Math.min(A.cx, B.cx) - BM)),
      x1 = Math.min(W - 3, Math.ceil(Math.max(A.cx, B.cx) + BM)),
      z0 = Math.max(2, Math.floor(Math.min(A.cz, B.cz) - BM)),
      z1 = Math.min(H - 3, Math.ceil(Math.max(A.cz, B.cz) + BM));
    const others = this._roadHwOthers(A, B, x0, z0, x1, z1);
    const kc = this.keepClear,
      az = this.airZone,
      rm = this.railMask,
      hm = this.hwRoadMask,
      ht = w.height;
    const blocked = (u) => u === USE.BUILDING || u === USE.RUIN || u === USE.QUARRY;
    const RA3 = (RA - 3) ** 2,
      RB3 = (RB - 3) ** 2;
    // the ground just off a street, where the deck still has a street's width
    const nearS = new Set();
    for (const S of [Aset, Bset])
      for (const i of S)
        for (let dz = -1; dz <= 1; dz++)
          for (let dx = -1; dx <= 1; dx++) {
            const j = i + dz * W + dx;
            if (!Aset.has(j) && !Bset.has(j)) nearS.add(j);
          }
    const cost = (i) => {
      const x = i % W,
        z = (i / W) | 0;
      if (x < x0 || x > x1 || z < z0 || z > z1) return Infinity;
      // A's and B's streets (their squares among them) are the ways in and
      // out: the run itself starts where the way leaves the last of them
      if (Aset.has(i) || Bset.has(i)) return 1;
      if (ht[i] < SEA_LEVEL + 0.05) return Infinity;
      const u = use[i];
      if (blocked(u) || kc?.[i] || az?.[i] || hm?.[i] || rm?.[i] & 4) return Infinity;
      // inside A's or B's paving off the streets: open ground or a field,
      // never beside a building (below), dearer in from the edge
      const da = d2(A, i),
        db = d2(B, i);
      const ina = da <= RA * RA,
        inb = db <= RB * RB;
      if ((ina || inb) && u !== USE.FREE && u !== USE.PLOT) return Infinity;
      let oc = 0;
      for (const [cx, cz, R, P] of others) {
        const dd = (x + 0.5 - cx) ** 2 + (z + 0.5 - cz) ** 2;
        if (dd <= R * R) return Infinity;
        if (dd <= P * P) oc = 4;
      }
      const t = w.type[i];
      if (t === TILE.LAVA || t === TILE.ICE) return Infinity;
      // room for the deck's width: nothing built on a tile edge to edge
      // with it (corner to corner its strip never reaches), unless it is just
      // off a street, where the deck is still a street's width (the strip
      // itself is checked after: _roadHwClearOf)
      let c = (u === USE.ROAD ? 0.75 : 1) + oc;
      let sl = 0;
      const nr = nearS.has(i);
      for (let dz = -1; dz <= 1; dz++)
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dz) continue;
          const j = i + dz * W + dx;
          if (!dx || !dz) {
            if ((blocked(use[j]) && !nr) || hm?.[j] || rm?.[j] & 4) return Infinity;
            // (nor its edge over a square, a parade pad, an airport's ground
            // or the water, but where it meets its street)
            if (!nr && !ST.has(j) && (kc?.[j] || az?.[j] || ht[j] < SEA_LEVEL + 0.03)) return Infinity;
          }
          if (ht[j] < SEA_LEVEL + 0.05) c += 1.5;
          if (!dx || !dz) sl = Math.max(sl, Math.abs(ht[j] - ht[i]));
        }
      if (sl > RH.SLOPE) return Infinity;
      c += sl * 8;
      if (ina || inb) c += (ina ? da : db) > (ina ? RA3 : RB3) ? 3 : 6; // (a town's open ground: dear, its middle dearer)
      if (u === USE.PLOT) c += 3;
      if (t === TILE.ROCK) c += RH.ROCK;
      if (t === TILE.SNOW) c += RH.ROCK * 1.5;
      // a railway is crossed, never followed; a guideway or a viaduct passed under
      const r = rm?.[i] || 0;
      if (r & 1) c += 7;
      if (r & 2) c += 9;
      if (r & 8) c += 1.5;
      if (w.flora[i] === FLORA.BOULDER) c += 2;
      return c;
    };
    const climb = { h: this._railHS(), g: RH.GRADE * 0.75, k: 40 };
    const sx = s0 % W,
      sy = (s0 / W) | 0;
    const p = yield* civPathG(w, sx, sy, g0 % W, (g0 / W) | 0, cost, 16000, 0.75, (i) => Bset.has(i), null, climb);
    if (!p || !p.length || !Bset.has(p[p.length - 1])) return { why: 'path' };
    const full = [s0, ...p];
    // the run: from the last of A's streets it leaves to the first of B's
    let s = 0;
    for (let q = 0; q < full.length; q++) if (Aset.has(full[q])) s = q;
    const T = full.slice(s);
    if (T.length < 6) return { why: 'short' };
    const C0 = T.map((i) => [(i % W) + 0.5, ((i / W) | 0) + 0.5]);
    // gentle curves where the strip stays clear, tighter ones where not
    let pts = null,
      why = 'lot';
    for (const [eps, it] of [
      [0.8, 3],
      [0.45, 2],
      [0, 1],
    ]) {
      const Q = chaikinKeep(eps ? rdp(C0, eps) : C0, it);
      const P = resampleFlat(Q, RH.STEP);
      const bad = this._roadHwClearOf(P, A, B, others, ST);
      if (!bad) {
        pts = P;
        break;
      }
      why = bad;
    }
    if (!pts) return { why };
    const n = pts.length / 2;
    let len = 0;
    for (let i = 1; i < n; i++) len += Math.hypot(pts[i * 2] - pts[i * 2 - 2], pts[i * 2 + 1] - pts[i * 2 - 1]);
    if (len < RH.MIN) return { why: 'short' };
    const lv = roadHwBed(w, pts);
    if (lv.why) return { why: lv.why };
    return { pts: Float32Array.from(pts), ys: lv.ys, bed: lv.bed, len, st: ST };
  },
  // The deck's strip along centre line P (flat): null when clear, else why
  // not ('lot': over a building, a ruin, a square, an airport's zone,
  // another highway or another town; 'wet': over the water)
  _roadHwClearOf(P, A, B, others = null, streets = null) {
    const w = this.world;
    const W = w.w;
    const n = P.length / 2;
    if (!others) {
      let x0 = Infinity,
        x1 = -Infinity,
        z0 = Infinity,
        z1 = -Infinity;
      for (let i = 0; i < n; i++) {
        x0 = Math.min(x0, P[i * 2]);
        x1 = Math.max(x1, P[i * 2]);
        z0 = Math.min(z0, P[i * 2 + 1]);
        z1 = Math.max(z1, P[i * 2 + 1]);
      }
      others = this._roadHwOthers(A, B, x0 - 2, z0 - 2, x1 + 2, z1 + 2);
    }
    const h = { pts: P };
    const F = roadHwFrame(h);
    const RA = this._pavedRadius(A),
      RB = this._pavedRadius(B);
    const inAB = (x, z) => (x - A.cx) ** 2 + (z - A.cz) ** 2 <= RA * RA || (x - B.cx) ** 2 + (z - B.cz) ** 2 <= RB * RB;
    const O = [0, 0.3, -0.3, RH.HALF + 0.06, -RH.HALF - 0.06];
    for (let i = 0; i < n; i++) {
      const at = [[P[i * 2], P[i * 2 + 1], F.Nx[i], F.Nz[i], F.wf[i]]];
      if (i + 1 < n) at.push([(P[i * 2] + P[i * 2 + 2]) / 2, (P[i * 2 + 1] + P[i * 2 + 3]) / 2, F.Nx[i], F.Nz[i], (F.wf[i] + F.wf[i + 1]) / 2]);
      for (const [x, z, nx, nz, f] of at)
        for (const o of O) {
          const px = x + nx * o * f,
            pz = z + nz * o * f;
          const tx = Math.floor(px),
            tz = Math.floor(pz);
          if (tx < 1 || tz < 1 || tx >= W - 1 || tz >= w.h - 1) return 'lot';
          const t = tz * W + tx;
          const u = this.use[t];
          // (over A's or B's own streets, its square among them: a street meeting a street)
          if (u === USE.ROAD && streets?.has(t)) continue;
          const bad = (u === USE.BUILDING || u === USE.RUIN || u === USE.QUARRY ? 'u' + u : this.keepClear?.[t] ? 'kc' : this.airZone?.[t] ? 'air' : this.hwRoadMask?.[t] ? 'hm' : this.railMask?.[t] & 4 ? 'rm4' : w.height[t] < SEA_LEVEL + 0.03 ? 'wet' : !inAB(px, pz) && others.some(([cx, cz, R]) => (px - cx) ** 2 + (pz - cz) ** 2 <= R * R) ? 'oth' : null);
          if (bad) return bad === 'wet' ? 'wet' : 'lot';
        }
    }
    return null;
  },
  // Lay highway r between towns A and B: its road, its strip, its traffic map
  _roadHwLay(k, A, B, r) {
    const w = this.world;
    const W = w.w;
    const P = r.pts,
      n = P.length / 2;
    const h = { id: (this._nextHw = (this._nextHw || 0) + 1), kingdom: k.id, a: A.id, b: B.id, pts: P, ys: r.ys, len: r.len, built: this.game.time.total, road: [], tiles: [] };
    // the road under its centre line, joined edge to edge (a car's street
    // never meets the next at a corner only)
    const road = [];
    const tileAt = (x, z) => Math.floor(z) * W + Math.floor(x);
    let prev = -1;
    for (let i = 0; i + 1 < n; i++) {
      const ax = P[i * 2],
        az = P[i * 2 + 1],
        bx = P[i * 2 + 2],
        bz = P[i * 2 + 3];
      for (let s = 0; s < 4; s++) {
        const x = ax + ((bx - ax) * s) / 4,
          z = az + ((bz - az) * s) / 4;
        const t = tileAt(x, z);
        if (t === prev) continue;
        if (prev >= 0 && (t % W) !== (prev % W) && ((t / W) | 0) !== ((prev / W) | 0)) {
          // (a diagonal step: the corner nearer the line between them)
          const c1 = ((prev / W) | 0) * W + (t % W),
            c2 = ((t / W) | 0) * W + (prev % W);
          const d = (c) => Math.hypot((c % W) + 0.5 - x, ((c / W) | 0) + 0.5 - z);
          road.push(d(c1) <= d(c2) ? c1 : c2);
        }
        road.push(t);
        prev = t;
      }
    }
    const lt = tileAt(P[n * 2 - 2], P[n * 2 - 1]);
    if (lt !== prev) road.push(lt);
    for (const t of road) {
      if (this.use[t] === USE.BUILDING || this.use[t] === USE.RUIN) continue;
      if (this.use[t] !== USE.ROAD && w.height[t] >= SEA_LEVEL) this.layRoad(null, t);
      h.road.push(t);
    }
    // the deck's strip, and a little room past its edges for the trees
    const strip = new Set();
    const F = roadHwFrame(h);
    for (let i = 0; i < n; i++) {
      const at = [[P[i * 2], P[i * 2 + 1]]];
      if (i + 1 < n) at.push([(P[i * 2] + P[i * 2 + 2]) / 2, (P[i * 2 + 1] + P[i * 2 + 3]) / 2]);
      for (const [x, z] of at)
        for (let o = -RH.HALF - 0.45; o <= RH.HALF + 0.46; o += 0.26) {
          const t = tileAt(x + F.Nx[i] * o * F.wf[i], z + F.Nz[i] * o * F.wf[i]);
          if (t < 0 || t >= w.size) continue;
          if (Math.abs(o) <= RH.HALF + 0.08) strip.add(t);
          const f = w.flora[t];
          if (f && (isTreeId(f) || f === FLORA.BOULDER || f === FLORA.WHEAT) && (Math.abs(o) <= RH.HALF + 0.08 || isTreeId(f))) w.setFlora(t % W, (t / W) | 0, FLORA.NONE);
        }
    }
    for (const t of strip) {
      if (this.use[t] === USE.PLOT) {
        this._removePlotTile(t);
        if (w.type[t] === TILE.FARMLAND) w.setType(t % W, (t / W) | 0, TILE.GRASS);
      }
      h.tiles.push(t);
    }
    if (r.bed) this._roadHwGrade(h, r.bed, r.st);
    this.roadHw.push(h);
    this._roadHwMaps();
    this.fieldVersion++;
    this.infraVersion++;
    this._firstUse(k, 'highway', { x: P[(n >> 1) * 2], z: P[(n >> 1) * 2 + 1] });
    return h;
  },
  // Grade the ground under highway h to its bed (levels at its centre
  // line's points): every tile within RH.BED of the line set to the level of
  // its nearest point, so the ground lies level across under the deck's
  // whole width, and the ring beyond eased half way, as a building's site
  // is (planner.js _flatten); never a building's, a ruin's or a quarry's
  // tile or one beside it, a railway's, a square, the water, another
  // highway's or the two towns' own streets
  _roadHwGrade(h, bed, streets) {
    const w = this.world;
    const W = w.w;
    const P = h.pts,
      n = P.length / 2;
    let x0 = Infinity,
      x1 = -Infinity,
      z0 = Infinity,
      z1 = -Infinity;
    for (let i = 0; i < n; i++) {
      x0 = Math.min(x0, P[i * 2]);
      x1 = Math.max(x1, P[i * 2]);
      z0 = Math.min(z0, P[i * 2 + 1]);
      z1 = Math.max(z1, P[i * 2 + 1]);
    }
    const R2 = RH.BED + 0.9;
    x0 = Math.max(1, Math.floor(x0 - R2));
    x1 = Math.min(W - 2, Math.ceil(x1 + R2));
    z0 = Math.max(1, Math.floor(z0 - R2));
    z1 = Math.min(w.h - 2, Math.ceil(z1 + R2));
    const hard = (t) => {
      const u = this.use[t];
      return u === USE.BUILDING || u === USE.RUIN || u === USE.QUARRY;
    };
    const keep = (t) => {
      if (this.railMask?.[t] || this.keepClear?.[t] || this.hwRoadMask?.[t] || streets?.has(t) || w.height[t] < SEA_LEVEL + 0.05) return true;
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) if (hard(t + dz * W + dx)) return true;
      return false;
    };
    let touched = 0;
    for (let z = z0; z <= z1; z++)
      for (let x = x0; x <= x1; x++) {
        const t = z * W + x;
        const cx = x + 0.5,
          cz = z + 0.5;
        // the nearest point of the centre line (on its segments)
        let bd = Infinity,
          by = 0;
        for (let i = 0; i + 1 < n; i++) {
          const ax = P[i * 2],
            az = P[i * 2 + 1],
            dx = P[i * 2 + 2] - ax,
            dz = P[i * 2 + 3] - az;
          const L2 = dx * dx + dz * dz || 1;
          const f = Math.max(0, Math.min(1, ((cx - ax) * dx + (cz - az) * dz) / L2));
          const d = (cx - ax - dx * f) ** 2 + (cz - az - dz * f) ** 2;
          if (d < bd) (bd = d), (by = bed[i] + (bed[i + 1] - bed[i]) * f);
        }
        if (bd > R2 * R2 || keep(t)) continue;
        const k = bd <= RH.BED * RH.BED ? 1 : 0.5;
        const v = Math.max(SEA_LEVEL + 0.05, w.height[t] + (by - w.height[t]) * k);
        if (Math.abs(v - w.height[t]) < 0.005) continue;
        w.height[t] = v;
        touched++;
      }
    if (touched) {
      w.markDirty('height', x0, z0, x1, z1);
      this._heightTouched?.(x0 - 1, z0 - 1, x1 + 1, z1 + 1);
    }
    h.graded = touched;
  },
  // the strip mask (no building, field or tree on a highway's deck), the
  // map from each road tile to its highway and nearest centre point, and
  // the road a town's street tidying leaves (__rhKeep: the highway's own
  // road and the street round each end, so an end stays on its street)
  _roadHwMaps() {
    const w = this.world;
    const N = w.size;
    if (!this.hwRoadMask || this.hwRoadMask.length !== N) this.hwRoadMask = new Uint8Array(N);
    else this.hwRoadMask.fill(0);
    const M = (this.__rhTile = new Map());
    const K = (this.__rhKeep = new Set());
    for (const h of this.roadHw || []) {
      for (const t of h.tiles) this.hwRoadMask[t] = 1;
      const P = h.pts,
        n = P.length / 2;
      for (const t of h.road) K.add(t);
      for (const e of [0, n - 1]) {
        const ex = Math.floor(P[e * 2]),
          ez = Math.floor(P[e * 2 + 1]);
        for (let oz = -1; oz <= 1; oz++) for (let ox = -1; ox <= 1; ox++) if (w.inBounds(ex + ox, ez + oz)) K.add((ez + oz) * w.w + ex + ox);
      }
      for (const t of h.road) {
        const x = (t % w.w) + 0.5,
          z = ((t / w.w) | 0) + 0.5;
        let bi = 0,
          bd = Infinity;
        for (let i = 0; i < n; i++) {
          const d = (P[i * 2] - x) ** 2 + (P[i * 2 + 1] - z) ** 2;
          if (d < bd) (bd = d), (bi = i);
        }
        M.set(t, { h, i: bi });
      }
    }
  },
  // after a load (save and load): a survey under way is a generator, which
  // a save does not hold, so it is dropped and asked again in its turn; the
  // highway maps (runtime caches) are made again from the highways
  _modernOnLoad() {
    if (this._railRun && typeof this._railRun.gen?.next !== 'function') this._railRun = null;
    this._roadHwMaps();
  },
  // highways whose towns are gone are taken up (their road stays)
  _roadHwPrune() {
    const L = this.roadHw;
    if (!L?.length) return;
    const keep = L.filter((h) => this.villages[h.a]?.alive && this.villages[h.b]?.alive);
    if (keep.length === L.length) {
      for (const h of L) {
        const o = this.villages[h.a].kingdom;
        if (o !== h.kingdom && o === this.villages[h.b].kingdom) h.kingdom = o; // (conquered with its towns)
      }
      return;
    }
    this.roadHw = keep;
    this._roadHwMaps();
    this.infraVersion++;
  },
  // the ground under highways changed: their levels again (InfraRenderer's
  // edits); never refused, the deck follows the new ground
  roadHwRelevel(h) {
    const r = roadHwLevels(this.world, h.pts);
    h.ys = r.ys;
  },
  // ------------------------------------------------------------ power lines
  // the edge of a town's built ground (its blocks and streets end inside it)
  _townEdge(v) {
    return Math.max(v.radius || 6, (v.buildRadius || 0) + 1) + 1;
  },
  // a pylon near (x, z): never on a street, a square, a plot, a building
  // or the water, and never inside a town; nudged along or across the line
  // by up to two tiles, else none (the span runs on to the next)
  _pylonSpot(x, z, ux, uz) {
    const w = this.world;
    const ok = (px, pz) => {
      const tx = Math.floor(px),
        tz = Math.floor(pz);
      if (!w.inBounds(tx, tz)) return false;
      const i = tz * w.w + tx;
      if (w.height[i] < SEA_LEVEL + 0.08 || this.use[i] !== USE.FREE || this.keepClear?.[i] || this.railMask?.[i]) return false;
      if (w.type[i] === TILE.ROAD) return false;
      for (const v of this.villages) {
        if (!v?.alive) continue;
        const r = this._townEdge(v) - 0.5;
        if (Math.abs(v.cx - px) < r && Math.abs(v.cz - pz) < r && Math.hypot(v.cx - px, v.cz - pz) < r) return false;
      }
      return true;
    };
    for (const [a, c] of [[0, 0], [0.8, 0], [-0.8, 0], [0, 1], [0, -1], [1.6, 0], [-1.6, 0], [0, 2], [0, -2]]) {
      const px = x + ux * a - uz * c,
        pz = z + uz * a + ux * c;
      if (ok(px, pz)) return [px, pz];
    }
    return null;
  },
  // Each town of the realm draws power from its nearest plant on the same
  // land: a straight line of pylons every five tiles.
  _powerGrid(k) {
    const src = [];
    for (const b of this.buildings) if (b.alive && !b.constructing && b.kingdom === k.id && BUILDING_TYPES[b.type].power) src.push(b);
    const lines = [];
    const reach = 70 * this._villageSpread();
    for (const vid of k.villages) {
      const v = this.villages[vid];
      if (!v?.alive) continue;
      v.powered = false;
      v.powerFrom = null;
      if (!src.length || v.pop < 12) continue;
      let best = null,
        bd = Infinity;
      for (const b of src) {
        const bv = this.villages[b.village];
        if (bv && bv.landId !== v.landId) continue;
        const d = Math.hypot(b.x - v.cx, b.z - v.cz);
        if (d < bd) (bd = d), (best = b);
      }
      if (!best || bd > reach) continue;
      v.powered = true;
      v.powerFrom = best.id;
      if (best.village === v.id) continue;
      // from the plant to the town's substation at the edge of town (round
      // 25: the line ran on to within 0.7 of the town's radius, its wires
      // over the blocks and a pylon stood on a main plaza): the town's
      // 'pylon' building when it stands at the edge, else the edge itself
      const dx = v.cx - best.x,
        dz = v.cz - best.z;
      const L = Math.hypot(dx, dz) || 1;
      const Re = this._townEdge(v);
      let ex = v.cx - (dx / L) * Re,
        ez = v.cz - (dz / L) * Re;
      const sub = v.buildings.find((b) => b.alive && b.type === 'pylon');
      if (sub && Math.hypot(sub.x - v.cx, sub.z - v.cz) > Re - 2.5) (ex = sub.x), (ez = sub.z);
      const len = Math.hypot(ex - best.x, ez - best.z);
      const pylons = [];
      const n = Math.max(1, Math.round(len / 5));
      for (let i = 1; i < n; i++) {
        const p = this._pylonSpot(best.x + ((ex - best.x) * i) / n, best.z + ((ez - best.z) * i) / n, (ex - best.x) / len, (ez - best.z) / len);
        if (p) pylons.push(p[0], p[1]);
      }
      lines.push({ id: best.id * 4096 + v.id, kingdom: k.id, from: best.id, to: v.id, pts: [best.x, best.z, ex, ez], pylons, sub: !!sub && ex === sub.x });
    }
    const old = this.power.filter((l) => l.kingdom === k.id);
    const sig = (L) => L.map((l) => l.id).join(',');
    if (sig(old) === sig(lines)) return;
    this.power = this.power.filter((l) => l.kingdom !== k.id).concat(lines);
    this.infraVersion++;
  },

  // ------------------------------------------------------------ aircraft
  _airDecisions(k) {
    const F = this.game.fleet;
    if (!F?.requestFlight) return;
    const has = (t) => k.techs.has(t);
    const fields = [];
    const halls = [];
    for (const vid of k.villages) {
      const v = this.villages[vid];
      if (!v?.alive) continue;
      if (v.hall?.alive && !v.hall.constructing) halls.push(v.hall);
      for (const b of v.buildings) if (b.alive && !b.constructing && BUILDING_TYPES[b.type].air) fields.push(b);
    }
    const busy = F.airCount?.(k.id) ?? 0;
    if (busy >= 3 + k.villages.length) return;
    const pick = (L) => L[(this.rng.next() * L.length) | 0];
    // war: biplanes, then jets, strafe the enemy's armies and towns
    const enemies = this.enemiesOf(k.id);
    if (fields.length && enemies.length && this.rng.chance(0.6)) {
      const from = pick(fields);
      let tgt = null,
        td = Infinity;
      for (const a of this.armies) {
        if (!enemies.includes(a.kingdom) || !a.units?.size) continue;
        const u = this.game.units.byId.get(a.bearer) || a.units.values().next().value;
        if (!u) continue;
        const d = Math.hypot(u.x - from.x, u.z - from.z);
        if (d < td) (td = d), (tgt = { x: u.x, z: u.z });
      }
      if (!tgt)
        for (const e of enemies)
          for (const vid of this.kingdoms[e]?.villages || []) {
            const ev = this.villages[vid];
            if (!ev?.alive) continue;
            const d = Math.hypot(ev.cx - from.x, ev.cz - from.z);
            if (d < td) (td = d), (tgt = { x: ev.cx, z: ev.cz });
          }
      if (tgt && td < 160 * this._villageSpread()) {
        const f = F.requestFlight({ kind: has('jets') ? 'jet' : 'biplane', kingdom: k.id, from: from.id, to: tgt, cargo: { strike: true } });
        if (f) this._firstUse(k, 'sortie', tgt);
      }
    }
    // peace: airliners to the airports of friendly realms, planes between the realm's towns
    if (fields.length && this.rng.chance(0.7)) {
      const from = pick(fields);
      let to = null;
      if (has('jets') && BUILDING_TYPES[from.type].air >= 2) {
        let bs = -Infinity;
        for (const b of this.buildings) {
          if (!b.alive || b.constructing || b.type !== 'airport' || b.kingdom === k.id || this.atWar(b.kingdom, k.id)) continue;
          const r = this.relations.get(this._relKeyOf(b.kingdom, k.id));
          const sc = (r?.opinion ?? 0) + (r?.ally ? 30 : 0) + this.rng.next() * 20;
          if ((r?.opinion ?? 0) > -10 && sc > bs) (bs = sc), (to = b);
        }
      }
      if (!to) {
        const others = fields.filter((b) => b !== from && Math.hypot(b.x - from.x, b.z - from.z) > 20);
        const far = halls.filter((h) => h.village !== from.village && Math.hypot(h.x - from.x, h.z - from.z) > 25);
        to = others.length ? pick(others) : far.length ? pick(far) : null;
      }
      if (to) {
        const f = F.requestFlight({ kind: to.type === 'airport' && to.kingdom !== k.id ? 'airliner' : has('jets') && this.rng.chance(0.5) ? 'airliner' : 'plane', kingdom: k.id, from: from.id, to: to.id, cargo: { gold: 6, trade: true } });
        if (f) this._firstUse(k, 'airtrade', { x: from.x, z: from.z });
      }
    }
    // Robotics: delivery drones hop over the cities; VTOL: sky taxis between towns
    if (has('robotics'))
      for (const h of halls) {
        const v = this.villages[h.village];
        if (!v || v.tier < 1 || !this.rng.chance(0.5)) continue;
        const homes = v.buildings.filter((b) => b.alive && !b.constructing && (b.type === 'house' || b.type === 'apartment' || b.type === 'rowhouse') && Math.hypot(b.x - h.x, b.z - h.z) > 4);
        if (homes.length) F.requestFlight({ kind: 'drone', kingdom: k.id, from: h.id, to: pick(homes).id, cargo: { parcel: 1 } });
      }
    if (has('vtol') && halls.length >= 2 && this.rng.chance(0.6)) {
      const a = pick(halls);
      const b = pick(halls.filter((h) => h !== a));
      if (b) F.requestFlight({ kind: 'skytaxi', kingdom: k.id, from: a.id, to: b.id, cargo: { passengers: 4 } });
    }
  },
  // An aircraft has landed (Fleets 'fleet:landed').
  _onAirLanded(e) {
    if (!e) return;
    const K = this.kingdoms[e.kingdom];
    if (!K?.alive) return;
    const c = e.cargo || {};
    if (c.strike) {
      // a strafing run: a few of the enemy's soldiers near the target are hit
      const U = this.game.units;
      const foes = U?.query?.(e.x, e.z, 4, (o) => o.alive && o.species === 'human' && o.job === 'soldier' && o.kingdom >= 0 && this.atWar(o.kingdom, K.id)) || [];
      for (let i = 0; i < Math.min(3, foes.length); i++) U.damage?.(foes[i], 6 + this.rng.next() * 6, null, { cause: 'battle' });
      if (foes.length) this._fx('sparks', e.x, e.z, 0.8);
      return;
    }
    if (!c.trade || e.early) return;
    const toB = this._bById.get(e.to),
      fromB = this._bById.get(e.from);
    const tv = toB ? this.villages[toB.village] : null,
      fv = fromB ? this.villages[fromB.village] : null;
    const gold = (c.gold || 6) * (e.kind === 'airliner' ? 1.5 : 1);
    if (tv?.alive) tv.gold += gold * 0.5;
    if (fv?.alive) fv.gold += gold * 0.5;
    if (tv && fv && tv.kingdom !== fv.kingdom) {
      const r = this.rel(tv.kingdom, fv.kingdom);
      r.opinion = Math.min(100, r.opinion + 2); // travel brings realms closer
    }
  },

  // ------------------------------------------------------------ rockets and starships
  _spaceDecisions(k) {
    const now = this.game.time.total;
    const has = (t) => k.techs.has(t);
    let pad = null,
      port = null;
    for (const vid of k.villages) {
      const v = this.villages[vid];
      if (!v?.alive) continue;
      for (const b of v.buildings) {
        if (!b.alive || b.constructing) continue;
        if (b.type === 'launchpad' && !pad) pad = b;
        if (b.type === 'spaceport' && !port) port = b;
      }
    }
    const site = port || pad;
    if (!site) return;
    let payload = null;
    if (has('starships') && port && now - (k.starshipT ?? -1e9) > YEAR * 25) payload = 'starship';
    else if (has('orbital') && port && !k.orbitalStation && now - (k.launchT ?? -1e9) > YEAR * 2) payload = 'station';
    else if ((k.satellites || 0) < 6 && now - (k.launchT ?? -1e9) > YEAR * 6) payload = 'satellite';
    if (!payload) return;
    const F = this.game.fleet;
    k.launchT = now;
    if (payload === 'starship') k.starshipT = now;
    if (F?.requestLaunch) {
      if (!F.requestLaunch({ kingdom: k.id, from: (payload === 'satellite' ? pad || port : port).id, payload })) {
        k.launchT = now - YEAR * 5; // the weather: try again soon
        if (payload === 'starship') k.starshipT = now - YEAR * 24;
      }
    } else this._onOrbit({ kingdom: k.id, payload, x: site.x, z: site.z });
  },
  // A payload has reached orbit (Fleets 'fleet:orbit').
  _onOrbit(e) {
    const K = this.kingdoms[e?.kingdom];
    if (!K?.alive) return;
    const pos = { x: e.x, z: e.z };
    if (e.payload === 'satellite') {
      K.satellites = (K.satellites || 0) + 1;
      if (!this._techFirst.has('orbit')) {
        this._techFirst.add('orbit');
        this._note(`🚀 ${this._kn(K)} puts the world's first satellite into orbit`, 'good', pos, 'firstorbit', 1);
        this._history(`🚀 The first satellite crosses the night sky, launched by ${this._kn(K)}`, 'good', pos);
      }
      this._firstUse(K, 'satellite', pos);
    } else if (e.payload === 'station') {
      K.orbitalStation = true;
      this._firstUse(K, 'orbitalStation', pos);
    } else if (e.payload === 'starship') {
      K.starships = (K.starships || 0) + 1;
      // the late-game milestone: feed and chronicle, every launch
      const first = !this._techFirst.has('starship');
      this._techFirst.add('starship');
      this._note(`🌌 ${this._kn(K)} launches ${K.starships === 1 ? 'its first' : 'another'} colony starship to the stars${first ? ', the first in the world' : ''}`, 'good', pos, 'starship' + K.id + '-' + K.starships, 1);
      this._history(`🌌 A colony starship of ${this._kn(K)} leaves for the stars${first ? ': the age of the stars begins' : ''}`, 'good', pos);
      if (K.firsts) K.firsts.add('starship');
    }
  },
};
