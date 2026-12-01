// Adversarial admission tests (spec §24.7): races between processes, a crash between the
// effect and its persistence, and a provider whose output can no longer be trusted.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeAdapter } from '../../adapters/agents/claude-code/index.ts';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { HdpError } from '../../core/contracts/index.ts';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { makeWorkspace, runCli, spawnCli, type TestWorkspace } from '../support/workspace.ts';

const FAKE_CLAUDE = fileURLToPath(new URL('../support/fake-claude.ts', import.meta.url));

describe('concurrent processes competing for one budget (ECO-006)', () => {
  let ws: TestWorkspace;
  before(async () => {
    ws = await makeWorkspace(1);
  });
  after(() => ws.dispose());

  it('never reserves more than the limit allows, whatever the interleaving', async () => {
    const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: ws.root, env: ws.env });
    const created = await hdp('task', 'create', 'fix the bug', '--category', 'bugfix', '--max-tokens', '100');
    const taskId = created.json.task.id;

    // Each call reserves 33 tokens and holds them for 1.5 s. Outside the 15% finalization
    // reserve the limit is 85, so at most two reservations can be open at the same time.
    const slow = { ...ws.env, HDP_NATIVE_GOVERNED_OPTIONS: JSON.stringify({ delayMs: 1_500 }) };
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        runCli(
          ['infer', '--task', taskId, '--prompt', 'one two three', '--max-output-tokens', '30', '--json'],
          { cwd: ws.root, env: slow },
        ),
      ),
    );
    const codes = results.map((result) => result.code);
    assert.ok(
      codes.every((code) => code === 0 || code === 4),
      `unexpected exit codes: ${codes}`,
    );
    assert.ok(codes.includes(0), 'at least one call must be admitted');
    assert.ok(codes.includes(4), 'at least one call must be denied');

    // Replay the journal: the amount held (open reservations + charged usage) must stay within
    // the limit after every single event, not only at the end.
    const events = (await hdp('audit', '--task', taskId, '--limit', '500')).json as {
      type: string;
      payload: Record<string, number>;
    }[];
    let held = 0;
    let peak = 0;
    for (const event of events) {
      if (event.type === 'budget.reserved') held += event.payload.reservedTokens ?? 0;
      if (event.type === 'budget.settled')
        held += (event.payload.chargedTokens ?? 0) - (event.payload.reservedTokens ?? 0);
      peak = Math.max(peak, held);
      assert.ok(held <= 85, `held ${held} tokens outside the finalization reserve (limit 85)`);
    }
    assert.ok(peak >= 33);

    const budget = (await hdp('budget', 'show', taskId)).json;
    const admitted = codes.filter((code) => code === 0).length;
    assert.deepEqual([budget.reservedTokens, budget.uncertainTokens, budget.modelCalls], [0, 0, admitted]);
    assert.equal(budget.consumedTokens, admitted * 7);
    assert.equal(
      events.filter((event) => event.type === 'budget.denied').length,
      codes.filter((code) => code === 4).length,
    );
  });
});

describe('crash between the effect and its persistence (SYS-009, ECO-018)', () => {
  let ws: TestWorkspace;
  before(async () => {
    ws = await makeWorkspace(1);
  });
  after(() => ws.dispose());

  it('a process killed mid-inference leaves its reservation charged as uncertain, exactly once', async () => {
    const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: ws.root, env: ws.env });
    const taskId = (await hdp('task', 'create', 'fix the bug', '--category', 'bugfix', '--max-tokens', '500'))
      .json.task.id;
    // One completed call first: its confirmed consumption must survive the crash.
    assert.equal(
      (await hdp('infer', '--task', taskId, '--prompt', 'one two three', '--max-output-tokens', '30')).code,
      0,
    );

    const hanging = { ...ws.env, HDP_NATIVE_GOVERNED_OPTIONS: JSON.stringify({ delayMs: 600_000 }) };
    const child = spawnCli(
      ['infer', '--task', taskId, '--prompt', 'one two three', '--max-output-tokens', '30'],
      { cwd: ws.root, env: hanging },
    );
    try {
      // The read below runs in another process; it must not treat a live owner as dead.
      const deadline = Date.now() + 20_000;
      let reserved = 0;
      while (reserved === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        reserved = (await hdp('budget', 'show', taskId)).json.reservedTokens;
      }
      assert.equal(reserved, 33, 'the in-flight reservation of a live process must stay reserved');
    } finally {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }

    // The next start recovers: nothing is released, nothing is lost.
    const recovered = (await hdp('budget', 'show', taskId)).json;
    assert.deepEqual(
      [recovered.consumedTokens, recovered.uncertainTokens, recovered.reservedTokens],
      [7, 33, 0],
    );
    assert.equal(recovered.availableTokens, 500 - 7 - 33);

    const history = (await hdp('budget', 'history', taskId)).json;
    assert.deepEqual(
      history.map((row: { status: string }) => row.status),
      ['settled', 'uncertain'],
    );
    assert.equal(history[1].uncertainReason, 'owner-process-died');

    // Recovery is idempotent and visible in the audit journal.
    const again = (await hdp('budget', 'show', taskId)).json;
    assert.deepEqual([again.consumedTokens, again.uncertainTokens], [7, 33]);
    const uncertain = (await hdp('audit', '--task', taskId, '--type', 'budget.uncertain')).json;
    assert.equal(uncertain.length, 1);
  });
});

