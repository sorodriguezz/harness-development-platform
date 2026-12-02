// Production feedback use cases (MVP 12, spec §18.4): an incident becomes a check that shows
// it, then a task whose contract is "that check passes", then a regression test that stays.
//
// HDP never reaches into production: an incident arrives as a report somebody wrote. The
// check a report proposes is run in a disposable copy of the repository, in the sandbox, and
// whether the incident is reproduced or fixed is read from its exit code. Nothing here
// deploys, publishes or changes a repository unless a person asks for the check to be
// written into the working tree.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import {
  type AuthorizationRequest,
  digestOf,
  type EventType,
  HdpError,
  type Id,
  type Incident,
  type Principal,
  redactSecrets,
  type SandboxResult,
} from '../../core/contracts/index.ts';
import type { TaskRecord } from '../../core/tasks/index.ts';
import { parseSpecification } from '../../engineering/specifications/index.ts';
import { PROFILE_PATH, readProfile } from '../../engineering/verification/index.ts';
import { parseIncidentReport, redactReport } from '../../meta-harness/feedback/index.ts';
import { repositoryPath } from '../../systems/workspace/index.ts';
import type { CreateTaskInput, HarnessParts } from './harness.ts';

export interface FeedbackDeps {
  createTask: (input: CreateTaskInput) => Promise<{ task: TaskRecord }>;
}

const REPRODUCTION_TIMEOUT_MS = 120_000;

/** Name of the check of an incident in the quality profile of its repository. */
const profileCheckId = (incident: Incident) =>
  `incident-${incident.externalId}`.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');

