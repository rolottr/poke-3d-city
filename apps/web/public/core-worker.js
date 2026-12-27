import { nativeAsset } from './asset-urls.js';
// Core host worker (module worker). Owns the frame loop:
//   wait for the pacing tick -> latch input -> step one frame -> publish the
//   framebuffer (lock-free triple buffer) + audio samples -> update counters.
// The core itself is /build/core.mjs (wasm core wrapper produced by the core build).
// Messages in:  {type:'start', ctrlSab, fbSab, audioSab, rom?:ArrayBuffer, save?:ArrayBuffer, options}
// Messages out: {type:'log'|'error'|'coreInfo'|'saveWrite'|'memory'|'stopped', ...}
// After 'start' the worker blocks in its loop; all control goes through the
// control SAB (C.CMD), not through messages.

import {
  C, CMD, CS, FB_BYTES, FB_COUNT, FB_DIRTY, FB_W, FB_H, TOUCH_RING_LEN, GPU_OFFSET,
  A, AUDIO_CAP, AUDIO_HDR_BYTES, AUDIO_RATE, DS_FPS, unpackTouch, fromHardware,
} from './shared.js';

let ctrl = null;
let fbViews = null;
let back = 0;                 // triple buffer: worker owns `back`, main owns its `front`, MIDDLE is shared
let frameNo = 0;
let audioH = null, audioD = null;
let touchRead = 0;
const TAP_HOLD_FRAMES = 4;
let tapRelease = null; // {at: frames left, up: sample} for a tap held by latchInput
let lastTouch = { x: 0, y: 0, down: 0 };
let turbo = false;
let paceDone = 0;
const frameTimes = new Float64Array(240);
let frameTimeN = 0;

function post(msg, transfer) { self.postMessage(msg, transfer || []); }
function log(...args) { post({ type: 'log', text: args.map(String).join(' ') }); }
function fail(err) {
  if (ctrl) Atomics.store(ctrl, C.STATE, CS.ERROR);
  post({ type: 'error', message: String((err && err.message) || err), stack: err && err.stack ? String(err.stack) : '' });
}

self.addEventListener('error', (e) => fail(e.error || e.message));
self.addEventListener('unhandledrejection', (e) => fail(e.reason));

self.onmessage = (e) => {
  const m = e.data;
  if (m && m.type === 'romPrepared') {
    const pending = host.romPreparation;host.romPreparation = null;
    if(pending){clearTimeout(pending.timer);if(m.error)pending.reject(new Error(m.error));else pending.resolve(m.size);}
    return;
  }
  if (m && m.type === 'warm') { globalThis.hgAssets = m.assets; warm(m).catch(fail); }
  else if (m && m.type === 'wasm') wasmFromPage(m.module || null);
  else if (m && m.type === 'start') start(m).catch(fail);
};

// The compiled core from the page (app.js compileCore), or null: then the module loads it itself.
let wasmFromPage;
const wasmPage = new Promise((r) => { wasmFromPage = r; });

// The page starts this worker at load: the core module (wasm download, compile, memory,
// raster threads) is made while the page still downloads the game data.
let coreMod = null;
function coreModule(kind) {
  if (!coreMod) coreMod = loadCoreModule(kind || 'auto');
  return coreMod;
}
async function warm(m) {
  // raster helper threads (link.sh PTHREAD_POOL_SIZE reads hgRasterPool): with the GPU path
  // the core draws 3D pixels only for display capture, so 2 are enough
  if (Number.isFinite(m.raster)) globalThis.hgRasterPool = m.raster;
  else if (m.gpu) globalThis.hgRasterPool = 2;
  const mod = await coreModule(m.core);
  if (typeof mod.warmCore === 'function') await mod.warmCore(host);
}

async function readOpfs(name) {
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle(name);
  const file = await fh.getFile();
  return new Uint8Array(await file.arrayBuffer());
}

async function loadCoreModule() {
  return import(nativeAsset('build/core.mjs'));
}

