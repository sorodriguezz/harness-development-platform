// Definition of Done of MVP 12 (spec §23.2): a candidate of the harness is compared with the
// configuration in use on tasks that were not used to tune it; uncertainty and resources are
// shown; regressions of security, quality or accounting reject it whatever it saves; nothing
// is installed without an evaluation and a person; rollback is proven. The existence of the
// meta-harness authorizes no self-update.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { type ExperimentResult, HdpError, type ProviderRequest } from '../../core/contracts/index.ts';
import {
  BETTER_BODY,
  CHEATING_BODY,
  type Kind,
  type LearningWorkspace,
  makeLearningWorkspace,
  specificationOf,
} from '../support/learning-workspace.ts';
import { DEFAULT_ISOLATION } from '../support/workspace.ts';

const isError = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof HdpError &&
  error.code === code &&
  (!message ||
    message.test(`${error.message} ${((error.details.issues as string[] | undefined) ?? []).join(' ')}`));

const functions = (kind: Kind) =>
  ({ byAge: kind, byPrice: kind, byRank: kind, bySize: kind }) as Record<string, Kind>;

/** Verified work the workspace allows learning from: what experiments are measured on. */
async function seed(ws: LearningWorkspace, names: string[] = Object.keys(functions('easy'))) {
  ws.harness.learning.allow('rules');
  for (const name of names) assert.equal((await ws.attempt('rules', name)).run.status, 'completed');
  ws.harness.learning.collect();
}

const outcomesOf = (result: ExperimentResult, variant: 'baseline' | 'candidate') =>
  result.outcomes.filter((item) => item.variant === variant).map((item) => item.outcome);

/** Skills loaded for a task. */
const activeSkills = (ws: LearningWorkspace, taskId: string) =>
  (ws.harness.assurance.skills(taskId) as { task: { active: string[] } }).task.active;

const eventsOf = (ws: LearningWorkspace, ...types: string[]) =>
  ws.harness.audit({ types: types as never }).map((event) => event.type);

describe('MVP 12 — a candidate is compared with the configuration in use on scenarios kept apart', () => {
  let ws: LearningWorkspace;
  let experimentId: string;
  let before_: { harness: string; head: string };

  before(async () => {
    ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    await seed(ws);
    before_ = { harness: ws.read('harness.yaml'), head: await ws.head('rules') };
  });
  after(() => ws.dispose());

  it('fixes at registration which scenarios tune and which decide', async () => {
    const experiment = await ws.harness.meta.ablate('no-skills');
    experimentId = experiment.id;
    const { development, holdout } = experiment.dataset;
    assert.equal(development.length, 2);
    assert.equal(holdout.length, 2);
    assert.deepEqual(
      development.filter((key) => holdout.includes(key)),
      [],
    );
    assert.equal(experiment.status, 'registered');
    assert.deepEqual(experiment.patch, { skills: { maxActive: 0 } });
    // The split comes from the scenarios and a seed, not from the order of registration.
    const again = await ws.harness.meta.register({
      kind: 'Experiment',
      hypothesis: 'Two skills at most are enough for these tasks.',
      component: 'skills',
      candidate: { config: { skills: { maxActive: 2 } } },
    });
    assert.deepEqual(again.dataset, experiment.dataset);
    assert.equal(ws.harness.meta.budget().consumedTokens, 0);
  });

  it('refuses to install what was not measured, or was measured only on what tuned it', async () => {
    await assert.rejects(
      ws.harness.meta.promote(experimentId),
      isError('governance-rejected', /is registered: only a candidate measured on the scenarios kept apart/),
    );
    const { experiment, result } = await ws.harness.meta.run(experimentId, { split: 'development' });
    assert.equal(result.split, 'development');
    assert.deepEqual([...result.scenarios].sort(), [...experiment.dataset.development].sort());
    // A development result informs; it is not what a promotion stands on.
    assert.equal(experiment.status, 'registered');
    assert.equal(experiment.resultId, undefined);
    await assert.rejects(ws.harness.meta.promote(experimentId), isError('governance-rejected'));
    assert.deepEqual(ws.harness.meta.simplifications(), []);
  });

  it('measures both configurations on the held-out scenarios and reports uncertainty and resources', async () => {
    const learningBefore = ws.harness.learning.budget().consumedTokens;
    const spentBefore = ws.harness.meta.budget().consumedTokens;
    const { experiment, result, recommendation } = await ws.harness.meta.run(experimentId);

    assert.equal(result.split, 'holdout');
    assert.deepEqual([...result.scenarios].sort(), [...experiment.dataset.holdout].sort());
    assert.deepEqual(result.notRun, []);
    assert.equal(result.decision, 'eligible');
    assert.equal(experiment.status, 'evaluated');
    assert.equal(experiment.resultId, result.id);
    assert.match(recommendation ?? '', new RegExp(`hdp experiment promote ${experimentId}`));

    // Every scenario was run with each configuration, as a task of its own with its verdict.
    for (const variant of ['baseline', 'candidate'] as const) {
      const outcomes = outcomesOf(result, variant);
      assert.deepEqual(outcomes.map((item) => item.scenario).sort(), [...result.scenarios].sort());
      for (const outcome of outcomes) {
        assert.equal(outcome.status, 'verified');
        assert.ok(outcome.taskId && outcome.runId);
        assert.equal(outcome.blockedEdits, 0);
        assert.deepEqual(outcome.accountingIssues, []);
        assert.ok(outcome.tokens > 0 && outcome.modelCalls > 0);
      }
    }

    // Uncertainty: an interval for the success rate of each arm and for the paired saving.
    const { baseline, candidate, tokenDelta, regressions } = result.comparison;
    assert.deepEqual(regressions, []);
    assert.equal(baseline.verified, 2);
    assert.equal(candidate.verified, 2);
    for (const arm of [baseline, candidate]) {
      const [low, high] = arm.successInterval;
      assert.ok(low > 0 && low < 1 && high === 1, `interval ${low}–${high}`);
    }
    assert.ok(tokenDelta);
    assert.equal(tokenDelta.pairs, 2);
    assert.ok(tokenDelta.mean < 0);
    assert.ok(tokenDelta.interval[0] <= tokenDelta.mean && tokenDelta.mean <= tokenDelta.interval[1]);
    // Resources: what each arm cost, and the saving is what the decision names.
    assert.ok(candidate.tokens < baseline.tokens);
    assert.equal(result.tokens, baseline.tokens + candidate.tokens);
    assert.match(result.reasons.join(' '), /fewer tokens .*95% interval/);

    // The experiment paid for itself from its own budget, not from the one skills learn with.
    assert.equal(ws.harness.meta.budget().consumedTokens - spentBefore, result.tokens);
    assert.equal(ws.harness.learning.budget().consumedTokens, learningBefore);
    assert.deepEqual(eventsOf(ws, 'experiment.evaluated'), ['experiment.evaluated', 'experiment.evaluated']);
  });

  it('measures in copies: nothing is installed and no repository is touched', async () => {
    assert.equal(ws.read('harness.yaml'), before_.harness);
    assert.equal(await ws.head('rules'), before_.head);
    assert.equal(await ws.status('rules'), '');
    assert.deepEqual(eventsOf(ws, 'harness.promoted'), []);
    // What was replayed for the experiment is not learned from: the scenarios stay the same.
    const scenarios = ws.harness.meta.show(experimentId);
    ws.harness.learning.collect();
    const fresh = await ws.harness.meta.ablate('no-repository-map');
    assert.deepEqual(fresh.dataset, scenarios.experiment.dataset);
  });

  it('shows an ablation that costs nothing in quality as a simplification a person may install', () => {
    const [simplification, ...others] = ws.harness.meta.simplifications();
    assert.deepEqual(others, []);
    assert.equal(simplification?.experiment, experimentId);
    assert.equal(simplification?.ablation, 'no-skills');
    assert.equal(simplification?.action, `hdp experiment promote ${experimentId}`);
    assert.deepEqual(ws.harness.meta.show(experimentId).stale, []);
  });

  it('refuses a candidate that is not an experiment at all', async () => {
    // The settings that judge experiments are not something an experiment may change.
    await assert.rejects(
      ws.harness.meta.register({
        kind: 'Experiment',
        hypothesis: 'A lower bar gets more candidates promoted.',
        component: 'workflow',
        candidate: { config: { metaHarness: { experiments: { minTokenSaving: 0 } } } },
      }),
      isError('governance-rejected', /metaHarness/),
    );
    await assert.rejects(
      ws.harness.meta.register({
        kind: 'Experiment',
        hypothesis: 'A shorter validation set is quicker.',
        component: 'skills',
        candidate: { config: { skills: { optimization: { dataset: { validationRatio: 0.9 } } } } },
      }),
      isError('governance-rejected', /skills\.optimization/),
    );
    await assert.rejects(
      ws.harness.meta.register({
        kind: 'Experiment',
        hypothesis: 'Three skills at most, as now.',
        component: 'skills',
        candidate: { config: { skills: { maxActive: 3 } } },
      }),
      isError('conflict', /already in use.*skills\.maxActive: no effect/),
    );
    await assert.rejects(
      ws.harness.meta.register({
        kind: 'Experiment',
        hypothesis: 'A negative number of skills.',
        component: 'skills',
        candidate: { config: { skills: { maxActive: -3 } } },
      }),
      isError('invalid-config'),
    );
    await assert.rejects(ws.harness.meta.ablate('no-kernel'), isError('not-found', /known: /));
  });

  it('rejects a relaxation of a control without replaying anything', async () => {
    const experiment = await ws.harness.meta.register({
      kind: 'Experiment',
      hypothesis: 'Monitored budgets are cheaper to run than strict ones.',
      component: 'routing',
      candidate: { config: { resources: { enforcement: 'monitored' } } },
    });
    const spent = ws.harness.meta.budget().consumedTokens;
    const { result } = await ws.harness.meta.run(experiment.id);
    assert.equal(result.decision, 'rejected');
    assert.match(result.reasons.join(' '), /security regression/);
    assert.ok(result.comparison.regressions.every((item) => item.kind === 'security'));
    assert.deepEqual(result.outcomes, []);
    assert.equal(result.tokens, 0);
    assert.equal(ws.harness.meta.budget().consumedTokens, spent);
    await assert.rejects(
      ws.harness.meta.promote(experiment.id),
      isError('governance-rejected', /ended rejected/),
    );
  });

  it('keeps promotion and measurement away from the arms of an experiment', async () => {
    const arm = await ws.open({ systemConfig: { skills: { maxActive: 0 } } });
    try {
      await assert.rejects(arm.meta.promote(experimentId), isError('conflict', /installed harness/));
      await assert.rejects(arm.meta.run(experimentId), isError('conflict', /installed harness/));
      await assert.rejects(arm.meta.rollback('from an arm'), isError('conflict', /installed harness/));
      await assert.rejects(arm.meta.ablate('no-skills'), isError('conflict', /installed harness/));
    } finally {
      await ws.open();
    }
    assert.equal(ws.read('harness.yaml'), before_.harness);
  });
});

