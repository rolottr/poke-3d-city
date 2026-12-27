// Build a world description from authored map data and source assets. No native
// archive slots, vertex buffers, event buffers, or texture dictionaries are written.
import {NARC, parseLand} from './rom.mjs';
import {textureParts, paletteParts, parseBmd, decodeTexture, renameModelTextures} from './nitro.mjs';
import {BLOCK} from './doc.mjs';
import {paintBlock, animatedModel, offsetLand, aliasGroundTextures, underlayLand, retainingWallFaces, treeTextureMetric, modelMesh, composeTerrain, terrainModel, landPlanes, unpackLand, cropEdges} from './terrain.mjs';
import {applyLandforms,landformOffset} from './landforms.mjs';
import {applySFCoastLayers} from './sf-coast-layers.mjs';
import {recolorPalettes, usedIndices} from './recolor.mjs';
import {fringeTextureParts, fringeTextureName, fringeMaterial, fringeQuads, fringeVariant, sampleLawn, STRAIGHT} from './fringe.mjs';

const animatedCache = new Map();

/**
 * The ground textures that the field animates frame by frame (FieldTextureManager_LoadTexture, asm
 * overlay_01_021EAFD4.s), from a/1/3/9 member 0: a count, then 0x34 bytes an entry with the texture's name first (the
 * sea's glints and waves, sea rocks, flowers). The game copies each frame to the DS's texture VRAM at the map texture
 * set's address; an editor map's set is on a texture page (docs/customization/native.md#field-texture-pages-and-palettes),
 * so the frames land on the people's looks in banks A and B, and those people draw scrambled (settings.stillTextures).
 */
export function frameAnimatedTextures(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), names = [];
  for (let i = 0, n = dv.getUint32(0, true); i < n && 4 + 0x34 * (i + 1) <= bytes.length; i++) {
    const at = 4 + 0x34 * i;
    names.push(String.fromCharCode(...bytes.subarray(at, at + 16)).replace(/\0[\s\S]*$/, ''));
  }
  return names;
}
/** The name of a frame-animated texture's still copy (a texture name has 16 bytes at most). */
export const stillName = (name) => `${name.slice(0, 13)}_st`;

// merge texture sets: the first set that has a name wins
// a frame of a texture animation (msp_002.2, its palette msp_002.2_pl): the base name of its frames (msp_002)
const frameBase = (name) => /^(.+)\.\d+(?:_pl)?$/.exec(name)?.[1];
// extra: { textures, palettes } parts made by the editor (grass fringes), added after the sets'
// recolor: palette -> model palette (settings.recolor, recolor.mjs)
function collectTextures(sets, want, extra = null, recolor = null) {
  const tex = new Map(), pal = new Map();
  // a material names the first frame of an animated texture (msp_002.1); the animation shows the others, so they come too
  const wanted = (names, name) => !want || names.has(name) || !!want.frames?.has(frameBase(name));
  // a day palette's night twin (<name>_n, mods/kit/night.py) comes with it: no material names it, the field swaps it in
  // at night (game/night_lights.c)
  const night = (name) => !!want?.pal.has(name.replace(/_n$/, '')) && name.endsWith('_n');
  for (const set of sets) {
    if (!set) continue;
    for (const t of set.textures) if (!tex.has(t.name) && wanted(want?.tex, t.name)) tex.set(t.name, textureParts(set, t));
    for (const p of set.palettes) if (!pal.has(p.name) && (wanted(want?.pal, p.name) || night(p.name))) pal.set(p.name, paletteParts(set, p));
  }
  // the indices that the map's textures use with a palette (want.pairs: palette -> texture names of the materials)
  const usedOf = (name) => {
    const all = [...(want?.pairs?.get(name) || [])].map((t) => usedIndices(tex.get(t))).filter(Boolean);
    return all.length ? new Set(all.flatMap((u) => [...u])) : null;
  };
  recolorPalettes(pal, recolor, (name) => {
    for (const set of sets) { const p = set?.palettes.find((q) => q.name === name); if (p) return paletteParts(set, p); }
    return null;
  }, usedOf);
  for (const t of extra?.textures || []) tex.set(t.name, t);
  for (const p of extra?.palettes || []) pal.set(p.name, p);
  return {textures: [...tex.values()], palettes: [...pal.values()]};
}

