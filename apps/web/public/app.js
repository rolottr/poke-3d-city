import { nativeAsset, uiAsset, coreWorkerAsset } from './asset-urls.js';
import { createRomStream } from './romstream-client.js';
import { tr, onLanguageChange, language } from './i18n.js';
import {
  C, CMD, CS, CORE_STATE, CTRL_INTS, FB_W, FB_H, FB_BYTES, FB_LO_BYTES, FB_COUNT, FB_DIRTY, TOUCH_RING_LEN,
  HI_W, HI_H, HI_OFFSET, GPU_OFFSET,
  A, AUDIO_CAP, AUDIO_HDR_BYTES, AUDIO_RATE, DS_FPS, BTN, BTN_ORDER, KEYINPUT_IDLE, XYBUF_IDLE,
  toHardware, packTouch,
} from './shared.js';
import { createGpuPath } from './gpu3d.js';
import { GameHud, travelCityInfo } from './ui/hud.js';
import { UI } from './ui/state.js';
import { frameRect, layoutChanged } from './frame-rect.js';
import { SHOWCASE_CITIES, DEFAULT_CITY_KEY } from './sandbox/cities.mjs';
import { CharacterSelect } from './showcase/character-select.js';
import { loadSavedAppearance, saveAppearance, applyAppearanceToSession } from './showcase/appearance.js';
import { ShowcaseTutorial, tutorialText } from './showcase/tutorial.js';
import { BgmPlayer, regionForCityKey } from './showcase/bgm-player.js';

const params = new URLSearchParams(location.search);
const OPT = {
  turbo: params.get('turbo') === '1',
  core: params.get('core') || 'auto',
  mods: params.get('mods') !== '0',
  pacing: params.get('pacing') || 'auto',
  renderer: params.get('renderer') || 'auto',
  raster: params.has('raster') ? Number(params.get('raster')) : null,
  gpu: params.get('gpu') !== '0',
  skipWelcome: params.get('skipwelcome') === '1',
};

const VALID_CITY_KEYS = new Set(SHOWCASE_CITIES.map((c) => c.key));
function resolveCityKey(raw) {
  if (raw === 'san-francisco') return 'sf-hills';
  return VALID_CITY_KEYS.has(raw) ? raw : DEFAULT_CITY_KEY;
}

const sandboxDefs = {};
const sandboxLoads = new Map();
let currentCityKey = resolveCityKey(params.get('city') || params.get('sandbox') || DEFAULT_CITY_KEY);
let currentAppearance = loadSavedAppearance();
let appearancePending = true;
let welcomeCompleted = OPT.skipWelcome;
let bootPromise = null;
let queuedTravel = null;
let initialBootComplete = false;
let initialBootFailed = false;
let initialBootRevealRunning = false;
const bootProgress = {
  cityKey: currentCityKey,
  stage: 'core',
  pct: 10,
  ready: false,
  failed: false,
};

let worldStart = null;
let gameMap = null;
let mapChanging = false;
let mapFrameHeld = false;
let mapFrameTitle = '';
let gameHud = null;
let characterSelect = null;
let tutorial = null;
let uiInputBlocked = false;
let characterInputBlocked = false;
let travelInputBlocked = false;
let travelOverlayActive = false;
let travelOverlayOpaque = false;
let preloadScheduled = false;
let preloadTimer = null;

const MANIFEST_URL = nativeAsset('data/heartgold.json');
const SANDBOX_DIRS = { up: 0, down: 1, left: 2, right: 3 };

// ---- early preload: stream ROM data + compile WASM + warm worker -----------
const romStream = self.crossOriginIsolated ? startRomStream() : null;
const coreWasm = self.crossOriginIsolated ? compileCore() : Promise.resolve(null);
let warmWorker = self.crossOriginIsolated ? spawnCoreWorker() : null;

function startRomStream() {
  const worker = new Worker(uiAsset('romstream-worker.js'), { type: 'module', name: 'romstream' });
  return createRomStream({
    worker,
    url: new URL(MANIFEST_URL, location.href).href,
    onProgress: onRomProgress,
    onError: (message) => { reportError(message); setStatus(`${message} ${tr('loading.reload_to_retry')}`, 'err'); },
  });
}

function compileCore() {
  if (!WebAssembly.compileStreaming) return Promise.resolve(null);
  return WebAssembly.compileStreaming(fetch(nativeAsset('build/hgcore.wasm')))
    .catch((err) => { console.warn('core compile:', err.message || err); return null; });
}

function onRomProgress(p) {
  stats.romChunks = `${p.done}/${p.chunks}`;
  stats.romMB = +(p.bytes / 1048576).toFixed(1);
  stats.romCacheBytes = p.cacheBytes || 0;
  if (p.error) console.warn('[romstream]', p.error);
  if (!stats.romLoaded) {
    setTranslatedStatus('loading.progress', {
      loaded: (p.bytes / 1048576).toFixed(1),
      total: (p.total / 1048576).toFixed(1),
    });
    if (!initialBootComplete && p.total > 0) {
      const frac = Math.max(0, Math.min(1, p.bytes / p.total));
      if (bootProgress.pct < 34) {
        updateBootProgress('core', 12 + Math.round(frac * 20));
      } else if (bootProgress.pct < 55) {
        updateBootProgress('fetch', 46 + Math.round(frac * 9));
      }
    }
  }
}

function spawnCoreWorker() {
  const worker = new Worker(coreWorkerAsset(), { type: 'module', name: 'core' });
  const early = { mem: null };
  worker.onmessage = (e) => {
    if (session && session.worker === worker) return onWorkerMessage(e);
    const m = e.data;
    if (m && m.type === 'memory') early.mem = m.buffer;
    else if (m && m.type === 'log') console.log('[core]', m.text);
    else if (m && m.type === 'error') console.warn('[core] (warm-up)', m.message);
  };
  worker.postMessage({
    type: 'warm',
    assets: { nativeBase: globalThis.hgAssets?.nativeBase, nativeFiles: globalThis.hgAssets?.nativeFiles },
    core: OPT.core,
    gpu: OPT.gpu,
    raster: OPT.raster,
  });
  coreWasm.then((module) => {
    if (!initialBootComplete && bootProgress.pct < 24) {
      updateBootProgress('core', 24);
    }
    worker.postMessage({ type: 'wasm', module });
  });
  return { worker, early };
}

const $ = (id) => document.getElementById(id);
const canvas = $('screen');
const overlay = $('overlay');

// ---- stats & status --------------------------------------------------------
const stats = {
  coi: self.crossOriginIsolated === true,
  romLoaded: false,
  gameCode: null,
  romTitle: null,
  bannerTitle: null,
  romSource: null,
  coreName: null,
  gameFps: 0,
  presentedFps: 0,
  dupFrames: 0,
  skippedFrames: 0,
  workerFrameMs: { p50: 0, p99: 0, max: 0, last: 0 },
  audioState: 'none',
  audioSampleRate: 0,
  audioUnderruns: 0,
  audioRms: 0,
  audioFill: 0,
  audioFillMs: 0,
  audioRatio: 1,
  audioResyncs: 0,
  audioOverruns: 0,
  frameCounter: 0,
  coreState: 'idle',
  lastError: null,
  errors: [],
  renderer: null,
  pacing: null,
  displayHz: 0,
  rafCount: 0,
  presented: 0,
  resyncs: 0,
  romLoadMs: 0,
};
window.__stats = stats;

function reportError(msg) {
  const text = String(msg);
  stats.lastError = text;
  stats.errors.push(text);
  if (stats.errors.length > 20) stats.errors.shift();
  console.error('[shell]', text);
}
window.addEventListener('error', (e) => reportError(e.message || 'error'));
window.addEventListener('unhandledrejection', (e) => reportError((e.reason && e.reason.message) || e.reason));

function isTransientFetchError(err) {
  const msg = String(err?.message || err || '');
  return err?.name === 'AbortError'
    || /failed to fetch|networkerror|load failed|aborted|fetch/i.test(msg);
}

let statusTranslation = null;
let statusClearTimer = null;
function setStatus(text, kind = '') {
  statusTranslation = null;
  clearTimeout(statusClearTimer);
  statusClearTimer = null;
  const ready = document.body.dataset.entryState === 'ready';
  if (kind === 'err' && ready && isTransientFetchError(text)) {
    // Suppress frightening raw "Failed to fetch" toasts during gameplay.
    console.warn('[shell] suppressed transient fetch toast:', text);
    return;
  }
  const el = $('status');
  if (el) {
    el.textContent = text;
    el.className = kind;
    delete el.dataset.i18n;
    if (kind === 'err' && ready) {
      statusClearTimer = setTimeout(() => {
        if (el.className === 'err' && el.textContent === text) {
          el.textContent = '';
          el.className = 'ok';
        }
      }, 4500);
    }
  }
  if (document.body.dataset.entryState === 'loading') {
    const message = $('startup-message');
    if (message) {
      const footer = message.parentElement;
      delete message.dataset.i18n;
      message.textContent = text;
      if (footer) {
        footer.dataset.kind = kind;
        delete footer.dataset.progress;
      }
    }
  }
}

function setTranslatedStatus(key, options = {}, kind = '') {
  setStatus(tr(key, options), kind);
  statusTranslation = { key, options, kind };
  if (key === 'loading.progress' && options.total > 0 && document.body.dataset.entryState === 'loading') {
    const footer = $('startup-message')?.parentElement;
    if (footer) {
      footer.dataset.progress = '';
      footer.style.setProperty('--progress', Math.min(1, options.loaded / options.total));
    }
  }
}

// ---- instant city-travel & initial-boot loading overlay --------------------
const STAGE_I18N_KEY = {
  core: 'loading.stage_core',
  prepare: 'loading.stage_prepare',
  fetch: 'loading.stage_fetch',
  fetching: 'loading.stage_fetch',
  catalogue: 'loading.stage_catalogue',
  compile: 'loading.stage_compile',
  compiling: 'loading.stage_compile',
  building: 'loading.stage_building',
  starting: 'loading.stage_starting',
  loading: 'loading.stage_loading',
  world: 'loading.stage_world',
  ready: 'loading.stage_ready',
};

let travelOverlayEl = null;
let travelHideTimer = null;
let travelProgressPct = 0;
let travelOverlayCityKey = currentCityKey;
let travelOverlayMode = 'travel';
let travelOverlayStage = 'prepare';

function ensureTravelOverlay() {
  if (travelOverlayEl) return travelOverlayEl;
  const el = document.createElement('div');
  el.id = 'city-travel-overlay';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.hidden = true;
  el.innerHTML = `
    <div class="travel-card">
      <span class="travel-icon" aria-hidden="true"></span>
      <h2 class="travel-title"></h2>
      <p class="travel-stage"></p>
      <div class="travel-progress-track" aria-hidden="true"><i class="travel-progress-fill"></i></div>
    </div>`;
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'touchstart', 'touchmove', 'wheel']) {
    el.addEventListener(type, (e) => e.stopPropagation());
  }
  document.body.appendChild(el);
  travelOverlayEl = el;
  return el;
}

function formatTravelStage(stage, cityKey = travelOverlayCityKey) {
  const key = String(stage || '').trim();
  const i18nKey = STAGE_I18N_KEY[key];
  if (i18nKey) return tr(i18nKey, { city: travelCityInfo(cityKey).label });
  return key || tr('loading.stage_prepare');
}

function formatTravelTitle(cityKey, mode) {
  const info = travelCityInfo(cityKey);
  return tr(mode === 'initial' ? 'loading.loading_city' : 'loading.traveling_city', { city: info.label });
}

function refreshTravelOverlayLanguage() {
  if (!travelOverlayEl || travelOverlayEl.hidden) return;
  const titleEl = travelOverlayEl.querySelector('.travel-title');
  if (titleEl) titleEl.textContent = formatTravelTitle(travelOverlayCityKey, travelOverlayMode);
  const stageEl = travelOverlayEl.querySelector('.travel-stage');
  if (stageEl) stageEl.textContent = formatTravelStage(travelOverlayStage, travelOverlayCityKey);
}

function updateBootProgress(stage, pct, { ready = false, failed = false } = {}) {
  if (initialBootComplete && !ready) return;
  if (stage) bootProgress.stage = stage;
  if (typeof pct === 'number' && Number.isFinite(pct)) {
    const normalized = pct > 0 && pct <= 1 ? pct * 100 : pct;
    bootProgress.pct = Math.max(bootProgress.pct, Math.min(100, Math.round(normalized)));
  }
  if (ready) {
    initialBootComplete = true;
    bootProgress.ready = true;
    bootProgress.failed = false;
    bootProgress.stage = 'ready';
    bootProgress.pct = 100;
  }
  if (failed) {
    initialBootFailed = true;
    bootProgress.failed = true;
  }
  characterSelect?.setPreloadProgress({
    cityLabel: travelCityInfo(bootProgress.cityKey).label,
    stage: bootProgress.stage,
    pct: bootProgress.pct,
    ready: bootProgress.ready,
    failed: bootProgress.failed,
  });
  if (travelOverlayActive && travelOverlayMode === 'initial') {
    updateTravelProgress(bootProgress.stage, bootProgress.pct);
  }
}

function showTravelOverlay(cityKey, { mode = 'travel', stage = 'prepare', pct = 10 } = {}) {
  const el = ensureTravelOverlay();
  clearTimeout(travelHideTimer);
  travelHideTimer = null;
  const info = travelCityInfo(cityKey);
  travelOverlayCityKey = cityKey;
  travelOverlayMode = mode;
  travelOverlayStage = stage;
  el.querySelector('.travel-icon').innerHTML = info.icon;
  el.querySelector('.travel-title').textContent = formatTravelTitle(cityKey, mode);
  el.classList.remove('is-leaving');
  el.hidden = false;
  document.body.setAttribute('data-travel-overlay', '');
  travelOverlayActive = true;
  travelOverlayOpaque = true;
  travelProgressPct = 0;
  updateTravelProgress(stage, Math.max(8, pct));
  heldCodes.clear();
  kbMask = 0;
  pushTouch(0, 0, false);
  writeInput();
}

