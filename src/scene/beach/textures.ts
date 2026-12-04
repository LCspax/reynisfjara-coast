import * as THREE from "three";

/**
 * Baked, tileable detail textures for the coast.
 *
 * Resolution matters here: these are sampled at very different world scales
 * (foam lace down to centimetres, caustic cells around a metre, ripples from
 * centimetres to tens of metres), so 1k bakes are the minimum that survives a
 * close-up. All generators are exactly periodic on the [0,1] tile; a seam in any
 * of them shows up as a straight line on the seabed.
 *
 * Channels
 *   foam      R = torn lace, G = large breakup mask, B = fine bubbles
 *   caustic   R/G = two cell networks, B = large-scale patch mask
 *   waveNormal RGB = tangent-space ripple normal (0.5,0.5,0.5 encoding)
 */

function tileHash(x: number, y: number, seed: number) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Value noise that tiles exactly over [0,1) with `period` cells. */
function tileValue(u: number, v: number, period: number, seed: number) {
  const px = u * period;
  const py = v * period;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const su = fx * fx * (3 - 2 * fx);
  const sv = fy * fy * (3 - 2 * fy);
  const wrap = (value: number) => ((value % period) + period) % period;
  const h = (a: number, b: number) => tileHash(wrap(a), wrap(b), seed);
  const a = h(ix, iy);
  const b = h(ix + 1, iy);
  const c = h(ix, iy + 1);
  const d = h(ix + 1, iy + 1);
  const top = a + (b - a) * su;
  const bot = c + (d - c) * su;
  return top + (bot - top) * sv;
}

/** Value noise with independent periods on U and V (tiles on both axes). */
function tileValue2(u: number, v: number, pu: number, pv: number, seed: number) {
  const px = u * pu;
  const py = v * pv;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const su = fx * fx * (3 - 2 * fx);
  const sv = fy * fy * (3 - 2 * fy);
  const wrap = (value: number, period: number) => ((value % period) + period) % period;
  const h = (a: number, b: number) => tileHash(wrap(a, pu), wrap(b, pv), seed);
  const a = h(ix, iy);
  const b = h(ix + 1, iy);
  const c = h(ix, iy + 1);
  const d = h(ix + 1, iy + 1);
  const top = a + (b - a) * su;
  const bot = c + (d - c) * su;
  return top + (bot - top) * sv;
}

/**
 * Tiling Worley F1/F2. The cell grid wraps on `period`, so the network of cell
 * boundaries is seamless. F2-F1 is near zero on the borders, which is exactly
 * the ridge caustics are made of.
 */
function worleyF1F2(u: number, v: number, period: number, seed: number) {
  const px = u * period;
  const py = v * period;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  let f1 = 1e9;
  let f2 = 1e9;
  const wrap = (value: number) => ((value % period) + period) % period;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const cx = ix + dx;
      const cy = iy + dy;
      const wx = wrap(cx);
      const wy = wrap(cy);
      const fx = cx + tileHash(wx, wy, seed);
      const fy = cy + tileHash(wx, wy, seed + 77);
      const ddx = fx - px;
      const ddy = fy - py;
      const d = ddx * ddx + ddy * ddy;
      if (d < f1) {
        f2 = f1;
        f1 = d;
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  return [Math.sqrt(f1), Math.sqrt(f2)];
}

const smoothstep01 = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

function makeTexture(data: Uint8Array, size: number, aniso = 8, mipmaps = true) {
  const t = new THREE.DataTexture(data as unknown as Uint8Array<ArrayBuffer>, size, size, THREE.RGBAFormat);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.minFilter = mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = mipmaps;
  t.anisotropy = aniso;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

/**
 * Foam: torn lace (R), a large-scale patch breakup (G) and a sparse bubble field
 * (B). R is deliberately not saturated: the shader multiplies it into the
 * procedural foam, so a channel that is 90 % white would be useless.
 */
export function buildFoamTexture(size = 1024): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const COS = Math.cos(0.62);
  const SIN = Math.sin(0.62);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;

      // low-frequency domain warp -> torn, non-circular filaments
      const wx = tileValue(u, v, 4, 71) - 0.5;
      const wy = tileValue(u, v, 4, 79) - 0.5;
      const wu = (u + wx * 0.075 + 1) % 1;
      const wv = (v + wy * 0.075 + 1) % 1;

      // rotate a second copy of the noise so filaments cross at an angle
      const ru = wu * COS - wv * SIN;
      const rv = wu * SIN + wv * COS;

      const base =
        tileValue(wu, wv, 6, 11) * 0.42 +
        tileValue(wu, wv, 13, 23) * 0.26 +
        tileValue(ru, rv, 29, 37) * 0.19 +
        tileValue(wu, wv, 57, 53) * 0.13;

      const fine = tileValue(wu, wv, 128, 61);
      const stretch = 0.62 + 0.5 * tileValue(ru, rv, 3, 97);

      // ridged filaments: thin bright crests instead of round blobs
      const ridged = 1 - Math.abs(base * 2 - 1);
      const lace = smoothstep01(0.50, 0.90, ridged * stretch + fine * 0.14);
      const mask = smoothstep01(0.26, 0.78, tileValue(u, v, 3, 131));
      const bubbles = smoothstep01(0.55, 0.82, tileValue(u, v, 96, 151) * 0.65 + tileValue(u, v, 48, 167) * 0.35);

      const o = (y * size + x) * 4;
      data[o] = (lace * 255) | 0;
      data[o + 1] = (mask * 255) | 0;
      data[o + 2] = (bubbles * 255) | 0;
      data[o + 3] = 255;
    }
  }
  return makeTexture(data, size, 8);
}

