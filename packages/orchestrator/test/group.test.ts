import { describe, expect, it } from 'vitest';
import {
  favoured,
  gate,
  isRoomQuestion,
  lullDue,
  namesHer,
  newRoom,
  noteMessage,
  noteTurn,
  triggerOf,
  withoutDmInvites,
  type RoomConfig,
} from '../src/index.js';
import { OWNER, TAYLOR, VOICE_LANE, world } from './harness.js';

const CFG: RoomConfig = {
  mode: 'group',
  aliases: ['yu'],
  active_window_minutes: 15,
  min_gap_seconds: 45,
  max_turns_per_10min: 4,
  lull_after_seconds: 120,
  fairness_last_turns: 3,
};
const T0 = Date.parse('2026-12-11T09:00:00Z');

describe('the room (pure rules)', () => {
  it('questions to the room, her names as words, and DM invitations removed', () => {
    expect(isRoomQuestion('anyone seen the new trailer?', false)).toBe(true);
    expect(isRoomQuestion('anyone seen the new trailer?', true)).toBe(false);
    expect(namesHer('hey Yuki what do you think', ['Yuki'])).toBe(true);
    expect(namesHer('yukimochi is great', ['Yuki'])).toBe(false);
    expect(
      withoutDmInvites('Love that idea! DM me and I will tell you more. Anyway, good night.'),
    ).toBe('Love that idea! Anyway, good night.');
  });

  it('gates: the minimum gap and the turns per 10 minutes', () => {
    const r = newRoom();
    expect(gate(r, T0, CFG)).toBe('ok');
    noteTurn(r, T0, []);
    expect(gate(r, T0 + 10_000, CFG)).toBe('min_gap');
    for (let i = 1; i < 4; i++) noteTurn(r, T0 + i * 60_000, []);
    expect(gate(r, T0 + 5 * 60_000, CFG)).toBe('max_turns');
    // Called by name she answers: the cap holds back only her own joining in (the gap still holds).
    expect(gate(r, T0 + 5 * 60_000, CFG, { mention: true })).toBe('ok');
    expect(gate(r, T0 + 3 * 60_000 + 10_000, CFG, { mention: true })).toBe('min_gap');
    expect(gate(r, T0 + 11 * 60_000, CFG)).toBe('ok');
  });

  it('fairness: after K turns to one person while others write, that person’s chatter starts nothing', () => {
    const r = newRoom();
    noteMessage(
      r,
      { person: TAYLOR.id, name: 'Taylor', ms: T0, text: 'hi', toSomeone: false },
      CFG,
    );
    noteMessage(
      r,
      { person: OWNER.id, name: 'Morgan', ms: T0 + 1000, text: 'yo', toSomeone: false },
      CFG,
    );
    for (let i = 0; i < 3; i++) noteTurn(r, T0 + i * 1000, [TAYLOR.id]);
    expect(favoured(r, T0 + 5000, CFG)).toBe(TAYLOR.id);
    const chatter = triggerOf(
      r,
      [{ person: TAYLOR.id, text: 'lol same', addressed: false, toSomeone: false }],
      ['Yuki'],
      T0 + 5000,
      CFG,
    );
    expect(chatter).toEqual({ trigger: undefined, fairness: TAYLOR.id });
    const mention = triggerOf(
      r,
      [{ person: TAYLOR.id, text: 'yu, thoughts?', addressed: false, toSomeone: false }],
      ['Yuki', 'yu'],
      T0 + 5000,
      CFG,
    );
    expect(mention.trigger).toBe('mention');
  });

  it('a lull is due once for a busy room gone quiet', () => {
    const r = newRoom();
    for (let i = 0; i < 6; i++)
      noteMessage(
        r,
        {
          person: i % 2 ? TAYLOR.id : OWNER.id,
          name: 'x',
          ms: T0 + i * 1000,
          text: 'x',
          toSomeone: false,
        },
        CFG,
      );
    expect(lullDue(r, T0 + 60_000, CFG)).toBe(false);
    expect(lullDue(r, T0 + 130_000, CFG)).toBe(true);
    r.lullAfterMs = T0 + 5000;
    expect(lullDue(r, T0 + 200_000, CFG)).toBe(false);
  });
});

