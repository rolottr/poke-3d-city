import {decodeTexture, textureParts, paletteParts} from '../editor/nitro.mjs';

// Images and palettes remain independent resources. The scene never packs
// them into an eight-bit native dictionary or a shared texture address space.
export class TextureBank {
  constructor(parts) {
    this.parts = parts;
    this.textures = parts.textures.map(part => ({...part, offset: 0,
      w: 8 << (part.param >>> 20 & 7), h: 8 << (part.param >>> 23 & 7),
      color0: !!(part.param & 1 << 29)}));
    this.palettes = parts.palettes;
    this.images = new Map(this.textures.map(t => [t.name, t]));
    this.colors = new Map(this.palettes.map(p => [p.name, p]));
  }
  static fromNative(set) {
    return new TextureBank({textures: set.textures.map(t => textureParts(set, t)), palettes: set.palettes.map(p => paletteParts(set, p))});
  }
  decode(material) {
    const source = this.images.get(material.tex);
    if (!source) throw new Error(`Missing world texture: ${material.tex}`);
    const palette = this.colors.get(material.pltt) || this.colors.get(material.tex + '_pl') || this.palettes[0];
    const empty = new Uint8Array();
    const data = decodeTexture(source, {texData: source.data, tex4Data: source.data,
      tex4Idx: source.idx || empty, plttData: palette?.data || empty}, {offset: 0});
    return {source, data};
  }
}
