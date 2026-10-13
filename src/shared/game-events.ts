// Clips automáticos por eventos de juego: catálogo de juegos soportados, sus eventos y los ajustes
// del usuario. Puro (sin Electron): lo comparten el main (motor y detectores) y la UI de Ajustes.

/**
 * Cómo llegan los eventos de un juego:
 * - `live`: al momento (API en vivo). El clip sale del búfer de repetición.
 * - `postMatch`: al terminar la partida, con sus instantes reales. El clip sale de la grabación de
 *   partida que se hace a un temporal mientras dura.
 */
export type EventTiming = 'live' | 'postMatch';

export interface GameEventDef {
  id: string;
  /** Texto de la casilla en Ajustes y nombre del clip. */
  label: string;
  /** El evento con más prioridad de una racha da nombre al clip. */
  priority: number;
  defaultEnabled: boolean;
}

export interface AutoClipGameDef {
  /** Nombre del juego tal como lo reporta el detector (`KNOWN_GAME_PROCESSES`). */
  game: string;
  timing: EventTiming;
  /** Requisito que el usuario tiene que cumplir para que funcione, si lo hay (se muestra en Ajustes). */
  requirement?: string;
  events: readonly GameEventDef[];
}

const ev = (
  id: string,
  label: string,
  priority: number,
  defaultEnabled: boolean,
): GameEventDef => ({
  id,
  label,
  priority,
  defaultEnabled,
});

/** Juegos con clips automáticos. El orden es el de Ajustes. */
export const AUTO_CLIP_GAMES: readonly AutoClipGameDef[] = [
  {
    game: 'Fortnite',
    timing: 'postMatch',
    requirement:
      'En Fortnite: Ajustes → Juego → Repeticiones → «Grabar repeticiones» activado. Los clips llegan al terminar la partida.',
    events: [
      ev('elimination', 'Eliminación', 1000, false),
      ev('doubleKill', 'Doble kill', 1500, true),
      ev('multiKill', 'Multi kill (3 o más)', 2000, true),
      ev('victoryRoyale', 'Victoria Magistral', 3000, true),
      ev('eliminated', 'Te eliminan', 500, false),
    ],
  },
  {
    game: 'Valorant',
    timing: 'postMatch',
    requirement: 'Los clips llegan al terminar la partida, cuando Riot publica sus datos.',
    events: [
      ev('kill', 'Kill', 1000, false),
      ev('2k', '2K', 1100, false),
      ev('3k', '3K', 1300, true),
      ev('4k', '4K', 1500, true),
      ev('ace', 'Ace', 2000, true),
      ev('knifeKill', 'Kill con cuchillo', 1200, true),
      ev('clutch', 'Clutch (1 contra 2 o más)', 1800, true),
      ev('spikePlant', 'Spike plantada', 600, false),
      ev('spikeDefuse', 'Spike desactivada', 700, false),
      ev('victory', 'Victoria', 2500, true),
      ev('death', 'Muerte', 300, false),
      ev('assist', 'Asistencia', 400, false),
    ],
  },
  {
    game: 'League of Legends',
    timing: 'live',
    events: [
      ev('kill', 'Kill', 1000, false),
      ev('doubleKill', 'Doble kill', 1100, false),
      ev('tripleKill', 'Triple kill', 1300, true),
      ev('quadraKill', 'Quadra kill', 1500, true),
      ev('pentaKill', 'Pentakill', 2000, true),
      ev('ace', 'Ace', 1200, false),
      ev('baronSteal', 'Robo de Barón', 1400, true),
      ev('dragonSteal', 'Robo de Dragón', 1400, true),
      ev('death', 'Muerte', 300, false),
    ],
  },
  {
    game: 'Rocket League',
    timing: 'live',
    requirement:
      'Usa la API de estadísticas oficial de Rocket League, que viene apagada: actívala con el botón y reinicia el juego.',
    events: [
      ev('goal', 'Gol', 1500, true),
      ev('aerialGoal', 'Gol aéreo', 1800, true),
      ev('bicycleGoal', 'Gol de chilena', 2000, true),
      ev('overtimeGoal', 'Gol en la prórroga', 2100, true),
      ev('hatTrick', 'Hat trick', 2200, true),
      ev('longGoal', 'Gol desde lejos', 1600, false),
      ev('backwardsGoal', 'Gol de espaldas', 1600, false),
      ev('poolShot', 'Pool shot', 1600, false),
      ev('turtleGoal', 'Gol de tortuga', 1600, false),
      ev('epicSave', 'Parada épica', 1700, true),
      ev('save', 'Parada', 800, false),
      ev('demolish', 'Demolición', 700, false),
      ev('assist', 'Asistencia', 600, false),
      ev('victory', 'Victoria', 2500, true),
    ],
  },
];

