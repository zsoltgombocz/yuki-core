import { describe, expect, it } from 'vitest';
import { createDiscordWhoAmI } from '../src/discord-whoami.js';

const answer =
  (status: number, body: unknown): typeof fetch =>
  () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));

describe('Discord who-am-I', () => {
  it('asks /users/@me with the access token and returns the Discord id and name', async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const whoAmI = createDiscordWhoAmI({
      baseUrl: 'https://discord.test/api',
      fetch: ((url: string, init?: RequestInit) => {
        seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: '1000000000000000042',
              username: 'taylor_r',
              global_name: 'Taylor',
            }),
          ),
        );
      }) as typeof fetch,
    });
    expect(await whoAmI('the-access-token')).toEqual({
      ok: true,
      value: { id: '1000000000000000042', name: 'Taylor', email: null },
    });
    // The e-mail only when Discord verified it (the `email` scope).
    const mail = (body: unknown) =>
      createDiscordWhoAmI({ fetch: answer(200, body) })('x').then((r) =>
        r.ok ? r.value.email : 'failed',
      );
    expect(
      await mail({ id: '1000000000000000042', email: 'taylor@example.com', verified: true }),
    ).toBe('taylor@example.com');
    expect(
      await mail({ id: '1000000000000000042', email: 'taylor@example.com', verified: false }),
    ).toBeNull();
    // Without a display name, the username; without either, the id.
    const only = (body: unknown) =>
      createDiscordWhoAmI({ fetch: answer(200, body) })('x').then((r) =>
        r.ok ? r.value.name : '',
      );
    expect(await only({ id: '1000000000000000042', username: 'taylor_r', global_name: null })).toBe(
      'taylor_r',
    );
    expect(await only({ id: '1000000000000000042' })).toBe('1000000000000000042');
    expect(seen).toEqual([
      { url: 'https://discord.test/api/users/@me', auth: 'Bearer the-access-token' },
    ]);
  });

  it('a refused token is unauthorized; Discord down or a strange answer is unavailable', async () => {
    expect(await createDiscordWhoAmI({ fetch: answer(401, {}) })('x')).toMatchObject({
      ok: false,
      error: { code: 'unauthorized' },
    });
    expect(await createDiscordWhoAmI({ fetch: answer(500, {}) })('x')).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    });
    expect(await createDiscordWhoAmI({ fetch: answer(200, { id: 'nope' }) })('x')).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    });
    const down = (() => Promise.reject(new Error('offline'))) as typeof fetch;
    expect(await createDiscordWhoAmI({ fetch: down })('x')).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    });
  });
});
