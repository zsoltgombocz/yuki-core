import { createMoodTagSplitter } from '@yuki/context';
import { stripSpeakerPrefix } from './speaker-prefix.js';

/**
 * A piece of a streamed reply. `text` is reply text to show or speak as it
 * comes; `mood` comes from her leading `[mood: x]` tag (or the classifier at
 * the end); `control: interrupt` means what was streamed so far is not the
 * reply (a guard rejected it and it is being written again), `control: end`
 * closes the stream.
 */
export type ReplyDelta =
  | { type: 'text'; text: string }
  | { type: 'mood'; mood: string; intensity: number }
  | { type: 'control'; value: 'end' | 'interrupt' };

/** Splits streamed model text into clean reply deltas. */
export interface ReplyStreamParser {
  /** Feed one chunk of model text; returns the deltas ready to go out. */
  feed(chunk: string): ReplyDelta[];
  /** The stream ended: flush what is held back. */
  end(): ReplyDelta[];
  /** Whether any text delta went out. */
  emitted(): boolean;
}

/** Text held at the start until a copied speaker label (`[21:06] Yuki:`) can be told apart. */
const HEAD_CHARS = 24;
/** The rationale marker (see `RATIONALE_TAG` in the loop). */
const RATIONALE_TAG = '[rationale:';
/** A held-back piece goes out at a clause end or at this length. */
const CLAUSE_CHARS = 80;
const CLOSED_TAG = /[[<]\s*mood\s*:[^\]>\n]*[\]>]/gi;
const CLAUSE_END = /[.!?…,;:\n](?=\s)|\n/g;

/**
 * Create a {@link ReplyStreamParser}. The leading mood tag becomes a mood
 * delta and never shows as text (the same tag format the reply parser reads);
 * a copied speaker label at the start is dropped; stray closed mood tags are
 * removed; text is released in clauses, and anything that may still become a
 * tag (an unclosed `[` or `<`) waits until it is closed. A `[rationale: …]`
 * block ends the text: the rest is for the trace only.
 */
export function createReplyStreamParser(): ReplyStreamParser {
  // The leading mood tag is the context package's splitter (the same rule as the final parse).
  const moods = createMoodTagSplitter();
  let head = true;
  let buffer = '';
  let stopped = false;
  let any = false;

  const text = (t: string): ReplyDelta[] => {
    const clean = t.replace(CLOSED_TAG, '');
    if (clean === '') return [];
    any = true;
    return [{ type: 'text', text: clean }];
  };

  /** The head's deltas once it is decided; `undefined` while it is still held. */
  const takeHead = (final: boolean): ReplyDelta[] | undefined => {
    if (!final && buffer.length < HEAD_CHARS && !buffer.includes('\n')) return undefined;
    buffer = stripSpeakerPrefix(buffer.trimStart());
    head = false;
    return [];
  };

  const release = (final: boolean): ReplyDelta[] => {
    if (stopped) return [];
    const r = buffer.toLowerCase().indexOf(RATIONALE_TAG);
    if (r >= 0) {
      const before = buffer.slice(0, r).trimEnd();
      buffer = '';
      stopped = true;
      return text(before);
    }
    if (final) {
      const all = buffer;
      buffer = '';
      return text(all);
    }
    // Hold from an unclosed bracket on: it may be a tag or the rationale.
    const open = Math.max(buffer.lastIndexOf('['), buffer.lastIndexOf('<'));
    const safeEnd = open >= 0 && !/[\]>]/.test(buffer.slice(open)) ? open : buffer.length;
    let cut = -1;
    for (const m of buffer.slice(0, safeEnd).matchAll(CLAUSE_END)) cut = m.index + m[0].length;
    if (cut < 0 && safeEnd >= CLAUSE_CHARS) cut = safeEnd;
    if (cut <= 0) return [];
    const piece = buffer.slice(0, cut);
    buffer = buffer.slice(cut);
    return text(piece);
  };

  return {
    feed(chunk) {
      if (stopped) return [];
      const split = moods.push(chunk);
      const out: ReplyDelta[] = [];
      if (split.mood !== undefined) out.push({ type: 'mood', mood: split.mood, intensity: 1 });
      buffer += split.text;
      if (head) {
        const h = takeHead(false);
        if (h === undefined) return out;
        out.push(...h);
      }
      out.push(...release(false));
      return out;
    },
    end() {
      const out: ReplyDelta[] = [];
      const split = moods.end();
      if (split.mood !== undefined) out.push({ type: 'mood', mood: split.mood, intensity: 1 });
      buffer += split.text;
      if (head) out.push(...(takeHead(true) ?? []));
      out.push(...release(true));
      return out;
    },
    emitted: () => any,
  };
}

/**
 * A run's deltas as an async iterable, for a consumer that reads at its own
 * pace (the orchestrator, a voice gateway): `push` from the run, iterate on the
 * other side. Ends after `close`.
 */
export function createDeltaChannel(): {
  push: (d: ReplyDelta) => void;
  close: () => void;
  deltas: AsyncIterable<ReplyDelta>;
} {
  const queue: ReplyDelta[] = [];
  let closed = false;
  let wake: (() => void) | undefined;
  const notify = (): void => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  return {
    push(d) {
      if (closed) return;
      queue.push(d);
      notify();
    },
    close() {
      closed = true;
      notify();
    },
    deltas: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (closed) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    },
  };
}
