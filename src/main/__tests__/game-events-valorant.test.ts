import { describe, expect, it } from 'vitest';
import {
  CLIENT_PLATFORM,
  ValorantDetector,
  buyPhaseMs,
  matchClockOrigin,
  parseLockfile,
  parseValorantLogLine,
  valorantMatchEvents,
  type ValorantDeps,
  type ValorantMatchDetails,
} from '../game-events/detectors/valorant';
import { HttpError } from '../game-events/http';
import type { GameEvent, MatchBoundary, MatchEvents } from '../game-events/types';
import competitivoJson from './fixtures/valorant-match-competitive.json';
import spikeRushJson from './fixtures/valorant-match-spikerush.json';

// Partidas REALES (respuestas de `match-details` publicadas en techchrism/valorant-api-docs, MIT),
// recortadas a los campos que se usan. Los hechos esperados se sacaron contándolos a mano en el JSON.
const competitivo = competitivoJson as ValorantMatchDetails;
const spikeRush = spikeRushJson as ValorantMatchDetails;
const P_COMP = '6f8a5ca7-b5d5-4317-b998-96a5b90a5b2b'; // Red, gana; 13 kills: 3 en r1, 2 en r2, r6 y r9
const P_SPIKE = 'd08fb26d-2c09-4f4f-bab6-1bd832498be0'; // Blue, gana; 4 kills en r3; planta r3, desactiva r1

const contar = (evs: GameEvent[], id: string) => evs.filter((e) => e.eventId === id).length;

describe('parseValorantLogLine', () => {
  it('reconoce inicio, fin de ronda, fin de partida, región y versión', () => {
    expect(
      parseValorantLogLine('[2026.10.13-21.03.11:123][ 42]LogPlatformSessionManager: Loopstate changed from PREGAME to INGAME'),
    ).toEqual([{ type: 'ingame' }]);
    expect(
      parseValorantLogLine('[2026.10.13-21.40.00:001][900]LogPlatformSessionManager: Loopstate changed from INGAME to MENUS'),
    ).toEqual([{ type: 'leftIngame' }]);
    expect(
      parseValorantLogLine("LogShooterGameState: Display: AShooterGameState::OnRoundEnded for round '4'"),
    ).toEqual([{ type: 'roundEnded', round: 4 }]);
    expect(
      parseValorantLogLine('LogPlatformCommon: Platform HTTP Query get: https://glz-latam-1.na.a.pvp.net/session/v1/sessions'),
    ).toEqual([{ type: 'region', region: 'latam', shard: 'na' }]);
    expect(parseValorantLogLine('LogShooter: Display: CI server version: release-09.08-shipping-15-2894416')).toEqual([
      { type: 'version', version: 'release-09.08-shipping-15-2894416' },
    ]);
    expect(parseValorantLogLine('LogPlatformSessionManager: Loopstate changed from MENUS to PREGAME')).toEqual([]);
    expect(parseValorantLogLine('cualquier otra cosa')).toEqual([]);
  });
});

describe('parseLockfile', () => {
  it('formato name:pid:port:password:protocol', () => {
    expect(parseLockfile('Riot Client:12345:54321:s3cr3t:https\n')).toEqual({ port: 54321, password: 's3cr3t' });
    expect(parseLockfile('')).toBeNull();
    expect(parseLockfile('a:b:noesnumero:x:https')).toBeNull();
  });
});

describe('matchClockOrigin', () => {
  // Inicio de cada ronda en tiempo de partida, tal como lo da el propio detalle.
  const inicios = new Map<number, number>();
  for (const k of competitivo.kills!) if (!inicios.has(k.round)) inicios.set(k.round, k.gameTime - k.roundTime);
  const ORIGEN = 1_800_000_000_000;
  const buy = buyPhaseMs('competitive');

  it('con los finales de ronda del log recupera el instante real del gameTime 0', () => {
    const roundEnds = new Map<number, number>();
    for (const [r, inicio] of inicios) if (r > 0) roundEnds.set(r - 1, ORIGEN + inicio - buy);
    expect(matchClockOrigin(competitivo, roundEnds)).toBe(ORIGEN);
  });

  it('una ronda mal anclada no tuerce el resultado (mediana)', () => {
    const roundEnds = new Map<number, number>();
    for (const [r, inicio] of inicios) if (r > 0) roundEnds.set(r - 1, ORIGEN + inicio - buy);
    roundEnds.set(3, roundEnds.get(3)! + 60_000);
    expect(matchClockOrigin(competitivo, roundEnds)).toBe(ORIGEN);
  });

  it('sin log cae a gameStartMillis', () => {
    expect(matchClockOrigin(competitivo, new Map())).toBe(competitivo.matchInfo!.gameStartMillis);
  });

  it('Spike Rush tiene la fase de compra corta', () => {
    expect(buyPhaseMs('spikerush')).toBe(20_000);
    expect(buyPhaseMs('competitive')).toBe(30_000);
  });
});

