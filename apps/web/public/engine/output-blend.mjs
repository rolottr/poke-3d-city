import {CustomBlending, AddEquation, OneFactor, ZeroFactor, OneMinusSrcAlphaFactor} from 'three/webgpu';
import {vec4, pow} from 'three/tsl';

// The world can draw straight into an 8-bit sRGB view of the canvas (world-renderer.mjs, directOutput). That target
// clips a colour above 1 before the blend; Three's half-float target kept it until its output pass. A blended
// material that writes colour * alpha (premultiplied) gives the same sum while the product stays within 1, as for
// scenery lit above its reference light (the street-light glows). It is the last output step, after the native fog.
// Three keys compiled shaders by material properties and reads a replaced setupOutput by its source text, which is
// now the same with and without the fog step: outputBlend names the wrapped step, so the keys stay apart.
export function premultipliedBlend(material) {
  const base = material.userData.outputBase = material.setupOutput;
  material.outputBlend = `premultiplied ${base.name}`;
  material.setupOutput = function premultipliedOutput(builder, outputNode) {
    const out = base.call(this, builder, outputNode);
    return vec4(out.rgb.mul(out.a), out.a);
  };
  Object.assign(material, {blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
    blendEquationAlpha: AddEquation, blendSrcAlpha: OneFactor, blendDstAlpha: OneMinusSrcAlphaFactor, needsUpdate: true});
  return material;
}

// The actor silhouettes blended with their alpha into the alpha channel too, so the target alpha fell to
// a = alpha^2 + 1 - alpha, and Three's output pass showed a * sRGB(colour / a): a darker silhouette. They now keep the
// target alpha and darken themselves by k = a^1.2 (within one level on average, about 10 on very dark or very bright
// ground), so the output pass and a direct sRGB canvas show them alike. Result: k * (colour * alpha + ground * (1 - alpha)).
export function silhouetteBlend(material) {
  const base = material.userData.outputBase = material.setupOutput;
  material.outputBlend = `silhouette ${base.name}`;
  material.setupOutput = function silhouetteOutput(builder, outputNode) {
    const out = base.call(this, builder, outputNode), alpha = out.a, k = pow(alpha.mul(alpha).add(alpha.oneMinus()), 1.2);
    return vec4(out.rgb.mul(alpha).mul(k), k.mul(alpha.oneMinus()).oneMinus());
  };
  Object.assign(material, {blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
    blendEquationAlpha: AddEquation, blendSrcAlpha: ZeroFactor, blendDstAlpha: OneFactor, needsUpdate: true});
  return material;
}
