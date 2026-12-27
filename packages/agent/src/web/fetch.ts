import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { err, ok, type AppError, type Result } from '@yuki/kernel';
import { htmlTitle, htmlToText } from './html.js';
import { unpdfExtractor, type PdfExtractor } from './pdf.js';
import { blockedAddressReason } from './ssrf.js';

/** Resolves a host name to its addresses. */
export type Resolver = (host: string) => Promise<string[]>;

/** A raw HTTP response with a size-capped body. */
export type RawResponse = {
  status: number;
  headers: Record<string, string | undefined>;
  body: Buffer;
  truncated: boolean;
};

/**
 * Performs one GET to `url`, connecting to exactly `address` (pinned after
 * the SSRF check, so DNS cannot change it between check and connect).
 */
export type PinnedGet = (
  url: URL,
  address: string,
  opts: {
    /** Body size cap, chosen from the response's content type. */
    maxBytes: (contentType: string) => number;
    signal: AbortSignal;
  },
) => Promise<RawResponse>;

/**
 * Why a fetch failed. `message` is short and human-readable (the model may
 * paraphrase it to users); `detail` is the raw cause, for logs only.
 */
export type FetchError = { detail?: string } & AppError<
  | 'blocked_address'
  | 'bad_url'
  | 'dns_failed'
  | 'too_many_redirects'
  | 'http_error'
  | 'unsupported_type'
  | 'too_large'
  | 'pdf_failed'
  | 'network'
>;

/** A fetched page as text. */
export type FetchedPage = {
  url: string;
  title?: string;
  contentType: string;
  text: string;
  /** The raw HTML of an HTML page (for the browser tier's JavaScript-only signs). */
  html?: string;
  truncated: boolean;
};

/** Dependencies of {@link createWebFetcher}. */
export type WebFetcherDeps = {
  resolve?: Resolver;
  get?: PinnedGet;
  /** Cap for HTML and text. */
  maxBytes: number;
  /** Cap for PDFs (papers are larger than pages). Default 20 MB. */
  maxPdfBytes?: number;
  /** Pages of a PDF that are read. Default 60. */
  maxPdfPages?: number;
  pdf?: PdfExtractor;
  maxRedirects?: number;
};

/** Fetches public web pages as text with the SSRF guard. */
export interface WebFetcher {
  fetch(url: string, signal: AbortSignal): Promise<Result<FetchedPage, FetchError>>;
}

const defaultResolve: Resolver = async (host) =>
  (await dnsLookup(host, { all: true, order: 'verbatim' })).map((a) => a.address);

const rawMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * A `lookup` that always answers with the pinned address. Node may call it
 * with `{ all: true }` (happy eyeballs, default since Node 20), which expects
 * an array; answering with a bare address there made Node fail with
 * "Invalid IP address: undefined".
 */
export function pinnedLookup(address: string): LookupFunction {
  const family = isIP(address);
  return (_hostname, options, callback) => {
    if (options.all === true) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

/** Production {@link PinnedGet} on node:http(s) with a fixed `lookup`. */
export const pinnedGet: PinnedGet = (url, address, opts) =>
  new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        method: 'GET',
        headers: {
          'user-agent': 'yuki-core/0.1 (+web_fetch)',
          accept: 'text/html,application/pdf,text/plain,application/json;q=0.9,*/*;q=0.1',
        },
        lookup: pinnedLookup(address),
        signal: opts.signal,
      },
      (res) => {
        const cap = opts.maxBytes(mediaType(res.headers['content-type']));
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        res.on('data', (c: Buffer) => {
          if (truncated) return;
          size += c.length;
          if (size > cap) {
            truncated = true;
            chunks.push(c.subarray(0, c.length - (size - cap)));
            res.destroy();
            finish();
          } else {
            chunks.push(c);
          }
        });
        const finish = (): void => {
          const headers: Record<string, string | undefined> = {};
          for (const [k, v] of Object.entries(res.headers))
            headers[k] = Array.isArray(v) ? v.join(', ') : v;
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks), truncated });
        };
        res.on('end', () => {
          if (!truncated) finish();
        });
        res.on('error', (e) => {
          if (!truncated) reject(e);
        });
      },
    );
    req.on('error', reject);
    req.end();
  });

