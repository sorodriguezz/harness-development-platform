// `agy`: the Antigravity CLI (`agy -p … --output-format stream-json`) used as an external
// agent adapter (spec §13.5), with the Gemini models its subscription provides.
//
// An external agent: HDP admits and accounts each invocation; the CLI decides how many model
// calls it makes inside it. It reports the exact usage of each model call as its response
// ends, so HDP can stop it between calls; it runs in `monitored`.
//
// Measured against agy 1.5.22 on 2026-12-02 (see ADR-018).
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

export const AGY_MAPPER = 'agy-cli/1';

/**
 * What one model call of the CLI costs before any work: its own instructions and tools. A call
 * that only answered "ok" in an empty directory read 10,647 tokens. Kept a little under.
 */
export const AGY_CALL_OVERHEAD = 10_500;

const usageSchema = z.looseObject({
  input_tokens: z.number().int().min(0),
  output_tokens: z.number().int().min(0),
  thinking_tokens: z.number().int().min(0).default(0),
  cache_read_tokens: z.number().int().min(0).default(0),
});
const stepSchema = z.looseObject({
  event: z.literal('step_update'),
  step_update: z.looseObject({
    state: z.string(),
    step_type: z.string(),
    usage: usageSchema.optional(),
    tool_name: z.string().optional(),
  }),
});
const resultSchema = z.looseObject({
  event: z.literal('result'),
  result: z.looseObject({
    status: z.string(),
    response: z.string().optional(),
    error: z.unknown().optional(),
    usage: usageSchema.optional(),
  }),
});
const initSchema = z.looseObject({
  event: z.literal('init'),
  init: z.looseObject({ model: z.string().optional() }),
});

export type AgyUsage = z.infer<typeof usageSchema>;

