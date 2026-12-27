import {parseBtx, readDict} from '../editor/nitro.mjs';
import {TextureBank} from './texture-bank.mjs';

const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const name = (bytes, at, length = 16) => String.fromCharCode(...bytes.subarray(at, at + length)).split('\0')[0];

// Keep the modern prop phase selection aligned with GF_RTC_GetTimeOfDayByHour
// (src/gf_rtc.c). A clock map uses the host's local hour, which is also the
// source used by the webport host RTC. Fixed editor phases stay explicit.
const CLOCK_PHASE = [3, 3, 3, 3, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 3, 3, 3, 3];
const FIXED_PHASE = {morning: 0, day: 1, evening: 2, night: 3};
export function timeOfDayPhase(time = 'day', hour = new Date().getHours()) {
  if (time !== 'clock') return FIXED_PHASE[time] ?? 1;
  const h = Number.isFinite(hour) ? Math.trunc(hour) : new Date().getHours();
  return CLOCK_PHASE[((h % 24) + 24) % 24] ?? 1;
}

// Cianwood's winch rebinds model 174's clips onto placed model 173. Native
// field/gymmick/cianwood.c owns that switch and publishes the receiving model.
export function animationModelIds(id, indoor) {
  return indoor && id === 173 ? [173, 174] : [id];
}

// Import native animation once into ordinary numeric tracks. The animation
// player and GPU resources do not read native render objects or texture memory.
function animations(bytes, signature) {
  const data = view(bytes);
  if (name(bytes, 0, 4) !== signature) throw new Error(`Invalid scenery animation ${signature}.`);
  const block = data.getUint32(16, true);
  return readDict(bytes, block + 8).map(entry => ({name: entry.name, at: block + data.getUint32(entry.at, true)}));
}

function channel(data, base, flags, value, duration, rotation = false) {
  const components = rotation ? 2 : 1;
  const result = new Float32Array(duration * components);
  const constant = !!(flags & 0x20000000), short = !!(flags & 0x10000000);
  const step = flags & 0x40000000 ? 2 : flags & 0x80000000 ? 4 : 1;
  const last = flags & 65535;
  const scalar = (index, component) => {
    if (constant) return rotation ? ((value >> (16 * component)) << 16 >> 16) / 4096 : (value | 0) / 4096;
    const at = base + value + index * (rotation ? 4 : short ? 2 : 4);
    return (rotation ? data.getInt16(at + component * 2, true) : short ? data.getInt16(at, true) : data.getInt32(at, true)) / 4096;
  };
  for (let frame = 0; frame < duration; frame++) {
    const remainder = frame % step;
    let index = Math.floor(frame / step), blend = remainder / step;
    // Compressed channels finish with one sample per trailing frame.
    if (remainder && frame > last) {index = Math.floor(last / step) + remainder; blend = 0;}
    for (let c = 0; c < components; c++) {
      const a = scalar(index, c);
      result[frame * components + c] = blend && !constant ? a + (scalar(index + 1, c) - a) * blend : a;
    }
  }
  return result;
}

export function importUVAnimation(bytes) {
  const data = view(bytes), out = new Map();
  for (const animation of animations(bytes, 'BTA0')) {
    const base = animation.at, duration = data.getUint16(base + 4, true);
    if (!duration) throw new Error('A scenery UV animation has no frames.');
    for (const entry of readDict(bytes, base + 8)) {
      const tracks = [];
      for (let component = 0; component < 5; component++) {
        const at = entry.at + component * 8;
        tracks.push(channel(data, base, data.getUint32(at, true), data.getUint32(at + 4, true), duration, component === 2));
      }
      out.set(entry.name, {duration, scaleU: tracks[0], scaleV: tracks[1], rotation: tracks[2], offsetU: tracks[3], offsetV: tracks[4]});
    }
  }
  return out;
}

export function importImageAnimation(bytes) {
  const data = view(bytes), out = new Map();
  for (const animation of animations(bytes, 'BTP0')) {
    const base = animation.at, duration = data.getUint16(base + 4, true);
    const textures = Array.from({length: bytes[base + 6]}, (_, i) => name(bytes, base + data.getUint16(base + 8, true) + i * 16));
    const palettes = Array.from({length: bytes[base + 7]}, (_, i) => name(bytes, base + data.getUint16(base + 10, true) + i * 16));
    for (const entry of readDict(bytes, base + 12)) {
      const frames = [], count = data.getUint16(entry.at, true), start = base + data.getUint16(entry.at + 6, true);
      for (let i = 0; i < count; i++) {
        const at = start + i * 4, tex = textures[bytes[at + 2]], pltt = palettes[bytes[at + 3]];
        if (!tex) throw new Error(`Invalid image in scenery animation ${entry.name}.`);
        frames.push({at: data.getUint16(at, true), tex, pltt});
      }
      if (!duration || !frames.length) throw new Error(`Empty scenery image animation ${entry.name}.`);
      out.set(entry.name, {duration, frames});
    }
  }
  return out;
}

