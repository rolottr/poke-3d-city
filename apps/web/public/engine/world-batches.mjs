import {
  BatchedMesh, BufferGeometry, Float32BufferAttribute, DataArrayTexture,
  MeshBasicNodeMaterial, MeshLambertNodeMaterial, DoubleSide, SRGBColorSpace, NearestFilter, NearestMipmapNearestFilter,
  Frustum, Matrix4, Sphere, Vector3,
} from 'three/webgpu';
import {attribute, texture, varying, vec4} from 'three/tsl';

// Fixed opaque scenery draws as one object per shader variant (lit or unlit,
// vertex colours, fog, shadow) and texture shape. The textures of one shape (size and wrap modes) become layers of one
// texture array with the same filters and mipmaps. Each part keeps its own
// vertices and placement matrix, so the vertex math is the instanced math;
// BatchedMesh culls and sorts the parts and draws them without rebinding.
// Layer and diffuse colour are flat per-vertex values, multiplied in the order
// the source material uses.
const SOURCE_ATTRIBUTES = ['position', 'normal', 'uv', 'color'];
const MAX_LAYERS = 256;

// BatchedMesh culls and sorts its parts and uploads the draw list before each
// pass. The same camera view gives the same list: keep the uploaded one while
// the camera, its projection and the part visibility do not change.
// Three's BatchedMesh.onBeforeRender culls and sorts the parts on each new view, and first reads each part's matrix
// and moves its bounding sphere into the world. The parts of a batch never move: their world spheres are kept from
// build (worldSpheres), and cullFixed does Three's cull and sort with the same arithmetic and the same stable order,
// so the draw list is the same. mesh.fixedCull false: Three's own.
const _frustum = new Frustum(), _matrix = new Matrix4(), _camera = new Vector3(), _forward = new Vector3(), _sphere = new Sphere();
function keepWorldSpheres(mesh) {
  const info = mesh._instanceInfo, spheres = mesh.worldSpheres = new Float64Array(info.length * 4);
  for (let i = 0; i < info.length; i++) {
    mesh.getMatrixAt(i, _matrix);
    mesh.getBoundingSphereAt(info[i].geometryIndex, _sphere).applyMatrix4(_matrix);
    spheres.set([_sphere.center.x, _sphere.center.y, _sphere.center.z, _sphere.radius], i * 4);
  }
  mesh.cullZ = new Float64Array(info.length);
  mesh.fixedCull = true;
}
function cullFixed(mesh, camera, geometry, material) {
  const info = mesh._instanceInfo, geometryInfo = mesh._geometryInfo, spheres = mesh.worldSpheres, z = mesh.cullZ, planes = _frustum.planes;
  _matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(mesh.matrixWorld);
  _frustum.setFromProjectionMatrix(_matrix, camera.coordinateSystem, camera.reversedDepth);
  _matrix.copy(mesh.matrixWorld).invert();
  _camera.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_matrix);
  _forward.set(0, 0, -1).transformDirection(camera.matrixWorld).transformDirection(_matrix);
  const list = [];
  for (let i = 0; i < info.length; i++) {
    if (!info[i].visible || !info[i].active) continue;
    const cx = spheres[i * 4], cy = spheres[i * 4 + 1], cz = spheres[i * 4 + 2], negRadius = -spheres[i * 4 + 3];
    let p = 0;
    while (p < 6 && planes[p].normal.x * cx + planes[p].normal.y * cy + planes[p].normal.z * cz + planes[p].constant >= negRadius) p++;
    if (p < 6) continue;
    z[i] = (cx - _camera.x) * _forward.x + (cy - _camera.y) * _forward.y + (cz - _camera.z) * _forward.z;
    list.push(i);
  }
  // Three sorts its list stably by depth (far first when transparent): equal depths keep the part order
  list.sort(material.transparent ? (a, b) => z[b] - z[a] || a - b : (a, b) => z[a] - z[b] || a - b);
  const bytes = geometry.getIndex() === null ? 1 : geometry.getIndex().array.BYTES_PER_ELEMENT, indirect = mesh._indirectTexture.image.data;
  for (let k = 0; k < list.length; k++) {
    const item = geometryInfo[info[list[k]].geometryIndex];
    mesh._multiDrawStarts[k] = item.start * bytes; mesh._multiDrawCounts[k] = item.count; indirect[k] = list[k];
  }
  mesh._indirectTexture.needsUpdate = true;
  mesh._multiDrawCount = list.length;
  mesh._multiDrawBytesPerElement = bytes;
  mesh._visibilityChanged = false;
}

// A new list changes the batch's own bindings (its draw-to-instance texture): listChanged asks the renderer for a
// full refresh of that draw (world-renderer.mjs staticRefresh; the batch is static otherwise).
function keepUnchangedList(mesh) {
  const cull = mesh.onBeforeRender, view = new Float64Array(32);
  let lastCamera = null;
  mesh.onBeforeRender = function (renderer, scene, camera, geometry, material, group) {
    const world = camera.matrixWorld.elements, projection = camera.projectionMatrix.elements;
    let same = camera === lastCamera && !this._visibilityChanged;
    for (let i = 0; i < 16; i++) {
      if (view[i] !== world[i] || view[16 + i] !== projection[i]) same = false;
      view[i] = world[i]; view[16 + i] = projection[i];
    }
    this.listChanged = !same;
    if (same) return;
    lastCamera = camera;
    if (this.fixedCull && !material.wireframe && this.perObjectFrustumCulled && this.sortObjects && !this.customSort && !camera.isArrayCamera) cullFixed(this, camera, geometry, material);
    else cull.call(this, renderer, scene, camera, geometry, material, group);
  };
}

