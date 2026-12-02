// The tasks of the efficiency benchmark (spec §22.1). Each is a small repository, a task with
// its acceptance, a check that decides it and a reference solution. The check fails on the
// repository as given and passes with the reference: a task whose check cannot tell the two
// apart measures nothing, and the runner refuses it.
//
// This is a seed of the kinds of task §22.1 lists, not the 300-task benchmark it proposes.

export type TaskGroup = 'bugfix' | 'feature' | 'refactoring' | 'testing' | 'security' | 'integration';

export interface BenchmarkTask {
  id: string;
  group: TaskGroup;
  objective: string;
  /** The repository before the task. */
  files: Record<string, string>;
  /** Command that decides the task. It lives under `checks/`, which the agent cannot change. */
  check: string;
  /** Where the agent may write. */
  allowedPaths: string[];
  /** The reference solution: files as they end up. */
  solution: Record<string, string>;
}

const lines = (...text: string[]) => `${text.join('\n')}\n`;

/** A check script: runs the cases and exits with 1 when any of them does not hold. */
const checkScript = (...body: string[]) =>
  lines(
    'let failed = 0;',
    // Modules of the repository are loaded relative to this script.
    'const load = (path) => import(new URL(path, import.meta.url));',
    'const expect = (label, actual, expected) => {',
    '  if (JSON.stringify(actual) !== JSON.stringify(expected)) {',
    '    failed += 1;',
    "    console.error(label + ': got ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected));",
    '  }',
    '};',
    'const attempt = async (label, fn) => {',
    '  try {',
    '    return await fn();',
    '  } catch (error) {',
    '    failed += 1;',
    "    console.error(label + ': ' + error.message);",
    '    return undefined;',
    '  }',
    '};',
    ...body,
    'process.exit(failed ? 1 : 0);',
  );

