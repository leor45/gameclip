import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RocketLeagueApiStatus } from '@shared/game-events';
import { RL_DEFAULT_PORT } from './detectors/rocket-league';

/**
 * Configuración de la Stats API de Rocket League. El juego trae `DefaultStatsAPI.ini` en su carpeta
 * de instalación con `PacketSendRate=0` (apagada); los ajustes del usuario van en `TAStatsAPI.ini`
 * de `Documentos\My Games\Rocket League\TAGame\Config`, que lo sobrescribe (el mismo patrón que sus
 * `TAInput.ini` y `TASystemSettings.ini`). GameClip solo escribe el del usuario, y solo cuando este
 * lo pide desde Ajustes.
 */
export const RL_SECTION = 'TAGame.MatchStatsExporter_TA';
/** Envíos por segundo de `UpdateState`: los justos para saber qué coche es el del jugador. */
export const RL_PACKET_RATE = 10;

export function rocketLeagueUserIni(documentsDir: string): string {
  return join(documentsDir, 'My Games', 'Rocket League', 'TAGame', 'Config', 'TAStatsAPI.ini');
}

export function rocketLeagueDefaultIni(installDir: string): string {
  return join(installDir, 'TAGame', 'Config', 'DefaultStatsAPI.ini');
}

/** Valores de la sección del exportador en un `.ini` (claves sin distinguir mayúsculas). */
export function readStatsSection(text: string): { port?: number; packetSendRate?: number } {
  const out: { port?: number; packetSendRate?: number } = {};
  let enSeccion = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      enSeccion = sec[1].trim().toLowerCase() === RL_SECTION.toLowerCase();
      continue;
    }
    if (!enSeccion) continue;
    const kv = /^([^=]+)=(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].trim().toLowerCase();
    const value = Number(kv[2].replace(/;.*$/, '').trim());
    if (!Number.isFinite(value)) continue;
    if (key === 'port') out.port = value;
    else if (key === 'packetsendrate') out.packetSendRate = value;
  }
  return out;
}

function leer(file: string | null): string | null {
  if (!file) return null;
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}

/** Estado efectivo: lo del usuario manda sobre lo de la instalación, clave a clave. */
export function rocketLeagueApiStatus(
  userIni: string,
  defaultIni: string | null,
): RocketLeagueApiStatus {
  const user = leer(userIni);
  const def = leer(defaultIni);
  const u = user ? readStatsSection(user) : {};
  const d = def ? readStatsSection(def) : {};
  const port = u.port ?? d.port ?? RL_DEFAULT_PORT;
  const rate = u.packetSendRate ?? d.packetSendRate ?? 0;
  return { enabled: rate > 0 && port > 0, port, configPath: userIni };
}

/**
 * Activa la API en el `.ini` del usuario: crea el archivo o la sección si faltan y fija
 * `PacketSendRate`, sin tocar el resto (otras secciones, comentarios, `Port`). Respeta el salto de
 * línea que ya tuviera.
 */
export function enableStatsApiText(text: string | null, rate = RL_PACKET_RATE): string {
  if (!text || !text.trim()) return `[${RL_SECTION}]\r\nPacketSendRate=${rate}\r\n`;
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let inicio = -1;
  let fin = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const sec = /^\s*\[(.+)\]\s*$/.exec(lines[i]);
    if (!sec) continue;
    if (inicio >= 0) {
      fin = i;
      break;
    }
    if (sec[1].trim().toLowerCase() === RL_SECTION.toLowerCase()) inicio = i;
  }
  if (inicio < 0) {
    const base = text.replace(/(\r?\n)*$/, '');
    return `${base}${nl}${nl}[${RL_SECTION}]${nl}PacketSendRate=${rate}${nl}`;
  }
  for (let i = inicio + 1; i < fin; i++) {
    if (/^\s*packetsendrate\s*=/i.test(lines[i])) {
      lines[i] = `PacketSendRate=${rate}`;
      return lines.join(nl);
    }
  }
  lines.splice(inicio + 1, 0, `PacketSendRate=${rate}`);
  return lines.join(nl);
}

export function enableRocketLeagueApi(userIni: string): void {
  mkdirSync(dirname(userIni), { recursive: true });
  writeFileSync(userIni, enableStatsApiText(leer(userIni)), 'utf8');
}
