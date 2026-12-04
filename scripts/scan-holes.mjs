import { readFileSync } from "node:fs";

/**
 * Count boundary edges twice: once with the raw index buffer, and once after
 * welding vertices that share the same position. The second number tells us
 * whether the scan is geometrically watertight (0 = no visible cracks) or
 * whether it really has holes.
 */
const ids = process.argv.slice(2);

for (const id of ids) {
  const dir = `public/models/scans/${id}`;
  const gltf = JSON.parse(readFileSync(`${dir}/${id}_1k.gltf`, "utf8"));
  const bin = readFileSync(`${dir}/${gltf.buffers[0].uri}`);
  const ab = bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength);

  let tris = 0;
  let rawBoundary = 0;
  let weldedBoundary = 0;

  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const posAcc = gltf.accessors[prim.attributes.POSITION];
      const posView = gltf.bufferViews[posAcc.bufferView];
      const posOffset = (posView.byteOffset ?? 0) + (posAcc.byteOffset ?? 0);
      const positions = new Float32Array(ab, posOffset, posAcc.count * 3);

      // Weld by quantised position.
      const map = new Map();
      const remap = new Int32Array(posAcc.count);
      for (let i = 0; i < posAcc.count; i++) {
        const x = Math.round(positions[i * 3] * 1e4);
        const y = Math.round(positions[i * 3 + 1] * 1e4);
        const z = Math.round(positions[i * 3 + 2] * 1e4);
        const k = `${x},${y},${z}`;
        let v = map.get(k);
        if (v === undefined) {
          v = map.size;
          map.set(k, v);
        }
        remap[i] = v;
      }

      const idxAcc = gltf.accessors[prim.indices];
      const idxView = gltf.bufferViews[idxAcc.bufferView];
      const idxOffset = (idxView.byteOffset ?? 0) + (idxAcc.byteOffset ?? 0);
      const ArrayType = idxAcc.componentType === 5125 ? Uint32Array : Uint16Array;
      const idx = new ArrayType(ab, idxOffset, idxAcc.count);
      tris += idx.length / 3;

      const countEdges = (useWeld) => {
        const counts = new Map();
        const V = useWeld ? map.size : posAcc.count;
        const key = (a, b) => (a < b ? a * V + b : b * V + a);
        for (let i = 0; i < idx.length; i += 3) {
          const a = useWeld ? remap[idx[i]] : idx[i];
          const b = useWeld ? remap[idx[i + 1]] : idx[i + 1];
          const c = useWeld ? remap[idx[i + 2]] : idx[i + 2];
          if (a === b || b === c || a === c) continue;
          for (const [u, v] of [[a, b], [b, c], [c, a]]) {
            const k = key(u, v);
            counts.set(k, (counts.get(k) ?? 0) + 1);
          }
        }
        let boundary = 0;
        for (const v of counts.values()) if (v === 1) boundary++;
        return boundary;
      };

      rawBoundary += countEdges(false);
      weldedBoundary += countEdges(true);
    }
  }

  console.log(
    id.padEnd(24),
    `tris ${Math.round(tris)}`.padEnd(14),
    `boundary(raw) ${rawBoundary}`.padEnd(22),
    `boundary(welded) ${weldedBoundary}`
  );
}
