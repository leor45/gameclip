import { join } from 'node:path';
import { BrowserWindow, app, dialog, globalShortcut, ipcMain, protocol, shell } from 'electron';
import Database from 'better-sqlite3-electron';
import type { CaptureSettings, CaptureStatus } from '@shared/capture';
import { SERVER_PORT } from '@shared/config';
import type { ExcludedGame, GameNameContext, RunningGameMatch } from '@shared/games';
import {
  activeExcludedNames,
  autoExclusions,
  sameExcludedGames,
  syncExcludedGames,
} from '@shared/games';
import type { HotkeyKey } from '@shared/hotkeys';
import {
  HOTKEY_ACTIONS,
  hotkeyCollisions,
  hotkeySettingsChanged,
  isHotkeyActive,
  isMouseAccelerator,
} from '@shared/hotkeys';
import { IpcEvent } from '@shared/ipc';
import { buildGameNotice } from '@shared/overlay';
import { screenshotFailureMessage } from '@shared/screenshot';
import { startApi, type ApiHandle } from '../../server/api';
import { loadOrCreateSecret } from '../../server/auth/jwt-secret';
import { ffmpegPath } from './paths';
import { loginItemSettings } from './auto-launch';
import { finalizarGrabacion, finalizarPartida, teardown } from './shutdown';
import { entornoReal, limpiarTemporales, registroEnDisco } from './temp-cleanup';
import { CaptureManager } from './capture/manager';
import type { ClipSavedInfo } from './capture/manager';
import type { DisplayInfo } from './capture/obs';
import { GameDetector } from './capture/game-detector';
import { AutoSwitcher } from './capture/auto-switcher';
import { takeAndRegisterScreenshot } from './capture/screenshot-action';
import { debeRelanzarPorHdr } from './capture/screenshot-hdr';
import { GlobalHook } from './capture/global-hook';
import { MouseHotkeys } from './capture/mouse-hotkeys';
import { PushToTalk } from './capture/push-to-talk';
import { SettingsStore } from './capture/settings-store';
import { ExportManager } from './export/manager';
import { createAutoClipService, type RocketLeaguePaths } from './game-events';
import {
  enableRocketLeagueApi,
  rocketLeagueApiStatus,
  rocketLeagueDefaultIni,
  rocketLeagueUserIni,
} from './game-events/rocket-league-config';
import type { AutoClipService } from './game-events/service';
import { GameIndexService, type InstalledGame } from './games';
import { setExcludedAndRefresh } from './games/exclusions';
import { suggestGameName } from './games/suggest';
import { ClipsRepository } from './library/clips-repository';
import { openLibraryDatabase } from './library/database';
import { getForegroundWindowTitle } from './library/foreground';
import { LibraryManager } from './library/manager';
import { migrateClipLayout } from './library/migrate-layout';
import { syncLibraryAfterSettings } from './library/settings-sync';
import { StorageManager } from './library/storage-manager';
import { MEDIA_SCHEME, MEDIA_SCHEME_PRIVILEGES } from './media-protocol';
import { OverlayController } from './overlay';
import { PerfOverlayController } from './perf-overlay';
import { PerfSampler } from './perf-metrics/sampler';
import { createSensorsReader } from './perf-metrics/sensors';
import { createPresentMonReader } from './perf-metrics/presentmon';
import { createElevatedAutoLaunch, createElevationRelaunch } from './elevated-launch';
import type { PerfSnapshot } from '@shared/perf';
import { createTray } from './tray';
import type { AppTray } from './tray';
import { createIconService } from './icons';
import { registerIpcHandlers } from './ipc';
import { UiPrompts } from './ui-prompts';

// El ffmpeg que ya trae osn (ver paths.ts): ffmpeg-static duplicaba 79 MB del mismo binario.
const ffmpegBin = ffmpegPath();

let mainWindow: BrowserWindow | null = null;
/** Preguntas del main que se hacen con un modal de la app (con el diálogo nativo de respaldo). */
const uiPrompts = new UiPrompts();
let api: ApiHandle | null = null;
let capture: CaptureManager | null = null;
let library: LibraryManager | null = null;
let storage: StorageManager | null = null;
let overlay: OverlayController | null = null;
let perfOverlay: PerfOverlayController | null = null;
let perfSampler: PerfSampler | null = null;
let tray: AppTray | null = null;
let detector: GameDetector | null = null;
/** Clips automáticos por eventos de juego (detectores por juego + recorte). */
let autoClips: AutoClipService | null = null;
let autoSwitchTimer: NodeJS.Timeout | null = null;
/** Debounce de los cambios de monitores (ver watchDisplayChanges). */
let displaysTimer: NodeJS.Timeout | null = null;
/** Suelta los listeners de `screen`: un evento tardío no debe tocar un manager ya apagado. */
let unwatchDisplays: (() => void) | null = null;
// Cerrar la ventana la oculta a la bandeja; solo 'Salir' (o quit del SO) cierra de verdad.
let quitting = false;

// El scheme de medios necesita privilegios antes de 'ready' (ver media-protocol.ts).
protocol.registerSchemesAsPrivileged([
  { scheme: MEDIA_SCHEME, privileges: MEDIA_SCHEME_PRIVILEGES },
]);

