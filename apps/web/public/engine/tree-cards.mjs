// Split repeated tree strips into complete cards once at import. The GPU turns
// each card around its own ground anchor, without rebuilding scene geometry.
function texturePattern(texture) {
  const {width: w, height: h, data} = texture.image;
  const top = Array.from({length: w}, (_, x) => {
    for (let y = 0; y < h; y++) if (data[(y * w + x) * 4 + 3] > 0) return y;
    return h;
  });
  const best = Math.min(...top);
  if (best === 0 || best === h) return null;
  let period = 32;
  for (let p = 32; p <= w; p *= 2) if (top.every((v, x) => v === top[(x + p) % w])) {period = p;break;}
  let start = top.findIndex(v => v !== best);
  if (start < 0) return null;
  for (let i = 0; i < w; i++) {
    const x = (start + i) % w;
    if (top[x] !== best) continue;
    let length = 0;
    while (length < w && top[(x + length) % w] === best) length++;
    return {period, phase: (x + length / 2) % period};
  }
  return null;
}

export function treeCards(data, texture) {
  const pos = [], uv = [], color = [], pivot = [], seen = new Set();
  const pattern = texturePattern(texture);
  const vertex = i => ({p: Array.from(data.pos.subarray(i * 3, i * 3 + 3)), uv: Array.from(data.uv.subarray(i * 2, i * 2 + 2)), c: Array.from(data.color.subarray(i * 3, i * 3 + 3))});
  const emit = (v, center) => {pos.push(...v.p);uv.push(...v.uv);color.push(...v.c);pivot.push(...center);};
  const lerp = (a, b, t) => ({p: a.p.map((v, i) => v + (b.p[i] - v) * t), uv: a.uv.map((v, i) => v + (b.uv[i] - v) * t), c: a.c});
  for (let i = 0; i < data.pos.length / 3; i += 6) {
    const q = [0, 1, 2, 5].map(k => vertex(i + k));
    const min = Math.min(...q.map(v => v.p[0])), max = Math.max(...q.map(v => v.p[0]));
    const side = q.map(v => Math.abs(v.p[0] - min) < 0.01 ? 0 : Math.abs(v.p[0] - max) < 0.01 ? 1 : -1);
    const ends = [[], []];
    for (let j = 0; j < 4; j++) if (side[j] >= 0) ends[side[j]].push(q[j]);
    for (const edge of ends) edge.sort((a, b) => a.p[1] - b.p[1]);
    const add = (card, center) => {
      const key = center.map(v => Math.round(v * 256)).join(',');
      if (seen.has(key)) return;
      seen.add(key);
      for (const j of [0, 1, 2, 0, 2, 3]) emit(card[j], center);
    };
    if (!pattern || max - min < 0.01 || ends.some(e => e.length !== 2) || ends[0][0].uv[0] === ends[1][0].uv[0]) {
      const bottom = q.reduce((a, b) => a.p[1] < b.p[1] ? a : b);
      add(q, [(min + max) / 2, bottom.p[2] - (max - min) / 2]);
      continue;
    }
    const [bl, tl] = ends[0], [br, tr] = ends[1];
    const sL = bl.uv[0], sR = br.uv[0], lo = Math.min(sL, sR), hi = Math.max(sL, sR);
    const {period, phase} = pattern;
    for (let c = Math.floor((lo + period / 2 - phase) / period) * period + phase; c - period / 2 < hi; c += period) {
      const t0 = Math.min((c - period / 2 - sL) / (sR - sL), (c + period / 2 - sL) / (sR - sL));
      const t1 = Math.max((c - period / 2 - sL) / (sR - sL), (c + period / 2 - sL) / (sR - sL));
      const tc = (c - sL) / (sR - sL);
      const card = q.map((v, j) => {
        const top = v === ends[side[j]][1];
        return lerp(top ? tl : bl, top ? tr : br, side[j] ? t1 : t0);
      });
      add(card, [bl.p[0] + (br.p[0] - bl.p[0]) * tc,
        bl.p[2] + (br.p[2] - bl.p[2]) * tc - (br.p[0] - bl.p[0]) * (t1 - t0) / 2]);
    }
  }
  return {pos: new Float32Array(pos), uv: new Float32Array(uv), color: new Uint8Array(color), pivot: new Float32Array(pivot)};
}
