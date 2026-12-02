// One request on standard input, one response on standard output (protocol hdp-extension/1).
// The host runs this file under the Node permission model: it can read its own directory and
// nothing else, and it has no environment.
import { readFileSync } from 'node:fs';

const PROTOCOL = 'hdp-extension/1';
const request = JSON.parse(readFileSync(0, 'utf8'));
const answer = (body) =>
  process.stdout.write(JSON.stringify({ protocol: PROTOCOL, id: request.id, ...body }));

/** Blanks comments and string literals, keeping every line break and column. */
function mask(source) {
  let out = '';
  let state = 'code';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (state === 'code') {
      if (char === '/' && next === '/') state = 'line';
      else if (char === '/' && next === '*') state = 'block';
      else if (char === '"' || char === "'" || char === '`') state = char;
      out += state === 'code' ? char : ' ';
    } else if (state === 'line') {
      if (char === '\n') state = 'code';
      out += char === '\n' ? '\n' : ' ';
    } else if (state === 'block') {
      if (char === '*' && next === '/') {
        out += '  ';
        index += 1;
        state = 'code';
      } else out += char === '\n' ? '\n' : ' ';
    } else {
      if (char === '\\') {
        out += next === '\n' ? ' \n' : '  ';
        index += 1;
      } else {
        if (char === state) state = 'code';
        out += char === '\n' ? '\n' : ' ';
      }
    }
  }
  return out;
}

/** Line (1-based) where the block that opens at or after `from` closes. */
function blockEnd(lines, from) {
  let depth = 0;
  let opened = false;
  for (let index = from - 1; index < lines.length; index += 1) {
    for (const char of lines[index]) {
      if (char === '{') {
        depth += 1;
        opened = true;
      } else if (char === '}') {
        depth -= 1;
        if (opened && depth === 0) return index + 1;
      }
    }
    if (!opened && /;\s*$/.test(lines[index])) return index + 1;
  }
  return opened ? lines.length : from;
}

const TOP = [
  ['function', /^(export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/],
  ['class', /^(export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/],
  ['interface', /^(export\s+)?interface\s+([A-Za-z_$][\w$]*)/],
  ['type', /^(export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/],
  ['enum', /^(export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/],
  // What the declarative analyzer does not tell apart: a function assigned to a constant.
  [
    'function',
    /^(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/,
  ],
  ['constant', /^(export\s+)?const\s+([A-Za-z_$][\w$]*)/],
];
const MEMBER =
  /^\s+(?:(?:public|protected|private|static|readonly|override|async)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)[^;{]*\{\s*$/;
const NOT_MEMBERS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'constructor']);

function outline(file, source) {
  if (!file.endsWith('.ts')) return [];
  const original = source.split('\n');
  const lines = mask(source).split('\n');
  const symbols = [];
  let container;
  lines.forEach((line, index) => {
    if (line.length > 4000) return;
    if (container && index + 1 > container.endLine) container = undefined;
    const signature = (original[index] ?? '').trim().slice(0, 2000);
    for (const [kind, pattern] of TOP) {
      const match = pattern.exec(line);
      if (!match) continue;
      const endLine = blockEnd(lines, index + 1);
      symbols.push({ name: match[2], kind, line: index + 1, endLine, signature, exported: !!match[1] });
      if (kind === 'class') container = { name: match[2], exported: !!match[1], endLine };
      return;
    }
    const member = container && MEMBER.exec(line);
    if (!member || NOT_MEMBERS.has(member[1])) return;
    symbols.push({
      name: `${container.name}.${member[1]}`,
      kind: 'method',
      line: index + 1,
      endLine: blockEnd(lines, index + 1),
      signature,
      exported: container.exported && !/\bprivate\b/.test(line),
    });
  });
  return symbols;
}

if (request.method === 'describe') {
  answer({
    result: {
      id: 'examples/ts-outline',
      version: '1.0.0',
      provides: [{ point: 'repository.analyzer', id: 'ts-outline' }],
    },
  });
} else if (request.method === 'repository.analyzer/analyze') {
  answer({
    result: {
      files: request.params.files.map(({ file, source }) => ({ file, symbols: outline(file, source) })),
    },
  });
} else {
  answer({ error: { message: `unknown method ${request.method}` } });
}
