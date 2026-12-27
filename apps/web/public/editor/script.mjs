// script.mjs - the scripts, messages and event entries of the editor map's
// people, signs and triggers.
//
// Scripts are the game's own bytecode (asm/macros/script.inc), messages the
// game's encrypted text format (tools/msgenc). People who heal or sell call the
// game's standard scripts (std_nurse_joy, std_mart_intro + std_pokemart), item
// balls the game's item ball routine (script 7255).
//
// Scenes (doc.scenes) are scripts that the page starts: the map's frame table runs
// scene n when the scene var holds n (webport/game/editor_map.c writes the page's
// request there). A scene sets the done var to n when it ends. A text is a string
// or { es, en }: the compiler takes the page language. A person with `scene` runs that
// scene when the player talks to the person; the step { facePlayer: true } turns that
// person to the player. The step { quiz } asks a question with the game's own choice
// menu (script commands 65-67, as the original multichoice menus) until the right
// answer; the scene then ends with the count of wrong answers in the done var
// (choiceDone). A quiz without `answer` asks once and ends with the chosen option
// there (the server decides; the page starts the next scene). The step { tip } shows a
// text that nobody says (a notification, a note, an item) in the game's Trainer Tips
// window instead of the message box. The game copies the done var to the page only while the player is
// free (EditorMap_Poll), so a scene reports at its end, not in the middle.

