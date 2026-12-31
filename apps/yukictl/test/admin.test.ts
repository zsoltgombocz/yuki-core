import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { PUBLIC, createContentRepository, createTaint, migrate, openDatabase } from '@yuki/memory';
import { adminResultSchema, personaHistorySchema } from '@yuki/observability';
import { describe, expect, it } from 'vitest';
import {
  processAdminRequests,
  readPersonaSet,
  type AdminSystem,
  type UpdateSystem,
  type VoicelabJobState,
  type VoicelabSystem,
} from '../src/admin.js';
import { readReleases } from '../src/releases.js';
import { applyContentAction } from '../src/content.js';
import type { Releases } from '@yuki/observability';

const root = resolve(import.meta.dirname, '../../..');
const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');

function world(
  opts: {
    ownerUid?: number;
    updates?: UpdateSystem;
    voicelab?: VoicelabSystem;
    personaEpoch?: AdminSystem['personaEpoch'];
    backup?: AdminSystem['backup'];
    promise?: AdminSystem['promise'];
    memoryRevert?: AdminSystem['memoryRevert'];
    memoryForget?: AdminSystem['memoryForget'];
    people?: AdminSystem['people'];
    merge?: AdminSystem['merge'];
    ideaDecide?: AdminSystem['ideaDecide'];
    influenceLabel?: AdminSystem['influenceLabel'];
    talk?: AdminSystem['talk'];
    productionReview?: AdminSystem['productionReview'];
    mindRevert?: AdminSystem['mindRevert'];
    mindAction?: AdminSystem['mindAction'];
    productionNew?: AdminSystem['productionNew'];
    doctor?: AdminSystem['doctor'];
    content?: AdminSystem['content'];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-admin-'));
  const paths = {
    dataDir: join(dir, 'web'),
    adminDir: join(dir, 'admin'),
    personaDir: join(dir, 'persona'),
    auditLog: join(dir, 'log', 'admin-audit.log'),
  };
  mkdirSync(paths.dataDir);
  cpSync(join(root, 'persona'), paths.personaDir, { recursive: true });
  const clock = createFakeClock('2026-12-15T10:00:00Z');
  let restarts = 0;
  const sys: AdminSystem = {
    requestsOwnerUid: () => opts.ownerUid ?? process.getuid?.(),
    ownAsRoot: () => undefined,
    restartDaemon: () => {
      restarts++;
      return true;
    },
    ...(opts.updates ? { updates: opts.updates } : {}),
    ...(opts.voicelab ? { voicelab: opts.voicelab } : {}),
    ...(opts.personaEpoch ? { personaEpoch: opts.personaEpoch } : {}),
    ...(opts.backup ? { backup: opts.backup } : {}),
    ...(opts.merge ? { merge: opts.merge } : {}),
    ...(opts.talk ? { talk: opts.talk } : {}),
    ...(opts.ideaDecide ? { ideaDecide: opts.ideaDecide } : {}),
    ...(opts.influenceLabel ? { influenceLabel: opts.influenceLabel } : {}),
    ...(opts.productionReview ? { productionReview: opts.productionReview } : {}),
    ...(opts.mindRevert ? { mindRevert: opts.mindRevert } : {}),
    ...(opts.mindAction ? { mindAction: opts.mindAction } : {}),
    ...(opts.productionNew ? { productionNew: opts.productionNew } : {}),
    ...(opts.doctor ? { doctor: opts.doctor } : {}),
    ...(opts.content ? { content: opts.content } : {}),
    ...(opts.promise ? { promise: opts.promise } : {}),
    ...(opts.memoryRevert ? { memoryRevert: opts.memoryRevert } : {}),
    ...(opts.memoryForget ? { memoryForget: opts.memoryForget } : {}),
    ...(opts.people ? { people: opts.people } : {}),
  };
  const out: string[] = [];
  const db = openDatabase(join(paths.dataDir, 'requests.db'));
  db.pragma('journal_mode = DELETE');
  db.exec(
    'CREATE TABLE requests (id TEXT PRIMARY KEY, action TEXT NOT NULL, params TEXT NOT NULL, requested_by TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL)',
  );
  const insert = (
    action: string,
    params: unknown,
    extra: { id?: string; requested_by?: string; created_at?: string } = {},
  ): string => {
    const id = extra.id ?? randomUUID();
    db.prepare('INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?)').run(
      id,
      action,
      JSON.stringify(params),
      extra.requested_by ?? 'owner',
      extra.created_at ?? new Date(clock.nowMs() - 60_000).toISOString(),
      'pending',
    );
    return id;
  };
  const base = (): Record<string, string> =>
    Object.fromEntries([...readPersonaSet(paths.personaDir)].map(([n, t]) => [n, sha(t)]));
  const run = () =>
    processAdminRequests({
      paths,
      sys,
      clock,
      out: (l) => {
        out.push(l);
      },
    });
  const result = (id: string) =>
    adminResultSchema.parse(
      JSON.parse(readFileSync(join(paths.adminDir, 'results', `${id}.json`), 'utf8')),
    );
  const history = () =>
    personaHistorySchema.parse(
      JSON.parse(readFileSync(join(paths.adminDir, 'persona-history', 'index.json'), 'utf8')),
    );
  const audit = () =>
    readFileSync(paths.auditLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  return {
    dir,
    paths,
    clock,
    out,
    insert,
    base,
    run,
    result,
    history,
    audit,
    restarts: () => restarts,
  };
}

const voice = (w: ReturnType<typeof world>): string =>
  readFileSync(join(w.paths.personaDir, 'voice.md'), 'utf8');

describe('yukictl admin process-requests', () => {
  it('applies a persona edit: history first, installed 0644, one restart, result and audit', async () => {
    const w = world();
    const before = voice(w);
    const id = w.insert('persona_apply', {
      files: [{ name: 'voice.md', content: `${before}\nShort sentences.\n` }],
      base: w.base(),
      note: 'shorter',
    });
    const r = await w.run();
    expect(r.ok).toBe(true);
    expect(voice(w)).toBe(`${before}\nShort sentences.\n`);
    expect(statSync(join(w.paths.personaDir, 'voice.md')).mode & 0o777).toBe(0o644);
    const res = w.result(id);
    expect(res).toMatchObject({
      status: 'applied',
      code: 'ok',
      changed: ['voice.md'],
      restarted: true,
    });
    expect(statSync(join(w.paths.adminDir, 'results', `${id}.json`)).mode & 0o777).toBe(0o644);
    // The version saved is the set before the change: the one to roll back to.
    const h = w.history();
    expect(h.versions[0]).toMatchObject({
      id: res.historyId,
      requestId: id,
      action: 'persona_apply',
    });
    expect(
      readFileSync(
        join(w.paths.adminDir, 'persona-history', res.historyId ?? '', 'voice.md'),
        'utf8',
      ),
    ).toBe(before);
    expect(w.restarts()).toBe(1);
    expect(w.audit()).toEqual([
      expect.objectContaining({
        event: 'request',
        id,
        action: 'persona_apply',
        status: 'applied',
        code: 'ok',
      }),
    ]);
    // The audit never carries params.
    expect(readFileSync(w.paths.auditLog, 'utf8')).not.toContain('Short sentences');
    // Processed once: a second run does nothing.
    expect(await w.run()).toEqual({ ok: true, value: { results: [] } });
    expect(w.restarts()).toBe(1);
  });

  it('refuses a stale preview, an invalid persona, a wrong action or params, and leaves the files alone', async () => {
    const w = world();
    const before = voice(w);
    const stale = w.insert('persona_apply', {
      files: [{ name: 'voice.md', content: 'x' }],
      base: { ...w.base(), 'voice.md': sha('something else') },
    });
    const invalid = w.insert('persona_apply', {
      files: [{ name: 'voice.md', content: `${before}\nCall \`no_such_tool\` often.\n` }],
      base: w.base(),
    });
    const unknown = w.insert('persona_delete', { files: [] });
    const badParams = w.insert('persona_apply', {
      files: [{ name: '../etc/passwd', content: 'x' }],
      base: {},
    });
    const noop = w.insert('persona_apply', {
      files: [{ name: 'voice.md', content: before }],
      base: w.base(),
    });
    const update = w.insert('update', { tag: 'v9.9.9' });
    const stranger = w.insert(
      'persona_apply',
      { files: [], base: {} },
      { requested_by: 'someone' },
    );
    const old = w.insert(
      'persona_apply',
      { files: [{ name: 'voice.md', content: 'x' }], base: w.base() },
      { created_at: '2026-12-13T10:00:00Z' },
    );
    const future = w.insert(
      'persona_apply',
      { files: [{ name: 'voice.md', content: 'x' }], base: w.base() },
      { created_at: '2026-12-15T11:00:00Z' },
    );
    w.insert('persona_apply', {}, { id: 'not-a-uuid' });
    expect((await w.run()).ok).toBe(true);
    expect(voice(w)).toBe(before);
    expect(w.result(stale)).toMatchObject({ status: 'refused', code: 'stale' });
    const inv = w.result(invalid);
    expect(inv).toMatchObject({ status: 'refused', code: 'invalid_persona' });
    expect(inv.problems?.join('\n')).toContain('no_such_tool');
    expect(w.result(unknown)).toMatchObject({ code: 'unknown_action' });
    expect(w.result(badParams)).toMatchObject({ code: 'invalid_request' });
    expect(w.result(noop)).toMatchObject({
      code: 'invalid_request',
      message: 'nothing would change',
    });
    expect(w.result(update)).toMatchObject({ code: 'not_supported' });
    expect(w.result(stranger)).toMatchObject({ code: 'not_owner' });
    expect(w.result(old)).toMatchObject({ status: 'expired', code: 'expired' });
    expect(w.result(future)).toMatchObject({ code: 'invalid_request' });
    // An id that cannot name a result file is only audited.
    expect(readdirSync(join(w.paths.adminDir, 'results'))).toHaveLength(9);
    expect(w.audit()).toContainEqual(
      expect.objectContaining({ id: null, code: 'invalid_request' }),
    );
    expect(w.restarts()).toBe(0);
    expect(existsSync(join(w.paths.adminDir, 'persona-history', 'index.json'))).toBe(false);
  });

  it('rolls back to a version exactly in one request, and saves the set it replaced', async () => {
    const w = world();
    const before = voice(w);
    const apply = w.insert('persona_apply', {
      files: [
        { name: 'voice.md', content: `${before}\nNew line.\n` },
        { name: 'extra.md', content: 'An extra note.\n' },
      ],
      base: w.base(),
    });
    await w.run();
    const historyId = w.result(apply).historyId ?? '';
    expect(existsSync(join(w.paths.personaDir, 'extra.md'))).toBe(true);
    w.clock.advance(60_000);
    const rollback = w.insert('persona_rollback', { historyId, base: w.base() });
    await w.run();
    const res = w.result(rollback);
    expect(res).toMatchObject({ status: 'applied', changed: ['voice.md'], removed: ['extra.md'] });
    expect(voice(w)).toBe(before);
    expect(existsSync(join(w.paths.personaDir, 'extra.md'))).toBe(false);
    // The rollback is a version too: it can be undone.
    expect(w.history().versions.map((v) => v.action)).toEqual([
      'persona_rollback',
      'persona_apply',
    ]);
    const unknown = w.insert('persona_rollback', {
      historyId: '20200101T000000Z-abcdef',
      base: w.base(),
    });
    await w.run();
    expect(w.result(unknown)).toMatchObject({ code: 'unknown_history' });
    expect(w.restarts()).toBe(2);
  });

  it('refuses a symlinked or foreign-owned requests.db and skips while a write is in progress', async () => {
    const foreign = world({ ownerUid: (process.getuid?.() ?? 0) + 1 });
    foreign.insert('persona_apply', { files: [], base: {} });
    const r1 = await foreign.run();
    expect(r1.ok ? null : r1.error.code).toBe('unsafe_db');
    expect(foreign.audit()).toEqual([
      expect.objectContaining({ event: 'refused_db', code: 'unsafe_db' }),
    ]);

    const linked = world();
    const db = join(linked.paths.dataDir, 'requests.db');
    const real = join(linked.dir, 'elsewhere.db');
    cpSync(db, real);
    // The DB replaced by a link to a real database: refused, never followed.
    rmSync(db);
    symlinkSync(real, db);
    const r2 = await linked.run();
    expect(r2.ok ? null : r2.error.code).toBe('unsafe_db');

    const busy = world();
    busy.insert('persona_apply', {
      files: [{ name: 'voice.md', content: 'x' }],
      base: busy.base(),
    });
    writeFileSync(join(busy.paths.dataDir, 'requests.db-journal'), '');
    expect(await busy.run()).toEqual({
      ok: true,
      value: { skipped: 'write_in_progress', results: [] },
    });
  });

  it('skips while another run holds the lock', async () => {
    const w = world();
    mkdirSync(w.paths.adminDir, { recursive: true });
    writeFileSync(join(w.paths.adminDir, '.lock'), '1');
    expect(await w.run()).toEqual({ ok: true, value: { skipped: 'locked', results: [] } });
  });

  it('reaches a new request behind more answered ones than one run reads', async () => {
    const w = world();
    // yuki-web keeps every row as pending forever; the result file is the answer.
    for (let i = 0; i < 230; i++) w.insert('no_such_action', {});
    const first = await w.run();
    expect(first.ok && first.value.results).toHaveLength(200);
    const second = await w.run();
    expect(second.ok && second.value.results).toHaveLength(30);
    const fresh = w.insert('no_such_action', {}, { created_at: '2026-12-15T09:59:30.000Z' });
    const third = await w.run();
    expect(third.ok && third.value.results.map((r) => r.id)).toEqual([fresh]);
    expect(w.result(fresh)).toMatchObject({ code: 'unknown_action' });
  });
});

/** A fake host for updates: a release list, an installed version, and what was started. */
function fakeUpdates(
  over: Partial<{ installed: string; busy: boolean; startOk: boolean; fail: string }> = {},
) {
  const fetches: number[] = [];
  const started: { tag: string; file: string }[] = [];
  let installed = { core: over.installed ?? '0.2.3', web: '0.1.1' as string | null };
  const list = (now: Date): Releases => ({
    fetchedAt: now.toISOString(),
    installed,
    releases: [
      {
        tag: 'v0.3.0',
        version: '0.3.0',
        publishedAt: '2026-12-16T09:00:00.000Z',
        notes: '## New',
        web: '0.2.0',
        installable: true,
      },
      {
        tag: 'v0.2.9',
        version: '0.2.9',
        publishedAt: '2026-12-15T20:00:00.000Z',
        notes: '',
        web: null,
        installable: false,
      },
      {
        tag: 'v0.2.3',
        version: '0.2.3',
        publishedAt: '2026-12-15T13:00:00.000Z',
        notes: '',
        web: null,
        installable: true,
      },
    ],
  });
  let now = new Date('2026-12-15T10:00:00Z');
  const updates: UpdateSystem = {
    installed: () => installed,
    fetchReleases: () => {
      fetches.push(1);
      return Promise.resolve(
        over.fail !== undefined
          ? { ok: false as const, error: over.fail }
          : { ok: true as const, value: list(now) },
      );
    },
    running: () => over.busy === true,
    start: (tag, file) => {
      started.push({ tag, file });
      return over.startOk !== false;
    },
  };
  return {
    updates,
    fetches,
    started,
    setNow: (d: Date) => (now = d),
    setInstalled: (core: string, web: string | null) => (installed = { core, web }),
  };
}

describe('updates from the web', () => {
  it('root fetches the release list itself, hourly and on a refresh request', async () => {
    const f = fakeUpdates();
    const w = world({ updates: f.updates });
    await w.run();
    expect(f.fetches).toHaveLength(1);
    expect(readReleases(w.paths.adminDir)?.releases.map((r) => r.tag)).toEqual([
      'v0.3.0',
      'v0.2.9',
      'v0.2.3',
    ]);
    expect(statSync(join(w.paths.adminDir, 'releases.json')).mode & 0o777).toBe(0o644);
    await w.run();
    expect(f.fetches).toHaveLength(1); // fresh: not fetched again
    const id = w.insert('refresh_releases', {});
    await w.run();
    expect(f.fetches).toHaveLength(2);
    expect(w.result(id)).toMatchObject({
      status: 'applied',
      code: 'ok',
      message: '3 release(s) listed',
    });
    w.clock.advance(61 * 60_000);
    await w.run();
    expect(f.fetches).toHaveLength(3);
  });

  it('after an update the list names the release installed now, without a new fetch', async () => {
    const f = fakeUpdates();
    const w = world({ updates: f.updates });
    await w.run();
    expect(readReleases(w.paths.adminDir)?.installed).toEqual({ core: '0.2.3', web: '0.1.1' });
    f.setInstalled('0.3.0', '0.2.0');
    await w.run();
    expect(f.fetches).toHaveLength(1);
    const list = readReleases(w.paths.adminDir);
    expect(list?.installed).toEqual({ core: '0.3.0', web: '0.2.0' });
    expect(list?.releases).toHaveLength(3);
  });

  it('a failed fetch keeps the old list and says why', async () => {
    const ok = fakeUpdates();
    const w = world({ updates: ok.updates });
    await w.run();
    const bad = fakeUpdates({
      fail: 'zsoltgombocz/yuki-core not found: if it is private, put a token …',
    });
    const w2 = { ...w };
    const id = w.insert('refresh_releases', {});
    await processAdminRequests({
      paths: w2.paths,
      sys: {
        requestsOwnerUid: () => process.getuid?.(),
        ownAsRoot: () => undefined,
        restartDaemon: () => true,
        updates: bad.updates,
      },
      clock: w.clock,
      out: () => undefined,
    });
    const list = readReleases(w.paths.adminDir);
    expect(list?.releases).toHaveLength(3);
    expect(list?.error).toContain('not found');
    expect(w.result(id)).toMatchObject({ status: 'failed', code: 'update_failed' });
  });

  it('an update to a newer installable tag from the list starts the installer and says running', async () => {
    const f = fakeUpdates();
    const w = world({ updates: f.updates });
    const id = w.insert('update', { tag: 'v0.3.0' });
    await w.run();
    expect(f.started).toEqual([
      { tag: 'v0.3.0', file: join(w.paths.adminDir, 'results', `${id}.json`) },
    ]);
    expect(w.result(id)).toMatchObject({
      status: 'running',
      code: 'ok',
      from: '0.2.3',
      to: 'v0.3.0',
    });
    // The running result marks it processed: it is not started twice.
    await w.run();
    expect(f.started).toHaveLength(1);
    expect(w.restarts()).toBe(0);
  });

  it('refuses a tag not in the list, an older or equal one, one without a tarball, a malformed request, and a second update', async () => {
    const f = fakeUpdates();
    const w = world({ updates: f.updates });
    const unknown = w.insert('update', { tag: 'v9.9.9' });
    const same = w.insert('update', { tag: 'v0.2.3' });
    const noTar = w.insert('update', { tag: 'v0.2.9' });
    const bad = w.insert('update', { tag: 'latest' });
    const extra = w.insert('update', { tag: 'v0.3.0', force: true });
    const first = w.insert('update', { tag: 'v0.3.0' });
    const second = w.insert('update', { tag: 'v0.3.0' });
    await w.run();
    expect(w.result(unknown)).toMatchObject({ status: 'refused', code: 'unknown_tag' });
    expect(w.result(same)).toMatchObject({ status: 'refused', code: 'not_newer' });
    expect(w.result(noTar)).toMatchObject({ status: 'refused', code: 'not_installable' });
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(extra)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    // Same created_at: the order between the two is by id; exactly one runs.
    expect([w.result(first).status, w.result(second).status].sort()).toEqual([
      'refused',
      'running',
    ]);
    expect([w.result(first).code, w.result(second).code].sort()).toEqual(['busy', 'ok']);
    expect(f.started).toHaveLength(1);
    const busy = fakeUpdates({ busy: true });
    const w3 = world({ updates: busy.updates });
    const id = w3.insert('update', { tag: 'v0.3.0' });
    await w3.run();
    expect(w3.result(id)).toMatchObject({ status: 'refused', code: 'busy' });
    const cannot = fakeUpdates({ startOk: false });
    const w4 = world({ updates: cannot.updates });
    const id4 = w4.insert('update', { tag: 'v0.3.0' });
    await w4.run();
    expect(w4.result(id4)).toMatchObject({ status: 'failed', code: 'update_failed' });
  });
});

/** A fake voicelab host: jobs in memory, runs finish when the test says so. */
function fakeVoicelab() {
  const prepared: { id: string; request: unknown; persona?: unknown }[] = [];
  const states = new Map<string, VoicelabJobState>();
  const published: { id: string; run: string }[] = [];
  let running = false;
  const vl: VoicelabSystem = {
    variants: () => [
      { id: 'gemma-tuned', model: 'google/gemma-4-31b-it' },
      { id: 'sonnet-ref', model: 'anthropic/claude-sonnet-5.5' },
    ],
    jobDir: (id) => `/jobs/${id}`,
    prepare: (id, request, persona) => {
      prepared.push({ id, request, ...(persona ? { persona } : {}) });
      return `/jobs/${id}`;
    },
    estimate: (dir) => {
      const s: VoicelabJobState = {
        status: 'done',
        turns: 12,
        estimate: { calls: 36, usd: 0.42, unpriced: [] },
      };
      states.set(dir, s);
      return s;
    },
    start: (dir) => {
      running = true;
      states.set(dir, { status: 'running' });
      return true;
    },
    running: () => running,
    read: (dir) => states.get(dir),
    publish: (id, run) => {
      published.push({ id, run });
      return true;
    },
  };
  return {
    vl,
    prepared,
    published,
    finish: (id: string, s: VoicelabJobState) => {
      states.set(`/jobs/${id}`, s);
      running = false;
    },
  };
}

const span = {
  from: '2026-12-15 15:40',
  to: '2026-12-15 20:16',
  variants: ['gemma-tuned', 'sonnet-ref'],
  samples: 1,
  maxUsd: 2,
};

describe('voicelab runs from the web', () => {
  it('an estimate runs now; a run goes in the background and is picked up when done', async () => {
    const f = fakeVoicelab();
    const w = world({ voicelab: f.vl });
    const est = w.insert('voicelab_estimate', span);
    await w.run();
    expect(w.result(est)).toMatchObject({
      status: 'applied',
      voicelab: { turns: 12, estimate: { calls: 36, usd: 0.42 } },
    });
    const variants = JSON.parse(
      readFileSync(join(w.paths.adminDir, 'voicelab', 'variants.json'), 'utf8'),
    ) as { variants: { id: string }[] };
    expect(variants.variants.map((v) => v.id)).toEqual(['gemma-tuned', 'sonnet-ref']);
    const persona = [{ name: 'voice.md', content: 'Shorter.\n' }];
    const id = w.insert('voicelab_run', { ...span, persona });
    await w.run();
    expect(w.result(id)).toMatchObject({ status: 'running' });
    expect(f.prepared.at(-1)).toMatchObject({ id, request: { mode: 'run', maxUsd: 2 }, persona });
    // A second run while one goes: busy.
    const second = w.insert('voicelab_run', span);
    await w.run();
    expect(w.result(second)).toMatchObject({ status: 'refused', code: 'busy' });
    expect(w.result(id)).toMatchObject({ status: 'running' });
    f.finish(id, {
      status: 'done',
      turns: 12,
      estimate: { calls: 36, usd: 0.42, unpriced: [] },
      run: '2026-12-17T10-00-00-000Z',
      costUsd: 0.38,
    });
    await w.run();
    expect(w.result(id)).toMatchObject({
      status: 'applied',
      voicelab: { run: '2026-12-17T10-00-00-000Z', costUsd: 0.38, turns: 12 },
    });
    expect(f.published).toEqual([{ id, run: '2026-12-17T10-00-00-000Z' }]);
  });

  it('a failed or vanished run is reported; malformed params are refused', async () => {
    const f = fakeVoicelab();
    const w = world({ voicelab: f.vl });
    const a = w.insert('voicelab_run', span);
    await w.run();
    f.finish(a, {
      status: 'failed',
      code: 'over_budget',
      message: 'the estimate $3.10 is above the cap $2.00',
    });
    await w.run();
    expect(w.result(a)).toMatchObject({
      status: 'failed',
      code: 'voicelab_failed',
      message: 'the estimate $3.10 is above the cap $2.00',
    });
    const b = w.insert('voicelab_run', span);
    await w.run();
    f.finish(b, { status: 'running' }); // the unit died without writing a result
    await w.run();
    expect(w.result(b)).toMatchObject({
      status: 'failed',
      message: 'the run stopped without a result',
    });
    const bad = w.insert('voicelab_run', { ...span, maxUsd: 500 });
    const noVariants = w.insert('voicelab_estimate', { ...span, variants: [] });
    const evilName = w.insert('voicelab_run', {
      ...span,
      persona: [{ name: '../x.md', content: 'x' }],
    });
    await w.run();
    for (const id of [bad, noVariants, evilName])
      expect(w.result(id)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    // Without a voicelab host (locally): not supported.
    const w2 = world();
    const c = w2.insert('voicelab_estimate', span);
    await w2.run();
    expect(w2.result(c)).toMatchObject({ code: 'not_supported' });
  });
});

describe('persona epochs from the web', () => {
  const fake = () => {
    const calls: unknown[] = [];
    let active: string | undefined;
    const personaEpoch: NonNullable<AdminSystem['personaEpoch']> = (request) => {
      calls.push(request);
      if (request.kind === 'new') {
        active = 'E1';
        return {
          ok: true,
          action: 'new',
          epoch: { id: 'E1', startedAt: '2026-12-15T09:59:00.000Z', name: 'Yuki' },
          counts: { memories: 7, shares: 1, notes: 3 },
        };
      }
      if (active === undefined)
        return { ok: false, code: 'no_epoch', message: 'No active persona epoch to revert.' };
      if (request.epochId !== active)
        return { ok: false, code: 'other_epoch', message: `The active epoch is ${active}` };
      active = undefined;
      return {
        ok: true,
        action: 'revert',
        epoch: { id: 'E1', startedAt: '2026-12-15T09:59:00.000Z', name: 'Yuki' },
        counts: { memories: 7, shares: 1, notes: 2 },
        kept: ['archive/persona-epochs/x/notes/todo.md'],
      };
    };
    return { calls, personaEpoch };
  };

  it('starts an epoch for the persona the owner confirmed, without restarting the daemon, and reverts it', async () => {
    const f = fake();
    const w = world({ personaEpoch: f.personaEpoch });
    // The example persona is Yuki: a page that showed another name is stale.
    const stale = w.insert('persona_epoch_new', { name: 'Hana' });
    await w.run();
    expect(w.result(stale)).toMatchObject({ status: 'refused', code: 'stale' });
    expect(f.calls).toEqual([]);

    const id = w.insert('persona_epoch_new', { name: 'Yuki' });
    await w.run();
    expect(w.result(id)).toMatchObject({
      status: 'applied',
      code: 'ok',
      epoch: { id: 'E1', name: 'Yuki', memories: 7, shares: 1, notes: 3 },
    });
    expect(w.restarts()).toBe(0);

    const other = w.insert('persona_epoch_revert', { epochId: 'E0' });
    await w.run();
    expect(w.result(other)).toMatchObject({ status: 'refused', code: 'stale' });
    const back = w.insert('persona_epoch_revert', { epochId: 'E1' });
    await w.run();
    expect(w.result(back)).toMatchObject({
      status: 'applied',
      epoch: { notes: 2, kept: ['archive/persona-epochs/x/notes/todo.md'] },
    });
    const none = w.insert('persona_epoch_revert', { epochId: 'E1' });
    await w.run();
    expect(w.result(none)).toMatchObject({ status: 'refused', code: 'no_epoch' });
    expect(f.calls).toEqual([
      { kind: 'new' },
      { kind: 'revert', epochId: 'E0' },
      { kind: 'revert', epochId: 'E1' },
      { kind: 'revert', epochId: 'E1' },
    ]);
  });

  it('invalid params are refused; a host without epochs says so', async () => {
    const w = world();
    const bad = w.insert('persona_epoch_new', { name: 'Yuki', extra: 1 });
    const unsupported = w.insert('persona_epoch_new', { name: 'Yuki' });
    await w.run();
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(unsupported)).toMatchObject({ status: 'refused', code: 'not_supported' });
  });
});

describe('a backup from the web', () => {
  it('starts one as yuki without restarting the daemon; busy while one runs; no params', async () => {
    let running = false;
    let starts = 0;
    const w = world({
      backup: {
        running: () => running,
        start: () => {
          starts++;
          running = true;
          return true;
        },
      },
    });
    const id = w.insert('backup_run', {});
    await w.run();
    expect(w.result(id)).toMatchObject({ status: 'applied', code: 'ok' });
    expect(w.restarts()).toBe(0);
    const again = w.insert('backup_run', {});
    await w.run();
    expect(w.result(again)).toMatchObject({ status: 'refused', code: 'busy' });
    const bad = w.insert('backup_run', { target: 'homelab' });
    await w.run();
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(starts).toBe(1);
  });

  it('starts a repository check or a restore test the same way, one step at a time', async () => {
    let running = false;
    const steps: string[] = [];
    const w = world({
      backup: {
        running: () => running,
        start: (step) => {
          steps.push(step);
          running = true;
          return true;
        },
      },
    });
    const check = w.insert('backup_check', {});
    await w.run();
    expect(w.result(check)).toMatchObject({
      status: 'applied',
      code: 'ok',
      message:
        'repository check started; its result appears on the backup page and in the activity log',
    });
    const test = w.insert('backup_restore_test', {});
    await w.run();
    expect(w.result(test)).toMatchObject({ status: 'refused', code: 'busy' });
    running = false;
    const again = w.insert('backup_restore_test', {});
    await w.run();
    expect(w.result(again)).toMatchObject({ status: 'applied', code: 'ok' });
    expect(steps).toEqual(['check', 'restore-test']);
    expect(w.restarts()).toBe(0);
  });

  it('a host without it says so; a failed start is reported', async () => {
    const none = world();
    const a = none.insert('backup_run', {});
    await none.run();
    expect(none.result(a)).toMatchObject({ status: 'refused', code: 'not_supported' });
    const broken = world({ backup: { running: () => false, start: () => false } });
    const b = broken.insert('backup_run', {});
    await broken.run();
    expect(broken.result(b)).toMatchObject({ status: 'failed', code: 'backup_failed' });
  });
});

describe('the doctor from the web', () => {
  it('runs the checks as root and returns each with its detail, without restarting the daemon', async () => {
    const w = world({
      doctor: () => [
        { name: 'config loads', ok: true },
        { name: 'API listens on loopback', ok: true, warn: true, detail: 'listens on 100.64.1.2' },
        { name: 'restic reaches homelab', ok: false, detail: 'i/o timeout' },
      ],
    });
    const id = w.insert('doctor_run', {});
    const bad = w.insert('doctor_run', { full: true });
    await w.run();
    expect(w.result(id)).toMatchObject({
      status: 'applied',
      code: 'ok',
      message: '2 passed, 1 failed, 1 warning(s)',
      doctor: { passed: 2, failed: ['restic reaches homelab'] },
    });
    expect(w.result(id).checks).toHaveLength(3);
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.restarts()).toBe(0);
    const none = world();
    const n = none.insert('doctor_run', {});
    await none.run();
    expect(none.result(n)).toMatchObject({ status: 'refused', code: 'not_supported' });
  });
});

describe('merge proposals from the web', () => {
  it('applies or rejects one as yuki without restarting the daemon; an unknown one is refused', async () => {
    const calls: [string, string][] = [];
    const w = world({
      merge: (action, id) => {
        calls.push([action, id]);
        return id === 'MP1'
          ? { ok: true, id, action, targetId: 'M1', sourceId: 'M2' }
          : { ok: false, code: 'unknown_merge', message: `no proposal ${id}` };
      },
    });
    const a = w.insert('merge_apply', { id: 'MP1' });
    const r = w.insert('merge_reject', { id: 'MP1' });
    const u = w.insert('merge_apply', { id: 'NOPE' });
    const bad = w.insert('merge_apply', { id: 'MP1', extra: 1 });
    await w.run();
    expect(w.result(a)).toMatchObject({ status: 'applied', code: 'ok' });
    expect(w.result(a).message).toContain('merged M2 into M1');
    expect(w.result(r)).toMatchObject({ status: 'applied', code: 'ok' });
    expect(w.result(u)).toMatchObject({ status: 'refused', code: 'unknown_merge' });
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    // Requests of the same second are taken in id order: compare without order.
    expect([...calls].sort()).toEqual([
      ['apply', 'MP1'],
      ['apply', 'NOPE'],
      ['reject', 'MP1'],
    ]);
    expect(w.restarts()).toBe(0);
  });
});

describe('a video on the owner topic from the web', () => {
  it('starts it as yuki; empty params are refused', async () => {
    const calls: string[] = [];
    const w = world({
      productionNew: (title, pitch) => {
        calls.push(`${title}|${pitch}`);
        return { ok: true, id: 'P7', decision: 'new', state: 'researching' };
      },
    });
    const a = w.insert('production_new', {
      title: 'Why cats knead',
      pitch: 'Science and folklore.',
    });
    const bad = w.insert('production_new', { title: '', pitch: 'x' });
    await w.run();
    expect(w.result(a)).toMatchObject({ status: 'applied', message: 'production P7: researching' });
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(calls).toEqual(['Why cats knead|Science and folklore.']);
  });
});

describe('undoing a mind change from the web', () => {
  it('runs the mind command as yuki; an unknown or unrevertible event is refused', async () => {
    const w = world({
      mindRevert: (eventId) =>
        eventId === 7
          ? { ok: true, event: 7, node: 'N1', undid: 'score' }
          : eventId === 8
            ? { ok: false, code: 'not_revertible', message: 'event 8 (reverted) cannot be undone' }
            : { ok: false, code: 'not_found', message: `no event ${String(eventId)}` },
    });
    const a = w.insert('mind_revert', { eventId: 7 });
    const b = w.insert('mind_revert', { eventId: 8 });
    const c = w.insert('mind_revert', { eventId: 9 });
    const bad = w.insert('mind_revert', { eventId: 'x' });
    await w.run();
    expect(w.result(a)).toMatchObject({
      status: 'applied',
      message: 'event 7 undone (score of N1)',
    });
    expect(w.result(b)).toMatchObject({ status: 'refused', code: 'not_revertible' });
    expect(w.result(c)).toMatchObject({ status: 'refused', code: 'unknown_event' });
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.restarts()).toBe(0);
  });
});

