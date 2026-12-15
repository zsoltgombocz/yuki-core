import type { Clock } from '@yuki/kernel';
import type { Db } from './db.js';

/** A row of the `jobs` table: last run and JSON state of a job or module. */
export type JobRecord = {
  name: string;
  lastRunAt: string | null;
  lastOutcome: string | null;
  state: unknown;
};

/** The `jobs` table. State is untyped here; owners validate it with zod. */
export interface JobRepository {
  get(name: string): JobRecord | undefined;
  /** Replace the state, keeping run info. */
  saveState(name: string, state: unknown): void;
  /** Record a run outcome. */
  recordRun(name: string, outcome: string): void;
  list(): JobRecord[];
}

type Row = {
  name: string;
  last_run_at: string | null;
  last_outcome: string | null;
  state_json: string;
};

const toRecord = (r: Row): JobRecord => {
  let state: unknown;
  try {
    state = JSON.parse(r.state_json);
  } catch {
    throw new Error(`corrupt JSON in jobs.state_json(${r.name})`);
  }
  return { name: r.name, lastRunAt: r.last_run_at, lastOutcome: r.last_outcome, state };
};

/** Create the SQLite {@link JobRepository}. */
export function createJobRepository(db: Db, deps: { clock: Clock }): JobRepository {
  return {
    get(name) {
      const r = db.prepare<[string], Row>('SELECT * FROM jobs WHERE name = ?').get(name);
      return r ? toRecord(r) : undefined;
    },
    saveState(name, state) {
      db.prepare(
        `INSERT INTO jobs (name, state_json) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET state_json = excluded.state_json`,
      ).run(name, JSON.stringify(state));
    },
    recordRun(name, outcome) {
      db.prepare(
        `INSERT INTO jobs (name, last_run_at, last_outcome) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET last_run_at = excluded.last_run_at, last_outcome = excluded.last_outcome`,
      ).run(name, deps.clock.now().toISOString(), outcome);
    },
    list: () => db.prepare<[], Row>('SELECT * FROM jobs ORDER BY name').all().map(toRecord),
  };
}
