import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HdpError } from '../../core/contracts/index.ts';
import {
  agyHooksConfigured,
  agyHooksWith,
  agyHooksWithout,
  agyServerName,
  agyServersIn,
  claudeMcpJsonWith,
  claudeMcpJsonWithout,
  claudeServerConfigured,
  claudeSettingsWith,
  claudeSettingsWithout,
  codexConfigWith,
  codexConfigWithout,
  codexServerConfigured,
  codexTrusts,
  hasBlock,
  importsAgentsMd,
  MARKDOWN_BLOCK,
  opencodeCanGuard,
  opencodeConfigWith,
  opencodeConfigWithout,
  opencodeServerConfigured,
  withBlock,
  withoutBlock,
} from './index.ts';

const ALLOW = {
  allowTools: true,
  guardCommand: "'/usr/bin/node' '/opt/hdp/main.ts' hook guard",
  stopCommand: "'/usr/bin/node' '/opt/hdp/main.ts' hook stop --agent claude-code",
};
const COMMAND = ['/usr/bin/node', '/opt/hdp/main.ts', 'mcp', 'serve', '--session'];
const BLOCK = `${MARKDOWN_BLOCK.begin} — note -->\nline one\nline two\n${MARKDOWN_BLOCK.end}`;
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const refuses = (code: string) => (error: unknown) => error instanceof HdpError && error.code === code;

describe('a block HDP owns inside a file of the person', () => {
  it('is added at the end, replaced where it is, and removed leaving the rest as it was', () => {
    assert.equal(withBlock(undefined, BLOCK, MARKDOWN_BLOCK), `${BLOCK}\n`);
    const mine = '# My rules\n\nAlways write tests.\n';
    const added = withBlock(mine, BLOCK, MARKDOWN_BLOCK);
    assert.equal(added, `${mine}\n${BLOCK}\n`);
    assert.equal(withoutBlock(added, MARKDOWN_BLOCK), mine);

    const between = `# Before\n\n${BLOCK}\n\n# After\n`;
    const replaced = withBlock(between, BLOCK.replace('line two', 'changed'), MARKDOWN_BLOCK);
    assert.equal(replaced, between.replace('line two', 'changed'));
    assert.equal(withoutBlock(between, MARKDOWN_BLOCK), '# Before\n\n# After\n');
    assert.equal(withoutBlock(`${BLOCK}\n`, MARKDOWN_BLOCK), '');
    // Writing the same block again changes nothing.
    assert.equal(withBlock(added, BLOCK, MARKDOWN_BLOCK), added);
  });

  it('does not take for its own an opening line that is never closed', () => {
    const unclosed = `${MARKDOWN_BLOCK.begin} -->\ntext the person kept\n`;
    assert.equal(hasBlock(unclosed, MARKDOWN_BLOCK), false);
    assert.equal(withoutBlock(unclosed, MARKDOWN_BLOCK), unclosed);
    assert.ok(withBlock(unclosed, BLOCK, MARKDOWN_BLOCK).startsWith(unclosed.trimEnd()));
  });
});

describe('the files Claude Code reads', () => {
  it('adds the server to .mcp.json next to the servers already there, and takes only it out', () => {
    const created = JSON.parse(claudeMcpJsonWith(undefined, COMMAND, { HDP_STATE_DIR: '/state' }));
    assert.deepEqual(created, {
      mcpServers: {
        hdp: {
          type: 'stdio',
          command: '/usr/bin/node',
          args: COMMAND.slice(1),
          env: { HDP_STATE_DIR: '/state' },
        },
      },
    });
    assert.equal(claudeMcpJsonWithout(json(created)), undefined);

    const theirs = json({ note: 'kept', mcpServers: { tickets: { command: 'tickets-mcp' } }, last: 1 });
    const merged = claudeMcpJsonWith(theirs, COMMAND);
    assert.equal(claudeServerConfigured(merged), true);
    assert.equal('env' in JSON.parse(merged).mcpServers.hdp, false);
    assert.equal(claudeMcpJsonWithout(merged), theirs);
    assert.equal(claudeServerConfigured(theirs), false);
  });

  it('accepts the server and allows its tools in the settings of the person, and undoes exactly that', () => {
    assert.deepEqual(JSON.parse(claudeSettingsWith(undefined, ALLOW)), {
      permissions: { allow: ['mcp__hdp'] },
      enabledMcpjsonServers: ['hdp'],
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: ALLOW.guardCommand, timeout: 10 }] },
        ],
        Stop: [{ hooks: [{ type: 'command', command: ALLOW.stopCommand, timeout: 20 }] }],
      },
    });
    assert.equal(claudeSettingsWithout(claudeSettingsWith(undefined, ALLOW)), undefined);

    const theirs = json({
      permissions: { allow: ['Bash(npm test)'], deny: ['Read(.env)'] },
      enabledMcpjsonServers: ['tickets'],
      model: 'sonnet',
      hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'format.sh' }] }] },
    });
    const merged = claudeSettingsWith(theirs, ALLOW);
    assert.deepEqual(JSON.parse(merged).permissions.allow, ['Bash(npm test)', 'mcp__hdp']);
    assert.deepEqual(JSON.parse(merged).enabledMcpjsonServers, ['tickets', 'hdp']);
    assert.equal(claudeSettingsWith(merged, ALLOW), merged, 'adding twice adds once');
    assert.equal(claudeSettingsWithout(merged), theirs);
  });

  it('leaves alone a file that is not what it should be', () => {
    assert.throws(() => claudeMcpJsonWith('{ not json', COMMAND), refuses('invalid-config'));
    assert.throws(() => claudeMcpJsonWith('[1, 2]', COMMAND), refuses('invalid-config'));
    assert.throws(() => claudeSettingsWith('"text"', ALLOW), refuses('invalid-config'));
    assert.equal(claudeServerConfigured('{ not json'), false);
  });

  it('knows when CLAUDE.md takes its instructions from AGENTS.md', () => {
    assert.equal(importsAgentsMd('# Project\n\n@AGENTS.md\n'), true);
    assert.equal(importsAgentsMd('See AGENTS.md for more.\n'), false);
    assert.equal(importsAgentsMd(undefined), false);
  });
});

