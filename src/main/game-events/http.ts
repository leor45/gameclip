import { request } from 'node:https';

export class HttpError extends Error {
  constructor(readonly status: number, url: string) {
    super(`HTTP ${status} en ${url}`);
  }
}

export type HttpJson = (url: string, headers?: Record<string, string>) => Promise<unknown>;

/**
 * GET JSON por HTTPS. El certificado se valida siempre, **salvo** en `127.0.0.1`: las APIs locales de
 * los juegos (Riot Client, LoL) usan uno autofirmado y su documentación indica ignorarlo.
 */
export const httpsJson: HttpJson = (url, headers = {}) =>
  new Promise((resolve, reject) => {
    const u = new URL(url);
    const local = u.hostname === '127.0.0.1';
    const req = request(
      u,
      { method: 'GET', headers, rejectUnauthorized: !local, timeout: 10_000 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 400) return reject(new HttpError(status, `${u.origin}${u.pathname}`));
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
