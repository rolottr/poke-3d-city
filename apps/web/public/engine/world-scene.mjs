import {Scene, InstancedMesh, Mesh, Matrix4, Vector3, Color, HemisphereLight, DirectionalLight, Box3} from 'three/webgpu';
import {WorldCamera} from './world-camera.mjs';
import {WorldAssets} from './world-assets.mjs';
import {RainField} from './rain.mjs';
import {CloudField} from './world-clouds.mjs';
import {WorldTraffic} from './world-traffic.mjs';
import {SFSurfaces,hasSFSurfaces} from './sf-surfaces.mjs';
import {WorldFrontages} from './sf-frontages.mjs';
import {resourceStats} from './resource-stats.mjs';
import {WorldShadows} from './world-shadows.mjs';
import {WorldLighting} from './world-lighting.mjs';
import {WorldBatches} from './world-batches.mjs';

// The revision of everything that can change a moving caster's shadow: its
// pose, its animated texture or UV matrix (the shadow pass reads the colour
// alpha), and its deformed vertices. Each part only grows.
function casterRevision(rig, node, material, deformation) {
  const pose = rig.moving[node] ? rig : null, animation = material.userData.alphaAnimation ? material.userData.animation : null;
  return () => (pose?.revision || 0) + (animation?.revision || 0) + (deformation?.version || 0);
}

export function isMobileViewport() {
  return typeof window !== 'undefined'
    && (!!window.matchMedia?.('(pointer: coarse)')?.matches
      || window.innerWidth <= 840);
}

