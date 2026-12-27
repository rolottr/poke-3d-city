// gpu3d.js - the GPU path of the top screen (?gpu=1): the page draws the DS 3D
// frames with WebGL2 at the screen's own resolution and composes them with the 2D
// layers, instead of the core drawing 3D pixels at 2x on the CPU.
//
// The core (hal/gpu gpu_hw_publish, melonDS GPU_Soft/GPU3D_Soft HGWEB) puts a GPU
// region into each frame (web/shared.js GPU_OFFSET):
//   header  'HGG1', bytes, flags (1 = lines on the GPU path), scene offset/bytes,
//           VRAM offset (0 = not included)/generation, lines offset, layers offset
//   lines   192 x {flags (1 = GPU line), BLDCNT | EVA << 16 | EVB << 24, EVY | MASTER_BRIGHT << 16,
//           layer summary (1 | 2: every top layer is 3D | 4: some pixel allows color effects)}
//   layers  256 x 192 x {v1, v2, n1, n2}: the top two layers of each pixel with the 3D
//           layer opaque wherever it is on, and without it (melonDS 6-bit color, flag
//           byte 24-31; bit 6 of v1/n1 = color effects allowed by the window)
//   scene   the 3D frame those lines show (GPU3D_Soft.cpp HwExport)
//   VRAM    texture (512 KiB) + palette (128 KiB) VRAM, until the page has taken that
//           generation (C.HW_VRAM_ACK)
// A line that is not on the GPU path is the core's own (the 256x384 frame).
//
// The 3D pass follows melonDS's renderers: opaque pixels of every polygon first, then
// translucent ones in polygon order, blended (premultiplied colour, alpha = max); the
// polygon ID rule for translucent pixels with the stencil; textures decoded from VRAM
// in the shader as GPU3D_Soft.cpp TextureLookup does. The compositor is GPU2D_Soft.cpp
// ColorComposite and the master brightness per pixel.
// Edge marking as melonDS GL does; anti-aliasing by supersampling (the 3D at 2x the
// viewport; the compositor averages the samples at polygon edges and keeps one inside a
// polygon, so texels stay sharp). Not drawn here: fog, clear bitmap, shadow volumes, wireframe;
// a 3D frame that uses them is drawn by the core (GPU3D_Soft.cpp HwOk) and shown as before.

import { GPU_OFFSET } from './shared.js';
import { WARDROBE_GLSL } from './showcase/wardrobe.js';

const MAGIC_REGION = 0x31474748; // 'HGG1'
const MAGIC_SCENE = 0x31534748;  // 'HGS1'
const HDR_WORDS = 48;

const VS_3D = `#version 300 es
precision highp float;
precision highp int;
in vec4 aPos;    // x, y in DS pixels; z (24-bit depth, W when W-buffering); w (normalized W)
in vec3 aColor;  // 9-bit vertex colour
in vec2 aTex;    // texel coordinates
in uvec4 aPoly;  // attr, texparam, texpal, flags
out vec3 vColor;
out vec2 vTex;
out float vZ;
flat out uvec4 vPoly;
void main() {
  float w = max(aPos.w, 1.0);
  vec2 ndc = vec2(aPos.x / 128.0 - 1.0, 1.0 - aPos.y / 96.0);
  float z = aPos.z / 16777216.0;
  vColor = aColor;
  vTex = aTex;
  vZ = z;
  vPoly = aPoly;
  bool wbuf = (aPoly.w & 2u) != 0u;
  gl_Position = vec4(ndc * w, (wbuf ? 0.0 : z * 2.0 - 1.0) * w, w);
}`;

const FS_3D = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D uVram;   // 1024 x 2176 bytes: texture VRAM rows 0..511, texture pages 1-3 rows 512..2047, palette rows 2048..2175
uniform uint uDispCnt;
uniform uint uAlphaRef;
uniform uint uToon[16];     // 32 x u16
uniform int uPass;          // 0 opaque pixels, 1 translucent pixels
uniform int uEdge;          // 1: the polygon edges (lines): they flag the pixels edge marking looks at
in vec3 vColor;
in vec2 vTex;
in float vZ;
flat in uvec4 vPoly;
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oAttr;

uint tex8(uint a) { a &= 0x1FFFFFu; return texelFetch(uVram, ivec2(int(a & 1023u), int(a >> 10u)), 0).r; }
uint tex16(uint a) { return tex8(a) | (tex8(a + 1u) << 8u); }
uint pal8(uint a) { a &= 0x1FFFFu; return texelFetch(uVram, ivec2(int(a & 1023u), 2048 + int(a >> 10u)), 0).r; }
uint pal16(uint a) { return pal8(a) | (pal8(a + 1u) << 8u); }
uint c6(uint c5) { uint c = (c5 << 1u) & 0x3Eu; return c != 0u ? c + 1u : 0u; }
uvec3 rgb6(uint c) { return uvec3(c6(c & 31u), c6((c >> 5u) & 31u), c6((c >> 10u) & 31u)); }
uint toon(uint i) { uint w = uToon[i >> 1u]; return (i & 1u) != 0u ? (w >> 16u) : (w & 0xFFFFu); }

