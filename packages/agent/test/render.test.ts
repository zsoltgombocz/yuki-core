import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PUBLIC, privateTo } from '@yuki/memory';
import { createSystemClock, err, ok } from '@yuki/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBrowserClient,
  fetchTwoTier,
  jsOnlySign,
  type BrowserRenderer,
  type FetchedPage,
  type ScreenshotStore,
  type WebFetcher,
} from '../src/index.js';
import { setup, MORGAN } from './helpers.js';

const LONG = `<html><body><article><p>${'Real article text. '.repeat(60)}</p></article></body></html>`;
const SPA =
  '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
const NOSCRIPT = `<html><body><noscript>You need to enable JavaScript to run this app.</noscript><p>${'x '.repeat(400)}</p></body></html>`;

function fetcherOf(html: string, contentType = 'text/html'): WebFetcher & { calls: number } {
  const f = {
    calls: 0,
    fetch(url: string) {
      f.calls++;
      const page: FetchedPage = {
        url,
        contentType,
        text: html
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim(),
        html,
        truncated: false,
      };
      return Promise.resolve(ok(page));
    },
  };
  return f;
}

function rendererOf(html: string, extra: { screenshot?: Buffer; blocked?: boolean } = {}) {
  const r: BrowserRenderer & { calls: number } = {
    calls: 0,
    render(url) {
      r.calls++;
      return Promise.resolve(
        ok({
          url,
          title: 'Rendered',
          status: 200,
          html,
          blocked: extra.blocked ?? false,
          ...(extra.screenshot ? { screenshot: extra.screenshot } : {}),
        }),
      );
    },
  };
  return r;
}

const down: BrowserRenderer = {
  render: () => Promise.resolve(err({ code: 'unavailable', message: 'no socket' })),
};
const signal = new AbortController().signal;
const opts = (mode: 'auto' | 'always' | 'never', screenshot = false) => ({
  mode,
  minTextChars: 500,
  screenshot,
  signal,
});

describe('JavaScript-only signs', () => {
  it.each([
    ['an empty app root', SPA, 'empty app root #root'],
    ['a noscript asking for JavaScript', NOSCRIPT, 'noscript asks for JavaScript'],
    ['an empty Angular root', '<app-root></app-root>', 'empty Angular root'],
  ])('finds %s', (_, html, sign) => {
    expect(jsOnlySign(html)).toBe(sign);
  });

  it('a normal article has none', () => {
    expect(jsOnlySign(LONG)).toBeUndefined();
    expect(jsOnlySign('<noscript><img src="pixel.gif"></noscript>')).toBeUndefined();
  });
});

describe('two-tier web_fetch', () => {
  it('auto: a long plain page is not rendered', async () => {
    const renderer = rendererOf('<p>rendered</p>');
    const r = await fetchTwoTier(
      'https://a.example',
      { fetcher: fetcherOf(LONG), renderer },
      opts('auto'),
    );
    expect(r.ok && r.value.rendered).toBe(false);
    expect(renderer.calls).toBe(0);
  });

  it.each([
    ['short text', '<p>tiny</p>'],
    ['an SPA shell', SPA],
    ['a noscript notice (even with enough text)', NOSCRIPT],
  ])('auto: %s is rendered', async (_, html) => {
    const renderer = rendererOf(LONG);
    const r = await fetchTwoTier(
      'https://a.example',
      { fetcher: fetcherOf(html), renderer },
      opts('auto'),
    );
    expect(r.ok && r.value).toMatchObject({ rendered: true, title: 'Rendered' });
    expect(r.ok && r.value.text).toContain('Real article text.');
  });

  it('never: not even an SPA shell is rendered; always: the browser without tier 1', async () => {
    const renderer = rendererOf(LONG);
    const f = fetcherOf(SPA);
    const never = await fetchTwoTier('https://a.example', { fetcher: f, renderer }, opts('never'));
    expect(never.ok && never.value.rendered).toBe(false);
    expect(renderer.calls).toBe(0);
    const f2 = fetcherOf(LONG);
    const always = await fetchTwoTier(
      'https://a.example',
      { fetcher: f2, renderer },
      opts('always'),
    );
    expect(always.ok && always.value.rendered).toBe(true);
    expect(f2.calls).toBe(0);
  });

  it('PDFs and plain text are never rendered', async () => {
    const renderer = rendererOf(LONG);
    const r = await fetchTwoTier(
      'https://a.example/p.pdf',
      { fetcher: fetcherOf('tiny', 'application/pdf'), renderer },
      opts('auto'),
    );
    expect(r.ok && r.value.rendered).toBe(false);
    expect(renderer.calls).toBe(0);
  });

  it('a browser that is down falls back to tier 1 with render_unavailable', async () => {
    const r = await fetchTwoTier(
      'https://a.example',
      { fetcher: fetcherOf(SPA), renderer: down },
      opts('auto'),
    );
    expect(r.ok && r.value).toMatchObject({ rendered: false, renderUnavailable: true });
    const none = await fetchTwoTier('https://a.example', { fetcher: fetcherOf(SPA) }, opts('auto'));
    expect(none.ok && none.value.renderUnavailable).toBe(true);
  });

  it('a tier-1 refusal (blocked address) is final: the browser is not asked', async () => {
    const renderer = rendererOf(LONG);
    const fetcher: WebFetcher = {
      fetch: () =>
        Promise.resolve(err({ code: 'blocked_address', message: 'that address is not allowed' })),
    };
    const r = await fetchTwoTier('http://10.0.0.1', { fetcher, renderer }, opts('auto'));
    expect(renderer.calls).toBe(0);
    expect(!r.ok && r.error.code).toBe('blocked_address');
  });
});

