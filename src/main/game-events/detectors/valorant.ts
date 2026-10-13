import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HttpError, httpsJson, type HttpJson } from '../http';
import { LogTail } from '../log-tail';
import type { GameEvent, GameEventDetector } from '../types';

/**
 * Valorant. Riot no da eventos en vivo, así que se hace como Medal (análisis del 2026-10-13):
 *
 * 1. **Durante la partida**, el `ShooterGame.log` marca el inicio (`Loopstate changed … to INGAME`),
 *    el final de cada ronda (`AShooterGameState::OnRoundEnded for round 'N'`) y el final de la partida
 *    (`Loopstate changed from INGAME`). Las líneas se fechan con el reloj local **al leerlas** (se
 *    leen en vivo): así no depende de la zona horaria con la que el juego escribe el log.
 * 2. **Al terminar**, con los tokens del cliente local de Riot (`lockfile`) se pide el historial
 *    (`match-history`) y el detalle de la partida (`match-details`), que trae cada kill con su
 *    `gameTime` (ms desde el inicio de la partida) y `roundTime` (ms desde el inicio de la ronda).
 *
 * Anclaje al reloj local: en el detalle, `gameTime − roundTime` es el inicio de cada ronda en tiempo
 * de partida (constante en todas las kills de una ronda: verificado en tres partidas reales). Por el
 * log se sabe cuándo acabó la ronda anterior, y la siguiente empieza tras la fase de compra. Cada
 * ronda da una estimación del instante real de `gameTime = 0`; se usa la mediana. Sin rondas que
 * anclar se cae a `gameStartMillis` (epoch del servidor).
 *
 * Las URL `pd`/`glz` no son API oficial (las usan Medal, tracker.gg…). Son peticiones HTTP con la
 * sesión del propio usuario y no tocan el proceso del juego. Si fallan, la partida sale sin clips.
 */
export const VALORANT_GAME = 'Valorant';

/** Plataforma que acepta el servidor (documentación comunitaria: «a value that currently works»). */
export const CLIENT_PLATFORM =
  'ew0KCSJwbGF0Zm9ybVR5cGUiOiAiUEMiLA0KCSJwbGF0Zm9ybU9TIjogIldpbmRvd3MiLA0KCSJwbGF0Zm9ybU9TVmVyc2lvbiI6ICIxMC4wLjE5MDQyLjEuMjU2LjY0Yml0IiwNCgkicGxhdGZvcm1DaGlwc2V0IjogIlVua25vd24iDQp9';

export function valorantLogPath(): string | null {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const programData = process.env.ProgramData ?? 'C:\\ProgramData';
  const candidatos = [
    join(local, 'VALORANT', 'Saved', 'Logs', 'ShooterGame.log'),
    join(programData, 'Riot Games', 'Logs', 'VALORANT', 'ShooterGame.log'),
    join(homedir(), 'Documents', 'Riot Games', 'VALORANT', 'Logs', 'ShooterGame.log'),
  ];
  return candidatos.find((p) => existsSync(p)) ?? null;
}

export function riotLockfilePath(): string {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  return join(local, 'Riot Games', 'Riot Client', 'Config', 'lockfile');
}

export type ValorantLogLine =
  | { type: 'ingame' }
  | { type: 'leftIngame' }
  | { type: 'roundEnded'; round: number }
  | { type: 'region'; region: string; shard: string }
  | { type: 'version'; version: string };