// A prepared scene owns all map resources. It can fail without changing the
// displayed scene, and can remain in memory during a visit to an interior.
export class WorldScene {
  constructor(source, fog) {
    this.sky = new HemisphereLight(0xe5f3ff, 0xb3aa89, 2.0);
    this.sun = new DirectionalLight(0xfff1dc, 1.6);
    this.sun.castShadow = true;
    const mobile = isMobileViewport();
    const shadowSize = mobile ? 2048 : 4096;
    const dynamicShadowSize = mobile ? 1024 : 4096;
    this.sun.shadow.mapSize.set(shadowSize, shadowSize);
    Object.assign(this.sun.shadow.camera, {left: -1600, right: 1600, top: 1600, bottom: -1600, near: 1, far: 6000});
    this.sun.shadow.normalBias = shadowSize < 4096 ? 0.8 : 0.4;
    this.sun.shadow.bias = -0.00005;
    this.sun.shadow.autoUpdate = false;
    this.shadows = new WorldShadows(this.sun, {dynamicMapSize: dynamicShadowSize});
    this.disposed = false;
    this.scene = new Scene();
    this.scene.background = new Color(source.doc.settings.sceneBackground || '#000000');
    this.camera = new WorldCamera();
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;
    this.fog = fog;
    this.lighting = new WorldLighting(source);
    this.assets = new WorldAssets(fog, this.lighting);
    this.batches = new WorldBatches(this.lighting, fog);
    this.absorbedTextures = new Set();
    this.traffic = source.doc.traffic ? new WorldTraffic(this.scene, source.doc) : null;
    this.moving = []; this.deforming = []; this.placement = new Matrix4();
    this.billboards = []; this.billboardScale = new Vector3(); this.billboardPosition = new Vector3();
    this.officeDoor = {startedAt: null, progress: 0, leaves: []};
    this.eventDoors = [];
    this.stats = {objects: 0, instances: 0, triangles: 0};
    this.resourceOwners = null;
    this.resourceStatsSignature = null;
    try {
      this.populate(source);
      this.sfSurfaces=hasSFSurfaces(source.doc) ? new SFSurfaces(this.scene,source.doc,this.assets,source) : null;
      for(const material of this.sfSurfaces?.nativeMaterials||[])this.absorbedTextures.delete(material.userData.texture);
      this.frontages=source.doc.streetfronts?.length ? new WorldFrontages(this.scene,source.doc,this.shadows) : null;
    }
    catch (error) { this.dispose(); throw error; }
  }
  populate(source) {
    this.stats.objects = 0; this.stats.instances = 0;
    this.stats.singletonMeshes = 0; this.stats.instancedMeshes = 0; this.stats.groundStaticMeshes = 0;
    const cx = source.doc.width * 256, cz = source.doc.height * 256;
    this.sun.position.set(cx - 1000, 2000, cz - 700);
    this.sun.target.position.set(cx, 0, cz);
    this.scene.add(this.sky, this.sun, this.sun.target);
    this.sun.shadow.needsUpdate = true;
    const matrix = new Matrix4();
    for (const {draws, positions, door} of this.assets.city(source).values()) {
      if (door && draws.length) {
        const eventRigs = draws[0].eventRigs || {open: draws[0].rig, close: null};
        const event = { ...door, openRig: eventRigs.open, closeRig: eventRigs.close,
          activeRig: eventRigs.open, phase: 'closed', startedAt: null, lastTime: -1, items: [] };
        for (const {geometry, material, rig, node, deformation} of draws) {
          for (const position of positions) {
            const mesh = new Mesh(geometry, material);
            mesh.matrixAutoUpdate = false;
            mesh.matrix.copy(matrix.makeTranslation(...position)).multiply(rig.world[node]);
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            this.shadows.add(mesh, true);
            event.items.push({mesh, position: [...position], node});
            this.scene.add(mesh);
            this.stats.objects++;
            this.stats.instances++;
          }
        }
        this.eventDoors.push(event);
        continue;
      }
      for (const {geometry, material, rig, node, deformation, billboard, groundStatic} of draws) {
        if (billboard) {
          for (const position of positions) {
            const mesh = new Mesh(geometry, material);
            mesh.matrixAutoUpdate = false;
            mesh.matrix.copy(matrix.makeTranslation(...position)).multiply(rig.world[node]);
            this.billboards.push({mesh, rig, node, position, mode: billboard});
            this.scene.add(mesh); this.stats.objects++; this.stats.instances++;
          }
          continue;
        }
        if (material.name === 'entry_left' || material.name === 'entry_right') {
          // The Aqua source model has two separate sliding leaves. Keep their
          // transforms per entrance so a story event can move only this door.
          const bounds = geometry.boundingBox;
          const sign = material.name === 'entry_left' ? -1 : 1;
          const dx = sign * (bounds.max.x - bounds.min.x);
          const dz = sign * (bounds.max.z - bounds.min.z);
          for (const position of positions) {
            const mesh = new Mesh(geometry, material);
            mesh.matrixAutoUpdate = false;
            mesh.matrix.copy(matrix.makeTranslation(...position)).multiply(rig.world[node]);
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            this.shadows.add(mesh, true);
            this.officeDoor.leaves.push({mesh, base: mesh.matrix.clone(), dx, dz});
            this.scene.add(mesh);
            this.stats.objects++;
            this.stats.instances++;
          }
          continue;
        }
        if (geometry.hasAttribute('treePivot')) {
          // Card pivots are model-local. Keep the object transform outside the
          // card shader; InstancedMesh applies its transform before positionNode.
          for (const position of positions) {
            const mesh = new Mesh(geometry, material);
            mesh.matrixAutoUpdate = false;
            mesh.matrix.copy(matrix.makeTranslation(...position)).multiply(rig.world[node]);
            mesh.static = true; // the card's turn comes from the shared yaw uniform
            this.scene.add(mesh);
            this.stats.objects++;
            this.stats.instances++;
          }
          continue;
        }
        const castShadow = !material.transparent && !/(water|mizu|sea|_un|kage|shadow)/i.test(material.name);
        const movingShadow = rig.moving[node] || material.userData.alphaAnimation || !!deformation;
        if (material.userData.batch && !movingShadow && !geometry.index) {
          this.batches.add(geometry, material, positions.map(p => new Matrix4().makeTranslation(...p).multiply(rig.world[node])), castShadow);
          this.stats.instances += positions.length;
          continue;
        }
        const isStatic = !deformation && !rig.moving[node];
        let mesh;
        if (isStatic && positions.length === 1) {
          // Single-instance static draws use plain Mesh so Three.js shares NodeBuilderState
          // across draws with the same material and attribute layout (avoiding per-uuid
          // InstancedMesh shader graph duplication, e.g. ground grass fringes).
          mesh = new Mesh(geometry, material);
          mesh.matrixAutoUpdate = false;
          mesh.matrix.copy(matrix.makeTranslation(...positions[0]).multiply(rig.world[node]));
          mesh.matrixWorldNeedsUpdate = true;
          if (groundStatic || geometry.userData?.groundStatic) {
            mesh.userData.groundStatic = true;
            this.stats.groundStaticMeshes++;
          }
          this.stats.singletonMeshes++;
        } else {
          mesh = new InstancedMesh(geometry, material, positions.length);
          // the instance matrices place the parts; the object's own matrix stays the identity
          mesh.matrixAutoUpdate = false;
          positions.forEach((p, i) => mesh.setMatrixAt(i, matrix.makeTranslation(...p).multiply(rig.world[node])));
          mesh.instanceMatrix.needsUpdate = true;
          mesh.computeBoundingSphere();
          if (deformation) this.deforming.push({mesh, deformation, version: deformation.version});
          if (rig.moving[node]) this.moving.push({mesh, rig, node, positions, revision: rig.revision});
          this.stats.instancedMeshes++;
        }
        mesh.castShadow = castShadow;
        this.shadows.add(mesh, movingShadow, movingShadow && casterRevision(rig, node, material, deformation));
        mesh.receiveShadow = true;
        // fixed scenery: its matrices never change, and its material values change only with its animation's version
        // (world-renderer.mjs staticRefresh)
        mesh.static = isStatic;
        this.scene.add(mesh);
        this.stats.objects++;
        this.stats.instances += positions.length;
      }
    }
    // Source textures that only batched parts use never reach the GPU.
    const kept = new Set();
    this.scene.traverse(({material}) => {
      if (!material) return;
      kept.add(material.userData.texture);
      for (const image of material.userData.animation?.images || []) kept.add(image.texture);
    });
    for (const mesh of this.batches.build()) {
      this.shadows.add(mesh, false);
      this.scene.add(mesh);
      this.stats.objects++;
    }
    for (const group of this.batches.groups.values()) for (const map of group.layers.keys()) if (!kept.has(map)) this.absorbedTextures.add(map);
    this.stats.batches = this.batches.stats();
    this.shadows.prepare(new Box3().setFromObject(this.scene).min.y);
    this.camera.position.set(cx, 1200, cz + 1200);
    this.camera.lookAt(cx, 0, cz);
    this.camera.updateMatrix();
    this.camera.updateMatrixWorld(true);
    if (source.doc.settings.weather === 1) {
      this.rain = new RainField(this.scene, this.fog);
      this.rain.update(0, this.camera);
      this.stats.objects++;
      this.stats.instances += this.rain.mesh.count;
    }
    // a map's low cloud banks (doc.settings.clouds, world-clouds.mjs)
    if (source.doc.settings.clouds) {
      this.clouds = new CloudField(this.scene, source.doc, source.doc.settings.clouds);
      this.clouds.update(0, this.camera);
      this.stats.objects++;
      this.stats.instances += this.clouds.count;
    }
  }
  setResourceOwners(owners) {
    this.resourceOwners = owners;
    this.resourceStatsSignature = null;
    this.updateResourceStats();
  }
  updateResourceStats() {
    const actors = this.resourceOwners?.actors;
    const actorAssets = actors?.assets?.assets;
    const signature = `${this.shadows.parked ? 1 : 0}:${actorAssets?.size || 0}:${actors?.actors?.size || 0}:${this.assets.textures.size}:${this.assets.materials.size}`;
    if (this.resourceStatsSignature === signature && this.stats.resources) return this.stats.resources;
    const geometries = [], extraBuffers = [], materials = [], textures = [...this.assets.textures.values()]
      .filter(texture => !this.absorbedTextures.has(texture)).concat(this.batches.textures);
    this.scene.traverse((object) => {
      if (object.geometry) geometries.push(object.geometry);
      if (object.instanceMatrix) extraBuffers.push(object.instanceMatrix);
      if (object.isBatchedMesh) textures.push(object._matricesTexture, object._indirectTexture);
      if (object.instanceColor) extraBuffers.push(object.instanceColor);
      if (object.material) materials.push(...(Array.isArray(object.material) ? object.material : [object.material]));
    });
    if (actors?.geometry) geometries.push(actors.geometry);
    if (actors?.shadowMaterial) materials.push(actors.shadowMaterial);
    if (actors?.actors) for (const actor of actors.actors.values()) materials.push(actor.material, actor.outlineMaterial);
    if (actorAssets) for (const asset of actorAssets.values()) if (asset.texture) textures.push(asset.texture);
    const fieldTexture = this.resourceOwners?.fieldUI?.texture;
    if (fieldTexture) textures.push(fieldTexture);
    this.stats.resources = resourceStats({geometries, extraBuffers, textures, materials,
      shadowBytesLogical: this.shadows.stats().bytesLogical});
    this.resourceStatsSignature = signature;
    return this.stats.resources;
  }
  update(frame, lighting, propAnimations) {
    this.lighting.update(lighting);
    this.stats.lighting = this.lighting.stats;
    this.assets.update(frame, propAnimations);
    // SBC billboards keep their native position and axis lengths while the
    // camera owns their orientation. Ecruteak's light masks use full BB.
    for (const {mesh, rig, node, position, mode} of this.billboards) {
      this.placement.makeTranslation(...position).multiply(rig.world[node]);
      this.billboardPosition.setFromMatrixPosition(this.placement);
      this.billboardScale.setFromMatrixScale(this.placement);
      if (mode === 'full') mesh.matrix.copy(this.camera.matrixWorld);
      else {
        const e = this.camera.matrixWorld.elements;
        mesh.matrix.makeRotationY(Math.atan2(e[8], e[10]));
      }
      mesh.matrix.scale(this.billboardScale).setPosition(this.billboardPosition);
      mesh.matrixWorldNeedsUpdate = true;
    }
    this.rain?.update(frame, this.camera);
    this.clouds?.update(frame, this.camera);
    if (this.officeDoor.startedAt !== null) {
      const t = Math.max(0, Math.min(1, (frame - this.officeDoor.startedAt) / 12));
      const progress = t * t * (3 - 2 * t);
      if (progress !== this.officeDoor.progress) {
        this.officeDoor.progress = progress;
        for (const leaf of this.officeDoor.leaves) {
          leaf.mesh.matrix.copy(leaf.base);
          leaf.mesh.matrix.elements[12] += leaf.dx * progress;
          leaf.mesh.matrix.elements[14] += leaf.dz * progress;
          leaf.mesh.matrixWorldNeedsUpdate = true;
        }
        this.shadows.invalidate();
      }
    }
    for (const door of this.eventDoors) {
      if (door.startedAt === null || !door.activeRig) continue;
      const time = Math.max(0, Math.min(door.activeRig.duration - 1, frame - door.startedAt));
      if (time === door.lastTime) continue;
      door.lastTime = time;
      door.activeRig.update(time);
      this.applyEventDoor(door);
      if (time >= door.activeRig.duration - 1) {
        door.phase = door.phase === 'closing' ? 'closed' : 'open';
        door.startedAt = null;
      }
      this.shadows.invalidate();
    }
    for (const item of this.moving) {
      const {mesh, rig, node, positions} = item;
      if (item.revision === rig.revision) continue;
      item.revision = rig.revision;
      positions.forEach((p, i) => mesh.setMatrixAt(i, this.placement.makeTranslation(...p).multiply(rig.world[node])));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    }
    for (const item of this.deforming) if (item.version !== item.deformation.version) {
      item.mesh.computeBoundingSphere(); item.version = item.deformation.version;
    }
    this.stats.deformedMeshes = this.deforming.length;
    this.stats.materialAnimations = this.assets.animations.length;
    this.stats.movingMeshes = this.moving.length;
    this.shadows.update(this.camera);
    this.stats.shadows = this.shadows.stats();
  }
  updateTraffic(shared,visible){this.traffic?.update(shared,visible);}
  triggerOfficeDoor(frame) {
    if (this.officeDoor.leaves.length) this.officeDoor.startedAt = frame;
  }
  triggerDoorAt(player, frame) {
    const x = player?.x, z = player?.z;
    if (!Number.isFinite(x) || !Number.isFinite(z)) return false;
    let match = null;
    for (const door of this.eventDoors) {
      if (door.phase !== 'closed' || !Number.isFinite(door.x) || !Number.isFinite(door.z)) continue;
      const distance = (door.x - x) ** 2 + (door.z - z) ** 2;
      if (distance <= 1.5 ** 2 && (!match || distance < match.distance)) match = {door, distance};
    }
    if (!match) return false;
    const door = match.door;
    door.phase = 'opening';
    door.activeRig = door.openRig;
    door.startedAt = frame;
    door.lastTime = -1;
    door.activeRig.update(0);
    this.applyEventDoor(door);
    return true;
  }
  triggerDoorCloseAt(player, frame) {
    const x = player?.x, z = player?.z;
    if (!Number.isFinite(x) || !Number.isFinite(z)) return false;
    let match = null;
    for (const door of this.eventDoors) {
      if (door.phase === 'closing' || !Number.isFinite(door.x) || !Number.isFinite(door.z)) continue;
      const distance = (door.x - x) ** 2 + (door.z - z) ** 2;
      if (distance <= 1.5 ** 2 && (!match || distance < match.distance)) match = {door, distance};
    }
    if (!match) return false;
    const door = match.door;
    if (!door.closeRig) {
      door.phase = 'closed';
      door.activeRig = door.openRig;
      door.startedAt = null;
      door.lastTime = -1;
      door.openRig.update(0);
      this.applyEventDoor(door);
      this.shadows.invalidate();
      return true;
    }
    door.phase = 'closing';
    door.activeRig = door.closeRig;
    door.startedAt = frame;
    door.lastTime = -1;
    door.activeRig.update(0);
    this.applyEventDoor(door);
    return true;
  }
  applyEventDoor(door) {
    for (const item of door.items) {
      item.mesh.matrix.copy(this.placement.makeTranslation(...item.position)).multiply(door.activeRig.world[item.node]);
      item.mesh.matrixWorldNeedsUpdate = true;
    }
  }
  resetEventDoors() {
    for (const door of this.eventDoors) {
      door.phase = 'closed';
      door.activeRig = door.openRig;
      door.startedAt = null;
      door.lastTime = -1;
      door.openRig.update(0);
      this.applyEventDoor(door);
    }
    if (this.eventDoors.length) this.shadows.invalidate();
  }
  resetOfficeDoor() {
    this.officeDoor.startedAt = null;
    this.officeDoor.progress = 0;
    for (const leaf of this.officeDoor.leaves) {
      leaf.mesh.matrix.copy(leaf.base);
      leaf.mesh.matrixWorldNeedsUpdate = true;
    }
    if (this.officeDoor.leaves.length) this.shadows.invalidate();
  }
  dispose() {
    this.disposed = true;
    this.shadows?.dispose();
    this.traffic?.dispose();
    this.sfSurfaces?.dispose();
    this.frontages?.dispose();
    this.rain?.dispose();
    this.clouds?.dispose();
    for (const object of this.scene.children) object.dispose?.();
    this.scene.clear();
    this.assets.dispose();
    this.batches.dispose();
    this.absorbedTextures.clear();
    this.resourceOwners = null;
    this.resourceStatsSignature = null;
  }
}
