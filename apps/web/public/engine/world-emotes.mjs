// The emote icons of the scene renderer: the "!" and "?" over a person (a scene's `emote` step, editor/script.mjs
// EMOTE). The game draws them as native 3D field effects, which the modern field does not show; the scene snapshot has
// each actor's held movement and its step (game/scene.c), and the icon shows while the movement waits for it.
// No three.js here, so the page tests can load this module.
import {parseBtx, decodeTexture} from '../editor/nitro.mjs';

export const EMOTE_MOVES = Object.freeze({ 75: '!', 103: '?' }); // MOVEMENT_EMOTE_EXCLAMATION, the question emote
const WAIT_STEP = 1; // MapObjectMovementCmd075_Step1 (and 103): the icon is out until the game says it is done

/** The emote that an actor of the scene snapshot shows ('!', '?'), or ''. state: SceneSource.actors() entry. */
export function emoteOf(state) {
  return (state && state.step === WAIT_STEP && EMOTE_MOVES[state.movement]) || '';
}

// The game's icons (ov01_02200260 / ov01_022002AC): the field effect archive a/1/0/3 holds each one as a 16 × 16
// 4-bit texture with its 8-colour palette, colour 0 clear. Movement 75 (sub_02062F48 kind 0) binds texture member 17
// "sisen_ef" (model 118), movement 103 (kind 1) member 24 "saisen_ef" (model 125). The second one is the rematch "!!"
// of HGSS (a scene step's kind "!!", old name "?"; the page's key for it stays '?'). The pixels come from the ROM the page runs, never from the repo.
export const EMOTE_ROM = Object.freeze({ archive: 'a/1/0/3', members: Object.freeze({ '!': 17, '?': 24 }) });
export const EMOTE_SIZE = 16;
// Placement (ov01_0220059C, ov01_02200614): the quad (x -8..8, y 0..16, a billboard: its model's SBC has BB) is
// anchored 32 world units over the person's draw position and 1 unit toward the DS camera; it hops up first: the y
// offsets of its first frames, then 0 for 30 frames until the effect tells the movement it is done. One unit is one
// sprite pixel; the lift is a world height, so on screen it is shorter than the 32-pixel person (also a billboard).
export const EMOTE_LIFT = 32, EMOTE_TOWARD = 1;
export const EMOTE_HOP = Object.freeze([6, 10, 12, 12, 10, 6, 0]);

/** The y offset (units) of an icon that has been out for `frames` game frames (0 = its first drawn frame). */
export function emoteHop(frames) {
  return EMOTE_HOP[Math.min(EMOTE_HOP.length - 1, Math.max(0, frames | 0))];
}

/** The RGBA pixels (top row first) of the game's icon of an emote, decoded from the ROM. rom: editor/rom.mjs RomImage
 * (its members already loaded, see loadRomEmotes). */
export function romEmotePixels(rom, kind) {
  const member = EMOTE_ROM.members[kind];
  if (member === undefined) throw new Error(`No ROM emote for "${kind}".`);
  const set = parseBtx(rom.member(EMOTE_ROM.archive, member)), tex = set?.textures[0];
  if (!tex || tex.w !== EMOTE_SIZE || tex.h !== EMOTE_SIZE || !set.palettes.length)
    throw new Error(`${EMOTE_ROM.archive} member ${member} is not a ${EMOTE_SIZE} × ${EMOTE_SIZE} emote texture.`);
  return designRed(new Uint8Array(decodeTexture(tex, set, set.palettes[0]).buffer));
}

// The sign's red is the page design's red (#c84a4a, the screens' title bars) instead of the ROM's #ff4100; the bubble's
// white and greys stay the game's
export const EMOTE_RED = Object.freeze([0xc8, 0x4a, 0x4a]);
function designRed(px) {
  for (let i = 0; i < px.length; i += 4) {
    // the ROM's red (255, 65, 0) after the 5-bit colour conversion: high red, low green and blue
    if (px[i + 3] && px[i] > 200 && px[i + 1] < 110 && px[i + 2] < 60) { px[i] = EMOTE_RED[0]; px[i + 1] = EMOTE_RED[1]; px[i + 2] = EMOTE_RED[2]; }
  }
  return px;
}

/** Both icons from the ROM ({'!': pixels, '?': pixels}); it loads their members first when the image streams. */
export async function loadRomEmotes(rom) {
  await Promise.all(Object.values(EMOTE_ROM.members).map(member => rom.ensureMember?.(EMOTE_ROM.archive, member)));
  return Object.fromEntries(Object.keys(EMOTE_ROM.members).map(kind => [kind, romEmotePixels(rom, kind)]));
}

// The fallback when the ROM cannot be read: 16 × 16 pixel art, k outline, w bubble, x the sign; '.' is clear
const BUBBLE = (rows) => [
  '...kkkkkkkkkk...',
  '..kwwwwwwwwwwk..',
  ...rows,
  '.kwwwwwwwwwwwwk.',
  '.kwwwwwxxwwwwwk.',
  '.kwwwwwxxwwwwwk.',
  '..kwwwwwwwwwwk..',
  '...kkkwwkkkkk...',
  '.....kwwk.......',
  '......kk........',
  '................',
];
const SIGN_ROWS = {
  '!': ['.kwwwwwxxwwwwwk.', '.kwwwwwxxwwwwwk.', '.kwwwwwxxwwwwwk.', '.kwwwwwxxwwwwwk.', '.kwwwwwxxwwwwwk.', '.kwwwwwxxwwwwwk.'],
  '?': ['.kwwwwxxxxwwwwk.', '.kwwwxxwwxxwwwk.', '.kwwwwwwwxxwwwk.', '.kwwwwwwxxwwwwk.', '.kwwwwwxxwwwwwk.', '.kwwwwwxxwwwwwk.'],
};
const COLOURS = { k: [24, 24, 32, 255], w: [255, 255, 255, 255], x: { '!': [0xc8, 0x4a, 0x4a, 255], '?': [0xc8, 0x4a, 0x4a, 255] } };

/** The fallback RGBA pixels (top row first) of the icon of an emote ('!' or '?'). */
export function emotePixels(kind) {
  const rows = BUBBLE(SIGN_ROWS[kind] || SIGN_ROWS['!']), out = new Uint8Array(EMOTE_SIZE * EMOTE_SIZE * 4);
  rows.forEach((row, y) => [...row].forEach((c, x) => {
    const colour = c === 'x' ? COLOURS.x[kind] || COLOURS.x['!'] : COLOURS[c];
    if (colour) out.set(colour, (y * EMOTE_SIZE + x) * 4);
  }));
  return out;
}
