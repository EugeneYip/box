import { mulberry32 } from '../Random.js';
import { CLASSES, classIds, statics } from './registry.js';

// Generic snapshot of the simulation (round 45: save and load).
//
// The simulation's objects are walked from a few roots (the world grid, the
// clock, the laws, the age, every simulation system) and written as JSON plus
// binary blobs for the typed arrays. Nothing here knows any system's fields:
// a field a system gains later is saved by itself.
//
// Each value is a JSON primitive or a tagged array [tag, ...]:
//   [0, id]                     the object first written with that id
//   [1, ...items]               Array
//   [2, shape, ...values]       plain object (shape = its list of keys)
//   [3, class, shape, ...values] class instance (registry.js CLASSES)
//   [4, k, v, k, v, ...]        Map          [5, ...items]   Set
//   [6, type, blob]             typed array or ArrayBuffer (bytes in blob n)
//   [7, name]                   a game object outside the save (game.events, game.scene, game itself: '')
//   [8, path]                   a module table entry (registry.js STATICS)
//   [9, state]                  a random generator (mulberry32) and its state
//   [10]                        not saved: a function, a THREE scene object, a DOM node
//                               (on load the live object keeps what it has)
//   [11, 0|1|2]                 NaN, Infinity, -Infinity
//   [12]                        undefined
//   [13, ms]                    Date
//   [15, shape, ...values]      object without a prototype
//   [16, id, tag, class?]       written later (deep chains): the body comes in `later`
// Objects take ids in the order they are first met, writing and reading alike,
// so shared and cyclic references come back as they were.
//
// Loading pours the saved fields into the live objects of a freshly built
// game wherever the same kind of object stands at the same place (the systems,
// their sub-systems, the world's typed arrays), so whatever holds on to them
// (renderers, event handlers) stays connected; everything else is rebuilt.

// fields never saved: per-creature render state the unit renderer makes again
// (and any field named "__name": a runtime cache, made again when wanted)
const SKIP_KEYS = new Set(['_rs', '_rm']);
// per root: fields that hold set pieces with their own scene objects (the
// meteor or tornado in flight); they are not saved and the live list stays
const TRANSIENT = { disasters: ['active'] };
const DEPTH_MAX = 300;
const TYPED = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'ArrayBuffer', 'DataView'];
const TYPED_CTOR = TYPED.map((n) => globalThis[n]);
const typedCode = new Map(TYPED_CTOR.map((C, i) => [C, i]));

function isSceneObject(v) {
  return !!(v.isObject3D || v.isMaterial || v.isBufferGeometry || v.isTexture || v.isWebGLRenderTarget || v.isRenderTarget || v.isInterleavedBuffer || v.isBufferAttribute || v.isUniform);
}

// The objects a save holds, in order. World first: it is put back before the
// renderers are built (Game constructor), the rest once every system exists.
export function saveRoots(game) {
  const r = [
    ['world', game.world],
    ['time', game.time],
    ['laws', game.laws],
    ['age', game.age],
    ['rng', game.rng],
    ['ages', game.ages],
    ['civ', game.civ],
    ['units', game.units],
    ['fleet', game.fleet],
    ['flora', game.flora],
    ['disasters', game.disasters],
    ['weather', game.atmosphere?.weather],
  ];
  if (game.ui?.chronicle) r.push(['chronicle', game.ui.chronicle.entries]);
  return r.filter(([, v]) => v && typeof v === 'object');
}

// game's own objects that are not saved but may be pointed at from saved
// ones (and the plain records inside its shared state: game.env.wind...)
const EXT_DEEP = ['env', 'view', 'settings', 'params'];
function externals(game, roots) {
  const rootSet = new Set(roots.map(([, v]) => v));
  const map = new Map([[game, '']]);
  for (const k of Object.keys(game)) {
    const v = game[k];
    if (v && typeof v === 'object' && !rootSet.has(v) && !map.has(v)) map.set(v, k);
  }
  for (const k of EXT_DEEP) {
    const o = game[k];
    if (!o || typeof o !== 'object') continue;
    for (const f of Object.keys(o)) {
      const v = o[f];
      if (v && typeof v === 'object' && !rootSet.has(v) && !map.has(v)) map.set(v, k + '.' + f);
    }
  }
  return map;
}

