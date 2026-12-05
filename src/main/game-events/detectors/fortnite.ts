import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { GameEvent, GameEventDetector } from '../types';
import { readReplayHeader, type ReplayHeader } from './fortnite-replay-header';

/**
 * Fortnite: las repeticiones que el propio juego graba en `%LOCALAPPDATA%\FortniteGame\Saved\Demos`
 * (requiere «Grabar repeticiones» activado en el juego). Igual que Medal:
 *
 * 1. Aparece una repetición nueva **en vivo** (cabecera `isLive`) → empieza la partida.
 * 2. La repetición pasa a completa → termina la partida.
 * 3. El helper `gc-fortnite-replay.exe` (FortniteReplayReader, MIT) la parsea y devuelve las
 *    eliminaciones con su instante (ms desde el inicio de la repetición, que es una hora absoluta).
 *
 * El jugador se identifica por su id de Epic, que sale del `FortniteGame.log` (`-named_pipe=<id>` en
 * la línea de comandos, o el login de la cuenta). La marca de dueño de la propia repetición falta en
 * la mayoría de partidas.
 */
export const FORTNITE_GAME = 'Fortnite';
/** Kills propias a menos de esto entre sí forman una racha (doble kill, multi kill). */
export const FORTNITE_CHAIN_GAP_MS = 10_000;
export const FORTNITE_POLL_MS = 5_000;

export interface HelperElim {
  ms: number;
  knocked: boolean;
  mine: boolean;
  victim: boolean;
  victimIsBot?: boolean;
  victimId?: string;
}

export interface HelperResult {
  ok: boolean;
  error?: string;
  ownerFound?: boolean;
  live?: boolean;
  replayStart?: number;
  lengthMs?: number;
  playlist?: string;
  placement?: number;
  totalPlayers?: number;
  ownerEliminations?: number;
  eliminations?: HelperElim[];
}

/**
 * Eventos del jugador a partir de la salida del helper.
 *
 * - **Eliminación**: la primera acción propia sobre cada víctima (derribo o remate). Así cuenta toda
 *   pelea ganada sin contar dos veces a la misma víctima. En modos por equipos puede salir 1–2 por
 *   encima del contador oficial, que reparte el crédito entre compañeros (medido en 100 partidas).
 * - **Doble / multi kill**: 2 o ≥ 3 eliminaciones seguidas a menos de `FORTNITE_CHAIN_GAP_MS`.
 * - **Te eliminan**: cada remate sobre el jugador (un derribo no cuenta).
 * - **Victoria Magistral**: posición final 1; el momento es el último remate de la partida.
 */
