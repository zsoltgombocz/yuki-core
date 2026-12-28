import { z } from 'zod';
import type { AnyTool } from '@yuki/agent';

/**
 * The kinds of lane a run happens in. A lane decides only safety and privacy:
 * everything else is offered everywhere.
 *
 * - `owner_dm`: the owner's own direct messages (the only trusted lane);
 * - `dm`: someone else's direct messages;
 * - `channel`: a public or group channel;
 * - `web_talk`: the talk page (a web session, never trusted with code);
 * - `voice`: a voice conversation;
 * - `twitch_chat`: a stream chat (public);
 * - `background`: her own background runs (no person in the lane).
 */
export const LANE_KINDS = [
  'owner_dm',
  'dm',
  'channel',
  'web_talk',
  'voice',
  'twitch_chat',
  'background',
] as const;

/** A kind of lane (see {@link LANE_KINDS}). */
export type LaneKind = (typeof LANE_KINDS)[number];

/** The lanes where code may run (shell, her own tools). */
export const TRUSTED_LANES: readonly LaneKind[] = ['owner_dm'];

/** Lanes everyone can read. */
export const PUBLIC_LANES: readonly LaneKind[] = ['channel', 'twitch_chat'];

/** Status of a capability as she sees it. */
export type CapabilityStatus = 'available' | 'degraded' | 'missing';

const id = z.string().regex(/^[a-z][a-z0-9_]{1,40}$/);

/** Validation of a {@link CapabilityManifest}. */
export const capabilityManifestSchema = z.strictObject({
  id,
  name: z.string().min(1).max(60),
  purpose: z.string().min(1).max(300),
  introduction: z.string().min(1).max(1200),
  tools: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,63}$/)).min(1),
  lanes: z
    .strictObject({
      allow: z.array(z.enum(LANE_KINDS)).min(1).optional(),
      deny: z.array(z.enum(LANE_KINDS)).optional(),
    })
    .optional(),
  publicOnlyTools: z.array(z.string()).optional(),
  backgroundOnlyTools: z.array(z.string()).optional(),
  ownerTurnTools: z.array(z.string()).optional(),
  othersTurnTools: z.array(z.string()).optional(),
  costNotes: z.string().max(300).optional(),
  version: z.string().min(1).max(40),
  status: z.enum(['available', 'missing']).optional(),
});

/**
 * What a capability module says about itself. The introduction is written once
 * by the developer or the owner, in plain words, and shown to her once when the
 * module is installed or its version changes.
 */
export type CapabilityManifest = {
  /** Stable id, e.g. `notes`. */
  id: string;
  /** Short name for her abilities line, e.g. "your notes". */
  name: string;
  /** What it is for, in one sentence (the "what you can do" list). */
  purpose: string;
  /** How to use it, in plain words: shown to her once on install or change. */
  introduction: string;
  /** The tools of the module (each tool belongs to exactly one module). */
  tools: string[];
  /** Lanes where the module is offered: safety and privacy only. */
  lanes?: { allow?: LaneKind[]; deny?: LaneKind[] };
  /** Tools that write something public: not offered when the run's audience is private. */
  publicOnlyTools?: string[];
  /**
   * Tools offered only to her background runs: conversation turns get a focused set,
   * so a chat model sees fewer, clearer tools. Not a safety rule: in a conversation she
   * hands such work on as a promise.
   */
  backgroundOnlyTools?: string[];
  /**
   * Tools that answer only the owner's own turn in a conversation (the tool refuses
   * anyone else's): not offered in another person's turn, where they could only fail.
   */
  ownerTurnTools?: string[];
  /**
   * Tools for someone else's turn (asking the owner something): not offered in the
   * owner's own turn, where she simply asks them.
   */
  othersTurnTools?: string[];
  /** What it costs, if anything (shown in the list). */
  costNotes?: string;
  /** Changing it introduces the module again. */
  version: string;
  /** `missing`: installed but not usable in this deployment (e.g. not configured). */
  status?: 'available' | 'missing';
};

/**
 * Something that turns an outside signal into percepts (Discord, voice,
 * Twitch, vision). Its contract is the loop's; a module may bring one.
 */
export type CapabilitySense = {
  source: string;
  start(emit: (percept: unknown) => void): Promise<void>;
  stop(): Promise<void>;
};

/** Something that carries her output out (a message, a stream). The loop's contract. */
export type CapabilityAct = { target: string };

/** A capability module: its manifest, its tools and, later, senses and acts. */
export type CapabilityModule = {
  manifest: CapabilityManifest;
  tools: AnyTool[];
  senses?: CapabilitySense[];
  acts?: CapabilityAct[];
  /**
   * A status the module knows better than its outcome counts (e.g. `degraded`
   * while a spending cap is reached); undefined: the mind's status stands.
   */
  liveStatus?: () => CapabilityStatus | undefined;
};
