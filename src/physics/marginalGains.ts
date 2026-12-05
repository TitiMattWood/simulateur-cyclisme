/**
 * Gains marginaux sur un parcours réel : on parcourt l'étape tronçon par tronçon à puissance
 * constante (vitesse d'équilibre de chaque tronçon) et on compare le temps obtenu avec deux
 * choix de matériel. Généralise « Effet sur la route » du profil (plat et côte à 8 %) au vrai
 * profil de l'étape : un vélo aéro gagne sur une étape plate, un vélo léger en montagne.
 */
import { buildParams, crrFor, steadySpeed, airDensity, type RiderSetup } from './model';
import type { SurfaceId } from './equipment';

/** Un tronçon du parcours : longueur (m), pente (fraction), altitude (m), revêtement. */
export interface StageSegment {
  len: number;
  grade: number;
  ele: number;
  surface: SurfaceId;
}

export interface StageProfile {
  segs: StageSegment[];
  length: number;
  ascent: number;
}

/** Vitesse maximale retenue en descente (le coureur cesse de pédaler et freine dans les virages). */
const VMAX_DESCENT = 20; // m/s ≈ 72 km/h

/**
 * Découpe un parcours en tronçons de `step` mètres (pente moyenne sur chaque tronçon).
 * sample(d) renvoie l'altitude et le revêtement à la distance d.
 */
export function profileFrom(length: number, sample: (d: number) => { ele: number; surface: SurfaceId }, step = 200): StageProfile {
  const segs: StageSegment[] = [];
  let ascent = 0;
  let prev = sample(0);
  for (let d = 0; d < length; d += step) {
    const len = Math.min(step, length - d);
    if (len < 1) break;
    const next = sample(d + len);
    const dz = next.ele - prev.ele;
    if (dz > 0) ascent += dz;
    segs.push({ len, grade: Math.max(-0.25, Math.min(0.25, dz / len)), ele: (prev.ele + next.ele) / 2, surface: sample(d + len / 2).surface });
    prev = next;
  }
  return { segs, length, ascent };
}

/** Profil générique pour le trajet libre (parcours inconnu) : plat, faux plats et une côte. */
export function genericProfile(km: number): StageProfile {
  const pattern = [0, 0.01, 0, -0.01, 0.03, 0.05, 0.02, -0.04, 0, 0.005];
  const segs: StageSegment[] = [];
  const n = Math.max(10, Math.round(km * 5));
  let ele = 100, ascent = 0;
  for (let i = 0; i < n; i++) {
    const grade = pattern[i % pattern.length];
    segs.push({ len: (km * 1000) / n, grade, ele, surface: 'asphalt' });
    ele += grade * (km * 1000) / n;
    if (grade > 0) ascent += grade * (km * 1000) / n;
  }
  return { segs, length: km * 1000, ascent };
}

/** Temps (s) et vitesse moyenne (km/h) pour parcourir l'étape à puissance constante. */
export function stageTime(setup: RiderSetup, profile: StageProfile, power: number): { time: number; kmh: number } {
  const params = buildParams(setup);
  let time = 0;
  for (const s of profile.segs) {
    const v = Math.min(VMAX_DESCENT, steadySpeed(power, {
      grade: s.grade, headwind: 0, rho: airDensity(s.ele), crr: crrFor(setup.frame, s.surface, params.roll), draft: 1,
    }, params));
    time += s.len / Math.max(0.5, v);
  }
  return { time, kmh: (profile.length / Math.max(1, time)) * 3.6 };
}

/** Écart de temps (s, négatif = plus rapide) d'un matériel par rapport à une référence. */
export function timeGain(candidate: RiderSetup, reference: RiderSetup, profile: StageProfile, power: number): number {
  return stageTime(candidate, profile, power).time - stageTime(reference, profile, power).time;
}

/** Type d'étape, pour le conseil du garage. */
export type StageKind = 'flat' | 'rolling' | 'mountain' | 'gravel';

/** Classe l'étape d'après son dénivelé par kilomètre et sa part de chemins. */
export function stageKind(profile: StageProfile): StageKind {
  const offroad = profile.segs.reduce((a, s) => a + (s.surface === 'gravel' || s.surface === 'dirt' ? s.len : 0), 0);
  if (offroad > 0.25 * profile.length) return 'gravel';
  const mPerKm = profile.ascent / Math.max(0.1, profile.length / 1000);
  if (mPerKm > 15) return 'mountain';
  if (mPerKm < 6) return 'flat';
  return 'rolling';
}
