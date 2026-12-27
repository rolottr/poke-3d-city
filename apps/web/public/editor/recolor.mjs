// Palette recolouring: an editor-made colour for a texture that does not match its neighbours on a map.
//
// A map's settings.recolor names, for a palette of its ground textures, a model palette:
// { "ko_land_a_pl": "road_en1_pl" }. The compiler (compile-scene.mjs collectTextures) shifts every colour of the
// palette by the same amount, so that the average of the colours its textures show is the model's average: the texture
// keeps its own drawing and shading and takes the model's colour (Goldenrod's yellow pavement becomes the grey stone of
// the plaza next to it). The texture's texels, size and UVs do not change, so its edges and rims still meet the tiles
// next to them.
//
// A palette that holds two grounds (a rim: the pavement's edge and the grass beside it) names the palette of its main
// ground too: { "ko_land_r1_pl": { "like": "road_en1_pl", "from": "ko_land_a_pl" } }. It takes the main ground's shift,
// and only its colours near the main ground's colours change, so the grass of the rim stays green.

/** The colours of a palette's BGR555 bytes as [r, g, b] (0..31). */
export function paletteColors(data) {
  const out = [];
  for (let i = 0; i + 1 < data.length; i += 2) {
    const v = data[i] | (data[i + 1] << 8);
    out.push([v & 31, (v >> 5) & 31, (v >> 10) & 31]);
  }
  return out;
}

/** The palette indices that a texture's texels use (palette formats only), or null. A palette's data runs on to the
 * next palette of its set, so its last entries are often another palette's colours or padding (white or black): only
 * the indices that the texels use are its texture's colours. Index 0 is left out where it is transparent. */
export function usedIndices(texture) {
  const d = texture?.data, used = new Set();
  if (!d) return null;
  switch (texture.fmt) {
    case 1: for (const b of d) used.add(b & 31); break;
    case 6: for (const b of d) used.add(b & 7); break;
    case 2: for (const b of d) for (let s = 0; s < 8; s += 2) used.add((b >> s) & 3); break;
    case 3: for (const b of d) { used.add(b & 15); used.add(b >> 4); } break;
    case 4: for (const b of d) used.add(b); break;
    default: return null;
  }
  if (texture.param & (1 << 29)) used.delete(0);
  return used;
}

// the colours that a texture shows: the used indices, else all but index 0 (transparent in many palettes) and unused black
const shown = (colors, used) => {
  const list = used ? colors.filter((c, i) => used.has(i)) : colors.slice(1).filter(([r, g, b]) => r || g || b);
  return list.length ? list : colors;
};
const average = (list) => [0, 1, 2].map((k) => list.reduce((n, c) => n + c[k], 0) / list.length);

/**
 * The palette bytes with each colour shifted so that the average of the shown colours is the model's.
 * used, modelUsed: the indices that the textures use (usedIndices), or null. from: { data, used } of the main ground's
 * palette: the shift is the main ground's, and only colours within 4 steps of one of its colours change.
 */
export function recolorPalette(data, model, used = null, modelUsed = null, from = null) {
  const src = paletteColors(data), base = from ? paletteColors(from.data) : src;
  const baseShown = shown(base, from ? from.used : used), to = average(shown(paletteColors(model), modelUsed));
  const shift = average(baseShown).map((v, k) => to[k] - v);
  const near = (c) => baseShown.some((b) => Math.max(...b.map((v, k) => Math.abs(v - c[k]))) <= 4);
  const out = data.slice();
  src.forEach((c, i) => {
    // index 0 stays unless the texture shows it; unused black stays
    if (used ? !used.has(i) && (i === 0 || !(c[0] || c[1] || c[2])) : i === 0 || !(c[0] || c[1] || c[2])) return;
    if (from && !near(c)) return;
    const [r, g, b] = c.map((v, k) => Math.max(0, Math.min(31, Math.round(v + shift[k]))));
    const w = r | (g << 5) | (b << 10);
    out[2 * i] = w & 255; out[2 * i + 1] = w >> 8;
  });
  return out;
}

/** Recolour the palettes of pal (name -> { name, data }) by recolor (palette -> model palette, or { like, from });
 * model(name) finds a model palette that pal does not hold; usedOf(name) gives the indices that the map's textures use
 * with that palette (or null). Names that the map does not use are left out. */
export function recolorPalettes(pal, recolor, model = () => null, usedOf = () => null) {
  const original = new Map(pal), find = (name) => original.get(name) || model(name);
  for (const [name, rule] of Object.entries(recolor || {})) {
    const { like, from } = typeof rule === 'string' ? { like: rule } : rule;
    const p = original.get(name), m = find(like), f = from ? find(from) : null;
    if (p && m && (!from || f)) pal.set(name, { ...p, data: recolorPalette(p.data, m.data, usedOf(name), usedOf(like), f && { data: f.data, used: usedOf(from) }) });
  }
}
