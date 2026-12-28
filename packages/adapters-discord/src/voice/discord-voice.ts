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
import type { EventFactory, EventPublisher, Visibility } from '@yuki/events';
import { PUBLIC, privateTo, type PersonRepository } from '@yuki/memory';
import type { Transcriber, TranscriberSession, VoiceSink, VoiceSynth } from '@yuki/voice';
import { discordPerson, voiceChannel } from '../channels.js';
import {
  DISCORD_PCM_BYTES_PER_MS,
  OPUS_FRAME_MS,
  createOpusScriptDecoder,
  createPcmUpsampler,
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
  /** Open transcriber sessions (one per speaker who spoke lately). */
  sessions: number;
  /** When the last utterance became a message (ISO). */
  lastUtteranceAt?: string;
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
    /** The general speech-to-text language (`voice.stt.language`), used when `discord.voice.language` is null. */
    sttLanguage: string | null;
    /** Speaking speed of her voice (`voice.tts.speed`). */
    speed?: number;
  };
  gateway: DiscordVoiceGateway;
  transcriber: Transcriber;
  synth: VoiceSynth;
  /** Absent: opusscript. */
  decoder?: OpusDecoderFactory;
  persons: Pick<PersonRepository, 'ensure'>;
  events: EventFactory;
  publisher: EventPublisher;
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

/** The Discord voice front: ears (per-speaker transcription) and mouth (a {@link VoiceSink}). */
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
  /** Her mouth in the voice channel. */
  sink: VoiceSink;
  /** The lane of the channel she is in, if any. */
  connectedLane(): ChannelId | undefined;
  /** The floor of a voice lane. */
  floor(lane: ChannelId): VoiceFloor;
  status(): DiscordVoiceStatus;
  /** Leave and close every session. */
  stop(): void;
}

/** Thrown at creation when the voice config cannot work. */
export class VoiceConfigError extends Error {}

