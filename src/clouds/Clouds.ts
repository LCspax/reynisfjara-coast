import * as THREE from "three";
import { bakeCloudNoise } from "./noise";
import { cloudVertexShader, cloudFragmentShader, temporalFragmentShader } from "./shaders";

export interface CloudParams {
  /** 0..1 - how much of the sky the weather map fills with cloud */
  coverage: number;
  /** extinction per scene unit (km in the demo => ~2.4 means od ~6 across a 2.4 km layer) */
  density: number;
  /** altitude of the cloud base, scene units */
  cloudBottom: number;
  /** altitude of the cloud top, scene units */
  cloudTop: number;
  /** size of the largest billows, scene units */
  shapeFeatureSize: number;
  /** size of the erosion detail, multiplier on shapeFeatureSize */
  detailScale: number;
  detailStrength: number;
  /** size of a weather cluster, scene units */
  weatherFeatureSize: number;
  /** artistic multiplier on self-shadow absorption */
  extinction: number;
  scatter: number;
  skyAmbient: number;
  bottomSoftness: number;
  topSoftness: number;
  steps: number;
  lightSteps: number;
  /** raymarch resolution relative to the canvas, 0.25..1 */
  resolutionScale: number;
  /** 0 = no temporal, 0.95 = very stable */
  temporalBlend: number;
  /** ray length cap, scene units */
  maxDistance: number;
  windDirX: number;
  windDirZ: number;
  windSpeed: number;
  /** planet radius in scene units - controls how much the horizon curves */
  planetRadius: number;
}

export const defaultCloudParams = (): CloudParams => ({
  coverage: 0.84,
  density: 6.2,
  cloudBottom: 1.40,
  cloudTop: 4.30,
  shapeFeatureSize: 5.2,
  detailScale: 3.35,
  detailStrength: 0.22,
  weatherFeatureSize: 46.0,
  extinction: 1.35,
  scatter: 0.86,
  skyAmbient: 0.60,
  bottomSoftness: 0.135,
  topSoftness: 0.1,
  steps: 64,
  lightSteps: 5,
  resolutionScale: 0.4,
  temporalBlend: 0.88,
  maxDistance: 115.0,
  windDirX: 0.85,
  windDirZ: 0.35,
  windSpeed: 0.09,
  planetRadius: 6360.0,
});

// Scratch matrices/vectors for the cube-face bake (module scope: a bake never
// allocates). `_bakeCamPos` must be the WORLD position: the face cameras are
// children of a CubeCamera, so their `position` is (0, 0, 0) and using it
// against an inverse view-projection (which carries the translation) throws the
// ray direction off by the whole eye offset.
const _bakeVP = new THREE.Matrix4();
const _bakeInvVP = new THREE.Matrix4();
const _bakeCamPos = new THREE.Vector3();

/**
 * Reusable real-time volumetric cloudscape.
 *
 * Add it to any three.js scene:
 *   const clouds = new VolumetricClouds(renderer);
 *   // each frame, before your final composite pass:
 *   clouds.render(camera, sunDirection, sunColor, sunIntensity, dt);
 *   // then in your composite shader sample `clouds.texture`:
 *   //   color = sceneColor * cl.a + cl.rgb
 *
 * `texture` holds premultiplied inscattered light in RGB and the transmittance of
 * the cloud layer in A, both at `resolutionScale` of the canvas.
 *
 * Everything is expressed in *scene units*. Internally all geometry is normalised
 * by `params.planetRadius`, so float32 stays precise on a 6371 km sphere: we never
 * subtract two huge numbers to find an altitude.
 */
export class VolumetricClouds {
  readonly params: CloudParams;

  /** Composited cloud buffer after temporal accumulation. */
  texture: THREE.Texture | null = null;

  private renderer: THREE.WebGLRenderer;
  private raymarchRT: THREE.WebGLRenderTarget;
  private accumRT: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private accumIndex = 0;

  private noiseTex: THREE.Data3DTexture;
  private weatherTex: THREE.DataTexture;
  private ownsNoise = true;

  private raymarchMat: THREE.ShaderMaterial;
  private temporalMat: THREE.ShaderMaterial;

