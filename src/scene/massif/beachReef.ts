import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { mulberry32 } from "../../massif/noise";
import { loadScanKit, type ScanId, type ScanMesh } from "../../massif/scans";
import { createScanMaterial, shareScanUniforms, type ScanMaterialUniforms } from "../../massif/scanMaterial";

/**
 * Reynisdrangar, rebuilt from the scanned-rock kit.
 *
 * The old reef was `beach/Rocks.ts`: four solids of revolution with a banded
 * shader. At 300-500 m that reads as dark cut-out cones, not basalt. This module
 * uses the SAME CC0 photogrammetry scans as the mountain, so the stacks carry
 * real fractures and UV detail.
 *
 * Only the CLOSED boulder scans are used. The cliff scans are slab-like sheets
 * (depth is 45-53% of length); stood on end they expose a huge flat cut face and
 * read as a paper cut-out. The boulders are solid volumes in every direction, so
 * the stacks are built by packing them densely and letting them interpenetrate.
 * The result is a craggy, volumetric mass instead of overlapping planes.
 *
 * Reference: Reynisdrangar at Reynisfjara, south Iceland (63.3993 N, 19.0319 W).
 * The named formations are Landdrangur, Langsamur (66 m, tallest),
 * Skessudrangur, Steðji and the two small needles beside them. The group sits at
 * the same scene coordinates as before (x = 0.32..0.48 km, z = 0.75..0.86 km),
 * roughly 300-470 m off the waterline at z = 0.8 km.
 *
 * Units: authored in metres, the group is scaled by 0.001 exactly like the
 * scanned massif, and the scan shader divides by `uWorldScale` so it keeps
 * working in metres. Shared atmosphere uniforms make the fog/sun match the sand
 * and water; `hostGrade` applies the beach's own ACES + sRGB curve.
 */

const WORLD_SCALE = 0.001;
const SEA_FLOOR_M = -16;

interface StackSpec {
  name: string;
  xKm: number;
  zKm: number;
  /** Crest height above sea level, metres. */
  height: number;
  /** Rough footprint radius at the waterline, metres. */
  radius: number;
  /** Y rotation applied to the whole cluster, radians. */
  yaw: number;
}

/**
 * The four named stacks plus two small needles. The numbers follow the real
 * group: a broad 42 m wedge closest to land, the 66 m Langsamur, a 30 m needle,
 * and Steðji, the 9 m stump tucked inshore. Heights are above the waterline; the
 * boulder piles continue 16 m down so the sea hides the join.
 */
const STACKS: StackSpec[] = [
  { name: "landdrangur", xKm: 0.318, zKm: 0.792, height: 42, radius: 16, yaw: 0.42 },
  { name: "langsamur", xKm: 0.402, zKm: 0.774, height: 66, radius: 21, yaw: 2.24 },
  { name: "skessudrangur", xKm: 0.478, zKm: 0.746, height: 30, radius: 10, yaw: 4.03 },
  { name: "stedji", xKm: 0.352, zKm: 0.856, height: 9, radius: 7, yaw: 1.17 },
  { name: "haidrangur", xKm: 0.441, zKm: 0.812, height: 18, radius: 6, yaw: 5.1 },
  { name: "mjoidrangur", xKm: 0.369, zKm: 0.833, height: 13, radius: 5, yaw: 3.55 },
];

/**
 * Solid, closed photogrammetry scans only. Every one of these is a volumetric
 * boulder (depth is 35-92% of its size), so no orientation can expose a sheet.
 */
const ROCK_ASSETS: ScanId[] = [
  "namaqualand_boulder_03",
  "namaqualand_boulder_04",
  "rock_moss_set_01",
  "rock_moss_set_02",
  "boulder_01",
  "namaqualand_boulder_05",
];

/** The two chunkiest closed scans carry the hidden inner column. */
const CORE_ASSETS: ScanId[] = ["namaqualand_boulder_03", "rock_moss_set_01"];

function loadTexture(renderer: THREE.WebGLRenderer | null, path: string, srgb: boolean) {
  return new Promise<THREE.Texture>((resolve, reject) => {
    new THREE.TextureLoader().load(
      path,
      (texture) => {
        texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
        texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        texture.anisotropy = renderer
          ? Math.min(8, renderer.capabilities.getMaxAnisotropy())
          : 8;
        resolve(texture);
      },
      undefined,
      (error) => reject(new Error(`failed to load texture ${path}: ${(error as Event)?.type ?? error}`))
    );
  });
}

