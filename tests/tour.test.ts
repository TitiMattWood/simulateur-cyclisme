import { describe, it, expect } from 'vitest';
import {
  timeClassification, pointsClassification, komClassification, youngClassification,
  jerseys, pointsFor, FINISH_POINTS, KOM_POINTS, stageFatigue, applyStageFatigue,
  tourStages, buildTour, buildTourDeFrance, finishScores, buildScoringPoints, assembleStageScore, teamTimeOrder,
  type Contender, type StageScore,
} from '../src/ride/tour';
import type { RiderRecord } from '../src/ride/ai/roster';
import type { StageProfile } from '../src/physics/marginalGains';

const C = (id: string, young = false, isPlayer = false): Contender =>
  ({ id, name: id, team: 't', teamColor: '#000', isPlayer, young });

describe('classement au temps (maillot jaune)', () => {
  const men = [C('a'), C('b'), C('player', false, true)];
  it('cumule les chronos et classe le plus rapide en tête', () => {
    const results: StageScore[][] = [
      [{ id: 'a', time: 100, sprintPts: 0, komPts: 0 }, { id: 'b', time: 110, sprintPts: 0, komPts: 0 }, { id: 'player', time: 105, sprintPts: 0, komPts: 0 }],
      [{ id: 'a', time: 200, sprintPts: 0, komPts: 0 }, { id: 'b', time: 180, sprintPts: 0, komPts: 0 }, { id: 'player', time: 190, sprintPts: 0, komPts: 0 }],
    ];
    const gc = timeClassification(men, results);
    // b: 110+180=290 (leader) ; player: 105+190=295 ; a: 100+200=300
    expect(gc.map((l) => l.id)).toEqual(['b', 'player', 'a']);
    expect(gc[0].id).toBe('b');
    expect(gc[0].value).toBe(290);
    expect(gc[0].gap).toBe(0);
    expect(gc.find((l) => l.id === 'player')!.gap).toBe(5);
    expect(gc.find((l) => l.id === 'a')!.gap).toBe(10);
  });

  it('exclut du général un coureur non arrivé à une étape', () => {
    const results: StageScore[][] = [
      [{ id: 'a', time: 100, sprintPts: 0, komPts: 0 }, { id: 'b', time: 110, sprintPts: 0, komPts: 0 }],
      [{ id: 'a', time: 100, sprintPts: 0, komPts: 0 }, { id: 'b', time: null, sprintPts: 0, komPts: 0 }],
    ];
    const gc = timeClassification([C('a'), C('b')], results);
    expect(gc.map((l) => l.id)).toEqual(['a']);
  });
});

describe('classements points et montagne', () => {
  const men = [C('a'), C('b'), C('c')];
  const results: StageScore[][] = [
    [{ id: 'a', time: 1, sprintPts: 25, komPts: 2 }, { id: 'b', time: 2, sprintPts: 20, komPts: 10 }, { id: 'c', time: 3, sprintPts: 16, komPts: 0 }],
    [{ id: 'a', time: 1, sprintPts: 10, komPts: 0 }, { id: 'b', time: 2, sprintPts: 12, komPts: 8 }, { id: 'c', time: 3, sprintPts: 25, komPts: 0 }],
  ];
  it('vert : c (41) devance a (35) et b (32)', () => {
    const pts = pointsClassification(men, results);
    expect(pts.map((l) => l.id)).toEqual(['c', 'a', 'b']);
    expect(pts[0].value).toBe(41);
    expect(pts[1].gap).toBe(6);
  });
  it('à pois = cumul des points de col (desc)', () => {
    const kom = komClassification(men, results);
    expect(kom[0].id).toBe('b'); // 18
    expect(kom[0].value).toBe(18);
  });
});

