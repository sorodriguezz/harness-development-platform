// Deterministic task classification (spec §13.2, §13.3, §16.7). It runs without any model,
// so a T0 task really costs zero inferences. Complexity (T), repository scope (R) and risk
// are computed independently: many repositories do not make a task complex, and a small
// change can be critical.
import type {
  ClassificationInput,
  ComplexityTier,
  EngineeringTaskAssessment,
  FreshnessRequirement,
  RepositoryScope,
  RepositoryScopeTier,
  Risk,
  TaskCategory,
  TaskClassifier,
} from '../../core/contracts/index.ts';

export type TierBudgets = Record<ComplexityTier, { initialTokens: number }>;

/** Ordered: the first matching rule wins, so specific intents precede generic ones. */
const CATEGORY_RULES: { category: TaskCategory; pattern: RegExp }[] = [
  {
    category: 'incident-analysis',
    pattern: /\b(incident|outage|postmortem|incidente|ca[ií]da en producci[oó]n)\b/i,
  },
  {
    category: 'security',
    pattern:
      /\b(vulnerab\w*|cve-\d+|security|seguridad|authn?|authoriz\w*|autoriz\w*|autentic\w*|permission|permiso|secret|xss|injection|inyecci[oó]n)\b/i,
  },
  {
    category: 'migration',
    pattern:
      /\b(migrat\w*|migra\w*|upgrade|actualiz\w* (la |el )?(dependenc|librer|framework|versi)\w*|bump)\b/i,
  },
  {
    category: 'maintenance-batch',
    pattern: /\b(all|every|todos los|cada uno de los|across) (the )?(repos|repositor\w+)\b/i,
  },
  {
    category: 'database',
    pattern: /\b(schema|esquema|index|[ií]ndice|sql|query|consulta|tabla|table|database|base de datos)\b/i,
  },
  {
    category: 'performance',
    pattern: /\b(performance|rendimiento|latenc\w+|optimi[sz]\w*|slow|lent[oa]|throughput)\b/i,
  },
  {
    category: 'infrastructure',
    pattern: /\b(ci\/cd|pipeline|docker\w*|kubernetes|helm|terraform|deploy\w*|desplieg\w*|infra\w*)\b/i,
  },
  {
    category: 'architecture',
    pattern: /\b(architect\w*|arquitect\w*|design the|dise[nñ]a(r)? (la|el|una?)|adr)\b/i,
  },
  {
    category: 'integration',
    pattern:
      /\b(integrat\w*|integra\w*|webhook|api externa|external api|event(o)?s?|kafka|contract|contrato|endpoint)\b/i,
  },
  {
    category: 'debugging',
    pattern:
      /\b(debug\w*|depur\w*|investiga\w*|investigat\w*|why does|por qu[eé]|root cause|causa ra[ií]z|flaky|race condition|condici[oó]n de carrera)\b/i,
  },
  {
    category: 'bugfix',
    pattern:
      /\b(fix\w*|bug|corrig\w*|correg\w*|arregl\w*|error|fall[ao]|defect\w*|regression|regresi[oó]n)\b/i,
  },
  {
    category: 'refactoring',
    pattern:
      /\b(refactor\w*|restructur\w*|reestructur\w*|extract\w*|extra(e|er)|clean ?up|simplif\w*|dedupl\w*)\b/i,
  },
  { category: 'testing', pattern: /\b(tests?|testing|prueba(s)?|coverage|cobertura|spec)\b/i },
  { category: 'code-review', pattern: /\b(review\w*|revisa\w*|audit\w*)\b/i },
  { category: 'documentation', pattern: /\b(document\w*|readme|docs?|changelog|comentario)\b/i },
  {
    category: 'project-generation',
    pattern: /\b(new project|nuevo proyecto|scaffold\w*|bootstrap|from scratch|desde cero)\b/i,
  },
  {
    category: 'code-explanation',
    pattern: /\b(explain\w*|explica\w*|what does|qu[eé] hace|c[oó]mo funciona|how does)\b/i,
  },
  {
    category: 'repository-navigation',
    pattern:
      /\b(find|where is|d[oó]nde est[aá]|encuentra|locate|who (calls|uses)|qui[eé]n (llama|usa)|consumers? of|consumidores de)\b/i,
  },
  {
    category: 'micro-edit',
    pattern:
      /\b(rename\w*|renombr\w*|typo|constant\w*|change the (name|value)|cambia(r)? el (nombre|valor))\b/i,
  },
  {
    category: 'feature-development',
    pattern:
      /\b(add\w*|agreg\w*|a[nñ]ad\w*|implement\w*|support\w*|soport\w*|feature|funcionalidad|permit\w*|allow\w*)\b/i,
  },
  {
    category: 'code-generation',
    pattern: /\b(create\w*|crea\w*|generate\w*|genera\w*|write\w*|escrib\w*)\b/i,
  },
];

