import { z } from 'zod';
import { visibilitySchema } from '@yuki/events';
import {
  LOG_LEVELS,
  ACTIVITY_LOG_CATEGORIES,
  MEMORY_KINDS,
  MIND_EDGE_KINDS,
  MIND_NODE_TYPES,
  OUTREACH_LEVELS,
  runTraceSchema,
} from '@yuki/memory';
import { MOODS, STAGE_AMBIENTS, STAGE_FACES, STAGE_GESTURES, STAGE_POSTURES } from '@yuki/persona';
import { stageEventSchema } from '@yuki/stage';
import {
  analysisBundleSchema,
  askAnswerParamsSchema,
  attentionSchema,
  capabilityDecideParamsSchema,
  conversationsSchema,
  frontsSchema,
  healthActivitySchema,
  liveEventSchema,
  mindCapabilitiesSchema,
  mindNodeListSchema,
  mindStateSchema,
  mindStepPageSchema,
  mindStepSchema,
  mindMapSchema,
  mindStimuliSchema,
  mindTransitionParamsSchema,
  modeSetParamsSchema,
  personNowSchema,
} from './mind2-contracts.js';

/**
 * Version of the observability data contracts. A breaking change
 * (a field removed, renamed or retyped, a value set narrowed) bumps the major
 * version and is listed in CHANGELOG.md; additions bump the minor version.
 */
export const CONTRACT_VERSION = '2.45.0';

const iso = z.iso.datetime({ offset: true });
const levelEnum = z.enum(
  Object.keys(LOG_LEVELS) as [keyof typeof LOG_LEVELS, ...(keyof typeof LOG_LEVELS)[]],
);

/** An error response. */
export const errorBodySchema = z
  .strictObject({
    error: z.strictObject({
      code: z.enum([
        'bad_request',
        'unauthorized',
        'not_found',
        'method_not_allowed',
        'too_large',
        'rate_limited',
        'unavailable',
        'internal',
        'forbidden',
        'no_session',
        'not_allowed',
        'pending',
        'adult_required',
        'daily_limit',
        'listed_account',
      ]),
      message: z.string(),
      issues: z.array(z.strictObject({ path: z.string(), message: z.string() })).optional(),
    }),
  })
  .meta({ title: 'Error', description: 'Every non-2xx response.' });

/** A structured log event from the log store. */
export const logEventSchema = z
  .strictObject({
    id: z.number().int().positive().meta({ description: 'Monotonic id; the SSE event id.' }),
    time: iso,
    level: levelEnum,
    module: z.string().nullable(),
    lane: z.string().nullable(),
    runId: z.string().nullable(),
    eventId: z.string().nullable(),
    msg: z.string(),
    fields: z.record(z.string(), z.unknown()).meta({
      description: 'Every other field of the pino line (snake_case keys), secrets redacted.',
    }),
  })
  .meta({ title: 'LogEvent' });

/** One agent run as `yukictl logs` shows it, as data. */
export const turnSummarySchema = z
  .strictObject({
    runId: z.string(),
    startedAt: iso,
    endedAt: iso.nullable(),
    kind: z.string().meta({ description: 'chat | proactive | heartbeat | nightly | …' }),
    lane: z.string().nullable(),
    laneName: z
      .string()
      .meta({ description: 'Readable lane: "discord #general", "discord DM with Morgan".' }),
    person: z.string().nullable().meta({ description: 'Turn author or subject (PersonId).' }),
    personName: z
      .string()
      .nullable()
      .optional()
      .meta({ description: "The person's display name, when known." }),
    outcome: z.string().meta({
      description:
        'replied | no_reply | llm_error | step_limit | time_limit | crashed | running | …',
    }),
    models: z.array(z.string()),
    fallback: z.boolean(),
    tools: z.array(z.strictObject({ name: z.string(), ok: z.boolean() })),
    latencyMs: z.number().int().nullable(),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    cachedTokens: z.number().int(),
    costUsd: z.number(),
    error: z.string().nullable(),
    question: z
      .string()
      .nullable()
      .meta({ description: 'The message(s) answered, first 300 characters.' }),
    reply: z
      .string()
      .nullable()
      .meta({ description: "Yuki's delivered reply, first 300 characters." }),
    replyMessageId: z.string().nullable(),
    replyPlatformMessageId: z.string().nullable(),
    hasTrace: z.boolean(),
  })
  .meta({ title: 'TurnSummary' });

/** A run with its recorded calls and messages. */
export const runDetailSchema = z
  .strictObject({
    run: turnSummarySchema,
    visibility: visibilitySchema.meta({ description: "The run's final taint." }),
    llmCalls: z.array(
      z.strictObject({
        id: z.string(),
        time: iso,
        role: z.string(),
        model: z.string(),
        purpose: z.string(),
        attempt: z.number().int(),
        inputTokens: z.number().int(),
        cachedTokens: z.number().int(),
        outputTokens: z.number().int(),
        costUsd: z.number(),
        latencyMs: z.number().int(),
        outcome: z.string(),
        error: z.string().nullable(),
      }),
    ),
    toolCalls: z.array(
      z.strictObject({
        id: z.string(),
        time: iso,
        tool: z.string(),
        arguments: z.string().meta({ description: 'JSON, secrets redacted.' }),
        resultSummary: z.string().nullable(),
        ok: z.boolean(),
        durationMs: z.number().int(),
      }),
    ),
    messages: z.array(
      z.strictObject({
        id: z.string(),
        time: iso,
        role: z.enum(['user', 'yuki']),
        personId: z.string().nullable(),
        channel: z.string(),
        text: z.string(),
        platformMessageId: z.string().nullable(),
      }),
    ),
    links: z.strictObject({
      trace: z.string().nullable(),
      logs: z.string(),
      activity_log: z.string(),
    }),
  })
  .meta({ title: 'RunDetail' });

/** A run trace; `schemaVersion` is the trace's own version. */
export const traceSchema = runTraceSchema.meta({ title: 'RunTrace' });

/** Which run a Discord message belongs to. */
export const messageRunSchema = z
  .strictObject({ messageId: z.string(), runId: z.string() })
  .meta({ title: 'MessageRun' });

/** One activity log line. */
export const activityLogEntrySchema = z
  .strictObject({
    id: z.number().int().positive(),
    time: iso,
    category: z.enum(ACTIVITY_LOG_CATEGORIES),
    type: z.string(),
    lane: z.string().nullable(),
    runId: z.string().nullable(),
    text: z.string(),
    link: z
      .string()
      .nullable()
      .meta({ description: 'Viewer deep link (observability.viewer_base_url).' }),
  })
  .meta({ title: 'ActivityLogEntry' });

/** Model spend of one local day, role and model. */
export const costRowSchema = z
  .strictObject({
    day: z.string().meta({ description: 'Local day YYYY-MM-DD (config timezone).' }),
    role: z.string(),
    model: z.string(),
    calls: z.number().int(),
    failedCalls: z.number().int(),
    inputTokens: z.number().int(),
    cachedTokens: z.number().int(),
    outputTokens: z.number().int(),
    costUsd: z.number(),
  })
  .meta({ title: 'CostRow' });

/** Cost summary for a range. */
export const costSummarySchema = z
  .strictObject({
    items: z.array(costRowSchema),
    nextCursor: z.string().nullable(),
    totals: z.strictObject({ calls: z.number().int(), costUsd: z.number() }),
    byOrigin: z
      .array(
        z.strictObject({
          day: z.string(),
          origin: z.enum(['chat', 'inner_life', 'upkeep']),
          calls: z.number().int(),
          costUsd: z.number(),
        }),
      )
      .optional()
      .meta({
        description:
          'Spend per local day by origin: inner_life (thought ticks, research, heartbeats), upkeep (nightly and weekly jobs, segment summaries and facts), chat (everything else: replies, outreach, classifiers).',
      }),
    byModel: z
      .array(
        z.strictObject({
          model: z.string(),
          calls: z.number().int(),
          failedCalls: z.number().int(),
          costUsd: z.number(),
          medianMs: z
            .number()
            .int()
            .nullable()
            .meta({ description: 'Median answer time of its successful calls (null: none).' }),
        }),
      )
      .optional()
      .meta({
        description:
          'Since 2.43.0: the whole range per model (provider/model as configured), most expensive first.',
      }),
    byPurpose: z
      .array(
        z.strictObject({
          purpose: z.string().meta({
            description:
              'What the call was for, as recorded: e.g. reply (her answers), mind_step and mind_tick (thinking), research, heartbeat, content_check, image_generate, caption, talk_speech (her voice), segment_summary and nightly_* (upkeep), classifiers such as mood_classify or output_guard.',
          }),
          origin: z.enum(['chat', 'inner_life', 'upkeep']),
          calls: z.number().int(),
          failedCalls: z.number().int(),
          costUsd: z.number(),
        }),
      )
      .optional()
      .meta({
        description:
          'Since 2.43.0: the whole range per recorded purpose (at most 100, most expensive first), with the origin it counts under in `byOrigin`.',
      }),
    budget: z.strictObject({
      day: z.string(),
      spentUsd: z.number(),
      dailyUsd: z.number(),
      level: z.string(),
      innerLife: z.strictObject({ spentUsd: z.number(), capUsd: z.number() }).optional().meta({
        description:
          "Today's spend of the inner life (thought ticks, research, heartbeats) and its cap (llm.budget.inner_life_share of the day).",
      }),
    }),
  })
  .meta({ title: 'CostSummary' });

/** A reminder. */
export const reminderSchema = z
  .strictObject({
    id: z.string(),
    dueAt: iso,
    note: z.string(),
    origin: z.enum(['self', 'requested']),
    requestedBy: z.string().nullable(),
    personId: z.string().nullable(),
    channel: z.string().nullable(),
    visibility: visibilitySchema,
    status: z.enum(['pending', 'delivered', 'cancelled', 'failed']),
    createdRunId: z.string().nullable(),
    deliveredAt: iso.nullable(),
    error: z.string().nullable(),
  })
  .meta({ title: 'Reminder' });

/** A background job's last run. */
export const jobSchema = z
  .strictObject({
    name: z.string(),
    lastRunAt: iso.nullable(),
    lastOutcome: z.string().nullable(),
    state: z.record(z.string(), z.unknown()),
  })
  .meta({ title: 'Job' });

/** Live daemon status. */
export const statusSchema = z
  .strictObject({
    contractVersion: z.string(),
    version: z
      .string()
      .optional()
      .meta({ description: 'The yuki-core release (package version).' }),
    startedAt: iso,
    uptimeSeconds: z.number().int(),
    mode: z.string(),
    lanes: z.array(
      z.strictObject({
        lane: z.string(),
        laneName: z.string(),
        state: z.string(),
        queued: z.number().int(),
      }),
    ),
    queued: z.number().int(),
    running: z.number().int(),
    pendingProactive: z.number().int(),
    outboxPending: z.number().int(),
    budget: z.strictObject({
      day: z.string(),
      spentUsd: z.number(),
      dailyUsd: z.number(),
      level: z.string(),
      innerLife: z.strictObject({ spentUsd: z.number(), capUsd: z.number() }).optional().meta({
        description:
          "Today's spend of the inner life (thought ticks, research, heartbeats) and its cap (llm.budget.inner_life_share of the day).",
      }),
    }),
    logStore: z.boolean(),
    traces: z.boolean(),
    initiative: z
      .strictObject({
        paused: z.boolean().meta({
          description:
            'Her own initiative (the loop and background jobs) is paused; replies still go.',
        }),
        until: iso.nullable().meta({
          description: 'When a timed pause ends; null while not paused or paused until resumed.',
        }),
        quiet: z.boolean().meta({
          description:
            'No message of her own goes: the daemon is in quiet mode (`mode` is quiet) or the owner made her quiet for a while.',
        }),
      })
      .optional()
      .meta({ description: 'Whether her own initiative runs now (since 2.35.0).' }),
    persona: z
      .strictObject({
        name: z
          .string()
          .meta({ description: 'The title of character.md, as the daemon loaded it.' }),
        epoch: z.strictObject({ id: z.string(), startedAt: iso }).nullable().meta({
          description: 'The active persona epoch; null before the first or after a revert.',
        }),
      })
      .optional(),
    heartbeat: z
      .strictObject({
        total: z.number().int().meta({ description: 'Heartbeats in the last 24 hours.' }),
        counts: z.strictObject({
          promise: z.number().int(),
          roam: z.number().int(),
          inner: z.number().int(),
          rest: z.number().int(),
          outreach: z.number().int().optional().meta({
            description:
              'Outreach checks (since 2.33.0): counted apart, never a dominant kind; the shares are of the other heartbeats.',
          }),
        }),
        dominant: z
          .strictObject({
            kind: z.enum(['promise', 'roam', 'inner', 'rest']),
            percent: z.number().int(),
          })
          .nullable()
          .meta({
            description:
              'A kind above `slowloop.heartbeat.imbalance_warn_share` of the last 24 hours (warn the owner); null when balanced or too few heartbeats.',
          }),
      })
      .optional()
      .meta({ description: 'The balance of the last 24 hours of heartbeats.' }),
    mind: z
      .strictObject({
        webSlot: z
          .strictObject({
            free: z.boolean(),
            reason: z.enum(['free', 'used', 'quiet_hours', 'daily_cap', 'off']),
            used: z
              .strictObject({
                by: z.enum(['mind', 'heartbeat']),
                kind: z.enum(['research', 'discovery']),
                node: z.string().optional(),
                title: z.string().optional(),
                at: iso,
                status: z.enum(['running', 'done']),
              })
              .optional()
              .meta({ description: "The run that has this hour's slot, when one has." }),
            usedToday: z.number().int(),
            perDay: z.number().int(),
            nextAt: iso.nullable().meta({
              description: 'When the next slot opens, when it is not free now.',
            }),
            queued: z
              .strictObject({ id: z.string(), title: z.string() })
              .nullable()
              .meta({ description: 'The curiosity planned for the next slot.' }),
          })
          .nullable()
          .meta({
            description:
              'The hourly web slot: at most mind.research.web_slots_per_hour web-using runs (research or roam) per clock hour, a daily cap, none in quiet hours. Null without the mind loop.',
          }),
        facing: z
          .strictObject({
            outward: z.number().int(),
            inward: z.number().int(),
            unknown: z.number().int(),
          })
          .meta({
            description:
              'Thoughts of the last 24 hours by which way they turned: outward (the world, people, something read) or inward (herself).',
          }),
      })
      .optional()
      .meta({ description: 'The mind loop right now.' }),
    now: z
      .strictObject({
        running: z
          .array(
            z.strictObject({
              runId: z.string(),
              lane: z.string().nullable(),
              laneName: z.string(),
              kind: z.string(),
              since: iso,
            }),
          )
          .meta({ description: 'Runs in flight (started in the last hour), oldest first.' }),
        lanes: z
          .array(z.strictObject({ lane: z.string(), laneName: z.string(), lastMessageAt: iso }))
          .meta({
            description:
              'Lanes with a message in the last 24 hours, the latest first (at most 20).',
          }),
        jobRunning: z.string().nullable().meta({
          description:
            'The background job running now (heartbeat, mind_tick, nightly, weekly, backup, …); null when none.',
        }),
        research: z
          .strictObject({ nodeId: z.string(), title: z.string() })
          .nullable()
          .meta({ description: 'The curiosity a research run is working on now.' }),
        scheduler: z.enum(['unified', 'heartbeat']).meta({
          description:
            'unified: the thought tick starts her own work and one runner runs it; heartbeat: the old hourly loop.',
        }),
        queue: z
          .array(
            z.strictObject({
              key: z.string(),
              kind: z.string(),
              class: z.enum(['deadline', 'project', 'inner']),
              state: z.enum(['waiting', 'running']),
              submittedAt: iso,
              attempts: z.number().int(),
            }),
          )
          .meta({
            description:
              "The runner's background jobs: the running one first, then the waiting ones by priority (deadline > project > inner life) and age. Empty with the heartbeat scheduler.",
          }),
      })
      .optional()
      .meta({ description: 'What is going on right now.' }),
  })
  .meta({ title: 'Status' });

/** What is going on right now (`now` in the status). */
export type StatusNow = NonNullable<Status['now']>;

/** A cursor page of items. */
export function pageSchema<T extends z.ZodType>(item: T, title: string) {
  return z
    .strictObject({
      items: z.array(item),
      nextCursor: z
        .string()
        .nullable()
        .meta({ description: 'Pass as `cursor` for the next (older) page; null at the end.' }),
    })
    .meta({ title });
}

