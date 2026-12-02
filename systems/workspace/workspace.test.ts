import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { GitRepositoryProvider, normalizeRemote, stripCredentials } from '../../adapters/git/index.ts';
import { HdpError, systemClock } from '../../core/contracts/index.ts';
import { EventJournal, openDatabase } from '../../core/state/index.ts';
import { cleanup, git, makeRepository, tempDir } from '../../tests/support/workspace.ts';
import { RepositoryRegistry } from '../repository-registry/index.ts';
import { SnapshotManager } from '../snapshots/index.ts';
import {
  addRepositoryToManifest,
  initWorkspace,
  parseManifest,
  resolveWorkspace,
  stateDirFor,
} from './workspace.ts';

const provider = new GitRepositoryProvider();
const dirs: string[] = [];
const temp = () => {
  const dir = tempDir();
  dirs.push(dir);
  return dir;
};
after(() => cleanup(...dirs));

function services() {
  const db = openDatabase(':memory:');
  const journal = new EventJournal(db, systemClock);
  const deps = { db, journal, clock: systemClock, provider };
  return { db, journal, registry: new RepositoryRegistry(deps), snapshots: new SnapshotManager(deps) };
}

const MANIFEST = `apiVersion: hdp.io/v1
kind: EngineeringWorkspace
metadata: { id: scheduling-platform }
repositories:
  - { id: frontend, path: ./repos/frontend }
  - { id: core, path: ./repos/core }
  - { id: auth-lib, path: ./repos/auth-lib }
components:
  - { id: scheduling-ui, repository: frontend }
  - { id: scheduling-service, repository: core }
  - { id: auth, repository: auth-lib }
systems:
  - { id: scheduling, components: [scheduling-ui, scheduling-service, auth] }
  - { id: billing, components: [auth] }
`;

