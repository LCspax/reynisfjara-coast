/** Terrain / water constants shared by the CPU height field and the shaders. */
export const TERRAIN_SIZE = 3.0; // km

// The height field only covers TERRAIN_SIZE, but the COAST must not. Sampling
// outside the baked square is a clamp, not a truncation (the profile varies with
// x only, so the along-shore continuation is exact), which means the sand has to
// keep existing as far as the water does or the sea gets drawn over a beach that
// is no longer there. The ground therefore runs out to the haze limit along the
// coast, graded so the extra rows cost less than the dense plate used to.
export const GROUND_Z_FAR = 12.0; // km, half-length along the shore
/** Row spacing of the dense along-shore band, metres. */
export const GROUND_ROW_NEAR = 10;
/** Rows are multiplied by this from one to the next past the dense band. */
export const GROUND_ROW_GROWTH = 1.09;
/** Cross-shore columns over TERRAIN_SIZE. The detailed axis, but 3.9 m was
 * finer than the rasterised sand can show; 5.86 m halves the terrain triangles
 * with no visible change at the waterline. */
export const GROUND_COLS = 512;
export const H_MIN = -0.12; // km
export const H_MAX = 0.42; // km, includes Reynisfjall's real cliff (≈300 m)
export const H_SPAN = H_MAX - H_MIN;
export const SLOPE_SEAWARD = 0.045;
export const SLOPE_INLAND = 0.018;

// The dense patch has to reach past the surf and the seabed fade so the LOD swap
// happens where a cell is already smaller than a pixel of wave. 700 m at 560²
// gives ~1.25 m cells.
export const NEAR_SIZE = 0.7; // km
export const NEAR_SEGS = 560;
export const NEAR_HALF = NEAR_SIZE * 0.5;
/** Grid spacing of the dense patch, metres. Drives its per-vertex LOD filter. */
export const NEAR_CELL = (NEAR_SIZE / NEAR_SEGS) * 1000;

// Offshore shell: a graded square annulus, not a plane. See beach/waterGrid.ts.
// It starts under the dense patch's fade band (0.90 of the half size) and runs
// to the fog limit, so the sea has real geometry all the way to the horizon.
export const FAR_INNER = NEAR_HALF * 0.9; // km
export const FAR_OUTER = 26.0; // km
export const FAR_RINGS = 320;
export const FAR_SAMPLES = 512; // perimeter vertices per ring (multiple of 4)
