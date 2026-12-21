import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, unwrap } from '@yuki/kernel';
import { createJobRepository, migrate, openDatabase, PUBLIC } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  createUserToolCatalog,
  scanUserTools,
  type ShellClient,
  type ShellResponse,
} from '../src/index.js';
import { TAYLOR, setup, MORGAN } from './helpers.js';

const SCHEMA = { type: 'object', properties: { song: { type: 'string' } }, required: ['song'] };

function workspace(): string {
  const ws = mkdtempSync(join(tmpdir(), 'ws-'));
  mkdirSync(join(ws, 'tools'));
  return ws;
}

function addTool(
  ws: string,
  dir: string,
  manifest: unknown,
  entry: { name?: string; text?: string } = {},
): void {
  mkdirSync(join(ws, 'tools', dir), { recursive: true });
  writeFileSync(
    join(ws, 'tools', dir, 'manifest.json'),
    typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
  );
  if (entry.name !== undefined)
    writeFileSync(join(ws, 'tools', dir, entry.name), entry.text ?? 'print("hi")\n');
}

const good = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: 'look up lyrics',
  entry: 'run.py',
  args_schema: SCHEMA,
  timeout_ms: 10_000,
  ...extra,
});

const LIMITS = { maxTimeoutMs: 60_000, builtinNames: ['web_search', 'shell'] };

describe('user tool manifests', () => {
  it('accepts a valid tool', () => {
    const ws = workspace();
    addTool(ws, 'lyrics_lookup', good('lyrics_lookup'), { name: 'run.py', text: 'a\nb\nc\n' });
    const r = scanUserTools(ws, LIMITS);
    expect(r.rejected).toEqual([]);
    expect(r.tools).toMatchObject([
      {
        name: 'lyrics_lookup',
        entry: 'run.py',
        dir: 'tools/lyrics_lookup',
        timeoutMs: 10_000,
        lines: 4,
      },
    ]);
  });

  it('rejects invalid manifests with their reasons', () => {
    const ws = workspace();
    addTool(ws, 'Bad-Name', good('Bad-Name'), { name: 'run.py' });
    addTool(ws, 'other_dir', good('mismatch'), { name: 'run.py' });
    addTool(ws, 'web_search', good('web_search'), { name: 'run.py' });
    addTool(ws, 'not_object', good('not_object', { args_schema: { type: 'string' } }), {
      name: 'run.py',
    });
    addTool(
      ws,
      'broken_schema',
      good('broken_schema', {
        args_schema: { type: 'object', properties: { a: { type: 'nope' } } },
      }),
      { name: 'run.py' },
    );
    addTool(ws, 'no_entry', good('no_entry'));
    addTool(ws, 'escape_dots', good('escape_dots', { entry: '../x.py' }));
    addTool(ws, 'escape_link', good('escape_link', { entry: 'link.py' }));
    symlinkSync('/etc/hosts', join(ws, 'tools', 'escape_link', 'link.py'));
    addTool(ws, 'slow_tool', good('slow_tool', { timeout_ms: 999_999 }), { name: 'run.py' });
    addTool(ws, 'big_entry', good('big_entry'), { name: 'run.py', text: 'x'.repeat(300_000) });
    addTool(ws, 'bad_json', '{ not json', { name: 'run.py' });
    addTool(ws, 'extra_key', good('extra_key', { command: 'rm -rf /' }), { name: 'run.py' });
    mkdirSync(join(ws, 'tools', 'no_manifest'));
    const r = scanUserTools(ws, LIMITS);
    expect(r.tools).toEqual([]);
    const reasons = Object.fromEntries(r.rejected.map((x) => [x.dir, x.reasons.join(' | ')]));
    expect(reasons['tools/Bad-Name']).toContain('name must match');
    expect(reasons['tools/other_dir']).toContain('name must equal its directory');
    expect(reasons['tools/web_search']).toContain('clashes with the built-in tool');
    expect(reasons['tools/not_object']).toContain('must describe an object');
    expect(reasons['tools/broken_schema']).toContain('not a usable JSON Schema');
    expect(reasons['tools/no_entry']).toContain('does not exist');
    expect(reasons['tools/escape_dots']).toContain('inside the tool directory');
    expect(reasons['tools/escape_link']).toContain('inside the tool directory');
    expect(reasons['tools/slow_tool']).toContain('timeout_ms must be at most');
    expect(reasons['tools/big_entry']).toContain('larger than');
    expect(reasons['tools/bad_json']).toContain('not valid JSON');
    expect(reasons['tools/extra_key']).toBeDefined();
    expect(reasons['tools/no_manifest']).toContain('manifest.json is missing');
  });
});

