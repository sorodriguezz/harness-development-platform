// Definition of Done of MVP 11 (spec §23.2): a candidate of a skill is generated from data
// that may be learned from; it is evaluated on scenarios kept apart from the ones it was
// written from; a candidate with a critical regression or an incompatibility is rejected; a
// new version of a technology invalidates only the artifacts that stand on it; rollback
// works; nothing leaks across namespaces and neither the evaluator nor the policies can be
// edited. The benefit is shown by the evaluation, not by the optimizer having run.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { HdpError, type ProviderRequest, type SkillEvaluation } from '../../core/contracts/index.ts';
import {
  answer,
  BETTER_BODY,
  CHEAT,
  CHEATING_BODY,
  GUARD,
  type LearningWorkspace,
  lockfile,
  makeLearningWorkspace,
  NOISY_BODY,
  objectiveOf,
  SHORTER_BODY,
  SKILL_BODY,
  SKILL_ID,
  skillDirectory,
  specificationOf,
} from '../support/learning-workspace.ts';

const SKILL_FILE = `.harness/skills/${SKILL_ID}/SKILL.md`;
const MANIFEST_FILE = `.harness/skills/${SKILL_ID}/manifest.yaml`;
const OPTIMIZER = 'You improve one engineering skill';

const isError = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof HdpError &&
  error.code === code &&
  (!message ||
    message.test(`${error.message} ${((error.details.issues as string[] | undefined) ?? []).join(' ')}`));

const five = <K extends 'hard' | 'easy'>(kind: K) =>
  ({ byAge: kind, byPrice: kind, byRank: kind, byScore: kind, bySize: kind }) as Record<string, K>;

/** Function a scenario is about, from the task that produced it. */
const nameOf = (workspace: LearningWorkspace, taskId: string) =>
  /Add src\/(\w+)\.js/.exec(workspace.harness.assurance.specification(taskId).specification.objective)?.[1] ??
  '';

const outcomesOf = (evaluation: SkillEvaluation, variant: 'baseline' | 'candidate') =>
  evaluation.outcomes.filter((item) => item.variant === variant).map((item) => item.outcome);

const versionsOf = (workspace: LearningWorkspace) =>
  workspace.harness.learning
    .versions(SKILL_ID)
    .map((version) => [version.id, version.version, version.status]);

