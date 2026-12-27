import SCOOTER from '../assets/vehicles/scooter.json' with { type: 'json' };

// Vehicles that an overworld actor rides (docs/features/taichung.md#scooter). A vehicle is its own picture
// (assets/vehicles/<name>.json, drawn by tools/vehicles/draw_<name>.py): for each facing and step a layer behind the
// rider and a layer in front. The rider keeps its own look and wardrobe; it shows its standing frame of the facing,
// lifted onto the seat. The game puts the ride in the actor's style word, bits 17-19 (game/scene.c): the scooter's
// colour 1-4 (the AI line's type: Fire, Grass, Water, Ghost), 0 none.
export const RIDE_SHIFT = 17;
export const rideOf = (style) => (style >>> RIDE_SHIFT) & 7;
const FACINGS = ['up', 'down', 'left', 'right']; // person frames 1-4, 5-8, 9-12, 13-16
const STEPS = [0, 1, 0, 2];                       // stand, one foot, stand, the other foot

/** A layer of the vehicle in RGBA, the body in the ride's colours. */
function layerRgba(vehicle, hex, ride) {
  const colours = vehicle.colours[ride] || vehicle.colours[1], out = new Uint8Array(32 * 32 * 4);
  for (let i = 0; i < 1024; i++) {
    const v = parseInt(hex[i], 16);
    if (!v) continue;
    const body = vehicle.body.indexOf(v), c = body >= 0 ? colours[body] : vehicle.palette[v];
    out.set([c[0], c[1], c[2], 255], i * 4);
  }
  return out;
}

/** The facing and step of a person frame named `<model>.<n>` (the n-th of 16, repeated for the run frames). */
export function frameInfo(name, index) {
  const n = Number(/\.(\d+)$/.exec(name || '')?.[1]) || index + 1, rel = (n - 1) % 16;
  return { n, facing: FACINGS[rel >> 2], step: STEPS[rel & 3], stand: n - (rel & 3) };
}

/**
 * The frames of a riding actor: for frame i (textures[i], RGBA decoded[i] of w x h), the vehicle's behind layer, the
 * rider's standing frame of that facing lifted by the seat, the front layer. The vehicle sits at the bottom middle.
 */
export function rideFrames(textures, decoded, ride, vehicle = SCOOTER) {
  const infos = textures.map((t, i) => frameInfo(t.name, i)), byNumber = new Map(infos.map((f, i) => [f.n, i]));
  const layers = new Map();
  const layer = (facing, step, k) => {
    const key = `${facing}${step}${k}`;
    if (!layers.has(key)) layers.set(key, layerRgba(vehicle, vehicle.frames[facing][step][k], ride));
    return layers.get(key);
  };
  return decoded.map((_, i) => {
    const { w, h } = textures[i], info = infos[i], rider = decoded[byNumber.get(info.stand) ?? i], sw = textures[byNumber.get(info.stand) ?? i].w;
    const out = new Uint8Array(w * h * 4), ox = Math.floor((w - 32) / 2), oy = h - 32;
    const paint = (src, sx, sy, srcW, srcH, dx, dy) => {
      for (let y = 0; y < srcH; y++) for (let x = 0; x < srcW; x++) {
        const tx = x + dx, ty = y + dy, s = ((y + sy) * srcW + x + sx) * 4;
        if (tx < 0 || ty < 0 || tx >= w || ty >= h || !src[s + 3]) continue;
        out.set(src.subarray(s, s + 4), (ty * w + tx) * 4);
      }
    };
    paint(layer(info.facing, info.step, 0), 0, 0, 32, 32, ox, oy);
    paint(rider, 0, 0, sw, rider.length / 4 / sw, 0, -vehicle.seat);
    paint(layer(info.facing, info.step, 1), 0, 0, 32, 32, ox, oy);
    return out;
  });
}
