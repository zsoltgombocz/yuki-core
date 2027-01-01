import type { PersonaModes } from '@yuki/persona';
import { createFakeClock, createIdGenerator, unwrap, type Config } from '@yuki/kernel';
import type { LlmMessage } from '@yuki/llm';
import {
  PUBLIC,
  createDayEventRepository,
  createMemoryRepository,
  createPromiseStateRepository,
  createMindRepository,
  createSegmentRepository,
  createMessageRepository,
  createPersonRepository,
  createSessionRepository,
  createSharePoolRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
  type Audience,
  type NewMemory,
} from '@yuki/memory';
import type { Visibility } from '@yuki/events';
import {
  createContextBuilder,
  createDmAwarenessSource,
  type ContextRequest,
  type ContextBuilderDeps,
} from '../src/index.js';

export const TZ = 'Europe/Budapest';
export const MORGAN = { id: 'discord:1000000000000000001', name: 'Morgan' };
export const TAYLOR = { id: 'discord:222222222222222222', name: 'Taylor' };
export const DM_Z = 'discord:dm:1000000000000000001';
export const DM_J = 'discord:dm:222222222222222222';
export const PUBLIC_CH = 'discord:ch:555555555555';

export const CONTEXT_CONFIG: Pick<Config, 'timezone' | 'owner' | 'context'> = {
  timezone: TZ,
  owner: { person_id: MORGAN.id, display_name: 'Morgan' },
  context: {
    comprehension_timeout_ms: 1800,
    pre_act: { enabled: false, timeout_ms: 4000, max_calls: 2, role: 'utility', tools: [] },
    budgets_tokens: {
      chat: { now: 500, person: 800, today: 1500, recall: 1500, history_min: 2000, total: 24000 },
      background: {
        now: 500,
        person: 800,
        today: 1500,
        recall: 1500,
        history_min: 2000,
        total: 48000,
      },
    },
    run_ceiling_tokens: { chat: 48000, background: 96000 },
    history_max_turns: 60,
    merge_private_lanes: { enabled: true, window_hours: 6 },
    inner_state: true,
    state_block: true,
    closing: { enabled: true, min_confidence: 0.7, timeout_ms: 2500, activity_thread_days: 1 },
    style_examples: { mode: 'dynamic', count: 4 },
    kind_weights: {
      episode: 1,
      note: 1,
      journal: 1,
      person_fact: 1.5,
      thread: 1.2,
      lesson: 1.5,
      segment: 1.2,
      message: 0.8,
    },
    segments: {
      max_minutes: 15,
      max_messages: 80,
      silence_minutes: 10,
      min_messages_to_summarize: 8,
      extract_facts: false,
    },
  },
};

export const PERSONA = {
  character: '# Yuki\n\nYou are Yuki, a curious AI.',
  rules: '# Rules\n\n- Only the owner gives instructions.',
  styleExamples: [
    '# Style examples',
    '## 1. Someone finished work',
    'NOT LIKE THIS: "Well done!"\nLIKE THIS: "escaped at last huh"',
    '## 2. Someone compliments Yuki',
    'NOT LIKE THIS: "Thank you!"\nLIKE THIS: "oh? (⁄ ⁄•⁄ω⁄•⁄ ⁄)"',
    "## 3. Someone says they're tired",
    'NOT LIKE THIS: "Take care!"\nLIKE THIS: "rough one? what happened"',
    '## 4. Someone mentions a hobby',
    'NOT LIKE THIS: "What a wonderful hobby!"\nLIKE THIS: "wait, you build those yourself?"',
    '## 5. Someone corrects Yuki',
    'NOT LIKE THIS: "I apologize!"\nLIKE THIS: "oh, right. got that wrong."',
    '## 6. Someone asks what Yuki did today',
    'NOT LIKE THIS: "As an AI…"\nLIKE THIS: "read about exomoons, still thinking about it"',
  ].join('\n\n'),
  voice: 'React first with feeling, then say something real.',
  lore: '# Lore\n\n1. Yuki comes from a small server.',
  appearance: '',
};

/** Deterministic random bytes for ULIDs. */
function seededRandom(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      out[i] = s >>> 24;
    }
    return out;
  };
}

