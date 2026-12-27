// Export a compiled world into the retained native simulation. The scene
// renderer consumes compileScene's render resources without this export step.
import {mapNameBank, MAP_NAMES_BANK} from './map-name.mjs';
import {NARC, buildLand} from './rom.mjs';
import {buildBtx} from './nitro.mjs';
import {buildEvents} from './events.mjs';
import {buildScripts} from './script.mjs';
import {writeBmd, encodeTerrain, buildBdhc} from './terrain.mjs';
import {compileScene} from './compile-scene.mjs';
import {compiledSurfaces} from './compiled-surfaces.mjs';
export {compileScene} from './compile-scene.mjs';

const own = (live, path, k = 0) => live.info.narcs[path].first + k;
const EMPTY_IMAGES = {textures: [], palettes: []};
let emptyGround;

const PROPS_PER_BLOCK = 128;
const GROUND_MODEL_BYTES = 0x30000;

function encodeTextures(parts) {
  if (parts.textures.length > 255 || parts.palettes.length > 255) throw new Error('This map has too many textures for the current map loader.');
  return buildBtx(parts.textures, parts.palettes);
}

export function exportNativeMap(world, live, cat, {lang = 'en', visuals = true} = {}) {
  const {doc, template, tArea, models, lands, perms, bList, warnings, tileHeights, buildingImages, groundImages} = world;
  const s = doc.settings, data = cat.data, W = doc.width, H = doc.height;
  const members = {}, put = (path, id, bytes) => { (members[path] ||= new Map()).set(id, bytes); };
  const surfaces=compiledSurfaces(world.grounds,W,H,doc.cells).surfaces.filter(p=>p.permission!==undefined);
  const surfaceAttributes=new Uint8Array(surfaces.length*32),surfaceView=new DataView(surfaceAttributes.buffer);
  surfaces.forEach((p,i)=>[p.x0,p.z0,p.x1,p.z1,p.gx,p.gz,p.h].forEach((v,k)=>surfaceView.setInt32(i*32+k*4,Math.round(v*4096),true)));
  surfaces.forEach((p,i)=>surfaceView.setUint32(i*32+28,p.permission,true));
  if (visuals && models.length > 249) warnings.push(`${models.length} different building models; the render object pool fits 249`);
  if (!visuals) emptyGround ||= writeBmd([], [], 'external-scene', 1);
  const nativeModelsList = visuals ? models : [];
  const list = new Uint8Array((2 + 2 * nativeModelsList.length + 3) & ~3);
  const lv = new DataView(list.buffer);
  lv.setUint16(0, nativeModelsList.length, true);
  nativeModelsList.forEach((m, i) => lv.setUint16(2 + 2 * i, m, true));
  const AREA = own(live, NARC.area), BSET = own(live, NARC.buildList), MTEX = own(live, NARC.mapTex);
  if (own(live, NARC.buildTex) !== BSET) throw new Error('the editor building list and texture set ids differ');
  const area = new Uint8Array(8);
  const av = new DataView(area.buffer);
  av.setUint16(0, BSET, true); av.setUint16(2, MTEX, true); av.setUint16(4, tArea.unk4, true); av.setUint16(6, tArea.light, true);
  put(NARC.area, AREA, area);
  put(NARC.buildList, BSET, list);
  put(NARC.buildTex, BSET, encodeTextures(visuals ? buildingImages : EMPTY_IMAGES));
  const nativeModels = lands.map(L => L ? (visuals ? encodeTerrain(L.model) : emptyGround) : null);
  const landIds = live.owned(NARC.land);
  const cfgLand = [], cfgAlt = [];
  doc.cells.forEach((c, i) => {
    if (!c) { cfgLand.push(0xFFFF); cfgAlt.push(0); return; }
    const L = lands[i];
    if (visuals && bList[i].length > PROPS_PER_BLOCK) throw new Error(`Block ${i % W + 1}, ${Math.floor(i / W) + 1} has more than ${PROPS_PER_BLOCK} props, including doors. Remove some before Play.`);
    const bytes = buildLand({ extra: L.extra, perm: perms[i], buildings: visuals ? bList[i] : [], model: nativeModels[i], bdhc: L.planes ? buildBdhc(L.planes) : L.bdhc });
    // the game loads a block's ground model into a buffer of GROUND_MODEL_BYTES
    if (nativeModels[i].length > GROUND_MODEL_BYTES) throw new Error(`Block ${i % W + 1}, ${Math.floor(i / W) + 1} exceeds the ground limit (${nativeModels[i].length} / ${GROUND_MODEL_BYTES} bytes). Undo or use a smaller stamp.`);
    put(NARC.land, landIds[i], bytes);
    cfgLand.push(landIds[i]);
    cfgAlt.push(c.alt || 0);
  });

  const mapTex = encodeTextures(visuals ? groundImages : EMPTY_IMAGES);
  put(NARC.mapTex, MTEX, mapTex);

  // ---- events, scripts and messages
  const sc = buildScripts(doc, cat, lang);
  const ev = {
    bgs: sc.bgs,
    objects: sc.objects,
    warps: doc.doors.map((d) => ({ x: Math.floor(d.x), z: Math.floor(d.z), map: d.map, anchor: d.anchor || 0, y: 0 })),
    coords: sc.coords,
  };
  const EVENTS = own(live, NARC.events), SCRIPTS = own(live, NARC.scripts), SHEADER = own(live, NARC.scripts, 1), MSG = own(live, NARC.msg);
  const eventBytes = buildEvents(ev);
  put(NARC.events, EVENTS, eventBytes);
  put(NARC.scripts, SCRIPTS, sc.scripts);
  put(NARC.scripts, SHEADER, sc.header);
  put(NARC.msg, MSG, sc.messages);
  put(NARC.msg, MAP_NAMES_BANK, mapNameBank(live.mapNames, s.mapsec ?? template.mapsec, doc.name, data.charmap));
  let wildBank = 255;
  if (s.wild !== 255 && s.wild !== undefined) {
    if (s.wildTable) { put(NARC.wild, own(live, NARC.wild), s.wildTable); wildBank = own(live, NARC.wild); }
    else wildBank = s.wild;
  }
  return {
    warnings,
    surfaceAttributes,
    members,
    grounds: lands.map((land,i)=>land?{...land,model:nativeModels[i],perm:perms[i]}:null),
    tileHeights,
    models: nativeModels,
    mapTex,
    config: {
      gridW: W, gridH: H, land: cfgLand, altitude: cfgAlt,
      wildBank, areaBank: AREA, moveModelBank: template.moveModelBank,
      scriptsBank: SCRIPTS, scriptHeaderBank: SHEADER, msgBank: MSG,
      dayMusic: 1001, nightMusic: 1001, eventsBank: EVENTS, // SEQ_SILENCE_FIELD (BGM played by Web Audio)
      mapsec: s.mapsec ?? template.mapsec, weather: s.weather | 0, cameraType: template.cameraType, battleBg: s.battleBg ?? template.battleBg,
      flags: (s.bike ? 1 : 0) | 2,
      hour1: ({ morning: 7, day: 12, evening: 18, night: 22 }[s.time] ?? -1) + 1,
    },
  };
}
