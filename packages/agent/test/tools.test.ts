import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@yuki/kernel';
import { PUBLIC, createTaint, privateTo } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { NOTES_LIST_MAX } from '../src/index.js';
import { TAYLOR, PISTA, MORGAN, setup } from './helpers.js';

describe('remember', () => {
  it('writes with the run taint regardless of arguments', async () => {
    const s = setup();
    const r = await s.call(
      'remember',
      { kind: 'note', content: 'he likes trains', visibility: 'public' },
      s.dmCtx(),
    );
    expect(r.ok).toBe(true);
    expect(s.memories.list(PUBLIC)).toEqual([]);
    expect(s.memories.list(privateTo(MORGAN.id)).map((m) => m.visibility)).toEqual([
      privateTo(MORGAN.id),
    ]);
  });

  it('can only make a public run stricter', async () => {
    const s = setup();
    await s.call(
      'remember',
      { kind: 'person_fact', person: 'Morgan', content: 'secret-ish', visibility: 'private' },
      s.ctx(PUBLIC, { turnAuthor: MORGAN }),
    );
    expect(s.memories.list(PUBLIC)).toEqual([]);
    expect(s.memories.list(privateTo(MORGAN.id))).toHaveLength(1);
  });

  it('a run tainted by private reads writes private memories', async () => {
    const s = setup();
    s.memories.write(
      { kind: 'person_fact', personId: MORGAN.id, content: 'gold reserve deadline friday' },
      createTaint(privateTo(MORGAN.id)),
    );
    const c = s.dmCtx();
    await s.call('memory_search', { query: 'gold reserve' }, c);
    await s.call('remember', { kind: 'note', content: 'thought about deadlines' }, c);
    expect(s.memories.list(PUBLIC, { kinds: ['note'] })).toEqual([]);
  });
});

describe('web_search in a private background run', () => {
  it('refuses a query the check finds personal, and lets general ones through', async () => {
    const searched: string[] = [];
    const s = setup({
      queryCheck: (q) => Promise.resolve(!q.includes('Morgan')),
      search: {
        search: (q) => {
          searched.push(q);
          return Promise.resolve(ok([]));
        },
      },
    });
    const slowPrivate = s.ctx(privateTo(MORGAN.id), { runKind: 'slow' });
    const refused = await s.call(
      'web_search',
      { query: 'Morgan exam results Budapest' },
      slowPrivate,
    );
    expect(refused.content).toContain('personal_query');
    await s.call('web_search', { query: 'how do schools grade without numbers' }, slowPrivate);
    // A chat run or a public background run is not checked.
    await s.call('web_search', { query: 'Morgan band' }, s.dmCtx());
    await s.call('web_search', { query: 'Morgan band' }, s.ctx(PUBLIC, { runKind: 'slow' }));
    expect(searched).toEqual([
      'how do schools grade without numbers',
      'Morgan band',
      'Morgan band',
    ]);
  });
});

