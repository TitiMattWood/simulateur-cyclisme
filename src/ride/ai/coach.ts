import { Speaker } from '../../audio/speaker';
import { t, type I18nKey } from '../../i18n';
import type { Difficulty } from './roster';

/**
 * Directeur sportif (DS) : la voix dans l'oreillette, en course uniquement. Il conseille une cible
 * de watts (pacing selon le profil, la pente, la réserve d'énergie et la fin de course), fixe des
 * objectifs d'étape et en fait le bilan, encourage le coureur, annonce la position des adversaires,
 * et glisse quelques blagues pour le moral dans les moments calmes.
 *
 * La logique de décision est séparée en fonctions pures (testables) ; la classe orchestre la voix,
 * la cadence des prises de parole et la réserve d'énergie du joueur.
 */

export type ObjectiveKind = 'topN' | 'holdW' | 'noDrop';

export interface Objective {
  kind: ObjectiveKind;
  /** cible chiffrée : place à ne pas dépasser (topN) ou watts moyens à tenir (holdW) */
  target: number;
  labelKey: I18nKey;
  labelParams: Record<string, string | number>;
}

export interface CoachOpts {
  ftp: number;
  /** étape en ligne ('road'), prologue/CLM ('itt') ou CLM par équipe ('ttt') */
  stageKind: 'road' | 'itt' | 'ttt';
  fieldSize: number;
  difficulty: Difficulty;
  enabled?: boolean;
}

/** Contexte transmis à chaque image pour décider cible et commentaire. */
export interface CoachCtx {
  /** pente (fraction : 0,05 = 5 %) */
  grade: number;
  /** mètres restants avant l'arrivée (null si inconnu) */
  remaining: number | null;
  /** réserve d'énergie du joueur (1 = fraîche, 0 = vidée) */
  wBalFrac: number;
  /** une attaque d'adversaire est en cours */
  rivalAttacking: boolean;
  /** distance jusqu'à la ligne du prochain sprint/arrivée pour le dernier effort (m, null sinon) */
  sprintIn: number | null;
}

/** Puissance conseillée (watts) selon la situation. Fonction pure. */
export function targetPower(ftp: number, ctx: CoachCtx): number {
  let f = 0.85; // tempo de base
  f += Math.max(0, Math.min(0.4, ctx.grade * 5)); // ça grimpe → plus de watts
  if (ctx.remaining !== null && ctx.remaining < 1000) f += 0.12; // dernier kilomètre
  if (ctx.sprintIn !== null && ctx.sprintIn < 300) f += 0.45; // sprint imminent
  if (ctx.rivalAttacking) f += 0.12; // répondre à l'attaque
  if (ctx.wBalFrac < 0.2) f = Math.min(f, 0.8); // dans le rouge : on lève le pied
  return Math.round(ftp * Math.max(0.5, Math.min(1.55, f)));
}

/** Choisit 1 à 2 objectifs d'étape selon le type de course. Fonction pure. */
export function pickObjectives(o: CoachOpts): Objective[] {
  const objs: Objective[] = [];
  const share = o.difficulty === 'strong' ? 0.25 : o.difficulty === 'easy' ? 0.5 : 0.35;
  const topN = Math.max(1, Math.min(o.fieldSize, Math.round(o.fieldSize * share)));
  objs.push({ kind: 'topN', target: topN, labelKey: 'ds.obj.topN', labelParams: { n: topN } });
  // effort solo (CLM) → tenir des watts ; peloton d'étape en ligne → ne pas se faire lâcher
  if (o.stageKind === 'road' && o.fieldSize > 6) {
    objs.push({ kind: 'noDrop', target: 0, labelKey: 'ds.obj.noDrop', labelParams: {} });
  } else {
    const holdW = Math.round(o.ftp * (o.stageKind === 'itt' ? 0.9 : o.stageKind === 'ttt' ? 0.88 : 0.8));
    objs.push({ kind: 'holdW', target: holdW, labelKey: 'ds.obj.holdW', labelParams: { w: holdW } });
  }
  return objs;
}

export interface FinalStats {
  rank: number;
  avgW: number;
  dropped: boolean;
}

