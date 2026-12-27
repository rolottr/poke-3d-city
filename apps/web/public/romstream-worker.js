// Demand-driven game data loader. Native and web reads share one range index.
import { restoreSprite, joinLz, XF_NCGR_REVERSE, XF_LZ_SPLIT } from './romstream-codecs.js';
import { rangeIndex, chunksForRange } from './romstream-ranges.js';
const MAGIC = 0x31434748, PARALLEL = 6, MAX_ATTEMPTS = 3, CACHE_LIMIT = 8 << 20;
const XF_MSG = 1, XF_NCGR = 2;
let man = null, base = null, ranges = [], target = null, written = null, assembly = null;
const payload = new Map(), loading = new Set(), failed = new Map(), attempts = new Map();
const critical = new Set(), downloaded = new Set(), requests = new Map();
let queue = [], cacheBytes = 0, bytesIn = 0;
const idleFailed = new Set();
let idleEnabled = false, idleCursor = 1, idleLoading = false, idleNextAt = 0;
const post = (message, transfer = []) => self.postMessage(message, transfer);
const hasData = c => payload.has(c) || !!written?.[c];
const needs = c => !hasData(c) || !!(assembly && !assembly.present[c]);
const demanded = c => critical.has(c) || !!assembly || [...requests.values()].some(chunks => chunks.includes(c));

self.onmessage = ({ data: m }) => {
  try {
    if (m.type === 'open') open(m.url, m.man).catch(error => post({ type: 'error', message: error.message }));
    else if (m.type === 'attach') attach(m);
    else if (m.type === 'detach') { target = null; written = null; }
    else if (m.type === 'want') {
      if (man && Number.isInteger(m.chunk) && m.chunk >= 0 && m.chunk < man.chunks.length) {
        critical.add(m.chunk); enqueue(m.chunk, true);
      }
    }
    else if (m.type === 'ensure') ensure(m);
    else if (m.type === 'boost') for (let c = 0; c < man.chunks.length; c++) { critical.add(c); enqueue(c); }
    else if (m.type === 'prefetch') for (const c of (m.chunks || []).slice(0, 8)) enqueue(c);
    else if (m.type === 'idle') idleEnabled = false;
    else if (m.type === 'assemble') assemble(m.id);
    pump();
  } catch (error) {
    if (m.id) post({ type: 'requestError', id: m.id, message: error.message });
    else post({ type: 'error', message: error.message });
  }
};

