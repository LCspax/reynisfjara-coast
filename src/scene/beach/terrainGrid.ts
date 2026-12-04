import * as THREE from "three";
import {
  TERRAIN_SIZE,
  GROUND_Z_FAR,
  GROUND_ROW_NEAR,
  GROUND_ROW_GROWTH,
  GROUND_COLS,
} from "./constants";

/**
 * Ground geometry for the terrain pass.
 *
 * Two things are graded here, and neither is cosmetic:
 *
 * Along the shore (z) the rows run from the dense band out to ±GROUND_Z_FAR. The
 * beach profile in this scene varies with the cross-shore coordinate only, apart
 * from a ±20 m meander on a ~900 m wavelength, so along-shore resolution buys
 * nothing: 16 m rows already give the meander 56 samples per wavelength. What it
 * does buy is that the sand no longer stops at ±1.5 km. The height field and the
 * shore distance field both clamp there (see heightField.ts), so the coast
 * carries on unchanged while the water keeps going to 26 km - and a plate that
 * ended at 1.5 km left the sea being drawn over open sky past that line.
 *
 * Across the shore (x) the columns stay uniform at 5.86 m over the full
 * TERRAIN_SIZE. This is the axis that carries every visible feature - the 4.5 %
 * foreshore, the submerged bar, the waterline - so it is the one axis that must
 * stay dense.
 *
 * The vertex shader takes its height from the same texture the water samples, so
 * this geometry only has to supply where in the xz plane each vertex is; y stays
 * 0 in the buffer.
 */
export function buildGroundGrid(): THREE.BufferGeometry {
  const xs = groundColumnPositions();
  const zs = groundRowPositions();

  const cols = xs.length;
  const verts = cols * zs.length;
  const pos = new Float32Array(verts * 3);
  let v = 0;
  for (let j = 0; j < zs.length; j++) {
    const z = zs[j];
    for (let i = 0; i < cols; i++) {
      pos[v * 3] = xs[i];
      pos[v * 3 + 1] = 0;
      pos[v * 3 + 2] = z;
      v++;
    }
  }

  const idx = new Uint32Array((cols - 1) * (zs.length - 1) * 6);
  let o = 0;
  for (let j = 0; j < zs.length - 1; j++) {
    const r0 = j * cols;
    const r1 = (j + 1) * cols;
    for (let i = 0; i < cols - 1; i++) {
      const a = r0 + i;
      const b = r0 + i + 1;
      const c = r1 + i;
      const d = r1 + i + 1;
      // +Y facing: (a, c, b) winds clockwise seen from above, same convention as
      // the offshore annulus in waterGrid.ts.
      idx[o++] = a;
      idx[o++] = c;
      idx[o++] = b;
      idx[o++] = b;
      idx[o++] = c;
      idx[o++] = d;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));

  // Do not trust the loop order: a ground plane facing down is invisible from
  // above, and that reads as "the beach vanished" rather than as a winding bug.
  const p = pos;
  const cross =
    (p[idx[1] * 3] - p[idx[0] * 3]) * (p[idx[2] * 3 + 2] - p[idx[0] * 3 + 2]) -
    (p[idx[1] * 3 + 2] - p[idx[0] * 3 + 2]) * (p[idx[2] * 3] - p[idx[0] * 3]);
  if (cross > 0) {
    for (let i = 0; i < idx.length; i += 3) {
      const t = idx[i + 1];
      idx[i + 1] = idx[i + 2];
      idx[i + 2] = t;
    }
    geo.getIndex()!.needsUpdate = true;
  }

  return geo;
}

/**
 * Cross-shore column positions, km, ascending.
 *
 * The swash zone follows the real coast offset, which spans about -0.5..+0.18 km
 * along z, so the dense band has to cover that whole range plus a margin. Inland
 * of it (the background massif) and seaward of it the columns grow geometrically:
 * those are one silhouette and a flat sea floor on screen, and they were the
 * majority of the old uniform 768-column grid.
 */
export function groundColumnPositions(): number[] {
  const half = TERRAIN_SIZE * 0.5;
  const step = TERRAIN_SIZE / GROUND_COLS;
  const denseMin = -0.62;
  const denseMax = 0.32;
  const n = Math.max(2, Math.round((denseMax - denseMin) / step));
  const centre: number[] = [];
  for (let i = 0; i <= n; i++) centre.push(denseMin + ((denseMax - denseMin) * i) / n);

  const outward = (from: number, to: number): number[] => {
    const out: number[] = [];
    let x = from;
    let d = step;
    for (;;) {
      const next = x + d;
      if (next >= to) break;
      out.push(next);
      x = next;
      d *= 1.12;
    }
    out.push(to);
    return out;
  };

  const right = outward(denseMax, half);
  const left = outward(-denseMin, half)
    .map((v) => -v)
    .reverse();
  return [...left, ...centre, ...right];
}

/**
 * Along-shore row positions, km, ascending.
 *
 * Rows are dense only across the band the eye can resolve (the near beach), then
 * grow geometrically to the plate edge and again out to the far apron. The old
 * uniform 10 m rows ran all the way to +-1.5 km, which put ~300 rows under a
 * background massif that is one silhouette on screen.
 */
export function groundRowPositions(): number[] {
  const half = TERRAIN_SIZE * 0.5;
  const step = GROUND_ROW_NEAR / 1000;
  const denseHalf = 0.5;
  const n = Math.max(2, Math.round((2 * denseHalf) / step));
  const centre: number[] = [];
  for (let i = 0; i <= n; i++) centre.push(-denseHalf + ((2 * denseHalf) * i) / n);

  /** Ascending magnitudes from `from` to `to`, starting at `first` km. */
  const outward = (from: number, to: number, growth: number, first = step): number[] => {
    const out: number[] = [];
    let z = from;
    let d = first;
    for (;;) {
      const next = z + d;
      if (next >= to) break;
      out.push(next);
      z = next;
      d *= growth;
    }
    out.push(to);
    return out;
  };

  const near = outward(denseHalf, half, 1.12);
  const farStep = near.length > 0 ? Math.min(0.18, near[near.length - 1] - (near.length > 1 ? near[near.length - 2] : denseHalf)) : step;
  const far = outward(half, GROUND_Z_FAR, GROUND_ROW_GROWTH, Math.max(step, farStep));

  const neg = near.map((v) => -v).reverse();
  const farNeg = far.map((v) => -v).reverse();
  return [...farNeg, ...neg, ...centre, ...near, ...far];
}
