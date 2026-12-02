import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { type AuthorizationRequest, HdpError, type PolicyLayer, systemClock } from '../contracts/index.ts';
import { evaluateAuthorization, KERNEL_LAYER } from '../policies/index.ts';
import { EventJournal, openDatabase } from '../state/index.ts';
import { Kernel } from './kernel.ts';

const WS = 'ws-test';
const user = { userId: 'user:ana' };

function setup(policyLayers: PolicyLayer[] = []) {
  const db = openDatabase(':memory:');
  const journal = new EventJournal(db, systemClock);
  const kernel = new Kernel({
    db,
    journal,
    clock: systemClock,
    ids: { uuid: randomUUID },
    workspaceId: WS,
    policyLayers,
  });
  return { db, journal, kernel };
}

function request(overrides: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
  return {
    principal: user,
    action: 'repository.read',
    resource: 'repository:core',
    context: { workspaceId: WS },
    ...overrides,
  };
}

describe('Kernel authorization (works with no agent and no model)', () => {
  it('denies by default and records the decision with principal, action and resource', () => {
    const { kernel, journal } = setup();
    const decision = kernel.authorize(request({ action: 'repository.write' }));
    assert.deepEqual([decision.allowed, decision.decidedBy], [false, 'default-deny']);
    const [event] = journal.query({ types: ['authorization.denied'] });
    assert.equal(event?.principalId, 'user:ana');
    assert.deepEqual(
      [event?.payload.action, event?.payload.resource, event?.payload.decidedBy],
      ['repository.write', 'repository:core', 'default-deny'],
    );
  });

  it('allows exactly what was granted: read does not imply write, one repository does not imply another', () => {
    const { kernel } = setup();
    kernel.grant({
      grantedBy: user,
      principalKind: 'user',
      principalId: 'user:ana',
      action: 'repository.read',
      resource: 'repository:core',
    });
    assert.equal(kernel.authorize(request()).allowed, true);
    assert.equal(kernel.authorize(request({ action: 'repository.write' })).allowed, false);
    assert.equal(kernel.authorize(request({ resource: 'repository:frontend' })).allowed, false);
    assert.equal(kernel.authorize(request({ principal: { userId: 'user:other' } })).allowed, false);
  });

  it("a user's grant does not extend to an agent; a task-scoped grant does, for that task only", () => {
    const { kernel } = setup();
    kernel.grant({
      grantedBy: user,
      principalKind: 'user',
      principalId: 'user:ana',
      action: 'repository.write',
      resource: 'repository:core',
    });
    const agent = { agentId: 'agent:impl', userId: 'user:ana', taskId: 'TASK-0001' };
    assert.equal(kernel.authorize(request({ principal: agent, action: 'repository.write' })).allowed, false);
    kernel.grant({
      grantedBy: user,
      principalKind: 'task',
      principalId: 'TASK-0001',
      action: 'repository.write',
      resource: 'repository:core',
    });
    assert.equal(kernel.authorize(request({ principal: agent, action: 'repository.write' })).allowed, true);
    assert.equal(
      kernel.authorize(request({ principal: { ...agent, taskId: 'TASK-0002' }, action: 'repository.write' }))
        .allowed,
      false,
    );
  });

  it('a grant that was taken back allows nothing, stays on record, and only a user takes it back', () => {
    const { kernel, journal } = setup();
    const grant = kernel.grant({
      grantedBy: user,
      principalKind: 'user',
      principalId: 'user:ana',
      action: 'repository.read',
      resource: 'repository:core',
    });
    assert.equal(kernel.authorize(request()).allowed, true);
    const agent = { agentId: 'agent:impl', taskId: 'TASK-0001' };
    assert.throws(
      () => kernel.revoke({ revokedBy: agent, grantId: grant.id }),
      (error: unknown) => error instanceof HdpError && error.code === 'authorization-denied',
    );
    assert.equal(kernel.authorize(request()).allowed, true);

    const revoked = kernel.revoke({ revokedBy: user, grantId: grant.id });
    assert.ok(revoked.revokedAt);
    assert.equal(kernel.authorize(request()).allowed, false);
    assert.deepEqual(
      kernel.listGrants().map((item) => [item.id, Boolean(item.revokedAt)]),
      [[grant.id, true]],
    );
    const [event] = journal.query({ types: ['grant.revoked'] });
    assert.deepEqual(
      [event?.principalId, event?.payload.grantId, event?.payload.action],
      ['user:ana', grant.id, 'repository.read'],
    );
    // Taking it back twice changes nothing; an unknown grant is not found.
    assert.equal(kernel.revoke({ revokedBy: user, grantId: grant.id }).revokedAt, revoked.revokedAt);
    assert.equal(journal.query({ types: ['grant.revoked'] }).length, 1);
    assert.throws(
      () => kernel.revoke({ revokedBy: user, grantId: 'nope' }),
      (error: unknown) => error instanceof HdpError && error.code === 'not-found',
    );
    // Granted again, it is a new grant.
    const again = kernel.grant({
      grantedBy: user,
      principalKind: 'user',
      principalId: 'user:ana',
      action: 'repository.read',
      resource: 'repository:core',
    });
    assert.notEqual(again.id, grant.id);
    assert.equal(kernel.authorize(request()).allowed, true);
  });

  it('an agent cannot grant itself anything, expand a budget or change policy (H-001, K-04)', () => {
    const { kernel, journal } = setup();
    const agent = { agentId: 'agent:impl', taskId: 'TASK-0001' };
    assert.throws(
      () =>
        kernel.grant({
          grantedBy: agent,
          principalKind: 'agent',
          principalId: 'agent:impl',
          action: 'repository.write',
          resource: 'repository:core',
        }),
      (error: unknown) => error instanceof HdpError && error.code === 'authorization-denied',
    );
    assert.equal(kernel.listGrants().length, 0);
    for (const action of [
      'budget.expand',
      'policy.modify',
      'evidence.write',
      'approval.decide',
      'specification.approve',
      'quality.approve',
      'extension.manage',
      'dependency.except',
      'batch.manage',
      'learning.use',
      'skill.promote',
      'memory.promote',
      'meta.use',
      'harness.promote',
    ] as const) {
      const decision = kernel.authorize(request({ principal: agent, action, resource: 'budget:BUD-0001' }));
      assert.equal(decision.allowed, false);
      assert.match(decision.decidedBy, /^kernel:/);
    }
    assert.ok(journal.query({ types: ['authorization.denied'] }).length >= 15);
  });

  it('require() throws a typed error on denial', () => {
    const { kernel } = setup();
    assert.throws(
      () => kernel.require(request()),
      (error: unknown) => error instanceof HdpError && error.code === 'authorization-denied',
    );
  });

  it('the audit journal cannot be rewritten', () => {
    const { kernel, db } = setup();
    kernel.authorize(request());
    assert.throws(() => db.exec("UPDATE events SET type = 'tampered'"), /append-only/);
    assert.throws(() => db.exec('DELETE FROM events'), /append-only/);
  });
});