/** Líneas del `ShooterGame.log` que interesan (patrones del grabador de Medal). */
export function parseValorantLogLine(line: string): ValorantLogLine[] {
  const out: ValorantLogLine[] = [];
  if (line.includes('LogPlatformSessionManager: Loopstate changed from')) {
    if (/Loopstate changed from INGAME\b/.test(line)) out.push({ type: 'leftIngame' });
    else if (/to INGAME\b/.test(line)) out.push({ type: 'ingame' });
  }
  if (line.includes('AShooterGameState::OnRoundEnded')) {
    const m = /for round '(\d+)'/.exec(line);
    if (m) out.push({ type: 'roundEnded', round: Number(m[1]) });
  }
  const glz = /https:\/\/glz-([a-z0-9]+)-1\.([a-z0-9]+)\.a\.pvp\.net/i.exec(line);
  if (glz) out.push({ type: 'region', region: glz[1].toLowerCase(), shard: glz[2].toLowerCase() });
  const ver = /(release-\d+\.\d+-shipping-\d+-\d+)/.exec(line);
  if (ver) out.push({ type: 'version', version: ver[1] });
  return out;
}

export interface LockfileData {
  port: number;
  password: string;
}

/** `name:pid:port:password:protocol`. */
export function parseLockfile(text: string): LockfileData | null {
  const parts = text.trim().split(':');
  if (parts.length < 5) return null;
  const port = Number(parts[2]);
  if (!Number.isInteger(port) || port <= 0 || !parts[3]) return null;
  return { port, password: parts[3] };
}

// ---------------------------------------------------------------------------------------------
// match-details → eventos

interface VKill {
  gameTime: number;
  roundTime: number;
  round: number;
  killer?: string;
  victim?: string;
  assistants?: string[];
  finishingDamage?: { damageType?: string };
}
interface VRound {
  roundNum: number;
  winningTeam?: string;
  bombPlanter?: string;
  bombDefuser?: string;
  plantRoundTime?: number;
  defuseRoundTime?: number;
}
export interface ValorantMatchDetails {
  matchInfo?: { matchId?: string; gameStartMillis?: number; queueID?: string };
  players?: { subject: string; teamId: string }[];
  teams?: { teamId: string; won: boolean }[];
  roundResults?: VRound[];
  kills?: VKill[];
}

/** Fase de compra en ms (la de Spike Rush es más corta). Es la que usa Medal para anclar las rondas. */
export function buyPhaseMs(queueId: string | undefined): number {
  return queueId === 'spikerush' ? 20_000 : 30_000;
}

/**
 * Instante local de `gameTime = 0`. `roundEnds[n]` = cuándo se leyó en el log el final de la ronda
 * `n`; la ronda `n + 1` empieza `buyPhaseMs` después. Cada ronda con kills da una estimación; se
 * toma la mediana (una ronda mal anclada no tuerce el resultado).
 */
export function matchClockOrigin(
  details: ValorantMatchDetails,
  roundEnds: ReadonlyMap<number, number>,
): number | null {
  const buy = buyPhaseMs(details.matchInfo?.queueID);
  const inicioRonda = new Map<number, number>();
  for (const k of details.kills ?? []) {
    if (!inicioRonda.has(k.round)) inicioRonda.set(k.round, k.gameTime - k.roundTime);
  }
  const estimaciones: number[] = [];
  for (const [round, inicio] of inicioRonda) {
    const finAnterior = roundEnds.get(round - 1);
    if (finAnterior === undefined) continue;
    estimaciones.push(finAnterior + buy - inicio);
  }
  if (estimaciones.length > 0) {
    estimaciones.sort((a, b) => a - b);
    const mid = Math.floor(estimaciones.length / 2);
    return estimaciones.length % 2 ? estimaciones[mid] : (estimaciones[mid - 1] + estimaciones[mid]) / 2;
  }
  const start = details.matchInfo?.gameStartMillis;
  return typeof start === 'number' && Number.isFinite(start) ? start : null;
}

const MULTI: Record<number, string> = { 2: '2k', 3: '3k', 4: '4k' };

/**
 * Eventos del jugador `puuid` en una partida, en reloj local (`origin` = instante de `gameTime 0`).
 * Multi kills por ronda (solo se emite el mayor: un 3K no emite también 2K), Ace = las 5 kills a
 * rivales en una ronda, cuchillo = remate cuerpo a cuerpo, clutch = queda solo contra 2 o más y su
 * equipo gana la ronda, Spike plantada/desactivada, victoria (final de la última ronda), muerte y
 * asistencia. En modos sin rondas de verdad (todos contra todos) solo cuentan kill, muerte y
 * asistencia.
 */