uint mix555(uint c0, uint c1, uint a, uint b, uint sh) {
  uint r = ((c0 & 31u) * a + (c1 & 31u) * b) >> sh;
  uint g = (((c0 & 0x3E0u) * a + (c1 & 0x3E0u) * b) >> sh) & 0x3E0u;
  uint bl = (((c0 & 0x7C00u) * a + (c1 & 0x7C00u) * b) >> sh) & 0x7C00u;
  return r | g | bl;
}

// GPU3D_Soft.cpp TextureLookup (the texture page: POLYGON_ATTR bits 22-23, 512 KB each after the DS's texture VRAM)
void lookup(uint texparam, uint texpal, int s, int t, out uint color, out uint alpha) {
  uint vramaddr = ((texparam & 0xFFFFu) << 3u) + (((vPoly.x >> 22u) & 3u) << 19u);
  int width = 8 << int((texparam >> 20u) & 7u);
  int height = 8 << int((texparam >> 23u) & 7u);
  if ((texparam & (1u << 16u)) != 0u) {
    if ((texparam & (1u << 18u)) != 0u) s = (s & width) != 0 ? (width - 1) - (s & (width - 1)) : (s & (width - 1));
    else s &= width - 1;
  } else s = clamp(s, 0, width - 1);
  if ((texparam & (1u << 17u)) != 0u) {
    if ((texparam & (1u << 19u)) != 0u) t = (t & height) != 0 ? (height - 1) - (t & (height - 1)) : (t & (height - 1));
    else t &= height - 1;
  } else t = clamp(t, 0, height - 1);
  uint alpha0 = (texparam & (1u << 29u)) != 0u ? 0u : 31u;
  uint us = uint(s), ut = uint(t), uw = uint(width);
  uint fmt = (texparam >> 26u) & 7u;
  color = 0u; alpha = 0u;
  if (fmt == 1u) { // A3I5
    uint px = tex8(vramaddr + ut * uw + us);
    color = pal16((texpal << 4u) + ((px & 31u) << 1u));
    alpha = ((px >> 3u) & 0x1Cu) + (px >> 6u);
  } else if (fmt == 2u) { // 4-colour
    uint px = (tex8(vramaddr + ((ut * uw + us) >> 2u)) >> ((us & 3u) << 1u)) & 3u;
    color = pal16((texpal << 3u) + (px << 1u));
    alpha = px == 0u ? alpha0 : 31u;
  } else if (fmt == 3u) { // 16-colour
    uint px = tex8(vramaddr + ((ut * uw + us) >> 1u));
    px = (us & 1u) != 0u ? px >> 4u : px & 15u;
    color = pal16((texpal << 4u) + (px << 1u));
    alpha = px == 0u ? alpha0 : 31u;
  } else if (fmt == 4u) { // 256-colour
    uint px = tex8(vramaddr + ut * uw + us);
    color = pal16((texpal << 4u) + (px << 1u));
    alpha = px == 0u ? alpha0 : 31u;
  } else if (fmt == 5u) { // 4x4 compressed
    uint a = vramaddr + (ut & 0x3FCu) * (uw >> 2u) + (us & 0x3FCu) + (ut & 3u);
    a &= 0x7FFFFu;
    uint slot1 = 0x20000u + ((a & 0x1FFFCu) >> 1u);
    if (a >= 0x40000u) slot1 += 0x10000u;
    uint val = (a >= 0x20000u && a < 0x40000u) ? 0u : (tex8(a) >> (2u * (us & 3u)));
    uint palinfo = tex16(slot1);
    uint po = (texpal << 4u) + ((palinfo & 0x3FFFu) << 2u);
    uint mode = palinfo >> 14u;
    uint sel = val & 3u;
    alpha = 31u;
    if (sel == 0u) color = pal16(po);
    else if (sel == 1u) color = pal16(po + 2u);
    else if (sel == 2u) {
      if (mode == 1u) color = mix555(pal16(po), pal16(po + 2u), 1u, 1u, 1u);
      else if (mode == 3u) color = mix555(pal16(po), pal16(po + 2u), 5u, 3u, 3u);
      else color = pal16(po + 4u);
    } else {
      if (mode == 2u) color = pal16(po + 6u);
      else if (mode == 3u) color = mix555(pal16(po), pal16(po + 2u), 3u, 5u, 3u);
      else { color = 0u; alpha = 0u; }
    }
  } else if (fmt == 6u) { // A5I3
    uint px = tex8(vramaddr + ut * uw + us);
    color = pal16((texpal << 4u) + ((px & 7u) << 1u));
    alpha = px >> 3u;
  } else if (fmt == 7u) { // direct colour
    color = tex16(vramaddr + ((ut * uw + us) << 1u));
    alpha = (color & 0x8000u) != 0u ? 31u : 0u;
  }
}

