// HTML selects a compatible native release. Code and UI assets retain stable URLs.
export const nativeAsset = name => {
  const key = name.startsWith('./') ? name.slice(2) : name.startsWith('/') ? name.slice(1) : name;
  const base = globalThis.hgAssets?.nativeBase || new URL(globalThis.location.href).searchParams.get('native') || '/';
  return new URL(globalThis.hgAssets?.nativeFiles?.[key] || base + key, globalThis.location.origin).href;
};
export const uiAsset = name => {
  const key = name.startsWith('./') ? name.slice(2) : name.startsWith('/') ? name.slice(1) : name;
  return new URL(globalThis.hgAssets?.ui?.[key] || '/' + key, globalThis.location.origin).href;
};
export const coreWorkerAsset = () => uiAsset('core-worker.js');

// A page image fails only while the server restarts (a local rebuild, a deploy): load it again after 1, 2, 4 and 8 s.
if (globalThis.document?.addEventListener) document.addEventListener('error', e => {
  const img = e.target, n = Number(img?.dataset?.retry || 0);
  if (img?.tagName !== 'IMG' || !img.src || n >= 4) return;
  img.dataset.retry = String(n + 1);
  const src = img.src;
  setTimeout(() => { if (img.isConnected && img.src === src) { img.removeAttribute('src'); img.src = src; } }, 1000 << n);
}, true);
