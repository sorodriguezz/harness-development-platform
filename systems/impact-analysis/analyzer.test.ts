import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HdpError, type SystemRelationship } from '../../core/contracts/index.ts';
import { type RegisteredContract, readContractSource } from '../contract-registry/index.ts';
import type { ComponentRecord, Coverage } from '../system-graph/index.ts';
import { lockDrift, type WorkspaceLock } from '../workspace/index.ts';
import { analyzeImpact } from './analyzer.ts';

const component = (id: string, repositoryId: string, path?: string): ComponentRecord => ({
  id,
  repositoryId,
  kind: 'service',
  systems: [],
  ...(path ? { path } : {}),
});
const edge = (
  source: string,
  type: SystemRelationship['type'],
  target: string,
  extra: Partial<SystemRelationship> = {},
): SystemRelationship => ({
  id: `${source}-${type}-${target}`,
  sourceComponent: source,
  targetComponent: target,
  type,
  status: 'verified',
  evidence: [{ kind: 'declared', sourceRef: 'manifest', observedAt: '2026-01-01T00:00:00Z' }],
  ...extra,
});
const complete: Coverage = { indexed: ['core', 'bff', 'web'], skipped: [], level: 'complete' };
const api: RegisteredContract = {
  id: 'api',
  type: 'openapi',
  version: '1.0.0',
  contentHash: 'sha256:x',
  provider: { componentId: 'core-svc', repositoryId: 'core' },
  consumers: [],
  sourceRef: 'openapi.yaml',
  compatibilityPolicy: 'backward',
  surface: ['/items'],
};
const components = [component('core-svc', 'core'), component('bff-app', 'bff'), component('web-ui', 'web')];

describe('impact analysis', () => {
  it('no change means no impact', () => {
    const report = analyzeImpact({
      changes: { core: [] },
      components,
      contracts: [api],
      relationships: [],
      coverage: complete,
    });
    assert.deepEqual(report.repositories, { read: [], write: [], verify: [] });
    assert.deepEqual(report.unknownDependencies, []);
  });

  it('a change that does not touch the contract file does not affect the contract', () => {
    const relationships = [edge('bff-app', 'consumes-api', 'core-svc', { contractId: 'api' })];
    const report = analyzeImpact({
      changes: { core: ['src/internal.ts'] },
      components,
      contracts: [api],
      relationships,
      coverage: complete,
    });
    assert.deepEqual(report.affectedContracts, []);
    // bff still depends on the component that changed, so it is verified.
    assert.deepEqual(report.repositories.verify, ['bff', 'core']);
    assert.deepEqual(report.unknownDependencies, []);
  });

  it('a contract change always leaves external consumers unknown, even with complete coverage', () => {
    const report = analyzeImpact({
      changes: { core: ['openapi.yaml'] },
      components,
      contracts: [api],
      relationships: [],
      coverage: complete,
    });
    assert.deepEqual(report.consumers, []);
    assert.deepEqual(report.unknownDependencies, [
      'consumers outside this workspace cannot be known from the graph',
    ]);
  });

  it('flags consumers known only from outdated evidence', () => {
    const relationships = [
      edge('web-ui', 'consumes-api', 'core-svc', { contractId: 'api', status: 'stale' }),
    ];
    const report = analyzeImpact({
      changes: { core: ['openapi.yaml'] },
      components,
      contracts: [api],
      relationships,
      coverage: complete,
    });
    assert.match(report.unknownDependencies.join('|'), /outdated evidence: web-ui/);
    assert.deepEqual(report.repositories.verify, ['core', 'web']);
  });

  it('relationships that are not dependencies (ownership, deployment) do not widen verification', () => {
    const relationships = [edge('bff-app', 'owned-by', 'core-svc'), edge('web-ui', 'deploys', 'core-svc')];
    const report = analyzeImpact({
      changes: { core: ['src/a.ts'] },
      components,
      contracts: [],
      relationships,
      coverage: complete,
    });
    assert.deepEqual(report.repositories.verify, ['core']);
  });
});

describe('contract sources', () => {
  it('reads version and literal path prefixes from OpenAPI, in YAML or JSON', () => {
    const yaml = readContractSource(
      'openapi',
      'info: { version: 3 }\npaths:\n  /a/{id}: {}\n  /a: {}\n  /b/c/{x}/d: {}\n  /: {}\n',
    );
    assert.deepEqual([yaml.version, yaml.surface], ['3', ['/a', '/b/c']]);
    const json = readContractSource(
      'openapi',
      JSON.stringify({ info: { version: '1.0' }, paths: { '/x': {} } }),
    );
    assert.deepEqual([json.version, json.surface], ['1.0', ['/x']]);
    assert.notEqual(yaml.contentHash, json.contentHash);
  });

  it('other contract types are hashed and versioned as declared', () => {
    const source = readContractSource('protobuf', 'syntax = "proto3";', 'v2');
    assert.deepEqual([source.version, source.surface], ['v2', []]);
    assert.equal(readContractSource('event', '{}').version, 'unversioned');
    assert.throws(() => readContractSource('openapi', 'paths: [unclosed'), HdpError);
  });
});

describe('workspace lock drift', () => {
  const lock: WorkspaceLock = {
    lockVersion: 1,
    workspaceId: 'ws',
    manifestDigest: 'sha256:m',
    harnessLockHash: 'sha256:h',
    repositories: {
      a: { identity: 'x', revision: 'main', commitOid: 'a'.repeat(40) },
      gone: { identity: 'y', revision: 'main', commitOid: null },
    },
  };
  it('reports every kind of difference', () => {
    const drift = lockDrift(lock, {
      ...lock,
      manifestDigest: 'sha256:m2',
      harnessLockHash: 'sha256:h2',
      repositories: {
        a: { identity: 'x', revision: 'main', commitOid: 'b'.repeat(40) },
        added: { identity: 'z', revision: 'main', commitOid: null },
      },
    });
    assert.deepEqual(drift, [
      'workspace.yaml changed since the lock was written',
      'the harness configuration changed since the lock was written',
      'a: locked at aaaaaaaaaaaa, now at bbbbbbbbbbbb',
      'added: not in the lock',
      'gone: in the lock but no longer in the workspace',
    ]);
    assert.deepEqual(lockDrift(lock, lock), []);
  });
});
