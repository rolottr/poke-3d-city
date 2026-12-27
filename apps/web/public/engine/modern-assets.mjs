import {
  BufferGeometry, Float32BufferAttribute, DataTexture, RGBAFormat,
  NearestFilter, NearestMipmapNearestFilter, RepeatWrapping,
  MirroredRepeatWrapping, ClampToEdgeWrapping, SRGBColorSpace,
  MeshBasicNodeMaterial, MeshLambertNodeMaterial, DoubleSide, Color, Matrix4,
} from 'three/webgpu';
import {nativeAsset} from '../asset-urls.js';

const HGM_MAGIC = 0x314d4748; // 'HGM1' little-endian
const textDecoder = new TextDecoder();

function decodeBase64(value) {
  const text = atob(value), bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function toBytes(input) {
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new Error('Modern model asset expected an ArrayBuffer.');
}

export function isModernHgm(input) {
  const bytes = toBytes(input);
  return bytes.byteLength >= 12
    && bytes[0] === 0x48 && bytes[1] === 0x47 && bytes[2] === 0x4d && bytes[3] === 0x31;
}

function expandMaterial(src) {
  const out = {};
  if (src.x) Object.assign(out, src.x);
  out.name = src.name;
  const tk = src.tk;
  let tex = src.tex;
  let pltt = src.pltt;
  if (tk !== undefined && (tex === undefined || pltt === undefined)) {
    const sep = tk.indexOf('|');
    if (sep >= 0) {
      if (tex === undefined) tex = tk.slice(0, sep);
      if (pltt === undefined) pltt = tk.slice(sep + 1);
    }
  }
  if (tex !== undefined) out.tex = tex;
  if (tk !== undefined) out.textureKey = tk;
  if (pltt !== undefined) out.pltt = pltt;
  if (src.sz !== undefined) out.size = src.sz;
  out.polyId = src.pid ?? 8;
  out.alpha = src.a ?? 31;
  out.cull = src.c ?? 'front';
  out.light = src.l ?? true;
  out.diffuse = src.d ?? [25, 25, 25];
  out.ambient = src.am ?? [31, 31, 31];
  out.repeat = src.r ?? [true, true];
  out.flip = src.f ?? [false, false];
  out.fog = src.fg ?? true;
  out.emission = src.e ?? [0, 0, 0];
  out.vertexColors = src.vc ?? false;
  return out;
}

function readDeltaIndices(bytes, pos, count) {
  const out = new Int32Array(count);
  let prev = 0;
  for (let i = 0; i < count; i++) {
    let shift = 0, z = 0, b = 0;
    do {
      b = bytes[pos++];
      z |= (b & 0x7f) << shift;
      shift += 7;
    } while (b & 0x80);
    const delta = (z >>> 1) ^ -(z & 1);
    prev += delta;
    out[i] = prev;
  }
  return { values: out, nextPos: pos };
}

export function decodeModernHgm(input) {
  let bytes = toBytes(input);
  if (bytes.byteLength < 12) throw new Error('Truncated HGM1 header.');
  if ((bytes.byteOffset & 3) !== 0) {
    const aligned = new Uint8Array(bytes.byteLength);
    aligned.set(bytes);
    bytes = aligned;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== HGM_MAGIC) throw new Error('Invalid HGM1 magic.');
  const formatVersion = bytes[4];
  if (formatVersion !== 1) throw new Error(`Unsupported HGM1 format version: ${formatVersion}`);
  const metaLen = view.getUint32(8, true);
  const metaEnd = 12 + metaLen;
  if (metaEnd > bytes.byteLength) throw new Error('Truncated HGM1 metadata.');
  const meta = JSON.parse(textDecoder.decode(bytes.subarray(12, metaEnd)));

  let off = (metaEnd + 3) & ~3;
  const takeF32 = (n) => {
    if (!n) return null;
    const arr = new Float32Array(bytes.buffer, bytes.byteOffset + off, n);
    off += n * 4;
    return arr;
  };

  const [nPos, nUv, nNorm, nCol = 0] = meta.c || [0, 0, 0, 0];
  const px = takeF32(nPos), py = takeF32(nPos), pz = takeF32(nPos);
  const uu = takeF32(nUv), vv = takeF32(nUv);
  const nx = takeF32(nNorm), ny = takeF32(nNorm), nz = takeF32(nNorm);
  const cr = takeF32(nCol), cg = takeF32(nCol), cb = takeF32(nCol);

  const drawDescs = meta.d || [];
  let totalStoredVerts = 0, totalNormIdx = 0, totalColIdx = 0;
  for (let i = 0; i < drawDescs.length; i++) {
    const [, nQ, nT, , nm, hc] = drawDescs[i];
    const sv = nQ * 4 + nT * 3;
    totalStoredVerts += sv;
    if (nm === 1) totalNormIdx += 1;
    else if (nm === 2) totalNormIdx += nQ + nT;
    else if (nm === 3) totalNormIdx += sv;
    if (hc) totalColIdx += sv;
  }

  let res = readDeltaIndices(bytes, off, totalStoredVerts);
  const pIdx = res.values; off = res.nextPos;
  res = readDeltaIndices(bytes, off, totalStoredVerts);
  const uIdx = res.values; off = res.nextPos;
  res = readDeltaIndices(bytes, off, totalNormIdx);
  const nIdx = res.values; off = res.nextPos;
  let cIdx = null;
  if (totalColIdx > 0) {
    res = readDeltaIndices(bytes, off, totalColIdx);
    cIdx = res.values; off = res.nextPos;
  }

  // Locate kind bitmasks for mixed-primitive draws (primMode === 2).
  const kindSlices = new Array(drawDescs.length);
  for (let i = 0; i < drawDescs.length; i++) {
    const [, nQ, nT, pm] = drawDescs[i];
    if (pm === 2) {
      const byteLen = (nQ + nT + 7) >> 3;
      kindSlices[i] = bytes.subarray(off, off + byteLen);
      off += byteLen;
    }
  }

  // Decode deduplicated texture blobs (4-bit palette, 8-bit palette, or raw RGBA).
  const blobDescs = meta.b || [];
  const decodedBlobs = new Array(blobDescs.length);
  for (let i = 0; i < blobDescs.length; i++) {
    const [fmt, palCount, w, h] = blobDescs[i];
    const pxCount = w * h;
    if (fmt === 4) {
      const palOff = off;
      off += palCount * 4;
      const rgba = new Uint8Array(pxCount * 4);
      const packedLen = (pxCount + 1) >> 1;
      for (let p = 0, b = 0; b < packedLen; b++) {
        const byte = bytes[off++];
        const i0 = (byte & 0x0f) * 4;
        const o0 = p * 4;
        rgba[o0] = bytes[palOff + i0];
        rgba[o0 + 1] = bytes[palOff + i0 + 1];
        rgba[o0 + 2] = bytes[palOff + i0 + 2];
        rgba[o0 + 3] = bytes[palOff + i0 + 3];
        p++;
        if (p < pxCount) {
          const i1 = (byte >>> 4) * 4;
          const o1 = p * 4;
          rgba[o1] = bytes[palOff + i1];
          rgba[o1 + 1] = bytes[palOff + i1 + 1];
          rgba[o1 + 2] = bytes[palOff + i1 + 2];
          rgba[o1 + 3] = bytes[palOff + i1 + 3];
          p++;
        }
      }
      decodedBlobs[i] = rgba;
    } else if (fmt === 8) {
      const palOff = off;
      off += palCount * 4;
      const rgba = new Uint8Array(pxCount * 4);
      for (let p = 0; p < pxCount; p++) {
        const ci = bytes[off++] * 4;
        const o = p * 4;
        rgba[o] = bytes[palOff + ci];
        rgba[o + 1] = bytes[palOff + ci + 1];
        rgba[o + 2] = bytes[palOff + ci + 2];
        rgba[o + 3] = bytes[palOff + ci + 3];
      }
      decodedBlobs[i] = rgba;
    } else if (fmt === 32) {
      const byteLen = pxCount * 4;
      decodedBlobs[i] = bytes.slice(off, off + byteLen);
      off += byteLen;
    } else {
      throw new Error(`Unsupported HGM1 texture format: ${fmt}`);
    }
  }

  const textures = (meta.t || []).map(([name, width, height, blob]) => ({
    name, width, height, data: decodedBlobs[blob],
  }));
  const materials = (meta.m || []).map(expandMaterial);

  // Reconstruct non-indexed draw buffers, expanding quads [A,B,C,D] -> [A,B,C, A,C,D].
  const draws = new Array(drawDescs.length);
  let vp = 0, np = 0, cp = 0;
  for (let d = 0; d < drawDescs.length; d++) {
    const [matIdx, nQ, nT, pm, nm, hc] = drawDescs[d];
    const nPrim = nQ + nT;
    const nVerts = nQ * 6 + nT * 3;
    const pos = new Float32Array(nVerts * 3);
    const uv = new Float32Array(nVerts * 2);
    const normal = nm ? new Float32Array(nVerts * 3) : null;
    const color = hc ? new Float32Array(nVerts * 3) : null;
    const kindMask = kindSlices[d];

    let cnx = 0, cny = 0, cnz = 0;
    if (nm === 1) {
      const ni = nIdx[np++];
      cnx = nx[ni]; cny = ny[ni]; cnz = nz[ni];
    }

    let op = 0, ou = 0;
    for (let pr = 0; pr < nPrim; pr++) {
      const isQuad = pm === 0 || (pm === 2 && ((kindMask[pr >> 3] >>> (pr & 7)) & 1) === 1);
      if (isQuad) {
        const p0 = pIdx[vp], p1 = pIdx[vp + 1], p2 = pIdx[vp + 2], p3 = pIdx[vp + 3];
        const u0 = uIdx[vp], u1 = uIdx[vp + 1], u2 = uIdx[vp + 2], u3 = uIdx[vp + 3];
        // Tri 1: A, B, C; Tri 2: A, C, D
        pos[op] = px[p0]; pos[op + 1] = py[p0]; pos[op + 2] = pz[p0];
        pos[op + 3] = px[p1]; pos[op + 4] = py[p1]; pos[op + 5] = pz[p1];
        pos[op + 6] = px[p2]; pos[op + 7] = py[p2]; pos[op + 8] = pz[p2];
        pos[op + 9] = px[p0]; pos[op + 10] = py[p0]; pos[op + 11] = pz[p0];
        pos[op + 12] = px[p2]; pos[op + 13] = py[p2]; pos[op + 14] = pz[p2];
        pos[op + 15] = px[p3]; pos[op + 16] = py[p3]; pos[op + 17] = pz[p3];

        uv[ou] = uu[u0]; uv[ou + 1] = vv[u0];
        uv[ou + 2] = uu[u1]; uv[ou + 3] = vv[u1];
        uv[ou + 4] = uu[u2]; uv[ou + 5] = vv[u2];
        uv[ou + 6] = uu[u0]; uv[ou + 7] = vv[u0];
        uv[ou + 8] = uu[u2]; uv[ou + 9] = vv[u2];
        uv[ou + 10] = uu[u3]; uv[ou + 11] = vv[u3];

        if (nm === 1 || nm === 2) {
          let fx = cnx, fy = cny, fz = cnz;
          if (nm === 2) {
            const ni = nIdx[np++];
            fx = nx[ni]; fy = ny[ni]; fz = nz[ni];
          }
          normal[op] = fx; normal[op + 1] = fy; normal[op + 2] = fz;
          normal[op + 3] = fx; normal[op + 4] = fy; normal[op + 5] = fz;
          normal[op + 6] = fx; normal[op + 7] = fy; normal[op + 8] = fz;
          normal[op + 9] = fx; normal[op + 10] = fy; normal[op + 11] = fz;
          normal[op + 12] = fx; normal[op + 13] = fy; normal[op + 14] = fz;
          normal[op + 15] = fx; normal[op + 16] = fy; normal[op + 17] = fz;
        } else if (nm === 3) {
          const n0 = nIdx[np], n1 = nIdx[np + 1], n2 = nIdx[np + 2], n3 = nIdx[np + 3];
          np += 4;
          normal[op] = nx[n0]; normal[op + 1] = ny[n0]; normal[op + 2] = nz[n0];
          normal[op + 3] = nx[n1]; normal[op + 4] = ny[n1]; normal[op + 5] = nz[n1];
          normal[op + 6] = nx[n2]; normal[op + 7] = ny[n2]; normal[op + 8] = nz[n2];
          normal[op + 9] = nx[n0]; normal[op + 10] = ny[n0]; normal[op + 11] = nz[n0];
          normal[op + 12] = nx[n2]; normal[op + 13] = ny[n2]; normal[op + 14] = nz[n2];
          normal[op + 15] = nx[n3]; normal[op + 16] = ny[n3]; normal[op + 17] = nz[n3];
        }

        if (hc) {
          const c0 = cIdx[cp], c1 = cIdx[cp + 1], c2 = cIdx[cp + 2], c3 = cIdx[cp + 3];
          cp += 4;
          color[op] = cr[c0]; color[op + 1] = cg[c0]; color[op + 2] = cb[c0];
          color[op + 3] = cr[c1]; color[op + 4] = cg[c1]; color[op + 5] = cb[c1];
          color[op + 6] = cr[c2]; color[op + 7] = cg[c2]; color[op + 8] = cb[c2];
          color[op + 9] = cr[c0]; color[op + 10] = cg[c0]; color[op + 11] = cb[c0];
          color[op + 12] = cr[c2]; color[op + 13] = cg[c2]; color[op + 14] = cb[c2];
          color[op + 15] = cr[c3]; color[op + 16] = cg[c3]; color[op + 17] = cb[c3];
        }

        vp += 4; op += 18; ou += 12;
      } else {
        const p0 = pIdx[vp], p1 = pIdx[vp + 1], p2 = pIdx[vp + 2];
        const u0 = uIdx[vp], u1 = uIdx[vp + 1], u2 = uIdx[vp + 2];
        pos[op] = px[p0]; pos[op + 1] = py[p0]; pos[op + 2] = pz[p0];
        pos[op + 3] = px[p1]; pos[op + 4] = py[p1]; pos[op + 5] = pz[p1];
        pos[op + 6] = px[p2]; pos[op + 7] = py[p2]; pos[op + 8] = pz[p2];

        uv[ou] = uu[u0]; uv[ou + 1] = vv[u0];
        uv[ou + 2] = uu[u1]; uv[ou + 3] = vv[u1];
        uv[ou + 4] = uu[u2]; uv[ou + 5] = vv[u2];

        if (nm === 1 || nm === 2) {
          let fx = cnx, fy = cny, fz = cnz;
          if (nm === 2) {
            const ni = nIdx[np++];
            fx = nx[ni]; fy = ny[ni]; fz = nz[ni];
          }
          normal[op] = fx; normal[op + 1] = fy; normal[op + 2] = fz;
          normal[op + 3] = fx; normal[op + 4] = fy; normal[op + 5] = fz;
          normal[op + 6] = fx; normal[op + 7] = fy; normal[op + 8] = fz;
        } else if (nm === 3) {
          const n0 = nIdx[np], n1 = nIdx[np + 1], n2 = nIdx[np + 2];
          np += 3;
          normal[op] = nx[n0]; normal[op + 1] = ny[n0]; normal[op + 2] = nz[n0];
          normal[op + 3] = nx[n1]; normal[op + 4] = ny[n1]; normal[op + 5] = nz[n1];
          normal[op + 6] = nx[n2]; normal[op + 7] = ny[n2]; normal[op + 8] = nz[n2];
        }

        if (hc) {
          const c0 = cIdx[cp], c1 = cIdx[cp + 1], c2 = cIdx[cp + 2];
          cp += 3;
          color[op] = cr[c0]; color[op + 1] = cg[c0]; color[op + 2] = cb[c0];
          color[op + 3] = cr[c1]; color[op + 4] = cg[c1]; color[op + 5] = cb[c1];
          color[op + 6] = cr[c2]; color[op + 7] = cg[c2]; color[op + 8] = cb[c2];
        }

        vp += 3; op += 9; ou += 6;
      }
    }

    const draw = { material: matIdx, pos, uv };
    if (normal) draw.normal = normal;
    if (color) draw.color = color;
    draws[d] = draw;
  }

  const asset = { version: meta.v, materials, textures, draws };
  if (meta.bounds !== undefined) asset.bounds = meta.bounds;
  return asset;
}

function texture(asset) {
  const data = asset.data instanceof Uint8Array ? asset.data : decodeBase64(asset.rgba);
  const image = {data, width: asset.width, height: asset.height};
  const out = new DataTexture(data, image.width, image.height, RGBAFormat);
  out.image = image;
  out.colorSpace = SRGBColorSpace;
  out.magFilter = NearestFilter;
  out.minFilter = NearestMipmapNearestFilter;
  out.generateMipmaps = true;
  out.userData.alphaCutout = false;
  out.userData.alphaBlend = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) out.userData.alphaCutout = true;
    if (data[i] > 0 && data[i] < 255) out.userData.alphaBlend = true;
  }
  out.wrapS = ClampToEdgeWrapping;
  out.wrapT = ClampToEdgeWrapping;
  out.needsUpdate = true;
  return out;
}

