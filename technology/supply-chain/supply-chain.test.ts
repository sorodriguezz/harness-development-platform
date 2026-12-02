import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HdpError, type TechnologyIdentity } from '../../core/contracts/index.ts';
import { openDatabase } from '../../core/state/index.ts';
import { FixedClock } from '../../tests/support/technology.ts';
import type { RepositoryInventory } from '../inventory/inventory.ts';
import { purlOf } from '../inventory/inventory.ts';
import { ExceptionStore } from './exceptions.ts';
import { DEFAULT_PUBLIC_REGISTRIES, SUPPLY_CHAIN_SCOPE, supplyChainFindings } from './integrity.ts';

const WS = 'shop';
const rejects = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof HdpError && error.code === code && (!message || message.test(error.message));

function setup(maxDays = 30) {
  const clock = new FixedClock();
  const store = new ExceptionStore({ db: openDatabase(':memory:'), clock, maxDays });
  const approve = (overrides: Partial<Parameters<ExceptionStore['approve']>[0]> = {}) =>
    store.approve({
      workspaceId: WS,
      ecosystem: 'npm',
      name: 'rate-limiter',
      version: '2.8.4',
      advisories: ['GHSA-1'],
      reason: 'the fix ships with the next release',
      expiresAt: '2026-12-11T12:00:00.000Z',
      approvedBy: 'user:ana',
      ...overrides,
    });
  return { clock, store, approve };
}

describe('supply chain exceptions', () => {
  it('records who accepted which advisories on which exact version, why, and until when', () => {
    const { approve } = setup();
    const exception = approve({ advisories: ['GHSA-2', 'GHSA-1', 'GHSA-2'] });
    assert.deepEqual(exception, {
      id: 'EXC-0001',
      workspaceId: WS,
      ecosystem: 'npm',
      name: 'rate-limiter',
      version: '2.8.4',
      purl: 'pkg:npm/rate-limiter@2.8.4',
      advisories: ['GHSA-1', 'GHSA-2'],
      reason: 'the fix ships with the next release',
      approvedBy: 'user:ana',
      approvedAt: '2026-12-01T12:00:00.000Z',
      expiresAt: '2026-12-11T12:00:00.000Z',
    });
    assert.equal(approve().id, 'EXC-0002');
  });

  it('refuses an exception without an end, a named advisory or a reason, or longer than allowed', () => {
    const { approve, store } = setup(7);
    const IN_LIMIT = '2026-12-05T12:00:00.000Z';
    assert.throws(() => approve({ expiresAt: 'never' }), rejects('usage', /is not a date/));
    assert.throws(
      () => approve({ expiresAt: '2026-12-01T12:00:00.000Z' }),
      rejects('usage', /in the future/),
    );
    assert.throws(
      () => approve({ expiresAt: '2026-12-08T12:00:01.000Z' }),
      rejects('governance-rejected', /at most 7 day\(s\); this one would last 8/),
    );
    assert.throws(
      () => approve({ advisories: [], expiresAt: IN_LIMIT }),
      rejects('usage', /names the advisories/),
    );
    assert.throws(
      () => approve({ reason: '  ok  ', expiresAt: IN_LIMIT }),
      rejects('usage', /a reason someone else can judge/),
    );
    assert.deepEqual(store.list(WS), []);
    // Exactly the limit is allowed.
    assert.equal(approve({ expiresAt: '2026-12-08T12:00:00.000Z' }).id, 'EXC-0001');
  });

  it('covers only the exact version and only when every advisory is one it names', () => {
    const { approve, store } = setup();
    approve({ advisories: ['GHSA-1', 'GHSA-2'] });
    const covering = (version: string, advisories: string[], name = 'rate-limiter') =>
      store.covering(WS, 'npm', name, version, advisories)?.id;
    assert.equal(covering('2.8.4', ['GHSA-1']), 'EXC-0001');
    assert.equal(covering('2.8.4', ['GHSA-2', 'GHSA-1']), 'EXC-0001');
    assert.equal(covering('2.8.4', ['GHSA-1', 'GHSA-3']), undefined);
    assert.equal(covering('2.8.3', ['GHSA-1']), undefined);
    assert.equal(covering('2.8.4', ['GHSA-1'], 'other'), undefined);
    // Nothing to accept: an exception is not what makes a clean version acceptable.
    assert.equal(covering('2.8.4', []), undefined);
    assert.equal(store.covering('other-workspace', 'npm', 'rate-limiter', '2.8.4', ['GHSA-1']), undefined);
  });

  it('expires on its own at the moment it says', () => {
    const { approve, store, clock } = setup();
    const exception = approve();
    clock.advanceHours(24 * 10 - 1);
    assert.equal(store.stateOf(exception), 'active');
    assert.ok(store.covering(WS, 'npm', 'rate-limiter', '2.8.4', ['GHSA-1']));
    clock.advanceHours(1);
    assert.equal(store.stateOf(exception), 'expired');
    assert.equal(store.covering(WS, 'npm', 'rate-limiter', '2.8.4', ['GHSA-1']), undefined);
    assert.deepEqual(
      store.list(WS).map((item) => item.state),
      ['expired'],
    );
  });

  it('can be revoked once; a revoked exception covers nothing', () => {
    const { approve, store } = setup();
    const { id } = approve();
    const revoked = store.revoke(WS, id);
    assert.equal(revoked.revokedAt, '2026-12-01T12:00:00.000Z');
    assert.equal(store.stateOf(revoked), 'revoked');
    assert.equal(store.covering(WS, 'npm', 'rate-limiter', '2.8.4', ['GHSA-1']), undefined);
    assert.throws(() => store.revoke(WS, id), rejects('conflict', /already revoked/));
    assert.throws(() => store.revoke(WS, 'EXC-0099'), rejects('not-found'));
    assert.throws(() => store.get('other-workspace', id), rejects('not-found'));
  });

  it('when two are in force, the one that lasts longer answers', () => {
    const { approve, store } = setup();
    approve({ expiresAt: '2026-12-05T12:00:00.000Z' });
    approve({ expiresAt: '2026-12-20T12:00:00.000Z' });
    assert.equal(store.covering(WS, 'npm', 'rate-limiter', '2.8.4', ['GHSA-1'])?.id, 'EXC-0002');
  });
});