/** Estado de la Stats API de Rocket League (hay que activarla en el juego; ver Ajustes). */
export interface RocketLeagueApiStatus {
  enabled: boolean;
  port: number;
  /** El `TAStatsAPI.ini` del usuario, que es el que GameClip escribe al activarla. */
  configPath: string;
}

/** Casillas del usuario: `games[juego][evento] = activado`. */
export interface AutoClipSettings {
  /** Interruptor general: apagado, ningún detector arranca. */
  enabled: boolean;
  games: Record<string, Record<string, boolean>>;
}

/** Nombre comparable: sin ®/™/©, sin espacios de más y en minúsculas. */
function nombreComparable(name: string): string {
  return name.replace(/[®™©]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Juego del catálogo a partir del nombre que da el detector. Ese nombre sale del catálogo del launcher
 * y puede venir con ® o ™ o en mayúsculas («Rocket League®» de Epic, «VALORANT» de Riot): se compara
 * sin ellos.
 */
export function autoClipGame(game: string | null | undefined): AutoClipGameDef | null {
  if (!game) return null;
  const buscado = nombreComparable(game);
  return AUTO_CLIP_GAMES.find((g) => nombreComparable(g.game) === buscado) ?? null;
}

function defaultsFor(def: AutoClipGameDef): Record<string, boolean> {
  return Object.fromEntries(def.events.map((e) => [e.id, e.defaultEnabled]));
}

export const DEFAULT_AUTO_CLIPS: AutoClipSettings = {
  enabled: true,
  games: Object.fromEntries(AUTO_CLIP_GAMES.map((g) => [g.game, defaultsFor(g)])),
};

/**
 * Acepta un parcial de origen no confiable (disco/IPC) y devuelve ajustes válidos: cada juego del
 * catálogo con todos sus eventos (los que falten, con su valor por defecto) y nada que el catálogo
 * no conozca. Un juego o evento añadido en una versión nueva aparece así con su valor por defecto.
 */
export function normalizeAutoClips(input: unknown): AutoClipSettings {
  const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const rawGames =
    typeof raw.games === 'object' && raw.games !== null
      ? (raw.games as Record<string, unknown>)
      : {};
  const games: Record<string, Record<string, boolean>> = {};
  for (const def of AUTO_CLIP_GAMES) {
    const rawEvents =
      typeof rawGames[def.game] === 'object' && rawGames[def.game] !== null
        ? (rawGames[def.game] as Record<string, unknown>)
        : {};
    games[def.game] = Object.fromEntries(
      def.events.map((e) => [
        e.id,
        typeof rawEvents[e.id] === 'boolean' ? (rawEvents[e.id] as boolean) : e.defaultEnabled,
      ]),
    );
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_AUTO_CLIPS.enabled,
    games,
  };
}

/** ¿Hay algo que detectar en este juego? (interruptor general y al menos un evento activado). */
export function autoClipsActiveFor(settings: AutoClipSettings, game: string | null): boolean {
  const def = autoClipGame(game);
  if (!settings.enabled || !def) return false;
  const events = settings.games[def.game] ?? {};
  return def.events.some((e) => events[e.id]);
}
