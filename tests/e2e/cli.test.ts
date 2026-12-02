// End-to-end tests of the MVP 1 Definition of Done (spec §23.2), through the real CLI and a
// real state database, with the deterministic provider.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  cleanup,
  DEFAULT_ISOLATION,
  git,
  makeRepository,
  makeWorkspace,
  runCli,
  type TestWorkspace,
  tempDir,
} from '../support/workspace.ts';

describe('CLI: governed operation on a workspace of three repositories', () => {
  let ws: TestWorkspace;
  const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: ws.root, env: ws.env });

  before(async () => {
    ws = await makeWorkspace(3);
    assert.equal((await hdp('repo', 'grant', 'repo-001', '--access', 'write')).code, 0);
    assert.equal((await hdp('repo', 'grant', 'repo-002', '--access', 'read')).code, 0);
  });
  after(() => ws.dispose());

  it('inspects the workspace: registering a repository grants nothing by itself', async () => {
    const { json } = await hdp('workspace', 'inspect');
    assert.equal(json.mode, 'manifest');
    const access = Object.fromEntries(
      json.repositories.map((r: { id: string; access: string[] }) => [r.id, r.access]),
    );
    assert.deepEqual(access, {
      'repo-001': ['repository.read', 'repository.write'],
      'repo-002': ['repository.read'],
      'repo-003': [],
    });
  });

  it('T0 costs zero inferences, including classification (ECO-001)', async () => {
    const created = await hdp(
      'task',
      'create',
      'run the formatter on the module',
      '--deterministic',
      '--repo',
      'repo-001',
    );
    assert.equal(created.code, 0, created.stdout);
    const taskId = created.json.task.id;
    assert.equal(created.json.task.assessment.tier, 0);
    assert.equal(created.json.task.assessment.classificationSource, 'rule');
    assert.deepEqual([created.json.budget.maxTokens, created.json.budget.maxModelCalls], [0, 0]);

    const denied = await hdp('infer', '--task', taskId, '--prompt', 'anything');
    assert.equal(denied.code, 4);
    assert.equal(denied.json.error.code, 'budget-exhausted');

    const events = (await hdp('audit', '--task', taskId)).json.map((event: { type: string }) => event.type);
    assert.ok(events.includes('task.classified'));
    assert.ok(events.includes('budget.denied'));
    assert.equal(
      events.filter((type: string) => type.startsWith('inference.')).length,
      0,
      'no inference may have started',
    );
    assert.equal((await hdp('budget', 'show', taskId)).json.modelCalls, 0);
  });

  it('denies a task that asks to write where the user has no grant, and audits it (H-014, SYS-011)', async () => {
    const denied = await hdp('task', 'create', 'fix the bug', '--write', 'repo-002');
    assert.equal(denied.code, 3);
    assert.equal(denied.json.error.code, 'authorization-denied');
    const unread = await hdp('task', 'create', 'explain the module', '--read', 'repo-003');
    assert.equal(unread.code, 3);

    const audit = (await hdp('audit', '--type', 'authorization.denied')).json;
    const write = audit.find(
      (event: { payload: { resource: string } }) => event.payload.resource === 'repository:repo-002',
    );
    assert.equal(write.payload.action, 'repository.write');
    assert.equal(write.payload.decidedBy, 'default-deny');
    assert.match(write.principalId, /^user:/);
    assert.equal(
      (await hdp('task', 'list')).json.some(
        (task: { contract: { objective: string } }) => task.contract.objective === 'fix the bug',
      ),
      false,
    );
  });

  it('runs governed inferences until the budget denies, never exceeding the limit', async () => {
    const created = await hdp(
      'task',
      'create',
      'fix the validation bug',
      '--write',
      'repo-001',
      '--verify',
      'repo-002',
      '--max-tokens',
      '200',
    );
    assert.equal(created.code, 0, created.stdout);
    const taskId = created.json.task.id;
    assert.deepEqual(
      [created.json.task.assessment.tier, created.json.task.assessment.repositoryScopeTier],
      [2, 2],
    );

    // 40 input tokens per call: tokens run out well before the tier's limit of 8 model calls.
    const prompt = Array.from({ length: 40 }, (_, index) => `word${index}`).join(' ');
    const infer = () =>
      hdp('infer', '--task', taskId, '--prompt', prompt, '--max-output-tokens', '30', '--repo', 'repo-001');
    let admitted = 0;
    let last = await infer();
    while (last.code === 0 && admitted < 20) {
      admitted += 1;
      last = await infer();
    }
    assert.equal(admitted, 3);
    assert.equal(last.code, 4);
    assert.equal(last.json.error.code, 'budget-exhausted');

    const budget = (await hdp('budget', 'show', taskId)).json;
    assert.ok(budget.consumedTokens <= budget.maxTokens);
    assert.equal(budget.reservedTokens, 0);
    // The finalization reserve (15% of 200) is still there for the closing phase.
    assert.ok(budget.availableTokens >= 30, `finalization reserve was spent: ${budget.availableTokens}`);
    const closing = await hdp(
      'infer',
      '--task',
      taskId,
      '--prompt',
      'summarize',
      '--max-output-tokens',
      '10',
      '--phase',
      'finalization',
    );
    assert.equal(closing.code, 0, closing.stdout);

    const byRepository = (await hdp('tokens', 'by-repository')).json;
    assert.equal(byRepository.find((row: { key: string }) => row.key === 'repo-001').modelCalls, admitted);
    const history = (await hdp('budget', 'history', taskId)).json;
    assert.ok(
      history.every(
        (row: { status: string; mode: string }) => row.status === 'settled' && row.mode === 'strict',
      ),
    );
  });

  it('an opaque agent is not activated in strict mode (ECO-008)', async () => {
    const created = await hdp('task', 'create', 'explain the module', '--read', 'repo-002');
    const rejected = await hdp(
      'infer',
      '--task',
      created.json.task.id,
      '--prompt',
      'hi',
      '--provider',
      'claude-code',
    );
    assert.equal(rejected.code, 6);
    assert.equal(rejected.json.error.code, 'governance-rejected');
    assert.equal((await hdp('budget', 'show', created.json.task.id)).json.modelCalls, 0);
    const doctor = (await hdp('doctor')).json;
    const provider = (id: string) => doctor.providers.find((p: { id: string }) => p.id === id);
    assert.deepEqual([provider('native-governed').mode, provider('claude-code').admitted], ['strict', false]);
    // It also says what the machine is and how checks are isolated on it.
    const check = (name: string) => doctor.checks.find((item: { name: string }) => item.name === name);
    assert.equal(check('platform').ok, true);
    assert.equal(check('sandbox').ok, true);
    assert.match(
      check('sandbox').detail,
      new RegExp(`^${DEFAULT_ISOLATION} \\(execution\\.sandbox\\.mode: auto\\)`),
    );
  });

  it('raising a limit beyond its ceiling requires explicit authorization (K-08)', async () => {
    const created = await hdp('task', 'create', 'explain the module', '--read', 'repo-002');
    const taskId = created.json.task.id;
    assert.deepEqual([created.json.budget.maxTokens, created.json.budget.ceilingTokens], [5_000, 15_000]);
    assert.equal(
      (await hdp('budget', 'expand', taskId, '--tokens', '15000', '--reason', 'more analysis')).json
        .maxTokens,
      15_000,
    );
    const beyond = await hdp('budget', 'expand', taskId, '--tokens', '20000', '--reason', 'more');
    assert.equal(beyond.code, 3);
    const authorized = await hdp(
      'budget',
      'expand',
      taskId,
      '--tokens',
      '20000',
      '--reason',
      'approved by owner',
      '--authorize-beyond-ceiling',
    );
    assert.equal(authorized.json.maxTokens, 20_000);
  });

  it('a cancelled task admits no further inference', async () => {
    const created = await hdp('task', 'create', 'explain the module', '--read', 'repo-002');
    assert.equal((await hdp('task', 'cancel', created.json.task.id)).json.status, 'cancelled');
    assert.equal((await hdp('infer', '--task', created.json.task.id, '--prompt', 'hi')).code, 4);
  });

  it('snapshots the task scope with exact commits and marks the writable repository', async () => {
    const created = await hdp('task', 'create', 'fix a bug', '--write', 'repo-001', '--verify', 'repo-002');
    const { json } = await hdp('workspace', 'snapshot', '--task', created.json.task.id);
    assert.deepEqual(Object.keys(json.snapshot.repositories).sort(), ['repo-001', 'repo-002']);
    assert.equal(json.snapshot.repositories['repo-001'].role, 'writable');
    assert.equal(
      json.snapshot.repositories['repo-001'].commitOid,
      await git(join(ws.root, 'repos', 'repo-001'), 'rev-parse', 'HEAD'),
    );
  });

  it('reports usage errors with exit code 2', async () => {
    assert.equal((await hdp('task', 'create')).code, 2);
    assert.equal((await hdp('task', 'create', 'x', '--category', 'nonsense')).code, 2);
    assert.equal((await hdp('infer', '--task', 'TASK-9999', '--prompt', 'x')).code, 2);
    assert.equal((await hdp('nonexistent-command')).code, 2);
  });
});

