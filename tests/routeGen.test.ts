import { describe, it, expect } from 'vitest';
import { LocalProjection } from '../src/geo/projection';
import { RoadNetwork } from '../src/world/roads';
import type { GeoFeature } from '../src/geo/ign';
import { buildLoop } from '../src/ride/routeGen';
import { regionForPoints } from '../src/data/regions';

const proj = new LocalProjection(47.32, 5.04);

/** Tronçon fictif entre deux points locaux (x est, z sud). */
const road = (id: string, pts: Array<[number, number]>, extra: Record<string, unknown> = {}): GeoFeature => ({
  id,
  geometry: { type: 'LineString', coordinates: pts.map(([x, z]) => { const ll = proj.toLatLon(x, z); return [ll.lon, ll.lat]; }) },
  properties: { nature: 'Route à 1 chaussée', position_par_rapport_au_sol: '0', sens_de_circulation: 'Double sens', importance: '4', nom_collaboratif_gauche: id },
});

/** Grille régulière de N×N carrefours espacés de `step` m, routes horizontales et verticales. */
function grid(N: number, step: number): RoadNetwork {
  const net = new RoadNetwork(proj);
  const feats: GeoFeature[] = [];
  const x0 = -(N * step) / 2, z0 = -(N * step) / 2;
  for (let i = 0; i <= N; i++) {
    for (let j = 0; j <= N; j++) {
      const x = x0 + i * step, z = z0 + j * step;
      if (i < N) feats.push(road(`h${i}_${j}`, [[x, z], [x + step, z]]));
      if (j < N) feats.push(road(`v${i}_${j}`, [[x, z], [x, z + step]]));
    }
  }
  net.ingest(feats);
  return net;
}

describe('génération de parcours (buildLoop)', () => {
  const start = proj.toLatLon(0, 0); // centre de la grille

  it('trace une boucle fermée de longueur proche de la cible', () => {
    const net = grid(30, 200); // 6 km × 6 km
    const res = buildLoop(net, start, 4, { loop: true, seed: 42 });
    expect(res).not.toBeNull();
    const r = res!;
    // longueur dans une fourchette raisonnable autour de 4 km
    expect(r.length).toBeGreaterThan(3000);
    expect(r.length).toBeLessThan(5600);
    // boucle fermée : premier et dernier points quasi confondus
    const a = r.points[0], b = r.points[r.points.length - 1];
    const d = Math.hypot((a.lat - b.lat) * 111000, (a.lon - b.lon) * 73000);
    expect(d).toBeLessThan(60);
    // assez de points pour un tracé exploitable
    expect(r.points.length).toBeGreaterThan(20);
  });

  it('trace un aller-retour de longueur proche de la cible', () => {
    const net = grid(30, 200);
    const res = buildLoop(net, start, 3, { loop: false, seed: 7 });
    expect(res).not.toBeNull();
    expect(res!.length).toBeGreaterThan(2200);
    expect(res!.length).toBeLessThan(4200);
  });

  it('est reproductible à graine égale', () => {
    const net = grid(30, 200);
    const a = buildLoop(net, start, 4, { loop: true, seed: 123 });
    const b = buildLoop(net, start, 4, { loop: true, seed: 123 });
    expect(a!.length).toBeCloseTo(b!.length, 3);
    expect(a!.points.length).toBe(b!.points.length);
  });

  it('renvoie null si aucune route près du départ', () => {
    const net = grid(4, 200);
    const far = proj.toLatLon(100000, 100000);
    expect(buildLoop(net, far, 4, { loop: true, seed: 1 })).toBeNull();
  });
});

describe('détection de région', () => {
  it('classe un tracé de Dijon dans GoldCoast et un tracé hors zone comme simulé', () => {
    const dijon = [{ lat: 47.321, lon: 5.041 }, { lat: 47.33, lon: 5.0 }, { lat: 47.31, lon: 5.05 }];
    expect(regionForPoints(dijon)?.id).toBe('goldcoast');
    const cergy = [{ lat: 49.034, lon: 2.062 }, { lat: 49.05, lon: 2.03 }];
    expect(regionForPoints(cergy)?.id).toBe('mabanlieue');
    const alpe = [{ lat: 45.09, lon: 6.07 }, { lat: 45.05, lon: 6.03 }];
    expect(regionForPoints(alpe)).toBeNull();
  });
});
