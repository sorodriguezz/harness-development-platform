// `codex`: the Codex CLI (`codex exec`) used as an external agent adapter (spec §13.5),
// authenticated with the ChatGPT subscription login of the user.
//
// Like every CLI it is an external agent, not a governed API: HDP admits and accounts each
// invocation, and the CLI decides how many model calls it makes inside it. It reports what
// the invocation used only when it ends, so it declares itself not strict-capable and runs
// in `monitored` mode.
//
// Measured against codex-cli 0.172.0 on 2026-12-02 (see ADR-018).
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

export const CODEX_MAPPER = 'codex-cli/1';

/**
 * What one model call of the CLI costs before any work: its own instructions and tools.
 * A call that only answered "ok" in an empty directory reported 18,379 input tokens; four
 * calls of an agent on a small repository, 19,186 each. Kept a little under the least seen,
 * because it is used as what a call costs at least.
 */
export const CODEX_CALL_OVERHEAD = 18_300;

const usageSchema = z.looseObject({
  /** Everything the model read, cached or not. */
  input_tokens: z.number().int().min(0),
  /** The part of `input_tokens` that was read from the cache. */
  cached_input_tokens: z.number().int().min(0).default(0),
  output_tokens: z.number().int().min(0),
  /** The part of `output_tokens` that was reasoning. */
  reasoning_output_tokens: z.number().int().min(0).optional(),
});

export type CodexUsage = z.infer<typeof usageSchema>;

const completedSchema = z.looseObject({ type: z.literal('turn.completed'), usage: usageSchema });
const failedSchema = z.looseObject({
  type: z.literal('turn.failed'),
  error: z.looseObject({ message: z.string() }),
});
const errorSchema = z.looseObject({ type: z.literal('error'), message: z.string() });
const itemSchema = z.looseObject({
  type: z.enum(['item.started', 'item.updated', 'item.completed']),
  item: z.looseObject({ id: z.string(), type: z.string(), text: z.string().optional() }),
});

/** Items that are the model speaking or thinking. Every other item is a step it took. */
const NOT_A_STEP = new Set(['agent_message', 'reasoning', 'todo_list', 'error']);

export interface CodexExecution {
  /** The last thing the agent said. */
  text: string;
  usage: CodexUsage;
  /** Commands, file changes and tool calls it completed. */
  steps: number;
}

function events(stdout: string): unknown[] {
  const found: unknown[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trimStart().startsWith('{')) continue;
    try {
      found.push(JSON.parse(line));
    } catch {
      // A line cut short by a kill: nothing to read in it.
    }
  }
  return found;
}

const typeOf = (event: unknown) =>
  typeof event === 'object' && event !== null ? (event as { type?: unknown }).type : undefined;

/** A step the agent completed, by the line that reports it. Undefined: something else. */
export function completedStep(line: string): string | undefined {
  if (!line.includes('"item.completed"')) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = itemSchema.safeParse(raw);
  if (!parsed.success || parsed.data.type !== 'item.completed') return undefined;
  return NOT_A_STEP.has(parsed.data.item.type) ? undefined : parsed.data.item.id;
}

/**
 * Reads what `codex exec --json` printed. A shape HDP does not recognize is an error, never
 * a guess: usage that cannot be read cannot be trusted.
 */
export function parseExecution(stdout: string): CodexExecution {
  const all = events(stdout);
  if (all.length === 0)
    throw new ProviderError('unparseable-output', 'CLI output is not a stream of JSON events', {
      details: { head: stdout.slice(0, 200) },
    });
  let text = '';
  const steps = new Set<string>();
  for (const event of all) {
    const item = itemSchema.safeParse(event);
    if (!item.success || item.data.type !== 'item.completed') continue;
    if (item.data.item.type === 'agent_message') text = item.data.item.text ?? '';
    else if (!NOT_A_STEP.has(item.data.item.type)) steps.add(item.data.item.id);
  }
  const end = all.findLast((event) => typeOf(event) === 'turn.completed');
  if (end) {
    const parsed = completedSchema.safeParse(end);
    if (!parsed.success)
      throw new ProviderError(
        'format-changed',
        'CLI result does not match the expected format; usage cannot be trusted',
        {
          details: {
            issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
          },
        },
      );
    return { text, usage: parsed.data.usage, steps: steps.size };
  }
  const failed = all.map((event) => failedSchema.safeParse(event)).findLast((result) => result.success);
  const error = all.map((event) => errorSchema.safeParse(event)).findLast((result) => result.success);
  const message = failed?.data?.error.message ?? error?.data?.message;
  if (message !== undefined) {
    // The CLI does not say what a failed turn used. It may be nothing or a whole turn.
    throw new ProviderError(
      /usage limit|rate limit|quota|too many requests/i.test(message) ? 'usage-limit' : 'api-error',
      message,
    );
  }
  throw new ProviderError('unparseable-output', 'the CLI ended without reporting a result');
}

