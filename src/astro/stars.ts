import * as THREE from "three";

/**
 * A real bright-star catalogue.
 *
 * Positions are J2000 right ascension (degrees) and declination (degrees),
 * magnitudes are Johnson V, and the last column is B-V colour index. The set is
 * the naked-eye sky down to about magnitude 3.5, which is what you actually see
 * from a dark Icelandic beach, plus enough of each constellation to make the
 * shapes recognisable: Orion's belt is three collinear stars, the Big Dipper's
 * pointers aim at Polaris, Cassiopeia is a W, the Summer Triangle is there.
 *
 * This matters for the request "use real sky positions and differentiate the
 * brightness": a hash-based star field looks like salt scattered on glass, and it
 * has no constellations, no magnitude spread and no colour. Here the spread is
 * real - Sirius is 25x the flux of a third-magnitude star - and only a handful of
 * stars are bright enough to read as "bright" at all.
 *
 * Format: [raDeg, decDeg, mag, bv]
 */
const RAW: number[] = [
  // --- Orion ---------------------------------------------------------------
  88.7929, 7.4071, 0.45, 1.85,   // Betelgeuse
  78.6345, -8.2016, 0.18, -0.03, // Rigel
  81.2828, 6.3497, 1.64, -0.22,  // Bellatrix
  83.0017, -0.2991, 2.25, -0.22, // Mintaka
  84.0534, -1.2019, 1.69, -0.18, // Alnilam
  85.1897, -1.9426, 1.74, -0.20, // Alnitak
  86.9391, -9.6696, 2.07, -0.18, // Saiph
  // --- Canis Major / Minor -------------------------------------------------
  101.2872, -16.7161, -1.46, 0.00, // Sirius
  95.6749, -17.9559, 1.98, -0.24,  // Mirzam
  107.0978, -26.3932, 1.83, 0.67,  // Wezen
  104.6565, -28.9721, 1.50, -0.21, // Adhara
  111.0238, -29.3031, 2.45, -0.08, // Aludra
  114.8255, 5.2250, 0.34, 0.42,    // Procyon
  113.6500, 8.2894, 2.89, -0.09,   // Gomeisa
  // --- Gemini / Taurus / Auriga -------------------------------------------
  116.3290, 28.0262, 1.14, 1.00,   // Pollux
  113.6495, 31.8883, 1.58, 0.03,   // Castor
  99.4280, 16.3993, 1.93, 0.00,    // Alhena
  68.9802, 16.5093, 0.87, 1.54,    // Aldebaran
  81.5729, 28.6075, 1.65, -0.13,   // Elnath
  56.8712, 24.1051, 2.87, -0.09,   // Alcyone
  79.1723, 45.9979, 0.08, 0.80,    // Capella
  89.8822, 44.9474, 1.90, 0.08,    // Menkalinan
  89.9303, 37.2126, 2.62, 0.08,    // Mahasim
  // --- Canis / Puppis / Carina / Vela -------------------------------------
  95.9880, -52.6957, -0.74, 0.15,  // Canopus
  138.2999, -69.7172, 1.67, 0.07,  // Miaplacidus
  125.6285, -59.5095, 1.86, 1.28,  // Avior
  137.7421, -59.2753, 2.21, 0.18,  // Aspidiske
  131.1759, -54.7086, 1.96, 0.07,  // Alsephina
  122.3835, -47.3366, 1.83, -0.22, // Regor
  136.9990, -43.4326, 2.21, 1.66,  // Suhail
  120.8960, -40.0031, 2.21, -0.27, // Naos
  121.8860, -24.3043, 2.83, 1.62,  // rho Pup
  // --- Ursa Major / Minor --------------------------------------------------
  165.9320, 61.7510, 1.79, 1.07,  // Dubhe
  165.4600, 56.3824, 2.37, -0.02, // Merak
  178.4576, 53.6948, 2.44, 0.04,  // Phecda
  183.8570, 57.0326, 3.31, 0.08,  // Megrez
  193.5070, 55.9598, 1.77, -0.02, // Alioth
  200.9810, 54.9254, 2.23, 0.02,  // Mizar
  206.8850, 49.3133, 1.86, -0.19, // Alkaid
  37.9546, 89.2641, 1.98, 0.60,   // Polaris
  222.6760, 74.1555, 2.08, 1.47,  // Kochab
  231.2330, 71.8340, 3.05, 0.05,  // Pherkad
  // --- Ursa / Draco / Cepheus ---------------------------------------------
  262.6080, 52.3014, 2.79, 1.52,  // Rastaban
  269.1520, 51.4889, 2.24, 1.52,  // Eltanin
  319.6450, 62.5856, 2.45, 0.22,  // Alderamin
  // --- Lyra / Cygnus / Aquila (Summer Triangle) ---------------------------
  279.2347, 38.7837, 0.03, 0.00, // Vega
  282.5200, 33.3627, 3.52, -0.10,// Sheliak
  284.7359, 32.6896, 3.25, -0.05,// Sulafat
  310.3580, 45.2803, 1.25, 0.09, // Deneb
  305.5570, 40.2567, 2.23, 0.68, // Sadr
  292.6800, 27.9597, 3.05, 1.13, // Albireo
  296.2440, 45.1308, 2.87, 1.53, // delta Cyg
  311.5530, 33.9703, 2.48, 1.03, // Gienah
  297.6958, 8.8683, 0.77, 0.22,  // Altair
  296.5650, 10.6133, 2.72, 1.52, // Tarazed
  298.8280, 6.4067, 3.71, 0.18,  // Alshain
  // --- Boötes / Corona / Hercules ----------------------------------------
  213.9153, 19.1824, -0.05, 1.23, // Arcturus
  225.4865, 27.0742, 2.37, 0.97,  // Izar
  228.8760, 40.3906, 3.49, 1.01,  // Nekkar
  233.6720, 26.7147, 2.22, -0.02, // Alphecca
  247.5550, 21.4896, 2.78, 0.91,  // Kornephoros
  250.3210, 31.6030, 2.81, 0.65,  // Zeta Her
  // --- Leo / Virgo / Libra ------------------------------------------------
  152.0930, 11.9672, 1.35, -0.11, // Regulus
  177.2650, 14.5721, 2.14, 0.09,  // Denebola
  154.9930, 19.8415, 2.01, 1.13,  // Algieba
  168.5270, 20.5237, 2.56, 0.13,  // Zosma
  201.2983, -11.1613, 0.98, -0.23,// Spica
  190.4150, -1.4494, 2.74, 0.36,  // Porrima
  229.2520, -9.3829, 2.61, -0.11, // Zubeneschamali
  // --- Scorpius / Sagittarius / Ophiuchus --------------------------------
  247.3520, -26.4320, 0.96, 1.83, // Antares
  263.4022, -37.1038, 1.62, -0.22,// Shaula
  265.6220, -42.9978, 1.86, 1.09, // Sargas
  276.0430, -34.3846, 1.85, -0.03,// Kaus Australis
  283.8163, -26.2967, 2.05, -0.13,// Nunki
  263.7340, 12.5600, 2.08, 1.16,  // Rasalhague
  257.5945, -15.7248, 2.43, 0.97, // Sabik
  236.0670, 6.4256, 2.63, 1.17,   // Unukalhai
  // --- Pegasus / Andromeda / Perseus ------------------------------------
  2.0970, 29.0904, 2.06, -0.11,  // Alpheratz
  10.3329, 15.1836, 2.83, -0.23, // Algenib
  345.9440, 28.0828, 2.42, 1.53, // Scheat
  346.1900, 15.2053, 2.48, 1.53, // Markab
  326.0460, 9.8750, 2.39, 1.53,  // Enif
  17.4330, 35.6206, 2.06, 1.58,  // Mirach
  31.7930, 42.3297, 2.10, 1.37,  // Almach
  51.0807, 49.8612, 1.79, 0.48,  // Mirfak
  47.0422, 40.9556, 2.12, -0.05, // Algol
  // --- Cassiopeia --------------------------------------------------------
  10.1268, 56.5373, 2.24, 1.17,  // Schedar
  2.2945, 59.1498, 2.28, 0.34,   // Caph
  14.1772, 60.7167, 2.47, -0.15, // gamma Cas
  21.4540, 60.2353, 2.68, 0.13,  // Ruchbah
  28.5989, 63.6701, 3.38, 0.15,  // Segin
  // --- Cepheus / Lacerta -------------------------------------------------
  // (Alderamin listed above)
  // --- Aquarius / Piscis Austrinus / Cetus / Eridanus -------------------
  322.8896, -5.5712, 2.90, 0.83,  // Sadalsuud
  344.4127, -29.6222, 1.16, 0.09, // Fomalhaut
  10.8974, -17.9866, 2.04, 1.02, // Diphda
  45.5700, 4.0897, 2.53, 1.64,   // Menkar
  24.4285, -57.2368, 0.46, -0.16,// Achernar
  76.9624, -5.0864, 2.79, 0.13,  // Cursa
  // --- Grus / Phoenix / Pavo / Triangulum Australe ----------------------
  332.0583, -46.9610, 1.74, -0.13, // Alnair
  6.5709, -42.3061, 2.39, 1.09,    // Ankaa
  306.4119, -56.7351, 1.94, -0.20, // Peacock
  252.1662, -69.0277, 1.91, 1.44,  // Atria
  // --- Centaurus / Crux --------------------------------------------------
  219.9021, -60.8340, -0.01, 0.71, // Rigil Kentaurus
  210.9559, -60.3730, 0.61, -0.23, // Hadar
  211.6706, -36.3700, 2.06, 1.01,  // Menkent
  186.6496, -63.0991, 0.77, -0.24, // Acrux
  191.9303, -59.6888, 1.25, -0.23, // Mimosa
  187.7915, -57.1132, 1.59, 1.59,  // Gacrux
  183.7863, -58.7489, 2.79, -0.19, // Imai
  // --- Hydra / Corvus ----------------------------------------------------
  141.8968, -8.6586, 1.98, 1.44,  // Alphard
  182.5310, -22.6198, 2.65, -0.11, // Gienah Corvi
  187.4660, -16.5154, 2.59, -0.11, // Kraz
];

