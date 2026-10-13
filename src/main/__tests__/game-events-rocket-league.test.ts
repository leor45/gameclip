import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JsonStreamSplitter,
  RL_DEDUPE_MS,
  RocketLeagueDetector,
  RocketLeagueMatch,
  defaultRocketLeagueDeps,
  parseRlMessage,
  statfeedEventId,
  type RlMessage,
} from '../game-events/detectors/rocket-league';
import {
  RL_SECTION,
  enableRocketLeagueApi,
  enableStatsApiText,
  readStatsSection,
  rocketLeagueApiStatus,
} from '../game-events/rocket-league-config';
import type { GameEvent } from '../game-events/types';

// `DefaultStatsAPI.ini` tal cual viene en la instalación del owner (E:\EpicGames\rocketleague, oct-2026).
const DEFAULT_INI = [
  '[TAGame.MatchStatsExporter_TA]',
  '',
  '; Port the client will listen for tcp connections on (must be different than WebPort, set to 0 to disable)',
  'Port=49123',
  '',
  '; Port the client will listen for web connections on (must be different than Port, set to 0 to disable)',
  'WebPort=49124',
  '',
  '; How many times per second the game sends the update state (capped at 120, 0 disables this feature)',
  'PacketSendRate=0',
].join('\r\n');

const YO = { Name: 'leor35', Shortcut: 3, TeamNum: 0 };
const RIVAL = { Name: 'Bot Rival', Shortcut: 5, TeamNum: 1 };
const COMPA = { Name: 'Bot Compa', Shortcut: 4, TeamNum: 0 };

const msg = (event: string, data: Record<string, unknown>): RlMessage => ({ event, data });
const update = (target: object, bReplay = false, guid = 'G1') =>
  msg('UpdateState', { MatchGuid: guid, Game: { bHasTarget: true, bReplay, Target: target } });

describe('JsonStreamSplitter', () => {
  it('separa objetos pegados y recompone uno partido entre paquetes', () => {
    const s = new JsonStreamSplitter();
    expect(s.push('{"Event":"A","Data":{}}{"Event":"B",')).toEqual([{ Event: 'A', Data: {} }]);
    expect(s.push('"Data":{"x":1}}')).toEqual([{ Event: 'B', Data: { x: 1 } }]);
  });

  it('las llaves dentro de cadenas (con comillas escapadas) no cuentan', () => {
    const s = new JsonStreamSplitter();
    const obj = { Event: 'StatfeedEvent', Data: '{"Name":"a}\\"{b"}' };
    expect(s.push(JSON.stringify(obj) + '\r\n')).toEqual([obj]);
  });

  it('descarta un objeto corrupto y sigue con el siguiente', () => {
    const s = new JsonStreamSplitter();
    expect(s.push('{"Event":nope}{"Event":"ok","Data":{}}')).toEqual([{ Event: 'ok', Data: {} }]);
  });
});

describe('parseRlMessage', () => {
  it('acepta Data como objeto o como texto JSON', () => {
    expect(parseRlMessage({ Event: 'GoalScored', Data: { a: 1 } })).toEqual({ event: 'GoalScored', data: { a: 1 } });
    expect(parseRlMessage({ Event: 'GoalScored', Data: '{"a":1}' })).toEqual({ event: 'GoalScored', data: { a: 1 } });
    expect(parseRlMessage({ Event: 'X', Data: 'no es json' })).toBeNull();
    expect(parseRlMessage('basura')).toBeNull();
  });
});

describe('statfeedEventId', () => {
  it('mapea los stats conocidos e ignora Goal y Assist (vienen por GoalScored)', () => {
    expect(statfeedEventId('EpicSave')).toBe('epicSave');
    expect(statfeedEventId('Demolish')).toBe('demolish');
    expect(statfeedEventId('AerialGoal')).toBe('aerialGoal');
    expect(statfeedEventId('HatTrick')).toBe('hatTrick');
    expect(statfeedEventId('Goal')).toBeNull();
    expect(statfeedEventId('Assist')).toBeNull();
    expect(statfeedEventId('Shot')).toBeNull();
  });

  it('un tipo de gol desconocido sigue siendo un gol', () => {
    expect(statfeedEventId('SwishGoal')).toBe('goal');
  });
});

