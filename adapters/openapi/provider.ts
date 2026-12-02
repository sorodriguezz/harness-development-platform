// OpenAPI adapter (spec §12.3). Only the operations the user allowed become tools; requests
// go only to the approved base URL, redirects are refused, and credentials are resolved by
// reference at call time, never stored or shown.
import { z } from 'zod';
import type {
  JsonSchema,
  ToolDefinition,
  ToolInvocation,
  ToolOutcome,
  ToolProvider,
} from '../../core/contracts/index.ts';

const operationSchema = z.object({
  operationId: z.string(),
  method: z.string(),
  path: z.string(),
  description: z.string().default(''),
  parameters: z
    .array(
      z.object({
        name: z.string(),
        in: z.enum(['path', 'query', 'header']),
        required: z.boolean().default(false),
        schema: z.record(z.string(), z.unknown()),
      }),
    )
    .default([]),
  body: z
    .object({ required: z.boolean().default(false), schema: z.record(z.string(), z.unknown()) })
    .optional(),
  response: z.record(z.string(), z.unknown()).optional(),
});
export type OpenApiOperation = z.infer<typeof operationSchema>;

export const openApiManifestSchema = z.looseObject({
  kind: z.literal('Connection'),
  metadata: z.looseObject({ id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/) }),
  provider: z.looseObject({ type: z.literal('openapi'), source: z.string(), baseUrl: z.url() }),
  authentication: z
    .looseObject({ type: z.enum(['bearer', 'none']).default('none'), secretRef: z.string().optional() })
    .prefault({}),
  operations: z
    .looseObject({
      allow: z.array(z.string()).default([]),
      deny: z.array(z.string()).default([]),
      /** Write operation → read operation that finds it by idempotency key. */
      reconcile: z.record(z.string(), z.string()).default({}),
      /** Extracted from the source when the connection is approved. */
      resolved: z.array(operationSchema).optional(),
    })
    .prefault({}),
  execution: z
    .looseObject({
      timeoutMs: z.number().int().positive().default(10_000),
      maxRetries: z.number().int().min(0).max(5).default(0),
      maxResponseBytes: z.number().int().positive().default(5_000_000),
    })
    .prefault({}),
  permissions: z.looseObject({ requested: z.array(z.string()).default([]) }).prefault({}),
  context: z.looseObject({ maxInlineTokens: z.number().int().positive().default(1_500) }).prefault({}),
});
export type OpenApiManifest = z.infer<typeof openApiManifestSchema>;

const matchesAny = (patterns: string[], value: string) =>
  patterns.some((pattern) =>
    pattern.endsWith('*') ? value.startsWith(pattern.slice(0, -1)) : pattern === value,
  );

const DROPPED_KEYWORDS = new Set(['example', 'xml', 'externalDocs']);

/** Inlines local `$ref`s and drops documentation-only keywords. A reference cycle is an error. */
function resolveSchema(schema: unknown, document: Record<string, unknown>, trail: string[] = []): JsonSchema {
  if (typeof schema !== 'object' || schema === null) return {};
  if (Array.isArray(schema))
    return schema.map((item) => resolveSchema(item, document, trail)) as unknown as JsonSchema;
  const node = schema as Record<string, unknown>;
  if (typeof node.$ref === 'string') {
    const ref = node.$ref;
    if (!ref.startsWith('#/')) throw new Error(`only local references are supported (${ref})`);
    if (trail.includes(ref)) throw new Error(`recursive schema (${ref})`);
    let target: unknown = document;
    for (const part of ref.slice(2).split('/'))
      target = (target as Record<string, unknown> | undefined)?.[
        part.replace(/~1/g, '/').replace(/~0/g, '~')
      ];
    if (target === undefined) throw new Error(`unresolved reference ${ref}`);
    return resolveSchema(target, document, [...trail, ref]);
  }
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (DROPPED_KEYWORDS.has(key)) continue;
    if (key === 'properties' && typeof value === 'object' && value !== null) {
      resolved.properties = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, resolveSchema(child, document, trail)]),
      );
    } else if (
      ['items', 'additionalProperties'].includes(key) &&
      typeof value === 'object' &&
      value !== null
    ) {
      resolved[key] = resolveSchema(value, document, trail);
    } else if (['anyOf', 'oneOf', 'allOf'].includes(key) && Array.isArray(value)) {
      resolved[key] = value.map((item) => resolveSchema(item, document, trail));
    } else resolved[key] = value;
  }
  return resolved;
}

const METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete'];

/**
 * Operations of an OpenAPI document. `candidates` is everything it declares, for a person to
 * review; `operations` is only what the allow list names and the deny list does not.
 */
