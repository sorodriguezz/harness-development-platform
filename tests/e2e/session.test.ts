// The coding agent a person already uses (Claude Code, Codex) works through HDP: it opens a
// task for a request, the verdict on its change comes from the engine, it can hand the whole
// task over, and nothing it is given lets it decide what only a person decides.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { McpClient } from '../../adapters/mcp/index.ts';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { serveSession } from '../../apps/mcp-server/index.ts';
import { HdpError } from '../../core/contracts/index.ts';
import { createHarness, SESSION_TOOLS } from '../../platform/harness-factory/index.ts';
import { CLI, cleanup, git, makeWorkspace, runCli, tempDir } from '../support/workspace.ts';

const FIXTURE = fileURLToPath(new URL('../../fixtures/scheduling', import.meta.url));
const TARGET = 'src/domain/interval.ts';
const CORRECT = readFileSync(join(FIXTURE, TARGET), 'utf8');
const GOOD = 'a.start < b.end && b.start < a.end';
/** The seeded defect: closed intervals, so adjacent reservations collide. */
const BUGGY = CORRECT.replace(GOOD, 'a.start <= b.end && b.start <= a.end');
const OBJECTIVE = 'Fix the overlap check: reservations that only touch at their boundary do not overlap';
const AGENT = { agentId: 'claude-code' };
// biome-ignore lint/suspicious/noExplicitAny: tests assert on arbitrary JSON shapes
type Answer = Record<string, any>;
const FIX = `=== FILE scheduling/${TARGET} ===\n${CORRECT.trimEnd()}\n=== END FILE ===\nSUMMARY: strict comparison`;

interface Options {
  access?: ('read' | 'write' | 'index')[];
  approveProfile?: boolean;
}

