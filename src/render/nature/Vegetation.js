import * as THREE from 'three';
import { FLORA, FLORA_INFO, TILE, SEA_LEVEL } from '../../world/constants.js';
import { hash2 } from '../../core/Random.js';
import { buildAllModels } from './models.js';
import { createSharedUniforms, createMaterials, createDecalMaterials, TREE_CUT_N } from './floraMaterial.js';
import { CAM_CUT } from '../../core/CameraRig.js';
import { GroundCover } from './GroundCover.js';
import { InstanceBatcher } from './InstanceBatcher.js';
import { stageName, isTreeId, isMineral } from '../../sim/flora/species.js';
import { PROP } from '../../core/scale.js';
import { hwPoint } from '../../sim/civ/modern.js';

// Vegetation renderer (Nature).
//
// * Chunked instancing: the world is split into CHUNK x CHUNK tile chunks;
//   each chunk caches one compact instance list per (species, variant).
//   'world:flora' / 'world:height' only rebuild the chunks they touch, within
//   a per-frame time budget. Chunks are frustum-culled on the CPU (with a
//   margin for off-screen shadow casters) and the visible lists are packed
//   into one InstancedMesh per (species, variant, LOD) by InstanceBatcher, so
//   draw calls stay ~constant regardless of how many chunks are on screen.
// * LOD: distant chunks swap to LOD1 geometry (same silhouette, ~1/5 of the
//   vertices); tiny props are hidden when far away.
// * Per-tile state texture (RGBA8, one texel per tile) read in the vertex
//   shader: R displayed growth, G fire, B scorch, A drought stress. Growth,
//   fire and stress changes never rebuild instance buffers; they are eased
//   per tile and written to the texture, so plants grow smoothly instead of
//   popping, and burning forests char without any CPU geometry work.
// * Ground cover (grass, ferns, pebbles) lives in GroundCover.js.
export const CHUNK = 16; // fine enough that LOD and frustum culling track the view closely
// Distances are from the camera to the nearest point of a chunk.
const LOD1_DIST = 34; // full detail inside, LOD1 beyond
const LOD2_DIST = 175; // ultra-cheap shared stand-ins beyond
const LOD_HYST = 6;
const SKIP_FAR = 72; // tiny props (mushrooms, stones, reeds, stumps) culled
export const SHADOW_LAYER = 7; // shadow-only proxy meshes
const FLOWER_CULL = 41; // petals have fully closed (shader fade 28..40)
const SHADOW_RADIUS = 72; // trees cast shadows only near the camera target
const LOD3_DIST = 290; // 4-triangle canopy dots beyond (whole-map views of big worlds)
const POLL_PER_FRAME = 4096;
// (round 41) the per-frame work after the camera moves is budgeted: in live
// play at Year 676 a close-zoom frame spent 55-77 ms here (the highway mask
// rebuilt for every change of any line, 10 000 tiles easing at once, every
// person on the map marked under the canopy, 4 ms of chunk rebuilds)
const REBUILD_BUDGET_MS = 2.5;
const ANIM_PER_FRAME = 2500;

// Kinds that do not grow: rendered at full size regardless of floraGrowth.
const STATIC = new Uint8Array(32);
for (const f of [FLORA.ROCK_SMALL, FLORA.BOULDER, FLORA.STUMP, FLORA.DEAD_TREE]) STATIC[f] = 1;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _n = new THREE.Vector3();
const _e = new THREE.Euler();
const _col = new THREE.Color();
const _box = new THREE.Box3();

const PINE_PICK = [0, 1, 0, 1, 3, 0, 1, 2]; // 1 in 8 pines is the snapped old pine

// Plants to the world's scale (PROP in src/core/scale.js). Models are drawn
// at their round-13 design size; SIZE_K tunes each species on top of
// PROP.tree / PROP.shrub, and CANOPY_MAX caps the tallest of a species (design
// units, so it follows PROP.tree too): old stands and big variants stop at
// about two houses tall instead of towering over 0.6x towns.
const SIZE_K = new Float32Array(32).fill(1);
const CANOPY_MAX = new Float32Array(32).fill(99);
{
  const T = PROP.tree,
    S = PROP.shrub;
  const tree = (f, k, cap) => ((SIZE_K[f] = T * k), (CANOPY_MAX[f] = cap * T));
  // (a 0.6x house stands about 0.9 tall: an oak tops out near two of them,
  // conifers and jungle giants a little higher, savanna and swamp trees lower)
  tree(FLORA.OAK, 1, 2.7);
  tree(FLORA.PINE, 0.97, 3.1);
  tree(FLORA.SNOW_PINE, 0.97, 3.1);
  tree(FLORA.BIRCH, 1, 2.8);
  tree(FLORA.PALM, 1.02, 2.9);
  tree(FLORA.JUNGLE_TREE, 0.96, 3.1);
  tree(FLORA.ACACIA, 1.02, 2.3);
  tree(FLORA.SWAMP_TREE, 0.98, 2.6);
  tree(FLORA.DEAD_TREE, 1, 2.6);
  for (const f of [FLORA.BUSH, FLORA.BERRY_BUSH, FLORA.STUMP]) SIZE_K[f] = S;
  SIZE_K[FLORA.CACTUS] = S * 0.95;
  for (const f of [FLORA.FLOWERS, FLORA.REEDS, FLORA.MUSHROOM]) SIZE_K[f] = S * 1.06;
  SIZE_K[FLORA.ROCK_SMALL] = 0.85;
}
// past this camera distance trees on and beside a town's built and street
// tiles (inside its build radius) are not drawn,
// so towns read as towns at far zoom (FloraSim.town marks the tiles)
const TOWN_HIDE_DIST = 78;
// (round 41) a near crown that would fill more than this share of the frame
// fades out with the trees on the sight line (updateTreeCut)
const CROWN_FRAC = 0.06;

