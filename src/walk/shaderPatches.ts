import type { WalkStage } from "./bridge";

/**
 * Source-level injections for the walk page.
 *
 * The live beach materials start on their small placeholder fragment stages and
 * are swapped to the full ~105 KB programs during boot (app.ts /
 * compileBeachDetail). Both stages are patched HERE, on the source string, so
 * the main page keeps byte-identical shaders and never pays for anything.
 *
 * Hard constraint: the terrain stage already binds 16 samplers, the WebGL2
 * minimum. Nothing here may add a texture unit. The snowfield and the ripples
 * therefore use uniforms only, and the footprints are separate decal geometry
 * instead of a trail texture.
 */

/**
 * How many ripple packets the water program can hold.
 *
 * Every slot is a loop body the driver has to translate and unroll inside a
 * ~105 KB fragment stage, so the count is deliberately small: a walker in the
 * surf produces at most a handful of live packets at any time, and the oldest
 * ones are dropped anyway.
 */
export const RIPPLE_SLOTS = 6;

const TERRAIN_ANCHOR = "  vec3 viewDir = normalize(P - uCamPos);";
const WATER_NORMAL_ANCHOR =
  "  vec3 N = addDetailNormal(Nmacro, xzT, dist, crest01, footM, pxSwing);";
const WATER_REFLECTION_ANCHOR =
  "    vec2 ruv = vReflUv.xy / vReflUv.w + Nrefl.xz * 0.010;";
const WATER_FINAL_ANCHOR =
  "  gl_FragColor = vec4(grade(col), clamp(alpha, 0.0, 1.0));";

const TERRAIN_DECLS = /* glsl */ `
// ---- walk page: a reachable snowfield on the dry upper beach.
// xy = centre (km), z = radius (m), w = enabled.
uniform vec4 uSnowField;

// Crystal-scale grain for the snow, as a hash-based value noise.
//
// It is deliberately NOT an fbm2: the fbm in this program samples a texture,
// and every extra texture fetch chain is paid for twice by a driver that has
// to translate and link ~105 KB of GLSL. Four hashes and a smoothstep cost
// the translator almost nothing.
float walkHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}
float walkNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = walkHash(i);
  float b = walkHash(i + vec2(1.0, 0.0));
  float c = walkHash(i + vec2(0.0, 1.0));
  float d = walkHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
`;

const TERRAIN_BODY = /* glsl */ `
  // A wind-drifted patch of snow lying on the upper beach. It is composited
  // AFTER sandShade() and the intertidal film, so it inherits the same sun,
  // shadow and fog as the basalt it covers. No new sampler.
  //
  // COST NOTE: this fragment stage is already ~105 KB of GLSL, and the driver
  // has to compile and link all of it. Every fbm2 added here is paid for twice
  // - once in the translator that turns GLSL into HLSL, once per fragment at
  // run time. The patch therefore uses TWO noise lookups inside the snow area
  // and derives everything else from cheap trigonometry.
  if (uSnowField.w > 0.5) {
    vec2 snowD = xz - uSnowField.xy;
    float snowDM = length(snowD) * 1000.0;
    // Two crossed waves break the snow line up. A third fbm here used to cost
    // more link time than the rest of the patch put together.
    float edgeWob = sin(dot(snowD, vec2(260.0, 95.0)) + 1.7) * 3.4
                  + sin(dot(snowD, vec2(-140.0, 310.0)) + 4.3) * 2.2;
    float snowCover = 1.0 - smoothstep(uSnowField.z - 7.0, uSnowField.z + 2.5, snowDM + edgeWob);
    // Only dry ground holds snow; the swash keeps its black sand. The beach
    // rises 1.8 % inland, so 8 m in is already 14 cm above sea level - a
    // mountain-style snow line (metres) would erase the whole drift.
    snowCover *= smoothstep(0.00008, 0.00040, hAbove);
    if (snowCover > 0.002) {
      // Two scales: drifts and grain. The wind-combed ridges are a cheap
      // directional sine instead of a third noise octave.
      float drift = fbm3(xz * 105.0);
      float grain = fbm2(xz * 900.0 + vec2(5.1, 2.7));
      float comb = 0.5 + 0.5 * sin(dot(xz, vec2(430.0, 120.0)) + drift * 7.0);
      float windRidge = sin(dot(xz, vec2(910.0, 260.0)) + drift * 9.0);
      // Wind scour: thin patches, not a painted disc.
      snowCover *= mix(0.62, 1.0, smoothstep(0.22, 0.72, drift));
      // The beach writes display-graded colour, so keeping the albedo below
      // ~0.55 linear is what stops the patch from clipping to flat paper white.
      vec3 snowAlb = uSnowColor * (0.68 + 0.30 * drift + 0.16 * comb + 0.22 * grain);
      // Crystal grain up close, from the hash noise above instead of another
      // fbm2 octave. The distance fade keeps the speckle from aliasing into
      // the middle distance.
      float snowNear = 1.0 - smoothstep(1.5, 9.0, dist * 1000.0);
      if (snowNear > 0.01) {
        float fine = walkNoise(xz * 9000.0) * 0.62 + walkNoise(xz * 2200.0) * 0.38;
        snowAlb *= 1.0 + (fine - 0.5) * 0.30 * snowNear;
      }
      vec3 lightW = uSunColor * uSunIntensity * 0.88 * sunVis
                  + atmoAmbient(uSunElevation) * 0.55 * shadowSky(sunVis);
      vec3 snowLit = snowAlb * (lightW * 1.15 + vec3(0.052, 0.068, 0.092));
      snowLit *= 0.965 + 0.045 * windRidge;
      // Hollows hold a cool blue cast; sunlit crowns stay neutral.
      snowLit = mix(snowLit * vec3(0.86, 0.92, 1.0), snowLit, 0.45 + 0.55 * drift);
      col = mix(col, snowLit, clamp(snowCover, 0.0, 1.0) * 0.95);
    }
  }
`;

