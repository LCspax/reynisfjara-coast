import * as THREE from "three";
import { ATMOSPHERE_GLSL } from "../atmosphere";
import { LIGHTING, NOISE } from "./shaders";
import { SHADOW_GLSL } from "../scene/shadow/shadowChunk";

/**
 * Material for the scanned cliff kit.
 *
 * The geometry and all three texture maps come from the original CC0 scans.
 * What the shader adds is a common dark-basalt grade, world-space lichen/moss
 * colonisation and a diagnostic pass that exposes the automatic moss decision
 * (slope, baked AO, aspect, altitude, patch field).
 */

export interface ScanMaterialUniforms {
  [key: string]: THREE.IUniform;
  uSunDir: THREE.IUniform<THREE.Vector3>;
  uSunColor: THREE.IUniform<THREE.Color>;
  uSunIntensity: THREE.IUniform<number>;
  uAmbientColor: THREE.IUniform<THREE.Color>;
  uFogColor: THREE.IUniform<THREE.Color>;
  uFogDensity: THREE.IUniform<number>;
  uHeightFog: THREE.IUniform<number>;
  uCamPos: THREE.IUniform<THREE.Vector3>;
  uMossCoverage: THREE.IUniform<number>;
  uMossTint: THREE.IUniform<THREE.Color>;
  uMossDryTint: THREE.IUniform<THREE.Color>;
  uMossDebug: THREE.IUniform<number>;
  uSnowLine: THREE.IUniform<number>;
  uSnowAmount: THREE.IUniform<number>;
  uScanBrightness: THREE.IUniform<number>;
  uScanDetail: THREE.IUniform<number>;
  uLichen: THREE.IUniform<number>;
  uNorthDir: THREE.IUniform<THREE.Vector2>;
  uTime: THREE.IUniform<number>;
  /** Tiling controls, shared by every material so the GUI can retune them live. */
  uRockScale: THREE.IUniform<number>;
  uRockScale2: THREE.IUniform<number>;
  uLichenScale: THREE.IUniform<number>;
  uMossScale: THREE.IUniform<number>;
  uLichenAlbedo: THREE.IUniform<THREE.Texture>;
  /** Metres per world unit; 1 in the lab, 0.001 in the km-scale beach scene. */
  uWorldScale: THREE.IUniform<number>;
}

export interface PanelClip {
  heightMap: THREE.Texture;
  /** minX, minZ, maxX, maxZ of the elevation map. */
  bounds: THREE.Vector4;
  /** World-space height represented by a height-map value of 1. */
  heightScale: number;
  /** Bounding-box centre of the panel geometry, in local space. */
  localCenter: THREE.Vector3;
  /** Half-extent of the panel geometry, in local space. */
  localExtent: THREE.Vector3;
  /** Surface point the panel's local centre is projected onto. */
  origin: THREE.Vector3;
  /** Tangent basis on the elevation surface. */
  axisX: THREE.Vector3;
  axisY: THREE.Vector3;
  normal: THREE.Vector3;
  /** Uniform geometry scale. */
  panelScale: number;
  /** How much of the scan's local Z becomes relief along the normal. */
  relief: number;
  /** Minimum relief above the field, in metres. */
  reliefOffset: number;
}

export interface ScanMeshMaterialOptions {
  albedo: THREE.Texture | null;
  normal: THREE.Texture | null;
  arm: THREE.Texture | null;
  tint: THREE.Color;
  normalStrength?: number;
  brightness?: number;
  mossBias?: number;
  uvScale?: number;
  panelClip?: PanelClip;
  /** Host renders into a linear target and grades in post; skip tonemapping. */
  linearOutput?: boolean;
  /** Apply the host's ACES + sRGB grade (see terrainMaterial's hostGrade). */
  hostGrade?: boolean;
  /** Host integration: tint moss into the rock and add the backdrop's rock detail. */
  hostDetail?: boolean;
  /** Light/fog from the host's atmosphere model instead of the lab constants. */
  hostAtmo?: boolean;
}

