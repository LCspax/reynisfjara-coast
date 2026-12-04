import { H_MIN, H_MAX, TERRAIN_SIZE, SLOPE_INLAND, SLOPE_SEAWARD } from "./constants";
import { ATMOSPHERE_GLSL } from "../../atmosphere";
import { SHADOW_GLSL } from "../shadow/shadowChunk";

/**
 * GLSL for the coast system.
 *
 * Coordinate spaces (important):
 *   - world space: kilometres, +Y up, sea level at y = 0.
 *   - `p` / `xz` inside wave helpers: world XZ in km.
 *   - wavelengths for Gerstner / chop: metres (converted explicitly).
 *   - vertical depth, path length, foam widths: km in the shaders.
 *   - colours: linear working space (renderer output is sRGB, exposure + ACES
 *     applied exactly once, at the end of each fragment).
 *
 * The terrain and the water share this chunk so the shoreline, wet band, foam,
 * cloud shadows and colour grade can never disagree at the seam.
 */

const f = (v: number) => v.toFixed(5);

export const BEACH_COMMON = /* glsl */ `
uniform sampler2D uHeight;   // r,g = height, b,a = signed shore distance
uniform float uTerrainSize;
uniform float uSeaLevel;
uniform float uTime;
uniform vec3  uSunDir;
uniform vec3  uSunColor;
uniform float uSunIntensity;
uniform vec3  uCamPos;
uniform float uExposure;

// Sky palette, height fog and underwater fog, shared with the cloud/sky passes.
${ATMOSPHERE_GLSL}

// Cascaded sun shadow (scene/shadow). One sampler per cascade, sampled through
// sunShadow() - the beach owns no THREE.Light, so this is the only way a rock or
// the massif can darken the sand it stands on.
${SHADOW_GLSL}

uniform sampler2D uCloudWeather;
uniform vec2  uCloudOffset;
uniform float uCloudFeature;
uniform float uCloudCoverage;
uniform float uCloudShadow;
uniform float uCloudMidAlt;

// Pre-baked cloud sky (clouds/SkyCube.ts): the volumetric raymarch rendered into
// a 90-degree cube. RGB is premultiplied in-scattered light, A is the cloud
// layer's transmittance - the same pair the sky pass composites, so the mirror
// and the sky overhead cannot disagree. uCloudSkyMix = 0 falls back to the old
// analytic cloud tint (dev A/B only).
uniform samplerCube uCloudSky;
uniform float uCloudSkyMix;

uniform sampler2D uFoamTex;
uniform sampler2D uBubbleTex;
uniform sampler2D uCausticTex;
uniform sampler2D uWaveNormalTex;
uniform sampler2D uSandTex;
uniform sampler2D uSandNormalTex;
uniform sampler2D uGravelTex;
uniform sampler2D uGravelNormalTex;
uniform sampler2D uMossTex;
uniform sampler2D uMossNormalTex;
uniform sampler2D uRockTex;
uniform sampler2D uRockNormalTex;

uniform vec3  uShallowColor;
uniform vec3  uMidColor;
uniform vec3  uDeepColor;
uniform float uShallowDepth;
uniform float uDeepDepth;
uniform float uWaterAbsorb;
uniform float uTurbidity;
uniform float uReflectivity;
uniform float uSunSpec;

// Primary swell: one direction, one wavelength, one period.
uniform float uSwellAmp;    // m, semi-amplitude
uniform float uSwellWL;     // m, crest-to-crest
uniform float uSwellPeriod; // s
uniform float uSwellDir;    // rad, travel direction
// Mid-scale train: breaks the primary crest line into irregular shapes.
uniform float uMidAmp;      // fraction of uSwellAmp
uniform float uMidWL;       // m
uniform float uMidDir;      // rad, offset from uSwellDir
uniform float uMidSpeed;    // relative phase speed
// Crest shape + shore response.
uniform float uShoal;
uniform float uCrestChop;
uniform float uCrestSharp;
uniform float uCrestBreak;
// High-frequency surface texture (fragment only).
uniform float uDetailNormal;
uniform float uDetailFreq;
uniform float uDetailSpeed;
uniform float uFoamCrest;

uniform float uSurfWidth;   // km, waterline -> break line
uniform float uSurfAmp;     // m, bore height at the break line
uniform float uRunupAmp;    // m, vertical run-up (reach = this / SLOPE_INLAND)
// How far the swash retreats BELOW the still-water line at the end of its drain,
// as a fraction of that lobe's peak reach. Without it the excursion bottoms out
// at exactly zero, and zero is the waterline of the baked distance field - a
// fixed contour, i.e. a ruler line along the beach for the half of every cycle in
// which no bore is driving the edge.
uniform float uSwashRetreat;
/**
 * How long the tongue takes to reach its peak after the bore has reached the
 * waterline, in cycles (0.12 = 1.26 s on a 10.5 s swell). This is the interval
 * between the wave arriving and the waterline answering.
 */
uniform float uSwashPeakDelay;
uniform float uWetRecovery; // m/s, drying speed of the wet edge
uniform float uWetBand;     // km, width of the wet band behind the edge
uniform float uFoamLinger;  // s, residual foam lifetime on the sand
uniform float uFoamAmount;
uniform float uFoamScale;
uniform float uFoamSpeed;
uniform float uFoamCoverage;

uniform vec3  uDryColor;
uniform vec3  uWetColor;
uniform vec3  uGrassColor;
uniform vec3  uMossColor;
uniform vec3  uGravelColor;
uniform vec3  uRockColor;
uniform vec3  uSnowColor;
uniform float uSnowLine;
uniform float uSnowAmount;
uniform float uDryRoughness;
uniform float uWetRoughness;
uniform float uSandNormal;
uniform float uSandScale;
uniform float uCaustic;
uniform float uDebugView;

uniform float uNear;
uniform float uNearHalf;
uniform vec2  uOrigin;
// Vertical angular size of one pixel, radians. Set once per frame from the field
// of view and the viewport height; the only honest source for "how much ground is
// in this pixel".
uniform float uRadPerPx;

const float H_MIN  = ${f(H_MIN)};
const float H_SPAN = ${f(H_MAX - H_MIN)};
const float SLOPE_SEAWARD = ${f(SLOPE_SEAWARD)};
const float SLOPE_INLAND  = ${f(SLOPE_INLAND)};
const float PI = 3.14159265359;

float saturate(float v) { return clamp(v, 0.0, 1.0); }
float hash21(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
/**
 * Two- and three-octave value fBm, unrolled.
 *
 * The generic fbm2(p, oct) carried a loop with an early break; every call site
 * passes a literal 2 or 3, so the branch bought nothing at run time while
 * forcing the driver to keep a varying-iteration loop in the fragment stage (the
 * X3595 warning in the driver log). These are the same sums and the same
 * normalisation, written out: identical results, no loop.
 */
float fbm2(vec2 p) {
  float a = vnoise(p);
  vec2 p2 = p * 2.03 + 17.1;
  float b = vnoise(p2);
  return (a * 2.0 + b) * (1.0 / 3.0);
}
float fbm3(vec2 p) {
  float a = vnoise(p);
  vec2 p2 = p * 2.03 + 17.1;
  float b = vnoise(p2);
  vec2 p3 = p2 * 2.03 + 17.1;
  float c = vnoise(p3);
  return (a * 4.0 + b * 2.0 + c) * (1.0 / 7.0);
}
vec3 aces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}
vec3 srgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
/**
 * Inverse of srgb(). The planar-reflection target is an LDR image written by
 * the same grade() the main pass uses, so it arrives display-encoded. The water
 * composites it with linear radiance (skyApprox, water body) and grades the
 * result once; treating the encoded bytes as linear applied the curve a second
 * time and turned every dark rock reflection pale.
 */
vec3 srgbToLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}
vec3 grade(vec3 c) { return srgb(aces(c * uExposure)); }

// ---------------------------------------------------------------- height field
float decodeHeight(vec4 s) {
  return (s.r + s.g / 255.0) * H_SPAN + H_MIN;
}
float beachHeight(vec2 xz) {
  // Clamp, never truncate - same rule as heightField.ts. The old early return of
  // H_MIN put a -120 m trench around the baked square, so past 1.5 km along the
  // coast the sea became bottomless and the shore vanished. The profile varies
  // with x only, so a clamped lookup IS the continuation of the beach.
  vec2 uv = clamp(xz / uTerrainSize + 0.5, 0.0, 1.0);
  // One height source for terrain, water depth and the baked shoreline field.
  // A shader-only 40 m along-shore blur used to move the visual waterline away
  // from the zero contour used by the distance field and the walking camera.
  return decodeHeight(textureLod(uHeight, uv, 0.0));
}
/** positive when the water is above the sand, km */
float seaDepth(vec2 xz) { return uSeaLevel - beachHeight(xz); }

/**
 * Signed distance to the waterline, km (+ inland, - seaward), sampled from the
 * baked distance field. This is the true horizontal distance: height/slope is
 * wrong on the almost flat foreshore and made the wet band tens of metres wide.
 */
float shoreDistance(vec2 xz) {
  // Clamped, not truncated. This used to return 0.0 outside the baked square,
  // i.e. "exactly on the waterline", over every square metre of open sea beyond
  // the field. Everything downstream reads that as shore: the swash reach, the
  // surf width, and - the visible one - waterFoam()'s along-shore material
  // frame, whose cross-shore coordinate collapses to a constant, so the foam
  // lace is sampled along a single line and smears into a white streak.
  vec2 uv = clamp(xz / uTerrainSize + 0.5, 0.0, 1.0);
  // Blue/alpha, not a second texture: see the packing note in heightField.ts.
  vec4 s = textureLod(uHeight, uv, 0.0);
  // Signed 16-bit distance: interpolating magnitude and sign independently
  // produced false zero-distance pockets on every land/sea texel boundary.
  return ((s.b + s.a / 255.0) - 0.5) * 0.512;
}
vec3 terrainNormal(vec2 xz, float e) {
  float hx = beachHeight(xz + vec2(e, 0.0)) - beachHeight(xz - vec2(e, 0.0));
  float hz = beachHeight(xz + vec2(0.0, e)) - beachHeight(xz - vec2(0.0, e));
  return normalize(vec3(-hx / (2.0 * e), 1.0, -hz / (2.0 * e)));
}

/**
 * Metres of ground one pixel covers at a point on a near-horizontal surface.
 *
 * ANALYTIC ON PURPOSE - never a screen-space derivative. fwidth() is exact, but
 * it is constant inside a triangle and steps at every triangle edge, so every
 * filter built on it (the detail-normal LOD, the Fresnel footprint average, the
 * foam lip width, the sheet edge's anti-alias ramp) changes in blocks exactly one
 * mesh cell across. On the 1.25 m near-water patch that is a hard edged rectangle
 * a couple of metres wide; on the ground grid it is a 16 m x 5.9 m block. Where
 * the term being gated saturates - and a fifth-power Fresnel against a sky that
 * brightens steeply toward the horizon saturates hard - the steps leave the
 * shader as bright BARS lying across the sea and rectangles on the waterline.
 * Those are the "vertical lines on the beach" and the "square foam cutouts";
 * they are grid topology, not water.
 *
 * The estimate only needs the eye height above this surface and the range:
 * for a flat surface, tan(theta) = h / r, so dr = (h^2 + r^2) / h * dtheta.
 * At the horizon it grows without bound, which is exactly right - everything
 * there is sub-pixel. Same formula as footAtV() in the water vertex stage, so the
 * geometry filter and the shading filter finally agree everywhere.
 */
float beachFootprintM(vec3 P) {
  float h = max(uCamPos.y - P.y, 0.0005);       // km, eye above this surface
  vec2 rel = P.xz - uCamPos.xz;                 // km
  return uRadPerPx * (h * h + dot(rel, rel)) / h * 1000.0;   // metres
}

// ---------------------------------------------------------------- shore frame
// Every wave function below is written in metres and converted to km exactly
// once, at the point where it touches geometry. The coast is shared with the
// terrain pass, so "where the water is" has exactly one answer.

/** Depth of water over a point, km, never negative. */
float waterDepthKm(vec2 xz) { return max(uSeaLevel - beachHeight(xz), 0.0); }
/** Same in metres, which is the unit the wave code reasons in. */
float waterDepthM(vec2 xz) { return waterDepthKm(xz) * 1000.0; }

/**
 * Unit vector pointing inland, read from the baked distance field. Waves refract
 * toward it as the water shallows; unlike a hard-coded -X it follows the
 * meandering coastline, so refraction and the surf zone track the shoreline.
 */
vec2 onshoreDir(vec2 xz) {
  float e = 0.02; // km
  float sx = shoreDistance(xz + vec2(e, 0.0)) - shoreDistance(xz - vec2(e, 0.0));
  float sz = shoreDistance(xz + vec2(0.0, e)) - shoreDistance(xz - vec2(0.0, e));
  vec2 g = vec2(sx, sz);
  float l = length(g);
  return l > 1e-7 ? g / l : vec2(-1.0, 0.0);
}

/** Primary swell travel direction, unit vector. */
vec2 swellDir2() { return normalize(vec2(cos(uSwellDir), sin(uSwellDir))); }

/**
 * Very large-scale directional bend. Real Atlantic swell crests are not laser
 * straight; a 300-600 m bend is enough to stop a single train from painting a
 * ruler line across the whole horizon without turning it into noise.
 */
vec2 localSwellDir(vec2 xz) {
  float bend = (vnoise(xz * 0.75 + 3.2) - 0.5) * 0.34;
  return normalize(vec2(cos(uSwellDir + bend), sin(uSwellDir + bend)));
}

/**
 * Phase meander of the groundswell, radians (+-2.1). Swell crests are not plane
 * waves: currents and an uneven bottom bend them, and a crest that is a perfect
 * line out to the horizon is what makes a sea look like corrugated cardboard
 * when the eye sees it edge-on. The gradient stays far below k, so crests cannot
 * fold. The geometry reads it in addWave() and the surf timing reads it here, so
 * a bore always arrives with the crest that produced it.
 */
float swellBend(vec2 xz) {
  // Two scales: a long meander that bends the whole train, and a 400 m wiggle
  // that is what actually breaks a crest line into segments at the distance the
  // eye reads it. Both gradients stay far below k, so no crest can fold.
  float big = (vnoise(xz * 0.55 + 2.6) - 0.5) * 3.4;
  float small = (vnoise(xz * 2.30 + 7.9) - 0.5) * 1.2;
  return big + small;
}

/** 0 in deep water, 1 once the bottom controls the wave (~5 m and shallower). */float shoalFactor(float hM) { return 1.0 - smoothstep(5.0, 60.0, hM); }

/**
 * Green's law: amplitude grows as h^-1/4. Referenced to 24 m of water and
 * clamped, so the surf zone gains height smoothly instead of exploding.
 */
float shoalGain(float hM) { return clamp(pow(24.0 / max(hM, 0.6), 0.25), 0.60, 2.10); }

/**
 * Breaker limit, as a SEMI-amplitude: a wave breaks when its crest-to-trough
 * height reaches ~0.8 h, i.e. when A ~ 0.4 h. uCrestBreak slides that from
 * 0.80 h (almost never breaks) to 0.30 h (breaks early). Keeping A below half
 * the depth also guarantees the trough stays above the seabed, so the surface
 * can never punch through the sand.
 */
float breakerLimit(float hM) { return mix(0.80, 0.30, saturate(uCrestBreak)) * hM; }

/**
 * Wave groups, in TWO dimensions. A swell crest is not uniformly tall along its
 * length: it rises in one place and fades out a few hundred metres down the
 * line, which is what makes a real sea short-crested. The previous version
 * modulated the amplitude only ALONG the travel direction, so every crest was a
 * continuous wall from one edge of the view to the other - the "parallel rulers"
 * read that only gets worse at grazing angles.
 *
 * Two octaves: ~500 m and ~160 m along the crest.
 */
float swellSets(vec2 xz, float t) {
  float a = vnoise(xz * 1.9 + vec2(t * 0.010, 3.7));
  float b = vnoise(xz * 6.1 + vec2(11.0, t * 0.014));
  return a * 0.68 + b * 0.32;
}

/** Phase of the primary swell at a point, radians (crest where sin = 0 rising). */
float swellPhase(vec2 xz) {
  float refr = shoalFactor(waterDepthM(xz)) * uShoal;
  vec2 dir = normalize(mix(localSwellDir(xz), onshoreDir(xz), refr));
  float k = 6.2831853 / max(uSwellWL, 1.0);
  return k * dot(dir, xz * 1000.0) - 6.2831853 / max(uSwellPeriod, 0.2) * uTime
       + swellBend(xz);
}

// ---------------------------------------------------------------- sky / clouds
float cloudCoverageAt(vec3 dir) {
  if (dir.y <= 0.0) return 0.0;
  // A fixed, gentle projection. Projecting the cloud plane with 1/dir.y made
  // the weather map explode into high-frequency sparkle along the horizon.
  vec2 p = (uCloudOffset + dir.xz * 2.8) / max(uCloudFeature, 1e-3);
  float w = texture(uCloudWeather, p).r;
  float cov = clamp((w - (1.0 - uCloudCoverage)) / max(uCloudCoverage, 1e-4), 0.0, 1.0);
  return cov * smoothstep(0.015, 0.25, dir.y);
}

/**
 * Analytic sky radiance for reflections and aerial perspective. Uses the same
 * atmoSky() as the sky pass (so the sea reflects exactly what is overhead) plus
 * a cheap weather-map cloud term so the water is not a flat gradient.
 *
 * This is the *fallback*: it can only smear a low-frequency cloud tint over the
 * dome, because a 2D weather map has no vertical structure. Reflections use
 * skyReflected() below, which samples the baked volumetric deck instead.
 */
vec3 skyApprox(vec3 dir) {
  vec3 sky = atmoSky(dir, uSunElevation);

  float cov = cloudCoverageAt(dir);
  if (cov > 0.001) {
    vec3 cloudLight = sky * 1.35 + atmoAmbient(uSunElevation) * (0.20 + 0.35 * uSunIntensity);
    sky = mix(sky, cloudLight, cov * 0.55);
  }
  return sky;
}

/**
 * Sky radiance along "dir" with the real volumetric deck in it.
 *
 * The on-screen sky composites atmoSky * cl.a + cl.rgb; the baked cube holds
 * those same two channels for every direction, so a mirror lookup is literally
 * that expression. Premultiplied in-scatter means there is nothing to unpack:
 * where there is no cloud (a = 1, rgb = 0) it collapses to the bare sky, and
 * where the deck is opaque (a -> 0) only the cloud's own light survives.
 *
 * textureLod (explicit level) rather than texture/textureCube for two reasons:
 * this chunk is included by the VERTEX shaders as well, and three only defines
 * the texture2D alias for that stage - a cube-map alias is fragment-only. And
 * the level is something we want to choose anyway: see skyMirrored().
 */
vec3 skyBaked(vec3 dir, float lod) {
  vec4 cs = textureLod(uCloudSky, dir, lod);
  return atmoSky(dir, uSunElevation) * cs.a + cs.rgb;
}

vec3 skyReflected(vec3 dir, float lod) {
  if (uCloudSkyMix > 0.999) return skyBaked(dir, lod);
  return mix(skyApprox(dir), skyBaked(dir, lod), uCloudSkyMix);
}

/**
 * Reflected sky for a folded mirror ray.
 *
 * The sea cannot see below its own horizon, so every reflection path folds the
 * ray with abs(R.y). atmoSky has a narrow haze blend right at the horizon
 * (1 - smoothstep(-0.16, 0.015, y)), and folding a sharp band onto itself
 * samples that band from both sides at once, which prints a horizontal ruler
 * line across the reflection wherever the mirrored ray grazes the horizon - the
 * line under the horizon on the far sea, and the same line reflected down a wet
 * slope. Blending toward the horizon colour over the first ~6 degrees removes it
 * without moving the sky the reflection actually shows.
 *
 * The cube is sampled with a level that rises as the mirrored ray approaches the
 * horizon: a grazing reflection compresses a huge slice of sky into a few rows
 * of pixels, so a sharper level there is pure aliasing (shimmering cloud edges).
 * Steep reflections - the water at your feet, wet sand - keep level 0.
 */
vec3 skyMirrored(vec3 R) {
  vec3 d = normalize(vec3(R.x, abs(R.y), R.z + 1e-6));
  float mip = mix(2.6, 0.0, smoothstep(0.0, 0.28, abs(R.y)));
  vec3 hi = skyReflected(d, mip);
  float w = 1.0 - smoothstep(0.0, 0.10, abs(R.y));
  if (w > 0.001) {
    vec3 hz = skyReflected(normalize(vec3(R.x + 1e-5, 0.040, R.z)), mip + 0.6);
    hi = mix(hi, hz, w * 0.60);
  }
  return hi;
}

float cloudShadowAt(vec2 xz) {
  if (uCloudShadow <= 0.001) return 1.0;
  float run = uCloudMidAlt / max(uSunDir.y, 0.06);
  vec2 p = (xz + uCloudOffset) - uSunDir.xz * run;
  float w = texture(uCloudWeather, p / max(uCloudFeature, 1e-3)).r;
  float cov = saturate((w - (1.0 - uCloudCoverage)) / max(uCloudCoverage, 1e-4));
  return 1.0 - clamp(pow(cov, 0.75), 0.0, 1.0) * uCloudShadow;
}

// ---------------------------------------------------------------- surf
/**
 * The coast is modelled along the shore (z) and across it (shoreDistance).
 * Everything is kilometres unless noted.
 *
 * The surf is a separate system from the open-sea swell, but it is PHASE-LOCKED
 * to it: exactly one bore per swell period. A bore leaves the break line,
 * decelerates as the water shallows, runs up the sand as a thin sheet, drains
 * back, and leaves a wet band plus residual foam behind. It is analytic, so the
 * waterline, the whitewater and the wet sand are three views of ONE function of
 * ONE phase. The previous version kept three unrelated definitions (baked swash
 * texture, per-fragment reach, 20-tap historical maximum) and the seam between
 * them was the visible problem at the water's edge.
 */

/** Seaward distance from the mean waterline, km (0 at the waterline). */
float offshoreDistance(vec2 xz) { return max(-shoreDistance(xz), 0.0); }

/**
 * Along-shore warp. This is the single most important term for "not a set of
 * parallel lines": it bends every crest and staggers the bores down the beach
 * instead of having the whole line break at once.
 */
float shoreWarp(float z) {
  return vnoise(vec2(z * 9.0, 3.7)) * 1.10
       + vnoise(vec2(z * 23.0, 11.3)) * 0.45
       + vnoise(vec2(z * 61.0, 5.1)) * 0.20;
}

/** Position on the break line associated with this water/sand point. */
vec2 breakLinePoint(vec2 xz) {
  vec2 onshore = onshoreDir(xz);
  return xz + onshore * (-uSurfWidth - shoreDistance(xz));
}

/**
 * Phase of the current bore, 0..1. Zero is the arrival of the ACTUAL primary
 * crest at the break line, not an unrelated timer with the same period. The
 * spatial swell phase also staggers breaking naturally along the coast.
 */
float borePhase(vec2 xz) {
  float arrival = swellPhase(breakLinePoint(xz));
  // Stagger along the beach. The swell reaches the break line almost in phase over
  // the whole visible shore, so with only the 0.012 delay every bore broke and
  // then died across the entire frame at once: one white ruler line, then a
  // completely empty surf a second later. A tenth of a cycle of along-shore
  // offset is enough to have two or three bores in the frame at different stages,
  // which is what makes a surf read as a sequence of events down the beach.
  float smallBathymetryDelay = shoreWarp(xz.y) * 0.055;
  return fract((PI * 0.5 - arrival) / (2.0 * PI) + smallBathymetryDelay);
}

/**
 * Offshore distance of the bore front, km. It leaves the break line fast and
 * decelerates as the water shallows, which is what makes the surf read as
 * arriving rather than as a scrolling texture.
 */
float boreFront(vec2 xz, float a) {
  float p = saturate(a / 0.62);
  float e = 1.0 - pow(1.0 - p, 2.2);
  return uSurfWidth * (1.0 - e);
}

/** Per-bore strength inherited from the swell set that created it. */
float boreSetAt(vec2 xz, float a) {
  float birthTime = uTime - a * max(uSwellPeriod, 1.0);
  float set = swellSets(breakLinePoint(xz), birthTime);
  return 0.72 + 0.42 * set;
}

/**
 * Set strength standing over the break line at THIS instant.
 *
 * boreSetAt() asks which set the arriving bore was born in, which is the right
 * question for that bore's own height - but its birth time is
 * (uTime - phase * period), so it jumps by a whole period wherever the phase
 * wraps. Anything that builds a spatial ENVELOPE out of it therefore steps at
 * every wrap, and a line of those steps along the beach is a hard cross-shore cut
 * in the swash edge; a row of them is what read as leaning plates stacked down
 * the shore. Envelopes need a field that is continuous in space, and the set over
 * the break line right now is exactly that.
 */
float swellSetNow(vec2 xz) {
  return 0.72 + 0.42 * swellSets(breakLinePoint(xz), uTime);
}

// The bore's own inland reach used to live here (borePeakReachAt / boreReach).
// It is gone: the run-up is now owned by swashState() below, which splits it into
// a tongue tip and a drying edge and carries the along-shore lobes. Keeping a
// second, floored definition of "how far inland the water got" is exactly what
// made the waterline and the waves disagree.

/**
 * Bore elevation above mean sea level, metres. 'slope' is d(height)/ds, which is
 * what tilts the normal on the breaking face. The leading face is much steeper
 * than the back: that asymmetry is the bore.
 */
float boreHeight(vec2 xz, float a, out float slope) {
  float sOff = offshoreDistance(xz) * 1000.0;
  float sF = boreFront(xz, a) * 1000.0;
  float p = saturate(a / 0.62);
  float amp = uSurfAmp * boreSetAt(xz, a)
            * mix(0.45, 1.0, smoothstep(0.0, 0.28, a))
            * (1.0 - 0.50 * smoothstep(0.55, 0.96, a));
  float wLead = mix(2.6, 6.5, p);
  float wTrail = mix(7.0, 18.0, p);
  float ds = sOff - sF;
  float w = ds < 0.0 ? wLead : wTrail;
  float g = exp(-(ds * ds) / (w * w));
  slope = amp * (-2.0 * ds / (w * w)) * g;
  return amp * g;
}

/**
 * How hard the bore is breaking right now, 0..1.
 *
 * It has to stay white until the front is AT THE BEACH, not just until it leaves
 * the break line. boreFront() puts the front on the waterline at a ~ 0.5, so a
 * curve that starts fading at a = 0.30 spends the last two seconds of the
 * approach - the two seconds in which the eye is following a wall of whitewater
 * towards the sand - as smooth dark water, and then the sheet starts to run up out
 * of nothing. That gap is what reads as "the wave went past, the waterline reacts
 * much later". Fading from 0.55 instead keeps the whitewater on the front all the
 * way in, so the sheet's rise and the foam's arrival are one event.
 */
float boreBreaking(float a) {
  return (1.0 - smoothstep(0.55, 0.95, a)) * smoothstep(0.0, 0.06, a);
}

// ---------------------------------------------------------------- wind field
// A real sea is not a uniform wrinkled blanket: the wind comes in gusts, so the
// surface is a patchwork of rough and almost calm water. This drives the
// amplitude of the surface detail only, never the swell.

vec2 windDir2() { return swellDir2(); }

/** Large-scale gust patches, 0.3 (glassy) .. 1.0 (fully rough). */
float windGust(vec2 xz, float t) {
  vec2 p = xz * 2.0 + vec2(t * 0.008, t * 0.005);
  float n = vnoise(p) * 0.62 + vnoise(p * 2.9 + 19.0) * 0.38;
  return mix(0.30, 1.0, smoothstep(0.32, 0.78, n));
}

// ---------------------------------------------------------------- swash
/**
 * The swash is the last stage of the bore: the sheet that runs up the sand,
 * spreads into tongues, pauses at the top and drains back. It is driven by the
 * SAME phase as the bore front, so the waterline cannot drift out of step with
 * the wave that produced it.
 *
 * What was wrong before, measured rather than guessed:
 *
 *   1. THE EDGE BARELY MOVED. It was max(boreReach, swashHighWater) and
 *      swashHighWater carried a 0.75 * peak floor, so for six of every ten
 *      seconds the edge sat on that floor and only crept over the last quarter of
 *      the cycle. Excursion measured 2.5 m across a 45 m surf zone: the waterline
 *      read as a stripe that twitched, not as water arriving.
 *   2. IT MOVED AS ONE PIECE. The only along-shore variation was the bore
 *      stagger, +-0.5 s over the whole visible shore. Every metre of beach came
 *      in and went out together, which is a ruler line, not a swash.
 *   3. IT HAD NO SHAPE. One Gaussian of near-constant width following that line
 *      is paint. A real swash is a set of overlapping tongues arriving at
 *      different times, reaching different heights, tipping forward into a
 *      scalloped rim, and draining through narrow rills that outlive the sheet.
 */

/**
 * Along-shore lobe field. x = phase offset (-1..1), y = this lobe's relative
 * run-up (0..1).
 *
 * Two scales: ~13 m is one tongue, ~48 m is a group of tongues. The group term
 * is what gives a swash momentum - a run of long fingers arriving together,
 * followed by a stretch of short ones. Without it the edge reads as noise rather
 * than as water, because real swash is correlated over tens of metres.
 */
vec2 swashLobes(vec2 xz) {
  float s = xz.y * 1000.0;
  float p = vnoise(vec2(s * 0.076, 1.7)) * 0.62
          + vnoise(vec2(s * 0.021, 8.3)) * 0.38;
  float q = vnoise(vec2(s * 0.034, 21.4)) * 0.56
          + vnoise(vec2(s * 0.105, 6.1)) * 0.44;
  return vec2(p * 2.0 - 1.0, q);
}

/**
 * Phase at which the sheet starts to climb.
 *
 * This is where the bore's LEADING TOE reaches the sand, not where its crest
 * line does. boreFront() is the crest, and it still has wLead() metres of steep
 * front ahead of it, so the water touches the beach about 0.10 of a cycle earlier
 * than the crest arrives - at a ~ 0.40, where boreFront() is ~4.6 m out and
 * wLead() is ~5.1 m. Starting the climb at 0.50 made the beach answer only once
 * the crest itself was on the sand, which read as a beat of dead time between the
 * whitewater washing over the waterline and the waterline moving.
 */
const float SWASH_CLIMB_A = 0.40;

/**
 * Phase of the tongue's peak: the climb start plus uSwashPeakDelay cycles.
 *
 * This is THE knob for "how long after the wave arrives does the waterline
 * answer". It used to be a fixed 0.72 against a climb start of 0.55, i.e. 2.3 s
 * on a 10.5 s swell, and the beach looked like it responded to a wave that had
 * already gone past. At 0.12 cycles (1.26 s) the tongue peaks just after the bore
 * has spent itself, which is what a real swash does.
 */
float swashPeakA() { return SWASH_CLIMB_A + clamp(uSwashPeakDelay, 0.02, 0.40); }

/**
 * Normalised excursion of one swash over its own cycle, SIGNED:
 * -uSwashRetreat at the end of the drain, 1 at the peak.
 *
 * Three stages, one asymmetric shape: a fast DECELERATING climb (sqrt - the bore
 * spends its horizontal momentum at the start), a short pause at the top, and a
 * drain that is still creeping when the next bore arrives. That asymmetry is most
 * of what makes a swash read as water arriving rather than as a piston.
 *
 * The climb starts at SWASH_CLIMB_A and peaks at SWASH_PEAK_A because the sheet is
 * the LAST stage of the bore: boreFront() has the front reach the waterline at
 * a ~ 0.62, so a tongue that peaks before that would run up the sand before the
 * wave that pushes it has arrived. Everything from the waterline to the foam rim
 * reads this one phase, so that timing is shared.
 *
 * Why signed, and why it never touches zero: the previous form was
 * saturate(up * down), so for the whole second half of the cycle the tip sat at
 * EXACTLY 0. Zero is the waterline of the baked distance field - one fixed
 * contour - so between bores the water's edge became a ruler-straight line along
 * the beach, and every "the waterline does not follow the wave" complaint starts
 * there. Real water is below the still-water line while it drains, and it is
 * still moving while it is below it. -uSwashRetreat * peak is that deficit; the
 * terrain film, the water mesh's shoreward cut, the wet band and the foam rim all
 * read this one number, so they retreat together and keep moving.
 */
float swashShape(float a) {
  float b = saturate(uSwashRetreat);
  float u = fract(a);
  float peakA = swashPeakA();
  if (u < SWASH_CLIMB_A) {
    // The bore is still crossing the surf zone; the previous sheet is in the last
    // slow stage of its drain and is still creeping seaward. It must KEEP moving
    // here - a constant in this window is the straight waterline.
    return mix(-b * 0.86, -b, u / SWASH_CLIMB_A);
  }
  if (u < peakA) {
    // climb: starts at the lowest point of the previous drain and decelerates
    return mix(-b, 1.0, sqrt((u - SWASH_CLIMB_A) / (peakA - SWASH_CLIMB_A)));
  }
  // drain: value-continuous with the climb at the peak AND across the cycle wrap
  float d = (u - peakA) / (1.0 - peakA);
  return mix(1.0, -b * 0.86, d * d * (3.0 - 2.0 * d));
}


/**
 * Swash state at a point. One evaluation, four numbers:
 *   .x = tongue tip, METRES inland of the mean waterline - this is THE waterline.
 *        SIGNED: negative means the edge has drained SEAWARD of the still-water
 *        line, which is where it spends the back half of every cycle.
 *   .y = drying (wet sand) edge, metres inland, always >= .x
 *   .z = phase within this lobe's cycle, 0..1
 *   .w = this lobe's relative run-up, 0..1
 *
 * Everything that needs a shore position reads this: the terrain film edge, the
 * water mesh's shoreward cut, the wet band, the foam rim, the rills. That is the
 * whole point of it. They used to be four unrelated definitions of "the
 * waterline" - a fixed depth contour, a run-up tip with a floor, a 20-tap
 * historical maximum and a foam Gaussian - and the seam between them was the
 * visible problem at the water's edge.
 */
vec4 swashStateA(vec2 xz, float aBase) {
  vec2 L = swashLobes(xz);
  float a = fract(aBase + L.x * 0.075);
  // Peak run-up: vertical run-up divided by the inland slope, scaled by the
  // swell set (so consecutive bores are never identical) and by the lobe.
  float peak = uRunupAmp / max(SLOPE_INLAND, 1e-4) * swellSetNow(xz)
             * mix(0.40, 1.35, L.y);
  float tip = peak * swashShape(a);
  // Drying edge: this lobe's peak, retreating at uWetRecovery m/s. 'since' is
  // wrapped at the peak so it is continuous across the cycle boundary - the bare
  // (a - 0.30) form jumped by a whole period there, which drew a hard cross-shore
  // cut along the beach once per wave.
  float peakA = swashPeakA();
  float since = (a > peakA ? a - peakA : a + 1.0 - peakA)
              * uSwellPeriod;
  // Cap the rate so a short lobe still leaves most of its band behind: a beach
  // that dries completely between bores loses the only cue for how far the water
  // reached.
  float rate = min(max(uWetRecovery, 0.02), peak * 0.62 / max(uSwellPeriod, 0.2));
  float dried = peak - rate * since;
  return vec4(tip, max(tip, dried), a, L.y);
}
vec4 swashState(vec2 xz) { return swashStateA(xz, borePhase(xz)); }

/**
 * Backwash rills.
 *
 * Water does not leave a beach as a sheet. It collects into narrow channels a
 * couple of metres apart, drains through them, and those channels stay wet and
 * glossy for many seconds after the sheet around them has gone. This is the
 * scour cue - without it the retreat is one line sliding down a plane, which is
 * the strongest "this is a shader" tell there is at a waterline.
 *
 * Periodic along the shore with a meandering phase. Returns 0..1 with 1 in a
 * channel. Gate it by the pixel footprint at the call site: 2.6 m spacing aliases
 * past ~150 m and must dissolve, not sizzle.
 *
 * The meander depends on BOTH axes. It used to depend on z alone, which meant
 * every channel was the same value at every cross-shore position: a set of
 * perfectly straight bars running from the waterline out over the whole seabed,
 * and because the residual sheen is gated on wetness - which is 1 for the entire
 * sea - those bars showed THROUGH the shallow water as long vertical stripes
 * painted on the beach. A rill is a channel that wanders as it drains; giving the
 * phase a cross-shore term breaks each bar into short drifting segments instead of
 * an infinite rail. Pair it with swashRillBand() so a rill only exists where the
 * sheet has just been.
 */
float swashRills(vec2 xz) {
  float s = xz.y * 1000.0;
  // TWO independent trains. One periodic channel field is a comb no matter how
  // far its phase wanders - and a comb seen from above is exactly the "regular
  // vertical stripes on the sand" the eye picks out first. Two pitches (2.60 m and
  // 1.78 m, a ratio near the golden section, so the joint pattern does not repeat
  // over the few metres one swash covers) with their own meanders give channels of
  // uneven spacing and uneven width.
  float mA = (vnoise(vec2(s * 0.062, xz.x * 55.0 + 5.2)) - 0.5) * 3.4
           + (vnoise(vec2(s * 0.017, xz.x * 26.0 + 12.9)) - 0.5) * 2.4;
  float mB = (vnoise(vec2(s * 0.049, xz.x * 37.0 + 41.7)) - 0.5) * 3.0
           + (vnoise(vec2(s * 0.023, xz.x * 19.0 + 73.1)) - 0.5) * 2.1;
  float cA = 1.0 - smoothstep(0.0, 0.40, abs(fract((s + mA) / 2.60) - 0.5) * 2.0);
  float cB = 1.0 - smoothstep(0.0, 0.30, abs(fract((s + mB) / 1.78) - 0.5) * 2.0);
  return max(cA, cB * 0.80);
}

/**
 * How much foam and sheen a given channel carries, 0..1.
 *
 * The channel field is periodic, so using it directly for foam paints a regular
 * comb of white bars - which at any distance reads as "stripes on the sand", not
 * as foam caught in a channel. Real rills differ from each other and come in
 * groups: a 14 m field decides which channels run white, a 90 m field decides
 * which stretches of beach are foamy at all.
 */
float swashRillFoam(vec2 xz) {
  return swashRills(xz)
       * mix(0.0, 1.0, vnoise(xz * 70.0 + 31.0))
       * mix(0.25, 1.0, vnoise(xz * 11.0 + 77.0));
}

/**
 * Cross-shore lifetime of a rill, 0..1.
 *
 * A rill exists for the few seconds the sheet takes to drain, over the few metres
 * of sand the sheet covers: it starts just seaward of the tongue tip and dies out
 * behind the drying edge. Without this gate the rill field is a property of the
 * whole beach, and the sheen it adds in the terrain pass covers every square metre
 * of the shallow seabed - which is what turned the scour pattern into "the water
 * is casting stripes onto the sand".
 */
float swashRillBand(float inlandM, float reachM, float wetEdgeM) {
  // Starts AT the tongue tip and runs inland. The old form started 2.6 m SEAWARD
  // of the tip, so the marks were painted on water the sheet had not left yet and
  // read through it as a row of vertical bars standing in the sea beside the
  // waterline - with the result that a second, dotted "waterline" appeared just
  // off the real one. A rill is a channel on DRAINED sand; there is no channel
  // where the sheet still stands.
  float seaSide = smoothstep(reachM + 0.10, reachM + 1.10, inlandM);
  float landSide = 1.0 - smoothstep(wetEdgeM + 0.1, wetEdgeM + 2.4, inlandM);
  return seaSide * landSide;
}

// ---------------------------------------------------------------- wet sand
/**
 * 0 = dry, 1 = soaked. The sand stays wet up to the drying edge, and because
 * exactly one bore runs up per swell period that edge is a closed form: it rises
 * with the tongue, then translates seaward at the recovery rate until the next
 * bore overtakes it. No history buffer, no loop, one phase.
 *
 * 'wetM' is passed in because the caller has usually already evaluated
 * swashState(); the single-argument form is for callers that have not.
 */
float wetnessAtInland(float inland, float wetM) {
  if (inland <= 0.0) return 1.0;              // seaward of the mean waterline
  float band = max(uWetBand, 1e-6);
  float edgeKm = wetM * 0.001;
  // Soaked right up to the drying line, then a two-metre fade. The old band was
  // driven off max(reach, floor), so its inner edge moved with the run-up floor
  // instead of with the sand and the beach never showed where the water had been.
  return 1.0 - smoothstep(edgeKm, edgeKm + band, inland);
}
float wetnessAt(vec2 xz, float wetM) { return wetnessAtInland(shoreDistance(xz), wetM); }
float wetnessAt(vec2 xz) { return wetnessAtInland(shoreDistance(xz), swashState(xz).y); }

// ---------------------------------------------------------------- sand
// Terrain-only block. The water programs never call any of this, and on
// ANGLE/D3D11 the ~600-line sandShade() was being translated for them on every
// link - a large part of the one-minute startup. materials.ts sets WATER_ONLY on
// the two water shells so the preprocessor drops it there.
#ifndef WATER_ONLY
float sandGrain(vec2 xz) {
  float s = 0.0;
  s += vnoise(xz * 5200.0 * uSandScale) * 0.46;
  s += vnoise(xz * 14500.0 * uSandScale) * 0.31;
  s += vnoise(xz * 41000.0 * uSandScale) * 0.23;
  return s;
}
/** Fine wind ripple used by the normal only. */
float sandRipple(vec2 xz) {
  float rippleMask = smoothstep(0.35, 0.72, vnoise(xz * 120.0));
  float phase = xz.x * 9000.0 * uSandScale + vnoise(xz * 2200.0) * 7.0;
  return rippleMask * sin(phase) * 0.5;
}

vec3 skyReflection(vec3 N, vec3 V, float wet, float roughness) {
  vec3 R = reflect(-V, N);
  R.y = abs(R.y);
  // A rough water film scatters the sky over a BROAD lobe, so the Fresnel is
  // softened instead of being the mirror-sharp (1-cos)^5 of a smooth surface.
  // With the sharp exponent the wet band only lit up past 25 degrees of grazing
  // angle - which is most of the frame - so the retreating swash left no trace
  // on the sand at all. The trace is the whole point of a waterline.
  float n = mix(5.0, 2.2, saturate(wet) * (1.0 - saturate(roughness)));
  float fres = 0.02 + 0.98 * pow(1.0 - saturate(dot(N, V)), n);
  float gloss = 1.0 - saturate(roughness);
  float sheen = fres * mix(0.12, 1.0, wet) * mix(0.35, 1.0, gloss);
  return skyMirrored(R) * sheen;
}

/**
 * Seabed / beach shading. 'hAbove' is the height above sea level (km),
 * 'wet' is the wetness mask, 'dist' the camera distance (km).
 * 'sunVis' is the cascaded sun shadow for this fragment (1 = lit, 0 = shadowed),
 * evaluated once by the caller so the sun term and the foam it lights agree.
 * Linear HDR in, linear HDR out; no tonemap here.
 */
vec3 sandShade(
  vec2 xz,
  float h0,
  float hAbove,
  float wet,
  float inlandM,
  vec3 V,
  float dist,
  float sheenScale,
  float sunVis
) {
  // The layer-weight debug view (41) reports the raw patch fields, so they have
  // to be evaluated even where they cannot affect the shading.
  #ifdef DEBUG_VIEWS
  #ifdef DEBUG_VIEWS
  bool debugFields = uDebugView > 39.5 && uDebugView < 42.5;
#else
  bool debugFields = false;
#endif
#else
  bool debugFields = false;
#endif
  float wetMask = saturate(wet);
  float detail = 1.0 - smoothstep(0.004, 0.055, dist);
  // Texture-driven normals must survive much further out than the sub-metre
  // procedural grain: a basalt face 400 m away still has readable ledges. The
  // old single 55 m cut-off meant every mountain beyond the near field was lit
  // by geometry alone, and under an overcast dome - where there is no
  // directional fill at all - that is exactly the "smooth cloth" look.
  float detailFar = 1.0 - smoothstep(0.22, 0.95, dist);
  // Grazing-angle gate for every photo-texture luminance modulation.
  //
  // At the incidence the camera actually sees a distant slope at (V.y ~ 0.1) the
  // projected texel is stretched hundreds of times along the view direction, and
  // without anisotropic filtering the sampler collapses that footprint to a
  // single LOD - the texture smears into soft vertical streaks hanging down the
  // face. That is what the evenly spaced light drips on the massif were: not
  // snow, not rock weight, not fog, not the patch fields. Nothing about the
  // texture is legible at that angle anyway, so fade the modulation out.
  float texG = smoothstep(0.10, 0.42, abs(V.y));
  // h0 and inlandM are passed in: the terrain fragment has already evaluated the
  // same height and shore-distance texels, and re-sampling them here was two
  // extra texture fetches on every terrain pixel.
  // h0 = absolute height in km, used by the rock triplanar projection and the
  // cavity term; inlandM = signed metres from the waterline, used by the zones.

  // Normal LOD. The height field is sampled with textureLod(..., 0.0) - there is
  // no mip chain - so a fixed 2.2 m finite difference across a 1.46 m texel reads
  // as pure aliasing once one pixel covers more than a couple of metres. That is
  // what gave the mountain its smeared, felted look: not missing detail, but
  // detail sampled below the pixel footprint.
  //
  // The ceiling is 22 m, not 55 m. The detail that matters on a face is the 90 m
  // spur octave; a 55 m difference radius samples it only 1.6 times per period,
  // below Nyquist, and the beat between the operator and the terrain printed as
  // regular vertical stripes. 22 m gives four samples per 90 m ridge.
  float nEps = mix(0.0022, 0.022, smoothstep(0.02, 0.55, dist));
  vec3 N = terrainNormal(xz, nEps);

  // micro relief normal (finite differences of the procedural grain). detail is
  // exactly zero past 55 m, so the six extra grain/ripple evaluations can go.
  if (detail > 0.0) {
    float e = 0.00016;
    float g0 = sandGrain(xz) + sandRipple(xz) * 0.25;
    float gx = sandGrain(xz + vec2(e, 0.0)) + sandRipple(xz + vec2(e, 0.0)) * 0.25;
    float gz = sandGrain(xz + vec2(0.0, e)) + sandRipple(xz + vec2(0.0, e)) * 0.25;
    float k = 0.30 * uSandNormal * detail * mix(1.0, 0.80, wetMask);
    N = normalize(N + vec3((g0 - gx) * k, 0.0, (g0 - gz) * k));
  }

  // Wet sand is not a different colour from dry sand. It is the same sand under
  // a film of water, and the difference the eye reads is the SPECULAR lobe, not
  // the diffuse albedo. The old line was a full mix toward uWetColor
  // (#1b1e23 against #3d3935): a four-fold albedo drop with a blue shift, which
  // painted the intertidal zone as a separate material with a visible edge along
  // the last swash and made wet and dry read as two different beaches. Water
  // does fill the pores, so a 2 % lean is kept - enough for the panel's colour
  // row to stay live, far too little to read as a tint. Everything else that
  // tells you where the water has been is now the reflection below.
  vec3 albedo = mix(uDryColor, uWetColor, wetMask * 0.02);
  float grainFade = 1.0 - smoothstep(0.02, 0.16, dist);
  // High-frequency sand grain belongs in the NORMAL, not multiplied into the
  // albedo. The old 0.80..1.22 swing was the main reason the beach read as
  // coarse gravel rather than fine black sand, and it aliased at distance.
  // Past 160 m grainFade is exactly zero, so the three vnoise octaves would be
  // multiplied by zero - skip them on the whole massif.
  float grain = 0.0;
  if (grainFade > 0.0) grain = sandGrain(xz);
  albedo *= mix(1.0, 0.92 + 0.16 * grain, grainFade);
  albedo *= 0.965 + 0.07 * smoothstep(0.2, 0.8, vnoise(xz * 260.0));
  // Wet sand still needs readable structure at human distance: wind ripples and
  // a slow tonal patch keep it from collapsing into a flat blue mirror.
  if (wetMask > 0.0) albedo *= 1.0 + sandRipple(xz) * 0.10 * wetMask;
  albedo *= 0.94 + 0.12 * vnoise(xz * 90.0);

  // Photographic fine-sand grain and ripple normals. The albedo is used as a
  // luminance modulation only, because the source sand is beige while Iceland's
  // is black; what the eye needs is the grain, not the wrong colour.
  //
  // TWO world scales. The single 0.62 /km footprint used to tile one 1024 px
  // image across 1.6 km, i.e. 1.6 m per texel - the grain was gone and all that
  // survived was a slow gradient, which is why the beach looked like flat dark
  // plastic no matter how much procedural noise went on top. A ~38 m macro
  // repeat restores ripple banding and a ~4.6 m repeat restores the actual
  // grain underfoot; the fine octave is faded out past 400 m where it can only
  // alias.
  float fineFade = 1.0 - smoothstep(0.09, 0.40, dist);
  // Near-field grain. Everything above is band-limited to what can be read at
  // 100+ m; standing on the sand the same surface is legible only through the
  // shading of individual grains, so the fine octave gets its own, close-range
  // gate with both an albedo whisper and extra normal strength.
  float nearFade = 1.0 - smoothstep(0.008, 0.030, dist);
  vec2 sandUvA = xz * 26.0;
  vec2 sandUvB = xz * 215.0;
  float sandLumA = dot(texture(uSandTex, sandUvA).rgb, vec3(0.299, 0.587, 0.114));
  float sandLumB = sandLumA;
  // fineFade is exactly zero past 400 m; nearFade is already zero there too, so
  // the second octave cannot contribute and its fetch can be skipped.
  if (fineFade > 0.0) {
    sandLumB = dot(texture(uSandTex, sandUvB).rgb, vec3(0.299, 0.587, 0.114));
  }
  float sandLum = mix(sandLumA, (sandLumA + sandLumB) * 0.5, fineFade);
  // Narrow range: albedo on black sand must stay a whisper, the grain belongs
  // in the normal. A wide swing here is exactly the "coarse" reading this pass
  // is meant to remove.
  albedo *= mix(1.0, mix(0.90, 1.12, sandLum), texG);
  // ... but "a whisper" is still visible at arm's length. +-7 % on the 4.6 m
  // octave, only inside 30 m, is grain; the same swing at 38 m was gravel.
  albedo *= mix(1.0, mix(0.93, 1.07, sandLumB), nearFade);
  if (detail > 0.0) {
    vec3 sandNA = texture(uSandNormalTex, sandUvA).xyz * 2.0 - 1.0;
    vec3 sandN = vec3(sandNA.x, 0.0, sandNA.z);
    if (fineFade > 0.0) {
      vec3 sandNB = texture(uSandNormalTex, sandUvB).xyz * 2.0 - 1.0;
      sandN = vec3(
        mix(sandNA.x, sandNB.x, fineFade),
        0.0,
        mix(sandNA.z, sandNB.z, fineFade)
      );
    }
    N = normalize(N + sandN * (0.62 + 0.42 * nearFade) * detail * mix(1.0, 0.50, wetMask));
  }

  // ---- ground cover mosaic ------------------------------------------------
  // Reynisfjara is not a uniform black plate. The salt-spray zone is bare sand;
  // behind it sit rounded basalt gravel, a thin marram/lyme-grass belt, moss and
  // lichen mats, then the tuff wall. Each layer is driven by a different field
  // (inland distance, slope, two patch scales) so the transitions interlock
  // instead of forming coloured stripes parallel to the water.
  // inlandM is Euclidean distance to the waterline, so a threshold on it draws a
  // line exactly parallel to the shore. The material zones were doing that, and
  // a razor-straight sand/meadow edge across 3 km of beach is the one boundary
  // no real coast has: the vegetation line follows the berm, which meanders by
  // tens of metres. zoneM is the same field with a slow warp, used ONLY by the
  // material zones - the swash, wet band and foam still read the exact distance,
  // because those have to agree with where the water actually is.
  float zoneM = inlandM + (fbm3(xz * vec2(7.0, 5.5) + 12.7) - 0.5) * 26.0
                        + (fbm2(xz * vec2(23.0, 19.0) + 3.1) - 0.5) * 7.0;
  // 100 m, not 40 m. The material zones (gravel, sward, moss, rock) are chosen
  // from this normal, so its sampling radius is effectively the finest terrain
  // wavelength that can change the surface colour. At 40 m it read the 29 m
  // ridge octave as slope, and on a face that turns into alternating rock and
  // vegetation stripes running straight down the fall line - the "white drips"
  // in every wide view. At 100 m the zones follow the actual buttresses and the
  // fine relief belongs to shading only.
  vec3 Nmacro = terrainNormal(xz, 0.10);
  float slope = 1.0 - saturate(Nmacro.y);
  // Rise/run, not 1-cos. See the note in the rock section: the 1-cos measure
  // calls a 30 % hillside "0.043" and every threshold written against it was
  // silently demanding a near cliff. This is computed here because the moss
  // weight needs it too, and moss has to yield to bare rock.
  float grade = sqrt(max(0.0, 1.0 - Nmacro.y * Nmacro.y)) / max(Nmacro.y, 0.08);
  // Patch fields get a HEIGHT term as well as xz.
  //
  // This is what the vertical stripes on the massif were. Every material zone is
  // chosen from an xz-only field, and on a face that runs along z the x
  // coordinate barely changes as you climb, so each field degenerates into
  // horizontal-in-worldspace bands - which project as evenly spaced vertical
  // stripes down the wall, 40 px apart at 1.5 km for the 91 m patchB octave.
  // Shearing the lookup by h0 breaks that: the pattern now varies along the fall
  // line too, so zones read as patches on a slope instead of extruded ribbons.
  // (Verified by ablation: nothing about snow, rock weight, fog or normal scale
  // changed them even slightly, which ruled out everything except the fields.)
  vec2 shear = vec2(h0 * 26.0, h0 * 41.0);
  float patchA = fbm3(xz * vec2(26.0, 17.0) + shear + 4.3);
  float patchB = fbm3(xz * vec2(8.0, 11.0) - shear + 31.7);
  // Procedural fields have no mip chain. Anything finer than a pixel therefore
  // does not average away, it aliases - and on a slope the aliasing elongates
  // along the view direction, which is what produced the vertical light smears
  // running down the tuff face in every wide view. They were albedo, not snow
  // and not light: the raw-albedo debug pass showed them unchanged.
  // Collapse each high-frequency field to its mean value once it is sub-pixel;
  // the broad fields (patchA/patchB at 40-120 m) still carry the variation.
  //
  // The gate is the PIXEL FOOTPRINT, not the distance. Fading on distance alone
  // ("gone by 300 m") threw away detail that was still perfectly resolvable: at
  // 1.5 km on the massif a pixel covers about one metre, so the 8 m tussock
  // field is eight pixels wide and was being averaged to a flat 0.5 for no
  // reason. Three surviving scales - the 38 m patch field, the 90 m spur octave
  // and the DEM - is exactly what the material zones were made of, and why the
  // mountainside read as 90 m stripes of alternating moss and rock instead of a
  // surface.
  float footM = dist * 1000.0 * uRadPerPx / max(abs(V.y), 0.012);
  // A band is safe once its wavelength spans about two and a half pixels, i.e.
  // footM / wavelength <= 0.4. Below that it is averaging, not aliasing.
  float hfFade = 1.0 - smoothstep(0.34, 0.85, footM / 2.9); // 340 /km grain
  float midFade = 1.0 - smoothstep(0.34, 0.85, footM / 8.5); // 118 /km tussock
  // Grass blades are a close-range concern only; keep the old distance gate for
  // them so the 0.7 m octave cannot alias in the middle distance.
  float bladeFade = 1.0 - smoothstep(0.03, 0.30, dist);
  float grainFine = mix(1.0, 0.72 + 0.56 * vnoise(xz * 340.0), hfFade);

  // Gravel: a narrow storm ridge and the cliff-foot lag deposit. Mixed dark and
  // slightly warm basalt pebbles, not a grey concrete band.
  float gravelBand = smoothstep(20.0, 30.0, zoneM)
                   * (1.0 - smoothstep(48.0, 68.0, zoneM));
  float gravel = gravelBand * smoothstep(0.37, 0.66, patchA * 0.72 + patchB * 0.28);
  gravel += smoothstep(72.0, 110.0, zoneM) * (1.0 - smoothstep(0.18, 0.42, slope))
          * smoothstep(0.55, 0.78, patchB) * 0.58;
  gravel = saturate(gravel);
  // Gravel pebbles are 2-8 cm; a 0.69 km tile (1.45 /km) turned them into a
  // soft smear. Two scales, macro clumps plus individually readable stones.
  // The weight is exactly zero over most of the frame (bare sand and water),
  // so the six texture fetches only run where gravel actually contributes.
  if (gravel > 0.0) {
    vec2 gravelUvA = xz * 22.0;
    vec2 gravelUvB = xz * 130.0;
    float gravelLumA = dot(texture(uGravelTex, gravelUvA).rgb, vec3(0.299, 0.587, 0.114));
    float gravelLum = gravelLumA;
    if (fineFade > 0.0) {
      float gravelLumB = dot(texture(uGravelTex, gravelUvB).rgb, vec3(0.299, 0.587, 0.114));
      gravelLum = mix(gravelLumA, (gravelLumA + gravelLumB) * 0.5, fineFade);
    }
    vec3 gravelCol = uGravelColor * mix(1.0, mix(0.74, 1.28, gravelLum), texG);
    if (detail > 0.0) {
      vec2 gravelUvN = fineFade > 0.0 ? mix(gravelUvA, gravelUvB, fineFade) : gravelUvA;
      vec3 gravelN = texture(uGravelNormalTex, gravelUvN).xyz * 2.0 - 1.0;
      N = normalize(N + vec3(gravelN.x, 0.0, gravelN.y) * 0.50 * gravel * detail);
    }
    albedo = mix(albedo, gravelCol, gravel * 0.86);
  }

  // Lyme grass / fescue. The belt begins behind the gravel and is broken into
  // stands by the larger patch field; it thins out where the cliff steepens.
  float elevM = hAbove * 1000.0;
  // The sward starts behind the storm ridge, not 40 m off the water. The grass
  // blades were pushed out to ~100 m (see GrasslandVegetation.maskAt); the ground
  // tint has to follow, or the bare backshore is painted green with nothing
  // growing on it.
  float meadow = smoothstep(104.0, 134.0, zoneM)
               * (1.0 - smoothstep(0.22, 0.44, slope))
               * (1.0 - smoothstep(26.0, 68.0, elevM))
               * smoothstep(0.20, 0.46, patchB * 0.66 + patchA * 0.34);
  meadow *= 0.82 + 0.18 * vnoise(xz * 61.0);
  // Sub-metre thatch. Without this the ground under the blades is a smooth
  // green ramp at walking distance, which is what made the material read as
  // "coarse" despite the sand grain underneath. The moss layer below shares it.
  float thatchFine = vnoise(xz * 4200.0 + 3.3) * 0.58
                   + vnoise(xz * 9300.0 + 8.7) * 0.42;
  float thatchFade = 1.0 - smoothstep(0.006, 0.075, dist);
  // The meadow is exactly zero over bare sand, water and most of the cliff.
  // Four texture fetches plus three noise fields only run where it contributes.
  if (meadow > 0.0) {
    float tussock = mix(0.5, fbm2(xz * vec2(118.0, 93.0) + 9.1), midFade);
    // Fine blade clumping. The 8 m tussock field alone left a flat carpet once
    // the camera stood inside the meadow; these two metre- and decimetre-scale
    // fields give the ground the granular thatch and shadow gaps seen between
    // individual plants.
    float bladeClump = mix(0.5, vnoise(xz * vec2(610.0, 380.0) + 2.7) * 0.62
                     + vnoise(xz * vec2(1430.0, 920.0) + 15.3) * 0.38, bladeFade);
    // Thatch texture scale. 2.35 /km tiled one image across 425 m, so the grass
    // cushions under the blades were 400 m wide. Dead-blade litter is 5-30 cm:
    // 26 /km (~38 m clumps) plus 190 /km (~5 m thatch), faded by distance.
    vec2 turfUvA = xz * 26.0;
    vec2 turfUvB = xz * 190.0;
    float turfLumA = dot(texture(uMossTex, turfUvA).rgb, vec3(0.299, 0.587, 0.114));
    float turfLum = turfLumA;
    if (fineFade > 0.0) {
      float turfLumB = dot(texture(uMossTex, turfUvB).rgb, vec3(0.299, 0.587, 0.114));
      turfLum = mix(turfLumA, (turfLumA + turfLumB) * 0.5, fineFade);
    }
    // Icelandic tundra is not one green. Three species groups share the sward and
    // they must separate by patch, not by a uniform tint: grey-green Racomitrium,
    // ochre dried sedge (the "dead thatch" colour that dominates in autumn), and
    // the near-black peat/volcanic soil showing through the gaps.
    vec3 tundraGreen = uGrassColor * mix(0.86, 1.06, smoothstep(0.3, 0.8, patchA));
    vec3 tundraOchre = uMossColor * vec3(1.02, 0.96, 0.76);
    float ochreMix = smoothstep(0.34, 0.70, patchB * 0.55 + tussock * 0.45);
    // Weight the dried-sedge end down hard. At 0.62 the sward came out as bright
    // khaki straw, which is the wrong season and the wrong climate: this coast is
    // grey-green Racomitrium with ochre only in the drainage lines, not a straw
    // field. The blades above it are dark olive, so a light ground also made every
    // tuft look pasted on.
    vec3 grassCol = mix(tundraGreen, tundraOchre, ochreMix * 0.34) * 0.82;
    grassCol *= mix(0.86, 1.06, grainFine)
              * mix(0.88, 1.04, tussock)
              * mix(0.74, 1.14, bladeClump)
              * mix(1.0, mix(0.70, 1.20, turfLum), texG)
              * mix(1.0, mix(0.74, 1.16, thatchFine), thatchFade);
    if (detail > 0.0) {
      vec3 turfNA = texture(uMossNormalTex, turfUvA).xyz * 2.0 - 1.0;
      vec3 turfN = vec3(turfNA.x, 0.0, turfNA.y);
      if (fineFade > 0.0) {
        vec3 turfNB = texture(uMossNormalTex, turfUvB).xyz * 2.0 - 1.0;
        turfN = vec3(
          mix(turfNA.x, turfNB.x, fineFade),
          0.0,
          mix(turfNA.y, turfNB.y, fineFade)
        );
      }
      N = normalize(N + turfN * 0.42 * meadow * detail);
    }
    // The ground under a grass canopy is mostly thatch and shadow, not a flat
    // green carpet: leave the dark volcanic soil visible through the stand. The
    // 0.68 base coverage was still too opaque, which is why the meadow looked
    // sprayed on rather than grown out of the ground.
    albedo = mix(albedo, grassCol, meadow * (0.72 + 0.22 * tussock));
  }

  // Moss and lichen on the old lava surface and the lower cliff ledges. The
  // colour varies from grey-green to the pale ochre of dried Racomitrium.
  float highGround = smoothstep(43.0, 92.0, zoneM);
  // The patch field only decides WHICH parts of the high ground carry moss; if
  // highGround is zero (the whole beach and lower slope) moss is zero whatever
  // the field says, so its three octaves can be skipped there.
  float moss = 0.0;
  if (highGround > 0.0) {
    float mossPatch = fbm3(xz * vec2(54.0, 41.0) + shear * 1.7 + 7.7);
    moss = highGround * smoothstep(0.27, 0.56, mossPatch * 0.65 + patchA * 0.35)
         * (1.0 - smoothstep(0.48, 0.72, slope))
         // Racomitrium climbs far above the grass line - it is the ground
         // cover of the whole upper slope, not a lowland mat. The old cut at
         // 125 m left everything above that as bare sand colour, which is
         // why the mountain had no cover at all between the sward and the
         // snow. It only thins, it does not stop.
         * (1.0 - 0.62 * smoothstep(120.0, 300.0, elevM));
  }
  // A 250 m tuff face is not a moss blanket. Racomitrium holds the ledges, the
  // gully floors and the apron below the wall; the faces themselves are bare.
  // At full weight the layer weights came out roughly 70 % moss across the whole
  // massif, which is exactly why it read as one green hill instead of rock.
  moss *= 1.0 - 0.78 * smoothstep(0.30, 0.72, grade);
  // Grey-green Racomitrium, dried ochre and dark peaty gaps - not one green
  // carpet. The lichen specks are deliberately sparse and desaturated.
  // 1.15 /km put one moss cushion across 870 m. Racomitrium is a 2-10 cm mat:
  // sample it at ~26 m and ~3.8 m and let the mip chain resolve the rest.
  // Moss is exactly zero on the beach and the lower slope; the fetches only run
  // where it actually covers the surface.
  if (moss > 0.0) {
    vec2 mossUvA = xz * 26.0;
    vec2 mossUvB = xz * 265.0;
    float mossLumA = dot(texture(uMossTex, mossUvA).rgb, vec3(0.299, 0.587, 0.114));
    float mossLum = mossLumA;
    if (fineFade > 0.0) {
      float mossLumB = dot(texture(uMossTex, mossUvB).rgb, vec3(0.299, 0.587, 0.114));
      mossLum = mix(mossLumA, (mossLumA + mossLumB) * 0.5, fineFade);
    }
    vec3 mossCol = mix(uMossColor, uGravelColor * 1.18, 0.28 + 0.22 * patchB)
                 * mix(1.0, mix(0.70, 1.20, mossLum), texG)
                 * mix(1.0, mix(0.70, 1.12, thatchFine), thatchFade);
    vec3 lichenCol = mix(uMossColor * 1.10, vec3(0.31, 0.27, 0.18), 0.45);
    mossCol = mix(mossCol, lichenCol, mix(0.5, smoothstep(0.62, 0.82, fbm2(xz * vec2(130.0, 96.0) + 2.9)), midFade) * 0.35);
    if (detailFar > 0.0) {
      vec2 mossUvN = fineFade > 0.0 ? mix(mossUvA, mossUvB, fineFade) : mossUvA;
      vec3 mossN = texture(uMossNormalTex, mossUvN).xyz * 2.0 - 1.0;
      N = normalize(N + vec3(mossN.x, 0.0, mossN.y) * 0.48 * moss * detailFar);
    }
    albedo = mix(albedo, mossCol, moss * 0.88);
  }

  // Exposed tuff / columnar basalt. This is the only layer allowed to dominate
  // at steep angles, and it receives vertical fracture bands from a cheap
  // directional noise rather than looking like smooth dark plastic.
  //
  // The old 0.11..0.40 slope window required ~26 deg before rock appeared at
  // all and did not saturate until ~53 deg, so every hillside the camera
  // actually sees (15-30 deg) stayed 100 % vegetation and the mountain read as
  // green cloth with no rock layer whatsoever. Iceland's tuff slopes are bare
  // from roughly 18 deg up. 0.045..0.20 saturates near 37 deg and, multiplied
  // by a patch field, leaves vegetated ribs between the exposed faces instead
  // of a uniform grey skin.
  // The 1 - cos(theta) term above is a well-behaved 0..1 for blending
  // vegetation but is a terrible basis for deciding where rock is exposed: a
  // 30 % hillside grade - a real, visibly steep Icelandic face - is only 0.043
  // in that metric, and 37 deg is 0.20. Every threshold written against it was
  // therefore demanding a near cliff before any rock appeared, which is why the
  // mountain had no rock layer at all.
  // ~19 deg starts to break up, ~38 deg is mostly bare tuff.
  float rock = smoothstep(0.34, 0.80, grade) * smoothstep(0.008, 0.035, hAbove);
  float rockPatch = 0.0;
  // On flat sand or below 8 m the base weight is exactly zero, so the patch
  // field cannot change the result.
  if (debugFields || rock > 0.0) {
    rockPatch = smoothstep(0.30, 0.62, fbm3(xz * vec2(17.0, 13.0) - shear * 1.3 + 5.9));
    rock = saturate(rock * (0.55 + 0.65 * rockPatch));
  }
  // Whole buttresses, not a fine speckle. At 1-2 km - the range this coast is
  // actually viewed from - a 60 m rock patch is about one pixel and averages
  // straight back to the vegetation colour, which is why the mountain still read
  // as one grey mass however much fine detail went underneath. Real massifs
  // separate into several-hundred-metre faces of bare tuff with vegetated ribs
  // between them; that is the scale that survives distance.
  float massifGate = smoothstep(0.14, 0.34, grade) * smoothstep(0.02, 0.070, hAbove);
  float massifRock = 0.0;
  if (debugFields || massifGate > 0.0) {
    massifRock = smoothstep(0.36, 0.64, fbm3(xz * vec2(3.4, 2.7) + 11.3));
    rock = saturate(rock + massifRock * massifGate);
  }
  // The scanned backdrop is gone, so this shader now owns the whole massif.
  // Above the meadow line a height term keeps the upper mountain rocky even on
  // the rounded shoulders, where steepness alone would leave it green cloth.
  // elevM is the height above sea level in metres, computed by the ground-cover
  // block above; this is the "new material zone" the mountain is drawn with.
  if (elevM > 60.0) {
    float highRock = smoothstep(70.0, 210.0, elevM) * smoothstep(0.10, 0.34, grade);
    rock = saturate(rock + highRock * 0.80);
    // Bare tuff is darker and cooler than the beach's dry-rock tint.
    albedo = mix(albedo, albedo * vec3(0.82, 0.84, 0.86), highRock * 0.35);
  }
  // Broad basalt ledges plus a very restrained fine grain. Multiplying a wide
  // value range here produced a crushed, noisy cliff that competed with the
  // actual geometry detail.
  // Bedding bands. 29 m in x by 111 m in z made long ribbons that read as
  // stripes on a face running along z; keep it isotropic and finer so it is
  // joint block scale (17 m) rather than a barcode.
  // The rock weight is exactly zero on flat sand and on the vegetated ribs, so
  // the six triplanar fetches only run where bare tuff is actually visible.
  if (rock > 0.0) {
    float strata = 0.84 + 0.26 * vnoise(xz * 58.0 + h0 * 90.0);
    // TRIPLANAR, not xz.
    //
    // This is what the "white drips" running down the tuff face were. A plane
    // projection on xz is fine on gentle ground, but a near-vertical wall barely
    // changes x or z as it rises, so the texture is sampled along a line: every
    // column of the wall collapses to a single texel and the result smears into
    // evenly spaced vertical streaks that read as paint running down the rock.
    // They were not snow - setting snowAmount to zero left every one of them in
    // place. Project on all three planes and weight by the normal instead.
    vec3 pw = pow(abs(Nmacro), vec3(3.0));
    pw /= (pw.x + pw.y + pw.z + 1e-4);
    vec2 rUvTop = xz * 20.0;
    vec2 rUvSideX = vec2(xz.y, h0) * 20.0;
    vec2 rUvSideZ = vec2(xz.x, h0) * 20.0;
    vec3 rockCol = uRockColor * strata;
    if (texG > 0.0) {
      float rockLum = dot(texture(uRockTex, rUvTop).rgb, vec3(0.299, 0.587, 0.114)) * pw.y
                    + dot(texture(uRockTex, rUvSideX).rgb, vec3(0.299, 0.587, 0.114)) * pw.x
                    + dot(texture(uRockTex, rUvSideZ).rgb, vec3(0.299, 0.587, 0.114)) * pw.z;
      rockCol *= mix(1.0, mix(0.70, 1.30, rockLum), texG);
    }
    // Same for the normal: swizzle each projection into its own orientation, then
    // blend. Without this the wall had no surface relief left once the streaks
    // were removed.
    if (detailFar > 0.0) {
      vec3 nTop = texture(uRockNormalTex, rUvTop).xyz * 2.0 - 1.0;
      vec3 nSX = texture(uRockNormalTex, rUvSideX).xyz * 2.0 - 1.0;
      vec3 nSZ = texture(uRockNormalTex, rUvSideZ).xyz * 2.0 - 1.0;
      vec3 rockN = nTop.xzy * pw.y
                 + vec3(0.0, nSX.y, nSX.x) * pw.x
                 + vec3(nSZ.x, nSZ.y, 0.0) * pw.z;
      N = normalize(N + rockN * 0.75 * rock * detailFar);
    }
    // Damp feet and spray-darkened lower ledges read almost black and slightly
    // cooler than the dry tuff above them.
    rockCol *= mix(0.72, 1.0, smoothstep(0.02, 0.12, hAbove));
    albedo = mix(albedo, rockCol, rock * 0.90);
  }

  float ndl = saturate(dot(N, uSunDir));
  // The shadow removes DIRECT sun only: the sky dome still lights the sand in
  // shadow, which is why a shadowed beach reads blue-grey rather than black.
  vec3 sun = uSunColor * uSunIntensity * ndl * 1.35 * sunVis;
  // Sky ambient follows the atmosphere palette (blue by day, amber at sunset,
  // almost black at night) instead of a fixed blue that ignored the sun.
  vec3 skyAmb = atmoAmbient(uSunElevation);
  // --- cavity occlusion, measured on the HEIGHT FIELD rather than on normals.
  // Under the overcast this scene is built for, the sun contributes almost
  // nothing and the only light is one uniform dome. A dome lights a gully and a
  // ridge identically, so a mountain shaded this way has no readable form at
  // all - which is the "smooth velvet" the tuff face kept reading as, no matter
  // how much height detail went into the mesh.
  //
  // Comparing two normals cannot fix it: both converge to the same value once
  // the sampling radius exceeds the gully, which is exactly where the camera is.
  // Concavity at a distance-scaled radius can. h0 minus the four-point average
  // is negative inside a gully and positive on a shoulder; dividing by the
  // radius makes the threshold scale-free, so the term keeps working from 5 m to
  // 2 km instead of switching off.
  // 75 m at range aliased the 90 m spur octave for the same reason the normal
  // did; 34 m keeps four samples per spur and still reads as the local fold.
  float cEps = mix(0.006, 0.034, smoothstep(0.02, 0.90, dist));
  float hSum = beachHeight(xz + vec2(cEps, 0.0)) + beachHeight(xz - vec2(cEps, 0.0))
             + beachHeight(xz + vec2(0.0, cEps)) + beachHeight(xz - vec2(0.0, cEps));
  float curv = (h0 - hSum * 0.25) / cEps;

  // ---- snow ---------------------------------------------------------------
  // Not a white cap at a fixed altitude. Three things decide where snow actually
  // lies on a 340 m tuff massif, and elevation is only the first of them:
  //
  //   aspect  - sun-facing flanks shed first and hold snow highest;
  //   gullies - snow fills what it can drift into and stays there long after the
  //             ribs beside it are bare;
  //   wind    - every crest the wind can reach is scoured back to rock.
  //
  // The old version was one smoothstep over "elevation plus noise": a contour
  // line pushed around by noise, which gives a white band of near-constant width
  // the whole way round the mountain. That band is what "too even" means.
  float snowElevM = hAbove * 1000.0;
  // Kept outside the guard: the debug view below reports the layer weight.
  float snow = 0.0;
  // lineShift is bounded by +-70 m (16 aspect + 17 gully + 31 tongue + 6 patch),
  // and snowAlt is exactly zero below -14 m relative to the line. If even the
  // largest possible shift cannot reach that band, the whole snow field - five
  // fbm2 evaluations - is exactly zero and can be skipped. This is true for the
  // entire beach and the lower half of the massif.
  if (uSnowAmount > 0.0 && snowElevM + 84.0 > uSnowLine) {

  // Which way the slope faces, against the sun. Nmacro points off the surface, so
  // its horizontal part is both the aspect and the fall line.
  vec2 fall = normalize(Nmacro.xz + vec2(1e-5));
  vec2 crossFall = vec2(-fall.y, fall.x);
  float sunFacing = dot(fall, normalize(vec2(uSunDir.x, uSunDir.z) + vec2(1e-5)));
  float lineShift = -16.0 * sunFacing;

  // cav is (h0 - four-neighbour mean) / radius: negative in a hollow, positive on
  // a shoulder. Same term the cavity AO below uses, so snow cover and occlusion
  // agree about what a gully is instead of disagreeing by a few metres.
  float gully = 1.0 - smoothstep(-0.070, 0.030, curv);
  lineShift += 34.0 * (gully - 0.5);

  // Fingers. The field is stretched 4:1 along the fall line, which is the whole
  // difference between snow and stickers: an isotropic fbm gives round white
  // islands, while real cover runs DOWN the slope - fast variation across the
  // face, slow along it - and ends in tongues that follow the gullies.
  // 30 x 7.5 was a 4:1 stretch at a 33 m base cell, which is too short to read as
  // a tongue at 300 m: the fingers were 30 m and got erased by the ramp below.
  // 22 x 5.5 puts the cell at 45 m across and 180 m down the fall line.
  vec2 tongueUv = vec2(dot(xz, crossFall) * 22.0, dot(xz, fall) * 5.5) + 21.7;
  float tongue = 1.0 - abs(2.0 * fbm3(tongueUv) - 1.0);
  lineShift += (tongue - 0.5) * 62.0;
  lineShift += (fbm2(xz * vec2(30.0, 25.0) + 6.2) - 0.5) * 12.0;

  // Height above the LOCAL line, which is the only quantity that matters.
  //
  // The ramp width was 50 m of ALTITUDE (-20..30) and that was the whole reason
  // the cap read as airbrushed. On the 20 deg summit ridge 50 m of altitude is
  // 137 m of ground, so the "snow line" became a 137 m wide white wash with no
  // edge anywhere on it. 22 m of altitude is ~60 m of ground on the same ridge
  // and ~9 m on a 70 deg flank, which is the range real snow edges occupy.
  float hRel = snowElevM - uSnowLine + lineShift;
  // Asymmetric on purpose: -14..9 puts the half-cover point 14 m below the nominal
  // line, so a summit that only just clears it still carries a real field instead
  // of a one-pixel rim.
  float snowAlt = smoothstep(-14.0, 9.0, hRel);
  // Snow lies on anything up to ~30 deg. 0.26..0.58 was written for a vertical
  // tuff face and left the entire visible massif bare, because the summit here is
  // a rounded 20-25 deg ridge, not a wall.
  float snowHold = smoothstep(0.12, 0.46, Nmacro.y) * (1.0 - 0.55 * rock);
  // Wind scour. Any crest the wind can reach is stripped back to rock, and on
  // this summit that is exactly where the cover is deepest in the old version -
  // curv is positive on a shoulder and negative in a hollow, so this takes the
  // snow off the ribs and leaves it in the folds.
  snowHold *= 1.0 - 0.32 * smoothstep(0.015, 0.075, curv);

  // Rock breakthrough. Thin cover over a rib shows the stone underneath, and that
  // is what stops a snowfield reading as a cut-out white shape. The old mottle
  // only reached 0.58 at 55 m, which at any distance is inside one pixel of the
  // mean and averaged away; it did nothing. This one goes to 0.30 at 40 m and is
  // then pushed through a hard curve below, so it survives minification as
  // visible grey holes rather than as a slightly uneven white.
  // Named snowPatch, not patch: patch is a reserved word in GLSL ES (tessellation)
  // and using it fails the whole terrain material with a syntax error.
  float snowPatch = smoothstep(0.28, 0.66, fbm3(xz * vec2(25.0, 21.0) + 12.9));
  snow = saturate(snowAlt * snowHold * uSnowAmount);
  snow *= mix(0.48, 1.0, snowPatch);
  // Crispening. A product of smooth fields is still a smooth field; this is what
  // gives the cover an edge and breaks it into separate patches instead of one
  // connected wash.
  //
  // The floor matters more than the edge. At 0.10 every place where snowAlt and
  // snowHold merely overlapped survived as a 2-5 m island, and a slope covered in
  // those reads as a pale halftone screen from 150 m - the "网点" report. Snow
  // that thin is unstable anyway: wind and sun strip an isolated blob on a 30
  // degree face within a season, while the drifts in the folds stay. Starting the
  // ramp at 0.26 deletes the islands and keeps the connected cover.
  snow = smoothstep(0.26, 0.62, snow);
  vec3 snowCol = uSnowColor * mix(0.86, 1.02, grainFine);
  // Never full replacement: a real cap still has every crack and rib showing
  // through it as a grey seam.
  albedo = mix(albedo, snowCol, snow * 0.84);
  }

  // ---- debug tap. 40 = layer weights (R moss, G snow, B rock), 41 = slope
  // metrics (R grade, G rockPatch, B massifRock), 42 = raw albedo.
  #ifdef DEBUG_VIEWS
if (uDebugView > 39.5 && uDebugView < 42.5) {
    if (uDebugView < 40.5) return vec3(moss, snow, rock);
    if (uDebugView < 41.5) return vec3(grade * 0.5, rockPatch, massifRock);
    return albedo * 6.0;
  }
#endif
  // 43 = shading normal, 44 = height ramp. Together they separate "the surface
  // really has these folds" from "something in the material is painting them".
  #ifdef DEBUG_VIEWS
if (uDebugView > 42.5 && uDebugView < 44.5) {
    if (uDebugView < 43.5) return N * 0.5 + 0.5;
    return vec3(hAbove / 0.28);
  }
#endif
  float ao = saturate(0.62 + curv * 1.35);
  ao *= ao;
  ao = mix(0.58, 1.0, ao);
  vec3 ambient = skyAmb * (0.55 + 0.45 * saturate(N.y))
               * (0.45 + 1.10 * atmoAmbientLevel(uSunElevation)) * ao
               + vec3(0.0015, 0.0022, 0.0040) * ao;

  vec3 col = albedo * (sun + ambient * 0.85 * shadowSky(sunVis));

  // broad, roughness-driven sky sheen on wet sand (never a clipped white blob).
  // On black volcanic sand the albedo difference between dry and wet is tiny, so
  // this sheen is the ONLY thing that tells the eye where the water reached. It
  // is therefore what carries the trace of the retreating swash.
  //
  // Wet sand on a black beach is a DARK MIRROR, not a dark stain: the albedo
  // drops because water fills the pores, but the specular lobe takes over, and
  // under an overcast - where the sky is one huge bright dome - the reflection at
  // grazing angles is many times brighter than the dry sand. That is the real
  // look of a retreating swash: a glossy dark ribbon behind the water's edge.
  // Wet sand is a dark mirror, but a wet *sheen* on basalt is not a second sky:
  // at 2.10 the intertidal band read as polished chrome - brighter than the water
  // beside it and detached from the sand's own tone. 0.85 keeps the grazing
  // highlight that marks where the water reached, without the plastic gloss.
  float sheen = 0.85 * pow(wetMask, 1.35) * (1.0 - 0.55 * uWetRoughness);
  col += skyReflection(N, V, wetMask, uWetRoughness) * sheen * sheenScale;

  return col;
}
#endif

// ---------------------------------------------------------------- caustics
/**
 * Refracted caustics. Two Worley cell networks (the texture's R/G) are sampled
 * through an animated, two-scale domain warp, so the pattern shimmers instead of
 * sliding like a decal. The red/blue taps are offset along the warp direction:
 * water disperses, so the cells must fringe cyan/magenta at their edges.
 */
vec3 causticPattern(vec2 xz) {
  float t = uTime;
  vec2 w = vec2(vnoise(xz * 26.0 + vec2(t * 0.05, 0.0)),
                vnoise(xz * 26.0 + vec2(0.0, t * 0.04) + 37.0)) - 0.5;
  vec2 w2 = vec2(vnoise(xz * 83.0 - vec2(t * 0.09, 0.0)),
                 vnoise(xz * 83.0 + vec2(0.0, t * 0.07) + 11.0)) - 0.5;
  vec2 uv = xz * 170.0 + w * 0.38 + w2 * 0.09;
  vec2 drift = vec2(t * 0.013, t * 0.009);

  float rr = texture(uCausticTex, uv + drift).r;
  float other = texture(uCausticTex, uv * 1.23 - drift.yx + 0.31).g;
  float patchMask = texture(uCausticTex, uv * 0.23 + 0.17).b;
  float gain = 0.30 + 1.00 * patchMask;
  float layered = min(rr, other) * gain;

  // chromatic dispersion along the local warp direction. Green uses the same
  // network as red/blue; using the other layer here would tint every cell.
  vec2 dir = normalize(w + w2 + vec2(1e-4, 0.0));
  float ab = 0.006;
  float cr = texture(uCausticTex, uv + drift + dir * ab).r;
  float cb = texture(uCausticTex, uv + drift - dir * ab).r;
  vec3 chromatic = vec3(cr, rr, cb) * gain;
  return mix(vec3(layered), chromatic, 0.40);
}

// ---------------------------------------------------------------- foam field
/**
 * Near-field foam density from the baked photographic foam map (ambientCG
 * Foam001, CC0). Three rotated/scaled taps with a spatially varying rotation and
 * a noise blend: one 5-6 m tile would otherwise be obvious as wallpaper at this
 * distance. The texture carries the real bubble lace; the procedural fields
 * only decide where foam exists.
 */
float foamAsset(vec2 xz, float t) {
  vec2 p = xz * 90.0 * uFoamScale;
  vec2 drift = vec2(t * uFoamSpeed * 0.0045, t * uFoamSpeed * 0.0021);
  float a0 = (vnoise(xz * 5.0 + 1.0) - 0.5) * 6.2831853;
  float a1 = (vnoise(xz * 8.0 + 7.0) - 0.5) * 6.2831853;
  float a2 = (vnoise(xz * 6.0 + 21.0) - 0.5) * 6.2831853;
  mat2 R0 = mat2(cos(a0), -sin(a0), sin(a0), cos(a0));
  mat2 R1 = mat2(cos(a1), -sin(a1), sin(a1), cos(a1));
  mat2 R2 = mat2(cos(a2), -sin(a2), sin(a2), cos(a2));
  vec2 uv0 = R0 * (p - 0.5) + 0.5 + vec2(0.137, 0.719) + drift * 0.35;
  vec2 uv1 = R1 * (p * 1.63 - 0.5) + 0.5 + vec2(0.411, 0.231) + drift * 0.55;
  vec2 uv2 = R2 * (p * 0.57 - 0.5) + 0.5 + vec2(0.673, 0.371) - drift * 0.25;
  float f0 = texture(uFoamTex, uv0).r;
  float f1 = texture(uFoamTex, uv1).r;
  float f2 = texture(uFoamTex, uv2).r;
  float w0 = 0.45 + 0.35 * vnoise(xz * 3.0 + 13.0);
  float w1 = 0.35 + 0.35 * vnoise(xz * 5.0 + 29.0);
  float w2 = 0.20 + 0.35 * vnoise(xz * 7.0 + 41.0);
  return (f0 * w0 + f1 * w1 + f2 * w2) / (w0 + w1 + w2);
}

/**
 * Bubble raft for foam that is already spent. A broken wave leaves a milky patch
 * of small round bubbles, not the torn lace of the still-breaking face, so this
 * samples a separate Voronoi bubble bake at a much finer scale (2 m tile) with
 * the same randomized tiling trick.
 */
float bubbleAsset(vec2 xz, float t) {
  vec2 p = xz * 240.0 * uFoamScale;
  vec2 drift = vec2(t * uFoamSpeed * 0.0030, t * uFoamSpeed * 0.0014);
  float a0 = (vnoise(xz * 9.0 + 3.0) - 0.5) * 6.2831853;
  float a1 = (vnoise(xz * 13.0 + 17.0) - 0.5) * 6.2831853;
  mat2 R0 = mat2(cos(a0), -sin(a0), sin(a0), cos(a0));
  mat2 R1 = mat2(cos(a1), -sin(a1), sin(a1), cos(a1));
  vec2 uv0 = R0 * (p - 0.5) + 0.5 + drift;
  vec2 uv1 = R1 * (p * 1.71 - 0.5) + 0.5 + vec2(0.317, 0.619) - drift * 0.6;
  float b0 = texture(uBubbleTex, uv0).r;
  float b1 = texture(uBubbleTex, uv1).r;
  float cluster = texture(uBubbleTex, uv0 * 0.37 + 0.2).g;
  float blend = 0.35 + 0.35 * vnoise(xz * 11.0 + 5.0);
  return mix(b0, b1, blend) * (0.55 + 0.45 * cluster);
}

/**
 * Foam lace for the surf zone, sampled in SURF coordinates (along-shore x
 * offshore distance) and advected with the bore. That is what makes the lace
 * ride with the water: the previous version sampled world space, so the foam
 * stood still while the waterline moved through it.
 *
 * Ridged noise gives connected filaments with torn edges; two more octaves and a
 * large-scale hole field break it into patches at three different scales.
 */
float surfLace(vec2 xz, vec2 materialXZ, float scaleMul) {
  float scale = clamp(uFoamScale, 0.05, 4.0);
  // Isotropic metres in a frame carried by the bore. No cross-shore rescaling
  // at the mean waterline: that old 0.70/0.85 ratio jump visibly stretched the
  // foam as it crossed from sea to sand.
  vec2 q = materialXZ * 1000.0 * (0.55 * scale * scaleMul);
  q.y += uTime * uFoamSpeed * 0.18;
  float n1 = vnoise(q);
  float n2 = vnoise(q * 2.7 + 11.0);
  float n3 = vnoise(q * 7.1 + 23.0);
  float ridge = 1.0 - abs(2.0 * (n1 * 0.52 + n2 * 0.31 + n3 * 0.17) - 1.0);
  float cov = clamp(uFoamCoverage, 0.05, 0.95);
  float lace = smoothstep(mix(0.30, 0.72, cov), mix(0.64, 0.96, cov), ridge);
  float holes = smoothstep(0.18, 0.62, vnoise(q * 0.33 + 5.0));
  return lace * mix(0.12, 1.0, holes);
}

/**
 * Water-surface foam, driven entirely by the bore model: the broken front, the
 * wake it leaves, the lacy edge of the sheet on the sand, and the foam that
 * outlives the sheet there. Offshore whitecaps are a separate, sparse source
 * gated on the crest.
 *
 * Every band here is a function of the CURRENT phase, so the whitewater is
 * where the water is, when it is there.
 */
/**
 * 'footM' is the local pixel footprint in metres, passed in by the caller
 * because this chunk is shared with the vertex stage where fwidth() does not
 * exist. 0 means "no filtering".
 *
 * The foam is split into two bands because the two passes may draw different
 * ones. The SURF band (a broken front, its wake, offshore whitecaps) belongs to
 * the water surface and is drawn by the water pass only: if the terrain pass
 * drew it too it would paint the deep seabed white through the transparent
 * water. The SWASH band (the rim of the tongue, the lace left in the rills)
 * belongs to the sheet and the sand it has drained onto, and the terrain pass
 * needs it on the SAND, where the sheet no longer is.
 */
float waterFoam(vec2 xz, vec2 xzT, float crest, float breaker, float footM) {
  if (uFoamAmount <= 0.001) return 0.0;
  float a = borePhase(xz);
  float sOffM = offshoreDistance(xz) * 1000.0;
  float inlandM = shoreDistance(xz) * 1000.0;
  float sFm = boreFront(xz, a) * 1000.0;
  vec4 SW = swashState(xz);
  float reachM = SW.x;
  float ds = sOffM - sFm;

  // One advected, isotropic material frame for BOTH the sea and sand passes.
  // Before run-up its origin is the offshore bore front; during run-up it is
  // the swash tip. The lace therefore travels with the water instead of being
  // revealed by a moving strip mask while sliding at an unrelated speed.
  float frontCrossM = mix(-sFm, reachM, smoothstep(0.58, 0.68, a));
  float advectedCrossM = inlandM - frontCrossM;
  vec2 surfXZ = vec2(advectedCrossM, xz.y * 1000.0) * 0.001;
  float surfMaterial = 1.0 - smoothstep(uSurfWidth * 1100.0, uSurfWidth * 2400.0, sOffM);
  vec2 materialXZ = mix(xzT, surfXZ, surfMaterial);

  // Along-shore rupture is essential: a one-dimensional cross-shore Gaussian
  // otherwise reads as a white ruler line no matter how detailed the map is.
  // The second factor is a 2D patch field: without it the rupture is a function
  // of z alone, so the whitewater is banded into cross-shore lanes that never
  // break up along the direction the bore actually travels.
  float rupturePatch = mix(0.50, 1.0, vnoise(xz * 40.0 + 3.0));
  float rupture = mix(0.16, 1.0, smoothstep(0.30, 0.70,
    fbm3(vec2(xz.y * 175.0, 7.3)))) * rupturePatch;
  float ruptureWake = mix(0.10, 1.0, smoothstep(0.25, 0.72,
    fbm3(vec2(xz.y * 92.0 + 13.0, 2.1)))) * mix(0.45, 1.0, vnoise(xz * 26.0 + 17.0));

  float brk = boreBreaking(a);
  // Width of the churning mass, not of a hairline. The front used to be 1.25 m
  // wide and the wake died inside 8 m, so a bore with mask 1.0 still covered only
  // a couple of pixels of water: the surf zone read as smooth sheet with a thin
  // white thread in it. A broken wave stirs a band several metres deep and drags a
  // foam field tens of metres behind it.
  float wFront = 2.2 + 7.5 * a;
  float front = exp(-(ds * ds) / (wFront * wFront)) * brk * rupture;
  // The bore travels SHORE-ward, so ds = sOffM - sFm is negative at every point it
  // has already passed over: that water, between the front and the sand, is the
  // wake. The old test was step(0.0, ds), which painted the wake on the seaward
  // side - a white band lying AHEAD of the wave instead of dragged behind it, and
  // nothing at all on the sheet the bore had just covered. That inversion is why
  // the surf never read as one event moving in one direction.
  float wake = exp(-max(-ds, 0.0) / (7.0 + 24.0 * a)) * step(ds, 0.0)
             * brk * ruptureWake * 0.85;

  // ---- swash rim. Thin, ragged, and advected: this is the foam-charged lip of
  // the tongue, not a painted band. It arrives and leaves WITH the water because
  // it is a function of the same swashState() the sheet edge is. The old form was
  // a Gaussian of near-constant width following a line that barely moved - which
  // is precisely the white ruler the eye picks out first at any distance.
  float edgeD = inlandM - reachM;
  float lipW = 0.24 + 0.26 * vnoise(vec2(xz.y * 240.0, a * 3.0 + 7.0));
  // Keep the lip at least a pixel wide instead of letting it alias out. As the
  // footprint grows the lip widens and fades, which is what keeps the waterline a
  // line at 300 m instead of a dotted seam.
  float lipAA = 1.0 / (1.0 + footM * 2.2);
  lipW = max(lipW, footM * 0.90);
  // The rim sits just INSIDE the water, so the foam is on the sheet and the edge
  // reads as a soft bright lip rather than as a cut. It is the strongest single
  // cue that the water is MOVING: the lace arrives and leaves with the tongue.
  float rim = exp(-pow((edgeD + lipW * 0.30) / (lipW * 0.85), 2.0));
  float edge = rim * smoothstep(lipW * 1.5, lipW * 0.15, edgeD)
             * mix(0.35, 1.0, rupture) * lipAA * 1.35;

  // ---- residual foam. The water that has already gone leaves its bubbles
  // behind, and they survive only in the RILLS, because that is where the water
  // actually went. A uniform band of lace across the drained sand is not what a
  // beach looks like: the foam collects in the channels and dries out from the
  // bars between them.
  float resid = 0.0;
  if (SW.y > 0.05) {
    float ageM = max(SW.y - inlandM, 0.0);        // metres behind the drying edge
    float life = 1.0 - smoothstep(0.0, max(uFoamLinger * uWetRecovery, 0.30), ageM);
    float rill = swashRillFoam(xz) * (1.0 - smoothstep(0.55, 2.30, footM));
    // Channels only, same as swashFoam(): no second line at the drying edge.
    resid = life * rill * swashRillBand(inlandM, reachM, SW.y) * 0.55;
  }

  // Sparse cold-water whitecaps plus actual shoaling breakers. vBreak is no
  // longer a debug-only field and the crest-foam control now drives the result.
  //
  // The threshold is displaced by a 25-40 m noise field. A whitecap is a patch
  // that starts, spreads and dissolves; gating the crest height alone cuts a
  // crisp line along the ridge and the whitewater reads as a dotted seam.
  float gust = windGust(xz, uTime);
  float capGate = vnoise(xz * 12.0 + vec2(uTime * 0.03, 0.0)) * 0.62
                + vnoise(xz * 5.0 + 5.1) * 0.38;
  // Footprint gate. A whitecap is a few metres across; once a pixel spans that,
  // the patch is sub-pixel and the only thing left to see is aliasing - which
  // shows up as hard white rectangles scattered along the horizon.
  float whitecap = smoothstep(0.54, 0.86, crest + (capGate - 0.5) * 0.24)
                 * smoothstep(10.0, 32.0, sOffM)
                 * mix(0.08, 0.50, gust) * mix(0.45, 1.0, capGate)
                 * (0.55 + 0.45 * smoothstep(0.08, 0.65, breaker))
                 * (1.0 - smoothstep(0.30, 1.10, footM))
                 * uFoamCrest;

  float mask = max(max(front, wake), max(edge, resid * 0.80));
  mask = max(mask, whitecap);
  if (mask <= 0.001) return 0.0;

  float lace = surfLace(xz, materialXZ, 1.0);
  float fine = foamAsset(materialXZ, 0.0);
  // The mask says WHERE the whitewater is; the two textures only decide how open
  // it is. The old form multiplied them together with (0.10 + 0.90 * lace) and
  // (0.32 + 0.68 * fine), so a bore with mask 1.0 at the default 0.46 coverage
  // came out at about 0.13 opacity: the surf read as smooth grey water with a
  // single white hairline at the swash tip, which is exactly what a breaking
  // wave must not look like. Anchor the open terms well above zero and let the
  // mask, not the texture, carry the strength.
  float open = mix(0.42, 1.0, lace) * mix(0.66, 1.0, fine);
  float foam = saturate(mask * uFoamAmount * 1.10) * open;
  foam *= mix(1.0, 0.82 + 0.34 * bubbleAsset(materialXZ, 0.0), 0.35);
  return saturate(foam);
}

/**
 * The swash band of the foam, on its own: the rim of the tongue and the lace the
 * draining water left in the rills.
 *
 * The terrain pass uses this one. It has to be separate because the residual
 * foam lies on sand the water has ALREADY left - it is outside the sheet, so
 * gating it on the sheet mask threw it away exactly when the retreat started,
 * and the beach left no trace of the wave that had just gone.
 */
float swashFoam(vec2 xz, float footM) {
  if (uFoamAmount <= 0.001) return 0.0;
  float a = borePhase(xz);
  float inlandM = shoreDistance(xz) * 1000.0;
  vec4 SW = swashState(xz);
  float reachM = SW.x;
  // The residual lace outlives the water; the rim follows the edge wherever it is
  // - including seaward of the still-water line, which is where the tip spends
  // the back half of the cycle now that the excursion is signed. The old gate
  // (reach > 0) therefore has to go: it switched the whole rim off exactly while
  // the water was draining, so the foam blinked out instead of retreating.
  if (SW.y <= 0.02) return 0.0;

  float edgeD = inlandM - reachM;
  float lipW = 0.24 + 0.26 * vnoise(vec2(xz.y * 240.0, a * 3.0 + 7.0));
  float lipAA = 1.0 / (1.0 + footM * 2.2);
  lipW = max(lipW, footM * 0.90);
  float rupturePatch = mix(0.50, 1.0, vnoise(xz * 40.0 + 3.0));
  float rupture = mix(0.16, 1.0, smoothstep(0.30, 0.70,
    fbm3(vec2(xz.y * 175.0, 7.3)))) * rupturePatch;
  float rim = exp(-pow((edgeD + lipW * 0.30) / (lipW * 0.85), 2.0));
  float edge = rim * smoothstep(lipW * 1.5, lipW * 0.15, edgeD)
             * mix(0.35, 1.0, rupture) * lipAA * 1.35;

  float resid = 0.0;
  if (inlandM > 0.0) {
    float ageM = max(SW.y - inlandM, 0.0);
    float life = 1.0 - smoothstep(0.0, max(uFoamLinger * uWetRecovery, 0.30), ageM);
    float rill = swashRillFoam(xz) * (1.0 - smoothstep(0.55, 2.30, footM));
    // Channels only. A separate "strand" along the drying edge was tried and is
    // wrong: the drying edge is metres behind the water between bores, so it drew
    // a SECOND foam line parallel to the waterline and the beach read as having
    // two shorelines. There is exactly one water edge - the rim above - and the
    // foam on the drained sand belongs in the channels the water drained through.
    resid = life * rill * swashRillBand(inlandM, reachM, SW.y) * 0.55;
  }

  float mask = max(edge, resid);
  if (mask <= 0.001) return 0.0;

  // Same advected frame as the surf band, so the lace is continuous where the
  // sheet hands over to the sand.
  float frontCrossM = mix(-boreFront(xz, a) * 1000.0, reachM, smoothstep(0.58, 0.68, a));
  vec2 surfXZ = vec2((inlandM - frontCrossM), xz.y * 1000.0) * 0.001;
  // The rim is a thin, torn lace, not a patch of foam blanket. It is sampled at
  // 2.4x the surf scale so the filaments break up at 20-40 cm - the size the eye
  // reads as "a moving edge". At the surf scale the same texture gave metre-wide
  // smears that looked like spilled paint.
  float lace = surfLace(xz, surfXZ, 2.4);
  float fine = foamAsset(surfXZ * 2.4, 0.0);
  // Anchor the open terms lower than they were: the rim is a thin sheet of lace,
  // and at 0.55..1.0 the two "open" factors never got below ~0.4, so a saturated
  // mask came out as one flat white plate with no texture left in it.
  float open = mix(0.34, 1.0, lace) * mix(0.58, 1.0, fine);
  float foam = saturate(mask * uFoamAmount * 1.10) * open;
  foam *= mix(1.0, 0.82 + 0.34 * bubbleAsset(surfXZ * 2.4, 0.0), 0.35);
  return saturate(foam);
}

// ---------------------------------------------------------------- water optics
vec3 waterPalette(float depth) {
  float t1 = smoothstep(0.0, max(uShallowDepth, 0.0002), depth);
  float t2 = smoothstep(max(uShallowDepth, 0.0002), max(uDeepDepth, uShallowDepth + 0.001), depth);
  vec3 c = mix(uShallowColor, uMidColor, t1);
  return mix(c, uDeepColor, t2);
}

vec3 sunSpecular(vec3 N, vec3 V, float roughness, float strength) {
  vec3 H = normalize(uSunDir + V);
  float ndh = saturate(dot(N, H));
  float ndl = saturate(dot(N, uSunDir));
  float ndv = saturate(dot(N, V));
  float a = max(roughness * roughness, 1e-4);
  float dd = ndh * ndh * (a - 1.0) + 1.0;
  float D = a / (PI * dd * dd);
  float F = 0.02 + 0.98 * pow(1.0 - saturate(dot(H, V)), 5.0);
  float spec = D * F * ndl / max(4.0 * ndv, 1e-3);
  return uSunColor * uSunIntensity * min(spec * strength, 2.5);
}
`;