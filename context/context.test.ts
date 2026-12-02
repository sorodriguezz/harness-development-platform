import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parse as parseYaml } from 'yaml';
import {
  approximateTokens,
  type CodeSymbol,
  type ContextItem,
  digestOf,
  HdpError,
  systemClock,
} from '../core/contracts/index.ts';
import { openDatabase } from '../core/state/index.ts';
import { FileArtifactStore } from '../engineering/verification/index.ts';
import { cleanup, tempDir } from '../tests/support/workspace.ts';
import { compileContext, contextDelta, profileContext } from './compiler.ts';
import { rankSymbols, repositoryMap } from './retrieval.ts';
import { DeclarativeAnalyzer, parseLanguageDefinition, sameWord, terms } from './symbols.ts';

/** The analyzers the language packs ship, loaded the way the platform loads them. */
const ANALYZERS = ['typescript', 'java', 'python'].map(
  (language) =>
    new DeclarativeAnalyzer(
      parseLanguageDefinition(
        parseYaml(
          readFileSync(
            new URL(`../packs/languages/${language}/analyzers/${language}.yaml`, import.meta.url),
            'utf8',
          ),
        ),
      ),
    ),
);

function extractSymbols(repositoryId: string, file: string, source: string): CodeSymbol[] {
  return ANALYZERS.flatMap((analyzer) => analyzer.extract(file, source)).map((draft) => ({
    ...draft,
    id: `${repositoryId}:${file}#${draft.name}`,
    repositoryId,
    file,
  }));
}

import { WorkingSetManager } from './working-set.ts';

const item = (
  id: string,
  kind: ContextItem['kind'],
  content: string,
  extra: Partial<ContextItem> = {},
): ContextItem => ({
  id,
  kind,
  level: 'C5',
  title: id,
  content,
  contentHash: digestOf(content),
  estimatedTokens: approximateTokens(content),
  relevance: 0.5,
  protected: false,
  ...extra,
});

describe('static symbol extraction', () => {
  const ts = [
    'import { x } from "./x.ts";',
    '// export function commented() {}',
    'const text = "export function inString() {}";',
    'export async function validateReservation(input: Reservation): Promise<boolean> {',
    '  if (input.start < input.end) {',
    '    return true;',
    '  }',
    '  return false;',
    '}',
    '',
    'export class ReservationService extends Base {',
    '  readonly #items = new Map<string, Reservation>();',
    '',
    '  async cancel(id: string): Promise<boolean> {',
    '    if (!this.#items.has(id)) return false;',
    '    return true;',
    '  }',
    '',
    '  private audit(): void {',
    '  }',
    '}',
    '',
    'export interface Reservation { id: string }',
    'export type Status = "open" | "closed";',
    'export const LIMIT = 10;',
    'function helper() {}',
  ].join('\n');

  it('finds TypeScript declarations with their extent, and ignores comments and strings', () => {
    const symbols = extractSymbols('core', 'src/reservations.ts', ts);
    assert.deepEqual(
      symbols.map((s) => [s.name, s.kind, s.line, s.endLine, s.exported]),
      [
        ['text', 'constant', 3, 3, false],
        ['validateReservation', 'function', 4, 9, true],
        ['ReservationService', 'class', 11, 21, true],
        ['ReservationService.cancel', 'method', 14, 17, true],
        ['ReservationService.audit', 'method', 19, 20, false],
        ['Reservation', 'interface', 23, 23, true],
        ['Status', 'type', 24, 24, true],
        ['LIMIT', 'constant', 25, 25, true],
        ['helper', 'function', 26, 26, false],
      ],
    );
    assert.equal(symbols[1]?.id, 'core:src/reservations.ts#validateReservation');
    assert.equal(
      symbols[1]?.signature,
      'export async function validateReservation(input: Reservation): Promise<boolean> {',
    );
  });

  it('finds Python and Java declarations', () => {
    const python = extractSymbols(
      'svc',
      'app.py',
      'class Booking:\n    def cancel(self):\n        return True\n\n    def _hidden(self):\n        pass\n\ndef main():\n    pass\n',
    );
    assert.deepEqual(
      python.map((s) => [s.name, s.kind, s.line, s.endLine, s.exported]),
      [
        ['Booking', 'class', 1, 6, true],
        ['Booking.cancel', 'method', 2, 3, true],
        ['Booking._hidden', 'method', 5, 6, false],
        ['main', 'function', 8, 9, true],
      ],
    );
    const java = extractSymbols(
      'svc',
      'Booking.java',
      'package x;\n\npublic class Booking {\n  public boolean cancel(String id) {\n    return true;\n  }\n\n  private void audit() {\n  }\n}\n',
    );
    assert.deepEqual(
      java.map((s) => [s.name, s.kind, s.exported]),
      [
        ['Booking', 'class', true],
        ['Booking.cancel', 'method', true],
        ['Booking.audit', 'method', false],
      ],
    );
    assert.deepEqual(extractSymbols('svc', 'notes.md', '# function x() {}'), []);
  });

  it('treats forms of a word as the same word, without matching unrelated ones', () => {
    for (const [a, b] of [
      ['validate', 'validation'],
      ['cancel', 'cancelled'],
      ['reserve', 'reservation'],
      ['invoice', 'invoices'],
    ] as const) {
      assert.equal(sameWord(a, b), true, `${a} ~ ${b}`);
    }
    for (const [a, b] of [
      ['validate', 'value'],
      ['core', 'cost'],
      ['test', 'text'],
      ['reservation', 'resolution'],
    ] as const) {
      assert.equal(sameWord(a, b), false, `${a} !~ ${b}`);
    }
  });

  it('splits identifiers and prose into comparable terms', () => {
    assert.deepEqual(terms('validateReservation in src/scheduling.ts'), [
      'validate',
      'reservation',
      'scheduling',
    ]);
  });
});