describe('CLI: what a person granted or blocked, a person takes back or opens', () => {
  let ws: TestWorkspace;
  const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: ws.root, env: ws.env });
  const accessOf = async (id: string): Promise<string[]> =>
    (await hdp('workspace', 'inspect')).json.repositories.find((r: { id: string }) => r.id === id).access;

  before(async () => {
    ws = await makeWorkspace(2);
    assert.equal((await hdp('repo', 'grant', 'repo-001', '--access', 'write,index')).code, 0);
    assert.equal((await hdp('repo', 'grant', 'repo-002', '--access', 'write')).code, 0);
  });
  after(() => ws.dispose());

  it('taking write back leaves reading; taking read back takes write with it', async () => {
    const write = await hdp('repo', 'revoke', 'repo-001', '--access', 'write');
    assert.equal(write.code, 0, write.stderr);
    assert.deepEqual(write.json.revoked, ['repository.write']);
    assert.deepEqual(await accessOf('repo-001'), ['repository.index', 'repository.read']);
    // A task that writes there is no longer admitted.
    const denied = await hdp('task', 'create', 'fix the bug', '--write', 'repo-001');
    assert.deepEqual([denied.code, denied.json.error.code], [3, 'authorization-denied']);

    const read = await hdp('repo', 'revoke', 'repo-002', '--access', 'read');
    assert.deepEqual(read.json.revoked, ['repository.read', 'repository.write']);
    assert.deepEqual(await accessOf('repo-002'), []);
    // Nothing left to take back is said, not an error.
    const again = await hdp('repo', 'revoke', 'repo-002', '--access', 'read');
    assert.deepEqual([again.code, again.json.revoked], [0, []]);
    assert.equal((await hdp('repo', 'revoke', 'repo-002')).code, 2);
  });

  it('grants are listed, taken back one by one, and stay on record', async () => {
    const inForce = (await hdp('grant', 'list')).json as { id: string; action: string; resource: string }[];
    assert.deepEqual(
      inForce.map((grant) => [grant.action, grant.resource]),
      [
        ['repository.read', 'repository:repo-001'],
        ['repository.index', 'repository:repo-001'],
      ],
    );
    const index = inForce.find((grant) => grant.action === 'repository.index');
    const revoked = await hdp('grant', 'revoke', index?.id ?? '');
    assert.equal(revoked.code, 0, revoked.stderr);
    assert.ok(revoked.json.revokedAt);
    assert.deepEqual(await accessOf('repo-001'), ['repository.read']);
    const all = (await hdp('grant', 'list', '--all')).json as { revokedAt?: string }[];
    assert.deepEqual([all.length, all.filter((grant) => grant.revokedAt).length], [5, 4]);
    const unknown = await hdp('grant', 'revoke', 'no-such-grant');
    assert.deepEqual([unknown.code, unknown.json.error.code], [2, 'not-found']);
    const events = (await hdp('audit', '--type', 'grant.revoked')).json;
    assert.equal(events.length, 4);
  });

  it('a budget blocked by a provider that used more than it reserved is opened with a reason', async () => {
    const task = (await hdp('task', 'create', 'explain the validation module', '--read', 'repo-001')).json
      .task;
    // The provider answers with far more output than it was allowed.
    const exceeding = { ...ws.env, HDP_NATIVE_GOVERNED_OPTIONS: JSON.stringify({ exceedOutputBy: 60 }) };
    const first = await runCli(
      ['infer', '--task', task.id, '--prompt', 'explain it', '--max-output-tokens', '20', '--json'],
      {
        cwd: ws.root,
        env: exceeding,
      },
    );
    assert.equal(first.json.overrun, true);
    const blocked = await hdp('infer', '--task', task.id, '--prompt', 'explain it');
    assert.deepEqual([blocked.code, blocked.json.error.code], [4, 'budget-blocked']);

    assert.equal((await hdp('budget', 'unblock', task.id)).code, 2);
    const opened = await hdp('budget', 'unblock', task.id, '--reason', 'the provider was fixed');
    assert.equal(opened.code, 0, opened.stderr);
    assert.deepEqual([opened.json.status, opened.json.blockedReason], ['open', undefined]);
    // What was used stays charged; the task goes on.
    assert.equal(opened.json.consumedTokens, first.json.usage.tokens.totalTokens);
    assert.equal((await hdp('infer', '--task', task.id, '--prompt', 'explain it')).code, 0);
    const [event] = (await hdp('audit', '--type', 'budget.unblocked')).json;
    assert.deepEqual(
      [event.payload.blockedFor, event.payload.reason],
      ['provider-exceeded-reservation', 'the provider was fixed'],
    );
    assert.match(event.principalId, /^user:/);
    // Not blocked any more: there is nothing to open.
    assert.equal((await hdp('budget', 'unblock', task.id, '--reason', 'again')).code, 8);
  });
});

