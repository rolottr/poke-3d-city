// doc.mjs - map document model and .hgm-map / .hg-map.json loader.
//
// A map is a grid of blocks (1 to 8 each way, 32 x 32 tiles each). Each block is
// a land block of the game (its ground, collision and heights), optionally with
// painted tiles on top. Buildings, people, items, signs, doors and triggers are
// objects on tiles. The file holds ids and names of game data, never ROM bytes.
//
// Coordinates: tiles from the map's top-left corner (x east, z south).

import { decodeMapBinary, isMapBinary } from './map-binary.mjs';

const FORMAT = 'hg-map';
const VERSION = 1;
export const BLOCK = 32;
export const MAX_BLOCKS = 8;

const DIRS = ['up', 'down', 'left', 'right'];          // game direction 0..3

let seq = 0;
export const newId = () => `${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function defaultSettings() {
  return {
    template: 60,           // the map header whose look starts the map (area, light, battle background)
    music: 1001,            // SEQ_SILENCE_FIELD
    musicNight: 1001,
    weather: 0,
    wild: 255,              // encounter table bank, 255 = no wild Pokemon
    battleBg: 0,
    mapsec: 126,            // name sign: MAPSEC_NEW_BARK_TOWN
    bike: true,
    time: 'clock',          // clock | morning | day | evening | night
    player: 'GOLD',
    money: 3000,
    party: [{ species: 155, level: 10 }],
  };
}

export function newDoc(w = 2, h = 2, name = 'My map') {
  return {
    format: FORMAT, version: VERSION, id: newId(), name,
    width: w, height: h,
    cells: new Array(w * h).fill(null),   // { land, area } | null (empty)
    tiles: {},                             // painted tiles: "x,z" -> stamp (terrain step)
    buildings: [],                         // { id, model, x, z, y? }  x, z: model origin in tiles (fractions allowed)
    people: [],                            // { id, kind, sprite, x, z, dir, move, text, item, items }
    signs: [],                             // { id, x, z, text }
    doors: [],                             // { id, x, z, map, warp }
    triggers: [],                          // { id, x, z, w, h, text }
    spawn: { x: 16, z: 16, dir: 'down' },
    settings: defaultSettings(),
    modified: Date.now(),
  };
}

// all placed things, with their list
function allObjects(doc) {
  return [
    ...(doc.streetfronts||[]).map(o=>({list:'streetfronts',o})),
    ...doc.buildings.map((o) => ({ list: 'buildings', o })),
    ...doc.people.map((o) => ({ list: 'people', o })),
    ...doc.signs.map((o) => ({ list: 'signs', o })),
    ...doc.doors.map((o) => ({ list: 'doors', o })),
    ...doc.triggers.map((o) => ({ list: 'triggers', o })),
  ];
}

// ------------------------------------------------------------------ the file
export function fromFile(input) {
  const d = typeof input === 'string'
    ? JSON.parse(input)
    : isMapBinary(input)
      ? decodeMapBinary(input)
      : JSON.parse(new TextDecoder().decode(input));
  if (!d || d.format !== FORMAT) throw new Error('This is not a HeartGold map file (.hgm-map / .hg-map.json).');
  if (d.version > VERSION) throw new Error(`The map file is version ${d.version}; this editor reads version ${VERSION}.`);
  if (!Number.isInteger(d.width) || !Number.isInteger(d.height) || d.width < 1 || d.height < 1 || d.width > MAX_BLOCKS || d.height > MAX_BLOCKS) throw new Error(`Map size must be 1 to ${MAX_BLOCKS} blocks on each side.`);
  const base = newDoc(d.width, d.height, d.name);
  const doc = { ...base, ...d, settings: { ...defaultSettings(), ...(d.settings || {}) } };
  if (!Array.isArray(doc.cells) || doc.cells.length !== doc.width * doc.height) throw new Error('The map file is damaged: the block list does not match the map size.');
  for (const c of doc.cells) for (const floor of [c?.underlay, c?.groundBase]) {
    if (!floor) continue;
    if (!Number.isInteger(floor.land) || floor.land < 0 || !Number.isFinite(floor.height)) throw new Error('A block has an invalid visual underlay.');
    if (floor.margin !== undefined && (!Array.isArray(floor.margin) || floor.margin.length !== 4 || floor.margin.some(n => !Number.isInteger(n) || n < 0 || n > 4))) throw new Error('A block has an invalid visual border.');
  }
  for (const k of ['buildings', 'people', 'signs', 'doors', 'triggers']) doc[k] = Array.isArray(doc[k]) ? doc[k].map((o) => ({ id: o.id || newId(), ...o })) : [];
  doc.tiles = doc.tiles && typeof doc.tiles === 'object' ? doc.tiles : {};
  const finite = n => typeof n === 'number' && Number.isFinite(n);
  const inside = o => finite(o.x) && finite(o.z) && o.x >= 0 && o.z >= 0 && o.x < doc.width * BLOCK && o.z < doc.height * BLOCK;
  if (!inside(doc.spawn) || !DIRS.includes(doc.spawn.dir)) throw new Error('The start point must be inside the map.');
  if (doc.guide) {
    const g=doc.guide, pair=p=>Array.isArray(p)&&p.length===2&&inside({x:p[0],z:p[1]});
    if (!Array.isArray(g.areas)||g.areas.length>64||g.areas.some(a=>!Array.isArray(a)||a.length!==4||!a.every(finite)||a[0]<0||a[1]<0||a[2]<=0||a[3]<=0||a[0]+a[2]>doc.width*BLOCK||a[1]+a[3]>doc.height*BLOCK) ||
        !Array.isArray(g.bridge)||g.bridge.length>64||!g.bridge.every(pair) ||
        !Array.isArray(g.stops)||g.stops.length>64||g.stops.some(k=>typeof k!=='string'||!doc.landmarks?.some(p=>p.key===k&&inside(p)))) throw new Error('The landmark guide has an invalid location.');
  }
  const coast=doc.settings.retainingWalls?.coast;
  if(coast&&(!Number.isInteger(coast.land)||coast.land<0||!Number.isInteger(coast.area)||coast.area<0||typeof coast.texture!=='string'))throw new Error('The coastal cliff has an invalid source.');
  if (doc.settings.retainingWalls && (!Number.isInteger(doc.settings.retainingWalls.land)||doc.settings.retainingWalls.land<0||typeof doc.settings.retainingWalls.texture!=='string')) throw new Error('The retaining wall has an invalid source.');
  if (doc.settings.shoreline && (!Number.isInteger(doc.settings.shoreline.land)||doc.settings.shoreline.land<0||typeof doc.settings.shoreline.texture!=='string'||!finite(doc.settings.shoreline.level)||doc.settings.shoreline.level>=0)) throw new Error('The shoreline has an invalid source or height.');

  if(doc.sfEditedTiles && (typeof doc.sfEditedTiles!=='object'||Object.keys(doc.sfEditedTiles).some(k=>!/^\d+,\d+$/.test(k)||!inside({x:Number(k.split(',')[0]),z:Number(k.split(',')[1])}))))throw Error('An edited surface has invalid coordinates.');

  const forms=doc.settings.landforms;
  if(forms){
    const rect=r=>r&&[r.x0,r.z0,r.x1,r.z1].every(Number.isInteger)&&r.x0>=0&&r.z0>=0&&r.x1<=doc.width*BLOCK&&r.z1<=doc.height*BLOCK&&r.x1>r.x0&&r.z1>r.z0&&finite(r.depth)&&r.depth>0;
    if(!['basins','decks','stairs'].every(key=>Array.isArray(forms[key])&&forms[key].every(rect)))throw new Error('A landform has invalid bounds or depth.');
    if(forms.stairs.some(r=>!['north','south','east','west'].includes(r.up)))throw new Error('A stair direction is invalid.');
    if(forms.decks.some(r=>r.pierRows!==undefined&&(!Array.isArray(r.pierRows)||r.pierRows.some(z=>!Number.isInteger(z)||z<r.z0||z>=r.z1))))throw new Error('A bridge support row is invalid.');
    if(!forms.wall||!Number.isInteger(forms.wall.land)||forms.wall.land<0||typeof forms.wall.texture!=='string'||!forms.floor||!Number.isInteger(forms.floor.land)||forms.floor.land<0||![forms.floor.sx,forms.floor.sz].every(v=>Number.isInteger(v)&&v>=0&&v<32))throw new Error('A landform material source is invalid.');
  }

  const ids = new Set();
  for (const { list, o } of allObjects(doc)) {
    const owned = list === 'buildings' && Number.isInteger(o.cell) && o.cell >= 0 && o.cell < doc.cells.length && finite(o.x) && finite(o.z) && Math.abs(o.x - (o.cell % doc.width) * BLOCK) <= BLOCK * 2 && Math.abs(o.z - Math.floor(o.cell / doc.width) * BLOCK) <= BLOCK * 2;
    if (!inside(o) && !owned) throw new Error('An object is outside the map.');
    if (ids.has(o.id)) throw new Error('Two objects have the same ID.');
    ids.add(o.id);
    if(list==='streetfronts'&&(![o.width,o.depth,o.angle,o.stories].every(finite)||o.width<=0||o.width>32||o.depth<=0||o.depth>32||o.stories<1||o.stories>12||!Array.isArray(o.footprint)||o.footprint.some(p=>!Array.isArray(p)||p.length!==2||!p.every(Number.isInteger))))throw Error('A street shop has invalid dimensions or collision.');
    if (list !== 'streetfronts' && o.footprint !== undefined && (!Array.isArray(o.footprint) || o.footprint.length>4096 || o.footprint.some(c=>!Array.isArray(c)||c.length!==3||!finite(c[0])||!finite(c[1])||Math.abs(c[0])>256||Math.abs(c[1])>256||!Number.isInteger(c[2])||c[2]<0||c[2]>65535))) throw new Error('A building has an invalid collision footprint.');
    if (list === 'buildings' && o.footprintOverrides !== undefined &&
      (!Array.isArray(o.footprintOverrides) || o.footprintOverrides.length > 4096 ||
        o.footprintOverrides.some(c => !Array.isArray(c) || c.length !== 3 || !finite(c[0]) || !finite(c[1]) ||
          Math.abs(c[0]) > 256 || Math.abs(c[1]) > 256 || !Number.isInteger(c[2]) || c[2] < 0 || c[2] > 65535) ||
        new Set(o.footprintOverrides.map(([dx, dz]) => `${dx},${dz}`)).size !== o.footprintOverrides.length))
      throw new Error('A building has invalid collision overrides.');
    if (list === 'doors' && o.destination !== undefined) {
      const name = o.destination, valid = s => typeof s === 'string' && !!s.trim() && s.length <= 80;
      if (!(valid(name) || name && typeof name === 'object' && !Array.isArray(name)
        && Object.keys(name).every(key => key === 'en' || key === 'es')
        && ['en', 'es'].every(key => valid(name[key]))))
        throw new Error('A door has an invalid destination title.');
    }
  }
  for (const [key,t] of Object.entries(doc.tiles)) {
    const [x,z] = key.split(',').map(Number);
    if ((t?.height!==undefined&&!finite(t.height)) || (t?.rampX!==undefined&&(!finite(t.rampX)||Math.abs(t.rampX)>1)) || (t?.rampZ!==undefined&&(!finite(t.rampZ)||Math.abs(t.rampZ)>1))) throw new Error('A terrain tile has an invalid height or slope.');
    if (t?.fringe !== undefined && (!Number.isInteger(t.fringe) || t.fringe < 1 || t.fringe > 255)) throw new Error('A terrain tile has an invalid grass fringe.');
    if (!/^\d+,\d+$/.test(key) || !inside({x,z}) || !t || (t.land !== undefined && (!Number.isInteger(t.land) || t.land < 0 || !Number.isInteger(t.sx) || !Number.isInteger(t.sz) || t.sx < 0 || t.sx > 31 || t.sz < 0 || t.sz > 31))) throw new Error('A terrain tile has invalid coordinates.');
  }
  if (doc.transport && !Array.isArray(doc.transport)) throw new Error('The transport stop list is invalid.');
  for (const r of doc.transport || []) {
    if (!inside(r.from) || !Number.isInteger(r.to?.map) || r.to.map<1 || r.to.map>=540 || (r.to.map===538 ? r.local!==true||!inside(r.to) : r.local===true) || !Number.isInteger(r.to.x) || !Number.isInteger(r.to.z) || r.to.x<0 || r.to.z<0 || r.to.x>2047 || r.to.z>2047) throw new Error('A transport route has an invalid stop.');
  }
  return doc;
}
