import { z } from 'zod';
import {
  err,
  formatHhMm,
  ok,
  parseHhMm,
  startOfLocalDay,
  type ChannelId,
  type PersonId,
} from '@yuki/kernel';
import { dataBlock, defaultLaneNamer, visibilityAttr, type LaneNamer } from '@yuki/context';
import type { MessageRecord, MessageRepository, SessionRepository } from '@yuki/memory';
import { defineTool, toolError, type AnyTool } from '../tool.js';
import type { BuiltinDeps } from './deps.js';

/** Most messages one lookup returns. */
export const CONVERSATION_LOOKUP_LIMIT = 80;
/** Longest message text in a lookup result. */
const MESSAGE_CHARS = 400;

/** What `conversation_lookup` reads. */
export type ConversationDeps = {
  messages: Pick<MessageRepository, 'listParticipated'>;
  sessions: Pick<SessionRepository, 'listOpen'>;
  laneName?: LaneNamer;
  nameOf: (id: PersonId | null) => string;
  /** The persona's own name in speaker labels (default Yuki). */
  selfName?: string;
  /** The active persona epoch: the persona's own lines before it are not shown verbatim. */
  epoch?: () => { startedAt: string } | undefined;
};

/** conversation_lookup: earlier messages of conversations the speaker took part in. */
export function conversationTools(
  deps: Pick<BuiltinDeps, 'config'> & { conversations?: ConversationDeps },
): AnyTool[] {
  const conv = deps.conversations;
  if (!conv) return [];
  const laneName = conv.laneName ?? defaultLaneNamer;
  const tz = deps.config.timezone;
  return [
    defineTool({
      name: 'conversation_lookup',
      description:
        'Read earlier messages of conversations the person you are talking to took part in (any channel you may show here). Use it when they refer to something said elsewhere or earlier today and it is not in your context.',
      schema: z.strictObject({
        channel: z
          .string()
          .max(100)
          .optional()
          .describe('Channel name (e.g. "#general") or id. Default: all.'),
        since: z
          .string()
          .max(40)
          .optional()
          .describe('"HH:MM" today, or an ISO time. Default: start of today.'),
      }),
      runKinds: ['chat'],
      timeoutMs: 5000,
      resultCap: 9000,
      execute(args, ctx) {
        const speaker = ctx.turnAuthor;
        if (!speaker)
          return Promise.resolve(err(toolError('no_speaker', 'there is no one to look up for')));
        const now = ctx.clock.now();
        let since = startOfLocalDay(now, tz);
        if (args.since !== undefined) {
          const minutes = parseHhMm(args.since);
          if (minutes !== undefined) since = new Date(since.getTime() + minutes * 60_000);
          else if (!Number.isNaN(Date.parse(args.since))) since = new Date(args.since);
          else
            return Promise.resolve(
              err(toolError('invalid_since', 'since must be HH:MM or an ISO time')),
            );
        }
        // The live window (this lane's current session) is already in your context.
        const live = conv.sessions
          .listOpen()
          .filter((s) => s.channel === ctx.lane)
          .map((s) => s.id);
        let rows = conv.messages.listParticipated(ctx.audience, {
          participant: speaker.id,
          since: since.toISOString(),
          excludeSessions: live,
          limit: 1000,
        });
        if (args.channel !== undefined) {
          const want = args.channel.trim().toLowerCase().replace(/^#/, '');
          rows = rows.filter((m) => {
            const n = laneName(m.channel).name.toLowerCase().replace(/^#/, '');
            return m.channel.toLowerCase() === want || n === want || m.channel.endsWith(`:${want}`);
          });
        }
        const truncated = rows.length > CONVERSATION_LOOKUP_LIMIT;
        rows = rows.slice(-CONVERSATION_LOOKUP_LIMIT);
        for (const m of rows) {
          const j = ctx.taint.join(m.visibility);
          if (!j.ok) return Promise.resolve(err(toolError('taint_error', j.error.message)));
        }
        if (rows.length === 0) return Promise.resolve(ok('No messages found.'));
        const cutoff = conv.epoch?.()?.startedAt;
        const byLane = new Map<ChannelId, MessageRecord[]>();
        for (const m of rows) byLane.set(m.channel, [...(byLane.get(m.channel) ?? []), m]);
        const blocks = [...byLane].map(([channel, msgs]) => {
          const lane = laneName(channel);
          const first = msgs[0];
          return dataBlock(
            'conversation',
            {
              channel: `${lane.platform} ${lane.name}`,
              visibility: first ? visibilityAttr(first.visibility) : '',
            },
            msgs
              .map((m) => {
                const who = m.role === 'yuki' ? (conv.selfName ?? 'Yuki') : conv.nameOf(m.personId);
                // An earlier persona's words would prime the current one: say only that it replied.
                const old = m.role === 'yuki' && cutoff !== undefined && m.ts < cutoff;
                const text = old
                  ? '(a reply from before the persona change, not shown)'
                  : m.text.length > MESSAGE_CHARS
                    ? `${m.text.slice(0, MESSAGE_CHARS)}…`
                    : m.text;
                return `${formatHhMm(new Date(m.ts), tz)} ${who}: ${text}`;
              })
              .join('\n'),
          );
        });
        return Promise.resolve(
          ok(
            `${truncated ? `(older messages left out; showing the newest ${String(CONVERSATION_LOOKUP_LIMIT)})\n` : ''}${blocks.join('\n')}`,
          ),
        );
      },
    }),
  ];
}
