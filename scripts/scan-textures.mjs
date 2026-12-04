import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";

/**
 * Swap the texture resolution of an already-downloaded scan.
 *
 *   node scripts/scan-textures.mjs namaqualand_cliff_01 2k
 *
 * Downloads the 2K/4K maps next to the glTF and rewrites the image URIs, so the
 * big cliff blocks keep a readable texel density when they are scaled up.
 */
const [id, res = "2k"] = process.argv.slice(2);
if (!id) {
  console.error("usage: node scripts/scan-textures.mjs <asset-id> [1k|2k|4k]");
  process.exit(2);
}

const dir = `public/models/scans/${id}`;
const gltfPath = `${dir}/${id}_1k.gltf`;
const doc = JSON.parse(readFileSync(gltfPath, "utf8"));

const files = await (await fetch(`https://api.polyhaven.com/files/${id}`)).json();

for (const image of doc.images ?? []) {
  const name = String(image.name ?? "");
  const kind = /nor/.test(name) ? "nor_gl" : /rough|arm/.test(name) ? "arm" : "diff";
  const entry = files?.[kind === "diff" ? "Diffuse" : kind === "nor_gl" ? "nor_gl" : "arm"]?.[res]?.jpg;
  if (!entry) {
    console.warn(`[skip] ${id} ${kind} ${res}`);
    continue;
  }
  const fileName = `${id}_${kind}_${res}.jpg`;
  const dest = `${dir}/${fileName}`;
  if (!existsSync(dest) || statSync(dest).size === 0) {
    const buf = Buffer.from(await (await fetch(entry.url)).arrayBuffer());
    writeFileSync(dest, buf);
  }
  image.uri = fileName;
  console.log(`[ok] ${id} ${kind} -> ${fileName}`);
}

writeFileSync(gltfPath, JSON.stringify(doc));
