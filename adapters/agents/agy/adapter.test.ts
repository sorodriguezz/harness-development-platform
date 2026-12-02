import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProviderError, type ProviderRequest } from '../../../core/contracts/index.ts';
import { missingForStrict } from '../../../economics/inference-gateway/index.ts';
import {
  AGY_CALL_OVERHEAD,
  AgyAdapter,
  finishedCall,
  mapUsage,
  parseExecution,
  startedTool,
} from './adapter.ts';

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const FAKE = fileURLToPath(new URL('../../../tests/support/fake-agy.ts', import.meta.url));

const request: ProviderRequest = {
  system: 'be terse',
  prompt: 'say ok',
  maxOutputTokens: 64,
  timeoutMs: 10_000,
};

function adapter(mode: string, env: NodeJS.ProcessEnv = {}, agentic = false) {
  return new AgyAdapter({
    agentic,
    defaultModel: 'gemini-test',
    command: [process.execPath, FAKE],
    env: { ...process.env, ...env, FAKE_AGY_MODE: mode },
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

describe('agy result contract (captured from agy 1.5.22)', () => {
  it('adds the cache reads back: the total the CLI reports leaves them out', () => {
    const execution = parseExecution(fixture('run-single.jsonl'));
    const usage = mapUsage(execution, 10);
    assert.equal(execution.model, 'gemini-4-hydrogen-low');
    assert.equal(execution.text, 'ok\n');
    assert.equal(usage.tokens.uncachedInputTokens, 10_647);
    assert.equal(usage.tokens.totalTokens, 10_647 + 2);
    assert.deepEqual([usage.tokens.precision, usage.modelCalls], ['reported', 1]);
  });

  it('reads an agent that took steps: one model call per response and the cache it read', () => {
    const execution = parseExecution(fixture('run-agentic.jsonl'));
    assert.equal(execution.calls.length, 3);
    const usage = mapUsage(execution, 10);
    assert.equal(usage.modelCalls, 3);
    assert.equal(usage.tokens.cacheReadTokens, 17_534);
    assert.equal(usage.tokens.totalTokens, 15_348 + 17_534 + 318);
    // What the CLI reports for the invocation is the sum of its calls.
    assert.equal(
      execution.calls.reduce(
        (total, call) => total + call.input_tokens + call.cache_read_tokens + call.output_tokens,
        0,
      ),
      usage.tokens.totalTokens,
    );
  });

  it('what a call costs before any work is under the least that was measured', () => {
    const [call] = parseExecution(fixture('run-single.jsonl')).calls;
    assert.ok(call);
    assert.ok(AGY_CALL_OVERHEAD <= call.input_tokens + call.cache_read_tokens);
  });

  it('a call is a response that ended with its usage; a started tool means another follows', () => {
    const lines = fixture('run-agentic.jsonl').trim().split('\n');
    assert.equal(lines.filter((line) => finishedCall(line) !== undefined).length, 3);
    assert.equal(lines.filter(startedTool).length, 2);
    assert.equal(
      finishedCall('{"event":"step_update","step_update":{"state":"DONE","step_type":"agent_resp'),
      undefined,
    );
  });

  it('refuses a result it does not recognize instead of guessing the usage', () => {
    assert.throws(
      () =>
        parseExecution(
          '{"event":"step_update","step_update":{"state":"DONE","step_type":"agent_response","usage":{"in":1}}}\n',
        ),
      (error: ProviderError) => error.kind === 'format-changed',
    );
    assert.throws(
      () => parseExecution('this is not json'),
      (error: ProviderError) => error.kind === 'unparseable-output',
    );
    assert.throws(
      () => parseExecution('{"event":"init","init":{}}\n'),
      (error: ProviderError) => error.kind === 'unparseable-output',
    );
  });
});

describe('agy adapter', () => {
  it('declares what it cannot guarantee: it is not strict-capable (ECO-008)', () => {
    const capabilities = new AgyAdapter().capabilities();
    assert.ok(missingForStrict(capabilities).includes('preInferenceControl'));
    assert.deepEqual(
      [capabilities.location, capabilities.deterministic, capabilities.fixedOverheadTokens],
      ['external', false, AGY_CALL_OVERHEAD],
    );
    assert.equal(capabilities.workspaceAgent, undefined);
    assert.equal(new AgyAdapter({ agentic: true }).capabilities().workspaceAgent, true);
    assert.deepEqual([new AgyAdapter().id, new AgyAdapter({ agentic: true }).id], ['agy', 'agy-agent']);
  });

  it('answers with what the CLI said and what it reported', async () => {
    const response = await adapter('success').invoke(request, new AbortController().signal);
    assert.equal(response.text, 'ok\n');
    assert.equal(response.usage.tokens.totalTokens, 10_649);
    assert.equal(response.mapperVersion, 'agy-cli/1');
    assert.equal(response.model, 'gemini-test');
  });

  it('runs the CLI with its permissions for the run, no API key, in an empty directory', async () => {
    const response = await adapter('echo', { GEMINI_API_KEY: 'sk-should-not-leak' }).invoke(
      { ...request, effort: 'high' },
      new AbortController().signal,
    );
    const seen = JSON.parse(response.text) as {
      args: string[];
      settings: { permissions: { deny: string[] } };
      hasApiKey: boolean;
      cwd: string;
      cwdEntries: number;
    };
    assert.equal(seen.hasApiKey, false);
    assert.equal(seen.cwdEntries, 0);
    const { args } = seen;
    assert.equal(args[args.indexOf('-p') + 1], 'be terse\n\nsay ok');
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
    assert.equal(args[args.indexOf('--model') + 1], 'gemini-test');
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
    assert.equal(args.includes('--dangerously-skip-permissions'), false);
    // A call that only answers cannot run commands, read a URL or write.
    assert.deepEqual(seen.settings.permissions.deny, ['command(*)', 'read_url(*)', 'write_file(*)']);
    assert.equal(existsSync(seen.cwd), false, 'the empty directory is removed');
    assert.ok(basename(seen.cwd).startsWith('hdp-agy-'));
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
    const missing = new AgyAdapter({ command: ['/nonexistent/agy-binary'] });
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

describe('agy as an agent in a working directory', () => {
  const workdir = () => mkdtempSync(join(tmpdir(), 'hdp-agy-test-'));

  it('needs an isolated working directory, where it may write but not run commands', async () => {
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
        cwd: string;
        settings: { permissions: { deny: string[] } };
      };
      assert.deepEqual(seen.settings.permissions.deny, ['command(*)', 'read_url(*)']);
      assert.equal(seen.cwd, realpathSync(cwd));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('is stopped when the tool it starts leads to a call that would pass what the task allows', async () => {
    const cwd = workdir();
    try {
      const agent = adapter('steps', { FAKE_AGY_STEPS: '12' }, true);
      // Each call used 10,050 and the next reads at least 10,000: room for three calls.
      const error = await failure(
        agent.invoke(
          { ...request, workingDirectory: cwd, maxTotalTokens: 45_000 },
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
        [4 * 10_050, 'estimated', 4],
      );
      assert.equal(existsSync(join(cwd, 'step-8.txt')), false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('is left to finish when its calls fit, and then what it reports is what counts', async () => {
    const cwd = workdir();
    try {
      const agent = adapter('steps', { FAKE_AGY_STEPS: '2', FAKE_AGY_STEP_MS: '5' }, true);
      const response = await agent.invoke(
        { ...request, workingDirectory: cwd, maxTotalTokens: 1_000_000 },
        new AbortController().signal,
      );
      assert.deepEqual(
        [response.usage.tokens.totalTokens, response.usage.tokens.precision],
        [3 * 10_000 + 105, 'reported'],
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
