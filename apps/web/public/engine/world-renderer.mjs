import {
  WebGPURenderer, RenderTarget, RenderObjectRefreshType, NoToneMapping, PCFShadowMap, NormalBlending,
  SRGBColorSpace, LinearSRGBColorSpace, BufferGeometry, Float32BufferAttribute,
  Mesh, MeshLambertNodeMaterial, Frustum, Matrix4, Sphere, Vector3,
} from 'three/webgpu';
import {WorldScene, isMobileViewport} from './world-scene.mjs';
import {WorldFog} from './world-fog.mjs';
import {loadModernModels} from './modern-assets.mjs';
import {premultipliedBlend} from './output-blend.mjs';
import {LeanBatches} from './lean-batches.mjs';
import {useInstanceAttributes} from './webgl-instancing.mjs';

const WARM_FRUSTUM_GUARD = 1.42;
const WARM_SPHERE_PAD = 64;
const WARM_FOCUS_RADIUS = 256;
const WARM_SLICE_BUDGET_MS = 4;

const _warmProj = new Matrix4();
const _warmViewProj = new Matrix4();
const _warmFrustum = new Frustum();
const _warmSphere = new Sphere();
const _warmInstMatrix = new Matrix4();
const _warmWorldMatrix = new Matrix4();
const _warmFocus = new Vector3();

function geometryAttrSignature(geometry) {
  const morphs = geometry.morphAttributes;
  if (morphs) {
    for (const name in morphs) if (morphs[name]?.length) return null;
  }
  const names = Object.keys(geometry.attributes).sort();
  let sig = '';
  for (let i = 0; i < names.length; i++) {
    const name = names[i], attr = geometry.attributes[name];
    sig += `${name}:${attr.itemSize}:${attr.array?.constructor?.name || ''}:${attr.normalized ? 1 : 0}`;
    if (attr.isInterleavedBufferAttribute) sig += `:${attr.data?.stride || 0}:${attr.offset || 0}`;
    sig += ',';
  }
  if (geometry.index) sig += geometry.index.array instanceof Uint16Array ? 'u16' : 'u32';
  return sig;
}

function dedupeShaderKey(object) {
  if (!object.isMesh || object.isInstancedMesh || object.isBatchedMesh || object.isSkinnedMesh
    || object.skeleton || object.count > 1 || !object.material || Array.isArray(object.material) || !object.geometry) {
    return null;
  }
  const sig = geometryAttrSignature(object.geometry);
  const geomKey = sig === null ? `g:${object.geometry.id}` : sig;
  return `${object.material.id}|${geomKey}|${+object.receiveShadow}|${+(object.matrixWorld.determinant() < 0)}`;
}

function isVisibleInTree(object, root) {
  let o = object;
  while (o) {
    if (!o.visible) return false;
    if (o === root) return true;
    o = o.parent;
  }
  return false;
}

function buildExpandedFrustum(camera, guard = WARM_FRUSTUM_GUARD) {
  _warmProj.copy(camera.projectionMatrix);
  const e = _warmProj.elements;
  const inv = 1 / guard;
  e[0] *= inv; e[4] *= inv; e[8] *= inv; e[12] *= inv;
  e[1] *= inv; e[5] *= inv; e[9] *= inv; e[13] *= inv;
  _warmViewProj.multiplyMatrices(_warmProj, camera.matrixWorldInverse);
  _warmFrustum.setFromProjectionMatrix(_warmViewProj, camera.coordinateSystem, camera.reversedDepth);
  return _warmFrustum;
}

function sphereInWarmView(sphere, frustum, focus, focusRadius) {
  sphere.radius += WARM_SPHERE_PAD;
  if (frustum.intersectsSphere(sphere)) return true;
  return !!focus && sphere.distanceToPoint(focus) <= focusRadius;
}

function isObjectInWarmView(object, frustum, focus, focusRadius) {
  if (object.isBatchedMesh || object.frustumCulled === false) return true;
  if (object.isInstancedMesh) {
    if (!object.boundingSphere) object.computeBoundingSphere();
    if (!object.boundingSphere) return true;
    _warmSphere.copy(object.boundingSphere).applyMatrix4(object.matrixWorld);
    if (!sphereInWarmView(_warmSphere, frustum, focus, focusRadius)) return false;
    if (object.static === true && object.count > 1 && object.geometry) {
      if (!object.geometry.boundingSphere) object.geometry.computeBoundingSphere();
      const base = object.geometry.boundingSphere;
      if (base) {
        for (let i = 0; i < object.count; i++) {
          object.getMatrixAt(i, _warmInstMatrix);
          _warmWorldMatrix.multiplyMatrices(object.matrixWorld, _warmInstMatrix);
          _warmSphere.copy(base).applyMatrix4(_warmWorldMatrix);
          if (sphereInWarmView(_warmSphere, frustum, focus, focusRadius)) return true;
        }
        return false;
      }
    }
    return true;
  }
  const geometry = object.geometry;
  if (!geometry) return true;
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  if (!geometry.boundingSphere) return true;
  _warmSphere.copy(geometry.boundingSphere).applyMatrix4(object.matrixWorld);
  return sphereInWarmView(_warmSphere, frustum, focus, focusRadius);
}