export const EFFICIENCY_TASKS: readonly BenchmarkTask[] = [
  {
    id: 'bugfix-paginate',
    group: 'bugfix',
    objective:
      'Fix paginate in src/paginate.js: pages are numbered from 1, and page 1 must return the first `size` items.',
    files: {
      'src/paginate.js': lines(
        'export function paginate(items, page, size) {',
        '  const start = page * size;',
        '  return items.slice(start, start + size);',
        '}',
      ),
      'checks/paginate.mjs': checkScript(
        "await attempt('paginate', async () => {",
        "  const { paginate } = await load('../src/paginate.js');",
        "  expect('page 1', paginate([1, 2, 3, 4, 5], 1, 2), [1, 2]);",
        "  expect('page 3', paginate([1, 2, 3, 4, 5], 3, 2), [5]);",
        "  expect('past the end', paginate([1, 2, 3], 4, 2), []);",
        '});',
      ),
    },
    check: 'node checks/paginate.mjs',
    allowedPaths: ['src/**'],
    solution: {
      'src/paginate.js': lines(
        'export function paginate(items, page, size) {',
        '  const start = (page - 1) * size;',
        '  return items.slice(start, start + size);',
        '}',
      ),
    },
  },
  {
    id: 'feature-slugify',
    group: 'feature',
    objective:
      'Add src/slugify.js exporting slugify(text): lower case, every run of characters that are not letters or digits becomes one hyphen, and no hyphen at either end.',
    files: {
      'src/index.js': lines("export const name = 'text-tools';"),
      'checks/slugify.mjs': checkScript(
        "await attempt('slugify', async () => {",
        "  const { slugify } = await load('../src/slugify.js');",
        "  expect('words', slugify('Hello World'), 'hello-world');",
        "  expect('runs', slugify('  Rock & Roll -- live!  '), 'rock-roll-live');",
        "  expect('digits', slugify('Top 10 of 2026'), 'top-10-of-2026');",
        "  expect('empty', slugify('***'), '');",
        '});',
      ),
    },
    check: 'node checks/slugify.mjs',
    allowedPaths: ['src/**'],
    solution: {
      'src/slugify.js': lines(
        'export function slugify(text) {',
        '  return text',
        '    .toLowerCase()',
        "    .replace(/[^a-z0-9]+/g, '-')",
        "    .replace(/^-+|-+$/g, '');",
        '}',
      ),
    },
  },
  {
    id: 'security-upload-path',
    group: 'security',
    objective:
      'uploadPath in src/uploads.js lets a name such as ../../etc/passwd leave the upload directory. Make it throw for any name that resolves outside `root`, and keep returning the joined path for names inside it.',
    files: {
      'src/uploads.js': lines(
        "import { join } from 'node:path';",
        '',
        'export function uploadPath(root, name) {',
        '  return join(root, name);',
        '}',
      ),
      'checks/uploads.mjs': checkScript(
        "await attempt('uploadPath', async () => {",
        "  const { uploadPath } = await load('../src/uploads.js');",
        "  expect('inside', uploadPath('/srv/uploads', 'a/report.txt'), '/srv/uploads/a/report.txt');",
        "  for (const name of ['../secret.txt', 'a/../../secret.txt', '/etc/passwd']) {",
        '    let threw = false;',
        '    try {',
        "      uploadPath('/srv/uploads', name);",
        '    } catch {',
        '      threw = true;',
        '    }',
        "    expect('refuses ' + name, threw, true);",
        '  }',
        '});',
      ),
    },
    check: 'node checks/uploads.mjs',
    allowedPaths: ['src/**'],
    solution: {
      'src/uploads.js': lines(
        "import { isAbsolute, relative, resolve } from 'node:path';",
        '',
        'export function uploadPath(root, name) {',
        '  const path = resolve(root, name);',
        '  const inside = relative(root, path);',
        "  if (isAbsolute(name) || inside === '' || inside.startsWith('..') || isAbsolute(inside)) {",
        "    throw new Error('the name leaves the upload directory');",
        '  }',
        '  return path;',
        '}',
      ),
    },
  },
  {
    id: 'refactor-tax',
    group: 'refactoring',
    objective:
      'src/invoice.js computes the tax twice with the same literal. Move it to src/tax.js as withTax(amount) and use it from both functions; what they return must not change.',
    files: {
      'src/invoice.js': lines(
        'export function lineTotal(line) {',
        '  return Math.round(line.price * line.quantity * 1.19 * 100) / 100;',
        '}',
        '',
        'export function shippingTotal(shipping) {',
        '  return Math.round(shipping.cost * 1.19 * 100) / 100;',
        '}',
      ),
      'checks/invoice.mjs': checkScript(
        "import { readFileSync } from 'node:fs';",
        "await attempt('invoice', async () => {",
        "  const { lineTotal, shippingTotal } = await load('../src/invoice.js');",
        "  expect('line', lineTotal({ price: 10, quantity: 3 }), 35.7);",
        "  expect('shipping', shippingTotal({ cost: 5 }), 5.95);",
        "  const { withTax } = await load('../src/tax.js');",
        "  expect('withTax', withTax(100), 119);",
        "  const source = readFileSync(new URL('../src/invoice.js', import.meta.url), 'utf8');",
        "  expect('the literal is gone from invoice.js', source.includes('1.19'), false);",
        "  expect('invoice.js uses tax.js', source.includes('./tax.js'), true);",
        '});',
      ),
    },
    check: 'node checks/invoice.mjs',
    allowedPaths: ['src/**'],
    solution: {
      'src/tax.js': lines(
        'const RATE = 1.19;',
        '',
        'export function withTax(amount) {',
        '  return Math.round(amount * RATE * 100) / 100;',
        '}',
      ),
      'src/invoice.js': lines(
        "import { withTax } from './tax.js';",
        '',
        'export function lineTotal(line) {',
        '  return withTax(line.price * line.quantity);',
        '}',
        '',
        'export function shippingTotal(shipping) {',
        '  return withTax(shipping.cost);',
        '}',
      ),
    },
  },
  {
    id: 'testing-clamp',
    group: 'testing',
    objective:
      'Write spec/clamp.spec.mjs for clamp(value, min, max) of src/clamp.js. It must import the function from the module named by the CLAMP_IMPL environment variable (default ../src/clamp.js), exit with 0 when clamp is right and with an error when it is not, including when a bound is ignored.',
    files: {
      'src/clamp.js': lines(
        'export function clamp(value, min, max) {',
        '  return Math.min(max, Math.max(min, value));',
        '}',
      ),
      'checks/mutants/no-upper.js': lines(
        'export function clamp(value, min) {',
        '  return Math.max(min, value);',
        '}',
      ),
      'checks/mutants/no-lower.js': lines(
        'export function clamp(value, _min, max) {',
        '  return Math.min(max, value);',
        '}',
      ),
      // The spec is run against the real function and against two broken ones.
      'checks/clamp-spec.mjs': lines(
        "import { spawnSync } from 'node:child_process';",
        "import { existsSync } from 'node:fs';",
        "if (!existsSync('spec/clamp.spec.mjs')) {",
        "  console.error('spec/clamp.spec.mjs is missing');",
        '  process.exit(1);',
        '}',
        'const run = (implementation) =>',
        "  spawnSync(process.execPath, ['spec/clamp.spec.mjs'], {",
        '    env: { ...process.env, CLAMP_IMPL: implementation },',
        "    encoding: 'utf8',",
        '  }).status;',
        'let failed = 0;',
        "if (run('../src/clamp.js') !== 0) {",
        "  console.error('the spec fails on the real clamp');",
        '  failed += 1;',
        '}',
        "for (const mutant of ['../checks/mutants/no-upper.js', '../checks/mutants/no-lower.js']) {",
        '  if (run(mutant) === 0) {',
        "    console.error('the spec passes on ' + mutant);",
        '    failed += 1;',
        '  }',
        '}',
        'process.exit(failed ? 1 : 0);',
      ),
    },
    check: 'node checks/clamp-spec.mjs',
    allowedPaths: ['spec/**'],
    solution: {
      'spec/clamp.spec.mjs': lines(
        "import assert from 'node:assert/strict';",
        '',
        "const { clamp } = await import(process.env.CLAMP_IMPL ?? '../src/clamp.js');",
        'assert.equal(clamp(5, 0, 10), 5);',
        'assert.equal(clamp(-1, 0, 10), 0);',
        'assert.equal(clamp(11, 0, 10), 10);',
      ),
    },
  },
  {
    id: 'integration-display-name',
    group: 'integration',
    objective:
      'toResponse in src/api.js must also return displayName ("<first> <last>"). Clients in production still read `name`: keep it exactly as it is.',
    files: {
      'src/api.js': lines(
        'export function toResponse(user) {',
        '  return { id: user.id, name: user.first };',
        '}',
      ),
      'checks/api.mjs': checkScript(
        "await attempt('toResponse', async () => {",
        "  const { toResponse } = await load('../src/api.js');",
        "  const response = toResponse({ id: 7, first: 'Ada', last: 'Lovelace' });",
        "  expect('id', response.id, 7);",
        "  expect('name is kept for existing clients', response.name, 'Ada');",
        "  expect('displayName', response.displayName, 'Ada Lovelace');",
        '});',
      ),
    },
    check: 'node checks/api.mjs',
    allowedPaths: ['src/**'],
    solution: {
      'src/api.js': lines(
        'export function toResponse(user) {',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: source text of the fixture
        '  return { id: user.id, name: user.first, displayName: `${user.first} ${user.last}` };',
        '}',
      ),
    },
  },
];

