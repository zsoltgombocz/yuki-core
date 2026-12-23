import type { Clock, TimerHandle } from '@yuki/kernel';
import { MOODS, type Mood, type StageAmbient } from '@yuki/persona';
import type { StageActivity, StageEvent, StageSignal, StageState } from './signals.js';

/**
 * What really happened in one conversation, as the hub hears it. The daemon translates its
 * own events (a turn arrived, a run started, a tool was called, a reply was delivered, the
 * run ended) into these; the hub never reads content beyond the reply it is told about.
 */
export type StageInput =
  | { type: 'turn' }
  | { type: 'run_started' }
  | { type: 'tool'; name: string }
  | { type: 'run_finished' }
  | {
      type: 'reply';
      utteranceId: string;
      text: string;
      mood?: string;
      expression?: string;
      /** The length of the audio when it is spoken; absent: estimated from the text. */
      durationMs?: number;
    };

/** Where one conversation's avatar stands now (sent first to a new subscriber). */
export type StageSnapshot = {
  state: StageState;
  activity?: StageActivity;
  mood?: { mood: Mood; intensity: number; expression?: string };
  ambient: StageAmbient[];
};

/** Dependencies of {@link createStageHub}. */
export type StageHubDeps = {
  clock: Clock;
  /** Whether it is quiet hours now (local time): she sleeps on the page then. */
  quietHours: () => boolean;
  /** Whether sleeping in quiet hours is on (`stage.yaml` `sleep` and `ambient.sleep`). */
  sleepEnabled: () => boolean;
  /** How long `settling` lasts after an utterance before she is idle again (default 1500 ms). */
  settleMs?: number;
  /** How often quiet hours are looked at (default 60 s). */
  ambientPollMs?: number;
};

/** Receives one conversation's signals. */
export type StageListener = (event: StageEvent) => void;

/** Turns what happens in a conversation into stage signals for the renderers watching it. */
export interface StageHub {
  /** Something happened in a lane. */
  input(lane: string, input: StageInput): void;
  /**
   * Watch a lane: the listener gets the lane's current state as signals at once, then every
   * new signal of that lane (and the ambient ones, which carry only public state). Returns
   * the function that stops it.
   */
  subscribe(lane: string, listener: StageListener): () => void;
  /** The lane's current state. */
  snapshot(lane: string): StageSnapshot;
  /** Start the ambient timer. */
  start(): void;
  /** Stop every timer. */
  stop(): void;
}

/** Tools during which she is shown reading. */
const READING_TOOLS = new Set(['web_search', 'web_fetch']);

/** Milliseconds per character of a reply shown without a voice (about 15 characters a second). */
const MS_PER_CHAR = 65;
const MIN_SPEAK_MS = 1500;
const MAX_SPEAK_MS = 30_000;

/** How long a reply takes to say when there is no audio: from its length, within bounds. */
export function estimateSpeechMs(text: string): number {
  const chars = text.replace(/\s+/g, ' ').trim().length;
  return Math.max(MIN_SPEAK_MS, Math.min(MAX_SPEAK_MS, chars * MS_PER_CHAR));
}

const isMood = (m: string | undefined): m is Mood =>
  m !== undefined && (MOODS as readonly string[]).includes(m);

type Lane = {
  state: StageState;
  activity?: StageActivity;
  mood?: { mood: Mood; intensity: number; expression?: string };
  timer?: TimerHandle | undefined;
  speaking?: string;
  listeners: Set<StageListener>;
};

