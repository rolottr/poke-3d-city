// nitro.mjs - read NNS G3D data: models (NSBMD/MDL0), texture sets (BTX0/TEX0)
// and the GX display lists of the shapes.
//
// The map editor uses it for thumbnails and the overview map (render.mjs), and to
// cut and join land models (terrain.mjs). Coordinates stay in model units times the
// model's position scale, the same world units as the field (16 = one tile).

const td0 = new TextDecoder();
const str = (b) => td0.decode(b.buffer instanceof ArrayBuffer ? b : b.slice()).replace(/\0.*$/s, '');

function view(b) { return new DataView(b.buffer, b.byteOffset, b.byteLength); }

// NNS resource dictionary (Patricia tree header + entries + names)
export function readDict(b, off) {
  const dv = view(b);
  const n = b[off + 1];
  const ofsEntry = dv.getUint16(off + 6, true);
  const sizeUnit = dv.getUint16(off + ofsEntry, true);
  const ofsName = dv.getUint16(off + ofsEntry + 2, true);
  const out = [];
  for (let k = 0; k < n; k++) {
    const e = off + ofsEntry + 4 + sizeUnit * k;
    out.push({ name: str(b.subarray(off + ofsEntry + ofsName + 16 * k, off + ofsEntry + ofsName + 16 * k + 16)), at: e, data: b.subarray(e, e + sizeUnit) });
  }
  return out;
}

// blocks of a G3D file (BMD0, BTX0, BCA0...): { magic: offset }
function blocks(b) {
  const dv = view(b);
  const n = dv.getUint16(14, true);
  const out = {};
  for (let i = 0; i < n; i++) {
    const o = dv.getUint32(16 + 4 * i, true);
    out[str(b.subarray(o, o + 4))] = o;
  }
  return out;
}

// ------------------------------------------------------------------- textures
// TEX0 block -> { textures: [{name, param, extra, ...}], palettes: [{name, offset, four}], raw }
export function parseTex0(b, t0) {
  const dv = view(b);
  const ofsDict = dv.getUint16(t0 + 14, true), ofsTex = dv.getUint32(t0 + 20, true);
  const ofs4 = dv.getUint32(t0 + 36, true), ofs4i = dv.getUint32(t0 + 40, true);
  const ofsDictP = dv.getUint16(t0 + 52, true), ofsP = dv.getUint32(t0 + 56, true);
  const sizeP = dv.getUint16(t0 + 48, true) << 3;
  const textures = readDict(b, t0 + ofsDict).map((e) => {
    const ed = view(e.data);
    const param = ed.getUint32(0, true), extra = ed.getUint32(4, true);
    return {
      name: e.name, param, extra,
      fmt: (param >> 26) & 7, w: 8 << ((param >> 20) & 7), h: 8 << ((param >> 23) & 7),
      color0: (param >> 29) & 1, offset: (param & 0xFFFF) << 3,
    };
  });
  const palettes = readDict(b, t0 + ofsDictP).map((e) => {
    const ed = view(e.data);
    return { name: e.name, offset: ed.getUint16(0, true) << 3, four: ed.getUint16(2, true) !== 0 };
  });
  return {
    textures, palettes,
    texData: b.subarray(t0 + ofsTex, t0 + ofs4),
    tex4Data: b.subarray(t0 + ofs4, t0 + ofs4i),
    tex4Idx: b.subarray(t0 + ofs4i, t0 + ofsP),
    plttData: b.subarray(t0 + ofsP, t0 + ofsP + sizeP),
  };
}

export function parseBtx(b) {
  if (!b || b.length < 0x20 || str(b.subarray(0, 4)) !== 'BTX0') return null;
  const bl = blocks(b);
  return bl.TEX0 !== undefined ? parseTex0(b, bl.TEX0) : null;
}