function wrap(repeat, mirror) {
  return !repeat ? ClampToEdgeWrapping : mirror ? MirroredRepeatWrapping : RepeatWrapping;
}

function resolveModernUrl(rawUrl) {
  return /^https?:/.test(rawUrl) || rawUrl.startsWith('/')
    ? rawUrl : nativeAsset(`data/${rawUrl}`);
}

async function readModernAsset(entry) {
  if (entry?.draws) return entry;
  if (!entry?.url) throw new Error('Modern model asset has no content URL.');
  const rawUrl = resolveModernUrl(entry.url);
  const hgmUrl = rawUrl.replace(/\.json(\?.*)?$/, '.hgm$1');
  let response = await fetch(hgmUrl, {cache: 'force-cache'});
  if (response.status === 404 && hgmUrl !== rawUrl) {
    response = await fetch(rawUrl, {cache: 'force-cache'});
  }
  if (!response.ok) throw new Error(`Modern model asset failed (HTTP ${response.status}): ${entry.url}`);
  const buffer = await response.arrayBuffer();
  const asset = isModernHgm(buffer)
    ? decodeModernHgm(buffer)
    : JSON.parse(textDecoder.decode(buffer));
  if (!asset || asset.version !== entry.version) throw new Error(`Modern model asset version mismatch: ${entry.url}`);
  return asset;
}

