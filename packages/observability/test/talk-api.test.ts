import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok } from '@yuki/kernel';
import { DEFAULT_STAGE_PROFILE } from '@yuki/persona';
import { afterEach, describe, expect, it } from 'vitest';
import type { TalkApi, TalkSessionInfo, TalkStreamEvent } from '../src/index.js';
import { REPO, TOKEN, contractValidator, startApi } from './helpers.js';

type Api = Awaited<ReturnType<typeof startApi>>;
let running: Api[] = [];
afterEach(async () => {
  for (const s of running) await s.api.stop();
  running = [];
});

const TALK_TOKEN = 'talk-token-0123456789-abcdefghijklmnopq';
const SESSION = 'session-of-taylor-0123456789';
const TAYLOR: TalkSessionInfo = { sessionId: 'SES1', personId: 'web:P1', personName: 'Taylor' };

function fakeTalk() {
  const sent: { personId: string; text: string }[] = [];
  const watched: string[] = [];
  const listeners = new Set<(e: TalkStreamEvent) => void>();
  const talk: TalkApi = {
    redeem: (code, name) => {
      if (code !== 'a-good-invite-code-123') return err({ code: 'invalid_invite', message: 'no' });
      if (name === undefined) return err({ code: 'name_required', message: 'your name?' });
      return ok({ session: SESSION, sessionId: 'SES1', personName: name });
    },
    loginDiscord: (accessToken) =>
      Promise.resolve(
        accessToken === 'discord-access-of-morgan'
          ? ok({ session: SESSION, sessionId: 'SES2', personName: 'Morgan' })
          : accessToken === 'discord-down'
            ? err({ code: 'unavailable' as const, message: 'Discord did not answer' })
            : err({ code: 'not_allowed' as const, message: 'ask for an invite link' }),
      ),
    session: (token) => (token === SESSION ? TAYLOR : undefined),
    send: (session, text) => {
      if (text.includes('nope'))
        return err({ code: 'too_long', message: 'longer than 5 characters' });
      if (text.includes('flood'))
        return err({ code: 'rate_limited', message: 'at most 10 messages a minute' });
      sent.push({ personId: session.personId, text });
      return ok({ eventId: '01MAH76R3V8KPCQJDNZCJNNMMM' });
    },
    history: (personId) => [
      { id: 'M1', role: 'person', text: `hi from ${personId}`, time: '2026-12-12T11:00:00.000Z' },
      {
        id: 'R9',
        role: 'yuki',
        text: 'oh. you.',
        time: '2026-12-12T11:00:05.000Z',
        mood: 'teasing',
      },
    ],
    subscribe: (personId, l) => {
      watched.push(personId);
      listeners.add(l);
      l({
        type: 'stage',
        event: { seq: 0, at: '2026-12-12T12:00:00.000Z', signal: { t: 'state', state: 'idle' } },
      });
      return () => listeners.delete(l);
    },
    stageProfile: () => ({ ...DEFAULT_STAGE_PROFILE, source: 'default' }),
  };
  return { talk, sent, listeners, watched };
}

