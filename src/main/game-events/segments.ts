/** Un trozo grabado de la partida: archivo y su ventana en reloj local (epoch ms). */
export interface RecordedSegment {
  file: string;
  start: number;
  end: number;
}

/** Tramo que hay que copiar de un archivo, en segundos desde su inicio. */
export interface SegmentCut {
  file: string;
  startSec: number;
  durationSec: number;
}

/** Un clip con menos de esto grabado no vale la pena (el evento cayó fuera de lo que se grabó). */
export const MIN_CUT_SEC = 2;

/**
 * Dónde está grabado el tramo `[start, end]`: el segmento que más lo cubre, recortado a sus bordes.
 * Una partida se parte en segmentos si el pipeline se reconstruyó a mitad (cambio de ajustes, de
 * monitor…); un tramo que cruza el corte se queda con la parte más larga. `null` si no hay grabado
 * al menos `MIN_CUT_SEC` del tramo.
 */
export function locateCut(
  range: { start: number; end: number },
  segments: readonly RecordedSegment[],
): SegmentCut | null {
  let best: { seg: RecordedSegment; from: number; to: number } | null = null;
  for (const seg of segments) {
    const from = Math.max(range.start, seg.start);
    const to = Math.min(range.end, seg.end);
    if (to <= from) continue;
    if (!best || to - from > best.to - best.from) best = { seg, from, to };
  }
  if (!best || (best.to - best.from) / 1000 < MIN_CUT_SEC) return null;
  return {
    file: best.seg.file,
    startSec: (best.from - best.seg.start) / 1000,
    durationSec: (best.to - best.from) / 1000,
  };
}

/**
 * Tramo dentro de un replay recién guardado: el archivo termina en `savedAt` y dura `durationSec`, así
 * que empieza en `savedAt − durationSec`. Igual que `locateCut`, con un único segmento.
 */
export function locateInReplay(
  range: { start: number; end: number },
  file: string,
  savedAt: number,
  durationSec: number,
): SegmentCut | null {
  return locateCut(range, [{ file, start: savedAt - durationSec * 1000, end: savedAt }]);
}
