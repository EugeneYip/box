import { uiIcon } from './icons.js';
import { el, esc, safe, hexCss, fmtNum, clamp } from './dom.js';
import { PRESET_NAMES } from './TopBar.js';
import { SLOT_LABELS } from './Toolbar.js';
import { LAWS, LAW_CATEGORIES, lawDef, lawShown } from '../core/laws.js';
import { agesPanel } from './Ages.js';
import { techPanel } from './TechPanel.js';
import { savePanel } from './SavePanel.js';
import { eraNames, traitDef } from './depth.js';
import { WORLD_SIZES, EARTH_DEFAULT_SIZE, isWidePreset, worldDims, sizeForPreset, earthChoices, earthChoice, earthLabel } from '../core/params.js';
import { earthRegion } from '../world/data/regions.js';
import { realmsFor } from '../sim/civ/places/index.js';
import { WORLD_PRESET_IDS } from '../world/worldgen.js';
import { regionThumb } from './regionThumbs.js';

const SIZE_NOTES = {
  128: 'Quick and intimate. Lightest on phones.',
  192: 'Cosy. The default on phones and tablets.',
  256: 'The classic balance of land and sea.',
  384: 'Room for many rival realms.',
  512: 'Epic scale. Best on desktop.',
};
// World Map choices (keyed by id): the whole Earth at three sizes, then the regional maps
const EARTH_SIZE_NOTES = {
  large: 'Large: 512 × 256 tiles. Lighter, and quicker to fill.',
  huge: 'Huge: 768 × 384 tiles. A lighter whole Earth.',
  vast: 'Vast: 1024 × 512 tiles. The recommended World Map. Desktop only.',
  'great-east-asia': 'East and Southeast Asia, from Japan to Java.',
  'asia-mainland': 'The East Asian mainland: China, Mongolia and Korea.',
  japan: 'The Japanese archipelago.',
  taiwan: 'Taiwan, Penghu, Kinmen, Matsu, Green Island and Orchid Island.',
  europe: 'Iceland to the Urals, Scandinavia to the North African coast.',
  'north-america': 'Alaska and Canada to Panama and the Caribbean.',
};
function earthNote(z) {
  const r = z.region ? earthRegion(z.region) : null;
  if (!r) return EARTH_SIZE_NOTES[z.id] || `${z.w} × ${z.h} tiles`;
  const km = r.km >= 2 ? Math.round(r.km) : r.km.toFixed(1);
  return `${z.name}: ${EARTH_SIZE_NOTES[z.id] || ''} ${z.w} × ${z.h} tiles, about ${km} km each. Desktop only.`;
}
// The starting-village count Civ picks when none is given (Civilization budgets():
// 3 x (area / 256²)^0.7). The World Map counts habitable land only: its ratio
// is read from the current World Map when there is one, else about 0.83 of the rectangle.
// World Map worlds start with real countries at their capitals and largest
// cities instead (src/sim/civ/realms.js seedRealRealms): at most
// max(realms, min(0.75 x the village budget, 26 x scale)) villages, where
// scale is 1 on Vast and the regional maps; fewer when a region has fewer
// places that land on this map.
export function autoStartVillages(game, size, preset, region = null) {
  const d = worldDims(size, preset, region);
  let area = d.w * d.h;
  if (isWidePreset(preset)) {
    const W = game?.world;
    const meta = W?.meta;
    const k = meta?.budgetArea && W.w && W.h && isWidePreset(meta.preset || game?.params?.preset) ? meta.budgetArea / (W.w * W.h) : 0.83;
    area *= k;
    const a = area / 65536;
    const humans = Math.min(900, Math.round(850 * Math.pow(a, 0.04)));
    const villages = Math.round(Math.min(30 * Math.pow(a, 0.55), humans / 26));
    const s = Math.sqrt((d.w * d.h) / (1024 * 512));
    return Math.max(Math.max(4, Math.round(20 * s)), Math.round(Math.min(0.75 * villages, 26 * s)));
  }
  return Math.max(1, Math.round(3 * Math.pow(area / 65536, 0.7)));
}
// About how many villages a World Map starts with when the map picks the count
// itself: the usual capitals and largest cities above, plus the cities that
// must exist at the start (docs/REGIONS.md section 4) and the realms seated
// only for them. A sketch of seedRealRealms that assumes every place finds
// room (the map may seat one or two fewer); { usual, must, total }.
export function realStartVillages(game, size, preset, region = null) {
  const usual = autoStartVillages(game, size, preset, region);
  const data = isWidePreset(preset) ? realmsFor(region || 'world') : null;
  if (!data?.length) return { usual, must: 0, total: usual };
  const d = worldDims(size, preset, region);
  const maxRealms = Math.max(4, Math.round(20 * Math.sqrt((d.w * d.h) / (1024 * 512))));
  const R = region ? earthRegion(region) : null;
  const inside = (c) => !R || (c.lon >= R.lonMin && c.lon <= R.lonMax && c.lat >= R.latMin && c.lat <= R.latMax);
  const seated = [];
  let regular = 0;
  for (const r of data) {
    if (r.seed === false) continue;
    const full = regular >= maxRealms || regular >= usual;
    if (full && !r.must?.length) continue;
    const seat = (r.edge ? [r.capital, ...r.cities] : [r.capital]).find(inside);
    if (!seat) continue;
    seated.push({ r, seat, next: 0, given: 0, extra: full, weight: 1 / (1 + 0.35 * Math.max(0, seated.length - 1)) });
    if (!full) regular++;
  }
  const must = new Set();
  for (const e of seated)
    for (const n of e.r.must || []) {
      const c = n === e.r.capital.name ? e.r.capital : e.r.cities.find((p) => p.name === n);
      if (n !== e.seat.name && c && inside(c)) must.add(`${e.r.name}|${n}`);
    }
  // the largest cities, shared out by rank; a city that must exist anyway
  // counts as one of them (a realm's old seat never does)
  let villages = regular,
    counted = 0;
  while (villages < usual) {
    let best = null,
      bs = -1;
    for (const e of seated) if (!e.done && !e.extra && e.weight / (1 + e.given) > bs) (bs = e.weight / (1 + e.given)), (best = e);
    if (!best) break;
    let ok = false;
    while (best.next < best.r.cities.length) {
      const c = best.r.cities[best.next++];
      if (c === best.seat || !inside(c)) continue;
      const key = `${best.r.name}|${c.name}`;
      if (must.has(key) && c.name === best.r.oldSeat) continue;
      if (must.has(key)) counted++;
      ok = true;
      best.given++;
      villages++;
      break;
    }
    if (!ok) best.done = true;
  }
  const extra = seated.filter((e) => e.extra).length;
  return { usual, must: must.size - counted + extra, total: villages + extra + must.size - counted };
}
// Remember a reload's purpose so the boot splash can name it and pace its bar.
export function bootNote(label) {
  try {
    sessionStorage.setItem('worldseed.boot', JSON.stringify({ label, t: Date.now() }));
  } catch {
    /* private mode: the splash shows its default */
  }
}
const LAW_ICON = {
  harmony: 'alliance',
  diplomacy: 'make-peace',
  civilization: 'found-kingdom',
  creatures: 'spawn-human',
  beasts: 'spawn-wolf',
  spawning: 'sparkle',
  trees: 'plant-tree',
  plants: 'plant-flowers',
  fungi: 'plant-mushroom',
  biomes: 'paint-grass',
  weather: 'weather-rain',
  calamities: 'fire',
  ages: 'eclipse',
  world: 'globe',
  others: 'settings',
  peoples: 'banner',
  life: 'paw',
  nature: 'tree',
  sky: 'sun',
  calamity: 'disaster',
};
// a per-law icon from its key / label
const LAW_KEY_ICON = [
  [/rebel|unrest|secession|breakaway/, 'rebellion'],
  [/war|army|armies|soldier|conquest/, 'declare-war'],
  [/peace|diplomacy|allian|treaty/, 'make-peace'],
  [/migrat|wander/, 'migrate'],
  [/loyal|harmony/, 'alliance'],
  [/tech|research|knowledge|learn/, 'chronicle'],
  [/expansion|settler|colon/, 'found-village'],
  [/growth|birth|fertil/, 'fertility'],
  [/build|construct/, 'build'],
  [/trade|gold|market|tax/, 'gold'],
  [/hunger|famine|food/, 'plant-wheat'],
  [/aging|old age|lifespan/, 'time-skip'],
  [/trait|inherit|mutation/, 'sparkle'],
  [/equip|item|forge|smith/, 'sword'],
  [/experience|xp|level|hero|fame/, 'crown'],
  [/predator|wolf|hunt/, 'spawn-wolf'],
  [/monster|beast|wyrm|golem/, 'spawn-dragon'],
  [/wildlife|animal|herd|breed/, 'spawn-deer'],
  [/fish|sea life/, 'spawn-fish'],
  [/bird/, 'spawn-bird'],
  [/fung|mushroom/, 'plant-mushroom'],
  [/tree|forest|wood/, 'plant-tree'],
  [/flower|grass|plant|crop|bush|meadow/, 'plant-flowers'],
  [/frost|snow|ice|freeze|cold/, 'weather-snow'],
  [/desert|dry|drought|sand/, 'paint-desert'],
  [/swamp|marsh|wet/, 'paint-swamp'],
  [/lightning/, 'lightning'],
  [/lava|volcan|erupt/, 'lava'],
  [/plague|contag|sick|disease/, 'plague'],
  [/fire|burn|flame/, 'fire'],
  [/quake|calamit|disaster|meteor|tornado/, 'earthquake'],
  [/season/, 'clear-flora'],
  [/day|night|sun|time/, 'day'],
  [/weather|rain|storm|cloud/, 'weather-rain'],
  [/age/, 'eclipse'],
  [/chronicle|event|minor|notice/, 'chronicle'],
  [/biome|land|soil|terrain|erosion/, 'paint-grass'],
];
// explicit icons: distinct within every category
const LAW_ICON_BY_KEY = {
  // one icon per law across the whole panel (no two laws share a picture)
  civRebellions: 'rebellion',
  harmonySecession: 'banner',
  harmonyMigration: 'migrate',
  harmonyUnrest: 'bad',
  harmonyLoyalty: 'crown',
  civWars: 'declare-war',
  civDiplomacy: 'alliance',
  diploPeace: 'make-peace',
  diploCultureFriction: 'trade',
  diploWarlike: 'sword',
  fleetNaval: 'naval-war',
  civExpansion: 'found-village',
  civNewKingdoms: 'found-kingdom',
  civGrowth: 'fertility',
  civTechnology: 'lamp',
  civTechSpeed: 'time-skip',
  civEraCap: 'compass',
  civRoads: 'road',
  civWalls: 'wall',
  fleetSailing: 'ship',
  fleetColonize: 'island',
  lifeHunger: 'plant-wheat',
  lifeAging: 'wither',
  lifeLifespan: 'heal',
  lifeTraits: 'sparkle',
  lifeInheritance: 'spawn-human',
  lifeExperience: 'star',
  lifeEquipment: 'shield',
  lifePredators: 'spawn-wolf',
  beastsHuntPeople: 'spawn-bear',
  beastsMonsters: 'spawn-dragon',
  beastsFerocity: 'frenzy',
  lifeWildlife: 'spawn-deer',
  spawnWanderers: 'wander',
  spawnAmbient: 'spawn-fish',
  spawnRate: 'population',
  treesSpread: 'plant-forest',
  treesGrowSpeed: 'grow',
  treesDensity: 'plant-pine',
  natureGrowth: 'plant-grass',
  plantsSpread: 'plant-flowers',
  plantsCrops: 'bountiful-harvest',
  fungiSpread: 'plant-mushroom',
  fungiGlow: 'aurora',
  natureRegrowth: 'bloom',
  biomeShift: 'paint-grass',
  biomeFrost: 'paint-snow',
  skyDayNight: 'night',
  skyDaySpeed: 'daylen',
  weatherSeasons: 'clear-flora',
  weatherSeasonLength: 'leaf',
  skyWeather: 'weather-rain',
  weatherStorms: 'weather-storm',
  calamityNatural: 'earthquake',
  calamityFrequency: 'meteor-shower',
  calamityPlague: 'plague',
  calamityLightning: 'lightning',
  natureFireSpread: 'fire',
  natureLavaFlow: 'lava',
  ageCycle: 'eclipse',
  ageLength: 'hourglass',
  ageIntensity: 'sun',
  miscRuins: 'raze',
  miscMinorEvents: 'chronicle',
};
const lawIcon = (def) => {
  if (LAW_ICON_BY_KEY[def.key]) return LAW_ICON_BY_KEY[def.key];
  const hay = `${def.key} ${def.label}`.toLowerCase();
  return (LAW_KEY_ICON.find(([re]) => re.test(hay)) || [null, LAW_ICON[def.category] || 'settings'])[1];
};
const fmtLaw = (def, v) => (def.type === 'bool' ? (v ? 'On' : 'Off') : def.labels ? def.labels[Math.round(+v)] ?? String(v) : `×${(+v).toFixed(2).replace(/0$/, '').replace(/\.0$/, '')}`);

