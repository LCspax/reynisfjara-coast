import * as THREE from "three";

/**
 * Material for the continuous massif terrain.
 *
 * This is the deliberately slim host variant, not the lab's show material.
 * The lab version stacked the atmosphere chunk, the cascaded-shadow chunk and
 * the lighting chunk on top of eleven rock samplers, and the resulting program
 * was ~40 KB with a sampler2DArray fetch in it. On a D3D11/ANGLE driver that is
 * tens of seconds of translate+link for a surface that is only ever seen as a
 * backdrop above the meadow.
 *
 * What it keeps: triplanar bedrock (two CC0 cliff albedos), lichen crust, snow
 * on the high ground, the host's meadow colour at the foot, the host sun and
 * ambient, and a height-falloff fog that matches the beach's. What it drops:
 * the atmosphere chunk, the shadow-array lookup, and five samplers. The host
 * post pass still grades the frame, so LINEAR_OUTPUT skips three's tonemap.
 *
 * The silhouette hand-off is exact, not dithered: the fragment samples the same
 * `uHeight` texture the beach terrain does and discards below the same contour
 * the host discards above. Two surfaces on one height field therefore split the
 * pixel set with no overlapping skirt and no holes.
 */

export interface RockMaps {
  albedo: THREE.Texture | null;
  normal: THREE.Texture | null;
  arm: THREE.Texture | null;
}

export interface TerrainMaterialOptions {
  rock: RockMaps;
  rock2: RockMaps;
  /** World-space texture frequency. */
  rockScale?: number;
  rockScale2?: number;
  mossBias?: number;
  /** Discard below this height (metres). The host-owned height field decides. */
  minHeight?: number;
  /** Height field shared with the host terrain (height in r/g, 16 bit). */
  heightTexture?: THREE.Texture;
  /** Kilometres covered by heightTexture (the beach bakes 3). */
  heightSizeKm?: number;
  /** Decode range of the height texture, km. */
  heightMinKm?: number;
  heightSpanKm?: number;
  /** Host renders into a linear target and grades in post; skip tonemapping. */
  linearOutput?: boolean;
}

