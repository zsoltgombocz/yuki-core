import { join } from 'node:path';
import { localDayKey, type Clock, type Config } from '@yuki/kernel';
import { openDatabase } from '@yuki/memory';
import { analysisSettingsOf, buildAnalysis, type Analysis } from '@yuki/observability';
import { queryContextFor } from './export.js';

/** Options of `yukictl analyze`. */
export type AnalyzeOptions = { from?: string; to?: string; json: boolean };

const pct = (n: number | null): string => (n === null ? '–' : `${String(Math.round(n * 100))}%`);
const usd = (n: number): string => `$${n.toFixed(2)}`;

/** The readable summary of an analysis: warnings first, then the numbers. */
export function formatAnalysis(a: Analysis): string[] {
  const out: string[] = [];
  out.push(`Analysis ${a.from} – ${a.to} (${a.timezone})`);
  out.push('');
  if (a.warnings.length === 0) out.push('No warnings.');
  else {
    out.push(`Warnings (${String(a.warnings.length)}):`);
    for (const w of a.warnings)
      out.push(`  ! ${w.text}${w.days.length > 0 ? ` [${w.days.join(', ')}]` : ''}`);
  }
  out.push('');
  out.push(
    'day         thoughts out/in  ticks  research  discovery  web slots  heartbeats p/r/i/rest  inner life        spend',
  );
  for (const d of a.days) {
    const slots = d.webSlots
      ? `${String(d.webSlots.used)}/${String(d.webSlots.cap)}${d.webSlots.interrupted > 0 ? ` (+${String(d.webSlots.interrupted)}✗)` : ''}`
      : '–';
    const beats = d.heartbeats
      ? `${String(d.heartbeats.promise)}/${String(d.heartbeats.roam)}/${String(d.heartbeats.inner)}/${String(d.heartbeats.rest)}`
      : '–';
    const inner = `${usd(d.innerLifeUsd)}${d.innerLifeCapUsd !== null ? ` of ${usd(d.innerLifeCapUsd)}` : ''}`;
    out.push(
      [
        `${d.day}${d.complete ? ' ' : '*'}`,
        `${String(d.thoughts.total)} ${String(d.thoughts.outward)}/${String(d.thoughts.inward)}`.padEnd(
          16,
        ),
        String(d.ticks).padEnd(6),
        String(d.researchRuns).padEnd(9),
        String(d.discoveryRuns).padEnd(10),
        slots.padEnd(10),
        beats.padEnd(22),
        inner.padEnd(17),
        usd(d.spendUsd),
      ].join(' '),
    );
  }
  if (a.days.some((d) => !d.complete)) out.push('* the day is not over yet');
  const t = a.topics;
  out.push('');
  out.push(
    `Research: ${String(t.researchRuns)} runs, ${pct(t.selfShare)} about herself; topic limit ${pct(t.maxTopicShare)}.`,
  );
  for (const x of t.top)
    out.push(
      `  ${pct(x.share).padStart(4)}  ${String(x.runs).padStart(3)}  ${x.title}${x.about === 'self' ? ' (self)' : ''}${x.visibility.kind === 'private' ? ' [private]' : ''}`,
    );
  const r = a.repetition;
  out.push('');
  out.push(
    `Repetition: ${String(r.repeating)} of ${String(r.thoughts)} thoughts repeated recent ones (${pct(r.share)}); longest run ${String(r.longestRun)}.`,
  );
  for (const c of r.clusters) {
    out.push(`  ${String(c.size)} alike:`);
    for (const x of c.thoughts)
      out.push(
        `    ${x.ts.slice(0, 16)} ${x.excerpt}${x.visibility.kind === 'private' ? ' [private]' : ''}`,
      );
  }
  const c = a.curiosities;
  out.push('');
  out.push(
    `Curiosities: open ${String(c.openAtStart)} → ${String(c.openAtEnd)}, created ${String(c.created)}, answered ${String(c.answered)}, dropped ${String(c.dropped.bored)} bored / ${String(c.dropped.crowdedOut)} crowded out / ${String(c.dropped.other)} other, merged ${String(c.merged)}.`,
  );
  out.push(
    `  about herself at the end: ${pct(c.selfShareAtEnd)} (limit ${pct(c.selfShareCap)}); related links ${String(c.relatedLinksCreated)} for ${String(c.nodesCreated)} new nodes.`,
  );
  const p = a.promises;
  out.push(
    `Promises: created ${String(p.created)}, closed ${String(p.closed)}, dropped ${String(p.dropped)}, open at the end ${String(p.openAtEnd)} (${String(p.waitingOnOther)} waiting on someone); ${String(p.heartbeats)} heartbeats (${pct(p.heartbeatShare)}).`,
  );
  const m = a.impact;
  const sims = (x: typeof m.thought): string =>
    x.measured === 0
      ? 'no similarity measured'
      : `similarity median ${x.median === null ? '–' : x.median.toFixed(2)}: under .30 ${String(x.under30)}, .30–.40 ${String(x.under40)}, .40–.50 ${String(x.under50)}, .50+ ${String(x.atLeast50)}`;
  out.push('');
  out.push(
    `Mind in replies: ${String(m.replies)} replies with the inner state; ${String(m.withThought)} carried a thought (${String(m.distinctThoughts)} different), ${String(m.withFinding)} a finding.`,
  );
  if (m.withThought > 0) out.push(`  thoughts: ${sims(m.thought)}`);
  if (m.withFinding > 0) out.push(`  findings: ${sims(m.finding)}`);
  for (const c of m.closest)
    out.push(
      `  ${c.similarity.toFixed(2)} ${c.kind} · ${c.lane} · run ${c.runId}${c.excerpt !== null ? ` · ${c.excerpt}` : ''}`,
    );
  const inf = a.influence;
  out.push(
    `  context inclusion (not influence): ${inf.contextNodes === null ? 'mind nodes not measured yet' : `${String(inf.contextNodes.withNodes)} of ${String(inf.contextNodes.replies)} replies carried mind nodes`}; thoughts measured ${inf.thoughtMeasuredSince === null ? 'not yet' : `since ${inf.thoughtMeasuredSince.slice(0, 16)}`}.`,
  );
  for (const n of inf.contextNodes?.top.slice(0, 5) ?? [])
    out.push(`    ${String(n.replies).padStart(3)}× ${n.type ?? '?'} ${n.title ?? n.nodeId}`);
  out.push(
    `  notes opened in chat: ${String(inf.notesOpened.runs)} of ${String(inf.notesOpened.chatRuns)} chat runs.`,
  );
  const lab = inf.labels;
  out.push(
    `  candidates for review (heuristic): ${String(inf.candidates.finding.length)} findings, ${String(inf.candidates.thought.length)} thoughts, ${String(inf.candidates.opinion.length)} opinions${inf.vectorsSince === null ? '; thought and opinion vectors not stored yet' : ''}.`,
  );
  out.push(
    `  your labels (only "uses" is confirmed): findings ${String(lab.finding.uses)} uses / ${String(lab.finding.no)} no / ${String(lab.finding.unsure)} unsure; thoughts ${String(lab.thought.uses)} / ${String(lab.thought.no)} / ${String(lab.thought.unsure)}; opinions ${String(lab.opinion.uses)} / ${String(lab.opinion.no)} / ${String(lab.opinion.unsure)}.`,
  );
  const measuring = inf.vectorCost.reduce((n, d) => n + d.mindVectorsUsd + d.mindImpactUsd, 0);
  out.push(`  measuring cost: $${measuring.toFixed(4)} over the range (vectors and similarity).`);
  if (a.development.items.length > 0)
    out.push(
      `  thoughts building on earlier ones (heuristic): ${String(a.development.items.length)} of ${String(a.development.measured)} with vectors.`,
    );
  const life = a.lifecycle;
  const sum = (f: (d: (typeof life.days)[number]) => number): number =>
    life.days.reduce((n, d) => n + f(d), 0);
  out.push('');
  out.push(
    `Curiosity lifecycle: created ${String(sum((d) => d.created))}, resolved ${String(sum((d) => d.answered + d.dropped.bored + d.dropped.crowdedOut + d.dropped.other + d.merged))}; open by age <1d ${String(life.openAge.under1d)}, 1–3d ${String(life.openAge.d1to3)}, 3–7d ${String(life.openAge.d3to7)}, 7d+ ${String(life.openAge.over7d)}; never researched ${String(life.openNeverResearched)}.`,
  );
  if (life.researchOutcomes.length > 0)
    out.push(
      `  research outcomes: ${life.researchOutcomes.map((o) => `${o.outcome} ${String(o.runs)}`).join(', ')}.`,
    );
  if (a.opinions.length > 0) {
    out.push('');
    out.push(`Stored opinions: ${String(a.opinions.length)}`);
    for (const o of a.opinions.slice(0, 5))
      out.push(
        `  ${o.confidence === null ? '  –' : o.confidence.toFixed(2)} ${o.statement}${o.changedInRange ? ' (changed in range)' : ''}${o.visibility.kind === 'private' ? ' [private]' : ''}`,
      );
  }
  const unhealthy = a.health.days.filter(
    (d) => d.failedRuns + d.interruptedRuns + d.droppedJobs > 0,
  );
  if (unhealthy.length > 0) {
    out.push('');
    out.push('Health:');
    for (const d of unhealthy)
      out.push(
        `  ${d.day}: ${String(d.failedRuns)} failed, ${String(d.interruptedRuns)} interrupted, ${String(d.droppedJobs)} dropped jobs`,
      );
  }
  if (a.coverage.heartbeatsFrom !== null || a.coverage.webSlotsFrom !== null) {
    out.push('');
    if (a.coverage.heartbeatsFrom !== null)
      out.push(`The heartbeat log reaches back to ${a.coverage.heartbeatsFrom}.`);
    if (a.coverage.webSlotsFrom !== null)
      out.push(`The web slot log reaches back to ${a.coverage.webSlotsFrom}.`);
  }
  return out;
}

/**
 * `yukictl analyze`: the same analysis as `GET /api/v1/analysis`, from the
 * same code, read from the database directly. Default: the last 7 days.
 * Read only. A readable summary (warnings first), or the JSON with `--json`.
 */
export function analyzeCommand(
  config: Config,
  opts: AnalyzeOptions,
  deps: {
    clock: Clock;
    out: (line: string) => void;
    err: (line: string) => void;
    /** The database file; defaults to `{data_dir}/yuki.db`. */
    dbFile?: string;
  },
): number {
  const now = deps.clock.now();
  const to = opts.to ?? localDayKey(now, config.timezone);
  const from = opts.from ?? localDayKey(new Date(now.getTime() - 6 * 86_400_000), config.timezone);
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    const built = buildAnalysis(
      {
        query: queryContextFor(config, db, deps.clock, () => false),
        settings: analysisSettingsOf(config),
      },
      { from, to },
      now,
    );
    if (!built.ok) {
      deps.err(`analysis refused: ${built.error.message}`);
      return 2;
    }
    if (opts.json) deps.out(JSON.stringify(built.value, null, 2));
    else for (const l of formatAnalysis(built.value)) deps.out(l);
    return 0;
  } finally {
    db.close();
  }
}
