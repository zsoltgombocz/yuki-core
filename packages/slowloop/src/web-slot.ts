import { formatHhMm, localDayKey, zonedParts, type Clock, type Logger } from '@yuki/kernel';
import type { JobRepository } from '@yuki/memory';
import { z } from 'zod';

/** Job name and state key of the web slot in `jobs`. */
export const WEB_SLOT_JOB = 'web_slot';

/** Who used a slot and for what. */
export type WebSlotUse = {
  by: 'mind' | 'heartbeat';
  kind: 'research' | 'discovery';
  /** The curiosity researched, when it was research. */
  node?: string;
  title?: string;
};

const entrySchema = z.object({
  id: z.string(),
  at: z.string(),
  /** Local clock hour, `YYYY-MM-DDTHH`. */
  hour: z.string(),
  /** Local day, `YYYY-MM-DD`. */
  day: z.string(),
  by: z.enum(['mind', 'heartbeat']),
  kind: z.enum(['research', 'discovery']),
  node: z.string().optional(),
  title: z.string().optional(),
  /** `interrupted`: the process stopped while it ran; it used up nothing. */
  status: z.enum(['running', 'done', 'interrupted']),
});
type Entry = z.infer<typeof entrySchema>;
/** One use of the web slot as its job state keeps it. */
export type WebSlotEntry = Entry;

const stateSchema = z.object({
  entries: z.array(entrySchema).default([]),
  /** The curiosity offered first at the next free slot (planned by a tick, or re-queued). */
  queued: z.string().nullable().default(null),
});
type State = z.infer<typeof stateSchema>;

/**
 * Uses kept in the job state: about a month of hourly slots, so an analysis
 * of a range can count them. Only the current day matters to the slot itself.
 */
export const WEB_SLOT_KEEP = 750;
const KEEP = WEB_SLOT_KEEP;
const HOUR_MS = 3_600_000;

/** The uses in the web slot's job state, oldest first (missing or broken: none). */
export function webSlotEntries(state: unknown): WebSlotEntry[] {
  const r = stateSchema.safeParse(state ?? {});
  return r.success ? r.data.entries : [];
}

/** The slot as a tick, the heartbeat and the Mind page see it. */
export type WebSlotStatus = {
  /** Whether a web-using run may start now. */
  free: boolean;
  /** Why it is free or not. */
  reason: 'free' | 'used' | 'quiet_hours' | 'daily_cap' | 'off';
  /** The run that has this hour's slot, when one has. */
  used?: WebSlotUse & { at: string; status: 'running' | 'done' };
  /** Slots used today (running or done) and the day's cap. */
  usedToday: number;
  perDay: number;
  /** When the next slot opens, when it is not free now (null: none within two days). */
  nextAt: string | null;
  /** The curiosity planned for the next slot, if any. */
  queued: string | null;
};

/** The hourly web slot: at most `perHour` web-using runs per clock hour and a daily cap. */
export interface WebSlot {
  status(): WebSlotStatus;
  /** Take this hour's slot; undefined when it is not free. Returns the use's id. */
  take(use: WebSlotUse): string | undefined;
  /** The run finished (with or without a result): the slot stays used. */
  finish(id: string): void;
  /** The run never happened or broke off: the slot and the day's count are given back. */
  giveBack(id: string): void;
  /**
   * After a restart: uses left `running` by the previous process become
   * `interrupted` (they use up nothing). Returns the curiosities they were researching.
   */
  recover(): string[];
  /** Plan a curiosity for the next free slot (null clears it). */
  queue(node: string | null): void;
  /**
   * A tick's words for the slot: whether there is web this hour and when the
   * next is. Curiosities are named through `titleOf`, which answers only for
   * what the tick's compartment may see.
   */
  describe(titleOf: (node: string) => string | undefined): string;
}

