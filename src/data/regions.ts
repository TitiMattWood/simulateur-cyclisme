/**
 * Les deux cartes (« régions ») du mode Balade.
 *
 * Contrairement aux anciens « mondes » (de simples étiquettes), une région possède une
 * EMPRISE géographique (bounding box lat/lon). Elle sert à deux choses :
 *  - décider si un parcours est « dans la carte » (→ vraies données IGN) ou « hors carte »
 *    (→ monde entièrement simulé) ;
 *  - cadrer le choix du point de départ (recherche d'adresse biaisée, lieux préréglés, centre).
 *
 * Aucune donnée n'est préchargée ici : le relief/sol/routes restent streamés à la demande
 * depuis l'IGN quand on roule dans une région. L'emprise n'est qu'un cadre logique.
 */
import type { BBox } from '../geo/ign';
import type { GpxPoint } from '../geo/gpx';
import type { I18nKey } from '../i18n';

export type RegionId = 'mabanlieue' | 'goldcoast';

export interface MapRegion {
  id: RegionId;
  /** clé i18n du nom affiché (ex. « MaBanlieue ») */
  nameKey: I18nKey;
  /** clé i18n du sous-titre (ex. « Île-de-France ») */
  subKey: I18nKey;
  /** emprise : un point dedans = vraies données IGN disponibles */
  bbox: BBox;
  /** point de départ par défaut (« départ au centre ») */
  center: { lat: number; lon: number };
}

export const REGIONS: MapRegion[] = [
  {
    id: 'mabanlieue',
    nameKey: 'region.mabanlieue',
    subKey: 'region.mabanlieue.sub',
    // Val-d'Oise + nord de Paris (Cergy, Pontoise, Montsoult, Franconville, Sannois, Paris nord).
    bbox: { minLat: 48.82, minLon: 1.80, maxLat: 49.20, maxLon: 2.55 },
    center: { lat: 49.0334, lon: 2.0617 }, // Cergy Village
  },
  {
    id: 'goldcoast',
    nameKey: 'region.goldcoast',
    subKey: 'region.goldcoast.sub',
    // Dijon et sa couronne (Longvic, lac Kir).
    bbox: { minLat: 47.20, minLon: 4.90, maxLat: 47.42, maxLon: 5.15 },
    center: { lat: 47.3211, lon: 5.0413 }, // place de la Libération, Dijon
  },
];

export function regionById(id: RegionId | null | undefined): MapRegion | undefined {
  return id ? REGIONS.find((r) => r.id === id) : undefined;
}

/** Un point (lat/lon) est-il dans l'emprise de la région ? */
export function pointInRegion(lat: number, lon: number, r: MapRegion): boolean {
  return lat >= r.bbox.minLat && lat <= r.bbox.maxLat && lon >= r.bbox.minLon && lon <= r.bbox.maxLon;
}

/** Première région contenant ce point, sinon null. */
export function regionAtPoint(lat: number, lon: number): MapRegion | null {
  return REGIONS.find((r) => pointInRegion(lat, lon, r)) ?? null;
}

/**
 * Région qui « contient » un tracé GPX. Un tracé est considéré dans la carte si au moins
 * (1 − tol) de ses points tombent dans l'emprise (tolérance pour les tracés qui frôlent le
 * bord). Renvoie null si le tracé sort des deux cartes → il sera joué en monde simulé.
 */
export function regionForPoints(points: readonly GpxPoint[], tol = 0.05): MapRegion | null {
  if (!points.length) return null;
  let best: MapRegion | null = null;
  let bestInside = 0;
  for (const r of REGIONS) {
    let inside = 0;
    for (const p of points) if (pointInRegion(p.lat, p.lon, r)) inside++;
    const frac = inside / points.length;
    if (frac >= 1 - tol && frac > bestInside) {
      best = r;
      bestInside = frac;
    }
  }
  return best;
}
