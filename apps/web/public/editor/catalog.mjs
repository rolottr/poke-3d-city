// catalog.mjs - game data catalog (blocks, buildings, sprites) read from the
// ROM and prebuilt catalogue snapshot. Nothing is stored outside the page.

import { NARC, parseMatrix, parseLand, parseArea } from './rom.mjs';
import { parseBmd, parseBtx, readDict } from './nitro.mjs';
import { parseEvents } from './events.mjs';
import { modelMesh } from './terrain.mjs';

// tile behaviors that belong to the ground, not to a building (trees, grass, water...)
const GROUND_BEHAVIOR = /GRASS|WATER|SEA|POND|PUDDLE|SAND|HEADBUTT|TREE|LEDGE|JUMP|ROCK|ICE|MUD|SNOW|WATERFALL|CURRENT|BRIDGE/;

// "MAP_NEW_BARK" -> "New Bark", "SPRITE_GSBIGMAN" -> "Gsbigman"
export function pretty(name, prefix) {
  let s = String(name || '').replace(prefix, '').replace(/_/g, ' ').toLowerCase();
  s = s.replace(/\b(\w)/g, (m) => m.toUpperCase()).replace(/\bPokecenter\b/g, 'Pokémon Center').replace(/\bPokemon\b/g, 'Pokémon');
  return s.replace(/\b(\d+)f\b/gi, '$1F').replace(/\bB(\d+)f\b/gi, 'B$1F');
}

// Person sprites that the people mod gives a new look (packages/game/webport/mods/people/skins.json)
export const SPRITE_NAMES = { 18: 'J. Alonso', 25: 'ALICIA', 30: 'KUMA', 126: 'DANNY JOHNNY', 127: 'QUER', 129: 'IYAN', 130: 'ESTHER', 131: 'ÁNGELA', 132: 'LUCERO', 133: 'MARÍA', 169: 'SERGIO', 175: 'S. VEGA', 224: 'DIEGO', 277: 'MANU', 278: 'ALFREDO PICAOR DE 1ª', 279: 'TOÑO', 281: 'LUIS', 285: 'JULIÁN', 392: 'BENJA', 393: 'RAÚL', 360: 'JOY', 361: 'JASON', 362: 'WILLIAM', 363: 'ANNA', 211: 'RICK', 223: 'CHESTER', 293: 'KEVIN', 422: '???', 387: 'DEEPSICKO', 294: 'DRONE', 380: 'NICO',
  // the 24 new player looks of the hackathon (skins h_<key>, skins.json `look`); the other twelve are story people above
  414: 'Cornel Marcu', 218: 'Jose Ibáñez', 219: 'Marina Flores', 384: 'Miriam Andrés', 389: 'Tomás Pizarro', 284: 'Miquel Escribá', 33: 'Manuel López Melero', 225: 'Ainhoa Montes', 229: 'Miguel Ramírez', 352: 'Javier Ruz', 370: 'Javier Pastor', 373: 'Manuel Ángel Suárez', 374: 'Bernat Murillo', 375: 'Álvaro Olea', 233: 'Dustin Mauro', 353: 'Clara Vidal', 221: 'Janice Aguirre', 342: 'Marcel Buenaventura', 220: 'Aitor Sanz', 364: 'Ana Valero', 382: 'David Ramírez', 315: 'Flavia Demko', 394: 'Tony De Freitas', 146: 'Darwin Carbonel' };
// Their original looks: the people mod copies each one to a duplicate person sprite (skins.json `original`)
export const SPRITE_ORIGINALS = { 329: 'SPRITE_OLDWOMAN1', 334: 'SPRITE_SHOPW1', 333: 'SPRITE_ASSISTANTW', 345: 'SPRITE_LEADER1', 346: 'SPRITE_LEADER2', 347: 'SPRITE_LEADER5', 348: 'SPRITE_LEADER6', 351: 'SPRITE_LEADER7', 299: 'SPRITE_LEADER8', 280: 'SPRITE_TOWERBOSS' };

// the name of a sprite in the editor: "SPRITE_GSBIGMAN" -> "Gsbigman", a mod's look by its own name, an original
// look by the name of its first sprite
export function spriteTitle(sprite, name) {
  return SPRITE_NAMES[sprite] || pretty(SPRITE_ORIGINALS[sprite] || name, 'SPRITE_');
}