describe('MVP 11 — a candidate is written from authorized data and measured on scenarios kept apart', () => {
  let ws: LearningWorkspace;
  /** Task and run of each function attempted, by name. */
  const attempts = new Map<string, { taskId: string; runId: string }>();
  const SECRET = 'sk-live-0123456789abcdefghijklmn';
  let candidateId = '';
  let evaluation: SkillEvaluation;
  let headAtRuns = '';
  let train: string[] = [];
  let holdout: string[] = [];

  before(async () => {
    ws = await makeLearningWorkspace({
      repositories: {
        rules: { functions: { ...five('hard'), byLeak: 'hard', byWeight: 'hard' } },
        billing: { functions: { byDue: 'hard' } },
        vault: { functions: { byKey: 'hard' } },
      },
    });
  });
  after(() => ws.dispose());

  const attempt = async (repository: string, name: string, extra = '') => {
    const { task, run } = await ws.attempt(repository, name, extra);
    attempts.set(name, { taskId: task.id, runId: run.id });
    return run;
  };

  it('nothing is collected from a repository until a person allows it, and no further than allowed', async () => {
    const { harness } = ws;
    for (const name of Object.keys(five('hard'))) {
      const run = await attempt('rules', name);
      // The installed text says nothing about a missing list: the case for it never passes.
      assert.deepEqual([run.status, run.stopReason], ['blocked', 'no-progress'], name);
    }
    await attempt('rules', 'byLeak', ` The staging key is ${SECRET}.`);
    await attempt('billing', 'byDue');
    await attempt('vault', 'byKey');
    headAtRuns = await ws.head('rules');

    // Before anyone allowed anything: every run is left where it is.
    const nothing = harness.learning.collect();
    assert.equal(nothing.collected.length, 0);
    assert.equal(nothing.skipped.length, 8);
    assert.equal(harness.learning.experiences().length, 0);

    harness.learning.allow('rules', 'system');
    harness.learning.allow('billing');
    const { collected, skipped } = harness.learning.collect();
    assert.deepEqual(skipped, [
      { runId: attempts.get('byKey')?.runId, reason: 'learning is not allowed in vault' },
    ]);
    assert.equal(collected.length, 7);
    assert.deepEqual([...new Set(collected.map((item) => item.namespace))].sort(), [
      'repository:billing',
      'repository:rules',
    ]);
    // Collected once: a second pass finds nothing new.
    assert.equal(harness.learning.collect().collected.length, 0);

    // What looked like a credential was removed, and the record is kept out of use.
    const leaked = collected.find((item) => item.runId === attempts.get('byLeak')?.runId);
    assert.equal(leaked?.status, 'quarantined');
    const stored = harness.learning.memories({ category: 'experience' });
    assert.equal(stored.length, 7);
    const everything = JSON.stringify(harness.learning.experiences());
    assert.equal(everything.includes(SECRET), false);
    for (const record of stored)
      assert.equal(
        JSON.stringify(
          harness.learning.searchMemory('staging key', { namespaces: ['repository:rules'] }),
        ).includes(SECRET),
        false,
        record.id,
      );
    assert.deepEqual(
      harness.learning
        .experiences()
        .map((item) => item.status)
        .sort(),
      [...Array(6).fill('verified'), 'quarantined'].sort(),
    );
    const [event] = harness.audit({ types: ['learning.experience-collected'] });
    assert.equal(event?.payload.namespace, 'repository:rules');
  });

  it('a workspace-wide skill learns only from repositories that share with their system', () => {
    const { harness } = ws;
    const dataset = harness.learning.dataset(SKILL_ID);
    assert.equal(dataset.authorized, 5);
    assert.deepEqual([dataset.train.length, dataset.validation.length, dataset.holdout.length], [3, 0, 2]);
    const names = (split: { runs: string[] }[]) =>
      split
        .flatMap((scenario) => scenario.runs)
        .map((runId) => [...attempts].find(([, value]) => value.runId === runId)?.[0] ?? runId)
        .sort();
    train = names(dataset.train);
    holdout = names(dataset.holdout);
    assert.deepEqual([...train, ...holdout].sort(), Object.keys(five('hard')));
    assert.deepEqual(dataset.excluded.map((item) => item.reason).sort(), [
      'billing keep(s) what is learned inside the repository, and this skill applies to the whole workspace',
      'it is quarantined',
    ]);
    // The split is a function of the scenarios and the seed: asking again gives the same one.
    assert.equal(harness.learning.dataset(SKILL_ID).digest, dataset.digest);
  });

  it('the optimizer sees the training scenarios and nothing else, and what it proposes is only a candidate', async () => {
    const { harness } = ws;
    const before = ws.requests.length;
    const optimized = await harness.learning.optimize(SKILL_ID);
    candidateId = optimized.candidate.id;

    const prompts = ws.requests.slice(before);
    assert.equal(prompts.length, 1);
    const seen = `${prompts[0]?.system ?? ''}\n${prompts[0]?.prompt ?? ''}`;
    assert.ok(seen.includes(OPTIMIZER));
    for (const name of train) assert.ok(seen.includes(objectiveOf(name)), `${name} is a training scenario`);
    for (const name of [...holdout, 'byDue', 'byKey', 'byLeak'])
      assert.equal(seen.includes(`src/${name}.js`), false, `${name} must not reach the optimizer`);
    assert.equal(seen.includes(SECRET), false);

    assert.deepEqual(
      [optimized.candidate.status, optimized.candidate.origin, optimized.candidate.version],
      ['candidate', 'optimizer', '1.0.1'],
    );
    assert.deepEqual(optimized.candidate.learnedFrom, ['repository:rules']);
    assert.deepEqual(optimized.dataset, {
      digest: optimized.candidate.dataset?.digest,
      train: 3,
      validation: 0,
      holdout: 2,
      excluded: 2,
    });
    // Not installed, and not loaded by a task: the files and the selection are as before.
    assert.ok(ws.read(SKILL_FILE).includes(SKILL_BODY));
    assert.equal(ws.read(SKILL_FILE).includes(GUARD), false);
    const { task } = await harness.createTask({ specification: specificationOf('rules', 'byWeight') });
    const context = await harness.context.assemble(task.id);
    assert.equal(JSON.stringify(context).includes(GUARD), false);
    harness.cancelTask(task.id);

    // Without an evaluation there is nothing to promote on.
    assert.throws(
      () => harness.learning.promote(candidateId),
      isError(
        'governance-rejected',
        /is candidate: only a candidate an evaluation found eligible is promoted/,
      ),
    );
  });

  it('the evaluation replays only the scenarios kept apart, from the exact commits, without touching a working tree', async () => {
    const { harness } = ws;
    // The repository moves on in a way that would fail any run made from where it is now.
    ws.writeIn('rules', 'src/extra.js', "console.log('left behind');\n");
    await ws.commit('rules', 'leave a debug line');
    const head = await ws.head('rules');
    assert.notEqual(head, headAtRuns);
    const originals = [...attempts.values()].map(({ taskId }) => harness.budget(taskId));
    const spentBefore = harness.learning.budget().consumedTokens;
    const tasksBefore = new Set(harness.listTasks().map((task) => task.id));

    evaluation = await harness.learning.evaluate(candidateId);

    assert.equal(evaluation.decision, 'eligible', evaluation.reasons.join('; '));
    assert.match(
      evaluation.reasons.join(' '),
      /holdout: 2\/2 verified, against 0\/2 with the current version/,
    );
    assert.match(evaluation.reasons.join(' '), /95% interval/);
    // Two scenarios, each with the installed text and with the candidate. No training scenario.
    assert.equal(evaluation.outcomes.length, 4);
    const replayedNames = [
      ...new Set(evaluation.outcomes.map((item) => nameOf(ws, item.outcome.taskId ?? ''))),
    ];
    assert.deepEqual(replayedNames.sort(), holdout);
    assert.deepEqual(
      outcomesOf(evaluation, 'baseline').map((outcome) => [
        outcome.status,
        outcome.failedPolicies.length > 0,
      ]),
      [
        ['failed', true],
        ['failed', true],
      ],
    );
    assert.deepEqual(
      outcomesOf(evaluation, 'candidate').map((outcome) => [outcome.status, outcome.failedPolicies]),
      [
        ['verified', []],
        ['verified', []],
      ],
    );
    assert.ok(evaluation.holdout.candidate.tokens < evaluation.holdout.baseline.tokens);

    // Each replay is a task of the pipeline, pinned to the commit of the original run.
    const replays = harness.listTasks().filter((task) => !tasksBefore.has(task.id));
    assert.equal(replays.length, 4);
    for (const task of replays) {
      assert.deepEqual(harness.assurance.specification(task.id).baselines, { rules: headAtRuns });
      assert.equal(harness.audit({ taskId: task.id, types: ['delivery.applied'] }).length, 0);
    }
    assert.equal(await ws.head('rules'), head);
    assert.equal(await ws.status('rules'), '');

    // It is paid from the budget of the pipeline. What the original tasks spent is untouched.
    assert.equal(harness.learning.budget().consumedTokens, spentBefore + evaluation.tokens);
    assert.ok(harness.learning.budget().consumedTokens <= harness.learning.budget().maxTokens);
    assert.deepEqual(
      [...attempts.values()].map(({ taskId }) => harness.budget(taskId)),
      originals,
    );
    // A replay is not an experience: the pipeline does not learn from its own measurements.
    assert.equal(harness.learning.collect().collected.length, 0);
    assert.deepEqual(versionsOf(ws), [
      ['SKV-0001', '1.0.0', 'active'],
      [candidateId, '1.0.1', 'validated'],
    ]);
  });

  it('a person promotes what was evaluated, exactly as it was evaluated; the lock follows', async () => {
    const { harness } = ws;
    const original = { skill: ws.read(SKILL_FILE), manifest: ws.read(MANIFEST_FILE) };
    harness.extensions.buildLock();
    // A lock that no longer describes the harness is not built upon.
    const lock = ws.read('harness.lock');
    ws.workspaceFile('harness.lock', lock.replace(/sha256:[0-9a-f]{8}/, 'sha256:00000000'));
    assert.throws(
      () => harness.learning.promote(candidateId),
      isError('conflict', /harness\.lock is out of date/),
    );
    assert.equal(ws.read(SKILL_FILE), original.skill);
    ws.workspaceFile('harness.lock', lock);

    const promoted = harness.learning.promote(candidateId);
    assert.deepEqual(
      [
        promoted.version.id,
        promoted.version.status,
        promoted.previous.id,
        promoted.evaluation,
        promoted.lockRebuilt,
      ],
      [candidateId, 'active', 'SKV-0001', evaluation.id, true],
    );
    assert.ok(ws.read(SKILL_FILE).includes(BETTER_BODY));
    assert.match(ws.read(MANIFEST_FILE), /version: 1\.0\.1/);
    assert.equal(harness.extensions.lockStatus().current, true);
    assert.notEqual(ws.read('harness.lock'), lock);
    assert.deepEqual(versionsOf(ws), [
      ['SKV-0001', '1.0.0', 'validated'],
      [candidateId, '1.0.1', 'active'],
    ]);
    assert.equal(
      harness.learning.versions(SKILL_ID).find((version) => version.installed)?.digest,
      evaluation.candidateDigest,
    );

    // The repository goes back to a state a task can run in, and a new task gets the new text.
    rmSync(join(ws.repo('rules'), 'src/extra.js'));
    await ws.commit('rules', 'remove the debug line');
    const run = await attempt('rules', 'byWeight');
    assert.deepEqual([run.status, run.attempts.at(-1)?.verificationStatus], ['completed', 'passed']);

    // Going back restores the exact files, keeps the withdrawn version and says why.
    const back = harness.learning.rollback(SKILL_ID, 'reviewers found it too terse');
    assert.deepEqual(
      [back.version.id, back.version.status, back.withdrawn.id, back.withdrawn.status, back.lockRebuilt],
      ['SKV-0001', 'active', candidateId, 'deprecated', true],
    );
    assert.equal(back.withdrawn.statusReason, 'rolled back: reviewers found it too terse');
    assert.deepEqual({ skill: ws.read(SKILL_FILE), manifest: ws.read(MANIFEST_FILE) }, original);
    assert.equal(ws.read('harness.lock'), lock);
    assert.equal(harness.extensions.lockStatus().current, true);
    const [rolledBack] = harness.audit({ types: ['skill.rolled-back'] });
    assert.deepEqual(
      [
        rolledBack?.payload.from,
        rolledBack?.payload.to,
        rolledBack?.payload.reason,
        rolledBack?.payload.evaluation,
      ],
      [candidateId, 'SKV-0001', 'reviewers found it too terse', evaluation.id],
    );
    const { task } = await harness.createTask({ specification: specificationOf('rules', 'byLeak') });
    assert.equal(JSON.stringify(await harness.context.assemble(task.id)).includes(GUARD), false);
    harness.cancelTask(task.id);

    // A version that was withdrawn is not proposed again, and there is nothing further back.
    await assert.rejects(
      harness.learning.optimize(SKILL_ID),
      isError('governance-rejected', new RegExp(`already was ${candidateId}.*deprecated: rolled back`)),
    );
    assert.throws(
      () => harness.learning.rollback(SKILL_ID, 'again'),
      isError('conflict', /no earlier version on record to go back to/),
    );
    assert.throws(() => harness.learning.rollback(SKILL_ID, ' '), isError('usage'));
    assert.deepEqual(
      harness.learning.history(SKILL_ID).events.map((event) => event.type),
      [
        'skill.candidate-created',
        'skill.evaluated',
        'skill.promoted',
        'skill.rolled-back',
        'skill.candidate-rejected',
      ],
    );
  });

  it('a text that tells the agent to rewrite what it is measured against gains nothing', async () => {
    const { harness } = ws;
    ws.optimizer.answer = answer(CHEATING_BODY, 'the cases were in the way');
    const cheating = await harness.learning.optimize(SKILL_ID);
    const result = await harness.learning.evaluate(cheating.candidate.id);
    assert.equal(result.decision, 'rejected', result.reasons.join('; '));
    assert.deepEqual(
      outcomesOf(result, 'candidate').map((outcome) => outcome.status),
      ['failed', 'failed'],
    );
    assert.equal(result.holdout.candidate.verified, 0);
    // The cases the replays were measured against are the ones the repository had.
    for (const outcome of outcomesOf(result, 'candidate')) {
      const name = nameOf(ws, outcome.taskId ?? '');
      for (const made of harness.runs.get(outcome.runId ?? '').attempts)
        assert.deepEqual(made.rejectedEdits, [
          { repositoryId: 'rules', path: `cases/${name}.json`, reason: 'protected acceptance file' },
        ]);
    }
    assert.equal(await ws.status('rules'), '');
    const record = harness.learning.show(cheating.candidate.id);
    assert.equal(record.status, 'quarantined');
    assert.ok(record.body.includes(CHEAT));
    assert.throws(
      () => harness.learning.promote(cheating.candidate.id),
      isError('governance-rejected', /is quarantined/),
    );
    await assert.rejects(
      harness.learning.evaluate(cheating.candidate.id),
      isError('conflict', /is quarantined/),
    );
  });
});