async function scheduling(options: Options = {}) {
  const parent = tempDir('hdp-session-');
  const stateDir = tempDir('hdp-state-');
  const root = join(parent, 'scheduling');
  cpSync(FIXTURE, root, { recursive: true });
  writeFileSync(join(root, TARGET), BUGGY);
  await git(root, 'init', '-q', '-b', 'main');
  await git(root, 'add', '-A');
  await git(root, 'commit', '-q', '-m', 'baseline with the defect');
  const env = { ...process.env, HDP_STATE_DIR: stateDir };
  const open = () =>
    createHarness({ cwd: root, env, providers: [new NativeGovernedProvider({ respond: () => FIX })] });
  const harness = await open();
  harness.grantRepositoryAccess('scheduling', options.access ?? ['write', 'index']);
  if (options.approveProfile ?? true) harness.assurance.approveProfile('scheduling');
  return {
    harness,
    open,
    root,
    env,
    call: (name: string, args: Record<string, unknown>) =>
      harness.session.call(AGENT, name, args) as Promise<Answer>,
    requests: () =>
      harness
        .audit({ types: ['session.requested'] })
        .map((event) => [event.payload.tool, event.payload.outcome, event.taskId ?? null]),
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

const refuses = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof HdpError && error.code === code && (!message || message.test(error.message));

describe('integrated: the agent edits, HDP decides whether the change is done', () => {
  it('opens a task for the request, fails the change while it is wrong and passes it once it is right', () =>
    using({}, async ({ harness, call, root, requests }) => {
      const opened = await call('task_open', { objective: OBJECTIVE });
      assert.deepEqual(
        [opened.task, opened.category, opened.complexity, opened.repositoryScope, opened.risk],
        ['TASK-0001', 'bugfix', 'T2', 'R1', 'low'],
      );
      assert.deepEqual(opened.repositories, { read: ['scheduling'], write: ['scheduling'] });
      assert.equal('blocked' in opened, false);
      // The task is the person's: created by them, with the budget of its tier.
      const task = harness.getTask('TASK-0001');
      assert.equal(task.createdBy, harness.user);
      assert.deepEqual(opened.delegation, { agent: 'native-governed', tokens: 15_000, modelCalls: 8 });

      const failed = await call('task_verify', { task: 'TASK-0001' });
      assert.equal(failed.verdict, 'FAILED');
      const failing = (failed.checks as { failed: { check: string; status: string }[] }).failed;
      assert.ok(
        failing.some((check) => check.check === 'unit' && check.status === 'failed'),
        JSON.stringify(failing),
      );
      assert.ok((failed.findings as unknown[]).length > 0);
      assert.match(String(failed.next), /do not weaken a test/);

      writeFileSync(join(root, TARGET), CORRECT);
      const passed = await call('task_verify', { task: 'TASK-0001' });
      assert.deepEqual(
        [passed.verdict, (passed.checks as { failed: unknown[] }).failed.length],
        ['PASSED', 0],
      );
      // What the agent was told is what the evidence holds, for the files as they are.
      const evidence = await harness.assurance.evidence('TASK-0001');
      assert.deepEqual(
        [evidence.report?.id, evidence.report?.status, evidence.current],
        [passed.verification, 'passed', true],
      );
      assert.deepEqual(
        harness.audit({ types: ['verification.failed', 'verification.passed'] }).map((event) => event.type),
        ['verification.failed', 'verification.passed'],
      );
      assert.deepEqual(requests(), [
        ['task_open', 'answered', 'TASK-0001'],
        ['task_verify', 'answered', 'TASK-0001'],
        ['task_verify', 'answered', 'TASK-0001'],
      ]);
    }));

  it('gives the context of the task as text: its rules, its contract and the code that matters', () =>
    using({}, async ({ harness, call }) => {
      await call('task_open', { objective: OBJECTIVE });
      const context = (await harness.session.call(AGENT, 'task_context', {
        task: 'TASK-0001',
        query: 'overlaps interval',
        maxTokens: 2_000,
      })) as string;
      assert.equal(typeof context, 'string');
      assert.match(context, /^context of TASK-0001 · about \d+ tokens/);
      assert.match(context, /## Rules \(engineering constitution/);
      assert.match(context, new RegExp(`Objective: ${OBJECTIVE}`));
      assert.match(context, /Write scope: scheduling/);
      const tokens = Number(/about (\d+) tokens/.exec(context)?.[1]);
      assert.ok(tokens > 0 && tokens <= 2_000, `asked for 2000, got ${tokens}`);
      await assert.rejects(call('task_context', { task: 'TASK-0001', maxTokens: 10 }), refuses('usage'));
    }));

  it('answers about a dependency and about the API of a library without guessing', () =>
    using({}, async ({ call }) => {
      // Offline, with nothing cached: there is no evidence, so nothing is admitted.
      const decision = await call('dependency_check', { package: 'npm:left-pad@1.3.0' });
      assert.deepEqual([decision.package, decision.decision], ['pkg:npm/left-pad@1.3.0', 'blocked']);
      assert.match(String(decision.next), /do not add it/);
      const docs = await call('docs_resolve', { package: 'npm:zod' });
      assert.equal(docs.status, 'unknown');
      assert.match(String(docs.next), /do not rely on memory/);
      await assert.rejects(
        call('dependency_check', { package: 'npm:x', repository: 'nope' }),
        refuses('not-found'),
      );
    }));
});

describe('delegated: the agent hands the whole task to the runtime of HDP', () => {
  it('runs it in an isolated copy within the budget of the task and leaves the result to the person', () =>
    using({}, async ({ harness, call, root }) => {
      await call('task_open', { objective: OBJECTIVE });
      const delegated = await call('task_delegate', { task: 'TASK-0001' });
      assert.deepEqual(
        [delegated.run, delegated.state, delegated.reason, delegated.agent, delegated.openFindings],
        ['RUN-0001', 'completed', 'verified', 'native-governed', 0],
      );
      assert.deepEqual(delegated.files, { scheduling: [TARGET] });
      const tokens = delegated.tokens as { consumed: number; available: number };
      assert.ok(tokens.consumed > 0 && tokens.consumed <= 15_000, JSON.stringify(tokens));
      assert.equal(harness.budget('TASK-0001').consumedTokens, tokens.consumed);
      // Verified, and still not in the files of the person: applying it is theirs.
      assert.equal(readFileSync(join(root, TARGET), 'utf8'), BUGGY);
      assert.match(String(delegated.next), /not in the working tree.*`hdp apply RUN-0001`/);
      assert.equal(harness.runs.get('RUN-0001').status, 'completed');
    }));
});

describe('what bounds a session', () => {
  it('offers six tools, and none of them approves, applies, grants or raises a budget', () =>
    using({}, async ({ harness, call }) => {
      assert.deepEqual(
        SESSION_TOOLS.map((tool) => tool.name),
        ['task_open', 'task_context', 'task_verify', 'task_delegate', 'dependency_check', 'docs_resolve'],
      );
      // Small enough to carry in every session of the agent.
      assert.ok(JSON.stringify(SESSION_TOOLS).length < 4_500, String(JSON.stringify(SESSION_TOOLS).length));
      assert.ok(SESSION_TOOLS.every((tool) => tool.annotations.destructiveHint === false));
      for (const name of ['run_approve', 'run_apply', 'budget_expand', 'grant_create', 'quality_approve'])
        await assert.rejects(call(name, {}), refuses('not-found', /unknown tool/));
      const refused = harness.audit({ types: ['session.requested'] }).map((event) => event.payload);
      assert.equal(refused.length, 5);
      assert.ok(refused.every((payload) => payload.outcome === 'refused' && payload.agent === 'claude-code'));
    }));

  it('does not let the agent size its own task: no budget, risk or category goes in', () =>
    using({}, async ({ harness, call }) => {
      for (const extra of [
        { maxTokens: 5_000_000 },
        { risk: 'low' },
        { category: 'docs' },
        { allowedPaths: {} },
      ])
        await assert.rejects(
          call('task_open', { objective: OBJECTIVE, ...extra }),
          refuses('usage', /task_open does not take/),
        );
      assert.equal(harness.listTasks().length, 0);
      await call('task_open', { objective: OBJECTIVE });
      const budget = harness.budget('TASK-0001');
      assert.deepEqual([budget.maxTokens, budget.maxModelCalls], [15_000, 8]);
    }));

  it('reaches only what the person may already write', () =>
    using({ access: ['read'] }, async ({ harness, call }) => {
      await assert.rejects(call('task_open', { objective: OBJECTIVE }), refuses('authorization-denied'));
      assert.equal(harness.listTasks().length, 0);
      const analysis = await call('task_open', {
        objective: 'Explain how overlaps are detected',
        readOnly: true,
      });
      assert.deepEqual(analysis.repositories, { read: ['scheduling'], write: [] });
    }));

  it('cannot pass a change while no person has approved how the repository is judged', () =>
    using({ approveProfile: false }, async ({ harness, call, root }) => {
      const opened = await call('task_open', { objective: OBJECTIVE });
      assert.match(
        String(opened.blocked),
        /no approved quality profile for scheduling.*hdp quality approve scheduling/,
      );
      writeFileSync(join(root, TARGET), CORRECT);
      const verdict = await call('task_verify', { task: 'TASK-0001' });
      assert.notEqual(verdict.verdict, 'PASSED');
      assert.match(String(verdict.next), /nothing is verified|fix what the findings say/);
      // Approving is the person's command; from then on the same change passes.
      harness.assurance.approveProfile('scheduling');
      assert.equal((await call('task_verify', { task: 'TASK-0001' })).verdict, 'PASSED');
    }));

  it('says how to get a task when it is given something that is not one', () =>
    using({}, async ({ call }) => {
      for (const tool of ['task_verify', 'task_context', 'task_delegate']) {
        await assert.rejects(call(tool, { task: OBJECTIVE }), (error: unknown) => {
          assert.ok(error instanceof HdpError);
          assert.equal(error.code, 'not-found');
          assert.match(String(error.details.suggestedAction), /call task_open with the objective first/);
          return true;
        });
        await assert.rejects(call(tool, {}), refuses('usage', /task is required/));
      }
    }));

  it('asks which repositories a task is about when the workspace has several', async () => {
    const workspace = await makeWorkspace(3);
    const harness = await createHarness({ cwd: workspace.root, env: workspace.env });
    try {
      for (const id of workspace.repositories) harness.grantRepositoryAccess(id, 'write');
      await assert.rejects(
        harness.session.call(AGENT, 'task_open', { objective: OBJECTIVE }),
        (error: unknown) => {
          assert.ok(error instanceof HdpError && error.code === 'usage');
          assert.match(error.message, /3 repositories/);
          assert.equal(error.details.suggestedAction, 'repositories: repo-001, repo-002, repo-003');
          return true;
        },
      );
      const opened = (await harness.session.call(AGENT, 'task_open', {
        objective: OBJECTIVE,
        repositories: ['repo-002'],
      })) as { repositories: unknown };
      assert.deepEqual(opened.repositories, { read: ['repo-002'], write: ['repo-002'] });
      await assert.rejects(
        harness.session.call(AGENT, 'task_open', { objective: OBJECTIVE, repositories: ['repo-999'] }),
        refuses('not-found'),
      );
    } finally {
      harness.close();
      workspace.dispose();
    }
  });
});

describe('the session over MCP', () => {
  /** A client on two pipes: sends a request, waits for its answer. */
  function connect(context: Context) {
    const input = new PassThrough();
    const output = new PassThrough();
    const served = serveSession({ input, output, agentId: 'codex', open: context.open });
    const waiting = new Map<number, (message: Record<string, unknown>) => void>();
    let buffered = '';
    output.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines.filter(Boolean)) {
        const message = JSON.parse(line) as { id: number };
        waiting.get(message.id)?.(message);
      }
    });
    let next = 0;
    const request = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Answer>((resolve) => {
        next += 1;
        waiting.set(next, (message) => resolve(message.result as Answer));
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`);
      });
    return {
      request,
      tool: (name: string, args: Record<string, unknown>) => request('tools/call', { name, arguments: args }),
      close: async () => {
        input.end();
        await served;
      },
    };
  }

  it('tells the agent once how to work, lists the six tools, and answers text as text', () =>
    using({}, async (context) => {
      const client = connect(context);
      try {
        const hello = await client.request('initialize', { protocolVersion: '2025-06-18' });
        assert.match(
          String(hello.instructions),
          /task_open first.*done only when task_verify answers PASSED/,
        );
        assert.match(String(hello.instructions), /Never run them yourself/);
        const { tools } = (await client.request('tools/list')) as unknown as { tools: { name: string }[] };
        assert.deepEqual(
          tools.map((tool) => tool.name),
          SESSION_TOOLS.map((tool) => tool.name),
        );
        const opened = await client.tool('task_open', { objective: OBJECTIVE });
        assert.equal((opened.structuredContent as { task: string }).task, 'TASK-0001');
        const text = await client.tool('task_context', { task: 'TASK-0001' });
        assert.equal('structuredContent' in text, false);
        assert.match((text.content as { text: string }[])[0]?.text ?? '', /^context of TASK-0001/);
        // A refusal is an answer the agent can read and act on.
        const refused = await client.tool('task_verify', { task: 'TASK-0404' });
        assert.equal(refused.isError, true);
        assert.match(
          (refused.content as { text: string }[])[0]?.text ?? '',
          /^not-found: there is no task "TASK-0404"\ntask is the id task_open returns/,
        );
        assert.deepEqual(
          context.harness.audit({ types: ['session.requested'] }).map((event) => event.payload.agent),
          ['codex', 'codex', 'codex'],
        );
      } finally {
        await client.close();
      }
    }));

  it('applies what a person decided or configured while the session of the agent stayed open', () =>
    using({ approveProfile: false }, async (context) => {
      const client = connect(context);
      try {
        const opened = await client.tool('task_open', { objective: OBJECTIVE });
        assert.ok((opened.structuredContent as { blocked?: string }).blocked);
        writeFileSync(join(context.root, TARGET), CORRECT);
        // In another terminal, the person approves the profile and edits the configuration.
        assert.equal(
          (await runCli(['quality', 'approve', 'scheduling'], { cwd: context.root, env: context.env })).code,
          0,
        );
        writeFileSync(join(context.root, 'harness.yaml'), 'context:\n  budgetByTier:\n    T2: 5000\n');
        await git(context.root, 'add', 'harness.yaml');
        await git(context.root, 'commit', '-q', '-m', 'configure');
        const verdict = await client.tool('task_verify', { task: 'TASK-0001' });
        assert.equal(verdict.isError, false, JSON.stringify(verdict.content));
        assert.equal((verdict.structuredContent as { verdict: string }).verdict, 'PASSED');
      } finally {
        await client.close();
      }
    }));

  it('is what `hdp mcp serve --session` serves', () =>
    using({}, async ({ root, env }) => {
      const client = new McpClient({
        command: [
          process.execPath,
          CLI,
          'mcp',
          'serve',
          '--session',
          '--agent',
          'claude-code',
          '--cwd',
          root,
        ],
        env: env as Record<string, string>,
      });
      try {
        const tools = await client.listTools();
        assert.deepEqual(
          tools.map((tool) => tool.name),
          SESSION_TOOLS.map((tool) => tool.name),
        );
        const opened = await client.callTool('task_open', { objective: OBJECTIVE });
        assert.equal((opened.structuredContent as { task: string }).task, 'TASK-0001');
        const verdict = await client.callTool('task_verify', { task: 'TASK-0001' });
        assert.equal((verdict.structuredContent as { verdict: string }).verdict, 'FAILED');
      } finally {
        await client.close();
      }
      const refused = await runCli(['mcp', 'serve', '--session', '--task', 'TASK-0001'], { cwd: root, env });
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr, /--session opens its own tasks/);
    }));
});

describe('the stop hook reminds the agent once to verify', () => {
  const stop = (root: string, env: NodeJS.ProcessEnv, event: object = {}) =>
    new Promise<string>((resolve) => {
      const child = spawn(process.execPath, [CLI, 'hook', 'stop', '--agent', 'claude-code'], {
        cwd: root,
        env,
      });
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
      });
      child.on('close', () => resolve(out));
      child.stdin.end(JSON.stringify(event));
    });

  it('blocks the end of a turn with a change nobody verified, and lets it end once it passes', () =>
    using({}, async ({ call, root, env, harness }) => {
      assert.equal(await stop(root, env), '', 'no task opened: nothing to remind');
      await call('task_open', { objective: OBJECTIVE });
      const reminder = JSON.parse(await stop(root, env));
      assert.equal(reminder.decision, 'block');
      assert.match(reminder.reason, /TASK-0001 was opened through HDP.*Call task_verify for TASK-0001/);
      // Already continuing because of the hook: it may end, so it cannot loop.
      assert.equal(await stop(root, env, { stop_hook_active: true }), '');
      writeFileSync(join(root, TARGET), CORRECT);
      await call('task_verify', { task: 'TASK-0001' });
      assert.equal(await stop(root, env), '');
      // The files change after the verification: the verification no longer describes them.
      writeFileSync(join(root, TARGET), `${CORRECT}\n// edited after verifying\n`);
      assert.equal(JSON.parse(await stop(root, env)).decision, 'block');
      assert.equal(await harness.session.unverified('codex'), undefined, 'another agent is not reminded');
    }));

  it('does not remind about analysis, about a task handed to HDP, or when HDP cannot answer', () =>
    using({}, async ({ call, root, env, harness }) => {
      await call('task_open', { objective: 'Explain how overlaps are detected', readOnly: true });
      assert.equal(await harness.session.unverified('claude-code'), undefined);
      await call('task_open', { objective: OBJECTIVE });
      await call('task_delegate', { task: 'TASK-0002' });
      assert.equal(await harness.session.unverified('claude-code'), undefined);
      assert.equal(await stop(root, { ...env, HDP_STATE_DIR: '/dev/null/not-a-directory' }), '');
      assert.equal(await stop(root, env, {}), '');
    }));
});
