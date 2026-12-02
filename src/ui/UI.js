import '@fontsource/cinzel/700.css';
import * as THREE from 'three';
import './hud2.css';
import './hud3.css';
import './hud4.css';
import './hud5.css';
import './hud6.css';
// (hud8 before hud7: a rule in hud7 is left open and would swallow what follows)
import './hud8.css';
import './hud7.css';
import './hud9.css';
import './hud10.css';
import './hud11.css';
import './hud12.css';
import './hud13.css';
import './hud14.css';
import './hud15.css';
import { CATEGORIES, listPowers, getPower } from '../powers/registry.js';
import { el, safe, hexCss } from './dom.js';
import { SEA_LEVEL } from '../world/constants.js';
import { TopBar, PRESET_NAMES } from './TopBar.js';
import { Toolbar, SLOT_CODES } from './Toolbar.js';
import { Minimap } from './Minimap.js';
import { Inspector } from './Inspector.js';
import { Feed } from './Feed.js';
import { Modals, KingdomsPanel } from './Panels.js';
import { TitleScreen } from './TitleScreen.js';
import { installSaveKeys } from './SavePanel.js';
import { ChroniclePanel } from './Chronicle.js';
import { Favorites } from './favorites.js';
import { FavoritesPanel } from './FavoritesPanel.js';
import { Onboarding } from './Onboarding.js';
import { CameraPad } from './CameraPad.js';
import { Popover } from './Popover.js';
import { AgeChip, AgeBanner } from './Ages.js';
import { loadRegistries } from './depth.js';
import { lawDef } from '../core/laws.js';
import { earthLabel, earthChoice } from '../core/params.js';
import { earthRegion } from '../world/data/regions.js';
import { geoWrapX } from '../world/geo.js';
import { uiIcon } from './icons.js';

// Overview name spots for a name placed with no leader line, in label widths
// (x) and heights (y) from the realm's centre, nearest first. (round 35) Its
// plate always covers its realm's centre: round 34 let SOUTH KOREA rest a
// full line below the peninsula, over the sea and China's coast.
const OV_NEAR = [
  [0, 0], [-0.3, 0], [0.3, 0], [0, -0.3], [0, 0.3], [-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3], [-0.4, 0], [0.4, 0],
];
// ... or its banner sits on its realm's centre and the name runs east of it
// (a small realm whose land is narrower than its name)
const OV_FLAG = [0, -0.3, 0.3];
// Where a name with no room beside its realm may go instead (joined by a
// leader line): rings in label heights from the centre, and directions.
const OV_RINGS = [2.2, 3.2, 4.4, 6, 8];
const OV_ANGLES = [-90, 90, 0, 180, -45, -135, 45, 135, -65, -115, 65, 115, -20, -160, 20, 160].map((d) => [Math.cos((d * Math.PI) / 180), Math.sin((d * Math.PI) / 180)]);

const PREF_KEY = 'worldseed.ui.v1';