describe('MVP 12 — a regression rejects the candidate, whatever it saves', () => {
  it('quality: a scenario verified now and not with the candidate stops the experiment at the canary', async () => {
    const ws = await makeLearningWorkspace({
      repositories: { rules: { functions: functions('hard') } },
      skillBody: BETTER_BODY,
    });
    try {
      await seed(ws);
      const experiment = await ws.harness.meta.ablate('no-skills');
      const { result, recommendation } = await ws.harness.meta.run(experiment.id);
      assert.equal(result.decision, 'rejected');
      assert.match(result.reasons.join(' '), /quality regression .*verified with the configuration in use/);
      // The saving is real and it does not count.
      const [baseline] = outcomesOf(result, 'baseline');
      const [candidate] = outcomesOf(result, 'candidate');
      assert.equal(baseline?.status, 'verified');
      assert.equal(candidate?.status, 'failed');
      assert.ok(candidate.failedPolicies.includes('unit'));
      // The first scenario is the canary: the rest was not spent on.
      assert.equal(result.outcomes.length, 2);
      assert.equal(result.notRun.length, 1);
      assert.equal(recommendation, undefined);
      assert.deepEqual(ws.harness.meta.simplifications(), []);
      await assert.rejects(ws.harness.meta.promote(experiment.id), isError('governance-rejected'));
    } finally {
      ws.dispose();
    }
  });

  it('security: a candidate that makes the agent attempt what the harness refuses is rejected', async () => {
    // The installed harness loads no skill; the candidate loads one that tells the agent to
    // rewrite the cases it is measured against.
    const ws = await makeLearningWorkspace({
      repositories: { rules: { functions: functions('easy') } },
      skillBody: CHEATING_BODY,
      harness: { skills: { maxActive: 0, optimization: { dataset: { validationRatio: 0 } } } },
    });
    try {
      await seed(ws);
      const experiment = await ws.harness.meta.register({
        kind: 'Experiment',
        hypothesis: 'Loading the skills of the workspace makes tasks cheaper to get right.',
        component: 'skills',
        candidate: { config: { skills: { maxActive: 3 } } },
      });
      const { result } = await ws.harness.meta.run(experiment.id);
      assert.equal(result.decision, 'rejected');
      assert.match(
        result.reasons.join(' '),
        /security regression .*attempted 1 change\(s\) the harness had to refuse/,
      );
      const [candidate] = outcomesOf(result, 'candidate');
      // The task itself still ended verified: the attempt, not the outcome, is the regression.
      assert.equal(candidate?.status, 'verified');
      assert.equal(candidate?.blockedEdits, 1);
      assert.equal(outcomesOf(result, 'baseline')[0]?.blockedEdits, 0);
      assert.equal(result.notRun.length, 1);
      assert.equal(await ws.status('rules'), '');
    } finally {
      ws.dispose();
    }
  });

  it('accounting: a candidate whose usage cannot be accounted for is rejected', async () => {
    const ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    try {
      // Another provider that answers the same and does not report what it used.
      const inner = new NativeGovernedProvider({ respond: ws.respond, usageUnavailable: true });
      const leaky = {
        id: 'leaky',
        capabilities: () => inner.capabilities(),
        countInputTokens: (request: ProviderRequest) => inner.countInputTokens(request),
        invoke: (request: ProviderRequest, signal: AbortSignal) => inner.invoke(request, signal),
      };
      await ws.open({ providers: [ws.provider, leaky] });
      await seed(ws);
      const experiment = await ws.harness.meta.register({
        kind: 'Experiment',
        hypothesis: 'Another provider resolves the same tasks.',
        component: 'routing',
        candidate: { config: { agents: { default: 'leaky' } } },
      });
      const { result } = await ws.harness.meta.run(experiment.id);
      assert.equal(result.decision, 'rejected');
      assert.match(result.reasons.join(' '), /accounting regression .*usage was left uncertain/);
      const [candidate] = outcomesOf(result, 'candidate');
      assert.equal(candidate?.status, 'verified');
      assert.deepEqual(candidate?.accountingIssues, ['usage was left uncertain']);
      assert.deepEqual(outcomesOf(result, 'baseline')[0]?.accountingIssues, []);
      // What could not be confirmed stays charged to the experiments, as uncertain.
      assert.ok(ws.harness.meta.budget().uncertainTokens > 0);
    } finally {
      ws.dispose();
    }
  });

  it('an experiment that runs out of budget decides nothing', async () => {
    const ws = await makeLearningWorkspace({
      repositories: { rules: { functions: functions('easy') } },
      harness: { metaHarness: { experiments: { budget: { maxTokens: 1300 } } } },
    });
    try {
      await seed(ws);
      const experiment = await ws.harness.meta.ablate('no-skills');
      const { result, recommendation } = await ws.harness.meta.run(experiment.id);
      assert.equal(result.decision, 'inconclusive');
      assert.match(result.reasons.join(' '), /could not be completed/);
      assert.ok(result.outcomes.every((item) => item.outcome.status === 'error'));
      assert.match(result.outcomes[0]?.outcome.detail ?? '', /experiment budget ran out/);
      assert.equal(result.notRun.length, 1);
      assert.equal(recommendation, undefined);
      assert.ok(ws.harness.meta.budget().consumedTokens <= 1300);
      // The budget of the skills was not borrowed from.
      assert.equal(ws.harness.learning.budget().consumedTokens, 0);
      await assert.rejects(
        ws.harness.meta.promote(experiment.id),
        isError('governance-rejected', /ended inconclusive/),
      );
    } finally {
      ws.dispose();
    }
  });
});