// ---------------------------------------------------------------- shared bits
export const PRESETS = [
  { id: 'continent', name: 'Continent', blurb: 'One great land, ringed by isles' },
  { id: 'pangaea', name: 'Pangaea', blurb: 'A single vast supercontinent' },
  { id: 'archipelago', name: 'Archipelago', blurb: 'Chains of scattered islands' },
  { id: 'islands', name: 'Islands', blurb: 'A few lonely island realms' },
  { id: 'earth', name: 'World Map', blurb: 'Our planet, whole or by region', size: EARTH_DEFAULT_SIZE },
].filter((p) => WORLD_PRESET_IDS.includes(p.id)); // hide presets the generator cannot build yet
const LAND = {
  continent:
    '<path d="M18 12c6-5 17-6 26-3 8 3 13 2 17 7 4 6 1 12-3 16-5 5-13 4-19 7-7 3-14 1-18-4-5-6-9-15-3-23z"/><path d="M8 38c2-2 5-2 6 0s-1 4-3 4-4-2-3-4zM63 8c2-1 4 0 4 2s-2 3-4 2-1-3 0-4z"/>',
  pangaea:
    '<path d="M9 14c4-7 15-9 24-7 6 1 10-2 17-1 10 2 15 8 14 16-1 6-6 9-6 14 0 5-6 7-12 6-6-1-9 3-16 2-8-1-11-5-15-9-6-6-10-13-6-21z"/>',
  archipelago:
    '<path d="M8 33c2-3 6-3 8-1s0 5-3 5-6-1-5-4zM19 25c2-3 6-3 7 0 1 2-1 5-4 4-2 0-4-2-3-4zM29 31c1-2 4-3 6-1 2 1 1 4-1 5-3 1-6-1-5-4zM35 19c2-3 7-3 8 0 1 2-2 5-5 4s-4-2-3-4zM46 25c2-2 5-2 6 0 1 3-2 5-4 5s-3-3-2-5zM52 13c2-3 6-2 7 0 1 3-2 5-4 5s-4-2-3-5zM61 22c2-1 4 0 4 2s-2 3-4 3-2-3 0-5z"/>',
  islands:
    '<path d="M9 15c3-5 10-6 13-2 3 3 1 9-3 10-5 2-12-2-10-8zM42 9c4-3 11-2 13 2s-1 9-6 9-10-6-7-11zM14 34c3-4 9-4 12-1 3 4 0 8-5 8-4 0-9-3-7-7zM46 31c3-3 9-3 12 0 3 4 1 9-4 9-6 1-11-4-8-9z"/>',
  // Pacific-centred: Asia and Australia on the left, the Americas on the right
  earth:
    '<path d="M2 9c4-3 11-3 15 0 2 2 1 5-1 6l-4 3c-2 1-3 4-6 4-3 0-5-3-4-6zM9 24c2-1 4 0 4 2-1 2-3 2-4 1zM10 31c3-2 8-2 10 1 1 2-2 4-5 4-3 0-6-2-5-5zM44 6c5-2 13-1 16 3 2 3-1 6-4 7-2 1-3 3-5 4-2 1-4 0-5-2-2-2-4-4-3-7 0-2 0-4 1-5zM54 25c3 0 5 2 5 5 0 4-2 8-4 11-1 1-3 1-3-1-1-3-2-6-2-9 0-3 2-6 4-6zM66 8c2-1 4 0 4 2-1 3-3 2-4 1z"/>',
};
export function presetThumb(id) {
  return `<svg class="ws-thumb" viewBox="0 0 72 48" aria-hidden="true">
    <defs><radialGradient id="wst-${id}" cx=".5" cy=".45" r=".75"><stop offset="0" stop-color="#2f8fb8"/><stop offset="1" stop-color="#123e66"/></radialGradient></defs>
    <rect width="72" height="48" rx="6" fill="url(#wst-${id})"/>
    <g fill="#e6d29a" stroke="#e6d29a" stroke-width="2.2" stroke-linejoin="round">${LAND[id] || LAND.continent}</g>
    <g fill="#5ea84a">${LAND[id] || LAND.continent}</g>
    <rect width="72" height="48" rx="6" fill="none" stroke="rgba(255,240,200,.18)"/>
  </svg>`;
}

