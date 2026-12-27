// Convert edited polygons directly to GPU arrays. There is no intermediate
// native model, material-index byte, packed vertex, or texture-coordinate word.
export function terrainDraws(mesh) {
  const groups = new Map();
  for (const poly of mesh.polys) {
    const material = mesh.materials[poly.mat];
    const low = Math.min(...poly.v.map(v => v.y)), high = Math.max(...poly.v.map(v => v.y));
    const billboard = /^flower_sp/.test(material.tex || '') && high - low > 1;
    const key = `${poly.mat}:${billboard}`, feet = billboard ? poly.v.filter(v => Math.abs(v.y-low)<0.001) : [];
    const anchor = feet.length ? [feet.reduce((n,v)=>n+v.x,0)/feet.length, feet.reduce((n,v)=>n+v.z,0)/feet.length] : null;
    if (!groups.has(key)) groups.set(key, {material, billboard, pos: [], uv: [], color: [], normal: [], pivot: []});
    const data = groups.get(key), packed = poly.n;
    const normal = packed == null ? [0,1,0] : [(packed << 22 >> 22)/512, (packed << 12 >> 22)/512, (packed << 2 >> 22)/512];
    for (let i = 1; i + 1 < poly.v.length; i++) for (const vertex of [poly.v[0], poly.v[i], poly.v[i+1]]) {
      // A native NORMAL command replaces the current vertex color with the
      // lighting result. Do not multiply modern lighting by a stale COLOR
      // command from an earlier polygon (Celadon's fence posts used black).
      const c = packed != null ? 32767 : vertex.c ?? poly.c ?? 32767;
      data.pos.push(vertex.x, vertex.y, vertex.z);
      data.uv.push(vertex.s, vertex.t);
      data.color.push((c&31)*255/31, (c>>>5&31)*255/31, (c>>>10&31)*255/31);
      data.normal.push(...normal);
      if (anchor) data.pivot.push(...anchor);
    }
  }
  return [...groups.values()].map(data => {
    const material = data.material, raw = material.raw;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    return {source: {...material, billboard: data.billboard, diffAmb: view.getUint32(4,true), polyAttr: view.getUint32(12,true), texImageParam: view.getUint32(20,true)},
      data: {pos: new Float32Array(data.pos), uv: new Float32Array(data.uv), color: new Uint8Array(data.color), normal: new Float32Array(data.normal), ...(data.billboard ? {pivot: new Float32Array(data.pivot)} : {})}};
  });
}
