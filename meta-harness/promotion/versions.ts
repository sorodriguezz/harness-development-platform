// Versions of harness.yaml (spec §18.5). Every text that was in use is kept exactly, so that
// a promotion can be gone back from and what was active at any time can be told.
import {
  type ArtifactStore,
  type Clock,
  type Digest,
  digestOfValue,
  type HarnessVersion,
  HdpError,
  type Id,
} from '../../core/contracts/index.ts';
import { type Database, immediate, nextSequenceId } from '../../core/state/index.ts';

interface Row {
  state_json: string;
}

/** Digest of a harness.yaml text. `undefined`: there is no file, everything is a default. */
export const harnessDigest = (text: string | undefined): Digest => digestOfValue({ harness: text ?? null });

export class HarnessVersionStore {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #artifacts: ArtifactStore;

  constructor(deps: { db: Database; clock: Clock; artifacts: ArtifactStore }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#artifacts = deps.artifacts;
  }

  /** Keeps a text as a version. The same text is kept once. */
  register(
    workspaceId: Id,
    text: string | undefined,
    input: Pick<HarnessVersion, 'status' | 'origin' | 'createdBy'> & { experimentId?: Id; resultId?: Id },
  ): HarnessVersion {
    return immediate(this.#db, () => {
      const digest = harnessDigest(text);
      const existing = this.findByDigest(workspaceId, digest);
      if (existing) return existing;
      const now = this.#clock.now().toISOString();
      const record: HarnessVersion = {
        id: nextSequenceId(this.#db, 'harness_version', 'HCV'),
        workspaceId,
        digest,
        ...(text === undefined ? {} : { contentRef: this.#artifacts.put(text, 'application/yaml') }),
        status: input.status,
        origin: input.origin,
        ...(input.experimentId ? { experimentId: input.experimentId } : {}),
        ...(input.resultId ? { resultId: input.resultId } : {}),
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
      };
      this.#db
        .prepare(
          `INSERT INTO harness_versions (id, workspace_id, digest, status, state_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(record.id, workspaceId, digest, record.status, JSON.stringify(record), now, now);
      return record;
    });
  }

  get(workspaceId: Id, id: Id): HarnessVersion {
    const row = this.#db
      .prepare('SELECT state_json FROM harness_versions WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as Row | undefined;
    if (!row) throw new HdpError('not-found', `harness version ${id} does not exist`);
    return JSON.parse(row.state_json) as HarnessVersion;
  }

  list(workspaceId: Id): HarnessVersion[] {
    const rows = this.#db
      .prepare('SELECT state_json FROM harness_versions WHERE workspace_id = ? ORDER BY created_at, id')
      .all(workspaceId) as unknown as Row[];
    return rows.map((row) => JSON.parse(row.state_json) as HarnessVersion);
  }

  findByDigest(workspaceId: Id, digest: Digest): HarnessVersion | undefined {
    return this.list(workspaceId).find((record) => record.digest === digest);
  }

  /** The exact text of a version. `undefined`: that version was "no file". */
  content(record: HarnessVersion): string | undefined {
    if (!record.contentRef) return undefined;
    const content = this.#artifacts.get(record.contentRef);
    if (!content) throw new HdpError('internal', `the content of ${record.id} is missing`);
    return Buffer.from(content).toString('utf8');
  }

  update(
    workspaceId: Id,
    id: Id,
    change: Partial<
      Pick<HarnessVersion, 'status' | 'statusReason' | 'origin' | 'experimentId' | 'resultId' | 'replaces'>
    >,
  ): HarnessVersion {
    const next = { ...this.get(workspaceId, id), ...change, updatedAt: this.#clock.now().toISOString() };
    if (!next.statusReason) delete next.statusReason;
    this.#db
      .prepare(
        'UPDATE harness_versions SET status = ?, state_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
      )
      .run(next.status, JSON.stringify(next), next.updatedAt, workspaceId, id);
    return next;
  }
}