function toggleRow(label, desc, value, onChange) {
  const input = el('input', { type: 'checkbox', class: 'ws-switch__in', role: 'switch' });
  input.checked = !!value;
  input.addEventListener('change', () => onChange(input.checked));
  return el(
    'label',
    { class: 'ws-row' },
    el('span', { class: 'ws-row__txt' }, el('span', { class: 'ws-row__label', text: label }), desc ? el('span', { class: 'ws-row__desc', text: desc }) : null),
    el('span', { class: 'ws-switch' }, input, el('span', { class: 'ws-switch__track' }, el('span', { class: 'ws-switch__knob' }))),
  );
}
function segRow(label, desc, options, value, onChange) {
  const seg = el('div', { class: 'ws-pills', role: 'radiogroup', 'aria-label': label });
  for (const o of options) {
    const b = el('button', {
      class: 'ws-pill' + (o.id === value ? ' is-on' : ''),
      type: 'button',
      role: 'radio',
      'aria-checked': o.id === value ? 'true' : 'false',
      text: o.name,
      onclick: () => {
        seg.querySelectorAll('.ws-pill').forEach((x) => {
          x.classList.toggle('is-on', x === b);
          x.setAttribute('aria-checked', x === b ? 'true' : 'false');
        });
        onChange(o.id);
      },
    });
    seg.append(b);
  }
  return el('div', { class: 'ws-row ws-row--stack' }, el('span', { class: 'ws-row__txt' }, el('span', { class: 'ws-row__label', text: label }), desc ? el('span', { class: 'ws-row__desc', text: desc }) : null), seg);
}
function rangeRow(label, min, max, step, value, fmt, onChange) {
  const out = el('output', { class: 'ws-row__val', text: fmt(value) });
  const r = el('input', { type: 'range', class: 'ws-range', min, max, step, value });
  const paint = () => r.style.setProperty('--p', ((r.value - min) / (max - min)) * 100 + '%');
  paint();
  r.addEventListener('input', () => {
    paint();
    out.textContent = fmt(+r.value);
    onChange(+r.value);
  });
  return el('div', { class: 'ws-row' }, el('span', { class: 'ws-row__txt' }, el('span', { class: 'ws-row__label', text: label })), el('span', { class: 'ws-row__ctl' }, r, out));
}
const section = (title, ...rows) => el('section', { class: 'ws-sect' }, el('h4', { class: 'ws-sect__h', text: title }), ...rows);

// ---------------------------------------------------------------- modal manager
export class Modals {
  constructor(ui) {
    this.ui = ui;
    this.game = ui.game;
    this.current = null;
    this.layer = el('div', { class: 'ws-modals' });
    this.scrim = el('div', { class: 'ws-scrim', onclick: () => this.close() });
    this.layer.append(this.scrim);
  }

  toggle(name) {
    if (this.current === name) this.close();
    else this.open(name);
  }