describe('web_fetch tool with the browser tier', () => {
  it('marks rendered pages, bot checks, render_unavailable and describes screenshots with the run taint', async () => {
    const stored: { bytes: number; taint: unknown }[] = [];
    const screenshots: ScreenshotStore = {
      store(png, ctx) {
        const t = ctx.taint.current();
        stored.push({ bytes: png.length, taint: t.ok ? t.value : null });
        return Promise.resolve({ caption: 'a dark page with a chart of exomoons' });
      },
    };
    const s = setup({
      fetcher: fetcherOf(SPA),
      render: 'auto',
      renderer: rendererOf(LONG, { screenshot: Buffer.from('png-bytes') }),
      screenshots,
    });
    const ctx = s.ctx(privateTo(MORGAN.id));
    const r = await s.call('web_fetch', { url: 'https://app.example', screenshot: true }, ctx);
    expect(r.content).toContain('rendered="browser"');
    expect(r.content).toContain('[screenshot: a dark page with a chart of exomoons]');
    expect(stored).toEqual([{ bytes: 9, taint: privateTo(MORGAN.id) }]);

    const blocked = setup({
      fetcher: fetcherOf(SPA),
      render: 'auto',
      renderer: rendererOf('<p>Checking your browser</p>', { blocked: true }),
    });
    const b = await blocked.call('web_fetch', { url: 'https://cf.example' }, blocked.ctx(PUBLIC));
    expect(b.content).toContain('blocked="true"');
    expect(b.content).toContain('bot check');

    const unavailable = setup({ fetcher: fetcherOf(SPA), render: 'auto', renderer: down });
    const u = await unavailable.call(
      'web_fetch',
      { url: 'https://app.example' },
      unavailable.ctx(PUBLIC),
    );
    expect(u.content).toContain('note="render_unavailable"');
  });
});

describe('browser client (socket protocol)', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });

  const listen = (handle: (line: string, reply: (o: unknown) => void) => void): Promise<string> => {
    const path = join(mkdtempSync(join(tmpdir(), 'br-')), 'b.sock');
    server = createServer((sock) => {
      let buf = '';
      sock.on('data', (c) => {
        buf += c.toString();
        const nl = buf.indexOf('\n');
        if (nl >= 0)
          handle(buf.slice(0, nl), (o) => {
            sock.write(`${JSON.stringify(o)}\n`);
          });
      });
    });
    return new Promise((resolve) => {
      server?.listen(path, () => {
        resolve(path);
      });
    });
  };

  it('sends one request line and parses the answer, screenshot included', async () => {
    const path = await listen((line, reply) => {
      const req = JSON.parse(line) as { id: string; url: string; screenshot: boolean };
      expect(req).toMatchObject({ url: 'https://a.example/', screenshot: true, timeout_ms: 1000 });
      reply({
        id: req.id,
        final_url: 'https://a.example/final',
        status: 200,
        title: 'A',
        html: '<p>hi</p>',
        screenshot_png_base64: Buffer.from('png').toString('base64'),
        blocked: false,
      });
    });
    const c = createBrowserClient({
      socketPath: path,
      timeoutMs: 1000,
      ids: () => 'req-1',
      clock: createSystemClock(),
    });
    const r = await c.render('https://a.example/', { screenshot: true, signal });
    expect(r.ok && r.value).toMatchObject({ url: 'https://a.example/final', html: '<p>hi</p>' });
    expect(r.ok && r.value.screenshot?.toString()).toBe('png');
  });

  it('structured errors pass through; a missing socket or bad answer is unavailable', async () => {
    const path = await listen((line, reply) => {
      const req = JSON.parse(line) as { id: string };
      reply({
        id: req.id,
        final_url: '',
        status: 0,
        title: '',
        blocked: false,
        error: { code: 'timeout', message: 'page timed out' },
      });
    });
    const c = createBrowserClient({
      socketPath: path,
      timeoutMs: 1000,
      ids: () => 'r',
      clock: createSystemClock(),
    });
    const r = await c.render('https://a.example/', { screenshot: false, signal });
    expect(!r.ok && r.error.code).toBe('timeout');
    const missing = createBrowserClient({
      socketPath: '/nonexistent/b.sock',
      timeoutMs: 1000,
      ids: () => 'r',
      clock: createSystemClock(),
    });
    const m = await missing.render('https://a.example/', { screenshot: false, signal });
    expect(!m.ok && m.error.code).toBe('unavailable');
    const badPath = await listen((_line, reply) => {
      reply({ nope: true });
    });
    const bad = createBrowserClient({
      socketPath: badPath,
      timeoutMs: 1000,
      ids: () => 'r',
      clock: createSystemClock(),
    });
    const b = await bad.render('https://a.example/', { screenshot: false, signal });
    expect(!b.ok && b.error.code).toBe('unavailable');
  });
});
