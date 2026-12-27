// Original map geometry stays in the private ROM. Documents contain references only.
import { NARC, parseMatrix, parseLand } from './rom.mjs';
import { pretty } from './catalog.mjs';
import { newDoc, MAX_BLOCKS, BLOCK } from './doc.mjs';
import { importBlock } from './ops.mjs';

export function originalMaps(cat) {
  const list = [];
  for (const m of Object.values(cat.data.maps)) {
    if (!m.id || m.id === 538 || m.mapType === 0) continue;
    const mx = parseMatrix(cat.rom.member(NARC.matrix, m.matrixId));
    const cells = [];
    for (let z = 0; z < mx.height; z++) for (let x = 0; x < mx.width; x++) {
      const i = z * mx.width + x, land = mx.models[i];
      if (land === 0xffff || (mx.headers && mx.headers[i] !== m.id)) continue;
      cells.push({ x, z, b: { land, area: m.areaDataBank, map: m.id, matrix: m.matrixId, mx: x, mz: z, alt: mx.altitudes[i] || 0 } });
    }
    if (!cells.length) continue;
    const x0 = Math.min(...cells.map(c => c.x)), z0 = Math.min(...cells.map(c => c.z));
    const width = Math.max(...cells.map(c => c.x)) - x0 + 1, height = Math.max(...cells.map(c => c.z)) - z0 + 1;
    list.push({ id: m.id, name: pretty(m.name, 'MAP_'), group: m.mapType === 4 ? 'Interiors' : m.mapType === 3 ? 'Caves' : m.regionNo ? 'Kanto' : 'Johto', cells, x0, z0, width, height });
  }
  return list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export function documentFromMap(m, cat, name, {rendererOnly = false} = {}) {
  if (!m) throw new Error('Select an original map.');
  if (!rendererOnly && (m.width > MAX_BLOCKS || m.height > MAX_BLOCKS)) throw new Error(`${m.name} exceeds the ${MAX_BLOCKS} × ${MAX_BLOCKS} block limit. No blocks were removed.`);
  const doc = newDoc(m.width, m.height, name || m.name);
  for (const c of m.cells) importBlock(doc, (c.z - m.z0) * m.width + c.x - m.x0, c.b, cat);
  const hdr = cat.data.maps[m.id];
  Object.assign(doc.settings, { template: m.id, music: hdr.dayMusicId, musicNight: hdr.nightMusicId, weather: hdr.weather, wild: hdr.wildEncounterBank, battleBg: hdr.battleBg, mapsec: hdr.mapsec, bike: !!hdr.bikeAllowed });
  doc.source = { map: m.id, name: m.name };
  // Preserve unassociated stairs and exits, too. Story scripts are deliberately not copied.
  for (const w of cat.events(m.id).warps) {
    const x = w.x - m.x0 * BLOCK, z = w.z - m.z0 * BLOCK;
    if (x < 0 || z < 0 || x >= doc.width * BLOCK || z >= doc.height * BLOCK) continue;
    if (!doc.doors.some(d => Math.floor(d.x) === x && Math.floor(d.z) === z)) doc.doors.push({ id: `exit-${m.id}-${x}-${z}`, x: x + .5, z: z + .5, map: w.map, anchor: w.anchor });
  }
  const candidates = doc.doors.map(d => ({ x: Math.floor(d.x), z: Math.floor(d.z) + 1 }));
  for (let z = 0; z < doc.height * BLOCK; z++) for (let x = 0; x < doc.width * BLOCK; x++) candidates.push({ x, z });
  const lands = new Map();
  const sp = candidates.find(({ x, z }) => {
    if (x < 0 || z < 0 || x >= doc.width * BLOCK || z >= doc.height * BLOCK) return false;
    const c = doc.cells[Math.floor(z / BLOCK) * doc.width + Math.floor(x / BLOCK)];
    if (!c) return false;
    if (!lands.has(c.land)) lands.set(c.land, parseLand(cat.rom.member(NARC.land, c.land)));
    const perm = lands.get(c.land).perm[(z % BLOCK) * BLOCK + x % BLOCK];
    const behavior = cat.data.behaviors[perm & 255] || '';
    return !(perm & 0x8000) && !/WATER|SEA|POND|WARP|HOLE|LADDER/.test(behavior);
  });
  const fallback = m.cells[0];
  doc.spawn = { ...(sp || { x: (fallback.x - m.x0) * BLOCK + 16, z: (fallback.z - m.z0) * BLOCK + 16 }), dir: 'down' };
  if (!sp) doc.playWarning = 'This map has no clear start tile. Add ground and set a start point before Play.';
  return doc;
}

// A native visit uses world coordinates and the original map's collision data.
export function nativeMapStart(map, cat) {
  if (!map) throw new Error('Select a game map.');
  const cells = new Map(map.cells.map(cell => [`${cell.x},${cell.z}`, cell.b]));
  const lands = new Map();
  const clear = (x, z) => {
    const cell = cells.get(`${Math.floor(x / BLOCK)},${Math.floor(z / BLOCK)}`);
    if (!cell) return false;
    if (!lands.has(cell.land)) lands.set(cell.land, parseLand(cat.rom.member(NARC.land, cell.land)));
    const perm = lands.get(cell.land).perm[(z % BLOCK) * BLOCK + x % BLOCK];
    return !(perm & 0x8000) && !/WATER|SEA|POND|WARP|HOLE|LADDER/.test(cat.data.behaviors[perm & 255] || '');
  };
  const candidates = cat.events(map.id).warps.flatMap(w => [[w.x,w.z+1],[w.x,w.z-1],[w.x+1,w.z],[w.x-1,w.z]]);
  for (const {x,z} of map.cells) for (let dz = 0; dz < BLOCK; dz++) for (let dx = 0; dx < BLOCK; dx++) candidates.push([x*BLOCK+dx,z*BLOCK+dz]);
  const point = candidates.find(([x,z]) => clear(x,z) && [[0,1],[0,-1],[1,0],[-1,0]].some(([dx,dz]) => clear(x+dx,z+dz)));
  if (!point) throw new Error('This map has no clear arrival point. Select another map.');
  return { map: map.id, x: point[0], z: point[1], dir: 1 };
}