describe('valorantMatchEvents con partidas reales', () => {
  it('competitivo: kills, multi kills por ronda, muertes, asistencias, Spike y victoria', () => {
    const evs = valorantMatchEvents(competitivo, P_COMP, 0);
    expect(contar(evs, 'kill')).toBe(13);
    expect(contar(evs, 'death')).toBe(11);
    expect(contar(evs, 'assist')).toBe(2);
    expect(contar(evs, '3k')).toBe(1);
    expect(contar(evs, '2k')).toBe(3); // r2, r6, r9 — la r1 cuenta como 3K, no también como 2K
    expect(contar(evs, '4k')).toBe(0);
    expect(contar(evs, 'ace')).toBe(0);
    expect(contar(evs, 'knifeKill')).toBe(0);
    expect(contar(evs, 'spikePlant')).toBe(1);
    expect(contar(evs, 'victory')).toBe(1);
  });

  it('el 3K cubre desde su primera kill hasta la tercera', () => {
    const evs = valorantMatchEvents(competitivo, P_COMP, 0);
    const tres = evs.find((e) => e.eventId === '3k')!;
    const kills = competitivo.kills!.filter((k) => k.killer === P_COMP && k.round === 1).map((k) => k.gameTime).sort((a, b) => a - b);
    expect(tres.from).toBe(kills[0]);
    expect(tres.at).toBe(kills[2]);
  });

  it('el anclaje se suma tal cual', () => {
    const base = valorantMatchEvents(competitivo, P_COMP, 0);
    const movida = valorantMatchEvents(competitivo, P_COMP, 5000);
    expect(movida.map((e) => e.at)).toEqual(base.map((e) => e.at + 5000));
  });

  it('Spike Rush: 4K, Spike plantada y desactivada, victoria', () => {
    const evs = valorantMatchEvents(spikeRush, P_SPIKE, 0);
    expect(contar(evs, 'kill')).toBe(8);
    expect(contar(evs, '4k')).toBe(1);
    expect(contar(evs, '2k')).toBe(1);
    expect(contar(evs, 'spikePlant')).toBe(1);
    expect(contar(evs, 'spikeDefuse')).toBe(1);
    expect(contar(evs, 'victory')).toBe(1);
    // La desactivación ocurre dentro de su ronda: inicio de ronda + defuseRoundTime.
    const r1 = spikeRush.roundResults!.find((r) => r.roundNum === 1)!;
    const k1 = spikeRush.kills!.find((k) => k.round === 1)!;
    expect(evs.find((e) => e.eventId === 'spikeDefuse')!.at).toBe(k1.gameTime - k1.roundTime + r1.defuseRoundTime!);
  });

  it('el perdedor no tiene victoria', () => {
    const perdedor = competitivo.players!.find((p) => p.teamId === 'Blue')!.subject;
    expect(contar(valorantMatchEvents(competitivo, perdedor, 0), 'victory')).toBe(0);
  });

  it('un jugador que no está en la partida no tiene eventos', () => {
    expect(valorantMatchEvents(competitivo, 'no-existe', 0)).toEqual([]);
  });

  it('salen ordenados por instante', () => {
    const evs = valorantMatchEvents(competitivo, P_COMP, 0);
    expect(evs.map((e) => e.at)).toEqual([...evs.map((e) => e.at)].sort((a, b) => a - b));
  });
});

