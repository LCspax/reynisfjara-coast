import * as THREE from "three";

/**
 * Fast vertex-clustering decimation for photogrammetry scans.
 *
 * Poly Haven ships cliffs at 0.5-1.3M triangles, which is fine for a single
 * hero asset but fatal when the same mesh is drawn dozens of times to build a
 * mountain. Clustering merges vertices inside a world-space cell and rebuilds
 * the index, which keeps the silhouette and the scan detail but drops the
 * triangle count by an order of magnitude in a few milliseconds.
 *
 * Positions and normals are averaged inside a cell; the UV of the first vertex
 * in the cell is kept so texture islands never bleed into each other.
 */

function triangleArea(geometry: THREE.BufferGeometry) {
  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  const index = geometry.getIndex();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cross = new THREE.Vector3();
  let area = 0;
  const count = index ? index.count : pos.count;
  for (let i = 0; i < count; i += 3) {
    a.fromBufferAttribute(pos, index ? index.getX(i) : i);
    b.fromBufferAttribute(pos, index ? index.getX(i + 1) : i + 1);
    c.fromBufferAttribute(pos, index ? index.getX(i + 2) : i + 2);
    cross.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a));
    area += cross.length() * 0.5;
  }
  return area;
}

interface Cluster {
  nx: number;
  ny: number;
  nz: number;
  u: number;
  v: number;
}