describe('RocketLeagueMatch', () => {
  /** Partida en la que la cámara sigue casi siempre al jugador. */
  function partida() {
    const m = new RocketLeagueMatch();
    for (let i = 0; i < 20; i++) m.handle(update(YO), 0);
    m.handle(update(RIVAL), 0); // un instante mirando a otro (demolido)
    for (let i = 0; i < 30; i++) m.handle(update(RIVAL, true), 0); // la repetición del gol no vota
    return m;
  }

  it('el jugador es el coche que más sigue la cámara fuera de las repeticiones', () => {
    const m = partida();
    expect(m.handle(msg('GoalScored', { MatchGuid: 'G1', Scorer: YO }), 1000)).toEqual(['goal']);
    expect(m.handle(msg('GoalScored', { MatchGuid: 'G1', Scorer: RIVAL }), 9000)).toEqual([]);
  });

  it('asistencia propia en el gol de un compañero', () => {
    const m = partida();
    expect(m.handle(msg('GoalScored', { MatchGuid: 'G1', Scorer: COMPA, Assister: YO }), 1000)).toEqual(['assist']);
  });

  it('statfeed del jugador, y no el de otros', () => {
    const m = partida();
    expect(m.handle(msg('StatfeedEvent', { MatchGuid: 'G1', EventName: 'EpicSave', Type: 'Parada épica', MainTarget: YO }), 1000)).toEqual(['epicSave']);
    expect(
      m.handle(msg('StatfeedEvent', { MatchGuid: 'G1', EventName: 'Demolish', MainTarget: RIVAL, SecondaryTarget: YO }), 2000),
    ).toEqual([]);
  });

  it('un statfeed repetido en menos de un segundo es un duplicado', () => {
    const m = partida();
    const ev = msg('StatfeedEvent', { MatchGuid: 'G1', EventName: 'Demolish', MainTarget: YO });
    expect(m.handle(ev, 1000)).toEqual(['demolish']);
    expect(m.handle(ev, 1000 + RL_DEDUPE_MS - 1)).toEqual([]);
    expect(m.handle(ev, 1000 + RL_DEDUPE_MS * 3)).toEqual(['demolish']);
  });

  it('victoria si gana el equipo del jugador', () => {
    expect(partida().handle(msg('MatchEnded', { MatchGuid: 'G1', WinnerTeamNum: 0 }), 1)).toEqual(['victory']);
    expect(partida().handle(msg('MatchEnded', { MatchGuid: 'G1', WinnerTeamNum: 1 }), 1)).toEqual([]);
  });

  it('sin saber quién es el jugador no hay eventos', () => {
    const m = new RocketLeagueMatch();
    expect(m.handle(msg('GoalScored', { MatchGuid: 'G1', Scorer: YO }), 0)).toEqual([]);
  });

  it('una partida nueva (otro MatchGuid) vuelve a votar', () => {
    const m = partida();
    for (let i = 0; i < 5; i++) m.handle(update(RIVAL, false, 'G2'), 0);
    expect(m.handle(msg('GoalScored', { MatchGuid: 'G2', Scorer: YO }), 0)).toEqual([]);
    expect(m.handle(msg('GoalScored', { MatchGuid: 'G2', Scorer: RIVAL }), 0)).toEqual(['goal']);
  });
});

