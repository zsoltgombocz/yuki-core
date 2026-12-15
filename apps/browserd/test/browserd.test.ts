import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright-core';
import { createNullLogger, createSystemClock } from '@yuki/kernel';
import { WebSocketServer } from 'ws';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { createBrowserService, type BrowserLimits, type BrowserService } from '../src/index.js';

/**
 * Integration tests with a real headless Chromium. They
 * skip when no Playwright Chromium is installed (`npx playwright-core install
 * chromium-headless-shell` in apps/browserd). Real browser time, no sleeps.
 */

type Hit = { port: number; path: string };

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Server> {
  const s = createServer(handler);
  return new Promise((resolve) => {
    s.listen(0, '127.0.0.1', () => {
      resolve(s);
    });
  });
}
const portOf = (s: Server): number => (s.address() as AddressInfo).port;

let available = false;
let allowed: Server;
let target: Server;
let wss: WebSocketServer;
const hits: Hit[] = [];
let A = '';
let B = '';
let B_PORT = 0;

beforeAll(async () => {
  try {
    const b = await chromium.launch({ headless: true });
    await b.close();
    available = true;
  } catch {
    available = false;
  }
  // The blocked target: every hit is recorded; the tests expect none.
  target = await listen((req, res) => {
    hits.push({ port: portOf(target), path: req.url ?? '' });
    res.end('target');
  });
  B_PORT = portOf(target);
  B = `127.0.0.1:${String(B_PORT)}`;
  wss = new WebSocketServer({ server: target });
  wss.on('connection', () => {
    hits.push({ port: B_PORT, path: 'websocket' });
  });
  allowed = await listen((req, res) => {
    const url = req.url ?? '/';
    const html = (body: string, title = 'page'): void => {
      res.setHeader('content-type', 'text/html');
      res.end(`<html><head><title>${title}</title></head><body>${body}</body></html>`);
    };
    if (url === '/plain') {
      html('<p>hello from the fixture</p>', 'Plain');
      return;
    }
    if (url === '/to-plain' || url === '/to-to-plain') {
      res.statusCode = 302;
      res.setHeader('location', url === '/to-to-plain' ? '/to-plain' : '/plain');
      res.end();
      return;
    }
    if (url === '/img-redirect') {
      html('<img src="/redir-img">', 'ImgRedirect');
      return;
    }
    if (url === '/redir-img') {
      res.statusCode = 302;
      res.setHeader('location', `http://${B}/img-after-redirect`);
      res.end();
      return;
    }
    if (url === '/redirect') {
      res.statusCode = 302;
      res.setHeader('location', `http://${B}/after-redirect`);
      res.end();
      return;
    }
    if (url === '/kinds') {
      html(
        `<img src="http://${B}/img">
         <img src="http://10.0.0.1/img"><img src="http://100.64.0.1/img"><img src="http://169.254.169.254/latest/meta-data/">
         <iframe src="http://${B}/frame"></iframe>
         <script>
           fetch('http://${B}/fetch').catch(() => {});
           fetch('http://10.0.0.1/fetch').catch(() => {});
           fetch('http://169.254.169.254/latest/meta-data/').catch(() => {});
           const x = new XMLHttpRequest(); x.open('GET', 'http://100.64.0.1/xhr'); x.send();
           try { new WebSocket('ws://${B}/ws'); } catch (e) {}
           try { new WebSocket('ws://10.0.0.1/ws'); } catch (e) {}
           setTimeout(() => { location.href = 'http://${B}/nav'; }, 50);
         </script>`,
        'Kinds',
      );
      return;
    }
    if (url === '/set') {
      html(
        `<script>document.cookie = 'k=secret-cookie'; localStorage.setItem('k', 'secret-storage'); document.title = 'set';</script>`,
      );
      return;
    }
    if (url === '/read') {
      html(
        `<script>document.title = 'read:' + document.cookie + '|' + (localStorage.getItem('k') || '');</script>`,
      );
      return;
    }
    if (url === '/geo') {
      html(
        `<script>navigator.geolocation.getCurrentPosition(() => { document.title = 'granted'; }, () => { document.title = 'denied'; });</script>`,
      );
      return;
    }
    if (url === '/download') {
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-disposition', 'attachment; filename="x.bin"');
      res.end('binary');
      return;
    }
    if (url === '/slow') return; // never answers
    if (url === '/big') {
      html(`<img src="/blob">`, 'Big');
      return;
    }
    if (url === '/blob') {
      res.setHeader('content-type', 'image/png');
      res.end(Buffer.alloc(300_000));
      return;
    }
    if (url === '/challenge') {
      html('<p>Checking your browser before accessing</p>', 'Just a moment...');
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  A = `127.0.0.1:${String(portOf(allowed))}`;
});

afterAll(() => {
  wss.close();
  allowed.close();
  target.close();
});

function service(
  limits: Partial<BrowserLimits> = {},
  launch?: () => Promise<Browser>,
): { svc: BrowserService; blocked: string[] } {
  const blocked: string[] = [];
  const svc = createBrowserService({
    launch: launch ?? (() => chromium.launch({ headless: true })),
    resolve: () => Promise.resolve(['93.184.216.34']),
    limits: { pageTimeoutMs: 10_000, maxPageBytes: 5_000_000, restartAfterPages: 50, ...limits },
    logger: createNullLogger(),
    clock: createSystemClock(),
    allowHosts: [A],
    onBlocked: (u) => blocked.push(u),
  });
  return { svc, blocked };
}

const req = (path: string, extra: { timeout_ms?: number; screenshot?: boolean } = {}) => ({
  id: 'r1',
  url: path.startsWith('http') ? path : `http://${A}${path}`,
  timeout_ms: extra.timeout_ms ?? 10_000,
  screenshot: extra.screenshot ?? false,
});

const need = (ctx: TestContext): void => {
  if (!available) ctx.skip();
};

describe('yuki-browserd with a real Chromium', () => {
  it('renders a page: final url, status, title, html; a screenshot on request', async (ctx) => {
    need(ctx);
    const { svc } = service();
    const r = await svc.handle(req('/plain', { screenshot: true }));
    expect(r).toMatchObject({
      final_url: `http://${A}/plain`,
      status: 200,
      title: 'Plain',
      blocked: false,
    });
    expect(r.html).toContain('hello from the fixture');
    expect(
      Buffer.from(r.screenshot_png_base64 ?? '', 'base64')
        .subarray(1, 4)
        .toString(),
    ).toBe('PNG');
    await svc.close();
  }, 30_000);

  it('follows allowed redirects (final url) and checks every hop of a subresource', async (ctx) => {
    need(ctx);
    hits.length = 0;
    const { svc, blocked } = service();
    const r = await svc.handle(req('/to-to-plain'));
    expect(r).toMatchObject({ final_url: `http://${A}/plain`, title: 'Plain', status: 200 });
    await svc.handle(req('/img-redirect'));
    expect(blocked.some((u) => u.includes(`${B}/img-after-redirect`))).toBe(true);
    expect(hits).toEqual([]);
    await svc.close();
  }, 30_000);

  it('aborts every in-browser request kind to a blocked address', async (ctx) => {
    need(ctx);
    hits.length = 0;
    const { svc, blocked } = service();
    const direct = await svc.handle(req(`http://${B}/direct`));
    expect(direct.error?.code).toBe('blocked_address');
    const redirect = await svc.handle(req('/redirect'));
    expect(redirect.error?.code).toBe('blocked_address');
    await svc.handle(req('/kinds'));
    const has = (part: string): boolean => blocked.some((u) => u.includes(part));
    for (const part of [
      `${B}/direct`,
      `${B}/after-redirect`,
      `${B}/img`,
      '10.0.0.1/img',
      '100.64.0.1/img',
      '169.254.169.254/latest/meta-data/',
      `${B}/frame`,
      `${B}/fetch`,
      '10.0.0.1/fetch',
      '100.64.0.1/xhr',
      `ws://${B}/ws`,
      'ws://10.0.0.1/ws',
      `${B}/nav`,
    ])
      expect(has(part), part).toBe(true);
    expect(hits).toEqual([]);
    await svc.close();
  }, 60_000);

  it('a fresh incognito context per page; downloads and permission prompts are refused', async (ctx) => {
    need(ctx);
    const { svc } = service();
    expect((await svc.handle(req('/set'))).title).toBe('set');
    expect((await svc.handle(req('/read'))).title).toBe('read:|');
    expect((await svc.handle(req('/geo'))).title).toBe('denied');
    const dl = await svc.handle(req('/download'));
    expect(dl.error?.code).toBe('navigation_failed');
    await svc.close();
  }, 60_000);

  it('a page over its time or size limit stops with a structured error', async (ctx) => {
    need(ctx);
    const { svc } = service({ maxPageBytes: 100_000 });
    const slow = await svc.handle(req('/slow', { timeout_ms: 1_500 }));
    expect(slow.error?.code).toBe('timeout');
    const big = await svc.handle(req('/big'));
    expect(big.error?.code).toBe('too_large');
    await svc.close();
  }, 60_000);

  it('restarts after N pages and after a crash; one page at a time', async (ctx) => {
    need(ctx);
    let last: Browser | undefined;
    const { svc } = service({ restartAfterPages: 2 }, async () => {
      last = await chromium.launch({ headless: true });
      return last;
    });
    const results = await Promise.all([
      svc.handle(req('/plain')),
      svc.handle(req('/plain')),
      svc.handle(req('/plain')),
    ]);
    expect(results.every((r) => r.error === undefined)).toBe(true);
    expect(svc.stats()).toEqual({ pages: 3, launches: 2 });
    await last?.close(); // a crash: the browser is gone
    const after = await svc.handle(req('/plain'));
    expect(after.error).toBeUndefined();
    expect(svc.stats().launches).toBe(3);
    await svc.close();
  }, 90_000);

  it('a bot challenge page is reported as blocked, never evaded', async (ctx) => {
    need(ctx);
    const { svc } = service();
    const r = await svc.handle(req('/challenge'));
    expect(r.blocked).toBe(true);
    await svc.close();
  }, 30_000);
});
