// `native-governed`: a deterministic, fully controllable provider. It makes no network call
// and costs nothing. It exists to demonstrate the strict guarantees of the kernel (exact
// counting, hard output limit, cancellation) and to inject failures in tests.
import {
  type AdapterCapabilities,
  type ModelProvider,
  normalizeUsage,
  ProviderError,
  type ProviderRequest,
  type ProviderResponse,
} from '../../../core/contracts/index.ts';

export interface NativeGovernedOptions {
  /** Fixed response text, or a function of the request. Default: a deterministic acknowledgement. */
  respond?: string | ((request: ProviderRequest) => string);
  /** Simulated latency. The call can be cancelled while it waits. */
  delayMs?: number;
  /** `before-request`: provably nothing consumed. `after-request`: usage unknown. */
  fail?: 'before-request' | 'after-request';
  /** Misbehave: report this many output tokens beyond the requested maximum. */
  exceedOutputBy?: number;
  /** Misbehave: report usage as unavailable. */
  usageUnavailable?: boolean;
}

const MODEL = 'native-governed-1';
export const NATIVE_GOVERNED_MAPPER = 'native-governed/1';

/** Deterministic tokenizer: one token per word or punctuation mark. */
export function countTokens(text: string): number {
  return text.match(TOKEN)?.length ?? 0;
}

const TOKEN = /[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;

/** Cuts the text after its first `maxTokens` tokens, leaving what remains exactly as written. */
function truncate(text: string, maxTokens: number): string {
  let count = 0;
  for (const match of text.matchAll(TOKEN)) {
    count += 1;
    if (count > maxTokens) return text.slice(0, match.index).trimEnd();
  }
  return text;
}

export class NativeGovernedProvider implements ModelProvider {
  readonly id = 'native-governed';
  readonly #options: NativeGovernedOptions;
  /** Number of calls that actually reached the "model". Tests assert on it. */
  calls = 0;

  constructor(options: NativeGovernedOptions = {}) {
    this.#options = options;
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
      deterministic: true,
      location: 'local',
      fixedOverheadTokens: 0,
      notes: ['Deterministic local provider; no model is involved.'],
    };
  }

  countInputTokens(request: ProviderRequest): number {
    return countTokens(request.system ?? '') + countTokens(request.prompt);
  }

  async invoke(request: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse> {
    const { respond, delayMs, fail, exceedOutputBy, usageUnavailable } = this.#options;
    if (fail === 'before-request') {
      throw new ProviderError('injected-failure', 'failed before sending the request', {
        usageKnownZero: true,
      });
    }
    this.calls += 1;
    const started = performance.now();
    if (delayMs) await wait(delayMs, signal);
    if (signal.aborted) throw new ProviderError('cancelled', 'cancelled while the request was in flight');
    if (fail === 'after-request')
      throw new ProviderError('injected-failure', 'failed after sending the request');

    const inputTokens = this.countInputTokens(request);
    const raw =
      typeof respond === 'function' ? respond(request) : (respond ?? `ack ${inputTokens} input tokens`);
    const text = truncate(raw, request.maxOutputTokens);
    const outputTokens = countTokens(text) + (exceedOutputBy ?? 0);
    const tokens = normalizeUsage({
      uncachedInputTokens: inputTokens,
      outputTokens,
      source: 'local-runtime',
      precision: usageUnavailable ? 'unavailable' : 'reported',
    });
    return {
      text,
      model: request.model ?? MODEL,
      usage: {
        tokens,
        modelCalls: 1,
        toolCalls: 0,
        wallTimeMs: performance.now() - started,
        estimatedCostUsd: 0,
      },
      rawUsage: { input_tokens: inputTokens, output_tokens: outputTokens },
      mapperVersion: NATIVE_GOVERNED_MAPPER,
    };
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
