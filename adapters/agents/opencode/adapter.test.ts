import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProviderError, type ProviderRequest } from '../../../core/contracts/index.ts';
import { missingForStrict } from '../../../economics/inference-gateway/index.ts';
import {
  finishedStep,
  mapUsage,
  OPENCODE_CALL_OVERHEAD,
  OpenCodeAdapter,
  parseExecution,
} from './adapter.ts';

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const FAKE = fileURLToPath(new URL('../../../tests/support/fake-opencode.ts', import.meta.url));

const request: ProviderRequest = {
  system: 'be terse',
  prompt: 'say ok',
  maxOutputTokens: 64,
  timeoutMs: 10_000,
};

function adapter(mode: string, env: NodeJS.ProcessEnv = {}, agentic = false) {
  return new OpenCodeAdapter({
    agentic,
    defaultModel: 'opencode-go/test-model',
    command: [process.execPath, FAKE],
    env: { ...process.env, ...env, FAKE_OPENCODE_MODE: mode },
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

describe('opencode result contract (captured from opencode 2.4.3)', () => {
  it('adds the cache reads and writes to the input: they are not inside it', () => {
    const usage = mapUsage(parseExecution(fixture('run-single.jsonl')), 10);
    assert.deepEqual(
      [usage.tokens.uncachedInputTokens, usage.tokens.cacheReadTokens, usage.tokens.cacheWriteTokens],
      [4, 5_446, 9_926],
    );
    assert.equal(usage.tokens.totalInputTokens, 15_376);
    assert.equal(usage.tokens.totalTokens, 15_380);
    assert.deepEqual([usage.tokens.precision, usage.modelCalls], ['reported', 1]);
  });

  it('adds the reasoning to the output: it is not inside it', () => {
    const step = (output: number, reasoning: number) =>
      `{"type":"step_finish","part":{"reason":"stop","tokens":{"input":1,"output":${output},"reasoning":${reasoning},"cache":{"read":10,"write":0}}}}\n`;
    const usage = mapUsage(parseExecution(step(163, 428)), 1);
    assert.equal(usage.tokens.totalTokens, 1 + 10 + 163 + 428);
    assert.equal(usage.tokens.reasoningTokens, 428);
  });

  it('reads an agent that took steps: its last words and one model call per step', () => {
    const execution = parseExecution(fixture('run-agentic.jsonl'));
    assert.equal(execution.steps.length, 3);
    const usage = mapUsage(execution, 10);
    assert.equal(usage.modelCalls, 3);
    assert.ok(usage.tokens.totalTokens / usage.modelCalls >= OPENCODE_CALL_OVERHEAD);
  });

  it('what a call costs before any work is under the least that was measured', () => {
    const [step] = parseExecution(fixture('run-single.jsonl')).steps;
    assert.ok(step);
    assert.ok(OPENCODE_CALL_OVERHEAD <= step.input + step.cache.read + step.cache.write);
  });

  it('a step is only a step_finish line', () => {
    const lines = fixture('run-agentic.jsonl').trim().split('\n');
    assert.equal(lines.filter((line) => finishedStep(line) !== undefined).length, 3);
    assert.equal(finishedStep('{"type":"step_finish","part":{"tokens":'), undefined);
    assert.equal(finishedStep('{"type":"text","part":{"text":"step_finish"}}'), undefined);
  });

  it('refuses a result it does not recognize instead of guessing the usage', () => {
    assert.throws(
      () => parseExecution('{"type":"step_finish","part":{"tokens":{"in":1}}}\n'),
      (error: ProviderError) => error.kind === 'format-changed',
    );
    assert.throws(
      () => parseExecution('this is not json'),
      (error: ProviderError) => error.kind === 'unparseable-output',
    );
    assert.throws(
      () => parseExecution('{"type":"step_start","part":{}}\n'),
      (error: ProviderError) => error.kind === 'unparseable-output',
    );
  });
});

describe('opencode adapter', () => {
  it('declares what it cannot guarantee: it is not strict-capable (ECO-008)', () => {
    const capabilities = new OpenCodeAdapter().capabilities();
    assert.ok(missingForStrict(capabilities).includes('preInferenceControl'));
    assert.deepEqual(
      [capabilities.location, capabilities.deterministic, capabilities.fixedOverheadTokens],
      ['external', false, OPENCODE_CALL_OVERHEAD],
    );
    assert.equal(capabilities.workspaceAgent, undefined);
    assert.equal(new OpenCodeAdapter({ agentic: true }).capabilities().workspaceAgent, true);
    assert.deepEqual(
      [new OpenCodeAdapter().id, new OpenCodeAdapter({ agentic: true }).id],
      ['opencode', 'opencode-agent'],
    );
  });

  it('answers with what the CLI said and what it reported', async () => {
    const response = await adapter('success').invoke(request, new AbortController().signal);
    assert.equal(response.text, 'ok');
    assert.equal(response.usage.tokens.totalTokens, 15_380);
    assert.equal(response.mapperVersion, 'opencode-cli/1');
    assert.equal(response.model, 'opencode-go/test-model');
  });

  it('runs the CLI with the model named, without an API key, in an empty directory', async () => {
    const response = await adapter('echo', {
      ANTHROPIC_API_KEY: 'sk-should-not-leak',
      OPENAI_API_KEY: 'x',
    }).invoke(request, new AbortController().signal);
    const seen = JSON.parse(response.text) as {
      args: string[];
      permission: Record<string, string>;
      hasApiKey: boolean;
      cwd: string;
      cwdEntries: number;
    };
    assert.equal(seen.hasApiKey, false);
    assert.equal(seen.cwdEntries, 0);
    const { args } = seen;
    assert.equal(args[0], 'run');
    assert.equal(args[args.indexOf('--format') + 1], 'json');
    assert.ok(args.includes('--archived'));
    assert.equal(args.includes('--auto'), false);
    assert.ok(args.includes('--standalone'));
    // Nothing is edited, run or fetched by a call that only answers.
    assert.deepEqual(seen.permission, {
      read: 'allow',
      edit: 'deny',
      bash: 'deny',
      webfetch: 'deny',
      external_directory: 'deny',
    });
    assert.equal(args[args.indexOf('-m') + 1], 'opencode-go/test-model');
    assert.equal(args.at(-1), 'be terse\n\nsay ok');
    assert.equal(existsSync(seen.cwd), false, 'the empty directory is removed');
    assert.ok(basename(seen.cwd).startsWith('hdp-opencode-'));
  });

  it('needs a model: the default of the CLI can be gated by the account', async () => {
    const bare = new OpenCodeAdapter({ command: [process.execPath, FAKE] });
    const error = await failure(bare.invoke(request, new AbortController().signal));
    assert.deepEqual([error.kind, error.usageKnownZero], ['not-configured', true]);
  });

  it('tells a usage limit of the subscription from any other failure, and assumes nothing was free', async () => {
    const limit = await failure(adapter('usage-limit').invoke(request, new AbortController().signal));
    assert.equal(limit.kind, 'usage-limit');
    assert.equal(limit.usageKnownZero, false);
  });

  it('fails on output it cannot read, on a changed format and on silence', async () => {
    const signal = new AbortController().signal;
    assert.equal((await failure(adapter('garbage').invoke(request, signal))).kind, 'unparseable-output');
    assert.equal((await failure(adapter('format-changed').invoke(request, signal))).kind, 'format-changed');
    assert.equal((await failure(adapter('no-result').invoke(request, signal))).kind, 'unparseable-output');
    assert.equal((await failure(adapter('silent').invoke(request, signal))).kind, 'unparseable-output');
  });

  it('a binary that is not there consumed nothing', async () => {
    const missing = new OpenCodeAdapter({ defaultModel: 'a/b', command: ['/nonexistent/opencode-binary'] });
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

describe('opencode as an agent in a working directory', () => {
  const workdir = () => mkdtempSync(join(tmpdir(), 'hdp-opencode-test-'));

  it('needs an isolated working directory, where it may edit but not run commands', async () => {
    const agent = adapter('echo', {}, true);
    const refused = await failure(agent.invoke(request, new AbortController().signal));
    assert.deepEqual([refused.kind, refused.usageKnownZero], ['api-error', true]);
    const cwd = workdir();
    try {
      const response = await agent.invoke(
        { ...request, workingDirectory: cwd },
        new AbortController().signal,
      );
      const seen = JSON.parse(response.text) as {
        args: string[];
        cwd: string;
        permission: Record<string, string>;
      };
      assert.equal(seen.args.includes('--auto'), false);
      assert.deepEqual([seen.permission.edit, seen.permission.bash], ['allow', 'deny']);
      assert.equal(seen.cwd, realpathSync(cwd));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('is stopped after the step whose next call would pass what the task allows, and charged what it used', async () => {
    const cwd = workdir();
    try {
      const agent = adapter('steps', { FAKE_OPENCODE_STEPS: '12' }, true);
      // Each step uses 15,054 and the next reads at least 15,004: room for three steps, and
      // the fourth ends over what is left for a fifth.
      const error = await failure(
        agent.invoke(
          { ...request, workingDirectory: cwd, maxTotalTokens: 70_000 },
          new AbortController().signal,
        ),
      );
      assert.equal(error.kind, 'budget-cutoff');
      assert.match(error.message, /stopped after 4 model call\(s\)/);
      const response = error.details.response as {
        usage: { tokens: { totalTokens: number; precision: string }; modelCalls: number };
      };
      assert.deepEqual(
        [response.usage.tokens.totalTokens, response.usage.tokens.precision, response.usage.modelCalls],
        [4 * 15_054, 'estimated', 4],
      );
      assert.equal(existsSync(join(cwd, 'step-4.txt')), true);
      assert.equal(existsSync(join(cwd, 'step-8.txt')), false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('is left to finish when its calls fit, and then what it reports is what counts', async () => {
    const cwd = workdir();
    try {
      const agent = adapter('steps', { FAKE_OPENCODE_STEPS: '2', FAKE_OPENCODE_STEP_MS: '5' }, true);
      const response = await agent.invoke(
        { ...request, workingDirectory: cwd, maxTotalTokens: 1_000_000 },
        new AbortController().signal,
      );
      assert.deepEqual(
        [response.usage.tokens.totalTokens, response.usage.tokens.precision, response.usage.modelCalls],
        [2 * 15_054 + 15_109, 'reported', 3],
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
