// World-space rectangular floor planes. No native block, tile, fixed-point,
// or layer-count limits are part of the query format.
export class SurfaceMap {
  constructor(surfaces, cellSize = 64) {
    this.surfaces = surfaces;
    this.cellSize = cellSize;
    this.cells = new Map();
    this.min = [Infinity, Infinity, Infinity];
    this.max = [-Infinity, -Infinity, -Infinity];
    for (const surface of surfaces) {
      const {x0, z0, x1, z1} = surface;
      const heights = [this.height(surface,x0,z0), this.height(surface,x1,z0), this.height(surface,x0,z1), this.height(surface,x1,z1)];
      this.min[0] = Math.min(this.min[0], x0); this.max[0] = Math.max(this.max[0], x1);
      this.min[1] = Math.min(this.min[1], ...heights); this.max[1] = Math.max(this.max[1], ...heights);
      this.min[2] = Math.min(this.min[2], z0); this.max[2] = Math.max(this.max[2], z1);
      for (let z = Math.floor(z0/cellSize); z < Math.ceil(z1/cellSize); z++) {
        for (let x = Math.floor(x0/cellSize); x < Math.ceil(x1/cellSize); x++) {
          const key = `${x},${z}`;
          if (!this.cells.has(key)) this.cells.set(key, []);
          this.cells.get(key).push(surface);
        }
      }
    }
  }
  height(surface, x, z) { return surface.h + surface.gx*x + surface.gz*z; }
  at(x, z, referenceY = Infinity) {
    let best = null, distance = Infinity;
    for (const surface of this.cells.get(`${Math.floor(x/this.cellSize)},${Math.floor(z/this.cellSize)}`) || []) {
      if (x < surface.x0 || x >= surface.x1 || z < surface.z0 || z >= surface.z1) continue;
      const y = this.height(surface, x, z), score = referenceY === Infinity ? -y : Math.abs(y-referenceY);
      if (score < distance) { best = {x,y,z,surface}; distance = score; }
    }
    return best;
  }
  raycast(a, b) {
    if (!this.surfaces.length) return null;
    const d = b.map((v,i) => v-a[i]);
    if (!d.every(Number.isFinite) || !a.every(Number.isFinite) || !d.some(v => v !== 0)) return null;
    let lo = 0, hi = Infinity;
    for (let i = 0; i < 3; i++) {
      if (Math.abs(d[i]) < 1e-12) {
        if (a[i] < this.min[i] || a[i] > this.max[i]) return null;
      } else {
        const t0 = (this.min[i]-a[i])/d[i], t1 = (this.max[i]-a[i])/d[i];
        lo = Math.max(lo, Math.min(t0,t1)); hi = Math.min(hi, Math.max(t0,t1));
      }
    }
    if (lo > hi) return null;
    const size = this.cellSize, epsilon = 1e-7/Math.max(...d.map(Math.abs));
    let x = Math.floor((a[0]+d[0]*lo)/size), z = Math.floor((a[2]+d[2]*lo)/size);
    const sx = Math.sign(d[0]), sz = Math.sign(d[2]);
    let nextX = sx ? ((x+(sx>0?1:0))*size-a[0])/d[0] : Infinity;
    let nextZ = sz ? ((z+(sz>0?1:0))*size-a[2])/d[2] : Infinity;
    const stepX = sx ? size/Math.abs(d[0]) : Infinity, stepZ = sz ? size/Math.abs(d[2]) : Infinity;
    let best = null;
    for (let entry = lo; entry <= hi+epsilon;) {
      for (const surface of this.cells.get(`${x},${z}`) || []) {
        const den = d[1]-surface.gx*d[0]-surface.gz*d[2];
        if (Math.abs(den) < 1e-12) continue;
        const t = (this.height(surface,a[0],a[2])-a[1])/den;
        if (t < lo-epsilon || t > hi+epsilon || best && t >= best.t) continue;
        const px = a[0]+d[0]*t, pz = a[2]+d[2]*t;
        if (px < surface.x0 || px >= surface.x1 || pz < surface.z0 || pz >= surface.z1) continue;
        best = {x:px,y:a[1]+d[1]*t,z:pz,t,surface};
      }
      const next = Math.min(nextX,nextZ);
      if (best && best.t <= next+epsilon || next > hi || !Number.isFinite(next)) break;
      if (nextX === next) { x += sx; nextX += stepX; }
      if (nextZ === next) { z += sz; nextZ += stepZ; }
      entry = next;
    }
    return best;
  }
}
