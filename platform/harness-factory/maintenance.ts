// Self-maintenance and audit use cases (MVP 12, spec §18.5 and §24). What has gone stale in
// an installation, what may be removed, a copy of its state that can be gone back to, and an
// audit of the installation against the invariants of the kernel.
//
// Nothing here changes how the harness behaves. Cleaning removes copies and caches only:
// evidence, the journal and the ledger are never touched. The audit reads the state and
// reports each control as passed, failed or not verifiable; what cannot be checked from here
// is said, not assumed.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AuditControl,
  type AuditReport,
  type AuditStatus,
  type AuthorizationRequest,
  type EventType,
  HdpError,
  type Id,
  isBoundary,
  type Principal,
  redactSecrets,
} from '../../core/contracts/index.ts';
import { KERNEL_LAYER } from '../../core/policies/index.ts';
import {
  EventJournal,
  type JournalAnchor,
  openDatabase,
  parseAnchor,
  SCHEMA_VERSION,
  verifyJournalChain,
} from '../../core/state/index.ts';
import { FINISHED } from '../../learning/experience/index.ts';
import {
  type CheckObservation,
  flakyChecks,
  type MaintenanceFinding,
  redundantTexts,
  summarizeFindings,
} from '../../meta-harness/self-maintenance/index.ts';
import type { ExtensionsUseCases } from './extensions.ts';
import type { HarnessParts } from './harness.ts';
import type { MetaUseCases } from './meta.ts';

export interface MaintenanceDeps {
  extensions: ExtensionsUseCases;
  meta: MetaUseCases;
}

export interface BackupCheck {
  restorable: boolean;
  problems: string[];
  schemaVersion: number;
  events: number;
  /** Events recorded since the copy: what going back to it would lose. */
  eventsSince: number;
  /** The last event of the copy. */
  head?: JournalAnchor;
  /** Whether the journal in use still holds the history the copy has. */
  sameHistory?: boolean;
  bytes: number;
}

/** Schema version from which every event of the journal is chained. */
const JOURNAL_CHAIN_SCHEMA = 13;

/** Loads of context after which a skill that was never among them is reported as unused. */
const UNUSED_AFTER_ASSEMBLIES = 20;

function directorySize(path: string): number {
  let bytes = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) bytes += directorySize(child);
    else if (entry.isFile()) bytes += statSync(child).size;
  }
  return bytes;
}

const inside = (base: string, path: string) => {
  const rest = relative(resolve(base), resolve(path));
  return rest !== '' && !rest.startsWith('..') && !isAbsolute(rest);
};

/**
 * What a person does when a control fails and the check itself has nothing more precise to
 * say. Most of these mean the state was written outside HDP: the remedy starts by finding out how.
 */
const AUDIT_ACTIONS: Readonly<Record<string, string>> = {
  'AUD-01':
    'hdp audit: find the events and reservations nobody answers for; the state was written outside HDP',
  'AUD-02': 'hdp budget show: review the budgets over their limit before more is spent',
  'AUD-03': 'resources.enforcement: strict, with a provider that supports it',
  'AUD-04': 'open the harness again: recovery marks them uncertain',
  'AUD-05':
    'review the policy layers of the workspace: one of them grants an agent what the kernel reserves to people',
  'AUD-06': 'hdp verify the tasks named: a run without its report or raw output is not evidence',
  'AUD-07': 'hdp harness build',
  'AUD-08': 'hdp harness validate',
  'AUD-09': 'execution.sandbox.mode: os (macOS) or container',
  'AUD-10':
    'measure it (hdp experiment run, hdp skill evaluate) or go back (hdp harness rollback, hdp skill rollback)',
  'AUD-11':
    'the journal was written outside HDP: compare it with the last copy (hdp maintenance verify-backup) and find out how',
  'AUD-12': 'rotate the credential; then find what wrote it: hdp audit',
  'AUD-13': 'hdp budget history: review the expansion and who it is attributed to',
  'AUD-14': 'open the harness with this version of HDP: migrations run on opening',
  'AUD-15': 'hdp verify the tasks named again: their verdict does not stand',
};