interface PlacedCluster {
  mesh: THREE.Mesh;
  /** Distance anchor in km, for LOD. */
  center: THREE.Vector3;
  high: THREE.BufferGeometry;
  low: THREE.BufferGeometry;
}

export class Reef extends THREE.Group {
  /** Resolves when the scan kit and every material are ready. */
  readonly ready: Promise<void>;

  private readonly materials: THREE.ShaderMaterial[] = [];
  private readonly geometries = new Set<THREE.BufferGeometry>();
  private readonly clusters: PlacedCluster[] = [];
  private readonly shared: ScanMaterialUniforms;
  private lichen: THREE.Texture;
  private readonly renderer: THREE.WebGLRenderer | null;
  private readonly textures = new Set<THREE.Texture>();
  private lodFrame = 0;
  private disposed = false;

  constructor(
    renderer: THREE.WebGLRenderer | null,
    atmoUniforms: Record<string, THREE.IUniform>
  ) {
    super();
    this.name = "reynisdrangar-reef";
    this.renderer = renderer;
    this.scale.setScalar(WORLD_SCALE);

    // A 1x1 warm grey is only a placeholder for the first frame; `ready` swaps
    // the real lichen albedo in before the reef is used.
    const placeholder = new THREE.DataTexture(new Uint8Array([120, 118, 108, 255]), 1, 1, THREE.RGBAFormat);
    placeholder.colorSpace = THREE.SRGBColorSpace;
    placeholder.needsUpdate = true;
    this.lichen = placeholder;

    // Same light wiring as the massif. `uCamPos`, sun and exposure are written
    // every frame; the atmosphere uniforms are the beach's own objects, so fog
    // and ambient cannot drift from the sand.
    const light = {
      ...atmoUniforms,
      uSunDir: { value: new THREE.Vector3(-0.74, 0.42, 0.53).normalize() },
      uSunColor: { value: new THREE.Color("#fff0da") },
      uSunIntensity: { value: 2.6 },
      // Deliberately dark: the shared rock shader adds this a second time as a
      // camera-facing fill, and at sea level that extra sky light turned the
      // black basalt into pale ice. The beach's own atmoAmbient still lights it.
      uAmbientColor: { value: new THREE.Color("#333d44") },
      uFogColor: { value: new THREE.Color("#b9c3bf") },
      uHeightFog: { value: 0 },
      uCamPos: { value: new THREE.Vector3() },
      uExposure: { value: 1 },
    };

    this.shared = shareScanUniforms(light, {
      // Bare basalt with a little lichen on the sheltered faces. Moss is all but
      // off: these stacks stand in salt spray, not in a meadow.
      uMossCoverage: { value: 0.04 },
      uMossTint: { value: new THREE.Color("#2f3928") },
      uMossDryTint: { value: new THREE.Color("#3b3c2e") },
      uMossDebug: { value: 0 },
      uSnowLine: { value: 9999 },
      uSnowAmount: { value: 0 },
      uScanBrightness: { value: 0.95 },
      uScanDetail: { value: 1.0 },
      uLichen: { value: 0.30 },
      uNorthDir: { value: new THREE.Vector2(-0.55, 0.83).normalize() },
      uTime: { value: 0 },
      // The scan material's own tiling is unused here (no HOST_DETAIL layer),
      // but the shared record keeps every mountain material on one contract.
      uRockScale: { value: 0.075 },
      uRockScale2: { value: 0.2 },
      uLichenScale: { value: 0.62 },
      uMossScale: { value: 0.42 },
      uLichenAlbedo: { value: placeholder },
      uWorldScale: { value: WORLD_SCALE },
      uAmbientGain: { value: 0.78 },
      uFogGain: { value: 1 },
    });

    this.ready = this.build();
  }

