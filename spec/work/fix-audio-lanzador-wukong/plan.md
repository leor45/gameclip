# Plan — Los clips de Black Myth: Wukong salen sin audio del juego

> **Este plan es un contrato.** Se propone y se espera el OK del owner antes de escribir código.
> Aprobado, el alcance queda fijo: lo nuevo lleva su propio spec/plan.

## Enfoque

1. `src/shared/games.ts`: un helper puro `executableRank(exe)`. Devuelve `1` si la clave termina en
   `-win64-shipping` o `-wingdk-shipping` (el binario real de un juego de Unreal) y `0` en cualquier
   otro caso.
2. `src/main/capture/game-detector.ts`, en `keepExecutables` (pasa a llamarse
   `chooseExecutables`):
   - Para cada juego que devuelve `findRunningGamesMatch`, se buscan los **candidatos**: los procesos
     vivos que se resuelven como ese juego. Se usa el mismo criterio que el pegajoso actual,
     `findRunningGamesMatch([exe], ctx)[0]?.name === juego`.
   - Se elige el candidato de **mayor rango**. A igual rango gana el exe ya confirmado, si sigue vivo
     (el pegajoso de hoy). Si no hay uno confirmado, gana el primero en el orden de `tasklist` (el
     comportamiento de hoy).
   - `setChanged` no cambia: el relevo `b1.exe → b1-win64-shipping.exe` emite `games-changed` una
     vez, y el manager re-apunta vídeo y audio en caliente con lo que ya trae D4-BUG-1, sin rebuild
     ni cortar la grabación.
3. Tests:
   - `src/shared/__tests__/games.test.ts` para el rango.
   - `src/main/__tests__/game-detector.test.ts`: un `describe` nuevo con los criterios del spec.
     Primero en **rojo** contra el código actual.
4. E2E en máquina real, con el truco de siempre del juego falso con `tasklist`: copiar `powershell.exe` como
   `b1.exe` y como `b1-Win64-Shipping.exe` y lanzarlos ocultos (el índice ya tiene las dos claves).
   Después se comprueba en el log de libobs el `executable:` de `gameclip-app-…`. Si el owner quiere
   confirmarlo con el juego real, se graba un clip de Wukong y se revisa la pista 2.
5. Integración con el auto-clip: con los gates verdes, `fix/audio-lanzador-wukong` se mergea
   (`--no-ff`) en `integracion/eventos-auto-clip`, y allí corren otra vez los gates y el selftest.
   El merge a `main` y el release van juntos y solo con el OK del owner.

## Archivos / módulos afectados

- `src/shared/games.ts`: `executableRank` (+ su test).
- `src/main/capture/game-detector.ts`: la elección de ejecutable por juego (+ su test).
- `spec/constitution/roadmap.md`: entrada del fix.

## Decisiones y alternativas consideradas

- **Rango por nombre (`-Win64-Shipping`)** frente a **«el proceso que tiene ventana»**: la ventana
  sería más general, pero obliga a enumerar ventanas en cada sondeo de 3 s (otro proceso de
  PowerShell o una librería nativa), y un anti-cheat puede ocultar la ventana a un proceso sin
  firmar. El sufijo de Unreal es determinista, barato y cubre a todos los afectados que conocemos.
  Lo demás queda fuera del alcance (ver spec).
- **En el detector, no en `findRunningGamesMatch`:** la función pura y sus llamadores siguen igual,
  como en D4-BUG-1, y la decisión con estado («qué exe tenía confirmado») sigue en un solo sitio.
- **Rango en vez de una lista negra de stubs (`b1.exe`):** una lista solo arreglaría Wukong. El
  rango arregla toda la familia sin mantener nombres a mano.
- **No se toca el audio:** el fallo es de a qué proceso se apunta, no de la fuente. Con el exe
  correcto, `wasapi_process_output_capture` reintenta solo hasta que aparece la ventana. Eso ya se
  verificó en la sesión de Helldivers 2, comentada en `retryAimGameWindow`.

## Riesgos

- Un juego cuyo `*-Win64-Shipping.exe` sea un proceso auxiliar y el audio salga del stub: no se
  conoce ninguno. Unreal siempre renderiza y suena en el binario Shipping.
- Se añade una emisión del detector por cada relevo a Shipping: el manager solo re-apunta, sin
  rebuild ni grabación de por medio (mismo riesgo que ya se aceptó en D4-BUG-1).

---

**Estado:** ✅ aprobado el 2026-10-29