${WARDROBE_GLSL}
void main() {
  uint attr = vPoly.x, texparam = vPoly.y, texpal = vPoly.z & 0x1FFFu, flags = vPoly.w;
  uint blendmode = (attr >> 4u) & 3u;
  uint polyalpha = (attr >> 16u) & 31u;
  uvec3 vc = uvec3(clamp(vColor, 0.0, 511.0)) >> 3u;
  uint vr = vc.r, vg = vc.g, vb = vc.b;
  // GPU3D_Soft.cpp RenderPixel
  if (blendmode == 2u) {
    if ((uDispCnt & 2u) != 0u) { vg = vr; vb = vr; }
    else { uvec3 tc = rgb6(toon(vr >> 1u)); vr = tc.r; vg = tc.g; vb = tc.b; }
  }
  uint r, g, b, a;
  if ((uDispCnt & 1u) != 0u && ((texparam >> 26u) & 7u) != 0u) {
    uint tcol, talpha;
    lookup(texparam, texpal, int(floor(vTex.x)), int(floor(vTex.y)), tcol, talpha);
    wardrobe(vPoly.z >> 13u, int(floor(vTex.x)), int(floor(vTex.y)), tcol, talpha);
    uvec3 tc = rgb6(tcol);
    if ((blendmode & 1u) != 0u) {
      if (talpha == 0u) { r = vr; g = vg; b = vb; }
      else if (talpha == 31u) { r = tc.r; g = tc.g; b = tc.b; }
      else {
        r = (tc.r * talpha + vr * (31u - talpha)) >> 5u;
        g = (tc.g * talpha + vg * (31u - talpha)) >> 5u;
        b = (tc.b * talpha + vb * (31u - talpha)) >> 5u;
      }
      a = polyalpha;
    } else {
      r = ((tc.r + 1u) * (vr + 1u) - 1u) >> 6u;
      g = ((tc.g + 1u) * (vg + 1u) - 1u) >> 6u;
      b = ((tc.b + 1u) * (vb + 1u) - 1u) >> 6u;
      a = ((talpha + 1u) * (polyalpha + 1u) - 1u) >> 5u;
    }
  } else { r = vr; g = vg; b = vb; a = polyalpha; }
  if (blendmode == 2u && (uDispCnt & 2u) != 0u) {
    uvec3 tc = rgb6(toon(vr >> 1u));
    r = min(r + tc.r, 63u); g = min(g + tc.g, 63u); b = min(b + tc.b, 63u);
  }
  if (polyalpha == 0u) a = 31u;
  if (a <= uAlphaRef) discard;
  if ((flags & 32u) != 0u) { r = 14u; g = 26u; b = 56u; a = 17u; } // the port's person silhouette (GPU3D_Soft.cpp)
  if (uPass == 0) { if (a < 31u) discard; }
  else if (a >= 31u) discard;
  float af = float(a) / 31.0;
  vec3 rgb = vec3(r, g, b) / 63.0;
  oColor = uPass == 0 ? vec4(rgb, 1.0) : vec4(rgb * af, af);
  // attributes: opaque polygon ID, polygon edge, fog flag (translucent pixels do not write them)
  oAttr = vec4(float((attr >> 24u) & 63u) / 63.0, float(uEdge), float((attr >> 15u) & 1u), 1.0);
  gl_FragDepth = (flags & 2u) != 0u ? clamp(vZ, 0.0, 1.0) : gl_FragCoord.z;
}`;

// GPU3D_Soft.cpp ScanlineFinalPass edge marking (melonDS 3DFinalPassEdgeFS): an edge
// pixel of an opaque polygon whose neighbour has another polygon ID and lies farther
// gets the edge colour of its ID; half of it with anti-aliasing on, as melonDS GL does
const FS_EDGE = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uDepth;
uniform sampler2D uAttr;
uniform uint uEdgeTable[4];  // 8 x u16
uniform uint uDispCnt;
uniform int uStep;            // neighbour distance in pixels
out vec4 o;
int pid(vec4 a) { return int(a.r * 63.0 + 0.5); }
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy), sz = textureSize(uAttr, 0) - 1;
  vec4 a = texelFetch(uAttr, c, 0);
  if (a.g < 0.5) discard;
  int id = pid(a);
  float z = texelFetch(uDepth, c, 0).r;
  bool edge = false;
  ivec2 d[4] = ivec2[4](ivec2(0, uStep), ivec2(0, -uStep), ivec2(uStep, 0), ivec2(-uStep, 0));
  for (int i = 0; i < 4; i++) {
    ivec2 n = clamp(c + d[i], ivec2(0), sz);
    if (pid(texelFetch(uAttr, n, 0)) != id && z < texelFetch(uDepth, n, 0).r) edge = true;
  }
  if (!edge) discard;
  uint w = uEdgeTable[id >> 4];
  uint e = (id & 8) != 0 ? (w >> 16u) : (w & 0xFFFFu);
  uvec3 c5 = uvec3(e & 31u, (e >> 5u) & 31u, (e >> 10u) & 31u);
  uvec3 c6 = (c5 << 1u) + uvec3(c5.r != 0u ? 1u : 0u, c5.g != 0u ? 1u : 0u, c5.b != 0u ? 1u : 0u);
  o = vec4(vec3(c6) / 63.0, (uDispCnt & 16u) != 0u ? 0.5 : 1.0);
}`;

