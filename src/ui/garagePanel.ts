/**
 * Écran « Garage » avant une course : profil de l'étape, conseil, choix du cadre et des roues
 * avec le temps gagné ou perdu sur CE parcours (simulation tronçon par tronçon à 80 % de la FTP)
 * par rapport au matériel actuel, et la meilleure combinaison autorisée.
 *
 * Règle de course : en course en ligne, le vélo de contre-la-montre et les roues pleines sont
 * interdits (ils seront autorisés dans le contre-la-montre du lot 7.3).
 */
import { t, type I18nKey } from '../i18n';
import { fmtKm, fmtNum, escapeHtml } from './format';
import { WHEELS, WHEEL_ORDER, wheelAllowed, defaultWheelFor, type FrameId, type WheelId } from '../physics/equipment';
import { stageTime, stageKind, type StageProfile } from '../physics/marginalGains';
import type { RiderSetup } from '../physics/model';

export const GARAGE_FRAMES: FrameId[] = ['climb', 'aero', 'gravel', 'tt', 'mtb'];

export interface GarageState {
  name: string;
  profile: StageProfile;
  /** parcours inconnu (trajet libre) : estimation sur un profil générique */
  generic: boolean;
  /** course en ligne : matériel de contre-la-montre interdit */
  roadRace: boolean;
  /** matériel choisi dans le garage */
  frame: FrameId;
  wheels: WheelId;
  /** matériel actuel du profil (référence des écarts) */
  refFrame: FrameId;
  refWheels: WheelId;
  power: number;
  rider: Omit<RiderSetup, 'frame' | 'wheels'>;
}

/** Matériel autorisé par le règlement de la course. */
export function frameLegal(st: GarageState, f: FrameId): boolean {
  return !(st.roadRace && f === 'tt');
}
export function wheelsLegal(st: GarageState, f: FrameId, w: WheelId): boolean {
  return wheelAllowed(f, w) && !(st.roadRace && WHEELS[w].kind === 'tt');
}

function time(st: GarageState, frame: FrameId, wheels: WheelId): number {
  return stageTime({ ...st.rider, frame, wheels }, st.profile, st.power).time;
}

/** Roues retenues pour juger un cadre : les roues choisies si elles vont dessus, sinon ses roues de série. */
function wheelsFor(st: GarageState, f: FrameId): WheelId {
  return wheelsLegal(st, f, st.wheels) ? st.wheels : defaultWheelFor(f);
}

/** Meilleure combinaison cadre + roues autorisée sur ce parcours. */
export function bestCombo(st: GarageState): { frame: FrameId; wheels: WheelId; time: number } {
  let best = { frame: st.refFrame, wheels: st.refWheels, time: Infinity };
  for (const f of GARAGE_FRAMES) {
    if (!frameLegal(st, f)) continue;
    for (const w of WHEEL_ORDER) {
      if (!wheelsLegal(st, f, w)) continue;
      const tt = time(st, f, w);
      if (tt < best.time) best = { frame: f, wheels: w, time: tt };
    }
  }
  return best;
}

/** Écart en secondes, lisible : « −1 min 12 s », « +35 s », « = ». */
export function fmtDelta(s: number): string {
  if (Math.abs(s) < 0.5) return '=';
  const sign = s < 0 ? '−' : '+';
  const a = Math.round(Math.abs(s));
  return a >= 60 ? `${sign}${Math.floor(a / 60)} min ${String(a % 60).padStart(2, '0')} s` : `${sign}${a} s`;
}

/** Petit profil d'altitude de l'étape (SVG). */
function profileSvg(p: StageProfile): string {
  const W = 360, H = 70;
  let d = 0;
  const pts: Array<[number, number]> = [];
  for (const s of p.segs) { pts.push([d, s.ele]); d += s.len; }
  if (!pts.length) return '';
  const lo = Math.min(...pts.map((q) => q[1])), hi = Math.max(...pts.map((q) => q[1]), lo + 20);
  const xy = pts.map(([x, y]) => `${((x / p.length) * W).toFixed(1)},${(H - 4 - ((y - lo) / (hi - lo)) * (H - 10)).toFixed(1)}`);
  return `<svg class="g-profile" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <polygon points="0,${H} ${xy.join(' ')} ${W},${H}" />
    <polyline points="${xy.join(' ')}" /></svg>`;
}

export function garageHtml(st: GarageState): string {
  const ref = time(st, st.refFrame, st.refWheels);
  const cur = time(st, st.frame, st.wheels);
  const kind = stageKind(st.profile);
  const cls = (s: number) => (s < -0.5 ? 'pos' : s > 0.5 ? 'neg' : '');
  const frameCards = GARAGE_FRAMES.map((f) => {
    const legal = frameLegal(st, f);
    const dt = time(st, f, wheelsFor(st, f)) - ref;
    return `<button class="g-card ${f === st.frame ? 'sel' : ''}" data-gframe="${f}" ${legal ? '' : 'disabled'}>
      <b>${t(`frame.${f}` as I18nKey)}</b>
      <span class="${cls(dt)}">${legal ? fmtDelta(dt) : t('garage.ttOnly')}</span></button>`;
  }).join('');
  const wheelCards = WHEEL_ORDER.filter((w) => wheelAllowed(st.frame, w)).map((w) => {
    const legal = wheelsLegal(st, st.frame, w);
    const dt = time(st, st.frame, w) - ref;
    return `<button class="g-card ${w === st.wheels ? 'sel' : ''}" data-gwheels="${w}" ${legal ? '' : 'disabled'}>
      <b>${escapeHtml(t(`wheel.${w}` as I18nKey))}</b>
      <small>${fmtNum(WHEELS[w].grams)} g</small>
      <span class="${cls(dt)}">${legal ? fmtDelta(dt) : t('garage.ttOnly')}</span></button>`;
  }).join('');
  const best = bestCombo(st);
  return `
    <div class="garage">
      <h3>${t('garage.title')}</h3>
      <p class="g-stage"><b>${escapeHtml(st.name)}</b> · ${fmtKm(st.profile.length, 1)} km · ${fmtNum(st.profile.ascent)} m D+</p>
      ${st.generic ? `<p class="hint">${t('garage.generic')}</p>` : ''}
      ${profileSvg(st.profile)}
      <p class="g-advice">💡 ${t(`garage.advice.${kind}` as I18nKey)}</p>
      <p class="g-sum">${t('garage.summary', { kmh: fmtNum(st.profile.length / cur * 3.6, 1), time: fmtDelta(cur - ref) })}</p>
      <p class="hint">${t('garage.power', { w: Math.round(st.power) })}</p>
      <h4>${t('garage.frames')}</h4>
      <div class="g-grid">${frameCards}</div>
      <h4>${t('garage.wheels')}</h4>
      <div class="g-grid">${wheelCards}</div>
      <div class="g-best">${t('garage.best', { frame: t(`frame.${best.frame}` as I18nKey), wheels: t(`wheel.${best.wheels}` as I18nKey), time: fmtDelta(best.time - ref) })}
        <button id="g-best">${t('garage.takeBest')}</button></div>
      <div class="g-actions">
        <button id="g-back">${t('garage.back')}</button>
        <button class="go" id="g-go">${t('garage.go')} ▶</button>
      </div>
    </div>`;
}