const OP = {
  End: 2, Wait: 3, CompareVarToValue: 17, CallStd: 20, GoTo: 22, GoToIf: 28, SetFlag: 30, ClearFlag: 31, CheckFlag: 32, AddVar: 39, SetVar: 41,
  NPCMsg: 45, NPCMsgWide: 854, // webport command with the same window path as NPCMsg and a u16 message ID
  WaitButton: 50, CloseMsg: 53, HoldMsg: 54, SetSignpostMap: 56, SetSignpostAction: 57,
  WaitSignpostAction: 58, TrainerTips: 59, TrainerTipsWide: 852, WaitSignpost: 60, MenuInit: 65, MenuItem: 66, MenuItemWide: 853, MenuExec: 67, PlaySE: 73, WaitSE: 75, PlayCry: 76, WaitCry: 77,
  PlayFanfare: 78, WaitFanfare: 79,
  ApplyMovement: 94, WaitMovement: 95, LockAll: 96, ReleaseAll: 97, ShowPerson: 100, HidePerson: 101, FacePlayer: 104,
  FadeScreen: 174, WaitFade: 175, BufferPlayersName: 190, ShowMonPic: 452, HideMonPic: 453,
};
// a flash of lightning: the palette fade in white (RGB555), held for a few frames. The game's own camera shake
// (ScreenShake, 561) swaps the camera and the page's view jumps with it: a map with settings.flashQuake shakes the page's
// game screen when the screen goes white in a scene instead (sandbox/game-map.mjs flashQuake)
const WHITE = 0x7fff, FLASH_HOLD = 3;
const SE_SELECT = 1500;
// the signpost window: its types (2 wooden sign, 3 Trainer Tips) and MAPSIGNCOMMAND_WIPE_OUT, _WIPE_IN (constants/scrcmd.h)
const SIGN_TYPE = { wood: 2, tips: 3 }, SIGN_WIPE_OUT = 2, SIGN_WIPE_IN = 3;
// The out var of a scene's tip (VAR_SPECIAL_x800B): with it the game's tip and its wait ignore the arrow keys (the web
// core, src/scrcmd_c.c NativeScript_WaitTrainerTips and NativeScript_WaitSignpost), so a scene's tip neither closes nor
// turns the player as a sign does when the player walks away. Signs keep VAR_SPECIAL_RESULT.
const SCENE_TIP_VAR = 0x800B;
const STD = { signpost: 2000, nurse: 2002, martIntro: 2011, pokemart: 2048, specialMart: 2052, giveItemVerbose: 2033, itemBall: 7255 };
const VAR = { x8004: 0x8004, x8005: 0x8005, x8007: 0x8007, x8008: 0x8008, x8009: 0x8009, result: 0x800C, temp: 0x4000 };
const ITEM_FLAG_BASE = 800;   // HIDDEN_ITEMS_FLAG_BASE: a fresh sandbox game never sets them
const GIVER_FLAG_BASE = 1000; // more hidden item flags
const SCENE_FLAG_BASE = 960, SCENE_FLAGS = 40; // people that scenes show or hide
// EDITOR_SCENE_VAR, EDITOR_SCENE_DONE_VAR (sandbox_config.h), the gate var that scene steps set and
// scene triggers check; ordinary triggers use the temp vars below them (0x4000 + their index)
const SCENE_VAR = 0x401F, SCENE_DONE_VAR = 0x401E, GATE_VAR = 0x401D, MAX_TRIGGERS = 29, MAX_SCENES = 80;
const PLAYER = 255;
// A scene with a quiz step ends with CHOICE_BASE + 64 × scene + the count of wrong answers (0-63) in the done var (the
// last answer is the right one). The page reads it as { scene, wrong } (readDone). A quiz without `answer` (the server
// decides) ends with CHOICE_BASE + 64 × scene + the chosen option in the same field. Scene ids stay below 256, so the
// values never meet a plain scene id.
export const CHOICE_BASE = 0x1000;
export const choiceDone = (scene, wrong = 0) => CHOICE_BASE + 64 * scene + Math.min(63, wrong);
export function readDone(value) {
  const v = Number(value) || 0;
  return v >= CHOICE_BASE && v < CHOICE_BASE + 64 * 256 ? { scene: (v - CHOICE_BASE) >> 6, wrong: (v - CHOICE_BASE) & 63 } : { scene: v, wrong: null };
}
// the choice menu's window (tiles from the top left of the top screen): right of the middle, above the message box
const MENU = { x: 25, y: 11 };
// The window grows to the right with its longest option (the cursor, 12 px, and the text), and the screen is 32 tiles
// wide: a window past the edge wraps round to the left side. So the menu moves left until its longest option fits,
// with a generous 7 px for a capital or a digit and 6 px for the rest (the game's font is narrower).
const optionPx = (o) => [...o].reduce((w, c) => w + (/[A-ZÁÉÍÓÚÜÑ0-9]/.test(c) ? 7 : 6), 0);
export const menuX = (options) => Math.min(MENU.x, 31 - Math.ceil((12 + Math.max(...options.map(optionPx))) / 8));
// scene texts use 34 characters a line: the native box holds about 37 of mixed case (30: older map texts)
const SCENE_WIDTH = 34;
// movement commands (MovementAction): + the direction (up, down, left, right)
const STEP = { face: 0, slow: 8, normal: 12, fast: 16 };
// emotes: "!" (movement 75) and "!!" (movement 103, the rematch "!!" of HGSS; "?" is its old name, still read)
const EMOTE = { '!': 75, '!!': 103, '?': 103 };
// movement types (map object movement codes)
const FACE = { up: 14, down: 15, left: 16, right: 17 };
const MOVE = { look: 2, wander: 3, upDown: 4, leftRight: 5 };
const DIR = { up: 0, down: 1, left: 2, right: 3 };

class Asm {
  constructor() { this.b = []; this.fix = []; this.labels = {}; }
  u8(v) { this.b.push(v & 0xFF); }
  u16(v) { this.b.push(v & 0xFF, (v >> 8) & 0xFF); }
  u32(v) { this.u16(v & 0xFFFF); this.u16((v >>> 16) & 0xFFFF); }
  op(o, ...args) { this.u16(OP[o]); for (const [kind, v] of args) kind === 8 ? this.u8(v) : this.u16(v); }
  label(n) { this.labels[n] = this.b.length; }
  jump(op, n, cond) { this.u16(OP[op]); if (cond !== undefined) this.u8(cond); this.fix.push([this.b.length, n]); this.u32(0); }
  // ApplyMovement: a person and a movement list (label), relative like a jump
  move(person, n) { this.u16(OP.ApplyMovement); this.u16(person); this.fix.push([this.b.length, n]); this.u32(0); }
  get pos() { return this.b.length; }
  bytes() {
    for (const [at, n] of this.fix) {
      const rel = this.labels[n] - at - 4;
      this.b[at] = rel & 0xFF; this.b[at + 1] = (rel >> 8) & 0xFF; this.b[at + 2] = (rel >> 16) & 0xFF; this.b[at + 3] = (rel >>> 24) & 0xFF;
    }
    return Uint8Array.from(this.b);
  }
}

