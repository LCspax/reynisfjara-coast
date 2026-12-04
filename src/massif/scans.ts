import * as THREE from "three";
import { mergeVertices } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { decimateToBudget } from "./decimate";

/**
 * CC0 photogrammetry kit for the scanned-massif runtime.
 *
 * Only closed, volumetric scans are loaded: each one has real thickness, so a
 * block can be embedded in the mountain without exposing a paper-thin back
 * face. The loader bakes the glTF node transform into the geometry, keeps the
 * scan's own albedo/normal/ARM maps, decimates heavy meshes to a triangle
 * budget and reports area so the moss pass samples real rock surface.
 */

export type ScanId =
  | "namaqualand_cliff_01"
  | "namaqualand_cliff_02"
  | "rock_moss_set_02"
  | "namaqualand_boulder_02"
  | "namaqualand_boulder_03"
  | "namaqualand_boulder_04"
  | "namaqualand_boulder_05"
  | "namaqualand_boulder_06"
  | "namaqualand_boulders_01"
  | "boulder_01"
  | "rock_moss_set_01";

export interface ScanMesh {
  /** Geometry in asset-local metres, node transform already baked. */
  geometry: THREE.BufferGeometry;
  /** Untouched scan, used for close-up LOD so no decimation holes show. */
  geometryRaw?: THREE.BufferGeometry;
  /** Coarse variant for distance LOD (about a third of the triangles). */
  geometryLow?: THREE.BufferGeometry;
  /**
   * Extra-coarse copy for the outer mantle: those blocks are 300-900 m from the
   * camera, where a 3k-triangle rock and a 9k one are the same 20 pixels. Keeps
   * the flank covered without tripling the scene's triangle count.
   */
  geometryCoarse?: THREE.BufferGeometry;
  albedo: THREE.Texture | null;
  normal: THREE.Texture | null;
  arm: THREE.Texture | null;
  area: number;
  triangles: number;
  vertices: number;
}

export interface ScanSource {
  id: ScanId;
  name: string;
  meshes: ScanMesh[];
  bounds: THREE.Box3;
  triangles: number;
  vertices: number;
}

export interface ScanKit {
  assets: Map<ScanId, ScanSource>;
  triangles: number;
  vertices: number;
  textureCount: number;
}

export const SCAN_META: Record<ScanId, { label: string; credit: string; url: string }> = {
  rock_moss_set_02: {
    label: "Rock Moss Set 02",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/rock_moss_set_02",
  },
  namaqualand_boulders_01: {
    label: "Namaqualand Boulders 01",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/namaqualand_boulders_01",
  },
  namaqualand_cliff_01: {
    label: "Namaqualand Cliff 01",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/namaqualand_cliff_01",
  },
  namaqualand_cliff_02: {
    label: "Namaqualand Cliff 02",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/namaqualand_cliff_02",
  },
  namaqualand_boulder_02: {
    label: "Namaqualand Boulder 02",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/namaqualand_boulder_02",
  },
  namaqualand_boulder_03: {
    label: "Namaqualand Boulder 03",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/namaqualand_boulder_03",
  },
  namaqualand_boulder_04: {
    label: "Namaqualand Boulder 04",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/namaqualand_boulder_04",
  },
  namaqualand_boulder_05: {
    label: "Namaqualand Boulder 05",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/namaqualand_boulder_05",
  },
  namaqualand_boulder_06: {
    label: "Namaqualand Boulder 06",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/namaqualand_boulder_06",
  },
  boulder_01: {
    label: "Boulder 01",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/boulder_01",
  },
  rock_moss_set_01: {
    label: "Rock Moss Set 01",
    credit: "Poly Haven · CC0",
    url: "https://polyhaven.com/a/rock_moss_set_01",
  },
};

const BASE = "/models/scans";
const ASSET_ORDER: ScanId[] = [
  "namaqualand_cliff_01",
  "namaqualand_cliff_02",
  "rock_moss_set_02",
  "namaqualand_boulder_02",
  "namaqualand_boulder_03",
  "namaqualand_boulder_04",
  "namaqualand_boulder_05",
  "namaqualand_boulder_06",
  "namaqualand_boulders_01",
  "boulder_01",
  "rock_moss_set_01",
];

/**
 * Triangle budgets for the runtime mesh. These scans are used as building
 * blocks that are drawn many times, so the raw 60k-110k meshes are decimated
 * once at load time. The hero boulder and the outcrops keep enough detail to
 * survive a close-up.
 */
const TRIANGLE_BUDGET: Partial<Record<ScanId, number>> = {
  rock_moss_set_02: 15000,
  namaqualand_boulders_01: 12000,
  namaqualand_cliff_01: 16000,
  namaqualand_cliff_02: 14000,
  namaqualand_boulder_02: 13000,
  namaqualand_boulder_03: 13000,
  namaqualand_boulder_04: 13000,
  namaqualand_boulder_05: 13000,
  namaqualand_boulder_06: 13000,
  boulder_01: 13000,
  rock_moss_set_01: 12000,
};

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

function tuneTexture(texture: THREE.Texture | null, srgb: boolean) {
  if (!texture) return null;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  texture.anisotropy = Math.min(8, texture.anisotropy || 8);
  texture.needsUpdate = true;
  return texture;
}

function materialMaps(mesh: THREE.Mesh) {
  const material = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
  return {
    albedo: tuneTexture(material.map ?? null, true),
    normal: tuneTexture(material.normalMap ?? null, false),
    arm: tuneTexture(material.roughnessMap ?? material.metalnessMap ?? null, false),
  };
}