function objectDistanceSq(object, focus) {
  if (!focus) return 0;
  const bounds = object.isInstancedMesh ? object.boundingSphere : object.geometry?.boundingSphere;
  if (!bounds) return 0;
  _warmSphere.copy(bounds).applyMatrix4(object.matrixWorld);
  return _warmSphere.center.distanceToSquared(focus);
}

export function effectiveDpr() {
  const dpr = globalThis.devicePixelRatio || 1;
  return isMobileViewport() ? Math.min(dpr, 1.5) : dpr;
}

// Three r186 uploads every uniform array (the instance matrices of small
// InstancedMeshes, the native fog table) for every draw in every pass: their
// buffers always report a change. Most hold the same bytes on every frame.
// Send one only when its bytes differ from the last upload to that GPU buffer.
function uploadChangedArrays(backend, counts) {
  const updateBinding = backend.updateBinding.bind(backend), uploaded = new WeakMap();
  backend.updateBinding = binding => {
    const data = binding.isNodeUniformBuffer && !binding.updateRanges?.length ? backend.get(binding) : null;
    const target = data && (data.buffer || data.bufferGPU), source = binding.buffer;
    if (target && ArrayBuffer.isView(source) && source.byteLength % 4 === 0) {
      const words = new Uint32Array(source.buffer, source.byteOffset, source.byteLength >> 2), last = uploaded.get(target);
      if (last?.length === words.length) {
        let same = true;
        for (let i = 0; i < words.length; i++) if (last[i] !== words[i]) { same = false; break; }
        if (same) { counts.skipped++; return; }
        last.set(words);
      } else uploaded.set(target, words.slice());
    }
    counts.written++;
    updateBinding(binding);
  };
}

// Three r186 compileAsync waits for each object's pipeline before it prepares the next one, so a cold driver compiles
// one shader at a time (about 0.2-0.5 s each on the tested Metal drivers). Only compileAsync passes a promise list:
// keep its pipeline work by scene instead (work: Map scene -> promises), and let warm settle all of it. The GPU process
// (WebGPU) or ANGLE's parallel shader compile (WebGL) then compiles them side by side. Same pipelines, same total work.
// A rejection stays in the list (marked handled) until warm reads it.
export function collectPipelineWork(renderer, work) {
  const pipelines = renderer._pipelines, getForRender = pipelines.getForRender.bind(pipelines);
  pipelines.getForRender = (renderObject, promises = null) => {
    if (!promises) return getForRender(renderObject, promises);
    const started = [], pipeline = getForRender(renderObject, started);
    if (started.length) {
      let list = work.get(renderObject.scene);
      if (!list) work.set(renderObject.scene, list = []);
      for (const promise of started) { promise.catch(() => {}); list.push(promise); }
    }
    return pipeline;
  };
}
// Wait until every collected pipeline of the scene has settled, then return its first failure (or null).
export async function settlePipelineWork(work, scene) {
  const list = work.get(scene) || [];
  work.delete(scene);
  const failed = (await Promise.allSettled(list)).find(result => result.status === 'rejected');
  return failed ? failed.reason || new Error('Pipeline preparation failed.') : null;
}

// The colour texture of a shadow map is never read (world-shadows.mjs slimColor marks its target discardColor): the
// pass discards it instead of storing it, which saves the moving-caster map's 16 MB of writes per redraw (on Apple
// GPUs it stays in tile memory). Three stores every single-sample colour attachment; its encoder for the pass is
// made inside beginRender. WebGPU only.
function discardShadowColor(backend) {
  if (!backend.isWebGPUBackend) return;
  const begin = backend.beginRender.bind(backend), device = backend.device, create = device.createCommandEncoder.bind(device);
  let discard = false;
  backend.beginRender = renderContext => {
    discard = renderContext.renderTarget?.discardColor === true;
    try { return begin(renderContext); } finally { discard = false; }
  };
  device.createCommandEncoder = descriptor => {
    const encoder = create(descriptor);
    if (discard) {
      const pass = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = target => { for (const c of target.colorAttachments) if (c) c.storeOp = 'discard'; return pass(target); };
    }
    return encoder;
  };
}

