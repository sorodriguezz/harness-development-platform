// What an optimizer may hand back (spec §11.2, §11.3): the body of a skill, and nothing
// else. Not its frontmatter, not its manifest, not a file of a repository, not the text a
// person marked as protected. A proposal that is anything else is not a candidate.
import { approximateTokens, type OptimizerProposal, type SkillText } from '../../core/contracts/index.ts';
import { redactSecrets } from '../experience/index.ts';

const PROTECTED = /<!--\s*hdp:protected\s*-->[\s\S]*?<!--\s*\/hdp:protected\s*-->/g;

/** Blocks a person marked as not to be rewritten, exactly as written. */
export const protectedBlocks = (body: string): string[] => body.match(PROTECTED) ?? [];

const normalize = (text: string) => text.replace(/\r\n/g, '\n').trim();

/** Problems that make a proposal unusable. Empty: it can become a candidate. */
export function validateProposal(baseline: SkillText, proposal: OptimizerProposal): string[] {
  const problems: string[] = [];
  const body = normalize(proposal.body);
  if (!body) return ['the proposal is empty'];
  if (/^---\s*$/m.test(body.split('\n')[0] ?? ''))
    problems.push('it carries frontmatter: an optimizer proposes the body of a skill, not its identity');
  if (/^===\s*(END\s+)?FILE\b/m.test(body))
    problems.push('it carries file blocks: an optimizer does not write files');
  if (
    /^(id|version|namespace|activation|compatibility|validation)\s*:/m.test(body) &&
    /^context\s*:/m.test(body)
  )
    problems.push('it looks like a manifest: when a skill applies is not the optimizer’s to change');
  const tokens = approximateTokens(body);
  if (tokens > baseline.activationMaxTokens)
    problems.push(`it is ~${tokens} tokens, over the activation limit of ${baseline.activationMaxTokens}`);
  for (const block of protectedBlocks(baseline.body))
    if (!body.includes(block)) problems.push('a protected block of the skill was changed or removed');
  if (protectedBlocks(body).length > protectedBlocks(baseline.body).length)
    problems.push('it adds a protected block: only a person protects text');
  if (redactSecrets(body).found > 0) problems.push('it carries something that looks like a credential');
  if (body === normalize(baseline.body)) problems.push('it is the same text as the current version');
  return problems;
}
