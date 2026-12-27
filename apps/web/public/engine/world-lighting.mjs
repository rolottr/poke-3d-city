import {Color, SRGBColorSpace} from 'three/webgpu';
import {uniform, texture, vec4, renderGroup} from 'three/tsl';

const profiles = new WeakMap();

// AreaDataManager_GetAreaLightArchiveID uses the high byte of area.light.
export function areaLightFile(light) {
  return ['data/area01light.txt', 'data/area00light.txt', 'data/dun20_01light.txt'][light >>> 8]
    || 'data/area00light.txt';
}

const rgb = word => [word & 31, word >>> 5 & 31, word >>> 10 & 31].map(value => value / 31);
const packed = values => values[0] | values[1] << 5 | values[2] << 10;

// Use the native upward-facing diffuse + ambient + emission contribution as
// an exposure/color reference. The chosen world sun and cached shadow
// projection remain stable; lighting changes do not move cached shadows.
function contribution(lights, diffuse, ambient, emission) {
  const d = rgb(diffuse), a = rgb(ambient), out = rgb(emission);
  for (const light of lights) {
    const color = rgb(light.color), amount = Math.max(0, -light.y / 4096);
    for (let k = 0; k < 3; k++) out[k] += color[k] * (a[k] + d[k] * amount);
  }
  return out;
}

function reference(cat, file) {
  let cache = profiles.get(cat);
  if (!cache) { cache = new Map(); profiles.set(cat, cache); }
  if (cache.has(file)) return cache.get(file);
  const blocks = new TextDecoder().decode(new Uint8Array(cat.rom.file(file))).trim().split(/\r?\n\s*\r?\n/);
  const rows = blocks.filter(block => !block.trim().startsWith('EOF')).map(block => {
    const lines = block.trim().split(/\r?\n/).map(line => line.split(',').map(s => s.trim()).filter(Boolean).map(Number));
    if (lines.length !== 9 || lines.flat().some(value => !Number.isFinite(value)))
      throw new Error(`Invalid native lighting profile: ${file}.`);
    return {until: lines[0][0], lights: lines.slice(1, 5).map(line => ({color: line[0] ? packed(line.slice(1, 4)) : 0, y: line[5]})),
      diffuse: packed(lines[5]), ambient: packed(lines[6]), emission: packed(lines[8])};
  });
  // Native timestamps are seconds / 2 and identify the end of a template.
  const day = rows.find(row => row.until > 12 * 1800) || rows[0];
  if (!day) throw new Error(`Empty native lighting profile: ${file}.`);
  const value = contribution(day.lights, day.diffuse, day.ambient, day.emission);
  cache.set(file, value);
  return value;
}

export class WorldLighting {
  constructor({doc, cat}) {
    const template = cat.data.maps[doc.settings?.template] || cat.data.maps[60];
    this.file = areaLightFile(cat.area(doc.source?.areaBank ?? template.areaDataBank).light);
    this.reference = reference(cat, this.file);
    this.tint = uniform(new Color(1, 1, 1)).setGroup(renderGroup); // one tint for the render, uploaded once per pass
    this.signature = null;
    this.stats = {profile: this.file, tint: [1, 1, 1]};
  }
  attach(material) {
    let base = material.colorNode;
    if (!base) {
      base = vec4(uniform(material.color), 1);
      if (material.map) { base = texture(material.map).mul(base); material.map = null; }
    }
    material.colorNode = base.mul(vec4(this.tint, 1));
  }
  update(words) {
    if (!words || words.length !== 16) return;
    const signature = words.join(',');
    if (signature === this.signature) return;
    this.signature = signature;
    const lights = Array.from({length: 4}, (_, i) => ({color: words[i >> 1] >>> ((i & 1) * 16) & 32767, y: words[5 + i * 3]}));
    const current = contribution(lights, words[2] & 32767, words[2] >>> 16 & 32767, words[3] >>> 16 & 32767);
    const tint = current.map((value, i) => this.reference[i] > 0 ? value / this.reference[i] : 1);
    this.tint.value.setRGB(...tint, SRGBColorSpace);
    this.stats = {profile: this.file, reference: this.reference, current, tint};
  }
}
