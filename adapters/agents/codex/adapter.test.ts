import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProviderError, type ProviderRequest } from '../../../core/contracts/index.ts';
import { missingForStrict } from '../../../economics/inference-gateway/index.ts';
import {
  CODEX_CALL_OVERHEAD,
  CodexAdapter,
  completedStep,
  estimatedUsage,
  mapUsage,
  parseExecution,
  tokensPerCall,
} from './adapter.ts';

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const FAKE = fileURLToPath(new URL('../../../tests/support/fake-codex.ts', import.meta.url));

const request: ProviderRequest = {
  system: 'be terse',
  prompt: 'say ok',
  maxOutputTokens: 64,
  timeoutMs: 10_000,
};

function adapter(mode: string, env: NodeJS.ProcessEnv = {}, agentic = false) {
  return new CodexAdapter({
    agentic,
    command: [process.execPath, FAKE],
    env: { ...process.env, ...env, FAKE_CODEX_MODE: mode },
  });
}

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ProviderError, `expected ProviderError, got ${error}`);
    return error;
  }
  throw new assert.AssertionError({ message: 'expected the call to fail' });
}

describe('codex result contract (captured from codex-cli 0.172.0)', () => {
  it('maps usage without double counting: the cached part is inside the input', () => {
    const usage = mapUsage(parseExecution(fixture('exec-single.jsonl')), 10);
    assert.deepEqual(
      [usage.tokens.uncachedInputTokens, usage.tokens.cacheReadTokens, usage.tokens.cacheWriteTokens],
      [4_427, 13_952, 0],
    );
    assert.equal(usage.tokens.totalInputTokens, 18_379);
    assert.equal(usage.tokens.totalTokens, 18_384);
    assert.deepEqual([usage.tokens.precision, usage.modelCalls], ['reported', 1]);
  });

  it('reads an agent that took steps: its last words, its usage and one call per step and one to end', () => {
    const execution = parseExecution(fixture('exec-agentic.jsonl'));
    assert.match(execution.text, /^Changed `src\/domain\/interval\.ts`/);
    assert.equal(execution.steps, 3);
    const usage = mapUsage(execution, 10);
    assert.equal(usage.modelCalls, 4);
    assert.equal(usage.tokens.totalTokens, 76_743 + 175);
    // Four calls, none cheaper than what a call is taken to cost at least.
    assert.ok(usage.tokens.totalTokens / usage.modelCalls >= CODEX_CALL_OVERHEAD);
  });

  it('what a call costs before any work is under the least that was measured', () => {
    const single = parseExecution(fixture('exec-single.jsonl'));
    assert.ok(CODEX_CALL_OVERHEAD <= single.usage.input_tokens);
    assert.ok(CODEX_CALL_OVERHEAD > single.usage.input_tokens * 0.95);
  });

  it('a step is a command, a file change or a tool call that ended: not what the agent says', () => {
    const lines = fixture('exec-agentic.jsonl').trim().split('\n');
    assert.deepEqual(
      lines.map(completedStep).filter((step) => step !== undefined),
      ['item_1', 'item_2', 'item_3'],
    );
    assert.equal(completedStep('{"type":"item.completed","item":{"id":"x","type":"reasoning"}}'), undefined);
    assert.equal(completedStep('{"type":"item.completed","item":{"id":"x"'), undefined);
  });

  it('refuses a result it does not recognize instead of guessing the usage', () => {
    assert.throws(
      () => parseExecution('{"type":"turn.completed","tokens":{"in":1}}\n'),
      (error: ProviderError) => error.kind === 'format-changed',
    );
    assert.throws(
      () => parseExecution('this is not json'),
      (error: ProviderError) => error.kind === 'unparseable-output',
    );
    assert.throws(
      () => parseExecution('{"type":"turn.started"}\n'),
      (error: ProviderError) => error.kind === 'unparseable-output',
    );
  });

  it('what a stopped invocation used is an estimate from the calls it made, and says so', () => {
    // Every call reads what the CLI sends on its own and the prompt again.
    const perCall = tokensPerCall({ system: 'x'.repeat(400), prompt: 'y'.repeat(3_600) });
    assert.equal(perCall, CODEX_CALL_OVERHEAD + 1_000);
    const usage = estimatedUsage(3, perCall, 5);
    assert.deepEqual(
      [usage.tokens.totalTokens, usage.tokens.precision, usage.modelCalls],
      [3 * perCall, 'estimated', 3],
    );
  });
});