// ------------------------------------------------------------------ messages
// text -> lines of at most `width` characters, two lines per box. "{PLAYER}" is
// the player's name.
export function layoutText(text, width = 30) {
  const boxes = [];
  for (const para of String(text || '').replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = [];
    for (const raw of para.split('\n')) {
      let line = '';
      for (const word of raw.split(/\s+/).filter(Boolean)) {
        const w = word.replace('{PLAYER}', 'PLAYERX');
        if (line && (line.replace('{PLAYER}', 'PLAYERX') + ' ' + w).length > width) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
      }
      if (line) lines.push(line);
    }
    for (let i = 0; i < lines.length; i += 2) boxes.push(lines.slice(i, i + 2));
  }
  return boxes.length ? boxes : [['...']];
}

// characters the game font lacks: the nearest one it has (« » showed as ?…?, which reads as a question)
export const TEXT_SUBST = Object.freeze({ "'": '’', '"': '”', '`': '‘', '«': '“', '»': '”' });

function encodeText(text, charmap, width) {
  const out = [];
  const boxes = layoutText(text, width);
  const fallback = charmap['?'] || 0x1AC;
  const subst = TEXT_SUBST;
  boxes.forEach((box, bi) => {
    if (bi) out.push(0x25BC);              // \r: next box
    box.forEach((line, li) => {
      if (li) out.push(0xE000);            // \n
      for (let i = 0; i < line.length; i++) {
        if (line.startsWith('{PLAYER}', i)) { out.push(0xFFFE, 0x0103, 2, 0, 0); i += 7; continue; }
        const ch = line[i];
        out.push(charmap[ch] ?? charmap[subst[ch]] ?? fallback);
      }
    });
  });
  out.push(0xFFFF);
  return out;
}

// texts: strings, or { text, width } for a line width other than 30 characters
export function buildMessages(texts, charmap) {
  if (texts.length > 0xFFFF) throw new Error('A map holds at most 65535 texts.');
  const enc = texts.map((t) => typeof t === 'object' ? encodeText(t.text, charmap, t.width) : encodeText(t, charmap));
  const key = 0x1234;
  const head = 4 + 8 * enc.length;
  const total = head + 2 * enc.reduce((n, e) => n + e.length, 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, enc.length, true); dv.setUint16(2, key, true);
  let off = head;
  enc.forEach((e, i) => {
    let k = (765 * (i + 1) * key) & 0xFFFF;
    k = (k | (k << 16)) >>> 0;
    dv.setUint32(4 + 8 * i, (off ^ k) >>> 0, true);
    dv.setUint32(8 + 8 * i, (e.length ^ k) >>> 0, true);
    let ck = ((i + 1) * 596947) & 0xFFFF;
    for (let j = 0; j < e.length; j++) { dv.setUint16(off + 2 * j, (e[j] ^ ck) & 0xFFFF, true); ck = (ck + 18749) & 0xFFFF; }
    off += 2 * e.length;
  });
  return out;
}

// ------------------------------------------------------------------- scripts
// a text in the page language: a string, or { es, en }
export const localText = (t, lang = 'en') => t && typeof t === 'object' ? t[lang] ?? t.en ?? t.es ?? '' : t;
// "{PLAYER}" in a text of any language: the script buffers the name for all languages, so the script bytes do not
// depend on the language and a language change sends only the message bank (game-map.mjs relanguage)
const named = (t) => (t && typeof t === 'object' ? Object.values(t) : [t]).some((v) => /\{PLAYER\}/.test(String(v ?? '')));

// a scene path: 'up up left', 'up*3' or a list of these words -> [[direction, count]]
function parsePath(path) {
  const out = [];
  for (const word of (Array.isArray(path) ? path.join(' ') : String(path || '')).split(/[\s,]+/).filter(Boolean)) {
    const [, dir, n] = /^(up|down|left|right)(?:\*(\d+))?$/.exec(word) || [];
    if (!dir) throw new Error(`A scene path has the unknown step "${word}". Use up, down, left, right or up*3.`);
    const last = out[out.length - 1];
    if (last && last[0] === dir) last[1] += Number(n || 1); else out.push([dir, Number(n || 1)]);
  }
  if (!out.length) throw new Error('A scene move has an empty path.');
  return out;
}