function catalogFor(ws: string, notices: { type: string }[]) {
  const clock = createFakeClock();
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const jobs = createJobRepository(db, { clock });
  const make = () =>
    createUserToolCatalog({
      workspaceDir: ws,
      limits: { maxTimeoutMs: 60_000 },
      builtinNames: () => ['shell'],
      jobs,
      notify: (n) => notices.push(n),
    });
  return { make };
}

describe('user tool catalog', () => {
  it('announces created, updated (with the line delta), removed and refused tools once; restarts are quiet', () => {
    const ws = workspace();
    const notices: ({ type: string } & Record<string, unknown>)[] = [];
    const { make } = catalogFor(ws, notices);
    const cat = make();
    cat.reload();
    expect(cat.list()).toEqual([]);
    addTool(ws, 'lyrics_lookup', good('lyrics_lookup'), { name: 'run.py', text: 'a\n' });
    addTool(ws, 'bad_one', good('bad_one', { args_schema: { type: 'string' } }), {
      name: 'run.py',
    });
    cat.reload();
    expect(cat.get('lyrics_lookup')?.name).toBe('lyrics_lookup');
    expect(notices).toEqual([
      { type: 'user_tool_created', tool: 'lyrics_lookup', lines: 2 },
      { type: 'user_tool_rejected', kind: 'bad_one', count: 1 },
    ]);
    notices.length = 0;
    make().reload(); // a restart: nothing changed, only the refusal is repeated
    expect(notices.map((n) => n.type)).toEqual(['user_tool_rejected']);
    notices.length = 0;
    writeFileSync(join(ws, 'tools', 'lyrics_lookup', 'run.py'), 'a\nb\nc\n');
    cat.reload();
    expect(notices[0]).toEqual({
      type: 'user_tool_updated',
      tool: 'lyrics_lookup',
      lines: 4,
      delta: 2,
    });
  });
});

function fakeShell(answer: Partial<ShellResponse> = {}) {
  const calls: Parameters<ShellClient['run']>[0][] = [];
  const shell: ShellClient = {
    run(input) {
      calls.push(input);
      return Promise.resolve({
        ok: true as const,
        value: {
          id: 'x',
          exit_code: 0,
          stdout: 'out',
          stderr: '',
          truncated: false,
          timed_out: false,
          duration_ms: 5,
          changed: [],
          ...answer,
        },
      });
    },
  };
  return { shell, calls };
}