  open(name, opts = {}) {
    this.lawBack = name === 'laws' ? opts.back || null : this.lawBack;
    if (name === 'tech') this.techKingdom = opts.kingdom ?? this.techKingdom;
    const build = {
      settings: () => this.settings(),
      newworld: () => this.newWorld(),
      help: () => this.help(),
      laws: () => this.laws(),
      ages: () => agesPanel(this.ui),
      tech: () => techPanel(this.ui, this.techKingdom),
      saves: () => savePanel(this.ui),
    }[name];
    if (!build) return;
    if (this.card) this.card.remove();
    this.current = name;
    const { title, icon, body, foot, wide } = build();
    const card = el(
      'div',
      { class: `ws-modal ws-glass ws-orn${wide ? ' is-wide' : ''}${wide === 'xl' ? ' is-xl' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      el(
        'header',
        { class: 'ws-modal__head' },
        el('span', { class: 'ws-modal__ico', html: uiIcon(icon) }),
        el('h2', { class: 'ws-modal__title', text: title }),
        el('button', { class: 'ws-iconbtn ws-iconbtn--sm', type: 'button', 'aria-label': 'Close (Esc)', html: uiIcon('close'), onclick: () => this.close() }),
      ),
      el('div', { class: 'ws-modal__body' }, body),
      foot ? el('footer', { class: 'ws-modal__foot' }, foot) : null,
    );
    this.card = card;
    this.layer.append(card);
    // a body taller than the dialog fades at the bottom until scrolled to the end
    const mb = card.querySelector('.ws-modal__body');
    const more = () => mb.classList.toggle('is-more', mb.scrollHeight - mb.scrollTop - mb.clientHeight > 4);
    mb.addEventListener('scroll', more, { passive: true });
    requestAnimationFrame(more);
    this.ui.root.classList.add('has-modal');
    requestAnimationFrame(() => card.classList.add('is-open'));
    this.layer.classList.add('is-open');
    this.game.audio?.play?.('ui-open', { volume: 0.5 });
    const first = card.querySelector('[autofocus]');
    if (first) setTimeout(() => first.focus(), 60);
  }

  close() {
    if (!this.current) return;
    const card = this.card;
    this.ui.popover?.hide?.(); // no tip outlives its dialog
    this.current = null;
    this.card = null;
    this.layer.classList.remove('is-open');
    this.ui.root.classList.remove('has-modal');
    if (card) {
      card.classList.remove('is-open');
      card.classList.add('is-closing');
      setTimeout(() => card.remove(), 260);
    }
  }

  // ---- settings
  settings() {
    const g = this.game;
    const ui = this.ui;
    const prefs = ui.prefs;
    const q = g.pipeline?.quality || 'high';
    const canQ = typeof g.pipeline?.setQuality === 'function';
    const body = el(
      'div',
      { class: 'ws-settings' },
      // (round 45) the saved worlds first
      g.saves
        ? section(
            'Saved worlds',
            el(
              'div',
              { class: 'ws-row' },
              el('span', { class: 'ws-row__txt' }, el('span', { class: 'ws-row__label', text: 'Save & Load' }), el('span', { class: 'ws-row__desc', text: ui.root.classList.contains('is-touch') ? 'Three slots and an autosave every 5 minutes' : 'Three slots and an autosave every 5 minutes · Ctrl+S saves' })),
              el('button', { class: 'ws-btn ws-btn--sm', type: 'button', onclick: () => this.open('saves'), html: `${uiIcon('save-world')}<span>Open</span>` }),
            ),
          )
        : null,
      section(
        'Graphics',
        segRow(
          'Render quality',
          canQ ? 'Shadows, ambient occlusion and resolution' : 'Saved — the renderer applies it on next launch',
          [
            { id: 'low', name: 'Low' },
            { id: 'medium', name: 'Medium' },
            { id: 'high', name: 'High' },
            { id: 'ultra', name: 'Ultra' },
          ],
          q,
          (v) => {
            safe(() => g.pipeline.setQuality?.(v), null, 'setQuality');
            ui.savePrefs({ quality: v });
          },
        ),
        toggleRow('Frosted glass', 'Blur the world behind panels', ui.blurOn(), (v) => {
          ui.savePrefs({ blur: v });
          ui.applyPrefs();
        }),
        toggleRow('Power saver', 'Smoother battery life: 30 fps, lighter effects', !!g.settings?.powerSaver, (v) => {
          safe(() => g.setPowerSaver?.(v), null, 'setPowerSaver');
          ui.savePrefs({ powerSaver: v });
        }),
        segRow(
          'Frame rate cap',
          'Limit how often the world is drawn',
          [
            { id: 0, name: 'Off' },
            { id: 30, name: '30 fps' },
            { id: 60, name: '60 fps' },
          ],
          g.settings?.fpsCap || 0,
          (v) => {
            if (g.settings) g.settings.fpsCap = v;
            ui.savePrefs({ fpsCap: v });
          },
        ),
      ),
      section(
        'World',
        el(
          'div',
          { class: 'ws-row' },
          el('span', { class: 'ws-row__txt' }, el('span', { class: 'ws-row__label', text: 'World Laws' }), el('span', { class: 'ws-row__desc', text: `Wars, wildlife, disasters, day length… ${this.lawsChanged() ? `(${this.lawsChanged()} changed)` : ''}` })),
          el('button', { class: 'ws-btn ws-btn--sm', type: 'button', onclick: () => this.open('laws', { back: 'settings' }), html: `${uiIcon('trade')}<span>Open</span>` }),
        ),
      ),
      section(
        'Sound',
        rangeRow('Master volume', 0, 100, 1, Math.round((g.audio?.volume ?? 0.8) * 100), (v) => `${v}%`, (v) => {
          safe(() => g.audio?.setVolume?.(v / 100), null, 'setVolume');
          ui.savePrefs({ volume: v / 100 });
        }),
        ...['music', 'ambience', 'sfx'].map((bus) =>
          rangeRow(
            { music: 'Music', ambience: 'Ambience', sfx: 'Effects' }[bus],
            0,
            100,
            1,
            Math.round((safe(() => g.audio?.getBusVolume?.(bus), null) ?? prefs.buses?.[bus] ?? 1) * 100),
            (v) => `${v}%`,
            (v) => {
              safe(() => g.audio?.setBusVolume?.(bus, v / 100), null, 'setBusVolume');
              ui.savePrefs({ buses: { ...(ui.prefs.buses || {}), [bus]: v / 100 } });
            },
          ),
        ),
        toggleRow('Mute all sound', null, !!g.audio?.muted, (v) => {
          safe(() => g.audio?.setMuted?.(v), null, 'setMuted');
          ui.savePrefs({ muted: v });
        }),
      ),
      section(
        'Interface',
        toggleRow('Show minimap', 'Overview (M) frames the whole world instead', prefs.minimap === true, (v) => {
          ui.savePrefs({ minimap: v });
          ui.applyPrefs();
        }),
        toggleRow('Show chronicle', 'World events in the top-left corner', prefs.feed !== false, (v) => {
          ui.savePrefs({ feed: v });
          ui.applyPrefs();
        }),
      ),
    );
    return { title: 'Settings', icon: 'settings', body };
  }

  // ---- new world
  newWorld() {
    const g = this.game;
    const explicitCivs = !!g.params.raw?.has?.('civs');
    const state =
      this.nwState && this.reopenNW
        ? this.nwState
        : { seed: String(g.params.seed), preset: g.params.preset || 'continent', civs: clamp(g.params.civs ?? 3, 0, 12), civsSet: explicitCivs, size: isWidePreset(g.params.preset) ? g.params.size : g.world.w, earth: earthChoice(g.params.size, g.params.region)?.id || null };
    this.reopenNW = false;
    if (state.wrap == null) state.wrap = g.laws?.worldWrap !== false; // Round world (whole Earth)
    // (round 43: no focus in the field on a touch device, where the phone's
    // keyboard would rise over half the dialog as it opened)
    const seedIn = el('input', { class: 'ws-input', type: 'text', inputmode: 'numeric', value: state.seed, 'aria-label': 'World seed', autofocus: !this.ui.root.classList.contains('is-touch'), spellcheck: 'false' });
    seedIn.addEventListener('input', () => (state.seed = seedIn.value));
    seedIn.addEventListener('keydown', (e) => e.key === 'Enter' && create());
    const dice = el('button', {
      class: 'ws-iconbtn',
      type: 'button',
      'aria-label': 'Random seed',
      'data-tip': 'Random seed',
      html: uiIcon('dice'),
      onclick: () => {
        state.seed = String(Math.floor(Math.random() * 1e9));
        seedIn.value = state.seed;
        dice.classList.remove('is-roll');
        void dice.offsetWidth;
        dice.classList.add('is-roll');
      },
    });
    const cards = el('div', { class: 'ws-presets', role: 'radiogroup', 'aria-label': 'Landmass' });
    for (const p of PRESETS) {
      const c = el(
        'button',
        {
          class: 'ws-preset' + (p.id === state.preset ? ' is-on' : ''),
          type: 'button',
          role: 'radio',
          'aria-checked': p.id === state.preset ? 'true' : 'false',
          onclick: () => {
            const from = state.preset;
            state.preset = p.id;
            cards.querySelectorAll('.ws-preset').forEach((x) => {
              x.classList.toggle('is-on', x === c);
              x.setAttribute('aria-checked', x === c ? 'true' : 'false');
            });
            // the World Map has its own 2:1 sizes: swap the size cards, mapping the
            // size the same way the game does (Huge World Map <-> Huge square)
            if (isWidePreset(from) !== isWidePreset(p.id)) {
              const size = sizeForPreset(state.size, from, p.id);
              buildSizes(isWidePreset(p.id) ? earthChoice(size)?.id : size);
            } else syncCivs();
          },
        },
        el('span', { class: 'ws-preset__thumb', html: presetThumb(p.id) }),
        el('span', { class: 'ws-preset__name', text: p.name }),
        el('span', { class: 'ws-preset__blurb', text: p.blurb }),
      );
      cards.append(c);
    }
    // Starting villages: the size's own count ("auto") until the player moves the slider
    const civOut = el('output', { class: 'ws-row__val' });
    const civ = el('input', { type: 'range', class: 'ws-range', min: 0, max: 8, step: 1, 'aria-label': 'Starting villages' });
    const civAuto = el('button', { class: 'ws-civauto', type: 'button', 'data-tip': 'Back to the count this size starts with', text: 'Auto' });
    const earthZ = () => earthChoices().find((z) => z.id === state.earth) || earthChoice(EARTH_DEFAULT_SIZE);
    const syncCivs = () => {
      const ez = isWidePreset(state.preset) ? earthZ() : null;
      // (World Map worlds: the real countries and cities, with the cities that
      // must exist at the start on top of the usual ones: about 47 on Vast, not 26)
      const real = isWidePreset(state.preset);
      const est = realStartVillages(g, ez ? ez.size : state.size, state.preset, ez?.region);
      const auto = real ? est.total : est.usual;
      const max = Math.max(8, auto, state.civsSet ? state.civs : 0);
      civ.max = max;
      const v = state.civsSet ? state.civs : auto;
      civ.value = v;
      civ.style.setProperty('--p', (v / max) * 100 + '%');
      civOut.textContent = real && !state.civsSet ? `~${v}` : String(v);
      civAuto.classList.toggle('is-on', !state.civsSet);
      civAuto.disabled = !state.civsSet;
      civAuto.textContent = real ? 'Auto (real places)' : 'Auto';
      const realTip = `About ${auto} villages: ${est.usual} capitals and largest cities${est.must > 0 ? `, and ${est.must} more cities that must exist at the start` : ''}`;
      // (the pill has its own line under the slider, hud7.css, so neither label takes the slider's room)
      civAuto.dataset.tip = real ? (state.civsSet ? `Back to the real countries and cities. ${realTip}` : realTip) : 'Back to the count this size starts with';
      civOut.title = real && !state.civsSet ? realTip : '';
      civAuto.setAttribute('aria-label', state.civsSet ? `Use the automatic count (${real ? 'real places, about ' : ''}${auto})` : real ? `Real countries and cities. ${realTip}` : 'Automatic count for this size');
    };
    civ.addEventListener('input', () => {
      state.civs = +civ.value;
      state.civsSet = true;
      syncCivs();
    });
    civAuto.addEventListener('click', () => {
      state.civsSet = false;
      syncCivs();
    });
    const sizeNote = el('span', { class: 'ws-row__desc ws-size__note' });
    // Round world (docs/ROUND-WORLD.md): the whole-Earth sizes only
    const wrapRow = toggleRow('Round world', 'Sail across the map’s left and right edges, as ships cross the Atlantic on the real Earth', state.wrap, (v) => (state.wrap = v));
    wrapRow.style.marginTop = '8px';
    const sizeCards = el('div', { class: 'ws-sizes', role: 'radiogroup', 'aria-label': 'World size' });
    // the World Map's regional maps get their own row of cards under the whole-Earth sizes
    const regionCards = el('div', { class: 'ws-sizes', role: 'radiogroup', 'aria-label': 'Regional map', style: 'grid-template-columns:repeat(3,1fr)' });
    const regionLabel = el('label', { class: 'ws-field__label', text: 'Regional maps', style: 'margin-top:10px' });
    const pickSize = (v) => {
      const wide = isWidePreset(state.preset);
      if (wide) {
        const z = earthChoices().find((c) => c.id === v) || earthChoice(EARTH_DEFAULT_SIZE);
        state.earth = z.id;
        state.size = z.size;
        for (const b of [...sizeCards.children, ...regionCards.children]) b.classList.toggle('is-on', b.dataset.id === z.id);
        sizeNote.textContent = earthNote(z);
      } else {
        state.size = v;
        sizeCards.querySelectorAll('.ws-size').forEach((b) => b.classList.toggle('is-on', +b.dataset.size === v));
        sizeNote.textContent = SIZE_NOTES[v] || `${v} × ${v} tiles`;
      }
      sizeNote.classList.remove('is-warn');
      wrapRow.style.display = wide && !earthZ().region ? '' : 'none'; // (.ws-row overrides [hidden])
      syncCivs();
    };
    const card = (z, wide) => {
      // the little map card keeps the map's shape (2:1, or the region's own)
      const ar = wide ? z.w / z.h : 1;
      const s = wide ? (z.region ? 0.9 : 0.42 + 0.58 * (z.size / 1024)) : 0.42 + 0.58 * (z.size / 512);
      return el(
        'button',
        { class: 'ws-size', type: 'button', role: 'radio', 'data-size': z.size, 'data-id': z.id, onclick: () => pickSize(wide ? z.id : z.size) },
        z.region
          ? // its own coastline, drawn from the region's land mask
            ((t) => (t ? el('span', { class: 'ws-size__box ws-size__box--map' }, el('img', { class: 'ws-size__map', src: t.url, alt: '', width: t.w, height: t.h, draggable: 'false' })) : el('span', { class: 'ws-size__box' }, el('i', { style: `width:${(26 * Math.min(1, ar)).toFixed(1)}px;height:${(26 * Math.min(1, 1 / ar)).toFixed(1)}px` }))))(regionThumb(z.region, 58, 36))
          : el('span', { class: 'ws-size__box', style: `--s:${s.toFixed(3)}${wide ? ';aspect-ratio:2' : ''}` }, el('i')),
        el('b', { text: z.name }),
        el('small', { text: wide ? `${z.w}×${z.h}` : `${z.size}²` }),
      );
    };
    const buildSizes = (want) => {
      const wide = isWidePreset(state.preset);
      const list = wide ? earthChoices() : WORLD_SIZES;
      sizeCards.replaceChildren(...list.filter((z) => !z.region).map((z) => card(z, wide)));
      const regs = list.filter((z) => z.region);
      regionCards.replaceChildren(...regs.map((z) => card(z, true)));
      regionCards.hidden = regionLabel.hidden = !regs.length;
      if (wide) pickSize(want && list.some((z) => z.id === want) ? want : earthChoice(EARTH_DEFAULT_SIZE).id);
      else pickSize(list.some((z) => z.size === want) ? want : 256);
    };
    buildSizes(isWidePreset(state.preset) ? state.earth : state.size);
    const sizes = el('div', { class: 'ws-field' }, el('label', { class: 'ws-field__label', text: 'World size' }), sizeCards, wrapRow, regionLabel, regionCards, sizeNote);
    this.nwState = state;
    const create = () => {
      const n = parseInt(String(state.seed).replace(/[^0-9]/g, ''), 10);
      const seed = Number.isFinite(n) ? n : hashSeed(state.seed);
      this.close();
      const wide = isWidePreset(state.preset);
      const ez = wide ? earthZ() : null;
      const region = ez?.region || null;
      const dims = worldDims(ez ? ez.size : state.size, state.preset, region);
      // a different shape, or another region of the same shape, needs a reload
      const curRegion = isWidePreset(g.params.preset) ? g.params.region || null : null;
      if (dims.w !== g.world.w || dims.h !== g.world.h || (wide && region !== curRegion)) {
        // world size is fixed at construction: reload with the new parameters
        const q = new URLSearchParams(location.search);
        q.set('seed', seed);
        q.set('preset', state.preset);
        // the starting-village count scales with the map unless the player chose one
        if (state.civsSet) q.set('civs', state.civs);
        else q.delete('civs');
        // a regional map is named by ?region= (its size is implied)
        if (region) {
          q.set('region', region);
          q.delete('size');
        } else {
          q.set('size', ez ? ez.size : state.size);
          q.delete('region');
        }
        q.set('title', '0');
        for (const k of ['cam', 'hour', 'ff']) q.delete(k);
        if (wide && !region && !state.wrap) q.set('wrap', '0');
        else q.delete('wrap');
        const z = WORLD_SIZES.find((s) => s.size === state.size);
        const label = wide ? earthLabel(ez.size, region) : `Seeding ${/^[aeiou]/i.test(PRESET_NAMES[state.preset] || '') ? 'an' : 'a'} ${PRESET_NAMES[state.preset] || 'new'} world${z ? ` · ${z.name}` : ''}`;
        bootNote(label);
        const vl = this.ui.veil.querySelector('.ws-veil__label');
        if (vl) vl.textContent = label;
        this.ui.veil.classList.add('is-shown');
        setTimeout(() => (location.search = q.toString()), 300);
        return;
      }
      if (wide && !region && state.wrap !== (g.laws?.worldWrap !== false)) g.setLaw?.('worldWrap', state.wrap);
      this.ui.regenerate(seed, state.preset, state.civsSet ? state.civs : (g.civ?.budget?.startVillages ?? autoStartVillages(g, ez ? ez.size : state.size, state.preset, region)));
    };
    const body = el(
      'div',
      { class: 'ws-newworld' },
      el('div', { class: 'ws-field' }, el('label', { class: 'ws-field__label', text: 'Landmass' }), cards),
      el(
        'div',
        { class: 'ws-field-row' },
        el('div', { class: 'ws-field' }, el('label', { class: 'ws-field__label', text: 'Seed' }), el('div', { class: 'ws-seedbox' }, seedIn, dice)),
        el('div', { class: 'ws-field' }, el('label', { class: 'ws-field__label', text: 'Starting villages' }), el('div', { class: 'ws-row__ctl' }, civ, civOut, civAuto)),
      ),
      sizes,
      el(
        'div',
        { class: 'ws-row ws-rules' },
        el('span', { class: 'ws-row__txt' }, el('span', { class: 'ws-row__label', text: 'World Laws' }), el('span', { class: 'ws-row__desc', text: this.lawsChanged() ? `${this.lawsChanged()} laws differ from the defaults` : 'All laws at their defaults' })),
        el('button', { class: 'ws-btn ws-btn--sm', type: 'button', onclick: () => this.open('laws', { back: 'newworld' }), html: `${uiIcon('trade')}<span>World Laws…</span>` }),
      ),
      // (round 33) one line, so it fits above the footer at 720p (its second line hid under it)
      el('p', { class: 'ws-note ws-nw__note', html: `${uiIcon('info')}<span>Replaces the current world. The same seed always grows the same world.</span>` }),
    );
    // the World Map's regional maps can sit below the fold: a pill at the bottom
    // edge says so and scrolls to them
    const below = el('button', { class: 'ws-nw__below', type: 'button', hidden: true, html: `<span>Regional maps below</span>${uiIcon('chev-down')}`, onclick: () => regionLabel.scrollIntoView({ block: 'start', behavior: 'smooth' }) });
    body.append(below);
    // shown while the first row of regional maps is not in view. Watched, not
    // checked once: an IntersectionObserver on the label and the first row, and
    // a re-check after the dialog's open animation, on scroll and on resize
    // (a single check during the animation measured a scaled, moving card)
    let tries = 0;
    const watchBelow = () => {
      const sc = body.closest('.ws-modal__body');
      if (!sc) return void (tries++ < 30 && requestAnimationFrame(watchBelow));
      const card = sc.closest('.ws-modal');
      const sync = () => {
        if (!body.isConnected) return stop();
        const first = regionCards.firstElementChild;
        if (regionLabel.hidden || regionCards.hidden || !first) return (below.hidden = true);
        const bottom = sc.getBoundingClientRect().bottom;
        // only while the "Regional maps" label itself is below the fold: once the
        // label shows, the cards under it speak for themselves (the pill never
        // sits on the card it points to)
        below.hidden = regionLabel.getBoundingClientRect().top <= bottom - 22;
        const n = regionCards.children.length;
        const txt = `${n} regional map${n === 1 ? '' : 's'} below`;
        if (below.firstElementChild && below.firstElementChild.textContent !== txt) below.firstElementChild.textContent = txt;
      };
      const io = typeof IntersectionObserver === 'function' ? new IntersectionObserver(sync, { root: sc, threshold: [0, 0.5, 1] }) : null;
      const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
      const observe = () => {
        if (!io) return;
        io.disconnect();
        io.observe(regionLabel);
        if (regionCards.firstElementChild) io.observe(regionCards.firstElementChild);
      };
      const mo = new MutationObserver(() => {
        observe();
        sync();
      });
      mo.observe(regionCards, { childList: true, attributes: true, attributeFilter: ['hidden'] });
      observe();
      ro?.observe(sc);
      ro?.observe(body);
      sc.addEventListener('scroll', sync, { passive: true });
      addEventListener('resize', sync);
      card?.addEventListener('transitionend', sync);
      body.addEventListener('click', () => setTimeout(sync, 60));
      // and a cheap poll while the dialog is open (a resize that ends with no
      // observer callback after the final layout once left it hidden)
      const poll = setInterval(sync, 500);
      function stop() {
        clearInterval(poll);
        io?.disconnect();
        ro?.disconnect();
        mo.disconnect();
        removeEventListener('resize', sync);
      }
      sync();
      // after the open animation (0.32 s) has settled
      setTimeout(sync, 420);
    };
    requestAnimationFrame(watchBelow);
    const foot = [
      el('button', { class: 'ws-btn ws-btn--ghost', type: 'button', text: 'Cancel', onclick: () => this.close() }),
      // (round 45) or carry on with a saved one
      g.saves ? el('button', { class: 'ws-btn ws-btn--ghost ws-nw__load', type: 'button', 'aria-label': 'Load a save', onclick: () => this.open('saves') }, el('span', { html: uiIcon('load-world') }), el('span', { text: 'Load a save' })) : null,
      el('button', { class: 'ws-btn ws-btn--gold', type: 'button', onclick: create }, el('span', { html: uiIcon('new-world') }), el('span', { text: 'Seed this world' })),
    ];
    return { title: 'New World', icon: 'new-world', body, foot, wide: true };
  }

  lawsChanged() {
    const L = this.game.laws || {};
    return LAWS.filter((l) => lawShown(l, this.game) && L[l.key] != null && L[l.key] !== l.default).length;
  }

  // ---- world laws: search, category rail, sectioned list (built once, filtered in place)
  laws() {
    const g = this.game;
    const back = this.lawBack;
    const ctl = new Map();
    const rows = [];
    const sections = new Map();
    const railBtns = new Map();
    const rail = el('nav', { class: 'ws-lawrail', role: 'tablist', 'aria-label': 'Law categories' });
    const list = el('div', { class: 'ws-lawlist' });
    const none = el('div', { class: 'ws-empty ws-lawnone', hidden: true }, el('div', { class: 'ws-empty__art', html: uiIcon('inspect') }), el('div', { class: 'ws-empty__title', text: 'No laws match' }), el('p', { class: 'ws-empty__txt', text: 'Try another word, such as “fire”, “war” or “snow”.' }));
    const isChanged = (def) => (g.laws?.[def.key] ?? def.default) !== def.default;
    const shown = LAWS.filter((l) => lawShown(l, g));
    const changedIn = (cid) => shown.filter((l) => l.category === cid && isChanged(l)).length;
    const countEl = el('span', { class: 'ws-lawsx__count' });
    const syncCounts = () => {
      for (const [cid, b] of railBtns) b.classList.toggle('has-changes', changedIn(cid) > 0);
      const n = shown.filter(isChanged).length;
      countEl.textContent = n ? `${n} changed` : 'All at defaults';
      countEl.classList.toggle('is-changed', n > 0);
    };
    const scrollToCat = (cid) => {
      const sec = sections.get(cid);
      if (!sec) return;
      list.scrollTo({ top: sec.offsetTop - list.offsetTop - 4, behavior: 'smooth' });
      setActive(cid);
    };
    const setActive = (cid) => {
      this.lawCat = cid;
      for (const [id, b] of railBtns) {
        b.classList.toggle('is-on', id === cid);
        if (id === cid) b.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      }
    };
    for (const c of LAW_CATEGORIES) {
      const defs = shown.filter((l) => l.category === c.id);
      if (!defs.length) continue;
      const b = el('button', { class: 'ws-lawrail__btn', type: 'button', role: 'tab', onclick: () => scrollToCat(c.id) }, el('span', { class: 'ws-lawrail__ico', html: uiIcon(LAW_ICON[c.id] || 'settings') }), el('span', { class: 'ws-lawrail__name', text: c.name }), el('i', { class: 'ws-lawrail__dot' }));
      railBtns.set(c.id, b);
      rail.append(b);
      const sec = el('section', { class: 'ws-lawsec', 'data-cat': c.id }, el('header', { class: 'ws-lawsec__head' }, el('span', { class: 'ws-lawsec__ico', html: uiIcon(LAW_ICON[c.id] || 'settings') }), el('div', null, el('h4', { class: 'ws-lawsec__name', text: c.name }), c.blurb ? el('p', { class: 'ws-lawsec__blurb', text: c.blurb }) : null)));
      sections.set(c.id, sec);
      const grid = el('div', { class: 'ws-lawgrid' });
      sec.append(grid);
      for (const def of defs) {
        const v = g.laws?.[def.key] ?? def.default;
        let control;
        if (def.type === 'bool') {
          const input = el('input', { type: 'checkbox', class: 'ws-switch__in', role: 'switch', 'aria-label': def.label, id: `ws-law-${def.key}` });
          input.checked = !!v;
          input.addEventListener('change', () => g.setLaw?.(def.key, input.checked));
          control = el('span', { class: 'ws-switch' }, input, el('span', { class: 'ws-switch__track' }, el('span', { class: 'ws-switch__knob' })));
          ctl.set(def.key, (nv) => (input.checked = !!nv));
        } else {
          const out = el('output', { class: 'ws-row__val ws-lawcard__val', text: fmtLaw(def, v) });
          const r = el('input', { type: 'range', class: 'ws-range', min: def.min, max: def.max, step: def.step || 0.25, value: v, 'aria-label': def.label });
          const paint = () => r.style.setProperty('--p', ((r.value - def.min) / (def.max - def.min)) * 100 + '%');
          paint();
          r.addEventListener('input', () => {
            paint();
            out.textContent = fmtLaw(def, +r.value);
            g.setLaw?.(def.key, +r.value);
          });
          // a slider with named steps reads its step's name to screen readers ("Atomic")
          if (Array.isArray(def.labels)) r.setAttribute('aria-valuetext', fmtLaw(def, v));
          // Latest era: a mark for each era under the slider, the chosen one lit
          // (its name is the value beside the slider, so it is not printed twice),
          // and the far ends named when they do not crowd it
          const marks =
            def.key === 'civEraCap' && Array.isArray(def.labels)
              ? el('span', { class: 'ws-eramarks', 'aria-hidden': 'true' }, ...def.labels.map((n, i) => el('i', { class: i === Math.round(v) ? 'is-on' : '', title: n }, el('span'))))
              : null;
          const markNames = (cur) => {
            const last = def.labels.length - 1;
            [...marks.children].forEach((m, i) => {
              m.classList.toggle('is-on', i === cur);
              m.firstChild.textContent = i !== cur && (i === 0 || i === last) && Math.abs(i - cur) >= 3 ? def.labels[i] : '';
            });
          };
          if (marks) markNames(Math.round(v));
          control = el('span', { class: 'ws-row__ctl' }, marks ? el('span', { class: 'ws-eraslider' }, r, marks) : r, out);
          r.addEventListener('input', () => {
            if (Array.isArray(def.labels)) r.setAttribute('aria-valuetext', fmtLaw(def, +r.value));
            if (marks) markNames(Math.round(+r.value));
          });
          ctl.set(def.key, (nv) => {
            r.value = nv;
            paint();
            out.textContent = fmtLaw(def, nv);
            if (Array.isArray(def.labels)) r.setAttribute('aria-valuetext', fmtLaw(def, nv));
            if (marks) markNames(Math.round(+nv));
          });
        }
        const onState = def.type === 'bool' ? !!v : +v > 0;
        const row = el(
          def.type === 'bool' ? 'label' : 'div',
          // (round 43: the row is the switch's label by id, so a tap anywhere
          // on it toggles the law; its first control, the "More" button, took
          // the label's taps and opened the text instead)
          { class: `ws-law ws-lawcard is-${def.type}${onState ? ' is-on' : ' is-off'}${isChanged(def) ? ' is-changed' : ''}`, 'data-key': def.key, for: def.type === 'bool' ? `ws-law-${def.key}` : null },
          el('span', { class: 'ws-lawcard__ico', html: uiIcon(lawIcon(def)) }),
          el('span', { class: 'ws-law__txt' }, el('span', { class: 'ws-row__label', text: def.label }), el('span', { class: 'ws-row__desc', text: def.description })),
          control,
        );
        // a long description opens in place (mouse and touch alike), never only in a tooltip
        // (shown wherever the two-line clamp actually cuts the text)
        if (String(def.description || '').length > 40) {
          const more = el('button', { class: 'ws-lawcard__more', type: 'button', 'aria-expanded': 'false', text: 'More' });
          more.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const open = row.classList.toggle('is-expanded');
            more.textContent = open ? 'Less' : 'More';
            more.setAttribute('aria-expanded', open ? 'true' : 'false');
          });
          row.querySelector('.ws-law__txt').append(more);
          const desc = row.querySelector('.ws-row__desc');
          // (half a line of slack: descenders and rounding are not cut text;
          // measured again whenever the card changes size)
          const fit = () => {
            if (!row.isConnected || row.classList.contains('is-expanded') || !desc.clientHeight) return;
            const lh = parseFloat(getComputedStyle(desc).lineHeight) || 16;
            more.hidden = desc.scrollHeight <= desc.clientHeight + lh * 0.5;
          };
          requestAnimationFrame(fit);
          setTimeout(fit, 350);
          if (typeof ResizeObserver === 'function') new ResizeObserver(fit).observe(desc);
        }
        // searched by word starts ("war" finds "Wars" and "warships", not "toward");
        // the key's camelCase parts count as words too
        const words = `${def.label} ${def.description} ${c.name} ${String(def.key).replace(/([a-z])([A-Z])/g, '$1 $2')}`.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
        rows.push({ row, def, sec, words, label: row.querySelector('.ws-row__label'), desc: row.querySelector('.ws-row__desc') });
        grid.append(row);
      }
      list.append(sec);
    }
    list.append(none);
    // scroll spy keeps the rail in step with the list
    list.addEventListener(
      'scroll',
      () => {
        if (this._lawSearch) return;
        let cur = null;
        for (const [cid, sec] of sections) if (!sec.hidden && sec.offsetTop - list.offsetTop <= list.scrollTop + 24) cur = cid;
        if (cur && cur !== this.lawCat) setActive(cur);
      },
      { passive: true },
    );
    const search = el('input', { class: 'ws-input ws-lawsx__search', type: 'search', placeholder: 'Search laws…', 'aria-label': 'Search laws', spellcheck: 'false' });
    search.addEventListener('input', () => {
      // British spellings find the American wording ("colour" finds "color")
      const q = search.value
        .trim()
        .toLowerCase()
        .replace(/(colo|favo|harbo|armo|behavio|hono|labo|neighbo|vapo|humo)ur/g, '$1r')
        .replace(/defence/g, 'defense')
        .replace(/offence/g, 'offense')
        .replace(/centre/g, 'center')
        .replace(/metre/g, 'meter')
        .replace(/theatre/g, 'theater')
        .replace(/plough/g, 'plow')
        .replace(/grey/g, 'gray')
        .replace(/\b(organ|civil|real|colon|special|fertil|modern|industrial|urban)is(e|ed|es|ing|ation|ations)\b/g, '$1iz$2');
      this._lawSearch = q;
      const terms = q.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
      for (const r of rows) r.row.hidden = !!terms.length && !terms.every((t) => r.words.some((w) => w.startsWith(t)));
      // the matching word starts are highlighted in the names and descriptions
      const rx = terms.length ? new RegExp(`(^|[^\\p{L}\\p{N}])(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'giu') : null;
      const mark = (node, text) => {
        if (!node) return;
        if (!rx) return void (node.textContent = text);
        node.innerHTML = esc(text).replace(rx, (m, pre, w) => `${pre}<mark class="ws-lawmark">${w}</mark>`);
      };
      for (const r of rows) {
        if (r.row.hidden && rx) continue;
        mark(r.label, r.def.label);
        mark(r.desc, r.def.description);
      }
      let any = false;
      for (const [cid, sec] of sections) {
        const vis = [...sec.querySelectorAll('.ws-law')].some((x) => !x.hidden);
        sec.hidden = !vis;
        railBtns.get(cid)?.classList.toggle('is-empty', !vis);
        any = any || vis;
      }
      none.hidden = any;
      list.scrollTop = 0;
      // the rail follows the results: the first section with a match is lit
      const first = [...sections].find(([, sec]) => !sec.hidden)?.[0];
      if (q && first) setActive(first);
    });
    setActive(this.lawCat && sections.has(this.lawCat) ? this.lawCat : LAW_CATEGORIES[0].id);
    syncCounts();
    requestAnimationFrame(() => this.lawCat && sections.get(this.lawCat) && (list.scrollTop = sections.get(this.lawCat).offsetTop - list.offsetTop - 4));
    const off = g.events.on('laws', ({ key } = {}) => {
      if (!this.card || this.current !== 'laws') return off?.();
      const keys = key == null ? LAWS.map((l) => l.key) : [key];
      for (const k of keys) {
        const def = lawDef(k);
        if (!def) continue;
        const val = g.laws?.[k] ?? def.default;
        ctl.get(k)?.(val);
        const card = list.querySelector(`[data-key="${k}"]`);
        if (card) {
          card.classList.toggle('is-changed', isChanged(def));
          const on = def.type === 'bool' ? !!val : +val > 0;
          card.classList.toggle('is-on', on);
          card.classList.toggle('is-off', !on);
        }
      }
      syncCounts();
    });
    const body = el(
      'div',
      { class: 'ws-lawsx' },
      el(
        'div',
        { class: 'ws-lawsx__top' },
        el('label', { class: 'ws-lawsx__searchbox' }, el('span', { html: uiIcon('inspect') }), search),
        countEl,
        el('button', { class: 'ws-btn ws-btn--sm ws-btn--ghost ws-lawsx__restore', type: 'button', text: 'Restore defaults', onclick: () => g.resetLaws?.() }),
      ),
      el('div', { class: 'ws-lawsx__main' }, rail, list),
    );
    const foot = [
      back ? el('button', { class: 'ws-btn ws-btn--ghost', type: 'button', html: `${uiIcon('chev-left')}<span>Back</span>`, onclick: () => ((this.reopenNW = back === 'newworld'), this.open(back)) }) : null,
      el('span', { class: 'ws-foot__grow' }),
      el('button', { class: 'ws-btn ws-btn--gold', type: 'button', text: 'Done', onclick: () => (back ? ((this.reopenNW = back === 'newworld'), this.open(back)) : this.close()) }),
    ];
    return { title: 'World Laws', icon: 'trade', body, foot, wide: 'xl' };
  }