  private async build() {
    try {
      const lichen = await loadTexture(this.renderer, "/textures/rock/lichen/diff_1k.jpg", true);
      if (this.disposed) {
        lichen.dispose();
        return;
      }
      this.shared.uLichenAlbedo.value = lichen;
      this.lichen.dispose();
      this.lichen = lichen;
    } catch (error) {
      console.warn("[reef] lichen map missing, keeping flat lichen tint", error);
    }

    const scans = await loadScanKit(undefined, ROCK_ASSETS, true);
    if (this.disposed) return;
    for (const source of scans.assets.values()) {
      for (const scanMesh of source.meshes) {
        for (const texture of [scanMesh.albedo, scanMesh.normal, scanMesh.arm]) {
          if (texture) this.textures.add(texture);
        }
      }
    }

    const rand = mulberry32(66271);
    const materials = new Map<string, THREE.ShaderMaterial>();

    const materialFor = (assetId: ScanId, scanMesh: ScanMesh) => {
      const key = `${assetId}#${scanMesh.albedo?.uuid ?? "fallback"}`;
      const cached = materials.get(key);
      if (cached) return cached;
      const material = createScanMaterial(this.shared, {
        albedo: scanMesh.albedo,
        normal: scanMesh.normal,
        arm: scanMesh.arm,
        tint: new THREE.Color(
          0.78 + rand() * 0.12,
          0.80 + rand() * 0.11,
          0.82 + rand() * 0.10
        ),
        normalStrength: 0.86,
        brightness: 0.94,
        mossBias: 0.4,
        uvScale: 1.0,
        linearOutput: true,
        hostGrade: true,
        hostAtmo: true,
          });
      this.materials.push(material);
      materials.set(key, material);
      return material;
    };

    for (const stack of STACKS) {
      const x = stack.xKm * 1000;
      const z = stack.zKm * 1000;
      const span = stack.height - SEA_FLOOR_M;
      const layers = Math.max(5, Math.round(span / Math.max(3.0, stack.radius * 0.30)));

      const highBatches = new Map<string, THREE.BufferGeometry[]>();
      const lowBatches = new Map<string, THREE.BufferGeometry[]>();
      const push = (map: Map<string, THREE.BufferGeometry[]>, key: string, geo: THREE.BufferGeometry) => {
        const list = map.get(key);
        if (list) list.push(geo);
        else map.set(key, [geo]);
      };

      const place = (
        box: THREE.Box3,
        target: THREE.Vector3,
        quaternion: THREE.Quaternion,
        desiredWidth: number,
        desiredHeight: number
      ) => {
        // Uniform horizontal scale, then a WORLD-space Y stretch: scaling in the
        // boulder's local axes mixes all three after rotation and leaves gaps.
        // This gives an exact width AND height, so successive layers overlap.
        const rotation = new THREE.Matrix4().makeRotationFromQuaternion(quaternion);
        const rotated = box.clone().applyMatrix4(rotation);
        const rotSize = rotated.getSize(new THREE.Vector3());
        const s = desiredWidth / Math.max(rotSize.x, rotSize.z, 1e-4);
        const yStretch = THREE.MathUtils.clamp(
          desiredHeight / Math.max(rotSize.y * s, 1e-4),
          0.55,
          6
        );
        const matrix = new THREE.Matrix4()
          .makeTranslation(target.x, target.y, target.z)
          .multiply(new THREE.Matrix4().makeScale(1, yStretch, 1))
          .multiply(rotation)
          .multiply(new THREE.Matrix4().makeScale(s, s, s));
        // Scans have an arbitrary pivot: centre the transformed box, not the mesh
        // origin, on the intended point.
        const moved = box.clone().applyMatrix4(matrix);
        const delta = target.clone().sub(moved.getCenter(new THREE.Vector3()));
        matrix.premultiply(new THREE.Matrix4().makeTranslation(delta.x, delta.y, delta.z));
        return matrix;
      };

      const addBoulder = (
        assetId: ScanId,
        target: THREE.Vector3,
        quaternion: THREE.Quaternion,
        desiredWidth: number,
        desiredHeight: number
      ) => {
        const source = scans.assets.get(assetId);
        if (!source || source.meshes.length === 0) return;
        const scanMesh = source.meshes[0];
        // The reef is a background formation (300-500 m), so its "high" LOD is
        // the already-decimated scan; the coarse copy is only for flights away
        // from the coast. This keeps the whole group under a million triangles.
        const geo = scanMesh.geometryLow ?? scanMesh.geometry;
        if (!geo.boundingBox) geo.computeBoundingBox();
        const matrix = place(geo.boundingBox!, target, quaternion, desiredWidth, desiredHeight);
        push(highBatches, assetId, geo.clone().applyMatrix4(matrix));
        const lowGeo = scanMesh.geometryCoarse ?? geo;
        if (!lowGeo.boundingBox) lowGeo.computeBoundingBox();
        push(lowBatches, assetId, lowGeo.clone().applyMatrix4(matrix));
      };

      // ---------------------------------------------------------- stone core
      // Three heavily overlapping solid blocks form one continuous tapered
      // column. Even where the outer boulders leave a hole, the core is there:
      // no sky can show through. Three (not five) keeps the joins buried.
      const coreT = [0.25, 0.5, 0.75];
      for (let i = 0; i < coreT.length; i++) {
        const t = coreT[i];
        const assetId = CORE_ASSETS[i % CORE_ASSETS.length];
        const target = new THREE.Vector3(
          x + (rand() - 0.5) * stack.radius * 0.18,
          SEA_FLOOR_M + t * span,
          z + (rand() - 0.5) * stack.radius * 0.18
        );
        const quaternion = new THREE.Quaternion().setFromEuler(
          new THREE.Euler((rand() - 0.5) * 0.3, rand() * Math.PI * 2, (rand() - 0.5) * 0.3, "YXZ")
        );
        addBoulder(
          assetId,
          target,
          quaternion,
          stack.radius * (1.55 - 0.55 * t),
          span * 0.52
        );
      }

      // ------------------------------------------------------- the outer crag
      // Boulder sizes overlap by roughly 2 layers, so the visible surface is one
      // continuous rock mass rather than a pile of separate stones.
      for (let layer = 0; layer < layers; layer++) {
        const t = (layer + 0.5) / layers;
        const layerTop = SEA_FLOOR_M + t * span;
        const layerH = span / layers;
        // Taper towards the crest, but keep the base broad enough to take waves.
        const ring = stack.radius * (1 - 0.50 * t) * 0.62;
        const perLayer = t < 0.72 ? 3 : 2;

        for (let k = 0; k < perLayer; k++) {
          const assetId = ROCK_ASSETS[(layer * 3 + k + Math.floor(stack.yaw * 10)) % ROCK_ASSETS.length];

          const angle = stack.yaw + rand() * Math.PI * 2 + layer * 2.39996;
          const dist = ring * (0.10 + 0.90 * Math.sqrt(rand()));
          const target = new THREE.Vector3(
            x + Math.cos(angle) * dist,
            layerTop + (rand() - 0.5) * layerH * 0.5,
            z + Math.sin(angle) * dist
          );

          // Boulder scans are already upright; keep the pile's bedding roughly
          // horizontal with a modest tilt, and spin each block on Y.
          const quaternion = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(
              (rand() - 0.5) * 0.42,
              rand() * Math.PI * 2,
              (rand() - 0.5) * 0.42,
              "YXZ"
            )
          );

          // Twice as tall as the layer spacing: embedded into the layer above
          // and the one below, so there is no seam or hole at this radius.
          addBoulder(
            assetId,
            target,
            quaternion,
            layerH * (0.95 + rand() * 0.55) * (1 - 0.14 * t),
            layerH * (2.2 + rand() * 0.85) * (1 - 0.20 * t)
          );
        }
      }

      // ---------------------------------------------------------- jagged crest
      // Solid caps close the top of the core, and two narrow spires break the
      // silhouette so the stack ends in basalt teeth instead of a round knob.
      const capCount = stack.height > 20 ? 3 : 2;
      for (let i = 0; i < capCount; i++) {
        const assetId = ROCK_ASSETS[(i + 3 + Math.floor(stack.yaw * 10)) % ROCK_ASSETS.length];
        const height = span * (0.15 - i * 0.035);
        const width = stack.radius * (i === 0 ? 0.62 : 0.38 - i * 0.05);
        const angle = stack.yaw + i * 2.2 + rand() * 0.8;
        const dist = i === 0 ? 0 : stack.radius * (0.22 + rand() * 0.2);
        const target = new THREE.Vector3(
          x + Math.cos(angle) * dist,
          stack.height - height * (i === 0 ? 0.45 : 0.32),
          z + Math.sin(angle) * dist
        );
        const quaternion = new THREE.Quaternion().setFromEuler(
          new THREE.Euler((rand() - 0.5) * 0.3, rand() * Math.PI * 2, (rand() - 0.5) * 0.3, "YXZ")
        );
        addBoulder(assetId, target, quaternion, width, height);
      }

      // ------------------------------------------------------- boulder apron
      // Broken blocks at the waterline. They are solid too, and most of each one
      // is below the opaque sea, so only the clean above-water caps show.
      const apronCount = stack.height > 20 ? 15 : 8;
      for (let i = 0; i < apronCount; i++) {
        const assetId = ROCK_ASSETS[(i + Math.floor(stack.yaw * 10)) % ROCK_ASSETS.length];

        const targetSize = 2.2 + Math.pow(rand(), 1.6) * (stack.height > 20 ? 5.5 : 3.0);
        const angle = rand() * Math.PI * 2;
        const radius = stack.radius * (0.95 + rand() * 1.45);
        const quaternion = new THREE.Quaternion().setFromEuler(
          new THREE.Euler(
            (rand() - 0.5) * 0.7,
            rand() * Math.PI * 2,
            (rand() - 0.5) * 0.7,
            "YXZ"
          )
        );
        const target = new THREE.Vector3(
          x + Math.cos(angle) * radius,
          -targetSize * (0.25 + rand() * 0.35) + rand() * 1.2,
          z + Math.sin(angle) * radius
        );
        addBoulder(assetId, target, quaternion, targetSize, targetSize * (0.7 + rand() * 0.45));
      }

      // --------------------------------------------------- merge + draw calls
      // Per asset, so every batch keeps one albedo/normal/ARM set and the stack
      // costs at most six draws per LOD instead of eighty.
      const centerKm = new THREE.Vector3((x + 0) * WORLD_SCALE, (stack.height * 0.5) * WORLD_SCALE, z * WORLD_SCALE);
      for (const [assetId, list] of highBatches) {
        if (list.length === 0) continue;
        const high = mergeGeometries(list, false);
        for (const geometry of list) geometry.dispose();
        if (!high) continue;
        high.computeBoundingSphere();

        const lowList = lowBatches.get(assetId) ?? [];
        let low = high;
        if (lowList.length > 0) {
          const mergedLow = mergeGeometries(lowList, false);
          for (const geometry of lowList) geometry.dispose();
          if (mergedLow) {
            mergedLow.computeBoundingSphere();
            low = mergedLow;
            this.geometries.add(low);
          }
        }

        const source = scans.assets.get(assetId as ScanId);
        if (!source) continue;
        this.geometries.add(high);
        const mesh = new THREE.Mesh(high, materialFor(assetId as ScanId, source.meshes[0]));
        mesh.name = `reef-${stack.name}-${assetId}`;
        mesh.frustumCulled = true;
        this.add(mesh);
        this.clusters.push({ mesh, center: centerKm, high, low });
      }
    }
  }

  /** Camera-only uniforms. Called with the real eye during the mirror pass. */
  updateCamera(camera: THREE.Camera) {
    const u = this.shared;
    u.uCamPos.value.copy(camera.position).multiplyScalar(1 / WORLD_SCALE);
  }

  update(
    camera: THREE.Camera,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    exposure: number,
    time: number
  ) {
    const u = this.shared;
    u.uSunDir.value.copy(sunDir);
    u.uSunColor.value.copy(sunColor);
    u.uSunIntensity.value = sunIntensity;
    u.uExposure.value = exposure;
    u.uTime.value = time;
    this.updateCamera(camera);

    // Distance LOD, throttled: the reef is static. The mid-detail copy covers
    // the whole beach view (300-500 m); only a flight far offshore drops to the
    // coarse copy, where a stack is a handful of pixels.
    if ((this.lodFrame++ & 15) !== 0) return;
    const cam = camera.position;
    for (const cluster of this.clusters) {
      const want = cam.distanceTo(cluster.center) < 0.75 ? cluster.high : cluster.low;
      if (cluster.mesh.geometry !== want) cluster.mesh.geometry = want;
    }
  }

  dispose() {
    this.disposed = true;
    for (const geometry of this.geometries) geometry.dispose();
    for (const material of this.materials) material.dispose();
    for (const texture of this.textures) texture.dispose();
    this.lichen.dispose();
  }
}
