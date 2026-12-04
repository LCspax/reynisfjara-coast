import * as THREE from "three";

/**
 * Shared atmosphere model.
 *
 * The sky used to be three hand-picked colour triples (night / dusk / day) mixed
 * by smoothstep on the solar elevation. That reads acceptably at noon and at
 * midnight but it is wrong everywhere in between: it cannot produce a blue hour,
 * it cannot redden the sun at a different rate from the sky, and the horizon and
 * the zenith go through the same ramp, which is why sunsets looked like a
 * vertical gradient rather than a directional sky.
 *
 * This version is built on the two quantities that actually drive sky colour:
 *
 *   - AIR MASS along a ray (Kasten-Young), which says how much atmosphere the
 *     light has travelled through;
 *   - OPTICAL DEPTH, split into a Rayleigh term that scales as 1/lambda^4 (so it
 *     is ~5x stronger in blue than in red) and a grey Mie term for haze.
 *
 * Everything else - the blue dome, the red horizon, the twilight glow, the belt
 * of Venus, the earth shadow, the star extinction - falls out of those two. The
 * result is continuous in solar elevation by construction instead of by tuning,
 * and it is the same function the water and the sand reflect, so the sea can
 * never disagree with the sky above it.
 *
 * Colours are linear HDR; exposure/ACES/sRGB happen at the end of each host pass.
 *
 * The chunk expects the host shader to have declared, before it:
 *   uniform vec3  uSunDir;
 *   uniform vec3  uSunColor;
 *   uniform float uSunIntensity;
 * and to have included the matching uniforms from `createAtmosphereUniforms()`.
 */
