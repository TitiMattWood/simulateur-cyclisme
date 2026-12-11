/**
 * Sortie en cours : assemble le monde 3D, la physique, les capteurs, l'enregistrement
 * et le tableau de bord. C'est la « boucle de jeu » appelée à chaque image.
 *
 * Deux modes :
 *  - parcours GPX : tracé fixe, du départ à l'arrivée ;
 *  - trajet libre : on roule où l'on veut sur le réseau routier réel, en choisissant
 *    sa direction à chaque carrefour (← / →) ou en faisant demi-tour (U).
 */
import * as THREE from 'three';
import type { View } from '../render/engine';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { RiderLow } from '../render/riderLow';
import { RiderModel } from '../render/riderModel';
import { aiLook } from './ai/looks';
import { teamById } from '../data/teams';
import { Peloton, type RankEntry, type PelotonEnv, type TeamOrder } from './ai/peloton';
import { defaultSetup, WIND_SPEED, type RideSetup } from './setup';
import type { RiderRecord } from './ai/roster';
import { assembleStageScore, teamTimeOrder, type ScoringPoint, type StageScore } from './tour';
import { sunPosition, skyLook, type SkyWeather } from '../world/daylight';
import { fetchWeather, windVector } from '../geo/weather';
import { RaceHud } from '../ui/raceHud';
import { SoundManager } from '../audio/sound';
import { Speaker } from '../audio/speaker';
import { DirectorSportif, gotDropped } from './ai/coach';
import { Crowd, crowdPlacements } from '../render/crowd';
import { RaceVehicles, convoyLayout } from '../render/vehicles';
import { SignSprints, SPRINT_DISTANCE, SPRINT_XP } from './signSprint';
import { lookFromProfile, type RiderLook } from '../render/look';
import { CameraRig, CAM_MODES, type CamMode } from '../render/cameras';
import { RouteIndex, emptySample, SURFACES, type Route, type RouteSample } from '../geo/route';
import type { Track } from '../geo/track';
import { LocalProjection } from '../geo/projection';
import { fetchRouteElevation } from '../geo/ign';
import { WorldStreamer } from '../world/streamer';
import { SimStreamer } from '../world/simStreamer';
import type { WorldLike } from '../world/worldLike';
import { RouteMesh } from '../world/routeMesh';
import { RoadNetwork } from '../world/roads';
import { Landmarks } from '../world/landmarks';
import { OpenPath } from './openPath';
import { RiderDynamics, buildParams, airDensity, crrFor, type PhysicsParams } from '../physics/model';
import { GearBox, virtualFactor, cadenceFor } from '../physics/gears';
import { simulationParams } from '../physics/trainerSim';
import type { DeviceManager } from '../devices/manager';
import { Recorder, type RideSummary, type Sample } from './recorder';
import { Hud } from '../ui/hud';
import type { Profile } from '../storage/store';
import type { QualityPreset } from '../config';
import { t, type I18nKey } from '../i18n';

/** Tremplin de départ du CLM : hauteur de la plateforme (m) et longueur de la rampe de descente (m). */
const RAMP_H = 1.3;
const RAMP_L = 4.4;
/** Écart latéral (m) entre l'assistant de départ et l'axe du vélo (comme au garage). */
const HOLD_Z = 0.42;

export type RideState = 'loading' | 'riding' | 'paused' | 'finished';

export type RideSource =
  | { kind: 'gpx'; route: Route; world: 'ign' | 'sim' }
  | { kind: 'open'; name: string; lat: number; lon: number };

export interface RideCallbacks {
  onPauseMenu(): void;
  /** ranking : classement final (course ou groupe), vide en sortie libre ;
   *  stageScores : scores détaillés de l'étape (tour à étapes seulement) */
  onFinish(summary: RideSummary, samples: Sample[], ranking: RankEntry[], stageScores?: StageScore[]): void;
  /** portrait (« photo de profil ») d'un coureur, rendu depuis son modèle 3D */
  portrait?(look: RiderLook): string;
  /** l'utilisateur a basculé le son / le speaker / le directeur sportif en sortie (pour mémoriser) */
  onAmbiance?(sound: boolean, announcer: boolean, coach: boolean): void;
}

/** Contexte « tour à étapes » : roster fixe (fatigue reportée) et points à enjeu de l'étape. */
export interface RaceContext {
  roster: RiderRecord[];
  scoring: ScoringPoint[];
  /** contre-la-montre par équipe (les équipes partent groupées, chrono au Nᵉ coureur) */
  ttt?: boolean;
}

/** Tracé provisoire du trajet libre : le point de départ, le temps de charger les routes. */
class StartPoint implements Track {
  readonly open = true;
  readonly length = Infinity;
  constructor(readonly name: string, readonly proj: LocalProjection) {}
  sampleAt(d: number, out: RouteSample = emptySample()): RouteSample {
    out.x = 0;
    out.z = 0;
    out.dist = d;
    out.lat = this.proj.lat0;
    out.lon = this.proj.lon0;
    return out;
  }
}

export class RideView implements View {
  readonly scene = new THREE.Scene();
  readonly rig = new CameraRig();
  get camera(): THREE.PerspectiveCamera {
    return this.rig.camera;
  }
  state: RideState = 'loading';
  dist = 0;
  elapsed = 0;
  /** transmission virtuelle (si le changement de vitesse virtuel est actif) */
  readonly gears: GearBox;

  private track: Track;
  private route: Route | null = null;
  private path: OpenPath | null = null;
  private net: RoadNetwork;
  private index: RouteIndex | null = null;
  private world!: WorldLike;
  private routeMesh: RouteMesh | null = null;
  private landmarks: Landmarks;
  private rider: RiderModel;
  private dyn: RiderDynamics;
  private params: PhysicsParams;
  private recorder = new Recorder();
  private hud: Hud | null = null;
  private sky: Sky;
  private sun: THREE.DirectionalLight;
  private hemi!: THREE.HemisphereLight;
  /** direction du soleil (vers le soleil) */
  private sunDir = new THREE.Vector3(-0.45, 0.62, 0.35).normalize();
  /** coordonnées de la sortie (pour l'heure solaire et la météo) */
  private lat = 48.85;
  private lon = 2.35;
  private disposed = false;
  private weatherAbort = new AbortController();
  /** halo léger en extérieur (reflets du soleil sur les jantes, ciel) */
  readonly bloom = { strength: 0.18, radius: 0.4, threshold: 1.6 };
  readonly exposure = 0.78;
  private horizon = new THREE.Color('#b9d0e6');
  private sample = emptySample();
  private sample2 = emptySample();
  private preview: Array<{ model: RiderModel; offset: number; lateral: number }> = [];
  /** coureurs IA (groupe ou course) et leurs avatars */
  private peloton: Peloton | null = null;
  private aiModels: RiderModel[] = [];
  private aiLod: number[] = [];
  /** modèles allégés des coureurs IA, et lequel des deux modèles est affiché */
  private aiLow: RiderLow[] = [];
  private aiFull: boolean[] = [];
  /** temps depuis le dernier changement de modèle, par coureur */
  private aiSwitchT: number[] = [];
  /** portraits des coureurs IA (même ordre que peloton.riders) et du joueur */
  private aiPortraits: string[] = [];
  private playerPortrait = '';
  private raceHud: RaceHud | null = null;
  private pelEnv: PelotonEnv | null = null;
  /** vent dans le repère du monde (m/s, direction vers laquelle il souffle) */
  private wind = { x: 0, z: 0 };
  /** abri du joueur (1 = aucun) */
  private playerDraft = 1;
  /** décalage latéral du joueur (placement automatique dans l'abri en groupe/course) */
  private playerLateral = 0;
  private finishTime: number | null = null;
  /** contre-la-montre : secondes de décompte restantes sur la rampe (0 = parti) */
  private startHold = 0;
  /** tremplin de départ du CLM (null hors CLM) et distance de son sommet */
  private startRamp: THREE.Group | null = null;
  private rampBase = 0;
  /** assistant qui tient le vélo sur la rampe (vrai cycliste debout) et l'avancement du lâcher (0→1) */
  private holder: RiderModel | null = null;
  private holderT = 0;
  private holderBasePos = new THREE.Vector3();
  private holderBaseRot = 0;
  /** distance d'arrivée d'une course en trajet libre */
  private raceFinish: number | null = null;
  /** tour à étapes : passages aux points à enjeu (sprints intermédiaires, sommets), dans l'ordre */
  private crossed: { kind: 'sprint' | 'kom'; dist: number; order: string[]; done: Set<string> }[] = [];
  /** ambiance : son procédural, speaker (voix) et public au bord de la route */
  private sound: SoundManager | null = null;
  private speaker: Speaker | null = null;
  private crowd: Crowd | null = null;
  private vehicles: RaceVehicles | null = null;
  /** directeur sportif (coach dans l'oreillette), en course seulement */
  private coach: DirectorSportif | null = null;
  /** le DS a-t-il annoncé les objectifs au départ ? + cumul de puissance pour le bilan */
  private coachBriefed = false;
  private coachPowerSum = 0;
  private coachTime = 0;
  private coachDropped = false;
  /** dernière place connue du joueur (pour détecter une remontée) */
  private coachLastRank = 99;
  /** secondes restantes où une attaque adverse est « chaude » (pour la cible de watts) */
  private coachAttackT = 0;
  /** texte des objectifs (préparé une fois) et dernière sortie de coach.update pour le HUD */
  private coachObjText = '';
  private coachTargetW = 0;
  private coachWbal = 1;
  /** dernière seconde entière passée au décompte (pour ne biper qu'une fois par seconde) */
  private lastCountSec = -1;
  /** le « dernier kilomètre » a-t-il déjà été annoncé ? */
  private finalKmSaid = false;
  /** sprints pancartes (sortie en groupe) */
  private sprints: SignSprints | null = null;
  private signModels = new Map<number, THREE.Group>();
  /** XP gagnés en plus de la sortie (sprints) */
  private bonusXp = 0;
  /** nombre de sprints pancartes gagnés */
  sprintWins = 0;
  private power3: number[] = [];
  private live = { power: 0, cadence: 0, hr: 0, source: 'demo' as 'ble' | 'demo' };
  private trainerTimer = 0;
  private hudTimer = 0;
  private ascent = 0;
  private lastEle: number | null = null;
  private keyDown = (e: KeyboardEvent) => this.onKey(e, true);
  private keyUp = (e: KeyboardEvent) => this.onKey(e, false);