type Speaker = {
  userId: string;
  personId: PersonId;
  name: string;
  decoder: OpusDecoder;
  unsubscribe: () => void;
  session: TranscriberSession | undefined;
  /** Final transcripts not yet handed on as one utterance. */
  pending: string[];
  flushTimer: TimerHandle | undefined;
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
/** Characters per millisecond of speech, when the synthesizer has not told us yet. */
const CHARS_PER_MS = 0.015;

/** The command text of `!voice …`, or undefined. */
const VOICE_CMD = /^!voice(?:\s+(join|leave|status)(?:\s+(\d{5,25}))?)?\s*$/i;

/** Create the Discord voice front. */
export function createDiscordVoice(deps: DiscordVoiceDeps): DiscordVoice {
  const { config, gateway, clock, logger } = deps;
  const cfg = config.voice;
  const decoderFor = deps.decoder ?? createOpusScriptDecoder;
  const allowedChannels = new Map(cfg.channels.map((c) => [c.id, c]));
  const ownerDiscordId = /^discord:(\d+)$/.exec(config.ownerId)?.[1];
  const language = cfg.language ?? config.sttLanguage;
  // Fail early on a rate that cannot be converted, not at her first word.
  createPcmUpsampler(cfg.tts_sample_rate);
  let conn: Connection | undefined;
  let playback: Playback | undefined;
  /** Replies are spoken one after another, never over each other. */
  let speaking: Promise<unknown> = Promise.resolve();
  let lastUtteranceMs: number | undefined;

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

  // ------------------------------------------------------------------ ears

  const publish = (c: Connection, s: Speaker, text: string): void => {
    const published = deps.publisher.publish(
      deps.events.make({
        kind: 'message',
        source: 'discord_voice',
        channel: c.lane,
        person: { id: s.personId, name: s.name },
        text,
        // In a group voice room the room decides; otherwise every listened speaker talks to her.
        addressed: cfg.conversation.mode !== 'group',
        visibility: c.visibility,
      }),
    );
    if (!published.ok) {
      logger.error(
        { code: published.error.code, error: published.error.message },
        'could not publish a voice utterance',
      );
      return;
    }
    lastUtteranceMs = clock.nowMs();
  };

  /** Hand on what the speaker said since the last utterance, as one message. */
  const flush = (c: Connection, s: Speaker): void => {
    if (s.flushTimer !== undefined) clock.clearTimeout(s.flushTimer);
    s.flushTimer = undefined;
    const text = s.pending.join(' ').replace(/\s+/g, ' ').trim();
    s.pending = [];
    // Said while she was there: handed on even when the last words arrive after she left.
    if (text !== '') publish(c, s, text);
  };

  const scheduleFlush = (c: Connection, s: Speaker): void => {
    if (s.flushTimer !== undefined) clock.clearTimeout(s.flushTimer);
    s.flushTimer = clock.setTimeout(() => {
      s.flushTimer = undefined;
      flush(c, s);
    }, cfg.end_of_turn_ms);
  };

  const startSession = (c: Connection, s: Speaker): TranscriberSession =>
    deps.transcriber.start({
      language,
      format: { encoding: 'pcm_s16le', sampleRate: cfg.stt_sample_rate, channels: 1 },
      onFinal: (t) => {
        const text = t.text.trim();
        if (text === '') return;
        s.pending.push(text);
        scheduleFlush(c, s);
      },
      onEndOfTurn: () => {
        flush(c, s);
      },
    });

  /** Close a speaker's transcriber session (silence, leave); what it still delivers is handed on. */
  const endSession = (c: Connection, s: Speaker): void => {
    const session = s.session;
    s.session = undefined;
    if (s.idleTimer !== undefined) clock.clearTimeout(s.idleTimer);
    s.idleTimer = undefined;
    if (!session) return;
    session.end().then(
      () => {
        flush(c, s);
      },
      (e: unknown) => {
        logger.warn({ err: toError(e) }, 'transcriber session did not end cleanly');
        flush(c, s);
      },
    );
  };

  const onPacket = (c: Connection, s: Speaker, packet: Uint8Array): void => {
    if (conn !== c) return;
    const now = clock.nowMs();
    s.lastPacketMs = now;
    c.lastActivityMs = now;
    s.heardMs += OPUS_FRAME_MS;
    const p = playback;
    if (p?.lane === c.lane && !p.bargedIn && s.heardMs >= cfg.barge_in_ms) {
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
    s.session ??= startSession(c, s);
    s.session.push(pcm);
    // They are still talking: what they said so far waits for the end of their turn.
    if (s.pending.length > 0) scheduleFlush(c, s);
    if (s.idleTimer !== undefined) clock.clearTimeout(s.idleTimer);
    s.idleTimer = clock.setTimeout(() => {
      s.idleTimer = undefined;
      endSession(c, s);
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
        pending: [],
        flushTimer: undefined,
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
      endSession(c, s);
      flush(c, s);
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
      lane: voiceChannel(info.channelId),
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

  const speakNow: VoiceSink['speak'] = async (stream, opts) => {
    const c = conn;
    if (c?.lane !== opts.lane) return { spokenText: '', interrupted: false };
    const abort = new AbortController();
    const onAbort = (): void => {
      abort.abort(opts.signal.reason);
    };
    if (opts.signal.aborted) return { spokenText: '', interrupted: true };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    const p: Playback = { lane: c.lane, abort, bargedIn: false };
    playback = p;
    // Barge-in counts from now: speech heard before she started is not talking over her.
    for (const s of c.speakers.values()) s.heardMs = 0;
    const session = deps.synth.stream({
      voice: opts.voice,
      ...(config.speed !== undefined ? { speed: config.speed } : {}),
      format: { encoding: 'pcm_s16le', sampleRate: cfg.tts_sample_rate, channels: 1 },
      signal: abort.signal,
    });
    let pushed = '';
    let producedBytes = 0;
    let playedBytes = 0;
    let synthDone = false;
    const feed = (async () => {
      try {
        for await (const d of stream) {
          if (abort.signal.aborted) break;
          if (d.type === 'text') {
            if (d.text.trim() === '') {
              pushed += d.text;
              continue;
            }
            session.pushText(d.text);
            pushed += d.text;
          } else if (d.type === 'control') {
            if (d.value === 'interrupt') abort.abort(new Error('interrupted'));
            break;
          }
        }
      } finally {
        session.end();
      }
    })();
    const upsample = createPcmUpsampler(cfg.tts_sample_rate);
    async function* pcm(): AsyncIterable<Uint8Array> {
      for await (const chunk of session.audio) {
        if (abort.signal.aborted) return;
        const out = upsample(chunk);
        if (out.length === 0) continue;
        producedBytes += out.length;
        yield out;
        // The player asked for more: the chunk before went out.
        playedBytes += out.length;
      }
      synthDone = true;
    }
    try {
      await c.port.play(pcm(), abort.signal);
      await feed;
    } catch (e) {
      logger.warn({ err: toError(e) }, 'speaking in the voice channel failed');
      abort.abort(e);
      await feed.catch(() => undefined);
    } finally {
      opts.signal.removeEventListener('abort', onAbort);
      if (playback === p) playback = undefined;
      c.lastActivityMs = clock.nowMs();
    }
    const interrupted = abort.signal.aborted;
    const text = pushed.trim();
    if (!interrupted) return { spokenText: text, interrupted: false };
    return { spokenText: spokenPart(text, playedBytes, producedBytes, synthDone), interrupted };
  };

  const sink: VoiceSink = {
    speak(stream, opts) {
      const run = speaking.then(() => speakNow(stream, opts));
      speaking = run.catch(() => undefined);
      return run;
    },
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
      ...(lastUtteranceMs !== undefined
        ? { lastUtteranceAt: new Date(lastUtteranceMs).toISOString() }
        : {}),
    };
  };

  return {
    join,
    leave,
    command,
    sink,
    connectedLane: () => conn?.lane,
    floor,
    status,
    stop() {
      if (conn) closeConnection(conn, 'stop');
    },
  };
}

/**
 * The part of a reply she actually said before she was cut off: the share of
 * the text matching the share of audio played (the synthesizer does not tell
 * which word each sound belongs to), cut back to a whole word. While synthesis
 * was still running the share is estimated from the time played.
 */
export function spokenPart(
  text: string,
  playedBytes: number,
  producedBytes: number,
  synthDone: boolean,
): string {
  if (playedBytes <= 0 || text === '') return '';
  const playedMs = playedBytes / DISCORD_PCM_BYTES_PER_MS;
  const chars =
    synthDone && producedBytes > 0
      ? (text.length * playedBytes) / producedBytes
      : playedMs * CHARS_PER_MS;
  if (chars >= text.length) return text;
  const cut = text.lastIndexOf(' ', Math.floor(chars));
  return cut <= 0 ? '' : text.slice(0, cut).trimEnd();
}
