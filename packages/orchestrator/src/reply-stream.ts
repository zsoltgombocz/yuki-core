import { err, ok, type AppError, type Result } from '@yuki/kernel';
import type { ActAdapter, ActDelivered, ReplyDelta, ReplyStream } from './senses.js';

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
 * The act adapter of a lane: by its prefix (`discord:dm:…` → `discord`,
 * `talk:…` → `talk`), else none.
 */
export function actFor(
  acts: ReadonlyMap<string, ActAdapter> | undefined,
  lane: string,
): ActAdapter | undefined {
  const target = lane.split(':', 1)[0] ?? '';
  return acts?.get(target);
}

/** What the orchestrator hands a runner to deliver a turn's reply. */
export interface ReplyChannel {
  /**
   * Deliver a reply stream through the lane's act adapter; a streaming
   * adapter speaks as it comes, a text adapter gets the collected text. The
   * lane's interrupt stops it; the result holds the text actually delivered.
   */
  deliver(stream: ReplyStream): Promise<Result<ActDelivered & { interrupted: boolean }, AppError>>;
  /** The non-streaming fallback: one whole text. */
  deliverText(text: string, mood?: string): ReturnType<ReplyChannel['deliver']>;
}

/** A reply channel for one lane and one turn. `signal` is the lane's interrupt. */
export function createReplyChannel(
  act: ActAdapter | undefined,
  lane: string,
  signal: AbortSignal,
): ReplyChannel {
  const deliver: ReplyChannel['deliver'] = async (stream) => {
    if (!act) return err({ code: 'no_act_adapter', message: `no act adapter for ${lane}` });
    // Count what passes through: the delivered text is never more than what went out.
    let passed = '';
    let interrupted = false;
    async function* counted(): ReplyStream {
      for await (const d of interruptible(stream, signal)) {
        if (d.type === 'text') passed += d.text;
        if (d.type === 'control' && d.value === 'interrupt') interrupted = true;
        yield d;
      }
    }
    const r = await act.send({ lane, stream: counted() });
    if (!r.ok) return r;
    const said = r.value.deliveredText.length <= passed.length ? r.value.deliveredText : passed;
    return ok({ messageId: r.value.messageId, deliveredText: said, interrupted });
  };
  return {
    deliver,
    deliverText: (text, mood) => deliver(textStream(text, mood)),
  };
}
