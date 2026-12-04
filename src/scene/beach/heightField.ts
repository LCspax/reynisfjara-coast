import * as THREE from "three";
import { TERRAIN_SIZE, H_MIN, H_MAX, H_SPAN } from "./constants";
import { REYNISFJARA_DEM_BASE64, REYNISFJARA_DEM_SIZE } from "./reynisfjaraDem";
import { COAST_OFFSET_KM, COAST_Z_HALF } from "./coastLine";

/**
 * CPU-side height field. The same values are baked into a two-byte RGBA8
 * texture which the shaders decode; keeping one source of truth is what makes
 * the waterline identical for the terrain pass and the water pass.
 */

function hash2(x: number, y: number) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function vnoise(x: number, y: number) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  return (a + (b - a) * u) + ((c + (d - c) * u) - (a + (b - a) * u)) * v;
}

function fbm(x: number, y: number, oct = 4) {
  let s = 0;
  let a = 0.5;
  let n = 0;
  for (let i = 0; i < oct; i++) {
    s += vnoise(x, y) * a;
    n += a;
    a *= 0.5;
    x *= 2.03;
    y *= 2.01;
  }
  return s / n;
}

const smoothstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/**
 * Real coastline offset, km (+X seaward), interpolated from the zero-metre
 * contour of the same DEM that supplies the mountain. The old `fbm(z)` meander
 * was a decorative wave: it had no relationship to the actual bay, headland or
 * black-sand spit. This curve moves the whole beach in plan without touching the
 * cross-shore profile, so the swash/SDF solution remains one-dimensional and
 * monotonic at the waterline.
 */
export function coastOffsetAt(z: number): number {
  const u = Math.min(1, Math.max(0, z / (2 * COAST_Z_HALF) + 0.5));
  const f = u * (COAST_OFFSET_KM.length - 1);
  const i = Math.min(COAST_OFFSET_KM.length - 2, Math.floor(f));
  const t = f - i;
  return COAST_OFFSET_KM[i] * (1 - t) + COAST_OFFSET_KM[i + 1] * t;
}

/**
 * Real terrain around Reynisfjara. The 3 km DEM is used only inland of the
 * beach and only within the baked square; the swash zone stays on the analytic
 * foreshore profile that the waterline and surf phase were solved against.
 */
