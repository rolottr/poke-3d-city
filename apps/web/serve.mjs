#!/usr/bin/env node
// Standalone server for the 3D cities showcase.
//
//   node apps/web/serve.mjs            -> http://127.0.0.1:8811/
//   PORT=9000 HOST=0.0.0.0 node apps/web/serve.mjs
//
// Routes:
//   /            -> apps/web/public/       (bundled via uiRelease)
//   /static/ui/* -> content-hashed UI bundles and assets (immutable, pre-compressed)
//   /build/*     -> runtime/native/build/  (prebuilt WASM core, brotli .br + gzip aware)
//   /data/*      -> runtime/native/data/   (streamed 3D & ROM assets, brotli .br + gzip aware)
//
// Every response carries COOP/COEP/CORP so the page is crossOriginIsolated
// (required for SharedArrayBuffer in core-worker.js).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { immutableCache, uiRelease } from './static-release.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const NATIVE_DIR = path.resolve(here, '../../runtime/native');
const PUBLIC_DIR = path.join(here, 'public');
const ROOTS = [
  { prefix: '/build/', dir: path.join(NATIVE_DIR, 'build') },
  { prefix: '/data/', dir: path.join(NATIVE_DIR, 'data') },
  { prefix: '/', dir: PUBLIC_DIR },
];

const ui = uiRelease(PUBLIC_DIR, NATIVE_DIR);
const PORT = Number(process.env.PORT || 8811);
const HOST = process.env.HOST || '127.0.0.1';
const LOG = !!process.env.LOG;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.m4a': 'audio/mp4',
  '.css': 'text/css; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.data': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.hgm': 'application/octet-stream',
  '.hgm-map': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
};

const ISOLATION = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

const PUBLIC_ROOT_ASSETS = new Map([
  ['/og-image.jpg', { file: path.join(PUBLIC_DIR, 'og-image.jpg'), type: 'image/jpeg' }],
  ['/apple-touch-icon.png', { file: path.join(PUBLIC_DIR, 'apple-touch-icon.png'), type: 'image/png' }],
]);

const COMPRESS = new Set(['.wasm', '.js', '.mjs', '.json', '.html', '.css', '.svg', '.txt', '.md', '.map', '.hgm', '.hgm-map']);
const IMMUTABLE_DATA_RE = /^\/data\/(?:hg\/[^/]+-[0-9a-f]{8,}\.bin|modern\/[^/]+-[0-9a-f]{8,}\.hgm|catalogue-[0-9a-f]{8,}\.json)$/;
const NO_CACHE = 'no-cache';

const snapRawHash = new Map();
const snapEncCache = new Map();
const diskEncCache = new Map();
const diskHashCache = new Map();
const upgrading = new Set();

const brotliOpts = (size, quality) => ({
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
    [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: size,
  },
});

function scheduleBrotliUpgrade(cache, cacheKey, raw, entry) {
  if (raw.length <= 4096 || entry.quality >= 11 || upgrading.has(cacheKey)) return;
  upgrading.add(cacheKey);
  zlib.brotliCompress(raw, brotliOpts(raw.length, 11), (err, best) => {
    upgrading.delete(cacheKey);
    if (!err && cache.get(cacheKey) === entry && best.length <= entry.body.length) {
      entry.body = best;
      entry.quality = 11;
    }
  });
}

function pickEncoding(req) {
  const accept = req.headers['accept-encoding'] || '';
  if (/\bbr\b/i.test(accept)) return 'br';
  if (/\bgzip\b/i.test(accept)) return 'gzip';
  return 'identity';
}

