// terrain.mjs - painted tiles: cut tiles out of a land block and put tiles of
// other blocks in their place, as a new land model (NSBMD), height mesh (BDHC)
// and collision grid.
//
// A painted tile copies one tile of a game block: its polygons clipped to the
// tile square, its height plates clipped the same way, and its collision value.
// Polygons that touch no painted tile stay as they are. Block coordinates: model
// units, -256..256 (16 = one tile), tile t spans -256 + 16t .. -256 + 16t + 16.
// The model layout follows webport/mods/nitro.py (the Serrano Towers mod).

import { mergeGroundQuads } from './mesh-merge.mjs';
import { parseBmd, sbcDraws, readDict, textureParts } from './nitro.mjs';

const T = 16, H = 256;
const te = new TextEncoder();

// --------------------------------------------------------------- polygons
// GX display list -> polygons [{ v: [{x, y, z, s, t, c?}], n: raw normal, c }] (quads stay quads). Interior
// blocks have no normals: each vertex keeps its own color (c, 15-bit RGB), and n stays null.
const PARAMS = {
  0x10: 1, 0x11: 0, 0x12: 1, 0x13: 1, 0x14: 1, 0x15: 0, 0x16: 16, 0x17: 12, 0x18: 16, 0x19: 12, 0x1A: 9, 0x1B: 3, 0x1C: 3,
  0x20: 1, 0x21: 1, 0x22: 1, 0x23: 2, 0x24: 1, 0x25: 1, 0x26: 1, 0x27: 1, 0x28: 1, 0x29: 1, 0x2A: 1, 0x2B: 1,
  0x30: 1, 0x31: 1, 0x32: 1, 0x33: 1, 0x34: 32, 0x40: 1, 0x41: 0, 0x50: 1, 0x60: 1, 0x70: 3, 0x71: 2, 0x72: 1,
};

export function decodePolys(dl, scale) {
  const dv = new DataView(dl.buffer, dl.byteOffset, dl.byteLength);
  const len = dl.length;
  const out = [];
  let prim = 0, strip = [], cx = 0, cy = 0, cz = 0, ts = 0, tt = 0, normal = null, color = null;
  const pushPoly = (vs) => {
    const n = vs.length, v = new Array(n);
    for (let i = 0; i < n; i++) {
      const q = vs[i];
      v[i] = q.n === null && q.c !== null
        ? { x: q.x, y: q.y, z: q.z, s: q.s, t: q.t, c: q.c }
        : { x: q.x, y: q.y, z: q.z, s: q.s, t: q.t };
    }
    out.push({ v, n: vs[0].n, c: vs[0].c });
  };
  const vert = () => {
    strip.push({ x: cx * scale, y: cy * scale, z: cz * scale, s: ts, t: tt, n: normal, c: color });
    const n = strip.length;
    if (prim === 0 && n === 3) { pushPoly(strip); strip = []; }
    else if (prim === 1 && n === 4) { pushPoly(strip); strip = []; }
    else if (prim === 2 && n >= 3) { const k = n - 3; pushPoly(k & 1 ? [strip[n - 2], strip[n - 3], strip[n - 1]] : [strip[n - 3], strip[n - 2], strip[n - 1]]); }
    else if (prim === 3 && n >= 4 && (n & 1) === 0) pushPoly([strip[n - 4], strip[n - 3], strip[n - 1], strip[n - 2]]);
  };
  const s10 = (v) => ((v << 22) >> 22) / 64;
  let p = 0;
  while (p + 4 <= len) {
    const c0 = dl[p], c1 = dl[p + 1], c2 = dl[p + 2], c3 = dl[p + 3];
    p += 4;
    for (let ci = 0; ci < 4; ci++) {
      const c = ci === 0 ? c0 : ci === 1 ? c1 : ci === 2 ? c2 : c3;
      if (c === 0) continue;
      const n = PARAMS[c] ?? 0;
      const p0 = p;
      p += n * 4;
      switch (c) {
        case 0x40: prim = (p0 + 4 <= len ? dv.getUint32(p0, true) : 0) & 3; strip = []; break;
        case 0x41: strip = []; break;
        case 0x20: color = (p0 + 4 <= len ? dv.getUint32(p0, true) : 0) & 0x7FFF; break;
        case 0x21: normal = (p0 + 4 <= len ? dv.getUint32(p0, true) : 0) >>> 0; break;
        case 0x22: {
          const a0 = p0 + 4 <= len ? dv.getUint32(p0, true) : 0;
          ts = ((a0 << 16) >> 16) / 16; tt = (a0 >> 16) / 16; break;
        }
        case 0x23: {
          const a0 = p0 + 4 <= len ? dv.getUint32(p0, true) : 0;
          const a1 = p0 + 8 <= len ? dv.getUint32(p0 + 4, true) : 0;
          cx = ((a0 << 16) >> 16) / 4096; cy = (a0 >> 16) / 4096; cz = ((a1 << 16) >> 16) / 4096;
          vert(); break;
        }
        case 0x24: {
          const a0 = p0 + 4 <= len ? dv.getUint32(p0, true) : 0;
          cx = s10(a0 & 0x3FF); cy = s10((a0 >> 10) & 0x3FF); cz = s10((a0 >> 20) & 0x3FF);
          vert(); break;
        }
        case 0x25: {
          const a0 = p0 + 4 <= len ? dv.getUint32(p0, true) : 0;
          cx = ((a0 << 16) >> 16) / 4096; cy = (a0 >> 16) / 4096;
          vert(); break;
        }
        case 0x26: {
          const a0 = p0 + 4 <= len ? dv.getUint32(p0, true) : 0;
          cx = ((a0 << 16) >> 16) / 4096; cz = (a0 >> 16) / 4096;
          vert(); break;
        }
        case 0x27: {
          const a0 = p0 + 4 <= len ? dv.getUint32(p0, true) : 0;
          cy = ((a0 << 16) >> 16) / 4096; cz = (a0 >> 16) / 4096;
          vert(); break;
        }
        case 0x28: {
          const a0 = p0 + 4 <= len ? dv.getUint32(p0, true) : 0;
          cx += ((a0 << 22) >> 22) / 32768;
          cy += (((a0 >> 10) << 22) >> 22) / 32768;
          cz += (((a0 >> 20) << 22) >> 22) / 32768;
          vert(); break;
        }
        default: break;
      }
    }
  }
  return out;
}

const bmdDecodeCache = new Map();
const BMD_CACHE_MAX = 48;

function hashBytes(b) {
  let h = 0x811c9dc5 | 0;
  const len = b.length;
  h ^= len; h = Math.imul(h, 0x01000193);
  const step = Math.max(1, len >> 8);
  for (let i = 0; i < len; i += step) { h ^= b[i]; h = Math.imul(h, 0x01000193); }
  return `${len}:${h >>> 0}`;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function cloneMesh(src) {
  const mats = new Array(src.materials.length);
  for (let i = 0; i < src.materials.length; i++) {
    const m = src.materials[i];
    mats[i] = { name: m.name, raw: m.raw, tex: m.tex, pltt: m.pltt };
  }
  const polys = new Array(src.polys.length);
  for (let i = 0; i < src.polys.length; i++) {
    const p = src.polys[i];
    const sv = p.v, nv = new Array(sv.length);
    for (let k = 0; k < sv.length; k++) {
      const q = sv[k];
      nv[k] = q.c === undefined
        ? { x: q.x, y: q.y, z: q.z, s: q.s, t: q.t }
        : { x: q.x, y: q.y, z: q.z, s: q.s, t: q.t, c: q.c };
    }
    const np = { mat: p.mat, v: nv, n: p.n, c: p.c };
    if (p.card !== undefined) np.card = p.card;
    if (p.treePeriod !== undefined) np.treePeriod = p.treePeriod;
    if (p.generated !== undefined) np.generated = p.generated;
    if (p.coast !== undefined) np.coast = p.coast;
    polys[i] = np;
  }
  return { ...src, materials: mats, polys };
}

// a land model -> { materials: [{ name, raw, tex, pltt }], polys: [{ mat, v, n, c }] }
export function modelMesh(bytes) {
  if (bytes?.kind === 'terrain-model') return cloneMesh(bytes);
  const key = hashBytes(bytes);
  const cached = bmdDecodeCache.get(key);
  if (cached && bytesEqual(cached.bytes, bytes)) return cloneMesh(cached.mesh);
  const m = parseBmd(bytes);
  const materials = m.materials.map((mat) => ({ name: mat.name, raw: bytes.slice(mat.at, mat.at + mat.size), tex: mat.tex, pltt: mat.pltt }));
  const polys = [];
  for (const d of sbcDraws(m)) {
    const shp = m.shapes[d.shp];
    if (!shp || !materials[d.mat]) continue;
    const decoded = decodePolys(shp.dl, m.info.posScale);
    for (let i = 0; i < decoded.length; i++) {
      const p = decoded[i];
      p.mat = d.mat;
      polys.push(p);
    }
  }
  const mesh = { name: m.name, materials, polys, posScale: m.info.posScale };
  if (bmdDecodeCache.size >= BMD_CACHE_MAX) bmdDecodeCache.delete(bmdDecodeCache.keys().next().value);
  bmdDecodeCache.set(key, { bytes: bytes.slice(), mesh });
  return cloneMesh(mesh);
}

// Terrain edits retain floating-point vertices. Only the native compatibility
// writer needs to quantize them into a display list at the end of compilation.
export function terrainModel(bytes) {
  return bytes?.kind === 'terrain-model' ? bytes : {kind: 'terrain-model', ...modelMesh(bytes)};
}
export function composeTerrain(input, materials, polys, name, posScale) {
  return input?.kind === 'terrain-model'
    ? {kind: 'terrain-model', materials, polys, name, posScale}
    : writeBmd(materials, polys, name, posScale, {all: true});
}
export function encodeTerrain(model) {
  return model?.kind === 'terrain-model' ? writeBmd(model.materials, model.polys, model.name, model.posScale, {all: true}) : model;
}

// clip a polygon to x0 <= x <= x1, z0 <= z <= z1 (inside) -> polygon or null
function clipAxis(vs, key, val, keepGreater) {
  const n = vs.length;
  if (!n) return null;
  const out = [];
  const lim = keepGreater ? val - 1e-6 : val + 1e-6;
  let a = vs[0];
  let av = key === 'x' ? a.x : key === 'z' ? a.z : a.s;
  let ia = keepGreater ? av >= lim : av <= lim;
  for (let i = 0; i < n; i++) {
    const b = vs[i + 1 < n ? i + 1 : 0];
    const bv = key === 'x' ? b.x : key === 'z' ? b.z : b.s;
    const ib = keepGreater ? bv >= lim : bv <= lim;
    if (ia) out.push(a);
    if (ia !== ib) {
      const t = (val - av) / (bv - av);
      const q = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t, s: a.s + (b.s - a.s) * t, t: a.t + (b.t - a.t) * t };
      if (a.c !== undefined) q.c = mixColor(a.c, b.c ?? a.c, t);
      out.push(q);
    }
    a = b; av = bv; ia = ib;
  }
  return out.length >= 3 ? out : null;
}