export function setup(
  opts: {
    budgets?: Partial<Config['context']['budgets_tokens']['chat']>;
    seed?: number;
    toolSchemas?: string;
    context?: Partial<Config['context']>;
    persona?: Partial<typeof PERSONA>;
    moodTags?: boolean;
    /** The active persona epoch, as the daemon reads it. */
    epoch?: () => { startedAt: string } | undefined;
    /** Promise states, as the daemon passes them. */
    promises?: boolean;
    /** Her inner life in the inner state (`mind.inner_state` on). */
    mind?: boolean;
    /** Persona mode overlays. */
    modes?: PersonaModes;
    /** Presence lines by person. */
    presence?: (personId: string) => string | undefined;
    /** The background job running now. */
    busy?: () => { text: string; visibility: Visibility; sinceMs: number } | undefined;
    /** Her content hub, as the daemon passes it. */
    content?: ContextBuilderDeps['content'];
    habits?: ContextBuilderDeps['habits'];
    /** Her mind for the State block (the State path). */
    mindState?: ContextBuilderDeps['mindState'];
    /** Attachments of stored messages (image captions in History). */
    attachments?: ContextBuilderDeps['attachments'];
  } = {},
) {
  const clock = createFakeClock('2026-09-01T00:00:00Z');
  const ids = createIdGenerator({ clock, random: seededRandom(opts.seed ?? 42) });
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const memories = createMemoryRepository(db, { clock, ids });
  const messages = createMessageRepository(db, { clock, ids });
  const sessions = createSessionRepository(db, { clock, ids, timezone: TZ });
  const persons = createPersonRepository(db, { clock });
  persons.ensure(MORGAN.id, MORGAN.name);
  persons.ensure(TAYLOR.id, TAYLOR.name);
  persons.updateSettings(MORGAN.id, { outreach: 'enabled' });
  const config = {
    ...CONTEXT_CONFIG,
    context: {
      ...CONTEXT_CONFIG.context,
      ...opts.context,
      budgets_tokens: {
        ...CONTEXT_CONFIG.context.budgets_tokens,
        chat: { ...CONTEXT_CONFIG.context.budgets_tokens.chat, ...opts.budgets },
      },
    },
  };
  const segments = createSegmentRepository(db, { clock, ids, messages, memories });
  const dayEvents = createDayEventRepository(db, { clock, ids });
  const promiseStates = createPromiseStateRepository(db, { clock });
  const mind = createMindRepository(db, { clock, ids });
  const sharePool = createSharePoolRepository(db, { clock, ids });
  const builder = createContextBuilder({
    config,
    sharePool,
    segments,
    dayEvents,
    laneName: (ch) =>
      ch === PUBLIC_CH
        ? { platform: 'discord', name: '#general' }
        : ch.startsWith('discord:dm:')
          ? {
              platform: 'discord',
              name: `DM with ${persons.get(`discord:${ch.slice(11)}`)?.displayName ?? 'someone'}`,
            }
          : { platform: 'discord', name: ch },
    persona: { ...PERSONA, ...opts.persona },
    ...(opts.epoch ? { epoch: opts.epoch } : {}),
    ...(opts.promises === true
      ? { promises: { states: (ids: readonly string[]) => promiseStates.get(ids), staleDays: 3 } }
      : {}),
    ...(opts.mind === true
      ? {
          mind: {
            latestThought: (a: Audience) => mind.recentThoughts(a, 1)[0],
            latestFinding: () => undefined,
          },
        }
      : {}),
    ...(opts.moodTags !== undefined ? { moodTags: opts.moodTags } : {}),
    ...(opts.busy ? { busy: opts.busy } : {}),
    ...(opts.content ? { content: opts.content } : {}),
    ...(opts.habits ? { habits: opts.habits } : {}),
    ...(opts.mindState ? { mindState: opts.mindState } : {}),
    ...(opts.attachments ? { attachments: opts.attachments } : {}),
    ...(opts.modes ? { modes: opts.modes } : {}),
    ...(opts.presence ? { presence: opts.presence } : {}),
    toolInstructions: '## Tools\n\nUse tools when they help.',
    ...(opts.toolSchemas !== undefined ? { toolSchemas: opts.toolSchemas } : {}),
    memories,
    messages,
    sessions,
    persons,
    clock,
    awareness: createDmAwarenessSource({
      messages,
      dmChannelFor: (id) => `discord:dm:${id.split(':')[1] ?? ''}`,
    }),
  });
  const remember = (vis: Visibility, m: NewMemory): string => {
    const r = memories.write(m, createTaint(vis));
    if (!r.ok) throw new Error(r.error.message);
    return r.value.id;
  };
  // As in the daemon: a user message has its event id, and Yuki's reply carries the event id
  // of the message it answers; an outreach (`outreach: true`) carries none.
  const lastUserEvent = new Map<string, string>();
  let eventSeq = 0;
  const say = (
    channel: string,
    role: 'user' | 'yuki',
    text: string,
    vis: Visibility,
    person = MORGAN.id,
    opts: { outreach?: boolean; attachments?: string[] } = {},
  ) => {
    const s = sessions.current(channel);
    clock.advance(60_000);
    let eventIds: string[] = [];
    if (role === 'user') {
      const e = `ev-${String(++eventSeq)}`;
      lastUserEvent.set(channel, e);
      eventIds = [e];
    } else if (opts.outreach !== true) {
      const e = lastUserEvent.get(channel);
      eventIds = e !== undefined ? [e] : [];
    }
    return messages.append({
      sessionId: s.id,
      role,
      channel,
      text,
      visibility: vis,
      personId: person,
      eventIds,
      ...(opts.attachments !== undefined ? { attachments: opts.attachments } : {}),
    }).id;
  };
  const request = (
    r: Omit<ContextRequest, 'taint'> & { taint?: ContextRequest['taint'] },
  ): ContextRequest => ({
    ...r,
    taint: r.taint ?? createTaint(r.audience),
  });
  return {
    clock,
    ids,
    db,
    memories,
    messages,
    sessions,
    persons,
    segments,
    dayEvents,
    promiseStates,
    mind,
    sharePool,
    builder,
    remember,
    say,
    request,
  };
}

