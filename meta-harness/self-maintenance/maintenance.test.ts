import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type CheckObservation,
  flakyChecks,
  type MaintenanceFinding,
  redundantTexts,
  summarizeFindings,
} from './index.ts';

const seen = (
  verificationId: string,
  status: string,
  change: Partial<CheckObservation> = {},
): CheckObservation => ({
  repositoryId: 'app',
  checkId: 'unit',
  candidate: 'sha256:tree-1',
  status,
  verificationId,
  ...change,
});

describe('checks that cannot be relied on', () => {
  it('reports a check that gave different verdicts for the same content', () => {
    const flaky = flakyChecks([
      seen('VER-1', 'passed'),
      seen('VER-2', 'failed'),
      seen('VER-3', 'passed'),
      // Another check, always the same answer.
      seen('VER-1', 'passed', { checkId: 'lint' }),
      seen('VER-2', 'passed', { checkId: 'lint' }),
    ]);
    assert.deepEqual(flaky, [
      {
        repositoryId: 'app',
        checkId: 'unit',
        candidate: 'sha256:tree-1',
        statuses: ['failed', 'passed'],
        verifications: ['VER-1', 'VER-2', 'VER-3'],
      },
    ]);
  });

  it('does not report a verdict that changed because the content did, or because the environment failed', () => {
    assert.deepEqual(
      flakyChecks([
        seen('VER-1', 'failed'),
        seen('VER-2', 'passed', { candidate: 'sha256:tree-2' }),
        seen('VER-3', 'error'),
        seen('VER-4', 'not-applicable'),
        seen('VER-5', 'passed', { repositoryId: 'other' }),
      ]),
      [],
    );
  });
});

describe('what is said twice', () => {
  it('groups texts that are the same once spacing and case are ignored', () => {
    assert.deepEqual(
      redundantTexts([
        { id: 'lists', text: 'Return a new list.\nCompare numbers as numbers.' },
        { id: 'sorting', text: '  return a new list.   compare numbers as numbers.  ' },
        { id: 'naming', text: 'Names are short.' },
        { id: 'empty', text: '   ' },
        { id: 'blank', text: '' },
      ]),
      [['lists', 'sorting']],
    );
  });
});

describe('summary of findings', () => {
  it('counts by kind and adds up only what may be removed', () => {
    const finding = (
      kind: MaintenanceFinding['kind'],
      removable: boolean,
      bytes?: number,
    ): MaintenanceFinding => ({
      kind,
      subject: 'x',
      detail: 'd',
      action: 'a',
      removable,
      ...(bytes === undefined ? {} : { bytes }),
    });
    assert.deepEqual(
      summarizeFindings([
        finding('replay-workspace', true, 400),
        finding('replay-workspace', true, 600),
        finding('memory-expired', false, 9999),
        finding('verifier-flaky', false),
      ]),
      {
        findings: 4,
        byKind: { 'replay-workspace': 2, 'memory-expired': 1, 'verifier-flaky': 1 },
        removable: 2,
        removableBytes: 1000,
      },
    );
  });
});
