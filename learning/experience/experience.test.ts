import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AttemptRecord, EngineeringRun, StopReason } from '../../core/contracts/index.ts';
import {
  buildExperience,
  diagnose,
  NOT_ABOUT_SKILLS,
  scenarioKey,
  scenarioRepositories,
} from './collector.ts';
import { REDACTED, redactSecrets } from './index.ts';

const attempt = (overrides: Partial<AttemptRecord> = {}): AttemptRecord => ({
  attempt: 1,
  candidates: {},
  findingsFingerprint: 'sha256:0',
  blockingFindings: 0,
  appliedEdits: 1,
  rejectedEdits: [],
  ...overrides,
});

const run = (overrides: Partial<EngineeringRun> = {}): EngineeringRun =>
  ({
    id: 'RUN-0001',
    taskId: 'TASK-0001',
    workspaceId: 'shop',
    status: 'blocked',
    provider: 'native-governed',
    attempts: [],
    baselines: { orders: 'a'.repeat(40) },
    ...overrides,
  }) as EngineeringRun;

const stopped = (stopReason: StopReason, attempts: AttemptRecord[] = []) => run({ stopReason, attempts });

describe('diagnosis of a run', () => {
  it('attributes an ending to what stopped it, and says so when it cannot tell', () => {
    const verified = run({
      status: 'completed',
      stopReason: 'verified',
      attempts: [attempt({ verificationStatus: 'passed' })],
    });
    assert.deepEqual(diagnose(verified), { cause: 'none', basis: 'the candidate was verified' });
    assert.equal(diagnose(stopped('provider-error')).cause, 'environment');
    assert.equal(diagnose(stopped('preflight')).cause, 'environment');
    assert.equal(diagnose(stopped('verification-unavailable')).cause, 'verifier');
    assert.equal(diagnose(stopped('budget-exhausted')).cause, 'strategy');
    assert.equal(diagnose(stopped('invalid-plan')).cause, 'model');
    assert.equal(diagnose(stopped('cancelled')).cause, 'unknown');
    const outside = stopped('no-progress', [
      attempt({
        appliedEdits: 0,
        rejectedEdits: [{ repositoryId: 'orders', path: 'x', reason: 'protected' }],
      }),
    ]);
    assert.equal(diagnose(outside).cause, 'specification');
    // Tests that keep failing may be the skill, the context or the model: it is not decided here.
    const failing = stopped('repeated-failure', [
      attempt({ verificationStatus: 'failed' }),
      attempt({ attempt: 2, verificationStatus: 'failed' }),
    ]);
    assert.deepEqual(diagnose(failing), {
      cause: 'unknown',
      basis: 'verification failed after 2 attempt(s); a skill, the context or the model may be the cause',
    });
    assert.match(diagnose(run({ status: 'failed' })).basis, /ended failed without a verification/);
  });

  it('what is attributed to the environment, the verifier or the budget does not train a skill', () => {
    for (const reason of [
      'provider-error',
      'preflight',
      'verification-unavailable',
      'budget-exhausted',
    ] as const)
      assert.ok(NOT_ABOUT_SKILLS.includes(diagnose(stopped(reason)).cause), reason);
    assert.equal(NOT_ABOUT_SKILLS.includes('unknown'), false);
    assert.equal(NOT_ABOUT_SKILLS.includes('none'), false);
  });
});

describe('experience of a run', () => {
  const input = (overrides: Partial<Parameters<typeof buildExperience>[0]> = {}) => ({
    run: stopped('repeated-failure', [attempt({ verificationStatus: 'failed', model: 'model-a' })]),
    task: {
      objective: 'Reject overlapping reservations',
      category: 'bugfix' as const,
      tier: 2,
      risk: 'low' as const,
      repositories: ['orders', 'billing'],
    },
    specificationDigest: 'sha256:spec' as const,
    skills: [{ id: 'testing', version: '1.0.0', digest: 'sha256:s' as const }],
    failedPolicies: ['unit', 'unit', 'lint'],
    findings: Array.from({ length: 12 }, (_, index) => `unit: case ${index} failed`),
    tokens: 123_456,
    modelCalls: 3,
    ...overrides,
  });

  it('records the exact commits, the skills in context and how it ended', () => {
    const { experience, redactions } = buildExperience(input());
    assert.equal(redactions, 0);
    assert.deepEqual(experience.repositories, ['billing', 'orders']);
    assert.deepEqual(experience.baselines, { orders: 'a'.repeat(40) });
    assert.equal(experience.outcome, 'blocked');
    assert.equal(experience.stopReason, 'repeated-failure');
    assert.equal(experience.model, 'model-a');
    assert.deepEqual(experience.failedPolicies, ['lint', 'unit']);
    assert.equal(experience.findings.length, 8);
    assert.equal(experience.tokens, 123_456);
    assert.equal(experience.diagnosis.cause, 'unknown');
    assert.equal(scenarioKey(experience), 'billing+orders|sha256:spec');
    assert.deepEqual(scenarioRepositories(scenarioKey(experience)), ['billing', 'orders']);
  });

  it('removes credentials from what it keeps, and counts them', () => {
    const { experience, redactions } = buildExperience(
      input({
        task: { ...input().task, objective: 'Call the API with Bearer abcdefghijklmnopqrstuvwxyz0123' },
        findings: ['unit: expected password=hunter22 to be rejected', 'x'.repeat(900)],
      }),
    );
    assert.equal(redactions, 2);
    assert.equal(experience.objective, `Call the API with ${REDACTED}`);
    assert.equal(experience.findings[0], `unit: expected password=${REDACTED} to be rejected`);
    assert.equal(experience.findings[1]?.length, 300);
  });
});

describe('redaction', () => {
  it('replaces values that look like credentials', () => {
    for (const secret of [
      'sk-abcdefghijklmnopqrstuvwx',
      'ghp_abcdefghijklmnopqrstuvwxyz0123',
      'xoxb-1234567890-abcdef',
      'AKIAABCDEFGHIJKLMNOP',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----',
    ]) {
      const result = redactSecrets(`before ${secret} after`);
      assert.equal(result.found, 1, secret);
      assert.equal(result.text, `before ${REDACTED} after`);
    }
    assert.deepEqual(redactSecrets('"apiKey": "abcdef123456"'), {
      text: `"apiKey": "${REDACTED}"`,
      found: 1,
    });
  });

  it('leaves alone what is not one: references, counts and ordinary text', () => {
    for (const text of [
      'token: env://GITHUB_TOKEN',
      '{"tokens":123456,"modelCalls":3}',
      'maxTokens = 300000',
      'the password field is required',
      'sha256:897799584cc282abeee90d9e36495ffe783039bc001300cf70668cc203e7bbe7',
    ])
      assert.deepEqual(redactSecrets(text), { text, found: 0 }, text);
    // A number after a name that says it is a secret is still one.
    assert.equal(redactSecrets('password = 12345678').found, 1);
  });
});
