// live.mjs - write a compiled editor map into the running core.
//
// At boot, an editor session gives some NARCs extra members and leaves free
// space ("slack") after the ROM image (runtime/rom_mods.mjs, opts.reserve). The
// FAT range of these NARCs runs to the end of the slack. To change the map, the
// page holds the core at a frame boundary (C.ED_REQ / C.ED_HELD, core-worker.js),
// writes the new member data into the slack, points the members' NARC FAT
// entries there, fills EditorConfig (webport/game/sandbox_config.h) and asks the
// game to reload (a warp in place, webport/game/editor_map.c).

import { C } from '../shared.js';
import { MAP_NAMES_BANK } from './map-name.mjs';
import { RomImage, NARC } from './rom.mjs';
export { RESERVE } from './reserve.mjs';

// EditorConfig layout (sandbox_config.h)
const CFG = {
  on: 0, reload: 4, reloadSeen: 8, x: 12, z: 16, dir: 20, gridW: 24, gridH: 28,
  land: 32, altitude: 160,
  wildBank: 224, areaBank: 228, moveModelBank: 232, scriptsBank: 236, scriptHeaderBank: 240, msgBank: 244,
  dayMusic: 248, nightMusic: 252, eventsBank: 256, mapsec: 260, weather: 264, cameraType: 268, battleBg: 272,
  flags: 276, playerX: 280, playerZ: 284, playerDir: 288,
  teleport: 292, teleportSeen: 296, tx: 300, tz: 304, hidePlayer: 308,
  doorX: 312, doorZ: 316, inside: 320, hour1: 324, reloadDone: 328, reloadMap: 332, travel: 336,
  scene: 340, sceneSeq: 344, sceneSeen: 348, sceneDone: 352, banner: 356, bannerSeen: 360,
  surfacePtr: 364, surfaceCount: 368, size: 372,
};
// SandboxConfig.rules (sandbox_config.h)
const SANDBOX_RULES = 16;

const align = (n, a = 16) => Math.ceil(n / a) * a;
// the end of the free space holds native members in the page language (setNatives); map patches stay before it
export const NATIVE_TAIL = 256 << 10;

export class EditorLive {
  // mem: the core's wasm memory (SharedArrayBuffer); info: core info.editor
  constructor(mem, ctrl, info) {
    if (info.cfgSize !== CFG.size) throw new Error(`EditorConfig is ${info.cfgSize} bytes, live.mjs expects ${CFG.size}`);
    this.u8 = new Uint8Array(mem);
    this.dv = new DataView(mem);
    this.ctrl = ctrl;
    this.info = info;
    this.rom = new RomImage(this.u8, info.romPtr, info.romLen);
    this.mapNames = this.rom.member(NARC.msg, MAP_NAMES_BANK).slice();
    this.busy = Promise.resolve();
  }

  // owned member ids of a NARC
  owned(path) {
    const n = this.info.narcs[path];
    return Array.from({ length: n.count }, (_, k) => n.first + k);
  }

  player() {
    const c = this.info.cfgPtr;
    return { x: this.dv.getInt32(c + CFG.playerX, true), z: this.dv.getInt32(c + CFG.playerZ, true), dir: this.dv.getInt32(c + CFG.playerDir, true) };
  }

  // put the player on a tile at once (the game loads the blocks around it)
  teleport(x, z) {
    const c = this.info.cfgPtr;
    this.dv.setInt32(c + CFG.tx, x, true);
    this.dv.setInt32(c + CFG.tz, z, true);
    return Atomics.add(new Int32Array(this.u8.buffer, c + CFG.teleport, 1), 0, 1) + 1;
  }

  teleportDone() { return this.dv.getInt32(this.info.cfgPtr + CFG.teleportSeen, true); }

  // the player is in a game interior: the tile in front of the door it went in by, else null
  inside() {
    const c = this.info.cfgPtr;
    return this.dv.getInt32(c + CFG.inside, true) ? { x: this.dv.getInt32(c + CFG.doorX, true), z: this.dv.getInt32(c + CFG.doorZ, true) } : null;
  }

  // The native movement engine hands a special tile to the game's own step.
  // An interior exit warp increments this word before its fade starts.
  handoffs() {
    const ptr = Atomics.load(this.ctrl, C.MOUSE_PTR);
    if (!ptr) return 0;
    if (ptr !== this.handoffPtr) {
      this.handoffPtr = ptr;
      this.handoffWord = new Int32Array(this.u8.buffer, ptr + 38 * 4, 1);
    }
    return Atomics.load(this.handoffWord, 0);
  }

  // Native door transition starts. This is separate from free-movement handoffs
  // and works for original map IDs as well as editor map 538.
  doorStarts() {
    const ptr = Atomics.load(this.ctrl, C.MOUSE_PTR);
    if (!ptr) return 0;
    return Atomics.load(new Int32Array(this.u8.buffer, ptr + 45 * 4, 1), 0);
  }

