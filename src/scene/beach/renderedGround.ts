import { beachHeight } from "./heightField";
import { groundColumnPositions, groundRowPositions } from "./terrainGrid";

/**
 * CPU lookup of the *rendered* beach surface, not the analytic height field.
 *
 * `beachHeight()` gives the height at every terrain vertex, but the rasterised
 * surface between those vertices is a pair of triangles. Grass was sampled from
 * the 1 m height texture, so on dune relief it could sit above the interpolated
 * triangle or sink through it. This class bakes the exact vertex heights for the
 * meadow band and performs the same diagonal split as `buildGroundGrid()`, so a
 * blade root and the visible sand agree.
 *
 * The grid is graded (see `groundColumnPositions` / `groundRowPositions`), so the
 * lookup binary-searches the column and row positions instead of assuming a
 * uniform spacing.
 */
export class RenderedGroundHeight {
  private readonly xs: number[];
  private readonly zs: number[];
  private readonly heights: Float32Array;
  private readonly zMin: number;
  private readonly zMax: number;

  constructor(zMin = -0.46, zMax = 0.46) {
    const allZ = groundRowPositions();
    let first = 0;
    while (first + 1 < allZ.length && allZ[first + 1] < zMin) first++;
    let last = allZ.length - 1;
    while (last > 0 && allZ[last - 1] > zMax) last--;
    this.zs = allZ.slice(first, last + 1);
    this.zMin = this.zs[0];
    this.zMax = this.zs[this.zs.length - 1];
    this.xs = groundColumnPositions();

    const cols = this.xs.length;
    this.heights = new Float32Array(cols * this.zs.length);
    for (let j = 0; j < this.zs.length; j++) {
      const z = this.zs[j];
      for (let i = 0; i < cols; i++) {
        this.heights[j * cols + i] = beachHeight(this.xs[i], z);
      }
    }
  }

  /** Height in km of the triangle actually rasterised by the terrain mesh. */
  heightAt(x: number, z: number): number {
    const xs = this.xs;
    let lo = 0;
    let hi = xs.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= x) lo = mid;
      else hi = mid;
    }
    const i = lo;
    const u = Math.min(Math.max((x - xs[i]) / (xs[i + 1] - xs[i]), 0), 1);

    const zc = Math.min(Math.max(z, this.zMin), this.zMax);
    let zlo = 0;
    let zhi = this.zs.length - 1;
    while (zhi - zlo > 1) {
      const mid = (zlo + zhi) >> 1;
      if (this.zs[mid] <= zc) zlo = mid;
      else zhi = mid;
    }
    const j = zlo;
    const v = Math.min((zc - this.zs[j]) / (this.zs[j + 1] - this.zs[j]), 1);

    const cols = xs.length;
    const a = this.heights[j * cols + i];
    const b = this.heights[j * cols + i + 1];
    const c = this.heights[(j + 1) * cols + i];
    const d = this.heights[(j + 1) * cols + i + 1];

    // buildGroundGrid() splits the quad from (x1,z0) to (x0,z1):
    // lower-left triangle a-c-b, upper-right b-c-d.
    if (u + v <= 1) return a + (b - a) * u + (c - a) * v;
    return b * (1 - v) + c * (1 - u) + d * (u + v - 1);
  }
}