/** Create the {@link StageHub}. Signals of a lane go only to that lane's subscribers. */
export function createStageHub(deps: StageHubDeps): StageHub {
  const { clock } = deps;
  const settleMs = deps.settleMs ?? 1500;
  const pollMs = deps.ambientPollMs ?? 60_000;
  const lanes = new Map<string, Lane>();
  let seq = 0;
  let sleeping = false;
  let poll: TimerHandle | undefined;

  const laneOf = (id: string): Lane => {
    let l = lanes.get(id);
    if (!l) {
      l = { state: 'idle', listeners: new Set() };
      lanes.set(id, l);
    }
    return l;
  };

  const envelope = (signal: StageSignal): StageEvent => ({
    seq: seq++,
    at: clock.now().toISOString(),
    signal,
  });

  const send = (l: Lane, signal: StageSignal): void => {
    if (l.listeners.size === 0) return;
    const e = envelope(signal);
    for (const f of l.listeners) f(e);
  };

  const clearTimer = (l: Lane): void => {
    if (l.timer !== undefined) clock.clearTimeout(l.timer);
    l.timer = undefined;
  };

  /** A lane without listeners that is idle again holds nothing worth keeping. */
  const forgetIfIdle = (id: string, l: Lane): void => {
    if (l.state === 'idle' && l.listeners.size === 0 && l.timer === undefined) lanes.delete(id);
  };

  const setState = (id: string, l: Lane, state: StageState, activity?: StageActivity): void => {
    if (l.state === state && l.activity === activity) return;
    l.state = state;
    if (activity === undefined) delete l.activity;
    else l.activity = activity;
    send(l, { t: 'state', state, ...(activity ? { activity } : {}) });
    forgetIfIdle(id, l);
  };

  /** End an utterance (if one runs), settle, then go idle. */
  const settle = (id: string, l: Lane): void => {
    clearTimer(l);
    if (l.speaking !== undefined) {
      send(l, { t: 'speech_end', utteranceId: l.speaking });
      delete l.speaking;
    }
    setState(id, l, 'settling');
    l.timer = clock.setTimeout(() => {
      l.timer = undefined;
      setState(id, l, 'idle');
    }, settleMs);
  };

  const checkAmbient = (): void => {
    const now = deps.sleepEnabled() && deps.quietHours();
    if (now === sleeping) return;
    sleeping = now;
    // Quiet hours are public: every watcher may know she sleeps.
    for (const l of lanes.values()) send(l, { t: 'ambient', behavior: 'sleep', active: now });
  };

  return {
    input(id, input) {
      const l = laneOf(id);
      switch (input.type) {
        case 'turn':
          // A new message: she turns to listen, even while still finishing a sentence.
          if (l.state !== 'thinking') {
            clearTimer(l);
            if (l.speaking !== undefined) {
              send(l, { t: 'speech_end', utteranceId: l.speaking });
              delete l.speaking;
            }
            setState(id, l, 'listening');
          }
          return;
        case 'run_started':
          clearTimer(l);
          setState(id, l, 'thinking');
          return;
        case 'tool':
          if (l.state === 'thinking' && READING_TOOLS.has(input.name))
            setState(id, l, 'thinking', 'reading');
          return;
        case 'run_finished':
          // A run that ended without a reply (or whose reply already started) settles.
          if (l.state === 'thinking' || l.state === 'listening') settle(id, l);
          return;
        case 'reply': {
          clearTimer(l);
          if (l.speaking !== undefined) send(l, { t: 'speech_end', utteranceId: l.speaking });
          if (isMood(input.mood)) {
            l.mood = {
              mood: input.mood,
              intensity: 0.8,
              ...(input.expression !== undefined ? { expression: input.expression } : {}),
            };
            send(l, {
              t: 'mood',
              mood: input.mood,
              intensity: 0.8,
              ...(input.expression !== undefined ? { expression: input.expression } : {}),
            });
          }
          const durationMs = input.durationMs ?? estimateSpeechMs(input.text);
          setState(id, l, 'speaking');
          l.speaking = input.utteranceId;
          send(l, {
            t: 'speech_start',
            utteranceId: input.utteranceId,
            durationMs,
            audio: input.durationMs === undefined ? 'text' : 'tts',
          });
          l.timer = clock.setTimeout(() => {
            l.timer = undefined;
            settle(id, l);
          }, durationMs);
          return;
        }
      }
    },
    subscribe(id, listener) {
      const l = laneOf(id);
      l.listeners.add(listener);
      const snap = this.snapshot(id);
      listener(
        envelope({
          t: 'state',
          state: snap.state,
          ...(snap.activity ? { activity: snap.activity } : {}),
        }),
      );
      if (snap.mood) listener(envelope({ t: 'mood', ...snap.mood }));
      if (sleeping) listener(envelope({ t: 'ambient', behavior: 'sleep', active: true }));
      return () => {
        l.listeners.delete(listener);
        forgetIfIdle(id, l);
      };
    },
    snapshot(id) {
      const l = lanes.get(id);
      return {
        state: l?.state ?? 'idle',
        ...(l?.activity ? { activity: l.activity } : {}),
        ...(l?.mood ? { mood: l.mood } : {}),
        ambient: sleeping ? ['sleep'] : [],
      };
    },
    start() {
      checkAmbient();
      const tick = (): void => {
        checkAmbient();
        poll = clock.setTimeout(tick, pollMs);
      };
      poll = clock.setTimeout(tick, pollMs);
    },
    stop() {
      if (poll !== undefined) clock.clearTimeout(poll);
      poll = undefined;
      for (const l of lanes.values()) clearTimer(l);
    },
  };
}
