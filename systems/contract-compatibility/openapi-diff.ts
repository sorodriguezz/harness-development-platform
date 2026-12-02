// Deterministic comparison of two versions of an OpenAPI contract (spec §17.4). Every
// difference is classified as breaking, non-breaking or unknown. What this comparison cannot
// analyze is `unknown`, never "compatible": a schema that still validates can change
// business meaning, authorization or effects, and only tests show that.
import { parse } from 'yaml';
import type { ContractChange } from '../../core/contracts/index.ts';

type Json = Record<string, unknown>;
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options', 'trace'];
const COMBINATORS = ['oneOf', 'anyOf', 'allOf', 'not', 'discriminator'];

export interface OpenApiOperation {
  method: string;
  path: string;
  definition: Json;
  /** Parameters declared on the path item, inherited by the operation. */
  shared: unknown[];
}

export interface ParsedContract {
  document: Json;
  operations: OpenApiOperation[];
}

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseOpenApi(text: string): ParsedContract {
  const document = parse(text);
  if (!isObject(document)) throw new Error('the document is not an object');
  const operations: OpenApiOperation[] = [];
  const paths = isObject(document.paths) ? document.paths : {};
  for (const path of Object.keys(paths).sort()) {
    const item = paths[path];
    if (!isObject(item)) continue;
    for (const method of METHODS) {
      const definition = item[method];
      if (isObject(definition))
        operations.push({
          method: method.toUpperCase(),
          path,
          definition,
          shared: Array.isArray(item.parameters) ? item.parameters : [],
        });
    }
  }
  return { document, operations };
}

export const operationKey = (operation: { method: string; path: string }) =>
  `${operation.method} ${operation.path}`;

export function diffOpenApi(baselineText: string, candidateText: string): ContractChange[] {
  let baseline: ParsedContract;
  let candidate: ParsedContract;
  try {
    baseline = parseOpenApi(baselineText);
    candidate = parseOpenApi(candidateText);
  } catch (error) {
    return [
      {
        class: 'unknown',
        rule: 'contract-not-readable',
        location: '(document)',
        message: `a version of the contract could not be read: ${(error as Error).message}`,
      },
    ];
  }
  const changes: ContractChange[] = [];
  const add = (change: ContractChange) => {
    if (
      !changes.some(
        (item) =>
          item.rule === change.rule && item.location === change.location && item.message === change.message,
      )
    )
      changes.push(change);
  };
  const before = new Map(baseline.operations.map((operation) => [operationKey(operation), operation]));
  const after = new Map(candidate.operations.map((operation) => [operationKey(operation), operation]));

  for (const [key, operation] of before) {
    const next = after.get(key);
    if (!next) {
      add({ class: 'breaking', rule: 'operation-removed', location: key, message: `${key} was removed` });
      continue;
    }
    compareOperation(key, operation, next, baseline.document, candidate.document, add);
  }
  for (const key of after.keys()) {
    if (!before.has(key))
      add({ class: 'non-breaking', rule: 'operation-added', location: key, message: `${key} was added` });
  }
  if (
    JSON.stringify(baseline.document.security ?? null) !== JSON.stringify(candidate.document.security ?? null)
  ) {
    add({
      class: 'unknown',
      rule: 'security-changed',
      location: '(document)',
      message: 'the security requirements changed; who is authorized must be shown by tests',
    });
  }
  const order = { breaking: 0, unknown: 1, 'non-breaking': 2 };
  return changes.sort(
    (a, b) =>
      order[a.class] - order[b.class] || a.location.localeCompare(b.location) || a.rule.localeCompare(b.rule),
  );
}

type Add = (change: ContractChange) => void;

