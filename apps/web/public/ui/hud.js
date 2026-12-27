import { tr, language, onLanguageChange } from '../i18n.js';
import { GameUiState, UI } from './state.js';
import { GamePanels } from './panels.js';
import { icon, esc } from './icons.js';

const CENTER_CAMERA_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>';

const CITY_ICONS = Object.freeze({
  valencia: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="13.5" r="7" fill="#ff9f38" fill-opacity=".28" stroke="#ffb85c"/><path d="M12 6.5c.3-2 1.8-3.4 4-3.7-.3 2.1-1.7 3.5-4 3.7Z" fill="#7ce0a1" stroke="#7ce0a1"/><path d="M12 6.5c-.4-1.4-1.2-2.4-2.2-3" stroke="#d6b47c"/><path d="M9 12a3.5 3.5 0 0 1 3.2-1.8" stroke="#ffe1a8"/></svg>',
  asturias: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 19 9.5 7l4.5 7 3-4.5L21.5 19Z" fill="#5ec98f" fill-opacity=".25" stroke="#7ce0a1"/><path d="M7.2 11 9.5 7l2.2 3.4-1.5 1-1.3-.9-1.7.5Z" fill="#e8f7ff" stroke="none"/><path d="M2.5 19h19" stroke="#7ce0a1"/></svg>',
  taichung: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v2M6 9.5c2-.5 4-2 6-4.5 2 2.5 4 4 6 4.5H6Z" fill="#ff8a7a" fill-opacity=".3" stroke="#ff9f8f"/><path d="M4.5 14.5c2.5-.5 5-1.5 7.5-3 2.5 1.5 5 2.5 7.5 3h-15Z" fill="#ffd76a" fill-opacity=".22" stroke="#ffd76a"/><path d="M8 14.5V20M16 14.5V20M12 14.5V20M5 20h14" stroke="#ffd76a"/></svg>',
  sf: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 5v15M17 5v15" stroke="#ff7a6b"/><path d="M2.5 15.5h19" stroke="#ff7a6b"/><path d="M2.5 11.5Q4.8 11.5 7 7q5 7.5 10 0 2.2 4.5 4.5 4.5" stroke="#ffa08e"/><path d="M7 10.5h10M10 12.5v3M14 12.5v3" stroke="#ff7a6b" stroke-width="1.5"/></svg>',
});

export const PRIMARY_CITIES = Object.freeze([
  Object.freeze({ key: 'valencia-city', label: 'Valencia', icon: CITY_ICONS.valencia }),
  Object.freeze({ key: 'asturias-uvieu', label: 'Asturias', icon: CITY_ICONS.asturias }),
  Object.freeze({ key: 'taichung', label: 'Taichung', icon: CITY_ICONS.taichung }),
  Object.freeze({ key: 'sf-hills', label: 'San Francisco', icon: CITY_ICONS.sf }),
]);

export function primaryCityFor(cityKey) {
  const k = String(cityKey || '');
  if (k.startsWith('asturias')) return PRIMARY_CITIES[1];
  if (k === 'taichung') return PRIMARY_CITIES[2];
  if (k === 'sf-hills' || k === 'san-francisco') return PRIMARY_CITIES[3];
  return PRIMARY_CITIES[0];
}

export function travelCityInfo(cityKey) {
  if (cityKey === 'seidor-go') {
    return { key: 'seidor-go', label: 'Seidor GO', icon: CITY_ICONS.valencia };
  }
  return primaryCityFor(cityKey);
}

function readMessageSpeed() {
  try {
    const n = Number(localStorage.getItem('hg.messageSpeed'));
    return [1, 2, 4].includes(n) ? n : 2;
  } catch {
    return 2;
  }
}

function setHidden(el, value) {
  if (el && el.hidden !== value) el.hidden = value;
}

function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