async function start(withTalk: boolean) {
  const f = fakeTalk();
  const s = await startApi(
    { rate_limit_per_minute: 1000 },
    { surface: 'talk', token: TALK_TOKEN, ...(withTalk ? { talk: f.talk } : {}) },
  );
  const admin = await startApi({ rate_limit_per_minute: 1000 });
  running.push(s, admin);
  const headers = (extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${TALK_TOKEN}`,
    'x-talk-session': SESSION,
    ...extra,
  });
  const post = (
    path: string,
    body: string,
    h: Record<string, string> = headers({ 'content-type': 'application/json' }),
  ) => fetch(s.url(path), { method: 'POST', headers: h, body });
  const talkGet = (path: string, h: Record<string, string> = headers()) =>
    fetch(s.url(path), { headers: h });
  return { s, admin, post, talkGet, headers, ...f };
}

const schema = (name: string): object =>
  JSON.parse(
    readFileSync(join(REPO, 'docs', 'contracts', `${name}.schema.json`), 'utf8'),
  ) as object;

async function readEvents(res: Response, n: number): Promise<{ event: string; data: unknown }[]> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error('no body');
  const dec = new TextDecoder();
  let buf = '';
  const out: { event: string; data: unknown }[] = [];
  while (out.length < n) {
    const { value, done } = (await reader.read()) as { value?: Uint8Array; done: boolean };
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i).split('\n');
      buf = buf.slice(i + 2);
      const ev = block.find((l) => l.startsWith('event: '));
      const data = block.find((l) => l.startsWith('data: '));
      if (ev !== undefined && data !== undefined)
        out.push({ event: ev.slice(7), data: JSON.parse(data.slice(6)) as unknown });
    }
  }
  await reader.cancel();
  return out;
}

const TALK_GETS = [
  '/api/v1/talk/history',
  '/api/v1/talk/stage-profile',
  '/api/v1/talk/stream',
  '/api/v1/talk/session',
];

describe('talk page API', () => {
  it('answers 503 on every talk route while the talk page is off', async () => {
    const { post, talkGet } = await start(false);
    expect((await post('/api/v1/talk/messages', '{"text":"hi"}')).status).toBe(503);
    expect((await post('/api/v1/talk/redeem', '{"code":"a-good-invite-code-123"}')).status).toBe(
      503,
    );
    for (const p of TALK_GETS) expect((await talkGet(p)).status, p).toBe(503);
  });

  it('the talk listener serves only the talk routes, the main API none of them', async () => {
    const { s, admin, talkGet } = await start(true);
    // The talk listener has nothing of hers, whatever the token.
    for (const p of ['/api/v1/status', '/api/v1/turns', '/api/v1/memories', '/api/v1/talk-invites'])
      expect((await s.get(p, {}, TALK_TOKEN)).status, p).toBe(404);
    // The owner token is not the talk listener's, and the talk token not the main API's.
    for (const p of TALK_GETS) expect((await s.get(p)).status, p).toBe(401);
    expect((await admin.get('/api/v1/status', {}, TALK_TOKEN)).status).toBe(401);
    // The main API never serves the talk page.
    for (const p of TALK_GETS) expect((await admin.get(p)).status, p).toBe(404);
    expect(
      (
        await fetch(admin.url('/api/v1/talk/messages'), {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
          body: '{"text":"hi"}',
        })
      ).status,
    ).toBe(405);
    // No token, a wrong one: 401.
    expect((await s.get('/api/v1/talk/history', {}, null)).status).toBe(401);
    expect((await s.get('/api/v1/talk/history', {}, 'x'.repeat(40))).status).toBe(401);
    // The talk token without a live session: 401 on everything but redeem.
    for (const p of TALK_GETS) {
      expect((await talkGet(p, { authorization: `Bearer ${TALK_TOKEN}` })).status, p).toBe(401);
      const wrong = await talkGet(p, {
        authorization: `Bearer ${TALK_TOKEN}`,
        'x-talk-session': 'revoked-or-unknown',
      });
      expect(wrong.status, p).toBe(401);
      expect(((await wrong.json()) as { error: { code: string } }).error.code).toBe('no_session');
    }
    // Unknown filters are refused like everywhere.
    expect((await talkGet('/api/v1/talk/history?bogus=1')).status).toBe(400);
  });

  it('redeems an invite: the session token once, a name when the invite asks for one', async () => {
    const { post } = await start(true);
    const json = { 'content-type': 'application/json', authorization: `Bearer ${TALK_TOKEN}` };
    const bad = await post('/api/v1/talk/redeem', '{"code":"a-wrong-invite-code-12"}', json);
    expect(bad.status).toBe(404);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('invalid_invite');
    const noName = await post('/api/v1/talk/redeem', '{"code":"a-good-invite-code-123"}', json);
    expect(noName.status).toBe(400);
    expect(((await noName.json()) as { error: { code: string } }).error.code).toBe('name_required');
    const res = await post(
      '/api/v1/talk/redeem',
      '{"code":"a-good-invite-code-123","name":"Taylor"}',
      json,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(contractValidator().validate(schema('talk-redeemed'), body)).toBe(true);
    expect(body).toEqual({ session: SESSION, sessionId: 'SES1', personName: 'Taylor' });
    expect((await post('/api/v1/talk/redeem', '{"code":"short"}', json)).status).toBe(400);
  });

  it('logs in with Discord: a session for whom the core lets in, one answer for anyone else', async () => {
    const { post } = await start(true);
    const json = { 'content-type': 'application/json', authorization: `Bearer ${TALK_TOKEN}` };
    const ok1 = await post(
      '/api/v1/talk/login/discord',
      '{"accessToken":"discord-access-of-morgan"}',
      json,
    );
    expect(ok1.status).toBe(200);
    const body = await ok1.json();
    expect(contractValidator().validate(schema('talk-redeemed'), body)).toBe(true);
    expect(body).toMatchObject({ sessionId: 'SES2', personName: 'Morgan' });
    const no = await post('/api/v1/talk/login/discord', '{"accessToken":"someone-else"}', json);
    expect(no.status).toBe(403);
    expect(((await no.json()) as { error: { code: string } }).error.code).toBe('not_allowed');
    expect(
      (await post('/api/v1/talk/login/discord', '{"accessToken":"discord-down"}', json)).status,
    ).toBe(502);
    expect((await post('/api/v1/talk/login/discord', '{"accessToken":""}', json)).status).toBe(400);
    // Without the talk token: 401.
    expect(
      (
        await post('/api/v1/talk/login/discord', '{"accessToken":"discord-access-of-morgan"}', {
          'content-type': 'application/json',
        })
      ).status,
    ).toBe(401);
  });

  it('takes a message as the session person with 202 and refuses a bad body, a wrong type and GET', async () => {
    const { post, talkGet, sent } = await start(true);
    const res = await post('/api/v1/talk/messages', '{"text":"hello there"}');
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(contractValidator().validate(schema('talk-accepted'), body)).toBe(true);
    expect(sent).toEqual([{ personId: 'web:P1', text: 'hello there' }]);
    expect((await post('/api/v1/talk/messages', '{"text":""}')).status).toBe(400);
    expect((await post('/api/v1/talk/messages', '{"text":"hi","extra":1}')).status).toBe(400);
    expect((await post('/api/v1/talk/messages', 'not json')).status).toBe(400);
    expect(
      (
        await post('/api/v1/talk/messages', '{"text":"hi"}', {
          authorization: `Bearer ${TALK_TOKEN}`,
          'x-talk-session': SESSION,
          'content-type': 'text/plain',
        })
      ).status,
    ).toBe(400);
    expect((await post('/api/v1/talk/messages', '{"text":"nope"}')).status).toBe(400);
    expect((await post('/api/v1/talk/messages', '{"text":"flood"}')).status).toBe(429);
    expect((await talkGet('/api/v1/talk/messages')).status).toBe(405);
    expect(sent).toHaveLength(1);
  });

  it("serves the session person's history, who it is and the stage profile as their contracts say", async () => {
    const { talkGet } = await start(true);
    const ajv = contractValidator();
    const h = await (await talkGet('/api/v1/talk/history')).json();
    expect(ajv.validate(schema('talk-history'), h), ajv.errorsText()).toBe(true);
    expect(h).toMatchObject({ items: [{ id: 'M1', text: 'hi from web:P1' }, { id: 'R9' }] });
    const who = await (await talkGet('/api/v1/talk/session')).json();
    expect(ajv.validate(schema('talk-session'), who), ajv.errorsText()).toBe(true);
    expect(who).toEqual({ sessionId: 'SES1', personName: 'Taylor' });
    const p = await (await talkGet('/api/v1/talk/stage-profile')).json();
    expect(ajv.validate(schema('stage-profile'), p), ajv.errorsText()).toBe(true);
  });

  it("streams the session person's page: the current state first, then messages and signals", async () => {
    const { talkGet, listeners, watched } = await start(true);
    const res = await talkGet('/api/v1/talk/stream');
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(watched).toEqual(['web:P1']);
    for (const l of listeners)
      l({
        type: 'message',
        message: { id: 'R10', role: 'yuki', text: 'fine.', time: '2026-12-12T12:00:01.000Z' },
      });
    const got = await readEvents(res, 2);
    expect(got.map((e) => e.event)).toEqual(['stage', 'message']);
    const v = contractValidator().compile(schema('talk-stream-event'));
    for (const e of got) expect(v(e.data)).toBe(true);
  });
});
