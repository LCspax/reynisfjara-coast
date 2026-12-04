import * as THREE from "three";

/**
 * Reynisfjara-style black-sand coast.
 *
 * Design contract:
 *   - sea level is y = 0 and the scene unit is one kilometre (same as the cloud
 *     module). All public lengths in BeachParams are metres and are converted
 *     to km exactly once, here.
 *   - terrain and water derive their waterline from the SAME height field, so
 *     the seam cannot crack, z-fight or disagree about where the beach is.
 *   - the water surface is opaque. The seabed is shaded analytically in the
 *     water shader from the same height texture and attenuated per channel
 *     (Beer-Lambert). That removes transparent-sorting and depth-texture
 *     headaches while keeping a continuous shallow -> deep gradient.
 *
 * Related modules:
 *   beach/params.ts        tuning values + GUI schema
 *   beach/heightField.ts   CPU height field + texture encoding
 *   beach/shaders.ts       shared GLSL (height, sky, sand, foam, optics)
 *   beach/waterShader.ts   Gerstner + water fragment
 *   beach/terrainShader.ts sand / wet band / residual foam
 *   beach/textures.ts      baked tileable detail maps
 *   beach/materials.ts     ShaderMaterial construction
 *   beach/constants.ts     terrain + LOD constants
 */

import {
  TERRAIN_SIZE,
  NEAR_SIZE,
  NEAR_SEGS,
  NEAR_HALF,
  NEAR_CELL,
  FAR_INNER,
  FAR_OUTER,
  FAR_RINGS,
  FAR_SAMPLES,
} from "./beach/constants";
import { buildOffshoreGrid } from "./beach/waterGrid";
import { buildGroundGrid } from "./beach/terrainGrid";
import { defaultBeachParams, type BeachParams } from "./beach/params";
import { buildHeightField, type HeightField } from "./beach/heightField";
import { createBeachMaterials, type MaterialBundle, type MaterialOptions } from "./beach/materials";
import { loadFoamMask } from "./beach/assets";
import { loadGroundTextureSet } from "./beach/groundTextures";
import { GrasslandVegetation } from "./beach/GrasslandVegetation";
import { Reef } from "./massif/beachReef";

export type { BeachParams };
export { defaultBeachParams, TERRAIN_SIZE };
export { beachHeight } from "./beach/heightField";

export class Beach {
  readonly group = new THREE.Group();
  readonly heightField: HeightField;
  readonly terrain: THREE.Mesh;
  readonly water: THREE.Mesh;
  readonly waterFar: THREE.Mesh;
  readonly vegetation: GrasslandVegetation;
  readonly reef: Reef;
  readonly params: BeachParams;

  /**
   * Live ShaderMaterials. Public so app.ts can warm the full sand/water programs
   * in the background and swap them into the meshes that are already drawing.
   */
  readonly materials: MaterialBundle;
  private colorCache = new WeakMap<THREE.ShaderMaterial, Map<string, string>>();
  /** Hot-path list: allocating this array every frame defeats the purpose. */
  private readonly materialList: THREE.ShaderMaterial[] = [];
  /** Static tuning uniforms are refreshed at 15 Hz, not 60-120 Hz. */
  private nextParamSync = -Infinity;
  /** ?solo=... debug: which shell to keep drawing. */
  private solo: string | null = null;
  /** True while the mirrored camera is rendering, so update() cannot undo it. */
  private reflectionPass = false;
  /** The real eye, kept so the mirror can shade props for the actual view ray. */
  private mainCamera: THREE.PerspectiveCamera | null = null;
  private vegetationEnabled = true;
  /**
   * What the shells were doing before the mirror pass hid them. Restoring this
   * is what lets the reflection use a camera-only update instead of a second
   * full update() (which also re-ran vegetation/rock lighting and param sync).
   */
  private readonly visibilityBeforeReflection = {
    terrain: true,
    water: true,
    waterFar: true,
    vegetation: true,
  };

