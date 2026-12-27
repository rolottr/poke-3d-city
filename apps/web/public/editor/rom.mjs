// rom.mjs - read the ROM image: files by path (FNT/FAT) and NARC members.
//
// The map editor reads the image the game runs on (in the core's shared wasm
// memory, after the ROM data mods), so it sees the same files as the game,
// mod buildings included. Works on any Uint8Array that holds a whole image.

const td0 = new TextDecoder();
// TextDecoder refuses views of shared memory (the core's wasm memory): decode a copy
const td = { decode: (b) => td0.decode(b.buffer instanceof ArrayBuffer ? b : b.slice()) };

export const NARC = {
  scripts: 'a/0/1/2',      // fielddata/script/scr_seq
  msg: 'a/0/2/7',          // msgdata/msg
  events: 'a/0/3/2',       // fielddata/eventdata/zone_event
  wild: 'a/0/3/7',         // fielddata/encountdata/g_enc_data
  buildModels: 'a/0/4/0',  // fielddata/build_model/bm_field
  roomModels: 'a/1/4/8',   // building models of indoor areas (area data byte 6 = 0)
  matrix: 'a/0/4/1',       // fielddata/mapmatrix/map_matrix
  area: 'a/0/4/2',         // fielddata/areadata/area_data
  buildList: 'a/0/4/3',    // area building lists
  mapTex: 'a/0/4/4',       // area map texture sets (land models)
  land: 'a/0/6/5',         // fielddata/landdata/land_data
  buildTex: 'a/0/7/0',     // area building texture sets
  sprites: 'a/0/8/1',      // data/mmodel/mmodel (overworld sprites)
  texAnims: 'a/1/3/9',     // the field's frame animations of map textures (FieldTextureManager_LoadTexture)
};

export class RomImage {
  // bytes: the image; base: its offset in bytes (the core's wasm memory)
  constructor(bytes, base = 0, length = bytes.length - base, ensureRange = async () => {}) {
    this.u8 = bytes;
    this.base = base;
    this.length = length;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.fnt = this.u32(0x40);
    this.fat = this.u32(0x48);
    this.paths = new Map();
    this.walk(0xF000, '');
    this.narcCache = new Map();
    this.ensureRange = ensureRange;
    this.headerLoads = new Map();
  }

  u32(o) { return this.dv.getUint32(this.base + o, true); }
  u16(o) { return this.dv.getUint16(this.base + o, true); }

  walk(dir, prefix) {
    const e = this.fnt + 8 * (dir & 0xFFF);
    let p = this.fnt + this.u32(e);
    let id = this.u16(e + 4);
    for (;;) {
      const t = this.u8[this.base + p++];
      if (t === 0) break;
      const n = t & 0x7F;
      const name = td.decode(this.u8.subarray(this.base + p, this.base + p + n));
      p += n;
      if (t & 0x80) { const sub = this.u16(p); p += 2; this.walk(sub, prefix + name + '/'); }
      else this.paths.set(prefix + name, id++);
    }
  }

  fileId(path) {
    const id = this.paths.get(path);
    if (id === undefined) throw new Error(`ROM file ${path} missing`);
    return id;
  }

  // [start, end) of a file in the image
  range(path) {
    const id = this.fileId(path);
    return [this.u32(this.fat + 8 * id), this.u32(this.fat + 8 * id + 4)];
  }

  file(path) {
    const [s, e] = this.range(path);
    return this.u8.subarray(this.base + s, this.base + e);
  }

  // NARC layout of a file (offsets in the image)
  narc(path) {
    let n = this.narcCache.get(path);
    if (n) return n;
    const [start] = this.range(path);
    const btaf = start + this.u16(start + 12);
    const count = this.u16(btaf + 8);
    const btnf = btaf + this.u32(btaf + 4);
    const gmif = btnf + this.u32(btnf + 4);
    n = { path, start, btaf, count, data: gmif + 8 };
    this.narcCache.set(path, n);
    return n;
  }

  // member i of a NARC (a view into the image; slice() it to keep it)
  member(path, i) {
    const n = this.narc(path);
    if (i < 0 || i >= n.count) throw new Error(`${path}: no member ${i} (${n.count})`);
    const s = this.u32(n.btaf + 12 + 8 * i), e = this.u32(n.btaf + 16 + 8 * i);
    return this.u8.subarray(this.base + n.data + s, this.base + n.data + e);
  }

  count(path) { return this.narc(path).count; }