describe('promises, today, journal, memory_update', () => {
  it('records and closes promises for the speaker', async () => {
    const s = setup();
    const added = await s.call('promise_add', { what: 'read the lyrics' }, s.dmCtx());
    const id = /\((\w+)\)/.exec(added.content)?.[1] ?? '';
    const p = s.memories.get(id, privateTo(MORGAN.id));
    expect(p).toMatchObject({ kind: 'promise', personId: MORGAN.id, status: 'open' });
    await s.call('promise_done', { id }, s.dmCtx());
    expect(s.memories.get(id, privateTo(MORGAN.id))?.status).toBe('done');
  });

  it('the same promise twice stays one; a different one is recorded', async () => {
    const s = setup();
    const first = await s.call(
      'promise_add',
      { what: 'research and choose a username for the X account' },
      s.dmCtx(),
    );
    const again = await s.call(
      'promise_add',
      { what: 'Research and choose a username for the X account.' },
      s.dmCtx(),
    );
    const id = /\((\w+)\)/.exec(first.content)?.[1] ?? '';
    expect(again.content).toContain(`Already promised to Morgan (${id})`);
    const other = await s.call('promise_add', { what: 'read the lyrics tonight' }, s.dmCtx());
    expect(other.content).toContain('recorded');
    const open = s.memories.list(privateTo(MORGAN.id), { kinds: ['promise'], statuses: ['open'] });
    expect(open).toHaveLength(2);
  });

  it('promise_done takes the id with its brackets and names the open ids when it is wrong', async () => {
    const s = setup();
    const added = await s.call('promise_add', { what: 'read the lyrics' }, s.dmCtx());
    const id = /\((\w+)\)/.exec(added.content)?.[1] ?? '';
    const wrong = await s.call('promise_done', { id: 'promise_1' }, s.dmCtx());
    expect(wrong.content).toContain('no promise promise_1');
    expect(wrong.content).toContain(`Open promises you can change here: ${id} (read the lyrics)`);
    // A public run cannot see a private promise, nor learn its id from the error.
    const pub = await s.call('promise_done', { id }, s.ctx(PUBLIC));
    expect(pub.content).toContain('There are no open promises you can change here.');
    expect(pub.content).not.toContain('lyrics');
    await s.call('promise_done', { id: `[${id}]` }, s.dmCtx());
    expect(s.memories.get(id, privateTo(MORGAN.id))?.status).toBe('done');
  });

  it('promise_update marks a promise waiting, gives it a due time, keeps or drops it', async () => {
    const s = setup();
    const added = await s.call(
      'promise_add',
      { what: 'send the photos', waiting_on_other: true },
      s.dmCtx(),
    );
    const id = /\((\w+)\)/.exec(added.content)?.[1] ?? '';
    expect(s.promiseStates.get([id]).get(id)).toMatchObject({ waitingOnOther: true, dueAt: null });
    s.clock.advance(3_600_000);
    const open = await s.call(
      'promise_update',
      { id, status: 'open', due: '2026-12-12T18:00:00+01:00' },
      s.dmCtx(),
    );
    expect(open.content).toContain('open: you can act on it');
    expect(s.promiseStates.get([id]).get(id)).toMatchObject({
      waitingOnOther: false,
      dueAt: '2026-12-12T17:00:00.000Z',
      progressAt: '2026-12-11T10:00:00.000Z',
    });
    // A public run cannot change a private promise.
    const pub = await s.call('promise_update', { id, status: 'dropped' }, s.ctx(PUBLIC));
    expect(pub.content).toContain(`no promise ${id}`);
    await s.call('promise_update', { id, status: 'dropped' }, s.dmCtx());
    expect(s.memories.get(id, privateTo(MORGAN.id))?.status).toBe('archived');
    const again = await s.call('promise_update', { id }, s.dmCtx());
    expect(again.content).toContain('is archived, not open');
  });

  it("prefixes today's lines with the local time", async () => {
    const s = setup();
    await s.call('today_log', { line: 'read about comets' }, s.ctx(PUBLIC));
    expect(s.memories.list(PUBLIC, { kinds: ['today'] })[0]?.content).toBe(
      '10:00 read about comets',
    );
  });

  it('memory_update cannot touch entries the audience cannot see', async () => {
    const s = setup();
    const w = s.memories.write(
      { kind: 'thread', content: 'z only' },
      createTaint(privateTo(MORGAN.id)),
    );
    if (!w.ok) throw new Error('x');
    const r = await s.call('memory_update', { id: w.value.id, status: 'done' }, s.dmCtx(TAYLOR));
    expect(JSON.parse(r.content).error.code).toBe('memory_not_found');
  });
});

