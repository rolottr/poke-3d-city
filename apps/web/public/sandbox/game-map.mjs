// Game map loading, 3D scene compilation, zone passages, building interiors, caching, and preloading.
import { nativeAsset, uiAsset } from '../asset-urls.js';
import { language, tr, onLanguageChange } from '../i18n.js';
import { loadCatalogue } from '../editor/load-catalogue.mjs';
import { Catalog } from '../editor/catalog.mjs';
import { EditorLive, RESERVE } from '../editor/live.mjs';
import { pickCompiledFloor } from '../editor/floor-pick.mjs';
import { compileScene, exportNativeMap } from '../editor/compile.mjs';
import { compiledSceneKey, readCompiledScene, writeCompiledScene } from '../editor/compiled-cache.mjs';
import { fromFile } from '../editor/doc.mjs';
import { originalMaps, nativeMapStart } from '../editor/map-library.mjs';
import { FieldView } from '../editor/view.mjs';
import { createTravel, travelCode } from '../editor/travel.mjs';
import { SectionBanner } from './section-banner.mjs';
import { WorldPresentation } from '../engine/world-presentation.mjs';
import { loadModernModels } from '../engine/modern-assets.mjs';
import { timeOfDayPhase, animationModelIds } from '../engine/scenery-clips.mjs';
import { WorldCamera } from '../engine/world-camera.mjs';
import { SceneSource } from '../engine/scene-source.mjs';
import { originalMapHeader, originalMapRecord, originalDocument, compileOriginalSource } from '../engine/original-source.mjs';
import { buildScripts } from '../editor/script.mjs';
import { NARC, RomImage, parseArea, parseLand } from '../editor/rom.mjs';
import { parseBmd } from '../editor/nitro.mjs';
import { originalViewBounds } from '../engine/original-view.mjs';
import { areaLightFile } from '../engine/world-lighting.mjs';
import { C } from '../shared.js';
import { rangeIndex, chunksForRange } from '../romstream-ranges.js';
import { GameUiState, UI } from '../ui/state.js';
import { languageBanks, nativeBankIds, storyNativeBanks } from './native-text.mjs';
import { DEFAULT_CITY_KEY, PRIMARY_CITIES, SHOWCASE_CITIES } from './cities.mjs';

const sandboxDefCache = new Map();
const sandboxDefLoads = new Map();

function isSlowConnection() {
  const c = globalThis.navigator?.connection;
  return !!(c?.saveData || ['slow-2g', '2g'].includes(c?.effectiveType)
    || (Number.isFinite(c?.downlink) && c.downlink < 1));
}

function waitIdle(timeout = 1200) {
  return new Promise((resolve) => {
    if (typeof globalThis.requestIdleCallback === 'function') {
      globalThis.requestIdleCallback(() => resolve(), { timeout });
    } else {
      setTimeout(resolve, 32);
    }
  });
}

function nextFrameTick() {
  return new Promise((resolve) => {
    if (typeof globalThis.requestAnimationFrame === 'function' && globalThis.document?.visibilityState !== 'hidden') {
      globalThis.requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 8);
    }
  });
}

async function fetchResilient(url, { retries = 2, cache = 'force-cache', binary = false } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, { cache });
      if (response.ok) return binary ? await response.arrayBuffer() : await response.text();
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        throw new Error(`HTTP ${response.status}`);
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < retries) {
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  throw lastError || new Error('Network request failed.');
}

const fetchTextResilient = (url, opts) => fetchResilient(url, { ...opts, binary: false });

function modernModelIds(doc) {
  if (!doc) return [];
  const ids = new Set();
  for (const b of doc.buildings || []) {
    if (Number.isInteger(b?.model)) ids.add(b.model);
    for (const d of b?.doors || []) if (Number.isInteger(d?.model)) ids.add(d.model);
  }
  for (const b of doc.backgroundDistrict?.buildings || []) {
    if (Number.isInteger(b?.model)) ids.add(b.model);
  }
  return [...ids];
}

// Keep all NPCs, signs, doors, and local ferries (e.g. SF Pier 39 <-> Alcatraz),
// while stripping story/quiz walk-over triggers and non-local native map warps.
function showcaseDocument(doc) {
  if (!doc) return doc;
  const localTransport = Array.isArray(doc.transport) ? doc.transport.filter((r) => r.local) : doc.transport;
  const hasTriggers = Array.isArray(doc.triggers) && doc.triggers.length > 0;
  const droppedTransport = Array.isArray(doc.transport) && localTransport.length !== doc.transport.length;
  if (!hasTriggers && !droppedTransport) return doc;
  return {
    ...doc,
    triggers: [],
    ...(Array.isArray(doc.transport) ? { transport: localTransport } : {}),
  };
}

export function withSays(doc, says) {
  if (!says?.size) return doc;
  return {
    ...doc,
    scenes: (doc.scenes || []).map((sc) => {
      const texts = says.get(sc.id);
      if (!texts) return sc;
      let i = 0;
      const kind = (st) => (st.say !== undefined ? 'say' : st.tip !== undefined ? 'tip' : null);
      return {
        ...sc,
        steps: (sc.steps || []).map((st) => (kind(st) && i < texts.length ? { ...st, [kind(st)]: texts[i++] } : st)),
      };
    }),
  };
}

function extractExtraBlocks(def) {
  if (!def) return [];
  return [
    ...(def.assetBlocks || []),
    ...(def.grid || []).flatMap((row) => row.split(/\s+/).filter((cell) => /^L\d+$/.test(cell)).map((cell) => ({
      land: Number(cell.slice(1)), area: def.area, map: def.map, title: def.title,
    }))),
  ];
}

async function loadSandboxDef(key, definitions) {
  if (definitions[key]?._loaded) {
    sandboxDefCache.set(key, definitions[key]);
    return definitions[key];
  }
  if (sandboxDefCache.has(key)) {
    const cached = sandboxDefCache.get(key);
    definitions[key] = cached;
    return cached;
  }
  if (!sandboxDefLoads.has(key)) {
    sandboxDefLoads.set(key, fetchTextResilient(uiAsset(`sandbox/${key}.json`))
      .then((text) => {
        const def = { ...JSON.parse(text), _loaded: true };
        sandboxDefCache.set(key, def);
        definitions[key] = def;
        return def;
      })
      .finally(() => { sandboxDefLoads.delete(key); }));
  }
  return sandboxDefLoads.get(key);
}

export async function createGameMap(shell, definitions) {
  const snapshotRequest = async () => {
    const man = await shell.getStream?.()?.ready;
    if (!man?.runtimeCatalogue) return null;
    const source = man.runtimeCatalogue;
    const url = source.contentUrl || new URL(source.url, nativeAsset('data/heartgold.json')).href;
    const text = await fetchTextResilient(url);
    const snapshot = JSON.parse(text);
    if (snapshot.version !== 1) throw new Error('The map catalogue version is not supported.');
    return snapshot;
  };
  const initialDefsRequest = async () => {
    const loaded = Object.values(definitions).filter((def) => def?._loaded);
    if (loaded.length) return loaded;
    const fallback = await loadSandboxDef(DEFAULT_CITY_KEY, definitions).catch(() => {
      throw new Error(tr('loading.map_list_failed'));
    });
    return [fallback];
  };
  const [data, snapshot, maps] = await Promise.all([
    loadCatalogue(shell.editorCatalogueRequest),
    snapshotRequest(),
    initialDefsRequest(),
  ]);
  data.extraBlocks = maps.flatMap(extractExtraBlocks);
  data.maps = Object.fromEntries(data.maps.map((map) => [map.id, map]));
  return new GameMap(
    shell,
    data,
    maps.flatMap((def) => (def.terrainTextureRepair ? [def.terrainTextureRepair] : [])),
    definitions,
    snapshot,
  );
}

