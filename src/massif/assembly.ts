import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { mulberry32 } from "./noise";
import { type ScanId, type ScanKit, type ScanMesh } from "./scans";
import { createScanMaterial, type ScanMaterialUniforms } from "./scanMaterial";
import { createTerrainMaterial, type RockMaps } from "./terrainMaterial";
import { createMassifField, type MassifField } from "./field";

/**
 * The scanned massif is a continuous height field with a skin of closed,
 * volumetric CC0 scans.
 *
 * The height field owns the macro shape (and is the swap-in point for a real
 * DEM). The visible rock is built from thick boulder/rock scans used like
 * building blocks: each one is uniformly scaled, laid along the slope contour
 * and buried deep enough that no back face or floating edge can show. Thin
 * cliff-face scans are deliberately not used any more - they cannot be buried
 * and always read as panels.
 */

export interface SurfaceSource {
  mesh: THREE.Mesh;
  scanMesh: ScanMesh;
  assetId: string;
  tier: string;
  /** World-space importance multiplier for the moss scatter. */
  heroBias: number;
  /** Extra sampling density for small surfaces (boulders). */
  densityScale?: number;
  /** Triangle stride for moss sampling; panels are high-poly and numerous. */
  sampleStride?: number;
  /** Optional local-to-world projection for panels skinned onto the field. */
  project?: (local: THREE.Vector3, target: THREE.Vector3) => THREE.Vector3;
  center: THREE.Vector3;
  radius: number;
  angle: number;
}

export interface Assembly {
  group: THREE.Group;
  boulders: SurfaceSource[];
  surfaces: SurfaceSource[];
  panels: THREE.Mesh[];
  lodBlocks: Array<{
    mesh: THREE.Mesh;
    raw?: THREE.BufferGeometry;
    high: THREE.BufferGeometry;
    low: THREE.BufferGeometry;
    center: THREE.Vector3;
    shell?: THREE.Mesh;
  }>;
  mossShells: THREE.Mesh[];
  heroAnchor: THREE.Vector3;
  heroRadius: number;
  peakHeight: number;
  bounds: THREE.Box3;
  boulderCount: number;
  tierCounts: Record<string, number>;
  field: MassifField;
  terrain: THREE.Mesh;
}

interface PlacementOptions {
  seed?: number;
  shared: ScanMaterialUniforms;
  terrainMaps: { rock: RockMaps; rock2: RockMaps };
  /** Separate moss material drawn over the rock surfaces. */
  mossLayer?: THREE.Material;
  /** Swap the procedural field for a real DEM / host height field. */
  field?: MassifField;
  /** Scale every ring radius and block size (a bigger host mountain). */
  radiusScale?: number;
  /** Discard the backing below this height in metres (host scene hand-off). */
  minHeight?: number;
  /** Host height texture the cut is evaluated against (height in r/g). */
  heightTexture?: THREE.Texture;
  /** Kilometres covered by heightTexture. */
  heightSizeKm?: number;
  /** Decode range of the host height texture, km. */
  heightMinKm?: number;
  heightSpanKm?: number;
  /** Soft blend width above minHeight, metres. Unused by the host backing. */
  fade?: number;
  /** Host renders into a linear target; skip the massif's tonemapping. */
  linearOutput?: boolean;
  /** Apply the host's own ACES + sRGB grade (beach shaders grade inline). */
  hostGrade?: boolean;
  /** Split the fade band with the host terrain instead of alpha-blending it. */
  hostHandoff?: boolean;
  /** Host integration: moss tinted into the rock + the backdrop's rock detail maps. */
  hostDetail?: boolean;
  /** Ambient light and fog from the host's atmosphere model. */
  hostAtmo?: boolean;
}

function geometryArea(geometry: THREE.BufferGeometry) {
  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  const index = geometry.getIndex();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  let area = 0;
  const count = index ? index.count : pos.count;
  for (let i = 0; i < count; i += 3) {
    a.fromBufferAttribute(pos, index ? index.getX(i) : i);
    b.fromBufferAttribute(pos, index ? index.getX(i + 1) : i + 1);
    c.fromBufferAttribute(pos, index ? index.getX(i + 2) : i + 2);
    area += b.sub(a).cross(c.sub(a)).length() * 0.5;
  }
  return area;
}

const FACE_DIRECTIONS: THREE.Vector3[] = (() => {
  const dirs: THREE.Vector3[] = [];
  for (const x of [-1, 0, 1]) {
    for (const y of [-1, 0, 1]) {
      for (const z of [-1, 0, 1]) {
        if (x === 0 && y === 0 && z === 0) continue;
        dirs.push(new THREE.Vector3(x, y, z).normalize());
      }
    }
  }
  return dirs;
})();

const flatNormalCache = new WeakMap<THREE.BufferGeometry, THREE.Vector3>();

/**
 * Direction of the largest flat face on a scan.
 *
 * Photogrammetry rocks are usually cut flat where the scanner could not reach.
 * The dominant face direction is the normal of that cut, so the placement code
 * can rotate it into the mountain and hide it.
 */