  async ensureHeader(path) {
    if (!this.headerLoads.has(path)) this.headerLoads.set(path, (async () => {
      const [start, end] = this.range(path);
      if (end - start < 16) throw new Error(`${path}: archive is missing`);
      await this.ensureRange(start, 16);
      const btaf = start + this.u16(start + 12);
      await this.ensureRange(btaf, 12);
      const btnf = btaf + this.u32(btaf + 4);
      await this.ensureRange(btnf, 8);
      const gmif = btnf + this.u32(btnf + 4);
      if (gmif + 8 > end) throw new Error(`${path}: invalid archive header`);
      await this.ensureRange(start, gmif + 8 - start);
      return this.narc(path);
    })().catch(error => { this.headerLoads.delete(path); throw error; }));
    return this.headerLoads.get(path);
  }

  async ensureMember(path, index) {
    const n = await this.ensureHeader(path);
    if (!Number.isInteger(index) || index < 0 || index >= n.count) throw new Error(`${path}: no member ${index}`);
    const start = n.data + this.u32(n.btaf + 12 + 8 * index), end = n.data + this.u32(n.btaf + 16 + 8 * index);
    await this.ensureRange(start, end - start);
    return this.member(path, index);
  }
}

// world/map matrix member: { width, height, name, headers, altitudes, models }
export function parseMatrix(b) {
  let p = 0;
  const width = b[p++], height = b[p++], hasHeaders = b[p++], hasAlt = b[p++], nameLen = b[p++];
  const name = td.decode(b.subarray(p, p + nameLen)).replace(/\0.*$/, '');
  p += nameLen;
  const n = width * height;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const headers = hasHeaders ? Array.from({ length: n }, (_, i) => dv.getUint16(p + 2 * i, true)) : null;
  if (hasHeaders) p += 2 * n;
  const altitudes = hasAlt ? Array.from(b.subarray(p, p + n)) : new Array(n).fill(0);
  if (hasAlt) p += n;
  const models = Array.from({ length: n }, (_, i) => dv.getUint16(p + 2 * i, true));
  return { width, height, name, headers, altitudes, models };
}

// area data member: building set (list + textures), map texture set, light
export function parseArea(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { buildSet: dv.getUint16(0, true), mapTex: dv.getUint16(2, true), unk4: dv.getUint16(4, true), light: dv.getUint16(6, true) };
}

// land data member: perm (32x32 u16), buildings, terrain model (NSBMD), BDHC
export function parseLand(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const permSize = dv.getUint32(0, true), buildSize = dv.getUint32(4, true);
  const modelSize = dv.getUint32(8, true), bdhcSize = dv.getUint32(12, true);
  const extraLen = dv.getUint16(18, true);
  const perm = 20 + extraLen, build = perm + permSize, model = build + buildSize, bdhc = model + modelSize;
  if (permSize & 1 || build > b.byteLength) throw new Error('Invalid land permission data');
  // Buffer.slice() is a view in Node, but Uint8Array.slice() copies in the
  // browser. Read the exact 16-bit cells in both places.
  const permissions = new Uint16Array(permSize / 2);
  for (let i = 0; i < permissions.length; i++) permissions[i] = dv.getUint16(perm + i * 2, true);
  const buildings = [];
  for (let o = build; o + 0x30 <= model; o += 0x30) {
    const f = (k) => dv.getInt32(o + k, true) / 4096;
    buildings.push({ model: dv.getUint32(o, true), x: f(4), y: f(8), z: f(12), rx: f(16), ry: f(20), rz: f(24), sx: f(28), sy: f(32), sz: f(36) });
  }
  return {
    extra: b.subarray(20, 20 + extraLen),
    perm: permissions,
    buildings,
    model: b.subarray(model, model + modelSize),
    bdhc: b.subarray(bdhc, bdhc + bdhcSize),
  };
}

// land data member from its parts
export function buildLand({ extra, perm, buildings, model, bdhc }) {
  const ex = extra || new Uint8Array(0);
  const permBytes = new Uint8Array(perm.buffer, perm.byteOffset, perm.byteLength);
  const buildSize = 0x30 * buildings.length;
  const total = 20 + ex.length + permBytes.length + buildSize + model.length + bdhc.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, permBytes.length, true); dv.setUint32(4, buildSize, true);
  dv.setUint32(8, model.length, true); dv.setUint32(12, bdhc.length, true);
  dv.setUint16(16, 0x1234, true); dv.setUint16(18, ex.length, true);
  let p = 20;
  out.set(ex, p); p += ex.length;
  out.set(permBytes, p); p += permBytes.length;
  for (const bl of buildings) {
    dv.setUint32(p, bl.model, true);
    const v = [bl.x, bl.y, bl.z, bl.rx || 0, bl.ry || 0, bl.rz || 0, bl.sx ?? 1, bl.sy ?? 1, bl.sz ?? 1];
    v.forEach((x, k) => dv.setInt32(p + 4 + 4 * k, Math.round(x * 4096), true));
    p += 0x30;
  }
  out.set(model, p); p += model.length;
  out.set(bdhc, p);
  return out;
}
