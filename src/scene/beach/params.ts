import type * as THREE from "three";

/**
 * All tunables for the coast (water + beach). Units are chosen to match what a
 * human reads on screen: lengths on the beach are metres, water absorption is
 * 1/km (because the scene unit is km), colours are sRGB hex strings and are
 * converted to the renderer's linear working space by the material layer.
 *
 * Keep this file free of Three.js objects so it can be imported by tools that
 * bake textures or by tests without a renderer.
 */
export interface BeachParams {
  // ------------------------------------------------------------------ water body
  /** very shallow water colour: cold slate, not turquoise */
  shallowColor: string;
  /** mid-depth colour */
  midColor: string;
  /** deep water colour */
  deepColor: string;
  /** depth (m) where the shallow colour has fully blended into the mid colour */
  shallowDepth: number;
  /** depth (m) where the mid colour has fully blended into the deep colour */
  deepDepth: number;
  /** exponential extinction at the blue end, 1/km. Larger = murkier. */
  waterAbsorb: number;
  /** 0 = crystal clear, 1 = milky. Adds scattering and lifts absorption. */
  turbidity: number;
  /** sky reflection multiplier (0..1.2). Fresnel is still clamped. */
  reflectivity: number;
  /** sun glitter strength */
  sunSpec: number;

  // ------------------------------------------------------------------ primary swell
  /**
   * Primary swell amplitude in metres, as a semi-amplitude: the crest sits this
   * far above mean sea level, so the significant height is 2x this value.
   */
  swellAmp: number;
  /** crest-to-crest length of the primary swell, metres */
  swellWavelength: number;
  /** time for one crest to pass a fixed point, seconds */
  swellPeriod: number;
  /** direction of travel in degrees (0 = +X, 90 = +Z). This coast faces +X. */
  swellDirection: number;

  // ------------------------------------------------------------------ mid-scale
  /** mid-scale amplitude as a fraction of swellAmp (0..0.6) */
  midAmp: number;
  /** mid-scale wavelength, metres. Keep well below swellWavelength. */
  midWavelength: number;
  /** angular offset of the mid-scale train from the swell, degrees */
  midDirOffset: number;
  /** relative phase speed of the mid-scale train (1 = same as dispersion) */
  midSpeed: number;

  // ------------------------------------------------------------------ surface detail
  /** strength of the high-frequency normal detail (0..2) */
  detailNormal: number;
  /** spatial frequency multiplier of the detail field */
  detailFreq: number;
  /** animation speed multiplier of the detail field */
  detailSpeed: number;

  // ------------------------------------------------------------------ crest shape
  /** horizontal orbital displacement, as a fraction of the amplitude (0..1.2) */
  crestChop: number;
  /** crest sharpening: 0 = pure sine, 1 = strongly peaked crests */
  crestSharp: number;
  /** breaking tendency: how much of the depth the crest may fill before it breaks */
  crestBreak: number;

  // ------------------------------------------------------------------ shore
  /** 0 = deep-water waves reach the beach unchanged, 1 = strong refraction/shoaling */
  shoal: number;
  /** crest foam strength (0..2) */
  foamCrest: number;

  // ------------------------------------------------------------------ surf
  /** offshore distance from the waterline to the break line, metres */
  surfWidth: number;
  /** bore height at the break line, metres */
  surfAmp: number;
  /** vertical run-up above mean sea level, metres. / SLOPE_INLAND = reach. */
  runupAmp: number;
  /** horizontal width of the wet band behind the last run-up, metres */
  wetBand: number;
  /**
   * How far the swash edge retreats BELOW the still-water line at the end of its
   * drain, as a fraction of that lobe's peak reach (0..0.6). Zero would pin the
   * waterline to the mean-waterline contour for the half of every cycle in which
   * no bore is driving it - a straight line along the whole beach.
   */
  swashRetreat: number;
  /**
   * Cycles between the bore reaching the waterline and the tongue peaking (0.12 =
   * 1.26 s on a 10.5 s swell). Large values make the beach answer a wave late.
   */
  swashPeakDelay: number;
  /** how fast wet sand dries back towards the sea, metres/second */
  wetRecovery: number;
  /** foam opacity multiplier */
  foamAmount: number;
  /** foam texture tiling multiplier (larger = smaller features) */
  foamScale: number;
  /** foam drift speed */
  foamSpeed: number;
  /** 0..1: how much of the surf zone is covered by foam */
  foamCoverage: number;
  /** seconds residual foam survives on the wet sand */
  foamLinger: number;