describe('CLI: fast paths for zero and one repository (K-13, SYS-001)', () => {
  const dirs: string[] = [];
  after(() => cleanup(...dirs));

  it('works inside a lone repository with no manifest and no extra files', async () => {
    const parent = tempDir();
    const stateDir = tempDir();
    dirs.push(parent, stateDir);
    const repository = await makeRepository(parent, 'library');
    const env = { ...process.env, HDP_STATE_DIR: stateDir };
    const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: repository, env });

    const init = await hdp('init', '--access', 'write');
    assert.equal(init.code, 0, init.stdout + init.stderr);
    assert.deepEqual(
      [init.json.mode, init.json.repositories.length, init.json.systems.length],
      ['single', 1, 0],
    );

    const created = await hdp('task', 'create', 'fix the off by one bug', '--repo', 'library');
    assert.equal(created.code, 0, created.stdout);
    assert.equal(created.json.task.assessment.repositoryScopeTier, 1);
    assert.equal(
      (await hdp('infer', '--task', created.json.task.id, '--prompt', 'why does it fail')).code,
      0,
    );
    assert.equal(
      await git(repository, 'status', '--porcelain'),
      '',
      'hdp must not create files in the repository',
    );
  });

  it('works with no repository at all: conceptual analysis is R0', async () => {
    const dir = tempDir();
    const stateDir = tempDir();
    dirs.push(dir, stateDir);
    const hdp = (...args: string[]) =>
      runCli([...args, '--json'], { cwd: dir, env: { ...process.env, HDP_STATE_DIR: stateDir } });
    const created = await hdp('task', 'create', 'design the architecture of a booking system');
    assert.equal(created.code, 0, created.stdout);
    assert.deepEqual(
      [created.json.task.assessment.repositoryScopeTier, created.json.task.assessment.category],
      [0, 'architecture'],
    );
    assert.equal(
      (await hdp('infer', '--task', created.json.task.id, '--prompt', 'list the bounded contexts')).code,
      0,
    );
  });
});

