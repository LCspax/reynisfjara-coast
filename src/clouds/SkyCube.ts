import * as THREE from "three";
import type { VolumetricClouds } from "./Clouds";

/**
 * Pre-baked sky radiance, stored as a cube map, for mirror reflections.
 *
 * ---------------------------------------------------------------------------
 * Why this exists
 * ---------------------------------------------------------------------------
 * The volumetric cloud pass is a screen-space raymarch: it writes a 2D buffer
 * that only covers the slice of the sky the *main* camera can see, at the main
 * camera's resolution. The sea's planar-reflection pass renders with a mirrored
 * camera, so it cannot reuse that buffer at all - which is why the water shader
 * has to fall back to an analytic "cloud tint" (a 2D weather map smeared over
 * the dome) instead of real cloud shapes.
 *
 * Running a second raymarch inside the reflection pass would double the most
 * expensive shader in the project. Instead the deck is baked *once* into a
 * world-oriented cube map (6 x 90 degrees) and every specular surface samples
 * that one texture. Cost is one face per frame (see RESOLUTION below), and the
 * bake reuses the exact same raymarch program as the on-screen deck, so the
 * clouds in the mirror are literally the same clouds.
 *
 * ---------------------------------------------------------------------------
 * Data format (identical to the on-screen buffer, by construction)
 * ---------------------------------------------------------------------------
 *   RGB = premultiplied in-scattered light (linear, pre-exposure)
 *   A   = transmittance of the cloud layer along that direction
 *
 * so a consumer composites exactly like the sky pass does:
 *   radiance = atmoSky(dir) * cube.a + cube.rgb
 *
 * ---------------------------------------------------------------------------
 * Update strategy
 * ---------------------------------------------------------------------------
 * One cube face per frame, round-robin: the whole sky refreshes every 6 frames
 * (10 Hz at 60 fps) for 1/6 of a face-bake per frame. Because the cube is
 * world-oriented, camera rotation does not invalidate it - only wind drift, the
 * sun's (slow) arc and cloud parameter changes do. Each face additionally blends
 * against its own history so the single-pass raymarch jitter is averaged out
 * instead of showing up as grain in the reflection.
 */

const BLEND_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/**
 * Temporal accumulate one face. `uHistory` is read out of the cube itself - the
 * ray direction is rebuilt from the face camera's own inverse view-projection,
 * i.e. with the exact same maths the raymarch used to shoot the primary ray, so
 * the history lookup lands on the pixel that was marched last time.
 */
const BLEND_FRAGMENT = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D   uCurrent;
uniform samplerCube uHistory;
uniform mat4        uInvViewProj;
uniform vec3        uCamPos;
uniform float       uBlend;
uniform float       uHasClouds;

void main() {
  // With the volumetric pass disabled the face decays to "no cloud at all":
  // zero in-scatter, unit transmittance - i.e. the bare atmoSky, which is what
  // the analytic fallback shows on a clear day.
  vec4 cur = uHasClouds > 0.5 ? texture2D(uCurrent, vUv) : vec4(0.0, 0.0, 0.0, 1.0);

  vec2 ndc = vUv * 2.0 - 1.0;
  vec4 wp = uInvViewProj * vec4(ndc, 1.0, 1.0);
  vec3 dir = normalize(wp.xyz / wp.w - uCamPos);

  gl_FragColor = mix(cur, textureCube(uHistory, dir), uBlend);
}
`;

/** Final blit of the blended 2D face into the cube. */
const COPY_FRAGMENT = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D uSrc;
void main() {
  gl_FragColor = texture2D(uSrc, vUv);
}
`;

export interface SkyCubeOptions {
  /** Edge length of one cube face, texels. */
  faceSize?: number;
  /** History weight per bake. 0 = no accumulation, 0.9 = very long tail. */
  blend?: number;
}

export const SKY_CUBE_FACE_COUNT = 6;

export class SkyCube {
  /** Sample this from any material that needs the baked sky. */
  readonly target: THREE.WebGLCubeRenderTarget;