export function compileScene(doc, cat, {unpacked = true} = {}) {
  const rom = cat.rom, data = cat.data, s = doc.settings, scene = unpacked;
  const template = data.maps[s.template] || data.maps[60];
  const warnings = [];
  // ---- area: ground textures of every source area, buildings of the map
  const paintsOf = new Map(); // cell -> painted tiles in block tiles
  for (const [k, t] of Object.entries(doc.tiles || {})) {
    if (!t || (t.land === undefined && !t.void)) continue;
    const [x, z] = k.split(',').map(Number);
    const i = Math.floor(z / BLOCK) * doc.width + Math.floor(x / BLOCK);
    if (!doc.cells[i]) continue;
    if (!paintsOf.has(i)) paintsOf.set(i, []);
    // a void tile: no ground and no collision way through (black, as outside the map)
    if (t.void) paintsOf.get(i).push({ key: k, tx: x % BLOCK, tz: z % BLOCK, voidTile: true });
    else paintsOf.get(i).push({ key: k, tx: x % BLOCK, tz: z % BLOCK, land: t.land, sx: t.sx, sz: t.sz, area: t.area, uv: t.uv, height: t.height, rampX: t.rampX || 0, rampZ: t.rampZ || 0, plate: t.plate || 0, a: t.a || [t.sx, t.sz, x, z] });
    // Original land blocks can contain plaza floors and tree cards beyond a
    // block edge. Cut that overlap too, without copying the neighbouring tile.
    const bx=Math.floor(x/BLOCK),bz=Math.floor(z/BLOCK);
    for(let nz=bz-1;nz<=bz+1;nz++)for(let nx=bx-1;nx<=bx+1;nx++){
      if(nx<0||nz<0||nx>=doc.width||nz>=doc.height||(nx===bx&&nz===bz))continue;
      const tx=x-nx*BLOCK,tz=z-nz*BLOCK,j=nz*doc.width+nx;
      if(!doc.cells[j]||tx< -8||tz< -8||tx>=BLOCK+8||tz>=BLOCK+8)continue;
      if(!paintsOf.has(j))paintsOf.set(j,[]);
      paintsOf.get(j).push({tx,tz,area:t.area,eraseOnly:true});
    }
  }
  const areas = [...new Set([...doc.cells.filter(Boolean).map((c) => c.area), ...[...paintsOf.values()].flat().map((p) => p.area).filter((a) => a !== undefined)])];
  for (const base of [s.groundBase, ...doc.cells.map(c => c?.groundBase)]) if (base && !areas.includes(base.area)) areas.push(base.area);
  if(doc.districts?.market)for(const land of [69,60,861,208]){const area=cat.blocks.find(b=>b.land===land)?.area;if(area!==undefined&&!areas.includes(area))areas.push(area);}
  const templateArea = doc.source?.areaBank ?? template.areaDataBank;
  const tArea = cat.area(templateArea);
  if (!areas.length) areas.push(templateArea);
  // An indoor area (area data byte 6 = 0) takes its building models from the room archive and
  // their textures from the source interior's building set. Its props keep the source collision.
  const indoor = (tArea.light & 0xFF) === 0;
  const models = [...new Set([...doc.buildings.flatMap((b) => [b.model, ...(b.doors || []).map((d) => d.model)]),...(doc.backgroundDistrict?.buildings||[]).map(b=>b.model)])];
  // The area load takes one render object for each model, from a pool of 255 on editor maps
  // (docs/features/map-editor.md#render-objects). Keep room for the props that scripts add.
  const want = { tex: new Set(), pal: new Set(), frames: new Set() };
  const bSets = new Set();
  for (const m of models) {
    if (scene && !indoor && (cat.modernCache?.has(m) || cat.modern?.[m])) continue;
    try {
      const md = parseBmd(rom.member(indoor ? NARC.roomModels : NARC.buildModels, m).slice());
      for (const mat of md.materials) { if (mat.tex) want.tex.add(mat.tex); if (mat.pltt) want.pal.add(mat.pltt); if (frameBase(mat.tex || '')) want.frames.add(frameBase(mat.tex)); }
    } catch { warnings.push(`building model ${m} is missing`); }
    if (!indoor && cat.setOf[m] >= 0) bSets.add(cat.setOf[m]);
  }
  if (indoor) {
    for (const a of areas) bSets.add(cat.area(a).buildSet);
    // a room model of another interior: a building set that has its textures
    const names = new Set([...bSets].flatMap((n) => cat.texSet('bld', n)?.textures.map((t) => t.name) || []));
    for (const n of want.tex) if (!names.has(n) && cat.bldSetWith(n) >= 0) bSets.add(cat.bldSetWith(n));
  }
  // Some original houses (Goldenrod ko_h02) are baked into terrain. Their
  // standalone model uses the area's ground bank for its facade texture.
  const buildingImages = collectTextures([
    ...[...bSets].map((n) => cat.texSet('bld', n)),
    ...cat.groundTextureSets(want.tex),
  ], want);



  const treeMetrics=new Map(),treeSets=areas.map(a=>cat.texSet('map',cat.area(a).mapTex)).filter(Boolean);
  for(const set of treeSets)for(const tex of set.textures)if(/tree/i.test(tex.name)&&!treeMetrics.has(tex.name))treeMetrics.set(tex.name,treeTextureMetric(set,tex));
  for(const [source,alias]of Object.entries(s.terrainAliases || {}))if(treeMetrics.has(alias.texture))treeMetrics.set(source,treeMetrics.get(alias.texture));

  // ---- land data per block
  const W = doc.width, H = doc.height;
  const animNames = cat.animNames(tArea.unk4);
  const floors = doc.cells.map(c => c?.groundBase || s.groundBase);
  const baseFloors = floors.map(f => f ? parseLand(rom.member(NARC.land, f.land).slice()) : null);
  const lands = doc.cells.map(c => {
    if (!c) return null;
    let original = parseLand(rom.member(NARC.land,c.land).slice());
    if (scene) original = unpackLand(original);
    if (scene) original.model = terrainModel(original.model);
    const land=offsetLand(original,c.offsetY || 0);
    return land;
  });
  // settings.edgeCrop: the sides of each block that are the edge of the map (no block of the map beyond them). Its ground
  // is cut there and the open sides get black skirts (terrain.mjs cropEdges): what a native block draws past its tiles
  // (a rock, a cliff's lip) or below the map's level near a side (a lake's bed) does not show in the black. Opt-in: no
  // other map changes.
  const edgesOf = (i) => {
    if (!s.edgeCrop || !doc.cells[i]) return null;
    const x = i % W, z = Math.floor(i / W), none = (j, ok) => !ok || !doc.cells[j];
    const e = { n: none(i - W, z > 0), s: none(i + W, z < H - 1), w: none(i - 1, x > 0), e: none(i + 1, x < W - 1) };
    return e.n || e.s || e.w || e.e ? e : null;
  };
  // the area's texture animation moves materials by index: every land model gets its order
  if (animNames) {
    lands.forEach((L, i) => {
      if (!L || paintsOf.has(i)) return;
      const key = `${doc.cells[i].land}:${doc.cells[i].offsetY || 0}:${tArea.unk4}:${scene}`;
      if (!animatedCache.has(key)) { if (animatedCache.size > 256) animatedCache.clear(); animatedCache.set(key, animatedModel(L.model, animNames)); }
      lands[i] = { ...L, model: animatedCache.get(key) };
    });
  }
  const tileHeights = {}; // painted tile "x,z" -> the height its anchor meets
  const perms = lands.map((L, i) => {
    if (!L) return null;
    let p = L.perm.slice();
    // the source block's own buildings become objects: clear their collision
    if (!indoor) for (const pl of cat.placements(doc.cells[i])) {
      for (const [dx, dz] of pl.footprint) {
        const tx = Math.floor(pl.x + dx), tz = Math.floor(pl.z + dz);
        if (tx >= 0 && tz >= 0 && tx < BLOCK && tz < BLOCK) p[tz * BLOCK + tx] = 0;
      }
    }
    // painted tiles: their ground, heights and collision come from the source blocks
    const paints = paintsOf.get(i);
    if (paints && paints.length) {
      // the stamp sits on the map's ground: its anchor tile meets the ground there
      const srcCache = new Map();
      const srcLand = (id) => { if (!srcCache.has(id)) srcCache.set(id, parseLand(rom.member(NARC.land, id).slice())); return srcCache.get(id); };
      const hAt = (Lx, tx, tz) => groundAt(Lx, -256 + 16 * tx + 8, -256 + 16 * tz + 8);
      for (const pt of paints) {
        if (pt.eraseOnly || pt.voidTile) continue;
        const [asx, asz, atx, atz] = pt.a;
        const ai = Math.floor(atz / BLOCK) * W + Math.floor(atx / BLOCK);
        const tl = lands[ai] || L;
        const hs = hAt(srcLand(pt.land), asx, asz), ht = hAt(tl, atx % BLOCK, atz % BLOCK);
        pt.dy = hs !== null && (pt.height !== undefined || ht !== null) ? (pt.height ?? ht) - hs : 0;
        // the height the tile's anchor meets (null: the tile keeps its source height), for copies of an area
        tileHeights[pt.key] = hs !== null && (pt.height !== undefined || ht !== null) ? pt.height ?? ht : null;
      }
      // Paint cuts the underlay too. Adding it afterwards puts a second surface
      // below every path; shallow gaps (Valencia: 0.125) cause depth fighting.
      const base = baseFloors[i] ? underlayLand(L, baseFloors[i], doc.cells[i].groundBaseHeight ?? floors[i].height) : L;
      const out = paintBlock({ ...base, perm: p }, paints, srcLand, 'editmap', animNames, treeMetrics, edgesOf(i));
      lands[i] = out;
      p = out.perm;
      // a tile painted from under a building of its source block: that building is not on this map, so neither is
      // its collision (as for the source buildings of a cell above)
      if (!indoor) for (const pt of paints) if (!pt.eraseOnly && !pt.voidTile && cat.buildingTiles(pt.land).has(pt.sz * BLOCK + pt.sx)) p[pt.tz * BLOCK + pt.tx] = 0;
    }
    return p;
  });
  const setPerm = (x, z, v) => {
    const bx = Math.floor(x / BLOCK), bz = Math.floor(z / BLOCK);
    if (bx < 0 || bz < 0 || bx >= W || bz >= H) return;
    const p = perms[bz * W + bx];
    if (p) p[(z - bz * BLOCK) * BLOCK + (x - bx * BLOCK)] = v;
  };
  // painted collision (the terrain step writes tiles; here: walls and floors the user set)
  for (const [k, t] of Object.entries(doc.tiles || {})) {
    if (t && t.perm !== undefined) { const [x, z] = k.split(',').map(Number); setPerm(x, z, t.perm); }
  }
  // A map warp identifies the authored door on the outdoor scene. Link it to
  // the nearest door model on its building so the modern renderer can keep
  // the identity and play the imported one-shot clip on the native handoff.
  const authoredDoors = doc.doors || [], usedDoors = new Set();
  const doorFor = (building, child) => {
    const x = (building.x ?? 0) + (child.dx || 0), z = (building.z ?? 0) + (child.dz || 0);
    let match = null;
    for (const door of authoredDoors) {
      if (door.building !== building.id || usedDoors.has(door.id)) continue;
      const distance = (door.x - x) ** 2 + (door.z - z) ** 2;
      if (!match || distance < match.distance) match = {door, distance};
    }
    // Child offsets are model-local and may differ from the map warp by a
    // small amount. A larger gap means this is another decorative door.
    if (!match || match.distance > 1.5 ** 2) return null;
    usedDoors.add(match.door.id);
    const {id, map, x: doorX, z: doorZ, anchor} = match.door;
    return {id, map, x: doorX, z: doorZ, anchor: anchor || 0};
  };
  const bList = lands.map(() => []);
  for (const b of doc.buildings) {
    const bx = b.cell === undefined ? Math.floor(b.x / BLOCK) : b.cell % W, bz = b.cell === undefined ? Math.floor(b.z / BLOCK) : Math.floor(b.cell / W);
    if (bx < 0 || bz < 0 || bx >= W || bz >= H || !lands[bz * W + bx]) continue;
    const i = bz * W + bx;
    const lx = (b.x - bx * BLOCK) * 16 - 256, lz = (b.z - bz * BLOCK) * 16 - 256;
    const y = b.y ?? groundAt(lands[i], lx, lz) ?? 0;
    bList[i].push({ model: b.model, x: lx, y, z: lz });
    for (const d of b.doors || []) {
      const door = doorFor(b, d);
      bList[i].push({ model: d.model, x: lx + d.dx * 16, y: y + (d.dy || 0), z: lz + d.dz * 16, ...(door ? {door} : {}) });
    }
    if (!indoor) {
      const overrides = b.footprintOverrides && new Map(b.footprintOverrides.map(([dx, dz, value]) => [`${dx},${dz}`, value]));
      for (const [dx, dz, value] of (b.footprint ?? cat.canonical(b.model).footprint))
        setPerm(Math.floor(b.x + dx), Math.floor(b.z + dz), overrides?.get(`${dx},${dz}`) ?? value);
    }
  }
  applySFCoastLayers(doc,cat,lands);
  if (s.retainingWalls) {
    const source=modelMesh(parseLand(rom.member(NARC.land,s.retainingWalls.land).slice()).model);
    const material=source.materials.find(m=>m.tex===s.retainingWalls.texture);
    if(!material)throw new Error('The retaining-wall material is missing.');
    const coast=s.retainingWalls.coast;
    const coastMaterial=coast&&modelMesh(parseLand(rom.member(NARC.land,coast.land).slice()).model).materials.find(m=>m.tex===coast.texture);
    if(coast&&!coastMaterial)throw new Error('The coastal cliff material is missing.');
    if(coast&&!areas.includes(coast.area))areas.push(coast.area);
    for(const [i,faces] of retainingWallFaces(doc)) {
      const mesh=modelMesh(lands[i].model),mat=mesh.materials.length;
      lands[i].model=composeTerrain(lands[i].model,[...mesh.materials,{...material,name:'retaining'},...(coastMaterial?[{...coastMaterial,name:'coastal-cliff'}]:[])],[...mesh.polys,...faces.map(p=>({...p,mat:mat+(p.coast&&coastMaterial?1:0)}))],mesh.name,mesh.posScale);
    }
  }
  // Close new paving at the water with real quay faces, not a floating plane.
  // Only edited, level ground is considered; bridge decks and slopes are excluded.
  if (s.shoreline) {
    const source = modelMesh(parseLand(rom.member(NARC.land, s.shoreline.land).slice()).model);
    const material = source.materials.find(m => m.tex === s.shoreline.texture);
    if (!material) throw new Error('The shoreline material is missing.');
    const edges = new Map();
    const water = (x,z) => {
      if(x<0||z<0||x>=W*BLOCK||z>=H*BLOCK)return true;
      const i=Math.floor(z/BLOCK)*W+Math.floor(x/BLOCK),p=perms[i]?.[(z%BLOCK)*BLOCK+x%BLOCK];
      return /WATER|SEA|POND/.test(cat.data.behaviors[p&255] || '');
    };
    for(const [key,t] of Object.entries(doc.tiles || {})) {
      if(t.height!==0 || t.rampZ || t.rampX || (t.perm&0x8000))continue;
      const [x,z]=key.split(',').map(Number),i=Math.floor(z/BLOCK)*W+Math.floor(x/BLOCK);
      const x0=(x%BLOCK)*16-256,z0=(z%BLOCK)*16-256;
      for(const [dx,dz,a,b] of [[-1,0,[x0,z0+16],[x0,z0]],[1,0,[x0+16,z0],[x0+16,z0+16]],[0,-1,[x0,z0],[x0+16,z0]],[0,1,[x0+16,z0+16],[x0,z0+16]]]) {
        if(!water(x+dx,z+dz))continue;
        if(!edges.has(i))edges.set(i,[]);
        const v=(p,y,ss,tt)=>({x:p[0],y,z:p[1],s:ss,t:tt});
        edges.get(i).push({mat:0,n:null,c:0x7fff,v:[v(a,0,0,0),v(b,0,16,0),v(b,s.shoreline.level,16,-s.shoreline.level),v(a,s.shoreline.level,0,-s.shoreline.level)]});
      }
    }
    for(const [i,walls] of edges) {
      const mesh=modelMesh(lands[i].model),mat=mesh.materials.length;
      lands[i].model=composeTerrain(lands[i].model,[...mesh.materials,{...material,name:'quay'}],[...mesh.polys,...walls.map(p=>({...p,mat}))],mesh.name,mesh.posScale);
    }
  }
  // a door with its own collision (door.perm: a building whose model has no door tile of its own) over the footprint
  for (const d of doc.doors || []) if (d.perm !== undefined) setPerm(Math.floor(d.x), Math.floor(d.z), d.perm);
  const still = s.stillTextures ? Object.fromEntries(frameAnimatedTextures(rom.member(NARC.texAnims, 0)).map(n => [n, stillName(n)])) : null;
  for (let i=0;i<lands.length;i++) if (lands[i]) {
    if (baseFloors[i] && !paintsOf.get(i)?.length) lands[i]=underlayLand(lands[i],baseFloors[i],doc.cells[i].groundBaseHeight ?? floors[i].height);
    const underlay=doc.cells[i].underlay;
    if(underlay)lands[i]=underlayLand(lands[i],parseLand(rom.member(NARC.land,underlay.land).slice()),underlay.height,underlay.margin);
    const edges = paintsOf.get(i)?.length ? null : edgesOf(i);
    if (edges) {
      const cut = cropEdges(lands[i].model, edges, animNames, treeMetrics);
      if (cut && (scene || cut.length <= 0x30000)) lands[i] = {...lands[i], model: cut};
    }
    lands[i].model = aliasGroundTextures(lands[i].model, s.terrainAliases);
    if (still) {
      const model = lands[i].model;
      lands[i].model = model.kind === 'terrain-model'
        ? {...model, materials: model.materials.map(m => ({...m, tex: still[m.tex] || m.tex}))}
        : renameModelTextures(model, still);
    }
  }
  applyLandforms(doc, cat, lands);
  for (let i=0;i<bList.length;i++) for (const b of bList[i]) b.y += landformOffset(s, (b.x+256)/16+i%W*32, (b.z+256)/16+Math.floor(i/W)*32);
  const fringe = addFringes(doc, cat, rom, lands);
  const sceneGrounds = scene ? lands.map(L => L ? terrainModel(L.model) : null) : null;

  // Load only textures used by drawn ground materials. Source areas also contain
  // unrelated town/cave textures; merging them all can exceed native map VRAM.
  const groundTextures = { tex: new Set(), pal: new Set(), pairs: new Map() };
  for (const L of lands) if (L) {
    const mesh = modelMesh(L.model);
    for (const index of new Set(mesh.polys.map(p => p.mat))) {
      const mat = mesh.materials[index];
      if (mat?.tex) groundTextures.tex.add(mat.tex);
      if (mat?.pltt) groundTextures.pal.add(mat.pltt);
      if (mat?.tex && mat?.pltt) { if (!groundTextures.pairs.has(mat.pltt)) groundTextures.pairs.set(mat.pltt, new Set()); groundTextures.pairs.get(mat.pltt).add(mat.tex); }
    }
  }
  const mapSets = areas.map(a => cat.texSet('map', cat.area(a).mapTex));
  const copies = Object.entries(still || {}).flatMap(([name, copy]) => {
    const set = groundTextures.tex.has(copy) ? mapSets.find(x => x?.textures.some(t => t.name === name)) : null;
    return set ? [{...textureParts(set, set.textures.find(t => t.name === name)), name: copy}] : [];
  });
  const groundImages = collectTextures(mapSets, groundTextures, copies.length
    ? {textures: [...(fringe?.textures || []), ...copies], palettes: fringe?.palettes || []} : fringe, s.recolor);



  return {doc, template, tArea, models, lands, perms, bList, warnings, tileHeights,
    buildingImages, groundImages,
    grounds: lands.map((land,i) => land ? {...land, perm: perms[i]} : null),
    render: scene ? {grounds: sceneGrounds, placements: bList.flatMap((bs,i)=>bs.map(b=>({...b,x:b.x+256+i%W*512,y:b.y+(doc.cells[i]?.alt||0)*8,z:b.z+256+Math.floor(i/W)*512}))), textures: {ground: groundImages, buildings: buildingImages}} : null};
}