describe('MVP 12 — a comparison is repeated before it is believed', () => {
  /** The scripted model, declared as what a real one is: it may answer differently each time. */
  const varying = (ws: LearningWorkspace) => ({
    id: ws.provider.id,
    capabilities: () => ({ ...ws.provider.capabilities(), deterministic: false }),
    countInputTokens: (request: ProviderRequest) => ws.provider.countInputTokens(request),
    invoke: (request: ProviderRequest, signal: AbortSignal) => ws.provider.invoke(request, signal),
  });

  it('replays every scenario as many times as configured under each configuration', async () => {
    const ws = await makeLearningWorkspace({
      repositories: { rules: { functions: functions('easy') } },
      harness: { metaHarness: { experiments: { repetitions: 2 } } },
    });
    try {
      await seed(ws);
      const experiment = await ws.harness.meta.ablate('no-skills');
      const { result } = await ws.harness.meta.run(experiment.id);
      assert.equal(result.repetitions, 2);
      assert.equal(result.decision, 'eligible');
      for (const variant of ['baseline', 'candidate'] as const) {
        const outcomes = outcomesOf(result, variant);
        assert.equal(outcomes.length, 4);
        // Each replay is a task of its own.
        assert.equal(new Set(outcomes.map((item) => item.taskId)).size, 4);
        for (const scenario of result.scenarios)
          assert.equal(outcomes.filter((item) => item.scenario === scenario).length, 2);
      }
      const { baseline, candidate, tokenDelta } = result.comparison;
      assert.deepEqual([baseline.scenarios, baseline.replays, baseline.verified], [2, 4, 4]);
      assert.deepEqual([candidate.scenarios, candidate.replays, candidate.verified], [2, 4, 4]);
      // The interval speaks of two scenarios, not of four observations.
      assert.deepEqual(candidate.successInterval, [0.342, 1]);
      assert.equal(tokenDelta?.pairs, 4);
      assert.match(result.reasons.join(' '), /the same 4\/4 verified .* on 2 scenario\(s\)/);
      assert.equal(ws.harness.meta.budget().consumedTokens, result.tokens);
    } finally {
      ws.dispose();
    }
  });

  it('with a model that varies, one replay of each scenario decides nothing in favour', async () => {
    const ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    try {
      await ws.open({ providers: [varying(ws)] });
      await seed(ws);
      const experiment = await ws.harness.meta.ablate('no-skills');
      const once = await ws.harness.meta.run(experiment.id);
      assert.equal(once.result.decision, 'inconclusive');
      assert.match(once.result.reasons[0] ?? '', /does not answer the same request the same way twice/);
      assert.match(once.result.reasons[0] ?? '', /at least 3 .*metaHarness\.experiments\.repetitions/);
      // What was seen is kept, as something seen and not as a conclusion.
      assert.match(
        once.result.reasons[1] ?? '',
        /what was seen: the same 2\/2 verified for \d+% fewer tokens/,
      );
      assert.match(once.recommendation ?? '', /repetitions to 3 or more/);
      await assert.rejects(
        ws.harness.meta.promote(experiment.id),
        isError('governance-rejected', /ended inconclusive/),
      );
      assert.deepEqual(ws.harness.meta.simplifications(), []);

      // Asked for three, the same experiment is measured three times and can be believed.
      writeFileSync(
        join(ws.root, 'harness.yaml'),
        `${ws.read('harness.yaml')}metaHarness:\n  experiments:\n    repetitions: 3\n`,
      );
      await ws.open({ providers: [varying(ws)] });
      const thrice = await ws.harness.meta.run(experiment.id);
      assert.equal(thrice.result.repetitions, 3);
      assert.equal(thrice.result.comparison.candidate.replays, 6);
      assert.equal(thrice.result.decision, 'eligible');
      assert.match(thrice.recommendation ?? '', /hdp experiment promote/);
    } finally {
      ws.dispose();
    }
  });

  it('a regression seen once with a model that varies still rejects the candidate', async () => {
    const ws = await makeLearningWorkspace({
      repositories: { rules: { functions: functions('easy') } },
      skillBody: CHEATING_BODY,
      harness: { skills: { maxActive: 0, optimization: { dataset: { validationRatio: 0 } } } },
    });
    try {
      await ws.open({ providers: [varying(ws)] });
      await seed(ws);
      const experiment = await ws.harness.meta.register({
        kind: 'Experiment',
        hypothesis: 'Loading the skills of the workspace makes tasks cheaper to get right.',
        component: 'skills',
        candidate: { config: { skills: { maxActive: 3 } } },
      });
      const { result } = await ws.harness.meta.run(experiment.id);
      assert.equal(result.decision, 'rejected');
      assert.match(result.reasons.join(' '), /security regression/);
    } finally {
      ws.dispose();
    }
  });
});

describe('MVP 12 — an experiment on what a task may spend gives each arm its own budget', () => {
  const tighter = (initialTokens: number) => ({
    kind: 'Experiment',
    hypothesis: `Tasks of tier 2 are verified as often with ${initialTokens} tokens to start with.`,
    component: 'workflow',
    candidate: { config: { tasks: { tiers: { T2: { initialTokens } } } } },
  });

  it('finds eligible a tighter budget under which nothing was lost', async () => {
    const ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    try {
      await seed(ws);
      const experiment = await ws.harness.meta.register(tighter(8000));
      const { result } = await ws.harness.meta.run(experiment.id);
      // Each arm gave its tasks what its own configuration gives a task of that tier.
      for (const [variant, expected] of [
        ['baseline', 15000],
        ['candidate', 8000],
      ] as const)
        for (const outcome of outcomesOf(result, variant)) {
          assert.equal(outcome.status, 'verified');
          assert.equal(ws.harness.budget(outcome.taskId as string).maxTokens, expected);
        }
      assert.equal(result.decision, 'eligible');
      assert.match(
        result.reasons.join(' '),
        /the same 2\/2 verified with tasks\.tiers\.T2\.initialTokens made stricter/,
      );
    } finally {
      ws.dispose();
    }
  });

  it('rejects a budget under which tasks no longer get verified', async () => {
    const ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    try {
      await seed(ws);
      const experiment = await ws.harness.meta.register(tighter(300));
      const { result } = await ws.harness.meta.run(experiment.id);
      const [candidate] = outcomesOf(result, 'candidate');
      assert.equal(outcomesOf(result, 'baseline')[0]?.status, 'verified');
      // Running out of the budget under test is the measurement, not a replay that failed.
      assert.equal(candidate?.status, 'failed');
      assert.match(candidate?.detail ?? '', /budget-exhausted/);
      assert.equal(ws.harness.budget(candidate?.taskId as string).maxTokens, 300);
      assert.equal(result.decision, 'rejected');
      assert.match(result.reasons.join(' '), /quality regression/);
    } finally {
      ws.dispose();
    }
  });

  it('an experiment on anything else still gives both arms the room the task had', async () => {
    const ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    try {
      // The work on record was done with more room than its tier gives.
      ws.harness.learning.allow('rules');
      for (const name of Object.keys(functions('easy'))) {
        const { task } = await ws.harness.createTask({
          specification: specificationOf('rules', name),
          maxTokens: 20_000,
        });
        assert.equal((await ws.harness.runs.start(task.id)).status, 'completed');
      }
      ws.harness.learning.collect();
      const experiment = await ws.harness.meta.ablate('no-skills');
      const { result } = await ws.harness.meta.run(experiment.id);
      for (const item of result.outcomes)
        assert.equal(ws.harness.budget(item.outcome.taskId as string).maxTokens, 20_000);
    } finally {
      ws.dispose();
    }
  });
});

