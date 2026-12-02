// The engineering surface a coding agent the user already works with is given (Claude Code,
// Codex): open a task for a request, get its context, have the change verified, hand the
// whole task to HDP's own runtime, and ask about dependencies and library APIs.
//
// A person turned this on (`hdp integrate`), so the calls run with that person's authority.
// What bounds them is the surface itself: a task can only reach repositories the person may
// already write, it gets the budget of its tier and no more, and nothing here approves,
// applies, grants or expands. Those stay commands a person types. HDP does not see or meter
// what the host agent infers on its own; only what it delegates here is governed.
import {
  type AdmissionDecision,
  type BudgetState,
  type EngineeringRun,
  type Finding,
  HdpError,
  type Id,
  type JsonSchema,
  type VerificationReport,
} from '../../core/contracts/index.ts';
import type { TaskRecord } from '../../core/tasks/index.ts';
import { runProvider } from '../configuration/index.ts';
import type { AssuranceUseCases } from './assurance.ts';
import type { ContextUseCases } from './context.ts';
import type { CreateTaskInput, HarnessParts } from './harness.ts';
import type { RunsUseCases } from './runs.ts';
import { parsePackageSpec, type TechnologyUseCases } from './technology.ts';

/** The agent on the other side of the session, as `hdp integrate` named it. */
export interface SessionActor {
  agentId: Id;
}

export interface SessionTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** What the tool does to the world, as the Model Context Protocol lets a server declare it. */
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

const object = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});
const TASK: JsonSchema = { type: 'string', description: 'Task id, as task_open returned it.' };
const REPOSITORY: JsonSchema = {
  type: 'string',
  description: 'Repository id. Not needed when the workspace has one repository.',
};
const effects = (
  readOnly: boolean,
  { idempotent = readOnly, openWorld = false }: { idempotent?: boolean; openWorld?: boolean } = {},
) => ({
  readOnlyHint: readOnly,
  destructiveHint: false,
  idempotentHint: idempotent,
  openWorldHint: openWorld,
});

/** What the host agent is told once, when it connects. */
export const SESSION_INSTRUCTIONS = [
  'HDP governs the engineering of this workspace: it classifies each request, knows the rules and',
  'the code that matter to it, and decides from real checks whether a change is done.',
  'For a request that changes code: task_open first; task_context when you need the rules or the',
  'relevant code; make the change; then task_verify. The change is done only when task_verify',
  'answers PASSED. To hand the whole task to HDP instead of editing yourself, use task_delegate.',
  'Before adding or upgrading a dependency use dependency_check; for the API of a library, docs_resolve.',
  'Approving, applying, granting access and raising budgets are decisions of the person, typed as',
  '`hdp` commands. Never run them yourself.',
].join(' ');

/** Six tools, whatever the size of the workspace. Their definitions are all the host agent carries. */
export const SESSION_TOOLS: SessionTool[] = [
  {
    name: 'task_open',
    description:
      'Open a governed task for a request that will change or analyse code. Returns the task id, how HDP classified it (complexity, risk), which repositories it may touch and what will be verified.',
    inputSchema: object(
      {
        objective: { type: 'string', description: 'What must be true when the work is done.' },
        repositories: {
          type: 'array',
          items: { type: 'string' },
          description: 'Repository ids the task works on. Not needed when the workspace has one.',
        },
        readOnly: { type: 'boolean', description: 'True for analysis that changes no file.' },
      },
      ['objective'],
    ),
    annotations: effects(false),
  },
  {
    name: 'task_context',
    description:
      'The context HDP compiled for a task: the rules, the task contract, the skills that apply and the code relevant to the query, within a token budget.',
    inputSchema: object(
      {
        task: TASK,
        query: { type: 'string', description: 'What the next step is about.' },
        maxTokens: { type: 'integer', minimum: 500 },
      },
      ['task'],
    ),
    annotations: effects(true),
  },
  {
    name: 'task_verify',
    description:
      'Verify the files as they are now against the task: scope, the checks of the repository, its tests and the acceptance criteria. Answers PASSED, FAILED or ERROR with what to fix. Only this decides whether the task is done.',
    inputSchema: object({ task: TASK }, ['task']),
    annotations: effects(false, { idempotent: true }),
  },
  {
    name: 'task_delegate',
    description:
      'Hand the whole task to the governed runtime of HDP: it implements in an isolated copy with the configured agent, verifies, repairs from evidence and stops within the budget of the task. The result waits for a person to approve and apply it. Can take minutes.',
    inputSchema: object({ task: TASK }, ['task']),
    annotations: effects(false, { openWorld: true }),
  },
  {
    name: 'dependency_check',
    description:
      'Evaluate a package before adding or upgrading it: that it exists, known vulnerabilities, licence and support. Answers admitted, rejected or blocked, with the reasons.',
    inputSchema: object(
      {
        package: { type: 'string', description: 'ecosystem:name@version, for example npm:zod@4.1.0.' },
        repository: REPOSITORY,
      },
      ['package'],
    ),
    annotations: effects(false, { idempotent: true, openWorld: true }),
  },
  {
    name: 'docs_resolve',
    description:
      'Documentation and API evidence of a package in the exact version a repository resolves. Says UNKNOWN instead of guessing.',
    inputSchema: object(
      {
        package: { type: 'string', description: 'ecosystem:name, with @version to ask for one.' },
        repository: REPOSITORY,
        symbols: { type: 'array', items: { type: 'string' } },
      },
      ['package'],
    ),
    annotations: effects(true),
  },
];