export class Vegetation {
  // Is this tile, or one beside it, built on or a street (the far-zoom urban
  // patch's footprint)?
  _urbanNear(tx, ty) {
    const world = this.world;
    const use = this.game.civ?.use;
    const W = world.w;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const x = tx + dx,
          y = ty + dy;
        if (x < 0 || y < 0 || x >= W || y >= world.h) continue;
        const j = y * W + x;
        if (world.building[j] >= 0 || (use && (use[j] === 1 || use[j] === 2))) return true;
      }
    return false;
  }
  constructor(game) {
    this.game = game;
    const world = (this.world = game.world);
    const n = world.size;
    this.group = new THREE.Group();
    this.group.name = 'vegetation';
    this.group.matrixAutoUpdate = false;
    game.scene.add(this.group);

    const t0 = performance.now();
    this.models = buildAllModels();
    this.buildMs = performance.now() - t0;

    // Per-tile state texture
    this.stateData = new Uint8Array(n * 4);
    this.stateTex = new THREE.DataTexture(this.stateData, world.w, world.h, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.stateTex.minFilter = this.stateTex.magFilter = THREE.NearestFilter;
    this.stateTex.generateMipmaps = false;
    this.stateTex.needsUpdate = true;
    this.uniforms = createSharedUniforms(this.stateTex, world.w, world.h);
    // Canopy-over-units occupancy (one texel per tile, eased 0..1)
    // R: canopy-over-units occupancy, G: tile temperature (seasons by climate)
    this.occData = new Uint8Array(n * 4);
    this.occTex = new THREE.DataTexture(this.occData, world.w, world.h, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.glowSrc = new Uint8Array(n); // 0 none, 1..3 glowcap grove hue
    this.writeTemperature();
    this.occTex.minFilter = this.occTex.magFilter = THREE.NearestFilter;
    this.occTex.generateMipmaps = false;
    this.occTex.needsUpdate = true;
    this.uniforms.uOcc.value = this.occTex;
    this.occTarget = new Float32Array(n);
    this.occCur = new Float32Array(n);
    this.occFlag = new Uint8Array(n);
    this.occActive = [];
    this.occMarked = [];
    this._occSig = 0;
    this.occMs = 0;
    const mats = createMaterials(this.uniforms);
    this.mat = mats.flora;
    this.groundMat = mats.ground;
    this.decal = createDecalMaterials(this.uniforms);
    this.decalGroup = new THREE.Group();
    this.decalGroup.name = 'nature-decals';
    this.decalGroup.matrixAutoUpdate = false;
    this.glowGroup = new THREE.Group();
    this.glowGroup.name = 'nature-fungi-glow';
    this.glowGroup.matrixAutoUpdate = false;
    game.scene.add(this.decalGroup, this.glowGroup);

    this.builtFlora = new Uint8Array(n);
    this.dispGrowth = new Float32Array(n);
    this.dispFire = new Float32Array(n);
    this.scorch = new Float32Array(n);
    this.dispDry = new Float32Array(n);
    this.animFlag = new Uint8Array(n);
    this.animList = [];
    // (round 41) when each easing tile was last stepped (animate steps at
    // most ANIM_PER_FRAME a frame, each by its own elapsed time)
    this.animT = new Float32Array(n);
    this._animClock = 0;
    this._poll = 0;
    this._texDirty = true;

    this.cw = Math.ceil(world.w / CHUNK);
    this.ch = Math.ceil(world.h / CHUNK);
    this.chunks = [];
    for (let cy = 0; cy < this.ch; cy++) {
      for (let cx = 0; cx < this.cw; cx++) {
        this.chunks.push({
          cx,
          cy,
          x0: cx * CHUNK,
          y0: cy * CHUNK,
          x1: Math.min(world.w, (cx + 1) * CHUNK) - 1,
          y1: Math.min(world.h, (cy + 1) * CHUNK) - 1,
          lists: new Map(),
          ao: { n: 0, mats: new Float32Array(0), cols: new Float32Array(0) },
          glow: { n: 0, mats: new Float32Array(0), cols: new Float32Array(0) },
          dirty: true,
          lod: 0,
          skip: false,
          state: -1,
          sphere: new THREE.Sphere(),
          count: 0,
        });
      }
    }
    this.initialized = false;
    this._scratch = new Map();
    this._leafT = 0;
    this._dirtyQueue = [];
    this.batcher = new InstanceBatcher(this.group, 'flora');
    this.aoBatcher = new InstanceBatcher(this.decalGroup, 'contact-ao');
    this.glowBatcher = new InstanceBatcher(this.glowGroup, 'fungi-glow');
    // Shadows are cast by cheap proxies (LOD1 near, shared LOD2 beyond) on a
    // layer only the sun's shadow camera renders; the visible meshes never
    // enter the shadow pass.
    this.shadowBatcher = new InstanceBatcher(this.group, 'flora-shadow');
    this._lightScan = 0;
    this._frustum = new THREE.Frustum();
    this._projScreen = new THREE.Matrix4();
    this._needCompact = true;
    this._compactT = 0;

    const ev = game.events;
    ev.on('world:flora', (r) => this.onFlora(r));
    ev.on('world:height', (r) => this.markChunks(r, true));
    ev.on('world:fire', (r) => this.touchRect(r));
    ev.on('world:type', (r) => this.touchRect(r));
    ev.on('flora:town', (r) => this.markChunks(r, true));

    this.ground = new GroundCover(this);
    this.syncAll(true);
  }

  // ---- change tracking ---------------------------------------------------
  chunkAt(tx, ty) {
    return this.chunks[Math.floor(ty / CHUNK) * this.cw + Math.floor(tx / CHUNK)];
  }
  markChunks(r, force) {
    const cx0 = Math.max(0, Math.floor((r.x0 - 1) / CHUNK)),
      cx1 = Math.min(this.cw - 1, Math.floor((r.x1 + 1) / CHUNK));
    const cy0 = Math.max(0, Math.floor((r.y0 - 1) / CHUNK)),
      cy1 = Math.min(this.ch - 1, Math.floor((r.y1 + 1) / CHUNK));
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) this.chunks[cy * this.cw + cx].dirty = true;
  }
  onFlora(r) {
    const world = this.world;
    for (let ty = r.y0; ty <= r.y1; ty++) {
      let row = ty * world.w;
      for (let tx = r.x0; tx <= r.x1; tx++) {
        const i = row + tx;
        if (world.flora[i] !== this.builtFlora[i]) this.chunkAt(tx, ty).dirty = true;
        this.enqueue(i);
      }
    }
  }
  touchRect(r) {
    const w = this.world.w;
    const area = (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1);
    if (area > 40000) return; // the rolling poll will catch up on huge rects
    for (let ty = r.y0; ty <= r.y1; ty++) for (let tx = r.x0; tx <= r.x1; tx++) this.enqueue(ty * w + tx);
  }
  enqueue(i) {
    if (this.animFlag[i]) return;
    this.animFlag[i] = 1;
    this.animT[i] = this._animClock;
    this.animList.push(i);
  }

  growthTarget(i) {
    const f = this.world.flora[i];
    if (!f) return 0;
    if (STATIC[f]) return 1;
    const g = this.world.floraGrowth[i];
    return g > 0 ? (g < 1 ? g : 1) : 0.02;
  }
  dryTarget(i) {
    const s = this.game.flora?.stress;
    return s ? s[i] : 0;
  }
  scorchTarget(i) {
    return this.world.type[i] === TILE.ASH ? 0.85 : 0;
  }

  // Snap the per-tile state to the world (initial build / regenerate).
  syncAll(snap) {
    const world = this.world;
    for (let i = 0; i < world.size; i++) {
      this.dispGrowth[i] = this.growthTarget(i);
      this.dispFire[i] = world.fire[i];
      this.scorch[i] = Math.max(this.scorchTarget(i), world.fire[i]);
      this.dispDry[i] = this.dryTarget(i);
      this.writeState(i);
    }
    this._texDirty = true;
    for (const c of this.chunks) c.dirty = true;
    this.initialized = !snap ? this.initialized : false;
  }
  writeState(i) {
    const o = i * 4;
    const d = this.stateData;
    d[o] = Math.round(this.dispGrowth[i] * 255);
    d[o + 1] = Math.round(Math.min(1, this.dispFire[i]) * 255);
    d[o + 2] = Math.round(this.scorch[i] * 255);
    d[o + 3] = Math.round(Math.min(1, this.dispDry[i]) * 255);
  }

  // Ease displayed values toward their targets; drop settled tiles.
  // (round 41) At most ANIM_PER_FRAME tiles a frame, the oldest first, each
  // stepped by the time since it was last stepped (capped at half a
  // second), so a backlog of thousands (growth all over the map after a
  // slow frame) is worked off over a few frames instead of in one.
  animate(dt) {
    this._animClock += dt;
    const list = this.animList;
    if (!list.length) return;
    const world = this.world;
    const T = this.animT;
    const now = this._animClock;
    const m = Math.min(list.length, ANIM_PER_FRAME);
    const kept = this._animKeep || (this._animKeep = []);
    kept.length = 0;
    let lastDt = -1,
      kG = 0,
      kF = 0,
      kD = 0;
    for (let r = 0; r < m; r++) {
      const i = list[r];
      const dti = Math.min(0.5, Math.max(dt, now - T[i]));
      T[i] = now;
      if (dti !== lastDt) {
        lastDt = dti;
        kG = 1 - Math.exp(-dti * 2.6);
        kF = 1 - Math.exp(-dti * 5);
        kD = 1 - Math.exp(-dti * 1.5);
      }
      let settled = true;
      // growth
      const gT = this.growthTarget(i);
      let g = this.dispGrowth[i];
      if (g !== gT) {
        const dg = gT - g;
        const step = dg * kG + Math.sign(dg) * dti * 0.04;
        g = Math.abs(step) >= Math.abs(dg) ? gT : g + step;
        this.dispGrowth[i] = g;
        if (g !== gT) settled = false;
      }
      // fire
      const fT = world.fire[i];
      let f = this.dispFire[i];
      if (f !== fT) {
        const df = fT - f;
        f = Math.abs(df) < 0.01 ? fT : f + df * kF;
        this.dispFire[i] = f;
        if (f !== fT) settled = false;
      }
      // scorch: rises with fire, lingers, fades slowly unless the tile is ash
      const sT = Math.max(this.scorchTarget(i), f);
      let s = this.scorch[i];
      if (s !== sT) {
        if (sT > s) s = sT;
        else s = Math.max(sT, s - dti * 0.04);
        this.scorch[i] = s;
        if (s !== sT) settled = false;
      }
      // drought / dying
      const dT = this.dryTarget(i);
      let d = this.dispDry[i];
      if (d !== dT) {
        const dd = dT - d;
        d = Math.abs(dd) < 0.01 ? dT : d + dd * kD;
        this.dispDry[i] = d;
        if (d !== dT) settled = false;
      }
      this.writeState(i);
      if (settled) this.animFlag[i] = 0;
      else kept.push(i);
    }
    // (the ones not reached keep their turn; the stepped ones go to the back)
    if (m < list.length) list.copyWithin(0, m);
    list.length -= m;
    for (let k = 0; k < kept.length; k++) list.push(kept[k]);
    this._texDirty = true;
  }

  // Rolling verification so changes made without events are still picked up.
  poll() {
    const world = this.world;
    const n = world.size;
    const stress = this.game.flora?.stress;
    let i = this._poll;
    for (let k = 0; k < POLL_PER_FRAME; k++) {
      if (++i >= n) i = 0;
      const f = world.flora[i];
      if (f !== this.builtFlora[i]) {
        this.chunkAt(i % world.w, (i / world.w) | 0).dirty = true;
        this.enqueue(i);
        continue;
      }
      if (this.animFlag[i]) continue;
      if (
        Math.abs(this.growthTarget(i) - this.dispGrowth[i]) > 0.002 ||
        world.fire[i] !== this.dispFire[i] ||
        (stress && Math.abs(stress[i] - this.dispDry[i]) > 0.01) ||
        this.scorch[i] !== Math.max(this.scorchTarget(i), this.dispFire[i])
      )
        this.enqueue(i);
    }
    this._poll = i;
  }

  // ---- chunk building ----------------------------------------------------
  variantOf(tx, ty, f) {
    const h = hash2(tx, ty, 71 + f);
    // pines: spruce and fir are common, the snapped old pine and the Scots pine rarer
    if (f === FLORA.PINE) return PINE_PICK[Math.floor(h * PINE_PICK.length)];
    return Math.floor(h * this.models[f].variants.length);
  }

  rebuildChunk(c) {
    c.dirty = false;
    const world = this.world;
    const scratch = this._scratch;
    for (const s of scratch.values()) s.n = 0;
    let minY = Infinity,
      maxY = -Infinity,
      total = 0;
    const aoTmp = [],
      glowTmp = [];
    const townMask = this.game.flora?.town;
    const hwMask = this._hwMask;
    for (let ty = c.y0; ty <= c.y1; ty++) {
      for (let tx = c.x0; tx <= c.x1; tx++) {
        const i = ty * world.w + tx;
        const f = world.flora[i];
        const prev = this.builtFlora[i];
        if (f !== prev) {
          this.builtFlora[i] = f;
          if (this.initialized && f) {
            // New plants grow in from nothing; remains appear at full size.
            this.dispGrowth[i] = STATIC[f] ? 1 : 0;
            this.writeState(i);
            this._texDirty = true;
          }
          this.enqueue(i);
        }
        if (!f) continue;
        const model = this.models[f];
        if (!model) continue;
        const h0 = world.height[i];
        // small plants never render on cliff faces
        if ((f === FLORA.FLOWERS || f === FLORA.MUSHROOM) && world.slopeAt(tx, ty) > 1.15) continue;
        // (round 43) crop rows only on tilled ground and never up a steep
        // face: they stood out from cliff sides as fat green tubes, and on
        // tiles past the field's fence
        if (f === FLORA.WHEAT && (world.type[i] !== TILE.FARMLAND || world.slopeAt(tx, ty) > 0.45)) continue;
        if (h0 < SEA_LEVEL - (f === FLORA.REEDS ? 0.7 : f === FLORA.BOULDER || f === FLORA.ROCK_SMALL ? 1.2 : 0.15)) continue;
        const cfg = model.cfg;
        const v = this.variantOf(tx, ty, f);
        // (round 25: only trees on or beside built and street tiles, the
        // footprint the far-zoom urban patch now hugs; hiding them across the
        // whole build radius left a ring of bare ground round each town)
        // (round 31) no tree under a highway deck or within a tile of its
        // edge (a canopy poked up through the deck)
        if (hwMask && hwMask[i] && isTreeId(f)) continue;
        const town = townMask && townMask[i] && isTreeId(f) && this._urbanNear(tx, ty) ? 1 : 0;
        const key = (f * 8 + v) * 2 + town;
        let s = scratch.get(key);
        if (!s) scratch.set(key, (s = { f, v, town, n: 0, mats: new Float32Array(64 * 16), cols: new Float32Array(64 * 3) }));
        if ((s.n + 1) * 16 > s.mats.length) {
          const m2 = new Float32Array(s.mats.length * 2);
          m2.set(s.mats);
          s.mats = m2;
          const c2 = new Float32Array(s.cols.length * 2);
          c2.set(s.cols);
          s.cols = c2;
        }
        const y = this.placeInstance(tx, ty, f, cfg, s.mats, s.n * 16, model.heights[v]);
        const ox = s.mats[s.n * 16 + 12],
          oz = s.mats[s.n * 16 + 14];
        const aoR = AO_SIZE[f];
        if (aoR || (f === FLORA.MUSHROOM && v === 4)) {
          const ground = world.heightAt(ox, oz);
          if (aoR) aoTmp.push(ox, ground + 0.035, oz, aoR * SIZE_K[f] * (0.9 + hash2(tx, ty, 5) * 0.25));
          // (round 43: a pool about 1.6 tiles across, from 3.4: at 9 tiles a
          // grove was a teal fog ball about four tiles wide round two caps)
          if (f === FLORA.MUSHROOM && v === 4) glowTmp.push(ox, ground + 0.05, oz, 1.6);
        }
        this.tintInstance(tx, ty, f, s.cols, s.n * 3);
        s.n++;
        total++;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    // Keep compact per-chunk lists (copied so scratch can be reused)
    c.lists.clear();
    for (const [key, sc] of scratch) {
      if (!sc.n) continue;
      c.lists.set(key, { f: sc.f, v: sc.v, town: sc.town, n: sc.n, mats: sc.mats.slice(0, sc.n * 16), cols: sc.cols.slice(0, sc.n * 3) });
    }
    c.ao = decalList(aoTmp);
    c.glow = decalList(glowTmp);
    this.updateGlowLight(c);
    this._needCompact = true;
    c.count = total;
    if (total) {
      const cxm = (c.x0 + c.x1 + 1) / 2,
        czm = (c.y0 + c.y1 + 1) / 2;
      const half = (c.x1 - c.x0 + 1) / 2 + 1.6;
      const ym = (minY + maxY) / 2 + 1.4;
      const hy = (maxY - minY) / 2 + 2.2;
      c.sphere.center.set(cxm, ym, czm);
      c.sphere.radius = Math.sqrt(half * half * 2 + hy * hy);
    }
    this.applyLod(c);
  }

  // Writes the instance matrix; returns the ground Y.
  placeInstance(tx, ty, f, cfg, arr, off, mh = 1) {
    const world = this.world;
    const h1 = hash2(tx, ty, 11),
      h2 = hash2(tx, ty, 23),
      h3 = hash2(tx, ty, 37),
      h4 = hash2(tx, ty, 51),
      h5 = hash2(tx, ty, 63);
    const j = cfg.jitter;
    const x = tx + 0.5 + (h1 - 0.5) * 2 * j;
    const z = ty + 0.5 + (h2 - 0.5) * 2 * j;
    const ground = world.heightAt(x, z);
    const slope = Math.min(1.5, world.slopeAt(tx, ty));
    let y = ground - cfg.sink - slope * 0.12;
    if (f === FLORA.REEDS) y = Math.max(y, SEA_LEVEL - 0.25);
    const yaw = cfg.snapYaw ? Math.floor(h3 * 4) * (Math.PI / 2) : h3 * Math.PI * 2;
    let sc = cfg.scale[0] + (cfg.scale[1] - cfg.scale[0]) * h4;
    if (isTreeId(f) && f !== FLORA.DEAD_TREE) {
      // stands of older, taller trees beside young groves (low frequency), and
      // a soft edge profile: trees with few neighbours stand a little lower
      const W = world.w;
      const i = ty * W + tx;
      let nb = 0;
      if (tx > 0 && tx < W - 1 && ty > 0 && ty < world.h - 1)
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && isTreeId(world.flora[i + dy * W + dx])) nb++;
      const stand = Math.sin(tx * 0.13 + ty * 0.071) * Math.cos(tx * 0.057 - ty * 0.12);
      sc *= 0.9 + 0.12 * stand + 0.026 * nb;
    }
    // world scale, then the species' canopy cap
    sc = Math.min(sc * SIZE_K[f], CANOPY_MAX[f] / Math.max(0.05, mh));
    _q.setFromAxisAngle(_up, yaw);
    if (cfg.tilt > 0) {
      world.normalAt(x, z, _n);
      _q2.setFromUnitVectors(_up, _n.set(_n.x * cfg.tilt, 1, _n.z * cfg.tilt).normalize());
      _q.premultiply(_q2);
    } else if (!cfg.snapYaw) {
      // a touch of natural lean
      _e.set((h5 - 0.5) * 0.09, 0, (hash2(tx, ty, 77) - 0.5) * 0.09);
      if (f === FLORA.ACACIA) {
        // savanna acacias lean with a regional prevailing wind
        const wa = 0.6 + Math.sin(tx * 0.02) * 0.5 + Math.cos(ty * 0.017) * 0.4;
        const lean = 0.13 + 0.07 * h5;
        _e.set(Math.sin(wa) * lean, 0, -Math.cos(wa) * lean);
      }
      _q2.setFromEuler(_e);
      _q.premultiply(_q2);
    }
    _p.set(x, y, z);
    _s.set(sc, sc * (0.94 + 0.12 * h5), sc);
    _m.compose(_p, _q, _s);
    _m.toArray(arr, off);
    return y;
  }

  tintInstance(tx, ty, f, arr, off) {
    const a = hash2(tx, ty, 91),
      b = hash2(tx, ty, 97);
    // brightness and a warm/cool hue drift; trees vary more, so neighbours in
    // a stand read as individuals at mid zoom
    const tree = isTreeId(f);
    const br = tree ? 0.83 + 0.32 * a : 0.88 + 0.22 * a;
    const warm = (b - 0.5) * (tree ? 0.24 : 0.1);
    // regional drift so forests show patches of different greens
    const reg = Math.sin(tx * 0.071 + ty * 0.043) * Math.cos(tx * 0.033 - ty * 0.061) * (tree ? 0.1 : 0.06);
    arr[off] = br * (1 + warm + reg);
    arr[off + 1] = br * (1 + reg * 0.3);
    arr[off + 2] = br * (1 - warm * 1.4 - reg);
    if (f === FLORA.BUSH || f === FLORA.BERRY_BUSH) {
      const t = this.world.type[ty * this.world.w + tx];
      if (t === TILE.DESERT || t === TILE.SAVANNA || t === TILE.SAND) {
        // dry scrub: olive-ochre, varied
        const d = t === TILE.DESERT ? 1 : 0.65;
        arr[off] *= 1 + 0.62 * d;
        arr[off + 1] *= 1 - 0.04 * d;
        arr[off + 2] *= 1 - 0.68 * d;
      }
    }
  }

  // Picks LOD / small-prop visibility for a chunk from its camera distance.
  applyLod(c) {
    const rig = this.game.cameraRig;
    const cam = rig.camera.position;
    const dx = Math.max(c.x0 - cam.x, 0, cam.x - (c.x1 + 1));
    const dz = Math.max(c.y0 - cam.z, 0, cam.z - (c.y1 + 1));
    const top = c.sphere.center.y + c.sphere.radius * 0.15;
    const dy = cam.y > top ? cam.y - top : 0;
    const d = Math.sqrt(dx * dx + dz * dz + dy * dy);
    const h = c.lod === 0 ? LOD_HYST : -LOD_HYST;
    const h2 = c.lod === 2 ? -LOD_HYST : LOD_HYST;
    c.lod = d < LOD1_DIST + h ? 0 : d < LOD2_DIST + h2 ? 1 : 2;
    const zoom01 = this.game.view?.zoom01 ?? 0;
    if (c.lod === 2 && (d > LOD3_DIST + (c.lod3 ? -LOD_HYST : LOD_HYST) || zoom01 > 0.82)) c.lod = 3;
    c.lod3 = c.lod === 3;
    c.near = d < LOD1_DIST * 0.55 + h ? 1 : 0; // inside the small-plant LOD0 radius
    c.skip = d > SKIP_FAR;
    c.flowerSkip = d > FLOWER_CULL;
    const t = rig.target;
    const sx = Math.max(c.x0 - t.x, 0, t.x - (c.x1 + 1));
    const sz = Math.max(c.y0 - t.z, 0, t.z - (c.y1 + 1));
    c.shadow = sx * sx + sz * sz < SHADOW_RADIUS * SHADOW_RADIUS;
  }

  // Cull chunks and repack the visible instance lists when anything changed.
  compactIfNeeded(dt) {
    const cam = this.game.cameraRig.camera;
    cam.updateMatrixWorld();
    this._projScreen.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(this._projScreen);
    const sph = this._sph || (this._sph = new THREE.Sphere());
    const townHide = (this.game.cameraRig.cur?.dist ?? 0) > TOWN_HIDE_DIST;
    let changed = false;
    for (const c of this.chunks) {
      let state = 0;
      if (c.count) {
        this.applyLod(c);
        sph.center.copy(c.sphere.center);
        sph.radius = c.sphere.radius + 7; // off-screen trees still cast shadows in
        if (this._frustum.intersectsSphere(sph)) state = 1 + c.lod + (c.skip ? 4 : 0) + (c.flowerSkip ? 8 : 0) + (c.shadow ? 16 : 0) + (c.near ? 32 : 0) + (townHide ? 64 : 0);
      }
      if (state !== c.state) {
        c.state = state;
        changed = true;
      }
    }
    this._compactT -= dt;
    if (!changed && !(this._needCompact && this._compactT <= 0)) return;
    this._needCompact = false;
    // data-driven repacks are rarer when the whole (possibly huge) map is in view
    this._compactT = this.game.view?.far ? 1.0 : 0.12;
    const B = this.batcher;
    const S = this.shadowBatcher;
    B.begin();
    S.begin();
    for (const c of this.chunks) {
      if (!c.state) continue;
      for (const [key, list] of c.lists) {
        const model = this.models[list.f];
        const cfg = model.cfg;
        if (c.skip && cfg.far === 'skip') continue;
        if (c.flowerSkip && list.f === FLORA.FLOWERS) continue;
        if (list.town && townHide) continue;
        if (c.lod === 3) {
          // whole-map view: one 4-triangle dot batch per species, no shrubs
          if (cfg.smallLod || !model.dot) continue;
          B.add(list.f * 8 * 4 + 3, list, { geo: model.dot, material: this.mat.material, depth: null, castShadow: false, label: FLORA_INFO[list.f].name + '-dot' });
          if (cfg.castShadow && c.shadow)
            S.add((list.f * 8) * 4 + 3, list, { geo: model.dot, material: this.mat.material, depth: this.mat.depth, castShadow: true, layer: SHADOW_LAYER, label: FLORA_INFO[list.f].name + '-shadow-dot' });
          continue;
        }
        let L = Math.min(c.lod, model.variants[list.v].length - 1);
        if (cfg.smallLod && L === 0 && !c.near) L = 1; // shrubs drop detail sooner
        if (L === 1 && cfg.far2 && cfg.farEarly) L = 2;
        // Distant chunks fold variants together: LOD1 keeps two silhouettes
        // per species, LOD2 is one shared stand-in -> few draw calls.
        // (minor species keep a single LOD1 silhouette)
        let vv = L === 2 ? 0 : L === 1 ? (FOLD_L1[list.f] ? 0 : list.v % 2) : list.v;
        // tiny props share two silhouettes even up close (glowcaps keep theirs)
        if (L === 0 && FOLD_SMALL[list.f] && !(list.f === FLORA.MUSHROOM && list.v === 4)) vv = list.v % 2;
        const lods = model.variants[vv];
        const base = list.f * 8 + vv;
        B.add(base * 4 + L, list, { geo: lods[L], material: this.mat.material, depth: null, castShadow: false, label: FLORA_INFO[list.f].name + (L === 2 ? '' : '-' + vv) + '-L' + L });
        if (cfg.castShadow && c.shadow) {
          // shadow proxies: one silhouette per species and LOD (LOD1 near the
          // camera, the stand-in further out), so shadow-map refreshes stay cheap
          const all = model.variants[list.v];
          const Ls = c.lod === 0 && all[1] ? 1 : all[2] ? 2 : all[1] ? 1 : 0;
          const vs = Ls === 0 ? list.v : 0;
          S.add((list.f * 8 + vs) * 4 + Ls, list, { geo: (model.variants[vs][Ls] || all[Ls]), material: this.mat.material, depth: this.mat.depth, castShadow: true, layer: SHADOW_LAYER, label: FLORA_INFO[list.f].name + '-shadow-L' + Ls });
        }
      }
    }
    B.end();
    S.end();
    // contact shadows near the camera (skipped in power saver), glow pools
    const A = this.aoBatcher,
      G = this.glowBatcher;
    A.begin();
    G.begin();
    const ps = !!this.game.settings?.powerSaver;
    for (const c of this.chunks) {
      if (!c.state || c.lod > 1) continue;
      if (!ps && c.ao.n && c.lod === 0) A.add(0, c.ao, { geo: this.decal.geo, material: this.decal.ao, depth: null, castShadow: false, label: 'contact-ao' });
      if (c.glow.n) G.add(0, c.glow, { geo: this.decal.geo, material: this.decal.glow, depth: null, castShadow: false, label: 'fungi-glow' });
    }
    A.end();
    G.end();
    for (const m of A.meshes()) (m.renderOrder = 1), (m.receiveShadow = false);
    for (const m of G.meshes()) (m.renderOrder = 2), (m.receiveShadow = false);
  }

  // Canopy fade over units. Humanoids (soldiers, kings, the selected and the
  // followed unit strongest; big animals faintly) mark their tile, its
  // neighbours and the tiles toward the camera whose crowns would hide them.
  // Targets are rebuilt only when a unit changes tile; per-tile values ease
  // so holes open and close softly. Off entirely at far zoom.
  updateOcclusion(dt) {
    const g = this.game;
    const rig = g.cameraRig;
    const u = this.uniforms.uOccStrength;
    const ps = !!g.settings?.powerSaver;
    const goal = 1 - THREE.MathUtils.smoothstep(rig.cur.dist, ps ? 45 : 70, ps ? 60 : 95);
    u.value += (goal - u.value) * Math.min(1, dt * 4);
    if (u.value < 0.002 && goal === 0) {
      u.value = 0;
      return;
    }
    const world = this.world;
    const W = world.w,
      H = world.h;
    const list = g.units?.list || [];
    const sel = g.selected?.kind === 'unit' ? g.selected.ref : null;
    const fol = rig.follow;
    // a selected or followed boat / cart (fleet craft) also opens the canopy
    const craftRef = g.selected && g.selected.kind !== 'unit' && g.selected.kind !== 'building' ? g.selected.ref : null;
    const craft = craftRef && typeof craftRef.x === 'number' && typeof craftRef.z === 'number' ? craftRef : fol && fol.vessel && typeof fol.vessel.x === 'number' ? fol.vessel : null;
    // camera direction in tile steps (crowns between unit and camera)
    const cdx = rig.camera.position.x - rig.target.x,
      cdz = rig.camera.position.z - rig.target.z;
    const cl = Math.hypot(cdx, cdz) || 1;
    const sx = Math.round(cdx / cl),
      sz = Math.round(cdz / cl);
    let sig = (sx + 2) * 5 + (sz + 2);
    if (craft) sig = (Math.imul(sig, 31) + ((craft.z | 0) * W + (craft.x | 0)) * 3 + 2) | 0;
    // (round 41) only the people and carts round the view: the canopy fade
    // shows up close only, and every person on the map (2000 late in the
    // game, the first 1000 of them) was marked each time anyone moved
    const R = Math.min(140, 14 + rig.cur.dist * 1.4);
    const bx0 = rig.target.x - R,
      bx1 = rig.target.x + R,
      bz0 = rig.target.z - R,
      bz1 = rig.target.z + R;
    const inBox = (o) => o.x >= bx0 && o.x <= bx1 && o.z >= bz0 && o.z <= bz1;
    // land vehicles: siege engines (rams, catapults) always open the canopy
    // around them; carts and caravans more gently
    const fl = g.fleet?.list || [];
    const veh = this._occVeh || (this._occVeh = []);
    veh.length = 0;
    for (let k = 0, m = fl.length; k < m && veh.length < 400; k++) {
      const v = fl[k];
      if (!v || !v.alive || v.cls !== 'land' || v === craft || typeof v.x !== 'number' || !inBox(v)) continue;
      veh.push(v);
      sig = (Math.imul(sig, 31) + ((v.z | 0) * W + (v.x | 0)) * 3 + (v.def?.siege ? 1 : 0)) | 0;
    }
    const near = this._occNear || (this._occNear = []);
    near.length = 0;
    for (let k = 0, m = list.length; k < m && near.length < 1000; k++) {
      const un = list[k];
      if (!un.alive || un.data?.hidden || un.data?.inside || !inBox(un)) continue;
      const kind = un.def?.kind;
      if (kind !== 'humanoid' && kind !== 'monster' && !((un.def?.mass ?? 0) >= 3)) continue;
      near.push(un);
      const tx = un.x | 0,
        tz = un.z | 0;
      const strong = un === sel || un === fol || un.job === 'soldier' || un.job === 'king' || kind === 'monster' ? 2 : kind === 'humanoid' ? 1 : 3;
      sig = (Math.imul(sig, 31) + tz * W + tx) | 0;
      sig = (Math.imul(sig, 7) + strong) | 0;
    }
    this._occT = (this._occT || 0) - dt;
    if (sig !== this._occSig && this._occT <= 0) {
      this._occSig = sig;
      this._occT = 0.08; // at most ~12 rebuilds/s; easing hides the step
      const T = this.occTarget;
      for (const i of this.occMarked) {
        T[i] = 0;
        this.occEnqueue(i);
      }
      this.occMarked.length = 0;
      const mark = (x, z, v) => {
        if (x < 0 || z < 0 || x >= W || z >= H) return;
        const i = z * W + x;
        if (!this.world.flora[i]) return;
        if (T[i] === 0) this.occMarked.push(i);
        if (v > T[i]) T[i] = v;
        this.occEnqueue(i);
      };
      if (craft) {
        const tx = craft.x | 0,
          tz = craft.z | 0;
        for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) mark(tx + dx, tz + dz, Math.abs(dx) + Math.abs(dz) <= 2 ? 1 : 0.7);
        mark(tx + sx, tz + sz, 1);
        mark(tx + 2 * sx, tz + 2 * sz, 0.9);
        mark(tx + 3 * sx, tz + 3 * sz, 0.6);
      }
      for (const v of veh) {
        const tx = v.x | 0,
          tz = v.z | 0;
        const s = v.def?.siege ? 1 : 0.75;
        const R = v.def?.siege ? 2 : 1;
        for (let dz = -R; dz <= R; dz++) for (let dx = -R; dx <= R; dx++) mark(tx + dx, tz + dz, Math.abs(dx) + Math.abs(dz) <= R ? s : s * 0.7);
        mark(tx + sx, tz + sz, s);
        mark(tx + 2 * sx, tz + 2 * sz, s * 0.9);
        mark(tx + 2 * sx + sz, tz + 2 * sz - sx, s * 0.6);
        mark(tx + 2 * sx - sz, tz + 2 * sz + sx, s * 0.6);
        if (v.def?.siege) mark(tx + 3 * sx, tz + 3 * sz, 0.65);
      }
      for (let k = 0; k < near.length; k++) {
        const un = near[k];
        const kind = un.def?.kind;
        const big = !(kind === 'humanoid' || kind === 'monster') && (un.def?.mass ?? 0) >= 3;
        const v = un === sel || un === fol ? 1 : un.job === 'soldier' || un.job === 'king' || kind === 'monster' ? 0.92 : big ? 0.45 : 0.7;
        const tx = un.x | 0,
          tz = un.z | 0;
        mark(tx, tz, v);
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) if (dx || dz) mark(tx + dx, tz + dz, v * 0.62);
        mark(tx + sx, tz + sz, v);
        mark(tx + 2 * sx, tz + 2 * sz, v * 0.78);
        mark(tx + 2 * sx + sz, tz + 2 * sz - sx, v * 0.5);
        mark(tx + 2 * sx - sz, tz + 2 * sz + sx, v * 0.5);
      }
    }
    // ease toward targets: open quickly, close gently
    const A = this.occActive;
    if (!A.length) return;
    const kO = 1 - Math.exp(-dt * 6),
      kC = 1 - Math.exp(-dt * 1.8);
    let w = 0;
    for (let r = 0; r < A.length; r++) {
      const i = A[r];
      const t = this.occTarget[i];
      let c = this.occCur[i];
      c += (t - c) * (t > c ? kO : kC);
      if (Math.abs(t - c) < 0.01) c = t;
      this.occCur[i] = c;
      this.occData[i * 4] = Math.round(c * 255);
      if (c !== t) A[w++] = i;
      else this.occFlag[i] = 0;
    }
    A.length = w;
    this.occTex.needsUpdate = true;
  }
  // (round 39) The close-zoom cutaway for trees (CameraRig CAM_CUT), worked
  // out here per tree and eased, as buildings are: a tree whose crown stands
  // on the sight line from the eye to the target (short of the target), or
  // comes within about two fifths of the target's distance of the eye in
  // front of it, fades out whole and comes back when it is clear. Each
  // tree's share goes into a small texture of the tiles round the camera
  // (uTreeCut from uTreeCutO), read by the flora material. The test is the
  // one the shader made per vertex before (round 33), on each tree's own
  // placement (placeInstance), so the same trees go; but a tree is now
  // either whole or gone at rest, never a half-dithered ghost.
  updateTreeCut(dt) {
    const u = this.uniforms;
    const N = TREE_CUT_N;
    let tex = this._tcTex;
    if (!tex) {
      tex = this._tcTex = new THREE.DataTexture(new Uint8Array(N * N), N, N, THREE.RedFormat, THREE.UnsignedByteType);
      tex.minFilter = tex.magFilter = THREE.NearestFilter;
      tex.generateMipmaps = false;
      tex.needsUpdate = true;
      u.uTreeCut.value = tex;
      this._tcA = new Map(); // tile index (of the tree's origin) -> eased share
      this._tcHit = new Set();
      this._tcM = new Float32Array(16);
      // each tree's placement (origin, height), kept until the ground or the
      // flora changes
      this._tcP = new Map();
      const drop = () => this._tcP.clear();
      for (const e of ['world:height', 'world:regenerated', 'world:flora']) this.game.events?.on?.(e, drop);
    }
    const A = this._tcA;
    const hit = this._tcHit;
    hit.clear();
    const rig = this.game.cameraRig;
    const world = this.world;
    const W = world.w,
      H = world.h;
    const E = rig.camera.position,
      T = CAM_CUT.uCutT.value;
    // (as for buildings: only past half the overall strength, 14.5 tiles)
    if (CAM_CUT.uCut.value > 0.5) {
      const tdx = T.x - E.x,
        tdy = T.y - E.y,
        tdz = T.z - E.z;
      const TD = Math.hypot(tdx, tdy, tdz) || 1e-4;
      const dx = tdx / TD,
        dy = tdy / TD,
        dz = tdz / TD;
      const tan = CAM_CUT.uCutTan.value;
      const nearR = Math.max(0.9, TD * 0.42);
      // (round 41) the frame's right and up axes, for a crown's share of it
      const cw = CAM_CUT.uCamW.value.elements;
      const rx = cw[0],
        ry = cw[1],
        rz = cw[2],
        ux = cw[4],
        uy = cw[5],
        uz = cw[6];
      const asp = rig.camera.aspect || 1;
      // the tiles a tree on the line or near the eye can stand on
      const m = 3;
      const x0 = Math.max(0, Math.floor(Math.min(E.x - nearR, T.x) - m)),
        x1 = Math.min(W - 1, Math.ceil(Math.max(E.x + nearR, T.x) + m)),
        z0 = Math.max(0, Math.floor(Math.min(E.z - nearR, T.z) - m)),
        z1 = Math.min(H - 1, Math.ceil(Math.max(E.z + nearR, T.z) + m));
      const M = this._tcM;
      const P = this._tcP;
      if (P.size > 20000) P.clear();
      for (let ty = z0; ty <= z1; ty++)
        for (let tx = x0; tx <= x1; tx++) {
          const ti = ty * W + tx;
          const f = world.flora[ti];
          if (!f) continue;
          let pl = P.get(ti);
          if (!pl || pl.f !== f) {
            const model = this.models[f];
            if (!model) continue;
            this.placeInstance(tx, ty, f, model.cfg, M, 0, model.heights[this.variantOf(tx, ty, f)]);
            // its height as the shader judged it: twice its scale
            pl = { f, x: M[12], y: M[13], z: M[14], th: 2 * Math.hypot(M[4], M[5], M[6]) };
            P.set(ti, pl);
          }
          const ox = pl.x,
            oy = pl.y,
            oz = pl.z,
            th = pl.th;
          let line = 0,
            near = 1e3;
          for (let k = 0; k < 3; k++) {
            const qx = ox - E.x,
              qy = oy + th * (0.25 + 0.3 * k) - E.y,
              qz = oz - E.z;
            const al = qx * dx + qy * dy + qz * dz;
            const ql = Math.hypot(qx, qy, qz);
            const lat = Math.hypot(qx - dx * al, qy - dy * al, qz - dz * al);
            const r = (lat - 0.32 * th) / Math.max(0.08, al * tan * 0.3);
            if (al >= 0) line = Math.max(line, (1 - THREE.MathUtils.smoothstep(al, TD - 0.45, TD - 0.08)) * (1 - THREE.MathUtils.smoothstep(r, 0.6, 1.0)));
            near = Math.min(near, ql - 0.3 * th);
          }
          // (only trees and boulders on the line, never the low plants)
          if (th < 0.9) line = 0;
          let eye = 1 - THREE.MathUtils.smoothstep(near, nearR * 0.75, nearR);
          // (round 41) and a crown in front of the target that would fill
          // more than CROWN_FRAC of the frame, wherever it stands in it: at 5
          // tiles one opaque crown just past nearR filled a third of the
          // left of the frame
          if (eye < 0.5 && th >= 0.9) {
            const cr = 0.3 * th;
            const qx = ox - E.x,
              qy = oy + 0.62 * th - E.y,
              qz = oz - E.z;
            const zc = qx * dx + qy * dy + qz * dz;
            if (zc > 0.05 && zc < TD * 0.8) {
              const k = 1 / (zc * tan);
              const sx = (qx * rx + qy * ry + qz * rz) * (k / asp),
                sy = (qx * ux + qy * uy + qz * uz) * k,
                ry2 = cr * k,
                rx2 = ry2 / asp;
              const wx = Math.max(0, Math.min(1, sx + rx2) - Math.max(-1, sx - rx2)),
                wy = Math.max(0, Math.min(1, sy + ry2) - Math.max(-1, sy - ry2));
              if ((wx * wy * Math.PI) / 16 > CROWN_FRAC) eye = 1;
            }
          }
          if (Math.max(line, eye) > 0.5) hit.add(Math.floor(oz) * W + Math.floor(ox));
        }
    }
    if (!hit.size && !A.size) return;
    const kin = 1 - Math.exp(-dt * 7),
      kout = 1 - Math.exp(-dt * 4);
    for (const i of hit) if (!A.has(i)) A.set(i, 0);
    // the texture's square follows the eye and the target
    const ox = Math.floor((E.x + T.x) / 2) - N / 2,
      oz = Math.floor((E.z + T.z) / 2) - N / 2;
    const data = tex.image.data;
    data.fill(0);
    for (const [i, a] of A) {
      const goal = hit.has(i) ? 1 : 0;
      const na = a + (goal - a) * (goal > a ? kin : kout);
      if (na < 0.01 && !goal) {
        A.delete(i);
        continue;
      }
      A.set(i, na);
      const qx = (i % W) - ox,
        qz = Math.floor(i / W) - oz;
      if (qx >= 0 && qz >= 0 && qx < N && qz < N) data[qz * N + qx] = Math.round(na * 255);
    }
    u.uTreeCutO.value.set(ox, oz);
    tex.needsUpdate = true;
  }

  // Per-tile glow light around glowcap groves (B = strength, A = hue), so
  // caps, pools and the trunks and plants nearby share one colour.
  updateGlowLight(c) {
    const world = this.world;
    const W = world.w,
      H = world.h;
    const src = this.glowSrc;
    let changed = false;
    for (let ty = c.y0; ty <= c.y1; ty++)
      for (let tx = c.x0; tx <= c.x1; tx++) {
        const i = ty * W + tx;
        const g = world.flora[i] === FLORA.MUSHROOM && this.variantOf(tx, ty, FLORA.MUSHROOM) === 4 ? 1 + Math.floor(hash2(tx, ty, 991) * 3) : 0;
        if (g !== src[i]) (src[i] = g), (changed = true);
      }
    if (!changed && !c._glowInit) return;
    c._glowInit = false;
    const R = 3;
    const x0 = Math.max(0, c.x0 - R),
      x1 = Math.min(W - 1, c.x1 + R),
      y0 = Math.max(0, c.y0 - R),
      y1 = Math.min(H - 1, c.y1 + R);
    const d = this.occData;
    for (let ty = y0; ty <= y1; ty++)
      for (let tx = x0; tx <= x1; tx++) {
        let best = 0,
          hue = 0;
        for (let dy = -R; dy <= R; dy++)
          for (let dx = -R; dx <= R; dx++) {
            const x = tx + dx,
              y = ty + dy;
            if (x < 0 || y < 0 || x >= W || y >= H) continue;
            const g = src[y * W + x];
            if (!g) continue;
            // reach matches the glow pool decal (radius ~0.8 tiles; round 43,
            // from 1.7) plus a soft rim
            const k = Math.max(0, 1 - Math.hypot(dx, dy) / 1.6);
            if (k * k > best) (best = k * k), (hue = g - 1);
          }
        const o = (ty * W + tx) * 4;
        d[o + 2] = Math.round(best * 255);
        d[o + 3] = Math.round((hue / 2) * 255);
      }
    this.occTex.needsUpdate = true;
  }

  writeTemperature() {
    const t = this.world.temperature;
    for (let i = 0; i < this.world.size; i++) this.occData[i * 4 + 1] = Math.round(Math.min(1, Math.max(0, t[i])) * 255);
    if (this.occTex) this.occTex.needsUpdate = true;
  }
  occEnqueue(i) {
    if (this.occFlag[i]) return;
    this.occFlag[i] = 1;
    this.occActive.push(i);
  }

  // Let shadow-casting lights see the proxy layer (cheap, every ~2 s).
  enableShadowLayer() {
    if (--this._lightScan > 0) return;
    this._lightScan = 120;
    this.game.scene.traverse((o) => {
      if (o.isLight && o.castShadow && o.shadow?.camera) o.shadow.camera.layers.enable(SHADOW_LAYER);
    });
  }

  // ---- frame update ------------------------------------------------------
  // (round 31) the tiles under a highway deck and a tile beyond its edges,
  // rebuilt when the infrastructure changes; chunks whose tiles changed are
  // rebuilt (their trees there are left out)
  _updateHwMask() {
    const civ = this.game.civ;
    const ver = civ?.infraVersion;
    if (ver == null || ver === this._hwVer) return;
    this._hwVer = ver;
    // (round 41) the version moves with every rail, power line and highway
    // change (about every 10 s late in the game) and the mask was rebuilt and
    // compared over the whole map each time (7-20 ms a frame): it is rebuilt
    // only when the highways themselves changed
    const segs = civ.highways?.() || [];
    let sig = segs.length;
    for (const seg of segs) {
      const P = seg.pts,
        hw = seg.hw;
      if (!P) continue;
      sig = (Math.imul(sig, 31) + P.length) | 0;
      for (let i = 0; i < P.length; i += 7) sig = (Math.imul(sig, 31) + ((P[i] * 64) | 0)) | 0;
      if (hw) for (let i = 0; i < hw.length; i += 3) sig = (Math.imul(sig, 7) + (hw[i] ? 1 : 0)) | 0;
    }
    // (round 45) and the highways between towns (civ.roadHighways)
    const rhs = civ.roadHighways?.() || [];
    for (const h of rhs) sig = (Math.imul(sig, 31) + h.id * 7 + h.pts.length) | 0;
    if (this._hwMask && sig === this._hwSig) return;
    this._hwSig = sig;
    const world = this.world;
    const W = world.w,
      H = world.h;
    const m = new Uint8Array(world.size);
    const R = 0.62 / 2 + 0.14 + 1; // the deck's half width and a tile
    for (const seg of segs) {
      const P = seg.pts,
        hw = seg.hw;
      if (!P) continue;
      const n = P.length / 2;
      for (let i = 0; i < n; i++) {
        if (hw && !hw[i]) continue;
        const [cx, cz] = hwPoint(P, i);
        // (and halfway to the next point)
        const pts = [[cx, cz]];
        if (i + 1 < n && (!hw || hw[i + 1])) {
          const [nx, nz] = hwPoint(P, i + 1);
          if (Math.abs(nx - cx) < 4 && Math.abs(nz - cz) < 4) pts.push([(cx + nx) / 2, (cz + nz) / 2]);
        }
        for (const [x, z] of pts)
          for (let y = Math.floor(z - R); y <= Math.floor(z + R); y++)
            for (let xx = Math.floor(x - R); xx <= Math.floor(x + R); xx++) {
              if (xx < 0 || y < 0 || xx >= W || y >= H) continue;
              const dx = Math.max(xx - x, 0, x - xx - 1),
                dz = Math.max(y - z, 0, z - y - 1);
              if (dx * dx + dz * dz <= R * R) m[y * W + xx] = 1;
            }
      }
    }
    for (const h of rhs) {
      const P = h.pts;
      const R2 = 0.58 + 0.7;
      for (let i = 0; i + 1 < P.length; i += 2) {
        const x = P[i],
          z = P[i + 1];
        for (let y = Math.floor(z - R2); y <= Math.floor(z + R2); y++)
          for (let xx = Math.floor(x - R2); xx <= Math.floor(x + R2); xx++) {
            if (xx < 0 || y < 0 || xx >= W || y >= H) continue;
            const dx = Math.max(xx - x, 0, x - xx - 1),
              dz = Math.max(y - z, 0, z - y - 1);
            if (dx * dx + dz * dz <= R2 * R2) m[y * W + xx] = 1;
          }
      }
    }
    const old = this._hwMask;
    this._hwMask = m;
    // (one pass over the map: the chunks of the tiles whose mask changed)
    const fl = world.flora;
    for (let i = 0, n = world.size; i < n; i++) if ((old ? old[i] : 0) !== m[i] && fl[i]) this.chunks[Math.floor(Math.floor(i / W) / CHUNK) * this.cw + Math.floor((i % W) / CHUNK)].dirty = true;
  }
  update(dt) {
    const g = this.game;
    const u = this.uniforms;
    this._updateHwMask();
    u.uTime.value = g.time.realTime;
    const wind = g.env.wind || { x: 1, z: 0, strength: 0.3 };
    const wl = Math.hypot(wind.x, wind.z) || 1;
    // no sway when the whole map is in view; power saver keeps a simple sway
    const zoom01 = g.view?.zoom01 ?? 0;
    const windK = 1 - THREE.MathUtils.smoothstep(zoom01, 0.55, 0.75);
    u.uWind.value.set(wind.x / wl, wind.z / wl, THREE.MathUtils.clamp(wind.strength ?? 0.3, 0, 1.5) * windK, 0);
    u.uFlutter.value = g.settings?.powerSaver ? 0 : 1;
    u.uSeason.value = g.time?.season ?? 1.5;
    u.uTempOff.value = g.age?.mods?.temperature ?? 0;
    const ht = g.terrain?.heightTexture;
    if (ht && u.uHeightTex.value !== ht) (u.uHeightTex.value = ht), (u.uHasHeight.value = 1);
    const glowGoal = g.laws?.fungiGlow === false ? 0 : 1;
    u.uFungiGlow.value += (glowGoal - u.uFungiGlow.value) * Math.min(1, dt * 2);
    this.glowGroup.visible = u.uFungiGlow.value > 0.01 && (g.env.sunDay ?? g.env.daylight ?? 1) < 0.8;
    if (g.env.sunDir) u.uSunDir.value.copy(g.env.sunDir);
    if (g.env.sunColor) u.uSunColor.value.copy(g.env.sunColor);
    u.uDaylight.value = g.env.daylight ?? 1;
    u.uGlowDay.value = g.env.sunDay ?? u.uDaylight.value;
    const cs = g.env.cloudShadow;
    if (cs && cs.texture && cs.params) {
      u.uCloudTex.value = cs.texture;
      u.uCloudParams.value.copy(cs.params);
    } else u.uCloudParams.value.w = 0;
    // weather: snow settles slowly, rain wets
    const wt = g.env.weather || {};
    const snowGoal = wt.type === 'snow' ? Math.min(1, (wt.intensity ?? 1) * 0.85) : 0;
    u.uSnowCover.value += (snowGoal - u.uSnowCover.value) * Math.min(1, dt * (snowGoal > u.uSnowCover.value ? 0.05 : 0.12));
    const wetGoal = wt.type === 'rain' || wt.type === 'storm' ? Math.min(1, wt.intensity ?? 1) : 0;
    u.uWet.value += (wetGoal - u.uWet.value) * Math.min(1, dt * (wetGoal > u.uWet.value ? 0.3 : 0.06));

    if (!this.initialized) {
      this.syncAll(true);
      for (const c of this.chunks) this.rebuildChunk(c);
      this.initialized = true;
    } else {
      this.poll();
      this.rebuildDirty();
    }
    this.animate(Math.min(dt, 0.1));
    if (this._texDirty) {
      this.stateTex.needsUpdate = true;
      this._texDirty = false;
    }
    this.compactIfNeeded(dt);
    this.enableShadowLayer();
    const tOcc = performance.now();
    this.updateOcclusion(Math.min(dt, 0.1));
    this.updateTreeCut(Math.min(dt, 1));
    this.occMs = this.occMs * 0.95 + (performance.now() - tOcc) * 0.05;
    this.ground.update(dt);
    this.emitLeaves(dt);
  }

  rebuildDirty() {
    const t0 = performance.now();
    const cam = this.game.cameraRig.target;
    const dirty = this._dirtyQueue;
    dirty.length = 0;
    for (const c of this.chunks) if (c.dirty) dirty.push(c);
    if (!dirty.length) return;
    // nearest first
    dirty.sort((a, b) => dist2(a, cam) - dist2(b, cam));
    for (const c of dirty) {
      this.rebuildChunk(c);
      if (performance.now() - t0 > REBUILD_BUDGET_MS) break;
    }
  }

  emitLeaves(dt) {
    const g = this.game;
    const rig = g.cameraRig;
    if (rig.cur.dist > 70 || !g.fx?.emit) return;
    const season = g.time?.season ?? 1.5;
    const sIdx = Math.floor(season) % 4;
    const autumn = sIdx === 2 ? 4 : sIdx === 3 ? 0.15 : 1;
    this._leafT -= dt * (0.6 + (g.env.wind?.strength ?? 0.3) * 2.5) * autumn;
    if (this._leafT > 0) return;
    this._leafT = 0.35 + Math.random() * 0.4;
    const world = this.world;
    for (let tries = 0; tries < 6; tries++) {
      const tx = Math.floor(rig.target.x + (Math.random() - 0.5) * rig.cur.dist * 1.2);
      const ty = Math.floor(rig.target.z + (Math.random() - 0.5) * rig.cur.dist * 0.8);
      if (!world.inBounds(tx, ty)) continue;
      const i = world.idx(tx, ty);
      const f = world.flora[i];
      if (!isTreeId(f) || f === FLORA.PALM || f === FLORA.CACTUS || this.dispGrowth[i] < 0.6 || world.fire[i] > 0) continue;
      const x = tx + 0.5,
        z = ty + 0.5;
      const w = g.env.wind || { x: 1, z: 0, strength: 0.3 };
      const deciduous = f === FLORA.OAK || f === FLORA.BIRCH || f === FLORA.SWAMP_TREE;
      if (sIdx === 2 && !deciduous) continue;
      const col = sIdx === 2 ? [0xd8862a, 0xb8401e, 0xe0b040][Math.floor(Math.random() * 3)] : f === FLORA.BIRCH ? 0xc8d860 : 0x6fa040;
      g.fx.emit('leaves', { x, y: world.heightAt(x, z) + 1.5, z }, { count: sIdx === 2 ? 6 : 3, scale: 0.6, dir: { x: w.x * (w.strength ?? 0.3), y: -0.3, z: w.z * (w.strength ?? 0.3) }, color: col });
      break;
    }
  }

  reset() {
    this.writeTemperature();
    this.animList.length = 0;
    this.animFlag.fill(0);
    this.builtFlora.fill(0);
    this.syncAll(true);
    this.ground.reset();
  }

  inspect(hit) {
    const world = this.world;
    if (!hit || !world.inBounds(hit.tx, hit.ty)) return null;
    const i = world.idx(hit.tx, hit.ty);
    const f = world.flora[i];
    if (!f) return null;
    const g = world.floraGrowth[i];
    const info = FLORA_INFO[f];
    const stats = [];
    const stage = stageName(f, g);
    if (!isMineral(f) && f !== FLORA.STUMP && f !== FLORA.DEAD_TREE) stats.push(['Growth', Math.round(Math.min(1, g) * 100) + '%']);
    const stress = this.game.flora?.stress?.[i] ?? 0;
    if (stress > 0.05) stats.push(['Health', Math.round((1 - stress) * 100) + '%']);
    if (world.fire[i] > 0) stats.push(['Status', 'Burning']);
    if (info.wood) stats.push(['Wood', info.wood]);
    if (info.food) stats.push(['Food', info.food]);
    return { priority: 1, title: info.name, subtitle: stage || undefined, stats, kind: 'flora' };
  }

  stats() {
    let inst = 0;
    for (const c of this.chunks) inst += c.count;
    return { floraInstances: inst, floraDrawn: this.batcher.drawn, canopyFadeMs: +this.occMs.toFixed(3) };
  }
}