export function valorantMatchEvents(
  details: ValorantMatchDetails,
  puuid: string,
  origin: number,
): GameEvent[] {
  const out: GameEvent[] = [];
  const at = (gameTime: number) => origin + gameTime;
  const push = (eventId: string, gameTime: number, fromGameTime?: number) => {
    const e: GameEvent = { game: VALORANT_GAME, eventId, at: at(gameTime) };
    if (fromGameTime !== undefined && fromGameTime < gameTime) e.from = at(fromGameTime);
    out.push(e);
  };

  const players = details.players ?? [];
  const team = new Map(players.map((p) => [p.subject, p.teamId]));
  const miEquipo = team.get(puuid);
  if (!miEquipo) return [];
  const kills = [...(details.kills ?? [])].sort((a, b) => a.gameTime - b.gameTime);
  const rounds = details.roundResults ?? [];
  // Todos contra todos: cada jugador es su propio equipo, sin compañeros ni rondas de verdad.
  const hayCompaneros = players.some((p) => p.subject !== puuid && team.get(p.subject) === miEquipo);
  const porRondas = rounds.length > 1 && hayCompaneros;

  for (const k of kills) {
    if (k.killer === puuid && k.victim !== puuid) {
      push('kill', k.gameTime);
      if (k.finishingDamage?.damageType === 'Melee') push('knifeKill', k.gameTime);
    }
    if (k.victim === puuid) push('death', k.gameTime);
    if (k.assistants?.includes(puuid)) push('assist', k.gameTime);
  }

  const inicioRonda = new Map<number, number>();
  for (const k of kills) if (!inicioRonda.has(k.round)) inicioRonda.set(k.round, k.gameTime - k.roundTime);

  if (porRondas) {
    const rivales = players.filter((p) => team.get(p.subject) !== miEquipo).map((p) => p.subject);
    const aliados = players.filter((p) => team.get(p.subject) === miEquipo).map((p) => p.subject);
    for (const r of rounds) {
      const enRonda = kills.filter((k) => k.round === r.roundNum);
      const mias = enRonda.filter(
        (k) => k.killer === puuid && k.victim !== undefined && team.get(k.victim) !== miEquipo,
      );
      if (mias.length >= rivales.length && rivales.length > 0) {
        push('ace', mias[mias.length - 1].gameTime, mias[0].gameTime);
      } else if (mias.length >= 2) {
        const id = MULTI[Math.min(mias.length, 4)];
        push(id, mias[mias.length - 1].gameTime, mias[0].gameTime);
      }

      // Clutch: tras una muerte, el jugador queda como único vivo de su equipo con ≥ 2 rivales vivos.
      const vivosAliados = new Set(aliados);
      const vivosRivales = new Set(rivales);
      let soloDesde: number | null = null;
      let rivalesAlQuedarSolo = 0;
      for (const k of enRonda) {
        if (k.victim) {
          vivosAliados.delete(k.victim);
          vivosRivales.delete(k.victim);
        }
        if (
          soloDesde === null &&
          vivosAliados.size === 1 &&
          vivosAliados.has(puuid) &&
          vivosRivales.size >= 2
        ) {
          soloDesde = k.gameTime;
          rivalesAlQuedarSolo = vivosRivales.size;
        }
      }
      if (soloDesde !== null && rivalesAlQuedarSolo >= 2 && r.winningTeam === miEquipo) {
        const ultima = enRonda.length ? enRonda[enRonda.length - 1].gameTime : soloDesde;
        const inicio = inicioRonda.get(r.roundNum);
        const defuse = r.defuseRoundTime && inicio !== undefined ? inicio + r.defuseRoundTime : 0;
        push('clutch', Math.max(ultima, defuse), soloDesde);
      }

      const inicio = inicioRonda.get(r.roundNum);
      if (inicio !== undefined) {
        if (r.bombPlanter === puuid && r.plantRoundTime) push('spikePlant', inicio + r.plantRoundTime);
        if (r.bombDefuser === puuid && r.defuseRoundTime) push('spikeDefuse', inicio + r.defuseRoundTime);
      }
    }
  }

  // Victoria: el remate de la última ronda (o de la partida, si no hay rondas).
  const gano = details.teams?.find((t) => t.teamId === miEquipo)?.won === true;
  if (gano && kills.length > 0) {
    const ultimaRonda = rounds.length ? Math.max(...rounds.map((r) => r.roundNum)) : kills[kills.length - 1].round;
    const r = rounds.find((x) => x.roundNum === ultimaRonda);
    const enUltima = kills.filter((k) => k.round === ultimaRonda);
    const fin = enUltima.length ? enUltima[enUltima.length - 1].gameTime : kills[kills.length - 1].gameTime;
    const inicio = inicioRonda.get(ultimaRonda);
    const defuse = r?.defuseRoundTime && inicio !== undefined ? inicio + r.defuseRoundTime : 0;
    const finRonda = Math.max(fin, defuse);
    push('victory', finRonda, finRonda - 10_000);
  }

  return out.sort((a, b) => a.at - b.at);
}

