import {WorldRenderer, effectiveDpr} from './world-renderer.mjs';
import {isMobileViewport} from './world-scene.mjs';
import {FieldUI} from './field-ui.mjs';
import {WorldCursor} from './world-cursor.mjs';
import {WorldActors} from './world-actors.mjs';
import {mapFogState} from './world-fog.mjs';
import {C, GPU_OFFSET} from '../shared.js';
import {UI} from '../ui/state.js';
import {sumResourceStats} from './resource-stats.mjs';
import {frameRect} from '../frame-rect.js';

export class WorldPresentation {
  constructor(game) {
    this.game = game;
    this.world = new WorldRenderer();
    this.actors = null;
    this.canvas = this.world.renderer.domElement;
    this.canvas.className = 'world-scene';
    this.canvas.setAttribute('aria-hidden', 'true');
    Object.assign(this.canvas.style, {position: 'absolute', pointerEvents: 'none', zIndex: '1'});
    this.canvas.hidden = true;
    game.viewEl.append(this.canvas);
    this.loaded = false;
    this.sceneCache = new Map();
    this.sceneKeys = new WeakMap();
    this.sceneCacheLimit = isMobileViewport() ? 2 : 5;
    this.cacheSession = null;
    this.activeMapId = 538;
    this.pendingDoorClose = null;
    this.compatibilityRevision = 0;
    this.pausedDraw = null;
  }
  clearSceneCache() {
    this.pausedDraw = null;
    const active = this.world.current;
    for (const entry of this.sceneCache.values()) {
      entry.actors?.dispose(); entry.cursor?.dispose(); entry.fieldUI?.dispose();
      if (entry !== active) entry.dispose();
    }
    this.sceneCache.clear();
    this.sceneKeys = new WeakMap();
    if (active) this.world.activate(null);
    this.actors = null; this.cursor = null; this.fieldUI = null;
    this.activeMapId = 538;
    this.coverage = null;
    this.pendingDoorClose = null;
  }
  sceneCacheKey(source) {
    const doc = source.doc;
    if (!doc || typeof doc !== 'object') return doc;
    let variants = this.sceneKeys.get(doc);
    if (!variants) { variants = new Map(); this.sceneKeys.set(doc, variants); }
    const phase = Number.isInteger(source.clockPhase) ? source.clockPhase : 'none';
    const coverage = source.coverage ? JSON.stringify(source.coverage) : '';
    const id = `${phase}|${coverage}`;
    let key = variants.get(id);
    if (!key) { key = {doc, id}; variants.set(id, key); }
    return key;
  }
  configureInitialCamera(next, source) {
    const doc = source?.doc;
    if (!doc) return;
    const g = this.game;
    const mapId = source.mapId ?? 538;
    const originalSnapshot = mapId !== 538 ? g.originalSource?.snapshot : null;
    if (originalSnapshot?.map === mapId && originalSnapshot.camera) {
      const top = g.shell?.topRect?.(), rect = g.shell?.fieldRect?.() || top;
      const widen = top && top.w > 0 && rect?.h > 0 ? (rect.w * top.h) / (rect.h * top.w) : 1;
      next.camera.widen = widen;
      next.camera.setSnapshot(originalSnapshot.camera, this.world.renderer.coordinateSystem, 1);
      const self = g.originalSource.actors().find(actor => actor.self);
      if (self) next.warmFocus = {x: self.position[0], y: self.position[1], z: self.position[2]};
      return;
    }
    const pending = g.next;
    const matchingNext = !!pending && (pending.doc === doc || (!pending.doc && pending.sandbox?.map === mapId));
    let tx = null, tz = null;
    if (matchingNext && Number.isFinite(pending.sandbox?.x) && Number.isFinite(pending.sandbox?.z)) {
      tx = pending.sandbox.x; tz = pending.sandbox.z;
    } else if (matchingNext && Number.isFinite(pending.def?.start?.x) && Number.isFinite(pending.def?.start?.z)) {
      tx = pending.def.start.x; tz = pending.def.start.z;
    } else {
      const livePos = g.live?.field?.() || g.live?.player?.();
      if (Number.isFinite(livePos?.x) && Number.isFinite(livePos?.z)) {
        tx = livePos.x; tz = livePos.z;
      }
    }
    const [ox, oz] = source.origin || [0, 0];
    const lx = tx !== null ? tx - ox : (doc.width || 1) * 16;
    const lz = tz !== null ? tz - oz : (doc.height || 1) * 16;
    const tileX = Math.floor(lx), tileZ = Math.floor(lz);
    const tile = doc.tiles?.[`${tileX},${tileZ}`];
    const bx = Math.floor(tileX / 32), bz = Math.floor(tileZ / 32);
    const cell = bx >= 0 && bz >= 0 && bx < (doc.width || 0) && bz < (doc.height || 0)
      ? doc.cells?.[bz * doc.width + bx] : null;
    const py = Number.isFinite(tile?.height) ? tile.height : ((cell?.alt || 0) * 8);
    const px = lx * 16 + 8, pz = lz * 16 + 8;

    const landmark = matchingNext ? pending.def?.landmarkCamera : null;
    const ctrl = g.session?.ctrl;
    const ctrlScale = ctrl ? Atomics.load(ctrl, C.VIEW_SCALE) : 0;
    const ctrlZoom = ctrlScale > 0 ? 4096 / ctrlScale : 0;
    const ctrlYaw = ctrl ? Atomics.load(ctrl, C.VIEW_YAW) : 0;
    const ctrlPitch = ctrl ? Atomics.load(ctrl, C.VIEW_PITCH) : 0;
    const defZoom = matchingNext ? pending.def?.zoom : 0;
    const defaultZoom = typeof window !== 'undefined' && window.innerWidth < window.innerHeight ? 2.6 : 2;
    const zoom = Math.max(1, Math.min(8, Number(landmark?.zoom) || Number(defZoom) || ctrlZoom || defaultZoom));
    const yawUnits = Number.isFinite(landmark?.yaw) ? landmark.yaw : (matchingNext ? 0 : ctrlYaw);
    const pitchUnits = Number.isFinite(landmark?.pitch) ? landmark.pitch : (matchingNext ? 0 : ctrlPitch);
    const yawRad = (yawUnits * Math.PI * 2) / 65536;
    const pitchRad = Math.max(0.25, Math.min(1.42, 0.68 - (pitchUnits * Math.PI * 2) / 65536));
    const dist = 292;
    const rect = g.shell?.fieldRect?.() || g.shell?.topRect?.();
    const aspect = rect && rect.w > 0 && rect.h > 0
      ? rect.w / rect.h
      : (typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerWidth / window.innerHeight : 4 / 3);
    const cam = next.camera;
    cam.position.set(
      px + Math.sin(yawRad) * Math.cos(pitchRad) * dist,
      py + Math.sin(pitchRad) * dist + 12,
      pz + Math.cos(yawRad) * Math.cos(pitchRad) * dist,
    );
    cam.lookAt(px, py + 8, pz);
    cam.fov = Math.max(24, Math.min(110, 2 * Math.atan(0.205 * zoom) * 180 / Math.PI));
    cam.aspect = aspect;
    cam.near = 8;
    cam.far = 6000;
    cam.coordinateSystem = this.world.renderer.coordinateSystem;
    cam.updateMatrix();
    cam.updateMatrixWorld(true);
    cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
    cam.updateProjectionMatrix();
    next.warmFocus = {x: px, y: py, z: pz};
  }
  async prepare(source) {
    if (this.cacheSession !== this.game.session) {
      this.clearSceneCache();
      this.cacheSession = this.game.session;
    }
    const cacheKey = this.sceneCacheKey(source);
    const cached = this.sceneCache.get(cacheKey);
    if (cached) {
      cached.coverage = source.coverage || cached.coverage;
      if (cached.shadows.parked) cached.stats.shadowRestoreTiming = await this.world.warm(cached);
      return cached;
    }
    const next = await this.world.prepare(source, (prepared) => this.configureInitialCamera(prepared, source));
    try {
      next.actors = new WorldActors(next.scene, source.cat, this.game.session.mem.buffer, this.game.live.info.scenePtr, {origin: source.origin, fog: this.world.fog, rom: this.game.streamRom || source.cat?.rom});
      next.cursor = new WorldCursor(next.scene, source);
      next.fieldUI = new FieldUI(next.scene, this.world.fog);
      next.setResourceOwners({actors: next.actors, fieldUI: next.fieldUI});
      next.doc = source.doc;
      next.cacheKey = cacheKey;
      next.mapId = source.mapId ?? 538;
      next.clockPhase = source.clockPhase ?? null;
      next.coverage = source.coverage || null;
      return next;
    } catch (error) { this.discard(next); throw error; }
  }
  discard(next) {
    if (!next || this.sceneCache.has(next.cacheKey || next.doc)) return;
    next.actors?.dispose(); next.cursor?.dispose(); next.fieldUI?.dispose(); next.dispose();
  }
  refreshResourceStats() {
    const active = this.world.current;
    if (!active) return;
    active.updateResourceStats();
    const entries = [...this.sceneCache.values()];
    const cached = sumResourceStats(entries.map((entry) => entry.updateResourceStats()));
    active.stats.resourceScenes = {
      active: {count: 1, ...active.stats.resources},
      cached: {count: entries.length, retainedCount: Math.max(0, entries.length - 1), ...cached},
    };
  }
  activate(next) {
    this.pausedDraw = null;
    if (next) {
      const cacheKey = next.cacheKey || next.doc;
      this.sceneCache.delete(cacheKey);
      this.sceneCache.set(cacheKey, next);
      const previous = this.world.current;
      this.world.activate(next, {disposePrevious: false});
      if (previous && previous !== next) previous.shadows.park();
      this.actors = next.actors; this.cursor = next.cursor; this.fieldUI = next.fieldUI;
      this.activeMapId = next.mapId ?? 538;
      this.coverage = next.coverage || null;
      // A prepared scene may become active before the next animation tick.
      // Seed its actor source immediately when the native snapshot already
      // describes the same map, so the first modern frame has a camera.
      if (!next.actors.source.snapshot && (this.game.modernEdit || next.actors.source.hasSelf(this.activeMapId)))
        next.actors.read(performance.now());
      next.resetOfficeDoor();
      next.resetEventDoors();
      if (this.pendingDoorClose) {
        if (this.pendingDoorClose.map === next.mapId) {
          const [ox, oz] = next.actors.source.origin || [0, 0];
          next.triggerDoorCloseAt({x: this.pendingDoorClose.x - ox, z: this.pendingDoorClose.z - oz}, this.pendingDoorClose.frame);
        }
        this.pendingDoorClose = null;
      }
      while (this.sceneCache.size > this.sceneCacheLimit) {
        const [doc, entry] = this.sceneCache.entries().next().value;
        if (entry === this.world.current) {
          this.sceneCache.delete(doc);
          this.sceneCache.set(doc, entry);
          continue;
        }
        this.sceneCache.delete(doc);
        entry.actors?.dispose(); entry.cursor?.dispose(); entry.fieldUI?.dispose(); entry.dispose();
      }
    } else {
      this.world.current?.resetOfficeDoor();
      this.world.current?.resetEventDoors();
    }
    this.refreshResourceStats();
    this.awaitingReturn = false;
    this.previewReturn = false;
    this.returnDoor = null;
    this.lastHands = this.game.live?.handoffs();
    this.lastDoorStarts = this.game.live?.doorStarts();
    this.lastDoorCloses = this.game.live?.doorCloses();
    this.fieldUI.mesh.visible = false;
    this.loaded = true;
  }
  triggerOfficeDoor() {
    this.world.current?.triggerOfficeDoor(this.actors?.source.snapshot?.frame ?? 0);
  }
  consumeDoorClose(mapId, player, frame = this.actors?.source.snapshot?.frame ?? 0) {
    if (!Number.isInteger(mapId) || !player) return false;
    const [ox, oz] = this.actors?.source.origin || [0, 0];
    const local = {x: player.x - ox, z: player.z - oz};
    if (this.world.current && this.activeMapId === mapId && this.actors?.source.snapshot?.map === mapId
      && this.world.current.triggerDoorCloseAt(local, frame)) return true;
    this.pendingDoorClose = {map: mapId, x: player.x, z: player.z, frame};
    return false;
  }
  holdFrame(forceVisible = false) {
    const source = this.actors?.source, activeMap = this.activeMapId ?? 538;
    if (!this.loaded || !source?.snapshot || source.snapshot.map !== activeMap) {
      this.releaseFrame();
      return false;
    }
    this.previewReturn = false;
    this.holdVisible = forceVisible || !this.canvas.hidden;
    this.holdingFrame = true;
    this.holdRect = this.lastFieldRect || this.game.shell.topRect?.();
    this.holdStarted = performance.now();
    this.holdTick = this.actors?.source.snapshot?.frame ?? 0;
    this.holdScene = this.world.current;
    if (this.fieldUI) this.fieldUI.mesh.visible = false;
    return this.holdVisible;
  }
  releaseFrame() { this.holdingFrame = false; this.holdScene = null; this.holdRect = null; this.holdVisible = false; }
  suspend() {
    if (this.game.session?.hw) Atomics.store(this.game.session.ctrl, C.VIEW_HW, 1);
    if (this.holdingFrame) return;
    this.loaded = false;
    this.previewReturn = false;
    this.canvas.hidden = true;
  }
  captureCompatibility(frame) {
    this.compatibilityRevision++;
    const r = new Uint32Array(frame.buffer, frame.byteOffset + GPU_OFFSET, 16);
    const state = this.game.ui.read(), flags = state?.flags || 0;
    const fieldFrame = (flags & UI.FIELD) && !(flags & (UI.NATIVE | UI.BATTLE | UI.ROOT));
    const sceneRain = !!(this.world.current?.rain && (flags & UI.FIELD) && !(flags & (UI.NATIVE | UI.BATTLE)));
    if (this.loaded && !this.holdingFrame) this.fieldUI?.capture(frame, {suppressNativeRain: sceneRain});
    const total = r[1] >>> 0, sceneOffset = r[3] >>> 0;
    let fogState = null;
    const mapChanged = state?.mapId !== undefined && state.mapId !== (this.activeMapId ?? 538);
    if (fieldFrame && !mapChanged && r[0] === 0x31474748 && sceneOffset && sceneOffset + 48 * 4 <= total) {
      const scene = new Uint32Array(frame.buffer, frame.byteOffset + GPU_OFFSET + sceneOffset, 48);
      if (scene[0] === 0x31534748 && scene[44] === 1) {
        fogState = {enabled: true, flags: scene[4], color: scene[8], offset: scene[9], shift: scene[10],
          density: new Uint8Array(frame.buffer, frame.byteOffset + GPU_OFFSET + sceneOffset + 34 * 4, 34)};
      }
    }
    // the map's own fog (doc.settings.fog, world-fog.mjs mapFogState), in place of the native field's
    const ownFog = fieldFrame && !mapChanged && mapFogState(this.world.current?.doc?.settings?.fog);
    this.world.fog.capture(ownFog || fogState);
    this.compatibilityOnly = r[0] === 0x31474748 && !(r[2] & 1) && !sceneRain;
    this.reducedFrame = r[0] === 0x31474748 && (r[2] & 1) && r[3]
      && new Uint32Array(frame.buffer, frame.byteOffset + GPU_OFFSET + r[3] + 44*4, 1)[0] === 1;
  }
  visible() {
    const g = this.game, state = g.ui.read();
    const mapId = this.activeMapId ?? 538;
    return g.session === g.shell.session && this.loaded && !this.awaitingReturn && !this.compatibilityOnly
      && this.actors?.source.snapshot?.map === state?.mapId && g.ready && !g.applying && (g.mode === 'play' || g.modernEdit) && g.shell.sceneVisible()
      && state?.mapId === mapId
      && (this.reducedFrame || ((state.flags & UI.FIELD) && !(state.flags & (UI.NATIVE | UI.BATTLE))));
  }
  returnReady(state) {
    const snapshot = this.actors?.source.snapshot;
    if (snapshot?.map !== 538 || !(state.flags & UI.FREE)) return false;
    const self = this.actors.source.actors().find(actor => actor.id === snapshot.self);
    const player = this.game.live.player();
    const door = this.returnDoor || (self && {x: self.position[0] / 16, z: self.position[2] / 16});
    return !!door && !!player && this.actors.source.hasSelf(538)
      && Math.abs(door.x - player.x) <= 2 && Math.abs(door.z - player.z) <= 2;
  }
  update() {
    // Editor Play parks the game's native session. Its UI map must not become
    // a door/return event in the parked scene while the editor owns the shell.
    if (this.game.session !== this.game.shell.session) {
      this.canvas.hidden = true;
      return;
    }
    const g = this.game, top = g.shell.topRect?.(),
      rect = this.holdingFrame ? this.holdRect : g.modernEdit ? top : g.shell.fieldRect?.() || top, now = performance.now();
    const state = g.ui.read();
    const hands = g.live?.handoffs();
    const doorStarts = g.live?.doorStarts();
    const doorCloses = g.live?.doorCloses();
    const activeMap = this.activeMapId ?? 538;
    const nativeDoorTransition = this.lastDoorStarts !== undefined && doorStarts > this.lastDoorStarts;
    const nativeDoorClose = this.lastDoorCloses !== undefined && doorCloses > this.lastDoorCloses;
    // A native special step owns the warp and its sound. Start the matching
    // authored door clip while the outdoor scene is still the active source.
    // The previous map id separates entry from the later interior return.
    if (this.loaded && this.lastMapId === 538 && this.lastHands !== undefined && hands > this.lastHands
      && this.actors?.source.snapshot?.map === 538) {
      const at = g.live?.inside?.() || g.live?.player?.();
      this.world.current?.triggerDoorAt(at, this.actors.source.snapshot.frame);
    }
    if (this.loaded && !this.awaitingReturn && this.lastMapId === this.activeMapId
      && state?.mapId === this.activeMapId && nativeDoorTransition
      && this.actors?.source.snapshot?.map === this.activeMapId) {
      const at = g.live?.field?.() || g.live?.player?.(), [ox, oz] = this.actors.source.origin || [0, 0];
      if (at) this.world.current?.triggerDoorAt({x: at.x - ox, z: at.z - oz}, this.actors.source.snapshot.frame);
    }
    if (this.loaded && nativeDoorTransition && this.lastMapId === activeMap && state?.mapId !== activeMap
      && this.actors?.source.snapshot?.map === activeMap) {
      const at = g.live?.field?.() || g.live?.player?.(), [ox, oz] = this.actors.source.origin || [0, 0];
      if (at) this.world.current?.triggerDoorAt({x: at.x - ox, z: at.z - oz}, this.actors.source.snapshot.frame);
    }
    if (nativeDoorClose) {
      const at = g.live?.field?.() || g.live?.player?.(), sourceMap = state?.mapId;
      if (at && Number.isInteger(sourceMap)) {
        const frame = this.actors?.source.snapshot?.frame ?? 0;
        this.consumeDoorClose(sourceMap, at, frame);
      }
    }
    if (this.loaded && state?.mapId !== 538 && g.live?.inside() && !g.live.away()
      && (nativeDoorTransition || this.lastHands !== undefined && hands > this.lastHands)
      && this.actors?.source.snapshot?.map === 538) {
      const player = g.live.field?.() || g.live.player();
      const warp = g.cat.events(state.mapId).warps.find(w => w.x === player.x && w.z === player.z);
      if ([1, 2].includes(g.data.maps[warp?.map]?.mapType)) {
        this.previewReturn = true;
        this.returnDoor = g.live.inside();
        this.previewStarted = now;
        this.previewTick = this.actors.source.snapshot.frame;
      }
    }
    this.lastHands = hands;
    this.lastDoorStarts = doorStarts;
    this.lastDoorCloses = doorCloses;
    if (this.lastMapId === 538 && state?.mapId !== 538) this.awaitingReturn = true;
    this.lastMapId = state?.mapId;
    if (this.pendingDoorClose && state?.mapId === this.pendingDoorClose.map
      && this.actors?.source.snapshot?.map === this.pendingDoorClose.map) {
      const at = g.live?.field?.() || g.live?.player?.(), [ox, oz] = this.actors.source.origin || [0, 0];
      if (at && this.world.current?.triggerDoorCloseAt({x: at.x - ox, z: at.z - oz},
        this.pendingDoorClose.frame ?? this.actors.source.snapshot.frame)) this.pendingDoorClose = null;
    }
    if (this.awaitingReturn && state?.mapId === 538 && this.returnReady(state)) {
      this.awaitingReturn = false;
      this.previewReturn = false;
      this.returnDoor = null;
    }
    const mapId = this.activeMapId ?? 538;
    if (this.loaded && !this.holdingFrame && !g.applying && state?.mapId === mapId && !this.awaitingReturn
      && (g.modernEdit || this.actors?.source.hasSelf(mapId))) this.actors.read(now);
    this.refreshResourceStats();
    // Keep native scenery until its outdoor player and scene snapshot agree.
    // A native interior reports map 538 before its return position is ready.
    const bootOwns = g.bootModern && !g.firstPlayable && state?.mapId === g.bootMapId && (state.flags & UI.FIELD);
    const owns = bootOwns || (this.loaded && !g.applying && !this.awaitingReturn && state?.mapId === activeMap);
    if (g.session === g.shell.session && g.session.hw) Atomics.store(g.session.ctrl, C.VIEW_HW, owns ? 3 : 1);
    const preview = this.previewReturn && this.loaded && this.actors?.source.snapshot?.map === 538
      && g.ready && !g.applying && (g.mode === 'play' || g.modernEdit) && g.shell.sceneVisible();
    const visible = (this.holdingFrame ? this.holdVisible && this.world.current === this.holdScene
      : preview || this.visible()) && rect;
    if (this.canvas.hidden && visible) this.pausedDraw = null;
    this.canvas.hidden = !visible;
    if (!visible) return;
    const source = this.actors?.source, snapshot = source?.snapshot;
    if (!snapshot) { this.canvas.hidden = true; return; }
    if (!this.holdingFrame && this.visible()) this.lastFieldRect = { ...rect };
    if (preview) this.fieldUI.mesh.visible = false;
    const parent = frameRect(g.viewEl);
    Object.assign(this.canvas.style, {left: `${rect.x - parent.left}px`, top: `${rect.y - parent.top}px`, width: `${rect.w}px`, height: `${rect.h}px`});
    const blend = source.blend(now);
    // the scene fills the field (the game window's width); positive widen works on both landscape (>1) and portrait (<1)
    const widen = top && top.w > 0 && rect.h > 0 ? (rect.w * top.h) / (rect.h * top.w) : 1;
    const dpr = effectiveDpr();
    const width = Math.round(rect.w * dpr), height = Math.round(rect.h * dpr);
    // Pause stops the native producer, not requestAnimationFrame. Retain the
    // settled image instead of submitting the same world to the GPU each tick.
    // A final framebuffer, resize, scene change or active shared beacon still
    // needs a draw. Transition frames keep their existing animation clock.
    const paused = g.session.paused && blend === 1 && !this.holdingFrame && !preview
      && !this.world.current.beacon?.root.visible && !this.world.current.traffic?.root.visible;
    const drawn = this.pausedDraw;
    if (paused && drawn?.scene === this.world.current && drawn.snapshot === snapshot
      && drawn.compatibility === this.compatibilityRevision
      && drawn.width === width && drawn.height === height && drawn.widen === widen) return;
    this.world.camera.widen = widen;this.fieldUI.setViewport(widen, rect.w, rect.h);
    this.world.camera.setSnapshot(snapshot.camera, this.world.renderer.coordinateSystem, blend);
    this.world.assets.yaw.value = this.world.camera.yaw;
    this.world.current.update(this.holdingFrame ? this.holdTick + (now - this.holdStarted) / source.stepMs
      : preview ? this.previewTick + (now - this.previewStarted) / source.stepMs
      : Math.max(0, snapshot.frame - 1 + blend), snapshot.lighting, snapshot.propAnimations);
    this.actors.update(this.world.camera, blend);
    this.cursor.update(snapshot);
    this.world.stats.actors = this.actors.stats.actors;
    this.world.stats.actorAssets = this.actors.stats.assets;
    this.world.stats.sceneTick = snapshot.frame;
    this.world.render(width, height);
    this.pausedDraw = paused ? {scene: this.world.current, snapshot, compatibility: this.compatibilityRevision,
      width, height, widen} : null;
    g.markPlayable?.();
  }
  labelPoint(slot) {
    if(!this.visible())return undefined;
    const id=slot<0?this.actors.source.snapshot.self:0x400+slot;
    return this.actors.labelPoint(id,this.world.camera);
  }
  dispose() {
    if (this.game.session?.hw) Atomics.store(this.game.session.ctrl, C.VIEW_HW, 1);
    this.clearSceneCache();
    this.world.dispose();
    this.canvas.remove();
  }
}
