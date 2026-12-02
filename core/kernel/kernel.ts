// Trusted Kernel: authorization, capability grants and the audit journal. It holds no
// language, framework or provider knowledge and never imports a concrete adapter.
import {
  type Action,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type CapabilityGrant,
  type Clock,
  HdpError,
  type Id,
  type IdGenerator,
  type PolicyLayer,
  type Principal,
} from '../contracts/index.ts';
import { evaluateAuthorization, KERNEL_LAYER, principalId } from '../policies/index.ts';
import { type Database, type EventJournal, immediate } from '../state/index.ts';

export interface KernelDeps {
  db: Database;
  journal: EventJournal;
  clock: Clock;
  ids: IdGenerator;
  workspaceId: Id;
  /** Additional layers (organization, system, ...). The kernel layer is always present. */
  policyLayers?: PolicyLayer[];
}

interface GrantRow {
  id: string;
  workspace_id: string;
  principal_kind: CapabilityGrant['principalKind'];
  principal_id: string;
  action: Action;
  resource: string;
  granted_by: string;
  created_at: string;
  revoked_at: string | null;
}

export class Kernel {
  readonly #deps: KernelDeps;
  readonly #layers: PolicyLayer[];

  constructor(deps: KernelDeps) {
    this.#deps = deps;
    // The kernel layer cannot be replaced or removed by configuration.
    this.#layers = [KERNEL_LAYER, ...(deps.policyLayers ?? []).filter((layer) => layer.name !== 'kernel')];
  }

  get workspaceId(): Id {
    return this.#deps.workspaceId;
  }