describe('shell and user tools as agent tools', () => {
  it("shell runs only in the owner's own DM, never in the slow loop, a channel or for others; output is wrapped as data", async () => {
    const { shell, calls } = fakeShell({ stdout: 'hello', changed: ['tools/x.py'] });
    const s = setup({ shell });
    const owner = await s.call('shell', { command: 'echo hello', cwd: 'tools' }, s.dmCtx(MORGAN));
    expect(owner.ok).toBe(true);
    expect(owner.content).toContain('<data source="tool" kind="shell" exit="0">');
    expect(owner.content).toContain('hello');
    expect(calls[0]).toMatchObject({ command: 'echo hello', cwd: 'tools' });
    expect(s.notices).toContainEqual({ type: 'shell_modified', runId: 'run-test', count: 1 });
    const other = await s.call('shell', { command: 'cat /etc/passwd' }, s.dmCtx(TAYLOR));
    expect(JSON.parse(other.content).error.code).toBe('not_allowed');
    // Never in the slow loop (it reads web pages on its own), not even in the owner's compartment.
    const slow = await s.call('shell', { command: 'ls' }, s.ctx(PUBLIC, { runKind: 'slow' }));
    expect(JSON.parse(slow.content).error.code).toBe('not_allowed');
    const slowOwner = await s.call(
      'shell',
      { command: 'ls' },
      s.dmCtx(MORGAN, { runKind: 'slow' }),
    );
    expect(JSON.parse(slowOwner.content).error.code).toBe('not_allowed');
    // Never in a channel, even when the owner asks there: the output would be public.
    const channel = await s.call('shell', { command: 'ls' }, s.ctx(PUBLIC, { turnAuthor: MORGAN }));
    expect(JSON.parse(channel.content).error.code).toBe('not_allowed');
    expect(calls).toHaveLength(1);
  });

  it('valid user tools become callable after tools_reload; arguments are checked against their schema', async () => {
    const ws = workspace();
    const notices: { type: string }[] = [];
    const { make } = catalogFor(ws, notices);
    const userTools = make();
    userTools.reload();
    const { shell, calls } = fakeShell({ stdout: '{"lyrics":"..."}' });
    const s = setup({ shell, userTools });
    const describeRun = () =>
      s.registry.definitions('chat').find((d) => d.name === 'run_user_tool')?.description ?? '';
    expect(describeRun()).toContain('None yet');
    addTool(ws, 'lyrics_lookup', good('lyrics_lookup'), { name: 'run.py' });
    const reload = await s.call('tools_reload', {}, s.dmCtx(MORGAN));
    expect(reload.content).toContain('available: lyrics_lookup');
    expect(describeRun()).toContain('lyrics_lookup (look up lyrics');
    const bad = await s.call(
      'run_user_tool',
      { name: 'lyrics_lookup', args: { song: 3 } },
      s.dmCtx(MORGAN),
    );
    expect(JSON.parse(bad.content).error.code).toBe('invalid_arguments');
    // Someone else's DM, a channel or the slow loop: her tools run only in the owner's own DM.
    const others = await s.call(
      'run_user_tool',
      { name: 'lyrics_lookup', args: { song: 'x' } },
      s.dmCtx(TAYLOR),
    );
    expect(JSON.parse(others.content).error.code).toBe('not_allowed');
    const slowRun = await s.call(
      'run_user_tool',
      { name: 'lyrics_lookup', args: { song: 'x' } },
      s.ctx(PUBLIC, { runKind: 'slow' }),
    );
    expect(JSON.parse(slowRun.content).error.code).toBe('not_allowed');
    const reloadOther = await s.call('tools_reload', {}, s.dmCtx(TAYLOR));
    expect(JSON.parse(reloadOther.content).error.code).toBe('not_allowed');
    const okRun = await s.call(
      'run_user_tool',
      { name: 'lyrics_lookup', args: { song: 'Hollywood Undead - Bullet' } },
      s.dmCtx(MORGAN),
    );
    expect(okRun.content).toContain('<data source="tool" kind="user_tool" name="lyrics_lookup">');
    expect(calls).toEqual([
      {
        command: "exec python3 './run.py'",
        cwd: 'tools/lyrics_lookup',
        timeoutMs: 10_000,
        stdin: '{"song":"Hollywood Undead - Bullet"}',
      },
    ]);
    const unknown = await s.call('run_user_tool', { name: 'nope', args: {} }, s.dmCtx(MORGAN));
    expect(JSON.parse(unknown.content).error.code).toBe('unknown_user_tool');
  });

  it('without a shell runner there are no shell tools', () => {
    const s = setup();
    const names = s.registry.definitions('chat').map((d) => d.name);
    expect(names).not.toContain('shell');
    expect(names).not.toContain('run_user_tool');
  });
});
