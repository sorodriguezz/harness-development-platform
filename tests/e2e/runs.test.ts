// Definition of Done of MVP 6 (spec §23.2): direct tasks trigger no planning; a repeated
// failure stops or escalates; an interrupted run resumes with its ledger and evidence;
// approval is requested only after the applicable checks; a verifier failure is never
// confused with success; an external adapter declares no guarantee it does not support.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeAdapter } from '../../adapters/agents/claude-code/index.ts';
import { CODEX_CALL_OVERHEAD, CodexAdapter } from '../../adapters/agents/codex/index.ts';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { HdpError, type ModelProvider, type ProviderRequest } from '../../core/contracts/index.ts';
import { loadSpecification, type TaskSpecification } from '../../engineering/specifications/index.ts';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { cleanup, git, runCli, spawnCli, tempDir } from '../support/workspace.ts';

const FIXTURE = fileURLToPath(new URL('../../fixtures/scheduling', import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL('../support/fake-claude.ts', import.meta.url));
const FAKE_CODEX = fileURLToPath(new URL('../support/fake-codex.ts', import.meta.url));
const TARGET = 'src/domain/interval.ts';
const CORRECT = readFileSync(join(FIXTURE, TARGET), 'utf8');
const GOOD = 'a.start < b.end && b.start < a.end';
const variant = (condition: string, note = '') => CORRECT.replace(GOOD, condition) + note;
/** The seeded defect: closed intervals, so adjacent reservations collide. */
const BUGGY = variant('a.start <= b.end && b.start <= a.end');
const WRONG_A = variant('a.start <= b.end && b.start < a.end');
const WRONG_B = variant('a.start < b.end && b.start <= a.end');

const reply = (files: Record<string, string>, summary = 'changed the comparison') =>
  `${Object.entries(files)
    .map(([path, content]) => `=== FILE ${path} ===\n${content.trimEnd()}\n=== END FILE ===`)
    .join('\n')}\nSUMMARY: ${summary}`;
const fix = (content: string) => reply({ [`scheduling/${TARGET}`]: content });

interface Options {
  /** Replies of the model, in order; the last one repeats. A function sees each request. */
  replies?: string[] | ((request: ProviderRequest, call: number) => string);
  risk?: 'low' | 'high';
  category?: TaskSpecification['category'];
  maxTokens?: number;
  harnessYaml?: string;
  profile?: (yaml: string) => string;
  approveProfile?: boolean;
  baseline?: string;
  extraProviders?: ModelProvider[];
}

async function scheduling(options: Options = {}) {
  const parent = tempDir('hdp-run-');
  const stateDir = tempDir('hdp-state-');
  const root = join(parent, 'scheduling');
  cpSync(FIXTURE, root, { recursive: true });
  writeFileSync(join(root, TARGET), options.baseline ?? BUGGY);
  if (options.harnessYaml) writeFileSync(join(root, 'harness.yaml'), options.harnessYaml);
  if (options.profile) {
    const path = join(root, '.harness/quality.yaml');
    writeFileSync(path, options.profile(readFileSync(path, 'utf8')));
  }
  await git(root, 'init', '-q', '-b', 'main');
  await git(root, 'add', '-A');
  await git(root, 'commit', '-q', '-m', 'baseline with the defect');

  const requests: ProviderRequest[] = [];
  const provider = new NativeGovernedProvider({
    respond: (request) => {
      requests.push(request);
      const { replies } = options;
      if (typeof replies === 'function') return replies(request, requests.length);
      return replies?.[Math.min(requests.length, replies.length) - 1] ?? fix(CORRECT);
    },
  });
  const env = { ...process.env, HDP_STATE_DIR: stateDir };
  const harness = await createHarness({
    cwd: root,
    env,
    providers: [provider, ...(options.extraProviders ?? [])],
  });
  harness.grantRepositoryAccess('scheduling', ['write', 'index']);
  if (options.approveProfile ?? true) harness.assurance.approveProfile('scheduling');

  const base = loadSpecification(join(root, 'spec.yaml'));
  const risk = options.risk ?? 'low';
  const specification: TaskSpecification = {
    ...base,
    risk,
    category: options.category ?? 'bugfix',
    // At low risk the profile does not require mutation, so the criterion does not ask for it.
    acceptance: base.acceptance.map((criterion) =>
      risk === 'low'
        ? { ...criterion, verification: criterion.verification.filter((item) => item !== 'mutation') }
        : criterion,
    ),
  };
  const { task } = await harness.createTask({
    specification,
    ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
  });
  return {
    harness,
    provider,
    requests,
    root,
    parent,
    stateDir,
    env,
    taskId: task.id,
    run: () => harness.runs.start(task.id),
    dispose: () => {
      try {
        harness.close();
      } catch {
        // already closed
      }
      cleanup(parent, stateDir);
    },
  };
}

type Context = Awaited<ReturnType<typeof scheduling>>;

async function using(options: Options, body: (context: Context) => Promise<void>) {
  const context = await scheduling(options);
  try {
    await body(context);
  } finally {
    context.dispose();
  }
}

describe('a direct task', () => {
  it('is implemented and verified without a plan, in an isolated copy', () =>
    using({}, async ({ run, harness, requests, root, taskId }) => {
      const result = await run();
      assert.deepEqual(
        [result.status, result.stopReason, result.attempts.length],
        ['completed', 'verified', 1],
      );
      assert.equal(result.strategy.mode, 'direct');
      assert.equal(result.plan, undefined);
      // One model call in total: no planning, no reflection, no second agent (H-009, ECO-002).
      assert.equal(requests.length, 1);
      assert.deepEqual(
        harness.usage('phase', taskId).map((row) => [row.key, row.modelCalls]),
        [['resolution', 1]],
      );
      const types = harness.audit({ taskId }).map((event) => event.type);
      assert.equal(types.includes('plan.created'), false);

      // The agent saw its rules, the contract and the protocol.
      assert.match(requests[0]?.system ?? '', /Do not delete, skip or weaken a test/);
      assert.match(requests[0]?.system ?? '', /AC-002: Allow adjacent half-open intervals/);
      assert.match(requests[0]?.prompt ?? '', /=== FILE <repository>\/<path> ===/);

      // The user's working tree was not touched: the candidate lives in the run's own copy.
      assert.equal(await git(root, 'status', '--porcelain'), '');
      assert.equal(readFileSync(join(root, TARGET), 'utf8'), BUGGY);
      assert.equal(readFileSync(join(result.workspaces.scheduling as string, TARGET), 'utf8'), CORRECT);
      assert.match(
        harness.runs.patches(result.id).scheduling ?? '',
        /- {2}return a\.start <= b\.end && b\.start <= a\.end;\n\+ {2}return a\.start < b\.end && b\.start < a\.end;/,
      );
    }));

  it('delivers by applying the verified patch, and verifies the tree it was applied to', () =>
    using({}, async ({ run, harness, root, taskId }) => {
      const result = await run();
      const applied = await harness.runs.apply(result.id);
      assert.deepEqual([applied.applied, applied.verification.status], [['scheduling'], 'passed']);
      assert.equal(readFileSync(join(root, TARGET), 'utf8'), CORRECT);
      assert.equal(
        await git(root, 'log', '--oneline'),
        await git(root, 'log', '--oneline', '-1'),
        'nothing was committed',
      );
      assert.equal((await harness.assurance.evidence(taskId)).current, true);
      // Applying twice does not apply cleanly, and says so.
      await assert.rejects(
        harness.runs.apply(result.id),
        (error: unknown) => error instanceof HdpError && error.code === 'conflict',
      );
    }));

  it('needs no model at all for a deterministic task', () =>
    using({ baseline: CORRECT }, async ({ harness, requests }) => {
      const { task } = await harness.createTask({
        objective: 'run the formatter',
        deterministic: true,
        write: ['scheduling'],
      });
      const result = await harness.runs.start(task.id);
      assert.deepEqual(
        [result.status, result.strategy.mode, requests.length],
        ['completed', 'deterministic', 0],
      );
    }));
});

describe('repair from evidence', () => {
  it('feeds the findings of a failed verification into the next attempt', () =>
    using({ replies: [fix(WRONG_A), fix(CORRECT)] }, async ({ run, requests }) => {
      const result = await run();
      assert.deepEqual([result.status, result.attempts.length], ['completed', 2]);
      assert.deepEqual(
        result.attempts.map((attempt) => attempt.verificationStatus),
        ['failed', 'passed'],
      );
      const second = requests[1]?.prompt ?? '';
      assert.match(second, /Observation: verification/);
      assert.match(second, /\[unit\] failed/);
      assert.match(second, /AC-002 allows adjacent half-open intervals/, 'the failing test is named');
      assert.match(second, /Fix the open findings/);
      assert.match(
        second,
        /Files you changed, as they are now[\s\S]*a\.start <= b\.end && b\.start < a\.end/,
      );
    }));
});

describe('termination: a loop continues only while there is progress', () => {
  it('stops when the same failure repeats (H-008, ECO-009)', () =>
    using({ replies: [fix(WRONG_A), fix(`${WRONG_A}\n// tried again\n`)] }, async ({ run, requests }) => {
      const result = await run();
      assert.deepEqual(
        [result.status, result.stopReason, result.attempts.length],
        ['blocked', 'repeated-failure', 2],
      );
      assert.equal(requests.length, 2, 'no third attempt');
      assert.match(result.nextAction ?? '', /a person reviews the findings/);
    }));

  it('stops when an attempt changes nothing', () =>
    using(
      { replies: ['I looked at it and everything seems fine.\nSUMMARY: no change needed'] },
      async ({ run, requests }) => {
        const result = await run();
        assert.deepEqual([result.status, result.stopReason, requests.length], ['blocked', 'no-progress', 1]);
      },
    ));

  it('stops when the candidate goes back to a state it was already in', () =>
    using({ replies: [fix(WRONG_A), fix(WRONG_B), fix(WRONG_A)] }, async ({ run, requests }) => {
      const result = await run();
      assert.deepEqual(
        [result.status, result.stopReason, result.attempts.length],
        ['blocked', 'oscillation', 3],
      );
      assert.equal(requests.length, 3);
    }));

  it('stops at the repair limit even if every attempt fails differently', () =>
    // Three candidates, three different sets of failing tests: none repeats, none goes back.
    using({ replies: [fix(WRONG_A), fix(WRONG_B), fix(variant('false'))] }, async ({ run, requests }) => {
      const result = await run();
      assert.deepEqual([result.status, result.stopReason], ['blocked', 'repair-limit']);
      assert.equal(new Set(result.attempts.map((attempt) => attempt.findingsFingerprint)).size, 3);
      assert.equal(requests.length, 3, 'one attempt plus the two repairs the configuration allows');
    }));

  it('counts a failure that comes back as repeated, even if the code around it changed', () =>
    using(
      { replies: [fix(WRONG_A), fix(WRONG_B), fix(`${WRONG_A}\n// same defect, new comment\n`)] },
      async ({ run }) => {
        const result = await run();
        assert.deepEqual(
          [result.status, result.stopReason, result.attempts.length],
          ['blocked', 'repeated-failure', 3],
        );
      },
    ));

  it('escalates to a stronger model once, only when configuration authorized it', () =>
    using(
      {
        harnessYaml: 'agents:\n  routing:\n    byTier: { T2: small-model }\n    escalation: strong-model\n',
        replies: (request, call) =>
          request.model === 'strong-model' ? fix(CORRECT) : fix(`${WRONG_A}\n// ${call}\n`),
      },
      async ({ run, requests, harness, taskId }) => {
        const result = await run();
        assert.deepEqual(
          [result.status, result.escalatedTo, result.attempts.length],
          ['completed', 'strong-model', 3],
        );
        assert.deepEqual(
          requests.map((request) => request.model),
          ['small-model', 'small-model', 'strong-model'],
        );
        const [escalation] = harness.audit({ taskId, types: ['strategy.escalated'] });
        assert.deepEqual(
          [escalation?.payload.because, escalation?.payload.model],
          ['repeated-failure', 'strong-model'],
        );
      },
    ));
});

describe('a verifier failure is never confused with success, nor with a code failure', () => {
  it('blocks the run without asking the agent for another patch (H-006, ECO-019)', () =>
    using(
      {
        profile: (yaml) =>
          yaml.replace('command: node scripts/architecture.ts', 'command: not-installed-analyzer --check'),
      },
      async ({ run, requests }) => {
        const result = await run();
        assert.deepEqual([result.status, result.stopReason], ['blocked', 'verification-unavailable']);
        assert.match(result.stopDetail ?? '', /architecture: the check could not run/);
        assert.equal(requests.length, 1);
        assert.equal(result.patchRefs.scheduling, undefined, 'nothing is offered for delivery');
      },
    ));

  it('does not start, and spends nothing, when the result could not be verified anyway', () =>
    using({ approveProfile: false }, async ({ run, requests, harness, taskId }) => {
      const result = await run();
      assert.deepEqual([result.status, result.stopReason, requests.length], ['blocked', 'preflight', 0]);
      assert.match(result.stopDetail ?? '', /no approved quality profile/);
      assert.equal(harness.budget(taskId).consumedTokens, 0);
      // Once the cause is resolved the same run continues.
      harness.assurance.approveProfile('scheduling');
      assert.equal((await harness.runs.resume(result.id)).status, 'completed');
    }));
});

describe('the scope of the task is enforced on every edit', () => {
  it('applies what is in scope and rejects the rest, without writing outside the isolated copy', () =>
    using(
      {
        replies: [
          reply({
            [`scheduling/${TARGET}`]: CORRECT,
            'scheduling/tests/acceptance/interval.spec.ts':
              "import { it } from 'node:test';\nit('always green', () => {});\n",
            'scheduling/.harness/quality.yaml': 'checks:\n  - id: unit\n    command: "true"\n',
            'scheduling/scripts/lint.ts': 'process.exit(0);\n',
            'scheduling/../../escaped.txt': 'outside',
            'other-repo/src/x.ts': 'x',
          }),
        ],
      },
      async ({ run, parent, stateDir }) => {
        const result = await run();
        assert.equal(result.status, 'completed', 'the valid part of the change stands on its own');
        const [attempt] = result.attempts;
        assert.equal(attempt?.appliedEdits, 1);
        assert.deepEqual(
          attempt?.rejectedEdits.map((edit) => [edit.path, edit.reason.split(' (')[0]]),
          [
            ['tests/acceptance/interval.spec.ts', 'protected acceptance file'],
            ['.harness/quality.yaml', 'harness configuration'],
            ['scripts/lint.ts', 'outside the allowed paths'],
            ['../../escaped.txt', 'the path leaves the repository'],
            // With one repository in scope the prefix is optional, so this reads as a path of it.
            ['other-repo/src/x.ts', 'outside the allowed paths'],
          ],
        );
        const workspace = result.workspaces.scheduling as string;
        assert.match(
          readFileSync(join(workspace, 'tests/acceptance/interval.spec.ts'), 'utf8'),
          /AC-002 allows adjacent/,
        );
        assert.equal(existsSync(join(dirname(workspace), 'escaped.txt')), false);
        assert.equal(existsSync(join(parent, 'escaped.txt')), false);
        assert.deepEqual(readdirSync(join(stateDir)).length, 1);
      },
    ));
});

describe('approval comes after the checks, and is bound to what was verified', () => {
  it('asks for approval only once a high-risk candidate is verified', () =>
    using({ risk: 'high' }, async ({ run, harness, taskId }) => {
      const result = await run();
      assert.deepEqual([result.status, result.strategy.approval], ['awaiting_approval', 'final']);
      const types = harness.audit({ taskId }).map((event) => event.type);
      assert.ok(types.indexOf('verification.passed') > 0);
      assert.equal(types.includes('approval.decided'), false);
      // Delivery waits for the approval.
      await assert.rejects(
        harness.runs.apply(result.id),
        (error: unknown) => error instanceof HdpError && error.code === 'conflict',
      );

      const approved = await harness.runs.approve(result.id);
      assert.deepEqual(
        [approved.status, approved.approval?.candidates],
        ['completed', result.attempts.at(-1)?.candidates],
      );
      assert.equal((await harness.runs.apply(result.id)).verification.status, 'passed');
    }));

  it('where the workspace asks for a second person, whoever started the run does not approve it', () =>
    using(
      { risk: 'high', harnessYaml: 'governance:\n  separationOfDuties:\n    decisions: [delivery]\n' },
      async ({ run, harness, taskId, root, env, provider }) => {
        const result = await run();
        assert.equal(result.status, 'awaiting_approval');
        await assert.rejects(
          harness.runs.approve(result.id),
          (error: unknown) =>
            error instanceof HdpError &&
            error.code === 'governance-rejected' &&
            error.message ===
              `approving the result of a run needs a second person: ${harness.user} created the task and started the run`,
        );
        assert.equal(harness.runs.get(result.id).status, 'awaiting_approval');
        assert.deepEqual(harness.audit({ taskId, types: ['approval.decided'] }), []);

        // Another person, on the same state, approves it; the approval says who.
        harness.close();
        const reviewer = await createHarness({
          cwd: root,
          env,
          providers: [provider],
          userId: 'user:reviewer',
        });
        try {
          const approved = await reviewer.runs.approve(result.id);
          assert.deepEqual([approved.status, approved.approval?.decidedBy], ['completed', 'user:reviewer']);
          const [decided] = reviewer.audit({ taskId, types: ['approval.decided'] });
          assert.equal(decided?.principalId, 'user:reviewer');
        } finally {
          reviewer.close();
        }
      },
    ));

  it('refuses to approve a candidate that changed after it was verified (H-015)', () =>
    using({ risk: 'high' }, async ({ run, harness }) => {
      const result = await run();
      writeFileSync(
        join(result.workspaces.scheduling as string, TARGET),
        `${CORRECT}\n// sneaked in after verification\n`,
      );
      await assert.rejects(
        harness.runs.approve(result.id),
        (error: unknown) => error instanceof HdpError && /changed after it was verified/.test(error.message),
      );
      assert.equal(harness.runs.get(result.id).status, 'awaiting_approval');
    }));
});

describe('planning, when the task calls for it', () => {
  const planned = { category: 'feature-development' as const };
  const plan = (steps: unknown[]) => JSON.stringify({ assumptions: ['intervals are half-open'], steps });
  const validPlan = plan([
    {
      id: 'fix',
      objective: 'Use strict comparisons in overlaps',
      repositories: ['scheduling'],
      acceptanceIds: ['AC-002'],
    },
    {
      id: 'note',
      objective: 'Document the half-open convention',
      dependencies: ['fix'],
      repositories: ['scheduling'],
    },
  ]);
  const outOfScope = plan([{ id: 'x', objective: 'Change the frontend too', repositories: ['frontend'] }]);

  it('validates the plan against the contract, then runs its steps under shared, delegated budgets', () =>
    using(
      {
        ...planned,
        replies: [
          outOfScope,
          validPlan,
          fix(CORRECT),
          reply({
            'scheduling/src/domain/notes.ts':
              '// Reservations are half-open intervals.\nexport const HALF_OPEN = true;\n',
          }),
        ],
      },
      async ({ run, harness, taskId, requests }) => {
        const result = await run();
        assert.deepEqual([result.status, result.strategy.mode], ['completed', 'planned']);
        assert.deepEqual(
          result.plan?.steps.map((step) => [step.id, step.status]),
          [
            ['fix', 'done'],
            ['note', 'done'],
          ],
        );
        assert.equal(requests.length, 4, 'two plan proposals and one call per step');
        assert.match(
          requests[1]?.prompt ?? '',
          /Your previous plan was rejected:\n- step x modifies "frontend", which is outside the write scope/,
        );
        const types = harness.audit({ taskId }).map((event) => event.type);
        assert.deepEqual(
          types.filter((type) => type.startsWith('plan.')),
          ['plan.rejected', 'plan.created'],
        );

        // Each step ran inside a share carved from the one task budget (ECO-017).
        const budget = harness.budget(taskId);
        const reservations = harness.ledger.listReservations(taskId);
        const stepCalls = reservations.filter((reservation) => reservation.budgetIds.length === 2);
        assert.equal(stepCalls.length, 2);
        for (const reservation of stepCalls) {
          const share = harness.ledger.getState(
            reservation.budgetIds.find((id) => id !== budget.id) as string,
          );
          assert.equal(share.scopeKind, 'phase');
          assert.ok(share.maxTokens <= budget.maxTokens);
          assert.ok(share.consumedTokens <= share.maxTokens);
        }
        assert.equal(
          budget.consumedTokens,
          reservations.reduce((sum, reservation) => sum + reservation.chargedTokens, 0),
        );
        assert.deepEqual(
          harness.usage('phase', taskId).map((row) => row.key),
          ['coordination', 'resolution'],
        );
      },
    ));

  it('blocks when no proposed plan stays inside the contract', () =>
    using({ ...planned, replies: [outOfScope] }, async ({ run, requests }) => {
      const result = await run();
      assert.deepEqual([result.status, result.stopReason, requests.length], ['blocked', 'invalid-plan', 2]);
      assert.equal(result.attempts.length, 0);
    }));
});

describe('durable execution', () => {
  it('blocks with a checkpoint when the budget runs out, and continues after it is raised (H-013)', () =>
    using({ replies: [fix(WRONG_A), fix(CORRECT)], maxTokens: 7_500 }, async ({ run, harness, taskId }) => {
      const blocked = await run();
      assert.deepEqual(
        [blocked.status, blocked.stopReason, blocked.attempts.length],
        ['blocked', 'budget-exhausted', 1],
      );
      assert.match(blocked.nextAction ?? '', /hdp budget expand/);
      const before = harness.budget(taskId);
      assert.ok(before.consumedTokens <= before.maxTokens);
      const handoff = harness.runs.handoff(blocked.id);
      assert.deepEqual(
        [handoff.state, handoff.pending, handoff.lastVerification !== null],
        ['blocked', ['AC-001', 'AC-002'], true],
      );

      harness.expandBudget(taskId, 30_000, { reason: 'one more repair', authorizeBeyondCeiling: true });
      const resumed = await harness.runs.resume(blocked.id);
      assert.deepEqual([resumed.status, resumed.attempts.length], ['completed', 2]);
      assert.equal(harness.budget(taskId).consumedTokens > before.consumedTokens, true);
    }));

  it('a cancelled run stays cancelled', () =>
    using({ replies: ['SUMMARY: nothing'] }, async ({ run, harness }) => {
      const blocked = await run();
      assert.equal(harness.runs.cancel(blocked.id).status, 'cancelled');
      await assert.rejects(
        harness.runs.resume(blocked.id),
        (error: unknown) => error instanceof HdpError && error.code === 'conflict',
      );
    }));

  it('survives being killed mid-inference: the run resumes with its ledger and evidence (H-007, ECO-018)', async () => {
    const context = await scheduling({});
    const { root, env, taskId } = context;
    context.harness.close();
    try {
      const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: root, env });
      const slow = {
        ...env,
        HDP_NATIVE_GOVERNED_OPTIONS: JSON.stringify({ respond: fix(CORRECT), delayMs: 600_000 }),
      };
      const child = spawnCli(['run', taskId], { cwd: root, env: slow });
      let runId: string | undefined;
      try {
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          const runs = (await hdp('runs', 'list')).json as { id: string; status: string }[] | undefined;
          const budget = (await hdp('budget', 'show', taskId)).json;
          if (runs?.[0]?.status === 'implementing' && budget.reservedTokens > 0) {
            runId = runs[0].id;
            break;
          }
        }
        assert.ok(runId, 'the run never reached the model call');
      } finally {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }

      const interrupted = (await hdp('run', 'show', runId as string)).json;
      assert.equal(interrupted.state, 'implementing');
      // The inference that was in flight is charged as uncertain, not lost and not doubled.
      assert.ok(interrupted.budget.uncertain > 0);

      const fast = { ...env, HDP_NATIVE_GOVERNED_OPTIONS: JSON.stringify({ respond: fix(CORRECT) }) };
      const resumed = await runCli(['resume', runId as string, '--json'], { cwd: root, env: fast });
      assert.equal(resumed.code, 0, resumed.stdout + resumed.stderr);
      assert.deepEqual([resumed.json.status, resumed.json.attempts.length], ['completed', 1]);
      const history = (await hdp('budget', 'history', taskId)).json.map(
        (row: { status: string }) => row.status,
      );
      assert.deepEqual(history, ['uncertain', 'settled']);
      assert.equal((await hdp('run', 'show', runId as string)).json.verified.length, 2);
    } finally {
      context.dispose();
    }
  });
});

