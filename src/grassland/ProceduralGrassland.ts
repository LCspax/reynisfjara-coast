import * as THREE from "three";
import {
  GRASS_FRAGMENT,
  GRASS_VERTEX,
  SKY_FRAGMENT,
  SKY_VERTEX,
  TERRAIN_FRAGMENT,
  TERRAIN_VERTEX,
} from "./grasslandShaders";

export interface GrasslandParams {
  seed: number;
  coverage: number;
  density: number;
  heightScale: number;
  widthScale: number;
  bladeSegments: number;
  pbrStrength: number;
  pbrNormalStrength: number;
  windDirection: number;
  windStrength: number;
  windSpeed: number;
  waveLength: number;
  gust: number;
  flutter: number;
  viewDistance: number;
}

export interface GrasslandPalette {
  sand: string;
  sandLight: string;
  grassDark: string;
  grassLight: string;
  grassDry: string;
  rock: string;
  bladeBase: string;
  bladeTip: string;
  bladeDry: string;
}

export interface GrasslandLighting {
  sunDirection: THREE.Vector3;
  sunColor: THREE.Color;
  sunIntensity: number;
  ambientColor: THREE.Color;
  fogColor: THREE.Color;
  /** Extinction per metre. */
  fogDensity: number;
}

/**
 * External surface sampled into the grass field. Coordinates are local metres
 * around the grassland origin; heights are metres above the world origin.
 */
export interface GrasslandFieldSource {
  heightAt(x: number, z: number): number;
  maskAt(x: number, z: number): number;
  vigourAt?(x: number, z: number): number;
}

export interface GrasslandOptions {
  params?: Partial<GrasslandParams>;
  palette?: Partial<GrasslandPalette>;
  lighting?: Partial<GrasslandLighting>;
  /** Width of one height-map texel in metres. The default 800 m / 768 is ~1.04 m. */
  terrainSegments?: number;
  /** Base URL containing the runtime `web/` moss / soil maps. */
  textureBase?: string;
  /** Replace the built-in tundra height/mask with an external surface. */
  fieldSource?: GrasslandFieldSource;
  /** World-space position of local (0,0,0), in the host scene's units (km for the beach). */
  worldOrigin?: THREE.Vector3;
  /** Host units per authored metre. Beach uses 0.001 (km). */
  worldUnitsPerMeter?: number;
  /** Disable terrain texture I/O when the host already owns the ground material. */
  terrainTextures?: boolean;
  /** Host-space culling is invalid for the metre-local tiles; disable it there. */
  frustumCulled?: boolean;
  /** Apply the host's ACES + exposure in-shader instead of the renderer's tone mapping. */
  manualGrade?: boolean;
  /** Local metres the blade root is buried, masking coarse ground interpolation. */
  rootSink?: number;
  /**
   * Extra uniforms spread into every grass material (blades and ground).
   *
   * The host scene owns the sun shadow cascades and the blade shader samples
   * them, so the records have to arrive before the materials are built - adding
   * them afterwards would recompile four programs at runtime.
   */
  uniforms?: Record<string, THREE.IUniform>;
}

export interface GrasslandStats {
  detailClumps: number;
  nearClumps: number;
  midClumps: number;
  farClumps: number;
  detailBlades: number;
  nearBlades: number;
  midBlades: number;
  farBlades: number;
  blades: number;
  drawTiles: number;
  triangles: number;
}

export const defaultGrasslandParams = (): GrasslandParams => ({
  seed: 9041,
  coverage: 0.9,
  density: 1.35,
  heightScale: 0.34,
  widthScale: 1.0,
  bladeSegments: 3,
  pbrStrength: 1.0,
  pbrNormalStrength: 0.85,
  windDirection: 28,
  windStrength: 1.0,
  windSpeed: 4.2,
  waveLength: 13.0,
  gust: 0.9,
  flutter: 0.55,
  viewDistance: 220,
});

export const defaultGrasslandPalette = (): GrasslandPalette => ({
  sand: "#29261f",
  sandLight: "#4e4436",
  grassDark: "#3f4b29",
  grassLight: "#8b9360",
  grassDry: "#a59c72",
  rock: "#5a574d",
  bladeBase: "#606a3b",
  bladeTip: "#b8b47e",
  bladeDry: "#c9ad75",
});

const WORLD_SIZE = 800;
const WORLD_HALF = WORLD_SIZE * 0.5;
const MAP_RES = 768;
const MAP_MIN = -8;
const MAP_MAX = 96;
const CELL_M = WORLD_SIZE / (MAP_RES - 1);

const DETAIL_CELL = 8;
const DETAIL_RANGE = 2;
const DETAIL_RECORDS = (DETAIL_RANGE * 2 + 1) ** 2;
const DETAIL_PATTERN_COUNT = 5;
const DETAIL_CLUMP_COUNT = 1300;
const DETAIL_BLADES = 9;

const NEAR_CELL = 10;
const NEAR_RANGE = 5;
const NEAR_RECORDS = (NEAR_RANGE * 2 + 1) ** 2;
const NEAR_PATTERN_COUNT = 6;
const NEAR_CLUMP_COUNT = 900;
const NEAR_BLADES = 6;

const MID_CELL = 48;
const MID_RANGE = 2;
const MID_RECORDS = (MID_RANGE * 2 + 1) ** 2 - 1;
const MID_PATTERN_COUNT = 4;
const MID_CLUMP_COUNT = 3500;
const MID_BLADES = 4;

const FAR_CELL = 64;
const FAR_RANGE = 3;
const FAR_RECORDS = (FAR_RANGE * 2 + 1) ** 2 - 1;
const FAR_PATTERN_COUNT = 4;
const FAR_CLUMP_COUNT = 3200;
const FAR_BLADES = 2;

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

