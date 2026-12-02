// A small system for cross-repository tests: `core` provides an HTTP API described by an
// OpenAPI contract, `bff` and `frontend` consume it, `docs` depends on nothing, and
// `integration-tests` holds a check that runs provider and consumer together.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify } from 'yaml';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import type { ChangeHost, ProviderRequest } from '../../core/contracts/index.ts';
import { parseSpecification, type TaskSpecification } from '../../engineering/specifications/index.ts';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { cleanup, git, tempDir } from './workspace.ts';

export const OPENAPI = `openapi: 3.0.3
info:
  title: Reservations
  version: 1.2.0
paths:
  /reservations:
    get:
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: array
                items: { $ref: '#/components/schemas/Reservation' }
  /reservations/{id}:
    get:
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Reservation' }
  /reservations/{id}/cancel:
    post:
      responses:
        '204': { description: cancelled }
components:
  schemas:
    Reservation:
      type: object
      required: [id, customerId]
      properties:
        id: { type: string }
        customerId: { type: string }
`;

/** The contract with the operation the feature adds. Additive: nothing existing changes. */
export const OPENAPI_WITH_REFUND = OPENAPI.replace(
  "        '204': { description: cancelled }\n",
  "        '204': { description: cancelled }\n  /reservations/{id}/refund:\n    post:\n      responses:\n        '202': { description: refund accepted }\n",
).replace('version: 1.2.0', 'version: 1.3.0');

/** A breaking version: the operation `bff` calls to cancel is gone. */
export const OPENAPI_WITHOUT_CANCEL = OPENAPI.replace(
  "  /reservations/{id}/cancel:\n    post:\n      responses:\n        '204': { description: cancelled }\n",
  '',
).replace('version: 1.2.0', 'version: 2.0.0');

/** A breaking version for `frontend` only: a field of the listing is no longer returned. */
export const OPENAPI_WITHOUT_CUSTOMER = OPENAPI.replace('        customerId: { type: string }\n', '')
  .replace('required: [id, customerId]', 'required: [id]')
  .replace('version: 1.2.0', 'version: 2.0.0');

const call = (path: string) => `fetch(\`${path.replace(/\{(\w+)\}/g, (_match, name) => `$\{${name}}`)}\`)`;

export const CORE_SERVICE = `export const cancelled = new Set<string>();

export function cancelReservation(id: string): boolean {
  if (cancelled.has(id)) return false;
  cancelled.add(id);
  return true;
}
`;
export const CORE_SERVICE_WITH_REFUND = `${CORE_SERVICE}
export function refundReservation(id: string): boolean {
  return cancelled.has(id);
}
`;
export const BFF_CLIENT = `export const getReservation = (id: string) => ${call('/reservations/{id}')};
export const cancelReservation = (id: string) => ${call('/reservations/{id}/cancel')};
`;
export const BFF_CLIENT_WITH_REFUND = `${BFF_CLIENT}export const refundReservation = (id: string) => ${call('/reservations/{id}/refund')};
`;
/** Calls a path the contract does not define: each repository passes alone, together they do not. */
export const BFF_CLIENT_WRONG_PATH = `${BFF_CLIENT}export const refundReservation = (id: string) => ${call('/reservations/{id}/refunds')};
`;

const PROFILE = `apiVersion: hdp.io/v1
kind: QualityProfile
checks:
  - id: unit
    command: test ! -e BROKEN
    provides: [unit]
`;

/** Every path the consumer calls must be a path of the provider's contract. */
const CONTRACT_CALLS = `import { readFileSync } from 'node:fs';
const contract = readFileSync('core/openapi/reservations.yaml', 'utf8');
const paths = [...contract.matchAll(/^  (\\/[^\\s:]+):/gm)].map((match) => match[1]);
const client = readFileSync('bff/src/client.ts', 'utf8');
const calls = [...client.matchAll(/fetch\\(\`([^\`]+)\`/g)].map((match) => match[1].replace(/\\$\\{[^}]+\\}/g, '{id}'));
const unknown = calls.filter((path) => !paths.includes(path));
if (unknown.length > 0) {
  console.error('bff calls paths the contract does not define: ' + unknown.join(', '));
  process.exit(1);
}
console.log(calls.length + ' call(s) match the contract');
`;

