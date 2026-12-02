// Knowledge sources (spec §12.3): private documents become retrievable reference material
// with provenance. A source says whether its content may be sent to a model outside the
// machine; when it may not, retrieval for such a model withholds it and says how much.
import { z } from 'zod';
import {
  type Clock,
  digestOf,
  HdpError,
  type Id,
  type KnowledgeChunk,
  sameWord,
  terms,
} from '../../core/contracts/index.ts';
import { type Database, immediate } from '../../core/state/index.ts';

export const knowledgeSourceSchema = z.looseObject({
  kind: z.literal('KnowledgeSource'),
  metadata: z.looseObject({ id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/) }),
  provider: z.looseObject({ type: z.literal('filesystem'), path: z.string() }),
  formats: z.array(z.string()).default(['markdown', 'text', 'json', 'yaml']),
  scope: z.string().default('workspace'),
  authority: z.string().default('reference'),
  retrieval: z.looseObject({ maxResults: z.number().int().positive().max(50).default(8) }).prefault({}),
  security: z
    .looseObject({
      classification: z.string().default('internal'),
      /** Whether excerpts may be sent to a model that runs outside this machine. */
      allowExternalModel: z.boolean().default(false),
    })
    .prefault({}),
  learning: z.looseObject({ allowTrainingUse: z.boolean().default(false) }).prefault({}),
});
export type KnowledgeSource = z.infer<typeof knowledgeSourceSchema>;

const MAX_CHUNK_LINES = 60;

/** Splits a document into retrievable pieces: by heading in Markdown, by size otherwise. */
export function chunkDocument(path: string, text: string): Omit<KnowledgeChunk, 'sourceId' | 'digest'>[] {
  const lines = text.split('\n');
  const chunks: Omit<KnowledgeChunk, 'sourceId' | 'digest'>[] = [];
  let heading = path;
  let start = 0;
  const flush = (end: number) => {
    for (let from = start; from < end; from += MAX_CHUNK_LINES) {
      const to = Math.min(end, from + MAX_CHUNK_LINES);
      const body = lines.slice(from, to).join('\n').trim();
      if (body) chunks.push({ path, heading, startLine: from + 1, endLine: to, text: body });
    }
  };
  const markdown = /\.(md|markdown)$/i.test(path);
  let fenced = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const title = markdown && !fenced ? line.match(/^#{1,6}\s+(.+?)\s*#*$/) : null;
    if (!title) return;
    flush(index);
    heading = title[1] as string;
    start = index;
  });
  flush(lines.length);
  return chunks;
}

export interface KnowledgeResult extends KnowledgeChunk {
  score: number;
  authority: string;
  classification: string;
  indexedAt: string;
}

export class KnowledgeIndex {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #workspaceId: Id;

  constructor(deps: { db: Database; clock: Clock; workspaceId: Id }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#workspaceId = deps.workspaceId;
  }

