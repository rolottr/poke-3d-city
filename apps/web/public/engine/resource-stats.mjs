// Compact ownership accounting for the modern renderer. Geometry bytes are
// the unique typed-array buffers owned by the scene. Texture bytes are a
// logical texel-payload estimate, including configured mip levels and array
// layers; they are not GPU-driver resident-memory measurements.
import {
  AlphaFormat, RedFormat, RGFormat, RGBFormat, RGBAFormat,
  RedIntegerFormat, RGIntegerFormat, RGBIntegerFormat, RGBAIntegerFormat,
  UnsignedByteType, ByteType, ShortType, UnsignedShortType, IntType,
  UnsignedIntType, FloatType, HalfFloatType,
} from 'three/webgpu';

const channels = new Map([
  [AlphaFormat, 1], [RedFormat, 1], [RedIntegerFormat, 1],
  [RGFormat, 2], [RGIntegerFormat, 2],
  [RGBFormat, 3], [RGBIntegerFormat, 3],
  [RGBAFormat, 4], [RGBAIntegerFormat, 4],
]);
const typeBytes = new Map([
  [UnsignedByteType, 1], [ByteType, 1],
  [ShortType, 2], [UnsignedShortType, 2], [HalfFloatType, 2],
  [IntType, 4], [UnsignedIntType, 4], [FloatType, 4],
]);

function bytes(value) {
  if (ArrayBuffer.isView(value)) return value.byteLength;
  return Number.isFinite(value?.byteLength) ? value.byteLength : 0;
}

function bufferBytes(array, seen) {
  const buffer = array?.buffer;
  if (!buffer || seen.has(buffer)) return 0;
  seen.add(buffer);
  return Number.isFinite(buffer.byteLength) ? buffer.byteLength : bytes(array);
}

function mipLevels(width, height) {
  if (!width || !height) return 1;
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

function textureBytes(texture) {
  const image = texture?.image || {}, width = Number(image.width) || 0, height = Number(image.height) || 0;
  const depth = Number(image.depth || texture.depth) || 1;
  const dataBytes = bytes(image.data);
  const formatBytes = (channels.get(texture?.format) || 0) * (typeBytes.get(texture?.type) || 0);
  const base = dataBytes || width * height * depth * formatBytes;
  const mips = texture.mipmaps || [];
  if (!base && mips.length) return {bytes: mips.reduce((sum, mip) => sum + bytes(mip?.data ?? mip), 0), unknown: 0};
  if (!base) return {bytes: 0, unknown: 1};
  if (mips.length) return {bytes: base + mips.reduce((sum, mip) => sum + bytes(mip?.data ?? mip), 0), unknown: 0};
  const levels = texture.generateMipmaps ? mipLevels(width, height) : 1;
  // Array texture data already contains every layer. The mip factor therefore
  // applies to width and height only; depth stays constant at each level.
  let factor = 0, w = width, h = height;
  for (let level = 0; level < levels; level++) {
    factor += width && height ? (w * h) / (width * height) : 1;
    w = Math.max(1, Math.floor(w / 2)); h = Math.max(1, Math.floor(h / 2));
  }
  return {bytes: Math.round(base * factor), unknown: 0};
}

export function resourceStats({geometries = [], extraBuffers = [], textures = [], materials = [], shadowBytesLogical = 0} = {}) {
  const geometrySet = new Set(), textureSet = new Set(), materialSet = new Set(), buffers = new Set();
  let geometryBytes = 0, textureBytesLogical = 0, textureUnknown = 0;
  for (const geometry of geometries) {
    if (!geometry || geometrySet.has(geometry)) continue;
    geometrySet.add(geometry);
    for (const attribute of Object.values(geometry.attributes || {})) geometryBytes += bufferBytes(attribute?.array || attribute?.data?.array, buffers);
    geometryBytes += bufferBytes(geometry.index?.array, buffers);
  }
  for (const attribute of extraBuffers) geometryBytes += bufferBytes(attribute?.array || attribute, buffers);
  for (const texture of textures) {
    if (!texture || textureSet.has(texture)) continue;
    textureSet.add(texture);
    const size = textureBytes(texture);
    textureBytesLogical += size.bytes; textureUnknown += size.unknown;
  }
  for (const material of materials) if (material && !materialSet.has(material)) materialSet.add(material);
  return {
    geometryCount: geometrySet.size,
    geometryBytes,
    textureCount: textureSet.size,
    textureBytesLogical,
    textureUnknown,
    materialCount: materialSet.size,
    shadowBytesLogical,
  };
}

export function sumResourceStats(rows) {
  const out = resourceStats();
  for (const row of rows) for (const key of ['geometryCount', 'geometryBytes', 'textureCount', 'textureBytesLogical', 'textureUnknown', 'materialCount', 'shadowBytesLogical']) out[key] += row?.[key] || 0;
  return out;
}