export class MaintenanceUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #deps: MaintenanceDeps;

  constructor(parts: HarnessParts, principal: () => Principal, deps: MaintenanceDeps) {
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

  // ---- What has gone stale --------------------------------------------------------------

  /** Copies that replays and incident checks left behind. They hold nothing that is evidence. */
  #leftovers(): MaintenanceFinding[] {
    const { db, workspace, runs, stateDir } = this.#parts;
    const findings: MaintenanceFinding[] = [];
    const pipeline = new Map(
      (
        db
          .prepare('SELECT task_id, purpose FROM learning_tasks WHERE workspace_id = ?')
          .all(workspace.id) as {
          task_id: Id;
          purpose: string;
        }[]
      ).map((row) => [row.task_id, row.purpose]),
    );
    for (const run of runs.list(workspace.id)) {
      const purpose = pipeline.get(run.taskId);
      if (!purpose || !FINISHED.includes(run.status)) continue;
      for (const root of Object.values(run.workspaces)) {
        if (!existsSync(root) || !inside(stateDir, root)) continue;
        findings.push({
          kind: 'replay-workspace',
          subject: root,
          detail: `copy of a repository used by ${run.id} (${purpose}); its verdict and evidence are on record`,
          action: 'hdp maintenance clean',
          removable: true,
          bytes: directorySize(root),
        });
      }
    }
    const copies = join(stateDir, 'incidents');
    if (existsSync(copies))
      for (const entry of readdirSync(copies, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('copy-')) continue;
        const path = join(copies, entry.name);
        findings.push({
          kind: 'replay-workspace',
          subject: path,
          detail: 'copy left by an incident check that did not finish',
          action: 'hdp maintenance clean',
          removable: true,
          bytes: directorySize(path),
        });
      }
    return findings;
  }

  /** Verdicts of every check on record, with the exact content each was given. */
  #observations(): CheckObservation[] {
    const { tasks, evidence, workspace } = this.#parts;
    const observations: CheckObservation[] = [];
    for (const task of tasks.list(workspace.id))
      for (const report of evidence.list(task.id))
        for (const result of report.results) {
          const candidate = result.repositoryId ? report.candidates[result.repositoryId] : undefined;
          if (!result.repositoryId || !candidate) continue;
          observations.push({
            repositoryId: result.repositoryId,
            checkId: result.policyId,
            candidate: `${candidate.treeDigest}|${candidate.profileDigest}`,
            status: result.status,
            verificationId: report.id,
          });
        }
    return observations;
  }

  /**
   * Everything that is stale, redundant, unreliable or in the way. It reads; it changes
   * nothing. Each finding says what a person would do about it.
   */
  async report() {
    const { workspace, memory, skills, skillVersions, experiments, journal, db, sandbox } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    const findings: MaintenanceFinding[] = [...this.#leftovers()];

    for (const record of memory.list(workspace.id)) {
      if (!memory.expired(record) || record.status === 'deprecated' || record.status === 'invalidated')
        continue;
      findings.push({
        kind: 'memory-expired',
        subject: record.id,
        detail: `${record.category} in ${record.scope}:${record.namespaceId} is past its date: ${record.summary}`,
        action: 'verify it again or invalidate it; it is no longer given to tasks',
        removable: false,
      });
    }

    const installed = skills.list();
    for (const [skill, reason] of skillVersions.blocked(workspace.id, installed))
      findings.push({
        kind: 'skill-not-loadable',
        subject: skill,
        detail: `installed and not loaded for any task: ${reason}`,
        action: `revalidate it or remove it: hdp skill history ${skill}`,
        removable: false,
      });
    for (const record of skillVersions.list(workspace.id))
      if (record.status === 'stale')
        findings.push({
          kind: 'knowledge-outdated',
          subject: `${record.skillId}@${record.version}`,
          detail: record.statusReason ?? 'what it was written for changed',
          action: `hdp skill optimize ${record.skillId}`,
          removable: false,
        });
    for (const group of redundantTexts(installed.map((skill) => ({ id: skill.id, text: skill.body }))))
      findings.push({
        kind: 'skill-redundant',
        subject: group.join(', '),
        detail: 'these skills carry the same text: each one loaded costs its tokens again',
        action: 'keep one',
        removable: false,
      });
    const assemblies = journal
      .query({ types: ['context.assembled'] })
      .filter((event) => event.workspaceId === workspace.id);
    if (assemblies.length >= UNUSED_AFTER_ASSEMBLIES) {
      const loaded = new Set(
        assemblies.flatMap((event) =>
          ((event.payload as { skills?: { id: string }[] }).skills ?? []).map((skill) => skill.id),
        ),
      );
      for (const skill of installed)
        if (!loaded.has(skill.id) && !skill.composedFrom?.some((id) => loaded.has(id)))
          findings.push({
            kind: 'skill-unused',
            subject: skill.id,
            detail: `not loaded in any of the last ${assemblies.length} contexts assembled`,
            action: 'check its activation rules, or remove it',
            removable: false,
          });
    }

    for (const flaky of flakyChecks(this.#observations()))
      findings.push({
        kind: 'verifier-flaky',
        subject: `${flaky.repositoryId}:${flaky.checkId}`,
        detail: `gave ${flaky.statuses.join(' and ')} for the same content (${flaky.verifications.join(', ')})`,
        action:
          'make the check deterministic: a verdict that changes without the code changing proves nothing',
        removable: false,
      });

    for (const experiment of experiments.list(workspace.id))
      if (experiment.status === 'registered')
        findings.push({
          kind: 'experiment-unmeasured',
          subject: experiment.id,
          detail: `registered and never run: ${experiment.hypothesis}`,
          action: `hdp experiment run ${experiment.id}`,
          removable: false,
        });
    for (const simplification of this.#deps.meta.simplifications())
      findings.push({
        kind: 'mechanism-dominated',
        subject: simplification.ablation,
        detail: `${simplification.description} Measured without it: ${simplification.reasons.join('; ')}`,
        action: simplification.action,
        removable: false,
      });

    const lock = this.#deps.extensions.lockStatus();
    if (lock.present && !lock.current)
      findings.push({
        kind: 'lock-drift',
        subject: 'harness.lock',
        detail: lock.drift.map((drift) => `${drift.section} ${drift.id}`).join(', '),
        action: 'review the change, then `hdp harness build`',
        removable: false,
      });
    for (const problem of this.#deps.extensions
      .validate()
      .problems.filter((item) => !item.startsWith('harness.lock is out of date')))
      findings.push({
        kind: 'extension-problem',
        subject: problem.split(':')[0] ?? problem,
        detail: problem,
        action: 'hdp harness validate',
        removable: false,
      });

    const uncertain = db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(charged_tokens), 0) AS tokens FROM reservations
          WHERE workspace_id = ? AND status = 'uncertain'`,
      )
      .get(workspace.id) as { n: number; tokens: number };
    if (uncertain.n > 0)
      findings.push({
        kind: 'reservation-uncertain',
        subject: `${uncertain.n} reservation(s)`,
        detail: `${uncertain.tokens} tokens stay charged because what the provider used is not known`,
        action:
          'hdp budget history <task>: reconcile them with the provider, they are not released on a guess',
        removable: false,
      });

    const available = await sandbox.available();
    if (!available.ok)
      findings.push({
        kind: 'adapter-unavailable',
        subject: `sandbox (${sandbox.isolation})`,
        detail: available.detail,
        action: 'hdp doctor',
        removable: false,
      });

    return { findings, summary: summarizeFindings(findings) };
  }

  /** Removes what the report marks as removable: copies under the state directory, nothing else. */
  async clean() {
    const { workspace, stateDir } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    const removed: { path: string; bytes: number }[] = [];
    for (const finding of this.#leftovers()) {
      // A path that is not under the state directory is never deleted, whatever a record says.
      if (!finding.removable || !inside(stateDir, finding.subject)) continue;
      rmSync(finding.subject, { recursive: true, force: true });
      removed.push({ path: finding.subject, bytes: finding.bytes ?? 0 });
    }
    const bytes = removed.reduce((sum, item) => sum + item.bytes, 0);
    if (removed.length > 0) this.#event('maintenance.cleaned', { removed: removed.length, bytes });
    return { removed, bytes };
  }

  // ---- Backup ---------------------------------------------------------------------------

  /**
   * A consistent copy of the state: the database as of one instant and the artifacts evidence
   * refers to. The copy is opened and checked before it is reported as made.
   */
  backup(destination?: string) {
    const { workspace, stateDir, db, clock } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    const stamp = clock.now().toISOString().replace(/[-:.]/g, '');
    const target = resolve(destination ?? join(stateDir, 'backups', stamp));
    if (existsSync(target) && readdirSync(target).length > 0)
      throw new HdpError('conflict', `${target} already exists and is not empty`);
    mkdirSync(target, { recursive: true });
    const database = join(target, 'hdp.sqlite');
    db.exec(`VACUUM INTO '${database.replaceAll("'", "''")}'`);
    const artifacts = join(stateDir, 'artifacts');
    if (existsSync(artifacts)) cpSync(artifacts, join(target, 'artifacts'), { recursive: true });
    const check = this.verifyBackup(target);
    if (!check.restorable) {
      rmSync(target, { recursive: true, force: true });
      throw new HdpError('internal', 'the copy of the state did not pass its check', {
        issues: check.problems,
      });
    }
    this.#event('state.backed-up', {
      path: target,
      schemaVersion: check.schemaVersion,
      events: check.events,
      bytes: check.bytes,
    });
    return { path: target, ...check };
  }

  /** Whether a copy of the state can be gone back to: readable, whole, and of a known schema. */
  verifyBackup(path: string): BackupCheck {
    const { db } = this.#parts;
    const database = join(resolve(path), 'hdp.sqlite');
    const problems: string[] = [];
    if (!existsSync(database))
      return {
        restorable: false,
        problems: [`${database} does not exist`],
        schemaVersion: 0,
        events: 0,
        eventsSince: 0,
        bytes: 0,
      };
    const latest = SCHEMA_VERSION;
    let schemaVersion = 0;
    let events = 0;
    let head: JournalAnchor | undefined;
    try {
      const copy = new DatabaseSync(database, { readOnly: true });
      try {
        const integrity = copy.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
        if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok')
          problems.push(`integrity check: ${integrity.map((row) => row.integrity_check).join('; ')}`);
        schemaVersion = (copy.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
        events = (copy.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
        // A copy from before the journal was chained has nothing to recompute.
        if (schemaVersion >= JOURNAL_CHAIN_SCHEMA) {
          const chain = verifyJournalChain(copy);
          if (!chain.intact)
            problems.push(`its journal is broken at event ${chain.brokenAt}: ${chain.reason}`);
          head = chain.head;
        }
      } finally {
        copy.close();
      }
    } catch (error) {
      problems.push(`it cannot be read: ${(error as Error).message}`);
    }
    // A copy made by a newer HDP cannot be read by this one; an older one is migrated on opening.
    if (schemaVersion > latest)
      problems.push(`its schema is version ${schemaVersion}; this HDP knows up to ${latest}`);
    const current = (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
    return {
      restorable: problems.length === 0,
      problems,
      schemaVersion,
      events,
      eventsSince: Math.max(0, current - events),
      ...(head ? { head } : {}),
      ...(head ? { sameHistory: this.#parts.journal.hashAt(head.sequence) === head.hash } : {}),
      bytes: directorySize(resolve(path)),
    };
  }

  /**
   * Goes back to a copy of the state. The state in use is copied first, so that going back
   * can itself be undone; artifacts are only added, never removed, since evidence refers to
   * them by content. This harness is closed by it: the next command opens the restored state.
   */
  restore(path: string) {
    const { workspace, stateDir, db, clock, journal, user } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    const source = resolve(path);
    const check = this.verifyBackup(source);
    if (!check.restorable)
      throw new HdpError('conflict', `${source} cannot be gone back to`, { issues: check.problems });
    const inFlight = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM reservations WHERE workspace_id = ? AND status = 'reserved' AND lease_expires_at >= ?`,
        )
        .get(workspace.id, clock.now().toISOString()) as { n: number }
    ).n;
    if (inFlight > 0)
      throw new HdpError('conflict', `${inFlight} inference(s) are in flight in this workspace`, {
        suggestedAction: 'wait for them, or stop the processes that hold them, and run the command again',
      });
    const stamp = clock.now().toISOString().replace(/[-:.]/g, '');
    let safety = join(stateDir, 'backups', `pre-restore-${stamp}`);
    for (let n = 2; existsSync(safety); n += 1)
      safety = join(stateDir, 'backups', `pre-restore-${stamp}-${n}`);
    const kept = this.backup(safety);
    const replaced = journal.head();

    const database = join(stateDir, 'hdp.sqlite');
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${database}${suffix}`, { force: true });
    cpSync(join(source, 'hdp.sqlite'), database);
    if (existsSync(join(source, 'artifacts')))
      cpSync(join(source, 'artifacts'), join(stateDir, 'artifacts'), { recursive: true, force: false });

    // Opening it applies the migrations a copy from an older HDP is missing.
    const restored = openDatabase(database);
    try {
      new EventJournal(restored, clock).append({
        type: 'state.restored',
        workspaceId: workspace.id,
        principalId: user,
        payload: {
          from: source,
          restoredHead: check.head ?? null,
          replacedHead: replaced ?? null,
          eventsDropped: check.eventsSince,
          safetyCopy: kept.path,
        },
      });
    } finally {
      restored.close();
    }
    return {
      restoredFrom: source,
      events: check.events,
      eventsDropped: check.eventsSince,
      safetyCopy: kept.path,
    };
  }

  /** The last event of every copy of the state kept under the state directory. */
  #backupAnchors(): { source: string; anchor: JournalAnchor }[] {
    const root = join(this.#parts.stateDir, 'backups');
    if (!existsSync(root)) return [];
    const anchors: { source: string; anchor: JournalAnchor }[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const database = join(root, entry.name, 'hdp.sqlite');
      if (!entry.isDirectory() || !existsSync(database)) continue;
      try {
        const copy = new DatabaseSync(database, { readOnly: true });
        try {
          const row = copy
            .prepare('SELECT sequence, hash FROM events ORDER BY sequence DESC LIMIT 1')
            .get() as { sequence: number; hash: string | null } | undefined;
          if (row?.hash)
            anchors.push({
              source: `backups/${entry.name}`,
              anchor: { sequence: row.sequence, hash: row.hash },
            });
        } finally {
          copy.close();
        }
      } catch {
        // A copy that cannot be read anchors nothing; `verify-backup` says what is wrong with it.
      }
    }
    return anchors;
  }

  // ---- Audit ----------------------------------------------------------------------------

  /**
   * Audits this installation against the invariants of the kernel (spec §3, K-01…K-14).
   * Every control is checked from the state itself: the ledger, the journal, the evidence,
   * the lockfile. A control that cannot be checked from here is `not-verifiable`, and an
   * installation with one is not reported as certified.
   */
  async audit(options: { anchors?: string[] } = {}): Promise<AuditReport> {
    const { workspace, db, kernel, ledger, loadedConfig, sandbox, clock, journal } = this.#parts;
    const given = (options.anchors ?? []).map((text) => {
      const anchor = parseAnchor(text);
      if (!anchor)
        throw new HdpError('usage', `"${text}" is not an anchor of the journal`, {
          suggestedAction: 'pass it as printed by `hdp audit system`: SEQUENCE:sha256:…',
        });
      return { source: 'the anchor given', anchor };
    });
    const { tasks, evidence, artifacts, runs, skillVersions, harnessVersions, experiments } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    const { config } = loadedConfig;
    const controls: AuditControl[] = [];
    const add = (
      id: string,
      requirement: string,
      title: string,
      status: AuditStatus,
      detail: string,
      action?: string,
    ) => {
      // A control that did not pass always says what a person would do about it.
      const next = action ?? (status === 'passed' ? undefined : AUDIT_ACTIONS[id]);
      controls.push({ id, requirement, title, status, detail, ...(next ? { action: next } : {}) });
    };
    const count = (sql: string, ...values: (string | number)[]) =>
      (db.prepare(sql).get(...values) as { n: number }).n;

    // K-01: nothing governed happened without someone and something to attribute it to.
    const anonymous = count(
      `SELECT COUNT(*) AS n FROM events WHERE workspace_id = ? AND TRIM(principal_id) = ''`,
      workspace.id,
    );
    const orphan = count(
      `SELECT COUNT(*) AS n FROM reservations r WHERE r.workspace_id = ?
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.task_id)`,
      workspace.id,
    );
    add(
      'AUD-01',
      'K-01',
      'Every event has a principal and every inference a task',
      anonymous + orphan === 0 ? 'passed' : 'failed',
      `${anonymous} event(s) without a principal, ${orphan} reservation(s) without a task`,
    );

    // K-02, K-03: no budget holds more than its limit without that being on record.
    const budgets = db.prepare('SELECT id FROM budgets WHERE workspace_id = ?').all(workspace.id) as {
      id: Id;
    }[];
    const overruns = new Set(
      (
        db
          .prepare(`SELECT payload_json FROM events WHERE workspace_id = ? AND type = 'budget.overrun'`)
          .all(workspace.id) as { payload_json: string }[]
      ).flatMap((row) => {
        const payload = JSON.parse(row.payload_json) as { budgetId?: Id; budgetIds?: Id[] };
        return [...(payload.budgetId ? [payload.budgetId] : []), ...(payload.budgetIds ?? [])];
      }),
    );
    const over = budgets
      .map((row) => ledger.getState(row.id))
      .filter(
        (state) => state.consumedTokens + state.uncertainTokens + state.reservedTokens > state.maxTokens,
      );
    const silent = over.filter((state) => !overruns.has(state.id) && state.status !== 'blocked');
    add(
      'AUD-02',
      'K-02, K-03',
      'No budget holds more than its limit',
      silent.length > 0 ? 'failed' : 'passed',
      over.length === 0
        ? `${budgets.length} budget(s), none over its limit`
        : `${over.length} budget(s) over their limit, ${over.length - silent.length} of them recorded as an overrun and blocked`,
      silent.length > 0 ? `hdp budget explain: ${silent.map((state) => state.id).join(', ')}` : undefined,
    );

    // K-02: a ceiling is strict only where every provider in use can be held to it.
    const consented = config.agents.governance.monitoredConsent;
    add(
      'AUD-03',
      'K-02, ECO-008',
      'Budgets are enforced as strict ceilings',
      config.resources.enforcement !== 'strict'
        ? 'failed'
        : consented.length > 0
          ? 'not-verifiable'
          : 'passed',
      config.resources.enforcement !== 'strict'
        ? `resources.enforcement is ${config.resources.enforcement}`
        : consented.length > 0
          ? `${consented.join(', ')} run monitored: what they use is recorded after the fact, not bounded before`
          : 'strict, and no provider is allowed to run monitored',
      consented.length > 0
        ? 'use a provider that supports strict budgets where a ceiling must hold'
        : undefined,
    );

    // K-09: nothing is left reserved by a process that is gone, and nothing uncertain was released.
    const stale = count(
      `SELECT COUNT(*) AS n FROM reservations WHERE workspace_id = ? AND status = 'reserved' AND lease_expires_at < ?`,
      workspace.id,
      clock.now().toISOString(),
    );
    const uncertain = count(
      `SELECT COUNT(*) AS n FROM reservations WHERE workspace_id = ? AND status = 'uncertain'`,
      workspace.id,
    );
    add(
      'AUD-04',
      'K-09, ECO-018',
      'No reservation is left open by a process that died',
      stale === 0 ? 'passed' : 'failed',
      `${stale} reservation(s) past their lease; ${uncertain} kept as uncertain, still charged`,
      stale > 0 ? 'open the harness again: recovery marks them uncertain' : undefined,
    );

    // K-04: what agents may never do on their own authority is denied to an agent, now.
    const forbidden = KERNEL_LAYER.rules.map((rule) => rule.action as AuthorizationRequest['action']);
    const allowed = forbidden.filter(
      (action) =>
        kernel.check({
          principal: { agentId: 'agent:audit' },
          action,
          resource: '*',
          context: { workspaceId: workspace.id },
        }).allowed,
    );
    add(
      'AUD-05',
      'K-04, K-08, K-14',
      'Agents cannot approve, promote, expand budgets or change policy',
      allowed.length === 0 ? 'passed' : 'failed',
      allowed.length === 0
        ? `${forbidden.length} actions denied to an agent principal`
        : `an agent is allowed: ${allowed.join(', ')}`,
    );

    // K-05, K-06: a run counts as verified only with a passed report whose raw outputs exist.
    let unbacked = 0;
    let missingArtifacts = 0;
    let verifiedRuns = 0;
    for (const run of runs.list(workspace.id)) {
      const last = run.attempts.at(-1);
      if (last?.verificationStatus !== 'passed') continue;
      verifiedRuns += 1;
      const report = evidence.list(run.taskId).find((item) => item.id === last.verificationId);
      if (report?.status !== 'passed') {
        unbacked += 1;
        continue;
      }
      for (const result of report.results)
        for (const ref of result.evidenceRefs) if (!artifacts.get(ref)) missingArtifacts += 1;
    }
    add(
      'AUD-06',
      'K-05, K-06',
      'Every verified run has a passed verification with its raw evidence',
      unbacked + missingArtifacts === 0 ? 'passed' : 'failed',
      `${verifiedRuns} verified run(s); ${unbacked} without a passed report, ${missingArtifacts} raw output(s) missing`,
    );

    // K-06: what shapes a run is pinned, and is what the lockfile says.
    const lock = this.#deps.extensions.lockStatus();
    add(
      'AUD-07',
      'K-06',
      'The harness is what its lockfile says',
      !lock.present ? 'not-verifiable' : lock.current ? 'passed' : 'failed',
      !lock.present
        ? 'there is no harness.lock: nothing is pinned, so a change to a pack, a skill or a policy goes unnoticed'
        : lock.current
          ? 'harness.lock is current'
          : `drift: ${lock.drift.map((drift) => `${drift.section} ${drift.id}`).join(', ')}`,
      lock.present && lock.current ? undefined : 'hdp harness build',
    );

    // K-10: nothing that extends the harness is in a state it should not run in.
    const problems = this.#deps.extensions
      .validate()
      .problems.filter((problem) => !problem.startsWith('harness.lock is out of date'));
    add(
      'AUD-08',
      'K-10',
      'Packs, plugins, policies and skills are valid',
      problems.length === 0 ? 'passed' : 'failed',
      problems.length === 0 ? 'no problems' : problems.join('; '),
      problems.length === 0 ? undefined : 'hdp harness validate',
    );

    // K-10: untrusted code is run away from the host.
    const available = await sandbox.available();
    add(
      'AUD-09',
      'K-10',
      'Untrusted code runs isolated from the host',
      !available.ok ? 'failed' : isBoundary(sandbox.isolation) ? 'passed' : 'not-verifiable',
      !available.ok
        ? `the ${sandbox.isolation} sandbox is not available: ${available.detail}`
        : sandbox.isolation === 'container'
          ? 'checks run in a container without network or credentials'
          : sandbox.isolation === 'os-sandbox'
            ? 'checks run confined by the operating system: no network, writes only in the copy, the home of the user hidden'
            : 'checks run as a process of this user, with a clean environment: a hostile test can still read what the user can',
      isBoundary(sandbox.isolation) && available.ok
        ? undefined
        : 'execution.sandbox.mode: os (macOS) or container',
    );

    // K-14: nothing learned or tuned is in use without an evaluation that found it eligible.
    const evaluations = new Map(
      (
        db.prepare('SELECT id, decision FROM skill_evaluations WHERE workspace_id = ?').all(workspace.id) as {
          id: Id;
          decision: string;
        }[]
      ).map((row) => [row.id, row.decision]),
    );
    const unevaluatedSkills = skillVersions
      .list(workspace.id)
      .filter(
        (record) =>
          record.status === 'active' &&
          record.origin === 'optimizer' &&
          evaluations.get(record.evaluationId ?? '') !== 'eligible',
      );
    const unevaluatedHarness = harnessVersions.list(workspace.id).filter((version) => {
      if (version.status !== 'active' || version.origin !== 'experiment') return false;
      if (!version.resultId) return true;
      const result = experiments.result(workspace.id, version.resultId);
      return result.decision !== 'eligible' || result.split !== 'holdout';
    });
    add(
      'AUD-10',
      'K-14',
      'What is in use after a promotion was found eligible on scenarios kept apart',
      unevaluatedSkills.length + unevaluatedHarness.length === 0 ? 'passed' : 'failed',
      unevaluatedSkills.length + unevaluatedHarness.length === 0
        ? 'every promoted skill and configuration has its evaluation'
        : [
            ...unevaluatedSkills.map((record) => record.id),
            ...unevaluatedHarness.map((version) => version.id),
          ].join(', '),
    );

    // K-01: the journal is the one that was written, whole and in order, and carries nothing
    // that looks like a credential. The chain shows a change to any event; what shows a
    // rewrite of all of it is a point of the chain kept somewhere else.
    const chain = journal.verify();
    const anchors = [...this.#backupAnchors(), ...given];
    const restores = (
      db.prepare(`SELECT sequence FROM events WHERE type = 'state.restored'`).all() as { sequence: number }[]
    ).map((row) => row.sequence);
    // An anchor taken on a history that a recorded restore left behind is not a rewrite.
    const rewritten = anchors.filter(
      ({ anchor }) =>
        journal.hashAt(anchor.sequence) !== anchor.hash &&
        !restores.some((sequence) => sequence <= anchor.sequence),
    );
    const matched = anchors.length - rewritten.length;
    const headText = chain.head ? `${chain.head.sequence}:${chain.head.hash}` : 'none';
    add(
      'AUD-11',
      'K-01',
      'The journal is the one that was written',
      !chain.intact || rewritten.length > 0 ? 'failed' : matched === 0 ? 'not-verifiable' : 'passed',
      !chain.intact
        ? `the chain breaks at event ${chain.brokenAt}: ${chain.reason}`
        : rewritten.length > 0
          ? `history was rewritten before ${rewritten.map(({ source, anchor }) => `${source} (event ${anchor.sequence})`).join(', ')}`
          : matched === 0
            ? `${chain.events} event(s), each chained to the one before; there is no copy or anchor to compare with, so a rewrite of the whole chain would not show`
            : `${chain.events} event(s), each chained to the one before, and the same history as ${matched} cop${matched === 1 ? 'y' : 'ies'} or anchor(s)`,
      chain.intact && rewritten.length === 0 && matched === 0
        ? `hdp maintenance backup, or keep ${headText} outside this machine and pass it with --anchor`
        : undefined,
    );
    let leaked = 0;
    for (const row of db
      .prepare('SELECT payload_json FROM events WHERE workspace_id = ?')
      .iterate(workspace.id) as Iterable<{ payload_json: string }>)
      if (redactSecrets(row.payload_json).found > 0) leaked += 1;
    add(
      'AUD-12',
      'K-07',
      'The journal carries nothing that looks like a credential',
      leaked === 0 ? 'passed' : 'failed',
      `${leaked} event(s) with what looks like a credential`,
    );

    // K-08: a ceiling was only ever raised by a person.
    const expansions = db
      .prepare(`SELECT principal_id FROM events WHERE workspace_id = ? AND type = 'budget.expanded'`)
      .all(workspace.id) as { principal_id: string }[];
    const byAgents = expansions.filter((row) => !row.principal_id.startsWith('user:')).length;
    add(
      'AUD-13',
      'K-08',
      'Budgets were only expanded by a person',
      byAgents === 0 ? 'passed' : 'failed',
      `${expansions.length} expansion(s), ${byAgents} of them not by a user`,
    );

    // Schema: the state is at the version this HDP writes.
    const schema = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    const latest = SCHEMA_VERSION;
    add(
      'AUD-14',
      '§18.5',
      'The state is at the schema version this HDP writes',
      schema === latest ? 'passed' : 'failed',
      `schema ${schema}, latest ${latest}`,
    );

    // K-04: the tasks on record never had their protected paths edited by an agent.
    let protectedEdits = 0;
    for (const task of tasks.list(workspace.id))
      for (const report of evidence.list(task.id))
        if (
          report.status === 'passed' &&
          report.results.some(
            (result) =>
              result.gate === 'G0' && result.status !== 'passed' && result.status !== 'not-applicable',
          )
        )
          protectedEdits += 1;
    add(
      'AUD-15',
      'K-04, K-05',
      'No verification passed with a precondition unmet',
      protectedEdits === 0 ? 'passed' : 'failed',
      `${protectedEdits} passed report(s) with a failed precondition (profile, policy or candidate identity)`,
    );

    const passed = controls.filter((control) => control.status === 'passed').length;
    const failed = controls.filter((control) => control.status === 'failed').length;
    const notVerifiable = controls.length - passed - failed;
    const report: AuditReport = {
      workspaceId: workspace.id,
      generatedAt: clock.now().toISOString(),
      controls,
      passed,
      failed,
      notVerifiable,
      verdict: failed + notVerifiable === 0 ? 'certified' : 'not-certified',
      journal: { events: chain.events, ...(chain.head ? { head: headText } : {}) },
    };
    this.#event('audit.completed', {
      verdict: report.verdict,
      passed,
      failed,
      notVerifiable,
      failedControls: controls.filter((control) => control.status === 'failed').map((control) => control.id),
    });
    return report;
  }
}
