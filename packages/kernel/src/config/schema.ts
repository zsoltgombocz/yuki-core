import { isIP } from 'node:net';
import { Cron } from 'croner';
import { z } from 'zod';
import { isValidTimeZone, parseHhMm } from '../time.js';

/** Model roles. */
export const MODEL_ROLES = ['chat', 'background', 'utility', 'vision'] as const;
/** A model role. */
export type ModelRole = (typeof MODEL_ROLES)[number];

/** Attention modes. */
export const MODES = ['private', 'stream', 'quiet'] as const;

/** The senses a percept can come from (today's fronts and the ones still to come). */
export const PERCEPT_SOURCES = [
  'discord_text',
  'discord_dm',
  'web_talk',
  'voice',
  'twitch_chat',
  'vision',
  'timer',
  'tool',
] as const;

/** What the loop may decide to do (the owner can mute or slow each kind). */
export const MIND_ACTION_KINDS = [
  'deliver',
  'reach_out',
  'ask_owner',
  'research',
  'commitment_step',
  'project_step',
  'content_step',
  'habit',
  'draw',
  'write',
  'rest',
  'wake_at',
] as const;

/** Per-sense handling: how long a burst is gathered, how fast it may come, guard and context. */
const sourcePolicySchema = z.strictObject({
  /** Messages of one person in one lane within this window become one turn (default: the global window). */
  aggregation_window_ms: z.number().int().min(0).max(60_000).optional(),
  /** Turns per person per minute that get an answer; more are kept as context only (unset: no limit). */
  rate_per_minute: z.number().int().positive().nullable().optional(),
  /** `per_clause`: the output guard checks a streamed reply clause by clause (voice). */
  guard_profile: z.enum(['standard', 'per_clause']).optional(),
  /** `lean`: a smaller context for a fast spoken answer. */
  context_profile: z.enum(['full', 'lean']).optional(),
  /** Stream the reply as it is written, checked clause by clause (default: on for `web_talk` and `voice`). */
  stream: z.boolean().optional(),
});
/** An attention mode. */
export type Mode = (typeof MODES)[number];

/** Reasoning effort per role. */
export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'] as const;
/** A reasoning effort level. */
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** Memory kinds that recall can return, with default weights. */
export const DEFAULT_KIND_WEIGHTS = {
  episode: 1.0,
  note: 1.0,
  journal: 1.0,
  person_fact: 1.5,
  thread: 1.2,
  lesson: 1.5,
  segment: 1.2,
  message: 0.8,
} as const;

/** True for a valid 5-field cron expression. */
export function isValidCron(expr: string): boolean {
  if (expr.trim().split(/\s+/).length !== 5) return false;
  try {
    new Cron(expr, { paused: true });
    return true;
  } catch {
    return false;
  }
}

const envName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]*$/, 'must be an environment variable name (UPPER_SNAKE_CASE)');
/**
 * Addresses the API and the web platform may bind to: one IP address of the
 * host, never a wildcard or a host name. How the host is
 * reached (VPN, reverse proxy, SSH tunnel) is the operator's choice.
 */
export function isAllowedApiHost(host: string): boolean {
  if (isIP(host) === 0) return false;
  return host !== '0.0.0.0' && !/^[0:]+$/.test(host) && host !== '::';
}

/** True for a loopback address (doctor warns about any other bind). */
export function isLoopbackHost(host: string): boolean {
  return host.startsWith('127.') || host === '::1';
}

const cron = z.string().refine(isValidCron, 'invalid 5-field cron expression');
const hhmm = z.string().refine((s) => parseHhMm(s) !== undefined, 'must be HH:MM (00:00–23:59)');
const snowflake = z.string().regex(/^\d{5,25}$/, 'must be a Discord id (digits)');
const personId = z.string().regex(/^[a-z]+:[^\s:]+$/, 'must be "<platform>:<id>"');
const modelId = z.string().min(1);
const ratio = z.number().min(0).max(1);
const ttl = z.number().int().positive().nullable();

/**
 * One model role: its model, fallback chain and sampling.
 * Sampling values are sent to every model of the chain; a provider that does
 * not support a parameter ignores it (OpenRouter drops unsupported ones).
 */
const roleConfig = (defaultTemperature: number) =>
  z.strictObject({
    model: modelId,
    fallback: z.array(modelId).default([]),
    temperature: z.number().min(0).max(2).default(defaultTemperature),
    /** `null` or absent: not sent. Some models (recent Claude) reject top_p together with temperature. */
    top_p: z.number().gt(0).max(1).nullable().default(null),
    presence_penalty: z.number().min(-2).max(2).nullable().default(null),
    frequency_penalty: z.number().min(-2).max(2).nullable().default(null),
    /** Absent or `null`: not sent (OpenRouter passes it to providers that support it). */
    min_p: z.number().min(0).max(1).nullable().optional(),
    repetition_penalty: z.number().gt(0).max(2).nullable().optional(),
  });

/** How a model's reply gets its mood. */
export const MOOD_MODES = ['inline', 'post_classify'] as const;
/** A mood mode. */
export type MoodMode = (typeof MOOD_MODES)[number];

/** OpenRouter quantization levels (provider routing). */
export const QUANTIZATIONS = [
  'int4',
  'int8',
  'fp4',
  'fp6',
  'fp8',
  'fp16',
  'bf16',
  'fp32',
  'unknown',
] as const;

/**
 * Per-model sampling overrides: they win over the role's values;
 * a value set on the request itself wins over both.
 */
export const modelSamplingSchema = z.strictObject({
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().gt(0).max(1).optional(),
  min_p: z.number().min(0).max(1).optional(),
  repetition_penalty: z.number().gt(0).max(2).optional(),
});

/** OpenRouter provider routing of one model. */
export const providerRoutingSchema = z.strictObject({
  /** Providers to try, in order (OpenRouter slugs, e.g. `deepinfra`). */
  order: z.array(z.string().min(1)).min(1).optional(),
  /** `false`: only the providers in `order`; the call fails rather than going elsewhere. */
  allow_fallbacks: z.boolean().default(true),
  /** Only endpoints serving one of these quantizations. */
  quantizations: z.array(z.enum(QUANTIZATIONS)).min(1).optional(),
  /**
   * Only endpoints that support every parameter sent. Unset: on whenever the
   * request carries tools, so an endpoint without function calling never
   * silently drops them. Applies only to models with a `provider` entry.
   */
  require_parameters: z.boolean().optional(),
});
/** Provider routing of one model. */
export type ProviderRouting = z.infer<typeof providerRoutingSchema>;

const price = z.strictObject({
  input_per_mtok: z.number().nonnegative(),
  output_per_mtok: z.number().nonnegative(),
  cached_input_per_mtok: z.number().nonnegative().optional(),
});

/** Per-layer token budgets of one role. */
function layerBudgets(total: number) {
  return z
    .strictObject({
      now: z.number().int().positive().default(600),
      person: z.number().int().positive().default(1500),
      today: z.number().int().positive().default(1500),
      recall: z.number().int().positive().default(2500),
      history_min: z.number().int().positive().default(4000),
      total: z.number().int().positive().default(total),
    })
    .refine((b) => b.now + b.person + b.today + b.recall + b.history_min <= b.total, {
      error: 'now + person + today + recall + history_min must not exceed total',
    });
}

/**
 * How she takes part in a room (a text channel or a voice channel). `addressed` (default): she
 * answers when mentioned or replied to (in voice: every listened speaker). `group`: the room is
 * the unit of attention; she joins when it fits, within the limits below.
 */
/**
 * How she takes part when several people talk. A voice room talks faster than a text
 * channel, so it gets shorter gaps and more turns by default.
 */
const conversationConfigWith = (d: { minGap: number; maxTurns: number; lull: number }) =>
  z
    .strictObject({
      mode: z.enum(['addressed', 'group']).default('addressed'),
      /** Other names she answers to as a word (her persona name always counts). */
      aliases: z.array(z.string().trim().min(2).max(40)).max(10).default([]),
      /** Who counts as in the room: wrote within this many minutes. */
      active_window_minutes: z.number().int().positive().max(240).default(15),
      /** At least this long between two of her turns in the channel. */
      min_gap_seconds: z.number().int().nonnegative().max(3600).default(d.minGap),
      /** At most this many of her turns in any 10 minutes (being called by name is always answered). */
      max_turns_per_10min: z.number().int().positive().max(60).default(d.maxTurns),
      /** A busy room that goes quiet this long may get one turn from her (0: never). */
      lull_after_seconds: z.number().int().nonnegative().max(3600).default(d.lull),
      /** After this many turns in a row to the same person, she turns to the room. */
      fairness_last_turns: z.number().int().positive().max(10).default(3),
    })
    .prefault({});

