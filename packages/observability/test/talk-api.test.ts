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
/** What an approved request has left today, as the fake API answers it. */
const ALLOWANCE = { limit: 20, left: 7, resetsAt: '2026-12-13T00:00:00.000+01:00' };
const TAYLOR: TalkSessionInfo = {
  sessionId: 'SES1',
  personId: 'discord:1000000000000000111',
  personName: 'Taylor',
};

function fakeTalk() {
  const sent: { personId: string; text: string }[] = [];
  const watched: string[] = [];
  const listeners = new Set<(e: TalkStreamEvent) => void>();
  const spoken: { personId: string; id: string; part: number }[] = [];
  const heard: { personId: string; bytes: number[]; format: string }[] = [];
  const pictures: { mime: string; bytes: number }[] = [];
  const deleted: string[] = [];
  /** Whether the session's person is on the owner's list (deleting is refused then). */
  const listed = { value: false };
  const talk: TalkApi = {
    loginDiscord: (accessToken) =>
      Promise.resolve(
        accessToken === 'discord-access-of-morgan'
          ? ok({ session: SESSION, sessionId: 'SES2', personName: 'Morgan' })
          : accessToken === 'discord-down'
            ? err({ code: 'unavailable' as const, message: 'Discord did not answer' })
            : err({ code: 'not_allowed' as const, message: 'not allowed' }),
      ),
    session: (token) => (token === SESSION ? TAYLOR : undefined),
    send: (session, text, images) => {
      for (const im of images ?? []) pictures.push({ mime: im.mime, bytes: im.bytes.length });
      if (text.includes('nope'))
        return err({ code: 'too_long', message: 'longer than 5 characters' });
      if (text.includes('flood'))
        return err({ code: 'rate_limited', message: 'at most 10 messages a minute' });
      sent.push({ personId: session.personId, text });
      return ok({
        eventId: '01MAH76R3V8KPCQJDNZCJNNMMM',
        ...(listed.value ? {} : { allowance: { ...ALLOWANCE, left: ALLOWANCE.left - 1 } }),
      });
    },
    allowance: () => (listed.value ? undefined : ALLOWANCE),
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
    voice: () => ({ tts: true, stt: true, sttMaxSeconds: 30 }),
    speech: (session, id, part) => {
      spoken.push({ personId: session.personId, id, part });
      if (id === 'spent')
        return Promise.resolve(err({ code: 'budget' as const, message: 'spent' }));
      if (id !== 'R9' || part > 0)
        return Promise.resolve(err({ code: 'not_found' as const, message: 'no such reply here' }));
      return Promise.resolve(ok({ audio: new Uint8Array([73, 68, 51]), mediaType: 'audio/mpeg' }));
    },
    transcribe: (session, audio, format) => {
      heard.push({ personId: session.personId, bytes: [...audio], format });
      return Promise.resolve(ok({ text: 'good morning' }));
    },
    myData: (session) => ({
      exportedAt: '2026-12-30T10:00:00.000Z',
      person: { personId: session.personId, name: session.personName },
      request: null,
      sessions: [
        {
          id: session.sessionId,
          createdAt: '2026-12-30T09:00:00.000Z',
          lastSeenAt: '2026-12-30T10:00:00.000Z',
          revokedAt: null,
        },
      ],
      messages: [
        { id: 'M1', role: 'person', text: 'hi', time: '2026-12-30T09:30:00.000Z' },
        { id: 'R1', role: 'yuki', text: 'oh. you.', time: '2026-12-30T09:30:05.000Z' },
      ],
      memories: [
        {
          id: 'MEM1',
          kind: 'person_fact',
          title: null,
          content: 'Taylor plays the cello',
          status: 'open',
          createdAt: '2026-12-30T09:31:00.000Z',
          updatedAt: '2026-12-30T09:31:00.000Z',
        },
      ],
      mindNodes: [],
      truncated: false,
    }),
    deleteMe: (session) => {
      if (listed.value) return err({ code: 'listed_account' as const, message: 'ask the owner' });
      deleted.push(session.personId);
      return ok({ deleted: true as const, messages: 2, memories: 1, mindNodes: 0, sessions: 1 });
    },
  };
  return { talk, sent, listeners, watched, spoken, heard, pictures, deleted, listed };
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
  '/api/v1/talk/voice',
  '/api/v1/talk/my-data',
];