  constructor(
    params: Partial<BeachParams> = {},
    atmoUniforms: Record<string, THREE.IUniform> = {},
    options: MaterialOptions = {},
    renderer: THREE.WebGLRenderer | null = null
  ) {
    this.params = { ...defaultBeachParams(), ...params };
    this.heightField = buildHeightField();
    // The shore-distance field shares the height texture (see heightField.ts),
    // so there is one texture to pass, not two.
    this.materials = createBeachMaterials(
      this.heightField.texture,
      this.params,
      atmoUniforms,
      options
    );
    this.materialList.push(this.materials.terrain, this.materials.water, this.materials.waterFar);

    // The ground runs far past the baked height field along the coast, because
    // sampling outside it CONTINUES the profile instead of truncating it: if the
    // sand stopped at 1.5 km the sea would be drawn over sky past that line.
    // See beach/terrainGrid.ts.
    const tGeo = buildGroundGrid();
    this.terrain = new THREE.Mesh(tGeo, this.materials.terrain);
    this.terrain.frustumCulled = false;

    const wGeo = new THREE.PlaneGeometry(NEAR_SIZE, NEAR_SIZE, NEAR_SEGS, NEAR_SEGS);
    wGeo.rotateX(-Math.PI / 2);
    // Per-vertex grid spacing, so the shader can filter wave components the
    // local cell cannot represent. The dense patch is uniform.
    const nearCell = new Float32Array(wGeo.getAttribute("position").count).fill(NEAR_CELL);
    wGeo.setAttribute("aCell", new THREE.BufferAttribute(nearCell, 1));
    this.water = new THREE.Mesh(wGeo, this.materials.water);
    this.water.frustumCulled = false;

    const wGeoFar = buildOffshoreGrid({
      inner: FAR_INNER,
      outer: FAR_OUTER,
      rings: FAR_RINGS,
      samples: FAR_SAMPLES,
    });
    this.waterFar = new THREE.Mesh(wGeoFar, this.materials.waterFar);
    this.waterFar.frustumCulled = false;

    this.vegetation = new GrasslandVegetation(this.heightField, atmoUniforms);
    // Reynisdrangar rebuilt from the scanned-rock kit. It loads asynchronously;
    // `reef.ready` is awaited during boot so the stacks are present on frame one.
    this.reef = new Reef(renderer, atmoUniforms);

    // opaque terrain first, then the transparent water shells far -> near, then
    // the spray that sits on top of both
    this.terrain.renderOrder = 0;
    this.vegetation.renderOrder = 0;
    this.reef.renderOrder = 0;
    this.waterFar.renderOrder = 1;
    this.water.renderOrder = 2;
    this.group.add(this.terrain, this.vegetation, this.reef, this.waterFar, this.water);

    // Diagnostics: hide one shell so a seam between them can be attributed to a
    // surface instead of guessed at. Off unless the URL asks for it.
    this.solo = new URLSearchParams(location.search).get("solo");

    // Photographic foam lace (ambientCG Foam001, CC0). The procedural bake is
    // the fallback if the asset is missing; once loaded it replaces the foam
    // mask in every beach material.
    const fallbackFoam = this.materials.foam;
    loadFoamMask(fallbackFoam).then((foamTex) => {
      if (foamTex === fallbackFoam) return;
      this.materials.foam = foamTex;
      this.materials.terrain.uniforms.uFoamTex.value = foamTex;
      this.materials.water.uniforms.uFoamTex.value = foamTex;
      this.materials.waterFar.uniforms.uFoamTex.value = foamTex;
      fallbackFoam.dispose();
    });

    // CC0 sand / gravel / moss / basalt PBR pairs. The placeholders are 1x1
    // white/flat textures, so the beach is valid before this resolves.
    void loadGroundTextureSet().then((set) => {
      if (set.sand === this.materials.ground.sand) return;
      const previous = this.materials.ground;
      this.materials.ground = set;
      for (const mat of [this.materials.terrain, this.materials.water, this.materials.waterFar]) {
        const u = mat.uniforms;
        u.uSandTex.value = set.sand;
        u.uSandNormalTex.value = set.sandNormal;
        u.uGravelTex.value = set.gravel;
        u.uGravelNormalTex.value = set.gravelNormal;
        u.uMossTex.value = set.moss;
        u.uMossNormalTex.value = set.mossNormal;
        u.uRockTex.value = set.rock;
        u.uRockNormalTex.value = set.rockNormal;
      }
      previous.dispose();
    });
  }

