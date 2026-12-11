import { describe, it, expect } from 'vitest';
import { pickSprintLeader, pickAttacker, type MateInfo } from '../src/ride/ai/peloton';

const mate = (id: number, kind: MateInfo['kind'], ftp: number, energy: number): MateInfo => ({ id, kind, ftp, energy });

describe('pickSprintLeader', () => {
  it('privilégie un sprinteur même moins fort', () => {
    const mates = [mate(1, 'rouleur', 340, 0.9), mate(2, 'sprinter', 300, 0.5)];
    expect(pickSprintLeader(mates)).toBe(2);
  });

  it('entre sprinteurs, prend le plus fort', () => {
    const mates = [mate(1, 'sprinter', 300, 0.5), mate(2, 'sprinter', 330, 0.5)];
    expect(pickSprintLeader(mates)).toBe(2);
  });

  it('sans sprinteur, prend le plus fort au FTP', () => {
    const mates = [mate(1, 'climber', 290, 0.9), mate(2, 'rouleur', 350, 0.4)];
    expect(pickSprintLeader(mates)).toBe(2);
  });

  it('renvoie null sans coéquipier', () => {
    expect(pickSprintLeader([])).toBeNull();
  });
});

describe('pickAttacker', () => {
  it('prend le plus frais', () => {
    const mates = [mate(1, 'rouleur', 320, 0.3), mate(2, 'rouleur', 320, 0.8)];
    expect(pickAttacker(mates)).toBe(2);
  });

  it('bonus grimpeur à énergie proche', () => {
    const mates = [mate(1, 'rouleur', 320, 0.72), mate(2, 'climber', 300, 0.65)];
    expect(pickAttacker(mates)).toBe(2);
  });

  it('renvoie null sans coéquipier', () => {
    expect(pickAttacker([])).toBeNull();
  });
});
