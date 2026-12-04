#!/usr/bin/env node
/**
 * Reproducible capture harness for the coast scene.
 *
 *   node scripts/shot.mjs near="t=20&cam=-10,0,1.7,-80,-6" far="t=20&ui=0"
 *
 * Each argument is name=querystring; the page is http://127.0.0.1:5173/?<query>
 * and the PNG lands in screenshots/<name>.png. Shots run in parallel, each with
 * its own throwaway Chrome profile, so a batch costs one cold start.
 *
 * The dev server must already be running (npm run dev). Time is frozen with
 * ?t= so captures are comparable across edits.
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, existsSync, statSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.SHOT_BROWSER || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const OUT_DIR = resolve(ROOT, "screenshots");
const TMP = resolve(ROOT, ".tmp");
const PORT = Number(process.env.SHOT_PORT || 5173);
const ANGLE = process.env.SHOT_ANGLE || "d3d11";

const args = process.argv.slice(2);
let width = 1280, height = 720, budget = 6000, prefix = "", pagePath = "/";
const shots = [];
for (const a of args) {
  if (a.startsWith("--size=")) { const [w, h] = a.slice(7).split("x").map(Number); width = w; height = h; }
  else if (a.startsWith("--budget=")) budget = Number(a.slice(9));
  else if (a.startsWith("--prefix=")) prefix = a.slice(9);
  else if (a.startsWith("--path=")) pagePath = a.slice(7) || "/";
  else {
    const i = a.indexOf("=");
    if (i < 0) shots.push([a, ""]);
    else shots.push([a.slice(0, i), a.slice(i + 1)]);
  }
}
if (!shots.length) { console.error("usage: node scripts/shot.mjs name=query [...]"); process.exit(2); }

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(TMP, { recursive: true });

const run = ([name, query]) => new Promise((res) => {
  const out = resolve(OUT_DIR, prefix + name + ".png");
  const profile = resolve(TMP, "prof-" + prefix + name);
  const url = "http://127.0.0.1:" + PORT + pagePath + "?" + query;
  const gpuArgs = ANGLE === "swiftshader"
    ? ["--disable-gpu", "--enable-unsafe-swiftshader"]
    : ["--use-angle=" + ANGLE, "--ignore-gpu-blocklist"];
  const p = spawn(CHROME, [
    "--headless=new", "--no-sandbox", ...gpuArgs,
    "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--mute-audio",
    "--enable-logging=stderr", "--log-level=0",
    "--window-size=" + width + "," + height,
    "--user-data-dir=" + profile,
    "--virtual-time-budget=" + budget,
    "--screenshot=" + out,
    url,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  p.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  p.on("error", (error) => {
    res({ name, out, code: -1, ok: false, size: 0, stderr: String(error) });
  });
  p.on("close", (code) => {
    const ok = existsSync(out) && statSync(out).size > 10000;
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
    res({ name, out, code, ok, size: ok ? statSync(out).size : 0, stderr });
  });
});

const t0 = Date.now();
const results = await Promise.all(shots.map(run));
for (const r of results) {
  console.log((r.ok ? "OK  " : "FAIL") + "  " + r.name.padEnd(26) + r.size + "  " + r.out);
  writeFileSync(resolve(TMP, "stderr-" + prefix + r.name + ".log"), r.stderr);
  const lines = r.stderr.split("\n").filter((l) => /CONSOLE|ERROR:|WARN/.test(l));
  if (lines.length) console.log("  " + lines.slice(-10).join("\n  "));
  if (!r.ok && r.stderr) console.log("  " + r.stderr.trim().split("\n").slice(-8).join("\n  "));
}
console.log("elapsed " + ((Date.now() - t0) / 1000).toFixed(1) + "s");
process.exit(results.every((r) => r.ok) ? 0 : 1);
