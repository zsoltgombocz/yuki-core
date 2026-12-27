import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readInitiative, writeInitiative } from '@yuki/observability';
import { initiativeStatus, lastDoctorResult } from '../src/api-mind.js';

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

describe('the initiative in the status', () => {
  const jobsOf = () => {
    const m = new Map<string, unknown>();
    return {
      get: (n: string) => (m.has(n) ? { state: m.get(n) } : undefined),
      saveState: (n: string, st: unknown) => m.set(n, st),
    };
  };
  const NOW = Date.parse('2026-12-12T10:00:00.000Z');

  it('a timed pause from the admin shows with its end, and ends by itself', () => {
    const jobs = jobsOf();
    writeInitiative(jobs, { paused: true, untilMs: NOW + 3_600_000 }, NOW);
    expect(initiativeStatus(false, 'normal', readInitiative(jobs, NOW))).toEqual({
      paused: true,
      until: '2026-12-12T11:00:00.000Z',
      quiet: false,
    });
    expect(initiativeStatus(false, 'normal', readInitiative(jobs, NOW + 3_600_000))).toEqual({
      paused: false,
      until: null,
      quiet: false,
    });
  });

  it('!pause slow lasts until resumed; quiet comes from the mode or a timed quiet', () => {
    const jobs = jobsOf();
    writeInitiative(jobs, { quiet: true, untilMs: NOW + 60_000 }, NOW);
    expect(initiativeStatus(true, 'normal', readInitiative(jobs, NOW))).toEqual({
      paused: true,
      until: null,
      quiet: true,
    });
    expect(initiativeStatus(false, 'quiet', readInitiative(jobsOf(), NOW))).toEqual({
      paused: false,
      until: null,
      quiet: true,
    });
  });
});