// ---- host API given to the core ------------------------------------------
const host = {
  FB_W, FB_H, FB_BYTES, GPU_OFFSET, AUDIO_RATE, DS_FPS,
  audioFramesPerGameFrame: AUDIO_RATE / DS_FPS,
  // FB_BYTES view (256x384 RGBA8888 + the 512x384 top screen) the core may render into directly (valid until publishFrame()).
  backBuffer() { return fbViews[back]; },
  // A core that keeps its three frames in its own (shared) memory: the page reads them there (C.FB_PTR0..2), and
  // publishFrame(null) passes the slot index on without a copy. backIndex(): the slot of the next frame.
  useSlots(ptrs) {
    if (!ctrl || ptrs.length !== FB_COUNT || !ptrs.every((p) => p > 0)) return false;
    ptrs.forEach((p, i) => Atomics.store(ctrl, C.FB_PTR0 + i, p));
    return true;
  },
  backIndex() { return back; },
  // Publish the back buffer (optionally copying `src`: FB_BYTES, or only the 256x384 part).
  publishFrame(src) {
    if (src) fbViews[back].set(src.length <= FB_BYTES ? src : src.subarray(0, FB_BYTES));
    frameNo = (frameNo + 1) | 0;
    Atomics.store(ctrl, C.FB_SEQ0 + back, frameNo);
    const old = Atomics.exchange(ctrl, C.MIDDLE, back | FB_DIRTY);
    back = old & 3;
    Atomics.store(ctrl, C.FRAME, frameNo);
    if (host._trace.length && (frameNo & 63) === 0) host.flushTrace();
  },
  // Int16 interleaved stereo at AUDIO_RATE. Drops what does not fit (counted).
  pushAudio(samples, frames) {
    const w = Atomics.load(audioH, A.W);
    const r = Atomics.load(audioH, A.R);
    const free = AUDIO_CAP - ((w - r) | 0);
    let n = frames;
    if (n > free) { Atomics.add(ctrl, C.AUDIO_OVERRUN, n - Math.max(0, free)); n = Math.max(0, free); }
    const mask = AUDIO_CAP - 1;
    for (let i = 0; i < n; i++) {
      const j = ((w + i) & mask) << 1;
      audioD[j] = samples[i << 1];
      audioD[j + 1] = samples[(i << 1) + 1];
    }
    Atomics.store(audioH, A.W, (w + n) | 0);
  },
  // Latched input for the current frame.
  input: {
    keyinput: 0x3ff, xybuf: 0x2c00, pressed: 0,
    touch: { x: 0, y: 0, down: 0 },
    touchSamples: [],   // samples received since the previous frame (oldest first)
    view: { wide: 1, scale: 2048, hires: 0, yaw: 0, pitch: 0, panX: 0, panZ: 0, hw: 0, vramAck: 0, sub: 0 }, // wide view settings (C.VIEW_*)
  },
  latchInput() {
    const inp = host.input;
    inp.keyinput = Atomics.load(ctrl, C.KEYINPUT) & 0xffff;
    inp.xybuf = Atomics.load(ctrl, C.XYBUF) & 0xffff;
    inp.pressed = fromHardware(inp.keyinput, inp.xybuf);
    const tw = Atomics.load(ctrl, C.TOUCH_W);
    let from = touchRead;
    if (((tw - from) | 0) > TOUCH_RING_LEN) from = (tw - TOUCH_RING_LEN) | 0;
    const samples = [];
    for (let i = from; i !== tw; i = (i + 1) | 0) {
      samples.push(unpackTouch(Atomics.load(ctrl, C.TOUCH_RING + (i & (TOUCH_RING_LEN - 1)))));
    }
    touchRead = tw;
    // The DS samples the pen once per frame and the game reads it at 30 Hz: a tap
    // whose down and up both fall between two frames would never be seen. Hold
    // such a press for TAP_HOLD_FRAMES frames, then release it.
    if (samples.length) {
      const last = samples[samples.length - 1];
      const firstDown = samples.find((t) => t.down);
      if (!last.down && firstDown && !lastTouch.down) {
        lastTouch = firstDown;
        tapRelease = { at: TAP_HOLD_FRAMES, up: last };
      } else {
        lastTouch = last;
        tapRelease = null;
      }
    } else if (tapRelease && --tapRelease.at <= 0) {
      lastTouch = tapRelease.up;
      tapRelease = null;
    }
    inp.touch = lastTouch;
    inp.touchSamples = samples;
    inp.view.wide = Atomics.load(ctrl, C.VIEW_WIDE);
    inp.view.scale = Atomics.load(ctrl, C.VIEW_SCALE) || 2048;
    inp.view.hires = Atomics.load(ctrl, C.VIEW_HIRES);
    inp.view.yaw = Atomics.load(ctrl, C.VIEW_YAW);
    inp.view.pitch = Atomics.load(ctrl, C.VIEW_PITCH);
    inp.view.panX = Atomics.load(ctrl, C.VIEW_PANX);
    inp.view.panZ = Atomics.load(ctrl, C.VIEW_PANZ);
    inp.view.hw = Atomics.load(ctrl, C.VIEW_HW);
    inp.view.vramAck = Atomics.load(ctrl, C.HW_VRAM_ACK);
    inp.view.sub = Atomics.load(ctrl, C.VIEW_SUB);
    return inp;
  },
  // Block until the next pacing tick. Returns false when the main thread asked to stop.
  // This is the call a blocking core makes from its OS_WaitIrq(VBLANK) HAL.
  waitVBlank() {
    for (;;) {
      // map editor: the page writes map data into the core's memory between two frames
      if (Atomics.load(ctrl, C.ED_REQ) === 1) {
        Atomics.store(ctrl, C.ED_HELD, 1);
        Atomics.notify(ctrl, C.ED_HELD);
        while (Atomics.load(ctrl, C.ED_REQ) === 1 && Atomics.load(ctrl, C.CMD) !== CMD.STOP) Atomics.wait(ctrl, C.ED_REQ, 1, 250);
        Atomics.store(ctrl, C.ED_HELD, 0);
      }
      const cmd = Atomics.load(ctrl, C.CMD);
      if (cmd === CMD.STOP) return false;
      if (cmd === CMD.PAUSE) {
        Atomics.store(ctrl, C.STATE, CS.PAUSED);
        const tgt = Atomics.load(ctrl, C.TARGET);
        paceDone = tgt;
        Atomics.wait(ctrl, C.CMD, CMD.PAUSE, 250);
        continue;
      }
      if (Atomics.load(ctrl, C.STATE) !== CS.RUNNING) Atomics.store(ctrl, C.STATE, CS.RUNNING);
      if (Atomics.load(ctrl, C.STEP_ON)) {
        // step mode: frame-exact input for scripted play (harness --step)
        const b = Atomics.load(ctrl, C.STEP_BUDGET);
        if (b > 0) { Atomics.sub(ctrl, C.STEP_BUDGET, 1); return true; }
        Atomics.wait(ctrl, C.STEP_BUDGET, b, 250);
        continue;
      }
      if (turbo) return true;
      const tgt = Atomics.load(ctrl, C.TARGET);
      const behind = (tgt - paceDone) | 0;
      if (behind > 0) {
        if (behind > 4) { paceDone = (tgt - 1) | 0; Atomics.add(ctrl, C.RESYNC, 1); }
        paceDone = (paceDone + 1) | 0;
        return true;
      }
      Atomics.wait(ctrl, C.TARGET, tgt, 250);
    }
  },
  // Map editor session: hand the page the reserved members, then wait until it wrote the
  // first map (C.ED_REQ 2 -> 0, web/editor/live.mjs) so the game boots into it.
  editorBoot(info) {
    Atomics.store(ctrl, C.ED_REQ, 2);
    post({ type: 'editorBoot', info });
    while (Atomics.load(ctrl, C.ED_REQ) === 2 && Atomics.load(ctrl, C.CMD) !== CMD.STOP) {
      Atomics.wait(ctrl, C.ED_REQ, 2, 250);
    }
    // GPU preparation can wait while a tab is in the background. Completion
    // or an explicit page error ends this handshake, not a wall-clock cutoff.
    if (Atomics.load(ctrl, C.ED_REQ) === -1) throw new Error('The first map could not be prepared.');
  },
  // Savestate signature of the frame boundary the core is about to wait at (see app.js snap*)
  snapSite(site, ssp) { Atomics.store(ctrl, C.SNAP_SITE, site); Atomics.store(ctrl, C.SNAP_SSP, ssp); },
  romRange(ptr, len) { Atomics.store(ctrl, C.ROM_PTR, ptr); Atomics.store(ctrl, C.ROM_LEN, len); },
  mpPtr(ptr) { Atomics.store(ctrl, C.MP_PTR, ptr); },
  mousePtr(ptr) { Atomics.store(ctrl, C.MOUSE_PTR, ptr); },
  uiPtr(ptr) { Atomics.store(ctrl, C.UI_PTR, ptr); },
  // Full vblank service for blocking cores: publish + stats + wait + input.
  vblank(src) {
    host.publishFrame(src);
    host.endFrameTiming();
    const ok = host.waitVBlank();
    host.beginFrameTiming();
    host.latchInput();
    return ok;
  },
  // Save persistence: forwarded to the main thread (OPFS 'save.sav', 512 KiB).
  saveWrite(offset, bytes) {
    Atomics.add(ctrl, C.SAVE_WRITES, 1);
    const copy = new Uint8Array(bytes);
    post({ type: 'saveWrite', offset, data: copy.buffer }, [copy.buffer]);
  },
  // Share the core's wasm memory (a SharedArrayBuffer with -pthread) with the page:
  // __debug.peek*, and the game data loader writes the streamed chunks into it.
  memBuffer: null,
  wasmModule: () => wasmPage,
  shareMemory(buffer) {
    if (buffer instanceof SharedArrayBuffer) { host.memBuffer = buffer; post({ type: 'memory', buffer }); }
  },
  // Streamed game data (runtime/rom_stream.c): the page's loader fills the ROM buffer;
  // resolves once chunk 0 (or, with waitAll, every chunk) is in.
  async romAttach(romPtr, block, nranges, nchunks, waitAll) {
    post({ type: 'romAttach', romPtr, block, nranges, nchunks });
    const i32 = new Int32Array(host.memBuffer, block, 4);
    const present = new Uint8Array(host.memBuffer, block + 16 + 12 * nranges, nchunks);
    const ready = () => (waitAll ? Atomics.load(i32, 0) : Atomics.load(present, 0)) > 0;
    while (!ready()) {
      if (Atomics.load(i32, 0) < 0) throw new Error('The game data did not load. Reload to try again.');
      if (ctrl && Atomics.load(ctrl, C.CMD) === CMD.STOP) throw new Error('stopped while the game data loads');
      const seq = Atomics.load(i32, 1);
      if (ready()) break;
      if (Atomics.waitAsync) await Atomics.waitAsync(i32, 1, seq, 500).value;
      else await new Promise((r) => setTimeout(r, 5));
    }
  },
  romPrepare(romPtr,imageSize,capacity) {
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{host.romPreparation=null;reject(new Error('The terrain data did not load in time.'));},75000);
      host.romPreparation={resolve,reject,timer};post({type:'romPrepare',romPtr,imageSize,capacity});
    });
  },
  romWant(chunk) { post({ type: 'romWant', chunk }); },
  // trace mode (?romtrace=1): every ROM read as [frame, offset, length], sent in batches
  _trace: [],
  romTrace(off, len) {
    const t = host._trace;
    t.push(frameNo, off, len);
    if (t.length >= 3 * 4096) host.flushTrace();
  },
  flushTrace() {
    if (!host._trace.length) return;
    const recs = Uint32Array.from(host._trace);
    host._trace = [];
    post({ type: 'romTrace', recs }, [recs.buffer]);
  },
  log,
  now: () => performance.now(),
  _t0: 0,
  beginFrameTiming() { host._t0 = performance.now(); },
  endFrameTiming() {
    const dt = performance.now() - host._t0;
    frameTimes[frameTimeN % frameTimes.length] = dt;
    frameTimeN++;
    Atomics.store(ctrl, C.W_LAST_US, Math.round(dt * 1000));
    if (frameTimeN % 15 === 0) publishFrameStats();
  },
};