export const ATMOSPHERE_GLSL = /* glsl */ `
uniform float uSunElevation;      // degrees, may be below the horizon
uniform vec3  uMoonDir;           // unit vector toward the moon
uniform float uMoonLight;         // 0..1, phase-weighted moonlight
uniform float uMoonAngularRadius; // apparent radius of the lunar disc, radians
uniform vec3  uGalNorth;          // galactic north pole, scene coordinates
uniform vec3  uGalCenter;         // galactic centre, scene coordinates
uniform float uMilkyWay;          // 0..1 artist weight for the galactic band
uniform float uFogDensity;        // extinction at sea level, 1/km
uniform float uFogScaleHeight;    // fog scale height, km
uniform float uFogMaxDistance;    // ray cap for the fog integral, km
uniform float uFogSunScatter;     // forward scattering gain
uniform float uFogGroundScale;    // extra fog multiplier for terrain/water
uniform float uUnderwater;        // 0 = eye in air, 1 = eye below the sea surface
uniform float uUnderwaterDensity; // water extinction, 1/km
uniform vec3  uUnderwaterTint;    // linear in-scatter colour of the water column

float atmoSat(float v) { return clamp(v, 0.0, 1.0); }

// ---------------------------------------------------------------- air mass
// Kasten & Young (1989). Relative air mass at sea level as a function of the
// apparent altitude in degrees. Unlike 1/sin(alt) it stays finite at the horizon,
// which is the whole reason the last degree of a sunset can be rendered at all.
float atmoAirMass(float altDeg) {
  float a = max(altDeg, -1.5);
  return 1.0 / (sin(radians(a)) + 0.50572 * pow(a + 6.07995, -1.6364));
}

float atmoAirMassY(float y) {
  return atmoAirMass(degrees(asin(clamp(y, -1.0, 1.0))));
}

// Zenith optical depth per channel (680 / 550 / 440 nm). Blue is ~5x red, which
// is the single number that makes the sky blue and the sunset red.
const vec3 ATMO_RAYLEIGH = vec3(0.0520, 0.1140, 0.2580);
const float ATMO_MIE = 0.0165;

vec3 atmoSunTransmittance(float e) {
  return exp(-(ATMO_RAYLEIGH + ATMO_MIE) * atmoAirMass(e));
}

// 1 near the horizon (sunset/sunrise), 0 in full day and deep night.
float atmoSunset(float e) {
  float x = (e + 1.0) / 10.0;
  return exp(-x * x);
}
float atmoNight(float e) { return 1.0 - smoothstep(-14.0, -3.0, e); }

// ---------------------------------------------------------------- haze
// Standalone haze palette. Defined before atmoSky uses it, and kept separate
// because the fog is a ground-level quantity: it does not darken with the zenith
// air mass, it follows the horizon.
vec3 atmoHaze(float e) {
  float lit = smoothstep(-18.0, -1.5, e);
  vec3 night = vec3(0.0028, 0.0040, 0.0085);
  vec3 dusk  = vec3(0.0620, 0.0420, 0.0480);
  vec3 warm  = vec3(0.2100, 0.1050, 0.0480);
  vec3 day   = vec3(0.1500, 0.1750, 0.2250);
  vec3 c = mix(night, dusk, smoothstep(-18.0, -6.0, e));
  c = mix(c, warm, smoothstep(-7.0, -0.5, e));
  c = mix(c, day, smoothstep(0.0, 14.0, e));
  return c * mix(0.55, 1.0, lit);
}

// ---------------------------------------------------------------- milky way
// Tilted band around the galactic plane. 'b' is the galactic latitude of a
// direction, so the band is a great circle by construction and does not depend on
// where the camera happens to look.
float atmoHash31(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float atmoNoise3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(atmoHash31(i + vec3(0.0, 0.0, 0.0)), atmoHash31(i + vec3(1.0, 0.0, 0.0)), f.x),
        mix(atmoHash31(i + vec3(0.0, 1.0, 0.0)), atmoHash31(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
    mix(mix(atmoHash31(i + vec3(0.0, 0.0, 1.0)), atmoHash31(i + vec3(1.0, 0.0, 1.0)), f.x),
        mix(atmoHash31(i + vec3(0.0, 1.0, 1.0)), atmoHash31(i + vec3(1.0, 1.0, 1.0)), f.x), f.y),
    f.z);
}

float atmoFbm3(vec3 p) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < 3; i++) {
    s += atmoNoise3(p) * a;
    p = p * 2.07 + vec3(7.1, 3.7, 11.9);
    a *= 0.5;
  }
  return s / 0.875;
}

vec3 atmoMilkyWay(vec3 dir) {
  float b = asin(clamp(dot(dir, uGalNorth), -1.0, 1.0));
  float toCentre = dot(dir, uGalCenter) * 0.5 + 0.5;

  // Warp the galactic frame before evaluating dust. A single low-frequency band
  // is what made the old sky look like a blurred photograph; these independent
  // angular scales remain procedural at every zoom level and form branching
  // lanes instead of magnification blur.
  vec3 warp = vec3(
    atmoNoise3(dir * 9.0 + 2.7),
    atmoNoise3(dir * 11.0 + 8.1),
    atmoNoise3(dir * 7.0 + 17.3)) - 0.5;
  vec3 q = normalize(dir + warp * 0.045);
  float width = mix(0.048, 0.130, toCentre) + 0.010 * atmoNoise3(q * 8.0);
  float band = exp(-pow(b / width, 2.0));

  // Filaments, not clouds: a three-octave field at higher angular frequency,
  // eroded by a narrow rift. The old single-octave version produced the large
  // grey blobs that read as an out-of-focus photograph.
  float dustA = atmoFbm3(q * 24.0 + 3.1);
  float filament = atmoFbm3(q * 71.0 + 11.7);
  float lanes = 1.0 - smoothstep(0.34, 0.66, dustA * 0.66 + filament * 0.34) * 0.82;
  float rift = exp(-pow((b + 0.014 + (dustA - 0.5) * 0.055) / 0.015, 2.0));
  lanes *= 1.0 - rift * 0.62 * toCentre;

  // Unresolved star clouds. Smooth fbm alone always looks like a photographed
  // cloud; three fixed angular cell scales provide the granular sparkle that
  // makes the band read as millions of stars at this resolution.
  float dustStars = atmoHash31(floor(q * 205.0)) * 0.46
                  + atmoHash31(floor(q * 480.0) + 3.7) * 0.34
                  + atmoHash31(floor(q * 960.0) + 9.1) * 0.20;
  float sparkle = smoothstep(0.57, 0.82, dustStars);
  float grain = 0.58 + 0.30 * atmoFbm3(q * 210.0 + 7.3) + 0.42 * sparkle;
  float gain = band * lanes * grain * mix(0.34, 1.25, toCentre);
  // Surface brightness, not an emissive backdrop: the galactic band is only a
  // few magnitudes brighter than the airglow, so it must sit just above black.
  // Only the diffuse floor now: the resolved star clouds are real points in
  // StarField, so this must stay faint enough not to turn into grey fog behind
  // them.
  return vec3(0.032, 0.039, 0.055) * gain * uMilkyWay;
}

// ---------------------------------------------------------------- sky
// Analytic sky radiance without the sun or moon disc. Used by the sky pass and by
// the water/sand reflection + aerial perspective, so they cannot drift apart.
vec3 atmoSky(vec3 dir, float e) {
  float mu = clamp(dot(dir, uSunDir), -1.0, 1.0);

  // Optical depth along the view ray.
  //
  // The clamp is doing real work, not just guarding a division. Physically the
  // horizon has an air mass of ~38, but at that value (1 - Tv) saturates and the
  // dome comes out with a horizon seven times brighter than the zenith instead of
  // the roughly two to three times a real overcast sky shows - which is exactly
  // the "blown white band at the waterline" look. Capping the view ray at 3.4
  // keeps the horizon-to-zenith luminance ratio physical while still letting the
  // sun's own path (atmoSunTransmittance) run to the full 38, so the disc can be
  // deep red while the sky above it stays legible.
  float mView = clamp(atmoAirMassY(dir.y), 1.0, 3.4);
  vec3 Tv = exp(-ATMO_RAYLEIGH * mView);
  vec3 Ts = atmoSunTransmittance(e);

  // How much of this ray is still inside sunlight. Twilight is exactly this:
  // the ground is dark, the upper atmosphere is not.
  float lit = smoothstep(-18.0, -1.5, e);
  float day = smoothstep(-2.0, 9.0, e);

  // Single scattering into the view. Blue-heavy because 1 - Tv is blue-heavy;
  // tinted by the sun's own transmittance so a low sun scatters orange. The gain
  // sets the absolute level of the dome: at 1.35 the overcast noon zenith lands
  // near 0.2 linear, which is what the sea and sand grading was tuned against.
  float phase = 0.75 * (1.0 + mu * mu);
  vec3 single = (1.0 - Tv) * Ts * phase * 1.35;

  // Multiple scattering / the diffuse floor of the whole dome. Without this the
  // shadow side of the sky is pitch black at sunset, which is the classic
  // "single scattering only" tell.
  vec3 ambient = (1.0 - Ts) * vec3(0.58, 0.64, 0.80) * 0.50;

  vec3 col = (single + ambient) * lit;

  // Night floor: airglow plus zodiacal light. Never pure black, or the stars and
  // the sea disappear into each other.
  col += vec3(0.0022, 0.0034, 0.0072) * (1.0 - lit);

  // Wide solar aureole. The disc itself is drawn by the sky pass.
  col += Ts * pow(max(mu, 0.0), 9.0) * 0.32 * day;

  // ---- belt of Venus / earth shadow.
  // Both live on the ANTI-solar side of the sky and only while the sun sits just
  // below the horizon, which is why the sky opposite a sunset goes pink above a
  // dark blue band. This is a directional effect; the old elevation palette could
  // not express it at all.
  vec2 dxz = normalize(dir.xz + vec2(1e-5, 2e-5));
  vec2 sxz = normalize(uSunDir.xz + vec2(1e-5, 2e-5));
  float anti = clamp(-dot(dxz, sxz) * 0.5 + 0.5, 0.0, 1.0);
  float belt = exp(-pow((dir.y - 0.050) / 0.055, 2.0))
             * smoothstep(-11.0, -3.0, e) * (1.0 - smoothstep(-2.5, 1.5, e));
  col += vec3(0.105, 0.040, 0.052) * belt * anti * 1.7;

  float shadow = exp(-pow((dir.y - 0.010) / 0.034, 2.0)) * smoothstep(0.5, -7.5, e);
  col *= mix(1.0, 0.52, clamp(shadow, 0.0, 1.0) * anti);

  // ---- moon: a cool blue-grey dome, brightest around the moon itself.
  if (uMoonLight > 0.001) {
    float mm = clamp(dot(dir, uMoonDir), -1.0, 1.0);
    col += vec3(0.030, 0.038, 0.062) * uMoonLight
         * (0.35 + 0.85 * pow(max(mm, 0.0), 3.0))
         * (1.0 - day * 0.55);
  }

  // ---- milky way. Extinction near the horizon is handled by the same air mass
  // as everything else, so the band fades out into the haze instead of ending.
  if (uMilkyWay > 0.001) {
    float ext = exp(-0.30 * (atmoAirMassY(dir.y) - 1.0));
    col += atmoMilkyWay(dir) * uMilkyWay * ext * (1.0 - lit) * smoothstep(-0.06, 0.10, dir.y);
  }

  // Below the horizon the dome becomes the haze that the ground fog matches.
  col = mix(col, atmoHaze(e), 1.0 - smoothstep(-0.16, 0.015, dir.y));
  return col;
}

vec3 atmoZenith(float e)  { return atmoSky(vec3(0.0, 1.0, 0.0), e); }
vec3 atmoHorizon(float e) { return atmoSky(normalize(vec3(0.0, 0.035, 1.0)), e); }

// Sky colour used as ambient light for clouds and surfaces.
vec3 atmoAmbient(float e) {
  return mix(atmoHorizon(e), atmoZenith(e), 0.35) * 1.55;
}
float atmoAmbientLevel(float e) {
  vec3 h = atmoHorizon(e);
  return dot(h, vec3(0.2126, 0.7152, 0.0722));
}

// ---------------------------------------------------------------- height fog
// Analytic integral of a density profile D * exp(-y / H) along a ray. The whole
// point of doing it in closed form is that it is volumetric for free: the path
// through the layer gets long near the horizon and short towards the zenith.
float atmoFogDepth(vec3 camPos, vec3 dir, float dist) {
  float H = max(uFogScaleHeight, 1e-4);
  float d0 = uFogDensity * exp(-max(camPos.y, 0.0) / H);
  float a = dir.y / H;
  float integ = abs(a) < 1e-4 ? dist : (1.0 - exp(-a * dist)) / a;
  return d0 * integ;
}

vec3 atmoFogColor(vec3 dir, float e) {
  // The fog takes the colour of the sky it is seen against, at the horizon, which
  // is the whole reason distant hills and the sea end up the same shade.
  vec3 base = atmoSky(normalize(vec3(dir.x, 0.030, dir.z) + vec3(0.0, 0.0, 1e-5)), e);
  vec3 sun = uSunColor * uSunIntensity;
  // Sharp forward lobe: the haze must glow near the sun, not across half the sky.
  float phase = pow(max(dot(dir, uSunDir), 0.0), 12.0);
  return base + sun * phase * (0.30 + 1.05 * atmoSunset(e)) * uFogSunScatter;
}

vec3 atmoApplyFog(vec3 col, vec3 camPos, vec3 dir, float dist, float e, float boost) {
  if (uUnderwater > 0.5) return col;
  float tau = atmoFogDepth(camPos, dir, min(dist, uFogMaxDistance)) * boost;
  return mix(col, atmoFogColor(dir, e), 1.0 - exp(-tau));
}

// ---------------------------------------------------------------- underwater
// Wavelength-dependent extinction (red goes first) + a sun/sky lit in-scatter
// tint. 'dist' is the distance to whatever is being shaded; the sky pass passes
// a very large distance, which is what turns the dome into water colour.
vec3 atmoApplyUnderwater(vec3 col, vec3 camPos, vec3 dir, float dist, float e) {
  if (uUnderwater < 0.5) return col;
  float depth = max(-camPos.y, 0.0);
  float ambient = 0.12 + 0.88 * smoothstep(-8.0, 5.0, e);
  vec3 absorb = vec3(1.0, 0.42, 0.30) * uUnderwaterDensity;
  vec3 trans = exp(-absorb * dist);
  float up = atmoSat(dir.y);
  // Looking down the column is dark and saturated; looking up you see the
  // sunlit underside of the surface. This gives the fog a direction instead of
  // painting the whole dome one flat colour.
  vec3 deep = uUnderwaterTint * (0.20 + 0.55 * uSunIntensity) * ambient * 0.55;
  vec3 surface = uUnderwaterTint * (0.60 + 1.30 * uSunIntensity) * ambient
               + atmoAmbient(e) * 0.30 * ambient;
  vec3 lit = mix(deep, surface, pow(up, 2.2));
  lit *= 1.0 - 0.55 * smoothstep(0.0, 0.08, depth);
  return col * trans + lit * (1.0 - trans);
}
`;

