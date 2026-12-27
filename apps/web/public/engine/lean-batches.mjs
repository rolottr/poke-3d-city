import {Frustum, Matrix4, Object3D, Vector3, Vector4} from 'three/webgpu';

// Phase 1 of the world renderer rewrite (docs/plans/world-renderer-rewrite.md): the fixed batches are drawn by the
// world renderer's own pass, among Three's opaque objects in Three's order, with the WGSL Three generates for them. Each
// batch is one draw: its parts' vertices copied in one vertex set, each vertex with its part's draw number (in place
// of the instance index Three's shader reads), and an index list that orders the parts front to back, written again
// when the camera turns. Each frame it writes the camera, fog and tint values (the other render values are constants
// of the scene, copied from Three's buffer once), and render bundles replay the draws: no work per part on the main
// thread, and one GPU command per batch. Three draws the batches only into the shadow maps. WebGPU only; otherwise,
// and while the world's leanBatches flag is false, Three draws them.
// Phase 2: the other fixed scenery (shadow decals, glass, tree cards, props, animated water, flowers and flags),
// drawn with Three's own pipelines from bundles: opaque objects among Three's opaque objects with the batches,
// transparent ones among Three's transparent objects, each in Three's order. An animated object's values come from
// Three's own update of it when its animation changes.
// Phase 3: the moving casters drawn into the moving-caster shadow map from bundles, at the start of that map's pass
// (world-shadows.mjs keeps a taken caster's shadow layer off and still decides which casters reach the view).

// The batches' cull: each entry of a batch's index list (its parts front to back) is the vertex again when the part's
// world sphere is in view, else the batch's first vertex, so the part's triangles collapse and take no vertex work.
// The parts in view are drawn as before, in the same order, with the same single draw per batch.
const CULL = /* wgsl */`
struct Planes { plane: array<vec4f, 6> };
struct Batch { count: u32, dummy: u32 };
@group(0) @binding(0) var<uniform> planes: Planes;
@group(0) @binding(1) var<uniform> batch: Batch;
@group(0) @binding(2) var<storage, read> spheres: array<vec4f>;
@group(0) @binding(3) var<storage, read> partOf: array<u32>;
@group(0) @binding(4) var<storage, read> sorted: array<u32>;
@group(0) @binding(5) var<storage, read_write> index: array<u32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u) {
  let j = id.x;
  if (j >= batch.count) { return; }
  let v = sorted[j];
  let s = spheres[partOf[v]];
  var visible = true;
  for (var k = 0; k < 6; k++) { let p = planes.plane[k]; if (dot(p.xyz, s.xyz) + p.w < -s.w) { visible = false; } }
  index[j] = select(batch.dummy, v, visible);
}`;
// A part culled though just inside the view would lose pixels; one drawn though just outside changes none. The GPU
// tests in 32-bit floats, so every sphere grows by this share of its radius plus one world unit.
const MARGIN = 1.001;

const _matrix = new Matrix4(), _forward = new Vector3(), _depth = new Vector4(), _frustum = new Frustum(), _planes = new Float32Array(24);

// Three's order for transparent objects (RenderList's reversePainterSortStable): group, render order, far to near, id
const threeOrder = (a, b) => a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || b.z - a.z || a.id - b.id;
// and for opaque objects (painterSortStable): near to far
const opaqueOrder = (a, b) => a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || a.z - b.z || a.id - b.id;
const before = (a, b) => threeOrder(a, b) < 0;
// A uniform node's value written as Three's uniform group writes it, into the views f, u, i of a buffer copy; null
// for a uniform with an update of Three's own. Only for nodes known to hold one value for every user (the inner
// uniform of a shared reference node holds the last object's value).
function writerOf(uniform, f, u, i) {
  const node = uniform.nodeUniform?.node, at = uniform.offset;
  if (!node?.isUniformNode || node.updateType !== 'none') return null;
  if (uniform.isNumberUniform) { const type = uniform.getType(), a = type === 'uint' || type === 'bool' ? u : type === 'int' ? i : f; return () => { a[at] = node.value; }; }
  if (uniform.isVector2Uniform) return () => { const v = node.value; f[at] = v.x; f[at + 1] = v.y; };
  if (uniform.isVector3Uniform) return () => { const v = node.value; f[at] = v.x; f[at + 1] = v.y; f[at + 2] = v.z; };
  if (uniform.isVector4Uniform) return () => { const v = node.value; f[at] = v.x; f[at + 1] = v.y; f[at + 2] = v.z; f[at + 3] = v.w; };
  if (uniform.isColorUniform) return () => { const v = node.value; f[at] = v.r; f[at + 1] = v.g; f[at + 2] = v.b; };
  if (uniform.isMatrix3Uniform) return () => { const e = node.value.elements; for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) f[at + c * 4 + r] = e[c * 3 + r]; };
  if (uniform.isMatrix4Uniform) return () => f.set(node.value.elements, at);
  return null;
}
// as Three's projection of the scene sees it: the object, its material and every parent visible
// (and still in the scene: a removed actor keeps its object)
const shown = (object, root) => { if (!object.material.visible) return false; let o = object; for (; o.parent; o = o.parent) if (!o.visible) return false; return o === root && o.visible; };
// an item's own uniform buffer copies, freed (the render group copies and the fog table are the scene's)
const freeCopies = entries => { for (const e of entries.flat()) if (e.kind === 'buffer') e.buffer.destroy(); };
const formatOf = (utils, context) => `${utils.getCurrentColorFormat(context)}|${utils.getCurrentDepthStencilFormat(context)}|${utils.getSampleCountRenderContext(context)}`;
const readyPipeline = (backend, renderObject) => {
  const pipeline = renderObject?.pipeline ? backend.get(renderObject.pipeline)?.pipeline : null;
  return (typeof GPURenderPipeline !== 'undefined' ? pipeline instanceof GPURenderPipeline : Boolean(pipeline)) ? pipeline : null;
};