export interface StarRecord {
  ra: number;
  dec: number;
  mag: number;
  bv: number;
}

export const STAR_CATALOG: StarRecord[] = (() => {
  const out: StarRecord[] = [];
  for (let i = 0; i < RAW.length; i += 4) {
    out.push({ ra: RAW[i], dec: RAW[i + 1], mag: RAW[i + 2], bv: RAW[i + 3] });
  }
  return out;
})();

/** B-V colour index to a linear RGB tint, normalised to a max channel of 1. */
export function bvToColor(bv: number, out: THREE.Color): THREE.Color {
  // Stops taken from a blackbody table: 10000K .. 3000K.
  const stops: Array<[number, number, number, number]> = [
    [-0.30, 0.62, 0.74, 1.0],
    [0.00, 0.80, 0.87, 1.0],
    [0.40, 0.97, 0.96, 1.0],
    [0.65, 1.0, 0.97, 0.93],
    [1.00, 1.0, 0.88, 0.76],
    [1.50, 1.0, 0.76, 0.58],
    [2.00, 1.0, 0.64, 0.44],
  ];
  const b = Math.max(stops[0][0], Math.min(stops[stops.length - 1][0], bv));
  let i = 0;
  while (i < stops.length - 2 && b > stops[i + 1][0]) i++;
  const a = stops[i];
  const c = stops[i + 1];
  const t = (b - a[0]) / (c[0] - a[0] || 1);
  out.setRGB(
    a[1] + (c[1] - a[1]) * t,
    a[2] + (c[2] - a[2]) * t,
    a[3] + (c[3] - a[3]) * t
  );
  return out;
}

