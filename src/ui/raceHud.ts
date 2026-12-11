/**
 * Affichage spécifique aux sorties en groupe et aux courses : barre d'aspiration,
 * mini-classement avec les écarts (portrait, couleur d'équipe et jauge d'énergie de chaque
 * coureur IA), annonces (attaque, échappée, sprint…).
 */
import { t, type I18nKey } from '../i18n';
import { escapeHtml, fmtKm, fmtNum } from './format';
import type { RankEntry, PelotonEvent, TeamOrder } from '../ride/ai/peloton';

/** Boutons d'ordres d'équipe : [ordre, touche clavier, emoji]. */
const ORDER_BTNS: Array<[TeamOrder, string, string]> = [
  ['tempo', 'T', '🚂'], ['chase', 'G', '🎯'], ['leadout', 'E', '🛡️'],
  ['support', 'L', '🤝'], ['attack', 'A', '🚀'], ['ease', 'R', '😌'],
];

export interface RaceHudState {
  mode: 'group' | 'race';
  /** coefficient d'aspiration du joueur (1 = aucun abri) */
  draft: number;
  /** watts économisés grâce à l'abri */
  saved: number;
  ranking: RankEntry[];
  /** vitesse du joueur (m/s), pour convertir les écarts en secondes */
  speed: number;
  /** distance restante (course) ou null */
  remaining: number | null;
  /** vent de côté marqué (bordure possible) */
  crosswind: boolean;
  /** prochaine pancarte d'entrée de ville (sprint), ou null */
  sign?: { name: string; dist: number; live: boolean } | null;
}

export class RaceHud {
  readonly el: HTMLElement;
  private draftBar: HTMLElement;
  private draftText: HTMLElement;
  private board: HTMLElement;
  private toast: HTMLElement;
  private toastTimer = 0;
  private ordersEl: HTMLElement;