// ---------------------------------------------------------------------------------------------
// Detector

export interface ValorantDeps {
  logPath: () => string | null;
  readLockfile: () => string | null;
  http: HttpJson;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Versión del cliente cuando el log no la trae (valorant-api.com, como Medal). */
  fetchVersion: () => Promise<string | null>;
}

export const defaultValorantDeps: ValorantDeps = {
  logPath: valorantLogPath,
  readLockfile: () => {
    try {
      return readFileSync(riotLockfilePath(), 'utf8');
    } catch {
      return null;
    }
  },
  http: httpsJson,
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref?.()),
  fetchVersion: async () => {
    try {
      const j = (await httpsJson('https://valorant-api.com/v1/version')) as {
        data?: { riotClientVersion?: string };
      };
      return j.data?.riotClientVersion ?? null;
    } catch {
      return null;
    }
  },
};

/** Reintentos del detalle: Riot tarda en publicarlo (Medal espera 20 s entre intentos). */
export const DETAILS_RETRY_MS = 20_000;
export const DETAILS_MAX_TRIES = 15;

export class ValorantDetector extends EventEmitter implements GameEventDetector {
  readonly game = VALORANT_GAME;
  private tail: LogTail | null = null;
  private region: string | null = null;
  private shard: string | null = null;
  private version: string | null = null;
  private matchStart: number | null = null;
  private roundEnds = new Map<number, number>();
  private running = false;

  constructor(private readonly deps: ValorantDeps = defaultValorantDeps) {
    super();
  }

