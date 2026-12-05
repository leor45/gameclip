import { EventEmitter } from 'node:events';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AudioDeviceInfo,
  CaptureProfile,
  CaptureSettings,
  CaptureStatus,
  EncoderInfo,
} from '@shared/capture';
import {
  BUFFER_SETTING_KEYS,
  PIPELINE_SETTING_KEYS,
  captureProfile,
  needsContentProtection,
  settingsChanged,
} from '@shared/capture';
import { KNOWN_GAME_PROCESSES, exeKey } from '@shared/games';
import type { RunningGameMatch } from '@shared/games';
import { autoClipGame } from '@shared/game-events';
import type { ClipSource } from '@shared/library';
import { TEMP_FILE_PREFIX } from '@shared/library';
import { cutSegment, probeDurationSec } from '../export/cut';
import { defaultSpawn } from '../export/spawn';
import type { ClipPlan } from '../game-events/engine';
import { locateCut, locateInReplay, type RecordedSegment, type SegmentCut } from '../game-events/segments';
import { HapticMuteListener, createHapticMuteListener } from './app-audio-mute';
import { ControllerCaptureListener, createControllerCaptureListener } from './controller-capture';
import { ObsCapture } from './obs';
import type { DisplayInfo } from './obs';
import { relocateSavedFile, targetPathFor } from './relocate';
import type { SettingsStore } from './settings-store';
import { remuxAudioTrackNames } from './track-names';

/**
 * Ejecutable del juego a partir de su nombre legible (lookup inverso en KNOWN_GAME_PROCESSES).
 * El detector solo emite el nombre; la captura de audio por proceso necesita el .exe.
 * Devuelve la primera coincidencia (aproximación: varios procesos pueden mapear al mismo juego).
 */
export function gameExecutableForName(game: string | null): string | null {
  if (!game) return null;
  for (const [proc, name] of Object.entries(KNOWN_GAME_PROCESSES)) {
    if (name === game) return `${proc}.exe`;
  }
  return null;
}

/** Motivo visible cuando el perfil es 'none' (escritorio desactivado y sin juego detectado). */
export const NOTHING_TO_CAPTURE =
  'Sin juego detectado y con la grabación de escritorio desactivada no hay nada que capturar.';

/**
 * Cada cuánto se reintenta apuntar a la ventana del juego mientras no exista, y cuántas veces.
 *
 * El pipeline se construye al ver el **proceso**; con anti-cheat la **ventana** aparece después
 * (8 s en Helldivers 2, medido con la sonda el 2026-07-19). 5 s × 24 = 2 min de margen, de sobra
 * para una carga lenta. Agotado el tope se deja de mirar y el game capture se queda en
 * `any_fullscreen`, que es exactamente el comportamiento previo a este fix.
 *
 * Coste: una enumeración de la lista de ventanas por intento, y SOLO mientras no se haya
 * resuelto. Medido por debajo del umbral de `long_calls.txt` de libobs (~100 ms) con la sonda
 * pidiéndola cada 2 s durante 4 min sin registrar ni una.
 */
export const AIM_RETRY_INTERVAL_MS = 5000;
export const AIM_RETRY_MAX = 24;

/** Carpeta de trabajo de los clips automáticos, dentro de la de clips (la biblioteca no la escanea). */
export const MATCH_DIR_NAME = `${TEMP_FILE_PREFIX}partidas`;

/**
 * Cuánto se guarda una partida terminada esperando sus eventos. Valorant reintenta el detalle hasta
 * 15 × 20 s; pasado esto los segmentos se borran sin clips.
 */
export const MATCH_EVENTS_TIMEOUT_MS = 15 * 60_000;

/** Recorte y sondeo de vídeo de los clips automáticos (ffmpeg), inyectables para los tests. */
export interface ClipMedia {
  probeDurationSec(file: string): Promise<number | null>;
  cut(cut: SegmentCut, output: string): Promise<boolean>;
}

export function ffmpegClipMedia(ffmpegPath: string): ClipMedia {
  return {
    probeDurationSec: (file) => probeDurationSec(defaultSpawn, ffmpegPath, file),
    cut: (c, output) => cutSegment(defaultSpawn, ffmpegPath, c.file, c.startSec, c.durationSec, output),
  };
}

/** Partida grabándose (o recién terminada) para los clips automáticos. */
interface MatchRecordingState {
  /** Juego del catálogo de clips automáticos. */
  game: string;
  /** Nombre del juego tal como lo da el detector («FORTNITE®»): el de la carpeta y la biblioteca. */
  displayName: string;
  segments: RecordedSegment[];
  /** Inicio del segmento en curso; null = no se está grabando ahora mismo. */
  segmentStart: number | null;
}

export interface CaptureEnvironment {
  /** Carpeta de datos para libobs (config interna). */
  obsDataPath: string;
  /** Carpeta de salida por defecto (Videos/GameClip). */
  defaultOutputDir: string;
  appVersion: string;
  /** Display primario: tamaño y origen en píxeles físicos (para resolver el monitor_id). */
  primaryDisplay: DisplayInfo;
  /** Display de un índice (tamaño+origen en píxeles físicos), o null si no existe. */
  displayByIndex?: (index: number) => DisplayInfo | null;
}

/** ¿Son el mismo monitor? Tamaño + origen físicos, que es justo lo que libobs matchea al elegirlo. */
function sameDisplay(a: DisplayInfo, b: DisplayInfo): boolean {
  return a.width === b.width && a.height === b.height && a.x === b.x && a.y === b.y;
}

/** Payload del evento 'clip-saved'. */
export interface ClipSavedInfo {
  filePath: string;
  source: ClipSource;
  /** Juego detectado al momento de guardar, si hay. */
  game: string | null;
}