// Worldseed HUD ("obsidian glass" over the living diorama).
//   top-left  brand plate + menu      top-centre  day dial, year, speed
//   top-right live world stats        left        chronicle / kingdoms
//   right     inspector               bottom      god-powers dock, minimap
// Everything is hidden with ?ui=0; ?title=0 skips the title screen.
// Debug / tooling hooks: game.ui.debugShowTooltip(id), game.ui.debugHover(x,y),
// game.ui.open('settings'|'newworld'|'help'|'kingdoms'|'favorites'), game.ui.setCategory(id),
// game.ui.inspectAt(x,z), game.ui.begin().
export class UI {
  constructor(game) {
    this.game = game;
    this.root = document.getElementById('ui-root');
    this.enabled = !!game.params.ui && !!this.root;
    if (!this.enabled) {
      if (this.root) this.root.style.display = 'none';
      return;
    }
    this.prefs = this.loadPrefs();
    const root = this.root;
    root.classList.add('ws-root');
    if (matchMedia('(pointer: coarse)').matches) root.classList.add('is-touch');

    // layers
    this.hud = el('div', { class: 'ws-hud' });
    this.layer = el('div', { class: 'ws-layer' }); // floating (tooltips)
    this.toastEl = el('div', { class: 'ws-toast' });
    this.veil = el('div', { class: 'ws-veil' }, el('div', { class: 'ws-veil__txt' }, el('span', { class: 'ws-veil__spin' }), el('span', { class: 'ws-veil__label', text: 'Seeding a new world' })));
    root.append(this.hud, this.layer);

    // components
    this.modals = new Modals(this);
    this.chronicle = new ChroniclePanel(this);
    this.kingdoms = new KingdomsPanel(this);
    // Favorites (P): the store is game.favorites (serialize / restore for saves)
    this.favorites = new Favorites(game);
    game.favorites = this.favorites;
    this.favPanel = new FavoritesPanel(this, this.favorites);
    this.topbar = new TopBar(this);
    this.toolbar = new Toolbar(this);
    this.minimap = new Minimap(this);
    this.inspector = new Inspector(this);
    this.feed = new Feed(this);
    this.hud.append(this.topbar.el, this.feed.el, this.kingdoms.el, this.chronicle.el, this.favPanel.el, this.inspector.el, this.minimap.wrap, this.toolbar.el, this.toastEl);
    root.append(this.modals.layer, this.veil);
    this.onboarding = new Onboarding(this);
    this.popover = new Popover(this);
    // ages: chip under the clock, banner on change
    this.ageChip = new AgeChip(this);
    // the age chip and the actual-speed note share one row under the clock: the
    // chip stays centered and the note hangs to its right, so neither moves the other
    this.ageRow = el('div', { class: 'ws-agerow' }, this.ageChip.el, this.topbar.effEl);
    this.topbar.dialEl.append(this.ageChip.dot);
    this.topbar.centre.insertBefore(this.ageRow, this.topbar.pausedEl);
    this.ageBanner = new AgeBanner(this);
    // Overview replaces the always-on minimap (M)
    this.overviewBtn = el(
      'button',
      { class: 'ws-overview ws-glass', type: 'button', 'aria-label': 'Overview (M)', 'data-tip': 'Overview · M', onclick: () => this.overview() },
      el('span', { class: 'ws-overview__ico', html: uiIcon('overview') }),
      el('span', { class: 'ws-overview__txt', text: 'Overview' }),
    );
    this.hud.append(this.overviewBtn);
    // Favorites (P): a star button in the corner opposite the Overview
    this.favBtn = el(
      'button',
      { class: 'ws-favbtn ws-glass', type: 'button', 'aria-label': 'Favorites (P)', 'aria-expanded': 'false', 'data-tip': 'Favorites · P', onclick: () => this.favPanel.toggle() },
      el('span', { class: 'ws-favbtn__ico', html: uiIcon('star-on') }),
      el('span', { class: 'ws-favbtn__txt', text: 'Favorites' }),
      el('b', { class: 'ws-favbtn__n', hidden: true }),
    );
    this.hud.append(this.favBtn);
    // north arrow for a turned Overview (the 2:1 World Map on tall screens)
    this.northEl = el('div', { class: 'ws-north ws-glass', role: 'img', 'aria-label': 'North', 'data-tip': 'North' }, el('i', { class: 'ws-north__arrow', html: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 16.5 13h-9z" fill="currentColor"/><path d="M12 20.5 7.5 13h9z" fill="currentColor" opacity=".35"/></svg>' }), el('b', { text: 'N' }));
    this.hud.append(this.northEl);
    // touch Overview: realm names as crisp HTML (the 3D name sprites smear at
    // phone pixel ratios from this far away)
    this.ovLabels = el('div', { class: 'ws-ovlabels', 'aria-hidden': 'true' });
    this.hud.append(this.ovLabels);
    this._ovLab = new Map();
    loadRegistries(() => this.inspector.open && this.inspector.render());
    if (root.classList.contains('is-touch')) {
      this.campad = new CameraPad(this);
      this.hud.append(this.campad.el);
    }
    this.parts = [this.topbar, this.toolbar, this.minimap, this.inspector, this.feed, this.kingdoms, this.favPanel, this.onboarding, this.ageChip];
    this._paintT = 0;

    // initial prefs (audio/time only when not forced by URL params)
    this.applyPrefs(true);

    // title screen
    if (game.params.title) {
      root.classList.add('is-intro');
      this.title = new TitleScreen(this);
    } else {
      root.classList.add('is-ready');
    }
    // a regional link opened where it cannot load (touch devices): say so once,
    // and let the address show the world that did load
    if (game.params.regionDropped) setTimeout(() => safe(() => this.noteRegionFallback(), null, 'region note'), 900);

    // input
    addEventListener('keydown', (e) => this.onKeyCapture(e), true);
    installSaveKeys(game); // (round 45) Ctrl/Cmd+S
    addEventListener('keydown', (e) => this.onKey(e));
    // On-screen keyboards: while a text field in the inspector has focus, lift the
    // sheet above the keyboard (visualViewport) and keep the field in view.
    const vv = window.visualViewport;
    if (vv) {
      const fit = () => {
        const a = document.activeElement;
        const typing = !!a && this.inspector.el.contains(a) && a.matches?.('input:not([type]), input[type=text], input[type=search], textarea');
        const kb = typing ? Math.max(0, Math.round(innerHeight - (vv.height + vv.offsetTop))) : 0;
        root.style.setProperty('--kb', kb + 'px');
        root.classList.toggle('has-kb', kb > 40);
        if (kb > 40) requestAnimationFrame(() => a.scrollIntoView?.({ block: 'nearest' }));
      };
      vv.addEventListener('resize', fit);
      vv.addEventListener('scroll', fit);
      root.addEventListener('focusin', () => setTimeout(fit, 60));
      root.addEventListener('focusout', () => setTimeout(fit, 60));
    }
    // typing in any field never reaches game hotkeys (Input, power slots, ...)
    root.addEventListener('keydown', (e) => {
      if (this.isTyping(e)) e.stopPropagation();
      // a focused control takes Space and Enter for itself (no pause, no hotkey)
      else if ((e.code === 'Space' || e.code === 'Enter' || e.code === 'NumpadEnter') && e.target !== root && e.target?.closest?.('button, a[href], [role="tab"], [role="switch"], [role="radio"]')) e.stopPropagation();
    });
    // mouse clicks should not leave focus on buttons (Space would re-trigger them)
    root.addEventListener('click', (e) => {
      const b = e.target.closest?.('button');
      if (b && e.detail > 0) b.blur();
    });
    // keep the brush cursor away while the pointer is over UI
    root.addEventListener('pointerover', (e) => {
      if (e.target !== root && game.input) game.input.mouse.inside = false;
    });
    game.events.on('world:regenerated', () => this.onRegenerated());
    this._lawT = new Map();
    game.events.on('laws', ({ key, value } = {}) => {
      if (key == null) {
        this.toast('World Laws restored to their defaults');
        return safe(() => game.notify('The World Laws are restored to their ancient defaults.', 'info'));
      }
      clearTimeout(this._lawT.get(key));
      this._lawT.set(
        key,
        setTimeout(() => {
          const def = lawDef(key);
          if (!def) return;
          const v = game.laws?.[key] ?? value;
          let text;
          if (def.type === 'bool') text = v ? `${def.label} allowed again: ${def.description.replace(/\.$/, '').replace(/^./, (c) => c.toLowerCase())}.` : `${def.label} forbidden by World Law.`;
          else if (def.labels) text = `${def.label} set to ${def.labels[Math.round(+v)] ?? v} by World Law.`;
          else text = +v === 0 ? `${def.label} stilled by World Law.` : `${def.label} set to ×${+(+v).toFixed(2)}.`;
          this.toast(text);
          safe(() => game.notify(text, 'info'));
        }, 650),
      );
    });
    this._powerCheckT = 2;
  }

  // ---------------------------------------------------------------- prefs
  loadPrefs() {
    try {
      return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }
  savePrefs(patch) {
    Object.assign(this.prefs, patch);
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(this.prefs));
    } catch {
      /* storage unavailable */
    }
  }
  applyPrefs(initial = false) {
    const g = this.game;
    const p = this.prefs;
    this.root.classList.toggle('no-blur', !this.blurOn());
    this.minimap.setVisible(p.minimap === true);
    this.root.classList.toggle('has-minimap', p.minimap === true);
    this.feed.el.classList.toggle('is-off', p.feed === false);
    if (initial) {
      const narrow = innerWidth <= 1000 || innerHeight <= 500;
      this.minimap.setCollapsed(p.mapCollapsed ?? narrow, true);
      if (g.params.audio !== false) {
        if (p.volume != null) safe(() => g.audio?.setVolume?.(p.volume));
        if (p.muted != null) safe(() => g.audio?.setMuted?.(p.muted));
      }
      if (p.powerSaver != null && g.params.power == null) safe(() => g.setPowerSaver?.(p.powerSaver));
      if (p.fpsCap != null && g.settings) g.settings.fpsCap = p.fpsCap;
      if (p.buses) for (const [bus, v] of Object.entries(p.buses)) safe(() => g.audio?.setBusVolume?.(bus, v));
      if (p.dockMin) this.toolbar.setMin(true);

      if (p.quality && !g.params.quality && g.pipeline?.quality !== p.quality) safe(() => g.pipeline?.setQuality?.(p.quality));
    }
  }

  // Frosted glass is costly where the GPU is emulated (SwiftShader / software
  // GL): default it off there, on everywhere else.
  softwareGL() {
    if (this._soft != null) return this._soft;
    this._soft = !!safe(() => {
      const gl = this.game.pipeline.renderer.getContext();
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const name = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '');
      return /swiftshader|llvmpipe|software|basic render/i.test(name);
    }, false);
    return this._soft;
  }
  blurOn() {
    return this.prefs.blur ?? !this.softwareGL();
  }

  // ---------------------------------------------------------------- flow
  reveal() {
    const r = this.root;
    r.classList.remove('is-intro');
    r.classList.add('is-ready', 'is-revealing');
    setTimeout(() => r.classList.remove('is-revealing'), 1800);
    this.title && (this.title.active = false);
    this.onboarding.start();
  }
  begin() {
    if (this.title?.active) this.title.begin();
  }

  // A toast with Undo, live for 10 seconds.
  undoToast(text, undo) {
    if (!this.undoEl) {
      this.undoEl = el(
        'div',
        { class: 'ws-undo ws-glass', role: 'status' },
        el('span', { class: 'ws-undo__txt' }),
        el('button', { class: 'ws-btn ws-btn--sm ws-undo__btn', type: 'button', text: 'Undo' }),
        el('i', { class: 'ws-undo__bar' }),
      );
      this.hud.append(this.undoEl);
    }
    const t = this.undoEl;
    t.querySelector('.ws-undo__txt').textContent = text;
    const btn = t.querySelector('.ws-undo__btn');
    btn.onclick = () => {
      clearTimeout(this._undoT);
      t.classList.remove('is-shown');
      safe(() => undo?.(), null, 'undo');
      this.toast('Undone', 1400);
    };
    btn.hidden = !undo;
    t.classList.remove('is-shown');
    void t.offsetWidth;
    t.classList.add('is-shown');
    clearTimeout(this._undoT);
    this._undoT = setTimeout(() => t.classList.remove('is-shown'), 10000);
  }

  toast(text, ms = 2200) {
    const t = this.toastEl;
    t.textContent = text;
    t.classList.add('is-shown');
    clearTimeout(this._toastT);
    this._toastT = setTimeout(() => t.classList.remove('is-shown'), ms);
  }

  // Fade to a veil, regenerate on the next frame, fade back.
  regenerate(seed, preset, civs, { quiet = false, after = null } = {}) {
    const g = this.game;
    const label = this.veil.querySelector('.ws-veil__label');
    // (a World Map region stays while the preset does: "Shaping Japan")
    const region = preset === g.params.preset ? g.params.region || null : null;
    label.textContent = preset === 'earth' ? earthLabel(region ? 1024 : null, region).replace(/ · .*$/, '') : `Seeding ${/^[aeiou]/i.test(PRESET_NAMES[preset] || '') ? 'an' : 'a'} ${PRESET_NAMES[preset] || 'new'} world`;
    this.veil.classList.add('is-shown');
    setTimeout(() => {
      requestAnimationFrame(() => {
        safe(() => g.regenerate(seed, preset, civs), null, 'regenerate');
        this._regenN = (this._regenN || 0) + 1; // new land: the overview frame is measured again
        g.params.civs = civs;
        after?.();
        safe(() => this.syncUrl(), null, 'url');
        if (!quiet) setTimeout(() => g.notify(preset === 'earth' ? `${region ? earthChoice(1024, region)?.name || 'The World Map' : 'The World Map'} rises from the deep. Seed ${seed}.` : `A new ${(PRESET_NAMES[preset] || 'world').toLowerCase()} rises from the deep. Seed ${seed}.`, 'good'), 400);
        setTimeout(() => this.veil.classList.remove('is-shown'), 120);
      });
    }, 360);
  }

  // The address bar follows a world changed in place (seed, landmass), so a
  // reload or a shared link brings back this world, not the one first opened.
  syncUrl() {
    const g = this.game;
    if (g._reloading || !window.history?.replaceState) return;
    const p = g.params;
    const q = new URLSearchParams(location.search);
    q.set('seed', p.seed);
    q.set('preset', p.preset);
    if (p.preset === 'earth' && p.region) {
      q.set('region', p.region);
      q.delete('size');
    } else {
      q.set('size', p.preset === 'earth' ? p.size : g.world.w);
      q.delete('region');
    }
    // (as on a reload: the count the map starts with by itself stays implicit)
    const auto = g.civ?.budget?.startVillages;
    if (p.civs == null || p.civs === 3 || p.civs === auto) q.delete('civs');
    else q.set('civs', p.civs);
    for (const k of ['cam', 'hour', 'ff']) q.delete(k);
    if (this.title?.active) q.delete('title');
    else q.set('title', '0');
    history.replaceState(history.state, '', `${location.pathname}?${q}${location.hash}`);
  }

  // Touch devices cannot load the regional maps (src/core/params.js validRegion):
  // the whole Earth loads instead; tell the player once and fix the address.
  noteRegionFallback() {
    const g = this.game;
    const id = g.params.regionDropped;
    if (!id) return;
    g.params.regionDropped = null;
    const r = earthRegion(id);
    const z = earthChoice(g.params.size);
    const what = `the whole Earth${z ? ` (${z.name})` : ''}`;
    const q = new URLSearchParams(location.search);
    q.delete('region');
    q.set('size', g.params.size);
    if (window.history?.replaceState) history.replaceState(history.state, '', `${location.pathname}?${q}${location.hash}`);
    // above the title screen when it is up
    const t = this.toastEl;
    t.classList.add('is-note');
    t.classList.toggle('is-front', !!this.title?.active);
    this.toast(r ? `${r.name} is a desktop-only map, so ${what} loaded instead` : `There is no regional map called “${id}”, so ${what} loaded instead`, 5200);
    setTimeout(() => t.classList.remove('is-note', 'is-front'), 5700);
  }

  onRegenerated() {
    this.inspector.close();
    this.feed.clear();
    this.chronicle.entries.length = 0;
    if (this.chronicle.open) this.chronicle.renderAll();
    this.topbar.refreshWorld();
    this.minimap.markAll();
    if (this.kingdoms.open) this.kingdoms.render();
  }

  reset() {
    /* handled by the 'world:regenerated' event */
  }

  // Frame the whole map between the top bar and the (folded) dock: solve the
  // camera distance and target offset from the real FOV and aspect so all four
  // corners are on screen, at a steeper pitch. Press again to return.
  overview() {
    const g = this.game;
    const rig = g.cameraRig;
    if (this._overview) return this.exitOverview(true);
    const prev = { x: rig.goal.x, z: rig.goal.z, dist: rig.goal.dist, yaw: rig.goal.yaw, follow: rig.follow, maxDist: rig.maxDist, dockMin: this.toolbar.el.classList.contains('is-min') };
    // fold the tray first so the usable band is measured with it folded
    this.root.classList.add('is-overview');
    if (!prev.dockMin && !this.toolbar.isDrawer()) this.toolbar.setMin(true);
    if (this.toolbar.isDrawer()) this.toolbar.toggleDrawer(false);
    this._overview = { ...prev, dist: prev.dist, target: 0 };
    rig.follow = null;
    this.fitOverview();
    this.syncOverviewBtn();
    g.audio?.play?.('ui-click', { volume: 0.45 });
  }

  // Solve the Overview framing for the screen as it is now (also after a resize or
  // a turn of the phone while the Overview is open). The map stays north up.
  // A landscape screen fits all of the land; a portrait one fits the land's
  // height (the land fills the screen top to bottom) and centres on the stretch
  // with the most land, the rest a pan away to either side.
  fitOverview() {
    const g = this.game;
    const rig = g.cameraRig;
    const W = g.world;
    if (!this._overview) return;
    if (!this.toolbar.el.classList.contains('is-min') && !this.toolbar.isDrawer()) this.toolbar.setMin(true);
    this.placeBackPill(true);
    const vw = innerWidth,
      vh = innerHeight;
    const topR = this.topbar.el.getBoundingClientRect();
    const ovR = this.overviewBtn.getBoundingClientRect();
    const pillBottom = ovR.height && ovR.top < innerHeight * 0.4 ? ovR.bottom : 0;
    const dockR = this.toolbar.panel.getBoundingClientRect();
    // short screens (phone landscape) use tight margins: every pixel of height counts
    const short = vh <= 500;
    const top = Math.min(vh * 0.45, Math.max(topR.bottom, pillBottom) + (short ? 4 : 12));
    // on drawer layouts (phones, short landscape) and touch tablets the dock folds
    // away during Overview (hud5.css, hud7.css), so the map may use the full height
    const dockGone = matchMedia('(max-width: 720px), (max-height: 500px)').matches || this.root.classList.contains('is-touch');
    const bottom = dockGone ? vh - (short ? 4 : 10) : Math.max(vh * 0.6, (dockR.top > vh * 0.5 ? dockR.top : vh) - 12);
    const left = short ? 6 : 12,
      right = vw - (short ? 6 : 12);
    // the outline carries a shore margin; on short screens that margin may slip under the edges
    const tol = short ? 16 : 0;
    // portrait: height first (the sides may run off screen; panning reaches them)
    const tall = vh > vw * 1.05;
    const north = Math.round(rig.goal.yaw / (Math.PI * 2)) * Math.PI * 2;
    const bias = THREE.MathUtils.degToRad(innerHeight <= 500 ? 15 : 8);
    const pitch = THREE.MathUtils.degToRad(70) + bias;
    const cam = new THREE.PerspectiveCamera(rig.camera.fov, vw / vh, 1, 1e6);
    const v = new THREE.Vector3();
    // frame the land, not the empty ocean around it (a continent fills the
    // screen instead of floating in a blue square)
    const box = this.landBox();
    const cx = (box.x0 + box.x1) / 2,
      cz = (box.z0 + box.z1) / 2;
    const ty = Math.max(0, W.heightAt(cx, cz)) * 0.6;
    // the coastline's outline (not the box corners, which are open sea): the
    // corners of the world may slip under the HUD, the land may not
    const corners = this._landOutline || [
      [box.x0, box.z0],
      [box.x1, box.z0],
      [box.x0, box.z1],
      [box.x1, box.z1],
    ];
    const place = (d, tx, tz) => {
      const horiz = Math.cos(pitch) * d;
      cam.position.set(tx + Math.sin(north) * horiz, ty + Math.sin(pitch) * d, tz + Math.cos(north) * horiz);
      cam.lookAt(tx, ty, tz);
      cam.updateMatrixWorld();
    };
    const fits = (d, tx, tz) => {
      place(d, tx, tz);
      for (const [x, z] of corners) {
        v.set(x, 0, z).project(cam);
        const sx = (v.x * 0.5 + 0.5) * vw,
          sy = (-v.y * 0.5 + 0.5) * vh;
        if (v.z > 1 || sy < top - tol || sy > bottom + tol) return false;
        if (!tall && (sx < left - tol || sx > right + tol)) return false;
      }
      return true;
    };
    let best = null;
    const span = box.z1 - box.z0;
    for (let k = -10; k <= 10; k++) {
      // slide the target along the view direction (perspective puts the far edge higher)
      const off = (k / 40) * span;
      const tx = cx - Math.sin(north) * off,
        tz = cz - Math.cos(north) * off;
      let lo = 5,
        hi = Math.max(W.w, W.h) * 12;
      if (!fits(hi, tx, tz)) continue;
      for (let it = 0; it < 26; it++) {
        const m = (lo + hi) / 2;
        if (fits(m, tx, tz)) hi = m;
        else lo = m;
      }
      if (!best || hi < best.d) best = { d: hi, tx, tz };
    }
    if (!best) best = { d: rig.maxDist, tx: W.w / 2, tz: W.h / 2 };
    const d = best.d * 1.02;
    if (tall && this._landCols?.length) {
      // how much of the map's width the screen holds at the target, then the
      // window over the land's columns that holds the most land
      place(d, best.tx, best.tz);
      v.set(best.tx + 100, ty, best.tz).project(cam);
      const pxPerUnit = Math.max(1e-6, ((v.x * 0.5 + 0.5) * vw - vw / 2) / 100);
      const half = (right - left) / 2 / pxPerUnit;
      if (box.x1 - box.x0 > half * 2) {
        const cols = this._landCols;
        let bestX = cx,
          bestN = -1;
        const stepX = Math.max(1, (box.x1 - box.x0) / 192);
        for (let x = box.x0 + half; x <= box.x1 - half + 1e-6; x += stepX) {
          let n = 0;
          for (const c of cols) if (c.x >= x - half && c.x <= x + half) n += c.n;
          if (n > bestN || (n === bestN && Math.abs(x - cx) < Math.abs(bestX - cx))) {
            bestN = n;
            bestX = x;
          }
        }
        best.tx = bestX;
      }
    }
    this._overview.target = d;
    // maxDist = d makes the rig's auto-pitch reach its top (70°) exactly at d,
    // so pitch + bias equals the 78° the fit was solved for
    rig.maxDist = d;
    rig.goal.x = best.tx;
    rig.goal.z = best.tz;
    rig.goal.dist = d;
    rig.goal.yaw = north;
    this._biasGoal = bias;
  }

  // Bounding box of the land (above sea level) plus a small shore margin, cached per world.
  landBox() {
    const W = this.game.world;
    const key = `${W.w}x${W.h}:${this.game.params?.seed}:${this.game.params?.preset}:${this.game.params?.region || ''}:${this._regenN || 0}`;
    if (this._landBox?.key === key) {
      this._landOutline = this._landBox.outline;
      this._landCols = this._landBox.cols;
      return this._landBox.box;
    }
    const n = 96;
    const sx = W.w / n,
      sz = W.h / Math.max(8, Math.round((n * W.h) / W.w));
    let x0 = Infinity,
      z0 = Infinity,
      x1 = -Infinity,
      z1 = -Infinity;
    const rowMin = new Map(),
      rowMax = new Map(),
      colMin = new Map(),
      colMax = new Map(),
      colN = new Map();
    for (let z = sz / 2; z < W.h; z += sz)
      for (let x = sx / 2; x < W.w; x += sx) {
        const h = safe(() => W.heightAt(x, z), 0, 'land box');
        if (h > SEA_LEVEL + 0.05) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (z < z0) z0 = z;
          if (z > z1) z1 = z;
          if (!(rowMin.get(z) <= x)) rowMin.set(z, x);
          if (!(rowMax.get(z) >= x)) rowMax.set(z, x);
          if (!(colMin.get(x) <= z)) colMin.set(x, z);
          if (!(colMax.get(x) >= z)) colMax.set(x, z);
          colN.set(x, (colN.get(x) || 0) + 1);
        }
      }
    // outline: the outermost land sample of every row and column, pushed out by a shore margin
    const out = [];
    const mo = Math.max(W.w, W.h) * 0.035 + Math.max(sx, sz);
    const push = (x, z, dx, dz) => out.push([Math.max(0, Math.min(W.w, x + dx * mo)), Math.max(0, Math.min(W.h, z + dz * mo))]);
    for (const [z, x] of rowMin) push(x, z, -1, 0);
    for (const [z, x] of rowMax) push(x, z, 1, 0);
    for (const [x, z] of colMin) push(x, z, 0, -1);
    for (const [x, z] of colMax) push(x, z, 0, 1);
    this._landOutline = out.length >= 4 ? out : null;
    let box;
    if (!Number.isFinite(x0)) box = { x0: 0, z0: 0, x1: W.w, z1: W.h };
    else {
      const m = Math.max(W.w, W.h) * 0.04 + Math.max(sx, sz);
      box = { x0: Math.max(0, x0 - m), z0: Math.max(0, z0 - m), x1: Math.min(W.w, x1 + m), z1: Math.min(W.h, z1 + m) };
      // never zoom into a sliver: keep at least 45% of the world in view
      for (const [a, b, size] of [
        ['x0', 'x1', W.w],
        ['z0', 'z1', W.h],
      ]) {
        const need = size * 0.45 - (box[b] - box[a]);
        if (need > 0) {
          box[a] = Math.max(0, box[a] - need / 2);
          box[b] = Math.min(size, box[b] + need / 2);
        }
      }
    }
    // land samples per column: a portrait Overview centres on the stretch with the most land
    this._landCols = [...colN].map(([x, n]) => ({ x, n }));
    this._landBox = { key, box, outline: this._landOutline, cols: this._landCols };
    return box;
  }

