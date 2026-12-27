import { C } from '../shared.js';
import { FIELDS, packedAppearance } from './wardrobe.js';

const STORAGE_KEY = 'hg-showcase-appearance';

export const DEFAULT_APPEARANCE = Object.freeze({
  sprite: 18,
  sex: 0,
  outfit: 0,
  hat: 0,
  color: 0,
  accessory: 0,
  hair: 0,
  skin: 0,
});

const SPRITE_SEX = Object.freeze({
  18: 0,
  25: 1,
  30: 0,
  380: 0,
  132: 1,
  224: 1,
});

export const ALLOWED_SPRITES = Object.freeze(new Set([18, 25, 30, 380, 132, 224]));

// Shared multiplayer memory layout in hgcore.wasm (runtime/multiplayer.c & game/multiplayer.c, layout v9).
const MP_MAGIC_WORD = 0;
const MP_VERSION_WORD = 1;
const MP_ON_WORD = 2;
const MP_SLOT_WORD = 16;
const MP_SLOTS = 32;
const MP_SLOT_WORDS = 8;
const MP_RING_LEN = 8;
const MP_RING_WORD = MP_SLOT_WORD + MP_SLOTS * MP_SLOT_WORDS;            // 272
const MP_SEEN_WORD = MP_RING_WORD + 4 * MP_RING_LEN * MP_SLOTS;          // 1296
const MP_BATTLE_WORD = MP_SEEN_WORD + 2 * MP_SLOTS;                      // 1360
const MP_NET_BYTES = 32768;
const MP_TX_WORD = MP_BATTLE_WORD + 64;                                  // 1424
const MP_RX_WORD = MP_TX_WORD + MP_NET_BYTES / 4;                        // 9616
const MP_SOCIAL_WORD = MP_RX_WORD + MP_NET_BYTES / 4;                    // 17808
const MP_SOCIAL_CMD_WORD = MP_SOCIAL_WORD + 840;                         // 18648
export const MP_LOOK = MP_SOCIAL_CMD_WORD + 54;                          // 18702
const MP_CATALOGUE_WORD = MP_SOCIAL_WORD + 1088 + 32 + 8 * 256;          // 20976
const MP_FOLLOWERS_WORD = MP_CATALOGUE_WORD + 9;                         // 20985
const MP_WORDS = MP_FOLLOWERS_WORD + MP_SLOTS + 1;                       // 21018

const MP_MAGIC = 0x504D4748;
const MP_VERSION = 9;

// Track per-session initialization (keyed by session -> "ptr:byteLength") so remote slots are zeroed once.
const initializedSessions = new WeakMap();

function clampInt(value, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  return i >= 0 && i <= max ? i : fallback;
}

export function sanitizeAppearance(raw) {
  const src = raw && typeof raw === 'object' ? raw : DEFAULT_APPEARANCE;
  const candidateSprite = clampInt(src.sprite, 1023, DEFAULT_APPEARANCE.sprite);
  const validSprite = ALLOWED_SPRITES.has(candidateSprite);
  const sprite = validSprite ? candidateSprite : DEFAULT_APPEARANCE.sprite;
  const sex = validSprite && Object.prototype.hasOwnProperty.call(SPRITE_SEX, sprite)
    ? SPRITE_SEX[sprite]
    : (validSprite ? clampInt(src.sex, FIELDS.sex.length - 1, DEFAULT_APPEARANCE.sex) : DEFAULT_APPEARANCE.sex);
  return {
    sprite,
    sex,
    outfit: 0,
    hat: 0,
    color: 0,
    accessory: 0,
    hair: 0,
    skin: 0,
  };
}

export function loadSavedAppearance() {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    return sanitizeAppearance(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function saveAppearance(appearance) {
  const clean = sanitizeAppearance(appearance);
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
  return clean;
}

/**
 * Writes the player's sprite + wardrobe look directly into hgcore.wasm's shared MP memory
 * so the 3D avatar hot-swaps on the next field frame with zero backend and zero remote players.
 * Returns true when applied, or false if the session / WASM shared memory is not ready yet.
 */
export function applyAppearanceToSession(session, appearance) {
  if (!session || !session.ctrl || !session.mem) return false;
  const ptr = Atomics.load(session.ctrl, C.MP_PTR);
  if (!ptr || (ptr & 3) !== 0) return false;

  const buffer = session.mem.buffer || session.mem;
  if (!buffer || ptr < 0 || ptr + MP_WORDS * 4 > buffer.byteLength) return false;

  const words = new Int32Array(buffer, ptr, MP_WORDS);
  if (words[MP_MAGIC_WORD] !== MP_MAGIC || words[MP_VERSION_WORD] !== MP_VERSION) {
    return false;
  }

  const key = `${ptr}:${buffer.byteLength}`;
  if (initializedSessions.get(session) !== key) {
    for (let slot = 0; slot < MP_SLOTS; slot++) {
      const base = MP_SLOT_WORD + slot * MP_SLOT_WORDS;
      for (let k = 0; k < MP_SLOT_WORDS; k++) {
        Atomics.store(words, base + k, 0);
      }
      Atomics.store(words, MP_FOLLOWERS_WORD + slot, 0);
    }
    initializedSessions.set(session, key);
  }

  const clean = sanitizeAppearance(appearance);
  Atomics.store(words, MP_ON_WORD, 1);
  Atomics.store(words, MP_LOOK, packedAppearance(clean));
  return true;
}