  /** Decides and records. Every denial, and by default every approval, leaves an audit event (K-01). */
  authorize(request: AuthorizationRequest, options: { recordAllowed?: boolean } = {}): AuthorizationDecision {
    const decision = evaluateAuthorization(request, {
      layers: this.#layers,
      grants: this.#grantsFor(request),
    });
    // Bulk filtering (e.g. which of N repositories may be indexed) records denials only.
    if (decision.allowed && options.recordAllowed === false) return decision;
    const event = {
      type: decision.allowed ? ('authorization.allowed' as const) : ('authorization.denied' as const),
      workspaceId: request.context.workspaceId,
      principalId: principalId(request.principal),
      payload: {
        action: request.action,
        resource: request.resource,
        decidedBy: decision.decidedBy,
        reason: decision.reason,
        ...(request.context.destination ? { destination: request.context.destination } : {}),
      },
    };
    this.#deps.journal.append(
      request.principal.taskId ? { ...event, taskId: request.principal.taskId } : event,
    );
    return decision;
  }

  /**
   * Decides without recording. For answering "what may this principal see?" over many
   * resources: listing is not an attempt. Anything that acts uses `authorize` or `require`.
   */
  check(request: AuthorizationRequest): AuthorizationDecision {
    return evaluateAuthorization(request, { layers: this.#layers, grants: this.#grantsFor(request) });
  }

  /** Like `authorize`, but throws when denied. */
  require(request: AuthorizationRequest): void {
    const decision = this.authorize(request);
    if (!decision.allowed) {
      throw new HdpError(
        'authorization-denied',
        `${request.action} on ${request.resource} denied: ${decision.reason}`,
        {
          action: request.action,
          resource: request.resource,
          decidedBy: decision.decidedBy,
        },
      );
    }
  }

  /**
   * Creates a capability grant. Only a user principal may grant; an agent asking for a grant
   * is denied by the kernel layer before anything is written.
   */
  grant(input: {
    grantedBy: Principal;
    principalKind: CapabilityGrant['principalKind'];
    principalId: Id;
    action: Action;
    resource: string;
  }): CapabilityGrant {
    if (input.grantedBy.agentId || !input.grantedBy.userId) {
      this.require({
        principal: input.grantedBy,
        action: 'grant.create',
        resource: input.resource,
        context: { workspaceId: this.workspaceId },
      });
      throw new HdpError('authorization-denied', 'only a user principal can create grants');
    }
    const grantedBy = input.grantedBy.userId;
    const { db, journal, clock, ids } = this.#deps;
    return immediate(db, () => {
      const existing = db
        .prepare(
          `SELECT * FROM capability_grants WHERE workspace_id = ? AND principal_kind = ? AND principal_id = ?
             AND action = ? AND resource = ? AND revoked_at IS NULL`,
        )
        .get(this.workspaceId, input.principalKind, input.principalId, input.action, input.resource) as
        | GrantRow
        | undefined;
      if (existing) return toGrant(existing);
      const grant: CapabilityGrant = {
        id: ids.uuid(),
        workspaceId: this.workspaceId,
        principalKind: input.principalKind,
        principalId: input.principalId,
        action: input.action,
        resource: input.resource,
        grantedBy,
        createdAt: clock.now().toISOString(),
      };
      db.prepare(
        `INSERT INTO capability_grants (id, workspace_id, principal_kind, principal_id, action, resource,
           granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        grant.id,
        grant.workspaceId,
        grant.principalKind,
        grant.principalId,
        grant.action,
        grant.resource,
        grant.grantedBy,
        grant.createdAt,
      );
      journal.append({
        type: 'grant.created',
        workspaceId: this.workspaceId,
        principalId: grantedBy,
        payload: {
          grantId: grant.id,
          principalKind: grant.principalKind,
          principalId: grant.principalId,
          action: grant.action,
          resource: grant.resource,
        },
      });
      return grant;
    });
  }

  /**
   * Withdraws a grant. Like granting, it is a decision of a user: an agent that asks is
   * denied before anything is written. The grant stays on record, marked as revoked.
   */
  revoke(input: { revokedBy: Principal; grantId: Id }): CapabilityGrant {
    const { db, journal, clock } = this.#deps;
    if (input.revokedBy.agentId || !input.revokedBy.userId) {
      this.require({
        principal: input.revokedBy,
        action: 'grant.create',
        resource: `grant:${input.grantId}`,
        context: { workspaceId: this.workspaceId },
      });
      throw new HdpError('authorization-denied', 'only a user principal can revoke grants');
    }
    const revokedBy = input.revokedBy.userId;
    return immediate(db, () => {
      const row = db
        .prepare('SELECT * FROM capability_grants WHERE workspace_id = ? AND id = ?')
        .get(this.workspaceId, input.grantId) as GrantRow | undefined;
      if (!row) throw new HdpError('not-found', `grant ${input.grantId} does not exist`);
      if (row.revoked_at) return toGrant(row);
      const revokedAt = clock.now().toISOString();
      db.prepare('UPDATE capability_grants SET revoked_at = ? WHERE workspace_id = ? AND id = ?').run(
        revokedAt,
        this.workspaceId,
        input.grantId,
      );
      journal.append({
        type: 'grant.revoked',
        workspaceId: this.workspaceId,
        principalId: revokedBy,
        payload: {
          grantId: row.id,
          principalKind: row.principal_kind,
          principalId: row.principal_id,
          action: row.action,
          resource: row.resource,
        },
      });
      return toGrant({ ...row, revoked_at: revokedAt });
    });
  }

  listGrants(): CapabilityGrant[] {
    const rows = this.#deps.db
      .prepare('SELECT * FROM capability_grants WHERE workspace_id = ? ORDER BY created_at, rowid')
      .all(this.workspaceId) as unknown as GrantRow[];
    return rows.map(toGrant);
  }

  #grantsFor(request: AuthorizationRequest): CapabilityGrant[] {
    const rows = this.#deps.db
      .prepare('SELECT * FROM capability_grants WHERE workspace_id = ? AND action = ? AND revoked_at IS NULL')
      .all(request.context.workspaceId, request.action) as unknown as GrantRow[];
    return rows.map(toGrant);
  }
}

function toGrant(row: GrantRow): CapabilityGrant {
  const grant: CapabilityGrant = {
    id: row.id,
    workspaceId: row.workspace_id,
    principalKind: row.principal_kind,
    principalId: row.principal_id,
    action: row.action,
    resource: row.resource,
    grantedBy: row.granted_by,
    createdAt: row.created_at,
  };
  if (row.revoked_at) grant.revokedAt = row.revoked_at;
  return grant;
}