  constructor(
    private readonly source: RideSource,
    private readonly profile: Profile,
    private readonly devices: DeviceManager,
    private readonly q: QualityPreset,
    private readonly overlay: HTMLElement,
    private readonly cb: RideCallbacks,
    private readonly setup: RideSetup = defaultSetup(),
    private readonly raceCtx?: RaceContext,
  ) {
    const s = this.scene;
    // Ciel physique (diffusion de Rayleigh/Mie) : bleu profond en haut, horizon laiteux, soleil.
    this.sky = new Sky();
    const su = this.sky.material.uniforms;
    su.turbidity.value = 3.5;
    su.rayleigh.value = 2.4;
    su.mieCoefficient.value = 0.004;
    su.mieDirectionalG.value = 0.85;
    su.sunPosition.value.copy(this.sunDir);
    // Le ciel de three.js est calibré pour une exposition ≈ 0,5 : on l'atténue pour notre réglage.
    this.sky.material.fragmentShader = this.sky.material.fragmentShader.replace(
      'gl_FragColor = vec4( retColor, 1.0 );', 'gl_FragColor = vec4( retColor * 0.42, 1.0 );');
    this.sky.material.depthWrite = false;
    this.sky.material.depthTest = false;
    this.sky.renderOrder = -10;
    this.sky.frustumCulled = false;
    this.sky.scale.setScalar(1000);
    s.add(this.sky);
    s.fog = new THREE.Fog(this.horizon, q.nearRadius * 0.9, q.farRadius * 1.05);
    s.background = this.horizon;
    this.hemi = new THREE.HemisphereLight('#bcd6ff', '#55613a', 0.85);
    s.add(this.hemi);
    // Soleil : il suit le cycliste pour que son ombre (et celle des IA) reste nette.
    this.sun = new THREE.DirectionalLight('#fff0d6', 2.4);
    if (q.rideShadows) {
      this.sun.castShadow = true;
      this.sun.shadow.mapSize.set(2048, 2048);
      const c = this.sun.shadow.camera;
      c.left = -18; c.right = 18; c.top = 18; c.bottom = -18; c.near = 1; c.far = 200;
      this.sun.shadow.bias = -0.0004;
      this.sun.shadow.normalBias = 0.04;
      this.sun.shadow.radius = 2;
    }
    s.add(this.sun, this.sun.target);
    // loin : les monuments (tour Eiffel vue de Cergy) sont à près de 30 km
    this.camera.far = 60000;
    this.camera.updateProjectionMatrix();

    if (source.kind === 'gpx') {
      this.route = source.route;
      this.track = source.route;
    } else {
      this.track = new StartPoint(source.name, new LocalProjection(source.lat, source.lon));
    }
    this.net = new RoadNetwork(this.track.proj);
    this.landmarks = new Landmarks(this.track.proj, this.horizon);
    s.add(this.landmarks.group);

    this.rider = new RiderModel(lookFromProfile(profile));
    this.rider.setBlobShadow(!q.rideShadows);
    s.add(this.rider.root);
    this.params = buildParams({
      weightKg: profile.weightKg, heightCm: profile.heightCm, frame: profile.frame, wheels: profile.wheels, kit: profile.kit,
    });
    this.dyn = new RiderDynamics(this.params);
    this.gears = new GearBox(profile.drivetrain);
  }

  get isOpen(): boolean {
    return this.source.kind === 'open';
  }

  /**
   * Préparation : altitude IGN (parcours GPX), monuments, premières tuiles du monde et,
   * en trajet libre, la route la plus proche du point de départ.
   */
  /** Monde entièrement simulé (parcours GPX hors des 2 cartes) : terrain et décor inventés. */
  private get isSim(): boolean {
    return this.source.kind === 'gpx' && this.source.world === 'sim';
  }

  async prepare(onProgress: (step: I18nKey, p: number) => void): Promise<void> {
    if (this.route) {
      // En monde simulé : pas de données IGN, on garde l'altitude du fichier GPX.
      if (!this.isSim) {
        onProgress('load.elevation', 0);
        try {
          const ele = await fetchRouteElevation(this.route, (p) => onProgress('load.elevation', p));
          this.route.setElevation(ele, 'ign');
        } catch {
          // Hors connexion : on garde l'altitude du fichier GPX s'il en contient une.
        }
      }
      this.index = new RouteIndex(this.route);
      this.routeMesh = new RouteMesh(this.route);
      this.scene.add(this.routeMesh.group);
    }
    onProgress('load.world', 0);
    if (this.isSim) {
      this.world = new SimStreamer(this.track, this.route, this.index, this.q);
    } else {
      await this.landmarks.load().catch(() => undefined);
      this.world = new WorldStreamer(this.track, this.index, this.q, {
        onRoads: (roads) => this.net.ingest(roads),
        onTileBuilt: (b) => this.matchSurfaces(b),
        exclusions: this.landmarks.exclusions,
      });
    }
    this.scene.add(this.world.group);
    const start = this.track.sampleAt(0);
    this.world.update(start.x, start.z, 0, true);

    // Attente des tuiles autour du départ (au plus 40 s).
    const t0 = performance.now();
    const target = 4;
    await new Promise<void>((resolve) => {
      const tick = () => {
        this.world.update(start.x, start.z, 0);
        const ready = this.world.readyNear;
        onProgress('load.world', Math.min(1, ready / target));
        const roadOk = !this.isOpen || (this.world.hasNear(0, 0) && this.net.nearest(0, 0, 600));
        if ((ready >= target && roadOk) || performance.now() - t0 > 40000) resolve();
        else setTimeout(tick, 200);
      };
      tick();
    });
    if (this.source.kind === 'open') {
      const near = this.net.nearest(0, 0, 3000);
      if (!near) throw new Error(t('free.noRoad'));
      this.path = new OpenPath(this.net, this.track.proj, (x, z) => this.world.groundAt(x, z), { edge: near.edge, s: near.s, forward: true }, this.source.name);
      this.track = this.path;
      this.world.setTrack(this.path);
    }
    this.placeRider(0);
    this.routeMesh?.update(0);
    this.hud = new Hud(this.overlay, this.track, this.path ? { net: this.net, path: this.path } : null);
    this.setupWindAndAi();
    this.initWeatherAndDaylight();
    window.addEventListener('keydown', this.keyDown);
    window.addEventListener('keyup', this.keyUp);
    this.state = 'riding';
  }

