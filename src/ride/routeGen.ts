/**
 * Génération d'un parcours (boucle ou aller-retour) d'une distance choisie, en mode Balade.
 *
 * Deux responsabilités, séparées pour pouvoir tester l'algorithme hors-ligne :
 *  1. `fetchRoadGraph` : télécharge le VRAI réseau routier (BD TOPO IGN, couche
 *     `troncon_de_route`) dans un disque autour du départ, et le met en cache local
 *     (`CacheStorage`, comme le reste des données géo). Après ce premier téléchargement, la
 *     génération et la sortie sont jouables sans réseau.
 *  2. `buildLoop` : fonction PURE (aucun accès réseau) qui trace, sur ce réseau, une boucle ou
 *     un aller-retour de la longueur visée, en privilégiant le bitume et les routes calmes et
 *     en évitant de repasser deux fois au même endroit.
 *
 * Le découpage en tuiles de 800 m (+ marge 40 m) et l'origine de projection calée sur le
 * départ reprennent ceux de `WorldStreamer`, pour que les réponses WFS soient autant que
 * possible réutilisées par la sortie qui suit (cache partagé `geodata-v1`).
 */
import { LocalProjection } from '../geo/projection';
import { fetchWfs, type BBox } from '../geo/ign';
import { RoadNetwork, ROAD_PROPS, type RoadEdge, type RoadNode } from '../world/roads';
import type { GpxPoint } from '../geo/gpx';
import type { Terrain } from '../data/cities';

/** Doit correspondre à QUALITY.*.nearTile et au ROAD_MARGIN de WorldStreamer. */
const NEAR_TILE = 800;
const ROAD_MARGIN = 40;
/** rayon maxi de la zone téléchargée (m) — borne le coût mémoire/temps */
const MAX_RADIUS = 8000;

export interface GenOptions {
  /** true = boucle, false = aller-retour */
  loop: boolean;
  /** graine pour un résultat reproductible (par défaut aléatoire) */
  seed?: number;
}

export interface GenResult {
  points: GpxPoint[];
  /** longueur réelle du tracé (m) */
  length: number;
}

// ---------------------------------------------------------------------------
// 1. Téléchargement du graphe routier

/** Bbox d'une tuile « near » (i,j) dans la projection donnée, avec marge (identique à WorldStreamer). */
function tileBbox(proj: LocalProjection, i: number, j: number, margin: number): BBox {
  const s = NEAR_TILE;
  const nw = proj.toLatLon(i * s - margin, j * s - margin);
  const se = proj.toLatLon((i + 1) * s + margin, (j + 1) * s + margin);
  return { minLat: se.lat, maxLat: nw.lat, minLon: nw.lon, maxLon: se.lon };
}

/** Rayon de téléchargement conseillé pour viser une distance donnée. */
export function downloadRadius(targetKm: number): number {
  // Une boucle de L tient à peu près dans un disque de rayon L/(2π) ; on majore largement.
  return Math.min(MAX_RADIUS, Math.round((targetKm * 1000) * 0.22 + 1500));
}

/**
 * Télécharge le réseau routier autour du départ. `onProgress(p)` reçoit p ∈ [0,1].
 * L'origine de projection est le point de départ (comme la sortie générée ensuite).
 */
