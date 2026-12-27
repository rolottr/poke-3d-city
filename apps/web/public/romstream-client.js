// The page never reads a streamed ROM range until the loader has placed its bytes.
export function createRomStream({ worker, url, onProgress, onError }) {
  const pending = new Map(); let nextId = 0, imagePending = null;
  const stream = { worker, man: null, progress: null };
  let resolveManifest;
  stream.ready = new Promise(resolve => { resolveManifest = resolve; });
  function fail(message) {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(new Error(message)); }
    pending.clear();
    if (!stream.man) resolveManifest(null);
    onError(message);
  }
  worker.onmessage = ({ data: m }) => {
    if (m.type === 'manifest') { stream.man = m.man; resolveManifest(m.man); }
    else if (m.type === 'progress') { stream.progress = m; onProgress(m); }
    else if (m.type === 'error') fail(m.message);
    else if (m.type === 'ensured' || m.type === 'image' || m.type === 'requestError') {
      const request = pending.get(m.id); if (!request) return;
      pending.delete(m.id); clearTimeout(request.timer);
      if (m.type === 'requestError') request.reject(new Error(m.message));
      else request.resolve(m.type === 'image' ? new Uint8Array(m.buffer) : undefined);
    }
  };
  worker.onerror = event => { event.preventDefault(); fail(event.message || 'The game data worker stopped.'); };
  function request(type, args = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('The game data did not load in time. Reload to try again.')); }, 75000);
      pending.set(id, { resolve, reject, timer }); worker.postMessage({ type, id, ...args });
    });
  }
  stream.ensureRange = async (offset, length) => {
    if (!(await stream.ready)) throw new Error('The game data manifest did not load.');
    await request('ensure', { offset, length });
  };
  stream.boost = () => worker.postMessage({ type: 'boost' }); // Full data for deterministic replays only.
  stream.image = () => {
    if (!imagePending) imagePending = request('assemble').finally(() => { imagePending = null; });
    return imagePending;
  };
  stream.prefetch = chunks => worker.postMessage({ type: 'prefetch', chunks });
  stream.background = () => {};
  stream.prefetchProfile = async key => {
    const connection = globalThis.navigator?.connection;
    if (connection?.saveData || ['slow-2g', '2g'].includes(connection?.effectiveType) || connection?.downlink < 1) return;
    const man = await stream.ready; if (!man) return;
    let budget = 2 << 20;
    const chunks = [];
    for (const id of man.profiles?.[key] || []) {
      const size = man.chunks[id]?.packed;
      if (!Number.isInteger(size) || size > budget || chunks.length >= 8) break;
      chunks.push(id); budget -= size;
    }
    stream.prefetch(chunks);
  };
  const nearby = new Set();
  stream.prefetchMap = (map, x, z) => {
    if (!stream.man) return;
    const ids = [map, ...(stream.man.mapHints?.[map] || []).filter(([wx, wz]) => Math.abs(wx-x)+Math.abs(wz-z)<=3).map(([, , to]) => to)];
    for (const id of ids) if (!nearby.has(id)) {
      const key = stream.man.profileMaps?.[id];
      if (key) { nearby.add(id); stream.prefetchProfile(key); }
    }
  };
  const manifestUrl = new URL(url, globalThis.location?.href);
  fetch(manifestUrl.href, manifestUrl.searchParams.has('v') ? undefined : { cache: 'no-cache' }).then(r => {
    if (!r.ok) throw new Error(`Game data manifest: HTTP ${r.status}`);
    return r.json();
  }).then(man => worker.postMessage({ type: 'open', url: manifestUrl.href, man })).catch(error => fail(error.message));
  return stream;
}