const conversationConfig = conversationConfigWith({ minGap: 45, maxTurns: 4, lull: 120 });
/** A voice room: seconds between turns, not most of a minute. */
const voiceConversationConfig = conversationConfigWith({ minGap: 5, maxTurns: 20, lull: 30 });

/** A voice channel she may join. Public: everyone in the server can hear what is said there. */
const voiceChannelConfig = z
  .strictObject({
    id: snowflake,
    /** Shown in Today and Recall lines, e.g. `lounge` → `discord voice lounge`. */
    name: z.string().min(1).max(60).optional(),
    visibility: z.enum(['public', 'private']).default('public'),
    audience: z.array(personId).optional(),
  })
  .refine((c) => c.visibility === 'public' || (c.audience?.length ?? 0) > 0, {
    error: 'private voice channels need a non-empty audience',
    path: ['audience'],
  });

const channelConfig = z
  .strictObject({
    id: snowflake,
    /** Shown in Today and Recall lines, e.g. `general` → `discord #general`. */
    name: z.string().min(1).max(60).optional(),
    visibility: z.enum(['public', 'private']).default('public'),
    audience: z.array(personId).optional(),
    require_mention: z.boolean().default(true),
    /** How she takes part (see the conversation settings above). */
    conversation: conversationConfig,
    /** Whether she may start a conversation here on her own (off by default). */
    proactive: z
      .strictObject({
        enabled: z.boolean().default(false),
        /** Silence: the channel had no message for this long. */
        after_silence_minutes: z.number().int().positive().max(10_080).default(120),
        /** Between two of her self-initiated messages here. */
        min_gap_minutes: z.number().int().nonnegative().max(10_080).default(180),
        /** Per local day. */
        max_per_day: z.number().int().nonnegative().max(48).default(3),
        /** Chance per check (every 15 minutes) that a silent channel gets one. */
        probability: ratio.default(0.3),
        /** Her message was the last and nobody answered this long: one follow-up (null: never). */
        continuation_after_minutes: z.number().int().positive().max(1440).nullable().default(45),
      })
      .prefault({}),
    /** A persona mode overlay for this channel (`persona_dir/mode-<name>.md`), e.g. `stream`. */
    persona_mode: z
      .string()
      .regex(/^[a-z][a-z0-9_-]{0,30}$/)
      .optional(),
  })
  .refine((c) => c.visibility === 'public' || (c.audience?.length ?? 0) > 0, {
    error: 'private channels need a non-empty audience',
    path: ['audience'],
  });

/** The configuration schema. Unknown keys are rejected everywhere. */
/**
 * Output filter profiles when the config names none; a config that names some
 * gets these for the kinds it leaves out.
 */
export const DEFAULT_FILTER_PROFILES: Record<
  string,
  { topics: boolean; platform_rules: string[]; on_hit: 'rewrite' | 'deflect' | 'hold' | 'log' }
> = {
  discord_dm: { topics: false, platform_rules: [], on_hit: 'rewrite' },
  web_chat: { topics: false, platform_rules: [], on_hit: 'rewrite' },
  discord_channel: { topics: true, platform_rules: [], on_hit: 'rewrite' },
  social_x: {
    topics: true,
    platform_rules: [
      'hate or harassment',
      'sexual content',
      'self-harm',
      'dangerous acts',
      'misleading health or medical claims',
      'minors',
      'spam or engagement bait',
      'impersonation',
    ],
    on_hit: 'hold',
  },
  video: {
    topics: true,
    platform_rules: [
      'hate or harassment',
      'sexual content',
      'self-harm',
      'dangerous challenges or acts',
      'misleading health or medical claims',
      'minors',
    ],
    on_hit: 'rewrite',
  },
};

/** Whether a person (`discord:<id>`) may DM her under the DM policy (the owner always may). */
export function dmAllowed(
  dm: { allowed: 'owner_only' | 'allowlist' | 'everyone'; allowlist: readonly string[] },
  ownerId: string,
  personId: string,
): boolean {
  if (personId === ownerId || dm.allowed === 'everyone') return true;
  return dm.allowed === 'allowlist' && dm.allowlist.some((id) => `discord:${id}` === personId);
}

