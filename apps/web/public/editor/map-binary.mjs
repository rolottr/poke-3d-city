// Lossless binary map codec (HGMAP1) for .hgm-map files.
// Encodes non-tile metadata as compact UTF-8 JSON and doc.tiles as delta-coded
// columnar typed arrays with per-map property dictionaries.

const MAGIC = new Uint8Array([0x48, 0x47, 0x4d, 0x41, 0x50, 0x31, 0x00, 0x00]); // "HGMAP1\0\0"
const BOOL_KEYS = ['uv', 'wall', 'void', 'coastal', 'coastSurface', 'beachSurface', 'marketSurface', 'airportZone'];
const STANDARD_KEYS = new Set(['land', 'area', 'sx', 'sz', 'height', 'perm', 'rampX', 'rampZ', 'a', 'plate', 'fringe', ...BOOL_KEYS]);

const F_LAND = 1 << 0;
const F_AREA = 1 << 1;
const F_SX = 1 << 2;
const F_SZ = 1 << 3;
const F_HEIGHT = 1 << 4;
const F_PERM = 1 << 5;
const F_RAMPX = 1 << 6;
const F_RAMPZ = 1 << 7;
const F_A = 1 << 8;
const F_PLATE = 1 << 9;
const F_FRINGE = 1 << 10;
const F_BOOL_SHIFT = 11;
const F_EXTRA = 1 << 19;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function isMapBinary(input) {
  const bytes = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : null;
  if (!bytes || bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== MAGIC[i]) return false;
  return true;
}

