import * as THREE from "three";
import { TERRAIN_SIZE, NEAR_HALF } from "./constants";
import type { BeachParams } from "./params";
import { buildBubbleTexture, buildCausticTexture, buildFoamTexture, buildWaveNormalTexture } from "./textures";
import { TERRAIN_FRAGMENT, TERRAIN_FRAGMENT_LITE, TERRAIN_VERTEX } from "./terrainShader";
import { WATER_FRAGMENT, WATER_FRAGMENT_LITE, WATER_VERTEX } from "./waterShader";
import { createGroundTextureSet, type GroundTextureSet } from "./groundTextures";

export interface MaterialBundle {
  terrain: THREE.ShaderMaterial;
  water: THREE.ShaderMaterial;
  waterFar: THREE.ShaderMaterial;
  foam: THREE.Texture;
  bubble: THREE.DataTexture;
  caustic: THREE.DataTexture;
  waveNormal: THREE.DataTexture;
  ground: GroundTextureSet;
}

export interface MaterialOptions {
  /**
   * Build with the placeholder fragment stages instead of the full sand/water
   * shaders. The full stages are ~120-140 KB of GLSL and some drivers take tens
   * of seconds to link them; starting on the placeholders keeps the first frame
   * off that critical path (app.ts warms the real programs and swaps them in).
   */
  liteFragment?: boolean;
}

/**
 * Build the three ShaderMaterials. All tunables live in uniforms so changing a
 * slider never recompiles a program; textures are created once and shared.
 */