// Store único de ajustes de captura; se lee ya mismo porque la aceleración por hardware
// solo puede desactivarse ANTES de 'ready' (y de crear ventanas).
const settingsStore = new SettingsStore(join(app.getPath('userData'), 'capture-settings.json'));
if (!settingsStore.load().hardwareAcceleration) {
  app.disableHardwareAcceleration();
  console.log('[app] aceleración por hardware desactivada por ajustes');
}
// Capturas de pantalla en monitores HDR: el capturador DirectX de Chromium descarta los monitores de
// 10 bits (desaparecen de getSources()), el de GDI no y además entrega la composición ya en SDR.
// Solo se puede elegir ANTES de 'ready': la FeatureList se congela al arrancar el proceso.
if (settingsStore.load().screenshotHdrCompatibility) {
  // Único `disable-features` del repo: si se agrega otro, hay que concatenar los valores.
  app.commandLine.appendSwitch('disable-features', 'DirectXCapturer');
  console.log('[app] capturador GDI activado para capturas de pantalla (compatibilidad HDR)');
}
// Un solo hook global de teclado/ratón para el push-to-talk y los atajos de ratón.
const globalHook = new GlobalHook();
const pushToTalk = new PushToTalk(globalHook);
const mouseHotkeys = new MouseHotkeys(globalHook);

/**
 * Juegos instalados en el PC (Steam, Epic, …). Se carga del caché al instante y se refresca en
 * background al arrancar: es lo que hace que un juego se detecte solo, sin darlo de alta a mano.
 */
const gamesIndex = new GameIndexService({
  cachePath: join(app.getPath('userData'), 'games-index.json'),
  log: (msg) => console.log(msg),
  exclusions: (juegos) => sincronizarExclusiones(juegos),
});

/**
 * Lista «no son juegos»: en cada lectura de los launchers se sincroniza con la lista curada (añade
 * las apps conocidas que estén instaladas y no figuren ya —las manuales mandan— y quita las
 * automáticas desinstaladas). Devuelve los nombres activos, que el índice deja fuera.
 */
function sincronizarExclusiones(juegos: InstalledGame[]): string[] {
  const actual = settingsStore.load().excludedGames;
  const sincronizada = syncExcludedGames(actual, autoExclusions(juegos));
  if (!sameExcludedGames(actual, sincronizada)) guardarExclusiones(sincronizada);
  return [...activeExcludedNames(sincronizada)];
}

/**
 * Guarda la lista sin pasar por `CaptureManager.setSettings`: ese camino reconstruye el pipeline y
 * vacía el búfer de repetición, y esta lista cambia en segundo plano (al arrancar, al instalar algo).
 */
function guardarExclusiones(lista: ExcludedGame[]): CaptureSettings {
  const next = settingsStore.save({ excludedGames: lista });
  mainWindow?.webContents.send(IpcEvent.SettingsChanged, next);
  return next;
}

/** De dónde salen los nombres de los juegos: el índice y lo que el owner haya puesto a mano. */
function gameNames(): GameNameContext {
  return {
    customGames: settingsStore.load().customGames,
    index: gamesIndex.current(),
  };
}

// Una sola instancia viva: la segunda ejecución enfoca la ventana de la primera y se cierra. Sin
// esto, dos copias pelearían por el puerto fijo de la API (EADDRINUSE) y por el mismo encoder.
const primeraInstancia = app.requestSingleInstanceLock();
if (!primeraInstancia) app.quit();
app.on('second-instance', () => showMainWindow());

/**
 * API embebida en el main. Solo empaquetada: en desarrollo la API sigue siendo un proceso aparte
 * (`npm run dev:server`, con recarga en caliente), y si el main también escuchara, el segundo en
 * arrancar chocaría por el puerto.
 *
 * La DB va a `userData` (junto a `library.db`) y no a `server/data/`: el .exe portable se
 * descomprime en una carpeta temporal distinta en cada arranque, así que una DB junto al código se
 * perdería —usuarios y sesión— en cada ejecución.
 */
function setupApi(): void {
  const fallo = (detalle: string): void => {
    console.error('[api] no arrancó:', detalle);
    dialog.showErrorBox(
      'GameClip: la API no pudo arrancar',
      `${detalle}\n\nLa app abre igual, pero no vas a poder iniciar sesión.`,
    );
  };
  try {
    api = startApi({
      driver: Database,
      dbPath: join(app.getPath('userData'), 'auth.db'),
      // Secreto propio de la instalación: el de desarrollo es público (está en el repo).
      jwtSecret: loadOrCreateSecret(join(app.getPath('userData'), 'api-secret')),
      port: SERVER_PORT,
      onError: (err) =>
        fallo(
          err.code === 'EADDRINUSE'
            ? `El puerto ${SERVER_PORT} ya está ocupado por otro programa.`
            : err.message,
        ),
    });
  } catch (err) {
    fallo(err instanceof Error ? err.message : String(err));
  }
}

function createMainWindow(options: { hidden?: boolean } = {}): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#111318',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (!options.hidden) {
    win.on('ready-to-show', () => win.show());
  }
  win.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    mainWindow = null;
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  if (process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }
  mainWindow = win;
}

function showMainWindow(): void {
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  } else {
    createMainWindow();
  }
}