const BUILDING_NAMES = {
  en_h01a: 'Ecruteak house 1', en_h01b: 'Ecruteak house 2', ko_h01: 'Goldenrod house', tn_h01: 'Cianwood house',
  as_bench: 'Picnic table and parasol', as_yacht: 'Sailboat', ko_funsui: 'Fountain', ko_light: 'Street lamp', en_light: 'Street lamp',
  board_a: 'Wooden sign', board_b: 'Notice board', board_c: 'Town sign',
  serrano: 'Torres de Serranos', torresquart: 'Torres de Quart', miguelete: 'El Miguelete', catedral: 'Valencia Cathedral',
  lonja: 'La Lonja de la Seda', mercadocentral: 'Mercat Central', estacionorte: 'Estacio del Nord', plazatoros: 'Plaza de Toros',
  palaumusica: 'Palau de la Musica', mercadocolon: 'Mercat de Colon', ciutatarts: 'City of Arts and Sciences', aqua: 'Aqua Multiespacio',
  en_pc: 'Pokémon Center', en_fs: 'Poké Mart', en_gym: 'Gym', en_gate01: 'Gate (north-south)', en_gate02: 'Gate (east-west)',
  track_ew8: 'Train track E-W (8 tiles)', track_ew2: 'Train track E-W (2 tiles)', track_ns8: 'Train track N-S (8 tiles)',
  track_ns2: 'Train track N-S (2 tiles)', track_end_n: 'Buffer stop, track ends north', track_end_s: 'Buffer stop, track ends south',
  track_end_e: 'Buffer stop, track ends east', track_end_w: 'Buffer stop, track ends west',
  viaduct_ew8: 'Viaduct E-W (8 tiles)', viaduct_ew2: 'Viaduct E-W (2 tiles)', viaduct_ns8: 'Viaduct N-S (8 tiles)',
  viaduct_ns2: 'Viaduct N-S (2 tiles)', viaduct_pier_ew: 'Viaduct pillar (E-W)', viaduct_pier_ns: 'Viaduct pillar (N-S)',
  aspozu: 'Pozu Sotón', ashorreo: 'Hórreo', ascatedral: 'Catedral de San Salvador',
};
// The train track and viaduct pieces (packages/game/webport/mods/kit/rails.py) have their own group in the Buildings tab.
export const TRACK_GROUP = 'Train tracks';
const TRACK_MODEL = /^(track_(ew|ns|end_)|viaduct_)/;
// The viaduct decks stand high over the ground: they may pass over other buildings (placement.mjs buildingClash).
export const OVERHEAD_MODEL = /^viaduct_(ew|ns)\d/;

/**
 * The tiles [tx, tz, collision] of land L under building b (tiles x, z of the block) inside its model box: the ones
 * with collision or a behaviour that is not ground.
 */
function footprintTiles(L, beh, b, box) {
  const out = [], x0 = b.x + box.x / 16, x1 = b.x + (box.x + box.w) / 16, z0 = b.z + box.z / 16, z1 = b.z + (box.z + box.d) / 16;
  for (let tz = Math.max(0, Math.floor(z0)); tz <= Math.min(31, Math.floor(z1)); tz++) {
    for (let tx = Math.max(0, Math.floor(x0)); tx <= Math.min(31, Math.floor(x1)); tx++) {
      if (tx + 0.5 < x0 || tx + 0.5 > x1 || tz + 0.5 < z0 || tz + 0.5 > z1) continue;
      const v = L.perm[tz * 32 + tx];
      if (!(v & 0x8000) && !(v & 0xFF)) continue;
      if (GROUND_BEHAVIOR.test(beh[v & 0xFF] || '')) continue;
      out.push([tx, tz, v]);
    }
  }
  return out;
}

