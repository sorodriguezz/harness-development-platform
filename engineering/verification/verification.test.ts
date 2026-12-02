import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type AcceptanceCriterion,
  HdpError,
  maskNonCode,
  type PolicyResult,
} from '../../core/contracts/index.ts';
import { evaluateCriteria, overallStatus } from './engine.ts';
import { applyMutant, findMutants } from './mutation.ts';
import { parseProfile } from './profile.ts';

const result = (
  policyId: string,
  status: PolicyResult['status'],
  extra: Partial<PolicyResult> = {},
): PolicyResult => ({
  policyId,
  policyVersion: '1',
  gate: 'G1',
  status,
  mandatory: true,
  provides: [],
  findings: [],
  evidenceRefs: [],
  durationMs: 0,
  ...extra,
});
const criterion = (id: string, capabilities: string[], mandatory = true): AcceptanceCriterion => ({
  id,
  behavior: id,
  verificationCapabilities: capabilities,
  mandatory,
});

describe('boundary mutation', () => {
  it('finds comparison operators and swaps strictness', () => {
    const source = 'if (a < b && c >= d) return x > y || z <= w;';
    const mutants = findMutants('f.ts', source);
    assert.deepEqual(
      mutants.map((m) => [m.original, m.replacement]),
      [
        ['<', '<='],
        ['>=', '>'],
        ['>', '>='],
        ['<=', '<'],
      ],
    );
    assert.equal(
      applyMutant(source, mutants[0] as (typeof mutants)[0]),
      'if (a <= b && c >= d) return x > y || z <= w;',
    );
    assert.equal(
      applyMutant(source, mutants[3] as (typeof mutants)[0]),
      'if (a < b && c >= d) return x > y || z < w;',
    );
  });

  it('ignores comments, strings, generics, arrows and shifts', () => {
    const source = [
      '// a < b in a comment',
      '/* block: x > y */',
      'const text = "a < b"; const other = \'c > d\'; const tpl = `e <= f`;',
      'const list: Array<string> = []; const map = new Map<string, number>();',
      'const fn = (n: number) => n << 2;',
      'const real = n < limit;',
    ].join('\n');
    const mutants = findMutants('f.ts', source);
    assert.deepEqual(
      mutants.map((m) => [m.line, m.original]),
      [[6, '<']],
    );
  });

  it('masking keeps every offset and line break', () => {
    const source = 'a // x < y\n"s" < b';
    const masked = maskNonCode(source);
    assert.equal(masked.length, source.length);
    assert.equal(masked.split('\n').length, 2);
    assert.equal(masked.indexOf('<'), source.lastIndexOf('<'));
  });
});

describe('criteria and overall status', () => {
  it('a criterion is verified only when a passing check provides every capability it asks for', () => {
    const results = [
      result('unit', 'passed', { provides: ['unit', 'boundary'] }),
      result('mutation', 'failed', { provides: ['mutation'] }),
    ];
    const criteria = evaluateCriteria(
      [criterion('AC-1', ['unit']), criterion('AC-2', ['boundary', 'mutation']), criterion('AC-3', ['e2e'])],
      results,
    );
    assert.deepEqual(
      criteria.map((c) => [c.id, c.status, c.missing]),
      [
        ['AC-1', 'verified', []],
        ['AC-2', 'failed', ['mutation']],
        ['AC-3', 'unverifiable', ['e2e']],
      ],
    );
  });

  it('a capability that passes in one repository and fails or errors in another is not satisfied', () => {
    const passesInCore = result('unit', 'passed', { provides: ['unit'], repositoryId: 'core' });
    const failsInBff = result('unit', 'failed', { provides: ['unit'], repositoryId: 'bff' });
    const errorsInBff = result('unit', 'error', { provides: ['unit'], repositoryId: 'bff' });
    assert.deepEqual(
      evaluateCriteria([criterion('AC', ['unit'])], [passesInCore, failsInBff])[0]?.status,
      'failed',
    );
    assert.deepEqual(
      evaluateCriteria([criterion('AC', ['unit'])], [passesInCore, errorsInBff])[0]?.status,
      'unverifiable',
    );
    assert.deepEqual(evaluateCriteria([criterion('AC', ['unit'])], [passesInCore])[0]?.status, 'verified');
  });

  it('a not-applicable or errored check gives no evidence', () => {
    const results = [
      result('mutation', 'not-applicable', { provides: ['mutation'] }),
      result('unit', 'error', { provides: ['unit'] }),
    ];
    assert.deepEqual(
      evaluateCriteria([criterion('AC', ['mutation']), criterion('AC2', ['unit'])], results).map(
        (c) => c.status,
      ),
      ['unverifiable', 'unverifiable'],
    );
  });

  it('failed beats error, and error or skipped is never passed (K-05)', () => {
    assert.equal(overallStatus([result('a', 'passed'), result('b', 'not-applicable')]), 'passed');
    assert.equal(overallStatus([result('a', 'passed'), result('b', 'error')]), 'error');
    assert.equal(overallStatus([result('a', 'passed'), result('b', 'skipped')]), 'error');
    assert.equal(overallStatus([result('a', 'error'), result('b', 'failed')]), 'failed');
  });

  it('a non-mandatory check never blocks', () => {
    assert.equal(
      overallStatus([result('a', 'passed'), result('warn', 'failed', { mandatory: false })]),
      'passed',
    );
  });
});

describe('quality profile', () => {
  const check = { id: 'unit', command: 'node --test' };

  it('fills defaults: blocking, required from low, G1', () => {
    const [parsed] = parseProfile({ checks: [check] }).checks;
    assert.deepEqual(
      [parsed?.kind, parsed?.severity, parsed?.requiredFrom, parsed?.gate],
      ['command', 'blocking', 'low', 'G1'],
    );
  });

  it('rejects duplicate ids, an empty profile and a ratchet pattern without a capture group', () => {
    const invalid = (raw: unknown, expected: RegExp) =>
      assert.throws(
        () => parseProfile(raw),
        (error: unknown) =>
          error instanceof HdpError && expected.test((error.details.issues as string[]).join('\n')),
      );
    invalid({ checks: [check, check] }, /duplicate check id "unit"/);
    invalid({ checks: [] }, /checks/);
    invalid({ checks: [{ ...check, ratchet: { pattern: '\\d+ problems' } }] }, /capture group/);
    invalid({ checks: [{ ...check, ratchet: { pattern: '(' } }] }, /invalid ratchet pattern/);
    invalid({ checks: [{ id: 'm', kind: 'mutation', targets: [], testCommand: 'x' }] }, /targets/);
  });
});
