import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  type NativeGovernedOptions,
  NativeGovernedProvider,
} from '../../adapters/models/native-governed/index.ts';
import {
  type AdapterCapabilities,
  HdpError,
  type InferenceRequest,
  type ModelProvider,
  normalizeUsage,
  type PolicyLayer,
  ProviderError,
  type ProviderRequest,
  type ProviderResponse,
  systemClock,
} from '../../core/contracts/index.ts';
import { Kernel } from '../../core/kernel/index.ts';
import { EventJournal, openDatabase } from '../../core/state/index.ts';
import { TokenLedger } from '../budget/index.ts';
import { InferenceGateway } from './gateway.ts';
import type { GovernancePolicy } from './governance.ts';

const WS = 'ws-test';
const user = { userId: 'user:ana' };
const ownerLayer: PolicyLayer = {
  name: 'organization',
  version: '1',
  rules: [
    {
      id: 'owner',
      effect: 'allow',
      action: 'inference.invoke',
      resource: '*',
      principalKind: 'user',
      reason: 'owner',
    },
  ],
};

/** An agent that reports usage but exposes no control: the "opaque CLI" of spec §13.5. */
class OpaqueAgent implements ModelProvider {
  readonly id = 'opaque-cli';
  calls = 0;
  capabilities(): AdapterCapabilities {
    return {
      usageReporting: 'full',
      preInferenceControl: 'none',
      outputLimit: 'none',
      contextControl: 'none',
      cancellation: 'none',
      toolInterception: 'none',
      sandboxCompatibility: 'none',
      providerStateManagement: 'none',
      tokenCounting: 'estimated',
      deterministic: false,
      location: 'external',
      fixedOverheadTokens: 100,
      notes: [],
    };
  }
  async invoke(): Promise<ProviderResponse> {
    this.calls += 1;
    return {
      text: 'done',
      model: 'opaque-1',
      rawUsage: {},
      mapperVersion: 'opaque/1',
      usage: {
        tokens: normalizeUsage({
          uncachedInputTokens: 150,
          outputTokens: 20,
          source: 'provider',
          precision: 'reported',
        }),
        modelCalls: 1,
        toolCalls: 0,
        wallTimeMs: 1,
      },
    };
  }
}

function setup(
  options: {
    provider?: NativeGovernedOptions;
    governance?: Partial<GovernancePolicy>;
    maxTokens?: number;
    finalizationReservePercent?: number;
    extra?: ModelProvider[];
  } = {},
) {
  const db = openDatabase(':memory:');
  const journal = new EventJournal(db, systemClock);
  const ids = { uuid: randomUUID };
  const kernel = new Kernel({
    db,
    journal,
    clock: systemClock,
    ids,
    workspaceId: WS,
    policyLayers: [ownerLayer],
  });
  const ledger = new TokenLedger({ db, journal, clock: systemClock, ids });
  const budget = ledger.createBudget({
    workspaceId: WS,
    scopeKind: 'task',
    scopeRef: 'TASK-0001',
    maxTokens: options.maxTokens ?? 1_000,
    ...(options.finalizationReservePercent === undefined
      ? {}
      : { finalizationReservePercent: options.finalizationReservePercent }),
    principalId: 'user:ana',
  });
  const provider = new NativeGovernedProvider(options.provider);
  const gateway = new InferenceGateway({
    kernel,
    ledger,
    journal,
    clock: systemClock,
    ids,
    providers: [provider, ...(options.extra ?? [])],
    defaultProvider: 'native-governed',
    governance: {
      enforcement: 'strict',
      rejectUnobservableAgents: true,
      monitoredConsent: [],
      ...options.governance,
    },
    estimation: { charsPerToken: 3, marginPercent: 20 },
    defaultTimeoutMs: 5_000,
    modelFor: () => undefined,
    budgetsFor: (taskId) => {
      if (taskId !== 'TASK-0001') throw new HdpError('not-found', `task ${taskId} not found`);
      return [budget.id];
    },
  });
  return { gateway, ledger, journal, provider, budgetId: budget.id };
}

