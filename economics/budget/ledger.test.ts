import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  HdpError,
  normalizeUsage,
  type Phase,
  type ResourceUsage,
  systemClock,
} from '../../core/contracts/index.ts';
import { EventJournal, openDatabase } from '../../core/state/index.ts';
import { type ReserveInput, TokenLedger } from './ledger.ts';

const WS = 'ws-test';
const USER = 'user:test';

function setup() {
  const db = openDatabase(':memory:');
  const journal = new EventJournal(db, systemClock);
  const ledger = new TokenLedger({ db, journal, clock: systemClock, ids: { uuid: randomUUID } });
  return { db, journal, ledger };
}

function usage(total: number, modelCalls = 1): ResourceUsage {
  return {
    tokens: normalizeUsage({
      uncachedInputTokens: total,
      outputTokens: 0,
      source: 'provider',
      precision: 'reported',
    }),
    modelCalls,
    toolCalls: 0,
    wallTimeMs: 1,
  };
}

function request(budgetIds: string[], tokens: number, overrides: Partial<ReserveInput> = {}): ReserveInput {
  return {
    workspaceId: WS,
    taskId: 'TASK-0001',
    agentId: 'agent:test',
    principalId: USER,
    phase: 'resolution',
    budgetIds,
    estimatedInputTokens: tokens,
    maxOutputTokens: 0,
    reservedTokens: tokens,
    provider: 'native-governed',
    mode: 'strict',
    idempotencyKey: randomUUID(),
    leaseMs: 60_000,
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string) {
  assert.throws(fn, (error: unknown) => error instanceof HdpError && error.code === code);
}

describe('TokenLedger', () => {
  it('reserves, settles and reports the real consumption', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 1000,
      principalId: USER,
    });
    const { reservation } = ledger.reserveAtomic(request([budget.id], 400));
    assert.equal(ledger.getState(budget.id).reservedTokens, 400);

    const settled = ledger.settleOnce(reservation.id, usage(250), { principalId: USER });
    assert.equal(settled.applied, true);
    const state = ledger.getState(budget.id);
    assert.deepEqual(
      [state.consumedTokens, state.reservedTokens, state.availableTokens, state.modelCalls],
      [250, 0, 750, 1],
    );
  });

  it('denies a reservation that does not fit and records the denial', () => {
    const { ledger, journal } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 500,
      principalId: USER,
    });
    ledger.reserveAtomic(request([budget.id], 400));
    expectCode(() => ledger.reserveAtomic(request([budget.id], 101)), 'budget-exhausted');
    assert.equal(ledger.getState(budget.id).reservedTokens, 400);
    assert.equal(journal.query({ types: ['budget.denied'] }).length, 1);
  });

  it('a zero budget admits no inference at all (T0)', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 0,
      maxModelCalls: 0,
      principalId: USER,
    });
    expectCode(() => ledger.reserveAtomic(request([budget.id], 1)), 'budget-exhausted');
    expectCode(() => ledger.reserveAtomic(request([budget.id], 0)), 'budget-exhausted');
  });

  it('must fit in every crossing limit, not only in the task budget', () => {
    const { ledger } = setup();
    const task = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 1000,
      principalId: USER,
    });
    const quota = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'workspace',
      scopeRef: WS,
      maxTokens: 300,
      principalId: USER,
    });
    expectCode(() => ledger.reserveAtomic(request([task.id, quota.id], 301)), 'budget-exhausted');
    assert.equal(ledger.getState(task.id).reservedTokens, 0, 'nothing is reserved when one limit denies');
    ledger.reserveAtomic(request([task.id, quota.id], 300));
    assert.equal(ledger.getState(quota.id).availableTokens, 0);
  });

  it('keeps the finalization reserve out of reach of other phases', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 1000,
      finalizationReservePercent: 15,
      principalId: USER,
    });
    ledger.reserveAtomic(request([budget.id], 850));
    expectCode(() => ledger.reserveAtomic(request([budget.id], 1)), 'budget-exhausted');
    assert.equal(ledger.getState(budget.id).availableBeforeFinalizationTokens, 0);
    ledger.reserveAtomic(request([budget.id], 150, { phase: 'finalization' }));
    assert.equal(ledger.getState(budget.id).availableTokens, 0);
  });

  it('enforces the model call limit independently from tokens', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 10_000,
      maxModelCalls: 2,
      principalId: USER,
    });
    ledger.reserveAtomic(request([budget.id], 10));
    ledger.reserveAtomic(request([budget.id], 10));
    expectCode(() => ledger.reserveAtomic(request([budget.id], 10)), 'budget-exhausted');
  });

  it('settles exactly once: a duplicate settlement does not change the balance', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 1000,
      principalId: USER,
    });
    const { reservation } = ledger.reserveAtomic(request([budget.id], 400));
    assert.equal(ledger.settleOnce(reservation.id, usage(300), { principalId: USER }).applied, true);
    assert.equal(ledger.settleOnce(reservation.id, usage(999), { principalId: USER }).applied, false);
    assert.equal(ledger.getState(budget.id).consumedTokens, 300);
  });

  it('replaying an idempotency key returns the original reservation', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 1000,
      principalId: USER,
    });
    const input = request([budget.id], 400);
    const first = ledger.reserveAtomic(input);
    const second = ledger.reserveAtomic(input);
    assert.equal(second.replayed, true);
    assert.equal(second.reservation.id, first.reservation.id);
    assert.equal(ledger.getState(budget.id).reservedTokens, 400);
  });

  it('retains the reserved amount as uncertain when usage is unknown, and never releases it twice', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 1000,
      principalId: USER,
    });
    const { reservation } = ledger.reserveAtomic(request([budget.id], 400));
    assert.equal(ledger.markUncertain(reservation.id, 'provider-failed', USER).applied, true);
    assert.equal(ledger.release(reservation.id, 'late-release', USER).applied, false);
    const state = ledger.getState(budget.id);
    assert.deepEqual([state.uncertainTokens, state.availableTokens], [400, 600]);
  });

  it('reconciles late usage of an uncertain reservation with the confirmed amount', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 1000,
      principalId: USER,
    });
    const { reservation } = ledger.reserveAtomic(request([budget.id], 400));
    ledger.markUncertain(reservation.id, 'cancelled', USER);
    ledger.settleOnce(reservation.id, usage(120), { principalId: USER });
    const state = ledger.getState(budget.id);
    assert.deepEqual([state.uncertainTokens, state.consumedTokens, state.availableTokens], [0, 120, 880]);
  });

  it('charges late usage that arrives after a release', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 1000,
      principalId: USER,
    });
    const { reservation } = ledger.reserveAtomic(request([budget.id], 400));
    ledger.release(reservation.id, 'assumed-unused', USER);
    ledger.settleOnce(reservation.id, usage(90), { principalId: USER });
    assert.equal(ledger.getState(budget.id).consumedTokens, 90);
  });

  it('blocks the budget when a strict provider exceeds its reservation', () => {
    const { ledger, journal } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 10_000,
      principalId: USER,
    });
    const { reservation } = ledger.reserveAtomic(request([budget.id], 100));
    const settled = ledger.settleOnce(reservation.id, usage(150), { principalId: USER });
    assert.equal(settled.overrun, true);
    const state = ledger.getState(budget.id);
    assert.deepEqual(
      [state.status, state.blockedReason, state.consumedTokens],
      ['blocked', 'provider-exceeded-reservation', 150],
    );
    expectCode(() => ledger.reserveAtomic(request([budget.id], 1)), 'budget-blocked');
    assert.equal(journal.query({ types: ['budget.overrun'] }).length, 1);
  });

  it('a monitored overrun is an incident but blocks only once the limit is exceeded', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 300,
      principalId: USER,
    });
    const first = ledger.reserveAtomic(request([budget.id], 100, { mode: 'monitored' }));
    ledger.settleOnce(first.reservation.id, usage(150), { principalId: USER });
    assert.equal(ledger.getState(budget.id).status, 'open');
    const second = ledger.reserveAtomic(request([budget.id], 100, { mode: 'monitored' }));
    ledger.settleOnce(second.reservation.id, usage(200), { principalId: USER });
    assert.deepEqual(
      [ledger.getState(budget.id).status, ledger.getState(budget.id).blockedReason],
      ['blocked', 'limit-exceeded'],
    );
  });

  it('a person opens a blocked budget with a reason; one over its limit is raised first', () => {
    const { ledger, journal } = setup();
    const create = (maxTokens: number) =>
      ledger.createBudget({
        workspaceId: WS,
        scopeKind: 'task',
        scopeRef: 'TASK-0001',
        maxTokens,
        ceilingTokens: 10_000,
        principalId: USER,
      });
    // Blocked by a provider that used more than it reserved: the budget itself has room.
    const incident = create(10_000);
    const { reservation } = ledger.reserveAtomic(request([incident.id], 100));
    ledger.settleOnce(reservation.id, usage(150), { principalId: USER });
    expectCode(() => ledger.unblock(incident.id, { principalId: USER, reason: '  ' }), 'usage');
    const opened = ledger.unblock(incident.id, { principalId: USER, reason: 'the adapter was fixed' });
    assert.deepEqual([opened.status, opened.blockedReason, opened.consumedTokens], ['open', undefined, 150]);
    // What was used stays charged, and new calls are admitted again.
    assert.equal(ledger.reserveAtomic(request([incident.id], 100)).reservation.status, 'reserved');
    const [event] = journal.query({ types: ['budget.unblocked'] });
    assert.deepEqual(event?.payload, {
      budgetId: incident.id,
      blockedFor: 'provider-exceeded-reservation',
      reason: 'the adapter was fixed',
    });
    // Only what is blocked is unblocked.
    expectCode(() => ledger.unblock(incident.id, { principalId: USER, reason: 'again' }), 'conflict');

    // Blocked for holding more than its limit: opening it would admit nothing.
    const over = create(300);
    const first = ledger.reserveAtomic(request([over.id], 100, { mode: 'monitored' }));
    ledger.settleOnce(first.reservation.id, usage(350), { principalId: USER });
    assert.equal(ledger.getState(over.id).status, 'blocked');
    assert.throws(
      () => ledger.unblock(over.id, { principalId: USER, reason: 'go on' }),
      (error: unknown) =>
        error instanceof HdpError && error.code === 'conflict' && /raise the limit first/.test(error.message),
    );
    assert.equal(ledger.getState(over.id).status, 'blocked');
    assert.equal(journal.query({ types: ['budget.unblocked'] }).length, 1);
  });

  it('expands within the granted ceiling, and beyond it only with explicit authorization', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 100,
      ceilingTokens: 500,
      principalId: USER,
    });
    assert.equal(ledger.expand(budget.id, 500, { principalId: USER, reason: 'more work' }).maxTokens, 500);
    expectCode(
      () => ledger.expand(budget.id, 501, { principalId: USER, reason: 'more' }),
      'authorization-denied',
    );
    const expanded = ledger.expand(budget.id, 800, {
      principalId: USER,
      reason: 'approved',
      beyondCeilingAuthorized: true,
    });
    assert.deepEqual([expanded.maxTokens, expanded.ceilingTokens], [800, 800]);
  });

  it('recovery turns reservations of a dead process into uncertain usage', () => {
    const { ledger, db } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 1000,
      principalId: USER,
    });
    const { reservation } = ledger.reserveAtomic(request([budget.id], 400));
    // Simulate a previous process that died mid-call. PID 2^22+1 is above the macOS/Linux default range.
    db.prepare('UPDATE reservations SET owner_pid = ? WHERE id = ?').run(4_194_305, reservation.id);
    assert.deepEqual(ledger.recoverInterrupted(USER), [reservation.id]);
    assert.equal(ledger.getReservation(reservation.id).status, 'uncertain');
    assert.equal(ledger.getState(budget.id).uncertainTokens, 400);
    assert.deepEqual(ledger.recoverInterrupted(USER), [], 'recovery is idempotent');
  });

  it('ensureBudget keeps one budget per scope and follows a changed configured limit', () => {
    const { ledger } = setup();
    const quota = { workspaceId: WS, scopeKind: 'workspace' as const, scopeRef: WS, principalId: USER };
    const first = ledger.ensureBudget({ ...quota, maxTokens: 500 });
    ledger.reserveAtomic(request([first.id], 200));
    const same = ledger.ensureBudget({ ...quota, maxTokens: 500 });
    assert.equal(same.id, first.id);
    const raised = ledger.ensureBudget({ ...quota, maxTokens: 800 });
    assert.deepEqual([raised.id, raised.maxTokens, raised.reservedTokens], [first.id, 800, 200]);
  });

  it('a closed budget admits nothing', () => {
    const { ledger } = setup();
    const budget = ledger.createBudget({
      workspaceId: WS,
      scopeKind: 'task',
      scopeRef: 'TASK-0001',
      maxTokens: 1000,
      principalId: USER,
    });
    ledger.close(budget.id);
    expectCode(() => ledger.reserveAtomic(request([budget.id], 1)), 'budget-blocked');
  });
});

