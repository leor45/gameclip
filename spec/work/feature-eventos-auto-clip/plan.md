# Plan — Clips automáticos por eventos de juego

> **Este plan es un contrato.** Se propone y se espera el OK del owner antes de escribir código.
> Aprobado, el alcance queda fijo: lo nuevo lleva su propio spec/plan.

## Enfoque

Tres capas, de abajo arriba:

1. **Detectores** (`src/main/game-events/detectors/<juego>.ts`). Cada uno se activa cuando el
   detector de juegos actual ve el proceso de su juego y emite `GameEvent { juego, tipo, instante,
   partidaId }`. No saben nada de clips. Dos tipos:
   - **En vivo** (LoL): emite al momento.
   - **Post-partida** (Fortnite, Valorant): emite `inicioPartida`, luego `finPartida` y, después, el
     lote de eventos con sus instantes reales.
2. **Motor** (`src/main/game-events/engine.ts`, lógica pura y testeable). Filtra por los ajustes del
   juego, agrupa en rachas (ventana de 4 s), deriva doble/multi kill donde el juego no lo da hecho
   (Fortnite) y calcula `[inicio − margen, fin + margen]`, con un máximo de 2 min. El evento que da
   nombre al clip es el de más prioridad de la racha (p. ej. «Pentakill» por encima de «Kill»).
3. **Salida** (en `src/main/capture/`):
   - **En vivo:** espera al margen posterior y guarda el búfer de repetición. Luego recorta del
     guardado solo el tramo de la racha (el búfer suele ser más largo que la racha).
   - **Post-partida:** al llegar `inicioPartida`, arranca una **grabación de partida a un temporal**
     en paralelo al búfer, como segunda salida de libobs. En `finPartida` la cierra. Con el lote de
     eventos, recorta cada clip con ffmpeg (copia de stream, sin recodificar) y borra el temporal.
     Si el juego se cierra sin `finPartida`, se descarta el temporal.

Los ajustes van en `CaptureSettings` (`autoClips: { enabled, juegos: { [juego]: { [evento]: bool } } }`)
con su normalizador, como el resto, y la UI en `Grabacion.tsx`: un bloque «Clips automáticos» con un
desplegable por juego y casillas por evento.

### Detectores concretos

- **LoL:** sondeo de `https://127.0.0.1:2999/liveclientdata/eventdata?eventID=N` cada 500 ms con
  certificado autofirmado aceptado **solo para 127.0.0.1:2999**. El jugador sale de
  `/activeplayer`. Se toman `ChampionKill` y `Multikill` (2–5) del jugador. La API es oficial y
  pública.
- **Valorant:** cola del `ShooterGame.log` para `INGAME`/fin de partida y el `matchId`. Al acabar,
  `lockfile` → tokens locales → `match-details` (con reintentos, como Medal: el servidor tarda en
  publicarlo). De ahí salen todos los eventos de la tabla del spec: kill, 2K–Ace, cuchillo, clutch,
  Spike, victoria, muerte y asistencia.
  El instante absoluto se ancla en el inicio de partida que marca el log.
- **Fortnite:** vigilar `Demos` hasta que la repetición pase a completa. Se parsea con un **helper
  .NET propio** (`native/gc-fortnite-replay/`) sobre **FortniteReplayDecompressor**, la librería MIT
  que usa el propio Medal. El helper emite JSON por stdout (eliminaciones del jugador, victoria,
  duración), igual que `gc-perf-sensors`. Requisito para el usuario: tener activada en Fortnite la
  grabación de repeticiones (se avisa en Ajustes).

## Invariantes de grabación (no reabrir bugs conocidos)

Petición expresa del owner: esto toca la grabación y no puede reabrir lo que ya se arregló ni
crear bugs nuevos. Cada regla sale de un arreglo previo y lleva su test en `capture-manager.test.ts`:

1. **Codificador propio para la salida «partida»** (`fix/grabacion-espera-keyframe`): compartirlo
   haría que empezara a mitad de GOP.
2. **Ningún rebuild ni teardown destruye una salida con datos** (`fix/rebuild-durante-grabacion`,
   `fix/grabacion-al-salir`): antes de reconstruir o cerrar, el segmento de partida se **para y se
   espera su `wrote`**. El estado se mira dentro de la tarea encolada, no al encolar.
3. **La partida no toca el estado visible ni `bufferRunning`** (`fix/grabacion-caminos-de-error`): no
   cambia `status.state` (sigue `buffering`/`recording`). Un fallo de la salida de partida solo
   desactiva los clips automáticos de esa partida y se registra en el log: nunca deja el búfer o la
   grabación manual en un estado falso.
4. **Todo pasa por `queueTask`**: arrancar o parar la partida, guardar clips en vivo y recortar
   comparten la cola con grabar, parar, guardar replay y rebuild.
