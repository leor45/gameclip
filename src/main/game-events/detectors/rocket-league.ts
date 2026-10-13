import { EventEmitter } from 'node:events';
import { connect, type Socket } from 'node:net';
import type { GameEvent, GameEventDetector } from '../types';

/**
 * Rocket League: **Stats API oficial** de Psyonix. Con `PacketSendRate > 0` (ver
 * `rocket-league-config.ts`) el juego escucha en `127.0.0.1:<Port>` (TCP, 49123 por defecto) y emite
 * objetos `{"Event": "...", "Data": ...}` concatenados, sin separador, en el mismo tick del evento.
 * `Data` puede llegar como texto JSON dentro del JSON.
 *
 * Quién es el jugador: la API no lo dice. `UpdateState.Game.Target` es el coche que sigue la cámara;
 * fuera de las repeticiones de gol es el del jugador, así que se toma el más visto en cada partida.
 */
export const ROCKET_LEAGUE_GAME = 'Rocket League';
export const RL_DEFAULT_PORT = 49123;
export const RL_RECONNECT_MS = 3000;
/** Un mismo evento del mismo jugador repetido en menos de esto es un duplicado (exhibición offline). */
export const RL_DEDUPE_MS = 1000;
/** Un objeto más grande que esto no es un mensaje de la API: se descarta el búfer. */
const MAX_MESSAGE_BYTES = 1024 * 1024;

/**
 * Separa objetos JSON concatenados de un flujo TCP. Cuenta llaves fuera de cadenas (con escapes), así
 * que aguanta objetos partidos entre paquetes y varios en el mismo paquete.
 */
export class JsonStreamSplitter {
  private buf = '';

  push(chunk: string): unknown[] {
    this.buf += chunk;
    const out: unknown[] = [];
    let depth = 0;
    let inString = false;
    let escaped = false;
    let start = -1;
    let consumed = 0;
    for (let i = 0; i < this.buf.length; i++) {
      const c = this.buf[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        if (depth > 0) inString = true;
      } else if (c === '{') {
        if (depth === 0) start = i;
        depth++;
      } else if (c === '}' && depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          try {
            out.push(JSON.parse(this.buf.slice(start, i + 1)));
          } catch {
            // objeto corrupto: se salta
          }
          consumed = i + 1;
          start = -1;
        }
      }
    }
    // Lo que quede es un objeto a medias (o basura entre objetos, que se tira).
    this.buf = start >= 0 ? this.buf.slice(start) : this.buf.slice(consumed).replace(/^[^{]*/, '');
    if (this.buf.length > MAX_MESSAGE_BYTES) this.buf = '';
    return out;
  }
}

export interface RlMessage {
  event: string;
  data: Record<string, unknown>;
}

/** Normaliza el sobre `{Event, Data}` (con `Data` como objeto o como texto JSON). */
export function parseRlMessage(obj: unknown): RlMessage | null {
  if (typeof obj !== 'object' || obj === null) return null;
  const o = obj as Record<string, unknown>;
  const event = o.Event ?? o.event;
  let data = o.Data ?? o.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (typeof event !== 'string' || typeof data !== 'object' || data === null) return null;
  return { event, data: data as Record<string, unknown> };
}

interface PlayerRef {
  Name?: string;
  Shortcut?: number;
  TeamNum?: number;
}

/** `EventName` del statfeed → evento del catálogo. `Goal` y `Assist` ya llegan por `GoalScored`. */
const STATFEED: Record<string, string> = {
  AerialGoal: 'aerialGoal',
  BicycleGoal: 'bicycleGoal',
  OvertimeGoal: 'overtimeGoal',
  HatTrick: 'hatTrick',
  LongGoal: 'longGoal',
  BackwardsGoal: 'backwardsGoal',
  PoolShot: 'poolShot',
  TurtleGoal: 'turtleGoal',
  EpicSave: 'epicSave',
  Save: 'save',
  Demolish: 'demolish',
  Demolition: 'demolish',
};
const STATFEED_IGNORADOS = new Set(['Goal', 'Assist']);

export function statfeedEventId(eventName: unknown): string | null {
  if (typeof eventName !== 'string') return null;
  if (STATFEED_IGNORADOS.has(eventName)) return null;
  if (STATFEED[eventName]) return STATFEED[eventName];
  // Un tipo de gol que no conocemos sigue siendo un gol (la API no publica la lista completa).
  return /Goal$/.test(eventName) ? 'goal' : null;
}

/**
 * Estado de una partida: voto del jugador y su equipo, y traducción de mensajes a eventos. Puro (sin
 * red ni reloj propio) para poder probarlo con secuencias de mensajes.
 */
export class RocketLeagueMatch {
  private votos = new Map<string, { count: number; team: number | undefined }>();
  private guid: string | null = null;
  private recientes = new Map<string, number>();

  /** Clave de un jugador: su `Shortcut` si viene (es estable en la partida), si no su nombre. */
  private static key(p: PlayerRef | undefined): string | null {
    if (!p) return null;
    if (typeof p.Shortcut === 'number') return `#${p.Shortcut}`;
    return typeof p.Name === 'string' && p.Name ? `@${p.Name}` : null;
  }