function etagMatches(header, etag) {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const clean = etag.replace(/^W\//, '');
  for (const part of header.split(',')) {
    if (part.trim().replace(/^W\//, '') === clean) return true;
  }
  return false;
}

function diskContentHash(src, baseTag) {
  const cached = diskHashCache.get(src);
  if (cached && cached.tag === baseTag) return cached.hash;
  const hash = createHash('sha256').update(fs.readFileSync(src)).digest('hex').slice(0, 12);
  diskHashCache.set(src, { tag: baseTag, hash });
  return hash;
}

function cacheControlFor(urlPath, versionParam, src, baseTag) {
  if (IMMUTABLE_DATA_RE.test(urlPath)) return immutableCache;
  if (versionParam && /^[0-9a-f]{12}$/i.test(versionParam) && diskContentHash(src, baseTag) === versionParam.toLowerCase()) {
    return immutableCache;
  }
  return NO_CACHE;
}

function rawHashFor(key, raw) {
  let h = snapRawHash.get(key);
  if (!h) {
    h = createHash('sha256').update(raw).digest('hex').slice(0, 32);
    snapRawHash.set(key, h);
  }
  return h;
}

function snapshotPayload(key, raw, ext, enc) {
  const compressible = COMPRESS.has(ext);
  const outEnc = compressible ? enc : 'identity';
  const cacheKey = `${key}:${outEnc}`;
  const cached = snapEncCache.get(cacheKey);
  if (cached) return cached;

  const h = rawHashFor(key, raw);
  let body = raw;
  let suffix = '';
  if (outEnc === 'br') {
    const q = raw.length > 512 * 1024 ? 5 : 6;
    body = zlib.brotliCompressSync(raw, brotliOpts(raw.length, q));
    suffix = '-br';
  } else if (outEnc === 'gzip') {
    body = zlib.gzipSync(raw, { level: 6 });
    suffix = '-gz';
  }
  const entry = { body, enc: outEnc, etag: `"${h}${suffix}"`, quality: outEnc === 'br' ? (raw.length > 512 * 1024 ? 5 : 6) : 6 };
  snapEncCache.set(cacheKey, entry);

  if (outEnc === 'br') scheduleBrotliUpgrade(snapEncCache, cacheKey, raw, entry);
  return entry;
}

function diskEncodedBody(file, baseTag, enc, pre) {
  const cacheKey = `${file}:${enc}`;
  const cached = diskEncCache.get(cacheKey);
  if (cached && cached.tag === baseTag) return cached.body;

  const diskBytes = fs.readFileSync(file);
  const raw = pre ? zlib.brotliDecompressSync(diskBytes) : diskBytes;
  let body;
  let quality = 6;
  if (enc === 'br') {
    quality = raw.length > 512 * 1024 ? 5 : 6;
    body = zlib.brotliCompressSync(raw, brotliOpts(raw.length, quality));
  } else {
    body = zlib.gzipSync(raw, { level: 6 });
  }
  const entry = { tag: baseTag, body, quality };
  diskEncCache.set(cacheKey, entry);

  if (enc === 'br') scheduleBrotliUpgrade(diskEncCache, cacheKey, raw, entry);
  return body;
}

function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, {
    ...ISOLATION,
    'Cache-Control': NO_CACHE,
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    ...extra,
  });
  res.end(body);
}

function resolvePath(urlPath) {
  for (const r of ROOTS) {
    if (urlPath === r.prefix.slice(0, -1) && r.prefix !== '/') return { redirect: r.prefix };
    if (urlPath.startsWith(r.prefix)) {
      const rel = urlPath.slice(r.prefix.length);
      const abs = path.resolve(r.dir, '.' + path.sep + rel);
      if (abs !== r.dir && !abs.startsWith(r.dir + path.sep)) return null;
      return { abs, root: r.dir };
    }
  }
  return null;
}

// Asynchronously pre-compresses critical boot assets and maps into memory after
// startup (fast q6 pass first, then q11 upgrade) so requests serve in <1ms.
async function warmCaches() {
  const brAsync = (buf, quality) => new Promise((resolve, reject) => {
    zlib.brotliCompress(buf, brotliOpts(buf.length, quality), (err, out) => (err ? reject(err) : resolve(out)));
  });

  for (const rel of ['data/heartgold.json', 'build/editor/data.json']) {
    const file = path.join(NATIVE_DIR, rel);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      const baseTag = `${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}`;
      const cacheKey = `${file}:br`;
      if (diskEncCache.get(cacheKey)?.tag === baseTag) continue;
      const raw = fs.readFileSync(file);
      const body = await brAsync(raw, 6);
      const entry = { tag: baseTag, body, quality: 6 };
      diskEncCache.set(cacheKey, entry);
      scheduleBrotliUpgrade(diskEncCache, cacheKey, raw, entry);
    } catch { /* optional file */ }
  }

  const snapJobs = [];
  for (const [name, raw] of ui.files) {
    const ext = path.extname(name).toLowerCase();
    if (COMPRESS.has(ext) && name === 'index.html') snapJobs.push({ key: ui.base + name, raw });
  }
  for (const [name, raw] of ui.objects) {
    const ext = path.extname(name).toLowerCase();
    if (COMPRESS.has(ext)) snapJobs.push({ key: ui.base + name, raw });
  }
  // Warm smaller critical JS/CSS/HTML first, then large map JSONs.
  snapJobs.sort((a, b) => a.raw.length - b.raw.length);

  // Pass 1: fast quality 6 (~10x faster than q11) so every asset is hot in RAM almost immediately.
  for (const job of snapJobs) {
    const cacheKey = `${job.key}:br`;
    if (snapEncCache.has(cacheKey)) continue;
    try {
      const h = rawHashFor(job.key, job.raw);
      const body = await brAsync(job.raw, 6);
      snapEncCache.set(cacheKey, { body, enc: 'br', etag: `"${h}-br"`, quality: 6 });
    } catch { /* ignore */ }
  }
  // Pass 2: upgrade assets > 4KB to Brotli quality 11 in the background for minimum wire size.
  for (const job of snapJobs) {
    const cacheKey = `${job.key}:br`;
    const entry = snapEncCache.get(cacheKey);
    if (!entry || entry.quality >= 11 || job.raw.length <= 4096 || upgrading.has(cacheKey)) continue;
    upgrading.add(cacheKey);
    try {
      const best = await brAsync(job.raw, 11);
      if (snapEncCache.get(cacheKey) === entry && best.length <= entry.body.length) {
        entry.body = best;
        entry.quality = 11;
      }
    } catch { /* ignore */ }
    finally { upgrading.delete(cacheKey); }
  }
}