function setupCapture(): CaptureManager {
  // screen solo puede usarse tras 'ready'.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { screen } = require('electron') as typeof import('electron');
  // Tamaño en píxeles físicos + origen nativo: libobs identifica el monitor por device id
  // y sus coordenadas son físicas (nativeOrigin), no DIP.
  const displayInfo = (d: Electron.Display): DisplayInfo => ({
    width: d.size.width * d.scaleFactor,
    height: d.size.height * d.scaleFactor,
    x: d.nativeOrigin.x,
    y: d.nativeOrigin.y,
  });
  const manager = new CaptureManager(settingsStore, {
    obsDataPath: join(app.getPath('userData'), 'obs-data'),
    defaultOutputDir: join(app.getPath('videos'), 'GameClip'),
    appVersion: app.getVersion(),
    // Getter, no snapshot: es el fallback cuando el monitor elegido no está (apagado/desconectado)
    // y se consulta en cada rebuild, incluidos los que dispara un cambio de monitores.
    get primaryDisplay() {
      return displayInfo(screen.getPrimaryDisplay());
    },
    // El display a grabar (índice del ajuste); libobs recibe su tamaño real como lienzo base.
    displayByIndex: (index) => {
      const d = screen.getAllDisplays()[index];
      return d ? displayInfo(d) : null;
    },
  },
  // obs por defecto (ObsCapture); ffmpeg para el remux de nombres de pista.
  undefined,
  ffmpegBin);

  // El aviso se dispara en la TRANSICIÓN sin-juego → juego, no con cada status: el estado se emite
  // en cada cambio del buffer y el aviso reaparecería solo.
  let juegoAnterior: string | null = null;

  manager.on('status', (status: CaptureStatus) => {
    console.log('[capture]', JSON.stringify(status));
    mainWindow?.webContents.send(IpcEvent.CaptureStatusChanged, status);
    overlay?.setRecording(status.state === 'recording');
    tray?.setRecording(status.state === 'recording');
    // Segunda vía de calificación de los FPS: el juego detectado muestra su contador aunque corra
    // en ventana normal (un emulador). Va por el ejecutable, que es lo que PresentMon reporta en su
    // columna `Application`; `detectedGame` es el nombre visible y no serviría para cruzarlo.
    perfSampler?.setDetectedGame(manager.activeGameExecutable());

    if (status.detectedGame && !juegoAnterior) {
      const aviso = buildGameNotice(manager.getSettings());
      if (aviso) overlay?.showNotice(aviso);
    }
    juegoAnterior = status.detectedGame;
  });
  // Los ajustes guardados se empujan al renderer (el sidebar refleja el límite al instante).
  // Va sobre el evento del manager, no sobre el handler IPC: así notifica cualquier vía de
  // guardado del main, no solo la que viene de la UI.
  manager.on('settings', (settings: CaptureSettings) =>
    mainWindow?.webContents.send(IpcEvent.SettingsChanged, settings),
  );
  manager.on('clip-saved', () => overlay?.showToast('Clip guardado ✓'));
  // Atajo de replay (o botón del mando) durante una grabación manual: el buffer está parado.
  manager.on('replay-skipped', () => overlay?.showToast('Ya estás grabando'));

  registerHotkeys(manager);
  watchDisplayChanges(screen, manager);
  return manager;
}

/**
 * Espera antes de avisar al manager de un cambio de monitores. Encender o apagar una pantalla
 * dispara varios eventos seguidos y Windows reporta geometrías intermedias mientras la topología se
 * asienta; sin la espera se reconstruiría el pipeline dos veces (y cada rebuild vacía el búfer).
 */
const DISPLAY_CHANGE_DEBOUNCE_MS = 2000;

/**
 * Cambios de monitores → `manager.displaysChanged()`. Hace falta porque el pipeline resuelve el
 * display objetivo al construirse: con el monitor seleccionado apagado al arrancar, la captura se
 * quedaba clavada en el fallback aunque la pantalla se encendiera después. El manager decide si el
 * display objetivo cambió de verdad; aquí solo se le avisa.
 */
function watchDisplayChanges(screen: Electron.Screen, manager: CaptureManager): void {
  const alCambiar = (): void => {
    if (displaysTimer) clearTimeout(displaysTimer);
    displaysTimer = setTimeout(() => {
      displaysTimer = null;
      // Los avisos se recolocan solos al aparecer; esto es para el que ya está en pantalla.
      overlay?.reposition();
      void manager
        .displaysChanged()
        .catch((err) => console.error('[capture] reasignar el monitor falló:', err));
    }, DISPLAY_CHANGE_DEBOUNCE_MS);
    displaysTimer.unref?.();
  };
  screen.on('display-added', alCambiar);
  screen.on('display-removed', alCambiar);
  screen.on('display-metrics-changed', alCambiar);
  unwatchDisplays = () => {
    screen.removeListener('display-added', alCambiar);
    screen.removeListener('display-removed', alCambiar);
    screen.removeListener('display-metrics-changed', alCambiar);
  };
}

// Biblioteca: si la DB no abre (p. ej. faltó el prebuild ABI-Electron), la app sigue sin
// catálogo y el renderer recibe el error al llamar a la API.
function setupLibrary(
  manager: CaptureManager,
): { lib: LibraryManager; storage: StorageManager } | null {
  try {
    const db = openLibraryDatabase(join(app.getPath('userData'), 'library.db'));
    const repo = new ClipsRepository(db);
    const lib = new LibraryManager(repo, {
      thumbnailsDir: join(app.getPath('userData'), 'thumbnails'),
      gameNames,
    });
    const stor = new StorageManager(lib, { trashItem: (path) => shell.trashItem(path) });

    const aplicarLimite = (protectPath?: string): void => {
      void stor
        .enforceLimit(manager.getSettings(), { protectPath, outputDir: manager.outputDir() })
        .catch((err) => console.error('[storage] auto-borrado falló:', err));
    };

    manager.on('clip-saved', (info: ClipSavedInfo) => {
      // El límite se aplica después de registrar, para que el clip nuevo cuente y no se borre.
      void lib
        .registerSavedClip(info.filePath, info.source, info.game)
        .then(() => aplicarLimite(info.filePath))
        .catch((err) => console.error('[storage] auto-borrado falló:', err));
    });
    // Bajar el límite o activar el auto-borrado desde Ajustes limpia de inmediato. Y si el owner
    // acaba de renombrar un juego, sus clips ya grabados se re-etiquetan con el nombre nuevo.
    manager.on('settings', () =>
      syncLibraryAfterSettings({ library: lib, capture: manager, aplicarLimite }),
    );
    lib.on('changed', () => mainWindow?.webContents.send(IpcEvent.LibraryChanged));

    // Antes del primer escaneo: lo que quedó suelto en la raíz pasa al layout por juego. Después
    // de migrar, el reconcile ve los archivos ya en su sitio y no los da de alta por duplicado.
    // Ni la migración ni el escaneo pueden dejar la app sin catálogo (antes, una carpeta ilegible
    // devolvía null aquí con los listeners de arriba ya colgados del manager): se registra y sigue.
    try {
      const migracion = migrateClipLayout(repo, manager.outputDir());
      if (migracion.movedClips || migracion.movedScreenshots) {
        console.log('[library] layout migrado:', JSON.stringify(migracion));
      }
    } catch (err) {
      console.error('[library] migrar el layout de la carpeta falló:', err);
    }
    try {
      lib.reconcile(manager.outputDir());
    } catch (err) {
      console.error('[library] el escaneo inicial de la carpeta falló:', err);
    }
    // Diferido: un backlog sobre el límite no debe bloquear el arranque de la ventana.
    setTimeout(() => aplicarLimite(), 5000);
    return { lib, storage: stor };
  } catch (err) {
    console.error('[library] no se pudo abrir el catálogo:', err);
    return null;
  }
}

