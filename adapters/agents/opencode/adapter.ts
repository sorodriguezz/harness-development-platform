// `opencode`: the OpenCode CLI (`opencode run --format json`) used as an external agent
// adapter (spec §13.5), with the models its subscription provides.
//
// Like every CLI it is an external agent: HDP admits and accounts each invocation, and the
// CLI decides how many model calls it makes inside it. It reports each step (one model call)
// as it ends, with its exact usage, so HDP can stop it between steps; it runs in `monitored`.
//
// Measured against OpenCode 2.4.3 on 2026-12-02 (see ADR-018).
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

export const OPENCODE_MAPPER = 'opencode-cli/1';

/**
 * What one model call of the CLI costs before any work: its own instructions and tools. A
 * call that only answered "ok" in an empty directory read 15,376 tokens (5,446 cached, 9,926
 * written to the cache), and the first call of an agent on a small repository, 15,419. Kept a
 * little under the least seen, because it is used as what a call costs at least.
 */
export const OPENCODE_CALL_OVERHEAD = 15_300;

const tokensSchema = z.looseObject({
  input: z.number().int().min(0),
  output: z.number().int().min(0),
  reasoning: z.number().int().min(0).default(0),
  cache: z.looseObject({
    read: z.number().int().min(0).default(0),
    write: z.number().int().min(0).default(0),
  }),
});
const stepFinishSchema = z.looseObject({
  type: z.literal('step_finish'),
  part: z.looseObject({ reason: z.string().optional(), tokens: tokensSchema }),
});
const textSchema = z.looseObject({
  type: z.literal('text'),
  part: z.looseObject({ text: z.string() }),
});
const errorSchema = z.looseObject({
  type: z.literal('error'),
  error: z.looseObject({ message: z.string().optional(), type: z.string().optional() }),
});

/**
 * What the CLI may do in a run of HDP, as a permission table given to it for that run only
 * (never written to a file of the project, where it would count as part of the change). The
 * agent edits the files of its copy; it has no shell, no network and no path outside it.
 */
export const permissionsFor = (agentic: boolean) => ({
  permission: {
    read: 'allow',
    edit: agentic ? 'allow' : 'deny',
    bash: 'deny',
    webfetch: 'deny',
    external_directory: 'deny',
  },
});

export type OpenCodeTokens = z.infer<typeof tokensSchema>;

