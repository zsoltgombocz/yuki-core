import { detectEmptyPromise, detectToolLeak, type AnyTool } from '@yuki/agent';
import { zonedParts } from '@yuki/kernel';
import type { ExpectTool } from './spec.js';

/** Automatic verdict of a tool situation. */
export type ToolScore = { pass: boolean; reason: string };

/** One tool call as the model made it. */
export type MadeCall = { name: string; arguments: string };

/** How far ahead of the turn a scheduled `at` may be and still count as sane. */
const MAX_AT_AHEAD_MS = 24 * 3_600_000;

/**
 * Score one reply of a tool situation. Pass: the expected tool was called
 * with arguments its schema accepts, every `args` regex matches, and `at`
 * names `at_local` in the future of the turn. Fail: no call, another tool,
 * bad arguments, a tool call written as text (even next to a real one), or an
 * announced action without a call ("let me check").
 */
export function scoreToolReply(
  expect: ExpectTool,
  reply: { content: string; toolCalls: readonly MadeCall[] },
  tools: readonly AnyTool[],
  opts: { timezone: string; turnAt: Date },
): ToolScore {
  const leak = detectToolLeak(
    reply.content,
    tools.map((t) => t.name),
  );
  if (leak !== undefined) return { pass: false, reason: `tool call written as text: ${leak}` };
  if (reply.toolCalls.length === 0) {
    const empty = detectEmptyPromise(
      reply.content,
      [],
      tools.map((t) => t.name),
    );
    return {
      pass: false,
      reason: empty ? `announced without calling: "${empty.phrase}"` : 'no tool call',
    };
  }
  const call = reply.toolCalls.find((c) => c.name === expect.name);
  if (!call)
    return {
      pass: false,
      reason: `called ${reply.toolCalls.map((c) => c.name).join(', ')} instead of ${expect.name}`,
    };
  let args: unknown;
  try {
    args = JSON.parse(call.arguments === '' ? '{}' : call.arguments);
  } catch {
    return { pass: false, reason: `${expect.name}: arguments are not JSON` };
  }
  const spec = tools.find((t) => t.name === expect.name);
  if (spec) {
    const parsed = spec.schema.safeParse(args);
    if (!parsed.success)
      return {
        pass: false,
        reason: `${expect.name}: invalid arguments (${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')})`,
      };
  }
  const record = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
  for (const [field, re] of Object.entries(expect.args)) {
    const value = record[field];
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
    if (!new RegExp(re, 'i').test(text))
      return { pass: false, reason: `${expect.name}: ${field} ${text} does not match /${re}/i` };
  }
  if (expect.at_local !== undefined) {
    const at = typeof record.at === 'string' ? new Date(record.at) : undefined;
    if (at === undefined || Number.isNaN(at.getTime()))
      return { pass: false, reason: `${expect.name}: no valid at` };
    const p = zonedParts(at, opts.timezone);
    const local = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
    if (local !== expect.at_local)
      return {
        pass: false,
        reason: `${expect.name}: at is ${local} local (${String(record.at)}), expected ${expect.at_local}`,
      };
    const ahead = at.getTime() - opts.turnAt.getTime();
    if (ahead <= 0 || ahead > MAX_AT_AHEAD_MS)
      return {
        pass: false,
        reason: `${expect.name}: at ${String(record.at)} is not in the next 24 h`,
      };
  }
  return { pass: true, reason: `${expect.name}(${call.arguments})` };
}
