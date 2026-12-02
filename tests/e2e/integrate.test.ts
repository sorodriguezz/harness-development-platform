// `hdp integrate`: a person lets the coding agent they already use work with HDP. It writes
// files of the project that can be read, keeps what was the person's, and takes out exactly
// what it put in.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { McpClient } from '../../adapters/mcp/index.ts';
import { createHarness, SESSION_TOOLS } from '../../platform/harness-factory/index.ts';
import { CLI, cleanup, git, makeRepository, makeWorkspace, runCli, tempDir } from '../support/workspace.ts';

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

async function project(files: Record<string, string> = {}) {
  const parent = tempDir('hdp-integrate-');
  const stateDir = tempDir('hdp-state-');
  const codexHome = tempDir('hdp-codex-home-');
  const root = await makeRepository(parent, 'app');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  // Some of these a person's own git configuration may ignore: commit what git sees.
  await git(root, 'add', '-A');
  if (await git(root, 'status', '--porcelain')) await git(root, 'commit', '-q', '-m', 'files of the person');
  const env = { ...process.env, HDP_STATE_DIR: stateDir, CODEX_HOME: codexHome };
  const read = (path: string) =>
    existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : undefined;
  const hdp = async (...args: string[]) => {
    const result = await runCli([...args, '--json'], { cwd: root, env });
    return {
      ...result,
      changes: Object.fromEntries(
        (result.json?.files ?? []).map((file: { path: string; change: string }) => [file.path, file.change]),
      ),
    };
  };
  return {
    root,
    env,
    stateDir,
    codexHome,
    read,
    hdp,
    status: async () => (await git(root, 'status', '--short')).split('\n').filter(Boolean),
    dispose: () => cleanup(parent, stateDir, codexHome),
  };
}

type Project = Awaited<ReturnType<typeof project>>;

async function using(files: Record<string, string>, body: (context: Project) => Promise<void>) {
  const context = await project(files);
  try {
    await body(context);
  } finally {
    context.dispose();
  }
}

