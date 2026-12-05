import { AUTO_CLIP_GAMES, type AutoClipSettings } from '@shared/game-events';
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
        En los juegos compatibles. GameClip no lee ni toca el juego: usa los datos que el propio juego
        publica (su API o sus repeticiones), así que no hay riesgo con el anti-cheat.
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
