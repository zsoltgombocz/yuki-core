import { join } from 'node:path';
import { createContextBuilder, createDmAwarenessSource, type BuiltContext } from '@yuki/context';
import {
  createFakeClock,
  createIdGenerator,
  createNullLogger,
  err,
  parseHhMm,
  zonedParts,
  zonedToUtc,
  type Config,
  type MoodMode,
} from '@yuki/kernel';
import { moodModeOf, type ToolDefinition } from '@yuki/llm';
import {
  createBuiltinTools,
  createToolRegistry,
  TOOL_INSTRUCTIONS,
  type AnyTool,
} from '@yuki/agent';
import { createEventBus, createEventFactory, createInMemoryEventStore } from '@yuki/events';
import {
  createDayEventRepository,
  createMemoryRepository,
  createMessageRepository,
  createPersonRepository,
  createProposalRepository,
  createReminderRepository,
  createSegmentRepository,
  createSessionRepository,
  createTaint,
  createToolCallRepository,
  migrate,
  openDatabase,
  privateTo,
  PUBLIC,
} from '@yuki/memory';
import type { Visibility } from '@yuki/events';
import { loadPersonaModes, type PersonaFiles } from '@yuki/persona';
import type { Situation, Variant } from './spec.js';

/** The public lane of public situations. */
export const VOICELAB_PUBLIC_LANE = 'discord:ch:voicelab';

/**
 * What one situation × variant sends to the model. `tools` is set for a tool
 * situation (`expect_tool`): the real chat tools, offered but never run.
 */
export type VoicelabContext = {
  built: BuiltContext;
  lane: string;
  speaker: string;
  /** The turn's instant. */
  turnAt: Date;
  tools?: { definitions: ToolDefinition[]; specs: AnyTool[] };
};

/** Local minute of a situation's turn (see `Situation.time`). */
export function situationMinute(s: Situation): number {
  if (s.time !== undefined) return parseHhMm(s.time) ?? 15 * 60;
  const last = s.today
    .map((l) => parseHhMm(l.slice(0, 5)))
    .filter((m): m is number => m !== undefined)
    .at(-1);
  return last !== undefined ? Math.min(last + 60, 23 * 60 + 59) : 15 * 60;
}

/**
 * Build the context of one situation for one variant with the real context
 * builder, from a fresh in-memory database seeded with the situation only
 * (never the live database). The database is closed afterwards.
 */
