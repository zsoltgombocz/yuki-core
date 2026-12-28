import {
  err,
  ok,
  toError,
  type AppError,
  type ChannelId,
  type Clock,
  type Config,
  type Logger,
  type PersonId,
  type Result,
  type TimerHandle,
} from '@yuki/kernel';
import type { Visibility } from '@yuki/events';
import { PUBLIC, privateTo, type PersonRepository } from '@yuki/memory';
import type { AudioFormat, TranscriberSession, VoiceListener } from '@yuki/voice';
import { discordPerson, voiceChannel } from '../channels.js';
import {
  OPUS_FRAME_MS,
  createOpusScriptDecoder,
  createPcmConverter,
  type OpusDecoder,
  type OpusDecoderFactory,
} from './audio.js';
import type {
  DiscordVoiceGateway,
  VoiceChannelInfo,
  VoiceConnectionPort,
  VoiceMember,
} from './voice-gateway.js';

/** The voice settings (`discord.voice`). */
export type DiscordVoiceConfig = Config['discord']['voice'];

/**
 * The floor of a voice lane: `speaking` while her voice plays, `listening`
 * while someone she listens to is talking, else `idle`.
 */
export type VoiceFloor = 'idle' | 'listening' | 'speaking';

/** What the monitor shows about the voice front. */
export type DiscordVoiceStatus = {
  connected: boolean;
  channelId?: string;
  channelName?: string;
  lane?: ChannelId;
  floor: VoiceFloor;
  /** Display names of the people in the channel she listens to. */
  listeners: string[];
  /** Open listening sessions (one per speaker who spoke lately; each is billed while open). */
  sessions: number;
  /** When she last heard someone she listens to (ISO). */
  lastHeardAt?: string;
};

/** Voice notices for the activity log (never what was said). */
export type DiscordVoiceNotice =
  | { type: 'voice_joined'; channelId: string; by: string }
  | { type: 'voice_left'; channelId: string; reason: 'command' | 'idle' | 'closed' | 'stop' }
  | { type: 'voice_barge_in'; lane: ChannelId; person: PersonId };

/** Who asks her to join or leave: a Discord user, or the owner (from a tool on their turn). */
export type VoiceRequester = { userId: string } | 'owner';

/** Dependencies of {@link createDiscordVoice}. */
export type DiscordVoiceDeps = {
  config: {
    ownerId: PersonId;
    voice: DiscordVoiceConfig;
    /**
     * The format her voice arrives in (the synthesizer's): raw PCM at a rate
     * that divides 48 kHz is converted here; anything else (MP3) is played
     * through FFmpeg.
     */
    output: AudioFormat;
  };
  gateway: DiscordVoiceGateway;
  /**
   * The ears: one listening session per speaker; each finished turn becomes a
   * speech message (and speech while she talks interrupts her lane).
   */
  listener: VoiceListener;
  /** Absent: opusscript. */
  decoder?: OpusDecoderFactory;
  /** `resolve` (optional) maps a member to a merged person, to compare with a channel's audience. */
  persons: Pick<PersonRepository, 'ensure'> & Partial<Pick<PersonRepository, 'resolve'>>;
  clock: Clock;
  logger: Logger;
  /**
   * Someone she listens to is speaking in a voice lane: the orchestrator holds
   * the open aggregation (like typing), so a turn is not cut in the middle.
   */
  onSpeaking?: (lane: ChannelId, person: PersonId) => void;
  /** A listened person talked over her: the orchestrator cuts the running reply in the lane. */
  onBargeIn?: (lane: ChannelId) => void;
  notify?: (n: DiscordVoiceNotice) => void;
};

/**
 * The Discord voice front: ears (per-speaker transcription into voice
 * messages) and mouth (the player the shared voice sink speaks through).
 */