export class Catalog {
  constructor(rom, data, snapshot = null) {
    this.rom = rom;
    this.data = data;
    this.texSets = new Map();    // "map:n" / "bld:n" / "spr:n" -> parsed BTX
    this.modernCache = new Map();
    this.modernLoading = new Map();
    if (snapshot) {
      this.blocks = snapshot.blocks;
      this.cells = new Map(snapshot.cells);
      this.setOf = snapshot.setOf;
      this.buildings = snapshot.buildings;
      this.sprites = snapshot.sprites;
      this.items = snapshot.items;
      this.canCache = new Map(snapshot.canonical);
      this.btCache = new Map(snapshot.buildingTiles.map(([land, tiles]) => [land, new Set(tiles)]));
      this.bldTextureSource = new Map(snapshot.bldTextureSource);
      this.groundTextureSourceIds = new Map(snapshot.groundTextureSourceIds);
      this.modern = snapshot.modern || {};
    } else {
      this.modern = data.modern || {};
      this.build();
    }
  }

  texSet(kind, n) {
    const key = `${kind}:${n}`;
    if (!this.texSets.has(key)) {
      const path = kind === 'map' ? NARC.mapTex : kind === 'bld' ? NARC.buildTex : NARC.sprites;
      let t = null;
      try { t = parseBtx(this.rom.member(path, n).slice()); } catch { t = null; }
      this.texSets.set(key, t);
    }
    return this.texSets.get(key);
  }

  area(n) { return parseArea(this.rom.member(NARC.area, n)); }

