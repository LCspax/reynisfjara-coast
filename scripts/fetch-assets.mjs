#!/usr/bin/env node
/**
 * Fetch the CC0 assets the runtime needs.
 *
 *   npm run assets
 *
 * The repository only tracks code, documentation and credits. Meshes and
 * textures live under `public/` and are deliberately ignored by git, because a
 * source checkout should stay small. This script rebuilds that directory from
 * the original ambientCG / Poly Haven releases:
 *
 *   - 11 Poly Haven photogrammetry scans (1K glTF, textures flattened)
 *   - Poly Haven rock / soil texture maps
 *   - ambientCG ground, foam and basalt maps
 *
 * Every downloaded file is CC0. Existing files are skipped, so the script can
 * be re-run cheaply. Pass `--force` to replace everything.
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FORCE = process.argv.includes("--force");

/** Poly Haven scans actually referenced by src/massif/scans.ts. */
const SCANS = [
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
 * Poly Haven texture sets. Keys are Poly Haven's map names; values are the
 * filenames the Three.js materials expect.
 */
const POLYHAVEN_TEXTURES = [
  {
    id: "cliff_side",
    out: "public/textures/rock/cliff_side",
    maps: { Diffuse: "diff_1k.jpg", nor_gl: "nor_gl_1k.jpg", arm: "arm_1k.jpg" },
  },
  {
    id: "rock_face",
    out: "public/textures/rock/rock_face",
    maps: { Diffuse: "diff_1k.jpg", nor_gl: "nor_gl_1k.jpg", arm: "arm_1k.jpg" },
  },
  {
    id: "lichen_rock",
    out: "public/textures/rock/lichen",
    maps: { Diffuse: "diff_1k.jpg", nor_gl: "nor_gl_1k.jpg" },
  },
  {
    id: "farm_soil",
    out: "public/textures/pbr/web",
    maps: { Diffuse: "farm_color.jpg", nor_gl: "farm_normal.jpg", arm: "farm_arm.jpg" },
  },
  {
    id: "mud_forest",
    out: "public/textures/pbr/web",
    maps: { Diffuse: "mud_color.jpg", nor_gl: "mud_normal.jpg", arm: "mud_arm.jpg" },
  },
];

/**
 * ambientCG archives. `files` maps the name inside the zip to the runtime name.
 * The script only writes the selected maps; the rest of the archive is ignored.
 */
const AMBIENTCG = [
  {
    id: "Ground080",
    out: "public/textures",
    files: {
      "Ground080_1K-JPG_Color.jpg": "sand_color.jpg",
      "Ground080_1K-JPG_NormalGL.jpg": "sand_normal.jpg",
    },
  },
  {
    id: "Ground079S",
    out: "public/textures",
    files: {
      "Ground079S_1K-JPG_Color.jpg": "gravel_color.jpg",
      "Ground079S_1K-JPG_NormalGL.jpg": "gravel_normal.jpg",
    },
  },
  {
    id: "Moss002",
    out: "public/textures",
    files: {
      "Moss002_1K-JPG_Color.jpg": "moss_color.jpg",
      "Moss002_1K-JPG_NormalGL.jpg": "moss_normal.jpg",
    },
  },
  {
    id: "Moss002",
    out: "public/textures/pbr/web",
    files: {
      "Moss002_1K-JPG_Color.jpg": "moss_color.jpg",
      "Moss002_1K-JPG_NormalGL.jpg": "moss_normal.jpg",
      "Moss002_1K-JPG_Roughness.jpg": "moss_rough.jpg",
      "Moss002_1K-JPG_AmbientOcclusion.jpg": "moss_ao.jpg",
    },
  },
  {
    id: "Rock061",
    out: "public/textures",
    files: {
      "Rock061_1K-JPG_Color.jpg": "rock_color.jpg",
      "Rock061_1K-JPG_NormalGL.jpg": "rock_normal.jpg",
    },
  },
  {
    id: "Rock030",
    out: "public/textures/rock/rock030",
    files: {
      "Rock030_1K-JPG_Color.jpg": "rock030_diff_1k.jpg",
      "Rock030_1K-JPG_NormalGL.jpg": "rock030_nor_gl_1k.jpg",
      // The material samples the red channel (AO) as its packed ARM map.
      "Rock030_1K-JPG_AmbientOcclusion.jpg": "rock030_arm_1k.jpg",
    },
  },
  {
    id: "Foam001",
    out: "public/textures",
    files: { "Foam001_1K-JPG_Color.jpg": "foam001_color.jpg" },
  },
];

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function fetchBuffer(url, label) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      last = error;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 750 * attempt));
    }
  }
  throw new Error(`${label ?? url}: ${last?.message ?? last}`);
}