  /** User-facing vegetation switch; still overridden by reflection/sand state. */
  setVegetationEnabled(enabled: boolean) {
    this.vegetationEnabled = enabled;
    this.vegetation.setVisible(enabled && !this.reflectionPass);
  }

  /**
   * Bind the planar reflection pass. The reflected image is the whole beach scene
   * (sky/clouds are composited by the caller) rendered from the mirrored camera,
   * so any rocks or props added to the group are reflected automatically.
   */
  setReflection(texture: THREE.Texture | null, matrix: THREE.Matrix4, strength: number) {
    for (const mat of [this.materials.water, this.materials.waterFar]) {
      mat.uniforms.uReflTex.value = texture;
      mat.uniforms.uReflMatrix.value.copy(matrix);
      mat.uniforms.uReflStrength.value = strength;
    }
  }

  /**
   * Screen-space reflection source for the sea.
   *
   * `texture` is a half-resolution copy of the opaque frame with the linear
   * camera distance in alpha; `viewProj` projects a world point into that image.
   * Passing null (or strength 0) leaves the water on its analytic sky
   * reflection, which is the fallback for rays that leave the screen.
   */
  setSsr(texture: THREE.Texture | null, viewProj: THREE.Matrix4, strength: number) {
    for (const mat of [this.materials.water, this.materials.waterFar]) {
      mat.uniforms.uSsrTex.value = texture;
      mat.uniforms.uSsrVP.value.copy(viewProj);
      mat.uniforms.uSsrEnabled.value = strength;
    }
  }

  /**
   * Hand the high ground to the scanned massif.
   *
   * Inside the disc the two surfaces sit on the same height field, so the band
   * between `cutKm` and `cutKm + fadeKm` used to be drawn by both of them - the
   * doubled skirt at the foot of the mountain. Now the massif backing and this
   * terrain evaluate the same ordered dither and keep complementary pixels, so
   * the band is split and nothing is drawn twice. A zero radius restores the
   * original terrain.
   */
  setMassifCut(center: THREE.Vector2, radiusKm: number, cutKm: number, fadeKm = 0) {
    const u = this.materials.terrain.uniforms;
    u.uMassifCenter.value.copy(center);
    u.uMassifRadius.value = radiusKm;
    u.uMassifCut.value = cutKm;
    u.uMassifFade.value = fadeKm;
  }

  /** Hide the water shells while the reflection target is rendered. */
  setReflectionPass(active: boolean) {    // The mirror contains the terrain ON PURPOSE. It used to be hidden, and the
    // reason is still valid history: before the oblique near plane existed, the
    // 3 km sand plate was rendered from below and the water sampled the seabed as
    // opaque reflected geometry - the row of rectangular plates down the
    // waterline. The oblique clip (app.ts, updateReflectionCamera) now replaces
    // the near plane with y = 0, so everything below the water surface is clipped
    // by the projection and only the dry beach and the massif reach the target.
    // Hiding the terrain wholesale also hid Reynisfjall, which is why the sea
    // reflected a mountain-free sky: the one object that should dominate the
    // mirror was the one object excluded from it.
    this.reflectionPass = active;
    const saved = this.visibilityBeforeReflection;
    if (active) {
      saved.terrain = this.terrain.visible;
      saved.water = this.water.visible;
      saved.waterFar = this.waterFar.visible;
      saved.vegetation = this.vegetation.visible;
      this.water.visible = false;
      this.waterFar.visible = false;
      // The grass is a full group of instanced meshes; hiding only its update()
      // still left every tile in the mirror. It is also part of the sand, not a
      // prop, and at half resolution it would only alias.
      this.vegetation.setVisible(false);
    } else {
      const solo = this.solo;
      this.terrain.visible = saved.terrain && solo !== "noterrain";
      this.water.visible = saved.water && solo !== "nonear";
      this.waterFar.visible = saved.waterFar && solo !== "nofar";
      this.vegetation.setVisible(saved.vegetation && solo !== "noterrain" && solo !== "noveg");
    }
  }

