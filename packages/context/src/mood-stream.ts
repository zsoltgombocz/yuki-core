import { parseMoodTag, type Mood } from '@yuki/persona';

/** What one streamed piece yields: text to pass on, and the mood once it is known. */
export type MoodSplit = { text: string; mood?: Mood };

/** Splits the inline mood tag off the start of a streamed reply. */
export interface MoodTagSplitter {
  /** Feed the next text delta; returns the text that can go out now. */
  push(delta: string): MoodSplit;
  /** The stream ended: whatever was held back. */
  end(): MoodSplit;
}

/** Held back at most this many characters while waiting to see whether a tag starts the reply. */
const HOLD_CHARS = 48;
const MAYBE_TAG = /^\s*[[<]/;

/**
 * Split the inline `[mood: x]` tag off the start of a streamed reply, so the
 * mood is known from the first tokens and no separate mood call delays the
 * delivery. Only the first line is held back, and only while it can still be
 * a tag; everything else streams through. The finished text is the same as
 * {@link parseMoodTag} gives for the whole reply's start (stray fragments later
 * in the reply are still cleaned by the final `parseMoodTag` pass).
 */
export function createMoodTagSplitter(): MoodTagSplitter {
  let held = '';
  let decided = false;
  const decide = (final: boolean): MoodSplit => {
    const nl = held.indexOf('\n');
    const couldBeTag = MAYBE_TAG.test(held) || held.trim() === '';
    if (!couldBeTag) {
      decided = true;
      const out = held;
      held = '';
      return { text: out };
    }
    if (nl === -1 && !final && held.length < HOLD_CHARS) return { text: '' };
    decided = true;
    const firstLine = nl === -1 ? held : held.slice(0, nl + 1);
    const rest = nl === -1 ? '' : held.slice(nl + 1);
    held = '';
    const parsed = parseMoodTag(firstLine);
    if (parsed.mood !== undefined) return { text: rest, mood: parsed.mood };
    // A tag-shaped line without a valid mood is dropped like parseMoodTag does; other text passes.
    return { text: /^\s*[[<]\s*mood\s*:/i.test(firstLine) ? rest : firstLine + rest };
  };
  return {
    push(delta) {
      if (decided) return { text: delta };
      held += delta;
      return decide(false);
    },
    end() {
      if (decided) return { text: '' };
      return decide(true);
    },
  };
}