const rgb555 = (c) => [((c & 31) * 255 / 31) | 0, (((c >> 5) & 31) * 255 / 31) | 0, (((c >> 10) & 31) * 255 / 31) | 0];

// texture + palette -> RGBA8888 (w*h*4)
export function decodeTexture(tex, set, pal) {
  const { w, h, fmt } = tex;
  const out = new Uint8ClampedArray(w * h * 4);
  const pd = set.plttData;
  const pv = view(pd);
  const color = (i) => {
    const o = (pal ? pal.offset : 0) + 2 * i;
    return o + 1 < pd.length ? pv.getUint16(o, true) : 0;
  };
  const put = (i, c, a) => { const [r, g, bb] = rgb555(c); out[4 * i] = r; out[4 * i + 1] = g; out[4 * i + 2] = bb; out[4 * i + 3] = a; };
  const td = set.texData;
  const base = tex.offset;
  if (fmt === 5) {
    // 4x4 compressed: 32-bit blocks in tex4Data, 16-bit index words in tex4Idx
    const d = set.tex4Data, ix = set.tex4Idx;
    const off = tex.offset; // in tex4Data
    const iv = view(ix), dv = view(d);
    const bw = w / 4;
    for (let by = 0; by < h / 4; by++) for (let bx = 0; bx < bw; bx++) {
      const blk = by * bw + bx;
      const bits = dv.getUint32(off + 4 * blk, true);
      const iw = iv.getUint16((off >> 1) + 2 * blk, true);
      const pofs = (iw & 0x3FFF) * 2, mode = iw >> 14;
      const c = [color(pofs), color(pofs + 1), color(pofs + 2), color(pofs + 3)];
      const mix = (a, bq, wa, wb) => {
        const A = rgb555(a), B = rgb555(bq);
        return [0, 1, 2].map((k) => ((A[k] * wa + B[k] * wb) / (wa + wb)) | 0);
      };
      for (let py = 0; py < 4; py++) for (let px = 0; px < 4; px++) {
        const v = (bits >> (2 * (py * 4 + px))) & 3;
        const i = (by * 4 + py) * w + bx * 4 + px;
        let rgb = null, a = 255;
        if (v < 2) rgb = rgb555(c[v]);
        else if (mode === 0) { if (v === 2) rgb = rgb555(c[2]); else a = 0; }
        else if (mode === 1) { if (v === 2) rgb = mix(c[0], c[1], 1, 1); else a = 0; }
        else if (mode === 2) rgb = rgb555(c[v]);
        else rgb = v === 2 ? mix(c[0], c[1], 5, 3) : mix(c[0], c[1], 3, 5);
        if (rgb) { out[4 * i] = rgb[0]; out[4 * i + 1] = rgb[1]; out[4 * i + 2] = rgb[2]; }
        out[4 * i + 3] = a;
      }
    }
    return out;
  }
  for (let i = 0; i < w * h; i++) {
    let idx, a = 255;
    switch (fmt) {
      case 1: { const v = td[base + i]; idx = v & 31; a = (((v >> 5) * 4 + ((v >> 5) >> 1)) * 255 / 31) | 0; break; }
      case 2: idx = (td[base + (i >> 2)] >> (2 * (i & 3))) & 3; if (tex.color0 && idx === 0) a = 0; break;
      case 3: idx = (td[base + (i >> 1)] >> (4 * (i & 1))) & 15; if (tex.color0 && idx === 0) a = 0; break;
      case 4: idx = td[base + i]; if (tex.color0 && idx === 0) a = 0; break;
      case 6: { const v = td[base + i]; idx = v & 7; a = ((v >> 3) * 255 / 31) | 0; break; }
      case 7: { const c = td[base + 2 * i] | (td[base + 2 * i + 1] << 8); put(i, c, c & 0x8000 ? 255 : 0); continue; }
      default: idx = 0; a = 0;
    }
    put(i, color(idx), a);
  }
  return out;
}