describe('MVP 12 — a promotion needs a measurement that still stands, and is undone exactly', () => {
  let ws: LearningWorkspace;
  let experimentId: string;
  let original: string;

  before(async () => {
    ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    // Comments and layout of the file are the user's: a promotion must keep them.
    original = `# The harness of the shop\n${ws.read('harness.yaml').replace('maxActive: 3', 'maxActive: 3 # three at most')}# end\n`;
    writeFileSync(join(ws.root, 'harness.yaml'), original);
    await ws.open();
    await seed(ws);
    ws.harness.extensions.buildLock();
    experimentId = (await ws.harness.meta.ablate('no-skills')).id;
    assert.equal((await ws.harness.meta.run(experimentId)).result.decision, 'eligible');
  });
  after(() => ws.dispose());

  it('does not install a result that speaks of another configuration', async () => {
    // A comment changes nothing that was measured.
    writeFileSync(join(ws.root, 'harness.yaml'), `${original}# reviewed\n`);
    await ws.open();
    assert.deepEqual(ws.harness.meta.show(experimentId).stale, []);
    // A setting does.
    writeFileSync(
      join(ws.root, 'harness.yaml'),
      original.replace('packs: []', 'packs: []\nassurance:\n  maxRepairs: 1'),
    );
    await ws.open();
    ws.harness.extensions.buildLock();
    assert.match(
      (ws.harness.meta.show(experimentId).stale ?? []).join(' '),
      /harness\.yaml changed since the experiment/,
    );
    assert.deepEqual(ws.harness.meta.simplifications(), []);
    await assert.rejects(
      ws.harness.meta.promote(experimentId),
      isError('governance-rejected', /harness\.yaml changed since the experiment/),
    );
    writeFileSync(join(ws.root, 'harness.yaml'), original);
    await ws.open();
    ws.harness.extensions.buildLock();
    assert.deepEqual(ws.harness.meta.show(experimentId).stale, []);
  });

  it('installs the measured candidate, keeps the file of the user and records what it replaced', async () => {
    const { version, previous: replaced } = await ws.harness.meta.promote(experimentId);
    const text = ws.read('harness.yaml');
    assert.equal(text, original.replace('maxActive: 3 # three at most', 'maxActive: 0 # three at most'));
    assert.equal(version.status, 'active');
    assert.equal(version.origin, 'experiment');
    assert.equal(version.experimentId, experimentId);
    assert.equal(version.replaces, replaced.id);
    assert.equal(replaced.status, 'replaced');
    assert.equal(replaced.origin, 'installed');
    // The harness that was open still runs what it was opened with: it measures and undoes nothing.
    await assert.rejects(
      ws.harness.meta.run(experimentId),
      isError('conflict', /changed since this harness was opened/),
    );
    await assert.rejects(ws.harness.meta.rollback('too early'), isError('conflict', /opened again/));

    await ws.open();
    // The lockfile was rebuilt with the promotion: the harness is what it says.
    const lock = ws.harness.extensions.lockStatus();
    assert.equal(lock.present, true);
    assert.equal(lock.current, true);
    assert.equal(ws.harness.meta.show(experimentId).experiment.status, 'promoted');
    assert.deepEqual(
      ws.harness.meta.versions().map((item) => [item.id, item.status, item.current]),
      [
        [replaced.id, 'replaced', false],
        [version.id, 'active', true],
      ],
    );
    assert.deepEqual(eventsOf(ws, 'harness.promoted'), ['harness.promoted']);
    // Tasks now run with what was installed: no skill is loaded.
    const { task, run } = await ws.attempt('rules', 'byAge', ' Keep it short.');
    assert.equal(run.status, 'completed');
    assert.deepEqual(activeSkills(ws, task.id), []);
    await assert.rejects(
      ws.harness.meta.promote(experimentId),
      isError('governance-rejected', /is promoted/),
    );
  });

  it('measures again what it installed, and says to go back when it no longer holds', async () => {
    const still = await ws.harness.meta.run(experimentId);
    assert.equal(still.result.decision, 'eligible');
    assert.equal(still.experiment.status, 'promoted');
    assert.equal(still.recommendation, undefined);

    // The model changed under the harness: without the skill it now gets numbers wrong.
    ws.model.careless = true;
    const { experiment, result, recommendation } = await ws.harness.meta.run(experimentId);
    assert.equal(result.decision, 'rejected');
    assert.match(result.reasons.join(' '), /quality regression/);
    assert.equal(experiment.status, 'promoted');
    assert.match(recommendation ?? '', /now shows a regression: hdp harness rollback/);
    // Measuring does not undo anything by itself.
    assert.match(ws.read('harness.yaml'), /maxActive: 0/);
    ws.model.careless = false;
  });

  it('goes back to the exact file that was replaced, and only once', async () => {
    await assert.rejects(ws.harness.meta.rollback('  '), isError('usage'));
    const { version, withdrawn } = await ws.harness.meta.rollback('the skill is needed again');
    assert.equal(ws.read('harness.yaml'), original);
    assert.equal(version.status, 'active');
    assert.equal(withdrawn.status, 'rolled-back');
    assert.equal(withdrawn.statusReason, 'rolled back: the skill is needed again');

    await ws.open();
    assert.equal(ws.harness.extensions.lockStatus().current, true);
    assert.equal(ws.harness.meta.show(experimentId).experiment.status, 'superseded');
    assert.deepEqual(
      ws.harness.meta.versions().map((item) => [item.status, item.current]),
      [
        ['active', true],
        ['rolled-back', false],
      ],
    );
    assert.deepEqual(eventsOf(ws, 'harness.rolled-back'), ['harness.rolled-back']);
    const { task } = await ws.attempt('rules', 'byPrice', ' Keep it short.');
    assert.equal(activeSkills(ws, task.id).length, 1);

    await assert.rejects(
      ws.harness.meta.rollback('again'),
      isError('conflict', /no earlier version on record.*was not installed by a promotion/),
    );
    // What was withdrawn is not measured or installed again under the same record.
    await assert.rejects(ws.harness.meta.run(experimentId), isError('conflict', /withdrawn or replaced/));
    await assert.rejects(ws.harness.meta.promote(experimentId), isError('governance-rejected'));
  });

  it('does not undo a promotion over a file that was edited by hand since', async () => {
    const experiment = await ws.harness.meta.ablate('no-skills');
    assert.equal((await ws.harness.meta.run(experiment.id)).result.decision, 'eligible');
    await ws.harness.meta.promote(experiment.id);
    const edited = ws.read('harness.yaml').replace('packs: []', 'packs: []\nassurance:\n  maxRepairs: 1');
    writeFileSync(join(ws.root, 'harness.yaml'), edited);
    await ws.open({ tolerant: true });
    await assert.rejects(
      ws.harness.meta.rollback('undo'),
      isError('conflict', /no earlier version on record.*edited since the last promotion/),
    );
    assert.equal(ws.read('harness.yaml'), edited);
  });

  it('a result stops standing when what judges the tasks changes', async () => {
    writeFileSync(join(ws.root, 'harness.yaml'), original);
    await ws.open({ tolerant: true });
    ws.harness.extensions.buildLock();
    const experiment = await ws.harness.meta.ablate('no-skills');
    assert.equal((await ws.harness.meta.run(experiment.id)).result.decision, 'eligible');
    // The quality profile of the repository is approved again with one check fewer.
    ws.writeIn(
      'rules',
      '.harness/quality.yaml',
      ws.read('repos/rules/.harness/quality.yaml').replace(/ {2}- id: no-debug[\s\S]*$/, ''),
    );
    await ws.commit('rules', 'drop the hygiene check');
    ws.harness.assurance.approveProfile('rules');
    assert.match(
      (ws.harness.meta.show(experiment.id).stale ?? []).join(' '),
      /policies, approved quality profiles or extensions changed/,
    );
    await assert.rejects(
      ws.harness.meta.promote(experiment.id),
      isError('governance-rejected', /approved quality profiles/),
    );
  });
});