const VERTEX = /* glsl */ `
varying vec3 vWorld;
varying vec3 vNormal;
varying vec2 vUv;
varying vec3 vTint;
varying vec3 vObject;
varying float vInstance;

uniform float uWorldScale;
uniform float uPanelMode;
uniform sampler2D uHeightMap;
uniform vec4 uHeightBounds;
uniform float uHeightScale;
uniform vec3 uLocalCenter;
uniform vec3 uPanelOrigin;
uniform vec3 uPanelAxisX;
uniform vec3 uPanelAxisY;
uniform vec3 uPanelNormal;
uniform float uPanelScale;
uniform float uPanelRelief;
uniform float uPanelOffset;

void main() {
  mat4 im = mat4(1.0);
  #ifdef USE_INSTANCING
    im = instanceMatrix;
  #endif

  vec4 world;
  vec3 nrm;
  if (uPanelMode > 0.5) {
    // Project the scan's local X/Y footprint onto the elevation surface and
    // turn its local Z into relief along the surface normal. The scan becomes
    // a skin on the field instead of a slab floating above it.
    vec3 local = position - uLocalCenter;
    vec3 tangent = uPanelOrigin
      + uPanelAxisX * (local.x * uPanelScale)
      + uPanelAxisY * (local.y * uPanelScale);
    vec2 huv = (tangent.xz - uHeightBounds.xy)
      / max(uHeightBounds.zw - uHeightBounds.xy, vec2(0.001));
    float fieldY = texture2D(uHeightMap, huv).r * uHeightScale;
    float relief = max(local.z * uPanelScale * uPanelRelief + uPanelOffset, 0.05);
    world = vec4(tangent.x + uPanelNormal.x * relief,
                 fieldY + uPanelNormal.y * relief,
                 tangent.z + uPanelNormal.z * relief, 1.0);
    nrm = uPanelNormal;
  } else {
    world = modelMatrix * im * vec4(position, 1.0);
    nrm = mat3(modelMatrix) * mat3(im) * normal;
  }

  vWorld = world.xyz / uWorldScale;
  vNormal = normalize(nrm);
  vUv = uv;
  vObject = position;
  #ifdef USE_INSTANCING_COLOR
    vTint = instanceColor;
    vInstance = 1.0;
  #else
    vTint = vec3(1.0);
    vInstance = 0.0;
  #endif
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const FRAGMENT = /* glsl */ `
#ifdef HOST_ATMO
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform vec3 uAmbientColor;
uniform vec3 uFogColor;
uniform float uHeightFog;
uniform vec3 uCamPos;
// Declared up here because mountainLight (in LIGHTING) reads uAmbientGain, and
// GLSL wants every uniform declared before its first use.
uniform float uAmbientGain;
uniform float uFogGain;
// Metres per host unit: the fragment needs it to hand the beach the world
// position for the shadow lookup (see gSunVis below).
uniform float uWorldScale;
${ATMOSPHERE_GLSL}
#endif
${NOISE}
${SHADOW_GLSL}
${LIGHTING}

uniform sampler2D uAlbedo;
uniform sampler2D uNormal;
uniform sampler2D uARM;
uniform vec3 uTint;
uniform float uNormalStrength;
uniform float uBrightness;
uniform float uMossBias;
uniform float uUvScale;
uniform float uMossCoverage;
uniform vec3 uMossTint;
uniform vec3 uMossDryTint;
uniform float uMossDebug;
uniform float uSnowLine;
uniform float uSnowAmount;
uniform float uScanBrightness;
uniform float uScanDetail;
uniform float uLichen;
uniform sampler2D uLichenAlbedo;
uniform float uLichenScale;
uniform vec2 uNorthDir;
#ifdef HOST_ATMO
// Same height-fog integral the beach terrain uses (atmoApplyFog), fed with the
// same uniforms. Coordinates are converted to kilometres because that is the unit
// the atmosphere model is built in.
vec3 hostFog(vec3 col, vec3 worldM, float distM) {
  if (uUnderwater > 0.5) return col;
  vec3 camKm = uCamPos * 0.001;
  vec3 posKm = worldM * 0.001;
  vec3 dir = normalize(posKm - camKm);
  float boost = uFogGroundScale * uFogGain * mix(0.80, 0.16, smoothstep(0.0, 0.09, posKm.y));
  return atmoApplyFog(col, camKm, dir, distM * 0.001, uSunElevation, boost);
}
#endif

#ifdef HOST_DETAIL
// The host (beach) integration has no separate moss shell and no second UV set,
// so moss is tinted straight into the rock here, and the backdrop's high-res rock
// maps are layered on top of the scan's own 1k albedo.
uniform sampler2D uRockAlbedo;
uniform sampler2D uRockNormal;
uniform float uRockScale;
uniform float uRockScale2;
uniform sampler2D uRockAlbedo2;
uniform float uRockDetail;
/**
 * How much of the scan's LOW frequency survives (0 = none, 1 = untouched).
 * See the frequency split in main(): the scans are magnified 10x+ as mountain
 * blocks, and their low band is where the atlas padding and the island borders
 * show. Exposed because the right value is a matter of taste.
 */
uniform float uScanLow;
uniform sampler2D uMossAlbedo;
uniform float uMossScale;
#endif

#ifdef HOST_GRADE
uniform float uExposure;
vec3 hostAces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}
vec3 hostSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
#endif
uniform float uTime;
uniform float uPanelMode;
uniform vec3 uLocalCenter;
uniform vec3 uLocalExtent;

varying vec3 vWorld;
varying vec3 vNormal;
varying vec2 vUv;
varying vec3 vTint;
varying vec3 vObject;
varying float vInstance;

