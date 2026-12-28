import { err, ok, type AppError, type Result } from '@yuki/kernel';
import type { ActAdapter, ActDelivered, ActSend, ReplyDelta, ReplyStream } from './senses.js';

/** A whole reply as a stream: the fallback for a runner that does not stream. */
export async function* textStream(text: string, mood?: string): ReplyStream {
  const deltas: ReplyDelta[] = [
    ...(mood !== undefined ? [{ type: 'mood' as const, mood, intensity: 1 }] : []),
    ...(text !== '' ? [{ type: 'text' as const, text }] : []),
    { type: 'control', value: 'end' },
  ];
  for (const d of deltas) yield await Promise.resolve(d);
}

/** A stream read to its end (or until it was interrupted). */
export type CollectedReply = {
  /** The text that came through before an end or an interrupt. */
  text: string;
  /** The last inline mood, if any. */
  mood?: { mood: string; intensity: number };
  interrupted: boolean;
};

/**
 * Read a reply stream to its end. An `interrupt` control delta or an aborted
 * signal stops it: the text then holds only what came through before.
 */
export async function collectReply(
  stream: ReplyStream,
  signal?: AbortSignal,
): Promise<CollectedReply> {
  let text = '';
  let mood: CollectedReply['mood'];
  for await (const d of stream) {
    if (signal?.aborted === true) return { text, ...(mood ? { mood } : {}), interrupted: true };
    if (d.type === 'text') text += d.text;
    else if (d.type === 'mood') mood = { mood: d.mood, intensity: d.intensity };
    else if (d.value === 'interrupt') return { text, ...(mood ? { mood } : {}), interrupted: true };
    else break;
  }
  return { text, ...(mood ? { mood } : {}), interrupted: signal?.aborted === true };
}

/**
 * Wrap a stream so an abort signal ends it: the consumer (an act adapter)
 * gets an `interrupt` delta and nothing after it. Delivered text is what the
 * consumer passed on before that, never the whole reply.
 */
export async function* interruptible(stream: ReplyStream, signal: AbortSignal): ReplyStream {
  // Read through a function: the signal changes while the stream is consumed.
  const aborted = (): boolean => signal.aborted;
  if (aborted()) {
    yield { type: 'control', value: 'interrupt' };
    return;
  }
  for await (const d of stream) {
    if (aborted()) {
      yield { type: 'control', value: 'interrupt' };
      return;
    }
    yield d;
    if (d.type === 'control') return;
  }
}

/**
 * The act adapter of a lane: by its two-part prefix when an act serves it
 * (`discord:voice:…` → `discord:voice`), else by its first part
 * (`discord:dm:…` → `discord`, `web:talk:…` → `web`), else none.
 */
export function actFor(
  acts: ReadonlyMap<string, ActAdapter> | undefined,
  lane: string,
): ActAdapter | undefined {
  const parts = lane.split(':');
  const two = parts.length > 2 ? acts?.get(`${parts[0] ?? ''}:${parts[1] ?? ''}`) : undefined;
  return two ?? acts?.get(parts[0] ?? '');
}

/** Who a reply is for and how to store it: everything of {@link ActSend} but the lane and the text. */
export type ReplyMeta = Omit<ActSend, 'lane' | 'text' | 'stream'>;

/** What the orchestrator hands a runner to deliver a turn's reply. */
export interface ReplyChannel {
  /**
   * Deliver a reply stream through the lane's act adapter; a streaming
   * adapter speaks as it comes, a text adapter gets the collected text. The
   * lane's interrupt stops it; the result holds the text actually delivered.
   */
  deliver(
    stream: ReplyStream,
    meta: ReplyMeta,
  ): Promise<Result<ActDelivered & { interrupted: boolean }, AppError>>;
  /** The non-streaming fallback: one whole text. */
  deliverText(text: string, meta: ReplyMeta, mood?: string): ReturnType<ReplyChannel['deliver']>;
}

/** A reply channel for one lane and one turn. `signal` is the lane's interrupt. */
export function createReplyChannel(
  act: ActAdapter | undefined,
  lane: string,
  signal: AbortSignal,
): ReplyChannel {
  const deliver: ReplyChannel['deliver'] = async (stream, meta) => {
    if (!act) return err({ code: 'no_act_adapter', message: `no act adapter for ${lane}` });
    // Count what passes through: the delivered text is never more than what went out.
    let passed = '';
    const seen = { interrupted: false };
    async function* counted(): ReplyStream {
      for await (const d of interruptible(stream, signal)) {
        if (d.type === 'text') passed += d.text;
        if (d.type === 'control' && d.value === 'interrupt') seen.interrupted = true;
        yield d;
      }
    }
    const r = await act.send({ ...meta, lane, stream: counted(), signal });
    if (!r.ok) return r;
    const said = r.value.deliveredText.length <= passed.length ? r.value.deliveredText : passed;
    // Speech can be cut off after the stream ended (still playing): that is an interrupt too.
    return ok({ ...r.value, deliveredText: said, interrupted: seen.interrupted || signal.aborted });
  };
  return {
    deliver,
    deliverText: (text, meta, mood) => deliver(textStream(text, mood), meta),
  };
}

/** Why a clause gate stopped a stream. */
export type ClauseVerdict = { ok: true } | { ok: false; reason: string };

/**
 * A clause check: `said` is everything that passed so far plus this clause (a
 * word-sequence guard must see across clause ends), `clause` the new piece.
 */
export type ClauseCheck = (said: string, clause: string) => Promise<ClauseVerdict>;

