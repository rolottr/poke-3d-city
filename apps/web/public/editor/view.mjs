// view.mjs - the live field view of the editor: where a map tile is on the top
// screen, and which tile is under the mouse.
//
// The game stores the drawn camera of every field frame (runtime/gpu_bridge.c
// g_webport_cam: projection and camera matrices, fx32). World units: 16 = one
// tile, tile t spans t*16 .. t*16+16. The wide view scales the clip x and y by
// 1/zoom (third_party/melonDS GPU3D).

export class FieldView {
  constructor(mem, camPtr) {
    this.dv = new DataView(mem);
    this.camPtr = camPtr;
    this.m = null;
    this.inv = null;
    this.frame = -1;
  }

  // refresh the matrix (once per drawn field frame); zoom = the wide view factor
  update(zoom) {
    const c = this.camPtr, dv = this.dv;
    const f = (i) => dv.getInt32(c + 4 * i, true) / 4096;
    const frame = dv.getInt32(c + 4 * 28, true);
    if (frame === this.frame && this.zoom === zoom && this.m) return false;
    this.frame = frame;
    this.zoom = zoom;
    const P = Array.from({ length: 16 }, (_, i) => f(i));            // row-major 4x4, row vectors
    const Cm = Array.from({ length: 12 }, (_, i) => f(16 + i));      // 4 rows x 3
    const C4 = [Cm[0], Cm[1], Cm[2], 0, Cm[3], Cm[4], Cm[5], 0, Cm[6], Cm[7], Cm[8], 0, Cm[9], Cm[10], Cm[11], 1];
    const M = mul(C4, P);
    const s = 1 / (zoom || 1);
    for (let r = 0; r < 4; r++) { M[4 * r] *= s; M[4 * r + 1] *= s; }
    this.cameraMatrix = C4;
    this.projection = P.slice();
    for (let r = 0; r < 4; r++) { this.projection[4 * r] *= s; this.projection[4 * r + 1] *= s; }
    this.m = M;
    this.inv = invert(M);
    return true;
  }

  fieldFrames() { return this.dv.getInt32(this.camPtr + 4 * 28, true); }

  get ready() { return !!(this.m && this.inv && this.m.some((v) => v !== 0)); }

  // world point -> top screen fraction (0..1, 0..1) and depth; null behind the camera
  project(x, y, z) {
    const m = this.m;
    if (!m) return null;
    const cx = x * m[0] + y * m[4] + z * m[8] + m[12];
    const cy = x * m[1] + y * m[5] + z * m[9] + m[13];
    const cw = x * m[3] + y * m[7] + z * m[11] + m[15];
    if (cw <= 0.01) return null;
    return { u: (cx / cw + 1) / 2, v: (1 - cy / cw) / 2, w: cw };
  }

  // top screen fraction -> ray (two world points)
  ray(u, v) {
    const inv = this.inv;
    if (!inv) return null;
    const nx = 2 * u - 1, ny = 1 - 2 * v;
    const at = (nz) => {
      const x = nx * inv[0] + ny * inv[4] + nz * inv[8] + inv[12];
      const y = nx * inv[1] + ny * inv[5] + nz * inv[9] + inv[13];
      const z = nx * inv[2] + ny * inv[6] + nz * inv[10] + inv[14];
      const w = nx * inv[3] + ny * inv[7] + nz * inv[11] + inv[15];
      return [x / w, y / w, z / w];
    };
    return [at(-1), at(1)];
  }

  // the tile under a screen fraction: walk along the ray until it meets the ground
  // (heightAt(tileX, tileZ) -> world y, or null outside the map)
  pick(u, v, heightAt, fallbackY = 0) {
    const r = this.ray(u, v);
    if (!r) return null;
    const [a, b] = r;
    const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    // first the plane at fallbackY, then refine with the ground heights around it
    const tPlane = Math.abs(d[1]) > 1e-6 ? (fallbackY - a[1]) / d[1] : 0;
    let t = tPlane;
    for (let k = 0; k < 6; k++) {
      const x = a[0] + d[0] * t, z = a[2] + d[2] * t;
      const h = heightAt(Math.floor(x / 16), Math.floor(z / 16));
      if (h === null || h === undefined || Math.abs(d[1]) < 1e-6) break;
      t = (h - a[1]) / d[1];
    }
    const x = a[0] + d[0] * t, z = a[2] + d[2] * t;
    return { x: x / 16, z: z / 16 };
  }
}

function mul(A, B) {
  const o = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) for (let k = 0; k < 4; k++) o[4 * r + c] += A[4 * r + k] * B[4 * k + c];
  return o;
}

function invert(m) {
  const inv = new Array(16);
  inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
  inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
  inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
  inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
  inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
  inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
  inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
  inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
  inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
  inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
  inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
  inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
  inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
  inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
  inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
  inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
  let det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
  if (Math.abs(det) < 1e-12) return null;
  det = 1 / det;
  return inv.map((v) => v * det);
}
