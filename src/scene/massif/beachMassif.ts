import * as THREE from "three";
import { beachHeight } from "../beach/heightField";
import { H_MIN, H_SPAN, TERRAIN_SIZE } from "../beach/constants";
import { buildMassif, type Assembly } from "../../massif/assembly";
import { loadScanKit, type ScanId } from "../../massif/scans";
import { shareScanUniforms, type ScanMaterialUniforms } from "../../massif/scanMaterial";
import type { MassifField } from "../../massif/field";

/**
 * Drop the scanned massif into the kilometre-scale beach scene.
 *
 * The massif is authored in metres; the beach world is kilometres. Rather than rewriting
 * every height band and texture scale in the massif shaders, the group is scaled
 * by 0.001 and the vertex shaders divide world space by `uWorldScale`, so they
 * keep seeing metres.
 *
 * The host mountain is the real Reynisfjara DEM: the massif's field is a thin
 * adapter over `beachHeight`, so the backing mesh and the scan blocks sit on the
 * same surface the beach terrain already renders. The backing only draws above
 * `minHeight`, which leaves the sand and grass to the host terrain.
 */

/** Beach world units are km; the massif shaders work in metres. */
const WORLD_SCALE = 0.001;

/** Where the real massif peaks, in km. */
const CENTER_KM = new THREE.Vector2(-0.42, 0.0);
/** High-ground radius the backing covers, in km. */
const RADIUS_KM = 1.2;
/**
 * Below this height (m) the backing is gone and the beach shows.
 *
 * This used to be 3 m, then 8 m - both still on the GENTLE part of the profile,
 * where a height band covers a hundred metres of ground and the dithered split
 * shows up as a speckled stripe across the meadow. At 18 m the band sits on the
 * steep part of the massif's own slope, where 5 m of rise is a few metres of
 * ground.
 */
const MIN_HEIGHT_M = 18;
/** Ring/block scale: the host massif is ~3.5x the lab's 232 m placeholder. */
const RADIUS_SCALE = 1.6;
/** Where the host terrain hands the pixels to the backing, in km. */
export const MASSIF_CUT_KM = MIN_HEIGHT_M / 1000;
/**
 * Kept for the callers that still pass it; the hand-off is now an exact pixel
 * split on the shared height field, not a dithered band.
 */
export const MASSIF_FADE_KM = 0;
export { CENTER_KM as MASSIF_CENTER_KM, RADIUS_KM as MASSIF_RADIUS_KM };

function loadTexture(renderer: THREE.WebGLRenderer, path: string, srgb: boolean) {
  return new Promise<THREE.Texture>((resolve, reject) => {
    new THREE.TextureLoader().load(
      path,
      (texture) => {
        texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
        texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
        resolve(texture);
      },
      undefined,
      (error) => reject(new Error(`failed to load texture ${path}: ${(error as Event)?.type ?? error}`))
    );
  });
}

function createField(): MassifField {
  const center = CENTER_KM.clone().multiplyScalar(1000);
  const radius = RADIUS_KM * 1000;
  const height = (x: number, z: number) => Math.max(0, beachHeight(x * 0.001, z * 0.001) * 1000);

  let peak = 0;
  for (let dz = -500; dz <= 500; dz += 25) {
    for (let dx = -500; dx <= 500; dx += 25) {
      peak = Math.max(peak, height(center.x + dx, center.y + dz));
    }
  }

  const normal = (x: number, z: number, target = new THREE.Vector3()) => {
    const e = 14;
    const hx = height(x + e, z) - height(x - e, z);
    const hz = height(x, z + e) - height(x, z - e);
    return target.set(-hx, 2 * e, -hz).normalize();
  };

  const dummy = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  dummy.needsUpdate = true;

  return {
    center,
    peak,
    radius,
    height,
    normal,
    heightMap: dummy,
    heightMapBounds: {
      minX: center.x - radius,
      maxX: center.x + radius,
      minZ: center.y - radius,
      maxZ: center.y + radius,
    },
    heightMapScale: Math.max(peak, 1),
    sampleHeightMap: () => 0,
  };
}

export interface BeachMassif {
  group: THREE.Group;
  assembly: Assembly;
  /**
   * Every massif material shares these uniform objects, so writing `.value`
   * retunes the whole mountain live - that is what the panel rows drive.
   */
  uniforms: ScanMaterialUniforms;
  /** Multipliers applied on top of the sun / ambient / fog app.ts computes. */
  tuning: { sunGain: number; ambientGain: number; fogGain: number };
  /** Camera is in km; sun/ambient are the beach atmosphere uniforms. */
  update: (
    camera: THREE.Camera,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    exposure: number
  ) => void;
  setVisible: (visible: boolean) => void;
  /**
   * Hide the tiled blocks while the planar reflection is rendered.
   *
   * The blocks are ~270 draw calls and 7.9 M triangles, and the mirror is a
   * half-resolution target that the waves blur - they contribute nothing readable
   * there, while the backing plane (one draw, 150 k triangles) already supplies
   * the whole silhouette. Keeping them in the mirror doubled the most expensive
   * object in the scene for no visible gain.
   */
  setReflectionPass: (active: boolean) => void;
  dispose: () => void;
}