const FILES: Record<string, Record<string, string>> = {
  core: {
    'package.json': JSON.stringify({ name: '@acme/core', private: true }),
    'openapi/reservations.yaml': OPENAPI,
    'src/reservations.ts': CORE_SERVICE,
    '.harness/quality.yaml': PROFILE,
  },
  bff: {
    'package.json': JSON.stringify({ name: '@acme/bff', private: true }),
    'src/client.ts': BFF_CLIENT,
    '.harness/quality.yaml': PROFILE,
  },
  frontend: {
    'package.json': JSON.stringify({ name: '@acme/frontend', private: true }),
    'src/api.ts': `export const list = () => ${call('/reservations')};\n`,
    '.harness/quality.yaml': PROFILE,
  },
  docs: {
    'README.md': '# Scheduling platform\n',
    '.harness/quality.yaml': PROFILE,
  },
  'integration-tests': {
    'contract-calls.mjs': CONTRACT_CALLS,
  },
};

const MANIFEST = {
  apiVersion: 'hdp.io/v1',
  kind: 'EngineeringWorkspace',
  metadata: { id: 'scheduling-platform' },
  repositories: Object.keys(FILES).map((id) => ({ id, path: `./repos/${id}`, revision: 'main' })),
  components: [
    { id: 'core-service', repository: 'core', kind: 'service' },
    { id: 'bff-app', repository: 'bff', kind: 'service' },
    { id: 'web-ui', repository: 'frontend', kind: 'application' },
    { id: 'handbook', repository: 'docs', kind: 'other' },
    { id: 'system-tests', repository: 'integration-tests', kind: 'tests' },
  ],
  systems: [{ id: 'scheduling', components: ['core-service', 'bff-app', 'web-ui'] }],
  contracts: [
    {
      id: 'reservation-api',
      type: 'openapi',
      provider: 'core-service',
      source: 'openapi/reservations.yaml',
      consumers: ['bff-app', 'web-ui'],
    },
  ],
  relationships: [
    { from: 'bff-app', to: 'core-service', type: 'consumes-api', contract: 'reservation-api' },
    { from: 'web-ui', to: 'bff-app', type: 'calls' },
  ],
  integration: {
    checks: [
      {
        id: 'contract-calls',
        command: 'node integration-tests/contract-calls.mjs',
        repositories: ['core', 'bff', 'integration-tests'],
        provides: ['integration'],
      },
    ],
  },
};

export const HARNESS_YAML = `apiVersion: hdp.io/v1
kind: Harness
coordination:
  commitAuthor: { name: hdp-test, email: test@hdp.invalid }
`;

const protocol = (files: Record<string, string>, summary = 'done') =>
  `${Object.entries(files)
    .map(([path, content]) => `=== FILE ${path} ===\n${content.trimEnd()}\n=== END FILE ===`)
    .join('\n')}\nSUMMARY: ${summary}`;

/** What the model answers to each step of the plan, keyed by step id (`*` for any other). */
export type StepReplies = Record<string, Record<string, string>>;

export const FEATURE_REPLIES: StepReplies = {
  'contract:reservation-api': { 'core/openapi/reservations.yaml': OPENAPI_WITH_REFUND },
  'repo:core': { 'core/src/reservations.ts': CORE_SERVICE_WITH_REFUND },
  'repo:bff': { 'bff/src/client.ts': BFF_CLIENT_WITH_REFUND },
  // A run that is not split into steps changes everything in one reply.
  '*': {
    'core/openapi/reservations.yaml': OPENAPI_WITH_REFUND,
    'core/src/reservations.ts': CORE_SERVICE_WITH_REFUND,
    'bff/src/client.ts': BFF_CLIENT_WITH_REFUND,
  },
};