export interface DiscordVoice {
  /**
   * Join a voice channel: the given one, else the requester's current one,
   * else the only configured one. Only the owner and `summoners` may.
   */
  join(by: VoiceRequester, channelId?: string): Promise<Result<VoiceChannelInfo, AppError>>;
  /** Leave the voice channel (only the owner and `summoners` may). */
  leave(by: VoiceRequester): Result<{ channelId: string }, AppError>;
  /**
   * A `!voice` command (`!voice join [channel id]`, `!voice leave`, `!voice`):
   * the reply line, `null` when handled without a reply (someone not allowed),
   * `undefined` when the text is no voice command.
   */
  command(userId: string, text: string): Promise<string | null | undefined>;
  /**
   * Play her voice into the channel of `lane` (the player of the voice sink):
   * resolves when it played out, was aborted, or was cut off by a barge-in.
   * Throws when she is not in that channel.
   */
  play(lane: string, audio: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<void>;
  /** The lane of the channel she is in, if any. */
  connectedLane(): ChannelId | undefined;
  /** The floor of a voice lane. */
  floor(lane: ChannelId): VoiceFloor;
  status(): DiscordVoiceStatus;
  /** Leave and close every session. */
  stop(): void;
}

type Speaker = {
  userId: string;
  personId: PersonId;
  name: string;
  decoder: OpusDecoder;
  unsubscribe: () => void;
  session: TranscriberSession | undefined;
  idleTimer: TimerHandle | undefined;
  /** Audio heard since their last speaking start (ms), for barge-in. */
  heardMs: number;
  lastPacketMs: number;
  lastSpeakingSignalMs: number;
};

type Playback = { lane: ChannelId; abort: AbortController; bargedIn: boolean };

type Connection = {
  info: VoiceChannelInfo;
  lane: ChannelId;
  visibility: Visibility;
  port: VoiceConnectionPort;
  speakers: Map<string, Speaker>;
  idleTimer: TimerHandle | undefined;
  lastActivityMs: number;
};

/** Speech within this long counts as someone still talking (the floor is theirs). */
const LISTENING_MS = 1000;
/** How often the orchestrator hears that someone is still speaking. */
const SPEAKING_SIGNAL_MS = 500;

/** The command text of `!voice …`, or undefined. */
const VOICE_CMD = /^!voice(?:\s+(join|leave|status)(?:\s+(\d{5,25}))?)?\s*$/i;

/** Create the Discord voice front. */
export function createDiscordVoice(deps: DiscordVoiceDeps): DiscordVoice {
  const { config, gateway, clock, logger } = deps;
  const cfg = config.voice;
  const decoderFor = deps.decoder ?? createOpusScriptDecoder;
  const allowedChannels = new Map(cfg.channels.map((c) => [c.id, c]));
  const ownerDiscordId = /^discord:(\d+)$/.exec(config.ownerId)?.[1];
  const output = config.output;
  // Fail early on a rate that cannot be converted, not at her first word.
  if (output.encoding === 'pcm_s16le') createPcmConverter(output.sampleRate, output.channels);
  let conn: Connection | undefined;
  let playback: Playback | undefined;
  let lastHeardMs: number | undefined;

  const isOwner = (userId: string): boolean => userId === ownerDiscordId;
  const maySummon = (by: VoiceRequester): boolean =>
    by === 'owner' || isOwner(by.userId) || cfg.summoners.includes(by.userId);
  const listened = (m: VoiceMember): boolean => {
    if (m.bot || m.id === gateway.botId()) return false;
    if (isOwner(m.id)) return true;
    if (cfg.listen_to === 'everyone_in_channel') return true;
    return cfg.listen_to === 'allowlist' && cfg.listen_allowlist.includes(m.id);
  };
  const visibilityOf = (channelId: string): Visibility => {
    const c = allowedChannels.get(channelId);
    return c?.visibility === 'private' ? privateTo(...(c.audience ?? [])) : PUBLIC;
  };
  /**
   * Who hears the room right now: a private voice channel stays private only
   * while every person in it (bots and herself aside) is in its audience.
   * Anyone else in the room hears her out loud, so it is public then: public
   * context only, and the output guard before every spoken clause.
   */
  const roomVisibility = (c: Connection): Visibility => {
    if (c.visibility.kind !== 'private') return c.visibility;
    const audience = new Set<string>(c.visibility.audience);
    const outsider = c.port
      .members()
      .some(
        (m) =>
          !m.bot &&
          m.id !== gateway.botId() &&
          !audience.has(deps.persons.resolve?.(discordPerson(m.id)) ?? discordPerson(m.id)),
      );
    return outsider ? PUBLIC : c.visibility;
  };

  // ------------------------------------------------------------------ ears

  /**
   * A speaker's listening session: the shared listener turns each finished
   * turn into a speech message from them in the voice lane (in a group voice
   * room the room decides; otherwise every listened speaker talks to her).
   */
  const startSession = (c: Connection, s: Speaker): TranscriberSession =>
    deps.listener.listen({
      lane: c.lane,
      speaker: { personId: s.personId, name: s.name },
      format: { encoding: 'pcm_s16le', sampleRate: cfg.stt_sample_rate, channels: 1 },
      visibility: () => roomVisibility(c),
      addressed: cfg.conversation.mode !== 'group',
    });

  /** Close a speaker's session (silence, leave); the turn it still finishes is handed on. */
  const endSession = (s: Speaker): void => {
    const session = s.session;
    s.session = undefined;
    if (s.idleTimer !== undefined) clock.clearTimeout(s.idleTimer);
    s.idleTimer = undefined;
    session?.end().catch((e: unknown) => {
      logger.warn({ err: toError(e) }, 'listening session did not end cleanly');
    });
  };

  const onPacket = (c: Connection, s: Speaker, packet: Uint8Array): void => {
    if (conn !== c) return;
    const now = clock.nowMs();
    s.lastPacketMs = now;
    c.lastActivityMs = now;
    lastHeardMs = now;
    s.heardMs += OPUS_FRAME_MS;
    const p = playback;
    // With `words` the listener stops her once it recognises their words (her echo aside).
    if (
      cfg.barge_in === 'audio' &&
      p?.lane === c.lane &&
      !p.bargedIn &&
      s.heardMs >= cfg.barge_in_ms
    ) {
      // They talk over her: her voice stops at once, the reply in the lane is cut.
      p.bargedIn = true;
      p.abort.abort(new Error('barge-in'));
      deps.onBargeIn?.(c.lane);
      deps.notify?.({ type: 'voice_barge_in', lane: c.lane, person: s.personId });
      logger.info({ lane: c.lane }, 'barge-in: she stopped speaking');
    }
    if (now - s.lastSpeakingSignalMs >= SPEAKING_SIGNAL_MS) {
      s.lastSpeakingSignalMs = now;
      deps.onSpeaking?.(c.lane, s.personId);
    }
    let pcm: Uint8Array;
    try {
      pcm = s.decoder.decode(packet);
    } catch (e) {
      logger.debug({ err: toError(e) }, 'an Opus packet could not be decoded');
      return;
    }
    // A session the provider closed (an idle stream, a drop) is replaced: the next words are heard.
    if (s.session?.closed?.() === true) s.session = undefined;
    s.session ??= startSession(c, s);
    s.session.push(pcm);
    if (s.idleTimer !== undefined) clock.clearTimeout(s.idleTimer);
    s.idleTimer = clock.setTimeout(() => {
      s.idleTimer = undefined;
      endSession(s);
    }, cfg.speaker_idle_seconds * 1000);
  };

  const onSpeakingStart = (c: Connection, userId: string): void => {
    if (conn !== c) return;
    const member = c.port.members().find((m) => m.id === userId);
    // Bots, herself and people she does not listen to are never decoded or transcribed.
    if (!member || !listened(member)) return;
    let s = c.speakers.get(userId);
    if (!s) {
      const person = deps.persons.ensure(discordPerson(userId), member.displayName);
      const speaker: Speaker = {
        userId,
        personId: person.id,
        name: person.displayName,
        decoder: decoderFor(cfg.stt_sample_rate, 1),
        unsubscribe: () => undefined,
        session: undefined,
        idleTimer: undefined,
        heardMs: 0,
        lastPacketMs: 0,
        lastSpeakingSignalMs: Number.NEGATIVE_INFINITY,
      };
      speaker.unsubscribe = c.port.subscribe(userId, (packet) => {
        onPacket(c, speaker, packet);
      });
      c.speakers.set(userId, speaker);
      s = speaker;
    }
    s.heardMs = 0;
  };

  // ------------------------------------------------------------- presence

  const closeConnection = (c: Connection, reason: 'command' | 'idle' | 'closed' | 'stop'): void => {
    if (conn !== c) return;
    if (c.idleTimer !== undefined) clock.clearTimeout(c.idleTimer);
    if (playback?.lane === c.lane) playback.abort.abort(new Error('left the channel'));
    // Hand on what was already said before the connection goes.
    for (const s of c.speakers.values()) {
      s.unsubscribe();
      endSession(s);
      s.decoder.close();
    }
    c.speakers.clear();
    conn = undefined;
    if (reason !== 'closed') {
      try {
        c.port.destroy();
      } catch (e) {
        logger.warn({ err: toError(e) }, 'voice connection did not close cleanly');
      }
    }
    deps.notify?.({ type: 'voice_left', channelId: c.info.channelId, reason });
    logger.info({ channel_id: c.info.channelId, reason }, 'left the voice channel');
  };

  const armIdle = (c: Connection): void => {
    if (cfg.idle_leave_minutes === 0) return;
    const limit = cfg.idle_leave_minutes * 60_000;
    const due = c.lastActivityMs + limit - clock.nowMs();
    c.idleTimer = clock.setTimeout(
      () => {
        c.idleTimer = undefined;
        if (conn !== c) return;
        if (clock.nowMs() - c.lastActivityMs >= limit && playback?.lane !== c.lane)
          closeConnection(c, 'idle');
        else armIdle(c);
      },
      Math.max(1000, due),
    );
  };

  const resolveChannel = (by: VoiceRequester, channelId?: string): string | undefined => {
    if (channelId !== undefined) return channelId;
    const userId = by === 'owner' ? ownerDiscordId : by.userId;
    const current = userId !== undefined ? gateway.userChannel(userId) : undefined;
    if (current !== undefined && allowedChannels.has(current)) return current;
    if (cfg.channels.length === 1) return cfg.channels[0]?.id;
    return current;
  };

  const join: DiscordVoice['join'] = async (by, channelId) => {
    if (!cfg.enabled) return err({ code: 'voice_disabled', message: 'voice is switched off' });
    if (!maySummon(by))
      return err({ code: 'not_allowed', message: 'only the owner and summoners can do this' });
    const target = resolveChannel(by, channelId);
    if (target === undefined)
      return err({ code: 'no_channel', message: 'which voice channel? (join one first)' });
    if (!allowedChannels.has(target))
      return err({ code: 'channel_not_allowed', message: 'that voice channel is not configured' });
    if (conn?.info.channelId === target) return ok(conn.info);
    const info = await gateway.channel(target);
    if (!info) return err({ code: 'unknown_channel', message: 'that voice channel was not found' });
    if (conn) closeConnection(conn, 'command');
    let port: VoiceConnectionPort;
    try {
      port = await gateway.join(info);
    } catch (e) {
      logger.warn({ err: toError(e), channel_id: target }, 'could not join the voice channel');
      return err({ code: 'join_failed', message: 'could not connect to the voice channel' });
    }
    const c: Connection = {
      info,
      lane: voiceChannel(info.guildId, info.channelId),
      visibility: visibilityOf(info.channelId),
      port,
      speakers: new Map(),
      idleTimer: undefined,
      lastActivityMs: clock.nowMs(),
    };
    conn = c;
    port.onSpeakingStart((userId) => {
      try {
        onSpeakingStart(c, userId);
      } catch (e) {
        logger.error({ err: toError(e) }, 'handling a voice speaker failed');
      }
    });
    port.onClosed((reason) => {
      logger.warn({ channel_id: info.channelId, reason }, 'voice connection closed');
      closeConnection(c, 'closed');
    });
    armIdle(c);
    const who = by === 'owner' ? config.ownerId : discordPerson(by.userId);
    deps.notify?.({ type: 'voice_joined', channelId: info.channelId, by: who });
    logger.info({ channel_id: info.channelId }, 'joined the voice channel');
    return ok(info);
  };

  const leave: DiscordVoice['leave'] = (by) => {
    if (!maySummon(by))
      return err({ code: 'not_allowed', message: 'only the owner and summoners can do this' });
    const c = conn;
    if (!c) return err({ code: 'not_connected', message: 'she is not in a voice channel' });
    closeConnection(c, 'command');
    return ok({ channelId: c.info.channelId });
  };

  // ----------------------------------------------------------------- mouth

  /** Bytes of her voice as it arrives, turned into what the connection plays. */
  const toDiscord = (): ((chunk: Uint8Array) => Uint8Array) | undefined =>
    output.encoding === 'pcm_s16le'
      ? createPcmConverter(output.sampleRate, output.channels)
      : undefined;

  const play: DiscordVoice['play'] = async (lane, audio, signal) => {
    const c = conn;
    if (c?.lane !== lane) throw new Error(`not in the voice channel of ${lane}`);
    if (signal.aborted) return;
    const abort = new AbortController();
    const onAbort = (): void => {
      abort.abort(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const p: Playback = { lane, abort, bargedIn: false };
    playback = p;
    // Barge-in counts from now: speech heard before she started is not talking over her.
    for (const s of c.speakers.values()) s.heardMs = 0;
    const convert = toDiscord();
    async function* bytes(): AsyncIterable<Uint8Array> {
      for await (const chunk of audio) {
        if (abort.signal.aborted) return;
        const out = convert ? convert(chunk) : chunk;
        if (out.length > 0) yield out;
      }
    }
    try {
      await c.port.play(bytes(), abort.signal, convert ? 'raw' : 'arbitrary');
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (playback === p) playback = undefined;
      c.lastActivityMs = clock.nowMs();
    }
    // Stopped here rather than by the reply's own signal (she left, or a barge-in not yet
    // passed on): the caller must not count the rest of the reply as said.
    // Read through a function: the signal changed while playback ran.
    const replyAborted = (): boolean => signal.aborted;
    if (abort.signal.aborted && !replyAborted()) throw new Error('voice playback stopped early');
  };

  const command: DiscordVoice['command'] = async (userId, text) => {
    const m = VOICE_CMD.exec(text.trim());
    if (!m) return undefined;
    const by = { userId };
    // Someone who may not summon her gets no answer at all (the command cannot be used to spam).
    if (!maySummon(by)) return null;
    const verb = (m[1] ?? 'status').toLowerCase();
    if (verb === 'join') {
      const r = await join(by, m[2]);
      return r.ok ? `Joined the voice channel ${r.value.name}.` : `Not joined: ${r.error.message}.`;
    }
    if (verb === 'leave') {
      const r = leave(by);
      return r.ok ? 'Left the voice channel.' : `Not left: ${r.error.message}.`;
    }
    const s = status();
    return s.connected
      ? `In the voice channel ${s.channelName ?? ''} (${s.floor}); listening to ${s.listeners.join(', ') || 'nobody here'}.`
      : 'Not in a voice channel.';
  };

  const floor = (lane: ChannelId): VoiceFloor => {
    const c = conn;
    if (c?.lane !== lane) return 'idle';
    if (playback?.lane === lane) return 'speaking';
    const now = clock.nowMs();
    for (const s of c.speakers.values())
      if (now - s.lastPacketMs < LISTENING_MS) return 'listening';
    return 'idle';
  };

  const status = (): DiscordVoiceStatus => {
    const c = conn;
    if (!c) return { connected: false, floor: 'idle', listeners: [], sessions: 0 };
    let listeners: string[] = [];
    try {
      listeners = c.port
        .members()
        .filter(listened)
        .map((m) => m.displayName);
    } catch (e) {
      logger.debug({ err: toError(e) }, 'voice members could not be read');
    }
    return {
      connected: true,
      channelId: c.info.channelId,
      channelName: c.info.name,
      lane: c.lane,
      floor: floor(c.lane),
      listeners,
      sessions: [...c.speakers.values()].filter((s) => s.session !== undefined).length,
      ...(lastHeardMs !== undefined ? { lastHeardAt: new Date(lastHeardMs).toISOString() } : {}),
    };
  };

  return {
    join,
    leave,
    command,
    play,
    connectedLane: () => conn?.lane,
    floor,
    status,
    stop() {
      if (conn) closeConnection(conn, 'stop');
    },
  };
}
