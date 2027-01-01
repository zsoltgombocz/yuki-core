import { z } from 'zod';
import { visibilitySchema } from '@yuki/events';
import { MIND_EDGE_KINDS, MIND_NODE_TYPES } from '@yuki/memory';

/**
 * Contracts of the monitor pages of the one-mind runtime: what she sees (State), what she
 * decided (steps), what waits (stimuli), what she can do (capabilities), her nodes, a
 * person's "now", the fronts, the conversations, what needs the owner, and the merged live
 * timeline. Every item carries its visibility label; the owner's token sees everything,
 * an `audience` query narrows a read to what that audience may see.
 */

const iso = z.iso.datetime({ offset: true });
const personId = z.string().regex(/^[A-Za-z0-9_:.-]{1,100}$/);
const nodeId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/**
 * `audience` query: `public`, a PersonId for what a DM with that person may show, or an id
 * without a colon: a person's id as stored, or a talk session id (read as the session's person).
 */
export const audienceQuery = z
  .string()
  .regex(/^(public|[A-Za-z0-9_.-]{1,40}:[A-Za-z0-9_.:-]{1,60}|[A-Za-z0-9_.-]{1,100})$/)
  .optional()
  .meta({
    description:
      "Narrow the read to what an audience may see: `public`, or a PersonId (what a DM with that person may show). An id without a colon is a person id as stored or a talk session id, read as that session's person; an unknown one is refused (400). Absent: the owner, everything.",
  });

const limitQuery = z.coerce.number().int().min(1).max(1000).optional();

// ── nodes ──

/** One node of the one-mind store as the monitor pages show it. */
export const mindNodeItemSchema = z
  .strictObject({
    id: z.string(),
    type: z.enum(MIND_NODE_TYPES),
    title: z.string(),
    status: z.string(),
    phase: z
      .string()
      .nullable()
      .meta({ description: 'active | waiting | done | closed; null before the store has phases.' }),
    score: z.number().nullable(),
    activation: z.number().nullable(),
    dueAt: iso.nullable(),
    endsAt: iso.nullable(),
    deliveredAt: iso.nullable(),
    groundId: z.string().nullable().meta({ description: 'What a curiosity grew from.' }),
    people: z.array(z.strictObject({ personId: z.string(), role: z.string() })),
    createdAt: iso,
    updatedAt: iso,
    allowed: z.array(z.string()).optional().meta({
      description:
        "The statuses `mind_transition` may move it to now, from its type's move table (`/mind/nodes`; empty: none).",
    }),
    visibility: visibilitySchema,
  })
  .meta({ title: 'MindNodeItem' });

/** Query of `GET /mind/nodes`. */
export const mindNodesQuerySchema = z.strictObject({
  type: z
    .string()
    .regex(/^[a-z_]{1,30}(,[a-z_]{1,30})*$/)
    .optional()
    .meta({ description: 'Comma-separated node types.' }),
  phase: z.enum(['active', 'waiting', 'done', 'closed']).optional(),
  person: personId.optional().meta({ description: 'Only nodes linked to this PersonId.' }),
  audience: audienceQuery,
  limit: limitQuery,
  cursor: z.string().min(1).max(200).optional(),
});

/** `GET /mind/nodes`. */
export const mindNodeListSchema = z
  .strictObject({ items: z.array(mindNodeItemSchema), nextCursor: z.string().nullable() })
  .meta({ title: 'MindNodeList' });

// ── node references ──

/**
 * The type and title next to a node id, resolved through the request's audience: both null
 * when the audience may not see the node or it no longer exists (closed and archived nodes
 * keep theirs).
 */
const refFields = {
  type: z
    .enum(MIND_NODE_TYPES)
    .nullable()
    .optional()
    .meta({ description: 'The node type; null when the audience may not see it or it is gone.' }),
  title: z
    .string()
    .nullable()
    .optional()
    .meta({ description: 'The node title; null when the audience may not see it or it is gone.' }),
};

/** A node id with its type and title (both null when not visible to the audience or gone). */
export const nodeRefSchema = z.strictObject({
  id: z.string(),
  type: z.enum(MIND_NODE_TYPES).nullable(),
  title: z.string().nullable(),
});

// ── State ──

