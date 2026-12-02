import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { digestOf } from '../../core/contracts/index.ts';
import { buildMatrix, type ConsumerSide, diffOpenApi, findUsage, matrixTable } from './index.ts';

const BASE = `openapi: 3.0.3
info: { title: Reservations, version: 1.2.0 }
paths:
  /reservations:
    get:
      parameters:
        - { name: status, in: query, schema: { type: string, enum: [active, cancelled] } }
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: array
                items: { $ref: '#/components/schemas/Reservation' }
  /reservations/{id}:
    get:
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Reservation' }
        '404': { description: missing }
  /reservations/{id}/cancel:
    post:
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties: { reason: { type: string } }
      responses:
        '204': { description: cancelled }
components:
  schemas:
    Reservation:
      type: object
      required: [id, customerId]
      properties:
        id: { type: string }
        customerId: { type: string }
        status: { type: string, enum: [active, cancelled] }
`;
const edit = (...pairs: [string, string][]) =>
  pairs.reduce((text, [from, to]) => {
    assert.ok(text.includes(from), `fixture has no "${from}"`);
    return text.replace(from, to);
  }, BASE);
/** Rules found, once each: a shared schema reports the same rule for every operation that uses it. */
const rules = (candidate: string) => [
  ...new Set(diffOpenApi(BASE, candidate).map((change) => `${change.class} ${change.rule}`)),
];

describe('OpenAPI comparison', () => {
  it('finds nothing between identical versions', () => {
    assert.deepEqual(diffOpenApi(BASE, BASE), []);
  });

  it('classifies additions as non-breaking', () => {
    const candidate = edit(
      [
        '        status: { type: string, enum: [active, cancelled] }',
        '        status: { type: string, enum: [active, cancelled] }\n        clientId: { type: string }',
      ],
      [
        "        '404': { description: missing }",
        "        '404': { description: missing }\n    delete:\n      responses:\n        '204': { description: gone }",
      ],
    );
    assert.deepEqual(rules(candidate), [
      'non-breaking operation-added',
      'non-breaking response-property-added',
    ]);
  });

  it('classifies removals and new requirements as breaking', () => {
    assert.deepEqual(
      rules(
        edit(
          ['        customerId: { type: string }\n', ''],
          ['required: [id, customerId]', 'required: [id]'],
        ),
      ),
      ['breaking response-property-removed'],
    );
    assert.deepEqual(
      rules(
        edit([
          'properties: { reason: { type: string } }',
          'required: [actor]\n              properties: { reason: { type: string }, actor: { type: string } }',
        ]),
      ),
      ['breaking request-property-required-added'],
    );
    assert.deepEqual(
      rules(
        edit([
          '        - { name: status, in: query,',
          '        - { name: tenant, in: query, required: true, schema: { type: string } }\n        - { name: status, in: query,',
        ]),
      ),
      ['breaking request-parameter-required-added'],
    );
    assert.deepEqual(rules(edit(["        '404': { description: missing }\n", ''])), [
      'breaking response-status-removed',
    ]);
    assert.deepEqual(rules(edit(['        id: { type: string }', '        id: { type: integer }'])), [
      'breaking response-type-changed',
    ]);
    const removed = diffOpenApi(
      BASE,
      BASE.slice(0, BASE.indexOf('  /reservations/{id}/cancel:')) + BASE.slice(BASE.indexOf('components:')),
    );
    assert.deepEqual(
      removed.map((change) => [change.class, change.rule, change.location]),
      [['breaking', 'operation-removed', 'POST /reservations/{id}/cancel']],
    );
  });

  it('treats a narrowed request enum as breaking and a widened response enum as unknown', () => {
    const narrowed = diffOpenApi(
      BASE,
      edit([
        'schema: { type: string, enum: [active, cancelled] } }',
        'schema: { type: string, enum: [active] } }',
      ]),
    );
    assert.deepEqual(
      narrowed.map((change) => change.rule),
      ['request-enum-narrowed'],
    );
    const widened = diffOpenApi(
      BASE,
      edit([
        '        status: { type: string, enum: [active, cancelled] }',
        '        status: { type: string, enum: [active, cancelled, expired] }',
      ]),
    );
    assert.deepEqual(
      [...new Set(widened.map((change) => `${change.class} ${change.rule}`))],
      ['unknown response-enum-widened'],
    );
  });

  it('never calls compatible what it cannot analyze', () => {
    const combined = edit([
      "schema: { $ref: '#/components/schemas/Reservation' }\n        '404'",
      "schema: { oneOf: [{ $ref: '#/components/schemas/Reservation' }] }\n        '404'",
    ]);
    assert.deepEqual(rules(combined), ['unknown schema-not-analyzable']);
    assert.deepEqual(rules('paths: [unclosed'), ['unknown contract-not-readable']);
    assert.deepEqual(rules(`${BASE}security:\n  - bearer: []\n`), ['unknown security-changed']);
  });
});

