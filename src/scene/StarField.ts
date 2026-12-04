import * as THREE from "three";
import {
  GALACTIC_CENTER,
  GALACTIC_NORTH_POLE,
  STAR_CATALOG,
  bvToColor,
  equatorialToSceneMatrix,
  magnitudeToFlux,
  starEquatorialVector,
} from "../astro/stars";

/** Blackbody-like colour from the catalogue's effective temperature. */
function temperatureColor(kelvin: number, out: THREE.Color): THREE.Color {
  const t = THREE.MathUtils.clamp(kelvin, 2600, 16000) / 100;
  let r: number, g: number, b: number;
  if (t <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(t) - 161.1195681661;
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
    b = 255;
  }
  // These are display-RGB estimates; keep them subtle because human scotopic
  // vision sees almost every star as white. Only the brightest stars show hue.
  out.setRGB(r / 255, g / 255, b / 255).lerp(new THREE.Color(0.91, 0.95, 1.0), 0.58);
  return out;
}

/**
 * Crisp, catalogue-driven celestial sphere.
 *
 * The primary resource is the complete Yale Bright Star Catalogue v5 (9,096
 * records, J2000 RA/Dec, V magnitude and effective temperature), packed as four
 * float32 values per star. No equirectangular star texture is magnified: every
 * star is rasterised at its actual angular position with a sub-pixel Gaussian
 * core. The small embedded catalogue remains as an offline fallback.
 */
export class StarField {
  readonly object: THREE.Points;
  /** Resolves once the full catalogue has replaced the embedded fallback. */
  readonly ready: Promise<void>;
  private material: THREE.ShaderMaterial;
  private mwMaterial!: THREE.ShaderMaterial;
  private radius: number;
  private milkyWay: THREE.Points;
  private readonly _eqToScene = new THREE.Matrix4();

