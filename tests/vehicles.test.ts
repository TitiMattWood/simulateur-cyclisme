import { describe, it, expect } from 'vitest';
import { convoyLayout, formatGap } from '../src/render/vehicles';

describe('convoyLayout', () => {
  it('place l\'ouvreuse devant, la moto près de la tête, la caravane derrière', () => {
    const l = convoyLayout({ front: 1000, back: 950, breakGap: 0, speed: 12 });
    expect(l.leadDist).toBe(1120);
    expect(l.motoDist).toBe(970);
    expect(l.teamDists).toEqual([920, 880]);
  });

  it('écart nul quand le peloton est groupé', () => {
    expect(convoyLayout({ front: 500, back: 480, breakGap: 10, speed: 12 }).gapSec).toBe(0);
  });

  it('convertit l\'écart en secondes avec la vitesse', () => {
    // 120 m à 12 m/s = 10 s
    expect(convoyLayout({ front: 2000, back: 1800, breakGap: 120, speed: 12 }).gapSec).toBe(10);
  });

  it('borne la vitesse pour éviter les écarts absurdes à l\'arrêt', () => {
    // vitesse 0 → plancher 6 m/s → 120/6 = 20 s
    expect(convoyLayout({ front: 100, back: 80, breakGap: 120, speed: 0 }).gapSec).toBe(20);
  });
});

describe('formatGap', () => {
  it('secondes seules sous une minute', () => {
    expect(formatGap(45)).toBe('45"');
  });
  it('minutes et secondes au-delà', () => {
    expect(formatGap(80)).toBe('1\'20"');
    expect(formatGap(125)).toBe('2\'05"');
  });
  it('vide à zéro', () => {
    expect(formatGap(0)).toBe('');
  });
});
