/**
 * Avatar « réaliste stylisé » : vélo + cycliste, construits entièrement par le code
 * (aucun fichier 3D à télécharger).
 *
 * - Les membres sont des volumes de révolution (« lathe ») au profil anatomique :
 *   cuisse plus large en haut, mollet bombé, avant-bras qui s'affine vers le poignet.
 * - La silhouette dépend de la taille (proportions) et du poids (corpulence, via l'IMC).
 * - Le maillot est une texture dessinée à la volée : motif, 3 couleurs, col et liserés.
 * - Les jambes suivent les pédales grâce à une cinématique inverse à deux segments
 *   (cuisse + tibia) ; la cheville bascule légèrement au fil du tour de pédale.
 * - Le vélo s'adapte au cycliste : hauteur de selle calculée d'après la longueur des
 *   jambes, cintre placé là où tombent les mains.
 *
 * Repère local : X = vers l'avant, Y = vers le haut, Z = vers la droite du cycliste.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { WHEELS, type FrameId } from '../physics/equipment';
import { OUTLINES, type FrameOutline, type Pt } from './frameOutlines';
import { type GlassesModel, LENS, type RiderLook } from './look';

export type { RiderLook } from './look';

const CRANK = 0.1725;
/** écartement des pédales par rapport à l'axe du vélo (m) */
const Q = 0.11;

const V = (x: number, y: number, z = 0) => new THREE.Vector3(x, y, z);

// ---------------------------------------------------------------------------
// Géométries partagées entre tous les avatars (créées une seule fois).

const SHARED = new Set<THREE.BufferGeometry>();
function keep<T extends THREE.BufferGeometry>(g: T): T {
  SHARED.add(g);
  return g;
}

/** Cylindre unitaire (hauteur 1, axe Y, base à l'origine). */
let UNIT_CYL = keep(new THREE.CylinderGeometry(1, 1, 1, 12, 1).translate(0, 0.5, 0));
let UNIT_SPHERE: THREE.BufferGeometry = keep(new THREE.SphereGeometry(1, 18, 12));
const UNIT_BOX = keep(new THREE.BoxGeometry(1, 1, 1));

/** Rayon interpolé dans un profil [[y, r], …] (y croissant de 0 à 1). */
function rAt(ctrl: Array<[number, number]>, y: number): number {
  for (let i = 1; i < ctrl.length; i++) {
    if (y <= ctrl[i][0]) {
      const [y0, r0] = ctrl[i - 1], [y1, r1] = ctrl[i];
      return r0 + ((y - y0) / (y1 - y0 || 1)) * (r1 - r0);
    }
  }
  return ctrl[ctrl.length - 1][1];
}

/**
 * Volume de révolution le long de Y, entre y0 et y1, fermé aux deux bouts.
 * Les points sont régulièrement espacés : la texture (coordonnée v) suit donc la hauteur.
 */
function lathe(ctrl: Array<[number, number]>, y0 = 0, y1 = 1, scale = 1, n = 14, segs = 16): THREE.LatheGeometry {
  const pts = [new THREE.Vector2(0.0001, y0)];
  for (let k = 0; k < n; k++) {
    const y = y0 + ((y1 - y0) * k) / (n - 1);
    pts.push(new THREE.Vector2(rAt(ctrl, y) * scale, y));
  }
  pts.push(new THREE.Vector2(0.0001, y1));
  return new THREE.LatheGeometry(pts, segs);
}

// Profils anatomiques (y le long du membre, r relatif au rayon maximal).
const THIGH: Array<[number, number]> = [[0, 0.95], [0.18, 1], [0.5, 0.88], [0.8, 0.7], [1, 0.6]];
const CALF: Array<[number, number]> = [[0, 0.74], [0.12, 0.88], [0.3, 1], [0.55, 0.8], [0.8, 0.57], [1, 0.5]];
const UPPER_ARM: Array<[number, number]> = [[0, 1], [0.4, 0.96], [1, 0.76]];
const FOREARM: Array<[number, number]> = [[0, 0.92], [0.28, 1], [1, 0.6]];

/** Étire l'arrière (x < 0) d'une calotte : l'arrière s'allonge et descend, sans cassure. */
function stretchBack<T extends THREE.BufferGeometry>(g: T, k: number): T {
  const pos = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    if (x < 0) {
      const t = -x;
      pos.setX(i, x - k * t * t);
      pos.setY(i, pos.getY(i) - 0.18 * k * t * t);
      pos.setZ(i, pos.getZ(i) * (1 - 0.18 * t * t));
    }
  }
  g.computeVertexNormals();
  return g;
}

/**
 * Formes des verres de lunettes de sport, sur un cylindre de rayon 1 centré vers +X
 * (a = angle depuis l'avant, ±1,25 aux tempes ; u = |a| / 1,25). Hauteur de −0,5 à +0,5.
 *  - écran : grand verre d'un seul tenant, sourcil presque droit, encoche du nez étroite ;
 *  - demi-cerclage : bas des verres libre et arrondi sous chaque œil, pont de nez marqué ;
 *  - enveloppant fin : bande plus basse, verres en amande.
 */
const LENS_SHAPES: Record<GlassesModel, { top: (a: number, u: number) => number; bottom: (a: number, u: number) => number }> = {
  shield: {
    top: (_a, u) => 0.5 - 0.06 * u * u,
    bottom: (a, u) => -0.5 + 0.3 * Math.exp(-(a * a) / 0.012) + 0.22 * Math.pow(u, 3),
  },
  halfrim: {
    top: (_a, u) => 0.5 - 0.14 * u * u,
    bottom: (a, u) => -0.5 + 0.48 * Math.exp(-(a * a) / 0.018) + 0.08 * Math.sin(Math.min(1, u * 1.6) * Math.PI) + 0.32 * Math.pow(u, 2.5),
  },
  wrap: {
    top: (_a, u) => 0.5 - 0.18 * u * u,
    bottom: (a, u) => -0.5 + 0.42 * Math.exp(-(a * a) / 0.02) + 0.35 * Math.pow(u, 3),
  },
};

/** Verre : portion de cylindre découpée selon le modèle, bombée verticalement comme un écran. */
function lensGeometry(model: GlassesModel): THREE.BufferGeometry {
  const shape = LENS_SHAPES[model];
  const g = new THREE.CylinderGeometry(1, 1, 1, 48, 6, true, Math.PI / 2 - 1.25, 2.5);
  const pos = g.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const a = Math.atan2(z, x), u = Math.abs(a) / 1.25;
    const top = shape.top(a, u), bottom = shape.bottom(a, u);
    const t = y + 0.5;
    const yy = bottom + (top - bottom) * t;
    // bombé vertical : le milieu du verre avance un peu (verre « torique » des lunettes de sport)
    const bulge = 1 + 0.06 * (1 - (2 * t - 1) * (2 * t - 1));
    pos.setXYZ(i, x * bulge, yy, z * bulge);
  }
  g.computeVertexNormals();
  return g;
}


const G = {
  /** demi-sphère (calotte) pour les casques */
  dome: keep(new THREE.SphereGeometry(1, 22, 10, 0, Math.PI * 2, 0, Math.PI / 2)),
  /** coque de casque CLM à queue courte : axe X, avant en +X, arrière tronqué en −X */
  /** coque de casque CLM : calotte très étirée vers l'arrière (queue courte) */
  ttShell: keep(stretchBack(new THREE.SphereGeometry(1, 44, 20, 0, Math.PI * 2, 0, Math.PI * 0.62), 1.15)),
  ttEdge: keep(stretchBack(new THREE.SphereGeometry(1.015, 44, 2, 0, Math.PI * 2, Math.PI * 0.575, Math.PI * 0.045), 1.15)),
  /** coque de casque route : calotte qui descend sous l'équateur (couvre la nuque et les tempes) */
  helmetShell: keep(new THREE.SphereGeometry(1, 40, 18, 0, Math.PI * 2, 0, Math.PI * 0.6)),
  /** liseré inférieur de la coque */
  helmetEdge: keep(new THREE.SphereGeometry(1.015, 40, 2, 0, Math.PI * 2, Math.PI * 0.555, Math.PI * 0.05)),
  /** coque de casque aéro : même calotte, étirée en douceur vers l'arrière (goutte d'eau courte) */
  aeroShell: keep(stretchBack(new THREE.SphereGeometry(1, 40, 18, 0, Math.PI * 2, 0, Math.PI * 0.6), 0.6)),
  aeroEdge: keep(stretchBack(new THREE.SphereGeometry(1.015, 40, 2, 0, Math.PI * 2, Math.PI * 0.555, Math.PI * 0.05), 0.6)),
  /** molette de serrage */
  dial: keep(new THREE.CylinderGeometry(1, 1, 1, 16)),
  /** verre de lunettes enveloppant (portion de cylindre ouvert, centré vers +X) */
  lensShield: keep(lensGeometry('shield')),
  lensHalfrim: keep(lensGeometry('halfrim')),
  lensWrap: keep(lensGeometry('wrap')),
};

/**
 * Prisme de hauteur 1 (axe Y) dont la section est donnée par des points [x, z] tournant
 * dans le sens direct. Les bouts sont fermés.
 */
