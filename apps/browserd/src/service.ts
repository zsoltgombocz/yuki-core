import { isIP } from 'node:net';
import type { Browser, BrowserContext, Route, WebSocketRoute } from 'playwright-core';
import { blockedAddressReason, type BrowserRequest, type BrowserResponse } from '@yuki/agent';
import { toError, type Clock, type Logger } from '@yuki/kernel';

/** Limits of the browser service (`tools.browser`). */
export type BrowserLimits = {
  /** Upper bound of one page; a request may ask for less. */
  pageTimeoutMs: number;
  /** Largest total of response bodies one page may load. */
  maxPageBytes: number;
  /** Relaunch the browser after this many pages. */
  restartAfterPages: number;
};

/** Dependencies of {@link createBrowserService}. */
export type BrowserServiceDeps = {
  launch: () => Promise<Browser>;
  /** Resolves a host name to its addresses. */
  resolve: (host: string) => Promise<string[]>;
  limits: BrowserLimits;
  logger: Logger;
  clock: Clock;
  /**
   * `host:port` pairs exempt from the block list. Tests only (the local
   * fixture server); never set in production.
   */
  allowHosts?: readonly string[];
  /** Called for every blocked request or WebSocket (URL only). */
  onBlocked?: (url: string) => void;
};

/** The browser service: renders one page at a time. */
export interface BrowserService {
  handle(req: BrowserRequest): Promise<BrowserResponse>;
  close(): Promise<void>;
  /** Pages rendered and browser launches so far. */
  stats(): { pages: number; launches: number };
}

/** Bot challenge pages: reported as `blocked`, never evaded. */
const CHALLENGE =
  /just a moment\.\.\.|checking your browser|verify you are (a )?human|attention required|are you a robot|captcha|cf-chl|challenge-platform/i;

/** Redirect hops followed per request (max 5). */
const MAX_REDIRECTS = 5;

const isRedirect = (status: number): boolean => status >= 300 && status < 400 && status !== 304;

/** Answer for a failed page. */
function failure(
  id: string,
  code: NonNullable<BrowserResponse['error']>['code'],
  message: string,
  finalUrl = '',
): BrowserResponse {
  return {
    id,
    final_url: finalUrl,
    status: 0,
    title: '',
    blocked: false,
    error: { code, message },
  };
}

/**
 * The headless browser service. Every page gets a fresh
 * incognito context (no profile, downloads refused, no permissions, service
 * workers blocked). Every network request of the page, each redirect hop and
 * every WebSocket is checked against the SSRF block list of web_fetch and aborted
 * when it points at a private, loopback, link-local, CGNAT or metadata
 * address. One page at a time; a page over its time or size limit is stopped
 * with a structured error; the browser is relaunched after
 * `restartAfterPages` pages and after a crash.
 */
