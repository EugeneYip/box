import * as THREE from 'three';
import { SEA_LEVEL } from '../../world/constants.js';
import { BUILDING, VEHICLE } from '../../core/scale.js';
import { hwPoint, hwJoin, EMB_MAX, TUN_COVER, HW_COVER, GRADE, RH, roadHwFrame, roadHwY } from '../../sim/civ/modern.js';
import { GeoBuilder } from './geom.js';
import { pylonModel, PYLON_ARMS, substationModel, SUB_ARM_Y } from './modernModels.js';

// The modern infrastructure (docs/MODERN-ERAS.md), drawn from civ data:
//   railSegs()   each stretch of a realm's network once: steel rails on
//                sleepers and grey ballast following the terrain, steel
//                bridges with piers over rivers and the sea, maglev lines on a
//                white guideway raised on pillars (a flyover where two
//                cross), a switch where a branch leaves its trunk, a buffer
//                stop where a line ends at a station's platform
//                highways: an asphalt road with gravel shoulders a tile to
//                the right of the track, where the sim laid its road
//   roadHighways() (round 45) the highways between towns: a divided road
//                on the ground, two carriageways of two lanes either side
//                of a median barrier, each end tapering to its street
//   powerLines() lattice pylons with sagging wires
// One merged mesh for everything solid, one set of lines for the wires, and
// at far zoom one set of thin lines instead of both. Rebuilt when
// civ.infraVersion changes, each stretch and power line from its own kept
// part unless it changed; a ground edit re-levels and redraws only the
// stretches it touches. On a world whose edges join, no segment is drawn
// across the seam.

const BS = BUILDING.scale;
// the track itself (gauge, rails, sleepers, the ballast's width, the buffer
// stop) is sized to the trains that run on it, which take VEHICLE.land
// (round 24: half the round-14 size, so the gauge narrowed with them)
const TS = VEHICLE.land;
// sizes at the design scale (one tile = one unit, a person 0.6 tall), times BS or TS
const GAUGE = 0.26 * TS; // rail to rail
const RAIL_W = 0.045 * TS,
  RAIL_H = 0.034 * TS;
const SLEEPER_L = 0.24 * TS, // half length
  SLEEPER_W = 0.07 * TS,
  SLEEPER_H = 0.025 * TS;
const BAL_T = 0.27 * TS, // ballast bed: half width at the top, at the toe, height
  BAL_B = 0.4 * TS,
  BAL_H = 0.07 * BS;
const DECK_W = 0.5 * BS,
  GIRDER_H = 0.22 * BS,
  PIER_W = 0.22 * BS;
const MAG_Y = 0.95 * BS; // the guideway's deck above the ground
const GUIDE_W = 0.36 * TS, // (the maglev's beam, as wide as its trains)
  GUIDE_H = 0.15 * BS,
  PILLAR_W = 0.15 * BS,
  PILLAR_GAP = 2.2; // tiles between pillars
const HW_W = 0.62; // the highway's carriageway (a road, sized by the tiles)
const FAR = 150; // beyond this camera distance: thin lines only
const WIRE_D = 75; // wires drawn up to here (past it: pylons only, no dark scratches)
// a rail bed up to this far over the ground rides on an embankment, higher
// on a bridge on slim piers (round 33: about one and a half storeys; it was
// 0.12, so the line rode red girders over every dip)
const VIADUCT = EMB_MAX;
const PIER_GAP = 1.6; // tiles between a bridge's piers
// (round 39) a rail bank's run across per unit of fall (its slope)
const BANK_RUN = 0.8;
// (round 41) a bridge runs on over a bank standing more than ABUT_H over
// the ground and ends on a stone abutment; a stretch of bank shorter than
// BANK_MIN (tiles) between two bridges is bridged
const ABUT_H = 0.1,
  BANK_MIN = 1.3;
// (round 35) ground edits are applied to the tracks they touch at most this
// often (ms)
const EDIT_GAP = 2500;
// (round 37) edits are noted as the cells they touch: this many tiles
// square, and this far round each edit (a stretch's highway and piers)
const EDIT_CELL = 2,
  EDIT_PAD = 2;
// (round 37) the solid geometry is drawn in square chunks this many tiles
// across (a change re-uploads its own chunk only), and at most this long
// (ms) is spent a drawn frame emitting the parts that changed
const CHUNK = 64;
const EMIT_MS = 10;
// (round 37) mouths facing the same way closer than this across and along
// (tiles) share one headwall (round 39: wider along and across, and turned
// up to about 40 degrees apart, at levels at most MOUTH_DY apart; round
// 38's pair a tile apart, one a little ahead of the other, kept two
// headwalls whose wing walls zigzagged; round 41: wider again, up to about
// three tiles across, as two lines going under one hillside side by side,
// a rail line and a guideway say, stood two separate headwalls apart)
const MOUTH_LAT = 3.3,
  MOUTH_ALONG = 1.5,
  MOUTH_DOT = 0.75,
  MOUTH_DY = 1.2;
// (round 39) a highway run's end: its centre dips this far under the
// ground there and ramps up at the road's approach grade; over its last
// HW_END_T tiles the deck turns to lie on the ground across, its edges
// HW_SKIN over it
const HW_DIP = 0.06,
  HW_RAMP_G = GRADE.road * 1.5,
  HW_END_T = 1.0,
  HW_SKIN = 0.012;

const COL = {
  ballast: 0x6c6a66,
  // (round 39: a shade lighter, an earthen bank, not a dark skirt)
  ballast2: 0x6f685e,
  sleeper: 0x3a2b21,
  rail: 0xe4e8ee,
  deck: 0x5a5e64,
  girder: 0x7a3a2c,
  pier: 0x9a948a,
  viaduct: 0xb0aca4,
  viaduct2: 0x948f86,
  guide: 0xd6dade,
  guide2: 0xaab2b8,
  glow: 0x9ff0ff,
  asphalt: 0x3e4044,
  shoulder: 0x6c6a66,
  mark: 0xe8e6dc,
  edge: 0xd8b840,
  platform: 0xb4aea4,
  buffer: 0xb83a2a,
  // (round 35: a weathered stone, not round 33's cream; round 37: a shade
  // lighter, and a pale stone coping, so the headwalls and wing walls read
  // against a brown hillside)
  portal: 0x958f84,
  coping: 0xb4ada1,
  ring: 0xa8a296,
  mouth: 0x121110,
  pylon: 0x7a8288,
};

// A lean emitter: flat-shaded quads with colour and a glow mask. Round 43:
// written straight into growing typed arrays (round 42 pushed every float
// onto plain arrays and copied them out, most of a stretch's cost)
class Emit {
  constructor() {
    this.n = 0; // vertices
    this._cap = 0;
    this._P = this._N = this._C = this._G = null;
    this._grow(1536);
    this._c = new THREE.Color();
    this._hex = -1;
  }
  _grow(cap) {
    const P = new Float32Array(cap * 3),
      N = new Float32Array(cap * 3),
      C = new Float32Array(cap * 3),
      G = new Float32Array(cap);
    if (this.n) {
      P.set(this._P.subarray(0, this.n * 3));
      N.set(this._N.subarray(0, this.n * 3));
      C.set(this._C.subarray(0, this.n * 3));
      G.set(this._G.subarray(0, this.n));
    }
    this._P = P;
    this._N = N;
    this._C = C;
    this._G = G;
    this._cap = cap;
  }
  _v(p, nx, ny, nz, r, g, b, glow) {
    const k = this.n * 3;
    this._P[k] = p[0];
    this._P[k + 1] = p[1];
    this._P[k + 2] = p[2];
    this._N[k] = nx;
    this._N[k + 1] = ny;
    this._N[k + 2] = nz;
    this._C[k] = r;
    this._C[k + 1] = g;
    this._C[k + 2] = b;
    this._G[this.n++] = glow;
  }
  get P() {
    return this._P.subarray(0, this.n * 3);
  }
  quad(a, b, c, d, hex, glow = 0) {
    const ux = b[0] - a[0],
      uy = b[1] - a[1],
      uz = b[2] - a[2];
    const vx = d[0] - a[0],
      vy = d[1] - a[1],
      vz = d[2] - a[2];
    let nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    // (round 43: never turned against the winding: the material is double
    // sided, so three.js turns each face's normal to the viewer by its
    // winding, and round 42's normals flipped up when they faced down were
    // turned away from a viewer above, those faces drawn black: the dark
    // wedge under a line's end, the dark flaps of banks)
    if (hex !== this._hex) {
      this._hex = hex;
      this._c.setHex(hex);
    }
    const { r, g, b: bb } = this._c;
    if (this.n + 6 > this._cap) this._grow(this._cap * 2);
    this._v(a, nx, ny, nz, r, g, bb, glow);
    this._v(b, nx, ny, nz, r, g, bb, glow);
    this._v(c, nx, ny, nz, r, g, bb, glow);
    this._v(a, nx, ny, nz, r, g, bb, glow);
    this._v(c, nx, ny, nz, r, g, bb, glow);
    this._v(d, nx, ny, nz, r, g, bb, glow);
  }
  // a box between two ground points (a beam of width w, height h, top at y)
  bar(ax, az, bx, bz, ya, yb, w, h, hex, glow = 0, sides = true) {
    const dx = bx - ax,
      dz = bz - az;
    const L = Math.hypot(dx, dz) || 1;
    const sx = (-dz / L) * (w / 2),
      sz = (dx / L) * (w / 2);
    const a1 = [ax + sx, ya, az + sz],
      a2 = [ax - sx, ya, az - sz],
      b1 = [bx + sx, yb, bz + sz],
      b2 = [bx - sx, yb, bz - sz];
    this.quad(a1, b1, b2, a2, hex, glow);
    if (sides && h > 0) {
      this.quad([a1[0], ya - h, a1[2]], [b1[0], yb - h, b1[2]], b1, a1, hex);
      this.quad([a2[0], ya - h, a2[2]], [b2[0], yb - h, b2[2]], b2, a2, hex);
    }
  }
  // a vertical post (square) from y0 to y1
  post(x, z, y0, y1, w, hex) {
    const h = w / 2;
    const c = [
      [x - h, z - h],
      [x + h, z - h],
      [x + h, z + h],
      [x - h, z + h],
    ];
    for (let i = 0; i < 4; i++) {
      const [ax, az] = c[i],
        [bx, bz] = c[(i + 1) % 4];
      this.quad([ax, y0, az], [bx, y0, bz], [bx, y1, bz], [ax, y1, az], hex);
    }
    this.quad([x - h, y1, z - h], [x + h, y1, z - h], [x + h, y1, z + h], [x - h, y1, z + h], hex);
  }
  // append a baked geometry under a matrix
  geo(g, m) {
    const p = g.attributes.position.array,
      n = g.attributes.normal.array,
      c = g.attributes.color.array;
    const v = new THREE.Vector3(),
      nn = new THREE.Vector3();
    const nm = new THREE.Matrix3().getNormalMatrix(m);
    const q = [0, 0, 0];
    while (this.n + p.length / 3 > this._cap) this._grow(this._cap * 2);
    for (let i = 0; i < p.length; i += 3) {
      v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(m);
      nn.set(n[i], n[i + 1], n[i + 2]).applyMatrix3(nm).normalize();
      (q[0] = v.x), (q[1] = v.y), (q[2] = v.z);
      this._v(q, nn.x, nn.y, nn.z, c[i], c[i + 1], c[i + 2], 0);
    }
  }
  // (round 35) the emitted arrays, kept per stretch of track so a rebuild
  // re-emits only what changed
  pack() {
    const n = this.n;
    return { P: this._P.slice(0, n * 3), N: this._N.slice(0, n * 3), C: this._C.slice(0, n * 3), G: this._G.slice(0, n) };
  }
}

