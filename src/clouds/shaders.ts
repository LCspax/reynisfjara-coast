/**
 * GLSL for the volumetric cloud system.
 *
 * Coordinate convention: every geometric quantity is expressed in units of the
 * planet radius (R = 1). This keeps float32 precision usable even though the
 * cloud layer sits 1-3 km above a 6371 km sphere: we never subtract two huge
 * numbers. The host class divides scene-space values by the planet radius and
 * multiplies density by it, so callers keep working in their own units.
 */

import { ATMOSPHERE_GLSL } from "../atmosphere";

export const cloudVertexShader = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/**
 * Same fullscreen quad, but pushed to the far plane so it can be depth-tested
 * against the opaque scene. Used by the sky composite, which is drawn after the
 * terrain/rocks/grass so that covered pixels never run the sky shader at all.
 * The cloud passes keep the z = 0 version: they disable depth test entirely.
 */
export const skyVertexShader = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 1.0, 1.0);
}
`;

export const cloudFragmentShader = /* glsl */ `
precision highp float;

varying vec2 vUv;

uniform mat4  uInvViewProj;
uniform vec3  uCamPos;        // planet-normalised camera position
uniform vec3  uSunDir;
uniform vec3  uSunColor;
uniform float uSunIntensity;

uniform sampler3D uNoise;
uniform sampler2D uWeather;

uniform vec3  uWindOffset;    // planet-normalised drift, already time-integrated
uniform float uTime;

uniform float uCloudBottom;
uniform float uCloudTop;
uniform float uDensity;
uniform float uCoverage;
uniform float uNoiseScale;
uniform float uDetailScale;
uniform float uDetailStrength;
uniform float uWeatherScale;
uniform float uMaxDistance;
uniform float uExtinction;
uniform float uScatter;
uniform float uBottomSoftness;
uniform float uTopSoftness;
uniform float uSkyAmbient;

uniform int   uSteps;
uniform int   uLightSteps;
uniform float uFrame;

${ATMOSPHERE_GLSL}

const float PI = 3.14159265359;
const vec3  PLANET_CENTER = vec3(0.0, -1.0, 0.0);

#define MAX_STEPS 160
#define MAX_LIGHT_STEPS 10

float remap(float v, float lo, float hi, float nlo, float nhi) {
  return nlo + (v - lo) / max(hi - lo, 1e-6) * (nhi - nlo);
}
float saturate(float v) { return clamp(v, 0.0, 1.0); }

// Returns (tNear, tFar); tFar < 0 means miss.
vec2 intersectSphere(vec3 oc, vec3 rd, float r) {
  float b = dot(oc, rd);
  float c = dot(oc, oc) - r * r;
  float h = b * b - c;
  if (h < 0.0) return vec2(-1.0, -1.0);
  h = sqrt(h);
  return vec2(-b - h, -b + h);
}

float heightProfile(float h) {
  float a = smoothstep(0.0, max(uBottomSoftness, 1e-4), h);
  float b = 1.0 - smoothstep(min(uTopSoftness, 0.999), 1.0, h);
  return a * b;
}

// Nubis-style density: Perlin-Worley base eroded by high-frequency Worley.
float sampleDensity(vec3 p, bool withDetail) {
  float height = length(p - PLANET_CENTER);
  float h = (height - (1.0 + uCloudBottom)) / max(uCloudTop - uCloudBottom, 1e-7);
  if (h < 0.0 || h > 1.0) return 0.0;

  float profile = heightProfile(h);
  if (profile <= 0.0005) return 0.0;

  vec3 drift = uWindOffset;

  // 2D weather map drives where cloud clumps live at all
  vec2 wuv = (p.xz + drift.xz) * uWeatherScale;
  float weather = texture(uWeather, wuv).r;
  float coverage = saturate((weather - (1.0 - uCoverage)) / max(uCoverage, 1e-4));
  coverage = pow(coverage, 0.75);
  if (coverage <= 0.002) return 0.0;

  vec3 np = p - vec3(0.0, 1.0 + uCloudBottom, 0.0);
  vec3 nuv = (np + drift) * uNoiseScale;

  // One extra fetch does double duty: it domain-warps the volume (killing the
  // visible lattice of a single tiled noise) AND supplies the large-scale field
  // that modulates the primary billows, so the distribution never reads as regular.
  vec4 big = texture(uNoise, nuv * 0.31 + vec3(0.13, 0.71, 0.29));
  nuv += (big.rgb - 0.5) * 0.22;

  float shapeA = texture(uNoise, nuv).r;
  float shape = shapeA * (0.52 + 0.48 * big.r);

  float camDist = length(p - uCamPos);

  if (withDetail) {
    // higher-frequency worley erodes the billows into wispy cauliflower edges.
    // Fade it out with distance: past a few km the detail is finer than one step,
    // and sampling it anyway is exactly what makes distant clouds shimmer.
    float fade = saturate(1.0 - camDist / max(uCloudTop * 5.0, 1e-6));
    vec4 dn = texture(uNoise, nuv * uDetailScale + vec3(0.0, uTime * 0.004, 0.0));
    float detail = dn.g * 0.625 + dn.b * 0.25 + dn.a * 0.125;
    shape -= (1.0 - detail) * uDetailStrength * 0.55 * fade;
  }

  shape = saturate(remap(shape, 1.0 - coverage, 1.0, 0.0, 1.0));
  if (shape <= 0.0) return 0.0;

  return shape * profile * uDensity;
}