export class LeanBatches {
  constructor(world) {
    this.world = world; this.backend = world.renderer.backend; this.device = this.backend.device;
    this.scenes = new WeakMap(); this.scene = null; this.enabled = true; this.statics = true; this.casters = true; this.ids = new WeakMap(); this.nextId = 0; this.nextKey = 0; // (a bundle row's key: one per object taken)
    this.stats = {batches: 0, parts: 0, vertices: 0, captured: 0, statics: 0, animated: 0, casters: 0, skipped: []};
    this.cull = true; this.planes = this.device.createBuffer({size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    this.cullPipeline = this.device.createComputePipeline({layout: 'auto', compute: {module: this.device.createShaderModule({code: CULL}), entryPoint: 'main'}});
  }
  static supported(backend) { return !!backend.isWebGPUBackend && !!backend.device; }

  // Before Three renders the frame: the scene's lean state, the per-frame values and the cull.
  beforeRender(scene, camera) {
    this.stats.bundleDraws = {main: 0, shadow: 0};
    const state = this.enabled ? this.stateOf(scene) : null;
    if (this.scene && this.scene !== state) this.release(this.scene);
    this.scene = state;
    if (!state) return;
    for (const batch of state.pending) this.take(state, batch);
    if (!this.statics && state.statics.length) this.releaseStatics(state);
    if (!this.casters && state.casters.length) this.releaseCasters(state);
    for (const fixed of state.staticPending) this.takeStatic(state, fixed);
    for (const caster of state.casterPending) this.takeCaster(state, caster);
    state.pending.length = 0; state.staticPending.length = 0; state.casterPending.length = 0; state.staticsDrawn = false; state.opaqueDrawn = false;
    if (!state.batches.length && !state.statics.length && !state.casters.length) return;
    if (++state.frames % 30 === 0) this.prune(state);
    // Three's GPU textures, each once: Three makes them again (shadow maps parked and woken) only in its own pass, and
    // refreshes a binding only while it draws with it. A texture made again: new bind groups and bundles (the old one
    // is destroyed). Readiness (every texture and sampler there) is set again then, when items come or go, and every
    // 15th frame while one waits; a batch or static not ready goes back to Three until Three has drawn it (a batch
    // out of view can wait long). A sampler is not destroyed: a bundle that holds one stays valid.
    // (a probe seen for the first time, such as an animation's next image, only sets readiness)
    const backend = this.backend;
    let changed = state.probesDirty, renewed = false;
    if (changed) this.probesOf(state, [...state.batches, ...state.statics, ...state.casters]);
    for (const probe of state.probeList) {
      const gpu = backend.get(probe.key).texture;
      if (gpu !== probe.gpu) { if (probe.gpu !== undefined) renewed = true; probe.gpu = gpu; changed = true; }
    }
    if (renewed) state.version++;
    if (changed || (state.waiting && ++state.waitFrames % 15 === 0)) {
      state.waiting = 0;
      for (const list of [state.batches, state.statics, state.casters]) for (const item of list) {
        const ready = item.probes.every(probe => probe.gpu) && item.samplers.every(e => backend.get(e.binding).sampler);
        if (!ready) state.waiting++;
        if (ready === item.ready) continue;
        item.ready = ready; state.receivers = null;
        if (item.mover) { // a caster: the shadow layer back to world-shadows.mjs while it is not ready
          item.object.leanShadow = ready;
          if (ready) item.object.layers.disable(2); else if (item.mover.drawn) item.object.layers.enable(2);
          continue;
        }
        ready ? item.object.layers.disable(0) : item.object.layers.enable(0);
        // (a batch ready again is culled again: its index list holds the cull of when it was last ready)
        if (item.mesh) { state.version++; item.culled = false; }
      }
    }
    // the camera as Three will draw with it: world-camera.mjs sets its matrices from the native camera (no update here)
    const device = this.device;
    for (const layout of state.layouts.list || []) {
      for (const field of layout.fields) field.write(layout, camera);
      device.queue.writeBuffer(layout.buffer, 0, layout.bytes);
    }
    for (const table of state.tableList) table.write();
    // Sort before culling: writing the full index list after the compute pass
    // would undo that frame's cull on every camera turn.
    _forward.set(0, 0, -1).transformDirection(camera.matrixWorld);
    const direction = `${_forward.x.toFixed(3)},${_forward.y.toFixed(3)},${_forward.z.toFixed(3)}`;
    for (const batch of state.batches) if (batch.ready) this.orderParts(batch, _forward, direction);
    this.cullBatches(state, camera);
  }
  // the cull, when the view's planes change or a batch's order is written again (standing still: none)
  cullBatches(state, camera) {
    if (!this.cull) {
      for (const batch of state.batches) if (batch.culled) {
        this.device.queue.writeBuffer(batch.index, 0, batch.indices);
        batch.culled = false;
      }
      return;
    }
    _matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_matrix, camera.coordinateSystem, camera.reversedDepth);
    let moved = false;
    _frustum.planes.forEach((p, k) => { const v = [p.normal.x, p.normal.y, p.normal.z, p.constant]; for (let c = 0; c < 4; c++) if (_planes[k * 4 + c] !== Math.fround(v[c])) { moved = true; _planes[k * 4 + c] = v[c]; } });
    // (the planes go to the GPU whenever they change, even with no batch to cull now: the copy here is what it holds)
    const device = this.device;
    if (moved) device.queue.writeBuffer(this.planes, 0, _planes);
    const due = state.batches.filter(batch => batch.ready && batch.indexKey && (moved || !batch.culled));
    if (!due.length) return;
    const encoder = device.createCommandEncoder({label: 'lean batches cull'}), pass = encoder.beginComputePass();
    pass.setPipeline(this.cullPipeline);
    for (const batch of due) { pass.setBindGroup(0, batch.cullGroup); pass.dispatchWorkgroups(Math.ceil(batch.total / 256)); batch.culled = true; }
    pass.end();
    device.queue.submit([encoder.finish()]);
  }
  // each item's textures and samplers, one probe per texture or sampler binding for the whole scene
  probesOf(state, items) {
    const used = new Set();
    for (const item of items) { this.itemProbes(state, item); for (const probe of item.probes) used.add(probe); }
    state.probeList = [...used]; state.probesDirty = false;
  }
  itemProbes(state, item) {
    item.probes = []; item.samplers = [];
    for (const e of item.entries.flat()) {
      if (e.kind === 'sampler') { item.samplers.push(e); continue; }
      if (e.kind !== 'texture') continue;
      let probe = state.probes.get(e.texture);
      if (!probe) state.probes.set(e.texture, probe = {key: e.texture, gpu: undefined});
      item.probes.push(probe);
    }
  }

  // At the start of Three's main pass (world-renderer.mjs wraps the backend's beginRender).
  encode(renderContext) {
    const state = this.scene;
    if (!state) return;
    // Three runs an object's before-draw nodes when it draws it (the shadow maps: once per render, from the first lit
    // object): the lean pass's items run theirs here, in case Three draws none of them
    for (const renderObject of state.receivers ||= this.receiversOf(state)) this.world.renderer._nodes.updateBefore(renderObject);
    // animated statics: Three's own update of their values when the animation changed (inside Three's render); actors
    // and moving scenery: Three's update of them when they changed
    for (const item of state.statics) {
      if (!item.ready) continue;
      if (item.kind !== 'fixed') {
        const change = item.kind === 'actor' ? item.object.userData.staticVersion : this.placement(item) + (item.deformation?.version || 0) * 4096;
        if (change !== item.changeSeen) {
          this.update(state, item, true); item.changeSeen = change;
          const c = item.object.geometry.boundingSphere.center; item.center.set(c.x, c.y, c.z, 1).applyMatrix4(item.object.matrixWorld);
          if (item.animation) item.animationVersion = item.animation.version;
          continue;
        }
      }
      if (item.animation && item.animation.version !== item.animationVersion) this.refresh(state, item);
    }
  }
  // one render object for each set of before-draw nodes among the ready items
  receiversOf(state) {
    const seen = new Set(), receivers = [];
    for (const item of [...state.batches, ...state.statics]) {
      if (!item.ready) continue;
      for (const renderObject of item.draws ? item.draws.map(d => d.renderObject) : [item.renderObject]) {
        const nodes = renderObject.getNodeBuilderState().updateBeforeNodes;
        if (nodes.some(node => !seen.has(node))) { for (const node of nodes) seen.add(node); receivers.push(renderObject); }
      }
    }
    return receivers;
  }

  stateOf(scene) {
    if (!scene?.batches?.meshes.length) return null;
    let state = this.scenes.get(scene);
    if (!state) {
      state = {scene, batches: [], pending: [], layouts: new Map(), tables: new Map(), tableList: [], version: 0, passFormat: '', receivers: null, probes: new Map(), probeList: [], probesDirty: true, waiting: 0, waitFrames: 0, frames: 0,
        statics: [], staticPending: [], staticCapture: new Map(), staticFormat: '', staticsDrawn: false, runBundles: new Map(), runVersion: -1, sharedGroups: new Map(),
        casters: [], casterPending: [], casterFormat: '', shadowLayouts: new Map()};
      this.scenes.set(scene, state);
    }
    return state;
  }

  // The batch render objects of the main camera, from Three's first frames of a scene (world-renderer.mjs hooks
  // the renderer's render object lookup while a batch is not yet taken).
  captured(scene, mesh, renderObject) {
    const state = this.scenes.get(scene);
    if (!state || mesh.lean || mesh.leanSkipped || state.pending.some(p => p.mesh === mesh) || !renderObject.pipeline?.fragmentProgram) return;
    state.pending.push({mesh, renderObject}); this.stats.captured++;
  }
  wants(scene, mesh) { return this.enabled && this.scene?.scene === scene && !mesh.lean; }

  take(state, {mesh, renderObject}) {
    const device = this.device, backend = this.backend, groups = renderObject.getBindings(), fragmentCode = renderObject.pipeline.fragmentProgram.code;
    let vertexCode = renderObject.pipeline.vertexProgram.code;
    const attributes = [...vertexCode.slice(vertexCode.indexOf('@vertex')).matchAll(/@location\(\s*(\d+)\s*\)\s*(\w+)\s*:\s*([\w<>]+)/g)]
      .map(([, location, name, type]) => ({location: Number(location), name, type}));
    // the part's draw number from a vertex attribute instead of the instance index (Three's shader then reads the
    // part's matrix through the draw-to-part map as before)
    const partLocation = Math.max(-1, ...attributes.map(a => a.location)) + 1, instance = /@builtin\(\s*instance_index\s*\)\s*(\w+)\s*:\s*u32/;
    if (!instance.test(vertexCode) || mesh.geometry.index) return this.skip(mesh, 'shader');
    vertexCode = vertexCode.replace(instance, `@location( ${partLocation} ) $1 : u32`);
    // the parts in draw order (draw k is part k), each part's vertices once per part
    const info = mesh._instanceInfo, count = info.length, first = new Uint32Array(count), size = new Uint32Array(count), parts = [];
    let total = 0;
    for (let i = 0; i < count; i++) {
      if (!info[i].visible || !info[i].active) continue;
      const g = mesh._geometryInfo[info[i].geometryIndex];
      first[i] = total; size[i] = g.count; total += g.count; parts.push(i);
    }
    const formats = {'f32': 'float32', 'vec2<f32>': 'float32x2', 'vec3<f32>': 'float32x3', 'vec4<f32>': 'float32x4'};
    const odd = attributes.find(a => { const attribute = mesh.geometry.getAttribute(a.name);
      return !attribute || !formats[a.type] || attribute.isInterleavedBufferAttribute || !(attribute.array instanceof Float32Array); });
    if (odd) return this.skip(mesh, `attribute ${odd.name}`);
    const upload = (array, usage) => { const b = device.createBuffer({size: Math.max(16, array.byteLength), usage: usage | GPUBufferUsage.COPY_DST}); device.queue.writeBuffer(b, 0, array); return b; };
    const vertex = [];
    for (const a of attributes) {
      const attribute = mesh.geometry.getAttribute(a.name), n = attribute.itemSize, source = attribute.array, data = new Float32Array(total * n);
      for (const i of parts) { const g = mesh._geometryInfo[info[i].geometryIndex]; data.set(source.subarray(g.start * n, (g.start + g.count) * n), first[i] * n); }
      vertex.push({buffer: upload(data, GPUBufferUsage.VERTEX), layout: {arrayStride: n * 4, attributes: [{shaderLocation: a.location, offset: 0, format: formats[a.type]}]}});
    }
    const ids = new Uint32Array(total);
    for (const i of parts) ids.fill(i, first[i], first[i] + size[i]);
    const partOf = upload(ids, GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE);
    vertex.push({buffer: partOf, layout: {arrayStride: 4, attributes: [{shaderLocation: partLocation, offset: 0, format: 'uint32'}]}});
    const index = device.createBuffer({size: Math.max(16, total * 4), usage: GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
    // the cull's inputs: the index list in front-to-back order, the parts' world spheres (kept from build), the count
    const sorted = device.createBuffer({size: Math.max(16, total * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
    const w = mesh.worldSpheres, spheres = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) spheres.set([w[i * 4], w[i * 4 + 1], w[i * 4 + 2], w[i * 4 + 3] * MARGIN + 1], i * 4);
    const sphereBuffer = upload(spheres, GPUBufferUsage.STORAGE), params = upload(new Uint32Array([total, parts.length ? first[parts[0]] : 0, 0, 0]), GPUBufferUsage.UNIFORM);
    const cullGroup = device.createBindGroup({layout: this.cullPipeline.getBindGroupLayout(0), entries: [{binding: 0, resource: {buffer: this.planes}}, {binding: 1, resource: {buffer: params}},
      {binding: 2, resource: {buffer: sphereBuffer}}, {binding: 3, resource: {buffer: partOf}}, {binding: 4, resource: {buffer: sorted}}, {binding: 5, resource: {buffer: index}}]});
    const image = mesh._indirectTexture.image, map = new Uint32Array(image.width * image.height);
    for (let i = 0; i < count; i++) map[i] = i;
    const indirect = device.createTexture({size: [image.width, image.height], format: 'r32uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST});
    device.queue.writeTexture({texture: indirect}, map, {bytesPerRow: image.width * 4}, [image.width, image.height]);
    const entries = this.entriesOf(state, groups, binding => binding.texture === mesh._indirectTexture ? indirect.createView() : null);
    const keep = [...vertex.map(v => v.buffer), index, indirect, sorted, sphereBuffer, params];
    const oddBinding = entries.flat().find(e => e.kind === 'unknown' || (e.kind === 'sampler' && !backend.get(e.binding).sampler));
    if (oddBinding) { for (const k of keep) k.destroy(); freeCopies(entries); return this.skip(mesh, `binding ${oddBinding.kind} ${oddBinding.index}`); }
    // Three's sort keys for the batch among its opaque objects (as for a static, below)
    let group = mesh; while (group && !group.isGroup) group = group.parent;
    const batch = {mesh, object: mesh, renderObject, ready: false, vertexCode, fragmentCode, vertex, entries, parts, first, size, total, index, indexKey: '',
      sorted, cullGroup, culled: false, keep, cullMode: renderObject.material.side === 2 ? 'none' : renderObject.material.side === 1 ? 'front' : 'back', pipelines: new Map(),
      groups: null, groupsKey: '', sphere: null, center: new Vector4(), transparent: false, groupOrder: group ? group.renderOrder : 0, renderOrder: mesh.renderOrder, id: mesh.id,
      key: `b${this.nextKey++}`, image: '', z: 0,
      depths: new Float64Array(parts.length), order: Uint32Array.from(parts.keys()),
      lastOrder: new Uint32Array(parts.length).fill(0xffffffff), indices: new Uint32Array(total)};
    state.batches.push(batch); state.version++; state.probesDirty = true; state.receivers = null;
    mesh.lean = true; // Three draws it into the shadow maps only (beforeRender hides it from the main pass when ready)
    this.stats.batches = state.batches.length; this.stats.parts += parts.length; this.stats.vertices = (this.stats.vertices || 0) + total;
  }
  // the batch's index list with its parts front to back along the camera's forward direction (Three's order of
  // the parts' world sphere centres, ties by draw number)
  orderParts(batch, forward, key) {
    if (batch.indexKey === key) return;
    const w = batch.mesh.worldSpheres, parts = batch.parts, z = batch.depths, order = batch.order;
    for (let k = 0; k < parts.length; k++) { const i = parts[k] * 4; z[k] = w[i] * forward.x + w[i + 1] * forward.y + w[i + 2] * forward.z; }
    order.sort((a, b) => z[a] - z[b] || parts[a] - parts[b]);
    batch.indexKey = key;
    if (order.every((value, i) => value === batch.lastOrder[i])) return;
    batch.lastOrder.set(order);
    const indices = batch.indices;
    let at = 0;
    for (const k of order) { const i = parts[k], from = batch.first[i], n = batch.size[i]; for (let v = 0; v < n; v++) indices[at++] = from + v; }
    this.device.queue.writeBuffer(batch.sorted, 0, indices);
    // The compute pass writes the culled index in this frame. Only the
    // unculled diagnostic path needs a second CPU upload.
    if (!this.cull) this.device.queue.writeBuffer(batch.index, 0, indices);
    batch.culled = false;
  }

  // The bindings, group by group: Three's samplers and textures, own copies of its uniform buffers (the render group's
  // with the per-frame fields, the fog table, the object group's and other uniform arrays as they are).
  entriesOf(state, groups, ownView, layouts = state.layouts) {
    const device = this.device, copy = binding => { const b = device.createBuffer({size: binding.buffer.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
      device.queue.writeBuffer(b, 0, binding.buffer); return b; };
    // (a uniform group's copy keeps its bytes and the writers of its plain values, for an animated object)
    const mirror = binding => ({bytes: binding.buffer.slice()});
    return groups.map(group => group.bindings.map((binding, index) => {
      if (binding.isNodeUniformsGroup && group.name === 'render') return {index, kind: 'render', layout: this.layoutOf(state, binding, layouts), binding};
      if (binding.isNodeUniformsGroup) return {index, kind: 'buffer', buffer: copy(binding), binding, ...mirror(binding)};
      const density = this.world.fog.density;
      if (binding.isUniformBuffer || binding.isNodeUniformBuffer) return group.name === 'render' && (binding.nodeUniform === density || binding.nodeUniform?.node === density)
        ? {index, kind: 'table', table: this.tableOf(state, binding)} : {index, kind: 'buffer', buffer: copy(binding), binding};
      // (Three's sampled textures are samplers too: the texture test comes first)
      if (binding.isSampledTexture) { const view = ownView?.(binding); return view ? {index, kind: 'view', view}
        : {index, kind: 'texture', binding, texture: binding.texture, dimension: binding.texture.isArrayTexture || binding.texture.isDataArrayTexture ? '2d-array' : undefined}; }
      if (binding.isSampler) return {index, kind: 'sampler', binding};
      return {index, kind: 'unknown'};
    }));
  }
  resourceOf(e) {
    const backend = this.backend;
    return e.kind === 'render' ? {buffer: e.layout.buffer} : e.kind === 'buffer' ? {buffer: e.buffer} : e.kind === 'table' ? {buffer: e.table.buffer}
      : e.kind === 'sampler' ? backend.get(e.binding).sampler : e.kind === 'view' ? e.view
      : backend.get(e.texture).texture.createView(e.texture.isDepthTexture ? {aspect: 'depth-only'} : {dimension: e.dimension});
  }

  // Phase 2: a fixed object's render objects of the main camera (not a batch, an actor or an object with its own
  // onBeforeRender). Three draws a transparent double-sided one twice, back faces then front faces
  // (Renderer.renderObject); transmission is left to Three. A bundle sets no blend constant or stencil reference.
  wantsStatic(scene, object) {
    const m = object.material;
    return this.enabled && this.statics && this.scene?.scene === scene && !object.lean && !object.leanSkipped && (object.static === true || this.movingOf(scene).has(object))
      && !object.isBatchedMesh && m && !Array.isArray(m) && !object.geometry.indirect && object.onBeforeRender === Object3D.prototype.onBeforeRender
      && !(m.transmission > 0) && !m.transmissionNode && !m.backdropNode && !m.stencilWrite
      && !(m.blending === 5 && [m.blendSrc, m.blendDst, m.blendSrcAlpha, m.blendDstAlpha].some(f => f >= 211 && f <= 214)); // (constant factors)
  }
  // the scene's moving scenery (world-scene.mjs): parts moved by a rig, deformed parts and door leaves, each with its
  // deformation if it has one
  movingOf(scene) {
    if (scene.leanMoving) return scene.leanMoving;
    const moving = scene.leanMoving = new Map();
    for (const {mesh} of scene.moving || []) moving.set(mesh, null);
    for (const {mesh, deformation} of scene.deforming || []) moving.set(mesh, deformation);
    for (const {mesh} of scene.officeDoor?.leaves || []) moving.set(mesh, null);
    for (const door of scene.eventDoors || []) for (const {mesh} of door.items || []) moving.set(mesh, null);
    return moving;
  }
  // (Three sets the material's side for each of the two passes: the back pass, which comes first, marks them)
  capturedStatic(scene, object, passId, renderObject) {
    const state = this.scenes.get(scene);
    if (!state || state.staticPending.some(p => p.object === object)) return;
    let passes = state.staticCapture.get(object);
    if (!passes) state.staticCapture.set(object, passes = {twoSided: false, back: null, front: null});
    const compiled = readyPipeline(this.backend, renderObject) ? renderObject : null;
    if (passId === 'backSide') { passes.twoSided = true; passes.back = compiled; return; }
    passes.front = compiled;
    const twoSided = passes.twoSided;
    if (!passes.front || (twoSided && !passes.back)) return;
    state.staticCapture.delete(object);
    state.staticPending.push({object, renderObjects: twoSided ? [passes.back, passes.front] : [passes.front]});
  }
  takeStatic(state, {object, renderObjects}) {
    const backend = this.backend, draws = [];
    // Three's pipelines belong to the pass format they were made for (staticOrder lets them go when it changes)
    const format = formatOf(backend.utils, renderObjects[0].context);
    if (state.statics.length && state.staticFormat !== format) return;
    const fail = reason => { for (const d of draws) freeCopies(d.entries); this.skip(object, reason); };
    for (const renderObject of renderObjects) {
      const gpuPipeline = readyPipeline(backend, renderObject);
      if (!gpuPipeline) { for (const d of draws) freeCopies(d.entries); return; }
      const groups = renderObject.getBindings(), layouts = groups.map(g => backend.get(g).layout?.layoutGPU);
      const vertex = renderObject.getVertexBuffers().map(a => backend.get(a).buffer);
      const index = renderObject.getIndex(), params = renderObject.getDrawParameters();
      if (layouts.some(l => !l)) return fail('layout');
      if (vertex.some(b => !b) || (index && !backend.get(index).buffer) || !params) return fail('buffers');
      const entries = this.entriesOf(state, groups, null);
      draws.push({renderObject, entries, layouts, vertex, params: {...params}, pipeline: gpuPipeline, groupsByImage: new Map(), groupsVersion: -1,
        index: index && {buffer: backend.get(index).buffer, format: index.array instanceof Uint16Array ? 'uint16' : 'uint32'}});
      const odd = entries.flat().find(e => e.kind === 'unknown' || (e.kind === 'sampler' && !backend.get(e.binding).sampler));
      if (odd) return fail(`binding ${odd.kind} ${odd.index}`);
    }
    state.staticFormat = format;
    // Three's sort keys (RenderList, Renderer._projectObject): the render order of the nearest group, the object's,
    // the depth of its geometry's bounding sphere centre (in the world here, with Three's arithmetic), the id
    const geometry = object.geometry;
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    let group = object; while (group && !group.isGroup) group = group.parent;
    const animation = object.material.userData?.animation || null, moving = this.movingOf(state.scene);
    // an actor counts its changes in userData.staticVersion (world-actors.mjs); moving scenery changes its placement or
    // deformed vertices: on a change, Three's update of it and its sort centre again
    const kind = object.userData.staticVersion !== undefined ? 'actor' : moving.has(object) ? 'moving' : 'fixed';
    state.statics.push({object, draws, entries: draws.flatMap(d => d.entries), center: new Vector4().copy(geometry.boundingSphere.center).applyMatrix4(object.matrixWorld),
      kind, deformation: moving.get(object) || null, changeSeen: undefined,
      transparent: object.material.transparent === true, animation, animationVersion: -1, swaps: !!animation?.images?.length, // (an animated one refreshes at once)
      plain: !!animation && ![animation.clip, ...(animation.events || [])].some(clip => clip.alpha) && this.animationWriters(draws, animation, object.material),
      groupOrder: group ? group.renderOrder : 0, renderOrder: object.renderOrder, id: object.id, key: `s${this.nextKey++}`, z: 0, image: '', ready: false});
    state.version++; state.probesDirty = true; state.receivers = null;
    object.lean = true;
    this.stats.statics = state.statics.length; this.stats.animated = state.statics.filter(item => item.animation).length;
  }
  // Three's own update of an animated object's node values and bindings (as in its full refresh), then the new bytes
  // into the copies, and a new image (an animation frame) into its bind group
  refresh(state, item) {
    if (item.plain) this.plainUpdate(state, item); else this.update(state, item, false);
    item.animationVersion = item.animation.version;
  }
  // the writers of an animation's values (material-animation.mjs: its UV matrix and the material's colour) in the
  // object's uniform copies; true when every copy that holds one has them
  animationWriters(draws, animation, material) {
    for (const d of draws) for (const group of d.entries) for (const e of group) {
      if (e.kind !== 'buffer' || !e.binding.isNodeUniformsGroup) continue;
      const f = new Float32Array(e.bytes.buffer), u = new Uint32Array(e.bytes.buffer), i = new Int32Array(e.bytes.buffer);
      e.writers = e.binding.uniforms.filter(uniform => { const value = uniform.nodeUniform?.node?.value; return value === animation.matrix || value === material.color; })
        .map(uniform => writerOf(uniform, f, u, i));
      if (e.writers.some(w => !w)) return false;
    }
    return true;
  }
  // An animation without opacity changes only its UV matrix, the material's colour and the image: written here as
  // Three writes them, the image from its texture node (Three uploads it if it is new).
  plainUpdate(state, item) {
    const device = this.device;
    let image = false;
    for (const d of item.draws) for (const group of d.entries) for (const e of group) {
      if (e.kind === 'buffer' && e.writers?.length) { for (const write of e.writers) write(); device.queue.writeBuffer(e.buffer, 0, e.bytes); }
      else if (e.kind === 'texture') {
        const texture = e.binding.textureNode?.value;
        if (!texture || texture === e.texture) continue;
        this.world.renderer._textures.updateTexture(texture);
        e.texture = texture; e.dimension = texture.isArrayTexture || texture.isDataArrayTexture ? '2d-array' : undefined; image = true;
      }
    }
    if (image) this.newImage(state, item);
  }
  // an item's new image: the key of its images (its bundle and bind groups are kept per image, as an animation comes
  // back to its images), and its probes (a probe seen for the first time joins the list)
  newImage(state, item) {
    item.image = item.entries.flat().filter(e => e.kind === 'texture').map(e => this.idOf(e.texture)).join('.');
    this.itemProbes(state, item);
    // (a probe the list dropped keeps the texture it saw last: made again since, the next check finds it)
    for (const probe of item.probes) if (!state.probeList.includes(probe)) { if (probe.gpu === undefined) probe.gpu = this.backend.get(probe.key).texture; state.probeList.push(probe); }
  }
  update(state, item, geometry) {
    const renderer = this.world.renderer, device = this.device;
    let image = false;
    for (const d of item.draws) {
      if (geometry) renderer._geometries.updateForRender(d.renderObject);
      renderer._nodes.updateForRender(d.renderObject);
      renderer._bindings.updateForRender(d.renderObject);
      for (const group of d.entries) for (const e of group) {
        if (e.kind === 'buffer') { device.queue.writeBuffer(e.buffer, 0, e.binding.buffer); e.bytes?.set(e.binding.buffer); }
        else if (e.kind === 'texture' && e.binding.texture !== e.texture) {
          e.texture = e.binding.texture; e.dimension = e.texture.isArrayTexture || e.texture.isDataArrayTexture ? '2d-array' : undefined;
          image = true;
        }
      }
    }
    if (image) this.newImage(state, item);
  }
  // Three's transparent objects of the main pass and the statics, merged in Three's order: runs of statics from their
  // bundles, Three's objects through drawThree(items). Without Three's list (none, or two-sided transmission): the
  // statics alone, where the list starts or the pass ends. A bundle leaves no pipeline, bind group or buffer set:
  // Three sets its own again.
  drawTransparents(renderContext, data, list, drawThree) { this.drawMerged(renderContext, data, list, drawThree, true); }
  // Three's opaque objects of the main pass, the batches and the opaque statics, merged the same way in Three's opaque
  // order (an actor's silhouette, drawn with a greater-depth test, must come after every scenery object of render
  // order 0; a surface drawn at the depth of one before it covers it)
  drawOpaque(renderContext, data, list, drawThree) { this.drawMerged(renderContext, data, list, drawThree, false); }
  drawMerged(renderContext, data, list, drawThree, transparent) {
    const order = this.staticOrder(renderContext, transparent), first = transparent ? before : (a, b) => opaqueOrder(a, b) < 0;
    if (!order) { if (list) drawThree(list); return; }
    const state = this.scene, run = [], flush = () => { if (!run.length) return;
      data.currentPass.executeBundles(this.bundlesOf(state, run, renderContext)); this.recordDraws(run, 'main');
      data.currentSets = {attributes: {}, bindingGroups: [], pipeline: null, index: null}; run.length = 0; };
    let i = 0, j = 0;
    if (list) while (j < list.length) {
      const k = j;
      while (i < order.length && first(order[i], list[j])) run.push(order[i++]);
      flush();
      while (j < list.length && !(i < order.length && first(order[i], list[j]))) j++;
      drawThree(k === 0 && j === list.length ? list : list.slice(k, j));
    }
    while (i < order.length) run.push(order[i++]);
    flush();
    if (transparent) state.staticsDrawn = true; else state.opaqueDrawn = true;
  }
  // the ready transparent statics, or the ready opaque statics and batches, sorted for this pass (Three's sort keys:
  // the batch's from its geometry's bounding sphere, the shared buffer before the parts are placed), or null (none, or
  // drawn). A new pass format: new bundles; the statics let go (Three's pipelines belong to the format they were made
  // for; Three draws them again from the next frame).
  staticOrder(renderContext, transparent) {
    const state = this.scene;
    if (!state || (transparent ? state.staticsDrawn : state.opaqueDrawn)) return null;
    const format = formatOf(this.backend.utils, renderContext);
    if (format !== state.passFormat) { state.passFormat = format; state.version++; }
    if (state.statics.length && format !== state.staticFormat) this.releaseStatics(state);
    const camera = renderContext.camera, root = state.scene.scene;
    _matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_matrix, camera.coordinateSystem, camera.reversedDepth);
    const order = state.statics.filter(s => s.transparent === transparent && s.ready && shown(s.object, root)
      && (!s.object.frustumCulled || _frustum.intersectsObject(s.object)));
    if (!transparent) for (const batch of state.batches) {
      if (!batch.ready || !shown(batch.mesh, root)) continue;
      const g = batch.mesh.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      if (batch.sphere !== g.boundingSphere) { batch.sphere = g.boundingSphere; batch.center.copy(g.boundingSphere.center).applyMatrix4(batch.mesh.matrixWorld); }
      order.push(batch);
    }
    for (const s of order) s.z = _depth.copy(s.center).applyMatrix4(_matrix).z;
    return order.length ? order.sort(transparent ? threeOrder : opaqueOrder) : null;
  }
  // The bundles of a run of statics in its order: an object whose animation changes images gets a bundle of its own
  // (made again at each image), the objects between them share one.
  bundlesOf(state, items, renderContext) {
    const bundles = [];
    let from = 0;
    for (let i = 0; i <= items.length; i++) {
      if (i < items.length && !items[i].swaps) continue;
      if (i > from) bundles.push(this.bundleOf(state, items.slice(from, i), renderContext));
      if (i < items.length) { // (kept on the object, not with the rows)
        const item = items[i];
        if (item.bundlesVersion !== state.version || item.bundles.size > 32) { item.bundles = new Map(); item.bundlesVersion = state.version; }
        let bundle = item.bundles.get(item.image);
        if (!bundle) item.bundles.set(item.image, bundle = this.bundleOf(state, [item], renderContext, false));
        bundles.push(bundle);
      }
      from = i + 1;
    }
    return bundles;
  }
  // One bundle for objects in a row, kept for the same row (its objects, their images and the scene's version); it
  // sets a pipeline, bind group or buffer only when it changes, as Three does between its draws.
  bundleOf(state, items, renderContext, keep = true) {
    if (state.runVersion !== state.version || state.runBundles.size > 256) { state.runBundles.clear(); state.sharedGroups.clear(); state.runVersion = state.version; }
    let key = '';
    if (keep) for (const item of items) key += `${item.key}.${item.image},`;
    let bundle = keep && state.runBundles.get(key);
    if (bundle) return bundle;
    const device = this.device, utils = this.backend.utils;
    const encoder = device.createRenderBundleEncoder({colorFormats: [utils.getCurrentColorFormat(renderContext)], depthStencilFormat: utils.getCurrentDepthStencilFormat(renderContext),
      sampleCount: utils.getSampleCountRenderContext(renderContext)});
    let pipeline = null, index = null, groups = [];
    const vertex = [];
    for (const item of items) for (const d of item.draws || [item]) {
      if (d.mesh) { this.drawBatch(encoder, state, d, renderContext); pipeline = null; index = null; vertex.length = 0; continue; }
      if (typeof GPURenderPipeline !== 'undefined' && !(d.pipeline instanceof GPURenderPipeline)) continue;
      if (d.pipeline !== pipeline) { encoder.setPipeline(d.pipeline); pipeline = d.pipeline; groups = []; }
      this.bindGroupsOf(state, item, d).forEach((group, g) => { if (groups[g] !== group) { encoder.setBindGroup(g, group); groups[g] = group; } });
      d.vertex.forEach((buffer, k) => { if (vertex[k] !== buffer) { encoder.setVertexBuffer(k, buffer); vertex[k] = buffer; } });
      if (d.index) {
        if (index !== d.index.buffer) { encoder.setIndexBuffer(d.index.buffer, d.index.format); index = d.index.buffer; }
        encoder.drawIndexed(d.params.vertexCount, d.params.instanceCount, d.params.firstVertex, 0, 0);
      } else encoder.draw(d.params.vertexCount, d.params.instanceCount, d.params.firstVertex, 0);
    }
    bundle = encoder.finish();
    if (keep) state.runBundles.set(key, bundle);
    return bundle;
  }
  // a draw's bind groups for the scene's version and the object's images; a group of scene-wide buffers only (the
  // render group) is one bind group for every object that has it
  bindGroupsOf(state, item, d) {
    if (d.groupsVersion !== state.version || d.groupsByImage.size > 32) { d.groupsByImage = new Map(); d.groupsVersion = state.version; }
    let groups = d.groupsByImage.get(item.image);
    if (groups) return groups;
    const device = this.device;
    groups = d.entries.map((group, g) => {
      const make = () => device.createBindGroup({layout: d.layouts[g], entries: group.map(e => ({binding: e.index, resource: this.resourceOf(e)}))});
      if (!group.every(e => e.kind === 'render' || e.kind === 'table')) return make();
      const key = `${state.version}|${this.idOf(d.layouts[g])}|${group.map(e => `${e.index}:${this.idOf(e.layout || e.table)}`).join(',')}`;
      let shared = state.sharedGroups.get(key);
      if (!shared) state.sharedGroups.set(key, shared = make());
      return shared;
    });
    d.groupsByImage.set(item.image, groups);
    return groups;
  }
  idOf(object) { let id = this.ids.get(object); if (id === undefined) this.ids.set(object, id = this.nextId++); return id; }
  // statics whose object left the scene (an actor gone): let go, their copies freed
  prune(state) {
    const root = state.scene.scene, attached = object => { let o = object; while (o.parent) o = o.parent; return o === root; };
    const gone = state.statics.filter(item => !attached(item.object));
    if (!gone.length) return;
    for (const item of gone) { item.object.lean = false; item.object.layers.enable(0); freeCopies(item.entries); }
    state.statics = state.statics.filter(item => !gone.includes(item));
    state.probesDirty = true; state.receivers = null;
    this.stats.statics = state.statics.length;
  }
  releaseStatics(state) {
    for (const s of state.statics) { s.object.lean = false; s.object.layers.enable(0); freeCopies(s.entries); }
    state.statics.length = 0; state.staticPending.length = 0; state.staticCapture.clear(); state.staticFormat = ''; state.version++; state.probesDirty = true; state.receivers = null;
    this.stats.statics = 0; this.stats.animated = 0;
  }
  // The main pass's format changes (world-renderer.mjs: the Graphics setting, the direct output): the statics go back
  // to Three before its next frame, so that no frame draws them with neither (staticOrder's own check comes too late
  // for the frame it finds).
  reformat() { if (this.scene?.statics.length) this.releaseStatics(this.scene); }

  // Phase 3: a moving caster's render object in the moving-caster map's pass (Three's shadow material for it).
  wantsCaster(scene, object) {
    const m = object.material;
    return this.enabled && this.casters && this.scene?.scene === scene && !object.leanShadow && !object.leanShadowSkipped && object.isMesh && !object.isBatchedMesh
      && m && !Array.isArray(m) && object.userData.staticVersion === undefined && !object.geometry.indirect && object.onBeforeRender === Object3D.prototype.onBeforeRender;
  }
  capturedCaster(scene, object, renderObject) {
    const state = this.scenes.get(scene);
    // (a caster taken but not ready is drawn by Three again: not taken twice)
    if (!state || !readyPipeline(this.backend, renderObject) || state.casterPending.some(p => p.object === object) || state.casters.some(c => c.object === object)) return;
    state.casterPending.push({object, renderObject});
  }
  takeCaster(state, {object, renderObject}) {
    const backend = this.backend, mover = state.scene.shadows.movers.find(m => m.mesh === object);
    if (!mover) { object.leanShadowSkipped = true; return; }
    const gpuPipeline = readyPipeline(backend, renderObject);
    if (!gpuPipeline) return;
    const format = formatOf(backend.utils, renderObject.context);
    if (state.casters.length && state.casterFormat !== format) return;
    const groups = renderObject.getBindings(), layouts = groups.map(g => backend.get(g).layout?.layoutGPU);
    const vertex = renderObject.getVertexBuffers().map(a => backend.get(a).buffer);
    const index = renderObject.getIndex(), params = renderObject.getDrawParameters();
    if (layouts.some(l => !l) || vertex.some(b => !b) || (index && !backend.get(index).buffer) || !params) { object.leanShadowSkipped = true; this.stats.skipped.push(`${object.material.name} (shadow): layout or buffers`); return; }
    const entries = this.entriesOf(state, groups, null, state.shadowLayouts);
    const odd = entries.flat().find(e => e.kind === 'unknown' || e.kind === 'table' || (e.kind === 'sampler' && !backend.get(e.binding).sampler));
    if (odd) { freeCopies(entries); object.leanShadowSkipped = true; this.stats.skipped.push(`${object.material.name} (shadow): binding ${odd.kind} ${odd.index}`); return; }
    state.casterFormat = format;
    const animation = object.material.userData?.animation || null;
    state.casters.push({object, mover, draws: [{renderObject, entries, layouts, vertex, params: {...params}, pipeline: gpuPipeline, groupsByImage: new Map(), groupsVersion: -1,
      index: index && {buffer: backend.get(index).buffer, format: index.array instanceof Uint16Array ? 'uint16' : 'uint32'}}],
      entries, key: `c${this.nextKey++}`, swaps: !!animation?.images?.length, revisionSeen: undefined, image: '', ready: false});
    state.probesDirty = true;
    this.stats.casters = state.casters.length;
  }
  // At the start of the moving-caster map's pass: the shadow camera's values, Three's update of each drawn caster that
  // changed (its pose, animation or deformed vertices; a caster without a revision when it is placed anew), then its
  // bundles.
  encodeCasters(renderContext, pass) {
    const state = this.scene;
    if (!state?.casters.length) return;
    if (formatOf(this.backend.utils, renderContext) !== state.casterFormat) { this.releaseCasters(state); return; }
    const device = this.device, camera = renderContext.camera;
    for (const layout of state.shadowLayouts.list || []) {
      for (const field of layout.fields) field.write(layout, camera);
      device.queue.writeBuffer(layout.buffer, 0, layout.bytes);
    }
    const drawn = [];
    for (const item of state.casters) {
      if (!item.ready || !item.mover.drawn) continue;
      const revision = item.mover.revision ? item.mover.revision() : this.placement(item);
      if (revision !== item.revisionSeen) { this.update(state, item, true); item.revisionSeen = revision; }
      drawn.push(item);
    }
    if (drawn.length) {
      pass.executeBundles(this.bundlesOf(state, drawn, renderContext));
      this.recordDraws(drawn, 'shadow');
    }
  }
  // Count executed commands, including cached bundles, through Three's own
  // counter. Batch triangles include the degenerate indices used for culling.
  recordDraws(items, pass) {
    for (const item of items) for (const draw of item.draws || [item]) {
      this.world.renderer.info.update(item.object || item.mesh,
        draw.mesh ? draw.total : draw.params.vertexCount, draw.mesh ? 1 : draw.params.instanceCount);
      this.stats.bundleDraws[pass]++;
    }
  }
  // a caster without a revision (a door): a new one when its world matrix or its instance matrices change
  placement(item) {
    const object = item.object, e = object.matrixWorld.elements, last = item.lastMatrix ||= new Float64Array(16).fill(NaN), instances = object.instanceMatrix?.version ?? 0;
    let same = instances === item.lastInstances;
    for (let i = 0; i < 16; i++) if (last[i] !== e[i]) { same = false; last[i] = e[i]; }
    if (!same) { item.lastInstances = instances; item.placed = (item.placed || 0) + 1; }
    return item.placed;
  }
  releaseCasters(state) {
    for (const item of state.casters) { item.object.leanShadow = false; if (item.mover.drawn) item.object.layers.enable(2); freeCopies(item.entries); }
    state.casters.length = 0; state.casterPending.length = 0; state.casterFormat = ''; state.probesDirty = true;
    state.scene.shadows.invalidate?.();
    this.stats.casters = 0;
  }

  // a batch the lean pass leaves to Three, with the reason (stats.skipped)
  skip(mesh, reason) { mesh.leanSkipped = true; this.stats.skipped.push(`${mesh.material.name}: ${reason}`); }

  // A render group layout (lit and fogged, or not): Three's bytes, then each frame the camera, fog and tint fields.
  // A render group's copy: Three's bytes, then each frame the camera, fog, tint and tree-yaw fields. Three makes one
  // binding per object (78 copies written each frame were 31 KB): bindings with the same fields at the same places
  // and the same bytes elsewhere share one copy, written once per frame. (Their other nodes can differ, such as each
  // material's reference to the same shadow's values.)
  layoutOf(state, binding, layouts = state.layouts) {
    let layout = layouts.get(binding);
    if (layout) return layout;
    const bytes = binding.buffer.slice().buffer, f = new Float32Array(bytes), u = new Uint32Array(bytes), i32 = new Int32Array(bytes), world = this.world, fog = world.fog, tint = state.scene.lighting.tint;
    const fields = [], frameWords = new Set();
    const field = (uniform, size, write) => { fields.push({write, name: `${uniform.name}@${uniform.offset}`}); for (let k = 0; k < size; k++) frameWords.add(uniform.offset + k); };
    for (const uniform of binding.uniforms) {
      const node = uniform.nodeUniform?.node, at = uniform.offset;
      if (uniform.name === 'cameraNear') field(uniform, 1, (l, c) => { f[at] = c.near; });
      else if (uniform.name === 'cameraFar') field(uniform, 1, (l, c) => { f[at] = c.far; });
      else if (uniform.name === 'cameraProjectionMatrix') field(uniform, 16, (l, c) => f.set(c.projectionMatrix.elements, at));
      else if (uniform.name === 'cameraViewMatrix') field(uniform, 16, (l, c) => f.set(c.matrixWorldInverse.elements, at));
      else if (node === fog.enabled || node === fog.rgbEnabled) field(uniform, 1, () => { f[at] = node.value; });
      else if (node === fog.offset || node === fog.shift) field(uniform, 1, () => { u[at] = node.value; });
      else if (node === fog.color) field(uniform, 4, () => { const v = node.value; f[at] = v.x; f[at + 1] = v.y; f[at + 2] = v.z; f[at + 3] = v.w; });
      else if (node === tint) field(uniform, 3, () => { const v = node.value; f[at] = v.r; f[at + 1] = v.g; f[at + 2] = v.b; });
      // the tree cards' yaw (world-assets.mjs)
      else if (node && node === state.scene.assets?.yaw) { const write = writerOf(uniform, f, u, i32); if (write) field(uniform, uniform.itemSize || 1, write); }
    }
    let signature = `${bytes.byteLength}|${fields.map(x => x.name).join(',')}|`;
    for (let k = 0; k < u.length; k++) if (!frameWords.has(k)) signature += `${u[k].toString(36)},`;
    layouts.signatures ||= new Map(); layouts.list ||= [];
    const shared = layouts.signatures.get(signature);
    if (shared) { layouts.set(binding, shared); return shared; }
    const buffer = this.device.createBuffer({size: bytes.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    layout = {bytes, buffer, fields};
    layouts.set(binding, layout); layouts.signatures.set(signature, layout); layouts.list.push(layout);
    return layout;
  }
  // The native fog table (34 values, one per 16 bytes), written when it changes.
  tableOf(state, binding) {
    let table = state.tables.get(binding) || state.tableList.find(t => t.size === binding.buffer.byteLength);
    if (table) { state.tables.set(binding, table); return table; }
    const density = this.world.fog.density, data = new Uint32Array(binding.buffer.byteLength / 4), last = new Uint32Array(34).fill(0xFFFFFFFF);
    const buffer = this.device.createBuffer({size: data.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    state.tableList.push(table = {buffer, size: binding.buffer.byteLength, write: () => {
      const values = density.array; let same = true;
      for (let i = 0; i < 34; i++) if (last[i] !== values[i]) { same = false; last[i] = values[i]; data[i * 4] = values[i]; }
      if (!same) this.device.queue.writeBuffer(buffer, 0, data);
    }});
    state.tables.set(binding, table);
    return table;
  }

  // A batch's draw in a bundle: the batch shader's pipeline for the pass format, its bind groups for the scene's version,
  // its vertices and its index list (written again in place when the camera turns or the cull runs).
  drawBatch(encoder, state, batch, renderContext) {
    const device = this.device, utils = this.backend.utils, key = formatOf(utils, renderContext);
    let pipeline = batch.pipelines.get(key);
    if (!pipeline) {
      const color = utils.getCurrentColorFormat(renderContext), depth = utils.getCurrentDepthStencilFormat(renderContext), samples = utils.getSampleCountRenderContext(renderContext);
      pipeline = device.createRenderPipeline({layout: 'auto',
        vertex: {module: device.createShaderModule({code: batch.vertexCode}), entryPoint: 'main', buffers: batch.vertex.map(v => v.layout)},
        fragment: {module: device.createShaderModule({code: batch.fragmentCode}), entryPoint: 'main', targets: [{format: color}]},
        primitive: {topology: 'triangle-list', cullMode: batch.cullMode},
        depthStencil: {format: depth, depthWriteEnabled: true, depthCompare: 'less-equal'}, multisample: {count: samples}});
      batch.pipelines.set(key, pipeline);
    }
    if (batch.groupsKey !== `${key}|${state.version}`) {
      batch.groups = batch.entries.map((group, g) => device.createBindGroup({layout: pipeline.getBindGroupLayout(g), entries: group.map(e => ({binding: e.index, resource: this.resourceOf(e)}))}));
      batch.groupsKey = `${key}|${state.version}`;
    }
    encoder.setPipeline(pipeline);
    batch.groups.forEach((group, g) => encoder.setBindGroup(g, group));
    batch.vertex.forEach((v, k) => encoder.setVertexBuffer(k, v.buffer));
    encoder.setIndexBuffer(batch.index, 'uint32');
    encoder.drawIndexed(batch.total);
  }

  release(state) {
    this.releaseStatics(state);
    this.releaseCasters(state);
    for (const l of state.shadowLayouts.list || []) l.buffer.destroy();
    for (const batch of state.batches) { batch.mesh.lean = false; batch.mesh.layers.enable(0); for (const k of batch.keep) k.destroy(); }
    for (const l of state.layouts.list || []) l.buffer.destroy();
    for (const t of state.tableList) t.buffer.destroy();
    this.scenes.delete(state.scene);
    this.stats = {batches: 0, parts: 0, vertices: 0, captured: 0, statics: 0, animated: 0, casters: 0, skipped: []};
  }
}
