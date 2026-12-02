// Token and context profile (spec §22.5). Where tokens go, along two separate axes: the
// phase an inference belongs to, and the kind of content its input was made of. A token has
// one phase and one kind of content; the two breakdowns describe the same tokens and are
// never added to each other. The phase axis comes from the ledger (what was charged); the
// content axis from what was assembled (an estimate), and each says which it is.
import type { ContextKind, Id, Phase } from '../../core/contracts/index.ts';

export interface UsageRow {
  taskId: Id;
  agentId: string;
  phase: Phase;
  repositoryId: Id | null;
  provider: string;
  model: string | null;
  /** `learning`, `experiment` or `developer`: whose budget the task belongs to. */
  purpose: string;
  status: string;
  chargedTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  modelCalls: number;
  /** How the usage is known. Null: the reservation never got a usage record. */
  precision: string | null;
}

export interface AssemblyRow {
  taskId: Id;
  estimatedTokens: number;
  byKind: Partial<Record<ContextKind, number>>;
  /** Tokens of each skill text that was loaded. */
  skills: Record<string, number>;
}

export interface ProfileRow {
  key: string;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
  share: number;
}

/** Kinds of context the harness adds on its own; the rest is the task and its material. */
const HARNESS_CONTENT: ContextKind[] = ['policy', 'skill', 'repository-map', 'memory', 'checkpoint'];

export interface TokenProfile {
  totals: {
    tasks: number;
    tokens: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    modelCalls: number;
  };
  /** Charged tokens by how they are known: reported by the provider, estimated, or not known. */
  precision: { reported: number; estimated: number; unavailable: number };
  byPhase: ProfileRow[];
  byAgent: ProfileRow[];
  byRepository: ProfileRow[];
  byModel: ProfileRow[];
  byPurpose: ProfileRow[];
  /** Input content as assembled. Estimated; not comparable token for token with the ledger. */
  content: {
    assemblies: number;
    estimatedTokens: number;
    byKind: { kind: ContextKind; tokens: number; share: number; harness: boolean }[];
    bySkill: { skill: string; tokens: number; loads: number }[];
  };
  /**
   * Harness tax, one figure per axis. `phaseShare`: charged tokens spent outside resolving
   * the task. `contentShare`: assembled input the harness added. They overlap; do not add them.
   */
  harnessTax: { phaseShare: number; contentShare: number };
}

const share = (part: number, whole: number) => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 1000);

function group(rows: UsageRow[], key: (row: UsageRow) => string, total: number): ProfileRow[] {
  const groups = new Map<string, ProfileRow>();
  for (const row of rows) {
    const name = key(row);
    const current = groups.get(name) ?? {
      key: name,
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      modelCalls: 0,
      share: 0,
    };
    current.tokens += row.chargedTokens;
    current.inputTokens += row.inputTokens;
    current.outputTokens += row.outputTokens;
    current.modelCalls += row.modelCalls;
    groups.set(name, current);
  }
  return [...groups.values()]
    .map((row) => ({ ...row, share: share(row.tokens, total) }))
    .sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));
}

export function profileTokens(usage: UsageRow[], assemblies: AssemblyRow[]): TokenProfile {
  const tokens = usage.reduce((sum, row) => sum + row.chargedTokens, 0);
  const precision = { reported: 0, estimated: 0, unavailable: 0 };
  for (const row of usage) {
    if (row.precision === 'reported') precision.reported += row.chargedTokens;
    else if (row.precision === 'estimated') precision.estimated += row.chargedTokens;
    else precision.unavailable += row.chargedTokens;
  }
  const kinds = new Map<ContextKind, number>();
  const skills = new Map<string, { tokens: number; loads: number }>();
  for (const assembly of assemblies) {
    for (const [kind, amount] of Object.entries(assembly.byKind) as [ContextKind, number][])
      kinds.set(kind, (kinds.get(kind) ?? 0) + amount);
    for (const [skill, amount] of Object.entries(assembly.skills)) {
      const current = skills.get(skill) ?? { tokens: 0, loads: 0 };
      skills.set(skill, { tokens: current.tokens + amount, loads: current.loads + 1 });
    }
  }
  const assembled = [...kinds.values()].reduce((sum, amount) => sum + amount, 0);
  const byPhase = group(usage, (row) => row.phase, tokens);
  return {
    totals: {
      tasks: new Set(usage.map((row) => row.taskId)).size,
      tokens,
      inputTokens: usage.reduce((sum, row) => sum + row.inputTokens, 0),
      cachedInputTokens: usage.reduce((sum, row) => sum + row.cachedInputTokens, 0),
      outputTokens: usage.reduce((sum, row) => sum + row.outputTokens, 0),
      modelCalls: usage.reduce((sum, row) => sum + row.modelCalls, 0),
    },
    precision,
    byPhase,
    byAgent: group(usage, (row) => row.agentId, tokens),
    byRepository: group(usage, (row) => row.repositoryId ?? '(none)', tokens),
    byModel: group(usage, (row) => `${row.provider}${row.model ? `/${row.model}` : ''}`, tokens),
    byPurpose: group(usage, (row) => row.purpose, tokens),
    content: {
      assemblies: assemblies.length,
      estimatedTokens: assembled,
      byKind: [...kinds]
        .map(([kind, amount]) => ({
          kind,
          tokens: amount,
          share: share(amount, assembled),
          harness: HARNESS_CONTENT.includes(kind),
        }))
        .sort((a, b) => b.tokens - a.tokens || a.kind.localeCompare(b.kind)),
      bySkill: [...skills]
        .map(([skill, value]) => ({ skill, ...value }))
        .sort((a, b) => b.tokens - a.tokens || a.skill.localeCompare(b.skill)),
    },
    harnessTax: {
      phaseShare: share(
        byPhase.filter((row) => row.key !== 'resolution').reduce((sum, row) => sum + row.tokens, 0),
        tokens,
      ),
      contentShare: share(
        [...kinds]
          .filter(([kind]) => HARNESS_CONTENT.includes(kind))
          .reduce((sum, [, amount]) => sum + amount, 0),
        assembled,
      ),
    },
  };
}