// Grass fringes (fringe.mjs): a tile with tile.fringe gets a quad of grass edge just above its ground.
// settings.fringe { land, area, sx, sz } is the lawn tile whose texels and material the fringes take.
// Returns the texture and palette parts for the map texture set (null: no fringes).
function addFringes(doc, cat, rom, lands) {
  const src = doc.settings.fringe;
  const byBlock = new Map(), shapes = new Map();
  if (src) for (const [k, t] of Object.entries(doc.tiles || {})) {
    if (!t?.fringe) continue;
    const [x, z] = k.split(',').map(Number);
    const i = Math.floor(z / BLOCK) * doc.width + Math.floor(x / BLOCK);
    if (!lands[i]) continue;
    const variant = src.straight ? STRAIGHT : fringeVariant(x, z, t.fringe);
    shapes.set(fringeTextureName(t.fringe, variant), [t.fringe, variant]);
    if (!byBlock.has(i)) byBlock.set(i, []);
    byBlock.get(i).push({ tx: x % BLOCK, tz: z % BLOCK, bits: t.fringe, variant });
  }
  if (!shapes.size) return null;
  const lawnMesh = modelMesh(parseLand(rom.member(NARC.land, src.land).slice()).model);
  const lawn = sampleLawn(lawnMesh, cat.texSet('map', cat.area(src.area).mapTex), src.sx, src.sz, decodeTexture);
  if (!lawn.material) throw new Error('The fringe lawn tile has no ground.');
  const parts = fringeTextureParts(lawn.rgba, [...shapes.values()]);
  for (const [i, tiles] of byBlock) {
    const mesh = modelMesh(lands[i].model);
    const materials = mesh.materials.slice(), index = new Map();
    const matOf = (bits, variant) => {
      const name = fringeTextureName(bits, variant);
      if (!index.has(name)) { index.set(name, materials.length); materials.push(fringeMaterial(lawn.material, name, parts.palette.name)); }
      return index.get(name);
    };
    const polys = [...mesh.polys, ...fringeQuads(mesh, tiles, matOf)];
    lands[i] = { ...lands[i], model: composeTerrain(lands[i].model, materials, polys, mesh.name, mesh.posScale) };
  }
  return { textures: parts.textures, palettes: [parts.palette] };
}

// Highest source floor at (x, z), in block units (-256..256). Compiled scenes
// retain floating-point planes; imported source blocks are decoded once.
export function groundAt(L, x, z) {
  let best = null;
  for (const p of landPlanes(L)) {
    if (x < p.x0 || x > p.x1 || z < p.z0 || z > p.z1 || Math.abs(p.n[1]) < 1e-6) continue;
    const y = -(p.n[0] * x + p.n[2] * z + p.d) / p.n[1];
    if (best === null || y > best) best = y;
  }
  return best;
}
