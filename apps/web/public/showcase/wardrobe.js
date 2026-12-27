// Shared wardrobe values for appearance encoding and WebGL actor textures.
const PALETTE = [0x1B7F, 0x3E49, 0x7DA7, 0x5978, 0x2508, 0x6F7C, 0x15DF, 0x71B4];
const HAIR = [0, 0x10EA, 0x0842, 0x1F7C, 0x6318, 0x1136, 0x6527, 0x51FC];
const SKIN = [0, 0x5F3F, 0x3ABD, 0x2697, 0x19EF, 0x10E9];
export const FIELDS = {
  sex: ['Male', 'Female'], outfit: ['Original clothes', 'Jacket', 'Hoodie', 'Vest', 'Uniform', 'Long coat'],
  hat: ['Original hat', 'Cap', 'Beanie', 'Ranger hat', 'Crown', 'Bare head'],
  accessory: ['No accessory', 'Scarf', 'Satchel', 'Glasses'],
  hair: ['Original hair', 'Brown', 'Black', 'Blond', 'Silver', 'Red', 'Blue', 'Pink'],
  skin: ['Original skin', 'Light', 'Warm', 'Tan', 'Brown', 'Deep brown'],
};
function styleBits(a) { return a.outfit | (a.hat << 3) | (a.color << 6) | (a.accessory << 9) | (a.hair << 11) | (a.skin << 14); }
export function packedAppearance(a) { return a.sprite | (a.sex << 10) | (styleBits(a) << 11) | (1 << 30); }
const shade = (c, l) => Math.floor((c & 31) * l / 31) | (Math.floor(((c >> 5) & 31) * l / 31) << 5) | (Math.floor(((c >> 10) & 31) * l / 31) << 10);

/** Same texel rules as hal/gpu/appearance_texel.h; no shared texture mutation. */
export function wardrobeTexel(a, x, y, c, alpha) {
  const r = c & 31, g = (c >> 5) & 31, b = (c >> 10) & 31, light = Math.floor((r + g + b) / 3);
  const cloth = PALETTE[a.color];
  if (alpha && a.skin && y >= 12 && y <= 20 && r > g && g >= b && r - g < 15 && g - b < 15) c = shade(SKIN[a.skin], 24 + Math.floor(light / 5));
  if (alpha && a.hair && y >= 8 && y <= 14 && r + g + b > 12 && light < 16) c = shade(HAIR[a.hair], 20 + Math.floor(light / 2));
  if (alpha && a.outfit && x >= 10 && x <= 21 && y >= 19 && y <= (a.outfit === 5 ? 28 : 26) && light > 4) {
    c = shade(cloth, 18 + Math.floor(light / 3));
    if ([1, 5].includes(a.outfit) && [15, 16].includes(x)) c = 0x6F7C;
    if (a.outfit === 2 && y === 19) c = shade(cloth, 15);
    if (a.outfit === 3 && (x <= 11 || x >= 20)) c = 0x6F7C;
    if (a.outfit === 4 && y === 20 && x >= 16 && x <= 18) c = 0x1B7F;
  }
  let inHat = false;
  if (a.hat === 1) inHat = (y === 7 && x >= 12 && x <= 19) || (y >= 8 && y <= 10 && x >= 10 && x <= 21) || (y === 11 && x >= 8 && x <= 23);
  if (a.hat === 2) inHat = y >= 6 && y <= 11 && x >= 10 + (y < 8 ? 2 : 0) && x <= 21 - (y < 8 ? 2 : 0);
  if (a.hat === 3) inHat = (y >= 6 && y <= 10 && x >= 11 && x <= 20) || (y === 11 && x >= 6 && x <= 25);
  if (a.hat === 4) inHat = (y >= 9 && y <= 11 && x >= 10 && x <= 21) || (y >= 6 && y < 9 && [10, 15, 21].includes(x));
  if (inHat) { c = shade(a.hat === 4 ? PALETTE[0] : cloth, y === 11 ? 18 : 28); alpha = 31; }
  else if (a.hat === 5 && y <= 11 && alpha && x >= 8 && x <= 23) {
    if (y < 8) alpha = 0; else c = shade(HAIR[a.hair || 1], y === 8 ? 20 : 27);
  }
  if (a.accessory === 1 && y >= 20 && y <= 21 && x >= 11 && x <= 21 && alpha) c = 0x15DF;
  if (a.accessory === 2 && y >= 22 && y <= 27 && x >= 20 && x <= 23) { c = 0x10EA; alpha = 31; }
  if (a.accessory === 3 && y === 15 && x >= 10 && x <= 21 && alpha) c = 0x0842;
  return [c, alpha];
}

