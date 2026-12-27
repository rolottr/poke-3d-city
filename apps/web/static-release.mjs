import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildUI } from './ui-build.mjs';

export const immutableCache = 'public, max-age=31536000, immutable';

export const NATIVE_ASSET_KEYS = [
  'data/heartgold.json',
  'build/hgcore.wasm',
  'build/core.mjs',
  'build/hgcore.mjs',
  'build/rom_mods.mjs',
  'build/editor/data.json',
];

export function fileContentHash(file) {
  const src = fs.existsSync(file) ? file : (fs.existsSync(file + '.br') ? file + '.br' : null);
  if (!src) return null;
  try {
    const st = fs.statSync(src);
    if (!st.isFile()) return null;
    return createHash('sha256').update(fs.readFileSync(src)).digest('hex').slice(0, 12);
  } catch {
    return null;
  }
}

export function collectNativeFiles(nativeRoot) {
  const nativeFiles = {};
  const nativeHashes = {};
  if (!nativeRoot || !fs.existsSync(nativeRoot)) return { nativeFiles, nativeHashes };
  for (const rel of NATIVE_ASSET_KEYS) {
    const hash = fileContentHash(path.join(nativeRoot, rel));
    if (!hash) continue;
    nativeHashes[rel] = hash;
    nativeFiles[rel] = `/${rel}?v=${hash}`;
  }
  return { nativeFiles, nativeHashes };
}

export function snapshot(root, skip = new Set()) {
  const files = new Map();
  function walk(dir, prefix = '') {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = prefix + entry.name;
      if (entry.name.startsWith('.') || skip.has(name) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), name + '/');
      else if (entry.isFile()) files.set(name, fs.readFileSync(path.join(dir, entry.name)));
    }
  }
  walk(root);
  return files;
}

export function uiRelease(root, nativeRoot = path.resolve(root, '../../../runtime/native')) {
  const files = snapshot(root, new Set(['data', 'og-image.jpg', 'apple-touch-icon.png']));
  const { objects, urls, preloadChunks = [] } = buildUI(root, files);
  const { nativeFiles, nativeHashes } = collectNativeFiles(nativeRoot);
  const hash = createHash('sha256');
  for (const [name, body] of [...objects].sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(name).update(body);
  }
  for (const [name, digest] of Object.entries(nativeHashes).sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(name).update(digest);
  }
  const version = hash.digest('hex');
  const runtimeURLs = Object.fromEntries(
    Object.entries(urls).filter(([name]) =>
      /\.(json|css|hgm-map|m4a)$/.test(name) ||
      [
        'app.js',
        'core-worker.js',
        'romstream-worker.js',
        'audio-worklet.js',
        'assets/team-style/logo.webp',
        'assets/team-style/backdrop.webp',
      ].includes(name),
    ),
  );
  const settings = JSON.stringify({ nativeBase: '/', nativeFiles, ui: runtimeURLs }).replaceAll('<', '\\u003c');
  const resolve = (name) => (
    nativeFiles[name] || (name.startsWith('build/') || name.startsWith('data/') ? '/' + name : urls[name])
  );
  if (files.has('index.html')) {
    let html = files.get('index.html').toString()
      .replace('<head>', `<head>\n<script>globalThis.hgAssets=${settings}</script>`)
      .replace(/(href|src)="\.\/([^"#]+)"/g, (match, attr, rel) => (resolve(rel) ? `${attr}="${resolve(rel)}"` : match));
    const chunkPreloads = preloadChunks
      .filter((href) => !html.includes(`href="${href}"`))
      .map((href) => `<link rel="modulepreload" href="${href}">`)
      .join('\n');
    if (chunkPreloads) html = html.replace('</head>', `${chunkPreloads}\n</head>`);
    files.set('index.html', Buffer.from(html));
  }
  return { files, objects, urls, nativeFiles, nativeHashes, version, base: '/static/ui/', nativeBase: '/' };
}