describe('forget', () => {
  function seeded() {
    const s = setup();
    const mine = s.memories.write(
      { kind: 'person_fact', personId: TAYLOR.id, content: 'Taylor has a cat called Mogyoró' },
      createTaint(privateTo(TAYLOR.id)),
    );
    const owners = s.memories.write(
      { kind: 'person_fact', personId: MORGAN.id, content: 'Morgan also wants a cat' },
      createTaint(privateTo(MORGAN.id)),
    );
    if (!mine.ok || !owners.ok) throw new Error('seed');
    return { s, mine: mine.value.id, owners: owners.value.id };
  }

  it('a person can make Yuki forget only entries about themselves', async () => {
    const { s, mine, owners } = seeded();
    const r = await s.call('forget', { query: 'cat', reason: 'asked' }, s.dmCtx(TAYLOR));
    expect(r.ok).toBe(true);
    expect(r.content).toContain(mine);
    expect(r.content).not.toContain(owners);
    expect(s.memories.get(mine, privateTo(TAYLOR.id))).toBeUndefined();
    expect(s.memories.get(owners, privateTo(MORGAN.id))).toBeDefined();
    const n = s.notices.find((x) => x.type === 'forgotten');
    expect(n).toMatchObject({ requester: TAYLOR.id, ids: [mine], kinds: ['person_fact'] });
    expect(JSON.stringify(n)).not.toContain('Mogyoró');
  });

  it('the owner can make Yuki forget anything', async () => {
    const { s, mine, owners } = seeded();
    await s.call('forget', { ids: [mine, owners], reason: 'cleanup' }, s.dmCtx());
    expect(s.memories.get(mine, privateTo(TAYLOR.id))).toBeUndefined();
    expect(s.memories.get(owners, privateTo(MORGAN.id))).toBeUndefined();
  });

  it('in a channel the owner forgets like anyone else: only entries about themselves', async () => {
    const { s, mine, owners } = seeded();
    await s.call(
      'forget',
      { ids: [mine, owners], reason: 'someone in the room asked' },
      s.ctx(PUBLIC, { turnAuthor: MORGAN }),
    );
    expect(s.memories.get(mine, privateTo(TAYLOR.id))).toBeDefined();
    expect(s.memories.get(owners, privateTo(MORGAN.id))).toBeUndefined();
  });

  it('reaches her mind: nodes about the person go with their links, events and derived text (canary)', async () => {
    const s = setup();
    const SECRET = 'Zq7taylorsecret';
    const x = (sql: string, ...a: unknown[]) => s.db.prepare(sql).run(...a);
    const tay = JSON.stringify(privateTo(TAYLOR.id));
    const own = JSON.stringify(privateTo(MORGAN.id));
    const at = '2026-12-11T08:00:00.000Z';
    const node = (id: string, type: string, title: string, body: string, vis: string) =>
      x(
        `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
           person_id, run_id, created_at, updated_at, last_touched_at, phase)
         VALUES (?, ?, ?, ?, 'current', NULL, '{}', ?, 'conversation', NULL, NULL, ?, ?, ?, 'active')`,
        id,
        type,
        title,
        body,
        vis,
        at,
        at,
        at,
      );
    node('EP9', 'episode', 'Taylor talked about the new job', `she said ${SECRET} at work`, tay);
    x("INSERT INTO mind_node_people VALUES ('EP9', ?, 'about', ?)", TAYLOR.id, at);
    node('D9', 'deliverable', 'job tips for Taylor', `tips: ${SECRET}`, tay);
    x("INSERT INTO mind_node_people VALUES ('D9', ?, 'audience', ?)", TAYLOR.id, at);
    x(
      "INSERT INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at) VALUES ('e9', 'D9', 'EP9', 'derived_from', 0, ?, ?, ?)",
      tay,
      at,
      at,
    );
    x(
      "INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, visibility_json) VALUES (?, 0, 'EP9', 'created', ?, ?)",
      at,
      JSON.stringify({ title: SECRET }),
      tay,
    );
    x(
      "INSERT INTO mind_refs (node_id, ref_type, ref_id, created_at) VALUES ('EP9', 'message', 'M1', ?)",
      at,
    );
    x(
      "INSERT INTO thoughts (id, ts, ts_ms, text, node_ids_json, visibility_json) VALUES ('T9', ?, 0, ?, ?, ?)",
      at,
      `thinking about ${SECRET}`,
      JSON.stringify(['EP9']),
      tay,
    );
    x(
      "INSERT INTO mind_steps (ts, ts_ms, stimulus_key, stimulus_kind, thought, working_set_json, visibility_json) VALUES (?, 0, 'k', 'wake', ?, ?, ?)",
      at,
      `maybe send ${SECRET}`,
      JSON.stringify({ items: [{ id: 'D9', score: 1 }] }),
      tay,
    );
    node('OWN9', 'note', 'Morgan wants a new job too', 'the owner note stays', own);

    const r = await s.call('forget', { query: 'job', reason: 'asked' }, s.dmCtx(TAYLOR));
    expect(r.ok).toBe(true);
    expect(r.content).toContain('EP9');
    expect(r.content).toContain('D9');
    expect(r.content).not.toContain('OWN9');
    const dump = s.db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all()
      .map((t) => JSON.stringify(s.db.prepare(`SELECT * FROM "${t.name}"`).all()))
      .join('\n');
    expect(dump).not.toContain(SECRET);
    expect(dump).toContain('the owner note stays');
    for (const t of ['mind_edges', 'mind_events', 'mind_refs', 'mind_node_people'])
      expect(
        s.db
          .prepare(
            `SELECT count(*) AS n FROM ${t} WHERE ${t === 'mind_edges' ? 'from_id' : 'node_id'} IN ('EP9','D9')`,
          )
          .get(),
      ).toEqual({ n: 0 });
  });

  it('needs a human author and is not offered to slow-loop runs', async () => {
    const { s, mine } = seeded();
    const r = await s.call('forget', { ids: [mine], reason: 'x' }, s.ctx(PUBLIC));
    expect(r.ok).toBe(false);
    expect(s.registry.definitions('slow').map((d) => d.name)).not.toContain('forget');
  });
});