/** The single moss decision used by the shader and mirrored by the CPU pass. */
float mossSuitability(vec3 p, vec3 n, float ao, float fineScale, out float up, out float shelter, out float altitude) {
  vec2 flatN = n.xz / max(length(n.xz), 1e-4);
  float north = dot(flatN, normalize(uNorthDir));
  up = smoothstep(0.10, 0.72, n.y);
  float sunDot = dot(n, uSunDir);
  shelter = 1.0 - smoothstep(-0.12, 0.80, sunDot);
  float northFavour = mix(0.62, 1.24, smoothstep(-0.55, 0.85, north));
  float low = 1.0 - 0.60 * smoothstep(80.0, 340.0, p.y);
  altitude = low;

  // Broad provinces + finger-sized edge break-up. The same world-space field is
  // used on every scan module, so moss crosses the joins between assets.
  float broad = mFbm(p.xz * 0.016 + vec2(3.7, 8.1) + p.y * 0.011);
  float medium = mNoise(p.xz * 0.085 + vec2(7.2, 1.9) + p.y * 0.028);
  // 2.2 m octave. This is the one that turns the moss mask into dots at range: at
  // 400 m a pixel covers ~0.4 m, so a 2.2 m feature is five pixels of pure contrast.
  // Keeping its MEAN and dropping its variance past ~150 m leaves the broad moss
  // provinces intact and removes the stipple.
  float fine = mix(0.5, mNoise(p.xz * 0.46 + vec2(9.3, 2.7)), fineScale);
  float patchField = smoothstep(0.36, 0.68, broad * 0.63 + medium * 0.29 + (fine - 0.5) * 2.0 * 0.08 + 0.08 * 0.5);

  // Moss grows in distinct colonies, not as a green wash. Ledges and the
  // sheltered shoulders of ribs are the strongholds; vertical faces stay bare
  // except for a little colonisation in deep crevices. The patch field gates
  // every colony so the scan's own rock colour still reads through.
  float ledge = up * (0.18 + 0.82 * patchField) * northFavour;
  float foot = (1.0 - smoothstep(4.0, 46.0, p.y)) * up * (0.12 + 0.62 * patchField);
  float wall = smoothstep(0.18, 0.72, shelter) * (0.18 + 0.50 * patchField);
  float crevice = smoothstep(0.42, 0.80, ao) * (0.18 + 0.30 * shelter) * (0.35 + 0.65 * broad);

  float mask = max(ledge * mix(0.58, 1.0, ao), foot * 0.92);
  mask = max(mask, wall * (0.42 + 0.58 * ao) * 0.80);
  mask = max(mask, crevice * 0.72 * (1.0 - smoothstep(140.0, 340.0, p.y)));
  mask *= 1.0 - smoothstep(0.90, 1.70, length(n.xz) / max(n.y, 0.03)) * 0.18;
  mask *= low;
  return clamp(mask * uMossBias * uMossCoverage, 0.0, 1.5);
}

/** Smooth centimetre-scale field for the near-field grain and normal bump. */
float microHeight(vec3 p) {
  return mNoise(p.xz * 13.0 + p.y * 8.0) * 0.62
       + mNoise(p.xz * 37.0 + p.y * 24.0 + 3.3) * 0.38;
}

