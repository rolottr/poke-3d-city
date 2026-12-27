// sandbox/section-banner.mjs - displays the name of a city zone over the top screen when crossing into it.

export const BANNER_MS = 3000;
export const SLIDE_MS = 167;

const STYLE_ID = 'sandbox-banner-style';
const BANNER_CSS = `
.game-travel { position:absolute; left:50%; bottom:16px; transform:translateX(-50%); z-index:4; display:flex; align-items:center; gap:12px; max-width:calc(100% - 24px); padding:10px 14px; background:#fff4d6; color:#25354c; border:3px solid #416c9d; border-radius:8px; font:20px PokemonDS,monospace; }
.game-travel[hidden] { display:none; }
.game-travel-button { color:#25354c; background:#f7c961; border:2px solid #416c9d; border-radius:6px; padding:8px; font:inherit; cursor:pointer; }
.game-travel-button:disabled { opacity:.6; cursor:default; }
@media(max-width:600px) { .game-travel { flex-wrap:wrap; justify-content:center; } }
.game-banner { --line:#303851; --rim:#b2e3fb; --light:#69c3fb; --middle:#30aaeb; --deep:#008adb; --dark:#1871c3;
  position:absolute; z-index:4; box-sizing:border-box; display:flex; justify-content:center; width:8.0625em; height:1.6875em; margin:.1875em 0 0 .25em; padding:.25em 0 0 .1875em;
  font-family:PokemonDS,monospace; font-size:32px; font-weight:400; line-height:1; letter-spacing:0; color:#dbf3fb; text-shadow:.0625em 0 #186192, 0 .0625em #186192, .0625em .0625em #186192; white-space:nowrap; pointer-events:none;
  background:linear-gradient(90deg, transparent .0625em, var(--line) 0 .125em, var(--rim) 0) 0 .5em / .25em .1875em no-repeat border-box,
    linear-gradient(90deg, transparent .0625em, var(--line) 0 .125em, var(--rim) 0) 0 .9375em / .25em .1875em no-repeat border-box,
    linear-gradient(90deg, var(--rim) .125em, var(--dark) 0 .1875em, var(--line) 0 .25em, transparent 0) 7.75em .5em / .3125em .1875em no-repeat border-box,
    linear-gradient(90deg, var(--rim) .125em, var(--dark) 0 .1875em, var(--line) 0 .25em, transparent 0) 7.75em .9375em / .3125em .1875em no-repeat border-box;
  animation:game-banner-in .167s linear; }
.game-banner[hidden] { display:none; }
.game-banner::before, .game-banner::after { content:''; position:absolute; z-index:-1; box-sizing:border-box; }
.game-banner::before { inset:.0625em 0; border:.0625em solid var(--line); border-radius:.25em .3125em .3125em .25em;
  background:linear-gradient(var(--light) .625em, var(--middle) 0 .75em, var(--deep) 0) padding-box;
  box-shadow:inset .125em .125em var(--rim), inset -.0625em -.0625em var(--dark), inset -.1875em -.1875em var(--rim);
  --sides:linear-gradient(#000 .4375em, transparent 0 .625em, #000 0 .875em, transparent 0 1.0625em, #000 0);
  -webkit-mask:linear-gradient(#000 0 0) .25em 0 / 7.5em 100% no-repeat, var(--sides) 0 0 / .25em 100% no-repeat, var(--sides) 7.75em 0 / .3125em 100% no-repeat;
  mask:linear-gradient(#000 0 0) .25em 0 / 7.5em 100% no-repeat, var(--sides) 0 0 / .25em 100% no-repeat, var(--sides) 7.75em 0 / .3125em 100% no-repeat; }
.game-banner::after { inset:0 .4375em 0 .3125em; border-block:.0625em solid var(--line);
  background:linear-gradient(var(--rim) .125em, var(--light) 0 .6875em, var(--middle) 0 .8125em, var(--deep) 0 1.375em, var(--rim) 0 1.5em, var(--dark) 0) padding-box;
  --waves:repeating-linear-gradient(90deg, transparent 0 .0625em, #000 0 .3125em, transparent 0 .5em);
  -webkit-mask:linear-gradient(90deg, #000 .0625em, transparent 0), var(--waves);
  mask:linear-gradient(90deg, #000 .0625em, transparent 0), var(--waves); }
.game-banner.leaving { animation:game-banner-out .167s linear forwards; }
@keyframes game-banner-in { from { transform:translateY(-2.375em); clip-path:inset(2.1875em 0 0); } 92% { transform:translateY(-.1875em); clip-path:inset(0); } to { transform:none; clip-path:inset(0); } }
@keyframes game-banner-out { from { transform:none; clip-path:inset(0); } 8% { transform:translateY(-.1875em); clip-path:inset(0); } to { transform:translateY(-2.375em); clip-path:inset(2.1875em 0 0); } }
@media (prefers-reduced-motion:reduce) { .game-banner, .game-banner.leaving { animation:none; } }
`;

function ensureStyles() {
  if (typeof document === 'undefined' || !document.head || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = BANNER_CSS;
  document.head.appendChild(style);
}

export class SectionBanner {
  constructor(stage, topRect = () => null, { ms = BANNER_MS } = {}) {
    ensureStyles();
    this.stage = stage; this.topRect = topRect; this.ms = ms; this.timer = null; this.leaveTimer = null;
    this.el = document.createElement('div'); this.el.className = 'game-banner'; this.el.hidden = true;
    this.el.setAttribute('role', 'status'); this.el.setAttribute('aria-live', 'polite');
    stage?.appendChild(this.el);
  }
  get shown() { return !this.el.hidden; }
  get text() { return this.el.textContent; }
  place() {
    const t = this.topRect?.(), s = this.stage?.getBoundingClientRect?.();
    const [x, y, px] = t && s ? [t.x - s.left, t.y - s.top, t.w / 256] : [0, 0, 2];
    Object.assign(this.el.style, { left: `${x}px`, top: `${y}px`, fontSize: `${16 * px}px` });
  }
  show(text) {
    const t = String(text ?? '').trim();
    if (!t) return;
    this.stopTimers();
    this.el.textContent = t;
    this.place();
    this.el.classList.remove('leaving');
    this.el.hidden = false;
    if (this.ms > 2 * SLIDE_MS) this.leaveTimer = setTimeout(() => this.el.classList.add('leaving'), this.ms - SLIDE_MS);
    this.timer = setTimeout(() => this.hide(), this.ms);
  }
  hide() {
    this.stopTimers();
    this.el.classList.remove('leaving');
    this.el.hidden = true;
  }
  stopTimers() {
    clearTimeout(this.timer); clearTimeout(this.leaveTimer);
    this.timer = null; this.leaveTimer = null;
  }
}