describe('TokenLedger invariants (property-based)', () => {
  type Op =
    | { kind: 'reserve'; tokens: number; phase: Phase }
    | { kind: 'settle'; index: number; actualPercent: number }
    | { kind: 'uncertain'; index: number }
    | { kind: 'release'; index: number }
    | { kind: 'recover' };

  const op: fc.Arbitrary<Op> = fc.oneof(
    fc.record({
      kind: fc.constant('reserve' as const),
      tokens: fc.integer({ min: 0, max: 400 }),
      phase: fc.constantFrom<Phase>('resolution', 'classification', 'finalization'),
    }),
    // actualPercent <= 100: providers honour the reservation, so limits must hold strictly.
    fc.record({
      kind: fc.constant('settle' as const),
      index: fc.nat(30),
      actualPercent: fc.integer({ min: 0, max: 100 }),
    }),
    fc.record({ kind: fc.constant('uncertain' as const), index: fc.nat(30) }),
    fc.record({ kind: fc.constant('release' as const), index: fc.nat(30) }),
    fc.record({ kind: fc.constant('recover' as const) }),
  );

  it('no sequence of operations ever exceeds a limit while providers honour reservations', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1500 }),
        fc.integer({ min: 0, max: 1500 }),
        fc.integer({ min: 0, max: 50 }),
        fc.array(op, { maxLength: 60 }),
        (taskMax, quotaMax, reservePercent, ops) => {
          const { ledger } = setup();
          const task = ledger.createBudget({
            workspaceId: WS,
            scopeKind: 'task',
            scopeRef: 'TASK-0001',
            maxTokens: taskMax,
            finalizationReservePercent: reservePercent,
            principalId: USER,
          });
          const quota = ledger.createBudget({
            workspaceId: WS,
            scopeKind: 'workspace',
            scopeRef: WS,
            maxTokens: quotaMax,
            principalId: USER,
          });
          const reservations: { id: string; tokens: number }[] = [];

          for (const step of ops) {
            if (step.kind === 'reserve') {
              try {
                const { reservation } = ledger.reserveAtomic(
                  request([task.id, quota.id], step.tokens, { phase: step.phase }),
                );
                reservations.push({ id: reservation.id, tokens: step.tokens });
              } catch (error) {
                assert.ok(error instanceof HdpError && error.code === 'budget-exhausted');
              }
            } else if (step.kind === 'recover') {
              ledger.recoverInterrupted(USER);
            } else {
              const target = reservations[step.index % Math.max(1, reservations.length)];
              if (!target) continue;
              if (step.kind === 'settle') {
                // Late usage after a release is charged by design and may legitimately exceed a
                // limit; that path has its own test. Here only open reservations are settled.
                if (ledger.getReservation(target.id).status === 'released') continue;
                const actual = Math.floor((target.tokens * step.actualPercent) / 100);
                ledger.settleOnce(target.id, usage(actual), { principalId: USER });
              }
              if (step.kind === 'uncertain') ledger.markUncertain(target.id, 'test', USER);
              if (step.kind === 'release') ledger.release(target.id, 'test', USER);
            }

            for (const budget of [ledger.getState(task.id), ledger.getState(quota.id)]) {
              const used = budget.consumedTokens + budget.uncertainTokens + budget.reservedTokens;
              assert.ok(used <= budget.maxTokens, `used ${used} exceeds limit ${budget.maxTokens}`);
              assert.equal(budget.availableTokens, budget.maxTokens - used);
              assert.equal(budget.status, 'open');
            }
          }

          // Whatever happened, tokens charged to the task equal the sum of its reservations' charges.
          const state = ledger.getState(task.id);
          const charged = ledger
            .listReservations('TASK-0001')
            .reduce((sum, r) => sum + (r.status === 'reserved' ? r.reservedTokens : r.chargedTokens), 0);
          assert.equal(state.consumedTokens + state.uncertainTokens + state.reservedTokens, charged);
        },
      ),
      { numRuns: 150 },
    );
  });
});