const WATER_DECLS = /* glsl */ `
// ---- walk page: damped, expanding ripples around the wading player.
// xyz of each source = x, z (km), birth (s); w = strength.
uniform vec4 uRipples[${RIPPLE_SLOTS}];
uniform int   uRippleCount;
uniform float uRippleTime;
uniform vec2  uRippleFocus;
uniform float uRippleDebug;
`;

const WATER_NORMAL_BODY = /* glsl */ `
  // ---- wading ripples. A footfall launches a short CAPILLARY WAVE TRAIN, not a
  // single ring: three thin concentric fronts trailing the leading edge, all
  // travelling outward at the same speed and decaying with age. The packet's
  // radial slope tilts the surface normal, so the rings also bend the Fresnel,
  // the planar reflection and the sun glint instead of looking painted on.
  float rippleWave   = 0.0;
  float rippleCrest  = 0.0;
  float rippleTrough = 0.0;
  vec2  rippleGrad   = vec2(0.0);
  // The gate is world metres from the walker. A packet never reaches past ~6 m,
  // so nothing outside 12 m can contribute - but the loop is expensive.
  if (uRippleCount > 0 && length((xz - uRippleFocus) * 1000.0) < 12.0) {
    // One pixel in metres. Widen and slow the train as its wavelength approaches
    // the pixel footprint so distant rings dissolve instead of shimmering.
    float pxM    = clamp(footM, 0.003, 0.09);
    float kWave  = 14.0 / (1.0 + pxM * 7.0);
    float lipW   = 26.0 / (1.0 + pxM * 7.0);
    for (int i = 0; i < ${RIPPLE_SLOTS}; i++) {
      if (i >= uRippleCount) break;
      vec4 rp = uRipples[i];
      float rAge = uRippleTime - rp.z;
      if (rAge < 0.0 || rAge > 2.8) continue;
      vec2 rd = (xz - rp.xy) * 1000.0;
      vec2 dir = length(rd) > 1e-3 ? normalize(rd) : vec2(0.0);
      // A real wavefront is not a compass-drawn circle: the wind, the chop and
      // the shape of the foot all leave a few percent of radial wobble. Two
      // angular harmonics are enough, and using the angle (not a noise texture)
      // keeps it seamless across +/-PI without another sampler.
      float ang = atan(rd.y, rd.x);
      float wob = 0.050 * sin(ang * 5.0 + rp.z * 7.0)
                + 0.028 * sin(ang * 9.0 - rp.z * 4.0);
      float rdm = length(rd) * (1.0 + wob);
      float front = 0.18 + rAge * 1.85;
      float band = rdm - front;
      if (band > 0.62 || band < -1.55) continue;
      float fade = exp(-rAge * 1.00) * rp.w;
      float pkt = 0.0, slope = 0.0, lip = 0.0, shade = 0.0;
      for (int k = 0; k < 3; k++) {
        float b = band + float(k) * 0.34;
        float amp = exp(-float(k) * 0.45);
        float e = exp(-b * b * lipW) * amp;
        float ph = b * kWave;
        float s = sin(ph), c = cos(ph);
        pkt   += e * s;
        slope += e * (c * kWave - b * 2.0 * lipW * s);
        lip   += e * pow(max(c, 0.0), 5.0);
        shade += e * pow(max(-c, 0.0), 3.0);
      }
      rippleWave   += pkt * fade;
      rippleCrest  += lip * fade;
      rippleTrough += shade * fade;
      rippleGrad   += dir * slope * fade * 0.008;
    }
    N = normalize(N - vec3(rippleGrad.x, 0.0, rippleGrad.y));
    Nmacro = normalize(Nmacro - vec3(rippleGrad.x, 0.0, rippleGrad.y) * 0.35);
  }
`;

