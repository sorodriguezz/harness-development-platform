// Tool Gateway (spec §10.2). Every call goes through here, whether it comes from a person,
// from an agent or from a program running in Code Mode: authorization, validation of the
// input before the provider sees it, quota, the journal for external effects, and the
// output gateway. Providers never authorize anything themselves.
import {
  type ArtifactStore,
  type CompactResult,
  digestOfValue,
  type EventInput,
  HdpError,
  type Id,
  type Principal,
  type ToolDefinition,
  type ToolOperation,
  type ToolOutcome,
  type ToolProvider,
} from '../../core/contracts/index.ts';
import type { ExecutionJournal } from './journal.ts';
import { compactOutput } from './output.ts';
import type { RegisteredTool, ToolRegistry } from './registry.ts';

export interface ToolCallRequest {
  principal: Principal;
  taskId?: Id;
  toolId: string;
  input: unknown;
  /** Logical step, so the same input used for two different purposes is two operations. */
  step?: string;
  /** Field selection for the compact view. */
  fields?: string[];
  source: 'direct' | 'code-mode' | 'snippet';
  /** A program or snippet may only use the tools it was given. */
  allowedToolIds?: string[];
}

export interface ToolCallResult {
  toolId: string;
  ok: boolean;
  error?: string;
  /** What a model sees. */
  result: CompactResult;
  /** The complete output, for deterministic code. Never sent to a model as is. */
  output: unknown;
  operationId?: Id;
  /** The result comes from the journal: the operation was not executed again. */
  replayed: boolean;
  durationMs: number;
}

export interface ToolGatewayPorts {
  registry: ToolRegistry;
  journal: ExecutionJournal;
  artifacts: ArtifactStore;
  provider(connectionId: Id): ToolProvider;
  authorize(principal: Principal, tool: ToolDefinition, taskId?: Id): { allowed: boolean; reason: string };
  /** Replaces any secret value HDP resolved for a provider. */
  redact(text: string): string;
  emit(event: Omit<EventInput, 'workspaceId' | 'principalId'>): void;
  maxCallsPerTask: number;
  now(): number;
}

export class ToolGateway {
  readonly #ports: ToolGatewayPorts;

  constructor(ports: ToolGatewayPorts) {
    this.#ports = ports;
  }

  /** The tool, if this principal may call it. Used to answer `describe` and to filter search. */
  authorized(principal: Principal, toolId: string, taskId?: Id): boolean {
    const tool = this.#ports.registry.get(toolId);
    return tool ? this.#ports.authorize(principal, tool.definition, taskId).allowed : false;
  }