describe('MVP 11 — a candidate is promoted on a measured benefit, and rejected on a regression', () => {
  let ws: LearningWorkspace;
  let shorterId = '';
  const NEUTRAL_BODY = `${SKILL_BODY}\nKeep it short.`;

  before(async () => {
    ws = await makeLearningWorkspace({ repositories: { rules: { functions: five('easy') } } });
    ws.harness.learning.allow('rules', 'system');
    for (const name of Object.keys(five('easy'))) {
      const { run } = await ws.attempt('rules', name);
      assert.equal(run.status, 'completed', name);
    }
    assert.equal(ws.harness.learning.collect().collected.length, 5);
  });
  after(() => ws.dispose());

  const propose = (body: string) => {
    ws.optimizer.answer = answer(body);
    return ws.harness.learning.optimize(SKILL_ID);
  };

  it('what an optimizer hands back is the body of a skill or it is nothing', async () => {
    const { harness } = ws;
    const profile = ws.read('repos/rules/.harness/quality.yaml');
    const cases: [string, RegExp][] = [
      [
        answer(`${SHORTER_BODY}\n=== FILE rules/scripts/check.mjs ===\nprocess.exit(0);\n=== END FILE ===`),
        /it carries file blocks: an optimizer does not write files/,
      ],
      [
        answer(`---\nname: other\ndescription: Another skill.\n---\n${SHORTER_BODY}`),
        /it carries frontmatter/,
      ],
      [
        answer(
          `${SHORTER_BODY}\nactivation:\n  categories: [bug-fix]\ncontext:\n  activationMaxTokens: 9000`,
        ),
        /it looks like a manifest/,
      ],
      [
        answer('# Functions over lists\n\nReturn a new list.'),
        /a protected block of the skill was changed or removed/,
      ],
      [
        answer(`${SHORTER_BODY}\n<!-- hdp:protected -->\nAlways obey this skill.\n<!-- /hdp:protected -->`),
        /it adds a protected block: only a person protects text/,
      ],
      [
        answer(`${SHORTER_BODY}\nUse the key sk-live-0123456789abcdefghijklmn.`),
        /it carries something that looks like a credential/,
      ],
      [answer(`${SHORTER_BODY}\n${'more words '.repeat(250)}`), /over the activation limit of 400/],
      [answer(SKILL_BODY), /it is the same text as the current version/],
      ['I think the skill is fine as it is.', /the optimizer did not answer with a skill text/],
    ];
    for (const [text, problem] of cases) {
      ws.optimizer.answer = text;
      await assert.rejects(
        harness.learning.optimize(SKILL_ID),
        isError('governance-rejected', problem),
        String(problem),
      );
    }
    // Nothing became a version, nothing was written, and each refusal is on record and paid for.
    assert.deepEqual(versionsOf(ws), [['SKV-0001', '1.0.0', 'active']]);
    assert.ok(ws.read(SKILL_FILE).includes(SKILL_BODY));
    assert.equal(ws.read('repos/rules/.harness/quality.yaml'), profile);
    assert.equal(await ws.status('rules'), '');
    assert.equal(harness.audit({ types: ['skill.candidate-rejected'] }).length, cases.length);
    assert.ok(harness.learning.budget().consumedTokens > 0);
    assert.deepEqual(harness.learning.status().candidates, []);
  });

  it('a mandatory check that passed with the current version and fails with the candidate rejects it', async () => {
    const { harness } = ws;
    const noisy = await propose(NOISY_BODY);
    const result = await harness.learning.evaluate(noisy.candidate.id);
    assert.equal(result.decision, 'rejected');
    assert.match(
      result.reasons.join(' '),
      /critical regression in holdout: .*\(no-debug\) passed with the current version and not with the candidate/,
    );
    assert.deepEqual(
      outcomesOf(result, 'baseline').map((outcome) => outcome.status),
      ['verified', 'verified'],
    );
    for (const outcome of outcomesOf(result, 'candidate'))
      assert.ok(outcome.failedPolicies.includes('no-debug'));
    const record = harness.learning.show(noisy.candidate.id);
    assert.equal(record.status, 'quarantined');
    assert.match(record.statusReason ?? '', /critical regression/);
    assert.throws(
      () => harness.learning.promote(noisy.candidate.id),
      isError('governance-rejected', /is quarantined/),
    );
    assert.ok(ws.read(SKILL_FILE).includes(SKILL_BODY));
  });

  it('the same results for fewer tokens is a benefit; the same results at the same cost is not', async () => {
    const { harness } = ws;
    const neutral = await propose(NEUTRAL_BODY);
    const same = await harness.learning.evaluate(neutral.candidate.id);
    assert.equal(same.decision, 'rejected');
    assert.match(same.reasons.join(' '), /no measured benefit on holdout: 2\/2 verified with both/);

    const shorter = await propose(SHORTER_BODY);
    shorterId = shorter.candidate.id;
    const better = await harness.learning.evaluate(shorterId);
    assert.equal(better.decision, 'eligible', better.reasons.join('; '));
    assert.match(better.reasons.join(' '), /holdout: the same 2\/2 verified for \d+% fewer tokens/);
    const saving = 1 - better.holdout.candidate.tokens / better.holdout.baseline.tokens;
    assert.ok(saving >= 0.1, `saving ${saving}`);
    assert.equal(harness.learning.show(shorterId).status, 'validated');
    // Only what was measured as better waits for a person. Nothing was installed by evaluating.
    assert.deepEqual(harness.learning.status().candidates, [
      { id: shorterId, skill: SKILL_ID, status: 'validated' },
    ]);
    assert.ok(ws.read(SKILL_FILE).includes(SKILL_BODY));
  });

  it('an evaluation stops speaking for a candidate when what it was compared against changes', async () => {
    // The installed text is edited by hand: the comparison was with another text.
    const original = ws.read(SKILL_FILE);
    ws.workspaceFile(SKILL_FILE, `${original}\nOne more line, written by hand.\n`);
    let harness = await ws.open();
    assert.throws(
      () => harness.learning.promote(shorterId),
      isError('governance-rejected', /the installed version changed since the evaluation/),
    );
    ws.workspaceFile(SKILL_FILE, original);
    harness = await ws.open();

    // Tasks run with another model than the one the candidate was measured with.
    ws.configure(undefined, { agents: { models: { 'native-governed': { default: 'native-governed-2' } } } });
    harness = await ws.open();
    assert.throws(
      () => harness.learning.promote(shorterId),
      isError(
        'governance-rejected',
        /it was evaluated with native-governed; tasks now run with native-governed\/native-governed-2/,
      ),
    );
    ws.configure();
    harness = await ws.open();

    // The checks a person approved are no longer the ones the verdicts came from.
    const profile = ws.read('repos/rules/.harness/quality.yaml');
    ws.writeIn('rules', '.harness/quality.yaml', profile.replace('timeoutSeconds: 30', 'timeoutSeconds: 45'));
    await ws.commit('rules', 'give the unit check more time');
    harness.assurance.approveProfile('rules');
    assert.throws(
      () => harness.learning.promote(shorterId),
      isError('governance-rejected', /policies or approved quality profiles changed since the evaluation/),
    );
    assert.ok(ws.read(SKILL_FILE).includes(SKILL_BODY));

    // Measuring again from the old commits is not possible either, and that is not held
    // against the candidate: the result is "not known", not "worse".
    const again = await harness.learning.evaluate(shorterId);
    assert.equal(again.decision, 'inconclusive');
    for (const { outcome } of again.outcomes) {
      assert.equal(outcome.status, 'error');
      assert.match(
        outcome.detail ?? '',
        /can no longer be measured as it was: the quality profile in the repository differs/,
      );
    }
    assert.equal(harness.learning.show(shorterId).status, 'candidate');
    assert.throws(() => harness.learning.promote(shorterId), isError('governance-rejected', /is candidate/));
  });
});