class Writer {
  constructor(initial = 4096) {
    this.buf = new Uint8Array(initial);
    this.view = new DataView(this.buf.buffer);
    this.pos = 0;
  }
  grow(need) {
    if (this.pos + need <= this.buf.length) return;
    let size = this.buf.length;
    while (size < this.pos + need) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  u8(v) { this.grow(1); this.buf[this.pos++] = v & 0xff; }
  u16(v) { this.grow(2); this.view.setUint16(this.pos, v, true); this.pos += 2; }
  u32(v) { this.grow(4); this.view.setUint32(this.pos, v >>> 0, true); this.pos += 4; }
  f64(v) { this.grow(8); this.view.setFloat64(this.pos, v, true); this.pos += 8; }
  bytes(arr) { this.grow(arr.length); this.buf.set(arr, this.pos); this.pos += arr.length; }
  varint(v) {
    let n = v >>> 0;
    this.grow(5);
    while (n >= 0x80) {
      this.buf[this.pos++] = (n & 0x7f) | 0x80;
      n >>>= 7;
    }
    this.buf[this.pos++] = n;
  }
  svarint(v) {
    const zz = ((v << 1) ^ (v >> 31)) >>> 0;
    this.varint(zz);
  }
  finish() { return this.buf.subarray(0, this.pos); }
}

class Reader {
  constructor(bytes) {
    this.buf = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0;
  }
  u8() { return this.buf[this.pos++]; }
  u16() { const v = this.view.getUint16(this.pos, true); this.pos += 2; return v; }
  u32() { const v = this.view.getUint32(this.pos, true); this.pos += 4; return v; }
  f64() { const v = this.view.getFloat64(this.pos, true); this.pos += 8; return v; }
  bytes(len) { const s = this.buf.subarray(this.pos, this.pos + len); this.pos += len; return s; }
  varint() {
    let v = 0, shift = 0, b;
    do {
      b = this.buf[this.pos++];
      v |= (b & 0x7f) << shift;
      shift += 7;
    } while (b & 0x80);
    return v >>> 0;
  }
  svarint() {
    const zz = this.varint();
    return (zz >>> 1) ^ -(zz & 1);
  }
}

function isU16(v) { return Number.isInteger(v) && v >= 0 && v <= 0xffff; }
function isU8(v) { return Number.isInteger(v) && v >= 0 && v <= 0xff; }
function isI32(v) { return Number.isInteger(v) && v >= -0x40000000 && v <= 0x3fffffff; }

function floatKey(v) {
  return Object.is(v, -0) ? '-0' : String(v);
}

function writeU16DictColumn(w, values) {
  if (!values.length) return;
  const set = [...new Set(values)].sort((a, b) => a - b);
  const idx = new Map(set.map((v, i) => [v, i]));
  w.u16(set.length);
  for (const v of set) w.u16(v);
  if (set.length <= 256) {
    for (const v of values) w.u8(idx.get(v));
  } else {
    for (const v of values) w.varint(idx.get(v));
  }
}

function readU16DictColumn(r, count) {
  if (!count) return [];
  const dictLen = r.u16();
  const dict = new Uint16Array(dictLen);
  for (let i = 0; i < dictLen; i++) dict[i] = r.u16();
  const out = new Uint16Array(count);
  if (dictLen <= 256) {
    for (let i = 0; i < count; i++) out[i] = dict[r.u8()];
  } else {
    for (let i = 0; i < count; i++) out[i] = dict[r.varint()];
  }
  return out;
}

function writeF64DictColumn(w, values) {
  if (!values.length) return;
  const uniqMap = new Map();
  for (const v of values) {
    const k = floatKey(v);
    if (!uniqMap.has(k)) uniqMap.set(k, v);
  }
  const dict = [...uniqMap.values()].sort((a, b) => (a === b ? (Object.is(a, -0) ? -1 : 1) : a - b));
  const idx = new Map(dict.map((v, i) => [floatKey(v), i]));
  w.u32(dict.length);
  for (const v of dict) w.f64(v);
  let prev = 0;
  for (const v of values) {
    const cur = idx.get(floatKey(v));
    w.svarint(cur - prev);
    prev = cur;
  }
}

function readF64DictColumn(r, count) {
  if (!count) return [];
  const dictLen = r.u32();
  const dict = new Float64Array(dictLen);
  for (let i = 0; i < dictLen; i++) dict[i] = r.f64();
  const out = new Float64Array(count);
  let cur = 0;
  for (let i = 0; i < count; i++) {
    cur += r.svarint();
    out[i] = dict[cur];
  }
  return out;
}

export function encodeMapBinary(doc) {
  const { tiles = {}, ...rest } = doc;
  const stride = (Number.isInteger(doc.width) && doc.width > 0 ? doc.width : 8) * 32;
  const entries = [];
  for (const [key, tile] of Object.entries(tiles)) {
    const comma = key.indexOf(',');
    const x = Number(key.slice(0, comma));
    const z = Number(key.slice(comma + 1));
    entries.push({ idx: z * stride + x, x, z, tile });
  }
  entries.sort((a, b) => a.idx - b.idx);

  const metaBytes = textEncoder.encode(JSON.stringify(rest));
  const flagsDict = [];
  const flagsMap = new Map();
  const flagsIndices = new Array(entries.length);

  const colLand = [], colArea = [], colSx = [], colSz = [], colPerm = [];
  const colHeight = [], colRampX = [], colRampZ = [];
  const colA0 = [], colA1 = [], colA2 = [], colA3 = [];
  const colPlate = [], colFringe = [], colExtra = [];
  const extraDict = [];
  const extraMap = new Map();

  for (let i = 0; i < entries.length; i++) {
    const t = entries[i].tile;
    let flags = 0;
    let extra = null;
    const putExtra = (k, v) => { (extra ||= {})[k] = v; };

    if ('land' in t) { if (isU16(t.land)) { flags |= F_LAND; colLand.push(t.land); } else putExtra('land', t.land); }
    if ('area' in t) { if (isU16(t.area)) { flags |= F_AREA; colArea.push(t.area); } else putExtra('area', t.area); }
    if ('sx' in t) { if (isU8(t.sx)) { flags |= F_SX; colSx.push(t.sx); } else putExtra('sx', t.sx); }
    if ('sz' in t) { if (isU8(t.sz)) { flags |= F_SZ; colSz.push(t.sz); } else putExtra('sz', t.sz); }
    if ('height' in t) { if (typeof t.height === 'number' && Number.isFinite(t.height)) { flags |= F_HEIGHT; colHeight.push(t.height); } else putExtra('height', t.height); }
    if ('perm' in t) { if (isU16(t.perm)) { flags |= F_PERM; colPerm.push(t.perm); } else putExtra('perm', t.perm); }
    if ('rampX' in t) { if (typeof t.rampX === 'number' && Number.isFinite(t.rampX)) { flags |= F_RAMPX; colRampX.push(t.rampX); } else putExtra('rampX', t.rampX); }
    if ('rampZ' in t) { if (typeof t.rampZ === 'number' && Number.isFinite(t.rampZ)) { flags |= F_RAMPZ; colRampZ.push(t.rampZ); } else putExtra('rampZ', t.rampZ); }
    if ('a' in t) {
      if (Array.isArray(t.a) && t.a.length === 4 && t.a.every(isI32)) {
        flags |= F_A;
        colA0.push(t.a[0]); colA1.push(t.a[1]); colA2.push(t.a[2]); colA3.push(t.a[3]);
      } else {
        putExtra('a', t.a);
      }
    }
    if ('plate' in t) { if (Number.isInteger(t.plate) && t.plate >= 0 && t.plate <= 0x7fffffff) { flags |= F_PLATE; colPlate.push(t.plate); } else putExtra('plate', t.plate); }
    if ('fringe' in t) { if (isU8(t.fringe)) { flags |= F_FRINGE; colFringe.push(t.fringe); } else putExtra('fringe', t.fringe); }
    for (let b = 0; b < BOOL_KEYS.length; b++) {
      const k = BOOL_KEYS[b];
      if (k in t) {
        if (t[k] === true) flags |= (1 << (F_BOOL_SHIFT + b));
        else putExtra(k, t[k]);
      }
    }
    for (const k of Object.keys(t)) {
      if (!STANDARD_KEYS.has(k)) putExtra(k, t[k]);
    }
    if (extra) {
      flags |= F_EXTRA;
      const str = JSON.stringify(extra);
      let ei = extraMap.get(str);
      if (ei === undefined) { ei = extraDict.length; extraDict.push(str); extraMap.set(str, ei); }
      colExtra.push(ei);
    }

    let fi = flagsMap.get(flags);
    if (fi === undefined) { fi = flagsDict.length; flagsDict.push(flags); flagsMap.set(flags, fi); }
    flagsIndices[i] = fi;
  }

  const w = new Writer(metaBytes.length + entries.length * 16 + 4096);
  w.bytes(MAGIC);
  w.u32(metaBytes.length);
  w.bytes(metaBytes);
  w.u32(entries.length);
  w.u16(stride);

  // Delta-coded tile coordinates
  let prevIdx = 0;
  for (let i = 0; i < entries.length; i++) {
    const cur = entries[i].idx;
    w.varint(cur - prevIdx);
    prevIdx = cur;
  }

  // Flags dictionary + per-tile flag indices
  w.u16(flagsDict.length);
  for (const f of flagsDict) w.u32(f);
  if (flagsDict.length <= 256) {
    for (let i = 0; i < flagsIndices.length; i++) w.u8(flagsIndices[i]);
  } else {
    for (let i = 0; i < flagsIndices.length; i++) w.varint(flagsIndices[i]);
  }

  // Columnar fields
  writeU16DictColumn(w, colLand);
  writeU16DictColumn(w, colArea);
  if (colSx.length) w.bytes(Uint8Array.from(colSx));
  if (colSz.length) w.bytes(Uint8Array.from(colSz));
  writeU16DictColumn(w, colPerm);
  writeF64DictColumn(w, colHeight);
  writeF64DictColumn(w, colRampX);
  writeF64DictColumn(w, colRampZ);
  if (colA0.length) {
    for (const col of [colA0, colA1, colA2, colA3]) {
      let prev = 0;
      for (let i = 0; i < col.length; i++) {
        w.svarint(col[i] - prev);
        prev = col[i];
      }
    }
  }
  for (let i = 0; i < colPlate.length; i++) w.varint(colPlate[i]);
  if (colFringe.length) w.bytes(Uint8Array.from(colFringe));
  if (colExtra.length) {
    w.u32(extraDict.length);
    for (const str of extraDict) {
      const b = textEncoder.encode(str);
      w.varint(b.length);
      w.bytes(b);
    }
    for (let i = 0; i < colExtra.length; i++) w.varint(colExtra[i]);
  }

  return w.finish();
}

export function decodeMapBinary(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isMapBinary(bytes)) throw new Error('Invalid binary map file (.hgm-map).');
  const r = new Reader(bytes);
  r.pos = 8;

