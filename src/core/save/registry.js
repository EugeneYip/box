import * as THREE from 'three';
import { Random } from '../Random.js';
import { World } from '../../world/World.js';
import { SeaIce } from '../../world/seaIce.js';
import { Ages } from '../ages.js';
import { Civilization } from '../../sim/civ/Civilization.js';
import { Units } from '../../sim/units/Units.js';
import { VillageHerds } from '../../sim/units/herds.js';
import { Fleet } from '../../sim/fleet/Fleet.js';
import { WaterNav } from '../../sim/fleet/nav.js';
import { FloraSim } from '../../sim/flora/FloraSim.js';
import { Disasters } from '../../sim/disasters/Disasters.js';
import { FireSim } from '../../sim/disasters/FireSim.js';
import { LavaSim } from '../../sim/disasters/LavaSim.js';
import { PlagueSim } from '../../sim/disasters/Plague.js';
import { Calamities } from '../../sim/disasters/Calamities.js';
import { Weather } from '../../render/atmosphere/Weather.js';

// Save format registries (src/core/save/serializer.js).
//
// CLASSES: every class whose instances live in the simulation state, under a
// stable name (the build minifies class names). A saved instance comes back
// with its prototype; an instance of a class that is not listed here is
// saved as null (a render-side or runtime-only object, such as a street
// car's picking handle, which its owner makes again when it is needed).
// Systems that exist in a fresh game (game.civ, game.fleet.nav, ...) are not
// rebuilt from this list: the saved fields are poured into the live object.
export const CLASSES = {
  Random,
  World,
  SeaIce,
  Ages,
  Civilization,
  Units,
  VillageHerds,
  Fleet,
  WaterNav,
  FloraSim,
  Disasters,
  FireSim,
  LavaSim,
  PlagueSim,
  Calamities,
  Weather,
  // plain math values that can sit in the simulation's data
  Vector2: THREE.Vector2,
  Vector3: THREE.Vector3,
  Vector4: THREE.Vector4,
  Color: THREE.Color,
  Quaternion: THREE.Quaternion,
  Euler: THREE.Euler,
  Matrix3: THREE.Matrix3,
  Matrix4: THREE.Matrix4,
  Box2: THREE.Box2,
  Box3: THREE.Box3,
};

let _classIds = null;
export function classIds() {
  if (!_classIds) {
    _classIds = new Map();
    for (const [name, C] of Object.entries(CLASSES)) _classIds.set(C, name);
  }
  return _classIds;
}

// STATICS: the module-level tables the simulation points into (building
// types, technologies, species, cultures, real places...). A reference into
// one is saved as its path ("sim/civ/tech.js#TECHS/3") and comes back as the
// same object of the new page's module, so identity checks keep working and
// the tables are never copied into a save. The modules are found by
// import.meta.glob, so tables added later are covered without a list here.
const MODS = import.meta.glob(['../../sim/**/*.js', '../../world/**/*.js', '../ages.js', '../laws.js', '../scale.js', '../time.js', '../params.js'], { eager: true });
const MAX_DEPTH = 6;

let _statics = null;
export function statics() {
  if (_statics) return _statics;
  const byObj = new Map();
  const byPath = new Map();
  const visit = (v, path, depth) => {
    if (!v || typeof v !== 'object' || byObj.has(v)) return;
    byObj.set(v, path);
    byPath.set(path, v);
    if (depth >= MAX_DEPTH || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) if (v[i] && typeof v[i] === 'object') visit(v[i], path + '/' + i, depth + 1);
      return;
    }
    if (v instanceof Map) {
      for (const [k, x] of v) if ((typeof k === 'string' || typeof k === 'number') && x && typeof x === 'object') visit(x, path + '/{' + k, depth + 1);
      return;
    }
    if (v instanceof Set) return;
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null && proto !== Array.prototype) return; // a class instance: kept, not entered
    for (const k of Object.keys(v)) {
      const x = v[k];
      if (x && typeof x === 'object') visit(x, path + '/' + k, depth + 1);
    }
  };
  for (const key of Object.keys(MODS).sort()) {
    const ns = MODS[key];
    const mod = key.replace(/^(\.\.\/)+/, '');
    for (const name of Object.keys(ns).sort()) {
      let v;
      try {
        v = ns[name];
      } catch {
        continue; // (not yet initialised)
      }
      if (v && typeof v === 'object') visit(v, mod + '#' + name, 0);
    }
  }
  _statics = { byObj, byPath };
  return _statics;
}