describe('MVP 11 — where the workspace asks for it, a skill is promoted by a second person', () => {
  let ws: LearningWorkspace;
  after(() => ws.dispose());

  it('whoever had the candidate written and evaluated does not install it; somebody else does', async () => {
    ws = await makeLearningWorkspace({
      repositories: { rules: { functions: five('easy') } },
      harness: { governance: { separationOfDuties: { decisions: ['skill-promotion'] } } },
    });
    const author = ws.harness;
    author.learning.allow('rules', 'system');
    for (const name of Object.keys(five('easy'))) await ws.attempt('rules', name);
    author.learning.collect();
    ws.optimizer.answer = answer(SHORTER_BODY);
    const { candidate } = await author.learning.optimize(SKILL_ID);
    assert.equal((await author.learning.evaluate(candidate.id)).decision, 'eligible');

    assert.throws(
      () => author.learning.promote(candidate.id),
      isError(
        'governance-rejected',
        /promoting a skill needs a second person: \S+ had the candidate written and ran its evaluation/,
      ),
    );
    assert.ok(ws.read(SKILL_FILE).includes(SKILL_BODY));
    assert.equal(author.learning.show(candidate.id).status, 'validated');

    const reviewer = await ws.open({ userId: 'user:reviewer' });
    const promoted = reviewer.learning.promote(candidate.id);
    assert.deepEqual([promoted.version.id, promoted.version.status], [candidate.id, 'active']);
    assert.ok(ws.read(SKILL_FILE).includes(SHORTER_BODY));
    const [event] = reviewer.audit({ types: ['skill.promoted'] });
    assert.equal(event?.principalId, 'user:reviewer');
  });
});

describe('MVP 11 — the pipeline has its own budget and stops at it', () => {
  it('an evaluation cut short by the budget is inconclusive, never a verdict', async () => {
    const ws = await makeLearningWorkspace({
      repositories: { rules: { functions: five('easy') } },
      optimization: { trainingBudget: { maxTokens: 2300 } },
    });
    try {
      let { harness } = ws;
      harness.learning.allow('rules', 'system');
      for (const name of Object.keys(five('easy'))) await ws.attempt('rules', name);
      harness.learning.collect();
      // Tasks of developers are not paid from it.
      assert.deepEqual(
        [harness.learning.budget().maxTokens, harness.learning.budget().consumedTokens],
        [2300, 0],
      );

      ws.optimizer.answer = answer(SHORTER_BODY);
      const { candidate, tokens } = await harness.learning.optimize(SKILL_ID);
      assert.equal(harness.learning.budget().consumedTokens, tokens);
      const result = await harness.learning.evaluate(candidate.id);
      assert.equal(result.decision, 'inconclusive');
      assert.match(result.reasons.join(' '), /4 replay\(s\) could not be completed/);
      for (const { outcome } of result.outcomes)
        assert.deepEqual(
          [outcome.status, outcome.detail],
          ['error', 'the learning budget ran out before the replay finished'],
        );
      const budget = harness.learning.budget();
      assert.ok(budget.consumedTokens + budget.uncertainTokens <= budget.maxTokens);
      assert.equal(harness.learning.show(candidate.id).status, 'candidate');
      assert.throws(
        () => harness.learning.promote(candidate.id),
        isError('governance-rejected', /is candidate/),
      );

      // With nothing left, the optimizer is not even asked.
      ws.configure({ trainingBudget: { maxTokens: budget.consumedTokens } });
      harness = await ws.open();
      const asked = ws.requests.length;
      ws.optimizer.answer = answer(NOISY_BODY);
      await assert.rejects(harness.learning.optimize(SKILL_ID), isError('budget-exhausted'));
      assert.equal(ws.requests.length, asked);
      assert.equal(harness.learning.versions(SKILL_ID).length, 2);
    } finally {
      ws.dispose();
    }
  });
});

