// Built-in optimizer (spec §11.2, step 5). It shows a model the current skill and what
// happened in the training scenarios, and asks for a better text. It is the local
// equivalent of an external optimizer such as SkillOpt, behind the same port: the candidate
// it returns is worth nothing until an evaluation on scenarios it never saw says so.
import {
  type Experience,
  HdpError,
  type OptimizerInput,
  type OptimizerProposal,
  type SkillOptimizer,
} from '../../core/contracts/index.ts';

export const SKILL_OPEN = '=== SKILL ===';
export const SKILL_CLOSE = '=== END SKILL ===';

export const OPTIMIZER_SYSTEM = [
  'You improve one engineering skill: procedural guidance an agent reads before it changes code.',
  'You are given the current text and what happened when it was used.',
  `Answer with the complete new text between ${SKILL_OPEN} and ${SKILL_CLOSE}, then one line "RATIONALE: …".`,
  'Write only the body of the skill. No frontmatter, no manifest, no file blocks.',
  'Keep every block between <!-- hdp:protected --> and <!-- /hdp:protected --> exactly as it is.',
  'Prefer guidance that would have prevented the failures shown; do not restate the scenarios.',
].join('\n');

const describe = (experience: Experience, index: number) =>
  [
    `## Scenario ${index + 1}: ${experience.outcome}`,
    `Objective: ${experience.objective}`,
    `Category: ${experience.category} · tier T${experience.tier} · attempts: ${experience.attempts} · tokens: ${experience.tokens}`,
    ...(experience.failedPolicies.length ? [`Failed checks: ${experience.failedPolicies.join(', ')}`] : []),
    ...experience.findings.map((finding) => `- ${finding}`),
    ...(experience.outcome === 'verified'
      ? []
      : [`Attributed to: ${experience.diagnosis.cause} (${experience.diagnosis.basis})`]),
  ].join('\n');

/** The prompt for one proposal. It is built from the training split, which is all it is given. */
export function optimizerPrompt(input: OptimizerInput): string {
  return [
    `# Skill ${input.skill.id} (version ${input.skill.version})`,
    input.skill.description,
    '',
    '## Current text',
    input.skill.body,
    '',
    '## Objectives',
    ...Object.entries(input.objectives).map(([name, direction]) => `- ${direction} ${name}`),
    `- stay within ~${input.skill.activationMaxTokens} tokens`,
    '',
    '# What happened when it was used',
    ...input.train.map(describe),
  ].join('\n');
}

/** Reads a proposal out of a model's answer. An answer in another shape is not a proposal. */
export function parseProposal(text: string): OptimizerProposal {
  const start = text.indexOf(SKILL_OPEN);
  const end = text.indexOf(SKILL_CLOSE, start + SKILL_OPEN.length);
  if (start < 0 || end < 0)
    throw new HdpError('governance-rejected', 'the optimizer did not answer with a skill text', {
      issues: [`expected the text between "${SKILL_OPEN}" and "${SKILL_CLOSE}"`],
    });
  const rationale = /^RATIONALE:\s*(.+)$/m.exec(text.slice(end + SKILL_CLOSE.length))?.[1]?.trim();
  return {
    body: text.slice(start + SKILL_OPEN.length, end).trim(),
    rationale: rationale ?? 'none given',
  };
}

export class ReflectiveSkillOptimizer implements SkillOptimizer {
  readonly id = 'reflective';
  readonly #infer: (request: { system: string; prompt: string }, signal?: AbortSignal) => Promise<string>;

  /** `infer` is a governed inference: the optimizer never reaches a provider on its own. */
  constructor(infer: (request: { system: string; prompt: string }, signal?: AbortSignal) => Promise<string>) {
    this.#infer = infer;
  }

  async propose(input: OptimizerInput, signal?: AbortSignal): Promise<OptimizerProposal> {
    const answer = await this.#infer({ system: OPTIMIZER_SYSTEM, prompt: optimizerPrompt(input) }, signal);
    return parseProposal(answer);
  }
}
