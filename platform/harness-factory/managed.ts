// Managed mode: the person asks HDP directly, in words, and HDP opens the task, runs it with
// the agent configured for runs and reports what was verified and what it cost. No coding
// agent holds the conversation: this is `hdp run "…"` and `hdp chat`.
import { type EngineeringRun, HdpError, type Risk } from '../../core/contracts/index.ts';
import type { TaskRecord } from '../../core/tasks/index.ts';
import type { CreateTaskInput } from './harness.ts';
import type { RunsUseCases } from './runs.ts';
import type { SessionUseCases } from './session.ts';

/**
 * How much care a task gets, as a floor on its risk. The classifier can only raise it:
 * a profile never lowers the risk a task was found to have.
 *  - economical: the classifier's risk, and the cheapest run: one attempt, no repairs, no plan
 *    for a single repository, no escalation. It stops sooner, so it can end unverified where
 *    another profile would have repaired; what verification requires is the same;
 *  - balanced: what the classifier decides;
 *  - thorough: at least medium risk, so the checks of that risk apply;
 *  - critical: high risk: the strictest checks, and a person must approve the result.
 */
export const PROFILES = ['economical', 'balanced', 'thorough', 'critical'] as const;
export type Profile = (typeof PROFILES)[number];

const FLOOR: Record<Profile, Risk | undefined> = {
  economical: undefined,
  balanced: undefined,
  thorough: 'medium',
  critical: 'high',
};
const RANK: Risk[] = ['low', 'medium', 'high', 'critical'];

export interface RequestOptions {
  repositories?: string[];
  profile?: Profile;
  maxTokens?: number;
}

export interface ManagedDependencies {
  classify(input: CreateTaskInput): { risk: Risk };
  createTask(input: CreateTaskInput): Promise<{ task: TaskRecord; notes: string[] }>;
  runs: RunsUseCases;
  session: SessionUseCases;
}

export class ManagedUseCases {
  readonly #deps: ManagedDependencies;

  constructor(deps: ManagedDependencies) {
    this.#deps = deps;
  }

  /** Opens a task for what the person asked, with the care of the profile. */
  async open(request: string, options: RequestOptions = {}) {
    const objective = request.trim();
    if (!objective) throw new HdpError('usage', 'say what you want done');
    const repositories = this.#deps.session.repositories(options.repositories ?? []);
    const input: CreateTaskInput = {
      objective,
      read: repositories,
      write: repositories,
      verify: repositories,
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    };
    const floor = FLOOR[options.profile ?? 'balanced'];
    if (floor) {
      const found = this.#deps.classify(input).risk;
      if (RANK.indexOf(found) < RANK.indexOf(floor)) input.risk = floor;
    }
    return this.#deps.createTask(input);
  }

  /** Opens the task and runs it. The result waits for the person to approve and apply it. */
  async run(
    request: string,
    options: RequestOptions = {},
    signal?: AbortSignal,
  ): Promise<{ task: TaskRecord; notes: string[]; run: EngineeringRun }> {
    const { task, notes } = await this.open(request, options);
    return {
      task,
      notes,
      run: await this.#deps.runs.start(
        task.id,
        options.profile === 'economical' ? { economical: true } : {},
        signal,
      ),
    };
  }
}