  // ---- help
  help() {
    const k = (...keys) => keys.map((x) => `<kbd class="ws-key">${esc(x)}</kbd>`).join('');
    const rows = [
      ['Camera', [
        [k('Right drag'), 'Pan the view'],
        [k('Left drag'), 'Pan (no power selected)'],
        [k('W', 'A', 'S', 'D'), 'Pan with keys'],
        [k('Wheel') + ' ' + k('+', '−'), 'Zoom toward cursor'],
        [k('Q', 'E') + ' ' + k('Alt') + '+drag', 'Rotate'],
        [k('F'), 'Follow inspected creature'],
      ]],
      ['Powers', [
        [k('Click'), 'Cast / hold to paint'],
        [k(SLOT_LABELS[0], SLOT_LABELS[1], SLOT_LABELS[2], '…'), 'Powers in the open tab'],
        [k('Shift') + '+' + k(SLOT_LABELS[0], '…'), 'More powers in the tab'],
        [k('Tab'), 'Move to the power tabs, then the controls'],
        [k('←', '→'), 'Switch category (on the power tabs)'],
        [k('T') + ' ' + k('Shift') + '+' + k('T'), 'Next / previous power category'],
        [k('[', ']'), 'Brush size'],
        [k('I'), 'Inspect tool'],
        [k('Esc'), 'Put power away / close'],
      ]],
      ['Time', [
        [k('Space'), 'Pause / resume'],
        [k('1', '2', '3', '4', '5'), 'Speed 1× – 16×'],
      ]],
      ['Panels', [
        [k('K'), 'Realms'],
        [k('J'), 'Chronicle'],
        [k('P'), 'Favorites'],
        [k('L'), 'World Laws'],
        [k('Y'), 'World Ages'],
        [k('M'), 'Overview of the whole world'],
        [k('`'), 'Fold power tray'],
        [k('G'), 'New World'],
        [k('O'), 'Settings'],
        [k('H'), 'This help'],
        [k('U'), 'Hide interface'],
      ]],
    ];
    const body = el('div', { class: 'ws-help' });
    for (const [title, list] of rows) {
      body.append(
        el(
          'section',
          { class: 'ws-sect' },
          el('h4', { class: 'ws-sect__h', text: title }),
          el('div', { class: 'ws-help__list', html: list.map(([keys, what]) => `<div class="ws-help__row"><span class="ws-help__keys">${keys}</span><span class="ws-help__what">${esc(what)}</span></div>`).join('') }),
        ),
      );
    }
    body.append(el('p', { class: 'ws-note ws-help__tip', html: `${uiIcon('sparkle')}<span>Click anything in the world with no power selected to inspect it. Click a chronicle entry to fly there.</span>` }));
    return { title: 'Help', icon: 'keyboard', body, wide: true };
  }
}

