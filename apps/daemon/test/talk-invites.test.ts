import { createFakeClock, createIdGenerator, err, ok, unwrap } from '@yuki/kernel';
import {
  createPersonRepository,
  createTalkAccessRepository,
  createTalkApplicantRepository,
  migrate,
  openDatabase,
} from '@yuki/memory';
import { DEFAULT_STAGE_PROFILE, DEFAULT_VOICE_STYLE } from '@yuki/persona';
import type { SpeechSynthesizer } from '@yuki/llm';
import { describe, expect, it } from 'vitest';
import { createTalkApi } from '../src/talk-api.js';
import type { TalkFront } from '../src/talk.js';

const MORGAN_ID = '1000000000000000011';
const TAYLOR_ID = '1000000000000000012';

function setup() {
  const clock = createFakeClock('2026-12-31T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const applicants = createTalkApplicantRepository(db, { clock });
  const front: TalkFront = {
    laneOf: (p) => `web:talk:${p}`,
    send: () => ok({ eventId: 'E1' }),
    history: () => [],
    utterance: () => ({ text: 'hello there.' }),
    subscribe: () => () => undefined,
    sink: () => {
      throw new Error('not used');
    },
    delta: () => undefined,
    retract: () => undefined,
    forget: () => undefined,
  };
  const synthesizer: SpeechSynthesizer = {
    speak: () => Promise.resolve(ok({ audio: new Uint8Array([1]), mediaType: 'audio/mpeg' })),
  };
  const api = createTalkApi({
    talk: front,
    discordLogin: [],
    discordWhoAmI: (token) =>
      Promise.resolve(
        token === 'access-of-morgan'
          ? ok({ id: MORGAN_ID, name: 'Morgan', email: 'morgan@example.com' })
          : token === 'access-of-taylor'
            ? ok({ id: TAYLOR_ID, name: 'Taylor', email: null })
            : err({ code: 'unauthorized' as const, message: 'no' }),
      ),
    access: createTalkAccessRepository(db, { clock, ids: createIdGenerator({ clock }) }),
    applicants,
    personData: {} as never,
    freeMessagesPerDay: 20,
    timezone: 'Europe/Budapest',
    persons: createPersonRepository(db, { clock }),
    clock,
    historyLimit: 50,
    stageProfile: () => ({ ...DEFAULT_STAGE_PROFILE, source: 'default' }),
    speech: { synthesizer, maxPartChars: 300, style: () => DEFAULT_VOICE_STYLE },
  });
  return { api, applicants };
}

describe('invitations and her voice on the talk page', () => {
  it('an invited account logs in without waiting, once it confirms being 18 or older', async () => {
    const s = setup();
    unwrap(s.applicants.invite({ personId: `discord:${MORGAN_ID}`, name: 'Mo', voice: false }));
    expect(await s.api.loginDiscord('access-of-morgan')).toMatchObject({
      ok: false,
      error: { code: 'adult_required' },
    });
    // Still invited: the refusal did not use the invitation up.
    expect(s.applicants.invitation(`discord:${MORGAN_ID}`)).toBeDefined();
    const r = await s.api.loginDiscord('access-of-morgan', { adultConfirmed: true });
    if (!r.ok) throw new Error(r.error.code);
    expect(s.applicants.invitation(`discord:${MORGAN_ID}`)).toBeUndefined();
    expect(s.applicants.get(`discord:${MORGAN_ID}`)).toMatchObject({
      status: 'approved',
      discordName: 'Morgan',
      voice: false,
    });
    // Someone not invited still only files a request.
    expect(await s.api.loginDiscord('access-of-taylor', { adultConfirmed: true })).toMatchObject({
      ok: false,
      error: { code: 'pending' },
    });
  });

  it('her voice goes only to an approved request the owner gave it to', async () => {
    const s = setup();
    unwrap(s.applicants.invite({ personId: `discord:${MORGAN_ID}`, name: null, voice: true }));
    const r = await s.api.loginDiscord('access-of-morgan', { adultConfirmed: true });
    if (!r.ok) throw new Error(r.error.code);
    const session = s.api.session(r.value.session);
    if (!session) throw new Error('no session');
    expect(s.api.voice(session).tts).toBe(true);
    expect((await s.api.speech(session, 'R1', 0)).ok).toBe(true);
    unwrap(s.applicants.setVoice(`discord:${MORGAN_ID}`, false));
    expect(s.api.voice(session).tts).toBe(false);
    expect(await s.api.speech(session, 'R1', 0)).toMatchObject({
      ok: false,
      error: { code: 'off' },
    });
    // Taken back to waiting: no voice, and the session no longer lets them in.
    unwrap(s.applicants.undo(`discord:${MORGAN_ID}`));
    expect(s.api.session(r.value.session)).toBeUndefined();
  });
});
