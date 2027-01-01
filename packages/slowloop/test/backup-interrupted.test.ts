import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSystemClock } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { createRestic, type ResticTarget } from '../src/index.js';

const target: ResticTarget = { name: 'homelab', repository: 'rest:http://a/', password_env: 'P' };

/** A stand-in restic binary: a shell script with the given body. */
function fakeBinary(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'fake-restic-'));
  const bin = join(dir, 'restic');
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('restic stopped from outside', () => {
  it('a signal (a restart) is `interrupted`, not a failure of the repository', async () => {
    const restic = createRestic({
      binary: fakeBinary('kill -TERM $$'),
      cacheDir: mkdtempSync(join(tmpdir(), 'cache-')),
      env: { P: 'secret', PATH: process.env.PATH ?? '/usr/bin:/bin' },
      clock: createSystemClock(),
    });
    const r = await restic.check(target, '1%');
    expect(r).toMatchObject({ ok: false, error: { code: 'interrupted' } });
  });

  it('an ordinary exit with an error stays a restic failure', async () => {
    const restic = createRestic({
      binary: fakeBinary('echo "Fatal: wrong password" >&2; exit 1'),
      cacheDir: mkdtempSync(join(tmpdir(), 'cache-')),
      env: { P: 'secret', PATH: process.env.PATH ?? '/usr/bin:/bin' },
      clock: createSystemClock(),
    });
    const r = await restic.check(target, '1%');
    expect(r).toMatchObject({ ok: false, error: { code: 'restic_failed' } });
  });
});