describe('owner actions on the one mind from the web', () => {
  it('runs `mind apply` as yuki with the params; only a mode change restarts the daemon', async () => {
    const calls: [string, unknown][] = [];
    const w = world({
      mindAction: (action, params) => {
        calls.push([action, params]);
        return action === 'ask_answer'
          ? { status: 'refused', code: 'not_found', message: 'no node A9' }
          : { status: 'applied', code: 'ok', message: `${action} done` };
      },
    });
    const a = w.insert('mind_transition', { nodeId: 'C1', to: 'dropped' });
    const b = w.insert('capability_decide', { id: 'G1', decision: 'grant' });
    const c = w.insert('ask_answer', { askId: 'A9', text: 'Budapest' });
    await w.run();
    expect(w.result(a)).toMatchObject({ status: 'applied', code: 'ok' });
    expect(w.result(b)).toMatchObject({ status: 'applied', message: 'capability_decide done' });
    expect(w.result(c)).toMatchObject({ status: 'refused', code: 'not_found' });
    expect(calls.map((x) => x[0]).sort()).toEqual([
      'ask_answer',
      'capability_decide',
      'mind_transition',
    ]);
    expect(calls).toContainEqual(['ask_answer', { askId: 'A9', text: 'Budapest' }]);
    expect(w.restarts()).toBe(0);
    w.insert('mode_set', { mode: 'quiet' });
    await w.run();
    expect(w.restarts()).toBe(1);
  });

  it('is not supported where the mind command cannot run', async () => {
    const w = world();
    const a = w.insert('mind_transition', { nodeId: 'C1', to: 'dropped' });
    await w.run();
    expect(w.result(a)).toMatchObject({ status: 'refused', code: 'not_supported' });
  });
});