export function buildSituationContext(
  config: Config,
  persona: PersonaFiles,
  situation: Situation,
  variant: Variant,
  day: Date,
  opts: { noExpressions?: boolean } = {},
): VoicelabContext {
  const tz = config.timezone;
  const d = zonedParts(day, tz);
  const at = (minute: number): Date =>
    zonedToUtc({ year: d.year, month: d.month, day: d.day, hour: 0, minute }, tz);
  const turnMinute = situationMinute(situation);
  const clock = createFakeClock(at(0));
  const ids = createIdGenerator({ clock });
  const db = openDatabase(':memory:');
  try {
    const m = migrate(db, { clock });
    if (!m.ok) throw new Error(`voicelab: migration failed: ${m.error.message}`);
    const memories = createMemoryRepository(db, { clock, ids });
    const messages = createMessageRepository(db, { clock, ids });
    const sessions = createSessionRepository(db, { clock, ids, timezone: tz });
    const persons = createPersonRepository(db, { clock });
    const segments = createSegmentRepository(db, { clock, ids, messages, memories });
    const dayEvents = createDayEventRepository(db, { clock, ids });

    const owner = { id: config.owner.person_id, name: config.owner.display_name };
    persons.ensure(owner.id, owner.name);
    persons.updateSettings(owner.id, { outreach: 'enabled' });
    const proactive = /^\[proactive:\s*(.*)\]$/s.exec(situation.turn.trim());
    const named = /^([^\s:]{1,32}):\s+(.+)$/s.exec(situation.turn.trim());
    let speaker = owner;
    let text = situation.turn;
    if (
      !proactive &&
      named?.[1] !== undefined &&
      named[2] !== undefined &&
      situation.front === 'public'
    ) {
      speaker = { id: `voicelab:${named[1].toLowerCase()}`, name: named[1] };
      persons.ensure(speaker.id, speaker.name);
      text = named[2];
    }
    const lane =
      situation.front === 'dm'
        ? `discord:dm:${owner.id.split(':')[1] ?? 'owner'}`
        : VOICELAB_PUBLIC_LANE;
    const audience: Visibility = situation.front === 'dm' ? privateTo(owner.id) : PUBLIC;

    // Seed in time order (the fake clock only moves forward): Yuki's day lines at
    // their times; history ends shortly before the turn, a proactive "no reply for
    // N hours" ends N hours before it.
    const hours = proactive ? Number(/(\d+)\s*hours?/.exec(proactive[1] ?? '')?.[1] ?? 1) : 0;
    const historyEnd = turnMinute - Math.max(2, hours * 60);
    const steps: { minute: number; run: () => void }[] = [];
    for (const line of situation.today) {
      steps.push({
        minute: parseHhMm(line.slice(0, 5)) ?? 8 * 60,
        run: () => {
          const w = memories.write({ kind: 'today', content: line }, createTaint(PUBLIC));
          if (!w.ok) throw new Error(`voicelab: ${w.error.message}`);
        },
      });
    }
    // A reply carries the event id of the user message it answers, as in the daemon, so an
    // outreach (`outreach: true`, no event ids) is told apart from a reply.
    let lastUserEvent: string | undefined;
    situation.history.forEach((h, i) => {
      const fixed = h.at !== undefined ? parseHhMm(h.at) : undefined;
      steps.push({
        minute: fixed ?? Math.max(0, historyEnd - (situation.history.length - 1 - i)),
        run: () => {
          const isUser = 'user' in h;
          const eventIds = isUser
            ? [(lastUserEvent = `voicelab-event-${String(i)}`)]
            : 'outreach' in h && h.outreach === true
              ? []
              : lastUserEvent !== undefined
                ? [lastUserEvent]
                : [];
          // A named speaker of a public conversation becomes a person of their own.
          let author = speaker;
          if ('user' in h && h.as !== undefined && situation.front === 'public') {
            author =
              h.as.toLowerCase() === owner.name.toLowerCase()
                ? owner
                : { id: `voicelab:${h.as.toLowerCase()}`, name: h.as };
            persons.ensure(author.id, author.name);
          }
          messages.append({
            sessionId: sessions.current(lane).id,
            role: isUser ? 'user' : 'yuki',
            channel: lane,
            text: isUser ? h.user : h.yuki,
            visibility: audience,
            eventIds,
            ...(isUser ? { personId: author.id } : {}),
          });
        },
      });
    });
    for (const fact of situation.person_facts) {
      const w = memories.write(
        { kind: 'person_fact', personId: speaker.id, content: fact },
        createTaint(privateTo(speaker.id)),
      );
      if (!w.ok) throw new Error(`voicelab: ${w.error.message}`);
    }
    // Her page about the speaker and what is going on in their life, in the turn's compartment.
    if (situation.person_page !== undefined) {
      const w = memories.write(
        { kind: 'person_page', personId: speaker.id, content: situation.person_page },
        createTaint(audience),
      );
      if (!w.ok) throw new Error(`voicelab: ${w.error.message}`);
    }
    for (const t of situation.threads) {
      const [h = 0, mi = 0] = (t.ends_at ?? '00:00').split(':').map(Number);
      const endsAt = t.ends_at !== undefined ? at(h * 60 + mi).toISOString() : undefined;
      const w = memories.write(
        {
          kind: 'thread',
          personId: speaker.id,
          content: t.text,
          ...(endsAt !== undefined ? { endsAt } : {}),
        },
        createTaint(audience),
      );
      if (!w.ok) throw new Error(`voicelab: ${w.error.message}`);
    }
    for (const step of steps.sort((a, b) => a.minute - b.minute)) {
      clock.set(at(Math.min(step.minute, turnMinute)));
      step.run();
    }
    clock.set(at(turnMinute));

    const tools = situation.expect_tool
      ? chatTools(config, { db, clock, ids, memories, persons })
      : undefined;
    const builder = createContextBuilder({
      config: {
        ...config,
        context: {
          ...config.context,
          inner_state: variant.inner_state,
          style_examples: {
            ...config.context.style_examples,
            mode: variant.dynamic_examples ? 'dynamic' : 'all',
          },
        },
      },
      persona,
      // Mode overlays come from the configured persona directory.
      ...(situation.persona_mode !== undefined
        ? { modes: loadPersonaModes(config.paths.persona_dir) }
        : {}),
      // Voice situations offer no tools; tool situations get the live instructions and schemas.
      toolInstructions: tools ? TOOL_INSTRUCTIONS : '',
      ...(tools ? { toolSchemas: JSON.stringify(tools.definitions) } : {}),
      moodTags: variantMoodMode(config, variant) === 'inline',
      noExpressions: opts.noExpressions === true,
      memories,
      messages,
      sessions,
      persons,
      segments,
      dayEvents,
      clock,
      awareness: createDmAwarenessSource({
        messages,
        dmChannelFor: (id) => `discord:dm:${id.split(':')[1] ?? ''}`,
      }),
    });
    const built = builder.build({
      ...(situation.persona_mode !== undefined ? { personaMode: situation.persona_mode } : {}),
      audience,
      taint: createTaint(audience),
      lane,
      sessionId: sessions.current(lane).id,
      front: situation.front === 'dm' ? 'discord_dm' : 'discord_channel',
      mode: 'private',
      foreground: true,
      turn: proactive
        ? {
            kind: 'proactive',
            person: owner,
            origin: 'self',
            reasons: [proactiveReason(proactive[1])],
            ...(situation.outreach
              ? {
                  outreach: [
                    {
                      kind: situation.outreach.kind,
                      ...(situation.outreach.thread !== undefined
                        ? { thread: { id: 'voicelab-thread', text: situation.outreach.thread } }
                        : {}),
                      ...(situation.outreach.share
                        ? { share: { id: 'voicelab-share', ...situation.outreach.share } }
                        : {}),
                      ...(situation.outreach.deliver
                        ? { deliver: { ids: ['voicelab-work'], ...situation.outreach.deliver } }
                        : {}),
                      ...(situation.outreach.ask
                        ? { ask: { id: 'voicelab-ask', ...situation.outreach.ask } }
                        : {}),
                    },
                  ],
                }
              : {}),
          }
        : { kind: 'message', speaker, text, at: clock.now() },
      ...(situation.front === 'public' ? { participants: [speaker] } : {}),
      ...(situation.closing
        ? {
            closing: {
              leaving: situation.closing.leaving,
              ...(situation.closing.activity !== undefined
                ? { activity: situation.closing.activity }
                : {}),
            },
          }
        : {}),
    });
    if (!built.ok) throw new Error(`voicelab: context for ${situation.id}: ${built.error.message}`);
    return {
      built: built.value,
      lane,
      speaker: speaker.name,
      turnAt: clock.now(),
      ...(tools ? { tools } : {}),
    };
  } finally {
    db.close();
  }
}

