// Git adapter. Commands run through execFile (no shell). Inspecting a repository never takes
// optional locks, so it cannot modify it or its index. The operations that write (clone,
// commit, push of a branch) act on HDP's own copies or create a new ref: none of them changes
// the user's working tree or the branch the user has checked out.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Digest, RepositoryHead, RepositoryProvider } from '../../core/contracts/index.ts';

const run = promisify(execFile);

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', root, ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
    maxBuffer: 512 * 1024 * 1024,
  });
  return stdout;
}

async function tryGit(root: string, args: string[]): Promise<string | undefined> {
  try {
    return await git(root, args);
  } catch {
    return undefined;
  }
}

export class GitRepositoryProvider implements RepositoryProvider {
  async findRoot(path: string): Promise<string | undefined> {
    const top = await tryGit(path, ['rev-parse', '--show-toplevel']);
    return top ? realpath(top.trim()) : undefined;
  }

  async head(root: string): Promise<RepositoryHead> {
    const oid = (await tryGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']))?.trim();
    const status = await git(root, ['status', '--porcelain', '--untracked-files=normal']);
    return oid ? { commitOid: oid, dirty: status.trim().length > 0 } : { dirty: status.trim().length > 0 };
  }

  async remoteUrl(root: string): Promise<string | undefined> {
    const url = (await tryGit(root, ['config', '--get', 'remote.origin.url']))?.trim();
    return url ? stripCredentials(url) : undefined;
  }

  async identity(root: string): Promise<string> {
    const remote = await this.remoteUrl(root);
    if (remote) return `git:${normalizeRemote(remote)}`;
    const roots = (await tryGit(root, ['rev-list', '--max-parents=0', 'HEAD']))
      ?.trim()
      .split('\n')
      .filter(Boolean);
    if (roots?.length) return `root-commit:${roots.sort()[0]}`;
    return `path:${await realpath(root)}`;
  }

  /**
   * Digest of exactly what differs from HEAD: the tracked diff plus the content of every
   * untracked, non-ignored file. Evidence about a dirty tree must never be attributed to the
   * base commit alone.
   */
  async overlayDigest(root: string): Promise<Digest> {
    const hash = createHash('sha256');
    hash.update((await tryGit(root, ['diff', 'HEAD', '--binary', '--no-ext-diff'])) ?? '');
    const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z']))
      .split('\0')
      .filter(Boolean)
      .sort();
    for (const file of untracked) {
      hash.update(`\0${file}\0`);
      hash.update(await hashFile(join(root, file)));
    }
    return `sha256:${hash.digest('hex')}`;
  }

  async listFiles(root: string): Promise<string[]> {
    const listed = (await git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']))
      .split('\0')
      .filter(Boolean);
    const existing: string[] = [];
    // A tracked file deleted from the working tree is still listed by the index.
    for (const file of new Set(listed)) {
      if (await lstat(join(root, file)).catch(() => undefined)) existing.push(file);
    }
    return existing.sort();
  }

  async materialize(root: string, destination: string): Promise<{ files: string[]; treeDigest: Digest }> {
    const files = await this.listFiles(root);
    for (const file of files) {
      const source = join(root, file);
      const target = join(destination, file);
      await mkdir(dirname(target), { recursive: true });
      const stat = await lstat(source);
      if (stat.isSymbolicLink()) await symlink(await readlink(source), target);
      else if (stat.isFile()) await copyFile(source, target);
    }
    // Digest the copy, not the source: it identifies exactly what will be evaluated even if
    // the working tree changes while the copy is being made.
    return { files, treeDigest: await digestFiles(destination, files) };
  }

  async treeDigest(root: string): Promise<Digest> {
    return digestFiles(root, await this.listFiles(root));
  }

  async exportCommit(root: string, commitOid: string, destination: string): Promise<void> {
    await mkdir(destination, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      const archive = spawn('git', ['-C', root, 'archive', '--format=tar', commitOid], {
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const extract = spawn('tar', ['-x', '-C', destination], { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      archive.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      extract.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      archive.stdout.pipe(extract.stdin);
      archive.on('error', reject);
      extract.on('error', reject);
      // The two processes close in either order: the verdict needs both exit codes.
      const codes: { archive?: number | null; extract?: number | null } = {};
      const settle = () => {
        if (!('archive' in codes) || !('extract' in codes)) return;
        if (codes.archive === 0 && codes.extract === 0) resolve();
        else
          reject(
            new Error(
              `cannot export commit ${commitOid}: ${stderr.trim() || `git archive exited ${codes.archive}, tar exited ${codes.extract}`}`,
            ),
          );
      };
      archive.on('close', (code) => {
        codes.archive = code;
        settle();
      });
      extract.on('close', (code) => {
        codes.extract = code;
        settle();
      });
    });
  }

  async clone(
    source: string,
    destination: string,
    options: { revision: string; sparsePaths?: string[] },
  ): Promise<void> {
    const sparse = options.sparsePaths?.length ? ['--sparse'] : [];
    await run('git', ['clone', '--quiet', '--no-checkout', ...sparse, '--', source, destination], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (options.sparsePaths?.length) {
      await git(destination, ['sparse-checkout', 'set', '--', ...options.sparsePaths]);
    }
    await git(destination, ['checkout', '--quiet', options.revision]);
  }

  async createPatch(root: string, sinceCommitOid: string): Promise<string> {
    // Intent-to-add makes untracked files visible to diff without staging their content.
    await git(root, ['add', '--intent-to-add', '--all']);
    return git(root, ['diff', '--binary', '--no-ext-diff', sinceCommitOid]);
  }

  applyPatch(
    root: string,
    patch: string,
    options: { checkOnly?: boolean } = {},
  ): Promise<{ ok: boolean; reason?: string }> {
    return new Promise((resolve) => {
      const args = [
        '-C',
        root,
        'apply',
        '--whitespace=nowarn',
        ...(options.checkOnly ? ['--check'] : []),
        '-',
      ];
      const child = spawn('git', args, { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', (error) => resolve({ ok: false, reason: error.message }));
      child.on('close', (code) =>
        resolve(
          code === 0
            ? { ok: true }
            : { ok: false, reason: stderr.trim().split('\n')[0] ?? 'patch does not apply' },
        ),
      );
      child.stdin.end(patch);
    });
  }

  async restorePath(root: string, commitOid: string, path: string): Promise<void> {
    const existed = (await tryGit(root, ['cat-file', '-e', `${commitOid}:${path}`])) !== undefined;
    if (existed) await git(root, ['checkout', commitOid, '--', path]);
    else await rm(join(root, path), { force: true, recursive: true });
  }

  async readFileAt(root: string, commitOid: string, path: string): Promise<string | undefined> {
    return tryGit(root, ['show', `${commitOid}:${path}`]);
  }

  async currentBranch(root: string): Promise<string | undefined> {
    return (await tryGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim() || undefined;
  }

  async branchHead(root: string, branch: string): Promise<string | undefined> {
    return (
      (await tryGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]))?.trim() ||
      undefined
    );
  }

  async commitAll(
    root: string,
    options: { branch: string; message: string; author?: { name: string; email: string } },
  ): Promise<string> {
    assertBranchName(options.branch);
    const identity = options.author
      ? ['-c', `user.name=${options.author.name}`, '-c', `user.email=${options.author.email}`]
      : [];
    await git(root, ['checkout', '--quiet', '-B', options.branch]);
    await git(root, ['add', '--all']);
    const staged = await git(root, ['status', '--porcelain']);
    if (staged.trim().length > 0) {
      try {
        await run(
          'git',
          [
            '-C',
            root,
            ...identity,
            'commit',
            '--quiet',
            '--no-verify',
            '--no-gpg-sign',
            '-m',
            options.message,
          ],
          { env: { ...process.env, LC_ALL: 'C' } },
        );
      } catch (error) {
        const detail = String((error as { stderr?: string }).stderr ?? (error as Error).message);
        throw new Error(
          /identity|user\.name|user\.email/i.test(detail)
            ? 'git has no author identity; set delivery.commitAuthor in harness.yaml or configure git'
            : `cannot commit the candidate: ${detail.trim().split('\n')[0]}`,
        );
      }
    }
    return (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  }

  async pushBranch(root: string, destination: string, branch: string, commitOid: string): Promise<void> {
    assertBranchName(branch);
    await run(
      'git',
      ['-C', root, 'push', '--quiet', '--', destination, `${commitOid}:refs/heads/${branch}`],
      {
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      },
    );
  }

  async deleteBranch(root: string, branch: string, expectedOid: string): Promise<boolean> {
    assertBranchName(branch);
    // update-ref compares the old value itself: a branch that moved is left alone.
    return (await tryGit(root, ['update-ref', '-d', `refs/heads/${branch}`, expectedOid])) !== undefined;
  }

  async changedFiles(root: string, sinceCommitOid: string): Promise<string[]> {
    const tracked = (await git(root, ['diff', '--name-only', '-z', sinceCommitOid])).split('\0');
    const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0');
    return [...new Set([...tracked, ...untracked].filter(Boolean))].sort();
  }
}

/** A branch name that cannot be read as an option or as a ref expression. */
function assertBranchName(branch: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes('..') || branch.endsWith('/'))
    throw new Error(`"${branch}" is not an acceptable branch name`);
}

/** Digest over sorted `path` + content hash pairs. Symbolic links are hashed by their target. */
export async function digestFiles(base: string, files: string[]): Promise<Digest> {
  const hash = createHash('sha256');
  for (const file of [...files].sort()) {
    const path = join(base, file);
    const stat = await lstat(path);
    const content = stat.isSymbolicLink() ? `link:${await readlink(path)}` : await hashFile(path);
    hash.update(`${file}\0${content}\n`);
  }
  return `sha256:${hash.digest('hex')}`;
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/** Removes embedded credentials so they never reach the state database or an event. */
export function stripCredentials(url: string): string {
  return url.replace(/^(\w+:\/\/)[^/@]+@/, '$1');
}

/** Same repository, same identity, whether reached over SSH or HTTPS. */
export function normalizeRemote(url: string): string {
  let value = stripCredentials(url).trim();
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(value);
  if (scp) value = `${scp[1]}/${scp[2]}`;
  value = value.replace(/^\w+:\/\//, '').replace(/^[\w.-]+@/, '');
  return value
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}