/** One item the State block showed, with its rank score and section. */
export const stateItemSchema = z.strictObject({
  id: z.string(),
  section: z.string().nullable().meta({ description: 'with_you | since | me | abilities.' }),
  score: z.number().nullable(),
  ...refFields,
});

/** One State block as it was sent with a run. */
export const stateBlockRecordSchema = z
  .strictObject({
    runId: z.string(),
    at: iso,
    kind: z.string().meta({ description: 'The run kind: chat | proactive | step | …' }),
    lane: z.string().nullable(),
    laneName: z.string().nullable(),
    personId: z.string().nullable(),
    tokens: z.number().int(),
    text: z.string().meta({ description: 'The State block as the model saw it.' }),
    items: z.array(stateItemSchema),
    leftOut: z.array(
      z.strictObject({ id: z.string(), score: z.number().nullable(), ...refFields }),
    ),
    visibility: visibilitySchema,
  })
  .meta({ title: 'StateBlockRecord' });

/** One message of a recorded prompt, as text (images as a marker, tool calls by name). */
const promptMessageSchema = z.strictObject({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  text: z.string(),
});

/** The prompt of one conversation run (chat or proactive) exactly as the model got it. */
export const promptRecordSchema = z
  .strictObject({
    runId: z.string(),
    at: iso,
    kind: z.string().meta({ description: 'The run kind: chat | proactive.' }),
    purpose: z.string(),
    lane: z.string().nullable(),
    laneName: z.string().nullable(),
    personId: z.string().nullable(),
    model: z.string().nullable().meta({ description: 'The model that answered the call.' }),
    inputTokens: z
      .number()
      .nullable()
      .meta({ description: 'Input tokens as the provider counted them.' }),
    contextTokens: z
      .number()
      .int()
      .nullable()
      .meta({ description: "The builder's estimate of the assembled context." }),
    layers: z
      .array(z.strictObject({ layer: z.string(), tokens: z.number().int() }))
      .meta({ description: 'Estimated tokens per context layer.' }),
    tools: z.array(z.string()).meta({ description: 'The tools offered with the call.' }),
    systemId: z
      .string()
      .nullable()
      .meta({ description: 'Key into `prompts.systems`: the cached core of the system prompt.' }),
    messages: z.array(promptMessageSchema).meta({
      description:
        'The rest of the prompt in order: the system parts after the core (now, style examples, the person, the State), then the conversation and the turn. Long texts are cut.',
    }),
    visibility: visibilitySchema,
  })
  .meta({ title: 'PromptRecord' });

/** Query of `GET /mind/state`. */
export const mindStateQuerySchema = z.strictObject({
  audience: audienceQuery,
  person: personId.optional(),
  lane: z.string().min(1).max(200).optional(),
});

/** `GET /mind/state`: the last State block per lane (and person). */
export const mindStateSchema = z
  .strictObject({
    items: z.array(stateBlockRecordSchema),
    available: z
      .boolean()
      .meta({ description: 'False when traces are off: no State block can be shown.' }),
  })
  .meta({ title: 'MindState' });

// ── steps ──

/** One action of a step and what the code made of it. */
export const stepActionSchema = z.strictObject({
  action: z
    .record(z.string(), z.unknown())
    .meta({ description: 'The action as chosen: `kind` and its fields (ids, reasons).' }),
  accepted: z.boolean(),
  reason: z.string().nullable().meta({ description: 'Why the code refused it (a code).' }),
  outcome: z.string().nullable().meta({ description: 'What happened when it ran (a code).' }),
  nodes: z.array(nodeRefSchema).optional().meta({
    description:
      'The nodes the action names (`nodeId`, `nodeIds`, `askId`) with their type and title.',
  }),
});

/** One step of the loop: stimulus → working set → actions → accepted or rejected. */
export const mindStepSchema = z
  .strictObject({
    id: z.number().int(),
    at: iso,
    stimulus: z.strictObject({
      key: z.string(),
      kind: z.string(),
      priority: z.number().int(),
      dueAt: iso.nullable(),
      nodeId: z.string().nullable(),
      nodeType: refFields.type,
      nodeTitle: refFields.title,
      personId: z.string().nullable(),
    }),
    thought: z.string().nullable(),
    workingSet: z
      .strictObject({
        items: z.array(z.strictObject({ id: z.string(), score: z.number(), ...refFields })),
        leftOut: z.array(z.strictObject({ id: z.string(), score: z.number(), ...refFields })),
      })
      .nullable(),
    actions: z.array(stepActionSchema),
    runId: z.string().nullable(),
    costUsd: z.number().nullable(),
    durationMs: z.number().int().nullable(),
    visibility: visibilitySchema,
  })
  .meta({ title: 'MindStep' });

