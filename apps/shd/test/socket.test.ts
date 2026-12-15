import { mkdirSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShellClient } from '@yuki/agent';
import { createNullLogger, createSystemClock } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { createRunner, serveShell } from '../src/index.js';

describe('shell runner over its socket', () => {
  it('the daemon client runs a command end to end; refusals come back as errors; the socket is 0660', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-'));
    mkdirSync(join(ws, 'tools'));
    const clock = createSystemClock();
    const runner = createRunner({
      workspaceDir: ws,
      homeDir: tmpdir(),
      user: 'yuki-sh',
      timezone: 'UTC',
      limits: { maxOutputBytes: 10_000, maxTimeoutMs: 5_000, cpuSeconds: 10, memoryMb: 512 },
      clock,
      logger: createNullLogger(),
    });
    const socketPath = join(mkdtempSync(join(tmpdir(), 'shd-')), 's.sock');
    const server = await serveShell({ runner, socketPath, logger: createNullLogger() });
    expect(statSync(socketPath).mode & 0o777).toBe(0o660);
    let n = 0;
    const client = createShellClient({ socketPath, clock, ids: () => `id${String(++n)}` });
    const signal = new AbortController().signal;
    const r = await client.run(
      { command: 'cat; echo " ok"', cwd: 'tools', timeoutMs: 2_000, stdin: 'in' },
      signal,
    );
    expect(r.ok && r.value).toMatchObject({ exit_code: 0, stdout: 'in ok\n' });
    const outside = await client.run({ command: 'pwd', cwd: '../', timeoutMs: 2_000 }, signal);
    expect(!outside.ok && outside.error.code).toBe('cwd_outside_workspace');
    const missing = createShellClient({ socketPath: '/nonexistent/s.sock', clock, ids: () => 'x' });
    const m = await missing.run({ command: 'true', timeoutMs: 1_000 }, signal);
    expect(!m.ok && m.error.code).toBe('unavailable');
    server.close();
  });
});
