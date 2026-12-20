import {
  localDayKey,
  startOfLocalDay,
  type Clock,
  type Config,
  type ModelRole,
} from '@yuki/kernel';
import type { LlmCallRepository } from '@yuki/memory';
import type { CallOrigin } from './types.js';

/** Budget level for the current local day. */
export type BudgetLevel = 'ok' | 'soft' | 'exceeded';

/** What the slow loop should do. */
export type SlowLoopBudgetMode = 'normal' | 'throttled' | 'paused';

/** Today's budget state. */
export type BudgetStatus = {
  level: BudgetLevel;
  day: string;
  spentUsd: number;
  dailyUsd: number;
  byRole: Record<string, number>;
  slowLoop: SlowLoopBudgetMode;
  /** Spent today by the inner life, and its cap (`inner_life_share × daily_usd`). */
  innerLife: { spentUsd: number; capUsd: number };
};

/** The guard's verdict for one call. */
export type BudgetDecision =
  { allow: true; role: ModelRole; downgraded: boolean } | { allow: false; reason: string };

/** Notices for the activity log (⚠️ alerts and 💸 cost). */
export type BudgetNotice =
  | { type: 'budget_soft'; day: string; spentUsd: number; dailyUsd: number }
  | {
      type: 'budget_exceeded';
      day: string;
      spentUsd: number;
      dailyUsd: number;
      action: Config['llm']['budget']['on_exceeded'];
    }
  | { type: 'budget_denied'; day: string; role: ModelRole; origin: CallOrigin; reason: string };

/** Daily budget guard. */
export interface BudgetGuard {
  /** Today's spend and level. */
  status(): BudgetStatus;
  /**
   * Decide whether a call may run, and with which role. An inner-life call is
   * refused once the inner life used its share of the day's budget.
   */
  decide(role: ModelRole, origin: CallOrigin, innerLife?: boolean): BudgetDecision;
}

/** Dependencies of {@link createBudgetGuard}. */
export type BudgetGuardDeps = {
  config: Pick<Config, 'timezone'> & { llm: Pick<Config['llm'], 'budget'> };
  calls: Pick<LlmCallRepository, 'spendSince'>;
  clock: Clock;
  notify: (notice: BudgetNotice) => void;
};

/** Create the {@link BudgetGuard}. Notices are sent at most once per local day per level. */
export function createBudgetGuard(deps: BudgetGuardDeps): BudgetGuard {
  const notified = new Set<string>();
  const once = (key: string, send: () => void): void => {
    if (notified.has(key)) return;
    notified.add(key);
    send();
  };

  const status = (): BudgetStatus => {
    const now = deps.clock.now();
    const tz = deps.config.timezone;
    const day = localDayKey(now, tz);
    const spend = deps.calls.spendSince(startOfLocalDay(now, tz).getTime());
    const { daily_usd: dailyUsd, soft_ratio: softRatio } = deps.config.llm.budget;
    const level: BudgetLevel =
      spend.total >= dailyUsd ? 'exceeded' : spend.total >= dailyUsd * softRatio ? 'soft' : 'ok';
    const slowLoop: SlowLoopBudgetMode =
      level === 'exceeded' ? 'paused' : level === 'soft' ? 'throttled' : 'normal';
    return {
      level,
      day,
      spentUsd: spend.total,
      dailyUsd,
      byRole: spend.byRole,
      slowLoop,
      innerLife: {
        spentUsd: spend.innerLife,
        capUsd: dailyUsd * deps.config.llm.budget.inner_life_share,
      },
    };
  };

  return {
    status,
    decide(role, origin, innerLife = false) {
      const s = status();
      const { on_exceeded: action } = deps.config.llm.budget;
      if (innerLife && s.innerLife.spentUsd >= s.innerLife.capUsd) {
        once(`inner:${s.day}`, () => {
          deps.notify({
            type: 'budget_denied',
            day: s.day,
            role,
            origin,
            reason: 'inner_life_budget',
          });
        });
        return { allow: false, reason: 'inner life budget used up for today' };
      }
      if (s.level === 'soft') {
        once(`soft:${s.day}`, () => {
          deps.notify({
            type: 'budget_soft',
            day: s.day,
            spentUsd: s.spentUsd,
            dailyUsd: s.dailyUsd,
          });
        });
      }
      if (s.level !== 'exceeded') return { allow: true, role, downgraded: false };

      once(`exceeded:${s.day}`, () => {
        deps.notify({
          type: 'budget_exceeded',
          day: s.day,
          spentUsd: s.spentUsd,
          dailyUsd: s.dailyUsd,
          action,
        });
      });
      const deny = (reason: string): BudgetDecision => {
        once(`denied:${s.day}:${origin}:${role}`, () => {
          deps.notify({ type: 'budget_denied', day: s.day, role, origin, reason });
        });
        return { allow: false, reason };
      };

      switch (action) {
        case 'downgrade':
          if (origin === 'slow_loop') return deny('budget exceeded: slow loop paused');
          if (role === 'chat') return { allow: true, role: 'background', downgraded: true };
          return { allow: true, role, downgraded: false };
        case 'pause_slow_loop':
          if (origin === 'slow_loop') return deny('budget exceeded: slow loop paused');
          return { allow: true, role, downgraded: false };
        case 'stop':
          if (origin === 'owner_dm')
            return { allow: true, role: 'utility', downgraded: role !== 'utility' };
          return deny('budget exceeded: model calls stopped until local midnight');
      }
    },
  };
}