export class WorldBatches {
  constructor(lighting, fog) {
    this.lighting = lighting;
    this.fog = fog;
    this.groups = new Map();
    this.meshes = [];
    this.materials = [];
    this.textures = [];
  }
  // A material marked userData.batch: from WorldAssets.material() (opaque,
  // Lambert or night-lit unlit, no card, clip or door) or from a modern model
  // (modern-assets.mjs: opaque, no alpha cutout; Lambert, unlit, or night-lit).
  // matrices: one placement per instance.
  add(geometry, material, matrices, castShadow) {
    const map = material.userData.texture || null;
    const shape = map ? `${map.image.width}x${map.image.height}:${map.wrapS}:${map.wrapT}` : 'none';
    const fog = !!material.userData.nativeFog, lit = !!material.isMeshLambertNodeMaterial, nightLit = !!material.userData.nightLit;
    const baseKey = `${+castShadow}|${+material.vertexColors}|${+fog}|${+lit}|${+nightLit}|${shape}`;
    let chunk = 0, key = baseKey, group = this.groups.get(key);
    while (group && map && !group.layers.has(map) && group.layers.size >= MAX_LAYERS) {
      key = `${baseKey}#${++chunk}`;
      group = this.groups.get(key);
    }
    if (!group) this.groups.set(key, group = {key, castShadow, vertexColors: material.vertexColors, fog, lit, nightLit, map, layers: new Map(), parts: []});
    if (map && !group.layers.has(map)) group.layers.set(map, group.layers.size);
    group.parts.push({geometry, material, matrices});
  }
  build() {
    for (const group of this.groups.values()) {
      const array = group.map ? this.layers(group) : null;
      const material = this.material(group, array);
      let vertices = 0, instances = 0;
      for (const {geometry, matrices} of group.parts) { vertices += geometry.attributes.position.count; instances += matrices.length; }
      const mesh = new BatchedMesh(instances, vertices, 0, material);
      for (const {geometry, material: source, matrices} of group.parts) {
        const id = mesh.addGeometry(this.part(geometry, source, group.layers.get(source.userData.texture) ?? 0));
        for (const matrix of matrices) mesh.setMatrixAt(mesh.addInstance(id), matrix);
      }
      keepWorldSpheres(mesh);
      keepUnchangedList(mesh);
      mesh.static = true;
      mesh.matrixAutoUpdate = false; // the part matrices place the parts; the object's own matrix stays the identity
      mesh.castShadow = group.castShadow;
      mesh.receiveShadow = true;
      mesh.name = material.name;
      mesh.computeBoundingBox();
      mesh.computeBoundingSphere();
      this.meshes.push(mesh);
    }
    return this.meshes;
  }
  layers(group) {
    const {width, height} = group.map.image, size = width * height * 4;
    const data = new Uint8Array(size * group.layers.size);
    for (const [map, layer] of group.layers) data.set(map.image.data, layer * size);
    const array = new DataArrayTexture(data, width, height, group.layers.size);
    array.colorSpace = SRGBColorSpace;
    array.magFilter = NearestFilter;
    array.minFilter = NearestMipmapNearestFilter;
    array.generateMipmaps = true;
    array.wrapS = group.map.wrapS;
    array.wrapT = group.map.wrapT;
    array.needsUpdate = true;
    this.textures.push(array);
    return array;
  }
  material(group, array) {
    const Material = group.lit ? MeshLambertNodeMaterial : MeshBasicNodeMaterial;
    const material = new Material({vertexColors: group.vertexColors, side: DoubleSide, alphaTest: 1 / 255});
    const diffuse = vec4(varying(attribute('batchDiffuse', 'vec3')).setInterpolation('flat'), 1);
    material.colorNode = array
      ? texture(array).depth(varying(attribute('batchLayer', 'float')).setInterpolation('flat')).mul(diffuse)
      : diffuse;
    material.name = `batch:${group.key}`;
    material.userData.batched = true;
    material.userData.nightLit = group.nightLit;
    if (!group.nightLit) this.lighting?.attach(material);
    this.fog?.attach(material, group.fog);
    this.materials.push(material);
    return material;
  }
  // The source vertex arrays plus the part's layer and diffuse colour.
  part(geometry, material, layer) {
    const part = new BufferGeometry(), count = geometry.attributes.position.count;
    // One attribute set for every part of a batch: a modern part without vertex colours gets white ones, which
    // only a vertex-colour batch would read (the group key keeps those apart).
    for (const name of SOURCE_ATTRIBUTES) part.setAttribute(name, geometry.getAttribute(name)
      || new Float32BufferAttribute(new Float32Array(count * 3).fill(1), 3));
    const {r, g, b} = material.color, diffuse = new Float32Array(count * 3);
    for (let i = 0; i < diffuse.length; i += 3) { diffuse[i] = r; diffuse[i + 1] = g; diffuse[i + 2] = b; }
    part.setAttribute('batchLayer', new Float32BufferAttribute(new Float32Array(count).fill(layer), 1));
    part.setAttribute('batchDiffuse', new Float32BufferAttribute(diffuse, 3));
    return part;
  }
  stats() {
    return {objects: this.meshes.length, parts: [...this.groups.values()].reduce((n, g) => n + g.parts.length, 0),
      layers: this.textures.reduce((n, t) => n + t.image.depth, 0)};
  }
  dispose() {
    for (const material of this.materials) material.dispose();
    for (const array of this.textures) array.dispose();
    this.meshes.length = 0; this.materials.length = 0; this.textures.length = 0; this.groups.clear();
  }
}