describe('consumer usage', () => {
  it('matches a path with any expression in place of a parameter, and nothing longer', () => {
    const files = [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text of a consumer
      { path: 'a.ts', text: 'fetch(`${BASE}/reservations/${id}`)' },
      { path: 'b.ts', text: "post('/reservations/' + id + '/cancel')" },
      { path: 'c.ts', text: "get('/reservations?status=active')" },
    ];
    const usage = findUsage(['/reservations', '/reservations/{id}', '/reservations/{id}/cancel'], files);
    assert.deepEqual(
      [...usage],
      [
        ['/reservations', ['c.ts']],
        ['/reservations/{id}', ['a.ts']],
      ],
    );
  });
});

/** Source of a consumer that calls `path`, with an expression in place of each parameter. */
const call = (path: string) => `fetch(\`${path.replace(/\{(\w+)\}/g, (_match, name) => `$\{${name}}`)}\`)`;

describe('compatibility matrix', () => {
  const version = (text: string, name: string) => ({ version: name, digest: digestOf(text), text });
  const consumer = (component: string, text: string | undefined, changed = false): ConsumerSide => ({
    component,
    repositoryId: component,
    ref: `${component}@abc`,
    changed,
    ...(text === undefined
      ? { unreadableReason: 'no permission to index it' }
      : { files: [{ path: 'src/client.ts', text }] }),
  });
  const withoutCustomer = edit(
    ['        customerId: { type: string }\n', ''],
    ['required: [id, customerId]', 'required: [id]'],
  );
  const cancelRemoved =
    BASE.slice(0, BASE.indexOf('  /reservations/{id}/cancel:')) + BASE.slice(BASE.indexOf('components:'));
  const matrix = (candidate: string, consumers: ConsumerSide[]) =>
    buildMatrix({
      contractId: 'reservation-api',
      baseline: version(BASE, '1.2.0'),
      candidate: version(candidate, '2.0.0'),
      changes: diffOpenApi(BASE, candidate),
      consumers,
    });
  const statuses = (cells: ReturnType<typeof matrix>) =>
    cells.map((cell) => [cell.consumer, cell.contractVersion, cell.status]);

  it('marks a consumer incompatible only when a breaking change touches what it uses', () => {
    const cells = matrix(cancelRemoved, [
      consumer('bff', call('/reservations/{id}/cancel')),
      consumer('web', "get('/reservations')"),
    ]);
    assert.deepEqual(statuses(cells), [
      ['bff', '2.0.0', 'incompatible'],
      ['web', '2.0.0', 'passed'],
    ]);
    assert.match(cells[0]?.reasons[0] ?? '', /POST \/reservations\/\{id\}\/cancel was removed/);
  });

  it('keeps unknown apart from passed', () => {
    const cells = matrix(withoutCustomer, [
      consumer('private-tool', undefined),
      consumer('declared-only', 'export const nothing = 1;'),
      consumer('web', "get('/reservations')"),
    ]);
    assert.deepEqual(statuses(cells), [
      ['declared-only', '2.0.0', 'unknown'],
      ['private-tool', '2.0.0', 'unknown'],
      ['web', '2.0.0', 'incompatible'],
    ]);
    assert.match(cells[1]?.reasons[0] ?? '', /no permission to index it/);
  });

  it('passes every consumer, readable or not, when the change breaks nothing', () => {
    const additive = edit([
      '        status: { type: string, enum: [active, cancelled] }',
      '        status: { type: string, enum: [active, cancelled] }\n        clientId: { type: string }',
    ]);
    assert.deepEqual(
      statuses(
        matrix(additive, [consumer('private-tool', undefined), consumer('web', "get('/reservations')")]),
      ),
      [
        ['private-tool', '2.0.0', 'passed'],
        ['web', '2.0.0', 'passed'],
      ],
    );
  });

  it('tells when a changed consumer needs the provider released first', () => {
    const withRefund = edit([
      "        '204': { description: cancelled }",
      "        '204': { description: cancelled }\n  /reservations/{id}/refund:\n    post:\n      responses:\n        '202': { description: accepted }",
    ]);
    const cells = matrix(withRefund, [consumer('bff', call('/reservations/{id}/refund'), true)]);
    assert.deepEqual(statuses(cells), [
      ['bff', '2.0.0', 'passed'],
      ['bff', '1.2.0', 'incompatible'],
    ]);
    assert.match(cells[1]?.reasons[0] ?? '', /provider must be released first/);
    const table = matrixTable(cells);
    assert.deepEqual(table.rows, [['passed', 'incompatible']]);
  });
});