// a vertex color between two (15-bit RGB, each channel)
function mixColor(a, b, t) {
  let c = 0;
  for (const sh of [0, 5, 10]) c |= Math.round(((a >> sh) & 31) + (((b >> sh) & 31) - ((a >> sh) & 31)) * t) << sh;
  return c;
}

export function clipRect(vs, x0, z0, x1, z1) {
  let r = clipAxis(vs, 'x', x0, true);
  if (r) r = clipAxis(r, 'x', x1, false);
  if (r) r = clipAxis(r, 'z', z0, true);
  if (r) r = clipAxis(r, 'z', z1, false);
  return r && area(r) > 1e-4 ? r : null;
}

// the parts of a polygon outside a rectangle (up to four polygons)
export function cutRect(vs, x0, z0, x1, z1) {
  const out = [], [bx0,bz0,bx1,bz1]=bbox(vs);
  const left = bx0<x0-1e-6 ? clipAxis(vs, 'x', x0, false) : null; if (left) out.push(left);
  const right = bx1>x1+1e-6 ? clipAxis(vs, 'x', x1, true) : null; if (right) out.push(right);
  let mid = clipAxis(vs, 'x', x0, true);
  if (mid) mid = clipAxis(mid, 'x', x1, false);
  if (mid) {
    const top = bz0<z0-1e-6 ? clipAxis(mid, 'z', z0, false) : null; if (top) out.push(top);
    const bot = bz1>z1+1e-6 ? clipAxis(mid, 'z', z1, true) : null; if (bot) out.push(bot);
  }
  return out.filter((p) => area(p) > 1e-4);
}

// projected area on x/z, or on the best plane for walls
function area(vs) {
  let ax = 0, ay = 0, az = 0;
  for (let i = 0; i < vs.length; i++) {
    const a = vs[i], b = vs[(i + 1) % vs.length];
    ax += (a.y - b.y) * (a.z + b.z); ay += (a.z - b.z) * (a.x + b.x); az += (a.x - b.x) * (a.y + b.y);
  }
  return Math.hypot(ax, ay, az) / 2;
}

// flat ground is clipped at tile edges; cards (tall grass, tree sprites) and walls go
// whole with the tile that holds their middle
function isFlat(vs) {
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < vs.length; i++) {
    const a = vs[i], b = vs[(i + 1) % vs.length];
    nx += (a.y - b.y) * (a.z + b.z); ny += (a.z - b.z) * (a.x + b.x); nz += (a.x - b.x) * (a.y + b.y);
  }
  const l = Math.hypot(nx, ny, nz);
  return l < 1e-9 || Math.abs(ny) / l > 0.97;
}
const middle = (vs) => {
  let x = 0, z = 0;
  for (const q of vs) { x += q.x; z += q.z; }
  return [x / vs.length, z / vs.length];
};
// Native forest strips repeat several trees in one polygon. Cut them into
// individual cards before painting, and give each tree to the tile at its trunk.
function splitCards(mesh, metrics) {
  const isTreeMat = mesh.materials.map((m) => /tree/i.test(m?.tex || ''));
  const polys = [];
  for (let i = 0; i < mesh.polys.length; i++) {
    const p = mesh.polys[i];
    if (!isTreeMat[p.mat] || isFlat(p.v)) { polys.push(p); continue; }
    const metric = metrics?.get(mesh.materials[p.mat].tex) || { period: 32, phase: 16 };
    if (metric.phase < 0) { polys.push({ ...p, treePeriod: 0 }); continue; }
    const { period, phase } = metric, edge = phase - period / 2;
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k < p.v.length; k++) { const s = p.v[k].s; if (s < lo) lo = s; if (s > hi) hi = s; }
    let added = 0;
    for (let s = Math.floor((lo - edge) / period) * period + edge; s < hi; s += period) {
      let v = clipAxis(p.v, 's', s, true);
      if (v) v = clipAxis(v, 's', s + period, false);
      if (v && area(v) > 1e-4) { polys.push({ ...p, v, treePeriod: period }); added++; }
    }
    if (!added) polys.push(p);
  }
  mesh.polys = polys;
  return mesh;
}
export const cardRoot = (vs, tree = false, period = 32) => {
  const y=Math.min(...vs.map(v=>v.y)),feet=vs.filter(v=>Math.abs(v.y-y)<1e-3),root=middle(feet);
  if (tree) {
    const minX=Math.min(...vs.map(v=>v.x)),maxX=Math.max(...vs.map(v=>v.x));
    const minS=Math.min(...vs.map(v=>v.s)),maxS=Math.max(...vs.map(v=>v.s));
    const width=period && maxS>minS ? period*(maxX-minX)/(maxS-minS) : maxX-minX;
    // Match LandTrees.SplitQuad: the tree stands half a card-width north
    // of the leaning card's bottom edge, at the centre of its ground shadow.
    root[1]-=width/2;
  }
  return root;
};
const inRect = ([x, z], x0, z0, x1, z1) => x >= x0 && x < x1 && z >= z0 && z < z1;

const bbox = (vs) => {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const q of vs) { if (q.x < x0) x0 = q.x; if (q.x > x1) x1 = q.x; if (q.z < z0) z0 = q.z; if (q.z > z1) z1 = q.z; }
  return [x0, z0, x1, z1];
};

const overlaps = (a,b,lo,hi) => b-a<1e-6 ? a>=lo && a<hi : b>lo+1e-6 && a<hi-1e-6;

// ----------------------------------------------------------------- heights
export function parseBdhc(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const [np, nn, nd, npl] = [4, 6, 8, 10].map((o) => dv.getUint16(o, true));
  const pts = 16, nrm = pts + 8 * np, cst = nrm + 12 * nn, pl = cst + 4 * nd;
  const f = (o) => dv.getInt32(o, true) / 4096;
  const plates = [];
  for (let i = 0; i < npl; i++) {
    const o = pl + 8 * i;
    const [p1, p2, n, c] = [0, 1, 2, 3].map((k) => dv.getUint16(o + 2 * k, true));
    const ax = f(pts + 8 * p1), az = f(pts + 8 * p1 + 4), bx = f(pts + 8 * p2), bz = f(pts + 8 * p2 + 4);
    plates.push({ x0: Math.min(ax, bx), z0: Math.min(az, bz), x1: Math.max(ax, bx), z1: Math.max(az, bz), n: [f(nrm + 12 * n), f(nrm + 12 * n + 4), f(nrm + 12 * n + 8)], d: f(cst + 4 * c) });
  }
  return plates;
}

// Imported blocks keep their original bytes. Compiled scenes keep ordinary
// floating-point planes; only the compatibility exporter writes BDHC again.
const importedPlanes = new WeakMap();
export function landPlanes(land) {
  if (land.planes) return land.planes;
  const bytes = land.bdhc;
  if (!bytes || bytes.length < 16) return [];
  if (!importedPlanes.has(bytes)) importedPlanes.set(bytes, parseBdhc(bytes));
  return importedPlanes.get(bytes);
}
export function unpackLand(land) {
  const {bdhc, ...rest} = land;
  return {...rest, planes: landPlanes(land)};
}
function withLandPlanes(land, planes) {
  return land.planes ? {...land, planes} : {...land, bdhc: buildBdhc(planes)};
}