  // Touch Overview: the Back pill sits just below whatever occupies the top
  // centre (clock, age chip), measured rather than guessed per device; on short
  // landscape screens it moves to the bottom-right corner, out of the map's way.
  placeBackPill(on) {
    const b = this.overviewBtn;
    b.style.top = '';
    if (!on || !this.root.classList.contains('is-touch') || innerHeight <= 500) return;
    let y = 0;
    for (const e of [this.topbar.el, this.ageChip?.el]) {
      const r = e?.getBoundingClientRect?.();
      if (!r || !r.height || r.top > innerHeight * 0.3) continue;
      if (e === this.topbar.el) {
        // only the parts of the top bar over the centre column count
        for (const c of e.querySelectorAll(':scope > *')) {
          const q = c.getBoundingClientRect();
          if (q.height && q.left < innerWidth * 0.62 && q.right > innerWidth * 0.38) y = Math.max(y, q.bottom);
        }
      } else if (r.left < innerWidth * 0.62 && r.right > innerWidth * 0.38) y = Math.max(y, r.bottom);
    }
    b.style.top = Math.round((y || 60) + 10) + 'px';
  }

  exitOverview(restoreView) {
    const rig = this.game.cameraRig;
    const p = this._overview;
    if (!p) return;
    this._overview = null;
    this.placeBackPill(false);
    rig.maxDist = p.maxDist;
    if (restoreView) {
      rig.goal.x = p.x;
      rig.goal.z = p.z;
      rig.goal.dist = Math.min(p.dist, p.maxDist);
      rig.goal.yaw = p.yaw;
      if (p.follow && p.follow.alive !== false) rig.follow = p.follow;
    } else rig.goal.dist = Math.min(rig.goal.dist, p.maxDist);
    this._biasGoal = 0;
    this.root.classList.remove('is-overview');
    if (!p.dockMin && !this.toolbar.isDrawer()) this.toolbar.setMin(false);
    this.syncOverviewBtn();
    this.game.audio?.play?.('ui-click', { volume: 0.4 });
  }