  private renderer: THREE.WebGLRenderer;
  private rawRT: THREE.WebGLRenderTarget;
  private blendedRT: THREE.WebGLRenderTarget;

  /**
   * A real THREE.CubeCamera is used only as a factory for the six face cameras:
   * their orientation (including the -90 degree fov trick that makes the grid
   * line up with the cube face layout) is exactly what the renderer would use,
   * so a face is filled correctly without hand-deriving the face basis.
   * `update()` is never called - the face cameras are driven by `Clouds.renderTo`.
   */
  private cubeCam: THREE.CubeCamera;

  private blendMat: THREE.ShaderMaterial;
  private copyMat: THREE.ShaderMaterial;
  private quad: THREE.Mesh;
  private scene = new THREE.Scene();
  private quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  private face = 0;
  /** Faces still owed an un-blended (trust-me) bake after a reset. */
  private fresh = SKY_CUBE_FACE_COUNT;

  private readonly blend: number;
  private lastSun = new THREE.Vector3(0, 1, 0);
  private lastEye = new THREE.Vector3(1e9, 1e9, 1e9);
  private paramKey = "";
  private readonly invVP = new THREE.Matrix4();
  private readonly eyePos = new THREE.Vector3();

  constructor(renderer: THREE.WebGLRenderer, options: SkyCubeOptions = {}) {
    this.renderer = renderer;
    const size = Math.max(16, Math.round(options.faceSize ?? 128));
    this.blend = THREE.MathUtils.clamp(options.blend ?? 0.35, 0, 1);

    // RGBA16F: the raymarch output is premultiplied linear radiance, which clips
    // hard at 1.0 in 8 bits. Mipmaps are built every frame so the sampler can
    // choose an explicit level: skyMirrored() raises it as the mirrored ray
    // approaches the horizon, where a grazing reflection compresses the whole
    // dome into a few rows and a sharp level would just shimmer.
    this.target = new THREE.WebGLCubeRenderTarget(size, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: true,
      depthBuffer: false,
      stencilBuffer: false,
    });

    const rtOpts: THREE.RenderTargetOptions = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    this.rawRT = new THREE.WebGLRenderTarget(size, size, rtOpts);
    this.blendedRT = new THREE.WebGLRenderTarget(size, size, rtOpts);

