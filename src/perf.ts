import * as THREE from "three";

/**
 * Per-pass GPU profiler.
 *
 * `performance.now()` around a WebGL draw call measures how long it took to
 * *submit* the work, not how long it took to *run* it - on every browser with an
 * async compositor that number is close to zero and says nothing about the frame
 * cost. The only honest source is `EXT_disjoint_timer_query_webgl2`, which asks
 * the driver how many nanoseconds the GPU actually spent between two markers.
 *
 * Scopes must be strictly sequential (the extension forbids nesting), which is
 * how the frame is already structured: clouds -> reflection -> sky -> beach ->
 * post. Results arrive a frame or two late, so each scope keeps a rolling window
 * and the median is reported; a partial frame after a resize or a shader
 * recompile therefore cannot drag the average around.
 */
export interface ScopeReport {
  ms: number;
  calls: number;
  tris: number;
  samples: number;
}

export class GpuProfiler {
  readonly enabled: boolean;
  /** GPU timer queries are available. False => only draw-call counts. */
  readonly timed: boolean;

  private renderer: THREE.WebGLRenderer;
  private gl: WebGL2RenderingContext;
  private ext: TimerExt | null;

  private open: { name: string; q: WebGLQuery | null; calls: number; tris: number } | null = null;
  private inflight: { name: string; q: WebGLQuery; calls: number; tris: number }[] = [];
  /** Finished but not yet collected: name -> samples. */
  private acc = new Map<string, { ms: number[]; calls: number[]; tris: number[] }>();
  private grid: { name: string; calls: number; tris: number }[] = [];

  private frames = 0;

  constructor(renderer: THREE.WebGLRenderer, enabled: boolean) {
    this.renderer = renderer;
    this.enabled = enabled;
    this.gl = renderer.getContext() as WebGL2RenderingContext;
    this.ext = enabled
      ? (this.gl.getExtension("EXT_disjoint_timer_query_webgl2") as TimerExt | null)
      : null;
    this.timed = !!this.ext;
    if (enabled) {
      // Draw-call deltas per scope only make sense if the counters are not reset
      // behind our back by every render() call.
      renderer.info.autoReset = false;
    }
  }

  beginFrame() {
    if (!this.enabled) return;
    this.renderer.info.reset();
    this.grid = [];
  }

  begin(name: string) {
    if (!this.enabled) return;
    const info = this.renderer.info.render;
    let q: WebGLQuery | null = null;
    if (this.ext) {
      q = this.gl.createQuery();
      if (q) this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
      else q = null;
    }
    this.open = { name, q, calls: info.calls, tris: info.triangles };
  }

  end() {
    if (!this.enabled || !this.open) return;
    const { name, q, calls, tris } = this.open;
    this.open = null;
    const info = this.renderer.info.render;
    const dCalls = info.calls - calls;
    const dTris = info.triangles - tris;
    if (q && this.ext) {
      this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      this.inflight.push({ name, q, calls: dCalls, tris: dTris });
    }
    // Kept even without timer support so the draw-call budget is always known.
    this.grid.push({ name, calls: dCalls, tris: dTris });
  }

  /** Collect finished queries. Call once at the end of the frame. */
  endFrame() {
    if (!this.enabled) return;
    this.frames++;
    if (!this.ext) return;
    const gl = this.gl;
    const ext = this.ext;
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean;
    const keep: typeof this.inflight = [];
    for (const item of this.inflight) {
      const ready = gl.getQueryParameter(item.q, gl.QUERY_RESULT_AVAILABLE) as boolean;
      if (!ready) {
        keep.push(item);
        continue;
      }
      const ns = gl.getQueryParameter(item.q, gl.QUERY_RESULT) as number;
      gl.deleteQuery(item.q);
      if (disjoint) continue; // clock was disturbed (power state / contention)
      let a = this.acc.get(item.name);
      if (!a) {
        a = { ms: [], calls: [], tris: [] };
        this.acc.set(item.name, a);
      }
      a.ms.push(ns / 1e6);
      a.calls.push(item.calls);
      a.tris.push(item.tris);
    }
    this.inflight = keep;
  }

  reset() {
    if (!this.enabled) return;
    this.acc.clear();
    this.frames = 0;
  }

  get frameCount() {
    return this.frames;
  }

  report(): Record<string, ScopeReport> {
    const out: Record<string, ScopeReport> = {};
    for (const [name, a] of this.acc) {
      out[name] = {
        ms: median(a.ms),
        calls: Math.round(median(a.calls)),
        tris: Math.round(median(a.tris)),
        samples: a.ms.length,
      };
    }
    return out;
  }

  /** Draw calls/triangles of the most recent frame, per scope. */
  gridReport() {
    return this.grid.slice();
  }

  dispose() {
    if (this.ext) for (const it of this.inflight) this.gl.deleteQuery(it.q);
    this.inflight = [];
  }
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = values.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
}

interface TimerExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}
