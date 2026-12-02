// Compatibility Matrix (spec §17.4): each known consumer against each version of a contract
// that will coexist with it. A cell names the exact content on both sides. `unknown` is a
// result of its own and is never read as `passed`.
import type {
  CompatibilityCell,
  CompatibilityStatus,
  ContractChange,
  Digest,
  Id,
} from '../../core/contracts/index.ts';
import { operationKey, parseOpenApi } from './openapi-diff.ts';

export interface ContractVersion {
  version: string;
  digest: Digest;
  text: string;
}

export interface ConsumerSide {
  component: Id;
  repositoryId: Id;
  /** Exact content: a commit and tree digest. */
  ref: string;
  /** Whether this content is part of the change being delivered. */
  changed: boolean;
  /** Source files of the consumer, or undefined when it could not be read. */
  files?: { path: string; text: string }[];
  unreadableReason?: string;
}

/**
 * Operations of a contract a consumer refers to, found lexically: a path of the contract
 * written as a string in its sources, with any expression in place of a path parameter.
 * The method is not established, so every method of a matched path counts as used.
 */
export function findUsage(paths: string[], files: { path: string; text: string }[]): Map<string, string[]> {
  const usage = new Map<string, string[]>();
  for (const path of [...new Set(paths)].sort()) {
    const pattern = new RegExp(
      `${path
        .split(/(\{[^}]+\})/)
        .map((part) =>
          part.startsWith('{') ? '[^/\'"`\\s?#]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        )
        .join('')}(?=['"\`?#]|$)`,
      'm',
    );
    const where = files.filter((file) => pattern.test(file.text)).map((file) => file.path);
    if (where.length > 0) usage.set(path, where.sort());
  }
  return usage;
}

const pathOf = (location: string) => location.split(' ')[1] ?? location;

export interface MatrixInput {
  contractId: Id;
  baseline: ContractVersion;
  candidate: ContractVersion;
  /** Differences from baseline to candidate. Empty when the contract did not change. */
  changes: ContractChange[];
  consumers: ConsumerSide[];
}

export function buildMatrix(input: MatrixInput): CompatibilityCell[] {
  const contractChanged = input.baseline.digest !== input.candidate.digest;
  const pathsOf = (text: string) => {
    try {
      return [...new Set(parseOpenApi(text).operations.map((operation) => operation.path))];
    } catch {
      return undefined;
    }
  };
  const operationsOf = (text: string) => {
    try {
      return parseOpenApi(text).operations.map(operationKey);
    } catch {
      return [];
    }
  };
  const baselinePaths = pathsOf(input.baseline.text);
  const candidatePaths = pathsOf(input.candidate.text);
  const allPaths = [...new Set([...(baselinePaths ?? []), ...(candidatePaths ?? [])])];
  const breaking = input.changes.filter((change) => change.class === 'breaking');
  const uncertain = input.changes.filter((change) => change.class === 'unknown');
  const cells: CompatibilityCell[] = [];

  for (const consumer of [...input.consumers].sort((a, b) => a.component.localeCompare(b.component))) {
    const usage = consumer.files ? findUsage(allPaths, consumer.files) : undefined;
    const used = usage ? [...usage.keys()] : [];
    const describe = (paths: string[]) => paths.join(', ');
    const cell = (
      version: ContractVersion,
      status: CompatibilityStatus,
      reasons: string[],
    ): CompatibilityCell => ({
      contractId: input.contractId,
      consumer: consumer.component,
      consumerRepositoryId: consumer.repositoryId,
      consumerRef: consumer.ref,
      contractVersion: version.version,
      contractDigest: version.digest,
      status,
      reasons,
    });

    // ---- against the candidate version of the contract ----
    if (contractChanged || consumer.changed) {
      if (!candidatePaths) {
        cells.push(cell(input.candidate, 'unknown', ['the candidate contract could not be read']));
      } else if (breaking.length === 0 && uncertain.length === 0 && !consumer.changed) {
        cells.push(
          cell(input.candidate, 'passed', [
            contractChanged
              ? 'the contract changed without any breaking or unclassified difference'
              : 'the contract did not change',
          ]),
        );
      } else if (!usage) {
        cells.push(
          cell(input.candidate, 'unknown', [
            `what ${consumer.component} uses could not be read${consumer.unreadableReason ? `: ${consumer.unreadableReason}` : ''}`,
          ]),
        );
      } else if (used.length === 0) {
        cells.push(
          cell(input.candidate, 'unknown', [
            `${consumer.component} is a known consumer but no use of the contract was found in its sources`,
          ]),
        );
      } else {
        const missing = used.filter((path) => !candidatePaths.includes(path));
        const broken = breaking.filter((change) => used.includes(pathOf(change.location)));
        const doubtful = uncertain.filter(
          (change) => change.location === '(document)' || used.includes(pathOf(change.location)),
        );
        if (broken.length > 0 || missing.length > 0) {
          cells.push(
            cell(input.candidate, 'incompatible', [
              ...broken.map((change) => change.message),
              ...missing
                .filter((path) => !broken.some((change) => pathOf(change.location) === path))
                .map((path) => `uses ${path}, which this version does not define`),
            ]),
          );
        } else if (doubtful.length > 0) {
          cells.push(
            cell(
              input.candidate,
              'unknown',
              doubtful.map((change) => change.message),
            ),
          );
        } else {
          cells.push(
            cell(input.candidate, 'passed', [
              `uses ${describe(used)}; no breaking or unclassified difference affects them (static comparison, method not established)`,
            ]),
          );
        }
      }
    }

    // ---- a changed consumer against the version of the contract that exists today ----
    if (consumer.changed && contractChanged) {
      if (!baselinePaths || !usage) {
        cells.push(
          cell(input.baseline, 'unknown', ['the baseline contract or the consumer could not be read']),
        );
      } else {
        const ahead = used.filter((path) => !baselinePaths.includes(path));
        const added = new Set(
          operationsOf(input.candidate.text).filter(
            (key) => !operationsOf(input.baseline.text).includes(key),
          ),
        );
        const newOperations = used.filter((path) => [...added].some((key) => pathOf(key) === path));
        cells.push(
          ahead.length > 0
            ? cell(input.baseline, 'incompatible', [
                `uses ${describe(ahead)}, which only the new version defines: the provider must be released first`,
              ])
            : newOperations.length > 0
              ? cell(input.baseline, 'unknown', [
                  `uses ${describe(newOperations)}, which gained operations in the new version; whether it calls them is not established`,
                ])
              : cell(input.baseline, 'passed', [
                  `uses ${describe(used) || 'nothing new'}; all of it exists in the version deployed today (static comparison)`,
                ]),
        );
      }
    }
  }
  return cells;
}

/** Renders the matrix as rows of consumers and columns of contract versions. */
export function matrixTable(cells: CompatibilityCell[]): {
  consumers: string[];
  versions: string[];
  rows: string[][];
} {
  const versions = [
    ...new Set(
      cells.map((cell) => `${cell.contractId}@${cell.contractVersion} ${cell.contractDigest.slice(7, 15)}`),
    ),
  ];
  const consumers = [...new Set(cells.map((cell) => cell.consumer))];
  const rows = consumers.map((consumer) =>
    versions.map(
      (version) =>
        cells.find(
          (cell) =>
            cell.consumer === consumer &&
            `${cell.contractId}@${cell.contractVersion} ${cell.contractDigest.slice(7, 15)}` === version,
        )?.status ?? '-',
    ),
  );
  return { consumers, versions, rows };
}
