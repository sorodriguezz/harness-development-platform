// Integration with the coding agent a person already uses (Claude Code, Codex): the agent
// keeps the conversation, and HDP joins it as an MCP server plus a few lines of instructions.
// Turning it on is an act of the person: it lets that agent open, verify and delegate tasks
// with their authority (see session.ts for what bounds it). Everything written is a file of
// the project that can be read, and `remove` takes out exactly what was put in.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AGENT_INSTRUCTIONS,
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
  TOML_BLOCK,
  withBlock,
  withoutBlock,
} from '../../adapters/integrations/index.ts';
import { HdpError, type Principal } from '../../core/contracts/index.ts';
import type { AssuranceUseCases } from './assurance.ts';
import type { HarnessParts } from './harness.ts';

export const INTEGRATION_AGENTS = ['claude-code', 'codex', 'opencode', 'agy'] as const;
export type IntegrationAgent = (typeof INTEGRATION_AGENTS)[number];

export interface IntegrateOptions {
  /** How this installation of hdp is started: the executable and the arguments before its command. */
  command: string[];
  /** Leave it to the agent to ask the person before each tool, instead of allowing them now. */
  ask?: boolean;
  /** `provider/model` for the CLI that runs tasks, written to a new harness.yaml. */
  model?: string;
  /**
   * The commands of `hdp` that are decisions of the person ("approve", "quality approve"…),
   * from the registry of the CLI. An agent whose permissions are rules over commands, not a
   * hook, gets them refused.
   */
  personOnly?: string[];
  /** agy keeps its MCP servers in the configuration of the person: only with this does HDP write there. */
  register?: boolean;
}

export interface FileChange {
  path: string;
  change: 'created' | 'updated' | 'unchanged' | 'removed';
}

/** A file and what it will hold; nothing when it will hold nothing. */
type Planned = [path: string, content: string | undefined];

export interface IntegrationResult {
  agent: IntegrationAgent;
  action: 'configured' | 'removed';
  root: string;
  files: FileChange[];
  notes: string[];
}

export interface SetupResult {
  agent: IntegrationAgent;
  config: FileChange;
  profiles: { repositoryId: string; outcome: 'proposed' | 'exists' | 'nothing-detected'; path?: string }[];
  integration: IntegrationResult;
  /** What the person still has to do, in order. */
  next: string[];
}

export interface IntegrationStatus {
  agent: IntegrationAgent;
  configured: boolean;
  server: string;
  instructions: string | null;
  notes: string[];
}

/** The providers of each CLI: the one that answers an inference and the one that edits code. */
/** OpenCode names its model as provider/model, and its own default can be gated by the account. */
const AGENT_PROVIDERS: Record<IntegrationAgent, { default: string; runs: string; needsModel?: true }> = {
  'claude-code': { default: 'claude-code', runs: 'claude-code-agent' },
  codex: { default: 'codex', runs: 'codex-agent' },
  opencode: { default: 'opencode', runs: 'opencode-agent', needsModel: true },
  agy: { default: 'agy', runs: 'agy-agent' },
};
const COMMANDS: Record<IntegrationAgent, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  opencode: 'opencode',
  agy: 'agy',
};
const AGY_HOOKS = '.agents/hooks.json';
const OPENCODE_CONFIG = 'opencode.json';
/** The hook command: this installation of hdp, quoted for a shell, and the guard. */
const hookCommand = (command: string[], hook: 'guard' | 'stop', agent: string): string =>
  `${command.map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(' ')} hook ${hook}${hook === 'stop' ? ` --agent ${agent}` : ''}`;
const CLAUDE_MCP = '.mcp.json';
const CLAUDE_SETTINGS = '.claude/settings.local.json';
const CLAUDE_MD = 'CLAUDE.md';
const AGENTS_MD = 'AGENTS.md';
const CODEX_CONFIG = '.codex/config.toml';
const GIT_EXCLUDE = '.git/info/exclude';
/** Files that name paths of this machine or choices of this person: not for the repository. */
const PERSONAL_FILES: Record<IntegrationAgent, string[]> = {
  'claude-code': [CLAUDE_MCP, CLAUDE_SETTINGS],
  codex: [CODEX_CONFIG],
  opencode: [OPENCODE_CONFIG],
  agy: [AGY_HOOKS],
};
/** Where the state lives. An agent may start its servers without the variables of the shell. */
const STATE_VARIABLES = ['HDP_STATE_DIR', 'XDG_STATE_HOME'] as const;