describe('ranking and repository maps', () => {
  const symbols = [
    ...extractSymbols(
      'core',
      'src/reservations.ts',
      'export function validateReservation() {}\nexport function cancelReservation() {}\n',
    ),
    ...extractSymbols('core', 'src/billing.ts', 'export function computeInvoice() {}\n'),
    ...extractSymbols('other', 'src/reservations.ts', 'export function validateReservation() {}\n'),
  ];

  it('ranks by shared terms and only within the repositories in scope', () => {
    const ranked = rankSymbols(symbols, 'fix the reservation validation', new Map([['core', 'write']]));
    // "validation" matches `validate`: word forms are compared, not exact strings.
    assert.deepEqual(
      ranked.map((r) => r.symbol.id),
      ['core:src/reservations.ts#validateReservation', 'core:src/reservations.ts#cancelReservation'],
    );
    assert.ok((ranked[0]?.score ?? 0) > (ranked[1]?.score ?? 0));
    assert.equal(
      ranked.some((r) => r.symbol.repositoryId === 'other'),
      false,
    );
    assert.deepEqual(rankSymbols(symbols, '', new Map([['core', 'write']])), []);
  });

  it('weights the role of the repository in the task', () => {
    const ranked = rankSymbols(
      symbols,
      'validate reservation',
      new Map([
        ['core', 'dependency'],
        ['other', 'write'],
      ]),
    );
    assert.equal(ranked[0]?.symbol.repositoryId, 'other');
  });

  it('builds a map that respects its token budget and says how much it covers', () => {
    const full = repositoryMap('core', symbols, 1_000);
    assert.match(full?.content ?? '', /# core \(2 of 2 files\)/);
    const tight = repositoryMap('core', symbols, 25, 'invoice');
    assert.match(tight?.content ?? '', /# core \(1 of 2 files\)\nsrc\/billing\.ts: computeInvoice/);
    assert.ok((tight?.estimatedTokens ?? 99) <= 30);
    assert.equal(repositoryMap('core', symbols, 2), undefined);
  });
});

describe('context compiler', () => {
  const rules = item('policy:rules', 'policy', 'Stay in scope.', { protected: true, relevance: 1 });
  const contract = item('requirement:T', 'requirement', 'Objective and acceptance criteria.', {
    protected: true,
    relevance: 1,
  });
  // `size` tokens of content that is different for every id.
  const code = (id: string, size: number, relevance: number) =>
    item(id, 'source-code', `${id}:`.padEnd(size * 3, 'x'), { relevance });

  it('keeps protected content, fills the rest by relevance and reports what did not fit', () => {
    const bundle = compileContext({
      taskId: 'T',
      tokenBudget: 60,
      items: [code('b', 30, 0.4), rules, code('a', 30, 0.9), contract, code('c', 30, 0.1)],
    });
    assert.deepEqual(
      bundle.items.map((i) => i.id),
      ['policy:rules', 'requirement:T', 'a'],
    );
    assert.deepEqual(
      bundle.dropped.map((d) => d.id),
      ['b', 'c'],
    );
    assert.ok(bundle.estimatedTokens <= 60);
    assert.match(bundle.system, /Stay in scope/);
    assert.match(bundle.body, /^## a/);
  });

  it('blocks instead of dropping protected instructions that do not fit', () => {
    assert.throws(
      () => compileContext({ taskId: 'T', tokenBudget: 5, items: [rules, contract] }),
      (error: unknown) =>
        error instanceof HdpError && error.code === 'budget-exhausted' && /never dropped/.test(error.message),
    );
  });

  it('sends identical content once', () => {
    const original = code('a', 10, 0.5);
    const copies = [{ ...original, id: 'z-copy' }, original, { ...original, id: 'b-copy' }];
    const bundle = compileContext({ taskId: 'T', tokenBudget: 1_000, items: copies });
    assert.deepEqual(
      bundle.items.map((i) => i.id),
      ['a'],
    );
    assert.deepEqual(
      compileContext({ taskId: 'T', tokenBudget: 1_000, items: copies.reverse() }).items.map((i) => i.id),
      ['a'],
    );
  });

  it('is deterministic: same items in any order give the same version and prefix', () => {
    const items = [code('a', 10, 0.5), rules, code('b', 10, 0.5), contract];
    const first = compileContext({ taskId: 'T', tokenBudget: 1_000, items });
    const second = compileContext({ taskId: 'T', tokenBudget: 1_000, items: [...items].reverse() });
    assert.equal(second.contextVersion, first.contextVersion);
    assert.equal(second.system, first.system);
    // New code changes the version, not the stable prefix.
    const third = compileContext({ taskId: 'T', tokenBudget: 1_000, items: [...items, code('c', 10, 0.5)] });
    assert.notEqual(third.contextVersion, first.contextVersion);
    assert.equal(third.prefixHash, first.prefixHash);
    const delta = contextDelta(first, third);
    assert.deepEqual([delta.added, delta.removed, delta.prefixStable], [['c'], [], true]);
    assert.equal(delta.repeatedTokens, first.estimatedTokens);
  });

  it('profiles tokens by kind and by repository without double counting', () => {
    const bundle = compileContext({
      taskId: 'T',
      tokenBudget: 1_000,
      items: [
        rules,
        { ...code('a', 10, 0.5), repositoryId: 'core' },
        { ...code('b', 20, 0.5), repositoryId: 'bff' },
      ],
    });
    const profile = profileContext(bundle);
    assert.equal(
      profile.byKind.reduce((sum, row) => sum + row.tokens, 0),
      bundle.estimatedTokens,
    );
    assert.deepEqual(
      profile.byRepository.map((row) => [row.repositoryId, row.tokens]),
      [
        ['bff', 20],
        ['core', 10],
      ],
    );
    assert.equal(profile.protectedTokens, rules.estimatedTokens);
  });
});

describe('working set', () => {
  function setup() {
    const dir = tempDir('hdp-ws-');
    const db = openDatabase(':memory:');
    db.exec(
      "INSERT INTO workspaces (id, mode, root, manifest_hash, updated_at) VALUES ('ws', 'empty', '/', 'h', 't')",
    );
    db.exec(
      "INSERT INTO budgets (id, workspace_id, scope_kind, scope_ref, max_tokens, ceiling_tokens, created_at) VALUES ('B', 'ws', 'task', 'T', 0, 0, 't')",
    );
    db.exec(
      "INSERT INTO tasks (id, workspace_id, status, contract_json, assessment_json, budget_id, created_by, created_at, updated_at) VALUES ('T', 'ws', 'created', '{}', '{}', 'B', 'u', 't', 't')",
    );
    const artifacts = new FileArtifactStore(db, dir, systemClock);
    const manager = () => new WorkingSetManager({ db, clock: systemClock, artifacts, maxInlineTokens: 40 });
    return { manager, artifacts, dispose: () => cleanup(dir) };
  }
  const longOutput = Array.from(
    { length: 200 },
    (_, index) => `line ${index}: compiling module ${index}`,
  ).join('\n');

  it('offloads a large output, keeps an excerpt and the original stays recoverable exactly', () => {
    const { manager, artifacts, dispose } = setup();
    try {
      const observation = manager().record('T', {
        subject: 'build',
        status: 'failed',
        output: `${longOutput}\nerror TS2345 at src/a.ts:10`,
      });
      assert.match(observation.summary, /lines omitted; full output kept as an artifact/);
      assert.match(
        observation.summary,
        /error TS2345 at src\/a\.ts:10/,
        'the end of the output, where errors are, is kept',
      );
      assert.ok(approximateTokens(observation.summary) < observation.originalTokens / 10);
      assert.equal(
        Buffer.from(artifacts.get(observation.artifactRef as string) as Uint8Array).toString(),
        `${longOutput}\nerror TS2345 at src/a.ts:10`,
      );
      assert.ok(manager().load('T').savedTokens > 1_000);
    } finally {
      dispose();
    }
  });

  it('masks history once resolved, and never masks an open problem', () => {
    const { manager, dispose } = setup();
    try {
      const ws = manager();
      ws.record('T', { subject: 'tests', status: 'failed', output: '2 failing: AC-001, AC-002' });
      ws.record('T', { subject: 'tests', status: 'failed', output: '1 failing: AC-002' });
      // Still failing: the earlier failure is not resolved, so both remain visible.
      assert.deepEqual(
        ws.load('T').observations.map((o) => [o.masked, o.pending]),
        [
          [false, true],
          [false, true],
        ],
      );

      ws.record('T', { subject: 'tests', status: 'passed', output: '142 passed' });
      const state = ws.load('T').observations;
      assert.deepEqual(
        state.map((o) => [o.status, o.masked, o.pending]),
        [
          ['failed', true, false],
          ['failed', true, false],
          ['passed', false, false],
        ],
      );
      assert.match(state[0]?.summary ?? '', /superseded failed result; original kept as sha256:/);

      const items = ws.items('T');
      assert.deepEqual(
        items.map((i) => i.protected),
        [false, false, false],
      );
      ws.record('T', { subject: 'lint', status: 'failed', output: 'unused variable' });
      assert.equal(ws.items('T').at(-1)?.protected, true, 'an open problem must reach the next inference');
    } finally {
      dispose();
    }
  });

  it('ignores an exact duplicate and survives a restart', () => {
    const { manager, dispose } = setup();
    try {
      manager().record('T', { subject: 'build', status: 'passed', output: 'ok' });
      manager().record('T', { subject: 'build', status: 'passed', output: 'ok' });
      assert.equal(manager().load('T').observations.length, 1, 'a new manager over the same state sees it');
    } finally {
      dispose();
    }
  });

  it('compaction collapses masked history and leaves live observations exactly as they were', () => {
    const { manager, dispose } = setup();
    try {
      const ws = manager();
      for (const status of ['failed', 'failed', 'passed', 'failed'] as const)
        ws.record('T', { subject: 'tests', status, output: `run: ${status} ${Math.random()}` });
      ws.record('T', { subject: 'build', status: 'failed', output: 'error in src/a.ts' });
      ws.record('T', { subject: 'build', status: 'passed', output: 'built' });
      const live = ws.load('T').observations.filter((o) => !o.masked);
      const result = ws.compact('T');
      assert.ok(result.removed >= 3);
      const after = ws.load('T').observations;
      assert.deepEqual(
        after.filter((o) => !o.masked),
        live,
      );
      assert.equal(
        after.filter((o) => o.masked).length,
        0,
        'masked history of a subject that has a live result is dropped',
      );
      assert.equal(
        after.some((o) => o.subject === 'tests' && o.pending),
        true,
      );
    } finally {
      dispose();
    }
  });
});
