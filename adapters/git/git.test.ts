import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { cleanup, git, makeRepository, tempDir } from '../../tests/support/workspace.ts';
import { GitRepositoryProvider } from './index.ts';

describe('exporting a commit', () => {
  it('gives the files of that commit every time, whichever process finishes first', async () => {
    const parent = tempDir('hdp-git-');
    try {
      const root = await makeRepository(parent, 'exported');
      const commitOid = (await git(root, 'rev-parse', 'HEAD')).trim();
      const expected = (await git(root, 'ls-tree', '-r', '--name-only', 'HEAD')).trim().split('\n').sort();
      const provider = new GitRepositoryProvider();
      // `git archive` and `tar` close in either order; under load the second one used to lose.
      const destinations = Array.from({ length: 48 }, (_unused, index) => join(parent, `out-${index}`));
      await Promise.all(
        destinations.map((destination) => provider.exportCommit(root, commitOid, destination)),
      );
      for (const destination of destinations) {
        const files = readdirSync(destination, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name).slice(destination.length + 1))
          .sort();
        assert.deepEqual(files, expected);
        for (const file of files)
          assert.equal(readFileSync(join(destination, file), 'utf8'), readFileSync(join(root, file), 'utf8'));
      }
    } finally {
      cleanup(parent);
    }
  });

  it('says why when the commit does not exist', async () => {
    const parent = tempDir('hdp-git-');
    try {
      const root = await makeRepository(parent, 'exported');
      await assert.rejects(
        new GitRepositoryProvider().exportCommit(root, '0'.repeat(40), join(parent, 'out')),
        /cannot export commit 0{40}: .+/,
      );
    } finally {
      cleanup(parent);
    }
  });
});