  /** Saved water visibility, so the opaque pass can restore it exactly. */
  private readonly waterVisibility = { near: true, far: true };
  /** Saved opaque visibility, so the water pass can restore it exactly. */
  private readonly opaqueVisibility = { terrain: true, vegetation: true, reef: true };

  /**
   * First half of a frame split around the sky composite: hide the transparent
   * shells so the opaque pass only writes ground and props. The sky is then
   * drawn depth-tested, which skips every pixel the opaque pass covered.
   */
  setOpaquePass(active: boolean) {
    if (active) {
      this.waterVisibility.near = this.water.visible;
      this.waterVisibility.far = this.waterFar.visible;
      this.water.visible = false;
      this.waterFar.visible = false;
    } else {
      this.water.visible = this.waterVisibility.near;
      this.waterFar.visible = this.waterVisibility.far;
    }
  }

  /** Second half: the transparent shells, with the opaque pass hidden. */
  setWaterPass(active: boolean) {
    if (active) {
      this.opaqueVisibility.terrain = this.terrain.visible;
      this.opaqueVisibility.vegetation = this.vegetation.visible;
      this.opaqueVisibility.reef = this.reef.visible;
      this.terrain.visible = false;
      this.vegetation.setVisible(false);
      this.reef.visible = false;
    } else {
      this.terrain.visible = this.opaqueVisibility.terrain;
      this.vegetation.setVisible(this.opaqueVisibility.vegetation);
      this.reef.visible = this.opaqueVisibility.reef;
    }
  }

  get height() {
    return this.heightField.at;
  }

  /** x of the waterline at a given z, found by bisection on the height field. */
  shorelineX(z = 0): number {
    let a = -0.6;
    let b = 0.6;
    for (let i = 0; i < 40; i++) {
      const m = (a + b) * 0.5;
      if (this.heightField.at(m, z) > 0) a = m;
      else b = m;
    }
    return (a + b) * 0.5;
  }

  /** GUI colours are sRGB strings; uniforms live in linear working space. */
  private syncColors(mat: THREE.ShaderMaterial) {
    const p = this.params;
    let cache = this.colorCache.get(mat);
    if (!cache) {
      cache = new Map();
      this.colorCache.set(mat, cache);
    }
    const entries: Array<[string, THREE.IUniform, string]> = [
      ["shallowColor", mat.uniforms.uShallowColor, p.shallowColor],
      ["midColor", mat.uniforms.uMidColor, p.midColor],
      ["deepColor", mat.uniforms.uDeepColor, p.deepColor],
      ["dryColor", mat.uniforms.uDryColor, p.dryColor],
      ["wetColor", mat.uniforms.uWetColor, p.wetColor],
      ["grassColor", mat.uniforms.uGrassColor, p.grassColor],
      ["mossColor", mat.uniforms.uMossColor, p.mossColor],
      ["gravelColor", mat.uniforms.uGravelColor, p.gravelColor],
      ["rockColor", mat.uniforms.uRockColor, p.rockColor],
      ["snowColor", mat.uniforms.uSnowColor, p.snowColor],
    ];
    for (const [key, uniform, hex] of entries) {
      if (cache.get(key) !== hex) {
        uniform.value.setStyle(hex);
        cache.set(key, hex);
      }
    }
  }