describe('valorantMatchEvents: casos sintéticos (ace, cuchillo, clutch)', () => {
  const yo = 'yo';
  const aliados = ['a1', 'a2', 'a3', 'a4'];
  const rivales = ['r1', 'r2', 'r3', 'r4', 'r5'];
  const players = [
    { subject: yo, teamId: 'Blue' },
    ...aliados.map((s) => ({ subject: s, teamId: 'Blue' })),
    ...rivales.map((s) => ({ subject: s, teamId: 'Red' })),
  ];
  const kill = (round: number, t: number, killer: string, victim: string, tipo = 'Weapon') => ({
    gameTime: 100_000 * (round + 1) + t,
    roundTime: 30_000 + t,
    round,
    killer,
    victim,
    finishingDamage: { damageType: tipo },
  });

  it('5 kills a los 5 rivales en una ronda es Ace (no 4K) y el cuchillo cuenta aparte', () => {
    const details: ValorantMatchDetails = {
      players,
      teams: [{ teamId: 'Blue', won: false }, { teamId: 'Red', won: true }],
      roundResults: [{ roundNum: 0, winningTeam: 'Blue' }, { roundNum: 1, winningTeam: 'Red' }],
      kills: [
        ...rivales.map((r, i) => kill(0, i * 3000, yo, r, i === 4 ? 'Melee' : 'Weapon')),
        kill(1, 1000, 'r1', yo),
      ],
    };
    const evs = valorantMatchEvents(details, yo, 0);
    expect(contar(evs, 'ace')).toBe(1);
    expect(contar(evs, '4k')).toBe(0);
    expect(contar(evs, 'knifeKill')).toBe(1);
    const ace = evs.find((e) => e.eventId === 'ace')!;
    expect(ace.from).toBe(100_000);
    expect(ace.at).toBe(100_000 + 12_000);
  });

  it('clutch: queda solo contra 3 y su equipo gana la ronda', () => {
    const details: ValorantMatchDetails = {
      players,
      teams: [{ teamId: 'Blue', won: true }, { teamId: 'Red', won: false }],
      roundResults: [{ roundNum: 0, winningTeam: 'Blue' }, { roundNum: 1, winningTeam: 'Red' }],
      kills: [
        kill(0, 0, 'r1', 'a1'),
        kill(0, 1000, 'r1', 'a2'),
        kill(0, 2000, yo, 'r1'),
        kill(0, 3000, 'r2', 'a3'),
        kill(0, 4000, 'r2', 'a4'), // solo contra r2, r3, r4, r5 (4 vivos)
        kill(0, 5000, yo, 'r2'),
        kill(0, 6000, yo, 'r3'),
        kill(0, 7000, yo, 'r4'),
        kill(0, 8000, yo, 'r5'),
        kill(1, 0, 'r1', yo),
      ],
    };
    const evs = valorantMatchEvents(details, yo, 0);
    const clutch = evs.filter((e) => e.eventId === 'clutch');
    expect(clutch).toHaveLength(1);
    expect(clutch[0].from).toBe(100_000 + 4000);
    expect(clutch[0].at).toBe(100_000 + 8000);
  });

  it('no es clutch si su equipo pierde la ronda o queda solo contra 1', () => {
    const base = {
      players,
      teams: [{ teamId: 'Blue', won: false }, { teamId: 'Red', won: true }],
    };
    const pierde: ValorantMatchDetails = {
      ...base,
      roundResults: [{ roundNum: 0, winningTeam: 'Red' }, { roundNum: 1, winningTeam: 'Red' }],
      kills: [...aliados.map((a, i) => kill(0, i * 1000, 'r1', a)), kill(0, 9000, 'r1', yo), kill(1, 0, 'r1', yo)],
    };
    expect(contar(valorantMatchEvents(pierde, yo, 0), 'clutch')).toBe(0);
    const contraUno: ValorantMatchDetails = {
      ...base,
      roundResults: [{ roundNum: 0, winningTeam: 'Blue' }, { roundNum: 1, winningTeam: 'Red' }],
      kills: [
        ...rivales.slice(0, 4).map((r, i) => kill(0, i * 1000, yo, r)),
        ...aliados.map((a, i) => kill(0, 5000 + i * 1000, 'r5', a)),
        kill(0, 9500, yo, 'r5'),
        kill(1, 0, 'r1', yo),
      ],
    };
    expect(contar(valorantMatchEvents(contraUno, yo, 0), 'clutch')).toBe(0);
  });

  it('todos contra todos: sin multi kills ni victoria por rondas', () => {
    const solos = [yo, 'b', 'c'].map((s) => ({ subject: s, teamId: s }));
    const details: ValorantMatchDetails = {
      players: solos,
      teams: [],
      roundResults: [{ roundNum: 0 }],
      kills: [kill(0, 0, yo, 'b'), kill(0, 500, yo, 'c'), kill(0, 900, yo, 'b')],
    };
    const evs = valorantMatchEvents(details, yo, 0);
    expect(evs.map((e) => e.eventId)).toEqual(['kill', 'kill', 'kill']);
  });
});