export class FeedbackUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #deps: FeedbackDeps;

  constructor(parts: HarnessParts, principal: () => Principal, deps: FeedbackDeps) {
    this.#parts = parts;
    this.#principal = principal;
    this.#deps = deps;
  }

  #require(action: AuthorizationRequest['action'], resource: string): void {
    this.#parts.kernel.require({
      principal: this.#principal(),
      action,
      resource,
      context: { workspaceId: this.#parts.workspace.id },
    });
  }

  #event(type: EventType, payload: Record<string, unknown>): void {
    const { journal, workspace, user } = this.#parts;
    journal.append({ type, workspaceId: workspace.id, principalId: user, payload });
  }

  /**
   * Keeps an incident from a report. What looks like a credential is removed from what is
   * kept; a proposed check that carries one is refused, since it cannot be redacted and
   * still be the check. Importing the same incident again returns the one on record.
   */
  import(raw: unknown, options: { source?: string; baseDir?: string } = {}) {
    const { workspace, incidents, registry, artifacts, user } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    const source = options.source ?? 'the report';
    const report = parseIncidentReport(raw, source);
    const component = report.component
      ? workspace.manifest.components.find((item) => item.id === report.component)
      : undefined;
    if (report.component && !component)
      throw new HdpError(
        'not-found',
        `${source} names component ${report.component}, which workspace.yaml does not have`,
      );
    const repositoryId = report.repository ?? component?.repository;
    if (repositoryId) registry.get(workspace.id, repositoryId);

    let proposed: Incident['proposed'];
    if (report.reproduction) {
      if (!repositoryId)
        throw new HdpError(
          'invalid-config',
          `${source} proposes a check and names no repository or component to run it in`,
        );
      const { reproduction } = report;
      let content = reproduction.content;
      if (content === undefined) {
        const base = resolve(options.baseDir ?? '.');
        const path = resolve(base, reproduction.file ?? '');
        const inside = relative(base, path);
        if (inside.startsWith('..') || isAbsolute(inside) || !existsSync(path))
          throw new HdpError('not-found', `${source}: ${reproduction.file} is not a file next to the report`);
        content = readFileSync(path, 'utf8');
      }
      if (redactSecrets(content).found > 0 || redactSecrets(reproduction.command).found > 0)
        throw new HdpError(
          'governance-rejected',
          `${source}: the proposed check carries what looks like a credential`,
          {
            suggestedAction: 'replace it with a placeholder; a check must not need a production secret',
          },
        );
      proposed = {
        path: reproduction.path,
        command: reproduction.command,
        provides: reproduction.provides,
        contentRef: artifacts.put(content, 'text/plain'),
      };
    }
    const clean = redactReport(report);
    const { incident, created } = incidents.create({
      workspaceId: workspace.id,
      externalId: report.id,
      source: report.source,
      title: clean.title,
      ...(report.component ? { component: report.component } : {}),
      ...(repositoryId ? { repositoryId } : {}),
      severity: report.severity,
      observed: clean.observed,
      hypotheses: clean.hypotheses,
      redactions: clean.redactions,
      ...(proposed ? { proposed } : {}),
      createdBy: user,
    });
    if (created)
      this.#event('incident.imported', {
        incident: incident.id,
        externalId: incident.externalId,
        source: incident.source,
        severity: incident.severity,
        redactions: incident.redactions,
        proposesCheck: Boolean(proposed),
        ...(repositoryId ? { repository: repositoryId } : {}),
      });
    return { incident, created };
  }

  list(): Incident[] {
    const { incidents, workspace } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    return incidents.list(workspace.id);
  }

  show(incidentId: Id): Incident {
    const { incidents, workspace } = this.#parts;
    this.#require('meta.use', `incident:${incidentId}`);
    return incidents.get(workspace.id, incidentId);
  }

  /** What the check printed when it reproduced the incident and when it verified the fix. */
  output(incidentId: Id): { reproduction?: string; fix?: string } {
    const { artifacts } = this.#parts;
    const incident = this.show(incidentId);
    const read = (ref: string | undefined) => {
      const stored = ref ? artifacts.get(ref) : undefined;
      return stored ? Buffer.from(stored).toString('utf8') : undefined;
    };
    const reproduction = read(incident.reproduction?.evidenceRef);
    const fix = read(incident.fix?.evidenceRef);
    return { ...(reproduction ? { reproduction } : {}), ...(fix ? { fix } : {}) };
  }

  #check(incident: Incident): {
    repositoryId: Id;
    root: string;
    path: string;
    command: string;
    content: string;
  } {
    const { workspace, registry, artifacts } = this.#parts;
    const { proposed, repositoryId } = incident;
    if (!proposed || !repositoryId)
      throw new HdpError('conflict', `${incident.id} has no check to run: its report proposed none`, {
        suggestedAction: 'import a report of the incident with a `reproduction`',
      });
    const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
    if (!existsSync(root))
      throw new HdpError(
        'conflict',
        `repository ${repositoryId} is not materialized: there is nothing to run the check on`,
      );
    const stored = artifacts.get(proposed.contentRef);
    if (!stored) throw new HdpError('internal', `the check of ${incident.id} is missing`);
    return {
      repositoryId,
      root,
      path: proposed.path,
      command: proposed.command,
      content: Buffer.from(stored).toString('utf8'),
    };
  }

  /** Runs a command on a disposable copy of the repository as it is now. The copy is removed. */
  async #inCopy(
    root: string,
    command: string,
    prepare: (copy: string) => void,
  ): Promise<{ run: SandboxResult; treeDigest: string; evidenceRef: string }> {
    const { stateDir, repositoryProvider, sandbox, artifacts } = this.#parts;
    const base = join(stateDir, 'incidents');
    mkdirSync(base, { recursive: true });
    const copy = mkdtempSync(join(base, 'copy-'));
    try {
      const { treeDigest } = await repositoryProvider.materialize(root, copy);
      prepare(copy);
      const run = await sandbox.run({ command, cwd: copy, timeoutMs: REPRODUCTION_TIMEOUT_MS });
      if (run.startFailure || run.timedOut || run.exitCode === null)
        throw new HdpError('verification-error', 'the check could not be run to its end', {
          issues: [run.startFailure ?? (run.timedOut ? 'it timed out' : 'it ended without an exit code')],
        });
      const output = redactSecrets(
        `exit: ${run.exitCode}\n--- stdout ---\n${run.stdout}\n--- stderr ---\n${run.stderr}`,
      ).text;
      return { run, treeDigest, evidenceRef: artifacts.put(output) };
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  }

  /**
   * Runs the proposed check on a copy of the repository. A non-zero exit code means the
   * defect shows: the incident is reproduced. Zero means the check does not show it.
   */
  async reproduce(incidentId: Id): Promise<Incident> {
    const { incidents, workspace } = this.#parts;
    const incident = incidents.get(workspace.id, incidentId);
    const check = this.#check(incident);
    // Code that came with a report is executed: the same permission as running a verification.
    this.#require('verification.run', `repository:${check.repositoryId}`);
    if (incident.status === 'fix-verified' || incident.status === 'closed')
      throw new HdpError('conflict', `${incidentId} is ${incident.status}`);
    const { run, evidenceRef } = await this.#inCopy(check.root, check.command, (copy) => {
      const target = join(copy, check.path);
      if (existsSync(target) && readFileSync(target, 'utf8') !== check.content)
        throw new HdpError(
          'conflict',
          `${check.path} already exists in ${check.repositoryId} with other content`,
        );
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, check.content);
    });
    const reproduced = run.exitCode !== 0;
    const updated = incidents.update(workspace.id, incidentId, {
      status: reproduced ? 'reproduced' : 'not-reproduced',
      statusReason: reproduced
        ? `the check ended with exit code ${run.exitCode}`
        : 'the check passes on the repository as it is: it does not show the defect',
      reproduction: {
        path: check.path,
        command: check.command,
        digest: digestOf(check.content),
        exitCode: run.exitCode ?? 0,
        evidenceRef,
      },
    });
    this.#event('incident.status-changed', {
      incident: incidentId,
      status: updated.status,
      exitCode: run.exitCode,
      evidence: evidenceRef,
      isolation: run.isolation,
    });
    return updated;
  }

  /**
   * Adds the check of an incident to the quality profile file of its repository, in the
   * working tree: a proposal. Nothing verifies with it until a person approves the profile.
   */
  #proposeInProfile(incident: Incident, check: { repositoryId: Id; root: string; command: string }): boolean {
    const path = join(check.root, PROFILE_PATH);
    const current = readProfile(check.root);
    if (!current)
      throw new HdpError('conflict', `${check.repositoryId} has no ${PROFILE_PATH} to add the check to`, {
        suggestedAction: `hdp quality init ${check.repositoryId} --write`,
      });
    const id = profileCheckId(incident);
    const existing = current.profile.checks.find((item) => item.id === id);
    if (existing) {
      if (existing.kind === 'command' && existing.command === check.command) return false;
      throw new HdpError('conflict', `${PROFILE_PATH} of ${check.repositoryId} already has another "${id}"`);
    }
    const before = readFileSync(path, 'utf8');
    const document = parseDocument(before);
    document.addIn(
      ['checks'],
      document.createNode({
        id,
        command: check.command,
        provides: [incident.proposed?.provides ?? 'unit'],
      }),
    );
    writeFileSync(path, document.toString());
    try {
      readProfile(check.root);
    } catch (error) {
      // What was there is put back: a proposal never leaves a profile that cannot be read.
      writeFileSync(path, before);
      throw error;
    }
    return true;
  }

  /**
   * Turns a reproduced incident into a task: its acceptance is the check passing, and the
   * check itself is protected so that the fix cannot be to change it. The task starts from a
   * commit, so the check has to be committed first: with `write` it is put in the working
   * tree for a person to review and commit, and the task is created on the next call.
   *
   * With `profile` the check is also proposed as an entry of the quality profile of the
   * repository, so that the task, and every one after it, is verified by it. The profile is
   * a person's to approve; until the defect is fixed every task of the repository fails it.
   */
  async contract(incidentId: Id, options: { write?: boolean; profile?: boolean } = {}) {
    const { incidents, workspace, repositoryProvider, profiles } = this.#parts;
    this.#require('meta.use', `incident:${incidentId}`);
    const incident = incidents.get(workspace.id, incidentId);
    if (incident.status !== 'reproduced' || !incident.reproduction)
      throw new HdpError(
        'governance-rejected',
        `${incidentId} is ${incident.status}: a contract is written from a check that reproduced the incident`,
        { suggestedAction: `hdp incident reproduce ${incidentId}` },
      );
    if (incident.taskId) throw new HdpError('conflict', `${incidentId} already has task ${incident.taskId}`);
    if (options.profile && !options.write)
      throw new HdpError('usage', 'proposing the check for the quality profile changes a file: add --write');
    const check = this.#check(incident);
    const { digest } = incident.reproduction;
    const target = join(check.root, check.path);
    if (existsSync(target) && digestOf(readFileSync(target, 'utf8')) !== digest)
      throw new HdpError(
        'conflict',
        `${check.path} already exists in ${check.repositoryId} with other content`,
      );
    if (!existsSync(target) && !options.write)
      throw new HdpError('conflict', `${check.path} is not in ${check.repositoryId} yet`, {
        issues: ['a task is verified against the check, so the check has to be in the repository'],
        suggestedAction: `hdp incident contract ${incidentId} --write`,
      });
    if (options.write) {
      this.#require('repository.write', `repository:${check.repositoryId}`);
      const checkWritten = !existsSync(target);
      // The profile first: if it cannot take the check, nothing is left half written.
      const profileProposed = options.profile ? this.#proposeInProfile(incident, check) : false;
      if (checkWritten) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, check.content);
      }
      if (checkWritten || profileProposed) {
        this.#event('incident.status-changed', {
          incident: incidentId,
          status: incident.status,
          checkWritten,
          ...(profileProposed ? { profileCheck: profileCheckId(incident) } : {}),
        });
        return {
          incident,
          written: true,
          path: check.path,
          ...(profileProposed ? { profile: { path: PROFILE_PATH, check: profileCheckId(incident) } } : {}),
        };
      }
    }
    const head = await repositoryProvider.head(check.root);
    const committed = head.commitOid
      ? await repositoryProvider.readFileAt(check.root, head.commitOid, check.path)
      : undefined;
    if (committed === undefined || digestOf(committed) !== digest)
      throw new HdpError('conflict', `${check.path} is in ${check.repositoryId} and not committed yet`, {
        issues: ['a task starts from a commit: a check that is not in it would count as deleted'],
        suggestedAction: `review ${check.path}, commit it, and run: hdp incident contract ${incidentId}`,
      });
    // A profile that names the check of the incident is a decision somebody is in the middle
    // of: the task is not created on a profile other than the one the file now describes.
    const proposal = readProfile(check.root);
    const inProfile = proposal?.profile.checks.some((item) => item.id === profileCheckId(incident)) ?? false;
    if (inProfile && profiles.get(workspace.id, check.repositoryId)?.digest !== proposal?.digest)
      throw new HdpError(
        'conflict',
        `${PROFILE_PATH} of ${check.repositoryId} names the check of ${incidentId} and is not approved as it is`,
        {
          issues: ['a task is verified with the approved profile, which does not run that check yet'],
          suggestedAction: `hdp quality approve ${check.repositoryId}`,
        },
      );
    const { task } = await this.#deps.createTask({
      specification: parseSpecification({
        id: `INC-${incident.externalId}`.replace(/[^A-Za-z0-9._-]/g, '-'),
        objective: `Fix the defect behind incident ${incident.externalId}: ${incident.title}`,
        category: 'bugfix',
        acceptance: [
          {
            id: 'AC-1',
            behavior: `The check at ${check.path} passes (${check.command}).`,
            verification: [incident.proposed?.provides ?? 'unit'],
          },
        ],
        scope: { write: [check.repositoryId], verify: [check.repositoryId] },
        protectedPaths: { [check.repositoryId]: [check.path] },
      }),
    });
    const updated = incidents.update(workspace.id, incidentId, { taskId: task.id });
    this.#event('incident.status-changed', {
      incident: incidentId,
      status: updated.status,
      task: task.id,
      verifiedByProfile: inProfile,
    });
    // Whether the task itself is verified by the check, or only `incident verify` judges it.
    return { incident: updated, task, written: false, path: check.path, inProfile };
  }

  /**
   * Runs the check again on the repository as it is now. It has to be the very check that
   * reproduced the incident, in place and unchanged; if it passes, the fix is verified.
   */
  async verifyFix(incidentId: Id): Promise<Incident> {
    const { incidents, workspace } = this.#parts;
    const incident = incidents.get(workspace.id, incidentId);
    const { reproduction } = incident;
    if (!reproduction || incident.status !== 'reproduced')
      throw new HdpError(
        'conflict',
        `${incidentId} is ${incident.status}: there is no reproduction to check a fix against`,
      );
    const check = this.#check(incident);
    this.#require('verification.run', `repository:${check.repositoryId}`);
    const { run, treeDigest, evidenceRef } = await this.#inCopy(check.root, check.command, (copy) => {
      const target = join(copy, check.path);
      if (!existsSync(target) || digestOf(readFileSync(target, 'utf8')) !== reproduction.digest)
        throw new HdpError(
          'governance-rejected',
          `${check.path} is not the check that reproduced ${incidentId}`,
          {
            issues: [existsSync(target) ? 'its content changed' : 'it is not in the repository'],
          },
        );
    });
    const fixed = run.exitCode === 0;
    const updated = incidents.update(workspace.id, incidentId, {
      ...(fixed ? { status: 'fix-verified' as const } : {}),
      statusReason: fixed
        ? 'the check that reproduced it passes'
        : `the check still ends with exit code ${run.exitCode}`,
      ...(fixed ? { fix: { exitCode: 0, evidenceRef, treeDigest } } : {}),
    });
    this.#event('incident.status-changed', {
      incident: incidentId,
      status: updated.status,
      exitCode: run.exitCode,
      evidence: evidenceRef,
    });
    return updated;
  }

  /** A person closes an incident, saying why. */
  close(incidentId: Id, reason: string): Incident {
    const { incidents, workspace } = this.#parts;
    this.#require('meta.use', `incident:${incidentId}`);
    if (!reason.trim()) throw new HdpError('usage', 'closing an incident needs a reason (--reason)');
    incidents.get(workspace.id, incidentId);
    const updated = incidents.update(workspace.id, incidentId, {
      status: 'closed',
      statusReason: reason.trim(),
    });
    this.#event('incident.status-changed', { incident: incidentId, status: 'closed', reason: reason.trim() });
    return updated;
  }
}
