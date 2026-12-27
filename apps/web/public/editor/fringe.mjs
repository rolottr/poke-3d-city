// fringe.mjs - grass fringes: a painted ground tile next to the lawn gets a thin strip of grass
// over its edge, with a dark rim and a soft shadow, so the two grounds do not meet in a straight cut.
//
// The shapes are drawn here (hand-drawn edge profiles, no ROM data). At compile time the grass
// pixels come from the map's own grass texture in the player's ROM: each shape becomes an A5I3
// texture (8 colours, 5-bit alpha per texel) on a quad just above the tile (compile.mjs).

// tile.fringe: which neighbours are grass, one bit each. A corner bit is set only when neither
// of its two sides is grass (the "blob" rule), so 47 shapes cover every case.
const FRINGE_BITS = { N: 1, E: 2, S: 4, W: 8, NE: 16, SE: 32, SW: 64, NW: 128 };
const SIDES = ['N', 'E', 'S', 'W'];

// The grass depth at every tile boundary: all profiles start and end with it, so neighbours meet.
const B = 2;
// Hand-drawn profiles: grass depth along a side, 16 texels; steps of 1 texel, runs of 3 or more.
const PROFILES = [
  [2, 2, 2, 3, 3, 3, 3, 2, 2, 2, 2, 3, 3, 3, 2, 2],
  [2, 2, 3, 3, 3, 2, 2, 2, 2, 2, 3, 3, 3, 3, 2, 2],
  [2, 2, 2, 2, 3, 3, 3, 2, 2, 3, 3, 3, 2, 2, 2, 2],
];
export const FRINGE_VARIANTS = PROFILES.length;
/** The variant of a straight fringe (settings.fringe.straight): every side the same depth B, one clean line. */
export const STRAIGHT = 's';
const FLAT = new Array(16).fill(B);
/**
 * The profile set of tile x,z. A straight edge (one grass side) changes from tile to tile, so it does not repeat;
 * the corner shapes keep set 0, which saves texture memory (each shape and set is a texture of 256 bytes).
 */
export const fringeVariant = (x, z, bits) => ([1, 2, 4, 8].includes(bits) ? (((x * 7 + z * 13) % FRINGE_VARIANTS) + FRINGE_VARIANTS) % FRINGE_VARIANTS : 0);

// texel kinds
export const NONE = 0, GRASS = 1, RIM = 2, SHADOW = 3;

/** The 16 x 16 texel kinds of a fringe shape (row by row, z down). */
export function fringeMask(bits, variant = 0) {
  const m = new Uint8Array(256);
  const g = Object.fromEntries(Object.entries(FRINGE_BITS).map(([k, v]) => [k, (bits & v) !== 0]));
  const grass = (x, z) => { if (x >= 0 && z >= 0 && x < 16 && z < 16) m[z * 16 + x] = GRASS; };
  // t runs along the side, d goes into the tile
  const at = { N: (t, d) => [t, d], S: (t, d) => [15 - t, 15 - d], W: (t, d) => [d, 15 - t], E: (t, d) => [15 - d, t] };
  SIDES.forEach((side, k) => {
    if (!g[side]) return;
    const p = variant === STRAIGHT ? FLAT : PROFILES[(variant + k) % PROFILES.length];
    for (let t = 0; t < 16; t++) for (let d = 0; d < p[t]; d++) grass(...at[side](t, d));
  });
  // two grass sides: the corner between them is filled round
  for (const [a, b, cx, cz] of [['N', 'W', 0, 0], ['N', 'E', 15, 0], ['S', 'E', 15, 15], ['S', 'W', 0, 15]]) {
    if (!g[a] || !g[b]) continue;
    for (let dz = 0; dz < 8; dz++) for (let dx = 0; dx < 8; dx++) if (dx + dz <= B + 2) grass(Math.abs(cx - dx), Math.abs(cz - dz));
  }
  // only the diagonal is grass: a small nub that meets the neighbours' fringes at depth B
  for (const [c, cx, cz] of [['NW', 0, 0], ['NE', 15, 0], ['SE', 15, 15], ['SW', 0, 15]]) {
    if (!g[c]) continue;
    for (let dz = 0; dz <= B; dz++) for (let dx = 0; dx <= B; dx++) {
      if ((dx < B && dz < B && !(dx === B - 1 && dz === B - 1)) || dx + dz <= 1) grass(Math.abs(cx - dx), Math.abs(cz - dz));
    }
  }
  // the last grass texel before the ground is one shade darker
  const kind = (x, z) => (x >= 0 && z >= 0 && x < 16 && z < 16 ? m[z * 16 + x] : GRASS);
  const rim = [];
  for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
    if (m[z * 16 + x] === GRASS && (kind(x + 1, z) === NONE || kind(x, z + 1) === NONE || kind(x - 1, z) === NONE || kind(x, z - 1) === NONE)) rim.push(z * 16 + x);
  }
  for (const i of rim) m[i] = RIM;
  // light from the upper left: the grass casts one texel of shadow to the south and to the east
  const shade = [];
  for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
    if (m[z * 16 + x] !== NONE) continue;
    if ((z > 0 && m[(z - 1) * 16 + x] !== NONE && m[(z - 1) * 16 + x] !== SHADOW) || (x > 0 && m[z * 16 + x - 1] !== NONE && m[z * 16 + x - 1] !== SHADOW)) shade.push(z * 16 + x);
  }
  for (const i of shade) m[i] = SHADOW;
  return m;
}