/**
 * `.ini` de la Stats API de Rocket League: el del usuario (en Documentos, que puede estar en OneDrive) y
 * el de la instalación, que sale del índice de juegos (Epic/Steam). Sin instalación conocida, solo el
 * del usuario.
 */
function rocketLeaguePaths(): RocketLeaguePaths {
  const rl = gamesIndex.installed().find((g) => g.name === 'Rocket League');
  return {
    userIni: rocketLeagueUserIni(app.getPath('documents')),
    defaultIni: rl ? rocketLeagueDefaultIni(rl.installDir) : null,
  };
}

function setupGameDetection(manager: CaptureManager): GameDetector {
  const d = new GameDetector({
    customGames: manager.getSettings().customGames,
    index: gamesIndex.current(), // el del arranque anterior; el refresco lo actualiza enseguida
  });
  d.on('games-changed', (list: RunningGameMatch[]) => {
    console.log('[games] en ejecución:', list.map((g) => g.name).join(', ') || '(ninguno)');
    void manager.setRunningGames(list);
    autoClips?.setRunningGames(list.map((g) => g.name));
  });
  // Apareció un ejecutable desconocido (posible juego instalado con la app abierta): se reconstruye el
  // índice. Barato por la huella; el detector ya trae throttle para no encadenar re-índices.
  d.on('unknown-executable', () => {
    void refreshGameIndex().catch((err) => console.error('[games] re-índice por novedad falló:', err));
  });
  d.start();
  return d;
}

/**
 * Relee los launchers y propaga el índice nuevo: el detector pasa a reconocer los juegos recién
 * instalados, y la biblioteca re-etiqueta sus clips (una carpeta `acblackflag/` que ahora se sabe
 * que es `Assassin's Creed Black Flag Resynced`). No mueve ficheros: solo la columna `game`.
 */
async function refreshGameIndex(force = false): Promise<Record<string, string>> {
  const index = await gamesIndex.refresh({ force });
  detector?.setIndex(index);
  if (library && capture) {
    const reetiquetados = library.relabelGames(capture.outputDir());
    if (reetiquetados) console.log(`[games] ${reetiquetados} clips re-etiquetados`);
  }
  return index;
}

