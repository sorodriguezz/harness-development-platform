// Evidence Store (spec §7.7, K-04, K-06). Reports are append-only and raw outputs are kept in
// a content-addressed artifact store under the runtime state, outside any repository.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArtifactStore, Clock, Digest, Id, VerificationReport } from '../../core/contracts/index.ts';
import { type Database, immediate, nextSequenceId } from '../../core/state/index.ts';

export class FileArtifactStore implements ArtifactStore {
  readonly #db: Database;
  readonly #dir: string;
  readonly #clock: Clock;

  constructor(db: Database, dir: string, clock: Clock) {
    this.#db = db;
    this.#dir = dir;
    this.#clock = clock;
  }

  put(content: string | Uint8Array, mediaType = 'text/plain'): Digest {
    const bytes = typeof content === 'string' ? Buffer.from(content) : content;
    const hex = createHash('sha256').update(bytes).digest('hex');
    const digest: Digest = `sha256:${hex}`;
    const path = join(this.#dir, hex);
    if (!existsSync(path)) {
      mkdirSync(this.#dir, { recursive: true });
      writeFileSync(path, bytes);
    }
    this.#db
      .prepare('INSERT OR IGNORE INTO artifacts (digest, size, media_type, created_at) VALUES (?, ?, ?, ?)')
      .run(digest, bytes.length, mediaType, this.#clock.now().toISOString());
    return digest;
  }

  get(digest: Digest): Uint8Array | undefined {
    const path = join(this.#dir, digest.replace(/^sha256:/, ''));
    if (!existsSync(path)) return undefined;
    const bytes = readFileSync(path);
    // An artifact that no longer matches its digest is not evidence of anything.
    const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    return actual === digest ? bytes : undefined;
  }
}

export class EvidenceStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  save(report: Omit<VerificationReport, 'id'>): VerificationReport {
    return immediate(this.#db, () => {
      const id = nextSequenceId(this.#db, 'verification', 'VER');
      const full: VerificationReport = { id, ...report };
      this.#db
        .prepare(
          `INSERT INTO verification_runs (id, workspace_id, task_id, status, specification_version,
             report_json, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          report.workspaceId,
          report.taskId,
          report.status,
          report.specificationVersion,
          JSON.stringify(full),
          report.startedAt,
          report.finishedAt,
        );
      return full;
    });
  }

  latest(taskId: Id): VerificationReport | undefined {
    const row = this.#db
      .prepare('SELECT report_json FROM verification_runs WHERE task_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(taskId) as { report_json: string } | undefined;
    return row ? (JSON.parse(row.report_json) as VerificationReport) : undefined;
  }

  list(taskId: Id): VerificationReport[] {
    const rows = this.#db
      .prepare('SELECT report_json FROM verification_runs WHERE task_id = ? ORDER BY rowid')
      .all(taskId) as unknown as { report_json: string }[];
    return rows.map((row) => JSON.parse(row.report_json) as VerificationReport);
  }
}

/** Baseline metrics for the legacy ratchet, measured once per commit, check and profile. */
export class BaselineMetricCache {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  get(key: BaselineKey): number | undefined {
    const row = this.#db
      .prepare(
        `SELECT metric FROM baseline_metrics WHERE workspace_id = ? AND repository_id = ? AND commit_oid = ?
           AND check_id = ? AND profile_digest = ?`,
      )
      .get(key.workspaceId, key.repositoryId, key.commitOid, key.checkId, key.profileDigest) as
      | { metric: number }
      | undefined;
    return row?.metric;
  }

  set(key: BaselineKey, metric: number): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO baseline_metrics (workspace_id, repository_id, commit_oid, check_id,
           profile_digest, metric, measured_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        key.workspaceId,
        key.repositoryId,
        key.commitOid,
        key.checkId,
        key.profileDigest,
        metric,
        this.#clock.now().toISOString(),
      );
  }
}

export interface BaselineKey {
  workspaceId: Id;
  repositoryId: Id;
  commitOid: string;
  checkId: string;
  profileDigest: Digest;
}
