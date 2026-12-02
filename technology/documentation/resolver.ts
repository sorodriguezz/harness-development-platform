// Documentation and API grounding (spec §15.3). The installed code is the authority on
// whether an API exists in the installed version. Documentation about a different version is
// never presented as exact evidence.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DocumentationEvidence, DocumentationSource } from '../../core/contracts/index.ts';

export interface DocumentationRequest {
  repositoryDir: string;
  ecosystem: string;
  name: string;
  /** Version the answer must be about. Defaults to the installed version. */
  version?: string;
  symbols: string[];
  requireExactVersion: boolean;
}

export type DocumentationResult =
  | { status: 'found'; evidence: DocumentationEvidence; findings: string[] }
  | { status: 'unknown'; reason: string; nearest?: DocumentationEvidence };

/** Reads the installed package itself: its exact version and its type declarations. */
export function readInstalled(
  repositoryDir: string,
  name: string,
  symbols: string[],
): DocumentationEvidence | undefined {
  const dir = join(repositoryDir, 'node_modules', name);
  const manifestPath = join(dir, 'package.json');
  if (!existsSync(manifestPath)) return undefined;
  let manifest: { version?: string; types?: string; typings?: string };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return undefined;
  }
  if (!manifest.version) return undefined;
  const typesFile = [manifest.types, manifest.typings, 'index.d.ts'].find(
    (file) => file && existsSync(join(dir, file)),
  );
  const declarations = typesFile ? readFileSync(join(dir, typesFile), 'utf8') : '';
  const declared = (symbol: string) =>
    new RegExp(
      `\\b(?:function|const|let|var|class|interface|type|enum|namespace)\\s+${escapeRegExp(symbol)}\\b|[{,]\\s*${escapeRegExp(symbol)}\\s*[,}]`,
    ).test(declarations);
  return {
    technology: name,
    version: manifest.version,
    exact: true,
    source: 'installed-package',
    sourceRef: `node_modules/${name}/${typesFile ?? 'package.json'}`,
    symbolsFound: symbols.filter(declared),
    symbolsMissing: symbols.filter((symbol) => !declared(symbol)),
  };
}

export async function resolveDocumentation(
  request: DocumentationRequest,
  external?: DocumentationSource,
): Promise<DocumentationResult> {
  const installed = readInstalled(request.repositoryDir, request.name, request.symbols);
  const target = request.version ?? installed?.version;
  if (!target)
    return { status: 'unknown', reason: `${request.name} is not installed and no version was given` };

  if (installed && installed.version === target) return found(installed);

  const evidence = await external?.getDocumentation({
    ecosystem: request.ecosystem,
    name: request.name,
    version: target,
    symbols: request.symbols,
  });
  if (!evidence) {
    return {
      status: 'unknown',
      reason: installed
        ? `only version ${installed.version} is installed; no source has documentation for ${target}`
        : `no source has documentation for ${request.name}@${target}`,
    };
  }
  // A source may fall back to a nearby version. That is not evidence about the one asked for.
  const exact = evidence.version === target;
  const checked = { ...evidence, exact };
  if (!exact && request.requireExactVersion) {
    return {
      status: 'unknown',
      reason: `${evidence.source} only has documentation for ${evidence.version}, not for ${target}`,
      nearest: checked,
    };
  }
  return found(checked);
}

function found(evidence: DocumentationEvidence): DocumentationResult {
  return {
    status: 'found',
    evidence,
    findings: evidence.symbolsMissing.map(
      (symbol) =>
        `API_SYMBOL_NOT_FOUND: ${symbol} is not declared by ${evidence.technology}@${evidence.version}`,
    ),
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