/** The media type of a Content-Type header, lower-cased, without parameters. */
export function mediaType(header: string | undefined): string {
  return (header ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

/**
 * The SSRF check of one URL: http(s) only, no credentials, and every address
 * the host resolves to must be public. Answers the address to connect to.
 */
export async function guardUrl(
  url: URL,
  resolve: Resolver = defaultResolve,
): Promise<Result<string, FetchError>> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return err({
      code: 'bad_url',
      message: `only http and https are allowed, not ${url.protocol}`,
    });
  }
  if (url.username !== '' || url.password !== '')
    return err({ code: 'bad_url', message: 'credentials in URLs are not allowed' });
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  if (isIP(host) !== 0) {
    addresses = [host];
  } else {
    try {
      const raw: unknown = await resolve(host);
      // A resolver may answer with nothing or an unexpected shape: keep valid IPs only.
      addresses = Array.isArray(raw)
        ? raw.filter((a): a is string => typeof a === 'string' && isIP(a) !== 0)
        : [];
    } catch (e) {
      return err({
        code: 'dns_failed',
        message: `could not resolve host ${host}`,
        detail: rawMessage(e),
      });
    }
  }
  if (addresses.length === 0)
    return err({ code: 'dns_failed', message: `could not resolve host ${host}` });
  for (const a of addresses) {
    const why = blockedAddressReason(a);
    if (why !== undefined)
      return err({ code: 'blocked_address', message: `refusing ${host}: ${a} is ${why}` });
  }
  return ok(addresses[0] ?? '');
}

/** Create a {@link WebFetcher}. */
export function createWebFetcher(deps: WebFetcherDeps): WebFetcher {
  const resolve = deps.resolve ?? defaultResolve;
  const get = deps.get ?? pinnedGet;
  const maxRedirects = deps.maxRedirects ?? 5;
  const maxPdfBytes = deps.maxPdfBytes ?? 20_000_000;
  const maxPdfPages = deps.maxPdfPages ?? 60;
  const pdf = deps.pdf ?? unpdfExtractor;
  const capFor = (type: string): number =>
    type === 'application/pdf' ? maxPdfBytes : deps.maxBytes;

  const guard = (url: URL): Promise<Result<string, FetchError>> => guardUrl(url, resolve);

  return {
    async fetch(raw, signal) {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        return err({ code: 'bad_url', message: `not a URL: ${raw}` });
      }
      for (let hop = 0; ; hop++) {
        const address = await guard(url);
        if (!address.ok) return address;
        let res: RawResponse;
        try {
          res = await get(url, address.value, { maxBytes: capFor, signal });
        } catch (e) {
          const detail = rawMessage(e);
          return err({
            code: 'network',
            message: /timed? ?out|ETIMEDOUT/i.test(detail)
              ? `the connection to ${url.hostname} timed out`
              : `could not connect to ${url.hostname}`,
            detail,
          });
        }
        if (res.status >= 300 && res.status < 400 && res.headers.location !== undefined) {
          if (hop >= maxRedirects)
            return err({
              code: 'too_many_redirects',
              message: `more than ${String(maxRedirects)} redirects`,
            });
          try {
            url = new URL(res.headers.location, url);
          } catch {
            // The redirect target is the server's text: logs only.
            return err({
              code: 'bad_url',
              message: 'bad redirect target',
              detail: `location: ${res.headers.location.slice(0, 300)}`,
            });
          }
          continue;
        }
        if (res.status >= 400)
          return err({
            code: 'http_error',
            message: `HTTP ${String(res.status)} from ${url.href}`,
          });
        const contentType = mediaType(res.headers['content-type']);
        if (contentType === 'application/pdf') {
          if (res.truncated) {
            return err({
              code: 'too_large',
              message: `PDF is larger than ${String(Math.round(maxPdfBytes / 1_000_000))} MB`,
            });
          }
          try {
            const doc = await pdf(new Uint8Array(res.body), { maxPages: maxPdfPages });
            const note =
              doc.pagesRead < doc.totalPages
                ? `[PDF, ${String(doc.totalPages)} pages; first ${String(doc.pagesRead)} read]\n\n`
                : `[PDF, ${String(doc.totalPages)} pages]\n\n`;
            return ok({
              url: url.href,
              ...(doc.title !== undefined ? { title: doc.title } : {}),
              contentType,
              text: note + doc.text,
              truncated: doc.pagesRead < doc.totalPages,
            });
          } catch (e) {
            return err({
              code: 'pdf_failed',
              message: 'could not read the PDF',
              detail: rawMessage(e),
            });
          }
        }
        const body = res.body.toString('utf8');
        if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
          const title = htmlTitle(body);
          return ok({
            url: url.href,
            ...(title !== undefined ? { title } : {}),
            contentType,
            text: htmlToText(body),
            html: body,
            truncated: res.truncated,
          });
        }
        if (
          contentType.startsWith('text/') ||
          contentType === 'application/json' ||
          contentType.endsWith('+json')
        ) {
          return ok({ url: url.href, contentType, text: body, truncated: res.truncated });
        }
        return err({
          code: 'unsupported_type',
          message: `cannot read ${contentType || 'unknown content'}`,
        });
      }
    },
  };
}