  /**
   * Éclairage selon l'heure locale (jour/nuit) tout de suite, puis météo réelle du jour en tâche
   * de fond : couverture nuageuse et pluie sur le ciel, et vent réel en course.
   */
  private initWeatherAndDaylight(): void {
    this.lat = this.track.proj.lat0;
    this.lon = this.track.proj.lon0;
    this.applyDaylight({ cloud: 0, rain: false });
    fetchWeather(this.lat, this.lon, this.weatherAbort.signal).then((w) => {
      if (this.disposed || !w) return;
      this.applyDaylight({ cloud: w.cloud, rain: w.rain });
      // vent réel du jour en course (en balade, on garde le réglage manuel du vent)
      if (this.setup.mode === 'race') {
        const v = windVector(w.windFrom, w.windSpeed);
        this.wind.x = v.x;
        this.wind.z = v.z;
      }
    }).catch(() => undefined);
  }

  /** Applique l'heure solaire + la météo au soleil, à l'ambiance, au ciel et au brouillard. */
  private applyDaylight(w: SkyWeather): void {
    const look = skyLook(sunPosition(new Date(), this.lat, this.lon), w);
    this.sunDir.set(look.sunDir[0], look.sunDir[1], look.sunDir[2]);
    const su = this.sky.material.uniforms;
    su.sunPosition.value.copy(this.sunDir);
    su.turbidity.value = look.turbidity;
    su.rayleigh.value = look.rayleigh;
    su.mieCoefficient.value = look.mie;
    this.sun.color.set(look.sunColor);
    this.sun.intensity = look.sunIntensity;
    this.hemi.color.set(look.hemiSky);
    this.hemi.groundColor.set(look.hemiGround);
    this.hemi.intensity = look.hemiIntensity;
    // éclairage d'ambiance par image (sol, herbe, décor) : fort le jour, très faible la nuit
    this.scene.environmentIntensity = 0.45 * (0.1 + 0.9 * look.daylight);
    this.horizon.set(look.horizon);
    if (this.scene.fog) (this.scene.fog as THREE.Fog).color.copy(this.horizon);
    this.scene.background = this.horizon;
  }

  /**
   * Vent (fixé par rapport à la route au départ) et coureurs IA (groupe ou course).
   */
  private setupWindAndAi(): void {
    const su = this.setup;
    const s0 = this.track.sampleAt(this.dist);
    const w = WIND_SPEED[su.wind];
    // droite de la marche = (−dirZ, dirX) ; « de côté » = vent venant de la gauche
    if (su.windDir === 'head') this.wind = { x: -s0.dirX * w, z: -s0.dirZ * w };
    else if (su.windDir === 'tail') this.wind = { x: s0.dirX * w, z: s0.dirZ * w };
    else this.wind = { x: -s0.dirZ * w, z: s0.dirX * w };
    if (su.mode === 'free') { this.buildAmbiance(); return; }
    if (su.mode === 'race') this.raceFinish = this.track.open ? this.dist + su.raceKm * 1000 : this.track.length;
    const p = this.profile;
    this.peloton = new Peloton(su, p.ftp, p.appearance.style, this.dist, Math.floor(Math.random() * 1e6), { playerTeam: p.teamId, roster: this.raceCtx?.roster, ttt: this.raceCtx?.ttt });
    // contre-la-montre : décompte sur la rampe de départ avant le « top »
    if (this.peloton.tt) { this.startHold = 5; this.buildStartRamp(); }
    // tour à étapes : points à enjeu (distance le long du tracé, départ à 0)
    this.crossed = (this.raceCtx?.scoring ?? []).map((sp) => ({ kind: sp.kind, dist: sp.dist, order: [], done: new Set<string>() }));
    for (const r of this.peloton.riders) {
      const m = new RiderModel(r.look);
      m.setBlobShadow(!this.q.rideShadows);
      m.crankAngle = r.id * 1.3;
      this.scene.add(m.root);
      this.aiModels.push(m);
      // version allégée, affichée quand le coureur est loin de la caméra
      const low = new RiderLow(r.look, m.pose);
      low.crankAngle = m.crankAngle;
      m.root.visible = false;
      this.scene.add(low.root);
      this.aiLow.push(low);
      this.aiFull.push(false);
      this.aiSwitchT.push(1);
      this.aiLod.push(0);
      this.aiPortraits.push(this.cb.portrait?.(r.look) ?? '');
    }
    this.playerPortrait = this.cb.portrait?.(lookFromProfile(p)) ?? '';
    this.pelEnv = {
      road: (d) => {
        const s = this.track.sampleAt(d, this.sample2);
        return { grade: s.grade, ele: s.ele, surface: s.surface, vmax: s.vmax, dirX: s.dirX, dirZ: s.dirZ };
      },
      rho: (ele) => airDensity(ele, 15),
      crr: (frame, surface) => crrFor(frame, surface),
      wind: this.wind,
      finish: this.raceFinish,
    };
    this.raceHud = new RaceHud(this.overlay, (o) => this.issueOrder(o));
    if (su.mode === 'group' && su.signSprints) this.sprints = new SignSprints(this.track, this.net);
    this.buildAmbiance();
  }

  /** Met en place l'ambiance : son procédural, speaker (en course/groupe) et public au bord de la route. */
  private buildAmbiance(): void {
    const su = this.setup;
    this.sound = new SoundManager(su.sound !== false);
    // le speaker n'a de sens que quand il y a une course à commenter
    if (su.mode !== 'free') this.speaker = new Speaker(su.announcer !== false);
    const koms = this.crossed.filter((c) => c.kind === 'kom').map((c) => c.dist);
    const start = this.peloton?.tt ? this.rampBase : 0;
    const finish = this.raceFinish ?? this.track.length;
    const placements = crowdPlacements({
      length: this.track.length, start, finish, koms,
      villages: true, seed: (start * 13 + koms.length * 7) | 0, density: this.q.roadside,
    });
    this.crowd = new Crowd(this.scene, this.track, this.path, placements, this.q.roadside);
    // directeur sportif : courses seulement (pas en balade ni en groupe)
    if (su.mode === 'race' && this.peloton) {
      const stageKind = this.raceCtx?.ttt ? 'ttt' : this.peloton.tt ? 'itt' : 'road';
      this.coach = new DirectorSportif({
        ftp: this.profile.ftp, stageKind, fieldSize: this.peloton.riders.length + 1,
        difficulty: su.difficulty, enabled: su.coach !== false,
      });
      this.coachObjText = this.coach.objectives.map((o) => t(o.labelKey, o.labelParams)).join(' · ');
    }
    // véhicules de course (caravane) : courses sur route uniquement, pas en contre-la-montre
    if (su.mode === 'race' && this.peloton && !this.peloton.tt) {
      const hex = (s?: string) => (s ? parseInt(s.slice(1), 16) : undefined);
      const teamColor = hex(teamById(this.profile.teamId)?.jersey[0]);
      const rivalRec = this.peloton.riders.find((r) => !r.isTeammate && r.record)?.record;
      const rivalColor = hex(rivalRec ? teamById(rivalRec.teamId)?.jersey[0] : undefined);
      this.vehicles = new RaceVehicles(this.scene, this.track, { teamColor, rivalColor });
    }
  }

