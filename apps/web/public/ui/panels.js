import { tr, language, setLanguage } from '../i18n.js';
import { esc, backButton, escKey } from './icons.js';
import { tutorialText } from '../showcase/tutorial.js';

const VIEWS = new Set(['settings']);
const ISOLATED_EVENTS = [
  'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
  'touchstart', 'touchmove', 'touchend', 'wheel', 'gesturestart',
];

function pageHead(title, eyebrow = '') {
  return `<header class="sx-head pg-head">${backButton(esc(tr('ui.game')))}<div class="sx-titles">${eyebrow ? `<span class="sx-eyebrow">${esc(eyebrow)}</span>` : ''}<h2 class="sx-title">${esc(title)}</h2></div>${escKey(tr('ui.section_sheet_esc'))}</header>`;
}

export class GamePanels {
  constructor(hud) {
    this.hud = hud;
    this.view = '';
    this.renderedLang = '';
    this.root = document.getElementById('left-panel');
    this.root.innerHTML = '<div class="panel-content"></div>';
    this.body = this.root.querySelector('.panel-content');

    // Isolate all touch/pointer/wheel gestures inside the Settings overlay so
    // scrolling or dragging sliders NEVER leaks to the 3D canvas underneath.
    for (const type of ISOLATED_EVENTS) {
      this.root.addEventListener(type, (e) => e.stopPropagation());
    }

    this.root.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || b.disabled) return;
      if (b.hasAttribute('data-panel-back')) this.back();
      else if (b.id === 'settings-replay-tutorial') {
        b.blur();
        this.close(false);
        this.hud.shell.replayTutorial?.();
      }
    });

    this.root.addEventListener('change', (e) => {
      if (e.target.id === 'language-select') {
        setLanguage(e.target.value);
      } else if (e.target.id === 'message-speed') {
        this.hud.messageSpeed = Number(e.target.value);
        this.hud.state.setMessageSpeed(this.hud.messageSpeed);
        try { localStorage.setItem('hg.messageSpeed', e.target.value); } catch {}
      } else if (e.target.id === 'graphics-quality') {
        try { localStorage.setItem('hg.graphics', e.target.value); } catch {}
        dispatchEvent(new CustomEvent('hg-graphics', { detail: e.target.value }));
      }
    });
  }

  open(view, _arg = null, { keyboard = false } = {}) {
    if (!VIEWS.has(view)) return;
    const opener = keyboard && !this.root.contains(document.activeElement) ? document.activeElement : this.opener;
    if (this.view) this.close(false);
    this.view = view;
    this.renderedLang = '';
    this.opener = keyboard ? opener : null;
    this.body.replaceChildren();
    this.root.scrollTop = 0;
    this.root.dataset.view = view;
    this.root.hidden = false;
    this.hud.shell.blockInput(true);
    this.hud.syncCityHud?.();
    this.render();
    if (keyboard) this.body.querySelector('[data-panel-back]')?.focus();
  }

  back() {
    this.hud.returnToGame();
  }

  close(restore = true) {
    if (this.view === 'settings') {
      const controls = document.getElementById('settings-controls');
      const store = document.getElementById('settings-store');
      if (controls && store) store.appendChild(controls);
    }
    this.view = '';
    this.renderedLang = '';
    this.root.hidden = true;
    delete this.root.dataset.view;
    this.body.replaceChildren();
    this.hud.syncCityHud?.();
    this.hud.shell.blockInput(!!this.hud.shell.overlayActive?.());
    if (restore) {
      const opener = this.opener;
      this.opener = null;
      if (opener?.isConnected) opener.focus();
    }
  }

  syncTutorialSettingsText() {
    const heading = document.getElementById('settings-tutorial-heading');
    const help = document.getElementById('settings-tutorial-help');
    const btn = document.getElementById('settings-replay-tutorial');
    if (heading) heading.textContent = tutorialText('replayHeading');
    if (help) help.textContent = tutorialText('replayHelp');
    if (btn) btn.textContent = tutorialText('replayBtn');
  }

  render() {
    if (!this.view) return;
    const h = this.hud;

    if (this.view === 'settings') {
      const lang = language();
      if (this.body.querySelector('#settings-controls')) {
        if (this.renderedLang !== lang) {
          this.renderedLang = lang;
          const head = this.body.querySelector('.pg-head');
          if (head) head.outerHTML = pageHead(tr('ui.settings'), tr('ui.game_audio_and_controls'));
          const langSelect = this.body.querySelector('#language-select');
          if (langSelect && langSelect.value !== lang) langSelect.value = lang;
          this.syncTutorialSettingsText();
        }
        return;
      }

      this.renderedLang = lang;
      this.body.innerHTML = `<div class="settings-sheet sx-view pg-settings">${pageHead(tr('ui.settings'), tr('ui.game_audio_and_controls'))}</div>`;
      const controls = document.getElementById('settings-controls');
      if (controls) this.body.querySelector('.pg-settings').append(controls);

      const langSelect = this.body.querySelector('#language-select');
      if (langSelect) langSelect.value = lang;
      const speed = this.body.querySelector('#message-speed');
      if (speed) speed.value = String(h.messageSpeed || 2);
      const gfx = this.body.querySelector('#graphics-quality');
      if (gfx) {
        try { gfx.value = localStorage.getItem('hg.graphics') === 'smooth' ? 'smooth' : 'full'; } catch {}
      }
      this.syncTutorialSettingsText();
      h.shell.refreshZoom?.();
      h.setSound(h.shell.soundMuted(), h.shell.soundVolume?.());
    }
  }
}
