import * as THREE from "three";
import { SHADOW_CASCADES, shadowUniformNames } from "./shadowChunk";
import { H_MAX, H_MIN, TERRAIN_SIZE } from "../beach/constants";

/**
 * Cascaded sun shadows for the coastal scene.
 *
 * Why this is not `renderer.shadowMap`:
 *
 *   Every surface here is a hand-written ShaderMaterial - the sand, the sea, the
 *   scanned rock, the grass blades - and none of them include three's lighting
 *   chunks. `renderer.shadowMap` only feeds materials that ask for it through
 *   `<lights_fragment_*>`; switching the beach to MeshStandardMaterial would
 *   throw away the entire look. So the map is built here (a depth-ish prepass per
 *   cascade) and sampled in the shaders through `sunShadow()` in shadowChunk.ts.
 *
 *   The casters are the three things that actually occlude the sun at this scale:
 *   the host terrain (which carries Reynisfjall's real DEM), the scanned massif
 *   backing, and the Reynisdrangar stacks. The massif's ~270 tiled blocks are NOT
 *   included: they are 7.9 M triangles sitting on the backing surface, so their
 *   silhouette is already in the map, and drawing them three times a frame would
 *   cost more than the whole main pass.
 *
 * Budget: three cascades at 2048², drawn only when the sun or the eye has
 * actually moved. With the clock frozen and the camera still, the pass is free.
 */

export interface ShadowSystemOptions {
  /** Side length of each cascade's map, texels. */
  mapSize?: number;
  /** Far edges of the cascades, km. Length must be SHADOW_CASCADES. */
  splits?: number[];
  /** Master on/off, also exposed as `?shadow=0`. */
  enabled?: boolean;
  /** 0..1, how much of the direct sun a shadow removes. */
  strength?: number;
  /** Multiplier on the per-texel depth bias. Raise it if acne appears. */
  bias?: number;
}

interface Caster {
  mesh: THREE.Mesh;
  /** The material(s) the mesh draws with outside the shadow pass. */
  original: THREE.Material | THREE.Material[];
  /** Depth-only stand-in. */
  depth: THREE.Material;
  /** Optional group, so a whole set can be switched off (see setGroupEnabled). */
  group: string;
  enabled: boolean;
  /** Only drawn into the cascades that cover the near field. */
  nearOnly: boolean;
}

interface CascadeState {
  camera: THREE.OrthographicCamera;
  /** Layer inside the shared array target. */
  layer: number;
  matrix: THREE.Matrix4;
  /** Orientation-only light basis, reused for the texel snap. */
  rot: THREE.Matrix4;
  rotInv: THREE.Matrix4;
  center: THREE.Vector3;
  texel: number;
  bias: number;
  split: number;
}

const UP_Y = new THREE.Vector3(0, 1, 0);
const UP_Z = new THREE.Vector3(0, 0, 1);
const ORIGIN = new THREE.Vector3();

/** Half-pixel-offset matrix: clip space [-1,1] -> texture space [0,1]. */
const BIAS_MATRIX = new THREE.Matrix4().set(
  0.5, 0, 0, 0.5,
  0, 0.5, 0, 0.5,
  0, 0, 0.5, 0.5,
  0, 0, 0, 1
);

/**
 * Depth-only programs.
 *
 * `gl_FragCoord.z` is already the [0,1] window depth for the orthographic light
 * camera, and `packDepthToRGBA` writes it into the RGBA8 target with ~32 bits of
 * effective precision. Clearing that target to white packs to 1.0, i.e. "nothing
 * here", so unwritten pixels read as lit.
 */
const DEPTH_FRAGMENT = /* glsl */ `
#include <packing>
void main() {
  // Exactly 1.0 packs to 0 with fract(), which would read as "occluder at the
  // near plane"; the far plane is never a caster, so nudging it is free.
  gl_FragColor = packDepthToRGBA(min(gl_FragCoord.z, 0.99999));
}
`;