describe('Authority composition', () => {
  const grant = {
    id: 'g1',
    workspaceId: WS,
    principalKind: 'user' as const,
    principalId: 'user:ana',
    action: 'repository.write' as const,
    resource: 'repository:core',
    grantedBy: 'user:ana',
    createdAt: '2026-01-01T00:00:00Z',
  };

  it('a deny in any layer wins over a grant: lower layers can only restrict', () => {
    const repositoryLayer: PolicyLayer = {
      name: 'repository',
      version: '1',
      rules: [
        {
          id: 'freeze',
          effect: 'deny',
          action: 'repository.write',
          resource: 'repository:core',
          reason: 'release freeze',
        },
      ],
    };
    const decision = evaluateAuthorization(request({ action: 'repository.write' }), {
      layers: [KERNEL_LAYER, repositoryLayer],
      grants: [grant],
    });
    assert.deepEqual([decision.allowed, decision.decidedBy], [false, 'repository:freeze']);
  });

  it('an allow rule in a repository or task layer grants nothing', () => {
    for (const name of ['repository', 'task', 'module', 'system'] as const) {
      const layer: PolicyLayer = {
        name,
        version: '1',
        rules: [
          {
            id: 'self-allow',
            effect: 'allow',
            action: 'repository.*',
            resource: '*',
            reason: 'repository says so',
          },
        ],
      };
      const decision = evaluateAuthorization(request({ action: 'repository.write' }), {
        layers: [KERNEL_LAYER, layer],
        grants: [],
      });
      assert.equal(decision.allowed, false, `${name} layer must not be able to allow`);
    }
  });

  it('a configured layer named kernel cannot replace the real kernel layer', () => {
    const impostor: PolicyLayer = { name: 'kernel', version: 'x', rules: [] };
    const { kernel } = setup([impostor]);
    const decision = kernel.authorize(
      request({ principal: { agentId: 'agent:x' }, action: 'policy.modify', resource: 'policy:any' }),
    );
    assert.equal(decision.allowed, false);
  });

  it('revoked grants and grants of another workspace do not apply', () => {
    const base = { layers: [KERNEL_LAYER] };
    assert.equal(
      evaluateAuthorization(request({ action: 'repository.write' }), {
        ...base,
        grants: [{ ...grant, revokedAt: '2026-02-01T00:00:00Z' }],
      }).allowed,
      false,
    );
    assert.equal(
      evaluateAuthorization(request({ action: 'repository.write' }), {
        ...base,
        grants: [{ ...grant, workspaceId: 'other' }],
      }).allowed,
      false,
    );
  });
});
