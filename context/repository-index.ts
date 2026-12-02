// Repository index: symbols per repository, kept incrementally. An unchanged repository is
// not read again, and only repositories authorized for indexing are ever read.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Clock, CodeSymbol, Id, RepositoryProvider, SourceFile } from '../core/contracts/index.ts';
import { type Database, immediate } from '../core/state/index.ts';
import type { AnalyzerSet } from './symbols.ts';

const MAX_FILE_BYTES = 512 * 1024;

interface SymbolRow {
  id: string;
  repository_id: string;
  name: string;
  kind: CodeSymbol['kind'];
  file: string;
  line: number;
  end_line: number;
  signature: string;
  exported: number;
}

export class RepositoryIndex {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #provider: RepositoryProvider;
  readonly #analyzers: () => AnalyzerSet;

  constructor(deps: {
    db: Database;
    clock: Clock;
    provider: RepositoryProvider;
    /** The analyzers in force now. Asked on every refresh: extensions can change them. */
    analyzers: () => AnalyzerSet;
  }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#provider = deps.provider;
    this.#analyzers = deps.analyzers;
  }

  /** File extensions some analyzer is responsible for. */
  extensions(): Set<string> {
    return this.#analyzers().extensions();
  }

  /** Brings the index of one repository up to date. Returns whether it had to be read. */
  async refresh(
    workspaceId: Id,
    repositoryId: Id,
    root: string,
  ): Promise<{ reindexed: boolean; symbols: number; files: number }> {
    const analyzers = this.#analyzers();
    const head = await this.#provider.head(root);
    const overlay = head.dirty ? await this.#provider.overlayDigest(root) : '';
    // The analyzers are part of the key: replacing one makes what it produced obsolete.
    const revisionKey = `${head.commitOid ?? 'no-commit'}${overlay ? `+${overlay}` : ''}@${analyzers.fingerprint}`;
    const state = this.#db
      .prepare(
        'SELECT revision_key, symbols, files FROM symbol_index_state WHERE workspace_id = ? AND repository_id = ?',
      )
      .get(workspaceId, repositoryId) as { revision_key: string; symbols: number; files: number } | undefined;
    if (state?.revision_key === revisionKey)
      return { reindexed: false, symbols: state.symbols, files: state.files };

    const files = (await this.#provider.listFiles(root)).filter((file) => analyzers.supports(file));
    const sources: SourceFile[] = [];
    for (const file of files) {
      const path = join(root, file);
      if ((await stat(path)).size > MAX_FILE_BYTES) continue;
      sources.push({ file, source: await readFile(path, 'utf8') });
    }
    const symbols: CodeSymbol[] = await analyzers.symbols(repositoryId, sources);
    immediate(this.#db, () => {
      this.#db
        .prepare('DELETE FROM symbols WHERE workspace_id = ? AND repository_id = ?')
        .run(workspaceId, repositoryId);
      const insert = this.#db.prepare(
        `INSERT OR REPLACE INTO symbols (workspace_id, repository_id, id, name, kind, file, line, end_line, signature, exported)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const symbol of symbols) {
        insert.run(
          workspaceId,
          repositoryId,
          symbol.id,
          symbol.name,
          symbol.kind,
          symbol.file,
          symbol.line,
          symbol.endLine,
          symbol.signature,
          symbol.exported ? 1 : 0,
        );
      }
      this.#db
        .prepare(
          `INSERT OR REPLACE INTO symbol_index_state (workspace_id, repository_id, revision_key, symbols, files, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          workspaceId,
          repositoryId,
          revisionKey,
          symbols.length,
          files.length,
          this.#clock.now().toISOString(),
        );
    });
    return { reindexed: true, symbols: symbols.length, files: files.length };
  }

  /** Symbols of the given repositories only. A repository not listed is never returned. */
  symbols(workspaceId: Id, repositoryIds: Id[]): CodeSymbol[] {
    if (repositoryIds.length === 0) return [];
    const rows = this.#db
      .prepare(
        `SELECT * FROM symbols WHERE workspace_id = ? AND repository_id IN (${repositoryIds.map(() => '?').join(', ')})
         ORDER BY repository_id, file, line`,
      )
      .all(workspaceId, ...repositoryIds) as unknown as SymbolRow[];
    return rows.map(toSymbol);
  }

  find(workspaceId: Id, name: string, repositoryIds: Id[]): CodeSymbol[] {
    return this.symbols(workspaceId, repositoryIds).filter(
      (symbol) => symbol.name === name || symbol.name.endsWith(`.${name}`),
    );
  }

  indexed(workspaceId: Id): Id[] {
    const rows = this.#db
      .prepare('SELECT repository_id FROM symbol_index_state WHERE workspace_id = ? ORDER BY repository_id')
      .all(workspaceId) as unknown as { repository_id: string }[];
    return rows.map((row) => row.repository_id);
  }
}

function toSymbol(row: SymbolRow): CodeSymbol {
  return {
    id: row.id,
    repositoryId: row.repository_id,
    name: row.name,
    kind: row.kind,
    file: row.file,
    line: row.line,
    endLine: row.end_line,
    signature: row.signature,
    exported: row.exported === 1,
  };
}