/** A file fetched by {@link WebDownloader}. */
export type DownloadedFile = { url: string; mime: string; body: Buffer };

/** Fetches one file (picture, video, audio, document) with the same address rules as the page fetcher. */
export interface WebDownloader {
  download(
    url: string,
    opts: { maxBytes: number; allowedMime: readonly string[]; signal: AbortSignal },
  ): Promise<Result<DownloadedFile, FetchError>>;
}

/**
 * Create a {@link WebDownloader}: the SSRF guard on every hop (redirects
 * included, the address pinned), only the allowed media types, and a size
 * cap: a body over the cap is refused, never kept cut.
 */
export function createWebDownloader(
  deps: Pick<WebFetcherDeps, 'resolve' | 'get' | 'maxRedirects'> = {},
): WebDownloader {
  const resolve = deps.resolve ?? defaultResolve;
  const get = deps.get ?? pinnedGet;
  const maxRedirects = deps.maxRedirects ?? 5;
  return {
    async download(raw, opts) {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        return err({ code: 'bad_url', message: `not a URL: ${raw}` });
      }
      const allowed = new Set(opts.allowedMime);
      for (let hop = 0; ; hop++) {
        const address = await guardUrl(url, resolve);
        if (!address.ok) return address;
        let res: RawResponse;
        try {
          // A type that is not allowed is not read at all (cap 0).
          res = await get(url, address.value, {
            maxBytes: (type) => (allowed.has(type) ? opts.maxBytes : 0),
            signal: opts.signal,
          });
        } catch (e) {
          return err({
            code: 'network',
            message: `could not connect to ${url.hostname}`,
            detail: rawMessage(e),
          });
        }
        if (res.status >= 300 && res.status < 400 && res.headers.location !== undefined) {
          if (hop >= maxRedirects)
            return err({
              code: 'too_many_redirects',
              message: `more than ${String(maxRedirects)} redirects`,
            });
          try {
            url = new URL(res.headers.location, url);
          } catch {
            // The redirect target is the server's text: logs only.
            return err({
              code: 'bad_url',
              message: 'bad redirect target',
              detail: `location: ${res.headers.location.slice(0, 300)}`,
            });
          }
          continue;
        }
        if (res.status >= 400)
          return err({
            code: 'http_error',
            message: `HTTP ${String(res.status)}`,
            detail: `HTTP ${String(res.status)} from ${url.href.slice(0, 300)}`,
          });
        const mime = mediaType(res.headers['content-type']);
        if (!allowed.has(mime))
          return err({
            code: 'unsupported_type',
            message: 'files of this type are not downloaded',
            detail: `content-type: ${(mime || 'unknown').slice(0, 100)}`,
          });
        const declared = Number(res.headers['content-length'] ?? '0');
        if (res.truncated || res.body.length > opts.maxBytes || declared > opts.maxBytes)
          return err({
            code: 'too_large',
            message: `the file is larger than ${String(Math.round(opts.maxBytes / 1_000_000))} MB`,
          });
        return ok({ url: url.href, mime, body: res.body });
      }
    },
  };
}
