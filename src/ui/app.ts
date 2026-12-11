/**
 * Interface de l'application : écran d'accueil (choix du parcours, capteurs, profil,
 * historique), écran de chargement, menu pause et bilan de fin de sortie.
 */
import { Engine } from '../render/engine';
import { riderPortrait } from '../render/portrait';
import { TEAMS, teamById, makeMyTeam, setMyTeam, MY_TEAM_ID } from '../data/teams';
import { HomeScene } from '../render/homeScene';
import { lookFromProfile, paintFor, SKIN_TONES, HAIR_COLORS, type RiderLook, type Appearance, type BikePaint } from '../render/look';
import { DeviceManager } from '../devices/manager';
import type { SensorKind } from '../devices/ble';
import { FtmsTrainer } from '../devices/sensors';
import { ZwiftClick } from '../devices/zwiftClick';
import { watchForUpdates } from '../version';
import { loadSave, writeSave, exportBackup, importBackup, type SaveData, type Profile } from '../storage/store';
import { parseGpx, type GpxPoint } from '../geo/gpx';
import { Route } from '../geo/route';
import { RideView, type RideSource, type RaceContext } from '../ride/rideView';
import type { RideSummary, Sample } from '../ride/recorder';
import { encodeFit } from '../export/fit';
import { encodeGpx } from '../export/gpx';
import { downloadFile, safeFilename } from '../export/download';
import { levelFromXp } from '../ride/metrics';
import { DIFFICULTY_RANGE, buildRoster, shortName, type Difficulty, type RiderRecord } from '../ride/ai/roster';
import {
  buildTour, buildTourDeFrance, buildScoringPoints, applyStageFatigue, jerseys, timeClassification,
  type Contender, type StageScore, type StageRace, type Stage, type ScoringPoint,
} from '../ride/tour';
import { RoadNetwork } from '../world/roads';
import { MAX_AI } from '../ride/ai/peloton';
import { buildParams, steadySpeed, airDensity, crrFor, type RiderSetup } from '../physics/model';
import { CAM_MODES } from '../render/cameras';
import { ROUTES, type RouteEntry, type WorldId } from '../data/routes';
import { START_POINTS } from '../data/startPoints';
import { REGIONS, regionById, regionForPoints, pointInRegion, type RegionId, type MapRegion } from '../data/regions';
import { fetchRoadGraph, buildLoop, syntheticLoop } from '../ride/routeGen';
import { APP_NAME, QUALITY, type QualityLevel } from '../config';
import { t, setLang, type I18nKey, type Lang } from '../i18n';
import { escapeHtml, fmtKm, fmtNum, fmtTime } from './format';
import { WHEELS, WHEEL_ORDER, wheelAllowed, defaultWheelFor, wheelEffect, type FrameId, type WheelId } from '../physics/equipment';
import { CHAINRINGS, CASSETTES, TIRES, type TireId } from '../physics/gears';
import { profileFrom, genericProfile } from '../physics/marginalGains';
import { garageHtml, wheelsLegal, frameLegal, bestCombo, type GarageState } from './garagePanel';
import { teamSizes, type RideMode, type RideSetup, type RaceType, type RaceFormat, type TourMode } from '../ride/setup';
import type { RankEntry } from '../ride/ai/peloton';

/** onglets ; « garage » est l'écran de choix du matériel avant une course (hors barre d'onglets) */
type Tab = 'ride' | 'devices' | 'profile' | 'history' | 'garage';

interface Selection {
  name: string;
  gpx: string;
  distance: number;
  ascent: number;
  entry?: RouteEntry;
  /** monde réel (dans une carte) ou entièrement simulé (hors carte) */
  world: 'ign' | 'sim';
  /** parcours déjà construit (parcours généré) : évite de reparser le GPX */
  route?: Route;
  /** parcours créé par le générateur Balade (pour l'affichage) */
  generated?: boolean;
}

/** Départ du trajet libre choisi (point proposé ou adresse recherchée). */
interface FreeStart {
  name: string;
  lat: number;
  lon: number;
}

const $ = <T extends HTMLElement = HTMLElement>(root: ParentNode, sel: string) => root.querySelector(sel) as T;

export class App {
  private save: SaveData;
  private engine: Engine;
  private home: HomeScene;
  private devices = new DeviceManager();
  /** manette Zwift Click en Bluetooth direct (expérimental) */
  private click = new ZwiftClick();
  private ui: HTMLElement;
  private tab: Tab = 'ride';
  /** écran garage en cours (choix du matériel avant une course) */
  private garageState: { st: GarageState; source: RideSource } | null = null;
  private selection: Selection | null = null;
  private freeStart: FreeStart | null = null;
  private searchResults: FreeStart[] = [];
  /** génération de parcours Balade en cours */
  private generating = false;
  /** tour à étapes en cours (null = aucun) */
  private tour: StageRace | null = null;
  /** roster fixe du tour (fatigue reportée d'une étape à l'autre) */
  private tourRoster: RiderRecord[] = [];
  /** prétendants aux classements du tour (joueur + IA) */
  private tourContenders: Contender[] = [];
  /** graphe routier téléchargé une fois, réutilisé pour générer chaque étape */
  private tourNet: RoadNetwork | null = null;
  /** étape préparée (route générée + points à enjeu), prête à partir */
  private tourStage: { stage: Stage; route: Route; scoring: ScoringPoint[]; world: 'ign' | 'sim' } | null = null;
  private ride: RideView | null = null;
  private message = '';
  /** sections du profil dépliées */
  private pfOpen = new Set<string>(['rider', 'kit']);
  /** coloris modifiés pendant l'édition du profil, par vélo (pas encore enregistrés) */
  private pfPaints: Partial<Record<FrameId, BikePaint>> = {};
  /** une nouvelle version est en ligne */
  private updateReady = false;
  /** vrai pendant l'animation d'entrée dans la TV */
  private entering = false;

  constructor(canvas: HTMLCanvasElement, ui: HTMLElement) {
    this.ui = ui;
    this.save = loadSave();
    setLang(this.save.profile.lang);
    this.engine = new Engine(canvas, QUALITY[this.save.profile.quality]);
    this.home = new HomeScene(this.look(), this.engine.environment());
    this.home.attachControls(canvas);
    // Nouvelle version en ligne : bandeau « Recharger » (affiché sur l'accueil, jamais en pleine sortie)
    watchForUpdates(() => {
      this.updateReady = true;
      if (!this.ride) this.showUpdateBanner();
    });
    // TV de l'accueil : vraies mesures du trainer et du cardio, 4 fois par seconde
    window.setInterval(() => {
      if (this.ride) return;
      const l = this.devices.liveReal();
      const p = this.profile;
      const params = buildParams({ weightKg: p.weightKg, heightCm: p.heightCm, frame: p.frame, wheels: p.wheels, kit: p.kit });
      const kmh = l.trainer && l.power ? steadySpeed(l.power, { grade: 0, headwind: 0, rho: airDensity(0), crr: crrFor(p.frame, 'asphalt'), draft: 1 }, params) * 3.6 : 0;
      this.home.setLive({ ...l, kmh });
    }, 250);
    this.engine.setView(this.home);
    this.engine.start();
    this.devices.onChange = () => { if (this.tab === 'devices' && !this.ride) this.renderHome(); };
    this.click.onStatus = () => { if (this.tab === 'devices' && !this.ride) this.renderHome(); };
    // boutons + / − de la manette : vitesse virtuelle plus dure / plus souple
    this.click.onShift = (dir) => this.ride?.shift(dir);
    if (!this.save.profile.configured) {
      this.tab = 'profile';
      this.message = t('pf.welcome');
    }
    this.renderHome();
  }

  private get profile(): Profile {
    return this.save.profile;
  }

  private look(): RiderLook {
    return lookFromProfile(this.profile);
  }

  // -------------------------------------------------------------------------
  // Accueil

