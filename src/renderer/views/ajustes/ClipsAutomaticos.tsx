import { useEffect, useState } from 'react';
import {
  AUTO_CLIP_GAMES,
  type AutoClipSettings,
  type EventTiming,
  type RocketLeagueApiStatus,
} from '@shared/game-events';
import { IconoPerezoso } from './IconoPerezoso';

interface Props {
  value: AutoClipSettings;
  onChange: (value: AutoClipSettings) => void;
  /** Con la grabación apagada no se guarda nada, tampoco lo automático. */
  grabacionApagada: boolean;
}

const MODO: Record<EventTiming, string> = {
  live: 'En vivo',
  postMatch: 'Al terminar la partida',
};

/**
 * Ajustes → Grabación → «Clips automáticos»: interruptor general y una fila por juego compatible que
 * se despliega con sus eventos como pastillas (el mismo patrón que las métricas del overlay).
 */
export function ClipsAutomaticos({ value, onChange, grabacionApagada }: Props) {
  const activo = value.enabled;

  function setEvento(game: string, evento: string, on: boolean) {
    onChange({
      ...value,
      games: { ...value.games, [game]: { ...value.games[game], [evento]: on } },
    });
  }

  return (
    <fieldset>
      <legend className="gc-label">Clips automáticos</legend>
      <label className="settings-check">
        <input
          type="checkbox"
          className="gc-switch"
          checked={activo}
          onChange={(e) => onChange({ ...value, enabled: e.target.checked })}
        />
        Guardar un clip solo en los momentos clave (kills, victorias…)
      </label>
      <p className="settings-hint">
        GameClip no lee ni toca el juego: usa los datos que el propio juego publica, así que no hay
        riesgo con el anti-cheat.
      </p>
      {grabacionApagada && (
        <p className="settings-warning">
          La grabación está apagada: no se guarda ningún clip, tampoco los automáticos.
        </p>
      )}
      <ul
        className={
          activo ? 'settings-list autoclips-juegos' : 'settings-list autoclips-juegos is-off'
        }
      >
        {AUTO_CLIP_GAMES.map((juego) => {
          const marcados = juego.events.filter((e) => value.games[juego.game]?.[e.id]).length;
          return (
            <li key={juego.game}>
              <details className="autoclips-juego">
                <summary>
                  <IconoPerezoso game={juego.game} />
                  <span className="autoclips-titulo">
                    <span className="autoclips-nombre">{juego.game}</span>
                    <small className="autoclips-modo">{MODO[juego.timing]}</small>
                  </span>
                  <small
                    className="autoclips-cuenta"
                    aria-label={`${marcados} de ${juego.events.length} eventos`}
                  >
                    {marcados}/{juego.events.length}
                  </small>
                  <svg className="autoclips-chev" viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      d="m4 6 4 4 4-4"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </summary>
                <div className="autoclips-cuerpo">
                  {juego.game === 'Rocket League' && <ApiRocketLeague />}
                  <div
                    className="settings-chips"
                    role="group"
                    aria-label={`Eventos de ${juego.game}`}
                  >
                    {juego.events.map((ev) => (
                      <label key={ev.id} className="settings-chip">
                        <input
                          type="checkbox"
                          className="settings-chip-input"
                          checked={value.games[juego.game]?.[ev.id] ?? false}
                          disabled={!activo}
                          onChange={(e) => setEvento(juego.game, ev.id, e.target.checked)}
                        />
                        {ev.label}
                      </label>
                    ))}
                  </div>
                  {juego.requirement && <p className="settings-hint">{juego.requirement}</p>}
                </div>
              </details>
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

/**
 * Estado de la Stats API de Rocket League y botón para activarla. Escribe el `TAStatsAPI.ini` del
 * usuario solo al pulsarlo: es la configuración de otra aplicación.
 */
function ApiRocketLeague() {
  const [estado, setEstado] = useState<RocketLeagueApiStatus | null>(null);
  const [activando, setActivando] = useState(false);
  const [recienActivada, setRecienActivada] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let vivo = true;
    void window.gameclip.games.rocketLeagueStatus().then((s) => vivo && setEstado(s));
    return () => {
      vivo = false;
    };
  }, []);

  async function activar() {
    setActivando(true);
    setError(null);
    try {
      setEstado(await window.gameclip.games.enableRocketLeagueApi());
      setRecienActivada(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setActivando(false);
    }
  }

  if (!estado) return null;
  return (
    <div className="autoclips-api">
      <p className={estado.enabled ? 'autoclips-estado is-on' : 'autoclips-estado'}>
        {estado.enabled
          ? `API de estadísticas activada (puerto ${estado.port}).`
          : 'La API de estadísticas del juego está apagada.'}
        {recienActivada && ' Si el juego estaba abierto, reinícialo para que la use.'}
      </p>
      {!estado.enabled && (
        <button
          type="button"
          className="gc-btn ghost sm"
          disabled={activando}
          onClick={() => void activar()}
        >
          {activando ? 'Activando…' : 'Activar en Rocket League'}
        </button>
      )}
      {error && <p className="settings-warning is-error">No se pudo activar: {error}</p>}
    </div>
  );
}
