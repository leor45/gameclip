# Spec — Clips automáticos de Rocket League

**Tipo:** Feature (amplía `feature/eventos-auto-clip`; se apila sobre ella)
**Rama:** `feature/eventos-rocket-league`
**Fecha:** 2026-10-13

## Problema / Objetivo

El owner pidió ampliar los clips automáticos a Rocket League: un clip solo en los goles, paradas,
demoliciones y victorias, configurable por evento en Ajustes → Grabación, como los demás juegos.

## Contexto — fuente de los eventos

Psyonix publica una **Stats API oficial** (`rocketleague.com/developer/stats-api`): el juego abre un
socket local y emite eventos de la partida en el mismo tick en que ocurren. Medal usa en cambio un
plugin propio (`MedalTVPlugin.dll`, carpeta `Plugins/RocketLeague`); no hace falta.

Verificado en la instalación del owner (`E:\EpicGames\rocketleague\TAGame\Config\DefaultStatsAPI.ini`):

```ini
[TAGame.MatchStatsExporter_TA]
Port=49123        ; TCP
WebPort=49124     ; WebSocket
PacketSendRate=0  ; veces por segundo que envía UpdateState (0 lo desactiva, tope 120)
```

- **Viene apagada.** Los ajustes del usuario siguen el patrón de Unreal: `TA<Nombre>.ini` en
  `Documentos\My Games\Rocket League\TAGame\Config\` sobrescribe a `Default<Nombre>.ini` (el owner ya
  tiene `TAInput.ini`, `TASystemSettings.ini`). GameClip escribe `TAStatsAPI.ini` ahí, sin tocar la
  carpeta del juego y sin permisos de administrador, y **solo cuando el usuario pulsa el botón**. El
  juego lo lee al arrancar: hay que reiniciarlo.
- **Formato:** objetos `{"Event": "...", "Data": ...}` concatenados por TCP, sin separador. `Data`
  puede llegar como texto JSON dentro del JSON (lo documentan los clientes comunitarios).
- **Eventos usados:** `GoalScored` (`Scorer`, `Assister`), `StatfeedEvent` (`EventName` = nombre del
  stat: `Demolish`, `EpicSave`, `Save`, `AerialGoal`…; `MainTarget`, `SecondaryTarget`), `MatchEnded`
  (`WinnerTeamNum`), `UpdateState` (`Game.Target`, `Game.bReplay`, `Players`).
- **Quién es el jugador:** la API no lo dice directamente. `UpdateState.Game.Target` es el coche que
  sigue la cámara; fuera de las repeticiones de gol es el del jugador. Se toma el más visto en la
  partida (por `MatchGuid`). Por eso `PacketSendRate` tiene que ser > 0.
- **Duplicados:** en exhibiciones offline y pantalla dividida un `StatfeedEvent` puede llegar repetido
  (aviso de los clientes comunitarios): se descarta el mismo evento del mismo jugador en < 1 s.

## Alcance

**Dentro:**
- Rocket League en el catálogo de clips automáticos (`live`), con sus eventos y valores por defecto.
- Detector TCP con reconexión mientras el juego corre, framing de JSON concatenado, jugador por
  `Target`, deduplicado.
- Ajustes: estado de la API (activada o no) y botón «Activar en Rocket League» que escribe
  `TAStatsAPI.ini` (conservando lo que hubiera) y avisa de reiniciar el juego.

**Fuera (explícito):**
- Plugins de BakkesMod o cualquier inyección en el juego.
- Tocar `DefaultStatsAPI.ini` de la carpeta de instalación.
- Eventos que la API no da (p. ej. «High Five» de Medal, que sale de su plugin).

## Criterios de aceptación

- [ ] Un `GoalScored` del jugador produce un clip «Gol» del búfer; uno de otro jugador, nada.
- [ ] `StatfeedEvent` del jugador (`EpicSave`, `Demolish`, `AerialGoal`…) produce su evento; los
      nombres desconocidos que acaben en `Goal` cuentan como gol.
- [ ] `MatchEnded` con el equipo del jugador ganador produce «Victoria».
- [ ] El framing aguanta objetos partidos entre paquetes, varios en un paquete y `Data` como texto.
- [ ] El botón crea o actualiza `TAStatsAPI.ini` sin perder otras claves; si ya estaba activa, lo dice.
- [ ] Ningún cambio en la ruta de grabación de la rama base (los clips en vivo van por `saveLiveClip`).
- [ ] Type-check, lint y tests en verde.
