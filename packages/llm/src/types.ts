import type {
  AppError,
  ModelRole,
  ProviderRouting,
  ReasoningEffort,
  Result,
  RunId,
} from '@yuki/kernel';

/** A text content part. `cacheBreakpoint` marks the end of a cacheable prefix. */
export type TextPart = { type: 'text'; text: string; cacheBreakpoint?: boolean };
/** An image content part, sent natively to image-capable models. */
export type ImagePart = {
  type: 'image';
  mime: string;
  dataBase64: string;
  /** Text used instead when the model that ends up serving the call cannot see images. */
  fallbackText?: string;
};

/** A tool call requested by the model. `arguments` is the raw JSON string. */
export type ToolCall = { id: string; name: string; arguments: string };

/** One chat message. */
export type LlmMessage =
  | { role: 'system'; content: string | TextPart[] }
  | { role: 'user'; content: string | (TextPart | ImagePart)[] }
  | { role: 'assistant'; content: string | null; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

/** A tool offered to the model (JSON Schema parameters, produced from zod). */
export type ToolDefinition = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

/** Model input. */
export type LlmRequest = {
  messages: LlmMessage[];
  tools?: ToolDefinition[];
  /** Structured output: the reply must be JSON matching `schema`. */
  responseFormat?: { name: string; schema: Record<string, unknown> };
  maxTokens?: number;
  /** Overrides the role's configured temperature. */
  temperature?: number;
  /** Overrides the role's `top_p`. */
  topP?: number;
  /** Overrides the role's presence penalty. */
  presencePenalty?: number;
  /** Overrides the role's frequency penalty. */
  frequencyPenalty?: number;
  /** Overrides the model's / role's `min_p`. */
  minP?: number;
  /** Overrides the model's / role's repetition penalty. */
  repetitionPenalty?: number;
  /** OpenRouter provider routing; overrides the model's configured routing. */
  provider?: ProviderRouting;
  /** The context total (tokens) these messages were built for. */
  contextLimit?: number;
  /**
   * Rebuild the messages for a smaller total; the client calls it when the
   * model about to be called has a smaller window, or once after a
   * too-long rejection.
   */
  rebuild?: (limitTokens: number) => LlmMessage[];
  /**
   * Output kinds asked for; `['image', 'text']` asks an image-capable model
   * for a picture (OpenRouter `modalities`). Absent: text only.
   */
  modalities?: readonly ('text' | 'image')[];
  /** Picture shape for an image answer, e.g. `1:1`, `16:9` (OpenRouter `image_config.aspect_ratio`). */
  aspectRatio?: string;
};

/** A picture a model returned. */
export type GeneratedImage = { mime: string; dataBase64: string };

/** A context rebuilt by the client before a call. */
export type ContextAdjustment = {
  model: string;
  /** `model_limit`: the model's window is smaller; `too_long`: the provider rejected the request. */
  reason: 'model_limit' | 'too_long';
  limitTokens: number;
};

/** Token usage of one call. */
export type Usage = { inputTokens: number; cachedInputTokens: number; outputTokens: number };

/** Why a model call ended. */
export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'error' | 'other';

/** Model output. */
export type LlmResponse = {
  content: string;
  toolCalls: ToolCall[];
  usage: Usage;
  /** Cost in USD (from the provider, else from the price table). */
  costUsd: number;
  /** Model that actually answered. */
  model: string;
  /** The provider that served the call, when the endpoint reports it (OpenRouter `provider`). */
  provider?: string;
  /** A fallback model or a downgraded role answered (set by the client). */
  fallback?: boolean;
  latencyMs: number;
  finishReason: FinishReason;
  /** Rebuilds made before the answering call (set by the client). */
  contextAdjustments?: ContextAdjustment[];
  /** Pictures in the answer (a request with `modalities` including `image`). */
  images?: GeneratedImage[];
  /** The messages actually sent, when they differ from the request's. */
  sentMessages?: LlmMessage[];
  /**
   * The model's reasoning text, if it returned any. Kept for the trace only:
   * it is never part of `content` and never delivered.
   */
  reasoning?: string;
  /** The reasoning effort actually sent, when it differs from the role's (set by the client). */
  reasoningEffort?: ReasoningEffort;
};

/** Error codes of the LLM layer. */
export type LlmErrorCode =
  | 'rate_limited'
  | 'server'
  | 'timeout'
  | 'network'
  | 'bad_request'
  | 'auth'
  | 'payment'
  | 'invalid_response'
  | 'aborted'
  | 'budget_exceeded'
  | 'context_too_long'
  | 'reasoning_required'
  | 'all_models_failed';

/** An expected LLM failure. */
export type LlmError = AppError<LlmErrorCode> & {
  /** Worth retrying on the same model. */
  retryable: boolean;
  status?: number;
  /** From `Retry-After`, in milliseconds. */
  retryAfterMs?: number;
  /** Rebuilds made before the call failed (set by the client). */
  contextAdjustments?: ContextAdjustment[];
};

/** A streamed piece of a reply. */
export type LlmStreamChunk =
  | { type: 'text'; text: string }
  | { type: 'done'; response: LlmResponse }
  | { type: 'error'; error: LlmError };

/**
 * Who is asking. The budget guard treats origins differently:
 * `slow_loop` calls pause when the budget is exceeded, `owner_dm` is the only
 * origin answered when it is `stop`.
 */
/** Who a call is for; `mind` is the inner life (thought ticks, research). */
export type CallOrigin = 'chat' | 'owner_dm' | 'slow_loop' | 'utility' | 'mind';

/** Options of a guarded call. */
export type CallOptions = {
  role: ModelRole;
  /** Short label recorded in `llm_calls.purpose`, e.g. `reply`, `heartbeat`, `caption`. */
  purpose: string;
  origin: CallOrigin;
  runId?: RunId;
  signal?: AbortSignal;
  /**
   * Models of the role's chain not to call (`complete` only), e.g. one whose
   * reply the output guard rejected. The next model in the chain
   * answers; with none left the call fails with `all_models_failed`.
   */
  skipModels?: readonly string[];
  /**
   * Call exactly this model instead of the role's chain (`complete` only), e.g.
   * the configured image model. The budget is still decided for the role, and a
   * call the guard would move to a cheaper role is refused instead
   * (`budget_exceeded`): there is no cheaper stand-in for a chosen model.
   */
  model?: string;
};

/**
 * The guarded LLM client. The only way the rest of the system
 * reaches a model: every call passes the budget guard, uses the role's
 * fallback chain and is recorded in `llm_calls`.
 */
export interface LlmProvider {
  complete(req: LlmRequest, opts: CallOptions): Promise<Result<LlmResponse, LlmError>>;
  stream(req: LlmRequest, opts: CallOptions): AsyncIterable<LlmStreamChunk>;
}

/** Options passed to a backend for one attempt. */
export type BackendCallOptions = { signal: AbortSignal; reasoning: ReasoningEffort };

/** A raw backend reply; cost may be unknown. */
export type BackendResponse = Omit<LlmResponse, 'costUsd' | 'latencyMs'> & {
  costUsd: number | undefined;
};

/**
 * One model endpoint (OpenRouter, a self-hosted OpenAI-compatible server, or
 * {@link FakeLlm}). Backends are never handed to tools: only the guarded
 * client wraps them.
 */
export interface ModelBackend {
  complete(
    model: string,
    req: LlmRequest,
    opts: BackendCallOptions,
  ): Promise<Result<BackendResponse, LlmError>>;
  stream(
    model: string,
    req: LlmRequest,
    opts: BackendCallOptions,
  ): AsyncIterable<BackendStreamChunk>;
}

/** A streamed piece of a backend reply; the final response may lack a cost. */
export type BackendStreamChunk =
  | { type: 'text'; text: string }
  | { type: 'done'; response: BackendResponse }
  | { type: 'error'; error: LlmError };

/** Build an {@link LlmError}. */
export function llmError(
  code: LlmErrorCode,
  message: string,
  extra: { retryable?: boolean; status?: number; retryAfterMs?: number } = {},
): LlmError {
  return {
    code,
    message,
    retryable: extra.retryable ?? ['rate_limited', 'server', 'timeout', 'network'].includes(code),
    ...(extra.status !== undefined ? { status: extra.status } : {}),
    ...(extra.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
  };
}
