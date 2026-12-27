import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lastDoctorResult } from '../src/api-mind.js';

const result = (id: string, at: string, action: string, checks?: { name: string; ok: boolean }[]) =>
  JSON.stringify({
    id,
    action,
    status: 'applied',
    code: 'ok',
    message: 'done',
    processedAt: at,
    ...(checks ? { checks } : {}),
  });

describe('the last doctor check for the health page', () => {
  it('is the newest doctor_run result, names of failed checks only; undefined without one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yuki-results-'));
    expect(lastDoctorResult(join(dir, 'missing'))).toBeUndefined();
    expect(lastDoctorResult(dir)).toBeUndefined();
    const a = '11111111-1111-4111-8111-111111111111';
    const b = '22222222-2222-4222-8222-222222222222';
    const c = '33333333-3333-4333-8333-333333333333';
    writeFileSync(
      join(dir, `${a}.json`),
      result(a, '2026-12-10T10:00:00.000Z', 'doctor_run', [{ name: 'db', ok: false }]),
    );
    writeFileSync(
      join(dir, `${b}.json`),
      result(b, '2026-12-11T10:00:00.000Z', 'doctor_run', [
        { name: 'db', ok: true },
        { name: 'disk', ok: false },
      ]),
    );
    writeFileSync(join(dir, `${c}.json`), result(c, '2026-12-12T10:00:00.000Z', 'backup_run'));
    writeFileSync(join(dir, 'junk.json'), '{');
    expect(lastDoctorResult(dir)).toEqual({
      at: '2026-12-11T10:00:00.000Z',
      passed: 1,
      failed: ['disk'],
      automatic: false,
    });
  });
});
