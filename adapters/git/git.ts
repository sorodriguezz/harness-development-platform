// Read-only Git adapter. Commands run through execFile (no shell) and never take optional
// locks, so inspecting a repository cannot modify it or its index.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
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
