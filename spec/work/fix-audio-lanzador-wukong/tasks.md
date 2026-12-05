# Tasks — Los clips de Black Myth: Wukong salen sin audio del juego

## Implementación

- [x] 1. `executableRank` en `src/shared/games.ts` (binario real de Unreal = 1, resto = 0).
- [x] 2. `GameDetector.chooseExecutables` (antes `keepExecutables`): primero el rango y, a igual
      rango, el pegajoso de D4-BUG-1.

## Tests unitarios (obligatorios)

- [x] Regresión (en rojo antes del arreglo): `b1.exe` y Shipping juntos desde el primer sondeo, en
      cualquier orden → Shipping.
- [x] Regresión: del stub sube al Shipping con el stub vivo y no vuelve a bajar (ni con otro orden ni
      con otra capitalización).
- [x] Cerrado el Shipping con el stub vivo → vuelve al stub.
- [x] Sufijo de Game Pass (`-WinGDK-Shipping`).
- [x] `executableRank`: sufijos válidos, rutas, mayúsculas y nombres parecidos que no cuentan.
- [x] Los tests de D4-BUG-1 (pegajoso entre `stub`/`real`) siguen verdes sin cambios.

## Verificación (gates)

- [x] Type-check verde (`npm run typecheck`)
- [x] Lint verde (`npm run lint`)
- [x] Tests verdes (`npm run test`): 1575/1575, con Node 22. El Node global está en la 24 y el
      `better-sqlite3` de Node se compiló para la 22; es un problema del entorno, no del fix.
- [x] Comprobación manual: detector real con `tasklist` y el índice real, procesos falsos `b1.exe` →
      `b1-Win64-Shipping.exe` → emite `b1.exe` y después `b1-win64-shipping.exe`.
- [x] Comprobación del owner (2026-12-05): clip de Wukong con audio en la pista del juego (en la rama de pruebas
      con los clips automáticos).

## Cierre

- [x] Merge `--no-ff` en la rama de pruebas junto con los clips automáticos.
- [x] Aprobación del owner (2026-12-05)
- [x] Merge a `main` con `--no-ff` y rama borrada (`git branch -d`) — publicado en v1.1.0
- [x] `spec/constitution/roadmap.md` actualizado
