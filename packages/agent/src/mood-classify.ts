import { DEFAULT_PERSONA_NAME } from '@yuki/persona';
import { z } from 'zod';
import { ok, type Result } from '@yuki/kernel';
import { completeStructured, type LlmError, type LlmProvider } from '@yuki/llm';
import { MOODS, type Mood } from '@yuki/persona';

/**
 * Classifies the mood of a finished reply for a chat model with
 * `mood_mode: post_classify`. `null`: no mood stands out.
 */
export interface MoodClassifier {
  classify(
    reply: string,
    signal: AbortSignal,
    runId?: string,
  ): Promise<Result<Mood | null, LlmError>>;
}

const verdictSchema = z.object({ mood: z.enum([...MOODS, 'none']) });

/** A utility-model mood classifier; the call goes through the guarded client. */
export function createLlmMoodClassifier(
  llm: LlmProvider,
  opts: { name?: string } = {},
): MoodClassifier {
  const self = opts.name ?? DEFAULT_PERSONA_NAME;
  return {
    async classify(reply, signal, runId) {
      const r = await completeStructured(
        llm,
        {
          messages: [
            {
              role: 'system',
              content:
                `You label the conversational mood of a chat message written by ${self}. Pick the one mood the message ` +
                `expresses (not its topic): ${MOODS.join(', ')}; or "none" when nothing stands out. ` +
                'Answer with JSON {"mood": "<mood>"}.',
            },
            { role: 'user', content: reply },
          ],
          maxTokens: 30,
          temperature: 0,
        },
        verdictSchema,
        'mood_label',
        {
          role: 'utility',
          purpose: 'mood_classify',
          origin: 'utility',
          ...(runId !== undefined ? { runId } : {}),
          signal,
        },
      );
      if (!r.ok) return r;
      return ok(r.value.mood === 'none' ? null : r.value.mood);
    },
  };
}