export const WARDROBE_GLSL = `
uint wardrobeShade(uint c, uint l) {
  return ((c & 31u) * l / 31u) | ((((c >> 5u) & 31u) * l / 31u) << 5u) | ((((c >> 10u) & 31u) * l / 31u) << 10u);
}
void wardrobe(uint style, int x, int y, inout uint c, inout uint alpha) {
  if (style == 0u) return;
  x &= 31; y &= 31;
  uint colors[8] = uint[8](0x1B7Fu, 0x3E49u, 0x7DA7u, 0x5978u, 0x2508u, 0x6F7Cu, 0x15DFu, 0x71B4u);
  uint hairs[8] = uint[8](0u, 0x10EAu, 0x0842u, 0x1F7Cu, 0x6318u, 0x1136u, 0x6527u, 0x51FCu);
  uint skins[6] = uint[6](0u, 0x5F3Fu, 0x3ABDu, 0x2697u, 0x19EFu, 0x10E9u);
  uint outfit = style & 7u, hat = (style >> 3u) & 7u, accessory = (style >> 9u) & 3u;
  uint hair = (style >> 11u) & 7u, skin = (style >> 14u) & 7u, cloth = colors[(style >> 6u) & 7u];
  uint r = c & 31u, g = (c >> 5u) & 31u, b = (c >> 10u) & 31u, light = (r + g + b) / 3u;
  if (alpha != 0u && skin > 0u && skin < 6u && y >= 12 && y <= 20 && r > g && g >= b && r - g < 15u && g - b < 15u) c = wardrobeShade(skins[skin], 24u + light / 5u);
  if (alpha != 0u && hair != 0u && y >= 8 && y <= 14 && r + g + b > 12u && light < 16u) c = wardrobeShade(hairs[hair], 20u + light / 2u);
  if (alpha != 0u && outfit != 0u && x >= 10 && x <= 21 && y >= 19 && y <= (outfit == 5u ? 28 : 26) && light > 4u) {
    c = wardrobeShade(cloth, 18u + light / 3u);
    if ((outfit == 1u || outfit == 5u) && (x == 15 || x == 16)) c = 0x6F7Cu;
    if (outfit == 2u && y == 19) c = wardrobeShade(cloth, 15u);
    if (outfit == 3u && (x <= 11 || x >= 20)) c = 0x6F7Cu;
    if (outfit == 4u && y == 20 && x >= 16 && x <= 18) c = 0x1B7Fu;
  }
  bool inHat = false;
  if (hat == 1u) inHat = (y == 7 && x >= 12 && x <= 19) || (y >= 8 && y <= 10 && x >= 10 && x <= 21) || (y == 11 && x >= 8 && x <= 23);
  if (hat == 2u) inHat = y >= 6 && y <= 11 && x >= 10 + (y < 8 ? 2 : 0) && x <= 21 - (y < 8 ? 2 : 0);
  if (hat == 3u) inHat = (y >= 6 && y <= 10 && x >= 11 && x <= 20) || (y == 11 && x >= 6 && x <= 25);
  if (hat == 4u) inHat = (y >= 9 && y <= 11 && x >= 10 && x <= 21) || (y >= 6 && y < 9 && (x == 10 || x == 15 || x == 21));
  if (inHat) { c = wardrobeShade(hat == 4u ? colors[0] : cloth, y == 11 ? 18u : 28u); alpha = 31u; }
  else if (hat == 5u && y <= 11 && alpha != 0u && x >= 8 && x <= 23) {
    if (y < 8) alpha = 0u; else c = wardrobeShade(hairs[hair == 0u ? 1u : hair], y == 8 ? 20u : 27u);
  }
  if (accessory == 1u && y >= 20 && y <= 21 && x >= 11 && x <= 21 && alpha != 0u) c = 0x15DFu;
  if (accessory == 2u && y >= 22 && y <= 27 && x >= 20 && x <= 23) { c = 0x10EAu; alpha = 31u; }
  if (accessory == 3u && y == 15 && x >= 10 && x <= 21 && alpha != 0u) c = 0x0842u;
}
`;