function prism(section: Array<[number, number]>): THREE.BufferGeometry {
  const n = section.length;
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  for (let k = 0; k <= n; k++) {
    const [x, z] = section[k % n];
    pos.push(x, 0, z, x, 1, z);
    uv.push(k / n, 0, k / n, 1);
  }
  for (let k = 0; k < n; k++) {
    const a = 2 * k, b = a + 1, c = a + 2, d = a + 3;
    idx.push(a, b, c, b, d, c);
  }
  for (const y of [0, 1]) {
    const base = pos.length / 3;
    pos.push(0, y, 0);
    uv.push(0.5, y);
    for (const [x, z] of section) {
      pos.push(x, y, z);
      uv.push(0.5, y);
    }
    for (let k = 0; k < n; k++) {
      const i = base + 1 + k, j = base + 1 + ((k + 1) % n);
      if (y === 0) idx.push(base, i, j);
      else idx.push(base, j, i);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/**
 * Section de tube « profil tronqué » (Kamm tail), comme sur les cadres aéro modernes :
 * bord d'attaque arrondi vers +X, flancs qui s'affinent, arrière coupé net.
 * Largeur ±1 (en Z), longueur de −1 à +1 (en X).
 */
function kammSection(): Array<[number, number]> {
  const pts: Array<[number, number]> = [[-1, 0], [-1, -0.5]];
  for (let k = 1; k <= 6; k++) {
    const x = -1 + (k / 6) * 1.2;
    pts.push([x, -(0.5 + 0.5 * Math.pow(k / 6, 0.6))]);
  }
  for (let k = 1; k < 16; k++) {
    const a = -Math.PI / 2 + (k / 16) * Math.PI;
    pts.push([0.2 + 0.8 * Math.cos(a), Math.sin(a)]);
  }
  for (let k = 6; k >= 1; k--) {
    const x = -1 + (k / 6) * 1.2;
    pts.push([x, 0.5 + 0.5 * Math.pow(k / 6, 0.6)]);
  }
  pts.push([-1, 0.5]);
  return pts;
}

/**
 * Tube profilé dont la section change le long du tube (ex. tube diagonal qui s'épaissit vers
 * la douille, comme sur les cadres aéro). Section A en bas (y = 0), section B en haut (y = 1) ;
 * r = demi-largeur, d = profondeur relative (1 = rond).
 */
function taperedPrism(rA: number, dA: number, rB: number, dB: number, facet: boolean): THREE.BufferGeometry {
  const base: Array<[number, number]> = facet ? [[1, -1], [1, 1], [-1, 1], [-1, -1]] : kammSection();
  const n = base.length;
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  for (let k = 0; k <= n; k++) {
    const [x, z] = base[k % n];
    pos.push(x * rA * dA, 0, z * rA, x * rB * dB, 1, z * rB);
    uv.push(k / n, 0, k / n, 1);
  }
  for (let k = 0; k < n; k++) {
    const a = 2 * k, b = a + 1, c = a + 2, d = a + 3;
    idx.push(a, b, c, b, d, c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Tube de cadre profilé (section Kamm), base à l'origine, longueur 1 le long de Y. */
let AIRFOIL = keep(prism(kammSection()));
/** Douille de direction conique : plus large en bas (roulement 1"1/2) qu'en haut. */
let HEAD_TUBE = keep(new THREE.CylinderGeometry(0.78, 1, 1, 18).translate(0, 0.5, 0));

/**
 * Deux styles d'avatar :
 *  - « arrondi » : surfaces lisses ;
 *  - « facettes » : formes low-poly nettes (faces planes, tubes de cadre à section carrée),
 *    qui prennent tout leur relief avec un éclairage soigné.
 */
const UNITS = {
  smooth: { cyl: UNIT_CYL, sphere: UNIT_SPHERE, airfoil: AIRFOIL, head: HEAD_TUBE },
  facet: {
    cyl: keep(new THREE.CylinderGeometry(1, 1, 1, 6, 1).translate(0, 0.5, 0)),
    sphere: keep(new THREE.IcosahedronGeometry(1, 1)) as THREE.BufferGeometry,
    airfoil: keep(new THREE.BoxGeometry(2, 1, 2).translate(0, 0.5, 0)) as THREE.BufferGeometry,
    head: keep(new THREE.CylinderGeometry(0.85, 1, 1, 6).translate(0, 0.5, 0)),
  },
};
/** vrai pendant la construction d'un avatar « à facettes » (réduit le nombre de faces) */
let FACET = false;
/** nombre de segments selon le style (finesse en arrondi, sobriété en facettes) */
const seg = (smooth: number, facet: number) => (FACET ? facet : smooth);
/** Supports du décor « HomeRide » posé sur les deux flancs du tube diagonal. */
const DECAL_R = keep(new THREE.PlaneGeometry(1, 1).rotateZ(Math.PI / 2).scale(1.05, 0.62, 1).translate(0.15, 0.52, 1.03));
const DECAL_L = keep(new THREE.PlaneGeometry(1, 1).rotateZ(Math.PI / 2).scale(1.05, 0.62, 1).rotateX(Math.PI).translate(0.15, 0.52, -1.03));

// ---------------------------------------------------------------------------
// Outils de placement.

/** Place une géométrie « le long de Y » entre deux points, avec un rayon (et une épaisseur). */
function place(mesh: THREE.Object3D, a: THREE.Vector3, b: THREE.Vector3, radius: number, depth = 1): void {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length() || 1e-6;
  mesh.position.copy(a);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  // X local = épaisseur dans le plan du vélo, Z local = largeur
  mesh.scale.set(radius * depth, len, radius);
}

/** Ellipsoïde centré en p, de demi-axes (x, y, z). */
function blob(material: THREE.Material, p: THREE.Vector3, x: number, y: number, z: number): THREE.Mesh {
  const m = new THREE.Mesh(UNIT_SPHERE, material);
  m.position.copy(p);
  m.scale.set(x, y, z);
  return m;
}

function box(material: THREE.Material, p: THREE.Vector3, x: number, y: number, z: number): THREE.Mesh {
  const m = new THREE.Mesh(UNIT_BOX, material);
  m.position.copy(p);
  m.scale.set(x, y, z);
  return m;
}

/** Cinématique inverse à deux segments dans le plan X-Y (bend +1 : vers l'avant, −1 : vers l'arrière). */
function solve2(a: THREE.Vector3, b: THREE.Vector3, l1: number, l2: number, bend: number): THREE.Vector3 {
  const dx = b.x - a.x, dy = b.y - a.y;
  let d = Math.hypot(dx, dy);
  d = Math.min(Math.max(d, Math.abs(l1 - l2) + 1e-3), l1 + l2 - 1e-3);
  const ang = Math.acos((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)) * bend;
  const base = Math.atan2(dy, dx);
  return V(a.x + Math.cos(base + ang) * l1, a.y + Math.sin(base + ang) * l1, a.z);
}

/**
 * Position de l'épaule : intersection du cercle de rayon `torso` autour de la hanche et du
 * cercle de rayon `reach` autour des mains (solution du dessus). Si les mains sont trop loin,
 * les bras se tendent et le buste pointe vers elles.
 */
function fitShoulder(hip: THREE.Vector3, grip: THREE.Vector3, torso: number, reach: number): THREE.Vector3 {
  const dx = grip.x - hip.x, dy = grip.y - hip.y;
  const d = Math.hypot(dx, dy) || 1e-6;
  const r = Math.min(Math.max(reach, d - torso + 1e-3), d + torso - 1e-3);
  const a = (torso * torso - r * r + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, torso * torso - a * a));
  return V(hip.x + (a * dx) / d - (h * dy) / d, hip.y + (a * dy) / d + (h * dx) / d);
}

// ---------------------------------------------------------------------------
// Géométrie des cadres (roue arrière en x = 0). Valeurs en mètres pour un cadre « M ».

type Hands = 'hoods' | 'flare' | 'flat' | 'tt';
interface FrameGeo {
  /** rayon de la roue avec le pneu */
  R: number;
  /** demi-épaisseur du pneu */
  tire: number;
  wheelbase: number;
  bb: [number, number];
  seatTop: [number, number];
  headTop: [number, number];
  headBot: [number, number];
  /** rayon des tubes */
  tube: number;
  /** profondeur des tubes (profil aéro > 1) */
  deep: number;
  /** hauteur où les haubans rejoignent le tube de selle (fraction, haubans plongeants) */
  stayAt: number;
  /**
   * silhouette particulière : 'foil' (aéro façon Scott Foil RC), 'rcrg' (gravel façon Van Rysel
   * RCR-G), 'crux' (gravel léger à tubes ronds façon Specialized Crux), 'speedmax' (CLM massif
   * façon Canyon Speedmax / Scott Plasma), 'evo' (route façon Cannondale SuperSix EVO)
   */
  shape?: 'foil' | 'rcrg' | 'crux' | 'speedmax' | 'evo';
  /** angle du buste au-dessus de l'horizontale (degrés) */
  torso: number;
  hands: Hands;
  /** potence : longueur (m) et angle par rapport à l'horizontale (degrés, + = vers le haut) */
  stemLen: number;
  stemAngle: number;
  /** hauteur d'entretoises sous la potence (m) */
  spacer: number;
  /** recul de la selle (m, + = vers l'avant) */
  saddleFwd: number;
  suspension: boolean;
}

const GEO: Record<FrameId, FrameGeo> = {
  // Route « grimpeur » (esprit Scott Addict RC) : tubes fins à profil tronqué, haubans plongeants.
  climb: { R: 0.335, tire: 0.0135, wheelbase: 0.99, bb: [0.41, 0.27], seatTop: [0.27, 0.765], headTop: [0.85, 0.79], headBot: [0.895, 0.635], tube: 0.0155, deep: 1.6, stayAt: 0.6, shape: 'evo', torso: 41, hands: 'hoods', stemLen: 0.11, stemAngle: -8, spacer: 0.02, saddleFwd: 0, suspension: false },
  // Route aéro (esprit Scott Foil) : tubes très profonds, haubans bas, avant plus bas.
  aero: { R: 0.335, tire: 0.0135, wheelbase: 0.99, bb: [0.41, 0.27], seatTop: [0.285, 0.735], headTop: [0.85, 0.8], headBot: [0.899, 0.615], tube: 0.0135, deep: 2.6, stayAt: 0.42, shape: 'foil', torso: 37, hands: 'hoods', stemLen: 0.115, stemAngle: -10, spacer: 0.01, saddleFwd: 0.005, suspension: false },
  // Gravel (esprit Scott Addict Gravel) : pneus larges, cintre évasé, avant plus haut.
  gravel: { R: 0.35, tire: 0.02, wheelbase: 1.03, bb: [0.43, 0.28], seatTop: [0.31, 0.73], headTop: [0.882, 0.81], headBot: [0.922, 0.655], tube: 0.0155, deep: 1.1, stayAt: 0.93, shape: 'crux', torso: 45, hands: 'flare', stemLen: 0.095, stemAngle: -8, spacer: 0.012, saddleFwd: 0, suspension: false },
  // Contre-la-montre (esprit Scott Plasma) : avant massif et intégré, prolongateurs.
  tt: { R: 0.335, tire: 0.0125, wheelbase: 1.0, bb: [0.42, 0.27], seatTop: [0.31, 0.74], headTop: [0.86, 0.71], headBot: [0.89, 0.6], tube: 0.013, deep: 3.0, stayAt: 0.42, shape: 'speedmax', torso: 13, hands: 'tt', stemLen: 0.1, stemAngle: 0, spacer: 0, saddleFwd: 0.035, suspension: false },
  // VTT tout-suspendu 29" (esprit Scott Spark) : direction très couchée (65,5°), fourche longue,
  // tube horizontal plongeant, potence courte, cintre large relevé, amortisseur sous le tube horizontal.
  mtb: { R: 0.37, tire: 0.029, wheelbase: 1.18, bb: [0.44, 0.34], seatTop: [0.33, 0.75], headTop: [0.954, 0.97], headBot: [1.0, 0.87], tube: 0.021, deep: 1.35, stayAt: 0.74, torso: 50, hands: 'flat', stemLen: 0.05, stemAngle: 0, spacer: 0.02, saddleFwd: 0, suspension: true },
};

// ---------------------------------------------------------------------------
// Textures du maillot.

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return [c, c.getContext('2d')!];
}

function toTexture(c: HTMLCanvasElement): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/**
 * Texture du buste. Repère : x = tour du corps (0 = côté droit, 64 = poitrine,
 * 128 = côté gauche, 192 = dos), y = hauteur (0 = col, 256 = bas du maillot).
 */
function jerseyTexture(look: RiderLook): THREE.CanvasTexture {
  const [c, g] = canvas(256, 256);
  const c1 = look.jerseyColor, c2 = look.jerseyColor2, c3 = look.jerseyColor3;
  g.fillStyle = c1;
  g.fillRect(0, 0, 256, 256);
  switch (look.pattern) {
    case 'hoops':
      g.fillStyle = c2;
      for (let y = 40; y < 240; y += 44) g.fillRect(0, y, 256, 20);
      break;
    case 'diagonal':
      g.strokeStyle = c2;
      g.lineWidth = 46;
      g.beginPath();
      g.moveTo(132, 10); g.lineTo(-8, 250); // écharpe sur la poitrine
      g.moveTo(264, 10); g.lineTo(124, 250); // et dans le dos
      g.stroke();
      g.strokeStyle = c3;
      g.lineWidth = 5;
      for (const dx of [-25, 25]) {
        g.beginPath();
        g.moveTo(132 + dx, 10); g.lineTo(-8 + dx, 250);
        g.moveTo(264 + dx, 10); g.lineTo(124 + dx, 250);
        g.stroke();
      }
      break;
    case 'chest':
      g.fillStyle = c2;
      g.fillRect(0, 74, 256, 46);
      g.fillStyle = c3;
      g.fillRect(0, 70, 256, 5);
      g.fillRect(0, 120, 256, 5);
      break;
    case 'shoulders':
      g.fillStyle = c2;
      g.fillRect(0, 0, 256, 70);
      g.fillStyle = c3;
      g.fillRect(0, 68, 256, 6);
      // panneaux latéraux
      g.fillStyle = c2;
      g.fillRect(0, 74, 12, 182);
      g.fillRect(116, 74, 24, 182);
      g.fillRect(244, 74, 12, 182);
      break;
    case 'checker': {
      g.fillStyle = c2;
      const n = 32;
      for (let y = 0; y < 256; y += n) for (let x = 0; x < 256; x += n) if (((x + y) / n) % 2 === 0) g.fillRect(x, y, n, n);
      break;
    }
    case 'polka':
      g.fillStyle = c2;
      for (let y = 14, row = 0; y < 256; y += 30, row++) {
        for (let x = row % 2 ? 16 : 0; x < 270; x += 32) {
          g.beginPath();
          g.arc(x, y, 9, 0, Math.PI * 2);
          g.fill();
        }
      }
      break;
    case 'band':
      // haut du maillot en couleur 1, bas en couleur 2, liseré de couleur 3 (maillots « deux tons »)
      g.fillStyle = c2;
      g.fillRect(0, 150, 256, 106);
      g.fillStyle = c3;
      g.fillRect(0, 144, 256, 8);
      break;
    case 'split':
      // coupe en biais : épaule gauche en couleur 1, flanc droit en couleur 2, liseré de couleur 3
      for (const off of [0, 128]) {
        g.fillStyle = c2;
        g.beginPath();
        g.moveTo(off + 128, 20); g.lineTo(off + 128, 256); g.lineTo(off - 10, 256);
        g.closePath();
        g.fill();
        g.strokeStyle = c3;
        g.lineWidth = 6;
        g.beginPath();
        g.moveTo(off + 128, 20); g.lineTo(off - 10, 256);
        g.stroke();
      }
      break;
    case 'gradient': {
      const grad = g.createLinearGradient(0, 0, 0, 256);
      grad.addColorStop(0, c2);
      grad.addColorStop(0.75, c1);
      g.fillStyle = grad;
      g.fillRect(0, 0, 256, 256);
      break;
    }
    case 'solid':
    default:
      // coutures latérales
      g.fillStyle = c3;
      g.fillRect(0, 0, 3, 256);
      g.fillRect(126, 0, 4, 256);
      g.fillRect(253, 0, 3, 256);
      break;
  }
  // col et bas du maillot
  g.fillStyle = c3;
  g.fillRect(0, 0, 256, 10);
  g.fillRect(0, 244, 256, 12);
  // fermeture éclair sur la poitrine
  g.fillStyle = 'rgba(0,0,0,0.35)';
  g.fillRect(63, 0, 2, 256);
  return toTexture(c);
}

/** Inscription « HomeRide » du tube diagonal (fond transparent). */
function wordmarkTexture(color: string): THREE.CanvasTexture {
  const [c, g] = canvas(512, 128);
  g.fillStyle = color;
  g.font = 'italic 800 78px system-ui, "Segoe UI", sans-serif';
  g.textBaseline = 'middle';
  g.textAlign = 'center';
  g.fillText('HomeRide', 256, 66);
  // petit trait de soulignement dynamique
  g.fillRect(70, 108, 372, 6);
  return toTexture(c);
}

/** Texture d'une manche : couleur de base et, si demandé, bord-côte de couleur 3. */
function sleeveTexture(base: string, cuff: string | null, hoop: string | null): THREE.CanvasTexture {
  const [c, g] = canvas(32, 64);
  g.fillStyle = base;
  g.fillRect(0, 0, 32, 64);
  if (hoop) {
    g.fillStyle = hoop;
    g.fillRect(0, 22, 32, 10);
  }
  if (cuff) {
    // v = 1 (haut de l'image) = extrémité de la manche
    g.fillStyle = cuff;
    g.fillRect(0, 0, 32, 9);
  }
  return toTexture(c);
}

// ---------------------------------------------------------------------------
// Membres souples : une seule surface continue de la hanche à la cheville (ou de l'épaule
// à la main), qui se plie en douceur au genou / au coude. Plus d'articulations « en boule ».

const Z_AXIS = new THREE.Vector3(0, 0, 1);

/** Chemin hanche → genou → cheville, arrondi autour de l'articulation. */
class LimbPath {
  private a = new THREE.Vector3();
  private b = new THREE.Vector3();
  private c = new THREE.Vector3();
  l1 = 1;
  l2 = 1;
  private blend = 0.05;
  private p0 = new THREE.Vector3();
  private p2 = new THREE.Vector3();
  private tmp = new THREE.Vector3();

  /**
   * blendR : rayon approximatif du membre à l'articulation. L'arrondi doit être plus large que
   * l'épaisseur du membre, sinon l'intérieur du pli s'écrase en angle (genou, coude « cassés »).
   */
  set(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, blendR = 0.035): this {
    this.a.copy(a);
    this.b.copy(b);
    this.c.copy(c);
    this.l1 = a.distanceTo(b) || 1e-4;
    this.l2 = b.distanceTo(c) || 1e-4;
    // plus le pli est fermé, plus l'arrondi doit être large
    const bend = 1 - new THREE.Vector3().subVectors(a, b).normalize().dot(new THREE.Vector3().subVectors(c, b).normalize()) * -1;
    this.blend = Math.min(0.4 * Math.min(this.l1, this.l2), blendR * (1.2 + 1.3 * Math.min(1, bend)));
    this.p0.copy(b).lerp(a, this.blend / this.l1);
    this.p2.copy(b).lerp(c, this.blend / this.l2);
    return this;
  }

  get length(): number {
    return this.l1 + this.l2;
  }

  /** demi-longueur de l'arrondi de l'articulation (m) */
  get joint(): number {
    return this.blend;
  }

  /** Point à la distance d le long du membre. */
  point(d: number, out: THREE.Vector3): THREE.Vector3 {
    const w = this.blend;
    if (d < this.l1 - w) return out.copy(this.a).lerp(this.b, Math.max(0, d) / this.l1);
    if (d > this.l1 + w) return out.copy(this.b).lerp(this.c, Math.min(this.l2, d - this.l1) / this.l2);
    const t = (d - (this.l1 - w)) / (2 * w), u = 1 - t;
    return out.set(0, 0, 0).addScaledVector(this.p0, u * u).addScaledVector(this.b, 2 * u * t).addScaledVector(this.p2, t * t);
  }

  /** Centre et direction « avant » (perpendiculaire au membre, dans le plan du vélo). */
  frame(d: number, center: THREE.Vector3, front: THREE.Vector3): void {
    this.point(d, center);
    const e = 0.004;
    this.point(d + e, this.tmp).sub(this.point(d - e, front));
    const t = this.tmp.normalize();
    front.set(-t.y, t.x, 0).normalize();
  }
}

/** Surface tubulaire dont les anneaux sont recalculés à chaque image. */
class FlexTube {
  /** table de répartition des anneaux (partagée, recalculée à chaque mise à jour) */
  private static cum = new Float64Array(49);
  readonly mesh: THREE.Mesh;
  private pos: THREE.BufferAttribute;
  private c = new THREE.Vector3();
  private f = new THREE.Vector3();

  constructor(material: THREE.Material, private rings: number, private segs = 14) {
    const n = (rings + 1) * (segs + 1);
    const g = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(new Float32Array(n * 3), 3);
    this.pos.setUsage(THREE.DynamicDrawUsage);
    const uv = new Float32Array(n * 2);
    const idx: number[] = [];
    for (let i = 0; i <= rings; i++) {
      for (let j = 0; j <= segs; j++) {
        const k = i * (segs + 1) + j;
        uv[2 * k] = j / segs;
        uv[2 * k + 1] = i / rings;
      }
    }
    for (let i = 0; i < rings; i++) {
      for (let j = 0; j < segs; j++) {
        const a = i * (segs + 1) + j, b = a + segs + 1;
        idx.push(a, a + 1, b, b, a + 1, b + 1);
      }
    }
    g.setAttribute('position', this.pos);
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(idx);
    this.mesh = new THREE.Mesh(g, material);
    this.mesh.frustumCulled = false;
  }

  /**
   * Recalcule la surface entre les distances d0 et d1 du chemin.
   * radius(d) : rayon ; shift(d) : décalage vers l'avant (+) ou l'arrière (−), pour la rotule ou le mollet.
   */
  update(path: LimbPath, d0: number, d1: number, radius: (d: number) => number, shift: (d: number) => number, scale = 1): void {
    const arr = this.pos.array as Float32Array;
    // Anneaux resserrés autour de l'articulation (densité ×3,5 dans le pli) : la courbure du
    // genou ou du coude est décrite finement, même en style facetté.
    const N = 48, cum = FlexTube.cum;
    const jc = path.l1, jw = Math.max(0.02, path.joint * 1.4);
    cum[0] = 0;
    for (let k = 1; k <= N; k++) {
      const d = d0 + ((d1 - d0) * (k - 0.5)) / N;
      cum[k] = cum[k - 1] + 1 + 2.5 * Math.exp(-((d - jc) * (d - jc)) / (jw * jw));
    }
    let k = 0;
    for (let i = 0; i <= this.rings; i++) {
      const target = (cum[N] * i) / this.rings;
      while (k < N - 1 && cum[k + 1] < target) k++;
      const f = (target - cum[k]) / Math.max(1e-9, cum[k + 1] - cum[k]);
      const d = d0 + ((d1 - d0) * (k + Math.min(1, Math.max(0, f)))) / N;
      path.frame(d, this.c, this.f);
      const r = radius(d) * scale;
      const sh = shift(d);
      for (let j = 0; j <= this.segs; j++) {
        const phi = (j / this.segs) * Math.PI * 2;
        const cf = sh + r * Math.cos(phi), cz = r * Math.sin(phi);
        const k = 3 * (i * (this.segs + 1) + j);
        arr[k] = this.c.x + this.f.x * cf + Z_AXIS.x * cz;
        arr[k + 1] = this.c.y + this.f.y * cf + Z_AXIS.y * cz;
        arr[k + 2] = this.c.z + this.f.z * cf + Z_AXIS.z * cz;
      }
    }
    this.pos.needsUpdate = true;
    this.mesh.geometry.computeVertexNormals();
  }
}

const bump = (x: number, at: number, width: number) => Math.exp(-((x - at) * (x - at)) / (width * width));

// ---------------------------------------------------------------------------
// Cheveux et barbe : calottes qui épousent la tête (coordonnées d'une sphère unité,
// mise ensuite à l'échelle de la tête). θ = angle depuis le sommet, φ = 0 vers l'avant.

/** Portion de sphère entre φ0 et φ1, et pour chaque φ entre θa(φ) et θb(φ), de rayon r(θ, φ). */
function shellPatch(
  phi0: number, phi1: number,
  thA: (phi: number) => number, thB: (phi: number) => number,
  r: (theta: number, phi: number) => number,
  nPhi = 48, nTheta = 18,
): THREE.BufferGeometry {
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  for (let j = 0; j <= nPhi; j++) {
    const phi = phi0 + ((phi1 - phi0) * j) / nPhi;
    const a = thA(phi), b = thB(phi);
    for (let i = 0; i <= nTheta; i++) {
      const th = a + ((b - a) * i) / nTheta;
      const rr = r(th, phi);
      pos.push(rr * Math.sin(th) * Math.cos(phi), rr * Math.cos(th), rr * Math.sin(th) * Math.sin(phi));
      uv.push(j / nPhi, 1 - i / nTheta);
    }
  }
  for (let j = 0; j < nPhi; j++) {
    for (let i = 0; i < nTheta; i++) {
      const a = j * (nTheta + 1) + i, b = a + nTheta + 1;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Ligne des cheveux : haute sur le front, au-dessus des oreilles, basse sur la nuque. */
function hairline(phi: number, long: boolean): number {
  const c = Math.cos(phi);
  const front = Math.max(0, c), back = Math.max(0, -c);
  const sideburn = 0.07 * Math.PI * bump(Math.abs(phi), 1.05, 0.22);
  return 0.5 * Math.PI - 0.17 * Math.PI * Math.pow(front, 0.7) + (long ? 0.42 : 0.24) * Math.PI * Math.pow(back, 1.3) + sideburn;
}

function hairGeometry(style: 'short' | 'long' | 'ponytail'): THREE.BufferGeometry {
  const long = style === 'long';
  return shellPatch(-Math.PI, Math.PI, () => 0, (phi) => hairline(phi, long), (th, phi) => {
    const back = Math.max(0, -Math.cos(phi));
    // volume un peu plus marqué à l'arrière ; cheveux longs : ils s'écartent et tombent sur la nuque
    return 1.04 + 0.02 * back + (long ? 0.55 * back * Math.max(0, th - 0.62 * Math.PI) : 0);
  }, seg(64, 22), seg(20, 7));
}

/** Barbe : des favoris jusqu'au menton ; plus épaisse vers le bas pour une barbe fournie. */
function beardGeometry(full: boolean): THREE.BufferGeometry {
  const pm = 1.72;
  const top = (phi: number) => 0.5 * Math.PI + 0.135 * Math.PI * Math.pow(Math.cos((phi / pm) * Math.PI / 2), 2);
  const bottom = (phi: number) => 0.7 * Math.PI + 0.19 * Math.PI * Math.pow(Math.max(0, Math.cos(phi)), 1.2);
  return shellPatch(-pm, pm, top, bottom, (th, phi) => {
    const k = (th - top(phi)) / Math.max(0.01, bottom(phi) - top(phi));
    return full ? 1.025 + 0.075 * Math.pow(k, 0.8) * Math.max(0.3, Math.cos(phi)) : 1.012;
  }, seg(40, 14), seg(12, 5));
}

/** Petit générateur pseudo-aléatoire stable (mêmes mèches à chaque redessin). */
function seeded(seed: number): () => number {
  let x = seed;
  return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296);
}

/** Texture de cheveux : mèches claires et sombres, bord inférieur irrégulier (découpé en transparence). */
function hairTexture(color: string): THREE.CanvasTexture {
  const [c, g] = canvas(256, 128);
  const base = new THREE.Color(color);
  g.fillStyle = color;
  g.fillRect(0, 0, 256, 128);
  const rnd = seeded(7);
  for (let k = 0; k < 520; k++) {
    const x = rnd() * 256, l = 30 + rnd() * 90;
    const shade = base.clone().offsetHSL(0, 0, (rnd() - 0.5) * 0.18);
    g.strokeStyle = `#${shade.getHexString()}`;
    g.globalAlpha = 0.55;
    g.lineWidth = 1 + rnd() * 1.5;
    g.beginPath();
    g.moveTo(x, 128 - rnd() * 20);
    g.quadraticCurveTo(x + (rnd() - 0.5) * 10, 128 - l / 2, x + (rnd() - 0.5) * 6, 128 - l);
    g.stroke();
  }
  g.globalAlpha = 1;
  // bord (v proche de 0 = bas de l'image) : pointes irrégulières
  g.globalCompositeOperation = 'destination-out';
  for (let x = 0; x < 256; x += 3) {
    const h = 2 + rnd() * 9;
    g.fillRect(x, 128 - h, 3, h);
  }
  g.globalCompositeOperation = 'source-over';
  const t = toTexture(c);
  t.wrapS = THREE.RepeatWrapping;
  return t;
}

/** Barbe de 3 jours : poils courts piquetés, plus denses vers le menton, fondus vers les joues. */
function stubbleTexture(color: string): THREE.CanvasTexture {
  const [c, g] = canvas(256, 128);
  const rnd = seeded(11);
  g.fillStyle = color;
  for (let k = 0; k < 5200; k++) {
    const x = rnd() * 256, y = rnd() * 128;
    // haut de l'image = haut de la barbe (joues) : moins dense
    if (rnd() > Math.min(1, 0.25 + (y / 128) * 1.1)) continue;
    g.globalAlpha = 0.35 + rnd() * 0.45;
    g.fillRect(x, y, 1.3, 1.3);
  }
  g.globalAlpha = 1;
  return toTexture(c);
}

/** Tube effilé le long d'une courbe (queue-de-cheval, moustache). */
function taperTube(curve: THREE.Curve<THREE.Vector3>, r0: number, r1: number, rings = 20, segs = 10): THREE.BufferGeometry {
  const g = new THREE.TubeGeometry(curve, rings, 1, seg(segs, 5), false);
  const pos = g.attributes.position as THREE.BufferAttribute;
  const sg = seg(segs, 5);
  for (let i = 0; i <= rings; i++) {
    const t = i / rings;
    const c = curve.getPointAt(t);
    const r = r0 + (r1 - r0) * t;
    for (let j = 0; j <= sg; j++) {
      const k = i * (sg + 1) + j;
      const v = new THREE.Vector3(pos.getX(k), pos.getY(k), pos.getZ(k)).sub(c);
      pos.setXYZ(k, c.x + v.x * r, c.y + v.y * r, c.z + v.z * r);
    }
  }
  g.computeVertexNormals();
  return g;
}

/**
 * Fusionne les maillages fixes enfants directs d'un groupe, par matériau.
 * Les groupes (roues, pédalier, chaussures…) et les objets à garder à part sont laissés tels quels.
 */
function mergeStatic(group: THREE.Object3D, keepApart: Set<THREE.Object3D>): void {
  const byMat = new Map<THREE.Material, THREE.Mesh[]>();
  for (const o of group.children) {
    if (!(o instanceof THREE.Mesh) || o instanceof THREE.InstancedMesh || keepApart.has(o)) continue;
    const m = o.material as THREE.Material;
    if (Array.isArray(o.material)) continue;
    if (!byMat.has(m)) byMat.set(m, []);
    byMat.get(m)!.push(o);
  }
  for (const [mat, meshes] of byMat) {
    if (meshes.length < 2) continue;
    const geos: THREE.BufferGeometry[] = [];
    for (const mesh of meshes) {
      mesh.updateMatrix();
      let g = mesh.geometry.clone();
      if (g.index) g = g.toNonIndexed();
      if (!g.attributes.normal) g.computeVertexNormals();
      if (!g.attributes.uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
      for (const name of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(name)) g.deleteAttribute(name);
      g.applyMatrix4(mesh.matrix);
      geos.push(g);
    }
    const merged = mergeGeometries(geos, false);
    geos.forEach((g) => g.dispose());
    if (!merged) continue;
    for (const mesh of meshes) {
      group.remove(mesh);
      if (!SHARED.has(mesh.geometry)) mesh.geometry.dispose();
    }
    group.add(new THREE.Mesh(merged, mat));
  }
}

/**
 * Trois bâtons profilés d'une roue « trois bâtons » (plan XY, axe de roue selon z) : chaque pale
 * part du moyeu (large) et s'affine jusqu'à la jante.
 */
export function triSpokeBlades(rimIn: number, mat: THREE.Material): THREE.Group {
  const g = new THREE.Group();
  const shape = new THREE.Shape([
    new THREE.Vector2(0.02, -0.03), new THREE.Vector2(rimIn + 0.004, -0.019),
    new THREE.Vector2(rimIn + 0.004, 0.019), new THREE.Vector2(0.02, 0.03),
  ]);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.008, bevelEnabled: true, bevelThickness: 0.006, bevelSize: 0.005, bevelOffset: -0.005, bevelSegments: 3,
  });
  geo.translate(0, 0, -0.004);
  for (let k = 0; k < 3; k++) {
    const blade = new THREE.Mesh(geo, mat);
    blade.rotation.z = Math.PI / 2 + (k * Math.PI * 2) / 3;
    g.add(blade);
  }
  return g;
}

// ---------------------------------------------------------------------------
// Selle et cintre relevés sur la photo de profil du vélo de route (en mètres) :
// selle par rapport à son point de serrage, cintre et cocotte par rapport au haut du cintre.

/** profil de la selle (bec vers l'avant, +x) */
const SADDLE_PROFILE: Array<[number, number]> = [[-0.148, 0.048], [-0.008, 0.047], [0.089, 0.040], [0.124, 0.029], [0.116, 0.023], [0.035, 0.003], [-0.008, 0.005], [-0.061, -0.003], [-0.105, 0.016], [-0.137, 0.035]];
/** cocotte (corps et levier) vue de côté */
const HOOD_PROFILE: Array<[number, number]> = [[0.105, 0.008], [0.137, 0.027], [0.169, 0.039], [0.193, 0.027], [0.185, 0.005], [0.169, -0.018], [0.174, -0.079], [0.169, -0.139], [0.153, -0.124], [0.142, -0.063], [0.121, -0.018]];
/** axe du cintre : du haut (côté potence) jusqu'au bout du bas de cintre */
const DROP_PATH: Array<[number, number]> = [[0.024, -0.002], [0.064, -0.005], [0.093, -0.021], [0.103, -0.063], [0.084, -0.101], [0.024, -0.124], [-0.055, -0.130]];

/** Pièce plate extrudée en z, centrée sur zc. */
function extrudeFlat(profile: Array<[number, number]>, width: number, bevel: number): THREE.ExtrudeGeometry {
  const g = new THREE.ExtrudeGeometry(new THREE.Shape(profile.map(([x, y]) => new THREE.Vector2(x, y))), {
    depth: Math.max(0.001, width - 2 * bevel), bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel * 0.8,
    bevelOffset: -bevel * 0.8, bevelSegments: 2, curveSegments: 4,
  });
  g.translate(0, 0, -(width - 2 * bevel) / 2);
  return g;
}

/** Selle : profil relevé, large à l'arrière (14 cm) et fine au bec (3 cm). */
function saddleGeometry(): THREE.BufferGeometry {
  const g = extrudeFlat(SADDLE_PROFILE, 0.14, 0.012);
  const pos = g.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    // demi-largeur selon la position : 7 cm à l'arrière, 1,5 cm au bec
    const t = Math.min(1, Math.max(0, (x + 0.07) / 0.17));
    const hw = 0.07 - 0.055 * t * t;
    pos.setZ(i, (pos.getZ(i) / 0.07) * hw);
  }
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------------------
// Cadre « relevé sur photo » : contours de profil extrudés avec des bords arrondis.

type UVMap = (x: number, y: number) => THREE.Vector2;

function extrudeOutline(pts: THREE.Vector3[], hole: THREE.Vector3[] | null, width: number, bevel: number, uv?: UVMap): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape(pts.map((p) => new THREE.Vector2(p.x, p.y)));
  if (hole) shape.holes.push(new THREE.Path(hole.map((p) => new THREE.Vector2(p.x, p.y))));
  // coordonnées de texture : chaque point du cadre reçoit le pixel correspondant de la photo
  // de profil (projection de côté), flancs, biseaux et tranches compris
  const at = (v: number[], i: number) => uv!(v[i * 3], v[i * 3 + 1]);
  const UVGenerator = uv ? {
    generateTopUV: (_g: THREE.ExtrudeGeometry, v: number[], a: number, b: number, c: number) => [at(v, a), at(v, b), at(v, c)],
    generateSideWallUV: (_g: THREE.ExtrudeGeometry, v: number[], a: number, b: number, c: number, d: number) => [at(v, a), at(v, b), at(v, c), at(v, d)],
  } : undefined;
  const g = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.001, width - 2 * bevel), bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel * 0.9,
    // le biseau ne doit pas élargir la silhouette : on le prend vers l'intérieur du contour
    bevelOffset: -bevel * 0.9, bevelSegments: 3, curveSegments: 4, UVGenerator,
  });
  g.translate(0, 0, -(width - 2 * bevel) / 2);
  g.computeVertexNormals();
  return g;
}

/** Photos de profil déjà chargées (partagées entre tous les vélos ; null = introuvable). */
const photoCache = new Map<string, THREE.Texture | null>();
/** textures partagées : jamais libérées avec un modèle */
const KEEP_TEX = new Set<THREE.Texture>();

/**
 * Peinture du cadre dessinée par le code, dans le repère de la photo de profil : couleur du
 * cadre, léger dégradé de volume et grande inscription « HOMERIDE » le long du tube diagonal
 * (comme le nom de marque sur les vrais cadres). Sert hors photo (site en ligne, coloris choisi).
 */
function paintedSkin(ol: FrameOutline, look: RiderLook): THREE.CanvasTexture {
  const [W, H] = ol.size;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d')!;
  g.fillStyle = look.frameColor;
  g.fillRect(0, 0, W, H);
  // reflet doux en haut du cadre, ombre vers le bas : donne du volume aux aplats
  const grad = g.createLinearGradient(0, ol.headTop[1], 0, ol.bb[1] + 40);
  grad.addColorStop(0, 'rgba(255,255,255,0.16)');
  grad.addColorStop(0.55, 'rgba(255,255,255,0)');
  grad.addColorStop(1, 'rgba(0,0,0,0.18)');
  g.fillStyle = grad;
  g.fillRect(0, 0, W, H);
  // inscription le long du tube diagonal, du boîtier vers la douille
  const [bx, by] = ol.bb, [hx, hy] = ol.headBot;
  const ang = Math.atan2(hy - by, hx - bx);
  const len = Math.hypot(hx - bx, hy - by);
  const fs = Math.round(0.034 / ol.ky);
  g.save();
  g.translate(bx + (hx - bx) * 0.52, by + (hy - by) * 0.52);
  g.rotate(ang);
  g.font = `italic 800 ${fs}px "Segoe UI", system-ui, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = look.frameColor2;
  g.fillText('HOMERIDE', 0, 0, len * 0.62);
  g.restore();
  // bandeau de couleur 2 en haut du tube de selle
  g.fillStyle = look.frameColor2;
  g.fillRect(ol.seatTop[0] - 40, ol.seatTop[1] - 10, 80, 0.025 / ol.ky);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** Matériau de peau du cadre : photo de profil (finition « photo », en local) ou peinture dessinée. */
function frameSkin(ol: FrameOutline, look: RiderLook): THREE.MeshStandardMaterial {
  const painted = paintedSkin(ol, look);
  const m = new THREE.MeshStandardMaterial({ map: painted, roughness: look.finish === 'matte' ? 0.72 : 0.34, metalness: 0.05 });
  if (look.finish !== 'photo') return m;
  // les photos sont dans le dossier image/ du projet (non publié) : absentes du site en ligne,
  // la peinture dessinée reste alors en place
  const url = '/' + encodeURI(ol.photo);
  const cached = photoCache.get(url);
  const use = (tex: THREE.Texture) => { m.map = tex; m.roughness = 0.4; m.needsUpdate = true; painted.dispose(); };
  if (cached) use(cached);
  else if (cached === undefined) {
    new THREE.TextureLoader().load(url, (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 8;
      KEEP_TEX.add(tex);
      photoCache.set(url, tex);
      use(tex);
    }, undefined, () => photoCache.set(url, null));
  }
  return m;
}

/**
 * Décale en z une pièce latérale (haubans, bases) : écartée de zFar au niveau de la roue,
 * elle se resserre jusqu'à zNear au point de jonction avec le cadre (x de xFar à xNear).
 */
function converge(g: THREE.BufferGeometry, xFar: number, xNear: number, zFar: number, zNear: number): THREE.BufferGeometry {
  const pos = g.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const t = Math.min(1, Math.max(0, (pos.getX(i) - xFar) / (xNear - xFar)));
    pos.setZ(i, pos.getZ(i) + zFar + (zNear - zFar) * t);
  }
  g.computeVertexNormals();
  return g;
}

function buildOutlineFrame(
  bike: THREE.Group, ol: FrameOutline, P: (q: Pt) => THREE.Vector3, R: number,
  skin: THREE.Material, mFork: THREE.Material | null, mSolid: THREE.Material, headBot: THREE.Vector3,
): void {
  const pts = (a: Pt[]) => a.map(P);
  // passage mètres → coordonnées de texture dans la photo (même repère que le relevé)
  const uv: UVMap = (x, y) => new THREE.Vector2(
    (ol.rear[0] + x / ol.kx) / ol.size[0],
    1 - (ol.rear[1] - (y - R) / ol.ky) / ol.size[1],
  );
  const fork = mFork ?? skin;
  // triangle avant d'un seul tenant (tubes fondus les uns dans les autres, comme le carbone moulé)
  bike.add(new THREE.Mesh(extrudeOutline(pts(ol.front3), pts(ol.hole), 0.042, 0.015, uv), skin));
  const rearX = 0, bbX = P(ol.bb).x;
  for (const side of [-1, 1]) {
    // haubans : de la patte (écartés) vers le tube de selle (resserrés)
    const ss = pts(ol.seatstay);
    const ssJoin = Math.max(...ss.map((p) => p.x));
    bike.add(new THREE.Mesh(converge(extrudeOutline(ss, null, 0.016, 0.006, uv), rearX, ssJoin, side * 0.064, side * 0.024), skin));
    // bases : de la patte vers le boîtier de pédalier
    bike.add(new THREE.Mesh(converge(extrudeOutline(pts(ol.chainstay), null, 0.02, 0.008, uv), rearX, bbX, side * 0.064, side * 0.034), skin));
    // fourreaux de fourche : écartés à l'axe, resserrés sous la douille
    const fk = pts(ol.fork);
    const top = Math.min(...fk.map((p) => p.x)), axle = Math.max(...fk.map((p) => p.x));
    bike.add(new THREE.Mesh(converge(extrudeOutline(fk, null, 0.02, 0.008, uv), axle, top, side * 0.055, side * 0.03), fork));
  }
  // té de fourche (relie les deux fourreaux sous la douille) et boîtier de pédalier
  bike.add(blob(mFork ?? mSolid, headBot.clone().add(new THREE.Vector3(0.005, -0.012, 0)), 0.03, 0.022, 0.05));
  bike.add(blob(mSolid, P(ol.bb), 0.032, 0.032, 0.045));
}

// ---------------------------------------------------------------------------

/** Points clés d'un avatar (repère du groupe body : x vers l'avant, y vers le haut). */
export interface RiderPose {
  hip: THREE.Vector3;
  shoulder: THREE.Vector3;
  head: THREE.Vector3;
  headR: number;
  /** milieu des deux mains (z = 0) */
  hand: THREE.Vector3;
  /** boîtier de pédalier */
  bb: THREE.Vector3;
  /** rayon des roues, empattement */
  R: number;
  wheelbase: number;
  thigh: number;
  shin: number;
  /** échelle de taille et de corpulence */
  s: number;
  limb: number;
}

export { CRANK };

export class RiderModel {
  readonly root = new THREE.Group();
  /** groupe incliné selon la pente (le vélo suit la route) */
  readonly body = new THREE.Group();
  /** objets cachés en vue « cockpit » (tête, casque, lunettes) */
  readonly headParts: THREE.Object3D[] = [];
  /** position des yeux et de la poitrine (repère du groupe body), pour les caméras */
  readonly eye = new THREE.Vector3();
  readonly chest = new THREE.Vector3();
  crankAngle = 0;
  /** points clés du cycliste et du vélo (repère du groupe body) */
  pose!: RiderPose;

  private wheels: THREE.Group[] = [];
  private crank = new THREE.Group();
  private legs: Array<{ side: number; path: LimbPath; skin: FlexTube; shorts: FlexTube; sock: FlexTube; overshoe: FlexTube | null; ankle: THREE.Mesh; foot: THREE.Group }> = [];
  /** début de la chaussette, en fraction du tibia */
  private sockFrom = 0.45;
  private hip: THREE.Vector3;
  private bb: THREE.Vector3;
  private thighLen: number;
  private shinLen: number;
  private s: number;
  private limbR: number;
  private shadow: THREE.Mesh;

  /** cycliste debout à côté de son vélo (mode configuration de l'accueil) */
  private standing = false;

  /**
   * opts.standing : cycliste seul, debout à gauche du vélo (côté opposé à la transmission), la main
   * gauche posée sur la selle ; holdZ = écart (m) entre le cycliste et l'axe du vélo.
   */
  constructor(look: RiderLook, opts: { trainer?: boolean; bikeOnly?: boolean; standing?: { holdZ: number }; noBike?: boolean } = {}) {
    // Le vélo est toujours modélisé en style arrondi ; le cycliste suit le style choisi.
    const facetRider = look.style === 'facet';
    const useUnits = (facet: boolean) => {
      FACET = facet;
      const U = facet ? UNITS.facet : UNITS.smooth;
      UNIT_CYL = U.cyl;
      UNIT_SPHERE = U.sphere;
      AIRFOIL = U.airfoil;
      HEAD_TUBE = U.head;
    };
    useUnits(false);
    const s = (this.s = look.heightCm / 178);
    // Corpulence : 0 pour un IMC de 22, positif au-dessus, négatif en dessous.
    const bmi = look.weightKg / Math.pow(look.heightCm / 100, 2);
    const build = Math.min(1.4, Math.max(-0.6, (bmi - 22) / 5));
    const wm = 1 + 0.13 * build;
    this.limbR = wm;
    this.thighLen = 0.44 * s;
    this.shinLen = 0.43 * s;
    const geo = GEO[look.frame] ?? GEO.climb;
    this.root.add(this.body);

    // ----- Matériaux
    const own: THREE.Material[] = [];
    // Matériaux physiques (PBR) : mats (tissu, peau, caoutchouc) ou brillants (vernis, métal).
    const lam = (color: THREE.ColorRepresentation, extra: THREE.MeshStandardMaterialParameters = {}) => {
      const m = new THREE.MeshStandardMaterial({ color, roughness: 0.82, metalness: 0, flatShading: FACET, ...extra });
      own.push(m);
      return m;
    };
    /** brillant : plus la brillance est forte, plus la surface est lisse ; un reflet clair = métal */
    const shiny = (color: THREE.ColorRepresentation, shininess = 60, specular: THREE.ColorRepresentation = '#555555') => {
      const metal = new THREE.Color(specular).getHSL({ h: 0, s: 0, l: 0 }).l > 0.7;
      const m = new THREE.MeshStandardMaterial({
        color, flatShading: FACET,
        roughness: Math.max(0.12, Math.min(0.6, 1 - shininess / 110)),
        metalness: metal ? 0.85 : 0.05,
      });
      own.push(m);
      return m;
    };
    const mFrame = look.finish === 'matte' ? lam(look.frameColor) : shiny(look.frameColor, 80, '#777777');
    const mDecal = look.finish === 'matte' ? lam(look.frameColor2) : shiny(look.frameColor2, 80, '#777777');
    const groupColor = look.groupset === 'silver' ? '#b9bec4' : '#1e2023';
    const mGroup = shiny(groupColor, look.groupset === 'silver' ? 90 : 40, look.groupset === 'silver' ? '#cccccc' : '#444444');
    const mBlack = lam('#1b1c1f');
    const mRubber = lam('#121212', { roughness: 0.9 });
    const mTan = lam('#b98d5c');
    const TIRE_COLORS: Record<string, string> = { blue: '#1f5fd0', red: '#c8202a', white: '#e9e9e9', yellow: '#f2c21b', green: '#2e9e4f' };
    const mTireColor = TIRE_COLORS[look.tireWall] ? lam(TIRE_COLORS[look.tireWall], { roughness: 0.7 }) : null;
    // roues aluminium (jante basse ou 30 mm) : jante métal, rayons argentés, sans décor
    const alloy = look.wheels === 'alu' || look.wheels === 'alu30' || look.wheels === 'g25';
    const mRim = alloy ? shiny('#3a3d41', 50) : shiny('#1d1e20', 70, '#666666');
    // inscriptions de jante discrètes (gris clair, comme les logos ton sur ton des roues carbone)
    const mDecalW = lam('#5d6166', { side: THREE.DoubleSide });
    const mTape = lam(look.barTape);
    const mSaddle = lam(look.saddleColor);
    const mSkin = lam(look.skin);
    const mShorts = lam(look.shortsColor);
    const mSock = lam(look.sockColor);
    const mShoe = shiny(look.overshoes ? '#141414' : look.shoeColor, 50);
    const mSole = lam('#202020');
    const mDial = shiny('#2a2c30', 60);
    const mGlove = lam('#1c1d20');
    const mHair = lam(look.hairColor);
    const mHelmet = shiny(look.helmetColor, 70, '#666666');
    mHelmet.side = THREE.DoubleSide; // l'intérieur des coques ouvertes reste visible
    const mHelmetDark = lam('#1a1a1a');
    const lens = LENS[look.lens] ?? LENS.dark;
    // verre miroir : reflets métalliques et irisation (les verres de course changent de teinte
    // selon l'angle de vue)
    const mLens = new THREE.MeshPhysicalMaterial({
      color: lens.color, emissive: lens.specular, emissiveIntensity: 0.06, roughness: 0.04, metalness: 0.85,
      clearcoat: 1, clearcoatRoughness: 0.03, iridescence: look.lens === 'dark' || look.lens === 'clear' ? 0.25 : 0.9,
      iridescenceIOR: 1.6, iridescenceThicknessRange: [250, 600],
      side: THREE.DoubleSide, transparent: look.lens === 'clear', opacity: look.lens === 'clear' ? 0.55 : 1,
    });
    const mGlassFrame = shiny(look.glassesFrame ?? '#f2f2f2', 60, '#888888');
    own.push(mLens);
    const jerseyTex = jerseyTexture(look);
    const mJersey = lam('#ffffff', { map: jerseyTex });
    const sleeveBase = look.pattern === 'shoulders' ? look.jerseyColor2 : look.jerseyColor;
    const sleeveHoop = look.pattern === 'hoops' ? look.jerseyColor2 : null;
    const mSleeveCuff = lam('#ffffff', { map: sleeveTexture(sleeveBase, look.jerseyColor3, sleeveHoop) });
    const mShoulder = lam(sleeveBase);

    // ----- Vélo
    const bike = new THREE.Group();
    const R = geo.R;
    const rear = V(0, R);
    // Cadre relevé sur photo : points clés et silhouette en mètres (axe arrière à l'origine).
    const ol = (OUTLINES as Partial<Record<FrameId, FrameOutline>>)[look.frame];
    const P = (q: Pt) => V((q[0] - ol!.rear[0]) * ol!.kx, R + (ol!.rear[1] - q[1]) * ol!.ky);
    const bb = (this.bb = ol ? P(ol.bb) : V(geo.bb[0], geo.bb[1]));
    const seatTop = ol ? P(ol.seatTop) : V(...geo.seatTop);
    let headTop = ol ? P(ol.headTop) : V(...geo.headTop), headBot = ol ? P(ol.headBot) : V(...geo.headBot);
    let front = ol ? V(P(ol.front).x, R) : V(geo.wheelbase, R);
    if (!geo.suspension && !ol) {
      // Fourche de longueur réaliste (axe → té) : la roue garde du jeu sous le tube diagonal.
      // On garde l'angle et la longueur de douille, on remonte la douille, la roue avance d'autant.
      const axis = new THREE.Vector3().subVectors(headTop, headBot);
      const headLen = axis.length();
      axis.normalize();
      const fwd = V(axis.y, -axis.x);
      const a2c = R + (geo.tire > 0.018 ? 0.05 : 0.04);
      const offset = 0.045;
      headBot = V(headBot.x, R + a2c * axis.y - offset * fwd.y);
      headTop = headBot.clone().addScaledVector(axis, headLen);
      front = V(headBot.x - a2c * axis.x + offset * fwd.x, R);
    }
    const wheelbase = front.x;
    const tube = (mat: THREE.Material, a: THREE.Vector3, b: THREE.Vector3, r: number, depth = 1) => {
      const m = new THREE.Mesh(UNIT_CYL, mat);
      place(m, a, b, r, depth);
      bike.add(m);
      return m;
    };
    const T = geo.tube, D = geo.deep;
    /** tube de cadre : profil tronqué si le cadre est profilé, rond sinon */
    const ftube = (a: THREE.Vector3, b: THREE.Vector3, r: number, depth = D, mat: THREE.Material = mFrame) => {
      const m = new THREE.Mesh(depth > 1.05 ? AIRFOIL : UNIT_CYL, mat);
      place(m, a, b, r, depth);
      bike.add(m);
      return m;
    };
    /** tube dont la section évolue de a vers b (profondeur et largeur) */
    const ttaper = (a: THREE.Vector3, b: THREE.Vector3, rA: number, dA: number, rB: number, dB: number, mat: THREE.Material = mFrame) => {
      const m = new THREE.Mesh(taperedPrism(rA, dA, rB, dB, FACET), mat);
      place(m, a, b, 1, 1);
      bike.add(m);
      return m;
    };
    const ttDepth = Math.min(D, 1.4);
    const dtEnd = headBot.clone().add(V(-0.01, -0.01));
    if (ol) {
      const skin = frameSkin(ol, look);
      own.push(skin);
      const fork = look.forkColor && look.finish !== 'photo' ? (look.finish === 'matte' ? lam(look.forkColor) : shiny(look.forkColor, 80, '#777777')) : null;
      buildOutlineFrame(bike, ol, P, R, skin, fork, mFrame, headBot);
      // Douille/pivot plein : le bord extrudé du triangle avant est trop fin pour combler
      // l'espace entre le té de fourche et la potence ; on ajoute une vraie douille, dans le
      // prolongement du cache-entretoises (même matière mFrame).
      const ht = new THREE.Mesh(D > 2 ? AIRFOIL : HEAD_TUBE, mFrame);
      place(ht, headBot.clone().add(V(0.004, -0.012)), headTop.clone().add(V(-0.004, 0.012)), T * (D > 2 ? 1.5 : 1.6), D > 2 ? 1.9 : 1);
      bike.add(ht);
    }
    else {
    // triangle avant
    if (geo.shape === 'foil') {
      // Foil : tube de selle qui épouse la roue (léger arc vers l'avant), tube diagonal qui
      // s'épaissit fortement vers une douille haute, tube horizontal qui monte vers l'avant.
      const bow = bb.clone().lerp(seatTop, 0.42).add(V(0.035, 0));
      // profondeurs calées sur la photo du Foil : tube diagonal ≈ 6 → 8 cm, tube de selle ≈ 6 cm,
      // douille ≈ 7 cm, tube horizontal ≈ 3,5 → 5 cm (profondeur totale = 2 × r × d)
      ttaper(bb, bow, 0.015, 2.5, 0.0135, 2.5);
      ttaper(bow, seatTop, 0.0135, 2.5, 0.0125, 2.0);
      bike.add(blob(mFrame, bow, 0.034, 0.02, 0.0135));
      ttaper(bb.clone().add(V(0.01, 0.01)), dtEnd, 0.016, 2.0, 0.02, 2.5);
      // « menton » : jonction massive entre tube diagonal, douille et té de fourche
      bike.add(blob(mFrame, dtEnd.clone().add(V(-0.005, -0.01)), 0.05, 0.035, 0.02));
      ttaper(seatTop.clone().add(V(-0.01, 0)), headTop.clone().add(V(-0.012, -0.035)), 0.0115, 1.5, 0.0135, 1.9);
      const ht = new THREE.Mesh(AIRFOIL, mFrame);
      place(ht, headBot.clone().add(V(0.004, -0.06)), headTop.clone().add(V(-0.004, 0.012)), 0.02, 1.75);
      bike.add(ht);
    } else if (geo.shape === 'speedmax') {
      // CLM : tout est profond. Tube de selle qui épouse la roue arrière, tube diagonal très
      // haut, tube horizontal qui s'évase vers une douille massive fondue dans la fourche.
      const bow = bb.clone().lerp(seatTop, 0.4).add(V(0.04, 0));
      ttaper(bb, bow, 0.016, 3.2, 0.015, 3.4);
      ttaper(bow, seatTop, 0.015, 3.4, 0.0135, 2.6);
      bike.add(blob(mFrame, bow, 0.05, 0.022, 0.015));
      ttaper(bb.clone().add(V(0.01, 0.01)), dtEnd, 0.017, 2.8, 0.02, 3.6);
      ttaper(seatTop.clone().add(V(-0.01, 0)), headTop.clone().add(V(-0.02, -0.03)), 0.0125, 2.2, 0.018, 3.0);
      const ht = new THREE.Mesh(AIRFOIL, mFrame);
      place(ht, headBot.clone().add(V(0.006, -0.075)), headTop.clone().add(V(-0.004, 0.01)), 0.022, 2.8);
      bike.add(ht);
      // capot avant : la douille, le tube horizontal et la fourche ne font qu'un bloc
      bike.add(blob(mFrame, dtEnd.clone().add(V(-0.01, -0.005)), 0.065, 0.045, 0.022));
      bike.add(blob(mFrame, headTop.clone().add(V(-0.04, -0.03)), 0.06, 0.03, 0.02));
    } else if (geo.shape === 'crux') {
      // gravel léger : tubes ronds et fins, tube horizontal légèrement plongeant, douille conique
      ftube(bb, seatTop, T * 1.0, 1);
      ftube(bb.clone().add(V(0.008, 0.008)), dtEnd, T * 1.45, 1.1);
      ftube(seatTop.clone().add(V(-0.008, -0.005)), headTop.clone().add(V(-0.012, -0.022)), T * 0.92, 1);
      const ht = new THREE.Mesh(HEAD_TUBE, mFrame);
      place(ht, headBot.clone().add(V(0.004, -0.035)), headTop.clone().add(V(-0.004, 0.012)), T * 1.7, 1);
      bike.add(ht);
    } else if (geo.shape === 'evo') {
      // route moderne : tubes à profil tronqué, tube diagonal large, tube horizontal plongeant
      ttaper(bb, seatTop, T * 1.05, 1.9, T * 0.95, 1.6);
      ttaper(bb.clone().add(V(0.01, 0.01)), dtEnd, T * 1.45, 1.8, T * 1.55, 2.2);
      ttaper(seatTop.clone().add(V(-0.01, 0)), headTop.clone().add(V(-0.012, -0.022)), T * 0.9, 1.4, T * 1.0, 1.8);
      const ht = new THREE.Mesh(AIRFOIL, mFrame);
      place(ht, headBot.clone().add(V(0.004, -0.045)), headTop.clone().add(V(-0.004, 0.012)), T * 1.6, 1.7);
      bike.add(ht);
    } else if (geo.shape === 'rcrg') {
      // RCR-G : tube de selle fin, tube diagonal profond qui s'élargit vers l'avant,
      // tube horizontal qui monte franchement vers une douille haute.
      ttaper(bb, seatTop, T * 1.05, 1.5, T * 0.95, 1.3);
      ttaper(bb.clone().add(V(0.01, 0.01)), dtEnd, T * 1.35, 1.9, T * 1.5, 2.6);
      ttaper(seatTop.clone().add(V(-0.01, 0)), headTop.clone().add(V(-0.012, -0.025)), T * 0.85, 1.3, T * 1.0, 2.0);
      const ht = new THREE.Mesh(AIRFOIL, mFrame);
      place(ht, headBot.clone().add(V(0.004, -0.05)), headTop.clone().add(V(-0.004, 0.012)), T * 1.6, 1.8);
      bike.add(ht);
    } else {
      ftube(bb, seatTop, T, D); // tube de selle
      ftube(bb, dtEnd, T * 1.4, D * 0.95); // tube diagonal
      // tube horizontal (plongeant sur le VTT : il rejoint le tube de selle bien plus bas)
      ftube(geo.suspension ? bb.clone().lerp(seatTop, 0.8) : seatTop.clone().add(V(-0.01, 0)), headTop.clone().add(V(-0.012, -0.02)), T * 0.95, ttDepth);
      // douille conique, profilée sur les cadres aéro
      const ht = new THREE.Mesh(D > 2 ? AIRFOIL : HEAD_TUBE, mFrame);
      place(ht, headBot.clone().add(V(0.005, -0.035)), headTop.clone().add(V(-0.004, 0.012)), T * (D > 2 ? 1.5 : 1.75), D > 2 ? 1.9 : 1);
      bike.add(ht);
    }
    bike.add(blob(mFrame, bb, 0.034, 0.034, 0.045)); // boîtier de pédalier
    bike.add(blob(mFrame, seatTop.clone().add(V(-0.004, -0.008)), T * 1.25, T * 1.6, T * 1.1)); // nœud de selle
    // décor « HomeRide » sur les deux flancs du tube diagonal
    {
      const mWord = lam('#ffffff', { map: wordmarkTexture(look.frameColor2), transparent: true, alphaTest: 0.35, polygonOffset: true, polygonOffsetFactor: -2 });
      for (const g of [DECAL_R, DECAL_L]) {
        const m = new THREE.Mesh(g, mWord);
        if (geo.shape === 'foil') place(m, bb, dtEnd, 0.0175, 2.0);
        else if (geo.shape === 'speedmax') place(m, bb, dtEnd, 0.0195, 3.0);
        else if (geo.shape === 'crux') place(m, bb, dtEnd, T * 1.47, 1.15);
        else if (geo.shape === 'evo') place(m, bb, dtEnd, T * 1.52, 2.0);
        else if (geo.shape === 'rcrg') place(m, bb, dtEnd, T * 1.45, 2.2);
        else place(m, bb, dtEnd, T * 1.4, D * 0.95);
        bike.add(m);
      }
    }
    // liseré de couleur 2 sur le haut du tube de selle et le bas de la fourche
    if (!geo.shape) ftube(bb.clone().lerp(seatTop, 0.88), seatTop, T * 1.04, D * 1.02, mDecal);
    else if (geo.shape === 'evo') ttaper(bb.clone().lerp(seatTop, 0.86), seatTop, T * 1.0, 1.65, T * 0.97, 1.62, mDecal);

    // triangle arrière
    const pivot = bb.clone().add(V(-0.035, 0.08));
    const stayTop = bb.clone().lerp(seatTop, geo.stayAt);
    for (const z of [-0.064, 0.064]) {
      // bases (pour le VTT : bras oscillant jusqu'au pivot principal)
      ftube(V(0, R, z), geo.suspension ? V(pivot.x, pivot.y, z * 0.6) : V(bb.x - 0.03, bb.y + 0.005, z * 0.5), T * (geo.suspension ? 0.85 : 0.68), 1.25);
      // haubans plongeants
      const stayR = geo.shape === 'speedmax' ? T * 0.7 : geo.shape === 'crux' ? T * 0.5 : T * 0.55;
      ftube(V(0.005, R + 0.005, z), V(stayTop.x - (geo.suspension ? 0.05 : 0), stayTop.y, z * 0.32), stayR, geo.shape === 'speedmax' ? 2.2 : geo.shape === 'crux' ? 1 : Math.min(D, 1.5));
      bike.add(box(mFrame, V(0.005, R, z * 1.02), 0.04, 0.03, 0.008)); // patte de roue
    }
    if (geo.suspension) {
      // biellette sur le tube de selle, amortisseur couché sous le tube horizontal
      const rkPivot = bb.clone().lerp(seatTop, 0.75);
      const rkBack = V(stayTop.x - 0.05, stayTop.y);
      const rkFront = rkPivot.clone().add(V(0.07, 0.025));
      for (const z of [-0.03, 0.03]) tube(mBlack, V(rkBack.x, rkBack.y, z), V(rkFront.x, rkFront.y, z), 0.011, 1.8);
      bike.add(blob(mBlack, rkPivot, 0.016, 0.016, 0.04));
      const shockEnd = bb.clone().lerp(headBot, 0.3).add(V(-0.01, 0.045));
      const can = rkFront.clone().lerp(shockEnd, 0.5);
      tube(mBlack, rkFront, can, 0.024); // chambre à air
      tube(shiny('#c9ccd0', 90, '#ffffff'), can, shockEnd, 0.011); // tige
      tube(lam('#d03a2a'), can.clone().lerp(rkFront, 0.15), can.clone().lerp(rkFront, 0.3), 0.025); // bague de réglage
      bike.add(blob(mFrame, shockEnd, 0.02, 0.02, 0.03)); // patte d'amortisseur
      bike.add(blob(mBlack, pivot, 0.02, 0.02, 0.05)); // pivot principal
    }
    // fourche
    if (geo.suspension) {
      // fourche suspendue : té noir, plongeurs dorés, fourreaux et arceau noirs
      const crown = V(headBot.x + 0.005, headBot.y - 0.035);
      bike.add(blob(mBlack, crown, 0.035, 0.025, 0.075));
      const mGold = shiny('#c9a24a', 90, '#fff2c0');
      const fdir = new THREE.Vector3().subVectors(front, crown);
      const knee = crown.clone().addScaledVector(fdir, 0.42);
      for (const z of [-0.06, 0.06]) {
        tube(mGold, V(crown.x, crown.y, z), V(knee.x, knee.y, z), 0.0175);
        tube(mBlack, V(knee.x, knee.y, z), V(front.x, front.y, z), 0.022);
      }
      const arch = knee.clone().addScaledVector(fdir, 0.08).add(V(0.035, 0));
      tube(mBlack, V(arch.x, arch.y, -0.06), V(arch.x + 0.02, arch.y + 0.02, 0), 0.014);
      tube(mBlack, V(arch.x + 0.02, arch.y + 0.02, 0), V(arch.x, arch.y, 0.06), 0.014);
    } else {
      // fourche fuselée, té intégré dans la douille (massif sur le Foil), couleur au choix
      const mFork = look.forkColor ? (look.finish === 'matte' ? lam(look.forkColor) : shiny(look.forkColor, 80, '#777777')) : mFrame;
      const crown = V(headBot.x + 0.004, headBot.y - 0.04);
      if (geo.shape === 'foil') bike.add(blob(mFork, crown.clone().add(V(0.004, -0.004)), 0.036, 0.026, 0.055));
      else if (geo.shape === 'speedmax') bike.add(blob(mFork, crown.clone().add(V(0.01, 0)), 0.06, 0.03, 0.06));
      else bike.add(blob(mFork, crown, 0.026, 0.018, 0.05));
      const slim = geo.shape === 'rcrg' || geo.shape === 'crux';
      const deepFork = geo.shape === 'speedmax' ? 3.2 : geo.shape === 'foil' ? 2.6 : slim ? 1.75 : 2.0;
      for (const z of [-0.055, 0.055]) {
        // fourreaux fins qui s'affinent vers l'axe (≈ 2 cm × 3,5 cm sous le té sur le gravel)
        const m = new THREE.Mesh(taperedPrism(slim ? 0.0085 : T * 0.75, slim ? 1.6 : 2.0, slim ? 0.0105 : T * 1.05, deepFork, FACET), mFork);
        place(m, V(front.x - 0.004, front.y, z * 0.95), V(crown.x, crown.y, z * 0.75), 1, 1);
        bike.add(m);
      }
    }

    }

    // ----- Position du cycliste : selle, hanche, buste, mains.
    const stDir = new THREE.Vector3().subVectors(seatTop, bb).normalize();
    const legReach = 0.955 * (this.thighLen + this.shinLen);
    // Hauteur de selle : on cherche la distance qui donne une jambe presque tendue en bas du tour.
    let lo = 0.3, hi = 1.1;
    for (let it = 0; it < 30; it++) {
      const d = (lo + hi) / 2;
      const hip = this.hipFor(bb, stDir, d, geo.saddleFwd);
      let maxReach = 0;
      for (let k = 0; k < 24; k++) maxReach = Math.max(maxReach, hip.distanceTo(this.ankleAt(bb, (k / 24) * Math.PI * 2, 0)));
      if (maxReach > legReach) hi = d; else lo = d;
    }
    const saddleD = lo;
    const saddle = bb.clone().addScaledVector(stDir, saddleD).add(V(geo.saddleFwd, 0));
    this.hip = this.hipFor(bb, stDir, saddleD, geo.saddleFwd);
    const hip = this.hip;
    const torsoLen = 0.54 * s;
    // bras : épaule → coude, puis coude → milieu de la main posée sur le cintre
    const upperArm = 0.3 * s, foreArm = 0.33 * s;
    /** articulation de l'épaule par rapport au haut du buste */
    const shOff = V(-0.01 * s, -0.035 * s);

    // tige de selle + selle
    const postEnd = saddle.clone().addScaledVector(stDir, -0.025);
    if (geo.suspension) {
      // tige de selle télescopique : fourreau noir, partie coulissante argentée
      const mid = seatTop.clone().lerp(postEnd, 0.45);
      tube(mBlack, seatTop, mid, 0.017);
      tube(shiny('#2b2d30', 70, '#888888'), mid, postEnd, 0.0145);
    } else {
      if (geo.shape === 'rcrg' || geo.shape === 'crux') tube(mBlack, seatTop, postEnd, 0.0135); // tige ronde et fine
      else if (geo.shape === 'speedmax') ttaper(seatTop, postEnd, 0.013, 2.6, 0.012, 2.2); // tige CLM profonde
      else if (geo.shape === 'foil') ttaper(seatTop, postEnd, 0.012, 1.9, 0.0115, 1.7); // tige aéro profonde
      else ftube(seatTop, postEnd, T * 0.95, Math.min(D, 1.9), D > 2 ? mFrame : mBlack); // tige profilée
    }
    if (geo.shape === 'speedmax') {
      // CLM : bidon couché derrière la selle (sur son support) et sacoche « bento » sur le tube horizontal
      const cage = saddle.clone().add(V(-0.14, -0.045));
      tube(mBlack, saddle.clone().add(V(-0.06, -0.01)), cage, 0.006);
      tube(mBlack, cage.clone().add(V(-0.055, -0.01)), cage.clone().add(V(0.045, 0.0)), 0.033);
      bike.add(box(mBlack, headTop.clone().add(V(-0.1, 0.012)), 0.11, 0.04, 0.045));
    }
    // selle : profil relevé sur photo, rembourrage et coque d'un seul tenant
    {
      const sm = new THREE.Mesh(saddleGeometry(), mSaddle);
      sm.position.copy(saddle);
      bike.add(sm);
      bike.add(blob(mBlack, saddle.clone().add(V(-0.01, 0.006)), 0.1, 0.01, 0.05)); // coque sous le rembourrage
    }
    tube(mGroup, saddle.clone().add(V(-0.09, -0.005, -0.03)), saddle.clone().add(V(0.12, 0.0, -0.015)), 0.003);
    tube(mGroup, saddle.clone().add(V(-0.09, -0.005, 0.03)), saddle.clone().add(V(0.12, 0.0, 0.015)), 0.003);

    // Cockpit : sa position vient du vélo (entretoises + potence), comme en vrai ;
    // le cycliste s'y adapte en inclinant le buste pour que ses mains tombent sur le cintre.
    const hands: THREE.Vector3[] = [];
    const elbows: THREE.Vector3[] = [];
    let barCenter: THREE.Vector3;
    let shoulder: THREE.Vector3;
    const axis = new THREE.Vector3().subVectors(headTop, headBot).normalize();
    const stemFrom = headTop.clone().addScaledVector(axis, geo.spacer + 0.012);
    if (geo.hands === 'tt') {
      // Avant-bras posés sur les manchettes (8,5 cm au-dessus de la douille), bras verticaux.
      const padY = headTop.y + 0.085;
      const dy = Math.min(torsoLen * 0.9, padY + upperArm * 0.97 - shOff.y - hip.y);
      shoulder = hip.clone().add(V(Math.sqrt(torsoLen * torsoLen - dy * dy), dy));
      const elbowC = shoulder.clone().add(shOff).add(V(0.03 * s, -upperArm * 0.97));
      barCenter = elbowC.clone().add(V(0.07, -0.07));
      for (const side of [-1, 1]) {
        const el = V(elbowC.x, elbowC.y, side * 0.095);
        const hd = V(elbowC.x + foreArm * 0.9, elbowC.y + 0.04, side * 0.045);
        elbows.push(el);
        hands.push(hd);
        // manchette creuse et coussin
        bike.add(box(mBlack, V(el.x + 0.015, el.y - 0.04, el.z), 0.12, 0.012, 0.08));
        bike.add(blob(lam('#2f3237'), V(el.x + 0.015, el.y - 0.03, el.z), 0.06, 0.012, 0.036));
        // rehausses entre la base et les manchettes
        tube(mBlack, V(el.x + 0.02, el.y - 0.046, side * 0.085), V(barCenter.x - 0.005, barCenter.y, side * 0.085), 0.012, 1.6);
        // prolongateur « ski » : droit puis relevé au bout
        const ext = new THREE.CatmullRomCurve3([
          V(el.x - 0.02, el.y - 0.05, side * 0.06),
          V(el.x + 0.12, el.y - 0.05, side * 0.052),
          V(hd.x + 0.02, hd.y - 0.035, side * 0.045),
          V(hd.x + 0.055, hd.y - 0.005, side * 0.045),
          V(hd.x + 0.065, hd.y + 0.035, side * 0.045),
        ]);
        bike.add(new THREE.Mesh(new THREE.TubeGeometry(ext, 24, 0.011, seg(8, 4)), mBlack));
        // cornes de la base, avec levier de frein au bout
        const horn = new THREE.CatmullRomCurve3([
          V(barCenter.x, barCenter.y, side * 0.17),
          V(barCenter.x + 0.04, barCenter.y - 0.005, side * 0.215),
          V(barCenter.x + 0.11, barCenter.y - 0.03, side * 0.22),
          V(barCenter.x + 0.14, barCenter.y - 0.06, side * 0.215),
        ]);
        bike.add(new THREE.Mesh(new THREE.TubeGeometry(horn, 16, 0.013, seg(8, 4)), mTape));
        tube(mGroup, V(barCenter.x + 0.145, barCenter.y - 0.06, side * 0.215), V(barCenter.x + 0.19, barCenter.y - 0.075, side * 0.215), 0.006, 1.6);
      }
      // base en aile
      {
        const wing = new THREE.Mesh(AIRFOIL, mBlack);
        place(wing, V(barCenter.x + 0.01, barCenter.y, -0.18), V(barCenter.x + 0.01, barCenter.y, 0.18), 0.008, 3.6);
        bike.add(wing);
      }
    } else {
      const sa = (geo.stemAngle * Math.PI) / 180;
      barCenter = stemFrom.clone().add(V(Math.cos(sa) * geo.stemLen, Math.sin(sa) * geo.stemLen));
      if (geo.hands === 'flat') {
        // cintre VTT relevé (3 cm), large (76 cm), légèrement reculé vers les mains
        const w = 0.38, rise = 0.03, bc = barCenter;
        const bar = new THREE.CatmullRomCurve3([
          V(bc.x - 0.03, bc.y + rise, -w), V(bc.x - 0.012, bc.y + rise, -0.2), V(bc.x, bc.y + 0.006, -0.08), V(bc.x, bc.y, 0),
          V(bc.x, bc.y + 0.006, 0.08), V(bc.x - 0.012, bc.y + rise, 0.2), V(bc.x - 0.03, bc.y + rise, w),
        ]);
        bike.add(new THREE.Mesh(new THREE.TubeGeometry(bar, 40, 0.0115, seg(8, 4)), mBlack));
        for (const side of [-1, 1]) {
          const g0 = V(bc.x - 0.024, bc.y + rise, side * (w - 0.13)), g1 = V(bc.x - 0.03, bc.y + rise, side * w);
          tube(mTape, g0, g1, 0.016); // poignée
          tube(mGroup, V(bc.x - 0.018, bc.y + rise + 0.01, side * (w - 0.155)), V(bc.x + 0.06, bc.y + rise - 0.005, side * (w - 0.06)), 0.005); // levier de frein
          bike.add(blob(mBlack, V(bc.x - 0.02, bc.y + rise, side * (w - 0.15)), 0.02, 0.018, 0.012)); // maître-cylindre
          hands.push(V(bc.x - 0.022, bc.y + rise + 0.012, side * (w - 0.07)));
        }
      } else {
        // Cintre route : la main est posée sur la cocotte, 8 cm devant le haut du cintre.
        const w = geo.hands === 'flare' ? 0.215 : 0.2;
        const flare = geo.hands === 'flare' ? 0.045 : 0.008;
        // cintre-potence monobloc : le dessus du cintre est une aile plate (cockpit intégré)
        {
          const wing = new THREE.Mesh(AIRFOIL, mBlack);
          place(wing, V(barCenter.x + 0.008, barCenter.y, -(w - 0.04)), V(barCenter.x + 0.008, barCenter.y, w - 0.04), 0.0085, 2.7);
          bike.add(wing);
        }
        for (const side of [-1, 1]) {
          const z = side * w;
          // cintre : axe relevé sur la photo (haut du cintre → cocotte → bas de cintre), évasé en gravel
          const pts = DROP_PATH.map(([dx, dy], i) => {
            const f = i / (DROP_PATH.length - 1);
            return V(barCenter.x + dx, barCenter.y + dy, i === 0 ? side * (w - 0.05) : z + side * flare * f);
          });
          const curve = new THREE.CatmullRomCurve3(pts);
          bike.add(new THREE.Mesh(new THREE.TubeGeometry(curve, seg(30, 14), 0.0118, seg(8, 4)), mTape));
          // cocotte et levier : profil relevé sur la photo
          const hm = new THREE.Mesh(extrudeFlat(HOOD_PROFILE, 0.032, 0.008), mBlack);
          hm.position.set(barCenter.x, barCenter.y, z + side * 0.004);
          bike.add(hm);
          // main posée sur le dessus de la cocotte
          hands.push(V(barCenter.x + 0.145, barCenter.y + 0.04, z));
        }
      }
      // Épaule : à torsoLen de la hanche et à portée de bras (coudes un peu fléchis) des mains.
      shoulder = fitShoulder(hip, hands[1].clone().sub(shOff).setZ(0), torsoLen, (upperArm + foreArm) * (geo.hands === 'flat' ? 0.88 : 0.9));
    }
    if (opts.standing) {
      // Debout, jambes presque tendues, buste droit ; une main sur la selle, l'autre le long du corps.
      this.standing = true;
      this.hip.set(saddle.x - 0.1 * s, 0.085 + (this.thighLen + this.shinLen) * 0.985, 0);
      shoulder = hip.clone().add(V(0.025 * s, torsoLen));
      hands.length = 0;
      elbows.length = 0;
      hands.push(shoulder.clone().add(V(0.03 * s, -0.6 * s, -0.215 * s)));
      hands.push(saddle.clone().add(V(-0.01, 0.035, opts.standing.holdZ - 0.02)));
    }
    const ta = Math.atan2(shoulder.y - hip.y, shoulder.x - hip.x);
    // potence
    if (geo.hands === 'flat') {
      tube(mBlack, stemFrom, barCenter, 0.017, 1.1);
      tube(mBlack, headTop.clone().add(V(-0.005, 0.0)), stemFrom, 0.019); // entretoises
    } else {
      // potence profilée, câbles cachés ; cache-entretoises dans le prolongement de la douille
      const stem = new THREE.Mesh(AIRFOIL, mBlack);
      place(stem, stemFrom, barCenter, 0.016, 1.8);
      bike.add(stem);
      const cover = new THREE.Mesh(D > 2 ? AIRFOIL : HEAD_TUBE, D > 2 ? mFrame : mBlack);
      place(cover, headTop.clone().add(V(-0.004, 0.0)), stemFrom.clone().add(V(0, 0.012)), T * (D > 2 ? 1.5 : 1.35), D > 2 ? 1.9 : 1);
      bike.add(cover);
    }
    // compteur
    if (look.computer) {
      const cp = geo.hands === 'tt' ? hands[0].clone().lerp(hands[1], 0.5).add(V(-0.05, 0.005)) : barCenter.clone().add(V(0.07, 0.022));
      bike.add(box(mBlack, cp, 0.075, 0.016, 0.05));
      const screen = box(lam('#9fb4c4'), cp.clone().add(V(0, 0.0085)), 0.06, 0.002, 0.04);
      bike.add(screen);
    }
    // serviette posée sur le cintre (home trainer seulement)
    if (opts.trainer && look.towel && geo.hands !== 'tt') {
      // tissu souple : une bande qui passe par-dessus le cintre et retombe de chaque côté
      const mTowel = lam('#ece7dd', { side: THREE.DoubleSide });
      const path = new THREE.CatmullRomCurve3([
        V(-0.045, -0.11), V(-0.03, -0.03), V(-0.012, 0.012), V(0.012, 0.016), V(0.035, -0.02), V(0.05, -0.09), V(0.055, -0.15),
      ].map((p) => p.add(barCenter)));
      const cloth = new THREE.PlaneGeometry(1, 1, 1, 24);
      const pos = cloth.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        const pt = path.getPoint(pos.getY(i) + 0.5);
        pos.setXYZ(i, pt.x, pt.y, pos.getX(i) * 0.2);
      }
      cloth.computeVertexNormals();
      bike.add(new THREE.Mesh(cloth, mTowel));
    }

    // ----- Roues
    const wspec = WHEELS[look.wheels] ?? WHEELS.c40;
    const tireR = geo.tire;
    for (const c of [rear, front]) {
      const isRear = c === rear;
      // hauteur de jante propre à chaque roue (profils avant/arrière différents) ; roue pleine à l'arrière
      const rimDepth = (isRear ? wspec.rimDepthRear ?? wspec.rimDepth : wspec.rimDepth) / 1000;
      const disc = isRear && !!wspec.rearDisc;
      const w = new THREE.Group();
      w.position.copy(c);
      bike.add(w);
      // Disque de frein (côté gauche) et moyeu : présents même sur le trainer pour la roue avant.
      if (opts.trainer && isRear) continue;
      w.add(new THREE.Mesh(new THREE.TorusGeometry(R - tireR, tireR, seg(10, 6), seg(64, 24)), mTireColor ?? (look.tireWall === 'tan' ? mTan : mRubber)));
      if (look.tireWall === 'tan') w.add(new THREE.Mesh(new THREE.TorusGeometry(R - tireR * 0.55, tireR * 0.62, 8, 64), mRubber));
      // crampons (VTT et, plus fins, gravel)
      if (geo.tire >= 0.019) {
        const rows = geo.suspension ? [-0.6, 0, 0.6] : [-0.35, 0.35];
        const n = geo.suspension ? 46 : 56;
        const knobs = new THREE.InstancedMesh(UNIT_BOX, mRubber, n * rows.length);
        const q = new THREE.Object3D();
        let i = 0;
        for (let k = 0; k < n; k++) {
          for (const [j, zr] of rows.entries()) {
            const a = ((k + (j % 2) * 0.5) / n) * Math.PI * 2;
            const rr = R - tireR * (Math.abs(zr) > 0.5 ? 0.45 : 0.08);
            q.position.set(Math.cos(a) * rr, Math.sin(a) * rr, zr * tireR);
            q.rotation.set(0, 0, a);
            q.scale.set(geo.suspension ? 0.009 : 0.005, geo.suspension ? 0.011 : 0.009, geo.suspension ? 0.011 : 0.008);
            q.updateMatrix();
            knobs.setMatrixAt(i++, q.matrix);
          }
        }
        w.add(knobs);
      }
      const rimOut = R - 2 * tireR + 0.003;
      const rimIn = disc ? 0.03 : rimOut - Math.max(0.02, rimDepth);
      if (disc) {
        // lenticulaire : deux flancs légèrement bombés, du moyeu (épais) à la jante (fine)
        const prof: THREE.Vector2[] = [];
        for (let k = 0; k <= 8; k++) {
          const r = 0.03 + (rimOut - 0.03) * (k / 8);
          prof.push(new THREE.Vector2(r, 0.026 - 0.0165 * Math.pow(k / 8, 1.4)));
        }
        for (const sgn of [1, -1]) {
          const lens = new THREE.Mesh(new THREE.LatheGeometry(prof, seg(64, 24)), mRim);
          lens.rotation.x = sgn * Math.PI / 2;
          (lens.material as THREE.Material).side = THREE.DoubleSide;
          w.add(lens);
        }
      }
      for (const z of disc ? [] : [-0.0095, 0.0095]) {
        const ring = new THREE.Mesh(new THREE.RingGeometry(rimIn, rimOut, 64), mRim);
        ring.position.z = z;
        (ring.material as THREE.Material).side = THREE.DoubleSide;
        w.add(ring);
        if (!alloy) {
          // décor de jante générique
          for (const a0 of [0.3, 0.3 + Math.PI]) {
            const dec = new THREE.Mesh(new THREE.RingGeometry(rimIn + 0.25 * (rimOut - rimIn), rimIn + 0.7 * (rimOut - rimIn), 16, 1, a0, 0.9), mDecalW);
            dec.position.z = z * 1.06;
            w.add(dec);
          }
        }
      }
      // rayons (lignes fines) : alternés gauche/droite (aucun sur une roue pleine)
      if (wspec.triSpoke) w.add(triSpokeBlades(rimIn, mRim));
      const nSpokes = disc || wspec.triSpoke ? 0 : alloy ? 28 : 24;
      const pts: number[] = [];
      for (let k = 0; k < nSpokes; k++) {
        const a = (k / nSpokes) * Math.PI * 2;
        const side = k % 2 ? 1 : -1;
        const ha = a + side * 0.12;
        pts.push(Math.cos(ha) * 0.022, Math.sin(ha) * 0.022, side * 0.03, Math.cos(a) * rimIn, Math.sin(a) * rimIn, 0);
      }
      const sg = new THREE.BufferGeometry();
      sg.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      const lm = new THREE.LineBasicMaterial({ color: alloy ? '#8d9399' : '#202224' });
      own.push(lm);
      w.add(new THREE.LineSegments(sg, lm));
      // moyeu
      const hub = new THREE.Mesh(UNIT_CYL, mGroup);
      hub.scale.set(0.02, 0.11, 0.02);
      hub.rotation.x = Math.PI / 2;
      hub.position.z = -0.055;
      w.add(hub);
      // disque de frein
      const rotor = new THREE.Mesh(new THREE.RingGeometry(0.05, isRear ? 0.08 : 0.08, 28), shiny('#b5b9be', 90, '#cccccc'));
      (rotor.material as THREE.Material).side = THREE.DoubleSide;
      rotor.position.z = -0.065;
      w.add(rotor);
      if (isRear) {
        // cassette : 11 pignons étagés (du plus grand, côté rayons, au plus petit), argentés
        const mCog = shiny('#aeb3b8', 80, '#dddddd');
        for (let k = 0; k < 11; k++) {
          const r = 0.056 - k * 0.0029;
          const cog = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 0.0018, seg(32, 16)), k % 2 ? mCog : mGroup);
          cog.rotation.x = Math.PI / 2;
          cog.position.z = 0.026 + k * 0.0037;
          w.add(cog);
        }
      }
      this.wheels.push(w);
    }
    // étriers de frein
    bike.add(box(mBlack, V(0.06, R + 0.05, -0.07), 0.05, 0.03, 0.02));
    bike.add(box(mBlack, V(wheelbase - 0.07, R + 0.04, -0.07), 0.05, 0.03, 0.02));

    // ----- Transmission
    this.crank.position.copy(bb);
    const ringR = geo.suspension ? 0.075 : 0.1;
    // plateaux ajourés : deux couronnes dentées (grand et petit plateau), une araignée à
    // 4 branches et un moyeu, au lieu d'un disque plein
    const mTeeth = shiny('#9aa0a6', 60, '#cccccc');
    for (const [r, z] of [[ringR, 0.066], [ringR * 0.78, 0.06]] as const) {
      const band = new THREE.Mesh(new THREE.RingGeometry(r - 0.014, r, 48), mGroup);
      band.position.z = z;
      (band.material as THREE.Material).side = THREE.DoubleSide;
      this.crank.add(band);
      const teeth = new THREE.Mesh(new THREE.TorusGeometry(r, 0.0025, 4, 48), mTeeth);
      teeth.position.z = z;
      this.crank.add(teeth);
    }
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + 0.4;
      const arm = new THREE.Mesh(UNIT_CYL, mGroup);
      place(arm, V(0, 0, 0.068), V(Math.cos(a) * (ringR - 0.008), Math.sin(a) * (ringR - 0.008), 0.067), 0.0085, 2.2);
      this.crank.add(arm);
    }
    const spider = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.014, 20), mGroup);
    spider.rotation.x = Math.PI / 2;
    spider.position.z = 0.07;
    this.crank.add(spider);
    for (const side of [-1, 1]) {
      const arm = new THREE.Mesh(UNIT_CYL, mGroup);
      place(arm, V(0, 0, side * 0.075), V(0, -CRANK * side, side * 0.085), 0.0085, 1.7);
      this.crank.add(arm);
    }
    bike.add(this.crank);
    // boîtier, chaîne et dérailleurs
    tube(mGroup, V(bb.x, bb.y, -0.07), V(bb.x, bb.y, 0.07), 0.021);
    const chainZ = 0.06;
    const cogTop = rear.clone().add(V(0, opts.trainer ? 0.04 : 0.045, chainZ));
    const mChain = shiny('#6f757b', 40);
    tube(mChain, V(bb.x, bb.y + ringR, chainZ), cogTop, 0.0035);
    // Dérailleur arrière (proportions relevées sur les photos) : corps accroché à la patte,
    // parallélogramme, chape à deux flasques et deux galets ; la chaîne passe par les galets.
    const rdZ = 0.072;
    const upPulley = rear.clone().add(V(0.012, -0.072, rdZ));
    const lowPulley = rear.clone().add(V(0.004, -0.152, rdZ));
    {
      const body = box(mGroup, rear.clone().add(V(-0.022, -0.032, rdZ + 0.006)), 0.06, 0.03, 0.022);
      body.rotation.z = -0.55;
      bike.add(body);
      bike.add(box(mGroup, rear.clone().add(V(0.004, -0.052, rdZ + 0.004)), 0.032, 0.03, 0.02)); // parallélogramme
      const cage: Array<[number, number]> = [[-0.012, -0.06], [0.03, -0.062], [0.028, -0.1], [0.022, -0.168], [0.004, -0.178], [-0.014, -0.165], [-0.016, -0.1]];
      for (const dz of [-0.008, 0.008]) {
        const plate = new THREE.Mesh(extrudeFlat(cage, 0.003, 0.0008), mGroup);
        plate.position.set(rear.x, rear.y, rdZ + dz);
        bike.add(plate);
      }
      for (const pc of [upPulley, lowPulley]) {
        const pulley = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.01, seg(20, 10)), mBlack);
        pulley.rotation.x = Math.PI / 2;
        pulley.position.copy(pc);
        bike.add(pulley);
      }
    }
    // brin inférieur de la chaîne : plateau → galet bas → galet haut → cassette
    tube(mChain, V(bb.x, bb.y - ringR, chainZ), lowPulley.clone().add(V(0, -0.016, 0)).setZ(chainZ), 0.0035);
    tube(mChain, lowPulley.clone().add(V(-0.016, 0, 0)).setZ(chainZ), upPulley.clone().add(V(-0.016, 0, 0)).setZ(chainZ), 0.0035);
    // dérailleur avant : chape incurvée devant le tube de selle, moteur électronique derrière
    {
      const fd = bb.clone().lerp(seatTop, 0.24).add(V(0.035, 0, 0));
      const cagePlate: Array<[number, number]> = [[-0.03, 0.01], [0.035, 0.015], [0.03, -0.012], [-0.025, -0.016]];
      const plate = new THREE.Mesh(extrudeFlat(cagePlate, 0.004, 0.001), mGroup);
      plate.position.set(fd.x, fd.y, 0.07);
      bike.add(plate);
      bike.add(box(mGroup, fd.clone().add(V(-0.025, 0.02, 0.05)), 0.03, 0.035, 0.02)); // moteur
    }

    // ----- Bidons
    const mBottle = lam(look.bottleColor);
    const bottleOn = (a: THREE.Vector3, b: THREE.Vector3, t: number, inward: boolean) => {
      const d = new THREE.Vector3().subVectors(b, a).normalize();
      const n = inward ? V(-d.y, d.x) : V(d.y, -d.x);
      const c = a.clone().lerp(b, t).addScaledVector(n, T * D * 0.5 + 0.04);
      const p0 = c.clone().addScaledVector(d, -0.1), p1 = c.clone().addScaledVector(d, 0.1);
      tube(mBottle, p0, p1, 0.034);
      tube(mBlack, p1, p1.clone().addScaledVector(d, 0.025), 0.016);
      tube(mBlack, c.clone().addScaledVector(n, -0.03).addScaledVector(d, -0.08), c.clone().addScaledVector(n, -0.03).addScaledVector(d, 0.08), 0.004); // porte-bidon
    };
    if (look.bottles >= 1) bottleOn(bb, headBot, 0.36, true);
    if (look.bottles >= 2) bottleOn(bb, seatTop, 0.42, false);

    // noBike : on garde le cycliste seul (assistant qui tient un vélo tiers), sans son propre vélo
    if (!opts.noBike) this.body.add(bike);

    // ----- Home trainer « direct drive » (roue arrière remplacée par le trainer)
    if (opts.trainer) {
      const mTrainer = shiny('#24272b', 30);
      const mCover = shiny('#d9dde1', 60);
      const housing = new THREE.Mesh(new THREE.CylinderGeometry(0.21, 0.21, 0.11, 36), mTrainer);
      housing.rotation.x = Math.PI / 2;
      housing.position.set(0.0, R - 0.02, -0.03);
      this.body.add(housing);
      const cover = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 0.012, 36), mCover);
      cover.rotation.x = Math.PI / 2;
      cover.position.set(0.0, R - 0.02, -0.09);
      this.body.add(cover);
      this.body.add(box(mTrainer, V(0, (R - 0.02) / 2, -0.03), 0.12, R - 0.02, 0.1));
      const cog = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.012, 20), mGroup);
      cog.rotation.x = Math.PI / 2;
      cog.position.set(0, R, chainZ);
      this.body.add(cog);
      const axle = new THREE.Mesh(UNIT_CYL, mGroup);
      axle.scale.set(0.012, 0.16, 0.012);
      axle.rotation.x = Math.PI / 2;
      axle.position.set(0, R, -0.08);
      this.body.add(axle);
      // pieds repliables
      const foot = (a: THREE.Vector3, b: THREE.Vector3) => {
        const m = new THREE.Mesh(UNIT_CYL, mTrainer);
        place(m, a, b, 0.022, 1.4);
        this.body.add(m);
      };
      foot(V(-0.24, 0.025, -0.36), V(-0.24, 0.025, 0.36));
      foot(V(0.24, 0.025, -0.33), V(0.24, 0.025, 0.33));
      foot(V(-0.24, 0.03, 0), V(0.24, 0.03, 0));
      foot(V(0, 0.03, -0.03), V(0, R - 0.1, -0.03));
      // cale de roue avant
      this.body.add(box(mTrainer, V(wheelbase, 0.015, 0), 0.32, 0.03, 0.16));
    }

    // ----- Cycliste
    const riderStart = this.body.children.length;
    useUnits(facetRider);
    for (const m of [mSkin, mShorts, mSock, mShoe, mSole, mDial, mGlove, mHair, mHelmet, mHelmetDark, mLens, mJersey, mSleeveCuff, mShoulder]) {
      m.flatShading = facetRider;
      m.needsUpdate = true;
    }
    // bassin (cuissard) et buste (maillot)
    this.body.add(blob(mShorts, hip.clone().add(V(-0.005, -0.015)), 0.12 * s * wm, 0.095 * s * wm, 0.15 * s * wm));
    const belly = Math.max(0, build - 0.3) * 0.12;
    const torsoProfile: Array<[number, number]> = [[0, 0.86], [0.18, 0.8 + belly * 0.5], [0.38, 0.86 + belly], [0.62, 0.98 + belly * 0.4], [0.82, 1], [0.93, 0.84], [1, 0.42]];
    const torsoGeo = lathe(torsoProfile, 0, 1, 1, seg(18, 9), seg(24, 8));
    const torso = new THREE.Mesh(torsoGeo, mJersey);
    const torsoTop = shoulder.clone().add(V(Math.cos(ta) * 0.06 * s, Math.sin(ta) * 0.06 * s));
    place(torso, hip.clone().add(V(-0.02 * s, -0.01)), torsoTop, 1);
    torso.scale.x = 0.118 * s * (1 + 0.2 * build);
    torso.scale.z = 0.168 * s * (1 + 0.12 * build);
    this.body.add(torso);

    // cou, tête, visage
    const headAng = ta + (Math.PI / 2 - ta) * 0.45;
    const headC = shoulder.clone().add(V(Math.cos(headAng) * 0.175 * s, Math.sin(headAng) * 0.175 * s));
    const neck = new THREE.Mesh(UNIT_CYL, mSkin);
    place(neck, shoulder.clone().add(V(0.0, 0.02 * s)), headC.clone().add(V(-0.02 * s, -0.03 * s)), 0.047 * s * wm);
    this.body.add(neck);
    const hs = s * (1 + 0.04 * build);
    const head = blob(mSkin, headC, 0.1 * hs, 0.113 * hs, 0.082 * hs);
    const nose = blob(mSkin, headC.clone().add(V(0.097 * hs, -0.012 * hs)), 0.022 * hs, 0.02 * hs, 0.013 * hs);
    const ears = [-1, 1].map((side) => blob(mSkin, headC.clone().add(V(-0.005, -0.005, side * 0.08 * hs)), 0.022 * hs, 0.03 * hs, 0.012 * hs));
    this.body.add(head, nose, ...ears);
    this.headParts.push(neck, head, nose, ...ears);
    /** point de la surface de la tête (θ depuis le sommet, φ = 0 vers l'avant), r = 1 sur la peau */
    const headScale = V(0.1 * hs, 0.113 * hs, 0.082 * hs);
    const headPt = (th: number, phi: number, r = 1) =>
      headC.clone().add(V(Math.sin(th) * Math.cos(phi) * headScale.x * r, Math.cos(th) * headScale.y * r, Math.sin(th) * Math.sin(phi) * headScale.z * r));
    const onHead = (g: THREE.BufferGeometry, m: THREE.Material) => {
      const mesh = new THREE.Mesh(g, m);
      mesh.position.copy(headC);
      mesh.scale.copy(headScale);
      return mesh;
    };
    // visage : yeux, sourcils, bouche
    const faceParts: THREE.Mesh[] = [];
    const mEyeWhite = lam('#f4f1ec'), mIris = lam('#2a1d14'), mLips = lam(new THREE.Color(look.skin).multiplyScalar(0.78));
    for (const side of [-1, 1]) {
      const phi = side * 0.37;
      const e = blob(mEyeWhite, headPt(0.475 * Math.PI, phi, 0.97), 0.008 * hs, 0.0068 * hs, 0.0115 * hs);
      e.rotation.y = -phi;
      // iris + pupille, posés devant le blanc de l'œil, regard droit devant
      const iris = blob(mIris, headPt(0.475 * Math.PI, phi, 0.97).add(V(0.0075 * hs, 0)), 0.0025 * hs, 0.0058 * hs, 0.0058 * hs);
      const brow = blob(mHair, headPt(0.41 * Math.PI, phi, 1.005), 0.005 * hs, 0.0035 * hs, 0.019 * hs);
      brow.rotation.y = -phi;
      brow.rotation.x = side * 0.12;
      faceParts.push(e, iris, brow);
    }
    faceParts.push(blob(mLips, headPt(0.635 * Math.PI, 0, 0.985), 0.006 * hs, 0.0045 * hs, 0.022 * hs));
    if (faceParts.length) this.body.add(...faceParts);
    this.headParts.push(...faceParts);

    // cheveux et barbe
    const hairParts: THREE.Mesh[] = [];
    const mHairTex = lam('#ffffff', { map: hairTexture(look.hairColor), alphaTest: 0.5, side: THREE.DoubleSide });
    if (look.hair !== 'bald') {
      hairParts.push(onHead(hairGeometry(look.hair), mHairTex));
      if (look.hair === 'ponytail') {
        // queue-de-cheval qui sort sous le casque et retombe sur la nuque
        const p0 = headPt(0.6 * Math.PI, Math.PI, 1.02);
        const curve = new THREE.CatmullRomCurve3([
          p0, p0.clone().add(V(-0.045 * hs, -0.01 * hs)), p0.clone().add(V(-0.085 * hs, -0.06 * hs)), p0.clone().add(V(-0.095 * hs, -0.13 * hs)),
        ]);
        hairParts.push(new THREE.Mesh(taperTube(curve, 0.022 * hs, 0.006 * hs), mHairTex));
        const tie = new THREE.Mesh(new THREE.TorusGeometry(0.02 * hs, 0.005 * hs, 6, 16), mHelmetDark);
        tie.position.copy(p0.clone().add(V(-0.012 * hs, -0.002 * hs)));
        tie.rotation.y = Math.PI / 2;
        hairParts.push(tie);
      }
    }
    if (look.beard !== 'none') {
      const full = look.beard === 'full';
      const mBeard = full
        ? mHairTex
        : lam('#ffffff', { map: stubbleTexture(look.hairColor), transparent: true, depthWrite: false });
      hairParts.push(onHead(beardGeometry(full), mBeard));
      if (full) {
        // moustache qui rejoint la barbe aux commissures
        const pts = [-0.62, -0.3, 0, 0.3, 0.62].map((phi) => headPt(0.6 * Math.PI + 0.05 * Math.PI * Math.abs(phi), phi, 1.035));
        hairParts.push(new THREE.Mesh(taperTube(new THREE.CatmullRomCurve3(pts), 0.009 * hs, 0.006 * hs, 16, 8), mHair));
      }
    }
    if (hairParts.length) this.body.add(...hairParts);
    this.headParts.push(...hairParts);

    // casque (lignes inspirées des casques Specialized : Prevail, Evade, TT5)
    const helmetParts: THREE.Object3D[] = [];
    const mVent = lam('#0d0e10');
    /** aération : fente sombre posée sur la coque, au point (x, z) de la calotte unité */
    const vent = (shell: THREE.Object3D, x: number, z: number, len: number, wid: number) => {
      const y = Math.sqrt(Math.max(0.02, 1 - x * x - z * z));
      const n = new THREE.Vector3(x, y, z).normalize();
      const m = new THREE.Mesh(UNIT_SPHERE, mVent);
      m.position.copy(n).multiplyScalar(0.972);
      m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), n);
      m.scale.set(len, 0.034, wid);
      shell.add(m);
    };
    if (look.helmetType === 'tt') {
      // TT5 : coque lisse à queue courte, posée à plat dans l'axe du dos, visière enveloppante
      const shell = new THREE.Group();
      shell.position.copy(headC).add(V(-0.014 * hs, 0.042 * hs));
      shell.scale.set(0.148 * hs, 0.104 * hs, 0.112 * hs);
      shell.rotation.z = 0.12 + Math.max(0, ta - 0.2) * 0.6;
      shell.add(new THREE.Mesh(G.ttShell, mHelmet), new THREE.Mesh(G.ttEdge, mHelmetDark));
      for (const z of [-0.22, 0.22]) vent(shell, 0.82, z, 0.09, 0.08); // prises d'air frontales
      vent(shell, -0.9, 0, 0.18, 0.12); // sortie d'air arrière
      helmetParts.push(shell);
      const visor = new THREE.Mesh(G.lensShield, mLens); // visière du casque CLM
      visor.scale.set(0.106 * hs, 0.072 * hs, 0.106 * hs);
      visor.position.copy(headC).add(V(0.008 * hs, 0.002 * hs));
      helmetParts.push(visor);
    } else {
      const aero = look.helmetType === 'aero';
      // la coque est un groupe à l'échelle de la tête : les aérations s'y placent en coordonnées unité
      const shell = new THREE.Group();
      shell.position.copy(headC).add(V(-0.016 * hs, 0.05 * hs));
      shell.scale.set((aero ? 0.15 : 0.145) * hs, (aero ? 0.098 : 0.104) * hs, (aero ? 0.108 : 0.112) * hs);
      shell.rotation.z = 0.3; // l'avant remonte au-dessus des sourcils, l'arrière descend sur la nuque
      shell.add(new THREE.Mesh(aero ? G.aeroShell : G.helmetShell, mHelmet), new THREE.Mesh(aero ? G.aeroEdge : G.helmetEdge, mHelmetDark));
      if (aero) {
        // Evade : coque lisse, trois entrées d'air à l'avant, deux sorties à l'arrière
        for (const z of [-0.34, 0, 0.34]) vent(shell, 0.74, z, 0.15, 0.09);
        for (const z of [-0.26, 0.26]) vent(shell, -0.55, z, 0.12, 0.07);
        vent(shell, 0.05, 0, 0.38, 0.05); // canal central
      } else {
        // Prevail : grandes fentes longitudinales réparties sur toute la calotte
        for (const z of [-0.62, -0.36, -0.12, 0.12, 0.36, 0.62]) {
          const edge = Math.abs(z) > 0.5;
          vent(shell, 0.42, z, edge ? 0.2 : 0.26, 0.095);
          vent(shell, -0.2, z * 1.02, edge ? 0.22 : 0.3, 0.095);
        }
        for (const z of [-0.2, 0.2]) vent(shell, -0.68, z, 0.14, 0.08);
        for (const z of [-0.42, -0.14, 0.14, 0.42]) vent(shell, 0.8, z, 0.1, 0.11); // ouïes du front
      }
      // molette de serrage à l'arrière
      const dial = new THREE.Mesh(G.dial, mHelmetDark);
      dial.position.set(aero ? -1.5 : -0.98, aero ? -0.48 : -0.32, 0);
      dial.rotation.z = Math.PI / 2;
      dial.scale.set(0.16, 0.12, 0.16);
      shell.add(dial);
      helmetParts.push(shell);
    }
    // jugulaires
    for (const side of [-1, 1]) {
      const strap = new THREE.Mesh(UNIT_CYL, mHelmetDark);
      place(strap, headC.clone().add(V(-0.01 * hs, 0.02 * hs, side * 0.083 * hs)), headC.clone().add(V(0.04 * hs, -0.11 * hs, side * 0.025 * hs)), 0.003);
      helmetParts.push(strap);
    }
    // lunettes de sport : verre selon le modèle, monture sur le haut du verre, branches épaisses
    // qui s'affinent jusqu'au-dessus de l'oreille
    if (look.glasses && look.helmetType !== 'tt') {
      const model: GlassesModel = look.glassesModel ?? 'shield';
      const geo = model === 'shield' ? G.lensShield : model === 'halfrim' ? G.lensHalfrim : G.lensWrap;
      const sc = V(0.097 * hs, (model === 'shield' ? 0.058 : model === 'halfrim' ? 0.05 : 0.042) * hs, 0.093 * hs);
      const c0 = headC.clone().add(V(0.013 * hs, (model === 'shield' ? 0.008 : 0.014) * hs));
      const glass = new THREE.Mesh(geo, mLens);
      glass.scale.copy(sc);
      glass.position.copy(c0);
      helmetParts.push(glass);
      // point du bord haut du verre à l'angle a (même déformation que lensGeometry)
      const shape = LENS_SHAPES[model];
      const edge = (ang: number, yOff = 0) => {
        const u = Math.abs(ang) / 1.25;
        const r = 1.015 * (1 + 0.06 * (1 - 1));
        return V(c0.x + Math.cos(ang) * sc.x * r, c0.y + (shape.top(ang, u) + yOff) * sc.y, c0.z + Math.sin(ang) * sc.z * r);
      };
      const rimPts: THREE.Vector3[] = [];
      for (let k = 0; k <= 24; k++) rimPts.push(edge(-1.25 + (2.5 * k) / 24, 0.02));
      const rimR = model === 'wrap' ? 0.0026 : 0.0036;
      helmetParts.push(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(rimPts), 48, rimR, 6), mGlassFrame));
      for (const side of [-1, 1]) {
        // charnière et branche : épaisse à l'avant, fine au-dessus de l'oreille
        const hinge = edge(side * 1.25, -0.15);
        const temple = new THREE.CatmullRomCurve3([
          hinge,
          headC.clone().add(V(-0.01 * hs, 0.018 * hs, side * 0.088 * hs)),
          headC.clone().add(V(-0.055 * hs, 0.006 * hs, side * 0.087 * hs)),
        ]);
        const tg = new THREE.TubeGeometry(temple, 16, 0.0045, 6);
        // effilement : rayon divisé par deux vers l'arrière
        const p = tg.getAttribute('position');
        const ctr = new THREE.Vector3();
        for (let i = 0; i < p.count; i++) {
          const ring = Math.floor(i / 7), t = ring / 16;
          temple.getPoint(t, ctr);
          const k = 1 - 0.5 * t;
          p.setXYZ(i, ctr.x + (p.getX(i) - ctr.x) * k, ctr.y + (p.getY(i) - ctr.y) * k * 1.6, ctr.z + (p.getZ(i) - ctr.z) * k);
        }
        tg.computeVertexNormals();
        helmetParts.push(new THREE.Mesh(tg, mGlassFrame));
        // embout de monture à l'extrémité du verre (écran et demi-cerclage)
        if (model !== 'wrap') helmetParts.push(blob(mGlassFrame, hinge, 0.008, 0.012, 0.006));
      }
      // plaquettes de nez
      helmetParts.push(blob(lam('#8d9297', { transparent: true, opacity: 0.55 }), c0.clone().add(V(sc.x * 0.97, -0.36 * sc.y)), 0.004, 0.006, 0.009));
    }
    if (helmetParts.length) this.body.add(...helmetParts);
    this.headParts.push(...helmetParts);

    // bras : surface continue épaule → coude → main, manche par-dessus
    const longSleeves = look.sleeves === 'long';
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1;
      const sh = V(shoulder.x - 0.01 * s, shoulder.y - 0.035 * s, side * 0.185 * s * (1 + 0.1 * build));
      const hand = hands[i].clone();
      const elbow = elbows[i] ?? solve2(sh, hand, upperArm, foreArm, -1).setZ(side * 0.235 * s);
      const ur = 0.046 * s * wm, fr = 0.038 * s * wm;
      // épaule : arrondi discret, rentré dans le buste (plus d'« épaulette »)
      this.body.add(blob(mShoulder, sh.clone().add(V(0, -0.004 * s, -side * 0.012 * s)), 0.052 * s * wm, 0.05 * s * wm, 0.048 * s * wm));
      const path = new LimbPath().set(sh, elbow, hand, 0.042 * s * wm);
      const L1 = path.l1, L = path.length;
      const radius = (d: number) => (d < L1 ? ur * rAt(UPPER_ARM, d / L1) : fr * rAt(FOREARM, (d - L1) / path.l2));
      const shift = (d: number) => (d < L1 ? 0.12 * ur * bump(d / L1, 0.45, 0.25) : 0);
      const skin = new FlexTube(mSkin, seg(28, 16), seg(14, 7));
      skin.update(path, 0, L - 0.01, radius, shift);
      const sleeve = new FlexTube(mSleeveCuff, seg(14, 8), seg(14, 7));
      sleeve.update(path, 0, longSleeves ? L - 0.03 : 0.55 * L1, radius, shift, 1.1);
      this.body.add(skin.mesh, sleeve.mesh);
      // main (gant) et doigts
      const mHand = look.gloves === 'none' ? mSkin : mGlove;
      this.body.add(blob(mHand, hand.clone().add(V(0.012, 0.0)), 0.048 * s, 0.03 * s, 0.035 * s));
      const fingers = blob(look.gloves === 'mitts' ? mSkin : mHand, hand.clone().add(V(0.045 * s, -0.022 * s)), 0.022 * s, 0.03 * s, 0.03 * s);
      this.body.add(fingers);
    }

    // jambes (mises à jour à chaque image) : surface continue, cuissard et chaussettes par-dessus
    this.sockFrom = look.sockHeight === 'high' ? 0.45 : look.sockHeight === 'mid' ? 0.7 : 0.86;
    mShorts.side = THREE.DoubleSide;
    mSock.side = THREE.DoubleSide;
    for (const side of [-1, 1]) {
      const skin = new FlexTube(mSkin, seg(40, 22), seg(16, 8));
      const shorts = new FlexTube(mShorts, seg(16, 9), seg(16, 8));
      const sock = new FlexTube(mSock, seg(14, 7), seg(16, 8));
      const overshoe = look.overshoes ? new FlexTube(mShoe, 4, seg(16, 7)) : null;
      const ankle = blob(look.overshoes ? mShoe : mSock, V(0, 0), 1, 1, 1);
      // chaussure : repère local centré sur l'axe de la pédale
      const foot = new THREE.Group();
      foot.add(blob(mShoe, V(-0.022 * s, 0.038), 0.135 * s, 0.042, 0.047 * s));
      foot.add(blob(mShoe, V(-0.13 * s, 0.05), 0.04 * s, 0.045, 0.045 * s)); // talon renforcé
      foot.add(box(mSole, V(-0.022 * s, 0.006), 0.27 * s, 0.014, 0.088 * s));
      if (!look.overshoes) {
        // deux molettes de serrage sur le dessus
        for (const [dx, dy] of [[-0.055, 0.074], [0.02, 0.068]] as const) {
          const d = new THREE.Mesh(G.dial, mDial);
          d.position.set(dx * s, dy, 0.012 * side);
          d.scale.set(0.013, 0.008, 0.013);
          d.rotation.z = -0.2;
          foot.add(d);
        }
      }
      foot.add(box(mBlack, V(0.005, -0.006), 0.085, 0.01, 0.06)); // pédale
      this.body.add(skin.mesh, shorts.mesh, sock.mesh, ankle, foot);
      if (overshoe) this.body.add(overshoe.mesh);
      this.legs.push({ side, path: new LimbPath(), skin, shorts, sock, overshoe, ankle, foot });
    }

    // repères pour les caméras
    this.eye.copy(headC).add(V(0.09 * hs, 0.05 * hs));
    this.chest.copy(shoulder).add(V(0.05 * s, -0.06 * s));
    // points clés pour le modèle allégé des coureurs lointains (render/riderLow.ts)
    this.pose = {
      hip: this.hip.clone(), shoulder: shoulder.clone(), head: headC.clone(), headR: 0.11 * hs,
      hand: hands.length ? hands.reduce((a, h) => a.add(h), V(0, 0)).multiplyScalar(1 / hands.length).setZ(0) : shoulder.clone(),
      bb: bb.clone(), R, wheelbase, thigh: this.thighLen, shin: this.shinLen, s, limb: wm,
    };

    // Ombre portée simplifiée (disque sombre au sol), utile en extérieur.
    const mShadow = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.28, depthWrite: false });
    own.push(mShadow);
    this.shadow = new THREE.Mesh(new THREE.CircleGeometry(1, 20).rotateX(-Math.PI / 2).scale(0.85, 1, 0.32), mShadow);
    this.shadow.position.set(wheelbase / 2, 0.03, 0);
    this.shadow.visible = !opts.trainer;
    this.root.add(this.shadow);

    if (opts.standing) {
      // cycliste seul : le vélo est dessiné à part (vélo exposé du mode configuration)
      for (const o of this.body.children.slice(0, riderStart)) this.body.remove(o);
    }
    if (opts.bikeOnly) {
      // vélo seul (accroché au mur de l'atelier) : on retire le cycliste
      for (const o of this.body.children.slice(riderStart)) this.body.remove(o);
      this.legs = [];
      this.headParts.length = 0;
    }
    this.update(0, 0);
    // Fusion des pièces fixes par matériau : ~15 appels de dessin au lieu de ~100 par avatar.
    const keepApart = new Set<THREE.Object3D>(this.headParts);
    for (const l of this.legs) [l.skin.mesh, l.shorts.mesh, l.sock.mesh, l.overshoe?.mesh, l.ankle, l.foot].forEach((o) => o && keepApart.add(o));
    mergeStatic(bike, keepApart);
    mergeStatic(this.body, keepApart);
    this.root.traverse((o) => {
      if (o instanceof THREE.Mesh && o !== this.shadow) o.castShadow = true;
    });
    FACET = false;
  }

  /** Bascule de la chaussure (rad, + = pointe vers le bas) selon l'angle du pédalier. */
  private static pitch(a: number): number {
    return 0.18 + 0.15 * Math.cos(a - 0.6);
  }

  /** Position de la pédale (angle 0 = pédale droite en bas). */
  private pedalAt(bb: THREE.Vector3, a: number, z: number): THREE.Vector3 {
    return V(bb.x - Math.sin(a) * CRANK, bb.y - Math.cos(a) * CRANK, z);
  }

  /** Position de la cheville : en arrière et au-dessus de l'axe de pédale, selon la bascule du pied. */
  private ankleAt(bb: THREE.Vector3, a: number, z: number): THREE.Vector3 {
    const p = this.pedalAt(bb, a, z);
    const d = -RiderModel.pitch(a);
    const ox = -0.09 * (this.s ?? 1), oy = 0.085;
    return V(p.x + ox * Math.cos(d) - oy * Math.sin(d), p.y + ox * Math.sin(d) + oy * Math.cos(d), z);
  }

  /** Articulation de la hanche, 8 cm au-dessus de la selle placée à la distance d sur le tube de selle. */
  private hipFor(bb: THREE.Vector3, stDir: THREE.Vector3, d: number, fwd: number): THREE.Vector3 {
    return bb.clone().addScaledVector(stDir, d).add(V(0.025 * (this.s ?? 1) + fwd, 0.08 * (this.s ?? 1)));
  }

  /** Anime le pédalage (cadence en tr/min) et la rotation des roues (vitesse en m/s). */
  update(dt: number, cadence: number, speed = 0): void {
    this.crankAngle += (cadence / 60) * Math.PI * 2 * dt;
    this.crank.rotation.z = -this.crankAngle;
    for (const w of this.wheels) w.rotation.z -= (speed / (w.position.y || 0.34)) * dt;
    const s = this.s, wm = this.limbR;
    for (const leg of this.legs) {
      const a = this.crankAngle + (leg.side > 0 ? 0 : Math.PI);
      const z = this.standing ? leg.side * 0.11 * s : leg.side * Q;
      // debout : pieds à plat au sol sous la hanche ; sinon sur les pédales
      const pedal = this.standing ? V(this.hip.x + 0.07 * s, 0.006, z) : this.pedalAt(this.bb, a, z);
      const ankle = this.standing ? V(this.hip.x + 0.005, 0.085, z) : this.ankleAt(this.bb, a, z);
      const hip = V(this.hip.x, this.hip.y, leg.side * 0.095 * s * wm);
      const knee = solve2(hip, ankle, this.thighLen, this.shinLen, 1);
      knee.z = leg.side * 0.105 * s * wm;
      const path = leg.path.set(hip, knee, ankle, 0.062 * s * wm);
      const L1 = path.l1, L2 = path.l2, L = path.length;
      const Rt = 0.074 * s * wm, Rc = 0.057 * s * wm;
      // rayon anatomique : cuisse qui s'affine, genou, mollet bombé, cheville fine
      const radius = (d: number) => (d < L1 ? Rt * rAt(THIGH, d / L1) : Rc * rAt(CALF, (d - L1) / L2));
      // décalage : quadriceps et rotule vers l'avant, mollet vers l'arrière
      const shift = (d: number) =>
        d < L1
          ? 0.1 * Rt * bump(d / L1, 0.45, 0.25) + 0.22 * Rc * bump(d - L1, 0, 0.03)
          : 0.22 * Rc * bump(d - L1, 0, 0.03) - 0.24 * Rc * bump((d - L1) / L2, 0.28, 0.16);
      leg.skin.update(path, 0, L, radius, shift);
      leg.shorts.update(path, 0, 0.8 * L1, radius, shift, 1.06);
      leg.sock.update(path, L1 + this.sockFrom * L2, L, radius, shift, 1.07);
      leg.overshoe?.update(path, L1 + 0.82 * L2, L, radius, shift, 1.15);
      leg.ankle.position.copy(ankle);
      leg.ankle.scale.setScalar(0.031 * s);
      leg.foot.position.copy(pedal);
      leg.foot.rotation.z = this.standing ? 0 : -RiderModel.pitch(a);
    }
  }

  /** Inclinaison du vélo selon la pente (fraction). */
  setGrade(grade: number): void {
    this.body.rotation.z = Math.atan(grade);
  }

  /** Disque d'ombre simplifié (inutile quand le soleil projette de vraies ombres). */
  setBlobShadow(v: boolean): void {
    this.shadow.visible = v;
  }

  setHeadVisible(v: boolean): void {
    for (const o of this.headParts) o.visible = v;
  }

  dispose(): void {
    this.root.traverse((o) => {
      if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) {
        if (!SHARED.has(o.geometry)) o.geometry.dispose();
        const m = o.material as THREE.Material & { map?: THREE.Texture | null };
        if (m.map && !KEEP_TEX.has(m.map)) m.map.dispose();
        m.dispose();
      }
    });
  }
}
