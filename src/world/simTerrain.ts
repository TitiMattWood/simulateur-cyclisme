/**
 * Terrain PROCÉDURAL pour le monde entièrement simulé (parcours hors des 2 cartes, sans
 * données IGN). Le relief est inventé mais déterministe (mêmes vallons à chaque chargement),
 * et surtout RELATIF au tracé : le long de la route on reste à l'altitude du GPX (la route
 * suit la vallée), et les collines s'élèvent progressivement de part et d'autre. On évite
 * ainsi toute « falaise » entre la route (altitude réelle du fichier) et le décor inventé.
 */
import { flattenUnderRoute } from './terrain';
import type { HeightGrid } from './geometry';
import type { RouteIndex } from '../geo/route';

/** Hash entier → réel [0,1[ déterministe. */
function hashUnit(ix: number, iz: number, seed: number): number {
  let h = (seed ^ Math.imul(ix | 0, 374761393) ^ Math.imul(iz | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Bruit de valeur 2D (interpolation lisse d'un treillis), continu entre les tuiles. */
function valueNoise(x: number, z: number, cell: number, seed: number): number {
  const gx = Math.floor(x / cell), gz = Math.floor(z / cell);
  const fx = x / cell - gx, fz = z / cell - gz;
  const u = smooth(fx), v = smooth(fz);
  const a = lerp(hashUnit(gx, gz, seed), hashUnit(gx + 1, gz, seed), u);
  const b = lerp(hashUnit(gx, gz + 1, seed), hashUnit(gx + 1, gz + 1, seed), u);
  return lerp(a, b, v);
}

/** Hauteur des collines au-dessus du fond de vallée (toujours ≥ 0), douce et vallonnée. */
export function hillHeight(x: number, z: number, seed: number): number {
  const big = valueNoise(x, z, 560, seed);
  const med = valueNoise(x, z, 200, seed ^ 0x9e3779b1);
  return big * big * 42 + med * 10;
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Point du tracé en coordonnées locales de la tuile (x est, z sud, ele mètres). */
export interface LocalRoutePoint {
  x: number;
  z: number;
  ele: number;
}

/**
 * Construit la grille d'altitude d'une tuile.
 *  - près de la route (< ~12 m) : altitude de la route (vallée plate) ;
 *  - au-delà : les collines montent progressivement (jusqu'à ~140 m de la route) ;
 *  - partout : un micro-relief pour que les facettes restent vivantes.
 *
 * `localRoute` = points du tracé tombant dans la tuile (+ marge), pour une recherche du plus
 * proche en force brute (rapide car peu de points). `refEle` = altitude de référence de la
 * vallée là où la route ne passe pas. `index` (RouteIndex) ne sert qu'à l'assise fine finale.
 */
export function buildSimGrid(
  x0: number,
  z0: number,
  size: number,
  res: number,
  localRoute: LocalRoutePoint[],
  refEle: number,
  index: RouteIndex | null,
  seed: number,
): HeightGrid {
  const w = res + 1;
  const h = new Float32Array(w * w);
  const step = size / res;
  for (let r = 0; r < w; r++) {
    for (let c = 0; c < w; c++) {
      const x = x0 + c * step, z = z0 + r * step;
      let bestD = Infinity, bestE = refEle;
      for (const p of localRoute) {
        const dd = (p.x - x) * (p.x - x) + (p.z - z) * (p.z - z);
        if (dd < bestD) { bestD = dd; bestE = p.ele; }
      }
      const dist = localRoute.length ? Math.sqrt(bestD) : 4000;
      const rise = smoothstep(12, 140, dist) * hillHeight(x, z, seed);
      const micro = (valueNoise(x, z, 42, seed ^ 0x51ed2701) - 0.5) * 1.3;
      h[r * w + c] = bestE + rise + micro;
    }
  }
  const grid: HeightGrid = { x0, z0, size, res, h };
  if (index) flattenUnderRoute(grid, index); // assise précise de la chaussée
  return grid;
}
