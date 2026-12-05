import { describe, expect, it } from 'vitest';
import { LolDetector, mapLolEvent, samePlayer } from '../game-events/detectors/lol';
import type { GameEvent } from '../game-events/types';
import muestra from './fixtures/lol-liveclientdata-events.json';

// Ejemplo oficial de Riot (`liveclientdata_events.json`): todos los eventos los hace «Riot Tuxedo»,
// con EventID y EventTime a 0. Aquí se les dan ids y tiempos crecientes, como en una partida real.
const ME = 'Riot Tuxedo#TXC1';
const conTiempos = (desde: number) =>
  muestra.Events.map((e, i) => ({ ...e, EventID: i + 1, EventTime: desde + i }));

/** API falsa: cada clave es una ruta; un valor `Error` hace que esa ruta falle. */
function apiFalsa(estado: { name?: unknown; gameTime?: number; events?: unknown[]; caida?: boolean }) {
  return async (path: string): Promise<unknown> => {
    if (estado.caida) throw new Error('ECONNREFUSED');
    if (path.endsWith('activeplayername')) return estado.name ?? ME;
    if (path.endsWith('gamestats')) return { gameMode: 'CLASSIC', gameTime: estado.gameTime ?? 0 };
    if (path.endsWith('eventdata')) return { Events: estado.events ?? [] };
    throw new Error(`ruta inesperada ${path}`);
  };
}

function detector(estado: Parameters<typeof apiFalsa>[0], ahora = 1_000_000) {
  const d = new LolDetector(apiFalsa(estado), () => ahora);
  const eventos: GameEvent[] = [];
  d.on('event', (e: GameEvent) => eventos.push(e));
  // tick() comprueba `running`: se marca sin arrancar el temporizador.
  (d as unknown as { running: boolean }).running = true;
  return { d, eventos };
}

describe('samePlayer', () => {
  it('ignora el #TAG y las mayúsculas', () => {
    expect(samePlayer('Riot Tuxedo#TXC1', 'riot tuxedo')).toBe(true);
    expect(samePlayer('Riot Tuxedo', 'Riot Gene')).toBe(false);
    expect(samePlayer(undefined, 'x')).toBe(false);
  });
});

describe('mapLolEvent con el ejemplo oficial de Riot', () => {
  it('traduce los eventos del jugador y descarta los demás', () => {
    const kills: number[] = [];
    const ids = conTiempos(100).flatMap((e) => mapLolEvent(e, ME, kills).map((m) => m.eventId));
    // Torre, inhibidor, heraldo, dragones y barón no robados no son eventos del catálogo.
    expect(ids).toEqual(['kill', 'doubleKill', 'tripleKill', 'quadraKill', 'pentaKill', 'ace']);
  });

  it('un multikill cubre desde la primera de sus kills', () => {
    const kills = [10, 14, 18];
    expect(mapLolEvent({ EventName: 'Multikill', EventTime: 18, KillerName: 'Riot Tuxedo', KillStreak: 3 }, ME, kills)).toEqual([
      { eventId: 'tripleKill', time: 18, from: 10 },
    ]);
  });

  it('muerte propia y robos', () => {
    expect(mapLolEvent({ EventName: 'ChampionKill', EventTime: 5, KillerName: 'Otro', VictimName: 'Riot Tuxedo' }, ME, [])).toEqual([
      { eventId: 'death', time: 5 },
    ]);
    expect(mapLolEvent({ EventName: 'DragonKill', EventTime: 5, KillerName: 'Riot Tuxedo', Stolen: 'True' }, ME, [])).toEqual([
      { eventId: 'dragonSteal', time: 5 },
    ]);
    expect(mapLolEvent({ EventName: 'BaronKill', EventTime: 5, KillerName: 'Otro', Stolen: 'True' }, ME, [])).toEqual([]);
  });
});

describe('LolDetector', () => {
  it('no reemite lo que ya había al conectar y emite lo nuevo con hora local', async () => {
    const estado = { gameTime: 300, events: conTiempos(100).slice(0, 3) as unknown[] };
    const { d, eventos } = detector(estado, 1_000_000);
    await d.tick();
    expect(eventos).toEqual([]);

    estado.gameTime = 302;
    estado.events = [
      ...estado.events,
      { EventID: 50, EventName: 'ChampionKill', EventTime: 301, KillerName: 'Riot Tuxedo', VictimName: 'X' },
    ];
    await d.tick();
    // Ocurrió 1 s de partida antes del sondeo.
    expect(eventos).toEqual([{ game: 'League of Legends', eventId: 'kill', at: 1_000_000 - 1000 }]);
  });

  it('un multikill lleva el tramo de sus kills, incluidas las previas a conectar', async () => {
    const estado = {
      gameTime: 100,
      events: [{ EventID: 1, EventName: 'ChampionKill', EventTime: 90, KillerName: 'Riot Tuxedo' }] as unknown[],
    };
    const { d, eventos } = detector(estado, 2_000_000);
    await d.tick();
    estado.gameTime = 100;
    estado.events = [
      ...estado.events,
      { EventID: 2, EventName: 'ChampionKill', EventTime: 95, KillerName: 'Riot Tuxedo' },
      { EventID: 3, EventName: 'Multikill', EventTime: 95, KillerName: 'Riot Tuxedo', KillStreak: 2 },
    ];
    await d.tick();
    const doble = eventos.find((e) => e.eventId === 'doubleKill')!;
    expect(doble.at).toBe(2_000_000 - 5000);
    expect(doble.from).toBe(2_000_000 - 10_000);
  });

  it('si la API cae, la partida siguiente empieza de cero', async () => {
    const estado: Parameters<typeof apiFalsa>[0] = { gameTime: 500, events: conTiempos(100) };
    const { d, eventos } = detector(estado);
    await d.tick();
    estado.caida = true;
    await d.tick();
    // Nueva partida: ids reiniciados. La primera vuelta solo aprende; la segunda emite.
    estado.caida = false;
    estado.gameTime = 10;
    estado.events = [{ EventID: 0, EventName: 'GameStart', EventTime: 0 }];
    await d.tick();
    estado.gameTime = 20;
    estado.events = [...estado.events, { EventID: 1, EventName: 'Ace', EventTime: 19, Acer: 'Riot Tuxedo' }];
    await d.tick();
    expect(eventos.map((e) => e.eventId)).toEqual(['ace']);
  });

  it('detecta una partida nueva aunque la API no llegue a caer (el reloj retrocede)', async () => {
    const estado = { gameTime: 900, events: conTiempos(100) as unknown[] };
    const { d, eventos } = detector(estado);
    await d.tick();
    estado.gameTime = 3;
    estado.events = [
      { EventID: 0, EventName: 'GameStart', EventTime: 0 },
      { EventID: 1, EventName: 'ChampionKill', EventTime: 2, KillerName: 'Riot Tuxedo' },
    ];
    await d.tick();
    expect(eventos.map((e) => e.eventId)).toEqual(['kill']);
  });

  it('sin nombre de jugador no hace nada', async () => {
    const { d, eventos } = detector({ name: '', events: conTiempos(1) });
    await d.tick();
    await d.tick();
    expect(eventos).toEqual([]);
  });
});
