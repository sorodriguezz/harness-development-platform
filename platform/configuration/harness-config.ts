// Validated configuration for the part of `harness.yaml` that MVP 1 implements (spec §19.1).
// Sections of the target architecture that are not implemented yet are accepted but reported,
// so a full v9.0 manifest loads without pretending those capabilities exist.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { HdpError } from '../../core/contracts/index.ts';

const tier = (initialTokens: number, maxTokens: number, maxModelCalls: number) =>
  z
    .object({
      initialTokens: z.number().int().min(0).default(initialTokens),
      maxTokens: z.number().int().min(0).default(maxTokens),
      maxModelCalls: z.number().int().min(0).default(maxModelCalls),
    })
    .refine((value) => value.maxTokens >= value.initialTokens, 'maxTokens must be >= initialTokens')
    .prefault({});

// Starting values from spec §13.3. They are not measured: calibrate them with the baseline.
const tiersSchema = z
  .object({
    T0: tier(0, 0, 0),
    T1: tier(5_000, 15_000, 3),
    T2: tier(15_000, 60_000, 8),
    T3: tier(50_000, 180_000, 15),
    T4: tier(150_000, 500_000, 30),
    T5: tier(300_000, 1_200_000, 50),
    T6: z
      .object({
        budgetStrategy: z.literal('per-subtask').default('per-subtask'),
        requireGlobalBudgetApproval: z.boolean().default(true),
      })
      .prefault({}),
  })
  .prefault({});

const harnessConfigSchema = z.looseObject({
  apiVersion: z.literal('hdp.io/v1').default('hdp.io/v1'),
  kind: z.literal('Harness').default('Harness'),
  tasks: z
    .looseObject({
      classification: z
        .looseObject({
          /** Ask a model only when rules leave material uncertainty. Off by default. */
          modelAssist: z.boolean().default(false),
          confidenceThreshold: z.number().min(0).max(1).default(0.6),
          /** Provisional budget that exists before any classification inference. */
          provisionalTokens: z.number().int().min(0).default(3_000),
          maxOutputTokens: z.number().int().min(1).default(200),
        })
        .prefault({}),
      tiers: tiersSchema,
    })
    .prefault({}),
  resources: z
    .looseObject({
      enforcement: z.enum(['strict', 'monitored']).default('strict'),
      budgets: z
        .looseObject({ finalizationReservePercent: z.number().int().min(0).max(100).default(15) })
        .prefault({}),
      quotas: z.looseObject({ workspaceMaxTokens: z.number().int().min(0).optional() }).prefault({}),
      estimation: z
        .looseObject({
          /** Conservative characters-per-token ratio used when the provider cannot count. */
          charsPerToken: z.number().positive().default(3),
          marginPercent: z.number().min(0).default(20),
        })
        .prefault({}),
    })
    .prefault({}),
  agents: z
    .looseObject({
      default: z.string().default('native-governed'),
      governance: z
        .looseObject({
          requireUsageReporting: z.boolean().default(true),
          rejectUnsupportedStrictBudgets: z.boolean().default(true),
          rejectUnobservableAgents: z.boolean().default(true),
          /**
           * Adapters the user explicitly accepts in `monitored` mode even though enforcement is
           * strict: usage is accounted, but no strict ceiling is promised for them.
           */
          monitoredConsent: z.array(z.string()).default([]),
        })
        .prefault({}),
      models: z
        .record(
          z.string(),
          z.looseObject({
            default: z.string().optional(),
            effort: z.enum(['low', 'medium', 'high']).optional(),
          }),
        )
        .default({}),
      inference: z
        .looseObject({
          defaultMaxOutputTokens: z.number().int().min(1).default(1_024),
          timeoutMs: z.number().int().min(1_000).default(120_000),
        })
        .prefault({}),
    })
    .prefault({}),
});

export type HarnessConfig = z.infer<typeof harnessConfigSchema>;
export type TierLimits = { initialTokens: number; maxTokens: number; maxModelCalls: number };

const IMPLEMENTED_SECTIONS = new Set(['apiVersion', 'kind', 'metadata', 'tasks', 'resources', 'agents']);

export interface LoadedHarnessConfig {
  config: HarnessConfig;
  /** Path of the file the configuration came from, if any. */
  path?: string;
  /** Top-level sections present in the file that MVP 1 does not implement. */
  notImplemented: string[];
}

export function parseHarnessConfig(raw: unknown, path?: string): LoadedHarnessConfig {
  const result = harnessConfigSchema.safeParse(raw ?? {});
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid harness configuration${path ? ` (${path})` : ''}`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    });
  }
  const notImplemented = Object.keys(result.data)
    .filter((key) => !IMPLEMENTED_SECTIONS.has(key))
    .sort();
  return path ? { config: result.data, path, notImplemented } : { config: result.data, notImplemented };
}

export function loadHarnessConfig(workspaceRoot: string): LoadedHarnessConfig {
  const path = join(workspaceRoot, 'harness.yaml');
  if (!existsSync(path)) return parseHarnessConfig({});
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new HdpError('invalid-config', `cannot parse ${path}: ${(error as Error).message}`);
  }
  return parseHarnessConfig(raw, path);
}

export function tierLimits(config: HarnessConfig, tier: 0 | 1 | 2 | 3 | 4 | 5): TierLimits {
  return config.tasks.tiers[`T${tier}`];
}
