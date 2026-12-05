# Tasks — Clips automáticos de Rocket League

Pasos pequeños y verificables. Una tarea a la vez; marcar al completar.

## Implementación

- [x] 1. Comprobar en la instalación del owner el `.ini` real de la Stats API (`Port=49123` TCP,
      `WebPort=49124`, `PacketSendRate=0`) y la carpeta de ajustes del usuario (`TA*.ini` en
      `Documentos\My Games\Rocket League\TAGame\Config`).
- [x] 2. Catálogo: entrada `Rocket League` (`live`) con 14 eventos y requisito de activación.
- [x] 3. Detector: cliente TCP con reconexión, separador de JSON concatenado, `Data` en texto, voto
      del jugador por `Target`, mapeo de `GoalScored` / `StatfeedEvent` / `MatchEnded`, deduplicado.
- [x] 4. Configuración: estado (usuario sobre instalación) y activar escribiendo `TAStatsAPI.ini`
      sin perder lo que hubiera. Instalación localizada por el índice de juegos.
- [x] 5. IPC (`games.rocketLeagueStatus`, `games.enableRocketLeagueApi`) y UI: estado y botón en el
      desplegable de Rocket League.

## Tests unitarios (obligatorios)

- [x] Separador: objetos pegados, partidos entre paquetes, llaves dentro de cadenas, objeto corrupto.
- [x] Jugador por voto (sin contar repeticiones), gol, asistencia, statfeed propio y ajeno,
      duplicado < 1 s, victoria / derrota, partida nueva.
- [x] `.ini`: el real de la instalación, crear, actualizar respetando secciones, `Port` y saltos.
- [x] Detector contra un **socket TCP real** con el flujo partido en dos escrituras y `Data` en texto.
- [x] UI: botón con la API apagada, aviso de reinicio, sin botón si ya estaba activa.

## Verificación (gates)

- [x] Type-check verde (`npm run typecheck`)
- [x] Lint verde (`npm run lint`)
- [x] Tests verdes (`npm run test`) — 1686
- [ ] Comprobación manual: con permiso del owner, activar la API, arrancar Rocket League y jugar una
      exhibición contra bots: el juego escucha en 49123 con `TAStatsAPI.ini` del usuario, los nombres
      reales de `EventName` y que los clips salgan.

## Cierre

- [x] Aprobación del owner (2026-12-05)
- [x] Merge a `main` con `--no-ff` y rama borrada (`git branch -d`) — publicado en v1.1.0
- [x] `spec/constitution/roadmap.md` actualizado