const server = http.createServer((req, res) => {
  const t0 = LOG ? process.hrtime.bigint() : 0n;
  let reqUrl;
  let urlPath;
  try {
    reqUrl = new URL(req.url, 'http://x');
    urlPath = decodeURIComponent(reqUrl.pathname);
  } catch {
    return send(res, 400, 'bad request\n');
  }
  const versionParam = reqUrl.searchParams.get('v');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, 'method not allowed\n', undefined, { Allow: 'GET, HEAD' });
  }

  function finishLog(status, bytes, enc) {
    if (!LOG) return;
    res.on('finish', () => {
      const ms = (Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1);
      console.log(`${req.method} ${urlPath} ${status} ${bytes ?? '?'}B${enc && enc !== 'identity' ? ' ' + enc : ''} ${ms}ms`);
    });
  }

  function replySnapshot(name, raw, versioned) {
    const ext = path.extname(name).toLowerCase();
    const enc = pickEncoding(req);
    const key = versioned ? urlPath : ui.base + name;
    const item = snapshotPayload(key, raw, ext, enc);
    const headers = {
      ...ISOLATION,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': versioned ? immutableCache : NO_CACHE,
      ETag: item.etag,
      ...(COMPRESS.has(ext) ? { Vary: 'Accept-Encoding' } : {}),
      ...(item.enc !== 'identity' ? { 'Content-Encoding': item.enc } : {}),
    };
    if (etagMatches(req.headers['if-none-match'], item.etag)) {
      res.writeHead(304, headers);
      finishLog(304, 0, item.enc);
      return res.end();
    }
    res.writeHead(200, { ...headers, 'Content-Length': item.body.length });
    finishLog(200, item.body.length, item.enc);
    res.end(req.method === 'HEAD' ? undefined : item.body);
  }

  const rootAsset = PUBLIC_ROOT_ASSETS.get(urlPath);
  if (rootAsset) {
    return fs.stat(rootAsset.file, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, 'not found\n');
      const tag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
      const head = {
        ...ISOLATION,
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Content-Type': rootAsset.type,
        'Cache-Control': 'public, max-age=86400',
        ETag: tag,
      };
      if (etagMatches(req.headers['if-none-match'], tag)) {
        res.writeHead(304, head);
        finishLog(304, 0, 'identity');
        return res.end();
      }
      res.writeHead(200, { ...head, 'Content-Length': st.size });
      finishLog(200, st.size, 'identity');
      if (req.method === 'HEAD') return res.end();
      const s = fs.createReadStream(rootAsset.file);
      s.on('error', () => res.destroy());
      s.pipe(res);
    });
  }

  const bundled = /^\/static\/ui\/([a-zA-Z0-9][a-zA-Z0-9._-]*)$/.exec(urlPath);
  if (bundled) {
    const body = ui.objects.get(bundled[1]);
    if (!body) return send(res, 404, 'not found\n', undefined, { 'Cache-Control': 'no-store' });
    return replySnapshot(bundled[1], body, true);
  }
  if (urlPath.startsWith('/static/')) {
    return send(res, 404, 'not found\n', undefined, { 'Cache-Control': 'no-store' });
  }

  const isNative = urlPath.startsWith('/build/') || urlPath.startsWith('/data/') || urlPath === '/build' || urlPath === '/data';
  if (!isNative) {
    const uiName = urlPath === '/' ? 'index.html' : urlPath.slice(1);
    if (ui.files.has(uiName)) return replySnapshot(uiName, ui.files.get(uiName), false);
  }

  const r = resolvePath(urlPath);
  if (!r) return send(res, 404, 'not found\n');
  if (r.redirect) {
    res.writeHead(301, { ...ISOLATION, Location: r.redirect });
    return res.end();
  }

  let file = r.abs;
  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) {
      if (!urlPath.endsWith('/')) {
        res.writeHead(301, { ...ISOLATION, Location: urlPath + '/' });
        return res.end();
      }
      file = path.join(file, 'index.html');
      return fs.stat(file, (e2, st2) => serveFile(e2, st2));
    }
    serveFile(err, st);
  });

  function serveFile(err, st) {
    if (err || !st.isFile()) {
      return fs.stat(file + '.br', (e2, st2) => {
        if (e2 || !st2.isFile()) {
          if (urlPath === '/build/mods/index.json') {
            return send(res, 200, '[]', 'application/json; charset=utf-8');
          }
          return send(res, 404, 'not found: ' + urlPath + '\n');
        }
        reply(st2, file + '.br', true);
      });
    }
    reply(st, file, false);
  }

  function reply(st, src, pre) {
    const ext = path.extname(file).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const enc = pickEncoding(req);
    const compressible = pre || COMPRESS.has(ext);
    const outEnc = compressible ? enc : 'identity';
    const baseTag = `${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}`;
    const suffix = outEnc === 'br' ? '-br' : outEnc === 'gzip' ? '-gz' : '';
    const tag = `"${baseTag}${suffix}"`;
    const head = {
      ...ISOLATION,
      'Content-Type': type,
      'Cache-Control': cacheControlFor(urlPath, versionParam, src, baseTag),
      ETag: tag,
      ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
    };

    if (etagMatches(req.headers['if-none-match'], tag)) {
      res.writeHead(304, head);
      finishLog(304, 0, outEnc);
      return res.end();
    }

    let body = null;
    if (pre && outEnc === 'br') {
      head['Content-Encoding'] = 'br';
      head['Content-Length'] = st.size;
    } else if (pre && outEnc === 'gzip') {
      body = diskEncodedBody(src, baseTag, 'gzip', true);
      head['Content-Encoding'] = 'gzip';
      head['Content-Length'] = body.length;
    } else if (!pre && outEnc !== 'identity') {
      body = diskEncodedBody(src, baseTag, outEnc, false);
      head['Content-Encoding'] = outEnc;
      head['Content-Length'] = body.length;
    } else if (!pre) {
      head['Content-Length'] = st.size;
    }

    res.writeHead(200, head);
    finishLog(200, head['Content-Length'], outEnc);
    if (req.method === 'HEAD') return res.end();
    if (body) {
      res.end(body);
    } else {
      let s = fs.createReadStream(src);
      s.on('error', () => res.destroy());
      if (pre && outEnc === 'identity') s = s.pipe(zlib.createBrotliDecompress());
      s.pipe(res);
    }
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`serve.mjs: port ${PORT} on ${HOST} is already in use (set PORT=...)`);
    process.exit(2);
  }
  throw e;
});

server.listen(PORT, HOST, () => {
  console.log(`serve.mjs: http://${HOST}:${PORT}/  (web: ${PUBLIC_DIR}, /build/: ${ROOTS[0].dir}, /data/: ${ROOTS[1].dir})`);
  setImmediate(warmCaches);
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