function hashSeed(s) {
  let h = 2166136261;
  for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0) % 1e9;
}

// ---------------------------------------------------------------- kingdoms panel
function idsOf(v) {
  if (v == null) return [];
  if (v instanceof Set || v instanceof Map) return [...(v instanceof Map ? v.keys() : v)];
  if (Array.isArray(v)) return v.map((x) => (x && typeof x === 'object' ? x.id : x));
  if (typeof v === 'object') return Object.keys(v).filter((key) => v[key]).map((x) => (isNaN(+x) ? x : +x));
  return [];
}
export function relationsOf(civ, k) {
  const wars = new Set(idsOf(k.wars ?? k.enemies ?? k.atWarWith));
  const allies = new Set(idsOf(k.allies ?? k.alliances ?? k.friends));
  for (const id of safe(() => civ.enemiesOf?.(k.id) || [], [])) wars.add(id?.id ?? id);
  for (const o of civ.kingdoms || []) {
    if (!o || o === k || o.alive === false) continue;
    if (safe(() => civ.isAtWar?.(k.id, o.id) || civ.atWar?.(k.id, o.id), false)) wars.add(o.id);
    if (safe(() => civ.isAllied?.(k.id, o.id) || civ.allied?.(k.id, o.id) || civ.areAllied?.(k.id, o.id), false)) allies.add(o.id);
  }
  for (const w of safe(() => (Array.isArray(civ.wars) ? civ.wars : []), [])) {
    const a = w?.a ?? w?.attacker ?? w?.[0],
      b = w?.b ?? w?.defender ?? w?.[1];
    const ia = a?.id ?? a,
      ib = b?.id ?? b;
    if (ia === k.id && ib != null) wars.add(ib);
    else if (ib === k.id && ia != null) wars.add(ia);
  }
  const alive = (id) => civ.kingdoms?.[id]?.alive !== false;
  return { wars: [...wars].filter(alive), allies: [...allies].filter((id) => alive(id) && !wars.has(id)) };
}

