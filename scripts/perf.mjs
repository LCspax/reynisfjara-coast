#!/usr/bin/env node
/**
 * Per-pass GPU cost probe.
 *
 *   node scripts/perf.mjs                       # default coastal shot
 *   node scripts/perf.mjs --page=/walk.html --query="t=20"
 *   node scripts/perf.mjs --ablate=water,vegetation
 *
 * Why this exists: `performance.now()` around a draw call measures submission,
 * not execution, so the only trustworthy number is
 * EXT_disjoint_timer_query_webgl2 - which is exactly what src/perf.ts already
 * records behind `?perf=1`. This script just drives a real Chrome over CDP,
 * lets the scene settle, then reads `window.__dev.prof.report()`.
 *
 * Timing two builds in two page loads is useless on a laptop GPU (clock drift
 * alone moves the frame by 2x), so ablations are toggled inside one load.
 *
 * The dev server must already be running (npm run dev).
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.SHOT_BROWSER || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const TMP = resolve(ROOT, ".tmp");
const PORT = Number(process.env.SHOT_PORT || 5173);
const ANGLE = process.env.SHOT_ANGLE || "d3d11";

const args = process.argv.slice(2);
let width = 1920, height = 1080, dpr = 1.5;
let pagePath = "/";
let query = "perf=1&t=20&ui=0&rate=0&cam=-10,0,1.7,-80,-6";
let warmup = 5000, sample = 2500;
let ablations = [];
for (const a of args) {
  if (a.startsWith("--size=")) { const [w, h] = a.slice(7).split("x").map(Number); width = w; height = h; }
  else if (a.startsWith("--dpr=")) dpr = Number(a.slice(6));
  else if (a.startsWith("--page=")) pagePath = a.slice(7) || "/";
  else if (a.startsWith("--query=")) query = a.slice(8);
  else if (a.startsWith("--warmup=")) warmup = Number(a.slice(9));
  else if (a.startsWith("--sample=")) sample = Number(a.slice(9));
  else if (a.startsWith("--ablate=")) ablations = a.slice(9).split(",").filter(Boolean);
}

if (!query.includes("perf=1")) query = "perf=1&" + query;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(TMP, { recursive: true });
// A stable profile on purpose: clearing it forces a cold shader compile of the
// volumetric-cloud and water programs, which costs over a minute per run and
// tells us nothing about steady-state cost. Delete `.tmp/perf-prof` by hand to
// measure a genuinely cold start.
const profile = resolve(TMP, "perf-prof");

const gpuArgs = ANGLE === "swiftshader"
  ? ["--disable-gpu", "--enable-unsafe-swiftshader"]
  : ["--use-angle=" + ANGLE, "--ignore-gpu-blocklist"];
const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", ...gpuArgs,
  "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-background-networking", "--mute-audio",
  "--window-size=" + width + "," + height,
  "--user-data-dir=" + profile,
  "--force-device-scale-factor=" + dpr,
  "--remote-debugging-port=9333",
  "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });

let chromeErr = "";
chrome.stderr.on("data", (d) => { chromeErr += d.toString(); });

/** Wait for the CDP HTTP endpoint, then open a page target socket. */
async function connect() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch("http://127.0.0.1:9333/json/version");
      if (res.ok) {
        const list = await (await fetch("http://127.0.0.1:9333/json/list")).json();
        const page = list.find((t) => t.type === "page");
        if (page) return { pageWs: page.webSocketDebuggerUrl };
      }
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error("Chrome did not expose the CDP endpoint.\n" + chromeErr.slice(-800));
}

function rpc(url) {
  const sock = new WebSocket(url);
  let id = 0;
  const pending = new Map();
  const events = [];
  sock.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
    } else if (msg.method) events.push(msg);
  });
  const ready = new Promise((res, rej) => {
    sock.addEventListener("open", () => res());
    sock.addEventListener("error", (e) => rej(new Error("ws error " + e.message)));
  });
  return {
    ready,
    events,
    send(method, params = {}, sessionId) {
      const mid = ++id;
      return new Promise((res, rej) => {
        pending.set(mid, { res, rej });
        sock.send(JSON.stringify({ id: mid, method, params, sessionId }));
        setTimeout(() => {
          if (pending.delete(mid)) rej(new Error("timeout " + method));
        }, 180000);
      });
    },
    close() { try { sock.close(); } catch { /* ignore */ } },
  };
}

const fmt = (n, d = 2) => (n === undefined ? "-" : n.toFixed(d));

