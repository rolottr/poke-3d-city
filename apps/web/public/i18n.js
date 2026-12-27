import i18next from './vendor/i18next.js';
import english from './locales/en.json' with { type: 'json' };
import spanish from './locales/es.json' with { type: 'json' };
import registry from './locales/languages.json' with { type: 'json' };

const STORAGE_KEY = 'hg.language';
export const languages = Object.freeze(registry);
const supported = new Set(languages.map(({ code }) => code));

function normalizeLangTag(raw) {
  if (typeof raw !== 'string') return null;
  const base = raw.trim().toLowerCase().split(/[-_]/)[0];
  return supported.has(base) ? base : null;
}

function urlLanguage() {
  try {
    const search = globalThis.location?.search;
    if (!search) return null;
    return normalizeLangTag(new URLSearchParams(search).get('lang'));
  } catch { return null; }
}

function savedLanguage() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return supported.has(saved) ? saved : null;
  } catch { return null; }
}

function detectBrowserLanguage(fallback = 'en') {
  try {
    const nav = globalThis.navigator;
    const candidates = Array.isArray(nav?.languages) && nav.languages.length
      ? nav.languages
      : (nav?.language ? [nav.language] : []);
    for (const tag of candidates) {
      const matched = normalizeLangTag(tag);
      if (matched) return matched;
    }
  } catch { /* fall back to default */ }
  return fallback;
}

let userSwitched = false;
function initialLanguage() {
  return urlLanguage() || savedLanguage() || detectBrowserLanguage('en');
}

function resolveStoredOrBrowserLanguage(fallback = 'en', { fromStorage = false } = {}) {
  const saved = savedLanguage();
  if (fromStorage) {
    return saved || (!userSwitched && urlLanguage()) || detectBrowserLanguage(fallback);
  }
  if (!userSwitched) {
    const fromUrl = urlLanguage();
    if (fromUrl) return fromUrl;
  }
  return saved || detectBrowserLanguage(fallback);
}

const resources = { en: { translation: english }, es: { translation: spanish } };
await i18next.init({
  lng: initialLanguage(),
  fallbackLng: 'en', supportedLngs: [...supported], resources,
  interpolation: { escapeValue: false },
});

const memo = new Map();
export const tr = (key, options) => {
  if (typeof key !== 'string' || options !== undefined && (options === null || typeof options !== 'object'))
    return i18next.t(key, options);
  let id = i18next.language + '\u0000' + key;
  for (const name in options) {
    const value = options[name];
    if (value !== null && (typeof value === 'object' || typeof value === 'function')) return i18next.t(key, options);
    id += '\u0000' + name + '\u0001' + typeof value + '\u0001' + value;
  }
  let text = memo.get(id);
  if (text === undefined) {
    text = i18next.t(key, options);
    if (typeof text !== 'string') return text;
    if (memo.size >= 4096) memo.clear();
    memo.set(id, text);
  }
  return text;
};
export const language = () => i18next.resolvedLanguage;
const escapeHtml = value => String(value).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// Bind only labels explicitly marked in source. Never inspect dialogue, chat,
// descriptions, names, or arbitrary text to decide whether to translate it.
export const label = key => `<span data-i18n="${key}">${escapeHtml(tr(key))}</span>`;
export function translateElements(root = document) {
  for (const node of root.querySelectorAll('[data-i18n]')) {
    const value = tr(node.dataset.i18n);
    // Retain icons, keycaps and inputs inside a labelled control.
    const text = [...node.childNodes].find(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim());
    if (text) text.textContent = value;
    else if (!node.children.length) node.textContent = value;
  }
  for (const attribute of ['aria-label', 'title', 'placeholder']) {
    for (const node of root.querySelectorAll(`[data-i18n-${attribute}]`)) {
      node.setAttribute(attribute, tr(node.getAttribute(`data-i18n-${attribute}`)));
    }
  }
}

function syncControls() {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = language();
  if(document.documentElement.dataset.pageTitle)document.title=tr(document.documentElement.dataset.pageTitle);
  translateElements();
  const select = document.getElementById('language-select');
  if (select) {
    if (!select.options.length) for (const item of languages) select.add(new Option(item.name, item.code));
    select.value = language();
  }
  document.documentElement.dataset.localeReady = 'true';
}

export async function setLanguage(code, { persist = true } = {}) {
  if (!supported.has(code)) return;
  // Store the choice before publishing it to views, including rapid switches.
  if (persist) {
    userSwitched = true;
    try { localStorage.setItem(STORAGE_KEY, code); } catch { /* Keep the in-memory choice. */ }
  }
  if (code === language()) return;
  await i18next.changeLanguage(code);
}
export function onLanguageChange(callback) {
  i18next.on('languageChanged', callback);
  return () => i18next.off('languageChanged', callback);
}

onLanguageChange(syncControls);
syncControls();
const restoreLanguage = (fromStorage = false) =>
  setLanguage(resolveStoredOrBrowserLanguage(language(), { fromStorage }), { persist: false });
globalThis.window?.addEventListener('storage', event => {
  if (event.key === STORAGE_KEY || event.key === null) restoreLanguage(true);
});
globalThis.window?.addEventListener('pageshow', () => restoreLanguage(false));
globalThis.document?.addEventListener('visibilitychange', () => {
  if (!document.hidden) restoreLanguage(false);
});
globalThis.document?.getElementById('language-select')?.addEventListener('change', event => setLanguage(event.target.value));
