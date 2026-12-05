/**
 * Réglages d'une sortie choisis sur l'accueil : mode (libre, groupe, course), réglages du
 * groupe ou de la course, et vent (pour l'aspiration et la bordure).
 */
export type RideMode = 'free' | 'group' | 'race';
/** type d'épreuve en course : étape classique (en ligne) ou contre-la-montre */
export type RaceType = 'road' | 'tt';
export type WindStrength = 'none' | 'light' | 'strong';
/** direction du vent par rapport à la route au départ */
export type WindDir = 'head' | 'cross' | 'tail';
import type { Difficulty } from './ai/roster';
import type { RegionId } from '../data/regions';

export interface RideSetup {
  mode: RideMode;
  /** nombre de coureurs IA (1 à 10) */
  riders: number;
  /** allure du groupe en fraction de la FTP du joueur (0,5 à 0,9) */
  pace: number;
  /** le groupe ralentit pour reprendre le joueur s'il décroche */
  wait: boolean;
  /** les coureurs se relaient en tête */
  relay: boolean;
  /** niveau des adversaires en course : facile 70–90 %, égalité 90–110 %, costaud 100–120 % de la FTP du joueur */
  difficulty: Difficulty;
  /** longueur de la course en trajet libre (km) ; sur un parcours GPX, la course va jusqu'au bout */
  raceKm: number;
  wind: WindStrength;
  windDir: WindDir;
  /** sortie en groupe : sprints aux pancartes d'entrée de ville */
  signSprints: boolean;
  /** Mode Balade : carte choisie (null tant qu'aucune n'est sélectionnée) */
  baladeRegion: RegionId | null;
  /** Mode Balade : distance visée du parcours généré (km) */
  baladeKm: number;
  /** Mode Balade : true = boucle, false = aller-retour */
  baladeLoop: boolean;
  /** Course unique : nombre d'équipes engagées */
  raceTeams: number;
  /** Course unique : nombre total de coureurs, joueur compris (≤ 30) */
  raceRidersTotal: number;
  /** Course unique : étape classique (en ligne) ou contre-la-montre */
  raceType: RaceType;
  /** Course : épreuve d'un jour (« single ») ou tour à étapes (« tour ») */
  raceFormat: RaceFormat;
  /** Tour à étapes : sur une carte (« region ») ou Tour de France (« france », 18 étapes) */
  tourMode: TourMode;
  /** Ambiance sonore (foule, cloche, applaudissements) */
  sound: boolean;
  /** Speaker (commentaire à voix haute via la synthèse vocale du navigateur) */
  announcer: boolean;
  /** Directeur sportif (coach dans l'oreillette : cible de watts, objectifs, encouragements) — courses seulement */
  coach: boolean;
}

/** Format d'une course : une épreuve d'un jour ou un tour à étapes. */
export type RaceFormat = 'single' | 'tour';
/** Type de tour à étapes : sur une des cartes, ou le Tour de France. */
export type TourMode = 'region' | 'france';

export function defaultSetup(): RideSetup {
  return { mode: 'free', riders: 6, pace: 0.65, wait: true, relay: true, difficulty: 'equal', raceKm: 20, wind: 'none', windDir: 'cross', signSprints: true, baladeRegion: null, baladeKm: 25, baladeLoop: true, raceTeams: 4, raceRidersTotal: 16, raceType: 'road', raceFormat: 'single', tourMode: 'region', sound: true, announcer: true, coach: true };
}

/** Répartit `total` coureurs sur `parts` équipes (≤ `maxPer` chacune), le plus équitablement possible. */
export function teamSizes(total: number, parts: number, maxPer = 6): number[] {
  const s = new Array(Math.max(1, parts)).fill(0);
  let left = Math.min(total, s.length * maxPer);
  let k = 0;
  while (left > 0) {
    if (s[k] < maxPer) { s[k]++; left--; }
    k = (k + 1) % s.length;
  }
  return s;
}

/** Vitesse du vent (m/s) selon la force choisie. */
export const WIND_SPEED: Record<WindStrength, number> = { none: 0, light: 3, strong: 6 };