const VS_FULL = `#version 300 es
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

// GPU2D_Soft.cpp ColorComposite, GPU_ColorOp.h, master brightness, colour expansion
const FS_COMPOSE = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D uLayers;  // 256 x 192: v1 v2 n1 n2
uniform usampler2D uLines;   // 192 x 1
uniform sampler2D uLo;       // the core's 256x384 frame (top screen rows 0..191)
uniform sampler2D u3D;       // the 3D frame (premultiplied), the viewport's size times uSS
uniform sampler2D uAttr3D;   // its attributes (opaque polygon ID in r)
uniform int uSS;             // 3D samples per output pixel and axis (1 or 2)
uniform vec4 uTop;           // viewport x, y (GL), w, h
uniform float uXScroll;      // 3D X scroll in DS pixels
uniform int uHas3D;
out vec4 o;

uint blend4(uint v1, uint v2, uint eva, uint evb) {
  uint r = ((v1 & 0x3Fu) * eva + (v2 & 0x3Fu) * evb + 0x8u) >> 4u;
  uint g = (((v1 & 0x3F00u) * eva + (v2 & 0x3F00u) * evb + 0x800u) >> 4u) & 0x7F00u;
  uint b = (((v1 & 0x3F0000u) * eva + (v2 & 0x3F0000u) * evb + 0x80000u) >> 4u) & 0x7F0000u;
  return min(r, 0x3Fu) | min(g, 0x3F00u) | min(b, 0x3F0000u);
}
uint blend5(uint v1, uint v2) {
  uint eva = ((v1 >> 24u) & 0x1Fu) + 1u, evb = 32u - eva;
  if (eva == 32u) return v1 & 0x3F3F3Fu;
  uint r = ((v1 & 0x3Fu) * eva + (v2 & 0x3Fu) * evb + 0x10u) >> 5u;
  uint g = (((v1 & 0x3F00u) * eva + (v2 & 0x3F00u) * evb + 0x1000u) >> 5u) & 0x7F00u;
  uint b = (((v1 & 0x3F0000u) * eva + (v2 & 0x3F0000u) * evb + 0x100000u) >> 5u) & 0x7F0000u;
  return min(r, 0x3Fu) | min(g, 0x3F00u) | min(b, 0x3F0000u);
}
uint up(uint v, uint f, uint bias) {
  uint rb = v & 0x3F003Fu, g = v & 0x3F00u;
  rb += ((((0x3F003Fu - rb) * f) + bias * 0x010001u) >> 4u) & 0x3F003Fu;
  g += ((((0x3F00u - g) * f) + bias * 0x100u) >> 4u) & 0x3F00u;
  return rb | g;
}
uint down(uint v, uint f, uint bias) {
  uint rb = v & 0x3F003Fu, g = v & 0x3F00u;
  rb -= (((rb * f) + bias * 0x010001u) >> 4u) & 0x3F003Fu;
  g -= (((g * f) + bias * 0x100u) >> 4u) & 0x3F00u;
  return rb | g;
}
// The 3D at an output pixel. Supersampled: inside one opaque polygon ID one sample
// (texels stay sharp), else the mean of the 2x2 samples (smooth polygon edges, and
// partial alpha where the 3D meets the 2D layers behind it).
vec4 sample3D(float x3, float y) {
  vec2 sz = vec2(textureSize(u3D, 0));
  vec2 p3 = vec2(x3 / 256.0, 1.0 - y / 192.0) * sz;
  ivec2 hi = ivec2(sz) - 1;
  if (uSS == 1) return texelFetch(u3D, clamp(ivec2(p3), ivec2(0), hi), 0);
  ivec2 b = clamp(ivec2(floor(p3 - 0.5)), ivec2(0), hi - 1);
  vec4 c0 = texelFetch(u3D, b, 0), c1 = texelFetch(u3D, b + ivec2(1, 0), 0);
  vec4 c2 = texelFetch(u3D, b + ivec2(0, 1), 0), c3 = texelFetch(u3D, b + ivec2(1, 1), 0);
  float i0 = texelFetch(uAttr3D, b, 0).r, i1 = texelFetch(uAttr3D, b + ivec2(1, 0), 0).r;
  float i2 = texelFetch(uAttr3D, b + ivec2(0, 1), 0).r, i3 = texelFetch(uAttr3D, b + ivec2(1, 1), 0).r;
  if (min(min(c0.a, c1.a), min(c2.a, c3.a)) > 0.999 && i0 == i1 && i0 == i2 && i0 == i3) return c3;
  return (c0 + c1 + c2 + c3) * 0.25;
}
uint composite(uint val1, uint val2, bool winfx, uint bldcnt, uint eva, uint evb, uint evy) {
  uint flag1 = val1 >> 24u, flag2 = val2 >> 24u;
  uint target2 = (flag2 & 0x80u) != 0u ? 0x1000u : (flag2 & 0x40u) != 0u ? 0x100u : flag2 << 8u;
  uint fx = 0u;
  if ((flag1 & 0x80u) != 0u && (bldcnt & target2) != 0u) {
    fx = 1u;
    if ((flag1 & 0x40u) != 0u) { eva = flag1 & 0x1Fu; evb = 16u - eva; }
  } else if ((flag1 & 0x40u) != 0u && (bldcnt & target2) != 0u) {
    fx = 4u;
  } else {
    uint f1 = (flag1 & 0x80u) != 0u ? 0x10u : (flag1 & 0x40u) != 0u ? 0x01u : flag1;
    if ((bldcnt & f1) != 0u && winfx) {
      fx = (bldcnt >> 6u) & 3u;
      if (fx == 1u && (bldcnt & target2) == 0u) fx = 0u;
    }
  }
  if (fx == 1u) return blend4(val1, val2, eva, evb);
  if (fx == 2u) return up(val1, evy, 0x8u);
  if (fx == 3u) return down(val1, evy, 0x7u);
  if (fx == 4u) return blend5(val1, val2);
  return val1 & 0x3F3F3Fu;
}
void main() {
  vec2 fc = gl_FragCoord.xy - uTop.xy;
  vec2 ds = vec2(fc.x / uTop.z * 256.0, (uTop.w - fc.y) / uTop.w * 192.0);
  ivec2 p = ivec2(clamp(ds, vec2(0.0), vec2(255.0, 191.0)));
  uvec4 ln = texelFetch(uLines, ivec2(p.y, 0), 0);
  if ((ln.x & 1u) == 0u) { o = vec4(texelFetch(uLo, p, 0).rgb, 1.0); return; }
  uvec4 L = texelFetch(uLayers, p, 0);
  bool top3D = ((L.x >> 24u) & 0xC0u) == 0x40u;
  bool second3D = !top3D && ((L.y >> 24u) & 0xC0u) == 0x40u;
  uint val1, val2;
  bool winfx;
  vec4 c = vec4(0.0);
  if (uHas3D != 0 && (top3D || second3D)) {
    float x3 = ds.x + uXScroll;
    if (x3 >= 0.0 && x3 < 256.0) c = sample3D(x3, ds.y);
  }
  uint a5 = uint(c.a * 31.0 + 0.5);
  if (a5 > 0u) {
    vec3 rgb = clamp(c.rgb / c.a, 0.0, 1.0);
    uvec3 c6 = uvec3(rgb * 63.0 + 0.5);
    uint v3 = c6.r | (c6.g << 8u) | (c6.b << 16u) | ((0x40u | a5) << 24u);
    val1 = top3D ? v3 : L.x;
    val2 = second3D ? v3 : L.y;
    winfx = (L.x & 0x40u) != 0u;
  } else {
    val1 = L.z; val2 = L.w;
    winfx = (L.z & 0x40u) != 0u;
  }
  val1 &= 0xFF3F3F3Fu; val2 &= 0xFF3F3F3Fu;
  uint col = composite(val1, val2, winfx, ln.y & 0xFFFFu, (ln.y >> 16u) & 0xFFu, ln.y >> 24u, ln.z & 0xFFu);
  uint mb = ln.z >> 16u;
  uint mode = mb >> 14u, f = min(mb & 0x1Fu, 16u);
  if (mode == 1u) col = up(col, f, 0u);
  else if (mode == 2u) col = down(col, f, 0xFu);
  uvec3 c6o = uvec3(col & 0x3Fu, (col >> 8u) & 0x3Fu, (col >> 16u) & 0x3Fu);
  uvec3 c8 = (c6o << 2u) | (c6o >> 4u);
  o = vec4(vec3(c8) / 255.0, 1.0);
}`;