export const turnPageSchema = pageSchema(turnSummarySchema, 'TurnPage');
export const logPageSchema = pageSchema(logEventSchema, 'LogPage');
export const activityLogPageSchema = pageSchema(activityLogEntrySchema, 'ActivityLogPage');
export const reminderPageSchema = pageSchema(reminderSchema, 'ReminderPage');
export const jobPageSchema = pageSchema(jobSchema, 'JobPage');

// ── query parameters (snake_case, all optional, unknown ones rejected) ──

const common = {
  since: iso.optional().meta({ description: 'Inclusive lower bound (ISO 8601 with offset).' }),
  until: iso.optional().meta({ description: 'Exclusive upper bound.' }),
  q: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .meta({ description: 'Case-insensitive substring search.' }),
  cursor: z.string().max(200).optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .meta({ description: 'Page size (capped by observability.api.max_page_size; default 50).' }),
};
const lane = {
  lane: z.string().min(1).max(100).optional().meta({
    description:
      'Lane id (discord:ch:…), channel name (general, #general) or DM name (DM with Morgan).',
  }),
  channel: z.string().min(1).max(100).optional().meta({ description: 'Alias of lane.' }),
};
const person = {
  person: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .meta({ description: 'PersonId (discord:…) or display name.' }),
};
const token = z.string().regex(/^[a-z_]{1,40}$/);

export const turnsQuerySchema = z.strictObject({
  ...common,
  ...lane,
  ...person,
  outcome: token.optional(),
  kind: token.optional(),
});
export const logsQuerySchema = z.strictObject({
  ...common,
  ...lane,
  level: levelEnum.optional().meta({ description: 'Minimum level.' }),
  module: z
    .string()
    .regex(/^[a-z0-9_-]{1,40}$/)
    .optional(),
  run_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  event_id: z
    .string()
    .regex(/^[A-Za-z0-9_:-]{1,100}$/)
    .optional(),
});
export const logStreamQuerySchema = logsQuerySchema
  .omit({ cursor: true, limit: true, until: true })
  .extend({
    after_id: z.coerce
      .number()
      .int()
      .min(0)
      .optional()
      .meta({ description: 'Resume after this log id (or send Last-Event-ID).' }),
  });
export const activityLogQuerySchema = z.strictObject({
  ...common,
  ...lane,
  person: person.person.meta({
    description:
      'PersonId or display name: lines of a run about them, in their DM, or naming them.',
  }),
  category: z.enum(ACTIVITY_LOG_CATEGORIES).optional(),
  run_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
});
export const costsQuerySchema = z.strictObject({
  ...common,
  role: token.optional(),
  model: z.string().min(1).max(100).optional(),
});
export const remindersQuerySchema = z.strictObject({
  ...common,
  ...lane,
  ...person,
  status: z.enum(['pending', 'delivered', 'cancelled', 'failed']).optional(),
});
export const jobsQuerySchema = z.strictObject({ ...common, outcome: token.optional() });
export const emptyQuerySchema = z.strictObject({});
/** Query of `GET /turns/stats`: the filters of `GET /turns`, without paging. */
export const turnStatsQuerySchema = turnsQuerySchema.omit({ cursor: true, limit: true });
/** Query of `GET /activity-log/stats`: the filters of `GET /activity-log`, without paging. */
export const activityLogStatsQuerySchema = activityLogQuerySchema.omit({
  cursor: true,
  limit: true,
});

// ── export ──

const localDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a local day YYYY-MM-DD');

/** Query of `GET /export`. */
export const exportQuerySchema = z.strictObject({
  from: localDay.meta({ description: 'First local day (config timezone), inclusive.' }),
  to: localDay
    .optional()
    .meta({ description: 'Last local day, inclusive (default: from). At most export_max_days.' }),
  traces: z
    .enum(['true', 'false'])
    .optional()
    .meta({ description: 'Include run traces (private content, large). Default false.' }),
});

/** One stored message in an export. */
export const exportMessageSchema = z
  .strictObject({
    id: z.string(),
    ts: iso,
    lane: z.string(),
    laneName: z.string(),
    role: z.enum(['user', 'yuki']),
    personId: z.string().nullable(),
    text: z.string(),
    visibility: visibilitySchema,
    runId: z.string().nullable(),
  })
  .meta({ title: 'ExportMessage' });

/** One memory entry (not deleted) in an export. */
export const exportMemorySchema = z
  .strictObject({
    id: z.string(),
    kind: z.string(),
    personId: z.string().nullable(),
    title: z.string().nullable(),
    section: z.string().nullable(),
    content: z.string(),
    status: z.string(),
    visibility: visibilitySchema,
    createdAt: iso,
    updatedAt: iso,
    validUntil: iso.nullable(),
  })
  .meta({ title: 'ExportMemory' });

/** One heartbeat outreach decision as the heartbeat recorded it. */
export const outreachDecisionSchema = z
  .looseObject({
    hour: z.string().meta({ description: 'Local gate hour YYYY-MM-DDTHH.' }),
    runId: z.string(),
    decision: z.string(),
    reason: z.string().optional(),
  })
  .meta({ title: 'OutreachDecision' });

/** Query of `GET /runs/{id}/export`. */
export const runExportQuerySchema = z.strictObject({
  trace: z.enum(['true', 'false']).optional().meta({
    description: 'Include the run trace (prompts and raw responses, large). Default false.',
  }),
  conversation: z.enum(['true', 'false']).optional().meta({
    description:
      "Include the conversation of the run's lane around it (the 40 messages up to the end of the run and the 10 after). Default false.",
  }),
});

/** One message of the talk page. */
export const talkMessageSchema = z
  .strictObject({
    id: z.string(),
    role: z.enum(['person', 'yuki']).meta({
      description: '`person`: the one talking on this page; `yuki`: her reply.',
    }),
    text: z.string(),
    time: iso,
    mood: z.string().optional(),
    expression: z.string().optional(),
    speech: z.strictObject({ parts: z.number().int().nonnegative() }).optional().meta({
      description:
        'Her replies when speech is on: how many pieces `POST /talk/speech` speaks it in, at sentence ends (0: nothing to say aloud).',
    }),
  })
  .meta({ title: 'TalkMessage' });

/** The talk page's recent messages. */
export const talkHistorySchema = z
  .strictObject({
    items: z.array(talkMessageSchema).meta({ description: 'Oldest first.' }),
  })
  .meta({ title: 'TalkHistory' });

/** What the talk page sends: one message. */
export const talkMessageParamsSchema = z
  .strictObject({
    text: z.string().max(8000).optional(),
    images: z
      .array(
        z.strictObject({
          mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
          data: z.string().min(1).max(11_000_000).meta({ description: 'The picture, base64.' }),
        }),
      )
      .max(8)
      .optional()
      .meta({
        description:
          'Pictures with the message (since 2.32.0), checked like Discord ones: the bytes must be the declared type and one `perception.allowed_mime` allows, within `perception.max_image_bytes` and `max_images_per_turn`.',
      }),
  })
  .refine((p) => (p.text ?? '').trim() !== '' || (p.images ?? []).length > 0, {
    error: 'a message needs text or a picture',
  })
  .meta({ title: 'TalkMessageParams' });

/** What the talk page may do with her voice. */
export const talkVoiceSchema = z
  .strictObject({
    tts: z.boolean().meta({ description: 'Her replies can be spoken (`voice.tts.enabled`).' }),
    stt: z.boolean().meta({ description: 'Recordings are transcribed (`voice.stt.enabled`).' }),
    sttMaxSeconds: z.number().int().positive(),
  })
  .meta({ title: 'TalkVoice' });

/** One piece of one of her replies to speak. */
export const talkSpeechParamsSchema = z
  .strictObject({
    id: z.string().min(1).max(64).meta({
      description: 'The id the page got her reply under (live or from history).',
    }),
    part: z.number().int().nonnegative().max(200),
  })
  .meta({ title: 'TalkSpeechParams' });

/** A recording from the talk page to transcribe (base64, at most about 1.5 MB of audio). */
export const talkTranscribeParamsSchema = z
  .strictObject({
    audio: z.string().min(1).max(2_000_000),
    format: z.enum(['webm', 'ogg', 'mp4', 'm4a', 'wav', 'mp3']),
  })
  .meta({ title: 'TalkTranscribeParams' });

/** The words of a recording. */
export const talkTranscriptSchema = z
  .strictObject({ text: z.string() })
  .meta({ title: 'TalkTranscript' });

/**
 * Since 2.42.0: how many messages an approved request may still send today. Absent for the
 * accounts on the owner's list (`talk.discord_login`), which have no daily limit.
 */
export const talkAllowanceSchema = z
  .strictObject({
    limit: z
      .int()
      .nonnegative()
      .meta({ description: 'Messages a day (`talk.free_messages_per_day`).' }),
    left: z.int().nonnegative().meta({ description: 'Messages still left today.' }),
    resetsAt: iso.meta({
      description: "When the count starts again: the next midnight in the owner's time zone.",
    }),
  })
  .meta({ title: 'TalkAllowance' });

/** A message taken from the talk page. */
export const talkAcceptedSchema = z
  .strictObject({
    eventId: z.string(),
    allowance: talkAllowanceSchema.optional().meta({
      description: 'Since 2.42.0: what is left today after this message (absent: no daily limit).',
    }),
  })
  .meta({ title: 'TalkAccepted' });

/**
 * A Discord login from the talk app: the OAuth access token it got for the visitor (scope
 * `identify`). The API asks Discord itself who that is; the token is neither stored nor logged.
 */
export const talkDiscordLoginParamsSchema = z
  .strictObject({
    accessToken: z.string().min(1).max(512),
    adultConfirmed: z.boolean().optional().meta({
      description:
        'Since 2.40.0: the visitor confirmed being 18 or older. Needed to file a request to talk (an account not on the list and not approved yet); ignored otherwise.',
    }),
  })
  .meta({ title: 'TalkDiscordLoginParams' });

/** A session opened by a Discord login. The token is shown only here, once. */
export const talkLoggedInSchema = z
  .strictObject({
    session: z.string().meta({ description: 'The session token (`x-talk-session`).' }),
    sessionId: z.string(),
    personName: z.string(),
  })
  .meta({ title: 'TalkLoggedIn' });

/** Who a talk session talks as. */
export const talkSessionSchema = z
  .strictObject({
    sessionId: z.string(),
    personName: z.string(),
    allowance: talkAllowanceSchema.optional().meta({
      description: 'Since 2.42.0: messages left today (absent: no daily limit).',
    }),
  })
  .meta({ title: 'TalkSession' });

/**
 * Since 2.41.0: the session person's own data, as `GET /talk/my-data` gives it for download.
 * Only what is private to that person alone: never anything shared with someone else, a group
 * or a channel, never the owner's notes, never another person's messages.
 */
export const talkMyDataSchema = z
  .strictObject({
    exportedAt: iso,
    person: z.strictObject({
      personId: z.string().meta({ description: 'Their id here (`discord:<id>`).' }),
      name: z.string().meta({ description: 'The name she knows them by.' }),
    }),
    request: z
      .strictObject({
        discordName: z.string(),
        email: z.string().nullable(),
        accountCreatedAt: iso,
        adultConfirmedAt: iso,
        status: z.enum(['pending', 'approved', 'rejected', 'blocked']),
        appliedAt: iso,
        decidedAt: iso.nullable(),
        logins: z.number().int(),
      })
      .nullable()
      .meta({
        description:
          'Their request to talk, when they filed one (null for an account on `talk.discord_login`).',
      }),
    sessions: z
      .array(
        z.strictObject({
          id: z.string(),
          createdAt: iso,
          lastSeenAt: iso,
          revokedAt: iso.nullable(),
        }),
      )
      .meta({ description: 'Their talk page sessions, newest first (never a token or its hash).' }),
    messages: z
      .array(
        z.strictObject({
          id: z.string(),
          role: z.enum(['person', 'yuki']),
          text: z.string(),
          time: iso,
          mood: z.string().optional(),
          expression: z.string().optional(),
        }),
      )
      .meta({
        description:
          'Their talk page conversation, oldest first: what they wrote and her replies (the newest 2000; pictures are not included).',
      }),
    memories: z
      .array(
        z.strictObject({
          id: z.string(),
          kind: z.string().meta({
            description:
              'What kind of entry: `person_fact` (a fact about them), `person_page` (her page about them), `episode`, `segment` (a conversation summary), `thread`, `promise`, …',
          }),
          title: z.string().nullable(),
          content: z.string(),
          status: z.string(),
          createdAt: iso,
          updatedAt: iso,
        }),
      )
      .meta({
        description: 'Her memory entries private to them alone, newest first (at most 500).',
      }),
    mindNodes: z
      .array(
        z.strictObject({
          id: z.string(),
          type: z.string(),
          title: z.string(),
          body: z.string(),
          status: z.string(),
          createdAt: iso,
          updatedAt: iso,
        }),
      )
      .meta({
        description:
          'What her mind holds private to them alone (commitments, situations, asks, …), newest first (at most 500).',
      }),
    truncated: z.boolean().meta({
      description:
        'Some part had more than its bound, or the document was cut to fit: the newest are kept.',
    }),
  })
  .meta({ title: 'TalkMyData' });

/** Since 2.41.0: delete my data (`POST /talk/delete-me`); the visitor typed DELETE. */
export const talkDeleteMeParamsSchema = z
  .strictObject({ confirm: z.literal('DELETE') })
  .meta({ title: 'TalkDeleteMeParams' });

/** Since 2.41.0: what deleting the session person's data removed (counts only). */
export const talkDeletedSchema = z
  .strictObject({
    deleted: z.literal(true),
    messages: z.number().int().nonnegative(),
    memories: z.number().int().nonnegative(),
    mindNodes: z.number().int().nonnegative(),
    sessions: z.number().int().nonnegative().meta({ description: 'Sessions ended.' }),
  })
  .meta({ title: 'TalkDeleted' });

/** The talk page's sessions, for the owner (no tokens). */
export const talkSessionsSchema = z
  .strictObject({
    enabled: z.boolean(),
    publicUrl: z.string().nullable(),
    discordLogin: z
      .array(z.string())
      .meta({ description: 'The Discord ids that may log in (`talk.discord_login`).' }),
    sessions: z.array(
      z.strictObject({
        id: z.string(),
        personId: z.string(),
        personName: z.string(),
        createdAt: iso,
        lastSeenAt: iso,
        revokedAt: iso.nullable(),
        allowed: z.boolean().meta({
          description:
            'Whether `talk.discord_login` or an approved request still lets this account in.',
        }),
      }),
    ),
    applicants: z
      .array(
        z.strictObject({
          personId: z.string(),
          discordName: z.string().meta({ description: "Their Discord name: the user's own text." }),
          email: z
            .string()
            .nullable()
            .meta({ description: 'Their e-mail from Discord, if given.' }),
          accountCreatedAt: iso.meta({
            description: 'When the Discord account was made (read from its id).',
          }),
          adultConfirmedAt: iso.meta({ description: 'When they confirmed being 18 or older.' }),
          status: z.enum(['pending', 'approved', 'rejected', 'blocked']),
          appliedAt: iso,
          decidedAt: iso.nullable(),
          logins: z.number().int().meta({ description: 'Login attempts so far.' }),
          voice: z.boolean().meta({
            description:
              'Since 2.43.0: the owner gave them her voice (`talk_applicant_voice`); it counts only while approved.',
          }),
          invitedAt: iso.nullable().meta({
            description:
              'Since 2.43.0: when the owner invited them, if they came by an invitation.',
          }),
          invited: z.boolean().meta({ description: 'Since 2.43.0: they came by an invitation.' }),
          messages: z.number().int().nonnegative().meta({
            description: 'Since 2.43.0: their own messages on the talk page so far.',
          }),
          lastMessageAt: iso.nullable().meta({
            description: 'Since 2.43.0: when they last wrote on the talk page.',
          }),
        }),
      )
      .optional()
      .meta({
        description:
          'Since 2.40.0: requests to talk from Discord accounts not on the list, waiting ones first. The owner approves (`talk_applicant_decide`), turns down or blocks them.',
      }),
    freeMessagesPerDay: z.number().int().optional().meta({
      description:
        'Since 2.40.0: messages a day an approved account may send (`talk.free_messages_per_day`); the accounts on the list have no such limit.',
    }),
    invites: z
      .array(
        z.strictObject({
          personId: z.string(),
          name: z.string().nullable().meta({ description: "The owner's name for them." }),
          voice: z.boolean().meta({ description: 'They get her voice once they log in.' }),
          invitedAt: iso,
        }),
      )
      .optional()
      .meta({
        description:
          'Since 2.43.0: Discord accounts the owner invited (`talk_applicant_invite`) that have not logged in yet, newest first. The first login (with the 18+ box) makes the invitation an approved request; `talk_applicant_decide` with `undo` withdraws it.',
      }),
  })
  .meta({ title: 'TalkSessions' });

