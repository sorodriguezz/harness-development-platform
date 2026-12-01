// Usage reports read from the ledger. Every figure states how it was obtained: confirmed
// usage, retained uncertain bounds and in-flight reservations are never merged silently.
import type { Id, Phase } from '../../core/contracts/index.ts';
import type { Database } from '../../core/state/index.ts';

export interface UsageSummary {
  key: string;
  /** Tokens confirmed by settlement. */
  confirmedTokens: number;
  /** Tokens retained because real usage is unknown. */
  uncertainTokens: number;
  /** Tokens held by in-flight reservations. */
  reservedTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  modelCalls: number;
  reservations: number;
}

const SUMMARY_COLUMNS = `
  COALESCE(SUM(CASE WHEN r.status = 'settled' THEN r.charged_tokens ELSE 0 END), 0) AS confirmedTokens,
  COALESCE(SUM(CASE WHEN r.status = 'uncertain' THEN r.charged_tokens ELSE 0 END), 0) AS uncertainTokens,
  COALESCE(SUM(CASE WHEN r.status = 'reserved' THEN r.reserved_tokens ELSE 0 END), 0) AS reservedTokens,
  COALESCE(SUM(u.total_input_tokens), 0) AS inputTokens,
  COALESCE(SUM(u.cache_read_tokens + u.cache_write_tokens), 0) AS cachedInputTokens,
  COALESCE(SUM(u.output_tokens), 0) AS outputTokens,
  COALESCE(SUM(r.charged_model_calls), 0) AS modelCalls,
  COUNT(r.id) AS reservations`;

function summarize(db: Database, keyExpression: string, where: string, params: string[]): UsageSummary[] {
  return db
    .prepare(
      `SELECT ${keyExpression} AS key, ${SUMMARY_COLUMNS}
       FROM reservations r LEFT JOIN usage_records u ON u.reservation_id = r.id
       WHERE ${where} GROUP BY key ORDER BY key`,
    )
    .all(...params) as unknown as UsageSummary[];
}

export function usageByTask(db: Database, workspaceId: Id): UsageSummary[] {
  return summarize(db, 'r.task_id', 'r.workspace_id = ?', [workspaceId]);
}

/** Inferences not attributed to a repository are grouped under `(none)`. */
export function usageByRepository(db: Database, workspaceId: Id): UsageSummary[] {
  return summarize(db, `COALESCE(r.repository_id, '(none)')`, 'r.workspace_id = ?', [workspaceId]);
}

/** Harness tax by phase (spec §22.5). Each token belongs to exactly one phase. */
export function usageByPhase(db: Database, workspaceId: Id, taskId?: Id): (UsageSummary & { key: Phase })[] {
  const where = taskId ? 'r.workspace_id = ? AND r.task_id = ?' : 'r.workspace_id = ?';
  const params = taskId ? [workspaceId, taskId] : [workspaceId];
  return summarize(db, 'r.phase', where, params) as (UsageSummary & { key: Phase })[];
}

export interface ReservationHistoryEntry {
  reservationId: Id;
  createdAt: string;
  phase: Phase;
  provider: string;
  model: string | null;
  mode: string;
  status: string;
  reservedTokens: number;
  chargedTokens: number;
  modelCalls: number;
  precision: string | null;
  uncertainReason: string | null;
}

export function reservationHistory(db: Database, taskId: Id): ReservationHistoryEntry[] {
  return db
    .prepare(
      `SELECT r.id AS reservationId, r.created_at AS createdAt, r.phase, r.provider, r.model,
              r.governance_mode AS mode, r.status, r.reserved_tokens AS reservedTokens,
              r.charged_tokens AS chargedTokens, r.charged_model_calls AS modelCalls,
              u.precision, r.uncertain_reason AS uncertainReason
       FROM reservations r LEFT JOIN usage_records u ON u.reservation_id = r.id
       WHERE r.task_id = ? ORDER BY r.created_at, r.id`,
    )
    .all(taskId) as unknown as ReservationHistoryEntry[];
}