function updateTravelProgress(stage, pct) {
  if (!travelOverlayEl || travelOverlayEl.hidden) return;
  if (stage) {
    travelOverlayStage = stage;
    const stageEl = travelOverlayEl.querySelector('.travel-stage');
    if (stageEl) stageEl.textContent = formatTravelStage(stage, travelOverlayCityKey);
  }
  if (typeof pct === 'number' && Number.isFinite(pct)) {
    const normalized = pct > 0 && pct <= 1 ? pct * 100 : pct;
    travelProgressPct = Math.max(travelProgressPct, Math.min(100, Math.round(normalized)));
    const fill = travelOverlayEl.querySelector('.travel-progress-fill');
    if (fill) fill.style.width = `${travelProgressPct}%`;
  }
}

function hideTravelOverlay({ immediate = false } = {}) {
  if (!travelOverlayEl || travelOverlayEl.hidden) {
    document.body.removeAttribute('data-travel-overlay');
    travelOverlayActive = false;
    travelOverlayOpaque = false;
    return;
  }
  clearTimeout(travelHideTimer);
  travelHideTimer = null;
  const finish = () => {
    if (!travelOverlayEl) return;
    travelOverlayEl.hidden = true;
    travelOverlayEl.classList.remove('is-leaving');
    document.body.removeAttribute('data-travel-overlay');
    travelOverlayActive = false;
    travelOverlayOpaque = false;
    writeInput();
    if (document.body.dataset.entryState === 'ready' && gameMap?.ready && gameMap.firstPlayable !== false) {
      tutorial?.maybeAutoStart();
      scheduleCityPreload();
    }
  };
  if (immediate) {
    finish();
    return;
  }
  // Allow the newly loaded 3D scene to render underneath before fading out.
  travelOverlayOpaque = false;
  updateTravelProgress('ready', 100);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!travelOverlayEl || travelOverlayEl.hidden) return;
    travelOverlayEl.classList.add('is-leaving');
    travelHideTimer = setTimeout(finish, 200);
  }));
}

function scheduleCityPreload() {
  if (preloadScheduled || preloadTimer) return;
  if (!welcomeCompleted || document.body.dataset.entryState !== 'ready') return;
  if (!gameMap?.ready || gameMap.firstPlayable === false) return;
  if (mapChanging || characterSelect?.isOpen() || gameHud?.panels.view === 'settings') return;
  const startWhenCalm = () => {
    preloadTimer = null;
    if (preloadScheduled) return;
    if (document.body.dataset.entryState !== 'ready' || !gameMap?.ready) return;
    if (mapChanging || gameMap.applying || travelOverlayActive
      || characterSelect?.isOpen() || gameHud?.panels.view === 'settings') {
      preloadTimer = setTimeout(startWhenCalm, 1500);
      return;
    }
    preloadScheduled = true;
    const run = () => {
      try { gameMap?.preloadShowcaseCities?.(); } catch (err) { console.warn('[preload]', err); }
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2500 });
    else run();
  };
  // Wait for the first playable frame to present, plus a calm idle window.
  requestAnimationFrame(() => {
    if (preloadScheduled || preloadTimer) return;
    preloadTimer = setTimeout(startWhenCalm, 2800);
  });
}

