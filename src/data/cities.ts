/**
 * Villes françaises servant de villes-étapes au Tour de France (nom + coordonnées réelles).
 * Le `terrain` oriente le type d'étape (plat, vallonné, montagne) ; le circuit de chaque étape
 * est ensuite généré sur les vraies routes IGN autour de la ville (repli en monde simulé si besoin).
 */
export type Terrain = 'flat' | 'hilly' | 'mountain';

export interface City {
  name: string;
  lat: number;
  lon: number;
  terrain: Terrain;
}

export const CITIES: City[] = [
  // Plaines et bord de mer
  { name: 'Lille', lat: 50.63, lon: 3.06, terrain: 'flat' },
  { name: 'Amiens', lat: 49.89, lon: 2.30, terrain: 'flat' },
  { name: 'Rouen', lat: 49.44, lon: 1.10, terrain: 'flat' },
  { name: 'Tours', lat: 47.39, lon: 0.69, terrain: 'flat' },
  { name: 'Nantes', lat: 47.22, lon: -1.55, terrain: 'flat' },
  { name: 'Bordeaux', lat: 44.84, lon: -0.58, terrain: 'flat' },
  { name: 'Toulouse', lat: 43.60, lon: 1.44, terrain: 'flat' },
  { name: 'Montpellier', lat: 43.61, lon: 3.88, terrain: 'flat' },
  { name: 'Châteauroux', lat: 46.81, lon: 1.69, terrain: 'flat' },
  { name: 'Troyes', lat: 48.30, lon: 4.08, terrain: 'flat' },
  { name: 'Valence', lat: 44.93, lon: 4.89, terrain: 'flat' },
  // Vallonné (moyenne montagne, collines)
  { name: 'Dijon', lat: 47.32, lon: 5.04, terrain: 'hilly' },
  { name: 'Besançon', lat: 47.24, lon: 6.02, terrain: 'hilly' },
  { name: 'Clermont-Ferrand', lat: 45.78, lon: 3.08, terrain: 'hilly' },
  { name: 'Limoges', lat: 45.83, lon: 1.26, terrain: 'hilly' },
  { name: 'Saint-Étienne', lat: 45.44, lon: 4.39, terrain: 'hilly' },
  { name: 'Épernay', lat: 49.04, lon: 3.96, terrain: 'hilly' },
  { name: 'Mâcon', lat: 46.31, lon: 4.83, terrain: 'hilly' },
  { name: 'Nice', lat: 43.70, lon: 7.27, terrain: 'hilly' },
  // Haute montagne (Alpes, Pyrénées)
  { name: "L'Alpe d'Huez", lat: 45.09, lon: 6.07, terrain: 'mountain' },
  { name: 'Briançon', lat: 44.90, lon: 6.63, terrain: 'mountain' },
  { name: 'Gap', lat: 44.56, lon: 6.08, terrain: 'mountain' },
  { name: 'Chamonix', lat: 45.92, lon: 6.87, terrain: 'mountain' },
  { name: 'Tignes', lat: 45.47, lon: 6.91, terrain: 'mountain' },
  { name: 'Morzine', lat: 46.18, lon: 6.71, terrain: 'mountain' },
  { name: 'Le Grand-Bornand', lat: 45.94, lon: 6.43, terrain: 'mountain' },
  { name: 'Pau', lat: 43.30, lon: -0.37, terrain: 'mountain' },
  { name: 'Bagnères-de-Luchon', lat: 42.79, lon: 0.59, terrain: 'mountain' },
];

/** Ville finale emblématique (Champs-Élysées). */
export const FINAL_CITY: City = { name: 'Paris Champs-Élysées', lat: 48.87, lon: 2.31, terrain: 'flat' };