/** L'objectif est-il rempli, au vu du bilan de l'étape ? Fonction pure. */
export function objectiveMet(obj: Objective, f: FinalStats): boolean {
  switch (obj.kind) {
    case 'topN': return f.rank <= obj.target;
    case 'holdW': return f.avgW >= obj.target;
    case 'noDrop': return !f.dropped;
  }
}

const JOKE_COUNT = 6;
/** Cadence des prises de parole, tirée au hasard : conseil toutes les 30–40 s, blague toutes les 2–3 min. */
const TALK_MIN = 30, TALK_MAX = 40;
const JOKE_MIN = 120, JOKE_MAX = 180;
const randIn = (min: number, max: number) => min + Math.random() * (max - min);

export class DirectorSportif {
  private voice: Speaker;
  readonly objectives: Objective[];
  private ftp: number;
  private wMax: number;
  private wBal: number;
  /** temps écoulé depuis la dernière prise de parole et depuis la dernière blague */
  private sinceTalk = 99;
  private sinceJoke = 0;
  /** délais courants (s), re-tirés au hasard après chaque conseil / blague */
  private talkGap = randIn(TALK_MIN, TALK_MAX);
  private jokeGap = randIn(JOKE_MIN, JOKE_MAX);
  /** dernière phrase dite : on évite de la répéter deux fois de suite (moins bavard) */
  private lastKey: I18nKey | null = null;
  private finalKmSaid = false;
  private briefed = false;
  /** minuteries des prises de parole différées (brief, bilan) — à nettoyer à la fin */
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(opts: CoachOpts) {
    this.voice = new Speaker(opts.enabled !== false, 'ds');
    this.objectives = pickObjectives(opts);
    this.ftp = opts.ftp;
    // réserve d'énergie W′ (J), à l'échelle de la FTP
    this.wMax = 16000 + opts.ftp * 40;
    this.wBal = this.wMax;
  }

  get wBalFrac(): number {
    return this.wBal / this.wMax;
  }

  /** Remet le compteur de parole à zéro et re-tire au hasard le prochain délai entre conseils. */
  private resetTalk(): void {
    this.sinceTalk = 0;
    this.talkGap = randIn(TALK_MIN, TALK_MAX);
  }

  /** Dit un texte après un délai (laisse le speaker finir d'abord : les deux voix partagent la file). */
  private scheduleSay(ms: number, text: string, priority = false): void {
    this.timers.push(setTimeout(() => this.voice.say(text, priority), ms));
  }

  /** Annonce les objectifs au départ (une seule fois), après le « Partez ! » du speaker. */
  brief(): void {
    if (this.briefed) return;
    this.briefed = true;
    const list = this.objectives.map((o) => t(o.labelKey, o.labelParams)).join(' · ');
    if (list) this.scheduleSay(2600, t('ds.obj.set', { list }));
  }

  /**
   * Met à jour la réserve d'énergie et décide, au besoin, d'un conseil. Renvoie la cible de watts
   * et la réserve pour l'affichage (jauge du HUD).
   */
  update(dt: number, power: number, ctx: CoachCtx): { targetW: number; wBalFrac: number } {
    // modèle W′ : on puise au-dessus de la FTP, on récupère en dessous
    if (power > this.ftp) this.wBal -= (power - this.ftp) * dt;
    else this.wBal += (this.ftp - power) * dt * 0.55 * (this.wMax - this.wBal) / this.wMax;
    this.wBal = Math.max(0, Math.min(this.wMax, this.wBal));

    const target = targetPower(this.ftp, { ...ctx, wBalFrac: this.wBalFrac });
    this.sinceTalk += dt;
    this.sinceJoke += dt;

    // dernier kilomètre : « sors tout » (non prioritaire : laisse l'annonce du speaker passer)
    if (ctx.remaining !== null && ctx.remaining < 1000 && !this.finalKmSaid) {
      this.finalKmSaid = true;
      this.voice.say(t('ds.finalKm'));
      this.resetTalk();
      return { targetW: target, wBalFrac: this.wBalFrac };
    }
    if (this.sinceTalk >= this.talkGap) this.maybeSpeak(power, target, ctx);
    return { targetW: target, wBalFrac: this.wBalFrac };
  }

