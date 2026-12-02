// Runtime validation of tool inputs and outputs against JSON Schema (spec §10.3: types do
// not replace validation at runtime). A deliberately small subset. A schema that uses a
// keyword outside it is rejected when it is compiled: ignoring a constraint we do not
// understand would silently accept what the tool's author meant to forbid.
import type { JsonSchema } from '../../core/contracts/index.ts';

export type Validator = (value: unknown) => string[];

const ANNOTATIONS = new Set([
  'title',
  'description',
  'default',
  'examples',
  '$schema',
  '$id',
  '$comment',
  'deprecated',
  'readOnly',
  'writeOnly',
  'format',
]);
const SUPPORTED = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'uniqueItems',
  'anyOf',
  'oneOf',
  'allOf',
  'nullable',
]);

export class SchemaError extends Error {}

const typeOf = (value: unknown): string =>
  value === null
    ? 'null'
    : Array.isArray(value)
      ? 'array'
      : Number.isInteger(value)
        ? 'integer'
        : typeof value;

const matchesType = (value: unknown, type: string): boolean => {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
};

/** Compiles a schema into a validator. Throws `SchemaError` on anything it cannot enforce. */
export function compileSchema(schema: JsonSchema, path = '$'): Validator {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema))
    throw new SchemaError(`${path}: a schema must be an object`);
  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED.has(keyword) && !ANNOTATIONS.has(keyword))
      throw new SchemaError(`${path}: unsupported keyword "${keyword}"`);
  }
  const checks: ((value: unknown, at: string, errors: string[]) => void)[] = [];
  const s = schema as Record<string, unknown>;

  if (s.type !== undefined) {
    const types = (Array.isArray(s.type) ? s.type : [s.type]) as string[];
    if (s.nullable === true) types.push('null');
    for (const type of types) {
      if (!['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(type))
        throw new SchemaError(`${path}: unknown type "${type}"`);
    }
    checks.push((value, at, errors) => {
      if (!types.some((type) => matchesType(value, type)))
        errors.push(`${at}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
    });
  }
  if (s.enum !== undefined) {
    if (!Array.isArray(s.enum)) throw new SchemaError(`${path}: enum must be an array`);
    const allowed = s.enum.map((item) => JSON.stringify(item));
    checks.push((value, at, errors) => {
      if (!allowed.includes(JSON.stringify(value)))
        errors.push(`${at}: must be one of ${allowed.join(', ')}`);
    });
  }
  if ('const' in s) {
    const expected = JSON.stringify(s.const);
    checks.push((value, at, errors) => {
      if (JSON.stringify(value) !== expected) errors.push(`${at}: must be ${expected}`);
    });
  }
  if (s.pattern !== undefined) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(String(s.pattern), 'u');
    } catch {
      throw new SchemaError(`${path}: invalid pattern`);
    }
    checks.push((value, at, errors) => {
      if (typeof value === 'string' && !pattern.test(value))
        errors.push(`${at}: does not match ${pattern.source}`);
    });
  }
  const numeric = (
    keyword: string,
    test: (value: number, limit: number) => boolean,
    text: string,
    applies: (value: unknown) => number | undefined,
  ) => {
    if (s[keyword] === undefined) return;
    const limit = s[keyword];
    if (typeof limit !== 'number') throw new SchemaError(`${path}: ${keyword} must be a number`);
    checks.push((value, at, errors) => {
      const measured = applies(value);
      if (measured !== undefined && !test(measured, limit)) errors.push(`${at}: ${text} ${limit}`);
    });
  };
  const length = (value: unknown) => (typeof value === 'string' ? [...value].length : undefined);
  const amount = (value: unknown) => (typeof value === 'number' ? value : undefined);
  const size = (value: unknown) => (Array.isArray(value) ? value.length : undefined);
  numeric('minLength', (v, l) => v >= l, 'shorter than', length);
  numeric('maxLength', (v, l) => v <= l, 'longer than', length);
  numeric('minimum', (v, l) => v >= l, 'less than', amount);
  numeric('maximum', (v, l) => v <= l, 'greater than', amount);
  numeric('exclusiveMinimum', (v, l) => v > l, 'not greater than', amount);
  numeric('exclusiveMaximum', (v, l) => v < l, 'not less than', amount);
  numeric('minItems', (v, l) => v >= l, 'fewer items than', size);
  numeric('maxItems', (v, l) => v <= l, 'more items than', size);
  if (s.uniqueItems === true) {
    checks.push((value, at, errors) => {
      if (Array.isArray(value) && new Set(value.map((item) => JSON.stringify(item))).size !== value.length)
        errors.push(`${at}: items must be unique`);
    });
  }

  const properties = new Map<string, Validator>();
  if (s.properties !== undefined) {
    if (typeof s.properties !== 'object' || s.properties === null)
      throw new SchemaError(`${path}: properties must be an object`);
    for (const [name, child] of Object.entries(s.properties as Record<string, JsonSchema>)) {
      properties.set(name, compileSchema(child, `${path}.${name}`));
    }
  }
  const required = (s.required ?? []) as string[];
  if (!Array.isArray(required)) throw new SchemaError(`${path}: required must be an array`);
  const additional =
    s.additionalProperties === undefined || s.additionalProperties === true
      ? undefined
      : s.additionalProperties === false
        ? false
        : compileSchema(s.additionalProperties as JsonSchema, `${path}.*`);
  if (properties.size > 0 || required.length > 0 || additional !== undefined) {
    checks.push((value, at, errors) => {
      if (typeOf(value) !== 'object') return;
      const object = value as Record<string, unknown>;
      for (const name of required) if (!(name in object)) errors.push(`${at}.${name}: is required`);
      for (const [name, item] of Object.entries(object)) {
        const validator = properties.get(name);
        if (validator) errors.push(...validator(item).map((error) => error.replace('$', `${at}.${name}`)));
        else if (additional === false) errors.push(`${at}.${name}: is not allowed`);
        else if (additional)
          errors.push(...additional(item).map((error) => error.replace('$', `${at}.${name}`)));
      }
    });
  }
  if (s.items !== undefined) {
    const item = compileSchema(s.items as JsonSchema, `${path}[]`);
    checks.push((value, at, errors) => {
      if (!Array.isArray(value)) return;
      value.forEach((element, index) => {
        errors.push(...item(element).map((error) => error.replace('$', `${at}[${index}]`)));
      });
    });
  }
  for (const keyword of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (s[keyword] === undefined) continue;
    if (!Array.isArray(s[keyword])) throw new SchemaError(`${path}: ${keyword} must be an array`);
    const options = (s[keyword] as JsonSchema[]).map((option, index) =>
      compileSchema(option, `${path}.${keyword}[${index}]`),
    );
    checks.push((value, at, errors) => {
      const failures = options.map((option) => option(value));
      const passing = failures.filter((failure) => failure.length === 0).length;
      if (keyword === 'allOf') errors.push(...failures.flat().map((error) => error.replace('$', at)));
      else if (keyword === 'anyOf' && passing === 0) errors.push(`${at}: matches none of the allowed shapes`);
      else if (keyword === 'oneOf' && passing !== 1)
        errors.push(`${at}: must match exactly one of the allowed shapes (matches ${passing})`);
    });
  }

  return (value) => {
    const errors: string[] = [];
    for (const check of checks) check(value, '$', errors);
    return errors;
  };
}