/** Query of `GET /mind/steps`. */
export const mindStepsQuerySchema = z.strictObject({
  since: iso.optional(),
  until: iso.optional(),
  kind: z
    .string()
    .regex(/^[a-z_]{1,40}$/)
    .optional()
    .meta({ description: 'Stimulus kind.' }),
  rejected: z
    .enum(['true', 'false'])
    .optional()
    .meta({ description: '`true`: only steps with a refused action.' }),
  audience: audienceQuery,
  limit: limitQuery,
  cursor: z.string().min(1).max(200).optional(),
});

/** `GET /mind/steps`, newest first. */
export const mindStepPageSchema = z
  .strictObject({ items: z.array(mindStepSchema), nextCursor: z.string().nullable() })
  .meta({ title: 'MindStepPage' });

// ── stimuli ──

/** One stimulus waiting in the queue. */
export const stimulusItemSchema = z.strictObject({
  key: z.string(),
  kind: z.string(),
  priority: z.number().int(),
  dueAt: iso,
  nodeId: z.string().nullable(),
  personId: z.string().nullable(),
  summary: z.string().nullable().meta({ description: 'A short line written by code.' }),
  visibility: visibilitySchema,
});

/** `GET /mind/stimuli`: the queue, what runs now, and her next wake. */
export const mindStimuliSchema = z
  .strictObject({
    available: z.boolean().meta({ description: 'False when the loop is not running here.' }),
    pending: z.array(stimulusItemSchema),
    running: z
      .strictObject({
        key: z.string(),
        kind: z.string(),
        startedAt: iso,
        nodeId: z.string().optional().meta({
          description:
            'Since 2.45.0: the node the running stimulus is about, when it is about one.',
        }),
      })
      .nullable(),
    nextWake: z.strictObject({ at: iso, why: z.string() }).nullable(),
  })
  .meta({ title: 'MindStimuli' });

/** Query of the reads that take only an audience. */
export const audienceOnlyQuerySchema = z.strictObject({ audience: audienceQuery });

// ── the Mind page's map ──

/** What a node is on the Mind page's map. */
export const MIND_MAP_KINDS = ['question', 'finding', 'doing', 'promise', 'opinion'] as const;

/** One topic drawn as an island: the line of questions that grew from one root question. */
export const mindMapIslandSchema = z.strictObject({
  id: z.string().meta({ description: 'The root question of the topic.' }),
  label: z.string().meta({ description: 'The root question, at most 32 characters.' }),
  nodeIds: z.array(z.string()),
  from: z
    .array(z.string())
    .meta({ description: 'Islands a question of this one grew out of (an arrow each).' }),
  flags: z.strictObject({
    now: z.boolean().meta({ description: 'She is on it now, or touched it in the last hour.' }),
    rewordings: z
      .number()
      .int()
      .nonnegative()
      .meta({ description: 'The largest number of times a question here was asked (0: none).' }),
    stuck: z.boolean(),
    private: z.boolean().meta({ description: 'Something in it is not public.' }),
  }),
});

/** One dot of the map. */
export const mindMapNodeSchema = z.strictObject({
  id: z.string(),
  type: z.enum(MIND_NODE_TYPES),
  kind: z.enum(MIND_MAP_KINDS),
  label: z.string().meta({ description: 'At most 32 characters; never the body.' }),
  status: z.string(),
  open: z.boolean(),
  today: z.boolean().meta({ description: "Touched today, in the owner's time zone." }),
  at: iso.meta({ description: 'When it last changed.' }),
  islandId: z.string().nullable(),
  computedTopic: z.boolean().meta({
    description:
      'The island was chosen by similarity (a finding no question links to): never a "how she got here" step.',
  }),
  loop: z
    .strictObject({
      id: z.string(),
      count: z.number().int().min(2),
      memberIds: z.array(z.string()),
    })
    .nullable()
    .meta({ description: 'The question asked again and again: this node stands for all of them.' }),
  private: z.boolean(),
});