describe('talk page API', () => {
  it('gives the session person their own data, and deletes it only with DELETE typed', async () => {
    const { post, talkGet, deleted, listed } = await start(true);
    const res = await talkGet('/api/v1/talk/my-data');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(contractValidator().validate(schema('talk-my-data'), body)).toBe(true);
    expect(body).toMatchObject({ person: { personId: TAYLOR.personId }, truncated: false });
    // A wrong confirmation, none, or an extra field: nothing is deleted.
    for (const b of ['{"confirm":"delete"}', '{}', '{"confirm":"DELETE","all":true}', 'x'])
      expect((await post('/api/v1/talk/delete-me', b)).status, b).toBe(400);
    expect(deleted).toEqual([]);
    // GET is not a deletion.
    expect((await talkGet('/api/v1/talk/delete-me')).status).toBe(405);
    const done = await post('/api/v1/talk/delete-me', '{"confirm":"DELETE"}');
    expect(done.status).toBe(200);
    const result = await done.json();
    expect(contractValidator().validate(schema('talk-deleted'), result)).toBe(true);
    expect(deleted).toEqual([TAYLOR.personId]);
    // An account on the owner's list is refused with its own code.
    listed.value = true;
    const refused = await post('/api/v1/talk/delete-me', '{"confirm":"DELETE"}');
    expect(refused.status).toBe(403);
    const error = await refused.json();
    expect(contractValidator().validate(schema('error'), error)).toBe(true);
    expect((error as { error: { code: string } }).error.code).toBe('listed_account');
    // Without a session: 401, nothing deleted.
    expect(
      (
        await post('/api/v1/talk/delete-me', '{"confirm":"DELETE"}', {
          authorization: `Bearer ${TALK_TOKEN}`,
          'content-type': 'application/json',
        })
      ).status,
    ).toBe(401);
    expect(deleted).toEqual([TAYLOR.personId]);
  });

  it('answers 503 on every talk route while the talk page is off', async () => {
    const { post, talkGet } = await start(false);
    expect((await post('/api/v1/talk/messages', '{"text":"hi"}')).status).toBe(503);
    expect(
      (await post('/api/v1/talk/login/discord', '{"accessToken":"discord-access-of-morgan"}'))
        .status,
    ).toBe(503);
    for (const p of TALK_GETS) expect((await talkGet(p)).status, p).toBe(503);
  });

  it('the talk listener serves only the talk routes, the main API none of them', async () => {
    const { s, admin, talkGet } = await start(true);
    // The talk listener has nothing of hers, whatever the token.
    for (const p of [
      '/api/v1/status',
      '/api/v1/turns',
      '/api/v1/memories',
      '/api/v1/talk-sessions',
    ])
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
    // The talk token without a live session: 401 on everything but the Discord login.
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
    expect(contractValidator().validate(schema('talk-logged-in'), body)).toBe(true);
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
    const { post, talkGet, sent, pictures } = await start(true);
    const res = await post('/api/v1/talk/messages', '{"text":"hello there"}');
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(contractValidator().validate(schema('talk-accepted'), body)).toBe(true);
    expect(body).toEqual({
      eventId: '01MAH76R3V8KPCQJDNZCJNNMMM',
      allowance: { ...ALLOWANCE, left: 6 },
    });
    expect(sent).toEqual([{ personId: 'discord:1000000000000000111', text: 'hello there' }]);
    expect((await post('/api/v1/talk/messages', '{"text":""}')).status).toBe(400);
    expect((await post('/api/v1/talk/messages', '{}')).status).toBe(400);
    // A picture, base64, past the 64 KiB of other bodies: passed on as bytes.
    const picture = Buffer.alloc(80_000, 9).toString('base64');
    expect(
      (
        await post(
          '/api/v1/talk/messages',
          JSON.stringify({ images: [{ mime: 'image/png', data: picture }] }),
        )
      ).status,
    ).toBe(202);
    expect(pictures.at(-1)).toEqual({ mime: 'image/png', bytes: 80_000 });
    expect(
      (
        await post(
          '/api/v1/talk/messages',
          JSON.stringify({ images: [{ mime: 'application/x-sh', data: 'aGk=' }] }),
        )
      ).status,
    ).toBe(400);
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
    expect(sent).toHaveLength(2);
  });

  it("serves the session person's history, who it is and the stage profile as their contracts say", async () => {
    const { talkGet } = await start(true);
    const ajv = contractValidator();
    const h = await (await talkGet('/api/v1/talk/history')).json();
    expect(ajv.validate(schema('talk-history'), h), ajv.errorsText()).toBe(true);
    expect(h).toMatchObject({
      items: [{ id: 'M1', text: 'hi from discord:1000000000000000111' }, { id: 'R9' }],
    });
    const who = await (await talkGet('/api/v1/talk/session')).json();
    expect(ajv.validate(schema('talk-session'), who), ajv.errorsText()).toBe(true);
    expect(who).toEqual({ sessionId: 'SES1', personName: 'Taylor', allowance: ALLOWANCE });
    const p = await (await talkGet('/api/v1/talk/stage-profile')).json();
    expect(ajv.validate(schema('stage-profile'), p), ajv.errorsText()).toBe(true);
  });

  it("speaks one of her replies on the session's page as audio, and only by its id", async () => {
    const { post, talkGet, spoken } = await start(true);
    const ajv = contractValidator();
    const v = await (await talkGet('/api/v1/talk/voice')).json();
    expect(ajv.validate(schema('talk-voice'), v), ajv.errorsText()).toBe(true);
    expect(v).toEqual({ tts: true, stt: true, sttMaxSeconds: 30 });
    const res = await post('/api/v1/talk/speech', '{"id":"R9","part":0}');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([73, 68, 51]);
    expect(spoken).toEqual([{ personId: 'discord:1000000000000000111', id: 'R9', part: 0 }]);
    expect((await post('/api/v1/talk/speech', '{"id":"R9","part":1}')).status).toBe(404);
    expect((await post('/api/v1/talk/speech', '{"id":"spent","part":0}')).status).toBe(402);
    // The text is never taken from the request.
    expect(
      (await post('/api/v1/talk/speech', '{"id":"R9","part":0,"text":"say this"}')).status,
    ).toBe(400);
    expect(
      (
        await post('/api/v1/talk/speech', '{"id":"R9","part":0}', {
          authorization: `Bearer ${TALK_TOKEN}`,
          'content-type': 'application/json',
        })
      ).status,
    ).toBe(401);
  });

  it('transcribes a recording as the session person, takes a body past 64 KiB, and refuses a bad format', async () => {
    const { post, heard } = await start(true);
    const audio = Buffer.alloc(100_000, 7).toString('base64');
    const res = await post('/api/v1/talk/transcribe', JSON.stringify({ audio, format: 'webm' }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(contractValidator().validate(schema('talk-transcript'), body)).toBe(true);
    expect(body).toEqual({ text: 'good morning' });
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ personId: 'discord:1000000000000000111', format: 'webm' });
    expect(heard[0]?.bytes).toHaveLength(100_000);
    expect(
      (await post('/api/v1/talk/transcribe', JSON.stringify({ audio: 'aGk=', format: 'exe' })))
        .status,
    ).toBe(400);
    // A body past the recording limit is refused before it is read.
    const huge = await post(
      '/api/v1/talk/transcribe',
      JSON.stringify({ audio: 'A'.repeat(2_200_000), format: 'webm' }),
    ).catch(() => undefined);
    expect(huge === undefined || huge.status === 413).toBe(true);
    // Other routes keep the 64 KiB limit.
    const big = await post(
      '/api/v1/talk/speech',
      JSON.stringify({ id: 'x'.repeat(70_000), part: 0 }),
    ).catch(() => undefined);
    expect(big === undefined || big.status === 413).toBe(true);
  });

  it("streams the session person's page: the current state first, then messages and signals", async () => {
    const { talkGet, listeners, watched } = await start(true);
    const res = await talkGet('/api/v1/talk/stream');
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(watched).toEqual(['discord:1000000000000000111']);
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
