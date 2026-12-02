// `anthropic-api`: the Claude API called directly over HTTPS, with an API key (spec §13.5).
//
// Unlike the Claude CLI, this is a provider HDP can govern strictly: the input is counted by
// the provider before anything is reserved, the output is capped by `max_tokens` (thinking
// included), exactly what HDP sends is what the model reads, one admitted call is one
// inference, and closing the stream stops the generation.
//
// It speaks HTTP itself, with `fetch`, and not through the official SDK: this project admits
// a dependency only when a person authorizes it, and a strict adapter must not retry on its
// own (the SDK does by default), because a retry is an inference nobody admitted.
//
// It has been tested against the documented shapes of the API (version 2026-10-21), not
// against the service: no API key was available when it was written.
import { z } from 'zod';
import {
  type AdapterCapabilities,
  type ModelProvider,
  normalizeUsage,
  ProviderError,
  type ProviderRequest,
  type ProviderResponse,
  type ResourceUsage,
} from '../../../core/contracts/index.ts';

export const ANTHROPIC_API_MAPPER = 'anthropic-messages/2026-10-21';
export const ANTHROPIC_API_VERSION = '2026-10-21';
export const ANTHROPIC_API_URL = 'https://api.anthropic.com';
const DEFAULT_MODEL = 'claude-opus-5-5';

/**
 * The provider documents its count as one that can differ by a small amount from what a
 * message then uses. The reservation has to be a bound, so the count is taken with room.
 */
const COUNT_MARGIN = { percent: 2, tokens: 8 };
const COUNT_TIMEOUT_MS = 30_000;

const tokens = z.number().int().min(0);
const usageSchema = z.looseObject({
  input_tokens: tokens,
  output_tokens: tokens,
  cache_creation_input_tokens: tokens.nullish(),
  cache_read_input_tokens: tokens.nullish(),
  output_tokens_details: z.looseObject({ thinking_tokens: tokens }).nullish(),
});
type ApiUsage = z.infer<typeof usageSchema>;

const errorSchema = z.looseObject({
  error: z.looseObject({ type: z.string(), message: z.string() }),
});

export interface AnthropicApiOptions {
  /** The key the requests are signed with. Absent: the provider is listed and cannot be called. */
  apiKey?: string | undefined;
  /** Where the API is. Another address is a gateway of the organization, or a test server. */
  baseUrl?: string | undefined;
  defaultModel?: string | undefined;
  /** Reasoning effort when a request names none. Absent: the default of the model. */
  effort?: 'low' | 'medium' | 'high' | undefined;
  fetch?: typeof fetch;
}