export async function loadScanKit(
  onProgress?: (done: number, total: number, id: ScanId) => void,
  subset?: ScanId[],
  fast = false
) {
  const loader = new GLTFLoader();
  let done = 0;
  const assets = new Map<ScanId, ScanSource>();
  const textureIds = new Set<string>();
  let totalTriangles = 0;
  let totalVertices = 0;

  const order = subset ? ASSET_ORDER.filter((id) => subset.includes(id)) : ASSET_ORDER;

  // Load the requested subset in parallel. The decimation is one clustering pass
  // per scan (`fast`), which keeps the main-thread block short enough that the
  // loading text keeps painting.
  await Promise.all(
    order.map(async (id) => {
      const gltf = await loader.loadAsync(`${BASE}/${id}/${id}_1k.gltf`);
      const meshes: ScanMesh[] = [];
      const bounds = new THREE.Box3();
      gltf.scene.updateMatrixWorld(true);

      gltf.scene.traverse((object) => {
        const mesh = object as THREE.Mesh;
        if (!mesh.isMesh) return;
        const raw = mesh.geometry.clone();
        raw.applyMatrix4(mesh.matrixWorld);
        raw.deleteAttribute("color");
        raw.computeBoundingBox();
        raw.computeBoundingSphere();
        const budget = TRIANGLE_BUDGET[id];
        const geometry = budget ? decimateToBudget(raw, budget, fast) : raw;
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        // Coarse LOD: decimate the already-decimated mesh so this is cheap.
        const lowBudget = Math.max(1500, Math.round((budget ?? 12000) * 0.32));
        const geometryLow = decimateToBudget(geometry, lowBudget, fast);
        const coarseBudget = Math.max(420, Math.round((budget ?? 12000) * 0.045));
        const coarse = decimateToBudget(geometryLow, coarseBudget, fast);
        // Weld and re-average the normals on the distant copy. A 700-triangle
        // block still has 100 m facets, but smooth shading rounds them off so the
        // flank reads as weathered rock instead of a pile of prisms.
        const geometryCoarse = (() => {
          const welded = mergeVertices(coarse.clone(), 1e-3);
          welded.computeVertexNormals();
          return welded;
        })();
        bounds.union(geometry.boundingBox!);
        const maps = materialMaps(mesh);
        for (const tex of [maps.albedo, maps.normal, maps.arm]) {
          if (tex) textureIds.add(tex.uuid);
        }
        const index = geometry.getIndex();
        const vertices = geometry.getAttribute("position").count;
        const triangles = (index ? index.count : vertices) / 3;
        meshes.push({
          geometry,
          geometryRaw: geometry === raw ? undefined : raw,
          geometryLow: geometryLow === geometry ? undefined : geometryLow,
          geometryCoarse: geometryCoarse === geometryLow ? undefined : geometryCoarse,
          ...maps,
          area: geometryArea(geometry),
          triangles,
          vertices,
        });
      });

      let triangles = 0;
      let vertices = 0;
      for (const mesh of meshes) {
        triangles += mesh.triangles;
        vertices += mesh.vertices;
      }
      assets.set(id, {
        id,
        name: SCAN_META[id].label,
        meshes,
        bounds,
        triangles,
        vertices,
      });
      totalTriangles += triangles;
      totalVertices += vertices;
      done++;
      onProgress?.(done, order.length, id);
    })
  );

  return {
    assets,
    triangles: totalTriangles,
    vertices: totalVertices,
    textureCount: textureIds.size,
  } as ScanKit;
}

/**
 * Read the scan's baked ambient occlusion (the red channel of Poly Haven's ARM
 * map) back into a CPU sampler. The moss detector and the shader therefore use
 * the exact same crevice signal.
 */
export class AOSampler {
  private data: Uint8ClampedArray;
  private width: number;
  private height: number;

  constructor(private texture: THREE.Texture, resolution = 512) {
    const image = texture.image as CanvasImageSource & { width?: number; height?: number };
    const w = image?.width ?? resolution;
    const h = image?.height ?? resolution;
    this.width = Math.min(resolution, w);
    this.height = Math.min(resolution, h);
    const canvas = document.createElement("canvas");
    canvas.width = this.width;
    canvas.height = this.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(image, 0, 0, this.width, this.height);
    this.data = ctx.getImageData(0, 0, this.width, this.height).data;
  }

  sample(u: number, v: number) {
    const x = u - Math.floor(u);
    const y = v - Math.floor(v);
    const fx = x * (this.width - 1);
    const fy = Math.min(this.height - 1, Math.max(0, y * (this.height - 1)));
    const i0 = Math.floor(fx);
    const j0 = Math.floor(fy);
    const i1 = Math.min(this.width - 1, i0 + 1);
    const j1 = Math.min(this.height - 1, j0 + 1);
    const tx = fx - i0;
    const ty = fy - j0;
    const at = (i: number, j: number) => this.data[(j * this.width + i) * 4] / 255;
    const a = at(i0, j0) * (1 - tx) + at(i1, j0) * tx;
    const b = at(i0, j1) * (1 - tx) + at(i1, j1) * tx;
    return a * (1 - ty) + b * ty;
  }
}

const aoCache = new Map<string, AOSampler>();
export function aoSamplerFor(mesh: ScanMesh) {
  if (!mesh.arm) return null;
  let sampler = aoCache.get(mesh.arm.uuid);
  if (!sampler) {
    sampler = new AOSampler(mesh.arm);
    aoCache.set(mesh.arm.uuid, sampler);
  }
  return sampler;
}