// --------------------------------------------------------------------- models
// NSBMD -> { name, info, materials, shapes, sbc, texToMat, plttToMat, tex0 } (first model)
export function parseBmd(b) {
  if (!b || b.length < 0x20 || str(b.subarray(0, 4)) !== 'BMD0') return null;
  const bl = blocks(b);
  const dv = view(b);
  const m0 = bl.MDL0;
  const models = readDict(b, m0 + 8);
  const mo = m0 + view(models[0].data).getUint32(0, true);
  const sbcOfs = mo + dv.getUint32(mo + 4, true), matOfs = mo + dv.getUint32(mo + 8, true), shpOfs = mo + dv.getUint32(mo + 12, true);
  const io = mo + 20;
  const fx = (o) => dv.getInt32(o, true) / 4096, fx16 = (o) => dv.getInt16(o, true) / 4096;
  const info = {
    sbcType: b[io], scalingRule: b[io + 1], texMtxMode: b[io + 2], numNode: b[io + 3], numMat: b[io + 4], numShp: b[io + 5],
    posScale: fx(io + 8), invPosScale: fx(io + 12),
    numVertex: dv.getUint16(io + 16, true), numPolygon: dv.getUint16(io + 18, true),
    numTriangle: dv.getUint16(io + 20, true), numQuad: dv.getUint16(io + 22, true),
    box: { x: fx16(io + 24), y: fx16(io + 26), z: fx16(io + 28), w: fx16(io + 30), h: fx16(io + 32), d: fx16(io + 34), scale: fx(io + 36) },
  };
  // materials
  const ofsTexDict = dv.getUint16(matOfs, true), ofsPlttDict = dv.getUint16(matOfs + 2, true);
  const matDict = readDict(b, matOfs + 4);
  const materials = matDict.map((e) => {
    const o = matOfs + view(e.data).getUint32(0, true);
    return {
      name: e.name, at: o, size: dv.getUint16(o + 2, true),
      diffAmb: dv.getUint32(o + 4, true), specEmi: dv.getUint32(o + 8, true),
      polyAttr: dv.getUint32(o + 12, true), polyAttrMask: dv.getUint32(o + 16, true),
      texImageParam: dv.getUint32(o + 20, true), texImageParamMask: dv.getUint32(o + 24, true),
      texPlttBase: dv.getUint16(o + 28, true), flag: dv.getUint16(o + 30, true),
      origW: dv.getUint16(o + 32, true), origH: dv.getUint16(o + 34, true),
      magW: fx(o + 36), magH: fx(o + 40),
      tex: null, pltt: null,
    };
  });
  const bind = (dictOfs, key) => {
    for (const e of readDict(b, matOfs + dictOfs)) {
      const ed = view(e.data);
      const lo = matOfs + ed.getUint16(0, true), n = e.data[2];
      for (let k = 0; k < n; k++) { const mi = b[lo + k]; if (materials[mi]) materials[mi][key] = e.name; }
    }
  };
  bind(ofsTexDict, 'tex');
  bind(ofsPlttDict, 'pltt');
  const shapes = readDict(b, shpOfs).map((e) => {
    const o = shpOfs + view(e.data).getUint32(0, true);
    const ofsDL = dv.getUint32(o + 8, true), sizeDL = dv.getUint32(o + 12, true);
    return { name: e.name, at: o, flag: dv.getUint32(o + 4, true), dl: b.subarray(o + ofsDL, o + ofsDL + sizeDL) };
  });
  const sbcEnd = matOfs;
  return {
    name: models[0].name, info, materials, shapes,
    sbc: b.subarray(sbcOfs, sbcEnd), mdlAt: mo,
    tex0: bl.TEX0 !== undefined ? parseTex0(b, bl.TEX0) : null,
  };
}

