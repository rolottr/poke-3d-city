// Build a modern scene source for one original native map or bounded sandbox
// grid. The native core keeps its real map id and coordinates; this document is
// a local visual copy of the selected cells, land, props, and warps.
import {NARC, parseMatrix} from '../editor/rom.mjs';
import {pretty} from '../editor/catalog.mjs';
import {documentFromMap} from '../editor/map-library.mjs';
import {compileScene} from '../editor/compile.mjs';

const documents = new WeakMap();
const MAX_DOCUMENTS = 6;

export function originalMapHeader(cat, id) {
  const header = cat.data.maps[id];
  if (!header || id === 538 || header.mapType === 0) return null;
  return {id, header, matrixId: header.matrixId, name: pretty(header.name, 'MAP_')};
}

function customGridRecord(cat, meta, {bounds = null, gridW, gridH, grid, areaBank} = {}) {
  if (!Number.isInteger(gridW) || !Number.isInteger(gridH) || gridW < 1 || gridH < 1
    || gridW * gridH > 64 || !grid || grid.length < gridW * gridH) return null;
  const matrix = parseMatrix(cat.rom.member(NARC.matrix, meta.matrixId));
  const area = Number.isInteger(areaBank) && areaBank >= 0 ? areaBank : meta.header.areaDataBank;
  const cells = [];
  for (let z = 0; z < gridH; z++) for (let x = 0; x < gridW; x++) {
    const packed = Number(grid[z * gridW + x]) >>> 0;
    if (packed === 0xffff) continue;
    let land, mx = 0, mz = 0, alt = 0;
    if (packed & 0x8000) {
      land = packed & 0x7fff;
    } else {
      mx = packed & 0xff; mz = (packed >>> 8) & 0xff;
      if (mx >= matrix.width || mz >= matrix.height) continue;
      const at = mz * matrix.width + mx;
      land = matrix.models[at]; alt = matrix.altitudes[at] || 0;
    }
    if (land === 0xffff) continue;
    cells.push({x, z, b: {land, area, map: meta.id, matrix: meta.matrixId, mx, mz, alt}});
  }
  if (!cells.length) return null;
  const requested = bounds && {
    x0: Math.floor(bounds.x0 / 32) * 32, z0: Math.floor(bounds.z0 / 32) * 32,
    x1: Math.ceil(bounds.x1 / 32) * 32, z1: Math.ceil(bounds.z1 / 32) * 32,
  };
  const maxX = gridW - 1, maxZ = gridH - 1;
  return {id: meta.id, name: meta.name, matrixId: meta.matrixId, cells, x0: 0, z0: 0,
    width: gridW, height: gridH,
    selection: cells.map(cell => `${cell.x},${cell.z},${cell.b.map},${cell.b.land},${cell.b.area}`).join(';'),
    customGrid: true, areaBank: area,
    gridKey: `${gridW}x${gridH}:${grid.map(value => Number(value) >>> 0).join(',')}:a${area}`,
    coverage: requested && requested.x1 > requested.x0 && requested.z1 > requested.z0
      ? requested : {x0: 0, z0: 0, x1: (maxX + 1) * 32, z1: (maxZ + 1) * 32}};
}

export function originalMapRecord(cat, id, {bounds = null, custom = null} = {}) {
  const meta = originalMapHeader(cat, id);
  if (!meta) return null;
  const customMap = customGridRecord(cat, meta, {bounds, ...(custom || {})});
  if (customMap) return customMap;
  const {header, matrixId} = meta;
  const matrix = parseMatrix(cat.rom.member(NARC.matrix, matrixId));
  // Coverage follows complete matrix cells. Keep the requested region outside
  // the matrix too: those cells are fulfilled as empty terrain, and a camera
  // at the edge must not rebuild the same scene on every frame.
  const requested = bounds && {
    x0: Math.floor(bounds.x0 / 32) * 32, z0: Math.floor(bounds.z0 / 32) * 32,
    x1: Math.ceil(bounds.x1 / 32) * 32, z1: Math.ceil(bounds.z1 / 32) * 32,
  };
  const cells = [];
  for (let z = 0; z < matrix.height; z++) for (let x = 0; x < matrix.width; x++) {
    const i = z * matrix.width + x, land = matrix.models[i];
    const mapId = matrix.headers?.[i] ?? id;
    if (land === 0xffff || !bounds && mapId !== id
      || bounds && !((x + 1) * 32 > bounds.x0 && x * 32 < bounds.x1 && (z + 1) * 32 > bounds.z0 && z * 32 < bounds.z1)) continue;
    const cellHeader = cat.data.maps[mapId] || header;
    cells.push({x, z, b: {land, area: cellHeader.areaDataBank, map: mapId, matrix: matrixId,
      mx: x, mz: z, alt: matrix.altitudes[i] || 0}});
  }
  if (!cells.length) return null;
  const x0 = Math.min(...cells.map(cell => cell.x)), z0 = Math.min(...cells.map(cell => cell.z));
  const maxX = Math.max(...cells.map(cell => cell.x)), maxZ = Math.max(...cells.map(cell => cell.z));
  return {id, name: meta.name, matrixId, cells, x0, z0,
    width: maxX - x0 + 1, height: maxZ - z0 + 1,
    selection: cells.map(cell => `${cell.x},${cell.z},${cell.b.map}`).join(';'),
    coverage: requested && requested.x1 > requested.x0 && requested.z1 > requested.z0
      ? requested : {x0: x0 * 32, z0: z0 * 32, x1: (maxX + 1) * 32, z1: (maxZ + 1) * 32}};
}

export function originalDocument(cat, mapId, bounds = null, {custom = null} = {}) {
  let byMap = documents.get(cat);
  if (!byMap) { byMap = new Map(); documents.set(cat, byMap); }
  const map = originalMapRecord(cat, mapId, {bounds, custom});
  if (!map) return null;
  const key = `${mapId}:${map.gridKey || ''}:${map.selection}:${map.coverage.x0},${map.coverage.z0},${map.coverage.x1},${map.coverage.z1}`;
  if (byMap.has(key)) {
    return byMap.get(key);
  }
  const doc = documentFromMap(map, cat, map.name, {rendererOnly: true});
  doc.id = `original-map-${mapId}${map.gridKey ? `-${map.gridKey}` : ''}`;
  doc.source = {map: mapId, name: map.name, matrix: map.matrixId,
    origin: [map.x0 * 32, map.z0 * 32], coverage: map.coverage,
    ...(map.customGrid ? {customGrid: true, areaBank: map.areaBank, gridKey: map.gridKey} : {})};
  byMap.set(key, doc);
  while (byMap.size > MAX_DOCUMENTS) byMap.delete(byMap.keys().next().value);
  return doc;
}

export function compileOriginalSource(cat, mapId, doc = originalDocument(cat, mapId), bounds = null, {clockPhase = null} = {}) {
  if (!doc) return null;
  const world = compileScene(doc, cat, {unpacked: true});
  return {doc, scene: world.render, grounds: world.grounds, cat, mapId,
    origin: doc.source?.origin || [0, 0], coverage: doc.source?.coverage || bounds, clockPhase};
}
