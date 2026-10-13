# Plan — Clips automáticos de Rocket League

> **Este plan es un contrato.** Se propone y se espera el OK del owner antes de escribir código.
> Aprobado, el alcance queda fijo: lo nuevo lleva su propio spec/plan.

## Enfoque

Rocket League es un juego **en vivo**, como LoL: reutiliza todo lo de `feature/eventos-auto-clip`
(catálogo, motor de rachas, `AutoClipService`, `CaptureManager.saveLiveClip`). No toca la grabación.

1. **Catálogo** (`src/shared/game-events.ts`): entrada `Rocket League`, `live`, con un requisito que
   explica la activación. Eventos (✅ = por defecto): Gol ✅ · Gol aéreo ✅ · Gol de chilena ✅ · Gol en
   la prórroga ✅ · Hat trick ✅ · Gol desde lejos · Gol de espaldas · Pool shot · Gol de tortuga ·
   Parada épica ✅ · Parada · Demolición · Asistencia · Victoria ✅.
2. **Detector** (`src/main/game-events/detectors/rocket-league.ts`):
   - Cliente TCP a `127.0.0.1:<Port>` (lee el puerto de `TAStatsAPI.ini` o `DefaultStatsAPI.ini`,
     49123 por defecto); reintenta cada 3 s mientras el juego corre (la API no existe hasta que carga).
   - `JsonStreamSplitter`: separa objetos JSON concatenados contando llaves fuera de cadenas, con
     tope de tamaño; `Data` en texto se vuelve a parsear.
   - Jugador: voto por `MatchGuid` del `Game.Target` de `UpdateState` con `bReplay = false`.
   - Mapeo: `GoalScored` → gol / asistencia; `StatfeedEvent` → su evento (el `Goal` y el `Assist` del
     statfeed se ignoran: ya vienen por `GoalScored`); `MatchEnded` → victoria si gana su equipo.
     Deduplicado de 1 s por evento y jugador. Instante = reloj local al recibirlo.
3. **Activación** (`src/main/game-events/rocket-league-config.ts`):
   - Estado: lee `TAStatsAPI.ini` (usuario) y `DefaultStatsAPI.ini` (instalación, ruta del índice de
     juegos). Activa = `PacketSendRate > 0` y `Port > 0`.
   - Activar: escribe/actualiza la sección `[TAGame.MatchStatsExporter_TA]` de `TAStatsAPI.ini` con
     `PacketSendRate=10` conservando el resto del archivo. Solo bajo petición del usuario (IPC).
4. **UI** (`ClipsAutomaticos.tsx`): en el desplegable de Rocket League, el estado y el botón
   «Activar en Rocket League» (con aviso de reiniciar el juego).

## Archivos / módulos afectados

- `src/shared/game-events.ts` — entrada del catálogo.
- `src/main/game-events/detectors/rocket-league.ts` (nuevo), `rocket-league-config.ts` (nuevo),
  `src/main/game-events/index.ts` — fábrica de detectores.
- `src/shared/ipc.ts`, `src/main/ipc.ts`, `src/preload/` — dos llamadas: estado y activar.
- `src/renderer/views/ajustes/ClipsAutomaticos.tsx` — estado y botón.
- Tests: `src/main/__tests__/game-events-rocket-league.test.ts`, catálogo y UI.

## Decisiones y alternativas consideradas

- **TCP (49123) frente a WebSocket (49124):** TCP con `node:net`, sin dependencias. Los clientes
  comunitarios confirman el formato (JSON concatenado).
- **`TAStatsAPI.ini` del usuario frente a `DefaultStatsAPI.ini` del juego:** el del usuario sobrevive
  a las actualizaciones y a «Verificar archivos» de Epic, y no necesita administrador.
- **Escribirlo solo con un botón:** es la configuración de otra aplicación; no se toca sin pedirlo.
- **`PacketSendRate=10`:** basta para saber quién es el jugador y es barato (el tope es 120).

## Riesgos

- Que el juego no lea `TAStatsAPI.ini` desde la carpeta del usuario. Se verifica arrancando el juego
  y comprobando que escucha en el puerto; si no, el botón escribiría en la carpeta del juego (sigue
  sin necesitar administrador en `E:\EpicGames`) y se documenta.
- Nombres de `EventName` no documentados por completo: se validan con una partida real; los
  desconocidos acabados en `Goal` cuentan como gol.
- Bug abierto del perfil por proceso: no aplica (los eventos solo llegan con la partida cargada).

---

**Estado:** ✅ aprobado el 2026-10-13 por instrucción directa del owner («haz la rama de Rocket League»)
