// Token ledger with atomic reservations (spec §13.4, invariants K-02, K-03, K-08).
//
// Rule enforced in one write transaction, for every limit a reservation applies to:
//   consumed + uncertain + activeReservations + newReservation <= authorizedLimit
// Limits may cross (task, workspace, user...) instead of forming a strict hierarchy, so a
// reservation is linked to a set of budgets and must fit in all of them.
import {
  type BudgetScopeKind,
  type BudgetState,
  type BudgetStatus,
  type Clock,
  type GovernanceMode,
  HdpError,
  type Id,
  type IdGenerator,
  type InferenceReservation,
  type Phase,
  type ReservationStatus,
  type ResourceUsage,
} from '../../core/contracts/index.ts';
import { type Database, type EventJournal, immediate, nextSequenceId } from '../../core/state/index.ts';

export interface CreateBudgetInput {
  workspaceId: Id;
  scopeKind: BudgetScopeKind;
  scopeRef: string;
  maxTokens: number;
  /** Ceiling the limit may later be raised to without a new authorization. */
  ceilingTokens?: number;
  maxModelCalls?: number;
  finalizationReservePercent?: number;
  principalId: Id;
  taskId?: Id;
}

export interface ReserveInput {
  workspaceId: Id;
  taskId: Id;
  agentId: Id;
  principalId: Id;
  phase: Phase;
  /** Every limit the reservation must fit in. */
  budgetIds: Id[];
  estimatedInputTokens: number;
  maxOutputTokens: number;
  reservedTokens: number;
  provider: string;
  model?: string;
  mode: GovernanceMode;
  repositoryId?: Id;
  idempotencyKey: string;
  /** How long the reservation may stay open before recovery treats it as interrupted. */
  leaseMs: number;
}

export interface ReservationRecord extends InferenceReservation {
  workspaceId: Id;
  provider: string;
  model?: string;
  mode: GovernanceMode;
  repositoryId?: Id;
  chargedTokens: number;
  chargedModelCalls: number;
  budgetIds: Id[];
  uncertainReason?: string;
  createdAt: string;
  closedAt?: string;
}

interface ReservationRow {
  id: string;
  idempotency_key: string;
  workspace_id: string;
  task_id: string;
  agent_id: string;
  phase: Phase;
  repository_id: string | null;
  provider: string;
  model: string | null;
  governance_mode: GovernanceMode;
  estimated_input_tokens: number;
  max_output_tokens: number;
  reserved_tokens: number;
  status: ReservationStatus;
  charged_tokens: number;
  charged_model_calls: number;
  uncertain_reason: string | null;
  owner_pid: number;
  lease_expires_at: string;
  created_at: string;
  closed_at: string | null;
}

interface BudgetRow {
  id: string;
  workspace_id: string;
  scope_kind: BudgetScopeKind;
  scope_ref: string;
  max_tokens: number;
  ceiling_tokens: number;
  max_model_calls: number | null;
  finalization_reserve_percent: number;
  status: BudgetStatus;
  blocked_reason: string | null;
}

interface Totals {
  consumed: number;
  uncertain: number;
  reserved: number;
  calls: number;
  non_final_used: number;
}

type Denial = {
  budgetId: Id;
  code: 'budget-exhausted' | 'budget-blocked';
  reason: string;
  state: BudgetState;
};

export class TokenLedger {
  readonly #db: Database;
  readonly #journal: EventJournal;
  readonly #clock: Clock;
  readonly #ids: IdGenerator;

  constructor(deps: { db: Database; journal: EventJournal; clock: Clock; ids: IdGenerator }) {
    this.#db = deps.db;
    this.#journal = deps.journal;
    this.#clock = deps.clock;
    this.#ids = deps.ids;
  }

