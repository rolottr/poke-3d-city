const MAGIC = 0x43534748, VERSION = 5, HEADER = 68, STRIDE = 24;

// The simulation publishes a complete scene at a tick boundary. A reader keeps
// its last complete snapshot if a concurrent write is in progress.
export class SceneSource {
  constructor(memory, pointer, {origin = [0, 0]} = {}) {
    if (!pointer) throw new Error('The scene engine needs a matching native core.');
    this.words = new Int32Array(memory, pointer);
    if (this.words[0] !== MAGIC || this.words[1] !== VERSION || this.words[7] !== STRIDE) throw new Error('The scene snapshot version does not match.');
    this.sequence = -1;
    this.receivedAt = 0;
    this.stepMs = 1000 / 30;
    this.snapshot = null;
    this.origin = origin;
  }
  map() {
    const before = Atomics.load(this.words, 2);
    if (!before || before & 1) return this.snapshot?.map;
    const map = Atomics.load(this.words, 4);
    return before === Atomics.load(this.words, 2) ? map : this.snapshot?.map;
  }
  hasSelf(map) {
    const w = this.words, before = Atomics.load(w, 2);
    if (!before || before & 1 || Atomics.load(w, 4) !== map) return false;
    const count = Atomics.load(w, 5), capacity = Atomics.load(w, 6), self = Atomics.load(w, 8);
    if (count < 1 || count > capacity || HEADER + count * STRIDE > w.length) return false;
    let found = false;
    for (let i = 0; i < count; i++) {
      if (Atomics.load(w, HEADER + i * STRIDE) === self) {found = true; break;}
    }
    return found && before === Atomics.load(w, 2);
  }
  read(now) {
    const w = this.words, before = Atomics.load(w, 2);
    if (!before || before & 1 || before === this.sequence) return false;
    const count = w[5], capacity = w[6];
    if (count < 0 || count > capacity || HEADER + count * STRIDE > w.length) throw new Error('Invalid scene snapshot size.');
    const data = w.slice(0, HEADER + count * STRIDE);
    const propCount = data[64], propCapacity = data[65], propStride = data[66];
    const propOffset = HEADER + capacity * STRIDE;
    if (propCount < 0 || propCount > propCapacity || propStride !== 3 || propOffset + propCount * propStride > w.length)
      throw new Error('Invalid scenery animation snapshot size.');
    const props = w.slice(propOffset, propOffset + propCount * propStride);
    const [ox, oz] = this.origin;
    if (ox || oz) {
      const worldX = ox * 16 * 4096, worldZ = oz * 16 * 4096;
      data[12] -= ox; data[13] -= oz;
      for (let i = 0; i < count; i++) {
        const at = HEADER + i * STRIDE;
        data[at + 6] -= worldX;
        data[at + 8] -= worldZ;
      }
    }
    if (Atomics.load(w, 2) !== before) return false;
    if (data[10]) throw new Error(`The scene snapshot omitted ${data[10]} actors.`);
    if (data[67]) throw new Error(`The scene snapshot omitted ${data[67]} scenery clips.`);
    const propAnimations = new Map();
    for (let i = 0; i < props.length; i += 3) {
      if (!propAnimations.has(props[i])) propAnimations.set(props[i], new Map());
      propAnimations.get(props[i]).set(props[i + 1], props[i + 2] / 4096);
    }
    const frame = data[3], epoch = data[9];
    if (this.snapshot && epoch === this.snapshot.epoch && frame > this.snapshot.frame) {
      const measured = (now - this.receivedAt) / (frame - this.snapshot.frame);
      if (measured > 8 && measured < 100) this.stepMs = this.stepMs * 0.8 + measured * 0.2;
    }
    this.sequence = before; this.receivedAt = now;
    const projection = Array.from(data.subarray(16, 32), x => x / 4096);
    const c = Array.from(data.subarray(32, 44), x => x / 4096);
    if (ox || oz) {
      const worldX = ox * 16, worldZ = oz * 16;
      c[9] += worldX * c[0] + worldZ * c[6];
      c[10] += worldX * c[1] + worldZ * c[7];
      c[11] += worldX * c[2] + worldZ * c[8];
    }
    const scale = data[44] ? data[45] / 4096 : 1;
    for (let i = 0; i < 16; i += 4) {projection[i] *= scale;projection[i + 1] *= scale;}
    this.snapshot = {frame, epoch, map: data[4], self: data[8], count, data, propAnimations, lighting: data.subarray(48, 64),
      camera: {frame, epoch, projection, cameraMatrix: [c[0],c[1],c[2],0,c[3],c[4],c[5],0,c[6],c[7],c[8],0,c[9],c[10],c[11],1], yaw: data[46] * Math.PI * 2 / 65536}};
    return true;
  }
  blend(now) {return Math.min(1, Math.max(0, (now - this.receivedAt) / this.stepMs));}
  actors() {
    const out = [], s = this.snapshot;
    if (!s) return out;
    for (let i = 0; i < s.count; i++) {
      const at = HEADER + i * STRIDE, r = s.data.subarray(at, at + STRIDE);
      out.push({id: r[0], sprite: r[1], self: !!r[2], mode: r[3], frame: r[4], palette: r[5],
        position: [r[6]/4096,r[7]/4096,r[8]/4096], scale: [r[9]/4096,r[10]/4096,r[11]/4096],
        bounds: [r[12]/4096,r[13]/4096,r[14]/4096,r[15]/4096], style: r[16], facing: r[17],
        animationTime: r[18]/4096, movement: r[19], asset: r[20], groundY: r[21]/4096, transient: !!r[22], step: r[23]});
    }
    return out;
  }
}