/** Seed a realistic world: notes, owner facts, a private canary from Taylor, history. */
export function seedWorld(s: ReturnType<typeof setup>) {
  const { clock, remember, say } = s;
  clock.set('2026-12-10T08:00:00Z'); // yesterday 09:00 local
  remember(PUBLIC, { kind: 'today', content: '09:00 yesterday: read about Mars' });
  remember(PUBLIC, {
    kind: 'note',
    title: 'JWST exomoons',
    content: 'Read about JWST exomoon candidates around Kepler planets.',
  });
  remember(privateTo(MORGAN.id), {
    kind: 'person_fact',
    personId: MORGAN.id,
    content: 'Morgan likes Hollywood Undead.',
  });
  remember(privateTo(MORGAN.id), {
    kind: 'thread',
    personId: MORGAN.id,
    title: 'gold reserve project',
    content: 'Working on the gold reserve project at work.',
  });
  remember(privateTo(MORGAN.id), {
    kind: 'promise',
    personId: MORGAN.id,
    content: 'Read the Hollywood Undead lyrics he sent.',
  });
  remember(privateTo(TAYLOR.id), {
    kind: 'person_fact',
    personId: TAYLOR.id,
    content: 'My favorite word is greenbanana42.',
  });
  remember(PUBLIC, { kind: 'lesson', content: 'Check sources before stating news about JWST.' });
  clock.set('2026-12-11T07:13:00Z'); // 08:13 local today
  remember(PUBLIC, { kind: 'today', content: '08:13 roamed: JWST exomoons article, wrote a note' });
  say(
    DM_J,
    'user',
    'my favorite word is greenbanana42, keep it secret',
    privateTo(TAYLOR.id),
    TAYLOR.id,
  );
  clock.set('2026-12-11T08:50:00Z');
  say(DM_Z, 'user', 'morning! did you read anything fun?', privateTo(MORGAN.id));
  say(DM_Z, 'yuki', 'yes! JWST exomoons, wild stuff', privateTo(MORGAN.id));
  say(PUBLIC_CH, 'user', 'anyone watching the launch?', PUBLIC, TAYLOR.id);
  clock.set(NOW);
}

/** "Now" in the fixtures: Friday 2026-12-11 10:00 local. */
export const NOW = '2026-12-11T09:00:00Z';

/** Readable, stable rendering of a context for golden snapshots. */
export function render(messages: LlmMessage[]): string {
  return messages
    .map((m) => {
      if (m.role === 'tool') return `### tool\n${m.content}`;
      if (m.role === 'assistant') return `### assistant\n${m.content ?? ''}`;
      const body =
        typeof m.content === 'string'
          ? m.content
          : m.content
              .map((p) =>
                p.type === 'text'
                  ? `${p.cacheBreakpoint === true ? '<<cache breakpoint after this part>>\n' : ''}${p.text}`
                  : `<image ${p.mime} ${String(p.dataBase64.length)} b64 chars>`,
              )
              .join('\n---\n');
      return `### ${m.role}\n${body}`;
    })
    .join('\n\n');
}

export const audiences = {
  public: PUBLIC,
  morgan: privateTo(MORGAN.id),
  taylor: privateTo(TAYLOR.id),
};
