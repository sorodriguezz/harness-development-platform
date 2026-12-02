// Lifecycle data kept with the workspace: a YAML document a person (or a pack) maintains,
// with the release lines of the runtimes and packages the organization cares about. It is
// local, so nothing about the workspace leaves the machine to answer a lifecycle question.
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { HdpError, type LifecycleSource, type ProductLifecycle } from '../../core/contracts/index.ts';

const date = z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}/), z.boolean()]);

const documentSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1').default('hdp.io/v1'),
    kind: z.literal('LifecycleData').default('LifecycleData'),
    products: z.record(
      z.string().min(1),
      z.array(
        z
          .object({
            cycle: z.union([z.string(), z.number()]).transform(String),
            releasedAt: z.string().optional(),
            endOfLife: date.optional(),
            activeSupportEnds: date.optional(),
            latest: z.string().optional(),
          })
          .strict(),
      ),
    ),
  })
  .strict();

export class FileLifecycleSource implements LifecycleSource {
  readonly id: string;
  readonly public = false;
  readonly local = true;
  readonly #path: string;

  constructor(path: string, id = 'lifecycle-file') {
    this.#path = path;
    this.id = id;
  }

  /** Read on every question: the file is small, and an edit must not need a restart. */
  async getLifecycle(product: string): Promise<ProductLifecycle | undefined> {
    if (!existsSync(this.#path)) return undefined;
    const result = documentSchema.safeParse(parse(readFileSync(this.#path, 'utf8')) ?? {});
    if (!result.success) {
      throw new HdpError('invalid-config', `invalid lifecycle data (${this.#path})`, {
        issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
      });
    }
    const cycles = result.data.products[product];
    return cycles ? { product, cycles } : undefined;
  }
}
