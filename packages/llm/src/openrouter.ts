import { z } from 'zod';
import { err, ok, type Clock, type ProviderRouting, type ReasoningEffort } from '@yuki/kernel';
import {
  llmError,
  type BackendResponse,
  type FinishReason,
  type LlmError,
  type LlmMessage,
  type LlmRequest,
  type GeneratedImage,
  type BackendStreamChunk,
  type ModelBackend,
  type ToolCall,
} from './types.js';

/** Dependencies of {@link createOpenRouterBackend}. */
export type OpenRouterDeps = {
  apiKey: string;
  baseUrl: string;
  clock: Clock;
  /** Injected for tests. */
  fetch?: typeof fetch;
};

const toolCallSchema = z.object({
  id: z.string(),
  type: z.literal('function').optional(),
  function: z.object({ name: z.string(), arguments: z.string().default('') }),
});

const errorSchema = z.object({
  code: z.union([z.number(), z.string()]).optional(),
  message: z.string().default(''),
});

const usageSchema = z
  .object({
    prompt_tokens: z.number().default(0),
    completion_tokens: z.number().default(0),
    prompt_tokens_details: z.object({ cached_tokens: z.number().default(0) }).nullish(),
    cost: z.number().nullish(),
  })
  .nullish();

const completionSchema = z.object({
  model: z.string().optional(),
  /** OpenRouter: the provider that served the call. */
  provider: z.string().nullish(),
  error: errorSchema.optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        error: errorSchema.optional(),
        message: z
          .object({
            content: z.string().nullish(),
            // Reasoning text is read for the trace only; it never becomes content.
            reasoning: z.string().nullish(),
            tool_calls: z.array(toolCallSchema).nullish(),
            images: z
              .array(z.object({ image_url: z.object({ url: z.string() }).optional() }))
              .nullish(),
          })
          .optional(),
        delta: z
          .object({
            content: z.string().nullish(),
            reasoning: z.string().nullish(),
            tool_calls: z
              .array(
                z.object({
                  index: z.number().default(0),
                  id: z.string().optional(),
                  function: z
                    .object({ name: z.string().optional(), arguments: z.string().optional() })
                    .optional(),
                }),
              )
              .nullish(),
          })
          .optional(),
      }),
    )
    .default([]),
  usage: usageSchema,
});
type Completion = z.infer<typeof completionSchema>;

/** Map our messages to the OpenAI-compatible wire format. */
export function toWireMessages(messages: LlmMessage[], model: string): unknown[] {
  const cache = model.startsWith('anthropic/');
  const textPart = (p: { text: string; cacheBreakpoint?: boolean }): Record<string, unknown> => ({
    type: 'text',
    text: p.text,
    ...(cache && p.cacheBreakpoint === true ? { cache_control: { type: 'ephemeral' } } : {}),
  });
  return messages.map((m) => {
    switch (m.role) {
      case 'system':
        return {
          role: 'system',
          content: typeof m.content === 'string' ? m.content : m.content.map(textPart),
        };
      case 'user':
        return {
          role: 'user',
          content:
            typeof m.content === 'string'
              ? m.content
              : m.content.map((p) =>
                  p.type === 'text'
                    ? textPart(p)
                    : {
                        type: 'image_url',
                        image_url: { url: `data:${p.mime};base64,${p.dataBase64}` },
                      },
                ),
        };
      case 'assistant':
        return {
          role: 'assistant',
          content: m.content,
          ...(m.toolCalls && m.toolCalls.length > 0
            ? {
                tool_calls: m.toolCalls.map((c) => ({
                  id: c.id,
                  type: 'function',
                  function: { name: c.name, arguments: c.arguments },
                })),
              }
            : {}),
        };
      case 'tool':
        return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
  });
}

/** Wire format of the `reasoning` parameter. `none` disables reasoning (`effort: none` is rejected by Claude). */
export function toWireReasoning(effort: ReasoningEffort): Record<string, unknown> {
  return effort === 'none' ? { enabled: false } : { effort };
}

/** Wire format of OpenRouter provider routing. */
export function toWireProvider(
  p: ProviderRouting | undefined,
  hasTools: boolean,
): Record<string, unknown> | undefined {
  // Only for models with routing: Anthropic endpoints list no `temperature`, so a
  // global default would leave them no endpoint at all.
  if (p === undefined) return undefined;
  const require = p.require_parameters ?? (hasTools ? true : undefined);
  return {
    ...(p.order ? { order: p.order } : {}),
    allow_fallbacks: p.allow_fallbacks,
    ...(p.quantizations ? { quantizations: p.quantizations } : {}),
    ...(require !== undefined ? { require_parameters: require } : {}),
  };
}

function withProvider(p: Record<string, unknown> | undefined): { provider?: unknown } {
  return p ? { provider: p } : {};
}

/** Build the request body for one model. */
export function toWireBody(
  model: string,
  req: LlmRequest,
  reasoning: ReasoningEffort,
  stream: boolean,
): unknown {
  return {
    model,
    messages: toWireMessages(req.messages, model),
    // No provider-side compression (middle-out): what is sent is what the builder built and the trace shows.
    transforms: [],
    reasoning: toWireReasoning(reasoning),
    ...(req.tools && req.tools.length > 0
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
          tool_choice: 'auto',
        }
      : {}),
    ...(req.responseFormat
      ? {
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: req.responseFormat.name,
              strict: true,
              schema: req.responseFormat.schema,
            },
          },
        }
      : {}),
    ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.topP !== undefined ? { top_p: req.topP } : {}),
    ...(req.presencePenalty !== undefined ? { presence_penalty: req.presencePenalty } : {}),
    ...(req.frequencyPenalty !== undefined ? { frequency_penalty: req.frequencyPenalty } : {}),
    ...(req.minP !== undefined ? { min_p: req.minP } : {}),
    ...(req.repetitionPenalty !== undefined ? { repetition_penalty: req.repetitionPenalty } : {}),
    ...withProvider(toWireProvider(req.provider, (req.tools ?? []).length > 0)),
    ...(req.modalities !== undefined ? { modalities: req.modalities } : {}),
    ...(req.aspectRatio !== undefined ? { image_config: { aspect_ratio: req.aspectRatio } } : {}),
    ...(stream ? { stream: true } : {}),
  };
}

