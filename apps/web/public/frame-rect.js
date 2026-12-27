// Readers that run in every animation frame share one layout read per element
// and frame: a style write by an earlier reader in the same frame then does not
// force another synchronous layout. All callbacks of one frame see the same
// document.timeline.currentTime. Event handlers read their element directly;
// app.js layout() calls layoutChanged() when it moves or resizes the screens.
let rects = new WeakMap();

export function frameRect(el) {
  const time = document.timeline.currentTime, hit = rects.get(el);
  if (hit && hit.time === time) return hit.rect;
  const rect = el.getBoundingClientRect();
  rects.set(el, {time, rect});
  return rect;
}

export function layoutChanged() { rects = new WeakMap(); }