export class AnthropicApiProvider implements ModelProvider {
  readonly id = 'anthropic-api';
  readonly #apiKey: string | undefined;
  readonly #baseUrl: string;
  readonly #defaultModel: string;
  readonly #effort: 'low' | 'medium' | 'high' | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: AnthropicApiOptions = {}) {
    this.#apiKey = options.apiKey?.trim() || undefined;
    this.#baseUrl = (options.baseUrl?.trim() || ANTHROPIC_API_URL).replace(/\/+$/, '');
    this.#defaultModel = options.defaultModel ?? DEFAULT_MODEL;
    this.#effort = options.effort;
    this.#fetch = options.fetch ?? fetch;
  }

  capabilities(): AdapterCapabilities {
    return {
      usageReporting: 'full',
      preInferenceControl: 'full',
      outputLimit: 'full',
      contextControl: 'full',
      cancellation: 'full',
      toolInterception: 'full',
      sandboxCompatibility: 'full',
      providerStateManagement: 'full',
      tokenCounting: 'exact',
      deterministic: false,
      location: 'external',
      fixedOverheadTokens: 0,
      notes: [
        'usageReporting: every message reports its input, cache and output tokens.',
        'preInferenceControl: one admitted call is one request to the API. The adapter never retries, and asks for no fallback model: either would be an inference nobody admitted.',
        'outputLimit: max_tokens caps the output of the message, thinking included.',
        'contextControl: the system text and the prompt are sent as they are; no tool, file or setting is added.',
        'cancellation: closing the stream stops the generation. What was used until then is not reported, so the reservation is kept as uncertain.',
        `tokenCounting: the provider counts the same request before it is sent; ${COUNT_MARGIN.percent}% plus ${COUNT_MARGIN.tokens} tokens are added because it documents the count as one that may differ slightly from what is used.`,
        'toolInterception, sandboxCompatibility: the model is given no tool and runs nothing here.',
        'Sends the prompt to the API of the provider, signed with ANTHROPIC_API_KEY. Tested against the documented shapes of the API, not against the service.',
      ],
    };
  }

  status(): { ready: boolean; detail: string } {
    const where = this.#baseUrl === ANTHROPIC_API_URL ? '' : ` (requests go to ${this.#baseUrl})`;
    return this.#apiKey
      ? { ready: true, detail: `ANTHROPIC_API_KEY is set${where}` }
      : { ready: false, detail: `ANTHROPIC_API_KEY is not set${where}` };
  }

  #body(request: ProviderRequest): Record<string, unknown> {
    return {
      model: request.model ?? this.#defaultModel,
      ...(request.system ? { system: request.system } : {}),
      messages: [{ role: 'user', content: request.prompt }],
    };
  }

  async #post(path: string, body: unknown, signal: AbortSignal): Promise<Response> {
    if (!this.#apiKey)
      throw new ProviderError('not-configured', 'ANTHROPIC_API_KEY is not set', { usageKnownZero: true });
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.#apiKey,
          'anthropic-version': ANTHROPIC_API_VERSION,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw cancelled(signal);
      // The request may have arrived: nothing proves that it used nothing.
      throw new ProviderError('api-error', `the API could not be reached: ${(error as Error).message}`);
    }
    if (!response.ok) throw await refused(response);
    return response;
  }

  async countInputTokens(request: ProviderRequest): Promise<number> {
    const signal = AbortSignal.timeout(Math.min(request.timeoutMs, COUNT_TIMEOUT_MS));
    let counted: unknown;
    try {
      const response = await this.#post('/v1/messages/count_tokens', this.#body(request), signal);
      counted = await response.json();
    } catch (error) {
      // Counting is not an inference: whatever went wrong, nothing was used.
      if (error instanceof ProviderError)
        throw new ProviderError(error.kind, `the input could not be counted: ${error.message}`, {
          usageKnownZero: true,
          details: error.details,
        });
      throw new ProviderError('api-error', `the input could not be counted: ${(error as Error).message}`, {
        usageKnownZero: true,
      });
    }
    const parsed = z.looseObject({ input_tokens: tokens }).safeParse(counted);
    if (!parsed.success)
      throw new ProviderError('format-changed', 'the count of the input is not in the expected format', {
        usageKnownZero: true,
      });
    const { input_tokens: count } = parsed.data;
    return count + Math.ceil((count * COUNT_MARGIN.percent) / 100) + COUNT_MARGIN.tokens;
  }

  async invoke(request: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse> {
    if (signal.aborted) throw cancelled(signal, true);
    const effort = request.effort ?? this.#effort;
    const started = performance.now();
    const response = await this.#post(
      '/v1/messages',
      {
        ...this.#body(request),
        max_tokens: request.maxOutputTokens,
        stream: true,
        ...(effort ? { output_config: { effort } } : {}),
      },
      signal,
    );
    const message = await readMessage(response, signal);
    const usage = mapUsage(message.usage, performance.now() - started);
    const reported = { usage, rawUsage: message.usage, mapperVersion: ANTHROPIC_API_MAPPER };
    if (message.stopReason === 'refusal')
      // Declined by the provider: there is no answer, and what it used is still settled.
      throw new ProviderError('api-error', 'the model declined the request', {
        details: { response: reported },
      });
    return { text: message.text, model: message.model ?? request.model ?? this.#defaultModel, ...reported };
  }
}

function cancelled(signal: AbortSignal, beforeSending = false): ProviderError {
  if (signal.reason instanceof ProviderError) return signal.reason;
  return new ProviderError(
    'cancelled',
    beforeSending ? 'cancelled before the request was sent' : 'the request was cancelled',
    { usageKnownZero: beforeSending },
  );
}

