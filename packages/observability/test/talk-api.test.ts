import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok } from '@yuki/kernel';
import { DEFAULT_STAGE_PROFILE } from '@yuki/persona';
import { afterEach, describe, expect, it } from 'vitest';
import type { TalkApi, TalkStreamEvent } from '../src/index.js';
import { REPO, TOKEN, contractValidator, startApi } from './helpers.js';

type Api = Awaited<ReturnType<typeof startApi>>;
let running: Api[] = [];
afterEach(async () => {
  for (const s of running) await s.api.stop();
  running = [];
});

const LANE = 'web:talk:discord:100';

function fakeTalk() {
  const sent: string[] = [];
  const listeners = new Set<(e: TalkStreamEvent) => void>();
  const talk: TalkApi = {
    lane: LANE,
    send: (text) => {
      if (text.includes('nope'))
        return err({ code: 'too_long', message: 'longer than 5 characters' });
      sent.push(text);
      return ok({ eventId: '01MAH76R3V8KPCQJDNZCJNNMMM' });
    },
    history: () => [
      { id: 'M1', role: 'owner', text: 'hi', time: '2026-12-12T11:00:00.000Z' },
      {
        id: 'R9',
        role: 'yuki',
        text: 'oh. you.',
        time: '2026-12-12T11:00:05.000Z',
        mood: 'teasing',
        runId: 'R9',
      },
    ],
    subscribe: (l) => {
      listeners.add(l);
      l({
        type: 'stage',
        event: { seq: 0, at: '2026-12-12T12:00:00.000Z', signal: { t: 'state', state: 'idle' } },
      });
      return () => listeners.delete(l);
    },
    stageProfile: () => ({ ...DEFAULT_STAGE_PROFILE, source: 'default' }),
  };
  return { talk, sent, listeners };
}

async function start(withTalk: boolean) {
  const f = fakeTalk();
  const s = await startApi({ rate_limit_per_minute: 1000 }, withTalk ? { talk: f.talk } : {});
  running.push(s);
  const post = (body: string, type = 'application/json') =>
    fetch(s.url('/api/v1/talk/messages'), {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': type },
      body,
    });
  return { s, post, ...f };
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

describe('talk page API', () => {
  it('answers 503 on every talk route while the talk page is off', async () => {
    const { s, post } = await start(false);
    expect((await post('{"text":"hi"}')).status).toBe(503);
    for (const p of ['/api/v1/talk/history', '/api/v1/talk/stage-profile', '/api/v1/talk/stream'])
      expect((await s.get(p)).status, p).toBe(503);
  });

  it('takes a message with 202 and refuses a bad body, a wrong type and GET', async () => {
    const { s, post, sent } = await start(true);
    const res = await post('{"text":"hello there"}');
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(contractValidator().validate(schema('talk-accepted'), body)).toBe(true);
    expect(sent).toEqual(['hello there']);
    expect((await post('{"text":""}')).status).toBe(400);
    expect((await post('{"text":"hi","extra":1}')).status).toBe(400);
    expect((await post('not json')).status).toBe(400);
    expect((await post('{"text":"hi"}', 'text/plain')).status).toBe(400);
    expect((await post('{"text":"nope"}')).status).toBe(400);
    expect((await s.get('/api/v1/talk/messages')).status).toBe(405);
    const anon = await fetch(s.url('/api/v1/talk/messages'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"text":"hi"}',
    });
    expect(anon.status).toBe(401);
    expect(sent).toEqual(['hello there']);
  });

  it('serves the history and the stage profile as their contracts say', async () => {
    const { s } = await start(true);
    const ajv = contractValidator();
    const h = await (await s.get('/api/v1/talk/history')).json();
    expect(ajv.validate(schema('talk-history'), h), ajv.errorsText()).toBe(true);
    expect(h).toMatchObject({ lane: LANE, items: [{ id: 'M1' }, { id: 'R9' }] });
    const p = await (await s.get('/api/v1/talk/stage-profile')).json();
    expect(ajv.validate(schema('stage-profile'), p), ajv.errorsText()).toBe(true);
  });

  it('streams the current state first, then messages and signals', async () => {
    const { s, listeners } = await start(true);
    const res = await s.get('/api/v1/talk/stream');
    expect(res.headers.get('content-type')).toContain('text/event-stream');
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