  /** Push scalar tuning values into every material (uniform-driven, no rebuild). */
  private syncParams() {
    const p = this.params;
    const mats = this.materialList;

    for (const mat of mats) {
      const u = mat.uniforms;
      u.uShallowDepth.value = p.shallowDepth * 0.001;
      u.uDeepDepth.value = p.deepDepth * 0.001;
      u.uWaterAbsorb.value = p.waterAbsorb;
      u.uTurbidity.value = p.turbidity;
      u.uReflectivity.value = p.reflectivity;
      u.uSunSpec.value = p.sunSpec;

      u.uSwellAmp.value = p.swellAmp;
      u.uSwellWL.value = p.swellWavelength;
      u.uSwellPeriod.value = p.swellPeriod;
      u.uSwellDir.value = THREE.MathUtils.degToRad(p.swellDirection);
      u.uMidAmp.value = p.midAmp;
      u.uMidWL.value = p.midWavelength;
      u.uMidDir.value = THREE.MathUtils.degToRad(p.midDirOffset);
      u.uMidSpeed.value = p.midSpeed;
      u.uShoal.value = p.shoal;
      u.uCrestChop.value = p.crestChop;
      u.uCrestSharp.value = p.crestSharp;
      u.uCrestBreak.value = p.crestBreak;
      u.uDetailNormal.value = p.detailNormal;
      u.uDetailFreq.value = p.detailFreq;
      u.uDetailSpeed.value = p.detailSpeed;
      u.uFoamCrest.value = p.foamCrest;

      u.uSurfWidth.value = p.surfWidth * 0.001;
      u.uSurfAmp.value = p.surfAmp;
      u.uRunupAmp.value = p.runupAmp;
      u.uSwashRetreat.value = p.swashRetreat;
      u.uSwashPeakDelay.value = p.swashPeakDelay;
      u.uFoamLinger.value = p.foamLinger;
      u.uWetRecovery.value = p.wetRecovery;
      u.uWetBand.value = p.wetBand * 0.001;
      u.uFoamAmount.value = p.foamAmount;
      u.uFoamScale.value = p.foamScale;
      u.uFoamSpeed.value = p.foamSpeed;
      u.uFoamCoverage.value = p.foamCoverage;

      u.uDryRoughness.value = p.dryRoughness;
      u.uWetRoughness.value = p.wetRoughness;
      u.uSandNormal.value = p.sandNormal;
      u.uSandScale.value = p.sandScale;
      u.uSnowLine.value = p.snowLine;
      u.uSnowAmount.value = p.snowAmount;
      u.uCaustic.value = p.caustic;
      u.uDebugView.value = p.debugView;

      this.syncColors(mat);
    }
  }

  /**
   * Full per-frame update. Everything here is camera-independent (time, sun,
   * cloud shadows, visibility, vegetation wind, rock lighting) or belongs to the
   * main camera. The planar-reflection pass only needs updateCamera(), because
   * the mirror shares every one of those values with the main view.
   */
  update(
    camera: THREE.PerspectiveCamera,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    exposure: number,
    time: number,
    shadow: {
      weather: THREE.Texture | null;
      offset: THREE.Vector2;
      feature: number;
      coverage: number;
      strength: number;
      midAlt: number;
      sandVisible: boolean;
      windX: number;
      windZ: number;
      windSpeed: number;
    },
    viewportHeight: number
  ) {
    // Keep the real eye even if update() is ever called inside the mirror pass
    // (the same guard the terrain/vegetation visibility uses below).
    if (!this.reflectionPass) this.mainCamera = camera;
    const mats = this.materialList;
    // `reflectionPass` has to be honoured: this line can run inside the
    // reflection pass, and a bare assignment here silently put the sand back
    // into the mirror. `solo` has to survive it for the same reason.
    // `solo` and the sand toggle still apply inside the mirror, but the terrain is
    // no longer excluded from it: the massif is the one thing that should dominate
    // the reflection, and gating it out here is what made the sea mirror a
    // mountain-free sky. Sub-sea geometry is rejected by the oblique near plane in
    // the reflection camera, not by hiding the mesh.
    this.terrain.visible =
      (this.reflectionPass || shadow.sandVisible) && this.solo !== "noterrain";
    this.vegetation.setVisible(
      this.vegetationEnabled && !this.reflectionPass && shadow.sandVisible && this.solo !== "noterrain"
    );

    for (const mat of mats) {
      const u = mat.uniforms;
      u.uTime.value = time;
      u.uExposure.value = exposure;
      u.uCloudWeather.value = shadow.weather;
      u.uCloudOffset.value.copy(shadow.offset);
      u.uCloudFeature.value = Math.max(shadow.feature, 1e-3);
      u.uCloudCoverage.value = shadow.coverage;
      u.uCloudShadow.value = shadow.strength;
      u.uCloudMidAlt.value = shadow.midAlt;
      u.uSunDir.value.copy(sunDir);
      u.uSunColor.value.copy(sunColor);
      u.uSunIntensity.value = sunIntensity;
      u.uNearHalf.value = NEAR_HALF;
    }

    this.updateCamera(camera, viewportHeight);

    // Camera/sun/time uniforms above change every frame. The palette and the
    // roughly 50 static tuning uniforms only change when a GUI slider moves, so
    // pushing all of them into three materials on every frame was pure CPU work.
    // A 15 Hz wall-clock refresh keeps slider response effectively immediate and
    // no longer turns into 45 Hz when update() was called three times a frame.
    const nowMs = performance.now();
    if (nowMs >= this.nextParamSync) {
      this.nextParamSync = nowMs + 1000 / 15;
      this.syncParams();
    }

    this.vegetation.update(
      time,
      camera,
      exposure,
      sunDir,
      sunColor,
      sunIntensity,
      shadow.windX,
      shadow.windZ,
      shadow.windSpeed
    );
    this.reef.update(camera, sunDir, sunColor, sunIntensity, exposure, time);

    const sand = shadow.sandVisible ? 1 : 0;
    this.materials.water.uniforms.uSandVisible.value = sand;
    this.materials.waterFar.uniforms.uSandVisible.value = sand;
  }

