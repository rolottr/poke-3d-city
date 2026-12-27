import {Color, SRGBColorSpace, Vector4} from 'three/webgpu';
import {depth, float, mix, select, uint, uniform, uniformArray, vec4, renderGroup} from 'three/tsl';

const NATIVE_DEPTH_MAX = 0xFFFFFF;
const FOG_INTERPOLATION = 0x20000;

function c5(value) {
  const expanded = (value << 1) & 0x3E;
  return (expanded ? expanded + 1 : 0) / 63;
}

// A map's own fog, doc.settings.fog (26 October 2026, Alfredo: Covadonga's mountain mist under its rain). The field
// has one native weather, and its mist (weather 9 and 10) and its rain are two of them, so a map with both keeps the
// native rain and sets the mist here, in the native terms capture() takes (the camera is the game's, so a native table
// fogs the same depths): color '#rrggbb'; offset, the 24-bit depth where it starts; shift, how short the ramp is (it
// spans 32 * 0x80000 >> shift of depth: 1/8 of the range at 3, as the rain's grey haze; 1/64 at 6, as the mist); max,
// 0 to 1, the fog at the end of a linear ramp (both native ones reach 124/128). The presentation uses it in place of
// the native field's fog (the rain's haze) while the map shows.
const mapFogs = new WeakMap();
export function mapFogState(fog) {
  if (!fog || typeof fog !== 'object') return null;
  let state = mapFogs.get(fog);
  if (!state) {
    const rgb = parseInt(String(fog.color || '#ffffff').replace('#', ''), 16) || 0;
    const five = (value) => Math.max(0, Math.min(31, Math.round(((value & 255) / 255 * 63 - 1) / 2)));
    const max = 127 * Math.max(0, Math.min(1, fog.max ?? 1));
    state = {enabled: true, flags: 1 << 7, offset: fog.offset >>> 0, shift: fog.shift ?? 6,
      color: (five(rgb >> 16) | five(rgb >> 8) << 5 | five(rgb) << 10 | 31 << 16) >>> 0,
      density: Uint8Array.from({length: 34}, (_, i) => Math.round(max * Math.min(1, Math.max(0, i - 1) / 31)))};
    mapFogs.set(fog, state);
  }
  return state;
}

// The native renderer stores fog as a 32-step table over its 24-bit Z buffer.
// This module keeps that state as uniforms and applies the same interpolation to
// the final material colour. Materials opt in from their native polygon flag.
export class WorldFog {
  constructor() {
    // One fog for the whole render: the shared render group uploads it once per pass, not with every object.
    this.enabled = uniform(0).setGroup(renderGroup);
    this.rgbEnabled = uniform(1).setGroup(renderGroup);
    this.offset = uniform(0, 'uint').setGroup(renderGroup);
    this.shift = uniform(0, 'uint').setGroup(renderGroup);
    this.color = uniform(new Vector4()).setGroup(renderGroup);
    this.linearColor = new Color();
    this.density = uniformArray(new Uint32Array(34), 'uint').setGroup(renderGroup);
    this.disposed = false;
  }

  attach(material, applies) {
    if (!material) return material;
    material.userData ||= {};
    material.userData.nativeFog = !!applies;
    if (!applies || material.userData.nativeFogNode) return material;
    const base = material.setupOutput;
    const fog = this;
    material.setupOutput = function setupFogOutput(builder, outputNode) {
      return fog.output(base.call(this, builder, outputNode));
    };
    material.userData.nativeFogNode = true;
    material.needsUpdate = true;
    return material;
  }

  output(outputNode) {
    // Field camera frames use GX_BUFFERMODE_Z. Keep the native unsigned
    // arithmetic so large shifts wrap at 32 bits exactly as CalculateFogDensity.
    const depthValue = uint(depth.mul(NATIVE_DEPTH_MAX));
    const delta = select(depthValue.greaterThanEqual(this.offset), depthValue.sub(this.offset), uint(0));
    const shifted = delta.shiftRight(uint(2)).shiftLeft(this.shift);
    const rawIndex = shifted.shiftRight(uint(17));
    const index = rawIndex.min(uint(32));
    const fraction = select(rawIndex.greaterThanEqual(uint(32)), uint(0), shifted.bitAnd(uint(0x1FFFF)));
    let density = this.density.element(index).mul(uint(FOG_INTERPOLATION).sub(fraction))
      .add(this.density.element(index.add(uint(1))).mul(fraction)).shiftRight(uint(17));
    density = select(density.greaterThanEqual(uint(127)), uint(128), density);
    const amount = float(select(this.enabled.greaterThan(0.5), density, uint(0))).div(128);
    const rgb = select(this.rgbEnabled.greaterThan(0.5), mix(outputNode.rgb, this.color.rgb, amount), outputNode.rgb);
    return vec4(rgb, mix(outputNode.a, this.color.a, amount));
  }

  capture(state) {
    if (this.disposed || !state?.enabled || !(state.flags & (1 << 7))) {
      this.reset();
      return false;
    }
    const color = state.color >>> 0;
    this.enabled.value = 1;
    this.rgbEnabled.value = state.flags & (1 << 6) ? 0 : 1;
    this.offset.value = state.offset >>> 0;
    this.shift.value = state.shift & 0xF;
    this.linearColor.setRGB(c5(color & 31), c5(color >>> 5 & 31), c5(color >>> 10 & 31), SRGBColorSpace);
    this.color.value.set(this.linearColor.r, this.linearColor.g, this.linearColor.b, (color >>> 16 & 31) / 31);
    const values = this.density.array;
    for (let i = 0; i < 34; i++) values[i] = state.density?.[i] || 0;
    return true;
  }

  reset() {
    if (this.disposed) return;
    this.enabled.value = 0;
    this.rgbEnabled.value = 1;
    this.offset.value = 0;
    this.shift.value = 0;
    this.color.value.set(0, 0, 0, 0);
    this.density.array.fill(0);
  }

  dispose() {
    this.reset();
    this.disposed = true;
  }
}