/** Classify an HTTP status (or an error code inside a 200 body). */
export function errorForStatus(status: number, message: string, retryAfterMs?: number): LlmError {
  const extra = { status, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (status === 429) return llmError('rate_limited', message, extra);
  if (status === 408 || status === 524) return llmError('timeout', message, extra);
  if (status === 401) return llmError('auth', message, extra);
  if (status === 402) return llmError('payment', message, extra);
  if (status === 413 || (status === 400 && isTooLong(message)))
    return llmError('context_too_long', message, extra);
  if (status === 400 && isReasoningRequired(message))
    return llmError('reasoning_required', message, extra);
  if (status >= 500) return llmError('server', message, extra);
  return llmError('bad_request', message, extra);
}

/** Provider wording for a prompt over the model's window. */
export function isTooLong(message: string): boolean {
  return /context[ _-]?length|maximum context|context window|too many tokens|prompt is too long|input is too long|reduce the length/i.test(
    message,
  );
}

/** Provider wording for a model that cannot run with reasoning disabled. */
export function isReasoningRequired(message: string): boolean {
  return /reasoning is (mandatory|required)|cannot be disabled|reasoning must be enabled/i.test(
    message,
  );
}

/** Parse `Retry-After` (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

function finishReason(raw: string | null | undefined, hasTools: boolean): FinishReason {
  if (hasTools) return 'tool_calls';
  switch (raw) {
    case 'stop':
    case 'tool_calls':
    case 'length':
    case 'content_filter':
    case 'error':
      return raw;
    case null:
    case undefined:
      return 'stop';
    default:
      return 'other';
  }
}

function errorInBody(c: Completion): LlmError | undefined {
  const e = c.error ?? c.choices[0]?.error;
  if (!e) return undefined;
  const status = typeof e.code === 'number' ? e.code : 502;
  return errorForStatus(status, e.message || 'provider error');
}

function toResponse(c: Completion, requested: string): BackendResponse {
  const choice = c.choices[0];
  const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map((t) => ({
    id: t.id,
    name: t.function.name,
    arguments: t.function.arguments,
  }));
  return {
    content: choice?.message?.content ?? '',
    toolCalls,
    usage: {
      inputTokens: c.usage?.prompt_tokens ?? 0,
      cachedInputTokens: c.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      outputTokens: c.usage?.completion_tokens ?? 0,
    },
    costUsd: c.usage?.cost ?? undefined,
    model: c.model ?? requested,
    ...(c.provider ? { provider: c.provider } : {}),
    finishReason: finishReason(choice?.finish_reason, toolCalls.length > 0),
    ...(choice?.message?.reasoning ? { reasoning: choice.message.reasoning } : {}),
    ...imagesOf(choice?.message?.images),
  };
}

const DATA_URL = /^data:([a-z]+\/[a-z0-9.+-]+);base64,(.+)$/is;

/** Pictures of an answer: only base64 data URLs are taken (never a link to fetch). */
function imagesOf(raw: readonly { image_url?: { url: string } | undefined }[] | null | undefined): {
  images?: GeneratedImage[];
} {
  const images = (raw ?? []).flatMap((i) => {
    const m = DATA_URL.exec(i.image_url?.url ?? '');
    return m?.[1] !== undefined && m[2] !== undefined
      ? [{ mime: m[1].toLowerCase(), dataBase64: m[2] }]
      : [];
  });
  return images.length > 0 ? { images } : {};
}

/**
 * OpenRouter (OpenAI-compatible chat completions) backend. Works with any
 * OpenAI-compatible endpoint via `baseUrl`.
 */
export function createOpenRouterBackend(deps: OpenRouterDeps): ModelBackend {
  const doFetch = deps.fetch ?? fetch;
  const url = `${deps.baseUrl.replace(/\/$/, '')}/chat/completions`;

  const post = async (body: unknown, signal: AbortSignal): Promise<Response | LlmError> => {
    try {
      return await doFetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${deps.apiKey}`,
          'content-type': 'application/json',
          'x-title': 'yuki-core',
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (signal.aborted) return llmError('aborted', 'request aborted');
      return llmError('network', e instanceof Error ? e.message : String(e));
    }
  };

  const httpError = async (res: Response): Promise<LlmError> => {
    let message = `HTTP ${String(res.status)}`;
    try {
      const body: unknown = await res.json();
      const parsed = z.object({ error: errorSchema }).safeParse(body);
      if (parsed.success && parsed.data.error.message) message = parsed.data.error.message;
    } catch {
      // body was not JSON; keep the status message
    }
    return errorForStatus(
      res.status,
      message,
      parseRetryAfter(res.headers.get('retry-after'), deps.clock.nowMs()),
    );
  };

  return {
    async complete(model, req, opts) {
      const res = await post(toWireBody(model, req, opts.reasoning, false), opts.signal);
      if (!(res instanceof Response)) return err(res);
      if (!res.ok) return err(await httpError(res));
      let json: unknown;
      try {
        json = await res.json();
      } catch (e) {
        if (opts.signal.aborted) return err(llmError('aborted', 'request aborted'));
        return err(
          llmError('invalid_response', `response is not JSON: ${String(e)}`, { retryable: true }),
        );
      }
      const parsed = completionSchema.safeParse(json);
      if (!parsed.success) {
        return err(
          llmError('invalid_response', `unexpected response: ${parsed.error.message}`, {
            retryable: true,
          }),
        );
      }
      const inBody = errorInBody(parsed.data);
      if (inBody) return err(inBody);
      if (parsed.data.choices.length === 0) {
        return err(llmError('invalid_response', 'response has no choices', { retryable: true }));
      }
      return ok(toResponse(parsed.data, model));
    },

    async *stream(model, req, opts): AsyncIterable<BackendStreamChunk> {
      const res = await post(toWireBody(model, req, opts.reasoning, true), opts.signal);
      if (!(res instanceof Response)) {
        yield { type: 'error', error: res };
        return;
      }
      if (!res.ok || !res.body) {
        yield { type: 'error', error: await httpError(res) };
        return;
      }
      let content = '';
      let reasoningText = '';
      let finish: string | null | undefined;
      let usage: Completion['usage'];
      let answeredBy = model;
      let servedBy: string | undefined;
      const calls = new Map<number, ToolCall>();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for await (const bytes of res.body) {
          buffer += decoder.decode(bytes as Uint8Array, { stream: true });
          let nl = buffer.indexOf('\n');
          while (nl >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf('\n');
            if (!line.startsWith('data:')) continue; // blank lines and ": comments"
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;
            const parsed = completionSchema.safeParse(JSON.parse(data));
            if (!parsed.success) continue;
            const inBody = errorInBody(parsed.data);
            if (inBody) {
              yield { type: 'error', error: inBody };
              return;
            }
            if (parsed.data.model) answeredBy = parsed.data.model;
            if (parsed.data.provider) servedBy = parsed.data.provider;
            if (parsed.data.usage) usage = parsed.data.usage;
            const choice = parsed.data.choices[0];
            if (choice?.finish_reason) finish = choice.finish_reason;
            const delta = choice?.delta;
            // Reasoning deltas are collected for the trace, never streamed as reply text.
            if (delta?.reasoning) reasoningText += delta.reasoning;
            if (delta?.content) {
              content += delta.content;
              yield { type: 'text', text: delta.content };
            }
            for (const tc of delta?.tool_calls ?? []) {
              const prev = calls.get(tc.index) ?? { id: '', name: '', arguments: '' };
              calls.set(tc.index, {
                id: tc.id ?? prev.id,
                name: prev.name + (tc.function?.name ?? ''),
                arguments: prev.arguments + (tc.function?.arguments ?? ''),
              });
            }
          }
        }
      } catch (e) {
        yield {
          type: 'error',
          error: opts.signal.aborted
            ? llmError('aborted', 'stream aborted')
            : llmError('network', e instanceof Error ? e.message : String(e)),
        };
        return;
      }
      const toolCalls = [...calls.values()];
      yield {
        type: 'done',
        response: {
          content,
          toolCalls,
          usage: {
            inputTokens: usage?.prompt_tokens ?? 0,
            cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
            outputTokens: usage?.completion_tokens ?? 0,
          },
          costUsd: usage?.cost ?? undefined,
          model: answeredBy,
          ...(servedBy !== undefined ? { provider: servedBy } : {}),
          finishReason: finishReason(finish, toolCalls.length > 0),
          ...(reasoningText !== '' ? { reasoning: reasoningText } : {}),
        },
      };
    },
  };
}