/** A clause ends at a sentence mark or a line break. */
const CLAUSE_END = /[.!?…;:](?:["')\]]*)\s|\n/;
/** A clause longer than this is checked at its last space anyway, so a long run-on still streams. */
const CLAUSE_MAX = 240;
/** A comma (closing quotes or brackets allowed) followed by a space: where a first chunk may end early. */
const COMMA_END = /[,，](?:["')\]]*)\s/g;

/** Options of {@link gateClauses}. */
export type GateOptions = {
  /**
   * The first piece of a reply may end at a comma once it holds at least this
   * many characters (or at a sentence end, whichever comes first), so speech can
   * start sooner; every later piece still ends at a sentence mark. Each piece is
   * checked before it leaves, whatever its length. Absent or 0: no early first piece.
   */
  firstChunkMinChars?: number;
};

/**
 * Gate a reply stream clause by clause: text is held until a whole clause is
 * there, the clause is checked, and only a passing clause goes on. A failing
 * check ends the stream with an `interrupt` (nothing of that clause or after it
 * leaves) and reports why through `onStop`. Moods pass in order.
 *
 * The checks run as a pipeline: each clause's check starts as soon as the clause
 * is whole (with everything before it, passed or still being checked), so a slow
 * check (a model call per clause) never holds back reading or checking the next
 * clause; clauses still leave strictly in order, each only after its own check
 * and every earlier one passed.
 *
 * With `opts.firstChunkMinChars`, the first piece may end at a comma once it is
 * long enough (see {@link GateOptions}); it is checked like any other.
 *
 * An `interrupt` coming from the writer means it started over (a reply a check
 * inside the run rejected): what is held and not yet out is dropped, what is out
 * stays said, and the new text follows. An `end`, or the source running out,
 * flushes the last clause through the check.
 */
export async function* gateClauses(
  stream: ReplyStream,
  check: ClauseCheck,
  onStop?: (reason: string) => void,
  opts: GateOptions = {},
): ReplyStream {
  const firstMin = opts.firstChunkMinChars ?? 0;
  type Settled = { v: ClauseVerdict } | { e: unknown };
  type Entry =
    | { kind: 'text'; text: string; verdict: Promise<Settled> }
    | { kind: 'mood'; delta: ReplyDelta }
    | { kind: 'end'; delta: ReplyDelta; error?: { e: unknown } };
  const queue: Entry[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  // Read through a function: the consumer closes the gate while the reader runs.
  const isClosed = (): boolean => closed;
  /** Every clause handed to a check so far, in order (what was said plus what waits). */
  let checked = '';
  let held = '';
  /** Whether no piece was handed to a check yet (the early first-piece rule applies). */
  let first = true;
  const push = (e: Entry): void => {
    queue.push(e);
    const w = wake;
    wake = undefined;
    w?.();
  };
  const enqueue = (clause: string): void => {
    if (clause === '') return;
    first = false;
    checked += clause;
    const verdict = check(checked, clause).then(
      (v): Settled => ({ v }),
      (e: unknown): Settled => ({ e }),
    );
    push({ kind: 'text', text: clause, verdict });
  };
  /** The next whole clause in `held`, cut off it, or undefined. */
  const nextClause = (): string | undefined => {
    const m = CLAUSE_END.exec(held);
    let cut = m ? m.index + m[0].length : -1;
    if (first && firstMin > 0) {
      // The first comma at or past the minimum, when it comes before the sentence end.
      COMMA_END.lastIndex = 0;
      for (let c = COMMA_END.exec(held); c !== null; c = COMMA_END.exec(held)) {
        const end = c.index + c[0].length;
        if (cut >= 0 && end >= cut) break;
        if (end >= firstMin) {
          cut = end;
          break;
        }
      }
    }
    if (cut < 0 && held.length > CLAUSE_MAX) {
      const space = held.lastIndexOf(' ');
      cut = space > 0 ? space + 1 : held.length;
    }
    if (cut < 0) return undefined;
    const clause = held.slice(0, cut);
    held = held.slice(cut);
    return clause;
  };
  const END: ReplyDelta = { type: 'control', value: 'end' };
  // The reader: takes the writer's deltas as they come and starts each clause's check.
  void (async () => {
    try {
      for await (const d of stream) {
        if (isClosed()) return;
        if (d.type === 'mood') {
          push({ kind: 'mood', delta: d });
          continue;
        }
        if (d.type === 'control') {
          if (d.value === 'interrupt') {
            held = '';
            continue;
          }
          enqueue(held);
          held = '';
          push({ kind: 'end', delta: d });
          return;
        }
        held += d.text;
        for (let clause = nextClause(); clause !== undefined; clause = nextClause())
          enqueue(clause);
      }
      enqueue(held);
      held = '';
      push({ kind: 'end', delta: END });
    } catch (e) {
      push({ kind: 'end', delta: END, error: { e } });
    }
  })();
  try {
    for (;;) {
      const e = queue.shift();
      if (!e) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      if (e.kind === 'mood') {
        yield e.delta;
        continue;
      }
      if (e.kind === 'end') {
        if (e.error) throw e.error.e;
        yield e.delta;
        return;
      }
      const s = await e.verdict;
      if ('e' in s) throw s.e;
      if (!s.v.ok) {
        onStop?.(s.v.reason);
        yield { type: 'control', value: 'interrupt' };
        return;
      }
      yield { type: 'text', text: e.text };
    }
  } finally {
    // The consumer stopped (or the gate closed): the reader takes nothing more.
    closed = true;
  }
}
