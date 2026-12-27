import {shadow, min} from 'three/tsl';
import {Frustum, Matrix4, Sphere, Vector3, RedFormat} from 'three/webgpu';

// The filter and normal bias reach about two shadow texels (0.8 world units each)
// past a caster's own outline. Keep a wider margin.
const REACH_MARGIN = 16;

// A shadow map's render target also has a colour texture, which only coloured
// (transmitted) shadows read; this renderer does not enable them. WebGPU needs
// it at the map's size, so keep it at one byte per texel instead of four, and
// its pass discards it instead of storing it (discardColor, world-renderer.mjs).
// The depth texture, which the filter samples, is unchanged.
function slimColor(node) {
  const setup = node.setupRenderTarget;
  node.setupRenderTarget = function (shadow, builder) {
    const target = setup.call(this, shadow, builder);
    target.shadowMap.texture.format = RedFormat;
    target.shadowMap.discardColor = true;
    return target;
  };
  return node;
}

// Layer 0 remains the visible world. Each caster also belongs to exactly one
// shadow layer. Both maps use the same sun and projection, so their union does
// not add another light or darken overlapping shadows twice.
export class WorldShadows {
  constructor(sun, {dynamicMapSize = null} = {}) {
    this.sun = sun;
    this.dynamicMapSize = dynamicMapSize;
    this.dynamic = null;
    this.nodes = [];
    this.casters = 0;
    this.movers = [];
    this.tracked = [];
    this.drawn = 0;
    this.requests = 0;
    this.parked = false;
    this.floor = 0;
    this.direction = new Vector3();
    this.frustum = new Frustum();
    this.viewProjection = new Matrix4();
    this.sphere = new Sphere();
    this.end = new Vector3();
    sun.shadow.camera.layers.set(1);
  }
  // revision(): a number that changes whenever the caster's shadow can change
  // (pose, animated texture or UV matrix, deformation). Casters without one,
  // such as doors, invalidate the moving map themselves.
  add(mesh, moving = false, revision = null) {
    if (!mesh.castShadow) return;
    mesh.layers.enable(moving ? 2 : 1);
    if (!moving) return;
    this.casters++;
    const mover = {mesh, revision, seen: revision?.(), pending: false, drawn: true};
    this.movers.push(mover);
    if (revision) this.tracked.push(mover);
  }
  // floor: the lowest point of the scene. No shadow falls below it.
  prepare(floor = 0) {
    this.floor = floor;
    this.direction.subVectors(this.sun.target.position, this.sun.position).normalize();
    if (!this.casters) {
      this.nodes = [slimColor(shadow(this.sun))];
      this.sun.shadow.shadowNode = this.nodes[0];
      return;
    }
    this.dynamic = this.sun.shadow.clone();
    if (Number.isFinite(this.dynamicMapSize) && this.dynamicMapSize > 0) {
      this.dynamic.mapSize.set(this.dynamicMapSize, this.dynamicMapSize);
      if (this.dynamicMapSize < this.sun.shadow.mapSize.x) {
        this.dynamic.normalBias = this.sun.shadow.normalBias * (this.sun.shadow.mapSize.x / this.dynamicMapSize);
      }
    }
    this.dynamic.camera.layers.set(2);
    this.dynamic.autoUpdate = false;
    this.dynamic.needsUpdate = true;
    this.nodes = [slimColor(shadow(this.sun)), slimColor(shadow(this.sun, this.dynamic))];
    this.sun.shadow.shadowNode = min(...this.nodes);
  }
  park() {
    if (this.parked) return;
    // Keep texture identities and compiled bindings, release large inactive
    // targets. On wake, ShadowNode restores the declared 4096 dimensions.
    for (const map of [this.sun.shadow.map, this.dynamic?.map]) map?.setSize(1, 1);
    this.parked = true;
  }
  wake() {
    // the declared sizes at once (not at the first shadow render): fixed scenery binds the maps at its one full refresh
    // after a scene change (world-renderer.mjs staticEpoch), so the textures must be final before that frame
    if (this.parked) for (const [shadow, map] of [[this.sun.shadow, this.sun.shadow.map], [this.dynamic, this.dynamic?.map]]) map?.setSize(shadow.mapSize.x, shadow.mapSize.y);
    this.parked = false;
    this.sun.shadow.needsUpdate = true;
    this.invalidate();
  }
  invalidate() {
    if (!this.dynamic) return;
    if (!this.dynamic.needsUpdate) this.requests++;
    this.dynamic.needsUpdate = true;
  }
  // Whether the caster or its shadow can reach the view: the caster's sphere
  // (plus the margin) swept along the sun down to the scene floor, a capsule,
  // is outside the view when both ends are farther than its radius behind one
  // plane. (One sphere around the whole sweep took in casters far out of view,
  // such as boats rocking on every frame.)
  reaches(mesh) {
    const bounds = mesh.isInstancedMesh ? mesh.boundingSphere : mesh.geometry.boundingSphere;
    if (!bounds) return true;
    const sphere = this.sphere.copy(bounds).applyMatrix4(mesh.matrixWorld), start = sphere.center, radius = sphere.radius + REACH_MARGIN;
    const length = Math.max(0, (start.y + sphere.radius - this.floor) / Math.max(1e-3, -this.direction.y));
    const end = this.end.copy(start).addScaledVector(this.direction, length);
    for (const plane of this.frustum.planes) if (plane.distanceToPoint(start) < -radius && plane.distanceToPoint(end) < -radius) return false;
    return true;
  }
  // Only casters whose shadow can reach the camera's view change a visible
  // pixel. The moving-caster map holds those casters and is redrawn when one
  // of them changed or when another caster comes within reach of the view.
  // A caster that changes out of reach stays pending; the redraw takes every
  // current pose. Casters left out keep their layer 0 and stay visible.
  update(camera) {
    if (!this.dynamic) return;
    for (const caster of this.tracked) {
      const revision = caster.revision();
      if (revision !== caster.seen) { caster.seen = revision; caster.pending = true; }
    }
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.viewProjection, camera.coordinateSystem);
    let redraw = this.dynamic.needsUpdate;
    for (const caster of this.movers) {
      caster.reaches = this.reaches(caster.mesh);
      if (caster.reaches && (caster.pending || !caster.drawn)) redraw = true;
    }
    if (!redraw) return;
    this.invalidate();
    this.drawn = 0;
    for (const caster of this.movers) {
      caster.drawn = caster.reaches;
      caster.pending = false;
      // (a caster the lean pass draws, leanShadow, keeps its shadow layer off: lean-batches.mjs)
      if (caster.drawn) { if (!caster.mesh.leanShadow) caster.mesh.layers.enable(2); this.drawn++; } else caster.mesh.layers.disable(2);
    }
  }
  stats() {
    const maps = [this.sun.shadow, this.dynamic].filter(Boolean);
    return {parked: this.parked, dynamicCasters: this.casters, trackedCasters: this.tracked.length, drawnCasters: this.drawn, dynamicRequests: this.requests,
      maps: maps.map(s => ({width: s.mapSize.x, height: s.mapSize.y,
        allocated: !!s.map && !this.parked, depthBitsLogical: 32, colorBits: 8})),
      // R8 colour (slimColor) plus a four-byte logical depth texel. WebGPU uses
      // depth24plus; its physical layout, alignment, and driver allocations are not known.
      bytesLogical: maps.reduce((bytes, s) => bytes + (s.map && !this.parked ? s.mapSize.x * s.mapSize.y * 5 : 0), 0)};
  }
  dispose() {
    // A map that never drew (a preparation that failed before wake) has no render-target listener in Three: material
    // bindings made its textures, and only their own dispose releases them (two 4096 x 4096 depth textures on the
    // shared field renderer). Three ignores a second release of a drawn map's textures.
    for (const map of [this.sun.shadow.map, this.dynamic?.map]) { map?.depthTexture?.dispose(); map?.texture?.dispose(); }
    for (const node of this.nodes) node.dispose();
    this.nodes.length = 0;
    this.dynamic?.dispose();
  }
}
