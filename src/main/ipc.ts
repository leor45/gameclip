import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserWindow, app, desktopCapturer, dialog, ipcMain, screen, shell } from 'electron';
import { IpcChannel } from '@shared/ipc';
import type { CaptureFrameResult, IpcContract } from '@shared/ipc';
import { normalizeCaptureSettings, type CaptureSettings } from '@shared/capture';
import type { RocketLeagueApiStatus } from '@shared/game-events';
import { normalizePerfOverlay, type PerfOverlayConfig } from '@shared/perf';
import { normalizeExportRequest, type ExportRequest, type ExportResult } from '@shared/export';
import { computeGameStats, type ClipsQuery } from '@shared/library';
import {
  activeTrackIndexes,
  hasRoleTracks,
  normalizeSaveAudioEditRequest,
  type SaveAudioEditResult,
} from '@shared/tracks';
import type { ExcludedGame, GameIndex, InstalledGameInfo } from '@shared/games';
import { normalizeExcludedGames, normalizeRescanForce } from '@shared/games';
import { listAudioApps } from './capture/audio-apps';
import { isPawnIoInstalled } from './perf-metrics/pawnio';
import { saveClipFrame } from './capture/frame-capture';
import { takeAndRegisterScreenshot } from './capture/screenshot-action';
import { pickScreenshotSource } from './capture/screenshot-target';
import { checkForUpdates } from './updates';
import { exportAudioSelection } from './export/ffmpeg-args';
import { copyFileToClipboard } from './export/clipboard';
import type { CaptureManager } from './capture/manager';
import type { ExportManager } from './export/manager';
import type { LibraryManager } from './library/manager';
import type { StorageManager } from './library/storage-manager';

/**
 * Lo que el main sabe de los juegos instalados. El re-escaneo lo envuelve `main/index.ts`, que es
 * quien tiene que re-inyectar el índice nuevo en el detector y re-etiquetar la biblioteca.
 */
export interface GamesIpcDeps {
  index: () => GameIndex;
  rescan: (force: boolean) => Promise<GameIndex>;
  suggestName: (executable: string) => Promise<string | null>;
  installed: () => InstalledGameInfo[];
  setExcluded: (list: ExcludedGame[]) => Promise<ExcludedGame[]>;
  rocketLeagueStatus: () => RocketLeagueApiStatus;
  enableRocketLeague: () => RocketLeagueApiStatus;
}

/**
 * Iconos oficiales de juegos y apps (`main/icons`). Reciben lo que manda el renderer sin tipar: el
 * servicio valida (solo nombres de juego o de `.exe`, nunca rutas) y nunca rechaza.
 */
export interface IconsIpcDeps {
  forGame: (name: unknown) => Promise<string | null>;
  forExe: (executable: unknown) => Promise<string | null>;
}

