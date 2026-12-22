import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { OWNER, REPO, contractValidator, startApi } from './helpers.js';

type Api = Awaited<ReturnType<typeof startApi>>;
let running: Api[] = [];
const start = async (...a: Parameters<typeof startApi>): Promise<Api> => {
  const s = await startApi(...a);
  running.push(s);
  return s;
};
afterEach(async () => {
  for (const s of running) await s.api.stop();
  running = [];
});

type Doc = {
  from: string;
  to: string;
  turns: { runId: string }[];
  runs: unknown[];
  messages: { text: string; lane: string }[];
  memories: { id: string }[];
  activityLog: { type: string }[];
  logs: unknown[];
  outreachDecisions: { runId: string }[];
  costs: unknown[];
  traces?: { runId: string }[];
};

const download = async (s: Api, q: string) => {
  const res = await s.get(`/api/v1/export${q}`);
  return {
    res,
    doc:
      res.status === 200
        ? (JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8')) as Doc)
        : undefined,
  };
};

describe('export', () => {
  it('a day as a gzip JSON download with every section, valid against export.schema.json', async () => {
    const s = await start({ rate_limit_per_minute: 1000 });
    s.activityLog.append({
      category: 'decision',
      type: 'outreach_decision',
      lane: null,
      runId: 'R1',
      text: '🧭 outreach decision',
      link: null,
    });
    s.db.prepare("INSERT INTO jobs (name, state_json) VALUES ('heartbeat', ?)").run(
      JSON.stringify({
        outreach: [
          {
            hour: '2026-12-12T10',
            runId: 'H1',
            decision: 'outreach',
            reason: 'quiet day',
            kind: 'check_in',
          },
          { hour: '2026-12-11T10', runId: 'H0', decision: 'none', reason: 'older' },
        ],
      }),
    );
    const mem = (id: string, status: string, at: string) =>
      s.db
        .prepare(
          'INSERT INTO memories (id, kind, content, visibility_json, status, created_at, updated_at) VALUES (?, \'note\', ?, \'{"kind":"public"}\', ?, ?, ?)',
        )
        .run(id, `note ${id}`, status, at, at);
    mem('M1', 'open', '2026-12-12T09:00:00.000Z');
    mem('M2', 'deleted', '2026-12-12T09:30:00.000Z');
    mem('M3', 'open', '2026-12-10T09:00:00.000Z');

    const { res, doc } = await download(s, '?from=2026-12-12');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/gzip');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="yuki-export-2026-12-12_2026-12-12.json.gz"',
    );
    if (!doc) throw new Error('no document');
    const ajv = contractValidator();
    const schema = JSON.parse(
      readFileSync(join(REPO, 'docs', 'contracts', 'export.schema.json'), 'utf8'),
    ) as object;
    expect(ajv.validate(schema, doc), ajv.errorsText()).toBe(true);
    expect(doc.turns.map((t) => t.runId)).toEqual(['R1', 'R2', 'R3']);
    expect(doc.runs).toHaveLength(3);
    // Private content is included: the owner token sees everything, as everywhere in the API.
    expect(doc.messages.some((m) => m.lane === `discord:dm:${OWNER.split(':')[1] ?? ''}`)).toBe(
      true,
    );
    expect(doc.memories.map((m) => m.id)).toEqual(['M1']); // deleted and other days left out
    expect(doc.outreachDecisions.map((d) => d.runId)).toEqual(['H1']);
    expect(doc.activityLog.map((a) => a.type)).toContain('outreach_decision');
    // Log lines carry pino's real time, outside the fixture's day: the range filter keeps them out.
    expect(doc.logs).toEqual([]);
    expect(doc.traces).toBeUndefined();

    const withTraces = await download(s, '?from=2026-12-11&to=2026-12-12&traces=true');
    expect(withTraces.doc?.traces?.map((t) => t.runId)).toEqual(['R2']);
    expect(withTraces.res.headers.get('content-disposition')).toContain(
      'yuki-export-2026-12-11_2026-12-12.json.gz',
    );
  });

  it('refuses bad ranges (400) and documents over export_max_bytes (413)', async () => {
    const s = await start({ rate_limit_per_minute: 1000, export_max_days: 7 });
    for (const q of [
      '',
      '?from=2026-02-30',
      '?from=2026-12-12&to=2026-12-11',
      '?from=2026-12-01&to=2026-12-12',
    ])
      expect((await s.get(`/api/v1/export${q}`)).status, q).toBe(400);
    const small = await start({ rate_limit_per_minute: 1000, export_max_bytes: 500 });
    const r = await small.get('/api/v1/export?from=2026-12-12');
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: { message: string } }).error.message).toContain(
      'shorten the range',
    );
  });
});

describe('run export', () => {
  type RunDoc = {
    runId: string;
    run: { run: { runId: string } };
    activityLog: { type: string }[];
    trace: { runId: string } | null;
    conversation: { lane: string; messages: { id: string; text: string }[] } | null;
  };
  const get = async (s: Api, path: string) => {
    const res = await s.get(path);
    return {
      res,
      doc:
        res.status === 200
          ? (JSON.parse(
              gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8'),
            ) as RunDoc)
          : undefined,
    };
  };

  it('one run as a gzip JSON download; the trace and the conversation only when asked', async () => {
    const s = await start({ rate_limit_per_minute: 1000 });
    s.activityLog.append({
      category: 'result',
      type: 'reply_sent',
      lane: 'discord:ch:300',
      runId: 'R1',
      text: '📝 reply sent',
      link: null,
    });
    const plain = await get(s, '/api/v1/runs/R1/export');
    expect(plain.res.status).toBe(200);
    expect(plain.res.headers.get('content-disposition')).toBe(
      'attachment; filename="yuki-run-R1.json.gz"',
    );
    const doc = plain.doc;
    if (!doc) throw new Error('no document');
    const ajv = contractValidator();
    const schema = JSON.parse(
      readFileSync(join(REPO, 'docs', 'contracts', 'run-export.schema.json'), 'utf8'),
    ) as object;
    expect(ajv.validate(schema, doc), ajv.errorsText()).toBe(true);
    expect(doc.run.run.runId).toBe('R1');
    expect(doc.activityLog.map((a) => a.type)).toEqual(['reply_sent']);
    expect(doc.trace).toBeNull();
    expect(doc.conversation).toBeNull();

    const talk = await get(s, '/api/v1/runs/R1/export?conversation=true');
    expect(talk.doc?.conversation?.lane).toBe('discord:ch:300');
    expect(talk.doc?.conversation?.messages.slice(0, 2).map((m) => m.text)).toEqual([
      'when does the album drop?',
      'friday!',
    ]);
    expect(ajv.validate(schema, talk.doc), ajv.errorsText()).toBe(true);

    const traced = await get(s, '/api/v1/runs/R2/export?trace=true&conversation=true');
    expect(traced.doc?.trace?.runId).toBe('R2');
    expect(traced.doc?.conversation?.messages.map((m) => m.text)).toContain(
      'remember the spare key',
    );
    expect(ajv.validate(schema, traced.doc), ajv.errorsText()).toBe(true);
  });

  it('404 for an unknown run, 413 over export_max_bytes, 400 for an unknown option', async () => {
    const s = await start({ rate_limit_per_minute: 1000 });
    expect((await s.get('/api/v1/runs/NOPE/export')).status).toBe(404);
    expect((await s.get('/api/v1/runs/R1/export?trace=yes')).status).toBe(400);
    const small = await start({ rate_limit_per_minute: 1000, export_max_bytes: 200 });
    expect((await small.get('/api/v1/runs/R1/export')).status).toBe(413);
  });
});
