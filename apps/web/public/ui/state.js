// Read-only game state and a request queue for the game's existing menus.
// Layout 3 is defined in game/ui.h; runtime/ui.c owns the shared storage.
// Removed presentation words 261, 267 and 279-288 stay reserved.
export const UI = {
  MAGIC: 0x49554748, VERSION: 3, WORDS: 304, MON: 32, MON_WORDS: 32,
  REQUEST: 256, ACTION: 257, ACK: 258, RESULT: 259, MESSAGE_SPEED: 260,
  // talking to the player's AI: the game counts each talk (game/ui.h, sandbox/game-map.mjs aiTalk)
  FOLLOWER_TALK: 262,
  // the picture windows of scenes: the page draws them (1), the game names the open picture's species (sandbox/ai-intro.mjs)
  WEB_PIC: 263, PIC: 264,
  // Taichung's scooter: the page writes its colour 1-4 (0 none) while the player rides (game/walk_speed.h, sandbox/game-map.mjs scooter)
  SCOOTER: 265,
  TRAINER_ID: 268,
  START_YEAR: 269, START_MONTH: 270, START_DAY: 271,
  OPTIONS_SEQ: 272,
  OPTIONS_TEXT_SPEED: 273, OPTIONS_BATTLE_SCENE: 274, OPTIONS_BATTLE_STYLE: 275,
  OPTIONS_SOUND_METHOD: 276, OPTIONS_BUTTON_MODE: 277, OPTIONS_FRAME: 278,
  VALID: 1, FIELD: 2, FREE: 4, NATIVE: 8, BATTLE: 16, ROOT: 32, MULTIPLAYER: 64,
};

function text(words, start, length) {
  let out = '';
  for (let i = 0; i < length; i++) {
    const c = words[start + i];
    if (c === 0xffff || c === 0) break;
    if (c >= 0x12b && c < 0x145) out += String.fromCharCode(65 + c - 0x12b);
    else if (c >= 0x145 && c < 0x15f) out += String.fromCharCode(97 + c - 0x145);
    else if (c >= 0x121 && c < 0x12b) out += String.fromCharCode(48 + c - 0x121);
    else out += ({ 0x1de: ' ', 0x1ab: '.', 0x1ac: ',', 0x1ad: '…', 0x1ae: '·', 0x1b0: '!', 0x1b1: '?', 0x1be: '-', 0x1bb: '♂', 0x1bc: '♀' })[c] || '';
  }
  return out;
}

export class GameUiState {
  constructor(getSession, C) { this.getSession = getSession; this.C = C; }

  words() {
    const session = this.getSession();
    if (!session?.mem) return null;
    const ptr = Atomics.load(session.ctrl, this.C.UI_PTR);
    if (!ptr || ptr + UI.WORDS * 4 > session.mem.buffer.byteLength) return null;
    if (this.session !== session) { this.session = session; this.last = null; }
    const words = new Int32Array(session.mem.buffer, ptr, UI.WORDS);
    return words[0] === UI.MAGIC && words[1] === UI.VERSION ? words : null;
  }

  read() {
    const w = this.words();
    if (!w || !(Atomics.load(w, 4) & UI.VALID)) return null;
    const before = Atomics.load(w, 2), optionsBefore = Atomics.load(w, UI.OPTIONS_SEQ);
    if (!before || before & 1 || optionsBefore & 1) return this.last || null;
    const copy = w.slice(0, UI.WORDS);
    if (Atomics.load(w, 2) !== before || Atomics.load(w, UI.OPTIONS_SEQ) !== optionsBefore) return this.last || null;
    if (copy[UI.OPTIONS_SEQ] & 1) return this.last || null;
    const party = [];
    for (let i = 0; i < Math.min(6, Math.max(0, copy[12])); i++) {
      const m = UI.MON + i * UI.MON_WORDS;
      party.push({ species: copy[m], level: copy[m + 1], hp: copy[m + 2], maxHp: copy[m + 3], status: copy[m + 4],
        item: copy[m + 5], egg: !!copy[m + 6], form: copy[m + 7], moves: [...copy.slice(m + 8, m + 12)],
        pp: [...copy.slice(m + 12, m + 16)], nickname: text(copy, m + 16, 11) });
    }
    this.last = { flags: copy[4], action: copy[5], money: copy[6], badges: copy[7], mapId: copy[8],
      playTime: copy[9], caught: copy[10], seen: copy[11], available: copy[13], x: copy[14], z: copy[15],
      iconPtr: copy[16], trainerId: copy[UI.TRAINER_ID] >>> 0,
      startYear: copy[UI.START_YEAR] >>> 0, startMonth: copy[UI.START_MONTH] >>> 0, startDay: copy[UI.START_DAY] >>> 0,
      name: text(copy, 24, 8), party, seq: before, frame: copy[3], optionsSeq: copy[UI.OPTIONS_SEQ] || 0,
      options: { textSpeed: copy[UI.OPTIONS_TEXT_SPEED], battleScene: copy[UI.OPTIONS_BATTLE_SCENE], battleStyle: copy[UI.OPTIONS_BATTLE_STYLE], soundMethod: copy[UI.OPTIONS_SOUND_METHOD], buttonMode: copy[UI.OPTIONS_BUTTON_MODE], frame: copy[UI.OPTIONS_FRAME] } };
    return this.last;
  }

  setMessageSpeed(speed) { const w = this.words(); if (w) Atomics.store(w, UI.MESSAGE_SPEED, speed); }
}