/**
 * Owner request `talk_applicant_decide` (since 2.40.0): let a request in, turn it down, or block
 * it. Since 2.43.0 also `undo`: a decided request waits again (without her voice), and an
 * invitation nobody used yet is withdrawn.
 */
export const talkApplicantDecideParamsSchema = z
  .strictObject({
    personId: z.string().regex(/^discord:\d{15,21}$/),
    decision: z.enum(['approve', 'reject', 'block', 'undo']),
  })
  .meta({ title: 'TalkApplicantDecideParams' });

/**
 * Owner request `talk_applicant_voice` (since 2.43.0): give an approved request her voice, or
 * take it away. Refused (`not_approved`) for a request that is not approved; on an invitation
 * not used yet it sets what the login will get.
 */
export const talkApplicantVoiceParamsSchema = z
  .strictObject({
    personId: z.string().regex(/^discord:\d{15,21}$/),
    voice: z.boolean(),
  })
  .meta({ title: 'TalkApplicantVoiceParams' });

/**
 * Owner request `talk_applicant_invite` (since 2.43.0): invite a Discord account (its numeric
 * id) before it asks. It logs in without waiting for a decision, confirming being 18 or older on
 * its first login. Refused for an account on `talk.discord_login` (`listed`), one that already
 * asked (`exists`: answer that request instead), a blocked one (`blocked`), or one invited
 * already (`invited`).
 */
export const talkApplicantInviteParamsSchema = z
  .strictObject({
    discordId: z.string().regex(/^\d{15,21}$/),
    name: z.string().trim().min(1).max(100).optional().meta({
      description: "The owner's name for them, shown until they log in.",
    }),
    voice: z.boolean().optional().meta({ description: 'Give them her voice too (default no).' }),
  })
  .meta({ title: 'TalkApplicantInviteParams' });

/** Owner request `talk_revoke`: end one talk session. */
export const talkRevokeParamsSchema = z
  .strictObject({ id: z.string().min(1).max(64) })
  .meta({ title: 'TalkRevokeParams' });

/** One event of the talk stream: a message, or a signal for her avatar. */
export const talkStreamEventSchema = z
  .discriminatedUnion('type', [
    z.strictObject({ type: z.literal('message'), message: talkMessageSchema }),
    z.strictObject({ type: z.literal('stage'), event: stageEventSchema }),
    z.strictObject({
      type: z.literal('delta'),
      id: z.string().meta({ description: 'The reply being written (the id its `message` gets).' }),
      text: z.string().meta({ description: 'The next checked clause.' }),
    }),
    z.strictObject({
      type: z.literal('retract'),
      id: z.string().meta({
        description:
          'The reply whose pieces (`delta`) were shown but must go: it was held at the end.',
      }),
    }),
  ])
  .meta({
    title: 'TalkStreamEvent',
    description:
      'SSE `event: message` carries `message`, `event: stage` carries a stage signal `{seq, at, signal}`, `event: delta` a checked clause of a reply still being written (since 2.35.0; the whole reply follows as a `message` with the same id, which replaces the pieces), `event: retract` the id of a reply whose pieces must be removed because the whole reply was held at the end (since 2.35.0; no `message` follows).',
  });

/** An expression of the avatar model by name: a preset or one of the model's own (since 2.35.0). */
const stageFaceNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\w .-]+$/);
const stageFacesSchema = z.record(stageFaceNameSchema, z.number()).meta({
  description: `Expression weights by name: the presets (${STAGE_FACES.join(', ')}) or any expression the model carries.`,
});
const stageLookSchema = z.strictObject({
  face: stageFacesSchema,
  posture: z.enum(STAGE_POSTURES),
  tempo: z.number(),
});

/** Her avatar's body language: the built-in defaults with the persona's stage.yaml over them. */
export const stageProfileSchema = z
  .strictObject({
    baseline: z.strictObject({
      face: stageFacesSchema,
      posture: z.enum(STAGE_POSTURES),
      tempo: z.number(),
      blink_seconds: z.tuple([z.number(), z.number()]),
      gesture_rate: z.number(),
      mood_fade_minutes: z.number(),
    }),
    moods: z.record(z.enum(MOODS), stageLookSchema),
    gestures: z.record(
      z.enum(STAGE_GESTURES),
      z.strictObject({ probability: z.number(), cooldown_seconds: z.number() }),
    ),
    ambient: z.record(z.enum(STAGE_AMBIENTS), z.boolean()),
    clips: z
      .partialRecord(
        z.enum(STAGE_AMBIENTS),
        z.union([z.string(), z.array(z.string()).min(1).max(16)]),
      )
      .meta({
        description:
          "The model's animation clip for a background behavior, or a list of up to 16 to pick from (a list since 2.35.0).",
      }),
    sleep: z.boolean(),
    source: z.enum(['default', 'persona']).meta({
      description: '`persona` when stage.yaml exists and loaded; `default` otherwise.',
    }),
  })
  .meta({ title: 'StageProfile' });

/** The export document of one run (`yuki-run-<id>.json.gz`). */
export const runExportDocumentSchema = z
  .strictObject({
    exportVersion: z.literal(1),
    contractVersion: z.string(),
    coreVersion: z
      .string()
      .optional()
      .meta({ description: 'The core release that wrote this export (since 2.33.0).' }),
    timezone: z.string(),
    generatedAt: iso,
    runId: z.string(),
    run: runDetailSchema,
    activityLog: z
      .array(activityLogEntrySchema)
      .meta({ description: 'Activity log lines of this run, oldest first.' }),
    trace: traceSchema.nullable().meta({
      description:
        'The run trace with `trace=true` (null without it, or when traces are off or expired).',
    }),
    conversation: z
      .strictObject({
        lane: z.string(),
        laneName: z.string(),
        messages: z.array(exportMessageSchema).meta({ description: 'Oldest first.' }),
      })
      .nullable()
      .meta({ description: 'With `conversation=true` and a run in a lane; null otherwise.' }),
  })
  .meta({ title: 'RunExportDocument' });

/** The export document (`yuki-export-<from>_<to>.json.gz`). */
export const exportDocumentSchema = z
  .strictObject({
    exportVersion: z.literal(1),
    contractVersion: z.string(),
    coreVersion: z
      .string()
      .optional()
      .meta({ description: 'The core release that wrote this export (since 2.33.0).' }),
    timezone: z.string(),
    from: localDay,
    to: localDay,
    generatedAt: iso,
    activityLog: z.array(activityLogEntrySchema),
    turns: z.array(turnSummarySchema).meta({ description: 'Every run in the range, all kinds.' }),
    runs: z.array(runDetailSchema),
    logs: z.array(logEventSchema),
    outreachDecisions: z.array(outreachDecisionSchema),
    messages: z.array(exportMessageSchema),
    memories: z
      .array(exportMemorySchema)
      .meta({ description: 'Entries created or changed in the range.' }),
    costs: z.array(costRowSchema),
    traces: z.array(traceSchema).optional().meta({ description: 'Only with traces=true.' }),
  })
  .meta({ title: 'Export' });

/** A persona file name: top level, Markdown or YAML. */
export const PERSONA_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|ya?ml)$/;
/** Largest persona file accepted, in bytes (UTF-8). */
export const PERSONA_MAX_FILE_BYTES = 256 * 1024;
/** Largest `params` of an admin request, in bytes (UTF-8 JSON). */
export const ADMIN_MAX_PARAMS_BYTES = 2 * 1024 * 1024;
/** Admin request ids: lowercase UUID v4 (they name result files). */
export const ADMIN_REQUEST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Persona history version ids, e.g. `20261215T143005Z-1a2b3c`. */
export const PERSONA_HISTORY_ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;

const personaFileName = z.string().regex(PERSONA_FILE_NAME);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const personaBase = z
  .record(personaFileName, sha256Hex)
  .meta({ description: 'SHA-256 of every live persona file the edit started from.' });

/** `persona_apply` params: changed or new files in full, and the live set they were edited against. */
export const personaApplyParamsSchema = z
  .strictObject({
    files: z
      .array(
        z.strictObject({
          name: personaFileName,
          content: z
            .string()
            .refine((t) => Buffer.byteLength(t, 'utf8') <= PERSONA_MAX_FILE_BYTES, {
              error: `larger than ${String(PERSONA_MAX_FILE_BYTES)} bytes`,
            }),
        }),
      )
      .min(1)
      .max(20),
    base: personaBase,
    note: z.string().max(200).optional(),
  })
  .meta({ title: 'PersonaApplyParams' });

/** `persona_rollback` params: the history version to restore and the live set it was chosen against. */
export const personaRollbackParamsSchema = z
  .strictObject({
    historyId: z.string().regex(PERSONA_HISTORY_ID),
    base: personaBase,
  })
  .meta({ title: 'PersonaRollbackParams' });

/** Admin request actions. */
export const adminActionSchema = z.enum([
  'persona_apply',
  'persona_rollback',
  'update',
  'refresh_releases',
  'voicelab_estimate',
  'voicelab_run',
  'persona_epoch_new',
  'persona_epoch_revert',
  'backup_run',
  'backup_check',
  'backup_restore_test',
  'promise_close',
  'promise_drop',
  'memory_revert',
  'config_apply',
  'config_rollback',
  'merge_apply',
  'merge_reject',
  'doctor_run',
  'idea_decide',
  'influence_label',
  'production_review',
  'production_new',
  'mind_revert',
  'talk_revoke',
  'talk_applicant_decide',
  'content_new',
  'content_decide',
  'content_approve',
  'content_edit',
  'content_publish',
  'mind_transition',
  'content_plan',
  'content_image',
  'capability_decide',
  'ask_answer',
  'mode_set',
  'talk_applicant_voice',
  'talk_applicant_invite',
  'memory_forget',
  'person_rename',
  'person_forget',
]);

/** One row of yuki-web's `requests` table, with `params` parsed. Root re-validates it. */
export const adminRequestSchema = z
  .strictObject({
    id: z.string().regex(ADMIN_REQUEST_ID),
    action: adminActionSchema,
    params: z.unknown().meta({ description: 'JSON; the schema depends on the action.' }),
    requested_by: z.literal('owner'),
    created_at: iso,
    status: z.literal('pending'),
  })
  .meta({ title: 'AdminRequest' });

/** Result codes of an admin request. */
export const adminResultCodeSchema = z.enum([
  'ok',
  'stale',
  'invalid_persona',
  'invalid_request',
  'unknown_action',
  'not_owner',
  'expired',
  'unknown_history',
  'install_failed',
  'not_supported',
  'unknown_tag',
  'not_newer',
  'not_installable',
  'busy',
  'update_failed',
  'rolled_back',
  'voicelab_failed',
  'no_epoch',
  'epoch_failed',
  'backup_failed',
  'unknown_promise',
  'promise_failed',
  'unknown_memory',
  'memory_failed',
  'invalid_config',
  'read_only_key',
  'secret_value',
  'unknown_merge',
  'merge_failed',
  'unknown_idea',
  'idea_failed',
  'unknown_production',
  'production_failed',
  'unknown_event',
  'not_revertible',
  'revert_failed',
  'unknown_candidate',
  'label_failed',
  'unknown_person',
  'not_found',
  'talk_failed',
  'unknown_content',
  'not_allowed',
  'content_failed',
  'invalid_transition',
  'mind_failed',
  // Since 2.43.0: the talk page's voice and invitations, and the owner's changes to people.
  'not_approved',
  'listed',
  'exists',
  'blocked',
  'invited',
  'owner',
  'name_mismatch',
  'people_failed',
]);

/** Root's result of one admin request (`<admin_dir>/results/<id>.json`). */
export const adminResultSchema = z
  .strictObject({
    id: z.string().regex(ADMIN_REQUEST_ID),
    action: z.string(),
    status: z
      .enum(['applied', 'refused', 'failed', 'expired', 'running'])
      .meta({ description: '`running`: an update in progress; the final result replaces it.' }),
    code: adminResultCodeSchema,
    message: z.string(),
    processedAt: iso,
    historyId: z
      .string()
      .regex(PERSONA_HISTORY_ID)
      .optional()
      .meta({ description: 'The version saved before the change: the one to roll back to.' }),
    changed: z.array(personaFileName).optional(),
    removed: z.array(personaFileName).optional(),
    problems: z.array(z.string()).optional(),
    restarted: z.boolean().optional(),
    from: z.string().optional().meta({ description: 'update: the release before.' }),
    to: z.string().optional().meta({ description: 'update: the release asked for.' }),
    steps: z
      .array(z.strictObject({ name: z.string(), ok: z.boolean() }))
      .optional()
      .meta({ description: 'update: the installer steps that ran.' }),
    doctor: z
      .strictObject({ passed: z.number().int(), failed: z.array(z.string()) })
      .optional()
      .meta({ description: 'update: the doctor run after installing (before any rollback).' }),
    rolledBack: z.boolean().optional(),
    checks: z
      .array(
        z.strictObject({
          name: z.string(),
          ok: z.boolean(),
          warn: z.boolean().optional(),
          detail: z.string().optional(),
        }),
      )
      .optional()
      .meta({ description: 'doctor_run: every check root ran, with its detail (never a secret).' }),
    paths: z
      .array(z.string())
      .optional()
      .meta({ description: 'config_apply / config_rollback: the keys that changed (no values).' }),
    deprecations: z
      .array(z.string())
      .optional()
      .meta({ description: 'config_apply / config_rollback: old keys the new file still uses.' }),
    voicelab: z
      .strictObject({
        turns: z.number().int().optional(),
        estimate: z
          .strictObject({
            calls: z.number().int(),
            usd: z.number(),
            unpriced: z.array(z.string()),
          })
          .optional(),
        run: z
          .string()
          .optional()
          .meta({ description: 'The run, its files in <admin_dir>/voicelab/<request id>/.' }),
        costUsd: z.number().optional(),
      })
      .optional()
      .meta({ description: 'voicelab_estimate / voicelab_run: the estimate and the run.' }),
    epoch: z
      .strictObject({
        id: z.string(),
        startedAt: iso,
        name: z.string(),
        memories: z
          .number()
          .int()
          .meta({ description: 'Memories archived (new) or restored (revert).' }),
        shares: z.number().int().meta({ description: 'Share pool items archived or restored.' }),
        notes: z.number().int().meta({ description: 'Note files moved to the archive or back.' }),
        kept: z.array(z.string()).optional().meta({
          description:
            'revert: archived notes left in the archive because a note with that path exists now.',
        }),
      })
      .optional()
      .meta({ description: 'persona_epoch_new / persona_epoch_revert: what changed.' }),
  })
  .meta({ title: 'AdminResult' });

/** `persona_epoch_new` params: the live persona's name the owner confirmed (its character.md title). */
export const personaEpochNewParamsSchema = z
  .strictObject({ name: z.string().min(1).max(40) })
  .meta({ title: 'PersonaEpochNewParams' });

/** `persona_epoch_revert` params: the active epoch the owner chose to revert (refused when another is active). */
export const personaEpochRevertParamsSchema = z
  .strictObject({ epochId: z.string().min(1).max(40) })
  .meta({ title: 'PersonaEpochRevertParams' });

/** `voicelab_estimate` / `voicelab_run` params: a replay of the owner's DM with chosen variants. */
export const voicelabParamsSchema = z
  .strictObject({
    from: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
      .meta({ description: 'Local time.' }),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/),
    variants: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/))
      .min(1)
      .max(6),
    samples: z.number().int().min(1).max(3),
    maxUsd: z.number().positive().max(20).meta({ description: 'Spend cap of the run.' }),
    persona: z
      .array(
        z.strictObject({
          name: personaFileName,
          content: z
            .string()
            .refine((t) => Buffer.byteLength(t, 'utf8') <= PERSONA_MAX_FILE_BYTES, {
              error: `larger than ${String(PERSONA_MAX_FILE_BYTES)} bytes`,
            }),
        }),
      )
      .max(20)
      .optional()
      .meta({ description: 'Persona files that replace the live ones for this run only.' }),
  })
  .meta({ title: 'VoicelabParams' });

