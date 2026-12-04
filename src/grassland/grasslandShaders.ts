import { ATMOSPHERE_GLSL } from "../atmosphere";
import { SHADOW_GLSL } from "../scene/shadow/shadowChunk";

/**
 * Shared procedural field sampling. The height map's red channel is terrain
 * elevation in metres and green is the vegetation mask. Every grass blade and
 * the terrain colour read the same texel, which is the single source of truth
 * for "where the ground is" and "does grass grow here".
 */
export const FIELD_HEADER = /* glsl */ `
uniform sampler2D uHeightMap;
uniform vec2 uMapOrigin;
uniform float uMapSize;

vec4 sampleField(vec2 worldXZ) {
  vec2 uv = (worldXZ - uMapOrigin) / uMapSize;
  uv = clamp(uv, vec2(0.0006), vec2(0.9994));
  return texture2D(uHeightMap, uv);
}
`;

export const NOISE_GLSL = /* glsl */ `
const float GRASS_TAU = 6.28318530718;

float grassHash12(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float grassNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(grassHash12(i), grassHash12(i + vec2(1.0, 0.0)), u.x),
    mix(grassHash12(i + vec2(0.0, 1.0)), grassHash12(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float grassFbm(vec2 p) {
  return grassNoise(p) * 0.53
       + grassNoise(p * 2.04 + vec2(7.1, 3.3)) * 0.27
       + grassNoise(p * 4.11 + vec2(13.7, 9.2)) * 0.13
       + grassNoise(p * 8.07 + vec2(2.4, 17.9)) * 0.07;
}
`;