let demData: Uint16Array | null = null;
function demHeight(x: number, z: number): number {
  if (!demData) {
    const bin = atob(REYNISFJARA_DEM_BASE64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    demData = new Uint16Array(bytes.buffer);
  }
  const n = REYNISFJARA_DEM_SIZE;
  const fx = Math.min(Math.max((x / TERRAIN_SIZE + 0.5) * (n - 1), 0), n - 1);
  const fz = Math.min(Math.max((z / TERRAIN_SIZE + 0.5) * (n - 1), 0), n - 1);
  const i0 = Math.floor(fx);
  const j0 = Math.floor(fz);
  const i1 = Math.min(i0 + 1, n - 1);
  const j1 = Math.min(j0 + 1, n - 1);
  const tx = fx - i0;
  const tz = fz - j0;
  const a = demData[j0 * n + i0];
  const b = demData[j0 * n + i1];
  const c = demData[j1 * n + i0];
  const d = demData[j1 * n + i1];
  const q = (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
  return (q / 65535) * 0.500; // km
}

/**
 * Beach profile: ~4.5% seaward foreshore, ~1.8% inland, a meandering shoreline
 * and dune relief suppressed in the swash zone. Must stay in sync with
 * SLOPE_SEAWARD / SLOPE_INLAND in constants.ts.
 */
export function beachHeight(x: number, z: number): number {
  // `x - coast(z)` is the cross-shore coordinate. Because the coast curve is
  // baked from the real zero contour, the wet sand now follows the actual bay
  // instead of a decorative fbm wave, while every downstream term still sees a
  // 1-D profile and therefore a single, well-defined waterline.
  const xs = x - coastOffsetAt(z);

  let base: number;
  if (xs > 0) {
    base = -xs * 0.045;
    // Submerged bar + trough: the beach must not continue as one straight
    // 4.5 % ramp under water. The bar makes the surf break in a visible line and
    // gives the underwater sand a readable slope (shallow crest -> deeper gut).
    const xm = xs * 1000.0; // metres offshore
    const bar = Math.exp(-Math.pow((xm - 30.0) / 16.0, 2.0)) * 0.0010;
    const trough = -Math.exp(-Math.pow((xm - 70.0) / 24.0, 2.0)) * 0.0005;
    base += bar + trough;
  } else {
    base = -xs * 0.018;
    base = Math.min(base, 0.019);
  }

  const relief = (fbm(x * 6.0, z * 6.0, 4) - 0.5) * 0.0026;
  // The relief must not be allowed anywhere near the waterline.
  //
  // The relief is 2.6 m tall and its finest octave has a 20 m wavelength, so
  // its SLOPE reaches ~10 %. The foreshore's own slope is 1.8 %. Inside the old
  // 60 m ramp the relief therefore dominated the profile: the effective slope
  // changed sign, the height oscillated through zero over a 40 m band instead of
  // crossing it once, and the "shoreline" became a CLOUD of zero texels.
  //
  // Everything that reads the shore reads that zero set: the baked distance
  // field measured the distance to the cloud (so 60 m inland read as 37 m), its
  // gradient swung by more than 60 degrees over tens of metres, and the break
  // line - which is located by walking along that normal - jumped around by up
  // to 70 m. The surf phase is a function of the break line, so the phase became
  // a discontinuous function of position, and the waterline's timing changed from
  // one metre of beach to the next. That is the "waterline does not follow the
  // wave" bug, and it was in the TERRAIN, not in the surf model.
  //
  // Pushing the relief out to 40 m inland fixes the contour: near the waterline
  // the profile is a clean 1.8 % ramp that crosses zero exactly once, and the
  // dune relief starts where a berm actually is.
  const reliefMask = smoothstep(0.038, 0.17, Math.abs(xs));
  const ripple = Math.sin(xs * 34.0 + fbm(x * 2.0, z * 2.0, 2) * 6.0) * 0.00016 * reliefMask;

  let h = base + relief * reliefMask + ripple;

  // Reynisfjall's tuff wall, from the AWS Terrarium DEM centred on the beach.
  // The blend starts 100 m inland so the last low dune ridge hands over to the
  // real cliff instead of the flat 19 m plateau the analytic profile used to end
  // on. Outside the 3 km data set `beachHeight` clamps z, so the massif has to
  // have fallen back to the coastal plain *before* the plate edge - otherwise it
  // would run to the horizon as an infinite wall.
  //
  // THE LATERAL FADE IS THE "断面". It used to run smoothstep(1.35, 1.02, |z|),
  // i.e. 285 m of real mountain dropped to a 19 m plain across 330 m: a 61 %
  // escarpment, measured, standing in the middle of the shore at z = 1.1 km with
  // nothing geological about it. Widening the band to the full half-plate
  // (0.92 -> 1.50, 580 m) turns the same drop into a 17 % headland flank, which
  // is what this coast does in reality: the massif tapers into the sea rather
  // than ending in a wall.
  if (xs < -0.07 && Math.abs(z) < 1.5) {
    const lateral = smoothstep(1.5, 0.92, Math.abs(z));
    const real = demHeight(x, z);
    // The DEM is ~5.9 m at the baked resolution and the source tiles are ~4.3 m,
    // so a 300 m tuff wall has almost no silhouette at walking distance. The AWS
    // data for this particular square is also a gently rolling plateau, not the
    // sharp face the photographs show: whole hundreds of metres run at 1-2 %
    // grade, so the ridge line is smooth no matter how finely it is sampled.
    //
    // Four ridged octaves. Ridged noise (1 - |2n-1|) is the right primitive here
    // because it produces creases - gullies and the shoulders between them -
    // instead of the rounded blobs plain fbm gives.
    //   1.6/km  -> ~630 m  massif shoulders                 +-22 m
    //   3.4/km  -> ~290 m  broad gullies and buttresses     +-26 m
    //   11 /km  -> ~90 m   secondary spurs                  +-11 m
    // There is deliberately NO 30 m octave any more. The ground grid rows are
    // 10 m apart along z, and the shading normal is a finite difference with a
    // radius that has to grow with distance, so a 29 m ridge was sampled below
    // its own Nyquist limit at range and beat against the difference operator:
    // the result was a set of evenly spaced vertical stripes running down every
    // distant face. A feature the geometry and the normal both have to
    // undersample is worse than no feature.
    const ridgeM = 1.0 - Math.abs(2.0 * fbm(x * 1.6, z * 1.3, 4) - 1.0);
    const ridgeA = 1.0 - Math.abs(2.0 * fbm(x * 3.4, z * 2.6, 4) - 1.0);
    const ridgeB = 1.0 - Math.abs(2.0 * fbm(x * 11.0, z * 9.0, 3) - 1.0);
    // Signed offsets around each ridge mean: real slopes lose material along the
    // fall line, so the crease pulls the surface DOWN relative to the shoulder.
    // Using only positive offsets made the added relief read as uniform crust.
    //
    // The 90 m spur is the strongest of the three: after the DEM repair the massif
    // is continuous but almost featureless, and at 700 m a 290 m buttress only
    // modulates the grade by 10 %. 0.030 puts the spurs at +-18 m over 91 m, i.e.
    // a 39 % grade change - enough to break the silhouette into ribs. It cannot go
    // finer: the shading normal is a 22 m difference at range, so anything under
    // ~90 m is below its Nyquist limit and beats into stripes.
    const reliefDetail =
      (ridgeM - 0.56) * 0.044 + (ridgeA - 0.56) * 0.052 + (ridgeB - 0.52) * 0.030;
    const detailMask = lateral * smoothstep(0.10, 0.24, -xs) * smoothstep(0.010, 0.055, real);
    // Blend the DEM over the coastal profile with a straight lerp. The old
    // Math.max(h, real + relief) clipped every ridge trough that fell below the
    // 19 m plateau back onto it, which left a hard crease wherever the two
    // crossed - a second, subtler "断面" that ran parallel to the shore.
    const blend = smoothstep(0.10, 0.34, -xs) * lateral;
    h = h + (Math.max(real + reliefDetail * detailMask, h) - h) * blend;
  }
  // Keep every seaward point underwater. Without this the submerged bar plus the
  // millimetre relief can poke a few centimetres above sea level, which the
  // distance field then sees as an island: it grows its own shoreline and the
  // surf model wraps a ring of swash and foam around it, in the middle of the
  // beach. 4 cm of headroom is far below the visual threshold.
  if (xs > 0) return Math.min(h, -0.00004);
  return h;
}

export interface HeightField {
  /**
   * r,g = height (16 bit over H_MIN..H_MAX), b,a = signed distance to the
   * waterline (+ inland, - seaward, 16 bit over DISTANCE_RANGE). One texture
   * carries both because the beach fragment stage has no texture unit to spare
   * for a second field of the same grid - see buildHeightField.
   */
  texture: THREE.DataTexture;
  /** @deprecated Same object as `texture`; the distance lives in b/a now. */
  shoreDistance: THREE.DataTexture;
  /** bilinear height lookup in km, CPU side (camera walking / shoreline) */
  at: (x: number, z: number) => number;
  size: number;
  /** fastest way to read the distance field on the CPU (debug / layout) */
  shoreDistanceAt: (x: number, z: number) => number;
}

export function buildHeightField(res = 2048): HeightField {
  const data = new Uint8Array(res * res * 4);
  const raw = new Float32Array(res * res);

  for (let j = 0; j < res; j++) {
    const z = (j / (res - 1) - 0.5) * TERRAIN_SIZE;
    for (let i = 0; i < res; i++) {
      const x = (i / (res - 1) - 0.5) * TERRAIN_SIZE;
      const h = beachHeight(x, z);
      raw[j * res + i] = h;

      const t = Math.min(1, Math.max(0, (h - H_MIN) / H_SPAN));
      const v = t * 255;
      const hi = Math.floor(v);
      const lo = Math.floor((v - hi) * 255);
      const o = (j * res + i) * 4;
      data[o + 0] = hi;
      data[o + 1] = lo;
      data[o + 2] = 0;
      data[o + 3] = 255;
    }
  }

  const { texData: distanceBytes, cpu: shoreDistanceCpu } = buildDistanceField(raw, res);

  // ---------- one texture, two fields
  //
  // The shore-distance field rides in the height field's BLUE/ALPHA channels
  // instead of a texture of its own. It is the same 2048^2 grid, baked in the
  // same pass, sampled at the same level, so nothing is lost - and the beach
  // fragment stage is at the 16-texture-unit limit of the WebGL2 spec (height,
  // distance, four PBR pairs, foam, bubbles, caustics, wave normals, the cloud
  // weather map, the baked sky cube), which the sun-shadow map would otherwise
  // push it over. Verified against the driver: 17 units fails to validate with
  // "texture image units count exceeds MAX_TEXTURE_IMAGE_UNITS(16)".
  for (let o = 0; o < res * res; o++) {
    const po = o * 4;
    data[po + 2] = distanceBytes[po];
    data[po + 3] = distanceBytes[po + 1];
  }

  const texture = new THREE.DataTexture(data, res, res, THREE.RGBAFormat);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;

  /**
   * Bilinear height lookup, km.
   *
   * Outside the baked square the field is CONTINUED, never truncated. Returning
   * H_MIN here (the old behaviour) wrapped the whole plate in a -120 m trench,
   * so the coast ended in a wall wherever the field ran out. Clamping is not a
   * compromise: the profile varies with the cross-shore coordinate only, so
   * clamping z reproduces the along-shore continuation exactly, and clamping x
   * saturates the 4.5 % foreshore into deep water and the 1.8 % inland ramp onto
   * the 19 m plateau it already flattens to at 1.05 km.
   */
  const at = (x: number, z: number) => {
    const fx = Math.min(Math.max((x / TERRAIN_SIZE + 0.5) * (res - 1), 0), res - 1);
    const fz = Math.min(Math.max((z / TERRAIN_SIZE + 0.5) * (res - 1), 0), res - 1);
    const i0 = Math.floor(fx);
    const j0 = Math.floor(fz);
    const i1 = Math.min(i0 + 1, res - 1);
    const j1 = Math.min(j0 + 1, res - 1);
    const tx = fx - i0;
    const tz = fz - j0;
    const a = raw[j0 * res + i0];
    const b = raw[j0 * res + i1];
    const c = raw[j1 * res + i0];
    const d = raw[j1 * res + i1];
    return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
  };

  return {
    texture,
    // Same object: the distance field lives in this texture's b/a channels.
    shoreDistance: texture,
    at,
    size: res,
    shoreDistanceAt: (x, z) => {
      // Same continuation rule as `at` above. Returning 0 outside the plate said
      // "this point is exactly on the waterline" over the entire open sea, which
      // is what turned the foam's along-shore material frame into a single
      // stretched line of white lace past the edge of the field.
      const fx = Math.min(Math.max((x / TERRAIN_SIZE + 0.5) * (res - 1), 0), res - 1);
      const fz = Math.min(Math.max((z / TERRAIN_SIZE + 0.5) * (res - 1), 0), res - 1);
      const i0 = Math.floor(fx);
      const j0 = Math.floor(fz);
      const i1 = Math.min(i0 + 1, res - 1);
      const j1 = Math.min(j0 + 1, res - 1);
      const tx = fx - i0;
      const tz = fz - j0;
      const a = shoreDistanceCpu[j0 * res + i0];
      const b = shoreDistanceCpu[j0 * res + i1];
      const c = shoreDistanceCpu[j1 * res + i0];
      const d = shoreDistanceCpu[j1 * res + i1];
      return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
    },
  };
}

const DISTANCE_RANGE = 0.256; // km, resolves 4 mm with 16 bits

/**
 * Signed-distance-to-waterline field.
 *
 * The beach profile is almost flat between -60 m and the waterline, so
 * `height / slope` is not a usable cross-shore coordinate: it says a point 25 m
 * inland is 2 m from the sea. We bake the real Euclidean distance to the zero
 * contour here once, and the shaders use it for wetness, foam and residual
 * bands. Two-pass chamfer transform (1 / sqrt(2) costs) is enough for a soft
 * wet band and costs milliseconds.
 */
function buildDistanceField(raw: Float32Array, res: number) {
  const INF = 1e9;
  const dist = new Float32Array(res * res).fill(INF);
  const idx = (i: number, j: number) => j * res + i;

  for (let j = 0; j < res; j++) {
    for (let i = 0; i < res; i++) {
      const h = raw[idx(i, j)];
      if (i + 1 < res) {
        const r = raw[idx(i + 1, j)];
        if (h === 0 || r === 0 || (h > 0) !== (r > 0)) {
          dist[idx(i, j)] = 0;
          dist[idx(i + 1, j)] = 0;
        }
      }
      if (j + 1 < res) {
        const d = raw[idx(i, j + 1)];
        if (h === 0 || d === 0 || (h > 0) !== (d > 0)) {
          dist[idx(i, j)] = 0;
          dist[idx(i, j + 1)] = 0;
        }
      }
    }
  }

  const D = 1;
  const S = Math.SQRT2;
  const relax = (i: number, j: number, di: number, dj: number, w: number) => {
    const ni = i + di;
    const nj = j + dj;
    if (ni < 0 || nj < 0 || ni >= res || nj >= res) return;
    const v = dist[idx(ni, nj)] + w;
    if (v < dist[idx(i, j)]) dist[idx(i, j)] = v;
  };

  for (let j = 0; j < res; j++) {
    for (let i = 0; i < res; i++) {
      relax(i, j, -1, 0, D);
      relax(i, j, 0, -1, D);
      relax(i, j, -1, -1, S);
      relax(i, j, 1, -1, S);
    }
  }
  for (let j = res - 1; j >= 0; j--) {
    for (let i = res - 1; i >= 0; i--) {
      relax(i, j, 1, 0, D);
      relax(i, j, 0, 1, D);
      relax(i, j, 1, 1, S);
      relax(i, j, -1, 1, S);
    }
  }

  const cellKm = TERRAIN_SIZE / (res - 1);
  const texData = new Uint8Array(res * res * 4);
  const cpu = new Float32Array(res * res);
  for (let j = 0; j < res; j++) {
    for (let i = 0; i < res; i++) {
      const o = idx(i, j);
      const h = raw[o];
      const km = Math.min(dist[o] * cellKm, DISTANCE_RANGE);
      const signed = h > 0 ? km : h < 0 ? -km : 0;
      cpu[o] = signed;
      const t = Math.min(1, Math.max(0, signed / DISTANCE_RANGE * 0.5 + 0.5));
      const v = t * 255;
      const hi = Math.floor(v);
      const lo = Math.floor((v - hi) * 255);
      const po = o * 4;
      texData[po] = hi;
      texData[po + 1] = lo;
    }
  }

  // The caller copies these two bytes into the height map's b/a channels; this
  // function no longer owns a texture (see buildHeightField).
  return { texData, cpu };
}