/** `GET /api/v1/mind/map` (since 2.45.0): her mind as the owner's Mind page draws it. */
export const mindMapSchema = z
  .strictObject({
    islands: z
      .array(mindMapIslandSchema)
      .meta({ description: 'At most 14 topics of 3 nodes or more, the busiest first.' }),
    aboutYou: z
      .strictObject({ nodeIds: z.array(z.string()) })
      .meta({ description: 'What she knows about the owner: never among her findings.' }),
    loose: z
      .strictObject({ nodeIds: z.array(z.string()) })
      .meta({ description: 'Findings that belong to no island.' }),
    nodes: z.array(mindMapNodeSchema),
    edges: z
      .array(z.strictObject({ from: z.string(), to: z.string(), kind: z.enum(MIND_EDGE_KINDS) }))
      .meta({ description: 'Links inside one island only.' }),
    foundOut: z
      .array(
        z.strictObject({
          nodeId: z.string(),
          label: z.string(),
          said: z.string().nullable().meta({ description: 'Her own words about it, if any.' }),
          fromNodeId: z.string().nullable().meta({ description: 'The question it came from.' }),
          at: iso,
        }),
      )
      .meta({
        description: 'Findings of today and yesterday, newest first; never about the owner.',
      }),
    stuck: z
      .array(
        z.strictObject({
          nodeId: z.string(),
          kind: z.enum(['promise', 'loop']),
          label: z.string(),
          reason: z.string().nullable(),
          moves: z
            .array(z.string())
            .meta({ description: 'Statuses `mind_transition` may move it to.' }),
        }),
      )
      .meta({
        description: 'Open promises she cannot finish, and questions asked 10 times or more.',
      }),
    nowNodeId: z.string().nullable().meta({ description: 'What she works on now, when known.' }),
  })
  .meta({ title: 'MindMap' });

// ── capabilities ──

/** One capability she has, with how it has gone. */
export const capabilityItemSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  status: z.string().meta({ description: 'available | degraded | missing | requested | …' }),
  purpose: z.string().nullable(),
  introduction: z.string().nullable(),
  tools: z.array(z.string()),
  version: z.string().nullable(),
  okCount: z.number().int(),
  failCount: z.number().int(),
  lastError: z.string().nullable().meta({ description: 'An error code, never tool output.' }),
  lastUsedAt: iso.nullable(),
  needsDecision: z.boolean().optional().meta({
    description:
      'Waits for the owner: she asked for it or lacks it (requested, missing), raised it, or it blocks an open node; false once the owner decided and nothing moved since.',
  }),
  visibility: visibilitySchema,
});

/** Something she could not do. */
export const gapItemSchema = z.strictObject({
  id: z.string(),
  capability: z.string(),
  detail: z.string(),
  status: z.string().meta({ description: 'observed | raised | resolved | wontfix.' }),
  count: z.number().int(),
  firstAt: iso,
  lastAt: iso,
  needsDecision: z.boolean().optional().meta({
    description:
      'Waits for the owner: she asked for it or lacks it (requested, missing), raised it, or it blocks an open node; false once the owner decided and nothing moved since.',
  }),
  visibility: visibilitySchema,
});

/** `GET /mind/capabilities`. */
export const mindCapabilitiesSchema = z
  .strictObject({ items: z.array(capabilityItemSchema), gaps: z.array(gapItemSchema) })
  .meta({ title: 'MindCapabilities' });

// ── person now ──

/** `GET /people/{id}/now`: what is live between her and one person. */
export const personNowSchema = z
  .strictObject({
    personId: z.string(),
    name: z.string().nullable(),
    commitments: z.array(mindNodeItemSchema),
    deliverables: z.array(mindNodeItemSchema),
    situations: z.array(mindNodeItemSchema),
    asks: z.array(mindNodeItemSchema),
    facts: z.array(mindNodeItemSchema),
    impression: mindNodeItemSchema.nullable(),
    lastContactAt: iso.nullable(),
  })
  .meta({ title: 'PersonNow' });

// ── fronts ──