/** Create the {@link WebSlot}. */
export function createWebSlot(deps: {
  jobs: Pick<JobRepository, 'get' | 'saveState'>;
  clock: Clock;
  timezone: string;
  /** Whether a time is in quiet hours (no slots then). */
  quietAt: (at: Date) => boolean;
  /** `mind.research.web_slots_per_day`. */
  perDay: number;
  /** `mind.research.web_slots_per_hour` (absent: one). */
  perHour?: number;
  /** Each slot event (taken, done, given back, interrupted by a restart) is logged here, ids only. */
  logger?: Pick<Logger, 'info'>;
}): WebSlot {
  const logSlot = (event: string, fields: Record<string, unknown>): void => {
    deps.logger?.info({ event, ...fields }, 'web slot');
  };
  const tz = deps.timezone;
  const read = (): State => {
    const r = stateSchema.safeParse(deps.jobs.get(WEB_SLOT_JOB)?.state ?? {});
    return r.success ? r.data : stateSchema.parse({});
  };
  const save = (s: State): void => {
    deps.jobs.saveState(WEB_SLOT_JOB, { ...s, entries: s.entries.slice(-KEEP) });
  };
  const hourKey = (d: Date): string => {
    const p = zonedParts(d, tz);
    return `${localDayKey(d, tz)}T${String(p.hour).padStart(2, '0')}`;
  };
  const counts = (e: Entry): boolean => e.status !== 'interrupted';
  const perHour = Math.max(1, deps.perHour ?? 1);
  /** Uses that count in the clock hour of `t`. */
  const inHour = (entries: readonly Entry[], t: Date): Entry[] =>
    entries.filter((e) => counts(e) && e.hour === hourKey(t));
  /** The start of the clock hour after `d` (local hours are whole hours of UTC in every zone used). */
  const nextHour = (d: Date): Date => {
    const p = zonedParts(d, tz);
    const into = (p.minute * 60 + p.second) * 1000 + (d.getTime() % 1000);
    return new Date(d.getTime() - into + HOUR_MS);
  };
  /** The first hour from `from` on that is outside quiet hours and on a day below the cap. */
  const nextOpen = (from: Date, entries: readonly Entry[]): Date | null => {
    let t = from;
    for (let i = 0; i < 48; i++) {
      const day = localDayKey(t, tz);
      const used = entries.filter((e) => counts(e) && e.day === day).length;
      if (!deps.quietAt(t) && used < deps.perDay && inHour(entries, t).length < perHour) return t;
      t = nextHour(t);
    }
    return null;
  };

  const status = (): WebSlotStatus => {
    const s = read();
    const now = deps.clock.now();
    const day = localDayKey(now, tz);
    const usedToday = s.entries.filter((e) => counts(e) && e.day === day).length;
    const thisHour = inHour(s.entries, now);
    // The latest use of this hour: what the hour's reading went to, as the status shows it.
    const current = thisHour[thisHour.length - 1];
    const base = { usedToday, perDay: deps.perDay, queued: s.queued };
    const used = current
      ? {
          used: {
            by: current.by,
            kind: current.kind,
            ...(current.node !== undefined ? { node: current.node } : {}),
            ...(current.title !== undefined ? { title: current.title } : {}),
            at: current.at,
            status: current.status === 'running' ? ('running' as const) : ('done' as const),
          },
        }
      : {};
    const blocked = (reason: WebSlotStatus['reason']): WebSlotStatus => {
      // Still room this hour (only quiet hours or the daily cap closed it): look from now on.
      const next = nextOpen(
        thisHour.length < perHour && reason !== 'quiet_hours' ? now : nextHour(now),
        s.entries,
      );
      return { free: false, reason, ...used, ...base, nextAt: next ? next.toISOString() : null };
    };
    if (deps.perDay === 0) return { free: false, reason: 'off', ...base, nextAt: null };
    if (deps.quietAt(now)) return blocked('quiet_hours');
    if (thisHour.length >= perHour) return blocked('used');
    if (usedToday >= deps.perDay) return blocked('daily_cap');
    return { free: true, reason: 'free', ...base, nextAt: null };
  };

  const setStatus = (id: string, next: Entry['status']): void => {
    const s = read();
    save({
      ...s,
      entries: s.entries.map((e) =>
        e.id === id && e.status === 'running' ? { ...e, status: next } : e,
      ),
    });
  };

  return {
    status,
    take(use) {
      if (!status().free) return undefined;
      const s = read();
      const now = deps.clock.now();
      const id = `${now.toISOString()}-${use.by}`;
      save({
        // Research on the planned curiosity uses up the plan.
        queued: use.node !== undefined && use.node === s.queued ? null : s.queued,
        entries: [
          ...s.entries,
          {
            id,
            at: now.toISOString(),
            hour: hourKey(now),
            day: localDayKey(now, tz),
            ...use,
            status: 'running',
          },
        ],
      });
      logSlot('taken', { id, by: use.by, kind: use.kind, node: use.node ?? null });
      return id;
    },
    finish(id) {
      setStatus(id, 'done');
      logSlot('done', { id });
    },
    giveBack(id) {
      setStatus(id, 'interrupted');
      logSlot('given_back', { id });
    },
    recover() {
      const s = read();
      const left = s.entries.filter((e) => e.status === 'running');
      if (left.length === 0) return [];
      const nodes = left.flatMap((e) => (e.node !== undefined ? [e.node] : []));
      save({
        queued: s.queued ?? nodes[0] ?? null,
        entries: s.entries.map((e) =>
          e.status === 'running' ? { ...e, status: 'interrupted' } : e,
        ),
      });
      logSlot('interrupted', { ids: left.map((e) => e.id) });
      return nodes;
    },
    queue(node) {
      save({ ...read(), queued: node });
    },
    describe(titleOf) {
      const st = status();
      // Titles only as the asking compartment may see them: a private question stays unnamed.
      const queued = st.queued !== null ? titleOf(st.queued) : undefined;
      const usedTitle = st.used?.node !== undefined ? titleOf(st.used.node) : undefined;
      const next = st.nextAt !== null ? formatHhMm(new Date(st.nextAt), tz) : undefined;
      const nextDay =
        st.nextAt !== null &&
        localDayKey(new Date(st.nextAt), tz) !== localDayKey(deps.clock.now(), tz);
      const when =
        next === undefined ? 'not within two days' : `${nextDay ? 'tomorrow ' : ''}${next}`;
      const plan = queued !== undefined ? `; planned for it: "${queued}"` : '';
      switch (st.reason) {
        case 'free':
          return `The web is open this hour (${String(st.usedToday)} of ${String(st.perDay)} web runs used today)${plan}.`;
        case 'used':
          return `No web this hour: ${
            usedTitle !== undefined
              ? `this hour's reading went to "${usedTitle}"`
              : "this hour's reading is already taken"
          }. Next web hour at ${when}${plan}.`;
        case 'quiet_hours':
          return `No web now (quiet hours). Next web hour at ${when}${plan}.`;
        case 'daily_cap':
          return `No more web today (${String(st.perDay)} web runs used). Next web hour at ${when}${plan}.`;
        case 'off':
          return 'Web reading of your own is off.';
      }
    },
  };
}
