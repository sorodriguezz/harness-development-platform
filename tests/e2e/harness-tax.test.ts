// Scalability seed (spec §22.3, NFR-08, SYS-002, SYS-019): the same localized work must cost
// the same inference tokens whether the workspace registers 1, 10 or 100 repositories.
// Today nothing loads repository context into a call, so this holds trivially; the test stays
// as a regression guard for every later MVP that adds context.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runBaseline } from '../../benchmarks/baseline/index.ts';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { makeWorkspace } from '../support/workspace.ts';

async function measure(repositoryCount: number) {
  const ws = await makeWorkspace(repositoryCount);
  const harness = await createHarness({ cwd: ws.root, env: ws.env });
  try {
    harness.grantRepositoryAccess('repo-001', 'write');
    const baseline = await runBaseline(harness, { persist: false });

    const { task } = await harness.createTask({
      objective: 'fix the validation bug',
      write: ['repo-001'],
      read: ['repo-001'],
    });
    const inference = await harness.infer({
      taskId: task.id,
      prompt: 'why does the interval check reject equal bounds',
      repositoryId: 'repo-001',
    });
    return {
      registered: harness.inspectWorkspace().repositories.length,
      baseline: baseline.scenarios.map((scenario) => [
        scenario.id,
        scenario.status,
        scenario.totalInputTokens,
        scenario.totalTokens,
        scenario.modelCalls,
      ]),
      baselineCharged: baseline.totals.chargedTokens,
      task: {
        tier: task.assessment.tier,
        scope: task.assessment.repositoryScopeTier,
        input: inference.usage.tokens.totalInputTokens,
        total: inference.usage.tokens.totalTokens,
      },
      modelCalls: harness.usage('task').reduce((sum, row) => sum + row.modelCalls, 0),
    };
  } finally {
    harness.close();
    ws.dispose();
  }
}

describe('harness tax: a localized task does not get more expensive as N grows', () => {
  it('uses identical inference tokens with 1, 10 and 100 registered repositories', async () => {
    const one = await measure(1);
    const ten = await measure(10);
    const hundred = await measure(100);

    assert.deepEqual([one.registered, ten.registered, hundred.registered], [1, 10, 100]);
    assert.ok(one.baseline.every(([, status]) => status === 'ok'));
    for (const many of [ten, hundred]) {
      assert.deepEqual(many.baseline, one.baseline);
      assert.equal(many.baselineCharged, one.baselineCharged);
      assert.deepEqual(many.task, one.task);
      assert.equal(many.modelCalls, one.modelCalls);
    }
    // The task stays local: one repository in scope, whatever else is registered.
    assert.deepEqual([hundred.task.tier, hundred.task.scope], [2, 1]);
  });
});