  // ------------------------------------------------------------------ sand
  /** dry sand albedo */
  dryColor: string;
  /** wet sand albedo */
  wetColor: string;
  /** dry marram / lyme-grass blades seen as ground cover */
  grassColor: string;
  /** moss and lichen on the old lava shelf */
  mossColor: string;
  /** rounded basalt gravel behind the storm ridge */
  gravelColor: string;
  /** exposed tuff / columnar basalt */
  rockColor: string;
  /** wind-packed snow on the upper mountain */
  snowColor: string;
  /** snowline elevation, metres above sea level */
  snowLine: number;
  /** snow coverage multiplier (0..1) */
  snowAmount: number;
  /** roughness of dry sand (0..1) */
  dryRoughness: number;
  /** roughness of wet sand (0..1) */
  wetRoughness: number;
  /** strength of procedural micro-relief normals */
  sandNormal: number;
  /** sand micro texture tiling multiplier */
  sandScale: number;
  /** caustic brightness on the seabed */
  caustic: number;
  /**
   * Diagnostic view, off by default and not exposed in the panel. Set it through
   * the URL, e.g. ?set=debugView:1
   *   1 = normalised crest height   2 = macro normal
   *   3 = water depth (m)           4 = surf foam mask
   */
  debugView: number;
}

export const defaultBeachParams = (): BeachParams => ({
  shallowColor: "#34464b",
  midColor: "#253843",
  deepColor: "#14232d",
  shallowDepth: 1.2,
  deepDepth: 9,
  waterAbsorb: 110,
  turbidity: 0.12,
  reflectivity: 0.78,
  sunSpec: 0.25,

  swellAmp: 1.80,
  swellWavelength: 120,
  swellPeriod: 10.5,
  swellDirection: 196,

  midAmp: 0.36,
  midWavelength: 34,
  midDirOffset: 18,
  midSpeed: 0.9,

  detailNormal: 0.90,
  detailFreq: 1.0,
  detailSpeed: 0.85,

  crestChop: 0.75,
  crestSharp: 0.55,
  crestBreak: 0.62,

  shoal: 0.85,
  foamCrest: 1.05,

  surfWidth: 45,
  surfAmp: 0.55,
  // Vertical run-up over a 1.8 % foreshore = 8.9 m of horizontal excursion per
  // unit. At 0.10 the swash only reached 5.6 m and, once floored, swept 2.5 m:
  // the waterline read as a stripe that twitched. 0.16 puts the tongue between
  // 2.9 m and 12 m inland depending on the lobe and the swell set, which is the
  // range at which a swash actually reads as an event arriving.
  runupAmp: 0.16,
  wetBand: 1.15,
  swashRetreat: 0.28,
  swashPeakDelay: 0.12,
  wetRecovery: 0.55,
  foamAmount: 0.78,
  foamScale: 2.0,
  foamSpeed: 0.5,
  foamCoverage: 0.46,
  foamLinger: 6.0,

  // Reynisfjara's sand is dark, not black. Measured against photographs of the
  // beach under an overcast sky it sits around 6 % reflectance, which is close
  // to three times the linear value of the old #343230. That value was chosen
  // when the beach was lit by a hard low sun; under the current cloud deck it
  // read as a hole in the scene with no grain visible at all.
  dryColor: "#2a2a2b",
  wetColor: "#17191c",
  grassColor: "#565b3d",
  mossColor: "#6b6b50",
  gravelColor: "#2e2e30",
  rockColor: "#202126",
  snowColor: "#c8d2d8",
  snowLine: 165,
  snowAmount: 0.9,
  dryRoughness: 0.88,
  wetRoughness: 0.45,
  sandNormal: 0.55,
  sandScale: 1.0,
  caustic: 0.35,
  debugView: 0,
});

