import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  AttemptRecord,
  EngineeringTaskAssessment,
  PolicyResult,
  TaskContract,
  VerificationReport,
} from '../../core/contracts/index.ts';
import { parseReply, rejectionOf } from './edits.ts';
import { parsePlan, selectStrategy } from './strategy.ts';
import { decide, failureSignature, findingsFingerprint } from './termination.ts';

const attempt = (
  n: number,
  candidate: string,
  fingerprint: string,
  extra: Partial<AttemptRecord> = {},
): AttemptRecord => ({
  attempt: n,
  candidates: { core: candidate },
  findingsFingerprint: fingerprint,
  blockingFindings: 1,
  appliedEdits: 1,
  rejectedEdits: [],
  ...extra,
});
const report = (status: VerificationReport['status'], results: PolicyResult[] = []): VerificationReport => ({
  id: 'VER-1',
  taskId: 'T',
  workspaceId: 'ws',
  status,
  risk: 'low',
  specificationVersion: 1,
  policyVersion: 'p',
  candidates: {},
  results,
  criteria: [],
  startedAt: '',
  finishedAt: '',
});
const limits = { maxRepairs: 2, maxRepeatedFailures: 1, escalationAvailable: false };
const check = (policyId: string, status: PolicyResult['status'], actual?: string): PolicyResult => ({
  policyId,
  policyVersion: '1',
  gate: 'G1',
  status,
  mandatory: true,
  provides: [],
  evidenceRefs: [],
  durationMs: 0,
  findings: [
    {
      id: 'F',
      policyId,
      severity: 'blocking',
      message: 'command exited with code 1',
      acceptanceIds: [],
      evidenceRefs: [],
      ...(actual ? { actual } : {}),
    },
  ],
});

describe('termination controller', () => {
  it('stops as soon as the candidate is verified: no further reflection', () => {
    assert.deepEqual(decide([attempt(1, 'a', 'f')], report('passed'), limits), {
      action: 'stop',
      reason: 'verified',
    });
  });

  it('a verifier that could not run blocks the run instead of asking for another patch', () => {
    const decision = decide(
      [attempt(1, 'a', 'f')],
      report('error', [check('architecture', 'error')]),
      limits,
    );
    assert.deepEqual(
      [decision.action, decision.action === 'block' && decision.reason],
      ['block', 'verification-unavailable'],
    );
  });

  it('repairs while each attempt is a new candidate with a new failure', () => {
    assert.deepEqual(decide([attempt(1, 'a', 'f1'), attempt(2, 'b', 'f2')], report('failed'), limits), {
      action: 'repair',
    });
  });

  it('stops on the same failure repeating, on no change, on oscillation and at the repair limit', () => {
    const reason = (history: AttemptRecord[], custom = limits) => {
      const decision = decide(history, report('failed'), custom);
      return decision.action === 'block' ? decision.reason : decision.action;
    };
    assert.equal(reason([attempt(1, 'a', 'same'), attempt(2, 'b', 'same')]), 'repeated-failure');
    assert.equal(reason([attempt(1, 'a', 'f1'), attempt(2, 'a', 'f2')]), 'no-progress');
    assert.equal(reason([attempt(1, 'a', 'f1', { appliedEdits: 0 })]), 'no-progress');
    assert.equal(
      reason([attempt(1, 'a', 'f1'), attempt(2, 'b', 'f2'), attempt(3, 'a', 'f3')]),
      'oscillation',
    );
    assert.equal(
      reason([attempt(1, 'a', 'f1'), attempt(2, 'b', 'f2'), attempt(3, 'c', 'f3')]),
      'repair-limit',
    );
    assert.equal(reason([attempt(1, 'a', 'f1')], { ...limits, maxRepairs: 0 }), 'repair-limit');
  });

  it('escalates instead of blocking only when escalation was pre-authorized', () => {
    const history = [attempt(1, 'a', 'same'), attempt(2, 'b', 'same')];
    assert.equal(
      decide(history, report('failed'), { ...limits, escalationAvailable: true }).action,
      'escalate',
    );
    assert.equal(decide(history, report('failed'), limits).action, 'block');
  });

  it('fingerprints what failed, not what varies between runs', () => {
    const output = (ms: string, dir: string) =>
      `▶ suite\n  ✖ AC-002 allows adjacent intervals (${ms}ms)\n  ✔ other (1ms)\nℹ fail 1\n at ${dir}/x.ts:12`;
    const a = findingsFingerprint([check('unit', 'failed', output('3.2', '/tmp/a1'))]);
    const b = findingsFingerprint([check('unit', 'failed', output('9.71', '/tmp/b2'))]);
    const c = findingsFingerprint([
      check('unit', 'failed', `${output('1', '/tmp/c')}\n  ✖ store keeps reservations (2ms)`),
    ]);
    assert.equal(a.fingerprint, b.fingerprint);
    assert.notEqual(a.fingerprint, c.fingerprint);
    assert.equal(failureSignature('all good\n142 passed'), '');
    assert.equal(findingsFingerprint([check('unit', 'passed')]).count, 0);
  });
});

