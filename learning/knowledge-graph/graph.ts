// Knowledge Dependency Graph (spec §11.5). Skills and memory stand on facts: the version a
// technology is resolved at, the content of a document. When a fact changes, only what
// stands on it is touched; a skill still valid for the versions in use is not removed.
import type { Clock, Id, KnowledgeFact } from '../../core/contracts/index.ts';
import type { Database } from '../../core/state/index.ts';

export interface KnowledgeDependency {
  fact: string;
  /** `range`: holds while the versions stay inside it. `any-change`: any change invalidates. */
  policy: 'range' | 'any-change';
  range?: string;
  /** Versions it was evaluated against. A new version inside the range asks for revalidation. */
  tested?: string[];
}

export interface KnowledgeArtifact {
  kind: 'skill' | 'memory';
  id: string;
  dependencies: KnowledgeDependency[];
}

export interface FactChange {
  id: string;
  before: string;
  /** Undefined: the fact is no longer observed (the technology is not used any more). */
  after?: string;
}

export interface Impact {
  kind: KnowledgeArtifact['kind'];
  id: string;
  fact: string;
  /** `invalidate`: no longer holds. `revalidate`: may hold, but was not checked against this. */
  effect: 'invalidate' | 'revalidate';
  reason: string;
}

/** The fact a technology is identified by, from `ecosystem:name`. */
export const technologyFact = (technology: string) =>
  technology.startsWith('technology:') ? technology : `technology:${technology}`;

/** Value of a technology fact: the versions resolved, sorted, so that equal sets compare equal. */
export const versionsValue = (versions: Iterable<string>) => JSON.stringify([...new Set(versions)].sort());
export const versionsOf = (value: string | undefined): string[] => {
  try {
    const parsed: unknown = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
};

/** Facts whose value differs from the last observation. A fact seen for the first time is not a change. */
export function diffFacts(
  previous: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
): FactChange[] {
  const changes: FactChange[] = [];
  for (const [id, before] of previous) {
    const after = current.get(id);
    if (after === before) continue;
    changes.push({ id, before, ...(after !== undefined ? { after } : {}) });
  }
  return changes.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * What a set of changes means for each artifact. An artifact that depends on none of the
 * changed facts is not in the answer: nothing happens to it.
 */
export function impactOf(
  changes: FactChange[],
  artifacts: KnowledgeArtifact[],
  satisfies: (version: string, range: string) => boolean | undefined,
): Impact[] {
  const impacts: Impact[] = [];
  for (const artifact of artifacts) {
    let worst: Impact | undefined;
    for (const dependency of artifact.dependencies) {
      const change = changes.find((item) => item.id === dependency.fact);
      if (!change) continue;
      const impact = effectOf(artifact, dependency, change, satisfies);
      if (impact && (!worst || (worst.effect === 'revalidate' && impact.effect === 'invalidate')))
        worst = impact;
    }
    if (worst) impacts.push(worst);
  }
  return impacts.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
}

function effectOf(
  artifact: KnowledgeArtifact,
  dependency: KnowledgeDependency,
  change: FactChange,
  satisfies: (version: string, range: string) => boolean | undefined,
): Impact | undefined {
  const base = { kind: artifact.kind, id: artifact.id, fact: change.id };
  if (dependency.policy === 'any-change')
    return {
      ...base,
      effect: 'invalidate',
      reason: change.after === undefined ? `${change.id} is no longer observed` : `${change.id} changed`,
    };
  const before = versionsOf(change.before);
  const after = versionsOf(change.after);
  const range = dependency.range ?? '*';
  const name = change.id.replace(/^technology:/, '');
  // The technology left the system, or moved wholly outside what the artifact was written for.
  if (after.length === 0) return { ...base, effect: 'invalidate', reason: `${name} is no longer used` };
  const inside = after.filter((version) => satisfies(version, range) === true);
  if (inside.length === 0)
    return {
      ...base,
      effect: 'invalidate',
      reason: `${name} is now ${after.join(', ')}, outside ${range}`,
    };
  // Still inside for some version in use: it stays valid there. A version it never saw
  // asks for a new evaluation, and nothing more.
  const unseen = inside.filter(
    (version) => !before.includes(version) && !(dependency.tested ?? []).includes(version),
  );
  if (unseen.length > 0)
    return {
      ...base,
      effect: 'revalidate',
      reason: `${name}@${unseen.join(', ')} is inside ${range} but was not evaluated`,
    };
  return undefined;
}

export class KnowledgeFactStore {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(deps: { db: Database; clock: Clock }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
  }

  all(workspaceId: Id): Map<string, string> {
    const rows = this.#db
      .prepare('SELECT fact_id, value FROM knowledge_facts WHERE workspace_id = ? ORDER BY fact_id')
      .all(workspaceId) as unknown as { fact_id: string; value: string }[];
    return new Map(rows.map((row) => [row.fact_id, row.value]));
  }

  /** Records what is true now for the given facts. Facts no longer watched are dropped. */
  replace(workspaceId: Id, facts: KnowledgeFact[]): void {
    const now = this.#clock.now().toISOString();
    this.#db.prepare('DELETE FROM knowledge_facts WHERE workspace_id = ?').run(workspaceId);
    const insert = this.#db.prepare(
      'INSERT INTO knowledge_facts (workspace_id, fact_id, value, observed_at) VALUES (?, ?, ?, ?)',
    );
    for (const fact of facts) insert.run(workspaceId, fact.id, fact.value, now);
  }
}