function colour555(value, out, at) {
  out[at] = (value & 31) / 31;
  out[at + 1] = (value >>> 5 & 31) / 31;
  out[at + 2] = (value >>> 10 & 31) / 31;
}

function sampleIndices(frame, flags) {
  const step = flags & 0x40000000 ? 2 : flags & 0x80000000 ? 4 : 1;
  const last = flags >>> 16 & 8191, remainder = frame % step;
  return remainder && frame > last ? [Math.floor(last / step) + remainder, 0] : [Math.floor(frame / step), remainder / step];
}

function materialChannel(data, base, at, duration, alpha = false) {
  const value = data.getUint16(at, true), lastFrame = data.getUint8(at + 2);
  // The native descriptor is {offset/value:u16, lastFrame:u8, flags:u8}.
  // Keep lastFrame in bits 16..28 because the native sampler reads it from
  // the packed descriptor before applying the 2/4-frame compression flags.
  const flags = (data.getUint8(at + 3) << 24) | (lastFrame << 16), constant = !!(flags & 0x20000000);
  const scalar = index => alpha
    ? data.getUint8(base + value + index)
    : data.getUint16(base + value + index * 2, true);
  const sample = frame => {
    if (constant) return value;
    const [index, blend] = sampleIndices(frame, flags), first = scalar(index);
    if (!blend) return first;
    const next = scalar(index + 1);
    if (alpha) return first + (next - first) * blend;
    // Native BMA interpolation blends each BGR555 component. Interpolating the
    // packed word would produce a different colour at compressed frames.
    const r = (first & 31) + ((next & 31) - (first & 31)) * blend;
    const g = (first >>> 5 & 31) + ((next >>> 5 & 31) - (first >>> 5 & 31)) * blend;
    const b = (first >>> 10 & 31) + ((next >>> 10 & 31) - (first >>> 10 & 31)) * blend;
    return Math.round(r) | Math.round(g) << 5 | Math.round(b) << 10;
  };
  const values = Array.from({length: duration}, (_, frame) => sample(frame));
  return {values, varying: values.some(value => value !== values[0])};
}

// BMA0 material clips contain diffuse, ambient, specular, emission and polygon
// alpha channels. The current material path applies diffuse and alpha; it
// rejects changing unsupported colour channels instead of dropping them.
export function importMaterialAnimation(bytes) {
  const data = view(bytes), out = new Map();
  for (const animation of animations(bytes, 'BMA0')) {
    const base = animation.at, duration = data.getUint16(base + 4, true);
    if (!duration) throw new Error('A scenery material animation has no frames.');
    for (const entry of readDict(bytes, base + 8)) {
      const channels = Array.from({length: 5}, (_, i) => materialChannel(data, base, entry.at + i * 4, duration, i === 4));
      if (channels.slice(1, 4).some(channel => channel.varying)) {
        throw new Error(`Unsupported ambient/specular/emission BMA channel in ${entry.name}.`);
      }
      const color = new Float32Array(duration * 3), alpha = new Float32Array(duration);
      const ambient = new Uint16Array(duration), specular = new Uint16Array(duration), emission = new Uint16Array(duration);
      for (let frame = 0; frame < duration; frame++) {
        colour555(channels[0].values[frame], color, frame * 3);
        ambient[frame] = channels[1].values[frame];
        specular[frame] = channels[2].values[frame];
        emission[frame] = channels[3].values[frame];
        alpha[frame] = channels[4].values[frame] / 31;
      }
      out.set(entry.name, {duration, color, ambient, specular, emission, alpha});
    }
  }
  return out;
}