describe('send_message', () => {
  it('never sends directly: it publishes a proactive_request', async () => {
    const s = setup();
    const r = await s.call(
      'send_message',
      { person: 'Morgan', text: 'found a cool JWST paper' },
      s.ctx(PUBLIC, { runKind: 'slow' }),
    );
    await s.bus.drain();
    expect(r.ok).toBe(true);
    expect(s.published).toHaveLength(1);
    expect(s.published[0]).toMatchObject({
      kind: 'proactive_request',
      source: 'internal',
      visibility: privateTo(MORGAN.id),
      meta: { person: MORGAN.id, origin: 'self', reason: 'found a cool JWST paper' },
    });
  });

  it("refuses to carry one person's private run to another person", async () => {
    const s = setup();
    const r = await s.call(
      'send_message',
      { person: 'Taylor', text: 'Morgan told me…' },
      s.dmCtx(MORGAN),
    );
    expect(JSON.parse(r.content).error.code).toBe('visibility');
    expect(s.published).toHaveLength(0);
  });
});

describe('outreach: disabled', () => {
  it('send_message refuses people who do not want self-initiated messages', async () => {
    const s = setup();
    const r = await s.call(
      'send_message',
      { person: 'Pista', text: 'hi' },
      s.ctx(PUBLIC, { runKind: 'slow' }),
    );
    expect(JSON.parse(r.content).error.code).toBe('outreach_disabled');
    expect(s.published).toHaveLength(0);
  });

  it('self reminders are refused, requested ones are allowed', async () => {
    const s = setup();
    const self = await s.call(
      'schedule_once',
      { at: '2026-12-11T12:00:00+01:00', note: 'x', requested: false },
      s.dmCtx(PISTA),
    );
    expect(JSON.parse(self.content).error.code).toBe('outreach_disabled');
    const req = await s.call(
      'schedule_once',
      { at: '2026-12-11T12:00:00+01:00', note: 'x', requested: true },
      s.dmCtx(PISTA),
    );
    expect(req.ok).toBe(true);
  });

  it('the owner is enabled by default', async () => {
    const s = setup();
    const r = await s.call(
      'send_message',
      { person: 'Morgan', text: 'hi' },
      s.ctx(PUBLIC, { runKind: 'slow' }),
    );
    expect(r.ok).toBe(true);
  });
});