// join plates of the same plane that share a whole edge (cutting tiles splits them)
function mergePlates(plates) {
  if (plates.length < 2) return plates.map((p) => ({ ...p }));
  const groups = new Map();
  for (const p of plates) {
    const k = `${p.n[0].toFixed(4)},${p.n[1].toFixed(4)},${p.n[2].toFixed(4)}|${p.d.toFixed(3)}`;
    let g = groups.get(k);
    if (!g) { g = []; groups.set(k, g); }
    g.push({ ...p });
  }
  const eq = (a, b) => Math.abs(a - b) < 1e-3;
  const mergeAxis = (list, m0, m1, o0, o1) => {
    list.sort((a, b) => a[o0] - b[o0] || a[o1] - b[o1] || a[m0] - b[m0]);
    const next = [];
    let merged = false;
    let i = 0;
    while (i < list.length) {
      let j = i + 1;
      const baseO0 = list[i][o0];
      while (j < list.length && list[j][o0] - baseO0 < 1e-3) j++;
      if (j - i === 1) { next.push(list[i]); i = j; continue; }
      const cluster = list.slice(i, j).sort((a, b) => a[o1] - b[o1] || a[m0] - b[m0]);
      let a = 0;
      while (a < cluster.length) {
        let b = a + 1;
        const baseO1 = cluster[a][o1];
        while (b < cluster.length && cluster[b][o1] - baseO1 < 1e-3) b++;
        if (b - a === 1) { next.push(cluster[a]); a = b; continue; }
        const band = cluster.slice(a, b).sort((u, v) => u[m0] - v[m0]);
        let cur = band[0];
        for (let k = 1; k < band.length; k++) {
          const r = band[k];
          if (eq(cur[o0], r[o0]) && eq(cur[o1], r[o1]) && (eq(cur[m1], r[m0]) || eq(r[m1], cur[m0]))) {
            cur[m0] = Math.min(cur[m0], r[m0]);
            cur[m1] = Math.max(cur[m1], r[m1]);
            merged = true;
          } else {
            next.push(cur);
            cur = r;
          }
        }
        next.push(cur);
        a = b;
      }
      i = j;
    }
    return [next, merged];
  };
  const out = [];
  for (let g of groups.values()) {
    if (g.length > 1) {
      let changed = true;
      while (changed) {
        let mX, mZ;
        [g, mX] = mergeAxis(g, 'x0', 'x1', 'z0', 'z1');
        [g, mZ] = mergeAxis(g, 'z0', 'z1', 'x0', 'x1');
        changed = mX || mZ;
      }
    }
    for (const p of g) out.push(p);
  }
  return out;
}

export function buildBdhc(plates0) {
  const plates = mergePlates(plates0);
  const fx = (v) => Math.round(v * 4096);
  const pts = [], ptIx = new Map(), nrms = [], nIx = new Map(), csts = [], cIx = new Map();
  const idx = (arr, map, key, val) => { if (!map.has(key)) { map.set(key, arr.length); arr.push(val); } return map.get(key); };
  const rec = plates.filter((p) => p.x1 - p.x0 > 1e-3 && p.z1 - p.z0 > 1e-3).map((p) => {
    const a = [fx(p.x0), fx(p.z0)], b = [fx(p.x1), fx(p.z1)], n = p.n.map(fx), d = fx(p.d);
    return {
      p1: idx(pts, ptIx, a.join(), a), p2: idx(pts, ptIx, b.join(), b), n: idx(nrms, nIx, n.join(), n), c: idx(csts, cIx, String(d), d),
      z0: p.z0, z1: p.z1,
    };
  });
  // strips: bands of z (upper bounds) with the plates that reach into them
  const bounds = [...new Set(rec.map((r) => r.z1))].sort((a, b) => a - b);
  if (!bounds.length || bounds[bounds.length - 1] < H) bounds.push(H);
  const strips = [], access = [];
  let lo = -Infinity;
  for (const hi of bounds) {
    const start = access.length;
    rec.forEach((r, i) => { if (r.z0 <= hi && r.z1 >= lo) access.push(i); });
    strips.push([fx(hi), access.length - start, start]);
    lo = hi;
  }
  const size = 16 + 8 * pts.length + 12 * nrms.length + 4 * csts.length + 8 * rec.length + 8 * strips.length + 2 * access.length;
  const out = new Uint8Array((size + 3) & ~3);
  const dv = new DataView(out.buffer);
  out.set(te.encode('BDHC'), 0);
  [pts.length, nrms.length, csts.length, rec.length, strips.length, access.length].forEach((v, i) => dv.setUint16(4 + 2 * i, v, true));
  let p = 16;
  for (const [x, z] of pts) { dv.setInt32(p, x, true); dv.setInt32(p + 4, z, true); p += 8; }
  for (const n of nrms) { n.forEach((v, k) => dv.setInt32(p + 4 * k, v, true)); p += 12; }
  for (const c of csts) { dv.setInt32(p, c, true); p += 4; }
  for (const r of rec) { [r.p1, r.p2, r.n, r.c].forEach((v, k) => dv.setUint16(p + 2 * k, v, true)); p += 8; }
  for (const [b, n, s] of strips) { dv.setInt32(p, b, true); dv.setUint16(p + 4, n, true); dv.setUint16(p + 6, s, true); p += 8; }
  for (const a of access) { dv.setUint16(p, a, true); p += 2; }
  return out;
}

export function clipPlate(p, x0, z0, x1, z1) {
  const q = { ...p, x0: Math.max(p.x0, x0), z0: Math.max(p.z0, z0), x1: Math.min(p.x1, x1), z1: Math.min(p.z1, z1) };
  return q.x1 - q.x0 > 1e-3 && q.z1 - q.z0 > 1e-3 ? q : null;
}

export function cutPlate(p, x0, z0, x1, z1) {
  if (p.x1 <= x0 || p.x0 >= x1 || p.z1 <= z0 || p.z0 >= z1) return [p];
  const out = [];
  if (p.x0 < x0) out.push({ ...p, x1: x0 });
  if (p.x1 > x1) out.push({ ...p, x0: x1 });
  const mx0 = Math.max(p.x0, x0), mx1 = Math.min(p.x1, x1);
  if (p.z0 < z0) out.push({ ...p, x0: mx0, x1: mx1, z1: z0 });
  if (p.z1 > z1) out.push({ ...p, x0: mx0, x1: mx1, z0: z1 });
  return out;
}

// The area's texture animation (a/1/4/0) moves the land materials by index: track i
// moves material i of every land model. The game's own models put the animated water
// materials first, in the animation's order. A model gets that order here: material i
// is the one named like track i, or an unused placeholder.
export function orderForAnimation(mesh, names) {
  if (!names || !names.length) return mesh;
  const taken = new Set();
  const order = names.map((n) => { const i = mesh.materials.findIndex((m, k) => m.name === n && !taken.has(k)); if (i >= 0) taken.add(i); return i; });
  const rest = mesh.materials.map((_, i) => i).filter((i) => !taken.has(i));
  const materials = [], remap = new Map();
  order.forEach((i, k) => {
    if (i >= 0) { remap.set(i, materials.length); materials.push(mesh.materials[i]); }
    else materials.push({ ...mesh.materials[0], name: `editor_anim${k}`, tex: null, pltt: null });
  });
  for (const i of rest) { remap.set(i, materials.length); materials.push(mesh.materials[i]); }
  return { ...mesh, materials, polys: mesh.polys.map((p) => ({ ...p, mat: remap.get(p.mat) })) };
}

// a land model in the animation's material order
export function animatedModel(bytes, names) {
  // Keep original display lists when their material order already matches.
  // Expanding their compact commands can overflow the native land buffer.
  if (!names?.length) return bytes;
  const materials = bytes?.kind === 'terrain-model' ? bytes.materials : parseBmd(bytes).materials;
  if (names.every((name, i) => materials[i]?.name === name)) return bytes;
  const mesh = orderForAnimation(modelMesh(bytes), names);
  return composeTerrain(bytes, mesh.materials, mesh.polys, mesh.name || 'editmap', mesh.posScale);
}

// --------------------------------------------------------------- compose
// base: parsed land (rom.mjs parseLand); paints: [{ tx, tz, land, sx, sz }] in tiles
// of this block; source(landId) -> parsed land. Returns { model, bdhc, perm }.
// The black, untextured, unlit material of the void floor (NSBMD material: no lights, both faces, opaque, no texture).
const VOID_MATERIAL = (() => {
  const raw = new Uint8Array(44), dv = new DataView(raw.buffer);
  dv.setUint16(2, 44, true); dv.setUint32(12, 0x001F00C0, true); dv.setUint32(16, 0xFFFFFFFF, true); dv.setUint32(24, 0xFFFFFFFF, true);
  dv.setUint32(36, 0x1000, true); dv.setUint32(40, 0x1000, true);
  return { name: 'void', raw, tex: null, pltt: null };
})();

// ----------------------------------------------------- the map's outer edges
// edges: { n, s, w, e }, true for each side of a block that is the edge of the map (settings.edgeCrop, compile.mjs).
const FAR = 1e6;
const isCard = (p, materials) => p.card ?? (!isFlat(p.v) && /tree|grass|flower/i.test(materials[p.mat]?.tex || ''));

// A native block's ground often reaches past its 32 x 32 tiles (a cliff's lip, a rock, a strip of wall) where the next
// block of the native world covers it; at the edge of an editor map those parts float in the black. Ground and walls
// are cut at each outer side; a card (a tree, tall grass) stays whole when its root is inside, else it goes.
function cropPolys(polys, materials, edges) {
  const x0 = edges.w ? -H : -FAR, x1 = edges.e ? H : FAR, z0 = edges.n ? -H : -FAR, z1 = edges.s ? H : FAR;
  const out = [];
  for (const p of polys) {
    const [bx0, bz0, bx1, bz1] = bbox(p.v);
    if (bx0 >= x0 - 1e-6 && bx1 <= x1 + 1e-6 && bz0 >= z0 - 1e-6 && bz1 <= z1 + 1e-6) { out.push(p); continue; }
    if (isCard(p, materials)) {
      if (inRect(cardRoot(p.v, /tree/i.test(materials[p.mat]?.tex || ''), p.treePeriod), x0, z0, x1, z1)) out.push(p);
      continue;
    }
    const v = clipRect(p.v, x0, z0, x1, z1);
    if (v) out.push({ ...p, v });
  }
  return out;
}