describe('CLI: configuration', () => {
  it('rejects an invalid harness.yaml instead of running with it', async () => {
    const ws = await makeWorkspace(1);
    try {
      writeFileSync(join(ws.root, 'harness.yaml'), 'resources:\n  enforcement: relaxed\n');
      const result = await runCli(['workspace', 'inspect', '--json'], { cwd: ws.root, env: ws.env });
      assert.equal(result.code, 2);
      assert.equal(result.json.error.code, 'invalid-config');
    } finally {
      ws.dispose();
    }
  });

  it('charges every task to a workspace quota when one is configured', async () => {
    const ws = await makeWorkspace(1);
    try {
      writeFileSync(join(ws.root, 'harness.yaml'), 'resources:\n  quotas:\n    workspaceMaxTokens: 35\n');
      const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: ws.root, env: ws.env });
      const first = (await hdp('task', 'create', 'explain a')).json.task.id;
      const second = (await hdp('task', 'create', 'explain b')).json.task.id;
      assert.equal(
        (await hdp('infer', '--task', first, '--prompt', 'one two three', '--max-output-tokens', '30')).code,
        0,
      );
      // The first call reserved 33 and consumed 7. The second task still has thousands of
      // tokens of its own, but the shared quota (35) cannot fit another reservation of 33.
      const denied = await hdp(
        'infer',
        '--task',
        second,
        '--prompt',
        'one two three',
        '--max-output-tokens',
        '30',
      );
      assert.equal(denied.code, 4);
      assert.match(denied.json.error.message, /28 available of 35/);
      assert.equal((await hdp('budget', 'show', second)).json.availableTokens, 5_000);
    } finally {
      ws.dispose();
    }
  });
});
