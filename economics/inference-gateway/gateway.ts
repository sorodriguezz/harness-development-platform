// Inference Gateway (spec §13.4): the only authorized route to a model. No inference starts
// without an approved reservation against every applicable limit (K-02), and every outcome is
// reconciled in the ledger: settled, released when provably unused, or kept as uncertain.
import {
  type Clock,
  HdpError,
  type Id,
  type IdGenerator,
  type InferenceRequest,
  type InferenceResult,
  type ModelProvider,
  type Principal,
  ProviderError,
  type ProviderRequest,
  type ProviderResponse,
} from '../../core/contracts/index.ts';
import type { Kernel } from '../../core/kernel/index.ts';
import type { EventJournal } from '../../core/state/index.ts';
import type { TokenLedger } from '../budget/index.ts';
import { type EstimationConfig, estimateInput } from '../token-counter/index.ts';
import { decideGovernance, type GovernancePolicy } from './governance.ts';

export interface GatewayDeps {
  kernel: Kernel;
  ledger: TokenLedger;
  journal: EventJournal;
  clock: Clock;
  ids: IdGenerator;
  providers: ModelProvider[];
  defaultProvider: string;
  governance: GovernancePolicy;
  estimation: EstimationConfig;
  defaultTimeoutMs: number;
  /** Model configured per provider, used when the request names none. */
  modelFor(providerId: string): string | undefined;
  /** Every budget a task's inferences are charged to. Throws when the task is unknown. */
  budgetsFor(taskId: Id): Id[];
}

/** A provider failure that still reported how much it consumed. */
export interface ReportedUsage {
  response: Pick<ProviderResponse, 'usage' | 'rawUsage' | 'mapperVersion'>;
}

export class InferenceGateway {
  readonly #deps: GatewayDeps;
  readonly #providers: Map<string, ModelProvider>;

  constructor(deps: GatewayDeps) {
    this.#deps = deps;
    this.#providers = new Map(deps.providers.map((provider) => [provider.id, provider]));
  }