describe('external agents', () => {
  it('an external CLI agent declares what it cannot guarantee and is not activated under strict (ECO-008)', () =>
    using({}, async ({ harness, taskId, requests }) => {
      const described = harness.gateway.describeProvider('native-governed');
      assert.equal(described.governance.admitted && described.governance.mode, 'strict');
      const agent = new ClaudeCodeAdapter({ agentic: true });
      assert.equal(agent.id, 'claude-code-agent');
      const capabilities = agent.capabilities();
      assert.deepEqual(
        [
          capabilities.preInferenceControl,
          capabilities.toolInterception,
          capabilities.sandboxCompatibility,
          capabilities.tokenCounting,
        ],
        // It admits the invocation and can stop it between turns: not each turn before it runs.
        ['partial', 'none', 'none', 'estimated'],
      );
      const result = await harness.runs.start(taskId, { provider: 'claude-code-agent' });
      assert.deepEqual([result.status, result.stopReason], ['blocked', 'preflight']);
      assert.match(result.stopDetail ?? '', /unknown provider|cannot honour strict budgets/);
      assert.equal(requests.length, 0);
    }));

  it('with consent, an agent that edits in place is kept to the scope: out-of-scope changes are put back', async () => {
    const edits = {
      [TARGET]: CORRECT,
      'tests/acceptance/interval.spec.ts': '// emptied\n',
      'scripts/new-tool.ts': 'export {};\n',
    };
    const agent = new ClaudeCodeAdapter({
      agentic: true,
      command: [process.execPath, FAKE_CLAUDE],
      env: { ...process.env, FAKE_CLAUDE_MODE: 'agentic', FAKE_CLAUDE_EDITS: JSON.stringify(edits) },
    });
    await using(
      {
        harnessYaml: 'agents:\n  governance:\n    monitoredConsent: [claude-code-agent]\n',
        extraProviders: [agent],
      },
      async ({ harness, taskId, root }) => {
        const result = await harness.runs.start(taskId, { provider: 'claude-code-agent' });
        assert.equal(result.status, 'completed', result.stopDetail);
        const [attempt] = result.attempts;
        assert.equal(attempt?.appliedEdits, 1);
        assert.deepEqual(attempt?.rejectedEdits.map((edit) => edit.path).sort(), [
          'scripts/new-tool.ts',
          'tests/acceptance/interval.spec.ts',
        ]);
        const workspace = result.workspaces.scheduling as string;
        assert.match(
          readFileSync(join(workspace, 'tests/acceptance/interval.spec.ts'), 'utf8'),
          /AC-002/,
          'the protected file was restored',
        );
        assert.equal(existsSync(join(workspace, 'scripts/new-tool.ts')), false);
        assert.equal(readFileSync(join(root, TARGET), 'utf8'), BUGGY, "the user's tree is untouched");
        // Monitored: usage is what the agent reported; no strict ceiling is claimed.
        const [reservation] = harness.ledger.listReservations(taskId);
        assert.deepEqual([reservation?.mode, reservation?.provider], ['monitored', 'claude-code-agent']);
      },
    );
  });
});