// (round 37) A stretch's content key: its kind, points, levels, tunnels,
// highway, flyover lifts, core runs, crossings and ends, so the same stretch
// laid again by a network rebuild (a new object each time) finds the part
// emitted for it. Two 32-bit FNV-1a style hashes over the values in
// millimetres.
function hashInto(H, a, q) {
  let h1 = H[0],
    h2 = H[1];
  const n = a ? a.length : -1;
  h1 = Math.imul(h1 ^ n, 16777619);
  h2 = Math.imul(h2 ^ n, 0x85ebca6b);
  for (let i = 0; i < n; i++) {
    const v = a[i];
    const k = v === v ? Math.round(v * q) | 0 : -7777777; // (NaN off a highway's runs)
    h1 = Math.imul(h1 ^ (k & 0xffff), 16777619);
    h1 = Math.imul(h1 ^ (k >>> 16), 16777619);
    h2 = Math.imul(h2 ^ k, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  H[0] = h1;
  H[1] = h2;
}
const _H = [0, 0];
function segKey(s) {
  _H[0] = 0x811c9dc5 | 0;
  _H[1] = 374761393;
  hashInto(_H, s.pts, 1000);
  hashInto(_H, s.ys, 1000);
  hashInto(_H, s.tun, 1);
  hashInto(_H, s.lift, 1000);
  hashInto(_H, s.hw, 1);
  hashInto(_H, s.hy, 1000);
  hashInto(_H, s.htun, 1);
  hashInto(_H, s.core, 1);
  hashInto(_H, s.xing ? s.xing.flat() : null, 1000);
  const f = (s.kind === 'maglev' ? 1 : 0) | (s.junction ? 2 : 0) | (s.start ? 4 : 0) | (s.start?.station ? 8 : 0) | (s.start?.through ? 16 : 0) | (s.end ? 32 : 0) | (s.end?.station ? 64 : 0) | (s.end?.through ? 128 : 0);
  return f + ':' + (_H[0] >>> 0).toString(36) + ':' + (_H[1] >>> 0).toString(36);
}
// a power line's: its ends, pylons and substation
// (round 45) a highway between towns' content key: its id, points and levels
function rhKey(h) {
  let k = h.id * 977 + h.pts.length;
  for (let i = 0; i < h.pts.length; i += 5) k = (Math.imul(k, 31) + ((h.pts[i] * 64) | 0)) | 0;
  for (let i = 0; i < h.ys.length; i += 2) k = (Math.imul(k, 31) + ((h.ys[i] * 512) | 0)) | 0;
  return h.id + ':' + (k >>> 0).toString(36);
}
function powKey(l) {
  _H[0] = 0x811c9dc5 | 0;
  _H[1] = 374761393;
  hashInto(_H, l.pts, 1000);
  hashInto(_H, l.pylons, 1000);
  return l.id + ':' + (l.sub ? 1 : 0) + ':' + (_H[0] >>> 0).toString(36) + ':' + (_H[1] >>> 0).toString(36);
}

// concatenate the typed arrays of many parts into one
function joinArrays(parts, key) {
  let n = 0;
  for (const p of parts) n += p[key].length;
  const out = new Float32Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p[key], o);
    o += p[key].length;
  }
  return out;
}

function infraMaterial(uniforms) {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.86, metalness: 0.05, side: THREE.DoubleSide });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uNight = uniforms?.uNight || { value: 0 };
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight;\nvarying float vGlow;')
      // (round 22: the white guideways glowed bright at night: the guide
      // strip now only a faint line, and the pale concrete dims after dark)
      .replace('#include <color_fragment>', '#include <color_fragment>\n{ float lum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114)); diffuseColor.rgb *= 1.0 - uNight * 0.45 * smoothstep(0.25, 0.7, lum); }')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vGlow * vec3(0.4, 0.95, 1.0) * (0.05 + uNight * 0.14);');
  };
  m.customProgramCacheKey = () => 'wsInfra';
  return m;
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