export function createGpuPath(gl) {
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('gpu3d shader: ' + gl.getShaderInfoLog(s));
    return s;
  };
  const program = (vs, fs, attribs) => {
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    (attribs || []).forEach((n, i) => gl.bindAttribLocation(p, i, n));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('gpu3d program: ' + gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, '');
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  };
  const p3d = program(VS_3D, FS_3D, ['aPos', 'aColor', 'aTex', 'aPoly']);
  const pComp = program(VS_FULL, FS_COMPOSE);
  const pEdge = program(VS_FULL, FS_EDGE);

  // textures (units 2..6, the presenter keeps 0 and 1)
  const UNIT_VRAM = 2, UNIT_LAYERS = 3, UNIT_LINES = 4, UNIT_3D = 5;
  const tex = (unit, internal, w, h, filter) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, internal, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  const tVram = tex(UNIT_VRAM, gl.R8UI, 1024, 2176, gl.NEAREST);
  const tLayers = tex(UNIT_LAYERS, gl.RGBA32UI, 256, 192, gl.NEAREST);
  const tLines = tex(UNIT_LINES, gl.RGBA32UI, 192, 1, gl.NEAREST);
  // the 3D target: colour, attributes (polygon ID, fog flag, translucent), depth + stencil
  // fbo: colour + attributes + depth/stencil (the polygons); fboFinal: colour only (the
  // final passes read depth and attributes)
  let t3d = null, tAttr = null, tDepth = null, fbo = null, fboFinal = null, tw = 0, th = 0;
  const target = (w, h) => {
    if (w === tw && h === th && fbo) return;
    for (const t of [t3d, tAttr, tDepth]) if (t) gl.deleteTexture(t);
    for (const f of [fbo, fboFinal]) if (f) gl.deleteFramebuffer(f);
    t3d = tex(UNIT_3D, gl.RGBA8, w, h, gl.NEAREST); // supersampled: the compositor filters it down
    tAttr = tex(UNIT_3D + 1, gl.RGBA8, w, h, gl.NEAREST);
    tDepth = tex(UNIT_3D + 2, gl.DEPTH24_STENCIL8, w, h, gl.NEAREST);
    fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t3d, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, tAttr, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.TEXTURE_2D, tDepth, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    let st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    fboFinal = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboFinal);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t3d, 0);
    if (st === gl.FRAMEBUFFER_COMPLETE) st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (st !== gl.FRAMEBUFFER_COMPLETE) throw new Error('gpu3d: framebuffer incomplete ' + st);
    tw = w; th = h;
    sceneDrawn = -1;
  };

  // geometry: 9 floats (x y z w r g b s t) + 4 uints (attr texparam texpal flags) per vertex
  const vao = gl.createVertexArray();
  const vbo = gl.createBuffer(), ibo = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  const STRIDE = 52;
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, STRIDE, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, STRIDE, 16);
  gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, STRIDE, 28);
  gl.enableVertexAttribArray(3); gl.vertexAttribIPointer(3, 4, gl.UNSIGNED_INT, STRIDE, 36);
  gl.bindVertexArray(null);
  let vbuf = new ArrayBuffer(STRIDE * 4096), ibuf = new Uint32Array(3 * 8192), ebuf = new Uint32Array(2 * 8192);
  const ebo = gl.createBuffer(); // polygon edges as lines: at more than 1x, T-junctions of the
  // DS models leave hairline cracks between triangles that the DS rasterizer never shows

  // Reuse draw metadata. Dense fields otherwise allocate thousands of small
  // arrays each scene, plus a filtered copy for the translucent pass.
  let runs = new Uint32Array(5 * 4096), runCount = 0;
  const emptyVao = gl.createVertexArray();
  let sceneDrawn = -1, vramGen = -1, has3D = 0, xScroll = 0, ss = 1;
  let sourceBuffer = null;
  // DS 3D features the frames used (dev aid, __stats.gpuSeen): DISP3DCNT bits, polygon flags
  const seen = { dispcnt: 0, flags: 0, polys: 0, sequence: 0 };
  let layersCopy = null, linesCopy = null, vramCopy = null; // when SAB-backed uploads are refused

  const upload = (unit, t, w, h, fmt, type, data, y = 0) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    try {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, w, h, fmt, type, data);
    } catch {
      const C = data.constructor;
      const c = new C(data.length);
      c.set(data);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, w, h, fmt, type, c);
    }
  };

  function drawScene(u32, f32, base, w, h) {
    target(w, h);
    const np = u32[base + 2], nv = u32[base + 3];
    const dispcnt = u32[base + 4];
    seen.dispcnt |= dispcnt; seen.polys = np;
    // vertices and fan indices
    if (vbuf.byteLength < STRIDE * nv) vbuf = new ArrayBuffer(STRIDE * nv * 2);
    const vf = new Float32Array(vbuf), vu = new Uint32Array(vbuf);
    let ni = 0;
    for (let k = 0; k < np; k++) ni += 3 * (u32[base + HDR_WORDS + 8 * k + 5] - 2);
    if (ibuf.length < ni) ibuf = new Uint32Array(ni * 2);
    if (ebuf.length < 2 * nv) ebuf = new Uint32Array(4 * nv);
    let ei = 0;
    const polys = base + HDR_WORDS, verts = polys + 8 * np;
    if (runs.length < 5 * np) runs = new Uint32Array(10 * np);
    runCount = 0; // first index, count, attr, flags, translucent
    let ii = 0;
    for (let k = 0; k < np; k++) {
      const q = polys + 8 * k;
      const attr = u32[q], texparam = u32[q + 1], texpal = u32[q + 2], flags = u32[q + 3];
      const v0 = u32[q + 4], n = u32[q + 5];
      seen.flags |= flags;
      for (let j = 0; j < n; j++) {
        const s = verts + 6 * (v0 + j), o = (v0 + j) * 13;
        vf[o] = u32[s] / 16; vf[o + 1] = u32[s + 1] / 16; vf[o + 2] = u32[s + 2]; vf[o + 3] = u32[s + 3];
        const c = u32[s + 4];
        vf[o + 4] = c & 0x3FF; vf[o + 5] = (c >> 10) & 0x3FF; vf[o + 6] = (c >> 20) & 0x3FF;
        const tc = u32[s + 5];
        vf[o + 7] = ((tc << 16) >> 16) / 16; vf[o + 8] = (tc >> 16) / 16;
        vu[o + 9] = attr; vu[o + 10] = texparam; vu[o + 11] = texpal; vu[o + 12] = flags;
      }
      const first = ii;
      for (let j = 1; j + 1 < n; j++) { ibuf[ii++] = v0; ibuf[ii++] = v0 + j; ibuf[ii++] = v0 + j + 1; }
      if (flags & 24) continue; // shadow volumes: not drawn yet
      // translucent pixels come only from translucent polygons, A3I5/A5I3 textures and silhouettes
      const fmt = (texparam >> 26) & 7;
      const trans = (flags & 36) !== 0 || ((dispcnt & 1) && (fmt === 1 || fmt === 6));
      if (!(flags & 36)) for (let j = 0; j < n; j++) { ebuf[ei++] = v0 + j; ebuf[ei++] = v0 + ((j + 1) % n); } // opaque polygons' edges
      const run = 5 * runCount++;
      runs[run] = first; runs[run + 1] = ii - first;
      runs[run + 2] = attr; runs[run + 3] = flags; runs[run + 4] = trans ? 1 : 0;
    }
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(vbuf, 0, STRIDE * nv), gl.STREAM_DRAW);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ibuf.subarray(0, ii), gl.STREAM_DRAW);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, w, h);
    // clear: colour (premultiplied), attributes, depth, stencil (0: no translucent ID)
    const ca1 = u32[base + 6], ca2 = u32[base + 7];
    const c6 = (v) => { v = (v << 1) & 0x3E; return v ? v + 1 : 0; };
    const ca = ((ca1 >> 16) & 0x1F) / 31;
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.stencilMask(0xFF);
    gl.clearBufferfv(gl.COLOR, 0, [c6(ca1 & 0x1F) / 63 * ca, c6((ca1 >> 5) & 0x1F) / 63 * ca, c6((ca1 >> 10) & 0x1F) / 63 * ca, ca]);
    gl.clearBufferfv(gl.COLOR, 1, [((ca1 >> 24) & 0x3F) / 63, (ca1 >> 15) & 1, 0, 1]);
    gl.clearBufferfi(gl.DEPTH_STENCIL, 0, Math.min(1, (((ca2 & 0x7FFF) * 0x200) + 0x1FF) / 16777216), 0);

    gl.useProgram(p3d.p);
    gl.uniform1i(p3d.u.uVram, UNIT_VRAM);
    gl.uniform1ui(p3d.u.uDispCnt, dispcnt);
    gl.uniform1ui(p3d.u.uAlphaRef, u32[base + 5]);
    gl.uniform1uiv(p3d.u.uToon, u32.subarray(base + 14, base + 30));
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);
    // pass 0: opaque pixels, stencil 0
    gl.uniform1i(p3d.u.uPass, 0);
    gl.uniform1i(p3d.u.uEdge, 0);
    gl.stencilFunc(gl.ALWAYS, 0, 0xFF);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    gl.depthMask(true);
    drawRuns(false);
    // the edges of the opaque polygons, where nothing nearer is drawn: closes the cracks
    if (ei) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ebuf.subarray(0, ei), gl.STREAM_DRAW);
      gl.depthFunc(gl.LEQUAL);
      gl.uniform1i(p3d.u.uEdge, 1);
      gl.drawElements(gl.LINES, ei, gl.UNSIGNED_INT, 0);
      gl.uniform1i(p3d.u.uEdge, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    }
    // pass 1: translucent pixels in polygon order, blended (premultiplied, alpha max),
    // not over a translucent pixel of the same polygon ID (stencil = ID + 1)
    gl.uniform1i(p3d.u.uPass, 1);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE]); // translucent pixels keep the opaque attributes
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE);
    gl.blendEquationSeparate(gl.FUNC_ADD, gl.MAX);
    drawRuns(true);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(true);
    // edge marking
    if (dispcnt & (1 << 5)) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboFinal);
      gl.useProgram(pEdge.p);
      gl.bindVertexArray(emptyVao);
      gl.activeTexture(gl.TEXTURE0 + UNIT_3D + 1); gl.bindTexture(gl.TEXTURE_2D, tAttr);
      gl.activeTexture(gl.TEXTURE0 + UNIT_3D + 2); gl.bindTexture(gl.TEXTURE_2D, tDepth);
      gl.uniform1i(pEdge.u.uAttr, UNIT_3D + 1);
      gl.uniform1i(pEdge.u.uDepth, UNIT_3D + 2);
      gl.uniform1uiv(pEdge.u.uEdgeTable, u32.subarray(base + 30, base + 34));
      gl.uniform1ui(pEdge.u.uDispCnt, dispcnt);
      gl.uniform1i(pEdge.u.uStep, Math.max(1, Math.round(h / 384)));
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
      gl.blendEquation(gl.FUNC_ADD);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  // draws consecutive polygons with the same state in one call
  function drawRuns(translucent) {
    let i = 0;
    const depth = (attr, flags) => (flags & 32)
      ? (translucent ? gl.GREATER : -1) : (attr & (1 << 14)) ? gl.LEQUAL : gl.LESS;
    while (i < runCount) {
      const r = 5 * i;
      if (translucent && !runs[r + 4]) { i++; continue; }
      const first = runs[r], attr = runs[r + 2], flags = runs[r + 3];
      const df = depth(attr, flags), id = ((attr >> 24) & 0x3F) + 1;
      const write = !(flags & 32) && (attr & (1 << 11)) !== 0;
      let count = runs[r + 1], j = i + 1;
      while (j < runCount) {
        const next = 5 * j;
        if (translucent && !runs[next + 4]) { j++; continue; }
        const a2 = runs[next + 2], f2 = runs[next + 3];
        if (runs[next] !== first + count || depth(a2, f2) !== df) break;
        if (translucent && ((((a2 >> 24) & 0x3F) + 1 !== id)
          || (!(f2 & 32) && (a2 & (1 << 11)) !== 0) !== write)) break;
        count += runs[next + 1]; j++;
      }
      if (df !== -1 && count > 0) {
        gl.depthFunc(df);
        if (translucent) {
          gl.depthMask(write);
          gl.stencilFunc(gl.NOTEQUAL, id, 0xFF);
          gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
        }
        gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4);
      }
      i = j;
    }
  }

  return {
    seen,
    // Reads the frame's GPU region; uploads what changed and draws the 3D frame when it
    // is new. Returns null (the frame takes the CPU path) or { vramGen } to compose.
    frame(fb, w, h, draw = true) {
      if (sourceBuffer !== fb.buffer) { sourceBuffer = fb.buffer; sceneDrawn = -1; vramGen = -1; }
      // supersampling: the 3D at twice the viewport (up to 4096 wide); its premultiplied
      // colour filters down to anti-aliased edges, blended with the 2D layer behind them
      // (up to about 4.5 megapixels: integrated GPUs on large screens draw it at 1x)
      ss = w * h * 4 <= 4.5e6 ? 2 : 1;
      w *= ss; h *= ss;
      const u32 = new Uint32Array(fb.buffer, fb.byteOffset + GPU_OFFSET, 16);
      if (u32[0] !== MAGIC_REGION || !(u32[2] & 1)) return null;
      const total = u32[1];
      const R = new Uint32Array(fb.buffer, fb.byteOffset + GPU_OFFSET, total >> 2);
      const sceneOff = R[3] >> 2, vramOff = R[5], gen = R[6], linesOff = R[7] >> 2, layersOff = R[8] >> 2, pagesOff = R[9];
      if (draw) upload(UNIT_LINES, tLines, 192, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, R.subarray(linesOff, linesOff + 192 * 4));
      if (draw) upload(UNIT_LAYERS, tLayers, 256, 192, gl.RGBA_INTEGER, gl.UNSIGNED_INT, R.subarray(layersOff, layersOff + 256 * 192 * 4));
      if (vramOff && gen !== vramGen) {
        // the DS's texture VRAM (rows 0..511) and the palettes (rows 2048..2175); the texture pages 1-3 (rows
        // 512..2047) come with it when they changed since the generation the page has
        const vram = new Uint8Array(fb.buffer, fb.byteOffset + GPU_OFFSET + vramOff, 1024 * 640);
        upload(UNIT_VRAM, tVram, 1024, 512, gl.RED_INTEGER, gl.UNSIGNED_BYTE, vram.subarray(0, 1024 * 512));
        upload(UNIT_VRAM, tVram, 1024, 128, gl.RED_INTEGER, gl.UNSIGNED_BYTE, vram.subarray(1024 * 512), 2048);
        if (pagesOff) upload(UNIT_VRAM, tVram, 1024, 1536, gl.RED_INTEGER, gl.UNSIGNED_BYTE, new Uint8Array(fb.buffer, fb.byteOffset + GPU_OFFSET + pagesOff, 1024 * 1536), 512);
        vramGen = gen;
        sceneDrawn = -1;
      }
      has3D = 0;
      if (sceneOff && R[sceneOff] === MAGIC_SCENE && gen === vramGen) {
        has3D = 1;
        xScroll = (R[sceneOff + 11] & 0x1FF);
        if (xScroll & 0x100) xScroll -= 512;
        const seq = R[sceneOff + 1];
        seen.sequence = seq;
        if (seq !== sceneDrawn || w !== tw || h !== th) {
          if (draw) drawScene(R, null, sceneOff, w, h);
          sceneDrawn = draw ? seq : -1;
        }
      }
      return { vramGen };
    },
    // composes the top screen into the canvas viewport r (canvas y down, height ch)
    compose(r, ch) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(r.x, ch - r.y - r.h, r.w, r.h);
      gl.useProgram(pComp.p);
      gl.bindVertexArray(emptyVao);
      gl.uniform1i(pComp.u.uLayers, UNIT_LAYERS);
      gl.uniform1i(pComp.u.uLines, UNIT_LINES);
      gl.uniform1i(pComp.u.uLo, 1);
      gl.uniform1i(pComp.u.u3D, UNIT_3D);
      gl.uniform1i(pComp.u.uAttr3D, UNIT_3D + 1);
      gl.uniform1i(pComp.u.uSS, ss);
      gl.activeTexture(gl.TEXTURE0 + UNIT_3D);
      gl.bindTexture(gl.TEXTURE_2D, t3d);
      gl.activeTexture(gl.TEXTURE0 + UNIT_3D + 1);
      gl.bindTexture(gl.TEXTURE_2D, tAttr);
      gl.uniform4f(pComp.u.uTop, r.x, ch - r.y - r.h, r.w, r.h);
      gl.uniform1f(pComp.u.uXScroll, xScroll);
      gl.uniform1i(pComp.u.uHas3D, has3D);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
  };
}