/** `<admin_dir>/voicelab/variants.json`: the voicelab variants a run may use. */
export const voicelabVariantsSchema = z
  .strictObject({
    variants: z.array(z.strictObject({ id: z.string(), model: z.string() })),
  })
  .meta({ title: 'VoicelabVariants' });

/** A core release tag, `v1.2.3`. */
export const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;

/** `update` params: the release to install, from root's own list. */
export const updateParamsSchema = z
  .strictObject({ tag: z.string().regex(RELEASE_TAG) })
  .meta({ title: 'UpdateParams' });

/** `<admin_dir>/releases.json`: the core releases root fetched itself. */
export const releasesSchema = z
  .strictObject({
    fetchedAt: iso,
    installed: z.strictObject({ core: z.string(), web: z.string().nullable() }),
    releases: z.array(
      z.strictObject({
        tag: z.string().regex(RELEASE_TAG),
        version: z.string(),
        publishedAt: iso,
        notes: z.string().meta({ description: 'Markdown release notes (render sanitized).' }),
        web: z.string().nullable().meta({ description: 'The yuki-web version it pins.' }),
        installable: z.boolean(),
      }),
    ),
    error: z.string().optional(),
  })
  .meta({ title: 'Releases' });

/** `<admin_dir>/persona-history/index.json`: saved persona versions, newest first (last 50). */
export const personaHistorySchema = z
  .strictObject({
    versions: z.array(
      z.strictObject({
        id: z.string().regex(PERSONA_HISTORY_ID),
        createdAt: iso,
        requestId: z.string().regex(ADMIN_REQUEST_ID),
        action: z.string(),
        files: z.array(
          z.strictObject({ name: personaFileName, sha256: sha256Hex, bytes: z.number().int() }),
        ),
      }),
    ),
  })
  .meta({ title: 'PersonaHistory' });

// ── config ──

/** A config key path: object keys and array indexes. */
const configPathSchema = z
  .array(z.union([z.string().min(1).max(100), z.number().int().min(0)]))
  .min(1)
  .max(12);

/** `GET /api/v1/config`: the live config file for the web's Settings page (no secret values). */
export const configViewSchema = z
  .strictObject({
    file: z.string().meta({ description: 'Where the file lives on the server.' }),
    text: z.string().meta({ description: 'The file as it is, comments included.' }),
    base: sha256Hex.meta({ description: 'SHA-256 of `text`: send it with an edit (stale check).' }),
    config: z.record(z.string(), z.unknown()).nullable().meta({
      description: 'The file parsed with defaults filled in; null when it does not load.',
    }),
    problems: z
      .array(z.string())
      .meta({ description: 'Why the file does not load (path: message); empty when it does.' }),
    deprecations: z.array(z.string()),
    schema: z
      .record(z.string(), z.unknown())
      .meta({ description: 'JSON Schema of the file (input side, with defaults and bounds).' }),
    descriptions: z
      .record(z.string(), z.string())
      .meta({ description: 'What each key means, by dotted path (array elements without index).' }),
    readOnly: z.array(z.string()).meta({
      description:
        'Key patterns the web may not change (`*` one key; `*_env` any key with that ending): change them on the server.',
    }),
    env: z.array(z.strictObject({ key: z.string(), name: z.string(), set: z.boolean() })).meta({
      description:
        'Every `*_env` key with the variable it names and whether the daemon has it set. Never a value.',
    }),
  })
  .meta({ title: 'ConfigView' });

/** `config_apply` params: changes to keys (comments kept) or a whole new file, against `base`. */
export const configApplyParamsSchema = z
  .strictObject({
    base: sha256Hex,
    changes: z
      .array(
        z.union([
          z.strictObject({ path: configPathSchema, value: z.unknown() }),
          z.strictObject({ path: configPathSchema, remove: z.literal(true) }),
        ]),
      )
      .min(1)
      .max(200)
      .optional(),
    yaml: z.string().min(1).max(200_000).optional(),
    note: z.string().max(200).optional(),
  })
  .refine((p) => (p.changes === undefined) !== (p.yaml === undefined), {
    error: 'send either changes or yaml',
  })
  .meta({ title: 'ConfigApplyParams' });

/** `config_rollback` params: a saved version, against `base`. */
export const configRollbackParamsSchema = z
  .strictObject({ historyId: z.string().regex(PERSONA_HISTORY_ID), base: sha256Hex })
  .meta({ title: 'ConfigRollbackParams' });

/** `<admin_dir>/config-history/index.json`: the saved config files, newest first. */
export const configHistorySchema = z
  .strictObject({
    versions: z.array(
      z.strictObject({
        id: z.string().regex(PERSONA_HISTORY_ID),
        createdAt: iso,
        requestId: z.string().regex(ADMIN_REQUEST_ID),
        action: z.string(),
        sha256: sha256Hex,
        paths: z.array(z.string()).meta({ description: 'The keys the change after it touched.' }),
        note: z.string().optional(),
      }),
    ),
  })
  .meta({ title: 'ConfigHistory' });

// ── mind ──

const mindNodeType = z.enum(MIND_NODE_TYPES);
const mindEdgeKind = z.enum(MIND_EDGE_KINDS);

/** One node of her mind (a curiosity for now; opinions, projects, habits, sparks later). */
export const mindNodeSchema = z
  .strictObject({
    id: z.string(),
    type: mindNodeType,
    title: z.string(),
    body: z.string(),
    status: z.string().meta({ description: 'curiosity: open | answered | dropped | archived.' }),
    score: z
      .number()
      .nullable()
      .meta({ description: 'Itch (curiosity), confidence (opinion) or strength (habit), 0–1.' }),
    data: z.record(z.string(), z.unknown()).meta({
      description:
        'Type payload, e.g. a curiosity: question, answer, topic, noProgress, researchRuns.',
    }),
    visibility: visibilitySchema,
    origin: z.string(),
    personId: z.string().nullable(),
    createdAt: iso,
    updatedAt: iso,
    lastTouchedAt: iso,
  })
  .meta({ title: 'MindNode' });

/** One link between two nodes. */
export const mindEdgeSchema = z
  .strictObject({
    id: z.string(),
    from: z.string(),
    to: z.string(),
    kind: mindEdgeKind,
    uses: z.number().int().meta({ description: 'How often the link was used (edge thickness).' }),
    visibility: visibilitySchema,
    createdAt: iso,
    lastUsedAt: iso,
  })
  .meta({ title: 'MindEdge' });

/** One short thought of her inner stream. */
export const thoughtSchema = z
  .strictObject({
    id: z.string(),
    ts: iso,
    text: z.string(),
    mood: z.string().nullable(),
    nodeIds: z.array(z.string()),
    runId: z.string().nullable(),
    visibility: visibilitySchema,
    facing: z.enum(['inward', 'outward']).nullable().meta({
      description:
        'Outward (the world, people, something read) or inward (herself, her own questions); null for thoughts from before this was recorded.',
    }),
  })
  .meta({ title: 'Thought' });

/**
 * Since 2.44.0: questions that ask the same thing again (rewordings asked within a week of each
 * other, only within one privacy label), shown as one node.
 */
export const mindLoopSchema = z
  .strictObject({
    id: z.string().meta({ description: 'Stable while the loop lasts: `loop:<first member id>`.' }),
    count: z.int().min(2).meta({ description: 'How many times she asked it.' }),
    representativeId: z.string().meta({
      description: 'The node to show for the loop: the newest one still open, else the newest.',
    }),
    memberIds: z
      .array(z.string())
      .meta({ description: 'Oldest first, the representative included.' }),
  })
  .meta({ title: 'MindLoop' });

/**
 * Since 2.44.0: a topic, the question a line of her questions started from, with the nodes that
 * belong to it (its questions, and other nodes linked mostly to them).
 */
export const mindTopicSchema = z
  .strictObject({
    id: z.string().meta({ description: 'The id of the question the topic started from.' }),
    label: z.string().meta({ description: 'That question, cut to a few words at a word end.' }),
    nodeIds: z.array(z.string()),
  })
  .meta({ title: 'MindTopic' });

/** `GET /api/v1/mind/graph`: the graph at a time (now by default), rebuilt from the event log for a past time. */
export const mindGraphSchema = z
  .strictObject({
    at: iso,
    nodes: z.array(mindNodeSchema),
    edges: z.array(mindEdgeSchema),
    loops: z.array(mindLoopSchema).optional().meta({
      description: 'Since 2.44.0: questions she asked again and again, each shown as one node.',
    }),
    topics: z.array(mindTopicSchema).optional().meta({
      description: 'Since 2.44.0: topics of two or more nodes, for grouping the graph.',
    }),
    people: z
      .array(z.strictObject({ id: z.string(), name: z.string() }))
      .meta({ description: 'Person anchors: people the nodes are about.' }),
    lastEventId: z
      .number()
      .int()
      .meta({ description: 'Follow from here with /mind/events or /mind/stream.' }),
  })
  .meta({ title: 'MindGraph' });

/** One change of her mind; `data` holds the new values and `prev` the earlier ones. */
export const mindEventSchema = z
  .strictObject({
    id: z.number().int(),
    ts: iso,
    nodeId: z.string().nullable(),
    type: z.string().meta({
      description: 'created | updated | score | status | linked | thought | research | reverted',
    }),
    data: z.record(z.string(), z.unknown()),
    runId: z.string().nullable(),
    visibility: visibilitySchema,
    thought: thoughtSchema.optional().meta({ description: 'The thought, for a `thought` event.' }),
  })
  .meta({ title: 'MindEvent' });

/** Since 2.44.0: one node in a short list (a loop's members, how she got here). */
export const mindStepNodeSchema = z
  .strictObject({
    id: z.string(),
    type: mindNodeType,
    title: z.string(),
    status: z.string(),
    createdAt: iso,
    found: z.string().nullable().meta({
      description: 'What she found, in one line (the answer of a question); null when none.',
    }),
  })
  .meta({ title: 'MindStepNode' });

/** `GET /api/v1/mind/nodes/{id}`: one node with its history, thoughts and the runs that worked on it. */
export const mindNodeDetailSchema = z
  .strictObject({
    node: mindNodeSchema,
    events: z.array(mindEventSchema),
    edges: z.array(mindEdgeSchema),
    thoughts: z.array(thoughtSchema),
    runs: z.array(
      z.strictObject({
        runId: z.string(),
        at: iso,
        costUsd: z.number(),
      }),
    ),
    loop: z
      .strictObject({
        id: z.string(),
        count: z.int().min(2),
        representativeId: z.string(),
        members: z.array(mindStepNodeSchema).meta({ description: 'Oldest first.' }),
      })
      .optional()
      .meta({ description: 'Since 2.44.0: the loop this question belongs to, when it repeats.' }),
    path: z.array(mindStepNodeSchema).optional().meta({
      description:
        'Since 2.44.0: how she got here: the questions this node grew from, the first one first (this node not included; empty when it grew from none).',
    }),
  })
  .meta({ title: 'MindNodeDetail' });

/** Query of `GET /mind/graph`. */
export const mindGraphQuerySchema = z.strictObject({
  to: iso.optional().meta({ description: 'The graph as it was at this time (default now).' }),
  types: z
    .string()
    .regex(/^[a-z_,]+$/)
    .optional()
    .meta({ description: 'Comma-separated node types.' }),
});

/** Query of `GET /mind/events`. */
export const mindEventsQuerySchema = z.strictObject({
  after: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .meta({ description: 'Events after this id (oldest first).' }),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
});

/** Query of `GET /mind/stream`. */
export const mindStreamQuerySchema = z.strictObject({
  after_id: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .meta({ description: 'Resume after this event id (or send Last-Event-ID).' }),
});

/** Query of `GET /mind/timeline`. */
export const mindTimelineQuerySchema = z.strictObject({
  before: iso.optional().meta({ description: 'Changes before this time (newest first).' }),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

/** One major change of her mind, with its short why. */
export const mindTimelineItemSchema = z
  .strictObject({
    eventId: z.number().int(),
    ts: iso,
    nodeId: z.string().nullable(),
    nodeType: z.string().nullable(),
    nodeTitle: z.string().nullable(),
    kind: z.string().meta({
      description:
        'The event type: created (a new opinion or project), revised (an opinion changed a lot), status (a project finished or dropped), video_idea, research (a research outcome).',
    }),
    what: z.string().meta({ description: 'What happened, briefly.' }),
    why: z.string().nullable().meta({ description: 'Why, when recorded.' }),
    runId: z.string().nullable(),
    visibility: visibilitySchema,
  })
  .meta({ title: 'MindTimelineItem' });

/** `GET /api/v1/mind/timeline`: major changes, newest first. */
export const mindTimelineSchema = z
  .strictObject({
    items: z.array(mindTimelineItemSchema),
    nextBefore: iso.nullable().meta({ description: 'Pass as `before` for more; null at the end.' }),
  })
  .meta({ title: 'MindTimeline' });

/** One project she proposed to the owner as a short video. */
export const mindIdeaSchema = z
  .strictObject({
    nodeId: z.string(),
    title: z.string(),
    goal: z.string(),
    pitch: z.string(),
    status: z.enum(['proposed', 'accepted', 'deferred', 'declined']),
    proposedAt: iso,
    decidedAt: iso.nullable(),
    projectStatus: z.string(),
    notes: z.number().int().meta({ description: 'Progress notes on the project.' }),
    visibility: visibilitySchema,
  })
  .meta({ title: 'MindIdea' });

/** `GET /api/v1/mind/ideas`: her video ideas, open ones first. */
export const mindIdeasSchema = z
  .strictObject({ items: z.array(mindIdeaSchema) })
  .meta({ title: 'MindIdeas' });

/** `idea_decide` params: accept, defer or decline one of her video ideas (nothing is produced yet). */
export const ideaDecideParamsSchema = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    decision: z.enum(['accept', 'defer', 'decline']),
  })
  .meta({ title: 'IdeaDecideParams' });

/** What kind of mind item an influence candidate is about. */
const influenceKindSchema = z.enum(['finding', 'thought', 'opinion']);
/** The owner's label on an influence candidate. */
const influenceLabelSchema = z.enum(['uses', 'no', 'unsure']);

/** `influence_label` params: the owner labels one influence candidate (it changes nothing about her). */
export const influenceLabelParamsSchema = z
  .strictObject({
    kind: influenceKindSchema,
    runId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    itemId: z.string().regex(/^[A-Za-z0-9_:.@-]{1,120}$/),
    label: influenceLabelSchema,
  })
  .meta({ title: 'InfluenceLabelParams' });

/** States of a production. */
export const productionStateSchema = z.enum([
  'idea_accepted',
  'researching',
  'scripting',
  'fact_check',
  'script_review',
  'producing',
  'video_review',
  'approved',
  'published',
  'revising',
  'deferred',
  'rejected',
  'failed',
]);

/** One production in the list. */
export const productionSummarySchema = z
  .strictObject({
    id: z.string(),
    projectId: z.string(),
    title: z.string(),
    pitch: z.string(),
    format: z.string().nullable(),
    state: productionStateSchema,
    revision: z.number().int(),
    approvedRevision: z.number().int().nullable(),
    failure: z.string().nullable(),
    costUsd: z.number(),
    createdAt: iso,
    updatedAt: iso,
  })
  .meta({ title: 'ProductionSummary' });

/** `GET /api/v1/productions`: newest first, with the format mix of the last 30. */
export const productionListSchema = z
  .strictObject({
    items: z.array(productionSummarySchema),
    formatMix: z.record(z.string(), z.number()).meta({
      description: 'Share of each format among the last 30 productions that have one.',
    }),
    targetMix: z
      .record(z.string(), z.number())
      .nullable()
      .meta({ description: 'The target mix of persona/formats.yaml (a hint), null without one.' }),
  })
  .meta({ title: 'ProductionList' });

const productionSourceSchema = z.strictObject({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  accessedAt: z.string().nullable(),
  note: z.string(),
});