describe('notes (path confinement)', () => {
  it('reads and writes inside the notes folder', async () => {
    const s = setup();
    await s.call(
      'notes_write',
      { path: 'topics/space.md', text: '# Space\n', mode: 'overwrite' },
      s.ctx(PUBLIC),
    );
    await s.call(
      'notes_write',
      { path: 'topics/space.md', text: 'comets', mode: 'append' },
      s.ctx(PUBLIC),
    );
    expect(readFileSync(join(s.notesDir, 'topics/space.md'), 'utf8')).toBe('# Space\ncomets');
    const r = await s.call('notes_read', { path: 'topics/space.md' }, s.ctx(PUBLIC));
    expect(r.content).toContain('comets');
  });

  it.each(['../escape.md', '/etc/passwd', 'a/../../b.md'])('refuses %s', async (path) => {
    const s = setup();
    const r = await s.call('notes_read', { path }, s.ctx(PUBLIC));
    expect(JSON.parse(r.content).error.code).toBe('bad_path');
  });

  it('refuses symlinks that lead outside', async () => {
    const s = setup();
    mkdirSync(s.notesDir, { recursive: true });
    const outside = join(s.notesDir, '..', 'secret.txt');
    writeFileSync(outside, 'secret');
    symlinkSync(join(s.notesDir, '..'), join(s.notesDir, 'link'));
    const r = await s.call('notes_read', { path: 'link/secret.txt' }, s.ctx(PUBLIC));
    expect(JSON.parse(r.content).error.code).toBe('bad_path');
  });

  it('lists notes and folders, sorted and relative, optionally one folder', async () => {
    const s = setup();
    mkdirSync(join(s.notesDir, 'topics', 'deep'), { recursive: true });
    writeFileSync(join(s.notesDir, 'topics', 'space.md'), 'x');
    writeFileSync(join(s.notesDir, 'topics', 'deep', 'b.md'), 'x');
    writeFileSync(join(s.notesDir, 'a.md'), 'x');
    const all = await s.call('notes_list', {}, s.ctx(PUBLIC));
    expect(all.ok).toBe(true);
    expect(all.content).toContain('a.md\ntopics/\ntopics/deep/\ntopics/deep/b.md\ntopics/space.md');
    const one = await s.call('notes_list', { path: 'topics/deep/' }, s.ctx(PUBLIC));
    expect(one.content).toContain('topics/deep/b.md');
    expect(one.content).not.toContain('a.md\n');
    expect(one.content).not.toContain('space.md');
    const file = await s.call('notes_list', { path: 'a.md' }, s.ctx(PUBLIC));
    expect(JSON.parse(file.content).error.code).toBe('not_a_folder');
    const bad = await s.call('notes_list', { path: '../' }, s.ctx(PUBLIC));
    expect(JSON.parse(bad.content).error.code).toBe('bad_path');
  });

  it('caps a long listing and leaves out symlinks', async () => {
    const s = setup();
    mkdirSync(s.notesDir, { recursive: true });
    for (let i = 0; i < NOTES_LIST_MAX + 5; i++)
      writeFileSync(join(s.notesDir, `n${String(i).padStart(4, '0')}.md`), 'x');
    symlinkSync(join(s.notesDir, '..'), join(s.notesDir, 'zlink'));
    const r = await s.call('notes_list', {}, s.ctx(PUBLIC));
    expect(r.content).toContain('… and 5 more');
    expect(r.content).not.toContain('zlink');
  });

  it('notes_read on a folder answers is_directory with what is in it', async () => {
    const s = setup();
    mkdirSync(join(s.notesDir, 'topics'), { recursive: true });
    writeFileSync(join(s.notesDir, 'topics', 'space.md'), 'x');
    const r = await s.call('notes_read', { path: 'topics' }, s.ctx(PUBLIC));
    expect(r.ok).toBe(false);
    expect(JSON.parse(r.content).error).toMatchObject({
      code: 'is_directory',
      details: { entries: ['topics/space.md'], more: 0 },
    });
  });

  it('refuses writes from private runs', async () => {
    const s = setup();
    const r = await s.call(
      'notes_write',
      { path: 'x.md', text: 'private stuff', mode: 'overwrite' },
      s.dmCtx(),
    );
    expect(JSON.parse(r.content).error.code).toBe('private_run');
  });
});

