import { BEACH_COMMON } from "./shaders";

/**
 * Water pass.
 *
 * Two shells share this shader and this wave model:
 *   - a dense camera-following patch (700 m, 1.25 m cells);
 *   - a graded square annulus that starts under the patch's fade band and runs
 *     to the fog limit (see beach/waterGrid.ts).
 *
 * Wave model: a directional spectrum, evaluated once per vertex.
 *   - ONE coherent groundswell: explicit wavelength, period and direction. It
 *     refracts toward the shore normal as the bottom shallows, and it owns the
 *     breaker/whitewater logic. Only its amplitude is modulated, by a
 *     few-hundred-metre set structure, so it stays one continuous train.
 *   - A crossing swell pair at 0.62 / 0.42 of its length. Long enough to stay
 *     coherent, far enough off-axis to cut the primary crest line into cells.
 *   - A four-component wind sea, spread over +-1 rad. These are the waves that
 *     make the surface read as short-crested rather than as a set of parallel
 *     rulers seen edge-on.
 *   - Every component that shares the swell's frequency band carries a slow,
 *     noisy phase bend, so no crest is a perfect straight line across 20 km.
 *   - Anything shorter than ~4 grid cells is faded out by `aCell` in the vertex
 *     stage and added back as slope in the fragment stage, filtered by the pixel
 *     footprint. Geometry and shading therefore hand over continuously at every
 *     LOD instead of stepping.
 *
 * Crest shape: horizontal orbital displacement, crest sharpening, and a breaker
 * limit that converts clipped crest height into whitewater instead of a taller
 * crest. The normalised combined height reaches the fragment as a varying, so
 * whitewater can never drift off the crest it belongs to.
 */