const BASE_TIER: Record<TaskCategory, ComplexityTier> = {
  'deterministic-operation': 0,
  'code-explanation': 1,
  'repository-navigation': 1,
  'micro-edit': 1,
  'code-generation': 2,
  bugfix: 2,
  testing: 2,
  'code-review': 2,
  documentation: 2,
  'maintenance-batch': 2,
  debugging: 3,
  'feature-development': 3,
  refactoring: 3,
  database: 3,
  integration: 3,
  performance: 3,
  infrastructure: 3,
  'harness-development': 3,
  security: 3,
  architecture: 4,
  'incident-analysis': 4,
  migration: 5,
  'project-generation': 5,
};

const BASE_RISK: Partial<Record<TaskCategory, Risk>> = {
  security: 'high',
  migration: 'high',
  database: 'medium',
  integration: 'medium',
  infrastructure: 'medium',
  'incident-analysis': 'medium',
  architecture: 'medium',
  'feature-development': 'medium',
};

const HIGH_RISK =
  /\b(auth\w*|autoriz\w*|autentic\w*|payment|pago|billing|facturaci[oó]n|production|producci[oó]n|delete|drop|borra\w*|elimina\w*|breaking|incompatible|public (api|contract)|contrato p[uú]blico|migraci[oó]n de datos|data migration|secret|credential\w*)\b/i;
const TECHNOLOGY =
  /\b(dependenc\w*|librar\w*|librer\w*|package|paquete|version|versi[oó]n|upgrade|framework|sdk)\b/i;

const RISK_ORDER: Risk[] = ['low', 'medium', 'high', 'critical'];

export function maxRisk(a: Risk, b: Risk): Risk {
  return RISK_ORDER[Math.max(RISK_ORDER.indexOf(a), RISK_ORDER.indexOf(b))] ?? a;
}

/** R tier from the independent read / write / verify sets. */
export function repositoryScopeTier(
  scope: RepositoryScope,
  systemCount: number,
  repetitive: boolean,
): RepositoryScopeTier {
  const write = new Set(scope.write);
  const touched = new Set([...scope.read, ...scope.write, ...scope.verify]);
  if (touched.size === 0) return 0;
  if (systemCount > 1) return 5;
  if (repetitive && write.size > 1) return 4;
  if (write.size > 1) return 3;
  // One repository is edited (or none), but others must be consulted or verified.
  if (touched.size > 1) return 2;
  return 1;
}

export class RuleBasedClassifier implements TaskClassifier {
  readonly #tiers: TierBudgets;

  constructor(tiers: TierBudgets) {
    this.#tiers = tiers;
  }

  classify(input: ClassificationInput): EngineeringTaskAssessment {
    const matched = CATEGORY_RULES.find((rule) => rule.pattern.test(input.objective))?.category;
    let category: TaskCategory;
    let confidence: number;
    if (input.deterministic) {
      // The caller states a deterministic tool solves it: no model is needed, not even to classify.
      category = input.category ?? 'deterministic-operation';
      confidence = 0.95;
    } else if (input.category) {
      category = input.category;
      confidence = 0.9;
    } else if (matched) {
      category = matched;
      confidence = 0.7;
    } else {
      category = 'feature-development';
      confidence = 0.3;
    }

    const repetitive = input.repetitive ?? category === 'maintenance-batch';
    const scopeTier = repositoryScopeTier(input.scope, input.systemIds.length, repetitive);
    const tier: ComplexityTier = input.deterministic ? 0 : BASE_TIER[category];

    let risk: Risk = BASE_RISK[category] ?? 'low';
    if (HIGH_RISK.test(input.objective)) risk = maxRisk(risk, 'high');
    // A provider change that others consume is risky even when it is technically small.
    if (
      scopeTier === 2 &&
      input.scope.write.length > 0 &&
      (category === 'integration' || category === 'migration')
    ) {
      risk = maxRisk(risk, 'high');
    }
    if (scopeTier === 5) risk = maxRisk(risk, 'high');
    if (input.risk) risk = input.risk;

    const requiredVerification: string[] = [];
    if (input.scope.write.length > 0) requiredVerification.push('repository-checks');
    if (scopeTier >= 2 && input.scope.write.length > 0) requiredVerification.push('contract-checks');
    if (scopeTier >= 3) requiredVerification.push('integration-checks');

    // Without a system graph (MVP 3), consumers outside the declared scope are unknown.
    const unknownDependencies =
      input.scope.write.length > 0
        ? ['consumers outside the declared scope: no system graph yet (coverage: none)']
        : [];

    let freshnessRequirement: FreshnessRequirement = 'local-only';
    if (TECHNOLOGY.test(input.objective) || category === 'migration')
      freshnessRequirement = 'fresh-before-execution';

    const estimatedTotalTokens = this.#tiers[tier].initialTokens;
    return {
      category,
      tier,
      repositoryScopeTier: scopeTier,
      complexity: tier / 6,
      uncertainty: Number((1 - confidence).toFixed(2)),
      risk,
      scope: input.scope,
      affectedComponents: [],
      affectedContracts: [],
      unknownDependencies,
      requiredCapabilities: tier === 0 ? ['deterministic-tool'] : ['inference'],
      requiredVerification,
      estimatedContextTokens: Math.round(estimatedTotalTokens / 4),
      estimatedTotalTokens,
      freshnessRequirement,
      confidence,
      classificationSource: 'rule',
    };
  }
}
