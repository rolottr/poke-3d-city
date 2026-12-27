import {uiAsset} from '../asset-urls.js';

// Full-colour actor art (docs/features/scene-engine.md#full-colour-actor-art). A PNG sheet in assets/actors/ replaces
// the decoded DS frames of one overworld sprite member in the modern scene; the native game keeps its DS look for its
// own logic. The sheet holds the member's frames left to right and its palettes top to bottom (one row serves every
// palette), each cell the member's largest frame times one integer scale, the frame in the cell's top-left corner.
// `<member>.png` serves the plain look; `<member>-<wardrobe>.png` serves one wardrobe (the style's low 17 bits).
export const ACTOR_ART_DIR = 'assets/actors/';
export const artKey = (member, wardrobe = 0) => wardrobe ? `${member}-${wardrobe}` : `${member}`;

async function defaultIndex() {
  const response = await fetch(uiAsset(`${ACTOR_ART_DIR}index.json`));
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function defaultImage(key) {
  const response = await fetch(uiAsset(`${ACTOR_ART_DIR}${key}.png`));
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob(), {premultiplyAlpha: 'none', colorSpaceConversion: 'none'});
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), context = canvas.getContext('2d', {willReadFrequently: true});
  context.drawImage(bitmap, 0, 0);bitmap.close();
  return {width: canvas.width, height: canvas.height, data: context.getImageData(0, 0, canvas.width, canvas.height).data};
}

// The sheets that exist (index.json) and their pixels, loaded on first use. onReady(member) runs when the index or a
// sheet arrives, so the owner can rebuild the looks of that member (null: every member the index names).
export class ActorArt {
  constructor({onReady = () => {}, index = defaultIndex, image = defaultImage} = {}) {
    this.onReady = onReady;this.loadImage = image;
    this.keys = null;this.sheets = new Map();this.failed = new Set();
    this.ready = Promise.resolve().then(index).then((keys) => {
      if (this.disposed) return;
      this.keys = new Set(Array.isArray(keys) ? keys.map(String) : []);
      if (this.keys.size) this.onReady(null);
    }, (error) => {this.keys = new Set();console.warn(`The actor art index did not load: ${error.message}`);});
  }
  has(member) {return !!this.keys && [...this.keys].some((key) => key === `${member}` || key.startsWith(`${member}-`));}
  /** The pixels of a member's sheet for this wardrobe, or null (none, still loading, or rejected). */
  sheet(member, wardrobe = 0) {
    const key = artKey(member, wardrobe);
    if (!this.keys?.has(key) || this.failed.has(key)) return null;
    const entry = this.sheets.get(key);
    if (entry) return entry.pixels || null;
    const loading = {pixels: null};this.sheets.set(key, loading);
    this.loadImage(key).then((pixels) => {
      if (this.disposed) return;
      loading.pixels = pixels;this.onReady(member);
    }, (error) => {this.reject(key, error.message);});
    return null;
  }
  reject(key, why) {
    if (this.failed.has(key)) return;
    this.failed.add(key);this.sheets.delete(key);
    console.warn(`Actor art ${ACTOR_ART_DIR}${key}.png is not used: ${why}`);
  }
  dispose() {this.disposed = true;this.sheets.clear();}
}

/** The integer scale of a sheet for a member with these frames and palettes, or an error text. */
export function sheetScale(sheet, frames, palettes, width, height) {
  const scale = sheet.width / (frames * width);
  if (!Number.isInteger(scale) || scale < 1) return `its width ${sheet.width} is not ${frames} frames of ${width} pixels times an integer scale`;
  const rows = sheet.height / (height * scale);
  if (rows !== 1 && rows !== palettes) return `its height ${sheet.height} is not 1 or ${palettes} rows of ${height * scale} pixels`;
  return scale;
}