  constructor(parent: HTMLElement, onOrder?: (o: TeamOrder) => void) {
    this.el = document.createElement('div');
    this.el.className = 'race-hud';
    this.el.innerHTML = `
      <div class="hud-box draft-box">
        <div class="draft-head"><b>${t('race.draft')}</b><span data-q="dtext"></span></div>
        <div class="draft-bar"><div data-q="dbar"></div></div>
      </div>
      <div class="hud-box coach-box" data-q="coachbox" hidden>
        <div class="coach-obj" data-q="coachobj"></div>
        <div class="coach-target"><span class="ct-aim" data-q="coachaim"></span><span class="ct-now" data-q="coachnow"></span></div>
        <div class="coach-wbal"><div data-q="coachwbal"></div></div>
      </div>
      <div class="hud-box board" data-q="board"></div>
      <div class="orders" data-q="orders" hidden>
        <span class="orders-title">${t('order.title')}</span>
        ${ORDER_BTNS.map(([o, k, ico]) => `<button data-order="${o}" title="${escapeHtml(t(`order.${o}` as I18nKey))}">${ico}<kbd>${k}</kbd></button>`).join('')}
      </div>
      <div class="sign-box" data-q="sign"></div>
      <div class="race-toast" data-q="toast"></div>
      <div class="tt-countdown" data-q="count" hidden></div>`;
    parent.appendChild(this.el);
    this.ordersEl = this.el.querySelector('[data-q="orders"]') as HTMLElement;
    this.ordersEl.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (b && onOrder) onOrder(b.dataset.order as TeamOrder);
    });
    const q = (k: string) => this.el.querySelector(`[data-q="${k}"]`) as HTMLElement;
    this.draftBar = q('dbar');
    this.draftText = q('dtext');
    this.board = q('board');
    this.toast = q('toast');
    this.signBox = q('sign');
    this.countEl = q('count');
    this.coachBox = q('coachbox');
    this.coachObj = q('coachobj');
    this.coachAim = q('coachaim');
    this.coachNow = q('coachnow');
    this.coachWbal = q('coachwbal');
  }

  private signBox: HTMLElement;
  private countEl: HTMLElement;
  private coachBox: HTMLElement;
  private coachObj: HTMLElement;
  private coachAim: HTMLElement;
  private coachNow: HTMLElement;
  private coachWbal: HTMLElement;

  /** Panneau du directeur sportif : objectifs, cible de watts (couleur selon l'écart) et réserve. */
  setCoach(s: { targetW: number; power: number; wBalFrac: number; objective: string } | null): void {
    if (!s) { this.coachBox.hidden = true; return; }
    this.coachBox.hidden = false;
    this.coachObj.textContent = s.objective;
    this.coachAim.textContent = `🎯 ${Math.round(s.targetW)} W`;
    this.coachNow.textContent = `${Math.round(s.power)} W`;
    const ratio = s.targetW > 0 ? s.power / s.targetW : 1;
    this.coachNow.className = `ct-now ${ratio > 1.12 ? 'over' : ratio < 0.85 ? 'under' : 'ok'}`;
    this.coachWbal.style.width = `${Math.round(Math.max(0, Math.min(1, s.wBalFrac)) * 100)}%`;
    this.coachWbal.className = s.wBalFrac < 0.2 ? 'low' : s.wBalFrac < 0.5 ? 'mid' : '';
  }

  /** Décompte du départ en CLM : secondes restantes, puis « Partez ! » ; null = top (efface après). */
  setCountdown(sec: number | null): void {
    if (sec === null) {
      this.countEl.hidden = false;
      this.countEl.classList.add('go');
      this.countEl.textContent = t('race.go');
      window.setTimeout(() => { this.countEl.hidden = true; this.countEl.classList.remove('go'); }, 900);
      return;
    }
    this.countEl.hidden = false;
    this.countEl.classList.remove('go');
    this.countEl.textContent = String(Math.ceil(sec));
  }

  /** Barre d'ordres d'équipe : visible seulement si le joueur a des coéquipiers ; surligne l'ordre actif. */
  setOrders(active: TeamOrder, show: boolean): void {
    this.ordersEl.hidden = !show;
    if (!show) return;
    for (const b of this.ordersEl.querySelectorAll<HTMLElement>('button')) {
      b.classList.toggle('on', b.dataset.order === active && active !== 'none');
    }
  }

  /** Affiche une annonce quelques secondes. */
  announce(e: PelotonEvent): void {
    this.note(t(e.key as I18nKey, { name: e.name ?? '' }));
  }

  /** Affiche un message libre quelques secondes (ex. bascule son/speaker). */
  note(text: string): void {
    this.toast.textContent = text;
    this.toast.classList.add('show');
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toast.classList.remove('show'), 3500);
  }

  update(s: RaceHudState): void {
    if (s.sign) {
      this.signBox.style.display = '';
      this.signBox.className = `sign-box${s.sign.live ? ' live' : ''}`;
      this.signBox.innerHTML = `<span class="sb-title">${t('race.signSprint')}</span><span class="sb-town">${escapeHtml(s.sign.name)}</span><span class="sb-dist">${Math.max(0, Math.round(s.sign.dist))} m</span>`;
    } else this.signBox.style.display = 'none';
    const gain = Math.max(0, 1 - s.draft);
    this.draftBar.style.width = `${Math.min(100, (gain / 0.48) * 100)}%`;
    this.draftBar.className = gain > 0.25 ? 'strong' : gain > 0.08 ? 'mid' : '';
    this.draftText.textContent = gain > 0.01 ? `−${Math.round(gain * 100)} % · ${fmtNum(s.saved)} W` : t(s.crosswind ? 'race.noShelterWind' : 'race.noShelter');

    const me = s.ranking.findIndex((r) => r.isPlayer);
    const meDist = s.ranking[me]?.dist ?? 0;
    const v = Math.max(3, s.speed);
    const gapText = (r: RankEntry) => {
      if (r.isPlayer) return '';
      const d = r.dist - meDist;
      if (Math.abs(d) < 3) return t('race.with');
      const sec = Math.round(Math.abs(d) / v);
      return `${d > 0 ? '+' : '−'}${sec < 60 ? `${sec} s` : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`}`;
    };
    // le joueur et ses voisins au classement
    const from = Math.max(0, Math.min(me - 3, s.ranking.length - 7));
    const rows = s.ranking.slice(from, from + 7);
    const head = s.mode === 'race'
      ? `${t('race.position', { p: me + 1, n: s.ranking.length })}${s.remaining !== null ? ` · ${fmtKm(Math.max(0, s.remaining), 1)} km` : ''}`
      : t('race.groupTitle');
    this.board.innerHTML = `
      <div class="board-head">${head}</div>
      <ol start="${from + 1}">${rows.map((r) => `
        <li class="${r.isPlayer ? 'me' : r.isTeammate ? 'mate' : ''}" title="${escapeHtml(r.team)}">
          <span class="pic" style="--tc:${escapeHtml(r.teamColor || '#888')}">${r.portrait ? `<img src="${r.portrait}" alt="">` : ''}</span>
          <span class="nm"><span class="tx">${escapeHtml(r.name)}</span>${r.energy !== null ? `<i class="en ${r.energy < 0.25 ? 'low' : r.energy < 0.55 ? 'mid' : ''}" style="--e:${Math.round(r.energy * 100)}%"></i>` : ''}</span>
          <span class="gp">${r.finishTime !== null ? '🏁' : gapText(r)}</span></li>`).join('')}
      </ol>`;
  }

  dispose(): void {
    clearTimeout(this.toastTimer);
    this.el.remove();
  }
}
