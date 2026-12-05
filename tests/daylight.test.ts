import { describe, it, expect } from 'vitest';
import { sunPosition, sunDirection, skyLook, mixHex } from '../src/world/daylight';
import { windVector } from '../src/geo/weather';

// Paris
const LAT = 48.85, LON = 2.35;

describe('position du soleil', () => {
  it('est haut à midi au solstice d’été, bas à midi en hiver', () => {
    // ~midi solaire (Paris UTC+2 l’été) : 10:00 UTC
    const summer = sunPosition(new Date('2026-06-21T10:00:00Z'), LAT, LON);
    expect(summer.elevation).toBeGreaterThan(55);
    const winter = sunPosition(new Date('2026-12-21T11:00:00Z'), LAT, LON);
    expect(winter.elevation).toBeLessThan(25);
    expect(winter.elevation).toBeGreaterThan(5);
  });

  it('est sous l’horizon en pleine nuit', () => {
    const night = sunPosition(new Date('2026-06-21T00:00:00Z'), LAT, LON);
    expect(night.elevation).toBeLessThan(0);
  });

  it('le vecteur soleil pointe vers le haut de jour, vers le bas la nuit', () => {
    const day = sunDirection(sunPosition(new Date('2026-06-21T10:00:00Z'), LAT, LON));
    expect(day[1]).toBeGreaterThan(0.6);
    const night = sunDirection(sunPosition(new Date('2026-06-21T00:00:00Z'), LAT, LON));
    expect(night[1]).toBeLessThan(0);
  });
});

describe('rendu du ciel selon la hauteur du soleil et la météo', () => {
  it('plein jour : soleil fort, pas la nuit', () => {
    const l = skyLook({ elevation: 50, azimuth: 180 });
    expect(l.sunIntensity).toBeGreaterThan(1.5);
    expect(l.daylight).toBe(1);
    expect(l.night).toBe(false);
  });

  it('nuit : soleil éteint, ambiance résiduelle, night=true', () => {
    const l = skyLook({ elevation: -10, azimuth: 0 });
    expect(l.sunIntensity).toBe(0);
    expect(l.daylight).toBe(0);
    expect(l.night).toBe(true);
    expect(l.hemiIntensity).toBeGreaterThan(0); // le décor reste lisible
  });

  it('ciel couvert : moins de bleu (rayleigh bas), plus de voile (turbidité haute)', () => {
    const clear = skyLook({ elevation: 40, azimuth: 180 }, { cloud: 0, rain: false });
    const overcast = skyLook({ elevation: 40, azimuth: 180 }, { cloud: 1, rain: false });
    expect(overcast.rayleigh).toBeLessThan(clear.rayleigh);
    expect(overcast.turbidity).toBeGreaterThan(clear.turbidity);
    expect(overcast.sunIntensity).toBeLessThan(clear.sunIntensity);
  });
});

describe('vecteur vent (repère monde : est=+x, nord=−z)', () => {
  it('vent de nord souffle vers le sud (+z)', () => {
    const v = windVector(0, 5);
    expect(v.z).toBeCloseTo(5, 5);
    expect(v.x).toBeCloseTo(0, 5);
  });
  it('vent d’est souffle vers l’ouest (−x)', () => {
    const v = windVector(90, 4);
    expect(v.x).toBeCloseTo(-4, 5);
    expect(v.z).toBeCloseTo(0, 5);
  });
});

describe('mélange de couleurs', () => {
  it('interpole entre deux teintes', () => {
    expect(mixHex('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mixHex('#000000', '#ffffff', 0)).toBe('#000000');
  });
});