// One object being written: its value, its output array and how far along.
class Frame {
  constructor(v, out, t, n, keys = null, list = null, skip = null) {
    this.v = v;
    this.out = out;
    this.t = t; // 1 array, 2 object (plain or class), 4 Map, 5 Set
    this.n = n;
    this.i = 0;
    this.keys = keys;
    this.list = list;
    this.skip = skip;
  }
}

// Writes the snapshot. The walk keeps its own stack, so it can stop at any
// point and go on in the next frame (run(deadline)): the simulation holds
// still in between (game.saveHold), so the objects do not move under it.
export class Encoder {
  constructor(game) {
    this.game = game;
    this.ids = new Map();
    this.n = 0;
    this.shapes = [];
    this.trie = new Map(); // key -> node {id, kids}
    this.blobs = [];
    this.blobBytes = 0;
    this.cls = classIds();
    this.st = statics().byObj;
    this.warn = new Map();
    this.later = []; // [[id, obj]] put off by deep chains
    this.laterOut = [];
    this.roots = saveRoots(game);
    this.ext = externals(game, this.roots);
    this.out = [];
    this.stack = [];
    this.cur = null; // {root index | later id, frame}
    this.ri = 0;
    this.ops = 0;
    for (const [, v] of this.roots) this.ids.set(v, this.n++);
  }

  note(msg) {
    this.warn.set(msg, (this.warn.get(msg) || 0) + 1);
  }

  result() {
    return { v: 1, roots: this.out, later: this.laterOut, shapes: this.shapes };
  }

  // Work until `deadline` (performance.now()). -> true once everything is written.
  run(deadline = Infinity) {
    const S = this.stack;
    for (;;) {
      if (!S.length) {
        const c = this.cur;
        if (c) {
          if (c.root != null) this.out[c.root] = [this.roots[c.root][0], c.out];
          else this.laterOut.push([c.id, c.out]);
          this.cur = null;
        }
        if (this.ri < this.roots.length) {
          const i = this.ri++;
          const [name, obj] = this.roots[i];
          const f = this.frame(obj, TRANSIENT[name] || null);
          if (f instanceof Frame) {
            this.cur = { root: i, out: f.out };
            S.push(f);
          } else this.out[i] = [name, f];
          continue;
        }
        if (this.later.length) {
          const [id, obj] = this.later.shift();
          const f = this.frame(obj, null);
          this.cur = { id, out: f instanceof Frame ? f.out : f };
          if (f instanceof Frame) S.push(f);
          continue;
        }
        return true;
      }
      if ((++this.ops & 63) === 0 && performance.now() > deadline) return false;
      const f = S[S.length - 1];
      if (f.i >= f.n) {
        S.pop();
        continue;
      }
      const i = f.i++;
      let v;
      if (f.t === 2) {
        const k = f.keys[i];
        if (SKIP_KEYS.has(k)) {
          f.out.push(null);
          continue;
        }
        // "__name": a runtime cache (rebuilt when wanted); set pieces in flight
        if ((k.charCodeAt(0) === 95 && k.charCodeAt(1) === 95) || (f.skip && f.skip.includes(k))) {
          f.out.push([10]);
          continue;
        }
        v = f.v[k];
      } else if (f.t === 1) v = f.v[i];
      else v = f.list[i];
      const r = this.val(v);
      if (r instanceof Frame) {
        f.out.push(r.out);
        S.push(r);
      } else f.out.push(r);
    }
  }

