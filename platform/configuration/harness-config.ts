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
      /**
       * The provider a run uses when none is named: the one that changes code. Without it,
       * `default`. An agent that edits files by itself goes here, not in `default`, which
       * also answers plain inferences (classification, `hdp infer`, the optimizer).
       */
      runs: z.string().optional(),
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
      /** Model per complexity tier, and the one a run may escalate to once. */
      routing: z
        .looseObject({
          byTier: z.record(z.string(), z.string()).default({}),
          escalation: z.string().optional(),
        })
        .prefault({}),
      inference: z
        .looseObject({
          defaultMaxOutputTokens: z.number().int().min(1).default(1_024),
          timeoutMs: z.number().int().min(1_000).default(120_000),
        })
        .prefault({}),
    })
    .prefault({}),
  execution: z
    .looseObject({
      sandbox: z
        .looseObject({
          /**
           * `process`: minimal environment and process group, not a security boundary.
           * `os`: confined by the operating system: no network, writes only in the copy, the
           * home of the user hidden. macOS only.
           * `container`: no network, read-only root, unprivileged user. Needs a local image.
           * `auto`: the strongest of the three that this machine can run right now.
           */
          mode: z.enum(['auto', 'process', 'os', 'container']).default('auto'),
          image: z.string().optional(),
          memory: z.string().default('1g'),
          cpus: z.string().default('2'),
          /** `os` mode: let a check open and reach ports of this machine (a test server). */
          allowLoopback: z.boolean().default(false),
          /** `os` mode: more places a check may read, e.g. the cache of a build tool. */
          readable: z.array(z.string()).default([]),
        })
        .refine(
          (sandbox) => sandbox.mode !== 'container' || sandbox.image,
          'container mode needs execution.sandbox.image',
        )
        .prefault({}),
      runtime: z
        .looseObject({
          /** Repairs allowed after the first attempt of a run. */
          maxRepairs: z.number().int().min(0).default(2),
          /** Times the same findings may repeat before the run stops or escalates. */
          maxRepeatedFailures: z.number().int().min(0).default(1),
          /** Lowest complexity tier that gets a plan before implementing. */
          planFromTier: z.number().int().min(1).max(6).default(3),
          maxOutputTokens: z.number().int().min(1).default(4_000),
        })
        .prefault({}),
    })
    .prefault({}),
  tools: z
    .looseObject({
      /** Tool calls a task may make in total, from any source. */
      maxCallsPerTask: z.number().int().min(0).default(100),
      codeMode: z
        .looseObject({
          enabled: z.boolean().default(true),
          limits: z
            .looseObject({
              maxToolCalls: z.number().int().min(1).default(50),
              maxParallelCalls: z.number().int().min(1).default(5),
              timeoutMs: z.number().int().min(100).default(30_000),
              memoryMb: z.number().int().min(16).default(64),
              maxProgramBytes: z.number().int().min(1).default(20_000),
              maxOutputBytes: z.number().int().min(1).default(262_144),
            })
            .prefault({}),
        })
        .prefault({}),
      outputs: z.looseObject({ maxInlineTokens: z.number().int().min(50).default(1_500) }).prefault({}),
    })
    .prefault({}),
  coordination: z
    .looseObject({
      /** System checks (repository, contract, integration) that may run at the same time. */
      maxParallelChecks: z.number().int().min(1).max(16).default(2),
      /** A change to several repositories is not verified without a check that runs them together. */
      requireIntegration: z.boolean().default(true),
      /** A person approves the verified composition before anything is published. */
      requireApproval: z.boolean().default(true),
      /** Prefix of the branches HDP publishes. */
      branchPrefix: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
        .default('hdp/'),
      /** Author of the commits HDP makes in its own copies. Default: the identity git has. */
      commitAuthor: z.object({ name: z.string().min(1), email: z.string().min(3) }).optional(),
    })
    .prefault({}),
  context: z
    .looseObject({
      /** Input tokens one inference may spend on context, by complexity tier. Not measured. */
      budgetByTier: z
        .object({
          T0: z.number().int().min(0).default(0),
          T1: z.number().int().min(0).default(3_000),
          T2: z.number().int().min(0).default(6_000),
          T3: z.number().int().min(0).default(12_000),
          T4: z.number().int().min(0).default(24_000),
          T5: z.number().int().min(0).default(40_000),
          T6: z.number().int().min(0).default(40_000),
        })
        .prefault({}),
      /** Most code symbols retrieved for one inference. */
      maxSymbols: z.number().int().min(0).default(12),
      /** Tokens of the repository map of each repository in the write scope. */
      mapTokens: z.number().int().min(0).default(400),
      /** Outputs larger than this are offloaded to the artifact store and excerpted. */
      maxInlineTokens: z.number().int().min(1).default(400),
      /**
       * Verified memory given to a task about what it is doing: how many records at most,
       * how many tokens in all, and the most sensitive classification that is sent to a
       * model. `maxRecords: 0` gives none.
       */
      memory: z
        .object({
          maxRecords: z.number().int().min(0).max(20).default(3),
          maxTokens: z.number().int().min(0).default(600),
          maxClassification: z.enum(['public', 'internal', 'confidential', 'restricted']).default('internal'),
        })
        .prefault({}),
    })
    .prefault({}),
  technology: z
    .looseObject({
      /** `offline`: only cached evidence; no source is contacted. `online`: sources may be asked. */
      mode: z.enum(['offline', 'online']).default('offline'),
      registry: z
        .looseObject({
          kind: z.enum(['npm', 'fixture']).default('npm'),
          url: z.string().optional(),
          fixturesDir: z.string().optional(),
        })
        .prefault({}),
      advisories: z
        .looseObject({ kind: z.enum(['osv', 'fixture']).default('osv'), fixturesDir: z.string().optional() })
        .prefault({}),
      /** Name prefixes of private packages. Their names are never sent to a public source. */
      privateScopes: z.array(z.string()).default([]),
      channel: z.enum(['latest-compatible', 'latest-stable']).default('latest-compatible'),
      maturityDays: z
        .object({
          patch: z.number().min(0).default(3),
          minor: z.number().min(0).default(7),
          major: z.number().min(0).default(14),
        })
        .prefault({}),
      ttlHours: z
        .object({
          versions: z.number().positive().default(12),
          advisories: z.number().positive().default(2),
          lifecycle: z.number().positive().default(24),
        })
        .prefault({}),
      /** Where release lines and their end of life come from. */
      lifecycle: z
        .looseObject({
          /** `file`: a document kept with the workspace. `endoflife`: endoflife.date, online only. */
          kind: z.enum(['file', 'endoflife', 'none']).default('file'),
          file: z.string().default('.harness/lifecycle.yaml'),
          /** For `endoflife`: which of its product names answers for each product asked here. */
          products: z.record(z.string(), z.string()).default({ 'runtime:node': 'nodejs' }),
        })
        .prefault({}),
      policy: z
        .looseObject({
          /** Reject a version whose release line is known to be past its end of life. */
          requireSupportedVersions: z.boolean().default(true),
          /** A package without an integrity hash in the lockfile is a violation, not a notice. */
          requireIntegrity: z.boolean().default(true),
          /** Registry hosts packages may be resolved from. Empty: any. */
          approvedRegistries: z.array(z.string()).default([]),
        })
        .prefault({}),
      exceptions: z
        .looseObject({
          /** Longest an accepted advisory may stay accepted. */
          maxDays: z.number().int().min(1).default(30),
        })
        .prefault({}),
      batch: z
        .looseObject({
          /** Repositories that take a change first. None: the first repository of each batch. */
          canary: z.array(z.string()).default([]),
          cohortSize: z.number().int().min(1).default(5),
        })
        .prefault({}),
    })
    .prefault({}),
  skills: z
    .looseObject({
      /** Most skills whose body may be loaded for one task. */
      maxActive: z.number().int().min(0).default(3),
      /** Offline improvement of skills from experiences. Never part of a developer's task. */
      optimization: z
        .looseObject({
          /** `reflective` is built in. Any other name must be provided by an adapter. */
          provider: z.string().min(1).default('reflective'),
          /**
           * Lets the optimizer send what was learned (objectives, findings, how runs ended)
           * to a model that runs outside this machine.
           */
          allowExternalModel: z.boolean().default(false),
          objectives: z
            .record(z.string(), z.enum(['maximize', 'minimize']))
            .default({ correctness: 'maximize', totalTokens: 'minimize' }),
          /** Tokens the whole pipeline may spend, apart from the budget of any task. */
          trainingBudget: z.looseObject({ maxTokens: z.number().int().min(0).default(300_000) }).prefault({}),
          dataset: z
            .looseObject({
              seed: z.string().default('hdp'),
              holdoutRatio: z.number().min(0).max(0.9).default(0.3),
              validationRatio: z.number().min(0).max(0.9).default(0.2),
              /** Independent scenarios a candidate must be judged on, at least. */
              minHoldout: z.number().int().min(1).default(2),
              minTrain: z.number().int().min(1).default(1),
            })
            .prefault({}),
          /** Fraction of tokens a candidate must save to count as better at equal correctness. */
          minTokenSaving: z.number().min(0).max(1).default(0.1),
          /**
           * Times each scenario is replayed with each version. With a model, fewer than 3
           * leaves a favourable comparison inconclusive; each one multiplies what it costs.
           */
          repetitions: z.number().int().min(1).max(20).default(1),
        })
        .prefault({}),
    })
    .prefault({}),
  /** Experiments on the harness itself. Offline, with their own budget; a person promotes. */
  metaHarness: z
    .looseObject({
      experiments: z
        .looseObject({
          /** Tokens all experiments may spend, apart from the budget of any task. */
          budget: z.looseObject({ maxTokens: z.number().int().min(0).default(500_000) }).prefault({}),
          dataset: z
            .looseObject({
              seed: z.string().default('hdp-meta'),
              /** Share of the scenarios kept for the decision; the rest may be looked at. */
              holdoutRatio: z.number().min(0.1).max(1).default(0.5),
              minHoldout: z.number().int().min(1).default(2),
            })
            .prefault({}),
          /** Scenarios replayed first. A regression there stops the experiment. */
          canaryScenarios: z.number().int().min(1).default(1),
          /** Fraction of tokens a candidate must save to count as better at equal correctness. */
          minTokenSaving: z.number().min(0).max(1).default(0.05),
          /**
           * Times each scenario is replayed under each configuration. With a model, fewer
           * than 3 leaves a favourable comparison inconclusive; each one multiplies the cost.
           */
          repetitions: z.number().int().min(1).max(20).default(1),
        })
        .prefault({}),
      /** These cannot be turned off: a candidate is never promoted without both. */
      promotion: z
        .looseObject({
          requireHeldOutEvaluation: z.literal(true).default(true),
          requireApproval: z.literal(true).default(true),
        })
        .prefault({}),
    })
    .prefault({}),
  /** Packs of this workspace. Absent: every built-in pack, each active only where it applies. */
  packs: z
    .array(
      z.union([
        z.string().min(1),
        z.object({ id: z.string().min(1), version: z.string().min(1).optional() }).strict(),
      ]),
    )
    .optional(),
  quality: z
    .looseObject({
      /** Minimums per quality profile name. A repository's profile must meet its own. */
      profiles: z
        .record(
          z.string(),
          z.looseObject({
            requiredCapabilities: z.array(z.string().min(1)).default([]),
            mutation: z.looseObject({ minimumScore: z.number().min(0).max(100).optional() }).prefault({}),
          }),
        )
        .default({}),
    })
    .prefault({}),
  governance: z
    .looseObject({
      /** Paths no agent may change, in every repository. */
      protectedPaths: z.array(z.string().min(1)).default([]),
      /**
       * Decisions that the person who produced what is decided on may not take. Empty: one
       * person may do both, which is all a workspace with a single account can do.
       */
      separationOfDuties: z
        .object({
          decisions: z
            .array(z.enum(['delivery', 'change-set', 'skill-promotion', 'harness-promotion']))
            .default([]),
          /** Lowest risk of a task from which approving its result needs the second person. */
          deliveryFromRisk: z.enum(['low', 'medium', 'high', 'critical']).default('low'),
        })
        .prefault({}),
    })
    .prefault({}),
  extensions: z
    .looseObject({
      plugins: z
        .looseObject({
          timeoutMs: z.number().int().min(100).default(10_000),
          memoryMb: z.number().int().min(16).default(128),
          maxOutputBytes: z
            .number()
            .int()
            .min(1_024)
            .default(8 * 1024 * 1024),
          /** Consecutive failures after which a plugin is stopped until someone enables it again. */
          maxConsecutiveFailures: z.number().int().min(1).default(3),
        })
        .prefault({}),
    })
    .prefault({}),
});

