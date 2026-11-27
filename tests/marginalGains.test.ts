import { describe, it, expect } from 'vitest';
import { profileFrom, genericProfile, stageTime, timeGain, stageKind } from '../src/physics/marginalGains';
import type { FrameId, WheelId } from '../src/physics/equipment';

const kit = { aeroHelmet: false, highSocks: false, overshoes: false };
const su = (frame: FrameId, wheels: WheelId) => ({ weightKg: 72, heightCm: 178, frame, wheels, kit });
// étape plate de 40 km, col de 10 km à 8 %
const flat = profileFrom(40000, () => ({ ele: 50, surface: 'asphalt' }));
const col = profileFrom(10000, (d) => ({ ele: 500 + d * 0.08, surface: 'asphalt' }));

describe('gains marginaux sur le profil de l’étape', () => {
  it('découpe le parcours et cumule le dénivelé', () => {
    expect(col.segs.length).toBe(50);
    expect(col.ascent).toBeCloseTo(800, 0);
    expect(flat.ascent).toBe(0);
  });

  it('CLM + lenticulaire est le plus rapide sur le plat', () => {
    expect(timeGain(su('tt', 'tt100d'), su('aero', 'pro65'), flat, 250)).toBeLessThan(-60);
    expect(timeGain(su('aero', 'pro65'), su('climb', 'alu'), flat, 250)).toBeLessThan(0);
  });

  it('en montagne, le vélo léger gagne sur le vélo de CLM', () => {
    expect(timeGain(su('climb', 'clim45'), su('tt', 'tt100d'), col, 250)).toBeLessThan(0);
  });

  it('vitesse moyenne plausible', () => {
    const { kmh } = stageTime(su('climb', 'c40'), flat, 250);
    expect(kmh).toBeGreaterThan(33);
    expect(kmh).toBeLessThan(42);
  });

  it('classe les étapes', () => {
    expect(stageKind(flat)).toBe('flat');
    expect(stageKind(col)).toBe('mountain');
    expect(stageKind(profileFrom(10000, () => ({ ele: 0, surface: 'gravel' })))).toBe('gravel');
    expect(['flat', 'rolling']).toContain(stageKind(genericProfile(20)));
  });
});