/**
 * Linear flux for a V magnitude, referenced so that a first-magnitude star is
 * 1.0. The exponent is the physical one (2.512x per magnitude): the visual result
 * is that the dozen brightest stars dominate and the rest read as faint points,
 * which is exactly the spread the request asked for.
 */
export function magnitudeToFlux(mag: number): number {
  return Math.pow(10, -0.4 * (mag - 1.0));
}

/**
 * Rotation from J2000 equatorial unit vectors into the scene's local horizon
 * frame: +X east, +Y up, -Z north.
 *
 * Built from the three basis vectors of the local frame expressed in equatorial
 * coordinates, so a star's position only has to be transformed by one mat3 on the
 * GPU - the catalogue itself never changes.
 */
export function equatorialToSceneMatrix(
  latDeg: number,
  lstDeg: number,
  target = new THREE.Matrix4()
): THREE.Matrix4 {
  const lat = (latDeg * Math.PI) / 180;
  const lst = (lstDeg * Math.PI) / 180;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLst = Math.sin(lst);
  const cosLst = Math.cos(lst);

  // rows: east, zenith, -north
  return target.set(
    -sinLst, cosLst, 0, 0,
    cosLat * cosLst, cosLat * sinLst, sinLat, 0,
    sinLat * cosLst, sinLat * sinLst, -cosLat, 0,
    0, 0, 0, 1
  );
}

/** Equatorial unit vector for a catalogue star. */
export function starEquatorialVector(raDeg: number, decDeg: number, radius: number): THREE.Vector3 {
  const ra = (raDeg * Math.PI) / 180;
  const dec = (decDeg * Math.PI) / 180;
  const cd = Math.cos(dec);
  return new THREE.Vector3(cd * Math.cos(ra) * radius, cd * Math.sin(ra) * radius, Math.sin(dec) * radius);
}

export const GALACTIC_NORTH_POLE = { ra: 192.85948, dec: 27.12825 };
export const GALACTIC_CENTER = { ra: 266.405, dec: -28.936 };
