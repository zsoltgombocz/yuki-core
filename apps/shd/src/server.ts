import { chmodSync, existsSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { shellRequestSchema, type ShellResponse } from '@yuki/agent';
import { toError, type Logger } from '@yuki/kernel';
import type { Runner } from './runner.js';

/** Largest request line (command + stdin) accepted. */
const MAX_REQUEST_BYTES = 1_100_000;

/**
 * Serve the shell protocol on a Unix socket: newline-delimited
 * JSON, one request → one answer per line, in order per connection. The
 * socket is created with mode 0660 (owner `yuki-sh`, group `yukiws`).
 */
export function serveShell(deps: {
  runner: Runner;
  socketPath: string;
  logger: Logger;
}): Promise<Server> {
  if (existsSync(deps.socketPath)) rmSync(deps.socketPath);
  const server = createServer((sock) => {
    let buf = '';
    let chain: Promise<void> = Promise.resolve();
    const answer = (r: ShellResponse): void => {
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
          const req = shellRequestSchema.safeParse(raw);
          if (!req.success) {
            const id =
              typeof raw === 'object' && raw !== null && 'id' in raw && typeof raw.id === 'string'
                ? raw.id
                : '?';
            answer(badRequest(id, 'invalid request'));
            return;
          }
          try {
            answer(await deps.runner.run(req.data));
          } catch (e) {
            deps.logger.error({ err: toError(e) }, 'command failed');
            answer({
              ...badRequest(req.data.id, 'the runner failed'),
              error: { code: 'spawn_failed', message: 'the runner failed' },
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

function badRequest(id: string, message: string): ShellResponse {
  return {
    id,
    exit_code: -1,
    stdout: '',
    stderr: '',
    truncated: false,
    timed_out: false,
    duration_ms: 0,
    changed: [],
    error: { code: 'bad_request', message },
  };
}
