import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Experience, FailureCause } from '../../core/contracts/index.ts';
import { type AssemblyRow, diagnoseTrajectories, profileTokens, type UsageRow } from './index.ts';

let serial = 0;
const experience = (change: Partial<Experience> & { cause?: FailureCause } = {}): Experience => {
  serial += 1;
  const { cause, ...rest } = change;
  return {
    runId: `RUN-${String(serial).padStart(4, '0')}`,
    taskId: `TASK-${serial}`,
    repositories: ['app'],
    baselines: { app: 'abc' },
    objective: 'Add a function',
    category: 'code-generation',
    tier: 2,
    risk: 'low',
    specificationDigest: `sha256:${serial}`,
    skills: [{ id: 'lists', version: '1.0.0', digest: 'sha256:s' }],
    provider: 'native-governed',
    outcome: cause ? 'failed' : 'verified',
    attempts: 1,
    failedPolicies: cause ? ['unit'] : [],
    findings: [],
    tokens: 1000,
    modelCalls: 1,
    diagnosis: { cause: cause ?? 'none', basis: cause ? `ended as ${cause}` : 'verified' },
    ...rest,
  };
};

describe('diagnosis of trajectories', () => {
  it('groups failures by what they are attributed to, names the component and what to do', () => {
    const diagnosis = diagnoseTrajectories([
      experience(),
      experience(),
      experience({ cause: 'context', tokens: 3000 }),
      experience({ cause: 'context', tokens: 2000 }),
      experience({ cause: 'skill' }),
      experience({ cause: 'environment', failedPolicies: [] }),
      experience({ cause: 'unknown', tier: 4, tokens: 9000 }),
    ]);
    assert.deepEqual([diagnosis.runs, diagnosis.verified, diagnosis.tokens], [7, 2, 18000]);
    assert.equal(diagnosis.tokensPerSuccess, 9000);
    assert.deepEqual(
      diagnosis.byCause.map((row) => [row.cause, row.component, row.runs, row.share, row.tokens]),
      [
        ['context', 'context', 2, 0.4, 5000],
        ['environment', 'environment', 1, 0.2, 1000],
        ['skill', 'skills', 1, 0.2, 1000],
        ['unknown', 'unattributed', 1, 0.2, 9000],
      ],
    );
    // Not every failure is answered by rewriting a skill.
    const suggestion = (cause: string) =>
      diagnosis.byCause.find((row) => row.cause === cause)?.suggestion ?? '';
    assert.match(suggestion('skill'), /hdp skill optimize/);
    assert.match(suggestion('context'), /as an experiment/);
    assert.match(suggestion('environment'), /say nothing about the harness/);
    assert.match(suggestion('unknown'), /measure an ablation/);
    assert.deepEqual(
      diagnosis.recurringPolicies.map((row) => [row.policy, row.runs]),
      [['unit', 4]],
    );
    assert.deepEqual(
      diagnosis.byTier.map((row) => [row.tier, row.runs, row.verified]),
      [
        [2, 6, 2],
        [4, 1, 0],
      ],
    );
    assert.deepEqual(diagnosis.bySkill, [{ skill: 'lists', runs: 7, verified: 2 }]);
  });

  it('reports no cost per verified run when none was verified, and nothing for no runs', () => {
    const none = diagnoseTrajectories([experience({ cause: 'model' })]);
    assert.equal(none.tokensPerSuccess, null);
    assert.equal(none.byCause[0]?.component, 'routing');
    const empty = diagnoseTrajectories([]);
    assert.deepEqual([empty.runs, empty.successRate, empty.byCause.length], [0, 0, 0]);
    assert.deepEqual(empty.successInterval, [0, 1]);
  });
});

describe('token profile', () => {
  const row = (change: Partial<UsageRow>): UsageRow => ({
    taskId: 'TASK-1',
    agentId: 'agent:run',
    phase: 'resolution',
    repositoryId: null,
    provider: 'native-governed',
    model: 'native-governed-1',
    purpose: 'developer',
    status: 'settled',
    chargedTokens: 1000,
    inputTokens: 900,
    cachedInputTokens: 0,
    outputTokens: 100,
    modelCalls: 1,
    precision: 'reported',
    ...change,
  });
  const usage = [
    row({}),
    row({ phase: 'classification', chargedTokens: 200, inputTokens: 180, outputTokens: 20 }),
    row({
      taskId: 'TASK-2',
      phase: 'coordination',
      chargedTokens: 300,
      inputTokens: 250,
      outputTokens: 50,
      purpose: 'experiment',
    }),
    row({
      taskId: 'TASK-2',
      chargedTokens: 500,
      inputTokens: 0,
      outputTokens: 0,
      modelCalls: 1,
      precision: null,
      status: 'uncertain',
      purpose: 'experiment',
    }),
  ];
  const assemblies: AssemblyRow[] = [
    {
      taskId: 'TASK-1',
      estimatedTokens: 800,
      byKind: { policy: 100, skill: 200, 'source-code': 500 },
      skills: { lists: 200 },
    },
    {
      taskId: 'TASK-2',
      estimatedTokens: 400,
      byKind: { policy: 100, requirement: 100, skill: 200 },
      skills: { lists: 150, naming: 50 },
    },
  ];

  it('breaks the same tokens down by phase and by content, without adding the two', () => {
    const profile = profileTokens(usage, assemblies);
    assert.deepEqual(profile.totals, {
      tasks: 2,
      tokens: 2000,
      inputTokens: 1330,
      cachedInputTokens: 0,
      outputTokens: 170,
      modelCalls: 4,
    });
    // Each axis accounts for all the tokens it describes, once.
    assert.equal(
      profile.byPhase.reduce((sum, item) => sum + item.tokens, 0),
      2000,
    );
    assert.equal(
      profile.byPurpose.reduce((sum, item) => sum + item.tokens, 0),
      2000,
    );
    assert.equal(
      profile.content.byKind.reduce((sum, item) => sum + item.tokens, 0),
      1200,
    );
    assert.deepEqual(
      profile.byPhase.map((item) => [item.key, item.tokens, item.share]),
      [
        ['resolution', 1500, 0.75],
        ['coordination', 300, 0.15],
        ['classification', 200, 0.1],
      ],
    );
    assert.deepEqual(
      profile.byPurpose.map((item) => [item.key, item.tokens]),
      [
        ['developer', 1200],
        ['experiment', 800],
      ],
    );
    assert.deepEqual(profile.harnessTax, { phaseShare: 0.25, contentShare: 0.5 });
  });

  it('says how each token is known, and what each skill costs to load', () => {
    const profile = profileTokens(usage, assemblies);
    assert.deepEqual(profile.precision, { reported: 1500, estimated: 0, unavailable: 500 });
    assert.deepEqual(profile.content.bySkill, [
      { skill: 'lists', tokens: 350, loads: 2 },
      { skill: 'naming', tokens: 50, loads: 1 },
    ]);
    assert.deepEqual(
      profile.content.byKind.map((item) => [item.kind, item.tokens, item.harness]),
      [
        ['source-code', 500, false],
        ['skill', 400, true],
        ['policy', 200, true],
        ['requirement', 100, false],
      ],
    );
    assert.deepEqual(profileTokens([], []).harnessTax, { phaseShare: 0, contentShare: 0 });
  });
});