  private quad: THREE.Mesh;
  private quadScene = new THREE.Scene();
  private quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  private frame = 0;
  private needsReset = true;
  private prevViewProj = new THREE.Matrix4();
  private curViewProj = new THREE.Matrix4();
  private invViewProj = new THREE.Matrix4();
  private windAccum = new THREE.Vector2();
  private readonly _drawingSize = new THREE.Vector2();

  constructor(
    renderer: THREE.WebGLRenderer,
    params?: Partial<CloudParams>,
    noiseSize = 64,
    sharedUniforms: Record<string, THREE.IUniform> = {},
    sharedNoise?: { noiseTex: THREE.Data3DTexture; weatherTex: THREE.DataTexture }
  ) {
    this.renderer = renderer;
    this.params = { ...defaultCloudParams(), ...params };

    if (sharedNoise) {
      // A second instance (e.g. the planar-reflection sky) reuses the baked
      // noise/weather volumes instead of re-running the expensive 3D bake.
      this.noiseTex = sharedNoise.noiseTex;
      this.weatherTex = sharedNoise.weatherTex;
      this.ownsNoise = false;
    } else {
      const { volume, size, weather } = bakeCloudNoise({ size: noiseSize });

      this.noiseTex = new THREE.Data3DTexture(volume as unknown as Uint8Array<ArrayBuffer>, size, size, size);
      this.noiseTex.format = THREE.RGBAFormat;
      this.noiseTex.type = THREE.UnsignedByteType;
      this.noiseTex.minFilter = THREE.LinearFilter;
      this.noiseTex.magFilter = THREE.LinearFilter;
      this.noiseTex.wrapS = THREE.RepeatWrapping;
      this.noiseTex.wrapT = THREE.RepeatWrapping;
      this.noiseTex.wrapR = THREE.RepeatWrapping;
      this.noiseTex.unpackAlignment = 1;
      this.noiseTex.generateMipmaps = false;
      this.noiseTex.needsUpdate = true;

      this.weatherTex = new THREE.DataTexture(weather as unknown as Uint8Array<ArrayBuffer>, 256, 256, THREE.RGBAFormat);
      this.weatherTex.minFilter = THREE.LinearFilter;
      this.weatherTex.magFilter = THREE.LinearFilter;
      this.weatherTex.wrapS = THREE.RepeatWrapping;
      this.weatherTex.wrapT = THREE.RepeatWrapping;
      this.weatherTex.unpackAlignment = 1;
      this.weatherTex.needsUpdate = true;
      this.ownsNoise = true;
    }

    const rtOpts: THREE.RenderTargetOptions = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    this.raymarchRT = new THREE.WebGLRenderTarget(1, 1, rtOpts);
    this.accumRT = [new THREE.WebGLRenderTarget(1, 1, rtOpts), new THREE.WebGLRenderTarget(1, 1, rtOpts)];

    this.raymarchMat = new THREE.ShaderMaterial({
      vertexShader: cloudVertexShader,
      fragmentShader: cloudFragmentShader,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uInvViewProj: { value: new THREE.Matrix4() },
        uCamPos: { value: new THREE.Vector3() },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uSunColor: { value: new THREE.Color(1, 1, 1) },
        uSunIntensity: { value: 1 },
        uNoise: { value: this.noiseTex },
        uWeather: { value: this.weatherTex },
        uWindOffset: { value: new THREE.Vector3() },
        uTime: { value: 0 },
        uCloudBottom: { value: 0 },
        uCloudTop: { value: 0 },
        uDensity: { value: 1 },
        uCoverage: { value: 0 },
        uNoiseScale: { value: 1 },
        uDetailScale: { value: 4 },
        uDetailStrength: { value: 0.4 },
        uWeatherScale: { value: 1 },
        uMaxDistance: { value: 1 },
        uExtinction: { value: 1 },
        uScatter: { value: 1 },
        uBottomSoftness: { value: 0.09 },
        uTopSoftness: { value: 0.62 },
        uSkyAmbient: { value: 0.35 },
        uSteps: { value: 72 },
        uLightSteps: { value: 6 },
        uFrame: { value: 0 },
        // Sun elevation / atmosphere state: shared object, updated once per frame.
        ...sharedUniforms,
      },
    });