/** Load only the modern models used by the selected scene. */
export async function loadModernModels(cat, modelIds) {
  const ids = [...new Set(modelIds.filter((id) => Number.isInteger(id)))];
  await Promise.all(ids.map(async (id) => {
    if (cat.modernCache.has(id)) return;
    if (cat.modernLoading.has(id)) return cat.modernLoading.get(id);
    const entry = cat.modern?.[id];
    if (!entry) return;
    const loading = readModernAsset(entry).then((asset) => cat.modernCache.set(id, asset));
    cat.modernLoading.set(id, loading);
    try { await loading; } finally { cat.modernLoading.delete(id); }
  }));
  return cat.modernCache;
}

function material(source, entries, textureCache, resources, night = false) {
  const alpha = (source.alpha ?? 31) / 31;
  // Night lights (docs/features/taichung.md#night-lights): at night a texture with a night copy (<texture>|<palette>_n,
  // mods/kit/night.py) draws with it, white and unlit, so the lit windows glow and the walls keep the night's dark.
  const lit = night && !!source.textureKey && entries.has(`${source.textureKey}_n`);
  const diffuse = lit ? [31, 31, 31] : source.diffuse || [31, 31, 31];
  const color = new Color().setRGB(diffuse[0] / 31, diffuse[1] / 31, diffuse[2] / 31, SRGBColorSpace);
  const binding = lit ? `${source.textureKey}_n` : source.textureKey || source.tex;
  const textureKey = binding ? JSON.stringify([binding, source.repeat, source.flip]) : '';
  let map = textureCache.get(textureKey) || null;
  if (!map && binding) {
    const entry = entries.get(binding);
    if (entry) {
      map = texture(entry);
      map.wrapS = wrap(source.repeat?.[0], source.flip?.[0]);
      map.wrapT = wrap(source.repeat?.[1], source.flip?.[1]);
      map.needsUpdate = true;
      textureCache.set(textureKey, map);
      resources.textures.push(map);
    }
  }
  const Material = !source.light || alpha < 1 || lit ? MeshBasicNodeMaterial : MeshLambertNodeMaterial;
  const out = new Material({
    map, color, vertexColors: !!source.vertexColors, side: DoubleSide,
    transparent: alpha < 1 || !!map?.userData.alphaBlend, opacity: alpha || 1,
    alphaTest: 1 / 255, depthWrite: alpha >= 1 && !map?.userData.alphaBlend,
  });
  out.name = source.name;
  out.userData.nativeFog = source.fog !== false;
  out.userData.alphaAnimation = !!map?.userData.alphaCutout;
  // Fixed opaque parts may share a texture array with other parts (world-batches.mjs). The lighting tint moves the
  // map into colorNode, so the texture is kept here.
  out.userData.texture = map;
  out.userData.batch = !out.transparent && !out.userData.alphaAnimation && !lit;
  out.userData.nightLit = lit;
  resources.materials.push(out);
  return out;
}

