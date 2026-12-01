import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type ClassificationInput, EMPTY_SCOPE, type RepositoryScope } from '../../core/contracts/index.ts';
import { RuleBasedClassifier, repositoryScopeTier, type TierBudgets } from './classifier.ts';
import { mergeModelClassification, parseClassificationReply } from './model-assist.ts';

const tiers: TierBudgets = {
  0: { initialTokens: 0 },
  1: { initialTokens: 5_000 },
  2: { initialTokens: 15_000 },
  3: { initialTokens: 50_000 },
  4: { initialTokens: 150_000 },
  5: { initialTokens: 300_000 },
  6: { initialTokens: 0 },
};
const classifier = new RuleBasedClassifier(tiers);

const scope = (parts: Partial<RepositoryScope>): RepositoryScope => ({ ...EMPTY_SCOPE, ...parts });
const classify = (objective: string, overrides: Partial<ClassificationInput> = {}) =>
  classifier.classify({ objective, scope: EMPTY_SCOPE, systemIds: [], ...overrides });

describe('repository scope tier (R0–R5) from independent read / write / verify sets', () => {
  const cases: [string, RepositoryScope, number, boolean, number][] = [
    ['no repository', scope({}), 0, false, 0],
    ['one repository', scope({ write: ['core'], read: ['core'], verify: ['core'] }), 1, false, 1],
    ['read-only single repository', scope({ read: ['core'] }), 1, false, 1],
    ['one edited, another verified', scope({ write: ['core'], verify: ['bff'] }), 1, false, 2],
    ['several edited', scope({ write: ['core', 'bff', 'frontend'] }), 1, false, 3],
    ['repetitive change across many', scope({ write: ['a', 'b', 'c'] }), 1, true, 4],
    ['several systems', scope({ write: ['auth'] }), 2, false, 5],
  ];
  for (const [name, value, systems, repetitive, expected] of cases) {
    it(`${name} → R${expected}`, () =>
      assert.equal(repositoryScopeTier(value, systems, repetitive), expected));
  }
});

describe('RuleBasedClassifier', () => {
  it('a deterministic operation is T0 with zero estimated tokens, whatever its scope', () => {
    const local = classify('run the formatter', { deterministic: true, scope: scope({ write: ['core'] }) });
    assert.deepEqual([local.tier, local.repositoryScopeTier, local.estimatedTotalTokens], [0, 1, 0]);
    // 100 repositories do not make a deterministic change complex: T0 / R4.
    const many = Array.from({ length: 100 }, (_, index) => `repo-${index}`);
    const batch = classify('apply the formatter', {
      deterministic: true,
      repetitive: true,
      scope: scope({ write: many }),
    });
    assert.deepEqual([batch.tier, batch.repositoryScopeTier], [0, 4]);
  });

  it('complexity does not grow with the number of repositories', () => {
    const one = classify('fix the validation bug', { scope: scope({ write: ['core'] }) });
    const five = classify('fix the validation bug', { scope: scope({ write: ['a', 'b', 'c', 'd', 'e'] }) });
    assert.equal(one.tier, five.tier);
    assert.deepEqual([one.repositoryScopeTier, five.repositoryScopeTier], [1, 3]);
  });

  it('risk is independent of tier: a small authorization change is high risk', () => {
    const assessment = classify('rename the constant used by the authorization check', {
      scope: scope({ write: ['core'] }),
    });
    assert.equal(assessment.risk, 'high');
    assert.ok(assessment.tier <= 3);
  });

  it('a provider-side contract change consumed elsewhere is high risk at R2', () => {
    const assessment = classify('change the reservation endpoint contract', {
      scope: scope({ write: ['core'], verify: ['bff'] }),
    });
    assert.deepEqual([assessment.repositoryScopeTier, assessment.risk], [2, 'high']);
    assert.deepEqual(assessment.requiredVerification, ['repository-checks', 'contract-checks']);
  });

  it('understands Spanish and English objectives', () => {
    assert.equal(classify('Corrige esta validación').category, 'bugfix');
    assert.equal(classify('Explica qué hace esta función').category, 'code-explanation');
    assert.equal(classify('Add support for rescheduling a reservation').category, 'feature-development');
    assert.equal(classify('Refactor the mapper to remove duplication').category, 'refactoring');
  });

  it('an explicit category wins and raises confidence; an unknown objective is reported as uncertain', () => {
    const explicit = classify('do the thing', { category: 'architecture' });
    assert.deepEqual([explicit.category, explicit.tier, explicit.confidence], ['architecture', 4, 0.9]);
    const unknown = classify('zzz qqq');
    assert.ok(unknown.confidence < 0.5);
    assert.ok(unknown.uncertainty > 0.5);
    assert.equal(unknown.classificationSource, 'rule');
  });

  it('reports consumers outside the declared scope as unknown, never as absent', () => {
    assert.equal(classify('fix a bug', { scope: scope({ write: ['core'] }) }).unknownDependencies.length, 1);
    assert.equal(
      classify('explain this', { scope: scope({ read: ['core'] }) }).unknownDependencies.length,
      0,
    );
  });

  it('asks for fresh technology knowledge only when the task is about dependencies', () => {
    assert.equal(
      classify('upgrade the http library to the latest version').freshnessRequirement,
      'fresh-before-execution',
    );
    assert.equal(classify('fix the off-by-one in the loop').freshnessRequirement, 'local-only');
  });
});

describe('model-assisted refinement', () => {
  const rule = classify('rework the authorization flow', { scope: scope({ write: ['core'] }) });

  it('parses a JSON reply even when surrounded by text, and rejects anything else', () => {
    assert.deepEqual(parseClassificationReply('Sure: {"category":"bugfix","tier":2,"risk":"low"} done'), {
      category: 'bugfix',
      tier: 2,
      risk: 'low',
    });
    assert.equal(parseClassificationReply('no json here'), undefined);
    assert.equal(parseClassificationReply('{"category":"nonsense","tier":2,"risk":"low"}'), undefined);
    assert.equal(
      parseClassificationReply('{"category":"bugfix","tier":0,"risk":"low"}'),
      undefined,
      'a model call can never yield T0',
    );
  });

  it('never lowers the risk established by the rules', () => {
    assert.equal(rule.risk, 'high');
    const merged = mergeModelClassification(rule, { category: 'refactoring', tier: 2, risk: 'low' }, tiers);
    assert.deepEqual(
      [merged.category, merged.tier, merged.risk, merged.classificationSource],
      ['refactoring', 2, 'high', 'lightweight-model'],
    );
    assert.equal(merged.estimatedTotalTokens, 15_000);
  });
});
