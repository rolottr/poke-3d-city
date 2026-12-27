import {
  BufferGeometry, Float32BufferAttribute, DataTexture, RGBAFormat,
  NearestFilter, NearestMipmapNearestFilter, RepeatWrapping,
  MirroredRepeatWrapping, ClampToEdgeWrapping, SRGBColorSpace,
  MeshBasicNodeMaterial, MeshLambertNodeMaterial, DoubleSide, Color, Matrix4,
} from 'three/webgpu';
import {parseBmd, sbcDraws, decodeDL} from '../editor/nitro.mjs';
import {uniform, positionLocal, attribute, vec3, sin, cos, renderGroup} from 'three/tsl';
import {treeCards} from './tree-cards.mjs';
import {NARC} from '../editor/rom.mjs';
import {SceneryClips, timeOfDayPhase} from './scenery-clips.mjs';
import {MaterialAnimation} from './material-animation.mjs';
import {JointRig} from './joint-clips.mjs';
import {SceneryDeformation} from './scenery-transform.mjs';
import {TextureBank} from './texture-bank.mjs';
import {buildingShells} from './building-shells.mjs';
import {terrainDraws} from './terrain-mesh.mjs';
import {modernModel as importModernModel} from './modern-assets.mjs';
import {sfRowHouse} from './sf-rowhouses.mjs';
import {sfBeachGround} from './sf-surfaces.mjs';
import {smoothSFNaturalGround} from './sf-natural-ground.mjs';
import {sfBackgroundTrees} from './sf-background.mjs';

// Safari Zone plant props drawn for the fixed native camera: a card that leans
// toward that camera over a flat ground patch (saf_to01, saf_go02/03), or a
// half shell with no back (saf_go01). Their models have no billboard command.
// The scene camera turns, so these props turn with its yaw, as tree cards do.
const TURNING_PROPS = new Set(['saf_go01', 'saf_go02', 'saf_go03', 'saf_to01']);

