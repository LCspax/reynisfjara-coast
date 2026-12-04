import { readFileSync } from "node:fs";

const ids = process.argv.slice(2);
for (const id of ids) {
  const p = `public/models/scans/${id}/${id}_1k.gltf`;
  let d;
  try {
    d = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    console.log(id.padEnd(24), "missing");
    continue;
  }
  let tris = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const mesh of d.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const a = d.accessors[prim.attributes.POSITION];
      const idx = d.accessors[prim.indices];
      tris += (idx ? idx.count : a.count) / 3;
      for (let i = 0; i < 3; i++) {
        min[i] = Math.min(min[i], a.min[i]);
        max[i] = Math.max(max[i], a.max[i]);
      }
    }
  }
  const dims = max.map((v, i) => v - min[i]);
  const sorted = [...dims].sort((a, b) => b - a);
  console.log(
    id.padEnd(24),
    `tris ${Math.round(tris).toString().padStart(8)}`,
    `dims ${dims.map((v) => v.toFixed(1)).join(" x ").padEnd(22)}`,
    `depth ${(sorted[2] / sorted[1]).toFixed(2)}`
  );
}
