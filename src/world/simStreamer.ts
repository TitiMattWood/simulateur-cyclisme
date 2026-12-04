/**
 * Monde ENTIÈREMENT SIMULÉ : utilisé pour un parcours GPX situé hors des 2 cartes (donc sans
 * données IGN). Aucun appel réseau. On fabrique, autour du ruban de route, un terrain
 * procédural (vallons déterministes, voir simTerrain) et un décor de campagne (accotements,
 * herbes, clôtures, poteaux, arbres) réutilisé de `countryside`, dans l'esprit de la vidéo NCT.
 *
 * Même découpage en tuiles « proches » que WorldStreamer, pour que RideView le pilote de la
 * même façon (interface WorldLike). Pas de tuiles lointaines : le ciel et la brume ferment
 * l'horizon.
 */
import * as THREE from 'three';
import type { QualityPreset } from '../config';
import type { Track } from '../geo/track';
import type { Route, RouteIndex } from '../geo/route';
import { sampleGrid, rng, type HeightGrid } from './geometry';
import { buildTerrain } from './terrain';
import { buildCountryside } from './countryside';
import { plantTrees, type TreePlacement, type TreeKind } from './features';
import { buildSimGrid, type LocalRoutePoint } from './simTerrain';
import type { GeoFeature } from '../geo/ign';
import type { WorldLike } from './worldLike';

interface Tile {
  key: string;
  i: number;
  j: number;
  state: 'queued' | 'built';
  group?: THREE.Group;
  grid?: HeightGrid;
}

const terrainMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0 });

export class SimStreamer implements WorldLike {
  readonly group = new THREE.Group();
  private tiles = new Map<string, Tile>();
  private queue: Tile[] = [];
  private lastUpdate = 0;
  private centers: Array<[number, number]> = [];
  private readonly seed: number;

  constructor(
    private track: Track,
    private readonly route: Route | null,
    private readonly index: RouteIndex | null,
    private readonly q: QualityPreset,
  ) {
    // graine stable (même monde à chaque chargement du même parcours)
    this.seed = Math.round(((route?.length ?? 1234) * 7.3) % 2 ** 31) ^ 0x5bd1e995;
  }

  get readyNear(): number {
    let n = 0;
    for (const t of this.tiles.values()) if (t.state === 'built') n++;
    return n;
  }

  setTrack(track: Track): void {
    this.track = track;
  }

  update(x: number, z: number, dist: number, force = false): void {
    const t = this.queue.shift();
    if (t) this.build(t);
    const now = performance.now();
    if (!force && now - this.lastUpdate < 400) return;
    this.lastUpdate = now;
    const ahead = this.track.sampleAt(dist + this.q.nearTile);
    this.centers = [[x, z], [ahead.x, ahead.z]];

    const want = this.wanted();
    for (const [key, tile] of this.tiles) {
      if (!want.has(key) && this.distTo(tile) > this.q.nearRadius * 1.5) this.dispose(tile);
    }
    for (const [key, w] of want) {
      if (this.tiles.has(key)) continue;
      const tile: Tile = { key, i: w.i, j: w.j, state: 'queued' };
      this.tiles.set(key, tile);
      this.queue.push(tile);
    }
  }