describe('misc', () => {
  it('time_now gives the local time', async () => {
    const s = setup();
    const r = await s.call('time_now', {}, s.ctx(PUBLIC));
    expect(r.content).toBe('Friday 2026-12-11T10:00:00.000+01:00 (Europe/Budapest)');
  });

  it('my_appearance reads persona/appearance.md on each call, in every run kind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yuki-persona-'));
    const s = setup({ personaDir: dir });
    const none = await s.call('my_appearance', {}, s.ctx(PUBLIC));
    expect(none.ok).toBe(false);
    expect(none.content).toMatch(/no appearance notes/);
    writeFileSync(
      join(dir, 'appearance.md'),
      '<!-- for the stage too -->\r\n# Appearance\r\n\nShort silver hair.  \n',
    );
    const r = await s.call('my_appearance', {}, s.ctx(PUBLIC));
    expect(r.ok).toBe(true);
    expect(r.content).toBe('# Appearance\n\nShort silver hair.');
    // An edit is seen on the next call, without a restart.
    writeFileSync(join(dir, 'appearance.md'), 'Long silver hair.');
    expect((await s.call('my_appearance', {}, s.ctx(PUBLIC))).content).toBe('Long silver hair.');
    for (const kind of ['chat', 'proactive', 'slow'] as const)
      expect(s.registry.definitions(kind).map((d) => d.name)).toContain('my_appearance');
    rmSync(dir, { recursive: true, force: true });
  });

  it('propose_change only stores exact edits for review and notifies; nothing is applied', async () => {
    const s = setup();
    const edits = [{ find: 'I never reveal', replace: 'I never, ever reveal' }];
    const r = await s.call(
      'propose_change',
      { target: 'rules', edits, reason: 'stronger wording' },
      s.ctx(PUBLIC),
    );
    expect(r.ok).toBe(true);
    expect(r.content).toMatch(/changes nothing until the owner/);
    expect(s.notices).toContainEqual(
      expect.objectContaining({ type: 'proposal', target: 'rules' }),
    );
    const row = s.db
      .prepare<[], { target: string; diff: string; status: string }>(
        'SELECT target, diff, status FROM proposals',
      )
      .get();
    expect(row).toEqual({ target: 'rules', diff: JSON.stringify({ edits }), status: 'open' });
    const old = await s.call(
      'propose_change',
      { target: 'rules', diff: '+ be kind', reason: 'nicer' },
      s.ctx(PUBLIC),
    );
    expect(old.ok).toBe(false);
  });
});

describe('samePromise', () => {
  it('matches the same promise in other words, not a different one', async () => {
    const { samePromise } = await import('../src/tools/memory-tools.js');
    expect(
      samePromise(
        'research and choose a username for the X account',
        'choose and research a username for my X account',
      ),
    ).toBe(true);
    expect(samePromise('read the lyrics', 'read the lyrics tonight please')).toBe(false);
    expect(samePromise('send the photos', 'show the finished 3D model')).toBe(false);
  });
});
