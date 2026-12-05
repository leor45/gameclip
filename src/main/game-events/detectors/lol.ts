import { EventEmitter } from 'node:events';
import { httpsJson } from '../http';
import type { GameEvent, GameEventDetector } from '../types';

/**
 * League of Legends: API oficial **Live Client Data** del propio juego (`https://127.0.0.1:2999`).
 * Solo existe mientras hay una partida cargada; fuera de ella la conexión se rechaza.
 *
 * - `/liveclientdata/activeplayername` → `"Nombre#TAG"` (el jugador de este PC).
 * - `/liveclientdata/eventdata` → `{ Events: [{ EventID, EventName, EventTime, … }] }`, con
 *   `EventTime` en segundos de partida y `KillerName`/`VictimName`/`Acer` **sin** el `#TAG`.
 * - `/liveclientdata/gamestats` → `{ gameTime }`, para llevar los segundos de partida al reloj local.
 *
 * Formato verificado contra el ejemplo oficial de Riot (`liveclientdata_events.json`, en
 * `__tests__/fixtures`). El certificado es autofirmado: Riot documenta ignorarlo, y solo se hace con
 * este host y puerto.
 */
export const LOL_GAME = 'League of Legends';
export const LOL_POLL_MS = 500;

export type LolFetch = (path: string) => Promise<unknown>;

export const lolFetch: LolFetch = (path) => httpsJson(`https://127.0.0.1:2999${path}`);

interface LolEvent {
  EventID?: number;
  EventName?: string;
  EventTime?: number;
  KillerName?: string;
  VictimName?: string;
  Acer?: string;
  KillStreak?: number;
  Stolen?: string;
}

const MULTIKILL: Record<number, string> = {
  2: 'doubleKill',
  3: 'tripleKill',
  4: 'quadraKill',
  5: 'pentaKill',
};

/** `"Riot Tuxedo#TXC1"` y `"riot tuxedo"` son el mismo jugador. */
export function samePlayer(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const norm = (s: string) => s.split('#')[0].trim().toLowerCase();
  return norm(a) === norm(b);
}

/**
 * Traduce un evento de la API a los del catálogo, para el jugador `me`. `kills` lleva los instantes
 * (segundos de partida) de sus kills, para dar a un multikill el tramo de todas sus kills.
 */
export function mapLolEvent(
  e: LolEvent,
  me: string,
  kills: number[],
): { eventId: string; time: number; from?: number }[] {
  const time = typeof e.EventTime === 'number' ? e.EventTime : NaN;
  if (!Number.isFinite(time)) return [];
  switch (e.EventName) {
    case 'ChampionKill': {
      const out: { eventId: string; time: number }[] = [];
      if (samePlayer(e.KillerName, me)) {
        kills.push(time);
        out.push({ eventId: 'kill', time });
      }
      if (samePlayer(e.VictimName, me)) out.push({ eventId: 'death', time });
      return out;
    }
    case 'Multikill': {
      if (!samePlayer(e.KillerName, me)) return [];
      const id = MULTIKILL[e.KillStreak ?? 0];
      if (!id) return [];
      const previas = kills.filter((k) => k <= time);
      const from = previas.length >= (e.KillStreak ?? 0) ? previas[previas.length - (e.KillStreak ?? 0)] : undefined;
      return [{ eventId: id, time, from }];
    }
    case 'Ace':
      return samePlayer(e.Acer, me) ? [{ eventId: 'ace', time }] : [];
    case 'DragonKill':
      return e.Stolen === 'True' && samePlayer(e.KillerName, me) ? [{ eventId: 'dragonSteal', time }] : [];
    case 'BaronKill':
      return e.Stolen === 'True' && samePlayer(e.KillerName, me) ? [{ eventId: 'baronSteal', time }] : [];
    default:
      return [];
  }
}

/**
 * Sondea la API cada `LOL_POLL_MS` y emite `'event'` con cada evento del jugador. Al conectar a mitad
 * de partida (la app arrancó tarde) **no** reemite lo ya ocurrido: se toma como punto de partida el
 * último evento existente. Si la partida cambia (el tiempo de juego retrocede o la API desaparece) el
 * estado se reinicia.
 */
export class LolDetector extends EventEmitter implements GameEventDetector {
  readonly game = LOL_GAME;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private me: string | null = null;
  private lastId = -1;
  private lastGameTime = -1;
  private kills: number[] = [];

  constructor(
    private readonly fetchJson: LolFetch = lolFetch,
    private readonly now: () => number = Date.now,
    private readonly pollMs = LOL_POLL_MS,
  ) {
    super();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.reset();
  }

  private schedule(ms: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.schedule(this.pollMs));
    }, ms);
    this.timer.unref?.();
  }

  private reset(): void {
    this.me = null;
    this.lastId = -1;
    this.lastGameTime = -1;
    this.kills = [];
  }

  /** Una vuelta del sondeo. Público para los tests. */
  async tick(): Promise<void> {
    let stats: unknown;
    let data: unknown;
    try {
      if (!this.me) {
        const name = await this.fetchJson('/liveclientdata/activeplayername');
        if (typeof name !== 'string' || !name) return;
        this.me = name;
      }
      stats = await this.fetchJson('/liveclientdata/gamestats');
      data = await this.fetchJson('/liveclientdata/eventdata');
    } catch {
      // Sin partida (o cargando): la API no responde. La próxima partida empieza de cero.
      if (this.lastGameTime >= 0) this.reset();
      return;
    }
    if (!this.running) return;
    const gameTime = (stats as { gameTime?: unknown } | null)?.gameTime;
    const events = (data as { Events?: unknown } | null)?.Events;
    if (typeof gameTime !== 'number' || !Array.isArray(events)) return;

    const primeraVuelta = this.lastGameTime < 0;
    if (!primeraVuelta && gameTime + 1 < this.lastGameTime) {
      // El reloj de partida retrocedió: es otra partida (la API puede no haber caído entre medias).
      const me = this.me;
      this.reset();
      this.me = me;
    }
    const sondeo = this.now();
    const nuevos = (events as LolEvent[]).filter((e) => typeof e.EventID === 'number' && e.EventID > this.lastId);
    for (const e of nuevos) {
      this.lastId = Math.max(this.lastId, e.EventID!);
      // En la primera vuelta solo se aprenden las kills previas (para los multikills) sin emitir.
      const mapped = mapLolEvent(e, this.me!, this.kills);
      if (primeraVuelta) continue;
      for (const m of mapped) {
        const toAbs = (t: number) => sondeo - Math.max(0, gameTime - t) * 1000;
        const out: GameEvent = { game: LOL_GAME, eventId: m.eventId, at: toAbs(m.time) };
        if (m.from !== undefined) out.from = toAbs(m.from);
        this.emit('event', out);
      }
    }
    this.lastGameTime = gameTime;
  }
}
