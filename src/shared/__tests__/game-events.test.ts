import { describe, expect, it } from 'vitest';
import { DEFAULT_CAPTURE_SETTINGS, normalizeCaptureSettings } from '../capture';
import {
  AUTO_CLIP_GAMES,
  DEFAULT_AUTO_CLIPS,
  autoClipGame,
  autoClipsActiveFor,
  normalizeAutoClips,
} from '../game-events';

describe('catálogo de clips automáticos', () => {
  it('cada juego tiene ids de evento únicos y al menos uno activado por defecto', () => {
    for (const g of AUTO_CLIP_GAMES) {
      const ids = g.events.map((e) => e.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(g.events.some((e) => e.defaultEnabled)).toBe(true);
    }
  });

  it('los nombres de juego son los del detector', () => {
    expect(AUTO_CLIP_GAMES.map((g) => g.game)).toEqual(['Fortnite', 'Valorant', 'League of Legends']);
    expect(autoClipGame('Valorant')?.timing).toBe('postMatch');
    expect(autoClipGame('League of Legends')?.timing).toBe('live');
    expect(autoClipGame('Terraria')).toBeNull();
    expect(autoClipGame(null)).toBeNull();
  });
});

describe('normalizeAutoClips', () => {
  it('sin nada devuelve los valores por defecto', () => {
    expect(normalizeAutoClips(undefined)).toEqual(DEFAULT_AUTO_CLIPS);
    expect(normalizeAutoClips('basura')).toEqual(DEFAULT_AUTO_CLIPS);
  });

  it('conserva lo guardado, rellena lo que falta y tira lo desconocido', () => {
    const out = normalizeAutoClips({
      enabled: false,
      games: {
        Valorant: { kill: true, ace: false, inventado: true },
        Juegazo: { kill: true },
      },
    });
    expect(out.enabled).toBe(false);
    expect(out.games.Valorant.kill).toBe(true);
    expect(out.games.Valorant.ace).toBe(false);
    expect(out.games.Valorant['3k']).toBe(true); // por defecto
    expect(out.games.Valorant).not.toHaveProperty('inventado');
    expect(out.games).not.toHaveProperty('Juegazo');
    expect(out.games.Fortnite).toEqual(DEFAULT_AUTO_CLIPS.games.Fortnite);
  });

  it('un valor que no es booleano cae al defecto', () => {
    const out = normalizeAutoClips({ enabled: 'si', games: { Fortnite: { victoryRoyale: 1 } } });
    expect(out.enabled).toBe(true);
    expect(out.games.Fortnite.victoryRoyale).toBe(true);
  });

  it('viaja dentro de los ajustes de captura', () => {
    expect(DEFAULT_CAPTURE_SETTINGS.autoClips).toEqual(DEFAULT_AUTO_CLIPS);
    const s = normalizeCaptureSettings({ autoClips: { enabled: false } });
    expect(s.autoClips.enabled).toBe(false);
    expect(s.autoClips.games.Fortnite).toEqual(DEFAULT_AUTO_CLIPS.games.Fortnite);
  });
});

describe('autoClipsActiveFor', () => {
  it('exige interruptor general, juego soportado y algún evento', () => {
    expect(autoClipsActiveFor(DEFAULT_AUTO_CLIPS, 'Fortnite')).toBe(true);
    expect(autoClipsActiveFor(DEFAULT_AUTO_CLIPS, 'Terraria')).toBe(false);
    expect(autoClipsActiveFor({ ...DEFAULT_AUTO_CLIPS, enabled: false }, 'Fortnite')).toBe(false);
    const sinEventos = normalizeAutoClips({
      games: { Fortnite: Object.fromEntries(autoClipGame('Fortnite')!.events.map((e) => [e.id, false])) },
    });
    expect(autoClipsActiveFor(sinEventos, 'Fortnite')).toBe(false);
  });
});
