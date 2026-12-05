import { existsSync, statSync } from 'node:fs';
import { runFfmpeg, type SpawnFfmpeg } from './spawn';

/** `Duration: 00:01:00.03` del stderr de `ffmpeg -i`, en segundos; null si no aparece. */
export function parseDurationSec(stderr: string): number | null {
  const m = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(stderr);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** Duración de un vídeo. Best-effort: si ffmpeg no arranca o no la da, null. */
export async function probeDurationSec(
  spawnFn: SpawnFfmpeg,
  ffmpegPath: string,
  file: string,
): Promise<number | null> {
  try {
    const { stderr } = await runFfmpeg(spawnFn, ffmpegPath, ['-hide_banner', '-i', file]);
    return parseDurationSec(stderr);
  } catch {
    return null;
  }
}

/**
 * Argumentos para copiar un tramo **sin recodificar** (`-c copy`, todas las pistas). Con `-ss` antes
 * de `-i` ffmpeg salta al keyframe anterior al inicio pedido, así que el tramo puede empezar hasta un
 * GOP antes (unos segundos): para un clip es contexto de más, nunca un corte a mitad de la jugada.
 */
export function cutArgs(input: string, startSec: number, durationSec: number, output: string): string[] {
  return [
    '-hide_banner',
    '-y',
    '-ss',
    Math.max(0, startSec).toFixed(3),
    '-i',
    input,
    '-t',
    Math.max(0.1, durationSec).toFixed(3),
    '-map',
    '0',
    '-c',
    'copy',
    '-avoid_negative_ts',
    'make_zero',
    '-movflags',
    '+faststart',
    output,
  ];
}

/** Recorta el tramo. `true` solo si ffmpeg terminó bien y dejó un archivo con contenido. */
export async function cutSegment(
  spawnFn: SpawnFfmpeg,
  ffmpegPath: string,
  input: string,
  startSec: number,
  durationSec: number,
  output: string,
): Promise<boolean> {
  try {
    const { code } = await runFfmpeg(spawnFn, ffmpegPath, cutArgs(input, startSec, durationSec, output));
    return code === 0 && existsSync(output) && statSync(output).size > 0;
  } catch {
    return false;
  }
}
