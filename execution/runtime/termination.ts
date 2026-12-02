// Termination Controller (spec §13.6). A loop continues only while there is evidence of
// progress. It stops on verification, on a verifier that cannot run, on the same failure
// repeating, on oscillation, on no change, and on the repair limit — never "because budget
// is left".
import {
  type AttemptRecord,
  type Digest,
  digestOfValue,
  type PolicyResult,
  type StopReason,
  type VerificationReport,
} from '../../core/contracts/index.ts';

export interface TerminationLimits {
  maxRepairs: number;
  /** Times the same set of findings may repeat before the run stops or escalates. */
  maxRepeatedFailures: number;
  /** Whether a stronger model may be tried once, as pre-authorized in configuration. */
  escalationAvailable: boolean;
}

export type TerminationDecision =
  | { action: 'stop'; reason: 'verified' }
  | { action: 'repair' }
  | { action: 'escalate'; because: StopReason; detail: string }
  | { action: 'block'; reason: StopReason; detail: string };

/** Findings that block, reduced to what identifies the failure (not its incidental text). */
export function findingsFingerprint(results: PolicyResult[]): { fingerprint: Digest; count: number } {
  const blocking = results
    .filter((result) => result.mandatory && (result.status === 'failed' || result.status === 'error'))
    .flatMap((result) =>
      result.findings.length > 0
        ? result.findings.map((finding) => [
            result.policyId,
            result.repositoryId ?? '',
            finding.file ?? '',
            finding.line ?? 0,
            finding.message,
            failureSignature(finding.actual),
          ])
        : [[result.policyId, result.repositoryId ?? '', '', 0, result.status, '']],
    )
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return { fingerprint: digestOfValue(blocking), count: blocking.length };
}

/**
 * What failed, without what varies between runs. From a check's output it keeps the lines
 * that name failures and drops numbers (durations, counts, line numbers of temporary paths),
 * so two runs with the same failing tests compare equal and a different set does not.
 */
export function failureSignature(output: string | undefined): string {
  return failureLines(output)
    .map((line) =>
      line
        .replace(/\(?[\d.]+\s*m?s\)?/g, '')
        .replace(/\d+/g, '#')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((line, index, all) => all.indexOf(line) === index)
    .sort()
    .join('\n');
}

/** The lines of a check's output that name a failure, as they were printed, without repeats. */
export function failureLines(output: string | undefined): string[] {
  if (!output) return [];
  return output
    .split('\n')
    .filter((line) => /^\s*(✖|✗|×|not ok\b|FAIL\b|FAILED\b|Error\b|\w*Error:|error\b)/.test(line))
    .map((line) => line.trim())
    .filter((line, index, all) => all.indexOf(line) === index);
}

export function decide(
  history: AttemptRecord[],
  report: VerificationReport,
  limits: TerminationLimits,
): TerminationDecision {
  const current = history.at(-1);
  if (!current) return { action: 'block', reason: 'no-progress', detail: 'no attempt was recorded' };
  if (report.status === 'passed') return { action: 'stop', reason: 'verified' };

  // A verifier that could not run says nothing about the code: generating another patch
  // would be noise. This is an environment problem for a person to resolve.
  if (report.status === 'error') {
    const unavailable = report.results
      .filter((result) => result.mandatory && result.status === 'error')
      .map((result) => `${result.policyId}${result.findings[0] ? `: ${result.findings[0].message}` : ''}`);
    return {
      action: 'block',
      reason: 'verification-unavailable',
      detail: `could not be verified — ${unavailable.join('; ')}`,
    };
  }

  const escalateOrBlock = (reason: StopReason, detail: string): TerminationDecision =>
    limits.escalationAvailable
      ? { action: 'escalate', because: reason, detail }
      : { action: 'block', reason, detail };

  const sameCandidate = (a: AttemptRecord, b: AttemptRecord) =>
    JSON.stringify(a.candidates) === JSON.stringify(b.candidates);
  const previous = history.slice(0, -1);
  const last = previous.at(-1);

  if (current.appliedEdits === 0 || (last && sameCandidate(last, current))) {
    return escalateOrBlock('no-progress', `attempt ${current.attempt} changed nothing`);
  }
  // The candidate returned to a state it was already in: A → B → A.
  if (previous.slice(0, -1).some((earlier) => sameCandidate(earlier, current))) {
    return {
      action: 'block',
      reason: 'oscillation',
      detail: `attempt ${current.attempt} returned to an earlier candidate`,
    };
  }
  const repeats = history.filter(
    (attempt) => attempt.findingsFingerprint === current.findingsFingerprint,
  ).length;
  if (repeats > limits.maxRepeatedFailures) {
    return escalateOrBlock(
      'repeated-failure',
      `the same ${current.blockingFindings} finding(s) repeated ${repeats} times`,
    );
  }
  if (history.length > limits.maxRepairs) {
    return {
      action: 'block',
      reason: 'repair-limit',
      detail: `${limits.maxRepairs} repair(s) allowed and all were used`,
    };
  }
  return { action: 'repair' };
}
