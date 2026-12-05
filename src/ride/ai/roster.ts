/**
 * Liste des coureurs d'une course (le « roster ») : qui court, pour quelle équipe, avec quelle
 * FTP. Ces fiches sont stables : dans un tour à étapes, on retrouve les mêmes coureurs d'une
 * étape à l'autre, avec leur fatigue.
 *
 * Niveau des adversaires (FTP en % de celle du joueur) :
 *  - Facile   : de 70 à 90 %
 *  - Égalité  : de 90 à 110 %
 *  - Costaud  : de 100 à 120 %
 * Les FTP sont réparties régulièrement sur la plage (tirage « stratifié ») : il y a toujours
 * des coureurs un peu plus faibles et d'autres un peu plus forts, jamais tous identiques.
 */
import { TEAMS, teamById, type RiderKind } from '../../data/teams';

export type Difficulty = 'easy' | 'equal' | 'strong';

export const DIFFICULTY_RANGE: Record<Difficulty, [number, number]> = {
  easy: [0.7, 0.9],
  equal: [0.9, 1.1],
  strong: [1.0, 1.2],
};

export interface RiderRecord {
  id: string;
  firstName: string;
  lastName: string;
  teamId: string;
  kind: RiderKind;
  /** FTP tirée selon la difficulté (W) */
  baseFtp: number;
  /** séquelles des étapes précédentes, de 0 (frais) à 0,15 (très entamé) */
  fatigue: number;
  /** coéquipier du joueur */
  isTeammate: boolean;
  /** éligible au maillot blanc (meilleur jeune) */
  young: boolean;
  /** graine de l'apparence (teint, cheveux, taille) */
  lookSeed: number;
}

/** Générateur pseudo-aléatoire stable. */
export function rng(seed: number): () => number {
  let x = seed >>> 0;
  return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function shuffle<T>(a: T[], rnd: () => number): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** n FTP réparties sur la plage de la difficulté (une par « tranche », dans un ordre mélangé). */
export function difficultyFtps(n: number, d: Difficulty, playerFtp: number, rnd: () => number): number[] {
  const [lo, hi] = DIFFICULTY_RANGE[d];
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const u = (i + 0.15 + 0.7 * rnd()) / n;
    out.push(Math.round(playerFtp * (lo + (hi - lo) * u)));
  }
  return shuffle(out, rnd);
}

export interface RosterOptions {
  seed: number;
  /** nombre d'adversaires (modèle « groupe ») */
  opponents?: number;
  difficulty: Difficulty;
  playerFtp: number;
  /** équipe du joueur ('' = maillot personnalisé, sans équipe) */
  playerTeam: string;
  /** nombre de coéquipiers (modèle « groupe », seulement si le joueur a une équipe) */
  teammates?: number;
  /** modèle « course unique » : nombre d'équipes engagées */
  teams?: number;
  /** modèle « course unique » : total de coureurs, joueur compris */
  ridersTotal?: number;
}

const MAX_PER_TEAM = 6;

/** Répartit `total` sur `parts` (≤ `MAX_PER_TEAM` chacun), le plus équitablement possible. */
function spread(total: number, parts: number): number[] {
  const s = new Array(Math.max(1, parts)).fill(0);
  let left = Math.min(total, s.length * MAX_PER_TEAM);
  let k = 0;
  while (left > 0) {
    if (s[k] < MAX_PER_TEAM) { s[k]++; left--; }
    k = (k + 1) % s.length;
  }
  return s;
}

/**
 * Compose un peloton par ÉQUIPES (course unique) : N équipes, T coureurs au total joueur
 * compris. Le joueur occupe une place de son équipe (ou court seul s'il n'a pas d'équipe) ;
 * les autres places sont des IA. Renvoie les IA (donc T − 1 fiches).
 */
