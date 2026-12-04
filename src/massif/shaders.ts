/**
 * Shared GLSL chunks for the scanned-massif runtime.
 *
 * NOISE is the value-noise family used by the rock / moss shaders; LIGHTING is
 * the sun + sky + fog model. Both are string fragments compiled into the
 * materials in `scanMaterial.ts` and `terrainMaterial.ts`.
 */

export const NOISE = /* glsl */ `
const float TAU = 6.28318530718;

float mHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float mNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mHash(i), mHash(i + vec2(1.0, 0.0)), u.x),
    mix(mHash(i + vec2(0.0, 1.0)), mHash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float mFbm(vec2 p) {
  return mNoise(p) * 0.53
       + mNoise(p * 2.03 + vec2(7.1, 3.3)) * 0.27
       + mNoise(p * 4.11 + vec2(13.7, 9.2)) * 0.13
       + mNoise(p * 8.07 + vec2(2.4, 17.9)) * 0.07;
}

float mRidge(vec2 p) {
  float n = mNoise(p);
  return 1.0 - abs(2.0 * n - 1.0);
}

// 3D value noise. A planar lookup is constant along its missing axis, so a
// patch smeared over a slope turns into a vertical stripe; sampling in 3D keeps
// lichen colonies and snow drifts the same size in every direction.
float mHash3(vec3 p) {
  return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453123);
}

float mNoise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * (3.0 - 2.0 * f);
  float a = mHash3(i);
  float b = mHash3(i + vec3(1.0, 0.0, 0.0));
  float c = mHash3(i + vec3(0.0, 1.0, 0.0));
  float d = mHash3(i + vec3(1.0, 1.0, 0.0));
  float e = mHash3(i + vec3(0.0, 0.0, 1.0));
  float f1 = mHash3(i + vec3(1.0, 0.0, 1.0));
  float g = mHash3(i + vec3(0.0, 1.0, 1.0));
  float h = mHash3(i + vec3(1.0, 1.0, 1.0));
  return mix(
    mix(mix(a, b, u.x), mix(c, d, u.x), u.y),
    mix(mix(e, f1, u.x), mix(g, h, u.x), u.y),
    u.z
  );
}

float mFbm3(vec3 p) {
  return mNoise3(p) * 0.57
       + mNoise3(p * 2.07 + vec3(7.1, 3.3, 5.7)) * 0.29
       + mNoise3(p * 4.13 + vec3(13.7, 9.2, 2.9)) * 0.14;
}
`;

export const LIGHTING = /* glsl */ `
#ifndef HOST_ATMO
// The hosted massif pulls in the atmosphere chunk, which needs uSunDir /
// uSunColor / uSunIntensity BEFORE it (atmoSky uses them) while mountainLight
// needs atmoAmbient AFTER it. So the hosted materials declare their own copies
// of these uniforms around the atmosphere chunk and this block stands down.
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform vec3 uAmbientColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uHeightFog;
uniform vec3 uCamPos;
#endif

vec3 mountainLight(vec3 albedo, vec3 N, vec3 V, float specAmount, float specPower) {
  float ndl = max(dot(N, uSunDir), 0.0);
#ifdef SCAN_SHADOW
  // Hosted by the coast: the cascaded sun shadow, evaluated in main() where the
  // world position lives. Only the direct sun is occluded - the sky dome term
  // below keeps lighting a face that is turned away from an occluded sun.
  float sunVis = gSunVis;
#else
  float sunVis = 1.0;
#endif
  vec3 sun = uSunColor * uSunIntensity * ndl * sunVis;
  // Sky dome fill: stronger on upward faces, very cool in the hollows.
#ifdef HOST_ATMO
  // Hosted by the beach: take the ambient from the SAME atmosphere model the sand
  // uses (atmoAmbient is the horizon/zenith mix the beach lights its terrain with),
  // so rock and sand shift colour together at dawn, dusk and night instead of the
  // mountain running on a hand-set constant.
  vec3 ambient = atmoAmbient(uSunElevation) * uAmbientGain * (0.48 + 0.52 * max(N.y, 0.0))
               * shadowSky(sunVis);
#else
  vec3 ambient = uAmbientColor * (0.48 + 0.52 * max(N.y, 0.0));
#endif
  vec3 H = normalize(uSunDir + V);
  float spec = pow(max(dot(N, H), 0.0), specPower) * specAmount;
  // The specular lobe has to follow the sun's INTENSITY, not just its colour.
  // uSunColor is a normalised hue, so after sunset it is a saturated deep red with
  // full magnitude: without this factor every face turned toward the set sun got a
  // bright red highlight and the night mountain looked like it had lava in it.
  return albedo * (sun + ambient) + uSunColor * (spec * uSunIntensity * sunVis);
}

vec3 mountainFog(vec3 col, vec3 world) {
  float dist = length(world - uCamPos);
  float height = max(world.y, 0.0);
  // Marine air is dense near the ground; distant ridges should still read.
  float localDensity = uFogDensity * mix(1.55, 0.34, smoothstep(0.0, 260.0, height));
  float fog = 1.0 - exp(-dist * localDensity);
  fog = clamp(fog + uHeightFog * (1.0 - exp(-dist * 0.0012)) * smoothstep(0.0, 120.0, height), 0.0, 1.0);
  // A slightly brighter horizon colour keeps the fog from reading as grey paint.
  vec3 fogCol = mix(uFogColor, uFogColor * 1.10 + vec3(0.018, 0.014, 0.007), 0.35);
  return mix(col, fogCol, fog);
}
`;