export class KingdomsPanel {
  constructor(ui) {
    this.ui = ui;
    this.game = ui.game;
    this.el = el('aside', { class: 'ws-side ws-glass ws-orn', 'aria-label': 'Realms' });
    this.countEl = el('span', { class: 'ws-side__count', text: '0' });
    this.list = el('div', { class: 'ws-side__list' });
    this.empty = el(
      'div',
      { class: 'ws-empty' },
      el('div', { class: 'ws-empty__art', html: uiIcon('crown') }),
      el('div', { class: 'ws-empty__title', text: 'No crowns yet' }),
      el('p', { class: 'ws-empty__txt', text: 'Realms rise as villages grow. Found a settlement and watch a realm take shape.' }),
      el('button', {
        class: 'ws-btn ws-btn--gold ws-btn--sm',
        type: 'button',
        html: `${uiIcon('house')}<span>Found a village</span>`,
        onclick: () => {
          this.ui.toolbar.setCategory('civ');
          this.game.selectPower('found-village');
        },
      }),
    );
    this.el.append(
      el(
        'header',
        { class: 'ws-side__head' },
        el('span', { class: 'ws-modal__ico', html: uiIcon('kingdoms') }),
        el('h2', { class: 'ws-modal__title', text: 'Realms' }),
        this.countEl,
        el('button', { class: 'ws-iconbtn ws-iconbtn--sm', type: 'button', 'aria-label': 'Close (K)', html: uiIcon('close'), onclick: () => this.toggle(false) }),
      ),
      this.list,
      this.empty,
    );
    this.rows = new Map();
    this._t = 0;
  }
  get open() {
    return this.el.classList.contains('is-open');
  }
  toggle(force) {
    const open = force ?? !this.open;
    if (open && this.ui.chronicle?.open) this.ui.chronicle.toggle(false);
    if (open && this.ui.favPanel?.open) this.ui.favPanel.toggle(false);
    this.el.classList.toggle('is-open', open);
    this.ui.root.classList.toggle('has-side', open || !!this.ui.chronicle?.open || !!this.ui.favPanel?.open);
    if (open) {
      this._t = 0;
      this.render();
    }
  }

