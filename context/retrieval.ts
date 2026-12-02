// Repository maps and federated, selective retrieval (spec §14.4, §16.6). The index may know
// many repositories; the model receives fragments of the few that matter for the task.
import {
  approximateTokens,
  type CodeSymbol,
  type ContextItem,
  digestOf,
  type Id,
} from '../core/contracts/index.ts';
import { hasWord, terms } from './symbols.ts';

/** Why a repository is in the retrieval scope, most relevant first. */
export type ScopeRole = 'write' | 'verify' | 'read' | 'dependency';
const ROLE_WEIGHT: Record<ScopeRole, number> = { write: 1, verify: 0.7, read: 0.6, dependency: 0.4 };

export interface RankedSymbol {
  symbol: CodeSymbol;
  score: number;
  role: ScopeRole;
}

/**
 * Ranks symbols by how many query terms their name, signature and path share, weighted by
 * the role of their repository in the task. Deterministic; no embeddings and no model.
 */
export function rankSymbols(symbols: CodeSymbol[], query: string, roles: Map<Id, ScopeRole>): RankedSymbol[] {
  const wanted = new Set(terms(query));
  if (wanted.size === 0) return [];
  const ranked: RankedSymbol[] = [];
  for (const symbol of symbols) {
    const role = roles.get(symbol.repositoryId);
    if (!role) continue;
    const nameTerms = new Set(terms(symbol.name));
    const otherTerms = new Set([...terms(symbol.signature), ...terms(symbol.file)]);
    let score = 0;
    for (const term of wanted) {
      if (hasWord(nameTerms, term)) score += 3;
      else if (hasWord(otherTerms, term)) score += 1;
    }
    if (score === 0) continue;
    // Prefer declarations other code can call, and whole units over their members.
    if (symbol.exported) score += 0.5;
    if (symbol.kind === 'method') score -= 0.25;
    ranked.push({ symbol, score: score * ROLE_WEIGHT[role], role });
  }
  return ranked.sort((a, b) => b.score - a.score || a.symbol.id.localeCompare(b.symbol.id));
}

/**
 * Repository map under a token budget: files with their declarations, most informative
 * first. It is an overview to navigate from, not the code itself.
 */
export function repositoryMap(
  repositoryId: Id,
  symbols: CodeSymbol[],
  maxTokens: number,
  query = '',
): ContextItem | undefined {
  const wanted = new Set(terms(query));
  const byFile = new Map<string, CodeSymbol[]>();
  for (const symbol of symbols) {
    if (symbol.repositoryId !== repositoryId || symbol.kind === 'method') continue;
    byFile.set(symbol.file, [...(byFile.get(symbol.file) ?? []), symbol]);
  }
  const files = [...byFile.entries()]
    .map(([file, declared]) => {
      const exported = declared.filter((symbol) => symbol.exported);
      const matches = [...terms(file), ...declared.flatMap((symbol) => terms(symbol.name))].filter((term) =>
        hasWord(wanted, term),
      ).length;
      return {
        file,
        names: (exported.length ? exported : declared).map((symbol) => symbol.name),
        weight: matches * 10 + exported.length,
      };
    })
    .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));

  const lines: string[] = [];
  let tokens = approximateTokens(`# ${repositoryId}\n`);
  for (const entry of files) {
    const line = `${entry.file}: ${entry.names.join(', ')}`;
    const cost = approximateTokens(`${line}\n`);
    if (tokens + cost > maxTokens) break;
    lines.push(line);
    tokens += cost;
  }
  if (lines.length === 0) return undefined;
  const content = `# ${repositoryId} (${lines.length} of ${files.length} files)\n${lines.join('\n')}`;
  return {
    id: `map:${repositoryId}`,
    kind: 'repository-map',
    level: 'C3',
    title: `Map of ${repositoryId}`,
    content,
    contentHash: digestOf(content),
    estimatedTokens: approximateTokens(content),
    relevance: 0.5,
    protected: false,
    repositoryId,
  };
}

/** A symbol's exact source, as a context item that says where it came from. */
export function symbolItem(
  ranked: RankedSymbol,
  source: string,
  fileDigest: string,
  maxScore: number,
): ContextItem {
  const { symbol } = ranked;
  const body = source
    .split('\n')
    .slice(symbol.line - 1, symbol.endLine)
    .join('\n');
  const content = `// ${symbol.repositoryId}/${symbol.file}:${symbol.line}-${symbol.endLine}\n${body}`;
  return {
    id: `symbol:${symbol.id}`,
    kind: 'source-code',
    level: 'C5',
    title: `${symbol.name} (${symbol.repositoryId})`,
    content,
    contentHash: digestOf(content),
    estimatedTokens: approximateTokens(content),
    relevance: maxScore > 0 ? Math.min(1, ranked.score / maxScore) : 0,
    protected: false,
    sourceRef: `${symbol.repositoryId}/${symbol.file}:${symbol.line}-${symbol.endLine}`,
    sourceVersion: fileDigest,
    repositoryId: symbol.repositoryId,
  };
}
