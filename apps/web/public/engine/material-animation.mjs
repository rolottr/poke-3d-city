import {Matrix3, SRGBColorSpace} from 'three/webgpu';
import {uniform, texture, uv, vec3, vec4} from 'three/tsl';

// Animated images are decoded and uploaded once. Each tick changes only the
// sampled texture and UV matrix; no native VRAM uploads or geometry rebuilds.
export class MaterialAnimation {
  constructor(material, source, clip, assets, matrixMode) {
    this.clip = clip; this.matrixMode = matrixMode; this.material = material;
    this.matrix = new Matrix3(); this.matrixNode = uniform(this.matrix);
    const sourceChannels = {
      ambient: source.diffAmb >>> 16,
      specular: source.specEmi & 0xFFFF,
      emission: source.specEmi >>> 16,
    };
    this.events = clip.events || [];
    this.baseColor = material.color.clone(); this.baseOpacity = material.opacity;
    this.baseTexture = material.map;
    const clips = [clip, ...this.events];
    this.prepared = new Map();
    for (const candidate of clips) {
      for (const channel of ['ambient', 'specular', 'emission']) {
        if (candidate[channel]?.some(value => value !== sourceChannels[channel]))
          throw new Error(`Unsupported animated ${channel} material channel on ${source.name}.`);
      }
      if (candidate.alpha) { material.transparent = true; material.depthWrite = false; }
      this.prepared.set(candidate, candidate.images?.frames.map(frame => ({at: frame.at,
        texture: assets.texture(candidate.set, {...source, tex: frame.tex, pltt: frame.pltt || source.pltt})})));
    }
    this.images = [...this.prepared.values()].flatMap(images => images || []);
    // Counts changes of the sampled image and UV matrix: the shadow pass reads
    // the colour alpha, so moving shadows follow this revision.
    this.revision = 0; this.lastTexture = null; this.lastMatrix = new Float64Array(9).fill(NaN);
    // version: anything the shader reads (image, UV matrix, colour, opacity). The renderer refreshes animated scenery
    // in full only on a new version (world-renderer.mjs staticRefresh).
    this.version = 0; this.lastRevision = -1; this.lastValues = new Float64Array(4).fill(NaN);
    if (this.images?.length || material.map) {
      this.sample = texture(material.map || this.images?.[0].texture, this.matrixNode.mul(vec3(uv(), 1)).xy);
      material.colorNode = this.sample.mul(vec4(uniform(material.color), 1));
      material.map = null;
    }
    this.update(0);
  }
  update(frame, propAnimations) {
    if (this.events.length) {
      this.material.color.copy(this.baseColor); this.material.opacity = this.baseOpacity;
      this.matrix.identity();
      if (this.sample && this.baseTexture) this.sample.value = this.baseTexture;
      const active = propAnimations?.get(this.clip.modelId);
      for (const clip of this.events) {
        const time = active?.get(clip.id);
        if (time !== undefined) this.apply(time, clip, true);
      }
    } else this.apply(frame, this.clip, false);
    const texture = this.sample?.value, e = this.matrix.elements;
    if (texture !== this.lastTexture || e.some((value, i) => value !== this.lastMatrix[i])) {
      this.revision++; this.lastTexture = texture; this.lastMatrix.set(e);
    }
    const {r, g, b} = this.material.color, values = this.lastValues, opacity = this.material.opacity;
    if (this.revision !== this.lastRevision || values[0] !== r || values[1] !== g || values[2] !== b || values[3] !== opacity) {
      this.version++; this.lastRevision = this.revision; values[0] = r; values[1] = g; values[2] = b; values[3] = opacity;
    }
  }
  apply(frame, clip, oneShot) {
    const {uv: track, images, color, alpha} = clip;
    const atFrame = duration => oneShot ? Math.max(0, Math.min(duration - 1, frame)) : frame % duration;
    if (color) {
      const at = Math.floor(atFrame(color.length / 3)), i = at * 3;
      this.material.color.setRGB(color[i], color[i + 1], color[i + 2], SRGBColorSpace);
    }
    if (alpha) this.material.opacity = alpha[Math.floor(atFrame(alpha.length))];
    if (images) {
      const at = atFrame(images.duration), frames = this.prepared.get(clip);
      let index = 0;
      while (index + 1 < frames.length && frames[index + 1].at <= at) index++;
      this.sample.value = frames[index].texture;
    }
    if (!track) return;
    // Native UV clips select whole animation frames. In particular, flag clips
    // jump between atlas cells; interpolating their offsets exposes other cells.
    // Compressed-curve interpolation is already resolved by the importer.
    const first = Math.floor(atFrame(track.duration));
    const sample = (values, stride = 1, component = 0) => values[first * stride + component];
    const sx = sample(track.scaleU), sy = sample(track.scaleV), sin = sample(track.rotation, 2), cos = sample(track.rotation, 2, 1), tx = sample(track.offsetU), ty = sample(track.offsetV);
    // UV matrix conventions match the native Maya and 3ds Max exporters.
    let ox, oy;
    if (this.matrixMode === 0) {
      ox = sx * (0.5 - 0.5 * cos - 0.5 * sin - tx);
      oy = 1 + sy * (-0.5 - 0.5 * cos + 0.5 * sin + ty);
    } else if (this.matrixMode === 2) {
      ox = 0.5 - sx * cos * (tx + 0.5) + sx * sin * (ty - 0.5);
      oy = 0.5 + sy * sin * (tx + 0.5) + sy * cos * (ty - 0.5);
    } else throw new Error(`Unsupported scenery UV matrix convention ${this.matrixMode}.`);
    this.matrix.set(sx*cos, sx*sin, ox, -sy*sin, sy*cos, oy, 0, 0, 1);
  }
}