/** One revision of a production's script package, with its checks. */
export const productionRevisionSchema = z
  .strictObject({
    revision: z.number().int(),
    createdAt: iso,
    runId: z.string().nullable(),
    package: z.strictObject({
      workingTitle: z.string(),
      format: z.string(),
      coreIdea: z.string(),
      takeaway: z.string(),
      lines: z.array(
        z.strictObject({
          text: z.string(),
          mark: z.enum(['fact', 'interpretation', 'speculation', 'joke']),
          sources: z.array(z.string()),
        }),
      ),
      scenes: z.array(
        z.strictObject({
          lines: z.array(z.number().int()),
          performance: z.string(),
          visual: z.string(),
          assets: z.array(z.string()),
          seconds: z.number().nullable(),
        }),
      ),
      targetSeconds: z.number().nullable(),
      onScreenText: z.array(z.string()),
      captions: z.string(),
      sources: z.array(productionSourceSchema),
      reviewNotes: z.string(),
    }),
    check: z
      .strictObject({
        lines: z.array(
          z.strictObject({
            line: z.number().int(),
            verdict: z.enum(['supported', 'weak', 'unsupported']),
            reason: z.string(),
          }),
        ),
      })
      .nullable()
      .meta({ description: 'The fact check per `fact` line; null before it ran.' }),
    filter: z
      .strictObject({
        ok: z.boolean(),
        hits: z.array(
          z.strictObject({
            layer: z.enum(['blocklist', 'topic', 'private']),
            category: z.string(),
          }),
        ),
        unchecked: z.boolean(),
      })
      .nullable()
      .meta({
        description:
          'Content filters and the private-text guard (categories only); null before they ran.',
      }),
  })
  .meta({ title: 'ProductionRevision' });

/** `GET /api/v1/productions/{id}`: the production, every revision and every state change. */
export const productionDetailSchema = z
  .strictObject({
    production: productionSummarySchema.extend({
      note: z.string().nullable().meta({ description: "The owner's latest change request." }),
      research: z.string().nullable(),
      sources: z.array(productionSourceSchema),
      origin: z.record(z.string(), z.unknown()),
    }),
    revisions: z.array(productionRevisionSchema),
    events: z.array(
      z.strictObject({
        id: z.number().int(),
        ts: iso,
        actor: z.enum(['owner', 'yuki', 'system']),
        from: productionStateSchema.nullable(),
        to: productionStateSchema,
        reason: z.string().nullable(),
        runId: z.string().nullable(),
      }),
    ),
  })
  .meta({ title: 'ProductionDetail' });

/**
 * `production_review` params: start an accepted idea (research begins only
 * then), approve a script, ask for changes (note required) or reject.
 */
export const productionReviewParamsSchema = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    decision: z.enum(['start', 'approve', 'changes', 'reject']),
    note: z.string().max(2000).optional(),
  })
  .meta({ title: 'ProductionReviewParams' });

/** `production_new` params: a video on the owner's own topic; research starts at once. */
export const productionNewParamsSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(120),
    pitch: z.string().trim().min(1).max(600).meta({ description: 'What it should be about.' }),
  })
  .meta({ title: 'ProductionNewParams' });

// ── content ──

/**
 * Kinds of a content item (`short_video`: migrated video ideas and productions; `follow`,
 * since 2.39.0: an X account she suggests following, its profile link in `targetUrl`).
 */
export const contentKindSchema = z.enum(['post', 'thread', 'reply', 'short_video', 'follow']).meta({
  description:
    '`follow` (since 2.39.0): an X account she suggests the owner follow; `targetUrl` is its profile link, the pitch says why. It has no versions; `content_decide` accept records that the owner followed it (status `published`), defer sets it aside, reject turns it down.',
});
/** Platforms a content item is made for. */
export const contentPlatformSchema = z.enum([
  'x',
  'tiktok',
  'instagram',
  'youtube_shorts',
  'youtube',
]);
/** Statuses of a content item. */
export const contentStatusSchema = z.enum([
  'idea',
  'drafting',
  'checking',
  'review',
  'revising',
  'approved',
  'published',
  'deferred',
  'rejected',
  'failed',
]);
const contentLabelSchema = z.enum(['public', 'private']);
const contentId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** One content item as the Content page lists it. */
export const contentSummarySchema = z
  .strictObject({
    id: z.string(),
    kind: contentKindSchema,
    platforms: z.array(contentPlatformSchema),
    title: z.string(),
    pitch: z.string(),
    status: contentStatusSchema,
    origin: z.string().meta({
      description: 'Where the idea came from: own_thought | owner | conversation | migrated | …',
    }),
    source: z.strictObject({
      type: z.enum(['mind_project', 'mind_curiosity', 'owner', 'chat', 'migrated', 'x_mention']),
      nodeId: z.string().nullable().meta({ description: 'The mind node it came from, if any.' }),
    }),
    label: contentLabelSchema.meta({
      description:
        "The item's label: private while it holds text written in the owner's DM and not yet approved.",
    }),
    currentVersion: z
      .number()
      .int()
      .meta({ description: 'Number of the newest version; 0 before the first one.' }),
    attention: z.boolean().meta({
      description:
        'It waits for the owner: an idea, a version in review, ready to post, or failed.',
    }),
    costUsd: z.number().meta({ description: 'Model spend of every run that worked on it.' }),
    productionId: z
      .string()
      .nullable()
      .meta({ description: 'The production behind a video item (the Productions page).' }),
    publications: z.array(
      z.strictObject({
        platform: contentPlatformSchema,
        url: z.string(),
        at: iso,
        metrics: z
          .strictObject({
            status: z.enum(['ok', 'gone']).meta({
              description: '`gone`: the post is deleted or not public any more.',
            }),
            impressions: z.number().int().nullable(),
            likes: z.number().int(),
            reposts: z.number().int(),
            replies: z.number().int(),
            quotes: z.number().int(),
            bookmarks: z.number().int().nullable(),
            fetchedAt: iso,
          })
          .nullable()
          .optional()
          .meta({
            description:
              'Audience data: the public numbers of the post, read back from the platform (X). Shown to the owner only; never fed into her habits, opinions or persona. Absent or null: not read yet.',
          }),
      }),
    ),
    targetUrl: z.string().nullable().meta({
      description:
        "The link the item is about, since 2.39.0: a follow candidate's X profile, or the post a reply answers; null: none.",
    }),
    plannedFor: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .meta({
        description:
          "The local day the owner plans to post it (`content_plan`), since 2.38.0; null: not planned. The owner's own note, not part of her mind.",
      }),
    image: z
      .strictObject({
        mime: z.enum(['image/png', 'image/jpeg', 'image/webp']),
        size: z.number().int().meta({ description: 'Bytes.' }),
        sha256: z.string(),
        attachedAt: iso,
      })
      .nullable()
      .meta({
        description:
          'The picture the owner attached (`content_image`), since 2.38.0; the bytes at `GET /api/v1/content/{id}/image`. null: none.',
      }),
    createdAt: iso,
    updatedAt: iso,
  })
  .meta({ title: 'ContentSummary' });

/** `GET /api/v1/content`: her content items, newest change first, with counts per status. */
export const contentListSchema = z
  .strictObject({
    items: z.array(contentSummarySchema),
    counts: z
      .strictObject({
        idea: z.number().int(),
        drafting: z.number().int(),
        checking: z.number().int(),
        review: z.number().int(),
        revising: z.number().int(),
        approved: z.number().int(),
        published: z.number().int(),
        deferred: z.number().int(),
        rejected: z.number().int(),
        failed: z.number().int(),
      })
      .meta({ description: 'Items per status (every item, whatever the filters).' }),
  })
  .meta({ title: 'ContentList' });

/** What the checks said about one version (categories only, never matched text). */
const contentChecksSchema = z.strictObject({
  filter: z.strictObject({
    ok: z.boolean(),
    hits: z.array(
      z.strictObject({
        layer: z.enum(['blocklist', 'topic', 'private']),
        category: z.string(),
      }),
    ),
    unchecked: z
      .boolean()
      .meta({ description: 'The topic check could not run: the owner sees it unchecked.' }),
  }),
  privateGuard: z
    .strictObject({ ok: z.boolean() })
    .meta({ description: 'false: the text repeats words of a private conversation or memory.' }),
  length: z
    .strictObject({ ok: z.boolean(), max: z.number().int() })
    .meta({ description: 'Every post within `max` characters (280 on X).' }),
});

/** `GET /api/v1/content/{id}`: one item, every version with its checks, approvals and history. */
export const contentDetailSchema = z
  .strictObject({
    item: contentSummarySchema.extend({
      links: z.array(
        z.strictObject({
          nodeId: z.string(),
          type: z
            .string()
            .meta({ description: 'The linked mind node type (curiosity, project, …).' }),
          title: z.string(),
          edge: z.string().meta({ description: 'The edge kind, e.g. spawned_from.' }),
        }),
      ),
    }),
    versions: z.array(
      z.strictObject({
        id: z.string(),
        n: z.number().int(),
        author: z.enum(['yuki', 'owner']),
        label: contentLabelSchema.meta({
          description: 'A private version becomes public only when the owner approves it.',
        }),
        posts: z.array(z.strictObject({ text: z.string() })),
        targetUrl: z.string().nullable().meta({ description: 'The post a reply answers.' }),
        imageBrief: z
          .string()
          .nullable()
          .meta({ description: 'The picture the owner should make for it, if any.' }),
        hash: z
          .string()
          .meta({ description: 'SHA-256 (hex) of the version: approve sends it back unchanged.' }),
        checks: contentChecksSchema.nullable().meta({ description: 'null before the checks ran.' }),
        createdAt: iso,
        runId: z.string().nullable(),
      }),
    ),
    approvals: z.array(
      z.strictObject({
        id: z.string(),
        versionId: z.string(),
        hash: z.string(),
        at: iso,
        revokedAt: iso.nullable(),
      }),
    ),
    events: z.array(
      z.strictObject({
        id: z.number().int(),
        ts: iso,
        type: z.string().meta({
          description:
            'status (a move: from and to are set) | created | declassified | published (one platform of several) | notified | linked | …',
        }),
        from: contentStatusSchema.nullable(),
        to: contentStatusSchema.nullable(),
        actor: z.enum(['owner', 'yuki', 'system']),
        reason: z.string().nullable(),
      }),
    ),
    allowed: z
      .array(
        z.enum([
          'accept',
          'defer',
          'approve',
          'changes',
          'reject',
          'edit',
          'withdraw',
          'publish',
          'plan',
          'image',
        ]),
      )
      .meta({
        description:
          'What the owner may do now (the admin actions that would be accepted). `plan` (a planned day, `content_plan`) and `image` (a picture, `content_image`) since 2.38.0.',
      }),
  })
  .meta({ title: 'ContentDetail' });

