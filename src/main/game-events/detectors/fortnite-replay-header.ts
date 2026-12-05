import { closeSync, openSync, readSync } from 'node:fs';

/** Magia de las repeticiones locales de Unreal (`FLocalFileNetworkReplayStreamer`). */
export const REPLAY_MAGIC = 0x1ca2e27f;
/** `ELocalFileReplayVersions::CustomVersions`. */
const CUSTOM_VERSIONS = 7;

export interface ReplayHeader {
  fileVersion: number;
  lengthMs: number;
  friendlyName: string;
  /** `true` mientras el juego sigue escribiendo la partida. */
  isLive: boolean;
}

/**
 * Lee solo la cabecera de una repetición de Fortnite: es lo que hace falta para saber si la partida
 * sigue en curso sin parsearla entera (eso lo hace el helper .NET, una vez, al terminar).
 *
 * Formato: `uint32 magic · uint32 fileVersion · [tabla de versiones, v ≥ 7] · uint32 lengthInMS ·
 * uint32 networkVersion · uint32 changelist · FString friendlyName · uint32 isLive · …`. Un FString es un `int32` de longitud
 * (negativo = UTF-16) seguido de los caracteres con su terminador. Devuelve `null` si el archivo no
 * es una repetición o aún no tiene la cabecera completa.
 */
export function parseReplayHeader(buf: Buffer): ReplayHeader | null {
  try {
    if (buf.length < 24 || buf.readUInt32LE(0) !== REPLAY_MAGIC) return null;
    const fileVersion = buf.readUInt32LE(4);
    let pos = 8;
    // Desde la versión 7 (`CustomVersions`) va una tabla `int32 n · n × { FGuid, int32 }`.
    if (fileVersion >= CUSTOM_VERSIONS) {
      const n = buf.readInt32LE(pos);
      if (n < 0 || n > 64) return null;
      pos += 4 + n * 20;
    }
    const lengthMs = buf.readUInt32LE(pos);
    pos += 12; // lengthInMS · networkVersion · changelist
    const len = buf.readInt32LE(pos);
    pos += 4;
    let friendlyName: string;
    if (len < 0) {
      const bytes = -len * 2;
      friendlyName = buf.subarray(pos, pos + bytes).toString('utf16le');
      pos += bytes;
    } else {
      friendlyName = buf.subarray(pos, pos + len).toString('latin1');
      pos += len;
    }
    if (Math.abs(len) > 4096 || pos + 4 > buf.length) return null;
    const isLive = buf.readUInt32LE(pos) !== 0;
    return { fileVersion, lengthMs, friendlyName: friendlyName.replace(/\0+$/, ''), isLive };
  } catch {
    return null;
  }
}

export function readReplayHeader(file: string): ReplayHeader | null {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return parseReplayHeader(buf.subarray(0, n));
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}
