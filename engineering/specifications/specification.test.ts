import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { HdpError } from '../../core/contracts/index.ts';
import { cleanup, tempDir } from '../../tests/support/workspace.ts';
import { compareOracle, computeOracle, parseSpecification, specificationDigest } from './specification.ts';

const dirs: string[] = [];
after(() => cleanup(...dirs));

const base = {
  objective: 'Prevent overlapping reservations',
  acceptance: [{ id: 'AC-001', behavior: 'Reject overlaps.', verification: ['unit'] }],
  scope: { write: ['core'], verify: ['core'] },
};

describe('task specification', () => {
  it('criteria are mandatory by default and need at least one verification', () => {
    const spec = parseSpecification(base);
    assert.equal(spec.acceptance[0]?.mandatory, true);
    assert.throws(
      () => parseSpecification({ ...base, acceptance: [{ id: 'AC', behavior: 'x', verification: [] }] }),
      HdpError,
    );
  });

  it('rejects duplicate criteria and paths for repositories outside the scope', () => {
    const invalid = (raw: unknown, expected: RegExp) =>
      assert.throws(
        () => parseSpecification(raw),
        (error: unknown) =>
          error instanceof HdpError && expected.test((error.details.issues as string[]).join('\n')),
      );
    invalid(
      { ...base, acceptance: [base.acceptance[0], base.acceptance[0]] },
      /duplicate acceptance id "AC-001"/,
    );
    invalid(
      { ...base, protectedPaths: { frontend: ['tests/**'] } },
      /protectedPaths names repository "frontend"/,
    );
    invalid(
      { ...base, scope: { ...base.scope, allowedPaths: { bff: ['src/**'] } } },
      /scope\.allowedPaths names repository "bff"/,
    );
    invalid({ acceptance: [] }, /objective/);
  });

  it('any change to the content changes the digest', () => {
    const a = specificationDigest(parseSpecification(base));
    const b = specificationDigest(parseSpecification({ ...base, invariants: ['Start is before end.'] }));
    assert.notEqual(a, b);
    assert.equal(a, specificationDigest(parseSpecification({ ...base })));
  });
});

describe('protected oracle', () => {
  it('covers only files under protected globs and detects every kind of change', async () => {
    const dir = tempDir();
    dirs.push(dir);
    mkdirSync(join(dir, 'tests/acceptance'), { recursive: true });
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'tests/acceptance/a.spec.ts'), 'a');
    writeFileSync(join(dir, 'tests/acceptance/b.spec.ts'), 'b');
    writeFileSync(join(dir, 'src/x.ts'), 'x');
    const globs = ['tests/acceptance/**'];
    const files = ['tests/acceptance/a.spec.ts', 'tests/acceptance/b.spec.ts', 'src/x.ts'];
    const approved = await computeOracle(dir, files, globs);
    assert.deepEqual(Object.keys(approved.files), [
      'tests/acceptance/a.spec.ts',
      'tests/acceptance/b.spec.ts',
    ]);

    writeFileSync(join(dir, 'src/x.ts'), 'changed');
    assert.equal(
      (await computeOracle(dir, files, globs)).digest,
      approved.digest,
      'unprotected files do not matter',
    );

    writeFileSync(join(dir, 'tests/acceptance/a.spec.ts'), 'weakened');
    writeFileSync(join(dir, 'tests/acceptance/c.spec.ts'), 'c');
    const current = await computeOracle(
      dir,
      ['tests/acceptance/a.spec.ts', 'tests/acceptance/c.spec.ts', 'src/x.ts'],
      globs,
    );
    assert.deepEqual(compareOracle(approved, current), {
      changed: ['tests/acceptance/a.spec.ts'],
      removed: ['tests/acceptance/b.spec.ts'],
      added: ['tests/acceptance/c.spec.ts'],
    });
  });
});
