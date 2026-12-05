import { describe, it, expect } from 'vitest';
import { crowdPlacements } from '../src/render/crowd';
import { commentaryKey } from '../src/audio/speaker';

describe('placement du public (crowdPlacements)', () => {
  it('place la foule au départ, à l\'arrivée et à chaque col', () => {
    const cl = crowdPlacements({ length: 20000, start: 0, finish: 20000, koms: [7000, 14000], density: 1 });
    const dists = cl.map((c) => c.dist);
    expect(dists).toContain(0);
    expect(dists).toContain(20000);
    expect(dists).toContain(7000);
    expect(dists).toContain(14000);
    // les cols sont bien garnis
    const kom = cl.find((c) => c.dist === 7000)!;
    expect(kom.size).toBeGreaterThanOrEqual(3);
  });

  it('parsème des villages uniquement sur un tracé de longueur finie', () => {
    const withVillages = crowdPlacements({ length: 30000, start: 0, finish: 30000, villages: true, seed: 5 });
    const starts = withVillages.filter((c) => c.dist > 500 && c.dist < 29500 && c.size <= 4);
    expect(starts.length).toBeGreaterThan(0);
    // trajet libre sans fin : pas de villages ni d'arrivée, juste le départ
    const open = crowdPlacements({ length: Infinity, start: 0, finish: Infinity });
    expect(open).toHaveLength(1);
    expect(open[0].dist).toBe(0);
  });

  it('est déterministe à graine égale et trié par distance', () => {
    const a = crowdPlacements({ length: 25000, start: 0, finish: 25000, villages: true, seed: 42 });
    const b = crowdPlacements({ length: 25000, start: 0, finish: 25000, villages: true, seed: 42 });
    expect(a).toEqual(b);
    for (let i = 1; i < a.length; i++) expect(a[i].dist).toBeGreaterThanOrEqual(a[i - 1].dist);
  });
});

describe('commentaire du speaker (commentaryKey)', () => {
  it('commente les faits marquants et reste muet sur le reste', () => {
    expect(commentaryKey('ev.attack')).toBe('say.attack');
    expect(commentaryKey('ev.finish')).toBe('say.finish');
    expect(commentaryKey('ev.signWon')).toBe('say.signWon');
    // muets à l'oral
    expect(commentaryKey('ev.relay')).toBeNull();
    expect(commentaryKey('ev.waiting')).toBeNull();
    expect(commentaryKey('ev.signSprint')).toBeNull();
  });
});