function flatFaceNormal(geometry: THREE.BufferGeometry) {
  const cached = flatNormalCache.get(geometry);
  if (cached) return cached;

  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  const index = geometry.getIndex();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const n = new THREE.Vector3();
  const bins = new Float64Array(FACE_DIRECTIONS.length);
  const count = index ? index.count : pos.count;
  for (let i = 0; i < count; i += 3) {
    a.fromBufferAttribute(pos, index ? index.getX(i) : i);
    b.fromBufferAttribute(pos, index ? index.getX(i + 1) : i + 1);
    c.fromBufferAttribute(pos, index ? index.getX(i + 2) : i + 2);
    n.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a));
    const area = n.length() * 0.5;
    if (area < 1e-10) continue;
    n.multiplyScalar(1 / (area * 2));
    let best = 0;
    let bestDot = -2;
    for (let k = 0; k < FACE_DIRECTIONS.length; k++) {
      const d = n.dot(FACE_DIRECTIONS[k]);
      if (d > bestDot) {
        bestDot = d;
        best = k;
      }
    }
    bins[best] += area;
  }

  let best = 0;
  for (let k = 1; k < bins.length; k++) if (bins[k] > bins[best]) best = k;
  const result = FACE_DIRECTIONS[best].clone();
  flatNormalCache.set(geometry, result);
  return result;
}

const detailNormalCache = new WeakMap<THREE.BufferGeometry, THREE.Vector3>();

/**
 * Outward normal of the detailed side of a flat scan formation.
 *
 * Flat-lying scans have one richly scanned top surface and one or two huge
 * triangles closing the cut back. Comparing the triangle count on each side of
 * the thinnest bbox axis picks the scanned face reliably, so a slab stood
 * upright shows rock instead of its flat underside.
 */
function detailFaceNormal(geometry: THREE.BufferGeometry) {
  const cached = detailNormalCache.get(geometry);
  if (cached) return cached;

  geometry.computeBoundingBox();
  const dims = geometry.boundingBox!.getSize(new THREE.Vector3());
  const axisIndex = dims.x <= dims.y && dims.x <= dims.z ? 0 : dims.y <= dims.z ? 1 : 2;
  const axis = new THREE.Vector3(
    axisIndex === 0 ? 1 : 0,
    axisIndex === 1 ? 1 : 0,
    axisIndex === 2 ? 1 : 0
  );

  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  const index = geometry.getIndex();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const n = new THREE.Vector3();
  let positive = 0;
  let negative = 0;
  const count = index ? index.count : pos.count;
  for (let i = 0; i < count; i += 3) {
    a.fromBufferAttribute(pos, index ? index.getX(i) : i);
    b.fromBufferAttribute(pos, index ? index.getX(i + 1) : i + 1);
    c.fromBufferAttribute(pos, index ? index.getX(i + 2) : i + 2);
    n.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a));
    const len = n.length();
    if (len < 1e-10) continue;
    n.multiplyScalar(1 / len);
    const d = n.dot(axis);
    if (d > 0.5) positive++;
    else if (d < -0.5) negative++;
  }

  const result = axis.multiplyScalar(positive >= negative ? 1 : -1);
  detailNormalCache.set(geometry, result);
  return result;
}

