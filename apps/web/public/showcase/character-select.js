import { uiAsset } from '../asset-urls.js';
import { tr, language, onLanguageChange } from '../i18n.js';
import { DEFAULT_APPEARANCE, sanitizeAppearance, saveAppearance } from './appearance.js';

const STRINGS = {
  en: {
    title: 'Choose Your Character',
    play: 'Play',
    select: 'Select',
    cancel: 'Cancel',
    retry: 'Try again',
    loadFailed: 'Could not load characters.',
    closeLabel: 'Close character selector',
  },
  es: {
    title: 'Elige tu personaje',
    play: 'Jugar',
    select: 'Elegir',
    cancel: 'Cancelar',
    retry: 'Reintentar',
    loadFailed: 'No se pudieron cargar los personajes.',
    closeLabel: 'Cerrar selector de personaje',
  },
};

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);

function textOf(key) {
  const dict = STRINGS[language() === 'es' ? 'es' : 'en'];
  return dict[key];
}

let cachedCharactersPromise = null;

function loadCharacters() {
  if (!cachedCharactersPromise) {
    cachedCharactersPromise = fetch(uiAsset('assets/team-style/characters.json'))
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((payload) => {
        const list = Array.isArray(payload) ? payload : payload.characters || [];
        const cols = Number(payload?.cols) || 6;
        const rows = Number(payload?.rows) || Math.ceil(list.length / cols);
        const tile = Number(payload?.tile) || 32;
        const sheetUrl = payload?.sheet ? uiAsset(payload.sheet) : '';
        const characters = list
          .filter((item) => !item.reserved)
          .map((item, idx) => ({
            ...item,
            col: Number.isInteger(item.col) ? item.col : idx % cols,
            row: Number.isInteger(item.row) ? item.row : Math.floor(idx / cols),
          }));
        return { sheetUrl, cols, rows, tile, characters };
      })
      .catch((err) => {
        cachedCharactersPromise = null;
        throw err;
      });
  }
  return cachedCharactersPromise;
}

function appearanceFor(character) {
  return {
    ...DEFAULT_APPEARANCE,
    sprite: character ? character.sprite : DEFAULT_APPEARANCE.sprite,
    sex: character ? character.sex : DEFAULT_APPEARANCE.sex,
  };
}

export class CharacterSelect {
  constructor({
    initialAppearance = DEFAULT_APPEARANCE,
    initialCity = 'valencia-city',
    cities = [],
    onConfirm,
    onCancel,
    blockInput,
  } = {}) {
    this.initialAppearance = sanitizeAppearance(initialAppearance);
    this.lastAppearance = { ...this.initialAppearance };
    this.cities = Array.isArray(cities) ? cities : [];
    this.initialCity = initialCity || this.cities[0]?.key || 'valencia-city';
    this.selectedCity = this.initialCity;
    this.onConfirm = onConfirm;
    this.onCancel = onCancel;
    this.blockInput = blockInput;

    this.mode = 'welcome';
    this.draft = { ...this.initialAppearance };
    this.characters = [];
    this.sheet = { url: '', cols: 6, rows: 1, tile: 32 };
    this._blocking = false;
    this._confirmed = false;
    this._openSeq = 0;
    this.preloadState = {
      cityLabel: this.cities.find((c) => c.key === this.selectedCity)?.label || 'Valencia',
      pct: 0,
      ready: false,
      failed: false,
      stage: '',
    };

    this.root = document.createElement('dialog');
    this.root.id = 'showcase-character-select';
    this.root.className = 'sc-dialog';
    this.root.setAttribute('aria-modal', 'true');
    this.root.setAttribute('aria-labelledby', 'sc-dialog-title');

    // Keep keyboard typing and clicks inside the modal from reaching the 3D game controls.
    for (const evt of ['keydown', 'keyup', 'keypress', 'pointerdown', 'pointerup']) {
      this.root.addEventListener(evt, (event) => {
        event.stopPropagation();
      });
    }

    this.root.addEventListener('cancel', (event) => {
      if (this.mode === 'welcome') {
        event.preventDefault();
      }
    });

    this.root.addEventListener('click', (event) => {
      if (this.mode === 'change' && event.target === this.root) {
        this.close();
      }
    });

    this.root.addEventListener('close', () => {
      this._setInputBlocked(false);
      const wasConfirmed = this._confirmed;
      this._confirmed = false;
      if (!wasConfirmed && this.mode === 'change') {
        this.onCancel?.();
      }
    });

    document.body.appendChild(this.root);

    this._unsubLang = onLanguageChange(() => {
      if (this.isOpen() && this.characters.length) {
        this._renderShell();
      }
    });
  }

  _setInputBlocked(blocked) {
    if (this._blocking === blocked) return;
    this._blocking = blocked;
    this.blockInput?.(blocked);
  }

  isOpen() {
    return Boolean(this.root && this.root.open);
  }

