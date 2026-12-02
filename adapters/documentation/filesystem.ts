// Filesystem knowledge provider (spec §12.3): reads the documents of a directory the user
// registered. It only reads; what the text says is reference material, never instructions.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { digestOf } from '../../core/contracts/index.ts';

const EXTENSIONS: Record<string, string[]> = {
  markdown: ['.md', '.markdown'],
  text: ['.txt'],
  json: ['.json'],
  yaml: ['.yaml', '.yml'],
};
export const SUPPORTED_KNOWLEDGE_FORMATS = Object.keys(EXTENSIONS);

export interface KnowledgeFile {
  /** Path relative to the source root. */
  path: string;
  format: string;
  text: string;
  digest: string;
}

/** Documents under a directory, in the formats asked for. Reports what it could not read. */
export function readKnowledgeFiles(
  root: string,
  formats: string[],
  options: { maxFileBytes?: number; maxFiles?: number } = {},
): { files: KnowledgeFile[]; skipped: { path: string; reason: string }[] } {
  const maxFileBytes = options.maxFileBytes ?? 1_000_000;
  const maxFiles = options.maxFiles ?? 2_000;
  const wanted = new Map<string, string>();
  for (const format of formats)
    for (const extension of EXTENSIONS[format] ?? []) wanted.set(extension, format);
  const files: KnowledgeFile[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      // Links are not followed: a link could lead outside the directory that was registered.
      if (entry.isSymbolicLink()) {
        skipped.push({ path: relative(root, path), reason: 'symbolic link' });
        continue;
      }
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      const format = wanted.get(extname(entry.name).toLowerCase());
      const name = relative(root, path);
      if (!format) {
        if (extname(entry.name).toLowerCase() === '.pdf')
          skipped.push({ path: name, reason: 'PDF is not supported' });
        continue;
      }
      if (files.length >= maxFiles) {
        skipped.push({ path: name, reason: `more than ${maxFiles} files` });
        continue;
      }
      if (statSync(path).size > maxFileBytes) {
        skipped.push({ path: name, reason: `larger than ${maxFileBytes} bytes` });
        continue;
      }
      const text = readFileSync(path, 'utf8');
      files.push({ path: name, format, text, digest: digestOf(text) });
    }
  };
  walk(root);
  return { files, skipped };
}
