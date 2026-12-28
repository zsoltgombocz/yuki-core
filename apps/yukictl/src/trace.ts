import { formatHhMm } from '@yuki/kernel';
import type { LaneNamer } from '@yuki/context';
import type { Db, RunTrace } from '@yuki/memory';
import { resolveLanes, resolveRunId } from '@yuki/observability';

/**
 * Which run a `yukictl trace` argument means: a run id, a message id or a
 * Discord message id (a user message resolves to the reply that answered it),
 * or the last chat/proactive run (optionally in a lane). Same lookup as
 * `GET /api/v1/messages/{id}/run`.
 */
export function resolveTraceRun(
  db: Db,
  arg: { id: string } | { last: true; lane?: string; laneName: LaneNamer },
): string | undefined {
  if ('id' in arg) return resolveRunId(db, arg);
  return resolveRunId(db, {
    last: true,
    ...(arg.lane !== undefined ? { lanes: resolveLanes(db, arg.laneName, arg.lane) } : {}),
  });
}

const SHORT = 1500;

/** A trace as readable text, layer by layer. */
export function formatTrace(
  t: RunTrace,
  opts: { tz: string; full: boolean; laneName: LaneNamer },
): string {
  const out: string[] = [];
  const cut = (s: string): string =>
    opts.full || s.length <= SHORT
      ? s
      : `${s.slice(0, SHORT)}… [+${String(s.length - SHORT)} chars; --full]`;
  const indent = (s: string, n = 4): string =>
    s
      .split('\n')
      .map((l) => ' '.repeat(n) + l)
      .join('\n');
  const lane = opts.laneName(t.lane);
  const vis =
    t.visibility.kind === 'public' ? 'public' : `private to ${t.visibility.audience.join(', ')}`;
  out.push(
    `run ${t.runId}  ${t.createdAt.slice(0, 10)} ${formatHhMm(new Date(t.createdAt), opts.tz)}  ${lane.platform} ${lane.name}`,
    `kind ${t.kind} · purpose ${t.purpose} · outcome ${t.outcome ?? '?'}${t.error !== undefined ? ` · error: ${t.error}` : ''}`,
    `trace visibility: ${vis}`,
    '',
  );
  if (t.turn) {
    const p = t.turn.proactive;
    out.push(
      '== Orchestrator',
      `  ${t.turn.reason}`,
      `  turn ${t.turn.id} · ${t.turn.kind} from ${t.turn.source} · ${String(t.turn.events)} message(s) aggregated · priority ${String(t.turn.priority)} · waited ${(t.turn.waitedMs / 1000).toFixed(1)}s`,
      ...(p ? [`  proactive ${p.origin}${p.late ? ' (late)' : ''}: ${p.reasons.join('; ')}`] : []),
      '',
    );
  }
  if (t.context) {
    out.push(
      `== Context (${String(t.context.totalTokens)} tokens${t.context.overBudget ? ', OVER BUDGET' : ''})`,
    );
    for (const l of t.context.layers) {
      const kinds = new Map<string, number>();
      for (const i of l.items) kinds.set(i.kind, (kinds.get(i.kind) ?? 0) + 1);
      const summary = [...kinds].map(([k, n]) => `${String(n)} ${k}`).join(', ');
      out.push(
        `  ${l.layer.padEnd(8)} ${String(l.tokens).padStart(6)} tok  ${summary || '-'}${l.dropped ? `  (trimmed: ${String(l.dropped)})` : ''}`,
      );
      if (opts.full && l.items.length > 0)
        out.push(indent(l.items.map((i) => `${i.kind} ${i.id}`).join('\n'), 12));
    }
    out.push('');
  }
  t.llm.forEach((x, i) => {
    out.push(
      `== Model call ${String(i + 1)}: ${x.purpose} (role ${x.role})${x.toolNames.length > 0 ? ` · tools offered: ${String(x.toolNames.length)}` : ''}`,
    );
    out.push('  request:');
    for (const m of x.request) out.push(indent(cut(renderMessage(m))));
    if (x.response) {
      const r = x.response;
      out.push(
        `  response from ${r.model}${r.fallback ? ' (fallback)' : ''} · in ${String(r.inputTokens)} (cached ${String(r.cachedTokens)}) / out ${String(r.outputTokens)} tok · $${r.costUsd.toFixed(4)} · ${String(r.latencyMs)} ms`,
      );
      if (r.content !== '') out.push(indent(cut(r.content)));
      for (const c of r.toolCalls) out.push(indent(`→ tool call ${c.name}(${cut(c.arguments)})`));
    } else {
      out.push(`  error: ${x.error ?? '?'}`);
    }
    out.push('');
  });
  if (t.tools.length > 0) {
    out.push('== Tool results');
    for (const x of t.tools) {
      out.push(
        `  ${x.name}${x.ok ? '' : ' (FAILED)'}(${cut(x.arguments)})${x.truncated ? ' [result truncated]' : ''}`,
      );
      out.push(indent(cut(x.result), 6));
    }
    out.push('');
  }
  if (t.rationale) out.push(`== Rationale — ${t.rationale.label}`, indent(t.rationale.text, 2), '');
  if (t.promise !== undefined) out.push(`== Promise check: ${JSON.stringify(t.promise)}`, '');
  if (t.repetition) {
    const r = t.repetition;
    out.push(
      `== Repetition guard: similarity ${String(r.similarity)} vs threshold ${String(r.threshold)} → ${r.regenerated ? 'regenerated' : 'kept'}${r.rephraseRunId !== undefined ? ` (rephrase: run ${r.rephraseRunId})` : ''}${r.rephraseOf !== undefined ? ` (rephrase of run ${r.rephraseOf})` : ''}`,
      '',
    );
  }
  if (t.length) {
    const l = t.length;
    out.push(
      `== Length check: ${String(l.chars)} chars vs limit ${String(l.limit)} → ${l.regenerated ? `written again, ${l.kept === 'shorter' ? 'the shorter one went out' : 'the first one went out'}${l.retryChars !== undefined ? ` (retry ${String(l.retryChars)} chars)` : ''}` : 'kept'}${l.shortenRunId !== undefined ? ` (retry: run ${l.shortenRunId})` : ''}${l.shortenOf !== undefined ? ` (retry of run ${l.shortenOf})` : ''}`,
      '',
    );
  }
  if (t.guard)
    out.push(
      `== Output guard: ${t.guard.decision}${t.guard.reason !== undefined ? ` (${t.guard.reason})` : ''}`,
      '',
    );
  if (t.delivery) {
    const d = t.delivery;
    out.push(
      `== Delivery: ${d.status}${d.reason !== undefined ? ` (${d.reason})` : ''} at ${formatHhMm(new Date(d.at), opts.tz)}${d.platformMessageIds && d.platformMessageIds.length > 0 ? ` · platform ids ${d.platformMessageIds.join(', ')}` : ''}`,
      ...(d.text !== undefined ? [indent(d.text, 2)] : []),
    );
  }
  return out.join('\n');
}

function renderMessage(m: unknown): string {
  if (typeof m !== 'object' || m === null) return String(m);
  const r = m as { role?: unknown; content?: unknown; toolCalls?: unknown; toolCallId?: unknown };
  const role = typeof r.role === 'string' ? r.role : '?';
  let content: string;
  if (typeof r.content === 'string') content = r.content;
  else if (Array.isArray(r.content))
    content = r.content
      .map((p: unknown) => {
        if (typeof p !== 'object' || p === null) return '';
        const part = p as { type?: unknown; text?: unknown };
        return part.type === 'text' && typeof part.text === 'string'
          ? part.text
          : `[${String(part.type)}]`;
      })
      .join('\n---\n');
  else content = '';
  const calls = Array.isArray(r.toolCalls) ? ` [tool calls: ${JSON.stringify(r.toolCalls)}]` : '';
  const id = typeof r.toolCallId === 'string' ? ` (${r.toolCallId})` : '';
  return `[${role}${id}] ${content}${calls}`;
}