  createBudget(input: CreateBudgetInput): BudgetState {
    const ceilingTokens = input.ceilingTokens ?? input.maxTokens;
    assertTokens(input.maxTokens, 'maxTokens');
    if (ceilingTokens < input.maxTokens) throw new RangeError('ceilingTokens must be >= maxTokens');
    return immediate(this.#db, () => {
      const id = nextSequenceId(this.#db, 'budget', 'BUD');
      this.#db
        .prepare(
          `INSERT INTO budgets (id, workspace_id, scope_kind, scope_ref, max_tokens, ceiling_tokens,
             max_model_calls, finalization_reserve_percent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.workspaceId,
          input.scopeKind,
          input.scopeRef,
          input.maxTokens,
          ceilingTokens,
          input.maxModelCalls ?? null,
          input.finalizationReservePercent ?? 0,
          this.#now(),
        );
      this.#journal.append({
        type: 'budget.allocated',
        workspaceId: input.workspaceId,
        principalId: input.principalId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        payload: {
          budgetId: id,
          scopeKind: input.scopeKind,
          scopeRef: input.scopeRef,
          maxTokens: input.maxTokens,
          ceilingTokens,
          maxModelCalls: input.maxModelCalls ?? null,
        },
      });
      return this.getState(id);
    });
  }

  /**
   * Reserves resources before an inference starts. Either the reservation fits in every
   * applicable limit and is recorded, or nothing is reserved and a denial is journaled.
   * Replaying the same idempotency key returns the original reservation.
   */
  reserveAtomic(input: ReserveInput): { reservation: ReservationRecord; replayed: boolean } {
    assertTokens(input.reservedTokens, 'reservedTokens');
    if (input.budgetIds.length === 0)
      throw new HdpError('internal', 'a reservation needs at least one budget');
    type Outcome = { reservation: ReservationRecord; replayed: boolean } | { denial: Denial };
    const outcome = immediate(this.#db, (): Outcome => {
      const existing = this.#db
        .prepare('SELECT * FROM reservations WHERE idempotency_key = ?')
        .get(input.idempotencyKey) as ReservationRow | undefined;
      if (existing) return { reservation: this.#toRecord(existing), replayed: true };

      const denial = this.#firstDenial(input);
      if (denial) {
        this.#journal.append({
          type: 'budget.denied',
          workspaceId: input.workspaceId,
          principalId: input.principalId,
          taskId: input.taskId,
          payload: {
            budgetId: denial.budgetId,
            reason: denial.reason,
            phase: input.phase,
            requestedTokens: input.reservedTokens,
            availableTokens: denial.state.availableTokens,
          },
        });
        return { denial };
      }

      const id = this.#ids.uuid();
      const createdAt = this.#now();
      const leaseExpiresAt = new Date(this.#clock.now().getTime() + input.leaseMs).toISOString();
      this.#db
        .prepare(
          `INSERT INTO reservations (id, idempotency_key, workspace_id, task_id, agent_id, phase,
             repository_id, provider, model, governance_mode, estimated_input_tokens, max_output_tokens,
             reserved_tokens, status, owner_pid, lease_expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`,
        )
        .run(
          id,
          input.idempotencyKey,
          input.workspaceId,
          input.taskId,
          input.agentId,
          input.phase,
          input.repositoryId ?? null,
          input.provider,
          input.model ?? null,
          input.mode,
          input.estimatedInputTokens,
          input.maxOutputTokens,
          input.reservedTokens,
          process.pid,
          leaseExpiresAt,
          createdAt,
        );
      const link = this.#db.prepare(
        'INSERT INTO reservation_budgets (reservation_id, budget_id) VALUES (?, ?)',
      );
      for (const budgetId of new Set(input.budgetIds)) link.run(id, budgetId);
      this.#journal.append({
        type: 'budget.reserved',
        workspaceId: input.workspaceId,
        principalId: input.principalId,
        taskId: input.taskId,
        correlationId: id,
        payload: {
          reservationId: id,
          budgetIds: input.budgetIds,
          phase: input.phase,
          reservedTokens: input.reservedTokens,
          provider: input.provider,
          mode: input.mode,
        },
      });
      return { reservation: this.#mustGet(id), replayed: false };
    });

    if ('denial' in outcome) {
      const { denial } = outcome;
      throw new HdpError(denial.code, `budget ${denial.budgetId}: ${denial.reason}`, {
        budgetId: denial.budgetId,
        requestedTokens: input.reservedTokens,
        availableTokens: denial.state.availableTokens,
        availableBeforeFinalizationTokens: denial.state.availableBeforeFinalizationTokens,
      });
    }
    return outcome;
  }

  /**
   * Records real usage exactly once. A second settlement of the same reservation changes
   * nothing. Late usage for a released or uncertain reservation is still charged: confirmed
   * consumption always replaces an estimate.
   */
  settleOnce(
    reservationId: Id,
    usage: ResourceUsage,
    extra: { rawUsage?: unknown; mapperVersion?: string; principalId: Id },
  ): { applied: boolean; overrun: boolean; reservation: ReservationRecord } {
    return immediate(this.#db, () => {
      const row = this.#mustGetRow(reservationId);
      if (row.status === 'settled') {
        return { applied: false, overrun: false, reservation: this.#toRecord(row) };
      }
      const chargedTokens = usage.tokens.totalTokens;
      const chargedCalls = Math.max(1, usage.modelCalls);
      this.#db
        .prepare(
          `UPDATE reservations SET status = 'settled', charged_tokens = ?, charged_model_calls = ?,
             closed_at = ? WHERE id = ?`,
        )
        .run(chargedTokens, chargedCalls, this.#now(), reservationId);
      this.#db
        .prepare(
          `INSERT INTO usage_records (id, reservation_id, uncached_input_tokens, cache_read_tokens,
             cache_write_tokens, total_input_tokens, output_tokens, reasoning_tokens, total_tokens, source,
             precision, model_calls, tool_calls, wall_time_ms, estimated_cost_usd, raw_usage_json,
             mapper_version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.#ids.uuid(),
          reservationId,
          usage.tokens.uncachedInputTokens,
          usage.tokens.cacheReadTokens,
          usage.tokens.cacheWriteTokens,
          usage.tokens.totalInputTokens,
          usage.tokens.outputTokens,
          usage.tokens.reasoningTokens ?? null,
          usage.tokens.totalTokens,
          usage.tokens.source,
          usage.tokens.precision,
          chargedCalls,
          usage.toolCalls,
          Math.round(usage.wallTimeMs),
          usage.estimatedCostUsd ?? null,
          extra.rawUsage === undefined ? null : JSON.stringify(extra.rawUsage),
          extra.mapperVersion ?? null,
          this.#now(),
        );

      const overrun = chargedTokens > row.reserved_tokens;
      const base = {
        workspaceId: row.workspace_id,
        principalId: extra.principalId,
        taskId: row.task_id,
        correlationId: reservationId,
      };
      if (overrun) {
        this.#journal.append({
          ...base,
          type: 'budget.overrun',
          payload: {
            reservationId,
            reservedTokens: row.reserved_tokens,
            chargedTokens,
            mode: row.governance_mode,
            provider: row.provider,
          },
        });
      }
      for (const budgetId of this.#budgetIdsOf(reservationId)) {
        const state = this.getState(budgetId);
        const used = state.consumedTokens + state.uncertainTokens + state.reservedTokens;
        if (state.status !== 'open') continue;
        // A provider that exceeds a strict reservation broke the contract the reservation
        // relies on: stop new calls until a human reviews it.
        if (overrun && row.governance_mode === 'strict') {
          this.#block(budgetId, 'provider-exceeded-reservation', base);
        } else if (used > state.maxTokens) {
          this.#block(budgetId, 'limit-exceeded', base);
        }
      }
      this.#journal.append({
        ...base,
        type: 'budget.settled',
        payload: {
          reservationId,
          previousStatus: row.status,
          reservedTokens: row.reserved_tokens,
          chargedTokens,
          modelCalls: chargedCalls,
          precision: usage.tokens.precision,
        },
      });
      return { applied: true, overrun, reservation: this.#mustGet(reservationId) };
    });
  }

  /** Releases a reservation whose call provably consumed nothing. Never releases twice. */
  release(reservationId: Id, reason: string, principalId: Id): { applied: boolean } {
    return immediate(this.#db, () => {
      const row = this.#mustGetRow(reservationId);
      if (row.status !== 'reserved') return { applied: false };
      this.#db
        .prepare(`UPDATE reservations SET status = 'released', closed_at = ? WHERE id = ?`)
        .run(this.#now(), reservationId);
      this.#journal.append({
        type: 'budget.released',
        workspaceId: row.workspace_id,
        principalId,
        taskId: row.task_id,
        correlationId: reservationId,
        payload: { reservationId, releasedTokens: row.reserved_tokens, reason },
      });
      return { applied: true };
    });
  }

  /**
   * Usage is unknown after a failure or cancellation: keep the whole reserved amount charged
   * as a prudent bound until real usage is reconciled.
   */
  markUncertain(reservationId: Id, reason: string, principalId: Id): { applied: boolean } {
    return immediate(this.#db, () => {
      const row = this.#mustGetRow(reservationId);
      if (row.status !== 'reserved') return { applied: false };
      this.#db
        .prepare(
          `UPDATE reservations SET status = 'uncertain', charged_tokens = reserved_tokens,
             charged_model_calls = 1, uncertain_reason = ?, closed_at = ? WHERE id = ?`,
        )
        .run(reason, this.#now(), reservationId);
      this.#journal.append({
        type: 'budget.uncertain',
        workspaceId: row.workspace_id,
        principalId,
        taskId: row.task_id,
        correlationId: reservationId,
        payload: { reservationId, retainedTokens: row.reserved_tokens, reason },
      });
      return { applied: true };
    });
  }

  /**
   * Startup recovery: reservations left open by a process that died, or whose lease expired,
   * become `uncertain`. Their tokens stay charged; nothing is silently released.
   */
  recoverInterrupted(principalId: Id): Id[] {
    const now = this.#now();
    const open = this.#db
      .prepare(`SELECT id, owner_pid, lease_expires_at FROM reservations WHERE status = 'reserved'`)
      .all() as unknown as Pick<ReservationRow, 'id' | 'owner_pid' | 'lease_expires_at'>[];
    const recovered: Id[] = [];
    for (const row of open) {
      const expired = row.lease_expires_at < now;
      const ownerDead = row.owner_pid !== process.pid && !isProcessAlive(row.owner_pid);
      if (!expired && !ownerDead) continue;
      const reason = ownerDead ? 'owner-process-died' : 'lease-expired';
      if (this.markUncertain(row.id, reason, principalId).applied) recovered.push(row.id);
    }
    return recovered;
  }

  /** Sets the limit once classification is known. Used tokens are kept as they are. */
  resize(
    budgetId: Id,
    limits: {
      maxTokens: number;
      ceilingTokens: number;
      maxModelCalls?: number;
      finalizationReservePercent?: number;
    },
    context: { principalId: Id; taskId?: Id; reason: string },
  ): BudgetState {
    assertTokens(limits.maxTokens, 'maxTokens');
    if (limits.ceilingTokens < limits.maxTokens) throw new RangeError('ceilingTokens must be >= maxTokens');
    return immediate(this.#db, () => {
      const row = this.#mustGetBudget(budgetId);
      this.#db
        .prepare(
          `UPDATE budgets SET max_tokens = ?, ceiling_tokens = ?, max_model_calls = ?,
             finalization_reserve_percent = ? WHERE id = ?`,
        )
        .run(
          limits.maxTokens,
          limits.ceilingTokens,
          limits.maxModelCalls ?? null,
          limits.finalizationReservePercent ?? row.finalization_reserve_percent,
          budgetId,
        );
      this.#journal.append({
        type: 'budget.resized',
        workspaceId: row.workspace_id,
        principalId: context.principalId,
        ...(context.taskId ? { taskId: context.taskId } : {}),
        payload: { budgetId, previousMaxTokens: row.max_tokens, ...limits, reason: context.reason },
      });
      return this.getState(budgetId);
    });
  }

  /**
   * Raises the authorized limit. Up to the ceiling it is a reallocation of what was already
   * granted; beyond it the caller must have obtained a new authorization (K-08), which is
   * recorded in the event. Authorization itself is decided by the kernel, not here.
   */
  expand(
    budgetId: Id,
    newMaxTokens: number,
    context: { principalId: Id; taskId?: Id; reason: string; beyondCeilingAuthorized?: boolean },
  ): BudgetState {
    assertTokens(newMaxTokens, 'newMaxTokens');
    return immediate(this.#db, () => {
      const row = this.#mustGetBudget(budgetId);
      if (newMaxTokens < row.max_tokens) throw new HdpError('usage', 'expand cannot lower a limit');
      const beyond = newMaxTokens > row.ceiling_tokens;
      if (beyond && !context.beyondCeilingAuthorized) {
        throw new HdpError(
          'authorization-denied',
          `budget ${budgetId}: ${newMaxTokens} exceeds the granted ceiling of ${row.ceiling_tokens} tokens`,
          { budgetId, ceilingTokens: row.ceiling_tokens },
        );
      }
      const ceiling = Math.max(row.ceiling_tokens, newMaxTokens);
      this.#db
        .prepare('UPDATE budgets SET max_tokens = ?, ceiling_tokens = ? WHERE id = ?')
        .run(newMaxTokens, ceiling, budgetId);
      this.#journal.append({
        type: 'budget.expanded',
        workspaceId: row.workspace_id,
        principalId: context.principalId,
        ...(context.taskId ? { taskId: context.taskId } : {}),
        payload: {
          budgetId,
          previousMaxTokens: row.max_tokens,
          maxTokens: newMaxTokens,
          beyondCeiling: beyond,
          reason: context.reason,
        },
      });
      const state = this.getState(budgetId);
      const used = state.consumedTokens + state.uncertainTokens + state.reservedTokens;
      if (row.status === 'blocked' && row.blocked_reason === 'limit-exceeded' && used <= newMaxTokens) {
        this.#db
          .prepare(`UPDATE budgets SET status = 'open', blocked_reason = NULL WHERE id = ?`)
          .run(budgetId);
      }
      return this.getState(budgetId);
    });
  }

  /**
   * A person lifts a block after looking at what caused it (an incident with the provider,
   * a limit that was exceeded). The reason is recorded. A budget that still holds more than
   * its limit is not opened: it would admit nothing, and saying it is open would be false.
   * Whether the person may do it is decided by the kernel, not here.
   */
  unblock(budgetId: Id, context: { principalId: Id; taskId?: Id; reason: string }): BudgetState {
    if (!context.reason.trim()) throw new HdpError('usage', 'unblocking a budget needs a reason');
    return immediate(this.#db, () => {
      const row = this.#mustGetBudget(budgetId);
      if (row.status !== 'blocked')
        throw new HdpError('conflict', `budget ${budgetId} is ${row.status}, not blocked`, { budgetId });
      const state = this.getState(budgetId);
      const used = state.consumedTokens + state.uncertainTokens + state.reservedTokens;
      if (used > row.max_tokens)
        throw new HdpError(
          'conflict',
          `budget ${budgetId} holds ${used} tokens against a limit of ${row.max_tokens}: raise the limit first`,
          { budgetId, usedTokens: used, maxTokens: row.max_tokens },
        );
      this.#db
        .prepare(`UPDATE budgets SET status = 'open', blocked_reason = NULL WHERE id = ?`)
        .run(budgetId);
      this.#journal.append({
        type: 'budget.unblocked',
        workspaceId: row.workspace_id,
        principalId: context.principalId,
        ...(context.taskId ? { taskId: context.taskId } : {}),
        payload: { budgetId, blockedFor: row.blocked_reason, reason: context.reason.trim() },
      });
      return this.getState(budgetId);
    });
  }

  /** Stops new reservations for a budget, e.g. when its task is cancelled. */
  close(budgetId: Id): void {
    this.#db
      .prepare(`UPDATE budgets SET status = 'closed' WHERE id = ? AND status != 'closed'`)
      .run(budgetId);
  }

  getState(budgetId: Id): BudgetState {
    const row = this.#mustGetBudget(budgetId);
    const totals = this.#totals(budgetId);
    const used = totals.consumed + totals.uncertain + totals.reserved;
    const beforeFinalization = nonFinalizationLimit(row);
    const state: BudgetState = {
      id: row.id,
      scopeKind: row.scope_kind,
      scopeRef: row.scope_ref,
      status: row.status,
      maxTokens: row.max_tokens,
      ceilingTokens: row.ceiling_tokens,
      finalizationReservePercent: row.finalization_reserve_percent,
      consumedTokens: totals.consumed,
      uncertainTokens: totals.uncertain,
      reservedTokens: totals.reserved,
      availableTokens: Math.max(0, row.max_tokens - used),
      availableBeforeFinalizationTokens: Math.max(
        0,
        Math.min(row.max_tokens - used, beforeFinalization - totals.non_final_used),
      ),
      modelCalls: totals.calls,
    };
    if (row.blocked_reason) state.blockedReason = row.blocked_reason;
    if (row.max_model_calls !== null) state.maxModelCalls = row.max_model_calls;
    return state;
  }

  /**
   * Returns the single budget of a scope, creating it or aligning its limit with the given
   * one. Find-and-create is one transaction, so concurrent processes cannot end up with two
   * budgets for the same scope and split a shared quota between them.
   */
  ensureBudget(input: CreateBudgetInput): BudgetState {
    return immediate(this.#db, () => {
      const existing = this.findByScope(input.workspaceId, input.scopeKind, input.scopeRef);
      if (!existing) return this.createBudget(input);
      const ceilingTokens = Math.max(input.ceilingTokens ?? input.maxTokens, input.maxTokens);
      if (existing.maxTokens === input.maxTokens && existing.ceilingTokens === ceilingTokens) return existing;
      return this.resize(
        existing.id,
        {
          maxTokens: input.maxTokens,
          ceilingTokens,
          ...(input.maxModelCalls !== undefined ? { maxModelCalls: input.maxModelCalls } : {}),
        },
        { principalId: input.principalId, reason: 'configured limit changed' },
      );
    });
  }

  /** Most recent budget for a scope, e.g. the workspace-wide quota. */
  findByScope(workspaceId: Id, scopeKind: BudgetScopeKind, scopeRef: string): BudgetState | undefined {
    const row = this.#db
      .prepare(
        `SELECT id FROM budgets WHERE workspace_id = ? AND scope_kind = ? AND scope_ref = ?
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(workspaceId, scopeKind, scopeRef) as { id: string } | undefined;
    return row ? this.getState(row.id) : undefined;
  }

  getReservation(reservationId: Id): ReservationRecord {
    return this.#mustGet(reservationId);
  }

  listReservations(taskId: Id): ReservationRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM reservations WHERE task_id = ? ORDER BY created_at, id')
      .all(taskId) as unknown as ReservationRow[];
    return rows.map((row) => this.#toRecord(row));
  }

  #firstDenial(input: ReserveInput): Denial | undefined {
    for (const budgetId of [...new Set(input.budgetIds)].sort()) {
      const row = this.#mustGetBudget(budgetId);
      const state = this.getState(budgetId);
      const deny = (code: Denial['code'], reason: string): Denial => ({ budgetId, code, reason, state });
      if (row.status !== 'open') {
        return deny(
          'budget-blocked',
          `budget is ${row.status}${row.blocked_reason ? ` (${row.blocked_reason})` : ''}`,
        );
      }
      if (row.max_model_calls !== null && state.modelCalls + 1 > row.max_model_calls) {
        return deny('budget-exhausted', `model call limit of ${row.max_model_calls} reached`);
      }
      const used = state.consumedTokens + state.uncertainTokens + state.reservedTokens;
      if (used + input.reservedTokens > row.max_tokens) {
        return deny(
          'budget-exhausted',
          `${input.reservedTokens} tokens requested, ${state.availableTokens} available of ${row.max_tokens}`,
        );
      }
      if (input.phase !== 'finalization') {
        const totals = this.#totals(budgetId);
        if (totals.non_final_used + input.reservedTokens > nonFinalizationLimit(row)) {
          return deny(
            'budget-exhausted',
            `${input.reservedTokens} tokens requested, ${state.availableBeforeFinalizationTokens} available ` +
              `outside the ${row.finalization_reserve_percent}% finalization reserve`,
          );
        }
      }
    }
    return undefined;
  }

  #totals(budgetId: Id): Totals {
    return this.#db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN r.status = 'settled' THEN r.charged_tokens ELSE 0 END), 0) AS consumed,
           COALESCE(SUM(CASE WHEN r.status = 'uncertain' THEN r.charged_tokens ELSE 0 END), 0) AS uncertain,
           COALESCE(SUM(CASE WHEN r.status = 'reserved' THEN r.reserved_tokens ELSE 0 END), 0) AS reserved,
           COALESCE(SUM(CASE WHEN r.status = 'reserved' THEN 1
                             WHEN r.status IN ('settled', 'uncertain') THEN r.charged_model_calls
                             ELSE 0 END), 0) AS calls,
           COALESCE(SUM(CASE WHEN r.phase = 'finalization' THEN 0
                             WHEN r.status = 'reserved' THEN r.reserved_tokens
                             WHEN r.status IN ('settled', 'uncertain') THEN r.charged_tokens
                             ELSE 0 END), 0) AS non_final_used
         FROM reservation_budgets rb JOIN reservations r ON r.id = rb.reservation_id
         WHERE rb.budget_id = ?`,
      )
      .get(budgetId) as unknown as Totals;
  }

  #block(budgetId: Id, reason: string, base: { workspaceId: Id; principalId: Id; taskId: Id }): void {
    this.#db
      .prepare(`UPDATE budgets SET status = 'blocked', blocked_reason = ? WHERE id = ?`)
      .run(reason, budgetId);
    this.#journal.append({ ...base, type: 'budget.blocked', payload: { budgetId, reason } });
  }

  #budgetIdsOf(reservationId: Id): Id[] {
    const rows = this.#db
      .prepare('SELECT budget_id FROM reservation_budgets WHERE reservation_id = ? ORDER BY budget_id')
      .all(reservationId) as unknown as { budget_id: string }[];
    return rows.map((row) => row.budget_id);
  }

  #mustGetBudget(budgetId: Id): BudgetRow {
    const row = this.#db.prepare('SELECT * FROM budgets WHERE id = ?').get(budgetId) as BudgetRow | undefined;
    if (!row) throw new HdpError('not-found', `budget ${budgetId} not found`);
    return row;
  }

  #mustGetRow(reservationId: Id): ReservationRow {
    const row = this.#db.prepare('SELECT * FROM reservations WHERE id = ?').get(reservationId) as
      | ReservationRow
      | undefined;
    if (!row) throw new HdpError('not-found', `reservation ${reservationId} not found`);
    return row;
  }

  #mustGet(reservationId: Id): ReservationRecord {
    return this.#toRecord(this.#mustGetRow(reservationId));
  }

  #toRecord(row: ReservationRow): ReservationRecord {
    const record: ReservationRecord = {
      id: row.id,
      workspaceId: row.workspace_id,
      taskId: row.task_id,
      agentId: row.agent_id,
      phase: row.phase,
      provider: row.provider,
      mode: row.governance_mode,
      estimatedInputTokens: row.estimated_input_tokens,
      maxOutputTokens: row.max_output_tokens,
      reservedTokens: row.reserved_tokens,
      status: row.status,
      chargedTokens: row.charged_tokens,
      chargedModelCalls: row.charged_model_calls,
      budgetIds: this.#budgetIdsOf(row.id),
      createdAt: row.created_at,
    };
    if (row.model) record.model = row.model;
    if (row.repository_id) record.repositoryId = row.repository_id;
    if (row.uncertain_reason) record.uncertainReason = row.uncertain_reason;
    if (row.closed_at) record.closedAt = row.closed_at;
    return record;
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }
}

function nonFinalizationLimit(row: BudgetRow): number {
  return Math.floor((row.max_tokens * (100 - row.finalization_reserve_percent)) / 100);
}

function assertTokens(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