/** Query of `GET /api/v1/content`. */
export const contentQuerySchema = z.strictObject({
  status: contentStatusSchema.optional(),
  kind: contentKindSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

/** `content_new` params: an item on the owner's own topic; she starts drafting it at once. */
export const contentNewParamsSchema = z
  .strictObject({
    kind: z.enum(['post', 'thread', 'reply']),
    platforms: z
      .array(z.enum(['x']))
      .min(1)
      .max(1),
    title: z.string().trim().min(1).max(120),
    pitch: z.string().trim().min(1).max(600).meta({ description: 'What it should be about.' }),
  })
  .meta({ title: 'ContentNewParams' });

/** `content_decide` params: accept, defer or reject an idea; ask for changes (note required); withdraw an approval. */
export const contentDecideParamsSchema = z
  .strictObject({
    id: contentId,
    decision: z.enum(['accept', 'defer', 'reject', 'changes', 'withdraw']),
    note: z.string().max(2000).optional(),
  })
  .meta({ title: 'ContentDecideParams' });

/** `content_approve` params: exactly the version and hash the owner was shown (`stale` otherwise). */
export const contentApproveParamsSchema = z
  .strictObject({
    id: contentId,
    versionId: contentId,
    hash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .meta({ title: 'ContentApproveParams' });

/** `content_edit` params: the owner's own text as a new version on top of `baseVersionId`. */
export const contentEditParamsSchema = z
  .strictObject({
    id: contentId,
    baseVersionId: contentId,
    posts: z
      .array(z.strictObject({ text: z.string().trim().min(1).max(4000) }))
      .min(1)
      .max(25),
    targetUrl: z.string().max(2048).optional(),
    imageBrief: z.string().max(1000).optional(),
  })
  .meta({ title: 'ContentEditParams' });

/** `content_publish` params: the URL of the post the owner put out by hand (host x.com or twitter.com). */
export const contentPublishParamsSchema = z
  .strictObject({
    id: contentId,
    approvalId: contentId,
    platform: z.enum(['x']),
    url: z
      .string()
      .max(2048)
      .regex(/^https:\/\/(?:x\.com|twitter\.com)\/\S+$/),
  })
  .meta({ title: 'ContentPublishParams' });

/** `content_plan` params (since 2.38.0): the local day the owner plans to post an item in review or approved; null clears it. */
export const contentPlanParamsSchema = z
  .strictObject({
    id: contentId,
    day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .meta({ description: 'YYYY-MM-DD (local day), or null to clear.' }),
  })
  .meta({ title: 'ContentPlanParams' });

/** Largest base64 text of a `content_image` picture (about 1.4 MB of bytes). */
export const CONTENT_IMAGE_MAX_BASE64 = 1_866_668;

/** `content_image` params (since 2.38.0): the picture the owner made for an item, or null to remove it. */
export const contentImageParamsSchema = z
  .strictObject({
    id: contentId,
    image: z
      .strictObject({
        mime: z.enum(['image/png', 'image/jpeg', 'image/webp']),
        data: z
          .string()
          .min(1)
          .max(CONTENT_IMAGE_MAX_BASE64)
          .regex(/^[A-Za-z0-9+/]+={0,2}$/)
          .meta({
            description:
              'The picture, base64: at most 1,400,000 bytes, and the bytes must be the declared type.',
          }),
      })
      .nullable(),
  })
  .meta({ title: 'ContentImageParams' });

/** `mind_revert` params: the mind event to undo (its id from the node's history or the event log). */
export const mindRevertParamsSchema = z
  .strictObject({ eventId: z.number().int().positive() })
  .meta({ title: 'MindRevertParams' });

/** Query of `GET /mind/thoughts`. */
export const thoughtsQuerySchema = z.strictObject({
  before: iso.optional().meta({ description: 'Thoughts before this time (newest first).' }),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export const mindEventPageSchema = z
  .strictObject({
    items: z.array(mindEventSchema),
    nextAfter: z
      .number()
      .int()
      .nullable()
      .meta({ description: 'Pass as `after` for more; null at the end.' }),
  })
  .meta({ title: 'MindEventPage' });

export const thoughtPageSchema = z
  .strictObject({
    items: z.array(thoughtSchema),
    nextBefore: iso.nullable(),
  })
  .meta({ title: 'ThoughtPage' });

// ── mind export ──

/** Query of `GET /mind/export`. */
export const mindExportQuerySchema = z.strictObject({
  from: localDay.meta({ description: 'First local day (config timezone), inclusive.' }),
  to: localDay
    .optional()
    .meta({ description: 'Last local day, inclusive (default: from). At most export_max_days.' }),
});

/** One change of a node in the range, as its history lists it. */
export const mindHistoryEntrySchema = z
  .strictObject({
    id: z.number().int().meta({ description: 'The event id (see `events`).' }),
    ts: iso,
    type: z.string(),
    data: z
      .record(z.string(), z.unknown())
      .meta({ description: 'The new values, with the earlier ones under `prev`.' }),
    reason: z.string().nullable(),
    runId: z.string().nullable(),
    visibility: visibilitySchema,
  })
  .meta({ title: 'MindHistoryEntry' });

/** One node created or touched in the range: its record now, its changes and its score over time. */
export const mindExportNodeSchema = mindNodeSchema
  .extend({
    createdInRange: z.boolean(),
    itch: z.number().nullable().meta({
      description:
        'The score (itch for a curiosity) at the end of the range, rounded to three decimals; null when it has none.',
    }),
    itchAtStart: z.number().nullable().meta({
      description:
        'The score at the start of the range, rounded; null when the node did not exist then or has none.',
    }),
    history: z
      .array(mindHistoryEntrySchema)
      .meta({ description: 'Its events in the range, in order.' }),
    scoreSeries: z.array(z.strictObject({ ts: iso, score: z.number().nullable() })).meta({
      description:
        'The score (itch for a curiosity) at the start of the range (when the node existed then), at every change, and at the end.',
    }),
  })
  .meta({ title: 'MindExportNode' });

/** One run that worked on the mind in the range. */
export const mindExportRunSchema = z
  .strictObject({
    runId: z.string(),
    startedAt: iso,
    endedAt: iso.nullable(),
    kind: z
      .string()
      .meta({ description: 'The recorded run kind (heartbeat for background runs).' }),
    purpose: z
      .string()
      .meta({ description: 'The background job: research | heartbeat | … (from the lane).' }),
    outcome: z.string(),
    curiosity: z
      .strictObject({ id: z.string(), title: z.string() })
      .nullable()
      .meta({ description: 'The curiosity the run researched, if any.' }),
    nodeIds: z.array(z.string()).meta({ description: 'Every node the run changed or created.' }),
    research: z
      .strictObject({
        nodeId: z.string(),
        outcome: z.enum(['answered', 'progress', 'no_progress', 'failed']),
        reason: z.string().nullable(),
      })
      .nullable()
      .meta({ description: "The research outcome, from the curiosity's research event." }),
    tools: z.array(z.strictObject({ name: z.string(), ok: z.boolean() })),
    models: z.array(z.string()),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    cachedTokens: z.number().int(),
    costUsd: z.number(),
    error: z.string().nullable(),
    visibility: visibilitySchema.meta({ description: "The run's final taint." }),
  })
  .meta({ title: 'MindExportRun' });

/** One local day of the range: thought ticks and the inner life's spend. */
export const mindExportDaySchema = z
  .strictObject({
    day: localDay,
    ticks: z
      .number()
      .int()
      .meta({ description: 'Thought ticks (first model calls of purpose mind_tick).' }),
    tickCostUsd: z.number(),
    thoughts: z.number().int(),
    innerLifeCalls: z.number().int(),
    innerLifeCostUsd: z.number(),
    innerLifeCapUsd: z.number().nullable().meta({
      description:
        'llm.budget.daily_usd × inner_life_share of the current config; null when unknown.',
    }),
  })
  .meta({ title: 'MindExportDay' });

/** How close replies came to what of her mind they carried (cosine similarity). */
export const mindImpactSimilaritySchema = z
  .strictObject({
    measured: z
      .number()
      .int()
      .meta({ description: 'Replies with a similarity (semantic recall was on and answered).' }),
    median: z.number().nullable(),
    under30: z.number().int(),
    under40: z.number().int(),
    under50: z.number().int(),
    atLeast50: z.number().int(),
  })
  .meta({ title: 'MindImpactSimilarity' });

/** One reply that came closest to what of her mind it carried. */
export const mindImpactExampleSchema = z
  .strictObject({
    runId: z.string(),
    ts: iso,
    lane: z.string().meta({ description: 'The lane name.' }),
    kind: z.enum(['thought', 'finding']),
    similarity: z.number(),
    excerpt: z.string().nullable().meta({
      description:
        'The first 160 characters of the thought (or the finding question); null when it is gone.',
    }),
    visibility: visibilitySchema.meta({ description: "The reply's audience." }),
  })
  .meta({ title: 'MindImpactExample' });

/**
 * Whether her mind reaches her replies: of the delivered replies built with
 * the inner state, how many carried a thought or a finding, and how close the
 * reply came to it. A rough measure: a reply can use a thought in other words,
 * or answer something else entirely; read the closest ones in their traces.
 */
export const mindImpactSchema = z
  .strictObject({
    replies: z
      .number()
      .int()
      .meta({ description: 'Delivered replies built with the inner state.' }),
    withThought: z.number().int(),
    withFinding: z.number().int(),
    distinctThoughts: z.number().int(),
    thought: mindImpactSimilaritySchema,
    finding: mindImpactSimilaritySchema,
    closest: z
      .array(mindImpactExampleSchema)
      .meta({ description: 'Up to 5 replies that came closest, most similar first.' }),
  })
  .meta({ title: 'MindImpact' });

/** One delivered reply built with the inner state (ids and similarities only). */
export const mindExposureSchema = z
  .strictObject({
    runId: z.string(),
    ts: iso,
    lane: z.string(),
    thoughtId: z.string().nullable(),
    thoughtSimilarity: z.number().nullable(),
    findingId: z.string().nullable().meta({ description: 'The answered curiosity shown.' }),
    findingSimilarity: z.number().nullable(),
    nodeIds: z.array(z.string()).nullable().meta({
      description:
        'The mind nodes whose content reached the context (the finding, the nodes the thought was about); null when not recorded.',
    }),
    visibility: visibilitySchema,
  })
  .meta({ title: 'MindExposure' });

/** The mind export document (`yuki-mind-<from>_<to>.json.gz`). */
export const mindExportDocumentSchema = z
  .strictObject({
    exportVersion: z.literal(1),
    contractVersion: z.string(),
    coreVersion: z
      .string()
      .optional()
      .meta({ description: 'The core release that wrote this export (since 2.33.0).' }),
    settings: z
      .record(z.string(), z.union([z.number(), z.boolean()]))
      .optional()
      .meta({
        description:
          'Settings that explain the mind in this range (tick cap and budget, web slots, request timeout); numbers and switches only (since 2.33.0).',
      }),
    timezone: z.string(),
    from: localDay,
    to: localDay,
    generatedAt: iso,
    graphAtStart: mindGraphSchema.meta({ description: 'The graph at the start of `from`.' }),
    graphAtEnd: mindGraphSchema.meta({
      description: 'The graph at the end of `to` (now when the range reaches today).',
    }),
    nodes: z.array(mindExportNodeSchema),
    edges: z.array(mindEdgeSchema).meta({ description: 'Links created in the range.' }),
    events: z
      .array(mindEventSchema)
      .meta({ description: 'Every mind event in the range, in order.' }),
    thoughts: z.array(thoughtSchema).meta({
      description:
        'Every thought in the range still kept (old thoughts are pruned after mind.thoughts.keep_days).',
    }),
    runs: z.array(mindExportRunSchema),
    ticks: z.array(mindExportDaySchema).meta({ description: 'Every local day of the range.' }),
    exposures: z.array(mindExposureSchema).meta({
      description: 'Every delivered reply of the range built with the inner state, in order.',
    }),
    impact: mindImpactSchema,
    stats: z
      .strictObject({
        atEnd: z
          .record(z.string(), z.record(z.string(), z.number().int()))
          .meta({ description: 'Nodes at the end: type → status → count.' }),
        nodesCreated: z.number().int(),
        answered: z.number().int(),
        dropped: z.strictObject({
          bored: z.number().int(),
          crowdedOut: z.number().int(),
          other: z.number().int(),
        }),
        research: z.strictObject({
          answered: z.number().int(),
          progress: z.number().int(),
          noProgress: z.number().int(),
          failed: z.number().int(),
        }),
        followUpsCreated: z.number().int(),
        thoughts: z.number().int(),
        ticks: z.number().int(),
        costUsd: z.strictObject({ runs: z.number(), ticks: z.number(), total: z.number() }),
      })
      .meta({ title: 'MindExportStats' }),
  })
  .meta({ title: 'MindExport' });

// ── analysis ──

/** Query of `GET /analysis`. */
export const analysisQuerySchema = z.strictObject({
  from: localDay.meta({ description: 'First local day (config timezone), inclusive.' }),
  to: localDay
    .optional()
    .meta({ description: 'Last local day, inclusive (default: from). At most 31 days.' }),
});

/** Codes of the analysis warnings. */
export const ANALYSIS_WARNING_CODES = [
  'topic_dominates',
  'inward_days',
  'repetition_run',
  'web_underuse',
  'web_overuse',
  'inner_life_cap',
  'silent_days',
  'promise_heavy',
  'interrupted_runs',
] as const;

/** One warning of the analysis: computed by code, with the numbers behind it. */
export const analysisWarningSchema = z
  .strictObject({
    code: z.enum(ANALYSIS_WARNING_CODES),
    text: z.string().meta({ description: 'One plain sentence for the owner.' }),
    days: z.array(localDay).meta({ description: 'The days it concerns (empty: the whole range).' }),
    numbers: z
      .record(z.string(), z.number())
      .meta({ description: 'The numbers behind it (counts, shares 0-1, limits).' }),
  })
  .meta({ title: 'AnalysisWarning' });

const count = z.number().int();

/** One reply that may have used a finding, a thought or an opinion (heuristic, for review). */
export const influenceCandidateSchema = z
  .strictObject({
    runId: z.string().meta({ description: 'The reply run (open its trace).' }),
    ts: iso,
    lane: z.string(),
    itemId: z.string().meta({
      description:
        'The finding (curiosity node id), the thought id, or the opinion statement (`<node id>@<time>`).',
    }),
    nodeId: z
      .string()
      .nullable()
      .meta({ description: 'The mind node to open (null for a thought).' }),
    excerpt: z
      .string()
      .nullable()
      .meta({ description: 'The item, shortened; null when no longer kept.' }),
    similarity: z
      .number()
      .meta({ description: 'Heuristic: cosine similarity of the reply and the item.' }),
    visibility: visibilitySchema.meta({ description: "The reply's label." }),
    label: influenceLabelSchema.nullable().meta({ description: "The owner's label, if any." }),
  })
  .meta({ title: 'InfluenceCandidate' });

/** What of her mind reached replies, beyond the inner state's similarities (`impact`). */
export const analysisInfluenceSchema = z
  .strictObject({
    thoughtMeasuredSince: iso.nullable().meta({
      description:
        'Fact: the first recorded reply whose inner state carried a thought (ever, not only in the range). Before it, thought inclusion and similarity are not available. null: none yet.',
    }),
    nodesMeasuredSince: iso.nullable().meta({
      description:
        'Fact: the first reply recorded with the mind nodes of its context. Before it, `contextNodes` is not available. null: none yet.',
    }),
    notesOpened: z
      .strictObject({
        chatRuns: count.meta({ description: 'Fact: chat runs in the range.' }),
        runs: count.meta({
          description: 'Fact: chat runs that opened one of her notes (a successful notes_read).',
        }),
        items: z
          .array(
            z.strictObject({
              runId: z.string(),
              ts: iso,
              lane: z.string().meta({ description: 'Readable lane name.' }),
              note: z.string().nullable().meta({ description: 'The note path she opened.' }),
              visibility: visibilitySchema,
            }),
          )
          .meta({ description: 'Up to 20, newest first.' }),
      })
      .meta({ description: 'Fact: notes reach a chat only when she opens them with notes_read.' }),
    contextNodes: z
      .strictObject({
        replies: count.meta({
          description: 'Fact: replies in the range recorded with the mind nodes of their context.',
        }),
        withNodes: count.meta({ description: 'Fact: of those, replies with at least one node.' }),
        top: z
          .array(
            z.strictObject({
              nodeId: z.string(),
              title: z.string().nullable().meta({ description: 'null when the node is gone.' }),
              type: z.string().nullable(),
              replies: count,
              visibility: visibilitySchema.nullable(),
            }),
          )
          .meta({ description: 'Up to 10 nodes that reached the most replies.' }),
      })
      .nullable()
      .meta({
        description:
          'Fact (context inclusion, not influence): the mind nodes whose content reached a reply (the finding shown, the nodes the shown thought was about). null: not measured in the range.',
      }),
    vectorsSince: iso.nullable().meta({
      description:
        'Fact: when the first thought or opinion vector was stored. Before it, development and opinion candidates are not available. null: none yet.',
    }),
    candidates: z
      .strictObject({
        finding: z.array(influenceCandidateSchema),
        thought: z.array(influenceCandidateSchema),
        opinion: z.array(influenceCandidateSchema),
      })
      .meta({
        description:
          'Heuristic candidates for review, never counted as influence: up to 20 per kind by similarity (and any labelled one in the range). Findings and thoughts come from the inner state; an opinion candidate pairs a reply with the closest earlier opinion statement.',
      }),
    labels: z
      .record(influenceKindSchema, z.strictObject({ uses: count, no: count, unsure: count }))
      .meta({
        description:
          "The owner's labels so far, per kind. Only `uses` is confirmed influence; `no` and `unsure` stay apart.",
      }),
    reliability: z
      .array(
        z.strictObject({
          kind: influenceKindSchema,
          band: z.enum(['under30', 'under40', 'under50', 'atLeast50']),
          uses: count,
          no: count,
          unsure: count,
          precision: z.number().nullable().meta({
            description:
              'uses / (uses + no) for labelled candidates in the band; null without any.',
          }),
        }),
      )
      .meta({
        description:
          'How far the similarity can be trusted: labels by similarity band (all labels so far).',
      }),
    vectorCost: z
      .array(
        z.strictObject({
          day: localDay,
          mindVectorsUsd: z.number().meta({ description: 'Thought, opinion and reply vectors.' }),
          mindImpactUsd: z.number().meta({ description: 'Reply-to-inner-state similarity.' }),
          calls: count,
        }),
      )
      .meta({
        description: 'Fact: the cost of the measuring itself per day (llm_calls by purpose).',
      }),
  })
  .meta({ title: 'AnalysisInfluence' });

/** The curiosity lifecycle of the range, from the mind events (facts only). */
export const analysisLifecycleSchema = z
  .strictObject({
    days: z.array(
      z.strictObject({
        day: localDay,
        created: count,
        answered: count,
        dropped: z.strictObject({ bored: count, crowdedOut: count, other: count }),
        merged: count,
        openAtEnd: count
          .nullable()
          .meta({ description: 'Open at the end of the day; null for a day not begun.' }),
      }),
    ),
    openAge: z
      .strictObject({ under1d: count, d1to3: count, d3to7: count, over7d: count })
      .meta({ description: 'Open curiosities at the end of the range by age.' }),
    openNeverResearched: count.meta({
      description: 'Open at the end of the range with no research run ever.',
    }),
    researchOutcomes: z
      .array(z.strictObject({ outcome: z.string(), runs: count }))
      .meta({ description: 'Research runs in the range by outcome, most first.' }),
  })
  .meta({ title: 'AnalysisLifecycle' });

/** One stored opinion of hers with its history. */
export const analysisOpinionSchema = z
  .strictObject({
    nodeId: z.string(),
    statement: z.string().meta({ description: 'The current statement.' }),
    status: z.string(),
    confidence: z.number().nullable(),
    createdAt: iso,
    changedInRange: z.boolean(),
    visibility: visibilitySchema,
    history: z
      .array(
        z.strictObject({
          at: iso,
          statement: z.string(),
          confidence: z.number(),
          reason: z.string().nullable(),
          runId: z.string().nullable(),
        }),
      )
      .meta({
        description:
          'Every statement it has had, oldest first, the last one current (stored by code with the reason and the run).',
      }),
    majorChanges: z
      .array(z.strictObject({ ts: iso, text: z.string(), runId: z.string().nullable() }))
      .meta({ description: 'Timeline entries of this opinion, oldest first.' }),
  })
  .meta({ title: 'AnalysisOpinion' });

/** One local day of the analysis. */
export const analysisDaySchema = z
  .strictObject({
    day: localDay,
    complete: z.boolean().meta({
      description: 'The day is over (the current day is partial; warnings about days skip it).',
    }),
    thoughts: z.strictObject({
      total: z.number().int(),
      outward: z.number().int(),
      inward: z.number().int(),
      inferred: z.number().int().meta({
        description:
          'Thoughts whose facing was not recorded, judged by their words (counted in outward or inward).',
      }),
    }),
    ticks: z.number().int().meta({ description: 'Thought ticks (first calls of mind_tick).' }),
    researchRuns: z
      .number()
      .int()
      .meta({ description: 'Research runs on a curiosity (its research events).' }),
    discoveryRuns: z
      .number()
      .int()
      .meta({ description: "Discovery roams: the mind's own runs and the heartbeat's web slots." }),
    webSlots: z
      .strictObject({
        used: z.number().int(),
        interrupted: z
          .number()
          .int()
          .meta({ description: 'Slots whose run broke off or was stopped (they use up nothing).' }),
        cap: z.number().int().meta({ description: 'mind.research.web_slots_per_day.' }),
      })
      .nullable()
      .meta({ description: 'null before the web slot log reaches back (see coverage).' }),
    readyCuriosities: z.number().int().meta({
      description:
        'Open curiosities at or above mind.research.itch_threshold at the end of the day.',
    }),
    heartbeats: z
      .strictObject({
        promise: z.number().int(),
        roam: z.number().int(),
        inner: z.number().int(),
        rest: z.number().int(),
        total: z.number().int(),
      })
      .nullable()
      .meta({ description: 'null before the heartbeat log reaches back (see coverage).' }),
    innerLifeUsd: z.number(),
    innerLifeCapUsd: z.number().nullable().meta({
      description:
        'llm.budget.daily_usd × inner_life_share of the current config; null when unknown.',
    }),
    spendUsd: z.number().meta({ description: 'Every model call of the day.' }),
  })
  .meta({ title: 'AnalysisDay' });

/** One thought in a repetition example. */
export const analysisThoughtSchema = z
  .strictObject({
    id: z.string(),
    ts: iso,
    excerpt: z.string().meta({ description: 'The first 160 characters of the thought.' }),
    visibility: visibilitySchema,
  })
  .meta({ title: 'AnalysisThought' });

/** `GET /api/v1/analysis`: a read-only analysis of a range of local days, for the owner. */
export const analysisSchema = z
  .strictObject({
    contractVersion: z.string(),
    timezone: z.string(),
    from: localDay,
    to: localDay,
    generatedAt: iso,
    coverage: z
      .strictObject({
        heartbeatsFrom: iso.nullable().meta({
          description:
            'The heartbeat log holds a limited number of entries: days before this time have no heartbeat counts. null: it holds everything recorded.',
        }),
        webSlotsFrom: iso
          .nullable()
          .meta({ description: 'The same for the web slot log; null: it holds everything.' }),
        thoughtsKeptDays: z.number().int().nullable().meta({
          description: 'Thoughts older than mind.thoughts.keep_days are pruned and not counted.',
        }),
      })
      .meta({ description: 'How far back the bounded logs reach.' }),
    warnings: z.array(analysisWarningSchema).meta({ description: 'Most important first.' }),
    days: z.array(analysisDaySchema).meta({ description: 'Every local day of the range.' }),
    topics: z.strictObject({
      researchRuns: z.number().int(),
      selfRuns: z
        .number()
        .int()
        .meta({ description: 'Research runs on curiosities about herself.' }),
      selfShare: z.number().nullable(),
      maxTopicShare: z.number().meta({ description: 'mind.boredom.max_topic_share.' }),
      top: z
        .array(
          z.strictObject({
            topic: z.string().meta({ description: 'The id of the topic root (a curiosity).' }),
            title: z.string(),
            runs: z.number().int(),
            share: z.number(),
            about: z.enum(['self', 'world']),
            visibility: visibilitySchema,
          }),
        )
        .meta({ description: 'Topics by research runs, most first (at most 10).' }),
    }),
    repetition: z.strictObject({
      thoughts: z.number().int(),
      repeating: z.number().int().meta({
        description: 'Thoughts that repeat one of the recent ones, by the rumination guard rule.',
      }),
      share: z.number().nullable(),
      longestRun: z.number().int().meta({ description: 'Most repeating thoughts in a row.' }),
      longestRunAt: iso.nullable().meta({ description: 'When that run started.' }),
      window: z.number().int().meta({ description: 'Recent thoughts compared with each one.' }),
      clusters: z
        .array(
          z.strictObject({
            size: z.number().int(),
            thoughts: z
              .array(analysisThoughtSchema)
              .meta({ description: 'At most 4, oldest first.' }),
          }),
        )
        .meta({ description: 'Up to 5 groups of thoughts that repeat each other, largest first.' }),
    }),
    curiosities: z.strictObject({
      openAtStart: z.number().int(),
      openAtEnd: z.number().int(),
      created: z.number().int(),
      answered: z.number().int(),
      dropped: z.strictObject({
        bored: z.number().int(),
        crowdedOut: z.number().int(),
        other: z.number().int(),
      }),
      merged: z.number().int().meta({ description: 'New questions merged into an open one.' }),
      selfShareAtEnd: z
        .number()
        .nullable()
        .meta({ description: 'Share of the open curiosities at the end that are about herself.' }),
      selfShareCap: z.number().meta({ description: 'mind.curiosities.self_share.' }),
      relatedLinksCreated: z.number().int(),
      nodesCreated: z.number().int().meta({ description: 'Mind nodes of every type created.' }),
    }),
    promises: z.strictObject({
      created: z.number().int(),
      closed: z.number().int(),
      dropped: z.number().int(),
      openAtEnd: z.number().int(),
      waitingOnOther: z
        .number()
        .int()
        .meta({ description: 'Open promises waiting on someone (as recorded now).' }),
      heartbeats: z.number().int().meta({ description: 'Heartbeats spent on promises.' }),
      heartbeatShare: z.number().nullable(),
    }),
    impact: mindImpactSchema.meta({ description: 'Whether her mind reaches her replies.' }),
    influence: analysisInfluenceSchema.meta({
      description: 'Context inclusion and notes opened in chat (facts; never called influence).',
    }),
    lifecycle: analysisLifecycleSchema,
    thoughtDays: z
      .array(
        z.strictObject({
          day: localDay,
          nodes: count.meta({ description: 'Fact: distinct mind nodes her thoughts named.' }),
          topics: count.meta({
            description: 'Fact: distinct topics (topic roots) of those nodes.',
          }),
        }),
      )
      .meta({ description: 'Topic spread of her thoughts per day (facing is in `days`).' }),
    development: z
      .strictObject({
        measured: count.meta({ description: 'Thoughts in the range with a vector.' }),
        items: z
          .array(
            z.strictObject({
              thoughtId: z.string(),
              ts: iso,
              excerpt: z.string(),
              earlierId: z.string(),
              earlierTs: iso,
              earlierExcerpt: z.string(),
              similarity: z.number(),
              sharedNodes: count.meta({ description: 'Fact: mind nodes both thoughts named.' }),
              visibility: visibilitySchema,
            }),
          )
          .meta({
            description:
              'Heuristic candidates: a thought related to an earlier one (similarity .60–.85: related, not a repeat), up to 20, most similar first.',
          }),
      })
      .meta({ description: 'Whether thoughts build on earlier ones (heuristic, for review).' }),
    opinions: z.array(analysisOpinionSchema).meta({
      description:
        'Stored opinions active at the end or changed in the range, newest change first.',
    }),
    topicDays: z
      .array(
        z.strictObject({
          day: localDay,
          researchRuns: count,
          selfRuns: count,
          top: z
            .strictObject({ topic: z.string(), title: z.string(), runs: count, share: z.number() })
            .nullable()
            .meta({ description: 'The topic with the most research runs that day.' }),
        }),
      )
      .meta({ description: 'Fact: research concentration per day.' }),
    health: z
      .strictObject({
        days: z.array(
          z.strictObject({
            day: localDay,
            failedRuns: count.meta({
              description: 'Background runs (not chat) that ended with an error or a limit.',
            }),
            interruptedRuns: count.meta({ description: 'Runs left interrupted by a stop.' }),
            droppedJobs: count.meta({ description: 'Jobs dropped after waiting too long.' }),
          }),
        ),
      })
      .meta({
        description:
          'Operational signals per day (web slots and spend are in `days`). Low activity is not a problem by itself.',
      }),
  })
  .meta({ title: 'Analysis' });

/** One open promise (`GET /api/v1/promises`). Owner only, like every route. */
export const openPromiseSchema = z
  .strictObject({
    id: z.string(),
    content: z.string(),
    person: z
      .strictObject({ id: z.string(), name: z.string() })
      .nullable()
      .meta({ description: 'Who it was made to; null for a promise to nobody in particular.' }),
    createdAt: iso,
    status: z.enum(['open', 'waiting_on_other']).meta({
      description:
        '`waiting_on_other`: it waits on the person or someone else; no heartbeat works on it.',
    }),
    dueAt: iso.nullable().meta({ description: 'Not before this time.' }),
    progressAt: iso.meta({ description: 'When it last moved.' }),
    heartbeatAt: iso.nullable().meta({ description: 'When a heartbeat last worked on it.' }),
    stale: z.boolean().meta({
      description:
        'No progress for `slowloop.promises.stale_days`: it is worth closing or dropping.',
    }),
    runId: z
      .string()
      .nullable()
      .meta({ description: 'The run that made the promise, when recorded.' }),
  })
  .meta({ title: 'OpenPromise' });

/** `GET /api/v1/promises`: every open promise, oldest first. */
export const closedPromiseSchema = z
  .strictObject({
    id: z.string(),
    content: z.string(),
    person: z.strictObject({ id: z.string(), name: z.string() }).nullable(),
    status: z.enum(['done', 'dropped']),
    closedAt: iso,
    runId: z.string().nullable(),
  })
  .meta({ title: 'ClosedPromise' });

export const openPromiseListSchema = z
  .strictObject({
    items: z.array(openPromiseSchema),
    recentlyClosed: z
      .array(closedPromiseSchema)
      .optional()
      .meta({ description: 'Promises closed (done) or dropped in the last 7 days, newest first.' }),
  })
  .meta({ title: 'OpenPromiseList' });

/** `promise_close` / `promise_drop` params: the promise the owner closes (done) or drops. */
export const promiseActionParamsSchema = z
  .strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) })
  .meta({ title: 'PromiseActionParams' });

// ── memories ──

const memoryStatus = z.enum(['open', 'done', 'archived']);

/** One memory entry as the owner's lists show it (never a deleted one). */
export const memoryItemSchema = z
  .strictObject({
    id: z.string(),
    kind: z.string().meta({ description: `One of ${MEMORY_KINDS.join(', ')}.` }),
    personId: z.string().nullable().meta({ description: 'Who it is about (PersonId).' }),
    personName: z.string().nullable().meta({ description: 'Their display name, when known.' }),
    title: z.string().nullable(),
    section: z
      .string()
      .nullable()
      .meta({ description: 'journal: recent_days | lessons | how_i_changed.' }),
    content: z.string(),
    status: memoryStatus,
    visibility: visibilitySchema,
    createdAt: iso,
    updatedAt: iso,
    revisions: z.number().int().meta({ description: 'How many earlier states are kept.' }),
    endsAt: iso.nullable().meta({
      description:
        'A thread that is a time-bound activity (a movie, an exam): its estimated end. Self-initiated messages wait until then.',
    }),
  })
  .meta({ title: 'MemoryItem' });

/** One earlier state of a memory: what it was before one change. */
export const memoryRevisionSchema = z
  .strictObject({
    rev: z.number().int().positive(),
    content: z.string(),
    title: z.string().nullable(),
    status: z.string(),
    visibility: visibilitySchema,
    changedByRunId: z.string().nullable().meta({ description: 'The run that made the change.' }),
    reason: z.string().nullable(),
    ts: iso.meta({ description: 'When the change was made.' }),
  })
  .meta({ title: 'MemoryRevision' });

/** `GET /api/v1/memories/{id}`: one memory with its revisions, newest first. */
export const memoryDetailSchema = z
  .strictObject({ memory: memoryItemSchema, revisions: z.array(memoryRevisionSchema) })
  .meta({ title: 'MemoryDetail' });

export const memoryPageSchema = pageSchema(memoryItemSchema, 'MemoryPage');

/** Query of `GET /memories`. */
export const memoriesQuerySchema = z.strictObject({
  q: common.q.meta({
    description: 'Full-text search (best match first); without it, newest first.',
  }),
  kind: z.enum(MEMORY_KINDS).optional(),
  ...person,
  status: memoryStatus.optional(),
  cursor: common.cursor,
  limit: common.limit,
});

/** `memory_revert` params: the memory and the revision to restore. */
/** `merge_apply` / `merge_reject` params: the proposal's id. */
export const mergeActionParamsSchema = z
  .strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) })
  .meta({ title: 'MergeActionParams' });