  private me(): { key: string; team: number | undefined } | null {
    let best: { key: string; team: number | undefined; count: number } | null = null;
    for (const [key, v] of this.votos) if (!best || v.count > best.count) best = { key, ...v };
    return best ? { key: best.key, team: best.team } : null;
  }

  private isMe(p: PlayerRef | undefined): boolean {
    const k = RocketLeagueMatch.key(p);
    return k !== null && k === this.me()?.key;
  }

  private fresh(eventId: string, who: string, now: number): boolean {
    const k = `${eventId}|${who}`;
    const last = this.recientes.get(k);
    this.recientes.set(k, now);
    return last === undefined || now - last >= RL_DEDUPE_MS;
  }

  /** Procesa un mensaje y devuelve los ids de evento del jugador que produce. */
  handle(msg: RlMessage, now: number): string[] {
    const d = msg.data;
    const guid = typeof d.MatchGuid === 'string' && d.MatchGuid ? d.MatchGuid : null;
    if (guid && guid !== this.guid) {
      // Partida nueva: el voto empieza de cero.
      this.guid = guid;
      this.votos = new Map();
      this.recientes = new Map();
    }
    switch (msg.event) {
      case 'MatchCreated':
      case 'MatchInitialized':
        if (!guid) {
          this.votos = new Map();
          this.recientes = new Map();
        }
        return [];
      case 'UpdateState': {
        const game = (d.Game ?? {}) as {
          bHasTarget?: boolean;
          bReplay?: boolean;
          Target?: PlayerRef;
        };
        if (game.bHasTarget && !game.bReplay) {
          const key = RocketLeagueMatch.key(game.Target);
          if (key) {
            const v = this.votos.get(key) ?? { count: 0, team: game.Target?.TeamNum };
            v.count++;
            v.team = game.Target?.TeamNum ?? v.team;
            this.votos.set(key, v);
          }
        }
        return [];
      }
      case 'GoalScored': {
        const out: string[] = [];
        if (this.isMe(d.Scorer as PlayerRef) && this.fresh('goal', 'me', now)) out.push('goal');
        if (this.isMe(d.Assister as PlayerRef) && this.fresh('assist', 'me', now))
          out.push('assist');
        return out;
      }
      case 'StatfeedEvent': {
        const id = statfeedEventId(d.EventName);
        if (!id || !this.isMe(d.MainTarget as PlayerRef)) return [];
        return this.fresh(id, 'me', now) ? [id] : [];
      }
      case 'MatchEnded': {
        const me = this.me();
        const winner = d.WinnerTeamNum;
        if (
          me &&
          typeof winner === 'number' &&
          me.team === winner &&
          this.fresh('victory', 'me', now)
        ) {
          return ['victory'];
        }
        return [];
      }
      default:
        return [];
    }
  }
}

export interface RocketLeagueDeps {
  port: () => number;
  connect: (port: number) => Socket;
  now: () => number;
}

export const defaultRocketLeagueDeps = (port: () => number): RocketLeagueDeps => ({
  port,
  connect: (p) => connect({ host: '127.0.0.1', port: p }),
  now: Date.now,
});

/**
 * Conecta con la Stats API mientras el detector está activo (el juego corre) y reintenta cada
 * `RL_RECONNECT_MS`: la API no escucha hasta que el juego termina de cargar, y cae entre partidas si
 * se reinicia. Emite `'event'` con cada evento del jugador, al momento.
 */
export class RocketLeagueDetector extends EventEmitter implements GameEventDetector {
  readonly game = ROCKET_LEAGUE_GAME;
  private socket: Socket | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private match = new RocketLeagueMatch();

  constructor(private readonly deps: RocketLeagueDeps) {
    super();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.open();
  }

  stop(): void {
    this.running = false;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.socket?.destroy();
    this.socket = null;
  }

  /** Procesa un mensaje ya separado. Público para los tests. */
  onMessage(obj: unknown): void {
    const msg = parseRlMessage(obj);
    if (!msg) return;
    const now = this.deps.now();
    for (const eventId of this.match.handle(msg, now)) {
      const e: GameEvent = { game: ROCKET_LEAGUE_GAME, eventId, at: now };
      this.emit('event', e);
    }
  }

  private open(): void {
    if (!this.running) return;
    const splitter = new JsonStreamSplitter();
    let s: Socket;
    try {
      s = this.deps.connect(this.deps.port());
    } catch {
      this.scheduleRetry();
      return;
    }
    this.socket = s;
    s.setEncoding('utf8');
    s.on('data', (chunk: string) => {
      for (const obj of splitter.push(chunk)) this.onMessage(obj);
    });
    s.on('error', () => {
      // ECONNREFUSED mientras el juego carga o con la API apagada: se reintenta.
    });
    s.on('close', () => {
      if (this.socket === s) this.socket = null;
      this.scheduleRetry();
    });
  }

  private scheduleRetry(): void {
    if (!this.running || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.open();
    }, RL_RECONNECT_MS);
    this.retry.unref?.();
  }
}
