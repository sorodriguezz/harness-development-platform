import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { changeKind, compareVersions, isPrerelease, parseVersion, satisfies } from './semver.ts';

describe('semantic versions', () => {
  it('orders versions, with a release above its prereleases', () => {
    const sorted = ['1.0.0', '1.0.0-beta.2', '0.9.9', '1.0.0-beta.10', '1.0.1', '1.0.0-alpha'].sort(
      compareVersions,
    );
    assert.deepEqual(sorted, ['0.9.9', '1.0.0-alpha', '1.0.0-beta.2', '1.0.0-beta.10', '1.0.0', '1.0.1']);
    assert.equal(parseVersion('not-a-version'), undefined);
    assert.deepEqual([isPrerelease('3.1.0-beta.1'), isPrerelease('3.1.0')], [true, false]);
  });

  it('evaluates the common npm range operators', () => {
    const cases: [string, string, boolean][] = [
      ['1.2.3', '^1.2.0', true],
      ['2.0.0', '^1.2.0', false],
      ['1.1.9', '^1.2.0', false],
      ['0.2.5', '^0.2.3', true],
      ['0.3.0', '^0.2.3', false],
      ['0.0.4', '^0.0.3', false],
      ['1.2.9', '~1.2.3', true],
      ['1.3.0', '~1.2.3', false],
      ['1.9.0', '~1', true],
      ['4.0.0', '>=4', true],
      ['3.9.9', '>=4', false],
      ['18.2.0', '>=16 <20', true],
      ['20.0.0', '>=16 <20', false],
      ['1.5.0', '1.x', true],
      ['2.0.0', '1.x', false],
      ['1.2.3', '1.2.3', true],
      ['1.2.4', '=1.2.3', false],
      ['5.0.0', '*', true],
      ['2.5.0', '^1.0.0 || ^2.0.0', true],
      ['3.0.0', '^1.0.0 || ^2.0.0', false],
      ['1.5.0', '1.0.0 - 2.0.0', true],
      ['26.13.0', '>=4', true],
    ];
    for (const [version, range, expected] of cases) {
      assert.equal(satisfies(version, range), expected, `${version} in ${range}`);
    }
  });

  it('a prerelease does not satisfy an ordinary range', () => {
    assert.equal(satisfies('3.1.0-beta.1', '^3.0.0'), false);
    assert.equal(satisfies('3.1.0-beta.2', '>=3.1.0-beta.1'), true);
  });

  it('reports a range it cannot understand as unknown, not as a match', () => {
    assert.equal(satisfies('1.0.0', 'workspace:*'), undefined);
    assert.equal(satisfies('1.0.0', 'github:user/repo'), undefined);
    assert.equal(satisfies('garbage', '^1.0.0'), undefined);
  });

  it('classifies the size of a change', () => {
    assert.deepEqual(
      [
        changeKind('2.8.4', '2.8.5'),
        changeKind('2.8.4', '2.9.0'),
        changeKind('2.8.4', '3.0.0'),
        changeKind('1.0.0', '1.0.0'),
      ],
      ['patch', 'minor', 'major', 'none'],
    );
  });
});
