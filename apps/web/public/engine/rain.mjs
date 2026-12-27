import {InstancedMesh, PlaneGeometry, MeshBasicNodeMaterial, DoubleSide, Matrix4, Vector3} from 'three/webgpu';

const COUNT = 256, WIDTH = 1200, DEPTH = 900, HEIGHT = 400;
const hash = n => {const value = Math.sin(n * 12.9898) * 43758.5453;return value - Math.floor(value);};

// Rain belongs to the scene depth buffer. It follows the visible field, but
// each drop has a fixed phase so camera motion does not restart its fall.
export class RainField {
  constructor(scene, fog = null) {
    this.geometry = new PlaneGeometry(1.25, 12);
    this.material = new MeshBasicNodeMaterial({color: 0xd9f4ff, transparent: true,
      opacity: 0.48, side: DoubleSide, depthWrite: false});
    fog?.attach(this.material, false);
    this.mesh = new InstancedMesh(this.geometry, this.material, COUNT);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = 4;
    this.scene = scene;
    scene.add(this.mesh);
    this.position = new Vector3();
    this.forward = new Vector3();
    this.centre = new Vector3();
    this.matrix = new Matrix4();
    this.scale = new Vector3(1, 1, 1);
    this.seeds = Array.from({length: COUNT}, (_, i) => [hash(i * 3 + 1), hash(i * 3 + 2), hash(i * 3 + 3)]);
    this.motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    this.reduced = this.motion?.matches ?? false;
    this.onMotionChange = event => {this.reduced = event.matches;};
    this.motion?.addEventListener?.('change', this.onMotionChange);
  }
  update(frame, camera) {
    this.forward.set(0, 0, -1).applyQuaternion(camera.quaternion);
    const distance = Math.min(2000, Math.max(0, (camera.position.y - 64) / Math.max(0.2, -this.forward.y)));
    this.centre.copy(camera.position).addScaledVector(this.forward, distance);
    for (let i = 0; i < COUNT; i++) {
      const [x, z, phase] = this.seeds[i];
      const fall = this.reduced ? phase * HEIGHT : (phase * HEIGHT - frame * 8 % HEIGHT + HEIGHT) % HEIGHT;
      this.position.set(this.centre.x + (x - 0.5) * WIDTH, fall, this.centre.z + (z - 0.5) * DEPTH);
      this.matrix.compose(this.position, camera.quaternion, this.scale);
      this.mesh.setMatrixAt(i, this.matrix);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }
  dispose() {
    this.motion?.removeEventListener?.('change', this.onMotionChange);
    this.scene.remove(this.mesh);
    this.mesh.dispose?.();
    this.geometry.dispose();
    this.material.dispose();
  }
}