/** Superficie de ObsCapture que usa el manager; inyectable para testear sin libobs. */
export interface CaptureBackend {
  readonly isInitialized: boolean;
  init(paths: { dataPath: string; appVersion: string }): void;
  getAvailableEncoders(): EncoderInfo[];
  getAudioDevices(): AudioDeviceInfo[];
  buildPipeline(
    settings: CaptureSettings,
    screen: DisplayInfo,
    outputDir: string,
    gameExecutable: string | null,
  ): void;
  /** Religa el audio del juego (modo apps) a otro ejecutable sin reconstruir el pipeline. */
  updateGameAudioTarget(executable: string | null): void;
  /** Re-apunta el game capture de VIDEO a la ventana de otro juego, sin reconstruir. */
  updateGameCaptureTarget(executable: string | null, settings: CaptureSettings): void;
  /**
   * Reintenta apuntar a la ventana del juego; `true` cuando ya no hay nada que reintentar.
   * Para juegos cuya ventana aparece después que el proceso (anti-cheat).
   */
  retryAimGameWindow(settings: CaptureSettings, executable: string | null): boolean;
  /** Mutea/abre el micrófono sin reconstruir el pipeline (push-to-talk). */
  setMicMuted(muted: boolean): void;
  startReplayBuffer(): Promise<void>;
  stopReplayBuffer(): Promise<void>;
  saveReplay(): Promise<string>;
  startRecording(): Promise<void>;
  stopRecording(): Promise<string>;
  /** Segmento de la grabación de partida (clips automáticos), en su salida propia. */
  startMatchRecording(dir: string): Promise<void>;
  stopMatchRecording(): Promise<string>;
  /** Pistas nombradas del pipeline vigente (layout por rol), o null si no aplica el remux. */
  namedTracks(): { index: number; name: string }[] | null;
  shutdown(): void;
}

/**
 * Orquesta libobs + ajustes: estado observable, buffer de repetición (siempre activo o
 * solo con juego detectado, según bufferMode), grabación manual y guardado de clips
 * retroactivos. Emite 'status' en cada cambio y 'clip-saved' al guardar.
 */
export class CaptureManager extends EventEmitter {
  private status: CaptureStatus = {
    state: 'initializing',
    error: null,
    lastClipPath: null,
    detectedGame: null,
  };
  private applying = Promise.resolve();
  /** El estado 'recording' no dice si el buffer sigue corriendo por debajo. */
  private bufferRunning = false;
  /** Ejecutable del juego activo (el proceso real que vio el detector). */
  private detectedGameExe: string | null = null;
  /** Bucle de re-apuntado a la ventana del juego (ver AIM_RETRY_INTERVAL_MS). */
  private aimTimer: ReturnType<typeof setInterval> | null = null;
  private aimAttempts = 0;
  /** Juego de la grabación en curso: el clip pertenece a él, no al que esté activo al cortarla. */
  // `undefined` = no hay sesión; `null` = sesión de escritorio. Hay que distinguirlos: una grabación
  // de escritorio no pasa a ser del juego que se lance a mitad.
  private sessionGameName: string | null | undefined = undefined;
  /** Todos los juegos en ejecución (el activo es uno de ellos). */
  private runningGames: RunningGameMatch[] = [];
  /** Juego activo: el que se graba y cuyo audio se captura. */
  private activeGame: RunningGameMatch | null = null;
  /** Push-to-talk: ¿está pulsado el hotkey ahora mismo? */
  private micHeld = false;
  /** Perfil con el que se construyó el pipeline vigente (null: aún no hay pipeline). */
  private builtProfile: CaptureProfile | null = null;
  /** Display con el que se construyó el pipeline vigente (null: aún no hay pipeline). */
  private builtDisplay: DisplayInfo | null = null;
  /** Rebuild pendiente porque el perfil cambió durante una grabación (se hace al terminarla). */
  private pendingRebuild = false;
  /**
   * Último estado de protección emitido. Arranca en `true` porque la ventana del overlay **se crea
   * protegida**: si algo no se cableara, el fallo es «no se ve en una captura externa» —el
   * comportamiento de siempre— y nunca «se coló en un clip del usuario».
   */
  private overlayProtected = true;
  /** Partida en curso de los clips automáticos (Fortnite, Valorant). */
  private match: MatchRecordingState | null = null;
  /** Partidas terminadas que esperan sus eventos (con su caducidad). */
  private pendingMatches: { state: MatchRecordingState; expiry: ReturnType<typeof setTimeout> }[] = [];

  constructor(
    private readonly store: SettingsStore,
    private readonly env: CaptureEnvironment,
    private readonly obs: CaptureBackend = new ObsCapture(),
    private readonly ffmpegPath: string = 'ffmpeg',
    private readonly remuxFn: typeof remuxAudioTrackNames = remuxAudioTrackNames,
    private readonly hapticListener: HapticMuteListener = createHapticMuteListener(),
    private readonly controllerListener: ControllerCaptureListener = createControllerCaptureListener(),
    private readonly media: ClipMedia = ffmpegClipMedia(ffmpegPath),
    private readonly now: () => number = Date.now,
  ) {
    super();
  }

  /**
   * Reconcilia el listener del háptico del DualSense con los ajustes actuales. Idempotente: arranca,
   * para o reinicia el proceso nativo según `hapticMuteEnabled`/`hapticMuteDevicePattern`. El listener
   * es event-driven, así que mutea la sesión de obs64.exe en cuanto aparece (sin depender del arranque
   * de la captura). Best-effort: sin binario es no-op.
   */
  private applyHapticListener(): void {
    const s = this.getSettings();
    this.hapticListener.apply(s.hapticMuteEnabled, s.hapticMuteDevicePattern);
  }

  /**
   * Reconcilia el listener del botón de captura de mandos con los ajustes. Idempotente: arranca o
   * para el helper nativo según `controllerCaptureEnabled`. Cada pulsación del botón (Create del
   * DualSense por HID, Compartir del Xbox por GameInput) guarda un clip, igual que el atajo de replay.
   * Independiente de los atajos de teclado (motor aparte). Best-effort: sin binario es no-op.
   */
  private applyControllerListener(): void {
    this.controllerListener.apply(this.getSettings().controllerCaptureEnabled, () =>
      void this.saveReplay(),
    );
  }

  /**
   * Escribe los nombres de pista en el MP4 recién guardado (layout por rol). Best-effort: si
   * no hay pistas nombradas o el remux falla, el clip queda igual. Se hace en post-proceso
   * porque libobs no embebe los nombres en el archivo.
   */
  private async applyTrackNames(file: string): Promise<void> {
    const tracks = this.obs.namedTracks();
    if (!tracks) return;
    await this.remuxFn(this.ffmpegPath, file, tracks);
  }