/** A status that is not a success: the API answered that it would not run the request. */
async function refused(response: Response): Promise<ProviderError> {
  let type = '';
  let message = `HTTP ${response.status}`;
  try {
    const parsed = errorSchema.safeParse(await response.json());
    if (parsed.success) {
      type = parsed.data.error.type;
      message = `${parsed.data.error.type}: ${parsed.data.error.message} (HTTP ${response.status})`;
    }
  } catch {
    // Not JSON: the status is all there is.
  }
  // A request the API turned down before running it used nothing. A failure of the service
  // itself (5xx other than "overloaded") may have happened with the request under way.
  const turnedDown = response.status < 500 || response.status === 529;
  return new ProviderError(response.status === 429 ? 'usage-limit' : 'api-error', message, {
    usageKnownZero: turnedDown,
    details: { status: response.status, ...(type ? { type } : {}) },
  });
}

interface StreamedMessage {
  text: string;
  model?: string;
  stopReason?: string;
  usage: ApiUsage;
}

/** Reads the events of a streamed message until it ends. A shape HDP does not know is an error. */
async function readMessage(response: Response, signal: AbortSignal): Promise<StreamedMessage> {
  if (!response.body) throw new ProviderError('unparseable-output', 'the API answered without a body');
  let text = '';
  let model: string | undefined;
  let stopReason: string | undefined;
  let usage: Record<string, unknown> = {};
  let ended = false;

  const handle = (data: string) => {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data) as Record<string, unknown>;
    } catch {
      throw new ProviderError('unparseable-output', 'an event of the stream is not JSON', {
        details: { head: data.slice(0, 200) },
      });
    }
    switch (event.type) {
      case 'message_start': {
        const message = (event.message ?? {}) as { model?: string; usage?: Record<string, unknown> };
        model = message.model;
        usage = { ...usage, ...(message.usage ?? {}) };
        break;
      }
      case 'content_block_delta': {
        const delta = (event.delta ?? {}) as { type?: string; text?: string };
        if (delta.type === 'text_delta' && typeof delta.text === 'string') text += delta.text;
        break;
      }
      case 'message_delta': {
        const delta = (event.delta ?? {}) as { stop_reason?: string | null };
        if (delta.stop_reason) stopReason = delta.stop_reason;
        // Cumulative: what comes later replaces what came with the start of the message.
        usage = { ...usage, ...((event.usage ?? {}) as Record<string, unknown>) };
        break;
      }
      case 'message_stop':
        ended = true;
        break;
      case 'error': {
        const parsed = errorSchema.safeParse(event);
        throw new ProviderError(
          'api-error',
          parsed.success
            ? `${parsed.data.error.type}: ${parsed.data.error.message}`
            : 'the API reported an error while the message was being generated',
        );
      }
      default:
      // ping, content_block_start, content_block_stop and whatever is added later.
    }
  };

  const decoder = new TextDecoder();
  let pending = '';
  const consume = (final: boolean) => {
    const blocks = pending.split(/\r?\n\r?\n/);
    pending = final ? '' : (blocks.pop() ?? '');
    for (const block of blocks) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data) handle(data);
    }
  };
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      pending += decoder.decode(chunk, { stream: true });
      consume(false);
    }
    pending += decoder.decode();
    consume(true);
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (signal.aborted) throw cancelled(signal);
    throw new ProviderError('api-error', `the stream was interrupted: ${(error as Error).message}`);
  }
  if (!ended) throw new ProviderError('unparseable-output', 'the stream ended before the message did');
  const parsed = usageSchema.safeParse(usage);
  if (!parsed.success)
    throw new ProviderError(
      'format-changed',
      'the usage of the message does not match the expected format; it cannot be trusted',
      {
        details: { issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) },
      },
    );
  return {
    text,
    usage: parsed.data,
    ...(model ? { model } : {}),
    ...(stopReason ? { stopReason } : {}),
  };
}

/**
 * Maps the usage of a message without double counting: `input_tokens` is the part that was
 * not cached, cache creation and cache read are separate, and thinking is part of the output.
 */
export function mapUsage(usage: ApiUsage, wallTimeMs: number): ResourceUsage {
  return {
    tokens: normalizeUsage({
      uncachedInputTokens: usage.input_tokens,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      outputTokens: usage.output_tokens,
      ...(usage.output_tokens_details
        ? { reasoningTokens: usage.output_tokens_details.thinking_tokens }
        : {}),
      source: 'provider',
      precision: 'reported',
    }),
    modelCalls: 1,
    toolCalls: 0,
    wallTimeMs,
  };
}
