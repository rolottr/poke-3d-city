import {DataArrayTexture, SRGBColorSpace, NearestFilter, LinearFilter} from 'three/webgpu';
import {decodeTexture} from '../editor/nitro.mjs';
import {wardrobeTexel} from '../showcase/wardrobe.js';
import {rideFrames, rideOf} from './vehicles.mjs';
import {ActorArt, sheetScale} from './actor-art.mjs';
import {NARC} from '../editor/rom.mjs';

// Each look owns an immutable array of animation images. Frame selection is a
// layer index, so animation never rewrites shared textures or emulated VRAM.
// A full-colour sheet (actor-art.mjs) replaces the decoded DS frames of a look;
// a look that is replaced later is retired, and its actors are made again.
// A look whose member is in a ROM chunk that has not streamed yet (another
// player's look) is not drawn until `rom` brings the chunk; then it is made.
export class ActorAssets {
  constructor(catalogue, {art = new ActorArt(), rom = null} = {}) {
    this.catalogue = catalogue;this.assets = new Map();this.retired = [];
    this.art = art;this.rom = typeof rom?.ensureMember === 'function' ? rom : null;this.streaming = new Map();
    if (art) art.onReady = (member) => this.retire(member);
  }
  get(actor) {
    const key = `${actor.asset}:${actor.style}`;
    if (this.assets.has(key)) return this.assets.get(key);
    const set = this.catalogue.texSet('spr', actor.asset);
    if (!set?.textures.length) {
      if (this.stream(actor.asset)) return null;
      throw new Error(`Actor image data is missing for sprite ${actor.sprite}.`);
    }
    const width = Math.max(...set.textures.map(t => t.w)), height = Math.max(...set.textures.map(t => t.h));
    const palettes = Math.max(1, set.palettes.length), layers = set.textures.length * palettes;
    if (layers > 256) throw new Error(`Actor ${actor.sprite} needs ${layers} image layers.`);
    // a rider (engine/vehicles.mjs) is always drawn from the DS frames: its vehicle's layers are DS frames too
    const style = actor.style >>> 0, ride = rideOf(style), wardrobe = style & 0x1ffff;
    const sheet = ride ? null : this.art?.sheet(actor.asset, wardrobe);
    const asset = (sheet && this.fromSheet(actor, set, sheet, wardrobe, {width, height, palettes, layers}))
      || this.decoded(actor, set, {width, height, palettes, layers, style, ride, wardrobe});
    asset.member = actor.asset;
    this.assets.set(key, asset);
    return asset;
  }
  /** True while the member's chunk streams: the catalogue then reads the member again. False when it failed. */
  stream(member) {
    if (!this.rom) return false;
    const state = this.streaming.get(member);
    if (state) return state === 'loading';
    this.streaming.set(member, 'loading');
    this.rom.ensureMember(NARC.sprites, member).then(() => {
      this.catalogue.texSets?.delete(`spr:${member}`);this.streaming.delete(member);
    }, (error) => {
      this.streaming.set(member, 'failed');console.warn(`Sprite member ${member} did not stream: ${error.message}`);
    });
    return true;
  }
  decoded(actor, set, {width, height, palettes, layers, style, ride, wardrobe}) {
    const pixels = new Uint8Array(width * height * layers * 4), tops = new Uint16Array(layers);
    const appearance = {outfit: style & 7, hat: style >>> 3 & 7, color: style >>> 6 & 7,
      accessory: style >>> 9 & 3, hair: style >>> 11 & 7, skin: style >>> 14 & 7};
    // a rider: the vehicle's layers round the rider's own frames, after its wardrobe
    for (let palette = 0; palette < palettes; palette++) {
      const decoded = set.textures.map((source) => {
        const data = decodeTexture(source, set, set.palettes[palette]);
        if (wardrobe) for (let i = 0; i < data.length; i += 4) {
          const c = Math.round(data[i]*31/255) | Math.round(data[i+1]*31/255)<<5 | Math.round(data[i+2]*31/255)<<10;
          const [rgb, alpha] = wardrobeTexel(appearance, (i/4%source.w)&31, Math.floor(i/4/source.w)&31, c, Math.round(data[i+3]*31/255));
          data[i]=(rgb&31)*255/31;data[i+1]=(rgb>>>5&31)*255/31;data[i+2]=(rgb>>>10&31)*255/31;data[i+3]=alpha*255/31;
        }
        return data;
      });
      const frames = ride ? rideFrames(set.textures, decoded, ride) : decoded;
      for (let frame = 0; frame < set.textures.length; frame++) {
        const source = set.textures[frame], data = frames[frame];
        const layer = palette * set.textures.length + frame;
        let top = source.h;
        for (let y=0;y<source.h&&top===source.h;y++) for(let x=0;x<source.w;x++) if(data[(y*source.w+x)*4+3]) {top=y;break;}
        tops[layer] = top;
        const start = layer * width * height * 4;
        for (let y = 0; y < source.h; y++) pixels.set(data.subarray(y * source.w * 4, (y+1)*source.w*4), start+y*width*4);
      }
    }
    return this.texture(pixels, {width, height, layers, scale: 1, frames: set.textures, palettes, tops, art: false});
  }
  // The sheet's cells copied into layers of the same layout, `scale` times larger. The frame rectangles, the label
  // tops and the image scale of world-actors.mjs stay in DS pixels, so the card keeps its size in the world.
  fromSheet(actor, set, sheet, wardrobe, {width, height, palettes, layers}) {
    const frames = set.textures.length, scale = sheetScale(sheet, frames, palettes, width, height);
    if (typeof scale === 'string') {this.art.reject(wardrobe ? `${actor.asset}-${wardrobe}` : `${actor.asset}`, scale);return null;}
    const w = width * scale, h = height * scale, rows = sheet.height / h;
    const pixels = new Uint8Array(w * h * layers * 4), tops = new Uint16Array(layers);
    for (let palette = 0; palette < palettes; palette++) for (let frame = 0; frame < frames; frame++) {
      const source = set.textures[frame], layer = palette * frames + frame, start = layer * w * h * 4;
      const fw = source.w * scale, fh = source.h * scale, x0 = frame * w, y0 = (rows === 1 ? 0 : palette) * h;
      let top = fh;
      for (let y = 0; y < fh; y++) {
        const from = ((y0 + y) * sheet.width + x0) * 4, row = sheet.data.subarray(from, from + fw * 4);
        pixels.set(row, start + y * w * 4);
        if (top === fh) for (let x = 3; x < row.length; x += 4) if (row[x]) {top = y;break;}
      }
      tops[layer] = Math.floor(top / scale);
    }
    return this.texture(pixels, {width, height, layers, scale, frames: set.textures, palettes, tops, art: true});
  }
  texture(pixels, {width, height, layers, scale, ...asset}) {
    const texture = new DataArrayTexture(pixels, width * scale, height * scale, layers);
    texture.colorSpace = SRGBColorSpace;texture.magFilter = NearestFilter;
    // a larger sheet is drawn smaller than its pixels: blend them rather than drop some
    texture.minFilter = scale > 1 ? LinearFilter : NearestFilter;texture.needsUpdate = true;
    return {texture, width, height, scale, ...asset};
  }
  /** Drop the looks of a member (null: of every member with art) so the next get() builds them again. */
  retire(member) {
    for (const [key, asset] of this.assets) if (member === null ? this.art?.has(asset.member) : asset.member === member) {
      asset.stale = true;this.retired.push(asset);this.assets.delete(key);
    }
  }
  /** Free the textures of retired looks: call after their actors were made again. */
  flush() {for (const asset of this.retired) asset.texture.dispose();this.retired.length = 0;}
  dispose() {this.art?.dispose();this.flush();for (const asset of this.assets.values()) asset.texture.dispose();this.assets.clear();}
}
