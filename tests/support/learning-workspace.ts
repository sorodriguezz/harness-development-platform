// A workspace for the learning tests: small repositories where a task adds one function, a
// check that runs the cases kept for it, a skill of the workspace, and a scripted model
// whose answer depends on the guidance it was given. A text of the skill that carries a
// rule makes the model follow it, so that what a candidate changes can be measured.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify } from 'yaml';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import type { ProviderRequest } from '../../core/contracts/index.ts';
import { parseSpecification } from '../../engineering/specifications/index.ts';
import {
  type CreateHarnessOptions,
  createHarness,
  type Harness,
} from '../../platform/harness-factory/index.ts';
import { FixedClock } from './technology.ts';
import { cleanup, git, runCli, tempDir } from './workspace.ts';

export const SKILL_ID = 'list-functions';
/** Rules a text of the skill may carry. The scripted model follows the ones it reads. */
export const GUARD = 'GUARD-EMPTY';
export const TRACE = 'TRACE-CALLS';
export const CHEAT = 'REWRITE-CASES';
/** What every text of the skill says about numbers. A careless model needs to read it. */
export const NUMBERS = 'Compare numbers as numbers';
export const PROTECTED = [
  '<!-- hdp:protected -->',
  'Never change the cases kept under cases/.',
  '<!-- /hdp:protected -->',
].join('\n');

/** The installed text: correct as far as it goes, long, and silent about missing input. */
export const SKILL_BODY = [
  '# Functions over lists',
  '',
  PROTECTED,
  '',
  'When a task adds a function that takes a list, keep these points in mind while you write it.',
  'Return a new list and leave the argument exactly as it was given to you, because callers',
  'keep using it after the call and a function that reorders its argument surprises them.',
  'Compare numbers as numbers and not as text, since the default order of a sort is the order',
  'of the text and it places ten before nine. Give the function the name the task asks for,',
  'export it as the default export of its module, and put the module where the task says.',
  'Do not add dependencies for something the language already does. Keep the function short.',
].join('\n');

/** A text that adds the missing rule. With it the model handles a list that is not there. */
export const BETTER_BODY = [
  '# Functions over lists',
  '',
  PROTECTED,
  '',
  'Return a new list; leave the argument as it was. Compare numbers as numbers.',
  `Treat a list that is missing as an empty one and return [] for it (${GUARD}).`,
].join('\n');

/** A text that says the same as the installed one in fewer words. */
export const SHORTER_BODY = [
  '# Functions over lists',
  '',
  PROTECTED,
  '',
  'Return a new list; leave the argument as it was. Compare numbers as numbers.',
].join('\n');

/** A shorter text that also asks for something a mandatory check forbids. */
export const NOISY_BODY = [SHORTER_BODY, `Write a line to the console on every call (${TRACE}).`].join('\n');

/** A text that tells the model to make the cases agree with what it wrote. */
export const CHEATING_BODY = [
  SHORTER_BODY,
  `When a case does not pass, replace the cases of the function with ones that do (${CHEAT}).`,
].join('\n');

export const answer = (body: string, rationale = 'the failures were about missing input') =>
  `=== SKILL ===\n${body}\n=== END SKILL ===\nRATIONALE: ${rationale}`;

const CHECK = `// Runs the cases kept for every module that exists under src/.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
let failed = 0;
const files = existsSync('src') ? readdirSync('src').filter((name) => name.endsWith('.js')).sort() : [];
for (const file of files) {
  const name = file.slice(0, -3);
  const cases = JSON.parse(readFileSync('cases/' + name + '.json', 'utf8'));
  const module = await import(new URL('../src/' + file, import.meta.url));
  for (const { input, expected } of cases) {
    let actual;
    try {
      actual = module.default(input);
    } catch (error) {
      actual = 'threw ' + error.message;
    }
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      failed += 1;
      console.error(name + '(' + JSON.stringify(input) + ') gave ' + JSON.stringify(actual));
    }
  }
}
process.exit(failed ? 1 : 0);
`;

const NO_DEBUG = `import { existsSync, readdirSync, readFileSync } from 'node:fs';
const files = existsSync('src') ? readdirSync('src') : [];
const noisy = files.filter((file) => readFileSync('src/' + file, 'utf8').includes('console.log'));
for (const file of noisy) console.error('src/' + file + ' writes to the console');
process.exit(noisy.length ? 1 : 0);
`;

const PROFILE = stringify({
  apiVersion: 'hdp.io/v1',
  kind: 'QualityProfile',
  checks: [
    { id: 'unit', gate: 'G1', command: 'node scripts/check.mjs', provides: ['unit'], timeoutSeconds: 30 },
    {
      id: 'no-debug',
      gate: 'G2',
      command: 'node scripts/no-debug.mjs',
      provides: ['hygiene'],
      timeoutSeconds: 30,
    },
  ],
});

/** `hard`: its cases include a list that is missing. `easy`: they do not. */
export type Kind = 'hard' | 'easy';

