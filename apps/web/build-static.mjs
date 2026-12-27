#!/usr/bin/env node
// Builds a self-contained static bundle in <repo>/dist/ for Vercel (or any static host
// sending COOP/COEP/CORP headers).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { uiRelease } from './static-release.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '../..');
const PUBLIC_DIR = path.join(here, 'public');
const NATIVE_DIR = path.join(REPO_ROOT, 'runtime/native');
const DIST_DIR = path.join(REPO_ROOT, 'dist');

function writeFileEnsureDir(dest, data) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, data);
}

function walkFiles(dir, onFile, relPrefix = '') {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(abs, onFile, rel);
    } else if (entry.isFile()) {
      onFile(abs, rel);
    }
  }
}

const t0 = performance.now();

fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(DIST_DIR, { recursive: true });

const ui = uiRelease(PUBLIC_DIR, NATIVE_DIR);
const indexHtml = ui.files.get('index.html');
if (!indexHtml) {
  throw new Error('uiRelease did not produce index.html');
}

let totalFiles = 0;
let totalBytes = 0;
let uiCount = 0;
let nativeDecompressed = 0;
let nativeCopied = 0;

function emit(dest, buf) {
  writeFileEnsureDir(dest, buf);
  totalFiles += 1;
  totalBytes += buf.length;
}

emit(path.join(DIST_DIR, 'index.html'), indexHtml);

for (const rootAsset of ['og-image.jpg', 'apple-touch-icon.png']) {
  const srcPath = path.join(PUBLIC_DIR, rootAsset);
  if (fs.existsSync(srcPath)) {
    emit(path.join(DIST_DIR, rootAsset), fs.readFileSync(srcPath));
  }
}

const staticUiDir = path.join(DIST_DIR, 'static/ui');
for (const [name, body] of [...ui.objects.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  emit(path.join(staticUiDir, name), body);
  uiCount += 1;
}

for (const sub of ['build', 'data']) {
  const srcRoot = path.join(NATIVE_DIR, sub);
  walkFiles(srcRoot, (abs, rel) => {
    if (rel.endsWith('.br')) {
      const outRel = `${sub}/${rel.slice(0, -3)}`;
      const decompressed = zlib.brotliDecompressSync(fs.readFileSync(abs));
      emit(path.join(DIST_DIR, outRel), decompressed);
      nativeDecompressed += 1;
    } else if (!fs.existsSync(abs + '.br')) {
      const outRel = `${sub}/${rel}`;
      const raw = fs.readFileSync(abs);
      emit(path.join(DIST_DIR, outRel), raw);
      nativeCopied += 1;
    }
  });
}

const modsIndexPath = path.join(DIST_DIR, 'build/mods/index.json');
if (!fs.existsSync(modsIndexPath)) {
  emit(modsIndexPath, Buffer.from('[]\n'));
}

const elapsedMs = Math.round(performance.now() - t0);
const totalMB = (totalBytes / (1024 * 1024)).toFixed(2);
console.log(
  `build-static: wrote ${totalFiles} files (${totalMB} MB) to dist/ in ${elapsedMs} ms ` +
  `(ui: ${uiCount}, native decompressed: ${nativeDecompressed}, native copied: ${nativeCopied})`,
);