// a model with some of its textures under other names ({ old: new }, 16 bytes at most): the names in its materials'
// texture dictionary change in place (the game binds a model's textures by these names), so its display lists stay as
// they are. The same bytes when no name changes.
export function renameModelTextures(b, names) {
  if (!b || b.length < 0x20 || str(b.subarray(0, 4)) !== 'BMD0') return b;
  const dv = view(b), m0 = blocks(b).MDL0, mo = m0 + view(readDict(b, m0 + 8)[0].data).getUint32(0, true);
  const matOfs = mo + dv.getUint32(mo + 8, true), dict = matOfs + dv.getUint16(matOfs, true);
  const ofsEntry = dv.getUint16(dict + 6, true), ofsName = dv.getUint16(dict + ofsEntry + 2, true);
  let out = b;
  for (let k = 0; k < b[dict + 1]; k++) {
    const at = dict + ofsEntry + ofsName + 16 * k, to = names[str(b.subarray(at, at + 16))];
    if (to === undefined) continue;
    if (out === b) out = b.slice();
    out.fill(0, at, at + 16);
    for (let i = 0; i < Math.min(to.length, 16); i++) out[at + i] = to.charCodeAt(i);
  }
  return out;
}

// SBC -> draw list [{ mat, shp, node }] (node transforms ignored: field models use node 0 = identity)
export function sbcDraws(model) {
  const s = model.sbc;
  const out = [];
  let mat = -1, node = 0;
  for (let p = 0; p < s.length;) {
    const op = s[p] & 0x1F, opt = s[p] >> 5;
    switch (op) {
      case 0x00: p += 1; break;                         // NOP
      case 0x01: return out;                            // RET
      case 0x02: node = s[p + 1]; p += 3; break;         // NODE idx, visible
      case 0x03: p += 2; break;                         // MTX idx
      case 0x04: mat = s[p + 1]; p += 2; break;          // MAT idx
      case 0x05: out.push({ mat, shp: s[p + 1], node }); p += 2; break; // SHP idx
      case 0x06: node = s[p + 1]; p += 4 + (opt & 1) + ((opt >> 1) & 1); break; // NODEDESC node, parent, flags [, dst] [, src]
      case 0x07: case 0x08: p += 2 + (opt & 1) + ((opt >> 1) & 1); break; // BB / BBY
      case 0x09: { const n = s[p + 2]; p += 3 + 3 * n; break; } // NODEMIX
      case 0x0A: p += 1; break;                         // CALLDL (rare)
      case 0x0B: p += 1; break;                         // POSSCALE
      case 0x0C: case 0x0D: p += 3; break;              // ENVMAP / PRJMAP
      default: return out;
    }
  }
  return out;
}

// GX display list -> triangles: { pos: Float32Array(x,y,z per vertex), uv, color, normal? }
// Positions are multiplied by scale (the model's posScale). uv in texels.
const PARAMS = {
  0x10: 1, 0x11: 0, 0x12: 1, 0x13: 1, 0x14: 1, 0x15: 0, 0x16: 16, 0x17: 12, 0x18: 16, 0x19: 12, 0x1A: 9, 0x1B: 3, 0x1C: 3,
  0x20: 1, 0x21: 1, 0x22: 1, 0x23: 2, 0x24: 1, 0x25: 1, 0x26: 1, 0x27: 1, 0x28: 1, 0x29: 1, 0x2A: 1, 0x2B: 1,
  0x30: 1, 0x31: 1, 0x32: 1, 0x33: 1, 0x34: 32, 0x40: 1, 0x41: 0, 0x50: 1, 0x60: 1, 0x70: 3, 0x71: 2, 0x72: 1,
};