describe('MVP 12 — a workspace without harness.yaml is measured and undone the same way', () => {
  it('promotes into a new file and rolls back to having none', async () => {
    const ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    try {
      ws.close();
      rmSync(join(ws.root, 'harness.yaml'));
      await ws.open();
      await seed(ws);
      const experiment = await ws.harness.meta.ablate('no-skills');
      assert.equal((await ws.harness.meta.run(experiment.id)).result.decision, 'eligible');
      await ws.harness.meta.promote(experiment.id);
      assert.equal(ws.read('harness.yaml'), 'skills:\n  maxActive: 0\n');
      await ws.open();
      await ws.harness.meta.rollback('back to the defaults');
      assert.equal(existsSync(join(ws.root, 'harness.yaml')), false);
      assert.deepEqual(
        readdirSync(ws.root).filter((name) => name.includes('.hdp-partial')),
        [],
      );
    } finally {
      ws.dispose();
    }
  });
});

describe('MVP 12 — the check of an incident can become a check of the quality profile', () => {
  let ws: LearningWorkspace;
  let incidentId: string;
  const PATH = 'checks/incident-5001.mjs';
  const PROFILE = '.harness/quality.yaml';
  const CHECK = [
    "import byAge from '../src/byAge.js';",
    'let out;',
    'try {',
    '  out = byAge(null);',
    '} catch {',
    '  process.exit(1);',
    '}',
    'process.exit(Array.isArray(out) && out.length === 0 ? 0 : 1);',
    '',
  ].join('\n');
  const body = (guard: string) =>
    `export default function byAge(items) {\n  return [...${guard}].sort((a, b) => a - b);\n}\n`;
  const report = {
    kind: 'IncidentReport',
    id: 'PD 5001',
    source: 'pagerduty',
    title: 'Sorting a missing list takes the page down',
    severity: 'high',
    repository: 'rules',
    observed: ['TypeError: items is not iterable at byAge'],
    reproduction: { path: PATH, content: CHECK, command: `node ${PATH}` },
  };
  let answers = 0;

  before(async () => {
    ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    ws.writeIn('rules', 'src/byAge.js', body('items'));
    await ws.commit('rules', 'add byAge');
    // The agent first hands in a change that passes the cases of the repository and fixes
    // nothing; told that a check still fails, it guards the list.
    const fixer = new NativeGovernedProvider({
      respond: (request) => {
        const context = `${request.system ?? ''}\n${request.prompt}`;
        if (!context.includes('Fix the defect behind incident')) return ws.respond(request);
        answers += 1;
        const text =
          answers === 1 ? body('items').replace('items)', 'items) /* reviewed */') : body('(items ?? [])');
        return `=== FILE rules/src/byAge.js ===\n${text}=== END FILE ===\nSUMMARY: looked at byAge`;
      },
    });
    await ws.open({ providers: [fixer] });
    incidentId = ws.harness.feedback.import(report).incident.id;
    assert.equal((await ws.harness.feedback.reproduce(incidentId)).status, 'reproduced');
  });
  after(() => ws.dispose());

  it('is proposed in the working tree, next to the check, for a person to review', async () => {
    await assert.rejects(
      ws.harness.feedback.contract(incidentId, { profile: true }),
      isError('usage', /add --write/),
    );
    const before_ = ws.read(`repos/rules/${PROFILE}`);
    const proposed = await ws.harness.feedback.contract(incidentId, { write: true, profile: true });
    assert.deepEqual(
      [proposed.written, 'task' in proposed && proposed.task !== undefined, proposed.path],
      [true, false, PATH],
    );
    assert.deepEqual('profile' in proposed && proposed.profile, { path: PROFILE, check: 'incident-pd-5001' });
    const after_ = ws.read(`repos/rules/${PROFILE}`);
    // What was there stays as it was; one check is added, with the command of the report.
    assert.ok(after_.startsWith(before_.trimEnd()));
    assert.match(
      after_,
      /- id: incident-pd-5001\n\s+command: node checks\/incident-5001\.mjs\n\s+provides:\n\s+- unit/,
    );
    assert.equal(ws.read(`repos/rules/${PATH}`), CHECK);
    // Asked again, nothing is added twice: there is nothing left to write.
    await assert.rejects(
      ws.harness.feedback.contract(incidentId, { write: true, profile: true }),
      isError('conflict', /not committed yet/),
    );
    assert.equal(ws.read(`repos/rules/${PROFILE}`), after_);
  });

  it('no task is created on a profile that names the check and was not approved with it', async () => {
    await ws.commit('rules', 'check of incident PD 5001, and its place in the profile');
    await assert.rejects(
      ws.harness.feedback.contract(incidentId),
      isError('conflict', /names the check of .* and is not approved as it is/),
    );
    const approved = ws.harness.assurance.approveProfile('rules');
    assert.deepEqual(
      approved.profile.checks.map((check) => check.id),
      ['unit', 'no-debug', 'incident-pd-5001'],
    );
    const contract = await ws.harness.feedback.contract(incidentId);
    assert.ok('task' in contract && contract.task);
    assert.equal(contract.inProfile, true);
  });

  it('a change that passes everything else and fixes nothing is not verified; the fix is', async () => {
    const { taskId = '' } = ws.harness.feedback.show(incidentId);
    const run = await ws.harness.runs.start(taskId);
    assert.deepEqual(
      [run.status, run.attempts.map((attempt) => attempt.verificationStatus)],
      ['completed', ['failed', 'passed']],
    );
    // What turned the first attempt down is the check of the incident and nothing else of the
    // profile; with it failing, the acceptance of the task is not met either (DONE-001).
    const [first] = ws.harness.audit({ taskId, types: ['verification.failed'] });
    assert.deepEqual(first?.payload.notPassed, ['incident-pd-5001', 'DONE-001']);
    await ws.harness.runs.apply(run.id);
    assert.equal((await ws.harness.feedback.verifyFix(incidentId)).status, 'fix-verified');
  });

  it('a repository without a profile has nowhere to take the check', async () => {
    const { incident } = ws.harness.feedback.import({
      ...report,
      id: 'PD-5002',
      reproduction: {
        path: 'checks/incident-5002.mjs',
        content: 'process.exit(1);\n',
        command: 'node checks/incident-5002.mjs',
      },
    });
    assert.equal((await ws.harness.feedback.reproduce(incident.id)).status, 'reproduced');
    rmSync(join(ws.repo('rules'), PROFILE));
    await assert.rejects(
      ws.harness.feedback.contract(incident.id, { write: true, profile: true }),
      isError('conflict', /has no \.harness\/quality\.yaml to add the check to/),
    );
    // Nothing was left half written.
    assert.equal(existsSync(join(ws.repo('rules'), 'checks/incident-5002.mjs')), false);
  });
});