describe('workspace resolution: one contract for 0, 1 and N repositories', () => {
  it('a directory with no repository is an empty workspace (R0)', async () => {
    const workspace = await resolveWorkspace(temp(), provider);
    assert.deepEqual([workspace.mode, workspace.manifest.repositories.length], ['empty', 0]);
  });

  it('a lone repository is inferred without any manifest, from any subdirectory', async () => {
    const repository = await makeRepository(temp(), 'library');
    mkdirSync(join(repository, 'src', 'deep'), { recursive: true });
    const fromRoot = await resolveWorkspace(repository, provider);
    const fromSubdirectory = await resolveWorkspace(join(repository, 'src', 'deep'), provider);
    assert.deepEqual(
      [fromRoot.mode, fromRoot.manifest.repositories.map((r) => r.id)],
      ['single', ['library']],
    );
    assert.equal(fromSubdirectory.id, fromRoot.id, 'identity must not depend on the working directory');
    assert.equal(fromSubdirectory.root, repository);
  });

  it('a manifest declares N repositories and is found from below', async () => {
    const root = temp();
    writeFileSync(join(root, 'workspace.yaml'), MANIFEST);
    mkdirSync(join(root, 'repos', 'core'), { recursive: true });
    const workspace = await resolveWorkspace(join(root, 'repos', 'core'), provider);
    assert.deepEqual(
      [workspace.mode, workspace.id, workspace.manifest.repositories.length],
      ['manifest', 'scheduling-platform', 3],
    );
  });

  it('rejects manifests with dangling or duplicate references', () => {
    const invalid = (text: string, expected: RegExp) =>
      assert.throws(
        () => parseManifest(text, 'workspace.yaml'),
        (error: unknown) =>
          error instanceof HdpError &&
          error.code === 'invalid-config' &&
          expected.test((error.details.issues as string[]).join('\n')),
      );
    invalid(MANIFEST.replace('repository: frontend', 'repository: missing'), /unknown repository "missing"/);
    invalid(MANIFEST.replace('components: [auth]', 'components: [ghost]'), /unknown component "ghost"/);
    invalid(MANIFEST.replace('id: core, path', 'id: frontend, path'), /duplicate repository id "frontend"/);
    invalid('kind: EngineeringWorkspace\nmetadata: { id: x }', /apiVersion/);
  });

  it('init refuses to overwrite and add preserves the rest of the file', async () => {
    const root = temp();
    const path = initWorkspace(root, 'demo');
    assert.throws(
      () => initWorkspace(root, 'demo'),
      (error: unknown) => error instanceof HdpError && error.code === 'conflict',
    );
    writeFileSync(path, `# team comment\n${readFileSync(path, 'utf8')}`);
    addRepositoryToManifest(path, { id: 'core', path: './repos/core', revision: 'HEAD', packs: [] });
    const text = readFileSync(path, 'utf8');
    assert.match(text, /# team comment/);
    assert.deepEqual(
      parseManifest(text, path).repositories.map((r) => r.id),
      ['core'],
    );
    assert.throws(
      () => addRepositoryToManifest(path, { id: 'core', path: './other', revision: 'HEAD', packs: [] }),
      (error: unknown) => error instanceof HdpError && error.code === 'conflict',
    );
  });

  it('keeps runtime state outside the workspace tree', () => {
    assert.equal(stateDirFor('ws-1', { HDP_STATE_DIR: '/var/hdp' }), '/var/hdp/ws-1');
    assert.equal(stateDirFor('ws-1', { XDG_STATE_HOME: '/x' }), '/x/hdp/ws-1');
  });
});

describe('repository registry', () => {
  it('models repositories, components and systems as many-to-many', async () => {
    const root = temp();
    writeFileSync(join(root, 'workspace.yaml'), MANIFEST);
    const { registry } = services();
    const workspace = await resolveWorkspace(root, provider);
    assert.equal((await registry.sync(workspace, 'user:ana')).changed, true);
    assert.deepEqual(registry.systemsOf(workspace.id, 'auth-lib'), ['billing', 'scheduling']);
    assert.deepEqual(registry.systemsOf(workspace.id, 'core'), ['scheduling']);
    assert.deepEqual(registry.listSystems(workspace.id), ['billing', 'scheduling']);
  });

  it('an unchanged manifest is a no-op on later runs', async () => {
    const root = temp();
    writeFileSync(join(root, 'workspace.yaml'), MANIFEST);
    const { registry, journal } = services();
    const workspace = await resolveWorkspace(root, provider);
    await registry.sync(workspace, 'user:ana');
    const events = journal.query().length;
    assert.equal((await registry.sync(workspace, 'user:ana')).changed, false);
    assert.equal(journal.query().length, events);
  });

  it('discovery reports repositories without registering them', async () => {
    const root = temp();
    initWorkspace(root, 'demo');
    await makeRepository(join(root, 'repos'), 'alpha');
    await makeRepository(join(root, 'repos'), 'beta');
    const { registry } = services();
    const workspace = await resolveWorkspace(root, provider);
    await registry.sync(workspace, 'user:ana');
    const found = registry.discover(workspace, root, 'user:ana');
    assert.deepEqual(
      found.map((item) => item.registeredAs),
      [undefined, undefined],
    );
    assert.equal(registry.list(workspace.id).length, 0);
  });
});

describe('git adapter', () => {
  it('gives the same identity to SSH and HTTPS remotes and never keeps credentials', () => {
    assert.equal(normalizeRemote('git@Example.com:company/core.git'), 'example.com/company/core');
    assert.equal(
      normalizeRemote('https://user:secret@example.com/company/core.git'),
      'example.com/company/core',
    );
    assert.equal(stripCredentials('https://user:secret@example.com/x.git'), 'https://example.com/x.git');
  });

  it('identity survives a move and a branch change', async () => {
    const parent = temp();
    const repository = await makeRepository(parent, 'svc');
    const before = await provider.identity(repository);
    await git(repository, 'checkout', '-q', '-b', 'feature');
    assert.equal(await provider.identity(repository), before);
    await git(repository, 'remote', 'add', 'origin', 'git@example.com:company/svc.git');
    assert.equal(await provider.identity(repository), 'git:example.com/company/svc');
  });
});

describe('workspace snapshot', () => {
  async function fixture() {
    const root = temp();
    initWorkspace(root, `snap-${randomUUID().slice(0, 8)}`);
    const core = await makeRepository(join(root, 'repos'), 'core');
    const bff = await makeRepository(join(root, 'repos'), 'bff');
    for (const id of ['core', 'bff'])
      addRepositoryToManifest(join(root, 'workspace.yaml'), {
        id,
        path: `./repos/${id}`,
        revision: 'HEAD',
        packs: [],
      });
    const all = services();
    const workspace = await resolveWorkspace(root, provider);
    await all.registry.sync(workspace, 'user:ana');
    const take = () =>
      all.snapshots.create({
        workspace,
        repositories: all.registry.list(workspace.id),
        writable: ['core'],
        harnessLockHash: 'sha256:lock',
        graphHash: 'sha256:graph',
        principalId: 'user:ana',
      });
    return { ...all, workspace, core, bff, take };
  }

  it('records full commit ids and roles, and is reproducible for an unchanged state', async () => {
    const { take, core } = await fixture();
    const first = await take();
    const second = await take();
    assert.equal(first.snapshot.repositories.core?.commitOid, await git(core, 'rev-parse', 'HEAD'));
    assert.match(first.snapshot.repositories.core?.commitOid ?? '', /^[0-9a-f]{40}$/);
    assert.deepEqual(
      [first.snapshot.repositories.core?.role, first.snapshot.repositories.bff?.role],
      ['writable', 'read-only'],
    );
    assert.equal(first.snapshot.repositories.core?.overlayDigest, undefined);
    assert.equal(second.snapshot.snapshotHash, first.snapshot.snapshotHash);
    assert.notEqual(second.snapshot.id, first.snapshot.id);
  });

  it('identifies uncommitted content exactly, including untracked files (never just the base commit)', async () => {
    const { take, core } = await fixture();
    const clean = await take();
    writeFileSync(join(core, 'untracked.ts'), 'export const a = 1;\n');
    const dirty = await take();
    writeFileSync(join(core, 'untracked.ts'), 'export const a = 2;\n');
    const changed = await take();
    assert.equal(dirty.snapshot.repositories.core?.commitOid, clean.snapshot.repositories.core?.commitOid);
    assert.ok(dirty.snapshot.repositories.core?.overlayDigest);
    assert.notEqual(dirty.snapshot.snapshotHash, clean.snapshot.snapshotHash);
    assert.notEqual(
      changed.snapshot.repositories.core?.overlayDigest,
      dirty.snapshot.repositories.core?.overlayDigest,
    );
  });

  it('a new commit in one repository changes the snapshot and leaves the other entry intact', async () => {
    const { take, bff } = await fixture();
    const before = await take();
    writeFileSync(join(bff, 'README.md'), '# changed\n');
    await git(bff, 'commit', '-q', '-am', 'change');
    const after = await take();
    assert.notEqual(after.snapshot.snapshotHash, before.snapshot.snapshotHash);
    assert.deepEqual(after.snapshot.repositories.core, before.snapshot.repositories.core);
  });

  it("does not touch the user's working tree or index", async () => {
    const { take, core } = await fixture();
    writeFileSync(join(core, 'README.md'), '# local edit\n');
    writeFileSync(join(core, 'new.txt'), 'new\n');
    const before = await git(core, 'status', '--porcelain');
    await take();
    assert.equal(await git(core, 'status', '--porcelain'), before);
    assert.equal(await git(core, 'stash', 'list'), '');
  });

  it('reports repositories it could not freeze instead of omitting them silently', async () => {
    const { workspace, snapshots, registry } = await fixture();
    const missing = { ...registry.get(workspace.id, 'core'), id: 'ghost', path: './repos/ghost' };
    const result = await snapshots.create({
      workspace,
      repositories: [missing],
      writable: [],
      harnessLockHash: 'sha256:lock',
      graphHash: 'sha256:graph',
      principalId: 'user:ana',
    });
    assert.deepEqual(result.skipped, [{ repositoryId: 'ghost', reason: 'not materialized on disk' }]);
  });
});