  build() {
    const { rom, data } = this;
    const maps = data.maps;
    // ---- blocks: every cell of the outdoor matrices (the world first), one per land id
    this.blocks = [];
    this.cells = new Map(); // "matrix:x:z" -> block
    const seen = new Set();
    const addMatrix = (mid, fallbackMap) => {
      let mx;
      try { mx = parseMatrix(rom.member(NARC.matrix, mid)); } catch { return; }
      const count = {};
      for (let z = 0; z < mx.height; z++) for (let x = 0; x < mx.width; x++) {
        const k = z * mx.width + x;
        const land = mx.models[k];
        if (land === 0xFFFF || land >= rom.count(NARC.land)) continue;
        if (seen.has(land)) {
          const id = mx.headers ? mx.headers[k] : fallbackMap, m = maps[id];
          const b = this.blocks.find(q => q.land === land);
          if (b) this.cells.set(`${mid}:${x}:${z}`, { ...b, map: id, area: m?.areaDataBank ?? b.area, mx: x, mz: z, matrix: mid, alt: mx.altitudes[k] });
          continue;
        }
        const mapId = mx.headers ? mx.headers[k] : fallbackMap;
        const m = maps[mapId];
        if (!m || !m.mapType || mapId === 538) continue;
        seen.add(land);
        const title = pretty(m.name, 'MAP_');
        count[title] = (count[title] || 0) + 1;
        this.blocks.push({ kind: 'block', key: `block:${land}`, land, area: m.areaDataBank, map: mapId, alt: mx.altitudes[k], matrix: mid, mx: x, mz: z, title, group: m.mapType === 4 ? 'Interiors' : m.mapType === 3 ? 'Caves' : m.regionNo ? 'Kanto' : 'Johto', n: count[title] });
        this.cells.set(`${mid}:${x}:${z}`, this.blocks[this.blocks.length - 1]);
      }
    };
    addMatrix(0, 0);
    for (const m of Object.values(maps)) if (m.mapType && m.id !== 538 && m.matrixId !== 0) addMatrix(m.matrixId, m.id);
    // Sandbox-only mod blocks do not occur in the original matrices.
    for (const b of data.extraBlocks || []) if (!seen.has(b.land) && b.land < rom.count(NARC.land)) {
      seen.add(b.land);
      this.blocks.push({ kind: 'block', key: `block:${b.land}`, alt: 0, mx: 0, mz: 0, ...b, group: 'Custom maps' });
    }
    const total = {};
    for (const b of this.blocks) total[b.title] = (total[b.title] || 0) + 1;
    for (const b of this.blocks) if (total[b.title] > 1) b.title = `${b.title} ${b.n ?? b.land}`;
    if (this.blocks.some((b) => b.area === undefined)) throw new Error('catalog: a block without an area');

    // ---- buildings: every field building model, with a building set that has its textures
    const nModels = rom.count(NARC.buildModels);
    const listed = new Array(nModels).fill(null).map(() => []);
    const usedBy = new Array(nModels).fill(null).map(() => new Set());
    const nSets = rom.count(NARC.buildList);
    for (let s = 0; s < nSets; s++) {
      const b = rom.member(NARC.buildList, s);
      const n = b[0] | (b[1] << 8);
      for (let i = 0; i < n; i++) {
        const id = b[2 + 2 * i] | (b[3 + 2 * i] << 8);
        if (id < nModels) listed[id].push(s);
      }
    }
    // a model's texture set: one that holds every texture the model names (a list can
    // name a model whose textures are in another area's set)
    const setNames = new Map();
    const namesOf = (s) => {
      if (!setNames.has(s)) { const t = this.texSet('bld', s); setNames.set(s, t ? new Set(t.textures.map((x) => x.name)) : new Set()); }
      return setNames.get(s);
    };
    const setOf = new Array(nModels).fill(-1);
    for (let id = 0; id < nModels; id++) {
      let need = [];
      try { need = parseBmd(rom.member(NARC.buildModels, id).slice()).materials.map((m) => m.tex).filter(Boolean); } catch { /* none */ }
      const ok = (s) => need.every((t) => namesOf(s).has(t));
      setOf[id] = listed[id].find(ok) ?? -1;
      if (setOf[id] < 0) for (let s = 0; s < nSets && setOf[id] < 0; s++) if (ok(s)) setOf[id] = s;
      if (setOf[id] < 0 && listed[id].length) setOf[id] = listed[id][0];
    }
    // which towns use a model (for grouping): scan the outdoor blocks' buildings
    for (const blk of this.blocks) {
      for (const bl of parseLand(rom.member(NARC.land, blk.land)).buildings) if (bl.model < nModels) usedBy[bl.model].add(blk.title.replace(/ \d+$/, ''));
    }
    this.setOf = setOf;
    this.buildings = [];
    for (let id = 0; id < nModels; id++) {
      let name = `model ${id}`;
      try { name = parseBmd(rom.member(NARC.buildModels, id).slice()).name; } catch { /* keep */ }
      const towns = [...usedBy[id]];
      this.buildings.push({
        kind: 'building', key: `bld:${id}`, model: id, name, set: setOf[id],
        title: BUILDING_NAMES[name] || (/_h\d/.test(name) ? `${towns[0] || 'Town'} house (${id})` : /door/.test(name) ? `Door (${id})` : name),
        group: id >= 340 && TRACK_MODEL.test(name) ? TRACK_GROUP : towns.length ? towns[0] : 'Other', towns,
        mod: id >= 340, overhead: id >= 340 && OVERHEAD_MODEL.test(name),
      });
    }
    // ---- sprites
    this.sprites = [];
    for (const [sid, [mm]] of Object.entries(data.spriteModels)) {
      if (!data.sprites[sid] || mm >= rom.count(NARC.sprites)) continue;
      const name = SPRITE_ORIGINALS[sid] || data.sprites[sid]; // the search finds an original look by its name
      const follower = /FOLLOWER|TSURE/.test(name);
      this.sprites.push({ kind: 'sprite', key: `spr:${sid}`, sprite: Number(sid), mmodel: mm, name, title: spriteTitle(sid, name), group: follower ? 'Pokémon' : 'People' });
    }
    // ---- items
    this.items = Object.entries(data.items).filter(([id]) => Number(id) > 0).map(([id, name]) => ({ kind: 'item', key: `item:${id}`, item: Number(id), name, title: pretty(name, 'ITEM_') }));
  }

  // ------------------------------------------------------- building placements
  // events of a map header (cached)
  events(mapId) {
    this.evCache ||= new Map();
    if (!this.evCache.has(mapId)) {
      let ev = { bgs: [], objects: [], warps: [], coords: [] };
      try { ev = parseEvents(this.rom.member(NARC.events, this.data.maps[mapId].eventsBank)); } catch { /* none */ }
      this.evCache.set(mapId, ev);
    }
    return this.evCache.get(mapId);
  }

  box(model) {
    this.boxCache ||= new Map();
    if (!this.boxCache.has(model)) {
      let b = null;
      try { const i = parseBmd(this.rom.member(NARC.buildModels, model).slice()).info; b = { x: i.box.x * i.box.scale, y: i.box.y * i.box.scale, z: i.box.z * i.box.scale, w: i.box.w * i.box.scale, h: i.box.h * i.box.scale, d: i.box.d * i.box.scale }; } catch { /* none */ }
      this.boxCache.set(model, b);
    }
    return this.boxCache.get(model);
  }

