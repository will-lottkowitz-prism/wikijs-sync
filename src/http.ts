import * as https from 'https';
import * as http from 'http';
import { URL } from 'url';

export interface HttpResult {
  status: number;
  text: string;
}

/**
 * One HTTP(S) request, resolved with the status and the whole body as text.
 * `timeoutMs` (optional) aborts a request that stalls — used by the cheap
 * server-version probe; real sync calls run without one.
 */
export function httpRequest(
  url: URL,
  method: string,
  headers: Record<string, string | number>,
  body?: Buffer | string,
  timeoutMs?: number
): Promise<HttpResult> {
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(url, { method, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: data }));
    });
    req.on('error', reject);
    if (timeoutMs !== undefined) {
      req.setTimeout(timeoutMs, () =>
        req.destroy(new Error(`request to ${url.host} timed out`))
      );
    }
    if (body !== undefined) req.write(body);
    req.end();
  });
}
