// Versions of a skill (spec §11.5). The directory of a skill holds the version in use; every
// version that was a candidate, was promoted or was replaced is kept here with its exact
// text, so that what is active can be explained and gone back from.
import {
  type ArtifactStore,
  type Clock,
  type DatasetSplit,
  HdpError,
  type Id,
  type SkillVersionRecord,
  type SkillVersionStatus,
} from '../../core/contracts/index.ts';
import { type Database, immediate, nextSequenceId } from '../../core/state/index.ts';
import type { Skill } from './registry.ts';

/**
 * Statuses in which a skill is not loaded for any task. `archived` is not one of them: a
 * version is archived when someone replaces the files by hand, and nothing was found wrong
 * with it, so putting the same files back by hand brings it back.
 */
const NOT_LOADABLE: SkillVersionStatus[] = ['candidate', 'stale', 'quarantined', 'deprecated'];

interface Row {
  state_json: string;
}

export class SkillVersionStore {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #artifacts: ArtifactStore;

  constructor(deps: { db: Database; clock: Clock; artifacts: ArtifactStore }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#artifacts = deps.artifacts;
  }

  /** Keeps a version. The same text of the same skill is kept once. */
  register(
    workspaceId: Id,
    skill: Pick<Skill, 'id' | 'version' | 'digest' | 'files'>,
    input: {
      status: SkillVersionStatus;
      origin: SkillVersionRecord['origin'];
      createdBy: Id;
      parentId?: Id;
      optimizer?: string;
      learnedFrom?: string[];
      dataset?: DatasetSplit;
    },
  ): SkillVersionRecord {
    return immediate(this.#db, () => {
      const existing = this.findByDigest(workspaceId, skill.id, skill.digest);
      if (existing) return existing;
      const now = this.#clock.now().toISOString();
      const record: SkillVersionRecord = {
        id: nextSequenceId(this.#db, 'skill_version', 'SKV'),
        workspaceId,
        skillId: skill.id,
        version: skill.version,
        status: input.status,
        digest: skill.digest,
        contentRef: this.#artifacts.put(JSON.stringify(skill.files), 'application/json'),
        ...(input.parentId ? { parentId: input.parentId } : {}),
        origin: input.origin,
        ...(input.optimizer ? { optimizer: input.optimizer } : {}),
        learnedFrom: [...new Set(input.learnedFrom ?? [])].sort(),
        ...(input.dataset ? { dataset: input.dataset } : {}),
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
      };
      this.#db
        .prepare(
          `INSERT INTO skill_versions (id, workspace_id, skill_id, status, digest, state_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          workspaceId,
          skill.id,
          record.status,
          record.digest,
          JSON.stringify(record),
          now,
          now,
        );
      return record;
    });
  }

  get(workspaceId: Id, id: Id): SkillVersionRecord {
    const row = this.#db
      .prepare('SELECT state_json FROM skill_versions WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as Row | undefined;
    if (!row) throw new HdpError('not-found', `skill version ${id} does not exist`);
    return JSON.parse(row.state_json) as SkillVersionRecord;
  }

  list(workspaceId: Id, skillId?: string): SkillVersionRecord[] {
    const rows = this.#db
      .prepare('SELECT state_json FROM skill_versions WHERE workspace_id = ? ORDER BY created_at, id')
      .all(workspaceId) as unknown as Row[];
    return rows
      .map((row) => JSON.parse(row.state_json) as SkillVersionRecord)
      .filter((record) => !skillId || record.skillId === skillId);
  }

  findByDigest(workspaceId: Id, skillId: string, digest: string): SkillVersionRecord | undefined {
    return this.list(workspaceId, skillId).find((record) => record.digest === digest);
  }

  /** The two files of a version, exactly as they were. */
  files(record: SkillVersionRecord): Skill['files'] {
    const content = this.#artifacts.get(record.contentRef);
    if (!content) throw new HdpError('internal', `the content of ${record.id} is missing`);
    return JSON.parse(Buffer.from(content).toString('utf8')) as Skill['files'];
  }

  update(
    workspaceId: Id,
    id: Id,
    change: Partial<Pick<SkillVersionRecord, 'status' | 'statusReason' | 'evaluationId'>>,
  ): SkillVersionRecord {
    const next = { ...this.get(workspaceId, id), ...change, updatedAt: this.#clock.now().toISOString() };
    if (!next.statusReason) delete next.statusReason;
    this.#db
      .prepare(
        'UPDATE skill_versions SET status = ?, state_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
      )
      .run(next.status, JSON.stringify(next), next.updatedAt, workspaceId, id);
    return next;
  }

  /**
   * Installed skills that must not be loaded, with the reason. A skill nobody recorded
   * anything about is loadable: the registry already validated it.
   */
  blocked(workspaceId: Id, installed: Pick<Skill, 'id' | 'digest'>[]): Map<string, string> {
    const blocked = new Map<string, string>();
    const records = this.list(workspaceId);
    for (const skill of installed) {
      const record = records.find((item) => item.skillId === skill.id && item.digest === skill.digest);
      if (record && NOT_LOADABLE.includes(record.status))
        blocked.set(
          skill.id,
          record.statusReason ? `${record.status}: ${record.statusReason}` : record.status,
        );
    }
    return blocked;
  }
}
