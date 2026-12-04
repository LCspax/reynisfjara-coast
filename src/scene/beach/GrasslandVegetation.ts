import * as THREE from "three";
import {
  ProceduralGrassland,
  type GrasslandFieldSource,
  type GrasslandLighting,
} from "../../grassland";
import { coastOffsetAt, type HeightField } from "./heightField";
import { RenderedGroundHeight } from "./renderedGround";

const UNIT_TO_KM = 0.001;
const FIELD_INLAND_KM = 0.12;
const FIELD_Z_KM = 0.0;

const smoothstep = (a: number, b: number, v: number) => {
  const t = THREE.MathUtils.clamp((v - a) / Math.max(b - a, 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
};

function hash2(x: number, z: number) {
  const v = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return v - Math.floor(v);
}

function noise2(x: number, z: number) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return (a + (b - a) * ux) * (1 - uz) + (c + (d - c) * ux) * uz;
}

function fbm(x: number, z: number) {
  return (
    noise2(x, z) * 0.53 +
    noise2(x * 2.04 + 7.1, z * 2.04 + 3.3) * 0.27 +
    noise2(x * 4.11 + 13.7, z * 4.11 + 9.2) * 0.13 +
    noise2(x * 8.07 + 2.4, z * 8.07 + 17.9) * 0.07
  );
}

/**
 * Host-scene adapter for the metre-authored procedural grass.
 *
 * The beach is in kilometres and owns the real ground; this class builds a
 * local 800 m coastal meadow around the waterline, bakes beach height and a
 * growth mask into the grass field, and converts the results back to km in the
 * vertex shader. The grass ground mesh is intentionally hidden so the beach
 * terrain, its wet band and foam remain the single ground surface.
 */
export class GrasslandVegetation extends THREE.Group {
  readonly grass: ProceduralGrassland;
  /** Extra 0..2 gain on the wind inherited from the cloud system. */
  windGain = 1;

  private readonly atmoUniforms: Record<string, THREE.IUniform>;
  private readonly lighting: GrasslandLighting = {
    sunDirection: new THREE.Vector3(0, 1, 0),
    sunColor: new THREE.Color(1, 0.94, 0.84),
    sunIntensity: 1.0,
    ambientColor: new THREE.Color("#8fa5b2").multiplyScalar(0.36),
    fogColor: new THREE.Color("#b5c4cd"),
    fogDensity: 0.0006,
  };
  private readonly dayAmbient = new THREE.Color("#9db1bd");
  private readonly nightAmbient = new THREE.Color("#1b2833");
  private readonly dayFog = new THREE.Color("#b7c6d0");
  private readonly nightFog = new THREE.Color("#101920");

  constructor(heightField: HeightField, atmoUniforms: Record<string, THREE.IUniform>) {
    super();
    this.name = "coastal-grassland";
    this.atmoUniforms = atmoUniforms;

    const originX = coastOffsetAt(FIELD_Z_KM) - FIELD_INLAND_KM;
    const origin = new THREE.Vector3(originX, 0, FIELD_Z_KM);
    const ground = new RenderedGroundHeight(FIELD_Z_KM - 0.44, FIELD_Z_KM + 0.44);

    const field: GrasslandFieldSource = {
      heightAt: (x, z) => {
        const wx = origin.x + x * UNIT_TO_KM;
        const wz = origin.z + z * UNIT_TO_KM;
        return ground.heightAt(wx, wz) * 1000;
      },
      maskAt: (x, z) => {
        const wx = origin.x + x * UNIT_TO_KM;
        const wz = origin.z + z * UNIT_TO_KM;
        const heightM = ground.heightAt(wx, wz) * 1000;
        const inlandM = heightField.shoreDistanceAt(wx, wz) * 1000;

        // A wide, bare beach. This used to start 10 m behind the waterline, which
        // is inside the swash: the meadow ran straight down to the surf and the
        // whole backshore was green. Reynisfjara's outwash is bare for hundreds of
        // metres, so the sward starts behind the storm ridge. The edge wanders
        // +/-23 m with a low-frequency field so it never reads as a drawn line,
        // and a height gate keeps sand that the tide still reaches plant-free.
        const edgeNoise = fbm(wx * 2.6 + 11.2, wz * 2.1 + 4.4);
        const bare = 74 + (edgeNoise - 0.5) * 40;
        const shoreFade = smoothstep(bare, bare + 24, inlandM);
        const duneFade = smoothstep(1.3, 2.7, heightM);

        // Grass stops below the tuff wall; moss survives a little higher.
        const altitudeFade = 1 - smoothstep(46, 76, heightM);
        // Broad grazing / exposure patches, not a uniform carpet.
        const patch =
          fbm(wx * 21.0 + 2.7, wz * 18.0 + 5.2) * 0.58 +
          fbm(wx * 63.0 + 8.4, wz * 57.0 + 1.9) * 0.42;
        const cover = 0.40 + 0.60 * smoothstep(0.30, 0.55, patch);
        return shoreFade * duneFade * altitudeFade * cover;
      },
      vigourAt: (x, z) => {
        const wx = origin.x + x * UNIT_TO_KM;
        const wz = origin.z + z * UNIT_TO_KM;
        // Wider range than before (0.2-1). Vigour scales blade height, so this is
        // what puts tall stands next to cropped hollows instead of one flat height.
        return THREE.MathUtils.clamp(
          fbm(wx * 24.0 + 3.1, wz * 21.0 + 15.4) * 0.66 +
            fbm(wx * 78.0 + 8.7, wz * 71.0 + 1.2) * 0.34,
          0.12,
          1
        );
      },
    };

    this.grass = new ProceduralGrassland({
      fieldSource: field,
      worldOrigin: origin,
      worldUnitsPerMeter: UNIT_TO_KM,
      terrainTextures: false,
      frustumCulled: false,
      manualGrade: true,
      rootSink: 0.035,
      params: {
        seed: 3187,
        coverage: 1.0,
        density: 1.9,
        heightScale: 0.34,
        widthScale: 0.92,
        bladeSegments: 3,
        windStrength: 0.9,
        windSpeed: 4.2,
        waveLength: 13,
        gust: 1.0,
        flutter: 0.58,
        viewDistance: 188,
      },
      palette: {
        bladeBase: "#3b452a",
        bladeTip: "#879059",
        bladeDry: "#9d8555",
      },
      lighting: this.lighting,
      // The sun-shadow cascades ride in on the scene's shared uniform record, so
      // the blades can be darkened by the massif they stand under. They have to
      // be present when the materials are built (see GrasslandOptions.uniforms).
      uniforms: this.atmoUniforms,
    });
    this.grass.terrain.visible = false;
    this.add(this.grass);
  }

  update(
    time: number,
    camera: THREE.PerspectiveCamera,
    exposure: number,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    windX: number,
    windZ: number,
    windSpeed: number
  ) {
    this.grass.params.windDirection = THREE.MathUtils.radToDeg(Math.atan2(windZ, windX));
    this.grass.params.windStrength = (0.32 + windSpeed * 0.95) * this.windGain;
    this.grass.params.windSpeed = 3.2 + windSpeed * 5.6;

    const daylight = smoothstep(-0.04, 0.28, sunDir.y);
    this.lighting.sunDirection.copy(sunDir);
    this.lighting.sunColor.copy(sunColor);
    this.lighting.sunIntensity = sunIntensity * 2.05;
    // Only the hidden grass-ground material still reads this. The blades light
    // themselves from atmoAmbient(uSunElevation) in the shader, the same sky the
    // beach terrain uses, so they cannot collapse to black at dusk.
    this.lighting.ambientColor
      .copy(this.nightAmbient)
      .lerp(this.dayAmbient, daylight)
      .multiplyScalar(0.17 + daylight * 0.15);
    this.lighting.fogColor.copy(this.nightFog).lerp(this.dayFog, daylight);
    const fogKm = Number(this.atmoUniforms.uFogDensity?.value ?? 0.3);
    this.lighting.fogDensity = THREE.MathUtils.clamp(fogKm * 0.0065, 0.0008, 0.0028);
    this.grass.setLighting(this.lighting);
    this.grass.setExposure(exposure);

    if (this.visible) this.grass.update(time, camera);
  }

  setVisible(v: boolean) {
    this.visible = v;
  }

  dispose() {
    this.grass.dispose();
  }
}
