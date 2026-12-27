// events.mjs - map events (fielddata/eventdata/zone_event): signs and hidden
// items (bg), people and things (objects), warps and step triggers (coords).
// Each event list starts with its 32-bit count; fields follow the DS archive layout.

export function parseEvents(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 0;
  const u16 = () => { const v = dv.getUint16(p, true); p += 2; return v; };
  const s16 = () => { const v = dv.getInt16(p, true); p += 2; return v; };
  const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
  const s32 = () => { const v = dv.getInt32(p, true); p += 4; return v; };
  const out = { bgs: [], objects: [], warps: [], coords: [] };
  for (let n = u32(); n > 0; n--) out.bgs.push({ script: u16(), type: u16(), x: s32(), z: s32(), y: s32(), dir: u32() });
  for (let n = u32(); n > 0; n--) {
    out.objects.push({
      id: u16(), sprite: u16(), movement: u16(), type: u16(), flag: u16(), script: u16(), dir: u16(),
      param: [u16(), u16(), u16()], xRange: s16(), zRange: s16(), x: u16(), z: u16(), y: s32(),
    });
  }
  for (let n = u32(); n > 0; n--) out.warps.push({ x: u16(), z: u16(), map: u16(), anchor: u16(), y: s32() });
  for (let n = u32(); n > 0; n--) out.coords.push({ script: u16(), x: u16(), z: u16(), w: u16(), h: u16(), y: u16(), val: u16(), var: u16() });
  return out;
}

export function buildEvents(ev) {
  const size = 16 + 20 * ev.bgs.length + 32 * ev.objects.length + 12 * ev.warps.length + 16 * ev.coords.length;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  let p = 0;
  const u16 = (v) => { dv.setUint16(p, v & 0xFFFF, true); p += 2; };
  const u32 = (v) => { dv.setUint32(p, v >>> 0, true); p += 4; };
  const s32 = (v) => { dv.setInt32(p, v | 0, true); p += 4; };
  u32(ev.bgs.length);
  for (const e of ev.bgs) { u16(e.script); u16(e.type); s32(e.x); s32(e.z); s32(e.y || 0); u32(e.dir ?? 4); }
  u32(ev.objects.length);
  for (const e of ev.objects) {
    u16(e.id); u16(e.sprite); u16(e.movement); u16(e.type || 0); u16(e.flag || 0); u16(e.script); u16(e.dir);
    const pr = e.param || [0, 0, 0]; u16(pr[0]); u16(pr[1]); u16(pr[2]);
    u16(e.xRange || 0); u16(e.zRange || 0); u16(e.x); u16(e.z); s32(e.y || 0);
  }
  u32(ev.warps.length);
  for (const e of ev.warps) { u16(e.x); u16(e.z); u16(e.map); u16(e.anchor); s32(e.y || 0); }
  u32(ev.coords.length);
  for (const e of ev.coords) { u16(e.script); u16(e.x); u16(e.z); u16(e.w); u16(e.h); u16(e.y || 0); u16(e.val || 0); u16(e.var || 0); }
  return out;
}
