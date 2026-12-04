/**
 * Solar and lunar position from a UTC instant.
 *
 * The sun uses the NOAA / Meeus low-precision solar position algorithm: it is
 * the same series that NOAA's solar calculator publishes, accurate to about
 * 0.01 deg in declination and 0.1 min in the equation of time, which is far
 * better than anything a sky shader needs. The moon uses the abridged Meeus
 * lunar theory (main periodic terms only), good to roughly a degree - enough for
 * a correct phase, a correct rise/set and a moon that sits in the right part of
 * the sky.
 *
 * Everything here is pure math with no Three.js dependency, so it can be unit
 * tested and reused by the star map baker.
 *
 * Reference site: Reynisfjara, south Iceland (63.4039 N, 19.0459 W). That is the
 * black-sand beach this scene models, so the day length, the sun's arc and the
 * star field all match what a photograph from that beach would show.
 */

export const REYNISFJARA = {
  latitude: 63.4039,
  longitude: -19.0459,
  /** metres above sea level; only used for horizon dip. */
  elevation: 5,
};

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

/** Julian day (with fraction) from a UTC Date. */
export function julianDay(date: Date): number {
  return date.getTime() / 86400000 + 2440587.5;
}

/** Julian centuries since J2000.0. */
export function julianCentury(jd: number): number {
  return (jd - 2451545.0) / 36525.0;
}

/** Greenwich mean sidereal time, degrees (0..360). */
export function gmst(jd: number): number {
  const t = julianCentury(jd);
  let deg =
    280.46061837 +
    360.98564736629 * (jd - 2451545.0) +
    0.000387933 * t * t -
    (t * t * t) / 38710000.0;
  deg %= 360;
  if (deg < 0) deg += 360;
  return deg;
}

export interface EquatorialCoord {
  /** right ascension, degrees 0..360 */
  ra: number;
  /** declination, degrees -90..90 */
  dec: number;
}

/** Convert an equatorial coordinate to a horizontal one for a site and time. */
export function equatorialToHorizontal(
  raDeg: number,
  decDeg: number,
  latDeg: number,
  lstDeg: number
): { altitude: number; azimuth: number } {
  const ra = raDeg * DEG;
  const dec = decDeg * DEG;
  const lat = latDeg * DEG;
  // hour angle, wrapped to -180..180
  let H = lstDeg - raDeg;
  H = ((((H + 180) % 360) + 360) % 360) - 180;
  const h = H * DEG;

  const sinAlt =
    Math.sin(dec) * Math.sin(lat) + Math.cos(dec) * Math.cos(lat) * Math.cos(h);
  const alt = Math.asin(Math.max(-1, Math.min(1, sinAlt)));

  // Azimuth from north increasing eastward, via atan2. The textbook acos form is
  // used more often but it is ill-conditioned within a degree of due north and due
  // south, which is exactly where this site sits at solar noon.
  const az = Math.atan2(
    -Math.cos(dec) * Math.sin(h),
    (Math.sin(dec) - sinAlt * Math.sin(lat)) / (Math.cos(lat) || 1e-9)
  ) * RAD;

  return { altitude: alt * RAD, azimuth: (az + 360) % 360 };
}

export interface SunPosition {
  /** altitude above the horizon, degrees (negative below) */
  altitude: number;
  /** azimuth from north, degrees, clockwise */
  azimuth: number;
  /** declination, degrees */
  declination: number;
  /** equation of time, minutes */
  equationOfTime: number;
  /** local apparent solar time in hours 0..24 */
  solarTime: number;
}

/**
 * NOAA solar position.
 *
 * @param date  UTC instant
 * @param latDeg latitude, north positive
 * @param lonDeg longitude, east positive
 */
export function sunPosition(date: Date, latDeg: number, lonDeg: number): SunPosition {
  const jd = julianDay(date);
  const t = julianCentury(jd);

  const L0 = 280.46646 + t * (36000.76983 + 0.0003032 * t);
  const M = 357.52911 + t * (35999.05029 - 0.0001537 * t);
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
  const mRad = M * DEG;

  const C =
    Math.sin(mRad) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * mRad) * (0.019993 - 0.000101 * t) +
    Math.sin(3 * mRad) * 0.000289;

  const trueLong = L0 + C;
  const omega = 125.04 - 1934.136 * t;
  const lambda = trueLong - 0.00569 - 0.00478 * Math.sin(omega * DEG);

  const eps0 =
    23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60;
  const eps = eps0 + 0.00256 * Math.cos(omega * DEG);

  const sinDec = Math.sin(eps * DEG) * Math.sin(lambda * DEG);
  const declination = Math.asin(Math.max(-1, Math.min(1, sinDec))) * RAD;

  // equation of time, minutes
  const y = Math.tan((eps * DEG) / 2) ** 2;
  const L0r = L0 * DEG;
  const eqTime =
    4 *
    RAD *
    (y * Math.sin(2 * L0r) -
      2 * e * Math.sin(mRad) +
      4 * e * y * Math.sin(mRad) * Math.cos(2 * L0r) -
      0.5 * y * y * Math.sin(4 * L0r) -
      1.25 * e * e * Math.sin(2 * mRad));

  const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
  // true solar time in minutes, wrapped to a day
  let tst = (utcMinutes + eqTime + 4 * lonDeg) % 1440;
  if (tst < 0) tst += 1440;
  const hourAngle = tst / 4 - 180; // degrees

  const lat = latDeg * DEG;
  const dec = declination * DEG;
  const hRad = hourAngle * DEG;
  const sinAlt = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(hRad);
  const altitude = Math.asin(Math.max(-1, Math.min(1, sinAlt))) * RAD;

  const azimuth = (Math.atan2(
    -Math.cos(dec) * Math.sin(hRad),
    (Math.sin(dec) - sinAlt * Math.sin(lat)) / (Math.cos(lat) || 1e-9)
  ) * RAD + 360) % 360;

  return {
    altitude,
    azimuth,
    declination,
    equationOfTime: eqTime,
    solarTime: tst / 60,
  };
}