/** Findings shown to the agent. The rest stay in the evidence of the verification. */
const MAX_FINDINGS = 12;
const MAX_TEXT = 600;

const clip = (text: string | undefined, limit = MAX_TEXT): string | undefined =>
  text === undefined
    ? undefined
    : text.length > limit
      ? `${text.slice(0, limit)}… (${text.length - limit} more characters in the evidence)`
      : text;

function strings(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim()))
    throw new HdpError('usage', `${name} must be a list of non-empty strings`);
  return value.map((item) => (item as string).trim());
}

function string(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new HdpError('usage', `${name} is required`);
  return value.trim();
}

function optionalString(value: unknown, name: string): string | undefined {
  return value === undefined ? undefined : string(value, name);
}

export interface SessionDependencies {
  createTask(input: CreateTaskInput): Promise<{ task: TaskRecord; budget: BudgetState; notes: string[] }>;
  context: ContextUseCases;
  assurance: AssuranceUseCases;
  technology: TechnologyUseCases;
  runs: RunsUseCases;
}

export class SessionUseCases {
  readonly #parts: HarnessParts;
  readonly #deps: SessionDependencies;

  constructor(parts: HarnessParts, deps: SessionDependencies) {
    this.#parts = parts;
    this.#deps = deps;
  }

  /**
   * The task this agent opened and has not seen verified: one that may write, was opened
   * within the last hours, was not handed to HDP's own runtime, and has no passing
   * verification of the files as they are now. Used by the agent's stop hook, to remind it once.
   */
  async unverified(agentId: Id, withinHours = 12): Promise<Id | undefined> {
    const { journal, tasks, clock } = this.#parts;
    const since = clock.now().getTime() - withinHours * 3_600_000;
    const opened = journal
      .query({ types: ['session.requested'] })
      .filter(
        (event) =>
          event.payload.agent === agentId &&
          event.payload.tool === 'task_open' &&
          event.payload.outcome === 'answered' &&
          event.taskId &&
          Date.parse(event.occurredAt) >= since,
      )
      .map((event) => event.taskId as Id);
    for (const taskId of opened.reverse()) {
      const task = tasks.get(taskId);
      if (task.status === 'cancelled' || task.contract.scope.write.length === 0) continue;
      const delegated = journal
        .query({ taskId, types: ['session.requested'] })
        .some((event) => event.payload.tool === 'task_delegate' && event.payload.outcome === 'answered');
      if (delegated) continue;
      const evidence = await this.#deps.assurance.evidence(taskId);
      if (evidence.report?.status === 'passed' && evidence.current) continue;
      return taskId;
    }
    return undefined;
  }