void main() {
  vec3 V = normalize(uCamPos - vWorld);

  // Scan seams duplicate vertices whose normals point opposite ways. Across
  // such a seam the interpolated normal collapses to zero, and normalize(0) is
  // NaN, which rasterises as a thin black line that slides as the camera moves.
  // Fall back to the screen-space geometric normal when the interpolated one
  // has lost its length.
  vec3 gN = cross(dFdx(vWorld), dFdy(vWorld));
  float gl = length(gN);
  gN = gl > 1e-9 ? gN / gl : vec3(0.0, 1.0, 0.0);
  if (dot(gN, V) < 0.0) gN = -gN;

  vec3 N0 = vNormal;
  float nlen = length(N0);
  N0 = nlen > 0.35 ? N0 / nlen : gN;
  if (!gl_FrontFacing) N0 = -N0;
  vec3 N = N0;
  float dist = length(uCamPos - vWorld);
  // Sub-pixel detail has to go away with distance (0.4 m per pixel at 400 m): the
  // lichen colonies, the rock grain and the 2.2 m moss octave all alias below this.
  float detailFade = 1.0 - smoothstep(90.0, 320.0, dist);

  // The panel's scan surface is already projected onto the elevation field in
  // the vertex shader. Only erode the top/side rim so the cut edge dissolves
  // into the backing instead of showing a hard border.
  if (uPanelMode > 0.5) {
    float ey = (vObject.y - uLocalCenter.y) / max(uLocalExtent.y, 0.001);
    vec2 q = (vObject.xz - uLocalCenter.xz) / max(uLocalExtent.xz, vec2(0.001));
    float ex = max(abs(q.x), abs(q.y));
    float edge = max(smoothstep(0.74, 1.0, ey), smoothstep(0.86, 1.0, ex));
    float en = mNoise(vWorld.xz * 2.7 + vWorld.y * 1.9);
    if (edge + (en - 0.5) * 0.35 > 0.92) discard;
  }

  // The scans carry a single 0..1 UV island. Tiling it across a 100 m module
  // is the difference between a readable cliff and a blurry beige smear.
  vec2 uvD = vUv * uUvScale;
  vec3 albedo = texture2D(uAlbedo, uvD).rgb;
  // uvD, not vUv: the AO must be sampled with the same coordinates as the
  // albedo and the normal, otherwise the whole shading slides when a material
  // tiles its maps.
  float arm = texture2D(uARM, uvD).r;

  // Normal mapping without authored tangents. The scans carry clean UVs, so the
  // screen-space derivative basis is stable and keeps all the fracture detail.
  if (dist < 260.0 && uNormalStrength > 0.001) {
    vec3 dp1 = dFdx(vWorld);
    vec3 dp2 = dFdy(vWorld);
    vec2 duv1 = dFdx(uvD);
    vec2 duv2 = dFdy(uvD);
    // Degenerate UV Jacobian. Photogrammetry scans are cut into atlas islands, so
    // the triangles that meet across an island border have unrelated UVs. For the
    // two pixels that straddle the border dFdx(uvD) can be zero or parallel, and
    // normalize() of a zero vector is NaN - which renders as a black pixel. Those
    // pixels run along every island outline, so the artifact reads as a dotted
    // black curve over the blocks, and it crawls whenever the camera moves because
    // a different pixel catches the broken quad. Every normalize below is guarded;
    // a degenerate basis falls back to the geometric normal instead.
    vec3 tRaw = dp1 * duv2.y - dp2 * duv1.y;
    float tLen = length(tRaw);
    vec3 T = tRaw / max(tLen, 1e-9);
    vec3 bRaw = cross(N0, T);
    float bLen = length(bRaw);
    vec3 B = bRaw / max(bLen, 1e-9);

    // The basis is only trustworthy where the mapping actually has area; the two
    // degenerate pixels above get the geometric normal, blended in smoothly so the
    // fallback cannot pop.
    float basisOk = smoothstep(0.0, 1e-7, tLen) * smoothstep(0.0, 1e-3, bLen);

    vec3 nTex = texture2D(uNormal, uvD).xyz * 2.0 - 1.0;

    // Atlas borders. The unused part of these photogrammetry atlases is flat grey,
    // which decodes to (-0.59,-0.59,-0.59) - a normal pointing back INTO the rock -
    // and the islands are padded by DILATION, which extrapolates the edge slope
    // outward into long rainbow spikes. Both shade far darker than the rock, and
    // both land exactly on the island outline, so the result is a dotted black
    // curve hugging every island: the dashed lines that crawl over the blocks (and
    // appear to move with distance, because the sample footprint decides how much
    // of that one-texel ring a pixel picks up).
    //
    // Neither texel carries any real information, so both are rejected and the
    // geometric normal is used instead: z must be positive, and the tangential
    // part must stay inside the range real rock relief can produce. The weights are
    // smooth so the fallback cannot pop as the camera moves.
    // Measured on the raw decode, before the strength scale: across these atlases
    // the tilt histogram is bimodal - real relief sits under ~0.45 and the dilated
    // border spikes pile up between 0.8 and 1.0 (they are saturated magenta/green
    // in the map, i.e. normals almost parallel to the surface). 0.60..0.82 cuts the
    // spikes and keeps the relief.
    float tilt = length(nTex.xy);
    float nValid = smoothstep(-0.30, 0.10, nTex.z) * (1.0 - smoothstep(0.60, 0.82, tilt));

    // The basis itself is only valid where the UVs are continuous. Photogrammetry
    // scans are cut into atlas islands, and across an island border adjacent
    // triangles have unrelated UVs - dFdx(uvD) then jumps from ~0.002 to ~0.3, and
    // T/B point somewhere random for the two pixels that straddle the border. A
    // flat texel is harmless there (it contributes nothing), but any non-zero xy is
    // applied along that random basis and shades black: a dotted line that traces
    // every island outline and reshuffles itself as the camera moves, because the
    // pixel that catches the bad quad changes. Reject the basis where duv is far
    // larger than a texel's worth of surface.
    float duvMag = max(length(duv1), length(duv2));
    nValid *= (1.0 - smoothstep(0.02, 0.07, duvMag)) * basisOk;

    nTex.xy *= uNormalStrength;
    vec3 mapped = T * nTex.x + B * nTex.y + N0 * max(nTex.z, 0.08);
    float mLen = length(mapped);
    mapped = mLen > 1e-9 ? mapped / mLen : N0;
    N = normalize(mix(N0, mapped, (1.0 - smoothstep(110.0, 260.0, dist)) * nValid));
  }

  // The 1K scans still hold up at 20 m but turn to putty at arm's length. Add
  // a near-field grain and a matching normal perturbation, both faded out well
  // before the ground resolution is fine enough to alias into sparkle.
  float microFade = 1.0 - smoothstep(45.0, 130.0, dist);
  float microField = 0.5;
  if (microFade > 0.002) {
    float e = 0.055;
    float h0 = microHeight(vWorld);
    vec3 grad = vec3(
      microHeight(vWorld + vec3(e, 0.0, 0.0)) - h0,
      microHeight(vWorld + vec3(0.0, e, 0.0)) - h0,
      microHeight(vWorld + vec3(0.0, 0.0, e)) - h0
    ) / e;
    N = normalize(N - grad * (0.022 * microFade));
    microField = h0;
  }

  // ------------------------------------------------------------------ rock
  // Map the scan's luminance onto a cold basalt ramp. This keeps every fossil,
  // fracture and bedding plane from the original photogrammetry while removing
  // the warm sandstone hue that made the assembled scans look like one beige
  // boulder.
  float lum = dot(albedo, vec3(0.299, 0.587, 0.114));
  vec3 chroma = albedo / max(vec3(lum), vec3(0.012));

  // Frequency split of the scan texture.
  //
  // The kit is a set of 1-3 m rocks placed as 25-45 m blocks, so each atlas is
  // magnified 10x or more. At that magnification the eye is no longer reading rock
  // grain, it is reading the ATLAS: the dilation padding that fills the gaps
  // between UV islands turns into metre-wide smears, and the island borders slice
  // the block into patches with unrelated tone. That is why the blocks look like
  // they were never unwrapped, even though the UVs are clean.
  //
  // The grain is still excellent, so keep only the high-passed part of the scan
  // (how much brighter or darker than its own 2 m average) and take the tone from
  // the world-space rock, which is continuous across every block.
  float toneLum = lum;
  float grainGain = 1.0;
#ifdef HOST_DETAIL
  // Bias 7 is a 128-texel kernel - about 4 m of rock at the size these blocks are
  // drawn, which is the scale of the dilation smears. Anything finer leaves them in
  // the "grain" term, which is exactly where they must not be.
  float atlasLum = dot(texture2D(uAlbedo, uvD, 7.0).rgb, vec3(0.299, 0.587, 0.114));
  // A quarter of the original low band stays: with it the block keeps some of its
  // own character instead of reading as one cast block of concrete, and at that
  // weight the island borders no longer show as tone steps.
  toneLum = mix(atlasLum, lum, uScanLow);
  grainGain = clamp(lum / max(atlasLum, 0.03), 0.72, 1.34);
#endif
  vec3 rock = mix(vec3(0.032, 0.038, 0.038), vec3(0.085, 0.095, 0.092), smoothstep(0.03, 0.30, toneLum));
  rock = mix(rock, vec3(0.230, 0.220, 0.190), smoothstep(0.34, 0.82, toneLum));
  rock *= mix(vec3(1.0), chroma, 0.13);

  vec3 graded = rock * uTint * vTint * uBrightness * uScanBrightness;
  graded *= mix(1.0, grainGain, 0.85);
  float macro = mFbm(vWorld.xz * 0.010 + vWorld.y * 0.006 + 1.7);
  float meso = mFbm(vWorld.xz * 0.070 + vWorld.y * 0.035 + 7.9);
  graded *= 0.68 + 0.40 * macro + 0.10 * meso;
  graded *= 0.80 + 0.28 * smoothstep(0.05, 0.85, arm);
  graded *= 1.0 + (microField - 0.5) * 0.22 * microFade;
  graded *= 0.90 + 0.13 * uScanDetail;

  // Bedding planes. Phase follows height but is warped by the scan surface, so
  // it reads as strata rather than a world-space barcode.
  float bedPhase = vWorld.y * 0.30 + mFbm(vWorld.xz * 0.030 + 4.2) * 8.0 + vObject.y * 0.07;
  float bed = 0.5 + 0.5 * sin(bedPhase);
  graded *= mix(0.84, 1.12, bed);

  float up, shelter, altitude;
  float mossRaw = mossSuitability(vWorld, N, arm, detailFade, up, shelter, altitude);
  // Softer ramp than the old smoothstep(0.30, 0.80): a hard threshold turned every
  // noise peak into an isolated dot, and at range those dots are all the eye sees.
  float moss = smoothstep(0.18, 0.86, mossRaw);


  // Lichen: crusty colonies on exposed faces. The lookup is triplanar so the
  // colonies keep their shape on a vertical wall instead of smearing into a
  // stripe down it. A region mask keeps some faces bare and others crusted.
  vec3 lw = abs(N);
  lw /= max(lw.x + lw.y + lw.z, 1e-4);
  float lRegion = mNoise3(vWorld * 0.055);
  float lPatch = mFbm3(vWorld * 0.38);
  float lEdge = mNoise3(vWorld * 1.15);
  float lFine = mNoise3(vWorld * 6.0);
  float lichenField = smoothstep(0.44, 0.68, lPatch + (lRegion - 0.5) * 0.34);
  lichenField *= mix(0.22, 1.0, smoothstep(0.28, 0.60, lEdge));
  lichenField *= 0.42 + 0.58 * smoothstep(-0.05, 0.55, N.y);
  // Beyond ~150 m keep only the broad region tint, never the per-colony detail.
  lichenField *= mix(0.30, 1.0, detailFade);
  lichenField *= 1.0 - smoothstep(150.0, 320.0, vWorld.y);
  lichenField *= mix(0.60, 1.06, bed);
  lichenField *= uLichen;
  vec3 lichenCol =
      texture2D(uLichenAlbedo, vWorld.zy * uLichenScale).rgb * lw.x +
      texture2D(uLichenAlbedo, vWorld.xz * uLichenScale).rgb * lw.y +
      texture2D(uLichenAlbedo, vWorld.xy * uLichenScale).rgb * lw.z;
  vec3 lichenTint = mix(vec3(0.20, 0.21, 0.16), vec3(0.40, 0.42, 0.32),
                        smoothstep(0.30, 0.72, lRegion));
  lichenCol = mix(lichenCol, lichenTint, 0.40);
  lichenCol *= 1.0 + 0.46 * (lFine - 0.5) * detailFade;
  graded = mix(graded, lichenCol, clamp(lichenField, 0.0, 0.62));

  // Moss is its own material layer now; only the wet streaks stay in the rock.
  float streak = smoothstep(0.62, 0.86, mNoise(vWorld.xz * 0.21 + vWorld.y * 0.012 + 11.0));
  graded *= 1.0 - streak * smoothstep(0.25, 0.75, shelter) * 0.16;

  // Snow: a wind-drifted cap on the upper ledges. The displaced snow line and
  // the drift octave keep the edge ragged instead of a clean horizontal cut.
  float sPatch = mFbm3(vWorld * 0.034);
  float sDrift = mNoise3(vWorld * 0.17);
  float sEdge = mNoise3(vWorld * 0.85);
  float snowH = vWorld.y + (sPatch - 0.5) * 56.0 + (sDrift - 0.5) * 16.0;
  float snow = smoothstep(uSnowLine - 4.0, uSnowLine + 14.0, snowH);
  snow *= smoothstep(0.20, 0.55, N.y);
  snow *= mix(0.55, 1.0, smoothstep(0.20, 0.55, sDrift));
  snow *= uSnowAmount * 1.35;
  vec3 snowCol = mix(vec3(0.52, 0.58, 0.64), vec3(0.74, 0.78, 0.82),
                     smoothstep(0.30, 0.72, sEdge));
  snowCol *= 1.0 + 0.26 * (lFine - 0.5) * detailFade;
  graded = mix(graded, snowCol, clamp(snow, 0.0, 0.94));

  if (uMossDebug > 0.5) {
    if (uMossDebug < 1.5) {
      // Raw suitability: green = moss, charcoal = bare.
      vec3 ramp = mix(vec3(0.020, 0.024, 0.023), vec3(0.22, 0.46, 0.16), smoothstep(0.0, 0.55, mossRaw));
      ramp = mix(ramp, vec3(0.78, 0.86, 0.46), smoothstep(0.62, 1.0, mossRaw));
      gl_FragColor = vec4(ramp, 1.0);
      return;
    }
    if (uMossDebug < 2.5) {
      gl_FragColor = vec4(vec3(arm), 1.0);
      return;
    }
    if (uMossDebug < 3.5) {
      gl_FragColor = vec4(vec3(up), 1.0);
      return;
    }
    if (uMossDebug < 4.5) {
      gl_FragColor = vec4(vec3(altitude), 1.0);
      return;
    }
    if (uMossDebug < 5.5) {
      gl_FragColor = vec4(vec3(shelter), 1.0);
      return;
    }
    vec3 overlay = mix(vec3(dot(graded, vec3(0.333))) * 0.55, vec3(0.20, 0.48, 0.14), mossRaw);
    gl_FragColor = vec4(overlay, 1.0);
    return;
  }

#ifdef HOST_DETAIL
  // Moss as a colour layer. The mask comes from the same suitability field the lab
  // uses to scatter its geometric moss, so the colonies land in the same places
  // (ledges, sheltered shoulders, crevices) instead of a green wash.
  if (moss > 0.004) {
    // Triplanar, not a world-XZ lookup: on a vertical face the XZ projection slides
    // the patch texture along the height and the colonies smear into dots.
    vec3 mw = pow(abs(N), vec3(3.0));
    mw /= max(mw.x + mw.y + mw.z, 1e-4);
    float patchTex =
        texture2D(uMossAlbedo, vWorld.zy * uMossScale).r * mw.x +
        texture2D(uMossAlbedo, vWorld.xz * uMossScale).r * mw.y +
        texture2D(uMossAlbedo, vWorld.xy * uMossScale).r * mw.z;
    vec3 mossCol = mix(uMossTint, uMossDryTint, smoothstep(0.42, 0.78, patchTex));
    mossCol *= 0.80 + 0.30 * patchTex;
    // Weight, not a threshold: a small mask value fades the colour out instead of
    // leaving a hard-edged speck that reads as floating vegetation.
    // Never on snow: the moss mask knows nothing about the snow cap, and moss
    // applied on top of it is exactly the "black specks on the summit" report.
    float mossWeight = smoothstep(0.08, 0.72, moss) * (1.0 - smoothstep(0.05, 0.45, snow));
    graded = mix(graded, mossCol, mossWeight * 0.72);
  }

  // High-frequency rock detail from the backdrop's 1k maps, triplanar so it does
  // not smear down vertical faces. The scan's own albedo still carries the macro
  // shape; this only restores the grain that the 1k scan texture loses up close.
  float rockDetail = uRockDetail * mix(0.0, 1.0, detailFade);
  if (rockDetail > 0.001) {
    // Sharpened weights: a linear blend of the three projections turns every
    // 45-degree face into a visible weave.
    vec3 rw = pow(abs(N), vec3(5.0));
    rw /= max(rw.x + rw.y + rw.z, 1e-4);
    float d1 =
        dot(texture2D(uRockAlbedo, vWorld.zy * uRockScale).rgb, vec3(0.299, 0.587, 0.114)) * rw.x +
        dot(texture2D(uRockAlbedo, vWorld.xz * uRockScale).rgb, vec3(0.299, 0.587, 0.114)) * rw.y +
        dot(texture2D(uRockAlbedo, vWorld.xy * uRockScale).rgb, vec3(0.299, 0.587, 0.114)) * rw.z;
    float d2 =
        dot(texture2D(uRockAlbedo2, vWorld.zy * uRockScale2).rgb, vec3(0.299, 0.587, 0.114)) * rw.x +
        dot(texture2D(uRockAlbedo2, vWorld.xz * uRockScale2).rgb, vec3(0.299, 0.587, 0.114)) * rw.y +
        dot(texture2D(uRockAlbedo2, vWorld.xy * uRockScale2).rgb, vec3(0.299, 0.587, 0.114)) * rw.z;
    // Third, much finer octave. The two scales above are 13 m and 5 m: useful for
    // the massing of the rock, but far too coarse to be what the eye lands on up
    // close, so the atlas smears were winning by default. ~0.9 m is the scale of
    // real stone grain, and because it is sampled in world space it continues
    // across every block boundary.
    float d3 =
        dot(texture2D(uRockAlbedo, vWorld.zy * uRockScale * 12.0).rgb, vec3(0.299, 0.587, 0.114)) * rw.x +
        dot(texture2D(uRockAlbedo, vWorld.xz * uRockScale * 12.0).rgb, vec3(0.299, 0.587, 0.114)) * rw.y +
        dot(texture2D(uRockAlbedo, vWorld.xy * uRockScale * 12.0).rgb, vec3(0.299, 0.587, 0.114)) * rw.z;
    float grain = mix(d1, d2, 0.35) * 0.55 + d3 * 0.45;
    grain /= max(dot(graded, vec3(0.333)), 0.02);
    graded *= mix(1.0, clamp(0.74 + 0.5 * grain, 0.66, 1.24), rockDetail);

    // Rounded edge shading: bend the normal toward the detail map's slope so the
    // decimated silhouette reads as a weathered boulder instead of a polygon.
    float nEdge =
        texture2D(uRockNormal, vWorld.zy * uRockScale).r * rw.x +
        texture2D(uRockNormal, vWorld.xz * uRockScale).r * rw.y +
        texture2D(uRockNormal, vWorld.xy * uRockScale).r * rw.z;
    N = normalize(N + (nEdge - 0.5) * rockDetail * 0.55);
  }
#endif

#ifdef SCAN_SHADOW
  // vWorld is in the scan kit's metres; the cascades are built in the beach's
  // kilometres. The normal is the shading normal, which is the direction the
  // depth bias has to be applied along on a near-vertical face.
  gSunVis = sunShadow(vWorld * uWorldScale, length(vWorld - uCamPos) * uWorldScale, N);
#endif
  vec3 col = mountainLight(graded, N, V, 0.03, 52.0);
  // A soft camera-facing fill keeps shadowed rock readable. Without it the
  // dark basalt scans collapse into black masses at silhouette edges.
  //
  // Under HOST_ATMO the sky dome is already inside mountainLight (atmoAmbient),
  // so a full second ambient term doubles the light and bleaches the scans into
  // pale ice against the darker backdrop. Keep only a whisper of fill there.
#ifdef HOST_ATMO
  float viewFill = max(dot(N, V), 0.0);
  col += uAmbientColor * graded * 0.16 * viewFill;
#else
  float viewFill = max(dot(N, V), 0.0);
  col += uAmbientColor * graded * (0.42 + 0.30 * viewFill);
#endif
  // Open cliff shells expose their backs at silhouette edges and in the gaps
  // between overlapping modules. Lift those faces toward the sky instead of
  // letting them collapse into black holes.
  if (!gl_FrontFacing) {
    N = normalize(N + vec3(0.0, 0.45, 0.0));
    col += uAmbientColor * graded * 0.35;
  }
  // A thin rain-sheen on wet faces, kept away from the moss.
  float wet = smoothstep(0.30, 0.72, shelter) * (1.0 - moss) * 0.05;
  col += uSunColor * pow(max(dot(N, normalize(uSunDir + V)), 0.0), 72.0) * wet;
#ifdef HOST_ATMO
  col = hostFog(col, vWorld, dist);
#else
  col = mountainFog(col, vWorld);
#endif
  #ifdef HOST_GRADE
  col = hostSrgb(hostAces(col * uExposure));
  #endif
  gl_FragColor = vec4(col, 1.0);
  #ifndef LINEAR_OUTPUT
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #endif
}
`;

const fallbackAlbedo = (() => {
  const data = new Uint8Array([104, 102, 96, 255]);
  const texture = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
})();

const fallbackNormal = (() => {
  const data = new Uint8Array([128, 128, 255, 255]);
  const texture = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
  texture.colorSpace = THREE.NoColorSpace;
  texture.needsUpdate = true;
  return texture;
})();

const fallbackARM = (() => {
  const data = new Uint8Array([205, 205, 0, 255]);
  const texture = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
  texture.colorSpace = THREE.NoColorSpace;
  texture.needsUpdate = true;
  return texture;
})();

const fallbackHeight = (() => {
  const data = new Uint8Array([0, 0, 0, 255]);
  const texture = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
  texture.colorSpace = THREE.NoColorSpace;
  texture.needsUpdate = true;
  return texture;
})();

export function createScanMaterial(shared: ScanMaterialUniforms, options: ScanMeshMaterialOptions) {
  const clip = options.panelClip;
  const uniforms: Record<string, THREE.IUniform> = {
    ...shared,
    uAlbedo: { value: options.albedo ?? fallbackAlbedo },
    uAmbientGain: shared.uAmbientGain ?? { value: 1 },
    uFogGain: shared.uFogGain ?? { value: 1 },
    uNormal: { value: options.normal ?? fallbackNormal },
    uARM: { value: options.arm ?? fallbackARM },
    uLichenAlbedo: shared.uLichenAlbedo ?? { value: fallbackAlbedo },
    uRockAlbedo: shared.uRockAlbedo ?? { value: fallbackAlbedo },
    uRockNormal: shared.uRockNormal ?? { value: fallbackNormal },
    uRockAlbedo2: shared.uRockAlbedo2 ?? { value: fallbackAlbedo },
    uMossAlbedo: shared.uMossAlbedo ?? { value: fallbackAlbedo },
    uTint: { value: options.tint.clone() },
    uNormalStrength: { value: options.normalStrength ?? 0.62 },
    uBrightness: { value: options.brightness ?? 1.0 },
    uMossBias: { value: options.mossBias ?? 1.0 },
    uUvScale: { value: options.uvScale ?? 2.0 },
    uPanelMode: { value: clip ? 1 : 0 },
    uHeightMap: { value: clip?.heightMap ?? fallbackHeight },
    uHeightBounds: { value: clip?.bounds ?? new THREE.Vector4(-1, -1, 1, 1) },
    uHeightScale: { value: clip?.heightScale ?? 1 },
    uLocalCenter: { value: clip?.localCenter ?? new THREE.Vector3() },
    uLocalExtent: { value: clip?.localExtent ?? new THREE.Vector3(1, 1, 1) },
    uPanelOrigin: { value: clip?.origin ?? new THREE.Vector3() },
    uPanelAxisX: { value: clip?.axisX ?? new THREE.Vector3(1, 0, 0) },
    uPanelAxisY: { value: clip?.axisY ?? new THREE.Vector3(0, 1, 0) },
    uPanelNormal: { value: clip?.normal ?? new THREE.Vector3(0, 0, 1) },
    uPanelScale: { value: clip?.panelScale ?? 1 },
    uPanelRelief: { value: clip?.relief ?? 0.35 },
    uPanelOffset: { value: clip?.reliefOffset ?? 0.4 },
  };
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    side: THREE.DoubleSide,
    fog: false,
    defines: {
      ...(options.linearOutput ? { LINEAR_OUTPUT: "" } : {}),
      ...(options.hostGrade ? { HOST_GRADE: "" } : {}),
      ...(options.hostDetail ? { HOST_DETAIL: "" } : {}),
      ...(options.hostAtmo ? { HOST_ATMO: "" } : {}),
    },
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
}

export function shareScanUniforms(
  light: Record<string, THREE.IUniform>,
  extra: {
    uMossCoverage: THREE.IUniform<number>;
    uMossTint: THREE.IUniform<THREE.Color>;
    uMossDryTint: THREE.IUniform<THREE.Color>;
    uMossDebug: THREE.IUniform<number>;
    uSnowLine: THREE.IUniform<number>;
    uSnowAmount: THREE.IUniform<number>;
    uScanBrightness: THREE.IUniform<number>;
    uScanDetail: THREE.IUniform<number>;
    uLichen: THREE.IUniform<number>;
    uNorthDir: THREE.IUniform<THREE.Vector2>;
    uTime: THREE.IUniform<number>;
    uRockScale: THREE.IUniform<number>;
    uRockScale2: THREE.IUniform<number>;
    uLichenScale: THREE.IUniform<number>;
    uMossScale: THREE.IUniform<number>;
    uLichenAlbedo: THREE.IUniform<THREE.Texture>;
    uWorldScale: THREE.IUniform<number>;
    /** Host detail layer (see HOST_DETAIL in the fragment). Optional: the lab
     *  page has its own moss shells and does not set these. */
    uRockAlbedo?: THREE.IUniform<THREE.Texture>;
    uRockNormal?: THREE.IUniform<THREE.Texture>;
    uRockAlbedo2?: THREE.IUniform<THREE.Texture>;
    uMossAlbedo?: THREE.IUniform<THREE.Texture>;
    uRockDetail?: THREE.IUniform<number>;
    uScanLow?: THREE.IUniform<number>;
    /** Meadow colour the backing fades into at the hand-off. */
    uHostGroundColor?: THREE.IUniform<THREE.Color>;
    /** Atmosphere-driven ambient/fog gains (host integration). */
    uAmbientGain?: THREE.IUniform<number>;
    uFogGain?: THREE.IUniform<number>;
  }
): ScanMaterialUniforms {
  return { ...light, ...extra } as ScanMaterialUniforms;
}
