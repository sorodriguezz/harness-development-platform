import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ArtifactStore } from '../../core/contracts/index.ts';
import { digestOf } from '../../core/contracts/index.ts';
import { chunkDocument, compactOutput, compileSchema, SchemaError, secretIn } from './index.ts';

const memoryStore = (): ArtifactStore & { items: Map<string, string> } => {
  const items = new Map<string, string>();
  return {
    items,
    put(content) {
      const text = typeof content === 'string' ? content : Buffer.from(content).toString('utf8');
      const digest = digestOf(text);
      items.set(digest, text);
      return digest;
    },
    get: (digest) => (items.has(digest) ? new TextEncoder().encode(items.get(digest) as string) : undefined),
  };
};

describe('JSON Schema validation at runtime', () => {
  const validate = compileSchema({
    type: 'object',
    additionalProperties: false,
    required: ['name', 'count'],
    properties: {
      name: { type: 'string', pattern: '^[a-z-]+$', minLength: 2, maxLength: 10 },
      count: { type: 'integer', minimum: 1, maximum: 5 },
      mode: { enum: ['fast', 'safe'] },
      tags: { type: 'array', items: { type: 'string' }, maxItems: 2, uniqueItems: true },
      target: {
        oneOf: [
          { type: 'string' },
          { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
        ],
      },
      note: { type: ['string', 'null'] },
    },
  });

  it('accepts what the schema describes', () => {
    assert.deepEqual(
      validate({ name: 'abc', count: 3, mode: 'safe', tags: ['a', 'b'], target: { id: 1 }, note: null }),
      [],
    );
  });

  it('names every violation with its path', () => {
    assert.deepEqual(
      validate({ name: 'A', count: 9.5, mode: 'x', tags: ['a', 'a', 'c'], target: 4, extra: 1 }),
      [
        '$.name: does not match ^[a-z-]+$',
        '$.name: shorter than 2',
        '$.count: expected integer, got number',
        '$.count: greater than 5',
        '$.mode: must be one of "fast", "safe"',
        '$.tags: more items than 2',
        '$.tags: items must be unique',
        '$.target: must match exactly one of the allowed shapes (matches 0)',
        '$.extra: is not allowed',
      ],
    );
    assert.deepEqual(validate('text'), ['$: expected object, got string']);
    assert.deepEqual(validate({}), ['$.name: is required', '$.count: is required']);
  });

  it('refuses to compile what it cannot enforce, instead of ignoring it', () => {
    for (const schema of [
      { type: 'object', if: {}, else: {} },
      { $ref: '#/definitions/x' },
      { type: 'object', patternProperties: {} },
      { not: { type: 'string' } },
      { type: 'text' },
    ]) {
      assert.throws(() => compileSchema(schema), SchemaError);
    }
    assert.throws(
      () => compileSchema({ type: 'object', properties: { a: { dependentRequired: {} } } }),
      /\$\.a: unsupported keyword "dependentRequired"/,
    );
    // Annotations carry no constraint and are accepted.
    assert.deepEqual(
      compileSchema({
        type: 'string',
        title: 't',
        description: 'd',
        default: 'x',
        format: 'uri',
        examples: [],
      })('anything'),
      [],
    );
  });
});

describe('output gateway', () => {
  it('returns a small result as it is and stores it', () => {
    const store = memoryStore();
    const result = compactOutput({ ok: true, items: [1, 2, 3] }, store, { maxInlineTokens: 500 });
    assert.deepEqual(
      [result.view, result.truncated, result.omitted],
      [{ ok: true, items: [1, 2, 3] }, false, {}],
    );
    assert.equal(store.items.get(result.artifact), '{"ok":true,"items":[1,2,3]}');
  });

  it('shrinks the largest parts first and says what it left out; the artifact is complete', () => {
    const store = memoryStore();
    const value = {
      status: 'failed',
      failed: 300,
      failures: Array.from({ length: 300 }, (_, i) => ({ test: `case ${i}`, expected: false, actual: true })),
      log: 'line\n'.repeat(4_000),
    };
    const result = compactOutput(value, store, { maxInlineTokens: 400 });
    const view = result.view as typeof value;
    assert.ok(result.estimatedTokens <= 400, `${result.estimatedTokens}`);
    assert.deepEqual([view.status, view.failed, result.truncated], ['failed', 300, true]);
    assert.equal((result.omitted['$.failures'] ?? 0) + view.failures.length, 300);
    assert.ok((result.omitted['$.log'] ?? 0) > 0 && view.log.includes('…'));
    assert.equal(JSON.parse(store.items.get(result.artifact) as string).failures.length, 300);
  });

  it('keeps both ends of a long text', () => {
    const text = `START ${'x'.repeat(20_000)} VERDICT: 2 failed`;
    const result = compactOutput(text, memoryStore(), { maxInlineTokens: 200 });
    assert.match(result.view as string, /^START x+\n…\nx+ VERDICT: 2 failed$/);
    assert.equal(result.bytes, text.length);
  });
});

describe('knowledge chunks and snippet hygiene', () => {
  it('splits Markdown by heading, ignoring headings inside code fences', () => {
    const chunks = chunkDocument(
      'guide.md',
      '# Title\nintro\n\n## Setup\nsteps\n```sh\n# not a heading\n```\n\n## Usage\nrun it\n',
    );
    assert.deepEqual(
      chunks.map((chunk) => [chunk.heading, chunk.startLine, chunk.endLine]),
      [
        ['Title', 1, 3],
        ['Setup', 4, 9],
        ['Usage', 10, 12],
      ],
    );
    assert.equal(
      chunkDocument('data.json', Array.from({ length: 150 }, (_, i) => `line ${i}`).join('\n')).length,
      3,
    );
  });

  it('recognises what looks like a credential', () => {
    assert.ok(secretIn(`fetch(url, { headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6' } })`));
    assert.ok(secretIn('const key = "ghp_abcdefghijklmnopqrstuvwxyz0123";'));
    assert.equal(secretIn('return await tools.crm.list({ bearer: false });'), undefined);
  });
});