export const WATER_VERTEX = /* glsl */ `
${BEACH_COMMON}
uniform mat4 uReflMatrix;
// uRadPerPx (radians of view per pixel) now lives in BEACH_COMMON, because the
// fragment stage needs the same number to build a CONTINUOUS pixel footprint
// (beachFootprintM). Declaring it here as well would be a duplicate uniform in
// one stage and the program would not link.
attribute float aCell;
varying vec2 vXZ;
varying float vSurfY;
varying vec3 vNrm;
varying float vShoal;
varying float vBreak;
varying float vCrest;
varying float vWave01;
varying float vCell;
varying float vA0;
varying vec4 vReflUv;
varying vec2 vFlow;
// Swing between "water lying on the sand" and "water that is a wave", resolved
// per fragment. See the hand-over at the end of the vertex main().
varying float vWaveY;
varying float vSheetY;
varying float vDepthW;

/**
 * One spectral component. Lengths are metres, A is the semi-amplitude.
 *
 * footM is how many metres of sea one pixel covers at this vertex, the larger of
 * the grid spacing and the perspective footprint. A component that spans fewer
 * than ~4 pixels cannot be drawn - it samples to a terrace of flat facets, and
 * those facets are what the eye reads as hard-edged bars lying along the crests.
 * The grid term alone never catches this: a 1.25 m cell resolves an 11 m wave
 * perfectly, yet from a 12 m eye that same wave is abutting the horizon and only
 * two pixels wide. Filtering by footM instead of cellM is what removes the
 * terracing without touching the near water.
 *
 * bend is a slow phase meander (radians, +-2). Without it every component is a
 * perfect plane wave out to infinity and the interference pattern is a fixed
 * moire lattice, which is exactly what a ruler-straight crest line looks like
 * when the eye sees the sea edge-on.
 *
 * Crest skew: S + b(S^2 - 1/2) has an exactly zero mean for any b, so sharpening
 * a crest can never lift the mean water level. The swash sheet and the wet band
 * both assume sea level is 0, so that matters.
 */
void addWave(vec2 p, vec2 dir, float wl, float w, float A, float ph0, float bend,
             float footM, float chop, float sharp, inout vec3 dispM, inout vec3 nrm) {
  float fade = 1.0 - smoothstep(0.14, 0.34, footM / max(wl, 1.0));
  if (fade < 0.002 || A < 1e-5) return;
  float k = 6.2831853 / max(wl, 1.0);
  float ph = k * dot(dir, p * 1000.0) - w * uTime + ph0 + bend;
  float S = sin(ph);
  float C = cos(ph);
  float shape = S + 0.5 * sharp * (S * S - 0.5);
  float a = A * fade;
  dispM.y += a * shape;
  dispM.x += chop * a * C * dir.x;
  dispM.z += chop * a * C * dir.y;

  float WA = k * a;
  nrm.x -= dir.x * WA * C;
  nrm.z -= dir.y * WA * C;
  nrm.y -= chop * WA * S;
}

/**
 * Per-component amplitude modulation, on its own seed and its own ~450 m field.
 *
 * Every component scaled by one shared envelope keeps its amplitude RATIO to
 * every other component constant everywhere, and a fixed ratio sum is a fixed
 * interference pattern: a lattice that repeats as far as the eye can see. Giving
 * each component its own slowly varying gain is what makes the sum reorganise
 * itself every few hundred metres, so no two crests have the same neighbours.
 */
float compGain(vec2 xz, float seed) {
  return 0.45 + 1.15 * vnoise(xz * 2.2 + seed);
}

/** Per-component phase meander seed: decorrelated, but stable in world space. */
float compBend(vec2 xz, float seed) {
  return (vnoise(xz * 0.55 + seed) - 0.5) * 4.2;
}

/**
 * Metres of sea covered by one pixel at a point, along the view ray.
 *
 * For a horizontal surface seen from height h, the elevation angle to a point at
 * horizontal range d satisfies tan(theta) = h/d, so d(theta) maps to
 * dd = (h^2 + d^2)/h * dtheta. That is exact, needs no derivatives (which do not
 * exist in a vertex shader), and is what makes the filter view-dependent: at
 * 300 m from a 12 m eye it reports ~17 m/px, so a 120 m swell - which spans
 * three pixels there - is filtered out instead of being sampled into facets.
 */
float footAtV(vec2 p) {
  // One analytic estimate, shared with the fragment stage: "how much ground does
  // one pixel cover at the sea surface here" is the same query the fragment makes
  // at its own surface point, so the geometry filter and the shading filter
  // cannot disagree by a pixel at the shell seam. uRadPerPx lives in
  // BEACH_COMMON now; this is the same formula as footAtV used to spell out.
  return beachFootprintM(vec3(p.x, uSeaLevel, p.y));
}

void main() {
  vec2 wp = position.xz + uOrigin;
  float cellM = aCell;
  // Largest of "what the mesh can draw" and "what a pixel can hold". Both terms
  // matter: the near patch is limited by its cells, the view toward the horizon
  // is limited by perspective long before the mesh runs out of resolution.
  float footV = max(cellM, footAtV(wp));
  vec3 dispM = vec3(0.0);       // metres: XZ = horizontal orbit, Y = height
  vec3 nrm = vec3(0.0, 1.0, 0.0);

  float hM = waterDepthM(wp);
  vShoal = shoalFactor(hM);
  float refr = vShoal * uShoal;

  // Refraction bends the travel direction toward the local shore normal as the
  // bottom shallows. onshoreDir follows the meandering coastline.
  vec2 onshore = onshoreDir(wp);
  vec2 dir = normalize(mix(localSwellDir(wp), onshore, refr));

  // ---------------------------------------------------------------- groundswell
  float k0 = 6.2831853 / max(uSwellWL, 1.0);
  float w0 = 6.2831853 / max(uSwellPeriod, 0.2);
  float env = 0.55 + 0.45 * swellSets(wp, uTime);
  float gain = shoalGain(hM);
  float Araw = uSwellAmp * env * gain;
  // Breaker limit: a crest taller than a fraction of the water under it breaks.
  // The clipped height becomes whitewater (vBreak), not a taller crest.
  float cap = breakerLimit(hM);
  float brk = saturate((Araw - cap) / max(Araw, 0.02));
  // This is the inline twin of addWave(): the groundswell is the one component
  // that also has to publish its phase (for the surf) and its clipped height
  // (for the whitewater), so it is written out instead of called.
  float A0 = min(Araw, cap);
  float fade0 = 1.0 - smoothstep(0.14, 0.34, footV / max(uSwellWL, 1.0));
  A0 *= fade0;
  // The gain is applied to the displacement only: A0 stays the shared reference
  // for the rest of the spectrum, otherwise every component would breathe with
  // the same envelope again.
  float A0p = A0 * (0.80 + 0.40 * vnoise(wp * 1.6 + 44.5));
  float ph0 = k0 * dot(dir, wp * 1000.0) - w0 * uTime + swellBend(wp);
  float S0 = sin(ph0);
  float C0 = cos(ph0);
  float shape0 = S0 + 0.5 * uCrestSharp * (S0 * S0 - 0.5);
  dispM.y += A0p * shape0;
  dispM.x += uCrestChop * A0p * C0 * dir.x;
  dispM.z += uCrestChop * A0p * C0 * dir.y;
  float WA0 = k0 * A0p;
  nrm.x -= dir.x * WA0 * C0;
  nrm.z -= dir.y * WA0 * C0;
  nrm.y -= uCrestChop * WA0 * S0;

  // whitewater is born on the crest peak, not across the whole trough
  vBreak = brk * saturate(shape0 * 0.55 + 0.45);
  vCrest = shape0;

  // Two near-collinear harmonics of the groundswell. ONE plane wave keeps its
  // crests coherent for kilometres: that is the corduroy read, and no amount of
  // cross-sea can hide it because the dominant train is still a perfect grating.
  // Three harmonics a few degrees and a few percent apart in length beat against
  // each other, so every crest gains nodes every few hundred metres and breaks
  // into segments - which is exactly what a real swell looks like.
  for (int i = 0; i < 2; i++) {
    float fi = float(i);
    float offs = i == 0 ? 0.135 : -0.105;
    float wl = uSwellWL * (i == 0 ? 0.87 : 0.78);
    vec2 dh = normalize(mix(vec2(cos(uSwellDir + offs), sin(uSwellDir + offs)), onshore, refr));
    float Ah = A0 * (i == 0 ? 0.26 : 0.18) * compGain(wp, 63.0 + fi * 11.3);
    // deep-water dispersion keeps each harmonic travelling at its own speed, so
    // the beat pattern drifts instead of standing still
    float wh = w0 * sqrt(max(uSwellWL / wl, 0.2));
    addWave(wp, dh, wl, wh, Ah, 1.3 + fi * 2.9, compBend(wp, 63.0 + fi * 11.3),
            footV, uCrestChop * 0.85, uCrestSharp * 0.85, dispM, nrm);
  }

  // ------------------------------------------------------ crossing Atlantic swell
  // Two long crossings, far enough off axis to cut the primary crest line into
  // cells and short enough to be resolved by both meshes near the seam. Without
  // them a single train seen at a grazing angle is a set of parallel rails.
  for (int i = 0; i < 2; i++) {
    float fi = float(i);
    float sgn = i == 0 ? 1.0 : -1.0;
    float ang = uSwellDir + sgn * (i == 0 ? 0.44 : 0.76);
    vec2 dc = normalize(mix(vec2(cos(ang), sin(ang)), onshore, refr * 0.90));
    float wl = uSwellWL * (i == 0 ? 0.62 : 0.42);
    float wc = sqrt(9.81 * 6.2831853 / max(wl, 4.0));
    float Ac = A0 * (i == 0 ? 0.56 : 0.39) * compGain(wp, 9.1 + fi * 13.7);
    addWave(wp, dc, wl, wc, Ac, 2.6 + fi * 5.3, compBend(wp, 9.1 + fi * 13.7),
            footV, uCrestChop * 0.48, uCrestSharp * 0.80, dispM, nrm);
  }

  // ---------------------------------------------------------------- wind sea
  // Four short components spread over a fan around the swell direction, all at
  // the same steepness (a saturated wind sea has a flat slope spectrum). This is
  // the band that gives the surface its short-crested texture: equal-strength
  // crossings on one axis read as a woven grid, a spread band reads as sea.
  // Beyond the mesh's resolving power each one fades out by aCell and the
  // fragment stage takes over, so the horizon does not lose its chop in a step.
  // uMidWL / uMidAmp / uMidDir / uMidSpeed drive this band directly.
  float spread = uMidDir * 2.4;
  for (int i = 0; i < 4; i++) {
    float fi = float(i);
    float offs = i == 0 ? -1.00 : i == 1 ? 0.66 : i == 2 ? -0.36 : 1.18;
    float ang = uSwellDir + offs * spread;
    vec2 dw = normalize(mix(vec2(cos(ang), sin(ang)), onshore, refr * 0.55));
    float wl = uMidWL * (i == 0 ? 1.06 : i == 1 ? 0.71 : i == 2 ? 0.48 : 0.32);
    float wwS = sqrt(9.81 * 6.2831853 / max(wl, 3.0)) * uMidSpeed;
    float Aw = A0 * uMidAmp * (i == 0 ? 0.70 : i == 1 ? 0.52 : i == 2 ? 0.36 : 0.25)
             * compGain(wp, 31.0 + fi * 7.3);
    addWave(wp, dw, wl, wwS, Aw, 4.7 + fi * 3.1, compBend(wp, 31.0 + fi * 7.3),
            footV, uCrestChop * 0.34, uCrestSharp * 0.45, dispM, nrm);
  }

  nrm = normalize(nrm);
  // Combined surface height (groundswell + crossings + wind sea), not just the
  // primary train, normalised by the RMS of the whole spectrum. Drives crest /
  // trough body light and whitecap placement so the short-crested sea is legible
  // even under a nearly uniform overcast sky.
  float hRms = max(A0 * 1.26, 0.05);
  // SOFT saturation, not clamp(). The spectrum sums to roughly three times the
  // groundswell's semi-amplitude, so the normalised height routinely runs past
  // +-1 and clamp() puts a KINK wherever it does. At a grazing angle the whole
  // strip from 30 m to the horizon is two dozen pixels tall, and that kink is a
  // hard horizontal line across the sea - the "jagged cut" that shows the water
  // beyond it. x / (1 + |x|) saturates just as hard at the extremes but has no
  // kink, so the strip stays a gradient.
  float waveRaw = dispM.y / hRms * 0.22;
  vWave01 = 0.5 + 0.5 * (waveRaw / (1.0 + abs(waveRaw)));
  vCell = cellM;
  vA0 = A0;

  // No extra far-field smoothing here any more: every component is already
  // filtered by the local cell size, and the fragment stage filters by pixel
  // footprint. The old blanket "flatten past 260 m" was what made the sea read
  // as a calm grey band under the horizon while the near water still had waves.

  // ---- surf hand-off. The berm and the surf zone are one surface: the bore
  // fades in across the surf zone and out again toward the open sea, so there is
  // no material seam and no second water plane anywhere.
  float aPhase = borePhase(wp);
  float sOffM = offshoreDistance(wp) * 1000.0;
  float surfMix = 1.0 - smoothstep(uSurfWidth * 550.0, uSurfWidth * 1900.0, sOffM);
  // The swell is NOT flattened by surfMix any more. The old
  //   dispM.y *= (1.0 - 0.85 * surfMix);
  // removed 85 % of the wave exactly where it is steepest, over the surf zone, so
  // that whole stretch was a featureless plate: no crest/trough tone in vWave01,
  // no sky occlusion, no macro shape, while the open sea 20 m behind it had all
  // three. The brightness step under the horizon was where the plate stopped. The
  // bore now ADDS to the swell instead of replacing it, and the surf->ocean
  // hand-over is the bore's own smooth fade rather than a change of water type.
  //
  // Nothing punches through the sand: breakerLimit() already caps A0 at ~0.49 of
  // the local depth, wWave fades the whole displacement out through 2..60 cm of
  // water, and the sheetY floor below catches any residual trough. The old kill
  // was hiding the wave, not a hole.

  // The bore: a travelling ridge with a steep leading face. Its slope is what
  // tilts the normal, and the tilt is what makes the barrel read.
  float boreSlope = 0.0;
  float boreY = boreHeight(wp, aPhase, boreSlope) * surfMix;
  dispM.y += boreY;
  vec2 seaward = -onshore;
  nrm.x -= seaward.x * boreSlope * surfMix;
  nrm.z -= seaward.y * boreSlope * surfMix;

  // Whitewater: the swell's own breaker fraction offshore, the bore's front in
  // the surf zone.
  float boreN = saturate(boreY / max(uSurfAmp, 0.05));
  vBreak = max(brk * saturate(shape0 * 0.55 + 0.45) * (1.0 - surfMix),
               boreBreaking(aPhase) * boreN);
  vCrest = shape0 * (1.0 - surfMix) + boreN * 0.6;
  nrm = normalize(nrm);

  // Sand height under this vertex, looked up at the UNDISPLACED position, and the
  // horizontal orbital shear faded out as the water becomes a thin sheet. The
  // sheet is then an exact copy of the beach surface: letting the crest's
  // horizontal displacement shear it meant neighbouring vertices sampled the
  // sand a few centimetres apart, which turned the waterline into a row of hard
  // tilted facets (the "comb" along the edge).
  float sandW = beachHeight(wp);
  float depthW = uSeaLevel - sandW;
  float shearKeep = smoothstep(0.00008, 0.0014, depthW);

  // ---- swash sheet. The water must lie ON the sand, never slice through it.
  float inland = shoreDistance(wp);
  // The sheet ends on the SAME swash tip the terrain film's edge uses. swashStateA().x
  // is SIGNED now: negative is the waterline drained SEAWARD of the still-water
  // line, which is where it sits for the whole back half of every cycle. It must
  // never be reused as a length.
  vec4 swashV = swashStateA(wp, aPhase);
  float tipM = swashV.x * 0.001;               // metres inland of the mean waterline
  // Taper length: the sheet is a skin at the tongue tip and ~80 mm at the mean
  // waterline, over max(tip,0)+0.35 m. The old "reach = tip + 1.2 m" (and its
  // max(reach, 1e-5)) collapsed when the tip went negative, so tIn jumped to 1
  // for every point inland of the still-water line: an 80 mm step in surface
  // height exactly on the mean waterline, which the sand's ~2 mm chord error
  // immediately turned into a broken, faceted edge. Following the ACTUAL signed
  // tip with a floor on the ramp keeps tIn well defined and the film positive.
  float ramp = max(tipM, 0.0) + 0.35;          // metres, continuous in the tip
  float tIn = saturate(1.0 + (inland * 1000.0 - tipM) / ramp);
  // 80 mm at the waterline tapering to 9 mm at the leading edge. The floor
  // matters: the terrain mesh's chord error against the height field is ~2 mm,
  // so a thinner film gets occluded in patches by the sand and the waterline
  // breaks into facets.
  float film = (0.080 * (1.0 - tIn * tIn) + 0.009) * 0.001;   // km
  float sheetY = sandW + film;

  // The sheet and the wave surface are ONE field, not two that get selected
  // between. Fading the whole displacement out by depth keeps every vertex on a
  // continuous height, so no single cell of the grid can straddle a step.
  //
  // This is the whole "leaning plates stacked down the beach" bug. The previous
  // form was a mix(sheetY, waveY, wWave) followed by a max(), which picks a
  // BRANCH per vertex: a vertex shallower than half a metre sat on the sheet, its
  // neighbour a cell seaward sat on the crest, and the boundary between them is
  // quantised to the drawing grid. The water shells follow the camera, so their
  // cells are 1.25 m under the eye and tens of metres near the horizon: the
  // staircase is invisible at the spawn point and grows into stacked rectangular
  // plates the further along the coast the eye looks. Scaling the displacement
  // instead of switching surface removes the branch, so there is nothing left to
  // quantise - the swell just dies away into the film over 2 cm..60 cm of water.
  float wWave = smoothstep(0.00002, 0.00060, depthW);

  vec3 disp = dispM * 0.001 * wWave;
  vec3 wpos = vec3(wp.x + disp.x * shearKeep, uSeaLevel + disp.y, wp.y + disp.z * shearKeep);

  // The sheet is a floor under the water, not a replacement for it. A max() of two
  // continuous fields is continuous, and the crease it can leave is where the
  // wave trough actually reaches the sand, which is where it belongs.
  wpos.y = max(wpos.y, sheetY);

  // Both heights are handed to the fragment stage so the choice between them can
  // be made per FRAGMENT. It used to be made here, and that is the "plates"
  // bug: the swash band is only a couple of metres wide, so on a grid whose cells
  // are tens of metres a whole cell ends up on one side of the choice or the
  // other, and the boundary - which is where "water lying on the sand" turns
  // into "water that is a wave" - becomes a rectangle. Seen along the shore at
  // grazing incidence, a row of those rectangles is exactly the stacked plates.
  // Interpolating both heights and picking per fragment puts the boundary back
  // where it belongs: a smooth curve in world space.
  vWaveY = uSeaLevel + disp.y;
  vSheetY = sheetY;
  vDepthW = depthW;

  // On the sheet the sand slope owns the normal, so the film shades like the
  // beach it is lying on instead of like a glass plate. Keyed on DEPTH rather
  // than on inland distance: the pinned band straddles the waterline, and using
  // the shore coordinate left its seaward half shading off a per-vertex wave
  // normal - a mirror weight that saturates, resolved on a grid, which is the
  // other half of the plates. The sand normal is analytic per fragment and
  // therefore cannot carry any mesh quantisation at all.
  float sheetN = 1.0 - smoothstep(0.00005, 0.00060, depthW);
  float inlandN = smoothstep(0.00001, 0.00060, inland + 0.0006);
  nrm = normalize(mix(nrm, terrainNormal(wp, 0.0015), max(sheetN, inlandN) * 0.92));

  // The fragment stage must see the UNDISPLACED position. Every shore quantity it
  // derives - depth, shore distance, swash phase, foam reach, the foam's material
  // frame - is a property of the coast, not of where this frame's crest happens to
  // have pushed the water surface to. Handing it wpos.xz made the waterline shear
  // sideways on every crest and put the whole shading stack on a coordinate that
  // the waves were moving under it. vFlow still carries the displacement, so
  // texture advection keeps riding the water.
  vXZ = wp;
  vSurfY = wpos.y;
  vNrm = nrm;
  vFlow = disp.xz;
  // Projected position of the FLAT water point in the mirrored camera. The
  // displaced surface must not move this UV. A trough sits below y = 0, so
  // projecting its displaced position lands below the waterline in the
  // reflection target - the half that contains the submerged geometry and the
  // sky holes left where the oblique clip removed it. Sampling there is what
  // painted an upright duplicate of the rocks into every trough. The mirror is
  // defined on the plane, so the plane point owns the lookup; the wave normal
  // still perturbs it in the fragment stage.
  vReflUv = uReflMatrix * vec4(wp.x, uSeaLevel, wp.y, 1.0);
  gl_Position = projectionMatrix * viewMatrix * vec4(wpos, 1.0);
}
`;