export function buildScripts(doc, cat, lang = 'en') {
  const texts = [];
  const text = (t) => localText(t, lang);
  const msg = (t, width) => { texts.push(width ? { text: t || '', width } : t || ''); if (texts.length > 0xFFFF) throw new Error('A map holds at most 65535 texts.'); return texts.length - 1; };
  const npcMsg = (a, message) => a.op(message <= 0xFF ? 'NPCMsg' : 'NPCMsgWide', [message <= 0xFF ? 8 : 16, message]);
  const trainerTips = (a, message, out) => a.op(message <= 0xFF ? 'TrainerTips' : 'TrainerTipsWide', [message <= 0xFF ? 8 : 16, message], [16, out]);
  const scripts = [];   // Asm per script; event script id = index + 1
  const add = (fn) => { const a = new Asm(); fn(a); scripts.push(a); return scripts.length; };
  const talk = (a, t, face = true, fallback = '') => {
    const text = localText(t, lang) || fallback;
    a.op('PlaySE', [16, SE_SELECT]); a.op('LockAll');
    if (face) a.op('FacePlayer');
    if (named(t)) a.op('BufferPlayersName', [8, 0]);
    npcMsg(a, msg(text)); a.op('WaitButton'); a.op('CloseMsg'); a.op('ReleaseAll'); a.op('End');
  };
  // a text in the signpost window (as TrainerTipsEx, asm/macros/script.inc): the window slides in and the text prints
  // (the out var gets 2 when it has printed; 0 when an arrow key stopped it, only at a sign: SCENE_TIP_VAR)
  const signBox = (a, type, t, width, out = VAR.result) => {
    a.op('SetSignpostMap', [8, type], [16, 0]);
    a.op('SetSignpostAction', [8, SIGN_WIPE_IN]); a.op('WaitSignpostAction');
    if (named(t)) a.op('BufferPlayersName', [8, 0]);
    trainerTips(a, msg(text(t) || '...', width), out);
  };
  const objects = [], bgs = [], coords = [];
  let itemN = 0, giverN = 0;
  // scene people: a key names a person in scene steps; hidden people and people that scenes
  // show or hide get a flag, which the map's transition script sets (hidden) or clears at each load
  const keys = new Map(), scenes = doc.scenes || [];
  doc.people.forEach((p, i) => {
    if (p.key === undefined) return;
    if (typeof p.key !== 'string' || !p.key || p.key === 'player' || keys.has(p.key)) throw new Error(`Two people have the scene key "${p.key}", or the key is not valid.`);
    keys.set(p.key, i);
  });
  const shown = new Set(scenes.flatMap((sc) => (sc.steps || []).flatMap((st) => [st.show, st.hide]).filter((k) => k !== undefined)));
  const sceneFlag = new Map();
  doc.people.forEach((p, i) => {
    if ((p.kind || 'npc') === 'item' || !(p.hidden || shown.has(p.key))) return;
    if (sceneFlag.size >= SCENE_FLAGS) throw new Error(`A map holds at most ${SCENE_FLAGS} hidden or scene-shown people.`);
    sceneFlag.set(i, SCENE_FLAG_BASE + sceneFlag.size);
  });
  const flags = new Map(); // person index -> its event flag
  // talk scenes: talking to a person with `scene` runs that scene (people[i].scene). A talk scene also sets the
  // done var to 0 when it starts, so the page sees each end of it, also the same scene again.
  const talkScenes = new Map(); // person index -> scene id
  doc.people.forEach((p, i) => {
    let script;
    const kind = p.kind || 'npc';
    if (kind === 'item') {
      script = add((a) => { a.op('SetVar', [16, VAR.x8008], [16, p.item || 17]); a.op('SetVar', [16, VAR.x8009], [16, Math.max(1, p.count || 1)]); a.op('CallStd', [16, STD.itemBall]); a.op('End'); });
    } else if (kind === 'nurse') {
      script = add((a) => { a.op('SetVar', [16, VAR.x8007], [16, 0]); a.op('CallStd', [16, STD.nurse]); a.op('End'); });
    } else if (kind === 'clerk') {
      script = add((a) => {
        a.op('PlaySE', [16, SE_SELECT]); a.op('LockAll'); a.op('FacePlayer');
        a.op('CallStd', [16, STD.martIntro]); a.op('HoldMsg');
        a.op('SetVar', [16, VAR.x8004], [16, p.mart || 0]);
        a.op('CallStd', [16, p.mart ? STD.specialMart : STD.pokemart]);
        a.op('ReleaseAll'); a.op('End');
      });
    } else if (kind === 'giver') {
      const flag = GIVER_FLAG_BASE + giverN++;
      script = add((a) => {
        a.op('PlaySE', [16, SE_SELECT]); a.op('LockAll'); a.op('FacePlayer');
        a.op('CheckFlag', [16, flag]); a.jump('GoToIf', 'after', 1);
        if (named(p.text)) a.op('BufferPlayersName', [8, 0]);
        npcMsg(a, msg(text(p.text) || 'Here, take this!')); a.op('WaitButton');
        a.op('SetVar', [16, VAR.x8004], [16, p.item || 17]); a.op('SetVar', [16, VAR.x8005], [16, Math.max(1, p.count || 1)]);
        a.op('CallStd', [16, STD.giveItemVerbose]);
        a.op('SetFlag', [16, flag]); a.op('CloseMsg'); a.op('ReleaseAll'); a.op('End');
        a.label('after');
        if (named(p.after)) a.op('BufferPlayersName', [8, 0]);
        npcMsg(a, msg(text(p.after) || 'Take good care of it!')); a.op('WaitButton'); a.op('CloseMsg'); a.op('ReleaseAll'); a.op('End');
      });
    } else if (p.scene !== undefined) {
      script = 0; talkScenes.set(i, p.scene); // the scene's own script (set below, after the scenes)
    } else {
      script = add((a) => talk(a, p.text, true, 'Hi!'));
    }
    const move = kind === 'item' ? 0 : (MOVE[p.move] ?? FACE[p.dir] ?? 15);
    const range = p.move === 'wander' || p.move === 'upDown' || p.move === 'leftRight' ? Math.max(1, p.range || 2) : 0;
    const flag = kind === 'item' ? ITEM_FLAG_BASE + itemN++ : sceneFlag.get(i) ?? 0;
    if (flag) flags.set(i, flag);
    objects.push({
      id: i + 1, sprite: p.sprite ?? 3, movement: move, type: 0,
      flag,
      script, dir: DIR[p.dir] ?? 1, param: [0, 0, 0],
      xRange: p.move === 'upDown' ? 0 : range, zRange: p.move === 'leftRight' ? 0 : range,
      x: Math.floor(p.x), z: Math.floor(p.z), y: 0,
    });
  });
  for (const s of doc.signs) {
    const style = s.style || 'wood';
    const script = add((a) => {
      if (style === 'plain') { talk(a, s.text, false); return; }
      // the game's sign end (std_signpost) waits for a key and slides the window out
      signBox(a, style === 'tips' ? SIGN_TYPE.tips : SIGN_TYPE.wood, s.text);
      a.op('CallStd', [16, STD.signpost]); a.op('End');
    });
    // bg type 1, the game's signpost, also reads itself when the player walks north into it (field_control.c
    // FieldSystem_CheckSign); type 0 (s.press) shows only on A, as a knock on a closed door
    bgs.push({ script, type: s.press ? 0 : 1, x: Math.floor(s.x), z: Math.floor(s.z), y: 0, dir: 4 });
  }
  if (doc.triggers.length > MAX_TRIGGERS) throw new Error(`A map holds at most ${MAX_TRIGGERS} step triggers.`);
  doc.triggers.forEach((t, k) => {
    const v = VAR.temp + k, area = { x: Math.floor(t.x), z: Math.floor(t.z), w: Math.max(1, t.w | 0 || 1), h: Math.max(1, t.h | 0 || 1), y: 0 };
    // a scene trigger runs its scene (the script id follows below) while the gate var holds `gate` (default 0)
    if (t.scene !== undefined) { coords.push({ ...area, scene: t.scene, val: t.gate | 0, var: GATE_VAR }); return; }
    const script = add((a) => {
      if (t.once) a.op('SetVar', [16, v], [16, 1]);
      talk(a, t.text, false);
    });
    coords.push({ script, ...area, val: 0, var: v });
  });

  // ---- scenes: SetVar scene 0, LockAll, the steps, SetVar done n, ReleaseAll, End, the movement lists
  const person = (key, where) => {
    if (key === 'player') return PLAYER;
    if (!keys.has(key)) throw new Error(`${where}: no person has the key "${key}".`);
    return keys.get(key) + 1;
  };
  const table = [], talked = new Set(talkScenes.values());
  if (scenes.length > MAX_SCENES) throw new Error(`A map holds at most ${MAX_SCENES} scenes.`);
  for (const sc of scenes) {
    const where = `Scene ${sc.id}`;
    if (!Number.isInteger(sc.id) || sc.id < 1 || sc.id > 250 || table.some(([id]) => id === sc.id)) throw new Error(`${where}: a scene needs its own number from 1 to 250.`);
    const lists = [];   // [label, [[command, count], ...]]
    const script = add((a) => {
      let open = false;
      const close = () => { if (open) a.op('CloseMsg'); open = false; };
      const apply = (key, cmds, wait = true) => {
        const label = `move${lists.length}`;
        lists.push([label, cmds]);
        a.move(person(key, where), label);
        if (wait) a.op('WaitMovement');
      };
      a.op('SetVar', [16, SCENE_VAR], [16, 0]);
      if (talked.has(sc.id)) a.op('SetVar', [16, SCENE_DONE_VAR], [16, 0]);
      a.op('LockAll');
      let quizN = 0;
      const say = (t) => {
        if (named(t)) a.op('BufferPlayersName', [8, 0]);
        npcMsg(a, msg(text(t) || '...', SCENE_WIDTH)); a.op('WaitButton'); open = true;
      };
      for (const st of sc.steps || []) {
        if (st.quiz !== undefined) {
          // { quiz: { show: [texts], ask, options, answer, wrong: [texts], right: [texts] } }: the `show` texts (such as
          // the long options as A) B) C)), then `ask` stays in the message box while the game's choice menu shows the
          // options. A wrong choice adds 1 to the done var, says the `wrong` texts and asks again (from `show`); the
          // right one says the `right` texts and the scene goes on (one quiz in a scene).
          // Without `answer` the server decides: the scene asks once and ends with the chosen option in the done var
          // (choiceDone(scene, option)); the page sends it and starts the scene that follows the server's verdict.
          const q = st.quiz, n = quizN++, server = q.answer === undefined;
          if (n) throw new Error(`${where}: a scene holds one quiz.`);
          if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) throw new Error(`${where}: a quiz has 2 to 4 options.`);
          if (!server && (!Number.isInteger(q.answer) || q.answer < 0 || q.answer >= q.options.length)) throw new Error(`${where}: the quiz answer is the index of an option.`);
          a.op('SetVar', [16, SCENE_DONE_VAR], [16, choiceDone(sc.id, 0)]);
          a.label(`ask${n}`);
          for (const t of q.show || []) say(t);
          if (named(q.ask)) a.op('BufferPlayersName', [8, 0]);
          npcMsg(a, msg(text(q.ask) || '?', SCENE_WIDTH));
          a.op('MenuInit', [8, q.x ?? menuX(q.options.map((o) => text(o) || '?'))], [8, q.y ?? MENU.y], [8, 0], [8, 0], [16, VAR.result]);
          q.options.forEach((o, i) => {
            const message = msg(text(o) || '?');
            a.op(message <= 0xFF ? 'MenuItem' : 'MenuItemWide', [message <= 0xFF ? 8 : 16, message], [8, i]);
          });
          a.op('MenuExec');
          if (server) {
            // each option: the done var gets the quiz base + the option; another result (no option) asks again
            q.options.forEach((_, i) => { a.op('CompareVarToValue', [16, VAR.result], [16, i]); a.jump('GoToIf', `pick${n}_${i}`, 1); });
            a.jump('GoTo', `ask${n}`);
            q.options.forEach((_, i) => { a.label(`pick${n}_${i}`); a.op('SetVar', [16, SCENE_DONE_VAR], [16, choiceDone(sc.id, i)]); a.jump('GoTo', `picked${n}`); });
            a.label(`picked${n}`);
            open = true;
            continue;
          }
          a.op('CompareVarToValue', [16, VAR.result], [16, q.answer]);
          a.jump('GoToIf', `right${n}`, 1);
          a.op('AddVar', [16, SCENE_DONE_VAR], [16, 1]); // one more wrong answer
          for (const t of q.wrong || []) sayOrStep(t);
          a.jump('GoTo', `ask${n}`);
          a.label(`right${n}`);
          for (const t of q.right || []) sayOrStep(t);
          open = true;
        } else step(st);
      }
      // the right and wrong lists of a quiz hold texts and steps too (a flash and a sound: the thunder after a wrong
      // choice); a step is an object that is not a text ({ es, en })
      function sayOrStep(t) { if (t && typeof t === 'object' && !('es' in t) && !('en' in t)) step(t); else say(t); }
      function step(st) {
        if (st.say !== undefined) {
          if (named(st.say)) a.op('BufferPlayersName', [8, 0]);
          npcMsg(a, msg(text(st.say) || '...', SCENE_WIDTH)); a.op('WaitButton'); open = true;
        } else if (st.tip !== undefined) {
          // the message box closes first (the window uses its background layer); A or B (not the arrows: the out var)
          // closes the window, and the scene goes on when it has slid out (its last frame clears the rows of the
          // message box)
          close();
          signBox(a, SIGN_TYPE.tips, st.tip, SCENE_WIDTH, SCENE_TIP_VAR);
          a.op('WaitSignpost', [16, SCENE_TIP_VAR]);
          a.op('SetSignpostAction', [8, SIGN_WIPE_OUT]); a.op('WaitSignpostAction');
        } else if (st.pic !== undefined) a.op('ShowMonPic', [16, st.pic | 0], [16, st.gender | 0]);
        else if (st.unpic) a.op('HideMonPic');
        else if (st.facePlayer === true) a.op('FacePlayer'); // the person the player talks to turns to the player
        else {
          close();
          if (st.move !== undefined) {
            const base = STEP[st.speed || 'normal'];
            if (base === undefined || base === STEP.face) throw new Error(`${where}: speed is slow, normal or fast.`);
            apply(st.move, parsePath(st.path).map(([dir, n]) => [base + DIR[dir], n]), st.async !== true);
          } else if (st.face !== undefined) {
            if (DIR[st.dir] === undefined) throw new Error(`${where}: face needs dir up, down, left or right.`);
            apply(st.face, [[STEP.face + DIR[st.dir], 1]]);
          } else if (st.emote !== undefined) {
            if (!EMOTE[st.kind || '!']) throw new Error(`${where}: an emote is "!" or "!!".`);
            apply(st.emote, [[EMOTE[st.kind || '!'], 1]]);
          } else if (st.show !== undefined) {
            const id = person(st.show, where);
            a.op('ClearFlag', [16, flags.get(id - 1)]); a.op('ShowPerson', [16, id]);
          } else if (st.hide !== undefined) a.op('HidePerson', [16, person(st.hide, where)]);
          else if (st.wait !== undefined) a.op('Wait', [16, Math.max(1, st.wait | 0)], [16, VAR.result]);
          else if (st.gate !== undefined) a.op('SetVar', [16, GATE_VAR], [16, st.gate | 0]);
          else if (st.sound !== undefined) { a.op('PlaySE', [16, st.sound | 0]); if (st.async !== true) a.op('WaitSE', [16, st.sound | 0]); }
          else if (st.fanfare !== undefined) { a.op('PlayFanfare', [16, st.fanfare | 0]); a.op('WaitFanfare'); }
          else if (st.cry !== undefined) { a.op('PlayCry', [16, st.cry | 0], [16, 0]); a.op('WaitCry'); }
          else if (st.fade !== undefined) {
            if (st.fade !== 'out' && st.fade !== 'in') throw new Error(`${where}: fade is "out" or "in".`);
            a.op('FadeScreen', [16, 6], [16, 1], [16, st.fade === 'in' ? 1 : 0], [16, 0]); a.op('WaitFade');
          } else if (st.flash !== undefined) {
            // a flash of lightning: the screen goes white at once, stays a moment and comes back
            a.op('FadeScreen', [16, 1], [16, 1], [16, 0], [16, WHITE]); a.op('WaitFade');
            a.op('Wait', [16, FLASH_HOLD], [16, VAR.result]);
            a.op('FadeScreen', [16, 8], [16, 1], [16, 1], [16, WHITE]); a.op('WaitFade');
          } else throw new Error(`${where} has a step that the editor does not know: ${JSON.stringify(st)}.`);
        }
      }
      close();
      // a quiz scene keeps its count of wrong answers in the done var (choiceDone); a scene with keepDone (the AI's tip,
      // sandbox/game-map.mjs) leaves it alone, so the page's flows that read it (the intro, a section) do not see it
      if (!quizN && !sc.keepDone) a.op('SetVar', [16, SCENE_DONE_VAR], [16, sc.id]);
      a.op('ReleaseAll'); a.op('End');
      // movement lists: { u16 command, u16 count }..., 0x00FE; 4-byte aligned (the body starts aligned)
      for (const [label, cmds] of lists) {
        while (a.pos % 4) a.u8(0);
        a.label(label);
        for (const [c, n] of cmds) { a.u16(c); a.u16(n); }
        a.u16(0xFE); a.u16(0);
      }
    });
    scripts[script - 1].aligned = true;
    table.push([sc.id, script]);
  }
  for (const c of coords) if (c.scene !== undefined) {
    const found = table.find(([id]) => id === c.scene);
    if (!found) throw new Error(`A step trigger starts scene ${c.scene}, which the map does not have.`);
    c.script = found[1]; delete c.scene;
  }
  for (const [i, id] of talkScenes) {
    const found = table.find(([n]) => n === id);
    if (!found) throw new Error(`The person "${doc.people[i].key ?? i + 1}" runs scene ${id}, which the map does not have.`);
    objects[i].script = found[1];
  }
  // transition script: hidden people stay away at each load, other scene people come back
  let transition = 0;
  if (sceneFlag.size) transition = add((a) => {
    for (const [i, f] of sceneFlag) a.op(doc.people[i].hidden ? 'SetFlag' : 'ClearFlag', [16, f]);
    a.op('End');
  });

  // script file: ScrDef table (relative offsets), 0xFD13, the scripts
  const head = 4 * scripts.length + 2;
  const bodies = scripts.map((a) => a.bytes());
  let size = head;
  // a scene body starts at a multiple of 4: its movement lists stay aligned
  const starts = bodies.map((b, i) => { if (scripts[i].aligned) size = (size + 3) & ~3; const s = size; size += b.length; return s; });
  const file = new Uint8Array((size + 3) & ~3);
  const dv = new DataView(file.buffer);
  starts.forEach((s, i) => dv.setInt32(4 * i, s - 4 * i - 4, true));
  dv.setUint16(4 * scripts.length, 0xFD13, true);
  bodies.forEach((b, i) => file.set(b, starts[i]));
  return {
    scripts: file,
    header: buildHeader(transition, table),
    messages: buildMessages(texts.length ? texts : [''], cat.data.charmap),
    objects, bgs, coords,
  };
}

// the map script header: entries { u8 type, u32 value }, 0; then the frame table
// { u16 var, u16 value, u16 script }..., u16 0 (InitScriptEntry_*, asm/macros/script.inc)
function buildHeader(transition, table) {
  if (!transition && !table.length) return new Uint8Array(4); // no map scripts (InitScriptEntryEnd, InitScriptEnd)
  const b = [];
  const u16 = (v) => b.push(v & 0xFF, (v >> 8) & 0xFF);
  const u32 = (v) => { u16(v & 0xFFFF); u16(v >>> 16); };
  if (transition) { b.push(2); u32(transition); }            // INIT_SCRIPT_ON_TRANSITION
  if (table.length) { b.push(1); u32(1); }                   // INIT_SCRIPT_ON_FRAME_TABLE: the table after the end byte
  b.push(0);
  for (const [id, script] of table) { u16(SCENE_VAR); u16(id); u16(script); }
  if (table.length) u16(0);
  while (b.length % 4) b.push(0);
  return Uint8Array.from(b);
}