// ---- city definitions & sandbox compilation --------------------------------
async function fetchJsonWithRetry(url, retries = 2) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries && isTransientFetchError(err)) {
        await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function loadSandboxDefinition(key) {
  if (sandboxDefs[key]?._loaded) return sandboxDefs[key];
  if (!sandboxLoads.has(key)) {
    sandboxLoads.set(key, fetchJsonWithRetry(uiAsset(`sandbox/${key}.json`))
      .then((def) => {
        sandboxDefs[key] = { ...def, _loaded: true };
        return sandboxDefs[key];
      })
      .catch((error) => {
        sandboxLoads.delete(key);
        throw error;
      }));
  }
  return sandboxLoads.get(key);
}

function resolveDefWithLandmark(key, landmark = null) {
  const def = sandboxDefs[key];
  if (!def) return null;
  const view = landmark && typeof landmark === 'object'
    ? landmark
    : typeof landmark === 'string' && landmark
      ? def.landmarks?.find((v) => v.key === landmark) || null
      : null;
  const zoom = view?.camera?.zoom || view?.zoom || def.zoom;
  if (zoom) { viewOpt.zoom = zoom; writeView(); }
  return view
    ? { ...def, ...(view.camera ? { landmarkCamera: view.camera } : {}), start: { x: view.x, z: view.z, dir: view.dir ?? 'down' } }
    : def;
}

function gameChars(text) {
  const out = [];
  for (const ch of String(text || '').slice(0, 7)) {
    const c = ch.charCodeAt(0);
    if (c >= 65 && c <= 90) out.push(0x12b + c - 65);
    else if (c >= 97 && c <= 122) out.push(0x145 + c - 97);
    else if (c >= 48 && c <= 57) out.push(0x121 + c - 48);
  }
  return out.length ? [...out, 0xffff] : [];
}

function compileSandbox(def) {
  const r = def.rules || {};
  // Always disable wild Pokémon battles (bit 1) and enable running shoes (bit 8) in the showcase.
  const rules = 1
    | (r.events === false ? 2 : 0)
    | (r.walkThroughWalls ? 4 : 0)
    | 8
    | (r.fullMenu ? 16 : 0)
    | (r.teamMenu ? 32 : 0)
    | 64
    | (OPT.mods ? 128 : 0);
  const rows = (def.grid || []).map((row) => String(row).trim().split(/\s+/));
  const gridW = rows.length ? Math.max(...rows.map((row) => row.length)) : 0;
  const grid = [];
  for (const row of rows) {
    for (let i = 0; i < gridW; i++) {
      const m = /^(\d+),(\d+)$/.exec(row[i] || '-');
      const land = /^L(\d+)$/.exec(row[i] || '-');
      grid.push(m ? (Number(m[1]) & 0xff) | ((Number(m[2]) & 0xff) << 8) : land ? 0x8000 | (Number(land[1]) & 0x7fff) : 0xffff);
    }
  }
  if (grid.length > 64) throw new Error(`sandbox ${def.title}: grid has ${grid.length} blocks (max 64)`);
  const st = def.start || {};
  return {
    map: Number(def.map) || 174,
    x: Number(st.x) | 0,
    z: Number(st.z) | 0,
    dir: SANDBOX_DIRS[st.dir] ?? (Number(st.dir) | 0),
    rules,
    money: def.money === undefined ? -1 : Number(def.money) | 0,
    gridW,
    gridH: rows.length,
    grid,
    area: def.area === undefined ? -1 : Number(def.area) | 0,
    fieldHeapExtra: Math.max(0, Math.min(16384, Number(def.fieldHeapKB) || 0)) * 1024,
    wild: 0,
    party: (def.party || []).slice(0, 6).map((p) => ({ species: Number(p.species) | 0, level: Math.max(1, Math.min(100, Number(p.level) || 5)) })),
    box: [],
    name: gameChars(def.player),
    frame: Math.max(0, Math.min(20, Number(def.frame) | 0)),
    title: def.title || '',
  };
}

function tryApplyAppearance() {
  if (!appearancePending || !session?.mem) return false;
  if (applyAppearanceToSession(session, currentAppearance)) {
    appearancePending = false;
    return true;
  }
  return false;
}

// ---- map shell (passed to sandbox/game-map.mjs) ----------------------------
const mapShell = {
  traceRomSources: () => false,
  crossTo: (key, tile) => {
    if (mapChanging || !gameMap?.ready || gameMap.applying || session !== gameMap.session || !gameMap.live.canTravel()) return false;
    return travelTo(key, tile);
  },
  enterDoor: (door) => {
    if (door?.to && VALID_CITY_KEYS.has(door.to)) {
      if (!mapChanging && gameMap?.ready && !gameMap.applying && session === gameMap.session && gameMap.live.canTravel()) {
        travelTo(door.to);
      }
      return;
    }
    if (gameMap?.ready && !gameMap.applying && door?.closed && gameMap.doc?.scenes?.some((sc) => sc.id === door.closed)) {
      gameMap.requestScene(door.closed);
    }
  },
  travelHidden: () => false,
  travelGate: () => 'ride',
  topRect: () => topRectCss(frameRect(canvas)),
  fieldRect: () => fieldRectCss(frameRect(canvas)),
  storyStep: () => '',
  storyUnlocks: () => [],
  whiteShare: (x0, y0, x1, y1) => whiteShare(x0, y0, x1, y1),
  get session() { return session; },
  getStream: () => romStream,
  get stats() { return stats; },
  get canvas() { return canvas; },
  get mapCatalogue() { return gameMap?.data; },
  get editorCatalogueRequest() { return { url: nativeAsset('build/editor/data.json'), headers: {} }; },
  addGameMaps() {},
  holdMapFrame(on) {
    if (on && !mapFrameHeld) mapFrameTitle = $('scene-title').textContent;
    mapFrameHeld = !!on;
    if (!on) { mapFrameTitle = ''; gameHud?.syncGameState(); }
  },
  layout: () => layout(),
  view: () => ({ ...viewOpt, ...camView }),
  sceneVisible: () => !characterSelect?.isOpen()
    && gameHud?.panels.view !== 'settings'
    && !travelOverlayOpaque,
  isTravelOverlayActive: () => travelOverlayOpaque || travelOverlayActive,
  startInitialBootTurbo: () => startInitialBootTurbo(),
  stopInitialBootTurbo: () => stopInitialBootTurbo(),
  isPreloadPaused: () => mapChanging
    || travelOverlayActive
    || !!characterSelect?.isOpen()
    || gameHud?.panels.view === 'settings'
    || document.body.dataset.entryState !== 'ready',
  onFirstPlayable: () => {
    if (document.body.dataset.entryState === 'ready') {
      layout();
      tutorial?.maybeAutoStart();
      scheduleCityPreload();
    }
  },
  setView(v) {
    if (v.zoom !== undefined) viewOpt.zoom = v.zoom;
    if (v.wide !== undefined) viewOpt.wide = v.wide;
    if (v.yaw !== undefined) camView.yaw = v.yaw;
    if (v.pitch !== undefined) camView.pitch = v.pitch;
    if (v.panX !== undefined) camView.panX = v.panX;
    if (v.panZ !== undefined) camView.panZ = v.panZ;
    writeView();
  },
  blockTravelInput(on) {
    const changed = travelInputBlocked !== on;
    travelInputBlocked = on;
    document.body.toggleAttribute('data-native-travel', on);
    heldCodes.clear(); kbMask = padMask = blockedPadMask = scriptMask = 0;
    pushTouch(0, 0, false);
    writeInput();
    if (changed && gameHud && gameHud.mode !== 'field' && gameHud.mode !== 'battle') layout();
  },
  setStatus: (t, k) => setStatus(t, k),
  onTravelProgress: (stage, pct) => {
    if (!initialBootComplete) updateBootProgress(stage, pct);
    else updateTravelProgress(stage, pct);
  },
};

async function travelTo(cityKey, landmark = null, _attempt = 0, { initial = false } = {}) {
  const key = resolveCityKey(cityKey);
  if (mapChanging) {
    queuedTravel = { key, landmark };
    return false;
  }
  const previousKey = currentCityKey;
  const showOverlay = !initial && welcomeCompleted && (document.body.dataset.entryState === 'ready' || !!session);
  const report = (stage, pct) => {
    if (initial && !initialBootComplete) updateBootProgress(stage, pct);
    else updateTravelProgress(stage, pct);
  };
  mapChanging = true;
  syncCorePause();
  cancelCameraAnim();
  if (showOverlay) showTravelOverlay(key);
  let succeeded = false;
  let retryTransient = false;
  try {
    gameHud?.panels.close(false);
    bgm.preload(regionForCityKey(key));
    report('fetch', initial ? 35 : 22);
    const gameMapImport = !gameMap ? import('./sandbox/game-map.mjs') : null;
    await loadSandboxDefinition(key);
    currentCityKey = key;
    if (initial) bootProgress.cityKey = key;
    romStream?.prefetchProfile(sandboxDefs[key]?.assetProfile || key);

    if (!gameMap) {
      report(initial ? 'fetch' : 'catalogue', initial ? 40 : 36);
      const { createGameMap } = await gameMapImport;
      gameMap = await createGameMap(mapShell, sandboxDefs);
      window.__gameMap = gameMap;
    }

    const def = resolveDefWithLandmark(key, landmark);
    const sandbox = compileSandbox({ ...def, fieldHeapKB: Math.max(8192, def.fieldHeapKB || 0) });

    if (gameMap.ready && session === gameMap.session) {
      report('compile', 52);
      await gameMap.visit(def, sandbox);
      session.sandboxTitle = def.title;
      appearancePending = true;
      tryApplyAppearance();
      setTranslatedStatus('loading.ready', {}, 'ok');
      gameHud?.syncCityHud();
      if (welcomeCompleted) bgm.playCity(currentCityKey);
      succeeded = true;
      return true;
    }

    report(initial ? 'fetch' : 'compile', initial ? 44 : 55);
    worldStart = await gameMap.prepare(def, sandbox);
    report(initial ? 'fetch' : 'world', initial ? 48 : 78);
    if (!(await loadBundledRom())) {
      throw new Error(tr('loading.game_not_loaded'));
    }
    appearancePending = true;
    tryApplyAppearance();
    gameHud?.syncCityHud();
    if (welcomeCompleted) bgm.playCity(currentCityKey);
    succeeded = true;
    return true;
  } catch (error) {
    if (error.code === 'MAP_BUSY') {
      currentCityKey = previousKey;
      setStatus(error.message);
      return false;
    }
    if (gameMap?.ready && session === gameMap.session) currentCityKey = previousKey;
    if (!queuedTravel && _attempt < 1 && isTransientFetchError(error)) {
      retryTransient = true;
      return false;
    }
    if (initial && !initialBootComplete) {
      updateBootProgress(bootProgress.stage, bootProgress.pct, { failed: true });
    }
    reportError(error.message || String(error));
    if (!queuedTravel) {
      const msg = isTransientFetchError(error)
        ? (language() === 'es' ? 'Conexión interrumpida — toca una ciudad para reintentar.' : 'Connection interrupted — tap a city to try again.')
        : (error.message || String(error));
      const el = $('status');
      if (el && document.body.dataset.entryState === 'ready' && isTransientFetchError(error)) {
        el.textContent = msg;
        el.className = 'err';
        clearTimeout(statusClearTimer);
        statusClearTimer = setTimeout(() => {
          if (el.textContent === msg) { el.textContent = ''; el.className = 'ok'; }
        }, 4500);
      } else {
        setStatus(msg, 'err');
      }
    }
    return false;
  } finally {
    if (retryTransient) {
      await new Promise((r) => setTimeout(r, 400));
      mapChanging = false;
      return travelTo(key, landmark, _attempt + 1, { initial });
    }
    mapChanging = false;
    if (queuedTravel) {
      const next = queuedTravel;
      queuedTravel = null;
      travelTo(next.key, next.landmark);
    } else if (showOverlay && !(initial && succeeded)) {
      hideTravelOverlay({ immediate: !succeeded });
    }
  }
}

async function loadBundledRom() {
  if (!romStream) return false;
  try {
    setTranslatedStatus('loading.game');
    const t0 = performance.now();
    const man = await romStream.ready;
    if (!man) return false;
    romStream.prefetchProfile(sandboxDefs[currentCityKey]?.assetProfile || currentCityKey);
    stats.assetVersion = man.assetVersion ?? null;
    const hdr = { gameCode: man.gameCode, title: man.title };
    if (worldStart && !man.editor) {
      const rom = await romStream.image();
      stats.romLoadMs = Math.round(performance.now() - t0);
      await startSession(rom, hdr, 'bundled', { mods: false });
    } else {
      stats.romLoadMs = Math.round(performance.now() - t0);
      await startSession(null, hdr, 'bundled', { stream: man });
    }
    return true;
  } catch (err) {
    console.warn('bundled game data:', err);
    return false;
  }
}

function mapName(id) {
  if (gameMap?.worldPresentation?.previewReturn) {
    return gameMap.current?.def?.title || gameMap.doc?.name || null;
  }
  if (id === 538) {
    return (gameMap?.current?.def?.city && gameMap.current.def.title) || gameMap?.doc?.name || null;
  }
  const inside = gameMap?.live?.inside?.();
  const door = inside && gameMap?.doc?.doors?.find((d) => d.map === id
    && Math.floor(d.x) === inside.x && Math.floor(d.z) + 1 === inside.z);
  const destination = door?.destination;
  if (destination) {
    return typeof destination === 'string' ? destination : destination[language()] || destination.en || null;
  }
  const route = (gameMap?.doc?.transport || []).find((r) => r.to?.map === id);
  return route?.destination || SHOWCASE_CITIES.find((c) => c.key === currentCityKey)?.label || null;
}

// ---- presentation ----------------------------------------------------------
const view = {
  top: { x: 0, y: 0, w: HI_W, h: HI_H },
  bottom: { x: HI_W + 16, y: 0, w: HI_W / 2, h: HI_H / 2 },
  field: { x: 0, y: 0, w: HI_W, h: HI_H },
  cw: HI_W * 1.5 + 16,
  ch: HI_H,
};
const BG_RGB = [0x11 / 255, 0x13 / 255, 0x17 / 255];

function fitTopRect() {
  if (view.top.w <= view.cw && view.top.x >= 0) return view.top;
  const fh = Math.round(view.cw * 3 / 4);
  return { x: 0, y: Math.floor((view.ch - fh) / 2), w: view.cw, h: fh };
}

function initGL() {
  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: false,
  });
  if (!gl) return null;
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, `#version 300 es
uniform vec2 uv0;
out vec2 v;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  v = vec2((p.x + 1.0) * 0.5, uv0.x + (1.0 - (p.y + 1.0) * 0.5) * uv0.y);
  gl_Position = vec4(p, 0.0, 1.0);
}`));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, `#version 300 es
precision mediump float;
in vec2 v;
uniform sampler2D t;
out vec4 o;
void main() { o = vec4(texture(t, v).rgb, 1.0); }`));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  gl.useProgram(prog);
  const pvao = gl.createVertexArray();
  gl.bindVertexArray(pvao);
  const mkTex = (unit, w, h, minFilter) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  mkTex(0, HI_W, HI_H, gl.LINEAR);
  mkTex(1, FB_W, FB_H, gl.NEAREST);
  const uTex = gl.getUniformLocation(prog, 't');
  const uv0 = gl.getUniformLocation(prog, 'uv0');
  let copyHi = null, copyLo = null;
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); reportError('WebGL context lost'); });
  const upload = (unit, w, h, data, copy) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    if (copy) { copy.set(data); data = copy; }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
  };
  let gpuPath = null;
  if (OPT.gpu) {
    try { gpuPath = createGpuPath(gl); } catch (err) { reportError('GPU path: ' + (err.message || err)); }
  }
  stats.gpuPath = gpuPath ? 'on' : 'off';
  const screen = (r, unit, v0, vh) => {
    gl.useProgram(prog);
    gl.bindVertexArray(pvao);
    gl.viewport(r.x, view.ch - r.y - r.h, r.w, r.h);
    gl.uniform1i(uTex, unit);
    gl.uniform2f(uv0, v0, vh);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  return {
    kind: 'webgl2',
    gpu: !!gpuPath,
    gpuSequence() { return gpuPath?.seen.sequence || 0; },
    draw(fb) {
      const world = gameMap?.worldPresentation;
      world?.captureCompatibility(fb);
      if (world?.visible()) {
        const retained = gpuPath?.frame(fb, view.top.w, view.top.h, false);
        if (retained) Atomics.store(session.ctrl, C.HW_VRAM_ACK, retained.vramGen);
        stats.worldRenderer = { ...world.world.stats };
        return;
      }
      let hw = null;
      if (gpuPath && session && session.hw) {
        try { hw = gpuPath.frame(fb, view.top.w, view.top.h); } catch (err) {
          reportError('GPU path: ' + (err.message || err));
          gpuPath = null; hw = null; session.hw = false; writeView();
        }
        if (hw && session) Atomics.store(session.ctrl, C.HW_VRAM_ACK, hw.vramGen);
      }
      const hi = fb.subarray(HI_OFFSET, HI_OFFSET + HI_W * HI_H * 4);
      const lo = fb.subarray(0, FB_LO_BYTES);
      if (!copyHi) {
        try {
          if (!hw) upload(0, HI_W, HI_H, hi, null);
          upload(1, FB_W, FB_H, lo, null);
        } catch (err) {
          console.warn('SAB texture upload refused, copying frames:', err);
          copyHi = new Uint8Array(hi.length);
          copyLo = new Uint8Array(lo.length);
        }
      }
      if (copyHi) {
        if (!hw) upload(0, HI_W, HI_H, hi, copyHi);
        upload(1, FB_W, FB_H, lo, copyLo);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, view.cw, view.ch);
      gl.clearColor(BG_RGB[0], BG_RGB[1], BG_RGB[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const topDst = fitTopRect();
      if (hw) gpuPath.compose(topDst, view.ch);
      else screen(topDst, 0, 0, 1);
      if (view.bottom.w) screen(view.bottom, 1, 0.5, 0.5);
    },
    clear() { gl.viewport(0, 0, view.cw, view.ch); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); },
  };
}

function init2D() {
  const g = canvas.getContext('2d', { alpha: false });
  const mk = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  const srcHi = mk(HI_W, HI_H), srcLo = mk(FB_W, FB_H);
  const imgHi = new ImageData(HI_W, HI_H), imgLo = new ImageData(FB_W, FB_H);
  return {
    kind: 'canvas2d',
    draw(fb) {
      imgHi.data.set(fb.subarray(HI_OFFSET, HI_OFFSET + HI_W * HI_H * 4));
      imgLo.data.set(fb.subarray(0, FB_LO_BYTES));
      srcHi.getContext('2d').putImageData(imgHi, 0, 0);
      srcLo.getContext('2d').putImageData(imgLo, 0, 0);
      g.imageSmoothingEnabled = false;
      g.fillStyle = '#111317';
      g.fillRect(0, 0, view.cw, view.ch);
      const t = fitTopRect(), b = view.bottom;
      g.drawImage(srcHi, 0, 0, HI_W, HI_H, t.x, t.y, t.w, t.h);
      if (b.w) g.drawImage(srcLo, 0, 192, FB_W, 192, b.x, b.y, b.w, b.h);
    },
    clear() { g.fillStyle = '#000'; g.fillRect(0, 0, view.cw, view.ch); },
  };
}

let renderer = null;
function initRenderer() {
  if (OPT.renderer !== 'canvas2d') {
    try {
      const r = initGL();
      if (r) return r;
    } catch (err) {
      console.warn('WebGL2 init failed, using Canvas2D:', err);
    }
  }
  return init2D();
}

let lastLayoutKey = '';
function layout(arg) {
  const force = arg === true;
  const dpr = window.devicePixelRatio || 1;
  const col = $('game-column');
  const availW = Math.max(240, col?.clientWidth || window.innerWidth);
  const heading = document.querySelector('#game-column>.scene-heading')?.offsetHeight || 0;
  const availH = Math.max(240, (col?.clientHeight || window.innerHeight) - heading);
  const mode = gameHud?.mode || 'boot';
  const nextKey = `${availW}|${availH}|${dpr}|${mode}|${travelInputBlocked ? 1 : 0}`;
  if (!force && nextKey === lastLayoutKey && canvas.width === view.cw && canvas.height === view.ch) {
    return;
  }
  lastLayoutKey = nextKey;
  layoutChanged();

  if (mode === 'field' || mode === 'boot') {
    // Full-viewport 3D field: exact 100vw x 100dvh with true aspect ratio on both
    // landscape and portrait (no horizontal cover-crop), while view.top carries the
    // virtual 4:3 lens rect so picking and camera widen stay mathematically exact.
    const cw = Math.round(availW * dpr);
    const ch = Math.round(availH * dpr);
    const tw = Math.round(ch * 4 / 3);
    view.top = { x: Math.floor((cw - tw) / 2), y: 0, w: tw, h: ch };
    view.bottom = { x: cw, y: 0, w: 0, h: 0 };
    view.field = { x: 0, y: 0, w: cw, h: ch };
    view.cw = cw;
    view.ch = ch;
  } else if (mode === 'battle' || travelInputBlocked) {
    const h = Math.floor(Math.min(availH, availW * 3 / 4));
    const th = Math.round(h * dpr), tw = Math.round(h * 4 / 3 * dpr);
    view.top = { x: 0, y: 0, w: tw, h: th };
    view.bottom = { x: tw, y: 0, w: 0, h: 0 };
    view.field = view.top;
    view.cw = tw;
    view.ch = th;
  } else {
    const gap = Math.round(10 * dpr);
    if (availH > availW) {
      // Portrait native/menu: stack DS top & bottom screens vertically.
      const sh = Math.floor(Math.min((availH - 10) / 2, availW * 3 / 4) * dpr);
      const sw = Math.round(sh * 4 / 3);
      view.top = { x: 0, y: 0, w: sw, h: sh };
      view.bottom = { x: 0, y: sh + gap, w: sw, h: sh };
      view.field = view.top;
      view.cw = sw;
      view.ch = sh * 2 + gap;
    } else {
      const h = Math.floor(Math.min(availH, availW * 3 / 4));
      const th = Math.round(h * dpr), tw = Math.round(h * 4 / 3 * dpr);
      const sw = Math.floor((tw - gap) / 2), sh = Math.round(sw * 3 / 4);
      view.top = { x: 0, y: Math.floor((th - sh) / 2), w: sw, h: sh };
      view.bottom = { x: sw + gap, y: view.top.y, w: sw, h: sh };
      view.field = view.top;
      view.cw = tw;
      view.ch = th;
    }
  }

  canvas.width = view.cw;
  canvas.height = view.ch;
  canvas.style.width = `${view.cw / dpr}px`;
  canvas.style.height = `${view.ch / dpr}px`;
  $('stage').style.setProperty('--native-width', `${view.top.w / dpr}px`);
  stats.scale = view.top.h / 192;
  if (session && renderer) renderer.draw(session.fbViews[session.front]);
}

// ---- wide view: zoom & camera ----------------------------------------------
const ZOOM_MIN = 1, ZOOM_MAX = 4, ZOOM_DEFAULT = 2;
const ZOOM_FLOOR_PERCENT = 50, ZOOM_WIDEST = (100 * ZOOM_DEFAULT) / ZOOM_FLOOR_PERCENT;
const defaultZoom = () => (window.innerWidth < window.innerHeight ? 2.6 : ZOOM_DEFAULT);
const clampZoom = (zoom, widest) => Math.max(ZOOM_MIN, Math.min(widest, Math.round(zoom * 10000) / 10000 || defaultZoom()));
const viewOpt = { wide: true, zoom: defaultZoom() };
let savedView = null;
try {
  const v = JSON.parse(sessionStorage.getItem('hg.view') || localStorage.getItem('hg.view') || 'null');
  if (v && typeof v === 'object') {
    savedView = v;
    if (typeof v.wide === 'boolean') viewOpt.wide = v.wide;
    if (typeof v.zoom === 'number') viewOpt.zoom = v.zoom;
  }
} catch {}
if (params.get('wide') === '0') viewOpt.wide = false;
if (params.get('zoom')) viewOpt.zoom = Number(params.get('zoom'));
viewOpt.zoom = clampZoom(viewOpt.zoom, ZOOM_WIDEST);

const worldOwnsView = () => !!(session?.hw && gameMap?.session === session && gameMap.worldPresentation?.loaded);
function maxViewZoom() {
  const scene = worldOwnsView() ? ZOOM_WIDEST : Math.max(ZOOM_MAX, Math.min(8, Number(sandboxDefs[currentCityKey]?.maxZoom) || ZOOM_MAX));
  return Math.min(ZOOM_WIDEST, scene);
}

const WIDE_POLYGONS = 49152, FULL_FRAMES = 6;
let zoomLimit = null;
let fullFrames = 0;

function framePolygons(fb) {
  const R = new Uint32Array(fb.buffer, fb.byteOffset + GPU_OFFSET, 4);
  if (R[0] !== 0x31474748 || !R[3]) return null;
  return new Uint32Array(fb.buffer, fb.byteOffset + GPU_OFFSET + R[3] + 8, 1)[0];
}

function checkPolygonBudget(fb) {
  if (worldOwnsView()) { fullFrames = 0; zoomLimit = null; return; }
  if (!viewOpt.wide || viewOpt.zoom <= ZOOM_DEFAULT) { fullFrames = 0; return; }
  const n = framePolygons(fb);
  if (n === null) return;
  fullFrames = n >= WIDE_POLYGONS ? fullFrames + 1 : 0;
  if (fullFrames < FULL_FRAMES) return;
  fullFrames = 0;
  viewOpt.zoom = Math.max(ZOOM_DEFAULT, viewOpt.zoom / 1.25);
  zoomLimit = { zoom: Math.round(viewOpt.zoom * 100) / 100, yaw: camView.yaw, pitch: camView.pitch };
  writeView();
}

const PITCH_MIN = -0x1400, PITCH_MAX = 0x0800;
const camView = { yaw: 0, pitch: 0, panX: 0, panZ: 0 };
if (savedView) {
  for (const key of Object.keys(camView)) {
    if (typeof savedView[key] === 'number' && Number.isFinite(savedView[key])) camView[key] = Math.round(savedView[key]);
  }
  camView.yaw = ((camView.yaw % 0x10000) + 0x10000) % 0x10000;
  camView.pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, camView.pitch));
  camView.panX |= 0;
  camView.panZ |= 0;
}