// tiny props whose LOD0 variants fold to two batches
const FOLD_SMALL = new Uint8Array(32);
for (const f of [FLORA.FLOWERS, FLORA.ROCK_SMALL, FLORA.REEDS, FLORA.STUMP, FLORA.MUSHROOM, FLORA.BERRY_BUSH, FLORA.BUSH]) FOLD_SMALL[f] = 1;
// species whose LOD1 (mid zoom) uses one silhouette instead of two
const FOLD_L1 = new Uint8Array(32);
for (const f of [FLORA.CACTUS, FLORA.DEAD_TREE, FLORA.BOULDER, FLORA.WHEAT, FLORA.ACACIA, FLORA.SWAMP_TREE, FLORA.BUSH, FLORA.BERRY_BUSH]) FOLD_L1[f] = 1;

// contact-shadow blob diameter per species (world units)
const AO_SIZE = new Float32Array(32);
AO_SIZE[FLORA.OAK] = 1.9;
AO_SIZE[FLORA.BIRCH] = 1.3;
AO_SIZE[FLORA.PINE] = 1.5;
AO_SIZE[FLORA.SNOW_PINE] = 1.5;
AO_SIZE[FLORA.PALM] = 1.2;
AO_SIZE[FLORA.JUNGLE_TREE] = 2.4;
AO_SIZE[FLORA.ACACIA] = 2.0;
AO_SIZE[FLORA.SWAMP_TREE] = 2.0;
AO_SIZE[FLORA.DEAD_TREE] = 0.9;
AO_SIZE[FLORA.BUSH] = 0.9;
AO_SIZE[FLORA.BERRY_BUSH] = 0.9;
AO_SIZE[FLORA.BOULDER] = 1.3;
AO_SIZE[FLORA.CACTUS] = 0.6;

// Pack [x, y, z, size, ...] into an instance list of flat ground decals.
const _dm = new THREE.Matrix4();
function decalList(tmp) {
  const n = tmp.length / 4;
  const mats = new Float32Array(n * 16),
    cols = new Float32Array(n * 3);
  for (let k = 0; k < n; k++) {
    const s = tmp[k * 4 + 3];
    _dm.makeScale(s, 1, s).setPosition(tmp[k * 4], tmp[k * 4 + 1], tmp[k * 4 + 2]);
    _dm.toArray(mats, k * 16);
  }
  return { n, mats, cols };
}

function dist2(c, t) {
  const x = (c.x0 + c.x1) / 2 - t.x,
    z = (c.y0 + c.y1) / 2 - t.z;
  return x * x + z * z;
}