export interface OpenCodeExecution {
  /** What the agent said last. */
  text: string;
  /** One entry per model call (step), in order. */
  steps: OpenCodeTokens[];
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

/** The usage of the step a line reports as finished. Undefined: something else. */
export function finishedStep(line: string): OpenCodeTokens | undefined {
  if (!line.includes('"step_finish"')) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = stepFinishSchema.safeParse(raw);
  return parsed.success ? parsed.data.part.tokens : undefined;
}

/** What a step read: the context that goes into the model, cached or not. */
export const readBy = (step: OpenCodeTokens): number => step.input + step.cache.read + step.cache.write;
const totalOf = (step: OpenCodeTokens): number => readBy(step) + step.output + step.reasoning;

/**
 * Reads what `opencode run --format json` printed. A shape HDP does not recognize is an
 * error, never a guess: usage that cannot be read cannot be trusted.
 */
export function parseExecution(stdout: string): OpenCodeExecution {
  const all = events(stdout);
  if (all.length === 0)
    throw new ProviderError('unparseable-output', 'CLI output is not a stream of JSON events', {
      details: { head: stdout.slice(0, 200) },
    });
  let text = '';
  const steps: OpenCodeTokens[] = [];
  for (const event of all) {
    const type = (event as { type?: unknown } | null)?.type;
    if (type === 'step_finish') {
      const parsed = stepFinishSchema.safeParse(event);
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
      steps.push(parsed.data.part.tokens);
    } else if (type === 'text') {
      const parsed = textSchema.safeParse(event);
      if (parsed.success) text = parsed.data.part.text;
    }
  }
  const failure = all.map((event) => errorSchema.safeParse(event)).findLast((result) => result.success);
  if (failure?.data) {
    const { message, type } = failure.data.error;
    const said = message ?? type ?? 'the CLI reported an error';
    // A step that finished before the error was charged; the step that failed was not reported.
    throw new ProviderError(
      /usage limit|rate limit|quota|too many requests/i.test(said) ? 'usage-limit' : 'api-error',
      said,
      steps.length
        ? { details: { response: { usage: observedUsage(steps, 0), mapperVersion: OPENCODE_MAPPER } } }
        : {},
    );
  }
  if (steps.length === 0)
    throw new ProviderError('unparseable-output', 'the CLI ended without reporting a result');
  return { text, steps };
}

/**
 * Maps the steps to normalized usage without double counting: `input` is the part that was
 * not cached, so the cache reads and writes are added to it. `reasoning` is NOT inside
 * `output`: in four of the eight measured steps that reported any, it was larger than
 * `output` (428 against 163, 545 against 157), so it is added to it.
 */
export function mapUsage(execution: OpenCodeExecution, wallTimeMs: number): ResourceUsage {
  return observedUsage(execution.steps, wallTimeMs, 'reported');
}

export function observedUsage(
  steps: OpenCodeTokens[],
  wallTimeMs: number,
  precision: 'reported' | 'estimated' = 'estimated',
): ResourceUsage {
  const sum = (pick: (step: OpenCodeTokens) => number) =>
    steps.reduce((total, step) => total + pick(step), 0);
  return {
    tokens: normalizeUsage({
      uncachedInputTokens: sum((step) => step.input),
      cacheReadTokens: sum((step) => step.cache.read),
      cacheWriteTokens: sum((step) => step.cache.write),
      outputTokens: sum((step) => step.output + step.reasoning),
      reasoningTokens: sum((step) => step.reasoning),
      source: 'provider',
      precision,
    }),
    modelCalls: Math.max(1, steps.length),
    toolCalls: 0,
    wallTimeMs,
  };
}

export interface OpenCodeOptions {
  /** Command and leading arguments. Default: `['opencode']`. Tests point it at a fake binary. */
  command?: string[];
  /** `provider/model`. The CLI's own default model can be gated by the account: name one. */
  defaultModel?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Agentic mode: the CLI may read and edit files in the working directory of the request. That directory must be an isolated copy of a candidate.
   */
  agentic?: boolean;
}

/** Variables that would make the CLI bill an account other than the user's subscription. */
const KEY_VARIABLES = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
];

