import * as THREE from "three";
import { clamp, fbm2, mix, ridged2, smoothstep } from "./noise";

/**
 * The macro shape of the massif is a height field, not a pile of intersecting
 * wall shells. This is the seam between the placeholder field and real data: replace
 * `createMassifField` with a DEM-backed `MassifField` and the terrain mesh,
 * moss placement, snow line and ground blend all follow automatically.
 *
 * The default field is a procedural placeholder with a steep summit, radial
 * ridges, two shoulders and a talus apron that meets the outwash exactly.
 */

export interface MassifField {
  center: THREE.Vector2;
  peak: number;
  /** Radius at which the mountain profile has fully blended into the ground. */
  radius: number;
  /** World-space height in metres. */
  height(x: number, z: number): number;
  normal(x: number, z: number, target?: THREE.Vector3): THREE.Vector3;
  /** Bounds of the optional height map, for future DEM/shader use. */
  heightMap: THREE.DataTexture;
  heightMapBounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** World height represented by a height-map value of 1. */
  heightMapScale: number;
  /** Bilinear height lookup in the height map, normalised to 0..1. */
  sampleHeightMap(u: number, v: number): number;
}

const CENTER = new THREE.Vector2(14, -10);
const BASE_RADIUS = 232;
const PEAK = 308;

/** Rolling outwash floor. Shared by the terrain field and the talus apron. */
export function groundHeight(x: number, z: number) {
  const r = Math.hypot(x, z);
  const shoulder = 1 - Math.exp(-Math.pow(r / 300, 2));
  const broad = (fbm2(x * 0.006 + 3.1, z * 0.006 + 8.7, 3) - 0.5) * 7.5;
  const fine = (fbm2(x * 0.038 + 5.3, z * 0.038 + 1.9, 2) - 0.5) * 0.65;
  const talus = 1 - smoothstep(128, 196, r);
  return (
    -1.2 +
    talus * (5.4 + broad * 1.15 + fine * 1.6) +
    shoulder * (broad * 0.45 + fine * 0.6)
  );
}

function massifHeight(x: number, z: number) {
  const dx = x - CENTER.x;
  const dz = z - CENTER.y;
  const r = Math.hypot(dx, dz);

  // A multi-peak massif: one dominant summit, three shoulders and saddles.
  // Taking the max (instead of summing Gaussians) keeps the main peak from
  // being inflated by every shoulder at once.
  const peaks = [
    { x: 14, z: -10, h: 292, r: 96 },
    { x: -72, z: 48, h: 185, r: 78 },
    { x: 82, z: -52, h: 195, r: 82 },
    { x: 38, z: 76, h: 155, r: 70 },
  ];
  let h = 0;
  for (const p of peaks) {
    const d2 = (x - p.x) ** 2 + (z - p.z) ** 2;
    h = Math.max(h, p.h * Math.exp(-d2 / (p.r * p.r)));
  }

  // A small summit crag and 2D ridge/gully detail. This is what breaks the
  // Gaussian dome into a rocky peak instead of a smooth cone.
  h += 22 * Math.exp(-((x - CENTER.x) ** 2 + (z - CENTER.y) ** 2) / 450);
  const ridge = ridged2(x * 0.011 + 3.1, z * 0.011 + 7.7, 5);
  h += (ridge - 0.5) * 22 * smoothstep(8, 140, h);
  h += (fbm2(x * 0.040 + 9.3, z * 0.040 + 2.7, 3) - 0.5) * 3.0;

  // Horizontal ledge bands: height-driven, so they read as bedding planes and
  // give the moss detector real up-facing shelves on otherwise steep slopes.
  const band = Math.sin(h * 0.17 + fbm2(x * 0.018 + 5.1, z * 0.018 + 2.9, 3) * 4.0);
  h += band * 2.4 * smoothstep(20, 190, h);

  // The mountain dissolves into the same rolling floor the outwash uses.
  const ground = groundHeight(x, z);
  const blend = smoothstep(175, 245, r);
  return mix(h, ground, blend);
}

export function createMassifField(seed = 9173): MassifField {
  // Seed is reserved for a future DEM/noise variant; the placeholder profile is
  // deterministic and shared by the CPU and GPU paths.
  void seed;

  const mapSize = 256;
  const mapRadius = 420;
  const data = new Float32Array(mapSize * mapSize);
  const minX = CENTER.x - mapRadius;
  const maxX = CENTER.x + mapRadius;
  const minZ = CENTER.y - mapRadius;
  const maxZ = CENTER.y + mapRadius;
  let maxHeight = 1;
  for (let j = 0; j < mapSize; j++) {
    const z = minZ + (j / (mapSize - 1)) * (maxZ - minZ);
    for (let i = 0; i < mapSize; i++) {
      const x = minX + (i / (mapSize - 1)) * (maxX - minX);
      const h = Math.max(0, massifHeight(x, z));
      data[j * mapSize + i] = h;
      if (h > maxHeight) maxHeight = h;
    }
  }
  for (let i = 0; i < data.length; i++) data[i] /= maxHeight;

  const heightMap = new THREE.DataTexture(data, mapSize, mapSize, THREE.RedFormat, THREE.FloatType);
  heightMap.minFilter = THREE.LinearFilter;
  heightMap.magFilter = THREE.LinearFilter;
  heightMap.wrapS = THREE.ClampToEdgeWrapping;
  heightMap.wrapT = THREE.ClampToEdgeWrapping;
  heightMap.needsUpdate = true;

  const sampleHeightMap = (u: number, v: number) => {
    const x = clamp(u, 0, 1) * (mapSize - 1);
    const y = clamp(v, 0, 1) * (mapSize - 1);
    const i0 = Math.floor(x);
    const j0 = Math.floor(y);
    const i1 = Math.min(mapSize - 1, i0 + 1);
    const j1 = Math.min(mapSize - 1, j0 + 1);
    const tx = x - i0;
    const ty = y - j0;
    const a = data[j0 * mapSize + i0];
    const b = data[j0 * mapSize + i1];
    const c = data[j1 * mapSize + i0];
    const d = data[j1 * mapSize + i1];
    return mix(mix(a, b, tx), mix(c, d, tx), ty);
  };

  const normal = (x: number, z: number, target = new THREE.Vector3()) => {
    const e = 0.9;
    const hx = massifHeight(x + e, z) - massifHeight(x - e, z);
    const hz = massifHeight(x, z + e) - massifHeight(x, z - e);
    return target.set(-hx / (2 * e), 1, -hz / (2 * e)).normalize();
  };

  return {
    center: CENTER.clone(),
    peak: PEAK,
    radius: BASE_RADIUS,
    height: massifHeight,
    normal,
    heightMap,
    heightMapBounds: { minX, maxX, minZ, maxZ },
    heightMapScale: maxHeight,
    sampleHeightMap,
  };
}

/** The height map as a normalised value; useful for future DEM diagnostics. */
export function normalizedFieldHeight(field: MassifField, x: number, z: number) {
  const { minX, maxX, minZ, maxZ } = field.heightMapBounds;
  const u = (x - minX) / (maxX - minX);
  const v = (z - minZ) / (maxZ - minZ);
  return field.sampleHeightMap(u, v);
}