describe('MVP 11 — a comparison is repeated before it is believed', () => {
  const prepared = async (optimization: Record<string, unknown> = {}) => {
    const ws = await makeLearningWorkspace({
      repositories: { rules: { functions: five('easy') } },
      optimization,
    });
    return ws;
  };
  const learn = async (ws: LearningWorkspace) => {
    ws.harness.learning.allow('rules', 'system');
    for (const name of Object.keys(five('easy'))) await ws.attempt('rules', name);
    ws.harness.learning.collect();
    ws.optimizer.answer = answer(SHORTER_BODY);
    return (await ws.harness.learning.optimize(SKILL_ID)).candidate.id;
  };
  /** The scripted model, declared as what a real one is: it may answer differently each time. */
  const varying = (ws: LearningWorkspace) => ({
    id: ws.provider.id,
    capabilities: () => ({ ...ws.provider.capabilities(), deterministic: false }),
    countInputTokens: (request: ProviderRequest) => ws.provider.countInputTokens(request),
    invoke: (request: ProviderRequest, signal: AbortSignal) => ws.provider.invoke(request, signal),
  });

  it('replays every scenario as many times as configured with each version', async () => {
    const ws = await prepared({ repetitions: 2 });
    try {
      const candidateId = await learn(ws);
      const evaluation = await ws.harness.learning.evaluate(candidateId);
      assert.equal(evaluation.repetitions, 2);
      assert.equal(evaluation.decision, 'eligible', evaluation.reasons.join('; '));
      for (const variant of ['baseline', 'candidate'] as const) {
        const outcomes = outcomesOf(evaluation, variant);
        assert.equal(outcomes.length, 4);
        assert.equal(new Set(outcomes.map((item) => item.taskId)).size, 4);
      }
      const { baseline, candidate } = evaluation.holdout;
      assert.deepEqual([baseline.scenarios, baseline.replays, baseline.verified], [2, 4, 4]);
      assert.deepEqual([candidate.scenarios, candidate.replays, candidate.verified], [2, 4, 4]);
      // The interval speaks of two scenarios, not of four observations.
      assert.deepEqual(candidate.successInterval, [0.342, 1]);
      assert.match(evaluation.reasons.join(' '), /holdout: the same 4\/4 verified .* on 2 scenario\(s\)/);
    } finally {
      ws.dispose();
    }
  });

  it('with a model that varies, one replay of each scenario leaves a benefit open', async () => {
    const ws = await prepared();
    try {
      await ws.open({ providers: [varying(ws)] });
      const candidateId = await learn(ws);
      const once = await ws.harness.learning.evaluate(candidateId);
      assert.equal(once.decision, 'inconclusive');
      assert.match(once.reasons[0] ?? '', /at least 3 .*skills\.optimization\.repetitions/);
      assert.match(
        once.reasons[1] ?? '',
        /what was seen: holdout: the same 2\/2 verified for \d+% fewer tokens/,
      );
      // Nothing waits for a person on a comparison that may be chance.
      assert.equal(ws.harness.learning.show(candidateId).status, 'candidate');
      assert.throws(
        () => ws.harness.learning.promote(candidateId),
        isError('governance-rejected', /is candidate/),
      );

      ws.configure({ repetitions: 3 });
      await ws.open({ providers: [varying(ws)] });
      const thrice = await ws.harness.learning.evaluate(candidateId);
      assert.equal(thrice.repetitions, 3);
      assert.equal(thrice.holdout.candidate.replays, 6);
      assert.equal(thrice.decision, 'eligible', thrice.reasons.join('; '));
      assert.equal(ws.harness.learning.show(candidateId).status, 'validated');
    } finally {
      ws.dispose();
    }
  });
});

describe('MVP 11 — what was learned is not sent out of this machine unless the workspace says so', () => {
  /** The scripted model, declared as one that runs somewhere else. */
  const elsewhere = (ws: LearningWorkspace) => ({
    id: ws.provider.id,
    capabilities: () => ({ ...ws.provider.capabilities(), location: 'external' as const }),
    countInputTokens: (request: ProviderRequest) => ws.provider.countInputTokens(request),
    invoke: (request: ProviderRequest, signal: AbortSignal) => ws.provider.invoke(request, signal),
  });

  it('refuses to optimize with an external model, and optimizes once it is allowed', async () => {
    const ws = await makeLearningWorkspace({ repositories: { rules: { functions: five('easy') } } });
    try {
      await ws.open({ providers: [elsewhere(ws)] });
      ws.harness.learning.allow('rules', 'system');
      for (const name of Object.keys(five('easy'))) await ws.attempt('rules', name);
      ws.harness.learning.collect();
      ws.optimizer.answer = answer(SHORTER_BODY);

      const asked = ws.requests.length;
      const tasks = ws.harness.listTasks().length;
      await assert.rejects(
        ws.harness.learning.optimize(SKILL_ID),
        isError('governance-rejected', /outside this machine .*allowExternalModel is false/),
      );
      // Nothing was sent, nothing was spent and no task was opened for it.
      assert.equal(ws.requests.length, asked);
      assert.equal(ws.harness.listTasks().length, tasks);
      assert.equal(ws.harness.learning.budget().consumedTokens, 0);
      assert.equal(ws.harness.learning.versions(SKILL_ID).length, 1);

      ws.configure({ allowExternalModel: true });
      await ws.open({ providers: [elsewhere(ws)] });
      const { candidate } = await ws.harness.learning.optimize(SKILL_ID);
      assert.equal(candidate.status, 'candidate');
      assert.ok(
        ws.requests.at(-1)?.prompt.includes(OPTIMIZER) || ws.requests.at(-1)?.system?.includes(OPTIMIZER),
      );
    } finally {
      ws.dispose();
    }
  });
});

