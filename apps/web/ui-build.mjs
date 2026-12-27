import { buildSync } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const NODE_MODULES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'node_modules');

const CANDIDATE_ENTRIES = [
  'entry.js',
  'app.js',
  'core-worker.js',
  'romstream-worker.js',
  'audio-worklet.js',
  'ui/game.css',
  'ui/pages.css',
  'showcase/showcase.css',
];

export function buildUI(root, source) {
  const entries = CANDIDATE_ENTRIES.filter((name) => source.has(name));
  const outdir = path.join(root, '.ui-output');
  const result = buildSync({
    absWorkingDir: root,
    entryPoints: entries,
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    nodePaths: [NODE_MODULES],
    target: 'es2022',
    minify: true,
    write: false,
    metafile: true,
    outdir,
    entryNames: '[name]-[hash]',
    chunkNames: 'chunk-[hash]',
    assetNames: 'asset-[hash]',
    loader: { '.png': 'file', '.webp': 'file', '.jpg': 'file', '.woff2': 'file', '.ttf': 'file', '.svg': 'file' },
    publicPath: '/static/ui/',
    logLevel: 'error',
  });

  const objects = new Map();
  const urls = {};
  const outputsByFile = new Map();
  for (const output of result.outputFiles) {
    objects.set(path.basename(output.path), Buffer.from(output.contents));
  }
  for (const [output, info] of Object.entries(result.metafile.outputs)) {
    const base = path.basename(output);
    outputsByFile.set(base, info);
    if (info.entryPoint) {
      urls[info.entryPoint] = '/static/ui/' + base;
    } else if (!/\.(js|mjs|css|map)$/.test(base)) {
      const inputKeys = Object.keys(info.inputs || {});
      if (inputKeys.length === 1 && !urls[inputKeys[0]]) {
        urls[inputKeys[0]] = '/static/ui/' + base;
      }
    }
  }
  const preloadSet = new Set();
  const collectStaticChunks = (entryName) => {
    const url = urls[entryName];
    if (!url) return;
    const queue = [path.basename(url)];
    const visited = new Set(queue);
    while (queue.length) {
      const file = queue.shift();
      const info = outputsByFile.get(file);
      if (!info) continue;
      for (const imp of info.imports || []) {
        if (imp.kind !== 'import-statement') continue;
        const dep = path.basename(imp.path);
        if (!dep.endsWith('.js') || visited.has(dep)) continue;
        visited.add(dep);
        preloadSet.add('/static/ui/' + dep);
        queue.push(dep);
      }
    }
  };
  for (const entryName of ['entry.js', 'app.js', 'sandbox/game-map.mjs']) {
    collectStaticChunks(entryName);
  }
  const preloadChunks = [...preloadSet].sort();

  for (const [name, bytes] of source) {
    if (/\.(html|js|mjs|css)$/.test(name) || urls[name] || name === 'assets/team-style/characters.json') continue;
    let payload = bytes;
    const ext = path.extname(name).toLowerCase();
    if (ext === '.json') {
      try {
        const minified = Buffer.from(JSON.stringify(JSON.parse(bytes.toString('utf8'))));
        if (minified.length < bytes.length) payload = minified;
      } catch { /* keep raw bytes if non-standard JSON */ }
    }
    const hash = createHash('sha256').update(payload).digest('hex');
    const object = `asset-${hash}${ext}`;
    objects.set(object, payload);
    urls[name] = '/static/ui/' + object;
  }

  if (source.has('assets/team-style/characters.json')) {
    const data = JSON.parse(source.get('assets/team-style/characters.json'));
    const rewriteUrl = (value) => (value ? urls[value.replace(/^\.\//, '')] || value : value);
    if (Array.isArray(data)) {
      for (const row of data) {
        for (const field of ['image', 'animation']) {
          if (row[field]) row[field] = rewriteUrl(row[field]);
        }
      }
    } else if (data && typeof data === 'object') {
      if (data.sheet) data.sheet = rewriteUrl(data.sheet);
      if (Array.isArray(data.characters)) {
        for (const row of data.characters) {
          for (const field of ['image', 'animation']) {
            if (row[field]) row[field] = rewriteUrl(row[field]);
          }
        }
      }
    }
    const bytes = Buffer.from(JSON.stringify(data));
    const object = 'asset-' + createHash('sha256').update(bytes).digest('hex') + '.json';
    objects.set(object, bytes);
    urls['assets/team-style/characters.json'] = '/static/ui/' + object;
  }

  return { objects, urls, preloadChunks };
}