export const GRASS_VERTEX = /* glsl */ `
${FIELD_HEADER}
${NOISE_GLSL}

uniform float uTime;
uniform vec2 uCamPos;
uniform vec2 uWindDir;
uniform float uWindStrength;
uniform float uWindSpeed;
uniform float uWaveLength;
uniform float uGust;
uniform float uFlutter;
uniform float uCoverage;
uniform float uDensity;
uniform float uHeightScale;
uniform float uWidthScale;
uniform float uHeightBoost;
uniform float uWidthBoost;
uniform float uRootSink;
uniform float uMinDistance;
uniform float uMaxDistance;
uniform float uFadeStart;
uniform vec3 uWorldOrigin;
uniform float uUnitScale;
uniform float uTileCellSize;
uniform float uTileRotation;
uniform float uTileFlip;
uniform vec2 uTileOffset;
uniform float uTileSeed;
/** Pixels per metre of height at one metre, from the projection and viewport. */
uniform float uProjScale;

attribute vec2 aRoot;
attribute vec4 aParams;
attribute float aT;
attribute float aBladePhase;
/** Species selector, 0..1, fixed per clump (see the species block in main()). */
attribute float aType;

varying vec3 vWorld;
varying vec3 vN;
varying float vT;
varying float vRandom;
varying float vWave;
varying float vDist;
varying float vMask;
varying float vHeight;
varying float vVigor;
varying float vType;

void main() {
  // The tile's shared root pattern is rotated, mirrored and shifted by uniforms
  // set on the CPU for each draw. Wrapping keeps density uniform at the edges;
  // the small deterministic jitter breaks the last repeating clump shapes.
  float safeCell = max(uTileCellSize, 1.0);
  vec2 halfCell = vec2(safeCell * 0.5);
  vec2 localRoot = aRoot;
  if (uTileFlip > 0.5) localRoot.x = -localRoot.x;
  float cs = cos(uTileRotation);
  float sn = sin(uTileRotation);
  localRoot = mat2(cs, -sn, sn, cs) * localRoot;
  localRoot = mod(localRoot + uTileOffset + halfCell, safeCell) - halfCell;
  float jitterA = fract(sin(dot(localRoot + vec2(uTileSeed), vec2(12.9898, 78.233))) * 43758.5453);
  float jitterB = fract(sin(dot(localRoot.yx - vec2(uTileSeed), vec2(39.346, 11.135))) * 24634.6345);
  localRoot += (vec2(jitterA, jitterB) - 0.5) * safeCell * 0.045;
  localRoot = mod(localRoot + halfCell, safeCell) - halfCell;

  vec4 tileRoot = modelMatrix * vec4(localRoot.x, 0.0, localRoot.y, 1.0);
  vec2 worldRoot = tileRoot.xz;
  vec4 field = sampleField(worldRoot);
  float mask = clamp(field.g * uCoverage, 0.0, 1.0);
  float distRoot = length(worldRoot - uCamPos);
  float lodScale = 1.0 - smoothstep(uFadeStart, uMaxDistance, distRoot);

  // Density and the bare-sand mask are resolved in the vertex shader, so no
  // fragment work is paid for discarded grass and no CPU per-blade placement is
  // needed when the coverage slider moves.
  //
  // Short grass covers less screen area, so its sparse zones become visible even
  // when blade count is unchanged. Compensate with a bounded density boost, and
  // modulate it with metre-scale interference so the extra clumps form irregular
  // tufts instead of filling a regular lattice.
  float densityComp = clamp(0.34 / max(uHeightScale, 0.08), 1.0, 1.8);
  float scatter = sin(worldRoot.x * 1.37 + sin(worldRoot.y * 0.41) * 2.2)
                * sin(worldRoot.y * 1.91 + cos(worldRoot.x * 0.33) * 2.6);
  float densityJitter = 0.78 + 0.22 * scatter;
  // The survival draw must NOT reuse the random that drives the blade tint.
  // When it did, a sparse patch kept only the clumps below the threshold, and
  // those are systematically the dark-green end of the palette: density and hue
  // became correlated, so every place where the mask dipped turned into a dark
  // rectangle of grass with a hard edge. Two independent draws keep the colour
  // distribution identical at every density.
  float keepRand = fract(aParams.w * 7.3127 + 0.371);
  float keep = step(keepRand, mask * uDensity * densityComp * densityJitter);
  // Nothing grows on water, on the wet sand below the storm ridge, or outside the
  // baked field (the texture clamps at its edge, so a far tile used to inherit the
  // border's mask and height and hang over the sea).
  bool offField = abs(worldRoot.x) > 396.0 || abs(worldRoot.y) > 396.0;
  if (keep < 0.5 || offField || field.r < 0.9 || distRoot < uMinDistance || lodScale < 0.015) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  // Three species share the sward, chosen per clump so a single patch holds all
  // of them: tall marram on the dune crests, mid fescue through the sward, and a
  // short dry sedge in the hollows. Height used to be one number with a +/-20 %
  // jitter, which is why the meadow read as one species of one height.
  float species = aType;
  float speciesHeight = species < 0.34
    ? mix(1.34, 1.72, species / 0.34)              // marram: long, whippy
    : species < 0.76
      ? mix(1.02, 1.24, (species - 0.34) / 0.42)   // fescue
      : mix(0.52, 0.74, (species - 0.76) / 0.24);  // dry sedge: short
  float speciesWidth = species < 0.34
    ? mix(0.74, 0.90, species / 0.34)
    : species < 0.76
      ? mix(0.96, 1.08, (species - 0.34) / 0.42)
      : mix(1.14, 1.38, (species - 0.76) / 0.24);

  float yaw = aParams.z;
  float cy = cos(yaw);
  float sy = sin(yaw);
  vec2 localXZ = vec2(
    cy * position.x - sy * position.z,
    sy * position.x + cy * position.z
  );
  // Geometry is authored on a unit-height plant. A fixed 0.38 horizontal scale
  // keeps a 30 cm blade only 3-5 mm wide while preserving a ~25 cm clump
  // footprint; scaling xz by full plant height made the tufts too tight and the
  // blades too broad.
  localXZ *= uWidthScale * aParams.y * speciesWidth * uWidthBoost * 0.38 * lodScale;

  // Broad growth vigour is baked into the field's alpha channel. It makes tall
  // and short swaths several metres wide instead of a perfectly uniform lawn.
  float vigour = mix(0.58, 1.48, field.a);

  float bladeHeight = position.y * uHeightScale * aParams.x * speciesHeight * uHeightBoost * vigour * lodScale;
  float heightM = max(bladeHeight, 0.025);

  // Footprint cull.
  //
  // A clump whose on-screen height falls under ~1.7 px is not a clump any more,
  // it is a single speck, and a slope covered in specks reads as a halftone
  // screen of dots over the moss - the "网点" report. Shrinking with distance
  // (lodScale) only makes that worse: the geometry keeps getting smaller and
  // still lands on one pixel. Cull on the PROJECTED size instead, so the field
  // ends exactly where a blade stops covering a pixel, and let the ground
  // shader's canopy average take over there (it already ramps in from 38 m).
  float pixelHeight = heightM * uProjScale / max(length(worldRoot - uCamPos), 0.05);
  if (pixelHeight < 1.7) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  vec3 world = vec3(worldRoot.x, field.r - uRootSink, worldRoot.y);
  world.xz += localXZ;
  world.y += bladeHeight;

  // One world-space gust field drives every blade. The per-blade phase only adds
  // flutter; the gust front itself is coherent across all tiles.
  float phase = dot(worldRoot, uWindDir) * GRASS_TAU / max(uWaveLength, 0.5)
              - uTime * uWindSpeed * GRASS_TAU / max(uWaveLength, 0.5);
  phase += aParams.w * GRASS_TAU + aBladePhase * 0.65;
  float wave = sin(phase);
  float front = pow(0.5 + 0.5 * sin(phase - 1.05), 3.0);
  float flutter = sin(uTime * (4.1 + aBladePhase * 5.7) + aParams.w * 21.0 + aBladePhase * 2.3);

  float flex = aT * aT;
  float pulse = 0.26 + uGust * (0.26 + 0.28 * wave + 0.34 * front);
  float bendM = heightM * uWindStrength * flex * pulse;
  bendM += heightM * 0.040 * uWindStrength * uFlutter * flex * flutter;
  bendM = min(bendM, heightM * 0.92);

  vec2 crossDir = vec2(-uWindDir.y, uWindDir.x);
  world.xz += uWindDir * bendM * 0.82;
  world.xz += crossDir * bendM * 0.16 * uFlutter * flutter;
  // Approximate arc-length preservation: the tip lowers when it bends.
  world.y -= (bendM * bendM) / (2.0 * heightM) * 0.34;

  vec3 worldNormal = normalize(mat3(modelMatrix) * normal);
  worldNormal = normalize(mix(worldNormal, vec3(0.0, 1.0, 0.0), 0.78));
  worldNormal = normalize(worldNormal + vec3(uWindDir.x, 0.0, uWindDir.y) * (bendM / heightM) * 0.55);

  vec3 hostWorld = uWorldOrigin + world * uUnitScale;
  vWorld = hostWorld;
  vN = worldNormal;
  vT = aT;
  vRandom = aParams.w;
  vWave = wave;
  vDist = distRoot;
  vMask = mask;
  vHeight = heightM;
  vVigor = field.a;
  vType = species;

  gl_Position = projectionMatrix * viewMatrix * vec4(hostWorld, 1.0);
}
`;