export class IntegrationUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #assurance: AssuranceUseCases;

  constructor(parts: HarnessParts, principal: () => Principal, assurance: AssuranceUseCases) {
    this.#parts = parts;
    this.#principal = principal;
    this.#assurance = assurance;
  }

  /**
   * Leaves a workspace ready to work with an agent: the CLI that runs tasks named in
   * `harness.yaml` with the consent it needs, a quality profile proposed for each repository,
   * and the integration. Approving the profiles stays the person's: it is how a change is judged.
   */
  setup(agent: IntegrationAgent, options: IntegrateOptions): SetupResult {
    this.#authorize(agent);
    const config = this.#writeAgentsConfig(agent, options.model);
    const profiles: SetupResult['profiles'] = this.#parts.registry
      .list(this.#parts.workspace.id)
      .map((repository) => {
        try {
          const proposed = this.#assurance.proposeProfile(repository.id, true);
          return { repositoryId: repository.id, outcome: 'proposed' as const, path: proposed.path };
        } catch (error) {
          if (error instanceof HdpError && error.code === 'conflict')
            return { repositoryId: repository.id, outcome: 'exists' as const };
          if (error instanceof HdpError && error.code === 'not-found')
            return { repositoryId: repository.id, outcome: 'nothing-detected' as const };
          throw error;
        }
      });
    const integration = this.configure(agent, options);
    const next: string[] = [];
    for (const profile of profiles) {
      if (profile.outcome === 'nothing-detected')
        next.push(
          `${profile.repositoryId}: no build or test scripts were detected; write .harness/quality.yaml by hand`,
        );
      else
        next.push(
          `review ${profile.path ?? `${profile.repositoryId}'s .harness/quality.yaml`}, then \`hdp quality approve ${profile.repositoryId}\``,
        );
    }
    const providers = AGENT_PROVIDERS[agent];
    if (config.change === 'unchanged')
      next.push(`harness.yaml already exists: make sure its agents section names ${providers.runs}`);
    if (providers.needsModel && !options.model)
      next.push(
        `${agent} needs a model for HDP to run tasks with it: set agents.models.${providers.default}.default and agents.models.${providers.runs}.default to provider/model (see \`${COMMANDS[agent]} models\`), or run \`hdp init --agent ${agent} --model provider/model\` on a workspace without harness.yaml`,
      );
    if (agent === 'agy')
      next.push(
        'agy keeps its MCP servers in your own configuration: run `hdp integrate agy --register` (or the `agy mcp add` command it prints) so agy can use HDP. Its agent can also send the text of its web searches to the web; no permission rule can deny that tool',
      );
    next.push(`start \`${COMMANDS[agent]}\` in this directory`);
    return { agent, config, profiles, integration, next };
  }

  #writeAgentsConfig(agent: IntegrationAgent, model: string | undefined): FileChange {
    const providers = AGENT_PROVIDERS[agent];
    const path = 'harness.yaml';
    if (this.#read(path) !== undefined) return { path, change: 'unchanged' };
    const { default: single, runs } = providers;
    return this.#write(
      path,
      [
        'apiVersion: hdp.io/v1',
        'kind: Harness',
        'agents:',
        `  default: ${single}`,
        `  runs: ${runs}`,
        '  governance:',
        `    monitoredConsent: [${single}, ${runs}]`,
        ...(model
          ? [
              '  models:',
              `    ${single}:`,
              `      default: ${JSON.stringify(model)}`,
              `    ${runs}:`,
              `      default: ${JSON.stringify(model)}`,
            ]
          : []),
        '',
      ].join('\n'),
    );
  }

  get #root(): string {
    return this.#parts.workspace.root;
  }

  #read(path: string): string | undefined {
    const file = join(this.#root, path);
    return existsSync(file) && statSync(file).isFile() ? readFileSync(file, 'utf8') : undefined;
  }

  /** Writes, or removes when there is nothing left to hold, and says what changed. */
  #write(path: string, content: string | undefined): FileChange {
    const file = join(this.#root, path);
    const before = this.#read(path);
    if (content === undefined) {
      if (before === undefined) return { path, change: 'unchanged' };
      rmSync(file);
      return { path, change: 'removed' };
    }
    if (before === content) return { path, change: 'unchanged' };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return { path, change: before === undefined ? 'created' : 'updated' };
  }

  #configured(agent: IntegrationAgent): boolean {
    if (agent === 'claude-code') return claudeServerConfigured(this.#read(CLAUDE_MCP));
    if (agent === 'codex') return codexServerConfigured(this.#read(CODEX_CONFIG));
    if (agent === 'agy') return agyHooksConfigured(this.#read(AGY_HOOKS));
    return opencodeServerConfigured(this.#read(OPENCODE_CONFIG));
  }

  /** Where the person's own `agy` keeps its trusted folders and MCP servers. Only read here. */
  #agyFile(...path: string[]): string | undefined {
    const { env } = this.#parts;
    try {
      return readFileSync(join(env.HOME ?? homedir(), '.gemini', ...path), 'utf8');
    } catch {
      return undefined;
    }
  }

  #agyTrusts(): boolean {
    const text = this.#agyFile('antigravity-cli', 'settings.json');
    try {
      const trusted = (JSON.parse(text ?? '{}') as { trustedWorkspaces?: unknown }).trustedWorkspaces;
      return (
        Array.isArray(trusted) &&
        trusted.some((path) => path === this.#root || this.#root.startsWith(`${String(path)}/`))
      );
    } catch {
      return false;
    }
  }

  #agyRegistered(): boolean {
    return agyServersIn(this.#agyFile('config', 'mcp_config.json')).includes(agyServerName(this.#root));
  }

  /** Runs the CLI of the person; what it says is returned, never thrown. */
  #agy(args: string[]): { ok: boolean; output: string } {
    try {
      const output = execFileSync('agy', args, {
        env: this.#parts.env,
        encoding: 'utf8',
        timeout: 20_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { ok: true, output };
    } catch (error) {
      return { ok: false, output: String((error as { stderr?: unknown }).stderr ?? error).trim() };
    }
  }

  #agyUnregister(): string {
    const name = agyServerName(this.#root);
    const out = this.#agy(['mcp', 'remove', name]);
    return out.ok
      ? `Removed the MCP server \`${name}\` from agy.`
      : `Could not remove the MCP server from agy (${out.output.slice(0, 200)}). Run: agy mcp remove ${name}`;
  }

  #agyAddCommand(command: string[], environment: Record<string, string>): string {
    const quote = (part: string) => `'${part.replaceAll("'", "'\\''")}'`;
    const flags = Object.entries(environment).flatMap(([key, value]) => ['-e', quote(`${key}=${value}`)]);
    return [
      'agy mcp add',
      ...flags,
      agyServerName(this.#root),
      '--',
      ...[...command, '--cwd', this.#root].map(quote),
    ].join(' ');
  }

  /**
   * What starts `agy` for one prompt without a person at the keyboard: the tools of this
   * project's HDP server allowed for that run only, which `agy -p` cannot ask about.
   */
  agyHeadless(prompt: string): { command: string; args: string[] } {
    this.#authorize('agy');
    if (!this.#agyRegistered())
      throw new HdpError('not-found', 'the MCP server of this project is not registered in agy', {
        suggestedAction: 'run `hdp integrate agy --register`',
      });
    return {
      command: 'agy',
      args: [
        '-p',
        prompt,
        '--settings',
        JSON.stringify({ permissions: { allow: [`mcp(${agyServerName(this.#root)}/*)`] } }),
      ],
    };
  }

  /** `agy` keeps its servers in the configuration of the person: its own command writes there. */
  #agyRegister(command: string[], environment: Record<string, string>): string {
    const name = agyServerName(this.#root);
    if (this.#agyRegistered()) this.#agy(['mcp', 'remove', name]);
    const [program, ...rest] = [...command, '--cwd', this.#root];
    const flags = Object.entries(environment).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    const added = this.#agy(['mcp', 'add', ...flags, name, '--', program as string, ...rest]);
    return added.ok
      ? `Registered the MCP server \`${name}\` with \`agy mcp add\` (agy keeps its servers in your own configuration, for every folder).`
      : `Could not register the MCP server with agy (${added.output.slice(0, 200)}). Run: agy mcp add ${flags.join(' ')} ${name} -- ${[program, ...rest].join(' ')}`;
  }

  /** The instruction file an agent reads here. Claude Code may take its own from AGENTS.md. */
  #instructionFile(agent: IntegrationAgent): string {
    return agent !== 'claude-code' || importsAgentsMd(this.#read(CLAUDE_MD)) ? AGENTS_MD : CLAUDE_MD;
  }

  #serverCommand(agent: IntegrationAgent, command: string[]): string[] {
    if (command.length === 0 || command.some((part) => !part))
      throw new HdpError('usage', 'the command that starts hdp is empty');
    return [...command, 'mcp', 'serve', '--session', '--agent', agent];
  }

  /** Variables the server needs to find the same state the person's shell uses. */
  #serverEnvironment(): Record<string, string> {
    const { env } = this.#parts;
    return Object.fromEntries(
      STATE_VARIABLES.flatMap((name) => (env[name] ? [[name, env[name] as string]] : [])),
    );
  }

  /**
   * Keeps the personal files of the integrations out of the repository, in the ignore file
   * git keeps for this clone alone. Uncommitted files are otherwise part of every task's change.
   */
  #exclude(agents: IntegrationAgent[]): Planned | undefined {
    const gitDirectory = join(this.#root, '.git');
    if (!existsSync(gitDirectory) || !statSync(gitDirectory).isDirectory()) return undefined;
    const paths = agents.flatMap((agent) => PERSONAL_FILES[agent]).map((path) => `/${path}`);
    const existing = this.#read(GIT_EXCLUDE);
    if (paths.length === 0) {
      if (existing === undefined || !hasBlock(existing, TOML_BLOCK)) return undefined;
      return [GIT_EXCLUDE, withoutBlock(existing, TOML_BLOCK)];
    }
    const block = [
      `${TOML_BLOCK.begin} — written by \`hdp integrate\`: files of this machine`,
      ...paths,
      TOML_BLOCK.end,
    ].join('\n');
    return [GIT_EXCLUDE, withBlock(existing, block, TOML_BLOCK)];
  }

  #authorize(agent: IntegrationAgent): void {
    const { kernel, workspace } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'agent.integrate',
      resource: `agent:${agent}`,
      context: { workspaceId: workspace.id },
    });
  }

  #record(result: IntegrationResult): IntegrationResult {
    const { journal, workspace, user } = this.#parts;
    journal.append({
      type: result.action === 'configured' ? 'integration.configured' : 'integration.removed',
      workspaceId: workspace.id,
      principalId: user,
      payload: {
        agent: result.agent,
        files: result.files.filter((file) => file.change !== 'unchanged'),
      },
    });
    return result;
  }

  /** Lets a coding agent use HDP in this workspace. Running it again brings the files up to date. */
  configure(agent: IntegrationAgent, options: IntegrateOptions): IntegrationResult {
    this.#authorize(agent);
    const command = this.#serverCommand(agent, options.command);
    const environment = this.#serverEnvironment();
    // Everything is worked out before anything is written: a file of the person's that
    // cannot be read as what it should be stops the command with nothing changed.
    const planned: Planned[] = [];
    const notes: string[] = [];

    if (agent === 'claude-code') {
      planned.push([CLAUDE_MCP, claudeMcpJsonWith(this.#read(CLAUDE_MCP), command, environment)]);
      // Start from the person's settings without what an earlier run added, then add it again.
      const settings = this.#read(CLAUDE_SETTINGS);
      const base = settings === undefined ? undefined : claudeSettingsWithout(settings);
      planned.push([
        CLAUDE_SETTINGS,
        claudeSettingsWith(base, {
          allowTools: !options.ask,
          guardCommand: hookCommand(options.command, 'guard', agent),
          stopCommand: hookCommand(options.command, 'stop', agent),
        }),
      ]);
      if (options.ask)
        notes.push('Claude Code will ask before it starts the server and before each of its tools.');
      notes.push(
        'Hooks: one refuses, in that session, the `hdp` commands that are decisions of the person; another reminds the agent, once, to call task_verify before it finishes.',
      );
    } else if (agent === 'agy') {
      const hooks = this.#read(AGY_HOOKS);
      const base = hooks === undefined ? undefined : (agyHooksWithout(hooks) ?? undefined);
      planned.push([
        AGY_HOOKS,
        agyHooksWith(base, {
          guardCommand: hookCommand(options.command, 'guard', agent),
          stopCommand: hookCommand(options.command, 'stop', agent),
        }),
      ]);
      notes.push(
        'Hooks: one refuses, in that session, the `hdp` commands that are decisions of the person; another reminds the agent, once, to call task_verify before it finishes.',
      );
      if (!this.#agyTrusts())
        notes.push(
          'agy runs the hooks of a folder only after you trust it: start `agy` here once and accept. HDP only reads that list.',
        );
    } else if (agent === 'opencode') {
      const existing = this.#read(OPENCODE_CONFIG);
      const guard = options.personOnly ?? [];
      planned.push([OPENCODE_CONFIG, opencodeConfigWith(existing, command, environment, guard)]);
      if (!guard.length)
        notes.push('No rule refuses, in OpenCode, the `hdp` commands that are decisions of the person.');
      else if (!opencodeCanGuard(existing))
        notes.push(
          'The permission settings of opencode.json are not a table of rules, so none was added to refuse the `hdp` commands that are decisions of the person.',
        );
      else
        notes.push(
          'Permission rules refuse, in that session, the `hdp` commands that are decisions of the person (rules over the text of the command: `--cwd` before the command goes round them).',
        );
    } else {
      planned.push([
        CODEX_CONFIG,
        codexConfigWith(this.#read(CODEX_CONFIG), command, {
          approveTools: options.ask !== true,
          environment,
          guardCommand: hookCommand(options.command, 'guard', agent),
          stopCommand: hookCommand(options.command, 'stop', agent),
        }),
      ]);
      if (!codexTrusts(this.#codexUserConfig(), this.#root))
        notes.push(
          `Codex reads ${CODEX_CONFIG} only in a project you have trusted: start \`codex\` here once and accept, or run \`codex exec --trust\`.`,
        );
      if (options.ask) notes.push('Codex will ask before each tool of the server.');
      notes.push(
        'A hook refuses, in that session, the `hdp` commands that are decisions of the person. Codex asks you to trust a project hook the first time: review it and accept.',
      );
    }

    const instructions = this.#instructionFile(agent);
    planned.push([instructions, withBlock(this.#read(instructions), AGENT_INSTRUCTIONS, MARKDOWN_BLOCK)]);
    const personal = PERSONAL_FILES[agent];
    const excluded = this.#exclude(
      INTEGRATION_AGENTS.filter((other) => other === agent || this.#configured(other)),
    );
    if (excluded) planned.push(excluded);
    else
      notes.push(
        `${personal.join(' and ')} ${personal.length === 1 ? 'names' : 'name'} paths of this machine: keep ${personal.length === 1 ? 'it' : 'them'} out of version control.`,
      );

    const files = planned.map(([path, content]) => this.#write(path, content));
    if (agent === 'agy') {
      notes.push(
        options.register
          ? this.#agyRegister(command, environment)
          : this.#agyRegistered()
            ? `The MCP server \`${agyServerName(this.#root)}\` is already in your agy. It was not touched; \`--register\` brings it up to date.`
            : `agy keeps its MCP servers in your own configuration, so HDP did not write there. Register this one with: ${this.#agyAddCommand(command, environment)}   (or run \`hdp integrate agy --register\`).`,
      );
      notes.push(
        'agy has a web search tool that no permission rule can deny: even without a shell, its agent can send the text of its own queries to the web.',
      );
    }
    if (files.some((file) => file.path === instructions && file.change !== 'unchanged'))
      notes.push(
        `Commit ${instructions}: a file that is not committed counts as part of the change of the next task.`,
      );
    notes.push(
      `Start \`${COMMANDS[agent]}\` in this directory. HDP is the MCP server \`${agent === 'agy' ? agyServerName(this.#root) : 'hdp'}\`; a session that was already open has to be restarted.`,
    );
    return this.#record({ agent, action: 'configured', root: this.#root, files, notes });
  }

  /** Takes out what `configure` put in, and nothing else. */
  remove(agent: IntegrationAgent): IntegrationResult {
    this.#authorize(agent);
    const planned: Planned[] = [];
    const instructions = this.#instructionFile(agent);

    if (agent === 'claude-code') {
      const mcp = this.#read(CLAUDE_MCP);
      if (mcp !== undefined) planned.push([CLAUDE_MCP, claudeMcpJsonWithout(mcp)]);
      const settings = this.#read(CLAUDE_SETTINGS);
      if (settings !== undefined) planned.push([CLAUDE_SETTINGS, claudeSettingsWithout(settings)]);
    } else if (agent === 'agy') {
      const hooks = this.#read(AGY_HOOKS);
      if (hooks !== undefined) planned.push([AGY_HOOKS, agyHooksWithout(hooks)]);
    } else if (agent === 'opencode') {
      const config = this.#read(OPENCODE_CONFIG);
      if (config !== undefined) planned.push([OPENCODE_CONFIG, opencodeConfigWithout(config)]);
    } else {
      const config = this.#read(CODEX_CONFIG);
      if (config !== undefined) planned.push([CODEX_CONFIG, codexConfigWithout(config)]);
    }

    // The instructions stay while another integrated agent reads the same file.
    const others = INTEGRATION_AGENTS.filter((other) => other !== agent && this.#configured(other));
    const shared = others.some((other) => this.#instructionFile(other) === instructions);
    const text = this.#read(instructions);
    if (!shared && text !== undefined && hasBlock(text, MARKDOWN_BLOCK)) {
      const rest = withoutBlock(text, MARKDOWN_BLOCK);
      planned.push([instructions, rest.trim() ? rest : undefined]);
    }
    const excluded = this.#exclude(others);
    if (excluded) planned.push(excluded);

    const files = planned.map(([path, content]) => this.#write(path, content));
    const unregistered = agent === 'agy' && this.#agyRegistered() ? this.#agyUnregister() : undefined;
    const notes =
      files.some((file) => file.change !== 'unchanged') || unregistered
        ? ['A session of the agent that was already open keeps the server until it is restarted.']
        : [`${agent} was not integrated here: nothing was changed.`];
    if (unregistered) notes.push(unregistered);
    return this.#record({ agent, action: 'removed', root: this.#root, files, notes });
  }

  /** What is integrated in this workspace, read from the files themselves. */
  status(): IntegrationStatus[] {
    return INTEGRATION_AGENTS.map((agent) => {
      const configured = this.#configured(agent);
      const file = this.#instructionFile(agent);
      const text = this.#read(file);
      const instructed = text !== undefined && hasBlock(text, MARKDOWN_BLOCK);
      const notes: string[] = [];
      if (configured && !instructed) notes.push(`${file} does not tell the agent to use HDP`);
      if (agent === 'codex' && configured && !codexTrusts(this.#codexUserConfig(), this.#root))
        notes.push('Codex does not trust this project yet, so it ignores its configuration');
      if (agent === 'agy' && configured) {
        if (!this.#agyRegistered())
          notes.push('the MCP server is not registered in agy: run `hdp integrate agy` again');
        if (!this.#agyTrusts())
          notes.push('agy does not trust this folder yet, so it does not run its hooks');
      }
      return {
        agent,
        configured,
        server: PERSONAL_FILES[agent][0] as string,
        instructions: configured && instructed ? file : null,
        notes,
      };
    });
  }

  /** The person's own Codex configuration. Only read: trust is theirs to give. */
  #codexUserConfig(): string | undefined {
    const { env } = this.#parts;
    const file = join(env.CODEX_HOME ?? join(env.HOME ?? homedir(), '.codex'), 'config.toml');
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  }
}