  syncOverviewBtn() {
    const on = !!this._overview;
    this.overviewBtn.querySelector('.ws-overview__txt').textContent = on ? 'Back' : 'Overview';
    this.overviewBtn.querySelector('.ws-overview__ico').innerHTML = uiIcon(on ? 'collapse' : 'expand');
    this.overviewBtn.setAttribute('aria-label', on ? 'Back to your view (M)' : 'Overview (M)');
    this.overviewBtn.dataset.tip = on ? 'Back · M' : 'Overview · M';
  }

  // per-frame: ease the overview pitch, leave overview when the player dives in
  updateOverview(dt) {
    const rig = this.game.cameraRig;
    const goal = this._biasGoal ?? 0;
    if (Math.abs((rig.cur.pitchBias || 0) - goal) > 1e-4) {
      const k = 1 - Math.exp(-dt * 4);
      rig.cur.pitchBias = (rig.cur.pitchBias || 0) + (goal - (rig.cur.pitchBias || 0)) * k;
      rig.goal.pitchBias = rig.cur.pitchBias;
    }
    if (this._overview && rig.goal.dist < this._overview.target * 0.6) this.exitOverview(false);
    // the north arrow shows while the view is turned away from north (Overview or after it)
    const yaw = rig.cur.yaw || 0;
    const off = Math.abs(Math.atan2(Math.sin(yaw), Math.cos(yaw)));
    const show = off > 0.35 && !!this._overview;
    if (show !== this._northOn) {
      this._northOn = show;
      this.northEl.classList.toggle('is-shown', show);
      const b = this.northEl.querySelector('b');
      if (show && this._northHint) {
        // the 3.6 s explanation starts when the badge appears, not when Overview was asked for
        this._northHint = false;
        b.textContent = 'North is to the right';
        this.northEl.classList.add('is-wide');
        clearTimeout(this._northT);
        this._northT = setTimeout(() => {
          b.textContent = 'N';
          this.northEl.classList.remove('is-wide');
        }, 3600);
      } else if (!show) {
        clearTimeout(this._northT);
        b.textContent = 'N';
        this.northEl.classList.remove('is-wide');
      }
    }
    if (show) this.northEl.firstChild.style.transform = `rotate(${(yaw * 180) / Math.PI}deg)`;
  }

  updateOverviewLabels() {
    const on = !!this._overview && !this.root.classList.contains('is-photo') && !this.title?.active;
    this.ovLabels.classList.toggle('is-shown', on);
    if (!on) {
      if (this._ovLabOn) {
        this._ovLabOn = false;
        for (const e of this._ovLab.values()) e.remove();
        this._ovLab.clear();
      }
      return;
    }
    // (round 41) the names come in once the camera has come to rest after
    // the flight out to the Overview, and while it stays still each keeps
    // its place (SOUTH KOREA's name moved while the camera stood still)
    const camNow = this.game.cameraRig.camera;
    const sig = (this._ovSig ||= new Float64Array(7));
    const cp = camNow.position,
      cq = camNow.quaternion;
    const cur = [cp.x, cp.y, cp.z, cq.x, cq.y, cq.z, cq.w];
    let moved = !this._ovLabOn;
    for (let i = 0; i < 7; i++) if (Math.abs(cur[i] - sig[i]) > (i < 3 ? 0.02 : 1e-4)) moved = true;
    if (moved) {
      sig.set(cur);
      this._ovStillT = performance.now();
    }
    const tNow = performance.now();
    if (!this._ovLabOn) {
      this.ovLabels.classList.add('is-settling');
      this._ovOnT = tNow;
    }
    this._ovStill = tNow - (this._ovStillT || 0) > 350;
    // (shown at the latest 1.6 s in, should the camera never quite rest)
    if ((this._ovStill || tNow - this._ovOnT > 1600) && this.ovLabels.classList.contains('is-settling')) this.ovLabels.classList.remove('is-settling');
    this._ovLabOn = true;
    const g = this.game;
    const L = g.buildings?.labels;
    // the sprite names step aside while the HTML ones show
    for (const m of [L?.kLabels, L?.vLabels]) if (m?.values) for (const s of m.values()) if (s) s.visible = false;
    const cam = g.cameraRig.camera;
    const v = (this._ovV ||= new THREE.Vector3());
    const seen = new Set();
    const W = innerWidth,
      H = innerHeight;
    const items = [];
    for (const k of g.civ?.kingdoms || []) {
      if (!k || k.alive === false) continue;
      const cap = g.civ.villages?.[k.capital];
      if (!cap || cap.alive === false) continue;
      seen.add(k.id);
      const at = this.realmAnchor(k, cap);
      let e = this._ovLab.get(k.id);
      if (!e) {
        e = el('span', { class: 'ws-ovlabel' }, el('i'), el('b'));
        this._ovLab.set(k.id, e);
        this.ovLabels.append(e);
      }
      const name = String(k.name || '');
      if (e.dataset.n !== name) {
        e.dataset.n = name;
        e.lastChild.textContent = name;
        e._w = 0; // measure again
        e._hit = null;
      }
      e.style.setProperty('--k', hexCss(k.color));
      v.set(at.x, Math.max(0, g.world.heightAt(at.x, at.z)) + 2, at.z).project(cam);
      const vis = v.z < 1 && Math.abs(v.x) < 1.05 && Math.abs(v.y) < 1.05;
      if (!vis) {
        e.hidden = true;
        continue;
      }
      let pop = 0;
      for (const vid of k.villages || []) pop += g.civ.villages?.[vid]?.pop || 0;
      items.push({ e, kid: k.id, sx: (v.x * 0.5 + 0.5) * W, sy: (-v.y * 0.5 + 0.5) * H, prio: (k.villages?.length || 0) * 1000 + pop });
    }
    this.layoutOverviewLabels(items, W, H);
    for (const [id, e] of this._ovLab) if (!seen.has(id)) (e.remove(), this._ovLab.delete(id));
  }