describe('hdp integrate claude-code', () => {
  it('writes the server, accepts it, tells the agent how to work, and the server it names answers', () =>
    using({}, async ({ root, stateDir, read, hdp, status }) => {
      const exclude = read('.git/info/exclude');
      const result = await hdp('integrate', 'claude-code');
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(result.changes, {
        '.mcp.json': 'created',
        '.claude/settings.local.json': 'created',
        'CLAUDE.md': 'created',
        '.git/info/exclude': 'updated',
      });
      const server = JSON.parse(read('.mcp.json') ?? '').mcpServers.hdp;
      assert.deepEqual(server, {
        type: 'stdio',
        command: process.execPath,
        args: [CLI, 'mcp', 'serve', '--session', '--agent', 'claude-code'],
        // The agent starts the server; it must find the state the person's shell uses.
        env: { HDP_STATE_DIR: stateDir },
      });
      const settings = JSON.parse(read('.claude/settings.local.json') ?? '');
      assert.deepEqual(settings.permissions, { allow: ['mcp__hdp'] });
      assert.deepEqual(settings.enabledMcpjsonServers, ['hdp']);
      assert.equal(settings.hooks.PreToolUse[0].matcher, 'Bash');
      // The hook is this installation of hdp, and it answers the way Claude Code reads.
      const hook = settings.hooks.PreToolUse[0].hooks[0].command as string;
      const guard = (command: string) =>
        new Promise<string>((resolve) => {
          const child = spawn('/bin/sh', ['-c', hook], { cwd: root, env: process.env });
          let out = '';
          child.stdout.on('data', (chunk) => {
            out += chunk;
          });
          child.on('close', () => resolve(out));
          child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
        });
      const refused = JSON.parse(await guard('hdp approve RUN-0001'));
      assert.equal(refused.hookSpecificOutput.permissionDecision, 'deny');
      assert.match(refused.hookSpecificOutput.permissionDecisionReason, /decision of the person/);
      assert.equal(await guard('hdp verify TASK-0001'), '');
      const instructions = read('CLAUDE.md') ?? '';
      assert.match(instructions, /^<!-- hdp:begin/);
      assert.match(
        instructions,
        /call `task_open`[\s\S]*call `task_verify`[\s\S]*Do not run them\.\n<!-- hdp:end -->\n$/,
      );
      // Instructions are read on every session of the agent: they stay short.
      assert.ok(instructions.length < 1_400, String(instructions.length));
      // Files of this machine stay out of the repository, and so out of the change of a task.
      assert.deepEqual(await status(), ['?? CLAUDE.md']);

      // Started exactly as the file says, from the project, it is the session server.
      const client = new McpClient({
        command: [server.command, ...server.args],
        env: { ...(process.env as Record<string, string>), ...server.env },
        cwd: root,
      });
      try {
        assert.deepEqual(
          (await client.listTools()).map((tool) => tool.name),
          SESSION_TOOLS.map((tool) => tool.name),
        );
      } finally {
        await client.close();
      }

      const again = await hdp('integrate', 'claude-code');
      assert.ok(
        Object.values(again.changes).every((change) => change === 'unchanged'),
        JSON.stringify(again.changes),
      );

      const removed = await hdp('integrate', 'claude-code', '--remove');
      assert.deepEqual(removed.changes, {
        '.mcp.json': 'removed',
        '.claude/settings.local.json': 'removed',
        'CLAUDE.md': 'removed',
        '.git/info/exclude': 'updated',
      });
      assert.equal(read('.git/info/exclude'), exclude);
      assert.deepEqual(await status(), []);
      const nothing = await hdp('integrate', 'claude-code', '--remove');
      assert.match(nothing.json.notes[0], /was not integrated here: nothing was changed/);
    }));

  it("keeps what was the person's in every file, and gives it back as it was", () => {
    const theirs = {
      '.mcp.json': json({ mcpServers: { tickets: { command: 'tickets-mcp' } } }),
      '.claude/settings.local.json': json({ permissions: { allow: ['Bash(npm test)'] }, model: 'sonnet' }),
      'CLAUDE.md': '# App\n\nUse pnpm, never npm.\n',
    };
    return using(theirs, async ({ read, hdp }) => {
      const result = await hdp('integrate', 'claude-code');
      assert.deepEqual(
        [
          result.changes['.mcp.json'],
          result.changes['.claude/settings.local.json'],
          result.changes['CLAUDE.md'],
        ],
        ['updated', 'updated', 'updated'],
      );
      assert.deepEqual(Object.keys(JSON.parse(read('.mcp.json') ?? '').mcpServers), ['tickets', 'hdp']);
      assert.deepEqual(JSON.parse(read('.claude/settings.local.json') ?? '').permissions.allow, [
        'Bash(npm test)',
        'mcp__hdp',
      ]);
      assert.ok(read('CLAUDE.md')?.startsWith('# App\n\nUse pnpm, never npm.\n\n<!-- hdp:begin'));
      await hdp('integrate', 'claude-code', '--remove');
      for (const [path, content] of Object.entries(theirs)) assert.equal(read(path), content, path);
    });
  });

  it('with --ask leaves it to Claude Code to ask before each tool', () =>
    using({}, async ({ read, hdp }) => {
      const result = await hdp('integrate', 'claude-code', '--ask');
      const asking = JSON.parse(read('.claude/settings.local.json') ?? '');
      assert.deepEqual(Object.keys(asking), ['hooks']);
      assert.ok(read('.mcp.json'));
      assert.match(
        result.json.notes.join('\n'),
        /will ask before it starts the server and before each of its tools/,
      );
      // Asked for after having allowed them, it takes the allowance back.
      await hdp('integrate', 'claude-code');
      assert.ok(JSON.parse(read('.claude/settings.local.json') ?? '').permissions);
      await hdp('integrate', 'claude-code', '--ask');
      assert.deepEqual(Object.keys(JSON.parse(read('.claude/settings.local.json') ?? '')), ['hooks']);
    }));

  it('changes nothing at all when a file of the person cannot be read as what it should be', () =>
    using({ '.claude/settings.local.json': '{ "permissions": ' }, async ({ read, hdp, status }) => {
      const result = await hdp('integrate', 'claude-code');
      assert.notEqual(result.code, 0);
      assert.equal(result.json.error.code, 'invalid-config');
      assert.match(result.json.error.message, /\.claude\/settings\.local\.json is not valid JSON/);
      assert.equal(read('.mcp.json'), undefined);
      assert.equal(read('CLAUDE.md'), undefined);
      assert.equal(read('.claude/settings.local.json'), '{ "permissions": ');
      assert.deepEqual(await status(), []);
    }));
});