  shape(keys) {
    let node = null,
      map = this.trie;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      node = map.get(k);
      if (!node) map.set(k, (node = { id: -1, kids: new Map() }));
      map = node.kids;
    }
    if (!node) {
      if (this._empty == null) {
        this._empty = this.shapes.length;
        this.shapes.push([]);
      }
      return this._empty;
    }
    if (node.id < 0) {
      node.id = this.shapes.length;
      this.shapes.push(keys);
    }
    return node.id;
  }

  // A value: a JSON primitive or token, or a Frame for an object to walk.
  val(v) {
    switch (typeof v) {
      case 'number':
        return v === v && v !== Infinity && v !== -Infinity ? v : [11, v !== v ? 0 : v > 0 ? 1 : 2];
      case 'string':
      case 'boolean':
        return v;
      case 'undefined':
        return [12];
      case 'function':
        return typeof v.setState === 'function' && typeof v.state === 'function' ? [9, v.state()] : [10];
      case 'bigint':
        return [12];
      case 'symbol':
        return [10];
    }
    if (v === null) return null;
    const id = this.ids.get(v);
    if (id !== undefined) return [0, id];
    const ex = this.ext.get(v);
    if (ex !== undefined) return [7, ex];
    const sp = this.st.get(v);
    if (sp !== undefined) return [8, sp];
    if (this.stack.length > DEPTH_MAX) {
      const k = this.kind(v);
      if (k) {
        this.ids.set(v, this.n++);
        this.later.push([k[1], v]);
        return k;
      }
    }
    return this.frame(v, null);
  }

  // the shell a deferred object needs before its body is read: [16, id, tag, class]
  kind(v) {
    const id = this.n;
    if (Array.isArray(v)) return [16, id, 1];
    const C = v.constructor;
    if (C === Map) return [16, id, 4];
    if (C === Set) return [16, id, 5];
    if (C === Object) return [16, id, 2];
    if (Object.getPrototypeOf(v) === null) return [16, id, 15];
    const cid = this.cls.get(C);
    if (cid) return [16, id, 3, cid];
    return null;
  }

  // Start an object: its id, the head of its output, a Frame for its contents
  // (or the whole value when it has none to walk). A root (or a deferred
  // object) already has its id.
  frame(v, skip) {
    if (Array.isArray(v)) {
      if (!this.ids.has(v)) this.ids.set(v, this.n++);
      return new Frame(v, [1], 1, v.length);
    }
    const C = v.constructor;
    const code = typedCode.get(C);
    if (code !== undefined) {
      if (!this.ids.has(v)) this.ids.set(v, this.n++);
      // (a Blob takes its own copy of the bytes now: the array may change after)
      const bytes = new Blob([C === ArrayBuffer ? v : new Uint8Array(v.buffer, v.byteOffset, v.byteLength)]);
      this.blobs.push(bytes);
      this.blobBytes += bytes.size;
      return [6, code, this.blobs.length - 1];
    }
    if (C === Map) {
      if (!this.ids.has(v)) this.ids.set(v, this.n++);
      const list = [];
      for (const [k, x] of v) list.push(k, x);
      return new Frame(v, [4], 4, list.length, null, list);
    }
    if (C === Set) {
      if (!this.ids.has(v)) this.ids.set(v, this.n++);
      const list = [...v];
      return new Frame(v, [5], 5, list.length, null, list);
    }
    if (C === Date) return [13, v.getTime()];
    let out;
    if (C === Object) out = [2, 0];
    else if (Object.getPrototypeOf(v) === null) out = [15, 0];
    else {
      if (isSceneObject(v) || (typeof Node !== 'undefined' && v instanceof Node) || C === WeakMap || C === WeakSet || C === Promise || (typeof WeakRef !== 'undefined' && C === WeakRef)) return [10];
      const cid = this.cls.get(C);
      if (!cid) {
        this.note('unsaved class ' + (C?.name || '?'));
        return null;
      }
      out = [3, cid, 0];
    }
    if (!this.ids.has(v)) this.ids.set(v, this.n++);
    const keys = Object.keys(v);
    out[out.length - 1] = this.shape(keys);
    return new Frame(v, out, 2, keys.length, keys, null, skip);
  }
}

// Reads a snapshot back. phase 1: the world (before the renderers are
// built); phase 2: everything else.
export class Decoder {
  constructor(game, data, blobs) {
    this.game = game;
    this.data = data;
    this.blobs = blobs;
    this.objs = [];
    this.n = 0;
    this.shapes = data.shapes;
    this.st = statics().byPath;
    this.stSet = statics().byObj;
    this.claimed = new Set();
    this.instances = []; // every class instance read (for onLoad and version bumps)
    this.warn = new Map();
    this.nRoots = data.roots.length;
    this.n = this.nRoots;
    this.rootIndex = new Map(data.roots.map(([name], i) => [name, i]));
    this.extSet = new Set([game]);
  }

