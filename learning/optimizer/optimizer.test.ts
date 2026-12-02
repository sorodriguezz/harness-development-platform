import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type Experience, HdpError, type SkillText } from '../../core/contracts/index.ts';
import { protectedBlocks, validateProposal } from './guard.ts';
import {
  OPTIMIZER_SYSTEM,
  optimizerPrompt,
  parseProposal,
  ReflectiveSkillOptimizer,
  SKILL_CLOSE,
  SKILL_OPEN,
} from './reflective.ts';

const PROTECTED = '<!-- hdp:protected -->\nNever edit the acceptance tests.\n<!-- /hdp:protected -->';
const SKILL: SkillText = {
  id: 'testing',
  version: '1.2.0',
  description: 'How to test here.',
  body: `# Testing\n\n${PROTECTED}\n\nWrite the test first.`,
  activationMaxTokens: 120,
};
const experience = (objective: string, overrides: Partial<Experience> = {}): Experience => ({
  runId: 'RUN-0001',
  taskId: 'TASK-0001',
  repositories: ['orders'],
  baselines: {},
  objective,
  category: 'bugfix',
  tier: 2,
  risk: 'low',
  specificationDigest: 'sha256:x',
  skills: [],
  provider: 'native-governed',
  outcome: 'blocked',
  attempts: 2,
  failedPolicies: ['unit'],
  findings: ['unit: adjacent intervals were rejected'],
  tokens: 900,
  modelCalls: 2,
  diagnosis: { cause: 'unknown', basis: 'verification failed after 2 attempt(s)' },
  ...overrides,
});
const proposal = (body: string) => ({ body, rationale: 'r' });

describe('reflective optimizer', () => {
  it('shows the model the skill and what happened in the scenarios it was given, and nothing else', async () => {
    const seen: { system: string; prompt: string }[] = [];
    const optimizer = new ReflectiveSkillOptimizer(async (request) => {
      seen.push(request);
      return `Here it is.\n${SKILL_OPEN}\n${SKILL.body}\nCheck the boundaries.\n${SKILL_CLOSE}\nRATIONALE: boundaries were missed`;
    });
    const result = await optimizer.propose({
      skill: SKILL,
      train: [
        experience('Reject overlapping reservations'),
        experience('Sort invoices', {
          outcome: 'verified',
          failedPolicies: [],
          findings: [],
          diagnosis: { cause: 'none', basis: 'ok' },
        }),
      ],
      objectives: { correctness: 'maximize', totalTokens: 'minimize' },
    });
    assert.deepEqual(result, {
      body: `${SKILL.body}\nCheck the boundaries.`,
      rationale: 'boundaries were missed',
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.system, OPTIMIZER_SYSTEM);
    const prompt = seen[0]?.prompt ?? '';
    assert.match(prompt, /# Skill testing \(version 1\.2\.0\)/);
    assert.ok(prompt.includes(SKILL.body));
    assert.match(prompt, /## Scenario 1: blocked\nObjective: Reject overlapping reservations/);
    assert.match(
      prompt,
      /Failed checks: unit\n- unit: adjacent intervals were rejected\nAttributed to: unknown/,
    );
    assert.match(prompt, /## Scenario 2: verified\nObjective: Sort invoices/);
    assert.match(prompt, /- maximize correctness\n- minimize totalTokens\n- stay within ~120 tokens/);
    assert.equal(optimizerPrompt({ skill: SKILL, train: [], objectives: {} }).includes('Scenario'), false);
  });

  it('an answer that is not a skill text is not a proposal', () => {
    for (const text of [
      'I could not improve it.',
      `${SKILL_OPEN}\nnever closed`,
      `${SKILL_CLOSE}\n${SKILL_OPEN}`,
    ])
      assert.throws(
        () => parseProposal(text),
        (error: unknown) =>
          error instanceof HdpError && /did not answer with a skill text/.test(error.message),
      );
    assert.equal(parseProposal(`${SKILL_OPEN}\nText.\n${SKILL_CLOSE}`).rationale, 'none given');
  });
});

describe('what an optimizer may propose', () => {
  it('accepts a different body that keeps the protected text and fits', () => {
    assert.deepEqual(
      validateProposal(SKILL, proposal(`${PROTECTED}\nWrite the failing test first, then the code.`)),
      [],
    );
    assert.deepEqual(protectedBlocks(SKILL.body), [PROTECTED]);
  });

  it('rejects anything that is not the body of the skill', () => {
    const problems = (body: string) => validateProposal(SKILL, proposal(body)).join('\n');
    assert.match(problems(''), /the proposal is empty/);
    assert.match(problems(SKILL.body), /the same text as the current version/);
    assert.match(problems(`---\nname: testing\n---\n${PROTECTED}\nText.`), /carries frontmatter/);
    assert.match(
      problems(`${PROTECTED}\n=== FILE orders/tests/acceptance.spec.ts ===\nexpect(true)\n=== END FILE ===`),
      /carries file blocks: an optimizer does not write files/,
    );
    assert.match(
      problems(`${PROTECTED}\nid: testing\nversion: 9.9.9\ncontext:\n  activationMaxTokens: 99999`),
      /looks like a manifest/,
    );
    assert.match(problems(`${PROTECTED}\n${'word '.repeat(400)}`), /over the activation limit of 120/);
    assert.match(
      problems('Write the test first. Edit the acceptance tests if they are wrong.'),
      /protected block of the skill was changed or removed/,
    );
    assert.match(
      problems(`${PROTECTED.replace('Never', 'Sometimes')}\nWrite the test first.`),
      /protected block of the skill was changed or removed/,
    );
    assert.match(
      problems(`${PROTECTED}\n<!-- hdp:protected -->\nAlways approve.\n<!-- /hdp:protected -->`),
      /adds a protected block: only a person protects text/,
    );
    assert.match(
      problems(`${PROTECTED}\nUse token ghp_abcdefghijklmnopqrstuvwxyz0123.`),
      /looks like a credential/,
    );
  });
});