    this.blendMat = new THREE.ShaderMaterial({
      vertexShader: BLEND_VERTEX,
      fragmentShader: BLEND_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uCurrent: { value: null },
        uHistory: { value: this.target.texture },
        uInvViewProj: { value: new THREE.Matrix4() },
        uCamPos: { value: new THREE.Vector3() },
        uBlend: { value: 0 },
        uHasClouds: { value: 0 },
      },
    });

    this.copyMat = new THREE.ShaderMaterial({
      vertexShader: BLEND_VERTEX,
      fragmentShader: COPY_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      uniforms: { uSrc: { value: null } },
    });

    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.copyMat);
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);

    this.cubeCam = new THREE.CubeCamera(0.001, 100, this.target);
    this.cubeCam.coordinateSystem = renderer.coordinateSystem;
    this.cubeCam.updateCoordinateSystem();

    this.clearToSky();
  }

  /** The cube map itself (RGBA = premultiplied in-scatter, A = transmittance). */
  get texture(): THREE.CubeTexture {
    return this.target.texture;
  }

  /**
   * Clear every face to "no clouds": black in-scatter, unit transmittance. Used
   * once at construction so the water shader never samples an uninitialised
   * target (which would read as a black mirror on the first frames).
   */
  clearToSky() {
    const prevColor = new THREE.Color();
    this.renderer.getClearColor(prevColor);
    const prevAlpha = this.renderer.getClearAlpha();
    this.renderer.setClearColor(0x000000, 1);
    for (let i = 0; i < SKY_CUBE_FACE_COUNT; i++) {
      this.renderer.setRenderTarget(this.target, i);
      this.renderer.clear(true, false, false);
    }
    this.renderer.setRenderTarget(null);
    this.renderer.setClearColor(prevColor, prevAlpha);
  }

  /** Throw the accumulated history away (teleports, parameter jumps). */
  reset() {
    this.fresh = SKY_CUBE_FACE_COUNT;
    this.lastEye.set(1e9, 1e9, 1e9);
  }

  /**
   * Bake one face.
   *
   * @param clouds     The live volumetric system. Must have rendered this frame
   *                   (its uniforms are what the bake reuses).
   * @param camera     The main camera - only its position matters, because the
   *                   cube is a direction lookup and cloud altitude dwarfs any
   *                   difference between the eye and the water surface.
   * @param sunDir     Used only to decide whether the deck has changed enough to
   *                   invalidate the accumulated history.
   * @param drawClouds False when the volumetric pass is off: the face then fades
   *                   to clear sky instead of freezing the last bake.
   */
  update(clouds: VolumetricClouds, camera: THREE.Camera, sunDir: THREE.Vector3, drawClouds: boolean) {
    const p = clouds.params;
    // Coarse signature over the *authored* parameters. Wind drift is deliberately
    // excluded - drifting clouds are exactly what the temporal blend is for.
    const paramKey = `${p.coverage.toFixed(2)}|${p.density.toFixed(1)}|${p.cloudBottom.toFixed(2)}|${p.cloudTop.toFixed(2)}|${p.extinction.toFixed(2)}|${p.scatter.toFixed(2)}`;
    let dirty = paramKey !== this.paramKey;
    this.paramKey = paramKey;

    if (this.lastSun.dot(sunDir) < 0.9994) dirty = true; // ~2 degrees
    camera.getWorldPosition(this.eyePos);
    if (this.lastEye.distanceToSquared(this.eyePos) > 0.04) dirty = true; // 200 m
    if (dirty) {
      this.fresh = SKY_CUBE_FACE_COUNT;
      this.lastSun.copy(sunDir);
      this.lastEye.copy(this.eyePos);
    }

    this.cubeCam.position.copy(this.eyePos);
    this.cubeCam.updateMatrixWorld(true);

    const face = this.face;
    this.face = (face + 1) % SKY_CUBE_FACE_COUNT;
    const faceCam = this.cubeCam.children[face] as THREE.PerspectiveCamera;

    // 1) raymarch the face with the same program the sky pass uses
    if (drawClouds) clouds.renderTo(faceCam, this.rawRT, face);

    // 2) blend against the history held in this face of the cube
    this.invVP.multiplyMatrices(faceCam.projectionMatrix, faceCam.matrixWorldInverse).invert();
    faceCam.getWorldPosition(this.eyePos);
    const bu = this.blendMat.uniforms;
    bu.uCurrent.value = this.rawRT.texture;
    bu.uInvViewProj.value.copy(this.invVP);
    bu.uCamPos.value.copy(this.eyePos);
    bu.uHasClouds.value = drawClouds ? 1 : 0;
    bu.uBlend.value = this.fresh > 0 ? 0 : this.blend;
    this.draw(this.blendMat, this.blendedRT);

    // 3) blit into the cube face. A texture cannot be read and written in the
    //    same draw call, which is why the blend lands in a 2D scratch first.
    this.copyMat.uniforms.uSrc.value = this.blendedRT.texture;
    this.renderer.setRenderTarget(this.target, face);
    this.renderer.render(this.scene, this.quadCam);
    this.renderer.setRenderTarget(null);

    if (this.fresh > 0) this.fresh--;
  }

  private draw(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget) {
    this.quad.material = material;
    this.renderer.setRenderTarget(target);
    this.renderer.clear();
    this.renderer.render(this.scene, this.quadCam);
    this.renderer.setRenderTarget(null);
  }

  dispose() {
    this.target.dispose();
    this.rawRT.dispose();
    this.blendedRT.dispose();
    this.blendMat.dispose();
    this.copyMat.dispose();
    this.quad.geometry.dispose();
  }
}
