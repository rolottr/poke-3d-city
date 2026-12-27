import {landPlanes} from './terrain.mjs';
import {SurfaceMap} from '../engine/surface-map.mjs';

const cache = new WeakMap();
// This importer owns the legacy block coordinates. The query engine receives
// only ordinary world planes, including every floor above or below another.
export function compiledSurfaces(grounds, width, height, cells) {
  const entry = cache.get(grounds);
  if (entry?.width === width && entry.height === height && entry.cells === cells) return entry.map;
  const surfaces = [];
  grounds.forEach((land, i) => {
    if (!land || i >= width*height) return;
    const ox = i%width*512+256, oz = Math.floor(i/width)*512+256, oy = (cells?.[i]?.alt || 0)*8;
    for (const p of landPlanes(land)) {
      if (Math.abs(p.n[1]) < 1e-6) continue;
      const x0 = Math.max(-256,p.x0)+ox, z0 = Math.max(-256,p.z0)+oz;
      const x1 = Math.min(256,p.x1)+ox, z1 = Math.min(256,p.z1)+oz;
      if (x0 >= x1 || z0 >= z1) continue;
      const gx = -p.n[0]/p.n[1], gz = -p.n[2]/p.n[1];
      surfaces.push({x0,z0,x1,z1,gx,gz,permission:p.permission,h:oy-p.d/p.n[1]-gx*ox-gz*oz});
    }
  });
  const map = new SurfaceMap(surfaces);
  cache.set(grounds, {width,height,cells,map});
  return map;
}
