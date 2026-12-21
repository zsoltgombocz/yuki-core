import { join } from 'node:path';
import { formatHhMm, localDayKey, type Clock, type Config } from '@yuki/kernel';
import { createJobRepository, openDatabase } from '@yuki/memory';
import { mindGraph, mindNodeDetail, mindThoughts } from '@yuki/observability';
import { MIND_JOB, WEB_SLOT_JOB } from '@yuki/slowloop';

/** Dependencies of {@link mindCommand}. */
export type MindCommandDeps = {
  clock: Clock;
  out: (line: string) => void;
  /** The database file; defaults to `{data_dir}/yuki.db`. */
  dbFile?: string;
};

/**
 * `yukictl mind [status] | curiosities | thoughts [n] | show <id>`: her mind
 * from the command line (the owner's view: every compartment, labelled).
 */
export function mindCommand(
  config: Config,
  sub: string | undefined,
  arg: string | undefined,
  opts: { json: boolean },
  deps: MindCommandDeps,
): number {
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  const tz = config.timezone;
  const when = (iso: string): string =>
    `${localDayKey(new Date(iso), tz)} ${formatHhMm(new Date(iso), tz)}`;
  const tag = (v: { kind: string; audience?: string[] }): string =>
    v.kind === 'public' ? '' : ` (private: ${(v.audience ?? []).join(', ')})`;
  try {
    if (sub === undefined || sub === 'status') {
      const g = mindGraph(db, { nowIso: deps.clock.now().toISOString() });
      const jobs = createJobRepository(db, { clock: deps.clock });
      const state = (jobs.get(MIND_JOB)?.state ?? {}) as { day?: string; ticks?: number };
      // Web hours used today (a use a restart interrupted counts for nothing).
      const day = localDayKey(deps.clock.now(), tz);
      const slot = (jobs.get(WEB_SLOT_JOB)?.state ?? {}) as {
        entries?: { day?: string; status?: string }[];
      };
      const webHours = (slot.entries ?? []).filter(
        (e) => e.day === day && e.status !== 'interrupted',
      ).length;
      const counts: Record<string, number> = {};
      for (const n of g.nodes)
        counts[`${n.type} ${n.status}`] = (counts[`${n.type} ${n.status}`] ?? 0) + 1;
      if (opts.json) {
        deps.out(JSON.stringify({ counts, edges: g.edges.length, ...state, webHours }));
        return 0;
      }
      deps.out(
        `mind ${config.mind.enabled ? 'on' : 'off'}; inner state lines ${config.mind.inner_state ? 'on' : 'off'}; today ${String(state.ticks ?? 0)} ticks, ${String(webHours)} of ${String(config.mind.research.web_slots_per_day)} web hours`,
      );
      for (const [k, v] of Object.entries(counts).sort()) deps.out(`  ${k}: ${String(v)}`);
      deps.out(`  links: ${String(g.edges.length)}`);
      return 0;
    }
    if (sub === 'curiosities') {
      const open = mindGraph(db, { types: ['curiosity'], nowIso: deps.clock.now().toISOString() })
        .nodes.filter((n) => n.status === 'open')
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      if (opts.json) deps.out(JSON.stringify({ items: open }));
      else if (open.length === 0) deps.out('No open curiosities.');
      else
        for (const n of open)
          deps.out(`${n.id}  itch ${(n.score ?? 0).toFixed(2)}  ${n.title}${tag(n.visibility)}`);
      return 0;
    }
    if (sub === 'thoughts') {
      const n = arg !== undefined && /^\d+$/.test(arg) ? Math.min(500, Number(arg)) : 20;
      const page = mindThoughts(db, undefined, n);
      if (opts.json) deps.out(JSON.stringify(page));
      else if (page.items.length === 0) deps.out('No thoughts yet.');
      else
        for (const t of [...page.items].reverse())
          deps.out(`${when(t.ts)}  ${t.text}${tag(t.visibility)}`);
      return 0;
    }
    if (sub === 'show' && arg !== undefined) {
      const d = mindNodeDetail(db, arg);
      if (!d) {
        deps.out(`no node ${arg}`);
        return 1;
      }
      if (opts.json) {
        deps.out(JSON.stringify(d));
        return 0;
      }
      deps.out(
        `${d.node.type} ${d.node.id} (${d.node.status}, score ${String(d.node.score)})${tag(d.node.visibility)}`,
      );
      deps.out(`  ${d.node.body || d.node.title}`);
      for (const e of d.events) deps.out(`  ${when(e.ts)} ${e.type} ${JSON.stringify(e.data)}`);
      for (const r of d.runs) deps.out(`  run ${r.runId} $${r.costUsd.toFixed(4)}`);
      return 0;
    }
    deps.out(
      'usage: yukictl mind [status] | curiosities | thoughts [n] | show <id> [--json] | export [--from] [--to] [--out]',
    );
    return 2;
  } finally {
    db.close();
  }
}
