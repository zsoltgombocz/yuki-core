/** One Discord activity as the gateway reads it (no timestamps ever reach here). */
export type PresenceActivity = {
  type: 'playing' | 'streaming' | 'listening' | 'watching' | 'competing' | 'custom';
  name: string;
  /** Stream title, track name, … */
  details?: string;
  /** Artist, party, … */
  state?: string;
};

/**
 * What members are doing now, in memory only: never written to the
 * database, the event log, traces or memories, and without any time, so
 * nothing downstream can say "for 6 hours". There is no history.
 */
export interface PresenceStore {
  /** Replace a member's presence (an empty list clears it). */
  set(personId: string, activities: readonly PresenceActivity[]): void;
  /** One short line for a member, if they are doing something. */
  describe(personId: string): string | undefined;
  /** Everyone she sees doing something now. */
  active(): string[];
  /** Forget a member (opt-out). */
  clear(personId: string): void;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** A line for one activity, e.g. `playing Stardew Valley`, `listening to Nocturne by Taylor`. */
export function describeActivity(a: PresenceActivity): string | undefined {
  const name = clip(a.name.trim(), 80);
  if (name === '') return undefined;
  switch (a.type) {
    case 'playing':
      return `playing ${name}`;
    case 'streaming':
      return `streaming${a.details ? ` "${clip(a.details, 80)}"` : ''} (${name})`;
    case 'listening':
      return a.details
        ? `listening to ${clip(a.details, 80)}${a.state ? ` by ${clip(a.state, 60)}` : ''}`
        : `listening to ${name}`;
    case 'watching':
      return `watching ${name}`;
    case 'competing':
      return `competing in ${name}`;
    case 'custom':
      return a.state ? `status: ${clip(a.state, 80)}` : undefined;
  }
}

/** Create the in-memory {@link PresenceStore}. */
export function createPresenceStore(): PresenceStore {
  const now = new Map<string, string>();
  return {
    set(personId, activities) {
      const line = activities
        .map(describeActivity)
        .filter((x): x is string => x !== undefined)
        .slice(0, 2)
        .join('; ');
      if (line === '') now.delete(personId);
      else now.set(personId, line);
    },
    describe: (personId) => now.get(personId),
    active: () => [...now.keys()],
    clear(personId) {
      now.delete(personId);
    },
  };
}
