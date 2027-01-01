import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createCapabilityMindAdapter, type XClient } from '@yuki/capabilities';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createFakeClock,
  createLogTee,
  createLogger,
  createNullLogger,
  flushMicrotasks,
  loadConfig,
  unwrap,
  type Config,
} from '@yuki/kernel';
import { createFakeLlm, type FakeResponder } from '@yuki/llm';
import {
  PUBLIC,
  createJobRepository,
  createLlmCallRepository,
  createMemoryRepository,
  createMessageRepository,
  createMindStore,
  createTaint,
  createPersonDataStore,
  createPersonRepository,
  createTalkAccessRepository,
  createTalkApplicantRepository,
  createTraceStore,
  privateTo,
} from '@yuki/memory';
import { DEFAULT_STAGE_PROFILE } from '@yuki/persona';
import {
  recordAnswered,
  resolveRunId,
  type TalkStreamEvent as ApiTalkEvent,
} from '@yuki/observability';
import { createIdGenerator, err, ok } from '@yuki/kernel';
import type {
  DiscordGateway,
  IncomingMessage,
  IncomingReaction,
  IncomingTyping,
  SendTarget,
} from '@yuki/adapters-discord';
import type { DiscordVoiceGateway } from '@yuki/adapters-discord';
import { describe, expect, it } from 'vitest';
import { createDaemon, type DaemonNotice } from '../src/index.js';
import {
  createFakeVoiceGateway,
  passDecoder,
} from '../../../packages/adapters-discord/test/fake-voice.js';
import { createTalkApi } from '../src/talk-api.js';
import type { AudioPlayer, VoiceSocket, VoiceSocketFactory } from '@yuki/voice';

const REPO = join(import.meta.dirname, '..', '..', '..');
const OWNER_ID = '1000000000000000001';
const OWNER = `discord:${OWNER_ID}`;
const PUBLIC_CH = '300000000000000001';
const CANARY = 'the spare key greenbanana42 is under the blue flower pot';
const VOICE_CH = '500000000000000001';
const VOICE_GUILD = '400000000000000001';

function voiceGateway(opts: { voice?: { gateway: DiscordVoiceGateway } }): DiscordVoiceGateway {
  if (!opts.voice) throw new Error('no voice');
  return opts.voice.gateway;
}

function fakeGateway() {
  let onMessage: ((m: IncomingMessage) => void) | undefined;
  let onReaction: ((r: IncomingReaction) => void) | undefined;
  let onTyping: ((t: IncomingTyping) => void) | undefined;
  const sent: { target: SendTarget; content: string; id: string; files?: string[] }[] = [];
  /** Sends to fail with a connect timeout before succeeding again. */
  const failures = { count: 0 };
  const files = new Map<string, Buffer>();
  let n = 0;
  const gateway: DiscordGateway = {
    login: () => Promise.resolve('900000000000000001'),
    destroy: () => Promise.resolve(),
    onMessage: (h) => (onMessage = h),
    onReaction: (h) => (onReaction = h),
    onTyping: (h) => (onTyping = h),
    send: (target, content, _replyTo, attached) => {
      if (failures.count > 0) {
        failures.count--;
        return Promise.reject(
          new Error('Connect Timeout Error (attempted address: discord.com:443)'),
        );
      }
      const id = `7000000000000${String(++n).padStart(5, '0')}`;
      sent.push({
        target,
        content,
        id,
        ...(attached !== undefined && attached.length > 0
          ? { files: attached.map((f) => f.name) }
          : {}),
      });
      return Promise.resolve(id);
    },
    typing: () => Promise.resolve(),
    download: (url) =>
      files.has(url)
        ? Promise.resolve(files.get(url) ?? Buffer.alloc(0))
        : Promise.reject(new Error('404')),
  };
  let mid = 0;
  const dm = (content: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
    id: `8000000000000${String(++mid).padStart(5, '0')}`,
    channelId: '100000000000000001',
    isDm: true,
    author: { id: OWNER_ID, displayName: 'Morgan', bot: false },
    content,
    mentionsBot: false,
    replyToMessageId: null,
    replyToBot: false,
    attachments: [],
    ...extra,
  });
  return {
    gateway,
    sent,
    files,
    dm,
    emit: (m: IncomingMessage) => onMessage?.(m),
    failures,
    react: (r: IncomingReaction) => onReaction?.(r),
    typingStart: (t: IncomingTyping) => onTyping?.(t),
  };
}

function setup(
  opts: {
    discordLogin?: string[];
    chatImages?: boolean;
    rationale?: boolean;
    api?: boolean;
    /** Keep the daemon's log lines (`logLines`) without starting the API. */
    logs?: boolean;
    capabilities?: Config['llm']['capabilities'];
    slowLoop?: boolean;
    /** Code-chosen expressions from persona/expressions.yaml; off by default here. */
    expressions?: boolean;
    random?: () => number;
    /** A persona directory instead of the repository's example. */
    personaDir?: string;
    /** The web platform with its talk page. */
    talk?: boolean;
    /** Her voice (TTS and STT) through this fake HTTP client. */
    voiceFetch?: typeof fetch;
    /** Streaming voice (Deepgram listening, DashScope speaking) over these fake sockets and player. */
    voiceStream?: { socket: VoiceSocketFactory; player?: AudioPlayer };
    /**
     * The older reply context (Today, inner state, no State block): still an owner
     * setting (`context.state_block: false`); tests of those layers use it.
     */
    legacyContext?: boolean;
    /** Answers of the utility model consulted before the default ones (digest, steps). */
    utility?: FakeResponder;
    /** Drawing on (`tools.image` with the model `fake/image`). */
    image?: boolean;
    /** Discord voice channels with these fakes (one private voice channel, the owner's). */
    voice?: { gateway: DiscordVoiceGateway };
    /** Her thinking before she answers (`context.pre_act`); off here unless a test is about it. */
    preAct?: boolean;
    /** Reading X through this fake client (`x.enabled`, handle `yuki_ai`). */
    x?: XClient;
    /** The month's X cap (with `x`). */
    xCap?: number;
  } = {},
) {
  const base = unwrap(loadConfig(join(REPO, 'config', 'dev.yaml'), { env: {} })).config;
  const dataDir = mkdtempSync(join(tmpdir(), 'yuki-e2e-'));
  const config: Config = {
    ...base,
    discord: {
      ...base.discord,
      enabled: true,
      channels: [
        {
          id: PUBLIC_CH,
          name: 'general',
          visibility: 'public',
          require_mention: true,
          conversation: {
            mode: 'addressed' as const,
            aliases: [],
            active_window_minutes: 15,
            min_gap_seconds: 45,
            max_turns_per_10min: 4,
            lull_after_seconds: 120,
            fairness_last_turns: 3,
          },
          proactive: {
            enabled: false,
            after_silence_minutes: 120,
            min_gap_minutes: 180,
            max_per_day: 3,
            probability: 0.3,
            continuation_after_minutes: 45,
          },
        },
      ],
      ...(opts.voice
        ? {
            voice: {
              ...base.discord.voice,
              enabled: true,
              channels: [
                { id: VOICE_CH, name: 'lounge', visibility: 'private' as const, audience: [OWNER] },
              ],
            },
          }
        : {}),
    },
    llm: {
      ...base.llm,
      capabilities: opts.capabilities ?? {
        'fake/chat': { images: opts.chatImages ?? true },
        'fake/vision': { images: true },
      },
    },
    paths: {
      ...base.paths,
      data_dir: dataDir,
      workspace_dir: join(dataDir, 'ws'),
      ...(opts.personaDir !== undefined ? { persona_dir: opts.personaDir } : {}),
    },
    debug: { ...base.debug, rationale: opts.rationale ?? false },
    ...(opts.image === true
      ? {
          tools: {
            ...base.tools,
            image: { ...base.tools.image, enabled: true, model: 'fake/image' },
          },
        }
      : {}),
    context: {
      ...base.context,
      ...(opts.legacyContext === true ? { state_block: false } : {}),
      pre_act: { ...base.context.pre_act, enabled: opts.preAct ?? false },
    },
    ...(opts.x
      ? {
          x: {
            ...base.x,
            enabled: true,
            handle: 'yuki_ai',
            ...(opts.xCap !== undefined ? { monthly_usd_cap: opts.xCap } : {}),
          },
        }
      : {}),
    expressions: { ...base.expressions, enabled: opts.expressions ?? false },
    ...(opts.talk === true
      ? {
          talk: {
            ...base.talk,
            enabled: true,
            listen: { ...base.talk.listen, host: '127.0.0.1', port: 0 },
            discord_login: opts.discordLogin ?? [],
          },
        }
      : {}),
    ...(opts.voiceStream
      ? {
          voice: {
            ...base.voice,
            tts: { ...base.voice.tts, enabled: true, provider: 'dashscope' as const },
            stt: { ...base.voice.stt, enabled: true, provider: 'deepgram' as const },
          },
        }
      : {}),
    ...(opts.voiceFetch
      ? {
          voice: {
            ...base.voice,
            tts: { ...base.voice.tts, enabled: true },
            stt: { ...base.voice.stt, enabled: true },
          },
        }
      : {}),
    observability: {
      ...base.observability,
      viewer_base_url: 'https://viewer.example.ts.net/',
      api: {
        ...base.observability.api,
        enabled: opts.api ?? opts.talk ?? false,
        host: '127.0.0.1',
        port: 0,
      },
    },
  };
  const clock = createFakeClock('2026-12-11T13:00:00.000Z');
  const fake = createFakeLlm();
  if (opts.utility) fake.respond(opts.utility);
  // The promise checker (utility role) finds no commitment unless told otherwise.
  fake.respond((_req, model) =>
    model === 'fake/utility' ? JSON.stringify({ commitment: false }) : undefined,
  );
  const discord = fakeGateway();
  const notices: DaemonNotice[] = [];
  const logLines: string[] = [];
  const logTee = createLogTee({ write: (l: string) => void logLines.push(l) });
  const daemon = createDaemon({
    config,
    secrets: {
      discordToken: 'x',
      llmApiKey: undefined,
      webSearchApiKey: undefined,
      apiToken: API_TOKEN,
      talkToken: TALK_TOKEN,
      ...(opts.voiceStream ? { dashscopeApiKey: 'ds', deepgramApiKey: 'dg' } : {}),
    },
    logger:
      opts.api === true || opts.logs === true
        ? createLogger({ level: 'info', destination: logTee })
        : createNullLogger(),
    logTee,
    clock,
    dbFile: ':memory:',
    backend: fake,
    gateway: opts.voice ? { ...discord.gateway, voice: () => voiceGateway(opts) } : discord.gateway,
    ...(opts.voice ? { opusDecoder: passDecoder } : {}),
    notify: (n) => notices.push(n),
    slowLoop: opts.slowLoop ?? false,
    ...(opts.random ? { random: opts.random } : {}),
    ...(opts.voiceFetch ? { voiceFetch: opts.voiceFetch } : {}),
    ...(opts.voiceStream
      ? {
          voiceSocket: opts.voiceStream.socket,
          ...(opts.voiceStream.player ? { voicePlayer: opts.voiceStream.player } : {}),
        }
      : {}),
    ...(opts.x ? { xClient: opts.x } : {}),
    // Discord, faked: who each test access token belongs to.
    discordWhoAmI: (accessToken) =>
      Promise.resolve(
        accessToken === 'access-of-owner'
          ? ok({ id: OWNER_ID, name: 'Owner On Discord', email: null })
          : accessToken === 'access-of-taylor'
            ? ok({ id: TAYLOR_DISCORD, name: 'Taylor', email: null })
            : accessToken === 'access-of-casey'
              ? ok({ id: CASEY_DISCORD, name: 'Casey', email: null })
              : accessToken === 'access-of-stranger'
                ? ok({ id: '1000000000000000999', name: 'Stranger', email: 'stranger@example.com' })
                : err({ code: 'unauthorized' as const, message: 'unknown token' }),
      ),
  });
  const settle = async (ms = 0) => {
    for (let i = 0; i < 5; i++) {
      await flushMicrotasks();
      await daemon.bus.drain();
      await clock.advanceAsync(i === 0 ? ms : 0);
    }
  };
  /**
   * Settle until `done()` holds, for paths with real I/O (attachment files) that
   * may need more than one settle round on a loaded machine. Virtual time does
   * not move; gives up after `rounds` and lets the assertions report.
   */
  const settleUntil = async (done: () => boolean, rounds = 50) => {
    for (let i = 0; i < rounds && !done(); i++) await settle(0);
  };
  const chatRequests = () => fake.requests.filter((r) => r.model === 'fake/chat');
  const traces = createTraceStore({
    dir: join(dataDir, 'traces'),
    retentionDays: 14,
    clock,
    logger: createNullLogger(),
  });
  const lastRunId = () =>
    daemon.db
      .prepare<[], { id: string }>(
        'SELECT id FROM runs ORDER BY started_at DESC, rowid DESC LIMIT 1',
      )
      .get()?.id ?? '';
  return {
    daemon,
    fake,
    discord,
    clock,
    settle,
    settleUntil,
    notices,
    chatRequests,
    config,
    traces,
    lastRunId,
    dataDir,
    logLines,
  };
}