describe('configuración de la Stats API', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('lee el .ini real de la instalación: apagada', () => {
    expect(readStatsSection(DEFAULT_INI)).toEqual({ port: 49123, packetSendRate: 0 });
  });

  it('activar crea el .ini del usuario con la sección', () => {
    const t = enableStatsApiText(null);
    expect(t).toBe(`[${RL_SECTION}]\r\nPacketSendRate=10\r\n`);
    expect(readStatsSection(t).packetSendRate).toBe(10);
  });

  it('activar respeta lo que ya hubiera: otras secciones, Port y saltos de línea', () => {
    const previo = '[Otra]\nX=1\n\n[TAGame.MatchStatsExporter_TA]\nPort=50000\nPacketSendRate=0\n';
    const t = enableStatsApiText(previo);
    expect(t).toBe('[Otra]\nX=1\n\n[TAGame.MatchStatsExporter_TA]\nPort=50000\nPacketSendRate=10\n');
    expect(enableStatsApiText('[Otra]\r\nX=1\r\n')).toBe(`[Otra]\r\nX=1\r\n\r\n[${RL_SECTION}]\r\nPacketSendRate=10\r\n`);
    expect(enableStatsApiText('[TAGame.MatchStatsExporter_TA]\nPort=49123\n[Otra]\nY=2')).toBe(
      '[TAGame.MatchStatsExporter_TA]\nPacketSendRate=10\nPort=49123\n[Otra]\nY=2',
    );
  });

  it('estado: el .ini del usuario manda sobre el de la instalación', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gameclip-rl-'));
    dir = tmp;
    const def = join(tmp, 'DefaultStatsAPI.ini');
    const user = join(tmp, 'Docs', 'TAStatsAPI.ini');
    writeFileSync(def, DEFAULT_INI);
    expect(rocketLeagueApiStatus(user, def)).toEqual({ enabled: false, port: 49123, configPath: user });
    enableRocketLeagueApi(user);
    expect(readFileSync(user, 'utf8')).toContain('PacketSendRate=10');
    expect(rocketLeagueApiStatus(user, def)).toEqual({ enabled: true, port: 49123, configPath: user });
    expect(rocketLeagueApiStatus(user, null).enabled).toBe(true);
  });
});

describe('RocketLeagueDetector contra un socket TCP real', () => {
  let server: Server | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  it('recibe mensajes partidos y pegados, con Data en texto, y emite los eventos del jugador', async () => {
    let cliente: Socket | null = null;
    server = createServer((s) => {
      cliente = s;
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;

    const d = new RocketLeagueDetector({ ...defaultRocketLeagueDeps(() => port), now: () => 42 });
    const eventos: GameEvent[] = [];
    d.on('event', (e: GameEvent) => eventos.push(e));
    d.start();
    for (let i = 0; i < 50 && !cliente; i++) await new Promise((r) => setTimeout(r, 20));
    expect(cliente).not.toBeNull();

    const wire = (event: string, data: object) => JSON.stringify({ Event: event, Data: JSON.stringify(data) });
    const flujo =
      Array.from({ length: 5 }, () => wire('UpdateState', { MatchGuid: 'G', Game: { bHasTarget: true, bReplay: false, Target: YO } })).join('') +
      wire('GoalScored', { MatchGuid: 'G', Scorer: YO }) +
      wire('StatfeedEvent', { MatchGuid: 'G', EventName: 'EpicSave', MainTarget: YO });
    const corte = Math.floor(flujo.length / 2);
    cliente!.write(flujo.slice(0, corte));
    await new Promise((r) => setTimeout(r, 30));
    cliente!.write(flujo.slice(corte));
    for (let i = 0; i < 50 && eventos.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    d.stop();

    expect(eventos).toEqual([
      { game: 'Rocket League', eventId: 'goal', at: 42 },
      { game: 'Rocket League', eventId: 'epicSave', at: 42 },
    ]);
  });

  it('con el juego sin API (conexión rechazada) no lanza y se puede parar', async () => {
    const d = new RocketLeagueDetector(defaultRocketLeagueDeps(() => 1));
    d.start();
    await new Promise((r) => setTimeout(r, 100));
    d.stop();
  });
});