export class GameHud {
  constructor(shell) {
    this.shell = shell;
    this.state = new GameUiState(shell.getSession, shell.C);
    this.snapshot = null;
    this.mode = 'boot';
    this.returning = false;
    this.returnAttempts = 0;
    this.returnTimer = null;
    this.cityMenuOpen = false;
    this.displayedPrimaryKey = '';
    this.panels = new GamePanels(this);

    this.hudHost = document.getElementById('showcase-hud');
    this.socialHost = document.getElementById('hud-social');
    this.renderHudBar();

    // Prevent HUD / city dropdown / social pill touches or wheel events from reaching the 3D canvas underneath.
    for (const host of [this.hudHost, this.socialHost]) {
      if (!host) continue;
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'touchstart', 'touchmove', 'wheel']) {
        host.addEventListener(type, (e) => e.stopPropagation());
      }
    }

    this.socialHost?.addEventListener('click', (e) => {
      const link = e.target.closest('a');
      if (link && e.detail !== 0) link.blur();
    });

    this.hudHost?.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || b.disabled) return;
      const keyboard = e.detail === 0;
      if (!keyboard) b.blur();
      if (b.hasAttribute('data-city-toggle')) {
        this.setCityMenuOpen(!this.cityMenuOpen);
      } else if (b.dataset.cityKey) {
        const key = b.dataset.cityKey;
        const current = this.shell.currentCity?.() || '';
        const activePrimary = primaryCityFor(current);
        this.setCityMenuOpen(false);
        if (key && (key !== activePrimary.key || current === 'seidor-go')) {
          this.panels.close(false);
          this.shell.travelTo?.(key);
        }
      } else if (b.dataset.panel) {
        this.setCityMenuOpen(false);
        this.togglePanel(b.dataset.panel, undefined, keyboard);
      } else if (b.hasAttribute('data-character')) {
        this.setCityMenuOpen(false);
        this.panels.close(false);
        this.shell.openCharacterSelect?.();
      } else if (b.hasAttribute('data-center-camera')) {
        this.setCityMenuOpen(false);
        this.shell.resetCamera?.();
      } else if (b.hasAttribute('data-sound-toggle')) {
        this.setCityMenuOpen(false);
        this.shell.toggleSound?.();
      }
    });

    this.onDocPointerDown = (e) => {
      if (this.cityMenuOpen && !e.target?.closest?.('.hud-city-menu')) {
        this.setCityMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', this.onDocPointerDown, true);

    document.getElementById('scene-back')?.addEventListener('click', () => this.returnToGame());
    this.setSound(this.shell.soundMuted(), this.shell.soundVolume?.());

    document.getElementById('settings-zoom')?.addEventListener('input', (e) => this.shell.setZoomSlider(Number(e.target.value)));
    document.getElementById('settings-volume')?.addEventListener('input', (e) => this.shell.setVolume(Number(e.target.value) / 100));

    window.addEventListener('keydown', (e) => this.key(e), true);
    this.stopLanguage = onLanguageChange(() => {
      this.setCityMenuOpen(false);
      this.renderHudBar();
      this.setSound(this.shell.soundMuted(), this.shell.soundVolume?.());
      this.update();
    });
    this.timer = setInterval(() => this.update(), 200);
    window.addEventListener('pagehide', () => {
      clearInterval(this.timer);
      clearTimeout(this.returnTimer);
      document.removeEventListener('pointerdown', this.onDocPointerDown, true);
      this.stopLanguage();
    }, { once: true });
  }

  setCityMenuOpen(open) {
    const next = !!open;
    this.cityMenuOpen = next;
    const btn = document.getElementById('hud-city-btn');
    const menu = document.getElementById('hud-city-dropdown');
    if (btn) btn.setAttribute('aria-expanded', String(next));
    setHidden(menu, !next);
  }

  renderHudBar() {
    if (!this.hudHost) return;
    const activeCity = primaryCityFor(this.shell.currentCity?.());
    this.displayedPrimaryKey = activeCity.key;
    const es = language() === 'es';
    const cityLabel = es ? 'Cambiar de ciudad' : 'Switch city';
    const charLabel = tr('ui.character');
    const centerLabel = es ? 'Centrar cámara' : 'Center camera';
    const settingsLabel = tr('ui.settings');
    const muted = this.shell.soundMuted();
    const soundLabel = muted ? tr('ui.turn_sound_on') : tr('ui.turn_sound_off');

    const cityOptions = PRIMARY_CITIES.map((c) => {
      const active = c.key === activeCity.key;
      return `<button type="button" class="hud-city-option${active ? ' is-active' : ''}" role="option" aria-selected="${active ? 'true' : 'false'}" data-city-key="${esc(c.key)}"><span class="hud-city-icon">${c.icon}</span><span class="hud-city-option-name">${esc(c.label)}</span><span class="hud-city-check" aria-hidden="true">✓</span></button>`;
    }).join('');

    this.hudHost.innerHTML = `
      <div class="hud-corner hud-corner-left">
        <div class="hud-city-menu">
          <button id="hud-city-btn" type="button" class="hud-city-pill" data-city-toggle aria-haspopup="listbox" aria-expanded="${this.cityMenuOpen ? 'true' : 'false'}" aria-label="${esc(cityLabel)}" title="${esc(cityLabel)}">
            <span class="hud-city-icon">${activeCity.icon}</span>
            <span class="hud-city-name">${esc(activeCity.label)}</span>
            <span class="hud-city-caret" aria-hidden="true">▾</span>
          </button>
          <div id="hud-city-dropdown" class="hud-city-dropdown" role="listbox" aria-label="${esc(cityLabel)}"${this.cityMenuOpen ? '' : ' hidden'}>${cityOptions}</div>
        </div>
      </div>
      <div class="hud-corner hud-corner-right">
        <div class="hud-actions" role="toolbar" aria-label="${esc(es ? 'Controles del juego' : 'Game controls')}">
          <button id="hud-character-btn" type="button" class="hud-btn" data-character title="${esc(charLabel)}" aria-label="${esc(charLabel)}">${icon('person')}<span class="hud-btn-label">${esc(charLabel)}</span></button>
          <button id="hud-center-btn" type="button" class="hud-btn hud-btn-icon" data-center-camera title="${esc(centerLabel)} (C)" aria-label="${esc(centerLabel)}">${CENTER_CAMERA_ICON}</button>
          <button id="hud-sound-btn" type="button" class="hud-btn hud-btn-icon${muted ? ' is-muted' : ''}" data-sound-toggle title="${esc(soundLabel)}" aria-label="${esc(soundLabel)}" aria-pressed="${muted ? 'true' : 'false'}">${icon(muted ? 'sound-off' : 'sound-on')}</button>
          <button id="hud-settings-btn" type="button" class="hud-btn" data-panel="settings" title="${esc(settingsLabel)}" aria-label="${esc(settingsLabel)}">${icon('cog')}<span class="hud-btn-label">${esc(settingsLabel)}</span></button>
        </div>
      </div>`;
  }

  setSound(muted, volume = 1) {
    const percent = muted ? 0 : Math.round((volume ?? 1) * 100);
    const btn = document.getElementById('hud-sound-btn');
    if (btn) {
      btn.innerHTML = icon(percent ? 'sound-on' : 'sound-off');
      btn.classList.toggle('is-muted', !percent);
      btn.setAttribute('aria-pressed', String(!percent));
      const label = percent ? tr('ui.turn_sound_off') : tr('ui.turn_sound_on');
      btn.setAttribute('aria-label', label);
      btn.title = label;
    }
    const own = document.getElementById('settings-volume');
    if (own) {
      own.value = String(percent);
      own.setAttribute('aria-valuetext', `${percent}%`);
      own.style.setProperty('--fill', `${percent}%`);
      const ownOut = document.getElementById('settings-volume-value');
      if (ownOut) ownOut.textContent = `${percent}%`;
    }
  }

  setMode(mode) {
    if (mode === this.mode) {
      setHidden(document.getElementById('scene-back'), mode === 'field' || mode === 'battle' || mode === 'boot');
      const hudHidden = mode !== 'field' || !!this.panels.view;
      setHidden(this.hudHost, hudHidden);
      this.syncSocialPill();
      return;
    }
    const previous = this.mode;
    this.mode = mode;
    document.body.dataset.gameMode = mode;
    if (mode !== 'field') this.setCityMenuOpen(false);
    setHidden(document.getElementById('scene-back'), mode === 'field' || mode === 'battle' || mode === 'boot');
    const hudHidden = mode !== 'field' || !!this.panels.view;
    setHidden(this.hudHost, hudHidden);
    this.syncSocialPill();
    if (mode === 'battle' && previous !== 'battle') this.panels.close();
    this.shell.layout();
  }

  togglePanel(view, arg, keyboard = false) {
    this.setCityMenuOpen(false);
    if (this.panels.view === view) this.panels.close();
    else this.panels.open(view, arg, { keyboard });
  }

  returnToGame() {
    this.setCityMenuOpen(false);
    this.panels.close();
    this.shell.blockInput(!!this.shell.overlayActive?.());
    this.returnAttempts = 0;
    if (this.returning) return;
    this.returning = true;
    const started = performance.now();
    const back = () => {
      if (!this.returning) return;
      if (performance.now() - started > 10000) { this.returning = false; return; }
      if (!['native', 'menu'].includes(this.mode) || this.returnAttempts++ >= 16) { this.returning = false; return; }
      this.shell.press('B');
      this.returnTimer = setTimeout(back, 300);
    };
    back();
  }

  key(e) {
    if (this.shell.overlayActive?.()) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.repeat) return;
    if ((e.target.matches?.('input,textarea,select') || e.target.isContentEditable) && !(e.code === 'Escape' && this.panels.view)) return;
    let handled = true;
    if (e.code === 'Escape') {
      if (this.cityMenuOpen) this.setCityMenuOpen(false);
      else if (this.panels.view || this.mode === 'native' || this.mode === 'menu') this.returnToGame();
      else handled = false;
    } else if ((e.code === 'Enter' || e.code === 'Space') && e.target.matches?.('button') && e.target.closest?.('#left-panel')) {
      e.target.click();
    } else {
      handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  syncGameState() {
    this.snapshot = this.state.read();
    const s = this.snapshot;
    const mode = !s ? 'boot' : (s.flags & UI.BATTLE) ? 'battle' : (s.flags & UI.ROOT) ? 'menu' : (s.flags & UI.NATIVE) ? 'native' : 'field';
    const fieldBusy = mode === 'field' && !!s && !(s.flags & UI.FREE);
    if (this.fieldBusy !== fieldBusy) {
      this.fieldBusy = fieldBusy;
      document.body.dataset.fieldBusy = String(fieldBusy);
      this.shell.onFieldStateChange?.();
    }
    if (s && (s.flags & UI.FIELD)) this.shell.prefetchMap?.(s.mapId, s.x, s.z);
    this.setMode(mode);
    if (this.returning && (s?.flags & UI.FREE)) {
      clearTimeout(this.returnTimer);
      this.returnTimer = null;
      this.returning = false;
    }
    if (s && (s.flags & UI.FREE) && document.body.dataset.entryState === 'loading' && this.shell.entryReady?.() !== false) {
      document.body.dataset.entryState = 'ready';
      this.shell.layout();
      this.shell.onWorldReady?.();
    }
    return { s, mode };
  }

  syncCityHud() {
    const activeCity = primaryCityFor(this.shell.currentCity?.());
    if (activeCity.key !== this.displayedPrimaryKey) {
      this.displayedPrimaryKey = activeCity.key;
      const btn = document.getElementById('hud-city-btn');
      if (btn) {
        const iconEl = btn.querySelector('.hud-city-icon');
        const nameEl = btn.querySelector('.hud-city-name');
        if (iconEl) iconEl.innerHTML = activeCity.icon;
        if (nameEl) nameEl.textContent = activeCity.label;
      }
      const dropdown = document.getElementById('hud-city-dropdown');
      if (dropdown) {
        for (const opt of dropdown.querySelectorAll('.hud-city-option')) {
          const on = opt.dataset.cityKey === activeCity.key;
          opt.classList.toggle('is-active', on);
          opt.setAttribute('aria-selected', String(on));
        }
      }
    }
    const settingsBtn = document.getElementById('hud-settings-btn');
    if (settingsBtn) {
      settingsBtn.setAttribute('aria-pressed', String(this.panels.view === 'settings'));
    }
    const hudHidden = this.mode !== 'field' || !!this.panels.view;
    if (hudHidden && this.cityMenuOpen) this.setCityMenuOpen(false);
    setHidden(this.hudHost, hudHidden);
    this.syncSocialPill();
  }

  syncSocialPill() {
    if (!this.socialHost) return;
    const hudHidden = this.mode !== 'field' || !!this.panels.view;
    setHidden(this.socialHost, hudHidden);
    const dialogueOpen = !hudHidden && Boolean(this.fieldBusy || this.shell.isDialogueOpen?.());
    const hidden = hudHidden || dialogueOpen;
    if (hidden && this.socialHost.contains(document.activeElement)) {
      document.activeElement.blur?.();
    }
    this.socialHost.classList.toggle('is-hidden', dialogueOpen);
    this.socialHost.setAttribute('aria-hidden', String(hidden));
  }

  update() {
    this.state.setMessageSpeed(this.messageSpeed ??= readMessageSpeed());
    const { s, mode } = this.syncGameState();
    const titleEl = document.getElementById('scene-title');
    if (mode === 'field' && s) {
      const own = this.shell.mapName?.(s.mapId);
      const city = primaryCityFor(this.shell.currentCity?.()).label;
      setText(titleEl, own || city || 'POKE-3D-CITY');
    } else if (mode === 'boot') {
      setText(titleEl, 'POKE-3D-CITY');
    } else if (mode === 'native') {
      setText(titleEl, this.shell.travelTitle?.() || tr('ui.game_screen'));
    }
    this.shell.blockInput(!!this.panels.view || !!this.shell.overlayActive?.());
    this.syncCityHud();
    this.panels.render();
  }
}
