import {InstancedMesh, PlaneGeometry, MeshBasicNodeMaterial, DoubleSide, Matrix4, Vector3, Quaternion, Color,
  DataTexture, RGBAFormat, SRGBColorSpace, LinearFilter, InstancedInterleavedBuffer} from 'three/webgpu';
import {texture, uv, uniform, vec2, screenUV, screenSize, smoothstep, instancedDynamicBufferAttribute} from 'three/tsl';

const CELL = 128, VARIANTS = 8, ATLAS_W = CELL * 4, ATLAS_H = CELL * 2, BLOCK = 512;
// the player's window: the banks thin out within CLEAR_OUT of the middle of the view (where the camera holds the player)
// and are gone within CLEAR_IN, in screen heights
const CLEAR_IN = 0.1, CLEAR_OUT = 0.3;
// the field's ground: the height the band's slant is reckoned from
const GROUND = 64;
const hash = n => {const value = Math.sin(n * 12.9898 + 78.233) * 43758.5453;return value - Math.floor(value);};
const smooth = t => t * t * (3 - 2 * t);
const lattice = n => {n = Math.imul(n ^ (n >>> 16), 0x7feb352d); n = Math.imul(n ^ (n >>> 15), 0x846ca68b); return ((n ^ (n >>> 16)) >>> 0) / 4294967296;};

// value noise and its sum of octaves, for the wisps of a bank
function noise(x, y, seed) {
  const ix = Math.floor(x), iy = Math.floor(y), fx = smooth(x - ix), fy = smooth(y - iy);
  const h = (i, j) => lattice(lattice(ix + i + seed * 7919) * 4294967296 + iy + j);
  const top = h(0, 0) + (h(1, 0) - h(0, 0)) * fx, bottom = h(0, 1) + (h(1, 1) - h(0, 1)) * fx;
  return top + (bottom - top) * fy;
}
function fbm(x, y, seed) {
  let sum = 0, amplitude = 0.5, frequency = 1;
  for (let octave = 0; octave < 5; octave++) { sum += noise(x * frequency, y * frequency, seed + octave) * amplitude; frequency *= 2.03; amplitude *= 0.5; }
  return sum / 0.97;
}

// Eight banks on one texture (4 x 2), in sRGB with their opacity in alpha and nothing at the edge: seven little clouds
// (a cluster of soft puffs, the larger in the middle, its edge curled by noise) and one long thin wisp. A cloud is white
// where the light (from one corner) reaches it and a little grey under its own puffs.
export function cloudPixels() {
  const pixels = new Uint8Array(ATLAS_W * ATLAS_H * 4), field = new Float32Array(CELL * CELL);
  for (let variant = 0; variant < VARIANTS; variant++) {
    const wisp = variant === VARIANTS - 1, puffs = [], seed = variant * 101 + 7, count = wisp ? 14 : 9 + variant % 3 * 3;
    for (let k = 0; k < count; k++) {
      const s = seed + k * 13, angle = hash(s) * Math.PI * 2, reach = Math.sqrt(hash(s + 1));
      const x = 0.5 + Math.cos(angle) * reach * (wisp ? 0.36 : 0.27), y = 0.5 + Math.sin(angle) * reach * (wisp ? 0.09 : 0.2);
      puffs.push([x, y, (wisp ? 0.05 + 0.05 * hash(s + 2) : 0.06 + 0.08 * hash(s + 2)) * (1.25 - 0.6 * reach)]);
    }
    for (let y = 0; y < CELL; y++) for (let x = 0; x < CELL; x++) {
      let u = (x + 0.5) / CELL, v = (y + 0.5) / CELL;
      // curled: the sample moves with the noise, so the puffs' round edges billow and fray
      const du = fbm(u * 6, v * 6, seed + 1) - 0.5, dv = fbm(u * 6 + 9, v * 6, seed + 2) - 0.5;
      u += du * (wisp ? 0.1 : 0.09);
      v += dv * (wisp ? 0.05 : 0.09);
      let body = 0;
      for (const [cx, cy, r] of puffs) body += Math.exp(-((u - cx) ** 2 + (v - cy) ** 2) / (r * r));
      const torn = fbm(u * 9, v * (wisp ? 18 : 9), seed + 3);
      field[y * CELL + x] = (1 - Math.exp(-body * 1.2)) * (0.55 + 0.6 * torn);
    }
    const ox = (variant % 4) * CELL, oy = Math.floor(variant / 4) * CELL, at = (x, y) => field[Math.max(0, Math.min(CELL - 1, y)) * CELL + Math.max(0, Math.min(CELL - 1, x))];
    const alpha = value => smooth(Math.max(0, Math.min(1, (value - 0.06) / (wisp ? 0.85 : 0.8))));
    for (let y = 0; y < CELL; y++) for (let x = 0; x < CELL; x++) {
      const u = (x + 0.5) / CELL, v = (y + 0.5) / CELL, d = alpha(field[y * CELL + x]);
      const edge = smooth(Math.min(1, Math.min(u, 1 - u, v, 1 - v) / 0.08));
      const shadow = Math.max(0, alpha(at(x + 4, y + 5)) - d * 0.5);
      const shade = (1 - 0.3 * shadow) * (0.92 + 0.08 * d), i = ((oy + y) * ATLAS_W + ox + x) * 4;
      pixels[i] = pixels[i + 1] = Math.round(255 * shade * 0.975);
      pixels[i + 2] = Math.round(255 * shade);
      pixels[i + 3] = Math.round(255 * d * edge);
    }
  }
  return pixels;
}
function cloudAtlas() {
  const out = new DataTexture(cloudPixels(), ATLAS_W, ATLAS_H, RGBAFormat);
  Object.assign(out, {colorSpace: SRGBColorSpace, magFilter: LinearFilter, minFilter: LinearFilter, generateMipmaps: false, needsUpdate: true});
  return out;
}