const request = (overrides: Partial<InferenceRequest> = {}): InferenceRequest => ({
  taskId: 'TASK-0001',
  agentId: 'agent:test',
  phase: 'resolution',
  prompt: 'explain the half open interval rule',
  maxOutputTokens: 50,
  ...overrides,
});

async function rejects(promise: Promise<unknown>, code: string): Promise<HdpError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HdpError, `expected HdpError, got ${error}`);
    assert.equal(error.code, code);
    return error;
  }
  throw new assert.AssertionError({ message: `expected rejection with ${code}` });
}

describe('InferenceGateway', () => {
  it('reserves before calling, settles the real usage and frees the difference', async () => {
    const { gateway, ledger, journal, budgetId } = setup();
    const result = await gateway.invoke(request(), user);
    assert.equal(result.mode, 'strict');
    const reservation = ledger.getReservation(result.reservationId);
    // Exact input count (6 tokens) plus the full output allowance.
    assert.deepEqual(
      [reservation.estimatedInputTokens, reservation.reservedTokens, reservation.status],
      [6, 56, 'settled'],
    );
    const state = ledger.getState(budgetId);
    assert.deepEqual(
      [state.consumedTokens, state.reservedTokens, state.availableTokens],
      [result.usage.tokens.totalTokens, 0, 1_000 - result.usage.tokens.totalTokens],
    );
    assert.deepEqual(
      journal
        .query({ taskId: 'TASK-0001' })
        .map((event) => event.type)
        .filter((type) => type !== 'authorization.allowed'),
      ['budget.reserved', 'inference.started', 'budget.settled', 'inference.completed'],
    );
  });

  it('never calls the provider when the reservation is denied (K-02, ECO-007)', async () => {
    const { gateway, provider, ledger, budgetId } = setup({ maxTokens: 40 });
    await rejects(gateway.invoke(request(), user), 'budget-exhausted');
    assert.equal(provider.calls, 0);
    assert.equal(ledger.getState(budgetId).consumedTokens, 0);
  });

  it('keeps usage uncertain when the provider fails after the request was sent (ECO-018)', async () => {
    const { gateway, ledger, budgetId, journal } = setup({ provider: { fail: 'after-request' } });
    const error = await rejects(gateway.invoke(request(), user), 'provider-error');
    assert.equal(error.details.reservation, 'uncertain');
    const state = ledger.getState(budgetId);
    assert.deepEqual([state.uncertainTokens, state.consumedTokens, state.availableTokens], [56, 0, 944]);
    assert.equal(journal.query({ types: ['budget.uncertain'] }).length, 1);
  });

  it('releases the reservation only when the provider proves nothing was consumed', async () => {
    const { gateway, ledger, budgetId, provider } = setup({ provider: { fail: 'before-request' } });
    const error = await rejects(gateway.invoke(request(), user), 'provider-error');
    assert.equal(error.details.reservation, 'released');
    assert.equal(provider.calls, 0);
    assert.equal(ledger.getState(budgetId).availableTokens, 1_000);
  });

  it('a timeout leaves the reservation uncertain', async () => {
    const { gateway, ledger, budgetId } = setup({ provider: { delayMs: 2_000 } });
    const error = await rejects(gateway.invoke(request({ timeoutMs: 100 }), user), 'provider-error');
    assert.equal(error.details.kind, 'timeout');
    assert.equal(ledger.getState(budgetId).uncertainTokens, 56);
  });

  it('cancellation stops the call and retains the prudent bound', async () => {
    const { gateway, ledger, budgetId } = setup({ provider: { delayMs: 2_000 } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await rejects(gateway.invoke(request(), user, controller.signal), 'cancelled');
    assert.equal(ledger.getState(budgetId).uncertainTokens, 56);
  });

  it('a strict provider exceeding its reservation is an incident that blocks new calls', async () => {
    const { gateway, ledger, budgetId, journal, provider } = setup({ provider: { exceedOutputBy: 500 } });
    const result = await gateway.invoke(request(), user);
    assert.equal(result.overrun, true);
    assert.deepEqual(
      [ledger.getState(budgetId).status, ledger.getState(budgetId).blockedReason],
      ['blocked', 'provider-exceeded-reservation'],
    );
    assert.equal(journal.query({ types: ['budget.overrun'] }).length, 1);
    await rejects(gateway.invoke(request(), user), 'budget-blocked');
    assert.equal(provider.calls, 1);
  });

  it('usage reported as unavailable is not treated as zero', async () => {
    const { gateway, ledger, budgetId } = setup({ provider: { usageUnavailable: true } });
    await gateway.invoke(request(), user);
    const state = ledger.getState(budgetId);
    assert.deepEqual([state.uncertainTokens, state.consumedTokens], [56, 0]);
  });

  it('a replayed idempotency key is not sent to the provider a second time', async () => {
    const { gateway, provider, ledger, budgetId } = setup();
    await gateway.invoke(request({ idempotencyKey: 'op-1' }), user);
    const consumed = ledger.getState(budgetId).consumedTokens;
    await rejects(gateway.invoke(request({ idempotencyKey: 'op-1' }), user), 'conflict');
    assert.equal(provider.calls, 1);
    assert.equal(ledger.getState(budgetId).consumedTokens, consumed);
  });

  it('an agent principal without a grant cannot invoke inference', async () => {
    const { gateway, provider } = setup();
    await rejects(gateway.invoke(request(), { agentId: 'agent:rogue' }), 'authorization-denied');
    assert.equal(provider.calls, 0);
  });

  it('rejects an unknown task before reserving anything', async () => {
    const { gateway, provider } = setup();
    await rejects(gateway.invoke(request({ taskId: 'TASK-9999' }), user), 'not-found');
    assert.equal(provider.calls, 0);
  });
});

describe('Governance by capability handshake (ECO-008)', () => {
  it('an opaque agent is not activated under strict enforcement', async () => {
    const opaque = new OpaqueAgent();
    const { gateway, journal, ledger, budgetId } = setup({ extra: [opaque] });
    const error = await rejects(
      gateway.invoke(request({ provider: 'opaque-cli' }), user),
      'governance-rejected',
    );
    assert.deepEqual(error.details.missing, [
      'preInferenceControl',
      'outputLimit',
      'contextControl',
      'cancellation',
      'tokenCounting',
    ]);
    assert.equal(opaque.calls, 0);
    assert.equal(ledger.getState(budgetId).reservedTokens, 0);
    assert.equal(journal.query({ types: ['inference.rejected'] }).length, 1);
  });

  it('runs in monitored mode only with explicit consent, and says so', async () => {
    const opaque = new OpaqueAgent();
    const { gateway, ledger, journal } = setup({
      extra: [opaque],
      governance: { monitoredConsent: ['opaque-cli'] },
    });
    const result = await gateway.invoke(request({ provider: 'opaque-cli' }), user);
    assert.equal(result.mode, 'monitored');
    assert.equal(ledger.getReservation(result.reservationId).mode, 'monitored');
    const [started] = journal.query({ types: ['inference.started'] });
    assert.deepEqual([started?.payload.mode, started?.payload.estimatePrecision], ['monitored', 'estimated']);
    // The reservation is an estimate with margin plus the adapter's fixed overhead, not an exact count.
    assert.equal(ledger.getReservation(result.reservationId).reservedTokens, Math.ceil(12 * 1.2) + 100 + 50);
  });

  it('an agent that reports no usage at all is rejected even with consent', async () => {
    class Unobservable extends OpaqueAgent {
      override readonly id = 'opaque-cli';
      override capabilities(): AdapterCapabilities {
        return { ...super.capabilities(), usageReporting: 'none' };
      }
    }
    const { gateway } = setup({
      extra: [new Unobservable()],
      governance: { monitoredConsent: ['opaque-cli'] },
    });
    await rejects(gateway.invoke(request({ provider: 'opaque-cli' }), user), 'governance-rejected');
  });

  it('the deterministic provider satisfies strict mode', () => {
    const { gateway } = setup();
    const described = gateway.describeProvider('native-governed');
    assert.deepEqual(
      [described.governance.admitted, described.governance.admitted && described.governance.mode],
      [true, 'strict'],
    );
  });
});

/** An agent that runs several turns inside one call, and stops where it is told to. */
class AgentOfManyTurns extends OpaqueAgent {
  seen: ProviderRequest | undefined;
  readonly perTurn: number;
  constructor(perTurn: number) {
    super();
    this.perTurn = perTurn;
  }
  override async invoke(request?: ProviderRequest): Promise<ProviderResponse> {
    this.seen = request;
    const ceiling = request?.maxTotalTokens ?? Number.POSITIVE_INFINITY;
    let used = 0;
    let turns = 0;
    while (used < ceiling) {
      used += this.perTurn;
      turns += 1;
    }
    throw new ProviderError('budget-cutoff', `stopped after ${turns} model turn(s)`, {
      details: {
        response: {
          usage: {
            tokens: normalizeUsage({
              uncachedInputTokens: used,
              outputTokens: 0,
              source: 'provider',
              precision: 'estimated',
            }),
            modelCalls: turns,
            toolCalls: 0,
            wallTimeMs: 1,
          },
          rawUsage: { observedTurns: turns },
          mapperVersion: 'opaque/1',
        },
      },
    });
  }
}

describe('A call that runs several turns is told where the budget ends (ECO-007)', () => {
  const consented = { monitoredConsent: ['opaque-cli'] };
  const RESERVE = 15;
  // Estimate with margin, the overhead of the adapter and the output allowed.
  const RESERVED = Math.ceil(12 * 1.2) + 100 + 50;

  it('the ceiling is what was reserved plus what the task may still spend before closing', async () => {
    const agent = new AgentOfManyTurns(300);
    const { gateway } = setup({ extra: [agent], governance: consented, finalizationReservePercent: RESERVE });
    await rejects(gateway.invoke(request({ provider: 'opaque-cli' }), user), 'budget-exhausted');
    // 15 % of the 1 000 tokens of the task is kept for closing it.
    assert.equal(agent.seen?.maxTotalTokens, 850);
    assert.ok(RESERVED < 850);
  });

  it('closing the task may use the part that was kept for it', async () => {
    const agent = new AgentOfManyTurns(300);
    const { gateway } = setup({ extra: [agent], governance: consented, finalizationReservePercent: RESERVE });
    await rejects(
      gateway.invoke(request({ provider: 'opaque-cli', phase: 'finalization' }), user),
      'budget-exhausted',
    );
    assert.equal(agent.seen?.maxTotalTokens, 1_000);
  });

  it('what the turns used is charged, the task stops, and it is not a failure of the provider', async () => {
    const agent = new AgentOfManyTurns(300);
    const { gateway, ledger, journal, budgetId } = setup({
      extra: [agent],
      governance: consented,
      finalizationReservePercent: RESERVE,
    });
    const error = await rejects(
      gateway.invoke(request({ provider: 'opaque-cli' }), user),
      'budget-exhausted',
    );
    assert.deepEqual(
      [error.details.kind, error.details.reservation],
      ['budget-cutoff', 'settled-with-reported-usage'],
    );
    // Three turns of 300 crossed the ceiling of 850: that, and not the estimate, is charged.
    const state = ledger.getState(budgetId);
    assert.deepEqual([state.consumedTokens, state.reservedTokens, state.uncertainTokens], [900, 0, 0]);
    const [failed] = journal.query({ types: ['inference.failed'] });
    assert.deepEqual(
      [failed?.payload.kind, failed?.payload.outcome],
      ['budget-cutoff', 'settled-with-reported-usage'],
    );
    // Nothing else is admitted for the task.
    const next = await rejects(gateway.invoke(request({ provider: 'opaque-cli' }), user), 'budget-exhausted');
    assert.notEqual(next.details.kind, 'budget-cutoff');
  });
});
