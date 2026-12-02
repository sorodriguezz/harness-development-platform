// Inference contracts and the model provider SPI (spec §13.4, §13.5).
import type { GovernanceMode, Phase, ResourceUsage } from './resources.ts';
import type { Id } from './task.ts';

export interface InferenceRequest {
  taskId: Id;
  agentId: Id;
  phase: Phase;
  system?: string;
  prompt: string;
  maxOutputTokens: number;
  /** Provider id; defaults to the configured default adapter. */
  provider?: string;
  model?: string;
  /** Reasoning effort, when the provider supports it. */
  effort?: 'low' | 'medium' | 'high';
  /** Additional limits this call must also fit in, e.g. the share delegated to a plan step. */
  budgetIds?: Id[];
  /**
   * Directory an agentic provider works in. Only an isolated copy of a candidate, never a
   * user's working tree.
   */
  workingDirectory?: string;
  repositoryId?: Id;
  /** Logical key so a retried request never reserves or settles twice. */
  idempotencyKey?: string;
  timeoutMs?: number;
}

export interface ProviderRequest {
  system?: string;
  prompt: string;
  maxOutputTokens: number;
  model?: string;
  effort?: 'low' | 'medium' | 'high';
  workingDirectory?: string;
  timeoutMs: number;
  /**
   * Every token the budgets of the task still allow this call to use, what was reserved for
   * it included. A provider that runs several model turns inside one call stops between
   * turns once it has used them; one that runs a single inference is bounded by the
   * reservation and has no use for it.
   */
  maxTotalTokens?: number;
}

export interface ProviderResponse {
  text: string;
  model: string;
  usage: ResourceUsage;
  /** Provider usage payload exactly as reported, kept for audit and re-mapping. */
  rawUsage: unknown;
  mapperVersion: string;
}

export type CapabilityLevel = 'full' | 'partial' | 'none';

/**
 * Capability handshake of an adapter (spec §13.5). An adapter declares only what it can
 * demonstrably do; `strict` governance requires every strict-relevant capability at `full`.
 */
export interface AdapterCapabilities {
  usageReporting: CapabilityLevel;
  /** Every model inference is individually admitted by HDP before it starts. */
  preInferenceControl: CapabilityLevel;
  outputLimit: CapabilityLevel;
  contextControl: CapabilityLevel;
  cancellation: CapabilityLevel;
  toolInterception: CapabilityLevel;
  sandboxCompatibility: CapabilityLevel;
  providerStateManagement: CapabilityLevel;
  tokenCounting: 'exact' | 'estimated';
  /**
   * The same request gives the same answer and the same usage. A model does not: comparing
   * two configurations on one run each then says nothing about which is better.
   */
  deterministic: boolean;
  /**
   * Where what is sent to the model goes. `external`: it leaves this machine, so what a
   * workspace does not let out is not sent to it.
   */
  location: 'local' | 'external';
  /**
   * Tokens every model call costs before anything of the request: the instructions and the
   * tools the adapter or its CLI send on their own (measured, not guessed). An agent pays
   * them once per model call it makes, so a budget sized for the work alone does not hold it.
   */
  fixedOverheadTokens: number;
  /**
   * The provider is an agent that reads and edits files by itself, inside the working
   * directory it is given, instead of answering with the edits for HDP to apply.
   */
  workspaceAgent?: boolean;
  notes: string[];
}

export const STRICT_REQUIRED_CAPABILITIES = [
  'usageReporting',
  'preInferenceControl',
  'outputLimit',
  'contextControl',
  'cancellation',
] as const satisfies readonly (keyof AdapterCapabilities)[];

export interface ModelProvider {
  readonly id: string;
  capabilities(): AdapterCapabilities;
  /** Exact input token count when the provider can supply it. It may have to ask a service. */
  countInputTokens?(request: ProviderRequest): number | Promise<number>;
  /** Whether the provider has what it needs to be called, without calling it. */
  status?(): { ready: boolean; detail: string };
  invoke(request: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse>;
}

export interface InferenceResult {
  reservationId: Id;
  provider: string;
  model: string;
  mode: GovernanceMode;
  text: string;
  usage: ResourceUsage;
  /** True when real usage exceeded what had been reserved. */
  overrun: boolean;
}