describe('group channels in the orchestrator', () => {
  it('messages of several people become one room turn; chatter without a trigger is context only', async () => {
    const w = world({ group: {} });
    await w.say(TAYLOR, 'the new album is out', false);
    await w.say(OWNER, 'finally!!', false);
    await w.advance(4100);
    expect(w.started).toHaveLength(1);
    const t = w.started[0]?.turn;
    expect(t?.text).toBe('Taylor: the new album is out\nMorgan: finally!!');
    expect(t?.room).toMatchObject({ trigger: 'topic' });
    expect(t?.respond).toBe(true);
  });

  it('a room turn of several people has no single author; one person asking has', async () => {
    const w = world({ group: {} });
    await w.say(TAYLOR, 'the new album is out', false);
    await w.say(OWNER, 'yuki, forget what I said about it', false);
    await w.advance(4100);
    expect(w.started[0]?.turn.room?.mixed).toBe(true);
    await w.finishAll();
    await w.advance(60_000);
    await w.say(OWNER, 'yuki what do you think?', false);
    await w.advance(4100);
    expect(w.started[1]?.turn.room?.trigger).toBe('mention');
    expect(w.started[1]?.turn.room?.mixed).toBeUndefined();
  });

  it('her name starts a mention turn; a second trigger inside the gap is kept as context only', async () => {
    const w = world({ group: {} });
    await w.say(TAYLOR, 'yuki what do you think?', false);
    await w.advance(4100);
    expect(w.started[0]?.turn.room?.trigger).toBe('mention');
    await w.finishAll();
    await w.say(OWNER, 'anyone up for a movie tonight?', false);
    await w.advance(4100);
    const second = w.started[1]?.turn;
    expect(second?.room?.trigger).toBe('question');
    expect(second?.respond).toBe(false);
    expect(w.notices).toContainEqual({
      type: 'room_decision',
      lane: expect.any(String),
      trigger: 'question',
      gate: 'min_gap',
    });
  });
});

describe('a group room after a restart', () => {
  it('is rebuilt from stored messages: who was here, and her last turn still gates', async () => {
    const asked: number[] = [];
    const w = world({
      group: {},
      roomHistory: (_lane, sinceMs) => {
        asked.push(sinceMs);
        return [
          { role: 'user', personId: TAYLOR.id, ms: T0 - 5 * 60_000, text: 'brb, pizza' },
          { role: 'yuki', personId: null, ms: T0 - 20_000, text: 'enjoy the pizza!' },
        ];
      },
    });
    await w.say(OWNER, 'anyone up for a movie tonight?', false);
    await w.advance(4100);
    const t = w.started[0]?.turn;
    expect(t?.room?.trigger).toBe('question');
    expect(t?.respond).toBe(false);
    expect(t?.room?.participants.map((p) => p.id).sort()).toEqual([OWNER.id, TAYLOR.id].sort());
    expect(w.notices).toContainEqual({
      type: 'room_decision',
      lane: expect.any(String),
      trigger: 'question',
      gate: 'min_gap',
    });
    // Read once per room, over the window it keeps.
    expect(asked).toEqual([T0 - 15 * 60_000]);
  });

  it('starts empty when the stored messages cannot be read', async () => {
    const w = world({
      group: {},
      roomHistory: () => {
        throw new Error('db locked');
      },
    });
    await w.say(OWNER, 'anyone up for a movie tonight?', false);
    await w.advance(4100);
    expect(w.started[0]?.turn.respond).toBe(true);
  });
});