  start(): void {
    if (this.running) return;
    const path = this.deps.logPath();
    if (!path) return;
    this.running = true;
    // Primera pasada completa solo para región y versión (están al principio del log); los
    // cambios de estado de esa pasada son del pasado y no se toman.
    try {
      for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
        for (const p of parseValorantLogLine(line)) this.learn(p);
      }
    } catch {
      // sin log legible aún: lo aprenderá de las líneas nuevas
    }
    this.tail = new LogTail(path, (line) => this.onLine(line));
    this.tail.start(false);
  }

  stop(): void {
    this.running = false;
    this.tail?.stop();
    this.tail = null;
    if (this.matchStart !== null) this.emit('match-end', { game: this.game, at: this.deps.now() });
    this.matchStart = null;
    this.roundEnds = new Map();
  }

  private learn(p: ValorantLogLine): void {
    if (p.type === 'region') {
      this.region = p.region;
      this.shard = p.shard;
    } else if (p.type === 'version') {
      this.version = p.version;
    }
  }

  /** Una línea nueva del log. Público para los tests. */
  onLine(line: string): void {
    const now = this.deps.now();
    for (const p of parseValorantLogLine(line)) {
      this.learn(p);
      if (p.type === 'ingame' && this.matchStart === null) {
        this.matchStart = now;
        this.roundEnds = new Map();
        this.emit('match-start', { game: this.game, at: now });
      } else if (p.type === 'roundEnded' && this.matchStart !== null) {
        this.roundEnds.set(p.round, now);
      } else if (p.type === 'leftIngame' && this.matchStart !== null) {
        const start = this.matchStart;
        const roundEnds = this.roundEnds;
        this.matchStart = null;
        this.roundEnds = new Map();
        this.emit('match-end', { game: this.game, at: now });
        void this.resolveMatch(start, now, roundEnds).catch(() => this.emitEvents([]));
      }
    }
  }

  private emitEvents(events: GameEvent[]): void {
    this.emit('match-events', { game: this.game, events });
  }

  private async auth(): Promise<{ headers: Record<string, string>; puuid: string } | null> {
    const lock = parseLockfile(this.deps.readLockfile() ?? '');
    if (!lock) return null;
    const basic = Buffer.from(`riot:${lock.password}`).toString('base64');
    const tok = (await this.deps.http(`https://127.0.0.1:${lock.port}/entitlements/v1/token`, {
      Authorization: `Basic ${basic}`,
    })) as { accessToken?: string; token?: string; subject?: string };
    if (!tok.accessToken || !tok.token || !tok.subject) return null;
    const version = this.version ?? (await this.deps.fetchVersion());
    const headers: Record<string, string> = {
      Authorization: `Bearer ${tok.accessToken}`,
      'X-Riot-Entitlements-JWT': tok.token,
      'X-Riot-ClientPlatform': CLIENT_PLATFORM,
    };
    if (version) headers['X-Riot-ClientVersion'] = version;
    return { headers, puuid: tok.subject };
  }

  /**
   * Tras la partida: historial → id de la partida que cuadra con la ventana observada → detalle con
   * reintentos → eventos. Siempre termina emitiendo `match-events` (vacío si algo falla), para que el
   * manager pueda soltar la grabación de partida.
   */
  async resolveMatch(start: number, end: number, roundEnds: Map<number, number>): Promise<void> {
    const shard = this.shard ?? (this.region === 'latam' || this.region === 'br' ? 'na' : this.region);
    if (!shard) return this.emitEvents([]);
    for (let intento = 0; intento < DETAILS_MAX_TRIES; intento++) {
      if (intento > 0) await this.deps.sleep(DETAILS_RETRY_MS);
      try {
        // Los tokens caducan en una hora: se piden en cada intento (es una llamada local).
        const auth = await this.auth();
        if (!auth) continue;
        const base = `https://pd.${shard}.a.pvp.net`;
        const hist = (await this.deps.http(
          `${base}/match-history/v1/history/${auth.puuid}?startIndex=0&endIndex=3`,
          auth.headers,
        )) as { History?: { MatchID: string; GameStartTime: number }[] };
        // La partida cuyo inicio cae en la ventana observada (con holgura por carga y relojes).
        const match = (hist.History ?? []).find(
          (h) => h.GameStartTime >= start - 10 * 60_000 && h.GameStartTime <= end,
        );
        if (!match) continue;
        const details = (await this.deps.http(
          `${base}/match-details/v1/matches/${match.MatchID}`,
          auth.headers,
        )) as ValorantMatchDetails;
        const origin = matchClockOrigin(details, roundEnds);
        if (origin === null) return this.emitEvents([]);
        return this.emitEvents(valorantMatchEvents(details, auth.puuid, origin));
      } catch (err) {
        // 404 = todavía no publicada: se reintenta. Un 401/403 suele ser token caducado: también.
        const reintentable = [401, 403, 404, 429];
        if (err instanceof HttpError && err.status < 500 && !reintentable.includes(err.status)) {
          return this.emitEvents([]);
        }
      }
    }
    this.emitEvents([]);
  }
}
