import * as THREE from "three";

/**
 * Offshore water geometry: a square annulus whose ring spacing grows
 * geometrically from a few metres at the seam with the dense patch out to a few
 * hundred metres at the fog limit.
 *
 * Why not the plane it used to be: the old far shell was a uniform 20 m lattice
 * over 12 km. A 20 m cell carries a 48 m crossing swell with 2.4 samples per
 * wavelength, so its crests came out as long straight facets that read as
 * scratched rails lying on the sea. The patch then had to be amplitude-flattened
 * near the camera to hide the facets, which left a dead calm band under the
 * horizon and a visible rectangle where the two shells met.
 *
 * An annulus spends its vertices where the eye can actually resolve them: ~5 m
 * cells at the inner edge (matching a cell the dense patch would have at that
 * distance) and half a kilometre at 26 km, where a cell is far below a pixel.
 * Every ring carries the same number of samples, so consecutive rings connect
 * one-to-one: a single connected surface, no internal seam, no resampling.
 *
 * `aCell` is the local grid spacing in metres. The vertex shader uses it to fade
 * out wave components the grid cannot resolve, which is what keeps the surface
 * from aliasing into facets as the rings grow.
 */
export interface OffshoreGridOptions {
  /** half size of the inner square, km */
  inner: number;
  /** half size of the outer square, km */
  outer: number;
  /** number of rings */
  rings: number;
  /** vertices per ring, a multiple of 4 */
  samples: number;
}

export function buildOffshoreGrid({
  inner,
  outer,
  rings,
  samples,
}: OffshoreGridOptions): THREE.BufferGeometry {
  const perim = 8; // a square's perimeter is 8x its half size
  const verts = (rings + 1) * samples;
  const pos = new Float32Array(verts * 3);
  const cell = new Float32Array(verts);
  const ratio = Math.pow(outer / inner, 1 / rings);

  let v = 0;
  for (let k = 0; k <= rings; k++) {
    const r = inner * Math.pow(ratio, k);
    // Ring spacing and arc spacing are both sampling limits; the coarser one is
    // what the surface can actually represent.
    const spacing = r * (ratio - 1);
    const arc = (perim * r) / samples;
    const cellM = Math.max(spacing, arc) * 1000;

    for (let i = 0; i < samples; i++) {
      const u = i / samples;
      const side = Math.floor(u * 4);
      const f = u * 4 - side;
      const a = f * 2 - 1;
      let x = 0;
      let z = 0;
      if (side === 0) {
        x = a * r;
        z = -r;
      } else if (side === 1) {
        x = r;
        z = a * r;
      } else if (side === 2) {
        x = -a * r;
        z = r;
      } else {
        x = -r;
        z = -a * r;
      }
      pos[v * 3] = x;
      pos[v * 3 + 1] = 0;
      pos[v * 3 + 2] = z;
      cell[v] = cellM;
      v++;
    }
  }

  const idx = new Uint32Array(rings * samples * 6);
  let o = 0;
  for (let k = 0; k < rings; k++) {
    const r0 = k * samples;
    const r1 = (k + 1) * samples;
    for (let i = 0; i < samples; i++) {
      const j = (i + 1) % samples;
      const a = r0 + i;
      const b = r0 + j;
      const c = r1 + i;
      const d = r1 + j;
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
  geo.setAttribute("aCell", new THREE.BufferAttribute(cell, 1));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));

  // The annulus is generated in the XZ plane facing +Y. Verify the winding
  // instead of trusting the loop order above, and flip if it came out inverted
  // (a flipped sea is silently culled and the horizon shows sky).
  const p = geo.getAttribute("position").array as Float32Array;
  const ax = p[idx[0] * 3];
  const az = p[idx[0] * 3 + 2];
  const bx = p[idx[1] * 3];
  const bz = p[idx[1] * 3 + 2];
  const cx = p[idx[2] * 3];
  const cz = p[idx[2] * 3 + 2];
  const cross = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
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