5. **El teardown suelta la salida y su codificador** (`fix/fuga-fuentes-video-en-rebuild`). No se
   crean fuentes nuevas: la salida cuelga de la misma escena y del mismo mixer, así que el reparto de
   pistas de audio no cambia (`fix/audio-video-source-bleed`).
6. **Protección del overlay**: con la salida de partida activa también se está capturando, y el
   overlay de rendimiento queda excluido igual que con el búfer o la grabación
   (`feature/overlay-proteccion-selectiva`).
7. **Temporales invisibles y efímeros** (`fix/temporales-en-biblioteca`, `fix/limpieza-temporales-cierre-sucio`):
   prefijo `.gameclip-` y carpeta propia que la biblioteca no escanea. Se vacía al arrancar (por un
   cierre sucio) y al terminar cada partida.
8. **Modo `off` = ninguna salida**: sin búfer ni partida. Con grabación manual el búfer está parado
   (`feature/buffer-pausado-al-grabar`): un evento en vivo en ese rato no guarda nada (igual que
   `replay-skipped`), y la grabación de partida no se ve afectada.
9. **Rutas de clip por el mismo camino de siempre** (`finishSavedClip` → `relocateSavedFile`), para que
   el catálogo no duplique por separadores (`fix/biblioteca-clips-duplicados`).
10. **Sin juego en primer plano, nada**: la partida solo graba mientras el perfil de captura es
    `game`. Si el perfil cambia (por ejemplo, el juego se cierra), el segmento se cierra.

## Archivos / módulos afectados

- `src/main/game-events/` (nuevo) — `engine.ts`, `types.ts`, `detectors/{lol,valorant,fortnite}.ts`.
- `src/main/capture/manager.ts` — guardar un clip con tramo concreto y la grabación de partida
  temporal (segunda salida).
- `src/main/capture/obs.ts` — salida de grabación adicional que conviva con el búfer.
- `src/main/export/` — recorte por tramo con copia de stream (reutiliza `ffmpeg-args`/`spawn`).
- `src/main/temp-cleanup.ts` — los temporales de partida entran en la limpieza al arrancar.
- `src/shared/capture.ts` — ajustes `autoClips` + normalizador + valores por defecto.
- `src/renderer/views/ajustes/Grabacion.tsx` — bloque «Clips automáticos».
- `native/gc-fortnite-replay/` (nuevo) — helper .NET del parser de Fortnite + firmado como el resto
  de helpers (ver build firmado).
- Tests en `src/main/__tests__/` y `src/shared/__tests__/`.

## Decisiones y alternativas consideradas

- **Grabar la partida a disco solo durante la partida** frente a un búfer RAM de 40 min: en RAM serían
  varios GB. Medal hace lo mismo (sesión completa y recorte posterior).
- **Helper .NET con FortniteReplayDecompressor** frente al npm `fortnite-replay-parser`: el paquete
  npm no se actualiza desde 2023 y Fortnite cambia el formato de red a menudo. La librería .NET es la
  que mantiene viva Medal.
- **Valorant por `match-details` (post-partida)** frente a detección en vivo: Riot no da eventos en
  vivo y el log no trae kills. Es lo mismo que hace Medal.
- **Sin ARC Raiders en esta rama**: solo admite detección visual, que es otra pieza (otra rama).
- **Sin leer memoria ni inyectar en el juego**: la regla que mantiene el riesgo de ban en cero.

## Riesgos

- **Dos codificaciones a la vez durante la partida** (búfer + partida): con NVENC, AMF o QSV el coste
  es pequeño, pero con x264 (CPU) se duplica. No se comparte codificador (invariante 1). Solo corre
  durante partidas de Fortnite y Valorant con algún evento activado, y se mide en el E2E.
- **Bug abierto del menú de LoL** (perfil por proceso, clip negro en el cliente): no lo empeora, pero
  un clip automático de LoL fuera de partida saldría igual de negro. Los eventos de LoL solo existen
  dentro de la partida, que sí graba bien.
- **El helper de Fortnite necesita el SDK de .NET para compilarse** (en el PC solo hay runtimes 8 y
  3.1) y puede no leer bien las repeticiones nuevas. La tarea 1 es una prueba con un `.replay` real
  antes de construir nada encima.
- **Valorant y LoL no se pueden probar E2E aquí** (no están instalados). Se cubren con fixtures y un
  servidor falso; la verificación real queda en «Verificación pendiente» del roadmap hasta que el
  owner los instale.
- **Los endpoints de Valorant no son oficiales**: Riot puede cambiarlos. El detector degrada a «sin
  clips» sin romper nada.
- Los `.replay` de `Demos` son de marzo: puede que la grabación de repeticiones esté desactivada en
  Fortnite y haya que activarla para probar.

---

**Estado:** ✅ aprobado el 2026-10-13 (ARC Raiders aparte, en su propia rama)
