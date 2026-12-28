import { describe, expect, it } from 'vitest';
import { createFakeClock, ok, type Result, type AppError } from '@yuki/kernel';
import { PUBLIC, privateTo } from '@yuki/memory';
import type { ReplyDelta } from '@yuki/orchestrator';
import type { OutputGuard } from '@yuki/outputs';
import type { VoiceSink } from '@yuki/voice';
import type { AnyTool, ToolContext } from '@yuki/agent';
import type { DiscordVoice } from '@yuki/adapters-discord';
import { createVoiceAct } from '../src/acts.js';
import { voiceFront, voiceModule, voiceTools, type VoiceRef } from '../src/discord-voice.js';

const LANE = 'discord:voice:500000000000000001';
const OWNER = 'discord:1000000000000000001';

async function* from(...ds: ReplyDelta[]): AsyncIterable<ReplyDelta> {
  for (const d of ds) yield await Promise.resolve(d);
}

/** A sink that "speaks" every clause it gets, or stops after `cutAfter` clauses (barge-in). */
function fakeSink(cutAfter?: number): VoiceSink & { heard: string[] } {
  const heard: string[] = [];
  return {
    heard,
    async speak(stream) {
      let said = '';
      for await (const d of stream) {
        if (d.type === 'text') {
          if (cutAfter !== undefined && heard.length >= cutAfter)
            return { spokenText: said.trim(), interrupted: true };
          heard.push(d.text);
          said += d.text;
        } else if (d.type === 'control') {
          if (d.value === 'interrupt') return { spokenText: said.trim(), interrupted: true };
          break;
        }
      }
      return { spokenText: said.trim(), interrupted: false };
    },
  };
}

const canaryGuard: OutputGuard = {
  check: (text) =>
    Promise.resolve(
      text.includes('greenbanana42') ? { ok: false, matchedIds: ['m1'] } : { ok: true },
    ),
};

describe('the voice act', () => {
  it('speaks a public reply only after the guard passed each clause; nothing private is said', async () => {
    const sink = fakeSink();
    const act = createVoiceAct({
      voice: { sink, connectedLane: () => LANE },
      voiceId: 'v1',
      guard: canaryGuard,
    });
    const r = await act.send({
      lane: LANE,
      runId: 'R1',
      audience: PUBLIC,
      stream: from(
        { type: 'text', text: 'Hello there. ' },
        { type: 'text', text: 'The secret is greenbanana42. ' },
        { type: 'text', text: 'Bye.' },
        { type: 'control', value: 'end' },
      ),
    });
    expect(sink.heard).toEqual(['Hello there. ']);
    expect(r).toEqual(ok({ messageId: '', deliveredText: 'Hello there.' }));
  });

  it('a barge-in keeps only what she said; elsewhere, without a guard or with nothing said it fails', async () => {
    const act = createVoiceAct({
      voice: { sink: fakeSink(1), connectedLane: () => LANE },
      voiceId: 'v1',
      guard: undefined,
    });
    const r = await act.send({
      lane: LANE,
      runId: 'R1',
      audience: privateTo(OWNER),
      stream: from(
        { type: 'text', text: 'First. ' },
        { type: 'text', text: 'Second.' },
        { type: 'control', value: 'end' },
      ),
    });
    expect(r).toEqual(ok({ messageId: '', deliveredText: 'First.' }));
    const code = (x: Result<unknown, AppError>) => (x.ok ? 'ok' : x.error.code);
    expect(code(await act.send({ lane: LANE, runId: 'R', audience: PUBLIC, text: 'hi' }))).toBe(
      'no_guard',
    );
    expect(
      code(
        await act.send({
          lane: 'discord:voice:9',
          runId: 'R',
          audience: privateTo(OWNER),
          text: 'hi',
        }),
      ),
    ).toBe('not_connected');
    expect(
      code(await act.send({ lane: LANE, runId: 'R', audience: privateTo(OWNER), text: ' ' })),
    ).toBe('empty');
  });
});

describe('the voice tools', () => {
  const clock = createFakeClock();
  const ctx = (author?: string): ToolContext =>
    ({
      runId: 'R1',
      runKind: 'chat',
      lane: 'discord:dm:1',
      clock,
      signal: new AbortController().signal,
      ...(author !== undefined ? { turnAuthor: { id: author, name: 'x' } } : {}),
    }) as unknown as ToolContext;
  const byName = (tools: AnyTool[], n: string): AnyTool => {
    const t = tools.find((x) => x.name === n);
    if (!t) throw new Error(n);
    return t;
  };

  it('join and leave work on the owner’s turn only, through the voice front', async () => {
    const calls: string[] = [];
    const ref: VoiceRef = {
      current: {
        join: (by: Parameters<DiscordVoice['join']>[0], ch?: string) => {
          calls.push(`join ${by === 'owner' ? 'owner' : by.userId} ${ch ?? '-'}`);
          return Promise.resolve(ok({ channelId: '5', guildId: '1', name: 'lounge' }));
        },
        leave: () => {
          calls.push('leave');
          return ok({ channelId: '5' });
        },
      } as unknown as DiscordVoice,
    };
    const tools = voiceTools(ref, OWNER);
    const join = byName(tools, 'voice_join');
    const leave = byName(tools, 'voice_leave');
    const refused = await join.execute({}, ctx('discord:222222222222222222'));
    expect(refused.ok ? '' : refused.error.code).toBe('not_allowed');
    expect(await join.execute({ channel_id: '500000000000000001' }, ctx(OWNER))).toEqual(
      ok(JSON.stringify({ ok: true, joined: 'lounge' })),
    );
    expect((await leave.execute({}, ctx(OWNER))).ok).toBe(true);
    expect(calls).toEqual(['join owner 500000000000000001', 'leave']);
    expect(join.runKinds).toEqual(['chat']);
    // Without the voice front (no transcriber configured) the tools say so.
    const none = await byName(voiceTools({}, OWNER), 'voice_join').execute({}, ctx(OWNER));
    expect(none.ok ? '' : none.error.code).toBe('not_available');
    expect(voiceModule({}, OWNER).manifest.tools).toEqual(['voice_join', 'voice_leave']);
  });
});

describe('the voice front on the monitor', () => {
  it('shows the channel, the listeners, the floor and the last utterance', () => {
    expect(
      voiceFront({
        connected: true,
        channelId: '5',
        channelName: 'lounge',
        lane: LANE,
        floor: 'listening',
        listeners: ['Morgan'],
        sessions: 1,
        lastUtteranceAt: '2026-12-28T09:00:00.000Z',
      }),
    ).toEqual({
      source: 'discord_voice',
      name: 'lounge',
      connected: true,
      lastEventAt: '2026-12-28T09:00:00.000Z',
      detail: 'listening; listening to Morgan; 1 open transcriber session(s)',
    });
    expect(voiceFront({ connected: false, floor: 'idle', listeners: [], sessions: 0 })).toEqual({
      source: 'discord_voice',
      connected: false,
      detail: 'not in a voice channel',
    });
  });
});
