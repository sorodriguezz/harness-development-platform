// Working Set Manager (spec §14.1, §14.3). It keeps what a task needs between inferences and
// across a resume. Reduction is deterministic and loses nothing: large outputs are offloaded
// to the artifact store and referenced; resolved observations are masked, not deleted; an
// observation that describes an open problem is never masked.
import {
  type ArtifactStore,
  approximateTokens,
  type Clock,
  type ContextItem,
  digestOf,
  type Id,
  type Observation,
} from '../core/contracts/index.ts';
import type { Database } from '../core/state/index.ts';

export interface WorkingSetState {
  observations: Observation[];
  /** Tokens removed from the working set by offloading and masking, and still recoverable. */
  savedTokens: number;
}

export interface RecordInput {
  subject: string;
  status: Observation['status'];
  /** Full output of the tool or check. */
  output: string;
  /** True while the observation describes a problem that is still open. */
  pending?: boolean;
  repositoryId?: Id;
}

export class WorkingSetManager {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #artifacts: ArtifactStore;
  readonly #maxInlineTokens: number;

  constructor(deps: { db: Database; clock: Clock; artifacts: ArtifactStore; maxInlineTokens: number }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#artifacts = deps.artifacts;
    this.#maxInlineTokens = deps.maxInlineTokens;
  }

  load(taskId: Id): WorkingSetState {
    const row = this.#db.prepare('SELECT state_json FROM working_sets WHERE task_id = ?').get(taskId) as
      | { state_json: string }
      | undefined;
    return row ? (JSON.parse(row.state_json) as WorkingSetState) : { observations: [], savedTokens: 0 };
  }

  /**
   * Records a tool or check result. The original is always kept in the artifact store; the
   * working set keeps the whole text only when it is small, otherwise its head and tail.
   */
  record(taskId: Id, input: RecordInput): Observation {
    const state = this.load(taskId);
    const originalTokens = approximateTokens(input.output);
    const artifactRef = this.#artifacts.put(input.output);
    this.#db
      .prepare(
        'INSERT OR IGNORE INTO artifact_acl (digest, workspace_id, task_id, repository_id) SELECT ?, workspace_id, id, ? FROM tasks WHERE id = ?',
      )
      .run(artifactRef, input.repositoryId ?? null, taskId);

    const offloaded = originalTokens > this.#maxInlineTokens;
    const summary = offloaded ? excerpt(input.output, this.#maxInlineTokens) : input.output;
    const observation: Observation = {
      id: `obs:${digestOf(`${input.subject}\0${artifactRef}\0${state.observations.length}`).slice(7, 19)}`,
      subject: input.subject,
      status: input.status,
      pending: input.pending ?? input.status === 'failed',
      summary,
      artifactRef,
      originalTokens,
      masked: false,
      recordedAt: this.#clock.now().toISOString(),
      ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
    };
    if (offloaded) state.savedTokens += originalTokens - approximateTokens(summary);

    // Exact duplicate of the latest observation on the same subject: nothing new to keep.
    const latest = state.observations.findLast((item) => item.subject === input.subject && !item.masked);
    if (latest?.artifactRef === artifactRef && latest.status === input.status) return latest;

    // Observation masking: an older result on the same subject is history once a newer one
    // exists — unless it still describes an open problem that the newer one did not resolve.
    for (const older of state.observations) {
      if (older.subject !== input.subject || older.masked) continue;
      const resolved = !older.pending || input.status === 'passed';
      if (!resolved) continue;
      state.savedTokens += approximateTokens(older.summary) - approximateTokens(maskedText(older));
      older.pending = false;
      older.masked = true;
      older.summary = maskedText(older);
    }
    state.observations.push(observation);
    this.#save(taskId, state);
    return observation;
  }

  /** Drops observations about content that no longer exists (e.g. a file that changed). */
  invalidate(taskId: Id, predicate: (observation: Observation) => boolean): number {
    const state = this.load(taskId);
    const kept = state.observations.filter((observation) => !predicate(observation));
    const removed = state.observations.length - kept.length;
    if (removed > 0) this.#save(taskId, { ...state, observations: kept });
    return removed;
  }

  /**
   * Deterministic compaction: masked history collapses to one line per subject. Pending
   * observations and everything protected are left exactly as they are.
   */
  compact(taskId: Id): { before: number; after: number; removed: number } {
    const state = this.load(taskId);
    const before = tokensOf(state.observations);
    const latestMasked = new Map<string, Observation>();
    const kept: Observation[] = [];
    for (const observation of state.observations) {
      if (observation.masked) latestMasked.set(observation.subject, observation);
      else kept.push(observation);
    }
    const subjectsStillLive = new Set(kept.map((observation) => observation.subject));
    const observations = [
      ...[...latestMasked.values()].filter((observation) => !subjectsStillLive.has(observation.subject)),
      ...kept,
    ].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
    const after = tokensOf(observations);
    this.#save(taskId, { observations, savedTokens: state.savedTokens + (before - after) });
    return { before, after, removed: state.observations.length - observations.length };
  }

  /** The working set as context items: current state, with references to the originals. */
  items(taskId: Id): ContextItem[] {
    return this.load(taskId).observations.map((observation) => {
      const content = `${observation.subject}: ${observation.status}${observation.pending ? ' (open)' : ''}\n${observation.summary}${
        observation.artifactRef ? `\n[full output: ${observation.artifactRef}]` : ''
      }`;
      return {
        id: observation.id,
        kind: 'tool-result' as const,
        level: 'C6' as const,
        title: `Observation: ${observation.subject}`,
        content,
        contentHash: digestOf(content),
        estimatedTokens: approximateTokens(content),
        // An open problem is what the next step is about; resolved history matters least.
        relevance: observation.pending ? 0.95 : observation.masked ? 0.1 : 0.6,
        protected: observation.pending,
        ...(observation.artifactRef ? { sourceRef: observation.artifactRef } : {}),
        ...(observation.repositoryId ? { repositoryId: observation.repositoryId } : {}),
      };
    });
  }

  #save(taskId: Id, state: WorkingSetState): void {
    this.#db
      .prepare(
        `INSERT INTO working_sets (task_id, state_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
      )
      .run(taskId, JSON.stringify(state), this.#clock.now().toISOString());
  }
}

function maskedText(observation: Observation): string {
  return `[superseded ${observation.status} result; original kept as ${observation.artifactRef ?? 'artifact'}]`;
}

function tokensOf(observations: Observation[]): number {
  return observations.reduce((sum, observation) => sum + approximateTokens(observation.summary), 0);
}

/** Head and tail of a long output: where commands and errors usually are. */
function excerpt(output: string, maxTokens: number): string {
  const lines = output.split('\n');
  const budgetChars = maxTokens * 3;
  const head: string[] = [];
  const tail: string[] = [];
  let used = 0;
  let top = 0;
  let bottom = lines.length - 1;
  while (top <= bottom && used < budgetChars) {
    // Errors are at the end more often than at the start: take two tail lines per head line.
    for (const fromTail of [true, true, false]) {
      if (top > bottom) break;
      const line = (fromTail ? lines[bottom] : lines[top]) ?? '';
      if (used + line.length > budgetChars && head.length + tail.length > 0) {
        used = budgetChars;
        break;
      }
      used += line.length + 1;
      if (fromTail) {
        tail.unshift(line);
        bottom -= 1;
      } else {
        head.push(line);
        top += 1;
      }
    }
  }
  const omitted = bottom - top + 1;
  return [
    ...head,
    ...(omitted > 0 ? [`[... ${omitted} lines omitted; full output kept as an artifact ...]`] : []),
    ...tail,
  ].join('\n');
}