  /** Choisit un conseil adapté à la situation (priorité à l'effort, puis blague si c'est calme). */
  private maybeSpeak(power: number, target: number, ctx: CoachCtx): void {
    const frac = this.wBalFrac;
    if (frac < 0.15) { this.line('ds.red'); return; }
    if (ctx.sprintIn !== null && ctx.sprintIn < 250) { this.line('ds.sprintNow'); return; }
    if (power > target * 1.25) { this.line('ds.ease'); return; }
    if (ctx.grade > 0.05) { this.line('ds.climb'); return; }
    if (power < target * 0.7 && frac > 0.4) { this.line('ds.push'); return; }
    if (frac > 0.75 && power < this.ftp * 0.6) { this.line('ds.recover'); return; }
    // moment calme : une blague de temps en temps
    if (this.sinceJoke >= this.jokeGap) { this.joke(); return; }
  }

  private line(key: I18nKey, params?: Record<string, string | number>): void {
    // on ne radote pas : si c'est la même phrase que la dernière fois, on se tait (situation inchangée)
    if (key === this.lastKey) return;
    this.voice.say(t(key, params));
    this.resetTalk();
    this.lastKey = key;
  }

  private joke(): void {
    const n = 1 + Math.floor(Math.random() * JOKE_COUNT);
    const key = `ds.joke${n}` as I18nKey;
    this.voice.say(t(key));
    this.resetTalk();
    this.sinceJoke = 0;
    this.jokeGap = randIn(JOKE_MIN, JOKE_MAX);
    this.lastKey = key;
  }

  /** Attaque d'un adversaire : le DS réagit (prioritaire). */
  rivalAttack(name: string): void {
    this.voice.say(t('ds.rivalAttack', { name }), true);
    this.resetTalk();
  }

  /** Position d'un adversaire proche devant (gap en secondes). */
  rivalAhead(name: string, sec: number): void {
    if (this.sinceTalk < this.talkGap) return;
    this.voice.say(t('ds.rivalAhead', { name, s: Math.round(sec) }));
    this.resetTalk();
  }

  /** Accuse réception d'un ordre d'équipe donné par le joueur (prioritaire : réaction immédiate). */
  ackOrder(text: string): void {
    this.voice.say(text, true);
    this.resetTalk();
  }

  /** Le coureur revient sur le groupe. */
  catching(): void {
    if (this.sinceTalk < this.talkGap) return;
    this.voice.say(t('ds.catching'));
    this.resetTalk();
  }

  /** Bilan des objectifs à l'arrivée : annonce réussite/échec (différée) et renvoie le texte du HUD. */
  finish(f: FinalStats): string {
    const parts = this.objectives.map((o) => {
      const met = objectiveMet(o, f);
      return `${met ? '✅' : '❌'} ${t(o.labelKey, o.labelParams)}`;
    });
    const all = this.objectives.every((o) => objectiveMet(o, f));
    // après l'annonce « Arrivée ! » du speaker
    this.scheduleSay(1600, t(all ? 'ds.obj.done' : 'ds.obj.failed'), true);
    return parts.join(' · ');
  }

  private clearTimers(): void {
    for (const id of this.timers) clearTimeout(id);
    this.timers = [];
  }

  setEnabled(on: boolean): boolean {
    if (!on) this.clearTimers();
    return this.voice.setEnabled(on);
  }

  toggle(): boolean {
    return this.voice.toggle();
  }

  get available(): boolean {
    return this.voice.available;
  }

  dispose(): void {
    this.clearTimers();
    this.voice.dispose();
  }
}

/**
 * Le coureur a-t-il été « lâché » ? (pour l'objectif « ne pas se faire lâcher »). Vrai seulement
 * dans la 2ᵉ moitié de la course et quand un écart net s'est creusé avec le coureur devant.
 * Fonction pure, testable.
 */
export function gotDropped(progress: number, gapAheadSec: number): boolean {
  return progress > 0.5 && gapAheadSec > 40;
}
