/**
 * Shared sun-shadow sampling, in the same form every material expects.
 *
 * The scene has no `THREE.Light` and no `renderer.shadowMap`: every surface is a
 * hand-written ShaderMaterial that does its own lighting from `uSunDir`, so the
 * built-in shadow path cannot reach it. This chunk is the missing half of that
 * contract - a cascaded shadow map written by `ShadowSystem`, sampled here as a
 * single `sunShadow()` call that returns 1.0 (lit) .. 0.0 (shadowed).
 *
 * Conventions
 *   - world positions are KILOMETRES, like every other length in this scene.
 *   - `distKm` is the distance from the eye to the point, used to pick a
 *     cascade. Every receiver already has it, so it is passed in rather than
 *     recomputed.
 *   - the map stores depth PACKED into RGBA8 (three's `<packing>` chunk), not a
 *     depth texture: the beach/rock shaders are GLSL1 and a DEPTH_COMPONENT
 *     sampler read through `texture2D` is driver-dependent. Packing is portable
 *     and costs a handful of ALU per tap.
 */
export const SHADOW_CASCADES = 3;

/** Uniform names, so the host can build the record without repeating strings. */
export const shadowUniformNames = {
  /** One 2D array sampler for every cascade (see ShadowSystem.createTarget). */
  map: "uShadowMap",
  matrix: (i: number) => `uShadowMatrix${i}`,
  params: (i: number) => `uShadowParams${i}`,
  strength: "uShadowStrength",
} as const;

export const SHADOW_GLSL = /* glsl */ `
#include <packing>

uniform highp sampler2DArray uShadowMap;
uniform mat4  uShadowMatrix0;
uniform mat4  uShadowMatrix1;
uniform mat4  uShadowMatrix2;
// x = world size of one texel (km), y = depth bias, z = map size, w = cascade far edge (km)
uniform vec4  uShadowParams0;
uniform vec4  uShadowParams1;
uniform vec4  uShadowParams2;
uniform float uShadowStrength;

#ifdef HOST_ATMO
// The scanned-rock materials are hosted by the beach: they get the cascades too.
#define SCAN_SHADOW
#endif

/**
 * One cascade, 3x3 PCF.
 *
 * The sample point is pushed along the surface normal by ~1.75 texels before it
 * is projected. That is what keeps a grazing sun off a height field from
 * self-shadowing: the error is a depth error measured along the light, and on a
 * surface that faces up the normal is the direction that error lives in. A
 * constant depth bias alone has to be large enough to hide the worst slope,
 * which detaches every contact shadow.
 */
float shadowPCF(sampler2DArray map, int layer, mat4 mtx, vec4 params, vec3 P, vec3 N) {
  vec4 sp = mtx * vec4(P + N * (params.x * 4.0), 1.0);
  vec3 ndc = sp.xyz / sp.w;
  if (ndc.z >= 1.0) return 1.0;
  vec2 uv = ndc.xy;
  float edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  if (edge < 0.0) return 1.0;
  float inv = 1.0 / max(params.z, 1.0);
  float ref = ndc.z - params.y;
  float lit = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      float d = unpackRGBAToDepth(textureLod(map, vec3(uv + vec2(float(x), float(y)) * inv, float(layer)), 0.0));
      lit += step(ref, d);
    }
  }
  // Fade the last 2 % of each cascade back to "lit" so the box edge is not a line.
  return mix(lit / 9.0, 1.0, 1.0 - smoothstep(0.0, 0.02, edge));
}

/** 1 = sunlit, 0 = in shadow. 'distKm' selects the cascade. */
float sunShadow(vec3 P, float distKm, vec3 N) {
  if (uShadowStrength <= 0.001 || distKm >= uShadowParams2.w) return 1.0;
  int layerA = 2;
  mat4 mtxA = uShadowMatrix2;
  vec4 paramsA = uShadowParams2;
  float blend = 0.0;
  if (distKm < uShadowParams0.w) {
    layerA = 0;
    mtxA = uShadowMatrix0;
    paramsA = uShadowParams0;
    blend = smoothstep(uShadowParams0.w * 0.86, uShadowParams0.w, distKm);
  } else if (distKm < uShadowParams1.w) {
    layerA = 1;
    mtxA = uShadowMatrix1;
    paramsA = uShadowParams1;
    blend = smoothstep(uShadowParams1.w * 0.86, uShadowParams1.w, distKm);
  }
  float a = shadowPCF(uShadowMap, layerA, mtxA, paramsA, P, N);
  if (blend > 0.0) {
    int layerB = layerA + 1;
    mat4 mtxB = layerA == 0 ? uShadowMatrix1 : uShadowMatrix2;
    vec4 paramsB = layerA == 0 ? uShadowParams1 : uShadowParams2;
    float b = shadowPCF(uShadowMap, layerB, mtxB, paramsB, P, N);
    a = mix(a, b, blend);
  }
  return mix(1.0, a, uShadowStrength);
}

/**
 * Sky light kept inside a shadow.
 *
 * A caster blocks direct sun completely but only part of the dome, so pure
 * single-scatter would leave a shadow lit entirely by ambient - and on this
 * coast the ambient IS most of the light (the sun runs at 0.30 intensity under
 * a deliberately overcast sky). Shadows computed that way are physically right
 * and visually absent: the beach went from mean 96 to 88 on a 40 m rock's
 * shadow. Taking 18 % off the dome inside a shadow is the difference between a
 * shape nothing can see and one that reads, and it is the same trade every
 * film-facing renderer makes.
 */
float shadowSky(float vis) { return mix(0.82, 1.0, vis); }

#ifdef SCAN_SHADOW
/**
 * The scanned-rock materials light through mountainLight(), which has no world
 * position of its own. main() sets this once per fragment instead, and every
 * caller of that one lighting function picks it up.
 */
float gSunVis = 1.0;
#endif
`;
