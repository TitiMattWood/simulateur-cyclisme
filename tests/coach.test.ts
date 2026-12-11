import { describe, it, expect } from 'vitest';
import { targetPower, pickObjectives, objectiveMet, gotDropped, type CoachCtx } from '../src/ride/ai/coach';

const flat: CoachCtx = { grade: 0, remaining: 20000, wBalFrac: 1, rivalAttacking: false, sprintIn: null };

describe('cible de watts (targetPower)', () => {
  it('propose un tempo autour de 85 % de la FTP sur le plat', () => {
    expect(targetPower(250, flat)).toBe(Math.round(250 * 0.85));
  });

  it('monte en côte et pour un sprint, et plafonne dans le rouge', () => {
    expect(targetPower(250, { ...flat, grade: 0.08 })).toBeGreaterThan(targetPower(250, flat));
    expect(targetPower(250, { ...flat, sprintIn: 150 })).toBeGreaterThan(targetPower(250, flat));
    // réserve vide : on lève le pied (≤ 80 % FTP) même en côte
    expect(targetPower(250, { ...flat, grade: 0.08, wBalFrac: 0.1 })).toBeLessThanOrEqual(Math.round(250 * 0.8));
  });

  it('reste dans des bornes raisonnables', () => {
    const hard = targetPower(250, { grade: 0.2, remaining: 500, wBalFrac: 1, rivalAttacking: true, sprintIn: 100 });
    expect(hard).toBeLessThanOrEqual(Math.round(250 * 1.55));
  });
});

describe('objectifs (pickObjectives / objectiveMet)', () => {
  it('donne une place à viser et un objectif adapté au type de course', () => {
    const road = pickObjectives({ ftp: 250, stageKind: 'road', fieldSize: 20, difficulty: 'equal' });
    expect(road.map((o) => o.kind)).toContain('topN');
    expect(road.map((o) => o.kind)).toContain('noDrop'); // gros peloton en ligne
    const itt = pickObjectives({ ftp: 250, stageKind: 'itt', fieldSize: 20, difficulty: 'equal' });
    expect(itt.map((o) => o.kind)).toContain('holdW'); // CLM : tenir des watts
  });

  it('vise plus haut en difficulté costaud', () => {
    const strong = pickObjectives({ ftp: 250, stageKind: 'road', fieldSize: 20, difficulty: 'strong' })[0];
    const easy = pickObjectives({ ftp: 250, stageKind: 'road', fieldSize: 20, difficulty: 'easy' })[0];
    expect(strong.target).toBeLessThan(easy.target);
  });

  it('évalue correctement le succès des objectifs', () => {
    const [topN] = pickObjectives({ ftp: 250, stageKind: 'road', fieldSize: 20, difficulty: 'equal' });
    expect(objectiveMet(topN, { rank: 3, avgW: 200, dropped: false })).toBe(true);
    expect(objectiveMet(topN, { rank: 18, avgW: 200, dropped: false })).toBe(false);
    const hold = { kind: 'holdW' as const, target: 200, labelKey: 'ds.obj.holdW' as const, labelParams: {} };
    expect(objectiveMet(hold, { rank: 1, avgW: 210, dropped: false })).toBe(true);
    expect(objectiveMet(hold, { rank: 1, avgW: 190, dropped: false })).toBe(false);
    const nod = { kind: 'noDrop' as const, target: 0, labelKey: 'ds.obj.noDrop' as const, labelParams: {} };
    expect(objectiveMet(nod, { rank: 10, avgW: 200, dropped: true })).toBe(false);
  });
});

describe('décrochage (gotDropped)', () => {
  it('ne déclenche pas tôt dans la course ni pour un petit écart', () => {
    expect(gotDropped(0.2, 90)).toBe(false); // trop tôt (1er quart)
    expect(gotDropped(0.8, 10)).toBe(false); // écart trop faible
  });
  it('déclenche sur un écart net dans la 2e moitié', () => {
    expect(gotDropped(0.7, 50)).toBe(true);
  });
});
