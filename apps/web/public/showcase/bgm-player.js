import { uiAsset } from '../asset-urls.js';

export const BGM_REGIONS = Object.freeze([
  'valencia',
  'asturias',
  'taichung',
  'san-francisco',
]);

export const DEFAULT_BGM_GAIN = 0.55;
export const DEFAULT_CROSSFADE_S = 1.2;
const INITIAL_FADE_IN_S = 0.35;
const DUCK_MULTIPLIER = 0.55;
const DUCK_RAMP_S = 0.25;
const CURVE_SAMPLES = 64;

const FADE_IN_CURVE = (() => {
  const curve = new Float32Array(CURVE_SAMPLES);
  for (let i = 0; i < CURVE_SAMPLES; i++) {
    curve[i] = Math.sin((i / (CURVE_SAMPLES - 1)) * (Math.PI / 2));
  }
  return curve;
})();

const FADE_OUT_CURVE = (() => {
  const curve = new Float32Array(CURVE_SAMPLES);
  for (let i = 0; i < CURVE_SAMPLES; i++) {
    curve[i] = Math.cos((i / (CURVE_SAMPLES - 1)) * (Math.PI / 2));
  }
  return curve;
})();

export function regionForCityKey(key) {
  const k = String(key || '').trim().toLowerCase();
  if (k.startsWith('asturias')) return 'asturias';
  if (k === 'taichung') return 'taichung';
  if (k === 'sf-hills' || k === 'san-francisco') return 'san-francisco';
  return 'valencia';
}

function scaledCurve(base, scale) {
  if (Math.abs(scale - 1) < 1e-4) return base;
  const out = new Float32Array(base.length);
  for (let i = 0; i < base.length; i++) out[i] = base[i] * scale;
  return out;
}

function rampParamWithCurve(param, now, duration, startVal, endVal, curve) {
  try {
    if (typeof param.cancelAndHoldAtTime === 'function') {
      param.cancelAndHoldAtTime(now);
    } else {
      param.cancelScheduledValues(now);
      param.setValueAtTime(startVal, now);
    }
    param.setValueCurveAtTime(curve, now, Math.max(0.01, duration));
  } catch {
    param.cancelScheduledValues(now);
    param.setValueAtTime(startVal, now);
    param.linearRampToValueAtTime(endVal, now + Math.max(0.01, duration));
  }
}

export class BgmPlayer {
  constructor({
    resolveUrl = (region) => uiAsset(`assets/music/${region}.m4a`),
    gain = DEFAULT_BGM_GAIN,
    crossfadeSeconds = DEFAULT_CROSSFADE_S,
  } = {}) {
    this.resolveUrl = resolveUrl;
    this.baseGain = gain;
    this.crossfadeSeconds = crossfadeSeconds;

    this.ctx = null;
    this.masterGain = null;
    this.bgmGain = null;
    this.ducked = false;

    this.rawBuffers = new Map();
    this.rawFetches = new Map();
    this.decodedBuffers = new Map();
    this.decodePromises = new Map();

    this.desiredRegion = null;
    this.active = null;
    this.fadingOut = new Set();
    this.startingRegion = null;
    this.playToken = 0;

    this.onStateChange = () => {
      if (this.ctx?.state === 'running') {
        this.sync();
      }
    };
  }

  attach(ctx, masterGain) {
    if (!ctx || !masterGain) return;
    if (this.ctx === ctx && this.masterGain === masterGain && this.bgmGain) {
      this.sync();
      return;
    }
    if (this.ctx) {
      this.ctx.removeEventListener('statechange', this.onStateChange);
    }
    this.stopAllSourcesImmediate();
    if (this.bgmGain) {
      try { this.bgmGain.disconnect(); } catch {}
    }

    this.ctx = ctx;
    this.masterGain = masterGain;
    const bgmGain = ctx.createGain();
    bgmGain.gain.value = this.targetGainValue();
    bgmGain.connect(masterGain);
    this.bgmGain = bgmGain;

    ctx.addEventListener('statechange', this.onStateChange);

    // Kick off decoding for any raw track already prefetched before AudioContext existed.
    for (const region of this.rawBuffers.keys()) {
      void this.ensureDecoded(region);
    }

    if (this.desiredRegion) {
      void this.preload(this.desiredRegion);
    }
    this.sync();
  }