function smoothstep(a: number, b: number, v: number) {
  const t = THREE.MathUtils.clamp((v - a) / Math.max(b - a, 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822507) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function fieldHeight(x: number, z: number): number {
  const radius = Math.hypot(x, z);
  const rolling = (fbm(x * 0.0045 + 13.1, z * 0.0045 + 7.4) - 0.5) * 25.0;
  const hills = (fbm(x * 0.017 + 3.4, z * 0.017 + 11.2) - 0.5) * 5.2;
  const hummocks = (fbm(x * 0.063 + 19.7, z * 0.063 + 2.6) - 0.5) * 0.85;
  const gravel = (fbm(x * 0.31 + 1.8, z * 0.31 + 15.3) - 0.5) * 0.11;
  const rimNoise = (noise2(x * 0.006 + 4.7, z * 0.006 + 8.3) - 0.5) * 125;
  const rim = smoothstep(238, 386, radius + rimNoise);
  const ridge = 18 + fbm(x * 0.008 + 2.1, z * 0.008 + 4.4) * 55 + noise2(x * 0.03, z * 0.03) * 12;
  return rolling + hills + hummocks + gravel + rim * ridge;
}

/**
 * CPU-generated field, uploaded once. R stores metres; G stores a 0..1
 * vegetation mask; B stores slope. The GPU samples the same field for terrain
 * shading and every grass root.
 */
class GrassFieldMap {
  readonly texture: THREE.DataTexture;
  readonly heights = new Float32Array(MAP_RES * MAP_RES);
  readonly masks = new Float32Array(MAP_RES * MAP_RES);

  constructor(source?: GrasslandFieldSource) {
    for (let iz = 0; iz < MAP_RES; iz++) {
      const z = -WORLD_HALF + (iz / (MAP_RES - 1)) * WORLD_SIZE;
      for (let ix = 0; ix < MAP_RES; ix++) {
        const x = -WORLD_HALF + (ix / (MAP_RES - 1)) * WORLD_SIZE;
        this.heights[iz * MAP_RES + ix] = source ? source.heightAt(x, z) : fieldHeight(x, z);
      }
    }

    const data = new Float32Array(MAP_RES * MAP_RES * 4);
    for (let iz = 0; iz < MAP_RES; iz++) {
      const z = -WORLD_HALF + (iz / (MAP_RES - 1)) * WORLD_SIZE;
      for (let ix = 0; ix < MAP_RES; ix++) {
        const x = -WORLD_HALF + (ix / (MAP_RES - 1)) * WORLD_SIZE;
        const i = iz * MAP_RES + ix;
        const hl = this.heights[iz * MAP_RES + Math.max(0, ix - 1)];
        const hr = this.heights[iz * MAP_RES + Math.min(MAP_RES - 1, ix + 1)];
        const hd = this.heights[Math.max(0, iz - 1) * MAP_RES + ix];
        const hu = this.heights[Math.min(MAP_RES - 1, iz + 1) * MAP_RES + ix];
        const slope = Math.hypot((hr - hl) / (2 * CELL_M), (hu - hd) / (2 * CELL_M));
        const flat = 1 - smoothstep(0.24, 0.65, slope);
        let mask: number;
        let vigour: number;
        if (source) {
          mask = THREE.MathUtils.clamp(source.maskAt(x, z), 0, 1) * flat;
          vigour = THREE.MathUtils.clamp(
            source.vigourAt?.(x, z) ??
              fbm(x * 0.021 + 3.1, z * 0.021 + 15.4) * 0.76 +
                fbm(x * 0.085 + 8.7, z * 0.085 + 1.2) * 0.24,
            0,
            1
          );
        } else {
          const patch =
            fbm(x * 0.012 + 7.1, z * 0.012 + 3.7) * 0.62 +
            fbm(x * 0.047 + 1.3, z * 0.047 + 9.4) * 0.38;
          const breakup = smoothstep(0.34, 0.52, patch);
          const altitudeFade = 1 - smoothstep(28, 52, this.heights[i]);
          mask = breakup * flat * altitudeFade;
          vigour = THREE.MathUtils.clamp(
            fbm(x * 0.021 + 3.1, z * 0.021 + 15.4) * 0.76 +
              fbm(x * 0.085 + 8.7, z * 0.085 + 1.2) * 0.24,
            0,
            1
          );
        }
        this.masks[i] = mask;
        const o = i * 4;
        data[o] = this.heights[i];
        data[o + 1] = mask;
        data[o + 2] = slope;
        data[o + 3] = vigour;
      }
    }

    this.texture = new THREE.DataTexture(data, MAP_RES, MAP_RES, THREE.RGBAFormat, THREE.FloatType);
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.wrapS = THREE.ClampToEdgeWrapping;
    this.texture.wrapT = THREE.ClampToEdgeWrapping;
    this.texture.colorSpace = THREE.NoColorSpace;
    this.texture.needsUpdate = true;
  }

  heightAt(x: number, z: number): number {
    const fx = THREE.MathUtils.clamp((x + WORLD_HALF) / WORLD_SIZE, 0, 1) * (MAP_RES - 1);
    const fz = THREE.MathUtils.clamp((z + WORLD_HALF) / WORLD_SIZE, 0, 1) * (MAP_RES - 1);
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const ix1 = Math.min(ix + 1, MAP_RES - 1);
    const iz1 = Math.min(iz + 1, MAP_RES - 1);
    const tx = fx - ix;
    const tz = fz - iz;
    const a = this.heights[iz * MAP_RES + ix];
    const b = this.heights[iz * MAP_RES + ix1];
    const c = this.heights[iz1 * MAP_RES + ix];
    const d = this.heights[iz1 * MAP_RES + ix1];
    return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
  }

  maskAt(x: number, z: number): number {
    const fx = THREE.MathUtils.clamp((x + WORLD_HALF) / WORLD_SIZE, 0, 1) * (MAP_RES - 1);
    const fz = THREE.MathUtils.clamp((z + WORLD_HALF) / WORLD_SIZE, 0, 1) * (MAP_RES - 1);
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const ix1 = Math.min(ix + 1, MAP_RES - 1);
    const iz1 = Math.min(iz + 1, MAP_RES - 1);
    const tx = fx - ix;
    const tz = fz - iz;
    const a = this.masks[iz * MAP_RES + ix];
    const b = this.masks[iz * MAP_RES + ix1];
    const c = this.masks[iz1 * MAP_RES + ix];
    const d = this.masks[iz1 * MAP_RES + ix1];
    return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
  }

  dispose() {
    this.texture.dispose();
  }
}

interface GrassPattern {
  geometry: THREE.InstancedBufferGeometry;
  clumps: number;
  blades: number;
}

interface TileRecord {
  mesh: THREE.Mesh;
  key: string;
  patternIndex: number;
  rotation: number;
  flip: number;
  offsetX: number;
  offsetZ: number;
  seed: number;
}

interface TileRing {
  records: TileRecord[];
  byKey: Map<string, TileRecord>;
  cellSize: number;
  range: number;
  skipCenter: boolean;
  patterns: GrassPattern[];
  lastCellX: number;
  lastCellZ: number;
}

function createBladeClumpGeometry(seed: number, bladeCount: number, segments: number): THREE.BufferGeometry {
  const rand = rng(seed >>> 0);
  const positions: number[] = [];
  const ts: number[] = [];
  const phases: number[] = [];
  const indices: number[] = [];

  for (let blade = 0; blade < bladeCount; blade++) {
    const baseAngle = rand() * Math.PI * 2;
    const baseRadius = 0.14 + rand() * 0.27;
    const cx = Math.cos(baseAngle) * baseRadius;
    const cz = Math.sin(baseAngle) * baseRadius;
    const dirAngle = baseAngle + (rand() - 0.5) * 1.4;
    const dx = Math.cos(dirAngle);
    const dz = Math.sin(dirAngle);
    const height = 0.74 + rand() * 0.50;
    const lean = 0.10 + rand() * 0.28;
    const width = 0.0075 + rand() * 0.0075;
    const phase = rand();
    const base = positions.length / 3;

    for (let s = 0; s <= segments; s++) {
      const t = s / segments;
      const reach = lean * t * t;
      const px = cx + dx * reach;
      const pz = cz + dz * reach;
      const py = height * t;
      const w = width * Math.pow(1 - t, 0.72) + 0.00035;
      positions.push(px - dz * w, py, pz + dx * w, px + dz * w, py, pz - dx * w);
      ts.push(t, t);
      phases.push(phase, phase);
      if (s < segments) {
        const a = base + s * 2;
        indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("aT", new THREE.Float32BufferAttribute(ts, 1));
  geo.setAttribute("aBladePhase", new THREE.Float32BufferAttribute(phases, 1));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function createGrassPattern(
  seed: number,
  count: number,
  halfExtent: number,
  bladeCount: number,
  segments: number
): GrassPattern {
  const rand = rng(seed >>> 0);
  const base = createBladeClumpGeometry(seed + 19, bladeCount, segments);
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.index = base.index;
  geometry.setAttribute("position", base.getAttribute("position"));
  geometry.setAttribute("normal", base.getAttribute("normal"));
  geometry.setAttribute("aT", base.getAttribute("aT"));
  geometry.setAttribute("aBladePhase", base.getAttribute("aBladePhase"));

  const roots = new Float32Array(count * 2);
  const params = new Float32Array(count * 4);
  // Species mix per clump: 34 % marram, 42 % fescue, 24 % dry sedge. Clumped
  // rather than uniform, so a stand of one species is a few metres across instead
  // of a salt-and-pepper mix at every square centimetre.
  const types = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    // Pure random placement rather than a jittered lattice: at low grass height
    // the regular cell spacing was legible as a grid of small dark holes. Random
    // roots create natural clumps, corridors and overlaps while keeping density.
    const x = (rand() * 2 - 1) * halfExtent;
    const z = (rand() * 2 - 1) * halfExtent;
    roots[i * 2] = x;
    roots[i * 2 + 1] = z;
    // Wider per-clump height and width than before (was 0.80-1.18 / 0.86-1.18):
    // with one species the jitter had to stay small or the field looked noisy, but
    // now the species term carries the big differences and this is the within-
    // species variation.
    params[i * 4] = 0.78 + rand() * 0.46;
    params[i * 4 + 1] = 0.80 + rand() * 0.42;
    params[i * 4 + 2] = rand() * Math.PI * 2;
    params[i * 4 + 3] = rand();

    // Coarse species field (a clump sees its neighbours' value) plus a per-clump
    // draw, so stands form on the 4-10 m scale that reads as vegetation.
    const stand = noise2(x * 0.19 + seed * 0.01, z * 0.19 - seed * 0.013);
    types[i] = THREE.MathUtils.clamp(stand * 0.72 + rand() * 0.28, 0, 1);
  }
  geometry.setAttribute("aRoot", new THREE.InstancedBufferAttribute(roots, 2));
  geometry.setAttribute("aParams", new THREE.InstancedBufferAttribute(params, 4));
  geometry.setAttribute("aType", new THREE.InstancedBufferAttribute(types, 1));
  geometry.instanceCount = count;
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0.5, 0), halfExtent * Math.SQRT2 + 2.5);
  base.dispose();

  return { geometry, clumps: count, blades: count * bladeCount };
}

/**
 * GPU-instanced, procedural grass sea.
 *
 * Every visible blade is real ribbon geometry. Placement is stratified in two
 * camera-streamed tile rings, heights come from an 800 m procedural field, and a
 * single world-space gust field drives all blades. Near grass: 576 clumps x 5
 * blades per 10 m tile. Far ring: 2,500 low-poly clumps per 64 m tile.
 */
export class ProceduralGrassland extends THREE.Group {
  readonly params: GrasslandParams;
  readonly palette: GrasslandPalette;
  readonly field: GrassFieldMap;
  readonly terrain: THREE.Mesh;
  readonly grassGroup = new THREE.Group();
  readonly stats: GrasslandStats;
  /** Resolves after the moss/soil PBR set is uploaded (falls back gracefully). */
  readonly ready: Promise<void>;

  private readonly terrainTextures: THREE.Texture[] = [];
  private readonly fallbackTextures: THREE.Texture[] = [];
  private readonly lighting: GrasslandLighting;
  private readonly textureBase: string;
  private readonly worldOrigin: THREE.Vector3;
  private readonly worldUnitsPerMeter: number;
  private readonly tileFrustumCulled: boolean;
  private readonly terrainTexturesEnabled: boolean;
  private readonly manualGrade: boolean;
  private readonly shared: Record<string, THREE.IUniform>;
  private readonly terrainMaterial: THREE.ShaderMaterial;
  private readonly detailMaterial: THREE.ShaderMaterial;
  private readonly nearMaterial: THREE.ShaderMaterial;
  private readonly midMaterial: THREE.ShaderMaterial;
  private readonly farMaterial: THREE.ShaderMaterial;
  private detailPatterns: GrassPattern[] = [];
  private nearPatterns: GrassPattern[] = [];
  private midPatterns: GrassPattern[] = [];
  private farPatterns: GrassPattern[] = [];
  private readonly detailRing: TileRing;
  private readonly nearRing: TileRing;
  private readonly midRing: TileRing;
  private readonly farRing: TileRing;
  private readonly _cameraWorld = new THREE.Vector3();
  private readonly _cameraLocal = new THREE.Vector3();
  private readonly _frustum = new THREE.Frustum();
  private readonly _projScreen = new THREE.Matrix4();
  private readonly _tileSphere = new THREE.Sphere();
  private readonly _tileCenter = new THREE.Vector3();
  private disposed = false;

  constructor(options: GrasslandOptions = {}) {
    super();
    this.name = "procedural-grassland";
    this.params = { ...defaultGrasslandParams(), ...options.params };
    this.palette = { ...defaultGrasslandPalette(), ...options.palette };
    this.textureBase = options.textureBase ?? "/textures/pbr";
    this.worldOrigin = options.worldOrigin?.clone() ?? new THREE.Vector3();
    this.worldUnitsPerMeter = Math.max(options.worldUnitsPerMeter ?? 1, 1e-9);
    this.tileFrustumCulled = options.frustumCulled ?? true;
    this.terrainTexturesEnabled = options.terrainTextures ?? true;
    this.manualGrade = options.manualGrade ?? false;
    this.lighting = {
      sunDirection: new THREE.Vector3(-0.45, 0.26, -0.85).normalize(),
      sunColor: new THREE.Color("#ffd8a0"),
      sunIntensity: 1.55,
      ambientColor: new THREE.Color("#9fb1b2").multiplyScalar(0.66),
      fogColor: new THREE.Color("#b7b3a2"),
      fogDensity: 0.0032,
      ...options.lighting,
    };
    this.field = new GrassFieldMap(options.fieldSource);

    this.shared = {
      ...(options.uniforms ?? {}),
      uTime: { value: 0 },
      uHeightMap: { value: this.field.texture },
      uWorldOrigin: { value: this.worldOrigin },
      uUnitScale: { value: this.worldUnitsPerMeter },
      uMapOrigin: { value: new THREE.Vector2(-WORLD_HALF, -WORLD_HALF) },
      uMapSize: { value: WORLD_SIZE },
      uCoverage: { value: this.params.coverage },
      uDensity: { value: this.params.density },
      uRootSink: { value: options.rootSink ?? 0.025 },
      uCamPos: { value: new THREE.Vector2() },
      uCamWorld: { value: new THREE.Vector3() },
      uProjScale: { value: 1 },
      uWindDir: { value: new THREE.Vector2(1, 0) },
      uWindStrength: { value: this.params.windStrength },
      uWindSpeed: { value: this.params.windSpeed },
      uWaveLength: { value: this.params.waveLength },
      uGust: { value: this.params.gust },
      uFlutter: { value: this.params.flutter },
      uSunDir: { value: this.lighting.sunDirection },
      uSunColor: { value: this.lighting.sunColor },
      uSunIntensity: { value: this.lighting.sunIntensity },
      uAmbientColor: { value: this.lighting.ambientColor },
      uFogColor: { value: this.lighting.fogColor },
      uGrassFogDensity: { value: this.lighting.fogDensity },
      // How much of the atmosphere's sky ambient the blades take. The ground
      // uses the same atmoAmbient() at ~0.85; grass sits a little darker inside
      // its own canopy, but nowhere near the old hand-rolled ramp that hit zero
      // at dusk. Exposed as a uniform so the value can be A/B'd without a relink.
      uGrassAmbientGain: { value: 0.55 },
    };

    const pixel = (r: number, g: number, b: number) => {
      const texture = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1, THREE.RGBAFormat);
      texture.minFilter = texture.magFilter = THREE.NearestFilter;
      texture.needsUpdate = true;
      this.fallbackTextures.push(texture);
      return texture;
    };
    const white = pixel(255, 255, 255);
    const flatNormal = pixel(128, 128, 255);

    this.terrainMaterial = new THREE.ShaderMaterial({
      name: "grassland-terrain",
      uniforms: {
        ...this.shared,
        uSandColor: { value: new THREE.Color(this.palette.sand) },
        uSandLight: { value: new THREE.Color(this.palette.sandLight) },
        uGrassDark: { value: new THREE.Color(this.palette.grassDark) },
        uGrassLight: { value: new THREE.Color(this.palette.grassLight) },
        uGrassDry: { value: new THREE.Color(this.palette.grassDry) },
        uRockColor: { value: new THREE.Color(this.palette.rock) },
        uMossAlbedo: { value: white },
        uMossNormal: { value: flatNormal },
        uMossRoughness: { value: white },
        uMossAO: { value: white },
        uSoilAlbedo: { value: white },
        uSoilNormal: { value: flatNormal },
        uSoilARM: { value: white },
        uMudAlbedo: { value: white },
        uMudNormal: { value: flatNormal },
        uMudARM: { value: white },
        uPbrStrength: { value: this.params.pbrStrength },
        uPbrNormalStrength: { value: this.params.pbrNormalStrength },
        uPbrReady: { value: 0 },
      },
      vertexShader: TERRAIN_VERTEX,
      fragmentShader: TERRAIN_FRAGMENT,
    });

    const grassUniforms = (tileCellSize: number, tileSeed: number) => ({
      ...this.shared,
      uHeightScale: { value: this.params.heightScale },
      uWidthScale: { value: this.params.widthScale },
      uRootSink: this.shared.uRootSink,
      uManualGrade: { value: this.manualGrade ? 1 : 0 },
      uExposure: { value: 1.0 },
      uTileCellSize: { value: tileCellSize },
      uTileRotation: { value: 0 },
      uTileFlip: { value: 0 },
      uTileOffset: { value: new THREE.Vector2() },
      uTileSeed: { value: 0 },
      uBaseColor: { value: new THREE.Color(this.palette.bladeBase) },
      uTipColor: { value: new THREE.Color(this.palette.bladeTip) },
      uDryColor: { value: new THREE.Color(this.palette.bladeDry) },
      // The same average the ground shader fades to at range (TERRAIN_FRAGMENT's
      // canopyAverage), so distant blades and the moss they stand in meet on one
      // colour instead of the blades sitting on top as bright dots.
      uCanopyColor: {
        value: new THREE.Color(this.palette.grassDark)
          .lerp(new THREE.Color(this.palette.grassLight), 0.58)
          .multiplyScalar(0.92),
      },
    });
    this.detailMaterial = new THREE.ShaderMaterial({
      name: "grass-detail",
      uniforms: {
        ...grassUniforms(DETAIL_CELL, 11.73),
        uHeightBoost: { value: 1.02 },
        uWidthBoost: { value: 1.0 },
        uMinDistance: { value: 0 },
        uMaxDistance: { value: 25 },
        uFadeStart: { value: 14 },
      },
      vertexShader: GRASS_VERTEX,
      fragmentShader: GRASS_FRAGMENT,
      side: THREE.DoubleSide,
    });
    this.nearMaterial = new THREE.ShaderMaterial({
      name: "grass-near",
      uniforms: {
        ...grassUniforms(NEAR_CELL, 27.19),
        uHeightBoost: { value: 1 },
        uWidthBoost: { value: 1.25 },
        uMinDistance: { value: 0 },
        uMaxDistance: { value: 52 },
        uFadeStart: { value: 38 },
      },
      vertexShader: GRASS_VERTEX,
      fragmentShader: GRASS_FRAGMENT,
      side: THREE.DoubleSide,
    });
    this.midMaterial = new THREE.ShaderMaterial({
      name: "grass-mid",
      uniforms: {
        ...grassUniforms(MID_CELL, 53.71),
        uHeightBoost: { value: 1.15 },
        uWidthBoost: { value: 1.65 },
        uMinDistance: { value: 42 },
        uMaxDistance: { value: 94 },
        uFadeStart: { value: 74 },
      },
      vertexShader: GRASS_VERTEX,
      fragmentShader: GRASS_FRAGMENT,
      side: THREE.DoubleSide,
    });
    this.farMaterial = new THREE.ShaderMaterial({
      name: "grass-far",
      uniforms: {
        ...grassUniforms(FAR_CELL, 91.37),
        uHeightBoost: { value: 1.45 },
        uWidthBoost: { value: 2.35 },
        uMinDistance: { value: 84 },
        uMaxDistance: { value: this.params.viewDistance },
        uFadeStart: { value: Math.max(100, this.params.viewDistance - 32) },
      },
      vertexShader: GRASS_VERTEX,
      fragmentShader: GRASS_FRAGMENT,
      side: THREE.DoubleSide,
    });

    const terrainGeo = new THREE.PlaneGeometry(
      WORLD_SIZE,
      WORLD_SIZE,
      options.terrainSegments ?? 560,
      options.terrainSegments ?? 560
    );
    terrainGeo.rotateX(-Math.PI / 2);
    const tp = terrainGeo.getAttribute("position") as THREE.BufferAttribute;
    for (let i = 0; i < tp.count; i++) {
      tp.setY(i, this.field.heightAt(tp.getX(i), tp.getZ(i)));
    }
    terrainGeo.computeVertexNormals();
    this.terrain = new THREE.Mesh(terrainGeo, this.terrainMaterial);
    this.terrain.name = "grassland-terrain";
    this.terrain.frustumCulled = false;
    this.add(this.terrain, this.grassGroup);
    this.ready = this.terrainTexturesEnabled
      ? this.loadTerrainTextures()
      : Promise.resolve();

    this.detailPatterns = this.buildPatternSet("detail");
    this.nearPatterns = this.buildPatternSet("near");
    this.midPatterns = this.buildPatternSet("mid");
    this.farPatterns = this.buildPatternSet("far");

    this.detailRing = this.createRing(
      DETAIL_RECORDS,
      DETAIL_CELL,
      DETAIL_RANGE,
      false,
      this.detailPatterns,
      this.detailMaterial
    );
    this.nearRing = this.createRing(
      NEAR_RECORDS,
      NEAR_CELL,
      NEAR_RANGE,
      false,
      this.nearPatterns,
      this.nearMaterial
    );
    this.midRing = this.createRing(MID_RECORDS, MID_CELL, MID_RANGE, true, this.midPatterns, this.midMaterial);
    this.farRing = this.createRing(FAR_RECORDS, FAR_CELL, FAR_RANGE, true, this.farPatterns, this.farMaterial);
    this.stats = {
      detailClumps: 0,
      nearClumps: 0,
      midClumps: 0,
      farClumps: 0,
      detailBlades: 0,
      nearBlades: 0,
      midBlades: 0,
      farBlades: 0,
      blades: 0,
      drawTiles: 0,
      triangles: 0,
    };
    this.refreshStats();
    this.syncParams();
  }

  private segmentsFor(ring: "detail" | "near" | "mid" | "far"): number {
    const requested = THREE.MathUtils.clamp(Math.round(this.params.bladeSegments), 1, 6);
    return ring === "detail" || ring === "near" ? requested : Math.max(1, Math.min(2, requested));
  }

  private buildPatternSet(ring: "detail" | "near" | "mid" | "far"): GrassPattern[] {
    const patterns: GrassPattern[] = [];
    const segments = this.segmentsFor(ring);
    if (ring === "detail") {
      for (let i = 0; i < DETAIL_PATTERN_COUNT; i++) {
        patterns.push(
          createGrassPattern(
            this.params.seed + 7001 + i * 613,
            DETAIL_CLUMP_COUNT,
            DETAIL_CELL * 0.5 + 0.25,
            DETAIL_BLADES,
            segments
          )
        );
      }
    } else if (ring === "near") {
      for (let i = 0; i < NEAR_PATTERN_COUNT; i++) {
        patterns.push(
          createGrassPattern(
            this.params.seed + i * 977,
            NEAR_CLUMP_COUNT,
            NEAR_CELL * 0.5 + 0.30,
            NEAR_BLADES,
            segments
          )
        );
      }
    } else if (ring === "mid") {
      for (let i = 0; i < MID_PATTERN_COUNT; i++) {
        patterns.push(
          createGrassPattern(
            this.params.seed + 2301 + i * 457,
            MID_CLUMP_COUNT,
            MID_CELL * 0.5 + 0.40,
            MID_BLADES,
            segments
          )
        );
      }
    } else {
      for (let i = 0; i < FAR_PATTERN_COUNT; i++) {
        patterns.push(
          createGrassPattern(
            this.params.seed + 4001 + i * 733,
            FAR_CLUMP_COUNT,
            FAR_CELL * 0.5 + 0.50,
            FAR_BLADES,
            segments
          )
        );
      }
    }
    return patterns;
  }

  private refreshStats() {
    const detailClumps = DETAIL_RECORDS * DETAIL_CLUMP_COUNT;
    const nearClumps = NEAR_RECORDS * NEAR_CLUMP_COUNT;
    const midClumps = MID_RECORDS * MID_CLUMP_COUNT;
    const farClumps = FAR_RECORDS * FAR_CLUMP_COUNT;
    const detailBlades = detailClumps * DETAIL_BLADES;
    const nearBlades = nearClumps * NEAR_BLADES;
    const midBlades = midClumps * MID_BLADES;
    const farBlades = farClumps * FAR_BLADES;
    this.stats.detailClumps = detailClumps;
    this.stats.nearClumps = nearClumps;
    this.stats.midClumps = midClumps;
    this.stats.farClumps = farClumps;
    this.stats.detailBlades = detailBlades;
    this.stats.nearBlades = nearBlades;
    this.stats.midBlades = midBlades;
    this.stats.farBlades = farBlades;
    this.stats.blades = detailBlades + nearBlades + midBlades + farBlades;
    this.stats.drawTiles = DETAIL_RECORDS + NEAR_RECORDS + MID_RECORDS + FAR_RECORDS;
    this.stats.triangles =
      detailBlades * this.segmentsFor("detail") * 2 +
      nearBlades * this.segmentsFor("near") * 2 +
      midBlades * this.segmentsFor("mid") * 2 +
      farBlades * this.segmentsFor("far") * 2;
  }

  /** Host exposure for the in-shader ACES grade. No effect in standalone mode. */
  setExposure(exposure: number) {
    if (!this.manualGrade) return;
    for (const material of [this.detailMaterial, this.nearMaterial, this.midMaterial, this.farMaterial]) {
      material.uniforms.uExposure.value = exposure;
    }
  }

  /** Rebuild only the instanced blade patterns; tile placement and terrain stay. */
  setBladeSegments(segments: number) {
    if (this.disposed) return;
    const value = THREE.MathUtils.clamp(Math.round(segments), 1, 6);
    if (value === this.params.bladeSegments) return;
    this.params.bladeSegments = value;
    const old = [...this.detailPatterns, ...this.nearPatterns, ...this.midPatterns, ...this.farPatterns];
    this.detailPatterns = this.buildPatternSet("detail");
    this.nearPatterns = this.buildPatternSet("near");
    this.midPatterns = this.buildPatternSet("mid");
    this.farPatterns = this.buildPatternSet("far");
    this.detailRing.patterns = this.detailPatterns;
    this.nearRing.patterns = this.nearPatterns;
    this.midRing.patterns = this.midPatterns;
    this.farRing.patterns = this.farPatterns;
    for (const ring of [this.detailRing, this.nearRing, this.midRing, this.farRing]) {
      for (const record of ring.records) {
        record.mesh.geometry = ring.patterns[record.patternIndex % ring.patterns.length].geometry;
      }
    }
    for (const pattern of old) pattern.geometry.dispose();
    this.refreshStats();
  }

  private createRing(
    count: number,
    cellSize: number,
    range: number,
    skipCenter: boolean,
    patterns: GrassPattern[],
    material: THREE.ShaderMaterial
  ): TileRing {
    const records: TileRecord[] = [];
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(patterns[0].geometry, material);
      mesh.name = "grass-tile";
      mesh.visible = false;
      mesh.frustumCulled = this.tileFrustumCulled;
      this.grassGroup.add(mesh);
      records.push({
        mesh,
        key: "",
        patternIndex: 0,
        rotation: 0,
        flip: 0,
        offsetX: 0,
        offsetZ: 0,
        seed: 0,
      });
    }
    const ring: TileRing = {
      records,
      byKey: new Map(),
      cellSize,
      range,
      skipCenter,
      patterns,
      lastCellX: Number.NaN,
      lastCellZ: Number.NaN,
    };
    for (const record of records) {
      record.mesh.onBeforeRender = (_renderer, _scene, _camera, _geometry, material) => {
        const shader = material as THREE.ShaderMaterial;
        const u = shader.uniforms;
        u.uTileCellSize.value = ring.cellSize;
        u.uTileRotation.value = record.rotation;
        u.uTileFlip.value = record.flip;
        (u.uTileOffset.value as THREE.Vector2).set(record.offsetX, record.offsetZ);
        u.uTileSeed.value = record.seed;
        // All tiles share this material. Three only re-uploads a ShaderMaterial's
        // uniforms when this flag is set, so without it every tile in a ring would
        // use whichever tile happened to be drawn first that frame.
        shader.uniformsNeedUpdate = true;
      };
    }
    return ring;
  }

  private layoutRing(ring: TileRing, camera: THREE.Vector3) {
    const cx = Math.floor(camera.x / ring.cellSize);
    const cz = Math.floor(camera.z / ring.cellSize);
    if (cx === ring.lastCellX && cz === ring.lastCellZ) return;
    ring.lastCellX = cx;
    ring.lastCellZ = cz;

    const desired: Array<{ key: string; cx: number; cz: number }> = [];
    for (let dz = -ring.range; dz <= ring.range; dz++) {
      for (let dx = -ring.range; dx <= ring.range; dx++) {
        if (ring.skipCenter && dx === 0 && dz === 0) continue;
        const cellX = cx + dx;
        const cellZ = cz + dz;
        desired.push({ key: `${cellX},${cellZ}`, cx: cellX, cz: cellZ });
      }
    }
    const desiredKeys = new Set(desired.map((d) => d.key));
    const spare = ring.records.filter((record) => !record.key || !desiredKeys.has(record.key));
    let spareIndex = 0;

    for (const target of desired) {
      if (ring.byKey.has(target.key)) continue;
      const record = spare[spareIndex++];
      if (!record) continue;
      if (record.key) ring.byKey.delete(record.key);
      record.key = target.key;
      record.patternIndex = Math.floor(hash2(target.cx, target.cz) * ring.patterns.length);
      record.rotation = Math.floor(hash2(target.cx + 31.7, target.cz + 7.3) * 4) * Math.PI * 0.5;
      record.flip = hash2(target.cx - 11.3, target.cz + 19.7) > 0.5 ? 1 : 0;
      record.offsetX = (hash2(target.cx + 5.1, target.cz + 23.9) - 0.5) * ring.cellSize;
      record.offsetZ = (hash2(target.cx - 17.3, target.cz + 3.7) - 0.5) * ring.cellSize;
      record.seed = hash2(target.cx + 2.7, target.cz - 29.1) * 1000;
      record.mesh.geometry = ring.patterns[record.patternIndex].geometry;
      record.mesh.position.set((target.cx + 0.5) * ring.cellSize, 0, (target.cz + 0.5) * ring.cellSize);
      record.mesh.visible = true;
      ring.byKey.set(target.key, record);
    }
  }

  heightAt(x: number, z: number): number {
    return this.field.heightAt(x, z);
  }

  maskAt(x: number, z: number): number {
    return this.field.maskAt(x, z);
  }

  private async loadTerrainTextures(): Promise<void> {
    const loader = new THREE.TextureLoader();
    const base = this.textureBase.replace(/\/$/, "");
    const load = async (url: string, srgb: boolean) => {
      const texture = await loader.loadAsync(url);
      texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.magFilter = THREE.LinearFilter;
      texture.anisotropy = 8;
      texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      texture.needsUpdate = true;
      return texture;
    };

    try {
      const textures = await Promise.all([
        load(`${base}/web/moss_color.jpg`, true),
        load(`${base}/web/moss_normal.jpg`, false),
        load(`${base}/web/moss_rough.jpg`, false),
        load(`${base}/web/moss_ao.jpg`, false),
        load(`${base}/web/farm_color.jpg`, true),
        load(`${base}/web/farm_normal.jpg`, false),
        load(`${base}/web/farm_arm.jpg`, false),
        load(`${base}/web/mud_color.jpg`, true),
        load(`${base}/web/mud_normal.jpg`, false),
        load(`${base}/web/mud_arm.jpg`, false),
      ]);
      if (this.disposed) {
        for (const texture of textures) texture.dispose();
        return;
      }
      const u = this.terrainMaterial.uniforms;
      u.uMossAlbedo.value = textures[0];
      u.uMossNormal.value = textures[1];
      u.uMossRoughness.value = textures[2];
      u.uMossAO.value = textures[3];
      u.uSoilAlbedo.value = textures[4];
      u.uSoilNormal.value = textures[5];
      u.uSoilARM.value = textures[6];
      u.uMudAlbedo.value = textures[7];
      u.uMudNormal.value = textures[8];
      u.uMudARM.value = textures[9];
      u.uPbrReady.value = 1;
      this.terrainTextures.push(...textures);
    } catch (error) {
      // Keep the procedural ground fully usable if the texture set is missing.
      console.warn("[grassland] Moss/soil PBR textures unavailable:", error);
    }
  }

  setLighting(patch: Partial<GrasslandLighting>) {
    if (this.disposed) return;
    Object.assign(this.lighting, patch);
    this.shared.uSunDir.value = this.lighting.sunDirection;
    this.shared.uSunColor.value = this.lighting.sunColor;
    this.shared.uSunIntensity.value = this.lighting.sunIntensity;
    this.shared.uAmbientColor.value = this.lighting.ambientColor;
    this.shared.uFogColor.value = this.lighting.fogColor;
    this.shared.uGrassFogDensity.value = this.lighting.fogDensity;
  }

  private syncParams() {
    const p = this.params;
    const angle = THREE.MathUtils.degToRad(p.windDirection);
    (this.shared.uWindDir.value as THREE.Vector2).set(Math.cos(angle), Math.sin(angle));
    this.shared.uWindStrength.value = p.windStrength;
    this.shared.uWindSpeed.value = p.windSpeed;
    this.shared.uWaveLength.value = p.waveLength;
    this.shared.uGust.value = p.gust;
    this.shared.uFlutter.value = p.flutter;
    this.shared.uCoverage.value = p.coverage;
    this.shared.uDensity.value = p.density;
    const terrain = this.terrainMaterial.uniforms;
    terrain.uPbrStrength.value = p.pbrStrength;
    terrain.uPbrNormalStrength.value = p.pbrNormalStrength;
    const detail = this.detailMaterial.uniforms;
    detail.uHeightScale.value = p.heightScale;
    detail.uWidthScale.value = p.widthScale;
    const near = this.nearMaterial.uniforms;
    near.uHeightScale.value = p.heightScale;
    near.uWidthScale.value = p.widthScale;
    const mid = this.midMaterial.uniforms;
    mid.uHeightScale.value = p.heightScale;
    mid.uWidthScale.value = p.widthScale;
    const far = this.farMaterial.uniforms;
    far.uHeightScale.value = p.heightScale;
    far.uWidthScale.value = p.widthScale;
    far.uMaxDistance.value = p.viewDistance;
    far.uFadeStart.value = Math.max(60, p.viewDistance - 48);
  }

  update(time: number, camera: THREE.Camera) {
    if (this.disposed) return;
    this.syncParams();
    camera.getWorldPosition(this._cameraWorld);
    this._cameraLocal.copy(this._cameraWorld).sub(this.worldOrigin).divideScalar(this.worldUnitsPerMeter);
    (this.shared.uCamPos.value as THREE.Vector2).set(this._cameraLocal.x, this._cameraLocal.z);
    (this.shared.uCamWorld.value as THREE.Vector3).copy(this._cameraWorld);
    this.shared.uTime.value = time;
    // Pixels per metre at one metre of depth: half the drawing-buffer height
    // times the projection's vertical scale. The vertex stage uses it to cull a
    // clump the moment it would cover less than ~1.7 px, which is the difference
    // between a grass field and a screen of bright dots at range.
    const proj = (camera as THREE.PerspectiveCamera).projectionMatrix.elements;
    const verticalScale = proj && proj[5] ? proj[5] : 1.6;
    const bufferHeight =
      typeof window === "undefined" ? 720 : window.innerHeight * Math.min(window.devicePixelRatio || 1, 2);
    this.shared.uProjScale.value = 0.5 * bufferHeight * Math.abs(verticalScale);
    this.layoutRing(this.detailRing, this._cameraLocal);
    this.layoutRing(this.nearRing, this._cameraLocal);
    this.layoutRing(this.midRing, this._cameraLocal);
    this.layoutRing(this.farRing, this._cameraLocal);

    if (!this.tileFrustumCulled) {
      this._projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this._frustum.setFromProjectionMatrix(this._projScreen);
      this.cullRing(this.detailRing);
      this.cullRing(this.nearRing);
      this.cullRing(this.midRing);
      this.cullRing(this.farRing);
    }
  }

  /**
   * Built-in frustum culling operates in the local metre frame, while the host
   * camera lives in km. In host mode each tile is therefore tested manually
   * against a sphere placed in host coordinates before it is submitted.
   */
  private cullRing(ring: TileRing) {
    const radius = ring.cellSize * 0.78 * this.worldUnitsPerMeter + 2 * this.worldUnitsPerMeter;
    for (const record of ring.records) {
      if (!record.key || ring.byKey.get(record.key) !== record) {
        record.mesh.visible = false;
        continue;
      }
      const centre = this._tileCenter.copy(record.mesh.position);
      centre.y = this.field.heightAt(centre.x, centre.z);
      centre.multiplyScalar(this.worldUnitsPerMeter).add(this.worldOrigin);
      this._tileSphere.center.copy(centre);
      this._tileSphere.radius = radius;
      record.mesh.visible = this._frustum.intersectsSphere(this._tileSphere);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.removeFromParent();
    for (const record of this.detailRing.records) this.grassGroup.remove(record.mesh);
    for (const record of this.nearRing.records) this.grassGroup.remove(record.mesh);
    for (const record of this.midRing.records) this.grassGroup.remove(record.mesh);
    for (const record of this.farRing.records) this.grassGroup.remove(record.mesh);
    for (const pattern of [
      ...this.detailPatterns,
      ...this.nearPatterns,
      ...this.midPatterns,
      ...this.farPatterns,
    ]) {
      pattern.geometry.dispose();
    }
    this.terrain.geometry.dispose();
    this.terrainMaterial.dispose();
    for (const texture of this.terrainTextures) texture.dispose();
    for (const texture of this.fallbackTextures) texture.dispose();
    this.detailMaterial.dispose();
    this.nearMaterial.dispose();
    this.midMaterial.dispose();
    this.farMaterial.dispose();
    this.field.dispose();
  }
}

export function createGrasslandSky(lighting: GrasslandLighting): THREE.Mesh {
  const material = new THREE.ShaderMaterial({
    name: "grassland-sky",
    uniforms: {
      uSunDir: { value: lighting.sunDirection },
      uSunColor: { value: lighting.sunColor },
      uSunIntensity: { value: lighting.sunIntensity },
      uHorizonColor: { value: new THREE.Color("#d6cdb9") },
      uZenithColor: { value: new THREE.Color("#8197a4") },
      uFogColor: { value: lighting.fogColor.clone() },
    },
    vertexShader: SKY_VERTEX,
    fragmentShader: SKY_FRAGMENT,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1100, 40, 20), material);
  sky.name = "grassland-sky";
  sky.renderOrder = -10;
  sky.frustumCulled = false;
  return sky;
}