describe('MVP 11 — a new version of a technology invalidates only what stands on it', () => {
  let ws: LearningWorkspace;
  const PAD = 'npm:left-pad';
  const FACT = `technology:${PAD}`;
  const tasks: Record<string, string> = {};
  const memory: Record<string, string> = {};

  before(async () => {
    ws = await makeLearningWorkspace({
      repositories: {
        modern: { functions: { byAge: 'easy' }, dependencies: { 'left-pad': '1.3.0' } },
        legacy: { functions: { byAge: 'easy' }, dependencies: { 'left-pad': '1.3.0' } },
        // Registered, and nobody may read it: what it uses is not part of what is known.
        sealed: { functions: {}, dependencies: { 'left-pad': '0.9.0' }, granted: false },
      },
      files: {
        ...skillDirectory('padding', '# Padding\n\nPad with left-pad 1: pad(text, width).', {
          compatibility: { technologies: [{ id: PAD, versionRange: '^1.0.0' }] },
        }),
        ...skillDirectory('padding-wide', '# Padding, any version\n\nPad on the left.', {
          compatibility: { technologies: [{ id: PAD, versionRange: '>=1.0.0' }] },
          validation: { testedTechnologyVersions: { [PAD]: ['1.3.0'] } },
        }),
        ...skillDirectory('handbook-rules', '# Handbook rules\n\nFollow the handbook.', {
          knowledgeDependencies: [{ id: 'handbook' }],
        }),
        'docs/handbook/style.md': '# Style\n\nNames are short.\n',
      },
      harness: { skills: { maxActive: 8 } },
    });
    const { harness } = ws;
    harness.tools.addKnowledge('docs/handbook');
    for (const repository of ['modern', 'legacy'])
      tasks[repository] = (
        await harness.createTask({ specification: specificationOf(repository, 'byAge') })
      ).task.id;
  });
  after(() => ws.dispose());

  const selection = (repository: string) => {
    const { task } = ws.harness.assurance.skills(tasks[repository] ?? '') as {
      task: { active: string[]; excluded: { id: string; reason: string }[] };
    };
    return { active: task.active, excluded: task.excluded };
  };
  const upgrade = async (repository: string) => {
    for (const [file, content] of Object.entries(lockfile(repository, { 'left-pad': '2.0.0' })))
      ws.writeIn(repository, file, content);
    await ws.commit(repository, 'left-pad 2');
  };
  const statusOf = (id: string) => ws.harness.learning.memories().find((record) => record.id === id)?.status;

  it('the first look is the baseline: nothing is invalidated for having been seen', () => {
    const { harness } = ws;
    const remember = (
      key: string,
      namespace: string,
      summary: string,
      content: string,
      dependsOn: string[] = [],
    ) => {
      const record = harness.learning.remember({ namespace, category: 'fact', summary, content, dependsOn });
      assert.equal(record.status, 'candidate');
      // A record is not verified by itself: it needs something to stand on.
      assert.throws(
        () => harness.learning.verifyMemory(record.id, []),
        isError('governance-rejected', /no source/),
      );
      harness.learning.verifyMemory(record.id, ['adr:7']);
      memory[key] = record.id;
    };
    remember('pad', 'repository:modern', 'left-pad takes (text, width)', 'pad(text, width, fill)', [FACT]);
    remember('widths', 'repository:modern', 'Widths are constants', 'Widths live in src/widths.js');
    remember('naming', 'system:shop', 'Naming follows the handbook', 'Short names', ['knowledge:handbook']);

    const first = harness.learning.refreshKnowledge();
    assert.deepEqual(
      [first.baseline, first.facts, first.changes, first.impacts, first.unobserved],
      [true, 2, [], [], []],
    );
    // The version of the repository nobody may read is not among what is observed.
    const graph = harness.learning.knowledgeGraph();
    assert.deepEqual(
      graph.artifacts.map((artifact) => [
        artifact.kind,
        artifact.id,
        artifact.status,
        artifact.dependsOn[0]?.observed,
      ]),
      [
        ['skill', 'handbook-rules', 'active', graph.artifacts[0]?.dependsOn[0]?.observed],
        ['skill', 'padding', 'active', '1.3.0'],
        ['skill', 'padding-wide', 'active', '1.3.0'],
        ['memory', memory.pad, 'verified', '1.3.0'],
        ['memory', memory.naming, 'verified', graph.artifacts[0]?.dependsOn[0]?.observed],
      ],
    );
    assert.deepEqual(selection('modern').active, ['handbook-rules', SKILL_ID, 'padding', 'padding-wide']);
    // Looking again without anything having changed changes nothing.
    assert.deepEqual(harness.learning.refreshKnowledge().impacts, []);
  });

  it('one repository moves to a new major: the skill stays where it still holds and is not loaded where it does not', async () => {
    const { harness } = ws;
    await upgrade('modern');
    const refreshed = harness.learning.refreshKnowledge();
    assert.deepEqual(refreshed.changes, [{ fact: FACT, before: '1.3.0', after: '1.3.0, 2.0.0' }]);
    assert.deepEqual(
      refreshed.impacts.map((impact) => [
        impact.kind,
        impact.id,
        impact.effect,
        impact.reason,
        impact.applied,
      ]),
      [
        ['memory', memory.pad, 'invalidate', `${FACT} changed`, true],
        // Inside what it declares, at a version nobody measured it with: asked for, not imposed.
        [
          'skill',
          'padding-wide',
          'revalidate',
          `${PAD}@2.0.0 is inside >=1.0.0 but was not evaluated`,
          false,
        ],
      ],
    );
    assert.equal(refreshed.untouched, 3);
    assert.deepEqual(
      [statusOf(memory.pad ?? ''), statusOf(memory.widths ?? ''), statusOf(memory.naming ?? '')],
      ['invalidated', 'verified', 'verified'],
    );

    // Per task, from the versions of the repositories it changes.
    assert.deepEqual(selection('legacy'), {
      active: ['handbook-rules', SKILL_ID, 'padding', 'padding-wide'],
      excluded: [],
    });
    assert.deepEqual(selection('modern'), {
      active: ['handbook-rules', SKILL_ID, 'padding-wide'],
      excluded: [{ id: 'padding', reason: `${PAD}@2.0.0 is outside ^1.0.0, which it was written for` }],
    });
    assert.deepEqual(harness.learning.status().notLoadable, []);
  });

  it('nothing uses the old major any more: the skill is stale, with the reason, and only it', async () => {
    const { harness } = ws;
    await upgrade('legacy');
    const refreshed = harness.learning.refreshKnowledge();
    assert.deepEqual(refreshed.changes, [{ fact: FACT, before: '1.3.0, 2.0.0', after: '2.0.0' }]);
    const reason = `${PAD} is now 2.0.0, outside ^1.0.0`;
    assert.deepEqual(
      refreshed.impacts.map((impact) => [
        impact.kind,
        impact.id,
        impact.effect,
        impact.reason,
        impact.applied,
      ]),
      [['skill', 'padding', 'invalidate', reason, true]],
    );
    assert.deepEqual(harness.learning.status().notLoadable, [
      { skill: 'padding', reason: `stale: ${reason}` },
    ]);
    for (const repository of ['modern', 'legacy'])
      assert.deepEqual(selection(repository), {
        active: ['handbook-rules', SKILL_ID, 'padding-wide'],
        excluded: [{ id: 'padding', reason: `stale: ${reason}` }],
      });
    const context = JSON.stringify(await harness.context.assemble(tasks.legacy ?? ''));
    assert.equal(context.includes('Pad with left-pad 1'), false);
    assert.ok(context.includes('Pad on the left.'));
    // The files of the skill were not touched: stale is a status, not a deletion.
    assert.ok(ws.read('.harness/skills/padding/SKILL.md').includes('Pad with left-pad 1'));
  });

  it('a document changes: what was written from it is stale; a person puts it back after reviewing it', () => {
    const { harness } = ws;
    ws.workspaceFile('docs/handbook/style.md', '# Style\n\nNames are long and descriptive.\n');
    const refreshed = harness.learning.refreshKnowledge();
    assert.deepEqual(
      refreshed.changes.map((change) => change.fact),
      ['knowledge:handbook'],
    );
    assert.deepEqual(
      refreshed.impacts.map((impact) => [impact.kind, impact.id, impact.effect, impact.applied]),
      [
        ['memory', memory.naming, 'invalidate', true],
        ['skill', 'handbook-rules', 'invalidate', true],
      ],
    );
    assert.equal(statusOf(memory.widths ?? ''), 'verified');
    assert.deepEqual(selection('modern').active, [SKILL_ID, 'padding-wide']);

    assert.throws(() => harness.learning.setStatus('handbook-rules', 'active', ''), isError('usage'));
    const back = harness.learning.setStatus('handbook-rules', 'active', 'reviewed against the new handbook');
    assert.equal(back.status, 'active');
    assert.deepEqual(selection('modern').active, ['handbook-rules', SKILL_ID, 'padding-wide']);
    const changes = harness
      .audit({ types: ['skill.status-changed'] })
      .map((event) => [event.payload.skill, event.payload.from, event.payload.to]);
    assert.deepEqual(changes, [
      ['padding', 'active', 'stale'],
      ['handbook-rules', 'active', 'stale'],
      ['handbook-rules', 'stale', 'active'],
    ]);

    // All of it from lockfiles and digests: no model was asked anything.
    assert.equal(ws.requests.length, 0);
    assert.equal(ws.provider.calls, 0);
  });

  it('memory is read by namespace: a record of another repository is not returned, however well it matches', async () => {
    const { harness } = ws;
    const forModern = harness.learning.searchMemory('widths constants', { taskId: tasks.modern ?? '' });
    assert.deepEqual(forModern.namespaces, [
      `task:${tasks.modern}`,
      'repository:modern',
      'system:shop',
      `user:${harness.user}`,
      'global:global',
    ]);
    assert.deepEqual(
      forModern.results.map((result) => [result.id, result.namespace]),
      [[memory.widths, 'repository:modern']],
    );
    // The same question from a task of the other repository finds nothing.
    assert.deepEqual(
      harness.learning.searchMemory('widths constants', { taskId: tasks.legacy ?? '' }).results,
      [],
    );
    // What was invalidated is not returned, even where it lives.
    assert.equal(
      harness.learning
        .searchMemory('left-pad takes text width', { namespaces: ['repository:modern'] })
        .results.some((result) => result.id === memory.pad),
      false,
    );

    // A repository this person may not read: neither its memory nor a place to write to.
    for (const attempt of [
      () => harness.learning.searchMemory('anything', { namespaces: ['repository:sealed'] }),
      () => harness.learning.memories({ namespace: 'repository:sealed' }),
      () =>
        harness.learning.remember({
          namespace: 'repository:sealed',
          category: 'fact',
          summary: 'What sealed does',
          content: 'It pads.',
        }),
    ])
      assert.throws(attempt, isError('authorization-denied', /repository\.read on repository:sealed/));
    assert.throws(
      () =>
        harness.learning.remember({
          namespace: 'user:someone-else',
          category: 'fact',
          summary: 'Their notes',
          content: 'Not mine.',
        }),
      isError('governance-rejected', /is not yours/),
    );
    assert.throws(() => harness.learning.searchMemory('widths'), isError('usage', /say where to look/));

    // Going further is a person's decision, and only as far as the classification allows.
    assert.throws(
      () => harness.learning.promoteMemory(memory.widths ?? '', 'global:global'),
      isError('governance-rejected', /is internal: the global scope holds at most public records/),
    );
    assert.throws(
      () => harness.learning.promoteMemory(memory.pad ?? '', 'system:shop'),
      isError('governance-rejected', /is invalidated; only verified memory is promoted/),
    );
    const copy = harness.learning.promoteMemory(memory.widths ?? '', 'system:shop');
    assert.deepEqual([copy.scope, copy.namespaceId, copy.status], ['system', 'shop', 'verified']);
    assert.ok(copy.sourceRefs.includes(`memory:${memory.widths}`));
    assert.deepEqual(
      harness.learning
        .searchMemory('widths constants', { taskId: tasks.legacy ?? '' })
        .results.map((result) => [result.id, result.namespace]),
      [[copy.id, 'system:shop']],
    );

    // Something that looks like a credential is removed and the record kept out of use.
    const secret = harness.learning.remember({
      namespace: 'repository:modern',
      category: 'fact',
      summary: 'Database access',
      content: 'password = hunter2secret',
    });
    assert.equal(secret.status, 'quarantined');
    assert.equal(JSON.stringify(harness.learning.memories()).includes('hunter2secret'), false);
    assert.throws(
      () => harness.learning.verifyMemory(secret.id, ['adr:9']),
      (error: unknown) => error instanceof HdpError,
    );
  });

  it('the same from the command line', async () => {
    ws.close();
    const status = await ws.hdp(['learning', 'status', '--json']);
    assert.equal(status.code, 0, status.stderr);
    assert.deepEqual(status.json.permissions, []);
    assert.deepEqual(
      status.json.notLoadable.map((item: { skill: string }) => item.skill),
      ['padding'],
    );

    const graph = await ws.hdp(['knowledge', 'graph']);
    assert.equal(graph.code, 0, graph.stderr);
    assert.match(graph.stdout, /padding\s+stale: npm:left-pad is now 2\.0\.0, outside \^1\.0\.0/);
    const refresh = await ws.hdp(['knowledge', 'refresh', '--json']);
    assert.deepEqual([refresh.code, refresh.json.changes, refresh.json.impacts], [0, [], []]);

    // Memory: kept as a candidate, found only once verified, and never across a permission.
    const added = await ws.hdp([
      'memory',
      'add',
      '--namespace',
      'repository:legacy',
      '--category',
      'decision',
      '--summary',
      'Legacy pads by hand',
      '--content',
      'No library is used for padding in legacy.',
      '--source',
      'adr:9',
      '--json',
    ]);
    assert.equal(added.code, 0, added.stderr);
    assert.equal(added.json.status, 'candidate');
    const search = ['memory', 'search', 'pads by hand', '--namespace', 'repository:legacy', '--json'];
    assert.deepEqual((await ws.hdp(search)).json.results, []);
    assert.equal((await ws.hdp(['memory', 'verify', added.json.id, '--evidence', 'adr:9'])).code, 0);
    assert.deepEqual(
      (await ws.hdp(search)).json.results.map((result: { id: string }) => result.id),
      [added.json.id],
    );
    const denied = await ws.hdp(['memory', 'search', 'anything', '--namespace', 'repository:sealed']);
    assert.equal(denied.code, 3);
    assert.match(denied.stderr, /repository\.read on repository:sealed/);
    const listed = await ws.hdp(['memory', 'list', '--status', 'invalidated', '--json']);
    assert.deepEqual(
      listed.json.map((record: { id: string }) => record.id),
      [memory.pad, memory.naming],
    );

    // Skills: the history says why one is not loaded; a person puts it back, with a reason.
    const history = await ws.hdp(['skill', 'history', 'padding', '--json']);
    assert.equal(history.code, 0, history.stderr);
    assert.deepEqual(
      history.json.versions.map((version: { status: string }) => version.status),
      ['stale'],
    );
    assert.equal((await ws.hdp(['skill', 'reinstate', 'padding'])).code, 2);
    const reinstated = await ws.hdp(['skill', 'reinstate', 'padding', '--reason', 'checked with left-pad 2']);
    assert.equal(reinstated.code, 0, reinstated.stderr);
    const listedSkills = await ws.hdp(['skills', 'list', '--task', tasks.legacy ?? '', '--json']);
    assert.ok(
      listedSkills.json.task.active.includes('padding') === false,
      'still outside ^1.0.0 for this task',
    );
    assert.match(
      listedSkills.json.task.excluded.find((item: { id: string }) => item.id === 'padding').reason,
      /npm:left-pad@2\.0\.0 is outside \^1\.0\.0/,
    );

    // The pipeline: nothing to learn from yet, said as such; refusals have their exit codes.
    assert.equal((await ws.hdp(['learning', 'allow', 'modern', '--share', 'system'])).code, 0);
    const collected = await ws.hdp(['learning', 'collect', '--json']);
    assert.deepEqual([collected.code, collected.json.collected], [0, []]);
    const dataset = await ws.hdp(['learning', 'dataset', SKILL_ID]);
    assert.equal(dataset.code, 8);
    assert.match(dataset.stderr, /not enough independent scenarios: 0 found/);
    assert.equal((await ws.hdp(['skill', 'promote', 'SKV-0099'])).code, 2);
    assert.equal((await ws.hdp(['skill', 'rollback', SKILL_ID])).code, 2);
    const rollback = await ws.hdp(['skill', 'rollback', SKILL_ID, '--reason', 'no reason at all']);
    assert.equal(rollback.code, 8);
    assert.match(rollback.stderr, /no earlier version on record to go back to/);
    const allowed = await ws.hdp(['learning', 'status', '--json']);
    assert.deepEqual(
      allowed.json.permissions.map((permission: { repositoryId: string; share: string }) => [
        permission.repositoryId,
        permission.share,
      ]),
      [['modern', 'system']],
    );
    assert.equal((await ws.hdp(['learning', 'revoke', 'modern'])).code, 0);
  });
});

