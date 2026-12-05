# Spec — Clips automáticos por eventos de juego (kills, victorias, extracciones)

**Tipo:** Feature
**Rama:** `feature/eventos-auto-clip`
**Fecha:** 2026-10-13

## Problema / Objetivo

Hoy un clip solo se guarda a mano (atajo, botón de mando o barra). Medal y NVIDIA guardan solos los
momentos buenos (kills, multi kills, victorias). La meta es que GameClip haga lo mismo en los
juegos competitivos que juega el owner: **Fortnite, Valorant, League of Legends y ARC Raiders**.
La configuración va en **Ajustes → Grabación**: por juego, qué eventos disparan el clip.

En Ajustes cada juego muestra **todos** sus eventos con una casilla; ✅ = activado por defecto.

| Juego | Eventos (✅ = activado por defecto) |
|---|---|
| Fortnite | eliminación · doble kill ✅ · multi kill ✅ · Victoria Magistral ✅ · eliminado |
| Valorant | kill · 2K · 3K ✅ · 4K ✅ · Ace ✅ · kill con cuchillo ✅ · clutch 1vX (X ≥ 2) ✅ · Spike plantada · Spike desactivada · victoria ✅ · muerte · asistencia |
| League of Legends | kill · doble kill · triple kill ✅ · quadra kill ✅ · pentakill ✅ · Ace · robo de Barón ✅ · robo de Dragón ✅ · muerte |
| ARC Raiders *(otra rama)* | kill · doble kill · multi kill · extracción conseguida |

Valorant, cómo se deriva cada evento del `match-details`: los multi kills son kills del jugador en
la **misma ronda**. El Ace son las 5 kills al equipo rival en una ronda. El cuchillo, una kill con
`finishingDamage` cuerpo a cuerpo. El clutch: el jugador queda solo vivo de su equipo con ≥ 2
rivales vivos y su equipo gana la ronda (`roundResults`). La Spike sale de `bombPlanter`/
`bombDefuser` y sus tiempos de ronda. La victoria es el último tramo de la ronda final si gana su
equipo. **No disponibles con fiabilidad:** kill a la cabeza (la API agrega los headshots por ronda,
no por kill) y kill con la habilidad definitiva.

## Contexto — cómo lo hace Medal (investigación del 2026-10-13)

Análisis **estático** de Medal 2629.2224.1 instalado en el PC del owner: se descompiló el grabador
(`MedalEncoder.exe`, .NET) con ILSpy en una carpeta temporal fuera del repo. REA no pudo con el
ensamblado (supera su límite de 64 MB de metadatos). **No se copia código de Medal**: solo se
anotan qué fuentes de datos usa, que son públicas o del propio juego.

Medal tiene dos modos de detección (`EventDetectionType`): **`RealTime`** y **`PostMatch`**.

| Juego | Modo | Fuente de los eventos |
|---|---|---|
| **League of Legends** | En vivo | API **oficial** Live Client Data: `https://127.0.0.1:2999/liveclientdata/eventdata?eventID=N`, sondeo cada 500 ms. Trae `ChampionKill`, `Multikill` (con `KillStreak` 2–5), `Ace`, robos de Barón/Dragón… |
| **Valorant** | Post-partida | `ShooterGame.log` (`%LOCALAPPDATA%\VALORANT\Saved\Logs`) solo para inicio/fin de partida y de ronda (`Loopstate … INGAME`, `AShooterGameState::OnRoundEnded`). Al acabar, pide **`pd.<shard>.a.pvp.net/match-details/v1/matches/<id>`** con los tokens del cliente local de Riot (`lockfile`). Esa respuesta trae cada kill con `roundTime`/`gameTime`, y de ahí se calculan los 2K…Ace |
| **Fortnite** | Post-partida | Archivo de repetición `%LOCALAPPDATA%\FortniteGame\Saved\Demos\*.replay`. Lo vigila hasta que pasa de «en vivo» a «completo» y lo parsea (parser de replays de Unreal, `GameEventParser.exe`): eliminaciones, Victoria Magistral y disparos largos. Doble/multi kill = kills agrupadas en una ventana de tiempo |
| **ARC Raiders** | — | **Medal no detecta eventos** de ARC Raiders: solo lee su sensibilidad de ratón. El juego no escribe log propio; solo el `discord.log` de Rich Presence (`"En una ronda"` / `"En Speranza"`), que marca inicio/fin de incursión pero **no** kills ni extracción |