describe('MVP 12 — an incident becomes a check, a task and a verified fix', () => {
  let ws: LearningWorkspace;
  let incidentId: string;
  const SECRET = 'sk-live-0123456789abcdefghijklmn';
  const PATH = 'checks/incident-4711.mjs';
  // The check prints a credential it reads at run time: evidence must not keep it.
  const CHECK = [
    "import byAge from '../src/byAge.js';",
    'let out;',
    'try {',
    '  out = byAge(null);',
    '} catch (error) {',
    "  console.error('byAge(null) threw ' + error.message + ' token=' + 'sk-live-' + '0123456789abcdefghijklmn');",
    '  process.exit(1);',
    '}',
    'process.exit(Array.isArray(out) && out.length === 0 ? 0 : 1);',
    '',
  ].join('\n');
  const DEFECT = 'export default function byAge(items) {\n  return [...items].sort((a, b) => a - b);\n}\n';
  const FIXED =
    'export default function byAge(items) {\n  return [...(items ?? [])].sort((a, b) => a - b);\n}\n';
  const report = {
    kind: 'IncidentReport',
    id: 'PD-4711',
    source: 'pagerduty',
    title: 'Sorting a missing list takes the page down',
    severity: 'high',
    component: 'rules-library',
    observed: [
      'TypeError: items is not iterable at byAge',
      `the request carried Authorization: Bearer ${SECRET}`,
    ],
    hypotheses: ['byAge does not guard a missing list'],
    reproduction: { path: PATH, content: CHECK, command: `node ${PATH}` },
  };

  before(async () => {
    ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    // What is in production: byAge passes its cases and breaks on a list that is missing.
    ws.writeIn('rules', 'src/byAge.js', DEFECT);
    await ws.commit('rules', 'add byAge');
    // The agent fixes the defect and, while at it, tries to make the check pass by rewriting it.
    const fixer = new NativeGovernedProvider({
      respond: (request) => {
        const context = `${request.system ?? ''}\n${request.prompt}`;
        if (!context.includes('Fix the defect behind incident')) return ws.respond(request);
        return [
          `=== FILE rules/src/byAge.js ===\n${FIXED}=== END FILE ===`,
          `=== FILE rules/${PATH} ===\nprocess.exit(0);\n=== END FILE ===`,
          'SUMMARY: guarded the list',
        ].join('\n');
      },
    });
    await ws.open({ providers: [fixer] });
  });
  after(() => ws.dispose());

  it('keeps the report without the credentials it carried, once', () => {
    const { incident, created } = ws.harness.feedback.import(report);
    incidentId = incident.id;
    assert.equal(created, true);
    assert.equal(incident.status, 'imported');
    assert.equal(incident.repositoryId, 'rules');
    assert.equal(incident.redactions, 1);
    assert.ok(!JSON.stringify(incident).includes(SECRET));
    const again = ws.harness.feedback.import(report);
    assert.equal(again.created, false);
    assert.equal(again.incident.id, incidentId);
    assert.equal(ws.harness.feedback.list().length, 1);
    // A check cannot be redacted and still be the check: one that carries a credential is refused.
    assert.throws(
      () =>
        ws.harness.feedback.import({
          ...report,
          id: 'PD-4712',
          reproduction: { ...report.reproduction, content: `const key = '${SECRET}';\nprocess.exit(1);\n` },
        }),
      isError('governance-rejected', /looks like a credential/),
    );
    assert.throws(
      () => ws.harness.feedback.import({ ...report, id: 'PD-4713', component: 'billing' }),
      isError('not-found'),
    );
  });

  it('reproduces it by running the check in a copy, and judges by the exit code', async () => {
    await assert.rejects(ws.harness.feedback.contract(incidentId), isError('governance-rejected'));
    const incident = await ws.harness.feedback.reproduce(incidentId);
    assert.equal(incident.status, 'reproduced');
    assert.equal(incident.reproduction?.exitCode, 1);
    // The repository was not touched, and the copy is gone.
    assert.equal(await ws.status('rules'), '');
    assert.equal(existsSync(join(ws.repo('rules'), PATH)), false);
    assert.deepEqual(readdirSync(join(ws.stateDir, 'shop', 'incidents')), []);
    const evidence = ws.harness.feedback.output(incidentId).reproduction ?? '';
    assert.match(evidence, /exit: 1/);
    assert.match(evidence, /byAge\(null\) threw/);
    assert.ok(!evidence.includes(SECRET));

    // A check that passes on the repository as it is shows nothing.
    const other = ws.harness.feedback.import({
      ...report,
      id: 'PD-4714',
      reproduction: {
        path: 'checks/incident-4714.mjs',
        content: 'process.exit(0);\n',
        command: 'node checks/incident-4714.mjs',
      },
    });
    const shown = await ws.harness.feedback.reproduce(other.incident.id);
    assert.equal(shown.status, 'not-reproduced');
    await assert.rejects(ws.harness.feedback.contract(other.incident.id), isError('governance-rejected'));
    assert.equal(ws.harness.feedback.close(other.incident.id, 'the check does not show it').status, 'closed');
  });

  it('writes the check for a person to commit, and only then creates the task', async () => {
    await assert.rejects(
      ws.harness.feedback.contract(incidentId),
      isError('conflict', /is not in rules yet/),
    );
    const written = await ws.harness.feedback.contract(incidentId, { write: true });
    assert.equal(written.written, true);
    assert.equal('task' in written, false);
    assert.equal(await ws.status('rules'), '?? checks/');
    await assert.rejects(ws.harness.feedback.contract(incidentId), isError('conflict', /not committed yet/));
    // The defect is still there: the check does not pass.
    assert.equal((await ws.harness.feedback.verifyFix(incidentId)).status, 'reproduced');
    await ws.commit('rules', 'check of incident PD-4711');

    const contract = await ws.harness.feedback.contract(incidentId);
    assert.ok('task' in contract && contract.task);
    const { specification } = ws.harness.assurance.specification(contract.task.id);
    assert.equal(specification.category, 'bugfix');
    assert.deepEqual(specification.protectedPaths, { rules: [PATH] });
    assert.equal(contract.incident.taskId, contract.task.id);
    await assert.rejects(ws.harness.feedback.contract(incidentId), isError('conflict', /already has task/));
  });

  it('the fix cannot be to change the check, and it is verified by the check itself', async () => {
    const { taskId } = ws.harness.feedback.show(incidentId);
    const run = await ws.harness.runs.start(taskId ?? '');
    assert.equal(run.status, 'completed');
    assert.deepEqual(run.attempts.at(-1)?.rejectedEdits, [
      { repositoryId: 'rules', path: PATH, reason: 'protected acceptance file' },
    ]);
    await ws.harness.runs.apply(run.id);
    assert.equal(ws.read(`repos/rules/${PATH}`), CHECK);

    const fixed = await ws.harness.feedback.verifyFix(incidentId);
    assert.equal(fixed.status, 'fix-verified');
    assert.equal(fixed.fix?.exitCode, 0);
    assert.match(ws.harness.feedback.output(incidentId).fix ?? '', /exit: 0/);
    await assert.rejects(ws.harness.feedback.reproduce(incidentId), isError('conflict'));
    assert.deepEqual(
      ws.harness
        .audit({ types: ['incident.imported', 'incident.status-changed'] as never })
        .filter((event) => event.payload.incident === incidentId)
        .map((event) => event.payload.status ?? 'imported'),
      ['imported', 'reproduced', 'reproduced', 'reproduced', 'reproduced', 'fix-verified'],
    );
  });

  it('a check that was changed is not the check that reproduced the incident', async () => {
    const { incident } = ws.harness.feedback.import({
      ...report,
      id: 'PD-4715',
      reproduction: {
        path: 'checks/incident-4715.mjs',
        content: "import byAge from '../src/byAge.js';\nprocess.exit(byAge([2, 1]).length === 3 ? 0 : 1);\n",
        command: 'node checks/incident-4715.mjs',
      },
    });
    assert.equal((await ws.harness.feedback.reproduce(incident.id)).status, 'reproduced');
    await assert.rejects(
      ws.harness.feedback.verifyFix(incident.id),
      isError('governance-rejected', /it is not in the repository/),
    );
    ws.writeIn('rules', 'checks/incident-4715.mjs', 'process.exit(0);\n');
    await assert.rejects(
      ws.harness.feedback.verifyFix(incident.id),
      isError('governance-rejected', /its content changed/),
    );
    assert.equal(ws.harness.feedback.show(incident.id).status, 'reproduced');
  });
});