/**
 * Caustics: two noise-warped Worley cell networks. The useful part of a caustic
 * is the thin bright ridge where two cells meet, which is what F2-F1 gives; the
 * old sum-of-sines version could only ever be a regular lattice.
 *
 * R and G are independent networks (combined in the shader), B is a slow patch
 * mask so the pattern does not cover the whole bottom uniformly.
 */
export function buildCausticTexture(size = 1024): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;

      // tileable domain warp: cells become irregular but the tile still wraps
      const wu = (u + (tileValue(u, v, 3, 41) - 0.5) * 0.14 + 1) % 1;
      const wv = (v + (tileValue(u, v, 3, 43) - 0.5) * 0.14 + 1) % 1;

      const layerA = worleyF1F2(wu, wv, 7, 11);
      const ridgeA = 1 - smoothstep01(0.0, 0.34, layerA[1] - layerA[0]);
      const puffA = Math.pow(1 - Math.min(layerA[0], 1), 3);

      const layerB = worleyF1F2((wu + 0.37) % 1, (wv + 0.61) % 1, 13, 29);
      const ridgeB = 1 - smoothstep01(0.0, 0.30, layerB[1] - layerB[0]);
      const puffB = Math.pow(1 - Math.min(layerB[0], 1), 3);

      const a = Math.pow(Math.min(ridgeA * 1.15 + puffA * 0.30, 1), 1.6);
      const b = Math.pow(Math.min(ridgeB * 1.15 + puffB * 0.25, 1), 1.6);
      const patch = smoothstep01(0.18, 0.82, tileValue(u, v, 5, 211));

      const o = (y * size + x) * 4;
      data[o] = (a * (0.45 + 0.55 * patch) * 255) | 0;
      data[o + 1] = (b * (0.45 + 0.55 * patch) * 255) | 0;
      data[o + 2] = (patch * 255) | 0;
      data[o + 3] = 255;
    }
  }
  return makeTexture(data, size, 8);
}

/**
 * Tileable wind-ripple normal map. Heights come from a sum of anisotropic,
 * integer-period value-noise octaves (long creases across the wind, short chop
 * along it) so the tile wraps on both axes. Five octaves at 1k keep the ripples
 * sharp in close-ups; the shader additionally samples it at three scales and
 * domain-warps the UVs to break the repeat.
 */
export function buildWaveNormalTexture(size = 1024): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const heights = new Float32Array(size * size);

  const heightAt = (u: number, v: number) => {
    let n = 0;
    n += tileValue2(u, v, 19, 7, 311) * 0.28;
    n += tileValue2(u, v, 43, 17, 317) * 0.23;
    n += tileValue2(u, v, 97, 41, 331) * 0.19;
    n += tileValue2(u, v, 199, 89, 337) * 0.16;
    n += tileValue2(u, v, 389, 173, 347) * 0.14;
    return n;
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      heights[y * size + x] = heightAt(x / size, y / size);
    }
  }

  const wrapIndex = (i: number) => ((i % size) + size) % size;
  const strength = 0.55;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xl = heights[y * size + wrapIndex(x - 1)];
      const xr = heights[y * size + wrapIndex(x + 1)];
      const yd = heights[wrapIndex(y - 1) * size + x];
      const yu = heights[wrapIndex(y + 1) * size + x];
      const nx = (xl - xr) * size * strength;
      const ny = (yd - yu) * size * strength;
      const nz = 1;
      const len = Math.hypot(nx, ny, nz);
      const o = (y * size + x) * 4;
      data[o] = ((nx / len) * 0.5 + 0.5) * 255;
      data[o + 1] = ((ny / len) * 0.5 + 0.5) * 255;
      data[o + 2] = ((nz / len) * 0.5 + 0.5) * 255;
      data[o + 3] = 255;
    }
  }
  return makeTexture(data, size, 16);
}

/**
 * Bubble field for *broken* wave foam. The photographic Foam001 map reads as torn
 * lace on an active crest, but the foam left after the wave collapses is a raft of
 * small round bubbles; sampling the same lace there looked wrong. This bake is a
 * tileable Voronoi: thin bright rims around dark cells, plus fills and a couple of
 * scales, so the residual foam can keep its own texture.
 *
 * Channels: R = bubble rims/fill, G = large cluster breakup, B = fine bubbles.
 */
export function buildBubbleTexture(size = 1024): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);

  const bubbleLayer = (u: number, v: number, period: number, seed: number) => {
    const f = worleyF1F2(u, v, period, seed);
    const d = f[0];
    const ring = smoothstep01(0.24, 0.34, d) * (1 - smoothstep01(0.40, 0.49, d));
    const fill = (1 - smoothstep01(0.08, 0.47, d)) * 0.38;
    return Math.min(1, ring * 0.85 + fill);
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;
      // slight domain warp: perfectly round Voronoi bubbles look synthetic
      const wu = (u + (tileValue(u, v, 4, 301) - 0.5) * 0.07 + 1) % 1;
      const wv = (v + (tileValue(u, v, 4, 307) - 0.5) * 0.07 + 1) % 1;

      const medium = bubbleLayer(wu, wv, 26, 401);
      const small = bubbleLayer((wu + 0.37) % 1, (wv + 0.61) % 1, 61, 409);
      const fine = bubbleLayer((wu + 0.71) % 1, (wv + 0.23) % 1, 113, 419);
      const cluster = smoothstep01(0.20, 0.80, tileValue(u, v, 5, 431));

      const r = Math.min(1, medium * 0.58 + small * 0.32 + fine * 0.10);
      const o = (y * size + x) * 4;
      data[o] = (r * 255) | 0;
      data[o + 1] = (cluster * 255) | 0;
      data[o + 2] = (fine * 255) | 0;
      data[o + 3] = 255;
    }
  }
  return makeTexture(data, size, 8);
}