describe('maillot blanc (jeune) et attribution', () => {
  const men = [C('vieux'), C('jeune1', true), C('jeune2', true)];
  const results: StageScore[][] = [
    [{ id: 'vieux', time: 100, sprintPts: 25, komPts: 10 }, { id: 'jeune1', time: 110, sprintPts: 5, komPts: 0 }, { id: 'jeune2', time: 120, sprintPts: 0, komPts: 0 }],
  ];
  it('blanc = temps restreint aux jeunes', () => {
    const w = youngClassification(men, results);
    expect(w.map((l) => l.id)).toEqual(['jeune1', 'jeune2']);
  });
  it('un coureur ne porte qu\'un maillot : le jaune prend le pas', () => {
    const j = jerseys(men, results);
    expect(j.yellow).toBe('vieux');   // plus rapide
    expect(j.green).toBe('jeune1');   // vieux a + de points mais porte déjà le jaune → suivant
    expect(j.polka).toBeNull();       // seul vieux a marqué en montagne, mais il porte le jaune → personne
    expect(j.white).toBe('jeune2');   // jeune1 porte déjà le vert (prioritaire) → le blanc va au jeune suivant
  });
  it('pas de maillot vert/pois si personne n\'a marqué', () => {
    const none: StageScore[][] = [[{ id: 'a', time: 100, sprintPts: 0, komPts: 0 }]];
    const j = jerseys([C('a')], none);
    expect(j.green).toBeNull();
    expect(j.polka).toBeNull();
    expect(j.yellow).toBe('a');
  });
});

describe('barèmes et scores d\'arrivée', () => {
  it('pointsFor respecte le barème et renvoie 0 au-delà', () => {
    expect(pointsFor(1, FINISH_POINTS)).toBe(25);
    expect(pointsFor(15, FINISH_POINTS)).toBe(1);
    expect(pointsFor(16, FINISH_POINTS)).toBe(0);
    expect(pointsFor(1, KOM_POINTS)).toBe(10);
  });
  it('finishScores attribue les points d\'arrivée selon le chrono', () => {
    const s = finishScores([
      { id: 'a', time: 300 }, { id: 'b', time: 290 }, { id: 'c', time: null },
    ]);
    const byId = Object.fromEntries(s.map((x) => [x.id, x]));
    expect(byId.b.sprintPts).toBe(25); // le plus rapide
    expect(byId.a.sprintPts).toBe(20);
    expect(byId.c.sprintPts).toBe(0);  // non arrivé
    expect(byId.c.time).toBeNull();
  });
});

describe('fatigue et plan du tour', () => {
  it('stageFatigue : une étape en ligne fatigue plus (bornée)', () => {
    expect(stageFatigue('road', 60)).toBeGreaterThan(stageFatigue('itt', 10));
    expect(stageFatigue('road', 10000)).toBeLessThanOrEqual(0.06);
  });
  it('applyStageFatigue cumule et plafonne à 0,15', () => {
    const recs = [{ fatigue: 0.14 } as RiderRecord];
    applyStageFatigue(recs, 'road', 60);
    expect(recs[0].fatigue).toBeLessThanOrEqual(0.15);
    expect(recs[0].fatigue).toBeGreaterThan(0.14);
  });
  it('tourStages : 5 étapes dont 1 CLM solo et 1 CLM équipe', () => {
    const st = tourStages(40);
    expect(st.length).toBe(5);
    expect(st.filter((s) => s.kind === 'itt').length).toBe(1);
    expect(st.filter((s) => s.kind === 'ttt').length).toBe(1);
    expect(st.filter((s) => s.kind === 'road').length).toBe(3);
    expect(st[0].kind).toBe('itt'); // prologue
  });
  it('buildTour initialise un tour vide', () => {
    const tr = buildTour('mabanlieue', 40, 7);
    expect(tr.stages.length).toBe(5);
    expect(tr.current).toBe(0);
    expect(tr.results).toEqual([]);
    expect(tr.region).toBe('mabanlieue');
  });
});

describe('points à enjeu et assemblage du score d\'étape', () => {
  it('buildScoringPoints : un sommet après une vraie montée + un sprint à mi-étape', () => {
    // 10 km : plat, montée de 50 m, descente, plat → 1 sommet vers 4 km
    const seg = (grade: number, ele: number) => ({ len: 1000, grade, ele, surface: 'asphalt' as const });
    const profile: StageProfile = {
      segs: [seg(0, 100), seg(0, 100), seg(0.05, 125), seg(0.05, 150), seg(-0.05, 125), seg(0, 100), seg(0, 100), seg(0, 100), seg(0, 100), seg(0, 100)],
      length: 10000, ascent: 50,
    } as StageProfile;
    const sp = buildScoringPoints(profile, 10000);
    expect(sp.some((p) => p.kind === 'kom')).toBe(true);
    expect(sp.some((p) => p.kind === 'sprint')).toBe(true);
    // le sommet est à la fin de la montée (~4 km)
    const kom = sp.find((p) => p.kind === 'kom')!;
    expect(kom.dist).toBeGreaterThan(3000);
    expect(kom.dist).toBeLessThan(5000);
  });

  it('assembleStageScore : chrono + points d\'arrivée + sprint + montagne', () => {
    const finishOrder = [{ id: 'a', time: 600 }, { id: 'b', time: 590 }, { id: 'c', time: 610 }];
    const crossings = [
      { kind: 'sprint' as const, order: ['c', 'a', 'b'] },   // c prend 12, a 9, b 7
      { kind: 'kom' as const, order: ['a', 'c'] },            // a prend 10, c 8
    ];
    const scores = assembleStageScore(finishOrder, crossings);
    const by = Object.fromEntries(scores.map((s) => [s.id, s]));
    expect(by.b.sprintPts).toBe(25 + 7);  // arrivée 1er (25) + sprint 3e (7)
    expect(by.a.sprintPts).toBe(20 + 9);  // arrivée 2e (20) + sprint 2e (9)
    expect(by.a.komPts).toBe(10);
    expect(by.c.komPts).toBe(8);
    expect(by.b.komPts).toBe(0);
  });
});