export const GRASS_FRAGMENT = /* glsl */ `
${SHADOW_GLSL}
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
${ATMOSPHERE_GLSL}
uniform vec3 uFogColor;
uniform float uGrassFogDensity;
uniform vec3 uCamWorld;
uniform vec3 uBaseColor;
uniform vec3 uTipColor;
uniform vec3 uDryColor;
uniform vec3 uCanopyColor;
uniform float uWindStrength;
uniform float uManualGrade;
uniform float uExposure;
uniform float uGrassAmbientGain;

varying vec3 vWorld;
varying vec3 vN;
varying float vT;
varying float vRandom;
varying float vWave;
varying float vDist;
varying float vMask;
varying float vHeight;
varying float vVigor;
varying float vType;

vec3 grassAces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 grassSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  vec3 V = normalize(uCamWorld - vWorld);
  vec3 N = normalize(vN);
  if (dot(N, V) < 0.0) N = -N;

  float tipMix = smoothstep(0.05, 1.0, vT);
  vec3 tint = mix(vec3(0.82, 0.92, 0.76), vec3(1.12, 1.03, 0.79), vRandom);
  vec3 col = mix(uBaseColor * tint * 0.82, uTipColor * tint, tipMix * 0.74);

  // Species colour. Marram keeps the cold grey-green of the dune crests; dry
  // sedge is the ochre group and is the only one allowed to go straw-coloured.
  float marram = 1.0 - smoothstep(0.24, 0.40, vType);
  float sedge = smoothstep(0.72, 0.90, vType);
  col = mix(col, col * vec3(0.86, 1.02, 0.90), marram * 0.55);
  col = mix(col, mix(col, uDryColor * tint, 0.62) * vec3(1.06, 1.0, 0.88), sedge * 0.75);

  float dry = smoothstep(0.72, 0.98, vRandom) * smoothstep(0.45, 0.95, vT);
  col = mix(col, uDryColor * tint, dry * 0.42);
  col = mix(col, col * vec3(1.10, 1.04, 0.84), smoothstep(0.58, 0.92, vVigor) * 0.30);

  // Distance dissolve.
  //
  // Past ~15 m one clump covers one or two pixels, and a clump left at its own
  // palette colour is a BRIGHT speck: the tips (#879059) and the dry sedge
  // (#9d8555) are far lighter than the moss they stand in, so a few thousand of
  // them read as a halftone screen of dots over the ground - the "网点" report.
  // The terrain under them already fades to its canopy average at this range, so
  // the blades have to dissolve into the SAME colour instead of fighting it.
  // After this the far field is a continuous mat and the dots disappear.
  float farBlend = smoothstep(12.0, 55.0, vDist) * 0.90;
  col = mix(col, uCanopyColor, farBlend);

  // The gust is visible not only in silhouette but as a travelling sheen across
  // the canopy, which is what makes the wave legible on distant fields.
  col *= 1.0 + vWave * uWindStrength * (0.08 + vT * 0.16);

  float ndl = max(dot(N, uSunDir), 0.0);
  float sky = 0.55 + 0.45 * max(N.y, 0.0);
  float rootAo = mix(0.90, 1.0, smoothstep(0.0, 0.20, vT));
  // Light the blades with the same sky the sand uses. This used to be a
  // hand-rolled day/night lerp keyed on sun elevation, and at civil dusk it
  // collapsed to almost zero while the ground was still in blue-hour light -
  // every blade turned into a black stroke, and a dense clump read as one black
  // mass. atmoAmbient() is the function the terrain, water and massif already
  // light themselves with, so grass and ground can no longer disagree.
  vec3 skyAmb = atmoAmbient(uSunElevation) * uGrassAmbientGain;
  vec3 light = skyAmb * sky + uSunColor * uSunIntensity * ndl;
  col *= light * rootAo;

  // Backlit canopy: when the sun lies beyond the grass, -V points roughly toward
  // it. That is the transmission term that makes a low sun turn the tips golden.
  float backlight = pow(max(dot(-V, uSunDir), 0.0), 1.7) * vT;
  col += uSunColor * uSunIntensity * mix(uTipColor, vec3(1.0, 0.86, 0.48), 0.45) * backlight * 0.15;

  float fog = 1.0 - exp(-pow(max(vDist - 12.0, 0.0) * uGrassFogDensity, 1.32));
  col = mix(col, uFogColor, clamp(fog, 0.0, 0.92));

  if (uManualGrade > 0.5) {
    gl_FragColor = vec4(grassSrgb(grassAces(col * uExposure)), 1.0);
    return;
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export const TERRAIN_VERTEX = /* glsl */ `
varying vec3 vWorld;
varying vec3 vN;

