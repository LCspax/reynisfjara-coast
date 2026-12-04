/**
 * No-bundler preview server.
 *
 * `vite dev` cannot run on this machine any more: esbuild.exe is blocked from
 * reading any file (winapi error #5), so loading vite.config.ts fails before the
 * server starts. tsc is pure JavaScript and still works, so this script compiles
 * the project with tsc, rewrites the extensionless relative imports that TypeScript
 * leaves behind so a browser can resolve them, writes an import map for the two
 * bare specifiers, and serves the result.
 *
 * Usage: node scripts/preview.mjs [port]
 */
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { readFile, readdir, stat, writeFile, mkdir } from "node:fs/promises";
import { existsSync, watch } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const outDir = path.join(root, ".tmp", "preview");
const port = Number(process.argv[2] || 5199);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
};

// ---------------------------------------------------------------- compile

async function compile() {
  console.log("[preview] tsc -> " + path.relative(root, outDir));
  execFileSync(
    process.execPath,
    [
      path.join(root, "node_modules", "typescript", "bin", "tsc"),
      "-p",
      path.join(root, "tsconfig.json"),
      "--noEmit",
      "false",
      "--outDir",
      outDir,
      "--declaration",
      "false",
      "--sourceMap",
      "false",
      "--incremental",
      "false",
    ],
    { cwd: root, stdio: "inherit" }
  );
}

// ---------------------------------------------------------------- rewrite imports

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(p)));
    else if (entry.name.endsWith(".js")) out.push(p);
  }
  return out;
}

async function rewriteImports() {
  const files = await walk(outDir);
  let rewritten = 0;
  for (const file of files) {
    const src = await readFile(file, "utf8");
  const next = src.replace(
    /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)("|')(\.{1,2}\/[^"']*)\2/g,
    (whole, lead, quote, spec) => {
      if (/\.(js|mjs|json|css)$/.test(spec)) return whole;
      const abs = path.resolve(path.dirname(file), spec);
      let fixed = spec;
      if (existsSync(abs) && existsSync(path.join(abs, "index.js"))) fixed = spec + "/index.js";
      else if (existsSync(abs + ".js")) fixed = spec + ".js";
      if (fixed === spec) return whole;
      rewritten++;
      return `${lead}${quote}${fixed}${quote}`;
    }
  );
  if (next !== src) await writeFile(file, next);
  }
  console.log(`[preview] rewrote ${rewritten} import specifiers in ${files.length} modules`);
}

try {
  await compile();
  await rewriteImports();
} catch (error) {
  // A syntax error mid-edit must not kill the server: keep serving the last good
  // build so the watch loop can recover on the next save.
  console.error("[preview] initial build failed:", String(error.message || error).slice(0, 400));
}

// ---------------------------------------------------------------- html

const html = `<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Volumetric Clouds — 体积云模块</title>
    <link rel="stylesheet" href="/ui.css" />
    <script type="importmap">
      {
        "imports": {
          "three": "/node_modules/three/build/three.module.js",
          "lil-gui": "/node_modules/lil-gui/dist/lil-gui.esm.js"
        }
      }
    </script>
  </head>
  <body>
    <div id="loading">正在烘焙 3D 噪声体积…</div>
    <div id="hud"></div>
    <pre id="err"></pre>
    <script>
      (function () {
        const el = document.getElementById("err");
        const push = (tag, msg) => {
          el.style.cssText =
            "position:fixed;left:0;top:0;right:0;max-height:45vh;overflow:auto;margin:0;padding:10px;" +
            "background:rgba(60,0,0,.94);color:#ffb4b4;font:11px/1.5 monospace;z-index:99;white-space:pre-wrap";
          el.textContent += "[" + tag + "] " + msg + "\\n";
        };
        window.addEventListener("error", (e) => push("error", e.message + "\\n" + (e.error && e.error.stack ? e.error.stack : "")));
        window.addEventListener("unhandledrejection", (e) => push("reject", String(e.reason && e.reason.stack ? e.reason.stack : e.reason)));
        const ce = console.error.bind(console);
        console.error = function (...a) {
          push("console", a.map((x) => (x && x.message ? x.message : String(x))).join(" ").slice(0, 3000));
          ce(...a);
        };
      })();
    </script>
    <script type="module" src="/app.js"></script>
  </body>
</html>
`;
await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, "index.html"), html);

// pull the <style> block out of the real index.html so the preview matches
const realHtml = await readFile(path.join(root, "index.html"), "utf8");
const style = realHtml.match(/<style>([\s\S]*?)<\/style>/);
if (style) await writeFile(path.join(outDir, "ui.css"), style[1].trim());

// ---------------------------------------------------------------- serve

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/") rel = "/index.html";

    let file;
    if (rel.startsWith("/node_modules/")) file = path.join(root, rel);
    else {
      const pub = path.join(root, "public", rel);
      file = existsSync(pub) ? pub : path.join(outDir, rel);
    }

    const info = await stat(file).catch(() => null);
    if (!info || !info.isFile()) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found: " + rel);
      return;
    }
    const body = await readFile(file);
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] || "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(body);
  } catch (error) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(error));
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[preview] http://127.0.0.1:${port}/`);
});

// ---------------------------------------------------------------- watch
//
// `node scripts/preview.mjs <port> --watch` rebuilds on every source change.
// Without it the server has to be killed and restarted for each edit, which costs
// a full tsc pass twice per iteration; with it the page just reloads.

if (process.argv.includes("--watch")) {
  const srcDir = path.join(root, "src");
  let pending = null;
  let building = false;
  const rebuild = async () => {
    if (building) return;
    building = true;
    try {
      await compile();
      await rewriteImports();
      console.log("[preview] rebuilt");
    } catch (error) {
      console.error("[preview] build failed:", String(error).slice(0, 400));
    }
    building = false;
  };
  const schedule = () => {
    if (pending) clearTimeout(pending);
    pending = setTimeout(rebuild, 400);
  };
  watch(srcDir, { recursive: true }, (event, file) => {
    if (file && file.endsWith(".ts")) schedule();
  });
  console.log("[preview] watching src/ for changes");
}
