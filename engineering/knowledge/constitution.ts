// The Engineering Constitution (spec §2.1) is a protected, versioned policy. It ships with
// HDP, outside any repository an agent can write to, and its digest is part of every policy
// version recorded in evidence: changing the text is a visible, deliberate act.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Digest, digestOf } from '../../core/contracts/index.ts';

export interface Constitution {
  version: string;
  digest: Digest;
  text: string;
}

let cached: Constitution | undefined;

export function loadConstitution(): Constitution {
  if (cached) return cached;
  const text = readFileSync(fileURLToPath(new URL('./constitution.md', import.meta.url)), 'utf8');
  const version = /^HDP ENGINEERING CONSTITUTION — v(\S+)/m.exec(text)?.[1];
  if (!version) throw new Error('constitution.md does not declare its version');
  cached = { version, digest: digestOf(text), text };
  return cached;
}
