#!/usr/bin/env node
/**
 * Download a Poly Haven CC0 model as glTF and normalise it for the runtime.
 *
 *   node scripts/fetch-scan.mjs namaqualand_boulder_03
 *
 * Writes public/models/scans/<id>/ with the glTF, its .bin and every texture
 * flattened next to the glTF, rewriting image URIs to plain basenames. That
 * keeps the runtime loader free of "Couldn't load texture textures/..." errors.
 */
import { mkdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { resolve, dirname, basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_ROOT = resolve(ROOT, "public/models/scans");

const ids = process.argv.slice(2);
if (!ids.length) {
  console.error("usage: node scripts/fetch-scan.mjs <asset-id> [...]");
  process.exit(2);
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

async function download(url, dest) {
  if (existsSync(dest) && statSync(dest).size > 0) return;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, buf);
}

for (const id of ids) {
  const files = await getJson(`https://api.polyhaven.com/files/${id}`);
  const gltfEntry = files?.gltf?.["1k"]?.gltf;
  if (!gltfEntry) {
    console.warn(`[skip] ${id}: no 1k glTF`);
    continue;
  }
  const dir = join(OUT_ROOT, id);
  mkdirSync(dir, { recursive: true });

  // glTF itself plus every include (bin + textures), flattened next to the glTF.
  await download(gltfEntry.url, join(dir, basename(gltfEntry.url)));
  for (const [rel, meta] of Object.entries(gltfEntry.include ?? {})) {
    await download(meta.url, join(dir, basename(rel)));
  }

  // Rewrite the relative texture / buffer URIs to the flattened names.
  const gltfPath = join(dir, basename(gltfEntry.url));
  const doc = JSON.parse(await (await import("node:fs/promises")).readFile(gltfPath, "utf8"));
  for (const image of doc.images ?? []) {
    if (image.uri && !image.uri.startsWith("data:")) image.uri = basename(image.uri);
  }
  for (const buffer of doc.buffers ?? []) {
    if (buffer.uri && !buffer.uri.startsWith("data:")) buffer.uri = basename(buffer.uri);
  }
  writeFileSync(gltfPath, JSON.stringify(doc));

  const triangles = (doc.meshes ?? []).reduce((sum, mesh) => {
    return (
      sum +
      (mesh.primitives ?? []).reduce((s, prim) => {
        const accessor = doc.accessors?.[prim.indices];
        return s + (accessor ? accessor.count / 3 : 0);
      }, 0)
    );
  }, 0);
  console.log(`[ok] ${id}: ${Math.round(triangles).toLocaleString()} tris -> ${dir}`);
}
