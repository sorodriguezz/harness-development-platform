// Symbol extraction (spec §14.4, §16.6). This module knows no language: it interprets a
// declarative language definition, which a pack contributes, and finds what is declared with
// lexical rules. It does not resolve types, dynamic dispatch, reflection or generated code.
import { extname } from 'node:path';
import { z } from 'zod';
import {
  type AnalyzedFile,
  type CodeSymbol,
  digestOfValue,
  type ExtensionSource,
  HdpError,
  type Id,
  maskNonCode,
  type RepositoryAnalyzer,
  type SourceFile,
  type SymbolDraft,
} from '../core/contracts/index.ts';

const SYMBOL_KINDS = ['function', 'class', 'interface', 'type', 'enum', 'constant', 'method'] as const;
/** Longer lines (minified or generated code) are not matched: it bounds the cost of a rule. */
const MAX_LINE_LENGTH = 4_000;

const regex = (what: string) =>
  z
    .string()
    .min(1)
    .refine(compiles, { message: `${what} is not a valid regular expression` });

function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

/** When a declaration counts as part of the public surface. Every condition given must hold. */
const exportedRule = z
  .object({
    /** Named group that must have matched. */
    group: z.string().min(1).optional(),
    /** With `group`: its text, trimmed, must be exactly this. */
    equals: z.string().min(1).optional(),
    /** The enclosing container must be exported too. */
    inheritContainer: z.boolean().default(false),
    /** Not exported when the bare name matches. */
    unlessName: regex('unlessName').optional(),
    /** Not exported when the line matches. */
    unlessLine: regex('unlessLine').optional(),
  })
  .prefault({});

const named = regex('pattern').refine((pattern) => pattern.includes('(?<name>'), {
  message: 'the pattern needs a named group (?<name>…) for the declared name',
});

const languageSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1').default('hdp.io/v1'),
    kind: z.literal('LanguageAnalyzer').default('LanguageAnalyzer'),
    id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
    extensions: z.array(z.string().regex(/^\.[A-Za-z0-9]+$/)).min(1),
    /** How a declaration's extent is found. */
    blocks: z.enum(['braces', 'indentation']),
    /** Match on the text with comments and string literals blanked out. */
    mask: z.boolean().default(true),
    declarations: z
      .array(
        z.object({
          kind: z.enum(SYMBOL_KINDS),
          pattern: named,
          exported: exportedRule,
          /** Its members are named after it, e.g. a class. */
          container: z.boolean().default(false),
          /** Inside a container it is a member: named `Container.name`, of kind `method`. */
          qualify: z.boolean().default(false),
        }),
      )
      .min(1),
    /** Tried only on lines inside a container that are not a declaration. */
    members: z
      .object({
        pattern: named,
        exclude: z.array(z.string()).default([]),
        exported: exportedRule,
      })
      .optional(),
  })
  .strict();

export type LanguageDefinition = z.infer<typeof languageSchema>;
type ExportedRule = LanguageDefinition['declarations'][number]['exported'];

