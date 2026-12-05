import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FORTNITE_CHAIN_GAP_MS,
  FortniteDetector,
  epicIdFromLog,
  fortniteEvents,
  type FortniteDeps,
  type HelperResult,
} from '../game-events/detectors/fortnite';
import { parseReplayHeader } from '../game-events/detectors/fortnite-replay-header';
import type { GameEvent, MatchBoundary, MatchEvents } from '../game-events/types';
import soloJson from './fixtures/fortnite-helper-solo.json';
import victoriaJson from './fixtures/fortnite-helper-victoria.json';

// Salidas REALES de gc-fortnite-replay sobre repeticiones del PC del owner (sept. 2026), con los ids
// de los demás jugadores anonimizados. La cabecera binaria es el primer KB de una repetición real.
const solo = soloJson as HelperResult;
const victoria = victoriaJson as HelperResult;
const cabecera = readFileSync(join(__dirname, 'fixtures', 'fortnite-replay-header.bin'));

const contar = (evs: GameEvent[], id: string) => evs.filter((e) => e.eventId === id).length;

describe('parseReplayHeader (repetición real, formato v7)', () => {
  it('lee duración, nombre y estado', () => {
    const h = parseReplayHeader(cabecera)!;
    expect(h.fileVersion).toBe(7);
    expect(h.lengthMs).toBe(815_057);
    expect(h.friendlyName.trim()).toBe('Repetición sin guardar');
    expect(h.isLive).toBe(false);
  });

  it('una partida en curso tiene isLive', () => {
    const viva = Buffer.from(cabecera);
    viva.writeUInt32LE(1, 564); // justo detrás del FString del nombre
    expect(parseReplayHeader(viva)!.isLive).toBe(true);
  });

  it('lo que no es una repetición, o una cabecera a medias, es null', () => {
    expect(parseReplayHeader(Buffer.from('no soy un replay de verdad, solo texto'))).toBeNull();
    expect(parseReplayHeader(cabecera.subarray(0, 100))).toBeNull();
    expect(parseReplayHeader(Buffer.alloc(0))).toBeNull();
  });
});

describe('epicIdFromLog', () => {
  it('saca el id de la línea de comandos o del login', () => {
    expect(epicIdFromLog('... -epicenv=Prod -named_pipe=4FCCCB9E330D451B9E23F107A8E249E5\\Fortnite -fromfl=x')).toBe(
      '4fcccb9e330d451b9e23f107a8e249e5',
    );
    expect(
      epicIdFromLog('[MCP] Login status changed for account [MCP:1 (0123456789abcdef0123456789abcdef)]: NotLoggedIn => LoggedIn.'),
    ).toBe('0123456789abcdef0123456789abcdef');
    expect(epicIdFromLog('nada')).toBeNull();
  });
});

describe('fortniteEvents con partidas reales', () => {
  it('victoria en escuadrón: una eliminación por víctima, victoria y ninguna muerte', () => {
    const evs = fortniteEvents(victoria);
    const victimas = new Set(victoria.eliminations!.filter((e) => e.mine && !e.victim).map((e) => e.victimId));
    expect(contar(evs, 'elimination')).toBe(victimas.size);
    expect(contar(evs, 'victoryRoyale')).toBe(1);
    expect(contar(evs, 'eliminated')).toBe(0);
    const v = evs.find((e) => e.eventId === 'victoryRoyale')!;
    expect(v.at).toBeGreaterThan(victoria.replayStart!);
    expect(v.at).toBeLessThanOrEqual(victoria.replayStart! + victoria.lengthMs!);
  });

  it('solo: segundo puesto, sin victoria, con la eliminación final', () => {
    const evs = fortniteEvents(solo);
    expect(contar(evs, 'victoryRoyale')).toBe(0);
    expect(contar(evs, 'eliminated')).toBe(1);
    expect(contar(evs, 'elimination')).toBe(8);
  });

  it('las rachas salen de eliminaciones a menos de la ventana', () => {
    const evs = fortniteEvents(victoria);
    const momentos = evs.filter((e) => e.eventId === 'elimination').map((e) => e.at);
    for (const r of evs.filter((e) => e.eventId === 'doubleKill' || e.eventId === 'multiKill')) {
      const dentro = momentos.filter((m) => m >= r.from! && m <= r.at);
      expect(dentro.length).toBe(r.eventId === 'doubleKill' ? 2 : dentro.length);
      expect(dentro.length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < dentro.length; i++) expect(dentro[i] - dentro[i - 1]).toBeLessThanOrEqual(FORTNITE_CHAIN_GAP_MS);
    }
  });

  it('casos sintéticos: racha de 2, de 3, y derribo + remate de la misma víctima cuenta una vez', () => {
    const r: HelperResult = {
      ok: true,
      ownerFound: true,
      replayStart: 1_000_000,
      placement: 5,
      eliminations: [
        { ms: 10_000, knocked: true, mine: true, victim: false, victimId: 'a' },
        { ms: 12_000, knocked: false, mine: true, victim: false, victimId: 'a' },
        { ms: 15_000, knocked: false, mine: true, victim: false, victimId: 'b' },
        { ms: 60_000, knocked: false, mine: true, victim: false, victimId: 'c' },
        { ms: 65_000, knocked: false, mine: true, victim: false, victimId: 'd' },
        { ms: 70_000, knocked: false, mine: true, victim: false, victimId: 'e' },
        { ms: 90_000, knocked: true, mine: false, victim: true },
        { ms: 95_000, knocked: false, mine: false, victim: true },
      ],
    };
    const evs = fortniteEvents(r);
    expect(contar(evs, 'elimination')).toBe(5);
    expect(evs.find((e) => e.eventId === 'doubleKill')).toEqual({ game: 'Fortnite', eventId: 'doubleKill', at: 1_015_000, from: 1_010_000 });
    expect(evs.find((e) => e.eventId === 'multiKill')).toEqual({ game: 'Fortnite', eventId: 'multiKill', at: 1_070_000, from: 1_060_000 });
    expect(evs.filter((e) => e.eventId === 'eliminated').map((e) => e.at)).toEqual([1_095_000]);
  });

  it('sin jugador identificado, sin hora de inicio o con error, nada', () => {
    expect(fortniteEvents({ ...victoria, ownerFound: false })).toEqual([]);
    expect(fortniteEvents({ ...victoria, replayStart: undefined })).toEqual([]);
    expect(fortniteEvents({ ok: false, error: 'x' })).toEqual([]);
  });
});

