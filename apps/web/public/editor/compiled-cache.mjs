// A bounded cache of derived map geometry. Native state, story data, and saves
// stay with the running game. A changed map, relevant source chunk, catalogue,
// or UI build gets another key, so old geometry cannot replace new assets.
const DB_NAME = 'hg.compiledScenes';
const DB_VERSION = 1;
const MAX_SCENES = 6;
let opening;

function database() {
  if (!globalThis.indexedDB) return Promise.resolve(null);
  return opening ||= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('scenes', {keyPath: 'key'});
      store.createIndex('at', 'at');
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => { request.result.close(); opening = null; };
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
}

const FINGERPRINT_VERSION = 'fp2';
const te = new TextEncoder();

function fnvStr(h, s) {
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h;
}

function fnvNum(h, n) {
  const i = n | 0;
  h ^= i;
  h = Math.imul(h, 0x01000193);
  const f = n - i;
  if (f !== 0) {
    h ^= Math.imul((f * 1e6) | 0, 0x9e3779b1);
    h = Math.imul(h, 0x01000193);
  }
  return h;
}

function fnvVal(h, v, depth = 0) {
  if (v === null || v === undefined) return fnvNum(h, 0x51a7);
  const t = typeof v;
  if (t === 'number') return fnvNum(h, v);
  if (t === 'boolean') return fnvNum(h, v ? 1 : 0);
  if (t === 'string') return fnvStr(h, v);
  if (depth > 4) return h;
  if (Array.isArray(v)) {
    h = fnvNum(h, v.length);
    const step = v.length > 64 ? Math.max(1, (v.length / 64) | 0) : 1;
    for (let i = 0; i < v.length; i += step) h = fnvVal(h, v[i], depth + 1);
    if (step > 1) h = fnvVal(h, v[v.length - 1], depth + 1);
    return h;
  }
  if (t === 'object') {
    const keys = Object.keys(v);
    h = fnvNum(h, keys.length);
    const step = keys.length > 64 ? Math.max(1, (keys.length / 64) | 0) : 1;
    for (let i = 0; i < keys.length; i += step) {
      const k = keys[i];
      h = fnvStr(h, k);
      h = fnvVal(h, v[k], depth + 1);
    }
    return h;
  }
  return h;
}

function hashTile(h1, h2, x, z, t) {
  h1 = fnvNum(h1, (x << 16) ^ z);
  h1 = fnvNum(h1, t.land ?? -1);
  h1 = fnvNum(h1, t.sx ?? -1);
  h1 = fnvNum(h1, t.sz ?? -1);
  h1 = fnvNum(h1, t.area ?? -1);
  h1 = fnvNum(h1, t.height ?? -9999);
  h1 = fnvNum(h1, t.perm ?? -1);
  h2 = fnvNum(h2, t.rampX ?? 0);
  h2 = fnvNum(h2, t.rampZ ?? 0);
  h2 = fnvNum(h2, t.plate ?? 0);
  h2 = fnvNum(h2, (t.void ? 1 : 0) | (t.uv ? 2 : 0) | (t.fringe ? 4 : 0) | (t.wall ? 8 : 0) | (t.coastal ? 16 : 0));
  if (t.a) {
    h2 = fnvNum(h2, t.a[0]);
    h2 = fnvNum(h2, t.a[1]);
    h2 = fnvNum(h2, t.a[2]);
    h2 = fnvNum(h2, t.a[3]);
  }
  return [h1, h2];
}

function fingerprintData(data) {
  if (!data) return '0';
  let h = 0x811c9dc5 | 0;
  h = fnvVal(h, data.version);
  h = fnvVal(h, data.extraBlocks);
  h = fnvVal(h, data.behaviors);
  if (data.charmap) h = fnvNum(h, data.charmap.length);
  if (data.spriteModels) h = fnvNum(h, Object.keys(data.spriteModels).length);
  if (data.maps) {
    if (Array.isArray(data.maps)) {
      h = fnvNum(h, data.maps.length);
      const step = Math.max(1, (data.maps.length / 32) | 0);
      for (let i = 0; i < data.maps.length; i += step) h = fnvVal(h, data.maps[i]);
    } else {
      let count = 0;
      for (const k in data.maps) {
        if ((count++ & 15) === 0) { h = fnvStr(h, k); h = fnvVal(h, data.maps[k]); }
      }
      h = fnvNum(h, count);
    }
  }
  return (h >>> 0).toString(16);
}