  constructor(radius = 20) {
    this.radius = radius;
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uEqToScene: { value: new THREE.Matrix4() },
        uOpacity: { value: 0 },
        uPixelRatio: { value: 1 },
        uExtinction: { value: 0.18 },
        uFluxScale: { value: 1 },
        uClouds: { value: null },
        uResolution: { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: /* glsl */ `
        uniform mat4 uEqToScene;
        uniform float uOpacity;
        uniform float uPixelRatio;
        uniform float uExtinction;
        uniform float uFluxScale;
        attribute float aFlux;
        attribute float aMag;
        attribute vec3 aColor;
        varying vec3 vColor;
        varying float vFlux;

        void main() {
          vec3 local = (uEqToScene * vec4(position, 1.0)).xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(local, 1.0);
          vec3 dir = normalize(local);
          float airMass = 1.0 / max(dir.y + 0.035, 0.035);
          float ext = exp(-uExtinction * (airMass - 1.0) * 0.42);
          float horizonFade = smoothstep(-0.015, 0.12, dir.y);
          // The 0.42 power compresses a 250:1 physical flux range to roughly
          // 10:1, which is close to the eye's own scotopic response. 1.65 puts
          // sixth-magnitude stars at ~12 % grey and Sirius at clipping point.
          vFlux = pow(aFlux, 0.42) * 6.2 * ext * horizonFade * uOpacity * uFluxScale;
          vColor = mix(aColor, aColor * vec3(1.10, 0.91, 0.73),
                       clamp((airMass - 1.0) * 0.10, 0.0, 0.55));

          // A 1 px point is fundamentally unstable: its sample point can miss
          // the core completely. 1.45-4 px sprites with a tight analytic core
          // stay sharp without turning the faint end into large fuzzy discs.
          float size = clamp(2.62 - aMag * 0.205, 1.45, 3.15);
          size += 0.65 * (1.0 - smoothstep(-1.5, 0.5, aMag));
          gl_PointSize = size * uPixelRatio;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uClouds;
        uniform vec2 uResolution;
        varying vec3 vColor;
        varying float vFlux;
        void main() {
          vec2 d = gl_PointCoord - 0.5;
          float r2 = dot(d, d);
          if (r2 > 0.25) discard;
          float core = exp(-r2 * 38.0);
          float halo = 0.055 * exp(-r2 * 9.0);
          float cloudTrans = texture2D(uClouds, gl_FragCoord.xy / uResolution).a;
          float a = vFlux * (core + halo) * cloudTrans;
          if (a < 0.0012) discard;
          gl_FragColor = vec4(vColor * a, 1.0);
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    });

    this.object = new THREE.Points(new THREE.BufferGeometry(), this.material);
    this.object.frustumCulled = false;
    this.object.renderOrder = -1;
    this.object.name = "star-field";
    this.populateFallback();
    this.milkyWay = this.buildMilkyWay();
    this.object.add(this.milkyWay);
    this.ready = this.loadCatalogue();
  }

  private setGeometry(positions: Float32Array, fluxes: Float32Array, mags: Float32Array, colors: Float32Array) {
    const old = this.object.geometry;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("aFlux", new THREE.BufferAttribute(fluxes, 1));
    geo.setAttribute("aMag", new THREE.BufferAttribute(mags, 1));
    geo.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    this.object.geometry = geo;
    old.dispose();
  }

  /**
   * The Milky Way as unresolved stars rather than a texture or a blobby glow.
   *
   * 58,000 faint points are distributed in galactic coordinates: a narrow disc
   * with a thicker bulge toward the centre, clumped by two angular waves, and
   * cut by the Great Rift where dust hides the disc. Because the geometry is
   * built in J2000 equatorial space it uses the same sidereal rotation as the
   * catalogue and can never slide against the real stars.
   */
  private buildMilkyWay() {
    const count = 140000;
    const positions = new Float32Array(count * 3);
    const fluxes = new Float32Array(count);
    const mags = new Float32Array(count);
    const colors = new Float32Array(count * 3);
    const e1 = starEquatorialVector(GALACTIC_CENTER.ra, GALACTIC_CENTER.dec, 1).normalize();
    const e3 = starEquatorialVector(GALACTIC_NORTH_POLE.ra, GALACTIC_NORTH_POLE.dec, 1).normalize();
    const e2 = new THREE.Vector3().crossVectors(e3, e1).normalize();
    const dir = new THREE.Vector3();
    const color = new THREE.Color();
    let seed = 9217;
    const rand = () => {
      seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const gaussian = () => {
      const u = Math.max(rand(), 1e-6);
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
    };
    for (let i = 0; i < count; i++) {
      const l = rand() * Math.PI * 2;
      const toCentre = 0.5 + 0.5 * Math.cos(l);
      // Thin disc, with a 3x thicker bulge in Sagittarius and a 17 % halo of
      // high-latitude streamers so the edge is feathered rather than cut.
      let sigma = 0.050 + 0.025 * rand();
      if (rand() < 0.17) sigma *= 3.2;
      sigma *= 1 + 1.15 * Math.pow(toCentre, 5);
      let b = gaussian() * sigma;

      // Great Rift / Coalsack style dust. It is a density notch, not a painted
      // black band, so individual stars still show through its thinner parts.
      const rift = Math.exp(-Math.pow((b - 0.010 - 0.018 * Math.sin(l * 1.7)) / 0.016, 2));
      if (rand() < rift * (0.35 + 0.35 * toCentre)) continue;

      // Star clouds: broad sinusoidal concentrations along the plane.
      const clump = 0.58
        + 0.24 * Math.sin(l * 6.3 + Math.sin(l * 2.1) * 1.7)
        + 0.18 * Math.sin(l * 13.7 + b * 90.0);
      if (rand() > clump) continue;

      const cb = Math.cos(b);
      dir.copy(e1).multiplyScalar(cb * Math.cos(l))
        .addScaledVector(e2, cb * Math.sin(l))
        .addScaledVector(e3, Math.sin(b))
        .normalize()
        .multiplyScalar(this.radius);
      positions[i * 3] = dir.x;
      positions[i * 3 + 1] = dir.y;
      positions[i * 3 + 2] = dir.z;
      // Fainter than the Yale catalogue's sixth-magnitude limit; only density
      // makes them visible. Slight blue/amber spread mimics the unresolved mix.
      const temp = rand();
      color.setRGB(
        0.72 + 0.16 * temp,
        0.76 + 0.10 * temp,
        0.86 - 0.10 * temp
      );
      colors[i * 3] = color.r;
      colors[i * 3 + 1] = color.g;
      colors[i * 3 + 2] = color.b;
      fluxes[i] = 0.0038 + rand() * 0.0100;
      mags[i] = 6.7 + rand() * 1.4;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("aFlux", new THREE.BufferAttribute(fluxes, 1));
    geo.setAttribute("aMag", new THREE.BufferAttribute(mags, 1));
    geo.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    this.mwMaterial = this.material.clone();
    this.mwMaterial.uniforms.uFluxScale.value = 0.45;
    const points = new THREE.Points(geo, this.mwMaterial);
    points.name = "milky-way-stars";
    points.frustumCulled = false;
    points.renderOrder = -1;
    // Several rejected samples leave trailing zeroes at the origin; drawing a
    // bright cluster at (0,0,0) would put a fake star inside the camera.
    const used = new Uint32Array(count);
    let n = 0;
    for (let i = 0; i < count; i++) {
      if (positions[i * 3] !== 0 || positions[i * 3 + 1] !== 0 || positions[i * 3 + 2] !== 0) used[n++] = i;
    }
    const pos2 = new Float32Array(n * 3);
    const flux2 = new Float32Array(n);
    const mag2 = new Float32Array(n);
    const col2 = new Float32Array(n * 3);
    for (let k = 0; k < n; k++) {
      const i = used[k];
      pos2.set(positions.subarray(i * 3, i * 3 + 3), k * 3);
      flux2[k] = fluxes[i];
      mag2[k] = mags[i];
      col2.set(colors.subarray(i * 3, i * 3 + 3), k * 3);
    }
    geo.setAttribute("position", new THREE.BufferAttribute(pos2, 3));
    geo.setAttribute("aFlux", new THREE.BufferAttribute(flux2, 1));
    geo.setAttribute("aMag", new THREE.BufferAttribute(mag2, 1));
    geo.setAttribute("aColor", new THREE.BufferAttribute(col2, 3));
    geo.setDrawRange(0, n);
    return points;
  }

  private populateFallback() {
    const n = STAR_CATALOG.length;
    const positions = new Float32Array(n * 3);
    const fluxes = new Float32Array(n);
    const mags = new Float32Array(n);
    const colors = new Float32Array(n * 3);
    const tmp = new THREE.Color();
    STAR_CATALOG.forEach((s, i) => {
      const v = starEquatorialVector(s.ra, s.dec, this.radius);
      positions.set([v.x, v.y, v.z], i * 3);
      fluxes[i] = magnitudeToFlux(s.mag);
      mags[i] = s.mag;
      bvToColor(s.bv, tmp);
      colors.set([tmp.r, tmp.g, tmp.b], i * 3);
    });
    this.setGeometry(positions, fluxes, mags, colors);
  }

  private async loadCatalogue() {
    try {
      const response = await fetch("/stars.bsc5");
      if (!response.ok) return;
      const data = new Float32Array(await response.arrayBuffer());
      const n = Math.floor(data.length / 4);
      if (n < 1000) return;
      const positions = new Float32Array(n * 3);
      const fluxes = new Float32Array(n);
      const mags = new Float32Array(n);
      const colors = new Float32Array(n * 3);
      const tmp = new THREE.Color();
      for (let i = 0; i < n; i++) {
        const mag = data[i * 4 + 2];
        const v = starEquatorialVector(data[i * 4], data[i * 4 + 1], this.radius);
        positions.set([v.x, v.y, v.z], i * 3);
        fluxes[i] = magnitudeToFlux(mag);
        mags[i] = mag;
        temperatureColor(data[i * 4 + 3], tmp);
        colors.set([tmp.r, tmp.g, tmp.b], i * 3);
      }
      this.setGeometry(positions, fluxes, mags, colors);
    } catch (error) {
      // Offline/file previews keep the embedded bright-star fallback.
      console.warn("star catalogue unavailable, using embedded bright stars", error);
    }
  }

  private eachMaterial(fn: (m: THREE.ShaderMaterial) => void) {
    fn(this.material);
    if (this.mwMaterial && this.mwMaterial !== this.material) fn(this.mwMaterial);
  }

  setOrientation(latitude: number, lstDeg: number) {
    equatorialToSceneMatrix(latitude, lstDeg, this._eqToScene);
    this.eachMaterial((m) => m.uniforms.uEqToScene.value.copy(this._eqToScene));
  }

  setOpacity(v: number) {
    this.eachMaterial((m) => (m.uniforms.uOpacity.value = v));
    this.object.visible = v > 0.002;
  }

  setPixelRatio(r: number) {
    this.eachMaterial((m) => (m.uniforms.uPixelRatio.value = r));
  }

  setClouds(texture: THREE.Texture | null, width: number, height: number) {
    this.eachMaterial((m) => {
      m.uniforms.uClouds.value = texture;
      m.uniforms.uResolution.value.set(width, height);
    });
  }

  setExtinction(v: number) {
    this.material.uniforms.uExtinction.value = v;
  }
}