function widestZoom() { return zoomLimit ? Math.min(zoomLimit.zoom, maxViewZoom()) : maxViewZoom(); }
function zoomSliderValue(zoom, widest = widestZoom()) {
  return widest > ZOOM_MIN ? Math.round(100 * Math.log(widest / zoom) / Math.log(widest / ZOOM_MIN)) : 100;
}

function writeView({ skipSliderValue = false } = {}) {
  if (zoomLimit && (zoomLimit.yaw !== camView.yaw || zoomLimit.pitch !== camView.pitch)) zoomLimit = null;
  const widest = widestZoom();
  viewOpt.zoom = clampZoom(viewOpt.zoom, widest);
  if (session) {
    Atomics.store(session.ctrl, C.VIEW_WIDE, viewOpt.wide ? 1 : 0);
    Atomics.store(session.ctrl, C.VIEW_SCALE, Math.round(4096 / viewOpt.zoom));
    Atomics.store(session.ctrl, C.VIEW_HIRES, Number(params.get('hires') || 0));
    Atomics.store(session.ctrl, C.VIEW_YAW, camView.yaw);
    Atomics.store(session.ctrl, C.VIEW_PITCH, camView.pitch);
    Atomics.store(session.ctrl, C.VIEW_PANX, camView.panX | 0);
    Atomics.store(session.ctrl, C.VIEW_PANZ, camView.panZ | 0);
    Atomics.store(session.ctrl, C.VIEW_HW, session.hw ? (worldOwnsView() && !gameMap.applying ? 3 : 1) : 0);
  }
  const effectiveZoom = viewOpt.wide ? viewOpt.zoom : ZOOM_MIN;
  const percent = `${Math.round(100 * ZOOM_DEFAULT / effectiveZoom)}%`;
  const sliderVal = String(zoomSliderValue(effectiveZoom, widest));
  const zoom = $('settings-zoom');
  if (zoom) {
    if (!skipSliderValue && zoom.value !== sliderVal) zoom.value = sliderVal;
    zoom.setAttribute('aria-valuetext', percent);
    zoom.style.setProperty('--fill', `${skipSliderValue ? zoom.value : sliderVal}%`);
    const out = $('settings-zoom-value');
    if (out) out.textContent = percent;
  }
  try { sessionStorage.setItem('hg.view', JSON.stringify({ ...viewOpt, ...camView })); } catch {}
}

let cameraAnimRaf = 0;
function cancelCameraAnim() {
  if (cameraAnimRaf) {
    cancelAnimationFrame(cameraAnimRaf);
    cameraAnimRaf = 0;
  }
}

function setZoomSlider(v) {
  cancelCameraAnim();
  const prevZoom = viewOpt.zoom;
  const widest = widestZoom();
  viewOpt.wide = true;
  viewOpt.zoom = widest * Math.pow(ZOOM_MIN / widest, Math.max(0, Math.min(100, v)) / 100);
  writeView({ skipSliderValue: true });
  tutorial?.onZoomChange(prevZoom, viewOpt.zoom, viewOpt.zoom / (prevZoom || ZOOM_DEFAULT));
}

function zoomBy(f) {
  cancelCameraAnim();
  const prevZoom = viewOpt.wide ? viewOpt.zoom : ZOOM_MIN;
  if (!viewOpt.wide) { viewOpt.zoom = ZOOM_MIN; viewOpt.wide = true; }
  viewOpt.zoom *= f;
  writeView();
  tutorial?.onZoomChange(prevZoom, viewOpt.zoom, f);
}

function resetZoom() {
  cancelCameraAnim();
  viewOpt.wide = true;
  viewOpt.zoom = defaultZoom();
  resetCamera();
}

function turnCamera(dyaw, dpitch) {
  cancelCameraAnim();
  const prevPitch = camView.pitch;
  camView.yaw = (((camView.yaw + Math.round(dyaw)) % 0x10000) + 0x10000) % 0x10000;
  camView.pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, camView.pitch + Math.round(dpitch)));
  writeView();
  tutorial?.onCameraTurn(dyaw, camView.pitch - prevPitch || dpitch);
}

function resetCamera() {
  cancelCameraAnim();
  camView.yaw = 0;
  camView.pitch = 0;
  camView.panX = 0;
  camView.panZ = 0;
  writeView();
}

function centerCamera({ animate = true, toast = true } = {}) {
  cancelCameraAnim();
  const targetZoom = defaultZoom();
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  const startYaw = camView.yaw > 0x8000 ? camView.yaw - 0x10000 : camView.yaw;
  const startPitch = camView.pitch;
  const startPanX = camView.panX;
  const startPanZ = camView.panZ;
  const startZoom = viewOpt.wide ? viewOpt.zoom : ZOOM_MIN;
  viewOpt.wide = true;

  if (!animate || reducedMotion) {
    viewOpt.zoom = targetZoom;
    camView.yaw = 0;
    camView.pitch = 0;
    camView.panX = 0;
    camView.panZ = 0;
    writeView();
  } else {
    const duration = 220;
    const t0 = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - t0) / duration);
      const ease = 1 - Math.pow(1 - p, 3);
      const yawVal = Math.round(startYaw * (1 - ease));
      camView.yaw = ((yawVal % 0x10000) + 0x10000) % 0x10000;
      camView.pitch = Math.round(startPitch * (1 - ease));
      camView.panX = Math.round(startPanX * (1 - ease));
      camView.panZ = Math.round(startPanZ * (1 - ease));
      viewOpt.zoom = startZoom + (targetZoom - startZoom) * ease;
      writeView();
      if (p < 1) cameraAnimRaf = requestAnimationFrame(step);
      else cameraAnimRaf = 0;
    };
    cameraAnimRaf = requestAnimationFrame(step);
  }
  if (toast) showCameraResetFeedback();
  tutorial?.onCenterCamera();
}

// ---- session (core worker) -------------------------------------------------
let session = null;

function onWorkerMessage(e) {
  const m = e.data;
  if (!m || !session || e.target !== session.worker) return;
  switch (m.type) {
    case 'log':
      console.log('[core]', m.text);
      break;
    case 'error':
      if (/host_reset\(/.test(m.message || '')) {
        console.log('[core] soft reset: restarting showcase');
        travelTo(currentCityKey);
        break;
      }
      reportError('core: ' + m.message);
      if (m.stack) console.error('[core]', m.stack);
      setStatus(tr('loading.core_error', { error: m.message }), 'err');
      break;
    case 'coreInfo': {
      const i = m.info || {};
      stats.romLoaded = true;
      stats.coreName = i.name || null;
      stats.bannerTitle = i.bannerTitle || null;
      setTranslatedStatus('loading.ready', {}, 'ok');
      break;
    }
    case 'memory':
      session.mem = new DataView(m.buffer);
      appearancePending = true;
      tryApplyAppearance();
      break;
    case 'romAttach':
      if (romStream && session.mem) {
        romStream.worker.postMessage({
          type: 'attach',
          buffer: session.mem.buffer,
          romPtr: m.romPtr,
          block: m.block,
          nranges: m.nranges,
          nchunks: m.nchunks,
        });
      } else {
        reportError('streamed game data: no loader or no shared memory');
      }
      break;
    case 'romPrepare': {
      const current = session;
      const recipe = worldStart?.repairs?.[0] || sandboxDefs[currentCityKey]?.terrainTextureRepair;
      import('./sandbox/terrain-textures.mjs').then(({ repairStreamTextures }) => {
        if (!recipe || !current?.mem || !romStream) throw new Error('The terrain repair is not ready.');
        return repairStreamTextures(current.mem.buffer, m.romPtr, m.imageSize, m.capacity, recipe, async (offset, length) => {
          if (session !== current) throw new Error('The game session changed.');
          await romStream.ensureRange(offset, length);
        });
      }).then((size) => current.worker.postMessage({ type: 'romPrepared', size }))
        .catch((error) => current?.worker.postMessage({ type: 'romPrepared', error: error.message }));
      break;
    }
    case 'romWant':
      if (romStream) romStream.worker.postMessage({ type: 'want', chunk: m.chunk });
      stats.romWaits = (stats.romWaits || 0) + 1;
      break;
    case 'editorBoot': {
      const current = session;
      current.mapRuntime?.onBoot(current, m.info).then(() => {
        if (session !== current) return;
        appearancePending = true;
        tryApplyAppearance();
      }).catch((err) => {
        if (session !== current) return;
        stopInitialBootTurbo();
        if (Atomics.load(current.ctrl, C.ED_REQ) === 2) {
          Atomics.store(current.ctrl, C.ED_REQ, -1);
          Atomics.notify(current.ctrl, C.ED_REQ);
        }
        if (!initialBootComplete) {
          updateBootProgress(bootProgress.stage, bootProgress.pct, { failed: true });
        }
        reportError('Map load: ' + (err.message || err));
        console.error(err);
      });
      break;
    }
    case 'stopped':
      console.log('[core] stopped after', m.frames, 'frames');
      break;
    default:
      break;
  }
}

async function startSession(rom, hdr, source, extra = {}) {
  stopSession();
  const ctrlSab = new SharedArrayBuffer(CTRL_INTS * 4);
  const ctrl = new Int32Array(ctrlSab);
  Atomics.store(ctrl, C.MIDDLE, 1);
  Atomics.store(ctrl, C.KEYINPUT, KEYINPUT_IDLE);
  Atomics.store(ctrl, C.XYBUF, XYBUF_IDLE);
  const fbSab = new SharedArrayBuffer(FB_BYTES * FB_COUNT);
  const fbViews = [];
  for (let i = 0; i < FB_COUNT; i++) fbViews.push(new Uint8Array(fbSab, i * FB_BYTES, FB_BYTES));

  const ed = worldStart;
  const def = ed ? null : resolveDefWithLandmark(currentCityKey);
  const sandbox = ed ? ed.sandbox : def ? compileSandbox(def) : null;
  if (worldStart && rom) {
    const { repairTerrainTextures } = await import('./sandbox/terrain-textures.mjs');
    for (const recipe of worldStart.repairs) rom = repairTerrainTextures(rom, recipe);
  }
  if (def?.terrainTextureRepair && rom) {
    const { repairTerrainTextures } = await import('./sandbox/terrain-textures.mjs');
    rom = repairTerrainTextures(rom, def.terrainTextureRepair);
  }
  if (worldStart && rom) {
    try {
      const { nativeTexts } = await import('./sandbox/native-text.mjs');
      rom = nativeTexts(rom, language());
    } catch (error) {
      console.warn('Native texts:', error);
    }
  }

  const w = warmWorker || spawnCoreWorker();
  warmWorker = null;
  const worker = w.worker;
  session = {
    worker, ctrl, fbViews, front: 2, lastSeq: 0,
    presented: 0, dup: 0, skipped: 0, hist: [], paused: false,
    sandbox: true,
    sandboxTitle: sandbox ? sandbox.title : '',
    mapRuntime: worldStart?.runtime || null,
    stream: !!extra.stream,
    hw: !!(renderer && renderer.gpu),
  };
  if (w.early.mem) session.mem = new DataView(w.early.mem);
  appearancePending = true;

  worker.onmessage = onWorkerMessage;
  worker.onerror = (e) => {
    e.preventDefault();
    reportError('core worker: ' + (e.message || 'failed to load'));
    setStatus(tr('loading.worker_error', { error: e.message || tr('loading.worker_not_loaded') }), 'err');
  };
  worker.onmessageerror = () => reportError('core worker: message could not be deserialized');

  stats.gameCode = hdr.gameCode;
  stats.romTitle = hdr.title;
  stats.romSource = source;
  stats.romLoaded = false;
  stats.bannerTitle = null;

  const romBuf = !rom ? null : rom.byteOffset === 0 && rom.byteLength === rom.buffer.byteLength ? rom.buffer : rom.slice().buffer;
  const transfer = romBuf ? [romBuf] : [];
  worker.postMessage({
    type: 'start',
    ctrlSab,
    fbSab,
    audioSab: audio.sab,
    rom: romBuf,
    save: null,
    stream: extra.stream || null,
    options: {
      turbo: OPT.turbo,
      core: OPT.core,
      mods: extra.mods === false ? false : OPT.mods,
      raster: OPT.raster,
      terrainRepair: worldStart?.repairs?.[0] || def?.terrainTextureRepair || null,
      sandbox,
      editor: ed ? { reserve: ed.reserve } : null,
    },
  }, transfer);
  writeInput();
  writeView();
  tryApplyAppearance();
}

function stopSession() {
  stopInitialBootTurbo({ discardAudio: false });
  const s = session;
  if (!s) return;
  if (s.stream && romStream) romStream.worker.postMessage({ type: 'detach' });
  Atomics.store(s.ctrl, C.CMD, CMD.STOP);
  Atomics.notify(s.ctrl, C.TARGET);
  Atomics.notify(s.ctrl, C.CMD);
  setTimeout(() => s.worker.terminate(), 250);
  session = null;
  mwWords = null;
  stats.romLoaded = false;
  stats.coreState = 'stopped';
}

function frameSlots(s) {
  if (s.slotViews || !s.mem || !Atomics.load(s.ctrl, C.FB_PTR0)) return;
  for (let i = 0; i < FB_COUNT; i++) {
    s.fbViews[i] = new Uint8Array(s.mem.buffer, Atomics.load(s.ctrl, C.FB_PTR0 + i), FB_BYTES);
  }
  s.slotViews = true;
}

function whiteShare(x0, y0, x1, y1) {
  if (!session) return 0;
  const fb = session.fbViews[session.front];
  let n = 0, w = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * FB_W + x) * 4;
      n++;
      if (fb[i] > 220 && fb[i + 1] > 220 && fb[i + 2] > 220) w++;
    }
  }
  return n ? w / n : 0;
}