  /**
   * Post-proceso de todo clip guardado: nombres de pista + reubicación en la carpeta del juego
   * (`<salida>/<Juego|Desktop>/<Nombre> <marca>.mp4`). Devuelve la ruta definitiva.
   *
   * Se hace DESPUÉS de guardar y no configurando la carpeta de libobs, porque el juego puede
   * cambiar (foco o hotkey) sin reconstruir el pipeline —y reconstruirlo vaciaría el buffer de
   * repetición—, así que la carpeta que libobs conoce puede estar vencida al guardar.
   */
  private async finishSavedClip(
    file: string,
    gameName: string | null,
    naming: { label?: string; date?: Date } = {},
  ): Promise<string> {
    await this.applyTrackNames(file);
    return relocateSavedFile(
      file,
      targetPathFor({
        outputDir: this.outputDir(),
        gameName,
        date: naming.date ?? new Date(),
        kind: 'video',
        extension: 'mp4',
        label: naming.label,
      }),
    );
  }

  getStatus(): CaptureStatus {
    return { ...this.status };
  }

  getSettings(): CaptureSettings {
    return this.store.load();
  }

  getEncoders(): EncoderInfo[] {
    return this.obs.isInitialized ? this.obs.getAvailableEncoders() : [];
  }

  getAudioDevices(): AudioDeviceInfo[] {
    return this.obs.isInitialized ? this.obs.getAudioDevices() : [];
  }

  /** Juegos en ejecución conocidos (el activo incluido). */
  getRunningGames(): RunningGameMatch[] {
    return [...this.runningGames];
  }

  /** Ejecutable del juego activo (null si no hay): es su identidad interna (captura y audio). */
  activeGameExecutable(): string | null {
    return this.detectedGameExe;
  }

  /**
   * Cambia el juego activo. Sin `targetName` rota al siguiente de la lista (orden estable);
   * con él, salta a ese juego si corre y no es ya el activo. Religa el audio y, en modo auto,
   * corta y arranca una grabación nueva. Con 0/1 juegos (o un target inválido) es no-op.
   */
  async switchGame(targetName?: string): Promise<CaptureStatus> {
    // La selección se resuelve DENTRO de la tarea encolada: entre encolar y ejecutar, otro
    // cambio pudo alterar la lista o el activo.
    await this.queueTask(async () => {
      if (this.runningGames.length === 0) return;
      let next: RunningGameMatch;
      if (targetName) {
        const found = this.runningGames.find((g) => g.name === targetName);
        if (!found || found.name === this.activeGame?.name) return;
        next = found;
      } else {
        if (this.runningGames.length < 2) return;
        const idx = this.runningGames.findIndex((g) => g.name === this.activeGame?.name);
        next = this.runningGames[(idx + 1) % this.runningGames.length];
      }
      await this.applyActiveGame(next);
      await this.syncMatchSegment();
    });
    return this.getStatus();
  }

  /** Push-to-talk: el hook global reporta si el hotkey está pulsado. */
  setMicHeld(held: boolean): void {
    this.micHeld = held;
    this.applyMicMute();
  }

  /** Mute efectivo del mic: apagado, o PTT activo sin la tecla pulsada. */
  private applyMicMute(): void {
    if (!this.obs.isInitialized) return;
    const s = this.getSettings();
    this.obs.setMicMuted(!s.micEnabled || (s.pttEnabled && !this.micHeld));
  }

