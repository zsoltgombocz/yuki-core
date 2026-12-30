import { err, ok } from '@yuki/kernel';
import { z } from 'zod';
import type { DiscordWhoAmI } from './talk-api.js';

const userSchema = z.object({
  id: z.string().regex(/^\d{5,25}$/),
  username: z.string().max(100).optional(),
  global_name: z.string().max(100).nullish(),
  email: z.string().max(320).nullish(),
  verified: z.boolean().optional(),
});

/** How long Discord gets to say who an access token belongs to. */
const TIMEOUT_MS = 10_000;

/**
 * Create the {@link DiscordWhoAmI} that asks Discord (`GET /users/@me`) who an OAuth access
 * token belongs to. The token goes only to Discord, never to a log.
 */
export function createDiscordWhoAmI(
  deps: { fetch?: typeof fetch; baseUrl?: string } = {},
): DiscordWhoAmI {
  const doFetch = deps.fetch ?? fetch;
  const base = deps.baseUrl ?? 'https://discord.com/api/v10';
  return async (accessToken) => {
    let res: Response;
    try {
      res = await doFetch(`${base}/users/@me`, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return err({ code: 'unavailable', message: 'Discord did not answer' });
    }
    if (res.status === 401 || res.status === 403)
      return err({ code: 'unauthorized', message: 'Discord does not know this token' });
    if (!res.ok)
      return err({ code: 'unavailable', message: `Discord answered ${String(res.status)}` });
    const body = userSchema.safeParse(await res.json().catch(() => null));
    if (!body.success) return err({ code: 'unavailable', message: 'Discord answered no user' });
    const name = (body.data.global_name ?? body.data.username ?? '').trim();
    // The e-mail only with the `email` scope, and only when Discord verified it.
    const email = body.data.verified === true ? (body.data.email ?? null) : null;
    return ok({ id: body.data.id, name: name === '' ? body.data.id : name, email });
  };
}
