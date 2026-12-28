import { createHash } from 'node:crypto';
import type { LaneNamer } from '@yuki/context';
import type { Db, RunTrace, TraceStore } from '@yuki/memory';
import { redactForgottenStates } from './forgotten-states.js';
import { laneTitle } from './mind2-queries.js';
import type { PromptRecord } from './mind2-contracts.js';

/** What replaces the messages of a prompt whose State named a node since forgotten. */
export const FORGOTTEN_PROMPT_TEXT = '[redacted: this prompt named something that was forgotten]';

/** The longest text kept per prompt message; longer ones are cut. */
export const PROMPT_TEXT_CHARS = 6000;
/** The most messages kept per prompt (the newest). */
export const PROMPT_MESSAGES = 120;

/** The run kinds whose prompts are kept: the ones that talk to someone. */
const CONVERSATION_KINDS = new Set(['chat', 'proactive']);

type RunRow = {
  id: string;
  kind: string;
  lane: string | null;
  person_id: string | null;
  started_at: string;
};

const cut = (t: string): string =>
  t.length > PROMPT_TEXT_CHARS ? `${t.slice(0, PROMPT_TEXT_CHARS)}…[cut]` : t;

/** One text part of a traced message, if it is one. */
function partText(p: unknown): string | undefined {
  if (typeof p !== 'object' || p === null) return undefined;
  const r = p as Record<string, unknown>;
  if (r.type === 'text' && typeof r.text === 'string') return r.text;
  if (r.type === 'image') return '[image]';
  return undefined;
}

/** A traced request message as role and text parts; undefined when it is not one. */
function asMessage(
  m: unknown,
): { role: PromptRecord['messages'][number]['role']; parts: string[] } | undefined {
  if (typeof m !== 'object' || m === null) return undefined;
  const r = m as Record<string, unknown>;
  const role = r.role;
  if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool')
    return undefined;
  const parts: string[] = [];
  if (typeof r.content === 'string') parts.push(r.content);
  else if (Array.isArray(r.content))
    for (const p of r.content) {
      const t = partText(p);
      if (t !== undefined) parts.push(t);
    }
  if (role === 'assistant' && Array.isArray(r.toolCalls)) {
    const names = r.toolCalls.flatMap((c: unknown) =>
      typeof c === 'object' && c !== null && typeof (c as { name?: unknown }).name === 'string'
        ? [(c as { name: string }).name]
        : [],
    );
    if (names.length > 0) parts.push(`[tool calls: ${names.join(', ')}]`);
  }
  return { role, parts };
}

/**
 * The prompt of a conversation run from its trace: its first model call of the run's
 * own purpose (what the model got before any tool step). The first system part (the
 * cached core) is kept once in `systems`; the rest follows in order.
 */
export function promptOfTrace(
  t: RunTrace,
  row: RunRow,
  laneName: LaneNamer,
  systems: Map<string, string>,
): PromptRecord | undefined {
  const call = t.llm.find((x) => x.purpose === t.purpose) ?? t.llm[0];
  if (!call) return undefined;
  let systemId: string | null = null;
  const messages: PromptRecord['messages'] = [];
  for (const raw of call.request) {
    const m = asMessage(raw);
    if (!m) continue;
    if (m.role === 'system' && systemId === null && m.parts.length > 0) {
      const core = m.parts[0] ?? '';
      systemId = `sys_${createHash('sha256').update(core).digest('hex').slice(0, 16)}`;
      if (!systems.has(systemId)) systems.set(systemId, core);
      for (const rest of m.parts.slice(1)) messages.push({ role: 'system', text: cut(rest) });
      continue;
    }
    messages.push({ role: m.role, text: cut(m.parts.join('\n')) });
  }
  return {
    runId: row.id,
    at: new Date(row.started_at).toISOString(),
    kind: row.kind,
    purpose: t.purpose,
    lane: row.lane,
    laneName: row.lane !== null ? laneTitle(laneName, row.lane) : null,
    personId: row.person_id,
    model: call.response?.model ?? null,
    inputTokens: call.response?.inputTokens ?? null,
    contextTokens: t.context?.totalTokens ?? null,
    layers: (t.context?.layers ?? []).map((l) => ({ layer: l.layer, tokens: l.tokens })),
    tools: call.toolNames,
    systemId,
    messages: messages.slice(-PROMPT_MESSAGES),
    visibility: t.visibility,
  };
}

/**
 * The prompts of the conversation runs among `rows`, with the system cores each kept
 * once. A prompt whose State named a node since forgotten is handed out without its
 * messages, as its State block is.
 */
export function promptsOfRuns(
  db: Db,
  rows: readonly RunRow[],
  traces: Pick<TraceStore, 'read'>,
  laneName: LaneNamer,
): { systems: Record<string, string>; items: PromptRecord[] } {
  const systems = new Map<string, string>();
  const items: PromptRecord[] = [];
  for (const r of rows) {
    if (!CONVERSATION_KINDS.has(r.kind)) continue;
    const t = traces.read(r.id, { kind: 'operator' });
    if (!t) continue;
    const p = promptOfTrace(t, r, laneName, systems);
    if (!p) continue;
    const named = t.state ? [{ text: '', items: t.state.items }] : [];
    const [checked] = redactForgottenStates(db, named);
    items.push(
      checked && checked.text !== ''
        ? { ...p, messages: [{ role: 'system', text: FORGOTTEN_PROMPT_TEXT }] }
        : p,
    );
  }
  // Only the cores the kept prompts still point at.
  const used = new Set(items.map((i) => i.systemId));
  return {
    systems: Object.fromEntries([...systems].filter(([k]) => used.has(k))),
    items,
  };
}
