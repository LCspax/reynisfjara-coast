import * as THREE from "three";
import type { Beach } from "../scene/Beach";
import type { StepEvent } from "./controller";

/**
 * Footprints as a single instanced decal draw call.
 *
 * A trail texture would have needed a 17th sampler in a fragment stage that
 * already sits exactly on the WebGL2 minimum of 16. A decal pool costs one draw
 * call, one sampler in its OWN tiny material, and only shades the few pixels a
 * foot actually covers.
 *
 * The mesh is parented to `beach.terrain` on purpose: Beach.setWaterPass()
 * hides the terrain for the transparent half of the frame, so the prints are
 * drawn exactly once (in the opaque pass) and still appear in the planar
 * reflection, where a footprint on wet sand belongs.
 */

const MAX_PRINTS = 256;
const PRINT_LIFE = 46; // seconds, long enough to look back down a beach

function buildStampTexture(): THREE.DataTexture {
  const w = 96;
  const h = 192;
  const data = new Uint8Array(w * h * 4);
  for (let j = 0; j < h; j++) {
    const v = ((j + 0.5) / h) * 2 - 1; // -1 heel .. +1 toe
    for (let i = 0; i < w; i++) {
      const u = ((i + 0.5) / w) * 2 - 1; // -1 .. +1 across the foot
      // One continuous sole: heel, arch, ball and toe pad. ADDING the pads is
      // the important part - max() pinched a waist between them, so at walking
      // distance the print broke into three separate dots like a snowman.
      const heel = Math.exp(-((u / 0.62) ** 2 + ((v + 0.52) / 0.40) ** 2) * 1.7);
      const ball = Math.exp(-((u / 0.82) ** 2 + ((v - 0.26) / 0.46) ** 2) * 1.7);
      const toe = Math.exp(-((u / 0.54) ** 2 + ((v - 0.75) / 0.22) ** 2) * 1.9);
      const arch = Math.exp(-((u / 0.50) ** 2 + (v / 0.40) ** 2) * 1.7) * 0.72;
      // The instep bites one side out of the midfoot: without it the silhouette
      // is a symmetric capsule, which reads as a pebble rather than a foot.
      const instep = Math.exp(-(((u + 0.66) / 0.30) ** 2 + (v / 0.36) ** 2) * 1.6) * 0.38;
      let shape = Math.min(1, Math.max(0, (heel + ball + toe + arch - instep) * 0.78));
      // A broken, granular edge instead of a rubber stamp.
      const grain =
        0.5 +
        0.5 * Math.sin(i * 12.9898 + j * 78.233) * Math.sin(i * 0.71 + j * 1.37);
      shape *= 0.90 + 0.10 * grain;
      shape = Math.min(1, Math.max(0, shape));
      // R = the shadowed depression. It must be a SOLID silhouette, not an
      // outline, or the bright rim is all that survives at walking distance.
      const imprint = smoothstep(0.24, 0.48, shape);
      // G = the pushed-up lip, but only on the side facing the light. A full
      // bright ring round the print is what made it read as a crater.
      const edge = smoothstep(0.10, 0.28, shape) * (1 - smoothstep(0.40, 0.66, shape));
      const lit = 0.10 + 0.90 * smoothstep(-0.35, 0.75, -u * 0.55 + v * 0.62);
      const o = (j * w + i) * 4;
      data[o] = Math.round(imprint * 255);
      data[o + 1] = Math.round(edge * lit * 255);
      data[o + 2] = Math.round(grain * 255);
      data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function smoothstep(a: number, b: number, x: number) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function quadGeometry(): THREE.BufferGeometry {
  // Local +Z is the direction the toe points. XZ plane, y = 0.
  const geo = new THREE.BufferGeometry();
  const p = new Float32Array([
    -0.5, 0, -0.5,
    0.5, 0, -0.5,
    0.5, 0, 0.5,
    -0.5, 0, 0.5,
  ]);
  const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  geo.setAttribute("position", new THREE.BufferAttribute(p, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  return geo;
}

const UP = new THREE.Vector3(0, 1, 0);

export class Footprints {
  readonly mesh: THREE.InstancedMesh;
  private readonly stampTex = buildStampTexture();
  private readonly births = new Float32Array(MAX_PRINTS).fill(-1e6);
  private readonly surfaces = new Float32Array(MAX_PRINTS);
  private readonly strengths = new Float32Array(MAX_PRINTS);
  private readonly birthAttr: THREE.InstancedBufferAttribute;
  private readonly surfaceAttr: THREE.InstancedBufferAttribute;
  private readonly strengthAttr: THREE.InstancedBufferAttribute;
  private readonly dummy = new THREE.Object3D();
  private readonly qYaw = new THREE.Quaternion();
  private readonly qTilt = new THREE.Quaternion();
  private readonly normal = new THREE.Vector3();
  private cursor = 0;
  private time = 0;

  constructor(private readonly beach: Beach) {
    const geo = quadGeometry();
    this.birthAttr = new THREE.InstancedBufferAttribute(this.births, 1);
    this.surfaceAttr = new THREE.InstancedBufferAttribute(this.surfaces, 1);
    this.strengthAttr = new THREE.InstancedBufferAttribute(this.strengths, 1);
    geo.setAttribute("aBirth", this.birthAttr);
    geo.setAttribute("aSurface", this.surfaceAttr);
    geo.setAttribute("aStrength", this.strengthAttr);

    const material = new THREE.ShaderMaterial({
      name: "walk-footprints",
      uniforms: {
        uStamp: { value: this.stampTex },
        uTime: { value: 0 },
        uLife: { value: PRINT_LIFE },
      },
      vertexShader: /* glsl */ `
        attribute float aBirth;
        attribute float aSurface;
        attribute float aStrength;
        varying vec2 vUv;
        varying float vBirth;
        varying float vSurface;
        varying float vStrength;
        void main() {
          vUv = uv;
          vBirth = aBirth;
          vSurface = aSurface;
          vStrength = aStrength;
          gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform sampler2D uStamp;
        uniform float uTime;
        uniform float uLife;
        varying vec2 vUv;
        varying float vBirth;
        varying float vSurface;
        varying float vStrength;
        void main() {
          float age = uTime - vBirth;
          if (age < 0.0 || age > uLife) discard;
          vec4 s = texture2D(uStamp, vUv);
          float fade = 1.0 - smoothstep(uLife * 0.58, uLife, age);
          float a = max(s.r, s.g * 0.85) * fade * vStrength;
          if (a < 0.004) discard;
          // A footprint is a SHADOW first. Snow especially needs the depression
          // to be far darker than the surface: matching the snow's own tone left
          // only the bright lip visible, i.e. a ring instead of a foot. Values
          // are display-space; the beach already writes its own grade().
          vec3 shade = mix(vec3(0.032, 0.030, 0.030), vec3(0.24, 0.29, 0.36), vSurface);
          vec3 rim = mix(vec3(0.30, 0.27, 0.23), vec3(0.82, 0.87, 0.93), vSurface);
          vec3 col = shade + rim * s.g * 0.55 + (s.b - 0.5) * 0.020;
          gl_FragColor = vec4(col, a * mix(0.96, 0.90, vSurface));
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    this.mesh = new THREE.InstancedMesh(geo, material, MAX_PRINTS);
    this.mesh.name = "walk-footprints";
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 0.5;
    // Hide every unused slot until a step claims it.
    for (let i = 0; i < MAX_PRINTS; i++) {
      this.dummy.position.set(0, -10, 0);
      this.dummy.scale.setScalar(0);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(i, this.dummy.matrix);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    beach.terrain.add(this.mesh);
  }

  update(time: number) {
    this.time = time;
    (this.mesh.material as THREE.ShaderMaterial).uniforms.uTime.value = time;
  }

  /** One footfall. `surface` 0 = sand, 1 = snow. */
  stamp(step: StepEvent, time: number) {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % MAX_PRINTS;

    const h = this.beach.height(step.x, step.z);
    // A hair above the analytic height. The GPU decodes the same field from a
    // 16-bit texture; 12 mm clears the quantisation without lifting the decal.
    const y = h + 0.000012;
    const e = 0.00025;
    const hx = (this.beach.height(step.x + e, step.z) - this.beach.height(step.x - e, step.z)) / (2 * e);
    const hz = (this.beach.height(step.x, step.z + e) - this.beach.height(step.x, step.z - e)) / (2 * e);
    this.normal.set(-hx, 1, -hz).normalize();
    this.qTilt.setFromUnitVectors(UP, this.normal);
    const fx = -Math.sin(step.yaw);
    const fz = -Math.cos(step.yaw);
    this.qYaw.setFromAxisAngle(UP, Math.atan2(fx, fz) + step.splay);
    this.dummy.quaternion.copy(this.qTilt).multiply(this.qYaw);

    // Slightly larger than a bare foot (0.26 m): a first-person eye is 1.7 m
    // up, and a literal-size print is a 6 px smudge two steps away.
    const lengthM = 0.38 * (0.94 + 0.12 * step.weight);
    const widthM = 0.175 * (0.94 + 0.12 * step.weight);
    this.dummy.scale.set(widthM * 0.001, 1, lengthM * 0.001);
    this.dummy.position.set(step.x, y, step.z);
    this.dummy.updateMatrix();
    this.mesh.setMatrixAt(i, this.dummy.matrix);

    this.births[i] = time;
    this.surfaces[i] = step.surface === "snow" ? 1 : 0;
    // Wet sand takes a deeper, darker print than dry dune sand.
    this.strengths[i] = Math.min(1, step.weight * (h < 0.0016 ? 1.12 : 0.92));
    this.birthAttr.needsUpdate = true;
    this.surfaceAttr.needsUpdate = true;
    this.strengthAttr.needsUpdate = true;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose() {
    this.beach.terrain.remove(this.mesh);
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.stampTex.dispose();
  }
}
