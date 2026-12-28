import { describe, expect, it } from 'vitest';
import { createFakeClock, ok } from '@yuki/kernel';
import { PUBLIC, privateTo } from '@yuki/memory';
import type { ActAdapter } from '@yuki/orchestrator';
import type { AnyTool, ToolContext } from '@yuki/agent';
import type { DiscordVoice } from '@yuki/adapters-discord';
import {
  onlyWhereConnected,
  voiceFront,
  voiceModule,
  voiceTools,
  type VoiceRef,
} from '../src/discord-voice.js';

const LANE = 'discord:voice:400000000000000001:500000000000000001';
const OWNER = 'discord:1000000000000000001';

describe('the voice act in the daemon', () => {
  it('speaks only in the channel the voice front is in; with no front every voice lane goes through', async () => {
    const sent: string[] = [];
    const inner: ActAdapter = {
      target: 'discord:voice',
      send: (a) => {
        sent.push(a.lane);
        return Promise.resolve(ok({ messageId: '', deliveredText: 'hi' }));
      },
    };
    const front = { connectedLane: () => LANE } as unknown as DiscordVoice;
    const act = onlyWhereConnected(inner, { current: front });
    expect(act.target).toBe('discord:voice');
    const elsewhere = await act.send({
      lane: 'discord:voice:1:9',
      runId: 'R',
      audience: privateTo(OWNER),
      text: 'hi',
    });
    expect(elsewhere.ok ? '' : elsewhere.error.code).toBe('not_connected');
    expect((await act.send({ lane: LANE, runId: 'R', audience: PUBLIC, text: 'hi' })).ok).toBe(
      true,
    );
    const free = onlyWhereConnected(inner, {});
    expect(
      (await free.send({ lane: 'discord:voice:1:9', runId: 'R', audience: PUBLIC, text: 'x' })).ok,
    ).toBe(true);
    expect(sent).toEqual([LANE, 'discord:voice:1:9']);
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
        lastHeardAt: '2026-12-28T09:00:00.000Z',
      }),
    ).toEqual({
      source: 'discord_voice',
      name: 'lounge',
      connected: true,
      lastEventAt: '2026-12-28T09:00:00.000Z',
      detail: 'listening; listening to Morgan; 1 open listening session(s)',
    });
    expect(voiceFront({ connected: false, floor: 'idle', listeners: [], sessions: 0 })).toEqual({
      source: 'discord_voice',
      connected: false,
      detail: 'not in a voice channel',
    });
  });
});