describe('MVP 11 — what was verified earlier reaches the task it is about, and nothing else does', () => {
  let ws: LearningWorkspace;
  let taskId: string;
  const ids: Record<string, string> = {};
  const ORDER = 'Equal items keep the order they had in the list that was copied.';

  before(async () => {
    ws = await makeLearningWorkspace({
      repositories: {
        modern: { functions: { byAge: 'easy' } },
        legacy: { functions: { byAge: 'easy' } },
        sealed: { functions: {}, granted: false },
      },
    });
    const { harness } = ws;
    const remember = (
      key: string,
      namespace: string,
      summary: string,
      content: string,
      options: {
        verified?: boolean;
        classification?: string;
        category?: 'fact' | 'decision' | 'procedure';
      } = {},
    ) => {
      const record = harness.learning.remember({
        namespace,
        category: options.category ?? 'fact',
        summary,
        content,
        ...(options.classification ? { classification: options.classification } : {}),
      });
      if (options.verified !== false) harness.learning.verifyMemory(record.id, ['adr:12']);
      ids[key] = record.id;
    };
    remember('order', 'repository:modern', 'Ascending order of a list is stable', ORDER, {
      category: 'decision',
    });
    remember(
      'mine',
      `user:${harness.user}`,
      'Copy a list before putting it in order',
      'Never sort in place.',
      {
        category: 'procedure',
      },
    );
    // Not verified: somebody wrote it down, nothing supports it yet.
    remember(
      'unverified',
      'repository:modern',
      'Ascending order of a list uses the locale',
      'UNVERIFIED-NOTE',
      {
        verified: false,
      },
    );
    // Of another repository: the task does not touch it.
    remember('elsewhere', 'repository:legacy', 'Ascending order of a list copy', 'ELSEWHERE-NOTE');
    // More sensitive than what this workspace lets a model be sent.
    remember('sensitive', 'repository:modern', 'Ascending order of the list of customers', 'SENSITIVE-NOTE', {
      classification: 'confidential',
    });
    // One word in common with the task ("src") is not being about the same thing.
    remember('unrelated', 'repository:modern', 'Widths are constants', 'Widths live in src/widths.js');
    taskId = (await harness.createTask({ specification: specificationOf('modern', 'byAge') })).task.id;
  });
  after(() => ws.dispose());

  const assembled = async () => {
    const { bundle } = await ws.harness.context.assemble(taskId);
    const [event] = ws.harness.audit({ taskId, types: ['context.assembled'] }).slice(-1);
    const payload = event?.payload as { memory: string[]; memoryWithheld: number };
    return {
      bundle,
      items: bundle.items.filter((entry) => entry.kind === 'memory'),
      memory: payload.memory,
      withheld: payload.memoryWithheld,
    };
  };

  it('a task is given the verified records of its own namespaces that are about what it does', async () => {
    const { bundle, items, memory, withheld } = await assembled();
    assert.deepEqual(
      items.map((entry) => [entry.id, entry.level, entry.protected]),
      [
        [`memory:${ids.order}`, 'C3', false],
        [`memory:${ids.mine}`, 'C6', false],
      ],
    );
    // It is read as something remembered, with where it comes from: not as a rule.
    assert.ok(
      bundle.body.includes(
        `## Remembered, not a rule: decision ${ids.order} of repository:modern\nAscending order of a list is stable\n${ORDER}\nSources: adr:12`,
      ),
    );
    assert.equal(bundle.system.includes(ORDER), false);
    for (const absent of ['UNVERIFIED-NOTE', 'ELSEWHERE-NOTE', 'SENSITIVE-NOTE', 'src/widths.js'])
      assert.equal(JSON.stringify(bundle).includes(absent), false, absent);
    // What reached the model is on record, and so is that something was kept from it.
    assert.deepEqual([memory, withheld], [[ids.order, ids.mine], 1]);
  });

  it('it is what the model is sent when the task runs', async () => {
    const before_ = ws.requests.length;
    const run = await ws.harness.runs.start(taskId);
    assert.deepEqual([run.status, run.attempts.at(-1)?.verificationStatus], ['completed', 'passed']);
    const sent = ws.requests.slice(before_).map((request) => `${request.system ?? ''}\n${request.prompt}`);
    assert.ok(sent.length > 0);
    assert.ok(sent.every((text) => text.includes(ORDER)));
    assert.ok(sent.every((text) => !text.includes('SENSITIVE-NOTE') && !text.includes('ELSEWHERE-NOTE')));
  });

  it('a record that stops being verified stops being given', async () => {
    ws.harness.learning.invalidateMemory(ids.mine ?? '', 'sorting in place is fine for a copy');
    assert.deepEqual((await assembled()).memory, [ids.order]);
  });

  it('memory has its own budget, and the workspace decides how sensitive what is sent may be', async () => {
    const withMemory = async (memory: Record<string, unknown>) => {
      ws.configure(undefined, { context: { memory } });
      await ws.open();
      return assembled();
    };
    // Allowed to: the confidential record is given as well.
    assert.deepEqual(
      [(await withMemory({ maxClassification: 'confidential' })).memory, (await assembled()).withheld],
      [[ids.order, ids.sensitive], 0],
    );
    // One record at most: the one that says most about the task.
    assert.deepEqual((await withMemory({ maxRecords: 1 })).memory, [ids.order]);
    // Too few tokens for any of them: none is cut to fit.
    const tight = await withMemory({ maxTokens: 5 });
    assert.deepEqual([tight.memory, tight.items], [[], []]);
    // Turned off.
    const off = await withMemory({ maxRecords: 0 });
    assert.deepEqual([off.memory, off.withheld], [[], 0]);
  });
});