// Black skirts on the outer sides that face the camera (south, west, east), half a unit inside the border: ground
// below the map's level near a side (a lake's bed, a lower route under a cliff's top) would show through the open side
// in the black. A tile of a side gets a skirt from its top at the border (the highest point of the ground on the border
// itself: never a wall or a fence near it, whose height would black out the ground in front of it) down below the
// block's lowest ground, only when something lies lower within two tiles of the border. Runs of tiles with the same top
// make one quad. voidMat(): the index of the void's material (added on the first use).
function skirtPolys(polys, materials, edges, voidMat) {
  const out = [];
  let minY = Infinity;
  for (const p of polys) for (const q of p.v) if (q.y < minY) minY = q.y;
  if (!Number.isFinite(minY)) return out;
  const bottom = minY - 32;
  for (const [side, at] of [['s', H - 0.5], ['w', -H + 0.5], ['e', H - 0.5]]) {
    if (!edges[side]) continue;
    const depth = (q) => (side === 's' ? H - q.z : side === 'w' ? q.x + H : H - q.x);
    const along = (q) => (side === 's' ? q.x : q.z);
    const top = new Array(32).fill(-Infinity), low = new Array(32).fill(Infinity);
    for (const p of polys) {
      if (isCard(p, materials)) continue;
      const band = p.v.filter((q) => depth(q) >= -1e-6 && depth(q) <= 2 * T);
      if (!band.length) continue;
      // the tiles along the side that a run of vertices covers
      const tiles = (vs) => {
        const a = Math.max(-H, Math.min(...vs.map(along))), b = Math.min(H, Math.max(...vs.map(along)));
        const t0 = Math.max(0, Math.min(31, Math.floor((a + H) / T)));
        return [t0, b - a < 1e-6 ? t0 : Math.max(t0, Math.min(31, Math.ceil((b + H) / T) - 1))];
      };
      const near = band.filter((q) => depth(q) <= 0.5);
      if (near.length) {
        const hi = Math.max(...near.map((q) => q.y)), [t0, t1] = tiles(near);
        for (let t = t0; t <= t1; t++) if (hi > top[t]) top[t] = hi;
      }
      const lo = Math.min(...band.map((q) => q.y)), [t0, t1] = tiles(p.v);
      for (let t = t0; t <= t1; t++) if (lo < low[t]) low[t] = lo;
    }
    const need = top.map((y, t) => Number.isFinite(y) && low[t] < y - 8);
    for (let t = 0; t < 32;) {
      if (!need[t]) { t++; continue; }
      let u = t + 1;
      while (u < 32 && need[u] && top[u] === top[t]) u++;
      const a = -H + T * t, b = -H + T * u, y = top[t];
      const v = side === 's' ? [[a, y, at], [b, y, at], [b, bottom, at], [a, bottom, at]] : [[at, y, a], [at, y, b], [at, bottom, b], [at, bottom, a]];
      out.push({ mat: voidMat(), n: null, c: 0, v: v.map(([x, yy, z]) => ({ x, y: yy, z, s: 0, t: 0, c: 0 })) });
      t = u;
    }
  }
  return out;
}

// A land model cut at the map's outer sides with its skirts (cropPolys, skirtPolys), or null when nothing reaches out
// and no side needs a skirt (then the model's own bytes stay: a rewrite can be larger than the native ground buffer).
export function cropEdges(bytes, edges, animNames = null, treeMetrics = null) {
  const mesh = splitCards(modelMesh(bytes), treeMetrics);
  const materials = mesh.materials.slice();
  const cut = cropPolys(mesh.polys, materials, edges);
  const same = cut.length === mesh.polys.length && cut.every((p, i) => p === mesh.polys[i]);
  let voidIndex = -1;
  const skirts = skirtPolys(cut, materials, edges, () => { if (voidIndex < 0) { voidIndex = materials.length; materials.push(VOID_MATERIAL); } return voidIndex; });
  if (same && !skirts.length) return null;
  const out = orderForAnimation({ materials, polys: mergeGroundQuads([...cut, ...skirts]), posScale: mesh.posScale }, animNames);
  return composeTerrain(bytes, out.materials, out.polys, mesh.name || 'editmap', mesh.posScale);
}

function prefixSum2D(mask, gw, gh) {
  const w1 = gw + 1;
  const ps = new Int32Array(w1 * (gh + 1));
  for (let z = 0; z < gh; z++) {
    let row = 0;
    const mOff = z * gw, pOff = (z + 1) * w1, prevOff = z * w1;
    for (let x = 0; x < gw; x++) {
      row += mask[mOff + x];
      ps[pOff + x + 1] = ps[prevOff + x + 1] + row;
    }
  }
  return ps;
}

function sumRect2D(ps, w1, rx0, rz0, rx1, rz1) {
  return ps[(rz1 + 1) * w1 + (rx1 + 1)] - ps[rz0 * w1 + (rx1 + 1)] - ps[(rz1 + 1) * w1 + rx0] + ps[rz0 * w1 + rx0];
}

// Merge a 0/1 tile mask into disjoint world-space rectangles [x0, z0, x1, z1].
function maskToRects(mask, gw, gh, minTx, minTz) {
  const rects = [];
  let prevRuns = new Map();
  for (let z = 0; z < gh; z++) {
    const rowOff = z * gw;
    const z0 = -H + T * (minTz + z), z1 = z0 + T;
    const curRuns = new Map();
    let x = 0;
    while (x < gw) {
      if (!mask[rowOff + x]) { x++; continue; }
      const xStart = x;
      while (x < gw && mask[rowOff + x]) x++;
      const key = `${xStart}:${x}`;
      const prev = prevRuns.get(key);
      if (prev) {
        prev[3] = z1;
        curRuns.set(key, prev);
      } else {
        const r = [-H + T * (minTx + xStart), z0, -H + T * (minTx + x), z1];
        rects.push(r);
        curRuns.set(key, r);
      }
    }
    prevRuns = curRuns;
  }
  return rects;
}