export interface AtmosphereParams {
  /** Fog extinction at sea level, 1/km. */
  fogDensity: number;
  /** Height over which the fog density falls by 1/e, metres. */
  fogHeight: number;
  /** Cap on the fog ray length, km. */
  fogMaxDistance: number;
  /** Multiplier on the forward-scattered sun lobe inside the fog. */
  fogSunScatter: number;
  /** Extra fog on terrain/water compared with the sky. */
  fogGroundScale: number;
  /** Water extinction, 1/km. */
  underwaterDensity: number;
  /** Artist weight of the galactic band. */
  milkyWay: number;
}

export const defaultAtmosphereParams = (): AtmosphereParams => ({
  fogDensity: 0.30,
  fogHeight: 280,
  fogMaxDistance: 22,
  fogSunScatter: 0.42,
  fogGroundScale: 2.1,
  underwaterDensity: 12,
  milkyWay: 0.65,
});

// ---------------------------------------------------------------- CPU optics
// The same two numbers the shader uses, so the sun colour that drives the water,
// the sand and the cloud deck cannot disagree with the sky the sun sits in. These
// must stay in step with ATMO_RAYLEIGH / ATMO_MIE above.
const RAYLEIGH_RGB = [0.0520, 0.1140, 0.2580] as const;
const MIE_SCALAR = 0.0165;

