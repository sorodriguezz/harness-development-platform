// Staged classification through the use-case layer (spec §13.3): rules first, a model only
// under material uncertainty, and never outside the ledger.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { makeWorkspace } from '../support/workspace.ts';

async function setup(reply: string, modelAssist = true) {
  const ws = await makeWorkspace(1);
  writeFileSync(
    join(ws.root, 'harness.yaml'),
    `tasks:\n  classification:\n    modelAssist: ${modelAssist}\n`,
  );
  const provider = new NativeGovernedProvider({ respond: reply });
  const harness = await createHarness({ cwd: ws.root, env: ws.env, providers: [provider] });
  harness.grantRepositoryAccess('repo-001', 'write');
  return {
    harness,
    provider,
    dispose: () => {
      harness.close();
      ws.dispose();
    },
  };
}

const UNCLEAR = 'zzz qqq the thing';

describe('model-assisted classification', () => {
  it('pays for the classification call from a provisional budget that exists before the call', async () => {
    const context = await setup('{"category": "refactoring", "tier": 3, "risk": "low"}');
    try {
      const { task, budget } = await context.harness.createTask({ objective: UNCLEAR, write: ['repo-001'] });
      assert.equal(context.provider.calls, 1);
      assert.deepEqual(
        [task.assessment.category, task.assessment.tier, task.assessment.classificationSource],
        ['refactoring', 3, 'lightweight-model'],
      );
      // Final budget is the T3 allocation, and the classification cost is already charged to it.
      assert.deepEqual([budget.maxTokens, budget.ceilingTokens, budget.maxModelCalls], [50_000, 180_000, 15]);
      assert.ok(budget.consumedTokens > 0);
      assert.equal(budget.finalizationReservePercent, 15);
      const [phase] = context.harness.usage('phase', task.id);
      assert.deepEqual(
        [phase?.key, phase?.confirmedTokens, phase?.modelCalls],
        ['classification', budget.consumedTokens, 1],
      );

      const types = context.harness.audit({ taskId: task.id }).map((event) => event.type);
      assert.ok(
        types.indexOf('budget.allocated') < types.indexOf('inference.started'),
        'the budget must precede the inference',
      );
      assert.ok(types.indexOf('budget.reserved') < types.indexOf('inference.started'));
      assert.ok(types.includes('budget.resized'));
      const allocated = context.harness.audit({ taskId: task.id, types: ['budget.allocated'] })[0];
      assert.equal(allocated?.payload.maxTokens, 3_000, 'the provisional limit applies while classifying');
    } finally {
      context.dispose();
    }
  });

  it('does not ask the model when the rules are confident enough, nor for a deterministic task', async () => {
    const context = await setup('{"category": "architecture", "tier": 5, "risk": "low"}');
    try {
      const confident = await context.harness.createTask({
        objective: 'fix the validation bug',
        write: ['repo-001'],
      });
      const deterministic = await context.harness.createTask({
        objective: UNCLEAR,
        deterministic: true,
        write: ['repo-001'],
      });
      assert.equal(context.provider.calls, 0);
      assert.deepEqual(
        [confident.task.assessment.category, confident.task.assessment.classificationSource],
        ['bugfix', 'rule'],
      );
      assert.deepEqual([deterministic.task.assessment.tier, deterministic.budget.maxTokens], [0, 0]);
    } finally {
      context.dispose();
    }
  });

  it('never lowers the risk the rules established', async () => {
    const context = await setup('{"category": "micro-edit", "tier": 1, "risk": "low"}');
    try {
      // Unknown intent (low confidence) but touching production credentials: high risk by rule.
      const { task } = await context.harness.createTask({
        objective: 'zzz the production credentials',
        write: ['repo-001'],
      });
      assert.equal(context.provider.calls, 1);
      assert.deepEqual([task.assessment.tier, task.assessment.risk, task.contract.risk], [1, 'high', 'high']);
      assert.equal(task.contract.approvalRequired, true);
    } finally {
      context.dispose();
    }
  });

  it('keeps the rule-based assessment when the model answer is unusable, and still charges the call', async () => {
    const context = await setup('I think it is probably a feature.');
    try {
      const { task, budget, notes } = await context.harness.createTask({ objective: UNCLEAR });
      assert.equal(task.assessment.classificationSource, 'rule');
      assert.match(notes.join(' '), /no usable answer/);
      assert.ok(budget.consumedTokens > 0);
      assert.equal(budget.maxTokens, 50_000);
    } finally {
      context.dispose();
    }
  });

  it('is off by default: creating a task costs zero inferences', async () => {
    const context = await setup('{"category": "refactoring", "tier": 3, "risk": "low"}', false);
    try {
      const { budget } = await context.harness.createTask({ objective: UNCLEAR });
      assert.equal(context.provider.calls, 0);
      assert.deepEqual([budget.consumedTokens, budget.modelCalls], [0, 0]);
    } finally {
      context.dispose();
    }
  });
});