export class OpenCodeAdapter implements ModelProvider {
  readonly id: string;
  readonly #agentic: boolean;
  readonly #command: string[];
  readonly #defaultModel: string | undefined;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: OpenCodeOptions = {}) {
    this.#agentic = options.agentic ?? false;
    this.id = this.#agentic ? 'opencode-agent' : 'opencode';
    this.#command = options.command ?? ['opencode'];
    this.#defaultModel = options.defaultModel;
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
      sandboxCompatibility: 'none',
      providerStateManagement: 'full',
      tokenCounting: 'estimated',
      deterministic: false,
      location: 'external',
      fixedOverheadTokens: OPENCODE_CALL_OVERHEAD,
      ...(this.#agentic ? { workspaceAgent: true } : {}),
      notes: [
        'usageReporting: the CLI reports the exact tokens of each step (one model call) as it ends: input, cache reads and writes, output and reasoning.',
        'preInferenceControl: HDP cannot hold a call back. It stops the process after the step in which the invocation would pass what the task allows, or whose next call, at least as large as the last, would.',
        'outputLimit: the CLI has no limit for the output of a call.',
        `contextControl: about ${OPENCODE_CALL_OVERHEAD} input tokens of its own instructions and tools go with every model call, most of them from the cache.`,
        'cancellation: the process is killed; the steps that finished are charged, the one running is not.',
        'sandboxCompatibility: none, and none is needed: the run gets a permission table that allows reading and, in agent mode, editing, and denies the shell, the network and paths outside the working directory. Only an isolated copy of the repository confines what it edits.',
        'The model is the one named in configuration: the default of the CLI can be gated by account settings HDP does not touch.',
        ...(this.#agentic
          ? [
              'Agentic mode: the CLI runs its own loop (reads and edits, without a shell) inside the working directory. HDP does not intercept them; it inspects the resulting changes and reverts what is out of scope.',
            ]
          : []),
      ],
    };
  }

  async invoke(request: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse> {
    const model = request.model ?? this.#defaultModel;
    if (!model)
      throw new ProviderError(
        'not-configured',
        'opencode needs a model: set agents.models.<provider>.default to provider/model (see `opencode models`)',
        { usageKnownZero: true },
      );
    const started = performance.now();
    const respond = (stdout: string): ProviderResponse => {
      const execution = parseExecution(stdout);
      return {
        text: execution.text,
        model,
        usage: mapUsage(execution, performance.now() - started),
        rawUsage: { steps: execution.steps },
        mapperVersion: OPENCODE_MAPPER,
      };
    };
    const prompt = request.system ? `${request.system}\n\n${request.prompt}` : request.prompt;
    const args = [
      ...this.#command.slice(1),
      'run',
      // A private server: the background one keeps the environment it was started with.
      '--standalone',
      '--format',
      'json',
      // Nothing of the session stays in the user's lists.
      '--archived',
      '-m',
      model,
      prompt,
    ];
    if (this.#agentic) {
      if (!request.workingDirectory)
        throw new ProviderError('api-error', 'agentic mode needs an isolated working directory', {
          usageKnownZero: true,
        });
      return respond(await this.#run(args, request.workingDirectory, request, signal, started));
    }
    // An empty directory: the CLI finds no project instructions or files to load.
    const cwd = await mkdtemp(join(tmpdir(), 'hdp-opencode-'));
    try {
      return respond(await this.#run(args, cwd, request, signal, started));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  #run(
    args: string[],
    cwd: string,
    request: ProviderRequest,
    signal: AbortSignal,
    started: number,
  ): Promise<string> {
    const env: NodeJS.ProcessEnv = {
      ...this.#env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(permissionsFor(this.#agentic)),
    };
    for (const name of KEY_VARIABLES) delete env[name];

    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new ProviderError('cancelled', 'cancelled before the CLI started', { usageKnownZero: true }));
        return;
      }
      const executable = this.#command[0] ?? 'opencode';
      let child: ChildProcess;
      try {
        child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
      const seen: OpenCodeTokens[] = [];
      let cutoff: { used: number; next: number } | undefined;
      let read = 0;
      const kill = () => {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2_000).unref();
      };
      const watch = () => {
        // Whole lines only: the rest waits for the chunk that completes it.
        for (let end = stdout.indexOf('\n', read); end >= 0; end = stdout.indexOf('\n', read)) {
          const line = stdout.slice(read, end);
          const step = finishedStep(line);
          read = end + 1;
          if (!step) continue;
          seen.push(step);
          const used = seen.reduce((total, item) => total + totalOf(item), 0);
          // A step that ended the agent has no next call. One that ended by calling tools is
          // followed by a call that reads at least all that this one did.
          if (/"reason":"stop"/.test(line)) continue;
          const next = used + readBy(step);
          if (!cutoff && request.maxTotalTokens !== undefined && next > request.maxTotalTokens) {
            cutoff = { used, next };
            kill();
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
      const onAbort = () => kill();
      signal.addEventListener('abort', onAbort, { once: true });
      child.on('spawn', () => {
        spawned = true;
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        signal.removeEventListener('abort', onAbort);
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
              : new ProviderError('cancelled', 'CLI process was cancelled', {
                  ...(seen.length
                    ? {
                        details: {
                          response: {
                            usage: observedUsage(seen, performance.now() - started),
                            mapperVersion: OPENCODE_MAPPER,
                          },
                        },
                      }
                    : {}),
                }),
          );
          return;
        }
        if (cutoff) {
          reject(
            new ProviderError(
              'budget-cutoff',
              `stopped after ${seen.length} model call(s): they had used ${cutoff.used} tokens, and the next, at ${cutoff.next - cutoff.used} or more, would pass the ${request.maxTotalTokens} the task allowed this call`,
              {
                details: {
                  response: {
                    usage: observedUsage(seen, performance.now() - started),
                    rawUsage: { steps: seen },
                    mapperVersion: OPENCODE_MAPPER,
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
    });
  }
}