void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

export const TERRAIN_FRAGMENT = /* glsl */ `
${FIELD_HEADER}
${NOISE_GLSL}
${SHADOW_GLSL}

uniform float uTime;
uniform float uCoverage;
uniform vec2 uWindDir;
uniform float uWindStrength;
uniform float uWindSpeed;
uniform float uWaveLength;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform vec3 uAmbientColor;
uniform vec3 uFogColor;
uniform float uGrassFogDensity;
uniform vec3 uCamWorld;
uniform vec3 uSandColor;
uniform vec3 uSandLight;
uniform vec3 uGrassDark;
uniform vec3 uGrassLight;
uniform vec3 uGrassDry;
uniform vec3 uRockColor;
uniform sampler2D uMossAlbedo;
uniform sampler2D uMossNormal;
uniform sampler2D uMossRoughness;
uniform sampler2D uMossAO;
uniform sampler2D uSoilAlbedo;
uniform sampler2D uSoilNormal;
uniform sampler2D uSoilARM;
uniform sampler2D uMudAlbedo;
uniform sampler2D uMudNormal;
uniform sampler2D uMudARM;
uniform float uPbrStrength;
uniform float uPbrNormalStrength;
uniform float uPbrReady;

varying vec3 vWorld;
varying vec3 vN;

void main() {
  vec3 V = normalize(uCamWorld - vWorld);
  float dist = length(uCamWorld - vWorld);
  vec2 w = vWorld.xz;
  vec4 field = sampleField(w);
  float mask = clamp(field.g * uCoverage, 0.0, 1.0);

  float broad = grassFbm(w * 0.024 + vec2(3.7, 8.1));
  float medium = grassNoise(w * 0.17 + vec2(4.2, 1.9));
  float fine = grassNoise(w * 1.37 + vec2(9.3, 2.7));

  // Fine granularity is only resolved close by; fading it avoids aliasing the
  // distant plain into noise.
  float nearDetail = 1.0 - smoothstep(35.0, 145.0, dist);
  float grain = mix(0.5, fine, nearDetail);

  vec3 sand = mix(uSandColor, uSandLight, grain * 0.65 + medium * 0.35);
  sand *= mix(0.78, 1.18, grassHash12(floor(w * 8.0)));

  vec3 grass = mix(uGrassDark, uGrassLight, medium * 0.55 + broad * 0.28 + grain * 0.17);
  float dryPatch = smoothstep(0.54, 0.82, grassFbm(w * 0.037 + vec2(11.3, 4.8)));
  grass = mix(grass, uGrassDry, dryPatch * 0.36);
  grass = mix(grass, uGrassDry * 0.92, smoothstep(0.62, 0.92, field.a) * 0.23);

  // Directional micro-structure: this is terrain shading, not a photo card. It
  // fills the gaps between real blades and dissolves naturally with distance.
  vec2 crossDir = vec2(-uWindDir.y, uWindDir.x);
  float bladeGrain = grassNoise(vec2(dot(w, uWindDir) * 4.3, dot(w, crossDir) * 31.0));
  grass *= mix(0.86, 1.13, bladeGrain * nearDetail + 0.44 * (1.0 - nearDetail));

  float phase = dot(w, uWindDir) * GRASS_TAU / max(uWaveLength, 0.5)
              - uTime * uWindSpeed * GRASS_TAU / max(uWaveLength, 0.5);
  float wave = sin(phase);
  float front = pow(0.5 + 0.5 * sin(phase - 1.05), 3.0);
  grass *= 1.0 + uWindStrength * mask * (wave * 0.12 + front * 0.075);

  // Ground under a dense canopy is starved of skylight. Without this dark base
  // the pale terrain shines between blades and the field reads as sparse stalks
  // on a lawn rather than a deep volume of grass.
  float underCanopy = smoothstep(0.28, 0.95, mask) * (1.0 - smoothstep(38.0, 170.0, dist));
  grass *= 1.0 - underCanopy * 0.34;

  // The procedural field only says where vegetation can grow. Break that edge up
  // with two extra scales of noise so moss fingers into soil and isolated moss
  // islands survive instead of following the low-frequency mask contour.
  float fringe = grassNoise(w * 0.73 + vec2(5.7, 2.3)) * 0.64
               + grassNoise(w * 3.10 + vec2(11.1, 7.9)) * 0.36;
  float lobe = grassNoise(w * 0.21 + vec2(1.8, 12.4)) * 0.58
             + grassNoise(w * 1.15 + vec2(8.2, 3.5)) * 0.42;
  float mossMask = smoothstep(
    0.24,
    0.72,
    mask + (fringe - 0.5) * 0.60 + (lobe - 0.5) * 0.38 + (medium - 0.5) * 0.08
  );
  // Small soil windows inside the moss mat read as exposed peat pockets rather
  // than a painted boundary. Grass blades still emerge from them if the field mask
  // allows, which ties the texture blend back to real geometry.
  float fleck = grassNoise(w * 1.83 + vec2(4.1, 9.8)) * 0.64
              + grassNoise(w * 5.21 + vec2(13.6, 2.2)) * 0.36;
  float soilWindow = smoothstep(0.66, 0.82, fleck) * smoothstep(0.30, 0.64, mossMask);
  mossMask = clamp(mossMask - soilWindow * 0.68, 0.0, 1.0);

  float pbrBlend = clamp(uPbrStrength * uPbrReady, 0.0, 1.0);
  vec2 uvMoss = w * 0.52;
  // Rotate the two soil sets against each other and against the moss grid.
  mat2 soilRotation = mat2(0.938, -0.347, 0.347, 0.938);
  mat2 mudRotation = mat2(0.766, -0.643, 0.643, 0.766);
  vec2 uvSoil = soilRotation * w * 0.48;
  vec2 uvMud = mudRotation * w * 0.43;

  vec3 mossTex = texture2D(uMossAlbedo, uvMoss).rgb;
  vec3 farmTex = texture2D(uSoilAlbedo, uvSoil).rgb;
  vec3 mudTex = texture2D(uMudAlbedo, uvMud).rgb;
  // Dark wet humus dominates; ploughed farm soil only contributes dry variation.
  float soilWet = clamp(0.72 + (broad - 0.5) * 0.36 + (medium - 0.5) * 0.10, 0.44, 0.96);
  vec3 soilTex = mix(farmTex, mudTex, soilWet);

  mossTex *= mix(vec3(1.0), vec3(1.05, 1.02, 0.85), dryPatch * 0.65);
  mossTex *= 0.86 + broad * 0.28;
  soilTex *= 0.84 + broad * 0.28;

  vec3 mossSurface = mix(grass, mossTex * 0.94, pbrBlend * 0.82);
  vec3 soilSurface = mix(sand, soilTex * 0.90, pbrBlend * 0.88);

  // A damp, darker rim on the soil side where moss advances over it. This is the
  // visual cue that sells the transition as an organic edge rather than a lerp.
  float edgeBand = smoothstep(0.18, 0.42, mossMask) * (1.0 - smoothstep(0.55, 0.82, mossMask));
  soilSurface *= 1.0 - edgeBand * 0.24;
  mossSurface *= mix(0.88, 1.0, smoothstep(0.12, 0.46, mossMask));

  vec3 albedo = mix(soilSurface, mossSurface, mossMask);

  // A narrow peat/litter tongue between both materials. This avoids a direct
  // green-to-black step and mimics the dead thatch that collects where moss
  // advances over wet soil.
  float tongue = smoothstep(0.08, 0.34, mossMask) * (1.0 - smoothstep(0.50, 0.86, mossMask));
  float tongueGrain = grassNoise(w * 2.35 + vec2(6.7, 1.4)) * 0.62
                    + grassNoise(w * 6.10 + vec2(2.8, 14.6)) * 0.38;
  vec3 peat = mix(soilSurface * 0.94, mix(mossSurface * 0.72, uGrassDry, 0.58), 0.46);
  peat *= mix(0.78, 1.10, tongueGrain);
  albedo = mix(albedo, peat, tongue * 0.46);

  // At 60 m and beyond individual blades are sub-pixel. The terrain has to carry
  // the averaged canopy colour there, otherwise the LOD switch exposes dark
  // gravel between grass rings as a hard band.
  float farCanopy = smoothstep(38.0, 145.0, dist);
  vec3 canopyAverage = mix(uGrassDark, uGrassLight, 0.58) * 0.92;
  albedo = mix(albedo, canopyAverage, smoothstep(0.06, 0.72, mask) * farCanopy * 0.82);

  float slope = 1.0 - clamp(abs(vN.y), 0.0, 1.0);
  float rockiness = smoothstep(0.23, 0.55, slope);
  float highGround = smoothstep(34.0, 58.0, field.r + broad * 6.0);
  float rockMask = max(rockiness, highGround * 0.58);
  albedo = mix(albedo, uRockColor * mix(0.72, 1.12, medium), rockMask);

  vec3 N = normalize(vN);
  if (dot(N, V) < 0.0) N = -N;

  // Blend the tangent-space normals in the same weight as the albedo, then apply
  // them in the terrain's world-space tangent frame. The high-frequency normal is
  // faded out with distance to prevent sparkle on the far plain.
  float normalFade = 1.0 - smoothstep(28.0, 165.0, dist) * 0.72;
  float normalStrength = pbrBlend * uPbrNormalStrength * normalFade * (1.0 - rockMask);
  vec3 mossNormalTS = texture2D(uMossNormal, uvMoss).xyz * 2.0 - 1.0;
  vec3 farmNormalTS = texture2D(uSoilNormal, uvSoil).xyz * 2.0 - 1.0;
  vec3 mudNormalTS = texture2D(uMudNormal, uvMud).xyz * 2.0 - 1.0;
  vec3 soilNormalTS = normalize(mix(farmNormalTS, mudNormalTS, soilWet));
  vec2 normalXY = mix(soilNormalTS.xy, mossNormalTS.xy, mossMask);
  vec3 tangent = normalize(vec3(1.0, 0.0, 0.0) - N * N.x + vec3(0.0001));
  vec3 bitangent = normalize(cross(N, tangent));
  N = normalize(N + tangent * normalXY.x * normalStrength + bitangent * normalXY.y * normalStrength);

  float mossRoughness = texture2D(uMossRoughness, uvMoss).r;
  float soilRoughness = mix(
    texture2D(uSoilARM, uvSoil).g,
    texture2D(uMudARM, uvMud).g,
    soilWet
  );
  float roughness = mix(1.0, mix(soilRoughness, mossRoughness, mossMask), pbrBlend * 0.92);
  float mossAO = texture2D(uMossAO, uvMoss).r;
  float soilAO = mix(texture2D(uSoilARM, uvSoil).r, texture2D(uMudARM, uvMud).r, soilWet);
  float ambientOcclusion = mix(1.0, mix(soilAO, mossAO, mossMask), pbrBlend * 0.90);

  float ndl = max(dot(N, uSunDir), 0.0);
  // The meadow is where the massif's shadow actually lands, so it has to receive:
  // a shadowed field next to a shadowed mountain is the thing that reads as one
  // surface instead of two layers. vWorld is in the HOST's units (km for the
  // beach), which is exactly what the cascades are built in.
  float sunVis = sunShadow(vWorld, dist, vec3(0.0, 1.0, 0.0));
  float sky = 0.56 + 0.44 * max(N.y, 0.0);
  vec3 ambient = uAmbientColor * sky * ambientOcclusion * shadowSky(sunVis);
  vec3 sunlight = uSunColor * uSunIntensity * ndl * mix(0.84, 1.0, ambientOcclusion) * sunVis;
  vec3 col = albedo * (ambient + sunlight);

  // Cheap highlight tied to the packed roughness; enough to show the difference
  // between damp soil and dry moss without turning the field into wet plastic.
  vec3 H = normalize(V + uSunDir);
  float rough = clamp(mix(roughness, 1.0, rockMask), 0.22, 1.0);
  float specPower = mix(78.0, 7.0, rough);
  float spec = pow(max(dot(N, H), 0.0), specPower) * (1.0 - rough) * 0.12;
  col += uSunColor * uSunIntensity * spec;

  float fog = 1.0 - exp(-pow(max(dist - 10.0, 0.0) * uGrassFogDensity, 1.28));
  col = mix(col, uFogColor, clamp(fog, 0.0, 0.97));

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export const SKY_VERTEX = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  vec4 world = modelMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

export const SKY_FRAGMENT = /* glsl */ `
${NOISE_GLSL}

uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uHorizonColor;
uniform vec3 uZenithColor;
uniform vec3 uFogColor;
uniform float uSunIntensity;

varying vec3 vDir;

void main() {
  vec3 d = normalize(vDir);
  float height = clamp(d.y, 0.0, 1.0);
  vec3 col = mix(uHorizonColor, uZenithColor, pow(height, 0.52));
  col = mix(uFogColor, col, smoothstep(-0.03, 0.18, d.y));

  float mu = clamp(dot(d, uSunDir), -1.0, 1.0);
  float sunGlow = pow(max(mu, 0.0), 18.0) * 0.12 + pow(max(mu, 0.0), 240.0) * 0.28;
  float disc = smoothstep(0.99962, 0.99986, mu);
  col += uSunColor * (sunGlow + disc * 0.85) * uSunIntensity;

  // A very thin high veil, not a volumetric cloud layer: it breaks the otherwise
  // perfect gradient and gives the horizon direction.
  vec2 p = d.xz / (max(d.y, 0.02) + 0.26);
  float veil = grassFbm(p * 2.7 + vec2(3.1, 8.4));
  veil = smoothstep(0.53, 0.78, veil) * smoothstep(0.01, 0.22, d.y) * 0.19;
  col = mix(col, uFogColor * 1.15, veil);

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;