describe('Tour de France (buildTourDeFrance)', () => {
  it('produit 18 étapes avec 2 CLM individuels, 1 CLM par équipe et une arrivée à Paris', () => {
    const tour = buildTourDeFrance(120, 42);
    expect(tour.nameKey).toBe('tour.france');
    expect(tour.region).toBeNull();
    expect(tour.stages).toHaveLength(18);
    expect(tour.stages.filter((s) => s.kind === 'itt')).toHaveLength(2);
    expect(tour.stages.filter((s) => s.kind === 'ttt')).toHaveLength(1);
    expect(tour.stages[0].kind).toBe('itt'); // prologue
    const last = tour.stages[17];
    expect(last.host?.name).toContain('Paris');
    // chaque étape porte une ville-hôte avec coordonnées, et une ville de départ
    for (const s of tour.stages) {
      expect(s.host && typeof s.host.lat === 'number' && typeof s.host.lon === 'number').toBe(true);
      expect(s.from).toBeTruthy();
      expect(s.km).toBeGreaterThan(0);
    }
    // l'arrivée d'une étape est le départ de la suivante
    expect(tour.stages[2].from).toBe(tour.stages[1].host?.name);
  });

  it('les étapes de montagne sont plus courtes que les étapes de plaine', () => {
    const tour = buildTourDeFrance(150, 7);
    const flat = tour.stages.find((s) => s.kind === 'road' && s.terrain === 'flat');
    const mtn = tour.stages.find((s) => s.kind === 'road' && s.terrain === 'mountain');
    expect(flat!.km).toBe(150);
    expect(mtn!.km).toBeLessThan(flat!.km);
  });

  it('est déterministe à graine égale', () => {
    const a = buildTourDeFrance(100, 99).stages.map((s) => s.host?.name).join('|');
    const b = buildTourDeFrance(100, 99).stages.map((s) => s.host?.name).join('|');
    expect(a).toBe(b);
  });
});

describe('contre-la-montre par équipe (teamTimeOrder)', () => {
  const team: Record<string, string> = { a1: 'A', a2: 'A', a3: 'A', a4: 'A', a5: 'A', b1: 'B', b2: 'B' };
  const of = (id: string) => team[id] ?? id;

  it('crédite tout le monde du temps du 4e coureur de son équipe', () => {
    const order = [
      { id: 'a1', time: 600 }, { id: 'a2', time: 605 }, { id: 'a3', time: 610 },
      { id: 'a4', time: 620 }, { id: 'a5', time: 640 },
    ];
    const out = new Map(teamTimeOrder(order, of, 4).map((o) => [o.id, o.time]));
    // les 4 premiers prennent le temps du 4e (620)
    expect(out.get('a1')).toBe(620);
    expect(out.get('a3')).toBe(620);
    expect(out.get('a4')).toBe(620);
    // le 5e, lâché après, garde son temps réel
    expect(out.get('a5')).toBe(640);
  });

  it('équipe incomplète : chrono au dernier coureur ; DNF inchangé', () => {
    const order = [
      { id: 'b1', time: 700 }, { id: 'b2', time: 720 }, { id: 'a1', time: null },
    ];
    const out = new Map(teamTimeOrder(order, of, 4).map((o) => [o.id, o.time]));
    expect(out.get('b1')).toBe(720); // seulement 2 coureurs → temps du dernier
    expect(out.get('b2')).toBe(720);
    expect(out.get('a1')).toBeNull();
  });
});
