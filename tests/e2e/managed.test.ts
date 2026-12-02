// Managed mode: the person asks HDP in words. `hdp run "…"` opens the task and runs it;
// `hdp chat` does it a request at a time; a profile raises the care a task gets and never
// lowers it. The result waits for the person to apply it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { CLI, cleanup, git, runCli, tempDir } from '../support/workspace.ts';

const FIXTURE = fileURLToPath(new URL('../../fixtures/scheduling', import.meta.url));
const TARGET = 'src/domain/interval.ts';
const CORRECT = readFileSync(join(FIXTURE, TARGET), 'utf8');
const BUGGY = CORRECT.replace('a.start < b.end && b.start < a.end', 'a.start <= b.end && b.start <= a.end');
const REPLY = `=== FILE scheduling/${TARGET} ===\n${CORRECT.trimEnd()}\n=== END FILE ===\nSUMMARY: strict comparison`;
const REQUEST = 'Fix the overlap check: reservations that only touch at their boundary do not overlap';

async function project(body: (context: { root: string; env: NodeJS.ProcessEnv }) => Promise<void>) {
  const parent = tempDir('hdp-managed-');
  const stateDir = tempDir('hdp-state-');
  const root = join(parent, 'scheduling');
  cpSync(FIXTURE, root, { recursive: true });
  writeFileSync(join(root, TARGET), BUGGY);
  await git(root, 'init', '-q', '-b', 'main');
  await git(root, 'add', '-A');
  await git(root, 'commit', '-q', '-m', 'baseline with the defect');
  const env = {
    ...process.env,
    HDP_STATE_DIR: stateDir,
    HDP_NATIVE_GOVERNED_OPTIONS: JSON.stringify({ respond: REPLY }),
  };
  const harness = await createHarness({ cwd: root, env });
  harness.grantRepositoryAccess('scheduling', ['write', 'index']);
  harness.assurance.approveProfile('scheduling');
  harness.close();
  try {
    await body({ root, env });
  } finally {
    cleanup(parent, stateDir);
  }
}

describe('hdp run "what you want"', () => {
  it('opens the task, runs it, and leaves the verified result for the person to apply', () =>
    project(async ({ root, env }) => {
      const result = await runCli(['run', REQUEST, '--json'], { cwd: root, env });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.deepEqual(
        [result.json.id, result.json.taskId, result.json.status, result.json.stopReason],
        ['RUN-0001', 'TASK-0001', 'completed', 'verified'],
      );
      const task = await runCli(['task', 'show', 'TASK-0001', '--json'], { cwd: root, env });
      assert.equal(task.json.objective ?? task.json.contract?.objective, REQUEST);
      // Verified, and still not in the working tree.
      assert.equal(readFileSync(join(root, TARGET), 'utf8'), BUGGY);
      assert.equal((await runCli(['apply', 'RUN-0001'], { cwd: root, env })).code, 0);
      assert.equal(readFileSync(join(root, TARGET), 'utf8'), CORRECT);
    }));

  it('still runs a task by its id, and refuses a provider given with words', () =>
    project(async ({ root, env }) => {
      const created = await runCli(['task', 'create', REQUEST, '--repo', 'scheduling', '--json'], {
        cwd: root,
        env,
      });
      const byId = await runCli(['run', created.json.task.id, '--json'], { cwd: root, env });
      assert.equal(byId.json.status, 'completed');
      const refused = await runCli(['run', 'words here', '--provider', 'codex', '--json'], {
        cwd: root,
        env,
      });
      assert.equal(refused.json.error.code, 'usage');
    }));

  it('a profile raises the risk a task is given and never lowers it', () =>
    project(async ({ root, env }) => {
      const risk = async (...extra: string[]) => {
        const run = await runCli(['run', REQUEST, ...extra, '--json'], { cwd: root, env });
        const task = await runCli(['task', 'show', run.json.taskId, '--json'], { cwd: root, env });
        return { status: run.json.status, risk: task.json.risk ?? task.json.contract?.risk };
      };
      assert.equal((await risk()).risk, 'low');
      assert.equal((await risk('--profile', 'thorough')).risk, 'medium');
      const critical = await risk('--profile', 'critical');
      assert.equal(critical.risk, 'high');
      const bad = await runCli(['run', REQUEST, '--profile', 'bogus', '--json'], { cwd: root, env });
      assert.equal(bad.json.error.code, 'usage');
    }));
});