export function fortniteEvents(r: HelperResult): GameEvent[] {
  if (!r.ok || typeof r.replayStart !== 'number' || !r.ownerFound) return [];
  const base = r.replayStart;
  const elims = [...(r.eliminations ?? [])].sort((a, b) => a.ms - b.ms);
  const out: GameEvent[] = [];
  const push = (eventId: string, ms: number, fromMs?: number) => {
    const e: GameEvent = { game: FORTNITE_GAME, eventId, at: base + ms };
    if (fromMs !== undefined && fromMs < ms) e.from = base + fromMs;
    out.push(e);
  };

  const vistas = new Set<string>();
  const momentos: number[] = [];
  for (const e of elims) {
    if (!e.mine || e.victim) continue;
    if (e.victimId) {
      if (vistas.has(e.victimId.toLowerCase())) continue;
      vistas.add(e.victimId.toLowerCase());
    }
    momentos.push(e.ms);
    push('elimination', e.ms);
  }

  let racha: number[] = [];
  const cerrar = () => {
    if (racha.length === 2) push('doubleKill', racha[1], racha[0]);
    else if (racha.length >= 3) push('multiKill', racha[racha.length - 1], racha[0]);
    racha = [];
  };
  for (const m of momentos) {
    if (racha.length && m - racha[racha.length - 1] > FORTNITE_CHAIN_GAP_MS) cerrar();
    racha.push(m);
  }
  cerrar();

  for (const e of elims) if (e.victim && !e.knocked) push('eliminated', e.ms);

  if (r.placement === 1) {
    const remates = elims.filter((e) => !e.knocked);
    const fin = remates.length ? remates[remates.length - 1].ms : (r.lengthMs ?? 0);
    push('victoryRoyale', fin, fin - 10_000);
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Id de Epic (32 hex) del jugador en un trozo del `FortniteGame.log`. */
export function epicIdFromLog(text: string): string | null {
  const m =
    /-named_pipe=([0-9a-f]{32})\\Fortnite/i.exec(text) ??
    /Login status changed for account \[MCP:\d+ \(([0-9a-f]{32})\)\]: \w+ => LoggedIn/i.exec(text);
  return m ? m[1].toLowerCase() : null;
}

function readHeadAndTail(file: string, bytes = 1024 * 1024): string {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return '';
  }
  try {
    const size = statSync(file).size;
    const leer = (pos: number, len: number) => {
      const buf = Buffer.alloc(Math.max(0, len));
      const n = readSync(fd, buf, 0, buf.length, pos);
      return buf.subarray(0, n).toString('latin1');
    };
    const head = leer(0, Math.min(bytes, size));
    const tail = size > bytes ? leer(Math.max(bytes, size - bytes), Math.min(bytes, size - bytes)) : '';
    return head + '\n' + tail;
  } catch {
    return '';
  } finally {
    closeSync(fd);
  }
}

export interface FortniteDeps {
  demosDir: () => string;
  logPath: () => string;
  helperPath: () => string | null;
  runHelper: (helper: string, replay: string, epicId: string | null) => Promise<HelperResult>;
  listReplays: (dir: string) => { file: string; mtimeMs: number }[];
  readHeader: (file: string) => ReplayHeader | null;
  readLog: (file: string) => string;
  now: () => number;
}

const localAppData = () => process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');

export function makeDefaultFortniteDeps(helperPath: () => string | null): FortniteDeps {
  return {
    demosDir: () => join(localAppData(), 'FortniteGame', 'Saved', 'Demos'),
    logPath: () => join(localAppData(), 'FortniteGame', 'Saved', 'Logs', 'FortniteGame.log'),
    helperPath,
    runHelper: (helper, replay, epicId) =>
      new Promise((resolve) => {
        const args = epicId ? [replay, epicId] : [replay];
        execFile(helper, args, { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
          try {
            resolve(JSON.parse(String(stdout).trim().split(/\r?\n/).pop() ?? '') as HelperResult);
          } catch {
            resolve({ ok: false, error: err?.message ?? 'salida no válida' });
          }
        });
      }),
    listReplays: (dir) => {
      if (!existsSync(dir)) return [];
      try {
        return readdirSync(dir)
          .filter((f) => f.toLowerCase().endsWith('.replay'))
          .map((f) => {
            const file = join(dir, f);
            return { file, mtimeMs: statSync(file).mtimeMs };
          });
      } catch {
        return [];
      }
    },
    readHeader: readReplayHeader,
    readLog: (file) => readHeadAndTail(file),
    now: Date.now,
  };
}

/**
 * Vigila la carpeta de repeticiones cada `FORTNITE_POLL_MS`. Solo cuenta una repetición modificada
 * **después** de arrancar el detector y que esté en vivo: las antiguas no son una partida en curso.
 */
export class FortniteDetector extends EventEmitter implements GameEventDetector {
  readonly game = FORTNITE_GAME;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;
  private current: string | null = null;
  private done = new Set<string>();

  constructor(private readonly deps: FortniteDeps) {
    super();
  }

  start(): void {
    if (this.timer) return;
    this.startedAt = this.deps.now();
    this.timer = setInterval(() => this.poll(), FORTNITE_POLL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // El juego se cerró con la partida en curso: no hay repetición completa que leer.
    if (this.current) {
      this.current = null;
      const now = this.deps.now();
      this.emit('match-end', { game: this.game, at: now });
      this.emit('match-events', { game: this.game, events: [] });
    }
  }

  /** Una vuelta del sondeo. Público para los tests. */
  poll(): void {
    if (this.current) {
      const h = this.deps.readHeader(this.current);
      if (h && !h.isLive) {
        const replay = this.current;
        this.current = null;
        this.done.add(replay);
        this.emit('match-end', { game: this.game, at: this.deps.now() });
        void this.parse(replay);
      }
      return;
    }
    const nuevas = this.deps
      .listReplays(this.deps.demosDir())
      .filter((r) => r.mtimeMs >= this.startedAt - FORTNITE_POLL_MS && !this.done.has(r.file))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const ultima = nuevas[0];
    if (!ultima) return;
    const h = this.deps.readHeader(ultima.file);
    if (!h?.isLive) return;
    this.current = ultima.file;
    this.emit('match-start', { game: this.game, at: this.deps.now() });
  }

  /** Parsea la repetición terminada. Siempre emite `match-events` (vacío si algo falla). */
  async parse(replay: string): Promise<void> {
    let events: GameEvent[] = [];
    try {
      const helper = this.deps.helperPath();
      if (helper) {
        const epicId = epicIdFromLog(this.deps.readLog(this.deps.logPath()));
        events = fortniteEvents(await this.deps.runHelper(helper, replay, epicId));
      }
    } catch {
      events = [];
    }
    this.emit('match-events', { game: this.game, events });
  }
}