/** One sense (an input adapter) and its health. */
export const frontItemSchema = z.strictObject({
  source: z.string().meta({
    description: 'discord_text | discord_dm | web_talk | voice | twitch_chat | vision | …',
  }),
  name: z.string().nullable(),
  connected: z.boolean().nullable().meta({ description: 'Null when the adapter does not say.' }),
  lastEventAt: iso.nullable(),
  backlog: z.number().int().nullable(),
  detail: z.string().nullable(),
});

/** `GET /fronts`. */
export const frontsSchema = z
  .strictObject({
    items: z.array(frontItemSchema),
    live: z
      .boolean()
      .meta({ description: 'True when the adapters report; false: derived from stored events.' }),
  })
  .meta({ title: 'Fronts' });

// ── conversations ──

/** One conversation (a lane with recent messages). */
export const conversationItemSchema = z.strictObject({
  lane: z.string(),
  laneName: z.string(),
  kind: z.enum(['dm', 'channel', 'talk', 'other']),
  active: z.boolean(),
  lastMessageAt: iso,
  lastSpeaker: z.enum(['user', 'yuki']),
  people: z.array(z.strictObject({ id: z.string(), name: z.string().nullable() })),
  messages24h: z.number().int(),
  lastRunId: z.string().nullable(),
  lastMood: z.string().nullable(),
  recent: z
    .array(
      z.strictObject({
        at: iso,
        role: z.enum(['user', 'yuki']),
        personId: z.string().nullable(),
        text: z.string().meta({ description: 'The message text, at most 200 characters.' }),
      }),
    )
    .optional()
    .meta({
      description:
        'The last messages (`messages` of the query, default 5), oldest first, each one only when the audience may see it.',
    }),
  visibility: visibilitySchema,
});

/** Query of `GET /conversations`. */
export const conversationsQuerySchema = z.strictObject({
  active: z
    .enum(['true', 'false'])
    .optional()
    .meta({ description: '`true`: only conversations with a message in the last 15 minutes.' }),
  audience: audienceQuery,
  limit: limitQuery,
  messages: z.coerce
    .number()
    .int()
    .min(0)
    .max(20)
    .optional()
    .meta({ description: 'How many of the last messages each item carries (default 5, 0: none).' }),
});

/** `GET /conversations`, the most recent first. */
export const conversationsSchema = z
  .strictObject({ items: z.array(conversationItemSchema) })
  .meta({ title: 'Conversations' });

// ── attention ──

/** Kinds of things that need the owner. */
export const ATTENTION_KINDS = [
  'owner_ask',
  'capability_request',
  'capability_gap',
  'content_review',
  'stale_commitment',
  'merge',
  'budget',
  'backup',
  'update',
  'persona_request',
  'analysis_warning',
  'talk_request',
] as const;

/** One thing that needs the owner. */
export const attentionItemSchema = z.strictObject({
  id: z.string().meta({ description: 'Stable: kind and the id of what it points at.' }),
  kind: z.enum(ATTENTION_KINDS),
  severity: z.enum(['info', 'warn', 'alert']),
  title: z.string(),
  detail: z.string().nullable(),
  at: iso.nullable(),
  ref: z.strictObject({ type: z.string(), id: z.string() }).nullable(),
  visibility: visibilitySchema,
  show: z
    .strictObject({
      said: z.string().optional().meta({ description: 'Her own words about it.' }),
      text: z.string().optional().meta({ description: 'The post text to read before approving.' }),
      facts: z
        .array(z.strictObject({ label: z.string(), value: z.string() }))
        .optional()
        .meta({ description: 'Short facts to decide by (e.g. a Discord account and its age).' }),
    })
    .optional()
    .meta({
      description: 'Since 2.44.0: what to show with the item so it can be decided in place.',
    }),
});

/** `GET /attention`: what needs the owner, the most urgent first. */
export const attentionSchema = z
  .strictObject({
    items: z.array(attentionItemSchema),
    counts: z.record(z.string(), z.number().int()),
  })
  .meta({ title: 'Attention' });

// ── health activity ──

/** Query of `GET /health/activity`. */
export const healthActivityQuerySchema = z.strictObject({
  hours: z.coerce
    .number()
    .int()
    .min(1)
    .max(168)
    .optional()
    .meta({ description: 'Hours of the per-hour series, newest last (default 24).' }),
  days: z.coerce
    .number()
    .int()
    .min(1)
    .max(31)
    .optional()
    .meta({ description: 'Days of the job history (default 7).' }),
});

