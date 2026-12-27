import { z } from 'zod';
import { err, ok } from '@yuki/kernel';
import { dataBlock } from '@yuki/context';
import { defineTool, toolError, type AnyTool } from '@yuki/agent';
import type { CapabilityMind, MindNodeView } from '../mind-port.js';

const LIST_MAX = 12;

/** One compact line per node: id, type, title, status and due/delivered time. */
function lines(nodes: readonly MindNodeView[]): string {
  if (nodes.length === 0) return '(none)';
  const shown = nodes
    .slice(0, LIST_MAX)
    .map((n) =>
      [
        `- ${n.id} [${n.type}] ${n.title} (${n.status}`,
        n.dueAt ? `, due ${n.dueAt}` : '',
        n.deliveredAt ? `, delivered ${n.deliveredAt}` : '',
        ')',
      ].join(''),
    );
  if (nodes.length > LIST_MAX) shown.push(`… and ${String(nodes.length - LIST_MAX)} more`);
  return shown.join('\n');
}

/**
 * `my_mind` and `task_status`: read-only views of her mind through the run's
 * audience. Reading joins the label of what is shown into the run.
 */
export function myMindTools(deps: {
  mind: Pick<CapabilityMind, 'selfNow' | 'personNow'>;
}): AnyTool[] {
  return [
    defineTool({
      name: 'my_mind',
      description:
        'Look at your own mind: what you are focused on, results you found, what you could not do (gaps) and how your abilities are doing. Read-only.',
      schema: z.strictObject({}),
      timeoutMs: 5000,
      resultCap: 6000,
      execute(_args, ctx) {
        const self = deps.mind.selfNow(ctx.audience, ctx.clock.nowMs());
        if (!ctx.taint.join(self.label).ok)
          return Promise.resolve(err(toolError('not_allowed', 'this cannot be shown here')));
        const body = [
          'Focus:',
          lines(self.focus),
          'Results:',
          lines(self.results),
          'Gaps (what you could not do):',
          lines(self.gaps),
          'Abilities:',
          lines(self.capabilities),
        ].join('\n');
        return Promise.resolve(ok(dataBlock('tool', { kind: 'my_mind' }, body)));
      },
    }),
    defineTool({
      name: 'task_status',
      description:
        'Where your promises to the person you are talking to stand: what you promised, what is done and ready for them, what they are waiting on, and your open questions to them. Use it before saying whether something is done.',
      schema: z.strictObject({}),
      timeoutMs: 5000,
      resultCap: 6000,
      execute(_args, ctx) {
        const who = ctx.subject ?? ctx.turnAuthor;
        if (!who)
          return Promise.resolve(err(toolError('person_required', 'nobody to look this up for')));
        const now = deps.mind.personNow(who.id, ctx.audience, ctx.clock.nowMs());
        if (!ctx.taint.join(now.label).ok)
          return Promise.resolve(err(toolError('not_allowed', 'this cannot be shown here')));
        const body = [
          `With ${who.name}:`,
          'Promises:',
          lines(now.commitments),
          'Ready or delivered:',
          lines(now.deliverables),
          'Your open questions:',
          lines(now.asks),
        ].join('\n');
        return Promise.resolve(ok(dataBlock('tool', { kind: 'task_status' }, body)));
      },
    }),
  ];
}
