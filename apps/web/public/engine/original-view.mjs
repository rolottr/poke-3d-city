import {Vector3} from 'three/webgpu';
import {WorldCamera} from './world-camera.mjs';

// Use the complete native camera snapshot for game and editor Play coverage.
export function originalViewBounds(player, source, world, camera = new WorldCamera()) {
  const margin = 8, points = [];
  if (player?.target) {
    return {x0: Math.floor(player.x) - 32, z0: Math.floor(player.z) - 32,
      x1: Math.ceil(player.x) + 32, z1: Math.ceil(player.z) + 32};
  }
  if (source) {
    const snapshot = source.snapshot;
    const origin = source.origin || [0, 0], self = source.actors().find(actor => actor.self);
    const values = [...(snapshot?.camera?.projection || []), ...(snapshot?.camera?.cameraMatrix || [])];
    if (!snapshot || !world?.renderer || !self || values.length !== 32
      || values.some(value => !Number.isFinite(value)) || !values.some(value => Math.abs(value) > 1e-6)) return null;
    const selfX = self.position[0] / 16 + origin[0], selfZ = self.position[2] / 16 + origin[1];
    if (!Number.isFinite(selfX) || !Number.isFinite(selfZ)
      || !Number.isFinite(player?.x) || !Number.isFinite(player?.z)
      || Math.max(Math.abs(selfX - player.x), Math.abs(selfZ - player.z)) > 4) return null;
    try {
      camera.widen = world.camera?.widen || 1;
      camera.setSnapshot(snapshot.camera, world.renderer.coordinateSystem, 1);
      const projected = new Vector3(self.position[0], self.position[1], self.position[2]).project(camera);
      if (![projected.x, projected.y, projected.z].every(Number.isFinite)
        || Math.abs(projected.x) > 1.5 || Math.abs(projected.y) > 1.5) return null;
      const left = (1 - camera.widen) / 2, right = (1 + camera.widen) / 2;
      for (const [u, v] of [[left, 0], [right, 0], [left, 1], [right, 1]]) {
        const ray = camera.ray(u, v), dy = ray && ray[1][1] - ray[0][1];
        if (!ray || Math.abs(dy) < 1e-6 || !ray.flat().every(Number.isFinite)) continue;
        const t = -ray[0][1] / dy;
        if (!Number.isFinite(t)) continue;
        points.push([(ray[0][0] + (ray[1][0] - ray[0][0]) * t) / 16 + origin[0],
          (ray[0][2] + (ray[1][2] - ray[0][2]) * t) / 16 + origin[1]]);
      }
    } catch { return null; }
    if (!points.length) return null;
    const xs = points.map(point => point[0]).concat(player.x), zs = points.map(point => point[1]).concat(player.z);
    return {x0: Math.floor(Math.min(...xs)) - margin, z0: Math.floor(Math.min(...zs)) - margin,
      x1: Math.ceil(Math.max(...xs)) + margin, z1: Math.ceil(Math.max(...zs)) + margin};
  }
  return null;
}
