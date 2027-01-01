import { z } from 'zod';

/** ULID. */
export const ulidSchema = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/, 'must be a ULID');
/** `"<platform>:<platform_user_id>"`. */
export const personIdSchema = z.string().regex(/^[a-z]+:[^\s:]+$/, 'must be "<platform>:<id>"');
/** Channel key such as `discord:dm:1579…`. */
export const channelIdSchema = z.string().regex(/^[a-z]+:\S+$/, 'must be "<platform>:<key>"');

/** Front an event came from. */
export const FRONT_SOURCES = [
  'discord_dm',
  'discord_channel',
  'discord_voice',
  'twitch_chat',
  'web_chat',
  'internal',
] as const;
/** A front source. */
export type FrontSource = (typeof FRONT_SOURCES)[number];

/** Event kinds. */
export const EVENT_KINDS = [
  'message',
  'reaction',
  'presence',
  'proactive_request',
  'enrichment_ready',
  'owner_command',
  'system',
  'expression_chosen',
] as const;
/** An event kind. */
export type EventKind = (typeof EVENT_KINDS)[number];

/** Who may see a piece of information. */
export const visibilitySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('public') }),
  z.strictObject({
    kind: z.literal('private'),
    audience: z.array(personIdSchema).min(1, 'private audience must not be empty'),
  }),
]);
/** Visibility label. */
export type Visibility = z.infer<typeof visibilitySchema>;

/** Speaker reference on an event. */
export const personRefSchema = z.strictObject({
  id: personIdSchema,
  name: z.string().min(1),
});
/** Speaker reference on an event. */
export type PersonRef = z.infer<typeof personRefSchema>;

/** An attachment on an event. Always has the event's visibility. */
export const attachmentSchema = z.strictObject({
  id: ulidSchema,
  kind: z.enum(['image', 'audio', 'file']),
  mime: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storagePath: z.string().min(1),
  caption: z.string().optional(),
});
/** An attachment on an event. */
export type Attachment = z.infer<typeof attachmentSchema>;

const base = {
  id: ulidSchema,
  ts: z.iso.datetime({ offset: true }),
  source: z.enum(FRONT_SOURCES),
  channel: channelIdSchema,
  person: personRefSchema.optional(),
  text: z.string().optional(),
  addressed: z.boolean(),
  visibility: visibilitySchema,
  attachments: z.array(attachmentSchema).default([]),
  causation: ulidSchema.optional(),
};

const externalSource = z.enum([
  'discord_dm',
  'discord_channel',
  'discord_voice',
  'twitch_chat',
  'web_chat',
]);

/** Meta of a `message` event: adapter-specific fields plus optional notes about skipped files. */
export const messageMetaSchema = z.looseObject({
  /** Platform message id(s), used for replies and feedback. */
  platformMessageId: z.string().optional(),
  /** Id of the message this one replies to, if any. */
  replyToPlatformMessageId: z.string().optional(),
  /** Notes such as "[image too large]" for attachments that were not stored. */
  attachmentNotes: z.array(z.string()).optional(),
});

/** Meta of a `reaction` event. */
export const reactionMetaSchema = z.looseObject({
  emoji: z.string().min(1),
  /** Platform id of Yuki's message that was reacted to. */
  targetPlatformMessageId: z.string().min(1),
  removed: z.boolean().default(false),
});

/** Meta of a `presence` event. */
export const presenceMetaSchema = z.looseObject({
  action: z.enum(['voice_join', 'voice_leave', 'stream_start', 'stream_stop']),
});

/** What one outreach is about. */
export const outreachMetaSchema = z.strictObject({
  kind: z.enum(['follow_up', 'check_in', 'ask_opinion', 'share', 'content', 'deliver', 'ask']),
  thread: z.strictObject({ id: z.string().min(1), text: z.string().min(1) }).optional(),
  share: z
    .strictObject({
      id: z.string().min(1),
      item: z.string().min(1),
      why: z.string().min(1),
      url: z.string().optional(),
    })
    .optional(),
  /** deliver: finished work she owes them (deliverable nodes), carried in the message. */
  deliver: z
    .strictObject({
      ids: z.array(z.string().min(1)).min(1).max(20),
      title: z.string().min(1),
      body: z.string(),
      /** Long work: offer it in a short line (what it is, one highlight); give it when they want it. */
      offer: z.boolean().optional(),
      /** Something she kept to share with them (not work they asked for). */
      kept: z.boolean().optional(),
      /**
       * Pictures she made that go with it: each workspace media path with what it shows (the
       * words it was made from), so what she writes matches the picture.
       */
      media: z
        .array(
          z.strictObject({
            path: z.string().min(1).max(200),
            shows: z.string().max(500).nullable(),
          }),
        )
        .max(4)
        .optional(),
    })
    .optional(),
  /** ask: a question only they can answer, and why she asks. */
  ask: z
    .strictObject({ id: z.string().min(1), question: z.string().min(1), why: z.string() })
    .optional(),
  /** content: the item of her content hub that waits for the owner. */
  content: z
    .strictObject({ id: z.string().min(1), title: z.string().min(1), status: z.string().min(1) })
    .optional(),
});
/** What one outreach is about. */
export type OutreachMeta = z.infer<typeof outreachMetaSchema>;

