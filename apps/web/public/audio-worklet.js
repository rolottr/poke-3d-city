// AudioWorkletProcessor that plays the core's audio ring (SharedArrayBuffer).
//
// Ring format (see shared.js, AUDIO_*): 64-byte Int32 header, then Int16
// interleaved stereo frames at the nominal core rate (32768 Hz).
// The producer (core worker) writes ~547.7 frames per game frame. The game is
// stepped once per display vsync, so on a 60 Hz display it produces 0.29% too
// much audio. Dynamic rate control (DRC) absorbs this: the read step is
// baseStep * (1 + adj), adj = clamp(KP * err + integral, +-0.5%),
// err = (fillEma - target) / target. The small integral term removes the
// steady-state offset, so the fill settles at the target (4.5 game frames).
// Header indices are duplicated here on purpose (worklet stays self-contained).

const A_W = 0, A_R = 1, A_UNDERRUN = 2, A_CAP = 3, A_TARGET = 4, A_PRIMED = 5, A_RESYNC = 6, A_QUANTA = 7;
const F_RMS = 12, F_RATIO = 13, F_FILL = 14;
const HDR_BYTES = 64;
const MAX_ADJ = 0.005;
const KP = 0.02;      // adj saturates at 25% fill error
const KI = 6e-6;      // per render quantum (128 frames); about critically damped with KP

class RingPlayer extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { sab, baseStep } = options.processorOptions;
    this.h = new Int32Array(sab, 0, 16);
    this.f = new Float32Array(sab, 0, 16);
    this.cap = Atomics.load(this.h, A_CAP);
    this.mask = this.cap - 1;
    this.d = new Int16Array(sab, HDR_BYTES, this.cap * 2);
    this.baseStep = baseStep || 1;
    this.frac = 0;
    this.fillEma = -1;
    this.primed = false;
    this.everPrimed = false;
    this.sumSq = 0;
    this.sumN = 0;
    this.ratio = 1;
    this.integ = 0;
    this.fadeLen = Math.max(32, Math.round((typeof sampleRate === 'number' ? sampleRate : 48000) * 0.004));
    this.lastL = 0;
    this.lastR = 0;
    this.fadeOutActive = false;
    this.fadeOutPos = 0;
    this.fadeOutStartL = 0;
    this.fadeOutStartR = 0;
    this.fadeInPos = this.fadeLen;
  }

  renderFadeOut(L, R, n) {
    if (!this.fadeOutActive) {
      L.fill(0);
      if (R !== L) R.fill(0);
      this.lastL = 0;
      this.lastR = 0;
      return;
    }
    const len = this.fadeLen;
    let pos = this.fadeOutPos;
    const sL = this.fadeOutStartL, sR = this.fadeOutStartR;
    let i = 0;
    for (; i < n && pos < len; i++) {
      pos++;
      const g = 1 - pos / len;
      L[i] = sL * g;
      if (R !== L) R[i] = sR * g;
    }
    for (; i < n; i++) {
      L[i] = 0;
      if (R !== L) R[i] = 0;
    }
    this.fadeOutPos = pos;
    if (pos >= len) {
      this.fadeOutActive = false;
      this.lastL = 0;
      this.lastR = 0;
    } else {
      this.lastL = L[n - 1];
      this.lastR = R[n - 1];
    }
  }

  tap(L, R, n) {
    let s = 0;
    for (let i = 0; i < n; i++) s += L[i] * L[i] + R[i] * R[i];
    this.sumSq += s;
    this.sumN += 2 * n;
    if (this.sumN >= 16384) { // ~0.25 s
      this.f[F_RMS] = Math.sqrt(this.sumSq / this.sumN);
      this.f[F_RATIO] = this.ratio;
      this.f[F_FILL] = this.fillEma < 0 ? 0 : this.fillEma;
      this.sumSq = 0;
      this.sumN = 0;
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const n = L.length;
    const h = this.h;
    Atomics.add(h, A_QUANTA, 1);
    const w = Atomics.load(h, A_W);
    let r = Atomics.load(h, A_R);
    let avail = (w - r) | 0;
    const target = Atomics.load(h, A_TARGET) || 1800;

    // Far above target (stall, turbo, tab switch): drop the backlog.
    if (avail > this.cap - 512 || avail > target * 4) {
      r = (w - target) | 0;
      avail = target;
      this.frac = 0;
      this.fillEma = target;
      Atomics.store(h, A_R, r);
      Atomics.add(h, A_RESYNC, 1);
    }

    if (!this.primed) {
      if (avail >= target) {
        this.primed = true;
        this.everPrimed = true;
        this.fadeOutActive = false;
        this.fadeInPos = 0;
        Atomics.store(h, A_PRIMED, 1);
      } else {
        this.renderFadeOut(L, R, n);
        this.tap(L, R, n);
        return true;
      }
    }

    this.fillEma = this.fillEma < 0 ? avail : this.fillEma + (avail - this.fillEma) * 0.02;
    const err = (this.fillEma - target) / target;
    this.integ += KI * err;
    if (this.integ > MAX_ADJ) this.integ = MAX_ADJ; else if (this.integ < -MAX_ADJ) this.integ = -MAX_ADJ;
    let adj = KP * err + this.integ;
    if (adj > MAX_ADJ) adj = MAX_ADJ; else if (adj < -MAX_ADJ) adj = -MAX_ADJ;
    this.ratio = 1 + adj;
    const step = this.baseStep * this.ratio;
    const need = Math.ceil(this.frac + step * n) + 1;

    if (avail < need) {
      // Underrun: ~4 ms fade-out to silence and wait until the ring refills to target.
      if (Math.abs(this.lastL) > 1e-5 || Math.abs(this.lastR) > 1e-5) {
        this.fadeOutActive = true;
        this.fadeOutPos = 0;
        this.fadeOutStartL = this.lastL;
        this.fadeOutStartR = this.lastR;
      }
      this.renderFadeOut(L, R, n);
      if (this.everPrimed) Atomics.add(h, A_UNDERRUN, 1);
      this.primed = false;
      Atomics.store(h, A_PRIMED, 0);
      this.tap(L, R, n);
      return true;
    }

    const d = this.d, mask = this.mask, k = 1 / 32768;
    const fadeLen = this.fadeLen;
    let fadeInPos = this.fadeInPos;
    let pos = this.frac;
    for (let i = 0; i < n; i++) {
      const ip = pos | 0;
      const fr = pos - ip;
      const i0 = ((r + ip) & mask) << 1;
      const i1 = ((r + ip + 1) & mask) << 1;
      const l0 = d[i0], r0 = d[i0 + 1];
      let sL = (l0 + (d[i1] - l0) * fr) * k;
      let sR = (r0 + (d[i1 + 1] - r0) * fr) * k;
      if (fadeInPos < fadeLen) {
        const g = ++fadeInPos / fadeLen;
        sL *= g;
        sR *= g;
      }
      L[i] = sL;
      if (R !== L) R[i] = sR;
      pos += step;
    }
    this.fadeInPos = fadeInPos;
    this.lastL = L[n - 1];
    this.lastR = R[n - 1];
    const adv = pos | 0;
    this.frac = pos - adv;
    Atomics.store(h, A_R, (r + adv) | 0);
    this.tap(L, R, n);
    return true;
  }
}

registerProcessor('ring-player', RingPlayer);