export const configSchema = z
  .strictObject({
    timezone: z.string().refine(isValidTimeZone, 'unknown IANA time zone'),
    owner: z.strictObject({
      person_id: personId,
      display_name: z.string().min(1),
    }),
    log: z
      .strictObject({
        level: z
          .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'])
          .default('info'),
      })
      .prefault({}),

    discord: z.strictObject({
      enabled: z.boolean().default(true),
      token_env: envName,
      /** Who may write to her in DMs, and what everyone else gets. */
      dm: z
        .strictObject({
          /** owner_only | allowlist (the owner plus `allowlist`) | everyone. The owner is always allowed. */
          allowed: z.enum(['owner_only', 'allowlist', 'everyone']).default('owner_only'),
          /** Discord user ids allowed with `allowlist`. */
          allowlist: z.array(snowflake).default([]),
          /** A channel to point others to (`{channel}` in a line becomes its mention). */
          redirect_channel_id: snowflake.optional(),
          /**
           * Lines in her voice for someone who may not DM her: one is sent, at most once a day
           * per person, with no model call; nothing they wrote is stored.
           */
          redirect_lines: z
            .array(z.string().trim().min(1).max(300))
            .min(1)
            .max(20)
            .default(["I don't chat in DMs, sorry! Find me on the server instead."]),
        })
        .prefault({}),
      channels: z.array(channelConfig).default([]),
      /**
       * Presence awareness (off by default): what members are playing, streaming or listening
       * to, kept in memory only, without times. Needs the presence and members intents.
       */
      presence: z
        .strictObject({
          enabled: z.boolean().default(false),
          /**
           * For people she knows (enough messages with her, or a page about them), what they
           * play, stream or listen to is remembered by the day (never times), summed up as
           * facts, and something new can become a spark.
           */
          remember: z
            .strictObject({
              enabled: z.boolean().default(true),
              /** She knows someone after this many messages from them (or a page about them). */
              min_messages: z.number().int().nonnegative().default(20),
              /** Days kept; older days are deleted. */
              keep_days: z.number().int().positive().max(365).default(30),
              /** A fact is written once something was seen on this many days. */
              fact_after_days: z.number().int().positive().max(30).default(3),
            })
            .prefault({}),
        })
        .prefault({}),
      /**
       * Discord voice channels (off by default): she joins when someone allowed summons her,
       * hears the people she listens to through the streaming transcriber and answers in her
       * voice. Needs the voice states intent and the Connect and Speak permissions.
       */
      voice: z
        .strictObject({
          enabled: z.boolean().default(false),
          /** The voice channels she may join, each with who can hear what is said there. */
          channels: z.array(voiceChannelConfig).default([]),
          /** Discord user ids besides the owner who may summon her and send her away. */
          summoners: z.array(snowflake).default([]),
          /** She leaves on her own after this many minutes without anyone speaking (0: never). */
          idle_leave_minutes: z.number().int().nonnegative().max(1440).default(10),
          /**
           * Whose speech she transcribes: `owner_only`, `allowlist` (the owner plus
           * `listen_allowlist`) or `everyone_in_channel`. Nobody else's audio is decoded.
           */
          listen_to: z
            .enum(['owner_only', 'allowlist', 'everyone_in_channel'])
            .default('owner_only'),
          /** Discord user ids heard with `allowlist`. */
          listen_allowlist: z.array(snowflake).default([]),
          /** A listened person speaking this long while she talks cuts her off (barge-in). */
          barge_in_ms: z.number().int().min(0).max(5000).default(300),
          /**
           * What stops her when someone talks over her: `words` (default) only words
           * recognised from them that are not her own voice coming back through their
           * microphone; `audio` any sound from them lasting `barge_in_ms`.
           */
          barge_in: z.enum(['words', 'audio']).default('words'),
          /** A speaker's transcriber session closes after this much silence (it is billed while open). */
          speaker_idle_seconds: z.number().int().min(5).max(600).default(30),
          /** Sample rate the transcriber hears (raw PCM, mono, decoded from Discord's Opus). */
          stt_sample_rate: z.union([z.literal(16000), z.literal(48000)]).default(16000),
          /** How she takes part when several people talk (`group`: like a group text channel, faster). */
          conversation: voiceConversationConfig,
        })
        .prefault({}),
      log_channel_id: snowflake,
      alerts_channel_id: snowflake.optional(),
    }),

    llm: z
      .strictObject({
        provider: z.enum(['openrouter', 'fake']),
        api_key_env: envName,
        base_url: z.url(),
        // Below a few seconds every call would fail at once (a stray small number, e.g. a
        // code a password manager typed into the field, once stopped all calls for an hour).
        request_timeout_ms: z.number().int().min(5000).max(600_000).default(60_000),
        roles: z.strictObject({
          chat: roleConfig(0.95),
          background: roleConfig(0.7),
          utility: roleConfig(0.2),
          vision: roleConfig(0.2),
        }),
        capabilities: z
          .record(
            modelId,
            z.strictObject({
              /** The model accepts image input. */
              images: z.boolean().default(false),
              /** Context window in tokens (prompt + output), from the provider's model page. */
              max_context_tokens: z.number().int().positive().optional(),
              /** Largest completion; sent as `max_tokens` and kept free in the window. */
              max_output_tokens: z.number().int().positive().optional(),
              /**
               * Reasoning the model insists on: when `required`, a role
               * effort below `min_effort` (including `none`) is raised to it.
               */
              reasoning: z
                .strictObject({
                  required: z.boolean().default(false),
                  min_effort: z.enum(['minimal', 'low', 'medium', 'high']).default('low'),
                })
                .optional(),
              /** Sampling for this model, over the role's. */
              sampling: modelSamplingSchema.optional(),
              /**
               * `inline`: the model writes the `[mood: x]` tag itself. `post_classify`:
               * the tag instruction is left out and the utility model classifies the
               * mood from the finished reply. Absent: `inline`.
               */
              mood_mode: z.enum(MOOD_MODES).optional(),
              /** OpenRouter provider routing for this model. */
              provider: providerRoutingSchema.optional(),
            }),
          )
          .default({}),
        reasoning: z
          .strictObject({
            chat: z.enum(REASONING_EFFORTS).default('none'),
            background: z.enum(REASONING_EFFORTS).default('low'),
            utility: z.enum(REASONING_EFFORTS).default('none'),
            vision: z.enum(REASONING_EFFORTS).default('none'),
          })
          .prefault({}),
        prices: z.record(modelId, price).default({}),
        budget: z.strictObject({
          daily_usd: z.number().positive(),
          soft_ratio: ratio.default(0.8),
          on_exceeded: z.enum(['downgrade', 'pause_slow_loop', 'stop']).default('downgrade'),
          /**
           * The inner life (thought ticks, research, heartbeats) may use at most this
           * share of `daily_usd` per local day, so conversations are never starved.
           */
          inner_life_share: ratio.default(0.3),
        }),
      })
      .superRefine((llm, ctx) => {
        for (const role of MODEL_ROLES) {
          if (llm.roles[role].fallback.includes(llm.roles[role].model)) {
            ctx.addIssue({
              code: 'custom',
              path: ['roles', role, 'fallback'],
              message: 'fallback chain must not repeat the primary model',
            });
          }
        }
      }),

    orchestrator: z.strictObject({
      aggregation_window_ms: z.number().int().min(0).default(4000),
      /**
       * Per-sense policies over the built-in ones (web talk gathers 300 ms, voice 0 ms with a
       * per-clause guard and a lean context; Discord keeps the global window).
       */
      sources: z.partialRecord(z.enum(PERCEPT_SOURCES), sourcePolicySchema).default({}),
      /** A typing signal from the same person keeps the aggregation open this long (Discord sends one about every 10 s). */
      typing_hold_ms: z.number().int().min(0).default(10_000),
      /** Typing never keeps an aggregation open longer than this, counted from its latest message. */
      typing_max_ms: z.number().int().min(0).default(20_000),
      /** A burst (one aggregation, or a superseded turn plus later messages) spans at most this long from its first message. */
      burst_max_ms: z.number().int().min(0).default(60_000),
      /** A new message from the same person supersedes their running turn that has not started delivering. */
      supersede: z.boolean().default(true),
      lane_idle_close_minutes: z.number().int().positive().default(600),
      conversation_active_minutes: z.number().int().min(0).default(15),
      quiet_hours: z
        .strictObject({ start: hhmm, end: hhmm })
        .default({ start: '00:00', end: '06:00' }),
      proactive_min_gap_minutes: z.number().int().min(0).default(180),
      max_concurrent_lanes: z.number().int().positive().default(3),
      default_mode: z.enum(MODES).default('private'),
      ttl_seconds: z
        .strictObject({
          discord_dm: ttl.default(null),
          discord_channel_mention: ttl.default(1800),
          discord_channel: ttl.default(300),
          twitch_chat: ttl.default(60),
          twitch_chat_addressed: ttl.default(180),
          voice_utterance: ttl.default(10),
          enrichment: ttl.default(120),
        })
        .prefault({}),
    }),

    context: z
      .strictObject({
        /** Layer budgets per role; background runs get a larger total. */
        budgets_tokens: z
          .strictObject({
            chat: layerBudgets(40_000).prefault({}),
            background: layerBudgets(64_000).prefault({}),
          })
          .prefault({}),
        /** Cumulative model-input ceiling of one agent run. */
        run_ceiling_tokens: z
          .strictObject({
            chat: z.number().int().positive().default(48_000),
            background: z.number().int().positive().default(96_000),
          })
          .prefault({}),
        history_max_turns: z.number().int().positive().default(60),
        /**
         * A person's private lanes (their Discord DM, their talk page) shown as one
         * conversation: History also holds their messages of the person's other private lanes
         * from the last `window_hours`, each line marked with where it was said. Only lanes
         * private to that one person; replies still go where the message came from.
         */
        merge_private_lanes: z
          .strictObject({
            enabled: z.boolean().default(true),
            window_hours: z.number().positive().max(168).default(6),
          })
          .prefault({}),
        /**
         * The comprehension step (a quick reading of a private message against the State)
         * may take at most this long; past it the reply is written without it.
         */
        comprehension_timeout_ms: z.number().int().min(100).max(10_000).default(1800),
        /**
         * Her thinking before she answers: a model reads the message and may choose tools to
         * use first (look something up, or do what she was plainly asked), so the reply is
         * written with the results. It runs beside the context building; the tools keep their
         * own checks.
         */
        pre_act: z
          .strictObject({
            enabled: z.boolean().default(true),
            /** Past this the reply is written without it. */
            timeout_ms: z.number().int().min(500).max(15_000).default(4000),
            /** Tools run before one reply, at most. */
            max_calls: z.number().int().min(1).max(4).default(2),
            /** The model role that thinks (`utility` is quick and cheap). */
            role: z.enum(['utility', 'background']).default('utility'),
            /** The tools it may choose from (only those the turn is offered count). */
            tools: z
              .array(z.string().regex(/^[a-z_]{2,40}$/))
              .default([
                'x_search',
                'x_read',
                'x_my_posts',
                'web_search',
                'web_fetch',
                'my_mind',
                'task_status',
                'notes_list',
                'notes_read',
                'memory_search',
                'conversation_lookup',
                'schedule_list',
                'schedule_once',
                'music_now',
                'music_lookup',
                'music_listen',
                'content_list',
                'content_view',
                'content_propose',
                'image_generate',
                'voice_join',
                'voice_leave',
                'habit',
              ]),
          })
          .prefault({}),
        /** Inner state block before the final user turn; never trimmed. */
        inner_state: z.boolean().default(true),
        /**
         * One State block from her mind (what she promised and finished, what is going on,
         * what happened since the last talk, her own work and abilities) replaces the older
         * separate layers (Today, the promise and thread lists, "You and …", "About you lately").
         * Applies when the mind can be read; `false` switches back to the older layers.
         */
        state_block: z.boolean().default(true),
        /**
         * Closing classifier: a utility-model call per DM message, started with the
         * turn, decides whether the person is leaving. Below `min_confidence`, after `timeout_ms`
         * or on an error the turn counts as not leaving.
         */
        closing: z
          .strictObject({
            enabled: z.boolean().default(true),
            min_confidence: ratio.default(0.7),
            timeout_ms: z.number().int().positive().default(2500),
            /** Days an activity thread from a closing ("shower and GTA") stays open for follow-up. */
            activity_thread_days: z.number().positive().max(14).default(1),
          })
          .prefault({}),
        /** Style examples: a few per turn chosen to fit it, or the whole file in the core. */
        style_examples: z
          .strictObject({
            mode: z.enum(['dynamic', 'all']).default('dynamic'),
            /** Examples per turn in `dynamic` mode. */
            count: z.number().int().min(3).max(5).default(4),
          })
          .prefault({}),
        kind_weights: z
          .strictObject({
            episode: z.number().positive().default(DEFAULT_KIND_WEIGHTS.episode),
            note: z.number().positive().default(DEFAULT_KIND_WEIGHTS.note),
            journal: z.number().positive().default(DEFAULT_KIND_WEIGHTS.journal),
            person_fact: z.number().positive().default(DEFAULT_KIND_WEIGHTS.person_fact),
            thread: z.number().positive().default(DEFAULT_KIND_WEIGHTS.thread),
            lesson: z.number().positive().default(DEFAULT_KIND_WEIGHTS.lesson),
            segment: z.number().positive().default(DEFAULT_KIND_WEIGHTS.segment),
            message: z.number().positive().default(DEFAULT_KIND_WEIGHTS.message),
          })
          .prefault({}),
        /** Segment closing and summaries. */
        segments: z
          .strictObject({
            max_minutes: z.number().int().positive().default(15),
            max_messages: z.number().int().positive().default(80),
            silence_minutes: z.number().int().positive().default(10),
            min_messages_to_summarize: z.number().int().positive().default(8),
            /** Extract durable facts about the speakers of every closed segment (background role). */
            extract_facts: z.boolean().default(true),
          })
          .prefault({}),
      })
      .prefault({}),

    /** Owner-only run traces. */
    debug: z
      .strictObject({
        /** Write a trace of every agent run under `{data_dir}/traces`. */
        traces: z.boolean().default(true),
        trace_retention_days: z.number().int().positive().default(14),
        /** The chat model adds a short private rationale, stored only in the trace. */
        rationale: z.boolean().default(false),
      })
      .prefault({}),

    /** Fine-tune data export from voicelab ratings. */
    finetune: z
      .strictObject({
        /**
         * Models whose replies may become training data. Everything else is
         * skipped by the export. Anthropic models are refused: their outputs are
         * comparison only and never training data.
         */
        export_models: z
          .array(
            modelId.refine(
              (m) => !m.startsWith('anthropic/'),
              'Anthropic model outputs are never exported as training data',
            ),
          )
          .default([]),
      })
      .prefault({}),

    /** Log store, activity log entries and the read-only observability API. */
    observability: z
      .strictObject({
        /** Persist log events to `{data_dir}/logs/logs.db`. */
        log_store: z.boolean().default(true),
        log_retention_days: z.number().int().positive().default(14),
        /** Base URL of the separate viewer app; activity log lines then carry a deep link. */
        viewer_base_url: z.url().nullable().default(null),
        api: z
          .strictObject({
            enabled: z.boolean().default(false),
            /** One IP address of this host, loopback by default; never a wildcard. */
            host: z
              .string()
              .default('127.0.0.1')
              .refine(isAllowedApiHost, 'must be one IP address of this host, never a wildcard'),
            /** 0 picks a free port (tests). */
            port: z.number().int().min(0).max(65535).default(8787),
            /** Bearer token (at least 32 characters) from this environment variable. */
            token_env: z.string().default('YUKI_API_TOKEN'),
            rate_limit_per_minute: z.number().int().positive().default(120),
            max_page_size: z.number().int().positive().max(1000).default(200),
            max_response_bytes: z.number().int().positive().default(4_000_000),
            /** Live tail: concurrent streams. */
            max_streams: z.number().int().positive().default(4),
            /** Browser origins allowed by CORS (the viewer, if it calls the API from the browser). */
            cors_origins: z.array(z.url()).default([]),
            /** Longest export range in local days. */
            export_max_days: z.number().int().positive().max(366).default(31),
            /** Largest export document before compression. */
            export_max_bytes: z.number().int().positive().default(200_000_000),
          })
          .prefault({}),
      })
      .prefault({}),

    /**
     * The web platform yuki-web. `enabled` turns on the read-only API on
     * loopback for it; `yukictl web enable` installs it.
     */
    web: z
      .strictObject({
        enabled: z.boolean().default(false),
        bind: z
          .string()
          .default('127.0.0.1')
          .refine(isAllowedApiHost, 'must be one IP address of this host, never a wildcard'),
        port: z.number().int().min(1).max(65535).default(8790),
        /** yuki-web's own data dir (web.db, requests.db); root only checks and copies requests.db. */
        data_dir: z.string().min(1).default('/var/lib/yuki-web'),
        /** Root-owned results and persona history of admin requests, readable by yuki-web. */
        admin_dir: z.string().min(1).default('/var/lib/yuki-admin'),
      })
      .prefault({}),

    /**
     * The talk page: a separate public web app (yuki-public-web) where people log in with
     * Discord, write to her and her avatar answers. It reaches a listener of its own that serves
     * only the talk routes, with its own token; who is talking comes from the session a Discord
     * login opened, never from the app.
     */
    talk: z
      .strictObject({
        enabled: z.boolean().default(false),
        /**
         * The talk listener: only the talk routes, only with the talk token. It may listen on an
         * address of a private network (e.g. this host's Tailscale IP) so the talk app on another
         * host reaches it; firewall the port to that host. Never a wildcard.
         */
        listen: z
          .strictObject({
            host: z
              .string()
              .default('127.0.0.1')
              .refine(isAllowedApiHost, 'must be one IP address of this host, never a wildcard'),
            /** 0 picks a free port (tests). */
            port: z.number().int().min(0).max(65535).default(8792),
            /** Requests per minute from one address (the talk app is one address for all). */
            rate_limit_per_minute: z.number().int().positive().default(600),
            /** Live talk pages open at once. */
            max_streams: z.number().int().positive().max(500).default(32),
          })
          .prefault({}),
        /** The talk app's token (at least 32 characters) from this environment variable. */
        token_env: z.string().default('YUKI_TALK_TOKEN'),
        /**
         * The only Discord ids that may log in on the talk page (empty: nobody), each as the
         * person that Discord account is: the owner as the owner, someone she knows from Discord
         * as themselves, anyone else as a new person under their Discord name. Checked here,
         * never by the app. Removing an id ends its sessions after the restart that applies it.
         */
        discord_login: z.array(snowflake).default([]),
        /** Where the talk app is reached from outside (shown on the owner's sessions page). */
        public_url: z.url().nullable().default(null),
        /**
         * Messages a day (local day) an account the owner approved may send on the talk page.
         * The accounts in `discord_login` have no such limit.
         */
        free_messages_per_day: z.number().int().min(0).max(1000).default(20),
        /** Messages one session may send per minute (a stolen session cannot flood her). */
        messages_per_minute: z.number().int().min(1).max(120).default(10),
        /** Longest message accepted from the page, in characters. */
        max_message_chars: z.number().int().min(1).max(8000).default(2000),
        /** Messages the page shows when it opens. */
        history_limit: z.number().int().min(1).max(200).default(50),
      })
      .prefault({}),

    /**
     * Her voice, for every place that speaks or listens (the talk page, voice channels): text to
     * speech and speech to text, through the LLM provider (`openrouter`, request by request) or a
     * streaming vendor (`dashscope` or `deepgram` for speech, `deepgram` for listening) with its own key. Every
     * use is recorded with its cost; a live meter stops a voice session at its cap or when the
     * day's budget is spent.
     */
    voice: z
      .strictObject({
        /** Most one voice session (a call) may cost, in USD; null: only the day's budget. */
        session_cap_usd: z.number().positive().nullable().default(2),
        /**
         * Play the acknowledgement clip (`ack_clip`) when no audio of a spoken reply exists this
         * long after it started (stage behaviour only); null: off.
         */
        ack_after_ms: z.number().int().min(100).max(5000).nullable().default(null),
        /** A short pre-recorded clip in her voice, in the voice output format (persona-relative path). */
        ack_clip: z.string().min(1).nullable().default(null),
        /** Her speaking rate at speed 1, characters per second: decides what she said when cut off. */
        chars_per_second: z.number().min(5).max(40).default(15),
        /**
         * A spoken reply's first piece may end at a comma once it holds this many characters
         * (or at a sentence end, whichever comes first), so she starts speaking sooner; later
         * pieces end at sentence marks. Every piece is checked before it is spoken. 0: off.
         */
        first_chunk_min_chars: z.number().int().min(0).max(240).default(40),
        /** Audio format spoken into voice channels (`openrouter` speaks MP3 whatever is set here). */
        output: z
          .strictObject({
            encoding: z.enum(['pcm_s16le', 'opus', 'mp3']).default('pcm_s16le'),
            sample_rate: z.number().int().min(8000).max(48000).default(48000),
            channels: z.union([z.literal(1), z.literal(2)]).default(1),
          })
          .prefault({}),
        tts: z
          .strictObject({
            enabled: z.boolean().default(false),
            /**
             * `openrouter`: sentence by sentence through the LLM provider; `dashscope`: Alibaba
             * Model Studio's realtime WebSocket, audio while the reply is written (needs its key;
             * without it `openrouter` is used); `deepgram`: Deepgram Aura-2 over its WebSocket,
             * with the same key as listening (`stt.deepgram.api_key_env`).
             */
            provider: z.enum(['openrouter', 'dashscope', 'deepgram']).default('openrouter'),
            /** The streaming speech vendor (`provider: deepgram`); one key for listening and speech. */
            deepgram: z
              .strictObject({
                url: z
                  .string()
                  .regex(/^wss:\/\//)
                  .default('wss://api.deepgram.com/v1/speak'),
                /** Her voice: a Deepgram model id, e.g. `aura-2-thalia-en` (see Deepgram's voice list). */
                voice: z
                  .string()
                  .regex(/^[a-z0-9-]{3,80}$/)
                  .default('aura-2-thalia-en'),
                /** USD per 1,000 characters sent (Aura-2 pay as you go). */
                usd_per_1k_chars: z.number().nonnegative().default(0.03),
              })
              .prefault({}),
            /** The streaming speech vendor (`provider: dashscope`). */
            dashscope: z
              .strictObject({
                api_key_env: envName.default('DASHSCOPE_API_KEY'),
                /** The region's endpoint (international by default; a workspace host also works). */
                url: z
                  .string()
                  .regex(/^wss:\/\//)
                  .default('wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference'),
                /** Workspace id (`X-DashScope-WorkSpace`), or null. */
                workspace: z.string().min(1).max(120).nullable().default(null),
                model: z.string().min(1).default('qwen-audio-3.1-tts-flash'),
                voice: z.string().min(1).max(120).default('longanhuan_v3.1'),
                /** Language hint (`en`, `zh`, …), or null. */
                language: z
                  .string()
                  .regex(/^[a-z]{2}(-[a-z]{2,3})?$/)
                  .nullable()
                  .default(null),
                /** Billed USD per million input / output tokens (the finished task reports its tokens). */
                usd_per_million_input_tokens: z.number().nonnegative().default(0.23),
                usd_per_million_output_tokens: z.number().nonnegative().default(1.87),
                /** Estimated USD per 1,000 characters: the live meter, and the cost when no tokens come back. */
                usd_per_1k_chars: z.number().nonnegative().default(0.015),
              })
              .prefault({}),
            /** A text-to-speech model of the provider (its `/audio/speech` catalog). */
            model: z.string().min(1).default('qwen/qwen-audio-3.1-tts-flash'),
            /** The model's voice id (see the provider's voice list); null: the model's default. */
            voice: z.string().min(1).max(120).nullable().default(null),
            /** Speaking speed (1 normal). */
            speed: z.number().min(0.5).max(2).default(1),
            /**
             * Estimated USD per 1,000 characters spoken: the audio response carries no cost, so
             * this estimate is what is recorded. Check it against the provider's activity page.
             */
            usd_per_1k_chars: z.number().nonnegative().default(0.03),
            /** Longest piece spoken at once; a reply is split at sentence ends. */
            max_part_chars: z.number().int().min(40).max(1000).default(300),
            /** Give up on one piece after this long. */
            timeout_ms: z.number().int().min(1000).max(120_000).default(20_000),
          })
          .prefault({}),
        stt: z
          .strictObject({
            enabled: z.boolean().default(false),
            /**
             * `openrouter`: a whole recording through the LLM provider; `deepgram`: Deepgram Flux
             * streaming with end-of-turn detection (needs its key; without it `openrouter` is used).
             */
            provider: z.enum(['openrouter', 'deepgram']).default('openrouter'),
            /** The streaming listening vendor (`provider: deepgram`). */
            deepgram: z
              .strictObject({
                api_key_env: envName.default('DEEPGRAM_API_KEY'),
                url: z
                  .string()
                  .regex(/^wss:\/\//)
                  .default('wss://api.deepgram.com/v2/listen'),
                /** `flux-general-en`, or `flux-general-multi` (uses `stt.language` as a hint). */
                model: z.string().min(1).default('flux-general-en'),
                /** Confidence needed to end a turn (higher: fewer early cuts, a little later). */
                eot_threshold: z.number().min(0.5).max(1).default(0.7),
                /**
                 * Silence after which a turn ends anyway, however unsure the model is (lower: a
                 * faster answer after an unclear ending, but a long pause mid-thought ends the turn).
                 */
                eot_timeout_ms: z.number().int().min(500).max(60_000).default(2500),
                /** USD per streamed minute (billed per second, silence included). */
                usd_per_minute: z.number().nonnegative().default(0.0065),
              })
              .prefault({}),
            /** A transcription model of the provider (its `/audio/transcriptions` catalog). */
            model: z.string().min(1).default('openai/whisper-large-v3-turbo'),
            /** ISO-639-1 language hint ("en", "hu"); null: detected. */
            language: z
              .string()
              .regex(/^[a-z]{2}$/)
              .nullable()
              .default(null),
            /** Longest recording accepted, in seconds. */
            max_seconds: z.number().int().min(1).max(60).default(30),
            /** Recordings one talk session may send per minute. */
            per_minute: z.number().int().min(1).max(120).default(20),
            /** USD per minute of audio, recorded when the response reports no cost. */
            usd_per_minute: z.number().nonnegative().default(0.006),
            /** Give up on one recording after this long. */
            timeout_ms: z.number().int().min(1000).max(120_000).default(20_000),
          })
          .prefault({}),
      })
      .prefault({}),

    /** Expressions added by code to chat replies; needs `persona/expressions.yaml`. */
    expressions: z
      .strictObject({
        enabled: z.boolean().default(true),
        position: z.enum(['end', 'start']).default('end'),
        /** Expressions used in this many recent Yuki messages of the lane are not reused. */
        no_repeat_last: z.number().int().min(0).max(50).default(6),
      })
      .prefault({}),

    /** Output guard. Public channels require the n-gram check. */
    output_guard: z
      .strictObject({
        ngram: z.boolean().default(true),
        window_days: z.number().int().positive().default(30),
        /** A reply more similar than this to Yuki's previous reply in the lane is regenerated once; 1 disables. */
        repetition_threshold: z.number().min(0).max(1).default(0.8),
        /**
         * A reply longer than this many times the message it answers, and longer than
         * `length_min_chars`, is written again once, shorter (the shorter one goes out); 0 disables.
         */
        length_ratio: z.number().min(0).max(50).default(3),
        /** Below this many characters a reply is never too long. */
        length_min_chars: z.number().int().min(0).max(10_000).default(250),
        /** A message she starts herself longer than this is written again once, shorter; 0 disables. */
        proactive_max_chars: z.number().int().min(0).max(10_000).default(600),
        /**
         * The meaning check: a public output with a sentence this close in meaning to a private
         * memory is held. Needs semantic recall (`embeddings`); without its key it is off.
         */
        semantic: z
          .strictObject({
            enabled: z.boolean().default(true),
            /** Similarity (0-1) at which a sentence counts as retelling a private memory. */
            threshold: z.number().min(0.5).max(1).default(0.82),
          })
          .prefault({}),
      })
      .prefault({}),

    slowloop: z.strictObject({
      /**
       * On a stop or restart (an update), how long running background jobs may take to finish
       * before the daemon exits anyway; no new job starts meanwhile.
       */
      shutdown_grace_seconds: z.number().int().nonnegative().default(60),
      /** Duties of the scheduler (they run even when she chooses nothing). */
      duties: z
        .strictObject({
          outreach_check: z
            .strictObject({
              min_interval_minutes: z.number().int().positive().max(1440).default(30),
            })
            .prefault({}),
        })
        .prefault({}),
      /** Her background jobs (outreach check, promise steps, habits): who is offered and the balance. */
      heartbeat: z.strictObject({
        /** Hours since the last DM message before Yuki is offered to write to a person first. */
        initiative_min_hours: z.number().nonnegative(),
        /** Starting strengths of the built-in habits when they are first created; 0 starts one paused. */
        activity_weights: z
          .strictObject({
            reflect: z.number().nonnegative().default(3),
            people_threads: z.number().nonnegative().default(2),
            voice_check: z.number().nonnegative().default(0.5),
            connect_two_notes: z.number().nonnegative().default(1),
            my_day: z.number().nonnegative().default(1),
            own_question: z.number().nonnegative().default(1),
            creative: z.number().nonnegative().default(1),
          })
          .refine(
            (w) => Object.values(w).some((x) => x > 0),
            'at least one activity needs a weight',
          )
          .prefault({}),
        /**
         * Warn (activity log, status, doctor) when one kind of heartbeat (promise,
         * roam, inner, rest) takes more than this share of the last 24 hours.
         */
        imbalance_warn_share: ratio.default(0.7),
      }),
      /** How open promises take heartbeats and when a stuck one is asked about. */
      promises: z
        .strictObject({
          /** At most one heartbeat per promise in this many hours. */
          heartbeat_gap_hours: z.number().positive().default(6),
          /** Promise heartbeats take at most about this share of the last 24 hours' heartbeats. */
          heartbeat_max_share: ratio.default(0.34),
          /** After this many days without progress, the next conversation asks whether to keep or drop it. */
          stale_days: z.number().positive().default(3),
        })
        .prefault({}),
      /** Outreach kinds and the share pool. */
      outreach: z
        .strictObject({
          share_pool_days: z.number().positive().max(30).default(3),
          share_max_ratio: ratio.default(0.25),
          share_window: z.number().int().positive().max(20).default(4),
          /** From this many hours of silence the heartbeat leans towards a check-in (still her call). */
          checkin_after_hours: z.number().positive().default(6),
        })
        .prefault({}),
      nightly: z.strictObject({ cron }),
      weekly: z.strictObject({
        cron,
        /**
         * Near-duplicate merges: `propose` lists candidate pairs for the owner
         * (`yukictl merges`), `apply` merges them right away.
         */
        merge_mode: z.enum(['propose', 'apply']).default('propose'),
      }),
      /** Daily restic backup. */
      backup: z.strictObject({
        cron,
        /** Local SQLite backups kept in `{data_dir}/backups`. */
        keep_local_db: z.number().int().positive().default(14),
        /** Include attachment binaries in the export (metadata and captions always). */
        include_attachments: z.boolean().default(false),
        /** restic repositories; every target gets every snapshot. Empty: local backup only. */
        targets: z
          .array(
            z.strictObject({
              name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
              /** restic repository URL, e.g. `rest:https://homelab.tailnet:8000/yuki/`. */
              repository: z.string().min(1),
              /** Env var holding the restic password (never the value itself). */
              password_env: envName,
              /** Env var holding the rest-server `user:password`, if the repository needs one. */
              credentials_env: envName.optional(),
            }),
          )
          .default([])
          .refine(
            (t) => new Set(t.map((x) => x.name)).size === t.length,
            'target names must be unique',
          ),
        /** Weekly integrity check per target. */
        check: z
          .strictObject({
            cron: cron.default('40 4 * * 0'),
            read_data_subset: z
              .string()
              .regex(/^\d{1,3}(\.\d+)?%$/)
              .default('5%'),
          })
          .prefault({}),
        /** Monthly restore test. */
        restore_test: z.strictObject({ cron: cron.default('10 5 1 * *') }).prefault({}),
      }),
    }),

    /** The mind loop: her own curiosities, short thoughts between conversations, research. */
    /**
     * The one cognitive loop: stimuli (a conversation that paused, a finished job, a
     * deadline, a wake she set herself) each get one decision step; code checks the gates.
     */
    loop: z
      .strictObject({
        enabled: z.boolean().default(true),
        /** A wake she sets herself is clamped to this range (minutes). */
        wake_min_minutes: z.number().int().positive().default(20),
        wake_max_minutes: z.number().int().positive().default(90),
        /** With nothing else waiting, she wakes after this many minutes. */
        idle_wake_minutes: z.number().int().positive().default(60),
        /**
         * After this many hours without anything of her own (a habit, research, a project, a
         * drawing or text), a wake that is her own time: work for others and messages wait.
         * 0 turns it off.
         */
        own_time_hours: z.number().min(0).max(24).default(3),
        /** How many rejected actions may follow one another before the chain stops (logged). */
        chain_depth_max: z.number().int().min(1).max(10).default(2),
        /** Most stimuli kept waiting; the lowest priority, latest due go first (logged). */
        queue_max: z.number().int().positive().default(200),
        /** Minutes of quiet after a conversation before it is digested. */
        turn_digest_after_minutes: z.number().positive().default(3),
        /** A situation without a known end is assumed to last this long (marked estimated). */
        situation_default_hours: z.number().positive().default(2),
        /**
         * A situation without an end that nothing refreshed for this many hours is
         * closed; one that ended this long ago is closed too.
         */
        situation_stale_hours: z.number().positive().default(24),
        /**
         * A promise older than this (days since it was made or last confirmed) is
         * stale: the loop asks the owner whether it is still wanted before working on it.
         */
        stale_commitment_days: z.number().positive().default(7),
        /**
         * Finished work up to this many characters is handed over in full in her own
         * message; longer work is offered in a short line (what it is, one highlight)
         * and given when they want it.
         */
        deliver_full_max_chars: z.number().int().positive().default(500),
        /** Nodes of her mind one step sees. */
        working_set_k: z.number().int().positive().max(100).default(24),
        /**
         * A rejected action without a time it may run again (a failed executor, an unknown
         * action, a message not sent) comes back to her no sooner than this many minutes.
         */
        reject_backoff_minutes: z
          .number()
          .int()
          .min(1)
          .max(24 * 60)
          .default(20),
        /**
         * During quiet hours only urgent deadlines (P0/P1) and the owner's stimuli run; the
         * rest, idle wakes included, waits for the end of quiet hours.
         */
        night_slowdown: z.boolean().default(true),
        /** Days the step log (`mind_steps`) is kept. */
        steps_keep_days: z.number().int().positive().max(3650).default(30),
        /**
         * Retention of episodes (pointers to conversation moments): public ones go after
         * `public_keep_days`; private ones after `private_keep_days` (0: kept). An episode
         * another node is grounded on always stays.
         */
        episodes: z
          .strictObject({
            public_keep_days: z.number().int().positive().max(3650).default(14),
            private_keep_days: z.number().int().min(0).max(3650).default(0),
          })
          .prefault({}),
        /**
         * The owner's say per action kind: `muted` never runs, `slow` waits at least
         * `min_gap_minutes` between two. A setting, not a cap in code.
         */
        kinds: z
          .partialRecord(
            z.enum(MIND_ACTION_KINDS),
            z.strictObject({
              mode: z.enum(['normal', 'slow', 'muted']).default('normal'),
              min_gap_minutes: z.number().int().min(0).default(0),
            }),
          )
          .default({}),
      })
      .prefault({}),

    mind: z
      .strictObject({
        enabled: z.boolean().default(true),
        /** Show her latest thought and finding in the chat inner state. */
        inner_state: z.boolean().default(false),
        /** Minutes between thought ticks (outside quiet hours); must divide 60. */
        tick_minutes: z
          .number()
          .int()
          .refine((m) => m > 0 && m <= 60 && 60 % m === 0, 'must divide 60')
          .default(20),
        /** A lane she took part in within this many minutes is in the foreground. */
        foreground_minutes: z.number().positive().default(15),
        /** Minutes between ticks while a front is in the foreground; 0 pauses them. */
        foreground_tick_minutes: z.number().int().nonnegative().default(20),
        tick: z
          .strictObject({
            curiosities: z.number().int().positive().max(20).default(5),
            recent_thoughts: z.number().int().positive().max(20).default(5),
            daily_usd: z.number().nonnegative().default(0.2),
            max_per_day: z.number().int().nonnegative().default(60),
          })
          .prefault({}),
        itch: z.strictObject({ decay_per_day: ratio.default(0.93) }).prefault({}),
        curiosities: z
          .strictObject({
            max_open: z.number().int().positive().default(40),
            /**
             * At most this share of the open curiosities may be about herself (her own
             * curiosity, persona, inner states); beyond it a new one merges into the closest.
             */
            self_share: ratio.default(0.2),
          })
          .prefault({}),
        research: z
          .strictObject({
            itch_threshold: ratio.default(0.6),
            /**
             * Web-using runs (research or roam) per day at most; on top of that, at most
             * `web_slots_per_hour` per clock hour, whoever starts them, and none in quiet hours.
             */
            web_slots_per_day: z.number().int().nonnegative().default(10),
            /**
             * Web-using runs per clock hour. More than one lets a research that raised a
             * follow-up question go on at once instead of waiting for the next hour.
             */
            web_slots_per_hour: z.number().int().min(1).max(12).default(3),
            /** At least this share of the heartbeat's mind work is a discovery roam. */
            discovery_share: ratio.default(0.2),
          })
          .prefault({}),
        /** Her opinions: a change this large (or a new statement) is a major change. */
        opinion: z.strictObject({ major_delta: ratio.default(0.3) }).prefault({}),
        /** Her projects: things she works on across days. */
        projects: z
          .strictObject({ max_active: z.number().int().positive().max(10).default(3) })
          .prefault({}),
        /** After a major opinion change: how many linked nodes are looked at again (depth 1). */
        cascade: z
          .strictObject({ max_fanout: z.number().int().nonnegative().max(10).default(5) })
          .prefault({}),
        /** Her habits: routines as data (the built-ins replace the weighted inner activities). */
        habits: z
          .strictObject({
            /** Active habits at most. */
            max_active: z.number().int().positive().max(50).default(12),
            /** No habit takes more than this share of the heartbeats of 48 hours. */
            max_share: ratio.default(0.25),
          })
          .prefault({}),
        boredom: z
          .strictObject({
            drop_after: z.number().int().positive().default(3),
            max_topic_share: ratio.default(0.4),
          })
          .prefault({}),
        thoughts: z
          .strictObject({ keep_days: z.number().int().positive().default(90) })
          .prefault({}),
      })
      .prefault({}),
    /**
     * Semantic recall: her memories as vectors, so recall finds what is meant, not only the
     * same words. Off without the API key; every call is recorded with its cost.
     */
    embeddings: z
      .strictObject({
        enabled: z.boolean().default(true),
        /** An OpenAI-compatible embeddings endpoint. */
        base_url: z.url().default('https://api.openai.com/v1'),
        /** Environment variable holding its API key. */
        api_key_env: envName.default('OPENAI_API_KEY'),
        model: z.string().min(1).default('text-embedding-3-small'),
        /** Vector size asked for (smaller is cheaper to keep and compare). */
        dimensions: z.number().int().positive().max(3072).default(512),
        /** USD per million input tokens, for the cost record. */
        usd_per_mtok: z.number().nonnegative().default(0.02),
        /** Memories embedded per indexing run (every 10 minutes). */
        index_batch: z.number().int().positive().max(500).default(100),
        /** A semantic hit needs at least this cosine similarity. */
        min_similarity: z.number().min(0).max(1).default(0.35),
      })
      .prefault({}),
    /** Short-video productions: an accepted video idea becomes a reviewed script. */
    productions: z
      .strictObject({
        enabled: z.boolean().default(true),
        /** Model spend cap per production (all its runs); beyond it the production fails. */
        max_usd: z.number().positive().max(100).default(2),
        /** Revisions she makes on her own after a fact check or a filter, before it fails. */
        max_self_revisions: z.number().int().nonnegative().max(5).default(2),
        /** Minutes between checks for production work (stages run one at a time, outside quiet hours). */
        check_minutes: z.number().int().positive().max(60).default(10),
      })
      .prefault({}),
    /**
     * The content hub: she drafts posts, threads and replies; the owner approves a
     * version, posts it by hand and records the URL. Nothing is published by her.
     */
    content: z
      .strictObject({
        enabled: z.boolean().default(true),
        /** New ideas of her own a day (local day); the owner's own items do not count. */
        ideas_per_day: z.number().int().nonnegative().max(50).default(3),
        /** No new drafting while this many items wait for the owner's review. */
        max_waiting: z.number().int().positive().max(100).default(5),
        /** Model spend cap per item (every run on it); beyond it the item fails. */
        max_usd_per_item: z.number().positive().max(20).default(0.5),
        /** Revisions she makes on her own after failed checks, before the owner sees them. */
        max_self_revisions: z.number().int().nonnegative().max(5).default(2),
        /** Minutes between checks for content work (one step at a time, outside quiet hours). */
        check_minutes: z.number().int().positive().max(60).default(10),
      })
      .prefault({}),
    /**
     * Reading X (read-only, with the app's bearer token): posts that mention her or
     * answer her posts come in as percepts of a public lane; she may draft a reply the
     * owner approves and posts by hand. Her own posts' numbers come back as audience
     * data. Nothing is ever posted, liked, followed or sent from here. Off by default:
     * every read costs money (pay per use), under the daily budget and a monthly cap.
     */
    x: z
      .strictObject({
        enabled: z.boolean().default(false),
        /** Environment variable holding the app's bearer token (never in the config). */
        bearer_token_env: envName.default('X_BEARER_TOKEN'),
        /** Her account's handle on X, without the @. */
        handle: z
          .string()
          .regex(/^@?[A-Za-z0-9_]{1,15}$/, 'an X handle: letters, digits and _, at most 15')
          .transform((h) => h.replace(/^@/, ''))
          .optional(),
        /** Minutes between polls for mentions and replies (never in quiet hours). */
        poll_minutes: z.number().int().min(5).max(1440).default(30),
        /** Also read replies to her posts that do not name her (a recent search). */
        read_replies: z.boolean().default(true),
        /** Most posts one poll reads per timeline. */
        max_per_poll: z.number().int().min(5).max(100).default(20),
        /**
         * The month's cap for X reads in USD (calendar month, UTC). When the recorded
         * estimate reaches it, reading stops until the next month: the ability shows as
         * degraded and the owner's attention list says so.
         */
        monthly_usd_cap: z.number().positive().max(1000).default(10),
        /**
         * Price estimates per resource read (pay per use). Set them to what the
         * developer console says; owned reads may be cheaper than these defaults.
         */
        unit_prices: z
          .strictObject({
            post_read_usd: z.number().nonnegative().max(1).default(0.005),
            user_read_usd: z.number().nonnegative().max(1).default(0.01),
          })
          .prefault({}),
        /** Hours between readings of her published posts' public numbers. */
        metrics_hours: z.number().int().min(1).max(720).default(8),
        /** Published items are read back this many days after publication. */
        metrics_days: z.number().int().min(1).max(365).default(14),
        /**
         * Most accounts read from her own following list (`x_following`, at most once a local
         * day). Each account returned counts as a user read (`unit_prices.user_read_usd`).
         */
        following_max: z.number().int().min(1).max(5000).default(200),
        /** Hours between checks that read-in posts still exist (deleted ones are removed). */
        recheck_hours: z.number().int().min(1).max(720).default(24),
        /** Days a read-in post's text is kept (then only its id and status). */
        retention_days: z.number().int().min(1).max(365).default(30),
        /** Reply drafts she may start from mentions in a day (local day). */
        replies_per_day: z.number().int().nonnegative().max(50).default(5),
        /**
         * People never read into her mind or answered: X user ids (digits) or handles
         * (with or without @). Their posts are dropped, only the post id is kept.
         */
        opt_out: z
          .array(z.string().regex(/^(@?[A-Za-z0-9_]{1,15}|\d{1,20})$/))
          .max(1000)
          .default([]),
      })
      .prefault({})
      .superRefine((x, ctx) => {
        if (x.enabled && x.handle === undefined)
          ctx.addIssue({ code: 'custom', path: ['handle'], message: 'x.enabled needs x.handle' });
      }),
    /**
     * The output content filter: one layer every outgoing text passes (chat replies, her own
     * messages, video scripts), driven by data the owner keeps.
     */
    content_filter: z
      .strictObject({
        /**
         * An older blocklist file (one term per line, `[category]` headers); still read when set.
         * The blocklist now lives in `persona_dir/blocklist.yaml`.
         */
        blocklist_file: z.string().min(1).optional(),
        /** Topics to stay away from, in short words (checked where a profile has `topics`). */
        avoid_topics: z
          .array(
            z.strictObject({
              topic: z.string().trim().min(1).max(200),
              keywords: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
            }),
          )
          .max(30)
          .default([]),
        /** Lines in her voice sent instead of a reply that kept hitting a rule (one picked at random). */
        deflections: z
          .array(z.string().trim().min(1).max(300))
          .min(1)
          .max(20)
          .default(["Let's talk about something else."]),
        /**
         * One profile per kind of output: `discord_dm`, `discord_channel`, `video` (later voice
         * and stream). A kind without a profile gets the blocklist only, with rewrite.
         */
        profiles: z
          .record(
            z.string().regex(/^[a-z][a-z0-9_]{0,40}$/),
            z.strictObject({
              /** Check the avoid topics (one small model call per output). */
              topics: z.boolean().default(true),
              /** Platform rule categories, checked in the same call. */
              platform_rules: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
              /** rewrite (then deflect) | deflect | hold (nothing sent, the owner is told) | log. */
              on_hit: z.enum(['rewrite', 'deflect', 'hold', 'log']).default('rewrite'),
            }),
          )
          .default(DEFAULT_FILTER_PROFILES),
      })
      .prefault({}),
    perception: z.strictObject({
      max_image_bytes: z.number().int().positive(),
      allowed_mime: z.array(z.string().regex(/^image\/[a-z0-9.+-]+$/)).min(1),
      max_images_per_turn: z.number().int().positive(),
      retention_days: z.number().int().positive(),
    }),

    tools: z.strictObject({
      web_search: z.strictObject({
        provider: z.enum(['tavily', 'brave', 'none']),
        api_key_env: envName,
        max_results: z.number().int().positive().max(20).default(8),
      }),
      web_fetch: z.strictObject({
        max_bytes: z.number().int().positive(),
        timeout_ms: z.number().int().positive(),
        max_tokens_returned: z.number().int().positive(),
        /** PDFs (papers) are larger than pages. */
        max_pdf_bytes: z.number().int().positive().default(20_000_000),
        /** Pages of a PDF that are read. */
        max_pdf_pages: z.number().int().positive().default(60),
        /** Browser tier: `auto` renders only pages that need it. */
        render: z.enum(['auto', 'always', 'never']).default('auto'),
        /** `auto`: a tier-1 main text shorter than this is rendered with the browser. */
        min_text_chars: z.number().int().nonnegative().default(500),
      }),
      /** The browser service `yuki-browserd`. */
      browser: z
        .strictObject({
          socket: z.string().min(1).default('/run/yuki-browserd/browserd.sock'),
          page_timeout_ms: z.number().int().positive().default(30_000),
          max_page_bytes: z.number().int().positive().default(10_000_000),
          restart_after_pages: z.number().int().positive().default(50),
        })
        .prefault({}),
      shell: z.strictObject({
        socket: z.string().min(1),
        timeout_ms: z.number().int().positive(),
        max_output_bytes: z.number().int().positive(),
      }),
      /**
       * `image_generate`: pictures from an image-capable model on the same
       * provider, saved in her workspace media folder. Off by default (it costs
       * money per picture); every call goes through the budget guard.
       */
      image: z
        .strictObject({
          enabled: z.boolean().default(false),
          /** An OpenRouter model that answers with images. */
          model: modelId.default('google/gemini-2.5-flash-image'),
          /** The budget role the calls are counted under (and refused by). */
          role: z.enum(['chat', 'background', 'utility', 'vision']).default('background'),
          /** A larger returned picture is refused. */
          max_bytes: z.number().int().positive().default(10_000_000),
        })
        .prefault({}),
      /**
       * `download`: a media file or document from the web into her workspace
       * media folder, with the same address rules as `web_fetch`.
       */
      download: z
        .strictObject({
          max_bytes: z.number().int().positive().default(25_000_000),
          allowed_mime: z
            .array(z.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/))
            .min(1)
            .default([
              'image/png',
              'image/jpeg',
              'image/webp',
              'image/gif',
              'video/mp4',
              'video/webm',
              'audio/mpeg',
              'audio/ogg',
              'audio/wav',
              'application/pdf',
              'text/plain',
            ]),
        })
        .prefault({}),
      /**
       * Limits of her media folder: pictures made and files downloaded in any
       * 24 hours, and the folder's size. The budget guard applies besides.
       */
      media: z
        .strictObject({
          images_per_day: z.number().int().nonnegative().default(30),
          downloads_per_day: z.number().int().nonnegative().default(100),
          max_folder_mb: z.number().int().positive().default(500),
        })
        .prefault({}),
    }),

    /**
     * Music: what the owner listens to, read from their Last.fm scrobbles (an API
     * key only, no login). Private to the owner everywhere; off by default.
     */
    music: z
      .strictObject({
        enabled: z.boolean().default(false),
        /** Where the listening comes from (Last.fm is the only provider). */
        provider: z.enum(['lastfm']).default('lastfm'),
        /** Environment variable holding the Last.fm API key. */
        api_key_env: envName.default('LASTFM_API_KEY'),
        /** The owner's Last.fm user name (their scrobbles are read). */
        lastfm_user: z
          .string()
          .regex(/^[A-Za-z0-9_-]{2,40}$/)
          .nullable()
          .default(null),
        /** Minutes between two looks while the owner listens (or Discord shows them listening). */
        poll_minutes: z.number().int().min(2).max(180).default(10),
        /** Minutes between looks when nothing has played for a while. */
        idle_poll_minutes: z.number().int().min(5).max(720).default(30),
        /** Days of play counts kept (to tell a new artist from a favourite). */
        keep_days: z.number().int().min(1).max(365).default(30),
      })
      .prefault({}),

    paths: z.strictObject({
      data_dir: z.string().min(1),
      workspace_dir: z.string().min(1),
      /** Owner-authored persona files: root-owned, read-only to `yuki`, outside the code tree. */
      persona_dir: z.string().min(1).default('/etc/yuki/persona'),
      /** Owner-only live-session presets `*.yaml`, like the persona. */
      sessions_dir: z.string().min(1).default('/etc/yuki/sessions'),
    }),

    activity_log: z.strictObject({
      flush_interval_seconds: z.number().int().positive().default(300),
      max_message_chars: z.number().int().positive().max(2000).default(1900),
      /** At most one 💸 cost line per this many minutes (only when the spend changed). */
      cost_every_minutes: z.number().int().positive().default(60),
    }),
  })
  .superRefine((c, ctx) => {
    // The talk listener is a listener of its own, never the main API's address and port.
    if (
      c.talk.enabled &&
      c.talk.listen.port !== 0 &&
      c.talk.listen.port === c.observability.api.port &&
      c.talk.listen.host === c.observability.api.host
    )
      ctx.addIssue({
        code: 'custom',
        path: ['talk', 'listen', 'port'],
        message: 'the talk listener needs a port of its own',
      });
    // Owner decision: no public channel without the n-gram guard.
    if (!c.discord.enabled || c.output_guard.ngram) return;
    c.discord.channels.forEach((ch, i) => {
      if (ch.visibility === 'public')
        ctx.addIssue({
          code: 'custom',
          path: ['discord', 'channels', i, 'visibility'],
          message: 'a public channel needs output_guard.ngram: true',
        });
    });
    if (c.discord.voice.enabled)
      c.discord.voice.channels.forEach((ch, i) => {
        if (ch.visibility === 'public')
          ctx.addIssue({
            code: 'custom',
            path: ['discord', 'voice', 'channels', i, 'visibility'],
            message: 'a public voice channel needs output_guard.ngram: true',
          });
      });
  });

/** Validated configuration. */
export type Config = z.infer<typeof configSchema>;
/** Raw configuration as written in YAML, before defaults. */
export type ConfigInput = z.input<typeof configSchema>;