  /** Runs one tool of the surface for a host agent, and records that it was asked. */
  async call(actor: SessionActor, name: string, args: Record<string, unknown>): Promise<unknown> {
    const { journal, workspace, user } = this.#parts;
    const taskId = typeof args.task === 'string' ? args.task.trim() : undefined;
    const record = (outcome: string, extra: Record<string, unknown> = {}) =>
      journal.append({
        type: 'session.requested',
        workspaceId: workspace.id,
        principalId: user,
        ...(extra.taskId ? { taskId: String(extra.taskId) } : {}),
        payload: { agent: actor.agentId, tool: name, outcome, ...extra },
      });
    try {
      assertDeclared(name, args);
      const result = await this.#dispatch(name, args);
      const opened = name === 'task_open' ? (result as { task: Id }).task : taskId;
      record('answered', opened ? { taskId: opened } : {});
      return result;
    } catch (error) {
      record('refused', {
        ...(taskId ? { taskId } : {}),
        reason: error instanceof HdpError ? error.code : 'internal',
      });
      throw error;
    }
  }

  #dispatch(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'task_open':
        return this.#open(args);
      case 'task_context':
        return this.#context(args);
      case 'task_verify':
        return this.#verify(args);
      case 'task_delegate':
        return this.#delegate(args);
      case 'dependency_check':
        return this.#dependency(args);
      case 'docs_resolve':
        return this.#documentation(args);
      default:
        throw new HdpError('not-found', `unknown tool "${name}"`, {
          suggestedAction: `the tools are: ${SESSION_TOOLS.map((tool) => tool.name).join(', ')}`,
        });
    }
  }

  /** The id of a task that exists. An agent that never opened one is told how. */
  #task(value: unknown): Id {
    const taskId = string(value, 'task');
    try {
      return this.#parts.tasks.get(taskId).id;
    } catch (error) {
      if (error instanceof HdpError && error.code === 'not-found')
        throw new HdpError('not-found', `there is no task "${clip(taskId, 60)}"`, {
          suggestedAction:
            'task is the id task_open returns (TASK-0001): call task_open with the objective first',
        });
      throw error;
    }
  }

  /** The repositories a call is about: the ones named, or the only one there is. */
  repositories(named: string[]): Id[] {
    const { workspace, registry } = this.#parts;
    const known = registry.list(workspace.id).map((repository) => repository.id);
    if (named.length) {
      for (const id of named) registry.get(workspace.id, id);
      return [...new Set(named)];
    }
    if (known.length === 1) return known;
    throw new HdpError(
      'usage',
      known.length === 0
        ? 'this workspace has no repository registered'
        : `this workspace has ${known.length} repositories: name the ones the task works on`,
      {
        suggestedAction:
          known.length === 0
            ? 'a person runs `hdp init --access write` inside the repository'
            : `repositories: ${known.join(', ')}`,
      },
    );
  }

  async #open(args: Record<string, unknown>) {
    const { workspace, profiles, loadedConfig } = this.#parts;
    const objective = string(args.objective, 'objective');
    const repositories = this.repositories(strings(args.repositories, 'repositories'));
    const readOnly = args.readOnly === true;
    // Nothing a host agent says sizes the task: its budget is the one of the tier it lands in.
    const { task, budget, notes } = await this.#deps.createTask({
      objective,
      read: repositories,
      write: readOnly ? [] : repositories,
      verify: repositories,
    });
    const unapproved = repositories.filter((id) => !profiles.get(workspace.id, id));
    return {
      task: task.id,
      category: task.assessment.category,
      complexity: `T${task.assessment.tier}`,
      repositoryScope: `R${task.assessment.repositoryScopeTier}`,
      risk: task.assessment.risk,
      repositories: { read: task.contract.scope.read, write: task.contract.scope.write },
      requiredVerification: task.assessment.requiredVerification,
      delegation: {
        agent: runProvider(loadedConfig.config),
        tokens: budget.maxTokens,
        ...(budget.maxModelCalls === undefined ? {} : { modelCalls: budget.maxModelCalls }),
      },
      ...(task.contract.approvalRequired
        ? { approval: 'this risk needs a person to approve the result before it is applied' }
        : {}),
      ...(unapproved.length
        ? {
            blocked: `no approved quality profile for ${unapproved.join(', ')}: task_verify cannot pass until a person runs \`hdp quality approve ${unapproved[0]}\``,
          }
        : {}),
      ...(notes.length ? { notes } : {}),
      next: readOnly
        ? 'call task_context for the rules and the relevant code'
        : 'make the change (task_context gives the rules and the relevant code) and call task_verify; or call task_delegate to hand the whole task to HDP',
    };
  }

  async #context(args: Record<string, unknown>): Promise<string> {
    const taskId = this.#task(args.task);
    const query = optionalString(args.query, 'query');
    const asked = args.maxTokens;
    if (asked !== undefined && (typeof asked !== 'number' || !Number.isInteger(asked) || asked < 500))
      throw new HdpError('usage', 'maxTokens must be an integer of at least 500');
    const { bundle } = await this.#deps.context.assemble(taskId, {
      ...(query ? { query } : {}),
      ...(typeof asked === 'number' ? { tokenBudget: asked } : {}),
    });
    const left = bundle.dropped.length
      ? ` · ${bundle.dropped.length} item(s) did not fit (${bundle.dropped
          .slice(0, 5)
          .map((item) => item.id)
          .join(', ')}${bundle.dropped.length > 5 ? ', …' : ''}): ask again with a narrower query`
      : '';
    return [
      `context of ${taskId} · about ${bundle.estimatedTokens} tokens${left}`,
      '',
      bundle.system,
      '',
      bundle.body,
    ].join('\n');
  }

  async #verify(args: Record<string, unknown>) {
    const taskId = this.#task(args.task);
    return summarizeVerification(await this.#deps.assurance.verify(taskId));
  }

  async #delegate(args: Record<string, unknown>) {
    const taskId = this.#task(args.task);
    const run = await this.#deps.runs.start(taskId);
    return this.#summarizeRun(run);
  }

  #summarizeRun(run: EngineeringRun) {
    const handoff = this.#deps.runs.handoff(run.id);
    const where = `it is in an isolated copy, not in the working tree: the person sees it with \`hdp run patch ${run.id}\``;
    const next =
      run.status === 'awaiting_approval'
        ? `the change is verified; ${where}, approves it with \`hdp approve ${run.id}\` and applies it with \`hdp apply ${run.id}\``
        : run.status === 'completed' && run.stopReason === 'verified'
          ? `the change is verified; ${where} and applies it with \`hdp apply ${run.id}\``
          : `nothing was verified: ${handoff.nextAction ?? `the person looks at it with \`hdp run show ${run.id}\``}`;
    return {
      run: run.id,
      task: run.taskId,
      state: run.status,
      ...(handoff.reason ? { reason: handoff.reason } : {}),
      ...(handoff.detail ? { detail: clip(handoff.detail) } : {}),
      agent: run.provider,
      attempts: handoff.attempts,
      files: run.editedFiles,
      ...(handoff.verified.length + handoff.pending.length
        ? { criteria: { verified: handoff.verified, pending: handoff.pending } }
        : {}),
      openFindings: handoff.openFindings,
      tokens: {
        consumed: handoff.budget.consumed,
        uncertain: handoff.budget.uncertain,
        available: handoff.budget.available,
      },
      next,
    };
  }

  async #dependency(args: Record<string, unknown>) {
    const spec = parsePackageSpec(string(args.package, 'package'));
    const repositoryId = this.#optionalRepository(args.repository);
    const decision: AdmissionDecision = await this.#deps.technology.evaluateDependency(spec, repositoryId);
    return {
      package: decision.purl,
      decision: decision.status,
      reasons: decision.reasons,
      registry: `${decision.evidence.registry} (${decision.evidence.registryStatus})`,
      security: `${decision.evidence.securityStatus} according to ${decision.evidence.advisorySource}`,
      ...(decision.evidence.license ? { license: decision.evidence.license } : {}),
      next:
        decision.status === 'admitted'
          ? 'admitted on the evidence available now, which is not a guarantee of safety'
          : decision.status === 'rejected'
            ? 'do not add it; look for another version or package'
            : 'the evidence needed to decide is missing or outdated: do not add it; a person can refresh the sources or approve an exception',
    };
  }

  async #documentation(args: Record<string, unknown>) {
    const spec = parsePackageSpec(string(args.package, 'package'));
    const repositoryId = this.#optionalRepository(args.repository) ?? this.repositories([])[0];
    if (!repositoryId) throw new HdpError('usage', 'repository is required');
    const result = await this.#deps.technology.documentation(
      spec,
      repositoryId,
      strings(args.symbols, 'symbols'),
      true,
    );
    if (result.status === 'unknown')
      return {
        status: 'unknown',
        reason: result.reason,
        ...(result.nearest ? { nearest: `${result.nearest.version} (not the exact version)` } : {}),
        next: 'do not rely on memory of this API: read the installed sources of the package instead',
      };
    return {
      status: 'found',
      technology: `${result.evidence.technology}@${result.evidence.version}`,
      exactVersion: result.evidence.exact,
      source: `${result.evidence.source}: ${result.evidence.sourceRef}`,
      symbolsFound: result.evidence.symbolsFound,
      findings: result.findings.slice(0, MAX_FINDINGS).map((finding) => clip(finding)),
    };
  }

  #optionalRepository(value: unknown): Id | undefined {
    const id = optionalString(value, 'repository');
    if (id) this.#parts.registry.get(this.#parts.workspace.id, id);
    return id;
  }
}

/** A tool takes what it declares and nothing else: an agent cannot slip in a budget or a risk. */
function assertDeclared(name: string, args: Record<string, unknown>): void {
  const tool = SESSION_TOOLS.find((candidate) => candidate.name === name);
  if (!tool) return;
  const declared = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {});
  const unknown = Object.keys(args).filter((key) => !declared.includes(key));
  if (unknown.length)
    throw new HdpError('usage', `${name} does not take ${unknown.join(', ')}`, {
      suggestedAction: `it takes: ${declared.join(', ')}`,
    });
}

function describeFinding(finding: Finding) {
  return {
    check: finding.policyId,
    ...(finding.repositoryId ? { repository: finding.repositoryId } : {}),
    severity: finding.severity,
    message: clip(finding.message),
    ...(finding.file ? { file: finding.line ? `${finding.file}:${finding.line}` : finding.file } : {}),
    ...(finding.expected ? { expected: clip(finding.expected, 200) } : {}),
    ...(finding.actual ? { actual: clip(finding.actual, 200) } : {}),
    ...(finding.suggestedAction ? { action: clip(finding.suggestedAction, 300) } : {}),
  };
}

/** What a verification says, small enough to read: the verdict is the engine's, never the agent's. */
export function summarizeVerification(report: VerificationReport) {
  const count = (status: string) => report.results.filter((result) => result.status === status).length;
  const notPassed = report.results.filter(
    (result) => result.status === 'failed' || result.status === 'error',
  );
  const findings = report.results
    .flatMap((result) => result.findings)
    .sort((a, b) => Number(b.severity === 'blocking') - Number(a.severity === 'blocking'));
  const pending = report.criteria.filter((criterion) => criterion.status !== 'verified');
  return {
    task: report.taskId,
    verification: report.id,
    verdict: report.status.toUpperCase(),
    checks: {
      passed: count('passed'),
      failed: notPassed.map((result) => ({
        check: result.policyId,
        ...(result.repositoryId ? { repository: result.repositoryId } : {}),
        status: result.status,
        mandatory: result.mandatory,
      })),
      notApplicable: count('not-applicable'),
    },
    findings: findings.slice(0, MAX_FINDINGS).map(describeFinding),
    ...(findings.length > MAX_FINDINGS
      ? { moreFindings: `${findings.length - MAX_FINDINGS} more: \`hdp evidence ${report.taskId}\`` }
      : {}),
    ...(report.criteria.length
      ? {
          criteria: {
            verified: report.criteria.length - pending.length,
            pending: pending.map((criterion) => ({ id: criterion.id, missing: criterion.missing })),
          },
        }
      : {}),
    next:
      report.status === 'passed'
        ? 'the task is verified as the files are now; any further change needs task_verify again'
        : report.status === 'failed'
          ? 'fix what the findings say and call task_verify again; do not weaken a test or a check to pass'
          : 'a mandatory check could not be evaluated, so nothing is verified: read the findings; if it needs a decision of the person, say so and stop',
  };
}