export function preloadShowcaseCities(gameMap) {
  return gameMap?.preloadShowcaseCities?.() ?? Promise.resolve();
}

function sourceCacheKey(doc, clockPhase) {
  const cells = (doc?.cells || [])
    .map((cell) => (cell ? `${cell.land ?? ''}:${cell.area ?? ''}:${cell.map ?? ''}` : ''))
    .join(',');
  const tiles = doc?.tiles ? Object.keys(doc.tiles).length : 0;
  const models = [
    ...(doc?.buildings || []).flatMap((b) => [b.model, ...(b.doors || []).map((d) => d.model)]),
    ...(doc?.backgroundDistrict?.buildings || []).map((b) => b.model),
  ].filter(Number.isInteger).join(',');
  return `${clockPhase}|${doc?.settings?.template ?? ''}|${doc?.source?.map ?? ''}|${doc?.source?.matrix ?? ''}|${doc?.source?.areaBank ?? ''}|${cells}|t:${tiles}|m:${models}`;
}

export class GameMap {
  constructor(shell, data, repairs, definitions = {}, runtimeCatalogue = null) {
    this.shell = shell; this.data = data; this.repairs = repairs; this.definitions = definitions;
    this.runtimeCatalogue = runtimeCatalogue;
    this.documents = new Map();
    this.documentLoads = new Map();
    this.patches = new Map();
    this.compiledWorlds = new WeakMap();
    this.ensuredSources = new WeakMap();
    this.sourceChunks = new WeakMap();
    this.sourcePhases = new WeakMap();
    this.ui = new GameUiState(() => this.shell.session, C);
    this.says = new Map();
    this.msgLang = null;
    this.patchEnd = null;
    this.preloadPromise = null;
    this.preloadAborted = false;
    this.registeredDefs = new WeakSet();
    this.cityGroupLoaded = new Set();
    for (const def of Object.values(definitions)) {
      if (def?._loaded) this.registeredDefs.add(def);
    }
    this.ready = false; this.applying = false; this.firstPlayable = true; this.bootModern = false;
    this.originalPhase = null; this.originalFailedPhase = null;
    this.el = document.getElementById('game-shell');
    this.viewEl = document.getElementById('stage');
    this.travel = createTravel(this, {
      className: 'game-travel',
      buttonClass: 'game-travel-button',
      text: (key, params) => tr(`ui.travel_${key}`, params),
    });
    this.offLanguage = onLanguageChange(() => this.relanguage());
    this.banner = new SectionBanner(this.viewEl, () => {
      const top = this.shell.topRect?.(), field = this.shell.fieldRect?.() || top;
      return top ? { x: field.x, y: field.y, w: top.w, h: top.h } : null;
    });
  }
  get mode() { return this.shell.session === this.session ? 'play' : 'inactive'; }
  toast(text, error = false) { this.shell.setStatus?.(text, error ? 'err' : 'ok'); }
  reportProgress(stage, pct) {
    try { this.shell?.onTravelProgress?.(stage, pct); } catch { /* ignore UI callback error */ }
  }
  loadDocument(editorMap, { retries = 2 } = {}) {
    if (this.documents.has(editorMap)) return Promise.resolve(this.documents.get(editorMap));
    if (this.documentLoads.has(editorMap)) return this.documentLoads.get(editorMap);
    const binary = editorMap.endsWith('.hgm-map');
    const loading = fetchResilient(uiAsset(editorMap), { retries, binary })
      .then((payload) => {
        const doc = showcaseDocument(fromFile(payload));
        this.documents.set(editorMap, doc);
        return doc;
      })
      .finally(() => { this.documentLoads.delete(editorMap); });
    this.documentLoads.set(editorMap, loading);
    return loading;
  }
  preloadModernFor(doc) {
    if (!doc || !this.cat) return Promise.resolve();
    try {
      const template = this.data.maps[doc.settings?.template] || this.data.maps[60];
      const templateArea = doc.source?.areaBank ?? template?.areaDataBank;
      if (templateArea !== undefined && (this.cat.area(templateArea).light & 0xff) === 0) return Promise.resolve();
      const ids = modernModelIds(doc);
      return ids.length ? loadModernModels(this.cat, ids) : Promise.resolve();
    } catch {
      return Promise.resolve();
    }
  }
  registerSandboxDef(def) {
    if (!def || this.registeredDefs.has(def)) return;
    this.registeredDefs.add(def);
    const extra = extractExtraBlocks(def);
    if (extra.length) {
      this.data.extraBlocks ||= [];
      this.data.extraBlocks.push(...extra);
    }
    if (def.terrainTextureRepair) this.repairs.push(def.terrainTextureRepair);
  }
  ensureCityGroupDefs(def) {
    const cityKey = def?.city?.key;
    if (!cityKey || this.cityGroupLoaded.has(cityKey)) return;
    const siblings = SHOWCASE_CITIES.filter((c) => c.city === cityKey);
    if (siblings.length <= 1) return;
    this.cityGroupLoaded.add(cityKey);
    for (const entry of siblings) {
      if (this.definitions[entry.key]?._loaded) continue;
      loadSandboxDef(entry.key, this.definitions)
        .then((loaded) => this.registerSandboxDef(loaded))
        .catch(() => { this.cityGroupLoaded.delete(cityKey); });
    }
  }
  async prepare(def, sandbox) {
    this.registerSandboxDef(def);
    this.ensureCityGroupDefs(def);
    let doc = null;
    if (def.editorMap) {
      try {
        doc = await this.loadDocument(def.editorMap);
      } catch {
        throw new Error(tr('loading.map_failed'));
      }
      if (typeof def.variant === 'function') {
        const key = `${def.editorMap}#variant:${def.variant.name}`;
        if (!this.documents.has(key)) this.documents.set(key, showcaseDocument(def.variant(doc)));
        doc = this.documents.get(key);
      }
      // Enforce wildPokemon: false (bit 0) and runningShoes: true (bit 3) on every showcase map.
      sandbox = {
        ...sandbox,
        map: 538, gridW: 0, gridH: 0, grid: [], area: -1,
        rules: ((sandbox.rules | 25) & ~6),
      };
    }
    const originalMap = Number.isInteger(sandbox?.map) && sandbox.map !== 538;
    const clockPhase = timeOfDayPhase(doc?.settings?.time || (def.nativeMap || originalMap ? 'clock' : 'day'));
    if (def.nativeMap) {
      const map = this.maps.find((m) => m.id === def.nativeMap);
      await this.ensureNativeMapStart(map, clockPhase);
      sandbox = { ...sandbox, ...nativeMapStart(map, this.cat) };
    }
    this.next = { def, doc, sandbox, clockPhase };
    return { sandbox, reserve: RESERVE, runtime: this, repairs: this.repairs };
  }
  async ensureNativeMapStart(map, clockPhase = timeOfDayPhase('clock')) {
    if (!map || !this.cat || !this.session?.stream || !map.cells?.length) return;
    const width = map.width || Math.max(...map.cells.map((cell) => cell.x)) - (map.x0 || 0) + 1;
    const height = map.height || Math.max(...map.cells.map((cell) => cell.z)) - (map.z0 || 0) + 1;
    const cells = new Array(width * height).fill(null);
    for (const cell of map.cells) {
      const x = cell.x - (map.x0 || 0), z = cell.z - (map.z0 || 0);
      if (x >= 0 && z >= 0 && x < width && z < height) cells[z * width + x] = cell.b;
    }
    await this.ensureSource({
      settings: { template: map.id, time: 'clock' },
      source: { map: map.id, matrix: map.cells[0].b.matrix },
      width, height, cells, tiles: {}, buildings: [], doors: [],
    }, this.session, this.live?.info, clockPhase);
  }
  async ensureSource(doc, session = this.session, info = this.live?.info, clockPhase = timeOfDayPhase(doc?.settings?.time || 'day')) {
    if (!session?.stream) { this.streamRom = null; return; }
    const cacheKey = doc ? sourceCacheKey(doc, clockPhase) : null;
    if (doc && session === this.session && this.ensuredSources.get(doc)?.has(cacheKey) && this.sourceChunks.has(doc)) {
      this.sourcePhases.set(doc, clockPhase);
      return;
    }
    const stream = this.shell.getStream?.();
    if (!stream) throw new Error('The map data stream is not available.');
    const ranges = this.sourceRangeIndex ||= rangeIndex(stream.man);
    const chunks = new Set();
    const ensure = (offset, length) => {
      for (const id of chunksForRange(ranges, stream.man.image, offset, length)) {
        chunks.add(stream.man.chunks[id].decodedSha256);
      }
      return stream.ensureRange(offset, length);
    };
    const rom = new RomImage(
      new Uint8Array(session.mem.buffer),
      info.romPtr,
      info.romLen,
      (offset, length) => (offset >= stream.man.image && offset + length <= info.romLen
        ? Promise.resolve()
        : ensure(offset, length)),
    );
    this.streamRom = rom;
    const whole = async (path) => {
      const header = await rom.ensureHeader(path);
      await ensure(header.start, rom.u32(header.start + 8));
    };
    if (this.runtimeCatalogue) {
      await Promise.all([NARC.area, 'a/1/3/9', 'a/1/0/7', 'a/1/0/8'].map(whole));
      await Promise.all([
        NARC.land, NARC.buildModels, NARC.roomModels, NARC.sprites,
        NARC.buildList, NARC.matrix, NARC.mapTex, NARC.buildTex, NARC.events,
        NARC.texAnims, 'a/1/4/0', 'a/1/0/6',
      ].map((path) => rom.ensureHeader(path)));
      const lands = new Set(doc?.cells?.map((cell) => cell?.land).filter(Number.isInteger) || []);
      for (const tile of Object.values(doc?.tiles || {})) if (Number.isInteger(tile?.land)) lands.add(tile.land);
      const areas = new Set(doc?.cells?.map((cell) => cell?.area).filter(Number.isInteger) || []);
      for (const tile of Object.values(doc?.tiles || {})) if (Number.isInteger(tile?.area)) areas.add(tile.area);
      const settings = (value) => {
        if (!value || typeof value !== 'object') return;
        if (Number.isInteger(value.land)) lands.add(value.land);
        if (Number.isInteger(value.area)) areas.add(value.area);
        for (const child of Object.values(value)) if (child && typeof child === 'object') settings(child);
      };
      if (Number.isInteger(doc?.source?.matrix)) await rom.ensureMember(NARC.matrix, doc.source.matrix);
      settings(doc?.settings);
      await Promise.all([...lands].map((land) => rom.ensureMember(NARC.land, land)));
      const docModels = new Set([
        ...(doc?.buildings || []).flatMap((building) => [
          building.model, ...(building.doors || []).map((door) => door.model),
        ]),
        ...(doc?.backgroundDistrict?.buildings || []).map((building) => building.model),
      ].filter(Number.isInteger));
      const template = this.data.maps[doc?.settings?.template] || this.data.maps[60];
      const templateAreaBank = doc?.source?.areaBank ?? template?.areaDataBank;
      const templateArea = Number.isInteger(templateAreaBank) ? parseArea(rom.member(NARC.area, templateAreaBank)) : null;
      if (Number.isInteger(templateAreaBank)) areas.add(templateAreaBank);
      const indoor = templateArea && (templateArea.light & 255) === 0;
      const modernCatalog = !indoor ? (this.runtimeCatalogue.modern || {}) : null;
      // Models already served by data/modern/* do not need DS buildModels or buildTex;
      // their collision footprints come from catalogue.json (cat.canonical).
      const nativeDocModels = new Set([...docModels].filter((model) => !(modernCatalog && modernCatalog[model])));
      // Only base cell blocks' original buildings need their DS BMD so cat.placements(cell)
      // can clear old source footprints; painted tile blocks use precomputed cat.buildingTiles.
      const cellLands = new Set((doc?.cells || []).map((cell) => cell?.land).filter(Number.isInteger));
      const landModels = new Set();
      if (!indoor) {
        for (const land of cellLands) {
          for (const building of parseLand(rom.member(NARC.land, land)).buildings) {
            if (Number.isInteger(building.model)) landModels.add(building.model);
          }
        }
      }
      const modelsToFetch = new Set([...nativeDocModels, ...landModels]);
      await Promise.all([...modelsToFetch].map((model) => rom.ensureMember(indoor ? NARC.roomModels : NARC.buildModels, model)));
      const mapSets = new Set(), buildingSets = new Set(), textureNames = new Set();
      for (const area of areas) {
        const source = parseArea(rom.member(NARC.area, area));
        mapSets.add(source.mapTex);
        if (indoor) buildingSets.add(source.buildSet);
      }
      for (const model of nativeDocModels) {
        const source = parseBmd(rom.member(indoor ? NARC.roomModels : NARC.buildModels, model).slice());
        for (const material of source?.materials || []) if (material.tex) textureNames.add(material.tex);
        const set = this.runtimeCatalogue.setOf[model];
        if (!indoor && set >= 0) buildingSets.add(set);
      }
      const groundSource = new Map(this.runtimeCatalogue.groundTextureSourceIds);
      const buildingSource = new Map(this.runtimeCatalogue.bldTextureSource);
      for (const name of textureNames) {
        if (groundSource.has(name)) mapSets.add(groundSource.get(name));
        if (indoor && buildingSource.has(name)) buildingSets.add(buildingSource.get(name));
      }
      const eventBanks = new Set((doc?.cells || []).filter(Boolean).map((cell) => this.data.maps[cell.map]?.eventsBank).filter(Number.isInteger));
      if (Number.isInteger(doc?.source?.map)) {
        const bank = this.data.maps[doc.source.map]?.eventsBank;
        if (Number.isInteger(bank)) eventBanks.add(bank);
      }
      const motionArchive = indoor ? 'a/1/0/8' : 'a/1/0/7';
      const animationModels = new Set([...nativeDocModels].flatMap((id) => animationModelIds(id, indoor)));
      await Promise.all([
        ...[...mapSets].map((id) => rom.ensureMember(NARC.mapTex, id)),
        ...[...buildingSets].map((id) => rom.ensureMember(NARC.buildTex, id)),
        ...[...eventBanks].map((id) => rom.ensureMember(NARC.events, id)),
        ...[...animationModels].filter((id) => id < rom.count(motionArchive)).map((id) => rom.ensureMember(motionArchive, id)),
        ...(templateArea && templateArea.unk4 !== 65535 ? [rom.ensureMember('a/1/4/0', templateArea.unk4)] : []),
        ...(doc?.settings?.stillTextures ? [rom.ensureMember(NARC.texAnims, 0)] : []),
      ]);
      // Clear any stale null entries cached while a set/model was intentionally skipped for modern-only cities.
      if (this.cat) {
        for (const id of buildingSets) if (this.cat.texSets.get(`bld:${id}`) === null) this.cat.texSets.delete(`bld:${id}`);
        for (const id of mapSets) if (this.cat.texSets.get(`map:${id}`) === null) this.cat.texSets.delete(`map:${id}`);
        for (const id of modelsToFetch) {
          if (this.cat.boxCache?.get(id) === null) this.cat.boxCache.delete(id);
          if (this.cat.gtCache?.get(id)?.size === 0) this.cat.gtCache.delete(id);
        }
      }
      const clips = new Set();
      for (const model of animationModels) {
        if (model >= rom.count(motionArchive)) continue;
        const bytes = rom.member(motionArchive, model);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (bytes[0] && ((bytes[1] & 3) || bytes[2])) {
          for (const at of [8, 12, 16, 20]) {
            const action = view.getInt32(at, true);
            if (action >= 0) clips.add(action);
          }
          continue;
        }
        if (!bytes[0]) continue;
        const ids = [8, 12, 16, 20].map((at) => view.getInt32(at, true)).filter((id) => id >= 0);
        const phase = Number.isInteger(clockPhase) ? clockPhase : timeOfDayPhase(doc?.settings?.time || 'day');
        for (const id of bytes[1] === 8 ? ids.slice(phase, phase + 1) : ids) clips.add(id);
      }
      await Promise.all([...clips].map((id) => rom.ensureMember('a/1/0/6', id)));
    } else {
      await Promise.all([
        NARC.matrix, NARC.land, NARC.buildModels, NARC.buildList,
        NARC.buildTex, NARC.mapTex, NARC.area, NARC.events,
        NARC.roomModels, NARC.texAnims, 'a/1/4/0', 'a/1/0/6', 'a/1/0/7', 'a/1/0/8',
      ].map(whole));
    }
    const lightTemplate = this.data.maps[doc?.settings?.template] || this.data.maps[60];
    const lightArea = parseArea(rom.member(NARC.area, doc?.source?.areaBank ?? lightTemplate.areaDataBank));
    const [lightStart, lightEnd] = rom.range(areaLightFile(lightArea.light));
    await ensure(lightStart, lightEnd - lightStart);
    if (doc) {
      this.sourceChunks.set(doc, [...chunks].sort());
      this.sourcePhases.set(doc, clockPhase);
      if (session === this.session) {
        let keys = this.ensuredSources.get(doc);
        if (!keys) { keys = new Set(); this.ensuredSources.set(doc, keys); }
        keys.add(cacheKey);
      }
    }
    await rom.ensureHeader(NARC.msg);
    await Promise.all(nativeBankIds.filter((id) => id < rom.count(NARC.msg))
      .map((id) => rom.ensureMember(NARC.msg, id)));
  }
  async ensureCompiledWorld(doc, modern, clockPhase) {
    let world = this.patches.get(doc)?.world || this.compiledWorlds.get(doc) || null;
    let cacheHit = !!world, cacheLookupMs = 0, sceneCompileMs = 0, key = null, compiledNew = false;
    const variant = modern ? 'modern' : 'native';
    if (!world && this.session?.stream) {
      const lookup = performance.now();
      try {
        key = await compiledSceneKey(
          doc,
          this.shell.getStream?.()?.man,
          this.data,
          this.sourceChunks.get(doc),
          variant,
          clockPhase,
        );
        world = await readCompiledScene(key, doc, variant);
        cacheHit = !!world;
      } catch { key = null; }
      cacheLookupMs = Math.round(performance.now() - lookup);
    }
    if (!world) {
      const sceneStarted = performance.now();
      world = compileScene(doc, this.cat, { unpacked: modern });
      sceneCompileMs = Math.round(performance.now() - sceneStarted);
      compiledNew = true;
    }
    if (modern) {
      this.compiledWorlds.set(doc, world);
    }
    if (compiledNew && key) void writeCompiledScene(key, world);
    return { world, cacheHit, cacheLookupMs, sceneCompileMs };
  }
  // Sequentially warms the other primary showcase cities one at a time during calm
  // idle windows, pausing immediately if the user travels or opens a modal.
  preloadShowcaseCities() {
    if (this.preloadPromise) return this.preloadPromise;
    if (!this.ready || this.preloadAborted || isSlowConnection()) return Promise.resolve();
    const session = this.session;
    const stillActive = () => !this.preloadAborted && this.ready && this.session === session && this.shell.session === session;
    const isPaused = () => this.applying
      || !!this.shell.isPreloadPaused?.()
      || globalThis.document?.visibilityState === 'hidden';
    const waitQuiet = async () => {
      await waitIdle(1500);
      while (stillActive() && isPaused()) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    };

    const run = async () => {
      const keys = PRIMARY_CITIES.map((city) => city.key);
      for (const key of keys) {
        if (!stillActive()) return;
        if (this.definitions[key]?.editorMap && this.definitions[key].editorMap === this.current?.def?.editorMap) {
          continue;
        }

        try {
          await waitQuiet();
          if (!stillActive()) return;
          const def = await loadSandboxDef(key, this.definitions);
          this.registerSandboxDef(def);
          if (!def?.editorMap || def.editorMap === this.current?.def?.editorMap) continue;

          await waitQuiet();
          if (!stillActive()) return;
          const doc = await this.loadDocument(def.editorMap, { retries: 1 });
          if (!doc || !stillActive()) continue;

          const clockPhase = timeOfDayPhase(doc.settings?.time || 'day');

          await waitQuiet();
          if (!stillActive()) return;
          await this.ensureSource(doc, session, this.live?.info, clockPhase);
          if (!stillActive()) return;

          await waitQuiet();
          if (!stillActive()) return;
          await this.preloadModernFor(doc);
          if (!stillActive()) return;

          // Only warm already-cached compiled scenes asynchronously from IndexedDB;
          // avoid running synchronous compileScene()/exportNativeMap() on the main
          // thread during live gameplay so frame pacing and SFX stay hitch-free.
          if (!this.compiledWorlds.has(doc) && this.session?.stream) {
            await waitQuiet();
            if (!stillActive()) return;
            try {
              const cacheKey = await compiledSceneKey(
                doc,
                this.shell.getStream?.()?.man,
                this.data,
                this.sourceChunks.get(doc),
                'modern',
                clockPhase,
              );
              const cachedWorld = await readCompiledScene(cacheKey, doc, 'modern');
              if (cachedWorld && stillActive()) {
                this.compiledWorlds.set(doc, cachedWorld);
              }
            } catch {
              // Cache miss or unavailable IDB — scene compiles on demand during travel.
            }
          }

          // Leave a brief calm gap before starting the next city.
          if (stillActive()) await new Promise((resolve) => setTimeout(resolve, 400));
        } catch {
          // Silently skip transient background preload errors (never show toasts).
        }
      }
    };

    this.preloadPromise = run().catch(() => {});
    return this.preloadPromise;
  }
  async onBoot(session, info) {
    const replacingSession = !!this.session && this.session !== session;
    if (replacingSession) {
      this.ready = false;
      this.originalSource = null;
      this.originalSourceSession = null;
      this.originalCamera = null;
      this.ensuredSources = new WeakMap();
      this.preloadPromise = null;
    }
    const initialBoot = !this.ready;
    const nativeOriginal = !this.next?.doc && Number.isInteger(this.next?.sandbox?.map) && this.next.sandbox.map !== 538;
    this.bootMapId = nativeOriginal ? this.next.sandbox.map : 538;
    this.bootModern = initialBoot && (!!this.next?.doc || nativeOriginal);
    this.firstPlayable = !this.bootModern;
    if (this.bootModern && globalThis.document?.body && document.body.dataset.entryState !== 'welcome') {
      document.body.dataset.entryState = 'loading';
    }
    if (this.session && this.session !== session) {
      this.worldPresentation?.dispose();
      this.worldPresentation = null;
      this.worldDocument = null;
    }
    this.session = session;
    this.reportProgress('fetch', 50);
    await this.ensureSource(this.next?.doc, session, info, this.next?.clockPhase);
    this.reportProgress('fetch', 56);
    this.live = new EditorLive(session.mem.buffer, session.ctrl, info);
    if (session.stream) {
      const banks = storyNativeBanks(this.live.rom, language());
      if (banks.size) await this.live.setNatives(NARC.msg, banks);
      this.live.mapNames = this.live.rom.member(NARC.msg, 279).slice();
    }
    if (initialBoot) await nextFrameTick();
    this.cat = new Catalog(this.live.rom, this.data, this.runtimeCatalogue);
    this.view = new FieldView(session.mem.buffer, info.camPtr);
    this.maps = this.runtimeCatalogue?.maps || originalMaps(this.cat);
    this.patches.clear();
    this.doc = null;
    this.originalPhase = null;
    this.originalFailedPhase = null;
    await this.applyDestination(this.next, false);
    this.live.hidePlayer(false);
    this.ready = true;
    this.reportProgress('starting', 92);
    if (this.next.def.landmarkCamera) this.setMapView(this.next.def, false);
    this.shell.addGameMaps?.(this.maps);
    this.relanguage();
  }
  farWalkPoint(u, v) {
    if (!this.ready || this.applying || this.session !== this.shell.session || this.mode !== 'play' || !this.doc || this.ui.read()?.mapId !== 538) return null;
    const patch = this.patches.get(this.doc)?.patch, player = this.live.field();
    if (!patch?.grounds || !player) return null;
    const modern = this.worldPresentation?.visible();
    if (!modern) this.view.update(this.shell.view().zoom);
    const view = modern ? this.worldPresentation.world.camera : this.view;
    const p = pickCompiledFloor(view, u, v, patch.grounds, this.doc.width, this.doc.height, this.doc.cells);
    const actorY = this.worldPresentation?.actors.source.actors().find((a) => a.self)?.groundY ?? 0;
    return p && (Math.max(Math.abs(p.x - player.x), Math.abs(p.z - player.z)) > 24 || (modern && Math.abs(p.y - actorY) > 16)) ? p : null;
  }
  async applyDestination(destination, reload, travel = 0) {
    const { doc, sandbox } = destination;
    const doorClosesBefore = this.live?.doorCloses?.();
    const originalTarget = !doc && Number.isInteger(sandbox?.map) && sandbox.map !== 538;
    const modern = !!doc || originalTarget;
    const clockPhase = Number.isInteger(destination.clockPhase)
      ? destination.clockPhase
      : timeOfDayPhase(doc?.settings?.time || (originalTarget ? 'clock' : 'day'));
    const initialBoot = modern && !this.ready && Atomics.load(this.session.ctrl, C.ED_REQ) === 2;
    const started = performance.now();
    let patch = {};
    let cacheHit = false, cacheLookupMs = 0, sceneCompileMs = 0, nativeExportMs = 0;
    if (doc) {
      const lang = language();
      const phaseChanged = this.sourcePhases.get(doc) !== clockPhase;
      const needsCompile = this.patches.get(doc)?.lang !== lang || phaseChanged;
      if (needsCompile) {
        const jobs = [];
        if (this.ready && (this.doc !== doc || phaseChanged)) {
          jobs.push(this.ensureSource(doc, this.session, this.live?.info, clockPhase));
        }
        if (modern) jobs.push(this.preloadModernFor(doc));
        if (jobs.length) await Promise.all(jobs);
        if (reload) this.reportProgress('compiling', 52);
        else if (initialBoot) {
          this.reportProgress('compile', 62);
          await nextFrameTick();
        }
        const compiledWorld = await this.ensureCompiledWorld(doc, modern, clockPhase);
        cacheHit = compiledWorld.cacheHit;
        cacheLookupMs = compiledWorld.cacheLookupMs;
        sceneCompileMs = compiledWorld.sceneCompileMs;
        if (initialBoot) {
          this.reportProgress('compile', 70);
          await nextFrameTick();
        }
        const nativeStarted = performance.now();
        const compiledPatch = exportNativeMap(compiledWorld.world, this.live, this.cat, {
          lang,
          visuals: !modern,
        });
        nativeExportMs = Math.round(performance.now() - nativeStarted);
        this.patches.set(doc, { lang, patch: compiledPatch, world: compiledWorld.world });
      } else {
        cacheHit = true;
        if (modern) await this.preloadModernFor(doc);
        if (reload) this.reportProgress('compiling', 56);
        else if (initialBoot) this.reportProgress('compile', 70);
      }
      if (this.doc !== doc || this.lang !== lang) patch = this.patches.get(doc).patch;
      this.lang = lang;
    }
    if (reload) this.reportProgress('building', 72);
    else if (initialBoot) {
      this.reportProgress('building', 76);
      await nextFrameTick();
    }
    if (modern) this.worldPresentation ||= new WorldPresentation(this);
    const compiled = performance.now();
    const sceneChanged = this.worldDocument !== doc || this.worldPresentation?.world.current?.clockPhase !== clockPhase;
    const preparation = originalTarget
      ? this.loadOriginalSource(sandbox.map, this.originalViewBounds({ x: sandbox.x, z: sandbox.z, target: true }), clockPhase, sandbox)
        .then((source) => (source ? this.worldPresentation.prepare(source) : Promise.reject(new Error(`Original map ${sandbox.map} has no renderable source.`))))
      : modern && sceneChanged
        ? this.worldPresentation.prepare({
          doc,
          scene: this.patches.get(doc).world.render,
          grounds: this.patches.get(doc).world.grounds,
          cat: this.cat,
          clockPhase,
        })
        : null;
    // Run GPU scene preparation in parallel with native live.apply() + reloaded() on both
    // initial boot and city switches so shader/shadow warm overlaps WASM map reload.
    const parallelPrep = !!(preparation && (initialBoot || reload));
    const prepResult = parallelPrep
      ? preparation.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }))
      : null;
    let prepared = parallelPrep ? null : (preparation ? await preparation : null);
    let scenePrepared = parallelPrep ? 0 : performance.now();
    if (reload) this.reportProgress('loading', 88);
    else if (initialBoot) this.reportProgress('starting', 84);
    try {
      this.worldPresentation?.suspend();
      const used = await this.live.apply({
        ...patch,
        sandbox,
        rules: sandbox.rules,
        reload: reload ? { map: sandbox.map, x: sandbox.x, z: sandbox.z, dir: sandbox.dir, travel } : false,
      }, { keepBoot: initialBoot });
      const doorClosesAfter = this.live?.doorCloses?.();
      if (Number.isFinite(doorClosesBefore) && Number.isFinite(doorClosesAfter)
        && doorClosesAfter > doorClosesBefore) {
        this.worldPresentation?.consumeDoorClose(this.ui.read()?.mapId, this.live.field());
      }
      const nativeApplied = performance.now();
      if (initialBoot) {
        this.shell.startInitialBootTurbo?.();
        this.live.releaseBoot();
      }
      this.placed = false;
      if (patch.members) {
        this.patchEnd = used; this.msgLang = this.lang;
        if (this.doc !== doc) this.says.clear();
        else if (this.says.size) await this.applyMessages();
      }
      this.doc = doc;
      this.current = destination;
      if (reload) {
        const useTurbo = !travel && !!this.shell.isTravelOverlayActive?.();
        await this.reloaded(travel ? 180000 : 15000, { turbo: useTurbo });
      }
      const nativeReady = performance.now();
      if (prepResult) {
        const outcome = await prepResult;
        scenePrepared = performance.now();
        if (!outcome.ok) throw outcome.error;
        prepared = outcome.value;
      }
      if (modern) {
        this.worldPresentation.activate(prepared);
        prepared = null;
        if (doc) this.worldDocument = doc;
      } else {
        this.worldPresentation?.suspend();
      }
      if (reload) this.reportProgress('ready', 100);
      else if (initialBoot) this.reportProgress('starting', 90);
      this.loadTiming = {
        doc: doc?.id || null,
        compileMs: Math.round(compiled - started),
        cacheHit,
        cacheLookupMs,
        sceneCompileMs,
        nativeExportMs,
        scenePrepareMs: Math.round(scenePrepared - compiled),
        nativeApplyMs: Math.round(nativeApplied - (parallelPrep ? compiled : scenePrepared)),
        nativeReadyMs: Math.round(nativeReady - nativeApplied),
        totalMs: Math.round(performance.now() - started),
      };
    } finally {
      if (prepared) {
        this.worldPresentation.discard(prepared);
      } else if (prepResult) {
        prepResult.then((outcome) => {
          if (outcome.ok && outcome.value) this.worldPresentation.discard(outcome.value);
        });
      }
    }
  }
  voyageTitle() { return this.voyage || ''; }
  async visit(def, sandbox, { travel = '' } = {}) {
    if (!this.ready) return;
    if (this.applying || this.travel.busy() || !this.live.canTravel()) {
      throw Object.assign(new Error(tr('loading.close_menu_to_travel')), { code: 'MAP_BUSY' });
    }
    if (this.shell.sceneVisible?.() !== false) this.worldPresentation?.holdFrame();
    this.shell.holdMapFrame?.(true);
    this.applying = true;
    this.travel.reset();
    this.shell.blockTravelInput?.(true);
    this.reportProgress('fetching', 8);
    try {
      const sameCity = !!def.city && this.current?.def?.city?.key === def.city.key;
      const from = this.current?.def?.editorMap;
      const wasPreset = !!this.current?.def?.landmarkCamera;
      await this.prepare(def, sandbox);
      this.reportProgress('fetching', 28);
      const code = travelCode(travel, { reduced: !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches });
      if (code) this.voyage = tr('ui.travel_riding', { destination: def.title });
      await this.applyDestination(this.next, true, code);
      if (def.city && def.editorMap !== from) this.banner.show(this.next.doc?.name || def.title);
      this.setMapView(def, !sameCity || wasPreset);
    } finally {
      this.applying = false;
      this.voyage = '';
      this.worldPresentation?.releaseFrame();
      const modern = !!this.doc
        || (!this.doc && (this.worldPresentation?.activeMapId ?? 538) !== 538);
      if (!modern) this.worldPresentation?.suspend();
      this.shell.holdMapFrame?.(false);
      this.shell.blockTravelInput?.(false);
    }
  }
  setMapView(def, reset) {
    if (def.landmarkCamera) {
      const c = def.landmarkCamera, finite = (v, f) => (Number.isFinite(v) ? v : f);
      this.shell.setView?.({
        zoom: Math.max(1, Math.min(8, finite(c.zoom, 2))),
        yaw: Math.round(finite(c.yaw, 0)) & 65535,
        pitch: Math.max(-0x1400, Math.min(0x0800, finite(c.pitch, 0))),
        panX: 0,
        panZ: 0,
      });
    } else if (reset) {
      this.shell.setView?.({ zoom: def.zoom || 2, yaw: 0, pitch: 0, panX: 0, panZ: 0 });
    }
  }
  async applyNow(target) {
    this.applying = true;
    try { await this.live.apply({ reload: target }); await this.reloaded(target.travel ? 180000 : 15000); }
    finally { this.applying = false; }
  }
  async reloaded(timeout = 15000, { turbo = false } = {}) {
    const ctrl = this.live.ctrl;
    const frames = () => Atomics.load(ctrl, C.FRAME);
    const until = frames() + Math.ceil(timeout * 60 / 1000);
    const asked = this.live.reloads().asked;
    const prevTurbo = Atomics.load(ctrl, C.TURBO);
    const prevStepOn = Atomics.load(ctrl, C.STEP_ON);
    const useTurbo = Boolean(turbo && !prevTurbo && !prevStepOn);
    const waitTick = () => (useTurbo ? new Promise((resolve) => setTimeout(resolve, 4)) : nextFrameTick());
    const topUpTurbo = () => {
      if (!useTurbo) return;
      if (Atomics.load(ctrl, C.STEP_BUDGET) < 60) {
        Atomics.store(ctrl, C.STEP_BUDGET, 300);
        Atomics.notify(ctrl, C.STEP_BUDGET);
      }
    };
    if (useTurbo) {
      // core-worker.js runs uncapped per vblank when C.STEP_ON + C.STEP_BUDGET > 0;
      // mirror C.TURBO = 1 as well and wake any pending TARGET wait immediately.
      Atomics.store(ctrl, C.TURBO, 1);
      Atomics.store(ctrl, C.STEP_BUDGET, 600);
      Atomics.store(ctrl, C.STEP_ON, 1);
      Atomics.add(ctrl, C.TARGET, 1);
      Atomics.notify(ctrl, C.TARGET);
      Atomics.notify(ctrl, C.STEP_BUDGET);
    }
    try {
      while (this.live.reloads().done !== asked && frames() < until) {
        topUpTurbo();
        await waitTick();
      }
      if (this.live.reloads().done !== asked) throw new Error(tr('loading.map_not_loaded'));
      const frame = this.view.fieldFrames();
      while (this.view.fieldFrames() - frame < 6 && frames() < until) {
        topUpTurbo();
        await waitTick();
      }
    } finally {
      if (useTurbo) {
        Atomics.store(ctrl, C.STEP_ON, 0);
        Atomics.store(ctrl, C.STEP_BUDGET, 0);
        Atomics.store(ctrl, C.TURBO, 0);
        Atomics.notify(ctrl, C.STEP_BUDGET);
        Atomics.notify(ctrl, C.TARGET);
      }
    }
  }
  requestScene(n) { if (this.ready && this.doc && !this.applying) this.live.requestScene(n); }
  sceneTexts(n, texts) {
    if (!this.ready || this.applying || !this.doc?.scenes?.some((sc) => sc.id === n) || !Array.isArray(texts)) {
      return Promise.resolve(false);
    }
    this.says.set(n, texts.map((t) => (t && typeof t === 'object' ? t : String(t ?? ''))));
    return this.applyMessages();
  }
  applyMessages() {
    if (!Number.isInteger(this.patchEnd)) return Promise.resolve(false);
    const lang = language();
    const doc = withSays(this.doc, this.says);
    const messages = buildScripts(doc, this.cat, lang).messages;
    return Promise.resolve(this.live.apply({
      members: { [NARC.msg]: new Map([[this.live.info.narcs[NARC.msg].first, messages]]) },
      from: this.patchEnd,
    })).then(() => { this.msgLang = lang; return true; }, () => false);
  }
  relanguage() {
    if (!this.ready || this.relanguaging || this.shell.session !== this.session) return;
    if (this.applying) { setTimeout(() => this.relanguage(), 200); return; }
    const lang = language(), natives = languageBanks((id) => this.live.rom.member(NARC.msg, id), lang);
    const texts = !!this.doc && Number.isInteger(this.patchEnd) && this.msgLang !== lang;
    if (!texts && !natives) return;
    this.relanguaging = true;
    Promise.all([
      texts ? this.applyMessages() : true,
      natives ? Promise.resolve(this.live.setNatives(NARC.msg, natives)).then(() => true, () => false) : true,
    ]).then(([a, b]) => {
      this.relanguaging = false;
      if (a && b && language() !== lang) this.relanguage();
    });
  }
  sceneDone() { return this.ready && this.doc && !this.applying ? this.live.sceneDone() : 0; }
  scenePending() { return this.ready && this.doc && !this.applying ? this.live.scenePending() : false; }
  teleport(x, z) { if (this.ready && this.doc && !this.applying) this.live.teleport(x, z); }
  update() {
    this.travel.update();
    this.crossing();
    this.flashQuake();
    this.syncOriginalScene();
    this.worldPresentation?.update();
  }
  originalSceneSource() {
    if (!this.session?.mem || !this.live?.info?.scenePtr) return null;
    if (!this.originalSource || this.originalSourceSession !== this.session) {
      try { this.originalSource = new SceneSource(this.session.mem.buffer, this.live.info.scenePtr); }
      catch { this.originalSource = null; return null; }
      this.originalSourceSession = this.session;
    }
    try { this.originalSource.read(performance.now()); }
    catch { return null; }
    return this.originalSource.snapshot ? this.originalSource : null;
  }
  originalViewBounds(player = this.live.player(), source = null) {
    this.originalCamera ||= new WorldCamera();
    return originalViewBounds(player, source, this.worldPresentation?.world, this.originalCamera);
  }
  syncOriginalScene() {
    const presentation = this.worldPresentation, state = this.ui.read(), mapId = state?.mapId;
    if (!presentation || !this.ready || this.applying || this.session !== this.shell.session || !Number.isInteger(mapId)
      || !(state.flags & UI.FIELD)) return;
    const source = this.originalSceneSource();
    if (source?.snapshot?.map !== mapId) return;
    if (mapId === presentation.activeMapId && presentation.actors?.source.snapshot?.map !== mapId) return;
    const clockPhase = timeOfDayPhase(mapId === 538 ? this.worldDocument?.settings?.time || 'day' : 'clock');
    if (mapId !== this.originalFailedMap || this.originalFailedPhase !== clockPhase) {
      this.originalFailedMap = null;
      this.originalFailedPhase = null;
    }
    const coverage = presentation.coverage, bounds = mapId !== 538
      ? this.originalViewBounds(this.live.field?.() || this.live.player(), source)
      : null;
    if (mapId !== 538 && !bounds) return;
    const covered = mapId !== 538 && (presentation.world.current?.doc?.source?.customGrid
      || (coverage && bounds.x0 >= coverage.x0 && bounds.z0 >= coverage.z0
        && bounds.x1 <= coverage.x1 && bounds.z1 <= coverage.z1));
    const failed = this.originalFailedMap === mapId && this.originalFailedPhase === clockPhase;
    if ((mapId === presentation.activeMapId && (mapId === 538
      ? presentation.world.current?.clockPhase === clockPhase
      : covered && this.originalPhase === clockPhase))
      || this.originalTransition || failed) return;
    if (presentation.loaded) presentation.holdFrame();
    const transition = mapId === 538
      ? this.restoreCityScene()
      : this.prepareOriginalScene(mapId, bounds, clockPhase, this.current?.sandbox);
    const pending = Promise.resolve(transition).catch((error) => {
      this.originalFailedMap = mapId;
      this.originalFailedPhase = clockPhase;
      presentation.releaseFrame();
      console.warn(`Original map ${mapId}:`, error);
      return false;
    });
    this.originalTransition = pending;
    pending.then((result) => {
      if (!result && this.ui.read()?.mapId === mapId) {
        this.originalFailedMap = mapId;
        this.originalFailedPhase = clockPhase;
      }
      if (this.originalTransition === pending) this.originalTransition = null;
    });
  }
  async prepareOriginalScene(mapId, bounds = null, clockPhase = timeOfDayPhase('clock'), sandbox = null) {
    const session = this.session;
    const source = await this.loadOriginalSource(mapId, bounds, clockPhase, sandbox);
    if (!source) { this.worldPresentation?.releaseFrame(); return false; }
    let prepared = await this.worldPresentation.prepare(source);
    try {
      if (this.session !== session || this.ui.read()?.mapId !== mapId) {
        this.worldPresentation.discard(prepared); prepared = null; this.worldPresentation.releaseFrame(); return false;
      }
      this.worldPresentation.activate(prepared);
      prepared = null;
      this.worldPresentation.releaseFrame();
      this.originalPhase = clockPhase;
      this.originalFailedMap = null;
      this.originalFailedPhase = null;
      return true;
    } finally { if (prepared) this.worldPresentation.discard(prepared); }
  }
  async loadOriginalSource(mapId, bounds = null, clockPhase = timeOfDayPhase('clock'), sandbox = null) {
    const header = originalMapHeader(this.cat, mapId);
    if (!header) return null;
    const custom = sandbox?.map === mapId && Number.isInteger(sandbox.gridW) && Number.isInteger(sandbox.gridH)
      && sandbox.gridW > 0 && sandbox.gridH > 0 && Array.isArray(sandbox.grid)
      ? { gridW: sandbox.gridW, gridH: sandbox.gridH, grid: sandbox.grid, areaBank: sandbox.area }
      : null;
    const matrixRequest = {
      settings: { template: mapId, time: 'clock' },
      source: { map: mapId, matrix: header.matrixId },
      width: 0, height: 0, cells: [], tiles: {}, buildings: [], doors: [],
    };
    await this.ensureSource(matrixRequest, this.session, this.live.info, clockPhase);
    const map = originalMapRecord(this.cat, mapId, { bounds, custom });
    if (!map) return null;
    const cells = new Array(map.width * map.height).fill(null);
    for (const cell of map.cells) cells[(cell.z - map.z0) * map.width + cell.x - map.x0] = cell.b;
    const cellRequest = {
      ...matrixRequest,
      width: map.width,
      height: map.height,
      cells,
    };
    await this.ensureSource(cellRequest, this.session, this.live.info, clockPhase);
    const doc = originalDocument(this.cat, mapId, bounds, { custom });
    if (!doc) return null;
    await this.ensureSource(doc, this.session, this.live.info, clockPhase);
    return compileOriginalSource(this.cat, mapId, doc, bounds, { clockPhase });
  }
  async restoreCityScene() {
    const session = this.session;
    const doc = this.worldDocument, world = doc && this.patches.get(doc)?.world;
    if (!doc || !world) { this.worldPresentation?.releaseFrame(); return false; }
    const clockPhase = timeOfDayPhase(doc.settings?.time || 'day');
    if (this.sourcePhases.get(doc) !== clockPhase) {
      await this.ensureSource(doc, this.session, this.live.info, clockPhase);
    }
    let prepared = await this.worldPresentation.prepare({
      doc, scene: world.render, grounds: world.grounds, cat: this.cat, mapId: 538, clockPhase,
    });
    try {
      if (this.session !== session || this.ui.read()?.mapId !== 538) {
        this.worldPresentation.discard(prepared); prepared = null; this.worldPresentation.releaseFrame(); return false;
      }
      this.worldPresentation.activate(prepared);
      prepared = null;
      this.worldPresentation.releaseFrame();
      this.originalPhase = null;
      this.originalFailedMap = null;
      this.originalFailedPhase = null;
      return true;
    } finally { if (prepared) this.worldPresentation.discard(prepared); }
  }
  markPlayable() {
    if (this.firstPlayable || !this.ready) return;
    this.firstPlayable = true;
    if (this.bootModern && globalThis.document?.body && document.body.dataset.entryState === 'loading') {
      document.body.dataset.entryState = 'ready';
    }
    this.shell.onFirstPlayable?.();
  }
  flashQuake() {
    if (!this.doc?.settings?.flashQuake || !this.ready || this.applying || this.shell.session !== this.session) return;
    const white = this.live.field?.()?.script ? this.shell.whiteShare?.(0, 0, 256, 8) ?? 0 : 0;
    if (white < 0.95) { this.flashed = false; return; }
    if (this.flashed) return;
    this.flashed = true;
    const screen = globalThis.document?.getElementById?.('screen');
    if (!screen) return;
    screen.classList.remove('fx-quake');
    void screen.offsetWidth;
    screen.classList.add('fx-quake');
    clearTimeout(this.quakeTimer);
    this.quakeTimer = setTimeout(() => screen.classList.remove('fx-quake'), 900);
  }
  // Multi-zone cities (Asturias) cross seamlessly between walkable passages; all zones are unlocked.
  crossing() {
    const city = this.current?.def?.city;
    if (!city || !this.ready || this.applying || this.crossingNow || this.travel.busy()
      || this.shell.session !== this.session || !this.live.canTravel()) return;
    if (!this.placed) {
      const at = this.live.player(), start = this.current?.sandbox;
      if (!((start && at.x === start.x && at.z === start.z) || this.view.fieldFrames() > 30)) return;
      this.placed = true;
    }
    const p = this.live.player(), gx = city.origin[0] + p.x, gz = city.origin[1] + p.z;
    if (this.entrance(city, p, gx, gz)) return;
    if (city.key === 'valencia-city') return;
    const under = (city.passages || []).find((q) => q.x === gx && q.z === gz && q.dir === p.dir);
    const [tx, tz] = under ? under.to : [gx, gz];
    const inside = ([x0, z0, x1, z1]) => tx >= x0 && tx < x1 && tz >= z0 && tz < z1;
    const plays = (c) => inside(c.owns) && !(c.fill || []).some(inside);
    if (!under && plays(city)) return;
    const owner = Object.entries(this.definitions).find(([, d]) => d?.city?.key === city.key && plays(d.city));
    if (!owner) return;
    const [key, def] = owner;
    if (def.editorMap === this.current.def.editorMap) {
      this.live.teleport(tx - city.origin[0], tz - city.origin[1]);
      return;
    }
    if (!this.shell.crossTo) return;
    this.crossingNow = true;
    Promise.resolve(this.shell.crossTo(key, { x: tx - def.city.origin[0], z: tz - def.city.origin[1], dir: p.dir }))
      .catch(() => {}).finally(() => { this.crossingNow = false; });
  }
  entrance(city, p, gx, gz) {
    const door = (city.entrances || []).find((q) => q.x === gx && q.z === gz && q.dir === p.dir);
    if (!door) { this.doorAsked = null; return false; }
    const at = `${this.current.def.editorMap}|${gx},${gz},${p.dir}`;
    if (this.doorAsked === at) return true;
    this.doorAsked = at;
    const back = Object.entries(this.definitions).find(([, d]) => d?.city && d.editorMap === this.current.def.editorMap)?.[0];
    const [ox, oz] = door.out ? [door.out[0] - city.origin[0], door.out[1] - city.origin[1]] : [p.x, p.z];
    this.shell.enterDoor?.({ ...door, back: back ? { key: back, x: ox, z: oz } : null });
    return true;
  }
  dispose() {
    this.preloadAborted = true;
    clearTimeout(this.quakeTimer);
    this.offLanguage?.();
    this.travel.reset();
    this.viewEl?.querySelector('.game-travel')?.remove();
    this.banner.hide();
    this.banner.el.remove();
    this.worldPresentation?.dispose();
  }
}
