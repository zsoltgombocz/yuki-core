import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activityLogEntryOf } from '@yuki/activity-log';
import { describe, expect, it } from 'vitest';
import { createAdminResultsReader } from '../src/admin-results.js';

const ID1 = '0b5c2a1e-1111-4aaa-8bbb-000000000001';
const ID2 = '0b5c2a1e-2222-4aaa-8bbb-000000000002';

const result = (id: string, processedAt: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    id,
    action: 'persona_apply',
    status: 'applied',
    code: 'ok',
    message: '1 file(s) installed',
    processedAt,
    changed: ['voice.md'],
    ...extra,
  });

describe('admin results into the activity log', () => {
  it('logs each new result once, oldest first, codes only; invalid files are skipped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-results-'));
    writeFileSync(
      join(dir, `${ID2}.json`),
      result(ID2, '2026-12-15T10:02:00.000Z', {
        status: 'refused',
        code: 'stale',
        changed: undefined,
      }),
    );
    writeFileSync(join(dir, `${ID1}.json`), result(ID1, '2026-12-15T10:01:00.000Z'));
    writeFileSync(join(dir, 'not-an-id.json'), result(ID1, '2026-12-15T10:03:00.000Z'));
    writeFileSync(join(dir, '0b5c2a1e-3333-4aaa-8bbb-000000000003.json'), '{"broken"');
    let cursor: number | undefined;
    const notices: Record<string, unknown>[] = [];
    const reader = createAdminResultsReader({
      dir,
      cursor: () => cursor,
      setCursor: (ms) => {
        cursor = ms;
      },
      notice: (n) => notices.push(n),
    });
    expect(reader.poll()).toBe(2);
    expect(notices).toEqual([
      {
        type: 'admin_request',
        action: 'persona_apply',
        request: '0b5c2a1e',
        status: 'applied',
        code: 'ok',
        count: 1,
      },
      {
        type: 'admin_request',
        action: 'persona_apply',
        request: '0b5c2a1e',
        status: 'refused',
        code: 'stale',
        count: 0,
      },
    ]);
    expect(reader.poll()).toBe(0);
    const line = activityLogEntryOf({ type: 'admin_request', ...notices[0] }, {});
    expect(line.category).toBe('result');
    expect(line.text).toBe(
      '📝 admin request · code ok · status applied · count 1 · action persona_apply · request 0b5c2a1e',
    );
  });

  it('a missing results dir is nothing to log', () => {
    const reader = createAdminResultsReader({
      dir: join(tmpdir(), 'no-such-admin-dir'),
      cursor: () => undefined,
      setCursor: () => undefined,
      notice: () => undefined,
    });
    expect(reader.poll()).toBe(0);
  });
});
