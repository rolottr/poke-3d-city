import {compiledSurfaces} from './compiled-surfaces.mjs';

// Query the actual planes, including partial tiles and stacked floors. The
// nearest ray hit wins; blocked ground must not expose a floor behind it.
export function pickCompiledFloor(view,u,v,grounds,width,height,cells) {
  const ray = view.ray(u,v);
  if (!ray) return null;
  // A level ray (no vertical part) picks nothing, as before the exact surfaces.
  if (Math.abs(ray[1][1] - ray[0][1]) < 1e-6) return null;
  const hit = compiledSurfaces(grounds,width,height,cells).raycast(...ray);
  if (!hit) return null;
  const x = Math.floor(hit.x/16), z = Math.floor(hit.z/16);
  if (x < 0 || z < 0 || x >= width*32 || z >= height*32) return null;
  const land = grounds[Math.floor(z/32)*width+Math.floor(x/32)];
  if (!land || (hit.surface.permission??land.perm[z%32*32+x%32])&0x8000) return null;
  // Native walking still takes tile targets. Preserve the selected layer and
  // evaluate that same plane at the target point, without sampling other floors.
  const p = hit.surface;
  return {x,z,y:p.h+p.gx*(x*16+8)+p.gz*(z*16+8)};
}
