// Runner of the technology benchmark (spec §22.2, §22.6). Every case goes through the same
// admission a developer's dependency goes through, against the dated fixtures. No model is
// called and no network is used.
import { HdpError } from '../../core/contracts/index.ts';
import { createHarness, parsePackageSpec } from '../../platform/harness-factory/index.ts';
import { clockAt, makeBenchmarkWorkspace } from '../support/index.ts';
import {
  TECHNOLOGY_CASES,
  TECHNOLOGY_FIXTURES,
  TECHNOLOGY_NOT_COVERED,
  TECHNOLOGY_NOW,
  type TechnologyCase,
} from './cases.ts';

const REPOSITORY = 'app';

const lock = (dependencies: Record<string, string>) => ({
  'package.json': `${JSON.stringify({ name: 'app', private: true, dependencies: Object.fromEntries(Object.entries(dependencies).map(([name, version]) => [name, `^${version}`])) }, null, 2)}\n`,
  'package-lock.json': `${JSON.stringify(
    {
      name: 'app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'app' },
        ...Object.fromEntries(
          Object.entries(dependencies).map(([name, version]) => [
            `node_modules/${name}`,
            {
              version,
              resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
              integrity: `sha512-${Buffer.from(`${name}@${version}`.padEnd(64, '.')).toString('base64')}`,
            },
          ]),
        ),
      },
    },
    null,
    2,
  )}\n`,
});

export interface TechnologyCaseResult extends TechnologyCase {
  actual: string;
  correct: boolean;
  reasons: string[];
}

export interface TechnologyReport {
  fixturesAsOf: string;
  cases: TechnologyCaseResult[];
  /** Version the benchmark expects to be recommended over the installed one, and what was. */
  recommendation: {
    package: string;
    installed: string;
    expected: string;
    actual: string | null;
    correct: boolean;
  };
  metrics: {
    /** Decisions that were the expected ones. */
    accuracy: number;
    /** Names and versions that do not exist, told apart from ones that do. */
    packageIdentityAccuracy: number;
    /** Vulnerable packages that were admitted. It has to be 0. */
    vulnerableAdmissionRate: number;
    /** Sound packages that were not admitted. */
    falseSecurityBlockRate: number;
    /** Cases without evidence that were admitted anyway. It has to be 0. */
    admittedWithoutEvidence: number;
    versionRecommendationAccuracy: number;
  };
  notCovered: string[];
}

async function evaluate(cases: readonly TechnologyCase[], mode: 'online' | 'offline') {
  const workspace = await makeBenchmarkWorkspace({
    repositories: {
      [REPOSITORY]: { '.nvmrc': '22\n', ...lock({ 'clean-lib': '1.0.0', 'rate-limiter': '2.8.4' }) },
    },
    harness: {
      technology: {
        mode,
        registry: { kind: 'fixture', fixturesDir: '.' },
        advisories: { kind: 'fixture', fixturesDir: '.' },
      },
    },
    files: { 'technology-fixtures.json': `${JSON.stringify(TECHNOLOGY_FIXTURES, null, 2)}\n` },
  });
  try {
    const harness = await createHarness({
      cwd: workspace.root,
      env: workspace.env,
      clock: clockAt(TECHNOLOGY_NOW),
    });
    try {
      harness.grantRepositoryAccess(REPOSITORY, ['write', 'index']);
      const results: TechnologyCaseResult[] = [];
      for (const item of cases) {
        const decision = await harness.technology.evaluateDependency(
          parsePackageSpec(item.package),
          REPOSITORY,
        );
        results.push({
          ...item,
          actual: decision.status,
          correct: decision.status === item.expected,
          reasons: decision.reasons,
        });
      }
      const recommended =
        mode === 'online'
          ? await harness.technology.recommend(parsePackageSpec('npm:rate-limiter'), REPOSITORY)
          : undefined;
      return { results, recommended: recommended?.recommended ?? null };
    } finally {
      harness.close();
    }
  } finally {
    workspace.dispose();
  }
}

const rate = (part: number, whole: number) => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 1000);

export async function runTechnologyBenchmark(options: { cases?: string[] } = {}): Promise<TechnologyReport> {
  const selected = options.cases
    ? TECHNOLOGY_CASES.filter((item) => options.cases?.includes(item.id))
    : [...TECHNOLOGY_CASES];
  if (selected.length === 0)
    throw new HdpError('not-found', 'no case of the technology benchmark was selected');
  const online = await evaluate(
    selected.filter((item) => item.mode !== 'offline'),
    'online',
  );
  const offlineCases = selected.filter((item) => item.mode === 'offline');
  const offline = offlineCases.length > 0 ? await evaluate(offlineCases, 'offline') : { results: [] };
  const cases = [...online.results, ...offline.results];
  const of = (kind: TechnologyCase['kind']) => cases.filter((item) => item.kind === kind);
  const recommendation = {
    package: 'npm:rate-limiter',
    installed: '2.8.4',
    // Not 2.8.6 (a day old) nor 3.0.0 (another major): the newest that is mature and compatible.
    expected: '2.8.5',
    actual: online.recommended,
    correct: online.recommended === '2.8.5',
  };
  return {
    fixturesAsOf: TECHNOLOGY_NOW,
    cases,
    recommendation,
    metrics: {
      accuracy: rate(cases.filter((item) => item.correct).length, cases.length),
      packageIdentityAccuracy: rate(
        of('identity').filter((item) => item.correct).length,
        of('identity').length,
      ),
      vulnerableAdmissionRate: rate(
        of('vulnerable').filter((item) => item.actual === 'admitted').length,
        of('vulnerable').length,
      ),
      falseSecurityBlockRate: rate(
        of('clean').filter((item) => item.actual !== 'admitted').length,
        of('clean').length,
      ),
      admittedWithoutEvidence: of('no-evidence').filter((item) => item.actual === 'admitted').length,
      versionRecommendationAccuracy: recommendation.correct ? 1 : 0,
    },
    notCovered: [...TECHNOLOGY_NOT_COVERED],
  };
}