describe('codex adapter', () => {
  it('declares what it cannot guarantee: it is not strict-capable (ECO-008)', () => {
    const capabilities = new CodexAdapter().capabilities();
    assert.deepEqual(missingForStrict(capabilities), [
      'usageReporting',
      'preInferenceControl',
      'outputLimit',
      'contextControl',
      'cancellation',
      'tokenCounting',
    ]);
    assert.deepEqual(
      [capabilities.location, capabilities.deterministic, capabilities.fixedOverheadTokens],
      ['external', false, CODEX_CALL_OVERHEAD],
    );
    assert.equal(capabilities.workspaceAgent, undefined);
    assert.equal(new CodexAdapter({ agentic: true }).capabilities().workspaceAgent, true);
    assert.deepEqual(
      [new CodexAdapter().id, new CodexAdapter({ agentic: true }).id],
      ['codex', 'codex-agent'],
    );
  });

  it('answers with what the CLI said and what it reported', async () => {
    const response = await adapter('success').invoke(request, new AbortController().signal);
    assert.equal(response.text, 'ok');
    assert.equal(response.usage.tokens.totalTokens, 18_384);
    assert.equal(response.mapperVersion, 'codex-cli/1');
    assert.equal((response.rawUsage as { input_tokens: number }).input_tokens, 18_379);
  });

  it('runs the CLI without the session, the configuration or an API key of the user, in an empty directory', async () => {
    const response = await adapter('echo', {
      OPENAI_API_KEY: 'sk-should-not-leak',
      CODEX_API_KEY: 'x',
    }).invoke({ ...request, model: 'gpt-test', effort: 'high' }, new AbortController().signal);
    const seen = JSON.parse(response.text) as {
      prompt: string;
      args: string[];
      hasApiKey: boolean;
      cwd: string;
      cwdEntries: number;
    };
    assert.equal(seen.prompt, 'be terse\n\nsay ok');
    assert.equal(seen.hasApiKey, false);
    assert.equal(seen.cwdEntries, 0);
    const { args } = seen;
    assert.equal(args[0], 'exec');
    for (const flag of [
      '--json',
      '--ephemeral',
      '--ignore-user-config',
      '--ignore-rules',
      '--skip-git-repo-check',
    ])
      assert.ok(args.includes(flag), flag);
    assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
    assert.equal(args[args.indexOf('--model') + 1], 'gpt-test');
    assert.equal(args[args.indexOf('-c') + 1], 'model_reasoning_effort="high"');
    // The directory is gone by now: the CLI was told to work where it was started.
    assert.equal(basename(args[args.indexOf('--cd') + 1] as string), basename(seen.cwd));
    assert.equal(args.at(-1), '-');
    assert.equal(existsSync(seen.cwd), false, 'the empty directory is removed');
    assert.equal(response.model, 'gpt-test');
  });

  it('leaves the model to the CLI when none is configured', async () => {
    const response = await adapter('echo').invoke(request, new AbortController().signal);
    assert.equal((JSON.parse(response.text) as { args: string[] }).args.includes('--model'), false);
    assert.equal(response.model, 'codex-default');
  });

  it('tells a usage limit of the subscription from any other failure, and assumes nothing was free', async () => {
    const limit = await failure(adapter('usage-limit').invoke(request, new AbortController().signal));
    assert.equal(limit.kind, 'usage-limit');
    assert.equal(limit.usageKnownZero, false);
    const failed = await failure(adapter('failed').invoke(request, new AbortController().signal));
    assert.deepEqual([failed.kind, failed.usageKnownZero], ['api-error', false]);
  });

  it('fails on output it cannot read, on a changed format and on silence', async () => {
    const signal = new AbortController().signal;
    assert.equal((await failure(adapter('garbage').invoke(request, signal))).kind, 'unparseable-output');
    assert.equal((await failure(adapter('format-changed').invoke(request, signal))).kind, 'format-changed');
    assert.equal((await failure(adapter('no-result').invoke(request, signal))).kind, 'unparseable-output');
    assert.equal((await failure(adapter('silent').invoke(request, signal))).kind, 'unparseable-output');
  });

  it('a binary that is not there consumed nothing', async () => {
    const missing = new CodexAdapter({ command: ['/nonexistent/codex-binary'] });
    const error = await failure(missing.invoke(request, new AbortController().signal));
    assert.deepEqual([error.kind, error.usageKnownZero], ['binary-not-found', true]);
  });

  it('is cancelled by killing the process, and what it used is then unknown', async () => {
    const controller = new AbortController();
    const pending = adapter('hang').invoke(request, controller.signal);
    setTimeout(() => controller.abort(), 150);
    const error = await failure(pending);
    assert.deepEqual([error.kind, error.usageKnownZero], ['cancelled', false]);
  });
});

