import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProviderError, type ProviderRequest } from '../../../core/contracts/index.ts';
import { missingForStrict } from '../../../economics/inference-gateway/index.ts';
import {
  ClaudeCodeAdapter,
  mapUsage,
  observedTurn,
  observedUsage,
  parseResult,
  parseStream,
} from './adapter.ts';

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const FAKE = fileURLToPath(new URL('../../../tests/support/fake-claude.ts', import.meta.url));

const request: ProviderRequest = {
  system: 'be terse',
  prompt: 'say ok',
  maxOutputTokens: 64,
  timeoutMs: 10_000,
  model: 'haiku',
};

function adapter(mode: string, env: NodeJS.ProcessEnv = {}) {
  return new ClaudeCodeAdapter({
    command: [process.execPath, FAKE],
    env: { ...process.env, ...env, FAKE_CLAUDE_MODE: mode },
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

describe('claude-code result contract (captured from Claude Code 2.1.333)', () => {
  it('maps usage without double counting: uncached + cache write + cache read + output', () => {
    const result = parseResult(fixture('result-success.json'));
    const usage = mapUsage(result, 10);
    assert.deepEqual(
      [
        usage.tokens.uncachedInputTokens,
        usage.tokens.cacheWriteTokens,
        usage.tokens.cacheReadTokens,
        usage.tokens.outputTokens,
      ],
      [2, 656, 0, 4],
    );
    assert.equal(usage.tokens.totalInputTokens, 658);
    assert.equal(usage.tokens.totalTokens, 662);
    assert.equal(usage.tokens.reasoningTokens, 0);
    assert.deepEqual(
      [usage.tokens.source, usage.tokens.precision, usage.modelCalls],
      ['provider', 'reported', 1],
    );
  });

  it('counts every model turn the CLI ran inside one invocation', () => {
    const usage = mapUsage(parseResult(fixture('result-multi-turn-error.json')), 10);
    assert.equal(usage.modelCalls, 4);
    assert.equal(usage.tokens.totalTokens, 14 + 2420 + 858 + 160);
  });

  it('rejects output that is not JSON and output whose shape changed', () => {
    assert.throws(
      () => parseResult('not json'),
      (error: unknown) => error instanceof ProviderError && error.kind === 'unparseable-output',
    );
    assert.throws(
      () => parseResult(JSON.stringify({ type: 'result', is_error: false, tokens: {} })),
      (error: unknown) =>
        error instanceof ProviderError && error.kind === 'format-changed' && !error.usageKnownZero,
    );
  });

  it('declares itself unable to honour strict budgets', () => {
    const missing = missingForStrict(new ClaudeCodeAdapter().capabilities());
    assert.deepEqual(missing, [
      'preInferenceControl',
      'outputLimit',
      'contextControl',
      'cancellation',
      'tokenCounting',
    ]);
  });
});

describe('claude-code adapter process handling', () => {
  it('returns text and reported usage on success', async () => {
    const response = await adapter('success').invoke(request, new AbortController().signal);
    assert.equal(response.text, 'ok');
    assert.equal(response.model, 'claude-haiku-5-5');
    assert.equal(response.usage.tokens.totalTokens, 662);
    assert.equal(response.mapperVersion, 'claude-code-cli/1');
  });

  it('runs tool-less, in an empty directory, with the subscription login and the output cap', async () => {
    const response = await adapter('echo', {
      ANTHROPIC_API_KEY: 'sk-should-not-leak',
      ANTHROPIC_AUTH_TOKEN: 'x',
    }).invoke(request, new AbortController().signal);
    const seen = JSON.parse(response.text) as {
      prompt: string;
      args: string[];
      hasApiKey: boolean;
      maxOutputTokens: string;
      cwdEntries: number;
    };
    assert.equal(seen.prompt, 'say ok');
    assert.equal(seen.hasApiKey, false, 'API key variables must not reach the CLI');
    assert.equal(seen.maxOutputTokens, '64');
    assert.equal(seen.cwdEntries, 0, 'the CLI must start in an empty directory');
    assert.equal(seen.args[seen.args.indexOf('--tools') + 1], '', 'built-in tools must be disabled');
    for (const flag of [
      '-p',
      '--strict-mcp-config',
      '--safe-mode',
      '--disable-slash-commands',
      '--no-session-persistence',
    ]) {
      assert.ok(seen.args.includes(flag), `missing ${flag}`);
    }
    assert.ok(!seen.args.includes('--bare'), '--bare would force API key auth');
    assert.equal(seen.args[seen.args.indexOf('--system-prompt') + 1], 'be terse');
    assert.equal(seen.args[seen.args.indexOf('--effort') + 1], 'low');
  });

  it('reports the tokens spent by a failed multi-turn invocation', async () => {
    const error = await failure(adapter('multi-turn-error').invoke(request, new AbortController().signal));
    assert.equal(error.kind, 'api-error');
    assert.equal(error.usageKnownZero, false);
    const reported = error.details.response as {
      usage: { tokens: { totalTokens: number }; modelCalls: number };
    };
    assert.deepEqual([reported.usage.tokens.totalTokens, reported.usage.modelCalls], [3452, 4]);
  });

  it('knows nothing was consumed when the model was rejected before any inference', async () => {
    const error = await failure(adapter('unrecognized-model').invoke(request, new AbortController().signal));
    assert.deepEqual([error.kind, error.usageKnownZero], ['api-error', true]);
  });

  it('treats unreadable or changed output as unknown usage, never as zero', async () => {
    for (const [mode, kind] of [
      ['garbage', 'unparseable-output'],
      ['format-changed', 'format-changed'],
      ['silent', 'unparseable-output'],
    ] as const) {
      const error = await failure(adapter(mode).invoke(request, new AbortController().signal));
      assert.deepEqual([error.kind, error.usageKnownZero], [kind, false], mode);
    }
  });

  it('kills the process on cancellation and leaves usage unknown', async () => {
    const controller = new AbortController();
    const pending = adapter('hang').invoke(request, controller.signal);
    setTimeout(() => controller.abort(), 300);
    const error = await failure(pending);
    assert.deepEqual([error.kind, error.usageKnownZero], ['cancelled', false]);
  });

  it('knows nothing was consumed when the binary does not exist', async () => {
    const missing = new ClaudeCodeAdapter({ command: ['/nonexistent/claude-binary'] });
    const error = await failure(missing.invoke(request, new AbortController().signal));
    assert.deepEqual([error.kind, error.usageKnownZero], ['binary-not-found', true]);
  });
});

describe('claude-code stream of turns (captured from Claude Code 2.1.334)', () => {
  const stream = fixture('stream-agentic.jsonl');

  it('reads the result of an invocation from the last line of its stream', () => {
    const result = parseStream(stream);
    assert.equal(result.num_turns, 2);
    const usage = mapUsage(result, 10);
    assert.deepEqual(
      [
        usage.tokens.uncachedInputTokens,
        usage.tokens.cacheWriteTokens,
        usage.tokens.cacheReadTokens,
        usage.tokens.outputTokens,
        usage.modelCalls,
      ],
      [4, 4207, 3911, 179, 2],
    );
  });

  it('sees each turn while it happens: its input exactly, its output at least', () => {
    const turns = stream.split('\n').flatMap((line) => observedTurn(line) ?? []);
    assert.deepEqual(
      turns.map((turn) => [turn.id, turn.inputTokens, turn.cacheWriteTokens, turn.cacheReadTokens]),
      [
        ['msg_0001', 2, 3911, 0],
        ['msg_0002', 2, 296, 3911],
      ],
    );
    const observed = observedUsage(turns, 10);
    const reported = mapUsage(parseStream(stream), 10);
    // What the turns read is what the invocation reports at the end. What they wrote is
    // reported when each begins, so it is a lower bound.
    assert.equal(observed.tokens.totalInputTokens, reported.tokens.totalInputTokens);
    assert.ok(observed.tokens.outputTokens <= reported.tokens.outputTokens);
    assert.deepEqual([observed.modelCalls, observed.tokens.precision], [2, 'estimated']);
    for (const line of ['', 'not json', '{"type":"user"}', '{"type":"assistant","message":{"id":"x"}}'])
      assert.equal(observedTurn(line), undefined, line);
  });

  it('a stream that ends without a result is not an answer, and a result alone still is one', () => {
    const events = stream.split('\n').slice(0, 2).join('\n');
    assert.throws(
      () => parseStream(events),
      (error: unknown) => error instanceof ProviderError && error.kind === 'unparseable-output',
    );
    assert.equal(parseStream(fixture('result-success.json').replaceAll('\n', '')).num_turns, 1);
  });

  it('runs a real stream through the process and returns what the invocation reports', async () => {
    const response = await adapter('stream').invoke(request, new AbortController().signal);
    assert.match(response.text, /note\.txt/);
    assert.deepEqual(
      [response.usage.tokens.totalTokens, response.usage.modelCalls],
      [4 + 4207 + 3911 + 179, 2],
    );
  });
});

describe('claude-code agent: an invocation is stopped between turns', () => {
  const agent = (turns: number) =>
    new ClaudeCodeAdapter({
      agentic: true,
      command: [process.execPath, FAKE],
      env: {
        ...process.env,
        FAKE_CLAUDE_MODE: 'turns',
        FAKE_CLAUDE_TURNS: String(turns),
        FAKE_CLAUDE_TURN_TOKENS: '4000',
      },
    });
  const inCopy = async (body: (cwd: string) => Promise<void>) => {
    const cwd = mkdtempSync(join(tmpdir(), 'hdp-claude-turns-'));
    try {
      await body(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };

  it('stops the CLI at the first turn that reaches what the call is allowed, and reports the turns seen', () =>
    inCopy(async (cwd) => {
      const error = await failure(
        agent(8).invoke(
          { ...request, workingDirectory: cwd, maxTotalTokens: 9_000 },
          new AbortController().signal,
        ),
      );
      assert.equal(error.kind, 'budget-cutoff');
      assert.equal(error.usageKnownZero, false);
      assert.match(
        error.message,
        /stopped after 3 model turn\(s\): they had used 12000 tokens, and the task allowed this call 9000/,
      );
      const reported = (
        error.details as {
          response: { usage: ReturnType<typeof observedUsage>; rawUsage: { observedTurns: unknown[] } };
        }
      ).response;
      // Three turns of 4,000 tokens, each reported in two lines and counted once.
      assert.deepEqual(
        [reported.usage.tokens.totalTokens, reported.usage.modelCalls, reported.usage.tokens.precision],
        [12_000, 3, 'estimated'],
      );
      assert.equal(reported.rawUsage.observedTurns.length, 3);
      // The agent got as far as its third turn, and no further than the one after.
      assert.equal(existsSync(join(cwd, 'turn-3.txt')), true);
      assert.equal(existsSync(join(cwd, 'turn-5.txt')), false);
    }));

  it('lets it finish when it stays within what it is allowed, or when nothing limits it', () =>
    inCopy(async (cwd) => {
      const within = await agent(2).invoke(
        { ...request, workingDirectory: cwd, maxTotalTokens: 9_000 },
        new AbortController().signal,
      );
      assert.equal(within.usage.modelCalls, 2);
      assert.equal(within.usage.tokens.precision, 'reported');
      const unlimited = await agent(4).invoke(
        { ...request, workingDirectory: cwd },
        new AbortController().signal,
      );
      assert.equal(unlimited.usage.modelCalls, 4);
      assert.equal(existsSync(join(cwd, 'turn-4.txt')), true);
    }));
});