  isDoorModel(model) { return /door/i.test(this.buildings[model] ? this.buildings[model].name : ''); }

  // a block's buildings as editor objects: each building with its footprint (collision
  // cells it adds), the door models in front of it, and the warps on its door tiles.
  // Positions in tiles of the block (fractions kept).
  placements(blk) {
    this.plCache ||= new Map();
    const key = `${blk.land}:${blk.map}:${blk.mx}:${blk.mz}`;
    if (this.plCache.has(key)) return this.plCache.get(key);
    const L = parseLand(this.rom.member(NARC.land, blk.land));
    const beh = this.data.behaviors;
    const ev = this.events(blk.map);
    const ox = blk.mx * 32, oz = blk.mz * 32; // warps are in tiles of the map's matrix
    const list = L.buildings.map((b) => ({ model: b.model, x: (b.x + 256) / 16, z: (b.z + 256) / 16, y: b.y }));
    const doors = list.filter((b) => this.isDoorModel(b.model));
    const out = [];
    for (const b of list) {
      if (this.isDoorModel(b.model)) continue;
      const box = this.box(b.model);
      const fp = [], warps = [];
      if (box) {
        const x0 = b.x + box.x / 16, x1 = b.x + (box.x + box.w) / 16, z0 = b.z + box.z / 16, z1 = b.z + (box.z + box.d) / 16;
        for (const [tx, tz, v] of footprintTiles(L, beh, b, box)) {
          fp.push([tx + 0.5 - b.x, tz + 0.5 - b.z, v]);
          const w = ev.warps.find((w) => w.x === ox + tx && w.z === oz + tz);
          if (w) warps.push({ dx: tx + 0.5 - b.x, dz: tz + 0.5 - b.z, map: w.map, anchor: w.anchor });
        }
        // door models in or just in front of the box
        for (const d of doors) {
          if (d.used) continue;
          if (d.x >= x0 - 1 && d.x <= x1 + 1 && d.z >= z0 - 1 && d.z <= z1 + 1.5) { d.used = true; b.doors = (b.doors || []).concat([{ model: d.model, dx: d.x - b.x, dz: d.z - b.z, dy: d.y - b.y }]); }
        }
      }
      out.push({ ...b, footprint: fp, warps, doors: b.doors || [] });
    }
    // a blocked tile under the boxes of two buildings (the Valencia landmark sites stand close: the cathedral's box
    // covers the Miguelete's east tiles) belongs to the buildings that draw something there; a tile where none of them
    // draws anything stays with all (a shared wall between two houses)
    const claims = new Map();
    for (const o of out) for (const [dx, dz] of o.footprint) { const k = `${Math.floor(o.x + dx)},${Math.floor(o.z + dz)}`; claims.set(k, (claims.get(k) || []).concat(o)); }
    for (const [k, who] of claims) {
      if (who.length < 2) continue;
      const [tx, tz] = k.split(',').map(Number);
      const standing = who.filter((o) => this.groundTiles(o.model).has(`${Math.floor(tx - o.x)},${Math.floor(tz - o.z)}`));
      if (!standing.length || standing.length === who.length) continue;
      for (const o of who) if (!standing.includes(o)) o.footprint = o.footprint.filter(([dx, dz]) => Math.floor(o.x + dx) !== tx || Math.floor(o.z + dz) !== tz);
    }
    this.plCache.set(key, out);
    return out;
  }

  /** The tiles of a model (relative to its origin, "i,j" of 16-unit tiles) where it draws anything. */
  groundTiles(model) {
    this.gtCache ||= new Map();
    if (!this.gtCache.has(model)) {
      const out = new Set();
      try {
        for (const p of modelMesh(this.rom.member(NARC.buildModels, model).slice()).polys) {
          const xs = p.v.map((q) => q.x), zs = p.v.map((q) => q.z);
          for (let j = Math.floor(Math.min(...zs) / 16); j < Math.ceil(Math.max(...zs) / 16); j++) for (let i = Math.floor(Math.min(...xs) / 16); i < Math.ceil(Math.max(...xs) / 16); i++) out.add(`${i},${j}`);
        }
      } catch { /* no model */ }
      this.gtCache.set(model, out);
    }
    return this.gtCache.get(model);
  }