  /** Init completa: si libobs falla, el estado queda 'unavailable' y la app sigue. */
  async initialize(): Promise<void> {
    // Una partida a medias de la sesión anterior (cierre sucio) ya no tiene a quién servir.
    this.clearMatchDir();
    try {
      this.obs.init({ dataPath: this.env.obsDataPath, appVersion: this.env.appVersion });
      await this.rebuildPipeline();
    } catch (err) {
      this.setStatus({
        state: 'unavailable',
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // Independiente de obs: el listener vigila las sesiones de obs64 aunque la captura no esté lista.
    this.applyHapticListener();
    // Independiente de obs: el botón del mando guarda clips mientras haya buffer/grabación.
    this.applyControllerListener();
  }

  async setSettings(partial: Partial<CaptureSettings>): Promise<CaptureSettings> {
    const prev = this.store.load();
    const next = this.store.save(partial);
    this.emit('settings', next);
    this.applyHapticListener(); // arranca/para/reinicia el listener si cambió la opción o el patrón
    this.applyControllerListener(); // arranca/para el helper del botón de mandos según la opción
    if (this.obs.isInitialized) {
      // Reconstruir vacía el búfer de repetición: solo si cambió algo que el pipeline lee de verdad.
      // Guardar atajos, el overlay o el almacenamiento (o el toggle del overlay de rendimiento a
      // mitad de partida) no puede costarle al usuario los últimos segundos grabados.
      if (settingsChanged(prev, next, PIPELINE_SETTING_KEYS)) {
        // Grabando no se toca el pipeline (cortaría el clip), pero el cambio no puede perderse: se
        // deja pendiente y settleAfterRecording lo aplica al parar. Lo decide la tarea al correr.
        await this.queueRebuild();
      } else if (settingsChanged(prev, next, BUFFER_SETTING_KEYS)) {
        // Solo cambió si el búfer debe correr (modo de grabación, bufferMode): se alinea sin
        // reconstruir. Grabando no se toca; al parar, settleAfterRecording reconcilia igual.
        await this.queueTask(async () => {
          // El modo de grabación decide también si puede haber partida (modo off = ninguna salida).
          await this.syncMatchSegment();
          if (this.status.state === 'recording') return;
          await this.reconcileBuffer();
          this.setStatus({ state: this.bufferRunning ? 'buffering' : 'idle', error: null });
        });
      }
      // El mute del micrófono es una operación en caliente: se aplica también durante una grabación
      // (antes, apagar el micro grabando no surtía efecto hasta parar).
      this.applyMicMute();
    }
    return next;
  }

  /**
   * El sistema cambió de monitores: uno se encendió, se apagó o cambió de geometría.
   *
   * Hace falta porque el display objetivo se resuelve **al construir el pipeline** y libobs se queda
   * con ese device id: arrancar con el monitor seleccionado apagado dejaba la captura clavada en el
   * fallback para el resto de la sesión, aunque el monitor volviera (la única cura era guardar
   * ajustes, que sí reconstruye).
   *
   * Solo reconstruye si el display objetivo **cambió**: cada rebuild vacía el búfer de repetición y
   * estos eventos llegan por cualquier cosa (escala, work area, mover ventanas). Con una grabación
   * en curso se aplaza igual que un cambio de perfil: el clip se termina entero.
   */
  async displaysChanged(): Promise<void> {
    if (!this.obs.isInitialized || this.builtDisplay === null) return;
    if (sameDisplay(this.resolveTargetDisplay(this.store.load()), this.builtDisplay)) return;
    await this.queueRebuild(); // grabando, queda pendiente para el final (lo decide la tarea)
  }

  /**
   * Serializa operaciones que mutan el pipeline/la grabación (rebuilds y cambios de juego):
   * dos entradas concurrentes (timer del auto-switcher + hotkey, p. ej.) no deben poder leer
   * el mismo estado y duplicar stop/start de OBS. El fallo de una tarea queda en el estado
   * (error) pero NUNCA deja la cadena rechazada: una cadena envenenada saltearía todas las
   * tareas futuras y congelaría la captura hasta reiniciar.
   * OJO: solo los puntos de entrada públicos encolan; los internos llaman directo (encolar
   * desde dentro de una tarea encolada sería deadlock).
   */
  private queueTask(task: () => Promise<void>): Promise<void> {
    this.applying = this.applying.then(task).catch((err) => {
      this.setStatus({ error: err instanceof Error ? err.message : String(err) });
    });
    return this.applying;
  }

  /**
   * Rebuild encolado que respeta una grabación en curso. El estado se mira **cuando la tarea corre**,
   * no al encolar: si se encola mientras otra tarea está arrancando la grabación (estado aún
   * 'buffering'), al correr ya hay grabación, y reconstruir destruiría su salida con el clip dentro.
   * En ese caso queda pendiente y `settleAfterRecording` lo aplica al parar.
   */
  private queueRebuild(): Promise<void> {
    return this.queueTask(async () => {
      if (this.status.state === 'recording') {
        this.pendingRebuild = true;
        return;
      }
      await this.rebuildPipeline();
    });
  }

  /**
   * Reemplaza la lista de juegos en ejecución (fuente del detector multi-juego). Si el juego
   * activo dejó de correr, pasa al primero disponible (o a null); si no, lo conserva. Delega
   * en `applyActiveGame` el religado de audio, el buffer y (en modo auto) la grabación.
   */
  async setRunningGames(games: RunningGameMatch[]): Promise<void> {
    await this.queueTask(async () => {
      this.runningGames = games;
      const activeStillRunning =
        this.activeGame !== null && games.some((g) => g.name === this.activeGame!.name);
      const next = activeStillRunning
        ? games.find((g) => g.name === this.activeGame!.name)!
        : (games[0] ?? null);
      await this.applyActiveGame(next);
      // El juego de la partida pudo dejar de ser el activo (o de correr): la partida sigue o se corta.
      await this.syncMatchSegment();
    });
  }

  /**
   * Compat: fija un único juego detectado (o ninguno). El camino real es `setRunningGames`;
   * sin ejecutable se cae al lookup inverso (lossy) por nombre.
   */
  async setGameDetected(game: string | null, executable: string | null = null): Promise<void> {
    if (!game) return this.setRunningGames([]);
    const exe = executable ?? gameExecutableForName(game) ?? `${game.toLowerCase()}.exe`;
    return this.setRunningGames([{ name: game, executable: exe }]);
  }

  /**
   * Aplica el juego activo: actualiza el estado, reconstruye el pipeline si el perfil de captura
   * cambió (escritorio ↔ juego), religa el audio en caliente (modo apps) y, según el modo de
   * grabación, arranca/detiene la sesión (auto) o reconcilia el buffer (manual). Una grabación
   * en curso nunca se interrumpe: el rebuild queda pendiente hasta que termine.
   */
  private async applyActiveGame(next: RunningGameMatch | null): Promise<void> {
    const prevName = this.activeGame?.name ?? null;
    const nextName = next?.name ?? null;
    const changed = nextName !== prevName;
    // Mismo juego, otro ejecutable: su lanzador dejó paso al exe real (D4-BUG-1). Para la sesión y el
    // estado NO es un cambio de juego (`changed` sigue en false); solo hay que re-apuntar las fuentes.
    const exeChanged =
      !changed &&
      next !== null &&
      this.detectedGameExe !== null &&
      exeKey(next.executable) !== exeKey(this.detectedGameExe);

    this.activeGame = next;
    this.detectedGameExe = next?.executable ?? null;
    if (changed) this.setStatus({ detectedGame: nextName });

    if (!this.obs.isInitialized) return;
    const settings = this.getSettings();

    // Cambio de perfil (p. ej. escritorio → juego al lanzarse uno): la escena y las fuentes de
    // audio son otras, así que hay que reconstruir. Con una grabación en curso se aplaza:
    // cortar el clip a medias sería peor que grabarlo entero con el perfil anterior.
    let rebuilt = false;
    if (this.pendingRebuild || this.profileChanged()) {
      if (this.status.state === 'recording') {
        this.pendingRebuild = true;
      } else {
        try {
          await this.rebuildPipeline();
          rebuilt = true;
        } catch (err) {
          this.setStatus({ error: err instanceof Error ? err.message : String(err) });
        }
      }
    }

    // Rotación DENTRO del perfil de juego (juego A → juego B, o el mismo juego que cambia de
    // ejecutable): las fuentes se religan en caliente, sin reconstruir — un rebuild destruiría el
    // replay buffer y su contenido. Si acabamos de reconstruir, el pipeline nuevo ya apunta al juego;
    // y fuera del perfil de juego no hay a qué apuntar: en escritorio se captura el PC entero.
    // Religar es un `update` de la fuente, no toca las salidas: vale también con una grabación en curso.
    const rotacionDeJuego = (changed || exeChanged) && !rebuilt && this.builtProfile === 'game';
    if (rotacionDeJuego && settings.audioMode === 'apps' && settings.gameAudioEnabled) {
      try {
        this.obs.updateGameAudioTarget(this.detectedGameExe);
      } catch (err) {
        this.setStatus({ error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (rotacionDeJuego) {
      try {
        this.obs.updateGameCaptureTarget(this.detectedGameExe, settings);
      } catch (err) {
        this.setStatus({ error: err instanceof Error ? err.message : String(err) });
      }
      // El exe real acaba de relevar a su lanzador: su ventana suele aparecer DESPUÉS del proceso
      // (anti-cheat), y el bucle del build pudo haber terminado ya (apuntó al lanzador o agotó el
      // tope). Como tras un rebuild, se reintenta hasta que la ventana del exe nuevo exista.
      if (exeChanged) this.startAimRetries();
    }

    // Modo auto: la presencia/cambio de juego dirige la grabación de sesión.
    if (settings.recordingMode === 'auto') {
      await this.applyAutoRecording(changed, prevName, nextName);
      return;
    }

    // Modos manual/off: reconciliar el buffer con el juego, sin tocar una grabación en curso.
    if (this.status.state !== 'idle' && this.status.state !== 'buffering') return;
    try {
      await this.reconcileBuffer();
      this.setStatus({ state: this.bufferRunning ? 'buffering' : 'idle', error: null });
    } catch (err) {
      this.setStatus({ error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Modo auto: arranca la grabación cuando aparece un juego (null → alguno), la corta cuando
   * la lista queda vacía (alguno → null) y la reinicia al cambiar de juego activo (stop+start,
   * un clip por sesión). Simplificación: en modo auto toda grabación se considera de sesión.
   */
  private async applyAutoRecording(
    changed: boolean,
    prevName: string | null,
    nextName: string | null,
  ): Promise<void> {
    try {
      if (changed && prevName && nextName) {
        // El clip que termina pertenece al juego anterior. Si el usuario había cortado a
        // mano (idle/buffering), el cambio de juego reanuda la sesión con el nuevo.
        if (this.status.state === 'recording') await this.stopSessionRecording(prevName);
        if (this.status.state === 'idle' || this.status.state === 'buffering') {
          await this.startSessionRecording();
        }
      } else if (nextName && !prevName) {
        await this.startSessionRecording();
      } else if (!nextName && prevName) {
        await this.stopSessionRecording(prevName);
      }
    } catch (err) {
      this.setStatus({ error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Arranca la grabación de sesión (modo auto), asegurando antes el buffer si corresponde. */
  private async startSessionRecording(): Promise<void> {
    if (this.status.state === 'recording') return;
    // El buffer sigue disponible para el replay hotkey mientras dura la sesión.
    if (this.shouldBuffer() && !this.bufferRunning) await this.startBuffer();
    await this.obs.startRecording();
    this.sessionGameName = this.activeGame?.name ?? null; // el juego de ESTA sesión, aunque cambie
    this.setStatus({ state: 'recording', error: null });
  }

  /**
   * Corta la grabación de sesión (modo auto), guarda el clip y reconcilia el buffer.
   * `game` etiqueta el clip: al cambiar de juego, el status ya apunta al NUEVO y la
   * sesión que termina pertenece al anterior.
   */
  private async stopSessionRecording(game: string | null = this.status.detectedGame): Promise<void> {
    if (this.status.state !== 'recording') return;
    const raw = await this.obs.stopRecording();
    // El juego es el que tenía la sesión al arrancar: al cambiar de juego, el status ya apunta al
    // nuevo pero el clip que se cierra es del anterior.
    const juego = this.sessionGameName !== undefined ? this.sessionGameName : game;
    const file = await this.finishSavedClip(raw, juego);
    this.sessionGameName = undefined;
    await this.settleAfterRecording();
    this.setStatus({
      state: this.bufferRunning ? 'buffering' : 'idle',
      error: null,
      lastClipPath: file,
    });
    this.emitClipSaved(file, 'recording', juego);
  }

  /**
   * Grabar/parar/guardar replay van por la MISMA cola que los rebuilds: si no, un juego que se
   * lanza justo al pulsar grabar reconstruiría el pipeline con la salida a medio arrancar y la
   * señal 'start' de libobs no llegaría nunca (grabación muerta con "timeout esperando señal").
   * Encoladas, el rebuild ve el estado 'recording' ya asentado y se aplaza.
   */
  async startRecording(): Promise<CaptureStatus> {
    await this.queueTask(() => this.doStartRecording());
    return this.getStatus();
  }

  private async doStartRecording(): Promise<void> {
    if (this.getSettings().recordingMode === 'off') return;
    if (this.currentProfile() === 'none') {
      this.setStatus({ error: NOTHING_TO_CAPTURE });
      return;
    }
    if (this.status.state !== 'buffering' && this.status.state !== 'idle') return;
    try {
      this.syncOverlayProtection(true); // proteger antes de que la salida arranque
      // Grabando a mano el replay sobra: el buffer se para para no codificar dos veces ni mantener
      // el búfer en RAM; settleAfterRecording → reconcileBuffer lo rearranca al parar. Se para a
      // pelo y no con stopBuffer(): su syncOverlayProtection() vería el estado aún en 'buffering'
      // y desprotegería el overlay unos frames justo antes de que arranque la grabación.
      if (this.bufferRunning) {
        await this.obs.stopReplayBuffer();
        this.bufferRunning = false;
      }
      await this.obs.startRecording();
      // La grabación es del juego con el que empieza, no del que esté activo al pararla.
      this.sessionGameName = this.activeGame?.name ?? null;
      this.setStatus({ state: 'recording', error: null });
    } catch (err) {
      // El buffer ya se paró y la grabación no arrancó: sin esto quedaba 'buffering' sin buffer.
      await this.recoverAfterRecordingError();
      this.setStatus({
        state: this.bufferRunning ? 'buffering' : 'idle',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Un fallo de libobs al arrancar o parar la grabación manual deja el buffer como estuviera (parado
   * por la propia grabación) y una sesión a medias. Se realinea el buffer con lo esperado —y se
   * aplica el rebuild pendiente si lo hay— sin que un segundo fallo tape el error original.
   */
  private async recoverAfterRecordingError(): Promise<void> {
    this.sessionGameName = undefined;
    try {
      await this.settleAfterRecording();
    } catch {
      // el estado real lo refleja bufferRunning; el error que ve el usuario es el de la grabación
    }
  }

  async stopRecording(): Promise<CaptureStatus> {
    await this.queueTask(() => this.doStopRecording());
    return this.getStatus();
  }

  private async doStopRecording(): Promise<void> {
    if (this.status.state !== 'recording') return;
    try {
      const raw = await this.obs.stopRecording();
      const juego =
        this.sessionGameName !== undefined ? this.sessionGameName : this.status.detectedGame;
      const file = await this.finishSavedClip(raw, juego);
      this.sessionGameName = undefined;
      await this.settleAfterRecording();
      this.syncOverlayProtection(); // la salida ya paró: desproteger tarde
      this.setStatus({
        state: this.bufferRunning ? 'buffering' : 'idle',
        error: null,
        lastClipPath: file,
      });
      this.emitClipSaved(file, 'recording', juego);
    } catch (err) {
      // La grabación manual pausó el buffer: si parar falla, hay que rearrancarlo igual (antes
      // quedaba 'idle' con el replay muerto hasta el siguiente cambio de juego o de ajustes).
      await this.recoverAfterRecordingError();
      this.setStatus({
        state: this.bufferRunning ? 'buffering' : 'idle',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async saveReplay(): Promise<CaptureStatus> {
    await this.queueTask(() => this.doSaveReplay());
    return this.getStatus();
  }

  private async doSaveReplay(): Promise<void> {
    if (this.getSettings().recordingMode === 'off') return;
    if (this.currentProfile() === 'none') {
      this.setStatus({ error: NOTHING_TO_CAPTURE });
      return;
    }
    if (this.status.state !== 'buffering' && this.status.state !== 'recording') return;
    // Grabación manual: el buffer está parado (doStartRecording) y no hay nada que guardar. No es
    // un error, así que no va al status: se avisa aparte para que el overlay lo diga.
    if (this.status.state === 'recording' && !this.bufferRunning) {
      this.emit('replay-skipped');
      return;
    }
    try {
      const raw = await this.obs.saveReplay();
      const file = await this.finishSavedClip(raw, this.status.detectedGame);
      this.setStatus({ error: null, lastClipPath: file });
      this.emitClipSaved(file, 'replay');
    } catch (err) {
      this.setStatus({ error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Clips automáticos
  //
  // Reglas (spec/work/feature-eventos-auto-clip/plan.md, «Invariantes de grabación»): todo lo que toca
  // libobs pasa por la cola; la partida nunca cambia `status.state` ni `bufferRunning`; un fallo suyo
  // se registra y deja la partida sin clips, sin tocar el búfer ni la grabación manual. El recorte con
  // ffmpeg va FUERA de la cola: es trabajo sobre archivos ya cerrados y no debe retrasar los atajos.

  /** Carpeta de trabajo de la partida (temporales; la biblioteca no la escanea). */
  matchDir(): string {
    return join(this.outputDir(), MATCH_DIR_NAME);
  }

  /** ¿Hay un segmento de partida grabándose ahora mismo? */
  matchRecordingActive(): boolean {
    return this.match?.segmentStart != null;
  }

  /** Empieza una partida de un juego post-partida: se graba a un temporal mientras dure. */
  async beginMatch(game: string): Promise<void> {
    await this.queueTask(async () => {
      if (this.match) await this.closeMatch();
      // El nombre real del juego activo, si es este: con él se etiquetan los clips, como los manuales.
      const activo = this.activeGame?.name;
      const displayName = activo && this.isActiveAutoClipGame(game) ? activo : game;
      this.match = { game, displayName, segments: [], segmentStart: null };
      await this.syncMatchSegment();
    });
  }

  /** Termina la partida: se cierra la grabación y se guarda hasta que lleguen sus eventos. */
  async endMatch(game: string): Promise<void> {
    await this.queueTask(async () => {
      if (this.match?.game !== game) return;
      await this.closeMatch();
    });
  }

  /**
   * Corta los clips de la última partida terminada de `game` y borra su grabación. Devuelve los clips
   * guardados. Sin planes (o sin partida grabada) solo libera los temporales.
   */
  async saveMatchClips(game: string, plans: readonly ClipPlan[]): Promise<string[]> {
    let state: MatchRecordingState | null = null;
    await this.queueTask(async () => {
      const i = this.pendingMatches.findIndex((p) => p.state.game === game);
      if (i < 0) return;
      const [pending] = this.pendingMatches.splice(i, 1);
      clearTimeout(pending.expiry);
      state = pending.state;
    });
    const match = state as MatchRecordingState | null;
    if (!match) return [];
    const saved: string[] = [];
    try {
      for (const [i, plan] of plans.entries()) {
        const cut = locateCut(plan, match.segments);
        if (!cut) continue;
        const file = await this.cutToLibrary(
          cut,
          plan,
          match.displayName,
          `${TEMP_FILE_PREFIX}corte-${this.now()}-${i}.mp4`,
        );
        if (file) saved.push(file);
      }
    } finally {
      this.deleteSegments(match.segments);
    }
    return saved;
  }

  /**
   * Clip en vivo (LoL): guarda el búfer de repetición y recorta de él el tramo del plan. Sin búfer
   * corriendo (modo off, o grabación manual, que lo pausa) no guarda nada, igual que el atajo de
   * replay en ese caso.
   */
  async saveLiveClip(plan: ClipPlan): Promise<string | null> {
    let raw: string | null = null;
    let savedAt = 0;
    let gameName = plan.game;
    await this.queueTask(async () => {
      if (this.getSettings().recordingMode === 'off' || !this.bufferRunning) return;
      if (!this.isActiveAutoClipGame(plan.game)) return;
      gameName = this.activeGame!.name;
      try {
        const file = await this.obs.saveReplay();
        savedAt = this.now();
        // Fuera de la carpeta de clips YA: si la biblioteca escaneara ahora, no lo tomaría por un clip.
        mkdirSync(this.matchDir(), { recursive: true });
        raw = join(this.matchDir(), `${TEMP_FILE_PREFIX}replay-${savedAt}.mp4`);
        renameSync(file, raw);
      } catch (err) {
        console.error('[auto-clips] no se pudo guardar el búfer para un clip en vivo:', err);
        raw = null;
      }
    });
    const source = raw as string | null;
    if (!source) return null;
    try {
      const dur = await this.media.probeDurationSec(source);
      const cut = dur ? locateInReplay(plan, source, savedAt, dur) : null;
      if (!cut) return null;
      return await this.cutToLibrary(cut, plan, gameName, `${TEMP_FILE_PREFIX}corte-${savedAt}.mp4`);
    } finally {
      this.deleteFiles([source]);
    }
  }

  /** Antes de salir: cierra el segmento en curso y tira las partidas sin procesar. */
  async discardMatches(): Promise<void> {
    await this.queueTask(async () => {
      await this.stopMatchSegment();
      const all = [...(this.match ? [this.match] : []), ...this.pendingMatches.map((p) => p.state)];
      for (const p of this.pendingMatches) clearTimeout(p.expiry);
      this.pendingMatches = [];
      this.match = null;
      for (const m of all) this.deleteSegments(m.segments);
      this.syncOverlayProtection();
    });
  }

  /** Recorta, nombra con el evento y lleva el clip a la carpeta del juego. Null si el corte falla. */
  private async cutToLibrary(
    cut: SegmentCut,
    plan: ClipPlan,
    gameName: string,
    tempName: string,
  ): Promise<string | null> {
    const out = join(this.matchDir(), tempName);
    if (!(await this.media.cut(cut, out))) {
      this.deleteFiles([out]);
      return null;
    }
    const file = await this.finishSavedClip(out, gameName, { label: plan.label, date: new Date(plan.start) });
    this.setStatus({ lastClipPath: file });
    this.emitClipSaved(file, 'replay', gameName);
    return file;
  }

  /** Cierra la partida en curso y la deja esperando sus eventos. Llamar dentro de la cola. */
  private async closeMatch(): Promise<void> {
    const m = this.match;
    if (!m) return;
    await this.stopMatchSegment();
    this.match = null;
    const expiry = setTimeout(() => {
      const i = this.pendingMatches.findIndex((p) => p.state === m);
      if (i >= 0) this.pendingMatches.splice(i, 1);
      this.deleteSegments(m.segments);
    }, MATCH_EVENTS_TIMEOUT_MS);
    expiry.unref?.();
    this.pendingMatches.push({ state: m, expiry });
  }

  /** ¿Puede grabarse la partida ahora? Solo con el juego activo en perfil de juego y salidas permitidas. */
  private canRecordMatch(game: string): boolean {
    return (
      this.obs.isInitialized &&
      this.getSettings().recordingMode !== 'off' &&
      this.builtProfile === 'game' &&
      !this.pendingRebuild &&
      this.isActiveAutoClipGame(game)
    );
  }

  /** ¿El juego activo es este juego del catálogo? (el nombre del detector puede llevar ® o ™). */
  private isActiveAutoClipGame(game: string): boolean {
    return autoClipGame(this.activeGame?.name)?.game === game;
  }

  /** Arranca o corta el segmento según toque. Idempotente; nunca lanza. Llamar dentro de la cola. */
  private async syncMatchSegment(): Promise<void> {
    const m = this.match;
    if (!m) return;
    const debe = this.canRecordMatch(m.game);
    if (debe && m.segmentStart === null) await this.startMatchSegment();
    else if (!debe && m.segmentStart !== null) await this.stopMatchSegment();
  }

  private async startMatchSegment(): Promise<void> {
    const m = this.match;
    if (!m || m.segmentStart !== null) return;
    try {
      mkdirSync(this.matchDir(), { recursive: true });
      this.syncOverlayProtection(true); // proteger antes de que la salida arranque
      await this.obs.startMatchRecording(this.matchDir());
      m.segmentStart = this.now();
    } catch (err) {
      console.error('[auto-clips] no se pudo grabar la partida:', err);
      m.segmentStart = null;
    }
    this.syncOverlayProtection();
  }

  /** Cierra el segmento en curso (si lo hay) y lo apunta. Nunca lanza. */
  private async stopMatchSegment(): Promise<void> {
    const m = this.match;
    if (!m || m.segmentStart === null) return;
    const start = m.segmentStart;
    try {
      const file = await this.obs.stopMatchRecording();
      m.segments.push({ file, start, end: this.now() });
    } catch (err) {
      console.error('[auto-clips] el segmento de partida no se cerró bien:', err);
    }
    m.segmentStart = null;
    this.syncOverlayProtection();
  }

  private deleteSegments(segments: readonly RecordedSegment[]): void {
    this.deleteFiles(segments.map((s) => s.file));
  }

  private deleteFiles(files: readonly string[]): void {
    for (const f of files) {
      try {
        rmSync(f, { force: true });
      } catch {
        // best-effort: lo que quede lo barre el arranque siguiente
      }
    }
  }

  /** Vacía la carpeta de trabajo (restos de un cierre sucio). Solo contiene temporales nuestros. */
  private clearMatchDir(): void {
    try {
      rmSync(this.matchDir(), { recursive: true, force: true });
    } catch {
      // best-effort
    }
  }

  shutdown(): void {
    this.stopAimRetries();
    for (const p of this.pendingMatches) clearTimeout(p.expiry);
    this.pendingMatches = [];
    this.match = null;
    this.obs.shutdown();
    this.hapticListener.stop();
    this.controllerListener.stop();
    this.bufferRunning = false;
    this.builtProfile = null;
    // Ya no se captura nada: que no quede una ventana protegida de más si la app sigue viva un rato.
    this.syncOverlayProtection();
    this.setStatus({ state: 'unavailable', error: null });
  }

  outputDir(): string {
    const settings = this.store.load();
    return settings.outputDir || this.env.defaultOutputDir;
  }

  /** Perfil de captura que toca ahora mismo (ajustes + juego detectado). */
  private currentProfile(): CaptureProfile {
    return captureProfile(this.getSettings(), this.detectedGameExe !== null);
  }

  /** ¿El perfil que toca difiere del que se construyó? (pipeline desactualizado) */
  private profileChanged(): boolean {
    return this.builtProfile !== null && this.builtProfile !== this.currentProfile();
  }

  /** ¿Debería estar corriendo el buffer con los ajustes y el juego actuales? */
  private shouldBuffer(): boolean {
    const s = this.getSettings();
    // Modo off: nunca se bufferiza (las salidas quedan bloqueadas aunque libobs esté vivo).
    if (s.recordingMode === 'off') return false;
    // Perfil 'none': no hay fuente de vídeo, no hay nada que bufferizar.
    if (this.currentProfile() === 'none') return false;
    return s.bufferMode === 'always' || this.status.detectedGame !== null;
  }

  private async startBuffer(): Promise<void> {
    // Proteger ANTES de que la salida empiece: desproteger tarde y proteger pronto. Al revés
    // quedarían unos frames con el overlay dentro del búfer, y ese búfer se puede guardar después.
    this.syncOverlayProtection(true);
    await this.obs.startReplayBuffer();
    this.bufferRunning = true;
  }

  private async stopBuffer(): Promise<void> {
    await this.obs.stopReplayBuffer();
    this.bufferRunning = false;
    this.syncOverlayProtection();
  }

  /**
   * Recalcula si el overlay de rendimiento debe ocultarse de las capturas y lo emite **solo si
   * cambió**. `capturandoForzado` sirve para adelantarse a una salida que está a punto de arrancar:
   * el estado interno aún no lo refleja y hay que proteger antes, no después.
   */
  private syncOverlayProtection(capturandoForzado?: boolean): void {
    const capturando =
      capturandoForzado ??
      (this.bufferRunning || this.status.state === 'recording' || this.match?.segmentStart != null);
    const proteger = needsContentProtection(this.builtProfile ?? 'none', capturando);
    if (proteger === this.overlayProtected) return;
    this.overlayProtected = proteger;
    this.emit('overlay-protection', proteger);
  }

  /**
   * Cierre de una grabación: si el perfil cambió mientras se grababa (un juego se lanzó o se
   * cerró), ahora sí se reconstruye el pipeline; si no, basta con alinear el buffer.
   */
  private async settleAfterRecording(): Promise<void> {
    if (this.pendingRebuild || this.profileChanged()) {
      await this.rebuildPipeline();
      return;
    }
    await this.reconcileBuffer();
  }

  /** Alinea el buffer con lo esperado (el juego pudo abrirse/cerrarse durante la grabación). */
  private async reconcileBuffer(): Promise<void> {
    // Sin pipeline (el último build falló) no hay salidas que arrancar ni parar: se reconstruye.
    if (this.pendingRebuild) {
      await this.rebuildPipeline();
      return;
    }
    if (this.shouldBuffer() && !this.bufferRunning) await this.startBuffer();
    else if (!this.shouldBuffer() && this.bufferRunning) await this.stopBuffer();
  }

  /**
   * Display a grabar: el del índice configurado y, si no se resuelve (monitor apagado o
   * desconectado), el primario como fallback. Único punto de resolución: `rebuildPipeline` y
   * `displaysChanged` tienen que decidir igual o la comparación de «cambió el display» mentiría.
   */
  private resolveTargetDisplay(settings: CaptureSettings): DisplayInfo {
    return this.env.displayByIndex?.(settings.screenMonitorIndex) ?? this.env.primaryDisplay;
  }

  private async rebuildPipeline(): Promise<void> {
    const settings = this.store.load();
    const outputDir = this.outputDir();
    mkdirSync(outputDir, { recursive: true });
    const screen = this.resolveTargetDisplay(settings);
    // buildPipeline destruye TODAS las salidas en su primera línea: el segmento de partida se cierra
    // antes, entero (`wrote` incluido), y si sigue tocando grabar se abre otro al final.
    await this.stopMatchSegment();
    // ANTES de construir: buildPipeline destruye las salidas anteriores en su primera línea, así que
    // si lanza a mitad ya no hay buffer aunque esta marca dijera que sí.
    this.bufferRunning = false;
    try {
      this.obs.buildPipeline(settings, screen, outputDir, this.detectedGameExe);
    } catch (err) {
      // Sin pipeline no se puede ni grabar ni bufferizar: el siguiente evento (ajustes, juego)
      // vuelve a intentarlo, y mientras tanto el estado dice la verdad.
      this.pendingRebuild = true;
      this.builtProfile = null;
      this.setStatus({ state: 'idle' });
      throw err;
    }
    this.builtProfile = captureProfile(settings, this.detectedGameExe !== null);
    this.builtDisplay = screen;
    this.pendingRebuild = false;
    this.applyMicMute(); // el rebuild resetea el mute; re-aplicar el estado del PTT
    if (this.shouldBuffer()) {
      await this.startBuffer();
      this.setStatus({ state: 'buffering', error: null });
    } else {
      this.setStatus({ state: 'idle', error: null });
    }
    // Es el único camino por el que pasan todos los cambios de perfil: aquí se recoge el caso de
    // pasar a `game` (se desprotege) o a `desktop` (lo cubre `startBuffer`, pero también el de
    // quedarse sin buffer, que desprotege).
    this.syncOverlayProtection();
    this.startAimRetries();
    await this.syncMatchSegment();
  }

  /**
   * Arranca el re-apuntado a la ventana del juego. El pipeline recién construido ya intentó
   * apuntar; esto cubre el caso en que la ventana todavía no existía (anti-cheat: el proceso
   * aparece antes que la ventana). Fuera del perfil de juego no hay nada que esperar.
   */
  private startAimRetries(): void {
    this.stopAimRetries();
    if (this.builtProfile !== 'game') return;
    this.aimAttempts = 0;
    this.aimTimer = setInterval(() => this.tickAimRetry(), AIM_RETRY_INTERVAL_MS);
    this.aimTimer.unref?.();
  }

  private stopAimRetries(): void {
    if (this.aimTimer) clearInterval(this.aimTimer);
    this.aimTimer = null;
  }

  /** Un intento: si el backend dice que ya está apuntado, o se agota el tope, se para el bucle. */
  private tickAimRetry(): void {
    this.aimAttempts++;
    let listo = false;
    try {
      listo = this.obs.retryAimGameWindow(this.getSettings(), this.detectedGameExe);
    } catch {
      // Reintentar es best-effort: un fallo puntual de libobs no debe tumbar el bucle ni la app.
    }
    if (listo || this.aimAttempts >= AIM_RETRY_MAX) this.stopAimRetries();
  }

  private emitClipSaved(
    filePath: string,
    source: ClipSource,
    game: string | null = this.status.detectedGame,
  ): void {
    const info: ClipSavedInfo = { filePath, source, game };
    this.emit('clip-saved', info);
  }

  private setStatus(patch: Partial<CaptureStatus>): void {
    this.status = { ...this.status, ...patch };
    this.emit('status', this.getStatus());
  }
}