/** Payload of a `proactive_request`, carried in `meta`. */
export const proactiveMetaSchema = z.looseObject({
  /** Recipient. */
  person: personIdSchema,
  reason: z.string().min(1),
  origin: z.enum(['self', 'requested']),
  /** Set by code from the turn author, never by the model. */
  requested_by: personIdSchema.optional(),
  draft: z.string().optional(),
  /** Reminder row that produced this request, if any. */
  reminder_id: z.string().optional(),
  /** Delivered after downtime. */
  late: z.boolean().optional(),
  /** Submitted by code for a heartbeat initiative; never cancelled by a model. */
  initiative: z.boolean().optional(),
  /** The outreach kind code picked, with its thread or share item. */
  outreach: outreachMetaSchema.optional(),
});

/** Payload of an `enrichment_ready` event. */
export const enrichmentMetaSchema = z.looseObject({
  summary: z.string().min(1),
});

/** Payload of an `owner_command` event. */
export const ownerCommandMetaSchema = z.looseObject({
  name: z.enum(['mode', 'status', 'pause', 'resume', 'budget', 'forget']),
  args: z.array(z.string()).default([]),
  /** `discord` when typed in a DM, `cli` from yukictl. */
  via: z.enum(['discord', 'cli']),
});

/** Payload of an `expression_chosen` event: the expression added to a reply. */
export const expressionMetaSchema = z.looseObject({
  run_id: z.string().min(1),
  mood: z.string().min(1),
  expression: z.string().min(1),
  position: z.enum(['start', 'end']),
});

/** Payload of a `system` event. */
export const systemMetaSchema = z.looseObject({
  type: z.enum(['startup', 'shutdown', 'budget', 'error', 'job']),
  detail: z.string().optional(),
});

const messageEvent = z
  .strictObject({
    ...base,
    kind: z.literal('message'),
    source: externalSource,
    person: personRefSchema,
    meta: messageMetaSchema.default({}),
  })
  .refine(
    (e) =>
      (e.text?.trim() ?? '') !== '' ||
      e.attachments.length > 0 ||
      (e.meta.attachmentNotes?.length ?? 0) > 0,
    {
      error: 'a message needs text or attachments',
      path: ['text'],
    },
  );

const reactionEvent = z.strictObject({
  ...base,
  kind: z.literal('reaction'),
  source: externalSource,
  person: personRefSchema,
  meta: reactionMetaSchema,
});

const presenceEvent = z.strictObject({
  ...base,
  kind: z.literal('presence'),
  source: externalSource,
  meta: presenceMetaSchema,
});

const proactiveEvent = z
  .strictObject({
    ...base,
    kind: z.literal('proactive_request'),
    source: z.literal('internal'),
    meta: proactiveMetaSchema,
  })
  .refine((e) => e.meta.origin === 'self' || e.meta.requested_by !== undefined, {
    error: 'requested reminders need requested_by',
    path: ['meta', 'requested_by'],
  });

const enrichmentEvent = z.strictObject({
  ...base,
  kind: z.literal('enrichment_ready'),
  source: z.literal('internal'),
  causation: ulidSchema,
  meta: enrichmentMetaSchema,
});

const ownerCommandEvent = z.strictObject({
  ...base,
  kind: z.literal('owner_command'),
  meta: ownerCommandMetaSchema,
});

const expressionEvent = z.strictObject({
  ...base,
  kind: z.literal('expression_chosen'),
  source: z.literal('internal'),
  meta: expressionMetaSchema,
});

const systemEvent = z.strictObject({
  ...base,
  kind: z.literal('system'),
  source: z.literal('internal'),
  meta: systemMetaSchema,
});

/** Schema of every event kind, keyed by kind. */
export const eventSchemas = {
  message: messageEvent,
  reaction: reactionEvent,
  presence: presenceEvent,
  proactive_request: proactiveEvent,
  enrichment_ready: enrichmentEvent,
  owner_command: ownerCommandEvent,
  system: systemEvent,
  expression_chosen: expressionEvent,
} as const satisfies Record<EventKind, z.ZodType>;

/** The `YukiEvent` schema: a union discriminated by `kind`. */
export const yukiEventSchema = z.discriminatedUnion('kind', [
  messageEvent,
  reactionEvent,
  presenceEvent,
  proactiveEvent,
  enrichmentEvent,
  ownerCommandEvent,
  systemEvent,
  expressionEvent,
]);

/** A normalized input or internal signal. */
export type YukiEvent = z.infer<typeof yukiEventSchema>;
/** Event input before defaults (attachments, meta) are applied. */
export type YukiEventInput = z.input<typeof yukiEventSchema>;
/** The event of a given kind. */
export type EventOf<K extends EventKind> = Extract<YukiEvent, { kind: K }>;
