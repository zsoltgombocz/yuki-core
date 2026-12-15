import { z } from 'zod';

/** Inner-time activities. */
export const ACTIVITIES = [
  'reflect',
  'people_threads',
  'voice_check',
  'connect_two_notes',
  'my_day',
  'own_question',
  'creative',
] as const;
/** An inner-time activity. */
export type Activity = (typeof ACTIVITIES)[number];

/** Settings of the gate (`slowloop.heartbeat`). */
export type GateConfig = {
  roam_probability: number;
  roam_min_gap_hours: number;
  enforce_roam_gap: boolean;
  inner_probability: number;
  /** Hours since the last message before Yuki is offered to write to a person first. */
  initiative_min_hours: number;
  activity_weights: Record<Activity, number>;
};

/** One gate decision. */
export type GateDecision = {
  /** Local hour key, `YYYY-MM-DDTHH`. */
  hour: string;
  mode: 'roam' | 'inner' | 'rest';
  activity?: Activity;
};

/** The gate's state, kept in `jobs` (`heartbeat`). */
export const gateStateSchema = z.object({
  /** Decisions of recent hours, by hour key (the current one is reused). */
  decisions: z
    .record(
      z.string(),
      z.object({
        hour: z.string(),
        mode: z.enum(['roam', 'inner', 'rest']),
        activity: z.enum(ACTIVITIES).optional(),
        /** People the gate marked before v0.1.7 (no longer used; kept so old state parses). */
        initiative: z.array(z.string()).optional(),
      }),
    )
    .default({}),
  lastRoamAt: z.string().nullable().default(null),
  /** When each activity was last picked (ISO). */
  lastUsed: z.record(z.string(), z.string()).default({}),
});
/** The gate's state. */
export type GateState = z.infer<typeof gateStateSchema>;

/** Decisions kept in the state (older hours are dropped). */
const KEEP_DECISIONS = 48;

/** Pick an activity by weight (0 disables one). */
function weighted(weights: Record<Activity, number>, random: () => number): Activity | undefined {
  const pool = ACTIVITIES.filter((a) => weights[a] > 0);
  const total = pool.reduce((s, a) => s + weights[a], 0);
  if (total <= 0) return undefined;
  let x = random() * total;
  for (const a of pool) {
    x -= weights[a];
    if (x < 0) return a;
  }
  return pool.at(-1);
}

/**
 * The heartbeat gate, a pure function of its inputs: the
 * decision for an hour that already has one is reused; otherwise roam (unless
 * the enforced gap forbids it) with `roam_probability`, else inner time with
 * `inner_probability` (two weighted draws, the less recently used wins), else
 * rest. Whether to write to someone is not the gate's: every heartbeat run
 * decides it. Deterministic for a given `random`.
 */
export function decideGate(input: {
  state: GateState;
  hour: string;
  now: Date;
  config: GateConfig;
  random: () => number;
}): { decision: GateDecision; state: GateState; reused: boolean } {
  const known = input.state.decisions[input.hour];
  if (known) {
    const decision: GateDecision = {
      hour: known.hour,
      mode: known.mode,
      ...(known.activity !== undefined ? { activity: known.activity } : {}),
    };
    return { decision, state: input.state, reused: true };
  }
  const c = input.config;
  const r = input.random;
  const hoursSinceRoam =
    input.state.lastRoamAt === null
      ? Number.POSITIVE_INFINITY
      : (input.now.getTime() - Date.parse(input.state.lastRoamAt)) / 3_600_000;
  const roamAllowed = !c.enforce_roam_gap || hoursSinceRoam >= c.roam_min_gap_hours;
  let mode: GateDecision['mode'] = 'rest';
  let activity: Activity | undefined;
  const lastUsed = { ...input.state.lastUsed };
  if (roamAllowed && r() < c.roam_probability) mode = 'roam';
  else if (r() < c.inner_probability) {
    const a = weighted(c.activity_weights, r);
    const b = weighted(c.activity_weights, r);
    if (a !== undefined && b !== undefined) {
      const age = (x: Activity): number => (lastUsed[x] ? Date.parse(lastUsed[x]) : 0);
      activity = age(b) < age(a) ? b : a;
      mode = 'inner';
      lastUsed[activity] = input.now.toISOString();
    }
  }
  const decision: GateDecision = {
    hour: input.hour,
    mode,
    ...(activity ? { activity } : {}),
  };
  const keys = Object.keys(input.state.decisions)
    .sort()
    .slice(-(KEEP_DECISIONS - 1));
  const decisions = Object.fromEntries(
    keys
      .map((k) => [k, input.state.decisions[k]] as const)
      .filter((e): e is [string, GateState['decisions'][string]] => e[1] !== undefined),
  );
  decisions[input.hour] = decision;
  return {
    decision,
    reused: false,
    state: {
      decisions,
      lastRoamAt: mode === 'roam' ? input.now.toISOString() : input.state.lastRoamAt,
      lastUsed,
    },
  };
}

/** A seeded random source (mulberry32), for deterministic tests and replays. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