// gameclip-media://clip/<id> y gameclip-media://thumb/<id>: el renderer nunca maneja rutas.
function registerMediaProtocol(): void {
  protocol.registerFileProtocol(MEDIA_SCHEME, (request, callback) => {
    try {
      const url = new URL(request.url);
      const id = Number(url.pathname.replace(/^\//, ''));
      const clip = Number.isInteger(id) && id > 0 ? (library?.getClip(id) ?? null) : null;
      const path =
        url.host === 'clip' ? clip?.filePath : url.host === 'thumb' ? clip?.thumbnailPath : null;
      if (path) callback({ path });
      else callback({ error: -6 }); // net::ERR_FILE_NOT_FOUND
    } catch {
      callback({ error: -6 });
    }
  });
}

/**
 * Hotkeys globales de captura, uno por acción del catálogo (`HOTKEY_ACTIONS`). Se re-registran
 * enteros al cambiar los ajustes (globalShortcut no permite editar uno solo). Las acciones inactivas
 * (modo off, capturas o cambio de juego apagados) no registran nada. Las teclas van por
 * `globalShortcut`; los botones laterales del ratón, por el hook global (`MouseHotkeys`).
 */
function registerHotkeys(manager: CaptureManager): void {
  unregisterHotkeys();
  const s = manager.getSettings();

  // La UI ya impide guardar atajos duplicados; si aun así llegan (ajustes editados a mano), la
  // segunda acción no se registra: dos acciones no pueden compartir acelerador.
  const enColision = new Set(hotkeyCollisions(s).flatMap((grupo) => grupo.slice(1)));

  const acciones: Record<HotkeyKey, () => void> = {
    replayHotkey: () => void manager.saveReplay(),
    // Un solo atajo para grabar y para parar: lo decide el estado actual.
    recordingHotkey: () => {
      if (manager.getStatus().state === 'recording') void manager.stopRecording();
      else void manager.startRecording();
    },
    screenshotHotkey: () => {
      void takeAndRegisterScreenshot(manager, library).then((resultado) => {
        // Un fallo ya no se descarta en silencio: el motivo dice qué hacer (p. ej. activar la
        // compatibilidad HDR si el monitor no se puede capturar).
        overlay?.showToast(
          resultado.ok ? 'Captura guardada ✓' : screenshotFailureMessage(resultado.reason),
        );
      });
    },
    gameSwitchHotkey: () => void manager.switchGame(),
    // La combinación es configurable; la acción persiste solo su visibilidad, no la configuración.
    perfOverlayHotkey: () => {
      const settings = manager.getSettings();
      void manager.setSettings({ perfOverlayVisible: !settings.perfOverlayVisible });
    },
  };

  for (const action of HOTKEY_ACTIONS) {
    if (!isHotkeyActive(action, s) || enColision.has(action.key)) continue;
    const accel = s[action.key].trim();
    if (!accel) continue;
    if (isMouseAccelerator(accel)) {
      mouseHotkeys.register(accel, acciones[action.key]);
      continue;
    }
    try {
      globalShortcut.register(accel, acciones[action.key]);
    } catch {
      // acelerador inválido: la acción sigue disponible desde la UI
    }
  }
}

function unregisterHotkeys(): void {
  globalShortcut.unregisterAll();
  mouseHotkeys.unregisterAll();
}

/**
 * Barre los temporales que deja el portable. Corre **al arrancar y al cerrar**: al cerrar recupera el
 * espacio en el acto, y al arrancar es la única red que atrapa un cierre sucio (apagón, cuelgue,
 * kill), que por definición no llegó a ejecutar el `will-quit`.
 *
 * El registro solo entra en el arranque: ahí se anota el staging de esta ejecución —mientras todavía
 * es reconocible— y se borra el que dejó la anterior. En el cierre no hace falta (el arranque ya
 * limpió) y además evita que la app se ponga a borrar cientos de MB justo cuando debería estar
 * saliendo.
 *
 * Solo empaquetada: en dev el "ejecutable" es el electron.exe de node_modules, y el filtro no
 * identificaría a GameClip sino a cualquier temporal de cualquier app de Electron.
 */
function barrerTemporales(registrar = false): void {
  if (!app.isPackaged) return;
  const entorno = entornoReal(app.getPath('temp'), app.getPath('exe'));
  const registro = registrar
    ? registroEnDisco(join(app.getPath('userData'), 'portable-temp.json'))
    : undefined;
  limpiarTemporales(entorno, registro);
}

// En dev registraría electron.exe en el arranque de Windows; solo aplica empaquetada.
function applyAutoLaunch(settings: CaptureSettings): void {
  if (!app.isPackaged) return;
  // Con el auto-inicio elevado activo, el arranque lo hace la tarea programada: la clave Run se
  // retira para no lanzar la app dos veces (una normal y otra como admin).
  const porRunKey = settings.autoLaunch && !settings.autoLaunchElevated;
  app.setLoginItemSettings(loginItemSettings(porRunKey, process.env, process.execPath));
}

/**
 * Alta/baja de la tarea programada elevada, SOLO cuando el ajuste cambia (cada aplicación pide una
 * confirmación UAC; en cada arranque sería un prompt por boot). Si falla o se cancela el UAC, el
 * ajuste vuelve a su estado anterior para no dejar un checkbox fantasma.
 */
let elevadoRevirtiendo = false;

function currentExecutablePath(): string {
  return process.env['PORTABLE_EXECUTABLE_FILE'] ?? process.execPath;
}

function currentAppArgs(): string[] {
  // En portable solo nos interesan flags de la app (`--hidden`); no se reenvía la ruta del exe
  // temporal, porque el relaunch usa explícitamente PORTABLE_EXECUTABLE_FILE.
  return process.argv.slice(1).filter((arg) => arg.startsWith('--'));
}

async function relaunchElevatedIfNeeded(settings: CaptureSettings): Promise<boolean> {
  if (!app.isPackaged || !settings.autoLaunchElevated) return false;
  const elevation = createElevationRelaunch();
  if (await elevation.isElevated()) return false;
  app.releaseSingleInstanceLock();
  const ok = await elevation.relaunch(currentExecutablePath(), currentAppArgs());
  if (!ok) {
    app.requestSingleInstanceLock();
    console.error('[autolaunch] UAC cancelado o relaunch elevado falló; continúa sin admin');
    return false;
  }
  quitting = true;
  app.quit();
  return true;
}

function applyElevatedChange(prev: boolean, next: CaptureSettings): void {
  if (prev === next.autoLaunchElevated) return;
  // El cambio que estamos deshaciendo nosotros no debe intentar tocar la tarea otra vez.
  if (elevadoRevirtiendo) {
    elevadoRevirtiendo = false;
    return;
  }
  if (!app.isPackaged) {
    console.log('[autolaunch] auto-inicio elevado ignorado en dev');
    return;
  }
  const exePath = currentExecutablePath();
  void createElevatedAutoLaunch()
    .setEnabled(next.autoLaunchElevated, exePath)
    .then((ok) => {
      if (ok) return;
      console.error('[autolaunch] no se pudo aplicar el auto-inicio elevado (¿UAC cancelado?)');
      elevadoRevirtiendo = true;
      void capture?.setSettings({ autoLaunchElevated: prev });
    });
}

/**
 * Relanza la app cuando cambia `screenshotHdrCompatibility`: es un switch de Chromium y solo se puede
 * aplicar al arrancar el proceso (ver `debeRelanzarPorHdr`). Mismo mecanismo que el relanzado elevado
 * —`currentExecutablePath()` para no relanzar la copia efímera del portable en `%TEMP%`—, pero sin UAC.
 */
async function applyScreenshotHdrChange(prev: boolean, next: CaptureSettings): Promise<void> {
  const state = capture?.getStatus().state ?? 'idle';
  if (!debeRelanzarPorHdr(prev, next.screenshotHdrCompatibility, state)) {
    if (prev !== next.screenshotHdrCompatibility) {
      console.log('[screenshots] hay una grabación en curso: la compatibilidad HDR se aplica al reiniciar');
      overlay?.showToast('La compatibilidad HDR se aplicará al reiniciar GameClip');
    }
    return;
  }

  // Primero con el modal de la app; si la ventana no está a la vista, con el diálogo nativo de siempre.
  let respuesta = await uiPrompts.askHdrRestart(mainWindow);
  if (respuesta === null) {
    const { response } = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Reiniciar ahora', 'Al próximo arranque'],
      defaultId: 0,
      cancelId: 1,
      title: 'Compatibilidad HDR en capturas',
      message: 'Hay que reiniciar GameClip para aplicar este ajuste.',
      detail:
        'Es una opción del capturador de pantalla y solo puede cambiarse al arrancar. Al reiniciar se pierde el búfer de repetición de los últimos segundos.',
    });
    respuesta = response === 0 ? 'now' : 'later';
  }
  if (respuesta !== 'now') return;

  app.releaseSingleInstanceLock();
  app.relaunch({ execPath: currentExecutablePath(), args: currentAppArgs() });
  quitting = true;
  app.quit();
}

