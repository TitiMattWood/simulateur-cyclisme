import * as THREE from 'three';

/**
 * Véhicules de course (bas-poly) : voiture ouvreuse en tête, moto-ardoise qui affiche l'écart,
 * et voitures d'équipe dans la caravane derrière le peloton. Modèles légers, posés sur l'axe de
 * la route et orientés dans le sens de la marche. La disposition (distances le long du tracé et
 * écart affiché) est calculée par une fonction pure, testable sans moteur 3D.
 */

export interface ConvoyInput {
  /** tête de course, joueur compris (m) */
  front: number;
  /** dernier coureur encore en course (m) */
  back: number;
  /** écart tête d'échappée → peloton (m) ; 0 si groupé */
  breakGap: number;
  /** vitesse de référence (m/s) pour convertir l'écart en secondes */
  speed: number;
}

export interface ConvoyLayout {
  /** voiture ouvreuse (m) */
  leadDist: number;
  /** moto-ardoise (m) */
  motoDist: number;
  /** voitures d'équipe de la caravane (m) */
  teamDists: number[];
  /** écart affiché sur l'ardoise (s) ; 0 = peloton groupé */
  gapSec: number;
}

/** Positionne la caravane autour de la course (fonction pure). */
export function convoyLayout(i: ConvoyInput): ConvoyLayout {
  const v = Math.max(6, i.speed);
  const gapSec = i.breakGap > 20 ? Math.round(i.breakGap / v) : 0;
  return {
    leadDist: i.front + 120, // l'ouvreuse précède la tête
    motoDist: i.front - 30, // la moto-ardoise suit les hommes de tête
    teamDists: [i.back - 30, i.back - 70], // la caravane ferme la marche
    gapSec,
  };
}

/** Formate un écart en secondes façon ardoise : 45" ou 1'20". */
export function formatGap(sec: number): string {
  if (sec <= 0) return '';
  if (sec < 60) return `${sec}"`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}'${s.toString().padStart(2, '0')}"`;
}

interface TrackLike {
  sampleAt(d: number): { x: number; z: number; ele: number; dirX: number; dirZ: number };
  readonly length: number;
}

const WHEEL = new THREE.CylinderGeometry(0.33, 0.33, 0.22, 10);
WHEEL.rotateX(Math.PI / 2); // axe de roue sur Z

/** Un objet du convoi : un groupe 3D + sa distance cible le long du tracé. */
interface Vehicle { root: THREE.Group; }

export interface VehiclesOpts {
  /** couleur de la voiture d'équipe du joueur (0xRRGGBB) */
  teamColor?: number;
  /** couleur d'une voiture d'équipe rivale (0xRRGGBB) */
  rivalColor?: number;
}

export class RaceVehicles {
  readonly group = new THREE.Group();
  private lead: Vehicle;
  private moto: Vehicle;
  private teams: Vehicle[];
  private board: THREE.CanvasTexture;
  private boardCtx: CanvasRenderingContext2D;
  private lastGap = -1;
  private mats: THREE.Material[] = [];

  constructor(scene: THREE.Scene, private track: TrackLike, opts: VehiclesOpts = {}) {
    // voiture ouvreuse : rouge « officiel », toit jaune, deux roues de secours sur le toit
    this.lead = { root: this.buildCar(0xc0392b, 0xf2c500, true) };
    // moto-ardoise
    const moto = this.buildMoto();
    this.moto = { root: moto.group };
    this.board = moto.texture;
    this.boardCtx = moto.ctx;
    // deux voitures d'équipe
    this.teams = [
      { root: this.buildCar(opts.teamColor ?? 0x2b6fb0, 0x11161c, true) },
      { root: this.buildCar(opts.rivalColor ?? 0x9b2d30, 0x11161c, true) },
    ];
    for (const v of [this.lead, this.moto, ...this.teams]) this.group.add(v.root);
    this.setGap(0);
    scene.add(this.group);
  }

