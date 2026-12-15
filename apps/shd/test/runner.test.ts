import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNullLogger, createSystemClock } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { ALLOWED_ENV, createRunner, type RunnerLimits } from '../src/index.js';

/** Real processes, short real timeouts (the runner's job is to kill them). */
function setup(limits: Partial<RunnerLimits> = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'ws-'));
  mkdirSync(join(ws, 'notes'));
  mkdirSync(join(ws, 'tools'));
  const runner = createRunner({
    workspaceDir: ws,
    homeDir: mkdtempSync(join(tmpdir(), 'home-')),
    user: 'yuki-sh',
    timezone: 'Europe/Budapest',
    limits: {
      maxOutputBytes: 100_000,
      maxTimeoutMs: 10_000,
      cpuSeconds: 30,
      memoryMb: 1024,
      ...limits,
    },
    clock: createSystemClock(),
    logger: createNullLogger(),
  });
  let n = 0;
  const run = (
    command: string,
    extra: { cwd?: string; timeout_ms?: number; stdin?: string } = {},
  ) =>
    runner.run({ id: `c${String(++n)}`, command, timeout_ms: extra.timeout_ms ?? 5_000, ...extra });
  return { ws, run };
}

describe('shell runner', () => {
  it('the child environment contains only the allowed variables', async () => {
    process.env.YUKI_TEST_SECRET = 'sk-or-v1-should-never-leak';
    const { run } = setup();
    const r = await run('env');
    delete process.env.YUKI_TEST_SECRET;
    expect(r.exit_code).toBe(0);
    const keys = r.stdout
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => l.slice(0, l.indexOf('=')));
    // PWD, SHLVL and _ are set by bash itself for every child.
    const bashOwn = ['PWD', 'SHLVL', '_', 'OLDPWD'];
    for (const k of keys) expect([...ALLOWED_ENV, ...bashOwn], k).toContain(k);
    for (const k of ALLOWED_ENV) expect(keys).toContain(k);
    expect(r.stdout).not.toContain('should-never-leak');
  });

  it('a command over its timeout is killed with its whole group and reported as truncated', async () => {
    const { run } = setup();
    const r = await run('sleep 30 & echo started; sleep 30', { timeout_ms: 400 });
    expect(r).toMatchObject({ exit_code: -1, truncated: true, timed_out: true });
    expect(r.stdout).toContain('started');
    expect(r.duration_ms).toBeLessThan(5_000);
  });

  it('output over the limit is cut, the command killed and reported as truncated', async () => {
    const { run } = setup({ maxOutputBytes: 1_000 });
    const r = await run('yes yuki', { timeout_ms: 5_000 });
    expect(r.truncated).toBe(true);
    expect(r.timed_out).toBe(false);
    expect(r.stdout.length + r.stderr.length).toBeLessThanOrEqual(1_000);
    expect(r.duration_ms).toBeLessThan(5_000);
  });

  it('a cwd outside the workspace is rejected, also through a symlink', async () => {
    const { ws, run } = setup();
    symlinkSync('/etc', join(ws, 'escape'));
    for (const cwd of ['..', '/etc', 'escape', 'notes/../../', 'missing']) {
      const r = await run('pwd', { cwd });
      expect(r.error?.code, cwd).toBe('cwd_outside_workspace');
      expect(r.exit_code).toBe(-1);
    }
    const ok = await run('pwd', { cwd: 'tools' });
    expect(ok.exit_code).toBe(0);
    expect(ok.stdout.trim().endsWith('/tools')).toBe(true);
  });

  it('passes stdin, keeps exit codes and stderr', async () => {
    const { run } = setup();
    const r = await run('cat; echo oops >&2; exit 3', { stdin: '{"song":"x"}' });
    expect(r).toMatchObject({
      exit_code: 3,
      stdout: '{"song":"x"}',
      stderr: 'oops\n',
      truncated: false,
    });
  });

  it('reports workspace files changed outside notes/', async () => {
    const { ws, run } = setup();
    writeFileSync(join(ws, 'tools', 'old.txt'), 'x');
    const r = await run('echo a > notes/n.md; echo b > tools/new.py; rm tools/old.txt');
    expect(r.changed).toEqual(['tools/new.py', 'tools/old.txt']);
  });
});