try {
  const { pageWs } = await connect();
  const browser = rpc(pageWs);
  await browser.ready;
  const s = (m, p) => browser.send(m, p);

  await s("Page.enable");
  await s("Runtime.enable");
  const url = "http://127.0.0.1:" + PORT + pagePath + "?" + query;
  await s("Page.navigate", { url });

  // Wait for the scene to finish its synchronous bakes and expose __dev.
  const t0 = Date.now();
  let ready = false;
  // Software rendering / a cold shader cache can push the boot past a minute;
  // PERF_BOOT_MS overrides the wait instead of editing the script.
  const bootBudget = Number(process.env.PERF_BOOT_MS || 45000);
  while (Date.now() - t0 < bootBudget) {
    const r = await s("Runtime.evaluate", {
      expression: "!!(window.__dev && window.__dev.prof)",
      returnByValue: true,
    });
    if (r.result.value) { ready = true; break; }
    await sleep(200);
  }
  if (!ready) throw new Error("window.__dev never appeared (startup bake too slow?)");
  const bootMs = Date.now() - t0;

  const evaluate = async (expression) => {
    const r = await s("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  };

  const meta = await evaluate("JSON.stringify(window.__dev.sizes())");
  await sleep(warmup);

  const takeSample = async (label) => {
    await evaluate("window.__dev.prof.reset()");
    await sleep(sample);
    const raw = await evaluate("JSON.stringify({r: window.__dev.prof.report(), f: window.__dev.prof.frameCount})");
    const { r, f } = JSON.parse(raw);
    return { label, frames: f, scope: r };
  };

  const runs = [];
  // Two baselines: a laptop dGPU is still ramping its clocks during the first
  // seconds of real load, and shader compilation lands in the first samples.
  // The second one is the number to trust; the gap between them is the error bar.
  runs.push(await takeSample("baseline"));
  runs.push(await takeSample("baseline2"));

  for (const name of ablations) {
    // Turn the flag OFF and confirm it actually changed: the toggle used to
    // return the new value, so "now false" was indistinguishable from "no such
    // flag" and every ablation silently reported as unknown.
    const off = await evaluate(
      `(() => { const g = window.__dev.flags; if (!(${JSON.stringify(name)} in g)) return null; ` +
      `const was = g[${JSON.stringify(name)}]; g[${JSON.stringify(name)}] = false; return was === true; })()`
    );
    if (off !== true) { console.error("ablation not applicable: " + name); continue; }
    await sleep(1200);
    runs.push(await takeSample("no-" + name));
    await evaluate(
      `(() => { const g = window.__dev.flags; g[${JSON.stringify(name)}] = true; })()`
    );
    await sleep(800);
  }

  const sizes = JSON.parse(meta);
  console.log("\n=== " + pagePath + "?" + query);
  console.log("canvas " + sizes.canvas.join("x") + "  dpr " + sizes.pr +
              "  cloud " + sizes.cloud.join("x") + "  refl " + sizes.refl.join("x") +
              "  gpuTiming " + sizes.gpuTiming);
  console.log("__dev ready in " + bootMs + " ms (cold profile: includes shader compile)\n");

  const names = [...new Set(runs.flatMap((r) => Object.keys(r.scope)))];
  const header = ["scope".padEnd(14), ...runs.map((r) => r.label.padStart(14))];
  console.log(header.join(" "));
  for (const n of names) {
    const cells = runs.map((r) => fmt(r.scope[n]?.ms).padStart(14));
    const base = runs[0].scope[n];
    console.log(String(n).padEnd(14), cells.join(" "),
      base ? "  calls " + base.calls + "  tris " + (base.tris / 1e6).toFixed(2) + "M" : "");
  }

  // There is no "frame" scope: the frame total is the sum of the passes, which
  // is what the GPU actually spends. Report the rAF interval beside it so a
  // CPU-bound or vsync-limited frame is visible instead of silently averaged in.
  const sumOf = (r) => Object.values(r.scope).reduce((a, b) => a + b.ms, 0);
  console.log("\n" + "total".padEnd(14) + runs.map((r) => fmt(sumOf(r)).padStart(14)).join(" "));
  const fps = await evaluate(
    "new Promise((res) => { const t = []; let last = performance.now(); let n = 0;" +
    "  const tick = () => { const now = performance.now(); t.push(now - last); last = now;" +
    "    if (++n < 90) requestAnimationFrame(tick); else { t.sort((a,b)=>a-b); res(t[t.length>>1]); } };" +
    "  requestAnimationFrame(tick); })"
  );
  console.log("rAF interval   " + fmt(fps, 1) + " ms  (" + fmt(1000 / fps, 1) + " fps)");

  if (runs.length > 2) {
    // Marginal cost: what the frame (and each pass) loses when the feature is
    // switched off. This is the only number that survives clock drift between
    // sessions, because it is a difference measured inside one page load.
    const base = runs[1].scope;
    const baseSum = sumOf(runs[1]);
    console.log("\nmarginal saving (vs baseline2)");
    for (const r of runs.slice(2)) {
      const parts = Object.keys(r.scope)
        .map((k) => [k, (base[k]?.ms ?? 0) - r.scope[k].ms])
        .filter(([, v]) => Math.abs(v) > 0.05)
        .map(([k, v]) => k + " -" + fmt(v));
      console.log("  " + r.label.padEnd(16) + fmt(baseSum - sumOf(r)).padStart(7) + " ms   " +
                  (parts.length ? parts.join(", ") : "(no measurable pass change)"));
    }
  }

  browser.close();
  process.exit(0);
} catch (err) {
  origin();
  console.error("probe failed: " + err.message);
  process.exitCode = 1;
}

function origin() {
  try { chrome.kill(); } catch { /* ignore */ }
}
process.on("exit", origin);
