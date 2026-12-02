// Commands for packs, plugins, the configuration inspector, policies, skills of the user and
// the harness factory. They only show and ask: every rule is in the use cases.
import { stringify } from 'yaml';
import type { Harness } from '../../../platform/harness-factory/index.ts';
import { fields, table } from '../render.ts';
import { type Command, list, required } from '../shared.ts';

type Extensions = Harness['extensions'];
type Result<K extends keyof Extensions> = Extensions[K] extends (...args: never[]) => infer R
  ? Awaited<R>
  : never;

const short = (digest: string) => digest.replace(/^sha256:/, '').slice(0, 12);
const bullets = (title: string, items: string[]) =>
  items.length ? ['', title, ...items.map((item) => `  - ${item}`)] : [];

function renderPlugin(plugin: Result<'plugins'>['plugins'][number]): string {
  return fields([
    ['plugin', `${plugin.id}@${plugin.version}`],
    ['state', plugin.state],
    ['isolation', plugin.isolation ?? 'none'],
    ['trusted', plugin.trusted ? 'yes' : 'no'],
    ['provides', plugin.provides.map((item) => `${item.point}:${item.id} (${item.mode})`)],
    ['permissions requested', plugin.requestedPermissions],
    ['permissions granted', plugin.grantedPermissions],
    ['last error', plugin.lastError ?? null],
  ]);
}

function renderConformance(result: Result<'testPlugin'>): string {
  return [
    fields([
      ['plugin', `${result.id}@${result.version}`],
      [
        'isolation',
        result.isolation ?? 'none: needs a sandbox that confines it (os or container) or --trusted',
      ],
      ['conformance', result.passed ? 'PASSED' : 'FAILED'],
    ]),
    '',
    table(
      ['check', 'result', 'detail'],
      result.results.map((item) => [item.check, item.passed ? 'ok' : 'FAILED', item.detail]),
    ),
  ].join('\n');
}

function renderValidation(result: Result<'validate'>): string {
  const { footprint, lock } = result;
  return [
    fields([
      ['harness', result.valid ? 'VALID' : 'INVALID'],
      ['lockfile', lock.present ? (lock.current ? 'current' : 'out of date') : 'none'],
      ['fixed tokens before any task content', footprint.fixedTokens],
      ['fits the smallest context budget', footprint.fits ? 'yes' : 'no'],
    ]),
    ...bullets('Problems', result.problems),
  ].join('\n');
}