  /**
   * The tiles (tz * 32 + tx) of a land block that its own buildings cover (their footprints, as placements finds
   * them). A tile painted from there gets no collision from a building that is not on the map (compile.mjs).
   */
  buildingTiles(land) {
    this.btCache ||= new Map();
    if (!this.btCache.has(land)) {
      const L = parseLand(this.rom.member(NARC.land, land)), out = new Set();
      for (const raw of L.buildings) {
        const b = { model: raw.model, x: (raw.x + 256) / 16, z: (raw.z + 256) / 16 }, box = !this.isDoorModel(b.model) && this.box(b.model);
        if (box) for (const [tx, tz] of footprintTiles(L, this.data.behaviors, b, box)) out.add(tz * 32 + tx);
      }
      this.btCache.set(land, out);
    }
    return this.btCache.get(land);
  }

  // a model's footprint, door models and door warps, from its first use in the game
  canonical(model) {
    this.canCache ||= new Map();
    if (this.canCache.has(model)) return this.canCache.get(model);
    let found = null;
    for (const blk of this.blocks) {
      const p = this.placements(blk).find((q) => q.model === model);
      if (p) { found = p; break; }
    }
    const c = found ? { footprint: found.footprint, doors: found.doors, warps: found.warps, frac: [found.x % 1, found.z % 1], y: found.y }
      : { footprint: [], doors: [], warps: [], frac: [0, 0], y: 0 };
    // Houses baked into original ground have no prop placement to copy.
    // Their standalone models still need solid walls when placed in the editor.
    if (!found && /_h\d/.test(this.buildings.find(b => b.model === model)?.name || '')) {
      const box = this.box(model);
      if (box) for (let z = Math.ceil(box.z / 16 - .5); z <= Math.floor((box.z + box.d) / 16 - .5); z++) {
        for (let x = Math.ceil(box.x / 16 - .5); x <= Math.floor((box.x + box.w) / 16 - .5); x++) c.footprint.push([x + .5, z + .5, 0x8000]);
      }
    }
    this.canCache.set(model, c);
    return c;
  }

  // the material names of an area texture animation (a/1/4/0), in track order
  animNames(id) {
    this.animCache ||= new Map();
    if (id === 0xFFFF || id === undefined) return null;
    if (!this.animCache.has(id)) {
      let names = null;
      try {
        const b = this.rom.member('a/1/4/0', id).slice();
        const dv = new DataView(b.buffer);
        const blk = dv.getUint32(16, true);
        const anims = readDict(b, blk + 8);
        names = readDict(b, blk + dv.getUint32(anims[0].at, true) + 8).map((m) => m.name);
      } catch { names = null; }
      this.animCache.set(id, names);
    }
    return this.animCache.get(id);
  }

  // the first building texture set that has a texture (room models of other interiors), or -1
  bldSetWith(name) {
    if (!this.bldTextureSource) {
      this.bldTextureSource = new Map();
      for (let i = 0; i < this.rom.count(NARC.buildTex); i++) for (const t of this.texSet('bld', i)?.textures || []) if (!this.bldTextureSource.has(t.name)) this.bldTextureSource.set(t.name, i);
    }
    return this.bldTextureSource.get(name) ?? -1;
  }

  // A few standalone models share textures with baked ground geometry.
  groundTextureSets(names) {
    if (this.groundTextureSourceIds) return [...new Set([...names].map(n => this.groundTextureSourceIds.get(n))
      .filter(Number.isInteger))].map(id => this.texSet('map', id)).filter(Boolean);
    if (!this.groundTextureSource) {
      this.groundTextureSource = new Map();
      for (let i = 0; i < this.rom.count(NARC.mapTex); i++) {
        const set = this.texSet('map', i);
        for (const t of set?.textures || []) if (!this.groundTextureSource.has(t.name)) this.groundTextureSource.set(t.name, set);
      }
    }
    return [...new Set([...names].map(n => this.groundTextureSource.get(n)).filter(Boolean))];
  }
}
