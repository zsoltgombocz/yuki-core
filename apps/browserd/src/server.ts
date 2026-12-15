import { chmodSync, existsSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { browserRequestSchema, type BrowserResponse } from '@yuki/agent';
import { toError, type Logger } from '@yuki/kernel';
import type { BrowserService } from './service.js';

/** Largest request line accepted. */
const MAX_REQUEST_BYTES = 16_384;

/**
 * Serve the browser protocol on a Unix socket: newline-delimited
 * JSON, one request → one answer per line. The socket is created with mode
 * 0660 so only the owner and the shared group (`yukibr`) can connect.
 */
export function serveBrowser(deps: {
  service: BrowserService;
  socketPath: string;
  logger: Logger;
}): Promise<Server> {
  if (existsSync(deps.socketPath)) rmSync(deps.socketPath);
  const server = createServer((sock) => {
    let buf = '';
    let chain: Promise<void> = Promise.resolve();
    const answer = (r: BrowserResponse): void => {
      if (!sock.destroyed) sock.write(`${JSON.stringify(r)}\n`);
    };
    sock.on('error', () => undefined);
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.length > MAX_REQUEST_BYTES && !buf.includes('\n')) {
        answer(badRequest('?', 'request too large'));
        sock.destroy();
        return;
      }
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        chain = chain.then(async () => {
          let raw: unknown;
          try {
            raw = JSON.parse(line);
          } catch {
            answer(badRequest('?', 'not JSON'));
            return;
          }
          const req = browserRequestSchema.safeParse(raw);
          if (!req.success) {
            const id =
              typeof raw === 'object' && raw !== null && 'id' in raw && typeof raw.id === 'string'
                ? raw.id
                : '?';
            answer(badRequest(id, 'invalid request'));
            return;
          }
          try {
            answer(await deps.service.handle(req.data));
          } catch (e) {
            deps.logger.error({ err: toError(e) }, 'request failed');
            answer({
              id: req.data.id,
              final_url: '',
              status: 0,
              title: '',
              blocked: false,
              error: { code: 'crashed', message: 'the browser failed' },
            });
          }
        });
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.socketPath, () => {
      chmodSync(deps.socketPath, 0o660);
      resolve(server);
    });
  });
}

function badRequest(id: string, message: string): BrowserResponse {
  return {
    id,
    final_url: '',
    status: 0,
    title: '',
    blocked: false,
    error: { code: 'bad_request', message },
  };
}