export function registerIpcHandlers(
  capture: CaptureManager,
  library: LibraryManager | null,
  exporter: ExportManager | null,
  storage: StorageManager | null = null,
  pttAvailable: () => boolean = () => false,
  games: GamesIpcDeps | null = null,
  perfPreview: ((config: PerfOverlayConfig) => void) | null = null,
  icons: IconsIpcDeps | null = null,
): void {
  ipcMain.handle(
    IpcChannel.AppVersion,
    (): IpcContract[typeof IpcChannel.AppVersion]['response'] => ({
      version: app.getVersion(),
      electron: process.versions.electron,
    }),
  );

  ipcMain.handle(IpcChannel.AppCheckUpdate, () => checkForUpdates(app.getVersion()));

  ipcMain.handle(IpcChannel.CaptureGetStatus, () => capture.getStatus());
  ipcMain.handle(IpcChannel.CaptureGetSettings, () => capture.getSettings());
  ipcMain.handle(IpcChannel.CaptureGetEncoders, () => capture.getEncoders());
  ipcMain.handle(IpcChannel.CaptureSetSettings, (_event, partial: unknown) => {
    // El parcial viene del renderer: se normaliza contra los ajustes actuales.
    const current = capture.getSettings();
    // `excludedGames` solo cambia por `games:set-excluded` (y la sincronización): una sección de
    // Ajustes que guarda su copia de los ajustes no puede pisar lo que se sincronizó después.
    const next = normalizeCaptureSettings({
      ...current,
      ...((partial ?? {}) as Partial<CaptureSettings>),
      excludedGames: current.excludedGames,
    });
    return capture.setSettings(next);
  });
  ipcMain.handle(IpcChannel.CaptureGetAudioDevices, () => capture.getAudioDevices());
  ipcMain.handle(IpcChannel.CaptureGetPttAvailable, () => pttAvailable());
  // Preview del overlay de rendimiento: aplica en vivo sin persistir (guardar va por set-settings).
  ipcMain.handle(IpcChannel.PerfOverlayPreview, (_event, config: unknown) => {
    perfPreview?.(normalizePerfOverlay(config));
  });
  // Se consulta en cada apertura de Ajustes (no se cachea): el usuario puede instalar PawnIO con la
  // app abierta —es justo lo que le pedimos al enseñarle el enlace— y volver a mirar sin reiniciar.
  ipcMain.handle(IpcChannel.PerfPawnIoInstalled, () => isPawnIoInstalled());
  ipcMain.handle(IpcChannel.CaptureGetDisplays, async () => {
    const displays = screen.getAllDisplays();
    const primaryId = screen.getPrimaryDisplay().id;
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 320, height: 180 },
    });
    const fisicos = displays.map((d) => ({
      id: d.id,
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
    }));
    const thumbs = sources.map((s) => {
      const { width, height } = s.thumbnail.getSize();
      return { display_id: s.display_id, width, height };
    });
    return displays.map((d, index) => {
      // Mismo emparejamiento que las capturas: con la compatibilidad HDR activa las fuentes vienen
      // sin display_id, y así el monitor HDR también tiene preview en vez de quedar en blanco.
      const elegida = pickScreenshotSource({
        displays: fisicos,
        primaryId,
        monitorIndex: index,
        sources: thumbs,
      });
      const source = elegida.ok ? sources[elegida.sourceIndex] : undefined;
      return {
        index,
        label: d.label || `Display ${index + 1}`,
        width: d.size.width,
        height: d.size.height,
        primary: d.id === primaryId,
        thumbnailDataUrl: source?.thumbnail.toDataURL() ?? '',
      };
    });
  });
  ipcMain.handle(IpcChannel.CaptureSwitchGame, () => capture.switchGame());
  ipcMain.handle(IpcChannel.CaptureTakeScreenshot, () =>
    takeAndRegisterScreenshot(capture, library),
  );
  ipcMain.handle(IpcChannel.CaptureGetAudioApps, () => listAudioApps());
  ipcMain.handle(IpcChannel.CapturePickOutputDir, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opciones = {
      title: 'Elegir carpeta de clips',
      defaultPath: capture.outputDir(),
      properties: ['openDirectory', 'createDirectory'] as Array<
        'openDirectory' | 'createDirectory'
      >,
    };
    const eleccion = win
      ? await dialog.showOpenDialog(win, opciones)
      : await dialog.showOpenDialog(opciones);
    return eleccion.canceled || !eleccion.filePaths[0] ? null : eleccion.filePaths[0];
  });
  ipcMain.handle(IpcChannel.CaptureStartRecording, () => capture.startRecording());
  ipcMain.handle(IpcChannel.CaptureStopRecording, () => capture.stopRecording());
  ipcMain.handle(IpcChannel.CaptureSaveReplay, () => capture.saveReplay());

  // Iconos de juegos y apps. Sin servicio (o ante cualquier fallo) responde null y el renderer pone
  // el logo de GameClip: un icono nunca es motivo de error en la UI.
  ipcMain.handle(IpcChannel.IconsForGame, (_event, req: { name?: unknown } | undefined) =>
    icons ? icons.forGame(req?.name).catch(() => null) : null,
  );
  ipcMain.handle(IpcChannel.IconsForExe, (_event, req: { executable?: unknown } | undefined) =>
    icons ? icons.forExe(req?.executable).catch(() => null) : null,
  );

  // El índice de juegos instalados: lo consulta la UI de ajustes para mostrar los nombres reales y
  // para proponer uno al dar de alta un juego a mano.
  if (games) {
    ipcMain.handle(IpcChannel.GamesGetIndex, () => games.index());
    ipcMain.handle(IpcChannel.GamesRescan, (_event, options: unknown) =>
      games.rescan(normalizeRescanForce(options)),
    );
    ipcMain.handle(IpcChannel.GamesSuggestName, (_event, req: { executable?: unknown }) =>
      typeof req?.executable === 'string' ? games.suggestName(req.executable) : null,
    );
    ipcMain.handle(IpcChannel.GamesListInstalled, () => games.installed());
    ipcMain.handle(IpcChannel.GamesSetExcluded, (_event, list: unknown) =>
      games.setExcluded(normalizeExcludedGames(list)),
    );
    ipcMain.handle(IpcChannel.GamesRocketLeagueStatus, () => games.rocketLeagueStatus());
    ipcMain.handle(IpcChannel.GamesRocketLeagueEnable, () => games.enableRocketLeague());
  }

  // Sin biblioteca (DB no disponible): los invoke fallan con mensaje claro en el renderer.
  if (!library) return;
  const lib = library;
  ipcMain.handle(IpcChannel.LibraryList, (_event, query: unknown) =>
    lib.list(sanitizeQuery(query)),
  );
  ipcMain.handle(IpcChannel.LibraryGet, (_event, req: { id: number }) =>
    lib.getClip(mustId(req?.id)),
  );
  ipcMain.handle(IpcChannel.LibraryGames, () => library.games());
  ipcMain.handle(IpcChannel.LibraryGameStats, () => computeGameStats(lib.list({})));
  ipcMain.handle(IpcChannel.LibraryUpdate, (_event, req: { id: number; patch: unknown }) =>
    library.updateClip(mustId(req?.id), req?.patch),
  );
  ipcMain.handle(IpcChannel.LibraryDelete, (_event, req: { id: number }) =>
    library.deleteClip(mustId(req?.id)),
  );
  ipcMain.handle(IpcChannel.LibraryOpenFolder, (_event, req: { id: number }) => {
    const clip = library.getClip(mustId(req?.id));
    if (clip) shell.showItemInFolder(clip.filePath);
  });
  ipcMain.handle(
    IpcChannel.LibrarySetMedia,
    (_event, req: { id: number; durationSeconds?: unknown; thumbnailDataUrl?: unknown }) =>
      library.setClipMedia(mustId(req?.id), {
        durationSeconds: typeof req?.durationSeconds === 'number' ? req.durationSeconds : undefined,
        thumbnailDataUrl:
          typeof req?.thumbnailDataUrl === 'string' ? req.thumbnailDataUrl : undefined,
      }),
  );

  if (storage) {
    const stor = storage;
    ipcMain.handle(IpcChannel.LibraryGetStorageStats, () => stor.getStats(capture.outputDir()));
  }

  if (!exporter) return;
  let lastExportPath: string | null = null;

  ipcMain.handle(
    IpcChannel.ExportRun,
    async (event, rawRequest: unknown): Promise<ExportResult> => {
      // Un pedido inválido es un resultado, no una excepción: si el handler lanza, el `invoke` del
      // renderer rechaza y los editores se quedaban en «exportando» para siempre.
      let request: ExportRequest;
      try {
        request = normalizeExportRequest(rawRequest);
      } catch (err) {
        return { status: 'error', message: err instanceof Error ? err.message : String(err) };
      }
      const clip = lib.getClip(request.clipId);
      if (!clip) return { status: 'error', message: 'El clip ya no existe.' };
      if (exporter.isBusy) {
        return { status: 'error', message: 'Ya hay una exportación en curso.' };
      }

      const win = BrowserWindow.fromWebContents(event.sender);
      const defaultName = `${sanitizeFileName(clip.title)} (recorte).${request.format}`;
      const opciones = {
        title: 'Guardar recorte',
        defaultPath: join(app.getPath('videos'), defaultName),
        filters:
          request.format === 'mp4'
            ? [{ name: 'Video MP4', extensions: ['mp4'] }]
            : [{ name: 'GIF animado', extensions: ['gif'] }],
      };
      const eleccion = win
        ? await dialog.showSaveDialog(win, opciones)
        : await dialog.showSaveDialog(opciones);
      if (eleccion.canceled || !eleccion.filePath) return { status: 'canceled' };

      // La selección de audio viaja por nombre: el main sondea el archivo y lo traduce a ordinales
      // (`0:a:N`). El editor avanzado manda volúmenes por pista (`trackVolumes`), que tienen
      // precedencia y se traducen a ganancias; el editor simple manda `mutedTracks` (mute on/off).
      // Un archivo sin pistas de audio exporta sin audio (ver `exportAudioSelection`).
      const conSeleccion =
        request.format === 'mp4' &&
        (request.trackVolumes !== undefined || request.mutedTracks !== undefined);
      const { audioTracks, audioGains } = conSeleccion
        ? exportAudioSelection(await exporter.probeTracks(clip.filePath), request)
        : {};

      // Con cortes múltiples (Fase 3), el rango exterior sale del primer/último segmento.
      const segments = request.segments;
      const startSeconds = segments ? segments[0].start : request.startSeconds;
      const endSeconds = segments ? segments[segments.length - 1].end : request.endSeconds;

      const resultado = await exporter.run({
        inputPath: clip.filePath,
        outputPath: eleccion.filePath,
        startSeconds,
        endSeconds,
        format: request.format,
        quality: request.quality,
        audioTracks,
        audioGains,
        segments,
        reframe: request.reframe,
        sourceWidth: request.sourceWidth,
        sourceHeight: request.sourceHeight,
      });
      if (resultado.status === 'done' && resultado.outputPath) {
        lastExportPath = resultado.outputPath;
      }
      return resultado;
    },
  );
  const exp = exporter;
  ipcMain.handle(IpcChannel.ClipGetAudioTracks, (_event, req: { id: number }) => {
    const clip = lib.getClip(mustId(req?.id));
    return clip ? exp.probeTracks(clip.filePath) : [];
  });
  ipcMain.handle(IpcChannel.ClipGetAudioWaveforms, (_event, req: { id: number }) => {
    const clip = lib.getClip(mustId(req?.id));
    return clip ? exp.waveforms(clip.filePath) : [];
  });
  ipcMain.handle(
    IpcChannel.ClipGetTrackAudio,
    async (_event, req: { id: number; trackIndex: number }): Promise<ArrayBuffer> => {
      const clip = lib.getClip(mustId(req?.id));
      const trackIndex = Number(req?.trackIndex);
      if (!clip || !Number.isInteger(trackIndex) || trackIndex < 0) return new ArrayBuffer(0);
      const buf = await exp.trackAudio(clip.filePath, trackIndex);
      // Copia a un ArrayBuffer propio (el Buffer de Node puede compartir un pool más grande). El
      // Buffer siempre está respaldado por un ArrayBuffer (no Shared), de ahí el cast.
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    },
  );
  ipcMain.handle(
    IpcChannel.ClipSaveAudioEdit,
    async (_event, rawRequest: unknown): Promise<SaveAudioEditResult> => {
      const request = normalizeSaveAudioEditRequest(rawRequest);
      const clip = lib.getClip(request.clipId);
      if (!clip) return { status: 'error', message: 'El clip ya no existe.' };
      if (exp.isBusy) return { status: 'error', message: 'Hay una operación de ffmpeg en curso.' };

      const tracks = await exp.probeTracks(clip.filePath);
      if (!hasRoleTracks(tracks)) {
        return { status: 'error', message: 'Este clip no tiene pistas de audio por rol.' };
      }
      try {
        await exp.saveAudioEdit(
          clip.filePath,
          tracks,
          activeTrackIndexes(tracks, request.mutedTracks),
        );
      } catch (err) {
        return { status: 'error', message: err instanceof Error ? err.message : String(err) };
      }
      lib.setAudioEdit(clip.id, request.mutedTracks);
      return { status: 'done' };
    },
  );

  ipcMain.handle(
    IpcChannel.ClipCaptureFrame,
    async (_event, req: { clipId: number; pngBase64: string }): Promise<CaptureFrameResult> => {
      const clip = lib.getClip(mustId(req?.clipId));
      if (!clip) return { ok: false, message: 'Este vídeo ya no está en tu biblioteca.' };
      if (typeof req?.pngBase64 !== 'string' || req.pngBase64.length === 0) {
        return { ok: false, message: 'No se pudo leer el fotograma.' };
      }
      try {
        const path = await saveClipFrame({
          outputDir: capture.outputDir(),
          gameName: clip.game,
          pngBase64: req.pngBase64,
          library: lib,
        });
        return path ? { ok: true } : { ok: false, message: 'No se pudo guardar el fotograma.' };
      } catch {
        return { ok: false, message: 'No se pudo guardar el fotograma.' };
      }
    },
  );

  ipcMain.handle(IpcChannel.ExportCancel, () => exporter.cancel());
  ipcMain.handle(IpcChannel.ExportShowLast, () => {
    if (lastExportPath && existsSync(lastExportPath)) shell.showItemInFolder(lastExportPath);
  });
  ipcMain.handle(IpcChannel.ExportCopyLast, () => copyFileToClipboard(lastExportPath));
}

function sanitizeFileName(name: string): string {
  return name.replace(/[<>:"/\\|?*]+/g, '_').trim() || 'clip';
}

// El id viene del renderer: se valida antes de tocar la DB.
function mustId(id: unknown): number {
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    throw new Error('Id de clip inválido.');
  }
  return id;
}

function sanitizeQuery(query: unknown): ClipsQuery {
  if (typeof query !== 'object' || query === null) return {};
  const raw = query as Record<string, unknown>;
  return {
    search: typeof raw.search === 'string' ? raw.search : undefined,
    favoritesOnly: raw.favoritesOnly === true,
    game: typeof raw.game === 'string' && raw.game ? raw.game : undefined,
    withoutGame: raw.withoutGame === true,
  };
}
