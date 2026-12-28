import type { Config, PersonId } from '@yuki/kernel';

/** A channel's group-conversation settings. */
export type RoomConfig = Config['discord']['channels'][number]['conversation'];

/** Why a room turn starts. */
export type RoomTrigger = 'mention' | 'question' | 'topic' | 'lull';

/** One message as the room state keeps it (no text). */
type RoomMessage = { person: PersonId; ms: number; question: boolean; toSomeone: boolean };

/** The room state of one group channel: who is here and how she took part (in memory only). */
export type RoomState = {
  names: Map<PersonId, string>;
  messages: RoomMessage[];
  /** Her turns: when, and whom each answered. */
  turns: { ms: number; addressed: PersonId[] }[];
  /** The last message a lull turn was given for (one lull per quiet spell). */
  lullAfterMs: number;
};

/** A fresh room. */
export function newRoom(): RoomState {
  return { names: new Map(), messages: [], turns: [], lullAfterMs: -1 };
}

/** A message reads as a question to the room: it ends in `?` and is no reply to anyone. */
export function isRoomQuestion(text: string, toSomeone: boolean): boolean {
  return !toSomeone && /\?\s*$/.test(text.trim());
}

/** Whether a text names her (her name or an alias, as a whole word, any case). */
export function namesHer(text: string, names: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return names.some((n) => {
    const name = n.trim().toLowerCase();
    if (name === '') return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u').test(lower);
  });
}

/** Record a message (code only keeps who, when, and whether it was a question). */
export function noteMessage(
  room: RoomState,
  m: { person: PersonId; name: string; ms: number; text: string; toSomeone: boolean },
  cfg: RoomConfig,
): void {
  room.names.set(m.person, m.name);
  room.messages.push({
    person: m.person,
    ms: m.ms,
    question: isRoomQuestion(m.text, m.toSomeone),
    toSomeone: m.toSomeone,
  });
  const keepMs = Math.max(cfg.active_window_minutes * 60_000, 10 * 60_000);
  room.messages = room.messages.filter((x) => m.ms - x.ms <= keepMs).slice(-200);
}

/** Record one of her turns and whom it answered. */
export function noteTurn(room: RoomState, ms: number, addressed: readonly PersonId[]): void {
  room.turns = [...room.turns, { ms, addressed: [...new Set(addressed)] }].slice(-20);
}

/** People who wrote within the active window, with their message counts. */
export function participants(
  room: RoomState,
  nowMs: number,
  cfg: RoomConfig,
): { id: PersonId; name: string; count: number; lastMs: number }[] {
  const since = nowMs - cfg.active_window_minutes * 60_000;
  const by = new Map<PersonId, { count: number; lastMs: number }>();
  for (const m of room.messages)
    if (m.ms >= since) {
      const e = by.get(m.person) ?? { count: 0, lastMs: 0 };
      by.set(m.person, { count: e.count + 1, lastMs: Math.max(e.lastMs, m.ms) });
    }
  return [...by].map(([id, e]) => ({ id, name: room.names.get(id) ?? id, ...e }));
}

/** The gate result: whether a turn may start now, and why not. */
export type RoomGate = 'ok' | 'min_gap' | 'max_turns';

/** Code's gates before any model call: the minimum gap and the turns per 10 minutes. */
export function gate(
  room: RoomState,
  nowMs: number,
  cfg: RoomConfig,
  opts: { mention?: boolean } = {},
): RoomGate {
  const last = room.turns.at(-1);
  if (last && nowMs - last.ms < cfg.min_gap_seconds * 1000) return 'min_gap';
  // Someone calling her by name is answered: the turn cap only holds back her own joining in.
  if (opts.mention === true) return 'ok';
  if (room.turns.filter((t) => nowMs - t.ms < 600_000).length >= cfg.max_turns_per_10min)
    return 'max_turns';
  return 'ok';
}

/**
 * Fairness: her last K turns all answered the same one person while someone
 * else wrote in the window. Returns that person (whose non-mention messages
 * then start no turn of their own), else undefined.
 */
export function favoured(room: RoomState, nowMs: number, cfg: RoomConfig): PersonId | undefined {
  const k = cfg.fairness_last_turns;
  const last = room.turns.slice(-k);
  if (last.length < k) return undefined;
  const first = last[0]?.addressed;
  if (first?.length !== 1) return undefined;
  const p = first[0];
  if (p === undefined || !last.every((t) => t.addressed.length === 1 && t.addressed[0] === p))
    return undefined;
  return participants(room, nowMs, cfg).some((x) => x.id !== p) ? p : undefined;
}

/**
 * The trigger of a batch of messages: a mention (or her name), a question to
 * the room nobody answered, else a topic she might add to (a cheap check
 * decides later). A favoured person's batch without a mention starts nothing.
 */
export function triggerOf(
  room: RoomState,
  batch: readonly { person: PersonId; text: string; addressed: boolean; toSomeone: boolean }[],
  names: readonly string[],
  nowMs: number,
  cfg: RoomConfig,
): { trigger: RoomTrigger | undefined; fairness: PersonId | undefined } {
  const fav = favoured(room, nowMs, cfg);
  if (batch.some((m) => m.addressed || namesHer(m.text, names)))
    return { trigger: 'mention', fairness: fav };
  // Nobody else in the room: whoever talks is talking to her.
  const people = new Set([
    ...participants(room, nowMs, cfg).map((p) => p.id),
    ...batch.map((m) => m.person),
  ]);
  if (people.size === 1) return { trigger: 'mention', fairness: undefined };
  const last = batch.at(-1);
  if (last && isRoomQuestion(last.text, last.toSomeone))
    return { trigger: 'question', fairness: fav };
  if (fav !== undefined && batch.every((m) => m.person === fav))
    return { trigger: undefined, fairness: fav };
  return { trigger: 'topic', fairness: fav };
}

/**
 * Whether a quiet room deserves a lull turn: at least 2 people and 6 messages
 * in the window, quiet for `lull_after_seconds`, she has not spoken since the
 * last message, and no lull was given for it yet.
 */
export function lullDue(room: RoomState, nowMs: number, cfg: RoomConfig): boolean {
  if (cfg.lull_after_seconds === 0) return false;
  const last = room.messages.at(-1);
  if (!last || nowMs - last.ms < cfg.lull_after_seconds * 1000) return false;
  if (room.lullAfterMs >= last.ms) return false;
  if ((room.turns.at(-1)?.ms ?? -1) >= last.ms) return false;
  const since = last.ms - cfg.active_window_minutes * 60_000;
  const inWindow = room.messages.filter((m) => m.ms >= since);
  return inWindow.length >= 6 && new Set(inWindow.map((m) => m.person)).size >= 2;
}

/** Phrases that move a public conversation to private messages (removed from her room replies). */
const DM_INVITE =
  /[^.!?\n]*\b(dm me|message me (privately|in private)|(in|via|over|into) (dms?|private messages?)|slide into my dms|privát(ban|üzenetben)|dm-ben|írj (nekem )?privátban)\b[^.!?\n]*[.!?]?/giu;

/** Her room reply without any invitation to move to DMs. */
export function withoutDmInvites(text: string): string {
  return text
    .replace(DM_INVITE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
