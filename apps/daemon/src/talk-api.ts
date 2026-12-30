import { err, ok, startOfLocalDay, type Clock, type Result } from '@yuki/kernel';
import {
  hashTalkSecret,
  newTalkSecret,
  type PersonRepository,
  type TalkAccessRepository,
  type TalkApplicantRepository,
} from '@yuki/memory';
import { speechParts, type SpeechSynthesizer, type SpeechTranscriber } from '@yuki/llm';
import { voiceInstructions, type VoiceStyle } from '@yuki/persona';
import type {
  StageProfileContract,
  TalkApi,
  TalkMessage,
  TalkStreamEvent,
} from '@yuki/observability';
import type { TalkFront } from './talk.js';

/** Spoken pieces kept, so a replay or a second tab does not pay again. */
const SPEECH_CACHE = 64;
/** Rough upper bound of compressed audio per second (opus/webm at a generous bitrate). */
const AUDIO_BYTES_PER_SECOND = 48_000;

/** Refused Discord logins allowed in {@link REFUSED_WINDOW_MS} before logging in pauses. */
const MAX_REFUSED_LOGINS = 20;
const REFUSED_WINDOW_MS = 10 * 60_000;
/** New requests to talk allowed in {@link REFUSED_WINDOW_MS} before filing pauses. */
const MAX_NEW_REQUESTS = 30;

/** Who a Discord OAuth access token belongs to (id and display name), asked of Discord itself. */
export type DiscordWhoAmI = (
  accessToken: string,
) => Promise<
  Result<
    { id: string; name: string; email: string | null },
    { code: 'unauthorized' | 'unavailable'; message: string }
  >
>;

/** Dependencies of {@link createTalkApi}. */
export type TalkApiDeps = {
  /** Discord ids that may log in to the talk page (`talk.discord_login`). */
  discordLogin: readonly string[];
  /** Asks Discord who an access token belongs to. */
  discordWhoAmI: DiscordWhoAmI;
  talk: TalkFront;
  access: TalkAccessRepository;
  /** Requests to talk from accounts not on the list, and the owner's decisions. */
  applicants: TalkApplicantRepository;
  /** Messages a day an approved account may send (`talk.free_messages_per_day`). */
  freeMessagesPerDay: number;
  /** The owner's time zone: the daily limit counts a local day. */
  timezone: string;
  persons: Pick<PersonRepository, 'ensure'>;
  clock: Clock;
  historyLimit: number;
  stageProfile: () => StageProfileContract;
  /** Her voice (`voice.tts`); absent: replies are not spoken. */
  speech?: {
    synthesizer: SpeechSynthesizer;
    maxPartChars: number;
    /** Her speaking style (`speech.yaml` over the built-in mood tones), read for each piece. */
    style: () => VoiceStyle;
  };
  /** Transcription (`voice.stt`); absent: recordings are refused. */
  transcription?: { transcriber: SpeechTranscriber; maxSeconds: number; perMinute: number };
};

/**
 * The talk page as the API serves it: a Discord account the config names logs in, as the person
 * that account is, and so does one whose request to talk the owner approved (with a daily
 * message limit and without her voice). Anyone else who confirms being 18 or older files a
 * request. A session decides who talks. The talk app never names a person itself; it only
 * carries the Discord access token once and then the session token it was given.
 */
