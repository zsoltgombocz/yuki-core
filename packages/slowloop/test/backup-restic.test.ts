import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSystemClock } from '@yuki/kernel';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { createRestic, type ResticTarget } from '../src/index.js';

/**
 * CI: a real restic against a local append-only rest-server. Skips
 * where `restic` or `rest-server` is not installed; the CI job installs both.
 */
const has = (bin: string): boolean =>
  spawnSync(bin, ['version'], { stdio: 'ignore' }).status === 0 ||
  spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
const available = has('restic') && has('rest-server');

let server: ChildProcess | undefined;
let repoUrl = '';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a !== null ? a.port : 0;
      s.close(() => {
        resolve(port);
      });
    });
  });
}

beforeAll(async () => {
  if (!available) return;
  const port = await freePort();
  const path = mkdtempSync(join(tmpdir(), 'rest-'));
  server = spawn(
    'rest-server',
    ['--path', path, '--listen', `127.0.0.1:${String(port)}`, '--append-only', '--no-auth'],
    {
      stdio: 'ignore',
    },
  );
  repoUrl = `rest:http://127.0.0.1:${String(port)}/yuki/`;
  const clock = createSystemClock();
  for (let i = 0; i < 50 && !(await canConnect(port)); i++) await clock.sleep(100);
}, 30_000);

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const c = connect(port, '127.0.0.1');
    c.on('connect', () => {
      c.end();
      resolve(true);
    });
    c.on('error', () => {
      resolve(false);
    });
  });
}

afterAll(() => {
  server?.kill();
});

const need = (ctx: TestContext): void => {
  if (!available) ctx.skip();
};

describe('restic against an append-only rest-server', () => {
  it('backs up, lists, restores and compares; forgetting with the daemon credentials fails; no traces inside', async (ctx) => {
    need(ctx);
    const env = { ...process.env, YUKI_RESTIC_PW: 'test-password-123' };
    const cache = mkdtempSync(join(tmpdir(), 'restic-cache-'));
    const restic = createRestic({ cacheDir: cache, env, clock: createSystemClock() });
    const target: ResticTarget = {
      name: 'local',
      repository: repoUrl,
      password_env: 'YUKI_RESTIC_PW',
    };
    expect((await restic.init(target)).ok).toBe(true);
    expect((await restic.ping(target)).ok).toBe(true);

    const data = mkdtempSync(join(tmpdir(), 'data-'));
    mkdirSync(join(data, 'export', 'memories'), { recursive: true });
    writeFileSync(join(data, 'export', 'memories', 'note.jsonl'), '{"content":"comets"}\n');
    mkdirSync(join(data, 'backups'), { recursive: true });
    writeFileSync(join(data, 'backups', 'yuki-2026-12-02.db'), 'db-bytes');
    mkdirSync(join(data, 'traces'), { recursive: true });
    writeFileSync(join(data, 'traces', 'R1.json.gz'), 'planted-trace');

    const snap = await restic.backup(
      target,
      [join(data, 'export'), join(data, 'backups', 'yuki-2026-12-02.db')],
      ['yuki'],
    );
    expect(snap.ok).toBe(true);
    const list = await restic.snapshots(target);
    expect(list.ok && list.value.map((s) => s.id)).toEqual([snap.ok ? snap.value : '']);

    const out = mkdtempSync(join(tmpdir(), 'restore-'));
    expect((await restic.restore(target, snap.ok ? snap.value : '', out)).ok).toBe(true);
    expect(readFileSync(join(out, data, 'export', 'memories', 'note.jsonl'), 'utf8')).toBe(
      '{"content":"comets"}\n',
    );
    expect(existsSync(join(out, data, 'traces'))).toBe(false);

    // Forgetting with the daemon's access must not remove anything (restic may still exit 0
    // on an append-only server; what counts is that the snapshot survives).
    await restic.forget(target, snap.ok ? snap.value : '');
    const still = await restic.snapshots(target);
    expect(still.ok && still.value.map((s) => s.id)).toEqual([snap.ok ? snap.value : '']);
    // A direct delete of the snapshot file is refused by the server.
    const del = await fetch(
      `${repoUrl.replace(/^rest:/, '')}snapshots/${snap.ok ? snap.value : ''}`,
      {
        method: 'DELETE',
      },
    );
    expect(del.status).toBe(403);
    expect((await restic.check(target, '5%')).ok).toBe(true);
  }, 120_000);

  it('a repository that does not exist does not answer the ping', async (ctx) => {
    need(ctx);
    const env = { ...process.env, YUKI_RESTIC_PW: 'test-password-123' };
    const cache = mkdtempSync(join(tmpdir(), 'restic-cache-'));
    const restic = createRestic({ cacheDir: cache, env, clock: createSystemClock() });
    const r = await restic.ping({
      name: 'missing',
      repository: `${repoUrl}nothing-here/`,
      password_env: 'YUKI_RESTIC_PW',
    });
    expect(r.ok).toBe(false);
  }, 60_000);
});
