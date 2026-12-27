import { nativeAsset } from './asset-urls.js';
import { tr } from './i18n.js';

// Direct standalone boot into the 3D cities showcase.
async function enter() {
  document.body.dataset.entryPolicy = 'game';
  const message = document.getElementById('startup-message');
  if (message) {
    message.dataset.i18n = 'ui.loading_upper';
    message.textContent = tr('ui.loading_upper');
  }
  for (const [file, type] of [
    ['build/hgcore.wasm', 'application/wasm'],
    ['data/heartgold.json', 'application/json'],
  ]) {
    const href = nativeAsset(file);
    const resolved = new URL(href, location.href).href;
    if ([...document.head.querySelectorAll('link[rel="preload"]')].some((el) => el.href === resolved)) {
      continue;
    }
    const link = document.createElement('link');
    link.rel = 'preload';
    link.as = 'fetch';
    link.type = type;
    link.crossOrigin = 'anonymous';
    link.href = href;
    document.head.append(link);
  }
  await import('./app.js');
}

enter().catch((error) => {
  const message = document.getElementById('startup-message');
  if (message) {
    message.textContent = error.message || String(error);
    if (message.parentElement) message.parentElement.dataset.kind = 'err';
  }
  console.error('[entry]', error);
});