// Optical depth towards the sun, used for self-shadowing.
float lightDepth(vec3 p) {
  float stepLen = (uCloudTop - uCloudBottom) / float(uLightSteps) * 0.9;
  float od = 0.0;
  vec3 q = p;
  for (int i = 0; i < MAX_LIGHT_STEPS; i++) {
    if (i >= uLightSteps) break;
    q += uSunDir * stepLen;
    od += sampleDensity(q, false) * stepLen;
    if (od > 12.0) break;
  }
  return od;
}

float hg(float cosTheta, float g) {
  float g2 = g * g;
  float d = max(1.0 + g2 - 2.0 * g * cosTheta, 1e-4);
  return (1.0 - g2) / (4.0 * PI * pow(d, 1.5));
}

// Cheap multi-scatter approximation: octave 2 and 3 of the single-scatter term.
vec3 multipleScatter(float od, float cosTheta, vec3 sunLight) {
  float a = 1.0, b = 1.0, c = 1.0;
  float o = od;
  vec3 acc = vec3(0.0);
  for (int i = 0; i < 3; i++) {
    float ms = exp(-o * uExtinction * a) * hg(cosTheta, 0.6 * b);
    acc += sunLight * ms * c;
    a *= 0.45; b *= 0.35; c *= 0.5;
    o *= 0.55;
  }
  return acc;
}

void main() {
  vec2 ndc = vUv * 2.0 - 1.0;
  vec4 wp = uInvViewProj * vec4(ndc, 1.0, 1.0);
  vec3 rayDir = normalize(wp.xyz / wp.w - uCamPos);

  vec3 oc = uCamPos - PLANET_CENTER;
  float rTop = 1.0 + uCloudTop;
  float rBot = 1.0 + uCloudBottom;

  vec2 tOut = intersectSphere(oc, rayDir, rTop);
  if (tOut.y < 0.0) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  float camR = length(oc);
  float tStart, tEnd;
  if (camR < rBot) {
    // below the cloud base: march from where we exit the empty inner shell
    vec2 tIn = intersectSphere(oc, rayDir, rBot);
    tStart = max(tIn.y, 0.0);
    tEnd = tOut.y;
  } else {
    tStart = max(tOut.x, 0.0);
    tEnd = tOut.y;
    vec2 tIn = intersectSphere(oc, rayDir, rBot);
    if (tIn.x > 0.0) tEnd = min(tEnd, tIn.x);
  }

  // Clip against the ground so nothing renders "under" the surface
  if (rayDir.y < -1e-5 && uCamPos.y > 0.0) {
    float tGround = -uCamPos.y / rayDir.y;
    tEnd = min(tEnd, tGround);
  }

  tEnd = min(tEnd, uMaxDistance);
  if (tEnd <= tStart || tEnd <= 0.0) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  // Blue-noise-ish jitter of the ray start; temporal accumulation resolves it.
  float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy + uFrame * 5.588238, vec2(0.06711056, 0.00583715))));

  float stepLen = (tEnd - tStart) / float(uSteps);
  float tCur = tStart + stepLen * jitter;
  vec3 p = uCamPos + rayDir * tCur;

  float cosTheta = dot(rayDir, uSunDir);
  float phase = mix(hg(cosTheta, 0.72), hg(cosTheta, -0.28), 0.32) * 4.0 * PI;

  vec3 sunLight = uSunColor * uSunIntensity;
  vec3 inscatter = vec3(0.0);
  float transmittance = 1.0;

  for (int i = 0; i < MAX_STEPS; i++) {
    if (i >= uSteps) break;

    float density = sampleDensity(p, true);
    if (density > 0.0008) {
      float od = lightDepth(p);
      float beer = exp(-od * uExtinction);

      // powder: thin edges facing the sun read darker, thick cores brighter
      float shape01 = density / max(uDensity, 1e-6);
      float powder = 1.0 - exp(-shape01 * 4.0);
      float shape = mix(1.0, powder, 0.45) * beer;

      vec3 direct = multipleScatter(od, cosTheta, sunLight) * shape * phase * uScatter;

      // sky bounce keeps shadowed undersides from going pure black - and it is
      // blue by day, amber at sunset and almost gone at night, because it is
      // driven by the same atmosphere palette as the sky pass.
      vec3 skyTint = atmoAmbient(uSunElevation);
      float hfrac = saturate((length(p - PLANET_CENTER) - (1.0 + uCloudBottom)) / max(uCloudTop - uCloudBottom, 1e-7));
      vec3 ambient = skyTint * uSkyAmbient * (0.6 + 0.4 * uSunIntensity) * (0.55 + 0.45 * hfrac);
      ambient *= 1.0 - 0.65 * beer;

      // Dissolve the layer towards uMaxDistance so the far edge melts into the
      // horizon haze instead of terminating on a visible hard line. Driving the
      // optical depth (rather than the colour) keeps transmittance -> 1, so the
      // sky and the aerial perspective show through exactly as they should.
      float tFade = 1.0 - smoothstep(0.62, 1.0, saturate(tCur / uMaxDistance));
      float stepExt = exp(-density * stepLen * uExtinction * tFade);
      inscatter += transmittance * (direct + ambient) * (1.0 - stepExt);
      transmittance *= stepExt;

      if (transmittance < 0.015) break;
    }
    p += rayDir * stepLen;
    tCur += stepLen;
  }

  gl_FragColor = vec4(inscatter, transmittance);
}
`;

export const temporalFragmentShader = /* glsl */ `
precision highp float;