  /** Matériau suivi pour la libération mémoire. */
  private mat(color: number, rough = 0.5, metal = 0.2): THREE.MeshStandardMaterial {
    const m = new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal });
    this.mats.push(m);
    return m;
  }

  /** Voiture bas-poly : caisse + habitacle + 4 roues (+ galerie et roues de secours). */
  private buildCar(body: number, roof: number, rack: boolean): THREE.Group {
    const g = new THREE.Group();
    const L = 4.4, W = 1.9, H = 0.9;
    const bodyMesh = new THREE.Mesh(new THREE.BoxGeometry(L, H, W), this.mat(body, 0.45, 0.25));
    bodyMesh.position.y = 0.55;
    const cabin = new THREE.Mesh(new THREE.BoxGeometry(L * 0.55, 0.7, W * 0.9), this.mat(roof, 0.4, 0.2));
    cabin.position.set(-0.15, 1.15, 0);
    const glass = new THREE.Mesh(new THREE.BoxGeometry(L * 0.5, 0.5, W * 0.92), this.mat(0x10161d, 0.2, 0.6));
    glass.position.set(-0.15, 1.12, 0);
    g.add(bodyMesh, glass, cabin);
    for (const sx of [L / 2 - 0.9, -L / 2 + 0.9]) for (const sz of [W / 2, -W / 2]) {
      const w = new THREE.Mesh(WHEEL, this.mat(0x0d0f12, 0.9, 0));
      w.position.set(sx, 0.33, sz);
      g.add(w);
    }
    if (rack) {
      const bars = new THREE.Mesh(new THREE.BoxGeometry(L * 0.5, 0.06, W * 0.95), this.mat(0x1a1d22, 0.7));
      bars.position.set(-0.15, 1.55, 0);
      g.add(bars);
      for (const sz of [0.35, -0.35]) { // roues de secours couchées sur la galerie
        const spare = new THREE.Mesh(WHEEL, this.mat(0x15171b, 0.9, 0));
        spare.rotation.x = Math.PI / 2;
        spare.position.set(-0.15, 1.62, sz * W);
        g.add(spare);
      }
    }
    g.traverse((o) => { if (o instanceof THREE.Mesh) o.castShadow = true; });
    g.visible = false;
    return g;
  }

  /** Moto-ardoise : deux roues + pilote + passager tenant une ardoise (écart). */
  private buildMoto(): { group: THREE.Group; texture: THREE.CanvasTexture; ctx: CanvasRenderingContext2D } {
    const g = new THREE.Group();
    const frame = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.3, 0.3), this.mat(0x17181c, 0.5, 0.3));
    frame.position.y = 0.55;
    g.add(frame);
    for (const sx of [0.75, -0.75]) {
      const w = new THREE.Mesh(WHEEL, this.mat(0x0d0f12, 0.9, 0));
      w.position.set(sx, 0.33, 0);
      g.add(w);
    }
    const skin = this.mat(0xc69a7b, 0.8, 0);
    const suit = this.mat(0x1b1f26, 0.7, 0.1);
    const rider = (x: number) => {
      const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.2, 0.7, 6), suit);
      torso.position.set(x, 1.0, 0);
      torso.rotation.z = 0.25;
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.14, 6, 5), skin);
      head.position.set(x - 0.1, 1.45, 0);
      g.add(torso, head);
    };
    rider(0.35); // pilote
    rider(-0.4); // passager (ardoise)
    // ardoise (canvas)
    const canvas = document.createElement('canvas');
    canvas.width = 128; canvas.height = 96;
    const ctx = canvas.getContext('2d')!;
    const texture = new THREE.CanvasTexture(canvas);
    const mat = new THREE.MeshBasicMaterial({ map: texture, transparent: true });
    this.mats.push(mat);
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(0.6, 0.45), mat);
    panel.position.set(-0.55, 1.35, -0.35);
    panel.rotation.y = -Math.PI / 2;
    g.add(panel);
    g.traverse((o) => { if (o instanceof THREE.Mesh) o.castShadow = true; });
    g.visible = false;
    return { group: g, texture, ctx };
  }

  /** Redessine l'ardoise avec l'écart (vide = groupé → ardoise masquée). */
  setGap(sec: number): void {
    if (sec === this.lastGap) return;
    this.lastGap = sec;
    const ctx = this.boardCtx;
    const txt = formatGap(sec);
    this.moto.root.children.forEach((c) => { if (c instanceof THREE.Mesh && (c.material as THREE.Material).transparent) c.visible = !!txt; });
    ctx.clearRect(0, 0, 128, 96);
    if (txt) {
      ctx.fillStyle = '#0d1b2a'; ctx.fillRect(0, 0, 128, 96);
      ctx.strokeStyle = '#f2c500'; ctx.lineWidth = 6; ctx.strokeRect(3, 3, 122, 90);
      ctx.fillStyle = '#ffffff'; ctx.font = 'bold 44px sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(txt, 64, 52);
    }
    this.board.needsUpdate = true;
  }

  /** Pose les véhicules le long du tracé selon la disposition calculée. */
  update(layout: ConvoyLayout): void {
    this.place(this.lead.root, layout.leadDist);
    this.place(this.moto.root, layout.motoDist);
    this.teams.forEach((v, k) => this.place(v.root, layout.teamDists[k]));
    this.setGap(layout.gapSec);
  }

  /** Centre un véhicule sur l'axe de la route, à la distance d, dans le sens de la marche. */
  private place(root: THREE.Group, d: number): void {
    const len = this.track.length;
    const show = d > 0 && (!Number.isFinite(len) || d < len);
    root.visible = show;
    if (!show) return;
    const s = this.track.sampleAt(Math.max(0, d));
    root.position.set(s.x, s.ele + 0.02, s.z);
    root.rotation.y = Math.atan2(-s.dirZ, s.dirX);
  }

  dispose(): void {
    this.group.parent?.remove(this.group);
    this.group.traverse((o) => {
      if (o instanceof THREE.Mesh && o.geometry !== WHEEL) o.geometry.dispose();
    });
    for (const m of this.mats) m.dispose();
    this.board.dispose();
  }
}
