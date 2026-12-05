import type { AutoClipSettings, GameEventDef } from '@shared/game-events';
import { autoClipGame } from '@shared/game-events';
import type { GameEvent } from './types';

/** Segundos de contexto antes del primer momento de la racha. */
export const PRE_ROLL_MS = 10_000;
/** Segundos después del último momento (la celebración, el final de la jugada). */
export const POST_ROLL_MS = 4_000;
/**
 * Dos eventos van en el mismo clip si sus tramos (con márgenes) se solapan o quedan a menos de
 * esto. Es la ventana de Medal: más corta y una racha de kills sale en clips sueltos.
 */
export const MERGE_GAP_MS = 4_000;
/** Un clip automático no pasa de esto: una racha más larga se parte. */
export const MAX_CLIP_MS = 120_000;

/** Lo que hay que guardar: un tramo absoluto y cómo llamarlo. */
export interface ClipPlan {
  game: string;
  /** Texto del evento principal de la racha (el de más prioridad), para el nombre del clip. */
  label: string;
  /** Ids de evento que cubre, sin repetir, por prioridad descendente. */
  eventIds: string[];
  start: number;
  end: number;
}

interface Tramo {
  start: number;
  end: number;
  defs: GameEventDef[];
}

/** Eventos que el usuario quiere, con su definición de catálogo. Lo desconocido se descarta. */
function enabledEvents(
  events: readonly GameEvent[],
  settings: AutoClipSettings,
): { ev: GameEvent; def: GameEventDef }[] {
  if (!settings.enabled) return [];
  const out: { ev: GameEvent; def: GameEventDef }[] = [];
  for (const ev of events) {
    const game = autoClipGame(ev.game);
    const def = game?.events.find((e) => e.id === ev.eventId);
    if (!game || !def) continue;
    if (!settings.games[game.game]?.[def.id]) continue;
    if (!Number.isFinite(ev.at)) continue;
    out.push({ ev, def });
  }
  return out;
}

function toPlan(game: string, tramo: Tramo): ClipPlan {
  const byPriority = [...tramo.defs].sort((a, b) => b.priority - a.priority);
  const eventIds = [...new Set(byPriority.map((d) => d.id))];
  return { game, label: byPriority[0].label, eventIds, start: tramo.start, end: tramo.end };
}

/**
 * Convierte eventos en clips: filtra por los ajustes, da a cada evento su tramo con márgenes y junta
 * los que se tocan (una racha = un clip), sin pasar de `MAX_CLIP_MS`. El nombre es el evento de más
 * prioridad: una racha con «Kill» y «Triple kill» se llama «Triple kill».
 */
export function planClips(events: readonly GameEvent[], settings: AutoClipSettings): ClipPlan[] {
  const porJuego = new Map<string, { ev: GameEvent; def: GameEventDef }[]>();
  for (const item of enabledEvents(events, settings)) {
    const list = porJuego.get(item.ev.game) ?? [];
    list.push(item);
    porJuego.set(item.ev.game, list);
  }

  const plans: ClipPlan[] = [];
  for (const [game, items] of porJuego) {
    const tramos = items
      .map(({ ev, def }) => {
        const from = Math.min(ev.from ?? ev.at, ev.at);
        // Un evento con duración más larga que el tope (raro) se queda con su final.
        const start = Math.max(from - PRE_ROLL_MS, ev.at + POST_ROLL_MS - MAX_CLIP_MS);
        return { start, end: ev.at + POST_ROLL_MS, defs: [def] };
      })
      .sort((a, b) => a.start - b.start || a.end - b.end);

    let actual: Tramo | null = null;
    for (const t of tramos) {
      if (
        actual &&
        t.start <= actual.end + MERGE_GAP_MS &&
        Math.max(actual.end, t.end) - actual.start <= MAX_CLIP_MS
      ) {
        actual.end = Math.max(actual.end, t.end);
        actual.defs.push(...t.defs);
        continue;
      }
      if (actual) plans.push(toPlan(game, actual));
      actual = { ...t, defs: [...t.defs] };
    }
    if (actual) plans.push(toPlan(game, actual));
  }
  return plans.sort((a, b) => a.start - b.start);
}

/**
 * Agrupa eventos **en vivo**: cada evento alarga la racha abierta y retrasa su cierre. La racha se da
 * por terminada cuando pasan `POST_ROLL_MS + MERGE_GAP_MS` sin eventos nuevos (así un evento que
 * llegue justo después aún cae en el mismo clip y el margen posterior ya está grabado). Entonces
 * se emite su plan por `onPlan`.
 *
 * El reloj y los timers se inyectan para poder probarlo sin esperar.
 */
export class LiveClipAggregator {
  private pending: GameEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly settings: () => AutoClipSettings,
    private readonly onPlan: (plan: ClipPlan) => void,
    private readonly timers: {
      setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
      clearTimeout: (t: ReturnType<typeof setTimeout>) => void;
    } = { setTimeout, clearTimeout },
  ) {}

  push(event: GameEvent): void {
    // Solo cuenta lo que el usuario quiere: un evento desactivado no puede alargar ni retrasar nada.
    if (planClips([event], this.settings()).length === 0) return;
    this.pending.push(event);
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => this.flush(), POST_ROLL_MS + MERGE_GAP_MS);
  }

  /** Cierra la racha abierta ya (fin de partida, el juego se cierra). */
  flush(): void {
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = null;
    const events = this.pending;
    this.pending = [];
    for (const plan of planClips(events, this.settings())) this.onPlan(plan);
  }

  /** Descarta sin emitir (los ajustes se apagaron, la app se cierra). */
  dispose(): void {
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.pending = [];
  }
}