  /** Tuiles proches voulues autour des centres (position + point situé plus loin sur le tracé). */
  private wanted(): Map<string, { i: number; j: number; d: number }> {
    const s = this.q.nearTile;
    const radius = this.q.nearRadius;
    const out = new Map<string, { i: number; j: number; d: number }>();
    for (const [cx, cz] of this.centers) {
      const i0 = Math.floor((cx - radius) / s), i1 = Math.floor((cx + radius) / s);
      const j0 = Math.floor((cz - radius) / s), j1 = Math.floor((cz + radius) / s);
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const dx = Math.max(i * s - cx, 0, cx - (i + 1) * s);
          const dz = Math.max(j * s - cz, 0, cz - (j + 1) * s);
          const d = Math.hypot(dx, dz);
          if (d > radius) continue;
          const key = `${i}:${j}`;
          const prev = out.get(key);
          if (!prev || prev.d > d) out.set(key, { i, j, d });
        }
      }
    }
    // les plus proches construites d'abord
    return new Map([...out].sort((a, b) => a[1].d - b[1].d));
  }

  private distTo(t: Tile): number {
    const s = this.q.nearTile;
    let best = Infinity;
    for (const [cx, cz] of this.centers) {
      const dx = Math.max(t.i * s - cx, 0, cx - (t.i + 1) * s);
      const dz = Math.max(t.j * s - cz, 0, cz - (t.j + 1) * s);
      best = Math.min(best, Math.hypot(dx, dz));
    }
    return best;
  }

  /** Points du tracé tombant dans la tuile (+ marge), en coordonnées locales, et altitude de référence. */
  private clip(x0: number, z0: number, s: number): { pts: LocalRoutePoint[]; refEle: number } {
    const r = this.route;
    const pts: LocalRoutePoint[] = [];
    if (!r) return { pts, refEle: 0 };
    const m = 120; // marge pour que le décor en bord de tuile se raccorde
    const cx = x0 + s / 2, cz = z0 + s / 2;
    let refEle = 0, refD = Infinity;
    for (let i = 0; i < r.n; i++) {
      const x = r.x[i], z = r.z[i];
      const dc = (x - cx) * (x - cx) + (z - cz) * (z - cz);
      if (dc < refD) { refD = dc; refEle = r.ele[i]; }
      if (x >= x0 - m && x <= x0 + s + m && z >= z0 - m && z <= z0 + s + m) pts.push({ x, z, ele: r.ele[i] });
    }
    return { pts, refEle };
  }

  /** Fabrique un tronçon de route synthétique (lat/lon) à partir des points clippés, pour countryside. */
  private roadFeature(pts: LocalRoutePoint[]): GeoFeature | null {
    const r = this.route;
    if (!r || pts.length < 2) return null;
    const coords = pts.map((p) => {
      const ll = r.proj.toLatLon(p.x, p.z);
      return [ll.lon, ll.lat];
    });
    return {
      id: 'sim-route',
      geometry: { type: 'LineString', coordinates: coords },
      properties: { nature: 'Route à 1 chaussée', position_par_rapport_au_sol: '0', largeur_de_chaussee: '5', urbain: false },
    };
  }

  private build(tile: Tile): void {
    if (this.tiles.get(tile.key) !== tile) return;
    const s = this.q.nearTile;
    const x0 = tile.i * s, z0 = tile.j * s;
    const { pts, refEle } = this.clip(x0, z0, s);
    const grid = buildSimGrid(x0, z0, s, this.q.nearRes, pts, refEle, this.index, this.seed);
    const bounds = { x0, z0, x1: x0 + s, z1: z0 + s };
    const group = new THREE.Group();

    const terrain = buildTerrain(grid, { ortho: null, orthoPx: 0, water: [], lower: 0 });
    if (terrain) {
      const tm = new THREE.Mesh(terrain, terrainMaterial);
      tm.receiveShadow = true;
      group.add(tm);
    }

    // proximité de la route (pour le décor et les arbres)
    const onRoad = (x: number, z: number, margin: number): boolean => {
      const lim = (2.5 + margin) ** 2;
      for (const p of pts) if ((p.x - x) ** 2 + (p.z - z) ** 2 < lim) return true;
      return false;
    };
    const road = this.roadFeature(pts);
    const roads: GeoFeature[] = road ? [road] : [];
    const side = buildCountryside({
      roads, buildings: [], water: [], proj: this.track.proj, grid, bounds, onRoad,
      density: this.q.roadside, seed: tile.i * 15485863 + tile.j * 32452843,
    });
    group.add(side.group);

    // arbres : ceux du bord de route + quelques arbres de champ épars (hors chaussée)
    const trees: TreePlacement[] = [...side.trees];
    const r = rng(tile.i * 7919 + tile.j * 104729 + this.seed);
    const nField = Math.round(this.q.maxTrees * 0.04);
    const kinds: TreeKind[] = ['leaf', 'leaf', 'conifer', 'bush'];
    for (let k = 0; k < nField; k++) {
      const x = x0 + r() * s, z = z0 + r() * s;
      if (onRoad(x, z, 6)) continue;
      trees.push({ x, z, kind: kinds[Math.floor(r() * kinds.length)], scale: 0.8 + r() * 0.9 });
    }
    const veg = plantTrees(trees, grid, tile.i * 7919 + tile.j * 104729);
    if (veg) group.add(veg);

    tile.group = group;
    tile.grid = grid;
    tile.state = 'built';
    this.group.add(group);
  }

  groundAt(x: number, z: number): number | null {
    const s = this.q.nearTile;
    const t = this.tiles.get(`${Math.floor(x / s)}:${Math.floor(z / s)}`);
    return t?.grid ? sampleGrid(t.grid, x, z) : null;
  }

  hasNear(x: number, z: number): boolean {
    const s = this.q.nearTile;
    return !!this.tiles.get(`${Math.floor(x / s)}:${Math.floor(z / s)}`)?.grid;
  }

  blocked(): boolean {
    return false; // pas de bâtiments en monde simulé
  }

  private dispose(tile: Tile): void {
    if (tile.group) {
      tile.group.traverse((o) => {
        if (o instanceof THREE.InstancedMesh) o.dispose();
        else if (o instanceof THREE.Mesh) o.geometry.dispose();
      });
      this.group.remove(tile.group);
    }
    this.tiles.delete(tile.key);
    this.queue = this.queue.filter((t) => t !== tile);
  }

  disposeAll(): void {
    for (const t of [...this.tiles.values()]) this.dispose(t);
  }
}
