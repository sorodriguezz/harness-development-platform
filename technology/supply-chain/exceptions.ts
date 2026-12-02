// Supply chain exceptions (spec §15.7). A person may accept named advisories on one exact
// package version for a limited time. An exception is evidence with an owner, a reason and
// an end: it does not turn a vulnerable version into a clean one, and it expires on its own.
import { type Clock, HdpError, type Id, type SupplyChainException } from '../../core/contracts/index.ts';
import { type Database, immediate, nextSequenceId } from '../../core/state/index.ts';
import { purlOf } from '../inventory/inventory.ts';

interface Row {
  id: string;
  workspace_id: string;
  ecosystem: string;
  name: string;
  version: string;
  advisories_json: string;
  reason: string;
  approved_by: string;
  approved_at: string;
  expires_at: string;
  revoked_at: string | null;
}

const fromRow = (row: Row): SupplyChainException => ({
  id: row.id,
  workspaceId: row.workspace_id,
  ecosystem: row.ecosystem,
  name: row.name,
  version: row.version,
  purl: purlOf(row.ecosystem, row.name, row.version),
  advisories: JSON.parse(row.advisories_json) as string[],
  reason: row.reason,
  approvedBy: row.approved_by,
  approvedAt: row.approved_at,
  expiresAt: row.expires_at,
  ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
});

export type ExceptionState = 'active' | 'expired' | 'revoked';

export class ExceptionStore {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #maxDays: number;

  constructor(deps: { db: Database; clock: Clock; maxDays: number }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#maxDays = deps.maxDays;
  }

  approve(input: {
    workspaceId: Id;
    ecosystem: string;
    name: string;
    version: string;
    advisories: string[];
    reason: string;
    expiresAt: string;
    approvedBy: Id;
  }): SupplyChainException {
    const now = this.#clock.now();
    const expires = Date.parse(input.expiresAt);
    if (Number.isNaN(expires)) throw new HdpError('usage', `"${input.expiresAt}" is not a date`);
    if (expires <= now.getTime()) throw new HdpError('usage', 'an exception must end in the future');
    const limit = now.getTime() + this.#maxDays * 86_400_000;
    if (expires > limit)
      throw new HdpError(
        'governance-rejected',
        `an exception lasts at most ${this.#maxDays} day(s); this one would last ${Math.ceil((expires - now.getTime()) / 86_400_000)}`,
      );
    if (input.advisories.length === 0)
      throw new HdpError('usage', 'an exception names the advisories it accepts');
    if (input.reason.trim().length < 10)
      throw new HdpError('usage', 'an exception needs a reason someone else can judge');
    return immediate(this.#db, () => {
      const id = nextSequenceId(this.#db, 'supply_chain_exception', 'EXC');
      this.#db
        .prepare(
          `INSERT INTO supply_chain_exceptions (id, workspace_id, ecosystem, name, version, advisories_json,
             reason, approved_by, approved_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.workspaceId,
          input.ecosystem,
          input.name,
          input.version,
          JSON.stringify([...new Set(input.advisories)].sort()),
          input.reason.trim(),
          input.approvedBy,
          now.toISOString(),
          new Date(expires).toISOString(),
        );
      return this.get(input.workspaceId, id);
    });
  }

  get(workspaceId: Id, id: Id): SupplyChainException {
    const row = this.#db
      .prepare('SELECT * FROM supply_chain_exceptions WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as Row | undefined;
    if (!row) throw new HdpError('not-found', `exception ${id} does not exist`);
    return fromRow(row);
  }

  revoke(workspaceId: Id, id: Id): SupplyChainException {
    const current = this.get(workspaceId, id);
    if (current.revokedAt)
      throw new HdpError('conflict', `${id} was already revoked on ${current.revokedAt}`);
    this.#db
      .prepare('UPDATE supply_chain_exceptions SET revoked_at = ? WHERE workspace_id = ? AND id = ?')
      .run(this.#clock.now().toISOString(), workspaceId, id);
    return this.get(workspaceId, id);
  }

  stateOf(exception: SupplyChainException): ExceptionState {
    if (exception.revokedAt) return 'revoked';
    return exception.expiresAt > this.#clock.now().toISOString() ? 'active' : 'expired';
  }

  list(workspaceId: Id): (SupplyChainException & { state: ExceptionState })[] {
    const rows = this.#db
      .prepare('SELECT * FROM supply_chain_exceptions WHERE workspace_id = ? ORDER BY approved_at, id')
      .all(workspaceId) as unknown as Row[];
    return rows.map(fromRow).map((exception) => ({ ...exception, state: this.stateOf(exception) }));
  }

  /**
   * The exception in force that accepts every one of the advisories, if there is one. An
   * advisory it does not name is not accepted, however similar.
   */
  covering(
    workspaceId: Id,
    ecosystem: string,
    name: string,
    version: string,
    advisories: string[],
  ): SupplyChainException | undefined {
    if (advisories.length === 0) return undefined;
    return this.list(workspaceId)
      .filter(
        (exception) =>
          exception.state === 'active' &&
          exception.ecosystem === ecosystem &&
          exception.name === name &&
          exception.version === version &&
          advisories.every((advisory) => exception.advisories.includes(advisory)),
      )
      .sort((a, b) => b.expiresAt.localeCompare(a.expiresAt))[0];
  }
}