// lit: the material has a light on (polygon attribute bits 0-3). The hardware then computes the vertex color from each
// normal command, so a color command before it has no effect: the vertex takes white (the caller lights the mesh).
export function decodeDL(dl, scale = 1, { lit = false, matrix = null } = {}) {
  const dv = view(dl);
  const pos = [], uv = [], col = [], normals = [], matrixIndices = [];
  let matrixSlot = matrix, lastMatrix = null;
  let normal = [0, 1, 0], hasNormal = false;
  let prim = 0, strip = [];
  let cur = [0, 0, 0], tc = [0, 0], color = [255, 255, 255];
  const emit = (v) => { pos.push(v.p[0] * scale, v.p[1] * scale, v.p[2] * scale); uv.push(v.t[0], v.t[1]); col.push(...v.c); normals.push(...v.n); if (matrix !== null) matrixIndices.push(v.matrix); };
  const vertex = () => {
    const v = { p: cur.slice(), t: tc.slice(), c: color.slice(), n: normal.slice(), matrix: matrixSlot };
    strip.push(v);
    const n = strip.length;
    if (prim === 0 && n === 3) { strip.forEach(emit); strip = []; }                       // triangles
    else if (prim === 1 && n === 4) { emit(strip[0]); emit(strip[1]); emit(strip[2]); emit(strip[0]); emit(strip[2]); emit(strip[3]); strip = []; } // quads
    else if (prim === 2 && n >= 3) {                                                       // triangle strip
      const k = n - 3;
      if (k & 1) { emit(strip[n - 2]); emit(strip[n - 3]); emit(strip[n - 1]); } else { emit(strip[n - 3]); emit(strip[n - 2]); emit(strip[n - 1]); }
    } else if (prim === 3 && n >= 4 && (n & 1) === 0) {                                   // quad strip
      const a = strip[n - 4], bq = strip[n - 3], c = strip[n - 1], d = strip[n - 2];
      emit(a); emit(bq); emit(c); emit(a); emit(c); emit(d);
    }
  };
  const s10 = (v) => ((v << 22) >> 22) / 64;   // 10-bit signed, 6 fraction bits
  let p = 0;
  while (p + 4 <= dl.length) {
    const cmds = [dl[p], dl[p + 1], dl[p + 2], dl[p + 3]];
    p += 4;
    for (const c of cmds) {
      const n = PARAMS[c] ?? 0;
      if (c === 0 && n === 0) continue;
      const a = [];
      for (let k = 0; k < n; k++) { a.push(p + 4 <= dl.length ? dv.getUint32(p, true) : 0); p += 4; }
      switch (c) {
        case 0x14: matrixSlot = a[0] & 31; lastMatrix = matrixSlot; break;
        case 0x40: prim = a[0] & 3; strip = []; break;
        case 0x41: strip = []; break;
        case 0x20: color = [((a[0] & 31) * 255 / 31) | 0, (((a[0] >> 5) & 31) * 255 / 31) | 0, (((a[0] >> 10) & 31) * 255 / 31) | 0]; break;
        case 0x21: normal = [(a[0] << 22 >> 22) / 512, (a[0] << 12 >> 22) / 512, (a[0] << 2 >> 22) / 512]; hasNormal = true; if (lit) color = [255, 255, 255]; break;
        case 0x22: tc = [((a[0] << 16) >> 16) / 16, (a[0] >> 16) / 16]; break;
        case 0x23: cur = [((a[0] << 16) >> 16) / 4096, (a[0] >> 16) / 4096, ((a[1] << 16) >> 16) / 4096]; vertex(); break;
        case 0x24: cur = [s10(a[0] & 0x3FF), s10((a[0] >> 10) & 0x3FF), s10((a[0] >> 20) & 0x3FF)]; vertex(); break;
        case 0x25: cur = [((a[0] << 16) >> 16) / 4096, (a[0] >> 16) / 4096, cur[2]]; vertex(); break;
        case 0x26: cur = [((a[0] << 16) >> 16) / 4096, cur[1], (a[0] >> 16) / 4096]; vertex(); break;
        case 0x27: cur = [cur[0], ((a[0] << 16) >> 16) / 4096, (a[0] >> 16) / 4096]; vertex(); break;
        case 0x28: {
          const d = (v) => ((v << 22) >> 22) / 4096 / 8;
          cur = [cur[0] + d(a[0] & 0x3FF), cur[1] + d((a[0] >> 10) & 0x3FF), cur[2] + d((a[0] >> 20) & 0x3FF)];
          vertex(); break;
        }
        default: break;
      }
    }
  }
  return { pos: new Float32Array(pos), uv: new Float32Array(uv), color: new Uint8Array(col), normal: hasNormal ? new Float32Array(normals) : null, matrixIndices: matrix === null ? null : new Uint16Array(matrixIndices), lastMatrix };
}

