import { getLang, t, type I18nKey } from '../i18n';
import type { PelotonEvent } from '../ride/ai/peloton';

/**
 * Phrase parlée associée à un évènement de course (ou null si l'évènement n'est pas commenté à
 * voix haute). Fonction pure, testable sans navigateur. Le speaker reste sobre : on ne commente
 * pas tout (sinon c'est du brouhaha), seulement les faits marquants.
 */
export function commentaryKey(key: PelotonEvent['key']): I18nKey | null {
  switch (key) {
    case 'ev.attack': return 'say.attack';
    case 'ev.break': return 'say.break';
    case 'ev.caught': return 'say.caught';
    case 'ev.sprint': return 'say.sprint';
    case 'ev.dropped': return 'say.dropped';
    case 'ev.signWon': return 'say.signWon';
    case 'ev.signLost': return 'say.signLost';
    case 'ev.finish': return 'say.finish';
    // volontairement muets à l'oral : relais, attente, annonce de pancarte à venir
    case 'ev.relay':
    case 'ev.waiting':
    case 'ev.signSprint':
    default: return null;
  }
}

/**
 * Présentateur : lit à voix haute (synthèse vocale du navigateur) les moments-clés de la course,
 * dans la langue de l'interface. Dégrade en silence si le navigateur n'a pas la synthèse vocale.
 */
/** Rôle de la voix : le speaker de la course, ou le directeur sportif dans l'oreillette. */
export type VoiceRole = 'announcer' | 'ds';

export class Speaker {
  private enabled: boolean;
  private synth: SpeechSynthesis | null;
  private voice: SpeechSynthesisVoice | null = null;
  /** horodatage du dernier commentaire d'ambiance (anti-bavardage) */
  private lastChatter = 0;
  private role: VoiceRole;

  constructor(enabled = true, role: VoiceRole = 'announcer') {
    this.role = role;
    this.synth = typeof window !== 'undefined' && 'speechSynthesis' in window ? window.speechSynthesis : null;
    this.enabled = enabled && !!this.synth;
    if (this.synth) {
      this.pickVoice();
      // les voix arrivent parfois de façon asynchrone
      this.synth.addEventListener?.('voiceschanged', () => this.pickVoice());
    }
  }

  /** Choisit une voix dans la langue de l'appli (fr/en) ; le DS prend une voix différente du speaker. */
  private pickVoice(): void {
    const want = getLang();
    const voices = (this.synth?.getVoices() ?? []).filter((v) => v.lang.toLowerCase().startsWith(want));
    const pool = voices.length ? voices : (this.synth?.getVoices() ?? []);
    if (!pool.length) { this.voice = null; return; }
    // le DS prend la 2ᵉ voix disponible (s'il y en a) pour se distinguer du speaker
    this.voice = this.role === 'ds' && pool.length > 1 ? pool[1] : pool[0];
  }

  /** Prononce un texte. priority = true coupe ce qui est en cours (ex. décompte, arrivée). */
  say(text: string, priority = false): void {
    if (!this.enabled || !this.synth || !text) return;
    if (priority) this.synth.cancel();
    else if (this.synth.speaking) return; // ne pas empiler les commentaires
    const u = new SpeechSynthesisUtterance(text);
    if (this.voice) u.voice = this.voice;
    u.lang = this.voice?.lang ?? (getLang() === 'fr' ? 'fr-FR' : 'en-US');
    // l'oreillette du DS : voix un peu plus grave et plus proche
    u.rate = this.role === 'ds' ? 1.04 : 1.08;
    u.pitch = this.role === 'ds' ? 0.92 : 1.0;
    u.volume = this.role === 'ds' ? 1.0 : 0.95;
    this.synth.speak(u);
  }

  /** Prononce une clé i18n (avec paramètres éventuels). */
  phrase(key: I18nKey, params?: Record<string, string | number>, priority = false): void {
    this.say(t(key, params), priority);
  }

  /** Commente un évènement de course, avec anti-bavardage (un commentaire toutes ~5 s au plus). */
  event(e: PelotonEvent): void {
    const key = commentaryKey(e.key);
    if (!key) return;
    const now = performance.now();
    const important = e.key === 'ev.finish' || e.key === 'ev.signWon';
    if (!important && now - this.lastChatter < 5000) return;
    this.lastChatter = now;
    this.phrase(key, { name: e.name ?? '' }, important);
  }

  setEnabled(on: boolean): boolean {
    this.enabled = on && !!this.synth;
    if (!on) this.synth?.cancel();
    return this.enabled;
  }

  toggle(): boolean {
    return this.setEnabled(!this.enabled);
  }

  get isOn(): boolean {
    return this.enabled;
  }

  get available(): boolean {
    return !!this.synth;
  }

  dispose(): void {
    this.synth?.cancel();
  }
}
