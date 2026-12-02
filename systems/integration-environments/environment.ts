// Ephemeral integration environment (spec §17.7): a throwaway directory that holds, side by
// side, the exact candidate content of the repositories that changed and the baseline
// content of the ones that did not. Checks approved by a person run against it in the
// sandbox. What it is, and what it is not, is part of every result: this is a composition of
// file trees, not running services, databases or a message bus.
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ArtifactStore,
  type Digest,
  digestOfValue,
  HdpError,
  type Id,
  type IntegrationCheck,
  type RepositoryProvider,
  type Sandbox,
  type SystemCheckResult,
} from '../../core/contracts/index.ts';

export const ENVIRONMENT_KIND = 'filesystem-composition';
export const ENVIRONMENT_LIMITS = [
  'integration ran over file trees composed in one directory; no services, databases or message bus were started',
];

export type CompositionSource =
  | { role: 'candidate'; root: string; expectedTreeDigest: Digest }
  | { role: 'baseline'; root: string; commitOid: string };

export interface IntegrationEnvironment {
  root: string;
  repositories: Record<Id, string>;
  dispose(): Promise<void>;
}

/** Identity of the set of checks a person approves. A changed command is a different set. */
export function integrationDigest(checks: IntegrationCheck[]): Digest {
  return digestOfValue(
    [...checks]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((check) => [
        check.id,
        check.command,
        [...check.repositories].sort(),
        check.timeoutSeconds,
        check.provides,
      ]),
  );
}

/** The checks that apply to a change: those that involve a repository that changed. */
export function applicableChecks(checks: IntegrationCheck[], changed: Id[]): IntegrationCheck[] {
  return checks
    .filter((check) => check.repositories.some((repositoryId) => changed.includes(repositoryId)))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Builds the environment. A candidate is copied from its isolated working tree and must be
 * exactly the content that was verified; a baseline is exported from its commit.
 */
export async function composeEnvironment(
  destination: string,
  sources: Record<Id, CompositionSource>,
  provider: RepositoryProvider,
): Promise<IntegrationEnvironment> {
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  const repositories: Record<Id, string> = {};
  const dispose = () => rm(destination, { recursive: true, force: true });
  try {
    for (const repositoryId of Object.keys(sources).sort()) {
      const source = sources[repositoryId] as CompositionSource;
      const target = join(destination, repositoryId);
      await mkdir(target, { recursive: true });
      if (source.role === 'candidate') {
        const { treeDigest } = await provider.materialize(source.root, target);
        if (treeDigest !== source.expectedTreeDigest)
          throw new HdpError(
            'conflict',
            `${repositoryId} changed while the integration environment was being built`,
          );
      } else {
        await provider.exportCommit(source.root, source.commitOid, target);
      }
      repositories[repositoryId] = target;
    }
  } catch (error) {
    await dispose();
    throw error;
  }
  return { root: destination, repositories, dispose };
}

const variable = (repositoryId: Id) => `HDP_REPO_${repositoryId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

/** Runs one check in the environment. The verdict is its exit code, nothing else. */
export async function runIntegrationCheck(
  check: IntegrationCheck,
  environment: IntegrationEnvironment,
  sandbox: Sandbox,
  artifacts: ArtifactStore,
  signal?: AbortSignal,
): Promise<SystemCheckResult> {
  const missing = check.repositories.filter((repositoryId) => !environment.repositories[repositoryId]);
  const base = {
    id: `integration:${check.id}`,
    level: 'integration' as const,
    repositories: check.repositories,
  };
  if (missing.length > 0)
    return {
      ...base,
      status: 'error',
      detail: `not available in the environment: ${missing.join(', ')}`,
      evidenceRefs: [],
      durationMs: 0,
    };
  const result = await sandbox.run(
    {
      command: check.command,
      cwd: environment.root,
      env: Object.fromEntries(
        check.repositories.map((repositoryId) => [
          variable(repositoryId),
          environment.repositories[repositoryId] as string,
        ]),
      ),
      timeoutMs: check.timeoutSeconds * 1000,
    },
    signal,
  );
  const output = `$ ${check.command}\n${result.stdout}${result.stderr ? `\n--- stderr ---\n${result.stderr}` : ''}`;
  const evidenceRefs = [artifacts.put(output, 'text/plain')];
  const tail = `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-6).join('\n');
  if (result.startFailure)
    return {
      ...base,
      status: 'error',
      detail: `could not start: ${result.startFailure}`,
      evidenceRefs,
      durationMs: result.durationMs,
    };
  if (result.timedOut)
    return {
      ...base,
      status: 'error',
      detail: `timed out after ${check.timeoutSeconds}s`,
      evidenceRefs,
      durationMs: result.durationMs,
    };
  return {
    ...base,
    status: result.exitCode === 0 ? 'passed' : 'failed',
    detail:
      result.exitCode === 0 ? `exit 0 (${result.isolation} isolation)` : `exit ${result.exitCode}\n${tail}`,
    evidenceRefs,
    durationMs: result.durationMs,
  };
}
