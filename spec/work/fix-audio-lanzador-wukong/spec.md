# Spec — Los clips de Black Myth: Wukong salen sin audio del juego

**Tipo:** Fix
**Rama:** `fix/audio-lanzador-wukong`
**Fecha:** 2026-10-29

## Problema / Objetivo

En Black Myth: Wukong los clips salen **sin el audio del juego** (con el audio por apps, el modo por
defecto). El vídeo sí se graba. Pasa en todas las versiones desde la v0.9.8; no lo introdujo
`integracion/eventos-auto-clip`, aunque el arreglo saldrá en el mismo release.

Wukong arranca dos procesos que siguen vivos **toda la sesión**:

- `b1.exe`: el stub de Steam. No tiene ventana ni emite audio.
- `b1-Win64-Shipping.exe`: el juego real (ventana, render y audio).

El índice de launchers resuelve los dos como «Black Myth: Wukong».

**Causa raíz:** el detector se queda con el **primer** ejecutable que ve de cada juego, y desde
`fix/juego-cambia-de-exe` (D4-BUG-1, commit `6b393b1`) ese ejecutable es **pegajoso** mientras siga
vivo (`GameDetector.keepExecutables`). `b1.exe` aparece antes y no se cierra nunca, así que la
captura de audio por proceso queda apuntada a él toda la sesión. Como no tiene ventana, la fuente no
engancha nada y la pista del juego sale muda. El spec de D4-BUG-1 dejó este caso fuera de forma
explícita: *«un lanzador que sigue vivo toda la sesión junto al exe real… es otra tarea»*.

Evidencia (log de libobs del 2026-10-29):

```
[win-wasapi: 'gameclip-app-b1.exe'] executable: b1.exe
WASAPI: Device '' failed to start (source: gameclip-app-b1.exe)
[game-capture: 'gameclip-game'] attempting to hook fullscreen process: b1-Win64-Shipping.exe → Hooked GL
```

El vídeo se salva de rebote: sin ventana de `b1.exe` que apuntar, el game capture cae a
`any_fullscreen` y engancha al exe real.

Afecta igual a cualquier juego de Unreal cuyo stub siga vivo junto al `*-Win64-Shipping.exe`.
En el índice de esta máquina ya hay varios con esa forma: Stellar Blade (`sb`), DQ7R, 2XKO (`lion`)
y The Outer Worlds.

## Alcance

**Dentro:**
- Detector: cuando corren a la vez varios ejecutables del **mismo juego**, se prefiere el binario
  real de Unreal (`*-Win64-Shipping.exe` / `*-WinGDK-Shipping.exe`) aunque el otro siga vivo.
- El pegajoso de D4-BUG-1 se mantiene **entre ejecutables del mismo rango** (sin parpadeo), pero ya
  no impide **subir** de un stub al binario real.
- Tests de regresión en el detector (rojo → verde).
- El re-apuntado en caliente del vídeo y del audio, al cambiar el exe, ya existe (D4-BUG-1): no
  cambia.

**Fuera (explícito):**
- Stubs que no son de Unreal y siguen vivos junto al exe real: harían falta otras señales (ventana,
  consumo de GPU o audio), y eso es otra tarea.
- `findRunningGamesMatch` y sus otros llamadores: sin cambios.
- Cambiar qué ejecutables entran en el índice de launchers (`b1.exe` sigue indexado).

## Criterios de aceptación

- [x] `b1.exe` y `b1-Win64-Shipping.exe` vivos a la vez (en cualquier orden de `tasklist`) → el
      juego se reporta con `b1-win64-shipping.exe`.
- [x] Primero solo `b1.exe` y luego aparece el Shipping → una emisión con `b1.exe` y otra con
      `b1-win64-shipping.exe`. No se vuelve a `b1.exe` mientras viva el Shipping.
- [x] Se cierra el Shipping y sigue `b1.exe` → se vuelve a `b1.exe` (comportamiento de siempre).
- [x] Los casos de D4-BUG-1 (`stub.exe`/`real.exe`, sin Shipping) siguen pegajosos: la suite
      existente queda verde.
- [ ] Manual con el juego real (o el E2E con procesos falsos): el log de libobs muestra
      `executable: b1-win64-shipping.exe` y la pista del juego del clip tiene audio.
- [x] Gates verdes: type-check · lint · tests.