// ------------------------------------------------------------ texture sets
const te = new TextEncoder();
// ------------------------------------------------- G3D dictionary (Patricia)
function nameKey(s) {
  const b = te.encode(s);
  if (b.length > 16) throw new Error(`name too long: ${s}`);
  let k = 0n;
  for (let i = b.length - 1; i >= 0; i--) k = (k << 8n) | BigInt(b[i]);
  return k;
}
const bitOf = (k, i) => Number((k >> BigInt(i)) & 1n);

function buildDict(names, datas, sizeUnit) {
  const n = names.length;
  const nodes = [[127, 0, 0, 0, 0n]];
  names.forEach((nm, idx) => {
    const key = nameKey(nm);
    let p = 0, x = nodes[0][1];
    while (nodes[p][0] > nodes[x][0]) { p = x; x = bitOf(key, nodes[x][0]) ? nodes[x][2] : nodes[x][1]; }
    const diff = key ^ nodes[x][4];
    if (diff === 0n) throw new Error(`duplicate name ${nm}`);
    const i = diff.toString(2).length - 1;
    p = 0; x = nodes[0][1];
    while (nodes[p][0] > nodes[x][0] && nodes[x][0] > i) { p = x; x = bitOf(key, nodes[x][0]) ? nodes[x][2] : nodes[x][1]; }
    const t = nodes.length;
    nodes.push(bitOf(key, i) ? [i, x, t, idx, key] : [i, t, x, idx, key]);
    if (p === 0 || !bitOf(key, nodes[p][0])) nodes[p][1] = t; else nodes[p][2] = t;
  });
  const ofsEntry = 8 + 4 * (n + 1);
  const size = ofsEntry + 4 + sizeUnit * n + 16 * n;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  out[0] = 0; out[1] = n; dv.setUint16(2, size, true); dv.setUint16(4, 8, true); dv.setUint16(6, ofsEntry, true);
  nodes.forEach(([rb, l, r, e], k) => { out[8 + 4 * k] = rb; out[9 + 4 * k] = l; out[10 + 4 * k] = r; out[11 + 4 * k] = e; });
  dv.setUint16(ofsEntry, sizeUnit, true); dv.setUint16(ofsEntry + 2, 4 + sizeUnit * n, true);
  datas.forEach((d, k) => out.set(d, ofsEntry + 4 + sizeUnit * k));
  names.forEach((nm, k) => out.set(te.encode(nm), ofsEntry + 4 + sizeUnit * n + 16 * k));
  return out;
}


const BPP = [0, 8, 2, 4, 8, 2, 8, 16];
const align8 = (n) => (n + 7) & ~7;

// one texture of a parsed set, as stand-alone parts (for buildBtx)
export function textureParts(set, t) {
  const size = (t.w * t.h * BPP[t.fmt]) >> 3;
  if (t.fmt === 5) {
    return { name: t.name, param: t.param & ~0xFFFF, extra: t.extra, fmt: 5, data: set.tex4Data.slice(t.offset, t.offset + size), idx: set.tex4Idx.slice(t.offset >> 1, (t.offset >> 1) + (size >> 1)) };
  }
  return { name: t.name, param: t.param & ~0xFFFF, extra: t.extra, fmt: t.fmt, data: set.texData.slice(t.offset, t.offset + size) };
}

