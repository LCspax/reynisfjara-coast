import { BEACH_COMMON } from "./shaders";
import { SHADOW_GLSL } from "../shadow/shadowChunk";

/**
 * Terrain pass.
 *
 * The plane is a 3 km x 3 km grid; every vertex takes its height from the same
 * 1024^2 height texture the water samples, so the waterline can never crack or
 * z-fight against the sand.
 */
export const TERRAIN_VERTEX = /* glsl */ `
${BEACH_COMMON}
varying vec2 vXZ;
varying float vH;

void main() {
  vXZ = position.xz;
  vH = beachHeight(position.xz);
  gl_Position = projectionMatrix * viewMatrix * vec4(position.x, vH, position.z, 1.0);
}
`;

/**
 * Placeholder fragment stage used while the full sand shader is still being
 * compiled by the driver.
 *
 * The real fragment is ~120 KB of GLSL (BEACH_COMMON + the 600-line sandShade)
 * and some drivers take tens of seconds - or never - to link it. Startup used to
 * block on that link with the loading overlay up, which reads as a frozen tab.
 * The app now draws the beach with this stage instead and swaps the real one in
 * behind a compile that finishes in its own time (see app.ts). It keeps the
 * massif cut so the host terrain never draws over the scanned rock.
 */
export const TERRAIN_FRAGMENT_LITE = /* glsl */ `
varying vec2 vXZ;
varying float vH;

uniform vec3 uDryColor;
uniform vec3 uGrassColor;
uniform vec3 uRockColor;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform float uSeaLevel;
uniform float uExposure;
uniform float uSunElevation;
uniform float uMoonLight;
uniform vec3 uCamPos;
uniform vec2 uMassifCenter;
uniform float uMassifRadius;
uniform float uMassifCut;
uniform float uMassifFade;
uniform float uDebugView;
${SHADOW_GLSL}

// Same display transform the full stage ends on (grade() in BEACH_COMMON), so the
// placeholder lands on the same brightness and the swap later is a detail change
// rather than a flash.
vec3 liteAces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}
vec3 liteSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

// Same hash as the massif backing: both surfaces must evaluate the exact same
// value for a pixel or the split shows as holes.
float handoffDither(vec2 fc) {
  vec2 q = floor(fc * 0.5);
  return fract(sin(dot(q, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vec2 xz = vXZ;
  float h = vH;
  if (uMassifCut > 0.0 && distance(xz, uMassifCenter) < uMassifRadius) {
    float t = uMassifFade > 0.0 ? clamp((h - uMassifCut) / uMassifFade, 0.0, 1.0) : (h > uMassifCut ? 1.0 : 0.0);
    // Complementary split with the massif backing, with one hard rule: above the
    // band the backing owns the pixel outright.
    //
    // Without that rule the dither tail kept 12 % of every pixel up the whole
    // mountain, and where the two surfaces are nearly coincident it resolved as
    // isolated pale beach pixels over the dark slope - the dot field reported
    // from 150 m out. Inside the band the two tests still overlap on purpose:
    // the backing reads an interpolated vertex height and this stage samples the
    // height texture per pixel, so a few centimetres of disagreement would leave
    // holes along the contour if the split were exact.
    if (t >= 1.0) discard;
    if (t - 0.12 >= handoffDither(gl_FragCoord.xy)) discard;
  }

  float above = h - uSeaLevel;
  vec3 base = mix(uDryColor, uGrassColor, smoothstep(0.004, 0.020, above));
  base = mix(base, uRockColor, smoothstep(0.05, 0.15, above));

  // The colour uniforms arrive in LINEAR space and are only ~0.05 for dry sand:
  // the full stage gets its brightness from the sky-irradiance model in
  // BEACH_COMMON (skyApprox + the layered sand albedo) that this placeholder does
  // not carry. Lifting the albedo here keeps the swap to the full stage a detail
  // change instead of a flash of black.
  float lambert = max(dot(normalize(vec3(0.0, 1.0, 0.0)), normalize(uSunDir)), 0.0);
  // Same shadow the full stage uses; this stage draws the beach until the big
  // program links, and a beach without shadow next to rocks that cast is worse
  // than the placeholder itself.
  vec3 P = vec3(xz.x, h, xz.y);
  float sunVis = sunShadow(P, length(uCamPos - P), vec3(0.0, 1.0, 0.0));
  // 45 = the sun visibility itself, unlit. This is the view that separates "the
  // shadow map is empty" from "the shadow is real but falls away from the eye",
  // which look identical in a lit frame (?set=debugView:45).
  #ifdef DEBUG_VIEWS
if (uDebugView > 44.5 && uDebugView < 45.5) {
    gl_FragColor = vec4(vec3(sunVis), 1.0);
    return;
  }
#endif
  lambert *= sunVis;
  // Same -9..+8 degree day ramp the full sand shader gets from the atmosphere, so
  // the placeholder does not stay lit at midnight.
  float dayLight = smoothstep(-9.0, 8.0, uSunElevation);
  vec3 ambient = vec3(0.34, 0.40, 0.50) * dayLight
               + vec3(0.020, 0.030, 0.055) * (1.0 - dayLight) * (1.0 + 1.6 * uMoonLight);
  vec3 lit = base * 6.0 * (ambient * 1.25 * shadowSky(sunVis) + 0.55 * lambert * dayLight)
           + uSunColor * (uSunIntensity * lambert * 0.06);
  gl_FragColor = vec4(liteSrgb(liteAces(lit * uExposure)), 1.0);
}
`;

