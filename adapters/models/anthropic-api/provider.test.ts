// Contract of the `anthropic-api` adapter, against a local server that answers as the API
// documents. No key, no network and no token: what is proven is that the adapter does what
// a strict provider must, not that the service behaves as documented.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  ProviderError,
  type ProviderRequest,
  STRICT_REQUIRED_CAPABILITIES,
} from '../../../core/contracts/index.ts';
import {
  FAKE_API_KEY,
  type FakeAnthropicApi,
  fakeTokens,
  startFakeAnthropicApi,
} from '../../../tests/support/fake-anthropic-api.ts';
import { ANTHROPIC_API_MAPPER, AnthropicApiProvider } from './index.ts';

const request = (change: Partial<ProviderRequest> = {}): ProviderRequest => ({
  system: 'You are precise.',
  prompt: 'Add two and two.',
  maxOutputTokens: 200,
  timeoutMs: 5_000,
  ...change,
});
const INPUT = fakeTokens('You are precise.') + fakeTokens('Add two and two.');

const failure = async (run: Promise<unknown>): Promise<ProviderError> => {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof ProviderError, `expected a ProviderError, got ${error}`);
    return error;
  }
  throw new Error('expected the call to fail');
};

describe('anthropic-api: a provider that can be governed strictly', () => {
  let api: FakeAnthropicApi;
  let provider: AnthropicApiProvider;
  const never = new AbortController().signal;

  before(async () => {
    api = await startFakeAnthropicApi();
  });
  after(() => api.close());
  beforeEach(() => {
    api.requests.length = 0;
    Object.assign(api.behaviour, {
      fail: undefined,
      countOffset: 0,
      hangAfterChunks: undefined,
      errorAfterChunks: undefined,
      cutShort: false,
      omitUsage: false,
      refusal: false,
      thinkingTokens: 0,
      malformedCount: false,
      respond: () => 'Two and two make four.',
    });
    provider = new AnthropicApiProvider({ apiKey: FAKE_API_KEY, baseUrl: api.url });
  });

  it('declares every capability strict governance needs, and that the model is not here', () => {
    const capabilities = provider.capabilities();
    for (const name of STRICT_REQUIRED_CAPABILITIES) assert.equal(capabilities[name], 'full', name);
    assert.equal(capabilities.tokenCounting, 'exact');
    assert.equal(capabilities.fixedOverheadTokens, 0);
    assert.equal(capabilities.location, 'external');
    // A model does not answer the same way twice: comparisons with it are repeated.
    assert.equal(capabilities.deterministic, false);
  });

  it('says whether it can be called without calling anything', () => {
    assert.deepEqual(new AnthropicApiProvider({}).status(), {
      ready: false,
      detail: 'ANTHROPIC_API_KEY is not set',
    });
    assert.deepEqual(new AnthropicApiProvider({ apiKey: '  ' }).status().ready, false);
    const status = provider.status();
    assert.equal(status.ready, true);
    // Where requests go is said when it is not the API of the provider. The key never is.
    assert.match(status.detail, /requests go to http:\/\/127\.0\.0\.1/);
    assert.ok(!status.detail.includes(FAKE_API_KEY));
    assert.equal(api.requests.length, 0);
  });

  it('asks the provider to count the very request it will send, and takes the count with room', async () => {
    const counted = await provider.countInputTokens(request({ model: 'claude-haiku-5-5' }));
    assert.equal(counted, INPUT + Math.ceil(INPUT * 0.02) + 8);
    const [sent] = api.requests;
    assert.equal(sent?.path, '/v1/messages/count_tokens');
    assert.equal(sent?.headers['x-api-key'], FAKE_API_KEY);
    assert.equal(sent?.headers['anthropic-version'], '2026-10-21');
    assert.deepEqual(sent?.body, {
      model: 'claude-haiku-5-5',
      system: 'You are precise.',
      messages: [{ role: 'user', content: 'Add two and two.' }],
    });
    // Counting is not an inference.
    assert.equal(api.inferences().length, 0);
  });

  it('a count that undershoots by what the margin covers still bounds what the message uses', async () => {
    api.behaviour.countOffset = 5;
    const counted = await provider.countInputTokens(request());
    const response = await provider.invoke(request(), never);
    assert.ok(response.usage.tokens.totalInputTokens <= counted);
  });

  it('sends one streamed request with the output capped, and puts the answer together', async () => {
    const response = await provider.invoke(request({ effort: 'low' }), never);
    assert.equal(response.text, 'Two and two make four.');
    assert.equal(response.model, 'claude-opus-5-5');
    assert.equal(response.mapperVersion, ANTHROPIC_API_MAPPER);
    assert.equal(api.requests.length, 1);
    assert.deepEqual(api.requests[0]?.body, {
      model: 'claude-opus-5-5',
      system: 'You are precise.',
      messages: [{ role: 'user', content: 'Add two and two.' }],
      max_tokens: 200,
      stream: true,
      output_config: { effort: 'low' },
    });
    const { tokens, modelCalls, toolCalls } = response.usage;
    assert.deepEqual(
      [tokens.uncachedInputTokens, tokens.outputTokens, tokens.totalTokens, tokens.precision, tokens.source],
      [INPUT, 6, INPUT + 6, 'reported', 'provider'],
    );
    assert.deepEqual([modelCalls, toolCalls], [1, 0]);
    // No amount is reported by the API, and none is made up.
    assert.equal(response.usage.estimatedCostUsd, undefined);
    assert.deepEqual(response.rawUsage, {
      input_tokens: INPUT,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 6,
    });
  });

  it('adds nothing of its own: no effort, sampling setting, tool or fallback unless asked', async () => {
    await provider.invoke(request({ system: undefined }), never);
    assert.deepEqual(Object.keys(api.requests[0]?.body ?? {}).sort(), [
      'max_tokens',
      'messages',
      'model',
      'stream',
    ]);
    const configured = new AnthropicApiProvider({
      apiKey: FAKE_API_KEY,
      baseUrl: `${api.url}/`,
      defaultModel: 'claude-sonnet-5-5',
      effort: 'high',
    });
    await configured.invoke(request(), never);
    const body = api.requests[1]?.body;
    assert.equal(body?.model, 'claude-sonnet-5-5');
    assert.deepEqual(body?.output_config, { effort: 'high' });
  });

  it('the output never exceeds what was allowed, thinking included', async () => {
    api.behaviour.respond = () => 'one two three four five six seven eight nine ten';
    api.behaviour.thinkingTokens = 3;
    const response = await provider.invoke(request({ maxOutputTokens: 7 }), never);
    assert.equal(response.text, 'one two three four');
    assert.equal(response.usage.tokens.outputTokens, 7);
    assert.equal(response.usage.tokens.reasoningTokens, 3);
  });

  it('without a key nothing is sent, and nothing was used', async () => {
    const unconfigured = new AnthropicApiProvider({ baseUrl: api.url });
    for (const run of [unconfigured.countInputTokens(request()), unconfigured.invoke(request(), never)]) {
      const error = await failure(run);
      assert.equal(error.kind, 'not-configured');
      assert.equal(error.usageKnownZero, true);
    }
    assert.equal(api.requests.length, 0);
  });

  it('a request the API turns down used nothing; a failure of the service may have', async () => {
    for (const [status, type, kind, knownZero] of [
      [400, 'invalid_request_error', 'api-error', true],
      [404, 'not_found_error', 'api-error', true],
      [429, 'rate_limit_error', 'usage-limit', true],
      [529, 'overloaded_error', 'api-error', true],
      [500, 'api_error', 'api-error', false],
    ] as const) {
      api.behaviour.fail = { status, type, message: 'no' };
      const error = await failure(provider.invoke(request(), never));
      assert.deepEqual([error.kind, error.usageKnownZero], [kind, knownZero], String(status));
      assert.match(error.message, new RegExp(`${type}: no \\(HTTP ${status}\\)`));
      assert.deepEqual(error.details, { status, type });
    }
    // Each failure was one request: the adapter retried none of them.
    assert.equal(api.requests.length, 5);
  });

  it('a wrong key is refused, and the key is in no message', async () => {
    const wrong = new AnthropicApiProvider({ apiKey: 'sk-ant-wrong-000000000000', baseUrl: api.url });
    const error = await failure(wrong.invoke(request(), never));
    assert.equal(error.usageKnownZero, true);
    assert.match(error.message, /authentication_error/);
    assert.ok(!JSON.stringify([error.message, error.details]).includes('sk-ant-wrong'));
  });

  it('a count that failed or is not what is documented used nothing', async () => {
    api.behaviour.fail = { status: 529, type: 'overloaded_error', message: 'Overloaded' };
    const overloaded = await failure(provider.countInputTokens(request()));
    assert.match(overloaded.message, /the input could not be counted: overloaded_error/);
    assert.equal(overloaded.usageKnownZero, true);
    api.behaviour.fail = undefined;
    api.behaviour.malformedCount = true;
    const changed = await failure(provider.countInputTokens(request()));
    assert.deepEqual([changed.kind, changed.usageKnownZero], ['format-changed', true]);
  });

  it('an API that cannot be reached is an error whose usage is not known', async () => {
    const nowhere = new AnthropicApiProvider({ apiKey: FAKE_API_KEY, baseUrl: 'http://127.0.0.1:1' });
    const error = await failure(nowhere.invoke(request(), never));
    assert.deepEqual([error.kind, error.usageKnownZero], ['api-error', false]);
    assert.match(error.message, /could not be reached/);
  });

  it('an error in the middle of the message, or a message without an end, is not an answer', async () => {
    api.behaviour.respond = () => 'a long enough answer to be sent in several pieces';
    api.behaviour.errorAfterChunks = 2;
    const midway = await failure(provider.invoke(request(), never));
    assert.deepEqual([midway.kind, midway.usageKnownZero], ['api-error', false]);
    assert.match(midway.message, /overloaded_error: Overloaded/);

    api.behaviour.errorAfterChunks = undefined;
    api.behaviour.cutShort = true;
    const cut = await failure(provider.invoke(request(), never));
    assert.deepEqual([cut.kind, cut.usageKnownZero], ['unparseable-output', false]);
  });

  it('usage that is not in the expected format is an error, never a guess', async () => {
    api.behaviour.omitUsage = true;
    const error = await failure(provider.invoke(request(), never));
    assert.equal(error.kind, 'format-changed');
    assert.equal(error.usageKnownZero, false);
    assert.match(JSON.stringify(error.details), /input_tokens/);
  });

  it('a request the provider declines is not an answer, and what it used is reported', async () => {
    api.behaviour.refusal = true;
    const error = await failure(provider.invoke(request(), never));
    assert.equal(error.kind, 'api-error');
    assert.match(error.message, /declined/);
    const reported = (error.details as { response: { usage: { tokens: { totalInputTokens: number } } } })
      .response;
    assert.equal(reported.usage.tokens.totalInputTokens, INPUT);
  });

  it('cancelling closes the stream, so the generation stops', async () => {
    api.behaviour.respond = () => 'a long enough answer to be sent in several pieces';
    api.behaviour.hangAfterChunks = 2;
    const controller = new AbortController();
    const running = failure(provider.invoke(request(), controller.signal));
    while (api.inferences().length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();
    const error = await running;
    assert.deepEqual([error.kind, error.usageKnownZero], ['cancelled', false]);
    for (let waited = 0; !api.inferences()[0]?.aborted && waited < 100; waited += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(api.inferences()[0]?.aborted, true);

    // Cancelled before it was sent: nothing reached the API.
    api.requests.length = 0;
    const early = new AbortController();
    early.abort();
    const before_ = await failure(provider.invoke(request(), early.signal));
    assert.deepEqual([before_.kind, before_.usageKnownZero], ['cancelled', true]);
    assert.equal(api.requests.length, 0);
  });
});