export function paintBlock(base, paints, source, name = 'editmap', animNames = null, treeMetrics = null, edges = null) {
  const mesh = splitCards(modelMesh(base.model), treeMetrics);
  const plates0 = landPlanes(base);
  const perm = base.perm.slice();
  const rect = (t, z) => [-H + T * t, -H + T * z, -H + T * t + T, -H + T * z + T];
  const baseIsCardTex = mesh.materials.map((m) => /tree|grass|flower/i.test(m?.tex || ''));
  const baseIsTreeTex = mesh.materials.map((m) => /tree/i.test(m?.tex || ''));

  // 1. cut the painted tiles out of the base polygons and plates
  let polys = [];
  let plates = [];
  if (!paints.length) {
    polys = mesh.polys.slice();
    plates = plates0.slice();
  } else {
    let minTx = Infinity, maxTx = -Infinity, minTz = Infinity, maxTz = -Infinity;
    let hasPlateCut = false;
    for (let i = 0; i < paints.length; i++) {
      const pt = paints[i];
      if (pt.tx < minTx) minTx = pt.tx;
      if (pt.tx > maxTx) maxTx = pt.tx;
      if (pt.tz < minTz) minTz = pt.tz;
      if (pt.tz > maxTz) maxTz = pt.tz;
      if (!pt.eraseOnly) hasPlateCut = true;
    }
    const gw = maxTx - minTx + 1, gh = maxTz - minTz + 1;
    if (gw * gh <= 65536) {
      const polyMask = new Uint8Array(gw * gh);
      const plateMask = hasPlateCut ? new Uint8Array(gw * gh) : null;
      for (let i = 0; i < paints.length; i++) {
        const pt = paints[i];
        const idx = (pt.tz - minTz) * gw + (pt.tx - minTx);
        polyMask[idx] = 1;
        if (!pt.eraseOnly) plateMask[idx] = 1;
      }
      const w1 = gw + 1;
      const polySum = prefixSum2D(polyMask, gw, gh);
      const polyRects = maskToRects(polyMask, gw, gh, minTx, minTz);

      const cutPiecesByRect = (pieces, rx0, rz0, rx1, rz1) => {
        const nextPieces = [];
        for (let i = 0; i < pieces.length; i++) {
          const piece = pieces[i];
          const [px0, pz0, px1, pz1] = bbox(piece.v);
          if (!overlaps(px0, px1, rx0, rx1) || !overlaps(pz0, pz1, rz0, rz1)) {
            nextPieces.push(piece);
            continue;
          }
          for (const v of cutRect(piece.v, rx0, rz0, rx1, rz1)) nextPieces.push({ ...piece, v });
        }
        return nextPieces;
      };

      for (let i = 0; i < mesh.polys.length; i++) {
        const p = mesh.polys[i];
        if (p.card === undefined) p.card = baseIsCardTex[p.mat] && !isFlat(p.v);
        // Tree/grass cards can have zero depth and lie exactly on a tile edge.
        // Give them one owner by their center before testing flat-ground overlap.
        if (p.card) {
          const [rx, rz] = cardRoot(p.v, baseIsTreeTex[p.mat], p.treePeriod);
          const tx = Math.floor((rx + H) / T), tz = Math.floor((rz + H) / T);
          if (tx < minTx || tx > maxTx || tz < minTz || tz > maxTz || !polyMask[(tz - minTz) * gw + (tx - minTx)]) {
            polys.push(p);
          }
          continue;
        }
        const [bx0, bz0, bx1, bz1] = bbox(p.v);
        const tx0 = Math.floor((bx0 + H) / T);
        const tx1 = Math.max(tx0, Math.ceil((bx1 + H) / T) - 1);
        const tz0 = Math.floor((bz0 + H) / T);
        const tz1 = Math.max(tz0, Math.ceil((bz1 + H) / T) - 1);
        const ctx0 = Math.max(minTx, tx0), ctx1 = Math.min(maxTx, tx1);
        const ctz0 = Math.max(minTz, tz0), ctz1 = Math.min(maxTz, tz1);
        if (ctx0 > ctx1 || ctz0 > ctz1) { polys.push(p); continue; }
        const count = sumRect2D(polySum, w1, ctx0 - minTx, ctz0 - minTz, ctx1 - minTx, ctz1 - minTz);
        if (count === 0) { polys.push(p); continue; }
        if (tx0 >= minTx && tx1 <= maxTx && tz0 >= minTz && tz1 <= maxTz
            && count === (tx1 - tx0 + 1) * (tz1 - tz0 + 1)) {
          continue;
        }
        let pieces = [p];
        if ((ctx1 - ctx0 + 1) * (ctz1 - ctz0 + 1) <= polyRects.length) {
          for (let tz = ctz0; tz <= ctz1 && pieces.length; tz++) {
            const z0 = -H + T * tz, z1 = z0 + T;
            if (!overlaps(bz0, bz1, z0, z1)) continue;
            const rowOff = (tz - minTz) * gw;
            let tx = ctx0;
            while (tx <= ctx1 && pieces.length) {
              if (!polyMask[rowOff + (tx - minTx)]) { tx++; continue; }
              const xStart = tx;
              while (tx <= ctx1 && polyMask[rowOff + (tx - minTx)]) tx++;
              const x0 = -H + T * xStart, x1 = -H + T * tx;
              if (!overlaps(bx0, bx1, x0, x1)) continue;
              pieces = cutPiecesByRect(pieces, x0, z0, x1, z1);
            }
          }
        } else {
          for (let r = 0; r < polyRects.length && pieces.length; r++) {
            const [rx0, rz0, rx1, rz1] = polyRects[r];
            if (!overlaps(bx0, bx1, rx0, rx1) || !overlaps(bz0, bz1, rz0, rz1)) continue;
            pieces = cutPiecesByRect(pieces, rx0, rz0, rx1, rz1);
          }
        }
        for (let k = 0; k < pieces.length; k++) polys.push(pieces[k]);
      }

      if (!hasPlateCut) {
        plates = plates0.slice();
      } else {
        const plateSum = prefixSum2D(plateMask, gw, gh);
        const plateRects = maskToRects(plateMask, gw, gh, minTx, minTz);
        const cutPlatePiecesByRect = (pieces, rx0, rz0, rx1, rz1) => {
          const nextPieces = [];
          for (let i = 0; i < pieces.length; i++) {
            const c = cutPlate(pieces[i], rx0, rz0, rx1, rz1);
            for (let k = 0; k < c.length; k++) nextPieces.push(c[k]);
          }
          return nextPieces;
        };
        for (let i = 0; i < plates0.length; i++) {
          const pl = plates0[i];
          if (pl.x1 <= pl.x0 || pl.z1 <= pl.z0) { plates.push(pl); continue; }
          const tx0 = Math.floor((pl.x0 + H) / T), tx1 = Math.ceil((pl.x1 + H) / T) - 1;
          const tz0 = Math.floor((pl.z0 + H) / T), tz1 = Math.ceil((pl.z1 + H) / T) - 1;
          const ctx0 = Math.max(minTx, tx0), ctx1 = Math.min(maxTx, tx1);
          const ctz0 = Math.max(minTz, tz0), ctz1 = Math.min(maxTz, tz1);
          if (ctx0 > ctx1 || ctz0 > ctz1) { plates.push(pl); continue; }
          const count = sumRect2D(plateSum, w1, ctx0 - minTx, ctz0 - minTz, ctx1 - minTx, ctz1 - minTz);
          if (count === 0) { plates.push(pl); continue; }
          if (tx0 >= minTx && tx1 <= maxTx && tz0 >= minTz && tz1 <= maxTz
              && count === (tx1 - tx0 + 1) * (tz1 - tz0 + 1)) {
            continue;
          }
          let pieces = [pl];
          if ((ctx1 - ctx0 + 1) * (ctz1 - ctz0 + 1) <= plateRects.length) {
            for (let tz = ctz0; tz <= ctz1 && pieces.length; tz++) {
              const z0 = -H + T * tz, z1 = z0 + T;
              if (pl.z1 <= z0 || pl.z0 >= z1) continue;
              const rowOff = (tz - minTz) * gw;
              let tx = ctx0;
              while (tx <= ctx1 && pieces.length) {
                if (!plateMask[rowOff + (tx - minTx)]) { tx++; continue; }
                const xStart = tx;
                while (tx <= ctx1 && plateMask[rowOff + (tx - minTx)]) tx++;
                const x0 = -H + T * xStart, x1 = -H + T * tx;
                if (pl.x1 <= x0 || pl.x0 >= x1) continue;
                pieces = cutPlatePiecesByRect(pieces, x0, z0, x1, z1);
              }
            }
          } else {
            for (let r = 0; r < plateRects.length && pieces.length; r++) {
              const [rx0, rz0, rx1, rz1] = plateRects[r];
              if (pl.x1 <= rx0 || pl.x0 >= rx1 || pl.z1 <= rz0 || pl.z0 >= rz1) continue;
              pieces = cutPlatePiecesByRect(pieces, rx0, rz0, rx1, rz1);
            }
          }
          for (let k = 0; k < pieces.length; k++) plates.push(pieces[k]);
        }
      }
    } else {
      // Fallback for extreme sparse paint coordinates
      polys = mesh.polys;
      plates = plates0;
      for (const pt of paints) {
        const [x0, z0, x1, z1] = rect(pt.tx, pt.tz);
        const next = [];
        for (const p of polys) {
          if (p.card === undefined) p.card = baseIsCardTex[p.mat] && !isFlat(p.v);
          if (p.card) { if (!inRect(cardRoot(p.v, baseIsTreeTex[p.mat], p.treePeriod), x0, z0, x1, z1)) next.push(p); continue; }
          const [bx0, bz0, bx1, bz1] = bbox(p.v);
          if (!overlaps(bx0, bx1, x0, x1) || !overlaps(bz0, bz1, z0, z1)) { next.push(p); continue; }
          for (const v of cutRect(p.v, x0, z0, x1, z1)) next.push({ ...p, v });
        }
        polys = next;
        if (!pt.eraseOnly) plates = plates.flatMap((p) => cutPlate(p, x0, z0, x1, z1));
      }
    }
  }
  // 2. materials: the base's, then the sources' (same name and same bytes = one material)
  const materials = mesh.materials.slice();
  const matKey = (m) => {
    let s = m.name + ':';
    const raw = m.raw;
    for (let i = 0; i < raw.length; i++) s += String.fromCharCode(raw[i]);
    return s;
  };
  const keys = new Map(materials.map((m, i) => [matKey(m), i]));
  const names = new Set(materials.map((m) => m.name));
  const addMat = (m) => {
    const k = matKey(m);
    if (keys.has(k)) return keys.get(k);
    const placeholder = materials.findIndex(p => p.name === m.name && !p.tex && m.tex);
    if (placeholder >= 0) { materials[placeholder] = m; keys.set(k, placeholder); return placeholder; }
    let nm = m.name, n = 1;
    while (names.has(nm)) nm = `${m.name.slice(0, 13)}~${n++}`;
    names.add(nm);
    materials.push({ ...m, name: nm });
    keys.set(k, materials.length - 1);
    return materials.length - 1;
  };
  // 3. the source tiles, clipped and moved into place
  const srcCache = new Map();
  const srcOf = (land) => {
    let src = srcCache.get(land);
    if (!src) {
      const L = source(land);
      const sm = splitCards(modelMesh(L.model), treeMetrics);
      const srcPlates = landPlanes(L);
      const map = sm.materials.map((m) => addMat(m));
      const srcIsCardTex = sm.materials.map((m) => /tree|grass|flower/i.test(m?.tex || ''));
      const srcIsTreeTex = sm.materials.map((m) => /tree/i.test(m?.tex || ''));
      const polysByTile = new Array(1024);
      const platesByTile = new Array(1024);
      for (let i = 0; i < sm.polys.length; i++) {
        const p = sm.polys[i];
        if (p.card === undefined) p.card = srcIsCardTex[p.mat] && !isFlat(p.v);
        if (p.card) {
          const [rx, rz] = cardRoot(p.v, srcIsTreeTex[p.mat], p.treePeriod);
          const sx = Math.floor((rx + H) / T), sz = Math.floor((rz + H) / T);
          if (sx >= 0 && sx < 32 && sz >= 0 && sz < 32) {
            const idx = sz * 32 + sx;
            (polysByTile[idx] ||= []).push(p);
          }
          continue;
        }
        const [bx0, bz0, bx1, bz1] = bbox(p.v);
        const tx0 = Math.max(0, Math.floor((bx0 + H) / T));
        const tx1 = Math.min(31, Math.max(Math.floor((bx0 + H) / T), Math.ceil((bx1 + H) / T) - 1));
        const tz0 = Math.max(0, Math.floor((bz0 + H) / T));
        const tz1 = Math.min(31, Math.max(Math.floor((bz0 + H) / T), Math.ceil((bz1 + H) / T) - 1));
        for (let sz = tz0; sz <= tz1; sz++) {
          const sz0 = -H + T * sz;
          if (!overlaps(bz0, bz1, sz0, sz0 + T)) continue;
          const row = sz * 32;
          for (let sx = tx0; sx <= tx1; sx++) {
            const sx0 = -H + T * sx;
            if (!overlaps(bx0, bx1, sx0, sx0 + T)) continue;
            (polysByTile[row + sx] ||= []).push(p);
          }
        }
      }
      for (let i = 0; i < srcPlates.length; i++) {
        const pl = srcPlates[i];
        if (pl.x1 - pl.x0 <= 1e-3 || pl.z1 - pl.z0 <= 1e-3) continue;
        const tx0 = Math.max(0, Math.floor((pl.x0 + H) / T));
        const tx1 = Math.min(31, Math.ceil((pl.x1 + H) / T) - 1);
        const tz0 = Math.max(0, Math.floor((pl.z0 + H) / T));
        const tz1 = Math.min(31, Math.ceil((pl.z1 + H) / T) - 1);
        for (let sz = tz0; sz <= tz1; sz++) {
          const row = sz * 32;
          for (let sx = tx0; sx <= tx1; sx++) {
            (platesByTile[row + sx] ||= []).push(pl);
          }
        }
      }
      src = { L, mesh: sm, plates: srcPlates, map, srcIsTreeTex, polysByTile, platesByTile, tileCache: new Array(1024) };
      srcCache.set(land, src);
    }
    return src;
  };
  for (let pi = 0; pi < paints.length; pi++) {
    const pt = paints[pi];
    if (pt.eraseOnly) continue;
    // a void tile keeps the cut: no ground, and blocked. A black floor at ground level: what a neighbour draws below
    // the ground (a pond's bed, a sunken bank) stays behind it, so the void is black up to its edge
    if (pt.voidTile) {
      perm[pt.tz * 32 + pt.tx] = 0x8000;
      const [x0, z0, x1, z1] = rect(pt.tx, pt.tz), mat = addMat(VOID_MATERIAL);
      polys.push({ mat, n: null, c: 0, v: [[x0, z0], [x0, z1], [x1, z1], [x1, z0]].map(([x, z]) => ({ x, y: 0, z, s: 0, t: 0, c: 0 })) });
      continue;
    }
    const src = srcOf(pt.land);
    const [sx0, sz0, sx1, sz1] = rect(pt.sx, pt.sz);
    // plate: model units added to the height plates only (a thing on a table stands on the table top)
    const dx = T * (pt.tx - pt.sx), dz = T * (pt.tz - pt.sz), dy = pt.dy || 0, dyPlate = dy + (pt.plate || 0);
    // rampX, rampZ: slopes in model units per unit along x and z, through the tile's centre
    const grade = pt.rampX || 0, gradeZ = pt.rampZ || 0, cx = -H + T * pt.tx + T / 2, cz = -H + T * pt.tz + T / 2;
    const uvDx = pt.uv ? dx : 0, uvDz = pt.uv ? dz : 0;
    let cached;
    if (pt.sx >= 0 && pt.sx < 32 && pt.sz >= 0 && pt.sz < 32) {
      const cellIdx = pt.sz * 32 + pt.sx;
      cached = src.tileCache[cellIdx];
      if (!cached) {
        const clippedPolys = [];
        const cellPolys = src.polysByTile[cellIdx];
        if (cellPolys) {
          for (let i = 0; i < cellPolys.length; i++) {
            const p = cellPolys[i];
            const v = p.card ? p.v : clipRect(p.v, sx0, sz0, sx1, sz1);
            if (v) clippedPolys.push({ p, mat: src.map[p.mat], v });
          }
        }
        const clippedPlates = [];
        const cellPlates = src.platesByTile[cellIdx];
        if (cellPlates) {
          for (let i = 0; i < cellPlates.length; i++) {
            const c = clipPlate(cellPlates[i], sx0, sz0, sx1, sz1);
            if (c) clippedPlates.push(c);
          }
        }
        cached = { polys: clippedPolys, plates: clippedPlates };
        src.tileCache[cellIdx] = cached;
      }
    } else {
      const clippedPolys = [];
      for (const p of src.mesh.polys) {
        if (p.card) {
          if (inRect(cardRoot(p.v, src.srcIsTreeTex[p.mat], p.treePeriod), sx0, sz0, sx1, sz1)) {
            clippedPolys.push({ p, mat: src.map[p.mat], v: p.v });
          }
          continue;
        }
        const [bx0, bz0, bx1, bz1] = bbox(p.v);
        if (!overlaps(bx0, bx1, sx0, sx1) || !overlaps(bz0, bz1, sz0, sz1)) continue;
        const v = clipRect(p.v, sx0, sz0, sx1, sz1);
        if (v) clippedPolys.push({ p, mat: src.map[p.mat], v });
      }
      const clippedPlates = [];
      for (const pl of src.plates) {
        const c = clipPlate(pl, sx0, sz0, sx1, sz1);
        if (c) clippedPlates.push(c);
      }
      cached = { polys: clippedPolys, plates: clippedPlates };
    }
    for (let i = 0; i < cached.polys.length; i++) {
      const { p, mat, v } = cached.polys[i];
      const nv = new Array(v.length);
      for (let k = 0; k < v.length; k++) {
        const q = v[k];
        const qx = q.x + dx, qz = q.z + dz;
        nv[k] = q.c === undefined
          ? { x: qx, y: q.y + dy + grade * (qx - cx) + gradeZ * (qz - cz), z: qz, s: q.s + uvDx, t: q.t + uvDz }
          : { x: qx, y: q.y + dy + grade * (qx - cx) + gradeZ * (qz - cz), z: qz, s: q.s + uvDx, t: q.t + uvDz, c: q.c };
      }
      polys.push({ ...p, mat, v: nv });
    }
    for (let i = 0; i < cached.plates.length; i++) {
      const c = cached.plates[i];
      const n0 = c.n[0] - c.n[1] * grade, n1 = c.n[1], n2 = c.n[2] - c.n[1] * gradeZ;
      const norm = Math.hypot(n0, n1, n2);
      const d = c.d - (c.n[0] * dx + c.n[1] * dyPlate + c.n[2] * dz) + c.n[1] * (grade * cx + gradeZ * cz);
      plates.push({ x0: c.x0 + dx, z0: c.z0 + dz, x1: c.x1 + dx, z1: c.z1 + dz, n: [n0 / norm, n1 / norm, n2 / norm], d: d / norm });
    }
    perm[pt.tz * 32 + pt.tx] = src.L.perm[pt.sz * 32 + pt.sx];
  }
  // the map's outer sides (edges: settings.edgeCrop): cut what reaches past them, and skirt the open ones
  if (edges) {
    polys = cropPolys(polys, materials, edges);
    polys.push(...skirtPolys(polys, materials, edges, () => addMat(VOID_MATERIAL)));
  }
  const out = orderForAnimation({ materials, polys: mergeGroundQuads(polys), posScale: mesh.posScale }, animNames);
  return { ...withLandPlanes(base, plates), model: composeTerrain(base.model, out.materials, out.polys, name, mesh.posScale), perm };
}