export interface MoonPosition {
  altitude: number;
  azimuth: number;
  /** 0 = new, 0.5 = full, 1 = new again */
  phase: number;
  /** illuminated fraction of the disc, 0..1 */
  illuminated: number;
  /** apparent angular radius, degrees */
  angularRadius: number;
}

/**
 * Abridged lunar position (Meeus ch. 47, main terms). Returns the geocentric
 * direction converted to the horizon for the site.
 */
export function moonPosition(date: Date, latDeg: number, lonDeg: number): MoonPosition {
  const jd = julianDay(date);
  const t = julianCentury(jd);

  // mean elements
  const Lp = 218.3164477 + 481267.88123421 * t;
  const D = 297.8501921 + 445267.1114034 * t;
  const M = 357.5291092 + 35999.0502909 * t;
  const Mp = 134.9633964 + 477198.8675055 * t;
  const F = 93.272095 + 483202.0175233 * t;

  const d = D * DEG;
  const m = M * DEG;
  const mp = Mp * DEG;
  const f = F * DEG;

  // longitude: main periodic terms (degrees)
  const dLon =
    6.288774 * Math.sin(mp) +
    1.274027 * Math.sin(2 * d - mp) +
    0.658314 * Math.sin(2 * d) +
    0.213618 * Math.sin(2 * mp) -
    0.185116 * Math.sin(m) -
    0.114332 * Math.sin(2 * f) +
    0.058793 * Math.sin(2 * d - 2 * mp) +
    0.057066 * Math.sin(2 * d - m - mp) +
    0.053322 * Math.sin(2 * d + mp) +
    0.045758 * Math.sin(2 * d - m) -
    0.040923 * Math.sin(m - mp) -
    0.034720 * Math.sin(d) -
    0.030383 * Math.sin(m + mp) +
    0.015327 * Math.sin(2 * d - 2 * f) -
    0.012528 * Math.sin(mp + 2 * f) +
    0.010980 * Math.sin(mp - 2 * f);

  // latitude: main terms
  const dLat =
    5.128122 * Math.sin(f) +
    0.280602 * Math.sin(mp + f) +
    0.277693 * Math.sin(mp - f) +
    0.173237 * Math.sin(2 * d - f) +
    0.055413 * Math.sin(2 * d - mp + f) +
    0.046271 * Math.sin(2 * d - mp - f) +
    0.032573 * Math.sin(2 * d + f);

  // parallax-corrected distance (km) -> angular radius
  const distKm =
    385000.56 -
    20905.355 * Math.cos(mp) -
    3699.111 * Math.cos(2 * d - mp) -
    2955.968 * Math.cos(2 * d) -
    569.925 * Math.cos(2 * mp);

  const lambda = (Lp + dLon) * DEG;
  const beta = dLat * DEG;
  const eps = (23.4392911 - 0.0130042 * t) * DEG;

  // ecliptic -> equatorial
  const sinDec = Math.sin(beta) * Math.cos(eps) + Math.cos(beta) * Math.sin(eps) * Math.sin(lambda);
  const dec = Math.asin(Math.max(-1, Math.min(1, sinDec)));
  const raY = Math.sin(lambda) * Math.cos(eps) - Math.tan(beta) * Math.sin(eps);
  const raX = Math.cos(lambda);
  let ra = Math.atan2(raY, raX) * RAD;
  if (ra < 0) ra += 360;

  const lst = gmst(jd) + lonDeg;
  const { altitude, azimuth } = equatorialToHorizontal(ra, dec * RAD, latDeg, lst);

  // phase angle from the sun direction
  const sun = sunPosition(date, latDeg, lonDeg);
  const sunRa = sun.azimuth === undefined ? 0 : 0; // unused, kept for clarity
  void sunRa;
  // elongation between sun and moon, both in ecliptic longitude
  const sunLon = sunEclipticLongitude(t);
  let elong = (Lp + dLon - sunLon) % 360;
  if (elong < 0) elong += 360;
  const phase = elong / 360;
  const illuminated = (1 - Math.cos(elong * DEG)) * 0.5;

  return {
    altitude,
    azimuth,
    phase,
    illuminated,
    angularRadius: Math.atan(1737.4 / distKm) * RAD,
  };
}

/** Apparent geocentric ecliptic longitude of the sun, degrees. */
function sunEclipticLongitude(t: number): number {
  const L0 = 280.46646 + t * (36000.76983 + 0.0003032 * t);
  const M = (357.52911 + t * (35999.05029 - 0.0001537 * t)) * DEG;
  const C =
    Math.sin(M) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * M) * (0.019993 - 0.000101 * t) +
    Math.sin(3 * M) * 0.000289;
  return (L0 + C - 0.00569) % 360;
}

/**
 * Direction vector for a horizontal coordinate, in the scene's convention:
 * Y up, -Z north, +X east.
 */
export function horizontalToDirection(altitudeDeg: number, azimuthDeg: number, out: { x: number; y: number; z: number }) {
  const alt = altitudeDeg * DEG;
  const az = azimuthDeg * DEG;
  const cosAlt = Math.cos(alt);
  out.x = cosAlt * Math.sin(az);
  out.y = Math.sin(alt);
  out.z = -cosAlt * Math.cos(az);
  return out;
}

/** Hours of day (local solar) as a Date-independent fraction, for the cycle. */
export function dayOfYear(date: Date): number {
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  return Math.floor((date.getTime() - start) / 86400000);
}