describe('strategy selection', () => {
  const assessment = (tier: number, scope = 1) =>
    ({ tier, repositoryScopeTier: scope }) as EngineeringTaskAssessment;
  const contract = (approvalRequired = false) =>
    ({
      id: 'T',
      approvalRequired,
      scope: { write: ['core'], read: [], verify: [], allowedPaths: {} },
      acceptance: [{ id: 'AC-1' }],
    }) as unknown as TaskContract;
  const config = { maxRepairs: 2, planFromTier: 3 as const };

  it('uses the simplest sufficient strategy and says why', () => {
    assert.deepEqual(
      [
        selectStrategy(assessment(0), contract(), config).mode,
        selectStrategy(assessment(0), contract(), config).maxRepairs,
      ],
      ['deterministic', 0],
    );
    assert.equal(selectStrategy(assessment(1), contract(), config).mode, 'direct');
    assert.equal(selectStrategy(assessment(2), contract(), config).mode, 'direct');
    assert.equal(selectStrategy(assessment(3), contract(), config).mode, 'planned');
    assert.equal(selectStrategy(assessment(2, 3), contract(), config).mode, 'planned');
    assert.match(
      selectStrategy(assessment(2), contract(), config).reason,
      /implemented directly, without a plan/,
    );
    assert.equal(selectStrategy(assessment(2), contract(true), config).approval, 'final');
  });

  it('accepts a plan only inside the task contract', () => {
    const plan = (steps: unknown[]) =>
      parsePlan(`Here is the plan:\n${JSON.stringify({ steps })}`, contract(), 1);
    const valid = plan([
      { id: 'b', objective: 'use it', dependencies: ['a'], repositories: ['core'], acceptanceIds: ['AC-1'] },
      { id: 'a', objective: 'add it', repositories: ['core'] },
    ]);
    assert.ok('plan' in valid);
    assert.deepEqual(
      'plan' in valid && valid.plan.steps.map((step) => step.id),
      ['a', 'b'],
      'ordered by dependency',
    );
    const problems = (steps: unknown[]) => {
      const result = plan(steps);
      return 'problems' in result ? result.problems.join('|') : '';
    };
    assert.match(
      problems([{ id: 'a', objective: 'x', repositories: ['frontend'] }]),
      /outside the write scope/,
    );
    assert.match(problems([{ id: 'a', objective: 'x', acceptanceIds: ['AC-9'] }]), /does not have/);
    assert.match(problems([{ id: 'a', objective: 'x', dependencies: ['z'] }]), /unknown step "z"/);
    assert.match(
      problems([
        { id: 'a', objective: 'x', dependencies: ['b'] },
        { id: 'b', objective: 'y', dependencies: ['a'] },
      ]),
      /cycle/,
    );
    assert.match(
      problems([
        { id: 'a', objective: 'x' },
        { id: 'a', objective: 'y' },
      ]),
      /duplicate step id/,
    );
    assert.ok('problems' in parsePlan('I would rather not plan.', contract(), 1));
  });
});

describe('agent edits', () => {
  const policy = {
    writable: ['core'],
    allowedPaths: { core: ['src/**'] },
    protectedPaths: { core: ['tests/acceptance/**'] },
    authorize: () => ({ allowed: true, reason: '' }),
  };

  it('reads file blocks, deletions and the summary', () => {
    const reply = parseReply(
      '=== FILE core/src/a.ts ===\nexport const a = 1;\n=== END FILE ===\ntext\n=== DELETE core/src/old.ts ===\n=== FILE elsewhere/x.ts ===\nx\n=== END FILE ===\nSUMMARY: did it',
      ['core', 'bff'],
    );
    assert.deepEqual(reply.edits, [
      { repositoryId: 'core', path: 'src/a.ts', content: 'export const a = 1;\n' },
      { repositoryId: 'core', path: 'src/old.ts', content: null },
    ]);
    assert.deepEqual([reply.summary, reply.malformed], ['did it', ['FILE elsewhere/x.ts']]);
    // With one repository in play its name may be omitted.
    assert.deepEqual(
      parseReply('=== FILE src/a.ts ===\nx\n=== END FILE ===', ['core']).edits[0]?.repositoryId,
      'core',
    );
  });

  it('rejects every way of leaving the scope', () => {
    const reason = (repositoryId: string, path: string) =>
      rejectionOf({ repositoryId, path, content: '' }, policy);
    assert.equal(reason('core', 'src/a.ts'), undefined);
    assert.match(reason('bff', 'src/a.ts') ?? '', /not in the write scope/);
    assert.match(reason('core', '../outside.ts') ?? '', /leaves the repository/);
    assert.match(reason('core', 'src/../../outside.ts') ?? '', /leaves the repository/);
    assert.match(reason('core', '/etc/passwd') ?? '', /leaves the repository/);
    assert.match(reason('core', '.git/hooks/pre-commit') ?? '', /version control metadata/);
    assert.match(reason('core', '.harness/quality.yaml') ?? '', /only changes with user approval/);
    assert.match(reason('core', 'tests/acceptance/x.spec.ts') ?? '', /protected acceptance file/);
    assert.match(reason('core', 'scripts/build.ts') ?? '', /outside the allowed paths/);
    assert.match(
      rejectionOf(
        { repositoryId: 'core', path: 'src/a.ts', content: '' },
        { ...policy, authorize: () => ({ allowed: false, reason: 'no grant' }) },
      ) ?? '',
      /no grant/,
    );
  });
});