const VERTEX = /* glsl */ `
uniform float uWorldScale;
varying vec3 vWorld;
varying vec3 vNormal;

void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  // The massif lab works in metres. When it is dropped into a kilometre-scale
  // scene the group is scaled down; dividing here keeps every shader constant
  // (texture scales, altitude bands, fog distance) in metres.
  vWorld = world.xyz / uWorldScale;
  vNormal = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const FRAGMENT = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform vec3 uAmbientColor;
uniform vec3 uFogColor;
uniform float uFogDensityKm;
uniform float uFogScaleHeight;
uniform float uFogMaxDistance;
uniform float uFogGroundScale;
uniform vec3 uCamPos;
uniform float uExposure;
uniform float uWorldScale;

uniform sampler2D uHeight;
uniform float uTerrainSize;
uniform float uHeightMin;
uniform float uHeightSpan;
uniform float uMassifCut;

uniform sampler2D uRockAlbedo;
uniform sampler2D uRockNormal;
uniform sampler2D uRockARM;
uniform sampler2D uRockAlbedo2;
uniform sampler2D uLichenAlbedo;
uniform sampler2D uMossAlbedo;

uniform float uRockScale;
uniform float uRockScale2;
uniform float uLichenScale;
uniform float uMossBias;
uniform float uMossCoverage;
uniform vec3 uMossTint;
uniform vec3 uMossDryTint;
uniform vec3 uSnowColor;
uniform float uSnowLine;
uniform float uSnowAmount;
uniform float uScanBrightness;
uniform float uScanDetail;
uniform float uLichen;
uniform vec3 uHostGroundColor;
// The backdrop's ambient is a flat colour; the scanned blocks light through the
// atmosphere model, whose sky radiance is several times brighter. This scale
// puts both on the same footing instead of leaving pale boulders on a dark drape.
uniform float uAmbientScale;

varying vec3 vWorld;
varying vec3 vNormal;

float mHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float mNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(mHash(i), mHash(i + vec2(1.0, 0.0)), u.x),
             mix(mHash(i + vec2(0.0, 1.0)), mHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float mFbm(vec2 p) {
  return mNoise(p) * 0.53 + mNoise(p * 2.03 + 7.1) * 0.27
       + mNoise(p * 4.11 + 13.7) * 0.13 + mNoise(p * 8.07 + 2.4) * 0.07;
}

// Height of the host terrain under this fragment, metres. Same texel the beach
// shader reads, so the two surfaces agree on where the contour is.
float hostHeightM(vec2 xzKm) {
  vec2 uv = clamp(xzKm / uTerrainSize + 0.5, 0.0, 1.0);
  vec4 s = textureLod(uHeight, uv, 0.0);
  return ((s.r + s.g / 255.0) * uHeightSpan + uHeightMin) * 1000.0;
}

vec3 aces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}
vec3 srgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  vec3 p = vWorld;                       // metres
  // Exact hand-off: the host discards above this contour, we discard below it.
  if (hostHeightM(p.xz * 0.001) < uMassifCut) discard;

  vec3 N = normalize(vNormal);
  vec3 V = normalize(uCamPos - p);
  float dist = length(uCamPos - p);

  // Triplanar bedrock. |N| keeps the projection continuous through the
  // vertical/horizontal transition, and all three projections share world axes,
  // so bedding planes stay consistent across the massif.
  vec3 bw = pow(abs(N), vec3(3.0));
  bw /= max(bw.x + bw.y + bw.z, 1e-4);
  vec3 q = p + (vec3(mFbm(p.xz * 0.021 + 3.1), mFbm(p.zy * 0.019 + 7.7),
                     mFbm(p.xy * 0.023 + 1.3)) - 0.5) * 22.0;

  vec3 aX = texture2D(uRockAlbedo, q.zy * uRockScale).rgb;
  vec3 aY = texture2D(uRockAlbedo, q.xz * uRockScale).rgb;
  vec3 aZ = texture2D(uRockAlbedo, q.xy * uRockScale).rgb;
  vec3 bX = texture2D(uRockAlbedo2, q.zy * uRockScale2 + 0.23).rgb;
  vec3 bY = texture2D(uRockAlbedo2, q.xz * uRockScale2 + 0.23).rgb;
  vec3 bZ = texture2D(uRockAlbedo2, q.xy * uRockScale2 + 0.23).rgb;
  vec3 scan = mix(aX * bw.x + aY * bw.y + aZ * bw.z,
                  bX * bw.x + bY * bw.y + bZ * bw.z, 0.20);
  float armX = texture2D(uRockARM, q.zy * uRockScale).r;
  float armY = texture2D(uRockARM, q.xz * uRockScale).r;
  float armZ = texture2D(uRockARM, q.xy * uRockScale).r;
  float ao = armX * bw.x + armY * bw.y + armZ * bw.z;

  // Basalt grade: keep the scan's luminance structure, drop its warm beige.
  float lum = dot(scan, vec3(0.299, 0.587, 0.114));
  vec3 rock = mix(vec3(0.032, 0.038, 0.038), vec3(0.085, 0.095, 0.092), smoothstep(0.03, 0.30, lum));
  rock = mix(rock, vec3(0.230, 0.220, 0.190), smoothstep(0.34, 0.82, lum));
  rock *= mix(vec3(1.0), scan / max(vec3(lum), vec3(0.012)), 0.13);

  float macro = mFbm(p.xz * 0.011 + 1.7);
  float meso = mFbm(p.xz * 0.075 + 7.9);
  vec3 albedo = rock * uScanBrightness;
  albedo *= 0.68 + 0.40 * macro + 0.10 * meso;
  albedo *= 0.82 + 0.26 * smoothstep(0.05, 0.85, ao);
  albedo *= 0.90 + 0.13 * uScanDetail;
  // The scans the blocks use read a stop lighter than this continuous grade.
  // Lifting the backdrop keeps the two materials in the same family instead of
  // dark green drapes behind pale boulders.
  albedo *= 1.30;
  // A bedding rhythm keeps the backdrop from reading as one smooth cone.
  float bed = 0.5 + 0.5 * sin(p.y * 0.30 + mFbm(p.xz * 0.030 + 4.2) * 8.0);
  albedo *= mix(0.84, 1.12, bed);

  // Ledges and gullies hold moss; faces stay bare. The slope mask does the work,
  // no second material pass, and the patch field keeps it to colonies so the
  // massif does not read as one green hill.
  float slope = 1.0 - N.y;
  float mossPatch = mFbm(p.xz * 0.016 + 3.7);
  float moss = smoothstep(0.30, 0.62, mossPatch)
             * smoothstep(0.06, 0.34, slope) * smoothstep(0.02, 0.10, p.y / 340.0)
             * uMossBias;
  moss *= mix(1.0, 0.30, smoothstep(120.0, 300.0, p.y));
  moss = clamp(moss * uMossCoverage, 0.0, 0.45);
  if (moss > 0.001) {
    float mossLum = dot(texture2D(uMossAlbedo, p.xz * 0.13 + 0.17).rgb, vec3(0.299, 0.587, 0.114));
    vec3 mossCol = mix(uMossTint, uMossDryTint, smoothstep(0.35, 0.75, macro));
    mossCol *= 0.62 + 0.52 * mix(0.5, mossLum, 0.6);
    albedo = mix(albedo, mossCol, moss);
  }

  // Lichen crust on the sheltered ledges, in colonies rather than stripes.
  float lPatch = smoothstep(0.44, 0.68, mFbm(p.xz * 0.055 + 11.3) * 0.7 + mFbm(p.xz * 0.22 + 2.9) * 0.3);
  float lichen = lPatch * (0.42 + 0.58 * smoothstep(-0.05, 0.55, N.y)) * uLichen;
  lichen *= 1.0 - smoothstep(0.30, 0.72, slope);
  if (lichen > 0.001) {
    vec3 lc = texture2D(uLichenAlbedo, q.zy * uLichenScale).rgb * bw.x
            + texture2D(uLichenAlbedo, q.xz * uLichenScale).rgb * bw.y
            + texture2D(uLichenAlbedo, q.xy * uLichenScale).rgb * bw.z;
    lc *= vec3(0.78, 0.82, 0.66);
    albedo = mix(albedo, lc, clamp(lichen, 0.0, 0.55));
  }

  if (uSnowAmount > 0.001) {
    float snow = smoothstep(uSnowLine - 6.0, uSnowLine + 18.0,
                            p.y + (mFbm(p.xz * 0.034 + 5.1) - 0.5) * 48.0);
    snow *= smoothstep(0.10, 0.48, N.y) * uSnowAmount;
    snow = smoothstep(0.24, 0.62, snow);
    albedo = mix(albedo, uSnowColor * 0.95, clamp(snow, 0.0, 0.9));
  }

  // Meadow colour at the foot, so the contour is a colour hand-off rather than
  // a hard line even though the pixel split is exact.
  float toGround = 1.0 - clamp((p.y - uMassifCut) / 26.0, 0.0, 1.0);
  albedo = mix(albedo, uHostGroundColor, toGround * 0.72);

  // Host lighting: one sun and one sky term, same numbers the sand uses.
  float ndl = max(dot(N, uSunDir), 0.0);
  vec3 sun = uSunColor * uSunIntensity * ndl;
  vec3 ambient = uAmbientColor * uAmbientScale * (0.48 + 0.52 * max(N.y, 0.0));
  vec3 col = albedo * (sun + ambient);

  // Height fog, matching the beach's marine-layer falloff. Distances are km.
  float distKm = dist * 0.001;
  float camY = uCamPos.y * 0.001;
  float hKm = max(p.y * 0.001, 0.0);
  float H = max(uFogScaleHeight, 1e-4);
  // Same marine-layer boost the beach terrain and the scanned blocks apply, so
  // the backdrop and the boulders sit in the same amount of haze instead of the
  // backdrop reading as a near object behind pale distant rocks.
  float boost = uFogGroundScale * mix(0.80, 0.16, smoothstep(0.0, 0.09, hKm));
  float tau = uFogDensityKm * exp(-max(camY, 0.0) / H) * min(distKm, uFogMaxDistance) * boost;
  col = mix(col, uFogColor, 1.0 - exp(-tau));

  col = srgb(aces(col * uExposure));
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

export function createTerrainMaterial(
  shared: Record<string, THREE.IUniform>,
  options: TerrainMaterialOptions
) {
  const uniforms: Record<string, THREE.IUniform> = {
    ...shared,
    uRockAlbedo: { value: options.rock.albedo ?? fallbackAlbedo },
    uRockNormal: { value: options.rock.normal ?? fallbackNormal },
    uRockARM: { value: options.rock.arm ?? fallbackARM },
    uRockAlbedo2: { value: options.rock2.albedo ?? fallbackAlbedo },
    uLichenAlbedo: shared.uLichenAlbedo ?? { value: fallbackAlbedo },
    uMossAlbedo: shared.uMossAlbedo ?? { value: fallbackAlbedo },
    uHeight: { value: options.heightTexture ?? shared.uHeight?.value ?? null },
    uTerrainSize: { value: options.heightSizeKm ?? shared.uTerrainSize?.value ?? 3.0 },
    uHeightMin: { value: options.heightMinKm ?? -0.12 },
    uHeightSpan: { value: options.heightSpanKm ?? 0.54 },
    uMassifCut: { value: options.minHeight ?? 0 },
    uRockScale: shared.uRockScale ?? { value: options.rockScale ?? 0.075 },
    uRockScale2: shared.uRockScale2 ?? { value: options.rockScale2 ?? 0.20 },
    uLichenScale: shared.uLichenScale ?? { value: 0.62 },
    uMossBias: { value: options.mossBias ?? 1.0 },
    uSnowColor: shared.uSnowColor ?? { value: new THREE.Color(0.74, 0.78, 0.82) },
    uHostGroundColor: shared.uHostGroundColor ?? { value: new THREE.Color(0.09, 0.11, 0.05) },
    uAmbientScale: { value: 3.6 },
  };
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    side: THREE.FrontSide,
    fog: false,
    defines: options.linearOutput ? { LINEAR_OUTPUT: "" } : {},
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
}