  data() {
    const g = this.game;
    const civ = g.civ || {};
    const ks = safe(() => (civ.kingdoms || []).filter((k) => k && k.alive !== false && k.dead !== true), []);
    const pop = new Map(),
      vil = new Map(),
      land = new Map(),
      army = new Map();
    for (const u of safe(() => g.units?.list || [], [])) {
      if (u.alive === false || u.kingdom == null || u.kingdom < 0) continue;
      pop.set(u.kingdom, (pop.get(u.kingdom) || 0) + 1);
      if (u.job === 'soldier') army.set(u.kingdom, (army.get(u.kingdom) || 0) + 1);
    }
    for (const v of safe(() => civ.villages || [], [])) if (v && v.alive !== false && v.kingdom != null) vil.set(v.kingdom, (vil.get(v.kingdom) || 0) + 1);
    const own = g.world.owner;
    for (let i = 0; i < own.length; i++) if (own[i] >= 0) land.set(own[i], (land.get(own[i]) || 0) + 1);
    return ks
      .map((k) => {
        const capV = safe(() => civ.villages?.[k.capital], null);
        return {
          k,
          id: k.id,
          name: k.name || safe(() => civ.kingdomName(k.id), 'Kingdom'),
          color: hexCss(k.color ?? safe(() => civ.kingdomColor(k.id), 0xe9c77b)),
          ruler: safe(() => civ.rulerLabel?.(k), null) || k.rulerName || '—',
          capital: capV?.name || '—',
          pop: k.population ?? pop.get(k.id) ?? 0,
          villages: Array.isArray(k.villages) ? k.villages.length : vil.get(k.id) ?? 0,
          army: k.soldiers ?? army.get(k.id) ?? 0,
          land: land.get(k.id) || 0,
          rel: relationsOf(civ, k),
        };
      })
      .sort((a, b) => b.pop - a.pop || b.land - a.land);
  }

  makeRow(x) {
    const stat = (label, icon) => {
      const v = el('b', { text: '—' });
      return { box: el('span', { class: 'ws-king__stat' }, el('span', { class: 'ws-king__sl', html: `${uiIcon(icon)}${label}` }), v), v };
    };
    const S = { pop: stat('People', 'population'), villages: stat('Villages', 'village'), army: stat('Army', 'job-soldier'), land: stat('Land', 'map') };
    const R = {
      el: el('button', { class: 'ws-king', type: 'button', onclick: () => this.focusKingdom(x.id) }),
      crest: el('span', { class: 'ws-king__crest' }, el('span')),
      name: el('span', { class: 'ws-king__name' }),
      era: el('span', { class: 'ws-era ws-era--sm' }),
      tech: el('span', {
        class: 'ws-king__tech',
        role: 'button',
        tabindex: '0',
        'aria-label': 'Technology',
        'data-tip': 'Technology',
        html: uiIcon('chronicle'),
        onclick: (e) => {
          e.stopPropagation();
          this.ui.modals.open('tech', { kingdom: x.id });
        },
      }),
      ruler: el('b'),
      capital: el('b'),
      bar: el('i'),
      rel: el('span', { class: 'ws-king__rel' }),
      S,
      sig: {},
    };
    R.el.append(
      R.crest,
      el(
        'span',
        { class: 'ws-king__body' },
        el('span', { class: 'ws-king__line' }, R.name, R.era, R.tech),
        el('span', { class: 'ws-king__court' }, el('span', null, el('small', { text: 'Ruler' }), R.ruler), el('span', null, el('small', { text: 'Capital' }), R.capital)),
        el('span', { class: 'ws-king__stats' }, S.pop.box, S.villages.box, S.army.box, S.land.box),
        el('span', { class: 'ws-king__bar' }, R.bar),
        R.rel,
      ),
    );
    return R;
  }

  render() {
    const g = this.game;
    const list = this.data();
    const nameOf = (id) => list.find((x) => x.id === id)?.name || safe(() => g.civ.kingdomName(id), 'a rival');
    const colorOf = (id) => list.find((x) => x.id === id)?.color || '#888';
    const totalPop = list.reduce((s, x) => s + x.pop, 0) || 1;
    this.countEl.textContent = String(list.length);
    this.empty.hidden = list.length > 0;
    this.list.hidden = !list.length;
    const seen = new Set();
    let prev = null;
    for (const x of list) {
      seen.add(x.id);
      let R = this.rows.get(x.id);
      if (!R) this.rows.set(x.id, (R = this.makeRow(x)));
      const set = (node, key, val) => {
        if (R.sig[key] !== val) {
          R.sig[key] = val;
          node.textContent = val;
        }
      };
      if (R.sig.color !== x.color) {
        R.sig.color = x.color;
        R.el.style.setProperty('--k', x.color);
      }
      set(R.name, 'name', x.name);
      const era = Math.max(0, Math.min(eraNames().length - 1, safe(() => this.game.civ?.kingdomEra?.(x.id), null) ?? x.k.era ?? 0));
      if (R.sig.era !== era) {
        R.sig.era = era;
        R.era.className = `ws-era ws-era--sm is-era${era}`;
        R.era.textContent = eraNames()[era] || '';
      }
      set(R.crest.firstChild, 'crest', (x.name || '?').replace(/^(the|kingdom of)\s+/i, '')[0] || '?');
      set(R.ruler, 'ruler', x.ruler);
      set(R.capital, 'capital', x.capital);
      set(R.S.pop.v, 'pop', fmtNum(x.pop));
      set(R.S.villages.v, 'vil', fmtNum(x.villages));
      set(R.S.army.v, 'army', fmtNum(x.army));
      set(R.S.land.v, 'land', fmtNum(x.land));
      const share = Math.max(2, (x.pop / totalPop) * 100).toFixed(1) + '%';
      if (R.sig.share !== share) R.bar.style.width = R.sig.share = share;
      const relKey = JSON.stringify(x.rel);
      if (R.sig.rel !== relKey) {
        R.sig.rel = relKey;
        const chips = [
          ...x.rel.wars.map((id) => `<span class="ws-rel is-war" style="--k:${colorOf(id)}">${uiIcon('war')}<small>War</small>${esc(nameOf(id))}</span>`),
          ...x.rel.allies.map((id) => `<span class="ws-rel is-ally" style="--k:${colorOf(id)}">${uiIcon('alliance')}<small>Ally</small>${esc(nameOf(id))}</span>`),
        ].join('');
        R.rel.innerHTML = chips || '<span class="ws-king__peace">At peace with all realms</span>';
      }
      // keep population order without rebuilding
      const want = prev ? prev.nextSibling : this.list.firstChild;
      if (want !== R.el) this.list.insertBefore(R.el, want);
      prev = R.el;
    }
    for (const [id, R] of this.rows)
      if (!seen.has(id)) {
        R.el.remove();
        this.rows.delete(id);
      }
  }

  focusKingdom(id) {
    const g = this.game;
    const k = safe(() => g.civ.kingdoms.find((x) => x && x.id === id), null);
    const capV = safe(() => g.civ.villages?.[k?.capital], null);
    let x = capV?.x ?? capV?.cx,
      z = capV?.z ?? capV?.cz;
    if (x == null) {
      const v = safe(() => g.civ.villages.find((v) => v && v.kingdom === id && v.alive !== false), null);
      x = v?.x ?? v?.cx;
      z = v?.z ?? v?.cz;
    }
    if (x == null) {
      const W = g.world;
      let sx = 0,
        sz = 0,
        n = 0;
      for (let i = 0; i < W.owner.length; i += 3)
        if (W.owner[i] === id) {
          sx += i % W.w;
          sz += Math.floor(i / W.w);
          n++;
        }
      if (n) {
        x = sx / n + 0.5;
        z = sz / n + 0.5;
      }
    }
    if (x != null) {
      g.cameraRig.follow = null;
      g.focus(x, z, Math.min(g.cameraRig.goal.dist, 70));
      g.audio?.play?.('ui-click', { volume: 0.45 });
    }
  }

  update(dt) {
    if (!this.open) return;
    this._t -= dt;
    if (this._t <= 0) {
      this._t = 1;
      safe(() => this.render(), null, 'kingdoms render');
    }
  }
}

export { PRESET_NAMES };
