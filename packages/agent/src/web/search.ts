import { z } from 'zod';
import { err, ok, type AppError, type Result } from '@yuki/kernel';

/** One search result. */
export type SearchResult = { title: string; url: string; snippet: string; published?: string };

/** Recency filter. */
export type Recency = 'day' | 'week' | 'month' | 'year';

/** Why a search failed. */
export type SearchError = AppError<'search_failed' | 'search_unavailable'>;

/** A web search provider (provider chosen in DECISIONS.md). */
export interface WebSearchProvider {
  search(
    query: string,
    opts: { recency?: Recency; maxResults: number; signal: AbortSignal },
  ): Promise<Result<SearchResult[], SearchError>>;
}

const tavilySchema = z.object({
  results: z
    .array(
      z.object({
        title: z.string().default(''),
        url: z.string(),
        content: z.string().default(''),
        published_date: z.string().nullish(),
      }),
    )
    .default([]),
});

/** Tavily search API. */
export function createTavilySearch(deps: {
  apiKey: string;
  fetch?: typeof fetch;
}): WebSearchProvider {
  const f = deps.fetch ?? fetch;
  return {
    async search(query, opts) {
      try {
        const res = await f('https://api.tavily.com/search', {
          method: 'POST',
          headers: { authorization: `Bearer ${deps.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            query,
            max_results: opts.maxResults,
            search_depth: 'basic',
            ...(opts.recency ? { time_range: opts.recency } : {}),
          }),
          signal: opts.signal,
        });
        if (!res.ok)
          return err({ code: 'search_failed', message: `Tavily HTTP ${String(res.status)}` });
        const parsed = tavilySchema.safeParse(await res.json());
        if (!parsed.success)
          return err({ code: 'search_failed', message: 'unexpected Tavily response' });
        return ok(
          parsed.data.results.map((r) => ({
            title: r.title,
            url: r.url,
            snippet: r.content,
            ...(r.published_date ? { published: r.published_date } : {}),
          })),
        );
      } catch (e) {
        return err({ code: 'search_failed', message: e instanceof Error ? e.message : String(e) });
      }
    },
  };
}

const braveSchema = z.object({
  web: z
    .object({
      results: z
        .array(
          z.object({
            title: z.string().default(''),
            url: z.string(),
            description: z.string().default(''),
            age: z.string().optional(),
          }),
        )
        .default([]),
    })
    .optional(),
});

const BRAVE_FRESHNESS: Record<Recency, string> = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };

/** Brave Search API. */
export function createBraveSearch(deps: {
  apiKey: string;
  fetch?: typeof fetch;
}): WebSearchProvider {
  const f = deps.fetch ?? fetch;
  return {
    async search(query, opts) {
      const url = new URL('https://api.search.brave.com/res/v1/web/search');
      url.searchParams.set('q', query);
      url.searchParams.set('count', String(Math.min(opts.maxResults, 20)));
      if (opts.recency) url.searchParams.set('freshness', BRAVE_FRESHNESS[opts.recency]);
      try {
        const res = await f(url, {
          headers: { accept: 'application/json', 'x-subscription-token': deps.apiKey },
          signal: opts.signal,
        });
        if (!res.ok)
          return err({ code: 'search_failed', message: `Brave HTTP ${String(res.status)}` });
        const parsed = braveSchema.safeParse(await res.json());
        if (!parsed.success)
          return err({ code: 'search_failed', message: 'unexpected Brave response' });
        return ok(
          (parsed.data.web?.results ?? []).map((r) => ({
            title: r.title,
            url: r.url,
            snippet: r.description.replace(/<[^>]+>/g, ''),
            ...(r.age ? { published: r.age } : {}),
          })),
        );
      } catch (e) {
        return err({ code: 'search_failed', message: e instanceof Error ? e.message : String(e) });
      }
    },
  };
}

/** Used when no provider is configured. */
export const noSearch: WebSearchProvider = {
  search: () =>
    Promise.resolve(err({ code: 'search_unavailable', message: 'web search is not configured' })),
};