/** `GET /health/activity`: steps and model calls per hour, job history, the last doctor check. */
export const healthActivitySchema = z
  .strictObject({
    hours: z.array(
      z.strictObject({
        hour: iso.meta({ description: 'Start of the hour (UTC).' }),
        steps: z.number().int(),
        llmSteps: z.number().int().meta({ description: 'Steps that called a model.' }),
        llmCalls: z.number().int(),
        llmErrors: z.number().int(),
        costUsd: z.number(),
      }),
    ),
    jobs: z
      .array(
        z.strictObject({
          name: z.string(),
          runs: z.number().int(),
          failures: z.number().int(),
          lastRunAt: iso.nullable(),
          lastOutcome: z.string().nullable(),
        }),
      )
      .meta({
        description:
          'Per background job: runs and failed runs over `days` (from the run records of its kind), and its last run.',
      }),
    doctor: z
      .strictObject({
        at: iso,
        passed: z.number().int(),
        failed: z.array(z.string()),
        automatic: z.boolean(),
      })
      .nullable()
      .meta({ description: 'The last doctor check the daemon knows of; null when none.' }),
    today: z
      .strictObject({
        day: z.string().meta({ description: 'The local day (YYYY-MM-DD) the counts are for.' }),
        steps: z.number().int().meta({ description: 'Decision steps of the loop today.' }),
        deferred: z
          .number()
          .int()
          .meta({ description: 'Stimuli held back today (the night, a pause, a moved wake).' }),
      })
      .nullable()
      .optional()
      .meta({
        description:
          "The loop's step count of the local day (a number to watch, not a cap); null when the loop does not run.",
      }),
  })
  .meta({ title: 'HealthActivity' });

// ── live timeline ──

/** One event of the merged live timeline. */
export const liveEventSchema = z
  .strictObject({
    source: z.enum(['mind', 'step', 'activity', 'message']),
    id: z.string().meta({ description: 'The id within its source.' }),
    ts: iso,
    title: z.string(),
    runId: z.string().nullable(),
    nodeId: z.string().nullable(),
    lane: z.string().nullable(),
    visibility: visibilitySchema,
  })
  .meta({ title: 'LiveEvent' });

/** Query of `GET /live/stream`. */
export const liveStreamQuerySchema = z.strictObject({
  audience: audienceQuery,
  resume: z
    .string()
    .regex(/^\d{1,15}-\d{1,15}-\d{1,15}-\d{1,15}$/)
    .optional()
    .meta({ description: 'Resume after this SSE id (or send `Last-Event-ID`).' }),
});

// ── admin actions ──

/** `mind_transition` params: move one node to another status, as the owner. */
export const mindTransitionParamsSchema = z
  .strictObject({
    nodeId,
    to: z.string().regex(/^[a-z_]{1,30}$/),
    from: z
      .string()
      .regex(/^[a-z_]{1,30}$/)
      .optional()
      .meta({ description: 'The status the owner saw; `stale` when it has moved since.' }),
    reason: z.string().min(1).max(300).optional(),
  })
  .meta({ title: 'MindTransitionParams' });

/** `capability_decide` params: grant or decline a capability she asked for, or a gap. */
export const capabilityDecideParamsSchema = z
  .strictObject({
    id: nodeId.meta({ description: 'The capability or gap node.' }),
    decision: z.enum(['grant', 'decline', 'defer']),
    note: z.string().min(1).max(500).optional(),
  })
  .meta({ title: 'CapabilityDecideParams' });

/** `ask_answer` params: the owner's answer to one of her asks. */
export const askAnswerParamsSchema = z
  .strictObject({ askId: nodeId, text: z.string().min(1).max(4000) })
  .meta({ title: 'AskAnswerParams' });

/** `mode_set` params: the daemon's mode, or a pause of her own initiative. */
export const modeSetParamsSchema = z
  .strictObject({
    mode: z.enum(['private', 'stream', 'quiet']).optional(),
    paused: z
      .boolean()
      .optional()
      .meta({ description: 'Pause or resume her own initiative (the loop); replies still go.' }),
    minutes: z
      .number()
      .int()
      .min(1)
      .max(7 * 24 * 60)
      .optional()
      .meta({ description: 'How long the change lasts; absent: until changed again.' }),
  })
  .refine((p) => p.mode !== undefined || p.paused !== undefined, 'mode or paused is required')
  .meta({ title: 'ModeSetParams' });

