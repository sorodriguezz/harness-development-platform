// Dataset Builder (spec §11.2, step 4). Splits experiences into train, validation and
// holdout by scenario, never by run: every run of the same specification on the same
// repositories lands in the same split, so that what a candidate is judged on was not seen
// while it was written. Failed and correct cases are both kept.
import { createHash } from 'node:crypto';
import { digestOf, type ExperienceRef, HdpError } from '../../core/contracts/index.ts';
import { NOT_ABOUT_SKILLS, scenarioKey } from '../experience/index.ts';

export interface DatasetOptions {
  /** Changes which scenarios go where; the same seed gives the same split. */
  seed: string;
  holdoutRatio: number;
  validationRatio: number;
  minHoldout: number;
  minTrain: number;
}

export interface Scenario {
  key: string;
  /** Runs of the scenario, oldest first. A replay uses the first: its commits and specification. */
  runs: ExperienceRef[];
}

export interface Dataset {
  digest: string;
  train: Scenario[];
  validation: Scenario[];
  holdout: Scenario[];
  /** Experiences left out, and why. They are counted, not hidden. */
  excluded: { memoryId: string; reason: string }[];
}

const order = (seed: string, key: string) => createHash('sha256').update(`${seed}\n${key}`).digest('hex');

/** Experiences that say something about a skill, grouped by scenario. */
export function groupScenarios(experiences: ExperienceRef[]): {
  scenarios: Scenario[];
  excluded: Dataset['excluded'];
} {
  const excluded: Dataset['excluded'] = [];
  const groups = new Map<string, ExperienceRef[]>();
  const seen = new Set<string>();
  for (const item of experiences) {
    const { experience } = item;
    if (NOT_ABOUT_SKILLS.includes(experience.diagnosis.cause)) {
      excluded.push({
        memoryId: item.memoryId,
        reason: `attributed to ${experience.diagnosis.cause}: ${experience.diagnosis.basis}`,
      });
      continue;
    }
    // The same run recorded twice is one experience.
    if (seen.has(experience.runId)) {
      excluded.push({ memoryId: item.memoryId, reason: `duplicate of run ${experience.runId}` });
      continue;
    }
    seen.add(experience.runId);
    const key = scenarioKey(experience);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return {
    scenarios: [...groups.entries()]
      .map(([key, runs]) => ({ key, runs }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    excluded,
  };
}

/**
 * Splits scenarios. The holdout is filled first: without enough independent scenarios to
 * judge a candidate there is no dataset, rather than one that trains on everything.
 */
export function buildDataset(experiences: ExperienceRef[], options: DatasetOptions): Dataset {
  const { scenarios, excluded } = groupScenarios(experiences);
  const ordered = [...scenarios].sort((a, b) =>
    order(options.seed, a.key).localeCompare(order(options.seed, b.key)),
  );
  const holdoutSize = Math.max(options.minHoldout, Math.round(ordered.length * options.holdoutRatio));
  const validationSize = Math.round(ordered.length * options.validationRatio);
  const trainSize = ordered.length - holdoutSize - validationSize;
  if (trainSize < options.minTrain)
    throw new HdpError(
      'conflict',
      `not enough independent scenarios: ${ordered.length} found, ${options.minTrain} needed to train and ${holdoutSize} to hold out`,
      {
        issues: [
          `${experiences.length} experience(s) authorized, ${excluded.length} left out`,
          ...excluded.map((item) => `${item.memoryId}: ${item.reason}`),
        ],
        suggestedAction: 'run more tasks where learning is allowed, then `hdp learning collect`',
      },
    );
  const holdout = ordered.slice(0, holdoutSize);
  const validation = ordered.slice(holdoutSize, holdoutSize + validationSize);
  const train = ordered.slice(holdoutSize + validationSize);
  const dataset = {
    train,
    validation,
    holdout,
    excluded,
    digest: digestOf(
      JSON.stringify(
        [train, validation, holdout].map((split) =>
          split.map((scenario) => [scenario.key, scenario.runs.map((run) => run.experience.runId)]),
        ),
      ),
    ),
  };
  assertDisjoint(dataset);
  return dataset;
}

/** Fails when a scenario, or a run, appears in more than one split. */
export function assertDisjoint(dataset: Pick<Dataset, 'train' | 'validation' | 'holdout'>): void {
  const where = new Map<string, string>();
  const problems: string[] = [];
  for (const [name, split] of Object.entries({
    train: dataset.train,
    validation: dataset.validation,
    holdout: dataset.holdout,
  })) {
    for (const scenario of split) {
      for (const id of [
        `scenario ${scenario.key}`,
        ...scenario.runs.map((run) => `run ${run.experience.runId}`),
      ]) {
        const other = where.get(id);
        if (other && other !== name) problems.push(`${id} is in ${other} and in ${name}`);
        where.set(id, name);
      }
      // A run filed under another scenario's key would smuggle that scenario across splits.
      for (const run of scenario.runs)
        if (scenarioKey(run.experience) !== scenario.key)
          problems.push(`run ${run.experience.runId} does not belong to scenario ${scenario.key}`);
    }
  }
  if (problems.length > 0)
    throw new HdpError('governance-rejected', 'the dataset mixes training and evaluation', {
      issues: [...new Set(problems)],
    });
}