function buildTerrainGeometry(field: MassifField, rings = 236, segments = 320, maxRadius = 800) {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const center = field.center;

  // Center vertex. The rings start at a finite radius and fan into it.
  positions.push(center.x, field.height(center.x, center.y), center.y);
  uvs.push(center.x * 0.02, center.y * 0.02);

  for (let i = 1; i <= rings; i++) {
    const t = i / rings;
    // Dense near the peak, coarse in the far outwash.
    const r = maxRadius * Math.pow(t, 1.7);
    for (let j = 0; j < segments; j++) {
      const angle = (j / segments) * Math.PI * 2;
      const x = center.x + Math.cos(angle) * r;
      const z = center.y + Math.sin(angle) * r;
      positions.push(x, field.height(x, z), z);
      uvs.push(x * 0.02, z * 0.02);
    }
  }

  const ringStart = (i: number) => 1 + (i - 1) * segments;

  // Center fan (counter-clockwise seen from above).
  for (let j = 0; j < segments; j++) {
    const a = ringStart(1) + j;
    const b = ringStart(1) + ((j + 1) % segments);
    indices.push(0, b, a);
  }

  // Ring quads.
  for (let i = 1; i < rings; i++) {
    const inner = ringStart(i);
    const outer = ringStart(i + 1);
    for (let j = 0; j < segments; j++) {
      const a = inner + j;
      const b = inner + ((j + 1) % segments);
      const c = outer + j;
      const d = outer + ((j + 1) % segments);
      indices.push(a, b, c);
      indices.push(b, d, c);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

export function buildMassif(scans: ScanKit, options: PlacementOptions): Assembly {
  const rand = mulberry32(options.seed ?? 9173);
  const group = new THREE.Group();
  group.name = "scanned-massif";
  const boulders: SurfaceSource[] = [];
  const surfaces: SurfaceSource[] = [];
  const panels: THREE.Mesh[] = [];
  const lodBlocks: Assembly["lodBlocks"] = [];
  const mossShells: THREE.Mesh[] = [];
  const tierCounts: Record<string, number> = {};
  const peakCheck = new THREE.Box3();
  const TAU = Math.PI * 2;

  const field = options.field ?? createMassifField(options.seed ?? 9173);
  const radiusScale = options.radiusScale ?? 1;
  const terrainRock = options.terrainMaps.rock;
  const terrainRock2 = options.terrainMaps.rock2;

  // ------------------------------------------------------------- terrain
  const terrainGeometry = buildTerrainGeometry(field, 236, 320, field.radius);
  const terrainMaterial = createTerrainMaterial(options.shared, {
    rock: terrainRock,
    rock2: terrainRock2,
    rockScale: 0.075,
    rockScale2: 0.20,
    mossBias: 1.35,
    minHeight: options.minHeight,
    heightTexture: options.heightTexture,
    heightSizeKm: options.heightSizeKm,
    heightMinKm: options.heightMinKm,
    heightSpanKm: options.heightSpanKm,
    linearOutput: options.linearOutput,
  });
  const terrain = new THREE.Mesh(terrainGeometry, terrainMaterial);
  terrain.name = "massif-terrain";
  terrain.frustumCulled = false;
  group.add(terrain);
  terrain.updateMatrixWorld(true);
  peakCheck.union(terrainGeometry.boundingBox!);
  tierCounts["山体"] = 1;

  // Only the rock blocks get the moss layer: the outwash already has its own
  // ground moss colour, and a second green layer there reads as paint.

  const terrainScanMesh: ScanMesh = {
    geometry: terrainGeometry,
    albedo: terrainRock.albedo,
    normal: terrainRock.normal,
    arm: terrainRock.arm,
    area: geometryArea(terrainGeometry),
    triangles: (terrainGeometry.getIndex()?.count ?? terrainGeometry.getAttribute("position").count) / 3,
    vertices: terrainGeometry.getAttribute("position").count,
  };
  surfaces.push({
    mesh: terrain,
    scanMesh: terrainScanMesh,
    assetId: "terrain",
    tier: "山体",
    heroBias: 1.0,
    densityScale: 0.55,
    center: new THREE.Vector3(field.center.x, field.peak * 0.5, field.center.y),
    radius: field.radius,
    angle: 0,
  });

  // ------------------------------------------------------- block placements
  // Two layers, built in this order:
  //   1. thick cliff scans, scaled up and laid along the slope - they cover the
  //      mountain with real rock mass (depth is 53-92% of the block size, so
  //      these are walls, not sheets);
  //   2. small closed boulders scattered on top as detail.
  // Every piece is uniformly scaled (never stretched).
  const detailAssets: ScanId[] = [
    "namaqualand_boulder_03",
    "namaqualand_boulder_04",
    "namaqualand_boulder_02",
    "namaqualand_boulders_01",
    "namaqualand_boulder_06",
    "namaqualand_boulder_05",
    "rock_moss_set_01",
  ];

  /**
   * Lay a scan on the slope.
   *
   * `faceOutward` decides what the scan's dominant flat face does:
   * - true  -> the flat face is the visible cliff surface and looks outward
   *            (the big coast formations are flat slabs; stood upright they
   *            become wall-like faces);
   * - false -> the flat face is the un-scanned cut and is buried in the
   *            mountain, so the body of the boulder grows outward.
   *
   * The block is then sunk just enough that its deepest corners are below the
   * field, which is what removes floating edges on a curved slope.
   */
  const placeBlock = (
    assetId: ScanId,
    meshIndex: number,
    x: number,
    z: number,
    targetSize: number,
    sinkFraction: number,
    tier: string,
    densityScale: number,
    heroBias: number,
    spin: number,
    faceOutward = false,
    layFlat = false,
    minAspect = 0,
    leanUp = 0,
    /**
     * Geometry level for blocks that skip the per-block LOD bookkeeping (the
     * merged batches).
     *
     * - `high`   the runtime mesh as tuned (TRIANGLE_BUDGET) - near blocks;
     * - `low`    the 32 % copy - the outer rings, which sit 30-150 m from the
     *            walkable beach;
     * - `coarse` the 4.5 % copy - only for blocks that are always 250 m+ away.
     *
     * This used to be a boolean that always meant `coarse`, so the ROCK LINE -
     * the one part of the mountain the camera can stand next to - was drawn with
     * the cheapest decimation in the whole scene while the summit kept full
     * geometry. That inversion is what made the foot look like folded paper.
     */
    lod: "high" | "low" | "coarse" = "high",
    harvest?: (geometry: THREE.BufferGeometry, matrix: THREE.Matrix4) => void
  ) => {
    const source = scans.assets.get(assetId);
    if (!source || source.meshes.length === 0) return null;
    const scanMesh = source.meshes[meshIndex % source.meshes.length];
    // Outer mantle blocks are never seen from close range, so they take the
    // decimated copy straight away and skip the per-block LOD bookkeeping.
    const geometry =
      lod === "coarse"
        ? scanMesh.geometryCoarse ?? scanMesh.geometryLow ?? scanMesh.geometry
        : lod === "low"
          ? scanMesh.geometryLow ?? scanMesh.geometry
          : scanMesh.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const box = geometry.boundingBox!;
    const dims = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(dims.x, dims.y, dims.z);
    if (maxDim < 1e-4) return null;
    // Reject plate-like pieces where a sheet would read as a panel.
    if (minAspect > 0 && Math.min(dims.x, dims.y, dims.z) / maxDim < minAspect) return null;

    const surfaceY = field.height(x, z);
    if (surfaceY < -8) return null;

    const scale = targetSize / maxDim;
    const center = box.getCenter(new THREE.Vector3());

    // The big coast formations are flat slabs. Stood upright with the face
    // normal pointing horizontally outward, they become wall pieces: their
    // width runs along the contour (where the terrain keeps its height) and
    // their long in-plane axis becomes the wall height.
    const up = new THREE.Vector3(0, 1, 0);
    const normal = field.normal(x, z);

    let quat: THREE.Quaternion;
    let position: THREE.Vector3;
    let sink: number;

    if (faceOutward || layFlat) {
      // Foot blocks lie flat on the outwash, mid/upper blocks stand as walls.
      // Both use the same Y-based placement: the block is dropped until its
      // lowest corner is under the field, so nothing floats.
      const radial = new THREE.Vector3(x - field.center.x, 0, z - field.center.y);
      if (radial.lengthSq() < 1e-6) radial.set(1, 0, 0);
      radial.normalize();

      let facing: THREE.Vector3;
      let twistAxis: THREE.Vector3;
      let twistRef: THREE.Vector3;
      if (layFlat) {
        // Follow the ground a little instead of lying perfectly level, so the
        // foot blocks read as outcrops rather than paving slabs.
        facing = up.clone().lerp(normal, 0.22).normalize();
        twistAxis = facing.clone();
        twistRef = new THREE.Vector3().crossVectors(up, radial).normalize();
      } else {
        // Face the block away from the mountain axis. On the flat foot the
        // surface normal is nearly vertical and its horizontal part is noise,
        // so the radial direction is blended in to keep blocks facing outward.
        const slopePart = new THREE.Vector3(normal.x, 0, normal.z);
        const slopeWeight = THREE.MathUtils.clamp(slopePart.length() / 0.55, 0, 1);
        if (slopePart.lengthSq() > 1e-6) slopePart.normalize();
        facing = radial.clone().multiplyScalar(1 - slopeWeight).addScaledVector(slopePart, slopeWeight);
        if (facing.lengthSq() < 1e-6) facing.copy(radial);
        facing.normalize();
        // Leaning the face up (summit only) tilts the block back into the peak:
        // its detailed face looks out and up, the flat cut back is tucked into
        // the crown instead of showing as an inward-facing void.
        if (leanUp > 0) facing.multiplyScalar(1 - leanUp).addScaledVector(up, leanUp).normalize();
        twistAxis = up.clone();
        twistRef = new THREE.Vector3().crossVectors(up, facing).normalize();
      }

      const flat = layFlat ? detailFaceNormal(geometry).negate() : detailFaceNormal(geometry);
      quat = new THREE.Quaternion().setFromUnitVectors(flat, facing);

      // Twist so the slab's longest in-plane axis follows the contour.
      const longAxis = dims.x >= dims.z ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1);
      const longWorld = longAxis.applyQuaternion(quat).projectOnPlane(twistAxis);
      const ref = twistRef.clone().projectOnPlane(twistAxis);
      if (longWorld.lengthSq() > 1e-6 && ref.lengthSq() > 1e-6) {
        longWorld.normalize();
        ref.normalize();
        const twist = Math.atan2(
          new THREE.Vector3().crossVectors(longWorld, ref).dot(twistAxis),
          longWorld.dot(ref)
        );
        quat.premultiply(new THREE.Quaternion().setFromAxisAngle(twistAxis, twist));
      }
      quat.premultiply(new THREE.Quaternion().setFromAxisAngle(twistAxis, spin));

      const corners: THREE.Vector3[] = [];
      for (const cx of [box.min.x, box.max.x]) {
        for (const cy of [box.min.y, box.max.y]) {
          for (const cz of [box.min.z, box.max.z]) {
            corners.push(new THREE.Vector3(cx, cy, cz).multiplyScalar(scale).applyQuaternion(quat));
          }
        }
      }
      let minY = Infinity;
      let maxY = -Infinity;
      for (const corner of corners) {
        if (corner.y < minY) minY = corner.y;
        if (corner.y > maxY) maxY = corner.y;
      }
      const height = Math.max(maxY - minY, 1e-3);
      sink = height * sinkFraction;

      const centerOffset = center.clone().multiplyScalar(scale).applyQuaternion(quat);
      position = new THREE.Vector3(x - centerOffset.x, surfaceY - sink - minY, z - centerOffset.z);

      // Drop the block until its bottom is buried everywhere, then cap the
      // extra drop so a block never disappears into the slope.
      let extra = 0;
      const probe = new THREE.Vector3();
      const bottomLimit = minY + height * 0.22;
      for (const corner of corners) {
        if (corner.y > bottomLimit) continue;
        probe.copy(position).add(corner);
        const ground = field.height(probe.x, probe.z);
        if (probe.y > ground) extra = Math.max(extra, probe.y - ground + 0.4);
      }
      if (extra > 0) position.y -= Math.min(extra, height * 0.35);
    } else {
      const flat = flatFaceNormal(geometry);
      quat = new THREE.Quaternion().setFromUnitVectors(flat, normal.clone().negate());
      quat.premultiply(new THREE.Quaternion().setFromAxisAngle(normal, spin));

      const corners: THREE.Vector3[] = [];
      for (const cx of [box.min.x, box.max.x]) {
        for (const cy of [box.min.y, box.max.y]) {
          for (const cz of [box.min.z, box.max.z]) {
            corners.push(new THREE.Vector3(cx, cy, cz).multiplyScalar(scale).applyQuaternion(quat));
          }
        }
      }
      let minAlong = Infinity;
      let maxAlong = -Infinity;
      for (const corner of corners) {
        const along = corner.dot(normal);
        if (along < minAlong) minAlong = along;
        if (along > maxAlong) maxAlong = along;
      }
      const extent = Math.max(maxAlong - minAlong, 1e-3);
      sink = extent * sinkFraction;

      const centerOffset = center.clone().multiplyScalar(scale).applyQuaternion(quat);
      const tangent = centerOffset.clone().addScaledVector(normal, -centerOffset.dot(normal));
      position = new THREE.Vector3(x, surfaceY, z)
        .sub(tangent)
        .addScaledVector(normal, -sink - minAlong);

      let extra = 0;
      const probe = new THREE.Vector3();
      const bottomLimit = minAlong + extent * 0.2;
      for (const corner of corners) {
        if (corner.dot(normal) > bottomLimit) continue;
        probe.copy(position).add(corner);
        const ground = field.height(probe.x, probe.z);
        if (probe.y > ground) extra = Math.max(extra, probe.y - ground + 0.5);
      }
      if (extra > 0) position.y -= Math.min(extra, extent * 0.6);
    }

    const matrix = new THREE.Matrix4().compose(position, quat, new THREE.Vector3(scale, scale, scale));

    // Batching path: hand the transformed geometry to the caller and skip the
    // per-block mesh/material/surface bookkeeping entirely.
    if (harvest) {
      const batchedBox = box.clone().applyMatrix4(matrix);
      peakCheck.union(batchedBox);
      tierCounts[tier] = (tierCounts[tier] ?? 0) + 1;
      harvest(geometry, matrix);
      return { mesh: null as unknown as THREE.Mesh, box: batchedBox };
    }

    const shade = 0.9 + rand() * 0.14;
    const material = createScanMaterial(options.shared, {
      albedo: scanMesh.albedo,
      normal: scanMesh.normal,
      arm: scanMesh.arm,
      tint: new THREE.Color(shade, 0.97 + rand() * 0.05, 0.95 + rand() * 0.06),
      normalStrength: 0.72,
      brightness: tier === "块状岩壁" ? 1.2 : 1.0,
      mossBias: 1.0,
      uvScale: 1.0,
      linearOutput: options.linearOutput,
      hostGrade: options.hostGrade,
      hostDetail: options.hostDetail,
      hostAtmo: options.hostAtmo,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `${tier}-${assetId}-${boulders.length}`;
    // Blocks are individual meshes with a baked matrix; frustum culling removes
    // the half of the mountain that is behind the camera every frame.
    mesh.frustumCulled = true;
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(matrix);
    mesh.matrixWorld.copy(matrix);
    group.add(mesh);

    // Separate moss material drawn over the same geometry. Only the massif
    // blocks and the hero get it; the loose pebbles are too small to read.
    let shell: THREE.Mesh | undefined;
    if (options.mossLayer && (tier === "块状岩壁" || tier === "前景")) {
      shell = new THREE.Mesh(geometry, options.mossLayer);
      shell.name = `${mesh.name}-moss`;
      shell.frustumCulled = true;
      shell.matrixAutoUpdate = false;
      shell.matrix.copy(matrix);
      shell.matrixWorld.copy(matrix);
      group.add(shell);
      mossShells.push(shell);
    }

    if (scanMesh.geometryLow && lod === "high") {
      lodBlocks.push({
        mesh,
        raw: scanMesh.geometryRaw,
        high: geometry,
        low: scanMesh.geometryLow,
        center: new THREE.Vector3(x, surfaceY, z),
        shell,
      });
    }

    const worldBox = box.clone().applyMatrix4(matrix);
    peakCheck.union(worldBox);

    const surface: SurfaceSource = {
      mesh,
      scanMesh,
      assetId,
      tier,
      heroBias,
      densityScale,
      sampleStride: 2,
      center: new THREE.Vector3(x, surfaceY, z),
      radius: Math.hypot(x - field.center.x, z - field.center.y),
      angle: Math.atan2(normal.x, normal.z),
    };
    boulders.push(surface);
    surfaces.push(surface);
    tierCounts[tier] = (tierCounts[tier] ?? 0) + 1;
    return { mesh, box: worldBox };
  };

  // Layer 1 - three zones:
  //   foot  (r >= 145): long blocks laid FLAT on the outwash, half buried, so
  //                     the rock fades into the grass instead of standing as a
  //                     wall on the flat ground;
  //   mid   (70..145):  upright walls, the flatter scans inset deeper so they
  //                     read as surface texture rather than structure;
  //   upper (< 70):     upright walls of the chunky cliff scans.
  // The foot is terrain, not rock: the outwash shader blends grass -> gravel ->
  // talus, and only a few loose stones sit on it. Rock blocks start at r=138.
  const midAssets: ScanId[] = ["namaqualand_cliff_02", "rock_moss_set_02", "namaqualand_cliff_01"];
  const upperAssets: ScanId[] = ["namaqualand_boulder_03", "namaqualand_boulder_04"];

  const slabBands: Array<{ radius: number; count: number; jitter: number }> = [
    { radius: 138 * radiusScale, count: 20, jitter: 22 * radiusScale },
    { radius: 116 * radiusScale, count: 18, jitter: 22 * radiusScale },
    { radius: 95 * radiusScale, count: 17, jitter: 22 * radiusScale },
    { radius: 75 * radiusScale, count: 15, jitter: 22 * radiusScale },
    { radius: 40 * radiusScale, count: 12, jitter: 5 * radiusScale },
    { radius: 20 * radiusScale, count: 9, jitter: 3 * radiusScale },
    { radius: 11 * radiusScale, count: 6, jitter: 2 * radiusScale },
    { radius: 3 * radiusScale, count: 4, jitter: 1.0 * radiusScale },
  ];

  slabBands.forEach((band) => {
    const isMid = band.radius >= 70;
    const pool = isMid ? midAssets : upperAssets;
    const bandPhase = rand() * TAU;
    const bandAssets = [...pool].sort(() => rand() - 0.5);

    // The two lowest bands fade into the terrain: at r=138 they are almost
    // fully buried, at r=95 they behave like the rest of the wall.
    const fade = THREE.MathUtils.clamp((band.radius - 95) / 45, 0, 1);
    const baseSink = (assetId: ScanId) => (assetId === "rock_moss_set_02" ? 0.34 : 0.2);
    const sinkFor = (assetId: ScanId) =>
      baseSink(assetId) + fade * 0.4 + (band.radius < 70 ? 0.16 : 0);
    const sizeScale = 1 - fade * 0.2;

    // Near the summit the blocks are deliberately uneven: a few bigger pieces
    // with small ones tucked between them, and the whole crown is kept small so
    // it does not overpower the peak.
    const upper = band.radius < 70;
    const sizeFor = (min: number) =>
      upper
        ? (13 + Math.pow(rand(), 1.5) * 30) * radiusScale
        : (min + (band.radius / 205) * 22 + rand() * 26) * sizeScale * radiusScale;

    for (let i = 0; i < band.count; i++) {
      const assetId = bandAssets[i % bandAssets.length];
      const angle = (i / band.count) * TAU + bandPhase + (rand() - 0.5) * (upper ? 0.5 : 0.26);
      const radius = band.radius + (rand() - 0.5) * band.jitter;
      const x = field.center.x + Math.sin(angle) * radius;
      const z = field.center.y + Math.cos(angle) * radius;
      // The summit uses chunky boulder scans with their cut face buried: the
      // cliff scans carry thin overhanging ledges that read as sheets once they
      // are scaled up, which is exactly what showed up at the peak.
      placeBlock(
        assetId,
        0,
        x,
        z,
        sizeFor(46),
        sinkFor(assetId),
        "块状岩壁",
        1.5,
        1.0,
        (rand() - 0.5) * (upper ? 0.9 : 0.34),
        true,
        false,
        upper ? 0.45 : 0,
        0
      );
    }

    // Staggered half-step filler so the seams between two blocks are covered.
    // The summit gets fewer fillers, otherwise the crown turns into a heap.
    const filler = Math.round(band.count * (upper ? 0.7 : 0.75));
    for (let i = 0; i < filler; i++) {
      const assetId = bandAssets[(i + 1) % bandAssets.length];
      const angle = ((i + 0.5) / filler) * TAU + bandPhase + (rand() - 0.5) * (upper ? 0.55 : 0.3);
      const radius = band.radius + (rand() - 0.5) * (band.jitter + 2);
      const x = field.center.x + Math.sin(angle) * radius;
      const z = field.center.y + Math.cos(angle) * radius;
      placeBlock(
        assetId,
        0,
        x,
        z,
        sizeFor(38) * (upper ? 0.7 : 1),
        sinkFor(assetId),
        "块状岩壁",
        1.3,
        1.0,
        (rand() - 0.5) * (upper ? 0.9 : 0.34),
        true,
        false,
        upper ? 0.45 : 0,
        0
      );
    }
  });

  // Summit cap: a few chunky pieces that close the very top so the bare height
  // field never shows through as a smooth dome.
  for (let i = 0; i < 3; i++) {
    const angle = (i / 3) * Math.PI * 2 + rand() * 0.8;
    const radius = (0.5 + rand() * 3.5) * radiusScale;
    const x = field.center.x + Math.cos(angle) * radius;
    const z = field.center.y + Math.sin(angle) * radius;
    placeBlock(
      "namaqualand_boulder_04",
      0,
      x,
      z,
      (14 + rand() * 8) * radiusScale,
      0.16,
      "块状岩壁",
      1.2,
      1.0,
      rand() * TAU,
      false,
      false,
      0.45,
      0
    );
  }

  // ------------------------------------------- outer mantle (real host DEM)
  // The radial bands above are laid out for the standalone 232 m placeholder mountain
  // and stop at 138 x radiusScale (~221 m). The host massif is the real
  // Reynisfjara DEM, which still carries 100-200 m of relief out at 600-900 m, so
  // everything outside that radius used to be bare backing - the mountain looked
  // like a rock cap sitting on a smooth slope. These contours walk the ACTUAL
  // height field down to the rock line and tile it with the same scans.
  //
  // Cost control: contour spacing (and therefore block size) grows with radius,
  // each ring's block count follows its own perimeter, and the pieces use the
  // decimated geometry with no per-block LOD, so the added area costs roughly the
  // same draw calls and triangles as the tuned crown.
  const contourRadiusAt = (angle: number, targetH: number) => {
    const dx = Math.sin(angle);
    const dz = Math.cos(angle);
    let last = 0;
    for (let r = 24; r <= field.radius * 0.94; r += 8) {
      const h = field.height(field.center.x + dx * r, field.center.y + dz * r);
      if (h < targetH) return last;
      last = r;
    }
    return last;
  };

  // Only the host integration needs this: the standalone build renders its own
  // procedural 232 m mountain whose tuned rings already cover it, and it also
  // uses the moss shells, which need per-block surfaces.
  const mantleBatches = new Map<string, THREE.BufferGeometry[]>();
  const rockLine = Math.max(22, field.peak * 0.07);
  const mantleContours = [0.62, 0.50, 0.40, 0.31, 0.23, 0.16, 0.10];
  // Slab scans stand as walls (a face), boulders read as rounded lumps. On the
  // big flank a lump looks inflated, so the wall scans carry the rock and the
  // boulders only break the talus at the bottom.
  const mantleWallAssets: ScanId[] = [
    "namaqualand_cliff_02",
    "rock_moss_set_02",
    "namaqualand_cliff_01",
  ];
  const mantleTalusAssets: ScanId[] = [
    "namaqualand_boulder_03",
    "namaqualand_boulder_04",
    "rock_moss_set_02",
  ];
  const innerEdge = 138 * radiusScale * 0.94;
  const RING_SAMPLES = 72;

  (options.minHeight === undefined ? [] : mantleContours).forEach((fraction, level) => {
    const targetH = Math.max(rockLine, field.peak * fraction);
    const radii: number[] = [];
    for (let i = 0; i < RING_SAMPLES; i++) {
      radii.push(contourRadiusAt((i / RING_SAMPLES) * TAU, targetH));
    }
    const meanR = radii.reduce((a, b) => a + b, 0) / RING_SAMPLES;
    if (meanR < innerEdge) return;

    // Perimeter of the actual contour, so density stays even on a non-circular
    // mountain instead of bunching where the slope runs out far.
    let perimeter = 0;
    for (let i = 0; i < RING_SAMPLES; i++) {
      const a0 = (i / RING_SAMPLES) * TAU;
      const a1 = ((i + 1) / RING_SAMPLES) * TAU;
      const r0 = radii[i];
      const r1 = radii[(i + 1) % RING_SAMPLES];
      const x0 = Math.sin(a0) * r0, z0 = Math.cos(a0) * r0;
      const x1 = Math.sin(a1) * r1, z1 = Math.cos(a1) * r1;
      perimeter += Math.hypot(x1 - x0, z1 - z0);
    }

    // A block is a buttress, not a hill: 20-55 m wide, so 60-90 m across once the
    // 1.15-1.65 jitter is applied. (It used to be 0.22 x radius and up to 270 m
    // across, which read as boulders the size of the summit.)
    const blockSize = THREE.MathUtils.clamp(meanR * 0.075, 20, 55);
    // Neighbours must OVERLAP: on a slope this large, blocks spaced a block apart
    // read as boulders dropped on a smooth hill rather than as rock cover. The
    // spacing is 0.78 of a block and each piece is drawn 1.15-1.65 blocks wide, so
    // the ring still closes while 20% fewer (decimated) blocks are drawn.
    const count = Math.max(6, Math.round(perimeter / (blockSize * 0.92)));
    const phase = rand() * TAU;
    // The lowest contour is the talus: lay it flat and bury it deep so the rock
    // melts into the grass instead of standing as a wall on the outwash.
    const talus = level === mantleContours.length - 1;
    // Contour radii run the other way round to height: 0.10 x peak is the ROCK
    // LINE (the ring nearest the beach), 0.62 x peak sits just under the summit.
    // The three outermost rings are therefore the ones you can walk up to, and
    // they get the 32 % copy; the inner ones are 250 m+ away and keep the 4.5 %
    // copy so the added cost stays under a million triangles.
    const nearCamera = level >= mantleContours.length - 3;
    const mantleLod: "low" | "coarse" = nearCamera ? "low" : "coarse";

    for (let i = 0; i < count; i++) {
      const angle = (i / count) * TAU + phase + (rand() - 0.5) * (TAU / count) * 0.35;
      const idx = ((angle / TAU) * RING_SAMPLES + RING_SAMPLES) % RING_SAMPLES;
      const i0 = Math.floor(idx) % RING_SAMPLES;
      const i1 = (i0 + 1) % RING_SAMPLES;
      const radius = radii[i0] + (radii[i1] - radii[i0]) * (idx - Math.floor(idx));
      if (radius < innerEdge || radius <= 0) continue;
      const x = field.center.x + Math.sin(angle) * radius;
      const z = field.center.y + Math.cos(angle) * radius;
      const pool = talus ? mantleTalusAssets : mantleWallAssets;
      const assetId = pool[(i + level) % pool.length];
      const sourceMeshes = scans.assets.get(assetId)?.meshes.length ?? 1;
      const meshIndex = level + i;
      // Batch key includes the sub-mesh: each scan mesh carries its own albedo /
      // normal / ARM set, so merging across them would repaint half the blocks.
      const batchKey = `${assetId}#${meshIndex % sourceMeshes}`;
      placeBlock(
        assetId,
        level + i,
        x,
        z,
        blockSize * (1.15 + rand() * 0.5),
        talus ? 0.62 : 0.54 + rand() * 0.12,
        "外缘",
        1.1,
        1.0,
        (rand() - 0.5) * 0.5,
        !talus,
        talus,
        talus ? 0 : 0.25,
        0,
        mantleLod,
        (geometry, matrix) => {
          const baked = geometry.clone().applyMatrix4(matrix);
          const list = mantleBatches.get(batchKey);
          if (list) list.push(baked);
          else mantleBatches.set(batchKey, [baked]);
        }
      );
    }
  });

  // ------------------------------------------------ talus skirt at the rock line
  // Small stones scattered either side of the rock line. This is the band the eye
  // reads as "where the mountain starts": without it the meadow just stops and a
  // wall begins. They are 2-9 m, half buried, merged into one batch per asset.
  const talusBatches = new Map<string, THREE.BufferGeometry[]>();
  if (options.minHeight !== undefined) {
    const talusAssets: ScanId[] = ["rock_moss_set_01", "namaqualand_boulder_05", "namaqualand_boulder_06"];
    const talusRings = 3;
    for (let ring = 0; ring < talusRings; ring++) {
      const targetH = rockLine - 8 + ring * 7;
      const jitterR = 10 + ring * 12;
      const count = Math.round(42 + ring * 12);
      const phase = rand() * TAU;
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * TAU + phase + (rand() - 0.5) * 0.12;
        const base = contourRadiusAt(angle, Math.max(6, targetH));
        if (base <= 0) continue;
        const radius = base + (rand() - 0.5) * 2 * jitterR;
        const x = field.center.x + Math.sin(angle) * radius;
        const z = field.center.y + Math.cos(angle) * radius;
        const height = field.height(x, z);
        if (height < 2 || height > rockLine + 26) continue;
        const assetId = talusAssets[(i + ring) % talusAssets.length];
        const sourceMeshes = scans.assets.get(assetId)?.meshes.length ?? 1;
        const key = `${assetId}#${(i + ring) % sourceMeshes}`;
        placeBlock(
          assetId,
          i + ring,
          x,
          z,
          2.4 + Math.pow(rand(), 1.6) * 6.6,
          0.42 + rand() * 0.14,
          "坡脚碎石",
          2.4,
          1.3,
          rand() * TAU,
          false,
          true,
          0,
          0,
          "low",
          (geometry, matrix) => {
            const baked = geometry.clone().applyMatrix4(matrix);
            const list = talusBatches.get(key);
            if (list) list.push(baked);
            else talusBatches.set(key, [baked]);
          }
        );
      }
    }
  }

  // Merge each batch into a single draw call. 300+ outer blocks as individual
  // meshes cost one material each (uniform uploads) and one draw call each; the
  // same mass merged per scan is a handful of draws and no per-block state.
  const mergeBatches = (batches: Map<string, THREE.BufferGeometry[]>, label: string, brightness: number) =>
    batches.forEach((geometries, key) => {
      const [assetId, meshIndexText] = key.split("#");
      const source = scans.assets.get(assetId as ScanId);
      if (!source || geometries.length === 0) return;
      const merged = mergeGeometries(geometries, false);
      for (const geometry of geometries) geometry.dispose();
      if (!merged) {
        console.warn(`[massif] ${label} batch ${key} could not be merged`);
        return;
      }
      merged.computeBoundingSphere();
      const sample = source.meshes[Number(meshIndexText) % source.meshes.length];
      const material = createScanMaterial(options.shared, {
        albedo: sample.albedo,
        normal: sample.normal,
        arm: sample.arm,
        tint: new THREE.Color(1, 1, 1),
        normalStrength: 0.72,
        brightness,
        mossBias: 1.0,
        uvScale: 1.0,
        linearOutput: options.linearOutput,
        hostGrade: options.hostGrade,
        hostDetail: options.hostDetail,
        hostAtmo: options.hostAtmo,
      });
      const mesh = new THREE.Mesh(merged, material);
      mesh.name = `${label}-${key}-batch`;
      mesh.frustumCulled = true;
      group.add(mesh);
    });

  mergeBatches(mantleBatches, "外缘", 1.05);
  mergeBatches(talusBatches, "坡脚碎石", 1.0);

  // Layer 2 - small closed boulders scattered over the finished wall. These are
  // decoration: ledges, talus and the odd perched block.
  for (let i = 0; i < 34; i++) {
    const angle = rand() * TAU;
    const r = 18 + Math.pow(rand(), 0.8) * 180;
    const x = field.center.x + Math.cos(angle) * r;
    const z = field.center.y + Math.sin(angle) * r;
    const assetId = detailAssets[i % detailAssets.length];
    const size = 3 + Math.pow(rand(), 1.7) * 13;
    placeBlock(
      assetId,
      i % 4,
      x,
      z,
      size,
      0.14,
      r < 120 ? "岩块点缀" : "坡面巨石",
      3.0,
      1.4,
      rand() * TAU,
      false
    );
  }

  // ------------------------------------------------------------ boulders
  // Smaller closed scans break the silhouette and soften the foot transition.
  for (let i = 0; i < 22; i++) {
    const angle = rand() * TAU;
    const r = 40 + Math.pow(rand(), 0.7) * 175;
    const x = field.center.x + Math.cos(angle) * r;
    const z = field.center.y + Math.sin(angle) * r;
    const size = 4 + Math.pow(rand(), 1.8) * 12;
    placeBlock(
      "rock_moss_set_01",
      i % 6,
      x,
      z,
      size,
      0.16,
      r < 150 ? "坡面巨石" : "坡脚巨石",
      3.0,
      1.4,
      rand() * TAU
    );
  }

  // A few loose stones across the gravel ring. The foot itself is terrain; these
  // only break the silhouette, they are not a rock skirt.
  for (let i = 0; i < 9; i++) {
    const angle = rand() * TAU;
    const r = 185 + rand() * 70;
    const x = field.center.x + Math.cos(angle) * r;
    const z = field.center.y + Math.sin(angle) * r;
    const size = 2.5 + rand() * 6;
    placeBlock(
      "rock_moss_set_01",
      (i + 2) % 6,
      x,
      z,
      size,
      0.18,
      "坡脚巨石",
      3.5,
      1.4,
      rand() * TAU
    );
  }

  // Hero erratic: the close-up subject. Uniform scale only.
  const hero = placeBlock("boulder_01", 0, 30, 250, 7.4, 0.3, "前景", 6.0, 15.0, 5.32);
  const heroAnchor = new THREE.Vector3(30, hero ? hero.box.max.y - 1.0 : 3, 250);
  const heroRadius = hero
    ? Math.max(hero.box.max.x - hero.box.min.x, hero.box.max.z - hero.box.min.z) * 0.62
    : 7;

  // Outer erratics on the outwash.
  for (let i = 0; i < 12; i++) {
    const angle = -1.4 + rand() * 3.2;
    const r = 250 + rand() * 150;
    const x = Math.sin(angle) * r;
    const z = Math.cos(angle) * r;
    const size = 3 + rand() * 5;
    placeBlock("boulder_01", 0, x, z, size, 0.36, "外缘", 2.0, 1.0, rand() * TAU);
  }

  const peakHeight = terrainGeometry.boundingBox!.max.y;

  return {
    group,
    boulders,
    surfaces,
    panels,
    lodBlocks,
    mossShells,
    heroAnchor,
    heroRadius,
    peakHeight,
    bounds: peakCheck,
    boulderCount: boulders.length,
    tierCounts,
    field,
    terrain,
  };
}