// one palette of a parsed set: its colors run to the next palette (or the end)
export function paletteParts(set, p) {
  const next = set.palettes.map((q) => q.offset).filter((o) => o > p.offset).sort((a, b) => a - b)[0] ?? set.plttData.length;
  return { name: p.name, four: p.four, data: set.plttData.slice(p.offset, Math.max(p.offset + 8, next)) };
}

// BTX0 from texture and palette parts (names must be unique, 16 bytes at most)
export function buildBtx(textures, palettes) {
  let texLen = 0, t4Len = 0, pLen = 0;
  const tEntries = [], tParts = [], t4Parts = [], pEntries = [], pParts = [];
  for (const t of textures) {
    const e = new Uint8Array(8); const ev = new DataView(e.buffer);
    if (t.fmt === 5) {
      ev.setUint32(0, (t.param | (t4Len >> 3)) >>> 0, true);
      t4Parts.push({ at: t4Len, data: t.data, idx: t.idx });
      t4Len = align8(t4Len + t.data.length);
    } else {
      ev.setUint32(0, (t.param | (texLen >> 3)) >>> 0, true);
      tParts.push({ at: texLen, data: t.data });
      texLen = align8(texLen + t.data.length);
    }
    ev.setUint32(4, t.extra >>> 0, true);
    tEntries.push(e);
  }
  for (const p of palettes) {
    pLen = p.four ? align8(pLen) : (pLen + 15) & ~15;
    const e = new Uint8Array(4); const ev = new DataView(e.buffer);
    ev.setUint16(0, pLen >> 3, true); ev.setUint16(2, p.four ? 1 : 0, true);
    pEntries.push(e);
    pParts.push({ at: pLen, data: p.data });
    pLen += p.data.length;
  }
  pLen = align8(pLen);
  const tdict = buildDict(textures.map((t) => t.name), tEntries, 8);
  const pdict = buildDict(palettes.map((p) => p.name), pEntries, 4);
  const ofsDict = 0x3C, ofsDictP = ofsDict + tdict.length;
  const ofsTex = align8(ofsDictP + pdict.length);
  const ofs4 = ofsTex + texLen, ofs4i = ofs4 + t4Len, ofsP = align8(ofs4i + (t4Len >> 1));
  const tex0Size = ofsP + pLen;
  const out = new Uint8Array(0x14 + tex0Size);
  const dv = new DataView(out.buffer);
  out.set(te.encode('BTX0'), 0); dv.setUint16(4, 0xFEFF, true); dv.setUint16(6, 1, true);
  dv.setUint32(8, out.length, true); dv.setUint16(12, 0x10, true); dv.setUint16(14, 1, true); dv.setUint32(16, 0x14, true);
  const t0 = 0x14;
  out.set(te.encode('TEX0'), t0); dv.setUint32(t0 + 4, tex0Size, true);
  dv.setUint16(t0 + 12, texLen >> 3, true); dv.setUint16(t0 + 14, ofsDict, true); dv.setUint32(t0 + 20, ofsTex, true);
  dv.setUint16(t0 + 28, t4Len >> 3, true); dv.setUint16(t0 + 30, ofsDict, true);
  dv.setUint32(t0 + 36, ofs4, true); dv.setUint32(t0 + 40, ofs4i, true);
  dv.setUint16(t0 + 48, pLen >> 3, true); dv.setUint16(t0 + 52, ofsDictP, true); dv.setUint32(t0 + 56, ofsP, true);
  out.set(tdict, t0 + ofsDict); out.set(pdict, t0 + ofsDictP);
  for (const p of tParts) out.set(p.data, t0 + ofsTex + p.at);
  for (const p of t4Parts) { out.set(p.data, t0 + ofs4 + p.at); out.set(p.idx, t0 + ofs4i + (p.at >> 1)); }
  for (const p of pParts) out.set(p.data, t0 + ofsP + p.at);
  return out;
}
