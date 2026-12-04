/**
 * Jour/nuit et météo du ciel.
 *
 * On calcule la vraie position du soleil (hauteur + azimut) pour une date, une heure et un lieu
 * donnés (algorithme NOAA simplifié), puis on en déduit les réglages d'éclairage : direction et
 * couleur du soleil, lumière d'ambiance, couleur de l'horizon/brouillard, réglages du ciel
 * physique. La météo (couverture nuageuse, pluie) grise et assombrit l'ensemble.
 *
 * Repère du monde : +x = est, −z = nord, +y = haut.
 */

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

export interface SunPos {
  /** hauteur du soleil au-dessus de l'horizon, en degrés (négatif = sous l'horizon) */
  elevation: number;
  /** azimut en degrés depuis le nord, dans le sens des aiguilles (N=0, E=90, S=180, O=270) */
  azimuth: number;
}

/** Position du soleil pour une date (locale, convertie en UTC) et un lieu. */
export function sunPosition(date: Date, lat: number, lon: number): SunPos {
  const startOfYear = Date.UTC(date.getUTCFullYear(), 0, 0);
  const dayOfYear = (date.getTime() - startOfYear) / 86400000;
  const hoursUTC = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  const gamma = (2 * Math.PI / 365) * (dayOfYear - 1 + (hoursUTC - 12) / 24);
  const eqtime = 229.18 * (0.000075 + 0.001868 * Math.cos(gamma) - 0.032077 * Math.sin(gamma)
    - 0.014615 * Math.cos(2 * gamma) - 0.040849 * Math.sin(2 * gamma));
  const decl = 0.006918 - 0.399912 * Math.cos(gamma) + 0.070257 * Math.sin(gamma)
    - 0.006758 * Math.cos(2 * gamma) + 0.000907 * Math.sin(2 * gamma)
    - 0.002697 * Math.cos(3 * gamma) + 0.00148 * Math.sin(3 * gamma);
  const timeOffset = eqtime + 4 * lon; // minutes (est = positif)
  const tst = hoursUTC * 60 + timeOffset; // temps solaire vrai, minutes
  const ha = (tst / 4 - 180) * RAD; // angle horaire
  const latR = lat * RAD;
  const cosZen = Math.sin(latR) * Math.sin(decl) + Math.cos(latR) * Math.cos(decl) * Math.cos(ha);
  const zen = Math.acos(Math.min(1, Math.max(-1, cosZen)));
  const elevation = 90 - zen * DEG;
  const sinZen = Math.sin(zen);
  let azimuth = 180;
  if (sinZen > 1e-4) {
    const cosAz = (Math.sin(decl) - Math.sin(latR) * cosZen) / (Math.cos(latR) * sinZen);
    const a = Math.acos(Math.min(1, Math.max(-1, cosAz))) * DEG;
    azimuth = ha > 0 ? (a + 180) % 360 : (540 - a) % 360;
  }
  return { elevation, azimuth };
}

/** Vecteur unité pointant VERS le soleil, dans le repère du monde. */
export function sunDirection(p: SunPos): [number, number, number] {
  const el = p.elevation * RAD, az = p.azimuth * RAD;
  const ch = Math.cos(el);
  const x = ch * Math.sin(az);      // est
  const z = -ch * Math.cos(az);     // nord = −z
  const y = Math.sin(el);           // haut
  const n = Math.hypot(x, y, z) || 1;
  return [x / n, y / n, z / n];
}

/** Météo appliquée au ciel (0 = ciel clair). */
export interface SkyWeather {
  /** couverture nuageuse 0..1 */
  cloud: number;
  /** pluie en cours */
  rain: boolean;
}

/** Réglages d'éclairage et de ciel prêts à appliquer à la scène. */
export interface SkyLook {
  sunDir: [number, number, number];
  sunColor: string;
  sunIntensity: number;
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  /** couleur de l'horizon = brouillard = fond */
  horizon: string;
  /** réglages du ciel physique de three.js */
  turbidity: number;
  rayleigh: number;
  mie: number;
  /** 0 = nuit noire, 1 = plein jour (pour le fondu du voile d'étoiles, etc.) */
  daylight: number;
  /** vrai s'il fait assez sombre pour allumer un feu avant */
  night: boolean;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

function hexToRgb(h: string): [number, number, number] {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}
/** mélange deux couleurs hex (t=0 → a, t=1 → b) */
export function mixHex(a: string, b: string, t: number): string {
  const [ar, ag, ab] = hexToRgb(a), [br, bg, bb] = hexToRgb(b);
  return rgbToHex(lerp(ar, br, t), lerp(ag, bg, t), lerp(ab, bb, t));
}

/**
 * Déduit l'éclairage de la hauteur du soleil et de la météo.
 * Repères de hauteur : > 10° plein jour ; 0–10° soleil rasant (doré) ; −6–0° crépuscule ;
 * < −6° nuit.
 */
export function skyLook(pos: SunPos, w: SkyWeather = { cloud: 0, rain: false }): SkyLook {
  const el = pos.elevation;
  const cloud = clamp01(w.cloud);
  // fondu jour (1) → nuit (0) autour de l'horizon
  const daylight = clamp01((el + 6) / 12);
  // fondu « soleil rasant » : maximal quand le soleil est bas et encore au-dessus de l'horizon
  const golden = clamp01(1 - Math.abs(el - 4) / 10) * clamp01((el + 2) / 6);

  // couleur du soleil : blanc chaud en plein jour, orangé au ras, éteint la nuit
  const sunColor = mixHex('#fff0d6', '#ff8347', golden * 0.8);
  // intensité : forte en plein jour, nulle la nuit, atténuée par les nuages
  const sunIntensity = lerp(0, 2.6, clamp01(el / 12)) * lerp(1, 0.25, cloud);

  // horizon : bleu clair (jour) → gris (couvert) → orangé (crépuscule) → bleu nuit
  let horizon = mixHex('#b9d0e6', '#9aa3ab', cloud);        // jour, selon les nuages
  horizon = mixHex('#2a3550', horizon, daylight);           // fondu vers la nuit
  horizon = mixHex(horizon, '#e8a365', golden * (1 - cloud) * 0.7); // teinte crépuscule

  // lumière d'ambiance (ciel/sol) : garde un minimum la nuit pour que le décor reste lisible
  const hemiSky = mixHex('#1c2744', mixHex('#bcd6ff', '#c3c8cc', cloud), daylight);
  const hemiGround = mixHex('#141a22', mixHex('#55613a', '#4b4f49', cloud), daylight);
  const hemiIntensity = lerp(0.14, 0.9, daylight) * lerp(1, 0.8, cloud);

  // ciel physique : les nuages augmentent la turbidité (voile laiteux) et réduisent le bleu
  const turbidity = lerp(2.5, 11, cloud) + (w.rain ? 3 : 0);
  const rayleigh = lerp(2.4, 0.6, cloud);
  const mie = lerp(0.004, 0.02, cloud);

  return {
    sunDir: sunDirection(pos),
    sunColor, sunIntensity,
    hemiSky, hemiGround, hemiIntensity,
    horizon, turbidity, rayleigh, mie,
    daylight, night: el < -1,
  };
}