export async function fetchRoadGraph(
  center: { lat: number; lon: number },
  targetKm: number,
  onProgress?: (p: number) => void,
): Promise<{ net: RoadNetwork; proj: LocalProjection }> {
  const proj = new LocalProjection(center.lat, center.lon);
  const net = new RoadNetwork(proj);
  const radius = downloadRadius(targetKm);
  const s = NEAR_TILE;
  // Tuiles dont un coin est dans le disque centré sur l'origine locale (0,0).
  const n = Math.ceil(radius / s);
  const tiles: Array<{ i: number; j: number }> = [];
  for (let i = -n; i <= n; i++) {
    for (let j = -n; j <= n; j++) {
      const dx = Math.max(i * s, 0, -(i + 1) * s);
      const dz = Math.max(j * s, 0, -(j + 1) * s);
      if (Math.hypot(dx, dz) <= radius) tiles.push({ i, j });
    }
  }
  // Les plus proches du centre d'abord (le cœur du parcours arrive vite).
  tiles.sort((a, b) => Math.hypot(a.i + 0.5, a.j + 0.5) - Math.hypot(b.i + 0.5, b.j + 0.5));
  let done = 0;
  // Petits lots parallèles (fetchWfs est déjà bridé à MAX_PARALLEL en interne).
  const BATCH = 6;
  for (let k = 0; k < tiles.length; k += BATCH) {
    const slice = tiles.slice(k, k + BATCH);
    const results = await Promise.all(
      slice.map((tl) => fetchWfs('troncon_de_route', tileBbox(proj, tl.i, tl.j, ROAD_MARGIN), ROAD_PROPS).catch(() => [])),
    );
    for (const feats of results) net.ingest(feats);
    done += slice.length;
    onProgress?.(done / tiles.length);
  }
  return { net, proj };
}

// ---------------------------------------------------------------------------
// 2. Génération du tracé (pure)

/** Générateur pseudo-aléatoire reproductible (même que roster.ts). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Coût d'une arête : favorise le bitume et les routes calmes (ni gros axes, ni sentiers). */
function edgeWeight(e: RoadEdge): number {
  let w = 1;
  if (e.surface === 'gravel' || e.surface === 'rough') w *= 1.6;
  else if (e.surface === 'dirt') w *= 2.2;
  if (e.importance <= 2) w *= 1.8; // éviter les grands axes (bruyants, dangereux)
  else if (e.importance >= 6) w *= 1.15; // petites dessertes : un peu moins fluides
  return w;
}

/** L'arête e, parcourue depuis le nœud `fromKey`, est-elle à contresens d'un sens unique ? */
function wrongWay(e: RoadEdge, fromKey: string): boolean {
  if (e.oneway === 0) return false;
  const forward = fromKey === e.a; // a→b
  return (e.oneway === 1 && !forward) || (e.oneway === -1 && forward);
}

interface Step {
  edge: RoadEdge;
  forward: boolean;
}

/** File de priorité minimale (tas binaire) sur des clés numériques. */
class MinHeap<T> {
  private h: Array<{ k: number; v: T }> = [];
  get size(): number {
    return this.h.length;
  }
  push(k: number, v: T): void {
    const h = this.h;
    h.push({ k, v });
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (h[p].k <= h[i].k) break;
      [h[p], h[i]] = [h[i], h[p]];
      i = p;
    }
  }
  pop(): T | undefined {
    const h = this.h;
    if (!h.length) return undefined;
    const top = h[0].v;
    const last = h.pop()!;
    if (h.length) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < h.length && h[l].k < h[m].k) m = l;
        if (r < h.length && h[r].k < h[m].k) m = r;
        if (m === i) break;
        [h[m], h[i]] = [h[i], h[m]];
        i = m;
      }
    }
    return top;
  }
}

/**
 * Plus court chemin (pondéré) entre deux carrefours, avec pénalité sur les arêtes déjà
 * empruntées (pour éviter de repasser au même endroit). Renvoie la suite d'arêtes orientées.
 */