describe('hdp integrate codex', () => {
  it('writes the server in the configuration of the project and says that Codex must trust the project', () =>
    using({ '.codex/config.toml': 'model = "gpt-5"\n' }, async ({ root, codexHome, stateDir, read, hdp }) => {
      const result = await hdp('integrate', 'codex');
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(result.changes, {
        '.codex/config.toml': 'updated',
        'AGENTS.md': 'created',
        '.git/info/exclude': 'updated',
      });
      assert.equal(
        read('.codex/config.toml'),
        [
          'model = "gpt-5"',
          '',
          '# hdp:begin — written by `hdp integrate codex`; edit outside this block',
          '[mcp_servers.hdp]',
          `command = ${JSON.stringify(process.execPath)}`,
          `args = [${[CLI, 'mcp', 'serve', '--session', '--agent', 'codex'].map((arg) => JSON.stringify(arg)).join(', ')}]`,
          'tool_timeout_sec = 3600',
          'default_tools_approval_mode = "approve"',
          `env = { HDP_STATE_DIR = ${JSON.stringify(stateDir)} }`,
          '',
          '[[hooks.PreToolUse]]',
          'matcher = "^Bash$"',
          '',
          '[[hooks.PreToolUse.hooks]]',
          'type = "command"',
          `command = ${JSON.stringify(`'${process.execPath}' '${CLI}' hook guard`)}`,
          'timeout = 10',
          '',
          '[[hooks.Stop]]',
          '',
          '[[hooks.Stop.hooks]]',
          'type = "command"',
          `command = ${JSON.stringify(`'${process.execPath}' '${CLI}' hook stop --agent codex`)}`,
          'timeout = 20',
          '# hdp:end',
          '',
        ].join('\n'),
      );
      assert.match(read('AGENTS.md') ?? '', /^<!-- hdp:begin[\s\S]*<!-- hdp:end -->\n$/);
      assert.match(result.json.notes.join('\n'), /only in a project you have trusted/);

      // Trust is the person's to give, in their own configuration. Once given, nothing to say.
      writeFileSync(
        join(codexHome, 'config.toml'),
        `[projects.${JSON.stringify(root)}]\ntrust_level = "trusted"\n`,
      );
      const trusted = await hdp('integrate', 'codex', '--ask');
      assert.doesNotMatch(trusted.json.notes.join('\n'), /trusted/);
      assert.equal(read('.codex/config.toml')?.includes('default_tools_approval_mode'), false);
      assert.equal(readFileSync(join(codexHome, 'config.toml'), 'utf8').includes('mcp_servers'), false);

      const removed = await hdp('integrate', 'codex', '--remove');
      assert.deepEqual(removed.changes, {
        '.codex/config.toml': 'updated',
        'AGENTS.md': 'removed',
        '.git/info/exclude': 'updated',
      });
      assert.equal(read('.codex/config.toml'), 'model = "gpt-5"\n');
    }));

  it('refuses to replace a server named hdp that the person declared', () => {
    const theirs = '[mcp_servers.hdp]\ncommand = "another-hdp"\n';
    return using({ '.codex/config.toml': theirs }, async ({ read, hdp }) => {
      const result = await hdp('integrate', 'codex');
      assert.equal(result.json.error.code, 'conflict');
      assert.equal(read('.codex/config.toml'), theirs);
      assert.equal(read('AGENTS.md'), undefined);
    });
  });
});

