// Reversible transport transforms. The native game always receives its original bytes.
export const XF_MSG = 1, XF_NCGR = 2, XF_NCGR_REVERSE = 3, XF_LZ_SPLIT = 4;

export function storeSprite(input, reverse = false) {
  if (input.length < 2 || input.length % 2) throw new Error('Invalid sprite transform length.');
  const bytes = Uint8Array.from(input), view = new DataView(bytes.buffer);
  const anchor = reverse ? bytes.length - 2 : 0, seed = view.getUint16(anchor, true);
  let state = seed;
  for (let i = reverse ? bytes.length - 2 : 0; reverse ? i >= 0 : i < bytes.length; i += reverse ? -2 : 2) {
    view.setUint16(i, view.getUint16(i, true) ^ (state & 65535), true);
    state = (Math.imul(state, 1103515245) + 24691) >>> 0;
  }
  view.setUint16(anchor, seed, true);
  return bytes;
}

export function restoreSprite(view, at, length, reverse = false) {
  const anchor = at + (reverse ? length - 2 : 0);
  let state = view.getUint16(anchor, true); view.setUint16(anchor, 0, true);
  for (let i = reverse ? length - 2 : 0; reverse ? i >= 0 : i < length; i += reverse ? -2 : 2) {
    view.setUint16(at + i, view.getUint16(at + i, true) ^ (state & 65535), true);
    state = (Math.imul(state, 1103515245) + 24691) >>> 0;
  }
}

function lzHeader(bytes) {
  if (bytes.length < 4 || ![0x10, 0x11].includes(bytes[0])) throw new Error('Not Nitro LZ data.');
  let size = bytes[1] | bytes[2] << 8 | bytes[3] << 16, header = 4;
  if (!size && bytes[0] === 0x11 && bytes.length >= 8) { size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true); header = 8; }
  if (!size || size > 64 << 20) throw new Error('Invalid Nitro LZ size.');
  return { size, header, type: bytes[0] };
}
function match(bytes, at, type) {
  const a = bytes[at], b = bytes[at + 1]; let count = 2, length, distance;
  if (type === 0x10) { length = (a >>> 4) + 3; distance = ((a & 15) << 8 | b) + 1; }
  else if ((a >>> 4) === 0) { count = 3; length = ((a & 15) << 4 | b >>> 4) + 17; distance = ((b & 15) << 8 | bytes[at + 2]) + 1; }
  else if ((a >>> 4) === 1) { count = 4; length = ((a & 15) << 12 | b << 4 | bytes[at + 2] >>> 4) + 273; distance = ((bytes[at + 2] & 15) << 8 | bytes[at + 3]) + 1; }
  else { length = (a >>> 4) + 1; distance = ((a & 15) << 8 | b) + 1; }
  if (at + count > bytes.length) throw new Error('Truncated Nitro LZ match.');
  return { count, length, distance };
}

// Group flags and back-references ahead of literals, without changing the length.
// This lets Brotli find patterns that are hidden by the existing LZ byte stream.
export function splitLz(input) {
  try {
    const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    const { size, header, type } = lzHeader(bytes), controls = [], literals = [];
    let at = header, output = 0;
    while (output < size) {
      if (at >= bytes.length) throw new Error('Truncated Nitro LZ flags.');
      const flags = bytes[at++]; controls.push(flags);
      for (let bit = 7; bit >= 0 && output < size; bit--) {
        if (flags & 1 << bit) {
          const item = match(bytes, at, type);
          if (item.distance > output || output + item.length > size) throw new Error('Invalid Nitro LZ distance.');
          for (let i = 0; i < item.count; i++) controls.push(bytes[at++]); output += item.length;
        } else { if (at >= bytes.length) throw new Error('Truncated Nitro LZ literal.'); literals.push(bytes[at++]); output++; }
      }
    }
    const result = new Uint8Array(bytes.length);
    result.set(bytes.subarray(0, header)); result.set(controls, header); result.set(literals, header + controls.length);
    result.set(bytes.subarray(at), header + controls.length + literals.length);
    return result;
  } catch { return null; }
}

export function joinLz(bytes) {
  const { size, header, type } = lzHeader(bytes); let control = header, output = 0, literals = 0;
  while (output < size) {
    if (control >= bytes.length) throw new Error('Truncated split LZ flags.');
    const flags = bytes[control++];
    for (let bit = 7; bit >= 0 && output < size; bit--) {
      if (flags & 1 << bit) {
        const item = match(bytes, control, type);
        if (item.distance > output || output + item.length > size) throw new Error('Invalid split LZ match.');
        control += item.count; output += item.length;
      } else { literals++; output++; }
    }
  }
  if (control + literals > bytes.length) throw new Error('Truncated split LZ literals.');
  const result = new Uint8Array(bytes.length); result.set(bytes.subarray(0, header));
  let at = header, read = header, literal = control; output = 0;
  while (output < size) {
    const flags = bytes[read++]; result[at++] = flags;
    for (let bit = 7; bit >= 0 && output < size; bit--) {
      if (flags & 1 << bit) {
        const item = match(bytes, read, type); result.set(bytes.subarray(read, read + item.count), at);
        read += item.count; at += item.count; output += item.length;
      } else { result[at++] = bytes[literal++]; output++; }
    }
  }
  result.set(bytes.subarray(control + literals), at);
  return result;
}
