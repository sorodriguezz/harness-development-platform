// Named ablations (spec §22.1): one mechanism of the harness switched off, so that what it
// is worth can be measured instead of assumed. An ablation that loses nothing and costs less
// is a candidate for simplification (§18.2: "if a pattern does not improve results, simplify").
import type { Component } from './manifest.ts';

export interface Ablation {
  component: Component;
  description: string;
  patch: Record<string, unknown>;
}

export const ABLATIONS: Readonly<Record<string, Ablation>> = {
  'no-skills': {
    component: 'skills',
    description: 'No skill text is loaded for any task.',
    patch: { skills: { maxActive: 0 } },
  },
  'no-repository-map': {
    component: 'context',
    description: 'The map of each repository in scope is left out of the context.',
    patch: { context: { mapTokens: 0 } },
  },
  'no-symbol-retrieval': {
    component: 'context',
    description: 'No code symbols are retrieved for an inference.',
    patch: { context: { maxSymbols: 0 } },
  },
  'no-repairs': {
    component: 'workflow',
    description: 'A run gets one attempt: a failed verification is not repaired.',
    patch: { execution: { runtime: { maxRepairs: 0 } } },
  },
  'no-planning': {
    component: 'workflow',
    description: 'No task gets a plan before implementing.',
    patch: { execution: { runtime: { planFromTier: 6 } } },
  },
  'no-code-mode': {
    component: 'tools',
    description: 'Programs that compose tool calls are not available.',
    patch: { tools: { codeMode: { enabled: false } } },
  },
};