function fingerprintDoc(doc) {
  let h1 = 0x811c9dc5 | 0, h2 = 0x9e3779b9 | 0;
  h1 = fnvStr(h1, `${doc.format || ''}|${doc.version || 0}|${doc.id || ''}|${doc.name || ''}|${doc.width}|${doc.height}|${doc.modified ?? ''}|${doc.updatedAt ?? ''}`);
  h1 = fnvVal(h1, doc.cells);
  h1 = fnvVal(h1, doc.settings);
  h1 = fnvVal(h1, doc.source);
  h1 = fnvVal(h1, doc.spawn);
  h1 = fnvVal(h1, doc.doors);
  h1 = fnvVal(h1, doc.coastLayers);
  h1 = fnvVal(h1, doc.districts);
  h1 = fnvVal(h1, doc.backgroundDistrict);
  h2 = fnvNum(h2, doc.people?.length ?? 0);
  h2 = fnvNum(h2, doc.signs?.length ?? 0);
  h2 = fnvNum(h2, doc.triggers?.length ?? 0);
  const blds = doc.buildings;
  if (Array.isArray(blds)) {
    h2 = fnvNum(h2, blds.length);
    for (let i = 0; i < blds.length; i++) {
      const b = blds[i];
      h2 = fnvNum(h2, b.model ?? -1);
      h2 = fnvNum(h2, b.x ?? 0);
      h2 = fnvNum(h2, b.y ?? -9999);
      h2 = fnvNum(h2, b.z ?? 0);
      h2 = fnvNum(h2, b.cell ?? -1);
      if (b.doors?.length) {
        h2 = fnvNum(h2, b.doors.length);
        for (let j = 0; j < b.doors.length; j++) {
          const d = b.doors[j];
          h2 = fnvNum(h2, d.model ?? -1);
          h2 = fnvNum(h2, d.dx ?? 0);
          h2 = fnvNum(h2, d.dy ?? 0);
          h2 = fnvNum(h2, d.dz ?? 0);
        }
      }
      if (b.footprint) h2 = fnvNum(h2, b.footprint.length);
      if (b.footprintOverrides) h2 = fnvVal(h2, b.footprintOverrides);
    }
  }
  const tiles = doc.tiles;
  if (tiles) {
    const W = (doc.width || 1) * 32, H = (doc.height || 1) * 32;
    const stepX = Math.max(1, Math.floor(W / 16)), stepZ = Math.max(1, Math.floor(H / 16));
    let hits = 0;
    for (let z = 0; z < H; z += stepZ) {
      for (let x = 0; x < W; x += stepX) {
        const t = tiles[`${x},${z}`];
        if (t) { hits++; [h1, h2] = hashTile(h1, h2, x, z, t); }
      }
    }
    // Also probe cell centers, map far corner, and spawn tile
    const cells = doc.cells || [];
    for (let i = 0; i < cells.length; i++) {
      if (!cells[i]) continue;
      const cx = (i % (doc.width || 1)) * 32 + 16, cz = Math.floor(i / (doc.width || 1)) * 32 + 16;
      const t = tiles[`${cx},${cz}`];
      if (t) { hits++; [h1, h2] = hashTile(h1, h2, cx, cz, t); }
    }
    const corner = tiles[`${W - 1},${H - 1}`];
    if (corner) { hits++; [h1, h2] = hashTile(h1, h2, W - 1, H - 1, corner); }
    if (doc.spawn) {
      const sx = Math.floor(doc.spawn.x), sz = Math.floor(doc.spawn.z);
      const t = tiles[`${sx},${sz}`];
      if (t) { hits++; [h1, h2] = hashTile(h1, h2, sx, sz, t); }
    }
    h1 = fnvNum(h1, hits);
  }
  return `${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}`;
}

export async function compiledSceneKey(doc, man, data, sourceChunks, variant = 'modern', clockPhase = null) {
  const code = globalThis.hgAssets?.ui?.['app.js'];
  if (!man?.chunks || !Array.isArray(sourceChunks) || !sourceChunks.length
    || !sourceChunks.every(hash => typeof hash === 'string')
    || !code || !globalThis.crypto?.subtle || !globalThis.indexedDB) return null;
  const source = JSON.stringify([FINGERPRINT_VERSION, DB_VERSION, variant, clockPhase, code, man.version, man.gameCode,
    man.runtimeCatalogue?.url, man.catalogueVersion, man.assetVersion, sourceChunks, fingerprintData(data), fingerprintDoc(doc)]);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(source)));
  return `${doc.id}:${[...hash].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

export async function readCompiledScene(key, doc, variant = 'modern') {
  if (!key) return null;
  try {
    const db = await database();
    if (!db) return null;
    const request = db.transaction('scenes').objectStore('scenes').get(key);
    const entry = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const world = entry?.world;
    if (world?.grounds?.length !== doc.cells.length
      || (variant === 'modern' && !world.render?.grounds)
      || (variant === 'native' && world.render !== null)) return null;
    return {...world, doc};
  } catch { return null; }
}

export async function writeCompiledScene(key, world) {
  if (!key) return;
  try {
    const db = await database();
    if (!db) return;
    const {doc, ...geometry} = world;
    const transaction = db.transaction('scenes', 'readwrite');
    const store = transaction.objectStore('scenes');
    store.put({key, at: Date.now(), world: geometry});
    let count = 0;
    store.index('at').openKeyCursor(null, 'prev').onsuccess = event => {
      const cursor = event.target.result;
      if (!cursor) return;
      if (++count > MAX_SCENES) store.delete(cursor.primaryKey);
      cursor.continue();
    };
    await new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch { /* Storage can be blocked or full. The source compiler still works. */ }
}