export function createBeachMaterials(
  heightTex: THREE.Texture,
  params: BeachParams,
  atmoUniforms: Record<string, THREE.IUniform> = {},
  options: MaterialOptions = {}
): MaterialBundle {
  const foam = buildFoamTexture();
  const bubble = buildBubbleTexture();
  const caustic = buildCausticTexture();
  const waveNormal = buildWaveNormalTexture();
  const ground = createGroundTextureSet();

  // Diagnostic views are compiled out by default. Each `if (uDebugView ...)`
  // block is a full shading return, and the driver has to translate all of them
  // for every program even when the slider is at 0. `?debug=1` (or any non-zero
  // debugView param) brings them back.
  const debugViews =
    new URLSearchParams(location.search).has("debug") || params.debugView !== 0;
  const debugDefines = debugViews ? { DEBUG_VIEWS: "" } : {};

  const shared = {
    // Height in r/g, signed shore distance in b/a: one texture, one sampler.
    // The beach fragment stage sits at the 16-unit limit (see heightField.ts).
    uHeight: { value: heightTex },
    uTerrainSize: { value: TERRAIN_SIZE },
    uSeaLevel: { value: 0 },
    uTime: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunColor: { value: new THREE.Color(1, 1, 1) },
    uSunIntensity: { value: 1 },
    uCamPos: { value: new THREE.Vector3() },
    uRadPerPx: { value: 0 },
    uExposure: { value: 1.05 },
    uCloudWeather: { value: null as THREE.Texture | null },
    uCloudOffset: { value: new THREE.Vector2() },
    uCloudFeature: { value: 35 },
    uCloudCoverage: { value: 0.5 },
    uCloudShadow: { value: 0 },
    uCloudMidAlt: { value: 2.6 },
    // Where the scanned massif replaces the host terrain. Zero radius keeps the
    // original ground; app.ts fills these when the massif is ready.
    uMassifCenter: { value: new THREE.Vector2(0, 0) },
    uMassifRadius: { value: 0 },
    uMassifCut: { value: 0 },
    uMassifFade: { value: 0 },

    uFoamTex: { value: foam },
    uBubbleTex: { value: bubble },
    uCausticTex: { value: caustic },
    uWaveNormalTex: { value: waveNormal },
    uSandTex: { value: ground.sand },
    uSandNormalTex: { value: ground.sandNormal },
    uGravelTex: { value: ground.gravel },
    uGravelNormalTex: { value: ground.gravelNormal },
    uMossTex: { value: ground.moss },
    uMossNormalTex: { value: ground.mossNormal },
    uRockTex: { value: ground.rock },
    uRockNormalTex: { value: ground.rockNormal },

    uShallowColor: { value: new THREE.Color(params.shallowColor) },
    uMidColor: { value: new THREE.Color(params.midColor) },
    uDeepColor: { value: new THREE.Color(params.deepColor) },
    uShallowDepth: { value: params.shallowDepth * 0.001 },
    uDeepDepth: { value: params.deepDepth * 0.001 },
    uWaterAbsorb: { value: params.waterAbsorb },
    uTurbidity: { value: params.turbidity },
    uReflectivity: { value: params.reflectivity },
    uSunSpec: { value: params.sunSpec },
    // planar reflection of the whole scene (sky, clouds, sand, future rocks)
    uReflTex: { value: null as THREE.Texture | null },
    uReflMatrix: { value: new THREE.Matrix4() },
    uReflStrength: { value: 0 },
    // Screen-space reflection: a half-res copy of the opaque frame, its linear
    // camera distance packed into alpha, and the matrix that projects a world
    // point into it.
    uSsrTex: { value: null as THREE.Texture | null },
    uSsrVP: { value: new THREE.Matrix4() },
    uSsrEnabled: { value: 0 },

    // wave groups: primary swell, mid-scale shape, surface detail, crest shape
    uSwellAmp: { value: params.swellAmp },
    uSwellWL: { value: params.swellWavelength },
    uSwellPeriod: { value: params.swellPeriod },
    uSwellDir: { value: THREE.MathUtils.degToRad(params.swellDirection) },
    uMidAmp: { value: params.midAmp },
    uMidWL: { value: params.midWavelength },
    uMidDir: { value: THREE.MathUtils.degToRad(params.midDirOffset) },
    uMidSpeed: { value: params.midSpeed },
    uShoal: { value: params.shoal },
    uCrestChop: { value: params.crestChop },
    uCrestSharp: { value: params.crestSharp },
    uCrestBreak: { value: params.crestBreak },
    uDetailNormal: { value: params.detailNormal },
    uDetailFreq: { value: params.detailFreq },
    uDetailSpeed: { value: params.detailSpeed },
    uFoamCrest: { value: params.foamCrest },

    // surf: one bore per swell period, phase-locked to the open-sea swell
    uSurfWidth: { value: params.surfWidth * 0.001 },
    uSurfAmp: { value: params.surfAmp },
    uRunupAmp: { value: params.runupAmp },
    uSwashRetreat: { value: params.swashRetreat },
    uSwashPeakDelay: { value: params.swashPeakDelay },
    uWetRecovery: { value: params.wetRecovery },
    uWetBand: { value: params.wetBand * 0.001 },
    uFoamLinger: { value: params.foamLinger },
    uFoamAmount: { value: params.foamAmount },
    uFoamScale: { value: params.foamScale },
    uFoamSpeed: { value: params.foamSpeed },
    uFoamCoverage: { value: params.foamCoverage },

    uDryColor: { value: new THREE.Color(params.dryColor) },
    uWetColor: { value: new THREE.Color(params.wetColor) },
    uGrassColor: { value: new THREE.Color(params.grassColor) },
    uMossColor: { value: new THREE.Color(params.mossColor) },
    uGravelColor: { value: new THREE.Color(params.gravelColor) },
    uRockColor: { value: new THREE.Color(params.rockColor) },
    uSnowColor: { value: new THREE.Color(params.snowColor) },
    uSnowLine: { value: params.snowLine },
    uSnowAmount: { value: params.snowAmount },
    uDryRoughness: { value: params.dryRoughness },
    uWetRoughness: { value: params.wetRoughness },
    uSandNormal: { value: params.sandNormal },
    uSandScale: { value: params.sandScale },
    uCaustic: { value: params.caustic },
    uDebugView: { value: params.debugView },

    uNear: { value: 1 },
    uNearHalf: { value: NEAR_HALF },
    uOrigin: { value: new THREE.Vector2() },
    // Sun elevation / fog / underwater state: one shared object, updated once
    // per frame by app.ts.
    ...atmoUniforms,
  };

  const terrain = new THREE.ShaderMaterial({
    // Named so a driver log ("Shader Error ... Material Name:") points at a
    // material instead of at "ShaderMaterial".
    name: "beach-terrain",
    uniforms: { ...shared },
    vertexShader: TERRAIN_VERTEX,
    fragmentShader: options.liteFragment ? TERRAIN_FRAGMENT_LITE : TERRAIN_FRAGMENT,
    defines: debugDefines,
  });

  const water = new THREE.ShaderMaterial({
    name: "beach-water",
    uniforms: { ...shared, uSandVisible: { value: 1 } },
    vertexShader: WATER_VERTEX,
    fragmentShader: options.liteFragment ? WATER_FRAGMENT_LITE : WATER_FRAGMENT,
    // The water shells never call sandShade(); the preprocessor drops the whole
    // terrain-only sand block, which is the bulk of the shared chunk's source.
    defines: { WATER_ONLY: "", ...debugDefines },
    // The water shader computes the seabed itself, so it only needs a soft alpha
    // edge at the waterline. Blending (instead of a hard discard) is what makes
    // the swash sheet fade into wet sand instead of cutting a polygon edge.
    transparent: true,
    // Depth writes MUST stay on. With depthWrite off, the triangles of one shell
    // do not depth-test against each other, so the draw order inside a single mesh
    // decides what wins: seen at a grazing angle - which is where the whole ocean
    // sits from a 1.8 m eye - the back face of a swell is drawn after its front
    // face and paints over it. The result is a hard, jagged, view-dependent band
    // near the horizon where the sea shows "what is behind the wave". Nothing
    // opaque is drawn after the water (the sand comes first, at renderOrder 0), so
    // writing depth costs no correct blending.
    depthWrite: true,
    blending: THREE.NormalBlending,
  });

  // Far shell shares the textures and the uniform schema; clone() gives it its
  // own uniform objects (and therefore its own LOD flag and grid origin).
  const waterFar = water.clone();
  waterFar.name = "beach-water-far";
  waterFar.uniforms.uNear.value = 0;
  // clone() deep-copies uniform values (including Colours), which would silently
  // disconnect the far shell from the shared atmosphere uniforms. Re-attach them
  // so one update per frame drives all three materials.
  for (const key of Object.keys(atmoUniforms)) waterFar.uniforms[key] = atmoUniforms[key];

  return { terrain, water, waterFar, foam, bubble, caustic, waveNormal, ground };
}