describe('end to end with FakeLlm', () => {
  it('voice channel: the owner summons her, speaks, and she answers out loud there; both lines are stored', async () => {
    const gateway = createFakeVoiceGateway({
      channels: [{ channelId: VOICE_CH, guildId: VOICE_GUILD, name: 'lounge' }],
      members: [{ id: OWNER_ID, displayName: 'Morgan', bot: false }],
    });
    const sockets = testSockets();
    const s = setup({ voice: { gateway }, voiceStream: { socket: sockets.factory } });
    s.fake.enqueueFor('fake/chat', '[mood: happy]\nHi Morgan. I hear you fine.');
    await s.daemon.start();
    s.discord.emit(s.discord.dm('!voice join'));
    await s.settle();
    expect(s.discord.sent.map((m) => m.content)).toEqual(['Joined the voice channel lounge.']);
    const lane = `discord:voice:${VOICE_GUILD}:${VOICE_CH}`;
    const port = gateway.last();
    // Her ears: the owner speaks, a listening session opens for them.
    port.speak(OWNER_ID);
    port.packet(OWNER_ID, new Uint8Array(640));
    const dg = sockets.opened.find((x) => x.url.includes('deepgram'));
    if (!dg) throw new Error('no listening socket');
    dg.open();
    dg.server(
      JSON.stringify({
        type: 'TurnInfo',
        event: 'EndOfTurn',
        transcript: 'can you hear me?',
        audio_window_start: 0,
        audio_window_end: 1,
      }),
    );
    await s.settle(10);
    // Her mouth: the reply streams to the speech vendor; its audio plays in the channel.
    const ds = sockets.opened.find((x) => x.url.includes('dashscope'));
    if (!ds) throw new Error('no speech socket');
    ds.open();
    const taskId = (
      JSON.parse(String(ds.sent.find((x) => typeof x === 'string'))) as {
        header: { task_id: string };
      }
    ).header.task_id;
    ds.server(JSON.stringify({ header: { event: 'task-started', task_id: taskId } }));
    await s.settle();
    // One 48 kHz mono sample: Discord gets it on both sides.
    ds.server(new Uint8Array([7, 0]).buffer);
    ds.server(
      JSON.stringify({
        header: { event: 'task-finished', task_id: taskId },
        payload: { usage: { characters: 27, input_tokens: 9, output_tokens: 300 } },
      }),
    );
    await s.settle();
    expect(port.played).toEqual([new Uint8Array([7, 0, 7, 0])]);
    const rows = s.daemon.db
      .prepare<[string], { role: string; text: string }>(
        'SELECT role, text FROM messages WHERE channel = ? ORDER BY rowid',
      )
      .all(lane);
    expect(rows.map((r) => [r.role, r.text])).toEqual([
      ['user', 'can you hear me?'],
      ['yuki', 'Hi Morgan. I hear you fine.'],
    ]);
    // Nothing went to a Discord text channel besides the command's reply.
    expect(s.discord.sent).toHaveLength(1);
    await s.daemon.stop();
    expect(port.destroyed).toBe(true);
  });

  it('a DM produces exactly one reply in the same DM', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', '[mood: happy]\nszia! mi újság?');
    await s.daemon.start();
    s.discord.emit(s.discord.dm('szia yuki'));
    await s.settle(4000);
    expect(s.discord.sent).toEqual([
      {
        target: { kind: 'dm', userId: OWNER_ID },
        content: 'szia! mi újság?',
        id: expect.any(String),
      },
    ]);
    expect(s.chatRequests()).toHaveLength(1);
    const rows = s.daemon.db
      .prepare<[], { role: string; text: string; platform_message_id: string | null }>(
        'SELECT role, text, platform_message_id FROM messages ORDER BY ts, rowid',
      )
      .all();
    expect(rows.map((r) => [r.role, r.text])).toEqual([
      ['user', 'szia yuki'],
      ['yuki', 'szia! mi újság?'],
    ]);
    expect(rows[1]?.platform_message_id).toBe(s.discord.sent[0]?.id);
    await s.daemon.stop();
  });

  it('appearance.md: a valid file adds only the pointer line; a too-long one is skipped with an alert and Yuki keeps answering', async () => {
    const persona = mkdtempSync(join(tmpdir(), 'yuki-persona-'));
    cpSync(join(REPO, 'persona'), persona, { recursive: true });
    writeFileSync(join(persona, 'appearance.md'), '# Appearance\n\nShort silver hair.\n');
    const good = setup({ personaDir: persona });
    good.fake.enqueueFor('fake/chat', '[mood: happy]\nszia!');
    await good.daemon.start();
    good.discord.emit(good.discord.dm('szia yuki'));
    await good.settle(4000);
    const goodPrompt = JSON.stringify(good.chatRequests()[0]?.request.messages);
    expect(goodPrompt).toContain('look it up with `my_appearance`');
    expect(goodPrompt).not.toContain('silver hair');
    await good.daemon.stop();

    writeFileSync(join(persona, 'appearance.md'), 'a'.repeat(20_000));
    const s = setup({ personaDir: persona });
    s.fake.enqueueFor('fake/chat', '[mood: happy]\nszia! mi újság?');
    await s.daemon.start();
    expect(s.notices).toContainEqual({
      type: 'persona_file_skipped',
      target: 'appearance.md',
      reason: 'too_long',
    });
    const alerts = s.daemon.db
      .prepare<[], { category: string; text: string }>(
        "SELECT category, text FROM activity_log_entries WHERE type = 'persona_file_skipped'",
      )
      .all();
    expect(alerts).toEqual([
      { category: 'alert', text: expect.stringContaining('target appearance.md') },
    ]);
    s.discord.emit(s.discord.dm('szia yuki'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual(['szia! mi újság?']);
    expect(JSON.stringify(s.chatRequests()[0]?.request.messages)).not.toContain('my_appearance`');
    await s.daemon.stop();
  });

  it('the activity log channel gets the per-reply line with the run id after the flush interval', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', 'szia! mi újság?');
    await s.daemon.start();
    s.discord.emit(s.discord.dm('szia yuki my secret is greenbanana42'));
    await s.settle(4000);
    const activityLog = () =>
      s.discord.sent.filter(
        (m) =>
          m.target.kind === 'channel' && m.target.channelId === s.config.discord.log_channel_id,
      );
    expect(activityLog()).toEqual([]);
    await s.settle(s.config.activity_log.flush_interval_seconds * 1000);
    expect(activityLog()).toHaveLength(1);
    const text = activityLog()[0]?.content ?? '';
    expect(text).toContain(`reply sent`);
    expect(text).toContain(`run ${s.lastRunId()}`);
    expect(text).not.toContain('greenbanana42');
    expect(text).not.toContain('mi újság');
    await s.daemon.stop();
  });

  // The heartbeat's outreach run, the mind tick, the promise check and the every-minute
  // runner poll are retired: the one cognitive loop drives behaviour (covered in the
  // slowloop package's loop tests). Here: the maintenance jobs still run, the old ones do not.
  it('the slow loop: a missed nightly runs once at start; no behaviour cron is scheduled any more', async () => {
    const s = setup({ slowLoop: true });
    await s.daemon.start();
    await s.settle(1000);
    const job = (name: string) =>
      s.daemon.db
        .prepare<[string], { last_outcome: string | null }>(
          'SELECT last_outcome FROM jobs WHERE name = ?',
        )
        .get(name)?.last_outcome;
    // On a loaded machine a job's async work may need more settle rounds than the clock step.
    await s.settleUntil(() => job('nightly') !== undefined);
    expect(job('nightly')).toBeDefined();
    await s.settle(60 * 60_000);
    for (const retired of ['outreach_check', 'promise_check', 'runner', 'mind_tick', 'heartbeat'])
      expect(job(retired)).toBeUndefined();
    const activityLog = s.daemon.db
      .prepare<[], { type: string }>('SELECT type FROM activity_log_entries ORDER BY id')
      .all()
      .map((r) => r.type);
    expect(activityLog).toContain('job_run');
    expect(activityLog).not.toContain('outreach_decision');
    await s.daemon.stop();
  });

  it('an answer given from the admin reaches the running loop: the promise it opened gets a step', async () => {
    const s = setup();
    await s.daemon.start();
    const store = createMindStore(s.daemon.db, {
      clock: s.clock,
      ids: createIdGenerator({ clock: s.clock }),
    });
    const owner = createTaint(privateTo(s.config.owner.person_id));
    const c = unwrap(
      store.commit({ personId: s.config.owner.person_id, what: 'draw the fox' }, owner),
    );
    const a = unwrap(
      store.ask(
        {
          personId: s.config.owner.person_id,
          question: 'Which colour?',
          why: 'colour',
          blocks: c.id,
        },
        owner,
      ),
    );
    // What `yukictl mind apply ask_answer` does in another process.
    const r = unwrap(store.answer(a.id, 'orange', owner));
    recordAnswered(
      createJobRepository(s.daemon.db, { clock: s.clock }),
      { askId: a.id, resumed: r.resumed },
      s.clock.nowMs(),
    );
    await s.settle(60_000);
    const queued = createJobRepository(s.daemon.db, { clock: s.clock }).get('mind_stimuli')?.state;
    expect(JSON.stringify(queued)).toContain(`attend:${c.id}`);
    await s.daemon.stop();
  });

  it('her thinking chooses a tool before she answers: it runs first, as her own call, and the reply is written with its result', async () => {
    const s = setup({
      preAct: true,
      utility: (req) =>
        req.responseFormat?.name === 'pre_act'
          ? {
              content: JSON.stringify({
                calls: [
                  { tool: 'notes_list', arguments: '{}', why: 'they asked what is in my notes' },
                  { tool: 'shell', arguments: '{"command":"ls"}', why: 'not offered for this' },
                ],
              }),
            }
          : undefined,
    });
    s.fake.enqueueFor('fake/chat', 'nothing much in there yet.');
    await s.daemon.start();
    s.discord.emit(s.discord.dm('what do you have in your notes right now?'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual(['nothing much in there yet.']);
    const chat = s.fake.requests.filter((r) => r.model === 'fake/chat');
    const msgs = chat[0]?.request.messages ?? [];
    const asked = msgs.find((m) => m.role === 'assistant' && (m.toolCalls?.length ?? 0) > 0);
    expect(asked?.role === 'assistant' ? asked.toolCalls?.map((c) => c.name) : []).toEqual([
      'notes_list',
    ]);
    expect(msgs.some((m) => m.role === 'tool')).toBe(true);
    const calls = s.daemon.db
      .prepare<[], { tool: string }>('SELECT tool FROM tool_calls ORDER BY rowid')
      .all()
      .map((r) => r.tool);
    expect(calls).toContain('notes_list');
    expect(calls).not.toContain('shell');
  });

  it('the promise check runs after the reply has gone out, and its verdict lands in the trace', async () => {
    const s = setup({ legacyContext: true });
    // Utility answers in order: the closing check, then the promise check (a commitment),
    // then the mood label of the untagged reply.
    s.fake.enqueueFor(
      'fake/utility',
      '{"leaving": false, "confidence": 0.9, "activity": null}',
      JSON.stringify({ commitment: true, what: 'read the article later' }),
      '{"mood": "none"}',
    );
    s.fake.enqueueFor('fake/chat', "i'll read it later, promise.", 'no tool');
    // When the reply goes out, note whether the promise check had been asked yet.
    const checksBeforeSend: number[] = [];
    const push = s.discord.sent.push.bind(s.discord.sent);
    s.discord.sent.push = (...items) => {
      checksBeforeSend.push(
        s.fake.requests.filter((r) => r.request.responseFormat?.name === 'commitment_check').length,
      );
      return push(...items);
    };
    await s.daemon.start();
    s.discord.emit(s.discord.dm('can you read this article?'));
    await s.settle(4000);
    await s.settleUntil(
      () =>
        s.fake.requests.filter((r) => r.request.responseFormat?.name === 'commitment_check')
          .length > 0,
    );
    await s.settle(0);
    expect(s.discord.sent.map((m) => m.content)).toEqual(["i'll read it later, promise."]);
    expect(checksBeforeSend).toEqual([0]);
    const trace = s.traces.read(s.lastRunId(), { kind: 'operator' });
    // Recorded by code, as her own promise to the person she was talking to.
    expect(trace?.promise).toEqual({
      status: 'flagged',
      what: 'read the article later',
      resolved: true,
    });
    const promises = s.daemon.db
      .prepare<[], { content: string }>("SELECT content FROM memories WHERE kind = 'promise'")
      .all();
    expect(promises).toEqual([{ content: 'read the article later' }]);
    expect(s.notices.some((n) => n.type === 'promise_unrecorded')).toBe(false);
    await s.daemon.stop();
  });

  it('closing classifier: a leaving owner gets a short-reply instruction, the activity becomes a thread, the trace keeps the verdict', async () => {
    const s = setup({ legacyContext: true });
    // Utility calls in order: closing check, promise check and the untagged reply's mood label
    // after the reply, for each message.
    s.fake.enqueueFor(
      'fake/utility',
      '{"leaving": false, "confidence": 0.9, "activity": "brewing coffee", "in_minutes": 60}',
      '{"commitment": false}',
      '{"mood": "none"}',
      '{"leaving": true, "confidence": 0.95, "activity": "shower and GTA"}',
      '{"commitment": false}',
      '{"mood": "none"}',
    );
    s.fake.enqueueFor('fake/chat', 'ok!', 'jó gamelést!');
    await s.daemon.start();
    s.discord.emit(s.discord.dm('yeah kinda, brewing coffee in an hour'));
    await s.settle(4000);
    s.discord.emit(s.discord.dm('megyek lezuhanyozni aztán gta, majd írok'));
    await s.settle(4000);
    const chats = s.chatRequests().map((r) => JSON.stringify(r.request.messages));
    expect(chats).toHaveLength(2);
    expect(chats[0]).toContain('Do not wrap the conversation up');
    expect(chats[0]).toContain('Their message is short');
    expect(chats[0]).not.toContain('is leaving the conversation now');
    expect(chats[1]).toContain('Morgan is leaving the conversation now.');
    expect(chats[1]).toContain('shower and GTA');
    expect(chats[1]).not.toContain('On your mind today');
    // Leaving: the closing instruction says how to answer, no length guide on top.
    expect(chats[1]).not.toContain('Their message is short');
    // The classifier reads the local time now and each line's time.
    const closingAsk = JSON.stringify(
      s.fake.requests.find((r) => r.model === 'fake/utility')?.request.messages,
    );
    expect(closingAsk).toMatch(/It is now \w{3} \d{2}:\d{2}\./);
    expect(closingAsk).toMatch(/\[\d{2}:\d{2}\] Morgan: yeah kinda, brewing coffee in an hour/);
    const threads = s.daemon.db
      .prepare<[], { content: string; valid_until: string | null }>(
        "SELECT content, valid_until FROM memories WHERE kind = 'thread' ORDER BY content",
      )
      .all();
    expect(threads).toHaveLength(2);
    expect(threads[0]?.content).toMatch(
      /^Morgan left the chat at \d{2}:\d{2} for: shower and GTA$/,
    );
    expect(threads[0]?.valid_until).not.toBeNull();
    // Not leaving, but a stated time: the clock time is computed by code from the message's time.
    const m = /^Morgan said at (\d{2}):(\d{2}): brewing coffee, around (\d{2}):(\d{2})$/.exec(
      threads[1]?.content ?? '',
    );
    expect(m).not.toBeNull();
    const mins = (h?: string, mm?: string) => Number(h) * 60 + Number(mm);
    expect((mins(m?.[3], m?.[4]) - mins(m?.[1], m?.[2]) + 1440) % 1440).toBe(60);
    const trace = s.traces.read(s.lastRunId(), { kind: 'operator' });
    expect(trace?.closing).toMatchObject({
      status: 'ok',
      leaving: true,
      confidence: 0.95,
      activity: 'shower and GTA',
    });
    await s.daemon.stop();
  });

  it('outreach no longer comes from a timer: hours after a chat no message goes out on its own without the loop', async () => {
    const s = setup({ slowLoop: true });
    s.fake.enqueueFor('fake/chat', 'szia!');
    const dms = () =>
      s.discord.sent.filter((m) => m.target.kind !== 'channel').map((m) => m.content);
    await s.daemon.start();
    s.discord.emit(s.discord.dm('szia yuki'));
    await s.settle(4000);
    expect(dms()).toEqual(['szia!']);
    for (let i = 0; i < 4 * 6; i++) await s.settle(10 * 60_000);
    const prompts = s.fake.requests
      .map((r) => JSON.stringify(r.request.messages))
      .filter((t) => t.includes('Outreach: decide whether to write to someone now'));
    expect(prompts).toEqual([]);
    expect(dms()).toEqual(['szia!']);
    await s.daemon.stop();
  });

  it('one mind: a reply carries the State block, and a paused DM is digested by the loop', async () => {
    const s = setup({ slowLoop: true });
    s.fake.enqueueFor('fake/chat', 'nice, enjoy!');
    await s.daemon.start();
    s.discord.emit(s.discord.dm('baking banana bread now'));
    await s.settle(4000);
    const chats = s.fake.requests
      .filter((r) => r.model === 'fake/chat')
      .map((r) => JSON.stringify(r.request.messages));
    expect(chats[0]).toContain('## State');
    // Three quiet minutes later the loop digests the conversation (one utility call).
    await s.settle(4 * 60_000);
    const digests = s.fake.requests.filter((r) =>
      JSON.stringify(r.request.messages).includes('Read a conversation between'),
    );
    expect(digests).toHaveLength(1);
    await s.daemon.stop();
  });

  it('one mind end to end: a promised list becomes a commitment, its finished work is delivered by the loop and shown as given; a public turn sees nothing private', async () => {
    const LIST_TITLE = 'Ten sci-fi books for the holidays';
    const LIST_BODY = '1. Solaris 2. Dune 3. Hyperion 4. Blindsight 5. Ubik';
    const steps: string[] = [];
    const background: string[] = [];
    const s = setup({
      slowLoop: true,
      utility: (req, model) => {
        const text = JSON.stringify(req.messages);
        // The background step on the promise: it makes the list and finishes it with the tool.
        if (model === 'fake/background') {
          const id = /commitment_fulfil with id ([A-Za-z0-9_-]+)/.exec(text)?.[1];
          if (id === undefined) return undefined;
          if (req.messages.some((m) => m.role === 'tool')) return '{"today": "made the book list"}';
          background.push(id);
          return {
            toolCalls: [
              {
                name: 'commitment_fulfil',
                arguments: JSON.stringify({ id, title: LIST_TITLE, body: LIST_BODY }),
              },
            ],
          };
        }
        if (model !== 'fake/utility') return undefined;
        if (text.includes('Read a conversation between'))
          return text.includes('sci-fi books')
            ? JSON.stringify({
                situations: [],
                commitments: [{ what: 'a list of ten sci-fi books', due_in_minutes: 1440 }],
              })
            : JSON.stringify({ situations: [], commitments: [] });
        if (text.includes('deciding part of')) {
          steps.push(text);
          // A new promise she can do herself: work on it now.
          const fresh = text.includes('new_commitment')
            ? /node: ([A-Za-z0-9_-]+)/.exec(text)?.[1]
            : undefined;
          // Finished work waiting for the owner, not yet handed over: deliver it.
          const work = /\[([A-Za-z0-9_-]+)\] deliverable\/(?:ready|offered)/.exec(text);
          return JSON.stringify(
            fresh !== undefined
              ? {
                  thought: 'I can make that list now',
                  actions: [{ kind: 'commitment_step', nodeId: fresh }],
                }
              : work
                ? {
                    thought: 'the list is done',
                    actions: [{ kind: 'deliver', personId: OWNER, nodeIds: [work[1]] }],
                  }
                : { thought: 'nothing now', actions: [{ kind: 'rest' }] },
          );
        }
        return undefined;
      },
    });
    s.fake.enqueueFor(
      'fake/chat',
      'sure, you get it by tomorrow!',
      `here it is, done: ${LIST_BODY}`,
      'anytime',
      'glad you like it',
      'hi everyone!',
    );
    await s.daemon.start();
    const mind = createMindStore(s.daemon.db, {
      clock: s.clock,
      ids: createIdGenerator({ clock: s.clock }),
    });
    const owner = privateTo(OWNER);
    const commitments = () => mind.personNow(OWNER, owner, s.clock.nowMs()).commitments;

    // 1. The owner asks for a list by tomorrow; after the pause the digest records the promise.
    s.discord.emit(s.discord.dm('can you make me a list of ten sci-fi books by tomorrow?'));
    await s.settle(4000);
    await s.settle(4 * 60_000);
    const promised = commitments().find((c) => c.title.includes('sci-fi books'));
    expect(promised).toMatchObject({ type: 'commitment', visibility: owner });
    if (!promised) throw new Error('no commitment');

    // 2. The loop works on it at once (not at its due time tomorrow): a background step on the
    //    commitment itself, which finishes it with commitment_fulfil and the list.
    await s.settleUntil(() =>
      commitments().some(
        (c) => c.id === promised.id && (c.status === 'fulfilled' || c.status === 'delivered'),
      ),
    );
    expect(background).toContain(promised.id);
    expect(['fulfilled', 'delivered']).toContain(
      commitments().find((c) => c.id === promised.id)?.status,
    );
    const stepped = s.daemon.db
      .prepare<[], { n: number }>(
        `SELECT count(*) AS n FROM mind_steps WHERE actions_json LIKE '%commitment_step%'`,
      )
      .get();
    expect(stepped?.n).toBeGreaterThan(0);

    // 3. The step after the job delivers it, even though they were just talking: the outreach
    //    carries the work itself.
    const delivered = () =>
      s.discord.sent.some((m) => m.content === `here it is, done: ${LIST_BODY}`);
    for (let i = 0; i < 8 && !delivered(); i++) await s.settle(60_000);
    s.discord.emit(s.discord.dm('ok thanks'));
    await s.settle(4000);
    expect(steps.some((t) => t.includes(LIST_TITLE))).toBe(true);
    const outreach = s.daemon.db
      .prepare<[], { meta_json: string }>(
        "SELECT meta_json FROM events WHERE kind = 'proactive_request'",
      )
      .all()
      .map((r) => JSON.parse(r.meta_json) as { outreach?: { kind: string; deliver?: unknown } });
    expect(outreach.map((m) => m.outreach?.kind)).toContain('deliver');
    expect(outreach.find((m) => m.outreach?.kind === 'deliver')?.outreach?.deliver).toMatchObject({
      title: LIST_TITLE,
      body: LIST_BODY,
    });
    const proactive = s
      .chatRequests()
      .map((r) => JSON.stringify(r.request.messages))
      .find((t) => t.includes('hand over the finished work'));
    expect(proactive).toContain('1. Solaris');
    expect(s.discord.sent.map((m) => m.content)).toContain(`here it is, done: ${LIST_BODY}`);
    const work = mind
      .personNow(OWNER, owner, s.clock.nowMs())
      .deliverables.concat(mind.list(owner, { types: ['deliverable'] }))
      .find((d) => d.title === LIST_TITLE);
    expect(work?.deliveredAt).not.toBeNull();

    // 4. The next chat turn's State shows the promise as done and given.
    s.discord.emit(s.discord.dm('thank you so much'));
    await s.settle(4000);
    const last = JSON.stringify(s.chatRequests().at(-1)?.request.messages);
    expect(last).toContain('## State');
    expect(last).toMatch(/you promised: [^"]*sci-fi books[^"]*State: done and given/);

    // 5. A public channel turn: nothing of the private promise or its work in the model input.
    s.discord.emit(
      s.discord.dm('hey @Yuki what are you up to?', {
        isDm: false,
        channelId: PUBLIC_CH,
        mentionsBot: true,
      }),
    );
    await s.settle(4000);
    const pub = JSON.stringify(s.chatRequests().at(-1)?.request.messages);
    expect(pub).toContain('what are you up to');
    for (const secret of ['Solaris', 'sci-fi books', LIST_TITLE, promised.id])
      expect(pub).not.toContain(secret);
    await s.daemon.stop();
  });

  it('one mind, asking the owner: a background step asks, the loop sends the question, the answer in the DM answers it and the promise resumes to done', async () => {
    const background: ('ask' | 'fulfil')[] = [];
    const s = setup({
      slowLoop: true,
      utility: (req, model) => {
        const text = JSON.stringify(req.messages);
        if (model === 'fake/background') {
          const id = /commitment_fulfil with id ([A-Za-z0-9_-]+)/.exec(text)?.[1];
          if (id === undefined) return undefined;
          if (req.messages.some((m) => m.role === 'tool')) return '{"today": "worked on the fox"}';
          // The first go needs the owner's choice; the go after the answer finishes it.
          if (background.length === 0) {
            background.push('ask');
            return {
              toolCalls: [
                {
                  name: 'ask_owner',
                  arguments: JSON.stringify({
                    question: 'Which colour should the fox be?',
                    why: 'to draw the poster',
                    blocks: id,
                  }),
                },
              ],
            };
          }
          background.push('fulfil');
          return {
            toolCalls: [
              {
                name: 'commitment_fulfil',
                arguments: JSON.stringify({
                  id,
                  title: 'Fox poster',
                  body: 'an orange fox, poster',
                }),
              },
            ],
          };
        }
        if (model !== 'fake/utility') return undefined;
        if (text.includes('Read a conversation between')) {
          const ask = /\[([A-Za-z0-9_-]+)\] Which colour should the fox be/.exec(text)?.[1];
          if (ask !== undefined && text.includes('orange please'))
            return JSON.stringify({
              situations: [],
              commitments: [],
              answers: [{ id: ask, answer: 'orange' }],
            });
          return JSON.stringify({
            situations: [],
            commitments: text.includes('fox poster') ? [{ what: 'draw a fox poster' }] : [],
          });
        }
        if (text.includes('deciding part of')) {
          const node = /node: ([A-Za-z0-9_-]+)/.exec(text)?.[1];
          // A question waiting to go out (new, or turned down while they were talking): ask it.
          const pending = /\[([A-Za-z0-9_-]+)\] ask\/pending/.exec(text)?.[1];
          const act =
            pending !== undefined && (text.includes('new_ask') || text.includes('rejected_action'))
              ? { kind: 'ask_owner', askId: pending }
              : node !== undefined && (text.includes('new_commitment') || text.includes('resumed'))
                ? { kind: 'commitment_step', nodeId: node }
                : undefined;
          return JSON.stringify({ thought: 'x', actions: [act ?? { kind: 'rest' }] });
        }
        return undefined;
      },
    });
    s.fake.enqueueFor(
      'fake/chat',
      'sure, a fox poster coming up!',
      'quick question: which colour should the fox be?',
      'orange it is!',
    );
    await s.daemon.start();
    const mind = createMindStore(s.daemon.db, {
      clock: s.clock,
      ids: createIdGenerator({ clock: s.clock }),
    });
    const owner = privateTo(OWNER);
    const now = () => mind.personNow(OWNER, owner, s.clock.nowMs());
    const fox = () => now().commitments.find((c) => c.title.includes('fox poster'));

    s.discord.emit(s.discord.dm('can you draw me a fox poster?'));
    await s.settle(4000);
    await s.settle(4 * 60_000);
    // The background step asked: the promise waits on the question.
    await s.settleUntil(() => fox()?.status === 'waiting');
    expect(background).toEqual(['ask']);
    const ask = now().asks.find((a) => a.title.includes('Which colour'));
    expect(ask).toMatchObject({
      status: expect.stringMatching(/pending|asked/),
      visibility: owner,
    });
    // The loop sends it (once the conversation is no longer active) and marks it asked.
    const asked = () =>
      s.discord.sent.some((m) => m.content === 'quick question: which colour should the fox be?');
    for (let i = 0; i < 8 && !asked(); i++) await s.settle(5 * 60_000);
    expect(asked()).toBe(true);
    const outreach = s.daemon.db
      .prepare<[], { meta_json: string }>(
        "SELECT meta_json FROM events WHERE kind = 'proactive_request'",
      )
      .all()
      .map((r) => JSON.parse(r.meta_json) as { outreach?: { kind: string; ask?: unknown } });
    expect(outreach.find((m) => m.outreach?.kind === 'ask')?.outreach?.ask).toMatchObject({
      id: ask?.id,
      question: 'Which colour should the fox be?',
    });
    expect(mind.get(ask?.id ?? '', owner)?.status).toBe('asked');

    // The owner answers in the DM: after the pause the digest maps it to the question.
    s.discord.emit(s.discord.dm('orange please'));
    await s.settle(4000);
    await s.settle(4 * 60_000);
    expect(mind.get(ask?.id ?? '', owner)).toMatchObject({
      status: 'answered',
      data: { answer: 'orange' },
    });
    // The promise opened again, the loop worked on it at once, and it is done.
    await s.settleUntil(() => fox()?.status === 'fulfilled');
    expect(background).toEqual(['ask', 'fulfil']);
    expect(now().deliverables.map((d) => d.title)).toContain('Fox poster');
    await s.daemon.stop();
  });

  it('expressions: model emoji are stripped, code adds one for the mood, stores it and announces it', async () => {
    const s = setup({ expressions: true, random: () => 0 });
    s.fake.enqueueFor('fake/chat', '[mood: happy]\nyay 😊 the album drops friday (ﾉ◕ヮ◕)ﾉ*:･ﾟ✧');
    await s.daemon.start();
    s.discord.emit(s.discord.dm('when does the album drop?'));
    await s.settle(4000);
    // random 0: the first entry of the seed's happy pool
    expect(s.discord.sent.map((m) => m.content)).toEqual(['yay the album drops friday (＾▽＾)']);
    const stored = s.daemon.db
      .prepare<[], { text: string; expression: string | null }>(
        "SELECT text, expression FROM messages WHERE role = 'yuki'",
      )
      .all();
    expect(stored).toEqual([{ text: 'yay the album drops friday (＾▽＾)', expression: '(＾▽＾)' }]);
    const ev = s.daemon.db
      .prepare<[], { meta_json: string }>(
        "SELECT meta_json FROM events WHERE kind = 'expression_chosen'",
      )
      .all();
    expect(ev.map((e) => JSON.parse(e.meta_json) as unknown)).toEqual([
      expect.objectContaining({ mood: 'happy', expression: '(＾▽＾)', position: 'end' }),
    ]);
    // The chat model was told not to write any.
    expect(JSON.stringify(s.chatRequests()[0]?.request.messages[0])).toContain(
      'without any emoji or kaomoji',
    );
    await s.daemon.stop();
  });

  it('expressions: the last six messages in the lane never reuse one', async () => {
    const s = setup({ expressions: true, random: () => 0 });
    for (let i = 0; i < 3; i++) s.fake.enqueueFor('fake/chat', `[mood: happy]\nreply ${String(i)}`);
    await s.daemon.start();
    for (let i = 0; i < 3; i++) {
      s.discord.emit(s.discord.dm(`question ${String(i)}`));
      await s.settle(4000);
    }
    const used = s.discord.sent.map((m) => m.content.split(' ').slice(2).join(' '));
    expect(new Set(used).size).toBe(3);
    await s.daemon.stop();
  });

  it('reasoning text never reaches the delivered reply; it is kept only in the trace', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', {
      content: '[mood: curious]\nooh, already on coffee number one?',
      reasoning: 'He said work started at 7:30. SECRET-PLAN: react, do not advise.',
    });
    await s.daemon.start();
    s.discord.emit(s.discord.dm('morning! already had my coffee'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual(['ooh, already on coffee number one?']);
    const stored = s.daemon.db
      .prepare<[], { text: string }>("SELECT text FROM messages WHERE role = 'yuki'")
      .all();
    expect(JSON.stringify(stored)).not.toContain('SECRET-PLAN');
    const t = s.traces.read(s.lastRunId(), { kind: 'operator' });
    expect(t?.llm[0]?.response?.reasoning).toContain('SECRET-PLAN');
    expect(t?.llm[0]?.response?.content).not.toContain('SECRET-PLAN');
    await s.daemon.stop();
  });

  it('a post_classify reply goes out before its mood is labelled; the mood is stored after', async () => {
    const sentWhenLabelled: number[] = [];
    const s = setup({
      capabilities: { 'fake/chat': { images: true, mood_mode: 'post_classify' } },
      utility: (req, model) => {
        const sys = req.messages[0];
        if (
          model !== 'fake/utility' ||
          typeof sys?.content !== 'string' ||
          !sys.content.includes('label the conversational mood')
        )
          return undefined;
        sentWhenLabelled.push(s.discord.sent.length);
        return JSON.stringify({ mood: 'curious' });
      },
    });
    s.fake.enqueueFor('fake/chat', 'wait, which album?');
    await s.daemon.start();
    s.discord.emit(s.discord.dm('the new album is out'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual(['wait, which album?']);
    expect(sentWhenLabelled).toEqual([1]);
    const rows = s.daemon.db
      .prepare<[], { mood: string | null }>("SELECT mood FROM messages WHERE role = 'yuki'")
      .all();
    expect(rows).toEqual([{ mood: 'curious' }]);
    expect(s.traces.read(s.lastRunId(), { kind: 'operator' })?.mood).toEqual({
      source: 'classifier',
      value: 'curious',
    });
    await s.daemon.stop();
  });

  it('the mood of a reply is stored but not fed back as her mood in the next turn', async () => {
    const s = setup({ legacyContext: true });
    s.fake.enqueueFor('fake/chat', '[mood: happy]\nszia! mi újság?', 'jó hallani');
    await s.daemon.start();
    s.discord.emit(s.discord.dm('szia yuki'));
    await s.settle(4000);
    s.discord.emit(s.discord.dm('minden oké'));
    await s.settle(4000);
    const mood = s.daemon.db
      .prepare<[], { mood: string | null }>(
        "SELECT mood FROM messages WHERE role = 'yuki' ORDER BY ts, rowid",
      )
      .all();
    expect(mood[0]?.mood).toBe('happy');
    const second = s.chatRequests()[1]?.request.messages.at(-1);
    const text = typeof second?.content === 'string' ? second.content : '';
    expect(text).toContain('<data source="inner_state">');
    expect(text).not.toContain('Your mood');
    await s.daemon.stop();
  });

  it('❤️ and 👎 on Yuki messages become feedback; a better: reply stores the correction', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', 'Certainly! I would be happy to help.');
    await s.daemon.start();
    s.discord.emit(s.discord.dm('hi'));
    await s.settle(4000);
    const yukiMsg = s.discord.sent[0]?.id ?? '';
    const owner = { id: OWNER_ID, displayName: 'Morgan', bot: false };
    s.discord.react({
      messageId: yukiMsg,
      channelId: 'x',
      isDm: true,
      user: owner,
      emoji: '❤',
      removed: false,
      onBotMessage: true,
    });
    s.discord.react({
      messageId: yukiMsg,
      channelId: 'x',
      isDm: true,
      user: owner,
      emoji: '👎',
      removed: false,
      onBotMessage: true,
    });
    s.discord.react({
      messageId: yukiMsg,
      channelId: 'x',
      isDm: true,
      user: owner,
      emoji: '❤',
      removed: true,
      onBotMessage: true,
    });
    await s.settle();
    s.discord.emit(
      s.discord.dm('better: ooh ok, let me look', { replyToMessageId: yukiMsg, replyToBot: true }),
    );
    await s.settle(4000);
    const fb = s.daemon.db
      .prepare<[], { label: string; note: string | null; person_id: string }>(
        'SELECT label, note, person_id FROM feedback',
      )
      .all();
    expect(fb).toEqual([{ label: 'bad', note: 'ooh ok, let me look', person_id: OWNER }]);
    await s.daemon.stop();
  });

  it('the output guard holds a public reply that reproduces private content (canary)', async () => {
    const s = setup();
    await s.daemon.start();
    const clockIds = createIdGenerator({ clock: s.clock });
    createMemoryRepository(s.daemon.db, { clock: s.clock, ids: clockIds }).write(
      { kind: 'person_fact', personId: OWNER, content: CANARY },
      createTaint(privateTo(OWNER)),
    );
    s.fake.enqueueFor('fake/chat', `fun fact: ${CANARY}!`);
    s.discord.emit(
      s.discord.dm('hey @Yuki', { isDm: false, channelId: PUBLIC_CH, mentionsBot: true }),
    );
    await s.settle(4000);
    expect(s.discord.sent).toEqual([]);
    const held = s.notices.find((n) => n.type === 'output_held');
    expect(held).toMatchObject({ type: 'output_held', matchedIds: [expect.any(String)] });
    expect(JSON.stringify(s.notices)).not.toContain('greenbanana42');
    // the held delivery shows up in the owner's Today, never in a public one
    const ev = s.daemon.db
      .prepare<[], { kind: string; text: string; visibility_json: string }>(
        'SELECT kind, text, visibility_json FROM day_events',
      )
      .all();
    expect(ev).toEqual([
      {
        kind: 'delivery_held',
        text: 'a reply in discord #general was held (held_by_guard)',
        visibility_json: JSON.stringify(privateTo(OWNER)),
      },
    ]);
    await s.daemon.stop();
  });

  it('a public conversation is in Today when the owner asks about it in a DM', async () => {
    const s = setup({ legacyContext: true });
    await s.daemon.start();
    s.fake.enqueueFor('fake/chat', 'nice, the album!', 'yes: Hourglass is the single');
    s.discord.emit(
      s.discord.dm('@Yuki the new album drops friday', {
        isDm: false,
        channelId: PUBLIC_CH,
        mentionsBot: true,
      }),
    );
    await s.settle(4000);
    s.clock.advance(5 * 60_000);
    s.discord.emit(s.discord.dm('what did we talk about on the other channel?'));
    await s.settle(4000);
    const last = s.chatRequests().at(-1);
    const system = JSON.stringify(last?.request.messages[0]);
    expect(system).toContain('## Today');
    expect(system).toContain('discord #general (public)');
    expect(system).toContain('the new album drops friday');
    expect(system).toContain('Yuki: nice, the album!');
    // and the public lane's Today never shows the DM
    s.discord.emit(
      s.discord.dm('@Yuki anything new?', { isDm: false, channelId: PUBLIC_CH, mentionsBot: true }),
    );
    s.fake.enqueueFor('fake/chat', 'not much');
    await s.settle(4000);
    expect(JSON.stringify(s.chatRequests().at(-1)?.request.messages)).not.toContain(
      'what did we talk about on the other channel',
    );
    await s.daemon.stop();
  });

  it('a near-copy of the previous reply is regenerated once (repetition guard)', async () => {
    const s = setup();
    await s.daemon.start();
    const same = 'friday! the album drops friday (ﾉ◕ヮ◕)ﾉ*:･ﾟ✧';
    s.fake.enqueueFor('fake/chat', same, `${same}!`, 'still friday, you asked twice :D');
    s.discord.emit(s.discord.dm('when does the album drop?'));
    await s.settle(4000);
    s.discord.emit(s.discord.dm('when does the album drop?'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual([
      same,
      'still friday, you asked twice :D',
    ]);
    const purposes = s.daemon.db
      .prepare<[], { purpose: string }>("SELECT purpose FROM llm_calls WHERE model = 'fake/chat'")
      .all()
      .map((r) => r.purpose);
    expect(purposes).toEqual(['reply', 'reply', 'reply_rephrase']);
    await s.daemon.stop();
  });

  it('the content filter: a reply with a blocked word is written again; a second hit deflects', async () => {
    const persona = mkdtempSync(join(tmpdir(), 'yuki-persona-'));
    cpSync(join(REPO, 'persona'), persona, { recursive: true });
    writeFileSync(join(persona, 'blocklist.yaml'), 'slur:\n  - grobnak\nprofanity:\n  - blorf*\n');
    const s = setup({ personaDir: persona });
    await s.daemon.start();
    s.fake.enqueueFor(
      'fake/chat',
      'what a gr0bnak idea',
      'what a strange idea',
      'blorfing hell',
      'still blorfed',
    );
    s.discord.emit(s.discord.dm('what do you think of my plan?'));
    await s.settle(4000);
    s.discord.emit(s.discord.dm('and now?'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual([
      'what a strange idea',
      "Let's talk about something else.",
    ]);
    const purposes = s.daemon.db
      .prepare<[], { purpose: string }>("SELECT purpose FROM llm_calls WHERE model = 'fake/chat'")
      .all()
      .map((r) => r.purpose);
    expect(purposes).toEqual(['reply', 'reply_filtered', 'reply', 'reply_filtered']);
    // The activity log keeps the front, layer, rule and action: never the words.
    const lines = s.daemon.db
      .prepare<[], { text: string }>(
        "SELECT text FROM activity_log_entries WHERE type = 'content_filter' ORDER BY id",
      )
      .all()
      .map((r) => r.text);
    expect(lines).toHaveLength(2);
    expect(lines.join(' ')).not.toMatch(/grobnak|gr0bnak|blorf/);
    expect(lines.join(' ')).toContain('deflected');
    await s.daemon.stop();
  });

  it('a reply far longer than the message is written again once, shorter (length check)', async () => {
    const s = setup();
    await s.daemon.start();
    const long = `omg yes!! ${'i have so many thoughts about this, honestly. '.repeat(8)}`;
    s.fake.enqueueFor('fake/chat', long, 'yesss ❤️ same');
    s.discord.emit(s.discord.dm('Yess yess'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual(['yesss ❤️ same']);
    const purposes = s.daemon.db
      .prepare<[], { purpose: string }>("SELECT purpose FROM llm_calls WHERE model = 'fake/chat'")
      .all()
      .map((r) => r.purpose);
    expect(purposes).toEqual(['reply', 'reply_shorten']);
    const retry = s.traces.read(s.lastRunId(), { kind: 'operator' });
    expect(retry?.length).toMatchObject({
      chars: long.trim().length,
      limit: 250,
      regenerated: true,
      kept: 'shorter',
    });
    const first = s.traces.read(retry?.length?.shortenOf ?? '', { kind: 'operator' });
    expect(first?.delivery).toMatchObject({ status: 'not_sent' });
    await s.daemon.stop();
  });

  it('the length check keeps the first draft when the retry is not shorter', async () => {
    const s = setup();
    await s.daemon.start();
    const long = 'a'.repeat(300);
    s.fake.enqueueFor('fake/chat', long, 'b'.repeat(320));
    s.discord.emit(s.discord.dm('ok'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual([long]);
    expect(s.chatRequests()).toHaveLength(2);
    await s.daemon.stop();
  });

  it('a reply within the length limit is kept as written', async () => {
    const s = setup();
    await s.daemon.start();
    const reply = 'x'.repeat(240);
    s.fake.enqueueFor('fake/chat', reply);
    s.discord.emit(s.discord.dm('ok'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual([reply]);
    expect(s.traces.read(s.lastRunId(), { kind: 'operator' })?.length).toEqual({
      chars: 240,
      limit: 250,
      regenerated: false,
    });
    await s.daemon.stop();
  });

  it('a tool that failed in her last turn shows once in her next State', async () => {
    const s = setup();
    await s.daemon.start();
    s.fake.enqueueFor(
      'fake/chat',
      { toolCalls: [{ name: 'remember', arguments: '{"kind":"gossip"}' }] },
      'oops, ok',
      'sure',
      'yes',
    );
    s.discord.emit(s.discord.dm('remember my cat is called Pixel'));
    await s.settle(4000);
    s.discord.emit(s.discord.dm('thanks'));
    await s.settle(4000);
    s.discord.emit(s.discord.dm('ok'));
    await s.settle(4000);
    const asked = s.chatRequests().map((r) => JSON.stringify(r.request.messages));
    expect(asked).toHaveLength(4);
    const line = 'last time here: a tool you tried did not work (remember)';
    expect(asked[2]).toContain(line);
    expect(asked[3]).not.toContain(line);
    await s.daemon.stop();
  });

  it('the trace keeps the State block and the full prompt of a reply', async () => {
    const s = setup();
    await s.daemon.start();
    s.fake.enqueueFor('fake/chat', 'hey you');
    s.discord.emit(s.discord.dm('hi'));
    await s.settle(4000);
    const t = s.traces.read(s.lastRunId(), { kind: 'operator' });
    expect(t?.state?.text).toContain('## State');
    expect(t?.state?.tokens).toBeGreaterThan(0);
    expect(t?.state?.label).toBeDefined();
    // The prompt as sent: the system message and the turn.
    const sent = JSON.stringify(t?.llm[0]?.request);
    expect(sent).toContain('## State');
    expect(sent).toContain('Morgan: hi');
    await s.daemon.stop();
  });

  it('the repetition guard retries at most once', async () => {
    const s = setup();
    await s.daemon.start();
    const same = 'friday! the album drops friday (ﾉ◕ヮ◕)ﾉ*:･ﾟ✧';
    s.fake.enqueueFor('fake/chat', same, same, same);
    s.discord.emit(s.discord.dm('when?'));
    await s.settle(4000);
    s.discord.emit(s.discord.dm('when?'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual([same, same]);
    expect(s.chatRequests()).toHaveLength(3);
    await s.daemon.stop();
  });

  it('a reply lost to a connect timeout is retried by the outbox and stored when delivered', async () => {
    const s = setup();
    await s.daemon.start();
    s.discord.failures.count = 1;
    s.fake.enqueueFor('fake/chat', 'here you go');
    s.discord.emit(s.discord.dm('hi'));
    await s.settle(4000);
    expect(s.discord.sent).toEqual([]);
    const yukiRows = () =>
      s.daemon.db
        .prepare<[], { text: string; platform_message_id: string | null }>(
          "SELECT text, platform_message_id FROM messages WHERE role = 'yuki'",
        )
        .all();
    expect(yukiRows()).toEqual([]); // not stored before it is delivered
    await s.settle(5000);
    expect(s.discord.sent.map((m) => m.content)).toEqual(['here you go']);
    expect(yukiRows()).toEqual([
      { text: 'here you go', platform_message_id: s.discord.sent[0]?.id },
    ]);
    expect(s.notices.map((n) => n.type)).toEqual(
      expect.arrayContaining(['send_failed', 'delivery_queued', 'delivery_recovered']),
    );
    await s.daemon.stop();
  });

  it('an image-capable chat model gets the image natively', async () => {
    const s = setup({ chatImages: true });
    s.discord.files.set('https://cdn.discordapp.com/cat.png', Buffer.from('cat-bytes'));
    s.fake.enqueueFor('fake/chat', 'cute');
    await s.daemon.start();
    s.discord.emit(
      s.discord.dm('', {
        attachments: [
          {
            name: 'cat.png',
            contentType: 'image/png',
            size: 9,
            url: 'https://cdn.discordapp.com/cat.png',
          },
        ],
      }),
    );
    await s.settle(4000);
    await s.settleUntil(() => s.discord.sent.length >= 1);
    const last = s.chatRequests()[0]?.request.messages.at(-1);
    expect(
      last?.role === 'user' &&
        Array.isArray(last.content) &&
        last.content.some((p) => p.type === 'image'),
    ).toBe(true);
    expect(s.discord.sent.map((m) => m.content)).toEqual(['cute']);
    await s.daemon.stop();
  });

  it('a text-only chat model gets a caption made once by the vision role', async () => {
    const s = setup({ chatImages: false });
    s.discord.files.set('https://cdn.discordapp.com/cat.png', Buffer.from('cat-bytes'));
    s.fake.enqueueFor('fake/vision', JSON.stringify({ description: 'An orange cat on a laptop.' }));
    s.fake.enqueueFor('fake/chat', 'cute', 'still cute');
    await s.daemon.start();
    const img = {
      attachments: [
        {
          name: 'cat.png',
          contentType: 'image/png',
          size: 9,
          url: 'https://cdn.discordapp.com/cat.png',
        },
      ],
    };
    s.discord.emit(s.discord.dm('look', img));
    await s.settle(4000);
    await s.settleUntil(() => s.discord.sent.length >= 1);
    s.discord.emit(s.discord.dm('again', img));
    await s.settle(4000);
    await s.settleUntil(() => s.chatRequests().length >= 2);
    const visionCalls = s.fake.requests.filter((r) => r.model === 'fake/vision');
    expect(visionCalls).toHaveLength(1);
    const text = JSON.stringify(s.chatRequests()[1]?.request.messages.at(-1));
    expect(text).toContain('<data source=\\"image\\">');
    expect(text).toContain('An orange cat on a laptop.');
    expect(text).not.toContain('"type":"image"');
    await s.daemon.stop();
  });
});

describe('run traces end to end', () => {
  const op = { kind: 'operator' } as const;

  it('a DM reply has a full trace, found by the Discord message id of the question', async () => {
    const s = setup();
    await s.daemon.start();
    s.fake.enqueueFor('fake/chat', '[mood: happy]\nszia!');
    const question = s.discord.dm('szia yuki');
    s.discord.emit(question);
    await s.settle(4000);
    const runId = resolveRunId(s.daemon.db, { id: question.id });
    expect(runId).toBe(s.lastRunId());
    const t = s.traces.read(runId ?? '', op);
    expect(t?.turn).toMatchObject({
      kind: 'message',
      source: 'discord_dm',
      reason: 'DM: always answered',
      events: 1,
    });
    expect(t?.context?.layers.map((l) => l.layer)).toEqual([
      'core',
      'now',
      'person',
      'today',
      'recall',
      'history',
      'turn',
    ]);
    // The turn: the inner state block and the one message.
    expect(t?.context?.layers.find((l) => l.layer === 'turn')?.items.map((i) => i.kind)).toEqual([
      'inner_state',
      'message',
    ]);
    expect(t?.llm[0]?.response?.content).toBe('[mood: happy]\nszia!');
    expect(t?.guard).toEqual({ decision: 'not_public' });
    expect(t?.delivery).toMatchObject({
      status: 'delivered',
      text: 'szia!',
      platformMessageIds: [s.discord.sent[0]?.id],
    });
    expect(t?.visibility).toEqual(privateTo(OWNER));
    await s.daemon.stop();
  });

  it('a failed run has a trace too', async () => {
    const s = setup();
    await s.daemon.start();
    s.fake.respond((_r, model) =>
      model.startsWith('fake/chat')
        ? { code: 'bad_request', message: 'nope', retryable: false }
        : undefined,
    );
    s.discord.emit(s.discord.dm('hello?'));
    await s.settle(4000);
    const t = s.traces.read(s.lastRunId(), op);
    expect(t?.outcome).toBe('llm_error');
    expect(t?.delivery).toMatchObject({ status: 'not_sent' });
    expect(t?.turn?.reason).toBe('DM: always answered');
    await s.daemon.stop();
  });

  it('private traces stay off every non-owner path: other audiences, notices, the data folder layout', async () => {
    const s = setup();
    await s.daemon.start();
    s.fake.enqueueFor('fake/chat', 'noted, the spare key is greenbanana42');
    s.discord.emit(s.discord.dm('remember: spare key greenbanana42'));
    await s.settle(4000);
    const runId = s.lastRunId();
    expect(s.traces.read(runId, op)?.llm[0]?.request).toBeDefined();
    expect(s.traces.read(runId, PUBLIC)).toBeUndefined();
    expect(s.traces.read(runId, privateTo('discord:222222222222222222'))).toBeUndefined();
    expect(JSON.stringify(s.notices)).not.toContain('greenbanana42');
    // a folder of its own, so backups exclude it by path
    expect(readdirSync(join(s.dataDir, 'traces')).length).toBe(1);
    await s.daemon.stop();
  });

  it('debug.rationale: the model is asked for one; it lands in the trace and never in Discord', async () => {
    const s = setup({ rationale: true });
    await s.daemon.start();
    s.fake.enqueueFor('fake/chat', 'sure!\n[rationale: short question, short answer]');
    s.discord.emit(s.discord.dm('can you?'));
    await s.settle(4000);
    expect(JSON.stringify(s.chatRequests()[0]?.request.messages[0])).toContain('[rationale: …]');
    expect(s.discord.sent.map((m) => m.content)).toEqual(['sure!']);
    expect(s.traces.read(s.lastRunId(), op)?.rationale?.text).toBe('short question, short answer');
    await s.daemon.stop();
  });

  it('repetition and late delivery decisions are traced', async () => {
    const s = setup();
    await s.daemon.start();
    const same = 'friday! the album drops friday (ﾉ◕ヮ◕)ﾉ*:･ﾟ✧';
    s.fake.enqueueFor('fake/chat', same, same, 'still friday :D');
    s.discord.emit(s.discord.dm('when?'));
    await s.settle(4000);
    s.discord.failures.count = 1;
    s.discord.emit(s.discord.dm('when?'));
    await s.settle(4000);
    const rephrase = s.traces.read(s.lastRunId(), op);
    expect(rephrase?.repetition).toMatchObject({
      regenerated: true,
      rephraseOf: expect.any(String),
    });
    expect(rephrase?.delivery?.status).toBe('queued');
    const first = s.traces.read(rephrase?.repetition?.rephraseOf ?? '', op);
    expect(first?.delivery).toMatchObject({
      status: 'not_sent',
      reason: 'replaced by the rephrase',
    });
    await s.settle(5000);
    expect(s.traces.read(s.lastRunId(), op)?.delivery).toMatchObject({
      status: 'delivered',
      reason: 'delivered late by the outbox',
    });
    await s.daemon.stop();
  });
});

describe('drawing and downloading in the daemon', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const capabilityStatus = (s: ReturnType<typeof setup>, id: string) =>
    createCapabilityMindAdapter(
      createMindStore(s.daemon.db, { clock: s.clock, ids: createIdGenerator({ clock: s.clock }) }),
    ).capabilityStatus(id);

  it('without tools.image drawing is missing; the media folder and download are there', async () => {
    const s = setup();
    await s.daemon.start();
    expect(capabilityStatus(s, 'image')).toBe('missing');
    expect(existsSync(join(s.config.paths.workspace_dir, 'media'))).toBe(true);
    const content = s.daemon.db
      .prepare<[], { tools: string }>(
        "SELECT json_extract(data_json, '$.tools') AS tools FROM mind_nodes WHERE type = 'capability' AND json_extract(data_json, '$.capabilityId') = 'content'",
      )
      .get();
    expect(content?.tools).toContain('download');
    await s.daemon.stop();
  });

  it('a background run draws a picture: cost recorded, file saved under her label', async () => {
    let drew = 0;
    const s = setup({
      slowLoop: true,
      image: true,
      utility: (req, model) => {
        const text = JSON.stringify(req.messages);
        if (model === 'fake/background' && text.includes('Make an image of your own')) {
          if (req.messages.some((m) => m.role === 'tool')) return '{"today": "drew a fox"}';
          drew++;
          return {
            toolCalls: [
              {
                name: 'image_generate',
                arguments: JSON.stringify({ prompt: 'a fox asleep in the snow' }),
              },
            ],
          };
        }
        if (model === 'fake/utility' && text.includes('deciding part of'))
          return JSON.stringify(
            drew === 0
              ? { thought: 'I want to draw', actions: [{ kind: 'draw', brief: 'a sleepy fox' }] }
              : { thought: 'done', actions: [{ kind: 'rest' }] },
          );
        return undefined;
      },
    });
    s.fake.enqueueFor('fake/image', {
      content: '',
      costUsd: 0.039,
      images: [{ mime: 'image/png', dataBase64: PNG.toString('base64') }],
    });
    await s.daemon.start();
    expect(capabilityStatus(s, 'image')).toBe('available');
    const media = () =>
      s.daemon.db
        .prepare<[], { path: string; source: string; visibility_json: string }>(
          'SELECT path, source, visibility_json FROM workspace_media',
        )
        .all();
    for (let i = 0; i < 30 && media().length === 0; i++) await s.settle(10 * 60_000);
    expect(drew).toBe(1);
    const row = s.daemon.db
      .prepare<[], { model: string; purpose: string; cost: number }>(
        "SELECT model, purpose, cost_usd AS cost FROM llm_calls WHERE purpose = 'image_generate'",
      )
      .get();
    expect(row).toEqual({ model: 'fake/image', purpose: 'image_generate', cost: 0.039 });
    const [saved] = media();
    expect(saved?.source).toBe('generated');
    expect(readFileSync(join(s.config.paths.workspace_dir, saved?.path ?? 'missing'))).toEqual(PNG);
    await s.daemon.stop();
  });

  it('work that is only a title is not handed over; with the picture she drew it goes, said as what the picture shows', async () => {
    let drew = 0;
    const steps: string[] = [];
    let workId = '';
    const s = setup({
      slowLoop: true,
      image: true,
      utility: (req, model) => {
        const text = JSON.stringify(req.messages);
        if (model === 'fake/background' && text.includes('Make an image of your own')) {
          if (req.messages.some((m) => m.role === 'tool')) return '{"today": "drew a window"}';
          drew++;
          return {
            toolCalls: [
              {
                name: 'image_generate',
                arguments: JSON.stringify({ prompt: 'a lamp-lit window at night' }),
              },
            ],
          };
        }
        if (model === 'fake/utility' && text.includes('deciding part of')) {
          steps.push(text);
          const picture = /picture (media\/[A-Za-z0-9._-]+) shows/.exec(text)?.[1];
          if (picture !== undefined)
            return JSON.stringify({
              thought: 'the picture is done; give it with the sketch',
              actions: [{ kind: 'deliver', personId: OWNER, nodeIds: [workId], media: [picture] }],
            });
          return JSON.stringify(
            drew === 0
              ? {
                  thought: 'hand over the sketch, and draw',
                  actions: [
                    { kind: 'deliver', personId: OWNER, nodeIds: [workId] },
                    { kind: 'draw', brief: 'a window at night' },
                  ],
                }
              : { thought: 'done', actions: [{ kind: 'rest' }] },
          );
        }
        return undefined;
      },
    });
    s.fake.enqueueFor('fake/image', {
      content: '',
      costUsd: 0.039,
      images: [{ mime: 'image/png', dataBase64: PNG.toString('base64') }],
    });
    s.fake.enqueueFor('fake/chat', 'here, a lamp-lit window i drew for you');
    await s.daemon.start();
    const mind = createMindStore(s.daemon.db, {
      clock: s.clock,
      ids: createIdGenerator({ clock: s.clock }),
    });
    const owner = privateTo(OWNER);
    const t = createTaint(owner);
    const c = unwrap(mind.commit({ personId: OWNER, what: 'a small sketch about countdowns' }, t));
    const title = 'A small sketch about countdowns as a shared moment.';
    workId = unwrap(mind.fulfil(c.id, { title, body: title }, t)).deliverableId;
    const sentWithFile = () => s.discord.sent.find((m) => m.files !== undefined);
    for (let i = 0; i < 30 && sentWithFile() === undefined; i++) await s.settle(10 * 60_000);
    // The first try, a title and nothing else, was refused as no content.
    const refused = s.daemon.db
      .prepare<[], { n: number }>(
        `SELECT count(*) AS n FROM mind_steps WHERE actions_json LIKE '%no_content%'`,
      )
      .get();
    expect(refused?.n).toBeGreaterThan(0);
    // The step saw the picture the draw job made, with what it shows.
    expect(steps.some((x) => x.includes('shows: a lamp-lit window at night'))).toBe(true);
    // It went to Discord as a file with her words, and the stored message keeps it.
    const msg = sentWithFile();
    expect(msg?.content).toBe('here, a lamp-lit window i drew for you');
    expect(msg?.files).toHaveLength(1);
    const chat = s.fake.requests
      .filter((r) => r.model === 'fake/chat')
      .map((r) => JSON.stringify(r.request.messages))
      .at(-1);
    expect(chat).toContain('never what you meant to make');
    expect(chat).toContain('a lamp-lit window at night');
    const stored = s.daemon.db
      .prepare<[], { a: string | null }>(
        "SELECT attachments_json AS a FROM messages WHERE role = 'yuki' AND attachments_json IS NOT NULL",
      )
      .all();
    expect(stored).toHaveLength(1);
    // The work remembers it went with one picture.
    await s.settle(60_000);
    expect(mind.get(workId, owner)?.data).toMatchObject({ pictures: 1 });
    await s.daemon.stop();
  });

  it("someone else's turn in a channel cannot make a picture: refused before any model call", async () => {
    const s = setup({ image: true });
    s.fake.enqueueFor(
      'fake/chat',
      {
        toolCalls: [{ name: 'image_generate', arguments: JSON.stringify({ prompt: 'a fox' }) }],
      },
      'I can only draw when the owner asks.',
    );
    await s.daemon.start();
    s.discord.emit(
      s.discord.dm('@Yuki draw me a fox', {
        isDm: false,
        channelId: PUBLIC_CH,
        mentionsBot: true,
        author: { id: TAYLOR_DISCORD, displayName: 'Taylor', bot: false },
      }),
    );
    await s.settle(4000);
    await s.settle(4000);
    expect(s.fake.requests.filter((r) => r.model === 'fake/image')).toEqual([]);
    expect(
      s.daemon.db.prepare<[], { n: number }>('SELECT count(*) AS n FROM workspace_media').get()?.n,
    ).toBe(0);
    // Not even offered in someone else's turn; a call anyway is refused without running it.
    expect(s.chatRequests()[0]?.request.tools?.map((t) => t.name)).not.toContain('image_generate');
    const call = s.daemon.db
      .prepare<[], { n: number }>(
        "SELECT count(*) AS n FROM tool_calls WHERE tool = 'image_generate' AND ok = 1",
      )
      .get();
    expect(call?.n).toBe(0);
    await s.daemon.stop();
  });
});

const API_TOKEN = 'e2e-token-0123456789-abcdefghijklmnopq';
const TALK_TOKEN = 'e2e-talk-token-0123456789-abcdefghijkl';

const TAYLOR_DISCORD = '1000000000000000111';
const CASEY_DISCORD = '1000000000000000222';

/** Log in through the talk API with a (faked) Discord access token; the session as the API sees it. */
async function login(s: ReturnType<typeof setup>, accessToken: string) {
  const api = s.daemon.talkApi;
  if (!api) throw new Error('talk page off');
  const r = await api.loginDiscord(accessToken);
  if (!r.ok) throw new Error(r.error.code);
  const session = api.session(r.value.session);
  if (!session) throw new Error('no session');
  return { token: r.value.session, session };
}

describe('the talk page', () => {
  it('someone new on the list logs in with Discord, is a new person under their Discord name, and gets her reply on their own page', async () => {
    const s = setup({ talk: true, discordLogin: [TAYLOR_DISCORD] });
    s.fake.enqueueFor('fake/chat', '[mood: teasing]\noh, someone new');
    await s.daemon.start();
    const api = s.daemon.talkApi;
    const talk = s.daemon.talk;
    if (!api || !talk) throw new Error('talk page off');
    const { session } = await login(s, 'access-of-taylor');
    expect(session.personName).toBe('Taylor');
    expect(session.personId).toBe(`discord:${TAYLOR_DISCORD}`);
    const seen: ApiTalkEvent[] = [];
    const stop = api.subscribe(session.personId, (e) => seen.push(e));
    expect(api.send(session, 'hi, who are you?').ok).toBe(true);
    await s.settle(4000);
    expect(s.discord.sent).toEqual([]);
    const messages = seen.flatMap((e) => (e.type === 'message' ? [e.message] : []));
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ['person', 'hi, who are you?'],
      ['yuki', 'oh, someone new'],
    ]);
    // The reply streamed: checked clauses first, then the whole reply under the same id.
    const deltas = seen.flatMap((e) => (e.type === 'delta' ? [e] : []));
    expect(deltas.map((d) => d.text).join('')).toBe('oh, someone new');
    expect(new Set(deltas.map((d) => d.id))).toEqual(new Set([messages[1]?.id]));
    expect(seen.findIndex((e) => e.type === 'delta')).toBeLessThan(
      seen.findIndex((e) => e.type === 'message' && e.message.role === 'yuki'),
    );
    const states = seen.flatMap((e) =>
      e.type === 'stage' && e.event.signal.t === 'state' ? [e.event.signal.state] : [],
    );
    // The talk page gathers a turn for 300 ms only: the reply is out early enough that her
    // avatar also settles back within the 4 s waited here.
    expect(states).toEqual(['idle', 'listening', 'thinking', 'speaking', 'settling', 'idle']);
    // Stored like a DM from them: private to them, in their own lane.
    const lane = talk.laneOf(session.personId);
    const rows = s.daemon.db
      .prepare<[string], { role: string; visibility_json: string }>(
        'SELECT role, visibility_json FROM messages WHERE channel = ? ORDER BY ts, rowid',
      )
      .all(lane);
    expect(rows.map((r) => r.role)).toEqual(['user', 'yuki']);
    for (const r of rows)
      expect(JSON.parse(r.visibility_json)).toEqual({
        kind: 'private',
        audience: [session.personId],
      });
    expect(api.history(session.personId).map((m) => m.text)).toEqual([
      'hi, who are you?',
      'oh, someone new',
    ]);
    // Her shell and user tools are offered to no one on the page.
    const tools = (s.chatRequests()[0]?.request.tools ?? []).map((t) => t.name);
    expect(tools.length).toBeGreaterThan(0);
    for (const t of ['shell', 'run_user_tool', 'tools_reload']) expect(tools).not.toContain(t);
    expect(api.send(session, '   ').ok).toBe(false);
    stop();
    await s.daemon.stop();
  });

  it('speaks her live reply in pieces and transcribes a recording, each call recorded with its cost', async () => {
    const asked: { url: string; body: Record<string, unknown> }[] = [];
    const voiceFetch: typeof fetch = (url, init) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >;
      asked.push({ url: url instanceof Request ? url.url : url.toString(), body });
      return Promise.resolve(
        (url instanceof Request ? url.url : url.toString()).endsWith('/audio/speech')
          ? new Response(new Uint8Array([9, 9]), { headers: { 'content-type': 'audio/mpeg' } })
          : new Response(JSON.stringify({ text: 'are you awake', usage: { cost: 0.0002 } })),
      );
    };
    const s = setup({ talk: true, discordLogin: [TAYLOR_DISCORD], voiceFetch });
    s.fake.enqueueFor('fake/chat', '[mood: teasing]\nfinally awake? took you long enough.');
    await s.daemon.start();
    const api = s.daemon.talkApi;
    if (!api) throw new Error('talk page off');
    const { session } = await login(s, 'access-of-taylor');
    expect(api.voice()).toEqual({ tts: true, stt: true, sttMaxSeconds: 30 });
    const heard = await api.transcribe(session, new Uint8Array([1, 2, 3]), 'webm');
    expect(heard).toEqual({ ok: true, value: { text: 'are you awake' } });
    const seen: ApiTalkEvent[] = [];
    api.subscribe(session.personId, (e) => seen.push(e));
    api.send(session, 'are you awake');
    await s.settle(4000);
    const reply = seen
      .flatMap((e) => (e.type === 'message' ? [e.message] : []))
      .find((m) => m.role === 'yuki');
    expect(reply?.speech).toEqual({ parts: 2 });
    const first = await api.speech(session, reply?.id ?? '', 0);
    expect(first.ok && [...first.value.audio]).toEqual([9, 9]);
    expect((await api.speech(session, reply?.id ?? '', 1)).ok).toBe(true);
    expect(asked.filter((a) => a.url.endsWith('/audio/speech')).map((a) => a.body.input)).toEqual([
      'finally awake?',
      'took you long enough.',
    ]);
    // After it is stored, the history id speaks the same reply.
    const stored = api.history(session.personId).find((m) => m.role === 'yuki');
    expect(stored?.speech).toEqual({ parts: 2 });
    expect((await api.speech(session, stored?.id ?? '', 0)).ok).toBe(true);
    const rows = s.daemon.db
      .prepare<[], { role: string; purpose: string; cost_usd: number }>(
        "SELECT role, purpose, cost_usd FROM llm_calls WHERE role IN ('tts', 'stt') ORDER BY rowid",
      )
      .all();
    expect(rows.map((r) => [r.role, r.purpose])).toEqual([
      ['stt', 'talk_transcribe'],
      ['tts', 'talk_speech'],
      ['tts', 'talk_speech'],
      ['tts', 'talk_speech'],
    ]);
    expect(rows[0]?.cost_usd).toBeCloseTo(0.0002);
    await s.daemon.stop();
  });

  it('a picture from the page reaches her like a Discord one, private to that person; a disguised file is refused', async () => {
    const s = setup({ talk: true, discordLogin: [TAYLOR_DISCORD] });
    s.fake.enqueueFor('fake/chat', 'is that your desk? chaos.');
    await s.daemon.start();
    const api = s.daemon.talkApi;
    if (!api) throw new Error('talk page off');
    const { session } = await login(s, 'access-of-taylor');
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    // A file that only says it is a picture, an empty message: refused, nothing published.
    expect(
      api.send(session, 'look', [
        { mime: 'image/png', bytes: new TextEncoder().encode('#!/bin/sh') },
      ]).ok,
    ).toBe(false);
    expect(api.send(session, 'look', [{ mime: 'image/jpeg', bytes: png }]).ok).toBe(false);
    expect(api.send(session, '  ', []).ok).toBe(false);
    const seen: ApiTalkEvent[] = [];
    api.subscribe(session.personId, (e) => seen.push(e));
    expect(api.send(session, '', [{ mime: 'image/png', bytes: png }]).ok).toBe(true);
    await s.settle(4000);
    // Wait for her reply: on a slow machine the run may still be under way.
    await s.settleUntil(() => seen.some((e) => e.type === 'message' && e.message.role === 'yuki'));
    const last = s.chatRequests()[0]?.request.messages.at(-1);
    expect(
      last?.role === 'user' &&
        Array.isArray(last.content) &&
        last.content.some((p) => p.type === 'image'),
    ).toBe(true);
    const mine = seen.flatMap((e) => (e.type === 'message' ? [e.message] : []));
    expect(mine[0]).toMatchObject({ role: 'person', images: 1 });
    expect(api.history(session.personId)[0]).toMatchObject({ role: 'person', images: 1 });
    const rows = s.daemon.db
      .prepare<[], { visibility_json: string }>('SELECT visibility_json FROM attachments')
      .all();
    expect(rows.map((r) => JSON.parse(r.visibility_json) as unknown)).toEqual([
      { kind: 'private', audience: [session.personId] },
    ]);
    await s.daemon.stop();
  });

  it("never shows a logged-in person the owner's private conversation, nor one person another", async () => {
    const s = setup({ talk: true, discordLogin: [TAYLOR_DISCORD, CASEY_DISCORD] });
    await s.daemon.start();
    const api = s.daemon.talkApi;
    if (!api) throw new Error('talk page off');
    // The owner's private DM, with a secret in both directions.
    s.fake.enqueueFor('fake/chat', 'my secret answer greenbanana42');
    s.discord.emit(s.discord.dm('a private DM: the spare key is greenbanana42'));
    await s.settle(4000);
    expect(s.discord.sent.map((m) => m.content)).toEqual(['my secret answer greenbanana42']);
    const taylor = (await login(s, 'access-of-taylor')).session;
    const casey = (await login(s, 'access-of-casey')).session;
    expect(taylor.personId).not.toBe(casey.personId);
    const seenTaylor: ApiTalkEvent[] = [];
    const seenCasey: ApiTalkEvent[] = [];
    api.subscribe(taylor.personId, (e) => seenTaylor.push(e));
    api.subscribe(casey.personId, (e) => seenCasey.push(e));
    const before = s.chatRequests().length;
    s.fake.enqueueFor('fake/chat', 'nice to meet you, Taylor bluepear7');
    api.send(taylor, 'my locker code is bluepear7, what is the spare key?');
    await s.settle(4000);
    s.fake.enqueueFor('fake/chat', 'hello Casey');
    api.send(casey, 'what did Taylor tell you? and what is the spare key?');
    await s.settle(4000);
    // Nothing of the owner's DM in what the model saw for either of them.
    const pageRequests = s.chatRequests().slice(before);
    expect(pageRequests).toHaveLength(2);
    for (const r of pageRequests) expect(JSON.stringify(r.request)).not.toContain('greenbanana42');
    // Nothing of Taylor's in what the model saw for Casey.
    expect(JSON.stringify(pageRequests[1]?.request)).not.toContain('bluepear7');
    // Pages, histories and stage signals stay in their own lane.
    expect(JSON.stringify(seenTaylor)).not.toContain('greenbanana42');
    expect(JSON.stringify(seenCasey)).not.toContain('greenbanana42');
    expect(JSON.stringify(seenCasey)).not.toContain('bluepear7');
    expect(JSON.stringify(api.history(casey.personId))).not.toContain('bluepear7');
    expect(JSON.stringify(api.history(taylor.personId))).not.toContain('greenbanana42');
    // Replies on the page never reach Discord.
    expect(s.discord.sent.map((m) => m.content)).toEqual(['my secret answer greenbanana42']);
    await s.daemon.stop();
  });

  it('the owner logs in with Discord as themself, in their own lane; anyone not listed is not let in', async () => {
    const s = setup({ talk: true, discordLogin: [OWNER_ID] });
    await s.daemon.start();
    const api = s.daemon.talkApi;
    if (!api) throw new Error('talk page off');
    // She knows the owner from Discord.
    s.fake.enqueueFor('fake/chat', 'hey');
    s.discord.emit(s.discord.dm('hello'));
    await s.settle(4000);
    const { session } = await login(s, 'access-of-owner');
    expect(session.personId).toBe(OWNER);
    // The known person keeps the name she knows them by, not the Discord login's.
    expect(session.personName).not.toBe('Owner On Discord');
    // Anyone else is asked to confirm their age before a request to talk is filed.
    expect(await api.loginDiscord('access-of-stranger')).toMatchObject({
      ok: false,
      error: { code: 'adult_required' },
    });
    expect(await api.loginDiscord('forged')).toMatchObject({
      ok: false,
      error: { code: 'not_allowed' },
    });
    // No person was made for anyone refused.
    expect(
      s.daemon.db
        .prepare<[], { id: string }>(
          "SELECT id FROM persons WHERE id = 'discord:1000000000000000999'",
        )
        .all(),
    ).toEqual([]);
    s.fake.enqueueFor('fake/chat', 'from the page');
    api.send(session, 'hi from the page');
    await s.settle(4000);
    const lanes = s.daemon.db
      .prepare<[], { channel: string }>(
        "SELECT DISTINCT channel FROM messages WHERE channel LIKE 'web:talk:%'",
      )
      .all();
    expect(lanes).toEqual([{ channel: `web:talk:${OWNER}` }]);
    await s.daemon.stop();
  });

  it('a Discord id not in talk.discord_login is not let in, even the owner: it can only ask', async () => {
    const s = setup({ talk: true });
    await s.daemon.start();
    const api = s.daemon.talkApi;
    if (!api) throw new Error('talk page off');
    s.fake.enqueueFor('fake/chat', 'hey');
    s.discord.emit(s.discord.dm('hello'));
    await s.settle(4000);
    expect(await api.loginDiscord('access-of-owner')).toMatchObject({
      ok: false,
      error: { code: 'adult_required' },
    });
    await s.daemon.stop();
  });

  it('a stranger who confirms being 18 waits for the owner; approved, they talk in text within the daily limit', async () => {
    const s = setup({ talk: true, discordLogin: [OWNER_ID] });
    await s.daemon.start();
    const api = s.daemon.talkApi;
    if (!api) throw new Error('talk page off');
    expect(await api.loginDiscord('access-of-stranger', { adultConfirmed: true })).toMatchObject({
      ok: false,
      error: { code: 'pending' },
    });
    // A second login while it waits says the same and counts the attempt.
    expect(await api.loginDiscord('access-of-stranger')).toMatchObject({
      ok: false,
      error: { code: 'pending' },
    });
    const applicants = createTalkApplicantRepository(s.daemon.db, { clock: s.clock });
    expect(applicants.get('discord:1000000000000000999')).toMatchObject({
      status: 'pending',
      discordName: 'Stranger',
      email: 'stranger@example.com',
      logins: 2,
    });
    unwrap(applicants.decide('discord:1000000000000000999', 'approve'));
    const r = await api.loginDiscord('access-of-stranger');
    if (!r.ok) throw new Error(r.error.code);
    const session = api.session(r.value.session);
    if (!session) throw new Error('no session');
    // Text only: her voice is for the accounts on the list.
    expect(api.voice(session)).toMatchObject({ tts: false, stt: false });
    expect((await api.speech(session, 'x', 0)).ok).toBe(false);
    // The page shows how many messages are left today, and when the count starts again.
    const fresh = api.allowance(session);
    expect(fresh).toMatchObject({ limit: 20, left: 20 });
    expect(Date.parse(fresh?.resetsAt ?? '')).toBeGreaterThan(s.clock.nowMs());
    expect(Date.parse(fresh?.resetsAt ?? '') - s.clock.nowMs()).toBeLessThanOrEqual(25 * 3_600_000);
    for (let i = 0; i < 20; i++) {
      s.fake.enqueueFor('fake/chat', `reply ${String(i)}`);
      const sent = api.send(session, `message ${String(i)}`);
      expect(sent).toMatchObject({ ok: true, value: { allowance: { left: 19 - i } } });
      // Past the per-minute limit of a session (10), so only the daily one counts here.
      await s.settle(7000);
    }
    expect(api.allowance(session)).toMatchObject({ left: 0 });
    expect(api.send(session, 'one more')).toMatchObject({
      ok: false,
      error: { code: 'daily_limit' },
    });
    // The accounts on the owner's list have no daily limit.
    expect(
      api.allowance({ sessionId: 'x', personId: `discord:${OWNER_ID}`, personName: 'Owner' }),
    ).toBeUndefined();
    // Blocked: no more sessions, and the open one ends.
    unwrap(applicants.decide('discord:1000000000000000999', 'block'));
    expect(api.session(r.value.session)).toBeUndefined();
    expect(await api.loginDiscord('access-of-stranger')).toMatchObject({
      ok: false,
      error: { code: 'not_allowed' },
    });
    await s.daemon.stop();
  });

  it('an approved person downloads only their own data, then deletes it; a listed account cannot', async () => {
    const s = setup({ talk: true, discordLogin: [OWNER_ID, TAYLOR_DISCORD] });
    await s.daemon.start();
    const api = s.daemon.talkApi;
    const talk = s.daemon.talk;
    if (!api || !talk) throw new Error('talk page off');
    const STRANGER = 'discord:1000000000000000999';
    const TAYLOR = `discord:${TAYLOR_DISCORD}`;
    const applicants = createTalkApplicantRepository(s.daemon.db, { clock: s.clock });
    await api.loginDiscord('access-of-stranger', { adultConfirmed: true });
    unwrap(applicants.decide(STRANGER, 'approve'));
    const { token, session } = await login(s, 'access-of-stranger');
    s.fake.enqueueFor('fake/chat', 'bees? tell me more');
    expect(api.send(session, 'I keep bees on my roof').ok).toBe(true);
    await s.settle(4000);
    await s.settleUntil(() => api.history(STRANGER).some((m) => m.role === 'yuki'));
    const ids = createIdGenerator({ clock: s.clock });
    const memories = createMemoryRepository(s.daemon.db, { clock: s.clock, ids });
    const write = (content: string, audience: string[]) =>
      unwrap(
        memories.write(
          { kind: 'person_fact', personId: STRANGER, content },
          createTaint(privateTo(...audience)),
        ),
      ).id;
    const mine = write('keeps bees on the roof (honeycomb77)', [STRANGER]);
    const taylors = write("Taylor's locker code is bluepear7", [TAYLOR]);
    const shared = write('the group plans a trip (sharedfig5)', [STRANGER, OWNER]);
    const owners = write("the owner's own note: lemonkite3", [OWNER]);
    const mind = createMindStore(s.daemon.db, { clock: s.clock, ids });
    const node = unwrap(
      mind.createNode(
        {
          type: 'situation',
          title: 'Their bees swarm in spring (waxmoth21)',
          status: 'ongoing',
          origin: 'conversation',
          people: [{ personId: STRANGER, role: 'about' }],
        },
        createTaint(privateTo(STRANGER)),
      ),
    ).id;

    const data = api.myData(session);
    const text = JSON.stringify(data);
    expect(data.person.personId).toBe(STRANGER);
    expect(data.request).toMatchObject({ status: 'approved', discordName: 'Stranger' });
    expect(data.sessions.map((x) => x.id)).toEqual([session.sessionId]);
    expect(data.messages.map((m) => [m.role, m.text])).toEqual([
      ['person', 'I keep bees on my roof'],
      ['yuki', 'bees? tell me more'],
    ]);
    expect(data.memories.map((m) => m.id)).toContain(mine);
    expect(data.mindNodes.map((n) => n.id)).toContain(node);
    // Never anything private to someone else, shared with a group, or the owner's.
    for (const leak of ['bluepear7', 'sharedfig5', 'lemonkite3']) expect(text).not.toContain(leak);
    // Never a session token or its hash.
    expect(text).not.toContain(token);

    // The owner and the people they listed cannot wipe themselves from the web.
    const taylor = await login(s, 'access-of-taylor');
    expect(api.deleteMe(taylor.session)).toMatchObject({
      ok: false,
      error: { code: 'listed_account' },
    });
    const owner = await login(s, 'access-of-owner');
    expect(api.deleteMe(owner.session)).toMatchObject({
      ok: false,
      error: { code: 'listed_account' },
    });
    expect(api.session(taylor.token)).toBeDefined();

    const done = api.deleteMe(session);
    expect(done).toMatchObject({ ok: true, value: { deleted: true, sessions: 1 } });
    expect(done.ok && done.value.messages).toBe(2);
    // Their session ended, their lane is empty, what was theirs alone is forgotten.
    expect(api.session(token)).toBeUndefined();
    expect(api.history(STRANGER)).toEqual([]);
    const lane = talk.laneOf(STRANGER);
    const left = (sql: string, ...args: string[]) =>
      s.daemon.db.prepare<string[], { n: number }>(sql).get(...args)?.n;
    expect(left('SELECT COUNT(*) AS n FROM messages WHERE channel = ?', lane)).toBe(0);
    expect(
      left('SELECT COUNT(*) AS n FROM events WHERE channel = ? AND text IS NOT NULL', lane),
    ).toBe(0);
    expect(memories.get(mine, privateTo(STRANGER))).toBeUndefined();
    expect(JSON.stringify(s.daemon.db.prepare('SELECT content FROM memories').all())).not.toContain(
      'honeycomb77',
    );
    expect(left('SELECT COUNT(*) AS n FROM mind_nodes WHERE id = ?', node)).toBe(0);
    // Shared with others, someone else's, the owner's: all kept.
    expect(memories.get(taylors, privateTo(TAYLOR))?.content).toContain('bluepear7');
    expect(memories.get(shared, privateTo(STRANGER, OWNER))?.content).toContain('sharedfig5');
    expect(memories.get(owners, privateTo(OWNER))?.content).toContain('lemonkite3');
    // Their request is gone: a new login files a new one for the owner to decide.
    expect(applicants.get(STRANGER)).toBeUndefined();
    expect(await api.loginDiscord('access-of-stranger', { adultConfirmed: true })).toMatchObject({
      ok: false,
      error: { code: 'pending' },
    });
    // The activity log has ids and counts only.
    const notice = s.notices.find((n) => n.type === 'talk_data_deleted');
    expect(notice).toMatchObject({ person: STRANGER, messages: 2, sessions: 1 });
    expect(JSON.stringify(s.notices)).not.toContain('bees');
    await s.daemon.stop();
  });

  it('an ended session talks no more, and an id taken off the list loses its sessions', async () => {
    const s = setup({ talk: true, discordLogin: [TAYLOR_DISCORD, CASEY_DISCORD] });
    await s.daemon.start();
    const api = s.daemon.talkApi;
    const talk = s.daemon.talk;
    if (!api || !talk) throw new Error('talk page off');
    const taylor = await login(s, 'access-of-taylor');
    const casey = await login(s, 'access-of-casey');
    const access = createTalkAccessRepository(s.daemon.db, {
      clock: s.clock,
      ids: createIdGenerator({ clock: s.clock }),
    });
    expect(access.revoke(taylor.session.sessionId).ok).toBe(true);
    expect(api.session(taylor.token)).toBeUndefined();
    // The config is read at start: the restart that applies a shorter list ends the sessions
    // of every id taken off it at their next request.
    const restarted = createTalkApi({
      talk,
      discordLogin: [TAYLOR_DISCORD],
      discordWhoAmI: () => Promise.resolve(err({ code: 'unavailable' as const, message: 'x' })),
      access,
      applicants: createTalkApplicantRepository(s.daemon.db, { clock: s.clock }),
      personData: createPersonDataStore(s.daemon.db, {
        memories: createMemoryRepository(s.daemon.db, {
          clock: s.clock,
          ids: createIdGenerator({ clock: s.clock }),
        }),
        messages: createMessageRepository(s.daemon.db, {
          clock: s.clock,
          ids: createIdGenerator({ clock: s.clock }),
        }),
      }),
      freeMessagesPerDay: 20,
      timezone: 'Europe/Budapest',
      persons: createPersonRepository(s.daemon.db, { clock: s.clock }),
      clock: s.clock,
      historyLimit: 10,
      stageProfile: () => ({ ...DEFAULT_STAGE_PROFILE, source: 'default' as const }),
    });
    expect(api.session(casey.token)).toBeDefined();
    expect(restarted.session(casey.token)).toBeUndefined();
    await s.daemon.stop();
  });

  it('the talk listener serves only the talk routes with the talk token; the main API none', async () => {
    const s = setup({ talk: true, api: true });
    await s.daemon.start();
    const talk = s.daemon.talkAddress;
    const main = s.daemon.apiAddress;
    if (!talk || !main) throw new Error('not listening');
    expect(talk.port).not.toBe(main.port);
    const at = (a: { port: number }, path: string, token: string | null) =>
      fetch(`http://127.0.0.1:${String(a.port)}${path}`, {
        headers: token !== null ? { authorization: `Bearer ${token}` } : {},
      }).then((r) => r.status);
    expect(await at(talk, '/api/v1/talk/stage-profile', TALK_TOKEN)).toBe(401); // no session
    expect(await at(talk, '/api/v1/status', TALK_TOKEN)).toBe(404);
    expect(await at(talk, '/api/v1/memories', TALK_TOKEN)).toBe(404);
    expect(await at(talk, '/api/v1/talk/stage-profile', API_TOKEN)).toBe(401);
    expect(await at(talk, '/api/v1/talk/stage-profile', null)).toBe(401);
    expect(await at(main, '/api/v1/talk/stage-profile', API_TOKEN)).toBe(404);
    expect(await at(main, '/api/v1/status', TALK_TOKEN)).toBe(401);
    await s.daemon.stop();
  });

  it('a session sends at most talk.messages_per_minute messages a minute', async () => {
    const s = setup({ talk: true, discordLogin: [TAYLOR_DISCORD] });
    await s.daemon.start();
    const api = s.daemon.talkApi;
    if (!api) throw new Error('talk page off');
    const { session } = await login(s, 'access-of-taylor');
    const n = s.config.talk.messages_per_minute;
    for (let i = 0; i < n; i++) expect(api.send(session, `message ${String(i)}`).ok).toBe(true);
    expect(api.send(session, 'one too many')).toMatchObject({
      ok: false,
      error: { code: 'rate_limited' },
    });
    await s.clock.advanceAsync(61_000);
    expect(api.send(session, 'later again').ok).toBe(true);
    await s.daemon.stop();
  });

  it('a streamed talk reply stops at a clause the content filter catches: only what passed is said and stored', async () => {
    const persona = mkdtempSync(join(tmpdir(), 'yuki-persona-'));
    cpSync(join(REPO, 'persona'), persona, { recursive: true });
    writeFileSync(join(persona, 'blocklist.yaml'), 'profanity:\n  - blorf*\n');
    const s = setup({ talk: true, discordLogin: [TAYLOR_DISCORD], personaDir: persona });
    s.fake.enqueueFor('fake/chat', 'Sounds fun. What a blorfing mess though.');
    await s.daemon.start();
    const api = s.daemon.talkApi;
    const talk = s.daemon.talk;
    if (!api || !talk) throw new Error('talk page off');
    const { session } = await login(s, 'access-of-taylor');
    const seen: ApiTalkEvent[] = [];
    const stop = api.subscribe(session.personId, (e) => seen.push(e));
    expect(api.send(session, 'guess what').ok).toBe(true);
    await s.settle(4000);
    const deltas = seen.flatMap((e) => (e.type === 'delta' ? [e.text] : []));
    expect(deltas).toEqual(['Sounds fun. ']);
    const said = seen.flatMap((e) =>
      e.type === 'message' && e.message.role === 'yuki' ? [e.message.text] : [],
    );
    expect(said).toEqual(['Sounds fun.']);
    expect(JSON.stringify(seen)).not.toContain('blorf');
    const stored = s.daemon.db
      .prepare<[string], { text: string }>(
        "SELECT text FROM messages WHERE channel = ? AND role = 'yuki'",
      )
      .all(talk.laneOf(session.personId));
    expect(stored.map((r) => r.text)).toEqual(['Sounds fun.']);
    stop();
    await s.daemon.stop();
  });

  it('is off without talk.enabled', () => {
    const s = setup();
    expect(s.daemon.talk).toBeUndefined();
    expect(s.daemon.talkApi).toBeUndefined();
  });
});

/** A WebSocket the test plays the server of. */
type TestSocket = Omit<VoiceSocket, 'readyState'> & {
  readyState: number;
  url: string;
  sent: (string | Uint8Array)[];
  open(): void;
  server(data: unknown): void;
};
function testSockets(): { factory: VoiceSocketFactory; opened: TestSocket[] } {
  const opened: TestSocket[] = [];
  const factory: VoiceSocketFactory = (url) => {
    const on = new Map<string, ((e: unknown) => void)[]>();
    const emit = (t: string, e: unknown): void => {
      for (const f of on.get(t) ?? []) f(e);
    };
    const sock: TestSocket = {
      url,
      sent: [],
      readyState: 0,
      binaryType: 'arraybuffer',
      send(d) {
        sock.sent.push(d);
      },
      close() {
        if (sock.readyState === 3) return;
        sock.readyState = 3;
        emit('close', { code: 1000, reason: '' });
      },
      addEventListener(t: string, f: (e: never) => void) {
        on.set(t, [...(on.get(t) ?? []), f as (e: unknown) => void]);
      },
      open() {
        sock.readyState = 1;
        emit('open', undefined);
      },
      server(data) {
        emit('message', { data });
      },
    };
    opened.push(sock);
    return sock;
  };
  return { factory, opened };
}

describe('voice lanes end to end', () => {
  it('a finished spoken turn becomes a speech percept, the reply streams to the voice vendor clause by clause, and what was said is stored and costed', async () => {
    const sockets = testSockets();
    const played: number[][] = [];
    const player: AudioPlayer = async (_lane, audio) => {
      for await (const c of audio) played.push([...c]);
    };
    const s = setup({ voiceStream: { socket: sockets.factory, player }, logs: true });
    s.fake.enqueueFor('fake/chat', '[mood: happy]\nI hear you. Loud and clear.');
    await s.daemon.start();
    expect(s.daemon.voice.providers).toMatchObject({ stt: 'deepgram', tts: 'dashscope' });
    const listener = s.daemon.voice.listener;
    if (!listener) throw new Error('listening off');
    const lane = 'discord:voice:1000000000000000500:1000000000000000501';
    const ears = listener.listen({
      lane,
      speaker: { personId: OWNER, name: 'Morgan' },
      format: { encoding: 'pcm_s16le', sampleRate: 16_000, channels: 1 },
      visibility: privateTo(OWNER),
    });
    const dg = sockets.opened[0];
    if (!dg) throw new Error('no listening socket');
    expect(dg.url).toContain('wss://api.deepgram.com/v2/listen?model=flux-general-en');
    dg.open();
    ears.push(new Uint8Array(32_000));
    dg.server(
      JSON.stringify({
        type: 'TurnInfo',
        event: 'EndOfTurn',
        transcript: 'Yuki, can you hear me?',
        audio_window_start: 0,
        audio_window_end: 1,
      }),
    );
    await s.settle(10);
    // The mouth: a DashScope task with her voice, the reply's clauses as they come.
    const ds = sockets.opened.find((x) => x.url.includes('dashscope'));
    if (!ds) throw new Error('no speech socket');
    ds.open();
    const json = (): {
      header: { action: string; task_id: string };
      payload: { input?: { text?: string } };
    }[] =>
      ds.sent
        .filter((x): x is string => typeof x === 'string')
        .map(
          (x) =>
            JSON.parse(x) as {
              header: { action: string; task_id: string };
              payload: { input?: { text?: string } };
            },
        );
    const run = json()[0];
    expect(run?.header.action).toBe('run-task');
    ds.server(JSON.stringify({ header: { event: 'task-started', task_id: run?.header.task_id } }));
    await s.settle();
    const spoken = json()
      .filter((m) => m.header.action === 'continue-task')
      .map((m) => m.payload.input?.text);
    expect(spoken.join('').trim()).toBe('I hear you. Loud and clear.');
    expect(json().at(-1)?.header.action).toBe('finish-task');
    // Her first audio comes 300 ms after the text went to the vendor.
    s.clock.advance(300);
    ds.server(new Uint8Array([7, 7]).buffer);
    ds.server(
      JSON.stringify({
        header: { event: 'task-finished', task_id: run?.header.task_id },
        payload: { usage: { characters: 27, input_tokens: 9, output_tokens: 300 } },
      }),
    );
    await s.settle();
    expect(played).toEqual([[7, 7]]);
    const stored = s.daemon.db
      .prepare<[string], { role: string; text: string }>(
        'SELECT role, text FROM messages WHERE channel = ? ORDER BY rowid',
      )
      .all(lane);
    expect(stored.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Yuki, can you hear me?'],
      ['yuki', 'I hear you. Loud and clear.'],
    ]);
    const rows = s.daemon.db
      .prepare<[], { role: string; model: string }>(
        "SELECT role, model FROM llm_calls WHERE role IN ('tts', 'stt') ORDER BY rowid",
      )
      .all();
    expect(rows).toEqual([
      { role: 'stt', model: 'deepgram/flux-general-en' },
      { role: 'tts', model: 'dashscope/qwen-audio-3.1-tts-flash' },
    ]);
    // One timing line for the spoken reply, in ms after the end of the speech.
    const timing = s.logLines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.msg === 'voice reply timing');
    expect(timing).toHaveLength(1);
    const t = timing[0] ?? {};
    expect(t).toMatchObject({
      run_id: s.lastRunId(),
      lane,
      source: 'discord_voice',
      delivered: true,
      interrupted: false,
      received_ms: expect.any(Number),
      context_ms: expect.any(Number),
      first_token_ms: expect.any(Number),
      first_clause_ms: expect.any(Number),
      first_audio_ms: expect.any(Number),
      finished_ms: expect.any(Number),
    });
    const n = (k: string): number => (typeof t[k] === 'number' ? t[k] : Number.NaN);
    expect(n('received_ms')).toBeLessThanOrEqual(n('context_ms'));
    expect(n('context_ms')).toBeLessThanOrEqual(n('first_token_ms'));
    expect(n('first_token_ms')).toBeLessThanOrEqual(n('first_clause_ms'));
    expect(n('first_audio_ms') - n('first_clause_ms')).toBeGreaterThanOrEqual(300);
    expect(n('finished_ms')).toBeGreaterThanOrEqual(n('first_audio_ms'));
    await s.daemon.stop();
  });
});

describe('observability API end to end', () => {
  it('a Discord reply is findable by its message id, with turn, run, trace, logs and activity log link', async () => {
    const s = setup({ api: true });
    await s.daemon.start();
    const addr = s.daemon.apiAddress;
    expect(addr?.host).toBe('127.0.0.1');
    const get = async (path: string) => {
      const res = await fetch(`http://127.0.0.1:${String(addr?.port)}${path}`, {
        headers: { authorization: `Bearer ${API_TOKEN}` },
      });
      expect(res.status, path).toBe(200);
      return (await res.json()) as Record<string, unknown> & { items: Record<string, unknown>[] };
    };
    s.fake.enqueueFor('fake/chat', '[mood: happy]\nszia!');
    const question = s.discord.dm('szia yuki, mi újság?');
    s.discord.emit(question);
    await s.settle(4000);
    const sent = s.discord.sent[0]?.id ?? '';

    const { runId } = await get(`/api/v1/messages/${sent}/run`);
    expect(runId).toBe(s.lastRunId());
    expect((await get(`/api/v1/messages/${question.id}/run`)).runId).toBe(runId);

    const turns = await get('/api/v1/turns?channel=DM%20with%20Morgan&q=mi%20%C3%BAjs%C3%A1g');
    expect(turns.items).toEqual([
      expect.objectContaining({
        runId,
        outcome: 'replied',
        person: OWNER,
        question: 'szia yuki, mi újság?',
        reply: 'szia!',
        replyPlatformMessageId: sent,
        hasTrace: true,
        laneName: 'discord DM with Morgan',
      }),
    ]);
    const run = await get(`/api/v1/runs/${String(runId)}`);
    expect(run.links).toEqual({
      trace: `/api/v1/runs/${String(runId)}/trace`,
      logs: `/api/v1/logs?run_id=${String(runId)}`,
      activity_log: `/api/v1/activity-log?run_id=${String(runId)}`,
    });
    expect((await get(`/api/v1/runs/${String(runId)}/trace`)).delivery).toMatchObject({
      status: 'delivered',
    });

    const logs = await get(`/api/v1/logs?run_id=${String(runId)}`);
    expect(logs.items.map((l) => l.msg)).toEqual(
      expect.arrayContaining(['agent run finished', 'reply delivered']),
    );
    expect(logs.items.find((l) => l.msg === 'reply delivered')).toMatchObject({ module: 'runner' });

    const activityLog = await get(`/api/v1/activity-log?run_id=${String(runId)}`);
    expect(activityLog.items).toEqual([
      expect.objectContaining({
        category: 'result',
        type: 'reply_sent',
        link: `https://viewer.example.ts.net/runs/${String(runId)}`,
      }),
    ]);
    expect(String(activityLog.items[0]?.text)).toContain(`run ${String(runId)}`);
    expect(String(activityLog.items[0]?.text)).not.toContain('szia');

    const status = await get('/api/v1/status');
    expect(status).toMatchObject({
      contractVersion: '2.45.0',
      logStore: true,
      traces: true,
      persona: { name: 'Yuki', epoch: null },
      now: { running: [], research: null },
    });
    expect((status.now as { lanes: unknown[] }).lanes.length).toBeGreaterThan(0);
    expect(s.logLines.some((l) => l.includes('"api access"'))).toBe(true);
    await s.daemon.stop();
  });

  it('notices become activity log entries without free text', async () => {
    const s = setup();
    await s.daemon.start();
    s.fake.respond((_r, model) =>
      model.startsWith('fake/chat')
        ? { code: 'bad_request', message: 'secret plan greenbanana42', retryable: false }
        : undefined,
    );
    s.discord.emit(s.discord.dm('hello?'));
    await s.settle(4000);
    const rows = s.daemon.db
      .prepare<[], { type: string; text: string }>('SELECT type, text FROM activity_log_entries')
      .all();
    expect(rows.map((r) => r.type)).toContain('run_failed');
    expect(JSON.stringify(rows)).not.toContain('greenbanana42');
    await s.daemon.stop();
  });
});

describe('context window safety', () => {
  const op = { kind: 'operator' } as const;
  const longHistory = async (s: ReturnType<typeof setup>) => {
    // Earlier conversation, long enough to need trimming in a 32k window; one turn each,
    // within one open segment (under 80 messages, no 10-minute silence).
    for (let i = 0; i < 30; i++) {
      s.fake.enqueueFor('fake/chat', `answer ${String(i)} ${'bla '.repeat(400)}`);
      s.discord.emit(s.discord.dm(`question ${String(i)} ${'blah '.repeat(700)}`));
      await s.settle(4000);
    }
  };

  it('a 32k-context chat model gets a clamped context and capped output', async () => {
    const s = setup({
      legacyContext: true,
      capabilities: {
        'fake/chat': { images: true, max_context_tokens: 32_768, max_output_tokens: 4096 },
      },
    });
    await s.daemon.start();
    await longHistory(s);
    s.fake.enqueueFor('fake/chat', 'ok');
    s.discord.emit(s.discord.dm('and now?'));
    await s.settle(4000);
    const t = s.traces.read(s.lastRunId(), op);
    expect(t?.context?.limitTokens).toBe(25_395);
    expect(t?.context?.totalTokens).toBeLessThanOrEqual(25_395);
    expect(t?.context?.layers.find((l) => l.layer === 'history')?.dropped).toBeGreaterThan(0);
    expect(t?.llm[0]?.contextLimit).toBe(25_395);
    expect(s.chatRequests().at(-1)?.request.maxTokens).toBe(4096);
    await s.daemon.stop();
  });

  it('a fallback to a smaller model rebuilds the context for it', async () => {
    const s = setup({
      capabilities: {
        'fake/chat': { images: true, max_context_tokens: 200_000 },
        'fake/chat-fallback': {
          images: false,
          max_context_tokens: 16_384,
          max_output_tokens: 2048,
        },
      },
    });
    await s.daemon.start();
    await longHistory(s);
    s.fake.enqueueFor('fake/chat', { code: 'bad_request', message: 'nope', retryable: false });
    s.fake.enqueueFor('fake/chat-fallback', 'from the small model');
    s.discord.emit(s.discord.dm('and now?'));
    await s.settle(4000);
    expect(s.discord.sent.at(-1)?.content).toBe('from the small model');
    const t = s.traces.read(s.lastRunId(), op);
    const x = t?.llm[0];
    expect(x?.adjustments).toEqual([
      { model: 'fake/chat-fallback', reason: 'model_limit', limitTokens: 12_697 },
    ]);
    const small = s.fake.requests.filter((r) => r.model === 'fake/chat-fallback').at(-1);
    const big = s.fake.requests.filter((r) => r.model === 'fake/chat').at(-1);
    const size = (m: unknown) => JSON.stringify(m).length;
    expect(size(small?.request.messages)).toBeLessThan(size(big?.request.messages));
    expect(x?.request).toEqual(JSON.parse(JSON.stringify(small?.request.messages)));
    await s.daemon.stop();
  });

  it('a too-long rejection is retried once with 30% less, traced and in the activity log', async () => {
    const s = setup({ legacyContext: true });
    await s.daemon.start();
    s.fake.enqueueFor(
      'fake/chat',
      { code: 'context_too_long', message: 'maximum context length exceeded', retryable: false },
      'fits now',
    );
    s.discord.emit(s.discord.dm('hello'));
    await s.settle(4000);
    expect(s.discord.sent.at(-1)?.content).toBe('fits now');
    const t = s.traces.read(s.lastRunId(), op);
    expect(t?.llm[0]?.adjustments).toEqual([
      { model: 'fake/chat', reason: 'too_long', limitTokens: 28_000 },
    ]);
    expect(s.notices).toContainEqual(
      expect.objectContaining({ type: 'context_reduced', limitTokens: 28_000 }),
    );
    const row = s.daemon.db
      .prepare<[], { category: string; text: string }>(
        "SELECT category, text FROM activity_log_entries WHERE type = 'context_reduced'",
      )
      .get();
    expect(row?.category).toBe('alert');
    expect(row?.text).toContain('limitTokens 28000');
    await s.daemon.stop();
  });
});

describe('reading X', () => {
  /** A fake X with one mention; every request is counted. */
  const fakeX = () => {
    const requests: string[] = [];
    const call = (endpoint: string, posts: number, users: number) => ({
      endpoint,
      status: 200,
      latencyMs: 1,
      posts,
      users,
    });
    const mention = {
      id: '100',
      authorId: '501',
      authorHandle: 'morgan_x',
      text: 'hello @yuki_ai',
      createdAt: '2026-12-11T12:30:00.000Z',
      conversationId: '100',
      inReplyToUserId: null,
      metrics: null,
    };
    const client: XClient = {
      userByHandle: (h) => {
        requests.push('user');
        return Promise.resolve({
          call: call('users/by/username/:username', 0, 1),
          result: ok({ id: '900', username: h }),
        });
      },
      mentions: (_id, o) => {
        requests.push('mentions');
        const posts = o.sinceId === undefined ? [mention] : [];
        return Promise.resolve({
          call: call('users/:id/mentions', posts.length, posts.length),
          result: ok({ posts, missing: [], ...(posts.length > 0 ? { newestId: '100' } : {}) }),
        });
      },
      userPosts: () =>
        Promise.resolve({
          call: call('users/:id/tweets', 0, 0),
          result: ok({ posts: [], missing: [] }),
        }),
      search: () => {
        requests.push('search');
        return Promise.resolve({
          call: call('tweets/search/recent', 0, 0),
          result: ok({ posts: [], missing: [] }),
        });
      },
      following: () =>
        Promise.resolve({
          call: call('users/:id/following', 0, 0),
          result: ok({ users: [] }),
        }),
      posts: () =>
        Promise.resolve({ call: call('tweets', 0, 0), result: ok({ posts: [], missing: [] }) }),
    };
    return { client, requests };
  };

  it('the X sense polls on its timer, records the mention in her mind and shows on the fronts page', async () => {
    const x = fakeX();
    const s = setup({ api: true, x: x.client });
    await s.daemon.start();
    await s.settle(61_000);
    expect(x.requests).toEqual(['user', 'mentions', 'search']);
    const ep = s.daemon.db
      .prepare<[], { id: string; visibility_json: string }>(
        "SELECT id, visibility_json FROM mind_nodes WHERE legacy_ref = 'percept:x:100'",
      )
      .get();
    expect(ep?.visibility_json).toBe('{"kind":"public"}');
    const addr = s.daemon.apiAddress;
    const get = async (path: string) => {
      const res = await fetch(`http://127.0.0.1:${String(addr?.port)}${path}`, {
        headers: { authorization: `Bearer ${API_TOKEN}` },
      });
      expect(res.status, path).toBe(200);
      return (await res.json()) as { items: Record<string, unknown>[] };
    };
    const fronts = await get('/api/v1/fronts');
    expect(fronts.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'x', name: '@yuki_ai', connected: true, backlog: 1 }),
      ]),
    );
    const caps = await get('/api/v1/mind/capabilities');
    expect(caps.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'reading X', status: 'available' })]),
    );
    await s.daemon.stop();
  });

  it('a spent day stops X reads even with on_exceeded: downgrade (no cheaper X to fall back to)', async () => {
    const x = fakeX();
    const s = setup({ x: x.client });
    expect(s.config.llm.budget.on_exceeded).toBe('downgrade');
    createLlmCallRepository(s.daemon.db, {
      clock: s.clock,
      ids: createIdGenerator({ clock: s.clock }),
    }).record({
      role: 'chat',
      model: 'fake/chat',
      purpose: 'reply',
      attempt: 1,
      inputTokens: 1,
      cachedTokens: 0,
      outputTokens: 1,
      costUsd: s.config.llm.budget.daily_usd + 1,
      latencyMs: 1,
      outcome: 'ok',
    });
    await s.daemon.start();
    await s.settle(61_000);
    expect(x.requests).toEqual([]);
    await s.daemon.stop();
  });

  it('the month cap reached: degraded, and the owner sees it in the attention list', async () => {
    const x = fakeX();
    const s = setup({ api: true, x: x.client, xCap: 0.01 });
    await s.daemon.start();
    await s.settle(61_000);
    const addr = s.daemon.apiAddress;
    const res = await fetch(`http://127.0.0.1:${String(addr?.port)}/api/v1/attention`, {
      headers: { authorization: `Bearer ${API_TOKEN}` },
    });
    const body = (await res.json()) as { items: { id: string; kind: string }[] };
    expect(body.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'budget:x_month', kind: 'budget' })]),
    );
    expect(s.notices.some((n) => n.type === 'x_cap_reached')).toBe(true);
    const caps = await fetch(`http://127.0.0.1:${String(addr?.port)}/api/v1/mind/capabilities`, {
      headers: { authorization: `Bearer ${API_TOKEN}` },
    });
    const capBody = (await caps.json()) as { items: { name: string; status: string }[] };
    expect(capBody.items.find((c) => c.name === 'reading X')?.status).toBe('degraded');
    await s.daemon.stop();
  });
});