describe('hdp chat', () => {
  const chat = (root: string, env: NodeJS.ProcessEnv, lines: string[]) =>
    new Promise<string>((resolve) => {
      const child = spawn(process.execPath, [CLI, 'chat'], { cwd: root, env });
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
      });
      child.on('close', () => resolve(out));
      child.stdin.end(`${lines.join('\n')}\n`);
    });

  it('takes a request, shows what was verified and what it cost, and applies it when asked', () =>
    project(async ({ root, env }) => {
      const out = await chat(root, env, [REQUEST, '/budget', '/patch', '/apply', '/exit']);
      assert.match(out, /TASK-0001: bugfix, T2, low risk/);
      assert.match(out, /RUN-0001: VERIFIED · 1 attempt\(s\) · native-governed/);
      assert.match(out, /changed: scheduling\/src\/domain\/interval\.ts/);
      assert.match(out, /next: \/patch RUN-0001 to see it, \/apply RUN-0001/);
      assert.match(out, /TASK-0001: \d+ used of 15000 \(/);
      assert.match(out, /-.*a\.start <= b\.end/);
      assert.match(out, /applied to: scheduling\nverification of your working tree: VER-\d+ passed/);
      assert.equal(readFileSync(join(root, TARGET), 'utf8'), CORRECT);
    }));

  it('answers mistakes as messages and keeps going', () =>
    project(async ({ root, env }) => {
      const out = await chat(root, env, [
        '/apply',
        '/nonsense',
        '/profile critical',
        '/profile bogus',
        '/exit',
      ]);
      assert.match(out, /error\[usage\]: there is no run yet/);
      assert.match(out, /unknown command \/nonsense/);
      assert.match(out, /profile: critical/);
      assert.match(out, /error\[usage\]: --profile must be one of/);
    }));
});

describe('the economical profile', () => {
  const WRONG = REPLY.replace('a.start < b.end && b.start < a.end', 'a.start <= b.end && b.start < a.end');
  // The first attempt is wrong; the second is right.
  const attempts = async (profile: 'economical' | 'balanced') => {
    const parent = tempDir('hdp-economical-');
    const stateDir = tempDir('hdp-state-');
    const root = join(parent, 'scheduling');
    cpSync(FIXTURE, root, { recursive: true });
    writeFileSync(join(root, TARGET), BUGGY);
    await git(root, 'init', '-q', '-b', 'main');
    await git(root, 'add', '-A');
    await git(root, 'commit', '-q', '-m', 'baseline');
    let calls = 0;
    const harness = await createHarness({
      cwd: root,
      env: { ...process.env, HDP_STATE_DIR: stateDir },
      providers: [new NativeGovernedProvider({ respond: () => (++calls === 1 ? WRONG : REPLY) })],
    });
    try {
      harness.grantRepositoryAccess('scheduling', ['write', 'index']);
      harness.assurance.approveProfile('scheduling');
      const { run } = await harness.managed.run(REQUEST, { profile });
      return { run, calls };
    } finally {
      harness.close();
      cleanup(parent, stateDir);
    }
  };

  it('stops after one attempt where the default repairs, and says so', async () => {
    const economical = await attempts('economical');
    assert.equal(economical.calls, 1);
    assert.deepEqual([economical.run.attempts.length, economical.run.strategy.economical], [1, true]);
    assert.notEqual(economical.run.status, 'completed');
    assert.match(economical.run.strategy.reason, /^economical: one attempt, no repairs and no escalation/);
    const balanced = await attempts('balanced');
    assert.deepEqual(
      [balanced.calls, balanced.run.status, balanced.run.stopReason],
      [2, 'completed', 'verified'],
    );
    assert.equal(balanced.run.strategy.economical, undefined);
  });
});
