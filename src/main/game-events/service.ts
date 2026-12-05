import type { AutoClipSettings } from '@shared/game-events';
import { autoClipGame, autoClipsActiveFor } from '@shared/game-events';
import { LiveClipAggregator, planClips, type ClipPlan } from './engine';
import type { GameEvent, GameEventDetector, MatchBoundary, MatchEvents } from './types';

/** Lo que el servicio necesita de la captura (el CaptureManager), acotado para testearlo. */
export interface AutoClipCapture {
  beginMatch(game: string): Promise<void>;
  endMatch(game: string): Promise<void>;
  saveMatchClips(game: string, plans: readonly ClipPlan[]): Promise<string[]>;
  saveLiveClip(plan: ClipPlan): Promise<string | null>;
}

export type DetectorFactory = (game: string) => GameEventDetector | null;

/**
 * Orquesta los clips automáticos: un detector por juego soportado **mientras ese juego corre** y tiene
 * algún evento activado. Los eventos en vivo pasan por el agregador de rachas; los de post-partida
 * marcan la grabación de partida y, al llegar, se convierten en clips.
 *
 * Nada de esto lee ni toca el proceso del juego: los detectores solo usan APIs y archivos que el
 * propio juego publica.
 */
export class AutoClipService {
  private detectors = new Map<string, GameEventDetector>();
  private live: LiveClipAggregator;
  private running: string[] = [];

  constructor(
    private readonly capture: AutoClipCapture,
    private readonly settings: () => AutoClipSettings,
    private readonly factory: DetectorFactory,
    private readonly log: (msg: string) => void = (m) => console.log(m),
  ) {
    this.live = new LiveClipAggregator(this.settings, (plan) => {
      void this.capture
        .saveLiveClip(plan)
        .then((f) => f && this.log(`[auto-clips] ${plan.game}: «${plan.label}» → ${f}`))
        .catch((err) => this.log(`[auto-clips] clip en vivo falló: ${String(err)}`));
    });
  }

  /** Juegos en ejecución (nombres del detector). */
  setRunningGames(games: readonly string[]): void {
    this.running = [...games];
    this.reconcile();
  }

  /** Los ajustes cambiaron: puede que haya que arrancar o parar detectores. */
  settingsChanged(): void {
    this.reconcile();
  }

  /**
   * Cierre de la app: se quitan los oyentes ANTES de parar los detectores, para que el cierre de una
   * partida en curso no encole trabajo en una captura que se está apagando (la grabación de partida
   * la cierra `CaptureManager.discardMatches` en el before-quit).
   */
  dispose(): void {
    for (const d of this.detectors.values()) {
      d.removeAllListeners();
      try {
        d.stop();
      } catch {
        // cierre best-effort
      }
    }
    this.detectors.clear();
    this.live.dispose();
  }

  private reconcile(): void {
    const s = this.settings();
    // Por el nombre del catálogo: el detector de juegos da el del launcher («VALORANT», «…®»).
    const deseados = new Set(
      this.running
        .filter((g) => autoClipsActiveFor(s, g))
        .map((g) => autoClipGame(g)!.game),
    );
    for (const game of [...this.detectors.keys()]) if (!deseados.has(game)) this.stopDetector(game);
    for (const game of deseados) if (!this.detectors.has(game)) this.startDetector(game);
  }

  private startDetector(game: string): void {
    const d = this.factory(game);
    if (!d) return;
    const def = autoClipGame(game);
    d.on('event', (e: GameEvent) => this.live.push(e));
    d.on('match-start', (m: MatchBoundary) => {
      this.log(`[auto-clips] ${m.game}: empieza la partida`);
      void this.capture.beginMatch(m.game);
    });
    d.on('match-end', (m: MatchBoundary) => {
      this.log(`[auto-clips] ${m.game}: termina la partida`);
      void this.capture.endMatch(m.game);
    });
    d.on('match-events', (m: MatchEvents) => {
      const plans = planClips(m.events, this.settings());
      this.log(`[auto-clips] ${m.game}: ${m.events.length} eventos → ${plans.length} clips`);
      void this.capture
        .saveMatchClips(m.game, plans)
        .catch((err) => this.log(`[auto-clips] recorte de partida falló: ${String(err)}`));
    });
    this.detectors.set(game, d);
    try {
      d.start();
      this.log(`[auto-clips] detector de ${game} activo (${def?.timing ?? '?'})`);
    } catch (err) {
      this.log(`[auto-clips] el detector de ${game} no arrancó: ${String(err)}`);
      this.detectors.delete(game);
    }
  }

  private stopDetector(game: string): void {
    const d = this.detectors.get(game);
    if (!d) return;
    this.detectors.delete(game);
    try {
      // `stop` cierra la partida si estaba en curso (emite match-end / match-events): los oyentes se
      // quitan DESPUÉS, para que la captura suelte su grabación.
      d.stop();
    } finally {
      d.removeAllListeners();
    }
    // Una racha en vivo a medias se descarta: al cerrarse el juego el perfil cambia, el pipeline se
    // reconstruye y el búfer que la contenía ya no existe.
    if (autoClipGame(game)?.timing === 'live') this.live.dispose();
  }
}