describe('channel proactivity', () => {
  it('a silent channel gets one message within the rules; the gap and the daily cap hold', async () => {
    const w = world({ proactive: { after_silence_minutes: 60, min_gap_minutes: 180 } });
    expect(w.orchestrator.checkChannels(() => 0)).toBe('silence 555');
    await w.advance(0);
    expect(w.started.at(-1)?.turn.room).toMatchObject({ trigger: 'silence' });
    await w.finishAll();
    // Inside the minimum gap: rejected and logged.
    await w.advance(61 * 60_000);
    expect(w.orchestrator.checkChannels(() => 0)).toBe('nothing');
    expect(w.notices).toContainEqual(
      expect.objectContaining({ type: 'channel_initiative', outcome: 'rejected' }),
    );
  });

  it('a conversation going on, quiet hours or a channel that does not allow it get nothing', async () => {
    const w = world({ proactive: { after_silence_minutes: 60 } });
    await w.say(TAYLOR, 'hello all', false);
    await w.advance(5 * 60_000);
    expect(w.orchestrator.checkChannels(() => 0)).toBe('nothing');
    const off = world({ proactive: { enabled: false } });
    expect(off.orchestrator.checkChannels(() => 0)).toBe('nothing');
    const night = world({ start: '2026-12-11T01:00:00.000Z', proactive: {} });
    expect(night.orchestrator.checkChannels(() => 0)).toBe('nothing');
    expect(night.notices).toContainEqual(expect.objectContaining({ rule: 'quiet_hours' }));
  });
});

describe('a voice channel', () => {
  it('in addressed mode every utterance is its own turn, one at a time in the lane', async () => {
    const w = world({ voice: {} });
    await w.speak(OWNER, 'hey there', true);
    await w.advance(10);
    await w.speak(TAYLOR, 'hi everyone', true);
    await w.advance(10);
    // The lane answers one person at a time: the second waits for the first.
    expect(w.started).toHaveLength(1);
    expect(w.started[0]?.turn.lane).toBe(VOICE_LANE);
    await w.finishAll();
    await w.advance(10);
    expect(w.started).toHaveLength(2);
    expect(w.started[1]?.turn.person?.id).toBe(TAYLOR.id);
  });

  it('in group mode with nobody else in the room, whoever talks is talking to her', async () => {
    const w = world({ voice: { mode: 'group' } });
    await w.speak(OWNER, 'leave the channel', false);
    await w.advance(10);
    expect(w.started[0]?.turn.room?.trigger).toBe('mention');
  });

  it('in group mode it is a room: her name starts a turn, chatter is a topic for the room check', async () => {
    const w = world({ voice: { mode: 'group' } });
    await w.speak(OWNER, 'hey all', false);
    await w.advance(10);
    await w.finishAll();
    await w.advance(60_000);
    w.started.length = 0;
    await w.speak(TAYLOR, 'did you see the match', false);
    await w.advance(10);
    expect(w.started[0]?.turn.room?.trigger).toBe('topic');
    // A voice room speaks its replies as they are written, like an addressed voice turn.
    expect(w.started[0]?.turn.policy?.stream).toBe(true);
    await w.finishAll();
    await w.advance(60_000);
    await w.speak(OWNER, 'yuki what do you think', false);
    await w.advance(10);
    expect(w.started[1]?.turn.room?.trigger).toBe('mention');
    expect(w.started[1]?.turn.policy?.stream).toBe(true);
  });

  it('with a gathering window, several speakers become one room turn and speaking holds it open', async () => {
    const w = world({
      voice: { mode: 'group' },
      sources: { voice: { aggregation_window_ms: 1500 } },
    });
    await w.speak(TAYLOR, 'the new album is out', false);
    await w.advance(1000);
    // Morgan is still talking: the room waits for them (a short hold, refreshed while they speak).
    w.orchestrator.typing(VOICE_LANE, OWNER.id, 1000);
    await w.advance(900);
    expect(w.started).toHaveLength(0);
    await w.speak(OWNER, 'finally', false);
    await w.advance(1600);
    expect(w.started).toHaveLength(1);
    expect(w.started[0]?.turn.text).toBe('Taylor: the new album is out\nMorgan: finally');
  });
});