  /**
   * Camera-only uniforms. The reflection pass has to re-run this because the
   * water's own uniforms are camera-relative, but the PROPS are shaded for the
   * real eye even while the projection is mirrored - see the reef.updateCamera
   * call at the end. Every light/time/shadow uniform is unchanged.
   */
  updateCamera(camera: THREE.PerspectiveCamera, viewportHeight: number) {
    // Radians of elevation per pixel. The vertex stage uses it to work out how
    // many metres of sea one pixel spans at each vertex, which is the only way
    // to know that a wave is being sampled below the pixel rate. Without it the
    // grid can be dense enough for an 11 m wave and the view can still reduce
    // that wave to two pixels, which samples into facets.
    const radPerPx =
      (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5)) /
      Math.max(viewportHeight, 1);

    for (const mat of this.materialList) {
      const u = mat.uniforms;
      u.uCamPos.value.copy(camera.position);
      u.uRadPerPx.value = radPerPx;
    }

    // Both shells snap to the DENSE cell size and therefore move together. If
    // they snapped independently the annulus inner edge would slide against the
    // patch edge every frame and the seam would crawl.
    const cellSnap = NEAR_SIZE / NEAR_SEGS;
    const ox = Math.round(camera.position.x / cellSnap) * cellSnap;
    const oz = Math.round(camera.position.z / cellSnap) * cellSnap;
    this.materials.water.uniforms.uOrigin.value.set(ox, oz);
    this.materials.waterFar.uniforms.uOrigin.value.set(ox, oz);

    // A mirror does not change the radiance along a view ray: the reflected rock
    // must be shaded for the REAL eye, not for the virtual one below the water.
    // Only the projection is mirrored; the shading stays tied to the camera the
    // player is actually looking through. (The pale column itself was the sRGB
    // double-grade in the water shader; this keeps the lighting honest.)
    this.reef.updateCamera(this.reflectionPass && this.mainCamera ? this.mainCamera : camera);
  }

  dispose() {
    this.terrain.geometry.dispose();
    this.water.geometry.dispose();
    this.waterFar.geometry.dispose();
    this.vegetation.dispose();
    this.reef.dispose();
    this.materials.terrain.dispose();
    this.materials.water.dispose();
    this.materials.waterFar.dispose();
    this.materials.foam.dispose();
    this.materials.bubble.dispose();
    this.materials.caustic.dispose();
    this.materials.waveNormal.dispose();
    this.materials.ground.dispose();
    this.heightField.texture.dispose();
  }
}