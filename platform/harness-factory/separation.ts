// Separation of duties (spec §9, K-04): where the workspace asks for it, the person who
// approves something is not the person who produced it. It is off unless configured: on one
// machine with one account there is no second person to ask.
//
// Who somebody is comes from the account the process runs as. That is asserted by the
// operating system, not authenticated by HDP: this stops a person from approving their own
// work by habit or by mistake, not someone who controls two accounts.
import { HdpError, type Id, type Risk } from '../../core/contracts/index.ts';
import type { HarnessConfig } from '../configuration/index.ts';

export type SeparatedDecision = HarnessConfig['governance']['separationOfDuties']['decisions'][number];

const RISKS: readonly Risk[] = ['low', 'medium', 'high', 'critical'];

const WHAT: Record<SeparatedDecision, string> = {
  delivery: 'approving the result of a run',
  'change-set': 'approving a change set',
  'skill-promotion': 'promoting a skill',
  'harness-promotion': 'promoting a change to the harness',
};

/**
 * Refuses a decision taken by one of the people who produced what is decided on, when the
 * workspace requires a second person for that kind of decision.
 */
export function requireSecondPerson(
  config: HarnessConfig,
  decision: SeparatedDecision,
  decidedBy: Id,
  producers: { id: Id | undefined; did: string }[],
  context: { risk?: Risk } = {},
): void {
  const rule = config.governance.separationOfDuties;
  if (!rule.decisions.includes(decision)) return;
  if (
    decision === 'delivery' &&
    context.risk &&
    RISKS.indexOf(context.risk) < RISKS.indexOf(rule.deliveryFromRisk)
  )
    return;
  const own = producers.filter((producer) => producer.id === decidedBy);
  if (own.length === 0) return;
  throw new HdpError(
    'governance-rejected',
    `${WHAT[decision]} needs a second person: ${decidedBy} ${own.map((producer) => producer.did).join(' and ')}`,
    {
      issues: [`governance.separationOfDuties.decisions includes "${decision}"`],
      suggestedAction: 'somebody else, with their own account, takes this decision',
    },
  );
}