describe('production reviews from the web', () => {
  it('passes the decision and note to the productions command as yuki; strict params', async () => {
    const calls: [string, string, string | undefined][] = [];
    const w = world({
      productionReview: (id, decision, note) => {
        calls.push([id, decision, note]);
        return id === 'P1'
          ? { ok: true, id, decision, state: decision === 'approve' ? 'producing' : 'revising' }
          : { ok: false, code: 'unknown_production', message: `no production ${id}` };
      },
    });
    const a = w.insert('production_review', {
      id: 'P1',
      decision: 'changes',
      note: 'Shorter hook.',
    });
    const u = w.insert('production_review', { id: 'P9', decision: 'approve' });
    const bad = w.insert('production_review', { id: 'P1', decision: 'publish' });
    await w.run();
    expect(w.result(a)).toMatchObject({ status: 'applied', message: 'production P1: revising' });
    expect(w.result(u)).toMatchObject({ status: 'refused', code: 'unknown_production' });
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect([...calls].sort()).toEqual([
      ['P1', 'changes', 'Shorter hook.'],
      ['P9', 'approve', undefined],
    ]);
    expect(w.restarts()).toBe(0);
  });
});

describe('video ideas from the web', () => {
  it('records the decision as yuki without restarting; an unknown idea is refused', async () => {
    const calls: [string, string][] = [];
    const w = world({
      ideaDecide: (id, decision) => {
        calls.push([id, decision]);
        return id === 'N1'
          ? { ok: true, id, decision }
          : { ok: false, code: 'unknown_idea', message: `no project ${id}` };
      },
    });
    const a = w.insert('idea_decide', { id: 'N1', decision: 'accept' });
    const u = w.insert('idea_decide', { id: 'N9', decision: 'defer' });
    const bad = w.insert('idea_decide', { id: 'N1', decision: 'produce' });
    await w.run();
    expect(w.result(a)).toMatchObject({
      status: 'applied',
      code: 'ok',
      message: 'video idea N1: accepted',
    });
    expect(w.result(u)).toMatchObject({ status: 'refused', code: 'unknown_idea' });
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect([...calls].sort()).toEqual([
      ['N1', 'accept'],
      ['N9', 'defer'],
    ]);
    expect(w.restarts()).toBe(0);
    const none = world();
    const n = none.insert('idea_decide', { id: 'N1', decision: 'decline' });
    await none.run();
    expect(none.result(n)).toMatchObject({ status: 'refused', code: 'not_supported' });
  });
});

