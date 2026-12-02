// Boundary-operator mutation (spec §7.4, H-004). It swaps `<` with `<=` and `>` with `>=`,
// the mutations that off-by-one and half-open interval bugs are made of, and checks that the
// tests notice. It works on source text for C-like languages and only considers operators
// surrounded by whitespace, which leaves generics, arrows and tags alone. It is a focused,
// built-in check: a full mutation tool comes with a language pack.

import { maskNonCode } from '../../core/contracts/index.ts';

export interface Mutant {
  file: string;
  line: number;
  original: string;
  replacement: string;
  /** Offset of the operator in the file content. */
  offset: number;
}

const SWAP: Record<string, string> = { '<': '<=', '<=': '<', '>': '>=', '>=': '>' };

export function findMutants(file: string, source: string): Mutant[] {
  const code = maskNonCode(source);
  const mutants: Mutant[] = [];
  for (const match of code.matchAll(/(?<=\s)(<=|>=|<|>)(?=\s)/g)) {
    const original = match[1];
    const replacement = original ? SWAP[original] : undefined;
    if (!original || !replacement) continue;
    mutants.push({
      file,
      line: code.slice(0, match.index).split('\n').length,
      original,
      replacement,
      offset: match.index,
    });
  }
  return mutants;
}

export function applyMutant(source: string, mutant: Mutant): string {
  return (
    source.slice(0, mutant.offset) + mutant.replacement + source.slice(mutant.offset + mutant.original.length)
  );
}