const rgb555 = (r, g, b) => (r >> 3) | ((g >> 3) << 5) | ((b >> 3) << 10);
const SHADOW_ALPHA = 9; // of 31: about 28 % black

/**
 * The fringe textures and their palette, as buildBtx parts.
 * grass: the 16 x 16 RGBA texels of one lawn tile. shapes: [bits, variant] pairs.
 * Grass texels keep their colour (the 5 most common colours of the tile); the rim is the
 * main colour one shade darker; the shadow is black at SHADOW_ALPHA.
 */
export function fringeTextureParts(grass, shapes, paletteName = 'fringe_pl') {
  const count = new Map();
  for (let i = 0; i < 256; i++) { const c = rgb555(grass[4 * i], grass[4 * i + 1], grass[4 * i + 2]); count.set(c, (count.get(c) || 0) + 1); }
  const colours = [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([c]) => c);
  const split = (c) => [c & 31, (c >> 5) & 31, (c >> 10) & 31];
  const near = (c) => {
    let best = 0, bd = Infinity;
    colours.forEach((q, k) => { const a = split(c), b = split(q), d = (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2; if (d < bd) { bd = d; best = k; } });
    return best;
  };
  const [r0, g0, b0] = split(colours[0]);
  const RIM_I = 5, BLACK_I = 6;
  const pal = new Uint8Array(16);
  const pv = new DataView(pal.buffer);
  colours.forEach((c, k) => pv.setUint16(2 * k, c, true));
  pv.setUint16(2 * RIM_I, Math.round(r0 * 0.86) | (Math.round(g0 * 0.86) << 5) | (Math.round(b0 * 0.86) << 10), true);
  pv.setUint16(2 * BLACK_I, 0, true);
  const index = Array.from({ length: 256 }, (_, i) => near(rgb555(grass[4 * i], grass[4 * i + 1], grass[4 * i + 2])));
  const textures = shapes.map(([bits, variant]) => {
    const m = fringeMask(bits, variant), data = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      data[i] = m[i] === GRASS ? index[i] | (31 << 3) : m[i] === RIM ? RIM_I | (31 << 3) : m[i] === SHADOW ? BLACK_I | (SHADOW_ALPHA << 3) : 0;
    }
    // TEXIMAGE_PARAM: format 6 (A5I3) in bits 26-28, 16 x 16 (size code 1) in bits 20-22 and 23-25
    return { name: fringeTextureName(bits, variant), param: (6 << 26) | (1 << 20) | (1 << 23), extra: 0, fmt: 6, data };
  });
  return { textures, palette: { name: paletteName, four: false, data: pal } };
}

/** The texture (and material) name of a shape: 16 characters at most. */
export const fringeTextureName = (bits, variant) => `fringe_${bits.toString(16).padStart(2, '0')}_${variant}`;