  const metaLen = r.u32();
  const doc = JSON.parse(textDecoder.decode(r.bytes(metaLen)));
  const tileCount = r.u32();
  const stride = r.u16();

  const coords = new Uint32Array(tileCount);
  let curIdx = 0;
  for (let i = 0; i < tileCount; i++) {
    curIdx += r.varint();
    coords[i] = curIdx;
  }

  const flagsDictLen = r.u16();
  const flagsDict = new Uint32Array(flagsDictLen);
  for (let i = 0; i < flagsDictLen; i++) flagsDict[i] = r.u32();

  const tileFlags = new Uint32Array(tileCount);
  let nLand = 0, nArea = 0, nSx = 0, nSz = 0, nPerm = 0;
  let nHeight = 0, nRampX = 0, nRampZ = 0, nA = 0, nPlate = 0, nFringe = 0, nExtra = 0;

  if (flagsDictLen <= 256) {
    for (let i = 0; i < tileCount; i++) {
      const f = flagsDict[r.u8()];
      tileFlags[i] = f;
      if (f & F_LAND) nLand++;
      if (f & F_AREA) nArea++;
      if (f & F_SX) nSx++;
      if (f & F_SZ) nSz++;
      if (f & F_PERM) nPerm++;
      if (f & F_HEIGHT) nHeight++;
      if (f & F_RAMPX) nRampX++;
      if (f & F_RAMPZ) nRampZ++;
      if (f & F_A) nA++;
      if (f & F_PLATE) nPlate++;
      if (f & F_FRINGE) nFringe++;
      if (f & F_EXTRA) nExtra++;
    }
  } else {
    for (let i = 0; i < tileCount; i++) {
      const f = flagsDict[r.varint()];
      tileFlags[i] = f;
      if (f & F_LAND) nLand++;
      if (f & F_AREA) nArea++;
      if (f & F_SX) nSx++;
      if (f & F_SZ) nSz++;
      if (f & F_PERM) nPerm++;
      if (f & F_HEIGHT) nHeight++;
      if (f & F_RAMPX) nRampX++;
      if (f & F_RAMPZ) nRampZ++;
      if (f & F_A) nA++;
      if (f & F_PLATE) nPlate++;
      if (f & F_FRINGE) nFringe++;
      if (f & F_EXTRA) nExtra++;
    }
  }