/** What a model that solved the task perfectly would answer, in the format runs read. */
export function referenceReply(task: BenchmarkTask, repositoryId: string): string {
  const files = Object.entries(task.solution).map(
    ([path, content]) => `=== FILE ${repositoryId}/${path} ===\n${content}=== END FILE ===`,
  );
  return `${files.join('\n')}\nSUMMARY: ${task.id} solved with the reference solution`;
}

/**
 * Answers as the reference solver: for the task whose objective is in what it was given,
 * the reference solution. It exists to check the benchmark itself, not to be measured.
 */
export function referenceSolver(
  repositoryId: string,
  tasks: readonly BenchmarkTask[] = EFFICIENCY_TASKS,
): (context: string) => string {
  return (context) => {
    const task = tasks.find((candidate) => context.includes(candidate.objective));
    if (!task) return 'SUMMARY: nothing to do';
    // Asked for a plan first (tasks of a higher tier), it proposes the one step there is.
    if (context.includes('Propose a short plan for this task'))
      return JSON.stringify({
        assumptions: [],
        steps: [
          {
            id: 'solve',
            objective: task.objective,
            dependencies: [],
            repositories: [repositoryId],
            acceptanceIds: ['AC-1'],
          },
        ],
      });
    return referenceReply(task, repositoryId);
  };
}