  async call(request: ToolCallRequest, signal?: AbortSignal): Promise<ToolCallResult> {
    const { registry, journal, emit } = this.#ports;
    const started = this.#ports.now();
    const reject = (
      code: ConstructorParameters<typeof HdpError>[0],
      reason: string,
      message: string,
    ): never => {
      emit({
        type: 'tool.rejected',
        ...(request.taskId ? { taskId: request.taskId } : {}),
        payload: { toolId: request.toolId, source: request.source, reason },
      });
      throw new HdpError(code, message);
    };

    const tool = registry.get(request.toolId);
    if (!tool)
      return reject(
        'not-found',
        'unknown-tool',
        `no tool "${request.toolId}"; find one with: hdp tools search`,
      );
    if (request.allowedToolIds && !request.allowedToolIds.includes(request.toolId)) {
      return reject(
        'authorization-denied',
        'not-allowed-here',
        `${request.toolId} is not among the tools this program was given`,
      );
    }
    const decision = this.#ports.authorize(request.principal, tool.definition, request.taskId);
    if (!decision.allowed)
      return reject('authorization-denied', 'not-authorized', `${request.toolId}: ${decision.reason}`);
    if (tool.unavailable)
      return reject(
        'conflict',
        'schema-not-enforceable',
        `${request.toolId} cannot be called: ${tool.unavailable}`,
      );

    const validators = registry.validators(tool);
    const problems = validators.input(request.input);
    if (problems.length > 0) {
      return reject(
        'usage',
        'invalid-input',
        `the input of ${request.toolId} does not satisfy its schema: ${problems.slice(0, 5).join('; ')}`,
      );
    }
    if (request.taskId && journal.countCall(request.taskId) > this.#ports.maxCallsPerTask) {
      return reject(
        'budget-blocked',
        'call-quota',
        `task ${request.taskId} used its ${this.#ports.maxCallsPerTask} tool calls`,
      );
    }

    const input = request.input as Record<string, unknown>;
    const { definition } = tool;
    let operation: ToolOperation | undefined;
    if (definition.sideEffects !== 'none') {
      const idempotencyKey = digestOfValue({
        task: request.taskId ?? null,
        tool: definition.id,
        input,
        step: request.step ?? null,
      });
      const begun = journal.begin({
        ...(request.taskId ? { taskId: request.taskId } : {}),
        toolId: definition.id,
        idempotencyKey,
        inputDigest: digestOfValue(input),
      });
      operation = begun.operation;
      if (begun.state === 'done') return this.#replay(request, tool, operation, started);
      if (begun.state === 'in-doubt') {
        const settled = await this.#reconcile(request, tool, operation, signal);
        if (settled) return this.#replay(request, tool, settled, started);
        operation = journal.attempt(operation.id);
      }
    }

    let outcome: ToolOutcome;
    try {
      const timeout = AbortSignal.timeout(definition.timeoutMs);
      outcome = await this.#ports
        .provider(definition.connectionId)
        .call(
          { tool: definition, input, ...(operation ? { idempotencyKey: operation.idempotencyKey } : {}) },
          signal ? AbortSignal.any([signal, timeout]) : timeout,
        );
    } catch (error) {
      // An exception says nothing about whether the request reached the provider.
      outcome = {
        ok: false,
        output: null,
        error: error instanceof Error ? error.message : String(error),
        uncertain: definition.sideEffects !== 'none',
      };
    }

    if (operation && outcome.uncertain) {
      journal.uncertain(operation.id, outcome.error ?? 'the result is unknown');
      emit({
        type: 'tool.called',
        ...(request.taskId ? { taskId: request.taskId } : {}),
        payload: {
          toolId: definition.id,
          source: request.source,
          status: 'uncertain',
          operationId: operation.id,
        },
      });
      throw new HdpError(
        'provider-error',
        `${definition.id}: ${outcome.error ?? 'no answer'}. Operation ${operation.id} is in doubt: its effect may have happened. It will be reconciled before any retry.`,
      );
    }

    let error = outcome.ok ? undefined : (outcome.error ?? 'the tool reported a failure');
    const output = this.#redact(outcome.output);
    if (outcome.ok && validators.output) {
      const mismatches = validators.output(output);
      if (mismatches.length > 0)
        error = `the output does not match the declared schema: ${mismatches.slice(0, 3).join('; ')}`;
    }
    const result = compactOutput(output, this.#ports.artifacts, {
      maxInlineTokens: definition.maxInlineTokens,
      ...(request.fields ? { fields: request.fields } : {}),
    });
    journal.recordArtifact(result.artifact, [definition.id]);
    if (operation) {
      if (outcome.ok)
        journal.succeed(operation.id, {
          ...(outcome.externalRef ? { externalRef: outcome.externalRef } : {}),
          resultRef: result.artifact,
        });
      else journal.fail(operation.id, error ?? 'failed');
    }
    const durationMs = this.#ports.now() - started;
    emit({
      type: 'tool.called',
      ...(request.taskId ? { taskId: request.taskId } : {}),
      payload: {
        toolId: definition.id,
        source: request.source,
        status: error ? 'failed' : 'ok',
        bytes: result.bytes,
        truncated: result.truncated,
        artifact: result.artifact,
        durationMs,
        ...(operation ? { operationId: operation.id } : {}),
      },
    });
    return {
      toolId: definition.id,
      ok: !error,
      ...(error ? { error } : {}),
      result,
      output,
      ...(operation ? { operationId: operation.id } : {}),
      replayed: false,
      durationMs,
    };
  }

  /**
   * Settles an operation that may or may not have happened. Returns the operation when it is
   * known to have succeeded, `undefined` when it is known not to have, and throws when
   * nothing can tell: then a person decides, HDP does not guess.
   */
  async #reconcile(
    request: ToolCallRequest,
    tool: RegisteredTool,
    operation: ToolOperation,
    signal?: AbortSignal,
  ): Promise<ToolOperation | undefined> {
    const { journal, registry, emit } = this.#ports;
    const { definition } = tool;
    const record = (outcome: string, extra: Record<string, unknown> = {}) =>
      emit({
        type: 'operation.reconciled',
        ...(request.taskId ? { taskId: request.taskId } : {}),
        payload: { operationId: operation.id, toolId: definition.id, outcome, ...extra },
      });

    const lookup = definition.reconcileWith ? registry.get(definition.reconcileWith) : undefined;
    if (lookup && !lookup.unavailable && lookup.definition.sideEffects === 'none') {
      let found: ToolOutcome;
      try {
        found = await this.#ports
          .provider(lookup.definition.connectionId)
          .call(
            { tool: lookup.definition, input: { idempotencyKey: operation.idempotencyKey } },
            signal ?? AbortSignal.timeout(lookup.definition.timeoutMs),
          );
      } catch (error) {
        found = { ok: false, output: null, error: error instanceof Error ? error.message : String(error) };
      }
      if (!found.ok) {
        throw new HdpError(
          'provider-error',
          `operation ${operation.id} is in doubt and could not be reconciled (${found.error}); nothing was repeated`,
        );
      }
      const output = this.#redact(found.output);
      const present = Array.isArray(output)
        ? output.length > 0
        : output !== null && output !== undefined && (output as { found?: boolean }).found !== false;
      if (present) {
        // What is recorded is the operation's own result: the record the lookup found.
        const first = (Array.isArray(output) ? output[0] : output) as { id?: unknown };
        const compact = compactOutput(first, this.#ports.artifacts, {
          maxInlineTokens: definition.maxInlineTokens,
        });
        journal.recordArtifact(compact.artifact, [definition.id]);
        record('found', { via: lookup.definition.id });
        return journal.succeed(operation.id, {
          ...(first?.id !== undefined ? { externalRef: String(first.id) } : {}),
          resultRef: compact.artifact,
        });
      }
      record('absent', { via: lookup.definition.id });
      return undefined;
    }
    if (definition.idempotent) {
      record('repeatable');
      return undefined;
    }
    throw new HdpError(
      'conflict',
      `operation ${operation.id} (${definition.id}) is in doubt: an earlier attempt may have had its effect and the tool offers no way to check. Check at the provider, then: hdp journal resolve ${operation.id} --succeeded | --failed`,
    );
  }

  #replay(
    request: ToolCallRequest,
    tool: RegisteredTool,
    operation: ToolOperation,
    started: number,
  ): ToolCallResult {
    const stored = operation.resultRef ? this.#ports.artifacts.get(operation.resultRef) : undefined;
    const text = stored ? Buffer.from(stored).toString('utf8') : 'null';
    let output: unknown = text;
    try {
      output = JSON.parse(text);
    } catch {
      // kept as text
    }
    const result = compactOutput(output, this.#ports.artifacts, {
      maxInlineTokens: tool.definition.maxInlineTokens,
      ...(request.fields ? { fields: request.fields } : {}),
    });
    this.#ports.emit({
      type: 'tool.called',
      ...(request.taskId ? { taskId: request.taskId } : {}),
      payload: {
        toolId: tool.definition.id,
        source: request.source,
        status: 'replayed',
        operationId: operation.id,
      },
    });
    return {
      toolId: tool.definition.id,
      ok: true,
      result,
      output,
      operationId: operation.id,
      replayed: true,
      durationMs: this.#ports.now() - started,
    };
  }

  #redact(output: unknown): unknown {
    if (output === null || output === undefined) return output ?? null;
    if (typeof output === 'string') return this.#ports.redact(output);
    const text = JSON.stringify(output);
    const redacted = this.#ports.redact(text);
    return redacted === text ? output : JSON.parse(redacted);
  }
}