  providerIds(): string[] {
    return [...this.#providers.keys()].sort();
  }

  describeProvider(providerId: string) {
    const provider = this.#mustGetProvider(providerId);
    const capabilities = provider.capabilities();
    const status = provider.status?.();
    return {
      id: providerId,
      capabilities,
      governance: decideGovernance(providerId, capabilities, this.#deps.governance),
      // Whether it has what it needs to be called. Absent: it needs nothing it can check.
      ...(status ? { status } : {}),
    };
  }

  async invoke(
    request: InferenceRequest,
    principal: Principal,
    signal?: AbortSignal,
  ): Promise<InferenceResult> {
    const { kernel, ledger, journal, ids } = this.#deps;
    const providerId = request.provider ?? this.#deps.defaultProvider;
    const provider = this.#mustGetProvider(providerId);
    const workspaceId = kernel.workspaceId;
    const principalId = principal.agentId ?? principal.userId ?? 'anonymous';
    const eventBase = { workspaceId, principalId, taskId: request.taskId };

    const governance = decideGovernance(providerId, provider.capabilities(), this.#deps.governance);
    if (!governance.admitted) {
      journal.append({
        ...eventBase,
        type: 'inference.rejected',
        payload: { provider: providerId, reason: governance.reason, missing: governance.missing },
      });
      throw new HdpError('governance-rejected', governance.reason, {
        provider: providerId,
        missing: governance.missing,
      });
    }

    kernel.require({
      principal: { ...principal, taskId: request.taskId },
      action: 'inference.invoke',
      resource: `provider:${providerId}`,
      context: { workspaceId },
    });

    const budgetIds = [...this.#deps.budgetsFor(request.taskId), ...(request.budgetIds ?? [])];
    const timeoutMs = request.timeoutMs ?? this.#deps.defaultTimeoutMs;
    const model = request.model ?? this.#deps.modelFor(providerId);
    const providerRequest: ProviderRequest = {
      prompt: request.prompt,
      maxOutputTokens: request.maxOutputTokens,
      timeoutMs,
      ...(request.system ? { system: request.system } : {}),
      ...(model ? { model } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
      ...(request.workingDirectory ? { workingDirectory: request.workingDirectory } : {}),
    };
    let estimate: Awaited<ReturnType<typeof estimateInput>>;
    try {
      estimate = await estimateInput(provider, providerRequest, this.#deps.estimation);
    } catch (error) {
      // The input could not be counted: nothing was reserved and nothing was sent to infer.
      const failure = error instanceof ProviderError ? error : new ProviderError('api-error', String(error));
      journal.append({
        ...eventBase,
        type: 'inference.rejected',
        payload: { provider: providerId, reason: failure.message, kind: failure.kind },
      });
      throw new HdpError('provider-error', `${providerId}: ${failure.message}`, {
        provider: providerId,
        kind: failure.kind,
        reservation: 'none',
      });
    }

    const { reservation, replayed } = ledger.reserveAtomic({
      workspaceId,
      taskId: request.taskId,
      agentId: request.agentId,
      principalId,
      phase: request.phase,
      budgetIds,
      estimatedInputTokens: estimate.estimatedInputTokens,
      maxOutputTokens: request.maxOutputTokens,
      reservedTokens: estimate.upperBound + request.maxOutputTokens,
      provider: providerId,
      mode: governance.mode,
      idempotencyKey: request.idempotencyKey ?? ids.uuid(),
      leaseMs: timeoutMs + 30_000,
      ...(model ? { model } : {}),
      ...(request.repositoryId ? { repositoryId: request.repositoryId } : {}),
    });
    if (replayed) {
      // The same logical request was already admitted once. Its effect is not repeated blindly.
      throw new HdpError(
        'conflict',
        `request ${reservation.id} was already processed (${reservation.status})`,
        {
          reservationId: reservation.id,
          status: reservation.status,
        },
      );
    }

    // What the budgets still allow beyond this reservation: a provider that runs several
    // turns inside the call is told where to stop, instead of being found out afterwards.
    const room = budgetIds.map((id) => {
      const state = ledger.getState(id);
      return request.phase === 'finalization'
        ? state.availableTokens
        : state.availableBeforeFinalizationTokens;
    });
    if (room.length > 0)
      providerRequest.maxTotalTokens = reservation.reservedTokens + Math.max(0, Math.min(...room));

    const correlated = { ...eventBase, correlationId: reservation.id };
    journal.append({
      ...correlated,
      type: 'inference.started',
      payload: {
        reservationId: reservation.id,
        provider: providerId,
        model: model ?? null,
        mode: governance.mode,
        phase: request.phase,
        estimatedInputTokens: estimate.estimatedInputTokens,
        estimatePrecision: estimate.precision,
        reservedTokens: reservation.reservedTokens,
      },
    });

    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new ProviderError('timeout', `no response within ${timeoutMs} ms`)),
      timeoutMs,
    );

    let response: ProviderResponse;
    try {
      response = await provider.invoke(providerRequest, controller.signal);
    } catch (error) {
      const failure = toProviderError(error, controller.signal);
      const reported = (failure.details as Partial<ReportedUsage>).response;
      let outcome: string;
      if (reported) {
        ledger.settleOnce(reservation.id, reported.usage, {
          rawUsage: reported.rawUsage,
          mapperVersion: reported.mapperVersion,
          principalId,
        });
        outcome = 'settled-with-reported-usage';
      } else if (failure.usageKnownZero) {
        ledger.release(reservation.id, failure.kind, principalId);
        outcome = 'released';
      } else {
        ledger.markUncertain(reservation.id, failure.kind, principalId);
        outcome = 'uncertain';
      }
      journal.append({
        ...correlated,
        type: 'inference.failed',
        payload: {
          reservationId: reservation.id,
          provider: providerId,
          kind: failure.kind,
          message: failure.message,
          outcome,
        },
      });
      const code =
        failure.kind === 'cancelled'
          ? 'cancelled'
          : failure.kind === 'budget-cutoff'
            ? 'budget-exhausted'
            : 'provider-error';
      throw new HdpError(code, `${providerId}: ${failure.message}`, {
        provider: providerId,
        kind: failure.kind,
        reservationId: reservation.id,
        reservation: outcome,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }

    let overrun = false;
    if (response.usage.tokens.precision === 'unavailable') {
      ledger.markUncertain(reservation.id, 'usage-unavailable', principalId);
    } else {
      overrun = ledger.settleOnce(reservation.id, response.usage, {
        rawUsage: response.rawUsage,
        mapperVersion: response.mapperVersion,
        principalId,
      }).overrun;
    }
    journal.append({
      ...correlated,
      type: 'inference.completed',
      payload: {
        reservationId: reservation.id,
        provider: providerId,
        model: response.model,
        mode: governance.mode,
        totalTokens: response.usage.tokens.totalTokens,
        modelCalls: response.usage.modelCalls,
        precision: response.usage.tokens.precision,
        overrun,
      },
    });

    return {
      reservationId: reservation.id,
      provider: providerId,
      model: response.model,
      mode: governance.mode,
      text: response.text,
      usage: response.usage,
      overrun,
    };
  }

  #mustGetProvider(providerId: string): ModelProvider {
    const provider = this.#providers.get(providerId);
    if (!provider) {
      throw new HdpError(
        'not-found',
        `unknown provider "${providerId}" (available: ${this.providerIds().join(', ')})`,
      );
    }
    return provider;
  }
}

function toProviderError(error: unknown, signal: AbortSignal): ProviderError {
  // A gateway timeout aborts with its own reason; report it as such, not as a cancellation.
  if (signal.aborted && signal.reason instanceof ProviderError) return signal.reason;
  if (error instanceof ProviderError) return error;
  if (signal.aborted) return new ProviderError('cancelled', 'inference was cancelled');
  return new ProviderError('api-error', error instanceof Error ? error.message : String(error));
}