export type BeachControl =
  | { kind: "number"; key: keyof BeachParams; label: string; min: number; max: number; step: number }
  | { kind: "color"; key: keyof BeachParams; label: string }
  | { kind: "bool"; key: keyof BeachParams; label: string };

export interface BeachGuiGroup {
  name: string;
  controls: BeachControl[];
}

/**
 * Single source of truth for the tuning panel. app.ts only walks this list, so
 * adding a parameter never requires touching the GUI layout.
 *
 * The wave groups are deliberately separate: the primary swell, the mid-scale
 * shape carrier and the high-frequency surface texture are three independent
 * knobs, not one blended "waviness" slider.
 */
export const beachGuiSchema: BeachGuiGroup[] = [
  {
    name: "水体",
    controls: [
      { kind: "color", key: "shallowColor", label: "浅水颜色" },
      { kind: "color", key: "midColor", label: "过渡水颜色" },
      { kind: "color", key: "deepColor", label: "深水颜色" },
      { kind: "number", key: "shallowDepth", label: "浅水过渡水深 (m)", min: 0.5, max: 8, step: 0.1 },
      { kind: "number", key: "deepDepth", label: "深水过渡水深 (m)", min: 8, max: 80, step: 0.5 },
      { kind: "number", key: "waterAbsorb", label: "水体吸收 (1/km)", min: 20, max: 260, step: 1 },
      { kind: "number", key: "turbidity", label: "浑浊度", min: 0, max: 1, step: 0.01 },
      { kind: "number", key: "reflectivity", label: "水面反射", min: 0, max: 1.2, step: 0.01 },
      { kind: "number", key: "sunSpec", label: "太阳高光", min: 0, max: 3, step: 0.01 },
    ],
  },
  {
    name: "主浪",
    controls: [
      { kind: "number", key: "swellAmp", label: "振幅 (m)", min: 0, max: 4, step: 0.01 },
      { kind: "number", key: "swellWavelength", label: "波长 (m)", min: 40, max: 420, step: 1 },
      { kind: "number", key: "swellPeriod", label: "周期 (s)", min: 3, max: 22, step: 0.1 },
      { kind: "number", key: "swellDirection", label: "传播方向 (°)", min: 0, max: 360, step: 1 },
    ],
  },
  {
    name: "中尺度",
    controls: [
      { kind: "number", key: "midAmp", label: "振幅比", min: 0, max: 0.6, step: 0.005 },
      { kind: "number", key: "midWavelength", label: "波长 (m)", min: 8, max: 160, step: 1 },
      { kind: "number", key: "midDirOffset", label: "方向偏移 (°)", min: 0, max: 70, step: 0.5 },
      { kind: "number", key: "midSpeed", label: "相对速度", min: 0.5, max: 1.5, step: 0.01 },
    ],
  },
  {
    name: "高频细节",
    controls: [
      { kind: "number", key: "detailNormal", label: "法线扰动强度", min: 0, max: 2, step: 0.01 },
      { kind: "number", key: "detailFreq", label: "空间频率", min: 0.3, max: 2.5, step: 0.01 },
      { kind: "number", key: "detailSpeed", label: "动画速度", min: 0, max: 2.5, step: 0.01 },
    ],
  },
  {
    name: "波峰形态",
    controls: [
      { kind: "number", key: "crestChop", label: "水平位移", min: 0, max: 1.2, step: 0.01 },
      { kind: "number", key: "crestSharp", label: "波峰锐度", min: 0, max: 1, step: 0.01 },
      { kind: "number", key: "crestBreak", label: "破碎倾向", min: 0, max: 1, step: 0.01 },
    ],
  },
  {
    name: "近岸衔接",
    controls: [
      { kind: "number", key: "shoal", label: "折射 / 摊高", min: 0, max: 1, step: 0.01 },
      { kind: "number", key: "foamCrest", label: "浪峰泡沫", min: 0, max: 2, step: 0.01 },
    ],
  },
  {
    name: "拍岸浪",
    controls: [
      { kind: "number", key: "surfWidth", label: "拍岸带宽度 (m)", min: 15, max: 120, step: 1 },
      { kind: "number", key: "surfAmp", label: "拍岸浪高 (m)", min: 0, max: 1.5, step: 0.01 },
      { kind: "number", key: "runupAmp", label: "涌浪爬升 (m)", min: 0, max: 0.6, step: 0.005 },
      { kind: "number", key: "swashRetreat", label: "回落幅度 (峰值比)", min: 0, max: 0.6, step: 0.01 },
      { kind: "number", key: "swashPeakDelay", label: "涌浪到峰值延迟 (周期比)", min: 0.02, max: 0.3, step: 0.01 },
    ],
  },
  {
    name: "泡沫 / 湿沙",
    controls: [
      { kind: "number", key: "foamAmount", label: "泡沫强度", min: 0, max: 2, step: 0.01 },
      { kind: "number", key: "foamCoverage", label: "泡沫覆盖率", min: 0.05, max: 0.95, step: 0.01 },
      { kind: "number", key: "foamScale", label: "泡沫尺度", min: 0.15, max: 2, step: 0.01 },
      { kind: "number", key: "foamSpeed", label: "泡沫流动速度", min: 0, max: 2, step: 0.01 },
      { kind: "number", key: "foamLinger", label: "泡沫残留时间 (s)", min: 0, max: 20, step: 0.5 },
      { kind: "number", key: "wetBand", label: "湿沙带宽 (m)", min: 0.2, max: 12, step: 0.1 },
      { kind: "number", key: "wetRecovery", label: "湿沙恢复速度 (m/s)", min: 0.02, max: 1.5, step: 0.01 },
    ],
  },
  {
    name: "沙滩",
    controls: [
      { kind: "color", key: "dryColor", label: "干沙颜色" },
      { kind: "color", key: "wetColor", label: "湿沙颜色" },
      { kind: "color", key: "grassColor", label: "沙草颜色" },
      { kind: "color", key: "mossColor", label: "苔藓颜色" },
      { kind: "color", key: "gravelColor", label: "砾石颜色" },
      { kind: "color", key: "rockColor", label: "岩壁颜色" },
      { kind: "color", key: "snowColor", label: "积雪颜色" },
      { kind: "number", key: "snowLine", label: "雪线高度 (m)", min: 60, max: 360, step: 5 },
      { kind: "number", key: "snowAmount", label: "积雪覆盖", min: 0, max: 1, step: 0.01 },
      { kind: "number", key: "dryRoughness", label: "干沙粗糙度", min: 0.25, max: 1, step: 0.01 },
      { kind: "number", key: "wetRoughness", label: "湿沙粗糙度", min: 0.05, max: 0.9, step: 0.01 },
      { kind: "number", key: "sandNormal", label: "沙面法线强度", min: 0, max: 1.5, step: 0.01 },
      { kind: "number", key: "sandScale", label: "沙纹理平铺", min: 0.4, max: 2.5, step: 0.01 },
      { kind: "number", key: "caustic", label: "水下焦散", min: 0, max: 2, step: 0.01 },
    ],
  },
];

/** A handy runtime view of the renderer-independent defaults. */
export type BeachColorKey = "shallowColor" | "midColor" | "deepColor" | "dryColor" | "wetColor";

export const beachColorKeys: BeachColorKey[] = [
  "shallowColor",
  "midColor",
  "deepColor",
  "dryColor",
  "wetColor",
];

/** THREE is only imported for typing in this module; keep the import erased. */
export type ColorLike = THREE.Color;
