import type { Clock } from '@yuki/kernel';
import type { BudgetGuard } from '@yuki/llm';

/** Why a voice session was stopped by its meter. */
export type MeterStop = 'session_cap' | 'budget';

/**
 * A live cost meter for a voice session (a call): every provider charges what
 * it uses as it goes (audio seconds heard, characters spoken), and the meter
 * stops the session the moment it reaches its cap or the day's budget is spent.
 * The recorded cost in `llm_calls` is written separately when a piece ends.
 */
export interface VoiceMeter {
  /** Add spend; false once the meter has stopped (the caller stops its work). */
  charge(usd: number): boolean;
  /**
   * The provider wrote a row of `charged` USD to `llm_calls`: that part now
   * counts in the day's recorded spend, no longer as pending here.
   */
  settle(charged: number): void;
  /** Whether new work may start (not stopped, budget left). */
  allowed(): boolean;
  /** Why it stopped, or null while it runs. */
  stopped(): MeterStop | null;
  /** Spent in this session so far (USD, estimated live). */
  spentUsd(): number;
  /**
   * Hear the stop (once per session); the listener stays across {@link reset},
   * so the next session's stop is heard too. Returns the unsubscribe function.
   */
  onStop(fn: (why: MeterStop) => void): () => void;
  /** Start a new session: spend back to 0, stopped cleared. */
  reset(): void;
}

/** Dependencies of {@link createVoiceMeter}. */
export type VoiceMeterDeps = {
  /** Most one session may cost (USD); null: only the day's budget limits it. */
  capUsd: number | null;
  budget: Pick<BudgetGuard, 'status'>;
  clock: Clock;
  /** How often the day's budget is read again while charging (default 5 s). */
  budgetCheckMs?: number;
};

/**
 * Create a {@link VoiceMeter}. The day's budget counts what is recorded plus
 * what this session spent and has not recorded yet, so a long call cannot run
 * past the budget between two recorded pieces.
 */
export function createVoiceMeter(deps: VoiceMeterDeps): VoiceMeter {
  let spent = 0;
  /** Charged and not yet written to `llm_calls` (not in the recorded total). */
  let pending = 0;
  let recorded = { spentUsd: 0, dailyUsd: Number.POSITIVE_INFINITY };
  let readAt = Number.NEGATIVE_INFINITY;
  let why: MeterStop | null = null;
  const listeners = new Set<(why: MeterStop) => void>();
  const every = deps.budgetCheckMs ?? 5000;

  const readBudget = (force: boolean): void => {
    const now = deps.clock.nowMs();
    if (!force && now - readAt < every) return;
    const s = deps.budget.status();
    recorded = { spentUsd: s.spentUsd, dailyUsd: s.dailyUsd };
    readAt = now;
  };
  const stop = (w: MeterStop): void => {
    if (why !== null) return;
    why = w;
    // Listeners stay: a later session (after reset) must still be stopped by them.
    for (const fn of [...listeners]) fn(w);
  };
  /** Read through a function: `stop` changes it behind the checks. */
  const current = (): MeterStop | null => why;
  const check = (): void => {
    if (why !== null) return;
    if (recorded.spentUsd + pending >= recorded.dailyUsd) stop('budget');
    else if (deps.capUsd !== null && spent >= deps.capUsd) stop('session_cap');
  };

  return {
    charge(usd) {
      if (why !== null) return false;
      spent += Math.max(0, usd);
      pending += Math.max(0, usd);
      readBudget(false);
      check();
      return current() === null;
    },
    settle(charged) {
      pending = Math.max(0, pending - Math.max(0, charged));
      // The recorded total changed: read it again at the next charge.
      readAt = Number.NEGATIVE_INFINITY;
    },
    allowed() {
      if (why !== null) return false;
      readBudget(true);
      check();
      return current() === null;
    },
    stopped: () => why,
    spentUsd: () => spent,
    onStop(fn) {
      listeners.add(fn);
      if (why !== null) fn(why);
      return () => {
        listeners.delete(fn);
      };
    },
    reset() {
      spent = 0;
      pending = 0;
      why = null;
      readAt = Number.NEGATIVE_INFINITY;
    },
  };
}