function present() {
  const s = session;
  frameSlots(s);
  if (appearancePending) tryApplyAppearance();
  const m = Atomics.load(s.ctrl, C.MIDDLE);
  if (m & FB_DIRTY) {
    const old = Atomics.exchange(s.ctrl, C.MIDDLE, s.front);
    s.front = old & 3;
    const seq = Atomics.load(s.ctrl, C.FB_SEQ0 + s.front);
    if (s.lastSeq !== 0) {
      const gap = (seq - s.lastSeq) | 0;
      if (gap > 1) s.skipped += gap - 1;
    }
    s.lastSeq = seq;
    s.presented++;
    if (!mapFrameHeld) gameHud?.syncGameState();
    if (!mapFrameHeld) renderer.draw(s.fbViews[s.front]);
    checkPolygonBudget(s.fbViews[s.front]);
  } else if (s.lastSeq !== 0 && !s.paused) {
    s.dup++;
  }
}

// ---- pacing ----------------------------------------------------------------
let lastTickT = 0;
let accum = 0;
const tickDeltas = new Float64Array(32);
let tickDeltaN = 0;
let displayHz = 60;
let missedVsyncs = 0;
let pacingMode = OPT.turbo ? 'turbo' : OPT.pacing === 'auto' ? 'vsync' : OPT.pacing;
const releaseQueue = [];

function isModalBlockingWorld() {
  return Boolean(characterSelect?.isOpen() || gameHud?.panels.view === 'settings');
}

function isInitialBootSnapshotReady() {
  const snap = gameMap?.ui?.read?.() || gameHud?.snapshot;
  if (!snap || !(snap.flags & UI.FREE)) return false;
  const targetMap = gameMap?.bootMapId ?? 538;
  return snap.mapId === targetMap;
}

function isInitialBootComplete() {
  if (!session || !gameMap || !gameMap.ready || gameMap.applying) return false;
  const snap = gameMap.ui?.read?.() || gameHud?.snapshot;
  return Boolean(snap && (snap.flags & UI.FREE));
}

const INITIAL_BOOT_TURBO_MAX_FRAMES = 600;
const INITIAL_BOOT_TURBO_MAX_MS = 12000;
let initialBootTurboActive = false;
let initialBootTurboSession = null;
let initialBootTurboTimer = null;
let initialBootTurboStartedAt = 0;
let initialBootTurboStartFrame = 0;

function stopInitialBootTurbo({ discardAudio = true } = {}) {
  if (initialBootTurboTimer !== null) {
    clearInterval(initialBootTurboTimer);
    initialBootTurboTimer = null;
  }
  const target = initialBootTurboSession;
  const wasActive = initialBootTurboActive;
  initialBootTurboActive = false;
  initialBootTurboSession = null;
  if (!wasActive || !target) return;
  const ctrl = target.ctrl;
  Atomics.store(ctrl, C.STEP_ON, 0);
  Atomics.store(ctrl, C.STEP_BUDGET, 0);
  Atomics.store(ctrl, C.TURBO, OPT.turbo ? 1 : 0);
  Atomics.notify(ctrl, C.STEP_BUDGET);
  Atomics.notify(ctrl, C.TARGET);
  if (discardAudio && audio.h) {
    const w = Atomics.load(audio.h, A.W);
    Atomics.store(audio.h, A.R, w);
    Atomics.store(audio.h, A.PRIMED, 0);
  }
  accum = 0;
  lastTickT = 0;
  if (session === target) {
    session.hist.length = 0;
    session.dup = 0;
    session.skipped = 0;
  }
}

function startInitialBootTurbo(target = session) {
  if (OPT.turbo || initialBootComplete || initialBootFailed || !target) return;
  const hidden = document.body.dataset.entryState !== 'ready' || travelOverlayActive;
  if (!hidden || isInitialBootSnapshotReady() || isInitialBootComplete()) return;
  if (initialBootTurboActive && initialBootTurboSession === target) return;
  if (initialBootTurboActive) stopInitialBootTurbo({ discardAudio: false });
  const ctrl = target.ctrl;
  if (Atomics.load(ctrl, C.TURBO) || Atomics.load(ctrl, C.STEP_ON)) return;
  initialBootTurboActive = true;
  initialBootTurboSession = target;
  initialBootTurboStartedAt = performance.now();
  initialBootTurboStartFrame = Atomics.load(ctrl, C.FRAME);
  Atomics.store(ctrl, C.TURBO, 1);
  Atomics.store(ctrl, C.STEP_BUDGET, 180);
  Atomics.store(ctrl, C.STEP_ON, 1);
  Atomics.notify(ctrl, C.STEP_BUDGET);
  Atomics.notify(ctrl, C.TARGET);
  initialBootTurboTimer = setInterval(() => {
    if (!initialBootTurboActive || session !== initialBootTurboSession || !session) {
      stopInitialBootTurbo();
      return;
    }
    const elapsedMs = performance.now() - initialBootTurboStartedAt;
    const elapsedFrames = (Atomics.load(ctrl, C.FRAME) - initialBootTurboStartFrame) | 0;
    const screenHidden = document.body.dataset.entryState !== 'ready' || travelOverlayActive;
    if (
      initialBootComplete
      || initialBootFailed
      || !screenHidden
      || isInitialBootSnapshotReady()
      || isInitialBootComplete()
      || elapsedFrames >= INITIAL_BOOT_TURBO_MAX_FRAMES
      || elapsedMs >= INITIAL_BOOT_TURBO_MAX_MS
    ) {
      stopInitialBootTurbo();
      if (!initialBootComplete && isInitialBootComplete()) {
        updateBootProgress('ready', 100, { ready: true });
        syncCorePause();
      }
      return;
    }
    const remainingCap = INITIAL_BOOT_TURBO_MAX_FRAMES - elapsedFrames;
    if (Atomics.load(ctrl, C.STEP_BUDGET) < 40 && remainingCap > 0) {
      Atomics.store(ctrl, C.STEP_BUDGET, Math.min(120, remainingCap));
      Atomics.notify(ctrl, C.STEP_BUDGET);
    }
  }, 4);
}

function shouldPauseCore() {
  return Boolean(session && !mapChanging && isModalBlockingWorld() && isInitialBootComplete());
}

function syncCorePause() {
  bgm.setDucked(Boolean(welcomeCompleted && characterSelect?.isOpen()));
  if (!session) return;
  const wantPaused = shouldPauseCore();
  if (session.paused === wantPaused) return;
  session.paused = wantPaused;
  if (wantPaused) {
    Atomics.store(session.ctrl, C.CMD, CMD.PAUSE);
    Atomics.notify(session.ctrl, C.TARGET);
    Atomics.notify(session.ctrl, C.CMD);
    // Keep AudioContext alive while Settings is open so Volume slider changes are audible live.
    if ((!welcomeCompleted || document.hidden || audio.muted) && audio.ctx?.state === 'running') {
      audio.ctx.suspend().catch(() => {});
    }
  } else {
    Atomics.store(session.ctrl, C.CMD, CMD.RESUME);
    Atomics.notify(session.ctrl, C.CMD);
    Atomics.notify(session.ctrl, C.TARGET);
    if (welcomeCompleted && !document.hidden && !audio.muted && audio.ctx && audio.ctx.state !== 'running') {
      audio.ctx.resume().then(() => bgm.sync()).catch(() => {});
    }
  }
}

function pace(dt) {
  const ctrl = session.ctrl;
  Atomics.add(ctrl, C.VSYNC, 1);
  if (OPT.turbo || session.paused || Atomics.load(ctrl, C.STEP_ON) || Atomics.load(ctrl, C.ED_REQ) === 2) return;
  if (OPT.pacing === 'auto') {
    const off = Math.abs(displayHz - 60);
    if (pacingMode === 'vsync' && off > 2.5) pacingMode = 'accum';
    else if (pacingMode === 'accum' && off <= 1.5) pacingMode = 'vsync';
  }
  let n;
  if (pacingMode === 'vsync') {
    const period = 1000 / displayHz;
    n = dt >= 1.5 * period ? Math.min(3, Math.round(dt / period)) : 1;
    if (n > 1) missedVsyncs += n - 1;
  } else {
    accum += (Math.min(dt, 100) * DS_FPS) / 1000;
    n = Math.floor(accum);
    accum -= n;
    if (n > 2) n = 2;
  }
  if (n > 0) {
    Atomics.add(ctrl, C.TARGET, n);
    Atomics.notify(ctrl, C.TARGET);
  }
}

function writeSubScreen() {
  const hidden = gameHud?.mode === 'field' && !view.bottom.w ? 1 : 0;
  const lines = !!gameMap?.doc?.settings?.flashQuake;
  const word = hidden | (lines ? 0 : 2);
  if (word !== session.subHidden) {
    session.subHidden = word;
    Atomics.store(session.ctrl, C.VIEW_SUB, word);
  }
}

function tick(t) {
  stats.rafCount++;
  const dt = lastTickT ? t - lastTickT : 1000 / 60;
  lastTickT = t;
  if (dt > 0 && dt < 250) tickDeltas[tickDeltaN++ & 31] = dt;
  if ((stats.rafCount & 7) === 0 && tickDeltaN >= 8) {
    const n = Math.min(tickDeltaN, 32);
    const sorted = Array.from(tickDeltas.subarray(0, n)).sort((a, b) => a - b);
    displayHz = 1000 / sorted[n >> 1];
  }
  if (initialBootTurboActive && (initialBootComplete || initialBootFailed || isInitialBootSnapshotReady() || isInitialBootComplete())) {
    stopInitialBootTurbo();
  }
  if (!initialBootComplete && isInitialBootComplete()) {
    stopInitialBootTurbo();
    updateBootProgress('ready', 100, { ready: true });
  }
  syncCorePause();
  if (session?.paused) {
    accum = 0;
    if (gameMap?.worldPresentation && !gameMap.worldPresentation.canvas.hidden) {
      gameMap.worldPresentation.canvas.hidden = true;
    }
    requestAnimationFrame(tick);
    return;
  }
  pollGamepads();
  gameMap?.update();
  while (releaseQueue.length && releaseQueue[0].at <= stats.rafCount) {
    const r = releaseQueue.shift();
    scriptMask &= ~r.bit;
    writeInput();
  }
  if (session) {
    present();
    if (!initialBootComplete) {
      if (isInitialBootComplete()) {
        stopInitialBootTurbo();
        updateBootProgress('ready', 100, { ready: true });
        syncCorePause();
      } else if (gameMap?.ready && bootProgress.pct < 97 && (stats.rafCount & 15) === 0) {
        updateBootProgress('starting', bootProgress.pct + 1);
      }
    }
    if (((kbMask | (padMask & ~blockedPadMask) | scriptMask) & DIR_MASK) || stickOn || autoRunActive) {
      writeInput();
    }
    if (mapFrameHeld && $('scene-title').textContent !== mapFrameTitle) $('scene-title').textContent = mapFrameTitle;
    writeSubScreen();
    pace(dt);
  }
  requestAnimationFrame(tick);
}

// ---- audio -----------------------------------------------------------------
let savedMuted = false;
try { savedMuted = (sessionStorage.getItem('hg.muted') ?? localStorage.getItem('hg.muted')) === '1'; } catch {}
let savedVolume = 1;
try {
  const v = Number(localStorage.getItem('hg.volume'));
  if (localStorage.getItem('hg.volume') !== null && Number.isFinite(v)) savedVolume = Math.max(0, Math.min(1, v));
} catch {}
if (savedVolume === 0) { savedVolume = 1; savedMuted = true; }
const audio = { ctx: null, node: null, gain: null, sab: null, h: null, f: null, muted: savedMuted, volume: savedVolume };
const bgm = new BgmPlayer();

function initAudioRing() {
  audio.sab = new SharedArrayBuffer(AUDIO_HDR_BYTES + AUDIO_CAP * 4);
  audio.h = new Int32Array(audio.sab, 0, 16);
  audio.f = new Float32Array(audio.sab, 0, 16);
  Atomics.store(audio.h, A.CAP, AUDIO_CAP);
  Atomics.store(audio.h, A.TARGET, Math.round((4.5 * AUDIO_RATE) / DS_FPS));
}