export type HarnessConfig = z.infer<typeof harnessConfigSchema>;
export type TierLimits = { initialTokens: number; maxTokens: number; maxModelCalls: number };

/**
 * What is implemented so far. `*`: the whole section. A list: only those keys of the section;
 * its other keys are reported as not implemented, as `section.key`.
 */
const IMPLEMENTED: Record<string, '*' | string[]> = {
  apiVersion: '*',
  kind: '*',
  metadata: '*',
  tasks: '*',
  resources: '*',
  agents: '*',
  execution: ['sandbox', 'runtime'],
  tools: ['maxCallsPerTask', 'codeMode', 'outputs'],
  coordination: [
    'maxParallelChecks',
    'requireIntegration',
    'requireApproval',
    'branchPrefix',
    'commitAuthor',
  ],
  skills: ['maxActive', 'optimization'],
  metaHarness: ['experiments', 'promotion'],
  packs: '*',
  quality: ['profiles'],
  governance: ['protectedPaths', 'separationOfDuties'],
  extensions: ['plugins'],
  context: ['budgetByTier', 'maxSymbols', 'mapTokens', 'maxInlineTokens', 'memory'],
  technology: [
    'mode',
    'registry',
    'advisories',
    'privateScopes',
    'channel',
    'maturityDays',
    'ttlHours',
    'lifecycle',
    'policy',
    'exceptions',
    'batch',
  ],
};