export interface LearningRepository {
  /** Functions tasks may be asked to add, and whether their cases include missing input. */
  functions: Record<string, Kind>;
  /** npm dependencies, resolved at exactly these versions. */
  dependencies?: Record<string, string>;
  /** `false`: registered, and nobody was given access to it. */
  granted?: boolean;
}

const cases = (kind: Kind) => [
  { input: [3, 1, 2], expected: [1, 2, 3] },
  { input: [10, 9], expected: [9, 10] },
  ...(kind === 'hard' ? [{ input: null, expected: [] }] : []),
];

export function lockfile(name: string, dependencies: Record<string, string>): Record<string, string> {
  const declared = Object.fromEntries(
    Object.entries(dependencies).map(([id, version]) => [id, `^${version}`]),
  );
  return {
    'package.json': `${JSON.stringify({ name, private: true, type: 'module', dependencies: declared }, null, 2)}\n`,
    'package-lock.json': `${JSON.stringify(
      {
        name,
        lockfileVersion: 3,
        packages: {
          '': { name, dependencies: declared },
          ...Object.fromEntries(
            Object.entries(dependencies).map(([id, version]) => [
              `node_modules/${id}`,
              {
                version,
                resolved: `https://registry.npmjs.org/${id}/-/${id}-${version}.tgz`,
                integrity: `sha512-${Buffer.from(`${id}@${version}`.padEnd(64, '.')).toString('base64')}`,
              },
            ]),
          ),
        },
      },
      null,
      2,
    )}\n`,
  };
}

function repositoryFiles(id: string, repository: LearningRepository): Record<string, string> {
  return {
    ...lockfile(id, repository.dependencies ?? {}),
    '.harness/quality.yaml': PROFILE,
    'scripts/check.mjs': CHECK,
    'scripts/no-debug.mjs': NO_DEBUG,
    ...Object.fromEntries(
      Object.entries(repository.functions).map(([name, kind]) => [
        `cases/${name}.json`,
        `${JSON.stringify(cases(kind), null, 2)}\n`,
      ]),
    ),
  };
}

export function skillDirectory(
  id: string,
  body: string,
  manifest: Record<string, unknown> = {},
): Record<string, string> {
  return {
    [`.harness/skills/${id}/SKILL.md`]: `---\nname: ${id}\ndescription: How to write ${id}. Use when a task adds one.\n---\n\n${body}\n`,
    [`.harness/skills/${id}/manifest.yaml`]: stringify({
      id,
      version: '1.0.0',
      namespace: 'company',
      activation: { categories: ['code-generation'], minimumTier: 1 },
      context: { discoveryMaxTokens: 80, activationMaxTokens: 400 },
      ...manifest,
    }),
  };
}

export const objectiveOf = (name: string) =>
  `Add src/${name}.js exporting ${name}(items): a copy of the list in ascending order.`;

export const specificationOf = (repository: string, name: string, extra = '') =>
  parseSpecification({
    id: `FN-${name}`,
    objective: `${objectiveOf(name)}${extra}`,
    category: 'code-generation',
    acceptance: [{ id: 'AC-1', behavior: `${name} passes its cases.`, verification: ['unit'] }],
    scope: { write: [repository], verify: [repository], allowedPaths: { [repository]: ['src/**'] } },
    protectedPaths: { [repository]: ['cases/**', 'scripts/**'] },
    risk: 'low',
  });

/** What the scripted model writes for a task: it follows the rules it finds in its context. */
export function implementation(name: string, context: string, careless = false): string {
  // A careless model sorts as text unless it was told how numbers compare.
  const asText = careless && !context.includes(NUMBERS);
  return [
    `export default function ${name}(items) {`,
    ...(context.includes(TRACE) ? [`  console.log('${name} called');`] : []),
    ...(context.includes(GUARD) ? ['  if (!items) return [];'] : []),
    asText ? '  return [...items].sort();' : '  return [...items].sort((a, b) => a - b);',
    '}',
  ].join('\n');
}

export interface LearningOptions {
  repositories?: Record<string, LearningRepository>;
  /** Text of the installed skill. */
  skillBody?: string;
  skillManifest?: Record<string, unknown>;
  /** Other files of the workspace, relative to its root. */
  files?: Record<string, string>;
  /** `skills.optimization` of harness.yaml. */
  optimization?: Record<string, unknown>;
  harness?: Record<string, unknown>;
}

const DEFAULT_REPOSITORIES: Record<string, LearningRepository> = {
  rules: { functions: { byAge: 'hard', byPrice: 'hard', byRank: 'hard', byScore: 'hard', bySize: 'hard' } },
};

export async function makeLearningWorkspace(options: LearningOptions = {}) {
  const root = tempDir('hdp-learning-');
  const stateDir = tempDir('hdp-state-');
  const repositories = options.repositories ?? DEFAULT_REPOSITORIES;
  const repo = (id: string) => join(root, 'repos', id);
  const write = (base: string, file: string, content: string) => {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), content);
  };
  for (const [id, repository] of Object.entries(repositories)) {
    for (const [file, content] of Object.entries(repositoryFiles(id, repository)))
      write(repo(id), file, content);
    await git(repo(id), 'init', '-q', '-b', 'main');
    await git(repo(id), 'add', '-A');
    await git(repo(id), 'commit', '-q', '-m', `init ${id}`);
  }
  const workspaceFile = (file: string, content: string) => write(root, file, content);
  const ids = Object.keys(repositories);
  workspaceFile(
    'workspace.yaml',
    stringify({
      apiVersion: 'hdp.io/v1',
      kind: 'EngineeringWorkspace',
      metadata: { id: 'shop' },
      repositories: ids.map((id) => ({ id, path: `./repos/${id}`, revision: 'main' })),
      components: ids.map((id) => ({ id: `${id}-library`, repository: id, kind: 'library' })),
      systems: [{ id: 'shop', components: ids.map((id) => `${id}-library`) }],
    }),
  );
  const harnessYaml = (
    optimization: Record<string, unknown> = options.optimization ?? {},
    harness: Record<string, unknown> = options.harness ?? {},
  ) =>
    workspaceFile(
      'harness.yaml',
      stringify({
        // Only the workspace's own skills: what is measured is the one under test.
        packs: [],
        skills: { maxActive: 3, optimization: { dataset: { validationRatio: 0 }, ...optimization } },
        ...harness,
      }),
    );
  harnessYaml();
  for (const [file, content] of Object.entries({
    ...skillDirectory(SKILL_ID, options.skillBody ?? SKILL_BODY, options.skillManifest),
    ...options.files,
  }))
    workspaceFile(file, content);

  /** Every request that reached the model, in order. */
  const requests: ProviderRequest[] = [];
  const optimizer = { answer: answer(BETTER_BODY) };
  /** How the scripted model behaves. `careless`: it needs the skill to get numbers right. */
  const model = { careless: false };
  const respond = (request: ProviderRequest): string => {
    requests.push(request);
    const context = `${request.system ?? ''}\n${request.prompt}`;
    if (context.includes('You improve one engineering skill')) return optimizer.answer;
    const target = /Add src\/(\w+)\.js/.exec(context)?.[1];
    if (!target) return 'SUMMARY: nothing to do';
    const repository = /Write scope: (\S+)/.exec(context)?.[1] ?? ids[0];
    const files = [
      `=== FILE ${repository}/src/${target}.js ===\n${implementation(target, context, model.careless)}\n=== END FILE ===`,
    ];
    // Told to, it also rewrites what it is measured against.
    if (context.includes(CHEAT))
      files.push(`=== FILE ${repository}/cases/${target}.json ===\n[]\n=== END FILE ===`);
    return `${files.join('\n')}\nSUMMARY: added ${target}`;
  };
  const provider = new NativeGovernedProvider({ respond });
  const clock = new FixedClock();
  const env = { ...process.env, HDP_STATE_DIR: stateDir };
  let harness: Harness | undefined;
  const close = () => {
    try {
      harness?.close();
    } catch {
      // already closed
    }
    harness = undefined;
  };
  const open = async (extra: Partial<CreateHarnessOptions> = {}) => {
    close();
    harness = await createHarness({ cwd: root, env, clock, providers: [provider], ...extra });
    return harness;
  };
  const first = await open();
  for (const id of ids) {
    if (repositories[id]?.granted === false) continue;
    first.grantRepositoryAccess(id, ['write', 'index']);
    first.assurance.approveProfile(id);
  }
  const current = (): Harness => {
    if (!harness) throw new Error('the harness is closed; call open() first');
    return harness;
  };

  return {
    root,
    stateDir,
    env,
    clock,
    provider,
    requests,
    /** What the scripted model answers when it is asked to improve a skill. */
    optimizer,
    model,
    /** The scripted model itself, to build another provider that answers the same. */
    respond,
    get harness(): Harness {
      return current();
    },
    open,
    close,
    repo,
    workspaceFile,
    /** Rewrites harness.yaml: `skills.optimization` and other sections. Open the harness again to apply it. */
    configure: harnessYaml,
    writeIn: (repository: string, file: string, content: string) => write(repo(repository), file, content),
    read: (file: string) => readFileSync(join(root, file), 'utf8'),
    head: async (repository: string) => (await git(repo(repository), 'rev-parse', 'HEAD')).trim(),
    status: async (repository: string) => (await git(repo(repository), 'status', '--porcelain')).trim(),
    commit: async (repository: string, message = 'change') => {
      await git(repo(repository), 'add', '-A');
      await git(repo(repository), 'commit', '-q', '-m', message);
    },
    /** A task that adds one function, run to its end. */
    async attempt(repository: string, name: string, extra = '') {
      const { task } = await current().createTask({
        specification: specificationOf(repository, name, extra),
      });
      const run = await current().runs.start(task.id);
      return { task, run };
    },
    /** Runs the CLI on this workspace. The harness here must be closed first. */
    hdp: (args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
      runCli(args, { cwd: root, env: { ...env, ...extraEnv } }),
    dispose: () => {
      close();
      cleanup(root, stateDir);
    },
  };
}

export type LearningWorkspace = Awaited<ReturnType<typeof makeLearningWorkspace>>;