/** Relative air mass at sea level (Kasten-Young), same form as atmoAirMass(). */
export function airMass(altDeg: number): number {
  const a = Math.max(altDeg, -1.5);
  return 1 / (Math.sin((a * Math.PI) / 180) + 0.50572 * Math.pow(a + 6.07995, -1.6364));
}

/**
 * Spectral transmittance of the whole atmosphere for a solar altitude.
 *
 * This is where a sunset's colour actually comes from: at 2 deg the blue is down
 * to 0.5% and the red still at 26%, so the beam is orange by a factor of fifty
 * without any artistic tint being applied. Writing it as a transmittance rather
 * than a hand-picked "warm colour" is why the disc and the lit cloud edges go
 * through the same sequence of hues as the sky does.
 */
export function sunTransmittance(altDeg: number, out: THREE.Color): THREE.Color {
  const m = airMass(altDeg);
  return out.setRGB(
    Math.exp(-(RAYLEIGH_RGB[0] + MIE_SCALAR) * m),
    Math.exp(-(RAYLEIGH_RGB[1] + MIE_SCALAR) * m),
    Math.exp(-(RAYLEIGH_RGB[2] + MIE_SCALAR) * m)
  );
}

/**
 * Build the atmosphere uniform objects. Share the returned object between every
 * material that includes ATMOSPHERE_GLSL: updating one IUniform updates them all.
 */