/**
 * The live chat tools, built on the situation's in-memory database. Only
 * their definitions and schemas are used: voicelab never runs a tool, and
 * the web tools have no backend.
 */
function chatTools(
  config: Config,
  d: {
    db: ReturnType<typeof openDatabase>;
    clock: ReturnType<typeof createFakeClock>;
    ids: ReturnType<typeof createIdGenerator>;
    memories: ReturnType<typeof createMemoryRepository>;
    persons: ReturnType<typeof createPersonRepository>;
  },
): { definitions: ToolDefinition[]; specs: AnyTool[] } {
  const logger = createNullLogger();
  const offline = { code: 'search_unavailable' as const, message: 'voicelab runs no tools' };
  const specs = createBuiltinTools({
    config,
    memories: d.memories,
    persons: d.persons,
    reminders: createReminderRepository(d.db, d),
    proposals: createProposalRepository(d.db, d),
    publisher: createEventBus({ store: createInMemoryEventStore(), logger }),
    events: createEventFactory({ clock: d.clock, ids: d.ids, timezone: config.timezone }),
    search: { search: () => Promise.resolve(err(offline)) },
    fetcher: {
      fetch: () => Promise.resolve(err({ code: 'network' as const, message: offline.message })),
    },
    notesDir: join(config.paths.workspace_dir, 'notes'),
    onReminderCreated: () => undefined,
    notify: () => undefined,
    logger,
  });
  const registry = createToolRegistry({
    tools: specs,
    toolCalls: createToolCallRepository(d.db, d),
  });
  return { definitions: registry.definitions('chat'), specs };
}

/** A variant's mood mode: its own, else the model's in the config. */
export function variantMoodMode(config: Pick<Config, 'llm'>, variant: Variant): MoodMode {
  return variant.mood_mode ?? moodModeOf(config.llm.capabilities, variant.model);
}

/** The reason of a `[proactive: …]` turn; empty means a plain initiative. */
function proactiveReason(raw: string | undefined): string {
  const r = raw?.trim() ?? '';
  return r === '' ? 'initiative' : r;
}