/** Build ordinary Three meshes from a source-generated modern model. */
export function modernModel(asset, {night = false} = {}) {
  if (!asset || asset.version !== 1) throw new Error('Unsupported modern model asset.');
  const entries = new Map((asset.textures || []).map(entry => [entry.name, entry]));
  const resources = {textures: [], materials: []}, textureCache = new Map();
  const materials = (asset.materials || []).map(source => material(source, entries, textureCache, resources, night));
  const rig = {world: [new Matrix4()], moving: [false], animated: false, oneShot: false, update() {}};
  const draws = (asset.draws || []).map(draw => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(draw.pos, 3));
    const uv = draw.uv.slice(), map = materials[draw.material]?.map;
    for (let i = 0; i < uv.length; i += 2) {
      uv[i] /= map?.image.width || 1;
      uv[i + 1] /= map?.image.height || 1;
    }
    geometry.setAttribute('uv', new Float32BufferAttribute(uv, 2));
    if (draw.normal?.length) geometry.setAttribute('normal', new Float32BufferAttribute(draw.normal, 3));
    else geometry.computeVertexNormals();
    if (draw.color?.length) geometry.setAttribute('color', new Float32BufferAttribute(draw.color, 3));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return {geometry, material: materials[draw.material], rig, node: 0};
  });
  return {draws, ...resources};
}