async function open(url, given) {
  const resolved = new URL(url, self.location.href);
  if (!given) {
    const response = await fetch(resolved.href, resolved.searchParams.has('v') ? undefined : { cache: 'no-cache' });
    if (!response.ok) throw new Error('The game data manifest did not load.');
    given = await response.json();
  }
  ranges = rangeIndex(given); man = given;
  base = new URL('.', resolved);
  post({ type: 'manifest', man }); critical.add(0); enqueue(0); pump();
}
function enqueue(c, first = false) {
  if (!man || !Number.isInteger(c) || c < 0 || c >= man.chunks.length) return;
  if (failed.has(c)) { if (critical.has(c)) fatal(failed.get(c)); checkRequests(); return; }
  if (!needs(c) || loading.has(c)) return;
  queue = queue.filter(id => id !== c);
  if (first) queue.unshift(c); else queue.push(c);
}
function pump() {
  while (loading.size < PARALLEL && queue.length) {
    const c = queue.shift(); if (needs(c) && !loading.has(c) && !failed.has(c)) fetchChunk(c);
  }
  if (!idleEnabled || !target || assembly || idleLoading || queue.length
    || loading.size >= PARALLEL || performance.now() < idleNextAt) return;
  while (idleCursor < man.chunks.length && (!needs(idleCursor) || idleFailed.has(idleCursor))) idleCursor++;
  if (idleCursor < man.chunks.length) {idleLoading = true; fetchChunk(idleCursor, true);}
}
async function fetchChunk(c, idle = false) {
  loading.add(c); const attempt = (attempts.get(c) || 0) + 1; attempts.set(c, attempt);
  const chunk = man.chunks[c];
  try {
    const response = await fetch(new URL(chunk.contentUrl || chunk.url, base), { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== chunk.size || new DataView(bytes.buffer).getUint32(0, true) !== MAGIC)
      throw new Error('Invalid chunk bytes');
    const view = new DataView(bytes.buffer), count = view.getUint32(4, true), head = 8 + count * 12;
    if (head > bytes.length || head + chunk.ranges.reduce((n, [, length]) => n + length, 0) !== bytes.length)
      throw new Error('Invalid chunk layout');
    for (let i = 0; i < count; i++) {
      const kind = view.getUint32(8 + i * 12, true), start = view.getUint32(12 + i * 12, true), length = view.getUint32(16 + i * 12, true);
      if (![XF_MSG, XF_NCGR, XF_NCGR_REVERSE, XF_LZ_SPLIT].includes(kind) || !chunk.ranges.some(([s, n]) => start >= s && start + length <= s + n))
        throw new Error('Invalid chunk transform');
    }
    if (chunk.decodedSha256) {
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('');
      if (hash !== chunk.decodedSha256) throw new Error('Chunk integrity check failed');
    }
    attempts.delete(c);
    payload.set(c, bytes); cacheBytes += bytes.length;
    if (!downloaded.has(c)) { downloaded.add(c); bytesIn += chunk.packed || bytes.length; }
    if (target && !written[c]) writeChunk(c);
    if (assembly && !assembly.present[c]) { placeChunk(c, assembly.u8, assembly.dv, 0); assembly.present[c] = true; }
    if (target || assembly) releasePayload(c);
    else while (cacheBytes > CACHE_LIMIT && payload.size > 1) {
      const oldest = [...payload.keys()].find(id => id !== 0); if (oldest === undefined) break; releasePayload(oldest);
    }
    checkRequests(); finishAssembly(); progress();
  } catch (error) {
    const message = `Game data chunk ${c} did not load (${error.message}).`;
    const corrupt = /Invalid chunk|integrity/.test(error.message);
    const required = demanded(c);
    if (attempt < MAX_ATTEMPTS && !corrupt) {
      // Keep the slot reserved during backoff, so concurrent demands cannot bypass the retry bound.
      setTimeout(() => {
        loading.delete(c);
        if (idle) idleLoading = false;
        if (!idle || demanded(c)) enqueue(c, true);
        pump();
      }, 250 * 2 ** (attempt - 1));
      return;
    }
    if (idle && !required) { idleFailed.add(c); attempts.delete(c); }
    else { failed.set(c, message); if (critical.has(c)) fatal(message); }
    checkRequests(); finishAssembly(); progress();
  }
  loading.delete(c);
  if (idle) {
    idleLoading = false;
    idleNextAt = performance.now() + 1000;
    setTimeout(pump, 1000);
  }
  pump();
}
function releasePayload(c) { const bytes = payload.get(c); if (bytes) { cacheBytes -= bytes.length; payload.delete(c); } }
function fatal(message) {
  if (target) { Atomics.store(target.i32, 0, -1); Atomics.add(target.i32, 1, 1); Atomics.notify(target.i32, 1); }
  post({ type: 'error', message });
}
function progress() { post({ type: 'progress', done: downloaded.size, chunks: man.chunks.length, bytes: bytesIn, total: man.packed, cacheBytes }); }
function ensure(m) {
  if (!target) throw new Error('The game data is not attached.');
  const chunks = chunksForRange(ranges, man.image, m.offset, m.length);
  requests.set(m.id, chunks);
  for (const c of chunks) enqueue(c, true);
  checkRequests();
}
function checkRequests() {
  for (const [id, chunks] of requests) {
    const error = chunks.map(c => failed.get(c)).find(Boolean);
    if (error) { post({ type: 'requestError', id, message: error }); requests.delete(id); }
    else if (chunks.every(c => written?.[c])) { post({ type: 'ensured', id }); requests.delete(id); }
  }
}
function attach(m) {
  if (!man || m.nchunks !== man.chunks.length) throw new Error('The core and game data manifest disagree.');
  target = { u8: new Uint8Array(m.buffer), dv: new DataView(m.buffer), i32: new Int32Array(m.buffer, m.block, 4),
    present: new Uint8Array(m.buffer, m.block + 16 + 12 * m.nranges, m.nchunks), romPtr: m.romPtr };
  written = new Array(m.nchunks).fill(false);
  for (const c of [...payload.keys()]) { writeChunk(c); releasePayload(c); }
  enqueue(0, true); checkRequests(); progress();
}
function placeChunk(c, u8out, dvout, base0) {
  const bytes = payload.get(c), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(4, true); let offset = 8 + count * 12;
  for (const [start, length] of man.chunks[c].ranges) { u8out.set(bytes.subarray(offset, offset + length), base0 + start); offset += length; }
  for (let i = 0; i < count; i++) {
    const kind = view.getUint32(8 + i * 12, true), start = base0 + view.getUint32(12 + i * 12, true), length = view.getUint32(16 + i * 12, true);
    if (kind === XF_MSG) encryptMsg(dvout, start, length);
    else if (kind === XF_NCGR) encryptNcgr(dvout, start, length);
    else if (kind === XF_NCGR_REVERSE) restoreSprite(dvout, start, length, true);
    else if (kind === XF_LZ_SPLIT) u8out.set(joinLz(u8out.subarray(start, start + length)), start);
  }
}
function writeChunk(c) {
  placeChunk(c, target.u8, target.dv, target.romPtr); written[c] = true;
  Atomics.store(target.present, c, 1);
  if (written.every(Boolean)) Atomics.store(target.i32, 0, 1);
  Atomics.add(target.i32, 1, 1); Atomics.notify(target.i32, 1);
}
function assemble(id) {
  if (!man) throw new Error('The game data manifest is not ready.');
  if (!assembly) {
    const buffer = new ArrayBuffer(man.image);
    assembly = { u8: new Uint8Array(buffer), dv: new DataView(buffer), present: new Array(man.chunks.length).fill(false), ids: [] };
    for (const c of payload.keys()) { placeChunk(c, assembly.u8, assembly.dv, 0); assembly.present[c] = true; }
  }
  assembly.ids.push(id);
  for (let c = 0; c < man.chunks.length; c++) enqueue(c);
  finishAssembly();
}
function finishAssembly() {
  if (!assembly) return;
  const error = [...failed.values()][0];
  if (error) { for (const id of assembly.ids) post({ type: 'requestError', id, message: error }); assembly = null; return; }
  if (!assembly.present.every(Boolean)) return;
  const { u8, ids } = assembly; assembly = null;
  ids.forEach((id, i) => { const buffer = i === ids.length - 1 ? u8.buffer : u8.buffer.slice(0); post({ type: 'image', id, buffer }, [buffer]); });
}

// ---- the game's own encodings (the pack stores these decrypted) -------------------
// Message bank (tools/msgenc): u16 count, u16 key, count x {u32 offset, u32 length}
// XORed with (765 * i * key) in both halves, strings of u16 XORed with a stream that
// starts at i * 596947 and steps by 18749 (i from 1).
function encryptMsg(dv, at, len) {
  const count = dv.getUint16(at, true), key = dv.getUint16(at + 2, true);
  for (let i = 1; i <= count; i++) {
    const e = at + 4 + 8 * (i - 1);
    const off = dv.getUint32(e, true), n = dv.getUint32(e + 4, true);
    let k = Math.imul(i, 596947) & 0xFFFF;
    for (let j = 0; j < n; j++) {
      const p = at + off + 2 * j;
      dv.setUint16(p, dv.getUint16(p, true) ^ k, true);
      k = (k + 18749) & 0xFFFF;
    }
    const ak = Math.imul(Math.imul(765, i), key) & 0xFFFF;
    const ak2 = (ak | (ak << 16)) >>> 0;
    dv.setUint32(e, (off ^ ak2) >>> 0, true);
    dv.setUint32(e + 4, (n ^ ak2) >>> 0, true);
  }
}

// Pokemon sprite character data (tools/nitrogfx Decode mode 2): u16s XORed front to
// back with an LCG seeded by the first encrypted u16. The pack keeps the seed in the
// first u16 (whose plain value is always 0).
function encryptNcgr(dv, at, len) {
  let state = dv.getUint16(at, true);
  dv.setUint16(at, 0, true);
  for (let i = 0; i + 1 < len; i += 2) {
    dv.setUint16(at + i, dv.getUint16(at + i, true) ^ (state & 0xFFFF), true);
    state = (Math.imul(state, 1103515245) + 24691) >>> 0;
  }
}
