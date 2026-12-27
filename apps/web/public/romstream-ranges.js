// A ROM read can cross chunk boundaries. The index is shared by web and native reads.
export function rangeIndex(manifest) {
  if (![2, 3].includes(manifest?.version) || !Number.isSafeInteger(manifest.image) || manifest.image <= 0
      || !Array.isArray(manifest.chunks) || !manifest.chunks.length) throw new Error('Invalid game data manifest.');
  const ranges = [];
  manifest.chunks.forEach((chunk, id) => {
    if (!Number.isSafeInteger(chunk.size) || chunk.size < 8 || !Array.isArray(chunk.ranges) || typeof chunk.url !== 'string')
      throw new Error('Invalid game data chunk.');
    for (const [start, length] of chunk.ranges) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length <= 0 || start + length > manifest.image)
        throw new Error('Invalid game data range.');
      ranges.push({ start, end: start + length, chunk: id });
    }
  });
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) if (ranges[i].start < ranges[i - 1].end) throw new Error('Game data ranges overlap.');
  return ranges;
}

export function chunksForRange(ranges, imageSize, offset, length) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > imageSize)
    throw new Error('The game data read is outside the image.');
  if (!length) return [];
  let lo = 0, hi = ranges.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (ranges[mid].end <= offset) lo = mid + 1; else hi = mid; }
  const chunks = new Set();
  for (let i = lo; i < ranges.length && ranges[i].start < offset + length; i++) chunks.add(ranges[i].chunk);
  return [...chunks];
}