  setPreloadProgress({ cityLabel, pct, ready, failed, stage } = {}) {
    if (cityLabel) this.preloadState.cityLabel = cityLabel;
    if (typeof stage === 'string') this.preloadState.stage = stage;
    if (typeof pct === 'number' && Number.isFinite(pct)) {
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      this.preloadState.pct = Math.max(this.preloadState.pct, clamped);
    }
    if (ready !== undefined) {
      this.preloadState.ready = Boolean(ready);
      if (this.preloadState.ready) {
        this.preloadState.pct = 100;
        this.preloadState.failed = false;
      }
    }
    if (failed !== undefined) {
      this.preloadState.failed = Boolean(failed);
    }
    this._syncPreloadBar();
  }

  _preloadLabelText() {
    const city = this.preloadState.cityLabel || 'Valencia';
    if (this.preloadState.ready) return tr('loading.city_ready', { city });
    return tr('loading.preparing_city', { city, pct: this.preloadState.pct });
  }

  _syncPreloadBar() {
    const box = this.root?.querySelector('#sc-preload');
    if (!box) return;
    const { pct, ready, failed } = this.preloadState;
    box.classList.toggle('is-ready', ready);
    box.classList.toggle('is-error', failed && !ready);
    const dot = box.querySelector('.sc-preload-dot');
    if (dot) dot.textContent = ready ? '✓' : '';
    const label = box.querySelector('.sc-preload-label');
    if (label) label.textContent = this._preloadLabelText();
    const fill = box.querySelector('.sc-preload-fill');
    if (fill) fill.style.width = `${ready ? 100 : Math.max(4, pct)}%`;
  }

  async open({ mode = 'welcome', currentAppearance, currentCity } = {}) {
    this.mode = mode === 'change' ? 'change' : 'welcome';
    this.root.dataset.mode = this.mode;
    this._confirmed = false;

    const baseAppearance = currentAppearance || this.lastAppearance || this.initialAppearance;
    this.draft = sanitizeAppearance(baseAppearance);

    const candidateCity = currentCity || this.selectedCity || this.initialCity;
    if (this.cities.length && !this.cities.some((c) => c.key === candidateCity)) {
      this.selectedCity = this.cities[0].key;
    } else {
      this.selectedCity = candidateCity;
    }

    const seq = ++this._openSeq;
    if (!this.root.open) {
      this.root.showModal();
    }
    this._setInputBlocked(true);

    if (!this.characters.length) {
      this._renderLoading();
      try {
        const loaded = await loadCharacters();
        if (seq !== this._openSeq || !this.root.open) return;
        this.characters = loaded.characters;
        this.sheet = {
          url: loaded.sheetUrl,
          cols: loaded.cols,
          rows: loaded.rows,
          tile: loaded.tile,
        };
      } catch {
        if (seq !== this._openSeq || !this.root.open) return;
        this._renderError();
        return;
      }
    }

    const matched = this._findCharacter(this.draft.sprite);
    if (matched) {
      this.draft = appearanceFor(matched);
    }

    this._renderShell();
  }

  close() {
    if (this.root.open) {
      this.root.close();
    } else {
      this._setInputBlocked(false);
    }
  }

  destroy() {
    this._unsubLang?.();
    this.close();
    this.root.remove();
  }

  _findCharacter(sprite) {
    return this.characters.find((c) => c.sprite === sprite)
      || this.characters.find((c) => c.sprite === DEFAULT_APPEARANCE.sprite)
      || this.characters[0]
      || null;
  }

  _renderLoading() {
    this.root.innerHTML = `
      <div class="sc-shell">
        <div class="sc-loading">
          <span class="sc-spinner" aria-hidden="true"></span>
          <p>${esc(tr('ui.loading_your_choices'))}</p>
        </div>
      </div>`;
  }

  _renderError() {
    const isWelcome = this.mode === 'welcome';
    this.root.innerHTML = `
      <div class="sc-shell">
        <div class="sc-loading">
          <p class="sc-error-text">${esc(textOf('loadFailed'))}</p>
          <div class="sc-error-actions">
            <button type="button" class="sc-btn sc-btn-primary" data-action="retry">${esc(textOf('retry'))}</button>
            ${!isWelcome ? `<button type="button" class="sc-btn sc-btn-ghost" data-action="cancel">${esc(textOf('cancel'))}</button>` : ''}
          </div>
        </div>
      </div>`;
    this.root.querySelector('[data-action="retry"]')?.addEventListener('click', () => {
      this.open({ mode: this.mode, currentAppearance: this.draft, currentCity: this.selectedCity });
    });
    this.root.querySelector('[data-action="cancel"]')?.addEventListener('click', () => this.close());
  }