/**
 * Sections further down whose keys are all known. A key of one of them that is not listed
 * has no effect, and is reported as such instead of being accepted in silence.
 */
const IMPLEMENTED_WITHIN: Record<string, string[]> = {
  'skills.optimization': [
    'provider',
    'allowExternalModel',
    'objectives',
    'trainingBudget',
    'dataset',
    'minTokenSaving',
    'repetitions',
  ],
  'skills.optimization.trainingBudget': ['maxTokens'],
  'skills.optimization.dataset': ['seed', 'holdoutRatio', 'validationRatio', 'minHoldout', 'minTrain'],
  'context.memory': ['maxRecords', 'maxTokens', 'maxClassification'],
};

export interface LoadedHarnessConfig {
  config: HarnessConfig;
  /** Path of the file the configuration came from, if any. */
  path?: string;
  /** Sections and keys present in the file that have no effect: nothing implements them. */
  notImplemented: string[];
}

export function parseHarnessConfig(raw: unknown, path?: string): LoadedHarnessConfig {
  const result = harnessConfigSchema.safeParse(raw ?? {});
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid harness configuration${path ? ` (${path})` : ''}`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    });
  }
  // Reported from what the file actually contains, not from the defaults filled in above.
  const notImplemented: string[] = [];
  for (const [key, value] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    const known = IMPLEMENTED[key];
    if (!known) notImplemented.push(key);
    else if (known !== '*' && value && typeof value === 'object') {
      for (const child of Object.keys(value))
        if (!known.includes(child)) notImplemented.push(`${key}.${child}`);
    }
  }
  for (const [section, known] of Object.entries(IMPLEMENTED_WITHIN)) {
    let value: unknown = raw;
    for (const part of section.split('.'))
      value = value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    for (const child of Object.keys(value))
      if (!known.includes(child)) notImplemented.push(`${section}.${child}`);
  }
  notImplemented.sort();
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

/** The provider that runs tasks: the one named for runs, or the default one. */
export function runProvider(config: HarnessConfig): string {
  return config.agents.runs ?? config.agents.default;
}