describe('FortniteDetector', () => {
  function montar(over: Partial<FortniteDeps> = {}) {
    let ahora = 10_000_000;
    const replays: { file: string; mtimeMs: number; live: boolean }[] = [];
    const llamadas: { replay: string; epicId: string | null }[] = [];
    const deps: FortniteDeps = {
      demosDir: () => 'demos',
      logPath: () => 'log',
      helperPath: () => 'helper.exe',
      runHelper: async (_h, replay, epicId) => {
        llamadas.push({ replay, epicId });
        return victoria;
      },
      listReplays: () => replays.map(({ file, mtimeMs }) => ({ file, mtimeMs })),
      readHeader: (file) => {
        const r = replays.find((x) => x.file === file);
        return r ? { fileVersion: 7, lengthMs: 0, friendlyName: '', isLive: r.live } : null;
      },
      readLog: () => '-named_pipe=4fcccb9e330d451b9e23f107a8e249e5\\Fortnite',
      now: () => ahora,
      ...over,
    };
    const d = new FortniteDetector(deps);
    const starts: MatchBoundary[] = [];
    const ends: MatchBoundary[] = [];
    const lotes: MatchEvents[] = [];
    d.on('match-start', (m: MatchBoundary) => starts.push(m));
    d.on('match-end', (m: MatchBoundary) => ends.push(m));
    d.on('match-events', (m: MatchEvents) => lotes.push(m));
    (d as unknown as { startedAt: number }).startedAt = ahora;
    return { d, replays, llamadas, starts, ends, lotes, avanzar: (ms: number) => (ahora += ms) };
  }

  it('repetición en vivo → inicio; completa → fin y eventos del helper con el id de Epic', async () => {
    const t = montar();
    t.replays.push({ file: 'vieja.replay', mtimeMs: 1, live: false });
    t.d.poll();
    expect(t.starts).toEqual([]);

    t.avanzar(5000);
    t.replays.push({ file: 'nueva.replay', mtimeMs: 10_005_000, live: true });
    t.d.poll();
    expect(t.starts).toEqual([{ game: 'Fortnite', at: 10_005_000 }]);
    t.d.poll(); // sigue en vivo: nada
    expect(t.ends).toEqual([]);

    t.avanzar(600_000);
    t.replays[1].live = false;
    t.d.poll();
    expect(t.ends).toEqual([{ game: 'Fortnite', at: 10_605_000 }]);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.llamadas).toEqual([{ replay: 'nueva.replay', epicId: '4fcccb9e330d451b9e23f107a8e249e5' }]);
    expect(t.lotes).toHaveLength(1);
    expect(contar(t.lotes[0].events, 'victoryRoyale')).toBe(1);

    // La misma repetición no vuelve a contar como partida nueva.
    t.d.poll();
    expect(t.starts).toHaveLength(1);
  });

  it('una repetición anterior al arranque que no está en vivo se ignora', () => {
    const t = montar();
    t.replays.push({ file: 'antigua.replay', mtimeMs: 10_000_000, live: false });
    t.d.poll();
    expect(t.starts).toEqual([]);
  });

  it('cerrar el juego a mitad de partida la da por terminada sin eventos', () => {
    const t = montar();
    t.replays.push({ file: 'nueva.replay', mtimeMs: 10_000_000, live: true });
    t.d.poll();
    t.d.stop();
    expect(t.ends).toHaveLength(1);
    expect(t.lotes).toEqual([{ game: 'Fortnite', events: [] }]);
  });

  it('sin helper empaquetado la partida termina sin eventos', async () => {
    const t = montar({ helperPath: () => null });
    t.replays.push({ file: 'nueva.replay', mtimeMs: 10_000_000, live: true });
    t.d.poll();
    t.replays[0].live = false;
    t.d.poll();
    await new Promise((r) => setTimeout(r, 0));
    expect(t.lotes).toEqual([{ game: 'Fortnite', events: [] }]);
  });
});
