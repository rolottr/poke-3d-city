import {PlaneGeometry, Mesh, MeshBasicNodeMaterial, Vector3, DoubleSide, GreaterDepth,
  DataTexture, RGBAFormat, SRGBColorSpace, NearestFilter} from 'three/webgpu';
import {uniform, texture, uv, vec2, vec3} from 'three/tsl';
import {SceneSource} from './scene-source.mjs';
import {ActorAssets} from './actor-assets.mjs';
import {silhouetteBlend} from './output-blend.mjs';
import {emoteOf, emotePixels, emoteHop, loadRomEmotes, EMOTE_SIZE, EMOTE_LIFT, EMOTE_TOWARD} from './world-emotes.mjs';

export class WorldActors {
  constructor(scene, catalogue, memory, pointer, {origin = [0, 0], fog = null, rom = catalogue?.rom} = {}) {
    this.scene = scene;
    this.source = new SceneSource(memory, pointer, {origin});
    this.fog = fog;
    this.assets = new ActorAssets(catalogue, {rom});
    this.actors = new Map();
    this.geometry = new PlaneGeometry(1, 1);
    this.shadowMaterial = new MeshBasicNodeMaterial({color: 0x202834, transparent: true, depthWrite: false});
    this.shadowMaterial.opacityNode = uv().sub(0.5).length().mul(2).oneMinus().clamp(0,1).pow(1.5).mul(0.24);
    this.stats = {actors: 0, assets: 0};
    this.label = new Vector3();
    this.cameraUp = new Vector3();
    this.emoteMaterials = new Map(); // '!' and '?': the icon over a person during a scene's emote step (world-emotes.mjs)
    this.emoteOffset = new Vector3();
    // the game's own icons, decoded from the ROM the page runs; the hand-drawn ones stand in until then or if it fails
    this.romEmotes = null;this.stats.emotes = 'fallback';
    if (rom) loadRomEmotes(rom).then(pixels => {
      if (this.disposed) return;
      this.romEmotes = pixels;this.stats.emotes = 'rom';
      for (const [kind, {map}] of this.emoteMaterials) if (pixels[kind]) {map.image.data = pixels[kind];map.needsUpdate = true;}
    }).catch(error => {this.stats.emotes = 'fallback';console.warn(`The emote icons of the ROM did not load: ${error.message}`);});
  }
  /** The material of an emote icon (made on first use). */
  emoteMaterial(kind) {
    let entry = this.emoteMaterials.get(kind);
    if (!entry) {
      const map = new DataTexture(this.romEmotes?.[kind] || emotePixels(kind), EMOTE_SIZE, EMOTE_SIZE, RGBAFormat);
      map.colorSpace = SRGBColorSpace;map.minFilter = map.magFilter = NearestFilter;map.flipY = false;map.needsUpdate = true;
      const sample = texture(map, vec2(uv().x, uv().y.oneMinus()));
      const material = new MeshBasicNodeMaterial({side: DoubleSide, alphaTest: 0.5, transparent: true, depthTest: false, depthWrite: false});
      material.colorNode = sample.rgb;material.opacityNode = sample.a;
      entry = {map, material};this.emoteMaterials.set(kind, entry);
    }
    return entry.material;
  }
  create(state) {
    const asset = this.assets.get(state);
    if (!asset) return null; // its image streams (actor-assets.mjs stream)
    const layer = uniform(0, 'int'), imageScale = uniform(new Vector3(1,1,0));
    const sample = texture(asset.texture, vec2(uv().x, uv().y.oneMinus()).mul(imageScale.xy)).depth(layer);
    const material = new MeshBasicNodeMaterial({side: DoubleSide, alphaTest: 1/255, depthWrite: true});
    material.colorNode = sample.rgb;material.opacityNode = sample.a;
    const mesh = new Mesh(this.geometry, material);
    this.fog?.attach(material, true);
    mesh.renderOrder = 2;
    // Blend against scenery depth before any solid actor is drawn. Drawing the
    // silhouette afterwards also marks actors hidden by their own card or by a
    // follower, which gives clear sprites unwanted blue patches.
    const outlineMaterial = new MeshBasicNodeMaterial({side: DoubleSide, depthWrite: false, depthFunc: GreaterDepth, alphaTest: 1/255});
    outlineMaterial.colorNode = vec3(0.12,0.25,0.65);outlineMaterial.opacityNode = sample.a.mul(0.55);
    const silhouette = new Mesh(this.geometry, outlineMaterial);silhouette.renderOrder = 1;
    this.fog?.attach(outlineMaterial, true);
    silhouetteBlend(outlineMaterial); // after the fog: it blends the fogged colour
    const shadow = new Mesh(this.geometry, this.shadowMaterial);shadow.rotation.x = -Math.PI/2;shadow.renderOrder = 1;
    const actor = {mesh, material, silhouette, outlineMaterial, shadow, offset: new Vector3(), asset, layer, imageScale, previous: new Vector3(...state.position), next: new Vector3(...state.position), state,
      version: 0, signature: new Float64Array(15).fill(NaN)};
    // static between changes: update() counts every change of what these draws read in staticVersion (world-renderer.mjs)
    for (const m of [mesh, silhouette, shadow]) { m.static = true; m.userData.staticVersion = 0; }
    this.scene.add(mesh, silhouette, shadow);
    return actor;
  }
  read(now) {
    if (!this.source.read(now)) return;
    const snapshot = this.source.snapshot;
    if (!snapshot.count) return;
    if (this.epoch !== snapshot.epoch) {this.clear();this.epoch = snapshot.epoch;}
    const alive = new Set();
    for (const state of this.source.actors()) {
      if (state.frame < 0) throw new Error(`Actor ${state.sprite} uses unsupported animation mode ${state.mode}.`);
      alive.add(state.id);
      let actor = this.actors.get(state.id);
      // a new look, or the same look with full-colour art that arrived since (actor-assets.mjs retire)
      if (actor && (actor.state.asset !== state.asset || actor.state.style !== state.style || actor.asset.stale)) {this.remove(state.id);actor = null;}
      if (!actor) {actor = this.create(state);if (!actor) continue;this.actors.set(state.id, actor);}
      actor.previous.copy(actor.next);actor.next.set(...state.position);
      if (actor.previous.distanceToSquared(actor.next) > 128*128) actor.previous.copy(actor.next);
      actor.state = state;
      const {asset} = actor;
      const frame = asset.frames.length === 1 ? 0 : state.frame;
      const image = asset.frames[frame];
      if (!image || state.palette < 0 || state.palette >= asset.palettes) throw new Error(`Invalid actor image ${state.asset}:${state.frame}:${state.palette}.`);
      actor.layer.value = state.palette * asset.frames.length + frame;
      const emote = emoteOf(state);
      if (emote && !actor.emote) {actor.emote = new Mesh(this.geometry, this.emoteMaterial(emote));actor.emote.renderOrder = 9000;actor.emote.frustumCulled = false;actor.emote.visible = false;this.scene.add(actor.emote);}
      if (actor.emote) {
        if (emote) {if (!actor.emote.visible) actor.emoteFrom = snapshot.frame;actor.emote.material = this.emoteMaterial(emote);actor.emoteFrames = snapshot.frame - actor.emoteFrom;}
        actor.emote.visible = !!emote;
      }
      actor.imageScale.value.set(image.w/asset.width,image.h/asset.height,0);
    }
    for (const id of this.actors.keys()) if (!alive.has(id)) this.remove(id);
    this.assets.flush();
    this.stats.actors = this.actors.size;this.stats.assets = this.assets.assets.size;
    this.stats.artAssets = [...this.assets.assets.values()].filter((asset) => asset.art).length;
  }
  update(camera, blend) {
    // Keep the card vertical in the world. Tilting it with the camera pushes
    // its head behind walls even when the feet stand in front of a doorway.
    // Compensate the screen height without moving the ground anchor. The small
    // floor protects this projection at a near-vertical camera angle.
    this.cameraUp.set(0,1,0).applyQuaternion(camera.quaternion);
    const heightScale = 1 / Math.max(0.1, Math.abs(this.cameraUp.y));
    for (const actor of this.actors.values()) {
      const {mesh, state} = actor, [x,y,w,h] = state.bounds;
      mesh.rotation.set(0,camera.yaw,0);
      mesh.scale.set(w*state.scale[0],h*state.scale[1]*heightScale,state.scale[2]);
      // The imported rectangle's origin is at the feet, not at its centre.
      mesh.position.lerpVectors(actor.previous, actor.next, blend);
      const centre = actor.offset.set((x+w/2)*state.scale[0],(y+h/2)*state.scale[1]*heightScale,0).applyQuaternion(mesh.quaternion);
      actor.shadow.position.copy(mesh.position);actor.shadow.position.y = state.groundY + 0.25;
      actor.shadow.scale.set(w*state.scale[0]*0.6,w*state.scale[0]*0.36,1);
      mesh.position.add(centre);
      actor.silhouette.position.copy(mesh.position);actor.silhouette.quaternion.copy(mesh.quaternion);actor.silhouette.scale.copy(mesh.scale);
      this.count(actor);
      if (actor.emote?.visible) {
        // the game's placement (world-emotes.mjs): a billboard (its model's SBC has BB) anchored 32 world units over
        // the feet, after its hop, and 1 toward the camera. Only its own height stretches like the card's (a billboard
        // keeps its 16 pixels on screen); the lift is a world height, as in the game.
        actor.emote.rotation.copy(mesh.rotation);actor.emote.scale.set(EMOTE_SIZE, EMOTE_SIZE * heightScale, 1);
        actor.emote.position.lerpVectors(actor.previous, actor.next, blend);
        actor.emote.position.y += EMOTE_LIFT + emoteHop(actor.emoteFrames) + EMOTE_SIZE / 2 * heightScale;
        actor.emote.position.add(this.emoteOffset.set(0, 0, EMOTE_TOWARD).applyQuaternion(mesh.quaternion));
      }
    }
  }
  // A new staticVersion when the card, its silhouette or its shadow moves, turns or scales, or the image changes.
  count(actor) {
    const {mesh, shadow, signature: s} = actor, v = [mesh.position.x, mesh.position.y, mesh.position.z, mesh.rotation.y, mesh.scale.x, mesh.scale.y, mesh.scale.z,
      shadow.position.x, shadow.position.y, shadow.position.z, shadow.scale.x, shadow.scale.y, actor.layer.value, actor.imageScale.value.x, actor.imageScale.value.y];
    let same = true;
    for (let i = 0; i < 15; i++) if (s[i] !== v[i]) { same = false; s[i] = v[i]; }
    if (same) return;
    actor.version++;
    for (const m of [mesh, actor.silhouette, shadow]) m.userData.staticVersion = actor.version;
  }
  labelPoint(id, camera) {
    const actor=this.actors.get(id);if(!actor)return null;
    const frame=actor.asset.frames[actor.asset.frames.length===1?0:actor.state.frame];
    const top=actor.asset.tops[actor.layer.value];
    actor.mesh.updateMatrixWorld(true);
    const point=this.label.set(0,0.5-top/frame.h,0).applyMatrix4(actor.mesh.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
    if(point.z>=0)return null;
    point.applyMatrix4(camera.projectionMatrix);
    return {x:(point.x*(camera.widen||1)+1)*128,y:(1-point.y)*96-1};
  }
  remove(id) {const actor=this.actors.get(id);if(!actor)return;this.scene.remove(actor.mesh,actor.silhouette,actor.shadow);if(actor.emote)this.scene.remove(actor.emote);actor.material.dispose();actor.outlineMaterial.dispose();this.actors.delete(id);}
  clear() {for (const id of this.actors.keys()) this.remove(id);}
  dispose() {this.disposed = true;this.clear();this.geometry.dispose();this.shadowMaterial.dispose();this.assets.dispose();for (const {map, material} of this.emoteMaterials.values()) {map.dispose();material.dispose();}this.emoteMaterials.clear();}
}