export function createTalkApi(deps: TalkApiDeps): TalkApi {
  /** Times of refused Discord logins; past the limit every login waits. */
  let refused: number[] = [];
  /** Times of new requests to talk; past the limit filing waits. */
  let requests: number[] = [];
  /** The accounts on the owner's list: always in, no daily limit, with her voice. */
  const listed = new Set(deps.discordLogin.map((id) => `discord:${id}`));
  const approved = (personId: string): boolean =>
    deps.applicants.get(personId)?.status === 'approved';
  const allowed = {
    has: (personId: string): boolean => listed.has(personId) || approved(personId),
  };
  /** Her voice is for the accounts on the list (an approved request talks in text). */
  const voiceOf = (personId: string): boolean => listed.has(personId);
  const noVoice = err({
    code: 'off' as const,
    message: 'her voice is not part of talking here yet',
  });
  const notAllowed = err({
    code: 'not_allowed' as const,
    message: 'this Discord account cannot talk here',
  });

  const speech = deps.speech;
  const transcription = deps.transcription;
  /** Spoken pieces by `lane id part`, oldest first; a pending one is shared. */
  const spoken = new Map<string, Promise<Awaited<ReturnType<SpeechSynthesizer['speak']>>>>();
  /** Recording times of the last minute, by session. */
  const recordings = new Map<string, number[]>();
  /** Her replies carry how many spoken pieces they have, when speech is on. */
  const withSpeech = (m: TalkMessage): TalkMessage =>
    speech && m.role === 'yuki'
      ? { ...m, speech: { parts: speechParts(m.text, speech.maxPartChars).length } }
      : m;

  return {
    async loginDiscord(accessToken, opts = {}) {
      const now = deps.clock.nowMs();
      refused = refused.filter((t) => now - t < REFUSED_WINDOW_MS);
      if (refused.length >= MAX_REFUSED_LOGINS)
        return err({ code: 'rate_limited', message: 'too many refused logins; try again later' });
      const who = await deps.discordWhoAmI(accessToken);
      if (!who.ok) {
        if (who.error.code === 'unavailable')
          return err({ code: 'unavailable', message: 'Discord did not answer; try again' });
        refused.push(now);
        return notAllowed;
      }
      // Only a Discord id the config names. The person is the one that Discord account is,
      // known from Discord or new, the same way as when someone first writes to her there;
      // the name comes from Discord and is that user's own text.
      const personId = `discord:${who.value.id}`;
      if (!allowed.has(personId)) {
        const known = deps.applicants.get(personId);
        // Turned down or blocked: the same answer as for anyone not let in.
        if (known !== undefined && known.status !== 'pending') {
          refused.push(deps.clock.nowMs());
          return notAllowed;
        }
        if (known === undefined) {
          if (opts.adultConfirmed !== true)
            return err({
              code: 'adult_required' as const,
              message: 'confirm that you are 18 or older to ask to talk with her',
            });
          requests = requests.filter((t) => now - t < REFUSED_WINDOW_MS);
          if (requests.length >= MAX_NEW_REQUESTS)
            return err({
              code: 'rate_limited' as const,
              message: 'too many new requests; try again later',
            });
          requests.push(now);
        }
        const filed = deps.applicants.apply({
          personId,
          discordName: who.value.name,
          email: who.value.email,
          adultConfirmed: opts.adultConfirmed === true,
        });
        if (!filed.ok) {
          refused.push(deps.clock.nowMs());
          return notAllowed;
        }
        return err({
          code: 'pending' as const,
          message: 'your request to talk with her waits for the owner',
        });
      }
      const person = deps.persons.ensure(personId, who.value.name);
      const token = newTalkSecret();
      const s = deps.access.openSession({
        tokenHash: hashTalkSecret(token),
        personId,
        personName: person.displayName,
      });
      return ok({ session: token, sessionId: s.id, personName: s.personName });
    },
    session(token) {
      const s = deps.access.session(hashTalkSecret(token));
      // A session lasts only while the config still lets that Discord account in.
      if (s === undefined || !allowed.has(s.personId)) return undefined;
      return { sessionId: s.id, personId: s.personId, personName: s.personName };
    },
    send(session, text, images) {
      // An approved request talks within a daily limit; the accounts on the list have none.
      if (!listed.has(session.personId)) {
        const dayStart = startOfLocalDay(deps.clock.now(), deps.timezone).getTime();
        const today = deps.talk
          // Her replies are in the history too: read enough to see every message of the day.
          .history(session.personId, Math.max(200, deps.freeMessagesPerDay * 6))
          .filter((m) => m.role === 'person' && Date.parse(m.time) >= dayStart).length;
        if (today >= deps.freeMessagesPerDay)
          return err({
            code: 'daily_limit',
            message: `${String(deps.freeMessagesPerDay)} messages a day; more tomorrow`,
          });
      }
      return deps.talk.send(
        { personId: session.personId, name: session.personName, sessionId: session.sessionId },
        text,
        images,
      );
    },
    history: (personId) => deps.talk.history(personId, deps.historyLimit).map(withSpeech),
    subscribe: (personId, listener) =>
      deps.talk.subscribe(personId, (e: TalkStreamEvent) => {
        listener(e.type === 'message' ? { ...e, message: withSpeech(e.message) } : e);
      }),
    stageProfile: deps.stageProfile,
    voice: (session) => {
      const on = session === undefined || voiceOf(session.personId);
      return {
        tts: on && speech !== undefined,
        stt: on && transcription !== undefined,
        sttMaxSeconds: on ? (transcription?.maxSeconds ?? 0) : 0,
      };
    },
    async speech(session, id, part) {
      if (!speech) return err({ code: 'off', message: 'speech is off (voice.tts.enabled)' });
      if (!voiceOf(session.personId)) return noVoice;
      // Only her own reply on this person's page: the text never comes from the request.
      const reply = deps.talk.utterance(session.personId, id);
      if (reply === undefined) return err({ code: 'not_found', message: 'no such reply here' });
      const piece = speechParts(reply.text, speech.maxPartChars)[part];
      if (piece === undefined) return err({ code: 'not_found', message: 'no such part' });
      const key = `${deps.talk.laneOf(session.personId)} ${id} ${String(part)}`;
      let pending = spoken.get(key);
      if (pending === undefined) {
        // Said the way her reply felt: the mood's tone over her base style.
        pending = speech.synthesizer.speak(piece, 'talk_speech', {
          instructions: voiceInstructions(speech.style(), reply.mood),
        });
        spoken.set(key, pending);
        while (spoken.size > SPEECH_CACHE) {
          const first = spoken.keys().next();
          if (first.done === true) break;
          spoken.delete(first.value);
        }
      }
      const r = await pending;
      if (r.ok) return ok(r.value);
      spoken.delete(key);
      return err(
        r.error.code === 'budget_exceeded'
          ? { code: 'budget', message: "the day's budget is spent" }
          : { code: 'failed', message: 'the voice did not answer; try again' },
      );
    },
    async transcribe(session, audio, format) {
      if (!transcription)
        return err({ code: 'off', message: 'transcription is off (voice.stt.enabled)' });
      if (!voiceOf(session.personId)) return noVoice;
      if (audio.length > transcription.maxSeconds * AUDIO_BYTES_PER_SECOND)
        return err({
          code: 'too_large',
          message: `longer than ${String(transcription.maxSeconds)} seconds`,
        });
      const now = deps.clock.nowMs();
      const recent = (recordings.get(session.sessionId) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= transcription.perMinute) {
        recordings.set(session.sessionId, recent);
        return err({
          code: 'rate_limited',
          message: `at most ${String(transcription.perMinute)} recordings a minute`,
        });
      }
      recent.push(now);
      recordings.set(session.sessionId, recent);
      if (recordings.size > 1000)
        for (const [k, v] of recordings)
          if (v.every((t) => now - t >= 60_000)) recordings.delete(k);
      const r = await transcription.transcriber.transcribe(audio, format, 'talk_transcribe');
      if (r.ok) return ok(r.value);
      return err(
        r.error.code === 'budget_exceeded'
          ? { code: 'budget', message: "the day's budget is spent" }
          : { code: 'failed', message: 'the transcription did not answer; try again' },
      );
    },
  };
}