function shortestPath(
  net: RoadNetwork,
  fromKey: string,
  toKey: string,
  used: Set<string>,
  reuseMult: number,
): { steps: Step[]; length: number } | null {
  if (fromKey === toKey) return { steps: [], length: 0 };
  const to = net.nodes.get(toKey);
  if (!to) return null;
  const best = new Map<string, number>();
  const prev = new Map<string, { key: string; step: Step }>();
  const heap = new MinHeap<string>();
  best.set(fromKey, 0);
  heap.push(0, fromKey);
  // heuristique A* : distance à vol d'oiseau vers l'arrivée
  const hEst = (n: RoadNode) => Math.hypot(n.x - to.x, n.z - to.z);
  while (heap.size) {
    const key = heap.pop()!;
    if (key === toKey) break;
    const node = net.nodes.get(key);
    if (!node) continue;
    const g = best.get(key)!;
    for (const e of node.edges) {
      if (wrongWay(e, key)) continue;
      const nextKey = e.a === key ? e.b : e.a;
      if (e.a === e.b) continue; // boucle sur place
      let cost = e.len * edgeWeight(e);
      if (used.has(e.id)) cost += e.len * reuseMult;
      const ng = g + cost;
      if (ng < (best.get(nextKey) ?? Infinity)) {
        best.set(nextKey, ng);
        prev.set(nextKey, { key, step: { edge: e, forward: e.a === key } });
        const nn = net.nodes.get(nextKey)!;
        heap.push(ng + hEst(nn), nextKey);
      }
    }
  }
  if (!best.has(toKey)) return null;
  // reconstruction
  const steps: Step[] = [];
  let length = 0;
  let cur = toKey;
  while (cur !== fromKey) {
    const p = prev.get(cur);
    if (!p) return null;
    steps.push(p.step);
    length += p.step.edge.len;
    cur = p.key;
  }
  steps.reverse();
  return { steps, length };
}

/** Nœud le plus proche d'un point local (x,z). */
function nearestNode(net: RoadNetwork, x: number, z: number): RoadNode | null {
  let best: RoadNode | null = null;
  let bd = Infinity;
  for (const n of net.nodes.values()) {
    const d = Math.hypot(n.x - x, n.z - z);
    if (d < bd) {
      bd = d;
      best = n;
    }
  }
  return best;
}

/** Nœud le plus proche d'une cible, avec une préférence pour une distance voulue depuis l'origine. */
function nodeTowards(net: RoadNetwork, tx: number, tz: number): RoadNode | null {
  return nearestNode(net, tx, tz);
}

/** Convertit une suite d'arêtes orientées en points lat/lon (échantillon le long de chaque arête). */
function stepsToPoints(net: RoadNetwork, steps: Step[]): GpxPoint[] {
  const out: GpxPoint[] = [];
  const push = (x: number, z: number) => {
    const { lat, lon } = net.proj.toLatLon(x, z);
    const last = out[out.length - 1];
    if (last && Math.abs(last.lat - lat) < 1e-7 && Math.abs(last.lon - lon) < 1e-7) return;
    out.push({ lat, lon });
  };
  for (const s of steps) {
    const pts = s.forward ? s.edge.pts : [...s.edge.pts].reverse();
    for (const [x, z] of pts) push(x, z);
  }
  return out;
}

/**
 * Trace une boucle (ou un aller-retour) de longueur ≈ `targetKm` depuis `start`.
 * Renvoie null si le réseau est trop pauvre autour du départ.
 */