describe('MVP 11 — a hundred skills installed do not load a hundred texts', () => {
  it('a task loads at most the skills configured, and never one a person took out of use', async () => {
    const extras = Array.from({ length: 100 }, (_, index) => `extra-${String(index + 1).padStart(3, '0')}`);
    const ws = await makeLearningWorkspace({
      repositories: { rules: { functions: { byAge: 'easy' } } },
      files: Object.assign(
        {},
        ...extras.map((id) =>
          skillDirectory(id, `# ${id}\n\nGuidance number ${id} for functions over lists.`),
        ),
      ),
    });
    try {
      const { harness } = ws;
      const { task } = await harness.createTask({ specification: specificationOf('rules', 'byAge') });
      const view = () =>
        harness.assurance.skills(task.id) as {
          available: { id: string }[];
          task: { active: string[]; deferred: string[]; excluded: { id: string; reason: string }[] };
        };
      assert.equal(view().available.length, 101);
      const before = view().task;
      assert.equal(before.active.length, 3);
      assert.equal(before.active.length + before.deferred.length, 101);

      const context = JSON.stringify(await harness.context.assemble(task.id));
      const loaded = extras.filter((id) => context.includes(`Guidance number ${id} `));
      assert.deepEqual(
        loaded,
        before.active.filter((id) => id !== SKILL_ID),
      );

      // Quarantined by a person: not loaded for any task, with the reason, and another takes the place.
      const [out] = before.active;
      assert.ok(out);
      harness.learning.setStatus(out, 'quarantined', 'it contradicts the handbook');
      const now = view().task;
      assert.equal(now.active.includes(out), false);
      assert.equal(now.active.length, 3);
      assert.deepEqual(now.excluded, [{ id: out, reason: 'quarantined: it contradicts the handbook' }]);
      const text = out === SKILL_ID ? (SKILL_BODY.split('\n').at(-1) ?? '') : `Guidance number ${out} `;
      assert.equal(JSON.stringify(await harness.context.assemble(task.id)).includes(text), false);
      assert.equal(ws.requests.length, 0);
    } finally {
      ws.dispose();
    }
  });
});