export interface CoordinationOptions {
  replies?: StepReplies;
  manifest?: (manifest: typeof MANIFEST) => Record<string, unknown>;
  harnessYaml?: string;
  changeHost?: (stateDir: string) => ChangeHost;
  /** Repositories the user may not read at all. */
  unreadable?: string[];
  /** Repositories the user may change but not publish to. */
  noPublish?: string[];
  /** Skip `hdp integration approve`. */
  approveIntegration?: boolean;
}

export async function makeCoordinationWorkspace(options: CoordinationOptions = {}) {
  const root = tempDir('hdp-coord-');
  const stateDir = tempDir('hdp-state-');
  for (const [repository, files] of Object.entries(FILES)) {
    const dir = join(root, 'repos', repository);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), content);
    }
    await git(dir, 'init', '-q', '-b', 'main');
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-q', '-m', `init ${repository}`);
  }
  writeFileSync(join(root, 'workspace.yaml'), stringify(options.manifest?.(MANIFEST) ?? MANIFEST));
  writeFileSync(join(root, 'harness.yaml'), options.harnessYaml ?? HARNESS_YAML);

  const requests: ProviderRequest[] = [];
  const replies = options.replies ?? FEATURE_REPLIES;
  const provider = new NativeGovernedProvider({
    respond: (request) => {
      requests.push(request);
      const step = /Step (\S+) of the plan:/.exec(request.prompt)?.[1];
      return protocol(replies[step ?? '*'] ?? replies['*'] ?? {});
    },
  });
  const env = { ...process.env, HDP_STATE_DIR: stateDir };
  const changeHost = options.changeHost?.(stateDir);
  const harness = await createHarness({
    cwd: root,
    env,
    providers: [provider],
    ...(changeHost ? { changeHost } : {}),
  });
  const unreadable = options.unreadable ?? [];
  for (const repository of Object.keys(FILES).filter((id) => !unreadable.includes(id))) {
    harness.grantRepositoryAccess(
      repository,
      repository === 'integration-tests'
        ? ['read', 'index']
        : options.noPublish?.includes(repository)
          ? ['write', 'index']
          : ['write', 'index', 'publish'],
    );
    if (FILES[repository]?.['.harness/quality.yaml']) harness.assurance.approveProfile(repository);
  }
  if ((options.approveIntegration ?? true) && harness.coordination.integrationChecks().checks.length > 0)
    harness.coordination.approveIntegration();
  const repo = (id: string) => join(root, 'repos', id);

  /** A task that changes `write` and is verified by a `unit` check in each of them. */
  const createTask = (write: string[], extra: Partial<TaskSpecification> & { maxTokens?: number } = {}) => {
    const { maxTokens, ...specification } = extra;
    return harness.createTask({
      specification: parseSpecification({
        id: 'FEAT-0082',
        objective: 'Let a cancelled reservation be refunded from the BFF',
        category: 'feature-development',
        requirements: ['REQ-REFUND-001'],
        invariants: ['A refund is only accepted for a cancelled reservation.'],
        acceptance: [
          { id: 'AC-001', behavior: 'A cancelled reservation can be refunded.', verification: ['unit'] },
        ],
        scope: { read: [], write, verify: write, allowedPaths: {} },
        protectedPaths: {},
        risk: 'low',
        ...specification,
      }),
      ...(maxTokens ? { maxTokens } : {}),
    });
  };

  return {
    root,
    stateDir,
    env,
    harness,
    requests,
    repo,
    createTask,
    git: (repository: string, ...args: string[]) => git(repo(repository), ...args),
    /** Commits a change directly on the user's branch, as a colleague would. */
    commit: async (repository: string, file: string, content: string, message = 'colleague change') => {
      mkdirSync(dirname(join(repo(repository), file)), { recursive: true });
      writeFileSync(join(repo(repository), file), content);
      await git(repo(repository), 'add', '-A');
      await git(repo(repository), 'commit', '-q', '-m', message);
    },
    dispose: () => {
      try {
        harness.close();
      } catch {
        // already closed
      }
      cleanup(root, stateDir);
    },
  };
}

export type CoordinationWorkspace = Awaited<ReturnType<typeof makeCoordinationWorkspace>>;
