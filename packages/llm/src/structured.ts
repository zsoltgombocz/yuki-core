import { z } from 'zod';
import { err, ok, type Result } from '@yuki/kernel';
import {
  llmError,
  type CallOptions,
  type LlmError,
  type LlmProvider,
  type LlmRequest,
} from './types.js';

/**
 * Ask for structured output matching a zod schema and validate the reply at
 * the boundary. Fenced code blocks around the JSON are tolerated.
 */
export async function completeStructured<S extends z.ZodType>(
  llm: LlmProvider,
  req: Omit<LlmRequest, 'responseFormat' | 'tools'>,
  schema: S,
  name: string,
  opts: CallOptions,
): Promise<Result<z.infer<S>, LlmError>> {
  const jsonSchema = z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
  const res = await llm.complete({ ...req, responseFormat: { name, schema: jsonSchema } }, opts);
  if (!res.ok) return res;
  const text = res.value.content.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err(
      llmError('invalid_response', `structured output is not JSON: ${text.slice(0, 200)}`, {
        retryable: false,
      }),
    );
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return err(
      llmError('invalid_response', `structured output invalid: ${parsed.error.message}`, {
        retryable: false,
      }),
    );
  }
  return ok(parsed.data);
}