  /** Panneau d'entrée d'agglomération (blanc à bord rouge, nom de la commune), au bord droit de la route. */
  private makeSign(name: string): THREE.Group {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 220;
    const g = c.getContext('2d')!;
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, 512, 220);
    g.strokeStyle = '#d0202a';
    g.lineWidth = 22;
    g.strokeRect(14, 14, 484, 192);
    g.fillStyle = '#111111';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    let size = 74;
    const label = name.toUpperCase();
    do { g.font = `700 ${size}px "Arial Narrow", Arial, sans-serif`; size -= 4; } while (g.measureText(label).width > 430 && size > 28);
    g.fillText(label, 256, 112);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const grp = new THREE.Group();
    const panelMat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.6 });
    const backMat = new THREE.MeshStandardMaterial({ color: '#c9ccd0', roughness: 0.5, metalness: 0.4 });
    // panneau 1,4 m × 0,6 m, face vers le cycliste qui arrive (−X local)
    const panel = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.6, 1.4), [backMat, panelMat, backMat, backMat, backMat, backMat]);
    panel.position.set(0, 2.1, 0);
    // l'image doit se lire depuis −X : on retourne le panneau
    panel.rotation.y = Math.PI;
    grp.add(panel);
    const post = new THREE.MeshStandardMaterial({ color: '#8d9297', roughness: 0.4, metalness: 0.7 });
    for (const z of [-0.5, 0.5]) {
      const p = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 2.4, 8), post);
      p.position.set(0.03, 1.2, z);
      grp.add(p);
    }
    grp.traverse((o) => { if (o instanceof THREE.Mesh) o.castShadow = true; });
    return grp;
  }

  /** Sprints pancartes : détection, annonce à 300 m, sprint du groupe, vainqueur. */
  private updateSprints(dt: number): void {
    const sp = this.sprints;
    if (!sp || !this.peloton) return;
    sp.update(dt, this.dist);
    const sign = sp.next(this.dist);
    // panneaux visibles : posés au bord droit de la route
    for (const s of sp.signs) {
      if (s.state === 'done' && s.dist < this.dist - 150) {
        const m = this.signModels.get(s.dist);
        if (m) { this.scene.remove(m); this.signModels.delete(s.dist); }
        continue;
      }
      if (!this.signModels.has(s.dist)) {
        const m = this.makeSign(s.name);
        const p = this.track.sampleAt(s.dist, this.sample2);
        const width = this.path ? this.path.edgeAt(s.dist).width : 6;
        const off = width / 2 + 1.2;
        m.position.set(p.x - p.dirZ * off, (this.world?.groundAt(p.x - p.dirZ * off, p.z + p.dirX * off) ?? p.ele), p.z + p.dirX * off);
        m.rotation.y = Math.atan2(-p.dirZ, p.dirX);
        this.scene.add(m);
        this.signModels.set(s.dist, m);
      }
    }
    if (!sign) return;
    const toGo = sign.dist - this.dist;
    if (sign.state === 'ahead' && toGo <= SPRINT_DISTANCE) {
      sign.state = 'sprint';
      this.peloton.startSignSprint(sign.dist);
      this.raceHud?.announce({ key: 'ev.signSprint', name: sign.name });
    }
    if (sign.state === 'sprint') {
      // le premier à passer le panneau gagne
      const ai = this.peloton.riders.filter((r) => r.dist >= sign.dist).sort((a, b) => b.dist - a.dist)[0];
      if (this.dist >= sign.dist && (!ai || ai.dist - sign.dist < this.dist - sign.dist)) {
        sign.state = 'done';
        sign.playerWon = true;
        sign.winner = this.profile.name || t('rep.you');
        this.bonusXp += SPRINT_XP;
        this.sprintWins++;
        this.raceHud?.announce({ key: 'ev.signWon', name: sign.name });
        this.speaker?.event({ key: 'ev.signWon', name: sign.name });
        this.sound?.cheer(0.9);
      } else if (ai) {
        sign.state = 'done';
        sign.winner = ai.name;
        this.raceHud?.announce({ key: 'ev.signLost', name: ai.name });
        this.speaker?.event({ key: 'ev.signLost', name: ai.name });
      }
    }
  }

  /** Vent de face (m/s) et vent de côté (venant de la gauche, m/s) pour une direction de route. */
  private windAt(dirX: number, dirZ: number): { head: number; cross: number } {
    return {
      head: -(this.wind.x * dirX + this.wind.z * dirZ),
      cross: -this.wind.x * dirZ + this.wind.z * dirX,
    };
  }

  /** Tour à étapes : enregistre l'ordre de passage aux sprints intermédiaires et aux sommets. */
  private trackCrossings(): void {
    if (!this.crossed.length || !this.peloton) return;
    for (const c of this.crossed) {
      const newly: { id: string; d: number }[] = [];
      const playerNew = this.dist >= c.dist && !c.done.has('player');
      if (playerNew) newly.push({ id: 'player', d: this.dist });
      for (const r of this.peloton.riders) {
        const id = r.record?.id;
        if (id && r.dist >= c.dist && !c.done.has(id)) newly.push({ id, d: r.dist });
      }
      if (!newly.length) continue;
      newly.sort((a, b) => b.d - a.d); // le plus avancé passe en premier
      for (const n of newly) { c.done.add(n.id); c.order.push(n.id); }
      // ambiance quand le joueur franchit le point à enjeu
      if (playerNew) {
        if (c.kind === 'kom') { this.sound?.bell(); this.sound?.cheer(0.8); this.speaker?.phrase('say.kom', undefined, true); }
        else { this.sound?.cheer(0.6); this.speaker?.phrase('say.sprint', { name: this.profile.name || t('rep.you') }); }
      }
    }
  }

  /** Tour à étapes : scores de l'étape (chrono, points sprint et montagne) pour chaque coureur. */
  private stageScores(): StageScore[] | undefined {
    if (!this.raceCtx || !this.peloton) return undefined;
    const fin = this.raceFinish ?? this.track.length;
    const vEst = 11; // m/s : estime le chrono d'un coureur pas encore arrivé quand l'étape se clôt
    const est = (dist: number): number | null =>
      this.finishTime === null ? null : this.finishTime + Math.max(0, fin - dist) / vEst;
    let order: { id: string; time: number | null }[] = [{ id: 'player', time: this.finishTime }];
    for (const r of this.peloton.riders) {
      if (r.record?.id) order.push({ id: r.record.id, time: r.finishTime ?? est(r.dist) });
    }
    // contre-la-montre par équipe : chacun hérite du chrono du Nᵉ coureur de son équipe
    if (this.raceCtx?.ttt) {
      const teamOf = new Map<string, string>([['player', this.profile.teamId]]);
      for (const r of this.peloton.riders) if (r.record?.id) teamOf.set(r.record.id, r.record.teamId);
      order = teamTimeOrder(order, (id) => teamOf.get(id) ?? id);
    }
    return assembleStageScore(order, this.crossed.map((c) => ({ kind: c.kind, order: c.order })));
  }

  /** Classement en direct (vide en sortie libre). */
  private ranking(): RankEntry[] {
    if (!this.peloton) return [];
    const team = teamById(this.profile.teamId);
    return this.peloton.ranking({
      dist: this.dist, v: this.dyn.v, lateral: this.playerLateral, name: this.profile.name || t('rep.you'),
      finishTime: this.finishTime, team: team?.name ?? '', teamColor: this.profile.jerseyColor,
    }).map((e) => ({ ...e, portrait: e.aiId === null ? this.playerPortrait : this.aiPortraits[e.aiId] ?? '' }));
  }

  /** Parcours GPX : reconnaît le revêtement (bitume, gravier, terre) d'après les routes BD TOPO voisines. */
  private matchSurfaces(b: { x0: number; z0: number; x1: number; z1: number }): void {
    const r = this.route;
    if (!r) return;
    let changed = false;
    for (let i = 0; i < r.n; i++) {
      const x = r.x[i], z = r.z[i];
      if (x < b.x0 || x >= b.x1 || z < b.z0 || z >= b.z1) continue;
      const hit = this.net.nearest(x, z, 8);
      if (!hit) continue;
      const p = this.net.pointAt(hit.edge, hit.s);
      // la route BD TOPO doit aller dans le même sens que le tracé (pas une rue qui croise)
      if (Math.abs(p.dirX * r.dirX[i] + p.dirZ * r.dirZ[i]) < 0.7) continue;
      const code = SURFACES.indexOf(hit.edge.surface);
      if (r.surface[i] !== code) { r.surface[i] = code; changed = true; }
    }
    if (changed) this.routeMesh?.rebuild();
  }

  setCamera(m: CamMode): void {
    this.rig.setMode(m);
  }

  pause(): void {
    if (this.state === 'riding') this.state = 'paused';
  }

  resume(): void {
    if (this.state === 'paused') this.state = 'riding';
  }

  /** Termine la sortie et transmet le bilan. */
  finish(): void {
    if (this.state === 'finished') return;
    this.state = 'finished';
    const summary = this.recorder.summarize(this.track.name, this.profile.ftp);
    summary.xp += this.bonusXp;
    summary.sprintWins = this.sprintWins;
    this.cb.onFinish(summary, this.recorder.samples, this.ranking(), this.stageScores());
  }

  /** Trajet libre : direction au prochain carrefour (−1 gauche, +1 droite). */
  turn(delta: number): void {
    this.path?.choose(this.dist, delta);
    // le parcours devant change : les pancartes repérées plus loin ne sont plus sur la route
    this.sprints?.forgetAhead(this.dist);
  }

  /** Trajet libre : demi-tour. */
  uTurn(): void {
    if (!this.path) return;
    this.path.uTurn(this.dist);
    this.dyn.v = Math.min(this.dyn.v, 2);
    this.peloton?.onPlayerUTurn(this.dist);
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    if (e.target instanceof HTMLInputElement) return;
    if (e.key === 'b' || e.key === 'B') { this.rig.lookBack = down; return; }
    if (!down) return;
    // Vitesses virtuelles : touches réglables (manettes via BikeControl) + « + » et « - ».
    const p = this.profile;
    if (p.shifting === 'virtual') {
      if (e.key === p.keyGearUp || e.key === '+' || e.key === '=') { this.shift(1); e.preventDefault(); return; }
      if (e.key === p.keyGearDown || e.key === '-') { this.shift(-1); e.preventDefault(); return; }
      if (e.key === p.keyFront) { this.shiftFront(); e.preventDefault(); return; }
    }
    const step = e.shiftKey ? 50 : 10;
    switch (e.key) {
      case 'ArrowUp': this.devices.demoPower = Math.min(1500, this.devices.demoPower + step); e.preventDefault(); break;
      case 'ArrowDown': this.devices.demoPower = Math.max(0, this.devices.demoPower - step); e.preventDefault(); break;
      case 'ArrowLeft': this.turn(-1); e.preventDefault(); break;
      case 'ArrowRight': this.turn(1); e.preventDefault(); break;
      case 'u': case 'U': this.uTurn(); break;
      case 'c': case 'C': this.rig.next(); break;
      case 'h': case 'H': this.hud?.toggle(); break;
      case 'm': case 'M': {
        const on = this.sound?.toggle() ?? false;
        this.setup.sound = on;
        this.raceHud?.note(t(on ? 'ambiance.soundOn' : 'ambiance.soundOff'));
        this.cb.onAmbiance?.(this.setup.sound, this.setup.announcer, this.setup.coach);
        break;
      }
      case 'v': case 'V': {
        if (!this.speaker?.available) break;
        const on = this.speaker.toggle();
        this.setup.announcer = on;
        this.raceHud?.note(t(on ? 'ambiance.voiceOn' : 'ambiance.voiceOff'));
        this.cb.onAmbiance?.(this.setup.sound, this.setup.announcer, this.setup.coach);
        break;
      }
      case 'd': case 'D': {
        if (!this.coach?.available) break;
        const on = this.coach.toggle();
        this.setup.coach = on;
        this.raceHud?.note(t(on ? 'ambiance.coachOn' : 'ambiance.coachOff'));
        this.cb.onAmbiance?.(this.setup.sound, this.setup.announcer, this.setup.coach);
        break;
      }
      // ordres d'équipe (course avec coéquipiers)
      case 't': case 'T': this.issueOrder('tempo'); break;
      case 'g': case 'G': this.issueOrder('chase'); break;
      case 'e': case 'E': this.issueOrder('leadout'); break;
      case 'l': case 'L': this.issueOrder('support'); break;
      case 'a': case 'A': this.issueOrder('attack'); break;
      case 'r': case 'R': this.issueOrder('ease'); break;
      case ' ': case 'p': case 'P': case 'Escape':
        e.preventDefault();
        this.pause();
        this.cb.onPauseMenu();
        break;
      default:
        if (e.key >= '1' && e.key <= '5') this.rig.setMode(CAM_MODES[Number(e.key) - 1]);
    }
  }

  /** Change de vitesse virtuelle (+1 plus dur, −1 plus souple) ; le trainer est mis à jour aussitôt. */
  shift(delta: number): void {
    if (this.profile.shifting !== 'virtual') return;
    this.gears.shift(delta);
    this.trainerTimer = 1;
  }

  /** Dérailleur avant (double plateau). */
  shiftFront(): void {
    if (this.profile.shifting !== 'virtual') return;
    this.gears.shiftFront();
    this.trainerTimer = 1;
  }

  /** Texte du rapport engagé, ou '' en changement de vitesse manuel. */
  get gearText(): string {
    return this.profile.shifting === 'virtual' ? `⚙ ${this.gears.label}` : '';
  }

  private placeRider(d: number): void {
    this.placeModel(this.rider, d, this.playerLateral);
    const lift = this.rampLift(d);
    if (lift > 0) this.rider.root.position.y += lift;
  }

  /** Surélévation du coureur sur le tremplin de départ : plateforme puis descente de la rampe. */
  private rampLift(d: number): number {
    if (!this.startRamp) return 0;
    const s = d - this.rampBase;
    if (s <= 0) return RAMP_H;
    if (s >= RAMP_L) return 0;
    return RAMP_H * (1 - s / RAMP_L);
  }

  /** Construit le tremplin de départ du CLM (plateforme + rampe + portique) à la position du coureur. */
  private buildStartRamp(): void {
    this.rampBase = this.dist;
    const s = this.track.sampleAt(this.rampBase);
    const width = this.path ? this.path.edgeAt(this.rampBase).width : 6;
    const off = Math.max(0, Math.min(1.3, width / 2 - 0.7));
    const g = new THREE.Group();
    g.position.set(s.x - s.dirZ * off, s.ele, s.z + s.dirX * off);
    g.rotation.y = Math.atan2(-s.dirZ, s.dirX);
    const box = (w: number, h: number, dp: number, color: number, rough = 0.85) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, dp), new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: 0.1 }));
      m.castShadow = m.receiveShadow = true;
      return m;
    };
    const DARK = 0x1b2026, DECK = 0x2f3843, ACCENT = 0xe4572e;
    // plateforme (le coureur attend au bord avant, x≈0)
    const deck = box(3.0, 0.22, 2.4, DECK); deck.position.set(-1.0, RAMP_H - 0.11, 0); g.add(deck);
    // rampe de descente vers l'avant
    const len = Math.hypot(RAMP_L, RAMP_H);
    const ramp = box(len, 0.16, 2.2, DECK); ramp.position.set(RAMP_L / 2, RAMP_H / 2, 0); ramp.rotation.z = Math.atan2(-RAMP_H, RAMP_L); g.add(ramp);
    // bord antidérapant de la rampe
    const edge = box(len, 0.05, 2.2, ACCENT); edge.position.set(RAMP_L / 2, RAMP_H / 2 + 0.1, 0); edge.rotation.z = ramp.rotation.z; g.add(edge);
    // pieds sous la plateforme
    for (const px of [-2.3, 0.2]) for (const pz of [-1.0, 1.0]) {
      const leg = box(0.14, RAMP_H, 0.14, DARK); leg.position.set(px, RAMP_H / 2, pz); g.add(leg);
    }
    // garde-corps latéraux + panneau arrière (la « maison » de départ)
    for (const pz of [-1.15, 1.15]) {
      const rail = box(3.0, 0.5, 0.08, DARK); rail.position.set(-1.0, RAMP_H + 0.5, pz); g.add(rail);
    }
    const wall = box(0.1, 1.0, 2.4, DARK); wall.position.set(-2.45, RAMP_H + 0.5, 0); g.add(wall);
    // portique de départ + banderole
    for (const pz of [-1.3, 1.3]) {
      const post = box(0.16, 2.8, 0.16, DARK); post.position.set(-0.2, RAMP_H + 1.4, pz); g.add(post);
    }
    const bar = box(0.2, 0.2, 3.0, DARK); bar.position.set(-0.2, RAMP_H + 2.8, 0); g.add(bar);
    const banner = box(0.08, 0.6, 2.9, ACCENT, 0.6); banner.position.set(-0.2, RAMP_H + 2.45, 0); g.add(banner);
    // ligne de départ au sol, au pied de la rampe
    const line = box(0.4, 0.02, 2.2, 0xf2f2f2); line.position.set(RAMP_L, 0.02, 0); g.add(line);
    this.scene.add(g);
    this.startRamp = g;
    // assistant qui tient le vélo, debout sur la plateforme à côté du coureur
    this.buildHolder();
  }

  /** Assistant de départ : un vrai cycliste debout (même modèle/qualité), main posée sur la selle. */
  private buildHolder(): void {
    const { look } = aiLook(((this.rampBase * 7) | 0) + 11, this.profile.appearance.style);
    look.frame = this.profile.frame; // même géométrie que le vélo du joueur → la main tombe sur la selle
    const holder = new RiderModel(look, { standing: { holdZ: HOLD_Z }, noBike: true });
    holder.setBlobShadow(!this.q.rideShadows);
    this.scene.add(holder.root);
    this.holder = holder;
    this.holderT = 0;
    // repère figé de la plateforme (le coureur s'en ira, l'assistant reste sur la rampe)
    const sm = this.track.sampleAt(this.rampBase);
    const width = this.path ? this.path.edgeAt(this.rampBase).width : 6;
    const off = Math.max(0, Math.min(1.3, width / 2 - 0.7));
    this.holderBasePos.set(sm.x - sm.dirZ * off, sm.ele + 0.08 + RAMP_H, sm.z + sm.dirX * off);
    this.holderBaseRot = Math.atan2(-sm.dirZ, sm.dirX);
    this.placeHolder();
  }

  /** Place l'assistant à côté du vélo (sur la plateforme) ; au top, il lâche et fait un pas de côté. */
  private placeHolder(): void {
    if (!this.holder) return;
    const rot = this.holderBaseRot;
    const lx = Math.sin(rot), lz = Math.cos(rot); // direction « côté » (local +z), comme le garage
    const fx = Math.cos(rot), fz = -Math.sin(rot); // direction « avant » (local +x)
    const away = 0.55 * this.holderT, back = 0.6 * this.holderT;
    this.holder.root.position.set(
      this.holderBasePos.x - (HOLD_Z + away) * lx - back * fx,
      this.holderBasePos.y,
      this.holderBasePos.z - (HOLD_Z + away) * lz - back * fz,
    );
    this.holder.root.rotation.y = rot + 0.4 * this.holderT;
  }

  /** Anime l'assistant : il tient le vélo pendant le décompte, puis s'écarte au top. */
  private updateHolder(dt: number): void {
    if (!this.holder) return;
    if (this.startHold <= 0) this.holderT = Math.min(1, this.holderT + dt / 0.6);
    this.placeHolder();
    if (this.dist - this.rampBase > RAMP_L + 4) this.holder.root.visible = false;
  }

  /** Retire le tremplin de la scène et libère ses ressources. */
  private disposeRamp(): void {
    if (!this.startRamp) return;
    this.scene.remove(this.startRamp);
    this.startRamp.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
    this.startRamp = null;
    if (this.holder) {
      this.scene.remove(this.holder.root);
      this.holder.dispose();
      this.holder = null;
    }
  }

  /**
   * Pose un avatar sur la route à la distance d. lateral : décalage en mètres vers la gauche
   * (+) ou la droite (−) par rapport à la file normale (droite de la chaussée).
   */
  private placeModel(model: { root: THREE.Object3D; setGrade(g: number): void }, d: number, lateral: number): void {
    const s = this.track.sampleAt(d, this.sample2);
    // on roule à droite de la chaussée (près de l'axe sur un sentier étroit)
    const width = this.path ? this.path.edgeAt(d).width : 6;
    const off = Math.max(0, Math.min(1.3, width / 2 - 0.7)) - lateral;
    model.root.position.set(s.x - s.dirZ * off, s.ele + 0.08, s.z + s.dirX * off);
    model.root.rotation.y = Math.atan2(-s.dirZ, s.dirX);
    model.setGrade(s.grade);
  }

  /** Aperçu (maquettes) : un groupe d'avatars IA posés autour du cycliste, qui pédalent. */
  previewGroup(n: number): void {
    for (let k = 0; k < n; k++) {
      const { look } = aiLook(k * 17 + 3, this.profile.appearance.style);
      const m = new RiderModel(look);
      m.setBlobShadow(!this.q.rideShadows);
      m.crankAngle = k * 1.3;
      this.scene.add(m.root);
      // deux files, en quinconce, devant et derrière le joueur
      const row = Math.floor(k / 2) - 2;
      this.preview.push({ model: m, offset: row * 2.1 + (k % 2) * 0.9 + 1.2, lateral: k % 2 ? 0.75 : 0 });
    }
  }

  update(dt: number): void {
    if (this.state === 'loading') {
      if (this.world) {
        const s = this.track.sampleAt(0);
        this.world.update(s.x, s.z, 0);
      }
      this.rig.update(dt, this.camContext());
      this.sky.position.copy(this.camera.position);
      return;
    }
    const p = this.profile;
    this.path?.update(this.dist);
    this.live = this.devices.read(dt, p.ftp, p.hrMax);
    if (this.live.source === 'demo' && p.shifting === 'virtual') {
      // en démo, la cadence découle de la vitesse et du rapport engagé (roue libre si 0 W)
      this.live.cadence = this.live.power > 0 ? Math.min(140, cadenceFor(this.dyn.v, this.gears.development)) : 0;
    }
    if (this.state === 'riding' && this.startHold > 0) {
      const before = this.startHold;
      this.startHold = Math.max(0, this.startHold - dt);
      const sec = Math.ceil(this.startHold);
      if (this.startHold > 0 && sec !== this.lastCountSec) {
        this.lastCountSec = sec;
        this.sound?.beep();
        this.speaker?.say(String(sec), true);
      }
      this.raceHud?.setCountdown(this.startHold > 0 ? this.startHold : null);
      if (before > 0 && this.startHold <= 0) { // top de départ
        this.sound?.go();
        this.speaker?.phrase('say.go', undefined, true);
      }
    }
    if (this.startRamp) this.updateHolder(dt);
    // sur la rampe de départ (CLM) : le joueur et le peloton restent figés jusqu'au top
    const moving = this.state === 'riding' && this.startHold <= 0;
    const s = this.track.sampleAt(this.dist, this.sample);
    if (moving) {
      const wd = this.windAt(s.dirX, s.dirZ);
      const conds = {
        grade: s.grade,
        headwind: wd.head,
        rho: airDensity(s.ele, 15),
        crr: crrFor(this.params.frame, s.surface, this.params.roll),
        draft: this.playerDraft,
      };
      const v = this.dyn.step(dt, this.live.power, conds, s.vmax);
      this.dist = Math.min(this.track.length, this.dist + v * dt);
      // Le chronomètre tourne dès qu'on roule ou qu'on pédale.
      if (v > 0.3 || this.live.power > 0) {
        this.elapsed += dt;
        this.recorder.tick(dt, {
          dist: this.dist, lat: s.lat, lon: s.lon, ele: s.ele, speed: v,
          power: this.live.power, cadence: this.live.cadence, hr: this.live.hr,
        });
      }
      if (this.lastEle !== null && s.ele > this.lastEle && s.ele - this.lastEle < 5) this.ascent += s.ele - this.lastEle;
      this.lastEle = s.ele;
      this.driveTrainer(dt, conds.rho, conds.crr, v, wd.head, conds.draft);
      // coureurs IA
      if (this.peloton && this.pelEnv) {
        const me = { dist: this.dist, v, lateral: this.playerLateral };
        this.playerLateral += (this.peloton.bestLateralFor(me) - this.playerLateral) * Math.min(1, dt * 0.8);
        this.peloton.step(dt, me, this.pelEnv);
        this.playerDraft = this.peloton.playerDraft;
        for (const e of this.peloton.takeEvents()) {
          this.raceHud?.announce(e);
          this.speaker?.event(e);
          if (e.key === 'ev.attack' && e.name) { this.coachAttackT = 4; this.coach?.rivalAttack(e.name); }
        }
        this.updateSprints(dt);
        this.trackCrossings();
      } else {
        this.playerDraft = 1;
      }
      // directeur sportif : cible de watts, réserve d'énergie et conseils
      if (this.coach) {
        if (!this.coachBriefed) { this.coachBriefed = true; this.coach.brief(); }
        this.coachPowerSum += this.live.power * dt;
        this.coachTime += dt;
        this.coachAttackT = Math.max(0, this.coachAttackT - dt);
        const sg = this.sprints?.next(this.dist);
        const sprintIn = sg && sg.state !== 'done' ? sg.dist - this.dist : null;
        const out = this.coach.update(dt, this.live.power, {
          grade: s.grade,
          remaining: this.raceFinish !== null ? this.raceFinish - this.dist : null,
          wBalFrac: 0, // rempli par le coach lui-même
          rivalAttacking: this.coachAttackT > 0,
          sprintIn,
        });
        this.coachTargetW = out.targetW;
        this.coachWbal = out.wBalFrac;
      }
      // approche de l'arrivée : annonce du dernier kilomètre
      if (this.raceFinish !== null && !this.finalKmSaid) {
        const toGo = this.raceFinish - this.dist;
        if (toGo > 0 && toGo <= 1000) {
          this.finalKmSaid = true;
          this.speaker?.phrase('say.finalKm', undefined, true);
          this.sound?.cheer(0.5);
        }
      }
      if (this.raceFinish !== null && this.finishTime === null && this.dist >= this.raceFinish) {
        this.finishTime = this.elapsed;
        this.raceHud?.announce({ key: 'ev.finish' });
        this.sound?.cheer(1);
        this.speaker?.phrase('say.finish', undefined, true);
        this.coachFinish();
        if (this.track.open) window.setTimeout(() => this.finish(), 2500);
      }
      if (!this.track.open && this.dist >= this.track.length - 0.5) this.finish();
    }
    // murmure de foule selon la proximité du prochain attroupement (audible à ~120 m)
    if (this.crowd && this.sound) this.sound.setCrowd(Math.max(0, 1 - this.crowd.nearestDist(this.dist) / 120));
    this.power3.push(this.live.power);
    const maxLen = Math.max(1, Math.round(3 / Math.max(dt, 1 / 120)));
    while (this.power3.length > maxLen) this.power3.shift();

    this.placeRider(this.dist);
    this.rider.update(dt, moving ? this.live.cadence : 0, moving ? this.dyn.v : 0);
    for (const p of this.preview) {
      this.placeModel(p.model, this.dist + p.offset, p.lateral);
      p.model.update(dt, 86, this.dyn.v);
    }
    if (this.peloton) {
      const cam = this.camera.position;
      // Niveau de détail : seuls les voisins immédiats du joueur au classement (juste devant et
      // juste derrière) sont dessinés en détail ; dès qu'un coureur est à deux places ou plus,
      // il passe en version allégée. Un changement ne se fait pas plus de 2 fois par seconde,
      // pour éviter le clignotement quand deux coureurs se doublent sans arrêt.
      // Exception : un coureur à moins de 6 m de la caméra (premier plan, caméra de poursuite)
      // reste détaillé, sinon la version allégée se verrait (hystérésis : il repasse en allégé à 8 m).
      const riders = this.peloton.riders;
      const ahead = riders.filter((r) => r.dist > this.dist).length;
      const order = riders.map((_, i) => i).sort((a, b) => riders[b].dist - riders[a].dist);
      const near = new Set<number>();
      if (ahead > 0) near.add(order[ahead - 1]);
      if (ahead < order.length) near.add(order[ahead]);
      riders.forEach((r, i) => {
        const m = this.aiModels[i], low = this.aiLow[i];
        // trop loin derrière (hors de l'historique du trajet libre) : on masque
        const shown = r.dist > this.dist - 700;
        this.aiSwitchT[i] += dt;
        const camD = (this.aiFull[i] ? m : low).root.position.distanceTo(cam);
        const wantFull = near.has(i) || camD < (this.aiFull[i] ? 8 : 6);
        if (wantFull !== this.aiFull[i] && this.aiSwitchT[i] > 0.5) {
          this.aiFull[i] = wantFull;
          this.aiSwitchT[i] = 0;
          if (wantFull) m.crankAngle = low.crankAngle; else low.crankAngle = m.crankAngle;
        }
        this.placeModel(this.aiFull[i] ? m : low, r.dist, r.lateral);
        m.root.visible = shown && this.aiFull[i];
        low.root.visible = shown && !this.aiFull[i];
        if (!shown) return;
        // cadence : plus élevée quand la puissance monte, roue libre à faible puissance
        const cad = r.power < 25 ? 0 : 78 + Math.min(25, (r.power / r.ftp) * 14);
        if (!this.aiFull[i]) {
          low.update(dt, moving ? cad : 0);
          return;
        }
        // au-delà de 25 m, les jambes ne sont recalculées qu'une image sur trois
        this.aiLod[i] += dt;
        if (m.root.position.distanceTo(cam) < 25 || this.aiLod[i] > 0.1) {
          m.update(this.aiLod[i], moving ? cad : 0, r.dyn.v);
          this.aiLod[i] = 0;
        }
      });
      // caravane : ouvreuse devant la tête, moto-ardoise (écart échappée) et voitures d'équipe
      if (this.vehicles) {
        const live = riders.filter((r) => r.finishTime === null);
        let front = this.dist, back = this.dist, packFront = this.dist, breakFront = -Infinity;
        for (const r of live) {
          if (r.dist > front) front = r.dist;
          if (r.dist < back) back = r.dist;
          const away = r.state === 'break' || r.state === 'attack';
          if (away) { if (r.dist > breakFront) breakFront = r.dist; }
          else if (r.dist > packFront) packFront = r.dist;
        }
        const breakGap = breakFront > packFront ? breakFront - packFront : 0;
        this.vehicles.update(convoyLayout({ front, back, breakGap, speed: this.dyn.v }));
      }
    }
    this.world.update(this.rider.root.position.x, this.rider.root.position.z, this.dist);
    this.routeMesh?.update(this.dist);
    this.rig.update(dt, this.camContext());
    this.sky.position.copy(this.camera.position);
    this.landmarks.update(this.camera.position);
    const rp = this.rider.root.position;
    this.sun.target.position.copy(rp);
    this.sun.position.copy(rp).addScaledVector(this.sunDir, 80);

    this.hudTimer += dt;
    if (this.hud && this.hudTimer > 0.1) {
      this.hudTimer = 0;
      const tr = this.devices.sensors.trainer;
      const hrs = this.devices.sensors.hr;
      this.hud.update({
        power: this.live.power,
        power3s: this.power3.reduce((a, b) => a + b, 0) / this.power3.length,
        weightKg: p.weightKg, ftp: p.ftp,
        speed: this.dyn.v, cadence: this.live.cadence, hr: this.live.hr, hrMax: p.hrMax,
        dist: this.dist, elapsed: this.elapsed, ascent: this.ascent,
        grade: s.grade, ele: s.ele, braking: this.dyn.braking,
        demo: this.live.source === 'demo',
        camera: t(`cam.${this.rig.mode}` as I18nKey),
        trainer: tr ? `🚲 ${tr.status === 'connected' ? (this.devices.trainer ? 'SIM' : 'W') : '…'}` : '',
        hrSensor: hrs ? `♥ ${hrs.status === 'connected' ? '' : '…'}` : '',
        gear: this.gearText,
        surface: s.surface,
        heading: Math.atan2(s.dirZ, s.dirX),
        x: s.x,
        z: s.z,
      });
      if (this.raceHud && this.peloton) {
        const rho = airDensity(s.ele, 15);
        const wd = this.windAt(s.dirX, s.dirZ);
        const vAir = Math.max(0, this.dyn.v + wd.head);
        const saved = (0.5 * rho * this.params.cda * vAir * vAir * this.dyn.v * (1 - this.playerDraft)) / this.params.drivetrain;
        const rk = this.ranking();
        this.raceHud.update({
          mode: this.setup.mode === 'race' ? 'race' : 'group',
          draft: this.playerDraft,
          saved,
          ranking: rk,
          speed: this.dyn.v,
          remaining: this.raceFinish !== null ? this.raceFinish - this.dist : null,
          crosswind: Math.abs(this.peloton.yaw) > 0.12,
          sign: (() => {
            const sg = this.sprints?.next(this.dist);
            return sg && sg.state !== 'done' && sg.dist - this.dist < 900 ? { name: sg.name, dist: sg.dist - this.dist, live: sg.state === 'sprint' } : null;
          })(),
        });
        // panneau du directeur sportif + suivi de position (adversaire devant, remontée, décrochage)
        if (this.coach && this.finishTime === null) {
          const me = rk.findIndex((r) => r.isPlayer);
          if (me >= 0) {
            const v = Math.max(3, this.dyn.v);
            // décrochage : écart net avec le coureur juste devant, dans la 2ᵉ moitié de course
            const prev = rk[me - 1];
            if (prev && prev.finishTime === null) {
              const gapAhead = (prev.dist - rk[me].dist) / v;
              const prog = this.raceFinish ? this.dist / this.raceFinish : (this.track.open ? 0 : this.dist / this.track.length);
              if (gotDropped(prog, gapAhead)) this.coachDropped = true;
            }
            // adversaire à reprendre : le plus proche devant, hors coéquipier et hors déjà arrivés
            let rival = null as (typeof rk)[number] | null;
            for (let i = me - 1; i >= 0; i--) { const r = rk[i]; if (!r.isTeammate && r.finishTime === null) { rival = r; break; } }
            if (rival) {
              const gapSec = Math.max(0, (rival.dist - rk[me].dist)) / v;
              if (gapSec < 12) this.coach.rivalAhead(rival.name, gapSec);
            }
            // remontée au classement : le DS encourage
            const rank = me + 1;
            if (rank < this.coachLastRank - 0.5 && this.coachLastRank < 90) this.coach.catching();
            this.coachLastRank = rank;
          }
          this.raceHud?.setCoach({ targetW: this.coachTargetW, power: this.live.power, wBalFrac: this.coachWbal, objective: this.coachObjText });
        }
        // barre d'ordres d'équipe (visible seulement s'il y a des coéquipiers en course)
        this.raceHud.setOrders(this.peloton.currentOrder, this.peloton.hasTeammates && this.setup.mode === 'race');
      }
    }
  }

  /** Bilan des objectifs à l'arrivée (DS) : place, watts moyens, décrochage → annonce + note HUD. */
  private coachFinish(): void {
    if (!this.coach) return;
    const rk = this.ranking();
    const rank = rk.findIndex((r) => r.isPlayer) + 1;
    const avgW = this.coachTime > 0 ? this.coachPowerSum / this.coachTime : 0;
    const text = this.coach.finish({ rank: rank || rk.length, avgW, dropped: this.coachDropped });
    window.setTimeout(() => this.raceHud?.note(text), 1200);
  }

  /** Donne un ordre d'équipe (touche ou bouton) ; confirme à l'écran et dans l'oreillette. */
  private issueOrder(order: TeamOrder): void {
    if (!this.peloton || this.setup.mode !== 'race' || !this.peloton.hasTeammates) return;
    const res = this.peloton.setTeamOrder(order);
    const name = res.mate?.name ?? '';
    const label = order === 'support' && name ? t('order.supportMate', { name })
      : order === 'attack' && name ? t('order.attackMate', { name })
      : t(`order.${order}` as I18nKey);
    this.raceHud?.note(t('order.sent', { o: label }));
    this.coach?.ackOrder(t('order.ack', { o: label }));
    this.raceHud?.setOrders(this.peloton.currentOrder, true);
  }

  /**
   * Mode SIM : une fois par seconde (et aussitôt après un changement de vitesse), on envoie
   * au trainer la pente qui arrive (multipliée par la « difficulté du trainer »), le Crr et
   * la résistance de l'air. En vitesses virtuelles, ces valeurs sont converties pour que
   * l'effort ressenti corresponde au braquet virtuel engagé (voir physics/trainerSim.ts).
   */
  private driveTrainer(dt: number, rho: number, crr: number, v: number, headwind = 0, draft = 1): void {
    this.trainerTimer += dt;
    const tr = this.devices.trainer;
    if (!tr || this.trainerTimer < 1) return;
    this.trainerTimer = 0;
    const p = this.profile;
    const ahead = this.track.sampleAt(this.dist + Math.max(5, v * 1.5));
    const k = p.shifting === 'virtual' ? virtualFactor(this.gears, p.chainring, p.cogTeeth) : 1;
    const sim = simulationParams({
      // l'abri allège la résistance de l'air envoyée au trainer : on sent l'aspiration
      grade: ahead.grade, crr, cw: 0.5 * rho * this.params.cda * draft, headwind,
      difficulty: p.trainerDifficulty, k,
    });
    tr.setSimulation(sim.grade, sim.crr, sim.cw, sim.wind).catch(() => undefined);
  }

  private camContext() {
    return {
      rider: this.rider,
      route: this.track,
      dist: this.dist,
      groundAt: (x: number, z: number) => this.world?.groundAt(x, z) ?? null,
      blocked: (a: THREE.Vector3, b: THREE.Vector3) => this.world?.blocked(a, b) ?? false,
      faceCam: this.startHold > 0,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.weatherAbort.abort();
    window.removeEventListener('keydown', this.keyDown);
    window.removeEventListener('keyup', this.keyUp);
    this.hud?.dispose();
    this.world?.disposeAll();
    this.routeMesh?.dispose();
    this.landmarks.dispose();
    this.rider.dispose();
    this.disposeRamp();
    this.raceHud?.dispose();
    this.sound?.dispose();
    this.speaker?.dispose();
    this.coach?.dispose();
    this.crowd?.dispose();
    this.vehicles?.dispose();
    for (const m of [...this.aiModels, ...this.aiLow, ...this.preview.map((p) => p.model)]) m.dispose();
  }
}