function buildTeamRoster(o: RosterOptions): RiderRecord[] {
  const rnd = rng(o.seed);
  const N = Math.max(1, Math.min(TEAMS.length, Math.round(o.teams ?? 1)));
  const T = Math.max(2, Math.min(TEAMS.length * MAX_PER_TEAM, Math.round(o.ridersTotal ?? 2)));
  const playerHasTeam = !!teamById(o.playerTeam);
  const chosen = playerHasTeam
    ? [o.playerTeam, ...shuffle(TEAMS.filter((t) => t.id !== o.playerTeam).map((t) => t.id), rnd).slice(0, N - 1)]
    : shuffle(TEAMS.map((t) => t.id), rnd).slice(0, N);
  const sizes = spread(T, chosen.length);
  // IA par équipe : le joueur prend une place de son équipe (team 0) s'il en a une
  const aiPerTeam = sizes.map((s, k) => (playerHasTeam && k === 0 ? s - 1 : s));
  // joueur sans équipe : il est « en plus » → on retire une IA (à la plus grande équipe)
  if (!playerHasTeam) {
    let kMax = 0;
    for (let k = 1; k < aiPerTeam.length; k++) if (aiPerTeam[k] > aiPerTeam[kMax]) kMax = k;
    aiPerTeam[kMax] = Math.max(0, aiPerTeam[kMax] - 1);
  }
  const aiCount = aiPerTeam.reduce((a, b) => a + b, 0);
  const ftps = difficultyFtps(aiCount, o.difficulty, o.playerFtp, rnd);
  const out: RiderRecord[] = [];
  chosen.forEach((teamId, k) => {
    const team = teamById(teamId)!;
    const idxs = shuffle(team.riders.map((_, i) => i), rnd);
    const count = Math.min(aiPerTeam[k], idxs.length);
    for (let i = 0; i < count; i++) {
      const idx = idxs[i];
      const tr = team.riders[idx];
      out.push({
        id: `${teamId}-${idx}`, firstName: tr.first, lastName: tr.last, teamId, kind: tr.kind,
        baseFtp: ftps[out.length], fatigue: 0, isTeammate: playerHasTeam && k === 0, young: rnd() < 0.35, lookSeed: Math.floor(rnd() * 1e6),
      });
    }
  });
  return out;
}

/** Nom affiché court : « L. Garnier ». */
export function shortName(r: Pick<RiderRecord, 'firstName' | 'lastName'>): string {
  return `${r.firstName[0]}. ${r.lastName}`;
}

export function fullName(r: Pick<RiderRecord, 'firstName' | 'lastName'>): string {
  return `${r.firstName} ${r.lastName}`;
}

export function buildRoster(o: RosterOptions): RiderRecord[] {
  // Modèle « course unique » (N équipes × total) si demandé, sinon modèle « groupe ».
  if (o.teams && o.ridersTotal) return buildTeamRoster(o);
  const rnd = rng(o.seed);
  const opponents = Math.max(0, Math.round(o.opponents ?? 0));
  const mates = teamById(o.playerTeam) ? Math.max(0, Math.min(3, o.teammates ?? 0)) : 0;
  const ftps = difficultyFtps(opponents + mates, o.difficulty, o.playerFtp, rnd);
  const out: RiderRecord[] = [];
  const record = (teamId: string, idx: number, isTeammate: boolean): RiderRecord => {
    const tr = teamById(teamId)!.riders[idx];
    return {
      id: `${teamId}-${idx}`, firstName: tr.first, lastName: tr.last, teamId, kind: tr.kind,
      baseFtp: ftps[out.length], fatigue: 0, isTeammate, young: rnd() < 0.35, lookSeed: Math.floor(rnd() * 1e6),
    };
  };
  // coéquipiers : dans l'effectif de l'équipe du joueur
  if (mates) {
    const idx = shuffle(teamById(o.playerTeam)!.riders.map((_, i) => i), rnd);
    for (let i = 0; i < mates; i++) out.push(record(o.playerTeam, idx[i], true));
  }
  // adversaires : on pioche à tour de rôle dans les autres équipes, pour un peloton varié
  const teams = shuffle(TEAMS.filter((t) => t.id !== o.playerTeam), rnd);
  const picks = teams.map((t) => shuffle(t.riders.map((_, i) => i), rnd));
  for (let i = 0; i < opponents; i++) {
    const k = i % teams.length;
    const idx = picks[k][Math.floor(i / teams.length) % picks[k].length];
    out.push(record(teams[k].id, idx, false));
  }
  return out;
}
