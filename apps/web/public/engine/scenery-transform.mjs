import {Matrix3, Matrix4, Vector3} from 'three/webgpu';

const read43 = (data, at) => {
  const v = Array.from({length: 12}, (_, i) => data.getInt32(at + i * 4, true) / 4096);
  return new Matrix4().fromArray([v[0],v[1],v[2],0,v[3],v[4],v[5],0,v[6],v[7],v[8],0,v[9],v[10],v[11],1]);
};

// Native SBC is a transform program, not just a node tree. NODEDESC can restore
// and store matrix slots; NODEMIX weights a slot against an inverse bind pose.
// Its entries are three bytes (slot, joint, weight/256). Preserve that program
// for room models whose shapes select several matrix slots in a display list.
export class SceneryTransform {
  constructor(bytes, model) {
    this.steps = []; this.draws = []; this.compensate = new Set();
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const evp = model.mdlAt + data.getUint32(model.mdlAt + 16, true);
    this.inverse = []; this.inverseNormal = [];
    const s = model.sbc;
    let material = -1, node = 0;
    for (let p = 0; p < s.length;) {
      const op = s[p] & 31, opt = s[p] >>> 5;
      if (op === 1) break;
      if (op === 6) {
        node = s[p + 1];
        const parent = s[p + 2], flags = s[p + 3];
        if (flags & 1) this.compensate.add(node);
        this.steps.push({op, node, parent, source: opt & 2 ? s[p + 4 + (opt & 1)] : null, target: opt & 1 ? s[p + 4] : null});
        p += 4 + (opt & 1) + (opt >>> 1 & 1);
      } else if (op === 9) {
        const parts = Array.from({length: s[p + 2]}, (_, i) => {
          const at = p + 3 + i * 3, joint = s[at + 1];
          if (joint >= model.info.numNode || evp <= model.mdlAt) throw new Error(`Invalid bind pose in ${model.name}.`);
          this.inverse[joint] ||= read43(data, evp + joint * 84);
          this.inverseNormal[joint] ||= new Matrix3().fromArray(Array.from({length: 9}, (_, k) => data.getInt32(evp + joint * 84 + 48 + k * 4, true) / 4096));
          return {slot: s[at], joint, weight: s[at + 2] / 256};
        });
        this.steps.push({op, target: s[p + 1], parts}); p += 3 + parts.length * 3;
      } else if (op === 3) {this.steps.push({op, source: s[p + 1]}); p += 2;}
      // Vertex precision scale is resolved once by decodeDL, including
      // vertices that restore a matrix slot inside a shape.
      else if (op === 11) p++;
      else if (op === 4) {material = s[p + 1]; p += 2;}
      else if (op === 5) {
        const draw = {mat: material, shp: s[p + 1], node, slot: 32 + this.draws.length, lastMatrix: null};
        this.draws.push(draw); this.steps.push({op, draw}); p += 2;
      } else if (op === 2 || op === 12 || op === 13) {if (op === 2) node = s[p + 1]; p += 3;}
      else if (op === 7 || op === 8) throw new Error(`A skinned billboard needs a camera transform: ${model.name}.`);
      else if (op === 0) p++;
      else throw new Error(`Unsupported scenery transform command ${op} in ${model.name}.`);
    }
    const count = 32 + this.draws.length;
    this.palette = Array.from({length: count}, () => new Matrix4());
    this.normalPalette = Array.from({length: count}, () => new Matrix3());
    this.current = new Matrix4(); this.normal = new Matrix3();
    this.mix = new Matrix4(); this.mixNormal = new Matrix3(); this.rotation = new Matrix3();
  }
  bindDraw(draw, data) {
    draw.lastMatrix = data.lastMatrix;
    draw.palette = new Map([...new Set(data.matrixIndices)].map(slot => [slot, new Matrix4()]));
    draw.normalPalette = new Map([...draw.palette.keys()].map(slot => [slot, new Matrix3()]));
  }
  configureFrom(source) {
    source.draws.forEach((draw, i) => this.bindDraw(this.draws[i], {lastMatrix: draw.lastMatrix, matrixIndices: [...draw.palette.keys()]}));
  }
  update(rig) {
    const current = this.current.identity(), normal = this.normal.identity();
    for (const step of this.steps) {
      if (step.op === 6) {
        if (step.source !== null) {current.copy(this.palette[step.source]); normal.copy(this.normalPalette[step.source]);}
        current.multiply(rig.local[step.node]);
        normal.multiply(this.rotation.setFromMatrix4(rig.rotations[step.node]));
        rig.world[step.node].copy(current);
        if (step.target !== null) {this.palette[step.target].copy(current); this.normalPalette[step.target].copy(normal);}
      } else if (step.op === 9) {
        current.elements.fill(0); normal.elements.fill(0);
        for (const part of step.parts) {
          this.mix.multiplyMatrices(this.palette[part.slot], this.inverse[part.joint]);
          this.mixNormal.multiplyMatrices(this.normalPalette[part.slot], this.inverseNormal[part.joint]);
          for (let k = 0; k < 16; k++) current.elements[k] += this.mix.elements[k] * part.weight;
          for (let k = 0; k < 9; k++) normal.elements[k] += this.mixNormal.elements[k] * part.weight;
        }
        this.palette[step.target].copy(current); this.normalPalette[step.target].copy(normal);
      } else if (step.op === 3) {current.copy(this.palette[step.source]); normal.copy(this.normalPalette[step.source]);}
      else if (step.op === 5) {
        this.palette[step.draw.slot].copy(current); this.normalPalette[step.draw.slot].copy(normal);
        // Slots are reused by later shapes. A shape must keep the palette
        // that existed at its draw command, not the end-of-model palette.
        for (const [slot, matrix] of step.draw.palette || []) {
          matrix.copy(this.palette[slot]);
          step.draw.normalPalette.get(slot).copy(this.normalPalette[slot]);
        }
        // A display-list restore also changes the current hardware matrix.
        if (step.draw.lastMatrix !== null) {current.copy(this.palette[step.draw.lastMatrix]); normal.copy(this.normalPalette[step.draw.lastMatrix]);}
      }
    }
  }
  copy(source) {
    source.palette.forEach((m, i) => this.palette[i].copy(m));
    source.normalPalette.forEach((m, i) => this.normalPalette[i].copy(m));
    source.draws.forEach((draw, i) => {
      for (const [slot, matrix] of draw.palette || []) {
        this.draws[i].palette.get(slot).copy(matrix);
        this.draws[i].normalPalette.get(slot).copy(draw.normalPalette.get(slot));
      }
    });
  }
}

