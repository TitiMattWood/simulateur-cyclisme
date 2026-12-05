/**
 * Course par étapes (« Tour ») : la couche d'orchestration logique, pure et testable.
 *
 * Elle ne dessine rien et ne touche pas à la 3D : elle décrit le plan des étapes, cumule les
 * quatre classements d'un grand tour à partir des résultats de chaque étape, attribue les
 * maillots et reporte la fatigue d'une étape à l'autre.
 *
 * Les quatre classements :
 *  - TEMPS (maillot jaune) : cumul des chronos ; le plus rapide est en tête.
 *  - POINTS (maillot vert) : cumul des points de sprint (sprints intermédiaires + arrivée).
 *  - MONTAGNE (maillot à pois) : cumul des points pris en haut des côtes classées.
 *  - JEUNE (maillot blanc) : classement au temps restreint aux coureurs « jeunes ».
 */
import type { RegionId } from '../data/regions';
import { CITIES, FINAL_CITY, type City, type Terrain } from '../data/cities';
import { rng, type RiderRecord } from './ai/roster';
import type { StageProfile } from '../physics/marginalGains';
import type { I18nKey } from '../i18n';

/** CLM individuel (prologue), CLM par équipe, ou étape en ligne. */
export type StageKind = 'itt' | 'ttt' | 'road';

export interface Stage {
  /** numéro d'étape, à partir de 1 */
  n: number;
  kind: StageKind;
  /** distance visée (km) */
  km: number;
  /** Tour de France : ville-étape = centre du circuit généré (sinon on prend le centre de la carte) */
  host?: { name: string; lat: number; lon: number };
  /** Tour de France : nom de la ville de départ (l'arrivée est la ville-hôte) */
  from?: string;
  /** Tour de France : étiquette du relief (plat, vallonné, montagne) pour l'affichage */
  terrain?: Terrain;
}

/** Score d'un coureur sur UNE étape (produit par la course). */
export interface StageScore {
  /** identifiant du coureur ('player' pour le joueur, sinon RiderRecord.id) */
  id: string;
  /** chrono de l'étape en secondes ; null = non arrivé (hors classement général) */
  time: number | null;
  /** points de sprint gagnés sur l'étape (arrivée + sprints intermédiaires) */
  sprintPts: number;
  /** points de montagne gagnés sur l'étape (sommets classés) */
  komPts: number;
}

/** Un prétendant aux classements : joueur et IA confondus. */
export interface Contender {
  id: string;
  name: string;
  team: string;
  /** couleur principale du maillot d'équipe ('' = inconnue) */
  teamColor: string;
  isPlayer: boolean;
  /** éligible au maillot blanc (meilleur jeune) */
  young: boolean;
}

/** Une ligne d'un classement. */
export interface ClassLine {
  id: string;
  name: string;
  team: string;
  teamColor: string;
  isPlayer: boolean;
  young: boolean;
  /** valeur du classement : secondes (temps/jeune) ou points (vert/pois) */
  value: number;
  /** écart au leader : secondes de retard, ou points de retard (toujours ≥ 0) */
  gap: number;
  /** rang, à partir de 1 */
  rank: number;
}

export interface StageRace {
  nameKey: I18nKey;
  /** carte support (Tour régional) ou null (Tour de France : chaque étape a sa ville-hôte) */
  region: RegionId | null;
  seed: number;
  /** km max choisi par le joueur pour les étapes en ligne */
  maxKm: number;
  stages: Stage[];
  /** index de l'étape en cours (0 = première) */
  current: number;
  /** résultats des étapes déjà courues (un tableau par étape) */
  results: StageScore[][];
}