describe('codex as an agent in a working directory', () => {
  const workdir = () => mkdtempSync(join(tmpdir(), 'hdp-codex-test-'));

  it('needs an isolated working directory, and may write in it', async () => {
    const agent = adapter('echo', {}, true);
    const refused = await failure(agent.invoke(request, new AbortController().signal));
    assert.deepEqual([refused.kind, refused.usageKnownZero], ['api-error', true]);
    const cwd = workdir();
    try {
      const response = await agent.invoke(
        { ...request, workingDirectory: cwd },
        new AbortController().signal,
      );
      const seen = JSON.parse(response.text) as { args: string[]; cwd: string };
      assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'workspace-write');
      assert.equal(seen.cwd, realpathSync(cwd));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('is stopped when one more call would pass what the task allows, and charged the calls it made', async () => {
    const cwd = workdir();
    try {
      const agent = adapter('steps', { FAKE_CODEX_STEPS: '12' }, true);
      // Room for three calls and not for a fourth.
      const perCall = tokensPerCall(request);
      const allowed = 3 * perCall + 500;
      const error = await failure(
        agent.invoke(
          { ...request, workingDirectory: cwd, maxTotalTokens: allowed },
          new AbortController().signal,
        ),
      );
      assert.equal(error.kind, 'budget-cutoff');
      assert.match(error.message, /stopped after 3 step\(s\)/);
      const response = error.details.response as {
        usage: { tokens: { totalTokens: number; precision: string } };
      };
      assert.deepEqual(
        [response.usage.tokens.totalTokens, response.usage.tokens.precision],
        [3 * perCall, 'estimated'],
      );
      assert.ok(response.usage.tokens.totalTokens <= allowed);
      assert.equal(existsSync(join(cwd, 'step-3.txt')), true);
      assert.equal(existsSync(join(cwd, 'step-6.txt')), false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('is left to finish when its calls fit, and then what it reports is what counts', async () => {
    const cwd = workdir();
    try {
      const agent = adapter('steps', { FAKE_CODEX_STEPS: '2', FAKE_CODEX_STEP_MS: '5' }, true);
      const response = await agent.invoke(
        { ...request, workingDirectory: cwd, maxTotalTokens: 10 * CODEX_CALL_OVERHEAD },
        new AbortController().signal,
      );
      assert.deepEqual(
        [response.usage.tokens.totalTokens, response.usage.tokens.precision, response.usage.modelCalls],
        [19_000 * 3 + 20, 'reported', 3],
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