describe('an external agent whose output cannot be trusted', () => {
  async function harnessWith(mode: string) {
    const ws = await makeWorkspace(1, {});
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    writeFileSync(
      join(ws.root, 'harness.yaml'),
      'agents:\n  governance:\n    monitoredConsent: [claude-code]\n',
    );
    const harness = await createHarness({
      cwd: ws.root,
      env: ws.env,
      providers: [
        new NativeGovernedProvider(),
        new ClaudeCodeAdapter({
          command: [process.execPath, FAKE_CLAUDE],
          env: { ...process.env, FAKE_CLAUDE_MODE: mode },
        }),
      ],
    });
    const { task } = await harness.createTask({
      objective: 'explain the module',
      category: 'code-explanation',
      maxTokens: 6_000,
    });
    return {
      harness,
      taskId: task.id,
      dispose: () => {
        harness.close();
        ws.dispose();
      },
    };
  }

  const infer = (context: Awaited<ReturnType<typeof harnessWith>>) =>
    context.harness.infer({
      taskId: context.taskId,
      prompt: 'say ok',
      provider: 'claude-code',
      maxOutputTokens: 64,
    });

  it('a changed result format is never read as zero usage: the reservation stays uncertain', async () => {
    const context = await harnessWith('format-changed');
    try {
      await assert.rejects(
        infer(context),
        (error: unknown) =>
          error instanceof HdpError &&
          error.code === 'provider-error' &&
          error.details.kind === 'format-changed',
      );
      const budget = context.harness.budget(context.taskId);
      assert.equal(budget.consumedTokens, 0);
      assert.ok(
        budget.uncertainTokens > 700,
        'the prudent bound (estimate + overhead + output) must be retained',
      );
    } finally {
      context.dispose();
    }
  });

  it('a failed invocation that still spent tokens is settled with what it reported, as an overrun incident', async () => {
    const context = await harnessWith('multi-turn-error');
    try {
      await assert.rejects(
        infer(context),
        (error: unknown) =>
          error instanceof HdpError && error.details.reservation === 'settled-with-reported-usage',
      );
      const budget = context.harness.budget(context.taskId);
      // 4 internal turns and 3,452 tokens, far above the reservation: charged in full.
      assert.deepEqual([budget.consumedTokens, budget.uncertainTokens, budget.modelCalls], [3_452, 0, 4]);
      assert.equal(context.harness.audit({ taskId: context.taskId, types: ['budget.overrun'] }).length, 1);
      // Monitored mode: an incident, not a block, while the task limit still holds.
      assert.equal(budget.status, 'open');
    } finally {
      context.dispose();
    }
  });

  it('a successful monitored call is accounted with provider-reported precision', async () => {
    const context = await harnessWith('success');
    try {
      const result = await infer(context);
      assert.deepEqual(
        [result.mode, result.usage.tokens.precision, result.usage.tokens.totalTokens],
        ['monitored', 'reported', 662],
      );
      assert.equal(context.harness.budget(context.taskId).consumedTokens, 662);
    } finally {
      context.dispose();
    }
  });
});
