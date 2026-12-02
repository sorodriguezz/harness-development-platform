// `claude-code`: the Claude Code CLI used as an external agent adapter (spec §13.5), reduced
// to tool-less inference and authenticated with the user's existing Claude subscription login.
//
// It is an external agent, not a governed API: HDP admits and accounts each CLI invocation,
// but cannot admit the individual model turns the CLI decides to run inside it. It therefore
// declares itself not strict-capable and only runs in `monitored` mode.
//
// Capabilities below were measured against Claude Code 2.1.333 on 2026-12-01 (see ADR-005).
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

export const CLAUDE_CODE_MAPPER = 'claude-code-cli/1';

const usageSchema = z.looseObject({
  input_tokens: z.number().int().min(0),
  output_tokens: z.number().int().min(0),
  cache_creation_input_tokens: z.number().int().min(0).default(0),
  cache_read_input_tokens: z.number().int().min(0).default(0),
  output_tokens_details: z.looseObject({ thinking_tokens: z.number().int().min(0) }).optional(),
});

const resultSchema = z.looseObject({
  type: z.literal('result'),
  is_error: z.boolean(),
  result: z.string().optional(),
  num_turns: z.number().int().min(0),
  usage: usageSchema,
  modelUsage: z.record(z.string(), z.unknown()).default({}),
  total_cost_usd: z.number().optional(),
  duration_ms: z.number().optional(),
  api_error_status: z.number().nullable().optional(),
  terminal_reason: z.string().optional(),
});

export type ClaudeCodeResult = z.infer<typeof resultSchema>;

export interface ClaudeCodeOptions {
  /** Command and leading arguments. Default: `['claude']`. Tests point it at a fake binary. */
  command?: string[];
  defaultModel?: string;
  /**
   * Reasoning effort passed to the CLI. Thinking tokens count as output: with a tight output
   * limit they can truncate a turn and make the CLI retry (3 turns measured). `low` keeps
   * small calls predictable; raise it in configuration for work that needs more reasoning.
   */
  effort?: 'low' | 'medium' | 'high';
  env?: NodeJS.ProcessEnv;
  /**
   * Agentic mode: the CLI may read and edit files in the working directory of the request.
   * That directory must be an isolated copy of a candidate. No shell or network tools.
   */
  agentic?: boolean;
}

const AGENTIC_TOOLS = 'Read,Edit,Write,Glob,Grep';

const DEFAULT_SYSTEM = 'You are a precise software engineering assistant. Answer concisely.';

export class ClaudeCodeAdapter implements ModelProvider {
  readonly id: string;
  readonly #agentic: boolean;
  readonly #command: string[];
  readonly #defaultModel: string;
  readonly #effort: string;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: ClaudeCodeOptions = {}) {
    this.#agentic = options.agentic ?? false;
    this.id = this.#agentic ? 'claude-code-agent' : 'claude-code';
    this.#command = options.command ?? ['claude'];
    this.#defaultModel = options.defaultModel ?? 'haiku';
    this.#effort = options.effort ?? 'low';
    this.#env = options.env ?? process.env;
  }

  capabilities(): AdapterCapabilities {
    return {
      usageReporting: 'full',
      preInferenceControl: 'none',
      outputLimit: 'partial',
      contextControl: 'partial',
      cancellation: 'partial',
      toolInterception: 'none',
      sandboxCompatibility: 'none',
      providerStateManagement: 'full',
      tokenCounting: 'estimated',
      deterministic: false,
      fixedOverheadTokens: 700,
      notes: [
        'usageReporting: the result reports aggregate input, cache, output and thinking tokens for the invocation.',
        'preInferenceControl: one invocation can run several model turns (4 observed when output was truncated); HDP admits the invocation, not each turn.',
        'outputLimit: CLAUDE_CODE_MAX_OUTPUT_TOKENS caps each turn, thinking included, but the CLI retries a truncated turn, so the invocation is not bounded by it.',
        'contextControl: about 650 input tokens are added by the CLI even with --system-prompt and no tools.',
        'cancellation: the process is killed; tokens already consumed are not reported.',
        'tokenCounting: no provider tokenizer without an API key; input is estimated before the call.',
        'Authenticates with the Claude subscription login. API key variables are not forwarded.',
        ...(this.#agentic
          ? [
              'Agentic mode: the CLI runs its own tool loop (Read, Edit, Write, Glob, Grep) inside the working directory. HDP does not intercept those tool calls; it inspects the resulting changes and reverts what is out of scope.',
            ]
          : []),
      ],
    };
  }

  async invoke(request: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse> {
    const model = request.model ?? this.#defaultModel;
    const args = [
      ...this.#command.slice(1),
      '-p',
      '--output-format',
      'json',
      '--system-prompt',
      request.system ?? DEFAULT_SYSTEM,
      '--tools',
      this.#agentic ? AGENTIC_TOOLS : '',
      ...(this.#agentic ? ['--permission-mode', 'acceptEdits'] : []),
      '--strict-mcp-config',
      '--safe-mode',
      '--disable-slash-commands',
      '--no-session-persistence',
      '--permission-prompts',
      'none',
      '--model',
      model,
      '--effort',
      request.effort ?? this.#effort,
    ];
    const started = performance.now();
    if (this.#agentic) {
      if (!request.workingDirectory) {
        throw new ProviderError('api-error', 'agentic mode needs an isolated working directory', {
          usageKnownZero: true,
        });
      }
      const stdout = await this.#run(args, request.workingDirectory, request, signal);
      return toResponse(parseResult(stdout), model, performance.now() - started);
    }
    // An empty directory: the CLI finds no project instructions, files or settings to load.
    const cwd = await mkdtemp(join(tmpdir(), 'hdp-claude-code-'));
    try {
      const stdout = await this.#run(args, cwd, request, signal);
      return toResponse(parseResult(stdout), model, performance.now() - started);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  #run(args: string[], cwd: string, request: ProviderRequest, signal: AbortSignal): Promise<string> {
    const env: NodeJS.ProcessEnv = {
      ...this.#env,
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(request.maxOutputTokens),
    };
    // Use the subscription login. With these set the CLI would bill an API account instead.
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;

    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new ProviderError('cancelled', 'cancelled before the CLI started', { usageKnownZero: true }));
        return;
      }
      const executable = this.#command[0] ?? 'claude';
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
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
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
      child.stdin?.end(request.prompt);
    });
  }
}

