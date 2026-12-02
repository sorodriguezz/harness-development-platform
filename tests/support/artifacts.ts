// An artifact store kept in memory, for tests of stores that keep content apart.
import { type ArtifactStore, type Digest, digestOf } from '../../core/contracts/index.ts';

export class InMemoryArtifacts implements ArtifactStore {
  readonly #content = new Map<Digest, Uint8Array>();

  put(content: string | Uint8Array): Digest {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const digest = digestOf(Buffer.from(bytes).toString('utf8'));
    this.#content.set(digest, bytes);
    return digest;
  }

  get(digest: Digest): Uint8Array | undefined {
    return this.#content.get(digest);
  }
}
