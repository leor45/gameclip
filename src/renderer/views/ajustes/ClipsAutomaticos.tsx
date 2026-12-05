import { useEffect, useState } from 'react';
import {
  AUTO_CLIP_GAMES,
  type AutoClipSettings,
  type RocketLeagueApiStatus,
} from '@shared/game-events';
import { IconoPerezoso } from './IconoPerezoso';

interface Props {
  value: AutoClipSettings;
  onChange: (value: AutoClipSettings) => void;
  /** Con la grabación apagada no se guarda nada, tampoco lo automático. */
  grabacionApagada: boolean;
}

/**
 * Ajustes → Grabación → «Clips automáticos»: interruptor general y, por cada juego compatible, un
 * desplegable con una casilla por evento.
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
        En los juegos compatibles. GameClip no lee ni toca el juego: usa los datos que el propio
        juego publica (su API o sus repeticiones), así que no hay riesgo con el anti-cheat.
      </p>
      {grabacionApagada && (
        <p className="settings-hint">La grabación está apagada (modo de grabación).</p>
      )}
      <div className="autoclips-juegos">
        {AUTO_CLIP_GAMES.map((juego) => {
          const marcados = juego.events.filter((e) => value.games[juego.game]?.[e.id]).length;
          return (
            <details key={juego.game} className="autoclips-juego">
              <summary>
                <IconoPerezoso game={juego.game} />
                <span>{juego.game}</span>
                <small>
                  {marcados} de {juego.events.length} eventos
                </small>
              </summary>
              {juego.requirement && <p className="settings-hint">{juego.requirement}</p>}
              {juego.game === 'Rocket League' && <ApiRocketLeague />}
              <div className="autoclips-eventos">
                {juego.events.map((ev) => (
                  <label key={ev.id} className="settings-check">
                    <input
                      type="checkbox"
                      className="gc-switch"
                      checked={value.games[juego.game]?.[ev.id] ?? false}
                      disabled={!activo}
                      onChange={(e) => setEvento(juego.game, ev.id, e.target.checked)}
                    />
                    {ev.label}
                  </label>
                ))}
              </div>
            </details>
          );
        })}
      </div>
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
      {estado.enabled ? (
        <p className="settings-hint">
          API de estadísticas activada (puerto {estado.port}).
          {recienActivada && ' Si el juego estaba abierto, reinícialo para que la use.'}
        </p>
      ) : (
        <div className="settings-row">
          <button
            type="button"
            className="gc-btn ghost sm"
            disabled={activando}
            onClick={() => void activar()}
          >
            {activando ? 'Activando…' : 'Activar en Rocket League'}
          </button>
        </div>
      )}
      {error && <p className="settings-warning is-error">No se pudo activar: {error}</p>}
    </div>
  );
}
