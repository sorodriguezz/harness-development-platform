// Conformance suite of the extension API (spec §12.4, §12.6). A provider is accepted for an
// extension point only if it behaves as the contract says, on inputs it did not choose. It
// shows the contract is respected; it does not prove the provider is correct.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AnalyzedFile,
  ProfileDetector,
  RepositoryAnalyzer,
  SourceFile,
  TechnologyProvider,
} from '../../core/contracts/index.ts';
import { analyzeResultSchema } from './protocol.ts';

export interface ConformanceResult {
  check: string;
  passed: boolean;
  detail: string;
}

export interface AnalyzerCase {
  name: string;
  file: string;
  source: string;
  /** Declarations that must be found, each as `name kind`. */
  expect: string[];
  /** Names that must not be reported, e.g. ones that only appear in comments. */
  absent?: string[];
}

const pass = (check: string, detail = ''): ConformanceResult => ({ check, passed: true, detail });
const fail = (check: string, detail: string): ConformanceResult => ({ check, passed: false, detail });

async function attempt(check: string, body: () => Promise<string | undefined>): Promise<ConformanceResult> {
  try {
    const problem = await body();
    return problem ? fail(check, problem) : pass(check);
  } catch (error) {
    return fail(check, `it threw: ${(error as Error).message}`);
  }
}

function shapeProblem(asked: SourceFile[], answer: AnalyzedFile[]): string | undefined {
  const parsed = analyzeResultSchema.safeParse({ files: answer });
  if (!parsed.success)
    return parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
  const lines = new Map(asked.map((file) => [file.file, file.source.split('\n').length]));
  for (const analyzed of answer) {
    const count = lines.get(analyzed.file);
    if (count === undefined) return `it answered for ${analyzed.file}, which was not asked`;
    for (const symbol of analyzed.symbols) {
      if (symbol.line > count || symbol.endLine > count)
        return `${analyzed.file}: ${symbol.name} is placed at lines ${symbol.line}-${symbol.endLine} of a ${count}-line file`;
    }
  }
  return undefined;
}

/** Runs the analyzer contract. `cases` are golden cases: of its own pack, or of what it replaces. */
export async function analyzerConformance(
  analyzer: RepositoryAnalyzer,
  cases: AnalyzerCase[],
  options: { timeoutMs?: number } = {},
): Promise<ConformanceResult[]> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const extension = analyzer.extensions[0] ?? '.txt';
  const sample: SourceFile[] = cases.length
    ? cases.map(({ file, source }) => ({ file, source }))
    : [{ file: `sample${extension}`, source: 'x\n' }];
  const results: ConformanceResult[] = [];

  results.push(
    analyzer.extensions.length > 0 && analyzer.extensions.every((item) => /^\.[A-Za-z0-9]+$/.test(item))
      ? pass('declares-extensions')
      : fail('declares-extensions', 'an analyzer declares at least one file extension, with its dot'),
  );
  results.push(await attempt('contract', async () => shapeProblem(sample, await analyzer.analyze(sample))));
  results.push(
    await attempt('deterministic', async () => {
      const first = JSON.stringify(await analyzer.analyze(sample));
      const second = JSON.stringify(await analyzer.analyze(sample));
      return first === second ? undefined : 'the same input produced two different answers';
    }),
  );
  results.push(
    await attempt('stays-in-scope', async () => {
      const foreign: SourceFile[] = [{ file: 'notes.hdp-unknown', source: sample[0]?.source ?? '' }];
      const answer = await analyzer.analyze(foreign);
      return answer.some((file) => file.symbols.length > 0)
        ? 'it reported declarations for a file type it does not declare'
        : undefined;
    }),
  );
  results.push(
    await attempt('robust', async () => {
      const odd: SourceFile[] = [
        { file: `empty${extension}`, source: '' },
        { file: `blank${extension}`, source: '\n\n   \n' },
        { file: `long${extension}`, source: `${'a'.repeat(100_000)}\n` },
        { file: `binary${extension}`, source: '\u0000�{{{{((((\n"unterminated\n/* open' },
      ];
      const started = Date.now();
      const problem = shapeProblem(odd, await analyzer.analyze(odd));
      if (problem) return problem;
      const elapsed = Date.now() - started;
      return elapsed > timeoutMs
        ? `it took ${elapsed} ms on small inputs (limit ${timeoutMs} ms)`
        : undefined;
    }),
  );
  for (const golden of cases) {
    results.push(
      await attempt(`golden:${golden.name}`, async () => {
        const [analyzed] = await analyzer.analyze([{ file: golden.file, source: golden.source }]);
        const found = new Set((analyzed?.symbols ?? []).map((symbol) => `${symbol.name} ${symbol.kind}`));
        const names = new Set((analyzed?.symbols ?? []).map((symbol) => symbol.name));
        const missing = golden.expect.filter((expected) => !found.has(expected));
        if (missing.length) return `not found: ${missing.join(', ')}`;
        const invented = (golden.absent ?? []).filter((name) => names.has(name));
        return invented.length ? `reported but not declared: ${invented.join(', ')}` : undefined;
      }),
    );
  }
  return results;
}

/** Runs the technology provider contract against directories it did not choose. */
export function technologyProviderConformance(provider: TechnologyProvider): ConformanceResult[] {
  const results: ConformanceResult[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'hdp-conformance-'));
  const check = (name: string, body: () => string | undefined) => {
    try {
      const problem = body();
      results.push(problem ? fail(name, problem) : pass(name));
    } catch (error) {
      results.push(fail(name, `it threw: ${(error as Error).message}`));
    }
  };
  try {
    check('declares-manifests', () =>
      provider.manifests.length > 0 ? undefined : 'a provider names the manifests it reads',
    );
    check('absent-ecosystem', () =>
      provider.read(dir) === undefined ? undefined : 'it found its ecosystem in an empty directory',
    );
    for (const manifest of provider.manifests)
      writeFileSync(join(dir, manifest), '\u0000{{<<not a manifest>>');
    check('malformed-manifests', () => {
      const inventory = provider.read(dir);
      if (!inventory) return undefined;
      if (inventory.packages.length || inventory.declared.length)
        return 'it reported dependencies read from garbage';
      return undefined;
    });
    check('deterministic', () => {
      const first = JSON.stringify(provider.read(dir));
      const second = JSON.stringify(provider.read(dir));
      return first === second ? undefined : 'the same directory produced two different inventories';
    });
    check('identities', () => {
      const inventory = provider.read(dir);
      for (const item of inventory?.packages ?? []) {
        if (item.ecosystem !== provider.ecosystem) return `${item.name} claims ecosystem ${item.ecosystem}`;
        if (!item.purl.startsWith(`pkg:${provider.ecosystem}/`)) return `${item.name} has purl ${item.purl}`;
      }
      return undefined;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return results;
}

/** Runs the profile detector contract. */
export function profileDetectorConformance(detector: ProfileDetector): ConformanceResult[] {
  const dir = mkdtempSync(join(tmpdir(), 'hdp-conformance-'));
  try {
    let proposal: ReturnType<ProfileDetector['detect']>;
    try {
      proposal = detector.detect(dir);
    } catch (error) {
      return [fail('empty-repository', `it threw: ${(error as Error).message}`)];
    }
    return [
      proposal === undefined
        ? pass('empty-repository')
        : fail('empty-repository', 'it proposed checks for an empty directory'),
    ];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
