#!/usr/bin/env node
/**
 * Capture the coast after the boot sequence actually finished.
 *
 *   node scripts/capture.mjs base="t=20&ui=0" shadows="t=20&ui=0&shadow=1"
 *
 * `shot.mjs` drives Chrome with `--virtual-time-budget`, which fast-forwards the
 * page clock: the budget is spent in a couple of real seconds while the driver is
 * still linking the 105 KB sand program, so the PNG lands on the loading banner
 * instead of the scene. This harness waits for the real signal - the `done` class
 * app.ts puts on #loading after the first frame - and only then captures.
 *
 * It keeps a persistent profile on purpose: the shader cache makes the second run
 * seconds instead of a minute. Delete .tmp/cap-prof to measure a cold start.
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.SHOT_BROWSER || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const OUT_DIR = resolve(ROOT, "screenshots");
const TMP = resolve(ROOT, ".tmp");
const PORT = Number(process.env.SHOT_PORT || 5173);
const CDP_PORT = Number(process.env.CAP_PORT || 9334);
const ANGLE = process.env.SHOT_ANGLE || "d3d11";

const args = process.argv.slice(2);
let width = 1280, height = 720, dpr = 1, settle = 1600, timeout = 180000, prefix = "", pagePath = "/";
const shots = [];
for (const a of args) {
  if (a.startsWith("--size=")) { const [w, h] = a.slice(7).split("x").map(Number); width = w; height = h; }
  else if (a.startsWith("--dpr=")) dpr = Number(a.slice(6));
  else if (a.startsWith("--settle=")) settle = Number(a.slice(9));
  else if (a.startsWith("--timeout=")) timeout = Number(a.slice(10));
  else if (a.startsWith("--prefix=")) prefix = a.slice(9);
  else if (a.startsWith("--path=")) pagePath = a.slice(7) || "/";
  else {
    const i = a.indexOf("=");
    if (i < 0) shots.push([a, ""]);
    else shots.push([a.slice(0, i), a.slice(i + 1)]);
  }
}
if (!shots.length) { console.error("usage: node scripts/capture.mjs name=query [...]"); process.exit(2); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(TMP, { recursive: true });
const profile = resolve(TMP, "cap-prof");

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
  "--remote-debugging-port=" + CDP_PORT,
  "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });

let chromeErr = "";
chrome.stderr.on("data", (d) => { chromeErr += d.toString(); });

async function connect() {
  for (let i = 0; i < 160; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (res.ok) {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        const page = list.find((t) => t.type === "page");
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error("Chrome did not expose CDP.\n" + chromeErr.slice(-600));
}

function rpc(url) {
  const sock = new WebSocket(url);
  let id = 0;
  const pending = new Map();
  const logs = [];
  sock.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
    } else if (msg.method === "Runtime.consoleAPICalled") {
      const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
      logs.push(`[${msg.params.type}] ${text}`);
    } else if (msg.method === "Runtime.exceptionThrown") {
      logs.push(`[exception] ${msg.params.exceptionDetails?.text} ${msg.params.exceptionDetails?.exception?.description ?? ""}`);
    }
  });
  const ready = new Promise((res, rej) => {
    sock.addEventListener("open", () => res());
    sock.addEventListener("error", (e) => rej(new Error("ws error " + e.message)));
  });
  return {
    ready,
    logs,
    send(method, params = {}) {
      const mid = ++id;
      return new Promise((res, rej) => {
        pending.set(mid, { res, rej });
        sock.send(JSON.stringify({ id: mid, method, params }));
        setTimeout(() => { if (pending.delete(mid)) rej(new Error("timeout " + method)); }, 240000);
      });
    },
    close() { try { sock.close(); } catch { /* already gone */ } },
  };
}

const wsUrl = await connect();
const cdp = rpc(wsUrl);
await cdp.ready;
await cdp.send("Page.enable");
await cdp.send("Runtime.enable");
await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });

const evaluate = async (expression) => {
  const out = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (out.exceptionDetails) throw new Error(out.exceptionDetails.text + " " + (out.exceptionDetails.exception?.description ?? ""));
  return out.result?.value;
};

const results = [];
for (const [name, query] of shots) {
  const url = `http://127.0.0.1:${PORT}${pagePath}?${query}`;
  console.log("NAV", JSON.stringify(url));
  cdp.logs.length = 0;
  const t0 = Date.now();
  await cdp.send("Page.navigate", { url });
  let ready = false;
  while (Date.now() - t0 < timeout) {
    await sleep(300);
    try {
      ready = await evaluate("!!document.getElementById('loading')?.classList.contains('done')");
    } catch { /* navigation in flight */ }
    if (ready) break;
  }
  // Two settled frames plus the requested pause: the water needs a moment of
  // clock, and any deferred swap (full sand shader) has to land before the shot.
  await sleep(settle);
  await evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const file = resolve(OUT_DIR, prefix + name + ".png");
  writeFileSync(file, Buffer.from(shot.data, "base64"));
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const noise = cdp.logs.filter((l) => /error|exception/i.test(l)).slice(0, 6);
  results.push({ name, ready, secs, file, noise });
  console.log(`${ready ? "OK  " : "SLOW"}  ${name.padEnd(24)} ${secs}s  ${file}`);
  for (const line of noise) console.log("   " + line.slice(0, 400));
}

cdp.close();
chrome.kill();
try { rmSync(profile, { force: true, recursive: false }); } catch { /* in use */ }
process.exit(results.every((r) => r.ready) ? 0 : 1);
