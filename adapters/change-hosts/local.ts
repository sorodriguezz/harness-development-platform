// Local change host: review requests kept as files under HDP's state directory. It stands in
// for a code host (GitHub, GitLab) so the coordination can be exercised without publishing
// anything outside this machine. Like a real host, creating twice creates two requests: it
// is the caller that must not repeat. A request is found again by its idempotency key.
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChangeHost, ChangeRequestInput, ChangeRequestRecord } from '../../core/contracts/index.ts';

interface StoredRequest extends ChangeRequestRecord {
  baseOid: string;
  title: string;
  body: string;
  closedBecause?: string;
}

export class LocalChangeHost implements ChangeHost {
  readonly id = 'local';
  readonly kind = 'local' as const;
  readonly #dir: string;

  readonly #createDelayMs: number;

  /** `createDelayMs` is a test hook: it makes room to interrupt a publication half way. */
  constructor(dir: string, options: { createDelayMs?: number } = {}) {
    this.#dir = dir;
    this.#createDelayMs = options.createDelayMs ?? 0;
  }

  async create(input: ChangeRequestInput): Promise<ChangeRequestRecord> {
    if (this.#createDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.#createDelayMs));
    await mkdir(this.#dir, { recursive: true });
    for (let number = (await this.#all()).length + 1; ; number += 1) {
      const ref = `CR-${String(number).padStart(4, '0')}`;
      const stored: StoredRequest = {
        ref,
        idempotencyKey: input.idempotencyKey,
        repositoryId: input.repositoryId,
        sourceBranch: input.sourceBranch,
        targetBranch: input.targetBranch,
        headOid: input.headOid,
        baseOid: input.baseOid,
        title: input.title,
        body: input.body,
        state: 'open',
        url: `file://${join(this.#dir, `${ref}.json`)}`,
      };
      try {
        // `wx` fails when the file exists, so two writers never take the same number.
        await writeFile(join(this.#dir, `${ref}.json`), `${JSON.stringify(stored, null, 2)}\n`, {
          flag: 'wx',
        });
        return toRecord(stored);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  async find(idempotencyKey: string): Promise<ChangeRequestRecord | undefined> {
    const found = (await this.#all()).find((request) => request.idempotencyKey === idempotencyKey);
    return found ? toRecord(found) : undefined;
  }

  async close(ref: string, reason: string): Promise<void> {
    const request = (await this.#all()).find((item) => item.ref === ref);
    if (!request) throw new Error(`change request ${ref} does not exist`);
    await writeFile(
      join(this.#dir, `${ref}.json`),
      `${JSON.stringify({ ...request, state: 'closed', closedBecause: reason }, null, 2)}\n`,
    );
  }

  async list(): Promise<ChangeRequestRecord[]> {
    return (await this.#all()).map(toRecord);
  }

  async #all(): Promise<StoredRequest[]> {
    const names = await readdir(this.#dir).catch(() => [] as string[]);
    const requests: StoredRequest[] = [];
    for (const name of names.filter((item) => /^CR-\d+\.json$/.test(item)).sort())
      requests.push(JSON.parse(await readFile(join(this.#dir, name), 'utf8')) as StoredRequest);
    return requests;
  }
}

function toRecord(stored: StoredRequest): ChangeRequestRecord {
  return {
    ref: stored.ref,
    idempotencyKey: stored.idempotencyKey,
    repositoryId: stored.repositoryId,
    sourceBranch: stored.sourceBranch,
    targetBranch: stored.targetBranch,
    headOid: stored.headOid,
    state: stored.state,
    ...(stored.url ? { url: stored.url } : {}),
  };
}