export function parseLanguageDefinition(raw: unknown, source = 'language definition'): LanguageDefinition {
  const result = languageSchema.safeParse(raw);
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid language analyzer (${source})`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  }
  return result.data;
}

/** Line (1-based) where the block opened at or after `fromLine` closes. */
function blockEnd(lines: string[], fromLine: number): number {
  let depth = 0;
  let opened = false;
  for (let index = fromLine - 1; index < lines.length; index += 1) {
    for (const char of lines[index] ?? '') {
      if (char === '{') {
        depth += 1;
        opened = true;
      } else if (char === '}') {
        depth -= 1;
        if (opened && depth === 0) return index + 1;
      }
    }
    // A declaration with no body (a type alias, an overload, an abstract method).
    if (!opened && /;\s*$/.test(lines[index] ?? '')) return index + 1;
  }
  return opened ? lines.length : fromLine;
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/** Last line (1-based) of the block that the line at `index` opens by indentation. */
function indentedEnd(lines: string[], index: number): number {
  const indent = indentOf(lines[index] ?? '');
  let endLine = index + 1;
  for (let next = index + 1; next < lines.length; next += 1) {
    const candidate = lines[next] ?? '';
    if (candidate.trim() === '') continue;
    if (indentOf(candidate) <= indent) break;
    endLine = next + 1;
  }
  return endLine;
}

interface Compiled {
  matcher: RegExp;
  exported: ExportedRule;
  unlessName?: RegExp;
  unlessLine?: RegExp;
}

function compile(pattern: string, exported: ExportedRule): Compiled {
  return {
    matcher: new RegExp(pattern),
    exported,
    ...(exported.unlessName ? { unlessName: new RegExp(exported.unlessName) } : {}),
    ...(exported.unlessLine ? { unlessLine: new RegExp(exported.unlessLine) } : {}),
  };
}

function isExported(
  rule: Compiled,
  match: RegExpExecArray,
  name: string,
  line: string,
  container?: { exported: boolean },
): boolean {
  const { group, equals, inheritContainer } = rule.exported;
  if (group) {
    const text = match.groups?.[group];
    if (text === undefined) return false;
    if (equals !== undefined && text.trim() !== equals) return false;
  }
  if (inheritContainer && !container?.exported) return false;
  if (rule.unlessName?.test(name)) return false;
  if (rule.unlessLine?.test(line)) return false;
  return true;
}

/** `repository.analyzer` driven by a language definition. It holds no language knowledge. */
export class DeclarativeAnalyzer implements RepositoryAnalyzer {
  readonly id: string;
  readonly extensions: readonly string[];
  readonly #definition: LanguageDefinition;
  readonly #declarations: (Compiled & LanguageDefinition['declarations'][number])[];
  readonly #members?: Compiled & { exclude: Set<string> };

  constructor(definition: LanguageDefinition) {
    this.id = definition.id;
    this.extensions = definition.extensions;
    this.#definition = definition;
    this.#declarations = definition.declarations.map((declaration) => ({
      ...declaration,
      ...compile(declaration.pattern, declaration.exported),
    }));
    if (definition.members) {
      this.#members = {
        ...compile(definition.members.pattern, definition.members.exported),
        exclude: new Set(definition.members.exclude),
      };
    }
  }

  async analyze(files: SourceFile[]): Promise<AnalyzedFile[]> {
    return files.map(({ file, source }) => ({ file, symbols: this.extract(file, source) }));
  }

  extract(file: string, source: string): SymbolDraft[] {
    if (!this.extensions.includes(extname(file))) return [];
    const lines = source.split('\n');
    const matched = this.#definition.mask ? maskNonCode(source).split('\n') : lines;
    const braces = this.#definition.blocks === 'braces';
    const symbols: SymbolDraft[] = [];
    let container: { name: string; exported: boolean; endLine: number; indent: number } | undefined;

    for (let index = 0; index < lines.length; index += 1) {
      const line = matched[index] ?? '';
      if (line.length > MAX_LINE_LENGTH) continue;
      if (braces && container && index + 1 > container.endLine) container = undefined;
      const signature = (lines[index] ?? '').trim();

      let declared = false;
      for (const declaration of this.#declarations) {
        const match = declaration.matcher.exec(line);
        const bare = match?.groups?.name;
        if (!match || !bare) continue;
        declared = true;
        const indent = indentOf(line);
        if (!braces && container && indent <= container.indent) container = undefined;
        const endLine = braces ? blockEnd(matched, index + 1) : indentedEnd(lines, index);
        const inside = !declaration.container && declaration.qualify && container !== undefined;
        const exported = isExported(declaration, match, bare, line, container);
        symbols.push({
          name: inside && container ? `${container.name}.${bare}` : bare,
          kind: inside ? 'method' : declaration.kind,
          line: index + 1,
          endLine,
          signature,
          exported,
        });
        // With braces the outermost container names the members; by indentation, the nearest.
        if (declaration.container && (!braces || !container))
          container = { name: bare, exported, endLine, indent };
        break;
      }
      if (declared || !container || !this.#members) continue;

      const match = this.#members.matcher.exec(line);
      const bare = match?.groups?.name;
      if (!match || !bare || this.#members.exclude.has(bare)) continue;
      symbols.push({
        name: `${container.name}.${bare}`,
        kind: 'method',
        line: index + 1,
        endLine: braces ? blockEnd(matched, index + 1) : indentedEnd(lines, index),
        signature,
        exported: isExported(this.#members, match, bare, line, container),
      });
    }
    return symbols;
  }
}

export interface RegisteredAnalyzer {
  analyzer: RepositoryAnalyzer;
  source: ExtensionSource;
}

/** The analyzers in force: at most one per file extension, already resolved by the platform. */
export class AnalyzerSet {
  readonly #byExtension = new Map<string, RegisteredAnalyzer>();
  /** Changes whenever a different analyzer, or another version of one, becomes responsible. */
  readonly fingerprint: string;

  constructor(byExtension: Map<string, RegisteredAnalyzer> = new Map()) {
    for (const [extension, entry] of byExtension) this.#byExtension.set(extension, entry);
    this.fingerprint = digestOfValue(
      [...this.#byExtension]
        .map(([extension, { analyzer, source }]) => [
          extension,
          analyzer.id,
          source.kind,
          source.id,
          source.version,
          source.integrity ?? '',
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  }

  static of(analyzers: RepositoryAnalyzer[]): AnalyzerSet {
    const source: ExtensionSource = { kind: 'foundation', id: 'inline', version: '0.0.0' };
    const map = new Map<string, RegisteredAnalyzer>();
    for (const analyzer of analyzers)
      for (const extension of analyzer.extensions) map.set(extension, { analyzer, source });
    return new AnalyzerSet(map);
  }

  extensions(): Set<string> {
    return new Set(this.#byExtension.keys());
  }

  supports(file: string): boolean {
    return this.#byExtension.has(extname(file));
  }

  responsible(file: string): RegisteredAnalyzer | undefined {
    return this.#byExtension.get(extname(file));
  }

  /** Declarations of the given files. A file no analyzer is responsible for yields nothing. */
  async symbols(repositoryId: Id, files: SourceFile[], signal?: AbortSignal): Promise<CodeSymbol[]> {
    const groups = new Map<RepositoryAnalyzer, SourceFile[]>();
    for (const file of files) {
      const entry = this.responsible(file.file);
      if (entry) groups.set(entry.analyzer, [...(groups.get(entry.analyzer) ?? []), file]);
    }
    const byFile = new Map<string, SymbolDraft[]>();
    for (const [analyzer, group] of groups) {
      const asked = new Set(group.map((file) => file.file));
      for (const analyzed of await analyzer.analyze(group, signal)) {
        // An analyzer answers for the files it was given, never for others.
        if (asked.has(analyzed.file)) byFile.set(analyzed.file, analyzed.symbols);
      }
    }
    return files.flatMap(({ file }) =>
      (byFile.get(file) ?? []).map((draft) => ({
        ...draft,
        id: `${repositoryId}:${file}#${draft.name}`,
        repositoryId,
        file,
      })),
    );
  }
}

export { hasWord, sameWord, terms } from '../core/contracts/index.ts';