export function createBrowserService(deps: BrowserServiceDeps): BrowserService {
  let browser: Browser | undefined;
  let pagesSinceLaunch = 0;
  let pages = 0;
  let launches = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const allow = new Set(deps.allowHosts ?? []);

  /** Why a URL must not be loaded, or undefined. */
  const blockedReason = async (raw: string): Promise<string | undefined> => {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return 'bad url';
    }
    if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:')
      return undefined;
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return `scheme ${u.protocol}`;
    const port =
      u.port !== '' ? u.port : u.protocol === 'https:' || u.protocol === 'wss:' ? '443' : '80';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (allow.has(`${host}:${port}`)) return undefined;
    if (isIP(host) !== 0) return blockedAddressReason(host);
    let addrs: string[];
    try {
      addrs = await deps.resolve(host);
    } catch {
      return 'dns failed';
    }
    if (addrs.length === 0) return 'dns failed';
    for (const a of addrs) {
      const why = blockedAddressReason(a);
      if (why !== undefined) return why;
    }
    return undefined;
  };

  const ensureBrowser = async (): Promise<Browser> => {
    if (browser && (!browser.isConnected() || pagesSinceLaunch >= deps.limits.restartAfterPages)) {
      const old = browser;
      browser = undefined;
      await old.close().catch(() => undefined);
      deps.logger.info({ pages: pagesSinceLaunch }, 'browser relaunched');
    }
    if (!browser) {
      browser = await deps.launch();
      launches++;
      pagesSinceLaunch = 0;
      browser.on('disconnected', () => {
        deps.logger.warn('browser disconnected');
      });
    }
    return browser;
  };

  const render = async (req: BrowserRequest): Promise<BrowserResponse> => {
    const timeoutMs = Math.min(req.timeout_ms, deps.limits.pageTimeoutMs);
    const first = await blockedReason(req.url);
    if (first !== undefined) {
      deps.onBlocked?.(req.url);
      return failure(req.id, 'blocked_address', 'that address is not allowed');
    }
    let b: Browser;
    try {
      b = await ensureBrowser();
    } catch (e) {
      deps.logger.error({ err: toError(e) }, 'browser launch failed');
      return failure(req.id, 'crashed', 'the browser could not start');
    }
    pagesSinceLaunch++;
    pages++;
    let context: BrowserContext | undefined;
    /** Set from route and page callbacks. */
    const st = {
      bytes: 0,
      tooLarge: false,
      crashed: false,
      blockedMain: false,
      /** A checked redirect target of the main document, navigated to by the service. */
      redirectTo: undefined as string | undefined,
    };
    const blocked: string[] = [];
    try {
      context = await b.newContext({
        acceptDownloads: false,
        serviceWorkers: 'block',
        permissions: [],
        javaScriptEnabled: true,
      });
      // Every request: own the redirects (a route sees only the first URL of a redirect
      // chain), check each hop, count the bytes.
      await context.route('**/*', async (route: Route) => {
        const request = route.request();
        const url = request.url();
        const why = await blockedReason(url);
        if (why !== undefined) {
          blocked.push(url);
          deps.onBlocked?.(url);
          if (request.isNavigationRequest() && request.frame().parentFrame() === null)
            st.blockedMain = true;
          await route.abort('blockedbyclient').catch(() => undefined);
          return;
        }
        if (st.tooLarge) {
          await route.abort('blockedbyclient').catch(() => undefined);
          return;
        }
        const isMain = request.isNavigationRequest() && request.frame().parentFrame() === null;
        try {
          let res = await route.fetch({ maxRedirects: 0, timeout: timeoutMs });
          // Redirects: the browser would follow a fulfilled 3xx without routing the next hop,
          // so every hop is checked here. The main document is navigated to by the service;
          // other requests are followed here, at most MAX_REDIRECTS hops.
          for (let hop = 0; isRedirect(res.status()); hop++) {
            const location = res.headers().location;
            if (location === undefined || hop >= MAX_REDIRECTS) break;
            const next = new URL(location, res.url()).href;
            if ((await blockedReason(next)) !== undefined) {
              blocked.push(next);
              deps.onBlocked?.(next);
              if (isMain) st.blockedMain = true;
              await route.abort('blockedbyclient').catch(() => undefined);
              return;
            }
            if (isMain) {
              st.redirectTo = next;
              await route.fulfill({ status: 200, contentType: 'text/html', body: '' });
              return;
            }
            res = await route.fetch({ url: next, maxRedirects: 0, timeout: timeoutMs });
          }
          const body = await res.body();
          st.bytes += body.length;
          if (st.bytes > deps.limits.maxPageBytes) {
            st.tooLarge = true;
            await route.abort('blockedbyclient').catch(() => undefined);
            return;
          }
          await route.fulfill({ response: res, body });
        } catch {
          await route.abort('failed').catch(() => undefined);
        }
      });
      await context.routeWebSocket(/.*/, async (ws: WebSocketRoute) => {
        const why = await blockedReason(ws.url());
        if (why !== undefined) {
          blocked.push(ws.url());
          deps.onBlocked?.(ws.url());
          await ws.close({ code: 1008, reason: 'blocked' });
          return;
        }
        ws.connectToServer();
      });
      const page = await context.newPage();
      page.on('crash', () => {
        st.crashed = true;
      });
      page.on('dialog', (d) => {
        void d.dismiss().catch(() => undefined);
      });
      const started = deps.clock.nowMs();
      let status = 0;
      try {
        let resp = await page.goto(req.url, { timeout: timeoutMs, waitUntil: 'load' });
        for (let hop = 0; st.redirectTo !== undefined && hop < MAX_REDIRECTS; hop++) {
          const next: string = st.redirectTo;
          st.redirectTo = undefined;
          resp = await page.goto(next, { timeout: timeoutMs, waitUntil: 'load' });
        }
        if (st.redirectTo !== undefined)
          return failure(req.id, 'navigation_failed', 'the page redirects too often');
        status = resp?.status() ?? 0;
      } catch (e) {
        if (st.blockedMain)
          return failure(req.id, 'blocked_address', 'that address is not allowed');
        if (st.tooLarge) return failure(req.id, 'too_large', 'the page is too large');
        if (st.crashed) return failure(req.id, 'crashed', 'the browser crashed on this page');
        const msg = toError(e).message;
        if (/timeout/i.test(msg))
          return failure(req.id, 'timeout', 'the page took too long to load');
        return failure(req.id, 'navigation_failed', 'the page could not be opened');
      }
      // Let late requests settle a little, within the page's own limit.
      const left = timeoutMs - (deps.clock.nowMs() - started);
      if (left > 0)
        await page
          .waitForLoadState('networkidle', { timeout: Math.min(left, 3_000) })
          .catch(() => undefined);
      if (st.tooLarge) return failure(req.id, 'too_large', 'the page is too large', page.url());
      if (st.crashed) return failure(req.id, 'crashed', 'the browser crashed on this page');
      const html = (await page.content()).slice(0, deps.limits.maxPageBytes);
      const title = await page.title();
      // A string expression: this package is not compiled with the DOM types.
      const text = String(
        await page
          .evaluate('document.body ? document.body.innerText.slice(0, 4000) : ""')
          .catch(() => ''),
      );
      const isChallenge =
        CHALLENGE.test(title) || CHALLENGE.test(text) || CHALLENGE.test(html.slice(0, 20_000));
      const shot = req.screenshot
        ? await page
            .screenshot({ type: 'png', timeout: Math.max(1_000, left) })
            .catch(() => undefined)
        : undefined;
      if (blocked.length > 0)
        deps.logger.info({ blocked: blocked.length }, 'blocked requests inside the page');
      return {
        id: req.id,
        final_url: page.url(),
        status,
        title,
        html,
        blocked: isChallenge,
        ...(shot ? { screenshot_png_base64: shot.toString('base64') } : {}),
      };
    } catch (e) {
      deps.logger.error({ err: toError(e) }, 'page failed');
      if (!b.isConnected()) return failure(req.id, 'crashed', 'the browser crashed');
      return failure(req.id, 'navigation_failed', 'the page could not be opened');
    } finally {
      await context?.close().catch(() => undefined);
      if (st.crashed && browser === b) {
        browser = undefined;
        await b.close().catch(() => undefined);
      }
    }
  };

  /** A hard limit around one page, in case the browser itself hangs. */
  const withWatchdog = async (req: BrowserRequest): Promise<BrowserResponse> => {
    const limit = Math.min(req.timeout_ms, deps.limits.pageTimeoutMs) + 10_000;
    let timer: ReturnType<Clock['setTimeout']> | undefined;
    const watchdog = new Promise<BrowserResponse>((resolve) => {
      timer = deps.clock.setTimeout(() => {
        const b = browser;
        browser = undefined;
        void b?.close().catch(() => undefined);
        resolve(failure(req.id, 'timeout', 'the page took too long to load'));
      }, limit);
    });
    try {
      return await Promise.race([render(req), watchdog]);
    } finally {
      if (timer !== undefined) deps.clock.clearTimeout(timer);
    }
  };

  return {
    handle(req) {
      const run = queue.then(() => withWatchdog(req));
      queue = run.catch(() => undefined);
      return run;
    },
    async close() {
      await queue.catch(() => undefined);
      await browser?.close().catch(() => undefined);
      browser = undefined;
    },
    stats: () => ({ pages, launches }),
  };
}
