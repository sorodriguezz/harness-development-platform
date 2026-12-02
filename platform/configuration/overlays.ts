// Overlays (spec §12.5): explicit, ordered changes to the configuration a pack proposes.
// An overlay names its target and the versions it was written for, and every change has a
// precondition. If the base document is not what the overlay expects, it fails as a whole.
import { z } from 'zod';
import { HdpError } from '../../core/contracts/index.ts';

const pointer = z.string().regex(/^(\/[^/]*)+$/, 'a JSON Pointer such as /quality/mutation/minimumScore');

const overlaySchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1'),
    kind: z.literal('HarnessOverlay'),
    metadata: z.object({ id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/) }).strict(),
    target: z.object({ pack: z.string().min(1), version: z.string().min(1) }).strict(),
    changes: z
      .array(
        z.discriminatedUnion('operation', [
          z.object({ operation: z.literal('add'), path: pointer, value: z.unknown() }).strict(),
          z.object({ operation: z.literal('replace'), path: pointer, value: z.unknown() }).strict(),
          z.object({ operation: z.literal('remove'), path: pointer }).strict(),
          /** Precondition: the base must hold exactly this value. */
          z.object({ operation: z.literal('test'), path: pointer, value: z.unknown() }).strict(),
        ]),
      )
      .min(1),
  })
  .strict();

export type Overlay = z.infer<typeof overlaySchema>;

export function parseOverlay(raw: unknown, source: string): Overlay {
  const result = overlaySchema.safeParse(raw);
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid overlay (${source})`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  }
  return result.data;
}

const segments = (path: string) =>
  path
    .split('/')
    .slice(1)
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));

type Container = Record<string, unknown> | unknown[];
const isContainer = (value: unknown): value is Container => !!value && typeof value === 'object';

/** Applies an overlay to a copy of the base document. All of it, or an error. */
export function applyOverlay(base: Record<string, unknown>, overlay: Overlay): Record<string, unknown> {
  const document = structuredClone(base);
  const fail = (index: number, message: string): never => {
    throw new HdpError(
      'conflict',
      `overlay ${overlay.metadata.id} cannot be applied to ${overlay.target.pack}`,
      {
        issues: [
          `changes.${index} (${overlay.changes[index]?.operation} ${overlay.changes[index]?.path}): ${message}`,
        ],
      },
    );
  };
  overlay.changes.forEach((change, index) => {
    const parts = segments(change.path);
    const last = parts.at(-1) as string;
    let parent: unknown = document;
    for (const part of parts.slice(0, -1)) {
      parent = Array.isArray(parent)
        ? parent[Number(part)]
        : isContainer(parent)
          ? (parent as Record<string, unknown>)[part]
          : undefined;
      if (!isContainer(parent)) fail(index, 'the path does not exist in the base document');
    }
    const container = parent as Container;
    const exists = Array.isArray(container)
      ? /^\d+$/.test(last) && Number(last) < container.length
      : Object.hasOwn(container, last);
    const read = () => (Array.isArray(container) ? container[Number(last)] : container[last]);

    if (change.operation === 'test') {
      if (!exists || JSON.stringify(read()) !== JSON.stringify(change.value))
        fail(index, `the base holds ${JSON.stringify(exists ? read() : undefined)}, not the expected value`);
    } else if (change.operation === 'add') {
      if (Array.isArray(container)) {
        if (last === '-') container.push(change.value);
        else if (/^\d+$/.test(last) && Number(last) <= container.length)
          container.splice(Number(last), 0, change.value);
        else fail(index, 'not a valid position in the list');
      } else if (exists) fail(index, 'the key already exists; use replace');
      else container[last] = change.value;
    } else if (!exists) {
      fail(index, 'there is nothing at that path to change');
    } else if (change.operation === 'replace') {
      if (Array.isArray(container)) container[Number(last)] = change.value;
      else container[last] = change.value;
    } else if (Array.isArray(container)) container.splice(Number(last), 1);
    else delete container[last];
  });
  return document;
}
