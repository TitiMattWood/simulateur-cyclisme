import * as THREE from 'three';

/**
 * Public au bord de la route : foule concentrée au départ, à l'arrivée et au sommet des côtes,
 * clairsemée dans les « villages » le long du parcours (comme sur une vraie course). Modèles
 * bas-poly très légers, géométries partagées. Sert aussi à régler le niveau du murmure de foule.
 */

export interface CrowdCluster {
  /** distance le long du tracé (m) */
  dist: number;
  /** nombre de spectateurs */
  size: number;
}

export interface CrowdOpts {
  /** longueur du tracé (m) ; Infinity pour un trajet libre sans fin */
  length: number;
  /** distance du départ (m) */
  start: number;
  /** distance de l'arrivée (m) */
  finish: number;
  /** sommets de côtes classées (m) */
  koms?: number[];
  /** parsemer des petits attroupements façon villages */
  villages?: boolean;
  /** graine pour la disposition des villages */
  seed?: number;
  /** densité globale (0→1), typiquement q.roadside */
  density?: number;
}

/** Petit générateur pseudo-aléatoire déterministe (LCG). */
function lcg(seed: number): () => number {
  let s = (seed | 0) || 1;
  return () => { s = (s * 1664525 + 1013904223) | 0; return ((s >>> 0) % 100000) / 100000; };
}

/**
 * Détermine où regrouper le public (fonction pure, testable) : départ, arrivée, chaque col, puis
 * quelques villages espacés en évitant les zones déjà couvertes. Trié par distance.
 */
export function crowdPlacements(o: CrowdOpts): CrowdCluster[] {
  const density = o.density ?? 1;
  const big = Math.max(4, Math.round(12 * density));
  const kom = Math.max(3, Math.round(10 * density));
  const small = Math.max(2, Math.round(4 * density));
  const clusters: CrowdCluster[] = [];
  const near = (d: number, list: number[], tol: number) => list.some((x) => Math.abs(x - d) < tol);

  clusters.push({ dist: o.start, size: big });
  const koms = o.koms ?? [];
  for (const k of koms) clusters.push({ dist: k, size: kom });

  const finite = Number.isFinite(o.length) && Number.isFinite(o.finish);
  if (finite) {
    if (!near(o.finish, [o.start], 300)) clusters.push({ dist: o.finish, size: big });
    if (o.villages !== false) {
      const taken = [o.start, o.finish, ...koms];
      const gap = 1800; // un village environ tous les 1,8 km
      const rnd = lcg(o.seed ?? 1);
      for (let d = gap; d < o.length - gap * 0.5; d += gap) {
        const jitter = (rnd() - 0.5) * gap * 0.5;
        const pos = Math.max(0, Math.min(o.length, d + jitter));
        if (near(pos, taken, 350)) continue;
        if (rnd() < 0.35) continue; // tous les villages ne sont pas garnis
        clusters.push({ dist: pos, size: small });
        taken.push(pos);
      }
    }
  }
  return clusters.sort((a, b) => a.dist - b.dist);
}

/** Ce dont Crowd a besoin d'un tracé pour poser les spectateurs au sol et face à la route. */
interface TrackLike {
  sampleAt(d: number): { x: number; z: number; ele: number; dirX: number; dirZ: number };
  readonly length: number;
}
interface PathLike {
  edgeAt(d: number): { width: number };
}

// Géométries partagées (créées une fois) pour garder le coût très bas.
let G: {
  body: THREE.CylinderGeometry;
  head: THREE.SphereGeometry;
  arm: THREE.BoxGeometry;
} | null = null;
function geom() {
  if (!G) {
    G = {
      body: new THREE.CylinderGeometry(0.17, 0.22, 0.95, 6),
      head: new THREE.SphereGeometry(0.13, 6, 5),
      arm: new THREE.BoxGeometry(0.08, 0.5, 0.08),
    };
  }
  return G;
}
const PALETTE = [0xd94f4f, 0x4f7fd9, 0x4fb06a, 0xe0b23a, 0xca5fc0, 0xe08a3a, 0xdddddd, 0x5ac3d0];

export class Crowd {
  readonly group = new THREE.Group();
  private clusters: CrowdCluster[];
  private mats: THREE.MeshStandardMaterial[];
  private skin: THREE.MeshStandardMaterial;
  /** nombre maximal de spectateurs tous attroupements confondus */
  private static readonly MAX = 260;

  constructor(
    scene: THREE.Scene,
    track: TrackLike,
    path: PathLike | null,
    clusters: CrowdCluster[],
    density = 1,
  ) {
    this.clusters = clusters;
    this.mats = PALETTE.map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.85 }));
    this.skin = new THREE.MeshStandardMaterial({ color: 0xc69a7b, roughness: 0.8 });
    const rnd = lcg(1337);

    let budget = Math.round(Crowd.MAX * Math.max(0.3, density));
    for (const c of clusters) {
      if (budget <= 0) break;
      const n = Math.min(c.size, budget);
      budget -= n;
      const half = (path?.edgeAt(c.dist).width ?? 6) / 2;
      for (let i = 0; i < n; i++) {
        // réparti autour du point, des deux côtés de la route
        const along = c.dist + (rnd() - 0.5) * 14;
        if (along < 0 || (Number.isFinite(track.length) && along > track.length)) continue;
        const s = track.sampleAt(along);
        const side = rnd() < 0.5 ? 1 : -1;
        const off = half + 0.6 + rnd() * 2.4;
        const lx = -s.dirZ, lz = s.dirX; // normale à la route
        const px = s.x + lx * off * side;
        const pz = s.z + lz * off * side;
        const person = this.makePerson(rnd);
        person.position.set(px, s.ele, pz);
        // tourné vers la route (le dos au talus)
        person.rotation.y = Math.atan2(-lx * side, -lz * side);
        this.group.add(person);
      }
    }
    scene.add(this.group);
  }

  /** Un spectateur bas-poly : corps + tête, parfois les bras levés. */
  private makePerson(rnd: () => number): THREE.Group {
    const g = geom();
    const p = new THREE.Group();
    const mat = this.mats[(rnd() * this.mats.length) | 0];
    const body = new THREE.Mesh(g.body, mat);
    body.position.y = 0.48;
    const scale = 0.9 + rnd() * 0.25;
    p.scale.setScalar(scale);
    const head = new THREE.Mesh(g.head, this.skin);
    head.position.y = 1.05;
    p.add(body, head);
    if (rnd() < 0.45) { // bras levés pour encourager
      for (const s of [-1, 1]) {
        const arm = new THREE.Mesh(g.arm, mat);
        arm.position.set(s * 0.22, 0.85, 0);
        arm.rotation.z = s * 0.5;
        p.add(arm);
      }
    }
    return p;
  }

  /** Distance au bord de l'attroupement le plus proche (m) ; Infinity s'il n'y en a pas. */
  nearestDist(dist: number): number {
    let best = Infinity;
    for (const c of this.clusters) best = Math.min(best, Math.abs(c.dist - dist));
    return best;
  }

  dispose(): void {
    this.group.parent?.remove(this.group);
    this.group.traverse((o) => {
      if (o instanceof THREE.Mesh && !(o.geometry === geom().body || o.geometry === geom().head || o.geometry === geom().arm)) {
        o.geometry.dispose();
      }
    });
    for (const m of this.mats) m.dispose();
    this.skin.dispose();
  }
}