export const WATER_FRAGMENT = /* glsl */ `
${BEACH_COMMON}
uniform float uSandVisible;
uniform sampler2D uReflTex;
uniform float uReflStrength;

// ---- screen-space reflection. uSsrTex.rgb is the opaque frame, its alpha the
// linear camera distance (km / 4) of the surface at that pixel; uSsrVP projects
// a km world point into the copy. ONE texture: the colour and the distance the
// march needs travel together, so the water pass samples nothing else.
uniform sampler2D uSsrTex;
uniform mat4 uSsrVP;
uniform float uSsrEnabled;

/**
 * March the reflected ray through the screen-space copy.
 *
 * The march is coarse (a 4 m first step growing 1.32x reaches ~2 km in 24
 * steps), so a hit is detected as a CROSSING of the recorded surface distance,
 * not as proximity to it: at 300-500 m the step is 25-70 m and a proximity shell
 * would be jumped straight over. Rays that leave the frame, cross the water
 * plane, or run past the far end of the march miss, and fall back to the
 * analytic sky - which is what most of the sea shows anyway, since a low eye
 * reflects sky over almost the whole visible ocean.
 */
float ssrTrace(vec3 P, vec3 R, out vec2 hitUv) {
  hitUv = vec2(0.0);
  float stepKm = 0.004;
  vec3 q = P;
  for (int i = 0; i < 24; i++) {
    q += R * stepKm;
    if (q.y < uSeaLevel) return 0.0;
    vec4 clip = uSsrVP * vec4(q, 1.0);
    if (clip.w <= 0.0) return 0.0;
    vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
    float sceneDist = textureLod(uSsrTex, uv, 0.0).a * 4.0;
    if (sceneDist > 0.0001 && length(q - uCamPos) > sceneDist) {
      hitUv = uv;
      return 1.0;
    }
    stepKm *= 1.32;
  }
  return 0.0;
}

varying vec2 vXZ;
varying float vSurfY;
varying vec3 vNrm;
varying float vShoal;
varying float vBreak;
varying float vCrest;
varying float vWave01;
varying float vCell;
varying float vA0;
varying vec4 vReflUv;
varying vec2 vFlow;
varying float vWaveY;
varying float vSheetY;
varying float vDepthW;

/**
 * High-frequency surface texture. Two sources, both only ever touch the normal:
 *  1. a baked, mipmapped ripple normal sampled in a frame aligned with the
 *     swell and stretched along the crests;
 *  2. an analytic short-wave slope spectrum of five octaves, each faded by the
 *     screen-space footprint before it can alias into glitter.
 *
 * Both are evaluated in the swell's tangent frame. An isotropic ripple field is
 * what the previous version used, and the eye reads that as sandpaper even when
 * the statistics are right: real wind-roughened water is stretched along the
 * crests, and that anisotropy is most of what makes a surface read as water.
 *
 * There is no distance cutoff any more. The old version dropped the whole detail
 * field beyond 160 m, which is why everything past the surf looked like smooth
 * painted dunes: under a flat overcast the long-wave normals alone carry almost
 * no contrast. The footprint fade below does the same job properly, per octave.
 *
 * foot is metres of sea per pixel, from beachFootprintM() - ANALYTIC, never
 * fwidth(xz). A screen-space derivative is constant inside a triangle and jumps
 * at every triangle edge, so the old foot was a per-triangle constant: the detail
 * LOD of a whole cell switched as one block, and the switch was visible as a hard
 * edge wherever an under-sampled octave crossed its fade. pxSwing returns how far
 * the DETAIL normal turns across that one pixel (each octave's A*k*foot, summed
 * with the same lod the octave is drawn with). That is the continuous stand-in
 * for length(fwidth(N.xz)) used by the Fresnel blend in main().
 */
vec3 addDetailNormal(vec3 baseN, vec2 xz, float dist, float crest01, float foot,
                     out float pxSwing) {
  float gust = windGust(xz, uTime);
  pxSwing = 0.0;

  vec2 dS = swellDir2();
  vec2 perp = vec2(-dS.y, dS.x);
  // q.x runs along the travel direction, q.y along the crest
  vec2 q = vec2(dot(xz, dS), dot(xz, perp));

  float sc = 52.0 * uDetailFreq;
  vec2 flow = vec2(uTime * 0.010, uTime * 0.004) * uDetailSpeed;
  vec2 warp = (vec2(vnoise(xz * 4.0 + 1.0), vnoise(xz * 4.0 + 7.0)) - 0.5) * 0.9;
  // 0.55 / 1.9 stretches the ripple along the crest (a 3.5:1 anisotropy)
  vec2 ua = q * sc * vec2(0.55, 1.90) + warp + flow;
  vec2 ub = q * sc * vec2(0.23, 0.80) + warp.yx * 1.7 - flow * 0.7 + 0.31;
  vec2 uc = q * sc * vec2(1.40, 0.90) * 0.22 + warp * 0.5 + flow * 1.3 + vec2(0.21, 0.63);
  vec2 ripT = (texture(uWaveNormalTex, ua).xy * 2.0 - 1.0)
            + (texture(uWaveNormalTex, ub).xy * 2.0 - 1.0) * 0.60
            + (texture(uWaveNormalTex, uc).xy * 2.0 - 1.0) * 0.35;
  ripT /= 1.95;
  // The baked lace is a tiled texture: at grazing angles its mips collapse into
  // a flat mid-grey, so it stops carrying slope exactly where the sea starts to
  // look like paint. Fade it with range and let the analytic band take over.
  float ripFade = mix(1.0, 0.40, smoothstep(120.0, 1500.0, dist * 1000.0));
  // rotate the sampled tangent back into the world xz frame
  vec2 rip = (ripT.x * dS + ripT.y * perp) * mix(0.55, 1.0, gust) * ripFade;

  // Short-wave slope spectrum: five octaves from ~10 m down to ~1 m, at nearly
  // constant steepness per octave (a saturated wind sea has a flat slope
  // spectrum; that is why a real surface never looks like one big smooth wave
  // with a fine grain pasted on top).
  vec2 grad = vec2(0.0);
  // bend the short waves with the big wave's local slope so they lean with it
  vec2 bend = baseN.xz / max(baseN.y, 0.4) * 18.0;
  vec2 cp = xz * 1000.0 + bend;
  for (int i = 0; i < 5; i++) {
    float fi = float(i);
    float j1 = fract(sin(fi * 12.9898 + 4.1) * 43758.5453);
    float j2 = fract(sin(fi * 78.233 + 1.7) * 12345.6789);
    float ang = uSwellDir + (j1 - 0.5) * 1.30;
    vec2 d = vec2(cos(ang), sin(ang));
    float wl = (9.5 * pow(0.56, fi)) * (0.82 + 0.36 * j2) / max(uDetailFreq, 0.05);
    float k = 6.2831853 / wl;
    // A pixel that covers more than a third of a wavelength cannot see it: fade
    // the octave out instead of letting it alias into shimmer.
    float lod = 1.0 - smoothstep(0.10, 0.32, foot / wl);
    float slope = 0.062 * pow(0.90, fi) * uDetailNormal * mix(0.55, 1.0, gust);
    float ph = k * dot(d, cp) - sqrt(9.81 * k) * uTime * uDetailSpeed + j1 * 6.2831853;
    grad += d * (slope * cos(ph) * lod);
    // How far THIS octave tilts the normal across one pixel: A*k is the slope
    // amplitude, k turns it into dN/dx, and one pixel covers that many metres.
    // with the same lod the octave is drawn with, it is a continuous stand-in for
    // length(fwidth(N.xz)) with no derivative and therefore no per-triangle steps.
    pxSwing += slope * k * lod * foot;
  }

  // The baked ripple lace carries its own tilt across the pixel; its base uv frame
  // advances ~0.62 rad/m along the crest (52 cycles/km * 1.9 * 2pi), and rip is
  // already the slope it adds.
  pxSwing += length(rip) * 0.62 * foot;

  // The ripple lace decorates the spectrum instead of replacing it: a strong
  // isotropic term on top of the anisotropic one is what read as gravel.
  vec2 detail = grad * mix(0.85, 1.20, crest01)
              + rip * 0.30 * uDetailNormal * mix(0.85, 1.15, crest01);
  return normalize(baseN + vec3(detail.x, 0.0, detail.y));
}

/**
 * How far the MACRO normal turns inside one pixel - the continuous twin of
 * length(fwidth(Nmacro.xz)).
 *
 * It is the same spectrum the vertex stage summed, in quadrature: a component of
 * height A and wavenumber k tilts the normal by A*k, and its tilt changes by
 * A*k^2 per metre of ground, so one pixel turns the macro normal by A*k^2*foot.
 * The shoaling gain and the breaker limit are already inside vA0, and the wind sea
 * terms are faded by the SAME 0.14..0.34-of-a-wavelength rule the vertex stage
 * uses, so this is not a second, invented spectrum.
 *
 * WHY it must not be a derivative: reflAmount is a fifth power of (1 - cosT)
 * against a sky that brightens steeply toward the horizon, so it saturates hard
 * and needs an under-sampling weight. Written with fwidth(), that weight was
 * constant inside a triangle and jumped at every edge; on hardware or camera
 * angles where it crosses the ramp, the jump is a hard-edged bright bar lying
 * across the sea. Every term below is a smooth function of world position and
 * pixel footprint, so the weight cannot step.
 */
float macroSwingPerPx(float foot) {
  float k0 = 6.2831853 / max(uSwellWL, 1.0);
  float a0 = max(vA0, 0.0);
  // Groundswell, its two harmonics and the two crossings: fixed amplitude and
  // wavelength ratios, summed in quadrature because A*k^2 is what changes.
  float q = 1.0;
  q += pow(0.26 / (0.87 * 0.87), 2.0);
  q += pow(0.18 / (0.78 * 0.78), 2.0);
  q += pow(0.56 / (0.62 * 0.62), 2.0);
  q += pow(0.39 / (0.42 * 0.42), 2.0);
  // Wind sea: four components, each dropped from the estimate exactly where the
  // vertex stage drops it from the geometry, so the weight follows the surface.
  float qw = 0.0;
  for (int i = 0; i < 4; i++) {
    float c = uMidAmp * (i == 0 ? 0.70 : i == 1 ? 0.52 : i == 2 ? 0.36 : 0.25);
    float wl = uMidWL * (i == 0 ? 1.06 : i == 1 ? 0.71 : i == 2 ? 0.48 : 0.32);
    float r = uSwellWL / max(wl, 1.0);
    float f = 1.0 - smoothstep(0.14, 0.34, foot / max(wl, 1.0));
    float t = c * r * r * f;
    qw += t * t;
  }
  return a0 * k0 * k0 * sqrt(q + qw) * foot;
}

void main() {
  vec2 xz = vXZ;
  // material coordinate: follow the wave's horizontal motion so the ripple and
  // foam textures are carried by the water rather than frozen in world space
  vec2 xzT = xz - vFlow;
  // The near patch is square. A circular far-shell cutout left two transparent
  // water layers in its corners; use an inset square with margin for grid snap.
  float nearR = max(abs(xz.x - uCamPos.x), abs(xz.y - uCamPos.z)) / max(uNearHalf, 1e-5);
  // The two shells are drawn far -> near. The dense patch must be the ONLY layer
  // inside its own square, so the annulus is cut just inside nearR = 1: two water
  // layers over one another are not a no-op, the second one composites the first
  // one's sky reflection a second time and the shared band comes out brighter.
  //
  // This cut is NOT what the "jagged cut on the right of the sea" was. The shells
  // shade identically at the seam, because past ~78 m from a 1.8 m eye the pixel
  // footprint dominates both of their cell sizes. What produced that band was the
  // missing depth write (see beach/materials.ts): one shell's own triangles did
  // not depth-test against each other, so at grazing incidence - which is where
  // the whole outer sea sits - the back face of a swell painted over its front
  // face. If that surface ever comes back, start there, not here.
  if (uNear < 0.5 && nearR < 0.995) discard;
  // ---- diagnostics, all off unless ?set=debugView:N asks for them. Each one
  // paints a single field instead of shading so a guess can be replaced by a
  // measurement; keep them, they cost nothing when unused.
  //   20 = shell hand-over map: R = 1 on the dense patch / 0 on the annulus,
  //        G = nearR (0 at the eye, 1 at the patch rim).
  //   21 = coverage, painted BEFORE the shore alpha cut: R = seaCover,
  //        G = water depth / 5 m, B = uNear.
  //   22 = where the fragment really is: R = depth / 40 m,
  //        G = (x - camX) / 0.5 km, B = (z - camZ) / 0.5 km + 0.5. A surface step
  //        shows up as a jump in R/G/B across one pixel.
  #ifdef DEBUG_VIEWS
if (uDebugView > 19.5 && uDebugView < 20.5) {
    gl_FragColor = vec4(uNear, clamp(nearR, 0.0, 1.0), 0.35, 1.0);
    return;
  }
#endif
  #ifdef DEBUG_VIEWS
if (uDebugView > 20.5 && uDebugView < 22.5) {
    float hDbg = beachHeight(vXZ);
    float dM = (uSeaLevel - hDbg) * 1000.0;
    if (uDebugView < 21.5) {
      gl_FragColor = vec4(smoothstep(0.015, 0.10, dM), clamp(dM / 5.0, 0.0, 1.0), uNear, 1.0);
    } else {
      gl_FragColor = vec4(
        clamp(dM / 40.0, 0.0, 1.0),
        clamp((vXZ.x - uCamPos.x) * 2.0, 0.0, 1.0),
        clamp((vXZ.y - uCamPos.z) * 2.0 + 0.5, 0.0, 1.0),
        1.0);
    }
    return;
  }
#endif
  float lodAlpha = 1.0;

  // ---- coverage. The water MESH owns the sea only: the last few centimetres of
  // sheet are a film lying on the sand, and that film is shaded by the terrain
  // pass. There is one continuous surface (the terrain) and no polygon edge
  // anywhere the eye can see it.
  //
  // The hand-over between the two passes is ONE ramp, keyed on WATER DEPTH - the
  // same quantity the terrain's intertidal film fades on:
  //   terrain: filmMask = sheet * (1 - smoothstep(0.07, 0.36, depthM))
  //   water:   seaCover =          smoothstep(0.07, 0.36, depthM)
  // so across that 7..36 cm band the film loses exactly what the water gains and
  // the sum of the two coverages stays flat. depthM is positive underwater, so
  // the dry beach and the swash sheet are automatically left to the film.
  //
  // Why it is not keyed on shore distance any more: the old seaCover ended in
  //   if (seaCover < 0.004) discard;, and its contour was
  // inM = swash-tip - 0.4 m. Wherever a stretch of beach sat in one swash phase -
  // and the phase changes by only ~0.05 cycle per 100 m along the shore - that
  // contour is a perfectly straight line parallel to the water. The alpha there
  // was still 10-20 % while the terrain film was at full strength, so the sheet
  // ended against the dark sand along a ruler edge several hundred pixels long
  // (s2-along bottom right / z4), and any foam near it was sliced mid-pattern.
  // A depth ramp cannot draw that line: every value of it is also a value of the
  // film's own fade, so one pass hands over to the other imperceptibly.
  //
  // The old edgeAlpha also multiplied a smoothstep(0.0, 0.000010, depth) - a 1 cm
  // window that was always 1 anyway, because depth is floored 2 cm below. It is
  // gone with the discard.
  float offF = offshoreDistance(xz);
  float inlandF = shoreDistance(xz);
  float aF = borePhase(xz);
  vec4 swashF = swashStateA(xz, aF);
  float h = beachHeight(xz);
  float depthM = (uSeaLevel - h) * 1000.0;
  float seaCover = smoothstep(0.07, 0.36, depthM);
  // Not a static discard: the ramp is already at zero here, so stopping early
  // changes nothing on screen - it just does not shade the dry half of the mesh.
  if (uSandVisible > 0.5 && seaCover < 0.002) {
    gl_FragColor = vec4(0.0);
    return;
  }

  // The vertex shader has already put the run-up and the sheet height into the
  // geometry; adding it again here was what made the water look detached from
  // the sand. Keep a floor between the interpolated surface and the sand so the
  // interpolation cannot dip through the beach and punch triangular holes.
  //
  // The sheet/wave swing is resolved HERE, per fragment, from two interpolated
  // heights. Doing it per vertex is what turned the swash band into a row of
  // rectangular plates down the beach: the band is a couple of metres wide, so
  // any grid coarser than that decides a whole cell at a time, and the shells
  // follow the camera, so the plates grow with distance along the coast. Both
  // heights are smooth fields; only the choice between them was quantised.
  float wSheet = smoothstep(0.00002, 0.00060, vDepthW);
  float surfaceY = vSheetY + wSheet * max(vWaveY - vSheetY, 0.0);
  surfaceY = max(surfaceY, h + 0.000004);
  float depth = max(surfaceY - h, 0.00002);

  // Soft edge at the shallow end: seaCover IS the depth-matched hand-over ramp
  // described above, so there is no second, narrower cut to step.
  float edgeAlpha = seaCover;
  if (uSandVisible < 0.5) {
    depth = max(depth, 0.05);
  }
  float d = max(depth, 0.0);

  vec3 V = normalize(uCamPos - vec3(xz.x, surfaceY, xz.y));
  float dist = length(uCamPos - vec3(xz.x, surfaceY, xz.y));
  // Metres of sea one pixel covers. Every term below that samples something
  // finer than the pixel has to be filtered by this, or it point-samples.
  // ANALYTIC (beachFootprintM at the shaded surface point), never fwidth():
  // a derivative is constant inside a triangle and jumps at every edge, so every
  // filter built on it changed in blocks one mesh cell across - and where the
  // filtered quantity saturates (the fifth-power Fresnel, the foam lip) those
  // blocks leave hard-edged bright bars or cut-outs lying on the water.
  float footM = max(beachFootprintM(vec3(xz.x, surfaceY, xz.y)), 0.002);
  // Normalised crest height of the primary swell, straight from the vertex
  // stage. The old version re-evaluated a differently parameterised wave here,
  // which is why whitewater never sat exactly on the crests.
  float crestN = vCrest;
  float crest = smoothstep(0.54, 0.88, vWave01);
  float crest01 = saturate(vWave01 * 2.0 - 0.5);

  // Both shells now evaluate the same spectrum, filtered by their own cell size,
  // so the macro normal needs no far-field reconstruction patch.
  vec3 Nmacro = normalize(vNrm);
  float pxSwing = 0.0;
  vec3 N = addDetailNormal(Nmacro, xzT, dist, crest01, footM, pxSwing);

  // ---- water body colour. This is the light scattered by the water column,
  // NOT the seabed: the terrain mesh is drawn behind this transparent layer and
  // is what you see through the shallows. Alpha below is the water column's
  // opacity, so shallow -> transparent, deep -> opaque.
  // Far water: the whole shallow ramp is compressed into a handful of pixels at
  // the horizon and aliases into cyan teeth. Blend to the deep tone and to full
  // opacity instead of letting the shoreline fringe the horizon.
  //
  // The ramp starts at 60 m, not 700. From a 1.7 m eye everything past ~25 m is
  // already squeezed into the strip under the horizon - 700 m is five pixels below
  // it - so a depth-colour ramp that only *starts* there runs its whole course
  // inside that strip. What the eye then sees is not a gradient but a hard-edged
  // band of deep water laid over bright shallow water, with the wave surface
  // folding over itself across it: the "the sea is cut and the water behind the
  // wave shows through" report. Finishing the ramp while there are still metres of
  // screen per metre of depth (0-60 m) and holding one flat deep tone beyond keeps
  // the strip free of contours to fold along.
  float farSea = smoothstep(0.06, 0.45, dist);
  float depthEff = mix(d, max(d, max(uDeepDepth, 0.004)), farSea);
  vec3 palette = waterPalette(depthEff);
  // A stack standing between the sun and this patch of sea darkens the water
  // column it lights. Sampled at sea level: the surface is at most a couple of
  // metres above it, far below the smallest texel this cascade uses.
  float sunVis = sunShadow(vec3(xz.x, 0.0, xz.y), dist, vec3(0.0, 1.0, 0.0));
  vec3 light = uSunColor * uSunIntensity * 0.85 * sunVis
             + atmoAmbient(uSunElevation) * 0.55 * shadowSky(sunVis);
  vec3 body = palette * light;
  float fwd = pow(saturate(dot(V, -uSunDir)), 4.0);
  body += uShallowColor * fwd * 0.08 * uSunIntensity;
  float turbid = uTurbidity * (1.0 - smoothstep(0.0, max(uShallowDepth * 2.0, 0.002), depthEff));
  body = mix(body, mix(uShallowColor, vec3(0.42, 0.52, 0.52), 0.4) * light, turbid * 0.30);

  // Crest/trough tone. Light transmitted through a crest plus the shadow a
  // trough sits in makes the wave shape readable even under a flat overcast.
  // Kept gentle: a strong term here paints alternating light and dark stripes
  // along every crest, which was half of the "painted dunes" look.
  //
  // Faded back to its mean as the pixel footprint grows. This is a PER-VERTEX
  // varying: past a few tens of metres at a grazing angle one pixel spans metres
  // of sea, so the term cannot be sampled - it can only alias, and what it leaves
  // is horizontal bars across the compressed strip under the horizon, where the
  // sea appears to be cut and the water beyond shows through. Reflection,
  // occlusion and the fragment detail still carry the wave shape there, and all
  // three are filtered per pixel.
  float toneFade = 1.0 - smoothstep(0.45, 3.2, footM);
  float crestTone = mix(0.52, vWave01, toneFade);
  body *= 0.86 + 0.26 * crestTone;
  body += uShallowColor * pow(crestTone, 3.0) * 0.05 * (0.35 + 0.65 * uSunIntensity);

  // In-water scattering variation. Deliberately very low frequency and shallow:
  // the previous version mixed a 48 m noise field at +-40 %, which at any real
  // distance collapsed into the "uniform procedural noise" grain this project is
  // trying to get rid of.
  float scatterN = 0.94 + 0.10 * vnoise(xz * 0.9 + uTime * 0.004);
  body *= scatterN;
  float deepMix = smoothstep(max(uShallowDepth * 2.2, 0.01), max(uDeepDepth * 0.8, 0.02), depthEff);
  body = mix(body, uMidColor * light * 0.80, deepMix * 0.35);

  float cs = cloudShadowAt(xz);
  body *= mix(1.0, cs, 0.40);

  // ---- reflection: Schlick Fresnel.
  // Nmacro now includes the SAME mid-scale spectrum in both LODs, so the broad
  // overcast sky reflection carries the wave shape all the way to the horizon.

  // ---- diagnostics. ?set=debugView:N paints one field instead of shading, so a
  // tuning question can be answered by looking instead of by inference.
  vec3 viewDir = -V;
  #ifdef DEBUG_VIEWS
if (uDebugView > 0.5 && uDebugView < 9.5) {
    vec3 dbg = vec3(0.0);
    if (uDebugView < 1.5) dbg = vec3(crestN * 0.5 + 0.5);
    else if (uDebugView < 2.5) dbg = Nmacro * 0.5 + 0.5;
    else if (uDebugView < 3.5) dbg = vec3(clamp(d / 0.012, 0.0, 1.0));
    else if (uDebugView < 4.5) dbg = vec3(clamp(vBreak, 0.0, 1.0));
    else if (uDebugView < 5.5) dbg = vec3(clamp(inlandF * 40.0 + 0.5, 0.0, 1.0));
    else if (uDebugView < 6.5) dbg = vec3(vWave01);
    // 7 = the analytic sky the water reflects, in the view direction. Compare it
    // with the rendered sky above the horizon: any brightness step there is a
    // mismatch between this approximation and the cloud pass, not physics.
    else if (uDebugView < 7.5) dbg = grade(skyApprox(viewDir));
    else if (uDebugView < 8.5) dbg = grade(atmoFogColor(viewDir, uSunElevation));
    else if (uDebugView < 9.5) dbg = vec3(clamp(vCell / 30.0, 0.0, 1.0), uNear, 0.0);
    else dbg = vec3(clamp(swashF.x / 12.0, 0.0, 1.0));
    gl_FragColor = vec4(dbg, 1.0);
    return;
  }
#endif

  // Under a flat overcast there is no sun glitter to reveal wind chop, so a
  // pure long-wave mirror reads as painted silk. Let a controlled fraction of
  // the resolved mid/ripple normals break the reflected cloud sheet, while the
  // swell still owns the broad shape. The fraction falls with distance so the
  // horizon does not dissolve into sparkle.
  float reflDetail = mix(0.55, 0.40, smoothstep(35.0, 900.0, dist * 1000.0));
  // How far the DETAIL normal swings inside one pixel. The mirror weight is a
  // fifth power of (1 - cosT), so a normal that turns a few degrees across a pixel
  // runs it from 0.2 to 0.9 - and a per-vertex normal turns hardest exactly at the
  // mesh's cell boundaries. Point sampling that draws those boundaries as a row of
  // hard rectangular plates running down the waterline, growing with distance
  // because the shells follow the camera and so do their cells.
  //
  // The old guard measured this against a WAVELENGTH (footM / (uMidWL * 0.25)),
  // a threshold that only bites once a pixel is already a quarter of a mid-sea
  // wavelength wide - tens of metres - so on every stretch of water the eye can
  // read, the Fresnel was point sampled. The actual normal swing per pixel is the
  // quantity that needs averaging, so it engages where the surface stops being
  // resolved and leaves the near water crisp.
  //
  // pxSwing is that number, handed back by addDetailNormal() from the analytic
  // footprint: a smooth function of world position, unlike the old
  // length(fwidth(N.xz)), which was one value per triangle and stepped at every
  // edge. Same thresholds, same intent.
  float aaDetail = smoothstep(0.06, 0.34, pxSwing);
  vec3 Nrefl = normalize(mix(Nmacro, N, reflDetail * saturate(uDetailNormal) * (1.0 - aaDetail)));
  vec3 R = reflect(-V, Nrefl);
  R.y = abs(R.y);
  float cosT = saturate(dot(Nrefl, V));
  float F = 0.02 + 0.98 * pow(1.0 - cosT, 5.0);
  // Grazing incidence is where a sea gets its light. Two degrees off the surface
  // the Fresnel term is already above 0.85, and a real sea there is a mirror of
  // the sky: that is why the sea and the sky meet without a line in a photo.
  // The old clamp of 0.62 turned all of that into a dark navy band under a
  // bright overcast sky, with a hard horizon at its top.
  float reflAmount = clamp(F * uReflectivity * 1.55, 0.0, 0.94);

  // ---- footprint average of the Fresnel weight itself.
  // This is the only term in the shading that saturates, and it saturates hard:
  // at grazing incidence a couple of degrees of normal tilt runs it from 0.2 to
  // the clamp. Averaging the normal first would be wrong - the mean of a
  // fifth-power Fresnel over a normal distribution is not the Fresnel of the mean
  // normal, and using the mean normal would flatten the mid sea into a grey sheet.
  // What is averaged is the weight, toward the value the flat-water normal gives,
  // so the swell keeps its mirror shape at a reduced contrast where the MACRO
  // normal is still under-sampled (which, on cells of tens of metres, it is).
  float cosMean = saturate(V.y);
  float Fmean = 0.02 + 0.98 * pow(1.0 - cosMean, 5.0);
  // Same quantity for the macro normal, built from the SAME spectrum the vertex
  // stage summed (vA0 carries the shoaling gain and the breaker cap). Smooth in
  // both world position and footprint, so it can never step at a cell boundary
  // the way length(fwidth(Nmacro.xz)) did.
  float aaMacro = smoothstep(0.10, 0.46, macroSwingPerPx(footM));
  reflAmount = mix(reflAmount, clamp(Fmean * uReflectivity * 1.55, 0.0, 0.94), aaMacro);
  // The mirror must die out at the water's edge, or dry sand gets a sheen. That
  // is a NEAR-FIELD concern, and the gate used to be applied at every distance as
  // a function of depth. That is fatal offshore, because d is surfaceY minus
  // beachHeight: out on the outer plate the sampled ground is not below the
  // surface at all - the seabed only exists out to the DEM's edge - so d sat on
  // its 2 cm floor and reflAmount fell to 0.01 across a band several hundred
  // metres wide. Measured on the debug view (10 = reflAmount) that band ran 0.00
  // from the horizon down, against 0.65 seaward of it, with a one-pixel edge at
  // each end: the dark strip under the horizon, the "horizontal line". Nothing is
  // dry sand at 60 m, so the gate is faded out by then.
  reflAmount *= mix(smoothstep(0.00002, 0.0030, d), 1.0, smoothstep(0.020, 0.060, dist));
  // How much of the water's own colour is mixed into the reflection. Nearly
  // vertical views keep their body tint; at grazing angles nothing may dilute
  // the sky, or the horizon goes grey-blue while the sky above it is bright.
  float tintMix = mix(0.34, 0.10, F);
  vec3 sky;
  float dayGain = smoothstep(0.0, 12.0, uSunElevation);
  {
    // Analytic sky first: it is the reflection for every ray that leaves the
    // frame or finds no occluder, and at a 1.8 m eye that is most of the sea.
    sky = skyMirrored(R) * 0.94;
    // The broad solar aureole belongs to the sky, not to the mirror. Leaving it in
    // the reflection washes the sea out over a huge angle around the sun; the tight
    // specular lobe below is what should own the sun highlight.
    float muR = max(dot(R, uSunDir), 0.0);
    sky -= uSunColor * uSunIntensity * pow(muR, 5.0) * 0.16 * 0.94 * 0.78;
    sky = max(sky, vec3(0.0));
    sky = mix(sky, palette * (0.15 + 0.85 * dayGain) + uMidColor * 0.10, tintMix);

    // Then let the screen-space pass replace it where the ray actually hits
    // something that was drawn this frame - the massif, the stacks, the beach.
    // This is what the old planar pass was for, but the frame is already there:
    // no second scene, no mirrored camera.
    //
    // The march uses its own, SMOOTHER direction. The ripple detail is what the
    // sky reflection wants - it breaks the cloud sheet - but a screen-space
    // march gets one ray per pixel and cannot average a rough surface: with the
    // full detail normal the mountain's rock grain arrived as per-pixel speckle.
    // The resolved swell (Nmacro) is what a mirror needs, plus a trace of detail
    // so the image still breathes. Same reason the copy is mip-filtered.
    vec3 Rmirror = reflect(-V, normalize(mix(Nmacro, N, 0.10 * saturate(uDetailNormal) * (1.0 - aaDetail))));
    Rmirror.y = abs(Rmirror.y);
    if (uSsrEnabled > 0.001 && Rmirror.y > 0.002) {
      vec2 hitUv;
      if (ssrTrace(vec3(xz.x, surfaceY, xz.y), Rmirror, hitUv) > 0.5) {
        // At these grazing angles the reflection is stretched almost vertically,
        // so the mountain's rock grain arrives as a field of dark speckles. Five
        // taps along y turn it into the soft streak water actually shows; the
        // copy is half-res, so each tap is already two screen pixels wide.
        vec3 hitCol = vec3(0.0);
        float wsum = 0.0;
        for (int k = -2; k <= 2; k++) {
          float o = float(k) * 0.0055;
          float w = 1.0 - 0.22 * abs(float(k));
          vec2 suv = clamp(hitUv + vec2(0.0, o), vec2(0.001), vec2(0.999));
          hitCol += srgbToLinear(textureLod(uSsrTex, suv, 1.5).rgb) * w;
          wsum += w;
        }
        hitCol /= wsum;
        // Edge fade: a hit hugging the frame border is usually the last march
        // step, not a real surface, and it flickers as the camera turns.
        float edge = smoothstep(0.0, 0.06, min(min(hitUv.x, 1.0 - hitUv.x), min(hitUv.y, 1.0 - hitUv.y)));
        // Grazing rows compress the whole mountain into a few pixels; trust the
        // march less there than the sky it replaces.
        float conf = edge * (1.0 - smoothstep(3.0, 8.0, dist));
        sky = mix(sky, hitCol, conf * 0.82 * clamp(uSsrEnabled, 0.0, 1.0));
      }
    }
  }
  vec3 col = mix(body, sky, reflAmount);

  // ---- sky occlusion by the surrounding crests. A trough is surrounded by
  // water, so it sees far less of the dome than a crest does; this is the single
  // biggest reason an overcast sea shows three-dimensional form at all. Without
  // it the swell shades like fabric, because a flat grey sky reflected off a
  // flat grey sea has almost no contrast to give. It fades out at grazing
  // incidence, where the reflected ray escapes over the crests anyway.
  // Same footprint fade as the body tone above, for the same reason: this rides on
  // the per-vertex height, and at range an unresolved varying multiplies the whole
  // pixel, so it bands instead of shading.
  float occlusion = mix(0.62, 1.05, smoothstep(0.10, 0.90, crestTone));
  col *= mix(1.0, occlusion, (1.0 - F) * 0.85);

  // ---- sun glitter: a tight lobe anchored under the sun's image. The specular
  // must use the smooth long-wave normal, not the capillary detail: with the
  // detail in it the whole near water patch glinted white from above and the
  // near/far LOD boundary showed up as a big white quad.
  float farness = smoothstep(40.0, 600.0, dist * 1000.0);
  vec3 Nspec = normalize(mix(Nmacro, N, 0.05 + 0.30 * clamp(uDetailNormal, 0.0, 1.0)));
  float rough = mix(0.14, 0.11, saturate(uDetailNormal * 0.5))
              + smoothstep(0.04, 0.60, dist) * 0.05
              + clamp(footM * 0.006, 0.0, 0.02);
  float specFade = mix(1.0, 0.30, smoothstep(0.10, 0.80, dist));
  col += sunSpecular(Nspec, V, min(rough, 0.20), uSunSpec * 0.10 * specFade) * sunVis;

  // ---- foam: the bore front, its wake, the sheet's lacy edge and the foam it
  // leaves on the sand. One mask, one phase, so the whitewater is always where
  // the water actually is.
  float foam = waterFoam(xz, xzT, crest, vBreak, footM);
  // Whitewater is not lit like water. It is a cloud of bubbles that scatters the
  // WHOLE sky dome, which is why breaking surf is one of the brightest things in
  // a sea photograph even under a flat overcast. The old form multiplied it by
  // sun intensity alone, so on this project's overcast sky the foam colour came
  // out near 0.25 - grey foam over grey water, no contrast, and a bore that had
  // been given mask 1.0 still disappeared. Drive it from the same diffuse term as
  // the water body and let it sit well above it.
  vec3 foamCol = vec3(0.86, 0.90, 0.94) * light * 1.55;
  foamCol *= mix(1.0, cs, 0.22);
  // a little shape in the whitewater: sun-facing foam is brighter
  foamCol *= 0.80 + 0.20 * saturate(dot(N, uSunDir) * 0.5 + 0.5);
  foamCol *= 0.90 + 0.20 * vnoise(xz * 38.0);
  col = mix(col, foamCol, clamp(foam, 0.0, 0.88));

  // ---- diagnostics for the shading terms themselves. A residual white dash in
  // the sea can come from the Fresnel weight, the reflected colour or the water
  // body; these three views separate them instead of leaving it to guesswork.
  #ifdef DEBUG_VIEWS
if (uDebugView > 9.5) {
    vec3 dbg = vec3(0.0);
    if (uDebugView < 10.5) dbg = vec3(reflAmount);
    else if (uDebugView < 11.5) dbg = grade(sky);
    else if (uDebugView < 12.5) dbg = grade(body);
    else if (uDebugView < 13.5) dbg = vec3(clamp(d * 40.0, 0.0, 1.0));
    // 14 = the bore's phase, so a "the surf is empty right now" frame can be told
    // apart from "the surf never produces anything".
    else if (uDebugView < 14.5) dbg = vec3(borePhase(xz));
    // 15 = the whitewater mask itself, before the colour compositing.
    else if (uDebugView < 15.5) dbg = vec3(clamp(foam, 0.0, 1.0));
    // 16 = pixel footprint in metres / 50. 17 = the swell amplitude reference
    // A0 in metres * 4. These two separate "the wave is filtered out" from "the
    // geometry is missing", which look identical in the shaded image.
    else if (uDebugView < 16.5) dbg = vec3(clamp(footM * 0.02, 0.0, 1.0));
    else dbg = vec3(clamp(vA0 * 4.0, 0.0, 1.0));
    gl_FragColor = vec4(clamp(dbg, 0.0, 1.0), 1.0);
    return;
  }
#endif

  // ---- aerial perspective: height fog, then the underwater column when the
  // eye is below the surface. Replaces the old hand-tuned distance blend so the
  // sea, the beach and the sky all meet at the same haze colour.
  col = atmoApplyFog(col, uCamPos, viewDir, dist, uSunElevation, uFogGroundScale);
  col = atmoApplyUnderwater(col, uCamPos, viewDir, dist, uSunElevation);

  // ---- water column opacity. Absorption strength and turbidity both increase
  // the rate at which the seabed is lost with depth: 0.25 m ~15 %, 0.5 m ~34 %,
  // 1 m ~60 %, 2 m ~84 %, 4 m ~97 %. The first half metre is genuinely
  // see-through (wet black sand reads through it), and past ~3 m the column is
  // opaque, which is what a North Atlantic shore looks like.
  //
  // This is a function of DEPTH only. The previous version also faded the seabed
  // out over a fixed 90 m from the camera, which painted a translucent band that
  // slid across the water as you walked.
  float clarity = 900.0 + uWaterAbsorb * 6.0 + uTurbidity * 700.0;
  // Optical path through the column, NOT the vertical sounding. A ray that passes
  // 1 m above the bottom at a grazing angle travels tens of metres inside the
  // water, so the column is already opaque where the sounding still says 1 m. With
  // the sounding alone the water stayed 70-80 % transparent 20-40 m out, and the
  // bright wet sand underneath read straight THROUGH the surface as a hard
  // horizontal band, brighter water "behind" it - the reported "cut across the sea
  // with the water behind the wave showing". That strip has no pixels left to fade
  // in, so the transparency has to end before it starts: dividing by sin(view
  // angle) is the same extinction law applied to the real path length.
  float sinView = max(abs(V.y), 0.08);
  float alpha = 1.0 - exp(-clarity * (d / sinView));

  alpha = max(alpha, reflAmount * 0.75);
  alpha = max(alpha, clamp(foam, 0.0, 0.95));
  alpha *= edgeAlpha * lodAlpha;
  if (uSandVisible < 0.5) alpha = 1.0;
  gl_FragColor = vec4(grade(col), clamp(alpha, 0.0, 1.0));
}
`;
/**
 * Placeholder fragment stage for the two water shells.
 *
 * Same reason as TERRAIN_FRAGMENT_LITE: the real stage is ~138 KB and some
 * drivers spend tens of seconds linking it. The placeholder keeps the palette,
 * the sun highlight and the depth-driven alpha edge, so the sea still reads as
 * sea while the real program compiles; app.ts swaps it in when the driver
 * reports the program ready.
 */
