import { closeSync, openSync, readSync, statSync } from 'node:fs';

/**
 * Sigue un log que el juego va escribiendo, como `tail -f`, sondeando su tamaño. Entrega solo las
 * líneas **nuevas** (las que se añaden después de `start`), salvo que se pida `fromStart`.
 *
 * - Si el archivo encoge (el juego lo recreó al arrancar), se vuelve a leer desde el principio.
 * - Una línea a medio escribir se guarda hasta que llega su salto de línea.
 * - Se abre en solo lectura y se cierra en cada vuelta: el juego sigue pudiendo rotarlo o borrarlo.
 */
export class LogTail {
  private pos = 0;
  private partial = '';
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly file: string,
    private readonly onLine: (line: string) => void,
    private readonly intervalMs = 1000,
  ) {}

  start(fromStart = false): void {
    if (this.timer) return;
    this.pos = fromStart ? 0 : this.size();
    this.partial = '';
    this.timer = setInterval(() => this.poll(), this.intervalMs);
    this.timer.unref?.();
    if (fromStart) this.poll();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private size(): number {
    try {
      return statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  /** Una vuelta: lee lo añadido desde la última. Público para los tests. */
  poll(): void {
    const size = this.size();
    if (size < this.pos) {
      this.pos = 0;
      this.partial = '';
    }
    if (size === this.pos) return;
    let fd: number;
    try {
      fd = openSync(this.file, 'r');
    } catch {
      return;
    }
    try {
      // Tope por vuelta: un log de 40 MB recién recreado no debe bloquear el proceso principal.
      const len = Math.min(size - this.pos, 4 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      const read = readSync(fd, buf, 0, len, this.pos);
      this.pos += read;
      const text = this.partial + buf.subarray(0, read).toString('utf8');
      const lines = text.split(/\r?\n/);
      this.partial = lines.pop() ?? '';
      for (const line of lines) if (line) this.onLine(line);
    } catch {
      // Lectura best-effort: se reintenta en la próxima vuelta.
    } finally {
      closeSync(fd);
    }
  }
}