const T = 16, H = 256;
// twice the signed area in x,z
const area = (v) => v.reduce((a, q, i) => { const r = v[(i + 1) % v.length]; return a + q.x * r.z - r.x * q.z; }, 0);
const flat = (p) => p.v.every((q) => Math.abs(q.y - p.v[0].y) < 1e-3);
// the flat polygon on top at model point x,z, with its height and texture coordinates there
function topAt(mesh, x, z) {
  let best = null;
  for (const p of mesh.polys) {
    if (p.card || !flat(p)) continue;
    const v = p.v;
    for (let a = 1; a + 1 < v.length; a++) {
      const A = v[0], Bv = v[a], C = v[a + 1];
      const d = (Bv.z - C.z) * (A.x - C.x) + (C.x - Bv.x) * (A.z - C.z);
      if (Math.abs(d) < 1e-6) continue;
      const l1 = ((Bv.z - C.z) * (x - C.x) + (C.x - Bv.x) * (z - C.z)) / d, l2 = ((C.z - A.z) * (x - C.x) + (A.x - C.x) * (z - C.z)) / d, l3 = 1 - l1 - l2;
      if (l1 < -1e-4 || l2 < -1e-4 || l3 < -1e-4) continue;
      const y = l1 * A.y + l2 * Bv.y + l3 * C.y;
      if (best && best.y >= y) continue;
      best = { y, p, s: l1 * A.s + l2 * Bv.s + l3 * C.s, t: l1 * A.t + l2 * Bv.t + l3 * C.t };
    }
  }
  return best;
}

/**
 * The lawn of a source block: the RGBA texels of tile sx,sz as the game shows them, and the
 * material of its ground. mesh: modelMesh of the land model; set: the area's map texture set.
 */
export function sampleLawn(mesh, set, sx, sz, decodeTexture) {
  const rgba = new Uint8ClampedArray(256 * 4);
  const decoded = new Map();
  let material = null;
  const wrap = (u, n, flip) => { u = Math.floor(u); if (flip) { const m = ((u % (2 * n)) + 2 * n) % (2 * n); return m < n ? m : 2 * n - 1 - m; } return ((u % n) + n) % n; };
  for (let j = 0; j < 16; j++) for (let i = 0; i < 16; i++) {
    const hit = topAt(mesh, -H + T * sx + i + 0.5, -H + T * sz + j + 0.5);
    if (!hit) continue;
    const mat = mesh.materials[hit.p.mat];
    material ||= mat;
    const tex = set.textures.find((t) => t.name === mat.tex);
    if (!tex) continue;
    if (!decoded.has(tex.name)) decoded.set(tex.name, decodeTexture(tex, set, set.palettes.find((p) => p.name === mat.pltt)));
    const px = decoded.get(tex.name);
    const u = wrap(hit.s, tex.w, (tex.param >> 18) & 1), w = wrap(hit.t, tex.h, (tex.param >> 19) & 1);
    const o = (w * tex.w + u) * 4, q = (j * 16 + i) * 4;
    rgba[q] = px[o]; rgba[q + 1] = px[o + 1]; rgba[q + 2] = px[o + 2]; rgba[q + 3] = 255;
  }
  return { rgba, material };
}

/**
 * A fringe material from the lawn's material: the same lighting, a polygon ID of its own (a
 * translucent texel is not drawn over one with the same ID) and a 16 x 16 texture.
 */
export function fringeMaterial(lawnMaterial, name, paletteName = 'fringe_pl') {
  const raw = lawnMaterial.raw.slice();
  const dv = new DataView(raw.buffer);
  const attr = dv.getUint32(12, true);
  dv.setUint32(12, ((attr & ~(0x3F << 24) & ~(31 << 16)) | (0x3E << 24) | (31 << 16)) >>> 0, true);
  dv.setUint16(32, 16, true); dv.setUint16(34, 16, true);
  return { name, raw, tex: name, pltt: paletteName };
}

/**
 * Fringe quads for one block. mesh: modelMesh of the block's finished ground; tiles: [{ tx, tz,
 * bits, variant }]; matOf(bits, variant): the material index. A quad lies just above the tile's
 * top polygon, with its normal (or vertex colour).
 */
export const FRINGE_LIFT = 0.5;
export function fringeQuads(mesh, tiles, matOf) {
  const out = [];
  for (const { tx, tz, bits, variant } of tiles) {
    const hit = topAt(mesh, -H + T * tx + T / 2, -H + T * tz + T / 2);
    if (!hit) continue;
    const x0 = -H + T * tx, z0 = -H + T * tz, y = hit.y + FRINGE_LIFT;
    // the same winding as the ground under it, so the same face shows
    let v = [[0, 0], [0, 16], [16, 16], [16, 0]].map(([s, t]) => ({ x: x0 + s, y, z: z0 + t, s, t, ...(hit.p.n == null && hit.p.c != null ? { c: hit.p.c } : {}) }));
    if (area(v) * area(hit.p.v) < 0) v = v.reverse();
    out.push({ mat: matOf(bits, variant), v, n: hit.p.n, c: hit.p.c });
  }
  return out;
}