  private renderHome(): void {
    const lvl = levelFromXp(this.save.xp);
    const tabs: Tab[] = ['ride', 'profile', 'devices', 'history'];
    const ready = this.tab === 'ride' ? this.ctaTarget() : null;
    this.ui.innerHTML = `
      <div class="home">
        <header class="topbar">
          <div class="logo">HomeRide<span>by Titi</span></div>
          <nav class="tabs">${tabs.map((k) => `<button data-tab="${k}" class="${k === this.tab ? 'active' : ''}">${t(`tab.${k}` as I18nKey)}</button>`).join('')}</nav>
          <div class="level">
            <span class="lvl-badge">${lvl.level}</span>
            <div><b>${escapeHtml(this.profile.name || t('hist.level', { n: lvl.level }))}</b>
              <div class="xpbar"><div style="width:${(lvl.into / lvl.needed) * 100}%"></div></div>
              <small>${t('hist.xp', { xp: lvl.into, need: lvl.needed })}</small></div>
          </div>
        </header>
        <aside class="panel">
          ${this.message ? `<div class="message">${escapeHtml(this.message)}</div>` : ''}
          <div class="tab-body">${this.renderTab()}</div>
        </aside>
        ${this.tab === 'ride' ? `
          <div class="cta">
            <div class="cta-info">${ready ? `<b>${escapeHtml(ready.title)}</b><small>${escapeHtml(ready.sub)}</small>` : `<small>${t('ride.choose')}</small>`}</div>
            <button class="go" id="go" ${ready ? '' : 'disabled'}>${t('ride.go')} ▶</button>
          </div>` : ''}
        <div class="home-hint">${t('home.hint')}</div>
        <footer class="credits">${t('credits')}</footer>
      </div>`;
    this.ui.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) =>
      b.addEventListener('click', () => {
        // on quitte le profil (ou le garage) sans enregistrer : l'avatar reprend l'apparence enregistrée
        if (this.tab === 'profile' || this.tab === 'garage') this.home.setLook(this.look());
        this.garageState = null;
        this.tab = b.dataset.tab as Tab;
        this.message = '';
        this.renderHome();
      }),
    );
    $(this.ui, '#go')?.addEventListener('click', () => this.go());
    this.bindTab();
    this.home.setFocus(this.tab === 'garage' ? 'garage' : this.tab === 'profile' ? (this.pfOpen.has('bike') ? 'garage' : 'rider') : 'room');
  }

  /** Ce que lancera le bouton « C'est parti » : un parcours choisi, ou un départ en trajet libre. */
  private ctaTarget(): { title: string; sub: string } | null {
    const mode = t(`mode.${this.setup.mode}` as I18nKey);
    if (this.selection) {
      return { title: this.selection.name, sub: `${mode} · ${fmtKm(this.selection.distance, 1)} km · ${fmtNum(this.selection.ascent)} m D+` };
    }
    if (this.freeStart) return { title: this.freeStart.name, sub: `${mode} · ${t('free.title')}` };
    return null;
  }

  private go(): void {
    // la FTP sert de base à tout (niveau des adversaires, cible de watts) : profil obligatoire
    if (this.setup.mode !== 'free' && !this.profile.configured) {
      this.tab = 'profile';
      this.pfOpen.add('rider');
      this.message = t('pf.ftpRequired');
      this.renderHome();
      return;
    }
    const sel = this.selection;
    let source: RideSource | null = null;
    if (sel) {
      const route = sel.route ?? Route.fromPoints(sel.name, parseGpx(sel.gpx, sel.name).points);
      source = { kind: 'gpx', route, world: sel.world };
    } else if (this.freeStart) {
      source = { kind: 'open', ...this.freeStart };
    }
    if (!source) return;
    // course : passage au garage pour choisir le matériel selon le profil de l'étape
    if (this.setup.mode === 'race') this.openGarage(source);
    else this.startRide(source);
  }

  private get setup(): RideSetup {
    return this.profile.rideSetup;
  }

  private renderTab(): string {
    switch (this.tab) {
      case 'ride': return this.renderRideTab();
      case 'devices': return this.renderDevicesTab();
      case 'profile': return this.renderProfileTab();
      case 'history': return this.renderHistoryTab();
      case 'garage': return this.garageState ? garageHtml(this.garageState.st) : '';
    }
  }

  private bindTab(): void {
    if (this.tab === 'ride') this.bindRideTab();
    if (this.tab === 'devices') this.bindDevicesTab();
    if (this.tab === 'profile') this.bindProfileTab();
    if (this.tab === 'garage') this.bindGarage();
  }

  // ----- Garage avant la course

  /** Ouvre le garage : profil de l'étape et choix du cadre et des roues avant le départ. */
  private openGarage(source: RideSource): void {
    const p = this.profile;
    const profile = source.kind === 'gpx'
      ? profileFrom(source.route.length, (d) => { const sm = source.route.sampleAt(d); return { ele: sm.ele, surface: sm.surface }; })
      : genericProfile(this.setup.raceKm);
    const st: GarageState = {
      name: source.kind === 'gpx' ? source.route.name : source.name,
      // en contre-la-montre, le vélo de CLM et les roues pleines sont autorisés (roadRace = false)
      profile, generic: source.kind !== 'gpx', roadRace: this.setup.mode === 'race' && this.setup.raceType !== 'tt',
      frame: p.frame, wheels: p.wheels, refFrame: p.frame, refWheels: p.wheels,
      power: 0.8 * p.ftp,
      rider: { weightKg: p.weightKg, heightCm: p.heightCm, kit: p.kit },
    };
    // matériel actuel interdit par le règlement : on part de la meilleure combinaison autorisée
    if (!frameLegal(st, st.frame) || !wheelsLegal(st, st.frame, st.wheels)) {
      const b = bestCombo(st);
      st.frame = b.frame;
      st.wheels = b.wheels;
    }
    this.garageState = { st, source };
    this.tab = 'garage';
    this.message = '';
    this.renderHome();
    this.previewGarage();
  }

  /** Aperçu 3D du matériel choisi (le vélo exposé devant le garage change en direct). */
  private previewGarage(): void {
    const g = this.garageState;
    if (!g) return;
    const p = this.profile;
    this.home.setLook(lookFromProfile({ ...p, frame: g.st.frame, wheels: g.st.wheels, appearance: { ...p.appearance, ...paintFor(p.appearance, g.st.frame) } }));
  }

  private bindGarage(): void {
    const g = this.garageState;
    if (!g) return;
    const st = g.st;
    const refresh = () => { this.renderHome(); this.previewGarage(); };
    this.ui.querySelectorAll<HTMLButtonElement>('[data-gframe]').forEach((b) => b.addEventListener('click', () => {
      st.frame = b.dataset.gframe as FrameId;
      // roues incompatibles avec ce cadre (ou interdites) : ses roues de série, sinon les premières autorisées
      if (!wheelsLegal(st, st.frame, st.wheels)) {
        const def = defaultWheelFor(st.frame);
        st.wheels = wheelsLegal(st, st.frame, def) ? def : WHEEL_ORDER.find((w) => wheelsLegal(st, st.frame, w)) ?? 'alu';
      }
      refresh();
    }));
    this.ui.querySelectorAll<HTMLButtonElement>('[data-gwheels]').forEach((b) => b.addEventListener('click', () => {
      st.wheels = b.dataset.gwheels as WheelId;
      refresh();
    }));
    $(this.ui, '#g-best').addEventListener('click', () => {
      const best = bestCombo(st);
      st.frame = best.frame;
      st.wheels = best.wheels;
      refresh();
    });
    $(this.ui, '#g-back').addEventListener('click', () => {
      this.garageState = null;
      this.tab = 'ride';
      this.home.setLook(this.look());
      this.renderHome();
    });
    $(this.ui, '#g-go').addEventListener('click', () => {
      // le matériel choisi devient celui du profil (avec le coloris propre à ce vélo)
      const p = this.save.profile;
      p.frame = st.frame;
      p.wheels = st.wheels;
      p.appearance = { ...p.appearance, ...paintFor(p.appearance, st.frame) };
      writeSave(this.save);
      const source = g.source;
      this.garageState = null;
      this.tab = 'ride';
      this.home.setLook(this.look());
      this.startRide(source);
    });
  }

  // ----- Onglet « Rouler »

  private get baladeRegion(): MapRegion | null {
    return regionById(this.setup.baladeRegion) ?? null;
  }

  private renderRideTab(): string {
    const worlds: WorldId[] = ['valdoise', 'cotedor', 'montagne'];
    const sel = this.selection;
    const su = this.setup;
    const topMode: 'balade' | 'course' = su.mode === 'race' ? 'course' : 'balade';
    const opt = <T extends string | number>(values: readonly T[], cur: T, label: (v: T) => string) =>
      values.map((v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${escapeHtml(label(v))}</option>`).join('');
    const wind = `
      <div class="grid2">
        <label>${t('setup.wind')}<select id="su-wind">${opt(['none', 'light', 'strong'] as const, su.wind, (v) => t(`wind.${v}` as I18nKey))}</select></label>
        <label>${t('setup.windDir')}<select id="su-winddir" ${su.wind === 'none' ? 'disabled' : ''}>${opt(['head', 'cross', 'tail'] as const, su.windDir, (v) => t(`windDir.${v}` as I18nKey))}</select></label>
      </div>`;
    const groupSettings = `
      <label>${t('setup.riders', { n: su.riders, total: su.riders + 1 })}<input type="range" id="su-riders" min="1" max="${MAX_AI}" value="${su.riders}"></label>
      <label>${t('setup.pace', { p: Math.round(su.pace * 100), w: Math.round(su.pace * this.profile.ftp) })}<input type="range" id="su-pace" min="50" max="90" step="5" value="${Math.round(su.pace * 100)}"></label>
      <label class="check"><input type="checkbox" id="su-wait" ${su.wait ? 'checked' : ''}> ${t('setup.wait')}</label>
      <label class="check"><input type="checkbox" id="su-relay" ${su.relay ? 'checked' : ''}> ${t('setup.relay')}</label>
      <label class="check"><input type="checkbox" id="su-signs" ${su.signSprints ? 'checked' : ''}> ${t('setup.signSprints')}</label>`;
    const region = this.baladeRegion;
    // Bloc commun « carte + départ + génération » (Balade et Course).
    const mapBlock = (titleKey: I18nKey) => `
      <h3>${t(titleKey)}</h3>
      <div class="tiles region-tiles">${REGIONS.map((r) => `
        <button class="tile ${su.baladeRegion === r.id ? 'sel' : ''}" data-region="${r.id}">
          <span class="ico">🗺️</span><b>${escapeHtml(t(r.nameKey))}</b><small>${escapeHtml(t(r.subKey))}</small>
        </button>`).join('')}
      </div>
      ${region ? this.renderBaladeStart(region, opt) : `<p class="hint">${t('balade.pickRegion')}</p>`}`;
    const baladeSettings = `
      <div class="mode-settings">
        <div class="seg two">
          <button data-balade="free" class="${su.mode === 'free' ? 'sel' : ''}">${t('balade.solo')}</button>
          <button data-balade="group" class="${su.mode === 'group' ? 'sel' : ''}">${t('balade.group')}</button>
        </div>
        ${su.mode === 'group' ? groupSettings : ''}
        ${wind}
      </div>
      ${mapBlock('balade.where')}`;
    const sizes = teamSizes(su.raceRidersTotal, su.raceTeams);
    const effTotal = sizes.reduce((a, b) => a + b, 0);
    const field = `
        <div class="seg">${(Object.keys(DIFFICULTY_RANGE) as Difficulty[]).map((d) => `<button data-level="${d}" class="${su.difficulty === d ? 'sel' : ''}">${t(`level.${d}` as I18nKey)}<small>${Math.round(DIFFICULTY_RANGE[d][0] * 100)}–${Math.round(DIFFICULTY_RANGE[d][1] * 100)} % FTP</small></button>`).join('')}</div>
        <label>${t('setup.teams', { n: su.raceTeams })}<input type="range" id="su-teams" min="2" max="8" value="${su.raceTeams}"></label>
        <label>${t('setup.total', { n: su.raceRidersTotal })}<input type="range" id="su-total" min="4" max="30" value="${su.raceRidersTotal}"></label>
        <p class="hint" id="comp-hint">${t('setup.composition', { teams: su.raceTeams, total: effTotal })}</p>`;
    const formatSeg = `
        <div class="seg two">${(['single', 'tour'] as RaceFormat[]).map((f) => `<button data-fmt="${f}" class="${su.raceFormat === f ? 'sel' : ''}">${t(`race.${f}` as I18nKey)}<small>${t(`race.${f}.sub` as I18nKey)}</small></button>`).join('')}</div>`;
    const regionTiles = `
      <div class="tiles region-tiles">${REGIONS.map((r) => `
        <button class="tile ${su.baladeRegion === r.id ? 'sel' : ''}" data-region="${r.id}">
          <span class="ico">🗺️</span><b>${escapeHtml(t(r.nameKey))}</b><small>${escapeHtml(t(r.subKey))}</small>
        </button>`).join('')}</div>`;
    const single = `
        <div class="seg">${(['road', 'tt'] as RaceType[]).map((rt) => `<button data-racetype="${rt}" class="${su.raceType === rt ? 'sel' : ''}">${t(`race.${rt}` as I18nKey)}<small>${t(`race.${rt}.sub` as I18nKey)}</small></button>`).join('')}</div>
        ${field}
        <p class="hint">${t('course.weather')}</p>
      </div>
      ${mapBlock('course.where')}`;
    const isFrance = su.tourMode === 'france';
    const tourModeSeg = `
        <div class="seg two">${(['region', 'france'] as const).map((m) => `<button data-tourmode="${m}" class="${su.tourMode === m ? 'sel' : ''}">${t(`tour.${m}` as I18nKey)}<small>${t(`tour.${m}.sub` as I18nKey)}</small></button>`).join('')}</div>`;
    // le Tour de France n'a pas besoin d'une carte ; le Tour de la carte oui
    const canStart = (isFrance || su.baladeRegion) && !this.generating;
    const tour = `
        ${field}
        <p class="hint">${t('course.weather')}</p>
      </div>
      <h3>${t('tour.mode')}</h3>
      ${tourModeSeg}
      ${isFrance ? '' : `<h3>${t('tour.where')}</h3>${regionTiles}`}
      <div class="pf-body">
        <label>${t('tour.maxKm')}<select id="tour-km">${opt([15, 25, 40, 60, 80, 100] as const, su.raceKm as 25, (v) => `${v} km`)}</select></label>
        <p class="hint">${t(isFrance ? 'tour.franceplan' : 'tour.plan')}</p>
        <button class="primary wide" id="tour-start" ${canStart ? '' : 'disabled'}>${this.generating ? t('tour.preparing') : t('tour.start')}</button>
      </div>`;
    const courseSettings = `
      <div class="mode-settings">
        ${formatSeg}
        ${su.raceFormat === 'tour' ? tour : single}`;
    return `
      <h2 class="panel-title">${t('ride.what')}</h2>
      <div class="tiles">
        <button class="tile ${topMode === 'balade' ? 'sel' : ''}" data-top="balade"><span class="ico">🚴</span><b>${t('top.balade')}</b><small>${t('top.balade.sub')}</small></button>
        <button class="tile ${topMode === 'course' ? 'sel' : ''}" data-top="course"><span class="ico">🏁</span><b>${t('top.course')}</b><small>${t('top.course.sub')}</small></button>
      </div>
      ${topMode === 'balade' ? baladeSettings : courseSettings}
      <details class="pf-sec"><summary>${t('setup.ambiance')}</summary><div class="pf-body">
        <label class="check"><input type="checkbox" id="su-sound" ${su.sound ? 'checked' : ''}> ${t('setup.sound')}</label>
        <label class="check"><input type="checkbox" id="su-announcer" ${su.announcer ? 'checked' : ''}> ${t('setup.announcer')}</label>
        <label class="check"><input type="checkbox" id="su-coach" ${su.coach ? 'checked' : ''}> ${t('setup.coach')}</label>
        <p class="hint">${t('setup.ambianceHint')}</p>
      </div></details>
      <details class="pf-sec" ${sel?.entry ? 'open' : ''}><summary>${t('ride.routes')}</summary><div class="pf-body">
        ${worlds.map((w) => `
          <h4 class="sub">${t(`world.${w}` as I18nKey)}</h4>
          <ul class="routes">${ROUTES.filter((r) => r.world === w).map((r) => `
            <li><button data-route="${r.id}" class="${sel?.entry?.id === r.id ? 'sel' : ''}"><b>${escapeHtml(r.name)}</b><small>${escapeHtml(r.description)}</small></button></li>`).join('')}
          </ul>`).join('')}
        <h4 class="sub">${t('world.gpx')}</h4>
        <label class="file-btn">${t('ride.import')}<input type="file" accept=".gpx,application/gpx+xml" id="gpx-input" hidden></label>
        <p class="hint">${t('ride.importHint')}</p>
        ${sel && sel.distance > 100000 ? `<p class="warn">${t('ride.tooLong', { km: fmtKm(sel.distance, 0) })}</p>` : ''}
      </div></details>`;
  }

  /** Bloc de choix du départ et de génération d'un parcours Balade, pour la carte choisie. */
  private renderBaladeStart(region: MapRegion, opt: <T extends string | number>(values: readonly T[], cur: T, label: (v: T) => string) => string): string {
    const su = this.setup;
    const sel = this.selection;
    const presets = START_POINTS.filter((s) => pointInRegion(s.lat, s.lon, region));
    const centerName = `${t(region.nameKey)} — ${t('balade.center')}`;
    return `<div class="pf-body balade-start">
      <p class="hint">${t('balade.pickStart')}</p>
      <div class="starts">
        <button data-center class="chip ${this.freeStart?.name === centerName ? 'sel' : ''}">${escapeHtml(t('balade.center'))}</button>
        ${presets.map((s) => `<button data-start="${s.id}" class="chip ${this.freeStart?.name === s.name ? 'sel' : ''}">${escapeHtml(s.name)}</button>`).join('')}
      </div>
      <form class="search" id="free-search"><input type="search" id="free-q" placeholder="${t('free.search')}" autocomplete="off"><button type="submit">${t('free.go')}</button></form>
      ${this.searchResults.length ? `<div class="starts">${this.searchResults.map((r, i) => `<button data-res="${i}" class="chip ${this.freeStart?.name === r.name ? 'sel' : ''}">${escapeHtml(r.name)}</button>`).join('')}</div>` : ''}
      <div class="grid2">
        <label>${t('balade.distance')}<select id="su-balkm">${opt([10, 15, 25, 40, 60] as const, su.baladeKm as 10, (v) => `${v} km`)}</select></label>
        <label>${t('balade.type')}<select id="su-balloop">${opt(['loop', 'outback'] as const, su.baladeLoop ? 'loop' : 'outback', (v) => t(`balade.${v}` as I18nKey))}</select></label>
      </div>
      <button class="primary wide" id="bal-gen" ${this.freeStart && !this.generating ? '' : 'disabled'}>${this.generating ? t('balade.generating') : t('balade.generate')}</button>
      ${sel?.generated ? `<p class="hint">${t('balade.generated', { km: fmtKm(sel.distance, 1) })}</p>` : ''}
    </div>`;
  }

  private bindRideTab(): void {
    this.ui.querySelectorAll<HTMLElement>('[data-start]').forEach((el) =>
      el.addEventListener('click', () => {
        const s = START_POINTS.find((p) => p.id === el.dataset.start);
        if (s) this.freeStart = { name: s.name, lat: s.lat, lon: s.lon };
        this.selection = null;
        this.renderHome();
      }),
    );
    this.ui.querySelectorAll<HTMLElement>('[data-res]').forEach((el) =>
      el.addEventListener('click', () => {
        this.freeStart = this.searchResults[Number(el.dataset.res)] ?? null;
        this.selection = null;
        this.renderHome();
      }),
    );
    $<HTMLFormElement>(this.ui, '#free-search')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = $<HTMLInputElement>(this.ui, '#free-q').value.trim();
      if (q.length < 3) return;
      this.searchResults = await searchPlaces(q, this.baladeRegion).catch(() => []);
      this.message = this.searchResults.length ? '' : t('free.notFound');
      this.renderHome();
    });
    // modes et réglages de la sortie (enregistrés avec le profil)
    const saveSetup = (patch: Partial<RideSetup>, rerender = true) => {
      Object.assign(this.setup, patch);
      writeSave(this.save);
      if (rerender) this.renderHome();
    };
    // choix de haut niveau : Balade (solo/groupe) ou Course
    this.ui.querySelectorAll<HTMLElement>('[data-top]').forEach((el) =>
      el.addEventListener('click', () => {
        const top = el.dataset.top;
        if (top === 'course') saveSetup({ mode: 'race' });
        else saveSetup({ mode: this.setup.mode === 'race' ? 'free' : this.setup.mode });
      }),
    );
    // Balade : solo ou en groupe
    this.ui.querySelectorAll<HTMLElement>('[data-balade]').forEach((el) =>
      el.addEventListener('click', () => saveSetup({ mode: el.dataset.balade as RideMode })),
    );
    // choix de la carte
    this.ui.querySelectorAll<HTMLElement>('[data-region]').forEach((el) =>
      el.addEventListener('click', () => {
        this.selection = null;
        this.freeStart = null;
        this.searchResults = [];
        saveSetup({ baladeRegion: el.dataset.region as RegionId });
      }),
    );
    // départ au centre de la carte
    $(this.ui, '[data-center]')?.addEventListener('click', () => {
      const r = this.baladeRegion;
      if (!r) return;
      this.freeStart = { name: `${t(r.nameKey)} — ${t('balade.center')}`, lat: r.center.lat, lon: r.center.lon };
      this.selection = null;
      this.renderHome();
    });
    $<HTMLSelectElement>(this.ui, '#su-balkm')?.addEventListener('change', (e) => saveSetup({ baladeKm: Number((e.target as HTMLSelectElement).value) }, false));
    $<HTMLSelectElement>(this.ui, '#su-balloop')?.addEventListener('change', (e) => saveSetup({ baladeLoop: (e.target as HTMLSelectElement).value === 'loop' }, false));
    $(this.ui, '#bal-gen')?.addEventListener('click', () => this.generateBalade());
    this.ui.querySelectorAll<HTMLElement>('[data-level]').forEach((el) =>
      el.addEventListener('click', () => saveSetup({ difficulty: el.dataset.level as Difficulty })),
    );
    // type de course : étape classique ou contre-la-montre
    this.ui.querySelectorAll<HTMLElement>('[data-racetype]').forEach((el) =>
      el.addEventListener('click', () => saveSetup({ raceType: el.dataset.racetype as RaceType })),
    );
    // format de course : épreuve d'un jour ou tour à étapes
    this.ui.querySelectorAll<HTMLElement>('[data-fmt]').forEach((el) =>
      el.addEventListener('click', () => saveSetup({ raceFormat: el.dataset.fmt as RaceFormat })),
    );
    this.ui.querySelectorAll<HTMLElement>('[data-tourmode]').forEach((el) =>
      el.addEventListener('click', () => saveSetup({ tourMode: el.dataset.tourmode as TourMode })),
    );
    $<HTMLSelectElement>(this.ui, '#tour-km')?.addEventListener('change', (e) => saveSetup({ raceKm: Number((e.target as HTMLSelectElement).value) }, false));
    $(this.ui, '#tour-start')?.addEventListener('click', () => this.startTour());
    // composition de la course : nb d'équipes et total de coureurs (mise à jour en direct)
    const updateComposition = () => {
      const sizes = teamSizes(this.setup.raceRidersTotal, this.setup.raceTeams);
      const hint = $(this.ui, '#comp-hint');
      if (hint) hint.textContent = t('setup.composition', { teams: this.setup.raceTeams, total: sizes.reduce((a, b) => a + b, 0) });
    };
    const raceRange = (id: string, key: 'raceTeams' | 'raceRidersTotal', labelKey: I18nKey) => {
      const el = $<HTMLInputElement>(this.ui, `#${id}`);
      el?.addEventListener('input', () => {
        saveSetup({ [key]: Number(el.value) } as Partial<RideSetup>, false);
        (el.parentElement!.firstChild as ChildNode).textContent = t(labelKey, { n: el.value });
        updateComposition();
      });
    };
    raceRange('su-teams', 'raceTeams', 'setup.teams');
    raceRange('su-total', 'raceRidersTotal', 'setup.total');
    const range = (id: string, apply: (v: number) => Partial<RideSetup>) => {
      const el = $<HTMLInputElement>(this.ui, `#${id}`);
      el?.addEventListener('input', () => {
        saveSetup(apply(Number(el.value)), false);
        const lbl = el.parentElement!.firstChild!;
        lbl.textContent = id === 'su-pace'
          ? t('setup.pace', { p: el.value, w: Math.round((Number(el.value) / 100) * this.profile.ftp) })
          : t(this.setup.mode === 'race' ? 'setup.rivals' : 'setup.riders', { n: el.value, total: Number(el.value) + 1 });
      });
    };
    range('su-riders', (v) => ({ riders: v }));
    range('su-pace', (v) => ({ pace: v / 100 }));
    $<HTMLInputElement>(this.ui, '#su-wait')?.addEventListener('change', (e) => saveSetup({ wait: (e.target as HTMLInputElement).checked }, false));
    $<HTMLInputElement>(this.ui, '#su-relay')?.addEventListener('change', (e) => saveSetup({ relay: (e.target as HTMLInputElement).checked }, false));
    $<HTMLInputElement>(this.ui, '#su-signs')?.addEventListener('change', (e) => saveSetup({ signSprints: (e.target as HTMLInputElement).checked }, false));
    $<HTMLInputElement>(this.ui, '#su-sound')?.addEventListener('change', (e) => saveSetup({ sound: (e.target as HTMLInputElement).checked }, false));
    $<HTMLInputElement>(this.ui, '#su-announcer')?.addEventListener('change', (e) => saveSetup({ announcer: (e.target as HTMLInputElement).checked }, false));
    $<HTMLInputElement>(this.ui, '#su-coach')?.addEventListener('change', (e) => saveSetup({ coach: (e.target as HTMLInputElement).checked }, false));
    $<HTMLSelectElement>(this.ui, '#su-km')?.addEventListener('change', (e) => saveSetup({ raceKm: Number((e.target as HTMLSelectElement).value) }, false));
    $<HTMLSelectElement>(this.ui, '#su-wind')?.addEventListener('change', (e) => saveSetup({ wind: (e.target as HTMLSelectElement).value as RideSetup['wind'] }));
    $<HTMLSelectElement>(this.ui, '#su-winddir')?.addEventListener('change', (e) => saveSetup({ windDir: (e.target as HTMLSelectElement).value as RideSetup['windDir'] }, false));
    this.ui.querySelectorAll<HTMLElement>('[data-route]').forEach((el) =>
      el.addEventListener('click', () => this.selectDemo(el.dataset.route!)),
    );
    $<HTMLInputElement>(this.ui, '#gpx-input')?.addEventListener('change', async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      const text = await file.text();
      this.selectGpx(text, file.name.replace(/\.gpx$/i, ''));
    });
  }

  private async selectDemo(id: string): Promise<void> {
    const entry = ROUTES.find((r) => r.id === id);
    if (!entry) return;
    try {
      const text = await (await fetch(entry.file)).text();
      this.selectGpx(text, entry.name, entry);
    } catch (e) {
      this.message = t('load.error', { msg: String(e) });
      this.renderHome();
    }
  }

  /** Génère un parcours Balade (boucle ou aller-retour) de la distance choisie depuis le départ. */
  private async generateBalade(): Promise<void> {
    const region = this.baladeRegion;
    const start = this.freeStart;
    if (!region || !start || this.generating) return;
    this.generating = true;
    this.message = '';
    this.renderHome();
    try {
      const km = this.setup.baladeKm;
      const { net } = await fetchRoadGraph(start, km);
      const res = buildLoop(net, start, km, { loop: this.setup.baladeLoop });
      if (!res) {
        this.message = t('balade.failed');
      } else {
        const name = `${km} km — ${start.name}`;
        const route = Route.fromPoints(name, res.points);
        this.selection = { name, gpx: '', distance: route.length, ascent: route.totalAscent, world: 'ign', route, generated: true };
      }
    } catch {
      this.message = t('balade.failed');
    } finally {
      this.generating = false;
      this.renderHome();
    }
  }

  // ----- Tour à étapes (course par étapes)

  /** Démarre un tour : Tour de la carte (un graphe téléchargé une fois) ou Tour de France (par étape). */
  private async startTour(): Promise<void> {
    if (this.generating) return;
    const france = this.setup.tourMode === 'france';
    const region = this.baladeRegion;
    if (!france && !region) return;
    if (!this.profile.configured) {
      this.tab = 'profile'; this.pfOpen.add('rider'); this.message = t('pf.ftpRequired'); this.renderHome(); return;
    }
    const seed = Math.floor(Math.random() * 1e6);
    this.tourNet = null;
    if (france) {
      this.tour = buildTourDeFrance(this.setup.raceKm, seed);
    } else {
      this.generating = true; this.message = ''; this.renderHome();
      try {
        const { net } = await fetchRoadGraph(region!.center, this.setup.raceKm);
        this.tourNet = net;
      } catch {
        this.message = t('balade.failed'); this.generating = false; this.renderHome(); return;
      }
      this.generating = false;
      this.tour = buildTour(region!.id, this.setup.raceKm, seed);
    }
    this.tourRoster = buildRoster({ seed, teams: this.setup.raceTeams, ridersTotal: this.setup.raceRidersTotal, difficulty: this.setup.difficulty, playerFtp: this.profile.ftp, playerTeam: this.profile.teamId });
    const myTeam = teamById(this.profile.teamId);
    this.tourContenders = [
      { id: 'player', name: this.profile.name || t('rep.you'), team: myTeam?.name ?? '', teamColor: this.profile.jerseyColor, isPlayer: true, young: true },
      ...this.tourRoster.map((r) => {
        const tm = teamById(r.teamId);
        return { id: r.id, name: shortName(r), team: tm?.name ?? '', teamColor: tm?.jersey[0] ?? '#888', isPlayer: false, young: r.young };
      }),
    ];
    await this.prepareStage();
  }

  /** Prépare l'étape courante : génère la route (circuit IGN par ville, ou repli simulé), les points à enjeu, puis l'intro. */
  private async prepareStage(): Promise<void> {
    const tour = this.tour;
    if (!tour) return;
    const stage = tour.stages[tour.current];
    const center = stage.host ?? regionById(tour.region!)!.center;
    const loop = stage.kind !== 'itt';
    const stageSeed = tour.seed + stage.n * 131;
    let points: GpxPoint[] | undefined;
    let world: 'ign' | 'sim' = 'ign';
    if (stage.host) {
      // Tour de France : circuit sur vraies routes IGN autour de la ville-hôte, téléchargé par étape
      this.generating = true; this.message = ''; this.renderHome();
      try {
        const { net } = await fetchRoadGraph(center, stage.km);
        points = buildLoop(net, center, stage.km, { loop, seed: stageSeed })?.points;
      } catch { /* IGN indisponible → repli simulé ci-dessous */ }
      this.generating = false;
      if (!points) { points = syntheticLoop(center, stage.km, stage.terrain ?? 'flat', stageSeed); world = 'sim'; }
    } else {
      // Tour de la carte : un seul réseau routier téléchargé au départ
      if (!this.tourNet) return;
      points = buildLoop(this.tourNet, center, stage.km, { loop, seed: stageSeed })?.points;
      if (!points) { this.message = t('balade.failed'); this.renderHome(); return; }
    }
    const title = stage.host && stage.from ? `${stage.from} → ${stage.host.name}` : `${t(tour.nameKey)} — ${t('stage.n', { n: stage.n })}`;
    const route = Route.fromPoints(title, points);
    const profile = profileFrom(route.length, (d) => { const sm = route.sampleAt(d); return { ele: sm.ele, surface: sm.surface }; });
    // pas de sprints intermédiaires ni de sommets classés en contre-la-montre
    const scoring = stage.kind === 'road' ? buildScoringPoints(profile, route.length) : [];
    this.tourStage = { stage, route, scoring, world };
    this.showStageIntro();
  }

  /** Écran d'intro d'une étape : numéro, type, distance ; puis départ (garage) ou abandon du tour. */
  private showStageIntro(): void {
    const tour = this.tour, ts = this.tourStage;
    if (!tour || !ts) return;
    document.querySelector('.modal')?.remove();
    const modal = document.createElement('div');
    modal.className = 'modal';
    // libellé du type d'étape : relief pour une étape en ligne du Tour de France, sinon type d'épreuve
    const kindKey = (ts.stage.kind === 'road' && ts.stage.terrain ? `stage.${ts.stage.terrain}` : `stage.${ts.stage.kind}`) as I18nKey;
    const place = ts.stage.host && ts.stage.from ? `<h4 class="sub">${escapeHtml(ts.stage.from)} → ${escapeHtml(ts.stage.host.name)}</h4>` : '';
    modal.innerHTML = `
      <div class="card">
        <h2>${escapeHtml(t(tour.nameKey))}</h2>
        <h3>${t('stage.n', { n: ts.stage.n })} / ${tour.stages.length} · ${t(kindKey)}</h3>
        ${place}
        <p>${fmtKm(ts.route.length)} km · ${fmtNum(ts.route.totalAscent)} m D+</p>
        <div class="row">
          <button class="primary" data-act="go">${t('tour.startStage')}</button>
          <button data-act="quit">${t('tour.quit')}</button>
        </div>
      </div>`;
    this.ui.appendChild(modal);
    modal.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (act === 'go') {
        modal.remove();
        // prologue et CLM par équipe = contre-la-montre ; étapes en ligne = course classique
        this.setup.raceType = ts.stage.kind === 'road' ? 'road' : 'tt';
        this.openGarage({ kind: 'gpx', route: ts.route, world: ts.world });
      } else if (act === 'quit') {
        modal.remove();
        this.endTour();
      }
    });
  }

  /** Arrivée d'une sortie : si un tour est en cours, bilan d'étape ; sinon bilan normal. */
  private onRideFinish(s: RideSummary, samples: Sample[], ranking: RankEntry[], stageScores?: StageScore[]): void {
    if (this.tour && this.tourStage && stageScores) {
      const tour = this.tour, stage = this.tourStage.stage;
      tour.results.push(stageScores);
      applyStageFatigue(this.tourRoster, stage.kind, stage.km); // la fatigue se reporte sur l'étape suivante
      tour.current++;
      if (samples.length > 10) { this.save.history.unshift(s); this.save.xp += s.xp; writeSave(this.save); }
      this.showStageReport(stageScores, stage);
      return;
    }
    this.showReport(s, samples, ranking);
  }

  /** Repère coloré des maillots portés par un coureur (jaune, vert, à pois, blanc). */
  private jerseyBadge(id: string, j: ReturnType<typeof jerseys>): string {
    return `${j.yellow === id ? '🟡' : ''}${j.green === id ? '🟢' : ''}${j.polka === id ? '🔴' : ''}${j.white === id ? '⚪' : ''}`;
  }

  /** Bilan d'une étape : podium de l'étape + classement général + maillots ; puis étape suivante. */
  private showStageReport(scores: StageScore[], stage: Stage): void {
    const tour = this.tour!;
    const nameOf = (id: string) => this.tourContenders.find((c) => c.id === id)?.name ?? id;
    const done = tour.current >= tour.stages.length;
    const podium = scores.filter((x) => x.time !== null).sort((a, b) => a.time! - b.time!).slice(0, 5);
    const gc = timeClassification(this.tourContenders, tour.results).slice(0, 10);
    const j = jerseys(this.tourContenders, tour.results);
    document.querySelector('.modal')?.remove();
    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.innerHTML = `
      <div class="card report">
        <h2>${escapeHtml(t(tour.nameKey))}</h2>
        <h3>${t('stage.result', { n: stage.n })}</h3>
        <ol class="podium">${podium.map((r, i) => `<li class="${r.id === 'player' ? 'me' : ''}"><b>${i + 1}. ${escapeHtml(nameOf(r.id))}</b><span>${fmtTime(r.time!)}</span></li>`).join('')}</ol>
        <h4>${t('tour.gc')}</h4>
        <ol class="podium">${gc.map((l) => `<li class="${l.isPlayer ? 'me' : ''}"><b>${l.rank}. ${this.jerseyBadge(l.id, j)} ${escapeHtml(l.name)}</b><span>${l.rank === 1 ? fmtTime(l.value) : `+${fmtTime(l.gap)}`}</span></li>`).join('')}</ol>
        <button class="big" data-act="next">${done ? t('tour.final') : t('tour.next')}</button>
      </div>`;
    this.ui.appendChild(modal);
    modal.addEventListener('click', (e) => {
      if (!(e.target as HTMLElement).closest('[data-act="next"]')) return;
      modal.remove();
      this.exitRide();
      if (done) this.showTourFinal(); else void this.prepareStage();
    });
  }

  /** Palmarès final du tour : les 4 maillots + le classement général ; puis retour à l'accueil. */
  private showTourFinal(): void {
    const tour = this.tour!;
    const nameOf = (id: string | null) => id ? (this.tourContenders.find((c) => c.id === id)?.name ?? id) : '—';
    const gc = timeClassification(this.tourContenders, tour.results).slice(0, 10);
    const j = jerseys(this.tourContenders, tour.results);
    document.querySelector('.modal')?.remove();
    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.innerHTML = `
      <div class="card report">
        <h2>${escapeHtml(t(tour.nameKey))} — ${t('tour.palmares')}</h2>
        <dl>
          <div><dt>🟡 ${t('jersey.yellow')}</dt><dd>${escapeHtml(nameOf(j.yellow))}</dd></div>
          <div><dt>🟢 ${t('jersey.green')}</dt><dd>${escapeHtml(nameOf(j.green))}</dd></div>
          <div><dt>🔴 ${t('jersey.polka')}</dt><dd>${escapeHtml(nameOf(j.polka))}</dd></div>
          <div><dt>⚪ ${t('jersey.white')}</dt><dd>${escapeHtml(nameOf(j.white))}</dd></div>
        </dl>
        <h4>${t('tour.gc')}</h4>
        <ol class="podium">${gc.map((l) => `<li class="${l.isPlayer ? 'me' : ''}"><b>${l.rank}. ${this.jerseyBadge(l.id, j)} ${escapeHtml(l.name)}</b><span>${l.rank === 1 ? fmtTime(l.value) : `+${fmtTime(l.gap)}`}</span></li>`).join('')}</ol>
        <button class="big" data-act="done">${t('rep.home')}</button>
      </div>`;
    this.ui.appendChild(modal);
    modal.addEventListener('click', (e) => {
      if (!(e.target as HTMLElement).closest('[data-act="done"]')) return;
      modal.remove();
      this.endTour();
    });
  }

  /** Termine et nettoie le tour en cours. */
  private endTour(): void {
    this.tour = null;
    this.tourRoster = [];
    this.tourContenders = [];
    this.tourNet = null;
    this.tourStage = null;
    this.renderHome();
  }

  private selectGpx(text: string, fallbackName: string, entry?: RouteEntry): void {
    const gpx = parseGpx(text, fallbackName);
    this.message = '';
    if (gpx.points.length < 2) {
      this.message = t('err.gpx');
      this.renderHome();
      return;
    }
    // Dans une des 2 cartes → vraies données IGN ; sinon → monde entièrement simulé.
    const region = regionForPoints(gpx.points);
    const world: 'ign' | 'sim' = region ? 'ign' : 'sim';
    if (!region) this.message = t('ride.simWorld');
    try {
      const route = Route.fromPoints(entry?.name ?? gpx.name, gpx.points);
      this.selection = { name: entry?.name ?? gpx.name, gpx: text, distance: route.length, ascent: route.totalAscent, entry, world, route };
      this.freeStart = null;
    } catch {
      this.message = t('err.gpx');
    }
    this.renderHome();
  }

  // ----- Onglet « Capteurs »

  private renderDevicesTab(): string {
    const kinds: SensorKind[] = ['trainer', 'hr', 'power', 'cadence'];
    const supported = this.devices.supported;
    return `
      ${supported ? '' : `<p class="warn">${t('dev.unsupported')}</p>`}
      ${!supported && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent) ? `<p class="warn">${t('dev.linux')}</p>` : ''}
      ${this.profile.shifting === 'virtual' && this.devices.sensors.trainer?.status === 'connected' && !this.devices.trainer ? `<p class="warn">${t('dev.virtualNeedsControl')}</p>` : ''}
      <ul class="devices">${kinds.map((k) => {
        const s = this.devices.sensors[k];
        const status = s ? t(`dev.status.${s.status}` as I18nKey) : '';
        const extra = k === 'trainer' && s?.status === 'connected'
          ? ` · ${s instanceof FtmsTrainer && s.controllable ? t('dev.controllable') : t('dev.notControllable')}` : '';
        return `<li>
          <div><b>${t(`dev.${k}` as I18nKey)}</b><small>${s ? `${escapeHtml(s.name)} — ${status}${extra}` : ''}</small></div>
          ${s ? `<button data-disc="${k}">${t('dev.disconnect')}</button>` : `<button class="primary" data-conn="${k}" ${supported ? '' : 'disabled'}>${t('dev.connect')}</button>`}
        </li>`;
      }).join('')}
      <li class="click-row">
        <div><b>${t('dev.click')}</b><small>${this.click.name ? `${escapeHtml(this.click.name)} — ` : ''}${t(`click.${this.click.status}` as I18nKey)}</small></div>
        ${this.click.status === 'connected'
          ? `<button id="click-disc">${t('dev.disconnect')}</button>`
          : `<button class="primary" id="click-conn" ${supported ? '' : 'disabled'}>${t('dev.connect')}</button>`}
      </li></ul>
      <p class="hint">${t('dev.clickHint')}</p>
      <p class="hint">${t('dev.watchHint')}</p>
      <label class="check"><input type="checkbox" id="demo" ${this.devices.demoForced ? 'checked' : ''}> ${t('dev.demo')}</label>`;
  }

  private bindDevicesTab(): void {
    $(this.ui, '#click-conn')?.addEventListener('click', async () => {
      try {
        await this.click.connect();
        this.message = '';
      } catch (e) {
        const err = e as Error;
        if (err.name !== 'NotFoundError') this.message = t('dev.error', { msg: err.message || err.name });
      }
      this.renderHome();
    });
    $(this.ui, '#click-disc')?.addEventListener('click', () => {
      this.click.disconnect();
      this.renderHome();
    });
    this.ui.querySelectorAll<HTMLButtonElement>('[data-conn]').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          await this.devices.connect(b.dataset.conn as SensorKind);
          this.message = '';
        } catch (e) {
          const err = e as Error;
          // NotFoundError = l'utilisateur a fermé la fenêtre de choix : pas une erreur
          if (err.name !== 'NotFoundError') this.message = t('dev.error', { msg: err.message || err.name });
        }
        this.renderHome();
      }),
    );
    this.ui.querySelectorAll<HTMLButtonElement>('[data-disc]').forEach((b) =>
      b.addEventListener('click', () => {
        this.devices.disconnect(b.dataset.disc as SensorKind);
        this.renderHome();
      }),
    );
    $<HTMLInputElement>(this.ui, '#demo')?.addEventListener('change', (e) => {
      this.devices.demoForced = (e.target as HTMLInputElement).checked;
    });
  }

  // ----- Onglet « Profil »

  private renderProfileTab(): string {
    const p = this.profile;
    const a = p.appearance;
    const params = buildParams({ weightKg: p.weightKg, heightCm: p.heightCm, frame: p.frame, wheels: p.wheels, kit: p.kit });
    const opt = <T extends string | number>(values: readonly T[], cur: T, label: (v: T) => string) =>
      values.map((v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${escapeHtml(label(v))}</option>`).join('');
    const sel = <T extends string | number>(id: string, label: I18nKey, values: readonly T[], cur: T, lbl: (v: T) => string) =>
      `<label>${t(label)}<select id="${id}">${opt(values, cur, lbl)}</select></label>`;
    const num = (id: string, label: I18nKey, v: number, min: number, max: number, step = 1) =>
      `<label>${t(label)}<input type="number" id="${id}" value="${v}" min="${min}" max="${max}" step="${step}"></label>`;
    const color = (id: string, label: I18nKey, v: string) => `<label>${t(label)}<input type="color" id="${id}" value="${v}"></label>`;
    const check = (id: string, label: I18nKey, v: boolean) => `<label class="check"><input type="checkbox" id="${id}" ${v ? 'checked' : ''}> ${t(label)}</label>`;
    const swatches = (name: string, label: I18nKey, values: string[], cur: string) => `
      <div class="swatches"><span>${t(label)}</span><div>${values.map((c) =>
        `<label class="swatch" style="--c:${c}"><input type="radio" name="${name}" value="${c}" ${c === cur ? 'checked' : ''}></label>`).join('')}</div></div>`;
    const tr = (prefix: string) => (v: string | number) => t(`${prefix}.${v}` as I18nKey);
    const section = (id: string, label: I18nKey, body: string) =>
      `<details class="pf-sec" data-sec="${id}" ${this.pfOpen.has(id) ? 'open' : ''}><summary>${t(label)}</summary><div class="pf-body">${body}</div></details>`;

    const rider = `
      <label>${t('pf.name')}<input type="text" id="pf-name" value="${escapeHtml(p.name)}" maxlength="30"></label>
      <div class="grid2">
        ${num('pf-weight', 'pf.weight', p.weightKg, 30, 200, 0.5)}
        ${num('pf-height', 'pf.height', p.heightCm, 120, 220)}
        ${num('pf-ftp', 'pf.ftp', p.ftp, 80, 600)}
        ${num('pf-hrmax', 'pf.hrmax', p.hrMax, 100, 230)}
      </div>
      ${swatches('pf-skin', 'pf.skin', SKIN_TONES, a.skin)}
      <div class="grid2">
        ${sel('pf-hair', 'pf.hair', ['short', 'long', 'ponytail', 'bald'] as const, a.hair, tr('hair'))}
        ${sel('pf-beard', 'pf.beard', ['none', 'stubble', 'full'] as const, a.beard, tr('beard'))}
      </div>
      ${swatches('pf-haircolor', 'pf.hairColor', HAIR_COLORS, a.hairColor)}`;

    const kit = `
      <div class="team-pick">
        <img id="pf-portrait" class="portrait" src="${riderPortrait(this.engine.renderer, this.look())}" alt="">
        <label>${t('pf.team')}<select id="pf-team">
          <option value="">${t('pf.team.custom')}</option>
          <option value="${MY_TEAM_ID}" ${p.teamId === MY_TEAM_ID ? 'selected' : ''}>${t('pf.team.mine')}</option>
          <optgroup label="${t('pf.team.pro')}">
          ${TEAMS.map((tm) => `<option value="${tm.id}" ${tm.id === p.teamId ? 'selected' : ''}>${escapeHtml(tm.name)}</option>`).join('')}
          </optgroup>
        </select></label>
      </div>
      <label id="pf-myteam-row" style="${p.teamId === MY_TEAM_ID ? '' : 'display:none'}">${t('pf.myTeamName')}
        <input type="text" id="pf-myteam" maxlength="32" value="${escapeHtml(p.myTeamName)}" placeholder="${t('pf.myTeamPh')}"></label>
      <p class="hint">${t('pf.teamHint')}</p>
      ${sel('pf-pattern', 'pf.pattern', ['solid', 'hoops', 'diagonal', 'chest', 'shoulders', 'band', 'split', 'checker', 'polka', 'gradient'] as const, a.pattern, tr('pat'))}
      <div class="grid3">
        ${color('pf-j1', 'pf.jersey', p.jerseyColor)}
        ${color('pf-j2', 'pf.jersey2', p.jerseyColor2)}
        ${color('pf-j3', 'pf.jersey3', a.jerseyColor3)}
      </div>
      <div class="grid3">
        ${color('pf-shorts', 'pf.shorts', a.shortsColor)}
        ${sel('pf-sleeves', 'pf.sleeves', ['short', 'long'] as const, a.sleeves, tr('sleeves'))}
        ${sel('pf-gloves', 'pf.gloves', ['none', 'mitts', 'full'] as const, a.gloves, tr('gloves'))}
      </div>
      <div class="grid2">
        ${sel('pf-helmet', 'pf.helmetType', ['road', 'aero', 'tt'] as const, a.helmetType, tr('helmet'))}
        ${color('pf-hc', 'pf.helmetColor', p.helmetColor)}
      </div>
      <div class="grid2">
        ${check('pf-glasses', 'pf.glasses', a.glasses)}
        ${sel('pf-lens', 'pf.lens', ['dark', 'blue', 'red', 'orange', 'clear'] as const, a.lens, tr('lens'))}
      </div>
      <div class="grid2">
        ${sel('pf-gmodel', 'pf.glassesModel', ['shield', 'halfrim', 'wrap'] as const, a.glassesModel ?? 'shield', tr('glasses'))}
        ${color('pf-gframe', 'pf.glassesFrame', a.glassesFrame ?? '#f2f2f2')}
      </div>
      <div class="grid3">
        ${color('pf-shoes', 'pf.shoes', a.shoeColor)}
        ${sel('pf-sockh', 'pf.socks', ['low', 'mid', 'high'] as const, a.sockHeight, tr('socks'))}
        ${color('pf-sockc', 'pf.sockColor', a.sockColor)}
      </div>
      ${check('pf-over', 'pf.overshoes', p.kit.overshoes)}`;

    const bike = `
      <div class="grid2">
        ${sel('pf-frame', 'pf.frame', ['climb', 'aero', 'gravel', 'tt', 'mtb'] as const, p.frame, tr('frame'))}
        <label>${t('pf.wheels')}<select id="pf-wheels">${WHEEL_ORDER.map((w) =>
          `<option value="${w}" ${w === p.wheels ? 'selected' : ''} ${wheelAllowed(p.frame, w) ? '' : 'disabled'}>${escapeHtml(`${t(`wheel.${w}` as I18nKey)} · ${fmtNum(WHEELS[w].grams, 0)} g`)}</option>`).join('')}</select></label>
      </div>
      <div id="pf-wheelinfo" class="wheel-info">${wheelInfoHtml(p.frame, p.wheels)}</div>
      <div class="grid3">
        ${color('pf-fc', 'pf.frameColor', a.frameColor)}
        ${color('pf-fc2', 'pf.frameColor2', a.frameColor2)}
        ${sel('pf-finish', 'pf.finish', ['photo', 'gloss', 'matte'] as const, a.finish, tr('finish'))}
      </div>
      <div class="grid2">
        ${check('pf-forkon', 'pf.forkColor', !!a.forkColor)}
        ${color('pf-fork', 'pf.forkColorPick', a.forkColor || a.frameColor2)}
      </div>
      <div class="grid3">
        ${sel('pf-group', 'pf.groupset', ['black', 'silver'] as const, a.groupset, tr('group'))}
        ${color('pf-tape', 'pf.barTape', a.barTape)}
        ${color('pf-saddle', 'pf.saddle', a.saddleColor)}
      </div>
      <div class="grid3">
        ${sel('pf-tirewall', 'pf.tireWall', ['black', 'tan', 'blue', 'red', 'white', 'yellow', 'green'] as const, a.tireWall, tr('tire'))}
        ${sel('pf-bottles', 'pf.bottles', [0, 1, 2] as const, a.bottles, (v) => String(v))}
        ${color('pf-bottlec', 'pf.bottleColor', a.bottleColor)}
      </div>
      ${check('pf-computer', 'pf.computer', a.computer)}
      ${check('pf-towel', 'pf.towel', a.towel)}`;

    const drive = `
      <label>${t('pf.difficulty', { v: Math.round(p.trainerDifficulty * 100) })}<input type="range" id="pf-diff" min="0" max="100" step="5" value="${Math.round(p.trainerDifficulty * 100)}"></label>
      <fieldset><legend>${t('pf.shifting')}</legend>
        <label class="check"><input type="radio" name="pf-shift" value="virtual" ${p.shifting === 'virtual' ? 'checked' : ''}> ${t('pf.shift.virtual')}</label>
        <label class="check"><input type="radio" name="pf-shift" value="manual" ${p.shifting === 'manual' ? 'checked' : ''}> ${t('pf.shift.manual')}</label>
        <h4 class="sub">${t('pf.realSetup')}</h4>
        <div class="grid2">
          ${num('pf-ring', 'pf.chainring', p.chainring, 20, 60)}
          ${num('pf-cog', 'pf.cog', p.cogTeeth, 10, 36)}
        </div>
        <p class="hint">${t('pf.cogHint')}</p>
        <h4 class="sub">${t('pf.virtualSetup')}</h4>
        <div class="grid3">
          <label>${t('pf.rings')}<select id="pf-rings">${Object.keys(CHAINRINGS).map((k) => `<option value="${k}" ${k === p.drivetrain.chainrings ? 'selected' : ''}>${CHAINRINGS[k].length > 1 ? `${k} (${t('pf.double')})` : `${k} (${t('pf.single')})`}</option>`).join('')}</select></label>
          <label>${t('pf.cassette')}<select id="pf-cassette">${Object.keys(CASSETTES).map((k) => `<option value="${k}" ${k === p.drivetrain.cassette ? 'selected' : ''}>${k}</option>`).join('')}</select></label>
          <label>${t('pf.tire')}<select id="pf-tire">${(Object.keys(TIRES) as TireId[]).map((k) => `<option value="${k}" ${k === p.drivetrain.tire ? 'selected' : ''}>${k}</option>`).join('')}</select></label>
        </div>
        <label class="check"><input type="checkbox" id="pf-seq" ${p.drivetrain.sequential ? 'checked' : ''}> ${t('pf.sequential')}</label>
        <div class="grid3">
          <label>${t('pf.keyUp')}<input type="text" readonly class="keycap" id="pf-kup" value="${escapeHtml(p.keyGearUp)}"></label>
          <label>${t('pf.keyDown')}<input type="text" readonly class="keycap" id="pf-kdown" value="${escapeHtml(p.keyGearDown)}"></label>
          <label>${t('pf.keyFront')}<input type="text" readonly class="keycap" id="pf-kfront" value="${escapeHtml(p.keyFront)}"></label>
        </div>
        <p class="hint">${t('pf.keyHint')}</p>
      </fieldset>`;

    const display = `
      <div class="grid2">
        ${sel('pf-room', 'pf.room', ['neon', 'workshop', 'living', 'loft'] as const, a.room, tr('room'))}
        ${sel('pf-style', 'pf.style', ['smooth', 'facet'] as const, a.style, tr('style'))}
      </div>
      <div class="grid2">
        ${check('pf-neonon', 'pf.neonOn', a.neonOn)}
        ${color('pf-neon', 'pf.neonColor', a.neonColor)}
      </div>
      <div class="grid2">
        ${sel('pf-quality', 'pf.quality', ['low', 'medium', 'high'] as const, p.quality, tr('q'))}
        ${sel('pf-lang', 'pf.lang', ['fr', 'en'] as const, p.lang, (v) => (v === 'fr' ? 'Français' : 'English'))}
      </div>`;

    // aide des touches pendant la sortie (les raccourcis ne sont documentés nulle part ailleurs)
    const kbd = (k: string) => `<kbd>${escapeHtml(k)}</kbd>`;
    const help = `
      <ul class="keys">
        <li><span class="k">${kbd('C')} ${kbd('1')}–${kbd('5')}</span><span>${t('help.cam')}</span></li>
        <li><span class="k">${kbd('B')}</span><span>${t('help.back')}</span></li>
        <li><span class="k">${kbd('←')} ${kbd('→')} ${kbd('U')}</span><span>${t('help.steer')}</span></li>
        <li><span class="k">${kbd('H')}</span><span>${t('help.hud')}</span></li>
        <li><span class="k">${kbd('M')}</span><span>${t('help.sound')}</span></li>
        <li><span class="k">${kbd('V')}</span><span>${t('help.speaker')}</span></li>
        <li><span class="k">${kbd('D')}</span><span>${t('help.coach')}</span></li>
        <li><span class="k">${kbd('Esc')} ${kbd('P')}</span><span>${t('help.pause')}</span></li>
        <li><span class="k">${kbd('T')} ${kbd('G')} ${kbd('E')} ${kbd('L')} ${kbd('A')} ${kbd('R')}</span><span>${t('help.orders')}</span></li>
      </ul>`;

    return `
      <form class="profile" id="profile-form">
        ${section('rider', 'pf.sec.rider', rider)}
        ${section('kit', 'pf.sec.kit', kit)}
        ${section('bike', 'pf.sec.bike', bike)}
        ${section('effect', 'effect.title', `
          <p class="hint" id="pf-physics">${t('pf.physics', { mass: fmtNum(params.mass, 1), cda: fmtNum(params.cda, 3) })}</p>
          <div class="effect" id="pf-effect">${roadEffectHtml(p)}</div>`)}
        ${section('drive', 'pf.sec.drive', drive)}
        ${section('display', 'pf.sec.display', display)}
        ${section('help', 'help.title', help)}
        <p class="hint preview-note" id="pf-dirty" hidden>${t('pf.preview')}</p>
        <button type="submit" class="primary big">${t('pf.save')}</button>
      </form>
      <h3>${t('pf.backup')}</h3>
      <p class="hint">${t('pf.backupHint')}</p>
      <div class="row">
        <button id="bk-export">${t('pf.export')}</button>
        <label class="file-btn">${t('pf.import')}<input type="file" accept=".json,application/json" id="bk-import" hidden></label>
      </div>`;
  }

  /** Lit le formulaire du profil et renvoie le profil qui en résulte (sans l'enregistrer). */
  private readProfileForm(): Profile {
    const p = this.profile;
    const val = (id: string) => $<HTMLInputElement>(this.ui, `#${id}`).value;
    const chk = (id: string) => $<HTMLInputElement>(this.ui, `#${id}`).checked;
    const radio = (name: string, d: string) => $<HTMLInputElement>(this.ui, `input[name=${name}]:checked`)?.value ?? d;
    const clamp = (v: number, a: number, b: number, d: number) => (Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d);
    const appearance: Appearance = {
      ...p.appearance,
      skin: radio('pf-skin', p.appearance.skin),
      hair: val('pf-hair') as Appearance['hair'],
      hairColor: radio('pf-haircolor', p.appearance.hairColor),
      beard: val('pf-beard') as Appearance['beard'],
      pattern: val('pf-pattern') as Appearance['pattern'],
      jerseyColor3: val('pf-j3'),
      shortsColor: val('pf-shorts'),
      sleeves: val('pf-sleeves') as Appearance['sleeves'],
      gloves: val('pf-gloves') as Appearance['gloves'],
      helmetType: val('pf-helmet') as Appearance['helmetType'],
      glasses: chk('pf-glasses'),
      lens: val('pf-lens') as Appearance['lens'],
      glassesModel: val('pf-gmodel') as Appearance['glassesModel'],
      glassesFrame: val('pf-gframe'),
      shoeColor: val('pf-shoes'),
      sockColor: val('pf-sockc'),
      sockHeight: val('pf-sockh') as Appearance['sockHeight'],
      frameColor: val('pf-fc'),
      frameColor2: val('pf-fc2'),
      finish: val('pf-finish') as Appearance['finish'],
      groupset: val('pf-group') as Appearance['groupset'],
      barTape: val('pf-tape'),
      tireWall: val('pf-tirewall') as Appearance['tireWall'],
      saddleColor: val('pf-saddle'),
      bottles: Number(val('pf-bottles')) as Appearance['bottles'],
      bottleColor: val('pf-bottlec'),
      computer: chk('pf-computer'),
      towel: chk('pf-towel'),
      forkColor: chk('pf-forkon') ? val('pf-fork') : '',
      // le coloris saisi appartient au vélo affiché ; les autres vélos gardent le leur
      paints: {
        ...p.appearance.paints,
        ...this.pfPaints,
        [val('pf-frame') as FrameId]: {
          frameColor: val('pf-fc'), frameColor2: val('pf-fc2'),
          finish: val('pf-finish') as Appearance['finish'], tireWall: val('pf-tirewall') as Appearance['tireWall'],
        },
      },
      room: val('pf-room') as Appearance['room'],
      style: val('pf-style') as Appearance['style'],
      neonOn: chk('pf-neonon'),
      neonColor: val('pf-neon'),
    };
    return {
      ...p,
      name: val('pf-name').trim(),
      weightKg: clamp(parseFloat(val('pf-weight')), 30, 200, p.weightKg),
      heightCm: clamp(parseFloat(val('pf-height')), 120, 220, p.heightCm),
      ftp: Math.round(clamp(parseFloat(val('pf-ftp')), 80, 600, p.ftp)),
      teamId: val('pf-team'),
      myTeamName: val('pf-myteam').trim(),
      hrMax: clamp(parseFloat(val('pf-hrmax')), 100, 230, p.hrMax),
      frame: val('pf-frame') as FrameId,
      // roues incompatibles avec le cadre (lenticulaire hors CLM, roues route sur un VTT) : on remplace
      wheels: wheelAllowed(val('pf-frame') as FrameId, val('pf-wheels') as WheelId)
        ? val('pf-wheels') as WheelId : defaultWheelFor(val('pf-frame') as FrameId),
      // le casque aéro/CLM et les chaussettes hautes comptent aussi dans la physique
      kit: { aeroHelmet: appearance.helmetType !== 'road', highSocks: appearance.sockHeight === 'high', overshoes: chk('pf-over') },
      jerseyColor: val('pf-j1'),
      jerseyColor2: val('pf-j2'),
      helmetColor: val('pf-hc'),
      appearance,
      trainerDifficulty: clamp(parseFloat(val('pf-diff')) / 100, 0, 1, 1),
      shifting: radio('pf-shift', 'virtual') as Profile['shifting'],
      chainring: Math.round(clamp(parseFloat(val('pf-ring')), 20, 60, p.chainring)),
      cogTeeth: Math.round(clamp(parseFloat(val('pf-cog')), 10, 36, p.cogTeeth)),
      keyGearUp: val('pf-kup') || 'PageUp',
      keyGearDown: val('pf-kdown') || 'PageDown',
      keyFront: val('pf-kfront') || 'f',
      drivetrain: { chainrings: val('pf-rings'), cassette: val('pf-cassette'), tire: val('pf-tire') as TireId, sequential: chk('pf-seq') },
      quality: val('pf-quality') as QualityLevel,
      lang: val('pf-lang') as Lang,
    };
  }

  private bindProfileTab(): void {
    const form = $<HTMLFormElement>(this.ui, '#profile-form');
    $<HTMLInputElement>(this.ui, '#pf-diff').addEventListener('input', (e) => {
      const lbl = (e.target as HTMLElement).parentElement!;
      lbl.firstChild!.textContent = t('pf.difficulty', { v: (e.target as HTMLInputElement).value });
    });
    // Champs « touche » : on clique dedans puis on appuie sur la touche (ou sur la manette via BikeControl).
    this.ui.querySelectorAll<HTMLInputElement>('.keycap').forEach((inp) =>
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') return;
        e.preventDefault();
        inp.value = e.key;
      }),
    );
    // Choix d'une équipe : on enfile son maillot (motif, couleurs, cuissard, casque) et on peint
    // le vélo à ses couleurs. « Maillot personnalisé (sans équipe) » garde les réglages actuels.
    $<HTMLSelectElement>(this.ui, '#pf-team').addEventListener('change', (e) => {
      const id = (e.target as HTMLSelectElement).value;
      // « Mon équipe » : on garde la tenue et le vélo actuels, que l'on règle ensuite librement
      $(this.ui, '#pf-myteam-row').style.display = id === MY_TEAM_ID ? '' : 'none';
      const tm = id === MY_TEAM_ID ? undefined : teamById(id);
      if (!tm) return;
      const set = (id: string, v: string) => { $<HTMLInputElement>(this.ui, `#${id}`).value = v; };
      set('pf-pattern', tm.pattern);
      set('pf-j1', tm.jersey[0]);
      set('pf-j2', tm.jersey[1]);
      set('pf-j3', tm.jersey[2]);
      set('pf-shorts', tm.shorts);
      set('pf-hc', tm.helmet);
      set('pf-fc', tm.frameColor);
      set('pf-fc2', tm.frameColor2);
      set('pf-finish', 'gloss');
    });
    // Sections repliables : on se souvient de celles qui sont ouvertes.
    this.ui.querySelectorAll<HTMLDetailsElement>('details.pf-sec').forEach((d) =>
      d.addEventListener('toggle', () => {
        if (d.open) this.pfOpen.add(d.dataset.sec!);
        else this.pfOpen.delete(d.dataset.sec!);
        // section « Vélo » ouverte : mode configuration, le vélo complet est exposé devant le garage
        if (d.dataset.sec === 'bike') this.home.setFocus(d.open ? 'garage' : 'rider');
      }),
    );
    // Aperçu en direct : chaque modification redessine l'avatar (au plus une fois par image).
    let pending = 0;
    let shownFrame = this.profile.frame;
    this.pfPaints = {};
    const preview = () => {
      if (pending) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        // changement de vélo : on enregistre le coloris de l'ancien et on affiche celui du nouveau
        const frameNow = $<HTMLSelectElement>(this.ui, '#pf-frame').value as FrameId;
        if (frameNow !== shownFrame) {
          const paint = paintFor({ paints: { ...this.profile.appearance.paints, ...this.pfPaints } }, frameNow);
          this.pfPaints = { ...this.pfPaints, [shownFrame]: {
            frameColor: $<HTMLInputElement>(this.ui, '#pf-fc').value, frameColor2: $<HTMLInputElement>(this.ui, '#pf-fc2').value,
            finish: $<HTMLSelectElement>(this.ui, '#pf-finish').value as Appearance['finish'],
            tireWall: $<HTMLSelectElement>(this.ui, '#pf-tirewall').value as Appearance['tireWall'] } };
          $<HTMLInputElement>(this.ui, '#pf-fc').value = paint.frameColor;
          $<HTMLInputElement>(this.ui, '#pf-fc2').value = paint.frameColor2;
          $<HTMLSelectElement>(this.ui, '#pf-finish').value = paint.finish;
          $<HTMLSelectElement>(this.ui, '#pf-tirewall').value = paint.tireWall;
          shownFrame = frameNow;
        }
        const draft = this.readProfileForm();
        // roues proposées selon le cadre choisi, et leurs effets sur ce cadre
        const ws = $<HTMLSelectElement>(this.ui, '#pf-wheels');
        ws.querySelectorAll('option').forEach((o) => { o.disabled = !wheelAllowed(draft.frame, o.value as WheelId); });
        ws.value = draft.wheels;
        $(this.ui, '#pf-wheelinfo').innerHTML = wheelInfoHtml(draft.frame, draft.wheels);
        this.home.setLook(lookFromProfile(draft));
        const params = buildParams({ weightKg: draft.weightKg, heightCm: draft.heightCm, frame: draft.frame, wheels: draft.wheels, kit: draft.kit });
        $(this.ui, '#pf-physics').textContent = t('pf.physics', { mass: fmtNum(params.mass, 1), cda: fmtNum(params.cda, 3) });
        $(this.ui, '#pf-effect').innerHTML = roadEffectHtml(draft);
        $(this.ui, '#pf-dirty').hidden = false;
      });
    };
    form.addEventListener('input', preview);
    form.addEventListener('change', preview);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const next = this.readProfileForm();
      Object.assign(this.save.profile, next, { configured: true });
      writeSave(this.save);
      setLang(next.lang);
      this.engine.setQuality(QUALITY[next.quality]);
      this.home.setLook(this.look());
      this.message = t('pf.saved');
      this.renderHome();
    });
    $(this.ui, '#bk-export').addEventListener('click', () => {
      downloadFile(exportBackup(this.save), safeFilename('HomeRide-sauvegarde', new Date(), 'json'), 'application/json');
    });
    $<HTMLInputElement>(this.ui, '#bk-import').addEventListener('change', async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        this.save = importBackup(await file.text());
        writeSave(this.save);
        setLang(this.profile.lang);
        this.home.setLook(this.look());
        this.message = t('pf.imported');
      } catch {
        this.message = t('pf.importError');
      }
      this.renderHome();
    });
  }

  // ----- Onglet « Historique »

  private renderHistoryTab(): string {
    const h = this.save.history;
    if (!h.length) return `<p class="hint">${t('hist.empty')}</p>`;
    return `<ul class="history">${h.slice(0, 50).map((r) => `
      <li><b>${escapeHtml(r.routeName)}</b>
        <small>${new Date(r.date).toLocaleString()}</small>
        <span>${fmtKm(r.distance, 1)} km · ${fmtTime(r.movingTime)} · ${fmtNum(r.avgPower)} W · ${fmtNum(r.ascent)} m D+ · TSS ${fmtNum(r.tss)} · +${r.xp} XP</span>
      </li>`).join('')}</ul>`;
  }

  // -------------------------------------------------------------------------
  // Sortie

  /**
   * Animation « on entre dans la TV » avant la sortie : la caméra passe au-dessus de l'épaule
   * du cycliste et plonge dans l'écran, qui s'illumine, puis le chargement commence.
   */
  private async playEnterTv(): Promise<HTMLElement | null> {
    if (this.ride || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return null;
    this.entering = true;
    this.ui.querySelector('.home')?.classList.add('leaving');
    const flash = document.createElement('div');
    flash.className = 'tv-flash';
    document.body.appendChild(flash);
    await this.home.enterTv((p) => {
      flash.style.opacity = String(Math.max(0, (p - 0.72) / 0.28));
    });
    this.entering = false;
    return flash;
  }

  /** Déclare l'équipe créée par le joueur (couleurs de sa tenue et de son vélo) pour les courses. */
  private syncMyTeam(): void {
    const p = this.profile;
    setMyTeam(p.teamId !== MY_TEAM_ID ? null : makeMyTeam({
      name: p.myTeamName, jersey: [p.jerseyColor, p.jerseyColor2, p.appearance.jerseyColor3], pattern: p.appearance.pattern,
      shorts: p.appearance.shortsColor, helmet: p.helmetColor, frame: p.frame,
      frameColor: p.appearance.frameColor, frameColor2: p.appearance.frameColor2, wheels: p.wheels,
    }));
  }

  private async startRide(source: RideSource): Promise<void> {
    if (this.entering) return;
    this.syncMyTeam();
    const flash = await this.playEnterTv();
    const title = source.kind === 'gpx' ? source.route.name : source.name;
    this.ui.innerHTML = `
      <div class="loading">
        <h2>${escapeHtml(title)}</h2>
        <p>${t('load.title')}</p>
        <div class="progress"><div id="prog"></div></div>
        <small id="prog-step"></small>
      </div>
      <div id="ride-overlay"></div>`;
    if (flash) {
      requestAnimationFrame(() => flash.classList.add('out'));
      setTimeout(() => flash.remove(), 800);
    }
    const overlay = $(this.ui, '#ride-overlay');
    // tour à étapes : on injecte le roster fixe (fatigue reportée) et les points à enjeu de l'étape
    const raceCtx: RaceContext | undefined = this.tour && this.tourStage
      ? { roster: this.tourRoster, scoring: this.tourStage.scoring, ttt: this.tourStage.stage.kind === 'ttt' }
      : undefined;
    const ride = new RideView(source, this.profile, this.devices, QUALITY[this.profile.quality], overlay, {
      onPauseMenu: () => this.showPause(),
      onFinish: (summary, samples, ranking, stageScores) => this.onRideFinish(summary, samples, ranking, stageScores),
      portrait: (look) => riderPortrait(this.engine.renderer, look),
      onAmbiance: (sound, announcer, coach) => { Object.assign(this.setup, { sound, announcer, coach }); writeSave(this.save); },
    }, this.setup, raceCtx);
    ride.scene.environment = this.engine.environment();
    ride.scene.environmentIntensity = 0.45;
    this.ride = ride;
    this.engine.setView(ride);
    try {
      await ride.prepare((step, p) => {
        const bar = document.getElementById('prog');
        const label = document.getElementById('prog-step');
        const base = step === 'load.elevation' ? 0 : 0.4;
        if (bar) bar.style.width = `${(base + p * (step === 'load.elevation' ? 0.4 : 0.6)) * 100}%`;
        if (label) label.textContent = t(step);
      });
    } catch (e) {
      this.message = t('load.error', { msg: String(e) });
      this.exitRide();
      return;
    }
    if (this.ride !== ride) return;
    this.ui.querySelector('.loading')?.remove();
    this.addTouchControls(overlay);
  }

  /** Boutons tactiles (iPad, écran tactile) : caméra, puissance en démo, pause. */
  private addTouchControls(overlay: HTMLElement): void {
    const bar = document.createElement('div');
    bar.className = 'touch-bar';
    bar.innerHTML = `
      <button data-act="cam">🎥 ${t('touch.cam')}</button>
      ${this.profile.shifting === 'virtual' ? `<button data-act="gdown" title="${t('touch.gearDown')}">⚙ −</button><button data-act="gup" title="${t('touch.gearUp')}">⚙ +</button>` : ''}
      ${this.profile.shifting === 'virtual' && CHAINRINGS[this.profile.drivetrain.chainrings]?.length > 1 && !this.profile.drivetrain.sequential ? `<button data-act="gfront">⚙ ${t('touch.front')}</button>` : ''}
      ${this.devices.hasPowerSource ? '' : `<button data-act="down">− W</button><button data-act="up">+ W</button>`}
      ${this.ride?.isOpen ? `<button data-act="left">◀</button><button data-act="uturn">↩ ${t('touch.uturn')}</button><button data-act="right">▶</button>` : ''}
      <button data-act="pause">⏸ ${t('touch.pause')}</button>`;
    overlay.appendChild(bar);
    bar.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (!this.ride) return;
      if (act === 'cam') this.ride.rig.next();
      if (act === 'gup') this.ride.shift(1);
      if (act === 'gdown') this.ride.shift(-1);
      if (act === 'gfront') this.ride.shiftFront();
      if (act === 'left') this.ride.turn(-1);
      if (act === 'right') this.ride.turn(1);
      if (act === 'uturn') this.ride.uTurn();
      if (act === 'up') this.devices.demoPower = Math.min(1500, this.devices.demoPower + 10);
      if (act === 'down') this.devices.demoPower = Math.max(0, this.devices.demoPower - 10);
      if (act === 'pause') { this.ride.pause(); this.showPause(); }
    });
  }

  private showPause(): void {
    const ride = this.ride;
    if (!ride || document.querySelector('.modal')) return;
    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.innerHTML = `
      <div class="card">
        <h2>${t('pause.title')}</h2>
        <button class="primary big" data-act="resume">${t('pause.resume')}</button>
        <div class="cams">${CAM_MODES.map((m, i) => `<button data-cam="${m}" class="${ride.rig.mode === m ? 'active' : ''}">${i + 1}. ${t(`cam.${m}` as I18nKey)}</button>`).join('')}</div>
        <button data-act="finish">${t('pause.finish')}</button>
        <button data-act="quit" class="danger">${t('pause.quit')}</button>
        <p class="hint">${t('pause.keys')}</p>
      </div>`;
    this.ui.appendChild(modal);
    const close = () => {
      modal.remove();
      window.removeEventListener('keydown', onKey, true);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        close();
        ride.resume();
      }
    };
    window.addEventListener('keydown', onKey, true);
    modal.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (!b) return;
      if (b.dataset.cam) {
        ride.setCamera(b.dataset.cam as (typeof CAM_MODES)[number]);
        close();
        ride.resume();
      } else if (b.dataset.act === 'resume') {
        close();
        ride.resume();
      } else if (b.dataset.act === 'finish') {
        close();
        ride.finish();
      } else if (b.dataset.act === 'quit') {
        close();
        this.exitRide();
      }
    });
  }

  private showReport(s: RideSummary, samples: Sample[], ranking: RankEntry[] = []): void {
    const before = levelFromXp(this.save.xp).level;
    if (samples.length > 10) {
      this.save.history.unshift(s);
      this.save.xp += s.xp;
      writeSave(this.save);
    }
    const after = levelFromXp(this.save.xp).level;
    const rows: Array<[I18nKey, string]> = [
      ['rep.distance', `${fmtKm(s.distance)} km`],
      ['rep.time', fmtTime(s.movingTime)],
      ['rep.ascent', `${fmtNum(s.ascent)} m`],
      ['rep.avgSpeed', `${fmtNum(s.avgSpeed * 3.6, 1)} km/h`],
      ['rep.avgPower', `${fmtNum(s.avgPower)} W`],
      ['rep.np', `${fmtNum(s.np)} W`],
      ['rep.maxPower', `${fmtNum(s.maxPower)} W`],
      ['rep.avgHr', s.avgHr ? `${fmtNum(s.avgHr)} bpm` : '—'],
      ['rep.kcal', `${fmtNum(s.kcal)} kcal`],
      ['rep.tss', fmtNum(s.tss)],
      ['rep.if', fmtNum(s.intensity, 2)],
      ...(s.sprintWins ? [['rep.sprints', String(s.sprintWins)] as [I18nKey, string]] : []),
      ['rep.xp', `+${s.xp}`],
    ];
    document.querySelector('.modal')?.remove();
    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.innerHTML = `
      <div class="card report">
        <h2>${t('rep.title')}</h2>
        <h4>${escapeHtml(s.routeName)}</h4>
        ${after > before ? `<p class="levelup">${t('rep.levelUp', { n: after })}</p>` : ''}
        <dl>${rows.map(([k, v]) => `<div><dt>${t(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>
        ${ranking.length && this.setup.mode === 'race' ? `
          <h4>${t('rep.podium')}</h4>
          <ol class="podium">${ranking.map((r, i) => `<li class="${r.isPlayer ? 'me' : ''}">${r.portrait ? `<img class="pod-pic" src="${r.portrait}" alt="" style="--tc:${escapeHtml(r.teamColor || '#888')}">` : ''}<b>${i + 1}. ${escapeHtml(r.name)}</b><span>${escapeHtml(r.team)}${r.finishTime !== null ? ` · ${fmtTime(r.finishTime)}` : ''}</span></li>`).join('')}</ol>` : ''}
        <div class="row">
          <button class="primary" data-act="fit">${t('rep.fit')}</button>
          <button data-act="gpx">${t('rep.gpx')}</button>
        </div>
        <p class="hint">${t('rep.hint')}</p>
        <button class="big" data-act="home">${t('rep.home')}</button>
      </div>`;
    this.ui.appendChild(modal);
    const date = new Date(s.date);
    modal.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (act === 'fit') downloadFile(encodeFit(samples, s), safeFilename(s.routeName, date, 'fit'), 'application/vnd.ant.fit');
      if (act === 'gpx') downloadFile(encodeGpx(samples, s.routeName, APP_NAME), safeFilename(s.routeName, date, 'gpx'), 'application/gpx+xml');
      if (act === 'home') {
        modal.remove();
        this.exitRide();
      }
    });
  }

  /** Bandeau « Nouvelle version disponible ». Ta sauvegarde est conservée au rechargement. */
  private showUpdateBanner(): void {
    if (document.querySelector('.update-banner')) return;
    const b = document.createElement('div');
    b.className = 'update-banner';
    b.innerHTML = `<span>✨ ${t('upd.text')}</span><button class="primary">${t('upd.reload')}</button><button class="ghost" aria-label="${t('upd.later')}">✕</button>`;
    b.querySelector('.primary')!.addEventListener('click', () => location.reload());
    b.querySelector('.ghost')!.addEventListener('click', () => b.remove());
    document.body.appendChild(b);
  }

  private exitRide(): void {
    this.ride?.dispose();
    this.ride = null;
    this.engine.setView(this.home);
    this.home.exitTv();
    this.tab = this.message ? this.tab : 'history';
    if (!this.save.history.length) this.tab = 'ride';
    this.renderHome();
    if (this.updateReady) this.showUpdateBanner();
  }
}

/** Fiche de la paire de roues choisie et gains marginaux de l'association avec le cadre. */
function wheelInfoHtml(frame: FrameId, id: WheelId): string {
  const w = WHEELS[id];
  const depth = w.rearDisc ? t('pf.wheelDisc', { front: w.rimDepth })
    : w.rimDepthRear ? `${w.rimDepth}/${w.rimDepthRear} mm` : `${w.rimDepth} mm`;
  const fx = wheelEffect(frame, id);
  const notes = fx.notes.map((n) => `<li class="${n === 'integration' || n === 'tt-disc' || n === 'gravel-wide-rim' ? 'pos' : 'neg'}">${t(`wheelnote.${n}` as I18nKey)}</li>`).join('');
  return `<small>${t('pf.wheelSpec', { grams: fmtNum(w.grams, 0), depth, inner: fmtNum(w.innerWidth, 1) })}</small>${notes ? `<ul>${notes}</ul>` : ''}`;
}

/**
 * « Effet sur la route » : vitesse gagnée ou perdue à 250 W pour chaque choix de matériel,
 * sur le plat et dans une côte à 8 %, par rapport à un vélo route en alu sans accessoire aéro.
 */
function roadEffectHtml(p: Profile): string {
  const base: RiderSetup = { weightKg: p.weightKg, heightCm: p.heightCm, frame: 'climb', wheels: 'alu', kit: { aeroHelmet: false, highSocks: false, overshoes: false } };
  const speed = (su: RiderSetup, grade: number) =>
    steadySpeed(250, { grade, headwind: 0, rho: airDensity(0), crr: crrFor(su.frame, 'asphalt', buildParams(su).roll), draft: 1 }, buildParams(su)) * 3.6;
  // les roues sont jugées sur le cadre choisi (leurs gains dépendent de l'association)
  const onFrame: RiderSetup = { ...base, frame: p.frame };
  const rows: Array<[I18nKey, RiderSetup, RiderSetup?]> = [
    ['effect.frame', { ...base, frame: p.frame }],
    ['effect.wheels', { ...onFrame, wheels: p.wheels }, onFrame],
    ['effect.helmet', { ...base, kit: { ...base.kit, aeroHelmet: p.kit.aeroHelmet } }],
    ['effect.socks', { ...base, kit: { ...base.kit, highSocks: p.kit.highSocks } }],
    ['effect.overshoes', { ...base, kit: { ...base.kit, overshoes: p.kit.overshoes } }],
    ['effect.total', { ...base, frame: p.frame, wheels: p.wheels, kit: p.kit }],
  ];
  const f0 = speed(base, 0), c0 = speed(base, 0.08);
  const cell = (d: number) => {
    const v = Math.abs(d) < 0.005 ? '0,00' : `${d > 0 ? '+' : '−'}${fmtNum(Math.abs(d), 2)}`;
    return `<td class="${d > 0.005 ? 'pos' : d < -0.005 ? 'neg' : ''}">${v}</td>`;
  };
  return `
    <table><thead><tr><th></th><th>${t('effect.flat')}</th><th>${t('effect.climb')}</th></tr></thead><tbody>
      ${rows.map(([k, su, ref]) => `<tr class="${k === 'effect.total' ? 'total' : ''}"><th>${t(k)}</th>${
        cell(speed(su, 0) - (ref ? speed(ref, 0) : f0))}${cell(speed(su, 0.08) - (ref ? speed(ref, 0.08) : c0))}</tr>`).join('')}
    </tbody></table>
    <small>${t('effect.hint')} (km/h)</small>`;
}

/** Recherche d'une adresse ou d'un lieu en France (service de géocodage de l'IGN), biaisée sur la carte. */
async function searchPlaces(q: string, region?: MapRegion | null): Promise<FreeStart[]> {
  const params: Record<string, string> = { q, limit: '8' };
  // Biais vers le centre de la carte choisie, pour remonter les lieux proches en premier.
  if (region) { params.lon = String(region.center.lon); params.lat = String(region.center.lat); }
  const url = `https://data.geopf.fr/geocodage/search?${new URLSearchParams(params)}`;
  const res = await fetch(url);
  const json = (await res.json()) as { features?: Array<{ geometry: { coordinates: [number, number] }; properties: { label?: string } }> };
  let out = (json.features ?? []).map((f) => ({ name: f.properties.label ?? q, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }));
  // On ne garde que les lieux dans la carte (sinon le parcours sortirait de la zone de jeu).
  if (region) out = out.filter((p) => pointInRegion(p.lat, p.lon, region));
  return out.slice(0, 6);
}
