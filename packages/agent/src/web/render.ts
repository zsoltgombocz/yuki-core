import { createConnection } from 'node:net';
import { z } from 'zod';
import { err, ok, type AppError, type Clock, type Result } from '@yuki/kernel';
import { htmlTitle, htmlToText } from './html.js';
import type { FetchedPage, FetchError, WebFetcher } from './fetch.js';

/** One request to `yuki-browserd` (one JSON line). */
export const browserRequestSchema = z.strictObject({
  id: z.string().min(1).max(64),
  /** Only http(s) pages; the service checks the address again. */
  url: z.url({ protocol: /^https?$/ }),
  timeout_ms: z.number().int().positive().max(120_000),
  screenshot: z.boolean(),
});
/** A request to the browser service. */
export type BrowserRequest = z.infer<typeof browserRequestSchema>;

/** Error codes of the browser service. */
export const BROWSER_ERROR_CODES = [
  'bad_request',
  'blocked_address',
  'timeout',
  'too_large',
  'navigation_failed',
  'crashed',
  'busy',
] as const;

/** One answer of `yuki-browserd` (one JSON line). */
export const browserResponseSchema = z.strictObject({
  id: z.string(),
  final_url: z.string(),
  status: z.number().int(),
  title: z.string(),
  html: z.string().optional(),
  text: z.string().optional(),
  screenshot_png_base64: z.string().optional(),
  /** A bot challenge page (captcha, "checking your browser"); never evaded. */
  blocked: z.boolean(),
  error: z
    .strictObject({ code: z.enum(BROWSER_ERROR_CODES), message: z.string().max(500) })
    .optional(),
});
/** An answer of the browser service. */
export type BrowserResponse = z.infer<typeof browserResponseSchema>;

/** A page rendered by the browser. */
export type RenderedPage = {
  url: string;
  title: string;
  status: number;
  html: string;
  blocked: boolean;
  screenshot?: Buffer;
};

/** Why a render failed; `unavailable` means the service could not be reached. */
export type RenderError = AppError<'unavailable' | (typeof BROWSER_ERROR_CODES)[number]>;

/** Renders a page in the isolated browser. */
export interface BrowserRenderer {
  render(
    url: string,
    opts: { screenshot: boolean; signal: AbortSignal },
  ): Promise<Result<RenderedPage, RenderError>>;
}

/** Largest answer line accepted from the service (HTML plus a screenshot). */
const MAX_LINE_BYTES = 40_000_000;

/**
 * Client of `yuki-browserd` over its Unix socket: one connection per page,
 * one request line, one answer line. Any connection problem is `unavailable`.
 */
export function createBrowserClient(deps: {
  socketPath: string;
  /** Page timeout sent to the service; the client waits 5 s longer. */
  timeoutMs: number;
  ids: () => string;
  clock: Clock;
}): BrowserRenderer {
  return {
    render(url, opts) {
      const req: BrowserRequest = {
        id: deps.ids(),
        url,
        timeout_ms: deps.timeoutMs,
        screenshot: opts.screenshot,
      };
      return new Promise((resolve) => {
        let done = false;
        let buf = '';
        const sock = createConnection(deps.socketPath);
        const finish = (r: Result<RenderedPage, RenderError>): void => {
          if (done) return;
          done = true;
          deps.clock.clearTimeout(timer);
          opts.signal.removeEventListener('abort', onAbort);
          sock.destroy();
          resolve(r);
        };
        const unavailable = (message: string): void => {
          finish(err({ code: 'unavailable', message }));
        };
        const onAbort = (): void => {
          finish(err({ code: 'timeout', message: 'the page took too long to render' }));
        };
        const timer = deps.clock.setTimeout(() => {
          finish(err({ code: 'timeout', message: 'the page took too long to render' }));
        }, deps.timeoutMs + 5_000);
        opts.signal.addEventListener('abort', onAbort, { once: true });
        sock.on('error', (e) => {
          unavailable(`browser service unreachable: ${e.message}`);
        });
        sock.on('connect', () => {
          sock.write(`${JSON.stringify(req)}\n`);
        });
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.length > MAX_LINE_BYTES) {
            unavailable('browser answer too large');
            return;
          }
          const nl = buf.indexOf('\n');
          if (nl < 0) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(buf.slice(0, nl));
          } catch {
            unavailable('browser answer is not JSON');
            return;
          }
          const r = browserResponseSchema.safeParse(parsed);
          if (!r.success || r.data.id !== req.id) {
            unavailable('browser answer has the wrong shape');
            return;
          }
          const a = r.data;
          if (a.error) {
            finish(err({ code: a.error.code, message: a.error.message }));
            return;
          }
          finish(
            ok({
              url: a.final_url,
              title: a.title,
              status: a.status,
              html: a.html ?? a.text ?? '',
              blocked: a.blocked,
              ...(a.screenshot_png_base64 !== undefined
                ? { screenshot: Buffer.from(a.screenshot_png_base64, 'base64') }
                : {}),
            }),
          );
        });
        sock.on('end', () => {
          unavailable('browser service closed the connection');
        });
      });
    },
  };
}