const identity = (name: string, overrides: Partial<TechnologyIdentity> = {}): TechnologyIdentity => ({
  ecosystem: 'npm',
  name,
  version: '1.0.0',
  purl: purlOf('npm', name, '1.0.0'),
  registry: 'registry.npmjs.org',
  integrityHash: 'sha512-abc',
  relationship: 'direct',
  scope: 'runtime',
  ...overrides,
});

const inventory = (
  packages: TechnologyIdentity[],
  coverage: 'resolved' | 'declared-only' = 'resolved',
): RepositoryInventory =>
  ({
    ecosystems: [{ ecosystem: 'npm', coverage }],
    packages,
    declared: [],
    runtime: {},
    sources: [],
    coverage,
    unsupported: [],
    digest: 'sha256:0',
  }) as unknown as RepositoryInventory;

const POLICY = {
  approvedRegistries: [],
  privateScopes: ['@acme/'],
  publicRegistries: DEFAULT_PUBLIC_REGISTRIES,
  requireIntegrity: true,
};
const codes = (findings: ReturnType<typeof supplyChainFindings>) =>
  findings.map((finding) => `${finding.level}:${finding.code}:${finding.purl ?? ''}`);

describe('supply chain findings', () => {
  it('finds nothing against packages that are pinned, hashed and from an allowed registry', () => {
    assert.deepEqual(supplyChainFindings(inventory([identity('zod'), identity('yaml')]), POLICY), []);
  });

  it('a private package resolved from a public registry is a violation', () => {
    const findings = supplyChainFindings(
      inventory([
        identity('@acme/core'),
        identity('@acme/billing', { registry: 'npm.acme.test' }),
        identity('@acmecorp/unrelated'),
      ]),
      POLICY,
    );
    assert.deepEqual(codes(findings), ['violation:private-from-public:pkg:npm/%40acme/core@1.0.0']);
    assert.match(
      findings[0]?.message ?? '',
      /private package resolved from the public registry registry\.npmjs\.org/,
    );
  });

  it('with a list of approved registries, anything from elsewhere is a violation', () => {
    const findings = supplyChainFindings(
      inventory([identity('zod'), identity('left-pad', { registry: 'mirror.example.test' })]),
      { ...POLICY, approvedRegistries: ['registry.npmjs.org'] },
    );
    assert.deepEqual(codes(findings), ['violation:unapproved-registry:pkg:npm/left-pad@1.0.0']);
    // A package whose origin the lockfile does not state is not accused of anything.
    const { registry: _registry, ...unknownOrigin } = identity('zod');
    assert.deepEqual(
      supplyChainFindings(inventory([unknownOrigin]), { ...POLICY, approvedRegistries: ['npm.acme.test'] }),
      [],
    );
  });

  it('a missing integrity hash is a violation or a notice, as the policy says', () => {
    const { integrityHash: _hash, ...unhashed } = identity('zod');
    assert.deepEqual(codes(supplyChainFindings(inventory([unhashed]), POLICY)), [
      'violation:missing-integrity:pkg:npm/zod@1.0.0',
    ]);
    assert.deepEqual(
      codes(supplyChainFindings(inventory([unhashed]), { ...POLICY, requireIntegrity: false })),
      ['notice:missing-integrity:pkg:npm/zod@1.0.0'],
    );
  });

  it('an install script is something a reviewer should know, not a violation', () => {
    assert.deepEqual(
      codes(supplyChainFindings(inventory([identity('esbuild', { installScript: true })]), POLICY)),
      ['notice:install-script:pkg:npm/esbuild@1.0.0'],
    );
  });

  it('without a lockfile nothing is pinned, and that is the finding', () => {
    const findings = supplyChainFindings(inventory([], 'declared-only'), POLICY);
    assert.deepEqual(codes(findings), ['violation:not-pinned:']);
    assert.match(findings[0]?.message ?? '', /no lockfile/);
  });

  it('says what it did not verify', () => {
    assert.ok(SUPPLY_CHAIN_SCOPE.notVerified.some((item) => /signatures and build provenance/.test(item)));
    assert.ok(SUPPLY_CHAIN_SCOPE.notVerified.some((item) => /nothing is downloaded/.test(item)));
  });
});
