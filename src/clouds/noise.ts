/**
 * CPU-side procedural noise baking for the volumetric cloud system.
 *
 * Produces two GPU textures:
 *   - Data3DTexture  RGBA8,  R = Perlin FBM, G/B/A = Worley F1 FBM at 3 frequencies
 *   - DataTexture    RGBA8,  R = weather/coverage FBM  (2D, tiling)
 *
 * Everything is deterministic for a given seed, so the baked result is identical
 * across reloads. Baking runs once at startup (~1-3 s for 64^3 in JS).
 */

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const smooth = (t: number) => t * t * (3 - 2 * t);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 32-bit integer hash -> [0,1). Used for Worley feature points (tile-aware). */
function hashInt(x: number, y: number, z: number, seed: number) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647) ^ Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * Tiling Worley (cellular) F1 noise.
 * `period` is the cell count across the unit cube, so the result tiles seamlessly
 * when sampled with wrapping coordinates in [0,1).
 */
function worley3D(x: number, y: number, z: number, period: number, seed: number) {
  const px = x * period;
  const py = y * period;
  const pz = z * period;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const iz = Math.floor(pz);

  let minDist = 1e9;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cx = ix + dx;
        const cy = iy + dy;
        const cz = iz + dz;
        // wrap cell coords into [0,period) so the volume tiles
        const wx = ((cx % period) + period) % period;
        const wy = ((cy % period) + period) % period;
        const wz = ((cz % period) + period) % period;
        // one feature point per cell
        const fx = cx + hashInt(wx, wy, wz, seed);
        const fy = cy + hashInt(wx, wy, wz, seed + 101);
        const fz = cz + hashInt(wx, wy, wz, seed + 202);
        const d = (fx - px) * (fx - px) + (fy - py) * (fy - py) + (fz - pz) * (fz - pz);
        if (d < minDist) minDist = d;
      }
    }
  }
  // normalise: max possible F1 distance in cell units is sqrt(3); typical peak ~1.0
  return clamp01(Math.sqrt(minDist));
}

/** Tiling 3D gradient (Perlin-style) noise, period = 1 lattice cell per unit. */
const PERM = (() => {
  const rnd = mulberry32(1337);
  const p = new Array<number>(512);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = p[i];
    p[i] = p[j];
    p[j] = t;
  }
  for (let i = 0; i < 256; i++) p[i + 256] = p[i];
  return p;
})();

const GRAD = [
  [1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0],
  [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
  [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1],
];

function perlin3D(x: number, y: number, z: number, period: number) {
  const px = x * period;
  const py = y * period;
  const pz = z * period;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const iz = Math.floor(pz);
  const fx = px - ix;
  const fy = py - iy;
  const fz = pz - iz;

  const wrap = (v: number) => ((v % period) + period) % period;
  const g = (dx: number, dy: number, dz: number) => {
    const h = PERM[(PERM[(PERM[wrap(ix + dx) & 255] + (wrap(iy + dy) & 255)) & 255] + (wrap(iz + dz) & 255)) & 255] % 12;
    const gr = GRAD[h];
    return gr[0] * (fx - dx) + gr[1] * (fy - dy) + gr[2] * (fz - dz);
  };

  const u = smooth(fx);
  const v = smooth(fy);
  const w = smooth(fz);

  const x00 = lerp(g(0, 0, 0), g(1, 0, 0), u);
  const x10 = lerp(g(0, 1, 0), g(1, 1, 0), u);
  const x01 = lerp(g(0, 0, 1), g(1, 0, 1), u);
  const x11 = lerp(g(0, 1, 1), g(1, 1, 1), u);

  const y0 = lerp(x00, x10, v);
  const y1 = lerp(x01, x11, v);
  return lerp(y0, y1, w); // roughly [-1,1]
}

function fbmPerlin(x: number, y: number, z: number, basePeriod: number, octaves: number) {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let period = basePeriod;
  for (let i = 0; i < octaves; i++) {
    sum += perlin3D(x, y, z, period) * amp;
    norm += amp;
    amp *= 0.5;
    period *= 2;
  }
  return clamp01((sum / norm) * 0.5 + 0.5);
}

function fbmWorley(x: number, y: number, z: number, basePeriod: number, octaves: number) {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let period = basePeriod;
  for (let i = 0; i < octaves; i++) {
    sum += worley3D(x, y, z, period, 7919 + i * 131) * amp;
    norm += amp;
    amp *= 0.5;
    period *= 2;
  }
  return clamp01(1 - sum / norm); // invert: cells become puffs
}

export interface CloudNoiseOptions {
  size?: number; // 3D texture edge length
  seed?: number;
}

export interface CloudNoiseResult {
  /** Interleaved RGBA Uint8 volume, size^3 * 4. */
  volume: Uint8Array;
  size: number;
  /** 2D weather map, 256x256 RGBA. */
  weather: Uint8Array;
}

export function bakeCloudNoise(opts: CloudNoiseOptions = {}): CloudNoiseResult {
  const size = opts.size ?? 64;
  const inv = 1 / size;

  const volume = new Uint8Array(size * size * size * 4);

  for (let z = 0; z < size; z++) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = (x + 0.5) * inv;
        const v = (y + 0.5) * inv;
        const w = (z + 0.5) * inv;

        // R: Perlin FBM — the billowy base shape
        const perlin = fbmPerlin(u, v, w, 4, 4);
        // G/B/A: Worley FBM at increasing frequency — the erosion detail
        const wLow = fbmWorley(u, v, w, 4, 2);
        const wMid = fbmWorley(u, v, w, 8, 2);
        const wHigh = fbmWorley(u, v, w, 16, 2);

        const o = (z * size * size + y * size + x) * 4;
        // R: perlin billows carved by low-frequency Worley -> cauliflower shape
        const pn = clamp01(((perlin - 0.5) / 0.16) * 0.5 + 0.5);
        const shape = clamp01(pn * 1.18 - (1 - wLow) * 0.62);
        volume[o + 0] = (shape * 255) | 0;
        volume[o + 1] = (wLow * 255) | 0;
        volume[o + 2] = (wMid * 255) | 0;
        volume[o + 3] = (wHigh * 255) | 0;
      }
    }
  }

  // 2D weather map (tiling): clouds clustered in enormous clumps
  const wsize = 256;
  const weather = new Uint8Array(wsize * wsize * 4);
  const rnd = mulberry32((opts.seed ?? 1) * 7717);
  const off = rnd() * 100;
  for (let y = 0; y < wsize; y++) {
    for (let x = 0; x < wsize; x++) {
      const u = (x + 0.5) / wsize;
      const v = (y + 0.5) / wsize;
      const raw = fbmPerlin(u + off, v + off, 0.5, 4, 5);
      const n = clamp01(((raw - 0.5) / 0.1) * 0.5 + 0.5);
      const o = (y * wsize + x) * 4;
      weather[o + 0] = (n * 255) | 0;
      weather[o + 1] = 255;
      weather[o + 2] = 255;
      weather[o + 3] = 255;
    }
  }

  return { volume, size, weather };
}
