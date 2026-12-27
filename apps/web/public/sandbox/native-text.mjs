// sandbox/native-text.mjs - native texts of the story (docs/features/localization.md#native-texts): the game's
// evolution scene, the small talk in the interiors of Taichung (interior-texts.mjs) in both languages (the flag button
// switches them mid-game), and the story's map names. The web Trainer Card owns its labels and title. The game reads a
// message bank of the ROM image each time it prints a line, so a copy of the bank with new rows, written after the
// image before the game boots (as the terrain repair of terrain-textures.mjs), changes those lines only. The other
// rows keep their bytes. No native rebuild. A language change sends the evolution bank of the new language to the
// running game (evolutionBank, game-map.mjs relanguage), also while the scene runs.
import { RomImage, NARC } from '../editor/rom.mjs';
import { CHARS } from './ds-chars.js';
import { INTERIOR_TEXTS } from './interior-texts.mjs';

export const EVOLUTION_BANK = 197;
/**
 * The Spanish rows of the evolution scene and the moves that the evolved AI learns. {n} is the n-th control code of
 * the game's own row, in its order (the old and new names, a move, the waits, the yes/no box); \n is a new line,
 * \r the next box. A row whose controls do not match keeps the game's text.
 */
export const EVOLUTION_ES = Object.freeze({
  915: '¿Eh?\n¡{0} está evolucionando!',
  916: '¿Eh?\r',
  917: '¡{0} está evolucionando!',
  918: '{0}¡Enhorabuena! ¡{1}\nse ha convertido en {2}!{3}\r',
  919: '¿Eh? ¡{0}\nha dejado de evolucionar!\r',
  920: '¿... ...?\r',
  1188: '{0} no ha aprendido\n{1}.\r',
  1193: '{0} quiere aprender\nel movimiento {1}.\r',
  1194: 'Pero {0} ya conoce\ncuatro movimientos.\r',
  1195: '¿Olvidar un movimiento? {0}',
  1196: '¿Qué movimiento debe olvidar?\r',
  1197: '¿Dejar de enseñarle\n{0}? {1}',
  1198: '{0} no ha aprendido\n{1}.\r',
  1199: '1, {0}2 y{1}... {2}... {3}{4}¡Puf!\r',
  1200: '{0} ha olvidado\n{1}.\r',
  1201: 'Y...\r',
  1202: '¡{0} ha aprendido\n{1}!{2}{3}\r',
});

const NEW_LINE = 0xE000, NEXT_BOX = 0x25BC, NEXT_BOX_SCROLL = 0x25BD, CONTROL = 0xFFFE, END = 0xFFFF;
const rowKey = (key, i) => { const k = (765 * (i + 1) * key) & 0xFFFF; return (k | (k << 16)) >>> 0; };

/** The rows of a message bank as character codes (decrypted, with the end code). */
export function readBank(bank) {
  const view = new DataView(bank.buffer, bank.byteOffset, bank.byteLength);
  const count = view.getUint16(0, true), key = view.getUint16(2, true), rows = [];
  for (let i = 0; i < count; i++) {
    const k = rowKey(key, i), at = (view.getUint32(4 + i * 8, true) ^ k) >>> 0, len = (view.getUint32(8 + i * 8, true) ^ k) >>> 0;
    if (at + len * 2 > bank.length) throw new Error(`message bank: row ${i} is outside the bank`);
    let cipher = ((i + 1) * 596947) & 0xFFFF; const codes = [];
    for (let j = 0; j < len; j++) { codes.push(view.getUint16(at + j * 2, true) ^ cipher); cipher = (cipher + 18749) & 0xFFFF; }
    rows.push(codes);
  }
  return { key, rows };
}

/** A message bank from rows of character codes (the game's encryption with the bank key). */
export function buildBank(rows, key) {
  const header = 4 + rows.length * 8, out = new Uint8Array(header + rows.reduce((n, r) => n + r.length * 2, 0)), view = new DataView(out.buffer);
  view.setUint16(0, rows.length, true); view.setUint16(2, key, true);
  let at = header;
  rows.forEach((codes, i) => {
    const k = rowKey(key, i);
    view.setUint32(4 + i * 8, (at ^ k) >>> 0, true); view.setUint32(8 + i * 8, (codes.length ^ k) >>> 0, true);
    let cipher = ((i + 1) * 596947) & 0xFFFF;
    for (const c of codes) { view.setUint16(at, c ^ cipher, true); at += 2; cipher = (cipher + 18749) & 0xFFFF; }
  });
  return out;
}

/** The control codes of a row (FFFE, command, count, params…), in their order. */
function controls(codes) {
  const out = [];
  for (let i = 0; i < codes.length; i++) if (codes[i] === CONTROL) { const n = codes[i + 2] ?? 0; out.push(codes.slice(i, i + 3 + n)); i += 2 + n; }
  return out;
}

/** A template as character codes, with the controls of the game's row; null when they do not match. */
export function encodeRow(template, original) {
  const ctl = controls(original), used = new Set(), out = [];
  for (let i = 0; i < template.length; i++) {
    const c = template[i], ref = c === '{' ? /^\{(\d+)\}/.exec(template.slice(i)) : null;
    if (ref) { const n = Number(ref[1]); if (!ctl[n] || used.has(n)) return null; used.add(n); out.push(...ctl[n]); i += ref[0].length - 1; }
    else if (c === '\n') out.push(NEW_LINE);
    else if (c === '\r') out.push(NEXT_BOX);
    else if (c === '\f') out.push(NEXT_BOX_SCROLL);
    else if (Object.hasOwn(CHARS, c)) out.push(CHARS[c]);
    else return null;
  }
  if (used.size !== ctl.length) return null; // each name, wait and box of the game's row stays
  return [...out, END];
}

