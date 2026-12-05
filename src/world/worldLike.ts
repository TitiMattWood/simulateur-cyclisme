/**
 * Interface commune aux deux « mondes » que la sortie (RideView) sait piloter :
 *  - `WorldStreamer` : vraies données IGN (relief, sol, bâtiments, routes), dans les 2 cartes ;
 *  - `SimStreamer` : monde entièrement simulé (terrain procédural + décor), hors des cartes.
 *
 * RideView n'utilise que ces membres : il peut donc ignorer lequel des deux il manipule.
 */
import type * as THREE from 'three';
import type { Track } from '../geo/track';

export interface WorldLike {
  /** groupe Three.js ajouté à la scène */
  readonly group: THREE.Group;
  /** nombre de tuiles proches prêtes (écran de chargement) */
  readonly readyNear: number;
  /** à appeler à chaque image avec la position du cycliste et sa distance sur le tracé */
  update(x: number, z: number, dist: number, force?: boolean): void;
  /** une tuile proche construite couvre-t-elle ce point ? */
  hasNear(x: number, z: number): boolean;
  /** altitude du sol à cette position (null si inconnue) */
  groundAt(x: number, z: number): number | null;
  /** change le tracé suivi (le trajet libre remplace son point de départ par le vrai chemin) */
  setTrack(track: Track): void;
  /** un bâtiment se trouve-t-il entre deux points ? (placement des caméras TV) */
  blocked(a: THREE.Vector3, b: THREE.Vector3): boolean;
  /** libère toutes les tuiles */
  disposeAll(): void;
}
