import { z } from 'zod';
import { err, ok, type PersonId } from '@yuki/kernel';
import type { ActAdapter } from '@yuki/orchestrator';
import { defineTool, toolError, type AnyTool } from '@yuki/agent';
import type { CapabilityModule } from '@yuki/capabilities';
import type { DiscordVoice, DiscordVoiceStatus } from '@yuki/adapters-discord';

/** Where the voice front is once Discord is up (the tools are installed before it exists). */
export type VoiceRef = { current?: DiscordVoice };

/**
 * `voice_join` and `voice_leave`: she joins or leaves a voice channel when the
 * owner asks in a conversation (only on the owner's own turn; never from her
 * background runs). The voice front checks the channel is configured.
 */
export function voiceTools(ref: VoiceRef, ownerId: PersonId): AnyTool[] {
  const ownerTurn = (author: { id: string } | undefined) =>
    author?.id === ownerId
      ? ok(undefined)
      : err(toolError('not_allowed', 'only the owner can ask for this'));
  const front = () => {
    const v = ref.current;
    return v ? ok(v) : err(toolError('not_available', 'voice channels are not set up'));
  };
  return [
    defineTool({
      name: 'voice_join',
      description:
        'Join a Discord voice channel to talk there, when the owner asks. Without channel_id you join the channel the owner is in (or the only one you may join).',
      schema: z.strictObject({
        channel_id: z
          .string()
          .regex(/^\d{5,25}$/)
          .optional()
          .describe('Id of the voice channel.'),
      }),
      timeoutMs: 30_000,
      resultCap: 300,
      runKinds: ['chat'],
      async execute(args, ctx) {
        const allowed = ownerTurn(ctx.turnAuthor);
        if (!allowed.ok) return allowed;
        const v = front();
        if (!v.ok) return v;
        const r = await v.value.join('owner', args.channel_id);
        if (!r.ok) return err(toolError(r.error.code, r.error.message));
        return ok(JSON.stringify({ ok: true, joined: r.value.name }));
      },
    }),
    defineTool({
      name: 'voice_leave',
      description: 'Leave the Discord voice channel you are in, when the owner asks.',
      schema: z.strictObject({}),
      timeoutMs: 10_000,
      resultCap: 200,
      runKinds: ['chat'],
      execute(_args, ctx) {
        const allowed = ownerTurn(ctx.turnAuthor);
        if (!allowed.ok) return Promise.resolve(allowed);
        const v = front();
        if (!v.ok) return Promise.resolve(v);
        const r = v.value.leave('owner');
        if (!r.ok) return Promise.resolve(err(toolError(r.error.code, r.error.message)));
        return Promise.resolve(ok(JSON.stringify({ ok: true, left: true })));
      },
    }),
  ];
}

/** The voice channels capability: introduced to her once, with its two tools. */
export function voiceModule(ref: VoiceRef, ownerId: PersonId): CapabilityModule {
  const tools = voiceTools(ref, ownerId);
  return {
    manifest: {
      id: 'discord_voice',
      name: 'Discord voice channels',
      purpose: 'join a Discord voice channel and talk there out loud, when the owner asks',
      introduction:
        'You can now be in a Discord voice channel: voice_join joins one when the owner asks (the one they are in, if they do not say which), voice_leave leaves it. There you hear the people you listen to and answer out loud; keep spoken answers short and natural. If someone starts talking while you speak, you stop.',
      tools: tools.map((t) => t.name),
      lanes: { deny: ['background'] },
      version: '1',
    },
    tools,
  };
}

/**
 * The voice front as the monitor's `/fronts` shows it: connected or not, the
 * channel, who she listens to there, the floor, and when she last heard someone.
 */
export function voiceFront(s: DiscordVoiceStatus): {
  source: string;
  name?: string;
  connected: boolean;
  lastEventAt?: string;
  detail: string;
} {
  return {
    source: 'discord_voice',
    ...(s.channelName !== undefined ? { name: s.channelName } : {}),
    connected: s.connected,
    ...(s.lastHeardAt !== undefined ? { lastEventAt: s.lastHeardAt } : {}),
    detail: s.connected
      ? `${s.floor}; listening to ${s.listeners.length > 0 ? s.listeners.join(', ') : 'nobody here'}; ${String(s.sessions)} open listening session(s)`
      : 'not in a voice channel',
  };
}

/**
 * The voice act, only for the channel the Discord voice front is in: a reply
 * for a voice lane she has left is not spoken (and not stored as said). With
 * no front (a player given from outside) every voice lane goes through.
 */
export function onlyWhereConnected(act: ActAdapter, ref: VoiceRef): ActAdapter {
  return {
    target: act.target,
    send(a) {
      const front = ref.current;
      if (front && front.connectedLane() !== a.lane)
        return Promise.resolve(
          err({ code: 'not_connected', message: 'she is not in that voice channel' }),
        );
      return act.send(a);
    },
  };
}