export type MindNodeItem = z.infer<typeof mindNodeItemSchema>;
export type MindMap = z.infer<typeof mindMapSchema>;
export type MindNodeList = z.infer<typeof mindNodeListSchema>;
export type StateBlockRecord = z.infer<typeof stateBlockRecordSchema>;
export type PromptRecord = z.infer<typeof promptRecordSchema>;
export type MindState = z.infer<typeof mindStateSchema>;
export type MindStep = z.infer<typeof mindStepSchema>;
export type NodeRef = z.infer<typeof nodeRefSchema>;
export type MindStepPage = z.infer<typeof mindStepPageSchema>;
export type StimulusItem = z.infer<typeof stimulusItemSchema>;
export type MindStimuli = z.infer<typeof mindStimuliSchema>;
export type CapabilityItem = z.infer<typeof capabilityItemSchema>;
export type GapItem = z.infer<typeof gapItemSchema>;
export type MindCapabilities = z.infer<typeof mindCapabilitiesSchema>;
export type PersonNowView = z.infer<typeof personNowSchema>;
export type FrontItem = z.infer<typeof frontItemSchema>;
export type Fronts = z.infer<typeof frontsSchema>;
export type ConversationItem = z.infer<typeof conversationItemSchema>;
export type Conversations = z.infer<typeof conversationsSchema>;
export type AttentionItem = z.infer<typeof attentionItemSchema>;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];
export type Attention = z.infer<typeof attentionSchema>;
export type HealthActivity = z.infer<typeof healthActivitySchema>;
export type LiveEvent = z.infer<typeof liveEventSchema>;
export type MindTransitionParams = z.infer<typeof mindTransitionParamsSchema>;
export type CapabilityDecideParams = z.infer<typeof capabilityDecideParamsSchema>;
export type AskAnswerParams = z.infer<typeof askAnswerParamsSchema>;
export type ModeSetParams = z.infer<typeof modeSetParamsSchema>;

// ── AI-analysis bundle ──

const localDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Query of `GET /export/analysis`. */
export const analysisBundleQuerySchema = z.strictObject({
  from: localDay.meta({ description: 'First local day (config timezone), inclusive.' }),
  to: localDay
    .optional()
    .meta({ description: 'Last local day, inclusive (default: from). At most export_max_days.' }),
  anonymize: z.enum(['true', 'false']).optional().meta({
    description:
      '`true`: person ids, names and Discord ids replaced by stable placeholders (for sharing with an outside AI).',
  }),
});

const snapshotNode = mindNodeItemSchema.extend({
  body: z.string(),
  data: z.record(z.string(), z.unknown()),
});
const snapshot = z.strictObject({
  at: iso,
  nodes: z.array(snapshotNode),
  edges: z.array(
    z.strictObject({
      from: z.string(),
      to: z.string(),
      kind: z.enum(MIND_EDGE_KINDS),
      visibility: visibilitySchema,
    }),
  ),
});
const minutes = z.number().nullable();

/** The KPIs of an analysis bundle, computed by code (definitions in `readme`). */
export const analysisKpisSchema = z.strictObject({
  days: z.array(
    z.strictObject({
      day: localDay,
      steps: z.number().int(),
      rejectedActions: z.number().int(),
      crowdedOut: z.number().int(),
      dropped: z.number().int(),
      messages: z.number().int(),
      costUsd: z.number(),
    }),
  ),
  deliverableLatency: z.strictObject({
    commitments: z.number().int(),
    delivered: z.number().int(),
    medianMinutes: minutes,
    p90Minutes: minutes,
    neverDelivered: z.number().int(),
  }),
  groundedCuriosity: z.strictObject({
    created: z.number().int(),
    grounded: z.number().int(),
    share: z.number().nullable(),
  }),
  stateHitRate: z.strictObject({
    asked: z.number().int(),
    hits: z.number().int(),
    rate: z.number().nullable(),
  }),
  replyStateSimilarity: z.strictObject({
    measured: z.number().int(),
    median: z.number().nullable(),
    mean: z.number().nullable(),
  }),
  mindImpact: z.strictObject({
    replies: z.number().int(),
    withThought: z.number().int(),
    withFinding: z.number().int(),
    thoughtMedian: z.number().nullable(),
    findingMedian: z.number().nullable(),
  }),
  actions: z.strictObject({
    total: z.number().int(),
    accepted: z.number().int(),
    rejected: z.number().int(),
    offMenu: z.number().int(),
  }),
  toolCalls: z.number().int(),
  toolFailures: z.number().int(),
  toolCrashes: z.number().int(),
  invalidResponses: z.number().int(),
  stepsPerDay: z.number().nullable(),
  costPerDayUsd: z.number().nullable(),
});

