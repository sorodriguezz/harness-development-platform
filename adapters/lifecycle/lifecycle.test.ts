import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { HdpError } from '../../core/contracts/index.ts';
import { EndOfLifeDateSource, FileLifecycleSource, mapEndOfLife } from './index.ts';

const scratch = mkdtempSync(join(tmpdir(), 'hdp-lifecycle-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let counter = 0;
const file = (content: string) => {
  counter += 1;
  const path = join(scratch, `lifecycle-${counter}.yaml`);
  writeFileSync(path, content);
  return path;
};

describe('lifecycle data kept with the workspace', () => {
  const DOCUMENT = [
    'apiVersion: hdp.io/v1',
    'kind: LifecycleData',
    'products:',
    '  runtime:node:',
    '    - { cycle: 20, activeSupportEnds: 2024-10-22, endOfLife: "2027-04-30" }',
    '    - { cycle: "22", endOfLife: false }',
    '',
  ].join('\n');

  it('answers for the products it lists, and only for those', async () => {
    const source = new FileLifecycleSource(file(DOCUMENT));
    // It is local: nothing about the workspace leaves the machine, and it is asked offline too.
    assert.deepEqual([source.id, source.public, source.local], ['lifecycle-file', false, true]);
    assert.deepEqual(await source.getLifecycle('runtime:node'), {
      product: 'runtime:node',
      cycles: [
        // A cycle written as a number is the same release line.
        { cycle: '20', activeSupportEnds: '2024-10-22', endOfLife: '2027-04-30' },
        { cycle: '22', endOfLife: false },
      ],
    });
    assert.equal(await source.getLifecycle('runtime:java'), undefined);
  });

  it('a workspace without the file knows nothing, which is not an error', async () => {
    assert.equal(
      await new FileLifecycleSource(join(scratch, 'absent.yaml')).getLifecycle('runtime:node'),
      undefined,
    );
  });

  it('is read again on every question, so an edit needs no restart', async () => {
    const path = file(DOCUMENT);
    const source = new FileLifecycleSource(path);
    assert.equal((await source.getLifecycle('runtime:node'))?.cycles.length, 2);
    writeFileSync(path, 'products:\n  runtime:node:\n    - { cycle: "24", endOfLife: "2028-04-30" }\n');
    assert.deepEqual(
      (await source.getLifecycle('runtime:node'))?.cycles.map((cycle) => cycle.cycle),
      ['24'],
    );
  });

  it('a document that is not what it should be is a problem, never an empty answer', async () => {
    const invalid = (content: string, issue: RegExp) =>
      assert.rejects(
        new FileLifecycleSource(file(content)).getLifecycle('runtime:node'),
        (error: unknown) =>
          error instanceof HdpError &&
          error.code === 'invalid-config' &&
          ((error.details?.issues ?? []) as string[]).some((item) => issue.test(item)),
      );
    await invalid('products:\n  runtime:node:\n    - { cycle: "20", endOfLife: soon }\n', /endOfLife/);
    await invalid(
      'products:\n  runtime:node:\n    - { cycle: "20", eol: "2027-04-30" }\n',
      /products\.runtime:node\.0/,
    );
    await invalid('kind: Recipe\nproducts: {}\n', /kind/);
    await invalid('products: []\n', /products/);
  });
});

describe('endoflife.date', () => {
  it('maps its answer: dates, booleans, and what `support: true` means', () => {
    assert.deepEqual(
      mapEndOfLife('runtime:node', [
        {
          cycle: '22',
          releaseDate: '2024-04-24',
          eol: '2027-04-30',
          support: '2025-10-21',
          latest: '22.11.0',
        },
        { cycle: 21, eol: true, support: false },
        { cycle: '24', eol: false, support: true },
        { eol: '2020-01-01' },
        null,
        'not an entry',
      ]),
      {
        product: 'runtime:node',
        cycles: [
          {
            cycle: '22',
            releasedAt: '2024-04-24',
            endOfLife: '2027-04-30',
            activeSupportEnds: '2025-10-21',
            latest: '22.11.0',
          },
          // `support: false`: active support has ended.
          { cycle: '21', endOfLife: true, activeSupportEnds: true },
          // `support: true`: still in active support.
          { cycle: '24', endOfLife: false, activeSupportEnds: false },
        ],
      },
    );
    // Anything that is not a list of cycles yields no cycle, so the answer is "unknown".
    assert.deepEqual(mapEndOfLife('x', { message: 'Product not found' }), { product: 'x', cycles: [] });
  });

  it('is asked only about products mapped in configuration, by the mapped name', async () => {
    const asked: string[] = [];
    const fake = (async (url: string | URL | Request) => {
      asked.push(String(url));
      return new Response(JSON.stringify([{ cycle: '22', eol: '2027-04-30' }]), { status: 200 });
    }) as typeof fetch;
    const source = new EndOfLifeDateSource({ products: { 'runtime:node': 'nodejs' }, fetch: fake });
    assert.deepEqual([source.id, source.public], ['endoflife.date', true]);

    assert.deepEqual(await source.getLifecycle('runtime:node'), {
      product: 'runtime:node',
      cycles: [{ cycle: '22', endOfLife: '2027-04-30' }],
    });
    assert.deepEqual(asked, ['https://endoflife.date/api/nodejs.json']);
    // A package name taken from a repository is never sent to it.
    assert.equal(await source.getLifecycle('npm:@acme/internal-billing'), undefined);
    assert.equal(asked.length, 1);
  });

  it('a product it does not have is unknown; an error is an error, not an answer', async () => {
    const answering = (status: number) =>
      new EndOfLifeDateSource({
        products: { 'runtime:node': 'nodejs' },
        baseUrl: 'https://mirror.example.test/api/',
        fetch: (async () => new Response('{}', { status })) as typeof fetch,
      });
    assert.equal(await answering(404).getLifecycle('runtime:node'), undefined);
    await assert.rejects(answering(503).getLifecycle('runtime:node'), /endoflife\.date answered 503/);
  });
});
