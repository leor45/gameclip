import type { EventEmitter } from 'node:events';

/**
 * Un momento de la partida que puede merecer clip. Los instantes son **epoch ms del reloj local**:
 * cada detector traduce el tiempo de su juego (segundos de partida, ms desde el inicio de la
 * repetición…) antes de emitir.
 */
export interface GameEvent {
  /** Nombre del juego (`AUTO_CLIP_GAMES[].game`). */
  game: string;
  /** Id del evento en el catálogo (`AUTO_CLIP_GAMES[].events[].id`). */
  eventId: string;
  /** Cuándo ocurrió (el último instante, en un evento con duración como un 3K). */
  at: number;
  /** Inicio del tramo, si el evento cubre varios momentos (las tres kills de un 3K). */
  from?: number;
}

/** Ventana de una partida grabada por la salida «partida», en epoch ms. */
export interface MatchWindow {
  game: string;
  start: number;
  end: number;
}

/**
 * Lo que emite un detector:
 * - `'event'` (GameEvent): solo en juegos `live`, en el momento.
 * - `'match-start'` / `'match-end'` (`{ game, at }`): en juegos `postMatch`, para grabar la partida.
 * - `'match-events'` (`{ game, events: GameEvent[] }`): en juegos `postMatch`, al terminar la partida.
 *   Puede llegar segundos o minutos después de `'match-end'` (Valorant espera a Riot), o no llegar.
 */
export interface GameEventDetector extends EventEmitter {
  readonly game: string;
  start(): void;
  stop(): void;
}

export interface MatchBoundary {
  game: string;
  at: number;
}

export interface MatchEvents {
  game: string;
  events: GameEvent[];
}