function compareOperation(
  key: string,
  before: OpenApiOperation,
  after: OpenApiOperation,
  baseDocument: Json,
  nextDocument: Json,
  add: Add,
): void {
  // ---- parameters ----
  const parametersOf = (operation: OpenApiOperation, document: Json) => {
    const map = new Map<string, Json>();
    const declared = Array.isArray(operation.definition.parameters) ? operation.definition.parameters : [];
    for (const raw of [...operation.shared, ...declared]) {
      const parameter = resolve(raw, document);
      if (isObject(parameter) && typeof parameter.name === 'string')
        map.set(`${String(parameter.in ?? 'query')}:${parameter.name}`, parameter);
    }
    return map;
  };
  const oldParameters = parametersOf(before, baseDocument);
  const newParameters = parametersOf(after, nextDocument);
  for (const [name, parameter] of newParameters) {
    const previous = oldParameters.get(name);
    const location = `${key} parameter ${name}`;
    if (!previous) {
      add(
        parameter.required === true
          ? {
              class: 'breaking',
              rule: 'request-parameter-required-added',
              location: key,
              message: `${location} is new and required`,
            }
          : {
              class: 'non-breaking',
              rule: 'request-parameter-added',
              location: key,
              message: `${location} is new and optional`,
            },
      );
      continue;
    }
    if (parameter.required === true && previous.required !== true)
      add({
        class: 'breaking',
        rule: 'request-parameter-became-required',
        location: key,
        message: `${location} became required`,
      });
    compareSchema(
      previous.schema,
      parameter.schema,
      'request',
      key,
      location,
      baseDocument,
      nextDocument,
      add,
      0,
    );
  }
  for (const name of oldParameters.keys()) {
    if (!newParameters.has(name))
      add({
        class: 'non-breaking',
        rule: 'request-parameter-removed',
        location: key,
        message: `${key} parameter ${name} is no longer accepted`,
      });
  }

  // ---- request body ----
  const oldBody = resolve(before.definition.requestBody, baseDocument);
  const newBody = resolve(after.definition.requestBody, nextDocument);
  if (isObject(newBody) && newBody.required === true && !(isObject(oldBody) && oldBody.required === true))
    add({
      class: 'breaking',
      rule: 'request-body-became-required',
      location: key,
      message: `${key} now requires a request body`,
    });
  if (isObject(oldBody) && isObject(newBody)) {
    compareContent(
      oldBody.content,
      newBody.content,
      'request',
      key,
      `${key} request`,
      baseDocument,
      nextDocument,
      add,
    );
  }

  // ---- responses ----
  const oldResponses = isObject(before.definition.responses) ? before.definition.responses : {};
  const newResponses = isObject(after.definition.responses) ? after.definition.responses : {};
  for (const status of Object.keys(oldResponses)) {
    if (!(status in newResponses)) {
      add({
        class: 'breaking',
        rule: 'response-status-removed',
        location: key,
        message: `${key} no longer answers ${status}`,
      });
      continue;
    }
    const previous = resolve(oldResponses[status], baseDocument);
    const next = resolve(newResponses[status], nextDocument);
    if (isObject(previous) && isObject(next))
      compareContent(
        previous.content,
        next.content,
        'response',
        key,
        `${key} response ${status}`,
        baseDocument,
        nextDocument,
        add,
      );
  }
  for (const status of Object.keys(newResponses)) {
    if (!(status in oldResponses))
      add({
        class: status.startsWith('2') ? 'unknown' : 'non-breaking',
        rule: 'response-status-added',
        location: key,
        message: `${key} can now answer ${status}${status.startsWith('2') ? '; consumers may not handle a new success answer' : ''}`,
      });
  }
  if (
    JSON.stringify(before.definition.security ?? null) !== JSON.stringify(after.definition.security ?? null)
  )
    add({
      class: 'unknown',
      rule: 'security-changed',
      location: key,
      message: `${key} changed its security requirements`,
    });
}

function compareContent(
  before: unknown,
  after: unknown,
  direction: 'request' | 'response',
  key: string,
  where: string,
  baseDocument: Json,
  nextDocument: Json,
  add: Add,
): void {
  const oldContent = isObject(before) ? before : {};
  const newContent = isObject(after) ? after : {};
  for (const mediaType of Object.keys(oldContent)) {
    const previous = oldContent[mediaType];
    const next = newContent[mediaType];
    if (!isObject(next)) {
      add({
        class: 'breaking',
        rule: `${direction}-media-type-removed`,
        location: key,
        message: `${where} no longer uses ${mediaType}`,
      });
      continue;
    }
    compareSchema(
      isObject(previous) ? previous.schema : undefined,
      next.schema,
      direction,
      key,
      where,
      baseDocument,
      nextDocument,
      add,
      0,
    );
  }
}