export const WATER_FRAGMENT_LITE = /* glsl */ `
uniform vec3 uShallowColor;
uniform vec3 uMidColor;
uniform vec3 uDeepColor;
uniform float uShallowDepth;
uniform float uDeepDepth;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform float uExposure;
uniform float uSunElevation;
uniform float uMoonLight;
uniform vec3 uCamPos;

// Same screen-space mirror as the full stage, so the placeholder already shows
// the right reflection geometry while the 105 KB program is still linking.
uniform sampler2D uSsrTex;
uniform mat4 uSsrVP;
uniform float uSsrEnabled;
uniform float uSeaLevel;

float liteSsrTrace(vec3 P, vec3 R, out vec2 hitUv) {
  hitUv = vec2(0.0);
  float stepKm = 0.004;
  vec3 q = P;
  for (int i = 0; i < 24; i++) {
    q += R * stepKm;
    if (q.y < uSeaLevel) return 0.0;
    vec4 clip = uSsrVP * vec4(q, 1.0);
    if (clip.w <= 0.0) return 0.0;
    vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
    float sceneDist = textureLod(uSsrTex, uv, 0.0).a * 4.0;
    if (sceneDist > 0.0001 && length(q - uCamPos) > sceneDist) {
      hitUv = uv;
      return 1.0;
    }
    stepKm *= 1.32;
  }
  return 0.0;
}

// Same display transform the full stage ends on, so the placeholder water sits at
// the same brightness as the sand next to it.
vec3 liteAces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}
vec3 liteSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

varying vec2 vXZ;
varying vec3 vNrm;
varying float vWaveY;
varying float vSheetY;
varying float vDepthW;

void main() {
  // The visible surface is whichever of the wave and the swash sheet is higher.
  float surfaceY = max(vWaveY, vSheetY);
  float sounding = max(vDepthW, 0.0);

  vec3 base = mix(uShallowColor, uMidColor, smoothstep(0.0, max(uShallowDepth, 1e-5), sounding));
  base = mix(base, uDeepColor, smoothstep(max(uShallowDepth, 1e-5), max(uDeepDepth, 2e-5), sounding));

  vec3 n = normalize(vNrm);
  vec3 V = normalize(uCamPos - vec3(vXZ.x, surfaceY, vXZ.y));
  vec3 L = normalize(uSunDir);
  float spec = pow(max(dot(reflect(-L, n), V), 0.0), 90.0);
  float dayLight = smoothstep(-9.0, 8.0, uSunElevation);
  vec3 ambient = vec3(0.34, 0.40, 0.50) * dayLight
               + vec3(0.020, 0.030, 0.055) * (1.0 - dayLight) * (1.0 + 1.6 * uMoonLight);
  vec3 col = base * 3.2 * (ambient * 1.4 + 0.55 * max(dot(n, L), 0.0) * dayLight)
           + uSunColor * spec * uSunIntensity * 0.6 * dayLight;

  vec3 outCol = liteSrgb(liteAces(col * uExposure));
  if (uSsrEnabled > 0.001) {
    vec3 Rl = reflect(-V, normalize(vec3(n.x, abs(n.y) + 0.02, n.z)));
    vec2 hitUv;
    if (Rl.y > 0.002 && liteSsrTrace(vec3(vXZ.x, surfaceY, vXZ.y), Rl, hitUv) > 0.5) {
      float edge = smoothstep(0.0, 0.06, min(min(hitUv.x, 1.0 - hitUv.x), min(hitUv.y, 1.0 - hitUv.y)));
      outCol = mix(outCol, texture2D(uSsrTex, hitUv).rgb, 0.65 * edge * clamp(uSsrEnabled, 0.0, 1.0));
    }
  }

  float alpha = clamp(sounding / max(uShallowDepth, 1e-5), 0.0, 1.0);
  gl_FragColor = vec4(outCol, alpha);
}
`;
