# Tasks — Clips automáticos por eventos de juego

Pasos pequeños y verificables. Una tarea a la vez; marcar al completar.

## Implementación

- [x] 1. Prueba del parser de Fortnite: FortniteReplayReader 3.1.0 (MIT, .NET 10) lee las 100
      repeticiones del PC (sept. 2026). El dueño se identifica por el ID de Epic del log, no por
      `IsReplayOwner` (falta en la mayoría). En solitario sus eliminaciones cuadran con `Stats.Eliminations`; en equipos difieren ±1–2 (el juego
      reparte el crédito entre compañeros), así que el momento de kill es la primera acción por víctima.
- [x] 2. Catálogo compartido (`src/shared/game-events.ts`): juegos, eventos, prioridad, valores por
      defecto. Ajuste `autoClips` en `CaptureSettings` + normalizador.
- [x] 3. Motor (`src/main/game-events/engine.ts`): filtro por ajustes, agrupación por racha (4 s),
      doble/multi kill derivados, ventana del clip con márgenes y tope de 2 min, nombre por prioridad.
- [x] 4. Detector LoL (`detectors/lol.ts`): sondeo de `eventdata` + `activeplayer`, mapeo de eventos.
- [x] 5. Detector Valorant (`detectors/valorant.ts`): cola de `ShooterGame.log`, `lockfile`, tokens,
      `match-details` con reintentos → eventos (kill, 2K–Ace, cuchillo, clutch, Spike, victoria…).
- [x] 6. Helper `native/gc-fortnite-replay` (.NET 10, autocontenido, un solo exe) + script de build +
      empaquetado. Detector Fortnite (`detectors/fortnite.ts`): vigila `Demos`, espera a que la
      repetición deje de estar en vivo, llama al helper, ID de Epic desde el log.
- [x] 7. Captura: tercera salida «partida» (encoder propio, señales reetiquetadas) en `obs.ts`;
      en el manager, arrancar/parar la partida en segmentos (un rebuild cierra y reabre segmento) y
      guardar clips en vivo recortados del búfer.
- [x] 8. Recorte con ffmpeg (copia de stream) de un tramo absoluto sobre los segmentos de la partida;
      los clips van a la carpeta del juego y entran en la biblioteca con el nombre del evento.
- [x] 9. Carpeta temporal de partidas (`<salida>/.gameclip-partidas`): la biblioteca la ignora y se
      vacía al arrancar y al terminar cada partida.
- [x] 10. Cableado en `index.ts`: detectores según los juegos en ejecución, eventos → motor → manager.
- [x] 11. UI: bloque «Clips automáticos» en Ajustes → Grabación (interruptor general + desplegable por
      juego con sus casillas + aviso de requisitos: repeticiones de Fortnite).

- [x] 12. Fix encontrado en el E2E de integración: el detector de juegos da el nombre del launcher
      («Rocket League®», «VALORANT»), y con igualdad exacta el juego no se reconocía (sin detector y sin
      clips). Ahora se compara sin ®/™/© ni mayúsculas, y los clips llevan el nombre real del juego
      (misma carpeta y etiqueta en la biblioteca que sus clips manuales). Regresión en rojo primero.

## Tests unitarios (obligatorios)

- [x] Normalizador de `autoClips`: valores por defecto, eventos desconocidos fuera, juegos nuevos.
- [x] Motor: racha de 3 kills en 4 s = 1 clip con el nombre de más prioridad; kills separadas = 2
      clips; tope de 2 min; evento desactivado no genera clip.
- [x] LoL: payloads reales de la Live Client Data API (servidor falso) → eventos del jugador activo.
- [x] Valorant: líneas reales de `ShooterGame.log` y un `match-details` de ejemplo → eventos con
      tiempos absolutos (multi kills, Ace, cuchillo, clutch, Spike, victoria).
- [x] Fortnite: JSON del helper → eventos; doble/multi kill por ventana; victoria por posición 1.
- [x] Recorte: tramo que cae en un segmento, que cruza dos segmentos, que cae fuera (se descarta).
- [x] Manager: la partida no cambia el estado visible; un rebuild a mitad cierra y reabre segmento.

## Verificación (gates)

- [x] Type-check verde (`npm run typecheck`)
- [x] Lint verde (`npm run lint`)
- [x] Tests verdes (`npm run test`)
- [x] Comprobación manual: helper sobre las 100 repeticiones reales del PC (cabecera Node == helper,
      completo == recortado byte a byte); E2E `GAMECLIP_SELFTEST=match` con libobs real (graba, segmenta
      con un rebuild, convive con grabación manual y replay, recorta 3 + 1 en vivo, temporales vacíos);
      captura de la UI en la app dev por CDP.
- [ ] Verificación con LoL / Valorant reales: la harán los usuarios tras la release (roadmap).

## Cierre

- [x] Aprobación del owner (2026-12-05)
- [x] Merge a `main` con `--no-ff` y rama borrada (`git branch -d`) — publicado en v1.1.0
- [x] `spec/constitution/roadmap.md` actualizado