describe('influence labels from the web', () => {
  it('stores the label as yuki without restarting; an unknown candidate or a bad label is refused', async () => {
    const calls: string[][] = [];
    const w = world({
      influenceLabel: (kind, runId, itemId, label) => {
        calls.push([kind, runId, itemId, label]);
        return runId === 'R1'
          ? { ok: true, kind, runId, itemId, label, similarity: 0.42 }
          : {
              ok: false,
              code: 'unknown_candidate',
              message: 'that reply did not carry this finding',
            };
      },
    });
    const a = w.insert('influence_label', {
      kind: 'opinion',
      runId: 'R1',
      itemId: 'N1@2026-12-15T09:00:00.000Z',
      label: 'uses',
    });
    const u = w.insert('influence_label', {
      kind: 'finding',
      runId: 'R9',
      itemId: 'N2',
      label: 'no',
    });
    const bad = w.insert('influence_label', {
      kind: 'finding',
      runId: 'R1',
      itemId: 'N2',
      label: 'maybe',
    });
    const dash = w.insert('influence_label', {
      kind: 'finding',
      runId: 'R1',
      itemId: '--config',
      label: 'uses',
    });
    await w.run();
    expect(w.result(a)).toMatchObject({
      status: 'applied',
      code: 'ok',
      message: 'opinion N1@2026-12-15T09:00:00.000Z in run R1: uses',
    });
    expect(w.result(u)).toMatchObject({ status: 'refused', code: 'unknown_candidate' });
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(dash)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(calls).toHaveLength(2);
    expect(w.restarts()).toBe(0);
    const none = world();
    const n = none.insert('influence_label', {
      kind: 'thought',
      runId: 'R1',
      itemId: 'T1',
      label: 'unsure',
    });
    await none.run();
    expect(none.result(n)).toMatchObject({ status: 'refused', code: 'not_supported' });
  });
});

