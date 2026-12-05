/**
 * Ambiance sonore procédurale (Web Audio API, aucun fichier audio) : murmure de foule en boucle,
 * bips de décompte du contre-la-montre, cloche de sommet de côte, applaudissements à l'arrivée et
 * aux points chauds. Tout est synthétisé en direct. Le contexte audio reste bloqué tant que
 * l'utilisateur n'a pas interagi avec la page (politique « autoplay » des navigateurs) : on le
 * débloque au premier clic ou appui touche.
 */
export class SoundManager {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private crowdGain: GainNode | null = null;
  private crowdSrc: AudioBufferSourceNode | null = null;
  private noise: AudioBuffer | null = null;
  private enabled: boolean;
  private removeUnlock: (() => void) | null = null;

  constructor(enabled = true) {
    this.enabled = enabled;
    // débloque l'audio dès le premier geste de l'utilisateur
    const unlock = () => { this.ensure()?.resume().catch(() => {}); };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    this.removeUnlock = () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }

  /** Crée le contexte audio à la demande (retourne null si le navigateur ne le supporte pas). */
  private ensure(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    const ctx = new AC();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = this.enabled ? 0.85 : 0;
    this.master.connect(ctx.destination);
    this.buildCrowd();
    return ctx;
  }

  /** Mémoire de bruit blanc (~2 s) réutilisée pour la foule et les applaudissements. */
  private noiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noise) return this.noise;
    const n = ctx.sampleRate * 2;
    const buf = ctx.createBuffer(1, n, ctx.sampleRate);
    const d = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < n; i++) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02; // bruit « brun » : grave, feutré
      d[i] = last * 3.5;
    }
    this.noise = buf;
    return buf;
  }

  /** Boucle de murmure de foule (bruit filtré), gain piloté par setCrowd(). */
  private buildCrowd(): void {
    const ctx = this.ctx, master = this.master;
    if (!ctx || !master) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer(ctx);
    src.loop = true;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 500;
    band.Q.value = 0.7;
    const gain = ctx.createGain();
    gain.gain.value = 0; // monte quand on approche d'un attroupement
    src.connect(band).connect(gain).connect(master);
    src.start();
    this.crowdSrc = src;
    this.crowdGain = gain;
  }

  /** Niveau du murmure de foule (0 = silence, 1 = au milieu de la foule). */
  setCrowd(level: number): void {
    const ctx = this.ctx, g = this.crowdGain;
    if (!ctx || !g) return;
    const target = Math.max(0, Math.min(1, level)) * 0.35;
    g.gain.setTargetAtTime(target, ctx.currentTime, 0.25);
  }

  /** Bip de décompte (une seconde). */
  beep(): void {
    this.blip(760, 0.12, 'square', 0.25);
  }

  /** Top de départ : note plus haute et plus longue. */
  go(): void {
    this.blip(1200, 0.4, 'sawtooth', 0.3);
  }

  /** Petit oscillateur enveloppé, brique des bips. */
  private blip(freq: number, dur: number, type: OscillatorType, vol: number): void {
    const ctx = this.ensure(), master = this.master;
    if (!ctx || !master) return;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    const t0 = ctx.currentTime;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(vol, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(master);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  /** Cloche de sommet de côte (partiels métalliques décroissants). */
  bell(): void {
    const ctx = this.ensure(), master = this.master;
    if (!ctx || !master) return;
    const t0 = ctx.currentTime;
    for (const [f, v] of [[784, 0.3], [1176, 0.18], [1568, 0.1]] as const) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = f;
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(v, t0 + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.6);
      osc.connect(g).connect(master);
      osc.start(t0);
      osc.stop(t0 + 1.7);
    }
  }

  /** Clameur / applaudissements (salve de bruit filtré). intensity 0→1 règle le volume et la durée. */
  cheer(intensity = 1): void {
    const ctx = this.ensure(), master = this.master;
    if (!ctx || !master) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer(ctx);
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 1800;
    band.Q.value = 0.6;
    const g = ctx.createGain();
    const t0 = ctx.currentTime;
    const dur = 0.8 + intensity * 1.6;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(0.5 * intensity, t0 + 0.08);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(band).connect(g).connect(master);
    src.start(t0);
    src.stop(t0 + dur + 0.05);
  }

  /** Active / coupe tout le son. Retourne le nouvel état. */
  setEnabled(on: boolean): boolean {
    this.enabled = on;
    const ctx = this.ctx, m = this.master;
    if (ctx && m) m.gain.setTargetAtTime(on ? 0.85 : 0, ctx.currentTime, 0.05);
    return on;
  }

  toggle(): boolean {
    return this.setEnabled(!this.enabled);
  }

  get isOn(): boolean {
    return this.enabled;
  }

  dispose(): void {
    this.removeUnlock?.();
    this.removeUnlock = null;
    try { this.crowdSrc?.stop(); } catch { /* déjà arrêté */ }
    this.crowdSrc = null;
    this.crowdGain = null;
    this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.master = null;
    this.noise = null;
  }
}
