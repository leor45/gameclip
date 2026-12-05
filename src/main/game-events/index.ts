import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AutoClipSettings } from '@shared/game-events';
import { FORTNITE_GAME, FortniteDetector, makeDefaultFortniteDeps } from './detectors/fortnite';
import { LOL_GAME, LolDetector } from './detectors/lol';
import { VALORANT_GAME, ValorantDetector } from './detectors/valorant';
import { AutoClipService, type AutoClipCapture } from './service';
import type { GameEventDetector } from './types';

export const FORTNITE_REPLAY_EXE = 'gc-fortnite-replay.exe';

/** Ruta del helper de Fortnite: `resources/` del paquete (empaquetado) o del repo (dev). */
export function defaultFortniteHelperPath(): string | null {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    resourcesPath ? join(resourcesPath, FORTNITE_REPLAY_EXE) : null,
    join(process.cwd(), 'resources', FORTNITE_REPLAY_EXE),
  ].filter((p): p is string => p !== null);
  return candidates.find((p) => existsSync(p)) ?? null;
}

export function createDetector(game: string): GameEventDetector | null {
  switch (game) {
    case LOL_GAME:
      return new LolDetector();
    case VALORANT_GAME:
      return new ValorantDetector();
    case FORTNITE_GAME:
      return new FortniteDetector(makeDefaultFortniteDeps(defaultFortniteHelperPath));
    default:
      return null;
  }
}

export function createAutoClipService(
  capture: AutoClipCapture,
  settings: () => AutoClipSettings,
): AutoClipService {
  return new AutoClipService(capture, settings, createDetector);
}