  _renderShell() {
    const isWelcome = this.mode === 'welcome';
    const selected = this._findCharacter(this.draft.sprite);
    const sheetStyle = `--sc-sheet:url('${esc(this.sheet.url)}');--sc-cols:${this.sheet.cols};--sc-rows:${this.sheet.rows}`;

    this.root.innerHTML = `
      <div class="sc-shell" style="${sheetStyle}">
        <header class="sc-header">
          <div class="sc-header-inner">
            <div class="sc-header-brand">
              ${isWelcome ? `<img class="sc-brand-logo" src="${esc(uiAsset('assets/team-style/logo.webp'))}" alt="POKE-3D-CITY" width="960" height="255" decoding="async">` : ''}
              <h2 id="sc-dialog-title">${esc(textOf('title'))}</h2>
            </div>
            ${!isWelcome ? `<button type="button" class="sc-close" data-action="cancel" aria-label="${esc(textOf('closeLabel'))}">×</button>` : ''}
          </div>
        </header>

        <div class="sc-body">
          <div class="sc-char-grid" id="sc-char-grid" role="listbox" aria-label="${esc(textOf('title'))}">
            ${this.characters
              .map((c) => {
                const isSelected = c.sprite === this.draft.sprite;
                return `<button type="button" class="sc-char-card" role="option" data-sprite="${c.sprite}" aria-selected="${isSelected}" aria-pressed="${isSelected}" title="${esc(c.name)}">
                  <span class="sc-char-sprite" aria-hidden="true" style="--sc-col:${c.col};--sc-row:${c.row}"></span>
                  <span class="sc-char-name">${esc(c.name)}</span>
                </button>`;
              })
              .join('')}
          </div>
        </div>

        <footer class="sc-footer">
          ${isWelcome ? `
          <div class="sc-preload${this.preloadState.ready ? ' is-ready' : ''}" id="sc-preload" role="status" aria-live="polite">
            <span class="sc-preload-dot" aria-hidden="true">${this.preloadState.ready ? '✓' : ''}</span>
            <span class="sc-preload-label">${esc(this._preloadLabelText())}</span>
            <span class="sc-preload-track" aria-hidden="true"><i class="sc-preload-fill" style="width:${this.preloadState.ready ? 100 : Math.max(4, this.preloadState.pct)}%"></i></span>
          </div>` : ''}
          <div class="sc-footer-inner">
            <div class="sc-selected-pill" id="sc-selected-pill">
              ${selected ? `<span id="sc-selected-sprite" class="sc-char-sprite sc-selected-sprite" aria-hidden="true" style="--sc-col:${selected.col};--sc-row:${selected.row}"></span>` : ''}
              <span id="sc-selected-name">${esc(selected?.name || '')}</span>
            </div>
            <div class="sc-footer-actions">
              ${!isWelcome ? `<button type="button" class="sc-btn sc-btn-ghost" data-action="cancel">${esc(textOf('cancel'))}</button>` : ''}
              <button type="button" class="sc-btn sc-btn-primary" data-action="confirm">
                <span>${esc(isWelcome ? textOf('play') : textOf('select'))}</span>
              </button>
            </div>
          </div>
        </footer>
      </div>`;

    this._bindEvents();

    const activeBtn = this.root.querySelector('.sc-char-card[aria-pressed="true"]');
    activeBtn?.scrollIntoView({ block: 'nearest' });
  }

  _bindEvents() {
    const grid = this.root.querySelector('#sc-char-grid');
    if (grid) {
      grid.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-sprite]');
        if (!btn) return;
        this._selectSprite(Number(btn.dataset.sprite));
      });

      grid.addEventListener('dblclick', (event) => {
        const btn = event.target.closest('[data-sprite]');
        if (!btn) return;
        this._selectSprite(Number(btn.dataset.sprite));
        this._confirm();
      });
    }

    this.root.querySelectorAll('[data-action="cancel"]').forEach((btn) => {
      btn.addEventListener('click', () => this.close());
    });

    this.root.querySelector('[data-action="confirm"]')?.addEventListener('click', () => {
      this._confirm();
    });
  }

  _selectSprite(sprite) {
    const char = this._findCharacter(sprite);
    if (!char) return;
    this.draft = appearanceFor(char);

    this.root.querySelectorAll('[data-sprite]').forEach((btn) => {
      const isMatch = Number(btn.dataset.sprite) === char.sprite;
      btn.setAttribute('aria-pressed', String(isMatch));
      btn.setAttribute('aria-selected', String(isMatch));
    });

    const spriteEl = this.root.querySelector('#sc-selected-sprite');
    const nameEl = this.root.querySelector('#sc-selected-name');
    if (spriteEl) {
      spriteEl.style.setProperty('--sc-col', String(char.col));
      spriteEl.style.setProperty('--sc-row', String(char.row));
    }
    if (nameEl) nameEl.textContent = char.name;
  }

  _confirm() {
    const char = this._findCharacter(this.draft.sprite);
    const saved = saveAppearance(appearanceFor(char));
    this.lastAppearance = { ...saved };
    const cityKey = this.selectedCity;
    this._confirmed = true;
    this.close();
    this.onConfirm?.({ appearance: saved, cityKey });
  }
}