/**
 * Maps CLI usage to normalized usage without double counting: `input_tokens` already holds
 * the cached part, and reasoning is a breakdown of output. `cache_write_input_tokens` was 0
 * in every run measured: it stays in the raw usage and is not added on a guess.
 */
export function mapUsage(execution: CodexExecution, wallTimeMs: number): ResourceUsage {
  const { usage } = execution;
  return {
    tokens: normalizeUsage({
      uncachedInputTokens: Math.max(0, usage.input_tokens - usage.cached_input_tokens),
      cacheReadTokens: Math.min(usage.cached_input_tokens, usage.input_tokens),
      cacheWriteTokens: 0,
      outputTokens: usage.output_tokens,
      ...(usage.reasoning_output_tokens !== undefined
        ? { reasoningTokens: usage.reasoning_output_tokens }
        : {}),
      source: 'provider',
      precision: 'reported',
    }),
    // The CLI does not count its model calls: one after every step, and the one that ends.
    modelCalls: execution.steps + 1,
    toolCalls: 0,
    wallTimeMs,
  };
}

/**
 * What every call of an invocation reads at least: what the CLI sends on its own and the
 * prompt it was given, which it sends again each time. Four characters a token, so that the
 * figure errs on the low side.
 */
export function tokensPerCall(request: Pick<ProviderRequest, 'system' | 'prompt'>): number {
  return CODEX_CALL_OVERHEAD + Math.ceil(((request.system?.length ?? 0) + request.prompt.length) / 4);
}

/**
 * What an invocation stopped half way used, at least: the calls it is known to have made,
 * each at what a call reads before any work. The CLI reports nothing when it is killed.
 */
export function estimatedUsage(calls: number, perCall: number, wallTimeMs: number): ResourceUsage {
  return {
    tokens: normalizeUsage({
      uncachedInputTokens: 0,
      cacheReadTokens: calls * perCall,
      cacheWriteTokens: 0,
      outputTokens: 0,
      source: 'provider',
      precision: 'estimated',
    }),
    modelCalls: Math.max(1, calls),
    toolCalls: 0,
    wallTimeMs,
  };
}

export interface CodexOptions {
  /** Command and leading arguments. Default: `['codex']`. Tests point it at a fake binary. */
  command?: string[];
  /** Without it the CLI uses the model of its own defaults. */
  defaultModel?: string;
  effort?: 'low' | 'medium' | 'high';
  env?: NodeJS.ProcessEnv;
  /**
   * Agentic mode: the CLI may read, run commands and edit files in the working directory of
   * the request. That directory must be an isolated copy of a candidate.
   */
  agentic?: boolean;
}