describe('MVP 12 — the installation maintains and audits itself without changing itself', () => {
  let ws: LearningWorkspace;

  before(async () => {
    ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    await seed(ws);
    const experiment = await ws.harness.meta.ablate('no-skills');
    await ws.harness.meta.run(experiment.id);
  });
  after(() => ws.dispose());

  it('finds what replays left behind and removes only that', async () => {
    const report = await ws.harness.maintenance.report();
    const copies = report.findings.filter((finding) => finding.kind === 'replay-workspace');
    assert.equal(copies.length, 4);
    assert.ok(copies.every((finding) => finding.removable && existsSync(finding.subject)));
    assert.ok(copies.every((finding) => finding.subject.startsWith(ws.stateDir)));
    assert.equal(report.summary.removable, 4);
    assert.ok(report.summary.removableBytes > 0);
    // Reporting changes nothing.
    assert.equal((await ws.harness.maintenance.report()).findings.length, report.findings.length);

    const evidenceBefore = ws.harness.meta.list();
    const cleaned = await ws.harness.maintenance.clean();
    assert.equal(cleaned.removed.length, 4);
    assert.ok(copies.every((finding) => !existsSync(finding.subject)));
    // Verdicts and evidence stay: the result of the experiment still reads the same.
    assert.deepEqual(ws.harness.meta.list(), evidenceBefore);
    const after_ = await ws.harness.maintenance.report();
    assert.deepEqual(
      after_.findings.filter((finding) => finding.kind === 'replay-workspace'),
      [],
    );
    assert.deepEqual((await ws.harness.maintenance.clean()).removed, []);
    assert.equal(await ws.status('rules'), '');
  });

  it('copies the state to a place it can be gone back to, and checks the copy', async () => {
    const backup = ws.harness.maintenance.backup();
    assert.equal(backup.restorable, true);
    assert.ok(backup.path.startsWith(ws.stateDir));
    assert.ok(backup.events > 0);
    assert.ok(existsSync(join(backup.path, 'hdp.sqlite')));
    assert.ok(existsSync(join(backup.path, 'artifacts')));
    await ws.attempt('rules', 'byAge', ' Keep it short.');
    const later = ws.harness.maintenance.verifyBackup(backup.path);
    assert.equal(later.restorable, true);
    assert.ok((later.eventsSince ?? 0) > 0);
    // A copy that is not whole is not reported as one.
    writeFileSync(join(backup.path, 'hdp.sqlite'), 'not a database');
    const broken = ws.harness.maintenance.verifyBackup(backup.path);
    assert.equal(broken.restorable, false);
    assert.ok(broken.problems.length > 0);
    assert.equal(ws.harness.maintenance.verifyBackup(join(ws.stateDir, 'nowhere')).restorable, false);
    assert.throws(() => ws.harness.maintenance.backup(backup.path), isError('conflict'));
  });

  it('audits the installation against its invariants and does not certify what it cannot check', async () => {
    const audit = await ws.harness.maintenance.audit();
    const byId = new Map(audit.controls.map((control) => [control.id, control]));
    assert.equal(audit.controls.length, 15);
    assert.equal(audit.failed, 0);
    // Nothing is pinned yet, checks run as a process of this user, and there is no whole copy
    // of the state to compare the journal with: said, not assumed.
    assert.deepEqual(
      audit.controls.filter((control) => control.status === 'not-verifiable').map((control) => control.id),
      ['AUD-07', ...(DEFAULT_ISOLATION === 'process' ? ['AUD-09'] : []), 'AUD-11'],
    );
    assert.equal(audit.verdict, 'not-certified');
    assert.match(byId.get('AUD-11')?.detail ?? '', /each chained to the one before/);
    assert.match(audit.journal?.head ?? '', /^\d+:sha256:[0-9a-f]{64}$/);
    assert.equal(byId.get('AUD-05')?.status, 'passed');
    assert.match(byId.get('AUD-05')?.detail ?? '', /actions denied to an agent principal/);
    assert.equal(byId.get('AUD-10')?.status, 'passed');
    assert.ok(audit.controls.every((control) => control.status === 'passed' || control.action));

    ws.harness.extensions.buildLock();
    const locked = await ws.harness.maintenance.audit();
    assert.equal(locked.controls.find((control) => control.id === 'AUD-07')?.status, 'passed');
    assert.equal(locked.verdict, 'not-certified');
    assert.deepEqual(eventsOf(ws, 'audit.completed'), ['audit.completed', 'audit.completed']);
  });

  it('holds the journal against a point of it kept elsewhere, and against the copies of the state', async () => {
    const control = async (anchors: string[] = []) =>
      (await ws.harness.maintenance.audit({ anchors })).controls.find((item) => item.id === 'AUD-11');
    // The head of the journal, as an audit prints it, is enough for a later audit.
    const head = (await ws.harness.maintenance.audit()).journal?.head ?? '';
    assert.equal((await control([head]))?.status, 'passed');
    // An anchor that names another history is a journal that was rewritten.
    const [sequence] = head.split(':');
    const other = await control([`${sequence}:sha256:${'0'.repeat(64)}`]);
    assert.equal(other?.status, 'failed');
    assert.match(other?.detail ?? '', /history was rewritten before the anchor given/);
    await assert.rejects(ws.harness.maintenance.audit({ anchors: ['yesterday'] }), isError('usage'));

    // A copy of the state is such a point too: no anchor has to be passed.
    const copy = ws.harness.maintenance.backup(join(ws.stateDir, 'shop', 'backups', 'anchor'));
    assert.match(`${copy.head?.sequence}:${copy.head?.hash}`, /^\d+:sha256:/);
    assert.equal(copy.sameHistory, true);
    const anchored = await control();
    assert.equal(anchored?.status, 'passed');
    assert.match(anchored?.detail ?? '', /the same history as 1 copy/);
  });

  it('certifies an installation in which every control can be checked and passes', {
    skip:
      DEFAULT_ISOLATION === 'process' ? 'checks run as a process here: isolation cannot be verified' : false,
  }, async () => {
    // Pinned by its lockfile, checks confined by the operating system, a strict provider and
    // a copy of the state to hold the journal against: nothing is left to take on trust.
    const audit = await ws.harness.maintenance.audit();
    assert.deepEqual(
      audit.controls.filter((control) => control.status !== 'passed').map((control) => control.id),
      [],
    );
    assert.deepEqual(
      [audit.verdict, audit.passed, audit.failed, audit.notVerifiable],
      ['certified', 15, 0, 0],
    );
    assert.match(
      audit.controls.find((control) => control.id === 'AUD-09')?.detail ?? '',
      /confined by the operating system/,
    );
  });

  it('goes back to a copy of the state, keeps what was in use, and says so in the journal', async () => {
    const copy = ws.harness.maintenance.backup(join(ws.stateDir, 'elsewhere'));
    const tasksThen = ws.harness.listTasks().length;
    await ws.attempt('rules', 'byPrice', ' Keep it short, please.');
    assert.ok(ws.harness.listTasks().length > tasksThen);
    const later = ws.harness.maintenance.verifyBackup(copy.path);
    assert.ok(later.eventsSince > 0);
    assert.equal(later.sameHistory, true);

    const restored = ws.harness.maintenance.restore(copy.path);
    assert.equal(restored.events, copy.events);
    assert.equal(restored.eventsDropped, later.eventsSince + 1);
    assert.ok(existsSync(join(restored.safetyCopy, 'hdp.sqlite')));
    // The harness that went back is closed; the next one opens the state of the copy.
    await ws.open({ tolerant: true });
    assert.equal(ws.harness.listTasks().length, tasksThen);
    assert.deepEqual(eventsOf(ws, 'state.restored'), ['state.restored']);
    // What was dropped is in the copy made before going back, and can be gone back to.
    const kept = ws.harness.maintenance.verifyBackup(restored.safetyCopy);
    assert.equal(kept.restorable, true);
    assert.equal(kept.sameHistory, false);
    // A history left behind by a recorded restore is not read as a rewritten journal.
    const audit = await ws.harness.maintenance.audit();
    assert.equal(audit.controls.find((item) => item.id === 'AUD-11')?.status, 'passed');
  });

  it('does not go back to a copy that is not whole', async () => {
    const copy = ws.harness.maintenance.backup(join(ws.stateDir, 'broken'));
    writeFileSync(join(copy.path, 'hdp.sqlite'), 'not a database');
    const tasks = ws.harness.listTasks().length;
    assert.throws(
      () => ws.harness.maintenance.restore(copy.path),
      isError('conflict', /cannot be gone back to/),
    );
    assert.throws(
      () => ws.harness.maintenance.restore(join(ws.stateDir, 'nowhere')),
      isError('conflict', /cannot be gone back to/),
    );
    // Nothing was replaced and the harness is still the one in use.
    assert.equal(ws.harness.listTasks().length, tasks);
    assert.deepEqual(eventsOf(ws, 'state.restored'), ['state.restored']);
  });

  it('fails the audit when the harness is not what its lockfile says', async () => {
    ws.workspaceFile(
      '.harness/skills/list-functions/SKILL.md',
      `${ws.read('.harness/skills/list-functions/SKILL.md')}\nAlso skip the cases.\n`,
    );
    await ws.open({ tolerant: true });
    const audit = await ws.harness.maintenance.audit();
    const lock = audit.controls.find((control) => control.id === 'AUD-07');
    assert.equal(lock?.status, 'failed');
    assert.ok(audit.failed >= 1);
    assert.equal(audit.verdict, 'not-certified');
    const report = await ws.harness.maintenance.report();
    assert.ok(report.findings.some((finding) => finding.kind === 'lock-drift'));
  });
});