// ------------------------------------------------------------- NSBMD writer
const align4 = (n) => (n + 3) & ~3;

// NNS dictionary (Patricia tree); entries of 4 bytes
function dict(names, datas) {
  const key = (s) => { const b = te.encode(s); let k = 0n; for (let i = b.length - 1; i >= 0; i--) k = (k << 8n) | BigInt(b[i]); return k; };
  const bit = (k, i) => Number((k >> BigInt(i)) & 1n);
  const n = names.length;
  const nodes = [[127, 0, 0, 0, 0n]];
  names.forEach((nm, ix) => {
    const k = key(nm);
    let p = 0, x = nodes[0][1];
    while (nodes[p][0] > nodes[x][0]) { p = x; x = bit(k, nodes[x][0]) ? nodes[x][2] : nodes[x][1]; }
    const diff = k ^ nodes[x][4];
    if (diff === 0n) throw new Error(`duplicate name ${nm}`);
    const i = diff.toString(2).length - 1;
    p = 0; x = nodes[0][1];
    while (nodes[p][0] > nodes[x][0] && nodes[x][0] > i) { p = x; x = bit(k, nodes[x][0]) ? nodes[x][2] : nodes[x][1]; }
    const t = nodes.length;
    nodes.push(bit(k, i) ? [i, x, t, ix, k] : [i, t, x, ix, k]);
    if (p === 0 || !bit(k, nodes[p][0])) nodes[p][1] = t; else nodes[p][2] = t;
  });
  const ofsEntry = 8 + 4 * (n + 1);
  const size = ofsEntry + 4 + 4 * n + 16 * n;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  out[0] = 0; out[1] = n; dv.setUint16(2, size, true); dv.setUint16(4, 8, true); dv.setUint16(6, ofsEntry, true);
  nodes.forEach(([rb, l, r, e], k) => { out[8 + 4 * k] = rb; out[9 + 4 * k] = l; out[10 + 4 * k] = r; out[11 + 4 * k] = e; });
  dv.setUint16(ofsEntry, 4, true); dv.setUint16(ofsEntry + 2, 4 + 4 * n, true);
  datas.forEach((d, k) => out.set(d, ofsEntry + 4 + 4 * k));
  names.forEach((nm, k) => out.set(te.encode(nm), ofsEntry + 4 + 4 * n + 16 * k));
  return out;
}
const u32b = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); return b; };
const cat = (parts) => { const n = parts.reduce((a, p) => a + p.length, 0); const o = new Uint8Array(n); let at = 0; for (const p of parts) { o.set(p, at); at += p.length; } return o; };