export class CodexAdapter implements ModelProvider {
  readonly id: string;
  readonly #agentic: boolean;
  readonly #command: string[];
  readonly #defaultModel: string | undefined;
  readonly #effort: string;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: CodexOptions = {}) {
    this.#agentic = options.agentic ?? false;
    this.id = this.#agentic ? 'codex-agent' : 'codex';
    this.#command = options.command ?? ['codex'];
    this.#defaultModel = options.defaultModel;
    this.#effort = options.effort ?? 'low';
    this.#env = options.env ?? process.env;
  }

  capabilities(): AdapterCapabilities {
    return {
      usageReporting: 'partial',
      preInferenceControl: 'none',
      outputLimit: 'none',
      contextControl: 'none',
      cancellation: 'partial',
      toolInterception: 'none',
      sandboxCompatibility: 'partial',
      providerStateManagement: 'full',
      tokenCounting: 'estimated',
      deterministic: false,
      location: 'external',
      fixedOverheadTokens: CODEX_CALL_OVERHEAD,
      ...(this.#agentic ? { workspaceAgent: true } : {}),
      notes: [
        'usageReporting: the CLI reports input, cached input, output and reasoning tokens of the invocation when it ends, and nothing if it is stopped before.',
        `preInferenceControl: one invocation makes as many model calls as the CLI decides, and it does not report them one by one. HDP sees the steps it completes (commands, file changes) and stops it when the calls those steps imply, at ${CODEX_CALL_OVERHEAD} tokens and the prompt each, would pass what the task still allows. It is the least it can have used, not a count: the CLI makes calls that leave no step, so it can end over the limit, and that is known when it reports.`,
        'outputLimit: the CLI has no limit for the output of a call.',
        `contextControl: about ${CODEX_CALL_OVERHEAD} input tokens of its own instructions and tools go with every model call, most of them read from the cache.`,
        'cancellation: the process is killed. What it had used is then not reported.',
        'sandboxCompatibility: the CLI confines the commands of the model with its own sandbox: no writes outside the working directory and no network. It can read what this user can read.',
        'tokenCounting: no provider tokenizer; input is estimated before the call.',
        'Authenticates with the ChatGPT subscription login. API key variables are not forwarded, and the configuration and rules of the user are not loaded.',
        ...(this.#agentic
          ? [
              'Agentic mode: the CLI runs its own loop (shell commands and file edits) inside the working directory. HDP does not intercept them; it inspects the resulting changes and reverts what is out of scope.',
            ]
          : []),
      ],
    };
  }

  async invoke(request: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse> {
    const model = request.model ?? this.#defaultModel;
    const started = performance.now();
    const args = (cwd: string) => [
      ...this.#command.slice(1),
      'exec',
      // One line per event, so that steps are seen while they happen.
      '--json',
      // Nothing of the session stays on disk, and nothing of the user shapes it.
      '--ephemeral',
      '--ignore-user-config',
      '--ignore-rules',
      '--skip-git-repo-check',
      '--sandbox',
      this.#agentic ? 'workspace-write' : 'read-only',
      '-c',
      `model_reasoning_effort="${request.effort ?? this.#effort}"`,
      ...(model ? ['--model', model] : []),
      '--cd',
      cwd,
      // The prompt comes on the standard input.
      '-',
    ];
    const respond = (stdout: string): ProviderResponse => {
      const execution = parseExecution(stdout);
      return {
        text: execution.text,
        model: model ?? 'codex-default',
        usage: mapUsage(execution, performance.now() - started),
        rawUsage: execution.usage,
        mapperVersion: CODEX_MAPPER,
      };
    };
    if (this.#agentic) {
      if (!request.workingDirectory) {
        throw new ProviderError('api-error', 'agentic mode needs an isolated working directory', {
          usageKnownZero: true,
        });
      }
      return respond(
        await this.#run(args(request.workingDirectory), request.workingDirectory, request, signal),
      );
    }
    // An empty directory: the CLI finds no project instructions or files to load.
    const cwd = await mkdtemp(join(tmpdir(), 'hdp-codex-'));
    try {
      return respond(await this.#run(args(cwd), cwd, request, signal));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  #run(args: string[], cwd: string, request: ProviderRequest, signal: AbortSignal): Promise<string> {
    const env: NodeJS.ProcessEnv = { ...this.#env };
    // Use the subscription login. With these set the CLI would bill an API account instead.
    delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;

    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new ProviderError('cancelled', 'cancelled before the CLI started', { usageKnownZero: true }));
        return;
      }
      const executable = this.#command[0] ?? 'codex';
      let child: ChildProcess;
      try {
        child = spawn(executable, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (error) {
        reject(
          new ProviderError('binary-not-found', `cannot start ${executable}: ${(error as Error).message}`, {
            usageKnownZero: true,
          }),
        );
        return;
      }
      let stdout = '';
      let stderr = '';
      let spawned = false;
      const started = performance.now();
      const steps = new Set<string>();
      const perCall = tokensPerCall(request);
      let cutoff: { calls: number } | undefined;
      let read = 0;
      const watch = () => {
        // Whole lines only: the rest waits for the chunk that completes it.
        for (let end = stdout.indexOf('\n', read); end >= 0; end = stdout.indexOf('\n', read)) {
          const step = completedStep(stdout.slice(read, end));
          read = end + 1;
          if (!step) continue;
          steps.add(step);
          // A step is the answer to one call, and the next call starts as soon as it ends.
          const next = (steps.size + 1) * perCall;
          if (!cutoff && request.maxTotalTokens !== undefined && next > request.maxTotalTokens) {
            cutoff = { calls: steps.size };
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 2_000).unref();
          }
        }
      };
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        watch();
      });
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      const onAbort = () => {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2_000).unref();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      child.on('spawn', () => {
        spawned = true;
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        signal.removeEventListener('abort', onAbort);
        // The process never ran, so it cannot have consumed anything.
        reject(
          new ProviderError(
            error.code === 'ENOENT' ? 'binary-not-found' : 'api-error',
            `cannot run ${executable}: ${error.message}`,
            { usageKnownZero: !spawned },
          ),
        );
      });
      child.on('close', () => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          reject(
            signal.reason instanceof ProviderError
              ? signal.reason
              : new ProviderError('cancelled', 'CLI process was cancelled'),
          );
          return;
        }
        // Stopped here, and the CLI had not finished by itself in the meantime.
        if (cutoff && !stdout.includes('"turn.completed"')) {
          reject(
            new ProviderError(
              'budget-cutoff',
              `stopped after ${cutoff.calls} step(s): one more model call, at ${perCall} tokens or more each, would pass the ${request.maxTotalTokens} the task allowed this call`,
              {
                details: {
                  response: {
                    usage: estimatedUsage(cutoff.calls, perCall, performance.now() - started),
                    rawUsage: { estimatedFrom: { steps: cutoff.calls, tokensPerCall: perCall } },
                    mapperVersion: CODEX_MAPPER,
                  },
                },
              },
            ),
          );
          return;
        }
        if (stdout.trim().length === 0) {
          reject(
            new ProviderError(
              'unparseable-output',
              `CLI produced no result${stderr ? `: ${stderr.trim().slice(0, 300)}` : ''}`,
            ),
          );
          return;
        }
        resolve(stdout);
      });
      child.stdin?.on('error', () => {});
      // The CLI takes no system prompt: what HDP asks of the model goes first in the prompt.
      child.stdin?.end(request.system ? `${request.system}\n\n${request.prompt}` : request.prompt);
    });
  }
}