describe('talk sessions from the web', () => {
  it('passes a session id to the talk command as a value; refuses an option-like id and an invite', async () => {
    const calls: string[][] = [];
    const w = world({
      talk: (args) => {
        calls.push(args);
        return args[1] === 'S1'
          ? { ok: true, action: 'revoke', id: 'S1' }
          : { ok: false, code: 'not_found', message: `no talk session ${String(args[1])}` };
      },
    });
    const rev = w.insert('talk_revoke', { id: 'S1' });
    const unknown = w.insert('talk_revoke', { id: 'S9' });
    const badId = w.insert('talk_revoke', { id: '--json' });
    const invite = w.insert('talk_invite', { codeHash: 'a'.repeat(64), label: 'x' });
    await w.run();
    expect(w.result(rev)).toMatchObject({ status: 'applied', message: 'session S1 ended' });
    expect(w.result(unknown)).toMatchObject({ status: 'refused', code: 'not_found' });
    expect(w.result(badId)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(invite)).toMatchObject({ status: 'refused' });
    expect([...calls].sort()).toEqual([
      ['revoke', 'S1'],
      ['revoke', 'S9'],
    ]);
    expect(w.restarts()).toBe(0);
  });
});

describe('requests to talk from the web', () => {
  it('passes a Discord account and the decision to the talk command; refuses anything else', async () => {
    const calls: string[][] = [];
    const w = world({
      talk: (args) => {
        calls.push(args);
        return args[1] === 'discord:1000000000000000999'
          ? { ok: true, action: 'decide', id: args[1], status: 'approved' }
          : { ok: false, code: 'not_found', message: `no request to talk from ${String(args[1])}` };
      },
    });
    const yes = w.insert('talk_applicant_decide', {
      personId: 'discord:1000000000000000999',
      decision: 'approve',
    });
    const unknown = w.insert('talk_applicant_decide', {
      personId: 'discord:1000000000000000888',
      decision: 'block',
    });
    const badId = w.insert('talk_applicant_decide', { personId: '--json', decision: 'approve' });
    const badDecision = w.insert('talk_applicant_decide', {
      personId: 'discord:1000000000000000999',
      decision: 'delete',
    });
    await w.run();
    expect(w.result(yes)).toMatchObject({
      status: 'applied',
      message: 'discord:1000000000000000999: approved',
    });
    expect(w.result(unknown)).toMatchObject({ status: 'refused', code: 'not_found' });
    expect(w.result(badId)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(badDecision)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect([...calls].sort()).toEqual([
      ['decide', 'discord:1000000000000000888', 'block'],
      ['decide', 'discord:1000000000000000999', 'approve'],
    ]);
    expect(w.restarts()).toBe(0);
  });
});

describe('the talk page’s voice and invitations from the web', () => {
  it('passes voice, invitations and undo to the talk command, names as one argument, without a restart', async () => {
    const calls: string[][] = [];
    const w = world({
      talk: (args) => {
        calls.push(args);
        if (args[0] === 'voice')
          return args[1] === 'discord:1000000000000000999'
            ? { ok: true, action: 'voice', id: args[1], voice: args[2] === 'on' }
            : { ok: false, code: 'not_approved', message: 'waiting' };
        if (args[0] === 'invite')
          return args[1] === '1000000000000000777'
            ? { ok: true, action: 'invite', id: `discord:${args[1]}` }
            : { ok: false, code: 'exists', message: 'already asked' };
        return { ok: true, action: 'undo', id: String(args[1]), status: 'pending' };
      },
    });
    const voice = w.insert('talk_applicant_voice', {
      personId: 'discord:1000000000000000999',
      voice: true,
    });
    const notApproved = w.insert('talk_applicant_voice', {
      personId: 'discord:1000000000000000888',
      voice: true,
    });
    const invite = w.insert('talk_applicant_invite', {
      discordId: '1000000000000000777',
      name: '--json Mo',
      voice: true,
    });
    const asked = w.insert('talk_applicant_invite', { discordId: '1000000000000000666' });
    const badInvite = w.insert('talk_applicant_invite', { discordId: 'discord:1' });
    const undo = w.insert('talk_applicant_decide', {
      personId: 'discord:1000000000000000999',
      decision: 'undo',
    });
    await w.run();
    expect(w.result(voice)).toMatchObject({
      status: 'applied',
      message: 'discord:1000000000000000999: voice on',
    });
    expect(w.result(notApproved)).toMatchObject({ status: 'refused', code: 'not_approved' });
    expect(w.result(invite)).toMatchObject({ status: 'applied' });
    expect(w.result(asked)).toMatchObject({ status: 'refused', code: 'exists' });
    expect(w.result(badInvite)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(undo)).toMatchObject({
      status: 'applied',
      message: 'discord:1000000000000000999: pending',
    });
    expect([...calls].sort()).toEqual(
      [
        ['decide', 'discord:1000000000000000999', 'undo'],
        ['invite', '1000000000000000666'],
        ['invite', '1000000000000000777', '--name=--json Mo', '--voice'],
        ['voice', 'discord:1000000000000000888', 'on'],
        ['voice', 'discord:1000000000000000999', 'on'],
      ].sort(),
    );
    expect(w.restarts()).toBe(0);
  });
});

describe('people and memories from the web', () => {
  it('renames, forgets a person and forgets a memory as yuki; names never become options', async () => {
    const people: string[][] = [];
    const forgotten: string[] = [];
    const w = world({
      people: (args) => {
        people.push(args);
        if (args[0] === 'rename')
          return { ok: true, action: 'rename', id: String(args[1]), name: 'Mo' };
        return args[2] === '--confirm=Taylor'
          ? {
              ok: true,
              action: 'forget',
              id: String(args[1]),
              messages: 3,
              memories: 2,
              mindNodes: 1,
              sessions: 1,
            }
          : { ok: false, code: 'name_mismatch', message: 'type their current name' };
      },
      memoryForget: (id) => {
        forgotten.push(id);
        return id === 'M1'
          ? { ok: true, id, nodes: 1 }
          : { ok: false, code: 'unknown_memory', message: `no memory ${id}` };
      },
    });
    const rename = w.insert('person_rename', {
      personId: 'discord:1000000000000000111',
      name: 'Mo',
    });
    const forget = w.insert('person_forget', {
      personId: 'discord:1000000000000000222',
      confirmName: 'Taylor',
    });
    const wrong = w.insert('person_forget', {
      personId: 'discord:1000000000000000222',
      confirmName: 'Tay',
    });
    const badPerson = w.insert('person_rename', { personId: '--json', name: 'x' });
    const mem = w.insert('memory_forget', { id: 'M1' });
    const unknown = w.insert('memory_forget', { id: 'M9' });
    const badMem = w.insert('memory_forget', { id: '../x' });
    await w.run();
    expect(w.result(rename)).toMatchObject({
      status: 'applied',
      message: 'discord:1000000000000000111 renamed',
    });
    expect(w.result(forget)).toMatchObject({ status: 'applied' });
    expect(w.result(wrong)).toMatchObject({ status: 'refused', code: 'name_mismatch' });
    expect(w.result(badPerson)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(mem)).toMatchObject({ status: 'applied', message: 'memory M1 forgotten' });
    expect(w.result(unknown)).toMatchObject({ status: 'refused', code: 'unknown_memory' });
    expect(w.result(badMem)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect([...people].sort()).toEqual(
      [
        ['rename', 'discord:1000000000000000111', '--name=Mo'],
        ['forget', 'discord:1000000000000000222', '--confirm=Taylor'],
        ['forget', 'discord:1000000000000000222', '--confirm=Tay'],
      ].sort(),
    );
    expect([...forgotten].sort()).toEqual(['M1', 'M9']);
    expect(w.restarts()).toBe(0);
  });
});

describe('promises from the web', () => {
  it('closes or drops a promise as yuki without restarting the daemon; an unknown one is refused', async () => {
    const calls: [string, string][] = [];
    const w = world({
      promise: (action, id) => {
        calls.push([action, id]);
        return id === 'P1'
          ? { ok: true, action, id }
          : { ok: false, code: 'unknown_promise', message: `no open promise ${id}` };
      },
    });
    const close = w.insert('promise_close', { id: 'P1' });
    const drop = w.insert('promise_drop', { id: 'P1' });
    const unknown = w.insert('promise_drop', { id: 'P9' });
    const bad = w.insert('promise_close', { id: '../x' });
    await w.run();
    expect(w.result(close)).toMatchObject({ status: 'applied', message: 'promise P1 closed' });
    expect(w.result(drop)).toMatchObject({ status: 'applied', message: 'promise P1 dropped' });
    expect(w.result(unknown)).toMatchObject({ status: 'refused', code: 'unknown_promise' });
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.restarts()).toBe(0);
    expect([...calls].sort()).toEqual([
      ['done', 'P1'],
      ['drop', 'P1'],
      ['drop', 'P9'],
    ]);
    const none = world();
    const n = none.insert('promise_close', { id: 'P1' });
    await none.run();
    expect(none.result(n)).toMatchObject({ status: 'refused', code: 'not_supported' });
  });
});

describe('memory reverts from the web', () => {
  it('reverts as yuki without restarting the daemon; unknown ones and store refusals are refused with their code', async () => {
    const calls: [string, number][] = [];
    const w = world({
      memoryRevert: (id, rev) => {
        calls.push([id, rev]);
        if (id === 'M1') return { ok: true, id, rev, revisions: 3 };
        if (id === 'L1')
          return {
            ok: false,
            code: 'failed',
            message: 'the new content leaves out 1 distinct statement(s)',
            cause: 'rewrite_loses_lessons',
          };
        return { ok: false, code: 'unknown_memory', message: `no memory ${id}` };
      },
    });
    const ok = w.insert('memory_revert', { id: 'M1', rev: 2 });
    const unknown = w.insert('memory_revert', { id: 'M9', rev: 1 });
    const lesson = w.insert('memory_revert', { id: 'L1', rev: 1 });
    const bad = w.insert('memory_revert', { id: 'M1', rev: 0 });
    const bad2 = w.insert('memory_revert', { id: '../x', rev: 1 });
    await w.run();
    expect(w.result(ok)).toMatchObject({
      status: 'applied',
      code: 'ok',
      message: 'memory M1 reverted to rev 2',
    });
    expect(w.result(unknown)).toMatchObject({ status: 'refused', code: 'unknown_memory' });
    expect(w.result(lesson)).toMatchObject({
      status: 'refused',
      code: 'memory_failed',
      message: expect.stringContaining('rewrite_loses_lessons') as unknown,
    });
    expect(w.result(bad)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(bad2)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.restarts()).toBe(0);
    expect([...calls].sort()).toEqual([
      ['L1', 1],
      ['M1', 2],
      ['M9', 1],
    ]);
    const none = world();
    const n = none.insert('memory_revert', { id: 'M1', rev: 1 });
    const crashed = world({ memoryRevert: () => undefined });
    const c = crashed.insert('memory_revert', { id: 'M1', rev: 1 });
    await none.run();
    await crashed.run();
    expect(none.result(n)).toMatchObject({ status: 'refused', code: 'not_supported' });
    expect(crashed.result(c)).toMatchObject({ status: 'failed', code: 'memory_failed' });
  });
});

describe('content actions from the web', () => {
  it('runs the content command with the params; strict params, codes mapped, a note for changes', async () => {
    const clock = createFakeClock('2026-12-15T10:00:00Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const ids = createIdGenerator({ clock });
    const repo = createContentRepository(db, { clock, ids });
    const config = {
      output_guard: { ngram: true, window_days: 30, repetition_threshold: 0.8 },
      owner: { person_id: 'discord:1000000000000000001', display_name: 'Morgan' },
    };
    const calls: string[] = [];
    const w = world({
      content: (action, params) => {
        calls.push(action);
        return applyContentAction(db, config as never, clock, action, params);
      },
    });
    const made = w.insert('content_new', {
      kind: 'post',
      platforms: ['x'],
      title: 'Low tide',
      pitch: 'Why low tide is a small miracle',
    });
    await w.run();
    expect(w.result(made)).toMatchObject({ status: 'applied', code: 'ok' });
    const item = repo.list(PUBLIC)[0];
    expect(item).toMatchObject({ status: 'drafting', origin: 'owner' });
    const id = item?.id ?? '';
    const v = unwrap(
      repo.addVersion(id, { posts: [{ text: 'Low tide!' }] }, PUBLIC, createTaint(PUBLIC)),
    ).version;
    unwrap(
      repo.move(id, 'review', { actor: 'system', reason: 'checked' }, PUBLIC, createTaint(PUBLIC)),
    );
    const noNote = w.insert('content_decide', { id, decision: 'changes', note: '   ' });
    const wrongHash = w.insert('content_approve', { id, versionId: v.id, hash: 'a'.repeat(64) });
    const badHash = w.insert('content_approve', { id, versionId: v.id, hash: 'nothex' });
    const unknown = w.insert('content_decide', { id: 'NOPE', decision: 'reject' });
    const tooEarly = w.insert('content_publish', {
      id,
      approvalId: 'A1',
      platform: 'x',
      url: 'https://x.com/yuki/status/1',
    });
    await w.run();
    expect(w.result(noNote)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(wrongHash)).toMatchObject({ status: 'refused', code: 'stale' });
    expect(w.result(badHash)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(unknown)).toMatchObject({ status: 'refused', code: 'unknown_content' });
    expect(w.result(tooEarly)).toMatchObject({ status: 'refused', code: 'not_allowed' });
    const ok = w.insert('content_approve', { id, versionId: v.id, hash: v.hash });
    await w.run();
    expect(w.result(ok)).toMatchObject({ status: 'applied', code: 'ok' });
    const approval = db
      .prepare<[string], { id: string }>('SELECT id FROM content_approvals WHERE node_id = ?')
      .get(id)?.id;
    const badHost = w.insert('content_publish', {
      id,
      approvalId: approval,
      platform: 'x',
      url: 'https://www.x.com/yuki/status/1',
    });
    const pub = w.insert('content_publish', {
      id,
      approvalId: approval,
      platform: 'x',
      url: 'https://x.com/yuki/status/1',
    });
    await w.run();
    expect(w.result(badHost)).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(w.result(pub)).toMatchObject({ status: 'applied', code: 'ok' });
    const again = w.insert('content_publish', {
      id,
      approvalId: approval,
      platform: 'x',
      url: 'https://x.com/yuki/status/1',
    });
    await w.run();
    expect(w.result(again)).toMatchObject({
      status: 'applied',
      message: expect.stringContaining('already recorded'),
    });
    expect(repo.get(id, PUBLIC)?.status).toBe('published');
    // Refused before the command runs: bad params never reach it.
    expect(calls.filter((c) => c === 'approve')).toHaveLength(2);
    expect(w.restarts()).toBe(0);
  });

  it('is not supported where the content command cannot run', async () => {
    const w = world();
    const a = w.insert('content_decide', { id: 'C1', decision: 'accept' });
    await w.run();
    expect(w.result(a)).toMatchObject({ status: 'refused', code: 'not_supported' });
  });
});
