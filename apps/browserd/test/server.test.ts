import { mkdtempSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNullLogger } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { serveBrowser, type BrowserService } from '../src/index.js';

function ask(path: string, lines: string[]): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const out: unknown[] = [];
    let buf = '';
    const sock = createConnection(path, () => {
      sock.write(lines.map((l) => `${l}\n`).join(''));
    });
    sock.on('error', reject);
    sock.on('data', (c) => {
      buf += c.toString();
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        out.push(JSON.parse(buf.slice(0, nl)));
        buf = buf.slice(nl + 1);
      }
      if (out.length === lines.length) {
        sock.end();
        resolve(out);
      }
    });
  });
}

describe('browser socket server protocol', () => {
  it('answers each JSON line in order; invalid requests get bad_request; the socket is 0660', async () => {
    const seen: string[] = [];
    const service: BrowserService = {
      handle: (req) => {
        seen.push(req.url);
        return Promise.resolve({
          id: req.id,
          final_url: req.url,
          status: 200,
          title: 'T',
          html: '<p>x</p>',
          blocked: false,
        });
      },
      close: () => Promise.resolve(),
      stats: () => ({ pages: 0, launches: 0 }),
    };
    const socketPath = join(mkdtempSync(join(tmpdir(), 'brd-')), 'b.sock');
    const server = await serveBrowser({ service, socketPath, logger: createNullLogger() });
    expect(statSync(socketPath).mode & 0o777).toBe(0o660);
    const answers = await ask(socketPath, [
      JSON.stringify({ id: 'a', url: 'https://a.example/', timeout_ms: 1000, screenshot: false }),
      'not json',
      JSON.stringify({ id: 'c', url: 'file:///etc/passwd', timeout_ms: 1000, screenshot: false }),
      JSON.stringify({ id: 'd', url: 'https://d.example/', timeout_ms: 999999, screenshot: false }),
    ]);
    expect(answers).toMatchObject([
      { id: 'a', final_url: 'https://a.example/', status: 200 },
      { id: '?', error: { code: 'bad_request' } },
      { id: 'c', error: { code: 'bad_request' } },
      { id: 'd', error: { code: 'bad_request' } },
    ]);
    expect(seen).toEqual(['https://a.example/']);
    server.close();
  });
});