app.whenReady().then(async () => {
  if (!primeraInstancia) return;
  // Lo primero: si el arranque anterior murió mal (apagón, cuelgue), su staging sigue ahí ocupando
  // cientos de MB y nadie más va a limpiarlo. También deja anotado el de esta ejecución.
  barrerTemporales(true);
  if (await relaunchElevatedIfNeeded(settingsStore.load())) return;
  // Antes de la ventana: el renderer llama a /api apenas carga (sesión persistida).
  if (app.isPackaged) setupApi();
  capture = setupCapture();
  const libSetup = setupLibrary(capture);
  library = libSetup?.lib ?? null;
  storage = libSetup?.storage ?? null;
  {
    const c = capture;
    autoClips = createAutoClipService(c, () => c.getSettings().autoClips, rocketLeaguePaths);
    c.on('settings', () => autoClips?.settingsChanged());
  }
  detector = setupGameDetection(capture);
  overlay = new OverlayController(capture.getSettings().overlayEnabled);
  {
    const s = capture.getSettings();
    // Los avisos se re-elevan tras cada re-elevación del overlay: comparten banda topmost.
    perfOverlay = new PerfOverlayController(s.perfOverlayEnabled, s.perfOverlayVisible, s.perfOverlay, () =>
      overlay?.raise(),
    );
    perfSampler = new PerfSampler({
      sensors: createSensorsReader(),
      presentMon: createPresentMonReader(),
    });
    perfSampler.on('snapshot', (snapshot: PerfSnapshot) => perfOverlay?.setSnapshot(snapshot));
    perfSampler.configure(s.perfOverlayEnabled ? s.perfOverlay.metrics : null);
  }
  tray = createTray({
    onShow: showMainWindow,
    onSaveReplay: () => void capture?.saveReplay(),
    onQuit: () => app.quit(),
  });
  const exporter = new ExportManager(ffmpegBin);
  exporter.on('progress', (progress) =>
    mainWindow?.webContents.send(IpcEvent.ExportProgress, progress),
  );
  registerMediaProtocol();
  uiPrompts.register(ipcMain);
  registerIpcHandlers(
    capture,
    library,
    exporter,
    storage,
    () => pushToTalk.available,
    {
      index: () => gamesIndex.current(),
      // «Volver a escanear» fuerza (re-escanea aunque la caché diga que no cambió nada); «Sincronizar»
      // de «no son juegos» pide un refresco normal.
      rescan: (force) => refreshGameIndex(force),
      suggestName: (executable) => suggestGameName(executable, gameNames()),
      rocketLeagueStatus: () => {
        const p = rocketLeaguePaths();
        return rocketLeagueApiStatus(p.userIni, p.defaultIni);
      },
      enableRocketLeague: () => {
        const p = rocketLeaguePaths();
        enableRocketLeagueApi(p.userIni);
        return rocketLeagueApiStatus(p.userIni, p.defaultIni);
      },
      installed: () => {
        const vistos = new Set<string>();
        return gamesIndex.installed().flatMap((j) => {
          const clave = j.name.trim().toLowerCase();
          if (vistos.has(clave)) return [];
          vistos.add(clave);
          return [{ name: j.name, source: j.source }];
        });
      },
      // Devuelve la lista de DESPUÉS del refresco: este puede sincronizarla (apps conocidas) y la UI no
      // debe pisar esa con la calculada antes.
      setExcluded: (lista) =>
        setExcludedAndRefresh(lista, {
          guardar: guardarExclusiones,
          refrescar: () => refreshGameIndex(),
          leer: () => settingsStore.load(),
        }),
    },
    (config) => perfOverlay?.preview(config),
    // Iconos: perezosos (solo cuando la UI los pide) y una vez por ejecutable.
    createIconService({
      index: () => gamesIndex.current(),
      // Sin los «no son juegos»: su nombre no debe llevarse el icono de nada.
      installed: () => {
        const excluidos = activeExcludedNames(capture?.getSettings().excludedGames ?? []);
        return gamesIndex
          .installed()
          .filter((j) => !excluidos.has(j.name.trim().toLowerCase()));
      },
      indiceListo: () => gamesIndex.ready(),
      customGames: () => capture?.getSettings().customGames ?? [],
      runningGames: () => capture?.getRunningGames() ?? [],
    }),
  );

  // Los launchers, en background: no bloquea la ventana, y hasta que termine la detección funciona
  // con el índice del arranque anterior (o solo con la lista curada, el primerísimo arranque).
  void refreshGameIndex().catch((err) => console.error('[games] el índice falló:', err));

  // Push-to-talk: el hook global reporta el estado de la tecla al manager.
  pushToTalk.on('held', (held: boolean) => capture?.setMicHeld(held));
  {
    const s = capture.getSettings();
    pushToTalk.configure(s.pttEnabled && s.micEnabled, s.pttHotkey);
  }
  applyAutoLaunch(capture.getSettings());
  {
    const s = capture.getSettings();
    // Tras una actualización el nombre del portable puede cambiar. La consulta no eleva; solo si el
    // action difiere se recrea la tarea y Windows pide UAC una vez para corregirla.
    if (app.isPackaged && s.autoLaunchElevated) {
      const exePath = currentExecutablePath();
      void createElevatedAutoLaunch()
        .ensureEnabled(exePath)
        .then((ok) => {
          if (!ok) console.error('[autolaunch] no se pudo comprobar o reparar la tarea elevada');
        });
    }
  }
  createMainWindow({ hidden: process.argv.includes('--hidden') });

  // Init de libobs sin bloquear la ventana; el estado llega por evento.
  void capture.initialize().then(() => runSelfTest(capture!));

  // Auto-cambio de juego: cada 5 s se compara la ventana en primer plano con los juegos en
  // ejecución; 4 muestras seguidas con otro juego distinto del activo → switchGame(target).
  const autoSwitcher = new AutoSwitcher({
    onSwitch: (name) => void capture?.switchGame(name),
  });
  autoSwitchTimer = setInterval(() => {
    const c = capture;
    if (!c) return;
    const s = c.getSettings();
    if (!(s.autoGameSwitching && s.gameSwitchEnabled)) return;
    const juegos = c.getRunningGames();
    if (juegos.length < 2) return; // sin nada a lo que cambiar, no molestamos a PowerShell
    void getForegroundWindowTitle()
      .then((title) => {
        autoSwitcher.update(juegos, title, c.getStatus().detectedGame);
      })
      .catch((err) => console.error('[auto-switch] no se pudo evaluar el cambio de juego:', err));
  }, 5000);

  // El manager decide si el overlay de rendimiento debe ocultarse de las capturas (solo mientras se
  // capture el monitor) y lo emite; el puente vive aquí para no acoplar el manager al controlador
  // del overlay, igual que con 'settings' → settings:changed.
  capture.on('overlay-protection', (protegido: boolean) => {
    perfOverlay?.setCaptureProtection(protegido);
  });

  // Si cambian los ajustes (p. ej. hotkeys, overlay, juegos manuales o auto-arranque), se re-aplican.
  let ajustesAnteriores = capture.getSettings();
  capture.on('settings', (settings: CaptureSettings) => {
    // Re-registrar el atajo que acaba de dispararse mientras Alt/R siguen pulsados hace que Windows
    // vuelva a invocarlo como autorepeat. Solo se tocan los global shortcuts si cambió alguno suyo.
    if (hotkeySettingsChanged(ajustesAnteriores, settings)) registerHotkeys(capture!);
    detector?.setCustomGames(settings.customGames);
    overlay?.setEnabled(settings.overlayEnabled);
    perfOverlay?.configure(settings.perfOverlayEnabled, settings.perfOverlayVisible, settings.perfOverlay);
    perfSampler?.configure(settings.perfOverlayEnabled ? settings.perfOverlay.metrics : null);
    applyAutoLaunch(settings);
    applyElevatedChange(ajustesAnteriores.autoLaunchElevated, settings);
    void applyScreenshotHdrChange(ajustesAnteriores.screenshotHdrCompatibility, settings);
    ajustesAnteriores = settings;
    pushToTalk.configure(settings.pttEnabled && settings.micEnabled, settings.pttHotkey);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

/** Tope para cerrar la grabación al salir: libobs espera la señal `wrote`, pero el cierre no se cuelga. */
const STOP_AL_SALIR_MS = 10_000;
let cerrandoGrabacion = false;
let grabacionCerrada = false;

app.on('before-quit', (event) => {
  quitting = true;
  // Una grabación en curso se cierra de verdad ANTES de que will-quit destruya el pipeline: si no,
  // el MP4 quedaba con el vídeo en negro (solo audio), sin reubicar ni catalogar. Se cancela este
  // quit, se para la grabación y se vuelve a pedir el quit.
  // Lo mismo con el segmento de partida de los clips automáticos (su salida propia).
  const hayGrabacion = capture?.getStatus().state === 'recording';
  const hayPartida = capture?.matchRecordingActive() ?? false;
  if (grabacionCerrada || !capture || (!hayGrabacion && !hayPartida)) return;
  event.preventDefault();
  if (cerrandoGrabacion) return;
  cerrandoGrabacion = true;
  // Sin detectores: el cierre de una partida en curso no debe encolar nada más en la captura.
  autoClips?.dispose();
  autoClips = null;
  const c = capture;
  void Promise.all([finalizarGrabacion(c, STOP_AL_SALIR_MS), finalizarPartida(c, STOP_AL_SALIR_MS)]).finally(() => {
    grabacionCerrada = true;
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  // Los detectores de clips automáticos tampoco: se sueltan sin cerrar partidas (sus temporales los
  // barre el arranque siguiente si no los cerró ya el before-quit).
  autoClips?.dispose();
  autoClips = null;
  // El overlay de rendimiento y sus helpers no emiten hacia nadie: se apagan directo.
  perfSampler?.stop();
  perfOverlay?.destroy();
  perfSampler = null;
  perfOverlay = null;
  // El orden lo decide shutdown.ts: primero se apaga lo que emite (la captura emite un `status`
  // final), después se destruye lo que escucha (overlay y bandeja).
  teardown({
    unregisterHotkeys,
    globalHook,
    clearTimers: () => {
      if (autoSwitchTimer) clearInterval(autoSwitchTimer);
      if (displaysTimer) clearTimeout(displaysTimer);
      unwatchDisplays?.();
      displaysTimer = null;
      unwatchDisplays = null;
    },
    detector,
    capture,
    overlay,
    tray,
    api,
    limpiarTemporales: () => barrerTemporales(),
  });
  // Sin referencias, un evento tardío no tiene a quién pegarle.
  capture = null;
  overlay = null;
  tray = null;
  detector = null;
  api = null;
});

// Smoke test de captura sin UI: GAMECLIP_SELFTEST=recording graba unos segundos y sale.
// GAMECLIP_SELFTEST_DELAY_MS retrasa el arranque de la grabación respecto al del buffer (para
// medir la pérdida de arranque en función del GOP) y GAMECLIP_SELFTEST_RECORD_MS fija la duración.
async function runSelfTest(manager: CaptureManager): Promise<void> {
  if (process.env['GAMECLIP_SELFTEST'] === 'match') return runMatchSelfTest(manager);
  if (process.env['GAMECLIP_SELFTEST'] !== 'recording') return;
  const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const retardo = Number(process.env['GAMECLIP_SELFTEST_DELAY_MS'] ?? 0);
  const duracion = Number(process.env['GAMECLIP_SELFTEST_RECORD_MS'] ?? 4000);
  // GAMECLIP_SELFTEST_REBUILDS=N reconstruye el pipeline N veces antes de grabar (fugas de
  // encoders/salidas); GAMECLIP_SELFTEST_CLIP=1 pide un clip retroactivo durante la grabación (debe
  // saltarse: el buffer se pausa al grabar a mano) y otro después de pararla (debe guardarse).
  const rebuilds = Number(process.env['GAMECLIP_SELFTEST_REBUILDS'] ?? 0);
  const conClip = process.env['GAMECLIP_SELFTEST_CLIP'] === '1';
  manager.on('replay-skipped', () => console.log('[selftest] replay saltado: grabación manual en curso'));
  try {
    // Solo un ajuste de pipeline reconstruye: se alterna el cursor y al final se deja como estaba.
    const cursorOriginal = manager.getSettings().showMouseCursor;
    for (let i = 0; i < rebuilds; i++) {
      await manager.setSettings({ showMouseCursor: !manager.getSettings().showMouseCursor });
      console.log(`[selftest] rebuild ${i + 1}/${rebuilds}`);
    }
    if (manager.getSettings().showMouseCursor !== cursorOriginal) {
      await manager.setSettings({ showMouseCursor: cursorOriginal });
    }
    if (retardo > 0) await espera(retardo);
    console.log(`[selftest] iniciando grabación manual (retardo ${retardo} ms)…`);
    await manager.startRecording();
    await espera(duracion / 2);
    if (conClip) {
      const s = await manager.saveReplay();
      console.log('[selftest] clip durante la grabación:', s.lastClipPath, s.error ?? '');
    }
    await espera(duracion / 2);
    const status = await manager.stopRecording();
    console.log('[selftest] resultado:', JSON.stringify(status));
    if (conClip) {
      await espera(1000);
      const s = await manager.saveReplay();
      console.log('[selftest] clip tras la grabación:', s.lastClipPath, s.error ?? '');
    }
  } catch (err) {
    console.log('[selftest] error:', err);
  } finally {
    app.quit();
  }
}

// GAMECLIP_SELFTEST=match: E2E de la grabación de partida de los clips automáticos con libobs real.
// Necesita un juego compatible detectado (vale un proceso falso llamado como el de Fortnite). Graba
// la partida, la parte con un rebuild a mitad, hace una grabación manual y un replay durante ella,
// la termina y recorta tres clips (uno cruzando el corte entre segmentos) y uno en vivo.
async function runMatchSelfTest(manager: CaptureManager): Promise<void> {
  const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const juego = process.env['GAMECLIP_SELFTEST_GAME'] ?? 'Fortnite';
  const log = (...a: unknown[]) => console.log('[selftest:match]', ...a);
  const cursorOriginal = manager.getSettings().showMouseCursor;
  try {
    for (let i = 0; i < 60 && manager.getStatus().detectedGame !== juego; i++) await espera(1000);
    if (manager.getStatus().detectedGame !== juego) throw new Error(`no se detectó ${juego}`);
    await espera(3000);
    log('estado antes:', JSON.stringify(manager.getStatus()));
    await manager.beginMatch(juego);
    const t0 = Date.now();
    log('partida grabando:', manager.matchRecordingActive(), 'estado:', manager.getStatus().state);
    await espera(8000);
    await manager.setSettings({ showMouseCursor: !cursorOriginal }); // rebuild → segmento nuevo
    log('rebuild hecho; partida grabando:', manager.matchRecordingActive());
    await espera(5000);
    const rec = await manager.startRecording();
    log('grabación manual:', rec.state, rec.error ?? '');
    await espera(3000);
    const recFin = await manager.stopRecording();
    log('grabación manual parada:', recFin.state, recFin.lastClipPath, recFin.error ?? '');
    const rep = await manager.saveReplay();
    log('replay normal:', rep.lastClipPath, rep.error ?? '');
    await espera(4000);
    const t1 = Date.now();
    await manager.endMatch(juego);
    log('partida terminada; grabando:', manager.matchRecordingActive(), 'duración', (t1 - t0) / 1000, 's');
    const plan = (label: string, a: number, b: number) => ({ game: juego, label, eventIds: ['x'], start: a, end: b });
    const clips = await manager.saveMatchClips(juego, [
      plan('Prueba uno', t0 + 2000, t0 + 6000),
      plan('Prueba cruce', t0 + 5000, t0 + 12000),
      plan('Prueba final', t1 - 5000, t1 - 1000),
    ]);
    log('clips de partida:', JSON.stringify(clips));
    await espera(6000);
    const vivo = await manager.saveLiveClip(plan('Prueba vivo', Date.now() - 8000, Date.now() - 3000));
    log('clip en vivo:', vivo);
    log('estado después:', JSON.stringify(manager.getStatus()));
  } catch (err) {
    log('error:', err);
  } finally {
    if (manager.getSettings().showMouseCursor !== cursorOriginal) {
      await manager.setSettings({ showMouseCursor: cursorOriginal });
    }
    app.quit();
  }
}