export interface AgyExecution {
  text: string;
  model: string | undefined;
  /** One entry per model call, in order. */
  calls: AgyUsage[];
  /** What the CLI reports for the whole invocation. */
  reported: AgyUsage | undefined;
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

/** The usage of the model call a line reports as finished. Undefined: something else. */
export function finishedCall(line: string): AgyUsage | undefined {
  if (!line.includes('"usage"') || !line.includes('agent_response')) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = stepSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const { state, step_type: type, usage } = parsed.data.step_update;
  return state === 'DONE' && type === 'agent_response' ? usage : undefined;
}

/** Whether a line reports that the agent started a tool: another model call will follow. */
export function startedTool(line: string): boolean {
  if (!line.includes('"step_type":"tool"') || !line.includes('"ACTIVE"')) return false;
  try {
    const parsed = stepSchema.safeParse(JSON.parse(line));
    return (
      parsed.success &&
      parsed.data.step_update.state === 'ACTIVE' &&
      parsed.data.step_update.step_type === 'tool'
    );
  } catch {
    return false;
  }
}

/** What a call read: the context that goes into the model, cached or not. */
export const readBy = (call: AgyUsage): number => call.input_tokens + call.cache_read_tokens;
const totalOf = (call: AgyUsage): number => readBy(call) + call.output_tokens;

/**
 * Reads what `agy -p --output-format stream-json` printed. A shape HDP does not recognize is an
 * error, never a guess: usage that cannot be read cannot be trusted.
 */
export function parseExecution(stdout: string): AgyExecution {
  const all = events(stdout);
  if (all.length === 0)
    throw new ProviderError('unparseable-output', 'CLI output is not a stream of JSON events', {
      details: { head: stdout.slice(0, 200) },
    });
  const calls: AgyUsage[] = [];
  let model: string | undefined;
  let result: z.infer<typeof resultSchema>['result'] | undefined;
  for (const event of all) {
    const kind = (event as { event?: unknown } | null)?.event;
    if (kind === 'init') {
      const parsed = initSchema.safeParse(event);
      if (parsed.success) model = parsed.data.init.model;
    } else if (kind === 'step_update') {
      const step = (event as { step_update?: { step_type?: unknown; state?: unknown; usage?: unknown } })
        .step_update;
      if (step?.step_type === 'agent_response' && step.state === 'DONE' && step.usage !== undefined) {
        const parsed = usageSchema.safeParse(step.usage);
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
        calls.push(parsed.data);
      }
    } else if (kind === 'result') {
      const parsed = resultSchema.safeParse(event);
      if (!parsed.success)
        throw new ProviderError('format-changed', 'CLI result does not match the expected format', {
          details: {
            issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
          },
        });
      result = parsed.data.result;
    }
  }
  if (!result) throw new ProviderError('unparseable-output', 'the CLI ended without reporting a result');
  if (result.status !== 'SUCCESS') {
    const said =
      typeof result.error === 'string'
        ? result.error
        : result.error
          ? JSON.stringify(result.error)
          : `the CLI ended with status ${result.status}`;
    // What the calls that finished used was spent.
    throw new ProviderError(
      /usage limit|quota|rate limit|resource exhausted|too many requests|limit remaining/i.test(said)
        ? 'usage-limit'
        : 'api-error',
      said.slice(0, 500),
      calls.length
        ? { details: { response: { usage: observedUsage(calls, 0), mapperVersion: AGY_MAPPER } } }
        : {},
    );
  }
  if (calls.length === 0 && !result.usage)
    throw new ProviderError('unparseable-output', 'the CLI reported no usage');
  return { text: result.response ?? '', model, calls, reported: result.usage };
}

/**
 * Maps usage without double counting: `input_tokens` is what was not read from the cache, and
 * `total_tokens` leaves the cache reads out, so they are added back. Thinking is a part of
 * `output_tokens` (1,089 of 1,186 in a run that only had to think), not an addition to it.
 */
export function mapUsage(execution: AgyExecution, wallTimeMs: number): ResourceUsage {
  const reported = execution.reported;
  const calls = Math.max(1, execution.calls.length);
  return reported
    ? usageOf([reported], calls, wallTimeMs, 'reported')
    : observedUsage(execution.calls, wallTimeMs, 'estimated');
}

function usageOf(
  parts: AgyUsage[],
  modelCalls: number,
  wallTimeMs: number,
  precision: 'reported' | 'estimated',
): ResourceUsage {
  const sum = (pick: (part: AgyUsage) => number) => parts.reduce((total, part) => total + pick(part), 0);
  return {
    tokens: normalizeUsage({
      uncachedInputTokens: sum((part) => part.input_tokens),
      cacheReadTokens: sum((part) => part.cache_read_tokens),
      outputTokens: sum((part) => part.output_tokens),
      reasoningTokens: sum((part) => part.thinking_tokens),
      source: 'provider',
      precision,
    }),
    modelCalls,
    toolCalls: 0,
    wallTimeMs,
  };
}

export function observedUsage(
  calls: AgyUsage[],
  wallTimeMs: number,
  precision: 'reported' | 'estimated' = 'estimated',
): ResourceUsage {
  return usageOf(calls, Math.max(1, calls.length), wallTimeMs, precision);
}

/**
 * What the CLI may do in a run of HDP, given to it for that run only with `--settings` (never
 * saved, never a file of the project). The agent edits the files of its copy; it has no shell.
 * It can still search the web with a tool no rule names (L-159).
 */
export const settingsFor = (agentic: boolean): string =>
  JSON.stringify({
    permissions: { deny: ['command(*)', 'read_url(*)', ...(agentic ? [] : ['write_file(*)'])] },
  });

export interface AgyOptions {
  /** Command and leading arguments. Default: `['agy']`. Tests point it at a fake binary. */
  command?: string[];
  /** `agy models` lists them. Without one, the CLI uses its own default. */
  defaultModel?: string;
  effort?: 'low' | 'medium' | 'high';
  env?: NodeJS.ProcessEnv;
  /**
   * Agentic mode: the CLI may read and edit files in the working directory of the request.
   * That directory must be an isolated copy of a candidate.
   */
  agentic?: boolean;
}

/** Variables that would make the CLI bill an account other than the user's subscription. */
const KEY_VARIABLES = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'];

export class AgyAdapter implements ModelProvider {
  readonly id: string;
  readonly #agentic: boolean;
  readonly #command: string[];
  readonly #defaultModel: string | undefined;
  readonly #effort: 'low' | 'medium' | 'high' | undefined;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: AgyOptions = {}) {
    this.#agentic = options.agentic ?? false;
    this.id = this.#agentic ? 'agy-agent' : 'agy';
    this.#command = options.command ?? ['agy'];
    this.#defaultModel = options.defaultModel;
    this.#effort = options.effort;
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
      fixedOverheadTokens: AGY_CALL_OVERHEAD,
      ...(this.#agentic ? { workspaceAgent: true } : {}),
      notes: [
        'usageReporting: the CLI reports the exact tokens of each model call as its response ends: input, cache reads and output (thinking included).',
        'preInferenceControl: HDP cannot hold a call back. It stops the process when the agent starts a tool after a call whose successor, at least as large as it, would pass what the task allows.',
        'outputLimit: the CLI has no limit for the output of a call.',
        `contextControl: about ${AGY_CALL_OVERHEAD} input tokens of its own instructions and tools go with every model call.`,
        'cancellation: the process is killed; the calls that finished are charged, the one running is not.',
        'sandboxCompatibility: none, and none is needed: the run gets a permission table that denies the shell and reads of URLs, and in a call that only answers, any write. Only an isolated copy of the repository confines what it edits.',
        'The CLI also has a web search tool that no permission rule names: it sends the text of its own query to the web.',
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
    const started = performance.now();
    const respond = (stdout: string): ProviderResponse => {
      const execution = parseExecution(stdout);
      return {
        text: execution.text,
        model: model ?? execution.model ?? 'agy-default',
        usage: mapUsage(execution, performance.now() - started),
        rawUsage: { calls: execution.calls, reported: execution.reported },
        mapperVersion: AGY_MAPPER,
      };
    };
    const prompt = request.system ? `${request.system}\n\n${request.prompt}` : request.prompt;
    const effort = request.effort ?? this.#effort;
    const args = [
      ...this.#command.slice(1),
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--settings',
      settingsFor(this.#agentic),
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
    ];
    if (this.#agentic) {
      if (!request.workingDirectory)
        throw new ProviderError('api-error', 'agentic mode needs an isolated working directory', {
          usageKnownZero: true,
        });
      return respond(await this.#run(args, request.workingDirectory, request, signal, started));
    }
    // An empty directory: the CLI finds no project instructions or files to load.
    const cwd = await mkdtemp(join(tmpdir(), 'hdp-agy-'));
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
    const env: NodeJS.ProcessEnv = { ...this.#env };
    for (const name of KEY_VARIABLES) delete env[name];

    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new ProviderError('cancelled', 'cancelled before the CLI started', { usageKnownZero: true }));
        return;
      }
      const executable = this.#command[0] ?? 'agy';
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
      const seen: AgyUsage[] = [];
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
          read = end + 1;
          const call = finishedCall(line);
          if (call) seen.push(call);
          // A tool started: the agent goes on, so another model call follows, and it reads at
          // least all that the last one did. One that ends the turn starts no tool.
          const last = seen.at(-1);
          if (!last || cutoff || request.maxTotalTokens === undefined || !startedTool(line)) continue;
          const used = seen.reduce((total, item) => total + totalOf(item), 0);
          const next = used + readBy(last);
          if (next > request.maxTotalTokens) {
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
        const observed = () => ({
          details: {
            response: {
              usage: observedUsage(seen, performance.now() - started),
              rawUsage: { calls: seen },
              mapperVersion: AGY_MAPPER,
            },
          },
        });
        if (signal.aborted) {
          reject(
            signal.reason instanceof ProviderError
              ? signal.reason
              : new ProviderError('cancelled', 'CLI process was cancelled', seen.length ? observed() : {}),
          );
          return;
        }
        if (cutoff) {
          reject(
            new ProviderError(
              'budget-cutoff',
              `stopped after ${seen.length} model call(s): they had used ${cutoff.used} tokens, and the next, at ${cutoff.next - cutoff.used} or more, would pass the ${request.maxTotalTokens} the task allowed this call`,
              observed(),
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