const PLAIN_DEPTH_VERTEX = /* glsl */ `
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/**
 * The host terrain stores its heights only in the height texture: the geometry
 * is a flat grid in xz. Its depth stand-in therefore has to displace the same
 * way the visible material does, or the mountain casts a shadow the shape of a
 * beach towel.
 */
const HEIGHT_DEPTH_VERTEX = /* glsl */ `
uniform sampler2D uHeight;
uniform float uTerrainSize;
uniform float uHeightMin;
uniform float uHeightSpan;

void main() {
  vec3 p = position;
  vec2 uv = clamp(p.xz / uTerrainSize + 0.5, 0.0, 1.0);
  vec4 s = textureLod(uHeight, uv, 0.0);
  p.y = (s.r + s.g / 255.0) * uHeightSpan + uHeightMin;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}
`;

export class ShadowSystem {
  /** Shared uniform record: hand this to every material that should receive. */
  readonly uniforms: Record<string, THREE.IUniform>;

  enabled: boolean;
  strength: number;

  private readonly renderer: THREE.WebGLRenderer;
  private mapSize: number;
  private splits: number[];
  private biasScale: number;
  private readonly cascades: CascadeState[] = [];
  private target: THREE.WebGLArrayRenderTarget;
  private readonly casters: Caster[] = [];
  private readonly plainDepth: THREE.ShaderMaterial;
  private readonly corners = Array.from({ length: 8 }, () => new THREE.Vector3());

  /** Set when the casters or the map changed and the maps must be redrawn. */
  private dirty = true;
  /** Last fit: position + orientation + projection + sun. */
  private readonly signature = new Float64Array(16);
  private readonly lastSignature = new Float64Array(16).fill(Number.NaN);

  // scratch
  private readonly _right = new THREE.Vector3();
  private readonly _up = new THREE.Vector3();
  private readonly _fwd = new THREE.Vector3();
  private readonly _center = new THREE.Vector3();
  private readonly _ls = new THREE.Vector3();
  private readonly _sunNeg = new THREE.Vector3();
  private readonly _clear = new THREE.Color();

  constructor(renderer: THREE.WebGLRenderer, options: ShadowSystemOptions = {}) {
    this.renderer = renderer;
    this.mapSize = Math.max(256, Math.round(options.mapSize ?? 2048));
    this.splits = (options.splits ?? [0.03, 0.26, 1.9]).slice(0, SHADOW_CASCADES);
    while (this.splits.length < SHADOW_CASCADES) {
      this.splits.push(this.splits[this.splits.length - 1] * 2);
    }
    this.enabled = options.enabled ?? true;
    this.strength = options.strength ?? 0.92;
    this.biasScale = options.bias ?? 3.5;

    this.uniforms = {
      [shadowUniformNames.strength]: { value: this.strength },
      [shadowUniformNames.map]: { value: null as THREE.Texture | null },
    };
    for (let i = 0; i < SHADOW_CASCADES; i++) {
      this.uniforms[shadowUniformNames.matrix(i)] = { value: new THREE.Matrix4() };
      this.uniforms[shadowUniformNames.params(i)] = { value: new THREE.Vector4(0.01, 0, this.mapSize, 0) };
    }

    this.plainDepth = new THREE.ShaderMaterial({
      vertexShader: PLAIN_DEPTH_VERTEX,
      fragmentShader: DEPTH_FRAGMENT,
      side: THREE.FrontSide,
    });

    this.target = this.createTarget();
    for (let i = 0; i < SHADOW_CASCADES; i++) {
      const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.0005, 1);
      camera.layers.set(ShadowSystem.LAYER);
      // Cascade 2 is one 1.9 km box: everything in it is at most a few pixels
      // tall, so the near-only casters are not worth their triangles there.
      if (i < SHADOW_CASCADES - 1) camera.layers.enable(ShadowSystem.NEAR_LAYER);
      this.cascades.push({
        camera,
        layer: i,
        matrix: new THREE.Matrix4(),
        rot: new THREE.Matrix4(),
        rotInv: new THREE.Matrix4(),
        center: new THREE.Vector3(),
        texel: 0.01,
        bias: 0,
        split: this.splits[i],
      });
    }
  }

  /**
   * Objects that cast are moved to their own layer. The shadow camera then sees
   * ONLY them, which is what keeps the star field, the props and the water out
   * of the map without walking the scene to hide things every frame.
   */
  static readonly LAYER = 2;
  /**
   * Casters that are only worth drawing in the near slices.
   *
   * The massif's tiled blocks belong here: at 30-260 m they are the rocks you
   * can see shading the sand, and beyond the second cascade the backing plane
   * already carries the same silhouette for a hundredth of the triangles.
   */
  static readonly NEAR_LAYER = 3;

  /**
   * One array texture, one layer per cascade.
   *
   * This is not a micro-optimisation. The beach fragment stage already sits at
   * the 16-texture-unit limit of the spec (BEACH_COMMON alone samples the height
   * field, the shore-distance field, four PBR pairs, foam, bubbles, caustics,
   * wave normals, the cloud weather map, the baked sky cube and the reflection),
   * and three separate samplers pushed it over: `VALIDATE_STATUS false -
   * FRAGMENT shader texture image units count exceeds MAX_TEXTURE_IMAGE_UNITS`.
   * A 2D array costs one unit for all three cascades.
   *
   * RGBA8: the depth is packed by the depth pass, so no depth texture is needed
   * and every driver samples this identically.
   */
  private createTarget() {
    const target = new THREE.WebGLArrayRenderTarget(this.mapSize, this.mapSize, SHADOW_CASCADES, {
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    target.texture.colorSpace = THREE.NoColorSpace;
    return target;
  }

  /**
   * Register a caster drawn with its own geometry.
   *
   * `visible` is left alone: the pass forces visibility on its own, because the
   * beach toggles its shells off for the reflection and water passes.
   */
  addCaster(
    mesh: THREE.Object3D,
    depthMaterial?: THREE.Material,
    group = "default",
    nearOnly = false
  ) {
    if (!(mesh as THREE.Mesh).isMesh) return;
    const m = mesh as THREE.Mesh;
    m.layers.enable(ShadowSystem.LAYER);
    if (nearOnly) m.layers.enable(ShadowSystem.NEAR_LAYER);
    this.casters.push({
      mesh: m,
      original: m.material,
      depth: depthMaterial ?? this.plainDepth,
      group,
      enabled: true,
      nearOnly,
    });
    this.dirty = true;
  }

  /**
   * Switch a whole group of casters off without unregistering it.
   *
   * Exists for the massif's tiled blocks: they are the most expensive thing that
   * could occlude (7.9 M triangles) and the only way to know whether they earn
   * their frame time is to A/B them inside one page load.
   */
  setGroupEnabled(group: string, enabled: boolean) {
    let changed = false;
    for (const caster of this.casters) {
      if (caster.group !== group || caster.enabled === enabled) continue;
      caster.enabled = enabled;
      changed = true;
    }
    // No change, no redraw: this is called from the per-frame ablation path.
    if (changed) this.dirty = true;
  }

  /**
   * Register a mesh whose height lives in a height texture.
   *
   * `sizeKm` is the world size the texture covers (the beach bakes TERRAIN_SIZE,
   * the lab uses its own), and `hMin`/`hSpan` the decode range.
   */
  addHeightFieldCaster(
    mesh: THREE.Object3D,
    heightTexture: THREE.Texture,
    sizeKm = TERRAIN_SIZE,
    hMin = H_MIN,
    hSpan = H_MAX - H_MIN
  ) {
    const material = new THREE.ShaderMaterial({
      vertexShader: HEIGHT_DEPTH_VERTEX,
      fragmentShader: DEPTH_FRAGMENT,
      side: THREE.FrontSide,
      uniforms: {
        uHeight: { value: heightTexture },
        uTerrainSize: { value: sizeKm },
        uHeightMin: { value: hMin },
        uHeightSpan: { value: hSpan },
      },
    });
    this.addCaster(mesh, material);
  }

  /** Every mesh under `root`, for assemblies that own their own hierarchy. */
  addCasterTree(
    root: THREE.Object3D,
    exclude?: (mesh: THREE.Mesh) => boolean,
    group = "default",
    nearOnly = false
  ) {
    root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      if (exclude?.(mesh)) return;
      this.addCaster(mesh, undefined, group, nearOnly);
    });
  }

  setMapSize(size: number) {
    const next = Math.max(256, Math.round(size));
    if (next === this.mapSize) return;
    this.mapSize = next;
    this.target.dispose();
    this.target = this.createTarget();
    this.dirty = true;
  }

  setSplits(splits: number[]) {
    this.splits = splits.slice(0, SHADOW_CASCADES);
    while (this.splits.length < SHADOW_CASCADES) {
      this.splits.push(this.splits[this.splits.length - 1] * 2);
    }
    this.dirty = true;
  }

  /** Force a redraw next frame (after a caster's geometry or visibility changed). */
  invalidate() {
    this.dirty = true;
  }

  /**
   * Read one cascade back and summarise it.
   *
   * Dev only (`?perf=1` -> `__dev.shadowProbe()`). A shadow map that is entirely
   * white is an empty map - no caster reached it - which is a completely
   * different bug from a map that is dark and then sampled through a broken
   * matrix, and the two look identical in the final frame.
   */
  probe(index = 1, count = 4096) {
    const cascade = this.cascades[Math.max(0, Math.min(this.cascades.length - 1, index))];
    const size = this.mapSize;
    const pixels = new Uint8Array(size * size * 4);
    this.renderer.readRenderTargetPixels(this.target, 0, 0, size, size, pixels, cascade.layer);
    let min = 255;
    let max = 0;
    let dark = 0;
    // Strided over the whole map: the first N pixels are one or two rows of the
    // border, which is empty in every cascade that is not filled edge to edge.
    const total = Math.min(count, size * size);
    const stride = Math.max(1, Math.floor((size * size) / total));
    let sampled = 0;
    for (let i = 0; i < size * size; i += stride) {
      const v = pixels[i * 4];
      min = Math.min(min, v);
      max = Math.max(max, v);
      if (v < 250) dark++;
      sampled++;
    }
    return {
      size,
      split: cascade.split,
      texelKm: cascade.texel,
      bias: cascade.bias,
      near: cascade.camera.near,
      far: cascade.camera.far,
      cameraY: cascade.camera.position.y,
      casters: this.casters.length,
      min,
      max,
      darkFraction: dark / Math.max(sampled, 1),
    };
  }

  /**
   * Fit the cascades, then draw whatever is stale.
   *
   * Must run before the main pass: the reflection and the water composite both
   * sample the sea, and a shadow map published after them would land one frame
   * late in the mirror.
   */
  update(scene: THREE.Scene, camera: THREE.PerspectiveCamera, sunDir: THREE.Vector3) {
    const strength = this.enabled && sunDir.y > 0.002 ? this.strength : 0;
    this.uniforms[shadowUniformNames.strength].value = strength;

    this.cameraSignature(camera, sunDir);
    const stale = this.dirty || !this.signatureEquals();
    if (stale) {
      this.fitAll(camera, sunDir);
      this.signature.forEach((v, i) => (this.lastSignature[i] = v));
      this.dirty = false;
    }
    if (strength <= 0.001) return;

    // Publish the matrices every frame (they are the same objects the materials
    // hold, so this is a copy into an already-uploaded uniform).
    for (let i = 0; i < SHADOW_CASCADES; i++) {
      const c = this.cascades[i];
      (this.uniforms[shadowUniformNames.matrix(i)].value as THREE.Matrix4).copy(c.matrix);
      (this.uniforms[shadowUniformNames.params(i)].value as THREE.Vector4).set(
        c.texel,
        c.bias,
        this.mapSize,
        c.split
      );
    }
    this.uniforms[shadowUniformNames.map].value = this.target.texture;
    if (!stale) return;
    this.renderMaps(scene);
  }

  private cameraSignature(camera: THREE.PerspectiveCamera, sunDir: THREE.Vector3) {
    const p = camera.position;
    const q = camera.quaternion;
    const s = this.signature;
    s[0] = p.x; s[1] = p.y; s[2] = p.z;
    s[3] = q.x; s[4] = q.y; s[5] = q.z; s[6] = q.w;
    s[7] = camera.fov; s[8] = camera.aspect; s[9] = camera.near;
    // The sun moves continuously while the clock runs; 0.02 deg is far below the
    // texel size at any cascade and still skips most frames at 120x.
    s[10] = sunDir.x; s[11] = sunDir.y; s[12] = sunDir.z;
  }

  private signatureEquals() {
    const a = this.signature;
    const b = this.lastSignature;
    // 0.02 deg ~ 3.5e-4 rad, so compare the sun direction through its dot with
    // the stored vector rather than component-wise (component deltas near the
    // poles are not angles).
    if (a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2]) return false;
    if (a[3] !== b[3] || a[4] !== b[4] || a[5] !== b[5] || a[6] !== b[6]) return false;
    if (a[7] !== b[7] || a[8] !== b[8] || a[9] !== b[9]) return false;
    const dot = a[10] * b[10] + a[11] * b[11] + a[12] * b[12];
    return dot > 0.99999994; // cos(0.02 deg)
  }

  private fitAll(camera: THREE.PerspectiveCamera, sunDir: THREE.Vector3) {
    let near = Math.max(camera.near, 1e-5);
    for (let i = 0; i < SHADOW_CASCADES; i++) {
      const far = Math.max(this.splits[i], near * 2);
      this.fit(this.cascades[i], camera, sunDir, near, far, far);
      near = far;
    }
  }

  private fit(
    c: CascadeState,
    camera: THREE.PerspectiveCamera,
    sunDir: THREE.Vector3,
    nearKm: number,
    farKm: number,
    split: number
  ) {
    const tanY = Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
    const tanX = tanY * camera.aspect;
    const e = camera.matrixWorld.elements;
    this._right.set(e[0], e[1], e[2]);
    this._up.set(e[4], e[5], e[6]);
    this._fwd.set(-e[8], -e[9], -e[10]);

    this._center.set(0, 0, 0);
    for (let i = 0; i < 8; i++) {
      const d = i < 4 ? nearKm : farKm;
      const sx = i & 1 ? 1 : -1;
      const sy = i & 2 ? 1 : -1;
      const corner = this.corners[i];
      corner
        .copy(camera.position)
        .addScaledVector(this._fwd, d)
        .addScaledVector(this._right, sx * tanX * d)
        .addScaledVector(this._up, sy * tanY * d);
      this._center.add(corner);
    }
    this._center.multiplyScalar(1 / 8);

    // Light basis. `lookAt(0, -sunDir)` gives a camera whose +Z is the sun
    // direction, which is exactly a light sitting on that side looking back.
    this._sunNeg.copy(sunDir).negate();
    const upRef = Math.abs(sunDir.y) > 0.98 ? UP_Z : UP_Y;
    c.rot.lookAt(ORIGIN, this._sunNeg, upRef);
    c.rotInv.copy(c.rot).transpose();

    // Square box around the slice. A non-square ortho on a square map would
    // stretch the texels and waste half of them.
    let hx = 0;
    let hy = 0;
    for (let i = 0; i < 8; i++) {
      this._ls.copy(this.corners[i]).sub(this._center).applyMatrix4(c.rot);
      hx = Math.max(hx, Math.abs(this._ls.x));
      hy = Math.max(hy, Math.abs(this._ls.y));
    }
    // Quantised so the texel grid does not crawl with every centimetre of eye
    // movement (the classic shimmer on a static wall).
    const h = Math.ceil(Math.max(hx, hy) * 128) / 128;
    const texel = (2 * h) / this.mapSize;

    // Texel snapping: place the box centre exactly on the grid.
    this._ls.copy(this._center).applyMatrix4(c.rot);
    this._ls.x = Math.round(this._ls.x / texel) * texel;
    this._ls.y = Math.round(this._ls.y / texel) * texel;
    c.center.copy(this._ls).applyMatrix4(c.rotInv);

    let zMin = Infinity;
    let zMax = -Infinity;
    for (let i = 0; i < 8; i++) {
      this._ls.copy(this.corners[i]).sub(c.center).applyMatrix4(c.rot);
      zMin = Math.min(zMin, this._ls.z);
      zMax = Math.max(zMax, this._ls.z);
    }

    // Pull the box back toward the sun so anything standing between the sun and
    // the receivers - the massif above a patch of meadow, a stack above the surf
    // - is inside the map instead of clipped by its near plane.
    const halfDepth = Math.max((zMax - zMin) * 0.5, texel);
    const distance = halfDepth + ShadowSystem.CASTER_MARGIN;

    c.camera.position.copy(c.center).addScaledVector(sunDir, distance);
    c.camera.up.copy(upRef);
    c.camera.lookAt(c.center);
    c.camera.left = -h;
    c.camera.right = h;
    c.camera.top = h;
    c.camera.bottom = -h;
    c.camera.near = Math.max(0.0002, distance - halfDepth - ShadowSystem.CASTER_MARGIN);
    c.camera.far = distance + halfDepth + 0.002;
    c.camera.updateProjectionMatrix();
    c.camera.updateMatrixWorld();
    c.camera.matrixWorldInverse.copy(c.camera.matrixWorld).invert();

    c.matrix.copy(BIAS_MATRIX).multiply(c.camera.projectionMatrix).multiply(c.camera.matrixWorldInverse);
    c.texel = texel;
    // Depth units per texel, times the slope factor. The normal offset removes
    // most of the acne already; this covers the rest without lifting contacts.
    c.bias = (texel * this.biasScale * 2.0) / Math.max(c.camera.far - c.camera.near, 1e-5);
    c.split = split;
  }

  /** How far a caster may stand above/behind the slice, km. */
  private static readonly CASTER_MARGIN = 0.55;

  private renderMaps(scene: THREE.Scene) {
    const renderer = this.renderer;
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    const previousAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this._clear);

    // White clears to depth 1.0 (see DEPTH_FRAGMENT), i.e. "nothing occludes".
    renderer.setClearColor(0xffffff, 1);
    renderer.autoClear = false;

    // The beach hides its own shells for the reflection and water passes and the
    // caller hides the massif between them; a caster that is currently hidden by
    // another pass must still occlude. Visibility is restored exactly, not to
    // `true`, or the next pass would draw something that was meant to be hidden.
    const visibility = this.casters.map((caster) => caster.mesh.visible);
    for (let i = 0; i < this.casters.length; i++) {
      const caster = this.casters[i];
      if (!caster.enabled) {
        caster.mesh.visible = false;
        continue;
      }
      caster.mesh.material = caster.depth;
      caster.mesh.visible = true;
    }
    try {
      for (const cascade of this.cascades) {
        // Second argument is the array layer three attaches to the framebuffer.
        renderer.setRenderTarget(this.target, cascade.layer);
        renderer.clear(true, true, false);
        renderer.render(scene, cascade.camera);
      }
    } finally {
      for (let i = 0; i < this.casters.length; i++) {
        const caster = this.casters[i];
        if (caster.enabled) caster.mesh.material = caster.original;
        caster.mesh.visible = visibility[i];
      }
      renderer.setRenderTarget(previousTarget);
      renderer.setClearColor(this._clear, previousAlpha);
      renderer.autoClear = previousAutoClear;
    }
  }

  dispose() {
    this.target.dispose();
    this.plainDepth.dispose();
    for (const caster of this.casters) {
      if (caster.depth !== this.plainDepth) caster.depth.dispose();
    }
    this.casters.length = 0;
  }
}