// The small native room rigs share one deformed geometry between placements.
// Source vertices stay immutable. No per-frame meshes or arrays are allocated.
export class SceneryDeformation {
  constructor(geometry, data, rig, draw) {
    this.geometry = geometry; this.source = data; this.rig = rig; this.draw = draw; this.version = 0;
    this.position = new Vector3(); this.normal = new Vector3();
  }
  update() {
    const {geometry, source, rig} = this;
    if (this.revision === rig.revision) return;
    this.revision = rig.revision;
    const positions = geometry.getAttribute('position'), normals = geometry.getAttribute('normal');
    for (let i = 0; i < source.matrixIndices.length; i++) {
      const slot = source.matrixIndices[i], matrix = this.draw.palette.get(slot);
      if (!matrix) throw new Error(`Invalid scenery matrix slot ${slot}.`);
      this.position.fromArray(source.pos, i * 3).applyMatrix4(matrix);
      positions.setXYZ(i, this.position.x, this.position.y, this.position.z);
      if (source.normal) {
        this.normal.fromArray(source.normal, i * 3).applyMatrix3(this.draw.normalPalette.get(slot)).normalize();
        normals.setXYZ(i, this.normal.x, this.normal.y, this.normal.z);
      }
    }
    positions.needsUpdate = true;
    if (source.normal) normals.needsUpdate = true;
    else geometry.computeVertexNormals();
    geometry.computeBoundingBox(); geometry.computeBoundingSphere();
    this.version++;
  }
}