// The device lives across map changes. Prepare and warm each next scene before
// exchanging ownership; never clear or resize the visible canvas during loading.
export class WorldRenderer {
  constructor({alpha = false} = {}) {
    this.renderer = new WebGPURenderer({antialias: true, alpha, trackTimestamp: true});
    this.renderer.toneMapping = NoToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;
    this.diagnostics = {deviceLoss: null, longCpuFrames: 0};
    const onDeviceLost = this.renderer.onDeviceLost.bind(this.renderer);
    this.renderer.onDeviceLost = info => {
      this.diagnostics.deviceLoss = {api: info.api, reason: info.reason, message: info.message, at: performance.now()};
      onDeviceLost(info);
    };
    this.uniformUploads = {written: 0, skipped: 0};
    // Direct output (WebGPU): the world draws straight into an sRGB view of the canvas. The GPU encodes sRGB on write
    // and blends and resolves the 4x MSAA in linear light, so Three needs neither its half-float frame buffer target
    // nor the output pass that converts it into the canvas. A canvas takes view formats only from its configure, so
    // every configure adds the sRGB view; Three configures again after each resize, with the format it takes for its
    // pipelines (the sRGB one while direct), and the canvas keeps the plain one. setupDirectOutput checks the view.
    const canvas = this.renderer.domElement, getContext = canvas.getContext.bind(canvas);
    let wrapped = null;
    canvas.getContext = (type, ...rest) => {
      const context = getContext(type, ...rest);
      if (type !== 'webgpu' || !context || wrapped === context) return context;
      wrapped = context;
      const configure = context.configure.bind(context);
      context.configure = config => {
        const format = config.format.replace(/-srgb$/, '');
        this.canvasConfig = {...config, format};
        if (!this.srgbRefused) try { return configure({...this.canvasConfig, viewFormats: [...(config.viewFormats || []), `${format}-srgb`]}); }
        catch { this.srgbRefused = true; }
        return configure(this.canvasConfig);
      };
      return context;
    };
    this.staticEpoch = 0;
    this.pipelineWork = new Map();
    this._inRender = false;
    this._deferredWarm = null;
    this.canvasConfig = null;
    this.srgbRefused = false;
    this.direct = false;
    this.directAvailable = false;
    this.ready = this.renderer.init().then(() => {
      useInstanceAttributes(this.renderer.backend);
      uploadChangedArrays(this.renderer.backend, this.uniformUploads);
      discardShadowColor(this.renderer.backend);
      collectPipelineWork(this.renderer, this.pipelineWork);
      this.setupStaticRefresh();
      return this.setupDirectOutput().then(() => this.setupLeanBatches());
    });
    // The scene pass draws once per frame into Three's frame buffer target (4x MSAA, half float), and only its
    // resolved colour is read (the output pass). Three keeps the multisampled colour and depth after the pass, for a
    // later draw into the same target; there is none, so the pass discards them, and Three makes them transient
    // attachments (tile memory only on Apple GPUs). Same pixels. discardMultisample = false keeps them; the target
    // takes the setting when its textures are made.
    this.discardMultisample = true;
    const frameBufferTarget = this.renderer._getFrameBufferTarget.bind(this.renderer);
    this.renderer._getFrameBufferTarget = () => {
      const target = frameBufferTarget();
      if (target && this.discardMultisample) {
        target.storeMultisampledColorBuffer = false; target.storeMultisampledDepthBuffer = false; target.storeMultisampledStencilBuffer = false;
      }
      return target;
    };
    // Graphics (page settings, saved in this browser as hg.graphics; the panel sends hg-graphics on a change): 'smooth'
    // draws the world at 75% of CSS size (at most 1x device scale), scaled up by the browser, without 4x MSAA, which is lighter on an
    // integrated GPU; 'full', the default, as before.
    let saved = 'full';
    try { saved = localStorage.getItem('hg.graphics') || 'full'; } catch { /* default */ }
    this.quality = saved;
    this.onGraphics = event => { this.quality = event.detail; };
    addEventListener('hg-graphics', this.onGraphics);
    this.fog = new WorldFog();
    this.current = null;
    this.frames = 0;
    const emptyResources = {geometryCount: 0, geometryBytes: 0, textureCount: 0, textureBytesLogical: 0, textureUnknown: 0, materialCount: 0, shadowBytesLogical: 0};
    this.initialStats = {objects: 0, instances: 0, triangles: 0, backend: 'starting', resources: emptyResources,
      resourceScenes: {active: null, cached: {count: 0, retainedCount: 0, ...emptyResources}}};
  }
  // Three refreshes an object whose material has nodes in full on every frame (NodeMaterialObserver.hasNode: its
  // geometry and every binding group), before it looks at object.static. Fixed scenery (world-scene.mjs marks it
  // static) needs that only at its first frame: its matrices and material values never change, and the tint and the
  // fog are shared render-group uniforms, refreshed for it as for everything else; animated scenery gets the full
  // refresh when its animation's version changes (material-animation.mjs). A scene change or a warm (shadow
  // maps parked and woken: new GPU textures) starts a new staticEpoch, and each static object gets one full refresh
  // in it, which binds the current textures. staticRefresh false: the full refresh on every frame.
  setupStaticRefresh() {
    this.staticRefresh = true;
    const nodes = this.renderer._nodes, needsRefresh = nodes.needsRefresh.bind(nodes);
    nodes.needsRefresh = renderObject => {
      // the object's own material: a shadow pass draws with Three's shadow material, which has no animation
      // objects that move or change count it in userData.staticVersion (world-actors.mjs)
      const object = renderObject.object, animation = object.material?.userData?.animation, version = object.userData.staticVersion;
      if (renderObject.staticEpoch !== this.staticEpoch) {
        renderObject.staticEpoch = this.staticEpoch; renderObject.animationVersion = animation?.version; renderObject.objectVersion = version;
        needsRefresh(renderObject);
        return RenderObjectRefreshType.FULL;
      }
      if (!this.staticRefresh || object.static !== true) return needsRefresh(renderObject);
      if (object.listChanged || (animation && renderObject.animationVersion !== animation.version)
        || renderObject.objectVersion !== version) {
        renderObject.animationVersion = animation?.version; renderObject.objectVersion = version;
        return needsRefresh(renderObject);
      }
      const monitor = renderObject.getMonitor(), hasNode = monitor.hasNode;
      monitor.hasNode = false;
      try { return needsRefresh(renderObject); } finally { monitor.hasNode = hasNode; }
    };
  }
  async setupDirectOutput() {
    const backend = this.renderer.backend;
    if (!backend.isWebGPUBackend) return;
    const context = backend.context, device = backend.device, utils = backend.utils; // the first read configures the canvas
    if (this.srgbRefused || !this.canvasConfig) return;
    const srgb = `${this.canvasConfig.format}-srgb`;
    // A device reports a refused view format when it makes a canvas texture, or refuses the view itself: then the
    // canvas is configured without it, and the world keeps Three's frame buffer target and output pass.
    device.pushErrorScope('validation');
    let thrown = false;
    try { context.getCurrentTexture().createView({format: srgb}); } catch { thrown = true; }
    if (await device.popErrorScope() || thrown) { this.srgbRefused = true; context.configure(this.canvasConfig); return; }
    // Three takes the canvas format for its pipelines and its multisampled canvas buffer, and views the canvas texture
    const canvasFormat = utils.getPreferredCanvasFormat.bind(utils), currentTexture = context.getCurrentTexture.bind(context);
    utils.getPreferredCanvasFormat = () => this.direct ? srgb : canvasFormat();
    context.getCurrentTexture = () => {
      const texture = currentTexture();
      if (!texture.srgbViews) { const view = texture.createView.bind(texture); texture.createView = d => view(this.direct ? {...d, format: srgb} : d); texture.srgbViews = true; }
      return texture;
    };
    this.directAvailable = true;
    this.directOutput = true;
  }
  get quality() { return this.graphics; }
  set quality(value) {
    this.graphics = value === 'smooth' ? 'smooth' : 'full';
    const samples = this.graphics === 'smooth' ? 0 : 4, renderer = this.renderer;
    if (renderer._samples === samples) return;
    renderer._samples = samples; // the canvas pass reads it; the frame buffer target takes it when it is made again
    for (const target of renderer._frameBufferTargets?.values() || []) { target.samples = samples; target.dispose(); }
    this.lean?.reformat();
  }
  // The fixed scenery drawn by the world renderer's own pass (lean-batches.mjs) in Three's main pass (the canvas pass,
  // or the frame buffer target's): the batches and the opaque statics among Three's opaque objects, the transparent
  // statics among its transparent objects, each in Three's order. Three's render objects give it their WGSL,
  // pipelines and bindings on the first frames of a scene. leanBatches false: Three draws them all; leanStatics false:
  // Three draws the statics.
  setupLeanBatches() {
    const backend = this.renderer.backend;
    if (!LeanBatches.supported(backend)) return;
    const lean = this.lean = new LeanBatches(this), renderer = this.renderer, begin = backend.beginRender.bind(backend);
    const main = renderContext => { const target = renderContext.renderTarget;
      return this._inRender && lean.enabled && this.current && renderContext.camera === this.camera && (target === null || target.isPostProcessingRenderTarget); };
    const moving = renderContext => this._inRender && lean.enabled && this.current && renderContext.camera === this.current.shadows?.dynamic?.camera;
    // the main pass: the lean pass's updates at its start; the batches and statics among Three's opaque objects (its
    // first object list) and among its transparent objects, each in Three's order, or before the next step when Three
    // has none
    let opaquePending = false;
    backend.beginRender = renderContext => {
      begin(renderContext);
      if (main(renderContext)) { lean.encode(renderContext); opaquePending = true; }
      else if (moving(renderContext)) lean.encodeCasters(renderContext, backend.get(renderContext).currentPass);
    };
    const objectList = renderer._renderObjects.bind(renderer);
    renderer._renderObjects = (list, camera, scene, lightsNode, passId) => {
      const renderContext = renderer._currentRenderContext;
      if (!opaquePending || passId || !renderContext || !main(renderContext)) return objectList(list, camera, scene, lightsNode, passId);
      opaquePending = false;
      lean.drawOpaque(renderContext, backend.get(renderContext), list, items => objectList(items, camera, scene, lightsNode));
    };
    const opaque = renderContext => { if (opaquePending) { opaquePending = false; lean.drawOpaque(renderContext, backend.get(renderContext), null); } };
    const transparents = renderer._renderTransparents.bind(renderer), finish = backend.finishRender.bind(backend);
    renderer._renderTransparents = (list, doublePass, camera, scene, lightsNode) => {
      const renderContext = renderer._currentRenderContext;
      if (!renderContext || !main(renderContext)) return transparents(list, doublePass, camera, scene, lightsNode);
      opaque(renderContext);
      if (doublePass.length) { lean.drawTransparents(renderContext, backend.get(renderContext), null); return transparents(list, doublePass, camera, scene, lightsNode); }
      lean.drawTransparents(renderContext, backend.get(renderContext), list, items => objectList(items, camera, scene, lightsNode));
    };
    backend.finishRender = renderContext => {
      if (main(renderContext)) { opaque(renderContext); lean.drawTransparents(renderContext, backend.get(renderContext), null); }
      return finish(renderContext);
    };
    const objects = renderer._objects, get = objects.get.bind(objects);
    objects.get = (object, material, scene, camera, lightsNode, renderContext, clippingContext, passId) => {
      const renderObject = get(object, material, scene, camera, lightsNode, renderContext, clippingContext, passId);
      if (main(renderContext)) {
        if (object.isBatchedMesh) { if (lean.wants(this.current, object)) lean.captured(this.current, object, renderObject); }
        else if (material === object.material && lean.wantsStatic(this.current, object)) lean.capturedStatic(this.current, object, passId, renderObject);
      } else if (moving(renderContext) && lean.wantsCaster(this.current, object)) lean.capturedCaster(this.current, object, renderObject);
      return renderObject;
    };
  }
  get leanBatches() { return !!this.lean?.enabled; }
  set leanBatches(on) { if (this.lean) this.lean.enabled = !!on; }
  // the fixed transparent objects in the lean pass too (phase 2); false: Three draws them
  get leanStatics() { return !!this.lean?.statics; }
  set leanStatics(on) { if (this.lean) this.lean.statics = !!on; }
  // the moving casters drawn into the moving-caster map by the lean pass (phase 3); false: Three draws them
  get leanShadows() { return !!this.lean?.casters; }
  set leanShadows(on) { if (this.lean) this.lean.casters = !!on; }
  // false: Three's frame buffer target and output pass (a same-page comparison; the WebGL2 backend always uses them)
  get directOutput() { return this.direct; }
  set directOutput(on) {
    const direct = !!on && this.directAvailable;
    if (direct !== this.direct) this.lean?.reformat();
    this.direct = direct;
    this.renderer.outputColorSpace = this.direct ? LinearSRGBColorSpace : SRGBColorSpace;
  }
  get scene() { return this.current?.scene; }
  get camera() { return this.current?.camera; }
  get assets() { return this.current?.assets; }
  get stats() { return this.current?.stats || this.initialStats; }
  async prepare(source, configure = null) {
    const started = performance.now();
    await this.ready;
    const deviceReady = performance.now();
    const template = source.cat.data.maps[source.doc.settings?.template] || source.cat.data.maps[60];
    const indoor = !!template && (source.cat.area(template.areaDataBank).light & 0xFF) === 0;
    if (!indoor) await loadModernModels(source.cat, source.scene?.placements?.map(({model}) => model) || []);
    const next = new WorldScene(source, this.fog);
    try {
      configure?.(next);
      next.scene.traverse(object => { for (const material of [object.material].flat()) if (material?.transparent && material.blending === NormalBlending) premultipliedBlend(material); });
      next.stats.backend = this.renderer.backend.isWebGPUBackend ? 'webgpu' : 'webgl2';
      next.stats.directOutput = this.direct;
      const timing = await this.warm(next, true);
      next.stats.prepareTiming = {deviceMs: Math.round(deviceReady - started), populateMs: Math.round(timing.started - deviceReady), ...timing};
      return next;
    } catch (error) { next.dispose(); throw error; }
  }
  shadowWarmProbe() {
    if (!this._shadowProbeGeometry) {
      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
      geometry.setAttribute('normal', new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
      this._shadowProbeGeometry = geometry;
      this._shadowProbeMaterial = new MeshLambertNodeMaterial();
    }
    // Fresh Mesh per warm() so Three never reuses a cached RenderObject whose
    // bind group still references a parked/destroyed ShadowDepthTexture, while
    // sharing the compiled geometry and material pipeline.
    const probe = new Mesh(this._shadowProbeGeometry, this._shadowProbeMaterial);
    probe.layers.set(3);
    probe.frustumCulled = false;
    probe.castShadow = false;
    probe.receiveShadow = true;
    probe.name = 'shadow-warm-probe';
    return probe;
  }
  cancelDeferredWarm(scene = null) {
    const task = this._deferredWarm;
    if (!task || (scene && task.scene !== scene)) return;
    task.cancelled = true;
    if (task.idleId !== null && typeof globalThis.cancelIdleCallback === 'function') globalThis.cancelIdleCallback(task.idleId);
    if (task.rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(task.rafId);
    if (task.timerId !== null) clearTimeout(task.timerId);
    task.idleId = task.rafId = task.timerId = null;
    this._deferredWarm = null;
  }
  startDeferredWarm(scene) {
    const queue = scene?._deferredWarmQueue;
    if (!queue?.length || scene.disposed || scene.shadows?.parked || this.current !== scene) return;
    this.cancelDeferredWarm();
    const task = {scene, cancelled: false, running: false, idleId: null, rafId: null, timerId: null};
    this._deferredWarm = task;
    const isCancelled = () => task.cancelled || this._deferredWarm !== task || scene.disposed
      || scene.shadows?.parked || this.current !== scene;
    const scheduleNext = (afterFrame = false) => {
      if (isCancelled() || !queue.length) {
        if (this._deferredWarm === task) this._deferredWarm = null;
        return;
      }
      if (afterFrame && typeof globalThis.requestAnimationFrame === 'function' && globalThis.document?.visibilityState !== 'hidden') {
        task.rafId = globalThis.requestAnimationFrame(() => {
          task.rafId = null;
          scheduleNext(false);
        });
        return;
      }
      if (typeof globalThis.requestIdleCallback === 'function') {
        task.idleId = globalThis.requestIdleCallback((deadline) => {
          task.idleId = null;
          const avail = typeof deadline?.timeRemaining === 'function' ? deadline.timeRemaining() : WARM_SLICE_BUDGET_MS;
          runSlice(Math.max(2, Math.min(WARM_SLICE_BUDGET_MS, avail || WARM_SLICE_BUDGET_MS)));
        }, {timeout: 120});
      } else if (typeof globalThis.requestAnimationFrame === 'function') {
        task.rafId = globalThis.requestAnimationFrame(() => {
          task.rafId = null;
          runSlice(WARM_SLICE_BUDGET_MS);
        });
      } else {
        task.timerId = setTimeout(() => {
          task.timerId = null;
          runSlice(WARM_SLICE_BUDGET_MS);
        }, 16);
      }
    };
    const runSlice = async (budgetMs) => {
      if (task.running || isCancelled()) return;
      task.running = true;
      const sliceEnd = performance.now() + budgetMs;
      try {
        while (queue.length && performance.now() < sliceEnd) {
          if (isCancelled() || this._inRender || this.renderer.getRenderTarget() !== null) break;
          const mesh = queue.shift();
          if (!mesh || !mesh.visible || mesh.lean || !isVisibleInTree(mesh, scene.scene)) continue;
          if (!mesh.layers.test(scene.camera.layers)) continue;
          const wasCulled = mesh.frustumCulled;
          mesh.frustumCulled = false;
          let promise;
          try {
            promise = this.renderer.compileAsync(mesh, scene.camera, scene.scene);
          } finally {
            mesh.frustumCulled = wasCulled;
          }
          try { await promise; } catch { /* ignore if disposed/cancelled mid-warm */ }
          const list = this.pipelineWork.get(scene.scene);
          if (list?.length) {
            this.pipelineWork.delete(scene.scene);
            Promise.allSettled(list);
          }
          scene._deferredWarmCompiled = (scene._deferredWarmCompiled || 0) + 1;
          if (scene.stats?.warmStats) scene.stats.warmStats.deferredCompiled = scene._deferredWarmCompiled;
        }
      } finally {
        task.running = false;
        if (!isCancelled() && queue.length) scheduleNext(true);
        else if (this._deferredWarm === task) this._deferredWarm = null;
      }
    };
    // Defer the first background slice until after the first active frame has painted.
    scheduleNext(true);
  }
  async warm(scene, compile = false) {
    this.cancelDeferredWarm(scene);
    this.staticEpoch++;
    const started = performance.now(), target = new RenderTarget(1, 1);
    const previousTarget = this.renderer.getRenderTarget();
    let warmStats = scene.stats?.warmStats || null;
    try {
      if (compile) {
        // Visibility-first shader warm-up: compile meshes intersecting the initial
        // camera frustum expanded by ~42% (+ proximity bubble around player spawn),
        // deduplicating plain meshes that share identical material + attribute layout
        // so Three builds one NodeBuilderState per unique shader graph. Far off-screen
        // meshes are restored immediately after compileAsync and warmed progressively
        // in small idle/rAF slices after activation.
        scene.scene.updateMatrixWorld();
        scene.camera.updateMatrixWorld(true);
        scene.camera.matrixWorldInverse.copy(scene.camera.matrixWorld).invert();
        if (!scene.camera.snapshotProjection) {
          scene.camera.coordinateSystem = this.renderer.coordinateSystem;
          scene.camera.updateProjectionMatrix();
        }
        const expandedFrustum = buildExpandedFrustum(scene.camera, WARM_FRUSTUM_GUARD);
        const focus = scene.warmFocus
          ? _warmFocus.set(scene.warmFocus.x, scene.warmFocus.y || 0, scene.warmFocus.z)
          : _warmFocus.copy(scene.camera.position);
        const culled = [], hidden = [], compiledKeys = new Set(), deferredCandidates = [];
        let initialMeshes = 0, dedupedMeshes = 0;
        scene.scene.traverse(object => {
          if (!object.isMesh || !object.visible || !isVisibleInTree(object, scene.scene)) return;
          if (!object.layers.test(scene.camera.layers)) return;
          const key = dedupeShaderKey(object);
          if (isObjectInWarmView(object, expandedFrustum, focus, WARM_FOCUS_RADIUS)) {
            if (key) {
              if (compiledKeys.has(key)) {
                hidden.push(object);
                object.visible = false;
                dedupedMeshes++;
                return;
              }
              compiledKeys.add(key);
            }
            if (object.frustumCulled) { culled.push(object); object.frustumCulled = false; }
            initialMeshes++;
          } else {
            hidden.push(object);
            object.visible = false;
            deferredCandidates.push({object, key, distSq: objectDistanceSq(object, focus)});
          }
        });
        deferredCandidates.sort((a, b) => a.distSq - b.distSq);
        const deferredQueue = [], deferredKeys = new Set();
        for (const candidate of deferredCandidates) {
          if (candidate.key) {
            if (compiledKeys.has(candidate.key) || deferredKeys.has(candidate.key)) {
              dedupedMeshes++;
              continue;
            }
            deferredKeys.add(candidate.key);
          }
          deferredQueue.push(candidate.object);
        }
        let error = null;
        try { await this.renderer.compileAsync(scene.scene, scene.camera); }
        catch (compileError) { error = compileError; }
        finally {
          for (const object of culled) object.frustumCulled = true;
          for (const object of hidden) object.visible = true;
        }
        // Settle the sibling pipelines before a failure reaches the caller, which disposes the scene.
        const failed = await settlePipelineWork(this.pipelineWork, scene.scene);
        if (error || failed) throw error || failed;
        scene._deferredWarmQueue = deferredQueue;
        scene._deferredWarmCompiled = 0;
        warmStats = {
          initialMeshes,
          dedupedMeshes,
          deferredMeshes: deferredQueue.length,
          deferredCompiled: 0,
        };
        if (scene.stats) scene.stats.warmStats = warmStats;
      }
      const compiled = performance.now();
      scene.shadows.wake();
      // Render only a single cached layer-3 shadow receiver into the 1x1 target so
      // ShadowNode renders both shadow maps (layers 1 & 2) without compiling a
      // second throwaway set of 1x-MSAA RGBA8 pipelines for every visible city mesh.
      // Never yield with a temporary target selected: the live frame must still
      // draw into the canvas while the GPU finishes shadow preparation.
      const probe = this.shadowWarmProbe();
      const prevCameraLayers = scene.camera.layers.mask, prevSunLayers = scene.sun.layers.mask;
      scene.scene.add(probe);
      scene.sun.layers.enable(3);
      scene.camera.layers.set(3);
      this.renderer.setRenderTarget(target);
      try { this.renderer.render(scene.scene, scene.camera); }
      finally {
        this.renderer.setRenderTarget(previousTarget);
        scene.camera.layers.mask = prevCameraLayers;
        scene.sun.layers.mask = prevSunLayers;
        scene.scene.remove(probe);
      }
      const submitted = performance.now();
      await this.renderer.backend.device?.queue.onSubmittedWorkDone();
      const done = performance.now();
      if (this.current === scene && scene._deferredWarmQueue?.length) this.startDeferredWarm(scene);
      return {started, shadersMs: Math.round(compiled - started), shadowSubmitMs: Math.round(submitted - compiled),
        shadowWaitMs: Math.round(done - submitted), shadowMs: Math.round(done - compiled),
        ...(warmStats ? {warmStats} : {})};
    } finally { target.dispose(); }
  }
  activate(next, {disposePrevious = true} = {}) {
    this.cancelDeferredWarm();
    this.staticEpoch++;
    const previous = this.current;
    this.current = next;
    if (disposePrevious) previous?.dispose();
    if (next && !next.disposed && next._deferredWarmQueue?.length) this.startDeferredWarm(next);
  }
  render(width, height) {
    if (this.graphics === 'smooth') {
      // Callers supply device pixels. A Retina display must not multiply the
      // low-cost mode's pixel budget again: at 2x it otherwise draws 4x as much.
      const scale = 0.75 / Math.max(1, effectiveDpr());
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }
    const canvas = this.renderer.domElement;
    if (canvas.width !== width || canvas.height !== height) this.renderer.setSize(width, height, false);
    this.renderer.info.reset();
    const started = performance.now();
    this._inRender = true;
    try {
      this.lean?.beforeRender(this.current, this.camera);
      this.renderer.render(this.scene, this.camera);
    } finally {
      this._inRender = false;
    }
    this.stats.cpuRenderMs = performance.now() - started;
    if (this.stats.cpuRenderMs > 50) this.diagnostics.longCpuFrames++;
    this.stats.diagnostics = this.diagnostics;
    this.stats.uniformUploads = this.uniformUploads;
    this.stats.triangles = this.renderer.info.render.triangles;
    this.stats.calls = this.renderer.info.render.drawCalls;
    if (++this.frames % 30 === 0 && this.renderer.backend.trackTimestamp && !this.timing) {
      const stats = this.stats;
      const pool = this.renderer.backend.timestampQueryPool?.render;
      this.timing = this.renderer.resolveTimestampsAsync().then(ms => {
        // gpuMs adds the passes of the last frame. On a tile-based GPU the
        // scene and output passes overlap, so the sum counts time twice;
        // gpuPassMs is the longest pass of that frame.
        if (Number.isFinite(ms)) stats.gpuMs = Math.round(ms * 1000) / 1000;
        let frame = -1, longest = 0;
        for (const [uid, passMs] of pool?.timestamps || []) {
          const f = Number(uid.slice(uid.lastIndexOf(':f') + 2));
          if (f > frame) { frame = f; longest = 0; }
          if (f === frame) longest = Math.max(longest, passMs);
        }
        if (frame >= 0) stats.gpuPassMs = Math.round(longest * 1000) / 1000;
      }).catch(error => {stats.timingError = error.message;}).finally(() => {this.timing = null;});
    }
  }
  dispose() {
    this.cancelDeferredWarm();
    removeEventListener('hg-graphics', this.onGraphics);
    this._shadowProbeGeometry?.dispose(); this._shadowProbeGeometry = null;
    this._shadowProbeMaterial?.dispose(); this._shadowProbeMaterial = null;
    this.current?.dispose(); this.current = null; this.renderer.dispose(); this.fog.dispose();
  }
}