export function createAtmosphereUniforms(): Record<string, THREE.IUniform> {
  const p = defaultAtmosphereParams();
  return {
    uSunElevation: { value: 17 },
    uMoonDir: { value: new THREE.Vector3(0, 1, 0) },
    uMoonLight: { value: 0 },
    uMoonAngularRadius: { value: 0.0045 },
    uGalNorth: { value: new THREE.Vector3(0, 1, 0) },
    uGalCenter: { value: new THREE.Vector3(1, 0, 0) },
    uMilkyWay: { value: p.milkyWay },
    uFogDensity: { value: p.fogDensity },
    uFogScaleHeight: { value: p.fogHeight * 0.001 },
    uFogMaxDistance: { value: p.fogMaxDistance },
    uFogSunScatter: { value: p.fogSunScatter },
    uFogGroundScale: { value: p.fogGroundScale },
    uUnderwater: { value: 0 },
    uUnderwaterDensity: { value: p.underwaterDensity },
    uUnderwaterTint: { value: new THREE.Color(0.045, 0.31, 0.29) },
    // Pre-baked volumetric cloud sky (clouds/SkyCube.ts). Shared through this
    // object so every material that samples the sky for reflections picks it up
    // with a single assignment per frame - and so waterFar, which is a clone(),
    // is re-linked by the same loop that fixes the other atmosphere uniforms.
    uCloudSky: { value: null as THREE.Texture | null },
    uCloudSkyMix: { value: 1 },
  };
}