export function buildLoop(
  net: RoadNetwork,
  start: { lat: number; lon: number },
  targetKm: number,
  opts: GenOptions,
): GenResult | null {
  const L = targetKm * 1000;
  const o = net.proj.toLocal(start.lat, start.lon);
  const near = net.nearest(o.x, o.z, 400);
  if (!near) return null;
  // carrefour de départ = extrémité la plus proche du tronçon accroché
  const a = net.nodes.get(near.edge.a), b = net.nodes.get(near.edge.b);
  const startNode = !a ? b : !b ? a : Math.hypot(a.x - o.x, a.z - o.z) <= Math.hypot(b.x - o.x, b.z - o.z) ? a : b;
  if (!startNode) return null;

  const rnd = rng(opts.seed ?? Math.floor(Math.random() * 1e9));
  const REUSE = 8; // pénalité de réutilisation d'arête (×longueur)
  const TOL = 0.14; // tolérance de 14 % sur la longueur

  let bestResult: GenResult | null = null;
  let bestErr = Infinity;

  for (let attempt = 0; attempt < 24; attempt++) {
    const theta = rnd() * Math.PI * 2;
    // facteur de rayon ajusté selon l'écart précédent (dichotomie douce)
    const scale = 0.85 + rnd() * 0.5;
    const steps: Step[] = [];
    const used = new Set<string>();
    let ok = true;

    const legTo = (tx: number, tz: number): boolean => {
      const from = steps.length ? endKey(steps[steps.length - 1]) : startNode.key;
      const target = nodeTowards(net, tx, tz);
      if (!target) return false;
      const seg = shortestPath(net, from, target.key, used, REUSE);
      if (!seg || !seg.steps.length) return false;
      for (const s of seg.steps) used.add(s.edge.id);
      steps.push(...seg.steps);
      return true;
    };

    if (opts.loop) {
      // boucle en triangle : deux points de passage puis retour
      const r = (L / 3) * scale;
      const wp1 = { x: startNode.x + Math.cos(theta) * r, z: startNode.z + Math.sin(theta) * r };
      const a2 = theta + (2 * Math.PI) / 3 + (rnd() - 0.5) * 0.6;
      const wp2 = { x: startNode.x + Math.cos(a2) * r, z: startNode.z + Math.sin(a2) * r };
      ok = legTo(wp1.x, wp1.z) && legTo(wp2.x, wp2.z);
      if (ok) {
        const back = shortestPath(net, endKey(steps[steps.length - 1]), startNode.key, used, REUSE);
        if (!back) ok = false;
        else steps.push(...back.steps);
      }
    } else {
      // aller-retour : un point éloigné puis retour en pénalisant le même chemin
      const r = (L / 2) * scale;
      const wp = { x: startNode.x + Math.cos(theta) * r, z: startNode.z + Math.sin(theta) * r };
      ok = legTo(wp.x, wp.z);
      if (ok) {
        const back = shortestPath(net, endKey(steps[steps.length - 1]), startNode.key, used, REUSE);
        if (!back) ok = false;
        else steps.push(...back.steps);
      }
    }

    if (!ok || !steps.length) continue;
    const length = steps.reduce((s, st) => s + st.edge.len, 0);
    const err = Math.abs(length - L) / L;
    if (err < bestErr) {
      bestErr = err;
      bestResult = { points: stepsToPoints(net, steps), length };
    }
    if (err <= TOL) break;
  }

  return bestResult;
}

/** Clé du carrefour atteint au bout d'un pas. */
function endKey(step: Step): string {
  return step.forward ? step.edge.b : step.edge.a;
}

/**
 * Boucle procédurale (sans IGN) autour d'un centre, pour le repli « monde simulé » du Tour de
 * France quand les routes réelles ne sont pas disponibles. Forme organique fermée et altitude
 * synthétisée selon le relief : montagne = un vrai col (≈ 330 m) qui donnera des points KOM.
 */
export function syntheticLoop(
  center: { lat: number; lon: number },
  km: number,
  terrain: Terrain,
  seed: number,
): GpxPoint[] {
  const proj = new LocalProjection(center.lat, center.lon);
  const rnd = rng(seed);
  const R = (km * 1000) / (2 * Math.PI);
  const n = Math.max(60, Math.round(km * 8));
  const a1 = 0.1 + rnd() * 0.12, a2 = 0.05 + rnd() * 0.08;
  const p1 = rnd() * Math.PI * 2, p2 = rnd() * Math.PI * 2;
  const base = terrain === 'mountain' ? 820 : terrain === 'hilly' ? 240 : 90;
  const pts: GpxPoint[] = [];
  for (let i = 0; i <= n; i++) {
    const a = (i % n) / n * Math.PI * 2; // i=n referme exactement la boucle
    const rr = R * (1 + a1 * Math.sin(a * 2 + p1) + a2 * Math.sin(a * 3 + p2));
    const x = Math.cos(a) * rr, z = Math.sin(a) * rr;
    let ele = base;
    if (terrain === 'mountain') ele += 330 * (0.5 - 0.5 * Math.cos(a)) + 110 * Math.max(0, Math.sin(a * 2));
    else if (terrain === 'hilly') ele += 45 * Math.sin(a * 2 + p1) + 18 * Math.sin(a * 5);
    else ele += 9 * Math.sin(a * 3 + p2);
    const { lat, lon } = proj.toLatLon(x, z);
    pts.push({ lat, lon, ele: Math.round(ele) });
  }
  return pts;
}
