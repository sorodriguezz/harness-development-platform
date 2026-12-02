import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ProductLifecycle } from '../../core/contracts/index.ts';
import { cycleOf, daysUntilEndOfLife, evaluateLifecycle } from './tracker.ts';

const NOW = new Date('2026-12-01T12:00:00.000Z');
const NODE: ProductLifecycle = {
  product: 'runtime:node',
  cycles: [
    { cycle: '16', endOfLife: '2023-09-11' },
    { cycle: '20', activeSupportEnds: '2024-10-22', endOfLife: '2027-04-30' },
    { cycle: '22', activeSupportEnds: '2027-10-21', endOfLife: '2028-04-30' },
    { cycle: '23', endOfLife: true },
    { cycle: '24', endOfLife: false },
    { cycle: '25' },
  ],
};
const evaluate = (version: string, ...lifecycle: [(ProductLifecycle | undefined)?]) =>
  evaluateLifecycle({
    product: 'runtime:node',
    version,
    lifecycle: lifecycle.length > 0 ? lifecycle[0] : NODE,
    now: NOW,
    source: 'test',
  });

describe('lifecycle tracker', () => {
  it('finds the release line by the longest matching prefix of whole components', () => {
    const cycles = [{ cycle: '2' }, { cycle: '2.1' }, { cycle: '21' }];
    assert.equal(cycleOf('2.1.7', cycles)?.cycle, '2.1');
    assert.equal(cycleOf('2.0.0', cycles)?.cycle, '2');
    assert.equal(cycleOf('v21.3.0', cycles)?.cycle, '21');
    // "2" is not a prefix of "21": components are compared whole.
    assert.equal(cycleOf('21.0.0', [{ cycle: '2' }]), undefined);
    assert.equal(cycleOf('3.0.0', cycles), undefined);
  });

  it('tells supported, security-only and end of life apart, from dates', () => {
    assert.deepEqual(
      [evaluate('22.4.0').status, evaluate('20.11.1').status, evaluate('16.20.2').status],
      ['supported', 'security-only', 'end-of-life'],
    );
    assert.equal(evaluate('16.20.2').detail, 'runtime:node 16 reached end of life on 2023-09-11');
    assert.equal(evaluate('20.11.1').detail, 'runtime:node 20 receives security fixes only until 2027-04-30');
    assert.deepEqual([evaluate('22.4.0').cycle, evaluate('22.4.0').endOfLife], ['22', '2028-04-30']);
  });

  it('the day a line ends it has ended', () => {
    const at = (now: string) =>
      evaluateLifecycle({
        product: 'runtime:node',
        version: '20.0.0',
        lifecycle: NODE,
        now: new Date(now),
        source: 'test',
      }).status;
    assert.equal(at('2027-04-29T23:59:59.000Z'), 'security-only');
    assert.equal(at('2027-04-30T00:00:00.000Z'), 'end-of-life');
  });

  it('accepts a source that only says whether a line ended, without a date', () => {
    assert.equal(evaluate('23.1.0').status, 'end-of-life');
    assert.equal(evaluate('23.1.0').detail, 'runtime:node 23 is past end of life');
    assert.equal(evaluate('24.0.0').status, 'supported');
  });

  it('what the source does not know is unknown, never supported', () => {
    // No data for the product, no line for the version, and a line without an end date.
    assert.equal(evaluate('22.0.0', undefined).status, 'unknown');
    assert.match(evaluate('22.0.0', undefined).detail, /test has no lifecycle data for runtime:node/);
    assert.equal(evaluate('18.0.0').status, 'unknown');
    assert.match(evaluate('18.0.0').detail, /belongs to no release line/);
    assert.equal(evaluate('25.0.0').status, 'unknown');
    assert.match(evaluate('25.0.0').detail, /gives no end-of-life date/);
    // A date that is not a date decides nothing.
    const broken = { product: 'runtime:node', cycles: [{ cycle: '30', endOfLife: 'someday' }] };
    assert.equal(evaluate('30.0.0', broken).status, 'unknown');
  });

  it('counts the days left, negative once it ended', () => {
    assert.equal(daysUntilEndOfLife(evaluate('22.4.0'), NOW), 515);
    assert.ok((daysUntilEndOfLife(evaluate('16.20.2'), NOW) ?? 0) < 0);
    assert.equal(daysUntilEndOfLife(evaluate('24.0.0'), NOW), undefined);
  });
});