function shapeDL(polys, scale) {
  const w = [];   // words: packed commands then params
  let cmds = [], params = [];
  const flush = () => { if (!cmds.length) return; while (cmds.length < 4) cmds.push(0); w.push(cmds[0] | (cmds[1] << 8) | (cmds[2] << 16) | (cmds[3] << 24), ...params); cmds = []; params = []; };
  const add = (c, ...p) => { cmds.push(c); params.push(...p); if (cmds.length === 4) flush(); };
  const s16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v))) & 0xFFFF;
  const emitGroup = (group, prim) => {
    if (!group.length) return;
    add(0x40, prim);
    let lastN = null, lastC = null, last = null;
    for (const p of group) {
      // a lit polygon gets its normal; an interior polygon (no normal) gets the color of each vertex
      const lit = p.n != null || p.c == null;
      if (lit && (p.n ?? 0) !== lastN) { add(0x21, p.n ?? 0); lastN = p.n ?? 0; lastC = null; }
      for (const q of p.v) {
        const color = lit ? null : q.c ?? p.c;
        if (color !== null && color !== lastC) { add(0x20, color); lastC = color; lastN = null; }
        add(0x22, s16(q.s * 16) | (s16(q.t * 16) << 16));
        const v = [q.x, q.y, q.z].map((c) => s16((c / scale) * 4096));
        if (last && v[2] === last[2]) add(0x25, v[0] | (v[1] << 16));
        else if (last && v[1] === last[1]) add(0x26, v[0] | (v[2] << 16));
        else if (last && v[0] === last[0]) add(0x27, v[1] | (v[2] << 16));
        else add(0x23, v[0] | (v[1] << 16), v[2]);
        last = v;
      }
    }
    add(0x41);
  };
  const quads = [], tris = [];
  for (const p of polys) {
    if (p.v.length === 4) quads.push(p);
    else if (p.v.length === 3) tris.push(p);
    else for (let i = 1; i + 1 < p.v.length; i++) tris.push({ ...p, v: [p.v[0], p.v[i], p.v[i + 1]] }); // fan
  }
  emitGroup(quads, 1);
  emitGroup(tris, 0);
  flush();
  const out = new Uint8Array(4 * w.length);
  const dv = new DataView(out.buffer);
  w.forEach((x, i) => dv.setUint32(4 * i, x >>> 0, true));
  return { dl: out, nq: quads.length, nt: tris.length };
}

// opts.all: keep every material in its place, also the unused ones (the area's texture
// animation finds the water materials by their index, see orderForAnimation)
export function writeBmd(materials, polys, modelName, posScale = 64, opts = {}) {
  const used = opts.all ? materials.map((_, i) => i) : [...new Set(polys.map((p) => p.mat))].sort((a, b) => a - b);
  const mats = used.map((i) => materials[i]);
  // one shape per material that has polygons; draws pair a material with its shape
  const draws = [], shapes = [];
  used.forEach((i, k) => {
    const ps = polys.filter((p) => p.mat === i);
    if (!ps.length) return;
    draws.push([k, shapes.length]);
    shapes.push(shapeDL(ps, posScale));
  });
  const nmat = mats.length;
  // SBC: node 0, pos scale, MAT m / SHP s, pos scale back (as webport/mods/nitro.py)
  const sbcBytes = [0x26, 0, 0, 0, 0, 0x02, 0, 1, 0x0B];
  for (const [m, sh] of draws) sbcBytes.push(0x04, m, 0x05, sh);
  sbcBytes.push(0x2B, 0x01);
  while (sbcBytes.length % 4) sbcBytes.push(0);
  const sbc = Uint8Array.from(sbcBytes);
  const nd0 = dict(['root'], [u32b(0)]);
  const nodeBlk = cat([dict(['root'], [u32b(nd0.length)]), Uint8Array.from([0x07, 0xF8, 0x00, 0x10])]);
  // materials: dicts of materials, texture -> materials, palette -> materials; index lists; data
  const texMap = new Map(), plMap = new Map();
  mats.forEach((m, i) => { if (m.tex) { if (!texMap.has(m.tex)) texMap.set(m.tex, []); texMap.get(m.tex).push(i); } if (m.pltt) { if (!plMap.has(m.pltt)) plMap.set(m.pltt, []); plMap.get(m.pltt).push(i); } });
  const zero = (n) => new Array(n).fill(new Uint8Array(4));
  const matDictLen = dict(mats.map((m) => m.name), zero(nmat)).length;
  const texNames = [...texMap.keys()], plNames = [...plMap.keys()];
  const texDictLen = texNames.length ? dict(texNames, zero(texNames.length)).length : 0;
  const plDictLen = plNames.length ? dict(plNames, zero(plNames.length)).length : 0;
  const ofsTexDict = 4 + matDictLen, ofsPlDict = ofsTexDict + texDictLen, listsOfs = ofsPlDict + plDictLen;
  const lists = [];
  const listEntry = (arr) => { const e = new Uint8Array(4); const dv = new DataView(e.buffer); dv.setUint16(0, listsOfs + lists.length, true); e[2] = arr.length; lists.push(...arr); return e; };
  const texEntries = texNames.map((n) => listEntry(texMap.get(n)));
  const plEntries = plNames.map((n) => listEntry(plMap.get(n)));
  while (lists.length % 4) lists.push(0);
  let matsOfs = listsOfs + lists.length;
  const matEntries = [];
  const matData = [];
  for (const m of mats) { matEntries.push(u32b(matsOfs)); matData.push(m.raw); matsOfs += align4(m.raw.length); }
  const head = new Uint8Array(4); new DataView(head.buffer).setUint16(0, ofsTexDict, true); new DataView(head.buffer).setUint16(2, ofsPlDict, true);
  const matBlk = cat([head, dict(mats.map((m) => m.name), matEntries), texNames.length ? dict(texNames, texEntries) : new Uint8Array(0),
    plNames.length ? dict(plNames, plEntries) : new Uint8Array(0), Uint8Array.from(lists), ...matData.map((d) => { const o = new Uint8Array(align4(d.length)); o.set(d); return o; })]);
  // shapes
  const shpNames = shapes.map((_, i) => `polygon${i}`);
  const shpDictLen = dict(shpNames, zero(shapes.length)).length;
  const dataOfs = shpDictLen, dlOfs = dataOfs + 16 * shapes.length;
  const shpEntries = [], shpData = new Uint8Array(16 * shapes.length), dls = [];
  const sv = new DataView(shpData.buffer);
  let dlAt = 0;
  shapes.forEach((s, i) => {
    const here = dataOfs + 16 * i;
    shpEntries.push(u32b(here));
    sv.setUint16(16 * i + 2, 16, true); sv.setUint32(16 * i + 4, 0x5, true);
    sv.setUint32(16 * i + 8, dlOfs + dlAt - here, true); sv.setUint32(16 * i + 12, s.dl.length, true);
    dls.push(s.dl); dlAt += align4(s.dl.length);
  });
  const shpBlk = cat([dict(shpNames, shpEntries), shpData, ...dls]);
  // info and bounds
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of polys) for (const q of p.v) { [q.x, q.y, q.z].forEach((v, k) => { if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }); }
  if (!polys.length) { lo = [0, 0, 0]; hi = [1, 1, 1]; }
  const nq = shapes.reduce((a, s) => a + s.nq, 0), nt = shapes.reduce((a, s) => a + s.nt, 0);
  const extent = Math.max(1, ...lo.map(Math.abs), ...hi.map(Math.abs), ...hi.map((v, k) => v - lo[k]));
  const boxScale = 2 ** Math.max(0, Math.ceil(Math.log2(extent / 7.9)));
  const info = new Uint8Array(0x28);
  const iv = new DataView(info.buffer);
  info.set([0, 0, 0, 1, nmat, shapes.length, 1, 0]);
  iv.setInt32(8, Math.round(posScale * 4096), true); iv.setInt32(12, Math.round(4096 / posScale), true);
  iv.setUint16(16, Math.min(0xFFFF, 4 * nq + 3 * nt), true); iv.setUint16(18, nq + nt, true); iv.setUint16(20, nt, true); iv.setUint16(22, nq, true);
  const b16 = (v) => Math.max(-32768, Math.min(32767, Math.round((v / boxScale) * 4096)));
  [lo[0], lo[1], lo[2], hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]].forEach((v, k) => iv.setInt16(24 + 2 * k, b16(v), true));
  iv.setInt32(36, Math.round(boxScale * 4096), true);
  // the model info is 0x28 bytes in the game (nitro.py packs 44 with the inverse box scale; the
  // node dictionary starts right after the inverse scale)
  const info2 = new Uint8Array(44); info2.set(info); new DataView(info2.buffer).setInt32(40, Math.round(4096 / boxScale), true);
  const headLen = 20 + info2.length;
  const ofsSbc = headLen + nodeBlk.length, ofsMat = ofsSbc + sbc.length, ofsShp = ofsMat + matBlk.length;
  const size = ofsShp + shpBlk.length;
  const mh = new Uint8Array(20); const mv = new DataView(mh.buffer);
  [size, ofsSbc, ofsMat, ofsShp, size].forEach((v, k) => mv.setUint32(4 * k, v, true));
  const model = cat([mh, info2, nodeBlk, sbc, matBlk, shpBlk]);
  if (model.length !== size) throw new Error('internal: model size');
  const md0 = dict([modelName], [u32b(0)]);
  const mdlDict = dict([modelName], [u32b(8 + md0.length)]);
  const mdl0 = cat([te.encode('MDL0'), u32b(8 + mdlDict.length + model.length), mdlDict, model]);
  const total = 0x14 + mdl0.length;
  const hdr = new Uint8Array(0x14); const hv = new DataView(hdr.buffer);
  hdr.set(te.encode('BMD0'), 0); hv.setUint16(4, 0xFEFF, true); hv.setUint16(6, 2, true); hv.setUint32(8, total, true);
  hv.setUint16(12, 0x10, true); hv.setUint16(14, 1, true); hv.setUint32(16, 0x14, true);
  return cat([hdr, mdl0]);
}

export { readDict };