varying vec2 vUv;

uniform sampler2D uCurrent;
uniform sampler2D uHistory;
uniform mat4  uInvViewProj;
uniform mat4  uPrevViewProj;
uniform vec3  uCamPos;
uniform float uPlanetRadius;
uniform float uCloudMid;
uniform float uMaxDistance;
uniform float uBlend;
uniform float uReset;
uniform vec2  uResolution;

vec2 intersectSphere(vec3 oc, vec3 rd, float r) {
  float b = dot(oc, rd);
  float c = dot(oc, oc) - r * r;
  float h = b * b - c;
  if (h < 0.0) return vec2(-1.0, -1.0);
  h = sqrt(h);
  return vec2(-b - h, -b + h);
}

void main() {
  vec2 uv = vUv;
  vec4 cur = texture(uCurrent, uv);

  // The shell maths below is planet-normalised (R = 1) but uInvViewProj /
  // uPrevViewProj are scene-space (kilometres). Convert at the boundary instead
  // of mixing the two: a point that is still normalised when it goes through
  // uPrevViewProj lands next to the world origin, so the whole frame ends up
  // sampling one small screen-space rectangle of the history and the temporal
  // mask shows up where that rectangle is reprojected.
  vec3 sceneCamPos = uCamPos * uPlanetRadius;
  vec2 ndc = uv * 2.0 - 1.0;
  vec4 wp = uInvViewProj * vec4(ndc, 1.0, 1.0);
  vec3 dir = normalize(wp.xyz / wp.w - sceneCamPos);

  // Approximate the layer as a shell at its mid altitude to get a reprojection depth.
  vec3 oc = uCamPos + vec3(0.0, 1.0, 0.0);
  float rMid = 1.0 + uCloudMid;
  float b = dot(oc, dir);
  float c = dot(oc, oc) - rMid * rMid;
  float h = b * b - c;
  float dist = uMaxDistance;
  if (h > 0.0) {
    float s = sqrt(h);
    float tNear = -b - s;
    float tFar = -b + s;
    // The camera is below the cloud base, i.e. inside the mid shell, so the
    // forward intersection is the far root; tNear only counts when the camera
    // is above the shell. Rays that leave it behind the planet keep the cap.
    if (tNear > 0.0) dist = min(tNear, uMaxDistance);
    else if (tFar > 0.0) dist = min(tFar, uMaxDistance);
  }
  vec3 worldPos = (uCamPos + dir * dist) * uPlanetRadius;

  vec4 clipPrev = uPrevViewProj * vec4(worldPos, 1.0);
  vec2 puv = clipPrev.xy / max(clipPrev.w, 1e-6) * 0.5 + 0.5;
  bool valid = clipPrev.w > 0.0 && puv.x > 0.001 && puv.x < 0.999 && puv.y > 0.001 && puv.y < 0.999;

  vec4 hist = valid ? texture(uHistory, puv) : cur;

  // Neighbourhood clamp: aggressive enough to prevent ghosting, loose enough to denoise.
  vec2 texel = 1.0 / uResolution;
  vec4 mn = cur;
  vec4 mx = cur;
  for (int i = 0; i < 4; i++) {
    vec2 o = i == 0 ? vec2(1.0, 0.0) : i == 1 ? vec2(-1.0, 0.0) : i == 2 ? vec2(0.0, 1.0) : vec2(0.0, -1.0);
    vec4 s = texture(uCurrent, uv + o * texel * 1.5);
    mn = min(mn, s);
    mx = max(mx, s);
  }
  hist = clamp(hist, mn, mx);

  // History only exists inside the previous frame's frustum. Fade the last
  // texel of it so that boundary is not aliased, but no wider: a percentage
  // sized fade leaves a permanent band of un-accumulated (shimmering) sky
  // around the frame, which reads as a rectangular border.
  vec2 edge = texel * 1.5;
  float edgeFade = smoothstep(0.0, edge.x, puv.x) * (1.0 - smoothstep(1.0 - edge.x, 1.0, puv.x))
                 * smoothstep(0.0, edge.y, puv.y) * (1.0 - smoothstep(1.0 - edge.y, 1.0, puv.y));
  float blend = (valid && uReset < 0.5) ? uBlend * edgeFade : 0.0;
  gl_FragColor = mix(cur, hist, blend);
}
`;

/** Demo-only composite: atmosphere sky + stars + sun + ground + cloud resolve. */
export const skyFragmentShader = /* glsl */ `
precision highp float;