/** One message of a conversation in the bundle. */
const bundleMessage = z.strictObject({
  id: z.string(),
  ts: iso,
  role: z.enum(['user', 'yuki']),
  personId: z.string().nullable(),
  text: z.string(),
  mood: z.string().nullable(),
  runId: z.string().nullable(),
  visibility: visibilitySchema,
});

/** The AI-analysis bundle: one JSON document with a README for an AI reader. */
export const analysisBundleSchema = z
  .strictObject({
    readme: z
      .array(z.string())
      .meta({ description: 'For the reader: what each section is and how the KPIs are computed.' }),
    bundleVersion: z.literal(1),
    contractVersion: z.string(),
    coreVersion: z.string().nullable(),
    generatedAt: iso,
    timezone: z.string(),
    from: localDay,
    to: localDay,
    anonymized: z.boolean(),
    settings: z.record(z.string(), z.union([z.number(), z.boolean(), z.string(), z.null()])),
    mind: z.strictObject({ atStart: snapshot, atEnd: snapshot }),
    steps: z.array(mindStepSchema),
    stateBlocks: z.array(stateBlockRecordSchema),
    prompts: z.strictObject({
      systems: z
        .record(z.string(), z.string())
        .meta({ description: 'The cached cores of the system prompts, each kept once.' }),
      items: z.array(promptRecordSchema),
    }),
    conversations: z.array(
      z.strictObject({
        lane: z.string(),
        laneName: z.string(),
        kind: conversationItemSchema.shape.kind,
        messages: z.array(bundleMessage),
      }),
    ),
    commitments: z.array(
      z.strictObject({
        id: z.string(),
        type: z.enum(MIND_NODE_TYPES),
        title: z.string(),
        status: z.string(),
        personIds: z.array(z.string()),
        createdAt: iso,
        dueAt: iso.nullable(),
        fulfilledAt: iso.nullable(),
        deliveredAt: iso.nullable(),
        closedAt: iso.nullable(),
        latencyMinutes: minutes,
        history: z.array(
          z.strictObject({
            ts: iso,
            type: z.string(),
            status: z.string().nullable(),
            reason: z.string().nullable(),
            runId: z.string().nullable(),
          }),
        ),
        visibility: visibilitySchema,
      }),
    ),
    capabilities: z.strictObject({
      tools: z.array(
        z.strictObject({
          tool: z.string(),
          calls: z.number().int(),
          ok: z.number().int(),
          failed: z.number().int(),
          crashes: z.number().int(),
          unknown: z.number().int(),
          invalidArguments: z.number().int(),
        }),
      ),
      nodes: z.array(capabilityItemSchema),
      gaps: z.array(gapItemSchema),
    }),
    asks: z.array(
      z.strictObject({
        id: z.string(),
        title: z.string(),
        status: z.string(),
        personIds: z.array(z.string()),
        createdAt: iso,
        answeredAt: iso.nullable(),
        visibility: visibilitySchema,
      }),
    ),
    costs: z.strictObject({
      totalUsd: z.number(),
      byKind: z.array(
        z.strictObject({ kind: z.string(), calls: z.number().int(), costUsd: z.number() }),
      ),
      byModel: z.array(
        z.strictObject({
          model: z.string(),
          calls: z.number().int(),
          inputTokens: z.number().int(),
          outputTokens: z.number().int(),
          costUsd: z.number(),
        }),
      ),
    }),
    kpis: analysisKpisSchema,
  })
  .meta({ title: 'AnalysisBundle' });

export type AnalysisBundle = z.infer<typeof analysisBundleSchema>;
export type AnalysisKpis = z.infer<typeof analysisKpisSchema>;