/** Parses the CLI result. A shape HDP does not recognize is an error, never a guess. */
export function parseResult(stdout: string): ClaudeCodeResult {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new ProviderError('unparseable-output', 'CLI output is not JSON', {
      details: { head: stdout.slice(0, 200) },
    });
  }
  const parsed = resultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProviderError(
      'format-changed',
      'CLI result does not match the expected format; usage cannot be trusted',
      {
        details: { issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) },
      },
    );
  }
  return parsed.data;
}

/**
 * Maps CLI usage to normalized usage without double counting: `input_tokens` is the uncached
 * part, cache creation and cache read are separate segments, and thinking tokens are a
 * breakdown of output.
 */
export function mapUsage(result: ClaudeCodeResult, wallTimeMs: number): ResourceUsage {
  const tokens = normalizeUsage({
    uncachedInputTokens: result.usage.input_tokens,
    cacheReadTokens: result.usage.cache_read_input_tokens,
    cacheWriteTokens: result.usage.cache_creation_input_tokens,
    outputTokens: result.usage.output_tokens,
    ...(result.usage.output_tokens_details
      ? { reasoningTokens: result.usage.output_tokens_details.thinking_tokens }
      : {}),
    source: 'provider',
    precision: 'reported',
  });
  const usage: ResourceUsage = {
    tokens,
    modelCalls: Math.max(1, result.num_turns),
    toolCalls: 0,
    wallTimeMs,
  };
  // Under a subscription this is a list-price equivalent, not an amount billed.
  if (result.total_cost_usd !== undefined) usage.estimatedCostUsd = result.total_cost_usd;
  return usage;
}

function toResponse(result: ClaudeCodeResult, requestedModel: string, wallTimeMs: number): ProviderResponse {
  const usage = mapUsage(result, wallTimeMs);
  const model = Object.keys(result.modelUsage)[0] ?? requestedModel;
  if (result.is_error) {
    const message = result.result ?? result.terminal_reason ?? 'CLI reported an error';
    const kind =
      result.api_error_status === 429 || /usage limit|rate limit/i.test(message)
        ? 'usage-limit'
        : 'api-error';
    const nothingConsumed = usage.tokens.totalTokens === 0 && Object.keys(result.modelUsage).length === 0;
    throw new ProviderError(kind, message, {
      usageKnownZero: nothingConsumed,
      // Tokens were spent even though the call failed: report them so they are settled.
      details: nothingConsumed
        ? {}
        : { response: { usage, rawUsage: result.usage, mapperVersion: CLAUDE_CODE_MAPPER } },
    });
  }
  return {
    text: result.result ?? '',
    model,
    usage,
    rawUsage: result.usage,
    mapperVersion: CLAUDE_CODE_MAPPER,
  };
}