const WATER_FINAL_BODY = /* glsl */ `
  // ---- ripple compositing, deliberately LAST: after fog, foam and the water
  // body. A dark shoulder on the inner face and a thin bright lip on the
  // seaward face is the light/dark pair that stays readable over busy chop;
  // a uniform glow alone disappears into the sea's own specular.
  float ringCrest  = clamp(rippleCrest, 0.0, 1.6);
  float ringTrough = clamp(rippleTrough, 0.0, 1.6);
  float ringWave   = clamp(rippleWave, -1.4, 1.4);
  if (ringCrest + ringTrough > 0.002) {
    float ringDay = smoothstep(0.0, 12.0, uSunElevation);
    vec3 lipCol = mix(vec3(0.30, 0.40, 0.49), vec3(0.78, 0.86, 0.92), ringDay);
    col *= 1.0 - 0.26 * ringTrough + 0.16 * ringWave;
    col += lipCol * ringCrest * 0.22;
    alpha = max(alpha, clamp(ringCrest * 0.22, 0.0, 0.34));
  }
  if (uRippleDebug > 0.5) {
    // QA only: show the mask itself on a black sea, so "the uniforms never
    // arrived" can be told apart from "the rings are hidden by the chop".
    gl_FragColor = vec4(
      clamp(ringCrest, 0.0, 1.0),
      clamp(ringTrough, 0.0, 1.0),
      clamp(0.5 + 0.5 * ringWave, 0.0, 1.0), 1.0);
    return;
  }
`;

/** True for the full stage; the tiny placeholder stages have none of these anchors. */
function isFullTerrain(src: string) {
  return src.includes(TERRAIN_ANCHOR);
}
function isFullWater(src: string) {
  return src.includes(WATER_NORMAL_ANCHOR) && src.includes(WATER_FINAL_ANCHOR);
}

function insertDeclarations(src: string, decls: string): string {
  return src.replace("\nvoid main() {", `\n${decls}\nvoid main() {`);
}

export function patchTerrainFragment(src: string): string {
  if (!isFullTerrain(src)) return src;
  let out = insertDeclarations(src, TERRAIN_DECLS);
  out = out.replace(TERRAIN_ANCHOR, `${TERRAIN_BODY}\n${TERRAIN_ANCHOR}`);
  return out;
}

export function patchWaterFragment(src: string): string {
  if (!isFullWater(src)) return src;
  let out = insertDeclarations(src, WATER_DECLS);
  out = out.replace(WATER_NORMAL_ANCHOR, `${WATER_NORMAL_ANCHOR}\n${WATER_NORMAL_BODY}`);
  out = out.replace(
    WATER_REFLECTION_ANCHOR,
    "    vec2 ruv = vReflUv.xy / vReflUv.w + Nrefl.xz * 0.010 + rippleGrad * 0.50;"
  );
  out = out.replace(WATER_FINAL_ANCHOR, `${WATER_FINAL_BODY}\n${WATER_FINAL_ANCHOR}`);
  return out;
}

export function patchFragment(stage: WalkStage, source: string): string {
  return stage === "terrain" ? patchTerrainFragment(source) : patchWaterFragment(source);
}