function clusterOnce(geometry: THREE.BufferGeometry, cell: number) {
  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  const nrm = geometry.getAttribute("normal") as THREE.BufferAttribute | undefined;
  const uv = geometry.getAttribute("uv") as THREE.BufferAttribute | undefined;
  const index = geometry.getIndex();
  const vertexCount = pos.count;
  const inv = 1 / Math.max(cell, 1e-5);

  geometry.computeBoundingBox();
  const min = geometry.boundingBox!.min;

  const cells = new Map<number, Cluster>();
  // Position-only clusters. The output position comes from these, not from the
  // UV-bucketed cluster, so the two sides of a UV seam share the same averaged
  // point. Averaging each UV island separately would pull the two sides apart by
  // up to a cell and open a hairline crack that shows the dark terrain behind as
  // a black line. UVs and normals still come from the UV cluster.
  const posCells = new Map<number, { x: number; y: number; z: number; n: number }>();
  // Float64 keeps the packed cluster key exact; an Int32Array would wrap it and
  // silently drop most triangles.
  const lookup = new Float64Array(vertexCount);

  for (let i = 0; i < vertexCount; i++) {
    const ix = Math.min(16383, Math.max(0, Math.floor((pos.getX(i) - min.x) * inv)));
    const iy = Math.min(16383, Math.max(0, Math.floor((pos.getY(i) - min.y) * inv)));
    const iz = Math.min(16383, Math.max(0, Math.floor((pos.getZ(i) - min.z) * inv)));
    const posKey = ix + iy * 16384 + iz * 268435456;
    let pc = posCells.get(posKey);
    if (!pc) {
      pc = { x: 0, y: 0, z: 0, n: 0 };
      posCells.set(posKey, pc);
    }
    pc.x += pos.getX(i);
    pc.y += pos.getY(i);
    pc.z += pos.getZ(i);
    pc.n++;
    // The UV bucket keeps texture seams split: merging two vertices that sit on
    // opposite sides of an atlas island would stretch one triangle across the
    // whole texture and paint a black scar on the rock.
    const iu = uv ? Math.min(31, Math.max(0, Math.floor(uv.getX(i) * 32))) : 0;
    const iv = uv ? Math.min(31, Math.max(0, Math.floor(uv.getY(i) * 32))) : 0;
    const key = posKey * 1024 + (iu + iv * 32);
    let cluster = cells.get(key);
    if (!cluster) {
      cluster = {
        nx: 0,
        ny: 0,
        nz: 0,
        u: uv ? uv.getX(i) : 0,
        v: uv ? uv.getY(i) : 0,
      };
      cells.set(key, cluster);
    }
    if (nrm) {
      cluster.nx += nrm.getX(i);
      cluster.ny += nrm.getY(i);
      cluster.nz += nrm.getZ(i);
    }
    lookup[i] = key;
  }

  // Compact cluster keys into dense indices.
  const dense = new Map<number, number>();
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  for (const [key, cluster] of cells) {
    dense.set(key, positions.length / 3);
    const pc = posCells.get(Math.floor(key / 1024))!;
    const invPos = 1 / pc.n;
    positions.push(pc.x * invPos, pc.y * invPos, pc.z * invPos);
    const nl = Math.hypot(cluster.nx, cluster.ny, cluster.nz) || 1;
    normals.push(cluster.nx / nl, cluster.ny / nl, cluster.nz / nl);
    uvs.push(cluster.u, cluster.v);
  }

  const indices: number[] = [];
  const count = index ? index.count : vertexCount;
  for (let i = 0; i < count; i += 3) {
    const a = dense.get(lookup[index ? index.getX(i) : i])!;
    const b = dense.get(lookup[index ? index.getX(i + 1) : i + 1])!;
    const c = dense.get(lookup[index ? index.getX(i + 2) : i + 2])!;
    if (a === b || b === c || a === c) continue;
    indices.push(a, b, c);
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  out.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  out.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  out.setIndex(indices);
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

/**
 * Close the pinholes that vertex clustering leaves behind.
 *
 * Clustering can delete a triangle whose vertices merged, which punches a hole
 * about one cell wide and reads as a dark crack. The scan's UV seams split the
 * rim of such a hole into several disconnected chains, so the search runs on
 * position-welded ids; only small loops are capped, the scan's own open cut is
 * left alone.
 */
function fillHoles(geometry: THREE.BufferGeometry, maxLoop = 32) {
  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  const uv = geometry.getAttribute("uv") as THREE.BufferAttribute | null;
  const index = geometry.getIndex();
  if (!index) return geometry;

  const n = pos.count;
  const weld = new Map<string, number>();
  const canon = new Int32Array(n);
  const canonPos: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const k = Math.round(x * 1e4) + "," + Math.round(y * 1e4) + "," + Math.round(z * 1e4);
    let id = weld.get(k);
    if (id === undefined) {
      id = canonPos.length / 3;
      weld.set(k, id);
      canonPos.push(x, y, z);
    }
    canon[i] = id;
  }
  const V = canonPos.length / 3;
  const canonToReal = new Int32Array(V).fill(-1);
  for (let i = 0; i < n; i++) if (canonToReal[canon[i]] < 0) canonToReal[canon[i]] = i;

  const edgeKey = (a: number, b: number) => (a < b ? a * V + b : b * V + a);
  const edgeCount = new Map<number, number>();
  const edges: number[] = [];
  for (let i = 0; i < index.count; i += 3) {
    const a = canon[index.getX(i)];
    const b = canon[index.getX(i + 1)];
    const c = canon[index.getX(i + 2)];
    if (a === b || b === c || a === c) continue;
    for (const [u, v] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      const k = edgeKey(u, v);
      edgeCount.set(k, (edgeCount.get(k) ?? 0) + 1);
      edges.push(u, v);
    }
  }

  const outgoing = new Map<number, number[]>();
  for (let i = 0; i < edges.length; i += 2) {
    const u = edges[i];
    const v = edges[i + 1];
    if (edgeCount.get(edgeKey(u, v)) !== 1) continue;
    const list = outgoing.get(u);
    if (list) list.push(v);
    else outgoing.set(u, [v]);
  }
  if (outgoing.size === 0) return geometry;

  const positions = Array.from(pos.array as Float32Array);
  const uvs = uv ? Array.from(uv.array as Float32Array) : [];
  const indices = Array.from(index.array as ArrayLike<number>);
  const used = new Set<number>();

  const loops: number[][] = [];
  for (const [startVertex, targets] of outgoing) {
    for (const first of targets) {
      if (used.has(edgeKey(startVertex, first))) continue;
      const loop = [startVertex];
      let u = startVertex;
      let v = first;
      let closed = false;
      for (let guard = 0; guard <= maxLoop + 1; guard++) {
        used.add(edgeKey(u, v));
        if (v === startVertex) {
          closed = true;
          break;
        }
        loop.push(v);
        const nexts = outgoing.get(v);
        const next = nexts?.find((nx) => !used.has(edgeKey(v, nx)));
        if (next === undefined) break;
        u = v;
        v = next;
      }
      if (closed && loop.length >= 3 && loop.length <= maxLoop) loops.push(loop);
    }
  }
  if (loops.length === 0) return geometry;

  for (const loop of loops) {
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const id of loop) {
      cx += canonPos[id * 3];
      cy += canonPos[id * 3 + 1];
      cz += canonPos[id * 3 + 2];
    }
    const inv = 1 / loop.length;
    const center = positions.length / 3;
    positions.push(cx * inv, cy * inv, cz * inv);
    if (uvs.length && uv) {
      const firstReal = canonToReal[loop[0]];
      uvs.push(uv.getX(firstReal), uv.getY(firstReal));
    }

    // The rim runs a->b in the surviving triangles, so the cap runs b->a.
    for (let i = 0; i < loop.length; i++) {
      const a = canonToReal[loop[i]];
      const b = canonToReal[loop[(i + 1) % loop.length]];
      if (a < 0 || b < 0) continue;
      indices.push(b, a, center);
    }
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  if (uvs.length) out.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  out.setIndex(indices);
  out.computeVertexNormals();
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

export function decimateToBudget(geometry: THREE.BufferGeometry, targetTriangles: number, fast = false) {
  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  if (!pos) return geometry;
  const index = geometry.getIndex();
  const triangles = (index ? index.count : pos.count) / 3;
  if (triangles <= targetTriangles * 1.05) return geometry;

  geometry.computeBoundingBox();
  const size = geometry.boundingBox!.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z);

  // Surface area per triangle budget gives a first cell size. Scan meshes have
  // very uneven vertex density (dense face, sparse cut back), so the estimate
  // is only a starting point: a bracketed search then converges on the budget.
  const area = triangleArea(geometry);
  const cell0 = Math.max(Math.sqrt((2 * area) / Math.max(1, targetTriangles)), maxDim / 512);

  const triCount = (g: THREE.BufferGeometry) => (g.getIndex()?.count ?? 0) / 3;

  // Bracket the cell size, then bisect on the geometric mean. Every candidate
  // is kept only if it is closer to the budget than the previous best, so a
  // bad step can never leave a 2-triangle rock behind.
  let lo = cell0;
  let hi = cell0;
  const first = clusterOnce(geometry, cell0);
  // Background hosts can trade budget accuracy for boot time: the bracketed
  // search runs clusterOnce up to eight more times over the full raw mesh, which
  // is what froze the tab. One pass is close enough for a distant massif.
  if (fast) return fillHoles(first);
  let best = first;
  let bestTris = triCount(first);
  let bestErr = Math.abs(bestTris - targetTriangles);

  if (bestTris > targetTriangles * 1.2) {
    // Too many triangles: grow the cell until it undershoots the budget.
    for (let i = 0; i < 6; i++) {
      hi = lo * 2.2;
      const probe = clusterOnce(geometry, hi);
      const got = triCount(probe);
      probe.dispose();
      if (got < targetTriangles * 0.85) break;
      lo = hi;
    }
  } else if (bestTris < targetTriangles * 0.8) {
    // Too few: shrink the cell until it overshoots the budget.
    hi = lo;
    for (let i = 0; i < 6; i++) {
      lo = Math.max(maxDim / 4096, lo / 2.2);
      const probe = clusterOnce(geometry, lo);
      const got = triCount(probe);
      probe.dispose();
      if (got > targetTriangles * 1.2) break;
      hi = lo;
    }
    if (lo === hi) lo = Math.max(maxDim / 4096, hi / 2.2);
  } else {
    return best;
  }

  for (let pass = 0; pass < 7; pass++) {
    const mid = Math.sqrt(lo * hi);
    const candidate = clusterOnce(geometry, mid);
    const got = triCount(candidate);
    const err = Math.abs(got - targetTriangles);
    if (err < bestErr) {
      best.dispose();
      best = candidate;
      bestTris = got;
      bestErr = err;
    } else {
      candidate.dispose();
    }
    if (got > targetTriangles * 1.2) lo = mid;
    else if (got < targetTriangles * 0.8) hi = mid;
    else break;
    if (hi - lo < hi * 0.02) break;
  }

  return fillHoles(best);
}