function publishFrameStats() {
  const n = Math.min(frameTimeN, frameTimes.length);
  const a = Array.from(frameTimes.subarray(0, n)).sort((x, y) => x - y);
  const pick = (q) => a[Math.min(n - 1, Math.floor(q * (n - 1) + 0.5))];
  Atomics.store(ctrl, C.W_P50_US, Math.round(pick(0.5) * 1000));
  Atomics.store(ctrl, C.W_P99_US, Math.round(pick(0.99) * 1000));
  Atomics.store(ctrl, C.W_MAX_US, Math.round(a[n - 1] * 1000));
}

async function start(m) {
  ctrl = new Int32Array(m.ctrlSab);
  fbViews = [];
  for (let i = 0; i < FB_COUNT; i++) fbViews.push(new Uint8Array(m.fbSab, i * FB_BYTES, FB_BYTES));
  back = 0; // main thread initialised MIDDLE = 1 and owns front = 2
  audioH = new Int32Array(m.audioSab, 0, 16);
  audioD = new Int16Array(m.audioSab, AUDIO_HDR_BYTES, AUDIO_CAP * 2);
  const options = m.options || {};
  turbo = !!options.turbo;
  Atomics.store(ctrl, C.TURBO, turbo ? 1 : 0);
  Atomics.store(ctrl, C.STATE, CS.LOADING);

  const stream = m.stream || null; // pack manifest: the page streams the game data into the core
  const rom = stream ? null : m.rom ? new Uint8Array(m.rom) : await readOpfs('rom.nds');
  const save = m.save ? new Uint8Array(m.save) : null;
  const mod = await coreModule(options.core || 'auto');
  const core = await mod.createCore(host, { rom, save, options, stream });
  post({ type: 'coreInfo', info: core.info || {} });

  paceDone = Atomics.load(ctrl, C.TARGET);
  Atomics.store(ctrl, C.STATE, CS.RUNNING);
  log(`core '${(core.info && core.info.name) || '?'}' running (turbo=${turbo})`);

  if (typeof core.run === 'function') {
    // Blocking core: runs its own main loop and calls host.vblank() once per frame.
    host.beginFrameTiming();
    host.latchInput();
    await core.run();
  } else {
    // Step core: one runFrame() per pacing tick.
    for (;;) {
      if (!host.waitVBlank()) break;
      host.beginFrameTiming();
      core.runFrame(host.latchInput());
      host.publishFrame();
      host.endFrameTiming();
    }
  }
  if (typeof core.shutdown === 'function') core.shutdown();
  Atomics.store(ctrl, C.STATE, CS.STOPPED);
  post({ type: 'stopped', frames: frameNo });
}