async function initAudio() {
  try {
    let ctx;
    try {
      ctx = new AudioContext({ latencyHint: 'playback' });
    } catch {
      ctx = new AudioContext();
    }
    audio.ctx = ctx;
    await ctx.audioWorklet.addModule(uiAsset('audio-worklet.js'));
    const node = new AudioWorkletNode(ctx, 'ring-player', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions: { sab: audio.sab, baseStep: AUDIO_RATE / ctx.sampleRate },
    });
    node.onprocessorerror = () => reportError('audio worklet: processor error');
    const gain = ctx.createGain();
    gain.gain.value = audio.muted ? 0 : audio.volume;
    node.connect(gain);
    gain.connect(ctx.destination);
    audio.node = node;
    audio.gain = gain;
    bgm.attach(ctx, gain);
    setMuted(audio.muted);
    if ((document.hidden || !welcomeCompleted) && ctx.state === 'running') {
      ctx.suspend().catch(() => {});
    }
    stats.audioSampleRate = ctx.sampleRate;
  } catch (err) {
    reportError('audio init failed: ' + (err.message || err));
  }
}

function resumeAudio(event) {
  if (event?.target?.closest?.('#hud-sound-btn,#settings-volume')) return;
  if (document.hidden || audio.muted || !welcomeCompleted) return;
  if (audio.ctx && audio.ctx.state !== 'running') {
    audio.ctx.resume().then(() => bgm.sync()).catch(() => {});
  } else if (audio.ctx && audio.ctx.state === 'running') {
    bgm.sync();
  }
}

function setMuted(m) {
  audio.muted = m;
  if (audio.gain && audio.ctx) {
    const g = audio.gain.gain, now = audio.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(m ? 0 : audio.volume, now + 0.015);
  }
  if (audio.ctx) {
    if (m || document.hidden || !welcomeCompleted) {
      if (audio.ctx.state === 'running') audio.ctx.suspend().catch(() => {});
    } else if (audio.ctx.state !== 'running') {
      audio.ctx.resume().then(() => bgm.sync()).catch(() => {});
    } else {
      bgm.sync();
    }
  }
  gameHud?.setSound(m, audio.volume);
  try { sessionStorage.setItem('hg.muted', m ? '1' : '0'); } catch {}
}

document.addEventListener('visibilitychange', () => {
  if (!audio.ctx) return;
  if (document.hidden) {
    if (audio.ctx.state === 'running') audio.ctx.suspend().catch(() => {});
  } else if (welcomeCompleted && !audio.muted && audio.ctx.state !== 'running') {
    audio.ctx.resume().then(() => bgm.sync()).catch(() => {});
  }
});

function setVolume(v) {
  v = Math.max(0, Math.min(1, Number(v) || 0));
  if (v > 0) {
    audio.volume = v;
    try { localStorage.setItem('hg.volume', String(v)); } catch {}
  }
  setMuted(v === 0);
}

// ---- input (keyboard, gamepad, mouse walk, camera orbit) -------------------
const DEFAULT_KEYMAP = {
  UP: ['ArrowUp', 'KeyW'], DOWN: ['ArrowDown', 'KeyS'], LEFT: ['ArrowLeft', 'KeyA'], RIGHT: ['ArrowRight', 'KeyD'],
  A: ['KeyX', 'Space', 'Enter'], B: ['KeyZ', 'ShiftLeft', 'ShiftRight'], X: ['KeyR'], Y: ['KeyF'], L: ['KeyQ'], R: ['KeyE'],
  START: ['KeyV'], SELECT: ['Backspace'],
};
const LABELS = {
  UP: 'ui.d_pad_up', DOWN: 'ui.d_pad_down', LEFT: 'ui.d_pad_left', RIGHT: 'ui.d_pad_right',
  A: 'keys.A', B: 'keys.B', X: 'keys.X', Y: 'keys.Y', L: 'keys.L', R: 'keys.R', START: 'ui.start', SELECT: 'ui.select',
};
let keymap = loadKeymap();
let codeToBtn = indexKeymap(keymap);
const heldCodes = new Set();
let kbMask = 0, padMask = 0, blockedPadMask = 0, scriptMask = 0;
let rebinding = null;
const PAGE_KEYS = new Set(['Equal', 'NumpadAdd', 'Minus', 'NumpadSubtract', 'Digit0', 'Numpad0', 'F1', 'F2']);

function cancelRebinding() {
  if (!rebinding) return;
  rebinding.cell.classList.remove('listening');
  rebinding = null;
}

function loadKeymap() {
  try {
    const m = JSON.parse(localStorage.getItem('hg.keymap') || 'null');
    if (m && typeof m === 'object') return { ...DEFAULT_KEYMAP, ...m };
  } catch {}
  return { ...DEFAULT_KEYMAP };
}

function saveKeymap() {
  try { localStorage.setItem('hg.keymap', JSON.stringify(keymap)); } catch {}
}

function indexKeymap(m) {
  const idx = {};
  for (const [b, codes] of Object.entries(m)) for (const c of codes) idx[c] = b;
  return idx;
}

function prettyCode(code) {
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Arrow')) return code.slice(5);
  return code.replace(/(Left|Right)$/, ' $1').replace('Shift ', 'Shift');
}

function recomputeKb() {
  let m = 0;
  for (const c of heldCodes) { const b = codeToBtn[c]; if (b) m |= BTN[b]; }
  kbMask = m;
}

const DIR_MASK = BTN.UP | BTN.DOWN | BTN.LEFT | BTN.RIGHT;
let autoRunActive = false;
let lastEffectiveMask = 0;

function isInputBlocked() {
  return uiInputBlocked || characterInputBlocked || travelInputBlocked || travelOverlayActive;
}

function canAutoRun() {
  if (isInputBlocked() || gameHud?.mode !== 'field') return false;
  const snap = gameHud?.snapshot;
  if (!snap || !(snap.flags & UI.FREE) || (snap.flags & (UI.NATIVE | UI.BATTLE | UI.ROOT))) return false;
  const w = mouseWords();
  if (w) {
    const st = fieldState(w);
    if (!st.free || w[MW.TASK]) return false;
  }
  return true;
}

function writeInput() {
  if (!session) return;
  if (isInputBlocked()) {
    autoRunActive = false;
    lastEffectiveMask = 0;
    const { keyinput, xybuf } = toHardware(0);
    Atomics.store(session.ctrl, C.KEYINPUT, keyinput);
    Atomics.store(session.ctrl, C.XYBUF, xybuf);
    return;
  }
  const gamepadMask = padMask & ~blockedPadMask;
  const fieldX = gameHud?.mode === 'field' ? BTN.X : 0;
  let mask = (kbMask | gamepadMask | scriptMask) & ~fieldX;
  const movingDir = !!(mask & DIR_MASK) || stickOn;
  // Always run when moving freely in field mode, never while dialogue/menus are open.
  autoRunActive = movingDir && canAutoRun();
  if (autoRunActive) mask |= BTN.B;
  lastEffectiveMask = mask;
  const { keyinput, xybuf } = toHardware(mask);
  Atomics.store(session.ctrl, C.KEYINPUT, keyinput);
  Atomics.store(session.ctrl, C.XYBUF, xybuf);
}

function isTextField(t) {
  if (!t || !t.tagName) return false;
  if (t.isContentEditable) return true;
  if (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return true;
  return t.tagName === 'INPUT' && !['file', 'button', 'checkbox', 'radio'].includes(t.type);
}

window.addEventListener('keydown', (e) => {
  if (characterSelect?.isOpen()) return;
  resumeAudio();
  if (e.code === 'F1') { e.preventDefault(); overlay.classList.toggle('on'); updateOverlay(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) {
    if (e.key === 'Meta' && heldCodes.size) { heldCodes.clear(); recomputeKb(); writeInput(); }
    return;
  }
  if (!rebinding && !isTextField(e.target)) {
    if (e.code === 'Equal' || e.code === 'NumpadAdd') { e.preventDefault(); zoomBy(1 / 1.25); return; }
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') { e.preventDefault(); zoomBy(1.25); return; }
    if (e.code === 'Digit0' || e.code === 'Numpad0') { e.preventDefault(); centerCamera({ animate: true, toast: true }); return; }
    if (e.code === 'F2') { e.preventDefault(); viewOpt.wide = !viewOpt.wide; writeView(); return; }
    if (e.code === 'KeyC' && !codeToBtn[e.code]) { e.preventDefault(); centerCamera({ animate: true, toast: true }); return; }
  }
  if (rebinding) {
    e.preventDefault();
    const { btn, cell } = rebinding;
    rebinding = null;
    cell.classList.remove('listening');
    if (e.code !== 'Escape' && !PAGE_KEYS.has(e.code)) {
      for (const b of Object.keys(keymap)) keymap[b] = keymap[b].filter((c) => c !== e.code);
      keymap[btn] = [e.code];
      saveKeymap();
      codeToBtn = indexKeymap(keymap);
      heldCodes.clear();
      recomputeKb();
      writeInput();
    }
    buildKeymapUI();
    return;
  }
  if (isTextField(e.target)) return;
  if (!codeToBtn[e.code]) return;
  e.preventDefault();
  if (e.repeat) return;
  heldCodes.add(e.code);
  recomputeKb();
  writeInput();
});

window.addEventListener('keyup', (e) => {
  if (characterSelect?.isOpen()) return;
  if (!codeToBtn[e.code]) return;
  e.preventDefault();
  heldCodes.delete(e.code);
  recomputeKb();
  writeInput();
});

window.addEventListener('blur', () => {
  cancelRebinding();
  heldCodes.clear();
  recomputeKb();
  writeInput();
  activeTouches.clear();
  pinchState = null;
  camPointer = null;
  camMode = null;
  camDrag = false;
});
window.addEventListener('pointerdown', (e) => { if (rebinding && !rebinding.cell.contains(e.target)) cancelRebinding(); }, true);

let stickOn = false;
function pollGamepads() {
  if (!navigator.getGamepads) return;
  let m = 0, sx = 0, sy = 0;
  for (const gp of navigator.getGamepads()) {
    if (!gp || !gp.connected) continue;
    const b = (i) => gp.buttons[i] && gp.buttons[i].pressed;
    if (b(0)) m |= BTN.B;
    if (b(1)) m |= BTN.A;
    if (b(2)) m |= BTN.Y;
    if (b(3)) m |= BTN.X;
    if (b(4) || b(6)) m |= BTN.L;
    if (b(5) || b(7)) m |= BTN.R;
    if (b(8)) m |= BTN.SELECT;
    if (b(9)) m |= BTN.START;
    if (b(12)) m |= BTN.UP;
    if (b(13)) m |= BTN.DOWN;
    if (b(14)) m |= BTN.LEFT;
    if (b(15)) m |= BTN.RIGHT;
    const ax = gp.axes[0] || 0, ay = gp.axes[1] || 0;
    if (ax < -0.5) m |= BTN.LEFT;
    if (ax > 0.5) m |= BTN.RIGHT;
    if (ay < -0.5) m |= BTN.UP;
    if (ay > 0.5) m |= BTN.DOWN;
    if (Math.hypot(ax, ay) > Math.hypot(sx, sy)) { sx = ax; sy = ay; }
  }
  if (isInputBlocked()) { blockedPadMask |= m; sx = 0; sy = 0; }
  else blockedPadMask &= m;
  const w = mouseWords();
  const dead = Math.hypot(sx, sy) < 0.2;
  if (w && (!dead || stickOn)) {
    w[MW.STICK_X] = dead ? 0 : Math.round(sx * 4096);
    w[MW.STICK_Y] = dead ? 0 : Math.round(sy * 4096);
    stickOn = !dead;
  }
  if (m !== padMask) {
    padMask = m;
    writeInput();
    if (m) resumeAudio();
  }
}

let touchPointer = null;
let lastTouch = { x: 0, y: 0 };
function pushTouch(x, y, down) {
  if (isInputBlocked() && down) return;
  if (!session) return;
  const c = session.ctrl;
  const i = Atomics.load(c, C.TOUCH_W);
  Atomics.store(c, C.TOUCH_RING + (i & (TOUCH_RING_LEN - 1)), packTouch(x, y, down));
  Atomics.store(c, C.TOUCH_W, (i + 1) | 0);
}

function touchRectCss() {
  const r = canvas.getBoundingClientRect();
  const k = r.width / view.cw, b = view.bottom;
  return { x: r.left + b.x * k, y: r.top + b.y * k, w: b.w * k, h: b.h * k };
}

function toScreen(e) {
  const t = touchRectCss();
  const fx = (e.clientX - t.x) / t.w, fy = (e.clientY - t.y) / t.h;
  const x = Math.floor(fx * 256), y = Math.floor(fy * 192);
  return { x: Math.max(0, Math.min(255, x)), y, inBottom: fx >= 0 && fx < 1 && fy >= 0 && fy < 1 };
}

function topRectCss(r = canvas.getBoundingClientRect()) {
  const k = r.width / view.cw, t = view.top;
  return { x: r.left + t.x * k, y: r.top + t.y * k, w: t.w * k, h: t.h * k };
}

function fieldRectCss(r = canvas.getBoundingClientRect()) {
  const k = r.width / view.cw, f = view.field;
  return { x: r.left + f.x * k, y: r.top + f.y * k, w: f.w * k, h: f.h * k };
}

function inTopScreen(e) {
  const t = gameMap?.worldPresentation?.visible() ? fieldRectCss() : topRectCss();
  return e.clientX >= t.x && e.clientX < t.x + t.w && e.clientY >= t.y && e.clientY < t.y + t.h;
}

canvas.addEventListener('wheel', (e) => {
  if (isInputBlocked() || !inTopScreen(e)) return;
  e.preventDefault();
  const pinchBoost = e.ctrlKey ? 4 : 1;
  zoomBy(Math.pow(1.0015, e.deltaY * pinchBoost * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1)));
}, { passive: false });
canvas.addEventListener('gesturestart', (e) => e.preventDefault());
canvas.addEventListener('gesturechange', (e) => e.preventDefault());
canvas.addEventListener('gestureend', (e) => e.preventDefault());
canvas.addEventListener('dblclick', (e) => e.preventDefault());
canvas.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
canvas.addEventListener('touchmove', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });

const MW = {
  MAGIC: 0x574D4748, HOVER: 2, HX: 3, HY: 4, CLICKS: 5, CX: 6, CY: 7, RUN: 8,
  FRAME: 16, FREE: 17, TASK: 44, KIND: 20, WALKING: 21,
  FREE_OFF: 31, STICK_X: 32, STICK_Y: 33, FAR_HOVER: 48, FAR_CLICK: 50, WORDS: 52,
};
const DRAG_PX_MOUSE = 6;
const DRAG_PX_TOUCH = 10;
const PINCH_COOLDOWN_MS = 280;
let mwWords = null;
const freeWalk = params.get('freemove') !== '0';

function mouseWords() {
  if (!session || !session.mem) return null;
  if (mwWords && mwWords.buffer === session.mem.buffer) return mwWords;
  const ptr = Atomics.load(session.ctrl, C.MOUSE_PTR);
  if (!ptr) return null;
  let w = new Int32Array(session.mem.buffer, ptr, 48);
  if (w[1] >= 3) w = new Int32Array(session.mem.buffer, ptr, MW.WORDS);
  if (w[0] !== MW.MAGIC) return null;
  w[MW.FREE_OFF] = freeWalk ? 0 : 1;
  return (mwWords = w);
}

function topPos(e) {
  const t = topRectCss();
  return { x: Math.round(((e.clientX - t.x) / t.w) * 256 * 16), y: Math.round(((e.clientY - t.y) / t.h) * 192 * 16) };
}

const fieldSeen = { f: -1, t: 0 };
function fieldState(w) {
  const now = performance.now();
  if (w[MW.FRAME] !== fieldSeen.f) { fieldSeen.f = w[MW.FRAME]; fieldSeen.t = now; }
  const field = now - fieldSeen.t < 300;
  const free = field && w[MW.FRAME] - w[MW.FREE] <= 3;
  return { field, free };
}

function hoverCursor(w) {
  const k = w[MW.KIND];
  canvas.style.cursor = w[MW.HOVER] && (k === 2 || k === 3) ? 'pointer' : '';
}

setInterval(() => {
  const w = mouseWords();
  if (w) {
    fieldState(w);
    hoverCursor(w);
    if (w[MW.HOVER]) farMousePoint(w, MW.FAR_HOVER, { x: w[MW.HX], y: w[MW.HY] });
  }
  gameHud?.syncSocialPill?.();
}, 50);

function farMousePoint(w, index, p) {
  if (w.length < MW.WORDS) return;
  const target = gameMap?.farWalkPoint?.(p.x / 4096, p.y / 3072);
  w[index + 1] = target ? Math.round(target.y * 4096) : 0;
  w[index] = target ? 1 + target.x + (target.z << 16) : 0;
}

function hoverAt(e) {
  const w = mouseWords();
  if (!w) return;
  if (!e || !inTopScreen(e)) { w[MW.HOVER] = 0; canvas.style.cursor = ''; return; }
  const p = topPos(e);
  farMousePoint(w, MW.FAR_HOVER, p);
  w[MW.HX] = p.x;
  w[MW.HY] = p.y;
  w[MW.HOVER] = 1;
  hoverCursor(w);
}

function isBottomFieldUiOpen() {
  const fieldUI = gameMap?.worldPresentation?.fieldUI;
  return Boolean(fieldUI?.mesh?.visible && fieldUI.lastBottom >= 96);
}

function isFieldDialogueOpen() {
  if (isInputBlocked() || gameHud?.mode !== 'field') return false;
  const w = mouseWords();
  if (w) {
    const st = fieldState(w);
    if (st.field && !st.free && w[MW.TASK]) return true;
  }
  return !!gameHud?.fieldBusy;
}

const CLICK_DEDUP_MS = 180;
const CLICK_DEDUP_PX = 24;
let lastClickAt = { t: -1e9, x: 0, y: 0 };

function isDuplicateTap(e) {
  const now = performance.now();
  const x = e?.clientX ?? 0;
  const y = e?.clientY ?? 0;
  if (now - lastClickAt.t < CLICK_DEDUP_MS && Math.hypot(x - lastClickAt.x, y - lastClickAt.y) < CLICK_DEDUP_PX) {
    return true;
  }
  lastClickAt = { t: now, x, y };
  return false;
}

function clickAt(e) {
  if (isInputBlocked() || isDuplicateTap(e)) return;
  const w = mouseWords();
  if (!w) return;
  const st = fieldState(w);
  if (st.free) {
    const p = topPos(e);
    w[MW.CX] = p.x;
    w[MW.CY] = p.y;
    // Character always runs on tap-to-walk / click-to-walk.
    w[MW.RUN] = 1;
    farMousePoint(w, MW.FAR_CLICK, p);
    Atomics.add(w, MW.CLICKS, 1);
  } else if ((st.field && w[MW.TASK]) || gameHud?.fieldBusy) {
    pressButton('A', 4);
  }
}

let resetToastEl = null;
let resetToastTimer = null;
function showCameraResetFeedback() {
  const stage = $('stage');
  if (!stage) return;
  resetToastEl?.remove();
  clearTimeout(resetToastTimer);
  const toast = document.createElement('div');
  toast.className = 'camera-reset-toast';
  toast.setAttribute('role', 'status');
  toast.textContent = tutorialText('cameraResetToast');
  stage.appendChild(toast);
  resetToastEl = toast;
  resetToastTimer = setTimeout(() => {
    if (resetToastEl === toast) resetToastEl = null;
    toast.remove();
  }, 1200);
}

const activeTouches = new Map();
let pinchState = null;
let pinchSuppressUntil = 0;
let camPointer = null, camLast = null, camStart = null, camDrag = false, camMode = null;

function pinchDistance() {
  const iter = activeTouches.values();
  const a = iter.next().value;
  const b = iter.next().value;
  if (!a || !b) return 0;
  return Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
}

canvas.addEventListener('pointerdown', (e) => {
  if (isInputBlocked()) return;
  resumeAudio();
  const p = toScreen(e);
  const isTouch = e.pointerType === 'touch';
  if (isTouch) tutorial?.setInputMode(true);

  if (isTouch && !p.inBottom && inTopScreen(e)) {
    e.preventDefault();
    activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    if (activeTouches.size >= 2) {
      // Transition cleanly into 2-finger pinch-to-zoom; suppress orbit & walk taps.
      cancelCameraAnim();
      camPointer = null;
      camMode = null;
      camDrag = true;
      pinchState = { startDist: pinchDistance(), startZoom: viewOpt.wide ? viewOpt.zoom : ZOOM_MIN };
      return;
    }
    if (performance.now() < pinchSuppressUntil) return;
    camPointer = e.pointerId;
    camLast = { x: e.clientX, y: e.clientY };
    camStart = camLast;
    camMode = isFieldDialogueOpen() ? 'dialogue' : 'touch';
    camDrag = false;
    return;
  }

  const mouse = e.pointerType === 'mouse';
  const turnButton = mouse && (e.button === 1 || e.button === 2);
  if (!p.inBottom && camPointer === null && (e.button === 0 || turnButton) && inTopScreen(e)) {
    e.preventDefault();
    camPointer = e.pointerId;
    camLast = { x: e.clientX, y: e.clientY };
    camStart = camLast;
    camMode = turnButton ? 'turn' : (!turnButton && isFieldDialogueOpen()) ? 'dialogue' : mouse ? 'click' : 'touch';
    camDrag = camMode === 'turn';
    if (camDrag) { hoverAt(null); canvas.style.cursor = 'grabbing'; }
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    return;
  }
  if (!p.inBottom || touchPointer !== null || e.button !== 0) return;
  e.preventDefault();
  touchPointer = e.pointerId;
  try { canvas.setPointerCapture(e.pointerId); } catch {}
  lastTouch = { x: p.x, y: Math.min(191, p.y) };
  pushTouch(lastTouch.x, lastTouch.y, 1);
});

canvas.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
canvas.addEventListener('pointermove', (e) => {
  if (isInputBlocked()) return;
  if (e.pointerType === 'touch' && activeTouches.has(e.pointerId)) {
    activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activeTouches.size >= 2) {
      cancelCameraAnim();
      const dist = pinchDistance();
      if (!pinchState) {
        pinchState = { startDist: dist, startZoom: viewOpt.wide ? viewOpt.zoom : ZOOM_MIN };
      } else {
        const prevZoom = viewOpt.wide ? viewOpt.zoom : ZOOM_MIN;
        const targetZoom = pinchState.startZoom * (pinchState.startDist / dist);
        const factor = targetZoom / (prevZoom || ZOOM_DEFAULT);
        viewOpt.wide = true;
        viewOpt.zoom = targetZoom;
        writeView();
        // If clamped at min/max, re-anchor so reversing pinch direction has zero deadzone.
        if (Math.abs(viewOpt.zoom - targetZoom) > 0.001) {
          pinchState.startDist = dist;
          pinchState.startZoom = viewOpt.zoom;
        }
        tutorial?.onZoomChange(prevZoom, viewOpt.zoom, factor);
      }
      return;
    }
  }
  if (e.pointerId === camPointer) {
    if (camMode === 'dialogue') return;
    if (camMode === 'touch' && performance.now() < pinchSuppressUntil) return;
    const threshold = camMode === 'touch' ? DRAG_PX_TOUCH : DRAG_PX_MOUSE;
    const moved = Math.hypot(e.clientX - camStart.x, e.clientY - camStart.y) >= threshold;
    if (camMode === 'click') {
      if (moved) camDrag = true;
      hoverAt(e);
      return;
    }
    if (!camDrag && !moved) return;
    if (!camDrag) { camDrag = true; hoverAt(null); }
    const t = topRectCss();
    const spanW = Math.max(320, Math.min(t.w, window.innerWidth || t.w));
    const spanH = Math.max(320, Math.min(t.h, window.innerHeight || t.h));
    turnCamera(-(e.clientX - camLast.x) * 0x10000 / spanW, -(e.clientY - camLast.y) * 0x3000 / spanH);
    camLast = { x: e.clientX, y: e.clientY };
    return;
  }
  if (e.pointerId !== touchPointer) {
    if (e.pointerType === 'mouse') hoverAt(e);
    return;
  }
  const list = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
  for (const ev of list.length ? list : [e]) {
    const p = toScreen(ev);
    lastTouch = { x: p.x, y: Math.max(0, Math.min(191, p.y)) };
    pushTouch(lastTouch.x, lastTouch.y, 1);
  }
});

const endTouch = (e) => {
  if (activeTouches.has(e.pointerId)) {
    activeTouches.delete(e.pointerId);
    if (pinchState) {
      pinchSuppressUntil = performance.now() + PINCH_COOLDOWN_MS;
      if (activeTouches.size < 2) pinchState = null;
      camPointer = null;
      camMode = null;
      camDrag = false;
      return;
    }
  }
  if (e.pointerId === camPointer) {
    const wasDrag = camDrag;
    const wasMode = camMode;
    camPointer = null;
    camMode = null;
    camDrag = false;
    if (wasMode === 'turn') {
      canvas.style.cursor = '';
    } else if (wasMode === 'dialogue') {
      if (e.type === 'pointerup' && !isInputBlocked() && !isDuplicateTap(e)) pressButton('A', 4);
    } else if (!wasDrag && e.type === 'pointerup' && performance.now() >= pinchSuppressUntil && inTopScreen(e)) {
      clickAt(e);
    }
    if (e.pointerType === 'mouse') hoverAt(e);
    return;
  }
  if (e.pointerId !== touchPointer) return;
  touchPointer = null;
  pushTouch(lastTouch.x, lastTouch.y, 0);
};
canvas.addEventListener('pointerup', endTouch);
canvas.addEventListener('pointercancel', endTouch);
canvas.addEventListener('pointerleave', (e) => { if (e.pointerId !== camPointer) hoverAt(null); });
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

function btnBit(name) {
  const bit = BTN[String(name).toUpperCase()];
  if (!bit) throw new Error('unknown DS button: ' + name);
  return bit;
}

function pressButton(name, ticks = 6) {
  const bit = btnBit(name);
  scriptMask |= bit;
  writeInput();
  releaseQueue.push({ bit, at: stats.rafCount + ticks });
}

function pressUiButton(name) {
  if (!session) return;
  const current = session, bit = btnBit(name);
  const until = Atomics.load(current.ctrl, C.FRAME) + 6, started = performance.now();
  scriptMask |= bit;
  writeInput();
  const release = () => {
    if (session !== current || Atomics.load(current.ctrl, C.FRAME) >= until || performance.now() - started > 2000) {
      scriptMask &= ~bit;
      writeInput();
    } else setTimeout(release, 16);
  };
  setTimeout(release, 16);
}

window.__input = {
  down(name) { scriptMask |= btnBit(name); writeInput(); },
  up(name) { scriptMask &= ~btnBit(name); writeInput(); },
  press: pressButton,
  touch(x, y, down = true) { pushTouch(x | 0, y | 0, down ? 1 : 0); },
};

