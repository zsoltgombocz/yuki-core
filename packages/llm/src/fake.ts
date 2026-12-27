import { err, ok, type ReasoningEffort, type Result } from '@yuki/kernel';
import {
  type BackendResponse,
  type BackendStreamChunk,
  type LlmError,
  type LlmRequest,
  type ModelBackend,
  type ToolCall,
} from './types.js';

/** A scripted reply: text, tool calls, a full response, or an error. */
export type FakeReply =
  | string
  | { toolCalls: Omit<ToolCall, 'id'>[]; content?: string }
  | Partial<BackendResponse>
  | LlmError;

/** A request recorded by {@link FakeLlm}. */
export type RecordedRequest = { model: string; request: LlmRequest; reasoning: ReasoningEffort };

/** A responder computes a reply from the request (or `undefined` to fall through). */
export type FakeResponder = (req: LlmRequest, model: string) => FakeReply | undefined;

/**
 * Scripted model backend for tests and `pnpm dev`. Replies are
 * taken from a queue (optionally per model), then from responders, then the
 * default reply. Every request is recorded for assertions.
 */
export interface FakeLlm extends ModelBackend {
  /** Queue replies for any model. */
  enqueue(...replies: FakeReply[]): FakeLlm;
  /** Queue replies for one model. */
  enqueueFor(model: string, ...replies: FakeReply[]): FakeLlm;
  /** Add a responder consulted when the queues are empty. */
  respond(responder: FakeResponder): FakeLlm;
  /** All requests seen, in order. */
  readonly requests: RecordedRequest[];
  /** The last request seen. */
  lastRequest(): RecordedRequest | undefined;
}

function isLlmError(r: FakeReply): r is LlmError {
  return typeof r === 'object' && 'code' in r && 'retryable' in r;
}

/** Create a {@link FakeLlm}. */
export function createFakeLlm(
  opts: { defaultReply?: string; usage?: BackendResponse['usage'] } = {},
): FakeLlm {
  const queue: FakeReply[] = [];
  const perModel = new Map<string, FakeReply[]>();
  const responders: FakeResponder[] = [];
  const requests: RecordedRequest[] = [];
  let callCount = 0;

  const next = (req: LlmRequest, model: string): FakeReply => {
    const mq = perModel.get(model);
    if (mq && mq.length > 0) return mq.shift() ?? '';
    if (queue.length > 0) return queue.shift() ?? '';
    for (const r of responders) {
      const reply = r(req, model);
      if (reply !== undefined) return reply;
    }
    return opts.defaultReply ?? 'fake reply';
  };

  const toResponse = (reply: Exclude<FakeReply, LlmError>, model: string): BackendResponse => {
    const usage = opts.usage ?? { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 };
    if (typeof reply === 'string') {
      return {
        content: reply,
        toolCalls: [],
        usage,
        costUsd: undefined,
        model,
        finishReason: 'stop',
      };
    }
    if ('toolCalls' in reply && Array.isArray(reply.toolCalls) && !('usage' in reply)) {
      const toolCalls = reply.toolCalls.map((c) => ({ ...c, id: `call_${String(++callCount)}` }));
      return {
        content: reply.content ?? '',
        toolCalls,
        usage,
        costUsd: undefined,
        model,
        finishReason: 'tool_calls',
      };
    }
    const partial = reply as Partial<BackendResponse>;
    return {
      content: partial.content ?? '',
      toolCalls: partial.toolCalls ?? [],
      usage: partial.usage ?? usage,
      costUsd: partial.costUsd,
      model: partial.model ?? model,
      ...(partial.provider !== undefined ? { provider: partial.provider } : {}),
      finishReason: partial.finishReason ?? 'stop',
      ...(partial.reasoning !== undefined ? { reasoning: partial.reasoning } : {}),
      ...(partial.images !== undefined ? { images: partial.images } : {}),
    };
  };

  const answer = (
    model: string,
    req: LlmRequest,
    reasoning: ReasoningEffort,
  ): Result<BackendResponse, LlmError> => {
    requests.push({ model, request: structuredClone(req), reasoning });
    const reply = next(req, model);
    if (isLlmError(reply)) return err(reply);
    return ok(toResponse(reply, model));
  };

  const fake: FakeLlm = {
    complete(model, req, o) {
      if (o.signal.aborted)
        return Promise.resolve(err({ code: 'aborted', message: 'aborted', retryable: false }));
      return Promise.resolve(answer(model, req, o.reasoning));
    },
    async *stream(model, req, o): AsyncIterable<BackendStreamChunk> {
      await Promise.resolve();
      const r = answer(model, req, o.reasoning);
      if (!r.ok) {
        yield { type: 'error', error: r.error };
        return;
      }
      for (const word of r.value.content.split(/(?<= )/)) {
        if (word !== '') yield { type: 'text', text: word };
      }
      yield { type: 'done', response: r.value };
    },
    enqueue(...replies) {
      queue.push(...replies);
      return fake;
    },
    enqueueFor(model, ...replies) {
      perModel.set(model, [...(perModel.get(model) ?? []), ...replies]);
      return fake;
    },
    respond(responder) {
      responders.push(responder);
      return fake;
    },
    requests,
    lastRequest: () => requests[requests.length - 1],
  };
  return fake;
}
