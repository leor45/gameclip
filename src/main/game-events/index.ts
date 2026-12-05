import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AutoClipSettings } from '@shared/game-events';
import { FORTNITE_GAME, FortniteDetector, makeDefaultFortniteDeps } from './detectors/fortnite';
import { LOL_GAME, LolDetector } from './detectors/lol';
import {
  ROCKET_LEAGUE_GAME,
  RocketLeagueDetector,
  defaultRocketLeagueDeps,
} from './detectors/rocket-league';
import { VALORANT_GAME, ValorantDetector } from './detectors/valorant';
import { rocketLeagueApiStatus } from './rocket-league-config';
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

/** Dónde están los `.ini` de la Stats API de Rocket League (usuario e instalación). */
export interface RocketLeaguePaths {
  userIni: string;
  defaultIni: string | null;
}

export function createDetectorFactory(rlPaths: () => RocketLeaguePaths) {
  return (game: string): GameEventDetector | null => {
    switch (game) {
      case LOL_GAME:
        return new LolDetector();
      case VALORANT_GAME:
        return new ValorantDetector();
      case FORTNITE_GAME:
        return new FortniteDetector(makeDefaultFortniteDeps(defaultFortniteHelperPath));
      case ROCKET_LEAGUE_GAME:
        // El puerto se relee en cada conexión: el usuario puede activar la API con el juego abierto.
        return new RocketLeagueDetector(
          defaultRocketLeagueDeps(() => {
            const p = rlPaths();
            return rocketLeagueApiStatus(p.userIni, p.defaultIni).port;
          }),
        );
      default:
        return null;
    }
  };
}

export function createAutoClipService(
  capture: AutoClipCapture,
  settings: () => AutoClipSettings,
  rlPaths: () => RocketLeaguePaths,
): AutoClipService {
  return new AutoClipService(capture, settings, createDetectorFactory(rlPaths));
}