export const TERRAIN_FRAGMENT = /* glsl */ `
${BEACH_COMMON}
varying vec2 vXZ;
varying float vH;

uniform vec2 uMassifCenter;
uniform float uMassifRadius;
uniform float uMassifCut;
uniform float uMassifFade;

// Identical to the dither in massif/terrainMaterial.ts. Both surfaces
// evaluate it for the same pixel, so the mountain's skirt is split between them
// instead of being drawn twice.
// Same hash as the massif backing: both surfaces must evaluate the exact same
// value for a pixel or the split shows as holes.
float handoffDither(vec2 fc) {
  vec2 q = floor(fc * 0.5);
  return fract(sin(dot(q, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vec2 xz = vXZ;
  // Per-pixel depth uses the same height lookup as the water. Interpolated vH
  // remains only in the terrain geometry; using it for colour produced visible
  // triangular depth bands across the intertidal hand-off.
  float h = beachHeight(xz);
  // The scanned massif backing owns the high mountain. Inside the disc the two
  // surfaces sit on the SAME height field, so anything both of them draw in the
  // transition band is a doubled surface with z-fighting along the skirt. The
  // backing evaluates this same ordered dither: here we keep the pixels it threw
  // away, which makes the hand-off complementary instead of overlapping.
  if (uMassifCut > 0.0 && distance(xz, uMassifCenter) < uMassifRadius) {
    float t = uMassifFade > 0.0
      ? clamp((h - uMassifCut) / uMassifFade, 0.0, 1.0)
      : (h > uMassifCut ? 1.0 : 0.0);
    // Complementary split with the massif backing, with one hard rule: above the
    // band the backing owns the pixel outright.
    //
    // Without that rule the dither tail kept 12 % of every pixel up the whole
    // mountain, and where the two surfaces are nearly coincident it resolved as
    // isolated pale beach pixels over the dark slope - the dot field reported
    // from 150 m out. Inside the band the two tests still overlap on purpose:
    // the backing reads an interpolated vertex height and this stage samples the
    // height texture per pixel, so a few centimetres of disagreement would leave
    // holes along the contour if the split were exact.
    if (t >= 1.0) discard;
    if (t - 0.12 >= handoffDither(gl_FragCoord.xy)) discard;
  }
  float hAbove = h - uSeaLevel;
  // One signed shore-distance fetch for the whole fragment. sandShade(), the
  // intertidal band and the wet band all used to sample the same texel again.
  float inlandM = shoreDistance(xz) * 1000.0;
  vec3 P = vec3(xz.x, h, xz.y);
  vec3 V = normalize(uCamPos - P);
  float dist = length(uCamPos - P);

  // Screen footprint in metres. ANALYTIC (beachFootprintM), not fwidth(): a
  // derivative is constant inside a triangle and steps at every triangle edge,
  // so every ramp below used to change width in blocks one ground cell across.
  // On a 5.9 m x 16 m cell that is a rectangle of a different tone along the
  // waterline, and at 200 m it is a hard aliased edge - the "low precision" read
  // at the water's edge, and the square foam cut-outs.
  float footM = max(beachFootprintM(P), 0.012);

  // The swash / wet band / foam envelope. Every term in the intertidal block is
  // a product of one of these bounds, so outside it the block is EXACTLY zero
  // (inland) or wetness is exactly 1 (seaward) and the whole expensive section
  // can be skipped. The bounds are derived from the live uniforms, so they stay
  // valid at every GUI setting; the +1 m and the 3x lip width are conservative
  // guards for the Gaussian tails.
  float maxPeakM = max(uRunupAmp, 0.0) / max(SLOPE_INLAND, 1e-4) * 1.539;
  float lipM = max(0.55, footM * 0.90);
  float aaM = max(footM * 1.15, 0.014);
  float envelopeM = maxPeakM
                  + max(max(3.0 * lipM, aaM + 2.0), uWetBand * 1000.0 + 1.0)
                  + 20.0;
  bool intertidal = inlandM < envelopeM && inlandM > -envelopeM;

  // ONE swash evaluation for the whole fragment. The wet band, the sheet edge, the
  // foam rim and the rills all read these four numbers, so they cannot disagree
  // about where the water is. They used to be four separate definitions and the
  // seam between them was the visible problem at the water's edge.
  vec4 swash = vec4(0.0);
  float wet = inlandM <= 0.0 ? 1.0 : 0.0;
  if (intertidal) {
    swash = swashState(xz);
    wet = wetnessAtInland(inlandM * 0.001, swash.y);
  }
  // Underwater terrain is seen *through* the transparent water layer. Reduce
  // the air-side sky sheen and add caustics below sea level so the bottom
  // actually reads as a bottom rather than a flat dark plate.
  //
  // The ramp covers 2.8 m of DEPTH, not 1.2 m. 1.2 m is 27 m of beach and only
  // ~15 px at eye height, so the seabed's bright sky sheen (the mirror on wet
  // sand, 1.0 -> 0.06 here) switched off inside a couple of dozen pixels. The
  // water above it is only 85-90 % opaque over black sand, so that step showed
  // THROUGH the sea surface as a hard horizontal cut with brighter water "behind"
  // it - the "jagged cut, the water behind the wave shows through" report. At
  // 2.8 m the same transition runs over ~60 m of beach, where there are pixels
  // enough for it to be a gradient. Verified by the only ablation that removes
  // the edge: hiding the terrain (?solo=noterrain).
  float underwater = smoothstep(0.0, -0.0028, hAbove);
  // One shadow lookup for the whole fragment. The sand, the sheet water lying on
  // it and the foam the sheet leaves behind are all lit by the same sun, so they
  // have to agree about whether that sun is occluded - evaluating it here and
  // passing it down is also the cheapest option (9 PCF taps, once).
  //
  // The terrain normal is sampled coarsely on purpose: it only steers the
  // normal-offset that keeps the height field from self-shadowing, and a 10 m
  // epsilon is four height taps instead of four more at the same texel scale.
  float sunVis = sunShadow(P, dist, terrainNormal(xz, 0.010));
  // 45 = sun visibility alone (see the same view in the lite stage).
  #ifdef DEBUG_VIEWS
if (uDebugView > 44.5 && uDebugView < 45.5) {
    gl_FragColor = vec4(vec3(sunVis), 1.0);
    return;
  }
#endif
  vec3 col = sandShade(
    xz,
    h,
    hAbove,
    max(wet, step(hAbove, 0.0)),
    inlandM,
    V,
    dist,
    mix(1.0, 0.10, underwater),
    sunVis
  );
  #ifdef DEBUG_VIEWS
if (uDebugView > 39.5 && uDebugView < 44.5) {
    gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    return;
  }
#endif
  //   32 = wetness alone,  33 = the wet-sand sheen contribution alone.
  #ifdef DEBUG_VIEWS
if (uDebugView > 31.5 && uDebugView < 33.5) {
    if (uDebugView < 32.5) {
      gl_FragColor = vec4(vec3(saturate(wet)), 1.0);
    } else {
      vec3 Nd = terrainNormal(xz, 0.0022);
      float sh = 1.25 * pow(saturate(wet), 1.35) * (1.0 - 0.55 * uWetRoughness);
      gl_FragColor = vec4(skyReflection(Nd, V, saturate(wet), uWetRoughness) * sh, 1.0);
    }
    return;
  }
#endif
  if (underwater > 0.001) {
    float depthM = -hAbove * 1000.0;
    float cm = smoothstep(0.0, 0.25, depthM) * (1.0 - smoothstep(5.0, 16.0, depthM));
    // Seabed albedo: darker volcanic sand, but warm and clearly granular. No
    // sky mirror here; the water surface owns the reflection. The lift term is
    // scaled by daylight, otherwise the shallows glow turquoise after sunset.
    float dayGain = smoothstep(0.0, 10.0, uSunElevation);
    // A black-sand seabed stays black under water. The old 2.6x lift turned the
    // shallows into a bright turquoise floor, which is the single strongest
    // "swimming pool" cue in the scene.
    vec3 seabedLift = vec3(0.011, 0.010, 0.009) * (0.12 + 0.88 * dayGain);
    col = mix(col, col * 1.25 + seabedLift, underwater);
    // Refracted caustic light: this is a colour, because the red/blue refraction
    // taps fringe at the cell edges. Fade it out past ~55 m: at that distance the
    // ~1 m cell network aliases into a net/grid over the shallow water.
    float causticFade = 1.0 - smoothstep(0.012, 0.055, dist);
    col *= 1.0 + causticPattern(xz) * uCaustic * cm * 0.90 * causticFade;
    col += uShallowColor * 0.02 * cm * (0.15 + 0.85 * dayGain);
  }

  // ---- intertidal. Everything from the dry sand down to ~30 cm of water is a
  // film lying ON this surface: the swash sheet that ran up the beach, and the
  // shallows the water mesh deliberately leaves to this pass. Shading it here is
  // what gives one continuous surface with no polygon edge, no depth comparison
  // against the sand and no quantisation at mesh resolution.
  if (intertidal) {
    float depthM = -hAbove * 1000.0;                 // + underwater
    float a = borePhase(xz);

    // Irregular leading edge. Two scales of scallop, gated by the footprint so the
    // 0.3 m detail dissolves instead of sizzling; the rills then push the edge
    // inland wherever draining water still stands, which is what puts the fingers
    // on it.
    float wob = (vnoise(vec2(xz.y * 760.0, 4.1)) - 0.5) * 0.55
              + (vnoise(vec2(xz.y * 205.0, xz.x * 150.0 + 9.7)) - 0.5) * 1.05;
    wob *= 1.0 - smoothstep(0.22, 1.20, footM);
    // A rill only exists in the band the sheet is draining off; see swashRillBand.
    // wob uses the raw channel field (the edge may sit on any bar), while the
    // sheen and the foam use the broken one, so the drainage pattern is not a comb.
    float rill = swashRills(xz) * (1.0 - smoothstep(0.50, 2.20, footM))
               * swashRillBand(inlandM, swash.x, swash.y);
    float rillFoam = swashRillFoam(xz) * (1.0 - smoothstep(0.50, 2.20, footM))
                   * swashRillBand(inlandM, swash.x, swash.y);
    wob += rill * 0.85;

    float dM = inlandM - swash.x + wob;              // + = inland of the water
    float aa = max(footM * 1.15, 0.014);
    float sheet = 1.0 - smoothstep(-aa, aa, dM);

    // Hand the deep side over to the water mesh. Both passes read swashState(), so
    // these are the same curve sampled at two resolutions - never two curves.
    float filmMask = sheet * (1.0 - smoothstep(0.07, 0.36, depthM));

    // Sheet thickness, millimetres: 80 mm at the base of the run-up tapering to a
    // skin at the tip. This is what separates "water lying on sand" from "a dark
    // stain", and it is also what the body colour and the reflection cap follow.
    float tIn = saturate(max(swash.x - inlandM, 0.0) / max(swash.x, 0.60));
    float thickMM = max(depthM, 0.0) + 3.0 + 74.0 * tIn * tIn
                  + rillFoam * 20.0 * (1.0 - tIn);

    // Diagnostics, off unless ?set=debugView:N asks for them. The intertidal band
    // is painted by several terms on one surface, so an isolation screenshot of
    // the shaded frame cannot say which of them owns a given edge.
    //   30 = R wetness, G sheet, B the swash tip / 12 m
    //   31 = R filmMask, G foam, B thickMM / 100 mm
    #ifdef DEBUG_VIEWS
if (uDebugView > 29.5 && uDebugView < 31.5) {
      if (uDebugView < 30.5) gl_FragColor = vec4(wet, sheet, swash.x / 12.0, 1.0);
      else gl_FragColor = vec4(filmMask, waterFoam(xz, xz, 0.16, 0.0, footM),
                               thickMM * 0.01, 1.0);
      return;
    }
#endif

    if (filmMask > 0.003) {
      vec3 Vf = normalize(uCamPos - P);
      vec3 Nf = normalize(terrainNormal(xz, 0.0022));
      // The film inherits the bore's moving slope instead of abruptly becoming
      // a static sand-normal mirror on the landward side of the water mesh.
      float filmBoreSlope = 0.0;
      float filmBore = boreHeight(xz, a, filmBoreSlope);
      vec2 seaward = -onshoreDir(xz);
      float boreNormalWeight = smoothstep(0.005, 0.10, filmBore);
      Nf.x -= seaward.x * filmBoreSlope * boreNormalWeight;
      Nf.z -= seaward.y * filmBoreSlope * boreNormalWeight;
      // Ripples across the sheet, advected with the drainage rather than with the
      // clock, so the surface texture travels the way the water does.
      vec2 rippleUV = xz * 38.0 + vec2(uTime * 0.006, -uTime * 0.004);
      vec2 rippleN = texture(uWaveNormalTex, rippleUV).xy * 2.0 - 1.0;
      Nf = normalize(Nf + vec3(rippleN.x, 0.0, rippleN.y) * 0.018 * uDetailNormal);
      float fres = 0.02 + 0.98 * pow(1.0 - saturate(dot(Nf, Vf)), 5.0);
      vec3 Rf = reflect(-Vf, Nf);
      Rf.y = abs(Rf.y);
      // thin water over dark sand: mostly the body colour, with the sky sheen
      // growing at grazing angles. This is the swash, not a mirror.
      float dayGain = smoothstep(0.0, 10.0, uSunElevation);
      vec3 lightW = uSunColor * uSunIntensity * 0.85 * sunVis + atmoAmbient(uSunElevation) * 0.55;
      // Body colour follows THICKNESS, not just the sounding. A 3 mm skin over
      // black sand is almost pure reflection; 80 mm at the base of the run-up is a
      // green-grey body. Without this the whole sheet was one flat tone and the
      // only thing that moved was its outline.
      float bodyAmt = smoothstep(5.0, 55.0, thickMM);
      vec3 bodyW = mix(vec3(0.045, 0.058, 0.058), waterPalette(thickMM * 0.001), bodyAmt)
                 * lightW * (0.72 + 0.28 * dayGain);
      // Capped lower than the open sea's Fresnel: a 1-2 cm film does not mirror
      // the whole sky, and at grazing angles an uncapped lobe turns the sheet into
      // a field of hard bright facets (the normal is per-fragment, the surface is
      // per-triangle). The cap is LOOSER for a thin film, because that is the
      // meniscus: a skin of water over black sand is almost pure reflection, and
      // that is what draws the bright lip along the leading edge.
      // A thin film over black sand is a mirror, but the old 0.58 cap turned the
      // whole swash band into polished chrome that was brighter than the sea
      // beside it. The cap is deliberately low now: the hint of sky is enough.
      float reflCap = mix(0.30, 0.18, bodyAmt);
      float reflW = clamp(fres * uReflectivity, 0.0, reflCap);
      vec3 filmCol = mix(bodyW, skyMirrored(Rf) * 0.72, reflW);
      col = mix(col, filmCol, filmMask * 0.55);
    }

    // ---- residual water in the rills.
    //
    // The sheet does not leave the beach evenly: it drains through the channels
    // and leaves a film in them, and that film - a few millimetres of water over
    // black sand - is the brightest thing on the drained beach. It is the scour
    // pattern, and without it the retreat is one line sliding down a plane.
    //
    // The gate is the SHEET, not wetness. wetnessAt() is 1 for every square metre
    // seaward of the mean waterline, so gating on wetness painted this sheen over
    // the entire shallow seabed; together with a rill field that was a function of
    // z alone, that is precisely the "water is casting vertical stripes onto the
    // sand" artifact - long straight bars running from the waterline to the
    // horizon, visible through the transparent shallows. swashRillBand() keeps the
    // sheen on the few metres the sheet has just uncovered.
    if (rillFoam > 0.01) {
      vec3 Nr = terrainNormal(xz, 0.0022);
      float film = rillFoam * mix(0.45, 1.0, sheet);
      col += skyReflection(Nr, V, film, uWetRoughness) * 0.34 * film;
    }

    // ---- foam.
    //
    // Drawn OUTSIDE the film block on purpose. The residual lace left in the
    // rills lies on sand the water has ALREADY left, so gating it on the sheet
    // mask threw it away exactly when the retreat started - and the beach left
    // no trace of the wave that had just gone. The gate is wetness, so the lace
    // covers the whole drained zone, and the foam field itself decides where the
    // lace actually is.
    //
    // The surf zone's own whitewater is NOT drawn here: it belongs to the water
    // surface, and painting it on the seabed would show through the transparent
    // water as white sand.
    float ffoam = swashFoam(xz, footM);
    float foamGate = max(filmMask, wet * 0.85);
    if (ffoam * foamGate > 0.004) {
      // Foam scatters the whole sky dome, so it must not be scaled by sun
      // intensity only; on an overcast that gave grey foam over grey water and
      // the swash tip was the only whitewater anyone could see.
      vec3 foamLit = uSunColor * uSunIntensity * 0.85 * sunVis + atmoAmbient(uSunElevation) * 0.55;
      vec3 foamSand = vec3(0.86, 0.90, 0.94) * foamLit * 1.28;
      col = mix(col, foamSand, clamp(ffoam * foamGate, 0.0, 0.82));
    }
  }

  // Volumetric height fog: distant dunes must not stay pitch black next to a
  // hazy horizon, and a low sun has to bleed into the haze. The underwater pass
  // takes over when the eye is below the sea surface.
  //
  // The 2.1x terrain boost exists to knit the beach into the sea, and it is
  // right at the waterline. Measured, it was also the reason the mountain had no
  // readable detail: at 1.5 km a 0.945 effective boost leaves ~35 % fog, and 35 %
  // of a bright horizon sky over black basalt lands the surface at mid grey
  // (mean 99,132,155 in the render). Once the fog term dominates, a 70 % swing
  // in the rock/vegetation mix moves the final pixel by about one code value -
  // which is exactly why the massif looked identical no matter what the material
  // did. Aerosol really is concentrated in the marine boundary layer, so taper
  // the boost hard with surface height: 1.7x at the waterline, 0.34x at 90 m.
  vec3 viewDir = normalize(P - uCamPos);
  float fogBoost = uFogGroundScale * mix(0.80, 0.16, smoothstep(0.0, 0.09, hAbove));
  col = atmoApplyFog(col, uCamPos, viewDir, dist, uSunElevation, fogBoost);
  col = atmoApplyUnderwater(col, uCamPos, viewDir, dist, uSunElevation);

  gl_FragColor = vec4(grade(col), 1.0);
}
`;