/** One side of a merge proposal: the memory as it is now (null when it is gone). */
const mergeEntrySchema = z
  .strictObject({ id: z.string(), content: z.string(), status: z.string() })
  .nullable();

/** One weekly near-duplicate merge proposal with both entries. */
export const mergeProposalSchema = z
  .strictObject({
    id: z.string(),
    createdAt: iso,
    kind: z.string(),
    similarity: z.number(),
    status: z.enum(['open', 'applied', 'rejected', 'stale']),
    decidedAt: iso.nullable(),
    visibility: visibilitySchema,
    target: mergeEntrySchema.meta({ description: 'The entry that is kept (merged into).' }),
    source: mergeEntrySchema.meta({ description: 'The entry merged into it and archived.' }),
  })
  .meta({ title: 'MergeProposal' });

/** `GET /api/v1/merges`: proposals, newest first. */
export const mergeListSchema = z
  .strictObject({ items: z.array(mergeProposalSchema) })
  .meta({ title: 'MergeList' });

/** Query of `GET /api/v1/merges`. */
export const mergesQuerySchema = z.strictObject({
  status: z.enum(['open', 'applied', 'rejected', 'stale', 'all']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export const memoryRevertParamsSchema = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    rev: z.number().int().min(1).max(1_000_000),
  })
  .meta({ title: 'MemoryRevertParams' });

/**
 * Owner request `memory_forget` (since 2.43.0): forget one memory entry for good, as her forget
 * tool does (its text is overwritten everywhere, its revisions too, and the mind node mirroring
 * it goes). Cannot be undone.
 */
export const memoryForgetParamsSchema = z
  .strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) })
  .meta({ title: 'MemoryForgetParams' });

/** A person's id as the API gives it (`discord:<id>`, …); never one that reads as an option. */
const personIdParam = z.string().regex(/^[a-z][a-z0-9_]{0,30}:[A-Za-z0-9_.:-]{1,100}$/);

/** Owner request `person_rename` (since 2.43.0): the name she knows a person by. */
export const personRenameParamsSchema = z
  .strictObject({ personId: personIdParam, name: z.string().trim().min(1).max(100) })
  .meta({ title: 'PersonRenameParams' });

/**
 * Owner request `person_forget` (since 2.43.0): forget a person for good, as their own deletion on
 * the talk page does: their talk page conversation, the memory entries and mind nodes private to
 * them alone, their talk sessions and their request to talk. Anything shared with others stays.
 * `confirmName` must be their current name (`name_mismatch` otherwise); the owner cannot be
 * forgotten (`owner`). Cannot be undone.
 */
export const personForgetParamsSchema = z
  .strictObject({ personId: personIdParam, confirmName: z.string().min(1).max(100) })
  .meta({ title: 'PersonForgetParams' });

// ── people ──

/** One person Yuki knows (`GET /api/v1/people` items). */
export const personSummarySchema = z
  .strictObject({
    id: z.string().meta({ description: 'PersonId (discord:…).' }),
    name: z.string(),
    isOwner: z.boolean(),
    outreach: z.enum(OUTREACH_LEVELS).meta({
      description:
        'Self-initiated messages in effect: the stored setting, else enabled for the owner and disabled for others.',
    }),
    lastDmAt: iso.nullable().meta({ description: 'The last message in a DM with them.' }),
    lastHeardAt: iso.nullable().meta({ description: 'The last message they wrote anywhere.' }),
    counts: z.strictObject({
      openThreads: z.number().int(),
      openPromises: z.number().int(),
      curiosities: z.number().int().meta({ description: 'Open curiosity memories about them.' }),
      facts: z.number().int().meta({ description: 'Open person facts.' }),
    }),
    mindNodes: z.number().int().meta({ description: 'Nodes of her mind about them.' }),
    liveNodes: z.record(z.string(), z.number().int()).meta({
      description:
        'Live mind nodes linked to them by type (commitment, deliverable, situation, ask, …); since 2.35.0.',
    }),
  })
  .meta({ title: 'PersonSummary' });

/** `GET /api/v1/people`: every known person, the most recent DM first. */
export const personListSchema = z
  .strictObject({ items: z.array(personSummarySchema) })
  .meta({ title: 'PersonList' });

/** `GET /api/v1/people/{id}`: one person with what Yuki keeps about them. */
export const personDetailSchema = z
  .strictObject({
    person: personSummarySchema,
    pages: z.array(memoryItemSchema).meta({
      description:
        "Yuki's pages about them in her own words, one per compartment (public and their private one).",
    }),
    threads: z.array(memoryItemSchema).meta({
      description: 'Open threads; an activity thread has `endsAt`.',
    }),
    promises: z
      .array(openPromiseSchema.extend({ visibility: visibilitySchema }))
      .meta({ description: 'Open promises made to them, oldest first.' }),
    curiosities: z.array(memoryItemSchema).meta({ description: 'Open curiosity memories.' }),
    facts: z.array(memoryItemSchema).meta({ description: 'Open person facts, newest 50.' }),
    mindNodes: z.array(
      z.strictObject({
        id: z.string(),
        type: z.string(),
        title: z.string(),
        status: z.string(),
        score: z.number().nullable(),
        visibility: visibilitySchema,
      }),
    ),
    runs: z.array(turnSummarySchema).meta({ description: 'Their last 20 turns, newest first.' }),
  })
  .meta({ title: 'PersonDetail' });

// ── global search ──