function compareSchema(
  beforeRaw: unknown,
  afterRaw: unknown,
  direction: 'request' | 'response',
  key: string,
  where: string,
  baseDocument: Json,
  nextDocument: Json,
  add: Add,
  depth: number,
): void {
  const before = resolve(beforeRaw, baseDocument);
  const after = resolve(afterRaw, nextDocument);
  if (!isObject(before) || !isObject(after)) {
    if (isObject(before) !== isObject(after))
      add({
        class: 'unknown',
        rule: 'schema-not-analyzable',
        location: key,
        message: `${where}: a schema was added or removed`,
      });
    return;
  }
  const unresolved = (schema: Json) => typeof schema.$ref === 'string';
  const combined = (schema: Json) => COMBINATORS.some((keyword) => keyword in schema);
  if (depth > 12 || unresolved(before) || unresolved(after) || combined(before) || combined(after)) {
    if (JSON.stringify(before) !== JSON.stringify(after))
      add({
        class: 'unknown',
        rule: 'schema-not-analyzable',
        location: key,
        message: `${where}: the schema changed in a way this comparison cannot classify`,
      });
    return;
  }
  if (JSON.stringify(before.type ?? null) !== JSON.stringify(after.type ?? null)) {
    add({
      class: 'breaking',
      rule: `${direction}-type-changed`,
      location: key,
      message: `${where}: type changed from ${JSON.stringify(before.type ?? null)} to ${JSON.stringify(after.type ?? null)}`,
    });
    return;
  }
  if ((before.format ?? null) !== (after.format ?? null))
    add({
      class: 'unknown',
      rule: 'format-changed',
      location: key,
      message: `${where}: format changed from ${String(before.format ?? 'none')} to ${String(after.format ?? 'none')}`,
    });

  const oldEnum = Array.isArray(before.enum) ? before.enum.map((value) => JSON.stringify(value)) : undefined;
  const newEnum = Array.isArray(after.enum) ? after.enum.map((value) => JSON.stringify(value)) : undefined;
  if (oldEnum || newEnum) {
    const removed = (oldEnum ?? []).filter((value) => !(newEnum ?? oldEnum ?? []).includes(value));
    const added = (newEnum ?? []).filter((value) => !(oldEnum ?? newEnum ?? []).includes(value));
    if (direction === 'request' && (removed.length > 0 || (!oldEnum && newEnum)))
      add({
        class: 'breaking',
        rule: 'request-enum-narrowed',
        location: key,
        message: `${where}: values no longer accepted${removed.length ? ` (${removed.join(', ')})` : ''}`,
      });
    if (direction === 'response' && (added.length > 0 || (oldEnum && !newEnum)))
      add({
        class: 'unknown',
        rule: 'response-enum-widened',
        location: key,
        message: `${where}: new values may be returned${added.length ? ` (${added.join(', ')})` : ''}; consumers may not handle them`,
      });
    if (direction === 'request' && added.length > 0)
      add({
        class: 'non-breaking',
        rule: 'request-enum-widened',
        location: key,
        message: `${where}: more values accepted (${added.join(', ')})`,
      });
  }

  const oldProperties = isObject(before.properties) ? before.properties : {};
  const newProperties = isObject(after.properties) ? after.properties : {};
  const oldRequired = Array.isArray(before.required) ? (before.required as string[]) : [];
  const newRequired = Array.isArray(after.required) ? (after.required as string[]) : [];
  for (const name of Object.keys(oldProperties)) {
    const at = `${where}.${name}`;
    if (!(name in newProperties)) {
      add(
        direction === 'response'
          ? {
              class: 'breaking',
              rule: 'response-property-removed',
              location: key,
              message: `${at} is no longer returned`,
            }
          : {
              class: 'non-breaking',
              rule: 'request-property-removed',
              location: key,
              message: `${at} is no longer read`,
            },
      );
      continue;
    }
    if (direction === 'request' && newRequired.includes(name) && !oldRequired.includes(name))
      add({
        class: 'breaking',
        rule: 'request-property-became-required',
        location: key,
        message: `${at} became required`,
      });
    if (direction === 'response' && oldRequired.includes(name) && !newRequired.includes(name))
      add({
        class: 'breaking',
        rule: 'response-property-became-optional',
        location: key,
        message: `${at} is no longer guaranteed`,
      });
    compareSchema(
      oldProperties[name],
      newProperties[name],
      direction,
      key,
      at,
      baseDocument,
      nextDocument,
      add,
      depth + 1,
    );
  }
  for (const name of Object.keys(newProperties)) {
    if (name in oldProperties) continue;
    const at = `${where}.${name}`;
    add(
      direction === 'request' && newRequired.includes(name)
        ? {
            class: 'breaking',
            rule: 'request-property-required-added',
            location: key,
            message: `${at} is new and required`,
          }
        : {
            class: 'non-breaking',
            rule: `${direction}-property-added`,
            location: key,
            message: `${at} was added`,
          },
    );
  }
  if (before.items !== undefined || after.items !== undefined)
    compareSchema(
      before.items,
      after.items,
      direction,
      key,
      `${where}[]`,
      baseDocument,
      nextDocument,
      add,
      depth + 1,
    );
}

/** Follows local references (`#/…`). Anything else is returned as it is. */
function resolve(value: unknown, document: Json, hops = 0): unknown {
  if (!isObject(value) || typeof value.$ref !== 'string' || hops > 16) return value;
  if (!value.$ref.startsWith('#/')) return value;
  let target: unknown = document;
  for (const part of value.$ref.slice(2).split('/')) {
    const name = part.replace(/~1/g, '/').replace(/~0/g, '~');
    target = isObject(target) ? target[name] : undefined;
  }
  return target === undefined ? value : resolve(target, document, hops + 1);
}
