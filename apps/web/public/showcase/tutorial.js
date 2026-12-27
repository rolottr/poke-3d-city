import { language, onLanguageChange } from '../i18n.js';

export const TUTORIAL_STORAGE_KEY = 'hg_showcase_tutorial_done_v1';

const STEP_IDS = ['move', 'camera', 'zoom', 'centerCamera'];
const CAMERA_YAW_THRESHOLD = 1100;
const CAMERA_PITCH_THRESHOLD = 360;
const ZOOM_DELTA_THRESHOLD = 0.08;
const STEP_ADVANCE_MS = 460;
const COMPLETE_BANNER_MS = 3200;

const COPY = {
  en: {
    skip: 'Skip',
    stepOf: (i, n) => `${i}/${n}`,
    doneTitle: "You're ready — explore the cities!",
    doneSub: 'Replay this guide anytime from Settings.',
    zoomIn: 'Zoom in',
    zoomOut: 'Zoom out',
    replayHeading: 'Controls guide',
    replayHelp: 'Practice moving, rotating the camera, zooming, and centering your view.',
    replayBtn: 'Replay controls guide',
    cameraResetToast: 'Camera centered',
    steps: {
      move: {
        title: 'Move',
        touch: 'Tap anywhere on the ground to run there',
        desktop: 'Use WASD / Arrows or click ground to run',
      },
      camera: {
        title: 'Move Camera',
        touch: 'Drag with 1 finger to rotate the camera',
        desktop: 'Right-drag to rotate the camera',
      },
      zoom: {
        title: 'Zoom In & Out',
        touch: 'Pinch with 2 fingers to zoom in and out',
        desktop: 'Scroll or pinch trackpad to zoom in and out',
      },
      centerCamera: {
        title: 'Center Camera',
        touch: 'Tap the Center Camera icon in the top-right to reset your view',
        desktop: 'Click the Center Camera icon in the top-right to reset your view',
      },
    },
  },
  es: {
    skip: 'Omitir',
    stepOf: (i, n) => `${i}/${n}`,
    doneTitle: '¡Listo! Explora las ciudades.',
    doneSub: 'Puedes repetir esta guía cuando quieras en Ajustes.',
    zoomIn: 'Acercar',
    zoomOut: 'Alejar',
    replayHeading: 'Guía de controles',
    replayHelp: 'Practica moverte, girar la cámara, hacer zoom y centrar la vista.',
    replayBtn: 'Repetir guía de controles',
    cameraResetToast: 'Cámara centrada',
    steps: {
      move: {
        title: 'Moverte',
        touch: 'Toca en el suelo para correr hasta allí',
        desktop: 'Usa WASD / Flechas o haz clic en el suelo para correr',
      },
      camera: {
        title: 'Mover cámara',
        touch: 'Arrastra con 1 dedo para girar la cámara',
        desktop: 'Arrastra con clic derecho para girar la cámara',
      },
      zoom: {
        title: 'Acercar y alejar',
        touch: 'Pellizca con 2 dedos para acercar y alejar',
        desktop: 'Rueda del ratón o pellizco en trackpad para acercar y alejar',
      },
      centerCamera: {
        title: 'Centrar cámara',
        touch: 'Toca el icono de Centrar cámara arriba a la derecha para centrar la vista',
        desktop: 'Haz clic en el icono de Centrar cámara arriba a la derecha para centrar la vista',
      },
    },
  },
};

