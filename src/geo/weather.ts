/**
 * Météo réelle du jour, via Open-Meteo (gratuit, sans clé ni compte).
 *
 * On n'envoie QUE les coordonnées du parcours (aucune donnée personnelle). Le résultat sert à
 * régler le vent (en course) et l'aspect du ciel (nuages, pluie). En cas d'absence de réseau ou
 * d'erreur, on renvoie null et la sortie garde son réglage manuel / un ciel clair.
 */

export interface WeatherNow {
  /** vitesse du vent à 10 m, en m/s */
  windSpeed: number;
  /** direction d'où vient le vent, en degrés (0 = nord, 90 = est) */
  windFrom: number;
  /** couverture nuageuse 0..1 */
  cloud: number;
  /** précipitations du moment, en mm */
  precip: number;
  /** pluie/averse/neige en cours */
  rain: boolean;
  /** température de l'air, °C */
  temperature: number;
  /** vrai s'il fait jour d'après le service (secours : on recalcule la position du soleil) */
  isDay: boolean;
}

const cache = new Map<string, WeatherNow | null>();

/** Code météo Open-Meteo (WMO) correspondant à des précipitations. */
function isPrecip(code: number): boolean {
  // 51..67 bruine/pluie, 71..77 neige, 80..82 averses, 85..86 averses de neige, 95..99 orages
  return (code >= 51 && code <= 67) || (code >= 71 && code <= 86) || code >= 95;
}

/**
 * Récupère la météo du moment pour un point. Résultat mis en cache pour la session (par zone
 * arrondie), pour ne pas rappeler le service à chaque sortie au même endroit.
 */
export async function fetchWeather(lat: number, lon: number, signal?: AbortSignal): Promise<WeatherNow | null> {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}`
    + `&current=temperature_2m,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m,precipitation,is_day`
    + `&wind_speed_unit=ms`;
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json() as { current?: Record<string, number> };
    const c = j.current;
    if (!c) throw new Error('no current');
    const code = c.weather_code ?? 0;
    const w: WeatherNow = {
      windSpeed: Math.max(0, c.wind_speed_10m ?? 0),
      windFrom: c.wind_direction_10m ?? 0,
      cloud: Math.min(1, Math.max(0, (c.cloud_cover ?? 0) / 100)),
      precip: Math.max(0, c.precipitation ?? 0),
      rain: isPrecip(code) || (c.precipitation ?? 0) > 0.05,
      temperature: c.temperature_2m ?? 15,
      isDay: (c.is_day ?? 1) === 1,
    };
    cache.set(key, w);
    return w;
  } catch {
    cache.set(key, null);
    return null;
  }
}

/** Convertit une direction « d'où vient le vent » (degrés) + vitesse (m/s) en vecteur monde. */
export function windVector(windFrom: number, speed: number): { x: number; z: number } {
  // le vent souffle VERS (windFrom + 180). Repère : est = +x, nord = −z.
  const to = (windFrom + 180) * Math.PI / 180;
  return { x: speed * Math.sin(to), z: -speed * Math.cos(to) };
}