export class InfraRenderer {
  constructor(game, uniforms = null) {
    this.game = game;
    this.group = new THREE.Group();
    this.group.name = 'civ-infrastructure';
    game.scene.add(this.group);
    this.mat = infraMaterial(uniforms);
    this.wireMat = new THREE.LineBasicMaterial({ color: 0x4a4e54, transparent: true, opacity: 0.55 });
    // (round 27: the scene's haze washed these toward its pale colour at the
    // overview, so the rail read as grey-white scribbles; thin dark lines at
    // about 60% instead, unfogged)
    this.farMat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.6, fog: false, depthWrite: false });
    this.wires = null;
    this.far = null;
    this.mouthMesh = null;
    this._ver = -1;
    this._pylon = null;
    this.portals = [];
    // (round 35) each stretch's and each power line's geometry, kept until
    // it changes (round 37: by its content, segKey / powKey); the ground
    // edits not yet applied ([x0, z0, x1, z1] tiles)
    this._segGeo = new Map();
    this._powGeo = new Map();
    this._rhGeo = new Map(); // (round 45: the highways between towns)
    this._pid = 0;
    this._pend = false;
    // (round 37) the solid geometry in square chunks: key -> {mesh, parts, sig}
    this._chunks = new Map();
    this._editCells = new Set();
    this._editT = -1e9;
    game.events.on('world:height', (r) => this._edit(r));
  }

  reset() {
    this._ver = -1;
    this._msig = null;
    this._segGeo.clear();
    this._powGeo.clear();
    this._rhGeo.clear();
    for (const ck of [...this._chunks.keys()]) this._setChunk(ck, null);
    this._swapLines();
    this._pend = false;
    this._editCells.clear();
  }

  // A building levelled its plot, or the gods reshaped the ground: noted
  // here, applied (to the tracks it touches only) at most every EDIT_GAP
  // (round 34: every such edit anywhere re-levelled and redrew the whole
  // network, about 45 ms a drawn frame at Year 600). Round 37: as the
  // square cells (EDIT_CELL tiles, padded EDIT_PAD round the edit) it
  // touches; round 35 merged more than 48 edits into one rectangle round
  // them all, which after a jump covered the map and redrew everything.
  _edit(r) {
    const C = this._editCells;
    const x0 = Math.floor((r.x0 - EDIT_PAD) / EDIT_CELL),
      x1 = Math.floor((r.x1 + 1 + EDIT_PAD) / EDIT_CELL),
      z0 = Math.floor((r.y0 - EDIT_PAD) / EDIT_CELL),
      z1 = Math.floor((r.y1 + 1 + EDIT_PAD) / EDIT_CELL);
    for (let cx = x0; cx <= x1; cx++) for (let cz = z0; cz <= z1; cz++) C.add(cx * 65536 + cz);
  }
  // a run of points [x, z, ...] with one in an edited cell
  _touchedPts(P, C) {
    for (let i = 0; P && i + 1 < P.length; i += 2) if (C.has(Math.floor(P[i] / EDIT_CELL) * 65536 + Math.floor(P[i + 1] / EDIT_CELL))) return true;
    return false;
  }

  _h(x, z) {
    return this.game.world.heightAt(x, z);
  }
  _wet(x, z) {
    return this._h(x, z) < SEA_LEVEL;
  }

  // One stretch of the network (civ.railSegs()): rails on sleepers and grey
  // ballast following the terrain (a steel bridge over water), or a maglev
  // guideway on pillars. A branch's first metre lies over its trunk: that
  // is the switch, drawn as rails only, with a lever box beside it.
  _track(E, seg, far) {
    const P = seg.pts;
    const n = P.length / 2;
    const elevated = seg.kind === 'maglev';
    const S = [];
    for (let i = 0; i < n; i++) {
      const [tx, tz] = tanAt(P, i);
      S.push([P[i * 2], P[i * 2 + 1], tx, tz]);
    }
    // levels from the sim (seg.ys: a gentle grade over dips, on piers where
    // the track leaves the ground); the ground is read here for the piers
    const ys = seg.ys && seg.ys.length === n ? seg.ys : null;
    // (round 33) where the line runs in a tunnel: nothing drawn but its portals
    const tun = seg.tun && seg.tun.length === n ? seg.tun : null;
    const Y = S.map(([x, z], i) => {
      const h = this._h(x, z);
      const y = ys ? ys[i] : h < SEA_LEVEL ? SEA_LEVEL + 0.3 * BS : h + 0.02;
      return { g: h, wet: h < SEA_LEVEL, y, deck: ys ? ys[i] : Math.max(h, SEA_LEVEL) + MAG_Y };
    });
    if (elevated) seg._deck = [Y[0].deck, Y[Y.length - 1].deck];
    // (round 39) a rail bed's banks, worked out at each point across the
    // line (its own normal, so the banks of two steps meet on a curve) and
    // down to the ground on each side: on a side slope the bank on the low
    // side runs on down the slope to its toe; a bed standing higher than an
    // embankment over the lowest ground across it rides on a bridge (round
    // 38: each step's banks fell only as far as the ground under the
    // track's centre, so on a bank above a valley they hung in the air as a
    // row of dark flaps, and as black wedges where a viaduct met the bank)
    const BK = elevated
      ? null
      : S.map(([x, z, tx, tz], i) => {
          // (beside the seam of a round world: the step on this side of it)
          if (Math.abs(P[Math.min(n - 1, i + 1) * 2] - P[Math.max(0, i - 1) * 2]) > 40) {
            const j = i + 1 < n && Math.abs(P[i * 2 + 2] - x) <= 40 ? i + 1 : i - 1;
            const dx = (P[j * 2] - x) * (j > i ? 1 : -1),
              dz = (P[j * 2 + 1] - z) * (j > i ? 1 : -1);
            const L = Math.hypot(dx, dz) || 1;
            (tx = dx / L), (tz = dz / L);
          }
          return this._banks(x, z, tx, tz, Y[i].y);
        });
    // (round 35) the mouths first: they mark the points behind them, whose
    // track is out of sight under the hill and not drawn
    const hide = tun ? new Uint8Array(n) : null;
    if (tun)
      this._portals(
        E,
        S,
        Y.map((o) => (elevated ? o.deck : o.y)),
        Y.map((o) => o.g),
        tun,
        // (round 43: a guideway's bore the rail's size, one arch its train
        // fits through; round 42's narrow opening under a slab let the
        // train poke out under the wall)
        BAL_B + 0.08,
        TUN_COVER,
        hide,
        elevated ? 'maglev' : 'rail',
      );
    // (round 41) which steps ride on a bridge: over the water, or where the
    // bed stands higher than an embankment at a toe; a bridge runs on over
    // a bank that stands more than ABUT_H over the ground beside it, and a
    // stretch of bank shorter than BANK_MIN between two bridges is bridged
    // too; where a bridge meets the bank or the ground a stone abutment
    // closes its end (round 40: the bank tapered from a bridge's deck down
    // to the ground as a long dark wedge, and short banks between two
    // spans stood out beside the girders as brown flaps)
    const BR = new Uint8Array(n);
    if (!elevated) {
      for (let i = 0; i + 1 < n; i++) {
        const ha = Y[i].y - Y[i].g,
          hb = Y[i + 1].y - Y[i + 1].g;
        BR[i] = Y[i].wet || Y[i + 1].wet || Math.max(ha, hb, BK[i].hi, BK[i + 1].hi) > VIADUCT ? 1 : 0;
      }
      const high = (i) => Math.max(Y[i].y - Math.max(Y[i].g, SEA_LEVEL), Y[i + 1].y - Math.max(Y[i + 1].g, SEA_LEVEL)) > ABUT_H;
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 1; i + 1 < n; i++) if (!BR[i] && BR[i - 1] && high(i) && !(hide && hide[i + 1])) BR[i] = 1;
        for (let i = n - 3; i >= 0; i--) if (!BR[i] && BR[i + 1] && high(i) && !(hide && hide[i])) BR[i] = 1;
      }
      for (let i = 0; i + 1 < n; ) {
        if (BR[i]) {
          i++;
          continue;
        }
        let j = i,
          len = 0;
        while (j + 1 < n && !BR[j]) len += Math.min(3, Math.hypot(P[j * 2 + 2] - P[j * 2], P[j * 2 + 3] - P[j * 2 + 1])), j++;
        if (i > 0 && j + 1 < n && BR[i - 1] && BR[j] && len < BANK_MIN) for (let m = i; m < j; m++) BR[m] = 1;
        i = j;
      }
    }
    let arc = 0,
      lastPier = -1e9,
      lastPillar = -1e9;
    const swLen = seg.junction ? 1.1 : 0;
    for (let i = 0; i + 1 < S.length; i++) {
      const [ax, az, tx, tz] = S[i],
        [bx, bz] = S[i + 1];
      const L = Math.hypot(bx - ax, bz - az);
      const a0 = arc;
      arc += L;
      if (Math.abs(bx - ax) > 40 || L < 1e-4) continue; // the seam of a round world
      if (hide && hide[i] && hide[i + 1]) continue;
      const ya = Y[i].y,
        yb = Y[i + 1].y;
      const px = -(bz - az) / L,
        pz = (bx - ax) / L;
      if (elevated) {
        // maglev: a white guideway on pillars with a glowing strip
        const la = seg.lift ? seg.lift[i] : 0,
          lb = seg.lift ? seg.lift[i + 1] : 0;
        const ga = Y[i].deck + la,
          gb = Y[i + 1].deck + lb;
        far.push(ax, ga, az, bx, gb, bz);
        E.bar(ax, az, bx, bz, ga, gb, GUIDE_W, GUIDE_H, COL.guide);
        E.bar(ax, az, bx, bz, ga + 0.003, gb + 0.003, GUIDE_W * 0.22, 0, COL.glow, 1, false);
        for (const s of [1, -1]) E.bar(ax + px * GUIDE_W * 0.42 * s, az + pz * GUIDE_W * 0.42 * s, bx + px * GUIDE_W * 0.42 * s, bz + pz * GUIDE_W * 0.42 * s, ga + 0.012, gb + 0.012, GUIDE_W * 0.12, 0.012, COL.guide2);
        if (a0 - lastPillar >= PILLAR_GAP && a0 > 0.3 && arc < seg.len - 0.3 && ga - GUIDE_H > Y[i].g + 0.02) {
          lastPillar = a0;
          const bed = Math.min(Y[i].g, SEA_LEVEL - 0.3);
          // (a tall pier over a valley a little stouter, still slim)
          E.post(ax, az, bed, ga - GUIDE_H, PILLAR_W * (ga - Y[i].g > 1.4 ? 1.25 : 1), COL.guide2);
          E.bar(ax + tz * GUIDE_W * 0.6, az - tx * GUIDE_W * 0.6, ax - tz * GUIDE_W * 0.6, az + tx * GUIDE_W * 0.6, ga - GUIDE_H, ga - GUIDE_H, PILLAR_W * 0.8, PILLAR_W * 0.5, COL.guide2);
        }
        continue;
      }
      far.push(ax, ya + 0.02, az, bx, yb + 0.02, bz);
      const ha = ya - Y[i].g,
        hb = yb - Y[i + 1].g;
      const bridge = !!BR[i];
      const sw = a0 < swLen;
      // (round 41) a stone abutment where a bridge ends on dry ground
      for (const [k, other] of [
        [i, i - 1],
        [i + 1, i + 1],
      ])
        if (bridge && other >= 0 && other + 1 < n && !BR[other] && !Y[k].wet && !(hide && hide[k])) this._abutment(E, S[k], Y[k].y, BK[k], k === i ? 1 : -1);
      // (across a town's core: a concrete viaduct over the streets, its
      // piers on T-heads, parapets either side)
      const town = seg.core && (seg.core[i] || seg.core[i + 1]);
      if (bridge && town) {
        E.bar(ax, az, bx, bz, ya, yb, DECK_W * 1.3, GIRDER_H * 0.8, COL.viaduct);
        E.bar(ax, az, bx, bz, ya + 0.002, yb + 0.002, DECK_W * 1.1, 0, COL.ballast, 0, false);
        for (const sd of [1, -1]) E.bar(ax + px * DECK_W * 0.62 * sd, az + pz * DECK_W * 0.62 * sd, bx + px * DECK_W * 0.62 * sd, bz + pz * DECK_W * 0.62 * sd, ya + 0.05, yb + 0.05, 0.03, 0.05, COL.viaduct2);
        if (a0 - lastPier >= PIER_GAP * 1.25 && ha > GIRDER_H + 0.04) {
          lastPier = a0;
          E.post(ax, az, Y[i].g - 0.2, ya - GIRDER_H * 0.8, PIER_W * 1.1, COL.viaduct2);
          E.bar(ax + px * DECK_W * 0.6, az + pz * DECK_W * 0.6, ax - px * DECK_W * 0.6, az - pz * DECK_W * 0.6, ya - GIRDER_H * 0.8, ya - GIRDER_H * 0.8, PIER_W * 1.1, PIER_W * 0.5, COL.viaduct2);
        }
      } else if (bridge) {
        // a steel deck on red girders, on stone piers down to the ground or
        // the river bed
        E.bar(ax, az, bx, bz, ya, yb, DECK_W * 1.2, GIRDER_H, COL.girder);
        E.bar(ax, az, bx, bz, ya + 0.002, yb + 0.002, DECK_W, 0, COL.deck, 0, false);
        if (a0 - lastPier >= (Y[i].wet ? 2 : PIER_GAP) && (Y[i].wet || ha > GIRDER_H + 0.04)) {
          lastPier = a0;
          const tall = ya - Y[i].g > 1.2;
          E.post(ax, az, Y[i].g - 0.2, ya - GIRDER_H, PIER_W * (tall ? 1.1 : 0.85), COL.pier);
          if (tall) E.bar(ax + px * DECK_W * 0.75, az + pz * DECK_W * 0.75, ax - px * DECK_W * 0.75, az - pz * DECK_W * 0.75, ya - GIRDER_H, ya - GIRDER_H, PIER_W * 1.2, PIER_W * 0.6, COL.pier);
        }
      } else if (!sw) {
        // ballast: a low trapezoid bed, its sides running down to the ground
        // on either side where it rides on an embankment (round 39: each
        // side to its own toe, see _banks)
        const A = BK[i],
          B = BK[i + 1];
        const T1a = [ax + A.nx * BAL_T, ya, az + A.nz * BAL_T],
          T2a = [ax - A.nx * BAL_T, ya, az - A.nz * BAL_T],
          T1b = [bx + B.nx * BAL_T, yb, bz + B.nz * BAL_T],
          T2b = [bx - B.nx * BAL_T, yb, bz - B.nz * BAL_T];
        E.quad(T1a, T1b, T2b, T2a, COL.ballast);
        E.quad([ax + A.nx * A.oL, A.yL, az + A.nz * A.oL], [bx + B.nx * B.oL, B.yL, bz + B.nz * B.oL], T1b, T1a, COL.ballast2);
        E.quad([ax - A.nx * A.oR, A.yR, az - A.nz * A.oR], [bx - B.nx * B.oR, B.yR, bz - B.nz * B.oR], T2b, T2a, COL.ballast2);
      }
      // sleepers, three per step (none over the switch: the trunk's serve)
      if (!sw)
        for (let k = 0; k < 3; k++) {
          const t = (k + 0.5) / 3;
          const x = ax + (bx - ax) * t,
            z = az + (bz - az) * t,
            y = ya + (yb - ya) * t;
          E.bar(x - px * SLEEPER_L, z - pz * SLEEPER_L, x + px * SLEEPER_L, z + pz * SLEEPER_L, y + SLEEPER_H, y + SLEEPER_H, SLEEPER_W, SLEEPER_H, COL.sleeper);
        }
      // the two rails
      const rx = px * (GAUGE / 2),
        rz = pz * (GAUGE / 2);
      for (const s of [1, -1]) E.bar(ax + rx * s, az + rz * s, bx + rx * s, bz + rz * s, ya + SLEEPER_H + RAIL_H, yb + SLEEPER_H + RAIL_H, RAIL_W, RAIL_H, COL.rail);
    }
    // a diamond where two tracks cross: a steel crossing plate
    for (const [x, z, a1, a2] of seg.xing || []) {
      const y = Math.max(this._h(x, z), SEA_LEVEL) + 0.02 + SLEEPER_H + 0.002;
      for (const a of [a1, a2]) {
        const cx = Math.cos(a) * BAL_T * 2,
          cz = Math.sin(a) * BAL_T * 2;
        E.bar(x - cx, z - cz, x + cx, z + cz, y, y, BAL_T * 2.2, SLEEPER_H, COL.deck);
      }
    }
    if (seg.junction && !elevated && n > 2) {
      // the switch lever box beside the points
      const [x, z, tx, tz] = S[0];
      const side = this._turnSide(P);
      const bx = x + tz * side * 0.32,
        bz = z - tx * side * 0.32;
      const y = Math.max(this._h(bx, bz), SEA_LEVEL);
      E.post(bx, bz, y, y + 0.05 * BS * 2, 0.07 * BS * 2, COL.buffer);
    }
  }
  // (round 35) A tunnel's mouths. The sim keeps a bore's approach short
  // (modern.js PORTAL_LEN): the line runs on the surface up to the foot of
  // a hillside steep enough that the ground stands a storey over it within
  // half a tile, and goes under it there. At each end of a run of points in
  // a tunnel (tun), out along the approach while the line is still below the
  // ground, the mouth stands where it goes under: a headwall facing out,
  // never over the water. The points behind it are marked in hide (their
  // track is not drawn). S: the points [x, z, tx, tz], y: the line's level,
  // g: the ground at each, half: the half width inside, cover: the cover a
  // bore needs, kind: 'rail', 'maglev' or 'hw'. Round 33 drew the approach
  // as a covered way, a concrete box over the line up to 1.2 tiles long,
  // which stood on level fields and out in the water as cream slabs.
  _portals(E, S, y, g, tun, half, cover, hide, kind) {
    const n = S.length;
    for (let i = 0; i < n; ) {
      if (!tun[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j < n && tun[j]) j++;
      for (let m = i; m < j; m++) hide[m] = 1;
      for (const [edge, step] of [
        [i, -1],
        [j - 1, 1],
      ]) {
        let m = edge;
        while (m + step >= 0 && m + step < n && !tun[m + step] && g[m + step] - y[m + step] > 0.01 && Math.abs(m + step - edge) < 6) {
          m += step;
          hide[m] = 1;
        }
        // (a bore that runs on to the end of the stretch opens on the next)
        if (m + step < 0 || m + step >= n) continue;
        // (never in the water; round 39: a bridge may run up to a headwall
        // on the shore, which round 38 left out, the deck stopping at the
        // rock: the sim keeps mouths back from the water, MOUTH_WET, so
        // this is rare)
        if (g[m] < SEA_LEVEL + 0.02) continue;
        // (round 43) opening onto a viaduct or a raised guideway: the step
        // outside stands higher than a bank over the ground (or over the
        // water); its headwall has no wing walls (modern.js keeps these
        // rare: such a bore is filled where the grade allows)
        const o = m + step;
        const open = g[o] < SEA_LEVEL + 0.02 || y[o] - g[o] > (kind === 'maglev' ? MAG_Y + VIADUCT : VIADUCT);
        this._mouth(E, S[m], y[m], step, half, cover, kind, open);
      }
      i = j;
    }
  }
  // A tunnel's mouth at point Sm [x, z, tx, tz], the line's level y there,
  // out: +1 when the open side faces along the line's direction: noted in
  // the stretch's part (round 37: the mouths of all the parts drawn are
  // emitted together, _mouths, so two lines going under side by side share
  // one headwall)
  _mouth(E, Sm, y, out, half, cover, kind, open = false) {
    const [x, z, tx0, tz0] = Sm;
    (this._partPortals || []).push({ x, z, y, tx: tx0 * out, tz: tz0 * out, kind, half, cover, open });
  }
  // Every tunnel mouth of the parts drawn, as one mesh. Mouths that face the
  // same way side by side (within MOUTH_LAT across and MOUTH_ALONG along:
  // two lines into one hillside, or two stretches sharing one track) share
  // one headwall with an opening for each (round 36: two headwalls a tile
  // apart, their wing walls crossing, the open track between them).
  _mouths(parts) {
    const D = [];
    for (const p of parts) if (p.portals) for (const q of p.portals) if (q.half) D.push(q);
    const n = D.length;
    const par = D.map((_, i) => i);
    const find = (i) => {
      while (par[i] !== i) i = par[i] = par[par[i]];
      return i;
    };
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++) {
        const A = D[i],
          B = D[j];
        const dx = B.x - A.x,
          dz = B.z - A.z;
        if (Math.abs(dx) > 3 || Math.abs(dz) > 3 || Math.abs(B.y - A.y) > MOUTH_DY) continue;
        if (A.tx * B.tx + A.tz * B.tz < MOUTH_DOT) continue;
        if (Math.abs(dx * A.tx + dz * A.tz) > MOUTH_ALONG || Math.abs(dx * -A.tz + dz * A.tx) > MOUTH_LAT) continue;
        // (round 43) only under one hillside: the ground just behind the
        // face between the two stands over the lower line (round 42 joined
        // two mouths across a gully, and a third line's viaduct ran through
        // the wall between them, its deck out on the grass behind)
        let low = false;
        const yl = Math.min(A.y, B.y) + 0.12;
        for (let t = 0.2; t < 0.9 && !low; t += 0.2) if (this._h(A.x + dx * t - A.tx * 0.12, A.z + dz * t - A.tz * 0.12) < yl) low = true;
        if (low) continue;
        par[find(j)] = find(i);
      }
    const G = new Map();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      if (!G.has(r)) G.set(r, []);
      G.get(r).push(D[i]);
    }
    const E = new Emit();
    this.headwalls = []; // (the probes read these)
    for (const M of G.values()) this._mouthGroup(E, M);
    return E.P.length ? E.pack() : null;
  }
  // One headwall for the mouths M (each {x, z, y, tx, tz, kind, half,
  // cover, open}). Round 35: a stone headwall across the line with a coping
  // along its top, a dark arched opening framed by a lighter ring of
  // voussoirs, and two wing walls splayed out from its ends, their tops
  // falling to the ground, holding back the hillside either side of the
  // approach (round 33 drew a cream box with a square dark panel).
  // Round 43: the wall's top follows the hillside across its width (at
  // least a band of stone over each arch, at most a little over the ground
  // behind it), so it never stands as a slab over the slope: round 42's top
  // ran level at the highest ground across it, up to nearly a storey over
  // the arch, a billboard against a cliff and a blade in a gully; its footing
  // reaches the ground at the face; and a wing wall stands only where the
  // ground beside the approach stands over the line (one over a drop, out of
  // a mouth onto a viaduct, hung in the air). Mouths `open` onto a viaduct
  // or a raised guideway have no wing walls.
  _mouthGroup(E, M) {
    let ox = 0,
      oz = 0;
    for (const m of M) (ox += m.tx), (oz += m.tz);
    const oL = Math.hypot(ox, oz) || 1;
    ox /= oL;
    oz /= oL; // out of the bores
    const px = -oz,
      pz = ox; // across the lines
    // the openings, across the face (u) from the first mouth; the face
    // stands at the outermost mouth, a little out from its point
    const c = M[0];
    let amax = -Infinity;
    const O = [];
    const seen = [];
    for (const m of M) {
      const u = (m.x - c.x) * px + (m.z - c.z) * pz;
      amax = Math.max(amax, (m.x - c.x) * ox + (m.z - c.z) * oz);
      // (two stretches on one track: one opening)
      if (seen.some((v) => Math.abs(v - u) < 0.2)) continue;
      seen.push(u);
      // the opening: straight sides up to the springing, then a half ellipse
      const hw = m.half * 0.86;
      O.push({ u, y: m.y, hw, hs: m.cover * 0.45, ar: Math.min(hw * 0.8, m.cover * 0.75), cover: m.cover });
    }
    O.sort((a, b) => a.u - b.u);
    const kind = M.some((m) => m.kind === 'hw') ? 'hw' : 'rail';
    const open = M.every((m) => m.open);
    const fx = c.x + ox * (amax + 0.02),
      fz = c.z + oz * (amax + 0.02);
    const TH = 0.12; // the headwall's thickness
    const R = 0.055; // (the ring of voussoirs)
    const uL = O[0].u - O[0].hw,
      uR = O[O.length - 1].u + O[O.length - 1].hw;
    let y0 = Infinity;
    for (const o of O) y0 = Math.min(y0, o.y);
    // the band of stone each arch needs over its ring (u from a to b, top t)
    const frame = O.map((o) => ({ a: o.u - o.hw - R - 0.05, b: o.u + o.hw + R + 0.05, t: o.y + o.hs + o.ar + R + 0.07 }));
    let fmax = -Infinity;
    for (const f of frame) fmax = Math.max(fmax, f.t);
    const WT = Math.min(0.3, Math.max(0.18, (fmax - y0 + 0.18) / 3));
    const uWl = Math.min(uL - 0.16 + WT * 0.5, uL - R - 0.02 - WT * 0.5),
      uWr = Math.max(uR + 0.16 - WT * 0.5, uR + R + 0.02 + WT * 0.5);
    const hA = uWl - WT * 0.5,
      hB = uWr + WT * 0.5;
    // the top across the face: the ground just behind it (a little over
    // it), at least each arch's band (falling off at 1:1 past its edges)
    // and a low course of stone over the line, at most a little over the
    // highest band; the footing: under the ground at the face
    const K = Math.max(4, Math.ceil((hB - hA) / 0.12));
    const U = [],
      T = [];
    let gmin = Infinity;
    const at = (u, d) => this._h(fx + px * u + ox * d, fz + pz * u + oz * d);
    for (let k = 0; k <= K; k++) {
      const u = hA + ((hB - hA) * k) / K;
      const g = Math.max(at(u, -0.16), at(u, -TH / 2));
      gmin = Math.min(gmin, at(u, TH / 2 + 0.03), at(u, -TH / 2));
      let need = y0 + 0.12;
      for (const f of frame) need = Math.max(need, f.t - Math.max(0, f.a - u, u - f.b));
      U.push(u);
      T.push(Math.max(need, Math.min(g + 0.05, fmax + 0.12)));
    }
    const base = Math.min(y0 - 0.18, gmin - 0.1);
    this.headwalls?.push({ x: fx, z: fz, tx: ox, tz: oz, n: O.length, top: +(Math.max(...T) - y0).toFixed(2), over: +Math.max(...T.map((t, k) => t - Math.max(at(U[k], -0.16), at(U[k], -TH / 2)))).toFixed(2), open });
    // the wall: front and back faces, its top and its two ends; the coping
    // along its top, a little wider
    const Pt = (u, y, d) => [fx + px * u + ox * d, y, fz + pz * u + oz * d];
    const F = TH / 2;
    for (let k = 0; k < K; k++) {
      const u0 = U[k],
        u1 = U[k + 1],
        t0 = T[k],
        t1 = T[k + 1];
      E.quad(Pt(u0, base, F), Pt(u1, base, F), Pt(u1, t1, F), Pt(u0, t0, F), COL.portal);
      E.quad(Pt(u1, base, -F), Pt(u0, base, -F), Pt(u0, t0, -F), Pt(u1, t1, -F), COL.portal);
      const c0 = t0 + 0.03,
        c1 = t1 + 0.03;
      const G = F + 0.02;
      E.quad(Pt(u0, c0, -G), Pt(u1, c1, -G), Pt(u1, c1, G), Pt(u0, c0, G), COL.coping);
      E.quad(Pt(u0, t0, G), Pt(u1, t1, G), Pt(u1, c1, G), Pt(u0, c0, G), COL.coping);
      E.quad(Pt(u1, t1, -G), Pt(u0, t0, -G), Pt(u0, c0, -G), Pt(u1, c1, -G), COL.coping);
    }
    for (const [u, t, s] of [
      [U[0], T[0], -1],
      [U[K], T[K], 1],
    ]) {
      E.quad(Pt(u, base, -F), Pt(u, base, F), Pt(u, t, F), Pt(u, t, -F), COL.portal);
      const ue = u + s * 0.025;
      E.quad(Pt(ue, t, -F - 0.02), Pt(ue, t, F + 0.02), Pt(ue, t + 0.03, F + 0.02), Pt(ue, t + 0.03, -F - 0.02), COL.coping);
    }
    const KA = 8;
    for (const o of O) {
      const { hw, hs, ar } = o;
      // a point on the face, u across and v up from the line's level, d out
      const F = (u, v, d) => [fx + px * (o.u + u) + ox * (TH / 2 + d), o.y + v, fz + pz * (o.u + u) + oz * (TH / 2 + d)];
      const curve = (r, k) => {
        const t = (Math.PI * k) / KA;
        return [(hw + r) * Math.cos(t), hs + (ar + r) * Math.sin(t)];
      };
      // the ring of voussoirs round the arch and down its sides
      for (let k = 0; k < KA; k++) {
        const [u0, v0] = curve(0, k),
          [u1, v1] = curve(0, k + 1),
          [U0, V0] = curve(R, k),
          [U1, V1] = curve(R, k + 1);
        E.quad(F(u0, v0, 0.004), F(U0, V0, 0.004), F(U1, V1, 0.004), F(u1, v1, 0.004), COL.ring);
      }
      for (const sd of [1, -1]) E.quad(F(sd * hw, -0.02, 0.004), F(sd * (hw + R), -0.02, 0.004), F(sd * (hw + R), hs, 0.004), F(sd * hw, hs, 0.004), COL.ring);
      // the dark opening: the sides, then a fan under the arch
      E.quad(F(-hw, -0.03, 0.008), F(hw, -0.03, 0.008), F(hw, hs, 0.008), F(-hw, hs, 0.008), COL.mouth);
      for (let k = 0; k < KA; k++) {
        const [u0, v0] = curve(0, k),
          [u1, v1] = curve(0, k + 1);
        E.quad(F(0, hs, 0.008), F(u0, v0, 0.008), F(u1, v1, 0.008), F(u1, v1, 0.008), COL.mouth);
      }
    }
    // the wing walls: splayed out from the headwall's ends, falling to the
    // ground at their far ends (buried below it). Round 37: solid stone, a
    // third of the headwall's height thick, with a flat stone top and an
    // end face (round 35's were 0.06 thick and read as fanned planks from
    // above). Round 43: each runs out only as far as the ground beside the
    // approach stands over the line (it holds that back), and none out of
    // a mouth onto a viaduct
    if (open) return;
    const WL = kind === 'hw' ? 0.75 : 0.55,
      SP = kind === 'hw' ? 0.38 : 0.28;
    for (const [sd, uw, te] of [
      [-1, uWl, T[0]],
      [1, uWr, T[K]],
    ]) {
      const ax = fx + px * uw,
        az = fz + pz * uw;
      const dx = px * sd * SP + ox * WL,
        dz = pz * sd * SP + oz * WL;
      const ya = te - 0.01;
      let f = 0;
      for (const t of [1, 0.75, 0.5, 0.3])
        if (this._h(ax + dx * t, az + dz * t) >= y0 + 0.03) {
          f = t;
          break;
        }
      if (!f) continue;
      const bx = ax + dx * f,
        bz = az + dz * f;
      const gb = this._h(bx, bz);
      // (round 39: never out over the water)
      if (gb < SEA_LEVEL + 0.02) continue;
      const yb = Math.min(ya - 0.04, Math.max(gb, y0) + 0.06);
      if (ya - yb < 0.02 && ya - Math.max(gb, y0) < 0.08) continue;
      let buried = 0;
      for (const t of [0.35, 0.65, 1]) if (this._h(ax + dx * f * t, az + dz * f * t) > ya + (yb - ya) * t - 0.03) buried++;
      if (buried >= 2) continue;
      const L = Math.hypot(bx - ax, bz - az) || 1,
        nx = (-(bz - az) / L) * WT * 0.5,
        nz = ((bx - ax) / L) * WT * 0.5;
      // its foot: in the ground at each end
      const fa = Math.min(this._h(ax, az), y0) - 0.2,
        fb = Math.min(gb, y0) - 0.12;
      const A1 = [ax + nx, ya, az + nz],
        A2 = [ax - nx, ya, az - nz],
        B1 = [bx + nx, yb, bz + nz],
        B2 = [bx - nx, yb, bz - nz];
      const a1 = [ax + nx, fa, az + nz],
        a2 = [ax - nx, fa, az - nz],
        b1 = [bx + nx, fb, bz + nz],
        b2 = [bx - nx, fb, bz - nz];
      E.quad(a1, b1, B1, A1, COL.portal);
      E.quad(a2, b2, B2, A2, COL.portal);
      E.quad(A1, B1, B2, A2, COL.portal);
      // (its end face, down into the ground)
      E.quad(b1, b2, B2, B1, COL.portal);
      // the coping: a flat stone top a little wider than the wall
      E.bar(ax, az, bx + (bx - ax) * (0.02 / L), bz + (bz - az) * (0.02 / L), ya + 0.025, yb + 0.025, WT + 0.03, 0.03, COL.coping);
    }
  }
  // (round 39) A rail bed's banks at a point (x, z) of a line heading (tx,
  // tz) with its bed's top at y: the normal across it (nx, nz: the left),
  // and for each side how far out its toe stands and how high (oL, yL, oR,
  // yR). A bank falls from the bed's edge at a steep earthwork's slope
  // (BANK_RUN across a unit down; round 38's 1.2 lay almost flat on a side
  // slope, a dark mat over the grass)
  // until it meets the ground on that side, out to at most an
  // embankment's reach; hi: the most the bed stands over the ground at a
  // toe (past an embankment's height the line rides on a bridge instead)
  _banks(x, z, tx, tz, y) {
    const nx = -tz,
      nz = tx;
    const OMAX = BAL_B + VIADUCT * BANK_RUN * 1.05;
    const out = { nx, nz, oL: BAL_B, yL: y - BAL_H, oR: BAL_B, yR: y - BAL_H, hi: -Infinity };
    for (const s of [1, -1]) {
      let o = BAL_B,
        g = 0;
      for (let k = 0; k < 4; k++) {
        g = this._h(x + nx * o * s, z + nz * o * s);
        const d = Math.max(BAL_H, y - g + 0.03);
        const o2 = Math.min(OMAX, BAL_B + (d - BAL_H) * BANK_RUN);
        if (Math.abs(o2 - o) < 0.01) break;
        o = o2;
      }
      g = this._h(x + nx * o * s, z + nz * o * s);
      const foot = y - Math.max(BAL_H, y - Math.max(g, SEA_LEVEL) + 0.03);
      if (s > 0) (out.oL = o), (out.yL = foot);
      else (out.oR = o), (out.yR = foot);
      out.hi = Math.max(out.hi, y - g);
    }
    return out;
  }
  // (round 41) A bridge's stone abutment at point Sm [x, z, tx, tz] of a
  // line whose bed's top is at y, banks K (_banks), the bridge on the side
  // `on` (+1: along the line's heading): a wall across the line from the
  // ground up to just under the bed, as wide as the girders at its top and
  // as the bank's toes at its foot, its back face at the point and its face
  // under the bridge's end, with a pale coping
  _abutment(E, Sm, y, K, on) {
    const [x, z, tx, tz] = Sm;
    const { nx, nz } = K;
    const TH = 0.14;
    const top = y - 0.004;
    const wt = DECK_W * 0.7;
    const gl = Math.max(this._h(x + nx * (K.oL + 0.04), z + nz * (K.oL + 0.04)), SEA_LEVEL),
      gr = Math.max(this._h(x - nx * (K.oR + 0.04), z - nz * (K.oR + 0.04)), SEA_LEVEL),
      gc = Math.max(this._h(x, z), SEA_LEVEL);
    if (top - Math.min(gl, gr, gc) < 0.03) return;
    const wl = Math.max(wt, K.oL + 0.04),
      wr = Math.max(wt, K.oR + 0.04);
    for (const d of [0, TH * on]) {
      const cx = x + tx * d,
        cz = z + tz * d;
      E.quad([cx + nx * wt, top, cz + nz * wt], [cx - nx * wt, top, cz - nz * wt], [cx - nx * wr, gr - 0.12, cz - nz * wr], [cx + nx * wl, gl - 0.12, cz + nz * wl], COL.portal);
    }
    // its top and its two slanting ends
    const o = TH * on;
    E.quad([x + nx * wt, top, z + nz * wt], [x - nx * wt, top, z - nz * wt], [x - nx * wt + tx * o, top, z - nz * wt + tz * o], [x + nx * wt + tx * o, top, z + nz * wt + tz * o], COL.coping);
    E.quad([x + nx * wt, top, z + nz * wt], [x + nx * wt + tx * o, top, z + nz * wt + tz * o], [x + nx * wl + tx * o, gl - 0.12, z + nz * wl + tz * o], [x + nx * wl, gl - 0.12, z + nz * wl], COL.portal);
    E.quad([x - nx * wt, top, z - nz * wt], [x - nx * wt + tx * o, top, z - nz * wt + tz * o], [x - nx * wr + tx * o, gr - 0.12, z - nz * wr + tz * o], [x - nx * wr, gr - 0.12, z - nz * wr], COL.portal);
  }
  // which side a branch turns to (+1 right, -1 left of its first direction)
  _turnSide(P) {
    const n = P.length / 2;
    const [tx, tz] = tanAt(P, 0);
    const j = Math.min(n - 1, 8);
    const dx = P[j * 2] - P[0],
      dz = P[j * 2 + 1] - P[1];
    return dx * tz - dz * tx >= 0 ? 1 : -1;
  }

  // the end of a line: a buffer stop, and a short platform where the town
  // has no station yet (the station's own platform serves otherwise); a
  // guideway ends on a raised platform
  _terminus(E, seg, atStart) {
    const P = seg.pts;
    const n = P.length / 2;
    const i = atStart ? 0 : n - 1;
    let [tx, tz] = tanAt(P, i);
    if (atStart) (tx = -tx), (tz = -tz); // pointing out of the line's end
    const x = P[i * 2],
      z = P[i * 2 + 1];
    const px = -tz,
      pz = tx;
    const g = Math.max(this._h(x, z), SEA_LEVEL);
    const info = atStart ? seg.start : seg.end;
    if (info?.through) return; // (the line runs on through the platform)
    if (seg.kind === 'maglev') {
      const y = (seg._deck ? seg._deck[atStart ? 0 : 1] : g + MAG_Y) + (seg.lift ? seg.lift[i] : 0);
      const cx = x - tx * 0.8,
        cz = z - tz * 0.8;
      // (round 43) at a town's station (it has its own platforms), or where
      // the ground stands over the platform's level along it (an end at the
      // foot of a cliff), only the end beam and its piers: round 42 drew a
      // raised platform and canopy at every guideway's end, a fan of white
      // boards where several lines met at one station or cut into a cliff
      let room = !info?.station;
      for (const e of [-1.6, -0.8, 0]) if (this._h(x + tx * e, z + tz * e) > y - 0.05) room = false;
      for (const s of room ? [1, -1] : []) {
        const ox = px * s * (GUIDE_W * 0.5 + 0.16),
          oz = pz * s * (GUIDE_W * 0.5 + 0.16);
        E.bar(cx - tx * 0.8 + ox, cz - tz * 0.8 + oz, cx + tx * 0.8 + ox, cz + tz * 0.8 + oz, y + 0.02, y + 0.02, 0.26, 0.05, COL.guide);
        E.bar(cx - tx * 0.8 + ox * 1.5, cz - tz * 0.8 + oz * 1.5, cx + tx * 0.8 + ox * 1.5, cz + tz * 0.8 + oz * 1.5, y + 0.3, y + 0.3, 0.2, 0.02, COL.guide2);
        for (const e of [-0.7, 0.7]) E.post(cx + tx * e + ox * 1.6, cz + tz * e + oz * 1.6, y + 0.02, y + 0.3, 0.025, COL.guide2);
      }
      if (room) for (const e of [-0.6, 0.6]) E.post(cx + tx * e, cz + tz * e, Math.min(g, SEA_LEVEL - 0.3), y - GUIDE_H, PILLAR_W * 1.3, COL.guide2);
      // (the end beam across the guideway's end)
      E.bar(x - px * GUIDE_W * 0.7, z - pz * GUIDE_W * 0.7, x + px * GUIDE_W * 0.7, z + pz * GUIDE_W * 0.7, y + 0.04, y + 0.04, 0.04, 0.04 + GUIDE_H, COL.guide2);
      return;
    }
    const y = seg.ys ? seg.ys[i] : g + 0.02;
    // (round 37) a line ending on a low bank: the bank's end closed down to
    // the ground (it stood open, a hollow trough seen end on). Round 43: by
    // a stone end wall with a pale coping, as a bridge's abutment (round
    // 42's sloping end face, its normal turned from the viewer, read as a
    // black wedge under the buffer stop)
    const hb = y - Math.max(this._h(x, z), SEA_LEVEL);
    if (hb > 0.02 && !(seg.tun && seg.tun[i])) this._abutment(E, [x, z, tx, tz], y, this._banks(x, z, tx, tz, y), 1);
    // (round 39) the short platform stands on whichever side of the track
    // has the ground for it at the bed's level, off the streets and plots
    // (civ._railPlatSide); with neither, none (round 38: it jutted over a
    // curb into the street, or stood out of a sea cliff as a pale slab)
    const side = !info?.station ? (this.game.civ._railPlatSide?.(P, i, atStart ? 1 : -1, y) ?? 1) : 0;
    if (side) {
      // (the side is to the left of the line's own heading: out of its
      // start, that is to the right of the way out)
      const s = atStart ? -side : side;
      const po = (BAL_T + 0.1) * s; // (beside the ballast)
      const cx = x - tx * 0.6 + px * po,
        cz = z - tz * 0.6 + pz * po;
      E.bar(cx - tx * 0.5, cz - tz * 0.5, cx + tx * 0.5, cz + tz * 0.5, y + 0.07, y + 0.07, 0.2, 0.09, COL.platform);
      E.bar(cx - tx * 0.5 - px * 0.09 * s, cz - tz * 0.5 - pz * 0.09 * s, cx + tx * 0.5 - px * 0.09 * s, cz + tz * 0.5 - pz * 0.09 * s, y + 0.072, y + 0.072, 0.015, 0, COL.edge, 0, false);
    }
    // the buffer stop: a red beam on two posts across the end of the rails
    E.bar(x - px * GAUGE * 0.75, z - pz * GAUGE * 0.75, x + px * GAUGE * 0.75, z + pz * GAUGE * 0.75, y + 0.1 * TS, y + 0.1 * TS, 0.05 * TS, 0.07 * TS, COL.buffer);
    for (const s of [1, -1]) E.post(x + px * GAUGE * 0.5 * s + tx * 0.04 * VEHICLE.rel, z + pz * GAUGE * 0.5 * s + tz * 0.04 * VEHICLE.rel, y, y + 0.06 * TS, 0.05 * TS, COL.sleeper);
  }

  // a highway beside a track, a tile off its bed (where the sim laid its
  // road: hw marks the points, hwPoint the centre). Round 29: one continuous
  // ribbon per run (the decks were separate slabs with steps and seams at
  // every joint, and the ground poked through their edges as olive spikes):
  // each point's cross-section is shared by the two steps either side of it
  // and turned to the bisector of the bend (a mitred joint); the deck lies
  // level across at the highest ground under it, and concrete skirts run
  // from its edges down into the ground (or a fascia over water).
  _highway(E, seg, far) {
    const P = seg.pts,
      hw = seg.hw;
    const n = P.length / 2;
    const C = [];
    for (let i = 0; i < n; i++) C.push(hwPoint(P, i));
    // the cross-section direction at each point: the bisector of the steps
    // either side, and the mitre's stretch so the deck keeps its width
    const Nx = new Float32Array(n),
      Nz = new Float32Array(n),
      Mi = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 1),
        b = Math.min(n - 1, i + 1);
      let dx = C[b][0] - C[a][0],
        dz = C[b][1] - C[a][1];
      if (Math.abs(dx) > 6 || Math.abs(dz) > 6) (dx = C[Math.min(n - 1, i + 1)][0] - C[i][0]), (dz = C[Math.min(n - 1, i + 1)][1] - C[i][1]);
      const L = Math.hypot(dx, dz) || 1;
      Nx[i] = -dz / L;
      Nz[i] = dx / L;
      let m = 1;
      if (i > 0 && i < n - 1) {
        const sx = C[i + 1][0] - C[i][0],
          sz = C[i + 1][1] - C[i][1];
        const sL = Math.hypot(sx, sz) || 1;
        m = 1 / Math.max(0.6, (sx * dx + sz * dz) / (sL * L));
      }
      Mi[i] = m;
    }
    const SO = HW_W / 2 + 0.14; // the deck's half width, shoulders and all
    // the highest ground under the deck at each point: its centre, both
    // edges and halfway to the next point either side
    const gAt = (i, o) => this._h(C[i][0] + Nx[i] * o, C[i][1] + Nz[i] * o);
    const G = C.map(([x, z]) => this._h(x, z));
    const GL = new Float32Array(n),
      GR = new Float32Array(n),
      Gmax = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      GL[i] = gAt(i, SO);
      GR[i] = gAt(i, -SO);
      let m = Math.max(G[i], GL[i], GR[i]);
      for (const j of [i - 1, i + 1]) {
        if (j < 0 || j >= n || Math.abs(C[j][0] - C[i][0]) > 3) continue;
        const mx = (C[i][0] + C[j][0]) / 2,
          mz = (C[i][1] + C[j][1]) / 2;
        for (const o of [0, SO, -SO]) m = Math.max(m, this._h(mx + Nx[i] * o, mz + Nz[i] * o));
      }
      Gmax[i] = m;
    }
    // its level: from the sim (round 33: seg.hy, under the road's grade
    // cap, through a tunnel where it meets a ridge); else on the ground, on
    // a bridge over water (hw 2) with ramps at a gentle grade either side
    const HY = seg.hy && seg.hy.length === n ? seg.hy : null;
    const tun = seg.htun && seg.htun.length === n ? seg.htun : null;
    const Yh = G.map((g, i) => (HY && Number.isFinite(HY[i]) ? HY[i] : Math.max(hw[i] === 2 || g < SEA_LEVEL ? SEA_LEVEL + 0.3 * BS : g, Gmax[i] + 0.035)));
    const wetAt = (i) => hw[i] === 2 || G[i] < SEA_LEVEL;
    // (round 27) the ramps run only out from a bridge and along the drawn
    // road: a deck carried on at the grade from the top of a slope stood on
    // tall pillars over a canyon edge, and one ended in mid-air at a bank
    const up = (i) => Yh[i] - Gmax[i] > 0.05;
    if (!HY) {
      for (let i = 1; i < n; i++) if (hw[i] && hw[i - 1] && up(i - 1)) Yh[i] = Math.max(Yh[i], Yh[i - 1] - 0.08);
      for (let i = n - 2; i >= 0; i--) if (hw[i] && hw[i + 1] && up(i + 1)) Yh[i] = Math.max(Yh[i], Yh[i + 1] - 0.08);
    }
    // every run starts and ends on the ground. Round 41: the sim's levels
    // (seg.hy) already bring each end down to its street on a ramp and
    // never into the ground on the way (modern.js hwLevels), so the deck is
    // drawn as laid; without them a raised end is cut back to its last
    // point at grade (a run with none is not drawn)
    const draw = new Uint8Array(n);
    for (let i = 0; i < n; ) {
      if (!hw[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j < n && hw[j]) j++;
      let a = i,
        b = j - 1;
      if (!HY) {
        while (a <= b && Yh[a] - Gmax[a] > 0.1) a++;
        while (b >= a && Yh[b] - Gmax[b] > 0.1) b--;
      }
      for (let m = a; m <= b; m++) draw[m] = 1;
      i = j;
    }
    // (round 39) each drawn run's ends come down to the ground: over its
    // last HW_END_T tiles its cross-section turns from level to lying on
    // the ground across its width (each edge just over the ground there),
    // so it meets its street flush on a side slope too. Not where a
    // branch's road runs on into its trunk's (hwJoin), nor in a bore.
    // (round 41: the ramp itself is the sim's; round 40 ramped the deck
    // again here, just over the ground under its centre line only)
    const endW = new Float32Array(n);
    const joinA = seg.junction && hwJoin(seg) != null;
    for (let i = 0; i < n; ) {
      if (!draw[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j < n && draw[j]) j++;
      for (const [e, st] of [
        [i, 1],
        [j - 1, -1],
      ]) {
        if ((e === 0 && st > 0 && joinA) || (tun && tun[e])) continue;
        let d = 0;
        if (!HY) {
          const t0 = G[e] - HW_DIP;
          for (let k = e; k >= i && k < j; k += st) {
            if (k !== e) d += Math.min(3, Math.hypot(C[k][0] - C[k - st][0], C[k][1] - C[k - st][1]));
            const v = t0 + d * HW_RAMP_G;
            if (v >= Yh[k]) break;
            Yh[k] = v;
          }
          d = 0;
        }
        for (let k = e; k >= i && k < j; k += st) {
          if (k !== e) d += Math.min(3, Math.hypot(C[k][0] - C[k - st][0], C[k][1] - C[k - st][1]));
          if (d >= HW_END_T) break;
          const t = 1 - d / HW_END_T;
          endW[k] = Math.max(endW[k], t * t * (3 - 2 * t));
        }
      }
      i = j;
    }
    // (a branch's first stretch lies over its trunk's road at the junction:
    // a hair higher there, so the two decks never flicker into each other)
    if (seg.junction)
      for (let i = 0; i < Math.min(n, 10); i++) Yh[i] += 0.006 * (1 - i / 10);
    // the tunnels' mouths (marking the points behind them, not drawn)
    const hide = tun ? new Uint8Array(n) : null;
    if (tun) {
      // (the deck's own points, its centre line, for the portals)
      const S = C.map(([x, z], i) => [x, z, Nz[i], -Nx[i]]);
      // (only the drawn runs: a point off them never opens a mouth)
      const t2 = new Uint8Array(n);
      for (let i = 0; i < n; i++) t2[i] = tun[i] && hw[i] ? 1 : 0;
      this._portals(E, S, Array.from(Yh), Array.from(Gmax), t2, SO + 0.04, HW_COVER, hide, 'hw');
    }
    // the deck's level at point i across it: at the edges, the
    // carriageway's edges and the centre (HO, + left): level across at Yh,
    // turning to lie on the ground there near a run's end (round 41: at
    // each of the five, not along a straight line from edge to edge, which
    // bridged the dip of a street between two higher kerbs as a raised
    // slab), and never under the ground: where the ground at any of them
    // stands over the deck (out of a bore's mouth) that one is lifted clear
    // (round 40: the grass poked through one edge of an end's ramp in a
    // sawtooth down a slope)
    const HO = [SO, HW_W / 2, 0, -HW_W / 2, -SO];
    const YV = new Float32Array(n * 5);
    let lifted = 0;
    for (let i = 0; i < n; i++) {
      const w = endW[i];
      const free = draw[i] && !wetAt(i) && !(hide && hide[i]);
      for (let k = 0; k < 5; k++) {
        const o = HO[k];
        const gy = k === 0 ? GL[i] : k === 4 ? GR[i] : k === 2 ? G[i] : gAt(i, o);
        let y = w ? Yh[i] + (Math.max(gy, SEA_LEVEL) + HW_SKIN - Yh[i]) * w : Yh[i];
        if (free && gy + HW_SKIN > y) {
          lifted = Math.max(lifted, gy + HW_SKIN - y);
          y = gy + HW_SKIN;
        }
        YV[i * 5 + k] = y;
      }
    }
    if (lifted > 0.03) this._partHwLift = Math.max(this._partHwLift || 0, lifted);
    const YL = (i) => YV[i * 5],
      YR = (i) => YV[i * 5 + 4];
    const dy = (i, o) => {
      let k = 0;
      while (k < 3 && o < HO[k + 1]) k++;
      const t = (HO[k] - o) / (HO[k] - HO[k + 1]);
      return YV[i * 5 + k] + (YV[i * 5 + k + 1] - YV[i * 5 + k]) * Math.min(1, Math.max(0, t));
    };
    // (round 39) the drawn ends, for the probes: each end of a drawn run out
    // of a bore, its deck's edges and the ground under them
    const ends = this._partHwEnds;
    if (ends)
      for (let i = 0; i < n; i++) {
        if (!draw[i] || (hide && hide[i])) continue;
        const first = i === 0 || !draw[i - 1] || (hide && hide[i - 1]),
          last = i === n - 1 || !draw[i + 1] || (hide && hide[i + 1]);
        if (!first && !last) continue;
        const portal = (first && i > 0 && hide?.[i - 1]) || (last && i < n - 1 && hide?.[i + 1]);
        ends.push({ x: C[i][0], z: C[i][1], yl: YL(i), yr: YR(i), yc: dy(i, 0), gl: GL[i], gr: GR[i], gc: G[i], join: i === 0 && joinA, portal: !!portal });
      }
    // the cross-section at point i, o across (+ left), at height y
    const X = (i, o, y) => [C[i][0] + Nx[i] * o * Mi[i], y, C[i][1] + Nz[i] * o * Mi[i]];
    const wet = (i) => hw[i] === 2 || G[i] < SEA_LEVEL;
    // where the skirt ends below the deck's edge: in the ground, or a deep
    // fascia over the water
    const foot = (i, side) => {
      const ge = side > 0 ? GL[i] : GR[i];
      const top = side > 0 ? YL(i) : YR(i);
      if (wet(i) || ge < SEA_LEVEL) return top - 0.14;
      return Math.min(ge - 0.08, top - 0.06);
    };
    const HA = HW_W / 2; // the carriageway's half width
    const EL = HW_W * 0.44; // the edge lines
    const LW = 0.008;
    let lastPier = -9;
    // (round 33) a side wall stands at most EMB_MAX over the ground (round
    // 32: highways climbed hills on solid walls many storeys tall); higher,
    // the deck is a bridge: a fascia girder under its edge, slim piers
    const FASCIA = 0.12;
    const tall = (i, side) => Yh[i] - (side > 0 ? GL[i] : GR[i]) > EMB_MAX;
    for (let i = 0; i + 1 < n; i++) {
      if (!draw[i] || !draw[i + 1]) continue;
      if (hide && hide[i] && hide[i + 1]) continue;
      const [ax, az] = C[i],
        [bx, bz] = C[i + 1];
      const L = Math.hypot(bx - ax, bz - az);
      if (L < 1e-4 || L > 3) continue;
      const ya = Yh[i],
        yb = Yh[i + 1];
      far.push(ax, ya + 0.02, az, bx, yb + 0.02, bz);
      const j = i + 1;
      const raised = ya - Gmax[i] > 0.12 || yb - Gmax[j] > 0.12;
      const shoulder = raised ? COL.pier : COL.shoulder;
      // the deck: shoulder, carriageway, shoulder (one surface across)
      const D = (k, o, up = 0) => X(k, o, dy(k, o) + up);
      E.quad(D(i, SO), D(j, SO), D(j, HA), D(i, HA), shoulder);
      E.quad(D(i, HA), D(j, HA), D(j, 0), D(i, 0), COL.asphalt);
      E.quad(D(i, 0), D(j, 0), D(j, -HA), D(i, -HA), COL.asphalt);
      E.quad(D(i, -HA), D(j, -HA), D(j, -SO), D(i, -SO), shoulder);
      // concrete side walls from both edges down into the ground, or a
      // fascia where the deck stands higher than that over the ground
      for (const s of [1, -1]) {
        const bridge = !wet(i) && !wet(j) && (tall(i, s) || tall(j, s));
        const fa = bridge ? ya - FASCIA : foot(i, s),
          fb = bridge ? yb - FASCIA : foot(j, s);
        E.quad(X(i, s * SO, fa), X(j, s * SO, fb), D(j, s * SO), D(i, s * SO), COL.pier);
        // (its underside, so the deck does not read as a paper sheet)
        if (bridge && s > 0) E.quad(X(i, SO, ya - FASCIA), X(j, SO, yb - FASCIA), X(j, -SO, yb - FASCIA), X(i, -SO, ya - FASCIA), COL.viaduct2);
        // a parapet along a bridge or a raised ramp
        if (raised) E.quad(D(i, s * SO), D(j, s * SO), D(j, s * SO, 0.05), D(i, s * SO, 0.05), COL.viaduct);
      }
      // slim piers under a bridge's deck, a crosshead under each
      if (!wet(i) && (tall(i, 1) || tall(i, -1)) && i - lastPier >= 5) {
        lastPier = i;
        E.post(ax, az, Math.min(G[i], GL[i], GR[i]) - 0.2, ya - FASCIA, PIER_W * 0.8, COL.pier);
        const [hx1, , hz1] = X(i, SO * 0.8, 0),
          [hx2, , hz2] = X(i, -SO * 0.8, 0);
        E.bar(hx1, hz1, hx2, hz2, ya - FASCIA, ya - FASCIA, PIER_W * 0.8, 0.06, COL.pier);
      }
      // the yellow edge lines and the dashed centre line
      for (const s of [1, -1]) E.quad(D(i, s * EL + LW, 0.003), D(j, s * EL + LW, 0.003), D(j, s * EL - LW, 0.003), D(i, s * EL - LW, 0.003), COL.edge);
      if (i % 2 === 0) {
        const t = 0.55;
        const ca = dy(i, 0),
          cb = dy(j, 0);
        const cx = ax + (bx - ax) * t,
          cz = az + (bz - az) * t,
          cy = ca + (cb - ca) * t + 0.003;
        const qx = -(bz - az) / L,
          qz = (bx - ax) / L;
        E.quad([ax + Nx[i] * LW, ca + 0.003, az + Nz[i] * LW], [cx + qx * LW, cy, cz + qz * LW], [cx - qx * LW, cy, cz - qz * LW], [ax - Nx[i] * LW, ca + 0.003, az - Nz[i] * LW], COL.mark);
      }
      // piers under a bridge over water
      if (wet(i) && ya - G[i] > 0.3 && i - lastPier >= 5) {
        lastPier = i;
        E.post(ax, az, G[i] - 0.2, ya - 0.14, PIER_W, COL.pier);
      }
    }
  }
  // (round 45) One highway between towns: a divided road on the ground
  // (modern.js roadHwY: level across over the highest ground under it,
  // banked over dips, each end turning to lie on the ground at its street),
  // its shoulders, two carriageways of two lanes with white edge lines and
  // dashed lane lines, yellow lines along a concrete median barrier, and a
  // concrete face down to the ground where it rides on a bank. Each end
  // narrows to its street's width over RH.END tiles and keeps it for its
  // last RH.NECK, the barrier ending in a sloped nose before the narrowing,
  // so it flares out of the town's street.
  _roadHwPart(h) {
    const E = new Emit();
    const far = [],
      farC = [];
    const ends = [];
    this._roadHw(E, h, far, ends);
    const c = new THREE.Color(0x34373c);
    for (let i = 0; i < far.length / 3; i++) farC.push(c.r, c.g, c.b);
    return { ...E.pack(), far: Float32Array.from(far), farC: Float32Array.from(farC), wire: new Float32Array(0), portals: [], hwEnds: ends, hwLift: 0 };
  }
  _roadHw(E, h, far, ends) {
    const w = this.game.world;
    const P = h.pts,
      n = P.length / 2;
    if (n < 2 || !h.ys || h.ys.length !== n) return;
    const F = roadHwFrame(h);
    // the cross-section's offsets (+ right, before the taper)
    const O = [RH.HALF, RH.CW, RH.LANE, RH.MED, 0, -RH.MED, -RH.LANE, -RH.CW, -RH.HALF];
    const NO = O.length;
    const Y = new Float32Array(n * NO);
    for (let i = 0; i < n; i++) for (let k = 0; k < NO; k++) Y[i * NO + k] = roadHwY(w, h, i, O[k]);
    const X = (i, o, y) => {
      const f = F.wf[i] * F.M[i];
      return [P[i * 2] + F.Nx[i] * o * f, y, P[i * 2 + 1] + F.Nz[i] * o * f];
    };
    // the deck's level at any offset (between the sampled ones)
    const yAt = (i, o) => {
      let k = 0;
      while (k < NO - 2 && o < O[k + 1]) k++;
      const t = Math.min(1, Math.max(0, (O[k] - o) / (O[k] - O[k + 1])));
      return Y[i * NO + k] + (Y[i * NO + k + 1] - Y[i * NO + k]) * t;
    };
    const D = (i, o, up = 0) => X(i, o, yAt(i, o) + up);
    const gAt = (i, o) => {
      const [x, , z] = X(i, o, 0);
      return Math.max(this._h(x, z), SEA_LEVEL);
    };
    const C = { asphalt: 0x3b3d42, shoulder: 0x77756f, median: 0x8f8b83, barrier: 0xc9c5bc, barrier2: 0xa8a49b, face: 0x9a948a, white: 0xe8e6dc, yellow: 0xd8b840 };
    const LW = 0.009;
    const BW = 0.024,
      BH = 0.05;
    for (const e of [0, n - 1]) ends.push({ x: P[e * 2], z: P[e * 2 + 1], yl: Y[e * NO], yr: Y[e * NO + NO - 1], yc: Y[e * NO + 4], gl: gAt(e, RH.HALF), gr: gAt(e, -RH.HALF), gc: gAt(e, 0), road: true });
    for (let i = 0; i + 1 < n; i++) {
      const j = i + 1;
      const ax = P[i * 2],
        az = P[i * 2 + 1],
        bx = P[j * 2],
        bz = P[j * 2 + 1];
      const L = Math.hypot(bx - ax, bz - az);
      if (L < 1e-4 || L > 3) continue;
      far.push(ax, Y[i * NO + 4] + 0.02, az, bx, Y[j * NO + 4] + 0.02, bz);
      // the surface, band by band across
      for (let k = 0; k + 1 < NO; k++) {
        const oa = O[k],
          ob = O[k + 1];
        const col = Math.abs(oa) > RH.CW - 1e-3 || Math.abs(ob) > RH.CW - 1e-3 ? C.shoulder : Math.abs(oa) <= RH.MED + 1e-3 && Math.abs(ob) <= RH.MED + 1e-3 ? C.median : C.asphalt;
        E.quad(X(i, oa, Y[i * NO + k]), X(j, oa, Y[j * NO + k]), X(j, ob, Y[j * NO + k + 1]), X(i, ob, Y[i * NO + k + 1]), col);
      }
      // a concrete face from each edge down into the ground (seen where the
      // deck rides on a bank over a dip or across a slope)
      for (const s of [1, -1]) {
        const o = s * RH.HALF;
        const ya = yAt(i, o),
          yb = yAt(j, o);
        const fa = Math.min(gAt(i, o) - 0.06, ya - 0.03),
          fb = Math.min(gAt(j, o) - 0.06, yb - 0.03);
        E.quad(X(i, o, fa), X(j, o, fb), X(j, o, yb), X(i, o, ya), C.face);
      }
      const runA = F.dE[i] >= RH.NECK + RH.END,
        runB = F.dE[j] >= RH.NECK + RH.END;
      // the median barrier (out on the run only), a sloped nose at each end
      const barA = F.dE[i] >= RH.NECK + RH.END * 0.8,
        barB = F.dE[j] >= RH.NECK + RH.END * 0.8;
      if (barA && barB) {
        const ya = yAt(i, 0),
          yb = yAt(j, 0);
        const T = (k, o, up) => X(k, o, (k === i ? ya : yb) + up);
        E.quad(T(i, BW * 0.6, BH), T(j, BW * 0.6, BH), T(j, -BW * 0.6, BH), T(i, -BW * 0.6, BH), C.barrier);
        for (const s of [1, -1]) E.quad(T(i, s * BW, 0), T(j, s * BW, 0), T(j, s * BW * 0.6, BH), T(i, s * BW * 0.6, BH), C.barrier2);
      } else if (barA !== barB) {
        // (the nose: the barrier's top slopes down to the median over this step)
        const k0 = barA ? i : j,
          k1 = barA ? j : i;
        const y0 = yAt(k0, 0),
          y1 = yAt(k1, 0);
        const T = (k, o, up) => X(k, o, (k === k0 ? y0 : y1) + up);
        E.quad(T(k0, BW * 0.6, BH), T(k1, 0, 0.004), T(k1, 0, 0.004), T(k0, -BW * 0.6, BH), C.barrier);
        for (const s of [1, -1]) E.quad(T(k0, s * BW, 0), T(k1, 0, 0.004), T(k1, 0, 0.004), T(k0, s * BW * 0.6, BH), C.barrier2);
      }
      // the markings, a hair over the surface: white edge lines (out to the
      // street at each end, flaring with the taper), yellow lines along the
      // median and dashed lane lines out on the run
      const M = (o, w2, col) => E.quad(D(i, o + w2, 0.003), D(j, o + w2, 0.003), D(j, o - w2, 0.003), D(i, o - w2, 0.003), col);
      for (const s of [1, -1]) M(s * (RH.CW - 0.02), LW, C.white);
      if (runA && runB) {
        for (const s of [1, -1]) M(s * (RH.MED + 0.018), LW * 0.9, C.yellow);
        if (i % 3 === 0) for (const s of [1, -1]) M(s * RH.LANE, LW * 0.8, C.white);
      }
    }
  }
  _subGeo() {
    if (this._sub) return this._sub;
    const g = new GeoBuilder(7);
    substationModel(g, COL.pylon);
    this._sub = g.build();
    return this._sub;
  }
  _pylonGeo() {
    if (this._pylon) return this._pylon;
    const g = new GeoBuilder(91, { jitter: 0.04 });
    pylonModel(g, COL.pylon);
    this._pylon = g.build();
    return this._pylon;
  }

  // One stretch of the network: its track, termini and highway, emitted on
  // their own (kept until the stretch changes)
  _segPart(seg) {
    const E = new Emit();
    const portals = (this._partPortals = []);
    const hwEnds = (this._partHwEnds = []);
    this._partHwLift = 0;
    const far = [],
      farC = [];
    const farCol = (from, hex) => {
      const c = new THREE.Color(hex);
      for (let i = from; i < far.length / 3; i++) farC.push(c.r, c.g, c.b);
    };
    let len = 0;
    for (let i = 2; i < seg.pts.length; i += 2) len += Math.min(3, Math.hypot(seg.pts[i] - seg.pts[i - 2], seg.pts[i + 1] - seg.pts[i - 1]));
    seg.len = len;
    this._track(E, seg, far);
    farCol(0, seg.kind === 'maglev' ? 0x3a4148 : 0x2e2a26);
    if (seg.start) this._terminus(E, seg, true);
    if (seg.end) this._terminus(E, seg, false);
    if (seg.hw) {
      const n1 = far.length / 3;
      this._highway(E, seg, far);
      farCol(n1, 0x34373c);
    }
    this._partPortals = this._partHwEnds = null;
    return { ...E.pack(), far: Float32Array.from(far), farC: Float32Array.from(farC), wire: new Float32Array(0), portals, hwEnds, hwLift: this._partHwLift };
  }

  // Rebuild the drawn geometry. Round 37: each stretch's and power line's
  // part is kept by its content (a key over its points, levels and flags),
  // so a network laid again (every rebuild of a realm's network makes new
  // stretch objects) reuses every stretch that did not change; the parts
  // missing are emitted nearest the camera first, all of those in its view
  // and then at most EMIT_MS more a drawn frame (the rest on the frames
  // after); and the solid geometry is
  // held in square chunks of CHUNK tiles, each joined and uploaded again
  // only when its own parts change (round 36: a change anywhere re-emitted
  // and re-uploaded the whole network, 0.8-1.4 s in the first frame after
  // a jump at Year 800). A chunk still waiting for a part keeps what it
  // drew until the part is ready.
  _rebuild(force = false) {
    const civ = this.game.civ;
    const t0 = performance.now();
    const cam = this.game.cameraRig?.cur;
    const cx = cam?.x ?? 0,
      cz = cam?.z ?? 0;
    const W = this.game.world.w;
    const want = new Map(); // chunk -> [part]
    const wait = new Set(); // chunks with a part not yet emitted
    const missing = [];
    const used = new Set();
    const chunkOf = (x, z) => Math.floor(x / CHUNK) * 4096 + Math.floor(z / CHUNK);
    const add = (ck, p) => {
      let L = want.get(ck);
      if (!L) want.set(ck, (L = []));
      L.push(p);
    };
    // (the camera's own view is drawn at once whatever the budget: within
    // this far of the point it looks at, tiles; none at far zoom, where the
    // thin lines are drawn instead)
    const far = (cam?.dist ?? 60) > FAR || !!this.game.view?.far;
    const near = far ? -1 : (cam?.dist ?? 60) * 1.25 + 16;
    const take = (key, map, obj, x, z, make, pts) => {
      if (used.has(key)) return;
      used.add(key);
      const ck = chunkOf(x, z);
      const p = map.get(key);
      if (p && !obj._redraw) return add(ck, p);
      // (the nearest of every eighth point to the camera)
      let d = Infinity;
      for (let i = 0; i + 1 < pts.length; i += 16) {
        let dx = Math.abs(pts[i] - cx);
        if (dx > W / 2) dx = W - dx; // (a round world)
        d = Math.min(d, dx * dx + (pts[i + 1] - cz) ** 2);
      }
      missing.push({ key, map, obj, ck, make, d, now: near > 0 && d < near * near });
    };
    for (const seg of civ.railSegs?.() || []) {
      if (!seg.pts || seg.pts.length < 4) continue;
      const P = seg.pts,
        m = (P.length >> 2) << 1;
      take(seg._gk || (seg._gk = 's' + segKey(seg)), this._segGeo, seg, P[m], P[m + 1], () => this._segPart(seg), P);
    }
    // power lines: pylons and sagging wires
    // (round 29: a pair of wires crossed a town at 55 tiles: a span over a
    // town's built ground runs underground, so no wire is drawn there; the
    // towns are read once per rebuild)
    this._towns = null;
    for (const l of civ.powerLines?.() || []) take(l._gk || (l._gk = 'p' + powKey(l)), this._powGeo, l, l.pts[0], l.pts[1], () => this._powerPart(l), l.pts);
    // (round 45) the highways between towns
    for (const h of civ.roadHighways?.() || []) {
      const P = h.pts,
        m = (P.length >> 2) << 1;
      take(h._gk || (h._gk = 'h' + rhKey(h)), this._rhGeo, h, P[m], P[m + 1], () => this._roadHwPart(h), P);
    }
    missing.sort((a, b) => a.d - b.d);
    let emitted = 0;
    this._pend = false;
    for (const m of missing) {
      if (!force && !m.now && emitted > 0 && performance.now() - t0 > EMIT_MS) {
        this._pend = true;
        wait.add(m.ck);
        continue;
      }
      const p = m.make();
      p.id = ++this._pid;
      m.map.set(m.key, p);
      m.obj._redraw = false;
      emitted++;
      add(m.ck, p);
    }
    this._stat = { parts: used.size, emitted, waiting: missing.length - emitted, chunks: 0, ms: 0 };
    // (parts no longer wanted are dropped, unless a waiting chunk still draws them)
    const keep = new Set();
    for (const ck of wait) for (const p of this._chunks.get(ck)?.parts || []) keep.add(p);
    for (const map of [this._segGeo, this._powGeo, this._rhGeo]) for (const [k, p] of map) if (!used.has(k) && !keep.has(p)) map.delete(k);
    // the chunks whose parts changed are joined again
    let changed = 0;
    for (const [ck, L] of want) {
      if (wait.has(ck)) continue;
      const c = this._chunks.get(ck);
      const sig = L.map((p) => p.id).join(',');
      if (c && c.sig === sig) continue;
      this._setChunk(ck, L, sig);
      changed++;
    }
    for (const ck of [...this._chunks.keys()])
      if (!want.has(ck) && !wait.has(ck)) {
        this._setChunk(ck, null);
        changed++;
      }
    if (changed) this._swapLines();
    this._stat.chunks = changed;
    this._stat.ms = +(performance.now() - t0).toFixed(1);
  }
  // one chunk's solid geometry from its parts (null: the chunk is gone)
  _setChunk(ck, parts, sig = '') {
    let c = this._chunks.get(ck);
    if (!parts) {
      if (c?.mesh) {
        this.group.remove(c.mesh);
        c.mesh.geometry.dispose();
      }
      this._chunks.delete(ck);
      return;
    }
    if (!c) this._chunks.set(ck, (c = { mesh: null, parts: [], sig: '' }));
    c.parts = parts;
    c.sig = sig;
    const P = joinArrays(parts, 'P');
    if (!P.length) {
      if (c.mesh) c.mesh.visible = c.mesh.userData.has = false;
      return;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(P, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(joinArrays(parts, 'N'), 3));
    g.setAttribute('color', new THREE.BufferAttribute(joinArrays(parts, 'C'), 3));
    g.setAttribute('aGlow', new THREE.BufferAttribute(joinArrays(parts, 'G'), 1));
    g.computeBoundingSphere();
    if (!c.mesh) {
      c.mesh = new THREE.Mesh(g, this.mat);
      c.mesh.receiveShadow = true;
      c.mesh.castShadow = false;
      c.mesh.name = 'infra-chunk';
      this.group.add(c.mesh);
    } else {
      c.mesh.geometry.dispose();
      c.mesh.geometry = g;
    }
    c.mesh.userData.has = true;
    c.mesh.visible = !this._isFar;
  }

  // One power line: its pylons (the town end on its substation) and wires
  _powerPart(l) {
    const civ = this.game.civ;
    const W = this.game.world.w;
    const E = new Emit();
    const far = [],
      farC = [],
      wire = [];
    const farCol = (from, hex) => {
      const c = new THREE.Color(hex);
      for (let i = from; i < far.length / 3; i++) farC.push(c.r, c.g, c.b);
    };
    const pg = this._pylonGeo();
    const m = new THREE.Matrix4(),
      sm = new THREE.Matrix4().makeScale(BS, BS, BS);
    const arm = new THREE.Vector3();
    const towns = (this._towns ||= (civ.villages || []).filter((v) => v?.alive && Number.isFinite(v.cx)).map((v) => [v.cx, v.cz, Math.max(v.radius || 6, (v.buildRadius || 0) + 1)]));
    const overTown = (a, b) => {
      for (const [cx, cz, r] of towns) {
        if (Math.abs(cx - (a[0] + b[0]) / 2) > r + Math.abs(a[0] - b[0]) / 2 + 1 || Math.abs(cz - (a[2] + b[2]) / 2) > r + Math.abs(a[2] - b[2]) / 2 + 1) continue;
        for (const t of [0.2, 0.35, 0.5, 0.65, 0.8]) if (Math.hypot(a[0] + (b[0] - a[0]) * t - cx, a[2] + (b[2] - a[2]) * t - cz) < r * 0.9) return true;
      }
      return false;
    };
    {
      const P = [l.pts[0], l.pts[1], ...(l.pylons || []), l.pts[2], l.pts[3]];
      const tips = [];
      for (let i = 0; i + 1 < P.length; i += 2) {
        const x = P[i],
          z = P[i + 1];
        const j = Math.min(P.length - 2, i + 2),
          k = Math.max(0, i - 2);
        let dx = P[j] - P[k],
          dz = P[j + 1] - P[k + 1];
        if (Math.abs(dx) > W / 2) dx = 0;
        const yaw = Math.atan2(-dz, dx) + Math.PI / 2;
        const y = Math.max(this._h(x, z), SEA_LEVEL);
        m.makeRotationY(yaw).setPosition(x, y, z).multiply(sm);
        // the plant end hangs its wires on the plant; the town end on its
        // substation at the edge of town (the town's own when it has one);
        // every other point gets a pylon
        const last = i + 2 >= P.length;
        if (last) {
          if (!l.sub) E.geo(this._subGeo(), m);
          tips.push(PYLON_ARMS.map(([ax]) => arm.set(Math.sign(ax) * 0.3, SUB_ARM_Y, -0.22).applyMatrix4(m).toArray()));
          continue;
        }
        if (i > 0) E.geo(pg, m);
        tips.push(PYLON_ARMS.map(([ax, ay]) => arm.set(ax, i > 0 ? ay : 1.4, 0).applyMatrix4(m).toArray()));
      }
      for (let i = 0; i + 1 < tips.length; i++) {
        const A = tips[i],
          B = tips[i + 1];
        if (Math.abs(A[0][0] - B[0][0]) > W / 2) continue;
        if (overTown(A[0], B[0])) continue;
        const n0 = far.length / 3;
        far.push(A[0][0], A[0][1], A[0][2], B[0][0], B[0][1], B[0][2]);
        farCol(n0, 0x3c3c3a);
        for (let w = 0; w < A.length; w++) {
          const a = A[w],
            b = B[w];
          const span = Math.hypot(b[0] - a[0], b[2] - a[2]);
          const sag = Math.min(0.5, span * 0.05);
          let px = a[0],
            py = a[1],
            pz = a[2];
          for (let s = 1; s <= 6; s++) {
            const t = s / 6;
            const x = a[0] + (b[0] - a[0]) * t,
              z = a[2] + (b[2] - a[2]) * t,
              y = a[1] + (b[1] - a[1]) * t - sag * 4 * t * (1 - t);
            wire.push(px, py, pz, x, y, z);
            px = x;
            py = y;
            pz = z;
          }
        }
      }
    }
    return { ...E.pack(), far: Float32Array.from(far), farC: Float32Array.from(farC), wire: Float32Array.from(wire) };
  }

  // the wires and the far-zoom lines of every part drawn (thin lines, one
  // set each over the whole map), and the list of tunnel mouths drawn
  _swapLines() {
    const parts = [];
    for (const c of this._chunks.values()) for (const p of c.parts) parts.push(p);
    // (every tunnel mouth drawn: the inspector and the probes read these)
    this.portals = [];
    this.hwEnds = []; // (round 39: the highway runs' drawn ends)
    this.hwLift = []; // (round 41: the most a part lifted its deck clear of the ground, past 0.03)
    for (const p of parts) {
      if (p.portals) for (const q of p.portals) this.portals.push(q);
      if (p.hwEnds) for (const q of p.hwEnds) this.hwEnds.push(q);
      if (p.hwLift) this.hwLift.push(p.hwLift);
    }
    const set = (key, geo, make) => {
      let o = this[key];
      if (!geo) {
        if (o) o.visible = o.userData.has = false;
        return;
      }
      if (!o) {
        o = this[key] = make(geo);
        this.group.add(o);
      } else {
        o.geometry.dispose();
        o.geometry = geo;
      }
      o.userData.has = true;
    };
    const lines = (pts, cols) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pts, 3));
      if (cols) g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
      g.computeBoundingSphere();
      return g;
    };
    // (round 43) the tunnel mouths again only when the parts with mouths
    // changed (round 41 merged and uploaded them again on every chunk's
    // change), and the wires and the far-zoom lines (joined over every
    // part on the map) only when they are next shown (_lod): round 42
    // joined both on every change, at every zoom
    const msig = parts
      .filter((p) => p.portals?.length)
      .map((p) => p.id)
      .join(',');
    if (msig !== this._msig) {
      this._msig = msig;
      // (round 37) the tunnel mouths, merged where they stand side by side
      const mp = this._mouths(parts);
      let mg = null;
      if (mp) {
        mg = new THREE.BufferGeometry();
        mg.setAttribute('position', new THREE.BufferAttribute(mp.P, 3));
        mg.setAttribute('normal', new THREE.BufferAttribute(mp.N, 3));
        mg.setAttribute('color', new THREE.BufferAttribute(mp.C, 3));
        mg.setAttribute('aGlow', new THREE.BufferAttribute(mp.G, 1));
        mg.computeBoundingSphere();
      }
      set('mouthMesh', mg, (g) => {
        const o = new THREE.Mesh(g, this.mat);
        o.receiveShadow = true;
        o.name = 'infra-mouths';
        return o;
      });
    }
    this._lines = { parts, set, lines, wire: true, far: true };
    this._lod(true);
  }
  // (round 43) the wires or the far-zoom lines of the parts last drawn,
  // joined when first shown after a change
  _joinLines(which) {
    const L = this._lines;
    if (!L?.[which]) return;
    L[which] = false;
    if (which === 'wire') {
      const wire = joinArrays(L.parts, 'wire');
      L.set('wires', wire.length ? L.lines(wire) : null, (g) => new THREE.LineSegments(g, this.wireMat));
    } else {
      const far = joinArrays(L.parts, 'far');
      L.set('far', far.length ? L.lines(far, joinArrays(L.parts, 'farC')) : null, (g) => new THREE.LineSegments(g, this.farMat));
    }
  }

  _lod(force = false) {
    const D = this.game.cameraRig?.cur?.dist ?? 60;
    const isFar = D > FAR || !!this.game.view?.far;
    const wires = D < WIRE_D;
    if (isFar && this._lines?.far) this._joinLines('far');
    if (!isFar && wires && this._lines?.wire) this._joinLines('wire');
    if (!force && isFar === this._isFar && wires === this._wiresOn) return;
    this._isFar = isFar;
    this._wiresOn = wires;
    for (const c of this._chunks.values()) if (c.mesh) c.mesh.visible = !isFar && c.mesh.userData.has;
    if (this.mouthMesh) this.mouthMesh.visible = !isFar && this.mouthMesh.userData.has;
    if (this.wires) this.wires.visible = !isFar && wires && this.wires.userData.has;
    if (this.far) this.far.visible = isFar && this.far.userData.has;
  }

  update() {
    const civ = this.game.civ;
    if (!civ) return;
    const ver = civ.infraVersion || 0;
    const now = performance.now();
    const C = this._editCells;
    // the ground moved under some tracks: their levels are worked out again
    // and they alone are drawn again (batched: at most every EDIT_GAP, or
    // with the next change to the network)
    let dirty = false;
    if (C.size && (ver !== this._ver || now - this._editT > EDIT_GAP)) {
      this._editT = now;
      const segs = [];
      for (const s of civ.railSegs?.() || []) if (s.pts && s.pts.length >= 4 && this._touchedPts(s.pts, C)) segs.push(s);
      if (segs.length) {
        const set = civ.railRelevel?.(segs) || segs;
        for (const s of set) (s._redraw = true), (s._gk = null);
        dirty = true;
      }
      for (const l of civ.powerLines?.() || [])
        if (this._touchedPts(l.pts, C) || this._touchedPts(l.pylons, C)) {
          l._redraw = true;
          dirty = true;
        }
      // (round 45) a highway between towns follows the new ground
      for (const h of civ.roadHighways?.() || [])
        if (this._touchedPts(h.pts, C)) {
          civ.roadHwRelevel?.(h);
          h._redraw = true;
          h._gk = null;
          dirty = true;
        }
      C.clear();
    }
    // (round 37: or parts still waiting to be emitted)
    if (ver !== this._ver || dirty || this._pend) {
      this._ver = ver;
      this._rebuild();
    }
    this._lod();
  }
}