const STEP_ICONS = {
  move: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M3 12h18M12 3l-3 3m3-3 3 3M12 21l-3-3m3 3 3-3M3 12l3-3m-3 3 3 3M21 12l-3-3m3 3-3 3"/></svg>',
  camera: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 0 1-15.4 6.4M3 12a9 9 0 0 1 15.4-6.4"/><path d="M16 5h3V2M8 19H5v3"/></svg>',
  zoom: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8M8 11h6M11 8v6"/></svg>',
  centerCamera: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 13 4 4L19 7"/></svg>',
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function detectTouchMode() {
  if (typeof window === 'undefined') return false;
  if (window.matchMedia?.('(pointer: coarse)')?.matches) return true;
  if ((navigator.maxTouchPoints || 0) > 0 && window.innerWidth <= 1024) return true;
  return false;
}

function angleDiff(a, b) {
  let d = (((a - b) % 0x10000) + 0x10000) % 0x10000;
  if (d > 0x8000) d -= 0x10000;
  return Math.abs(d);
}

export function tutorialText(key) {
  const dict = COPY[language() === 'es' ? 'es' : 'en'];
  return dict[key] ?? COPY.en[key] ?? '';
}

export class ShowcaseTutorial {
  constructor({
    host,
    getPlayerPos,
    getCamera,
    getZoom,
    isGameplayVisible,
  }) {
    this.host = host;
    this.getPlayerPos = getPlayerPos;
    this.getCamera = getCamera;
    this.getZoom = getZoom;
    this.isGameplayVisible = isGameplayVisible;

    this.active = false;
    this.completedBanner = false;
    this.stepIndex = 0;
    this.stepCompleting = false;
    this.touchMode = detectTouchMode();
    this.autoTriggered = false;

    this.moveOrigin = null;
    this.camOrigin = null;
    this.camYawAccum = 0;
    this.camPitchAccum = 0;
    this.zoomInDone = false;
    this.zoomOutDone = false;
    this.zoomInAccum = 0;
    this.zoomOutAccum = 0;

    this.advanceTimer = null;
    this.bannerTimer = null;
    this.root = null;

    this.mount();
    this.stopLang = onLanguageChange(() => this.render());
    this.pollTimer = setInterval(() => this.tick(), 120);
    this.onResize = () => {
      const next = detectTouchMode();
      if (next !== this.touchMode) {
        this.touchMode = next;
        this.render();
      }
    };
    window.addEventListener('resize', this.onResize);
    window.addEventListener('pagehide', () => this.dispose(), { once: true });
  }

  mount() {
    if (!this.host) return;
    let el = document.getElementById('showcase-tutorial');
    if (!el) {
      el = document.createElement('aside');
      el.id = 'showcase-tutorial';
      el.setAttribute('aria-live', 'polite');
      el.hidden = true;
      this.host.appendChild(el);
    }
    this.root = el;
    this.root.addEventListener('click', (e) => {
      const skipBtn = e.target.closest('[data-tutorial-skip]');
      if (skipBtn) {
        e.stopPropagation();
        skipBtn.blur();
        this.skip();
      }
    });
  }

  isDoneSaved() {
    try {
      return localStorage.getItem(TUTORIAL_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  markDoneSaved() {
    try {
      localStorage.setItem(TUTORIAL_STORAGE_KEY, '1');
    } catch {}
  }

  clearDoneSaved() {
    try {
      localStorage.removeItem(TUTORIAL_STORAGE_KEY);
    } catch {}
  }

  setInputMode(isTouch) {
    const next = !!isTouch;
    if (this.touchMode !== next) {
      this.touchMode = next;
      if (this.active) this.render();
    }
  }

  maybeAutoStart() {
    if (this.autoTriggered || this.active || this.completedBanner) return false;
    if (this.isDoneSaved()) {
      this.autoTriggered = true;
      return false;
    }
    if (!this.isGameplayVisible?.()) return false;
    const pos = this.getPlayerPos?.();
    if (!pos || !pos.free) return false;
    this.autoTriggered = true;
    return this.start({ force: true });
  }

  start({ force = false } = {}) {
    if (!force && this.isDoneSaved()) return false;
    clearTimeout(this.advanceTimer);
    clearTimeout(this.bannerTimer);
    this.advanceTimer = null;
    this.bannerTimer = null;
    this.active = true;
    this.completedBanner = false;
    this.stepIndex = 0;
    this.stepCompleting = false;
    this.touchMode = detectTouchMode();
    this.beginStep(0);
    this.render();
    return true;
  }

  reset() {
    this.clearDoneSaved();
    this.autoTriggered = false;
    return this.start({ force: true });
  }

  skip() {
    clearTimeout(this.advanceTimer);
    clearTimeout(this.bannerTimer);
    this.advanceTimer = null;
    this.bannerTimer = null;
    this.active = false;
    this.completedBanner = false;
    this.stepCompleting = false;
    this.markDoneSaved();
    this.render();
  }

  currentStepId() {
    return this.active ? STEP_IDS[this.stepIndex] || null : null;
  }

  beginStep(index) {
    this.stepIndex = index;
    this.stepCompleting = false;
    const id = STEP_IDS[index];
    if (id === 'move') {
      const p = this.getPlayerPos?.();
      this.moveOrigin = p ? { x: p.x, z: p.z, mapId: p.mapId } : null;
    } else if (id === 'camera') {
      const c = this.getCamera?.();
      this.camOrigin = c ? { yaw: c.yaw, pitch: c.pitch } : null;
      this.camYawAccum = 0;
      this.camPitchAccum = 0;
    } else if (id === 'zoom') {
      this.zoomInDone = false;
      this.zoomOutDone = false;
      this.zoomInAccum = 0;
      this.zoomOutAccum = 0;
    }
  }

  completeCurrentStep() {
    if (!this.active || this.stepCompleting) return;
    this.stepCompleting = true;
    this.render();
    clearTimeout(this.advanceTimer);
    this.advanceTimer = setTimeout(() => {
      this.advanceTimer = null;
      if (!this.active) return;
      if (this.stepIndex + 1 < STEP_IDS.length) {
        this.beginStep(this.stepIndex + 1);
        this.render();
      } else {
        this.active = false;
        this.stepCompleting = false;
        this.completedBanner = true;
        this.markDoneSaved();
        this.render();
        clearTimeout(this.bannerTimer);
        this.bannerTimer = setTimeout(() => {
          this.bannerTimer = null;
          this.completedBanner = false;
          this.render();
        }, COMPLETE_BANNER_MS);
      }
    }, STEP_ADVANCE_MS);
  }

  syncHighlight(visible) {
    if (typeof document === 'undefined') return;
    const highlight = !!(visible && this.active && !this.stepCompleting && this.currentStepId() === 'centerCamera');
    document.body.classList.toggle('tut-highlight-center', highlight);
  }

  tick() {
    if (!this.active && !this.completedBanner) {
      this.maybeAutoStart();
      return;
    }
    const visible = !!this.isGameplayVisible?.();
    if (this.root) {
      const shouldHide = !visible || (!this.active && !this.completedBanner);
      if (this.root.hidden !== shouldHide) this.root.hidden = shouldHide;
    }
    this.syncHighlight(visible);
    if (!visible || !this.active || this.stepCompleting) return;

    const id = this.currentStepId();
    if (id === 'move') {
      const pos = this.getPlayerPos?.();
      if (!pos) return;
      if (!this.moveOrigin || this.moveOrigin.mapId !== pos.mapId) {
        this.moveOrigin = { x: pos.x, z: pos.z, mapId: pos.mapId };
        return;
      }
      if (pos.x !== this.moveOrigin.x || pos.z !== this.moveOrigin.z) {
        this.completeCurrentStep();
      }
    } else if (id === 'camera') {
      const cam = this.getCamera?.();
      if (!cam) return;
      if (!this.camOrigin) {
        this.camOrigin = { yaw: cam.yaw, pitch: cam.pitch };
        return;
      }
      if (angleDiff(cam.yaw, this.camOrigin.yaw) >= CAMERA_YAW_THRESHOLD
        || Math.abs(cam.pitch - this.camOrigin.pitch) >= CAMERA_PITCH_THRESHOLD) {
        this.completeCurrentStep();
      }
    }
  }

  onCameraTurn(dyaw, dpitch) {
    if (!this.active || this.stepCompleting || this.currentStepId() !== 'camera') return;
    if (!this.isGameplayVisible?.()) return;
    this.camYawAccum += Math.abs(dyaw || 0);
    this.camPitchAccum += Math.abs(dpitch || 0);
    if (this.camYawAccum >= CAMERA_YAW_THRESHOLD || this.camPitchAccum >= CAMERA_PITCH_THRESHOLD) {
      this.completeCurrentStep();
    }
  }

  onZoomChange(prevZoom, nextZoom, requestedFactor = 1) {
    if (!this.active || this.stepCompleting || this.currentStepId() !== 'zoom') return;
    if (!this.isGameplayVisible?.()) return;
    const zInfo = this.getZoom?.();
    const minZ = zInfo?.min ?? 1;
    const maxZ = zInfo?.max ?? 4;
    const diff = nextZoom - prevZoom;

    let changed = false;
    // Smaller zoom value = zoomed IN; larger zoom value = zoomed OUT.
    if (diff < -0.0005 || (requestedFactor < 0.96 && nextZoom <= minZ + 0.02)) {
      this.zoomInAccum += diff < 0 ? -diff : 0.04;
      if (!this.zoomInDone && (this.zoomInAccum >= ZOOM_DELTA_THRESHOLD || (requestedFactor < 0.96 && nextZoom <= minZ + 0.02))) {
        this.zoomInDone = true;
        changed = true;
      }
    }
    if (diff > 0.0005 || (requestedFactor > 1.04 && nextZoom >= maxZ - 0.02)) {
      this.zoomOutAccum += diff > 0 ? diff : 0.04;
      if (!this.zoomOutDone && (this.zoomOutAccum >= ZOOM_DELTA_THRESHOLD || (requestedFactor > 1.04 && nextZoom >= maxZ - 0.02))) {
        this.zoomOutDone = true;
        changed = true;
      }
    }

    if (this.zoomInDone && this.zoomOutDone) {
      this.completeCurrentStep();
    } else if (changed) {
      this.render();
    }
  }

  onCenterCamera() {
    if (!this.active || this.stepCompleting || this.currentStepId() !== 'centerCamera') return;
    if (!this.isGameplayVisible?.()) return;
    this.completeCurrentStep();
  }

  getState() {
    return {
      active: this.active,
      completedBanner: this.completedBanner,
      doneSaved: this.isDoneSaved(),
      stepIndex: this.stepIndex,
      stepCount: STEP_IDS.length,
      stepId: this.currentStepId(),
      stepCompleting: this.stepCompleting,
      touchMode: this.touchMode,
      zoomInDone: this.zoomInDone,
      zoomOutDone: this.zoomOutDone,
    };
  }

  render() {
    if (!this.root) return;
    const visible = !!this.isGameplayVisible?.();
    this.syncHighlight(visible);
    if ((!this.active && !this.completedBanner) || !visible) {
      this.root.hidden = true;
      return;
    }

    const dict = COPY[language() === 'es' ? 'es' : 'en'];
    this.root.hidden = false;

    if (this.completedBanner) {
      this.root.innerHTML = `
        <div class="tut-card tut-card-done" role="status">
          <span class="tut-icon tut-icon-done">${STEP_ICONS.check}</span>
          <div class="tut-body">
            <strong class="tut-title">${esc(dict.doneTitle)}</strong>
            <span class="tut-desc">${esc(dict.doneSub)}</span>
          </div>
        </div>`;
      return;
    }

    const stepId = STEP_IDS[this.stepIndex];
    const stepCopy = dict.steps[stepId];
    const instruction = this.touchMode ? stepCopy.touch : stepCopy.desktop;
    const dots = STEP_IDS.map((id, i) => {
      const done = i < this.stepIndex || (i === this.stepIndex && this.stepCompleting);
      const current = i === this.stepIndex && !this.stepCompleting;
      return `<i class="tut-dot${done ? ' is-done' : ''}${current ? ' is-current' : ''}"></i>`;
    }).join('');

    const zoomPills = stepId === 'zoom' ? `
      <div class="tut-subchecks">
        <span class="tut-chip${this.zoomInDone ? ' is-done' : ''}">${esc(dict.zoomIn)} ${this.zoomInDone ? '✓' : '○'}</span>
        <span class="tut-chip${this.zoomOutDone ? ' is-done' : ''}">${esc(dict.zoomOut)} ${this.zoomOutDone ? '✓' : '○'}</span>
      </div>` : '';

    this.root.innerHTML = `
      <div class="tut-card${this.stepCompleting ? ' is-step-done' : ''}" data-step="${esc(stepId)}">
        <span class="tut-icon${this.stepCompleting ? ' tut-icon-done' : ''}">${this.stepCompleting ? STEP_ICONS.check : STEP_ICONS[stepId]}</span>
        <div class="tut-body">
          <div class="tut-head">
            <span class="tut-step-badge">${esc(dict.stepOf(this.stepIndex + 1, STEP_IDS.length))}</span>
            <strong class="tut-title">${esc(stepCopy.title)}</strong>
            <span class="tut-dots" aria-hidden="true">${dots}</span>
          </div>
          <p class="tut-desc">${esc(instruction)}</p>
          ${zoomPills}
        </div>
        <button type="button" class="tut-skip" data-tutorial-skip>${esc(dict.skip)}</button>
      </div>`;
  }

  dispose() {
    clearInterval(this.pollTimer);
    clearTimeout(this.advanceTimer);
    clearTimeout(this.bannerTimer);
    window.removeEventListener('resize', this.onResize);
    this.stopLang?.();
    this.syncHighlight(false);
  }
}