  // Native return door close starts after the player leaves the doorway.
  doorCloses() {
    const ptr = Atomics.load(this.ctrl, C.MOUSE_PTR);
    if (!ptr) return 0;
    return Atomics.load(new Int32Array(this.u8.buffer, ptr + 46 * 4, 1), 0);
  }

  // the number of the last reload the page asked for, and the last one the game finished
  reloads() {
    const c = this.info.cfgPtr;
    return { asked: this.dv.getInt32(c + CFG.reload, true), done: this.dv.getInt32(c + CFG.reloadDone, true) };
  }

  canTravel() {
    const ptr=Atomics.load(this.ctrl,C.MOUSE_PTR);
    if (!ptr) return false;
    const w=new Int32Array(this.u8.buffer,ptr,48);
    return w[16]-w[17]<=3 && !w[21] && !w[44];
  }

  away() { return this.dv.getInt32(this.info.cfgPtr + CFG.inside, true) === 2; }

  // the player's tile at each field frame, also while a script runs (player() changes only on the free field),
  // and whether a script runs (webport/game/mouse_walk.c words), or null
  field() {
    const ptr = Atomics.load(this.ctrl, C.MOUSE_PTR);
    if (!ptr) return null;
    const w = new Int32Array(this.u8.buffer, ptr, 48);
    return { x: w[28], z: w[29], script: w[44] !== 0 };
  }

  hidePlayer(on) { this.dv.setInt32(this.info.cfgPtr + CFG.hidePlayer, on ? 1 : 0, true); }

  // start scene n of the editor map (script.mjs doc.scenes) at the next free field frame
  requestScene(n) {
    const c = this.info.cfgPtr;
    this.dv.setInt32(c + CFG.scene, n, true);
    Atomics.add(new Int32Array(this.u8.buffer, c + CFG.sceneSeq, 1), 0, 1);
  }

  // the map name sign at the next free field frame (a crossing between the sections of a city: one native map)
  showBanner() { Atomics.add(new Int32Array(this.u8.buffer, this.info.cfgPtr + CFG.banner, 1), 0, 1); }

  // the number of the last scene that ended on this map (0 after a map change)
  sceneDone() { return this.dv.getInt32(this.info.cfgPtr + CFG.sceneDone, true); }

  // a scene request that the game did not take yet. The game takes it at its next free field frame and starts
  // the scene in the same frame, so a request made while a scene runs starts right after that scene.
  scenePending() {
    const c = this.info.cfgPtr;
    return this.dv.getInt32(c + CFG.sceneSeq, true) !== this.dv.getInt32(c + CFG.sceneSeen, true);
  }

  // run fn while the core waits at a frame boundary (also used for the first patch at boot)
  hold(fn, { keepBoot = false } = {}) {
    const run = async () => {
      const ctrl = this.ctrl;
      const boot = Atomics.load(ctrl, C.ED_REQ) === 2;
      if (!boot) {          // 2 = the core waits for the first patch
        Atomics.store(ctrl, C.ED_REQ, 1);
        const t0 = performance.now();
        while (Atomics.load(ctrl, C.ED_HELD) !== 1) {
          if (performance.now() - t0 > 5000) { Atomics.store(ctrl, C.ED_REQ, 0); throw new Error('map editor: the core did not stop at a frame boundary'); }
          // Firefox has no Atomics.waitAsync: poll, as core-worker.js does
          if (!Atomics.waitAsync) { await new Promise((r) => setTimeout(r, 2)); continue; }
          const r = Atomics.waitAsync(ctrl, C.ED_HELD, 0, 100);
          if (r.async) await r.value;
        }
      }
      let complete=false;
      try { const result=fn();complete=true;return result; } finally {
        Atomics.store(ctrl, C.ED_REQ, boot ? (!complete ? -1 : keepBoot ? 2 : 0) : 0);
        Atomics.notify(ctrl, C.ED_REQ);
      }
    };
    const p = this.busy.then(run, run);
    this.busy = p.catch(() => {});
    return p;
  }
  releaseBoot() {
    if (Atomics.load(this.ctrl, C.ED_REQ) !== 2) return false;
    Atomics.store(this.ctrl, C.ED_REQ, 0);
    Atomics.notify(this.ctrl, C.ED_REQ);
    return true;
  }

