// A small multi-repository system used by system-level tests: a provider with an OpenAPI
// contract, declared and undeclared consumers, a shared library, a monorepo with two
// components and a repository the user is not allowed to index.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify } from 'yaml';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { cleanup, git, tempDir } from './workspace.ts';

const OPENAPI = `openapi: 3.0.3
info:
  title: Reservations
  version: 1.2.0
paths:
  /reservations:
    get: { responses: { '200': { description: ok } } }
  /reservations/{id}:
    get: { responses: { '200': { description: ok } } }
  /reservations/{id}/cancel:
    post: { responses: { '204': { description: cancelled } } }
`;

const PROFILE = `apiVersion: hdp.io/v1
kind: QualityProfile
checks:
  - id: unit
    command: test ! -e BROKEN
    provides: [unit]
`;

const RESERVATIONS = `export interface Reservation {
  id: string;
  start: number;
  end: number;
  cancelled: boolean;
}

/** A reservation is valid when it starts strictly before it ends. */
export function validateReservation(reservation: Reservation): boolean {
  return reservation.start < reservation.end;
}

export class ReservationService {
  readonly #reservations = new Map<string, Reservation>();

  create(reservation: Reservation): boolean {
    if (!validateReservation(reservation)) return false;
    this.#reservations.set(reservation.id, reservation);
    return true;
  }

  cancelReservation(id: string): boolean {
    const reservation = this.#reservations.get(id);
    if (!reservation || reservation.cancelled) return false;
    reservation.cancelled = true;
    return true;
  }
}
`;

const BILLING = `export interface Invoice {
  total: number;
}

export function computeInvoice(amounts: number[]): Invoice {
  return { total: amounts.reduce((sum, amount) => sum + amount, 0) };
}
`;

const FILES: Record<string, Record<string, string>> = {
  core: {
    'package.json': JSON.stringify({ name: '@acme/core', private: true }),
    'openapi/reservations.yaml': OPENAPI,
    'src/server.ts': 'export const routes = [];\n',
    'src/reservations.ts': RESERVATIONS,
    'src/billing.ts': BILLING,
    '.harness/quality.yaml': PROFILE,
  },
  shared: {
    'package.json': JSON.stringify({ name: '@acme/shared', private: true }),
    'src/index.ts': 'export const format = (value: string) => value.trim();\n',
  },
  bff: {
    'package.json': JSON.stringify({
      name: '@acme/bff',
      private: true,
      dependencies: { '@acme/shared': '1.0.0' },
    }),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text of the fixture
    'src/client.ts': 'export const getReservation = (id: string) => fetch(`/reservations/${id}`);\n',
    '.harness/quality.yaml': PROFILE,
  },
  frontend: {
    'package.json': JSON.stringify({
      name: '@acme/frontend',
      private: true,
      dependencies: { '@acme/shared': '1.0.0' },
    }),
    'src/api.ts': "// lists reservations\nexport const list = () => fetch('/reservations');\n",
  },
  private: {
    'src/secret.ts': "export const internal = () => fetch('/reservations/internal-report');\n",
  },
  mono: {
    'packages/a/package.json': JSON.stringify({ name: '@acme/a', dependencies: { '@acme/shared': '1.0.0' } }),
    'packages/a/index.ts': 'export const a = 1;\n',
    'packages/b/package.json': JSON.stringify({ name: '@acme/b' }),
    'packages/b/index.ts': 'export const b = 2;\n',
  },
};

const MANIFEST = {
  apiVersion: 'hdp.io/v1',
  kind: 'EngineeringWorkspace',
  metadata: { id: 'scheduling-platform' },
  repositories: Object.keys(FILES).map((id) => ({ id, path: `./repos/${id}`, revision: 'main' })),
  components: [
    { id: 'core-service', repository: 'core', kind: 'service' },
    { id: 'shared-lib', repository: 'shared', kind: 'library' },
    { id: 'bff-app', repository: 'bff', kind: 'service' },
    { id: 'web-ui', repository: 'frontend', kind: 'application' },
    { id: 'private-tool', repository: 'private' },
    { id: 'mono-a', repository: 'mono', path: 'packages/a', kind: 'library' },
    { id: 'mono-b', repository: 'mono', path: 'packages/b', kind: 'library' },
  ],
  systems: [
    { id: 'scheduling', components: ['core-service', 'bff-app', 'web-ui', 'shared-lib'] },
    { id: 'tooling', components: ['shared-lib', 'mono-a', 'mono-b'] },
  ],
  contracts: [
    {
      id: 'reservation-api',
      type: 'openapi',
      provider: 'core-service',
      source: 'openapi/reservations.yaml',
      consumers: ['bff-app'],
    },
  ],
  relationships: [{ from: 'bff-app', to: 'core-service', type: 'calls' }],
};

export async function makeSystemWorkspace() {
  const root = tempDir('hdp-system-');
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
  writeFileSync(join(root, 'workspace.yaml'), stringify(MANIFEST));
  const env = { ...process.env, HDP_STATE_DIR: stateDir };
  const harness = await createHarness({ cwd: root, env });
  // Everything except `private` may be read and indexed.
  for (const repository of Object.keys(FILES).filter((id) => id !== 'private')) {
    harness.grantRepositoryAccess(repository, ['write', 'index']);
  }
  const repo = (id: string) => join(root, 'repos', id);
  return {
    root,
    env,
    harness,
    repo,
    write: (repository: string, file: string, content: string) => {
      mkdirSync(dirname(join(repo(repository), file)), { recursive: true });
      writeFileSync(join(repo(repository), file), content);
    },
    commit: async (repository: string, message = 'change') => {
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

export type SystemWorkspace = Awaited<ReturnType<typeof makeSystemWorkspace>>;
export { OPENAPI };