  targetGainValue() {
    return this.ducked ? this.baseGain * DUCK_MULTIPLIER : this.baseGain;
  }

  setDucked(ducked) {
    const next = !!ducked;
    if (this.ducked === next) return;
    this.ducked = next;
    if (!this.ctx || !this.bgmGain) return;
    const now = this.ctx.currentTime;
    const g = this.bgmGain.gain;
    const target = this.targetGainValue();
    try {
      if (typeof g.cancelAndHoldAtTime === 'function') {
        g.cancelAndHoldAtTime(now);
      } else {
        g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
      }
      g.linearRampToValueAtTime(target, now + DUCK_RAMP_S);
    } catch {
      g.cancelScheduledValues(now);
      g.setValueAtTime(target, now);
    }
  }

  async fetchRaw(region) {
    if (this.decodedBuffers.has(region)) return null;
    if (this.rawBuffers.has(region)) return this.rawBuffers.get(region);
    if (this.rawFetches.has(region)) return this.rawFetches.get(region);

    const url = this.resolveUrl(region);
    const pending = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${region}`);
        return res.arrayBuffer();
      })
      .then((buf) => {
        if (!this.decodedBuffers.has(region)) {
          this.rawBuffers.set(region, buf);
        }
        return buf;
      })
      .catch((err) => {
        console.warn('[bgm] fetch failed:', region, err?.message || err);
        return null;
      })
      .finally(() => {
        this.rawFetches.delete(region);
      });

    this.rawFetches.set(region, pending);
    return pending;
  }

  async ensureDecoded(region) {
    if (this.decodedBuffers.has(region)) return this.decodedBuffers.get(region);
    if (!this.ctx) {
      await this.fetchRaw(region);
      return null;
    }
    if (this.decodePromises.has(region)) return this.decodePromises.get(region);

    const ctx = this.ctx;
    const pending = (async () => {
      const raw = await this.fetchRaw(region);
      if (this.decodedBuffers.has(region)) return this.decodedBuffers.get(region);
      if (!raw || this.ctx !== ctx) return null;
      // Slice so the cached raw ArrayBuffer stays intact if decode is interrupted/retried.
      const decoded = await ctx.decodeAudioData(raw.slice(0));
      if (this.ctx === ctx) {
        this.decodedBuffers.set(region, decoded);
        this.rawBuffers.delete(region);
      }
      return decoded;
    })()
      .catch((err) => {
        console.warn('[bgm] decode failed:', region, err?.message || err);
        return null;
      })
      .finally(() => {
        this.decodePromises.delete(region);
      });

    this.decodePromises.set(region, pending);
    return pending;
  }

  preload(regionOrCity) {
    const region = regionForCityKey(regionOrCity);
    if (this.decodedBuffers.has(region)) return Promise.resolve(this.decodedBuffers.get(region));
    if (this.ctx) return this.ensureDecoded(region);
    return this.fetchRaw(region);
  }

  playCity(cityKey) {
    return this.playRegion(regionForCityKey(cityKey));
  }

  playRegion(regionOrCity) {
    const region = regionForCityKey(regionOrCity);
    this.desiredRegion = region;

    // Already playing this exact region: keep looping seamlessly with zero restart.
    if (this.active && this.active.region === region) {
      return Promise.resolve(true);
    }

    // If AudioContext is not yet ready or not running (autoplay locked, muted, or hidden),
    // clear any stale inactive track for a different region and preload the new track.
    if (!this.ctx || !this.bgmGain || this.ctx.state !== 'running') {
      if (this.active && this.active.region !== region) {
        this.stopAllSourcesImmediate();
      }
      this.playToken++;
      this.startingRegion = null;
      void this.preload(region);
      return Promise.resolve(false);
    }

    // Already loading & starting this exact region right now: do not duplicate.
    if (this.startingRegion === region) {
      return Promise.resolve(false);
    }

    const token = ++this.playToken;
    this.startingRegion = region;
    return this.startRegion(region, token);
  }

  sync() {
    if (!this.desiredRegion || !this.ctx || !this.bgmGain) return;
    if (this.ctx.state !== 'running') return;
    if (this.active && this.active.region === this.desiredRegion) return;
    if (this.startingRegion === this.desiredRegion) return;

    const region = this.desiredRegion;
    const token = ++this.playToken;
    this.startingRegion = region;
    void this.startRegion(region, token);
  }

  async startRegion(region, token) {
    try {
      const buffer = await this.ensureDecoded(region);
      if (token !== this.playToken || this.desiredRegion !== region) return false;
      if (!buffer || !this.ctx || !this.bgmGain || this.ctx.state !== 'running') return false;
      if (this.active && this.active.region === region) return true;

      const ctx = this.ctx;
      const now = ctx.currentTime;
      const prev = this.active;
      const fadeDuration = prev ? this.crossfadeSeconds : INITIAL_FADE_IN_S;

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;

      const trackGain = ctx.createGain();
      trackGain.gain.setValueAtTime(0, now);
      source.connect(trackGain);
      trackGain.connect(this.bgmGain);

      rampParamWithCurve(trackGain.gain, now, fadeDuration, 0, 1, FADE_IN_CURVE);
      source.start(now);

      const nextEntry = { region, source, trackGain, startedAt: now, stopTimer: null };
      this.active = nextEntry;

      if (prev) {
        this.fadeOutEntry(prev, now, fadeDuration);
      }
      return true;
    } finally {
      if (this.playToken === token && this.startingRegion === region) {
        this.startingRegion = null;
      }
    }
  }

  fadeOutEntry(entry, now, duration) {
    this.fadingOut.add(entry);
    const curGain = Math.max(0, Math.min(1, entry.trackGain.gain.value));
    if (curGain > 1e-4) {
      const curve = scaledCurve(FADE_OUT_CURVE, curGain);
      rampParamWithCurve(entry.trackGain.gain, now, duration, curGain, 0, curve);
    } else {
      entry.trackGain.gain.cancelScheduledValues(now);
      entry.trackGain.gain.setValueAtTime(0, now);
    }

    const cleanup = () => {
      if (entry.stopTimer) {
        clearTimeout(entry.stopTimer);
        entry.stopTimer = null;
      }
      this.fadingOut.delete(entry);
      try { entry.source.disconnect(); } catch {}
      try { entry.trackGain.disconnect(); } catch {}
    };

    entry.source.onended = cleanup;
    try {
      entry.source.stop(now + duration + 0.05);
    } catch {
      cleanup();
      return;
    }
    entry.stopTimer = setTimeout(cleanup, Math.ceil((duration + 0.25) * 1000));
  }

  stopEntryImmediate(entry) {
    if (!entry) return;
    if (entry.stopTimer) {
      clearTimeout(entry.stopTimer);
      entry.stopTimer = null;
    }
    entry.source.onended = null;
    try { entry.source.stop(); } catch {}
    try { entry.source.disconnect(); } catch {}
    try { entry.trackGain.disconnect(); } catch {}
    this.fadingOut.delete(entry);
  }

  stopAllSourcesImmediate() {
    if (this.active) {
      this.stopEntryImmediate(this.active);
      this.active = null;
    }
    for (const entry of [...this.fadingOut]) {
      this.stopEntryImmediate(entry);
    }
    this.fadingOut.clear();
  }

  stop() {
    this.playToken++;
    this.desiredRegion = null;
    this.startingRegion = null;
    this.stopAllSourcesImmediate();
  }

  getState() {
    return {
      desiredRegion: this.desiredRegion,
      activeRegion: this.active?.region || null,
      startingRegion: this.startingRegion,
      playing: Boolean(this.active && this.ctx?.state === 'running'),
      fadingOutCount: this.fadingOut.size,
      cachedRegions: [...this.decodedBuffers.keys()],
      prefetchedRaw: [...this.rawBuffers.keys()],
      ducked: this.ducked,
      gain: this.bgmGain ? this.bgmGain.gain.value : this.targetGainValue(),
      contextState: this.ctx?.state || 'none',
    };
  }
}