export const extensionCommands: Record<string, Command> = {
  'pack list': {
    usage: 'hdp pack list',
    summary: 'Packs available to this workspace, which are in use and where each one applies.',
    diagnostic: true,
    run: async (context) => (await context.harness()).extensions.packs(),
    render: ((result: Result<'packs'>) =>
      [
        table(
          ['pack', 'version', 'origin', 'status', 'provides', 'applies to'],
          result.packs.map((pack) => [
            pack.id,
            pack.version,
            pack.origin,
            pack.status,
            pack.provides.join(', '),
            Object.entries(result.activation)
              .filter(([, packs]) => packs.includes(pack.id))
              .map(([repository]) => repository)
              .join(', '),
          ]),
        ),
        ...bullets(
          'Problems',
          result.problems.map((problem) => `${problem.pack} [${problem.code}]: ${problem.message}`),
        ),
      ].join('\n')) as Command['render'],
  },
  'pack resolve': {
    usage: 'hdp pack resolve',
    summary: 'Resolve the requested packs: order, who provides each capability, and what does not fit.',
    diagnostic: true,
    run: async (context) => (await context.harness()).extensions.packs(),
    render: ((result: Result<'packs'>) =>
      [
        fields([
          ['requested', result.requested.map((request) => request.id)],
          ['resolved, dependencies first', result.order],
        ]),
        '',
        table(
          ['capability', 'provided by'],
          Object.entries(result.capabilities).sort(([a], [b]) => a.localeCompare(b)),
        ),
        ...bullets(
          'Not resolved',
          result.problems.map((problem) => `${problem.pack} [${problem.code}]: ${problem.message}`),
        ),
      ].join('\n')) as Command['render'],
    exitCode: ((result: Result<'packs'>) => (result.problems.length ? 6 : 0)) as Command['exitCode'],
  },
  'pack install': {
    usage: 'hdp pack install <pack-id | directory>',
    summary: 'Add a pack to the harness. It connects no tool, indexes nothing and grants nothing.',
    run: async (context) =>
      (await context.harness()).extensions.installPack(required(context.args[0], 'the pack')),
    render: ((result: Result<'installPack'>) =>
      fields([
        ['installed', `${result.id}@${result.version}`],
        ['integrity', short(result.integrity)],
        ['permissions it asks for (not granted)', result.permissionsRequested],
        ['tools it offers (not connected)', result.offered.tools],
        ['knowledge it offers', result.offered.knowledge ? 'yes, not indexed' : 'no'],
      ])) as Command['render'],
  },
  'pack remove': {
    usage: 'hdp pack remove <pack-id>',
    summary: 'Remove a pack, unless another pack or a run in progress depends on it.',
    run: async (context) =>
      (await context.harness()).extensions.removePack(required(context.args[0], 'the pack id')),
    render: ((result: Result<'removePack'>) =>
      `removed ${result.id}@${result.version}${result.removedFiles ? ' and its files' : ''}`) as Command['render'],
  },

  'plugin list': {
    usage: 'hdp plugin list',
    summary: 'Plugins of this workspace, their state, and what answers for each extension point.',
    diagnostic: true,
    run: async (context) => (await context.harness()).extensions.plugins(),
    render: ((result: Result<'plugins'>) =>
      [
        table(
          ['plugin', 'version', 'state', 'isolation', 'provides', 'failures'],
          result.plugins.map((plugin) => [
            plugin.id,
            plugin.version,
            plugin.state,
            plugin.isolation,
            plugin.provides.map((item) => `${item.point}:${item.id}`).join(', '),
            plugin.failures,
          ]),
        ),
        '',
        table(
          ['extension point', 'key', 'provider', 'from', 'mode', 'status', 'note'],
          result.registry.map((entry) => [
            entry.point,
            entry.key,
            entry.providerId,
            `${entry.source.kind}:${entry.source.id}@${entry.source.version}`,
            entry.mode,
            entry.status,
            entry.note,
          ]),
        ),
        ...bullets('Problems', result.problems),
      ].join('\n')) as Command['render'],
  },
  'plugin validate': {
    usage: 'hdp plugin validate <directory>',
    summary: 'Read a plugin and say what it is and what it asks for. Nothing is executed.',
    diagnostic: true,
    run: async (context) =>
      (await context.harness()).extensions.validatePlugin(required(context.args[0], 'the plugin directory')),
    render: ((result: Result<'validatePlugin'>) =>
      fields([
        ['plugin', `${result.id}@${result.version}`],
        ['integrity', short(result.integrity)],
        ['runtime', result.runtime],
        ['isolation', result.isolation],
        ['provides', result.provides.map((item) => `${item.point}:${item.id} (${item.mode})`)],
        ['permissions requested (never granted)', result.requestedPermissions],
      ])) as Command['render'],
  },
  'plugin audit': {
    usage: 'hdp plugin audit <directory | plugin-id>',
    summary: 'What to review before enabling a plugin: files, requests, isolation and textual signals.',
    diagnostic: true,
    run: async (context) =>
      (await context.harness()).extensions.auditPlugin(required(context.args[0], 'the plugin')),
    render: ((result: Result<'auditPlugin'>) =>
      [
        fields([
          ['plugin', `${result.id}@${result.version}`],
          ['state', result.state],
          ['integrity', short(result.integrity)],
          ['reviewed integrity', result.reviewedIntegrity ? short(result.reviewedIntegrity) : null],
          ['runtime', result.runtime.type],
          ['isolation', result.isolation.untrusted ?? 'none unless trusted or in a container'],
          ['permissions requested', result.requestedPermissions],
          ['permissions granted', result.grantedPermissions],
          ['files', `${result.files.length} (${result.bytes} bytes)`],
        ]),
        '',
        'Signals in its text (hints for the reviewer, not proof):',
        table(
          ['file', 'line', 'signal'],
          result.signals.map((signal) => [signal.file, signal.line, signal.signal]),
        ),
        ...bullets('Secrets', result.secrets),
        ...bullets(
          'History',
          result.history.map((event) => `${event.at} ${event.type} by ${event.by}`),
        ),
      ].join('\n')) as Command['render'],
    exitCode: ((result: Result<'auditPlugin'>) => (result.secrets.length ? 6 : 0)) as Command['exitCode'],
  },
  'plugin test': {
    usage: 'hdp plugin test <directory | plugin-id> [--trusted]',
    summary: 'Run the conformance suite on a plugin, in the isolation it would run with. Exit 9 if it fails.',
    options: { trusted: { type: 'boolean' } },
    run: async (context) =>
      (await context.harness()).extensions.testPlugin(required(context.args[0], 'the plugin'), {
        trusted: context.values.trusted === true,
      }),
    render: renderConformance as Command['render'],
    exitCode: ((result: Result<'testPlugin'>) => (result.passed ? 0 : 9)) as Command['exitCode'],
  },
  'plugin add': {
    usage: 'hdp plugin add <directory>',
    summary: 'Copy a plugin into the workspace. It is not run and stays off until someone enables it.',
    run: async (context) =>
      (await context.harness()).extensions.addPlugin(required(context.args[0], 'the plugin directory')),
    render: renderPlugin as Command['render'],
  },
  'plugin enable': {
    usage: 'hdp plugin enable <plugin-id> [--trusted]',
    summary:
      'Turn a plugin on after it passes conformance. --trusted accepts an executable the sandbox cannot confine.',
    options: { trusted: { type: 'boolean' } },
    run: async (context) =>
      (await context.harness()).extensions.enablePlugin(required(context.args[0], 'the plugin id'), {
        trusted: context.values.trusted === true,
      }),
    render: renderPlugin as Command['render'],
  },
  'plugin disable': {
    usage: 'hdp plugin disable <plugin-id>',
    summary: 'Turn a plugin off. What it replaced answers again.',
    run: async (context) =>
      (await context.harness()).extensions.disablePlugin(required(context.args[0], 'the plugin id')),
    render: renderPlugin as Command['render'],
  },

  'config show': {
    usage: 'hdp config show',
    summary: 'The effective configuration, with the layers and overlays it was composed from.',
    diagnostic: true,
    run: async (context) => (await context.harness()).extensions.configuration(),
    render: ((result: Result<'configuration'>) =>
      [
        result.layers.length
          ? table(
              ['layer', 'source'],
              result.layers.map((layer) => [layer.name, layer.source]),
            )
          : 'no layer sets anything: these are the defaults of the foundation',
        ...bullets(
          'Overlays',
          result.overlays.map(
            (overlay) => `${overlay.id} on ${overlay.pack}: ${overlay.changes} changes (${overlay.source})`,
          ),
        ),
        ...bullets(
          'Overrides rejected',
          result.rejected.map((item) => `${item.path} from ${item.layer}: ${item.reason}`),
        ),
        '',
        `resolved ${short(result.resolvedHash)}`,
        '',
        stringify(result.config).trimEnd(),
      ].join('\n')) as Command['render'],
  },
  'config validate': {
    usage: 'hdp config validate',
    summary: 'Whether the harness can run as configured. Exit 6 when an override or a pack is refused.',
    diagnostic: true,
    run: async (context) => (await context.harness()).extensions.validateConfiguration(),
    render: ((result: Result<'validateConfiguration'>) =>
      [
        fields([
          ['configuration', result.valid ? 'VALID' : 'INVALID'],
          ['resolved', short(result.resolvedHash)],
        ]),
        ...bullets('Problems', result.problems),
        ...bullets('Accepted but not implemented (no effect)', result.notImplemented),
      ].join('\n')) as Command['render'],
    exitCode: ((result: Result<'validateConfiguration'>) => (result.valid ? 0 : 6)) as Command['exitCode'],
  },
  'config explain': {
    usage: 'hdp config explain <path>',
    summary: 'Where a value comes from: the layer that decided it and every attempt to change it.',
    diagnostic: true,
    run: async (context) =>
      (await context.harness()).extensions.explain(required(context.args[0], 'the configuration path')),
    render: ((result: Result<'explain'>) =>
      result.entries
        .map((entry) =>
          [
            fields([
              ['path', entry.path],
              ['value', entry.value],
              ['decided by', `${entry.layer} (${entry.source})`],
              ['control', entry.control ?? 'none: any layer may set it'],
            ]),
            ...entry.attempts.map(
              (attempt) =>
                `  ${attempt.accepted ? 'accepted' : 'REJECTED'}  ${attempt.layer} (${attempt.source}) = ${JSON.stringify(attempt.value)}${attempt.reason ? `  — ${attempt.reason}` : ''}`,
            ),
          ].join('\n'),
        )
        .join('\n\n')) as Command['render'],
  },
  'config diff': {
    usage: 'hdp config diff',
    summary: 'Every value that differs from the foundation, and which layer decided it.',
    diagnostic: true,
    run: async (context) => (await context.harness()).extensions.configurationDiff(),
    render: ((rows: Result<'configurationDiff'>) =>
      table(
        ['path', 'value', 'layer', 'source', 'rejected attempts'],
        rows.map((row) => [
          row.path,
          JSON.stringify(row.value),
          row.layer,
          row.source,
          row.rejected.map((attempt) => `${attempt.layer}=${JSON.stringify(attempt.value)}`).join('; '),
        ]),
      )) as Command['render'],
  },
  'config resolve': {
    usage: 'hdp config resolve',
    summary: 'The resolved configuration document and its hash, as the lockfile records it.',
    diagnostic: true,
    run: async (context) => {
      const { config, resolvedHash } = (await context.harness()).extensions.configuration();
      return { resolvedHash, config };
    },
    render: ((result: { resolvedHash: string; config: unknown }) =>
      `# resolved ${result.resolvedHash}\n${stringify(result.config).trimEnd()}`) as Command['render'],
  },

  'policy list': {
    usage: 'hdp policy list [--repo ID]',
    summary: 'Policies in force, or with --repo what they add up to for one repository.',
    options: { repo: { type: 'string' } },
    diagnostic: true,
    run: async (context) => {
      const { extensions } = await context.harness();
      const repository = context.values.repo;
      return typeof repository === 'string'
        ? { repository, effective: extensions.policyFor(repository) }
        : extensions.policies();
    },
    render: ((
      result: Result<'policies'> | { repository: string; effective: ReturnType<Extensions['policyFor']> },
    ) =>
      'effective' in result
        ? fields([
            ['repository', result.repository],
            ['policies', result.effective.policies.map((policy) => `${policy.id} (${policy.origin})`)],
            ['protected paths', result.effective.protectedPaths],
            ['required capabilities', result.effective.requiredCapabilities],
            ['mutation minimum score', result.effective.mutationMinimumScore ?? null],
          ])
        : [
            table(
              ['policy', 'version', 'origin', 'scope', 'rules'],
              result.policies.map((policy) => [
                policy.id,
                policy.version,
                policy.origin,
                JSON.stringify(policy.scope),
                JSON.stringify(policy.rules),
              ]),
            ),
            '',
            fields([
              ['protected paths everywhere', result.configuration.protectedPaths],
              ['profile minimums', Object.keys(result.configuration.profiles)],
            ]),
          ].join('\n')) as Command['render'],
  },
  'policy add': {
    usage: 'hdp policy add <file.yaml>',
    summary: 'Add a policy to the workspace. A policy adds obligations; it never removes one.',
    run: async (context) =>
      (await context.harness()).extensions.addPolicy(required(context.args[0], 'the policy file')),
    render: ((result: Result<'addPolicy'>) =>
      fields([
        ['policy', `${result.id}@${result.version}`],
        ['stored at', result.path],
        ['scope', result.scope],
        ['rules', result.rules],
      ])) as Command['render'],
  },

  'skill add': {
    usage: 'hdp skill add <directory>',
    summary: 'Add a skill of yours (SKILL.md + manifest.yaml) to the workspace after validating it.',
    run: async (context) =>
      (await context.harness()).extensions.addSkill(required(context.args[0], 'the skill directory')),
    render: ((result: Result<'addSkill'>) =>
      fields([
        ['skill', `${result.id}@${result.version}`],
        ['stored at', result.path],
        ['applies to', result.categories],
        ['from tier', `T${result.minimumTier}`],
        ['discovery tokens', result.discoveryTokens],
        ['activation tokens', result.activationTokens],
        ['overrides', result.overrides],
      ])) as Command['render'],
  },

  'harness create': {
    usage: 'hdp harness create <name> --packs ID[,ID…]',
    summary: 'Define the harness of this workspace as a named composition of packs that resolve together.',
    options: { packs: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).extensions.createDefinition(
        required(context.args[0], 'the harness name'),
        list(context.values.packs),
      ),
    render: ((result: Result<'createDefinition'>) =>
      fields([
        ['harness', result.name],
        ['written to', result.path],
        ['packs, dependencies first', result.packs],
        ['next', result.next],
      ])) as Command['render'],
  },
  'harness validate': {
    usage: 'hdp harness validate',
    summary: 'Everything that must hold before the harness is built or exported. Exit 6 if it does not.',
    diagnostic: true,
    run: async (context) => (await context.harness()).extensions.validate(),
    render: renderValidation as Command['render'],
    exitCode: ((result: Result<'validate'>) => (result.valid ? 0 : 6)) as Command['exitCode'],
  },
  'harness profile-context': {
    usage: 'hdp harness profile-context',
    summary: 'Tokens the harness puts in front of a model before any task content, by category and pack.',
    diagnostic: true,
    run: async (context) => (await context.harness()).extensions.profileContext(),
    render: ((result: Result<'profileContext'>) =>
      [
        fields([
          ['rules, every task', result.categories.rules],
          ['skills, worst case', result.categories.skillsWorstCase],
          ['knowledge and tool schemas', 'on demand: 0 until a task asks'],
          ['fixed before any task content', result.fixedTokens],
          ['smallest context budget', result.smallestTaskBudget],
          ['fits', result.fits ? 'yes' : 'NO'],
        ]),
        '',
        table(
          ['scope', 'packs', 'rules', 'skills', 'fixed', 'share', 'worst for', 'skills active'],
          result.scopes.map((scope) => [
            scope.scope,
            scope.packs.join(', '),
            scope.rulesTokens,
            scope.skillTokens,
            scope.fixedTokens,
            scope.shareOfSmallestBudget === null ? null : `${Math.round(scope.shareOfSmallestBudget * 100)}%`,
            scope.worstCategory,
            scope.skills.join(', '),
          ]),
        ),
        '',
        'Catalog (not sent with a task):',
        table(
          ['pack', 'skills', 'discovery', 'limit', 'largest skill', 'active limit', 'within limits'],
          result.packs.map((pack) => [
            pack.pack,
            pack.skills,
            pack.discoveryTokens,
            pack.discoveryLimit,
            pack.largestActivation,
            pack.activeSkillsLimit,
            pack.withinLimits ? 'yes' : 'NO',
          ]),
        ),
        fields([
          ['skill descriptions', result.catalog.skillDescriptions],
          ['pack descriptions', result.catalog.packDescriptions],
          ['skills of the workspace', result.workspaceSkills],
        ]),
      ].join('\n')) as Command['render'],
  },
  'harness build': {
    usage: 'hdp harness build',
    summary: 'Write harness.lock: the exact packs, skills, plugins, policies and configuration in force.',
    run: async (context) => (await context.harness()).extensions.buildLock(),
    render: ((result: Result<'buildLock'>) =>
      fields([
        ['lockfile', result.path],
        ['digest', short(result.digest)],
        ['packs', Object.keys(result.lock.packs)],
        ['skills', Object.keys(result.lock.skills).length],
        ['plugins', Object.keys(result.lock.plugins)],
        ['policies', Object.keys(result.lock.policies)],
      ])) as Command['render'],
  },
  'harness status': {
    usage: 'hdp harness status',
    summary:
      'How the harness differs from harness.lock. Exit 8 when it drifted: runs are refused until rebuilt.',
    diagnostic: true,
    run: async (context) => (await context.harness()).extensions.lockStatus(),
    render: ((result: Result<'lockStatus'>) =>
      !result.present
        ? 'no harness.lock: nothing is pinned'
        : result.current
          ? [
              'the harness is what harness.lock says',
              ...bullets('Connections the lock names that this workspace has not made', result.pending),
            ].join('\n')
          : table(
              ['section', 'id', 'change'],
              result.drift.map((drift) => [
                drift.section,
                drift.id,
                drift.locked ? (drift.current ? 'changed' : 'removed') : 'added',
              ]),
            )) as Command['render'],
    exitCode: ((result: Result<'lockStatus'>) =>
      result.present && !result.current ? 8 : 0) as Command['exitCode'],
  },
  'harness export': {
    usage: 'hdp harness export <directory>',
    summary: 'Write the harness as a reproducible distribution, without secrets, documents or approvals.',
    run: async (context) =>
      (await context.harness()).extensions.exportHarness(required(context.args[0], 'the destination')),
    render: ((result: Result<'exportHarness'>) =>
      [
        fields([
          ['exported to', result.path],
          ['files', result.files.length],
          ['lock', short(result.lock)],
          ['digest', short(result.digest)],
          ['knowledge left behind', result.notIncluded.knowledge],
          ['approvals left behind', result.notIncluded.approvals],
        ]),
      ].join('\n')) as Command['render'],
  },
  'harness import': {
    usage: 'hdp harness import <directory>',
    summary: 'Bring a distribution into this workspace. Plugins stay off and tools unconnected.',
    run: async (context) =>
      (await context.harness()).extensions.importHarness(required(context.args[0], 'the distribution')),
    render: ((result: Result<'importHarness'>) =>
      fields([
        ['imported files', result.imported.length],
        ['plugins to review and enable', result.pending.plugins],
        ['connections to approve', result.pending.connections],
        ['next', result.next],
      ])) as Command['render'],
  },
};
