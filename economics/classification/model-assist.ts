// Optional model refinement of a low-confidence classification (spec §13.3, third step of
// the staged classification). Its cost belongs to the task's provisional budget and it can
// never lower the risk the rules established, nor produce T0: an inference was used.
import { z } from 'zod';
import {
  type ComplexityTier,
  type EngineeringTaskAssessment,
  TASK_CATEGORIES,
  type TaskCategory,
} from '../../core/contracts/index.ts';
import { maxRisk, type TierBudgets } from './classifier.ts';

export const CLASSIFICATION_SYSTEM_PROMPT = [
  'You classify software engineering tasks. Reply with only one JSON object and nothing else:',
  '{"category": <one of the categories>, "tier": <integer 1-6>, "risk": "low"|"medium"|"high"|"critical"}',
  `Categories: ${TASK_CATEGORIES.filter((category) => category !== 'deterministic-operation').join(', ')}.`,
  'Tier: 1 query or micro change, 2 localized change, 3 moderate feature or debugging,',
  '4 complex across modules, 5 architecture or migration, 6 extensive initiative.',
  'Risk is independent of tier: a small change to authorization is high risk.',
].join('\n');

const replySchema = z.object({
  category: z.enum(TASK_CATEGORIES),
  tier: z.number().int().min(1).max(6),
  risk: z.enum(['low', 'medium', 'high', 'critical']),
});

export function parseClassificationReply(text: string): z.infer<typeof replySchema> | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = replySchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function mergeModelClassification(
  rule: EngineeringTaskAssessment,
  reply: { category: TaskCategory; tier: number; risk: EngineeringTaskAssessment['risk'] },
  tiers: TierBudgets,
): EngineeringTaskAssessment {
  const tier = reply.tier as ComplexityTier;
  const estimatedTotalTokens = tiers[tier].initialTokens;
  return {
    ...rule,
    category: reply.category,
    tier,
    complexity: tier / 6,
    risk: maxRisk(rule.risk, reply.risk),
    requiredCapabilities: ['inference'],
    estimatedTotalTokens,
    estimatedContextTokens: Math.round(estimatedTotalTokens / 4),
    confidence: 0.8,
    uncertainty: 0.2,
    classificationSource: 'lightweight-model',
  };
}
