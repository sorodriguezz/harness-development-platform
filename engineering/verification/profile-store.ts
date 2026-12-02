import type { Clock, Digest, Id } from '../../core/contracts/index.ts';
import type { Database } from '../../core/state/index.ts';
import type { ApprovedProfile, QualityProfile } from './profile.ts';

interface Row {
  digest: string;
  body_json: string;
  approved_by: string;
  approved_at: string;
}

/**
 * Quality profiles as approved by a user. Verification runs the approved copy kept here, so
 * editing the profile file inside a repository cannot change what is checked.
 */
export class QualityProfileStore {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  approve(
    workspaceId: Id,
    repositoryId: Id,
    profile: QualityProfile,
    digest: Digest,
    approvedBy: Id,
  ): ApprovedProfile {
    const approvedAt = this.#clock.now().toISOString();
    this.#db
      .prepare(
        `INSERT INTO quality_profiles (workspace_id, repository_id, digest, body_json, approved_by, approved_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, repository_id) DO UPDATE SET digest = excluded.digest,
           body_json = excluded.body_json, approved_by = excluded.approved_by, approved_at = excluded.approved_at`,
      )
      .run(workspaceId, repositoryId, digest, JSON.stringify(profile), approvedBy, approvedAt);
    return { digest, profile, approvedBy, approvedAt };
  }

  get(workspaceId: Id, repositoryId: Id): ApprovedProfile | undefined {
    const row = this.#db
      .prepare('SELECT * FROM quality_profiles WHERE workspace_id = ? AND repository_id = ?')
      .get(workspaceId, repositoryId) as Row | undefined;
    if (!row) return undefined;
    return {
      digest: row.digest,
      profile: JSON.parse(row.body_json) as QualityProfile,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
    };
  }
}
