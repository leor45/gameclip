import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTO_CLIPS, normalizeAutoClips } from '@shared/game-events';
import { clipFileName } from '@shared/clip-naming';
import { cutArgs, parseDurationSec } from '../export/cut';
import type { ClipPlan } from '../game-events/engine';
import { locateCut, locateInReplay, MIN_CUT_SEC } from '../game-events/segments';
import { AutoClipService, type AutoClipCapture } from '../game-events/service';
import type { GameEventDetector } from '../game-events/types';

describe('locateCut', () => {
  const segs = [
    { file: 'a.mp4', start: 0, end: 100_000 },
    { file: 'b.mp4', start: 105_000, end: 300_000 },
  ];

  it('un tramo dentro de un segmento se copia entero', () => {
    expect(locateCut({ start: 10_000, end: 30_000 }, segs)).toEqual({ file: 'a.mp4', startSec: 10, durationSec: 20 });
    expect(locateCut({ start: 200_000, end: 210_000 }, segs)).toEqual({ file: 'b.mp4', startSec: 95, durationSec: 10 });
  });

  it('un tramo que cruza el corte entre segmentos se queda con la parte más larga', () => {
    expect(locateCut({ start: 95_000, end: 130_000 }, segs)).toEqual({ file: 'b.mp4', startSec: 0, durationSec: 25 });
  });

  it('fuera de lo grabado, o con menos del mínimo, null', () => {
    expect(locateCut({ start: 400_000, end: 420_000 }, segs)).toBeNull();
    expect(locateCut({ start: 101_000, end: 104_000 }, segs)).toBeNull(); // cae en el hueco
    expect(locateCut({ start: 299_000, end: 320_000 }, segs)).toBeNull(); // 1 s < MIN_CUT_SEC
    expect(MIN_CUT_SEC).toBe(2);
    expect(locateCut({ start: 0, end: 10_000 }, [])).toBeNull();
  });

  it('en un replay recién guardado, el archivo acaba en el instante de guardado', () => {
    expect(locateInReplay({ start: 70_000, end: 90_000 }, 'r.mp4', 100_000, 60)).toEqual({
      file: 'r.mp4',
      startSec: 30,
      durationSec: 20,
    });
    // Lo que ya salió del búfer se recorta: empieza en el principio del archivo.
    expect(locateInReplay({ start: 20_000, end: 50_000 }, 'r.mp4', 100_000, 60)).toEqual({
      file: 'r.mp4',
      startSec: 0,
      durationSec: 10,
    });
  });
});

describe('recorte con ffmpeg', () => {
  it('lee la duración del stderr de ffmpeg -i', () => {
    expect(parseDurationSec('  Duration: 00:01:00.03, start: 0.000000, bitrate: 1 kb/s')).toBeCloseTo(60.03);
    expect(parseDurationSec('Duration: 01:02:03.5,')).toBeCloseTo(3723.5);
    expect(parseDurationSec('nada')).toBeNull();
  });

  it('copia sin recodificar, todas las pistas, con el salto antes de -i', () => {
    const args = cutArgs('in.mp4', 12.3456, 20, 'out.mp4');
    expect(args).toEqual([
      '-hide_banner', '-y', '-ss', '12.346', '-i', 'in.mp4', '-t', '20.000',
      '-map', '0', '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', 'out.mp4',
    ]);
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    expect(cutArgs('i', -5, 0, 'o').slice(2, 8)).toEqual(['-ss', '0.000', '-i', 'i', '-t', '0.100']);
  });
});

describe('nombre de un clip automático', () => {
  const fecha = new Date(2026, 9, 13, 21, 40, 5, 120);
  it('lleva el evento entre el juego y la marca', () => {
    expect(clipFileName({ gameName: 'Valorant', date: fecha, kind: 'video', extension: 'mp4', label: 'Ace' })).toBe(
      'Valorant Ace 2026.10.13 - 21.40.05.12.mp4',
    );
  });
  it('sanea la etiqueta y sin ella no cambia nada', () => {
    expect(clipFileName({ gameName: 'Fortnite', date: fecha, kind: 'video', extension: 'mp4', label: 'Multi kill (3 o más)' })).toBe(
      'Fortnite Multi kill (3 o más) 2026.10.13 - 21.40.05.12.mp4',
    );
    expect(clipFileName({ gameName: 'X', date: fecha, kind: 'video', extension: 'mp4', label: 'a/b:c*?' })).toBe(
      'X abc 2026.10.13 - 21.40.05.12.mp4',
    );
    expect(clipFileName({ gameName: 'X', date: fecha, kind: 'video', extension: 'mp4' })).toBe('X 2026.10.13 - 21.40.05.12.mp4');
  });
});

