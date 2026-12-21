import { describe, expect, it } from 'vitest';
import { activityLogEntryOf, isAlertEntry, viewerRunLink } from '../src/index.js';

describe('activity log entries from notices', () => {
  it('keeps codes, numbers, the lane name and the run id; drops free text', () => {
    const e = activityLogEntryOf(
      {
        type: 'run_failed',
        lane: 'discord:dm:1',
        runId: 'R1',
        error: 'all_models_failed: the user said greenbanana42',
        reason: 'the spare key is under the mat',
        attempts: 3,
      },
      {
        laneLabel: () => 'discord DM with Morgan',
        viewerBaseUrl: 'https://viewer.example.ts.net/',
      },
    );
    expect(e).toEqual({
      category: 'alert',
      type: 'run_failed',
      lane: 'discord:dm:1',
      runId: 'R1',
      text: '⚠️ run failed · discord DM with Morgan · attempts 3 · error all_models_failed · run R1',
      link: 'https://viewer.example.ts.net/runs/R1',
    });
  });

  it('per-reply lines are results with the run id; no link without a viewer', () => {
    const e = activityLogEntryOf(
      { type: 'reply_sent', lane: 'discord:ch:3', runId: 'R2', chars: 42 },
      {},
    );
    expect(e).toMatchObject({
      category: 'result',
      text: '📝 reply sent · discord:ch:3 · chars 42 · run R2',
      link: null,
    });
    expect(viewerRunLink(undefined, 'R2')).toBeNull();
  });
});

describe('initiative in the activity log', () => {
  it('shows initiative marked → request → decision with the rule', () => {
    const marked = activityLogEntryOf(
      {
        type: 'initiative_marked',
        person: 'discord:100000000000000002',
        hour: '2026-12-12T11',
        eventId: '01M9JK0S40JC52AZ8E8CVGHJ5W',
        hint: false,
      },
      {},
    );
    expect(marked.category).toBe('heartbeat');
    expect(marked.text).toBe(
      '💓 initiative marked · hint false · hour 2026-12-12T11 · person discord:100000000000000002 · eventId 01M9JK0S40JC52AZ8E8CVGHJ5W',
    );
    const decided = activityLogEntryOf(
      {
        type: 'proactive_decision',
        person: 'discord:100000000000000002',
        eventId: '01M9JK0S40JC52AZ8E8CVGHJ5W',
        origin: 'self',
        rule: 'quiet_hours',
        outcome: 'deferred',
        initiative: true,
      },
      {},
    );
    expect(decided.category).toBe('decision');
    expect(decided.text).toContain('rule quiet_hours · outcome deferred · initiative true');
    expect(decided.text).toContain('eventId 01M9JK0S40JC52AZ8E8CVGHJ5W');
  });
});

describe('activity log safe keys', () => {
  it('each field is printed once', () => {
    const e = activityLogEntryOf({ type: 'job_run', job: 'prune', pruned: 3 }, {});
    expect(e.text).toBe('💓 job run · job prune · pruned 3');
  });
});

describe('backup failures', () => {
  it('stay with the backup lines (the Backup page history) and still go to the alerts channel', () => {
    for (const type of ['backup_failed', 'backup_check_failed', 'restore_test_failed']) {
      const e = activityLogEntryOf({ type, target: 'homelab', code: 'restic_failed' }, {});
      expect(e.category).toBe('backup');
      expect(isAlertEntry(e)).toBe(true);
    }
    const ok = activityLogEntryOf({ type: 'backup', target: 'homelab', count: 9 }, {});
    expect(isAlertEntry(ok)).toBe(false);
    expect(isAlertEntry({ category: 'alert', type: 'run_failed' })).toBe(true);
  });
});