// Move a whole source block vertically; collision and texture coordinates stay intact.
export function offsetLand(L, dy) {
  if (!dy) return L;
  const m = modelMesh(L.model);
  const polys = m.polys.map(p => ({ ...p, v: p.v.map(v => ({ ...v, y: v.y + dy })) }));
  const plates = landPlanes(L).map(p => ({ ...p, d: p.d - p.n[1] * dy }));
  return { ...withLandPlanes(L, plates), model: composeTerrain(L.model, m.materials, polys, 'levelmap', m.posScale) };
}

// An authored map may reuse a common original texture theme. Geometry and UVs stay intact.
export function aliasGroundTextures(bytes, aliases) {
  if (!aliases || !Object.keys(aliases).length) return bytes;
  const mesh = modelMesh(bytes);
  let changed = false;
  const materials = mesh.materials.map(m => {
    const alias = aliases[m.tex];
    if (!alias) return m;
    changed = true;
    return { ...m, tex: alias.texture, pltt: alias.palette };
  });
  return changed ? composeTerrain(bytes, materials, mesh.polys, mesh.name, mesh.posScale) : bytes;
}

// A continuous base beneath an authored map prevents holes under forest cards.
// It does not change height plates or collision; paths must still supply those.
export function underlayLand(L, floor, height, margin = null) {
  const mesh = modelMesh(L.model), base = modelMesh(floor.model);
  let flat = base.polys.filter(p => isFlat(p.v));
  if (margin) flat = flat.map(p => ({ ...p, v: clipRect(p.v, -256, -256, 256, 256) })).filter(p => p.v?.length >= 3);
  if (!flat.length) throw new Error('The visual floor has no flat surface.');
  const y = Math.min(...flat.flatMap(p => p.v.map(v => v.y)));
  const start = mesh.materials.length;
  const materials = [...mesh.materials, ...base.materials.map((m, i) => ({ ...m, name: `base_${start+i}` }))];
  const polys = [...mesh.polys];
  // Repeat whole source blocks so a wide sea border keeps its texture scale.
  // It is visual only: collision and native height plates remain unchanged.
  const [west, north, east, south] = margin || [0, 0, 0, 0];
  for (let z = -north; z <= south; z++) for (let x = -west; x <= east; x++) {
    polys.push(...flat.map(p => ({ ...p, mat: p.mat + start,
      v: p.v.map(v => ({ ...v, x: v.x + x * 512, y: v.y - y + height, z: v.z + z * 512 })) })));
  }
  const reach = Math.max(...polys.flatMap(p => p.v.flatMap(v => [Math.abs(v.x), Math.abs(v.y), Math.abs(v.z)])));
  const scale = Math.max(mesh.posScale, 2 ** Math.ceil(Math.log2(Math.max(1, reach / 7.9))));
  return { ...L, model: composeTerrain(L.model, materials, polys, mesh.name, scale) };
}

// Match the native tree renderer's texture-tip period and centre.
const treeMetricCache=new WeakMap();
export function treeTextureMetric(set, tex) {
  let cache=treeMetricCache.get(set);if(!cache)treeMetricCache.set(set,cache=new Map());
  if(cache.has(tex.name))return cache.get(tex.name);
  const bpp=({1:8,2:2,3:4,4:8,6:8})[tex.fmt],fallback={phase:-1,period:32};
  if(!bpp||tex.w>128)return fallback;
  const {data}=textureParts(set,tex),top=[];
  for(let x=0;x<tex.w;x++){
    let y=0;for(;y<tex.h;y++){const i=(y*tex.w+x)*bpp,t=(data[i>>3]>>(i%8))&((1<<bpp)-1);if(tex.fmt===1?t>>5:tex.fmt===6?t>>3:t)break;}top.push(y);
  }
  const best=Math.min(...top);if(!best||best===tex.h){cache.set(tex.name,fallback);return fallback;}
  let period=32;while(period<tex.w&&!top.every((v,x)=>v===top[(x+period)%tex.w]))period*=2;
  let start=0;while(start<tex.w&&top[start]===best)start++;
  for(let k=0;k<tex.w;k++){const x=(start+k)%tex.w;if(top[x]!==best)continue;let n=0;while(n<tex.w&&top[(x+n)%tex.w]===best)n++;const metric={period,phase:(x+n/2)%period};cache.set(tex.name,metric);return metric;}
  return fallback;
}

// Vertical faces between painted height planes. Continuous slopes add no faces;
// a level lot beside a slope gets only the exposed part of its retaining wall.
export function retainingWallFaces(doc) {
  const tiles = doc.tiles;
  const out = new Map();
  if (!tiles) return out;
  const W = doc.width * 32, H = doc.height * 32;
  const grid = new Array(W * H);
  const validTiles = [];
  for (const key in tiles) {
    const t = tiles[key];
    if (!t || !Number.isFinite(t.height)) continue;
    const ci = key.indexOf(',');
    const x = +key.slice(0, ci), z = +key.slice(ci + 1);
    if (x >= 0 && z >= 0 && x < W && z < H) {
      grid[z * W + x] = t;
      validTiles.push(x, z, t);
    }
  }
  let underpasses = null;
  if (doc.coastLayers?.length) {
    underpasses = new Uint8Array(W * H);
    for (let i = 0; i < doc.coastLayers.length; i++) {
      const c = doc.coastLayers[i];
      if (c.x >= 0 && c.z >= 0 && c.x < W && c.z < H) underpasses[c.z * W + c.x] = 1;
    }
  }
  // marked: only the edges of tiles marked `wall` (a kerb, a raised planter) get a face; other steps keep their own
  const marked = !!doc.settings?.retainingWalls?.marked;
  const smoothSF = !!doc.settings?.smoothSFGrass;
  const DIRS = [
    [-1, 0, 0, 1, 0, 0],
    [1, 0, 1, 0, 1, 1],
    [0, -1, 0, 0, 1, 0],
    [0, 1, 1, 1, 0, 1],
  ];
  for (let idx = 0; idx < validTiles.length; idx += 3) {
    const x = validTiles[idx], z = validTiles[idx + 1], t = validTiles[idx + 2];
    const tIdx = z * W + x;
    const tHeight = t.height, tRx = t.rampX || 0, tRz = t.rampZ || 0;
    const tUnder794 = underpasses !== null && underpasses[tIdx] === 1 && t.land === 794;
    const tSmooth = smoothSF && (t.land === 208 || (t.land === 861 && t.sx === 6));
    const bx = x >> 5, bz = z >> 5;
    const blockIdx = bz * doc.width + bx;
    const offX = bx * 512 + 256, offZ = bz * 512 + 256;
    const tcx = (x + 0.5) * 16, tcz = (z + 0.5) * 16;
    for (let dir = 0; dir < 4; dir++) {
      const dd = DIRS[dir];
      const nx = x + dd[0], nz = z + dd[1];
      if (nx < 0 || nz < 0 || nx >= W || nz >= H) continue;
      const nIdx = nz * W + nx;
      const n = grid[nIdx];
      if (!n) continue;
      // A bridge deck above a second floor has open sides, not a terrain
      // retaining wall down to the beach. The bridge model owns its supports.
      if (tUnder794 || (underpasses !== null && underpasses[nIdx] === 1 && n.land === 794)) continue;
      if (marked && !t.wall && !n.wall) continue;
      const ax = x + dd[2], az = z + dd[3], bx2 = x + dd[4], bz2 = z + dd[5];
      const awx = ax * 16, awz = az * 16, bwx = bx2 * 16, bwz = bz2 * 16;
      const ncx = (nx + 0.5) * 16, ncz = (nz + 0.5) * 16;
      const top0 = tHeight + tRx * (awx - tcx) + tRz * (awz - tcz);
      const top1 = tHeight + tRx * (bwx - tcx) + tRz * (bwz - tcz);
      const nHeight = n.height, nRx = n.rampX || 0, nRz = n.rampZ || 0;
      const bot0 = nHeight + nRx * (awx - ncx) + nRz * (awz - ncz);
      const bot1 = nHeight + nRx * (bwx - ncx) + nRz * (bwz - ncz);
      const d0 = top0 - bot0, d1 = top1 - bot1;
      if (d0 < 0.01 && d1 < 0.01) continue;
      if (tSmooth && (n.land === 208 || (n.land === 861 && n.sx === 6)) && Math.abs(d0) <= 8.1 && Math.abs(d1) <= 8.1) continue;
      const cut = d0 / (d0 - d1), start = d0 < 0 ? cut : 0, end = d1 < 0 ? cut : 1;
      const sx0 = (ax + (bx2 - ax) * start) * 16 - offX, sz0 = (az + (bz2 - az) * start) * 16 - offZ;
      const sx1 = (ax + (bx2 - ax) * end) * 16 - offX, sz1 = (az + (bz2 - az) * end) * 16 - offZ;
      const ty0 = top0 + (top1 - top0) * start, ty1 = top0 + (top1 - top0) * end;
      const by0 = bot0 + (bot1 - bot0) * start, by1 = bot0 + (bot1 - bot0) * end;
      const s0 = start * 16, s1 = end * 16;
      let list = out.get(blockIdx);
      if (!list) { list = []; out.set(blockIdx, list); }
      list.push({
        mat: 0, n: null, c: 0x7fff,
        coast: !!t.coastal || !!n.coastal || (t.perm & 255) === 16 || (n.perm & 255) === 16,
        v: [
          { x: sx0, z: sz0, y: ty0, s: s0, t: -ty0 },
          { x: sx1, z: sz1, y: ty1, s: s1, t: -ty1 },
          { x: sx1, z: sz1, y: by1, s: s1, t: -by1 },
          { x: sx0, z: sz0, y: by0, s: s0, t: -by0 },
        ],
      });
    }
  }
  return out;
}