describe('AutoClipService', () => {
  class DetectorFalso extends EventEmitter implements GameEventDetector {
    arrancado = 0;
    parado = 0;
    constructor(readonly game: string) {
      super();
    }
    start(): void {
      this.arrancado++;
    }
    stop(): void {
      this.parado++;
    }
  }

  function montar(settings = DEFAULT_AUTO_CLIPS) {
    const llamadas: string[] = [];
    const planes: ClipPlan[][] = [];
    const capture: AutoClipCapture = {
      beginMatch: async (g) => void llamadas.push(`begin:${g}`),
      endMatch: async (g) => void llamadas.push(`end:${g}`),
      saveMatchClips: async (g, p) => {
        llamadas.push(`clips:${g}`);
        planes.push([...p]);
        return [];
      },
      saveLiveClip: async () => null,
    };
    const detectores: DetectorFalso[] = [];
    let actual = settings;
    const svc = new AutoClipService(
      capture,
      () => actual,
      (game) => {
        const d = new DetectorFalso(game);
        detectores.push(d);
        return d;
      },
      () => {},
    );
    return { svc, llamadas, planes, detectores, set: (s: typeof settings) => (actual = s) };
  }

  it('un detector por juego soportado mientras corre, y nada para los demás', () => {
    const t = montar();
    t.svc.setRunningGames(['Fortnite', 'Terraria']);
    expect(t.detectores.map((d) => d.game)).toEqual(['Fortnite']);
    expect(t.detectores[0].arrancado).toBe(1);
    t.svc.setRunningGames(['Fortnite']);
    expect(t.detectores).toHaveLength(1); // no se recrea
    t.svc.setRunningGames([]);
    expect(t.detectores[0].parado).toBe(1);
  });

  it('regresión: reconoce el juego con el nombre del launcher (VALORANT) y crea su detector canónico', () => {
    const t = montar();
    t.svc.setRunningGames(['VALORANT']);
    expect(t.detectores.map((d) => d.game)).toEqual(['Valorant']);
    t.svc.setRunningGames([]);
    expect(t.detectores[0].parado).toBe(1);
  });

  it('apagar el interruptor general para los detectores', () => {
    const t = montar();
    t.svc.setRunningGames(['Valorant']);
    t.set({ ...DEFAULT_AUTO_CLIPS, enabled: false });
    t.svc.settingsChanged();
    expect(t.detectores[0].parado).toBe(1);
  });

  it('del detector a la captura: inicio, fin y clips planificados con los ajustes', () => {
    const t = montar(normalizeAutoClips({ games: { Fortnite: { elimination: true } } }));
    t.svc.setRunningGames(['Fortnite']);
    const d = t.detectores[0];
    d.emit('match-start', { game: 'Fortnite', at: 0 });
    d.emit('match-end', { game: 'Fortnite', at: 1 });
    d.emit('match-events', { game: 'Fortnite', events: [{ game: 'Fortnite', eventId: 'elimination', at: 50_000 }] });
    expect(t.llamadas).toEqual(['begin:Fortnite', 'end:Fortnite', 'clips:Fortnite']);
    expect(t.planes[0]).toHaveLength(1);
    expect(t.planes[0][0].label).toBe('Eliminación');
  });

  it('dispose suelta los oyentes antes de parar: el cierre no encola nada en la captura', () => {
    const t = montar();
    t.svc.setRunningGames(['Valorant']);
    const d = t.detectores[0];
    d.stop = () => {
      d.parado++;
      d.emit('match-end', { game: 'Valorant', at: 0 });
    };
    t.svc.dispose();
    expect(d.parado).toBe(1);
    expect(t.llamadas).toEqual([]);
  });

  it('parar un detector normal sí deja que cierre su partida', () => {
    const t = montar();
    t.svc.setRunningGames(['Valorant']);
    const d = t.detectores[0];
    d.stop = () => {
      d.emit('match-end', { game: 'Valorant', at: 0 });
    };
    t.svc.setRunningGames([]);
    expect(t.llamadas).toEqual(['end:Valorant']);
  });
});