export async function createBeachMassif(
  renderer: THREE.WebGLRenderer,
  onProgress?: (text: string) => void,
  atmoUniforms: Record<string, THREE.IUniform> = {},
  hostHeightTexture?: THREE.Texture
): Promise<BeachMassif> {
  onProgress?.("正在载入扫描岩层 · 拼装后方山体");
  // The background massif does not need every lab asset, and one decimation pass
  // per scan is enough at this distance.
  const subset = [
    "namaqualand_cliff_02",
    "rock_moss_set_02",
    "namaqualand_cliff_01",
    "namaqualand_boulder_02",
    "namaqualand_boulder_03",
    "namaqualand_boulder_04",
    "namaqualand_boulder_05",
    "namaqualand_boulder_06",
    "namaqualand_boulders_01",
    "rock_moss_set_01",
    "boulder_01",
  ] as const;
  const scanKit = await loadScanKit(undefined, subset as unknown as ScanId[], true);

  onProgress?.("正在准备岩面材质");
  const [
    cliffAlbedo,
    cliffNormal,
    cliffArm,
    rockFaceAlbedo,
    rockFaceNormal,
    rockFaceArm,
    lichenAlbedo,
  ] = await Promise.all([
    loadTexture(renderer, "/textures/rock/rock030/rock030_diff_1k.jpg", true),
    loadTexture(renderer, "/textures/rock/rock030/rock030_nor_gl_1k.jpg", false),
    loadTexture(renderer, "/textures/rock/rock030/rock030_arm_1k.jpg", false),
    loadTexture(renderer, "/textures/rock/rock_face/diff_1k.jpg", true),
    loadTexture(renderer, "/textures/rock/rock_face/nor_gl_1k.jpg", false),
    loadTexture(renderer, "/textures/rock/rock_face/arm_1k.jpg", false),
    loadTexture(renderer, "/textures/rock/lichen/diff_1k.jpg", true),
  ]);

  // The massif shares the beach's atmosphere uniforms by reference: uSunElevation,
  // uFogDensity, uFogScaleHeight, uFogMaxDistance, uFogSunScatter, uFogGroundScale,
  // uMoonLight, uUnderwater... all stay in sync with the sand because they are the
  // SAME objects, which is what makes the fog and the ambient light identical
  // instead of two hand-tuned approximations of each other.
  const light = {
    ...atmoUniforms,
    uSunDir: { value: new THREE.Vector3(-0.74, 0.42, 0.53).normalize() },
    uSunColor: { value: new THREE.Color("#fff0da") },
    uSunIntensity: { value: 2.6 },
    uAmbientColor: { value: new THREE.Color("#8ea4b6").multiplyScalar(0.95) },
    uFogColor: { value: new THREE.Color("#b9c3bf") },
    uHeightFog: { value: 0 },
    uCamPos: { value: new THREE.Vector3() },
    // The beach grades inline (ACES + sRGB with this exposure) before it writes
    // the shared target, so the massif has to use the same curve.
    uExposure: { value: 1 },
    // The backdrop integrates fog in kilometres like the beach; the scanned
    // blocks go through the shared atmoApplyFog and keep the per-km density.
    uFogDensityKm: { value: 0.195 },
  };

  const shared: ScanMaterialUniforms = shareScanUniforms(light, {
    uMossCoverage: { value: 0.55 },
    uMossTint: { value: new THREE.Color("#3a4530") },
    uMossDryTint: { value: new THREE.Color("#4d4f3c") },
    uMossDebug: { value: 0 },
    uSnowLine: { value: 235 },
    uSnowAmount: { value: 0.7 },
    uScanBrightness: { value: 1.0 },
    uScanDetail: { value: 1.0 },
    uLichen: { value: 0.45 },
    uNorthDir: { value: new THREE.Vector2() },
    uTime: { value: 0 },
    uRockScale: { value: 0.075 },
    uRockScale2: { value: 0.2 },
    uLichenScale: { value: 0.62 },
    uMossScale: { value: 0.42 },
    uLichenAlbedo: { value: lichenAlbedo },
    uWorldScale: { value: WORLD_SCALE },
    // Host-only detail layer: the backdrop's 1k rock maps layered over the scan
    // albedo, plus the moss patch lookup. The standalone massif build never sets
    // these (it has its own moss shells), hence the HOST_DETAIL define.
    uRockAlbedo: { value: cliffAlbedo },
    uRockNormal: { value: cliffNormal },
    uRockAlbedo2: { value: rockFaceAlbedo },
    uRockDetail: { value: 0.48 },
    uScanLow: { value: 0.28 },
    uMossAlbedo: { value: lichenAlbedo },
    // Set from the beach's own grass colour on every frame that changes it, so the
    // rock hand-off can never drift away from the meadow it meets.
    uHostGroundColor: { value: new THREE.Color(0.09, 0.11, 0.05) },
    uAmbientGain: { value: 1 },
    uFogGain: { value: 1 },
  });
  // Moss favours faces that point away from the sun and toward the north. The
  // host scene has +X toward the sea, so north runs along -X/+Z; without this the
  // direction was a zero vector and normalize() poisoned the whole moss mask.
  shared.uNorthDir.value.set(-0.55, 0.83).normalize();

  const field = createField();
  const assembly = buildMassif(scanKit, {
    shared,
    seed: 9173,
    field,
    radiusScale: RADIUS_SCALE,
    minHeight: MIN_HEIGHT_M,
    heightTexture: hostHeightTexture,
    heightSizeKm: TERRAIN_SIZE,
    heightMinKm: H_MIN,
    heightSpanKm: H_SPAN,
    linearOutput: true,
    hostGrade: true,
    hostDetail: true,
    hostAtmo: true,
    terrainMaps: {
      rock: { albedo: cliffAlbedo, normal: cliffNormal, arm: cliffArm },
      rock2: { albedo: rockFaceAlbedo, normal: rockFaceNormal, arm: rockFaceArm },
    },
  });

  const terrainMaterial = assembly.terrain.material as THREE.ShaderMaterial;
  // The backing is the same surface as the host terrain: bias it toward the
  // camera so it wins where the two meet.
  terrainMaterial.polygonOffset = true;
  terrainMaterial.polygonOffsetFactor = -2;
  terrainMaterial.polygonOffsetUnits = -2;

  assembly.group.scale.setScalar(WORLD_SCALE);
  assembly.group.name = "beach-massif";

  const tuning = { sunGain: 1, ambientGain: 1, fogGain: 1 };
  const cameraLocal = new THREE.Vector3();
  const blockWorld = new THREE.Vector3();

  const update: BeachMassif["update"] = (camera, sunDir, sunColor, sunIntensity, exposure) => {
    light.uSunDir.value.copy(sunDir);
    light.uSunColor.value.copy(sunColor);
    light.uSunIntensity.value = sunIntensity * tuning.sunGain;
    light.uExposure.value = exposure;
    // Ambient colour and fog colour are no longer computed here: both come out of
    // the shared atmosphere uniforms inside the shader, so the mountain and the
    // sand always agree. The panel gains stay as multipliers.
    // These two live in `shared` (shareScanUniforms returns a NEW record), not in
    // `light` - writing to light here crashed every frame.
    shared.uAmbientGain.value = tuning.ambientGain;
    shared.uFogGain.value = tuning.fogGain;
    // Camera is km; the shaders read metres.
    light.uCamPos.value.copy(camera.position).multiplyScalar(1 / WORLD_SCALE);
    // Keep the backdrop's km-space fog in step with the beach.
    light.uFogDensityKm.value = (atmoUniforms.uFogDensity?.value as number | undefined) ?? 0.195;

    // Distance LOD, in metres (the thresholds are the lab's).
    cameraLocal.copy(camera.position).multiplyScalar(1 / WORLD_SCALE);
    for (const block of assembly.lodBlocks) {
      blockWorld.copy(block.center);
      const d = cameraLocal.distanceTo(blockWorld);
      const want = d < 110 && block.raw ? block.raw : d > 340 ? block.low : block.high;
      if (block.mesh.geometry !== want) block.mesh.geometry = want;
    }
  };

  const setVisible = (v: boolean) => {
    assembly.group.visible = v;
  };

  const blockMeshes: THREE.Mesh[] = [];
  assembly.group.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.isMesh && mesh.name !== "massif-terrain") blockMeshes.push(mesh);
  });

  const setReflectionPass = (active: boolean) => {
    for (const mesh of blockMeshes) mesh.visible = !active;
  };

  const dispose = () => {
    assembly.group.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
    });
    for (const tex of [cliffAlbedo, cliffNormal, cliffArm, rockFaceAlbedo, rockFaceNormal, rockFaceArm, lichenAlbedo]) {
      tex.dispose();
    }
  };

  return {
    group: assembly.group,
    assembly,
    uniforms: shared,
    tuning,
    update,
    setVisible,
    setReflectionPass,
    dispose,
  };
}