  const colLand = readU16DictColumn(r, nLand);
  const colArea = readU16DictColumn(r, nArea);
  const colSx = nSx ? r.bytes(nSx) : null;
  const colSz = nSz ? r.bytes(nSz) : null;
  const colPerm = readU16DictColumn(r, nPerm);
  const colHeight = readF64DictColumn(r, nHeight);
  const colRampX = readF64DictColumn(r, nRampX);
  const colRampZ = readF64DictColumn(r, nRampZ);

  let colA0 = null, colA1 = null, colA2 = null, colA3 = null;
  if (nA) {
    const readADelta = () => {
      const out = new Int32Array(nA);
      let v = 0;
      for (let i = 0; i < nA; i++) { v += r.svarint(); out[i] = v; }
      return out;
    };
    colA0 = readADelta(); colA1 = readADelta(); colA2 = readADelta(); colA3 = readADelta();
  }

  const colPlate = nPlate ? new Uint32Array(nPlate) : null;
  for (let i = 0; i < nPlate; i++) colPlate[i] = r.varint();
  const colFringe = nFringe ? r.bytes(nFringe) : null;

  let extraDict = null, colExtra = null;
  if (nExtra) {
    const extraDictLen = r.u32();
    extraDict = new Array(extraDictLen);
    for (let i = 0; i < extraDictLen; i++) {
      const len = r.varint();
      extraDict[i] = JSON.parse(textDecoder.decode(r.bytes(len)));
    }
    colExtra = new Uint32Array(nExtra);
    for (let i = 0; i < nExtra; i++) colExtra[i] = r.varint();
  }

  const tiles = {};
  let iLand = 0, iArea = 0, iSx = 0, iSz = 0, iPerm = 0;
  let iHeight = 0, iRampX = 0, iRampZ = 0, iA = 0, iPlate = 0, iFringe = 0, iExtra = 0;

  for (let i = 0; i < tileCount; i++) {
    const idx = coords[i];
    const z = Math.floor(idx / stride);
    const x = idx - z * stride;
    const f = tileFlags[i];
    const t = {};
    if (f & F_LAND) t.land = colLand[iLand++];
    if (f & F_AREA) t.area = colArea[iArea++];
    if (f & F_SX) t.sx = colSx[iSx++];
    if (f & F_SZ) t.sz = colSz[iSz++];
    if (f & F_HEIGHT) t.height = colHeight[iHeight++];
    if (f & F_PERM) t.perm = colPerm[iPerm++];
    if (f & F_RAMPX) t.rampX = colRampX[iRampX++];
    if (f & F_RAMPZ) t.rampZ = colRampZ[iRampZ++];
    if (f & F_A) {
      t.a = [colA0[iA], colA1[iA], colA2[iA], colA3[iA]];
      iA++;
    }
    if (f & F_PLATE) t.plate = colPlate[iPlate++];
    if (f & F_FRINGE) t.fringe = colFringe[iFringe++];
    for (let b = 0; b < BOOL_KEYS.length; b++) {
      if (f & (1 << (F_BOOL_SHIFT + b))) t[BOOL_KEYS[b]] = true;
    }
    if (f & F_EXTRA) Object.assign(t, extraDict[colExtra[iExtra++]]);
    tiles[`${x},${z}`] = t;
  }

  doc.tiles = tiles;
  return doc;
}
