/** Deterministic, allocation-free noise helpers for the massif runtime. */

export function mulberry32(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hash2(x: number, z: number) {
  const n = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

export function noise2(x: number, z: number) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return (a + (b - a) * ux) * (1 - uz) + (c + (d - c) * ux) * uz;
}

export function fbm2(x: number, z: number, octaves = 4) {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let px = x;
  let pz = z;
  for (let i = 0; i < octaves; i++) {
    sum += noise2(px, pz) * amp;
    norm += amp;
    amp *= 0.5;
    px = px * 2.03 + 7.1;
    pz = pz * 2.01 + 3.3;
  }
  return sum / norm;
}

/** Ridged noise: sharp creases instead of rounded fBm blobs. */
export function ridged2(x: number, z: number, octaves = 5) {
  let sum = 0;
  let amp = 0.55;
  let norm = 0;
  let px = x;
  let pz = z;
  for (let i = 0; i < octaves; i++) {
    const n = 1 - Math.abs(2 * noise2(px, pz) - 1);
    sum += n * n * amp;
    norm += amp;
    amp *= 0.52;
    // Per-octave domain warp prevents all octaves from stacking into a comb.
    px = px * 2.07 + noise2(px * 0.37 + 11.3, pz * 0.37 + 4.1) * 0.28;
    pz = pz * 2.01 + noise2(px * 0.31 + 3.7, pz * 0.31 + 9.2) * 0.28;
  }
  return sum / norm;
}

export function clamp(v: number, lo: number, hi: number) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function saturate(v: number) {
  return clamp(v, 0, 1);
}

/**
 * GLSL-style smoothstep. Deliberately supports e0 > e1: several masks use a
 * descending range to fade a feature out as height/slope increases.
 */
export function smoothstep(e0: number, e1: number, x: number) {
  const d = e1 - e0;
  const t = saturate(d === 0 ? (x < e0 ? 0 : 1) : (x - e0) / d);
  return t * t * (3 - 2 * t);
}

export function mix(a: number, b: number, t: number) {
  return a + (b - a) * t;
}