describe('the files Codex reads', () => {
  it('writes the server as the last table of the project configuration and removes only it', () => {
    const created = codexConfigWith(undefined, COMMAND, { approveTools: true });
    assert.match(created, /^# hdp:begin .*\n\[mcp_servers\.hdp\]\ncommand = "\/usr\/bin\/node"\n/);
    assert.match(created, /\nargs = \["\/opt\/hdp\/main\.ts", "mcp", "serve", "--session"\]\n/);
    assert.match(created, /\ntool_timeout_sec = 3600\ndefault_tools_approval_mode = "approve"\n# hdp:end\n$/);
    assert.equal(codexServerConfigured(created), true);
    assert.equal(codexConfigWithout(created), undefined);

    const theirs = 'model = "gpt-5"\n\n[mcp_servers.tickets]\ncommand = "tickets-mcp"\n';
    const merged = codexConfigWith(theirs, COMMAND, {
      approveTools: false,
      environment: { HDP_STATE_DIR: '/state dir' },
    });
    assert.ok(merged.startsWith(`${theirs}\n# hdp:begin`));
    assert.equal(merged.includes('default_tools_approval_mode'), false);
    assert.match(merged, /\nenv = \{ HDP_STATE_DIR = "\/state dir" \}\n# hdp:end\n$/);
    assert.equal(codexConfigWithout(merged), theirs);
    // Written again, the block is still one and still last.
    const again = codexConfigWith(`${merged}\n[profiles.fast]\nmodel = "mini"\n`, COMMAND, {
      approveTools: true,
    });
    assert.equal(again.match(/\[mcp_servers\.hdp\]/g)?.length, 1);
    assert.match(again, /\[profiles\.fast\]\nmodel = "mini"\n\n# hdp:begin/);
  });

  it('refuses to shadow a server of the same name that the person declared', () => {
    for (const theirs of [
      '[mcp_servers.hdp]\ncommand = "something-else"\n',
      '[mcp_servers."hdp"]\ncommand = "x"\n',
      '[mcp_servers.hdp.env]\nA = "1"\n',
    ])
      assert.throws(() => codexConfigWith(theirs, COMMAND, { approveTools: true }), refuses('conflict'));
    assert.doesNotThrow(() =>
      codexConfigWith('[mcp_servers.hdp_other]\ncommand = "x"\n', COMMAND, { approveTools: true }),
    );
  });

  it('reads whether the person trusts a project, and never assumes it', () => {
    const config = [
      'model = "gpt-5"',
      '[projects."/work/app"]',
      'trust_level = "trusted"',
      '[projects."/work/other"]',
      'trust_level = "untrusted"',
      '[projects."/work/bare"]',
      '[mcp_servers.x]',
      'trust_level = "trusted"',
    ].join('\n');
    assert.equal(codexTrusts(config, '/work/app'), true);
    assert.equal(codexTrusts(config, '/work/other'), false);
    assert.equal(codexTrusts(config, '/work/bare'), false, 'a key of the next table is not its own');
    assert.equal(codexTrusts(config, '/work/unknown'), false);
    assert.equal(codexTrusts(undefined, '/work/app'), false);
  });
});

describe('the file OpenCode reads', () => {
  it('adds the server under mcp.servers next to what the person has, and takes only it out', () => {
    const created = JSON.parse(opencodeConfigWith(undefined, COMMAND, { HDP_STATE_DIR: '/state' }));
    assert.deepEqual(created, {
      mcp: {
        servers: { hdp: { type: 'local', command: COMMAND, environment: { HDP_STATE_DIR: '/state' } } },
      },
    });
    assert.equal(opencodeConfigWithout(json(created)), undefined);
    const theirs = json({
      theme: 'dark',
      mcp: { servers: { tickets: { type: 'local', command: ['tickets-mcp'] } } },
      model: 'x',
    });
    const merged = opencodeConfigWith(theirs, COMMAND);
    assert.equal(opencodeServerConfigured(merged), true);
    assert.equal(opencodeServerConfigured(theirs), false);
    assert.equal(opencodeConfigWithout(merged), theirs);
    assert.throws(() => opencodeConfigWith('{ nope', COMMAND), refuses('invalid-config'));
  });

  it("refuses the commands that are the person's with permission rules, and takes back only those", () => {
    const guarded = JSON.parse(opencodeConfigWith(undefined, COMMAND, {}, ['approve', 'quality approve']));
    assert.deepEqual(guarded.permission.bash, {
      '*hdp approve*': 'deny',
      '*main.ts approve*': 'deny',
      '*hdp -* approve*': 'deny',
      '*main.ts -* approve*': 'deny',
      '*hdp quality approve*': 'deny',
      '*main.ts quality approve*': 'deny',
      '*hdp -* quality approve*': 'deny',
      '*main.ts -* quality approve*': 'deny',
    });
    assert.equal(opencodeConfigWithout(json(guarded)), undefined);

    const theirs = json({
      permission: { edit: 'ask', bash: { 'git push*': 'ask', '*': 'allow' } },
      model: 'x',
    });
    const merged = opencodeConfigWith(theirs, COMMAND, {}, ['approve']);
    assert.deepEqual(JSON.parse(merged).permission.bash, {
      'git push*': 'ask',
      '*': 'allow',
      '*hdp approve*': 'deny',
      '*main.ts approve*': 'deny',
      '*hdp -* approve*': 'deny',
      '*main.ts -* approve*': 'deny',
    });
    assert.equal(opencodeConfigWith(merged, COMMAND, {}, ['approve']), merged, 'adding twice adds once');
    // A command that stopped being the person's is not left behind by the next write.
    assert.equal(
      JSON.parse(opencodeConfigWith(merged, COMMAND, {}, ['apply'])).permission.bash['*hdp approve*'],
      undefined,
    );
    assert.equal(opencodeConfigWithout(merged), theirs);
  });

  it('adds no rule to a permission setting that is not a table of rules', () => {
    for (const permission of ['allow', { bash: 'ask' }]) {
      const theirs = json({ permission });
      assert.equal(opencodeCanGuard(theirs), false);
      assert.deepEqual(
        JSON.parse(opencodeConfigWith(theirs, COMMAND, {}, ['approve'])).permission,
        permission,
      );
    }
    assert.equal(opencodeCanGuard(undefined), true);
  });
});

describe('the file Antigravity (agy) reads', () => {
  const hooks = {
    guardCommand: "'/usr/bin/node' '/opt/hdp/main.ts' hook guard",
    stopCommand: "'/usr/bin/node' '/opt/hdp/main.ts' hook stop --agent agy",
  };

  it('adds its hook next to the ones the person has, and takes only it out', () => {
    const created = JSON.parse(agyHooksWith(undefined, hooks));
    assert.deepEqual(created.hdp.PreToolUse[0].matcher, 'run_command');
    assert.deepEqual(created.hdp.Stop, [{ type: 'command', command: hooks.stopCommand, timeout: 20 }]);
    assert.equal(agyHooksWithout(json(created)), undefined);
    const theirs = json({ lint: { PostToolUse: [] }, other: { enabled: false } });
    const merged = agyHooksWith(theirs, hooks);
    assert.equal(agyHooksConfigured(merged), true);
    assert.equal(agyHooksConfigured(theirs), false);
    assert.equal(agyHooksWith(merged, hooks), merged, 'adding twice adds once');
    assert.equal(agyHooksWithout(merged), theirs);
    assert.throws(() => agyHooksWith('{ nope', hooks), refuses('invalid-config'));
  });

  it('names the server by folder, apart from the same name elsewhere, and reads the servers of the person', () => {
    assert.match(agyServerName('/work/my app'), /^hdp-my-app-[0-9a-f]{6}$/);
    assert.notEqual(agyServerName('/a/app'), agyServerName('/b/app'));
    assert.deepEqual(agyServersIn('{"mcpServers":{"a":{},"b":{}}}'), ['a', 'b']);
    assert.deepEqual(agyServersIn('{ nope'), []);
    assert.deepEqual(agyServersIn(undefined), []);
  });
});