/** Barème de points à l'arrivée d'une étape en ligne (rang 1, 2, 3, …). */
export const FINISH_POINTS = [25, 20, 16, 14, 12, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
/** Barème de points au sommet d'une côte classée (rang 1, 2, 3, …). */
export const KOM_POINTS = [10, 8, 6, 4, 2, 1];
/** Barème de points à un sprint intermédiaire. */
export const SPRINT_POINTS = [12, 9, 7, 5, 4, 3, 2, 1];

/** Points gagnés selon le rang (1 = premier) et un barème ; 0 au-delà du barème. */
export function pointsFor(rank: number, table: number[]): number {
  return rank >= 1 && rank <= table.length ? table[rank - 1] : 0;
}

/** Somme des scores d'un coureur sur toutes les étapes courues (clé au choix). */
function totals(results: StageScore[][], key: 'time' | 'sprintPts' | 'komPts'): Map<string, { sum: number; missed: boolean }> {
  const m = new Map<string, { sum: number; missed: boolean }>();
  for (const stage of results) {
    const seen = new Set<string>();
    for (const s of stage) {
      seen.add(s.id);
      const cur = m.get(s.id) ?? { sum: 0, missed: false };
      if (key === 'time') {
        if (s.time === null) cur.missed = true;
        else cur.sum += s.time;
      } else {
        cur.sum += s[key];
      }
      m.set(s.id, cur);
    }
  }
  return m;
}

/** Trie et numérote un classement (asc pour le temps, desc pour les points). */
function rankLines(rows: Omit<ClassLine, 'gap' | 'rank'>[], asc: boolean): ClassLine[] {
  const sorted = [...rows].sort((a, b) => (asc ? a.value - b.value : b.value - a.value));
  const leader = sorted.length ? sorted[0].value : 0;
  return sorted.map((r, i) => ({ ...r, rank: i + 1, gap: asc ? r.value - leader : leader - r.value }));
}

/** Classement au temps (maillot jaune) : cumul des chronos ; un non-arrivé est hors classement. */
export function timeClassification(contenders: Contender[], results: StageScore[][]): ClassLine[] {
  const t = totals(results, 'time');
  const rows: Omit<ClassLine, 'gap' | 'rank'>[] = [];
  for (const c of contenders) {
    const e = t.get(c.id);
    if (!e || e.missed) continue; // hors classement général si une étape manque
    rows.push({ id: c.id, name: c.name, team: c.team, teamColor: c.teamColor, isPlayer: c.isPlayer, young: c.young, value: e.sum });
  }
  return rankLines(rows, true);
}

/** Classement par points (maillot vert) : cumul des points de sprint. */
export function pointsClassification(contenders: Contender[], results: StageScore[][]): ClassLine[] {
  const t = totals(results, 'sprintPts');
  const rows = contenders.map((c) => ({
    id: c.id, name: c.name, team: c.team, teamColor: c.teamColor, isPlayer: c.isPlayer, young: c.young, value: t.get(c.id)?.sum ?? 0,
  }));
  return rankLines(rows, false);
}

/** Classement de la montagne (maillot à pois) : cumul des points de col. */
export function komClassification(contenders: Contender[], results: StageScore[][]): ClassLine[] {
  const t = totals(results, 'komPts');
  const rows = contenders.map((c) => ({
    id: c.id, name: c.name, team: c.team, teamColor: c.teamColor, isPlayer: c.isPlayer, young: c.young, value: t.get(c.id)?.sum ?? 0,
  }));
  return rankLines(rows, false);
}

/** Classement du meilleur jeune (maillot blanc) : classement au temps restreint aux jeunes. */
export function youngClassification(contenders: Contender[], results: StageScore[][]): ClassLine[] {
  return timeClassification(contenders.filter((c) => c.young), results);
}

export interface Jerseys {
  /** leader au temps */
  yellow: string | null;
  /** leader aux points (null si personne n'a marqué) */
  green: string | null;
  /** leader de la montagne (null si personne n'a marqué) */
  polka: string | null;
  /** meilleur jeune */
  white: string | null;
}

/**
 * Qui porte quel maillot. Règle classique : le jaune est prioritaire ; un coureur ne porte
 * qu'un maillot, donc si le leader d'un autre classement porte déjà un maillot plus prioritaire,
 * c'est le suivant du classement qui l'endosse (jaune > vert > pois > blanc).
 */
export function jerseys(contenders: Contender[], results: StageScore[][]): Jerseys {
  const taken = new Set<string>();
  const pick = (lines: ClassLine[], needPoints: boolean): string | null => {
    for (const l of lines) {
      if (needPoints && l.value <= 0) return null; // personne n'a marqué
      if (!taken.has(l.id)) { taken.add(l.id); return l.id; }
    }
    return null;
  };
  const yellow = pick(timeClassification(contenders, results), false);
  const green = pick(pointsClassification(contenders, results), true);
  const polka = pick(komClassification(contenders, results), true);
  const white = pick(youngClassification(contenders, results), false);
  return { yellow, green, polka, white };
}

/** Fatigue ajoutée par une étape (de 0 à ~0,05), selon le type et la distance. */
export function stageFatigue(kind: StageKind, km: number): number {
  const perKm = kind === 'itt' ? 0.0016 : kind === 'ttt' ? 0.0013 : 0.0010;
  const cap = kind === 'road' ? 0.06 : 0.035;
  return Math.min(cap, km * perKm);
}

/** Reporte la fatigue d'une étape sur les fiches (cumul borné à 0,15). Modifie en place. */
export function applyStageFatigue(records: RiderRecord[], kind: StageKind, km: number): void {
  const add = stageFatigue(kind, km);
  for (const r of records) r.fatigue = Math.min(0.15, r.fatigue + add);
}

/** Les 5 étapes d'un Tour de carte : prologue CLM, 2 en ligne, CLM par équipe, arrivée en ligne. */
export function tourStages(maxKm: number): Stage[] {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const itt = Math.round(clamp(maxKm * 0.35, 6, 15));
  const ttt = Math.round(clamp(maxKm * 0.55, 10, 25));
  const road = Math.round(maxKm);
  return [
    { n: 1, kind: 'itt', km: itt },
    { n: 2, kind: 'road', km: road },
    { n: 3, kind: 'ttt', km: ttt },
    { n: 4, kind: 'road', km: road },
    { n: 5, kind: 'road', km: road },
  ];
}

/** Construit le plan d'un Tour (5 étapes) pour une carte. */
export function buildTour(region: RegionId, maxKm: number, seed: number): StageRace {
  return {
    nameKey: region === 'mabanlieue' ? 'tour.mabanlieue' : 'tour.goldcoast',
    region, seed, maxKm, stages: tourStages(maxKm), current: 0, results: [],
  };
}

/**
 * Patron des 18 étapes du Tour de France : prologue (CLM) et un CLM tardif, un CLM par équipe,
 * et 15 étapes en ligne, avec une alternance de relief réaliste (montagne en semaines 2-3).
 */
const TDF_PLAN: Array<{ kind: StageKind; terrain: Terrain }> = [
  { kind: 'itt', terrain: 'flat' },     // 1 prologue
  { kind: 'road', terrain: 'flat' },    // 2
  { kind: 'road', terrain: 'flat' },    // 3
  { kind: 'ttt', terrain: 'flat' },     // 4 CLM par équipe
  { kind: 'road', terrain: 'hilly' },   // 5
  { kind: 'road', terrain: 'flat' },    // 6
  { kind: 'road', terrain: 'mountain' },// 7
  { kind: 'road', terrain: 'mountain' },// 8
  { kind: 'road', terrain: 'hilly' },   // 9
  { kind: 'road', terrain: 'flat' },    // 10
  { kind: 'road', terrain: 'mountain' },// 11
  { kind: 'road', terrain: 'mountain' },// 12
  { kind: 'itt', terrain: 'hilly' },    // 13 CLM tardif
  { kind: 'road', terrain: 'hilly' },   // 14
  { kind: 'road', terrain: 'mountain' },// 15
  { kind: 'road', terrain: 'flat' },    // 16
  { kind: 'road', terrain: 'mountain' },// 17
  { kind: 'road', terrain: 'flat' },    // 18 Paris
];

/** Distance (km) d'une étape du Tour de France selon son type et son relief. */
function tdfKm(kind: StageKind, terrain: Terrain, maxKm: number): number {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  if (kind === 'itt') return Math.round(clamp(maxKm * 0.35, 6, 15));
  if (kind === 'ttt') return Math.round(clamp(maxKm * 0.55, 10, 25));
  return Math.round(terrain === 'mountain' ? maxKm * 0.85 : maxKm); // étapes de montagne plus courtes
}

/**
 * Construit le plan du Tour de France : 18 étapes à travers de vraies villes françaises,
 * choisies selon le relief voulu, l'arrivée finale sur les Champs-Élysées. Chaque étape porte
 * sa ville-hôte (centre du circuit généré) et la ville de départ (hôte de l'étape précédente).
 */
export function buildTourDeFrance(maxKm: number, seed: number): StageRace {
  const rnd = rng(seed);
  const used = new Set<string>();
  const pick = (terrain: Terrain): City => {
    let pool = CITIES.filter((c) => c.terrain === terrain && !used.has(c.name));
    if (!pool.length) pool = CITIES.filter((c) => !used.has(c.name));
    if (!pool.length) pool = CITIES;
    const c = pool[Math.floor(rnd() * pool.length)];
    used.add(c.name);
    return c;
  };
  const stages: Stage[] = [];
  let prev = '';
  TDF_PLAN.forEach((p, i) => {
    const last = i === TDF_PLAN.length - 1;
    const city = last ? FINAL_CITY : pick(p.terrain);
    stages.push({
      n: i + 1, kind: p.kind, km: tdfKm(p.kind, p.terrain, maxKm),
      host: { name: city.name, lat: city.lat, lon: city.lon },
      from: prev || city.name, terrain: city.terrain,
    });
    prev = city.name;
  });
  return { nameKey: 'tour.france', region: null, seed, maxKm, stages, current: 0, results: [] };
}

/** Un point qui rapporte des points pendant l'étape : sprint intermédiaire ou sommet de côte. */
export interface ScoringPoint {
  /** distance depuis le départ de l'étape (m) */
  dist: number;
  kind: 'sprint' | 'kom';
  /** altitude au point (m), pour l'affichage d'un sommet */
  ele?: number;
}

/**
 * Déduit les points à enjeu d'une étape à partir de son profil : un sommet de côte classée
 * (après une montée d'au moins ~25 m) donne un point montagne ; un sprint intermédiaire est posé
 * vers la mi-étape. Les points à moins de 400 m de l'arrivée sont ignorés (confondus avec elle).
 */
export function buildScoringPoints(profile: StageProfile, lengthM: number): ScoringPoint[] {
  const out: ScoringPoint[] = [];
  let d = 0, climbGain = 0, lastEle = profile.segs[0]?.ele ?? 0;
  for (const s of profile.segs) {
    if (s.grade > 0.015) climbGain += s.grade * s.len;
    else {
      // fin de montée : sommet si le dénivelé cumulé est significatif
      if (climbGain >= 25 && d > 400 && d < lengthM - 400) out.push({ dist: d, kind: 'kom', ele: lastEle });
      climbGain = 0;
    }
    d += s.len;
    lastEle = s.ele;
  }
  if (climbGain >= 25 && d > 400 && d < lengthM - 400) out.push({ dist: d, kind: 'kom', ele: lastEle });
  // sprint intermédiaire vers la mi-parcours (écarté d'un éventuel sommet proche)
  const sprint = Math.round(lengthM * 0.55);
  if (sprint > 400 && sprint < lengthM - 400 && out.every((p) => Math.abs(p.dist - sprint) > 300)) {
    out.push({ dist: sprint, kind: 'sprint' });
  }
  return out.sort((a, b) => a.dist - b.dist);
}

/** Classe les coureurs d'une étape (au temps) et renvoie leurs points d'arrivée (barème vert). */
export function finishScores(order: { id: string; time: number | null }[]): StageScore[] {
  // les arrivants, triés au temps, prennent les points d'arrivée ; les non-arrivants 0.
  const arrived = order.filter((o) => o.time !== null).sort((a, b) => (a.time! - b.time!));
  const pts = new Map<string, number>();
  arrived.forEach((o, i) => pts.set(o.id, pointsFor(i + 1, FINISH_POINTS)));
  return order.map((o) => ({ id: o.id, time: o.time, sprintPts: pts.get(o.id) ?? 0, komPts: 0 }));
}

/** Points gagnés à un point à enjeu, selon l'ordre de passage (liste d'ids ordonnée, tête en premier). */
export function crossingPoints(order: string[], kind: 'sprint' | 'kom'): Map<string, number> {
  const table = kind === 'kom' ? KOM_POINTS : SPRINT_POINTS;
  const m = new Map<string, number>();
  order.forEach((id, i) => m.set(id, pointsFor(i + 1, table)));
  return m;
}

/** Assemble le score d'une étape : chrono + points d'arrivée, plus les points pris en route. */
/**
 * Contre-la-montre par équipe : le chrono d'une équipe est celui de son Nᵉ coureur à passer
 * la ligne (règle UCI : le 4ᵉ), et chaque coureur de l'équipe est crédité de ce temps — sauf
 * s'il a franchi la ligne après (lâché en route, il garde son temps réel).
 */
export function teamTimeOrder(
  finishOrder: { id: string; time: number | null }[],
  teamOf: (id: string) => string,
  nth = 4,
): { id: string; time: number | null }[] {
  const byTeam = new Map<string, number[]>();
  for (const o of finishOrder) {
    if (o.time === null) continue;
    const arr = byTeam.get(teamOf(o.id)) ?? [];
    arr.push(o.time);
    byTeam.set(teamOf(o.id), arr);
  }
  const teamTime = new Map<string, number>();
  for (const [tm, times] of byTeam) {
    times.sort((a, b) => a - b);
    teamTime.set(tm, times[Math.min(nth, times.length) - 1]);
  }
  return finishOrder.map((o) => {
    if (o.time === null) return o;
    const tt = teamTime.get(teamOf(o.id));
    return { id: o.id, time: tt === undefined ? o.time : Math.max(o.time, tt) };
  });
}

export function assembleStageScore(
  finishOrder: { id: string; time: number | null }[],
  crossings: { kind: 'sprint' | 'kom'; order: string[] }[],
): StageScore[] {
  const base = finishScores(finishOrder);
  const byId = new Map(base.map((s) => [s.id, s]));
  for (const c of crossings) {
    for (const [id, p] of crossingPoints(c.order, c.kind)) {
      const s = byId.get(id);
      if (!s) continue;
      if (c.kind === 'kom') s.komPts += p; else s.sprintPts += p;
    }
  }
  return base;
}