    this.temporalMat = new THREE.ShaderMaterial({
      vertexShader: cloudVertexShader,
      fragmentShader: temporalFragmentShader,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uCurrent: { value: null },
        uHistory: { value: null },
        uInvViewProj: { value: new THREE.Matrix4() },
        uPrevViewProj: { value: new THREE.Matrix4() },
        uCamPos: { value: new THREE.Vector3() },
        uPlanetRadius: { value: 1 },
        uCloudMid: { value: 0 },
        uMaxDistance: { value: 1 },
        uBlend: { value: 0.9 },
        uReset: { value: 1 },
        uResolution: { value: new THREE.Vector2(1, 1) },
      },
    });

    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.raymarchMat);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);
  }

  /** Force the temporal history to be discarded (call after teleports / time jumps). */
  requestReset() {
    this.needsReset = true;
  }

  /**
   * Compile both fullscreen programs up front. The first raymarch render is the
   * most expensive shader in the project, and compiling it on the first visible
   * frame left the canvas black after the loading overlay had already gone.
   */
  async warmup(): Promise<void> {
    this.quad.material = this.raymarchMat;
    const raymarch = this.renderer.compileAsync(this.quadScene, this.quadCamera);
    this.quad.material = this.temporalMat;
    const temporal = this.renderer.compileAsync(this.quadScene, this.quadCamera);
    await Promise.all([raymarch, temporal]);
    this.quad.material = this.raymarchMat;
  }

  /** Weather (coverage) map — shared with the ground so cloud shadows line up. */
  get weatherTexture(): THREE.Texture {
    return this.weatherTex;
  }

  /** Baked 3D noise, so a reflection instance can share it instead of re-baking. */
  get noiseTexture(): THREE.Data3DTexture {
    return this.noiseTex;
  }

  /** Accumulated wind drift in scene units (km). */
  get drift(): THREE.Vector2 {
    return this.windAccum;
  }

  /**
   * Render the cloud layer from an arbitrary camera into an arbitrary target.
   *
   * Added for the sky pre-bake (see `clouds/SkyCube.ts`). A cube face is nothing
   * more than this same fullscreen raymarch seen through a different camera: the
   * fragment shader derives its ray purely from `uInvViewProj` and `uCamPos`, so
   * six 90-degree cameras produce six cube faces. Nothing about the raymarch,
   * the temporal pass or `render()` changes - this only repoints the three
   * per-camera uniforms and the render target.
   *
   * MUST be called after `render()` in the same frame: it relies on the sun,
   * wind, density and coverage uniforms that `render()` already pushed, which is
   * what keeps the bake and the on-screen deck in perfect agreement.
   */
  renderTo(camera: THREE.Camera, target: THREE.WebGLRenderTarget | THREE.WebGLCubeRenderTarget, face = 0) {
    camera.updateMatrixWorld();
    _bakeVP.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _bakeInvVP.copy(_bakeVP).invert();

    const R = this.params.planetRadius;
    camera.getWorldPosition(_bakeCamPos);
    const ru = this.raymarchMat.uniforms;
    ru.uInvViewProj.value.copy(_bakeInvVP);
    ru.uCamPos.value.set(_bakeCamPos.x / R, _bakeCamPos.y / R, _bakeCamPos.z / R);
    // A different jitter phase per face, so the six faces do not accumulate the
    // same sample pattern and the temporal blend averages real ray offsets.
    ru.uFrame.value = (this.frame + face * 9 + 3) % 64;

    this.quad.material = this.raymarchMat;
    this.renderer.setRenderTarget(target, face);
    this.renderer.clear();
    this.renderer.render(this.quadScene, this.quadCamera);
    this.renderer.setRenderTarget(null);
  }

  private resize() {
    const size = this.renderer.getDrawingBufferSize(this._drawingSize);
    const w = Math.max(1, Math.round(size.x * this.params.resolutionScale));
    const h = Math.max(1, Math.round(size.y * this.params.resolutionScale));
    if (this.raymarchRT.width !== w || this.raymarchRT.height !== h) {
      this.raymarchRT.setSize(w, h);
      this.accumRT[0].setSize(w, h);
      this.accumRT[1].setSize(w, h);
      this.needsReset = true;
    }
    return { w, h };
  }

  render(
    camera: THREE.PerspectiveCamera,
    sunDirection: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    dt: number
  ) {
    const p = this.params;
    const R = p.planetRadius;
    const { w, h } = this.resize();

    camera.updateMatrixWorld();

    // The history is reprojected through the previous view-projection in the
    // temporal pass, so translation and look-around are handled there. Resetting
    // on every small camera change would just throw the temporal accumulation
    // away (and make the sky flash with raw ray-march noise); only explicit
    // resets (parameter changes, resizes) need to discard it.
    this.curViewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.invViewProj.copy(this.curViewProj).invert();

    this.frame++;
    const camPos = camera.position;
    const camN = new THREE.Vector3(camPos.x / R, camPos.y / R, camPos.z / R);

    this.windAccum.x += p.windDirX * p.windSpeed * dt;
    this.windAccum.y += p.windDirZ * p.windSpeed * dt;

    const ru = this.raymarchMat.uniforms;
    ru.uInvViewProj.value.copy(this.invViewProj);
    ru.uCamPos.value.copy(camN);
    ru.uSunDir.value.copy(sunDirection).normalize();
    ru.uSunColor.value.copy(sunColor);
    ru.uSunIntensity.value = sunIntensity;
    ru.uWindOffset.value.set(this.windAccum.x / R, 0, this.windAccum.y / R);
    ru.uTime.value = this.frame * 0.016;
    ru.uCloudBottom.value = p.cloudBottom / R;
    ru.uCloudTop.value = p.cloudTop / R;
    ru.uDensity.value = p.density * R;
    ru.uCoverage.value = p.coverage;
    ru.uNoiseScale.value = R / Math.max(p.shapeFeatureSize, 1e-4);
    ru.uDetailScale.value = p.detailScale;
    ru.uDetailStrength.value = p.detailStrength;
    ru.uWeatherScale.value = R / Math.max(p.weatherFeatureSize, 1e-4);
    ru.uMaxDistance.value = p.maxDistance / R;
    ru.uExtinction.value = p.extinction;
    ru.uScatter.value = p.scatter;
    ru.uBottomSoftness.value = p.bottomSoftness;
    ru.uTopSoftness.value = p.topSoftness;
    ru.uSkyAmbient.value = p.skyAmbient;
    ru.uSteps.value = p.steps;
    ru.uLightSteps.value = p.lightSteps;
    ru.uFrame.value = this.frame % 64;

    // pass 1: raymarch into a half-res buffer
    this.quad.material = this.raymarchMat;
    this.renderer.setRenderTarget(this.raymarchRT);
    this.renderer.clear();
    this.renderer.render(this.quadScene, this.quadCamera);

    // pass 2: temporal accumulate (ping-pong so no copy is needed)
    const prev = this.accumRT[this.accumIndex];
    const next = this.accumRT[1 - this.accumIndex];

    const tu = this.temporalMat.uniforms;
    tu.uCurrent.value = this.raymarchRT.texture;
    tu.uHistory.value = prev.texture;
    tu.uInvViewProj.value.copy(this.invViewProj);
    tu.uPrevViewProj.value.copy(this.prevViewProj);
    tu.uCamPos.value.copy(camN);
    tu.uPlanetRadius.value = R;
    tu.uCloudMid.value = ((p.cloudBottom + p.cloudTop) * 0.5) / R;
    tu.uMaxDistance.value = p.maxDistance / R;
    tu.uBlend.value = p.temporalBlend;
    tu.uReset.value = this.needsReset ? 1 : 0;
    tu.uResolution.value.set(w, h);

    this.quad.material = this.temporalMat;
    this.renderer.setRenderTarget(next);
    this.renderer.clear();
    this.renderer.render(this.quadScene, this.quadCamera);

    this.renderer.setRenderTarget(null);

    this.accumIndex = 1 - this.accumIndex;
    this.texture = next.texture;
    this.prevViewProj.copy(this.curViewProj);
    this.needsReset = false;
  }

  dispose() {
    this.raymarchRT.dispose();
    this.accumRT[0].dispose();
    this.accumRT[1].dispose();
    if (this.ownsNoise) {
      this.noiseTex.dispose();
      this.weatherTex.dispose();
    }
    this.raymarchMat.dispose();
    this.temporalMat.dispose();
    this.quad.geometry.dispose();
  }
}