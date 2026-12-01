// Consumption baseline (spec §22.1, §22.5): measure before adding mechanisms. Every scenario
// runs through the Inference Gateway, so the figures are what the ledger actually charged.
// A failed scenario is reported as failed with its consumption, never dropped.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HdpError, type Phase, type TaskCategory } from '../../core/contracts/index.ts';
import { CLASSIFICATION_SYSTEM_PROMPT } from '../../economics/classification/index.ts';
import type { Harness } from '../../platform/harness-factory/index.ts';

export interface BaselineScenario {
  id: string;
  description: string;
  phase: Phase;
  category: TaskCategory;
  system: string;
  prompt: string;
  maxOutputTokens: number;
}

const SNIPPET = `function overlaps(a, b) {
  // Reservations use half-open intervals [start, end).
  return a.start <= b.end && b.start <= a.end;
}`;

export const BASELINE_SCENARIOS: BaselineScenario[] = [
  {
    id: 'provider-floor',
    description: 'Smallest possible call: measures what the provider adds on its own.',
    phase: 'resolution',
    category: 'code-explanation',
    system: 'Reply with exactly: ok',
    prompt: 'ok',
    maxOutputTokens: 16,
  },
  {
    id: 'classification',
    description: 'Model-assisted task classification prompt.',
    phase: 'classification',
    category: 'code-explanation',
    system: CLASSIFICATION_SYSTEM_PROMPT,
    prompt: 'Allow a user to reschedule a reservation from the web app, keeping the history.',
    maxOutputTokens: 200,
  },
  {
    id: 'short-reasoning',
    description: 'Localized reasoning over a small code fragment.',
    phase: 'resolution',
    category: 'code-explanation',
    system: 'You are a precise software engineer. Answer in at most two sentences.',
    prompt: `Does this function match its comment? If not, say what is wrong.\n\n${SNIPPET}`,
    maxOutputTokens: 200,
  },
];

export interface BaselineScenarioResult {
  id: string;
  phase: Phase;
  status: 'ok' | 'failed';
  taskId: string;
  mode?: string;
  model?: string;
  estimatedInputTokens?: number;
  reservedTokens?: number;
  totalInputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  modelCalls?: number;
  precision?: string;
  overrun?: boolean;
  wallTimeMs?: number;
  error?: string;
  /** Tokens the ledger holds for the scenario's task, whatever happened. */
  chargedTokens: number;
}

export interface BaselineReport {
  createdAt: string;
  provider: string;
  workspaceId: string;
  registeredRepositories: number;
  scenarios: BaselineScenarioResult[];
  totals: { chargedTokens: number; modelCalls: number; failed: number };
  byPhase: { phase: string; chargedTokens: number; modelCalls: number }[];
  notes: string[];
  path?: string;
}

export async function runBaseline(
  harness: Harness,
  options: { provider?: string; model?: string; persist?: boolean; taskMaxTokens?: number } = {},
): Promise<BaselineReport> {
  const provider = options.provider ?? harness.inspectWorkspace().config.defaultProvider;
  const described = harness.gateway.describeProvider(provider);
  if (!described.governance.admitted) {
    throw new HdpError('governance-rejected', described.governance.reason, { provider });
  }

  const scenarios: BaselineScenarioResult[] = [];
  for (const scenario of BASELINE_SCENARIOS) {
    const { task } = await harness.createTask({
      objective: `baseline:${scenario.id}`,
      category: scenario.category,
      maxTokens: options.taskMaxTokens ?? 6_000,
    });
    const result: BaselineScenarioResult = {
      id: scenario.id,
      phase: scenario.phase,
      status: 'ok',
      taskId: task.id,
      chargedTokens: 0,
    };
    try {
      const inference = await harness.infer({
        taskId: task.id,
        phase: scenario.phase,
        system: scenario.system,
        prompt: scenario.prompt,
        maxOutputTokens: scenario.maxOutputTokens,
        provider,
        agentId: 'agent:baseline',
        ...(options.model ? { model: options.model } : {}),
      });
      const reservation = harness.ledger.getReservation(inference.reservationId);
      const { tokens } = inference.usage;
      Object.assign(result, {
        mode: inference.mode,
        model: inference.model,
        estimatedInputTokens: reservation.estimatedInputTokens,
        reservedTokens: reservation.reservedTokens,
        totalInputTokens: tokens.totalInputTokens,
        cachedInputTokens: tokens.cacheReadTokens + tokens.cacheWriteTokens,
        outputTokens: tokens.outputTokens,
        totalTokens: tokens.totalTokens,
        modelCalls: inference.usage.modelCalls,
        precision: tokens.precision,
        overrun: inference.overrun,
        wallTimeMs: Math.round(inference.usage.wallTimeMs),
      });
    } catch (error) {
      result.status = 'failed';
      result.error = (error as Error).message;
    }
    const budget = harness.budget(task.id);
    result.chargedTokens = budget.consumedTokens + budget.uncertainTokens;
    scenarios.push(result);
  }

  const taskIds = new Set(scenarios.map((scenario) => scenario.taskId));
  const byPhase = new Map<string, { chargedTokens: number; modelCalls: number }>();
  for (const taskId of taskIds) {
    for (const row of harness.usage('phase', taskId)) {
      const entry = byPhase.get(row.key) ?? { chargedTokens: 0, modelCalls: 0 };
      entry.chargedTokens += row.confirmedTokens + row.uncertainTokens;
      entry.modelCalls += row.modelCalls;
      byPhase.set(row.key, entry);
    }
  }

  const report: BaselineReport = {
    createdAt: new Date().toISOString(),
    provider,
    workspaceId: harness.workspace.id,
    registeredRepositories: harness.inspectWorkspace().repositories.length,
    scenarios,
    totals: {
      chargedTokens: scenarios.reduce((sum, scenario) => sum + scenario.chargedTokens, 0),
      modelCalls: scenarios.reduce((sum, scenario) => sum + (scenario.modelCalls ?? 0), 0),
      failed: scenarios.filter((scenario) => scenario.status === 'failed').length,
    },
    byPhase: [...byPhase.entries()]
      .map(([phase, value]) => ({ phase, ...value }))
      .sort((a, b) => a.phase.localeCompare(b.phase)),
    notes: [
      'Measured values for this machine, provider and date. They are not targets or predictions.',
      ...(described.governance.mode === 'monitored'
        ? [
            `${provider} runs in monitored mode: usage is reported by the provider, no strict ceiling applies.`,
          ]
        : []),
    ],
  };

  if (options.persist ?? true) {
    const dir = join(harness.stateDir, 'baselines');
    mkdirSync(dir, { recursive: true });
    report.path = join(dir, `baseline-${report.createdAt.replace(/[:.]/g, '-')}.json`);
    writeFileSync(report.path, `${JSON.stringify(report, null, 2)}\n`);
  }
  harness.recordEvaluation({
    kind: 'baseline',
    provider,
    chargedTokens: report.totals.chargedTokens,
    failed: report.totals.failed,
    path: report.path ?? null,
  });
  return report;
}