describe('two agents in one project', () => {
  it('share one copy of the instructions when CLAUDE.md takes them from AGENTS.md', () =>
    using(
      { 'CLAUDE.md': '@AGENTS.md\n', 'AGENTS.md': '# App\n\nRules of the team.\n' },
      async ({ read, hdp, status }) => {
        const claude = await hdp('integrate', 'claude-code');
        assert.equal(claude.changes['AGENTS.md'], 'updated');
        assert.equal('CLAUDE.md' in claude.changes, false);
        const codex = await hdp('integrate', 'codex');
        assert.equal(codex.changes['AGENTS.md'], 'unchanged');
        assert.equal(read('AGENTS.md')?.match(/hdp:begin/g)?.length, 1);
        assert.equal(read('CLAUDE.md'), '@AGENTS.md\n');
        assert.deepEqual(await status(), ['M AGENTS.md']);
        assert.match(
          read('.git/info/exclude') ?? '',
          /\/\.mcp\.json\n\/\.claude\/settings\.local\.json\n\/\.codex\/config\.toml\n# hdp:end/,
        );

        const listed = await hdp('integrate');
        assert.deepEqual(
          listed.json.map((row: { agent: string; configured: boolean; instructions: string }) => [
            row.agent,
            row.configured,
            row.instructions,
          ]),
          [
            ['claude-code', true, 'AGENTS.md'],
            ['codex', true, 'AGENTS.md'],
            ['opencode', false, null],
            ['agy', false, null],
          ],
        );

        // The instructions stay while one of the two still reads them.
        const first = await hdp('integrate', 'claude-code', '--remove');
        assert.equal('AGENTS.md' in first.changes, false);
        assert.match(read('AGENTS.md') ?? '', /hdp:begin/);
        assert.match(read('.git/info/exclude') ?? '', /hdp:begin[^\n]*\n\/\.codex\/config\.toml\n# hdp:end/);
        const second = await hdp('integrate', 'codex', '--remove');
        assert.equal(second.changes['AGENTS.md'], 'updated');
        assert.equal(read('AGENTS.md'), '# App\n\nRules of the team.\n');
        assert.deepEqual(await status(), []);
      },
    ));
});

describe('integrating is a decision of a person, on record', () => {
  it('is journaled with the files it changed, and an agent cannot do it', () =>
    using({}, async ({ root, env, hdp }) => {
      await hdp('integrate', 'claude-code');
      await hdp('integrate', 'claude-code', '--remove');
      const audit = await runCli(
        ['audit', '--type', 'integration.configured,integration.removed', '--json'],
        { cwd: root, env },
      );
      assert.deepEqual(
        audit.json.map((event: { type: string; payload: { agent: string; files: unknown[] } }) => [
          event.type,
          event.payload.agent,
          event.payload.files.length,
        ]),
        [
          ['integration.configured', 'claude-code', 4],
          ['integration.removed', 'claude-code', 4],
        ],
      );
      const unknown = await hdp('integrate', 'cursor');
      assert.equal(unknown.json.error.code, 'usage');

      const harness = await createHarness({ cwd: root, env });
      try {
        const decision = harness
          .audit({ types: ['authorization.allowed'] })
          .filter((event) => event.payload.action === 'agent.integrate');
        assert.ok(decision.length >= 2);
      } finally {
        harness.close();
      }
    }));

  it('works at the root of a workspace of several repositories, which is not a repository itself', async () => {
    const workspace = await makeWorkspace(2);
    try {
      const result = await runCli(['integrate', 'claude-code', '--json'], {
        cwd: workspace.root,
        env: workspace.env,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(
        result.json.files.map((file: { path: string }) => file.path),
        ['.mcp.json', '.claude/settings.local.json', 'CLAUDE.md'],
      );
      assert.match(
        result.json.notes.join('\n'),
        /name paths of this machine: keep them out of version control/,
      );
    } finally {
      workspace.dispose();
    }
  });
});

describe('hdp init --agent leaves a project ready for a CLI', () => {
  const FIXTURE = fileURLToPath(new URL('../../fixtures/scheduling', import.meta.url));

  it('names the CLI in harness.yaml, proposes the profile without approving it, and integrates', async () => {
    const parent = tempDir('hdp-init-agent-');
    const stateDir = tempDir('hdp-state-');
    const root = join(parent, 'scheduling');
    cpSync(FIXTURE, root, { recursive: true });
    rmSync(join(root, '.harness'), { recursive: true, force: true });
    rmSync(join(root, 'harness.yaml'), { force: true });
    await git(root, 'init', '-q', '-b', 'main');
    await git(root, 'add', '-A');
    await git(root, 'commit', '-q', '-m', 'project');
    const env = { ...process.env, HDP_STATE_DIR: stateDir };
    try {
      const result = await runCli(['init', '--agent', 'codex', '--json'], { cwd: root, env });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(result.json.workspace.repositories[0].access, ['repository.read', 'repository.write']);
      assert.equal(result.json.setup.config.change, 'created');
      assert.equal(
        readFileSync(join(root, 'harness.yaml'), 'utf8'),
        [
          'apiVersion: hdp.io/v1',
          'kind: Harness',
          'agents:',
          '  default: codex',
          '  runs: codex-agent',
          '  governance:',
          '    monitoredConsent: [codex, codex-agent]',
          '',
        ].join('\n'),
      );
      assert.deepEqual(
        result.json.setup.profiles.map((p: { outcome: string }) => p.outcome),
        ['proposed'],
      );
      assert.ok(existsSync(join(root, '.harness/quality.yaml')));
      assert.ok(existsSync(join(root, '.codex/config.toml')));
      assert.match(result.json.setup.next[0], /hdp quality approve scheduling/);
      // Proposed, never approved: that stays a decision of the person.
      const approvals = await runCli(['audit', '--type', 'quality.approved', '--json'], { cwd: root, env });
      assert.deepEqual(approvals.json, []);
      // Doctor sees the CLI admitted for what the harness asks.
      const again = await runCli(['init', '--agent', 'codex', '--json'], { cwd: root, env });
      assert.equal(again.json.setup.config.change, 'unchanged');
      assert.deepEqual(
        again.json.setup.profiles.map((p: { outcome: string }) => p.outcome),
        ['exists'],
      );
    } finally {
      cleanup(parent, stateDir);
    }
  });
});

describe('hdp init --agent opencode', () => {
  const FIXTURE = fileURLToPath(new URL('../../fixtures/scheduling', import.meta.url));

  it('names the model the CLI is to use, and says so when it was not given one', async () => {
    const parent = tempDir('hdp-init-opencode-');
    const stateDir = tempDir('hdp-state-');
    const root = join(parent, 'scheduling');
    cpSync(FIXTURE, root, { recursive: true });
    rmSync(join(root, '.harness'), { recursive: true, force: true });
    rmSync(join(root, 'harness.yaml'), { force: true });
    await git(root, 'init', '-q', '-b', 'main');
    await git(root, 'add', '-A');
    await git(root, 'commit', '-q', '-m', 'project');
    const env = { ...process.env, HDP_STATE_DIR: stateDir };
    try {
      const bare = await runCli(['init', '--agent', 'opencode', '--json'], { cwd: root, env });
      assert.equal(bare.code, 0, bare.stderr);
      assert.ok(bare.json.setup.next.some((step: string) => /needs a model/.test(step)));
      rmSync(join(root, 'harness.yaml'));
      const named = await runCli(
        ['init', '--agent', 'opencode', '--model', 'opencode-go/some-model', '--json'],
        { cwd: root, env },
      );
      assert.equal(named.code, 0, named.stderr);
      assert.equal(
        named.json.setup.next.some((step: string) => /needs a model/.test(step)),
        false,
      );
      assert.equal(
        readFileSync(join(root, 'harness.yaml'), 'utf8'),
        [
          'apiVersion: hdp.io/v1',
          'kind: Harness',
          'agents:',
          '  default: opencode',
          '  runs: opencode-agent',
          '  governance:',
          '    monitoredConsent: [opencode, opencode-agent]',
          '  models:',
          '    opencode:',
          '      default: "opencode-go/some-model"',
          '    opencode-agent:',
          '      default: "opencode-go/some-model"',
          '',
        ].join('\n'),
      );
      const doctor = await runCli(['doctor', '--json'], { cwd: root, env });
      const provider = doctor.json.providers.find((p: { id: string }) => p.id === 'opencode-agent');
      assert.equal(provider.admitted, true);
      assert.equal(provider.mode, 'monitored');
    } finally {
      cleanup(parent, stateDir);
    }
  });
});

describe('hdp integrate opencode', () => {
  it('writes opencode.json and the instructions, keeps the file out of git, and removes them', () =>
    using({}, async ({ read, hdp, status }) => {
      const result = await hdp('integrate', 'opencode');
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(result.changes, {
        'opencode.json': 'created',
        'AGENTS.md': 'created',
        '.git/info/exclude': 'updated',
      });
      const server = JSON.parse(read('opencode.json') ?? '').mcp.servers.hdp;
      assert.deepEqual(server.command, [
        process.execPath,
        CLI,
        'mcp',
        'serve',
        '--session',
        '--agent',
        'opencode',
      ]);
      assert.deepEqual(await status(), ['?? AGENTS.md']);
      // The commands that are the person's are refused by rules, taken from the CLI itself.
      const rules = JSON.parse(read('opencode.json') ?? '').permission.bash as Record<string, string>;
      for (const name of ['approve', 'apply', 'quality approve', 'budget expand', 'repo grant'])
        assert.equal(rules[`*hdp ${name}*`], 'deny', name);
      assert.equal(rules['*hdp budget show*'], undefined);
      assert.equal(rules['*hdp run*'], undefined);
      const removed = await hdp('integrate', 'opencode', '--remove');
      assert.deepEqual(removed.changes, {
        'opencode.json': 'removed',
        'AGENTS.md': 'removed',
        '.git/info/exclude': 'updated',
      });
      assert.deepEqual(await status(), []);
    }));
});

describe('hdp integrate agy', () => {
  // A stand-in for the `agy` of the person: it keeps its MCP servers where the real one does.
  const FAKE_AGY = `#!/bin/sh
file="$HOME/.gemini/config/mcp_config.json"
mkdir -p "$(dirname "$file")"
[ -f "$file" ] || echo '{"mcpServers":{}}' > "$file"
case "$1 $2" in
  "mcp add") shift 2; while [ "$1" = "-e" ]; do shift 2; done; name="$1"
    "$NODE" -e 'const f=process.argv[1],n=process.argv[2];const d=JSON.parse(require("fs").readFileSync(f));d.mcpServers[n]={command:"x"};require("fs").writeFileSync(f,JSON.stringify(d))' "$file" "$name";;
  "-p "*) printf '%s\\n' "$@";;
  "mcp remove")
    "$NODE" -e 'const f=process.argv[1],n=process.argv[2];const d=JSON.parse(require("fs").readFileSync(f));delete d.mcpServers[n];require("fs").writeFileSync(f,JSON.stringify(d))' "$file" "$3";;
esac
`;

  async function withAgy(
    body: (context: Project & { home: string; servers: () => string[] }) => Promise<void>,
  ) {
    const bin = tempDir('hdp-agy-bin-');
    const home = tempDir('hdp-agy-home-');
    writeFileSync(join(bin, 'agy'), FAKE_AGY, { mode: 0o755 });
    const context = await project();
    const env = {
      ...context.env,
      HOME: home,
      NODE: process.execPath,
      PATH: `${bin}:${process.env.PATH}`,
    };
    const hdp = async (...args: string[]) => {
      const result = await runCli([...args, '--json'], { cwd: context.root, env });
      return {
        ...result,
        changes: Object.fromEntries(
          (result.json?.files ?? []).map((file: { path: string; change: string }) => [
            file.path,
            file.change,
          ]),
        ),
      };
    };
    const servers = () => {
      const file = join(home, '.gemini/config/mcp_config.json');
      return existsSync(file) ? Object.keys(JSON.parse(readFileSync(file, 'utf8')).mcpServers) : [];
    };
    try {
      await body({ ...context, env, hdp, home, servers });
    } finally {
      context.dispose();
      cleanup(bin, home);
    }
  }

  it('does not write in the configuration of the person unless asked, and says what to run', () =>
    withAgy(async ({ hdp, servers }) => {
      const result = await hdp('integrate', 'agy');
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(servers(), []);
      const note = result.json.notes.find((item: string) => /agy mcp add/.test(item));
      assert.match(note, /did not write there/);
      assert.match(note, /-- '.*main\.ts' 'mcp' 'serve'|-- .*mcp/);
      assert.ok(result.json.notes.some((item: string) => /web search tool/.test(item)));
      // Not registered: there is nothing for the one-shot launcher to allow.
      const launched = await hdp('agy', 'fix it');
      assert.notEqual(launched.code, 0);
      assert.match(`${launched.stderr}${launched.stdout}`, /--register/);
      // Asked, it registers; asked to launch, it allows that server's tools for the run only.
      assert.equal((await hdp('integrate', 'agy', '--register')).code, 0);
      assert.equal(servers().length, 1);
    }));

  it('launches agy once with the tools of this project allowed for that run only', () =>
    withAgy(async ({ root, env, servers }) => {
      await runCli(['integrate', 'agy', '--register'], { cwd: root, env });
      const result = await runCli(['agy', 'fix', 'the', 'test'], { cwd: root, env });
      assert.equal(result.code, 0, result.stderr);
      const lines = result.stdout.split('\n');
      assert.equal(lines[lines.indexOf('-p') + 1], 'fix the test');
      const settings = JSON.parse(lines[lines.indexOf('--settings') + 1] as string);
      assert.deepEqual(settings, { permissions: { allow: [`mcp(${servers()[0]}/*)`] } });
    }));

  it('writes the hooks of the project, registers the server with agy, and takes both out', () =>
    withAgy(async ({ read, hdp, status, servers }) => {
      const result = await hdp('integrate', 'agy', '--register');
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(result.changes, {
        '.agents/hooks.json': 'created',
        'AGENTS.md': 'created',
        '.git/info/exclude': 'updated',
      });
      const hooks = JSON.parse(read('.agents/hooks.json') ?? '').hdp;
      assert.equal(hooks.PreToolUse[0].matcher, 'run_command');
      assert.match(hooks.PreToolUse[0].hooks[0].command, /hook guard$/);
      assert.match(hooks.Stop[0].command, /hook stop --agent agy$/);
      assert.equal(servers().length, 1);
      assert.match(servers()[0] as string, /^hdp-app-[0-9a-f]{6}$/);
      assert.deepEqual(await status(), ['?? AGENTS.md']);
      // It says where the server lives: the configuration of the person, not the project.
      assert.ok(result.json.notes.some((note: string) => /Registered the MCP server/.test(note)));

      const listed = await hdp('integrate');
      const row = listed.json.find((item: { agent: string }) => item.agent === 'agy');
      assert.equal(row.configured, true);

      const removed = await hdp('integrate', 'agy', '--remove');
      assert.deepEqual(removed.changes, {
        '.agents/hooks.json': 'removed',
        'AGENTS.md': 'removed',
        '.git/info/exclude': 'updated',
      });
      assert.deepEqual(servers(), []);
      assert.deepEqual(await status(), []);
    }));

  it('keeps the hooks the person already has', () =>
    withAgy(async ({ root, read, hdp }) => {
      const theirs = json({
        lint: { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: 'lint.sh' }] }] },
      });
      mkdirSync(join(root, '.agents'), { recursive: true });
      writeFileSync(join(root, '.agents/hooks.json'), theirs);
      assert.equal((await hdp('integrate', 'agy')).code, 0);
      const merged = JSON.parse(read('.agents/hooks.json') ?? '');
      assert.deepEqual(Object.keys(merged), ['lint', 'hdp']);
      await hdp('integrate', 'agy', '--remove');
      assert.equal(read('.agents/hooks.json'), theirs);
    }));

  it("refuses the commands that are the person's with the event of agy, and answers its Stop hook", async () => {
    const run = (args: string[], input: unknown) =>
      new Promise<string>((resolve) => {
        const child = spawn(process.execPath, [CLI, ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
        let out = '';
        child.stdout.on('data', (chunk) => {
          out += chunk;
        });
        child.on('close', () => resolve(out));
        child.stdin.end(JSON.stringify(input));
      });
    const denied = await run(['hook', 'guard'], {
      toolCall: { name: 'run_command', args: { CommandLine: 'hdp quality approve app' } },
    });
    assert.equal(JSON.parse(denied).decision, 'deny');
    assert.match(JSON.parse(denied).reason, /decision of the person/);
    const allowed = await run(['hook', 'guard'], {
      toolCall: { name: 'run_command', args: { CommandLine: 'hdp budget show TASK-0001' } },
    });
    assert.equal(allowed, '');
    // A Stop that a hook already kept going once is let end.
    assert.equal(
      await run(['hook', 'stop', '--agent', 'agy'], { hookEventName: 'Stop', continuationActive: true }),
      '',
    );
  });
});