/** Bank 197 with the Spanish rows of EVOLUTION_ES (a row that does not match keeps the game's text). */
export function spanishEvolutionBank(bank) {
  const { key, rows } = readBank(bank);
  let changed = 0;
  for (const [i, template] of Object.entries(EVOLUTION_ES)) {
    const row = rows[Number(i)], codes = row && encodeRow(template, row);
    if (codes) { rows[Number(i)] = codes; changed++; }
  }
  return { bank: buildBank(rows, key), changed };
}

/** The map names bank: the native map name popup, the town map and the Pokégear read the name of a map section here. */
export const MAP_NAMES_BANK = 279;
/**
 * The story's names of native map sections, the same in both languages. Route 45 (map section 193, native map 47) is
 * only the Asturias placeholder of the story (the train's arrival, sandbox/asturias.json): its popup says "Asturias".
 */
export const MAP_NAMES = Object.freeze({ 193: 'Asturias' });

/** Bank 279 with the story's map names of MAP_NAMES (a name that the font cannot write keeps the game's text). */
export function storyMapNamesBank(bank) {
  const { key, rows } = readBank(bank);
  let changed = 0;
  for (const [i, name] of Object.entries(MAP_NAMES)) {
    const row = rows[Number(i)], codes = row && encodeRow(name, row);
    if (codes) { rows[Number(i)] = codes; changed++; }
  }
  return { bank: buildBank(rows, key), changed };
}

/** A bank with the rows of `texts` ({ row: { en, es } }) in this language (a row that does not match keeps the game's text). */
export function interiorBank(bank, texts, lang) {
  const { key, rows } = readBank(bank);
  let changed = 0;
  for (const [i, text] of Object.entries(texts)) {
    const row = rows[Number(i)], codes = row && encodeRow(text[lang === 'es' ? 'es' : 'en'], row);
    if (codes) { rows[Number(i)] = codes; changed++; }
  }
  return { bank: buildBank(rows, key), changed };
}

/** A copy of the ROM image whose msg archive has these banks as new members after the image (as terrain-textures.mjs). */
function withMessageBanks(bytes, rom, banks) {
  const starts = new Map();
  let end = bytes.length;
  for (const [id, bank] of banks) { const start = Math.ceil(end / 16) * 16; starts.set(id, start); end = start + bank.length; }
  const out = new Uint8Array(end);
  out.set(bytes);
  const view = new DataView(out.buffer), archive = rom.narc(NARC.msg), file = rom.fileId(NARC.msg);
  for (const [id, bank] of banks) {
    const start = starts.get(id);
    out.set(bank, start);
    view.setUint32(archive.btaf + 12 + id * 8, start - archive.data, true);
    view.setUint32(archive.btaf + 16 + id * 8, start + bank.length - archive.data, true);
  }
  view.setUint32(rom.fat + file * 8 + 4, out.length, true);
  return out;
}

const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The banks of the last image of nativeTexts that change with the language: bank id -> { en, es }. */
let languages = null;

/**
 * A copy of the ROM image with the story's native texts for the page language: the story's map names (bank 279, both
 * languages), the interiors' small talk (INTERIOR_TEXTS) and, on a Spanish page, the Spanish evolution scene (bank 197).
 * The page keeps these banks in both languages for a language change (languageBanks).
 */
export const nativeBankIds = [EVOLUTION_BANK, MAP_NAMES_BANK, ...Object.keys(INTERIOR_TEXTS).map(Number)];

// Prepare only the message members the story changes. A streamed map writes
// these into its reserved tail after those members arrive.
export function storyNativeBanks(rom, lang) {
  languages = null;
  const banks = new Map(), both = new Map(), count = rom.count(NARC.msg);
  const game = rom.member(NARC.msg, EVOLUTION_BANK).slice();
  both.set(EVOLUTION_BANK, { en: game, es: spanishEvolutionBank(game).bank });
  for (const [id, texts] of Object.entries(INTERIOR_TEXTS)) {
    const bank = Number(id) < count ? rom.member(NARC.msg, Number(id)) : null;
    if (!bank?.length) continue;
    try { both.set(Number(id), { en: interiorBank(bank, texts, 'en').bank, es: interiorBank(bank, texts, 'es').bank }); }
    catch (error) { console.warn(`Interior texts: bank ${id}:`, error); } // the game's text; the other banks stay
  }
  banks.set(MAP_NAMES_BANK, storyMapNamesBank(rom.member(NARC.msg, MAP_NAMES_BANK)).bank);
  for (const [id, bank] of both) {
    const want = bank[lang === 'es' ? 'es' : 'en'];
    if (!sameBytes(want, rom.member(NARC.msg, id))) banks.set(id, want);
  }
  languages = both;
  return banks;
}

export function nativeTexts(bytes, lang) {
  const rom = new RomImage(bytes);
  return withMessageBanks(bytes, rom, storyNativeBanks(rom, lang));
}

/**
 * The banks in this language for a running game (game-map.mjs relanguage): bank id -> bytes, or null when the game has
 * them all already. `now(id)` is the game's bank. A bank that is neither language of the last image of nativeTexts
 * (another image) is left out. The result holds every bank, also the ones that do not change, because they all go
 * again to the same place (editor/live.mjs setNatives).
 */
export function languageBanks(now, lang) {
  if (!languages) return null;
  const out = new Map();
  let change = false;
  for (const [id, bank] of languages) {
    const have = now(id), want = bank[lang === 'es' ? 'es' : 'en'];
    if (!Object.values(bank).some((b) => sameBytes(have, b))) continue;
    if (!sameBytes(have, want)) change = true;
    out.set(id, want);
  }
  return change ? out : null;
}