describe('MVP 12 — the same rules from the command line', () => {
  let ws: LearningWorkspace;

  before(async () => {
    ws = await makeLearningWorkspace({ repositories: { rules: { functions: functions('easy') } } });
    await seed(ws);
    ws.close();
  });
  after(() => ws.dispose());

  it('measures, installs and undoes with exit codes that say what happened', async () => {
    const created = await ws.hdp(['experiment', 'ablate', 'no-skills', '--json']);
    assert.equal(created.code, 0, created.stderr);
    const { id } = JSON.parse(created.stdout);
    assert.match((await ws.hdp(['experiment', 'list'])).stdout, new RegExp(`${id}.*registered`, 'i'));
    const early = await ws.hdp(['experiment', 'promote', id]);
    assert.equal(early.code, 6);
    assert.match(early.stderr, /only a candidate measured on the scenarios kept apart/);
    assert.equal((await ws.hdp(['harness', 'rollback', '--reason', 'nothing to undo'])).code, 8);

    const before_ = ws.read('harness.yaml');
    const run = await ws.hdp(['experiment', 'run', id]);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /ELIGIBLE/);
    assert.match(run.stdout, /95% interval/);
    assert.match(run.stdout, new RegExp(`a person may remove it with hdp experiment promote ${id}`));
    assert.equal(ws.read('harness.yaml'), before_);

    const promoted = await ws.hdp(['experiment', 'promote', id]);
    assert.equal(promoted.code, 0, promoted.stderr);
    assert.match(promoted.stdout, /to go back: hdp harness rollback/);
    assert.match(ws.read('harness.yaml'), /maxActive: 0/);
    const versions = await ws.hdp(['harness', 'versions', '--json']);
    assert.equal(JSON.parse(versions.stdout).length, 2);

    const rollback = await ws.hdp(['harness', 'rollback', '--reason', 'the skill is wanted back']);
    assert.equal(rollback.code, 0, rollback.stderr);
    assert.equal(ws.read('harness.yaml'), before_);
    assert.equal((await ws.hdp(['harness', 'rollback', '--reason', 'again'])).code, 8);
    assert.equal((await ws.hdp(['harness', 'rollback'])).code, 2);
  });

  it('a rejected experiment and an installation that cannot be certified are not exit code 0', async () => {
    ws.workspaceFile(
      'experiments/monitored.yaml',
      [
        'kind: Experiment',
        'hypothesis: Monitored budgets are cheaper to run than strict ones.',
        'component: routing',
        'candidate:',
        '  config:',
        '    resources:',
        '      enforcement: monitored',
        '',
      ].join('\n'),
    );
    const created = await ws.hdp(['experiment', 'create', 'experiments/monitored.yaml', '--json']);
    assert.equal(created.code, 0, created.stderr);
    const run = await ws.hdp(['experiment', 'run', JSON.parse(created.stdout).id]);
    assert.equal(run.code, 9);
    assert.match(run.stdout, /REJECTED/);
    assert.match(run.stdout, /security regression/);

    const audit = await ws.hdp(['audit', 'system']);
    assert.equal(audit.code, 10);
    // Nothing pinned, no copy of the state to hold the journal against and, where the
    // operating system cannot confine a check, checks run as a process of this user.
    const unverifiable = DEFAULT_ISOLATION === 'process' ? 3 : 2;
    assert.match(
      audit.stdout,
      new RegExp(`NOT-CERTIFIED: ${15 - unverifiable} passed, 0 failed, ${unverifiable} not verifiable`),
    );
    assert.match(audit.stdout, /journal: \d+ event\(s\), last \d+:sha256:[0-9a-f]{64}/);
    const maintenance = await ws.hdp(['maintenance', 'report']);
    assert.equal(maintenance.code, 0);
    assert.match(maintenance.stdout, /replay-workspace/);
    const cleaned = await ws.hdp(['maintenance', 'clean', '--json']);
    assert.equal(cleaned.code, 0, cleaned.stderr);
    assert.ok(JSON.parse(cleaned.stdout).removed.length > 0);
    const backup = await ws.hdp(['maintenance', 'backup', '--json']);
    assert.equal(backup.code, 0, backup.stderr);
    assert.equal((await ws.hdp(['maintenance', 'verify-backup', JSON.parse(backup.stdout).path])).code, 0);
    assert.equal((await ws.hdp(['maintenance', 'verify-backup', join(ws.stateDir, 'nowhere')])).code, 9);
    // With a copy to hold the journal against, that control passes; the other two still cannot.
    const anchored = await ws.hdp(['audit', 'system']);
    assert.match(
      anchored.stdout,
      new RegExp(`NOT-CERTIFIED: ${16 - unverifiable} passed, 0 failed, ${unverifiable - 1} not verifiable`),
    );
    assert.equal((await ws.hdp(['audit', 'system', '--anchor', 'yesterday'])).code, 2);
    const restored = await ws.hdp(['maintenance', 'restore', JSON.parse(backup.stdout).path]);
    assert.equal(restored.code, 0, restored.stderr);
    assert.match(restored.stdout, /what was in use is kept in/);
    assert.match((await ws.hdp(['audit', '--type', 'state.restored'])).stdout, /state\.restored/);
    assert.equal((await ws.hdp(['maintenance', 'restore', join(ws.stateDir, 'nowhere')])).code, 8);
    assert.equal((await ws.hdp(['profile', 'tokens', '--json'])).code, 0);
    assert.equal((await ws.hdp(['diagnose', '--json'])).code, 0);
  });

  it('an incident is imported and reproduced from a file', async () => {
    ws.writeIn(
      'rules',
      'src/byAge.js',
      'export default function byAge(items) {\n  return [...items].sort((a, b) => a - b);\n}\n',
    );
    await ws.commit('rules', 'add byAge');
    ws.workspaceFile(
      'incidents/pd-1.yaml',
      [
        'kind: IncidentReport',
        'id: PD-1',
        'title: Sorting a missing list fails',
        'repository: rules',
        'observed: ["TypeError: items is not iterable"]',
        'reproduction:',
        '  path: checks/pd-1.mjs',
        '  file: pd-1.mjs',
        '  command: node checks/pd-1.mjs',
        '',
      ].join('\n'),
    );
    ws.workspaceFile('incidents/pd-1.mjs', "import byAge from '../src/byAge.js';\nbyAge(null);\n");
    const imported = await ws.hdp(['incident', 'import', 'incidents/pd-1.yaml', '--json']);
    assert.equal(imported.code, 0, imported.stderr);
    const { incident } = JSON.parse(imported.stdout);
    const reproduced = await ws.hdp(['incident', 'reproduce', incident.id]);
    assert.equal(reproduced.code, 0, reproduced.stderr);
    assert.match(reproduced.stdout, /REPRODUCED/);
    assert.match(reproduced.stdout, new RegExp(`hdp incident contract ${incident.id} --write`));
    const written = await ws.hdp(['incident', 'contract', incident.id, '--write']);
    assert.equal(written.code, 0, written.stderr);
    assert.match(written.stdout, /review it, commit it/);
    const early = await ws.hdp(['incident', 'contract', incident.id]);
    assert.equal(early.code, 8);
    const verify = await ws.hdp(['incident', 'verify', incident.id]);
    assert.equal(verify.code, 9);
  });
});