export class SceneryClips {
  constructor({cat, doc, indoor = false, clockPhase = null}) {
    this.cat = cat; this.doc = doc; this.indoor = indoor; this.clockPhase = clockPhase; this.models = new Map(); this.swaps = new Map(); this.swapSets = new Map(); this.paletteSets = new WeakMap();
    this.modelArchive = indoor ? 'a/1/0/8' : 'a/1/0/7';
    const header = cat.rom.member('a/1/3/9', 0), data = view(header);
    for (let i = 0; i < data.getUint32(0, true); i++) {
      const at = 4 + i * 52, frames = []; let duration = 0;
      for (let j = 0; j < 18; j++) {
        const index = header[at + 16 + j * 2], time = header[at + 17 + j * 2];
        if (index === 255) break;
        if (!time) throw new Error(`Invalid scenery frame duration: ${name(header, at)}.`);
        frames.push({at: duration, index}); duration += time;
      }
      if (duration) this.swaps.set(name(header, at), {member: i + 1, duration, frames});
    }
    const area = cat.area(doc.source?.areaBank ?? (cat.data.maps[doc.settings.template] || cat.data.maps[60]).areaDataBank);
    this.groundUV = area.unk4 === 65535 ? new Map() : importUVAnimation(cat.rom.member('a/1/4/0', area.unk4));
  }
  model(id) {
    if (this.models.has(id)) return this.models.get(id);
    const result = {uv: new Map(), images: new Map(), materials: new Map(), joints: [], events: []};
    if (!this.modelArchive || id >= this.cat.rom.count(this.modelArchive)) {this.models.set(id, result);return result;}
    const modelIds = animationModelIds(id, this.indoor);
    for (const modelId of modelIds) {
    const bytes = this.cat.rom.member(this.modelArchive, modelId), data = view(bytes);
    if (bytes[0]) {
      const ids = [8,12,16,20].map(at => data.getInt32(at, true)).filter(id => id >= 0);
      const event = modelIds.length > 1 || !!(bytes[1] & 3) || !!bytes[2];
      // A time-of-day prop selects one clip, rather than layering all four.
      const phase = Number.isInteger(this.clockPhase) ? this.clockPhase : timeOfDayPhase(this.doc.settings.time || 'day');
      // Deferred and bicycle clips follow native attachment and frame state.
      // Event manifests keep their actions in order. Door models use the first
      // slot for opening and the second for closing; keep both clips so the
      // native return transition can play the authored close pose.
      const selected = event ? ids : bytes[1] === 8 ? ids.slice(phase, phase + 1) : ids;
      for (const index of selected) {
        const file = this.cat.rom.member('a/1/0/6', index), type = name(file, 0, 4);
        if (event) {
          // Door entries are ordered open, close. Model 15's raw manifest
          // maps slots 8/12 to a/1/0/6 members 35/36: p_door_op and
          // p_door_cl, both ten frames. Keep these out of passive loops.
          const block = view(file).getUint32(16, true), dict = readDict(file, block + 8);
          result.events.push({id: index, type, name: dict[0]?.name || '',
            uv: type === 'BTA0' ? importUVAnimation(file) : new Map(),
            images: type === 'BTP0' ? importImageAnimation(file) : new Map(),
            materials: type === 'BMA0' ? importMaterialAnimation(file) : new Map()});
        } else if (type === 'BTA0') for (const [key, clip] of importUVAnimation(file)) result.uv.set(key, clip);
        else if (type === 'BTP0') for (const [key, clip] of importImageAnimation(file)) result.images.set(key, clip);
        else if (type === 'BMA0') for (const [key, clip] of importMaterialAnimation(file)) result.materials.set(key, clip);
        else result.joints.push({id: index, type});
      }
    }
    }
    this.models.set(id, result); return result;
  }
  event(id) {
    // Door event clips are ordered open, close in the native manifest.
    return this.model(id).events.filter(clip => clip.type === 'BCA0');
  }
  forMaterial(key, material, set) {
    const modelId = /^building:(\d+)/.exec(key)?.[1];
    const model = modelId === undefined ? {uv: this.groundUV, images: new Map(), materials: new Map()}
      : this.modelArchive ? this.model(Number(modelId)) : {uv: new Map(), images: new Map(), materials: new Map()};
    const events = (model.events || []).map(event => ({id: event.id, uv: event.uv.get(material.name),
      images: event.images.get(material.name), material: event.materials.get(material.name), set}))
      .filter(event => event.uv || event.images || event.material)
      .map(event => ({...event, ...event.material}));
    const result = {events, modelId: Number(modelId), uv: model.uv.get(material.name), images: model.images.get(material.name), material: model.materials.get(material.name), set};
    const swap = this.swaps.get(material.tex);
    if (!result.images && swap) {
      if (!this.swapSets.has(swap.member)) this.swapSets.set(swap.member, TextureBank.fromNative(parseBtx(this.cat.rom.member('a/1/3/9', swap.member))));
      const images = this.swapSets.get(swap.member), original = set.textures.find(t => t.name === material.tex);
      // The native texture sequencer replaces texels and keeps the bound palette.
      let palettes = this.paletteSets.get(set);
      if (!palettes) {palettes = new Map(); this.paletteSets.set(set, palettes);}
      const key = `${swap.member}:${original.color0}`;
      if (!palettes.has(key)) palettes.set(key, new TextureBank({palettes: set.palettes,
        textures: images.parts.textures.map(t => ({...t, param: (t.param & ~(1 << 29)) | (original.color0 ? 1 << 29 : 0)}))}));
      result.set = palettes.get(key);
      result.images = {...swap, frames: swap.frames.map(frame => ({at: frame.at, tex: images.textures[frame.index]?.name, pltt: material.pltt}))};
    }
    return result.uv || result.images || result.material || events.length ? {
      ...result,
      duration: result.material?.duration,
      color: result.material?.color,
      ambient: result.material?.ambient,
      specular: result.material?.specular,
      emission: result.material?.emission,
      alpha: result.material?.alpha,
    } : null;
  }
}