/** One row of a global search result. */
export const searchHitSchema = z
  .strictObject({
    id: z.string().meta({
      description: 'PersonId, memory id, message id, run id or mind node id, as the group says.',
    }),
    kind: z.string().meta({
      description:
        'person; the memory kind; user | yuki (messages); promise; the run kind; the mind node type.',
    }),
    title: z.string(),
    snippet: z
      .string()
      .nullable()
      .meta({ description: 'A short excerpt, at most 200 characters.' }),
    personId: z.string().nullable(),
    personName: z.string().nullable(),
    when: iso.nullable().meta({
      description:
        'Last heard from (people), last change (memories, promises, mind nodes), sent (messages), started (runs).',
    }),
    visibility: visibilitySchema
      .nullable()
      .meta({ description: 'The label of the item; null for a person (people carry none).' }),
    runId: z.string().nullable().meta({ description: 'The run of a run or of a message by Yuki.' }),
  })
  .meta({ title: 'SearchHit' });

/** `GET /api/v1/search`: hits grouped by what they are, each group best match first. */
export const searchResultSchema = z
  .strictObject({
    people: z.array(searchHitSchema),
    memories: z.array(searchHitSchema).meta({ description: 'Every kind but promises.' }),
    messages: z.array(searchHitSchema),
    promises: z.array(searchHitSchema),
    runs: z.array(searchHitSchema),
    mindNodes: z.array(searchHitSchema),
  })
  .meta({ title: 'SearchResult' });

/** Query of `GET /search`. */
export const searchQuerySchema = z.strictObject({
  q: z.string().min(1).max(200).optional().meta({
    description: 'What to look for (at most 200 characters); without it, every group is empty.',
  }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .meta({ description: 'Hits per group (default 5).' }),
});

// ── counts ──

/** `GET /api/v1/turns/stats`: counts for the filters of `GET /turns`. */
export const turnStatsSchema = z
  .strictObject({
    total: z.number().int(),
    byKind: z.record(z.string(), z.number().int()),
    byOutcome: z
      .record(z.string(), z.number().int())
      .meta({ description: 'Unfinished runs count as `running`.' }),
    costUsd: z.number().meta({ description: 'Model spend of the matching runs.' }),
  })
  .meta({ title: 'TurnStats' });

/** `GET /api/v1/activity-log/stats`: counts for the filters of `GET /activity-log`. */
export const activityLogStatsSchema = z
  .strictObject({
    total: z.number().int(),
    byCategory: z
      .record(z.enum(ACTIVITY_LOG_CATEGORIES), z.number().int())
      .meta({ description: 'Every category, 0 when none.' }),
  })
  .meta({ title: 'ActivityLogStats' });

/** The live persona for the web platform's editor (`GET /api/v1/persona`). */
/** `GET /api/v1/backup`: the state of the backups, as the daemon's database records it. */
export const backupStatusSchema = z
  .strictObject({
    lastRunAt: iso.nullable().meta({ description: 'The last backup run (scheduled or by hand).' }),
    local: z
      .strictObject({ exportFiles: z.number().int() })
      .nullable()
      .meta({ description: 'The local DB copy and export of the last run.' }),
    jobs: z
      .array(
        z.strictObject({
          name: z.enum(['backup', 'backup_check', 'restore_test']),
          lastRunAt: iso.nullable(),
          outcome: z.string().nullable(),
        }),
      )
      .meta({ description: 'The scheduled backup, repository check and restore test jobs.' }),
    targets: z
      .array(
        z.strictObject({
          name: z.string(),
          backup: z
            .strictObject({
              at: iso,
              ok: z.boolean(),
              snapshot: z.string().optional(),
              files: z.number().int().optional(),
              error: z.string().optional(),
            })
            .nullable(),
          check: z
            .strictObject({ at: iso, ok: z.boolean(), error: z.string().optional() })
            .nullable(),
          restoreTest: z
            .strictObject({
              at: iso,
              ok: z.boolean(),
              snapshot: z.string().optional(),
              error: z.string().optional(),
            })
            .nullable(),
          lastProblem: z
            .strictObject({
              at: iso,
              step: z.enum(['backup', 'check', 'restore_test']),
              code: z.string().meta({
                description:
                  'unreachable | not_initialized | restic_failed | no_password | integrity | …',
              }),
              message: z.string().meta({ description: 'The redacted error, clipped.' }),
            })
            .nullable()
            .optional()
            .meta({
              description:
                'The last failed step of the target. A later success does not clear it, so a failure followed by a good backup stays visible. Absent from cores before 2.20.0; null when none is recorded.',
            }),
        }),
      )
      .meta({ description: 'The restic targets by name (repository addresses are left out).' }),
  })
  .meta({ title: 'BackupStatus' });

export const livePersonaSchema = z
  .strictObject({
    files: z
      .array(
        z.strictObject({
          name: personaFileName,
          content: z.string(),
          sha256: sha256Hex,
          bytes: z.number().int(),
        }),
      )
      .meta({ description: 'Editable files: regular, at most 256 KiB, UTF-8; by name.' }),
    base: personaBase.meta({
      description:
        'SHA-256 of every live regular persona file, including ones too large to edit: the set an apply or rollback request is checked against.',
    }),
    skipped: z.array(
      z.strictObject({
        name: z.string(),
        reason: z.enum(['symlink', 'not_regular', 'too_large', 'not_utf8']),
      }),
    ),
  })
  .meta({ title: 'LivePersona' });

/** Every contract published under docs/contracts (file stem → schema). */
export const CONTRACTS = {
  'log-event': logEventSchema,
  'turn-summary': turnSummarySchema,
  'run-detail': runDetailSchema,
  trace: traceSchema,
  'message-run': messageRunSchema,
  'activity-log-entry': activityLogEntrySchema,
  'cost-summary': costSummarySchema,
  reminder: reminderSchema,
  job: jobSchema,
  status: statusSchema,
  error: errorBodySchema,
  export: exportDocumentSchema,
  'admin-request': adminRequestSchema,
  'persona-apply-params': personaApplyParamsSchema,
  'persona-rollback-params': personaRollbackParamsSchema,
  'admin-result': adminResultSchema,
  'persona-history': personaHistorySchema,
  persona: livePersonaSchema,
  'backup-status': backupStatusSchema,
  'config-view': configViewSchema,
  'config-apply-params': configApplyParamsSchema,
  'config-rollback-params': configRollbackParamsSchema,
  'config-history': configHistorySchema,
  'merge-list': mergeListSchema,
  'mind-timeline': mindTimelineSchema,
  'mind-ideas': mindIdeasSchema,
  'idea-decide-params': ideaDecideParamsSchema,
  'influence-label-params': influenceLabelParamsSchema,
  'production-list': productionListSchema,
  'production-detail': productionDetailSchema,
  'production-review-params': productionReviewParamsSchema,
  'production-new-params': productionNewParamsSchema,
  'mind-revert-params': mindRevertParamsSchema,
  'content-list': contentListSchema,
  'content-detail': contentDetailSchema,
  'content-new-params': contentNewParamsSchema,
  'content-decide-params': contentDecideParamsSchema,
  'content-approve-params': contentApproveParamsSchema,
  'content-edit-params': contentEditParamsSchema,
  'content-publish-params': contentPublishParamsSchema,
  'content-plan-params': contentPlanParamsSchema,
  'content-image-params': contentImageParamsSchema,
  'merge-action-params': mergeActionParamsSchema,
  'open-promises': openPromiseListSchema,
  'closed-promise': closedPromiseSchema,
  'mind-graph': mindGraphSchema,
  'mind-event': mindEventSchema,
  'mind-node-detail': mindNodeDetailSchema,
  'mind-export': mindExportDocumentSchema,
  'run-export': runExportDocumentSchema,
  'talk-message': talkMessageSchema,
  'talk-history': talkHistorySchema,
  'talk-message-params': talkMessageParamsSchema,
  'talk-accepted': talkAcceptedSchema,
  'talk-logged-in': talkLoggedInSchema,
  'talk-discord-login-params': talkDiscordLoginParamsSchema,
  'talk-session': talkSessionSchema,
  'talk-sessions': talkSessionsSchema,
  'talk-my-data': talkMyDataSchema,
  'talk-delete-me-params': talkDeleteMeParamsSchema,
  'talk-deleted': talkDeletedSchema,
  'talk-revoke-params': talkRevokeParamsSchema,
  'talk-applicant-decide-params': talkApplicantDecideParamsSchema,
  'talk-applicant-voice-params': talkApplicantVoiceParamsSchema,
  'talk-applicant-invite-params': talkApplicantInviteParamsSchema,
  'talk-stream-event': talkStreamEventSchema,
  'talk-voice': talkVoiceSchema,
  'talk-speech-params': talkSpeechParamsSchema,
  'talk-transcribe-params': talkTranscribeParamsSchema,
  'talk-transcript': talkTranscriptSchema,
  'stage-profile': stageProfileSchema,
  analysis: analysisSchema,
  thought: thoughtSchema,
  'update-params': updateParamsSchema,
  releases: releasesSchema,
  'voicelab-params': voicelabParamsSchema,
  'voicelab-variants': voicelabVariantsSchema,
  'persona-epoch-new-params': personaEpochNewParamsSchema,
  'persona-epoch-revert-params': personaEpochRevertParamsSchema,
  'promise-action-params': promiseActionParamsSchema,
  'memory-item': memoryItemSchema,
  'memory-detail': memoryDetailSchema,
  'memory-revert-params': memoryRevertParamsSchema,
  'memory-forget-params': memoryForgetParamsSchema,
  'person-rename-params': personRenameParamsSchema,
  'person-forget-params': personForgetParamsSchema,
  'person-summary': personSummarySchema,
  'person-detail': personDetailSchema,
  'search-result': searchResultSchema,
  'turn-stats': turnStatsSchema,
  'activity-log-stats': activityLogStatsSchema,
  'mind-node-list': mindNodeListSchema,
  'mind-state': mindStateSchema,
  'mind-step': mindStepSchema,
  'mind-step-page': mindStepPageSchema,
  'mind-stimuli': mindStimuliSchema,
  'mind-map': mindMapSchema,
  'mind-capabilities': mindCapabilitiesSchema,
  'person-now': personNowSchema,
  fronts: frontsSchema,
  conversations: conversationsSchema,
  attention: attentionSchema,
  'live-event': liveEventSchema,
  'health-activity': healthActivitySchema,
  'analysis-bundle': analysisBundleSchema,
  'mind-transition-params': mindTransitionParamsSchema,
  'capability-decide-params': capabilityDecideParamsSchema,
  'ask-answer-params': askAnswerParamsSchema,
  'mode-set-params': modeSetParamsSchema,
} as const;

export type TurnSummary = z.infer<typeof turnSummarySchema>;
export type RunDetail = z.infer<typeof runDetailSchema>;
export type LogEvent = z.infer<typeof logEventSchema>;
export type ActivityLogEntryContract = z.infer<typeof activityLogEntrySchema>;
export type CostRow = z.infer<typeof costRowSchema>;
export type CostSummary = z.infer<typeof costSummarySchema>;
export type Reminder = z.infer<typeof reminderSchema>;
export type Job = z.infer<typeof jobSchema>;
export type Status = z.infer<typeof statusSchema>;
export type ErrorBody = z.infer<typeof errorBodySchema>;
export type ExportDocument = z.infer<typeof exportDocumentSchema>;
export type Analysis = z.infer<typeof analysisSchema>;
export type AnalysisWarning = z.infer<typeof analysisWarningSchema>;
export type AnalysisDay = z.infer<typeof analysisDaySchema>;
/** The influence part of an analysis. */
export type AnalysisInfluence = z.infer<typeof analysisInfluenceSchema>;
/** The curiosity lifecycle of an analysis. */
export type AnalysisLifecycle = z.infer<typeof analysisLifecycleSchema>;
/** One influence candidate. */
export type InfluenceCandidate = z.infer<typeof influenceCandidateSchema>;
/** One opinion of an analysis. */
export type AnalysisOpinion = z.infer<typeof analysisOpinionSchema>;
export type PersonaApplyParams = z.infer<typeof personaApplyParamsSchema>;
export type PersonaRollbackParams = z.infer<typeof personaRollbackParamsSchema>;
export type AdminRequest = z.infer<typeof adminRequestSchema>;
export type AdminResult = z.infer<typeof adminResultSchema>;
export type AdminResultCode = z.infer<typeof adminResultCodeSchema>;
export type PersonaHistory = z.infer<typeof personaHistorySchema>;
export type LivePersona = z.infer<typeof livePersonaSchema>;
export type BackupStatus = z.infer<typeof backupStatusSchema>;
/** A recently closed promise. */
export type ClosedPromiseItem = z.infer<typeof closedPromiseSchema>;
/** Mind API types. */
export type MindGraph = z.infer<typeof mindGraphSchema>;
export type MindEvent = z.infer<typeof mindEventSchema>;
export type MindNodeDetail = z.infer<typeof mindNodeDetailSchema>;
export type ThoughtItem = z.infer<typeof thoughtSchema>;
/** The mind export document. */
export type MindExportDocument = z.infer<typeof mindExportDocumentSchema>;
/** The export document of one run. */
export type RunExportDocument = z.infer<typeof runExportDocumentSchema>;
/** One message of the talk page. */
export type TalkMessage = z.infer<typeof talkMessageSchema>;
export type TalkVoice = z.infer<typeof talkVoiceSchema>;
/** The talk page's sessions. */
export type TalkSessions = z.infer<typeof talkSessionsSchema>;
/** A talk page person's own data (since 2.41.0). */
export type TalkMyData = z.infer<typeof talkMyDataSchema>;
/** What deleting a talk page person's data removed (since 2.41.0). */
export type TalkDeleted = z.infer<typeof talkDeletedSchema>;
/** One event of the talk stream. */
export type TalkStreamEvent = z.infer<typeof talkStreamEventSchema>;
/** Her avatar's body language as the API serves it. */
export type StageProfileContract = z.infer<typeof stageProfileSchema>;
/** One open promise as `GET /api/v1/promises` lists it. */
export type OpenPromiseItem = z.infer<typeof openPromiseSchema>;
export type UpdateParams = z.infer<typeof updateParamsSchema>;
export type Releases = z.infer<typeof releasesSchema>;
export type VoicelabParams = z.infer<typeof voicelabParamsSchema>;
/** One memory as the owner's API lists it. */
export type MemoryItem = z.infer<typeof memoryItemSchema>;
/** One memory with its revisions. */
export type MemoryDetail = z.infer<typeof memoryDetailSchema>;
/** One person as `GET /api/v1/people` lists them. */
export type PersonSummary = z.infer<typeof personSummarySchema>;
/** One person with what Yuki keeps about them. */
export type PersonDetail = z.infer<typeof personDetailSchema>;
/** Counts of matching turns. */
export type TurnStats = z.infer<typeof turnStatsSchema>;
/** Counts of matching activity log lines. */
export type ActivityLogStats = z.infer<typeof activityLogStatsSchema>;
/** A global search result. */
export type GlobalSearchResult = z.infer<typeof searchResultSchema>;
/** One row of a global search result. */
export type GlobalSearchHit = z.infer<typeof searchHitSchema>;
/** `GET /api/v1/config`. */
export type ConfigView = z.infer<typeof configViewSchema>;
/** `config_apply` params. */
export type ConfigApplyParams = z.infer<typeof configApplyParamsSchema>;
/** The saved config files. */
export type ConfigHistory = z.infer<typeof configHistorySchema>;
/** `GET /api/v1/merges`. */
export type MergeList = z.infer<typeof mergeListSchema>;
/** `GET /api/v1/mind/timeline`. */
export type MindTimeline = z.infer<typeof mindTimelineSchema>;
/** `GET /api/v1/mind/ideas`. */
export type MindIdeas = z.infer<typeof mindIdeasSchema>;
/** `GET /api/v1/productions`. */
export type ProductionList = z.infer<typeof productionListSchema>;
/** `GET /api/v1/productions/{id}`. */
export type ProductionDetail = z.infer<typeof productionDetailSchema>;
/** `GET /api/v1/content`. */
export type ContentList = z.infer<typeof contentListSchema>;
/** One item of `GET /api/v1/content`. */
export type ContentSummary = z.infer<typeof contentSummarySchema>;
/** `GET /api/v1/content/{id}`. */
export type ContentDetail = z.infer<typeof contentDetailSchema>;
export type MindImpact = z.infer<typeof mindImpactSchema>;
export type MindExposureItem = z.infer<typeof mindExposureSchema>;