  saveSource(source: KnowledgeSource): void {
    this.#db
      .prepare(
        `INSERT INTO knowledge_sources (workspace_id, id, manifest_json) VALUES (?, ?, ?)
         ON CONFLICT (workspace_id, id) DO UPDATE SET manifest_json = excluded.manifest_json`,
      )
      .run(this.#workspaceId, source.metadata.id, JSON.stringify(source));
  }

  source(id: Id): KnowledgeSource & { indexedAt: string | null } {
    const row = this.#db
      .prepare('SELECT manifest_json, indexed_at FROM knowledge_sources WHERE workspace_id = ? AND id = ?')
      .get(this.#workspaceId, id) as { manifest_json: string; indexed_at: string | null } | undefined;
    if (!row) throw new HdpError('not-found', `no knowledge source "${id}"`);
    return { ...(JSON.parse(row.manifest_json) as KnowledgeSource), indexedAt: row.indexed_at };
  }

  sources(): (KnowledgeSource & { indexedAt: string | null; chunks: number })[] {
    const rows = this.#db
      .prepare('SELECT id FROM knowledge_sources WHERE workspace_id = ? ORDER BY id')
      .all(this.#workspaceId) as { id: string }[];
    return rows.map(({ id }) => ({
      ...this.source(id),
      chunks: (
        this.#db
          .prepare('SELECT COUNT(*) AS n FROM knowledge_chunks WHERE workspace_id = ? AND source_id = ?')
          .get(this.#workspaceId, id) as { n: number }
      ).n,
    }));
  }

  /** Brings the index of a source up to date. Only files whose content changed are re-read. */
  index(
    sourceId: Id,
    files: { path: string; text: string; digest: string }[],
  ): { indexed: string[]; unchanged: number; removed: string[]; chunks: number } {
    return immediate(this.#db, () => {
      const known = new Map(
        (
          this.#db
            .prepare(
              'SELECT DISTINCT path, file_digest FROM knowledge_chunks WHERE workspace_id = ? AND source_id = ?',
            )
            .all(this.#workspaceId, sourceId) as {
            path: string;
            file_digest: string;
          }[]
        ).map((row) => [row.path, row.file_digest]),
      );
      const remove = this.#db.prepare(
        'DELETE FROM knowledge_chunks WHERE workspace_id = ? AND source_id = ? AND path = ?',
      );
      const insert = this.#db.prepare(
        'INSERT INTO knowledge_chunks (workspace_id, source_id, path, heading, start_line, end_line, text, terms, digest, file_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const indexed: string[] = [];
      let unchanged = 0;
      const present = new Set<string>();
      for (const file of files) {
        present.add(file.path);
        if (known.get(file.path) === file.digest) {
          unchanged += 1;
          continue;
        }
        remove.run(this.#workspaceId, sourceId, file.path);
        for (const chunk of chunkDocument(file.path, file.text)) {
          insert.run(
            this.#workspaceId,
            sourceId,
            chunk.path,
            chunk.heading,
            chunk.startLine,
            chunk.endLine,
            chunk.text,
            [...new Set(terms(`${chunk.heading} ${chunk.text}`))].join(' '),
            digestOf(chunk.text),
            file.digest,
          );
        }
        indexed.push(file.path);
      }
      const removed = [...known.keys()].filter((path) => !present.has(path));
      for (const path of removed) remove.run(this.#workspaceId, sourceId, path);
      this.#db
        .prepare('UPDATE knowledge_sources SET indexed_at = ? WHERE workspace_id = ? AND id = ?')
        .run(this.#clock.now().toISOString(), this.#workspaceId, sourceId);
      const chunks = (
        this.#db
          .prepare('SELECT COUNT(*) AS n FROM knowledge_chunks WHERE workspace_id = ? AND source_id = ?')
          .get(this.#workspaceId, sourceId) as { n: number }
      ).n;
      return { indexed, unchanged, removed, chunks };
    });
  }

  /**
   * Excerpts that match a question, best first, each with where it comes from. `readable`
   * says which sources the asker may read. With `externalModel`, sources that do not allow
   * leaving the machine are left out and counted in `withheld`.
   */
  search(
    query: string,
    options: { limit?: number; readable(sourceId: Id): boolean; externalModel: boolean },
  ): { results: KnowledgeResult[]; withheld: number; withheldSources: Id[] } {
    const wanted = [...new Set(terms(query))];
    const results: KnowledgeResult[] = [];
    let withheld = 0;
    const withheldSources = new Set<Id>();
    let limit = options.limit ?? 8;
    for (const source of this.sources()) {
      const id = source.metadata.id;
      if (!options.readable(id)) continue;
      limit = Math.min(limit, source.retrieval.maxResults);
      const rows = this.#db
        .prepare(
          'SELECT path, heading, start_line, end_line, text, terms, digest FROM knowledge_chunks WHERE workspace_id = ? AND source_id = ?',
        )
        .all(this.#workspaceId, id) as {
        path: string;
        heading: string;
        start_line: number;
        end_line: number;
        text: string;
        terms: string;
        digest: string;
      }[];
      for (const row of rows) {
        const own = row.terms.split(' ');
        const headingTerms = terms(row.heading);
        const score = wanted.reduce(
          (sum, term) =>
            sum +
            (headingTerms.some((item) => sameWord(item, term))
              ? 2
              : own.some((item) => sameWord(item, term))
                ? 1
                : 0),
          0,
        );
        if (score === 0) continue;
        if (options.externalModel && !source.security.allowExternalModel) {
          withheld += 1;
          withheldSources.add(id);
          continue;
        }
        results.push({
          sourceId: id,
          path: row.path,
          heading: row.heading,
          startLine: row.start_line,
          endLine: row.end_line,
          text: row.text,
          digest: row.digest,
          score,
          authority: source.authority,
          classification: source.security.classification,
          indexedAt: source.indexedAt ?? '',
        });
      }
    }
    results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine);
    return { results: results.slice(0, Math.max(1, limit)), withheld, withheldSources: [...withheldSources] };
  }
}
