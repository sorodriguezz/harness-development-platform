// Tool contracts (spec §10.3, §12.3). A tool is a capability outside the model: a command,
// an API operation, a server tool. What a provider declares about itself (effects,
// permissions) is a request, never a guarantee: authorization and isolation decide.
import type { Digest, Id } from './task.ts';

export type JsonSchema = Record<string, unknown>;
export type ToolCategory = 'read' | 'write' | 'analysis' | 'execution' | 'verification';
export type SideEffects = 'none' | 'workspace' | 'external';
export type ConnectionKind = 'cli' | 'openapi' | 'mcp';

export interface ToolDefinition {
  /** Namespaced identity: `<connection>.<name>`. */
  id: string;
  connectionId: Id;
  /** Name of the operation at its provider. */
  name: string;
  description: string;
  category: ToolCategory;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  requestedPermissions: string[];
  timeoutMs: number;
  sideEffects: SideEffects;
  /** Repeating the call with the same input has no further effect. */
  idempotent: boolean;
  maxInlineTokens: number;
  /** Tool of the same connection that finds an earlier operation by its idempotency key. */
  reconcileWith?: string;
}

export interface ToolInvocation {
  tool: ToolDefinition;
  input: Record<string, unknown>;
  /** Key the provider receives to recognise a repeated operation, when it supports one. */
  idempotencyKey?: string;
}

export interface ToolOutcome {
  ok: boolean;
  /** Structured result when the provider returned one; otherwise text. */
  output: unknown;
  error?: string;
  exitCode?: number | null;
  /** Identifier of what the operation created or changed at the provider. */
  externalRef?: string;
  /** The request was sent and the result is unknown: the effect may have happened. */
  uncertain?: boolean;
}

/** SPI of a connection. Implementations live in adapters and never authorize anything. */
export interface ToolProvider {
  readonly connectionId: Id;
  readonly kind: ConnectionKind;
  /** The tools the connection offers now, already limited to what its manifest allows. */
  list(signal?: AbortSignal): Promise<ToolDefinition[]>;
  call(invocation: ToolInvocation, signal: AbortSignal): Promise<ToolOutcome>;
  /** The provider announced that its tools changed since they were last listed. */
  changed?(): boolean;
  close?(): Promise<void>;
}

export interface ToolSummary {
  id: string;
  description: string;
  category: ToolCategory;
  sideEffects: SideEffects;
  /** Whether the asking principal may call it. Discovering a tool grants nothing. */
  authorized: boolean;
}

export type OperationStatus = 'intended' | 'succeeded' | 'failed' | 'uncertain';

/** One call with an effect outside HDP, as recorded before and after it happened. */
export interface ToolOperation {
  id: Id;
  workspaceId: Id;
  taskId?: Id;
  toolId: string;
  /** Same task, tool, input and logical step → same key → never executed twice. */
  idempotencyKey: string;
  inputDigest: Digest;
  status: OperationStatus;
  attempts: number;
  externalRef?: string;
  resultRef?: Digest;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

/** What the model sees of a result. The full result stays in the artifact store. */
export interface CompactResult {
  view: unknown;
  artifact: Digest;
  bytes: number;
  truncated: boolean;
  /** Elements or characters left out of the view, by JSON path. */
  omitted: Record<string, number>;
  estimatedTokens: number;
}

export interface KnowledgeChunk {
  sourceId: Id;
  path: string;
  heading: string;
  startLine: number;
  endLine: number;
  text: string;
  digest: Digest;
}
