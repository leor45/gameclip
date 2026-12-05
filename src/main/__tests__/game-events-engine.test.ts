import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTO_CLIPS, normalizeAutoClips } from '@shared/game-events';
import {
  LiveClipAggregator,
  MAX_CLIP_MS,
  MERGE_GAP_MS,
  POST_ROLL_MS,
  PRE_ROLL_MS,
  planClips,
} from '../game-events/engine';
import type { GameEvent } from '../game-events/types';

const T0 = 1_760_000_000_000;
const todoActivado = normalizeAutoClips({
  games: {
    Valorant: { kill: true, '3k': true, death: true },
    Fortnite: { elimination: true, doubleKill: true },
    'League of Legends': { kill: true, tripleKill: true },
  },
});

const ev = (eventId: string, segundos: number, extra: Partial<GameEvent> = {}): GameEvent => ({
  game: 'Valorant',
  eventId,
  at: T0 + segundos * 1000,
  ...extra,
});

describe('planClips', () => {
  it('un evento da un clip con sus márgenes', () => {
    const [plan, ...resto] = planClips([ev('3k', 30, { from: T0 + 20_000 })], todoActivado);
    expect(resto).toEqual([]);
    expect(plan).toEqual({
      game: 'Valorant',
      label: '3K',
      eventIds: ['3k'],
      start: T0 + 20_000 - PRE_ROLL_MS,
      end: T0 + 30_000 + POST_ROLL_MS,
    });
  });

  it('una racha va en un solo clip y se llama como su evento de más prioridad', () => {
    const plans = planClips(
      [ev('kill', 20), ev('kill', 25), ev('kill', 30), ev('3k', 30, { from: T0 + 20_000 })],
      todoActivado,
    );
    expect(plans).toHaveLength(1);
    expect(plans[0].label).toBe('3K');
    expect(plans[0].eventIds).toEqual(['3k', 'kill']);
    expect(plans[0].start).toBe(T0 + 20_000 - PRE_ROLL_MS);
    expect(plans[0].end).toBe(T0 + 30_000 + POST_ROLL_MS);
  });

  it('eventos separados dan clips separados', () => {
    const lejos = (POST_ROLL_MS + MERGE_GAP_MS + PRE_ROLL_MS) / 1000 + 1;
    const plans = planClips([ev('kill', 10), ev('kill', 10 + lejos)], todoActivado);
    expect(plans).toHaveLength(2);
    expect(plans[0].end).toBeLessThan(plans[1].start);
  });

  it('justo en el límite de la ventana todavía se juntan', () => {
    const borde = (POST_ROLL_MS + MERGE_GAP_MS + PRE_ROLL_MS) / 1000;
    expect(planClips([ev('kill', 10), ev('kill', 10 + borde)], todoActivado)).toHaveLength(1);
  });

  it('ningún clip pasa del tope: una racha muy larga se parte', () => {
    const muchas = Array.from({ length: 40 }, (_, i) => ev('kill', i * 8));
    const plans = planClips(muchas, todoActivado);
    expect(plans.length).toBeGreaterThan(1);
    for (const p of plans) expect(p.end - p.start).toBeLessThanOrEqual(MAX_CLIP_MS);
    // Ninguna kill se queda fuera.
    for (const k of muchas) expect(plans.some((p) => p.start <= k.at && k.at <= p.end)).toBe(true);
  });

  it('un evento con un tramo más largo que el tope se recorta por delante', () => {
    const [p] = planClips([ev('3k', 300, { from: T0 })], todoActivado);
    expect(p.end - p.start).toBe(MAX_CLIP_MS);
    expect(p.end).toBe(T0 + 300_000 + POST_ROLL_MS);
  });

  it('lo desactivado, lo desconocido y lo de otros juegos no genera nada', () => {
    const settings = normalizeAutoClips({ games: { Valorant: { kill: false } } });
    expect(planClips([ev('kill', 10)], settings)).toEqual([]);
    expect(planClips([ev('inventado', 10)], todoActivado)).toEqual([]);
    expect(planClips([ev('kill', 10, { game: 'Terraria' })], todoActivado)).toEqual([]);
    expect(planClips([ev('kill', 10, { at: Number.NaN })], todoActivado)).toEqual([]);
  });

  it('con el interruptor general apagado no hay clips', () => {
    expect(planClips([ev('3k', 10)], { ...todoActivado, enabled: false })).toEqual([]);
  });

  it('juegos distintos no se mezclan en un clip', () => {
    const plans = planClips(
      [ev('kill', 10), ev('elimination', 11, { game: 'Fortnite' })],
      todoActivado,
    );
    expect(plans.map((p) => p.game).sort()).toEqual(['Fortnite', 'Valorant']);
  });

  it('salen ordenados por inicio', () => {
    const plans = planClips([ev('kill', 200), ev('kill', 10), ev('kill', 100)], todoActivado);
    expect(plans.map((p) => p.start)).toEqual([...plans.map((p) => p.start)].sort((a, b) => a - b));
  });
});

describe('LiveClipAggregator', () => {
  const lol = (eventId: string, segundos: number): GameEvent => ({
    game: 'League of Legends',
    eventId,
    at: T0 + segundos * 1000,
  });

  it('cierra la racha cuando dejan de llegar eventos', () => {
    vi.useFakeTimers();
    try {
      const planes: unknown[] = [];
      const agg = new LiveClipAggregator(() => todoActivado, (p) => planes.push(p));
      agg.push(lol('kill', 0));
      vi.advanceTimersByTime(POST_ROLL_MS + MERGE_GAP_MS - 1);
      agg.push(lol('tripleKill', 5)); // llega antes del cierre: alarga la racha
      vi.advanceTimersByTime(POST_ROLL_MS + MERGE_GAP_MS - 1);
      expect(planes).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(planes).toHaveLength(1);
      expect(planes[0]).toMatchObject({ label: 'Triple kill', eventIds: ['tripleKill', 'kill'] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('un evento desactivado no abre ni alarga racha', () => {
    vi.useFakeTimers();
    try {
      const planes: unknown[] = [];
      const settings = normalizeAutoClips({ games: { 'League of Legends': { death: false } } });
      const agg = new LiveClipAggregator(() => settings, (p) => planes.push(p));
      agg.push(lol('death', 0));
      vi.runAllTimers();
      expect(planes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flush emite ya y dispose descarta', () => {
    const planes: unknown[] = [];
    const agg = new LiveClipAggregator(() => DEFAULT_AUTO_CLIPS, (p) => planes.push(p));
    agg.push(lol('pentaKill', 0));
    agg.flush();
    expect(planes).toHaveLength(1);
    agg.push(lol('pentaKill', 50));
    agg.dispose();
    agg.flush();
    expect(planes).toHaveLength(1);
  });
});
