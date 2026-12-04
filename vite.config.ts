import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin, type ViteDevServer } from "vite";

/** Where the tuning panel's "save as default" lands. Source, not a cookie. */
const DEFAULTS_FILE = "coast.defaults.json";
const DEFAULTS_LIMIT = 64 * 1024;

function readDefaults(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(DEFAULTS_FILE), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // No file yet, or a half-written one: the code defaults are the answer.
  }
  return {};
}

/**
 * The coast's parameter panel has a "save as default" button, and a browser
 * copy does not survive a different browser or a clean checkout. This endpoint
 * is the bridge between a browser session and the repository:
 *
 *   GET  /__defaults  → the overrides stored in `coast.defaults.json` (or `{}`)
 *   POST /__defaults  → replace them (object of `key: value`, 64 kB cap)
 *
 * Dev only. A static build has no writer, and app.ts falls back to localStorage
 * there. The file is never imported by a module, so writing it does not put the
 * dev server into a reload loop.
 */
function authoredDefaults(): Plugin {
  return {
    name: "authored-defaults",
    apply: "serve",
    configureServer(server: ViteDevServer) {
      const file = resolve(DEFAULTS_FILE);
      server.middlewares.use("/__defaults", (req, res) => {
        res.setHeader("cache-control", "no-store");
        if (req.method === "GET") {
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(existsSync(file) ? readFileSync(file, "utf8") : "{}\n");
          return;
        }
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ ok: false, error: "method not allowed" }));
          return;
        }

        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          if (body.length + chunk.length > DEFAULTS_LIMIT) {
            res.statusCode = 413;
            res.end(JSON.stringify({ ok: false, error: "payload too large" }));
            req.destroy();
            return;
          }
          body += chunk;
        });
        req.on("end", () => {
          try {
            const parsed: unknown = JSON.parse(body || "{}");
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("expected a JSON object");
            }
            writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
            res.setHeader("content-type", "application/json; charset=utf-8");
            res.end(JSON.stringify({ ok: true, keys: Object.keys(parsed).length }));
          } catch (error) {
            res.statusCode = 400;
            res.setHeader("content-type", "application/json; charset=utf-8");
            res.end(JSON.stringify({ ok: false, error: String(error) }));
          }
        });
      });
    },
  };
}

// Keep every build input relative to Vite's own root. Passing absolute HTML
// paths on Windows produced two spellings of the same drive (`e:\...` from the
// cwd, `E:\...` from fileURLToPath), so the inline-<style> proxy for secondary
// pages could not be resolved. Relative inputs are normalised once by Vite.
export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    watch: {
      // Image files in the project root are reference captures, not sources.
      // Watching them is useless and a locked file (open in a viewer) crashes
      // chokidar with EBUSY and takes the whole dev server down.
      ignored: ["**/*.png", "**/*.jpg", "**/*.jpeg", "**/*.webp", "**/_baseline*"],
    },
  },
  plugins: [authoredDefaults()],
  // A static build has no `/__defaults` endpoint, so the saved look is baked in
  // here instead of being silently dropped on the way to `dist`.
  define: {
    __COAST_DEFAULTS__: JSON.stringify(readDefaults()),
  },
  build: {
    target: "es2022",
    rollupOptions: {
      input: {
        main: "index.html",
        walk: "walk.html",
      },
    },
  },
});