  // members of the game (not editor members) with new bytes, Map(id -> bytes): one after the other at the end of the free
  // space (NATIVE_TAIL), and each member's NARC FAT entry points there. Native texts in the other language
  // (sandbox/native-text.mjs languageBanks). Each call writes the whole set again over the last one.
  setNatives(path, members) {
    return this.hold(() => {
      const n = this.rom.narc(path), { slackStart, slackLen, romPtr } = this.info, tail = slackStart + slackLen - NATIVE_TAIL;
      let size = 0;
      for (const [id, bytes] of members) {
        if (!(id >= 0 && id < n.count)) throw new Error(`${path}: member ${id} does not fit at the end of the free space`);
        size = align(size) + bytes.length;
      }
      if (size > NATIVE_TAIL || tail < slackStart) throw new Error(`${path}: ${members.size} members do not fit at the end of the free space`);
      let at = tail;
      for (const [id, bytes] of members) {
        at = tail + align(at - tail);
        this.u8.set(bytes, romPtr + at);
        this.dv.setUint32(romPtr + n.btaf + 12 + 8 * id, at - n.data, true);
        this.dv.setUint32(romPtr + n.btaf + 16 + 8 * id, at - n.data + bytes.length, true);
        at += bytes.length;
      }
    }, { keepBoot: true }); // Native text writes must not start the core before its first map is ready.
  }

  // patch: { members: { path: Map(memberId -> Uint8Array) }, from?, config: {...}, rules?, reload?: true | {x,z,dir} }.
  // The members go into the free space from its start, or from byte `from` of it: a patch of a few members on top of a
  // whole map patch (game-map.mjs sceneTexts: the message bank) starts after that map's members, which the game still
  // reads at its next load of the same map. Returns the end of the written members (bytes from the start of the space).
  apply(patch, { keepBoot = false } = {}) {
    return this.hold(() => {
      const { slackStart, slackLen, romPtr } = this.info;
      let at = slackStart + align(Math.max(0, patch.from | 0));
      for (const [path, mm] of Object.entries(patch.members || {})) {
        const n = this.rom.narc(path);
        const own = this.info.narcs[path];
        for (const [id, bytes] of mm) {
          if ((id < own.first || id >= own.first + own.count) && !(path === NARC.msg && id === MAP_NAMES_BANK)) throw new Error(`${path}: member ${id} is not an editor member`);
          if (at + bytes.length > slackStart + slackLen - NATIVE_TAIL) throw new Error('map editor: the map data does not fit in the free space');
          this.u8.set(bytes, romPtr + at);
          const rel = at - n.data;
          this.dv.setUint32(romPtr + n.btaf + 12 + 8 * id, rel, true);
          this.dv.setUint32(romPtr + n.btaf + 16 + 8 * id, rel + bytes.length, true);
          at = align(at + bytes.length);
        }
      }
      const c = this.info.cfgPtr;
      const i32 = (k, v) => this.dv.setInt32(c + CFG[k], v | 0, true);
      const cfg = patch.config;
      if (cfg) {
        const surfaces=patch.surfaceAttributes || new Uint8Array();
        if(at+surfaces.length>slackStart+slackLen-NATIVE_TAIL)throw new Error('The floor collision data does not fit in the map allocation.');
        this.u8.set(surfaces,romPtr+at);
        i32('surfacePtr',surfaces.length?romPtr+at:0);i32('surfaceCount',surfaces.length/32);
        at=align(at+surfaces.length);
        i32('gridW', cfg.gridW); i32('gridH', cfg.gridH);
        for (let i = 0; i < 64; i++) {
          this.dv.setUint16(c + CFG.land + 2 * i, cfg.land[i] ?? 0xFFFF, true);
          this.u8[c + CFG.altitude + i] = cfg.altitude[i] ?? 0;
        }
        for (const k of ['wildBank', 'areaBank', 'moveModelBank', 'scriptsBank', 'scriptHeaderBank', 'msgBank', 'dayMusic', 'nightMusic', 'eventsBank', 'mapsec', 'weather', 'cameraType', 'battleBg', 'flags', 'hour1']) i32(k, cfg[k]);
        i32('on', 1);
      }
      // Map visits change the destination and its terrain rules, never the party or save.
      if (patch.sandbox && this.info.sandboxPtr) {
        const sb = patch.sandbox, at = this.info.sandboxPtr;
        for (const [offset, value] of [[0, sb.map], [4, sb.x], [8, sb.z], [12, sb.dir], [24, sb.gridW], [28, sb.gridH], [204, sb.area >= 0 ? sb.area + 1 : 0], [208, sb.fieldHeapExtra], [212, sb.wild]]) this.dv.setInt32(at + offset, value || 0, true);
        for (let i = 0; i < 64; i++) this.dv.setUint16(at + 32 + i * 2, sb.grid[i] ?? 0xffff, true);
        i32('on', 1);
      }
      if (patch.rules !== undefined && this.info.sandboxPtr) this.dv.setUint32(this.info.sandboxPtr + SANDBOX_RULES, patch.rules >>> 0, true);
      if (patch.reload) {
        const r = patch.reload === true ? { x: -1, z: 0, dir: 0 } : patch.reload;
        i32('x', r.x); i32('z', r.z); i32('dir', r.dir); i32('reloadMap', r.map ?? 538);
        i32('travel', r.travel ?? 0);
        i32('reload', this.dv.getInt32(c + CFG.reload, true) + 1);
      }
      return at - slackStart;
    }, { keepBoot });
  }
}
