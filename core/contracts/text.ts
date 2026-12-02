// Source text utilities shared by analyzers. They work on text of C-like languages.

/** Replaces comments and string literals with spaces, keeping every offset and newline. */
export function maskNonCode(source: string): string {
  const out = source.split('');
  const blank = (from: number, to: number) => {
    for (let index = from; index < to; index += 1) if (out[index] !== '\n') out[index] = ' ';
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index);
      const stop = end < 0 ? source.length : end;
      blank(index, stop);
      index = stop;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end < 0 ? source.length : end + 2;
      blank(index, stop);
      index = stop;
    } else if (char === '"' || char === "'" || char === '`') {
      let cursor = index + 1;
      while (cursor < source.length && source[cursor] !== char) {
        if (source[cursor] === '\\') cursor += 1;
        if (char !== '`' && source[cursor] === '\n') break;
        cursor += 1;
      }
      blank(index, Math.min(cursor + 1, source.length));
      index = cursor + 1;
    } else {
      index += 1;
    }
  }
  return out.join('');
}

/** Splits identifiers and prose into lowercase terms: `validateReservation` → validate, reservation. */
export function terms(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 2 && !STOP_WORDS.has(term));
}

/**
 * Whether two terms are forms of the same word (`validate` / `validation`, `cancel` /
 * `cancelled`). A shared prefix covering most of the shorter term; no dictionary involved.
 */
export function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  let common = 0;
  while (common < shorter && a[common] === b[common]) common += 1;
  return common >= Math.max(4, shorter - 2);
}

/** Whether any term of `candidates` is a form of `term`. */
export function hasWord(candidates: Iterable<string>, term: string): boolean {
  for (const candidate of candidates) if (sameWord(candidate, term)) return true;
  return false;
}

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'when',
  'una',
  'los',
  'las',
  'del',
  'para',
  'con',
  'que',
  'por',
  'add',
  'fix',
  'bug',
  'make',
  'use',
  'new',
  'get',
  'set',
  'src',
  'index',
  'test',
  'tests',
  'spec',
]);

/**
 * The lines of a check's output that name a failure, as they were printed, without repeats.
 * By the marks that runners of any language use for it; nothing here knows a runner.
 */
export function failureLines(output: string | undefined): string[] {
  if (!output) return [];
  return output
    .split('\n')
    .filter((line) => /^\s*(✖|✗|×|not ok\b|FAIL\b|FAILED\b|Error\b|\w*Error:|error\b)/.test(line))
    .map((line) => line.trim())
    .filter((line, index, all) => all.indexOf(line) === index);
}
