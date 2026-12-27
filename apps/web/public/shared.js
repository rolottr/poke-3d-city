// Shared memory layout between the main thread (app.js), the core worker
// (core-worker.js) and the audio worklet (audio-worklet.js keeps its own copy
// of the AUDIO_* indices because worklet modules stay self-contained).
//
// All counters are Int32 and monotonic; compare them with (a - b) | 0.

export const SCREEN_W = 256;
export const SCREEN_H = 192;
export const FB_W = 256;
export const FB_H = 384;               // top screen rows 0..191, bottom screen rows 192..383
export const FB_LO_BYTES = FB_W * FB_H * 4; // RGBA8888, the DS frame (harness snapshots read it)
// Wide view: after the DS frame, the top screen at 512x384. It shows the field
// wide, with the 3D at 2x resolution.
export const HI_W = 512;
export const HI_H = 384;
export const HI_OFFSET = FB_LO_BYTES;
// GPU path (web/gpu3d.js): after the 512x384 frame (which it leaves empty), the GPU
// region: layer stacks, line state, the 3D scene and VRAM (hal/gpu gpu_hw_publish).
// The worker copies only the bytes the frame uses.
export const GPU_OFFSET = FB_LO_BYTES + HI_W * HI_H * 4;
export const GPU_BYTES = 16 * 1024 * 1024;
export const FB_BYTES = GPU_OFFSET + GPU_BYTES;
export const FB_COUNT = 3;             // lock-free triple buffer

export const DS_FPS = 59.8261;         // 33.513982 MHz / 6 / (355 * 263)
export const AUDIO_RATE = 32768;       // AudioContext sample rate (DS mixer ~32728 Hz)

// ---- control SAB: Int32Array(CTRL_INTS) --------------------------------
export const CTRL_INTS = 128;
export const C = {
  VSYNC: 0,        // main: +1 per presentation tick (rAF or simulated), Atomics.notify
  TARGET: 1,       // main: game frames the worker is allowed to have finished (pacing)
  FRAME: 2,        // worker: game frames finished (== published frames)
  MIDDLE: 3,       // triple buffer middle slot: index | FB_DIRTY
  CMD: 4,          // main -> worker: 0 none, 1 pause, 2 resume, 3 stop
  STATE: 5,        // worker: CORE_STATE value
  KEYINPUT: 6,     // value for 0x04000130 (REG_KEYINPUT): bits 0-9 active-low, idle 0x03FF
  XYBUF: 7,        // value for 0x027FFFA8 (HW_BUTTON_XY_BUF): X=bit10 Y=bit11 DEBUG=bit13 active-low, fold=bit15 (1=closed); idle 0x2C00
  TOUCH_W: 8,      // touch ring write counter (samples)
  TURBO: 9,        // 1 = worker runs uncapped (no vsync wait)
  FB_SEQ0: 10,     // FB_SEQ0 + i = game frame number stored in buffer i (3 slots)
  W_P50_US: 16,    // worker frame time percentiles over the last 240 frames, microseconds
  W_P99_US: 17,
  W_MAX_US: 18,
  W_LAST_US: 19,
  AUDIO_OVERRUN: 20, // samples dropped by the producer because the ring was full
  RESYNC: 21,      // times the worker fell > 4 frames behind and dropped the backlog
  SAVE_WRITES: 22, // save writes forwarded to the main thread
  STEP_ON: 23,     // 1 = step mode (harness): the worker runs only STEP_BUDGET frames, uncapped
  STEP_BUDGET: 24, // frames the worker may still run in step mode (main adds, worker takes)
  SNAP_SITE: 25,   // worker: main()'s VBlank wait line at the current frame boundary (0 = other wait)
  SNAP_SSP: 26,    // worker: wasm shadow stack pointer there (savestate signature)
  ROM_PTR: 27,     // worker: ROM image address in wasm memory (savestates skip it)
  ROM_LEN: 28,
  VIEW_WIDE: 29,   // main: 1 = the field is drawn wide (more map)
  VIEW_SCALE: 30,  // main: wide clip scale q12: 4096 / zoom-out factor (2048 = 2x width and height)
  VIEW_HIRES: 31,  // main: 1 = every 3D frame at 2x resolution
  VIEW_YAW: 32,    // main: field camera turn around the player added by the mouse (0x10000 = full turn)
  VIEW_PITCH: 33,  // main: field camera tilt added by the mouse (same unit, clamped)
  MP_PTR: 34,      // worker: address of the multiplayer words in wasm memory (runtime/multiplayer.c, web/multiplayer/multiplayer.js)
  MOUSE_PTR: 35,   // worker: address of the mouse walk words in wasm memory (runtime/mouse_walk.c, app.js)
  UI_PTR: 36,      // worker: live UI snapshot and native menu requests (runtime/ui.c)
  ED_REQ: 38,      // 0 run, 1 hold next frame, 2 first-map preparation, -1 first-map failed
  ED_HELD: 39,     // worker: 1 while it holds there; main writes, then sets ED_REQ 0
  VIEW_PANX: 40,   // main: map editor camera pan, fx32 world units
  VIEW_PANZ: 41,
  VIEW_HW: 42,     // main: bit 0 = GPU path; bit 1 = scene renderer owns free-field scenery
  HW_VRAM_ACK: 43, // main: the VRAM generation the GPU path has uploaded
  VIEW_SUB: 44,    // main: bit 0 = the page shows and reads no touch screen (the core skips drawing it in the free field);
                   // bit 1 = no page reader wants the 256x192 frame lines of GPU-path lines (app.js writeSubScreen)
  FB_PTR0: 45,     // worker: FB_PTR0 + i = address of frame slot i in the core's memory (0: the frames are in the frame SAB)
  TOUCH_RING: 64,  // TOUCH_RING + (n % TOUCH_RING_LEN): packed sample x | y<<8 | down<<16
};
export const TOUCH_RING_LEN = 32;
export const FB_DIRTY = 4;