// ---- stats overlay (F1) ----------------------------------------------------
const r1 = (v) => Math.round(v * 10) / 10;
function updateStats() {
  const now = performance.now();
  stats.coi = self.crossOriginIsolated === true;
  stats.renderer = gameMap?.worldPresentation?.visible() ? gameMap.worldPresentation.world.stats.backend : renderer ? renderer.kind : null;
  stats.displayHz = r1(displayHz);
  stats.missedVsyncs = missedVsyncs;
  stats.pacing = OPT.turbo ? 'turbo' : pacingMode;
  const s = session;
  if (s) {
    const c = s.ctrl;
    const frame = Atomics.load(c, C.FRAME);
    s.hist.push({ t: now, frame, presented: s.presented });
    while (s.hist.length > 2 && now - s.hist[0].t > 1000) s.hist.shift();
    const h0 = s.hist[0];
    const dts = (now - h0.t) / 1000;
    stats.gameFps = dts > 0.2 ? r1((frame - h0.frame) / dts) : 0;
    stats.presentedFps = dts > 0.2 ? r1((s.presented - h0.presented) / dts) : 0;
    stats.frameCounter = frame;
    stats.presented = s.presented;
    stats.dupFrames = s.dup;
    stats.skippedFrames = s.skipped;
    stats.workerFrameMs = {
      p50: Atomics.load(c, C.W_P50_US) / 1000,
      p99: Atomics.load(c, C.W_P99_US) / 1000,
      max: Atomics.load(c, C.W_MAX_US) / 1000,
      last: Atomics.load(c, C.W_LAST_US) / 1000,
    };
    stats.coreState = CORE_STATE[Atomics.load(c, C.STATE)] || 'unknown';
    stats.resyncs = Atomics.load(c, C.RESYNC);
    stats.audioOverruns = Atomics.load(c, C.AUDIO_OVERRUN);
  } else {
    stats.gameFps = 0;
    stats.presentedFps = 0;
    if (stats.coreState !== 'stopped') stats.coreState = 'idle';
  }
  if (audio.h) {
    const w = Atomics.load(audio.h, A.W), rd = Atomics.load(audio.h, A.R);
    stats.audioFill = (w - rd) | 0;
    stats.audioFillMs = r1((stats.audioFill * 1000) / AUDIO_RATE);
    stats.audioUnderruns = Atomics.load(audio.h, A.UNDERRUN);
    stats.audioResyncs = Atomics.load(audio.h, A.RESYNC);
    stats.audioRms = Math.round(audio.f[A.F_RMS] * 1e5) / 1e5;
    stats.audioRatio = Math.round(audio.f[A.F_RATIO] * 1e5) / 1e5 || 1;
  }
  stats.audioState = audio.ctx ? audio.ctx.state : 'none';
  stats.bgmRegion = bgm.active?.region || bgm.desiredRegion || null;
  updateOverlay();
}

function updateOverlay() {
  if (!overlay.classList.contains('on')) return;
  const s = stats;
  overlay.textContent = [
    `city     ${currentCityKey}`,
    `core     ${s.coreName || '-'} ${s.coreState}  ${s.gameCode || ''}`,
    `game     ${s.gameFps.toFixed(1)} fps   frame ${s.frameCounter}`,
    `present  ${s.presentedFps.toFixed(1)} fps  dup ${s.dupFrames}  skip ${s.skippedFrames}`,
    `display  ${s.displayHz} Hz  pacing ${s.pacing}  ${s.renderer}`,
    `worker   p50 ${s.workerFrameMs.p50.toFixed(2)}  p99 ${s.workerFrameMs.p99.toFixed(2)}  max ${s.workerFrameMs.max.toFixed(2)} ms`,
    `audio    ${s.audioState} ${s.audioSampleRate} Hz  fill ${s.audioFillMs} ms`,
    s.lastError ? `error    ${s.lastError}` : '',
  ].filter(Boolean).join('\n');
}

// ---- Settings keymap UI ----------------------------------------------------
function buildKeymapUI() {
  const t = $('keymap');
  if (!t) return;
  t.textContent = '';
  for (const b of BTN_ORDER) {
    const row = document.createElement('tr');
    const name = document.createElement('td');
    name.textContent = tr(LABELS[b]);
    const cell = document.createElement('td');
    for (const code of keymap[b] || []) {
      const k = document.createElement('kbd');
      k.textContent = prettyCode(code);
      cell.append(k);
    }
    const action = document.createElement('td');
    const set = document.createElement('button');
    set.type = 'button';
    set.textContent = tr('ui.set');
    set.title = tr('controls.bind', { name: tr(LABELS[b]) });
    set.addEventListener('click', () => {
      set.blur();
      if (rebinding) rebinding.cell.classList.remove('listening');
      rebinding = { btn: b, cell };
      cell.classList.add('listening');
    });
    action.append(set);
    row.append(name, cell, action);
    t.append(row);
  }
}

$('keys-reset')?.addEventListener('click', (e) => {
  e.currentTarget.blur();
  keymap = { ...DEFAULT_KEYMAP };
  saveKeymap();
  codeToBtn = indexKeymap(keymap);
  buildKeymapUI();
});
document.addEventListener('pointerdown', resumeAudio, { capture: true });
document.addEventListener('touchend', resumeAudio, { capture: true, passive: true });
document.addEventListener('click', resumeAudio, { capture: true });

// ---- CharacterSelect & HUD wiring ------------------------------------------
function openCharacterSelect(mode = 'change') {
  gameHud?.panels.close(false);
  characterSelect?.open({
    mode,
    currentAppearance,
    currentCity: currentCityKey,
  });
}

async function finishInitialBootReveal(targetCity) {
  if (initialBootRevealRunning) return;
  initialBootRevealRunning = true;
  try {
    showTravelOverlay(targetCity, {
      mode: 'initial',
      stage: bootProgress.stage || 'core',
      pct: Math.max(10, bootProgress.pct),
    });
    if (bootPromise) {
      try { await bootPromise; } catch {}
    }
    if (currentCityKey !== targetCity || !session) {
      await travelTo(targetCity, null, 0, { initial: true });
    }
    const waitStart = performance.now();
    while (!initialBootFailed && !isInitialBootComplete()) {
      if (performance.now() - waitStart > 45000) break;
      await new Promise((r) => requestAnimationFrame(r));
    }
    if (initialBootFailed || !session) {
      hideTravelOverlay({ immediate: true });
      return;
    }
    updateBootProgress('ready', 100, { ready: true });
    appearancePending = true;
    tryApplyAppearance();
    document.body.dataset.entryState = 'ready';
    syncCorePause();
    layout();
    // Let Valencia render its first playable 3D frame behind the overlay before fading out.
    travelOverlayOpaque = false;
    const paintStart = performance.now();
    while (gameMap?.ready && gameMap.firstPlayable === false && performance.now() - paintStart < 1500) {
      await new Promise((r) => requestAnimationFrame(r));
    }
    hideTravelOverlay();
  } finally {
    initialBootRevealRunning = false;
  }
}

async function handleCharacterConfirm(appearance, cityKey) {
  currentAppearance = saveAppearance(appearance);
  appearancePending = true;
  tryApplyAppearance();

  const targetCity = resolveCityKey(cityKey || currentCityKey);
  const wasWelcome = !welcomeCompleted;
  welcomeCompleted = true;
  resumeAudio();
  if (wasWelcome || targetCity === currentCityKey) {
    bgm.playCity(targetCity);
  }

  if (wasWelcome) {
    const alreadyReady = !mapChanging && isInitialBootComplete() && currentCityKey === targetCity;
    if (alreadyReady) {
      updateBootProgress('ready', 100, { ready: true });
      document.body.dataset.entryState = 'ready';
      syncCorePause();
      layout();
      tutorial?.maybeAutoStart();
      scheduleCityPreload();
      return;
    }
    syncCorePause();
    await finishInitialBootReveal(targetCity);
    return;
  }

  syncCorePause();
  if (cityKey && targetCity !== currentCityKey) {
    await travelTo(targetCity);
  }
}

characterSelect = new CharacterSelect({
  initialAppearance: currentAppearance,
  initialCity: currentCityKey,
  cities: SHOWCASE_CITIES,
  onConfirm: ({ appearance, cityKey }) => { handleCharacterConfirm(appearance, cityKey); },
  onCancel: () => {},
  blockInput(on) {
    characterInputBlocked = !!on;
    if (on) { heldCodes.clear(); kbMask = 0; pushTouch(0, 0, false); }
    writeInput();
    syncCorePause();
    tutorial?.render();
  },
});
characterSelect.setPreloadProgress({
  cityLabel: travelCityInfo(bootProgress.cityKey).label,
  stage: bootProgress.stage,
  pct: bootProgress.pct,
  ready: bootProgress.ready,
  failed: bootProgress.failed,
});

gameHud = new GameHud({
  getSession: () => session,
  C,
  layout,
  blockInput(on) {
    if (uiInputBlocked === on) {
      syncCorePause();
      return;
    }
    uiInputBlocked = on;
    if (on) { heldCodes.clear(); kbMask = 0; blockedPadMask |= padMask; }
    else blockedPadMask &= padMask;
    writeInput();
    syncCorePause();
    tutorial?.render();
  },
  press: pressUiButton,
  soundMuted: () => audio.muted,
  soundVolume: () => audio.volume,
  setVolume: (v) => { setVolume(v); resumeAudio(); },
  toggleSound: () => { setMuted(!audio.muted); resumeAudio(); },
  resetCamera: () => centerCamera({ animate: true, toast: true }),
  setZoomSlider,
  refreshZoom: writeView,
  cities: SHOWCASE_CITIES,
  currentCity: () => currentCityKey,
  travelTo,
  onTravelProgress: (stage, pct) => updateTravelProgress(stage, pct),
  getAppearance: () => currentAppearance,
  openCharacterSelect: () => openCharacterSelect('change'),
  entryReady: () => welcomeCompleted && (!session?.mapRuntime || (session.mapRuntime.ready && session.mapRuntime.firstPlayable !== false)),
  prefetchMap: (map, x, z) => romStream?.prefetchMap(map, x, z),
  mapName,
  travelTitle: () => gameMap?.voyageTitle?.() || gameMap?.travel?.riding?.() || '',
  overlayActive: () => !!characterSelect?.isOpen() || travelOverlayActive,
  isDialogueOpen: () => isFieldDialogueOpen() || isBottomFieldUiOpen(),
  onFieldStateChange: () => {
    writeInput();
    gameHud?.syncSocialPill?.();
  },
  onWorldReady: () => {
    tutorial?.maybeAutoStart();
    scheduleCityPreload();
  },
  replayTutorial: () => tutorial?.reset(),
});

function getPlayerPos() {
  const s = gameHud?.snapshot;
  if (!s) return null;
  return { x: s.x, z: s.z, mapId: s.mapId, free: !!(s.flags & UI.FREE) };
}

function getZoomInfo() {
  const effective = viewOpt.wide ? viewOpt.zoom : ZOOM_MIN;
  return {
    zoom: viewOpt.zoom,
    wide: viewOpt.wide,
    min: ZOOM_MIN,
    max: widestZoom(),
    percent: Math.round(100 * ZOOM_DEFAULT / effective),
  };
}

tutorial = new ShowcaseTutorial({
  host: $('stage'),
  getPlayerPos,
  getCamera: () => ({ ...camView }),
  getZoom: getZoomInfo,
  isGameplayVisible: () => document.body.dataset.entryState === 'ready'
    && gameHud?.mode === 'field'
    && !gameHud?.panels.view
    && !characterSelect?.isOpen()
    && !travelOverlayActive,
});

window.__showcase = {
  cities: SHOWCASE_CITIES,
  currentCity: () => currentCityKey,
  appearance: () => ({ ...currentAppearance }),
  travelTo,
  openCharacterSelect,
  openSettings: () => gameHud?.panels.open('settings'),
  hud: () => gameHud,
  gameMap: () => gameMap,
  getZoom: getZoomInfo,
  setZoom: (z) => {
    const prev = viewOpt.zoom;
    viewOpt.wide = true;
    viewOpt.zoom = z;
    writeView();
    tutorial?.onZoomChange(prev, viewOpt.zoom, viewOpt.zoom / (prev || ZOOM_DEFAULT));
  },
  resetZoom,
  getCamera: () => ({ ...camView }),
  resetCamera,
  centerCamera,
  onTravelProgress: (stage, pct) => updateTravelProgress(stage, pct),
  bootProgress: () => ({ ...bootProgress }),
  getPlayerPos,
  isRunning: () => ({
    alwaysRun: true,
    autoRunActive,
    clickRun: !!(mouseWords()?.[MW.RUN]),
    walking: !!(mouseWords()?.[MW.WALKING]),
    bHeld: !!(lastEffectiveMask & BTN.B),
  }),
  bgm: {
    state: () => bgm.getState(),
    regionForCityKey,
  },
  tutorial: {
    state: () => tutorial?.getState() || null,
    start: () => tutorial?.start({ force: true }),
    reset: () => tutorial?.reset(),
    skip: () => tutorial?.skip(),
  },
};

onLanguageChange(() => {
  if (statusTranslation) {
    const { key, options, kind } = statusTranslation;
    setTranslatedStatus(key, options, kind);
  }
  refreshTravelOverlayLanguage();
  writeView();
  setMuted(audio.muted);
  rebinding = null;
  buildKeymapUI();
  document.documentElement.style.setProperty('--key-listening', JSON.stringify(tr('controls.listening')));
});
document.documentElement.style.setProperty('--key-listening', JSON.stringify(tr('controls.listening')));

// ---- boot ------------------------------------------------------------------
async function boot() {
  renderer = initRenderer();
  renderer.clear();
  layout();
  writeView();
  window.addEventListener('resize', layout);
  window.visualViewport?.addEventListener('resize', layout);
  buildKeymapUI();
  setInterval(updateStats, 250);

  if (!self.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    reportError('not crossOriginIsolated');
    setTranslatedStatus('loading.not_isolated', {}, 'err');
    updateStats();
    return;
  }

  initAudioRing();
  void initAudio();
  bgm.preload(regionForCityKey(currentCityKey));
  if (OPT.skipWelcome) bgm.playCity(currentCityKey);
  requestAnimationFrame(tick);

  if (!OPT.skipWelcome) {
    document.body.dataset.entryState = 'welcome';
    openCharacterSelect('welcome');
  }

  // Download & prepare Valencia in the background while Character Select is open.
  // Do NOT call scheduleCityPreload() here — preloading Asturias/Taichung/SF starts
  // only after Valencia is playable (entryState === 'ready' && firstPlayable).
  bootPromise = travelTo(currentCityKey, null, 0, { initial: true });
  if (OPT.skipWelcome) {
    await finishInitialBootReveal(currentCityKey);
  } else {
    await bootPromise;
  }
  updateStats();
}

boot().catch((err) => {
  reportError(err.message || err);
  setStatus(tr('loading.startup_failed', { error: err.message || err }), 'err');
  const message = $('startup-message');
  if (message) {
    message.textContent = String(err.message || err);
    if (message.parentElement) message.parentElement.dataset.kind = 'err';
  }
});