// Low cloud banks adrift over a map (doc.settings.clouds; 26 October 2026, Alfredo: «niebla de esta que son como
// nubecillas», «bancos bajos a la deriva», for the Picos and Covadonga). Each bank is a flat soft sheet at a fixed height
// over the map, drifting with the wind and wrapping round the map, near whose edges it fades in and out; within the
// middle of the view (the player) the banks thin out to nothing, so the player and the people near them stay clear.
// Like the rain it belongs to the scene depth (a cliff or a tower above a bank hides it), never writes depth, and holds
// still for prefers-reduced-motion. Unlit, for day maps. One instanced draw, no allocation per frame.
//   count: banks (1 to 256); color '#rrggbb'; opacity (0-1, at a bank's thickest); height: the world y of the layer (a
//   tile is 16) and spread, how far the banks scatter about it; speed: world units per native frame (30 a second); wind:
//   the drift's heading in degrees (0 east, 90 south); scale: the banks' size (1: 70 to 240 units long).
export class CloudField {
  constructor(scene, doc, settings = {}) {
    const count = this.count = Math.max(1, Math.min(256, Math.round(settings.count ?? 48)));
    const scale = settings.scale ?? 1, height = this.height = settings.height ?? 160, spread = settings.spread ?? 40;
    this.speed = settings.speed ?? 0.2;
    const heading = (settings.wind ?? 0) * Math.PI / 180;
    this.wind = [Math.cos(heading), Math.sin(heading)];
    // the drift's band: the map (over the void beyond it a bank showed as a grey slab on black); a bank fades out over
    // the margin as its body (half its size) nears the band's edge, where it wraps round
    const margin = this.margin = 100 * scale;
    this.band = [0, 0, doc.width * BLOCK, doc.height * BLOCK];
    this.texture = cloudAtlas();
    this.geometry = new PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    // per bank: its atlas cell (u, v), its opacity this frame and a spare
    this.cells = new Float32Array(count * 4);
    this.buffer = new InstancedInterleavedBuffer(this.cells, 4);
    const cell = instancedDynamicBufferAttribute(this.buffer, 'vec4');
    this.opacity = uniform(settings.opacity ?? 0.6);
    this.tint = uniform(new Color(settings.color || '#f4f7f8'));
    const map = texture(this.texture, uv().mul(vec2(0.25, 0.5)).add(cell.xy));
    const clear = smoothstep(CLEAR_IN, CLEAR_OUT, screenUV.sub(0.5).mul(vec2(screenSize.x.div(screenSize.y), 1)).length());
    this.material = new MeshBasicNodeMaterial({transparent: true, side: DoubleSide, depthWrite: false});
    this.material.colorNode = this.tint.mul(map.rgb);
    this.material.opacityNode = map.a.mul(cell.z).mul(this.opacity).mul(clear);
    this.mesh = new InstancedMesh(this.geometry, this.material, count);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = 3;
    this.scene = scene;
    scene.add(this.mesh);
    // the banks on a jittered grid over the band (an even cover, no rows), each with its height, heading, size, pace and
    // strength
    const [bx, bz, bw, bh] = this.band, columns = Math.max(1, Math.round(Math.sqrt(count * bw / bh))), rows = Math.ceil(count / columns);
    this.banks = Array.from({length: count}, (_, i) => {
      const s = i * 11 + 5, variant = Math.floor(hash(s + 6) * VARIANTS), length = (70 + 170 * hash(s + 4) ** 1.5) * scale;
      return {x: bx + ((i % columns) + 0.15 + 0.7 * hash(s)) * bw / columns, z: bz + (Math.floor(i / columns) + 0.15 + 0.7 * hash(s + 1)) * bh / rows,
        y: height + (hash(s + 2) - 0.5) * spread, turn: new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (hash(s + 3) - 0.5) * 0.9),
        size: new Vector3(length * (hash(s + 10) < 0.5 ? -1 : 1), 1, length * (variant === VARIANTS - 1 ? 0.6 : 0.6 + 0.25 * hash(s + 7))), pace: 0.8 + 0.4 * hash(s + 8),
        strength: 0.7 + 0.3 * hash(s + 9), reach: [length * 0.25, length * 0.18], u: (variant % 4) * 0.25, v: Math.floor(variant / 4) * 0.5};
    });
    this.position = new Vector3();
    this.matrix = new Matrix4();
    this.motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    this.reduced = this.motion?.matches ?? false;
    this.onMotionChange = event => {this.reduced = event.matches;};
    this.motion?.addEventListener?.('change', this.onMotionChange);
  }
  update(frame, camera) {
    // the band follows the view's slant: a bank at its height shows over the ground further along the view (north,
    // for the field's camera), so the band moves back by as much and the banks show over the map, not over the void
    // beyond its edge
    const e = camera.matrixWorld.elements, rise = (this.height - GROUND) / Math.min(-0.2, -e[9]);
    const [bx0, bz0, bw, bh] = this.band, bx = bx0 - e[8] * rise, bz = bz0 - e[10] * rise;
    const margin = this.margin, drift = this.reduced ? 0 : frame * this.speed;
    for (let i = 0; i < this.count; i++) {
      const bank = this.banks[i], travel = drift * bank.pace;
      const x = bx + (((bank.x - bx0 + this.wind[0] * travel) % bw) + bw) % bw;
      const z = bz + (((bank.z - bz0 + this.wind[1] * travel) % bh) + bh) % bh;
      // fade in and out over the margin, where the band wraps round
      const reach = bank.reach, edge = Math.min(Math.min(x - bx, bx + bw - x) - reach[0], Math.min(z - bz, bz + bh - z) - reach[1]) / margin;
      this.position.set(x, bank.y, z);
      this.matrix.compose(this.position, bank.turn, bank.size);
      this.mesh.setMatrixAt(i, this.matrix);
      this.cells[i * 4] = bank.u;
      this.cells[i * 4 + 1] = bank.v;
      this.cells[i * 4 + 2] = bank.strength * smooth(Math.max(0, Math.min(1, edge)));
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    this.buffer.needsUpdate = true;
  }
  dispose() {
    this.motion?.removeEventListener?.('change', this.onMotionChange);
    this.scene.remove(this.mesh);
    this.mesh.dispose?.();
    this.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
  }
}