export const CMD = { NONE: 0, PAUSE: 1, RESUME: 2, STOP: 3 };
export const CORE_STATE = ['idle', 'loading', 'running', 'paused', 'stopped', 'error'];
export const CS = { IDLE: 0, LOADING: 1, RUNNING: 2, PAUSED: 3, STOPPED: 4, ERROR: 5 };

// ---- audio SAB: 64-byte header + Int16 interleaved stereo ring ------------
export const AUDIO_CAP = 8192;         // stereo frames (~250 ms), power of two
export const AUDIO_HDR_BYTES = 64;
export const A = {
  W: 0,            // producer: frames written (monotonic)
  R: 1,            // worklet: frames consumed (monotonic)
  UNDERRUN: 2,     // worklet: render quanta with not enough data (after priming)
  CAP: 3,
  TARGET: 4,       // target fill in frames (3.5 game frames)
  PRIMED: 5,       // worklet: 1 after the first time the ring reached TARGET
  RESYNC: 6,       // worklet: hard drops when the ring was far above target
  QUANTA: 7,       // worklet: process() calls
  // Float32 slots (same header bytes, Float32Array view): 12 rms, 13 ratio, 14 fill EMA
  F_RMS: 12,
  F_RATIO: 13,
  F_FILL: 14,
};

// ---- DS keys ---------------------------------------------------------------
// Logical buttons -> hardware bit. Bits 0-9 live in KEYINPUT, X/Y in the XY buffer.
export const BTN = {
  A: 0x001, B: 0x002, SELECT: 0x004, START: 0x008,
  RIGHT: 0x010, LEFT: 0x020, UP: 0x040, DOWN: 0x080,
  R: 0x100, L: 0x200, X: 0x400, Y: 0x800,
};
export const BTN_ORDER = ['UP', 'DOWN', 'LEFT', 'RIGHT', 'A', 'B', 'X', 'Y', 'L', 'R', 'START', 'SELECT'];
export const KEYINPUT_IDLE = 0x03ff;
export const XYBUF_IDLE = 0x2c00;

// pressedMask uses BTN bits (active-high). Convert to the two hardware words.
export function toHardware(pressedMask) {
  const keyinput = KEYINPUT_IDLE & ~(pressedMask & 0x3ff);
  const xybuf = XYBUF_IDLE & ~(pressedMask & 0xc00); // DEBUG (0x2000) stays released, fold stays 0 (open)
  return { keyinput, xybuf };
}
export function fromHardware(keyinput, xybuf) {
  return (~keyinput & 0x3ff) | (~xybuf & 0xc00);
}

export function packTouch(x, y, down) {
  return (x & 0xff) | ((y & 0xff) << 8) | (down ? 1 << 16 : 0);
}
export function unpackTouch(v) {
  return { x: v & 0xff, y: (v >> 8) & 0xff, down: (v >> 16) & 1 };
}