async function download(url, dest, label = dest) {
  if (!FORCE && (await exists(dest))) {
    console.log("skip", label);
    return;
  }
  const buf = await fetchBuffer(url, label);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, buf);
  console.log("get ", label, `${(buf.length / 1048576).toFixed(2)} MB`);
}

async function getJson(url, label) {
  const buf = await fetchBuffer(url, label);
  return JSON.parse(buf.toString("utf8"));
}

async function fetchScans() {
  const outRoot = join(ROOT, "public/models/scans");
  for (const id of SCANS) {
    const dir = join(outRoot, id);
    const gltfPath = join(dir, `${id}_1k.gltf`);
    if (!FORCE && (await exists(gltfPath))) {
      console.log("skip", `models/scans/${id}`);
      continue;
    }

    const files = await getJson(`https://api.polyhaven.com/files/${id}`, `API ${id}`);
    const entry = files?.gltf?.["1k"]?.gltf;
    if (!entry) throw new Error(`${id}: no 1K glTF on Poly Haven`);

    // Download every include flattened next to the glTF. Poly Haven ships
    // textures in a `textures/` subfolder; the loader expects basenames.
    const targets = new Map();
    for (const [rel, meta] of Object.entries(entry.include ?? {})) {
      targets.set(meta.url, join(dir, basename(rel)));
    }
    for (const [url, target] of targets) {
      await download(url, target, target.slice(ROOT.length + 1));
    }

    // Fetch the glTF last so a failed include leaves no half-written manifest.
    const gltfBuf = await fetchBuffer(entry.url, `glTF ${id}`);
    const doc = JSON.parse(gltfBuf.toString("utf8"));
    for (const image of doc.images ?? []) {
      if (image.uri && !image.uri.startsWith("data:")) image.uri = basename(image.uri);
    }
    for (const buffer of doc.buffers ?? []) {
      if (buffer.uri && !buffer.uri.startsWith("data:")) buffer.uri = basename(buffer.uri);
    }
    await mkdir(dir, { recursive: true });
    await writeFile(gltfPath, `${JSON.stringify(doc)}\n`, "utf8");
    console.log("get ", `models/scans/${id}/${id}_1k.gltf`);
  }
}

async function fetchPolyHavenTextures() {
  for (const set of POLYHAVEN_TEXTURES) {
    const files = await getJson(`https://api.polyhaven.com/files/${set.id}`, `API ${set.id}`);
    for (const [map, name] of Object.entries(set.maps)) {
      const url = files?.[map]?.["1k"]?.jpg?.url;
      if (!url) throw new Error(`${set.id}: no 1K JPG for ${map}`);
      await download(url, join(ROOT, set.out, name), `${set.out}/${name}`);
    }
  }
}

async function fetchAmbientCG() {
  const cache = new Map();
  for (const set of AMBIENTCG) {
    const dests = Object.values(set.files).map((name) => join(ROOT, set.out, name));
    if (!FORCE && (await Promise.all(dests.map(exists))).every(Boolean)) {
      console.log("skip", `${set.out} (${set.id})`);
      continue;
    }

    let entries = cache.get(set.id);
    if (!entries) {
      const url = `https://ambientcg.com/get?file=${set.id}_1K-JPG.zip`;
      const buf = await fetchBuffer(url, `${set.id} zip`);
      entries = unzipSync(new Uint8Array(buf));
      cache.set(set.id, entries);
      console.log("get ", `${set.id}_1K-JPG.zip`, `${(buf.length / 1048576).toFixed(2)} MB`);
    }

    const byName = new Map(Object.entries(entries).map(([path, data]) => [basename(path), data]));
    for (const [source, name] of Object.entries(set.files)) {
      const data = byName.get(source);
      if (!data) throw new Error(`${set.id}: ${source} missing from archive`);
      const dest = join(ROOT, set.out, name);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, data);
      console.log("write", `${set.out}/${name}`);
    }
  }
}

console.log("Fetching runtime assets (CC0)…");
await fetchScans();
await fetchPolyHavenTextures();
await fetchAmbientCG();
console.log("Done. Run `npm run dev` or `npm run build`.");