export function extractOperations(
  document: Record<string, unknown>,
  filter: { allow: string[]; deny: string[] },
): {
  operations: OpenApiOperation[];
  candidates: string[];
  skipped: { operationId: string; reason: string }[];
} {
  const operations: OpenApiOperation[] = [];
  const candidates: string[] = [];
  const skipped: { operationId: string; reason: string }[] = [];
  const paths = (document.paths ?? {}) as Record<string, Record<string, unknown>>;
  for (const [path, item] of Object.entries(paths)) {
    for (const method of METHODS) {
      const operation = item?.[method] as Record<string, unknown> | undefined;
      if (!operation) continue;
      const operationId =
        typeof operation.operationId === 'string' ? operation.operationId : `${method} ${path}`;
      candidates.push(operationId);
      if (!matchesAny(filter.allow, operationId) || matchesAny(filter.deny, operationId)) continue;
      try {
        const declared = [
          ...((item.parameters as unknown[]) ?? []),
          ...((operation.parameters as unknown[]) ?? []),
        ].map((parameter) => resolveSchema(parameter, document) as Record<string, unknown>);
        const parameters = declared
          .filter((parameter) => ['path', 'query', 'header'].includes(String(parameter.in)))
          .map((parameter) => ({
            name: String(parameter.name),
            in: parameter.in as 'path' | 'query' | 'header',
            required: parameter.required === true || parameter.in === 'path',
            schema: resolveSchema(parameter.schema ?? {}, document),
          }));
        const requestBody = operation.requestBody
          ? (resolveSchema(operation.requestBody, document) as Record<string, unknown>)
          : undefined;
        const bodySchema = (requestBody?.content as Record<string, { schema?: unknown }> | undefined)?.[
          'application/json'
        ]?.schema;
        const responses = (operation.responses ?? {}) as Record<string, unknown>;
        const success = Object.entries(responses).find(([status]) => status.startsWith('2'))?.[1];
        const responseSchema = success
          ? (
              (resolveSchema(success, document) as Record<string, unknown>).content as
                | Record<string, { schema?: unknown }>
                | undefined
            )?.['application/json']?.schema
          : undefined;
        operations.push({
          operationId,
          method: method.toUpperCase(),
          path,
          description: String(operation.summary ?? operation.description ?? ''),
          parameters,
          ...(bodySchema
            ? {
                body: {
                  required: requestBody?.required === true,
                  schema: resolveSchema(bodySchema, document),
                },
              }
            : {}),
          ...(responseSchema ? { response: resolveSchema(responseSchema, document) } : {}),
        });
      } catch (error) {
        skipped.push({ operationId, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return { operations, candidates, skipped };
}

export interface OpenApiProviderOptions {
  manifest: OpenApiManifest;
  /** Resolves a secret reference to its value, or `undefined` when it cannot. */
  resolveSecret(ref: string): string | undefined;
  fetch?: typeof fetch;
}

export class OpenApiProvider implements ToolProvider {
  readonly kind = 'openapi' as const;
  readonly connectionId: string;
  readonly #manifest: OpenApiManifest;
  readonly #resolveSecret: (ref: string) => string | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: OpenApiProviderOptions) {
    this.#manifest = options.manifest;
    this.connectionId = options.manifest.metadata.id;
    this.#resolveSecret = options.resolveSecret;
    this.#fetch = options.fetch ?? fetch;
  }

  async list(): Promise<ToolDefinition[]> {
    const manifest = this.#manifest;
    return (manifest.operations.resolved ?? []).map((operation) => {
      const safe = operation.method === 'GET' || operation.method === 'HEAD';
      const properties: Record<string, unknown> = Object.fromEntries(
        operation.parameters.map((parameter) => [parameter.name, parameter.schema]),
      );
      if (operation.body) properties.body = operation.body.schema;
      const required = [
        ...operation.parameters.filter((parameter) => parameter.required).map((parameter) => parameter.name),
        ...(operation.body?.required ? ['body'] : []),
      ];
      const lookup = manifest.operations.reconcile[operation.operationId];
      return {
        id: `${this.connectionId}.${operation.operationId}`,
        connectionId: this.connectionId,
        name: operation.operationId,
        description: operation.description || `${operation.method} ${operation.path}`,
        category: safe ? ('read' as const) : ('write' as const),
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties,
          ...(required.length ? { required } : {}),
        },
        ...(operation.response ? { outputSchema: operation.response as JsonSchema } : {}),
        requestedPermissions: manifest.permissions.requested,
        timeoutMs: manifest.execution.timeoutMs,
        sideEffects: safe ? ('none' as const) : ('external' as const),
        idempotent: safe || operation.method === 'PUT' || operation.method === 'DELETE',
        maxInlineTokens: manifest.context.maxInlineTokens,
        ...(lookup ? { reconcileWith: `${this.connectionId}.${lookup}` } : {}),
      };
    });
  }

  async call(invocation: ToolInvocation, signal: AbortSignal): Promise<ToolOutcome> {
    const manifest = this.#manifest;
    const operation = manifest.operations.resolved?.find((item) => item.operationId === invocation.tool.name);
    if (!operation)
      return {
        ok: false,
        output: null,
        error: `operation ${invocation.tool.name} is not allowed on this connection`,
      };
    const effectful = invocation.tool.sideEffects !== 'none';
    const input = invocation.input;

    // Everything that can fail before the request leaves is a definite failure: no effect.
    const base = new URL(manifest.provider.baseUrl);
    let path = operation.path;
    const query = new URLSearchParams();
    const headers: Record<string, string> = { accept: 'application/json' };
    for (const parameter of operation.parameters) {
      // The reconcile lookup receives the key under the name the operation declares for it.
      const value =
        input[parameter.name] ??
        (parameter.name.toLowerCase().includes('idempotency') ? input.idempotencyKey : undefined);
      if (value === undefined || value === null) continue;
      const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
      if (parameter.in === 'path') path = path.replace(`{${parameter.name}}`, encodeURIComponent(text));
      else if (parameter.in === 'query') query.set(parameter.name, text);
      else headers[parameter.name.toLowerCase()] = text;
    }
    if (/\{[^}]+\}/.test(path))
      return { ok: false, output: null, error: `missing path parameter in ${operation.path}` };
    const url = new URL(base.pathname.replace(/\/$/, '') + path + (query.size ? `?${query}` : ''), base);
    if (url.origin !== base.origin)
      return { ok: false, output: null, error: 'the request would leave the approved base URL' };
    if (manifest.authentication.type === 'bearer') {
      const ref = manifest.authentication.secretRef;
      const secret = ref ? this.#resolveSecret(ref) : undefined;
      if (!secret)
        return {
          ok: false,
          output: null,
          error: `the credential ${ref ?? '(no secretRef)'} could not be resolved`,
        };
      headers.authorization = `Bearer ${secret}`;
    }
    if (effectful && invocation.idempotencyKey) headers['idempotency-key'] = invocation.idempotencyKey;
    const body = operation.body && input.body !== undefined ? JSON.stringify(input.body) : undefined;
    if (body) headers['content-type'] = 'application/json';

    const attempts = effectful ? 1 : 1 + manifest.execution.maxRetries;
    let last: ToolOutcome = { ok: false, output: null, error: 'not attempted' };
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      last = await this.#send(url, operation.method, headers, body, signal, effectful);
      // Only a read is repeated automatically, and only when the failure may be transient.
      if (last.ok || !last.uncertain || signal.aborted) break;
    }
    return effectful ? last : { ...last, uncertain: false };
  }

  async #send(
    url: URL,
    method: string,
    headers: Record<string, string>,
    body: string | undefined,
    signal: AbortSignal,
    effectful: boolean,
  ): Promise<ToolOutcome> {
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method,
        headers,
        ...(body ? { body } : {}),
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      const message = error instanceof Error ? error.message : String(error);
      // Refused before any byte was accepted: nothing happened. Anything else is unknown.
      const refused = cause === 'ECONNREFUSED' || cause === 'ENOTFOUND';
      return { ok: false, output: null, error: `request failed (${cause ?? message})`, uncertain: !refused };
    }
    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        output: null,
        error: `the server answered with a redirect (${response.status}), which is not followed`,
      };
    }
    let text: string;
    try {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > this.#manifest.execution.maxResponseBytes) {
        return {
          ok: false,
          output: null,
          error: `the response is larger than ${this.#manifest.execution.maxResponseBytes} bytes`,
          uncertain: effectful && response.ok,
        };
      }
      text = new TextDecoder().decode(bytes);
    } catch (error) {
      return {
        ok: false,
        output: null,
        error: `the response could not be read (${error instanceof Error ? error.message : error})`,
        uncertain: true,
      };
    }
    let output: unknown = text;
    if ((response.headers.get('content-type') ?? '').includes('json') && text) {
      try {
        output = JSON.parse(text);
      } catch {
        // kept as text
      }
    }
    if (!response.ok) {
      // 4xx: the server refused the request. 5xx: it may have done part of it.
      return {
        ok: false,
        output,
        error: `HTTP ${response.status}: ${text.slice(0, 300)}`,
        uncertain: response.status >= 500,
      };
    }
    const id = (output as { id?: unknown } | null)?.id;
    return {
      ok: true,
      output: output === '' ? null : output,
      ...(id !== undefined && id !== null ? { externalRef: String(id) } : {}),
    };
  }
}