/**
 * Signs that a page only works with JavaScript: a `<noscript>`
 * asking to enable it, an empty app root, or a known SPA shell. Returns the
 * sign found, or undefined.
 */
export function jsOnlySign(html: string): string | undefined {
  const noscript = /<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi;
  for (const m of html.matchAll(noscript)) {
    if (
      /enable\s+javascript|javascript\s+(is\s+)?(required|disabled)|requires\s+javascript|turn\s+on\s+javascript/i.test(
        m[1] ?? '',
      )
    )
      return 'noscript asks for JavaScript';
  }
  const root =
    /<div\b[^>]*\bid\s*=\s*["'](root|app|__next|__nuxt|svelte|main-app)["'][^>]*>\s*<\/div>/i.exec(
      html,
    );
  if (root) return `empty app root #${root[1] ?? ''}`;
  if (/<app-root\b[^>]*>\s*<\/app-root>/i.test(html)) return 'empty Angular root';
  return undefined;
}

/** A page read by {@link fetchTwoTier}, with how it was read. */
export type TwoTierPage = FetchedPage & {
  /** Read with the browser. */
  rendered: boolean;
  /** The browser was wanted but could not be used; the tier-1 page is returned. */
  renderUnavailable?: boolean;
  /** A bot challenge page. */
  blocked?: boolean;
  screenshot?: Buffer;
};

/** Options of {@link fetchTwoTier}. */
export type TwoTierOptions = {
  mode: 'auto' | 'always' | 'never';
  minTextChars: number;
  screenshot: boolean;
  signal: AbortSignal;
};

/**
 * `web_fetch` in two tiers: plain HTTP first; the browser when
 * the mode is `always`, a screenshot is asked for, or (`auto`) the tier-1
 * text is shorter than `minTextChars` or shows JavaScript-only signs. A
 * browser that cannot be used falls back to the tier-1 page with
 * `renderUnavailable`. PDFs and other non-HTML types are never rendered.
 */
export async function fetchTwoTier(
  url: string,
  deps: { fetcher: WebFetcher; renderer?: BrowserRenderer },
  opts: TwoTierOptions,
): Promise<Result<TwoTierPage, FetchError | RenderError>> {
  const tier1 = opts.mode === 'always' ? undefined : await deps.fetcher.fetch(url, opts.signal);
  if (tier1 && !tier1.ok) {
    // Address, URL and type problems are final; the browser applies the same rules.
    return tier1;
  }
  const page = tier1?.value;
  const isHtml = page === undefined || page.contentType.includes('html');
  const wanted =
    opts.mode !== 'never' &&
    isHtml &&
    (opts.mode === 'always' ||
      opts.screenshot ||
      (page !== undefined &&
        (page.text.length < opts.minTextChars ||
          (page.html !== undefined && jsOnlySign(page.html) !== undefined))));
  if (!wanted && page) return ok({ ...page, rendered: false });
  if (!deps.renderer) {
    if (page) return ok({ ...page, rendered: false, renderUnavailable: true });
    return err({ code: 'unavailable', message: 'the browser is not available' });
  }
  const r = await deps.renderer.render(url, { screenshot: opts.screenshot, signal: opts.signal });
  if (!r.ok) {
    if (r.error.code === 'blocked_address') return r;
    if (page) return ok({ ...page, rendered: false, renderUnavailable: true });
    return r;
  }
  const v = r.value;
  return ok({
    url: v.url,
    ...(v.title !== ''
      ? { title: v.title }
      : htmlTitle(v.html) !== undefined
        ? { title: htmlTitle(v.html) ?? '' }
        : {}),
    contentType: 'text/html',
    text: htmlToText(v.html),
    truncated: false,
    rendered: true,
    ...(v.blocked ? { blocked: true } : {}),
    ...(v.screenshot ? { screenshot: v.screenshot } : {}),
  });
}