varying vec2 vUv;

uniform sampler2D uClouds;
uniform mat4  uInvViewProj;
uniform vec3  uCamPos;
uniform vec3  uSunDir;
uniform vec3  uSunColor;
uniform float uSunIntensity;
uniform float uExposure;
uniform vec2  uResolution;
uniform vec2  uSunUv;
uniform float uCrepuscular;
uniform float uGroundY;
uniform float uShowGround;

${ATMOSPHERE_GLSL}

vec3 aces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

float skyHash21(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}
float skyNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(skyHash21(i), skyHash21(i + vec2(1.0, 0.0)), f.x),
             mix(skyHash21(i + vec2(0.0, 1.0)), skyHash21(i + vec2(1.0, 1.0)), f.x), f.y);
}

vec3 srgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  vec2 ndc = vUv * 2.0 - 1.0;
  vec4 wp = uInvViewProj * vec4(ndc, 1.0, 1.0);
  vec3 dir = normalize(wp.xyz / wp.w - uCamPos);

  // --- sky dome: palette driven by the solar elevation
  // Stars are no longer added here. They live in their own additive point cloud
  // (scene/StarField) built from a real catalogue, because a hash field cannot
  // have magnitudes, colours or constellations. atmoSky already carries the
  // airglow floor and the Milky Way band that the point stars sit on top of.
  vec3 sky = atmoSky(dir, uSunElevation);

  // --- sun disc: crisp core + soft limb, reddened and dimmed as it sets
  float mu = max(dot(dir, uSunDir), 0.0);
  float sunset = atmoSunset(uSunElevation);
  float disc = smoothstep(0.99955, 0.99985, mu);
  float limb = smoothstep(0.99920, 0.99990, mu);
  vec3 discTint = mix(uSunColor, vec3(1.0, 0.36, 0.12), sunset * 0.8);
  // Direct sunlight is almost fully scattered by a thick overcast deck. Keep
  // the disc for clear or broken-cloud conditions only.
  float directSun = pow(smoothstep(0.25, 0.90, uSunIntensity), 3.0);
  sky += discTint * (disc * 22.0 + limb * 1.5)
       * (0.35 + 0.65 * uSunIntensity) * directSun
       * smoothstep(-1.0, 0.5, uSunElevation);

  // --- moon disc. Same construction as the sun, but the radius comes from the
  // real ephemeris (uMoonAngularRadius) and the terminator is a soft half-disc:
  // the lit limb always faces the sun, which is the one thing that makes a
  // rendered moon read as a phase instead of a sticker.
  if (uMoonLight > 0.001) {
    float mm = dot(dir, uMoonDir);
    float r = max(uMoonAngularRadius, 0.0008);
    float moonDisc = smoothstep(cos(r), cos(r * 0.86), mm);
    // signed distance across the disc, measured along the sun-facing axis
    vec3 sunFace = normalize(uSunDir - uMoonDir * dot(uSunDir, uMoonDir) + vec3(1e-6));
    float phaseAxis = dot(normalize(dir - uMoonDir * mm + vec3(1e-6)), sunFace);
    float terminator = smoothstep(-0.12, 0.22, phaseAxis);
    vec3 moonTint = vec3(1.0, 0.97, 0.90) * 3.2;
    sky += moonTint * moonDisc * terminator * uMoonLight;
  }

  // --- ground: dark volcanic sand, analytically intersected with y = uGroundY
  vec3 groundCol = vec3(0.0);
  bool hitGround = false;
  if (dir.y < -1e-4) {
    float tg = (uGroundY - uCamPos.y) / dir.y;
    if (tg > 0.0) {
      hitGround = true;
      float fres = 1.0 - abs(dir.y);
      float aer = smoothstep(0.2, 6.0, tg);
      groundCol = vec3(0.032, 0.030, 0.033);
      groundCol += vec3(0.05, 0.055, 0.07) * pow(fres, 2.0);
      groundCol = mix(groundCol, sky * 0.85, aer * 0.92);
    }
  }

  vec4 cl = texture(uClouds, vUv);
  vec3 col = (hitGround && uShowGround > 0.5 ? groundCol : sky) * cl.a + cl.rgb;

  // --- crepuscular rays through the SAME cloud transmittance used by the sky.
  // This is a screen-space light-shaft integral, not a painted sunburst: every
  // sample marches toward the projected sun and accumulates cloud occlusion, so
  // gaps in the actual weather field become the bright shafts and thick cloud
  // cores remain dark. The visible sky receives the integral only through its
  // own cloud gap, which keeps the rays behind the cloud deck.
  if (uCrepuscular > 0.001 && uSunIntensity > 0.008 && dir.y > -0.025) {
    vec2 sunUv = clamp(uSunUv, 0.002, 0.998);
    float sunTrans = texture(uClouds, sunUv).a;
    // Henyey-Greenstein-like forward lobe. A high exponent kept the effect glued
    // to the solar disc; 2.6 still falls off across the sky but allows the
    // 20-40 degree shafts.
    float forward = pow(max(dot(dir, uSunDir), 0.0), 2.6);
    float horizon = smoothstep(-0.025, 0.075, dir.y);
    // Not gated on the lobe, deliberately. Wrapping this march in a conditional
    // looks like free work - beyond ~84 degrees from the sun the bound on the
    // shaft contribution drops under an 8-bit step at the default 0.30 sun and
    // 0.85 crepuscular - but that is a quarter of the sky at best, and the
    // conditional also stops the compiler from unrolling the 32-tap loop. The
    // measured trade was worse than the saving, so the loop stays unconditional.
    // Only the gaps the camera ray actually crosses may transmit light. This
    // is a 32-tap transmittance integral through the SAME cloud buffer used to
    // composite the deck. There is deliberately no angular noise component:
    // the previous "bundles" were painted wedges, which is why they looked
    // synthetic and did not move with the clouds.
    vec2 march = (sunUv - vUv) / 32.0;
    float occlusion = 0.0;
    for (int i = 0; i < 32; i++) {
      vec2 suv = clamp(vUv + march * (float(i) + 0.5), 0.002, 0.998);
      // A gap is a low optical depth, not a multiplicative "not cloud".
      // Summing the deck's opacity along the solar azimuth and exponentiating
      // is the 2-D analogue of the transmittance integral used in the volume.
      occlusion += 1.0 - texture(uClouds, suv).a;
    }
    occlusion /= 32.0;
    // A mean cloud cover of 0.5 should leave roughly 13 % of the sunlight,
    // not the 1e-8 left by multiplying 32 near-unity factors. Ray contrast
    // comes from the azimuthal variation of the accumulated occlusion.
    float shaftLight = exp(-occlusion * 3.4);
    float shaft = shaftLight * forward * horizon * mix(0.16, 1.0, sunTrans)
                * mix(0.30, 1.0, cl.a) * uCrepuscular;
    // In-scattered sunlight is chromatic: low sun paths warm the shaft toward
    // the local sun transmittance instead of leaving it neutral white.
    vec3 shaftTint = mix(vec3(1.0), uSunColor, 0.55);
    col += shaftTint * uSunIntensity * shaft * 0.55;
  }

  // --- volumetric height fog, or the water column when the eye is submerged
  col = atmoApplyFog(col, uCamPos, dir, uFogMaxDistance, uSunElevation, 1.0);
  col = atmoApplyUnderwater(col, uCamPos, dir, 1.0e4, uSunElevation);

  col *= uExposure;
  col = aces(col);
  gl_FragColor = vec4(srgb(col), 1.0);
}
`;