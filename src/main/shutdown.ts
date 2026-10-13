/**
 * Cierre ordenado de la app.
 *
 * Vive fuera de `index.ts` para poder testearlo: montar un `app.on('will-quit')` en un test exigiría
 * Electron entero. El orden **no es cosmético**, es la causa del bug de `fix/tray-destruida-al-cerrar`:
 * `CaptureManager.shutdown()` no es silencioso —emite un `status` final (idle)— y ese evento lo
 * escuchan la bandeja y el overlay. Si se destruyen antes, el status le pega a un `Tray` muerto y
 * Electron muestra "Tray is destroyed" como excepción no controlada.
 *
 * Regla: **primero se apaga lo que emite, después se destruye lo que escucha.**
 */

export interface PartesDelCierre {
  unregisterHotkeys: () => void;
  /** Hook de teclado/ratón del push-to-talk y los atajos de ratón. */
  globalHook: { stop(): void };
  clearTimers: () => void;
  detector: { stop(): void } | null;
  /** Al apagarse emite un `status` final; sus oyentes tienen que seguir vivos. */
  capture: { shutdown(): void } | null;
  overlay: { destroy(): void } | null;
  tray: { destroy(): void } | null;
  api: { close(): void } | null;
  /**
   * Borra las carpetas de `%TEMP%` que dejaron las ejecuciones anteriores del portable (ver
   * `temp-cleanup.ts`). Va como callback para que este módulo no dependa del disco ni de Electron.
   */
  limpiarTemporales: () => void;
}

export function teardown(partes: PartesDelCierre): void {
  const pasos: Array<[string, () => void]> = [
    // Emisores: se callan primero, para que nadie genere eventos durante el cierre.
    ['hotkeys', () => partes.unregisterHotkeys()],
    ['hook global', () => partes.globalHook.stop()],
    ['timers', () => partes.clearTimers()],
    ['detector de juegos', () => partes.detector?.stop()],
    ['captura', () => partes.capture?.shutdown()],
    // Oyentes: recién ahora, cuando ya nadie les va a hablar.
    ['overlay', () => partes.overlay?.destroy()],
    ['bandeja', () => partes.tray?.destroy()],
    ['api', () => partes.api?.close()],
    // Al final: no aporta nada al cierre en sí, y así ningún fallo suyo retrasa lo que importa.
    ['temporales', () => partes.limpiarTemporales()],
  ];

  // Cada paso es independiente: si uno falla, el cierre TERMINA igual. Si no, una excepción a mitad
  // de camino dejaría libobs corriendo y el puerto de la API tomado — que es lo que pasaba.
  for (const [nombre, paso] of pasos) {
    try {
      paso();
    } catch (err) {
      console.error(`[cierre] '${nombre}' falló:`, err);
    }
  }
}

/** Lo que el cierre necesita de la captura para no dejar una grabación a medias. */
export interface CapturaAlSalir {
  getStatus(): { state: string };
  stopRecording(): Promise<unknown>;
}

/**
 * Antes de salir, cierra **de verdad** la grabación en curso (señal `wrote` incluida), para que el
 * clip quede reproducible, en la carpeta de su juego y catalogado. Sin esto, `teardown` destruía la
 * salida activa: el MP4 quedaba con el vídeo en negro y solo el audio.
 *
 * Nunca rechaza y nunca cuelga el cierre: si parar falla o tarda más de `timeoutMs`, se sale igual.
 */
export async function finalizarGrabacion(capture: CapturaAlSalir, timeoutMs: number): Promise<void> {
  if (capture.getStatus().state !== 'recording') return;
  let timer: NodeJS.Timeout | undefined;
  const tope = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([capture.stopRecording().then(() => undefined), tope]);
  } catch (err) {
    console.error('[cierre] no se pudo parar la grabación antes de salir:', err);
  } finally {
    clearTimeout(timer);
  }
}

/** Lo que el cierre necesita de la captura para no dejar la grabación de partida a medias. */
export interface PartidaAlSalir {
  matchRecordingActive(): boolean;
  discardMatches(): Promise<void>;
}

/**
 * Antes de salir, cierra **de verdad** el segmento de partida de los clips automáticos (la misma
 * regla que `finalizarGrabacion`: `teardown` no debe destruir una salida activa) y borra sus
 * temporales: sin la partida terminada no hay eventos que recortar. Nunca rechaza ni cuelga el cierre.
 */
export async function finalizarPartida(capture: PartidaAlSalir, timeoutMs: number): Promise<void> {
  if (!capture.matchRecordingActive()) return;
  let timer: NodeJS.Timeout | undefined;
  const tope = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([capture.discardMatches(), tope]);
  } catch (err) {
    console.error('[cierre] no se pudo cerrar la grabación de partida antes de salir:', err);
  } finally {
    clearTimeout(timer);
  }
}