describe('ValorantDetector', () => {
  const ORIGEN_LOCAL = 1_900_000_000_000;

  function montar(http: ValorantDeps['http']) {
    let ahora = ORIGEN_LOCAL;
    const sleeps: number[] = [];
    const deps: ValorantDeps = {
      logPath: () => null,
      readLockfile: () => 'Riot Client:1:5555:clave:https',
      http,
      now: () => ahora,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchVersion: async () => 'release-09.08-shipping-15-2894416',
    };
    const d = new ValorantDetector(deps);
    const starts: MatchBoundary[] = [];
    const ends: MatchBoundary[] = [];
    const lotes: MatchEvents[] = [];
    d.on('match-start', (m: MatchBoundary) => starts.push(m));
    d.on('match-end', (m: MatchBoundary) => ends.push(m));
    d.on('match-events', (m: MatchEvents) => lotes.push(m));
    return { d, starts, ends, lotes, sleeps, avanzar: (ms: number) => (ahora += ms) };
  }

  const apiCon = (details: ValorantMatchDetails, fallosDetalle = 0) => {
    const llamadas: { url: string; headers?: Record<string, string> }[] = [];
    let fallos = fallosDetalle;
    const http: ValorantDeps['http'] = async (url, headers) => {
      llamadas.push({ url, headers });
      if (url.startsWith('https://127.0.0.1:5555/entitlements/v1/token')) {
        return { accessToken: 'acc', token: 'ent', subject: P_SPIKE, entitlements: [], issuer: 'x' };
      }
      if (url.includes('/match-history/v1/history/')) {
        return { History: [{ MatchID: 'm-1', GameStartTime: ORIGEN_LOCAL + 1000, QueueID: 'spikerush' }] };
      }
      if (url.includes('/match-details/v1/matches/m-1')) {
        if (fallos-- > 0) throw new HttpError(404, url);
        return details;
      }
      throw new Error(`url inesperada ${url}`);
    };
    return { http, llamadas };
  };

  it('del log a los eventos: inicio, rondas, fin, y el detalle pedido con las cabeceras correctas', async () => {
    const { http, llamadas } = apiCon(spikeRush);
    const t = montar(http);
    t.d.onLine('LogPlatformCommon: https://glz-latam-1.na.a.pvp.net/x');
    t.d.onLine('LogPlatformSessionManager: Loopstate changed from PREGAME to INGAME');
    t.avanzar(60_000);
    t.d.onLine("AShooterGameState::OnRoundEnded for round '0'");
    t.avanzar(600_000);
    t.d.onLine('LogPlatformSessionManager: Loopstate changed from INGAME to MENUS');
    expect(t.starts).toEqual([{ game: 'Valorant', at: ORIGEN_LOCAL }]);
    expect(t.ends).toEqual([{ game: 'Valorant', at: ORIGEN_LOCAL + 660_000 }]);

    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(t.lotes).toHaveLength(1);
    expect(contar(t.lotes[0].events, '4k')).toBe(1);

    const detalle = llamadas.find((l) => l.url.includes('match-details'))!;
    expect(detalle.url).toBe('https://pd.na.a.pvp.net/match-details/v1/matches/m-1');
    expect(detalle.headers).toMatchObject({
      Authorization: 'Bearer acc',
      'X-Riot-Entitlements-JWT': 'ent',
      'X-Riot-ClientPlatform': CLIENT_PLATFORM,
      'X-Riot-ClientVersion': 'release-09.08-shipping-15-2894416',
    });
    const token = llamadas.find((l) => l.url.includes('entitlements'))!;
    expect(token.headers?.Authorization).toBe(`Basic ${Buffer.from('riot:clave').toString('base64')}`);
  });

  it('reintenta mientras Riot no publica el detalle (404)', async () => {
    const { http } = apiCon(spikeRush, 2);
    const t = montar(http);
    await t.d.resolveMatch(ORIGEN_LOCAL, ORIGEN_LOCAL + 600_000, new Map());
    // Sin región no hay shard: no pide nada.
    expect(t.lotes).toEqual([{ game: 'Valorant', events: [] }]);

    t.d.onLine('https://glz-na-1.na.a.pvp.net/');
    await t.d.resolveMatch(ORIGEN_LOCAL, ORIGEN_LOCAL + 600_000, new Map());
    expect(t.sleeps).toHaveLength(2);
    expect(t.lotes[1].events.length).toBeGreaterThan(0);
  });

  it('una partida que no cuadra con la ventana observada no se usa', async () => {
    const { http } = apiCon(spikeRush);
    const t = montar(http);
    t.d.onLine('https://glz-na-1.na.a.pvp.net/');
    await t.d.resolveMatch(ORIGEN_LOCAL + 3_600_000, ORIGEN_LOCAL + 4_000_000, new Map());
    expect(t.lotes.at(-1)).toEqual({ game: 'Valorant', events: [] });
  });

  it('un error definitivo termina sin eventos y sin reintentar de más', async () => {
    const t = montar(async (url) => {
      if (url.includes('entitlements')) return { accessToken: 'a', token: 'b', subject: P_SPIKE };
      throw new HttpError(400, url);
    });
    t.d.onLine('https://glz-na-1.na.a.pvp.net/');
    await t.d.resolveMatch(0, 1, new Map());
    expect(t.lotes).toEqual([{ game: 'Valorant', events: [] }]);
    expect(t.sleeps).toEqual([]);
  });

  it('parar a mitad de partida cierra la partida', () => {
    const t = montar(apiCon(spikeRush).http);
    t.d.onLine('LogPlatformSessionManager: Loopstate changed from PREGAME to INGAME');
    t.d.stop();
    expect(t.ends).toHaveLength(1);
  });
});