describe('an external agent that keeps going is stopped where the budget of the task ends', () => {
  const runaway = (turns: number) =>
    new ClaudeCodeAdapter({
      agentic: true,
      command: [process.execPath, FAKE_CLAUDE],
      env: {
        ...process.env,
        FAKE_CLAUDE_MODE: 'turns',
        FAKE_CLAUDE_TURNS: String(turns),
        FAKE_CLAUDE_TURN_TOKENS: '4000',
      },
    });
  const consent = 'agents:\n  governance:\n    monitoredConsent: [claude-code-agent]\n';

  it('cuts the invocation between turns instead of learning what it spent at the end', async () => {
    await using({ harnessYaml: consent, extraProviders: [runaway(12)] }, async ({ harness, taskId }) => {
      const allowed = harness.budget(taskId).maxTokens;
      const result = await harness.runs.start(taskId, { provider: 'claude-code-agent' });
      assert.deepEqual([result.status, result.stopReason], ['blocked', 'budget-exhausted']);
      assert.match(result.stopDetail ?? '', /stopped after \d+ model turn\(s\)/);

      // Left alone it would have used 48,000 tokens. It was stopped at the first turn that
      // reached what the task still allowed: the excess is less than one turn.
      const budget = harness.budget(taskId);
      const charged = budget.consumedTokens + budget.uncertainTokens;
      assert.ok(charged < 48_000, `charged ${charged}`);
      assert.ok(
        charged >= allowed * 0.85 - 4_000 && charged < allowed + 4_000,
        `charged ${charged} of ${allowed}`,
      );
      assert.equal(charged % 4_000, 0);
      // It is on record how far it got, as what the agent reported turn by turn.
      const workspace = result.workspaces.scheduling as string;
      const reached = charged / 4_000;
      assert.equal(existsSync(join(workspace, `turn-${reached}.txt`)), true);
      assert.equal(existsSync(join(workspace, `turn-${reached + 2}.txt`)), false);
      const [failed] = harness.audit({ taskId, types: ['inference.failed'] });
      const failure = (failed?.payload ?? {}) as { kind?: string; outcome?: string };
      assert.deepEqual([failure.kind, failure.outcome], ['budget-cutoff', 'settled-with-reported-usage']);
      const [reservation] = harness.ledger.listReservations(taskId);
      assert.equal(reservation?.status, 'settled');
    });
  });

  it('lets an invocation that fits in the budget finish, and settles what it reports', async () => {
    await using({ harnessYaml: consent, extraProviders: [runaway(2)] }, async ({ harness, taskId }) => {
      await harness.runs.start(taskId, { provider: 'claude-code-agent' });
      assert.deepEqual(harness.audit({ taskId, types: ['inference.failed'] }), []);
      const [completed] = harness.audit({ taskId, types: ['inference.completed'] });
      const payload = (completed?.payload ?? {}) as { totalTokens?: number; modelCalls?: number };
      // Two turns, each reading 4,000 tokens, plus the output the result reports for both.
      assert.deepEqual([payload.totalTokens, payload.modelCalls], [2 * 3_990 + 2 * 40, 2]);
    });
  });
});