Mecánica común: los eventos de una misma racha se agrupan (ventana de **4 s**) y el clip es
`[primer evento − 4 s, último evento + 4 s]`, con un máximo de **2 min**. En post-partida el clip se
corta **después** de la partida, sobre una grabación que cubre la partida entera.

**Consecuencia para GameClip:** el búfer de repetición actual (RAM, decenas de segundos) basta para
los eventos **en vivo** (LoL), pero **no** para los de post-partida (Valorant, Fortnite). Para esos
hace falta grabar la partida a un temporal en disco y recortar al final.

**Seguridad anti-cheat:** ninguna fuente toca el proceso del juego (sin leer memoria y sin inyectar
nada): son HTTP local o remoto, archivos que el juego escribe y logs. Los endpoints `pd`/`glz` de
Valorant **no son oficiales** (los usan Medal, tracker.gg y otros), pero son peticiones HTTP con la
sesión del propio usuario, no algo que vea Vanguard.

**Qué se puede probar en el PC del owner:** Fortnite está instalado y hay `.replay` antiguos en
`Demos` (sirven de datos de prueba). **Valorant y LoL no están instalados**, aunque sí TFT y 2XKO.
ARC Raiders sí está instalado.

## Alcance

**Dentro (esta rama):**
- Motor común de eventos: modelo `evento de juego` → agrupación por racha → clip con márgenes.
- Ajustes → Grabación: interruptor general «Clips automáticos» y, por juego soportado, qué eventos
  disparan el clip (casillas). Los valores por defecto son los del owner (tabla de arriba).
- **Ruta en vivo** sobre el búfer de repetición actual + detector de **League of Legends**.
- **Ruta post-partida**: grabación de la partida a un temporal y recorte de los clips al terminar,
  con el ffmpeg que ya usa el editor. El temporal se borra siempre.
- Detector de **Fortnite** (repetición) y detector de **Valorant** (log + match-details).
- Los clips automáticos llegan a la biblioteca como cualquier clip, con el nombre del evento.

**Fuera (explícito):**
- **ARC Raiders.** Sin API, sin log y sin soporte en Medal, la única vía es la detección visual
  (reconocer en los fotogramas el aviso de kill o la pantalla de extracción). Es otra pieza, con su
  propio spec/plan: `feature/eventos-arc-raiders`.
- Juegos que no estén en la lista (CS2, Dota 2, Rocket League…): se podrán añadir después sobre el
  mismo motor, cada uno con su spec.
- Filtros visuales, highlights de NVIDIA y métricas: descartados o en otra rama.
- Subir clips o metadatos a ningún servidor (Medal sube la partida a su backend; nosotros no).

## Criterios de aceptación

- [ ] En Ajustes → Grabación aparece «Clips automáticos» con un bloque por juego soportado y sus
      eventos, persistido como el resto de ajustes.
- [ ] LoL: un `Multikill` con `KillStreak = 3` del jugador activo produce **un** clip «Triple kill»
      que cubre las 3 kills con márgenes (test con servidor falso en el puerto 2999).
- [ ] Fortnite: una repetición real de `Demos` produce los eventos esperados y, sobre una grabación
      de partida, los clips recortados en los tiempos correctos (test con el `.replay` real del PC).
- [ ] Valorant: un `match-details` de ejemplo produce kills, 2K…Ace y victoria con tiempos absolutos
      correctos (test con JSON de fixture; E2E pendiente al no tener Valorant instalado).
- [ ] Desactivar un evento o el interruptor general hace que no se genere su clip.
- [ ] Ninguna partida deja temporales en disco, aunque la app se cierre a mitad (integrado con la
      limpieza de temporales que ya existe).
- [ ] Ningún detector abre el proceso del juego ni inyecta nada en él.
- [ ] Type-check, lint y tests en verde.