// This importer is the migration boundary. The renderer consumes ordinary meshes,
// materials and placements; it has no ROM, texture-page or polygon-bank API.
export class WorldAssets {
  constructor(fog = null, lighting = null) {
    this.fog = fog;
    this.lighting = lighting;
    this.yaw = uniform(0).setGroup(renderGroup); // the camera's yaw for the tree cards: one value for the whole pass
    this.meshes = new Map();
    this.materials = new Map();
    this.textures = new Map();
    this.setIds = new Map();
    this.animations = [];
    this.rigs = new Map();
    this.triggeredRigs = [];
    this.deformations = [];
  }
  texture(set, material) {
    if (!material.tex) return null;
    const key = `${this.setId(set)}:${material.tex}:${material.pltt}:${material.texImageParam >>> 16 & 15}`;
    if (this.textures.has(key)) return this.textures.get(key);
    const {source, data: rgba} = set.decode(material);
    const texture = new DataTexture(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength).slice(), source.w, source.h, RGBAFormat);
    texture.userData.alphaCutout = false;
    // Translucent texels (the a3i5 and a5i3 formats) blend on the hardware at any polygon alpha.
    texture.userData.translucent = false;
    texture.userData.alphaBlend = false;
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] < 255) texture.userData.alphaCutout = true;
      if (rgba[i] > 0 && rgba[i] < 255) {texture.userData.translucent = texture.userData.alphaBlend = true; break;}
    }
    texture.colorSpace = SRGBColorSpace;
    texture.magFilter = NearestFilter;
    texture.minFilter = NearestMipmapNearestFilter;
    texture.generateMipmaps = true;
    const wrap = material.texImageParam >>> 16;
    const mode = (repeat, mirror) => !repeat ? ClampToEdgeWrapping : mirror ? MirroredRepeatWrapping : RepeatWrapping;
    texture.wrapS = mode(wrap & 1, wrap & 4);
    texture.wrapT = mode(wrap & 2, wrap & 8);
    texture.needsUpdate = true;
    this.textures.set(key, texture);
    return texture;
  }
  setId(set) {
    if (!this.setIds.has(set)) this.setIds.set(set, this.setIds.size);
    return this.setIds.get(set);
  }
  material(set, source, modelKey, matrixMode) {
    const tree = /^(en_)?tree/.test(source.name) && !source.name.includes('_un');
    const card = tree || source.billboard;
    const clip = this.clips.forMaterial(modelKey, source, set);
    const distinctDoor = source.name === 'entry_left' || source.name === 'entry_right';
    const identity = clip || distinctDoor ? `${modelKey.startsWith('ground:') ? 'ground' : modelKey}:${source.name}` : null;
    // Night lights (docs/features/taichung.md#night-lights): at night a palette with a night twin (<name>_n,
    // mods/kit/night.py) draws with the twin and no light, so the lit windows glow and the walls keep the night's dark
    // (as game/night_lights.c does in the native field).
    const lit = this.night && !card && !clip && source.pltt && set.colors?.has(`${source.pltt}_n`);
    if (lit) source = {...source, pltt: `${source.pltt}_n`};
    const key = JSON.stringify([identity, !!card, this.setId(set), source.tex, source.pltt, source.diffAmb, source.polyAttr, source.texImageParam]);
    if (this.materials.has(key)) return this.materials.get(key);
    const diffuse = source.diffAmb & 32767;
    const vertexColor = !!(source.diffAmb & 32768);
    const alpha = (source.polyAttr >>> 16 & 31) / 31;
    const color = vertexColor || lit ? new Color(1, 1, 1) : new Color().setRGB((diffuse & 31) / 31, (diffuse >>> 5 & 31) / 31, (diffuse >>> 10 & 31) / 31, SRGBColorSpace);
    const Material = card || alpha < 1 || lit ? MeshBasicNodeMaterial : MeshLambertNodeMaterial;
    const map = this.texture(set, source);
    const blend = alpha < 1 || !!map?.userData.translucent;
    const material = new Material({
      map, color, vertexColors: vertexColor,
      side: DoubleSide, transparent: blend, opacity: alpha || 1,
      alphaTest: 1 / 255, depthWrite: !blend,
    });
    if (card) {
      const anchor = attribute('treePivot', 'vec2'), delta = positionLocal.xz.sub(anchor);
      material.positionNode = vec3(anchor.x.add(delta.x.mul(cos(this.yaw))).add(delta.y.mul(sin(this.yaw))),
        positionLocal.y, anchor.y.add(delta.y.mul(cos(this.yaw))).sub(delta.x.mul(sin(this.yaw))));
    }
    if (clip) {
      const animation = new MaterialAnimation(material, source, clip, this, matrixMode);
      this.animations.push(animation);
      material.userData.animated = true;
      material.userData.animation = animation;
      if (animation.images?.some(image => image.texture?.userData.alphaBlend)) {
        material.transparent = true;
        material.depthWrite = false;
      }
      material.userData.alphaAnimation = !!map?.userData.alphaCutout
        || !!animation.images?.some(image => image.texture?.userData.alphaCutout);
    }
    material.name = source.name;
    // The lighting tint moves the map into colorNode. Fixed opaque parts with
    // this material may share a texture array (world-batches.mjs).
    material.userData.texture = map;
    material.userData.nightLit = lit;
    material.userData.batch = !card && !clip && !distinctDoor && !material.transparent;
    if (!lit) this.lighting?.attach(material);
    this.fog?.attach(material, !!(source.polyAttr & (1 << 15)));
    this.materials.set(key, material);
    return material;
  }
  model(key, bytes, textures, {oneShot = false} = {}) {
    if (this.meshes.has(key)) return this.meshes.get(key);
    const model = parseBmd(bytes);
    if (!model) throw new Error(`Invalid world model: ${key}`);
    const set = model.tex0 ? TextureBank.fromNative(model.tex0) : textures;
    const modelId = /^building:(\d+)/.exec(key)?.[1];
    const eventClips = modelId === undefined || !oneShot ? [] : this.clips.event(Number(modelId));
    const motion = modelId === undefined ? [] : oneShot ? eventClips.slice(0, 1) : this.clips.model(Number(modelId)).joints;
    const rig = new JointRig(bytes, model, motion, this.clips.cat, {oneShot});
    const alternateRigs = [];
    if (modelId !== undefined && !oneShot) {
      const events = this.clips.event(Number(modelId));
      if (events.length) {
        const choices = new Map(events.map(clip => [clip.id,
          new JointRig(bytes, model, [clip], this.clips.cat, {oneShot: true})]));
        rig.moving.fill(true);
        this.triggeredRigs.push({modelId: Number(modelId), rig, choices});
        alternateRigs.push(...choices.values());
      }
    }
    const closeRig = eventClips[1]
      ? new JointRig(bytes, model, [eventClips[1]], this.clips.cat, {oneShot: true})
      : null;
    if (closeRig) alternateRigs.push(closeRig);
    const eventRigs = oneShot ? {open: rig, close: closeRig} : null;
    this.rigs.set(key, rig);
    const turn = key.startsWith('building:') && TURNING_PROPS.has(model.name);
    const localDeformations = [];
    const drawRig = rig.transform ? {world: [new Matrix4()], moving: [false]} : rig;
    const draws = (rig.transform?.draws || sbcDraws(model)).map(draw => {
      const shape = model.shapes[draw.shp], source = model.materials[draw.mat];
      if (!shape || !source) throw new Error(`Invalid world draw: ${key}`);
      const data = decodeDL(shape.dl, model.info.posScale, {lit: !!(source.polyAttr & 15), matrix: rig.transform ? draw.slot : null});
      if (rig.transform) {
        rig.transform.bindDraw(draw, data);
        const imported = this.draw(data, source, set, key, model.info.texMtxMode);
        const deformation = new SceneryDeformation(imported.geometry, data, rig, draw);
        localDeformations.push(deformation);
        imported.material.userData.deforming = true;
        return {...imported, rig: drawRig, node: 0, eventRigs, deformation};
      }
      // poster_fs01 is an authored wall decal with zero depth. Native G3D
      // polygon ordering keeps it in front of the wall; give the modern depth
      // pass the same source-space separation without disabling occlusion.
      if (model.name === 'poster_fs01') for (let i = 2; i < data.pos.length; i += 3) data.pos[i] += 0.125;
      if (!turn) return {...this.draw(data, source, set, key, model.info.texMtxMode), rig, node: draw.node, eventRigs, billboard: rig.billboards.get(draw.node)};
      // The whole prop is one card: every vertex turns around the model origin.
      data.pivot = new Float32Array(data.pos.length / 3 * 2);
      return {...this.draw(data, {...source, billboard: true}, set, key, model.info.texMtxMode), rig, node: draw.node, eventRigs};
    });
    if (rig.transform) {
      for (const other of alternateRigs) if (other.transform) {other.transform.configureFrom(rig.transform);other.update(0,true);}
      rig.update(0,true);for (const deformation of localDeformations) deformation.update();this.deformations.push(...localDeformations);}
    if(!rig.transform && key.startsWith('building:'))for(const {data,source,node} of buildingShells(model))
      draws.push({...this.draw(data,source,set,key,model.info.texMtxMode),rig,node,eventRigs});
    this.meshes.set(key, draws);
    return draws;
  }
  modernModel(key, asset) {
    // a model lit at night (modern-assets.mjs) is another model than by day
    if (this.night) key = `${key}:night`;
    if (this.meshes.has(key)) return this.meshes.get(key);
    const imported = importModernModel(asset, {night: this.night}), draws = imported.draws;
    for (const material of imported.materials) {
      if (!material.userData.nightLit) this.lighting?.attach(material);
      if (!material.userData.animated && !material.transparent) {
        material.userData.alphaAnimation = false;
        material.userData.batch = true;
      }
      this.fog?.attach(material, material.userData.nativeFog !== false);
    }
    imported.materials.forEach((material, index) => this.materials.set(`modern:${key}:material:${index}`, material));
    imported.textures.forEach((texture, index) => this.textures.set(`modern:${key}:texture:${index}`, texture));
    this.rigs.set(key, draws[0]?.rig);
    this.meshes.set(key, draws);
    return draws;
  }
  draw(data, source, set, key, matrixMode) {
    const texture = this.texture(set, source);
    if (/^(en_)?tree/.test(source.name) && !source.name.includes('_un') && texture && data.pos.length % 18 === 0) data = treeCards(data, texture);
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(data.pos, 3));
    if (data.pivot) geometry.setAttribute('treePivot', new Float32BufferAttribute(data.pivot, 2));
    const uv = data.uv.slice();
    for (let i = 0; i < uv.length; i += 2) {
      uv[i] /= texture?.image.width || 1;
      uv[i + 1] /= texture?.image.height || 1;
    }
    geometry.setAttribute('uv', new Float32BufferAttribute(uv, 2));
    const colors = new Float32Array(data.color.length), color = new Color();
    for (let i = 0; i < colors.length; i += 3) {
      color.setRGB(data.color[i] / 255, data.color[i + 1] / 255, data.color[i + 2] / 255, SRGBColorSpace);
      color.toArray(colors, i);
    }
    geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
    if (data.normal) geometry.setAttribute('normal', new Float32BufferAttribute(data.normal, 3));
    else geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return {geometry, material: this.material(set, source, key, matrixMode)};
  }
  ground(key, mesh, set) {
    const rig = {world: [new Matrix4()], moving: [false]};
    const draws = terrainDraws(mesh).map(({data, source}) => {
      const draw = {...this.draw(data, source, set, key, 0), rig, node: 0, groundStatic: true};
      draw.geometry.userData.groundStatic = true;
      return draw;
    });
    this.meshes.set(key, draws);
    return draws;
  }
  city({doc, scene, cat, clockPhase = null}) {
    if (!scene) throw new Error('The world renderer requires an unpacked scene.');
    const template = cat.data.maps[doc.settings?.template] || cat.data.maps[60];
    const areaId = doc.source?.areaBank ?? template?.areaDataBank;
    const indoor = Number.isInteger(areaId) && (cat.area(areaId).light & 0xFF) === 0;
    const modelArchive = indoor ? NARC.roomModels : NARC.buildModels;
    this.clips = new SceneryClips({doc, cat, indoor, clockPhase});
    // the phase as the props' clips take it (scenery-clips.mjs): 3 is the night
    this.night = !indoor && (Number.isInteger(clockPhase) ? clockPhase : timeOfDayPhase(doc.settings?.time || 'day')) === 3;
    const groundTextures = new TextureBank(scene.textures.ground);
    const buildingTextures = new TextureBank(scene.textures.buildings);
    const groups = new Map();
    const modern = (model) => !indoor
      ? (doc.settings.sfRowHouses ? sfRowHouse(cat.buildings[model]?.name) : null)
        || cat.modernCache?.get(model) || (cat.modern?.[model]?.draws ? cat.modern[model] : null)
      : null;
    const place = (key, bytes, textures, position, door = null) => {
      const modelId = Number(/^building:(\d+)/.exec(key)?.[1]);
      const direct = Number.isInteger(modelId) ? modern(modelId) : null;
      if (!groups.has(key)) groups.set(key, {
        draws: direct ? this.modernModel(key, direct) : this.model(key, bytes, textures, {oneShot: !!door}),
        positions: [], door,
      });
      groups.get(key).positions.push(position);
    };
    scene.grounds.forEach((mesh, i) => {
      if (mesh) groups.set(`ground:${i}`, {draws: this.ground(`ground:${i}`, smoothSFNaturalGround(sfBeachGround(mesh,doc,i),doc,i), groundTextures),
        positions: [[(i % doc.width) * 512 + 256, (doc.cells[i]?.alt || 0) * 8, Math.floor(i / doc.width) * 512 + 256]]});
    });
    for (const building of scene.placements) {
      const key = building.door ? `building:${building.model}:door:${building.door.id}` : `building:${building.model}`;
      const direct = modern(building.model);
      place(key, direct ? null : cat.rom.member(modelArchive, building.model), buildingTextures,
        [building.x,building.y,building.z], building.door || null);
    }
    for(const b of doc.backgroundDistrict?.buildings||[])
      place(`building:${b.model}`,modern(b.model)?null:cat.rom.member(modelArchive,b.model),buildingTextures,[b.x*16,b.y,b.z*16]);
    if(doc.backgroundDistrict?.trees?.length)groups.set('sf-background-trees',{
      draws:this.ground('sf-background-trees',sfBackgroundTrees(cat),groundTextures),
      positions:doc.backgroundDistrict.trees.map(p=>[p.x*16,p.y,p.z*16]),
    });
    return groups;
  }
  update(frame, propAnimations) {
    for (const animation of this.animations) animation.update(frame, propAnimations);
    for (const rig of this.rigs.values()) if (rig.animated && !rig.oneShot) rig.update(frame);
    for (const {modelId, rig, choices} of this.triggeredRigs) {
      let selected = null;
      for (const [id, time] of propAnimations?.get(modelId) || []) {
        const active = choices.get(id);
        if (!active) continue;
        active.update(time);
        selected = active;
      }
      if (selected) rig.copyPose(selected);
      else rig.update(0);
    }
    for (const deformation of this.deformations) deformation.update();
  }
  dispose() {
    for (const draws of this.meshes.values()) for (const draw of draws) draw.geometry.dispose();
    for (const material of this.materials.values()) material.dispose();
    for (const texture of this.textures.values()) texture.dispose();
    this.meshes.clear(); this.materials.clear(); this.textures.clear(); this.setIds.clear();
    this.animations.length = 0; this.triggeredRigs.length = 0; this.deformations.length = 0; this.rigs.clear(); this.clips = null;
  }
}