  // Where a realm's name goes in Overview: the middle of its own land (the owned
  // tiles' centroid, or the owned land tile nearest it), refreshed every 2 s.
  // Place the Overview's realm names without overlaps: the largest realms
  // first, each name on its realm's centre if free, else nudged to a nearby
  // spot that still touches it, else drawn a little smaller, else reduced to
  // its banner pin; names keep clear of the HUD and the screen edges.
  layoutOverviewLabels(items, W, H) {
    const now = performance.now();
    if (!this._ovHud || now - this._ovHudT > 1000 || this._ovHudW !== W || this._ovHudH !== H) {
      this._ovHudT = now;
      this._ovHudW = W;
      this._ovHudH = H;
      const hud = (this._ovHud = []);
      try {
        // only what can be seen: faded-out panels and hints keep their boxes,
        // and a container's box (the dock's, say) is wider than what it shows
        const shown = [];
        for (const n of this.root.querySelectorAll('.ws-glass, [class*="topbar"], [class*="toolbar"], [class*="dock"], [class*="feed"], [class*="minimap"], [class*="panel"]')) {
          if (this.ovLabels.contains(n)) continue;
          const r = n.getBoundingClientRect();
          if (!(r.width > 4 && r.height > 4 && r.width < W * 0.95 && r.height < H * 0.95)) continue;
          let op = 1;
          for (let a = n; a && a !== this.root && op > 0.05; a = a.parentElement) {
            const cs = getComputedStyle(a);
            if (cs.visibility === 'hidden' || cs.display === 'none') op = 0;
            else op *= +cs.opacity;
          }
          if (op > 0.05) shown.push([n, r]);
        }
        for (const [n, r] of shown) if (!shown.some(([m]) => m !== n && n.contains(m))) hud.push(r);
      } catch {
        /* no layout */
      }
    }
    // sizes are read once per name (one layout pass for all that changed)
    for (const it of items) {
      const e = it.e;
      if (e.hidden) e.hidden = false;
      if (!e._w) e.classList.remove('is-pin');
    }
    for (const it of items) {
      const e = it.e;
      if (!e._w) {
        e._w = e.offsetWidth || 60;
        e._h = e.offsetHeight || 18;
      }
    }
    items.sort((a, b) => b.prio - a.prio);
    for (const it of items) it.hit = null;
    const placed = [];
    const M = 6,
      GAP = 3;
    const free = (l, t, r, b) => {
      if (l < M || t < M || r > W - M || b > H - M) return false;
      for (const o of placed) if (l < o.r + GAP && r > o.l - GAP && t < o.b + GAP && b > o.t - GAP) return false;
      for (const h of this._ovHud) if (l < h.right && r > h.left && t < h.bottom && b > h.top) return false;
      return true;
    };
    // is (x, y) nearer this realm's centre than any other realm's? (a name
    // nudged aside must not come to rest over a neighbour)
    const ownNearest = (it, x, y) => {
      const d0 = (x - it.sx) ** 2 + (y - it.sy) ** 2;
      for (const o of items) if (o !== it && (x - o.sx) ** 2 + (y - o.sy) ** 2 < d0) return false;
      return true;
    };
    const coversOther = (it, l, t, r, b) => {
      for (const o of items) if (o !== it && o.sx > l - 3 && o.sx < r + 3 && o.sy > t - 3 && o.sy < b + 3) return true;
      return false;
    };
    const put = (it, hit, mode) => {
      it.hit = hit;
      it.mode = mode;
      placed.push({ l: hit.x - hit.w / 2, t: hit.y - hit.h / 2, r: hit.x + hit.w / 2, b: hit.y + hit.h / 2 });
    };
    // (round 35) who holds the ground under a point of the screen: a realm
    // id, -1 the sea, -2 unclaimed land, -3 off the map. Names are placed so
    // that they lie over their own land and the sea, not a neighbor's land.
    const g = this.game,
      wd = g.world,
      cam = g.cameraRig.camera;
    const camP = cam.position;
    const ray = (this._ovRay ||= new THREE.Vector3());
    const memo = new Map();
    // (round 37) the points whose answer is unclaimed land that counts as
    // the nearest town's realm's
    const unowned = new Set();
    const ownerAt = (x, y) => {
      const key = Math.round(x / 3) * 4096 + Math.round(y / 3);
      const m = memo.get(key);
      if (m !== undefined) return m;
      let o = -3;
      ray.set((x / W) * 2 - 1, -((y / H) * 2 - 1), 0.5).unproject(cam).sub(camP);
      if (ray.y < -1e-6 && wd?.owner) {
        let t = (0 - camP.y) / ray.y;
        for (let i = 0; i < 2; i++) {
          const hx = geoWrapX(wd, camP.x + ray.x * t),
            hz = camP.z + ray.z * t;
          if (!wd.inBounds?.(Math.floor(hx), Math.floor(hz))) break;
          t = (Math.max(0, wd.surfaceAt(hx, hz)) - camP.y) / ray.y;
        }
        const tx = Math.floor(geoWrapX(wd, camP.x + ray.x * t)),
          tz = Math.floor(camP.z + ray.z * t);
        if (wd.inBounds?.(tx, tz)) {
          const id = wd.owner[tz * wd.w + tx];
          // (unclaimed land counts as the nearest town's realm's: at the start
          // most of the land is unclaimed, and VIETNAM rested over China)
          o = id >= 0 ? id : wd.isWater?.(tx, tz) ? -1 : (g.buildings?.labels?.nearRealm?.(tx, tz) ?? -2);
          if (id < 0 && o >= 0) unowned.add(key);
        }
      }
      memo.set(key, o);
      return o;
    };
    const isUnowned = (x, y) => unowned.has(Math.round(x / 3) * 4096 + Math.round(y / 3));
    // how many sevenths of a name's middle line lie over another realm's land
    // (round 37: a seventh over its unclaimed land counts a third: at the
    // start most of the land is unclaimed, and NORTH KOREA centred on the
    // peninsula, its ends over the Liaodong coast, lost to a name pinned by
    // its banner and running out over the Sea of Japan)
    const overOthers = (it, x, y, w) => {
      let n = 0;
      for (let i = 0; i < 7; i++) {
        const px = x - w / 2 + (w * (i + 0.5)) / 7;
        const o = ownerAt(px, y);
        if (o >= 0 && o !== it.kid) n += isUnowned(px, y) ? 1 / 3 : 1;
      }
      return n;
    };
    // 1. names on their realm's centre (the plate covers it, its middle over
    // the realm's own land), or pinned there by their banner with the name
    // running east; largest realms first. Each
    // spot is scored and the best taken: 3 for each seventh of the name over
    // a neighbor's land (1 over its unclaimed land), 2 for the banner over the
    // sea or a neighbor's unclaimed land (4 over its own), 4 for a pinned
    // spot while the centred one is free (else 1), 1 for the smaller size, 5
    // for covering another realm's centre;
    // past 7 the name goes out with a leader line instead
    // (round 41) with the camera still, a name keeps the place it holds,
    // to the pixel, while that place stays free and its realm's centre (as
    // the realm grows) stays within 20 px of where it was when the name was
    // placed; only then does it look for another
    const leaders = [];
    if (this._ovStill)
      for (const it of items) {
        const e = it.e,
          p = e._hit;
        if (!p || !e._mode || Math.hypot(it.sx - p.ax, it.sy - p.ay) > 20) continue;
        const x = p.x,
          y = p.y;
        const l = x - p.w / 2,
          t = y - p.h / 2,
          r = x + p.w / 2,
          b = y + p.h / 2;
        if (!free(l, t, r, b) || (e._mode !== 'pin' && coversOther(it, l, t, r, b))) continue;
        put(it, { x, y, w: p.w, h: p.h, sc: p.sc, i: p.i, cost: p.cost }, e._mode);
        it.held = p;
        if (e._mode === 'far') leaders.push([it.sx, it.sy, Math.min(r, Math.max(l, it.sx)), Math.min(b, Math.max(t, it.sy))]);
      }
    for (const it of items) {
      const e = it.e;
      if (it.hit) continue;
      let best = null;
      // the spot held last frame is tried first and kept while it scores
      // about as well as it did
      const prev = e._mode === 'near' ? e._spot : null;
      for (const sc of [1, 0.84]) {
        const w = e._w * sc,
          h = e._h * sc;
        // the banner's middle from the name's left edge (padding 7 px, 10 px wide)
        const bi = 12 * sc;
        const cand = [];
        for (let i = 0; i < OV_NEAR.length; i++) {
          const [dx, dy] = OV_NEAR[i];
          // a name at a screen edge slides inward, still over its centre
          const x = Math.min(W - M - w / 2, Math.max(M + w / 2, it.sx + dx * w));
          if (Math.abs(x - it.sx) > w / 2 - 8) continue;
          cand.push({ x, y: it.sy + dy * h, i, flag: false });
        }
        for (let j = 0; j < OV_FLAG.length; j++) cand.push({ x: it.sx + w / 2 - bi, y: it.sy + OV_FLAG[j] * h, i: 50 + j, flag: true });
        const pi = prev != null && e._sc === sc ? cand.findIndex((c) => c.i === prev) : -1;
        if (pi > 0) cand.unshift(cand.splice(pi, 1)[0]);
        // (round 37) is the spot centred on the realm free at this size?
        const c0 = cand.find((c) => c.i === 0);
        const zeroFree = !!c0 && free(c0.x - w / 2, c0.y - h / 2, c0.x + w / 2, c0.y + h / 2);
        for (let ci = 0; ci < cand.length; ci++) {
          const c = cand[ci];
          const l = c.x - w / 2,
            t = c.y - h / 2,
            r = c.x + w / 2,
            b = c.y + h / 2;
          if (!free(l, t, r, b)) continue;
          // (round 37) a name moved off its realm's centre keeps its middle
          // over land, its realm's own or still unclaimed: SOUTH KOREA slid
          // west over the Yellow Sea, its right end just touching the
          // peninsula; with no such spot free it goes out with a leader line
          if (!c.flag && c.i > 0) {
            const mo = ownerAt(c.x, c.y);
            if (mo !== it.kid && (mo < 0 || !isUnowned(c.x, c.y))) continue;
          }
          const cov = coversOther(it, l, t, r, b);
          if (c.flag && cov) continue;
          // (round 37: a pinned spot costs 4 while the centred spot is free,
          // so a name centred on its land with its ends over the sea or a
          // neighbor's unclaimed land wins; else 1, as before)
          let cost = (sc === 1 ? 0 : 1) + (c.flag ? (zeroFree ? 4 : 1) : 0) + (cov ? 5 : 0) + ci * 0.01;
          const bo = ownerAt(l + bi, c.y);
          if (c.flag && bo !== it.kid && Math.hypot(l + bi - it.sx, c.y - it.sy) > 6) continue;
          if (bo !== it.kid) cost += bo >= 0 && !isUnowned(l + bi, c.y) ? 4 : 2;
          if (best && cost >= best.cost) continue;
          cost += 3 * overOthers(it, c.x, c.y, w);
          const keep = ci === 0 && pi >= 0 && cost <= (e._cost ?? 0) + 1.5;
          if (!best || cost < best.cost || keep) best = { x: c.x, y: c.y, w, h, sc, i: c.i, cost };
          if (keep || cost < 0.5) break;
        }
        if (best && best.cost < 0.5) break;
      }
      if (best && best.cost <= 7) put(it, best, 'near');
    }
    // 2. the rest go out into open ground or sea nearby, joined to their
    // realm's centre by a thin leader line; never over another realm's centre
    // and, where it can be helped, not over a neighbor's land
    // (round 39) ...nor with its leader line through another name or across
    // another leader: on the Vast World Map SOUTH KOREA hung under ROC, its
    // leader running down past ROC's plate, and it read as Taiwan's
    const cross = (ax, ay, bx, by, cx, cy, dx, dy) => {
      const d1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax),
        d2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax),
        d3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx),
        d4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
      return d1 * d2 < 0 && d3 * d4 < 0;
    };
    // how many names and leaders the line from (ax, ay) to (bx, by) runs through
    const crossings = (ax, ay, bx, by) => {
      let n = 0;
      for (const o of placed) {
        const l = o.l + 1,
          t = o.t + 1,
          r = o.r - 1,
          b = o.b - 1;
        if (Math.max(ax, bx) < l || Math.min(ax, bx) > r || Math.max(ay, by) < t || Math.min(ay, by) > b) continue;
        const inside = (x, y) => x > l && x < r && y > t && y < b;
        if (inside(ax, ay) || inside(bx, by) || cross(ax, ay, bx, by, l, t, r, t) || cross(ax, ay, bx, by, l, b, r, b) || cross(ax, ay, bx, by, l, t, l, b) || cross(ax, ay, bx, by, r, t, r, b)) n++;
      }
      for (const q of leaders) if (cross(ax, ay, bx, by, q[0], q[1], q[2], q[3])) n++;
      return n;
    };
    for (const it of items) {
      if (it.hit) continue;
      const e = it.e;
      let best = null;
      for (const sc of [0.84, 1]) {
        const w = e._w * sc,
          h = e._h * sc;
        for (let ri = 0; ri < OV_RINGS.length; ri++) {
          const r = OV_RINGS[ri] * h;
          for (let ai = 0; ai < OV_ANGLES.length; ai++) {
            const [c, sn] = OV_ANGLES[ai];
            const x = it.sx + c * (r + (w / 2) * Math.abs(c)),
              y = it.sy + sn * (r + (h / 2) * Math.abs(sn));
            const l = x - w / 2,
              t = y - h / 2,
              rr = x + w / 2,
              bb = y + h / 2;
            if (!free(l, t, rr, bb) || coversOther(it, l, t, rr, bb)) continue;
            // shortest leader wins; resting nearer a neighbour costs extra,
            // and the spot held last frame is kept unless clearly beaten
            let cost = r + (ownNearest(it, x, y) ? 0 : 40) + (sc === 1 ? 0 : 6);
            if (e._mode === 'far' && e._spot === ri * 100 + ai && e._sc === sc) cost -= 12;
            if (best && cost >= best.cost) continue;
            // (round 39) a leader through another name or leader costs a
            // ring or two farther out
            const ex = Math.min(rr, Math.max(l, it.sx)),
              ey = Math.min(bb, Math.max(t, it.sy));
            cost += 80 * crossings(it.sx, it.sy, ex, ey);
            if (best && cost >= best.cost) continue;
            cost += 10 * overOthers(it, x, y, w);
            if (!best || cost < best.cost) best = { x, y, w, h, sc, i: ri * 100 + ai, cost };
          }
          if (best && best.cost < OV_RINGS[Math.min(ri + 1, OV_RINGS.length - 1)] * h) break;
        }
      }
      if (best) {
        put(it, best, 'far');
        const ex = Math.min(best.x + best.w / 2, Math.max(best.x - best.w / 2, it.sx)),
          ey = Math.min(best.y + best.h / 2, Math.max(best.y - best.h / 2, it.sy));
        leaders.push([it.sx, it.sy, ex, ey]);
      }
    }
    // 3. still no room: the realm's banner pin marks it
    for (const it of items) {
      if (it.hit) continue;
      const w = 18,
        h = 18;
      for (const [dx, dy] of [[0, 0], [0, -1], [0, 1], [-1, 0], [1, 0]]) {
        const x = it.sx + dx * w,
          y = it.sy + dy * h;
        if (free(x - w / 2, y - h / 2, x + w / 2, y + h / 2)) {
          put(it, { x, y, w, h, sc: 1, i: null }, 'pin');
          break;
        }
      }
    }
    // draw: names, and leader lines with a dot on each displaced realm's centre
    let lines = '',
      dots = '';
    for (const it of items) {
      const e = it.e,
        hit = it.hit;
      if (!hit) {
        e.hidden = true;
        e._spot = null;
        e._mode = null;
        e._hit = null;
        continue;
      }
      // (the realm's centre where the name was placed, kept while it holds)
      e._hit = { x: hit.x, y: hit.y, w: hit.w, h: hit.h, sc: hit.sc, i: hit.i, cost: hit.cost ?? 0, ax: it.held ? it.held.ax : it.sx, ay: it.held ? it.held.ay : it.sy };
      const pin = it.mode === 'pin';
      if (e.classList.contains('is-pin') !== pin) e.classList.toggle('is-pin', pin);
      e._spot = hit.i;
      e._sc = hit.sc;
      e._cost = hit.cost ?? 0;
      e._mode = it.mode;
      e.style.transform = `translate(${Math.round(hit.x)}px, ${Math.round(hit.y)}px) translate(-50%, -50%)${hit.sc !== 1 ? ` scale(${hit.sc})` : ''}`;
      if (it.mode === 'far') {
        // from the centre to the nearest point of the name's plate
        const ex = Math.min(hit.x + hit.w / 2, Math.max(hit.x - hit.w / 2, it.sx)),
          ey = Math.min(hit.y + hit.h / 2, Math.max(hit.y - hit.h / 2, it.sy));
        lines += `M${it.sx.toFixed(1)} ${it.sy.toFixed(1)}L${ex.toFixed(1)} ${ey.toFixed(1)}`;
        dots += `M${(it.sx + 2.6).toFixed(1)} ${it.sy.toFixed(1)}a2.6 2.6 0 1 0 -5.2 0a2.6 2.6 0 1 0 5.2 0`;
      }
    }
    if (!this._ovSvg) {
      const NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('class', 'ws-ovlines');
      for (const c of ['ws-ovlines__under', 'ws-ovlines__line', 'ws-ovlines__dot']) {
        const pth = document.createElementNS(NS, 'path');
        pth.setAttribute('class', c);
        svg.append(pth);
      }
      this.ovLabels.prepend(svg);
      this._ovSvg = svg;
    }
    if (this._ovLines !== lines + dots) {
      this._ovLines = lines + dots;
      const [under, line, dot] = this._ovSvg.children;
      under.setAttribute('d', lines);
      line.setAttribute('d', lines);
      dot.setAttribute('d', dots);
    }
  }

  realmAnchor(k, cap) {
    const g = this.game;
    const W = g.world;
    const now = performance.now();
    if (!this._anch || now - this._anch.t > 2000) {
      const acc = new Map();
      const own = W.owner;
      if (own && own.length === W.w * W.h) {
        const step = Math.max(2, Math.round(Math.max(W.w, W.h) / 160));
        for (let ty = 0; ty < W.h; ty += step)
          for (let tx = 0; tx < W.w; tx += step) {
            const id = own[ty * W.w + tx];
            if (id == null || id < 0) continue;
            if (W.heightAt(tx + 0.5, ty + 0.5) <= SEA_LEVEL + 0.05) continue;
            let a = acc.get(id);
            if (!a) acc.set(id, (a = { x: 0, z: 0, n: 0, pts: [] }));
            a.x += tx + 0.5;
            a.z += ty + 0.5;
            a.n++;
            if (a.pts.length < 600) a.pts.push(tx + 0.5, ty + 0.5);
          }
      }
      const out = new Map();
      for (const [id, a] of acc) {
        let x = a.x / a.n,
          z = a.z / a.n;
        if (W.heightAt(x, z) <= SEA_LEVEL + 0.05) {
          // a crescent realm: its centroid is at sea, so take its land nearest that point
          let bd = Infinity,
            bx = x,
            bz = z;
          for (let i = 0; i < a.pts.length; i += 2) {
            const d = (a.pts[i] - x) ** 2 + (a.pts[i + 1] - z) ** 2;
            if (d < bd) {
              bd = d;
              bx = a.pts[i];
              bz = a.pts[i + 1];
            }
          }
          x = bx;
          z = bz;
        }
        out.set(id, { x, z });
      }
      this._anch = { t: now, map: out };
    }
    return this._anch.map.get(k.id) || { x: cap.cx, z: cap.cz };
  }

  togglePhoto() {
    const on = !this.root.classList.contains('is-photo');
    this.root.classList.toggle('is-photo', on);
    if (on) this.toast('Interface hidden — press U to bring it back', 2600);
  }

  // ---------------------------------------------------------------- keyboard
  // Keyboard order: top bar, then the dock (open tab, powers, the Vehicle
  // chooser, then the Fold tray button), Overview and Favorites, then the side
  // panels (the inspector card first). Returns true when it moved the focus.
  tabWalk(e) {
    const a = document.activeElement;
    const fromWorld = !a || a === document.body || a === document.documentElement || a.tagName === 'CANVAS';
    if (fromWorld && !e.shiftKey) {
      if (this.inspector.open && this.focusFirstIn(this.inspector.el)) return true;
      return !!this.toolbar.focusTab?.();
    }
    const list = this.tabOrder();
    const i = list.indexOf(a);
    if (i < 0) return false; // somewhere this order does not cover: the browser's own order
    const next = list[(i + (e.shiftKey ? -1 : 1) + list.length) % list.length];
    if (!next || next === a) return false;
    next.focus({ preventScroll: true });
    return document.activeElement === next;
  }

  focusables(root) {
    if (!root) return [];
    const ok = (n) => n.tabIndex >= 0 && !n.disabled && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden' && !n.closest('[hidden], [inert]');
    return [...root.querySelectorAll('button, [href], input, select, textarea, [tabindex]')].filter(ok);
  }

  focusFirstIn(root) {
    const n = this.focusables(root)[0];
    if (!n) return false;
    n.focus({ preventScroll: true });
    return document.activeElement === n;
  }

  tabOrder() {
    const tb = this.toolbar;
    const dock = this.focusables(tb.el);
    const fold = tb.minBtn;
    const powers = dock.filter((n) => n !== fold);
    const chooser = this.focusables(this.layer.querySelector('.ws-vehpick'));
    return [
      ...this.focusables(this.topbar.el),
      ...powers,
      ...chooser,
      ...(dock.includes(fold) ? [fold] : []),
      ...this.focusables(this.overviewBtn.parentElement === this.hud ? this.hud : null).filter((n) => n === this.overviewBtn || n === this.favBtn),
      ...this.focusables(this.inspector.el),
      ...this.focusables(this.favPanel.el),
      ...this.focusables(this.kingdoms.el),
      ...this.focusables(this.chronicle.el),
      ...this.focusables(this.feed.el),
      ...this.focusables(this.minimap.wrap),
      ...this.focusables(this.campad?.el),
    ];
  }

  isTyping(e) {
    const t = e.target;
    return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  }

  // Runs before Input's handlers: owns Escape and shields modals / title.
  onKeyCapture(e) {
    if (this.title?.active) {
      if (this.modals.current) {
        if (e.code === 'Escape') this.modals.close(), e.stopPropagation();
        return;
      }
      if (this.isTyping(e)) return;
      if (e.code === 'Enter' || e.code === 'NumpadEnter') {
        e.preventDefault();
        this.title.begin();
      }
      e.stopPropagation();
      return;
    }
    if (e.code === 'Escape') {
      // Escape inside an edit field reverts that field (Editor), it does not close the card
      if (!this.modals.current && this.isTyping(e) && this.inspector.el.contains(e.target)) return;
      if (this.modals.current) {
        this.modals.close();
        e.stopPropagation();
      } else if (this.root.classList.contains('is-photo')) {
        this.togglePhoto();
        e.stopPropagation();
      } else if (this.game.activePower) {
        /* let Input deselect the power */
      } else if (this.kingdoms.open || this.chronicle.open || this.favPanel.open) {
        this.kingdoms.toggle(false);
        this.chronicle.toggle(false);
        this.favPanel.toggle(false);
        e.stopPropagation();
      } else if (this.inspector.open) {
        if (this.inspector.editing) this.inspector.stopEdit();
        else this.inspector.close();
        e.stopPropagation();
      }
      return;
    }
    if (this.modals.current && !this.isTyping(e)) {
      // only the panel's own toggle key passes through while a dialog is up
      const own = { help: 'KeyH', settings: 'KeyO', newworld: 'KeyG', laws: 'KeyL', ages: 'KeyY' }[this.modals.current];
      if (e.code === own) {
        this.modals.close();
        e.preventDefault();
      }
      if (e.code !== 'Tab') e.stopPropagation();
    }
  }

  onKey(e) {
    if (this.isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (this.title?.active || this.modals.current) return;
    const g = this.game;
    const code = e.code;
    const slot = SLOT_CODES.indexOf(code);
    if (slot >= 0 && this.toolbar.pickSlot(slot + (e.shiftKey ? SLOT_CODES.length : 0))) {
      e.preventDefault();
      return;
    }
    if (e.key === '?') return this.modals.toggle('help');
    switch (code) {
      case 'Tab': {
        // From the world (nothing has focus) the first Tab lands on the card of
        // a creature or building just clicked, else on the power dock's open
        // tab; from there Tab walks top bar -> dock -> side panels (the arrow
        // keys switch categories inside the tab list).
        if (this.tabWalk(e)) e.preventDefault();
        break;
      }
      case 'KeyT':
        // T (Shift+T back) switches power categories from the world
        this.toolbar.cycleCategory(e.shiftKey ? -1 : 1);
        break;
      case 'KeyI': {
        const p = getPower('inspect');
        if (p) {
          g.selectPower(g.activePower === p ? null : p);
          if (g.activePower === p) this.toolbar.setCategory(p.category, { quiet: true });
        }
        break;
      }
      case 'KeyK':
        this.kingdoms.toggle();
        break;
      case 'KeyJ':
        this.chronicle.toggle();
        break;
      case 'KeyP':
        this.favPanel.toggle();
        break;
      case 'KeyL':
        this.modals.toggle('laws');
        break;
      case 'KeyM':
        this.overview();
        break;
      case 'KeyY':
        this.modals.toggle('ages');
        break;
      case 'Backquote':
        this.toolbar.setMin(!this.toolbar.el.classList.contains('is-min'));
        break;
      case 'KeyO':
        this.modals.toggle('settings');
        break;
      case 'KeyH':
        this.modals.toggle('help');
        break;
      case 'KeyG':
        this.modals.toggle('newworld');
        break;
      case 'KeyU':
        this.togglePhoto();
        break;
      case 'KeyF':
        if (this.inspector.open && this.inspector.followTarget()) this.inspector.toggleFollow();
        break;
      default:
        break;
    }
  }

  stripKeyNames() {
    // (a lone digit only after "speed": other tips may end in a number)
    const KEY = String.raw`(?:[A-Z]|F\d{1,2}|Space|Esc|Enter|Tab|\x60|1–5|1-5)`;
    const tipRe = new RegExp(String.raw`(?:\s+·\s+${KEY}|(?<=speed)\s+·\s+\d)$`);
    const ariaRe = new RegExp(String.raw`\s*\(${KEY}\)$`);
    this._keyRe = { tipRe, ariaRe };
    for (const e of this.root.querySelectorAll('[data-tip]')) {
      const t = e.getAttribute('data-tip');
      if (t && tipRe.test(t)) e.setAttribute('data-tip', t.replace(tipRe, ''));
    }
    for (const e of this.root.querySelectorAll('[aria-label]')) {
      const t = e.getAttribute('aria-label');
      if (t && ariaRe.test(t)) e.setAttribute('aria-label', t.replace(ariaRe, ''));
    }
  }

  watchKeyNames() {
    this.stripKeyNames();
    const { tipRe, ariaRe } = this._keyRe;
    const fix = (e, attr) => {
      if (!e?.getAttribute) return;
      for (const [a, re] of [
        ['data-tip', tipRe],
        ['aria-label', ariaRe],
      ]) {
        if (attr && attr !== a) continue;
        const t = e.getAttribute(a);
        if (t && re.test(t)) e.setAttribute(a, t.replace(re, ''));
      }
    };
    this._keyObs = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === 'attributes') fix(m.target, m.attributeName);
        else
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1) continue;
            fix(n);
            for (const c of n.querySelectorAll('[data-tip], [aria-label]')) fix(c);
          }
      }
    });
    this._keyObs.observe(this.root, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-tip', 'aria-label'] });
  }

  // ---------------------------------------------------------------- debug / tooling
  open(name) {
    if (name === 'kingdoms') this.kingdoms.toggle(true);
    else if (name === 'chronicle') this.chronicle.toggle(true);
    else if (name === 'favorites') this.favPanel.toggle(true);
    else this.modals.open(name);
  }
  setCategory(id) {
    this.toolbar.setCategory(id, { quiet: true });
  }
  debugShowTooltip(id) {
    const p = getPower(id);
    if (!p) return false;
    if (p.category !== this.toolbar.cat) this.toolbar.setCategory(p.category, { quiet: true });
    this.toolbar.showTip(p, this.toolbar.tiles.get(id));
    const tile = this.toolbar.tiles.get(id);
    tile?.classList.add('is-hover');
    return true;
  }
  // Pretend the pointer hovers the canvas at client (x, y): drives the brush cursor.
  debugHover(x, y) {
    const inp = this.game.input;
    if (!inp) return;
    inp.mouse.x = x;
    inp.mouse.y = y;
    inp.mouse.inside = true;
    this._debugHover = { x, y };
  }
  inspectAt(x, z) {
    const W = this.game.world;
    this.game.events.emit('inspect', { x, z, tx: Math.floor(x), ty: Math.floor(z), y: W.surfaceAt(x, z) });
  }

  // ---------------------------------------------------------------- frame
  update(dt) {
    if (!this.enabled) return;
    if (this._debugHover && this.game.input) this.game.input.mouse.inside = true;
    if (this.title?.active) {
      safe(() => this.title.update(dt), null, 'title');
      // kingdom / village name sprites would draw over the logo and card
      safe(() => {
        const L = this.game.buildings?.labels;
        for (const m of [L?.kLabels, L?.vLabels, L?.battles, L?.markers]) if (m?.values) for (const s of m.values()) if (s) s.visible = false;
      }, null, 'title labels');
    }
    for (const p of this.parts) safe(() => p.update(dt), null, p.constructor.name);
    // (round 35) the first view frames the towns (no title screen: on the
    // first frame, once the HUD is laid out and the towns are seeded)
    if (!this._startFramed && !this.title?.active && !this.title && this.game.civ?.villages?.length) {
      this._startFramed = true;
      safe(() => this.frameStart(true), null, 'start view');
    }
    // (round 29) touch screens: no desktop key names in tips or labels
    // ("Pause · Space", "1× speed · 1", "Overview (M)")
    // (round 31) dropped the moment a tip is written or a control is added
    // (a mutation observer), not by a sweep every 1.5 s that left "Pause ·
    // Space" up until its next pass
    if (this.root.classList.contains('is-touch') && !this._keyObs) safe(() => this.watchKeyNames(), null, 'touch key names');
    // (round 27) the screen area the HUD leaves visible, for the camera's
    // framing of a followed unit (measured a few times a second while following)
    this._vrT = (this._vrT || 0) - dt;
    if (this.game.cameraRig?.follow && this._vrT <= 0) {
      this._vrT = 0.25;
      safe(() => (this.game.cameraRig.viewRect = this.visibleRect()), null, 'view rect');
    }
    safe(() => this.updateOverview(dt), null, 'overview');
    safe(() => this.updateOverviewLabels(), null, 'overview labels');
    // while a brush stroke is held, side panels fade back so the land is clear
    const painting = !!(this.game.activePower && this.game.input?._pressed);
    this._paintT = painting ? this._paintT + dt : 0;
    const fade = this._paintT > 0.35;
    if (fade !== this._fade) {
      this._fade = fade;
      this.root.classList.toggle('is-painting', fade);
    }
    this._powerCheckT -= dt;
    if (this._powerCheckT <= 0) {
      this._powerCheckT = 2;
      safe(() => this.toolbar.refreshIfChanged(), null, 'powers');
    }
  }

  // The part of the screen no HUD panel covers, in CSS px: below the top bar,
  // above the power tray (or a phone's bottom sheet), beside a side panel or
  // the desktop inspector.
  // (round 35) The first view frames the populated land in the screen area
  // the HUD leaves visible, at the usual starting distance and turn: of the
  // spots that put a town (or the map's middle) at the centre, the one whose
  // view holds the most towns, weighted by their people and capitals, then
  // the middle of the towns it holds is brought to the middle of the
  // visible area. (A phone in portrait started over empty wilderness with
  // no realm or town in view; the map's middle is not where the towns are.)
  // instant: jump there (a fresh world); else ease (after the title screen).
  frameStart(instant = true) {
    const g = this.game,
      rig = g.cameraRig,
      civ = g.civ,
      wd = g.world;
    if (g.params.cam || !rig || !civ) return false;
    const towns = (civ.villages || []).filter((v) => v?.alive && Number.isFinite(v.cx));
    if (!towns.length) return false;
    const W = innerWidth,
      H = innerHeight;
    const vr = this.visibleRect();
    const mx = (vr.right - vr.left) * 0.12,
      my = (vr.bottom - vr.top) * 0.12;
    const box = { l: vr.left + mx, r: vr.right - mx, t: vr.top + my, b: vr.bottom - my };
    const d = rig.goal.dist,
      yaw = rig.goal.yaw,
      pitch = rig.pitchFor(d);
    const cam = new THREE.PerspectiveCamera(rig.camera.fov, W / H, 0.5, 1e6);
    const v = new THREE.Vector3();
    const place = (tx, tz) => {
      const horiz = Math.cos(pitch) * d;
      cam.position.set(tx + Math.sin(yaw) * horiz, Math.sin(pitch) * d, tz + Math.cos(yaw) * horiz);
      cam.lookAt(tx, 0, tz);
      cam.updateMatrixWorld();
    };
    const items = towns.map((t) => ({ x: t.cx, z: t.cz, y: Math.max(0, wd.heightAt(t.cx, t.cz)), w: 1 + Math.sqrt(Math.max(0, t.pop || 0)) + (civ.kingdoms[t.kingdom]?.capital === t.id ? 2 : 0) }));
    const view = (tx, tz) => {
      place(tx, tz);
      let s = 0;
      const inside = [];
      for (const it of items) {
        v.set(it.x, it.y, it.z).project(cam);
        const sx = (v.x * 0.5 + 0.5) * W,
          sy = (-v.y * 0.5 + 0.5) * H;
        if (v.z < 1 && sx >= box.l && sx <= box.r && sy >= box.t && sy <= box.b) {
          s += it.w;
          inside.push(it);
        }
      }
      return { s, inside };
    };
    const cx0 = wd.w / 2,
      cz0 = wd.h / 2;
    let best = null;
    const consider = (x, z) => {
      const r = view(x, z);
      const sc = r.s - Math.hypot(x - cx0, z - cz0) * 1e-4;
      if (!best || sc > best.sc) best = { sc, s: r.s, x, z, inside: r.inside };
    };
    consider(cx0, cz0);
    for (const it of items) consider(it.x, it.z);
    if (!best.inside.length) return false;
    // the middle of the towns in view, at the middle of the visible area: the
    // ground under that screen point is moved onto the towns' middle
    let ax = 0,
      az = 0,
      aw = 0;
    for (const it of best.inside) (ax += it.x * it.w), (az += it.z * it.w), (aw += it.w);
    ax /= aw;
    az /= aw;
    place(ax, az);
    const qx = (vr.left + vr.right) / 2,
      qy = (vr.top + vr.bottom) / 2;
    v.set((qx / W) * 2 - 1, -((qy / H) * 2 - 1), 0.5).unproject(cam).sub(cam.position);
    let tx = ax,
      tz = az;
    if (v.y < -1e-6) {
      const t = -cam.position.y / v.y;
      tx = ax + (ax - (cam.position.x + v.x * t));
      tz = az + (az - (cam.position.z + v.z * t));
    }
    // (taken when it holds at least as many towns)
    for (const [x, z] of [
      [tx, tz],
      [ax, az],
    ]) {
      const px = Math.max(0, Math.min(wd.w, x)),
        pz = Math.max(0, Math.min(wd.h, z));
      if (view(px, pz).s >= best.s - 1e-6) {
        best.x = px;
        best.z = pz;
        break;
      }
    }
    if (instant) rig.set(best.x, best.z, d, THREE.MathUtils.radToDeg(yaw), null);
    else {
      rig.goal.x = best.x;
      rig.goal.z = best.z;
    }
    return true;
  }

  visibleRect() {
    const W = innerWidth,
      H = innerHeight;
    const r = { left: 0, top: 0, right: W, bottom: H };
    const q = (sel) => [...this.root.querySelectorAll(sel)].map((e) => e.getBoundingClientRect()).filter((b) => b.width > 0 && b.height > 0);
    for (const b of q('.ws-brand, .ws-clock, .ws-stats, .ws-agechip, .ws-top')) if (b.top < H * 0.2 && b.bottom < H * 0.35) r.top = Math.max(r.top, b.bottom);
    // (round 35) the inspector card at the side counts whatever its height:
    // a street car's short card (under 40% of the screen) was left out, so a
    // followed car sat at the screen's middle beside the card while a bus or
    // a garbage truck, with taller cards, sat in the free area left of it
    const ib = q('.ws-insp.is-open')[0];
    const isInsp = (b) => !!ib && b.left === ib.left && b.top === ib.top && b.width === ib.width && b.height === ib.height;
    for (const b of q('.ws-dock__panel, .ws-insp.is-open, .ws-side.is-open')) {
      const wide = b.width > W * 0.6;
      if (wide && b.top > H * 0.3) r.bottom = Math.min(r.bottom, b.top);
      else if (!wide && (b.height > H * 0.4 || (isInsp(b) && b.height > 80))) {
        if (b.left > W * 0.5) r.right = Math.min(r.right, b.left);
        else if (b.right < W * 0.5) r.left = Math.max(r.left, b.right);
      } else if (b.top > H * 0.55 && b.left < W * 0.6 && b.right > W * 0.4) r.bottom = Math.min(r.bottom, b.top);
    }
    if (r.right - r.left < W * 0.3) {
      r.left = 0;
      r.right = W;
    }
    if (r.bottom - r.top < H * 0.3) {
      r.top = 0;
      r.bottom = H;
    }
    return r;
  }

  resize() {
    if (!this.enabled) return;
    this.toolbar.hideTip(true);
    // an open Overview frames the land again for the new size or orientation
    if (this._overview) {
      clearTimeout(this._ovFitT);
      this._ovFitT = setTimeout(() => safe(() => this.fitOverview(), null, 'overview refit'), 180);
    }
  }
}

export { CATEGORIES, listPowers };