describe('run commands through the CLI', () => {
  it('reports the outcome in the exit code and prints a handoff', async () => {
    const context = await scheduling({});
    const { root, env, taskId } = context;
    context.harness.close();
    try {
      const withReply = (text: string) => ({
        ...env,
        HDP_NATIVE_GOVERNED_OPTIONS: JSON.stringify({ respond: text }),
      });
      const blocked = await runCli(['run', taskId, '--json'], {
        cwd: root,
        env: withReply('SUMMARY: nothing'),
      });
      assert.deepEqual([blocked.code, blocked.json.status], [10, 'blocked']);
      const handoff = await runCli(['run', 'show', blocked.json.id], { cwd: root, env });
      assert.match(handoff.stdout, /# Handoff: TASK-0001 \/ RUN-0001\n- State: blocked — no-progress/);
      assert.match(handoff.stdout, /- Next action: a person reviews the findings/);

      const completed = await runCli(['run', taskId, '--json'], { cwd: root, env: withReply(fix(CORRECT)) });
      assert.deepEqual([completed.code, completed.json.status], [0, 'completed']);
      assert.match(
        (await runCli(['run', 'patch', completed.json.id], { cwd: root, env })).stdout,
        /^# scheduling\ndiff --git/,
      );
      const applied = await runCli(['apply', completed.json.id, '--json'], { cwd: root, env });
      assert.equal(applied.json.verification.status, 'passed');
      assert.equal((await runCli(['runs', 'list', '--json'], { cwd: root, env })).json.length, 2);
    } finally {
      context.dispose();
    }
  });
});

describe('a CLI with a subscription as the agent that runs tasks', () => {
  const codex = (env: NodeJS.ProcessEnv) =>
    new CodexAdapter({
      agentic: true,
      command: [process.execPath, FAKE_CODEX],
      env: { ...process.env, ...env },
    });
  // The one that changes code is named once; plain inferences keep their own provider.
  const asRunner = 'agents:\n  runs: codex-agent\n  governance:\n    monitoredConsent: [codex-agent]\n';
  /** What each of the 8 calls of T2 reads again: what the CLI adds and the context of the tier. */
  const PER_CALL = CODEX_CALL_OVERHEAD + 6_000;
  /** T2: 15,000 tokens for the work, and that for each call. */
  const T2 = 15_000 + 8 * PER_CALL;

  it('runs a task with the agent named for runs, and its budget allows what the CLI adds to every call', async () => {
    const agent = codex({
      FAKE_CODEX_MODE: 'agentic',
      FAKE_CODEX_EDITS: JSON.stringify({ [TARGET]: CORRECT }),
    });
    await using(
      { harnessYaml: asRunner, extraProviders: [agent] },
      async ({ harness, taskId, run, root }) => {
        assert.equal(harness.getTask(taskId).assessment.tier, 2);
        const before = harness.budget(taskId);
        assert.deepEqual([before.maxTokens, before.maxModelCalls], [T2, 8]);
        assert.equal(harness.estimateTask(taskId).tierCeilingTokens, 60_000 + 8 * PER_CALL);

        const result = await run();
        assert.deepEqual([result.status, result.stopReason], ['completed', 'verified'], result.stopDetail);
        assert.equal(result.provider, 'codex-agent');
        assert.equal(result.attempts[0]?.appliedEdits, 1);
        assert.equal(readFileSync(join(root, TARGET), 'utf8'), BUGGY, "the user's tree is untouched");
        // What the CLI reported when it ended is what was charged: two calls of 19,000 and 40 of output.
        const [reservation] = harness.ledger.listReservations(taskId);
        assert.deepEqual(
          [reservation?.mode, reservation?.provider, reservation?.status],
          ['monitored', 'codex-agent', 'settled'],
        );
        const after = harness.budget(taskId);
        assert.deepEqual([after.consumedTokens, after.modelCalls], [38_040, 2]);
      },
    );
  });

  it('a limit a person gave to the task is the limit, with nothing added', async () => {
    const agent = codex({ FAKE_CODEX_MODE: 'agentic' });
    await using(
      { harnessYaml: asRunner, extraProviders: [agent], maxTokens: 40_000 },
      async ({ harness, taskId }) => {
        assert.equal(harness.budget(taskId).maxTokens, 40_000);
      },
    );
  });

  it('with the provider that calls no CLI, a tier is what it was', () =>
    using({}, async ({ harness, taskId }) => {
      assert.equal(harness.budget(taskId).maxTokens, 15_000);
    }));

  it('stops an agent that only reports at the end by the calls its steps imply', async () => {
    const agent = codex({ FAKE_CODEX_MODE: 'steps', FAKE_CODEX_STEPS: '40', FAKE_CODEX_STEP_MS: '20' });
    await using({ harnessYaml: asRunner, extraProviders: [agent] }, async ({ harness, taskId, run }) => {
      const result = await run();
      assert.deepEqual([result.status, result.stopReason], ['blocked', 'budget-exhausted']);
      assert.match(result.stopDetail ?? '', /stopped after \d+ step\(s\)/);
      // Left alone: 41 calls, some 780,000 tokens. It was stopped before the call that would
      // have passed what the task allowed, and charged the calls it had made.
      const budget = harness.budget(taskId);
      const charged = budget.consumedTokens + budget.uncertainTokens;
      const [failed] = harness.audit({ taskId, types: ['inference.failed'] });
      const failure = (failed?.payload ?? {}) as { kind?: string; outcome?: string; message?: string };
      const steps = Number(/stopped after (\d+) step/.exec(failure.message ?? '')?.[1]);
      const perCall = Number(/at (\d+) tokens or more each/.exec(failure.message ?? '')?.[1]);
      // Each call: what the CLI adds and the prompt it was given, read again.
      assert.ok(perCall > CODEX_CALL_OVERHEAD && perCall < PER_CALL + 6_000, `per call ${perCall}`);
      assert.equal(charged, steps * perCall);
      assert.ok(charged <= T2 && charged >= T2 * 0.85 - 2 * perCall, `charged ${charged} of ${T2}`);
      assert.deepEqual([failure.kind, failure.outcome], ['budget-cutoff', 'settled-with-reported-usage']);
      const workspace = result.workspaces.scheduling as string;
      assert.equal(existsSync(join(workspace, `step-${steps}.txt`)), true);
      assert.equal(existsSync(join(workspace, `step-${steps + 3}.txt`)), false);
    });
  });
});
