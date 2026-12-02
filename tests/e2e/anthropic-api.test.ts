// A real provider under strict governance (spec §13.4, §13.5; ECO-006, ECO-007, ECO-008):
// the `anthropic-api` adapter is admitted as strict, what is reserved for a call is the count
// of the provider plus the output allowed, and what the call then uses never exceeds it.
// The API is a local server that answers as documented: no key, no network, no token.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { HdpError } from '../../core/contracts/index.ts';
import { createHarness, type Harness } from '../../platform/harness-factory/index.ts';
import {
  FAKE_API_KEY,
  type FakeAnthropicApi,
  fakeTokens,
  startFakeAnthropicApi,
} from '../support/fake-anthropic-api.ts';
import { makeWorkspace, runCli, type TestWorkspace } from '../support/workspace.ts';

const isError = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof HdpError && error.code === code && (!message || message.test(error.message));

const PROMPT = 'Why does the interval check reject equal bounds?';
const ANSWER = 'It compares with a strict inequality.';

describe('anthropic-api under strict enforcement', () => {
  let api: FakeAnthropicApi;
  let ws: TestWorkspace;
  let harness: Harness;
  let env: NodeJS.ProcessEnv;

  before(async () => {
    api = await startFakeAnthropicApi({ respond: () => ANSWER });
    ws = await makeWorkspace(1);
    // The provider is composed as in production: from the environment, by the factory.
    env = { ...ws.env, ANTHROPIC_API_KEY: FAKE_API_KEY, ANTHROPIC_BASE_URL: api.url };
    harness = await createHarness({ cwd: ws.root, env });
    harness.grantRepositoryAccess('repo-001', 'write');
  });
  after(async () => {
    harness.close();
    ws.dispose();
    await api.close();
  });
  beforeEach(() => {
    api.requests.length = 0;
    Object.assign(api.behaviour, { fail: undefined, hangAfterChunks: undefined, respond: () => ANSWER });
  });

  const newTask = async () =>
    (
      await harness.createTask({
        objective: 'fix the validation bug',
        write: ['repo-001'],
        read: ['repo-001'],
      })
    ).task;

  it('is admitted as strict with no consent, unlike the Claude CLI', () => {
    assert.equal(harness.inspectWorkspace().config.enforcement, 'strict');
    const api_ = harness.gateway.describeProvider('anthropic-api');
    assert.deepEqual(
      [api_.governance.admitted, api_.governance.admitted && api_.governance.mode, api_.governance.missing],
      [true, 'strict', []],
    );
    assert.equal(api_.status?.ready, true);
    assert.equal(harness.gateway.describeProvider('claude-code').governance.admitted, false);
  });

  it('reserves the count of the provider plus the output allowed, and settles what was used', async () => {
    const task = await newTask();
    const result = await harness.infer({
      taskId: task.id,
      prompt: PROMPT,
      provider: 'anthropic-api',
      maxOutputTokens: 60,
    });
    assert.deepEqual([result.provider, result.mode, result.overrun], ['anthropic-api', 'strict', false]);
    assert.equal(result.text, ANSWER);

    // Two requests: the count, then the one inference that was admitted.
    assert.deepEqual(
      api.requests.map((request) => request.path),
      ['/v1/messages/count_tokens', '/v1/messages'],
    );
    assert.equal(api.requests[1]?.body.max_tokens, 60);

    const input = fakeTokens(PROMPT);
    const counted = input + Math.ceil(input * 0.02) + 8;
    const [started, ...more] = harness.audit({ taskId: task.id, types: ['inference.started'] });
    assert.deepEqual(more, []);
    const payload = started?.payload as Record<string, unknown>;
    assert.deepEqual(
      [payload.estimatedInputTokens, payload.estimatePrecision, payload.reservedTokens, payload.mode],
      [counted, 'exact', counted + 60, 'strict'],
    );
    // What was used is what the provider reported, and it fits in what was reserved.
    const used = input + fakeTokens(ANSWER);
    assert.equal(result.usage.tokens.totalTokens, used);
    assert.ok(used <= counted + 60);
    const budget = harness.budget(task.id);
    assert.deepEqual([budget.consumedTokens, budget.reservedTokens, budget.uncertainTokens], [used, 0, 0]);
    assert.equal(budget.modelCalls, 1);
  });

  it('does not send for inference what does not fit in the budget', async () => {
    const { task } = await harness.createTask({
      objective: 'fix the validation bug',
      write: ['repo-001'],
      read: ['repo-001'],
      maxTokens: 40,
    });
    await assert.rejects(
      harness.infer({ taskId: task.id, prompt: PROMPT, provider: 'anthropic-api', maxOutputTokens: 60 }),
      isError('budget-exhausted'),
    );
    // The input was counted, which costs nothing. Nothing was inferred.
    assert.deepEqual(
      api.requests.map((request) => request.path),
      ['/v1/messages/count_tokens'],
    );
    assert.equal(harness.budget(task.id).consumedTokens, 0);
  });

  it('a call the API turns down gives back what was reserved, and is not retried', async () => {
    const task = await newTask();
    // Counted, then refused: the limit of the account was reached in between.
    api.behaviour.respond = () => {
      throw new Error('not reached');
    };
    const original = api.behaviour.fail;
    let calls = 0;
    Object.defineProperty(api.behaviour, 'fail', {
      configurable: true,
      get: () => {
        calls += 1;
        return calls > 1 ? { status: 429, type: 'rate_limit_error', message: 'slow down' } : undefined;
      },
    });
    try {
      await assert.rejects(
        harness.infer({ taskId: task.id, prompt: PROMPT, provider: 'anthropic-api' }),
        (error: unknown) =>
          error instanceof HdpError &&
          error.code === 'provider-error' &&
          error.details.kind === 'usage-limit' &&
          error.details.reservation === 'released',
      );
    } finally {
      Object.defineProperty(api.behaviour, 'fail', { configurable: true, writable: true, value: original });
    }
    assert.equal(api.inferences().length, 1);
    const budget = harness.budget(task.id);
    assert.deepEqual([budget.consumedTokens, budget.reservedTokens, budget.uncertainTokens], [0, 0, 0]);
  });

  it('a call cancelled while the answer was coming keeps what was reserved as uncertain', async () => {
    const task = await newTask();
    api.behaviour.respond = () => 'a long enough answer to be sent in several pieces';
    api.behaviour.hangAfterChunks = 2;
    const controller = new AbortController();
    const running = harness.infer(
      { taskId: task.id, prompt: PROMPT, provider: 'anthropic-api', maxOutputTokens: 60 },
      controller.signal,
    );
    const outcome = assert.rejects(running, isError('cancelled'));
    while (api.inferences().length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();
    await outcome;
    const input = fakeTokens(PROMPT);
    const reserved = input + Math.ceil(input * 0.02) + 8 + 60;
    const budget = harness.budget(task.id);
    // How much was used is not known: the whole bound stays charged, and no more than it.
    assert.deepEqual(
      [budget.consumedTokens, budget.reservedTokens, budget.uncertainTokens],
      [0, 0, reserved],
    );
  });

  it('without a key nothing is reserved and nothing leaves this machine', async () => {
    const { ANTHROPIC_API_KEY: _key, ...without } = env;
    const unconfigured = await createHarness({ cwd: ws.root, env: without });
    try {
      assert.equal(unconfigured.gateway.describeProvider('anthropic-api').status?.ready, false);
      const { task } = await unconfigured.createTask({ objective: 'explain the validation module' });
      await assert.rejects(
        unconfigured.infer({ taskId: task.id, prompt: PROMPT, provider: 'anthropic-api' }),
        (error: unknown) =>
          error instanceof HdpError &&
          error.code === 'provider-error' &&
          /ANTHROPIC_API_KEY is not set/.test(error.message) &&
          error.details.kind === 'not-configured' &&
          error.details.reservation === 'none',
      );
      assert.equal(api.requests.length, 0);
      const budget = unconfigured.budget(task.id);
      assert.deepEqual([budget.consumedTokens, budget.reservedTokens, budget.uncertainTokens], [0, 0, 0]);
      const rejected = unconfigured.audit({ taskId: task.id, types: ['inference.rejected'] });
      assert.equal(rejected.length, 1);
      assert.deepEqual(unconfigured.audit({ taskId: task.id, types: ['inference.started'] }), []);
    } finally {
      unconfigured.close();
    }
  });

  it('the same from the command line, and the key is in nothing that is printed or recorded', async () => {
    harness.close();
    try {
      const doctor = await runCli(['doctor', '--json'], { cwd: ws.root, env });
      assert.equal(doctor.code, 0, doctor.stderr);
      const provider = (
        JSON.parse(doctor.stdout) as {
          providers: { id: string; mode: string; location: string; ready?: boolean; status?: string }[];
        }
      ).providers.find((item) => item.id === 'anthropic-api');
      assert.deepEqual([provider?.mode, provider?.location, provider?.ready], ['strict', 'external', true]);

      const created = await runCli(['task', 'create', 'explain the validation module', '--json'], {
        cwd: ws.root,
        env,
      });
      assert.equal(created.code, 0, created.stderr);
      const taskId = (JSON.parse(created.stdout) as { task: { id: string } }).task.id;
      const inferred = await runCli(
        ['infer', '--task', taskId, '--prompt', PROMPT, '--provider', 'anthropic-api', '--json'],
        { cwd: ws.root, env },
      );
      assert.equal(inferred.code, 0, inferred.stderr);
      const result = JSON.parse(inferred.stdout) as { mode: string; text: string; overrun: boolean };
      assert.deepEqual([result.mode, result.text, result.overrun], ['strict', ANSWER, false]);

      const audit = await runCli(['audit', '--json'], { cwd: ws.root, env });
      for (const output of [doctor.stdout, inferred.stdout, inferred.stderr, audit.stdout])
        assert.ok(!output.includes(FAKE_API_KEY));
    } finally {
      harness = await createHarness({ cwd: ws.root, env });
    }
  });
});
