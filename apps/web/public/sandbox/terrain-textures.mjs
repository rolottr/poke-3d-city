// Add only the missing neighbouring-ground textures to a private session image.
// The wide camera can show Route 19 while Fuchsia's smaller texture bank is active.
import { RomImage, NARC, parseArea, parseLand } from '../editor/rom.mjs';
import { parseBmd, parseBtx, buildBtx, textureParts, paletteParts } from '../editor/nitro.mjs';

function textureBank(rom, recipe) {
  const bank = parseArea(rom.member(NARC.area, recipe.area)).mapTex;
  const original = parseBtx(rom.member(NARC.mapTex, bank));
  const textures = new Map(original.textures.map(t => [t.name, textureParts(original, t)]));
  const palettes = new Map(original.palettes.map(p => [p.name, paletteParts(original, p)]));
  const want = { textures: new Set(), palettes: new Set() };
  for (const land of recipe.lands) for (const m of parseBmd(parseLand(rom.member(NARC.land, land)).model).materials) {
    if (m.tex) want.textures.add(m.tex);
    if (m.pltt) want.palettes.add(m.pltt);
  }
  for (const area of recipe.sources) {
    const set = parseBtx(rom.member(NARC.mapTex, parseArea(rom.member(NARC.area, area)).mapTex));
    for (const t of set.textures) if (want.textures.has(t.name) && !textures.has(t.name)) textures.set(t.name, textureParts(set,t));
    for (const p of set.palettes) if (want.palettes.has(p.name) && !palettes.has(p.name)) palettes.set(p.name, paletteParts(set,p));
  }
  for (const [kind, entries] of [['textures', textures], ['palettes', palettes]]) {
    for (const name of want[kind]) if (!entries.has(name)) throw new Error(`Missing neighbouring terrain ${kind}: ${name}`);
    if (entries.size > 255) throw new Error('The terrain texture dictionary is too large.');
  }
  const texture = buildBtx([...textures.values()], [...palettes.values()]);
  return { bank, texture };
}

export function repairTerrainTextures(bytes, recipe) {
  const rom = new RomImage(bytes), { bank, texture } = textureBank(rom, recipe);
  const start = Math.ceil(bytes.length / 16) * 16, out = new Uint8Array(start + texture.length);
  out.set(bytes); out.set(texture,start);
  const view = new DataView(out.buffer), archive = rom.narc(NARC.mapTex), file = rom.fileId(NARC.mapTex);
  view.setUint32(archive.btaf + 12 + bank * 8, start - archive.data, true);
  view.setUint32(archive.btaf + 16 + bank * 8, out.length - archive.data, true);
  view.setUint32(rom.fat + file * 8 + 4, out.length, true);
  return out;
}

// Prepare only the repair's inputs. Apply the patch before the native game boots.
export async function repairStreamTextures(buffer, romPtr, imageSize, capacity, recipe, ensureRange) {
  const rom = new RomImage(new Uint8Array(buffer), romPtr, imageSize, ensureRange);
  await Promise.all([recipe.area,...recipe.sources].map(area => rom.ensureMember(NARC.area, area)));
  const banks = [recipe.area,...recipe.sources].map(area => parseArea(rom.member(NARC.area,area)).mapTex);
  await Promise.all([...banks.map(bank => rom.ensureMember(NARC.mapTex,bank)),...recipe.lands.map(land => rom.ensureMember(NARC.land,land))]);
  const { bank, texture } = textureBank(rom,recipe), start = Math.ceil(imageSize / 16) * 16;
  if (start + texture.length > capacity) throw new Error('The terrain repair is larger than the reserved space.');
  const bytes = new Uint8Array(buffer), view = new DataView(buffer), archive = rom.narc(NARC.mapTex), file = rom.fileId(NARC.mapTex);
  bytes.set(texture,romPtr+start);
  view.setUint32(romPtr+archive.btaf+12+bank*8,start-archive.data,true);
  view.setUint32(romPtr+archive.btaf+16+bank*8,start+texture.length-archive.data,true);
  view.setUint32(romPtr+rom.fat+file*8+4,start+texture.length,true);
  return start + texture.length;
}
