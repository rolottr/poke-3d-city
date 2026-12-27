// ops.mjs - import a game block into a map document (doc.mjs).
import { BLOCK, newId } from './doc.mjs';

// put a game block into cell i: its ground, and its buildings and doors as objects
export function importBlock(doc, i, blk, cat, withObjects = true) {
  const bx = (i % doc.width) * BLOCK, bz = Math.floor(i / doc.width) * BLOCK;
  const inCell = (o) => o.x >= bx && o.x < bx + BLOCK && o.z >= bz && o.z < bz + BLOCK;
  doc.cells[i] = { land: blk.land, area: blk.area, alt: blk.alt || 0, map: blk.map, mx: blk.mx, mz: blk.mz };
  const removed = new Set(doc.buildings.filter(o => o.cell === i || (o.cell === undefined && inCell(o))).map(o => o.id));
  doc.buildings = doc.buildings.filter(o => !removed.has(o.id));
  doc.doors = doc.doors.filter(o => !inCell(o) && !removed.has(o.building));
  // painted tiles of the cell go: the block brings its own ground
  for (const k of Object.keys(doc.tiles || {})) {
    const [x, z] = k.split(',').map(Number);
    if (x >= bx && x < bx + BLOCK && z >= bz && z < bz + BLOCK) delete doc.tiles[k];
  }
  if (!withObjects) return;
  for (const p of cat.placements(blk)) {
    const b = { id: newId(), cell: i, model: p.model, x: bx + p.x, z: bz + p.z, y: p.y, doors: p.doors.map((d) => ({ ...d })) };
    doc.buildings.push(b);
    for (const w of p.warps) doc.doors.push({ id: newId(), x: bx + p.x + w.dx, z: bz + p.z + w.dz, map: w.map, anchor: w.anchor, building: b.id });
  }
}