  note(msg) {
    this.warn.set(msg, (this.warn.get(msg) || 0) + 1);
  }

  // Tie the saved roots to the live objects (game.world, game.civ...) before
  // any is read, as they point at one another.
  bind(targets) {
    const g = this.game;
    // game's other objects (and their shared records) are never merged into
    this.extSet = new Set([g]);
    for (const k of Object.keys(g)) if (g[k] && typeof g[k] === 'object') this.extSet.add(g[k]);
    for (const k of EXT_DEEP) for (const v of Object.values(g[k] || {})) if (v && typeof v === 'object') this.extSet.add(v);
    for (const [name, t] of Object.entries(targets)) {
      const i = this.rootIndex.get(name);
      if (i == null || !t) continue;
      this.objs[i] = t;
      this.claimed.add(t);
    }
  }
  // Read one root into its live object.
  root(name) {
    const i = this.rootIndex.get(name);
    const target = i == null ? null : this.objs[i];
    if (!target) return false;
    const p = Object.getPrototypeOf(target);
    if (p !== Object.prototype && p !== Array.prototype) this.instances.push(target);
    this.fill(this.data.roots[i][1], target);
    return true;
  }
  // The live typed arrays read so far, put back to their saved values (the
  // systems built after the world can touch its grids: the plants' first
  // tidy, for one). -> [[array, first, last]] for each that had moved.
  resyncTyped() {
    const out = [];
    for (const [a, bi] of this.typed || []) {
      const b = this.blobs[bi];
      const src = new a.constructor(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
      let lo = -1,
        hi = -1;
      for (let i = 0; i < src.length; i++)
        if (a[i] !== src[i] && !(a[i] !== a[i] && src[i] !== src[i])) {
          if (lo < 0) lo = i;
          hi = i;
        }
      if (lo < 0) continue;
      a.set(src);
      out.push([a, lo, hi]);
    }
    this.typed = null;
    return out;
  }
  later() {
    for (const [id, body] of this.data.later) {
      const t = this.objs[id];
      if (t) this.fill(body, t);
    }
  }

  canMerge(h) {
    return h !== null && typeof h === 'object' && !this.claimed.has(h) && !this.stSet.has(h) && !this.extSet.has(h);
  }

  ext(name) {
    if (name === '') return this.game;
    const dot = name.indexOf('.');
    if (dot < 0) return this.game[name];
    return this.game[name.slice(0, dot)]?.[name.slice(dot + 1)];
  }

  dec(e, hint) {
    if (e === null || typeof e !== 'object') return e;
    switch (e[0]) {
      case 0:
        return this.objs[e[1]];
      case 1: {
        const merge = Array.isArray(hint) && this.canMerge(hint);
        const t = merge ? hint : [];
        this.objs[this.n++] = t;
        if (merge) this.claimed.add(t);
        this.fill(e, t);
        return t;
      }
      case 2:
      case 15: {
        const merge = hint && typeof hint === 'object' && Object.getPrototypeOf(hint) === (e[0] === 2 ? Object.prototype : null) && this.canMerge(hint);
        const t = merge ? hint : e[0] === 2 ? {} : Object.create(null);
        this.objs[this.n++] = t;
        if (merge) this.claimed.add(t);
        this.fill(e, t);
        return t;
      }
      case 3: {
        const C = CLASSES[e[1]];
        if (!C) {
          this.note('unknown class ' + e[1]);
          this.objs[this.n++] = null;
          this.skipIds(e, 3);
          return null;
        }
        const merge = hint instanceof C && this.canMerge(hint);
        const t = merge ? hint : Object.create(C.prototype);
        this.objs[this.n++] = t;
        if (merge) this.claimed.add(t);
        this.instances.push(t);
        this.fill(e, t);
        return t;
      }
      case 4: {
        const merge = hint instanceof Map && this.canMerge(hint);
        const t = merge ? hint : new Map();
        this.objs[this.n++] = t;
        if (merge) this.claimed.add(t);
        this.fill(e, t);
        return t;
      }
      case 5: {
        const merge = hint instanceof Set && this.canMerge(hint);
        const t = merge ? hint : new Set();
        this.objs[this.n++] = t;
        if (merge) this.claimed.add(t);
        this.fill(e, t);
        return t;
      }
      case 6: {
        const id = this.n++;
        const C = TYPED_CTOR[e[1]];
        const bytes = this.blobs[e[2]];
        let t;
        if (C === ArrayBuffer) t = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        else {
          const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          t = C === DataView ? new DataView(buf) : new C(buf);
          // the live array (the renderers read it) takes the saved values
          if (hint instanceof C && C !== DataView && hint.length === t.length && this.canMerge(hint)) {
            hint.set(t);
            this.claimed.add(hint);
            if (this.typed) this.typed.push([hint, e[2]]);
            t = hint;
          }
        }
        this.objs[id] = t;
        return t;
      }
      case 7:
        return this.ext(e[1]);
      case 8: {
        const v = this.st.get(e[1]);
        if (v === undefined) this.note('missing table ' + e[1]);
        return v ?? null;
      }
      case 9: {
        if (typeof hint === 'function' && typeof hint.setState === 'function') {
          hint.setState(e[1]);
          return hint;
        }
        const f = mulberry32(1);
        f.setState(e[1]);
        return f;
      }
      case 10:
        return hint;
      case 11:
        return e[1] === 0 ? NaN : e[1] === 1 ? Infinity : -Infinity;
      case 12:
        return undefined;
      case 13:
        return new Date(e[1]);
      case 16: {
        // a shell now, its body later
        const tag = e[2];
        let t;
        if (tag === 1) t = [];
        else if (tag === 4) t = new Map();
        else if (tag === 5) t = new Set();
        else if (tag === 2) t = {};
        else if (tag === 15) t = Object.create(null);
        else {
          const C = CLASSES[e[3]];
          t = C ? Object.create(C.prototype) : {};
          if (C) this.instances.push(t);
        }
        this.objs[e[1]] = t;
        this.n = Math.max(this.n, e[1] + 1);
        return t;
      }
    }
    this.note('bad tag ' + e[0]);
    return null;
  }

  // Ids a body would have used (an unknown class): read and dropped.
  skipIds(e, from) {
    const sink = {};
    for (let i = from; i < e.length; i++) this.dec(e[i], undefined);
    return sink;
  }

  // Pour a body into its object.
  fill(e, t) {
    switch (e[0]) {
      case 1: {
        const n = e.length - 1;
        const old = t.length ? t.slice() : null;
        const vals = new Array(n);
        for (let i = 0; i < n; i++) vals[i] = this.dec(e[i + 1], old ? old[i] : undefined);
        t.length = n;
        for (let i = 0; i < n; i++) t[i] = vals[i];
        return;
      }
      case 2:
      case 15:
      case 3: {
        const off = e[0] === 3 ? 3 : 2;
        const keys = this.shapes[e[off - 1]];
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          t[k] = this.dec(e[off + i], t[k]);
        }
        return;
      }
      case 4: {
        const ent = [];
        for (let i = 1; i < e.length; i += 2) {
          const k = this.dec(e[i], undefined);
          const h = k !== null && typeof k === 'object' ? undefined : t.get(k);
          ent.push(k, this.dec(e[i + 1], h));
        }
        t.clear();
        for (let i = 0; i < ent.length; i += 2) t.set(ent[i], ent[i + 1]);
        return;
      }
      case 5: {
        const vals = [];
        for (let i = 1; i < e.length; i++) vals.push(this.dec(e[i], undefined));
        t.clear();
        for (const v of vals) t.add(v);
        return;
      }
    }
  }

  // After every root: version counters move on (so every renderer and cache
  // that compares them rebuilds) and objects with an onLoad() hook settle.
  finish() {
    const seen = new Set();
    for (const t of this.instances) {
      if (!t || seen.has(t)) continue;
      seen.add(t);
      for (const k of Object.keys(t)) if (/version$/i.test(k) && typeof t[k] === 'number') t[k]++;
    }
    for (const t of seen) {
      try {
        t.onLoad?.(this.game);
      } catch (err) {
        console.error('[save] onLoad', err);
      }
    }
  }
}
