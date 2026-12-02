// Incremental migrations. Only tables backing a capability that MVP 1 exercises exist here
// (spec §4.3: do not create every logical table up front).

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
  version: number;
  sql: string;
  /** What SQL alone cannot do. Runs after `sql`, in the same transaction. */
  apply?: (db: DatabaseSync) => void;
}

/** What the first event of a journal is chained to. */
export const GENESIS_HASH = `sha256:${'0'.repeat(64)}`;

/** The columns of an event that its hash covers, in the order they are hashed. */
export interface ChainedEventRow {
  event_id: string;
  schema_version: number;
  occurred_at: string;
  type: string;
  workspace_id: string;
  principal_id: string;
  task_id: string | null;
  run_id: string | null;
  snapshot_id: string | null;
  correlation_id: string | null;
  causation_id: string | null;
  payload_json: string;
}

/**
 * Hash of an event given the hash of the one before it. It covers everything the event says,
 * so changing, removing or inserting an event changes every hash after it.
 */
export function eventHash(previous: string, row: ChainedEventRow): string {
  const material = JSON.stringify([
    previous,
    row.event_id,
    row.schema_version,
    row.occurred_at,
    row.type,
    row.workspace_id,
    row.principal_id,
    row.task_id,
    row.run_id,
    row.snapshot_id,
    row.correlation_id,
    row.causation_id,
    row.payload_json,
  ]);
  return `sha256:${createHash('sha256').update(material).digest('hex')}`;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  root TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE repositories (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  id TEXT NOT NULL,
  identity TEXT NOT NULL,
  source TEXT,
  path TEXT NOT NULL,
  revision TEXT NOT NULL,
  lifecycle TEXT NOT NULL,
  packs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE systems (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE components (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  path TEXT,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, repository_id) REFERENCES repositories(workspace_id, id)
);

-- Many-to-many: a component may belong to several systems.
CREATE TABLE system_components (
  workspace_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  component_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, system_id, component_id),
  FOREIGN KEY (workspace_id, system_id) REFERENCES systems(workspace_id, id),
  FOREIGN KEY (workspace_id, component_id) REFERENCES components(workspace_id, id)
);

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  snapshot_hash TEXT NOT NULL,
  body_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE budgets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_ref TEXT NOT NULL,
  max_tokens INTEGER NOT NULL CHECK (max_tokens >= 0),
  ceiling_tokens INTEGER NOT NULL CHECK (ceiling_tokens >= max_tokens),
  max_model_calls INTEGER CHECK (max_model_calls IS NULL OR max_model_calls >= 0),
  finalization_reserve_percent INTEGER NOT NULL DEFAULT 0
    CHECK (finalization_reserve_percent BETWEEN 0 AND 100),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'blocked', 'closed')),
  blocked_reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  status TEXT NOT NULL,
  contract_json TEXT NOT NULL,
  assessment_json TEXT NOT NULL,
  budget_id TEXT NOT NULL REFERENCES budgets(id),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE reservations (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  repository_id TEXT,
  provider TEXT NOT NULL,
  model TEXT,
  governance_mode TEXT NOT NULL CHECK (governance_mode IN ('strict', 'monitored')),
  estimated_input_tokens INTEGER NOT NULL CHECK (estimated_input_tokens >= 0),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens >= 0),
  reserved_tokens INTEGER NOT NULL CHECK (reserved_tokens >= 0),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released', 'uncertain')),
  -- Tokens and calls charged against every linked budget once the reservation is closed.
  charged_tokens INTEGER NOT NULL DEFAULT 0 CHECK (charged_tokens >= 0),
  charged_model_calls INTEGER NOT NULL DEFAULT 0 CHECK (charged_model_calls >= 0),
  uncertain_reason TEXT,
  owner_pid INTEGER NOT NULL,
  lease_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX reservations_task ON reservations(task_id);
CREATE INDEX reservations_status ON reservations(status);

-- A reservation is checked against a set of limits that may cross (task, workspace, user...).
CREATE TABLE reservation_budgets (
  reservation_id TEXT NOT NULL REFERENCES reservations(id),
  budget_id TEXT NOT NULL REFERENCES budgets(id),
  PRIMARY KEY (reservation_id, budget_id)
);
CREATE INDEX reservation_budgets_budget ON reservation_budgets(budget_id);

CREATE TABLE usage_records (
  id TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL UNIQUE REFERENCES reservations(id),
  uncached_input_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  total_input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER,
  total_tokens INTEGER NOT NULL,
  source TEXT NOT NULL,
  precision TEXT NOT NULL,
  model_calls INTEGER NOT NULL,
  tool_calls INTEGER NOT NULL,
  wall_time_ms INTEGER NOT NULL,
  estimated_cost_usd REAL,
  raw_usage_json TEXT,
  mapper_version TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE capability_grants (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  principal_kind TEXT NOT NULL CHECK (principal_kind IN ('user', 'agent', 'task')),
  principal_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resource TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX capability_grants_lookup ON capability_grants(workspace_id, action, resource);

CREATE TABLE events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  schema_version INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  type TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  task_id TEXT,
  run_id TEXT,
  snapshot_id TEXT,
  correlation_id TEXT,
  causation_id TEXT,
  payload_json TEXT NOT NULL
);
CREATE INDEX events_task ON events(task_id);
CREATE INDEX events_type ON events(type);

-- The journal is append-only: no rewriting or deleting history.
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

CREATE TABLE sequences (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
`,
  },
  {
    version: 2,
    sql: `
-- Approved task specifications. Every change is a new version; history is never rewritten.
CREATE TABLE specifications (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  body_json TEXT NOT NULL,
  oracles_json TEXT NOT NULL,
  baselines_json TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  PRIMARY KEY (task_id, version)
);
CREATE TRIGGER specifications_no_update BEFORE UPDATE ON specifications
BEGIN SELECT RAISE(ABORT, 'specifications are append-only'); END;
CREATE TRIGGER specifications_no_delete BEFORE DELETE ON specifications
BEGIN SELECT RAISE(ABORT, 'specifications are append-only'); END;

-- Quality profile of a repository as approved by a user. Verification runs this copy.
CREATE TABLE quality_profiles (
  workspace_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  body_json TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, repository_id)
);

-- Evidence: one row per verification of a task, bound to the exact candidates evaluated.
CREATE TABLE verification_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'error')),
  specification_version INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);
CREATE INDEX verification_runs_task ON verification_runs(task_id);
CREATE TRIGGER verification_runs_no_update BEFORE UPDATE ON verification_runs
BEGIN SELECT RAISE(ABORT, 'evidence is append-only'); END;
CREATE TRIGGER verification_runs_no_delete BEFORE DELETE ON verification_runs
BEGIN SELECT RAISE(ABORT, 'evidence is append-only'); END;

CREATE TABLE artifacts (
  digest TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Legacy ratchet: metric of a check on a baseline commit, measured once per profile.
CREATE TABLE baseline_metrics (
  workspace_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  commit_oid TEXT NOT NULL,
  check_id TEXT NOT NULL,
  profile_digest TEXT NOT NULL,
  metric REAL NOT NULL,
  measured_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, repository_id, commit_oid, check_id, profile_digest)
);
`,
  },
  {
    version: 3,
    sql: `
ALTER TABLE components ADD COLUMN kind TEXT NOT NULL DEFAULT 'other';

-- System graph: typed relationships between components.
CREATE TABLE system_edges (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  source_component TEXT NOT NULL,
  target_component TEXT NOT NULL,
  type TEXT NOT NULL,
  contract_id TEXT NOT NULL DEFAULT '',
  UNIQUE (workspace_id, source_component, target_component, type, contract_id)
);

-- Where each relationship is known from. A relationship without evidence does not exist.
CREATE TABLE edge_evidence (
  edge_id TEXT NOT NULL REFERENCES system_edges(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('declared', 'static', 'runtime', 'inferred')),
  source_ref TEXT NOT NULL,
  repository_id TEXT,
  commit_oid TEXT,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (edge_id, kind, source_ref)
);
CREATE INDEX edge_evidence_repository ON edge_evidence(repository_id);

CREATE TABLE contracts (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  version TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  provider_component TEXT NOT NULL,
  provider_repository TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  compatibility_policy TEXT NOT NULL,
  -- Operations or symbols the contract exposes, used to look for consumers.
  surface_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

-- Every distinct content a contract has had.
CREATE TABLE contract_versions (
  workspace_id TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  version TEXT NOT NULL,
  commit_oid TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, contract_id, content_hash)
);

-- What was indexed of each repository, so unchanged repositories are not scanned again.
CREATE TABLE index_state (
  workspace_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('indexed', 'skipped')),
  reason TEXT,
  revision_key TEXT,
  commit_oid TEXT,
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, repository_id)
);
ALTER TABLE components ADD COLUMN package_name TEXT;
`,
  },
  {
    version: 4,
    sql: `
-- Facts obtained from technology sources, with when they were retrieved and when they expire.
CREATE TABLE technology_facts (
  source TEXT NOT NULL,
  predicate TEXT NOT NULL,
  subject TEXT NOT NULL,
  value_json TEXT NOT NULL,
  retrieved_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (source, predicate, subject)
);

-- Decisions of the Dependency Admission Controller. Append-only: a new evaluation is a new row.
CREATE TABLE dependency_admissions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  ecosystem TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('admitted', 'rejected', 'blocked')),
  decision_json TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  -- An admission is only as good as the security evidence behind it.
  valid_until TEXT NOT NULL
);
CREATE INDEX dependency_admissions_lookup ON dependency_admissions(workspace_id, ecosystem, name, version);
CREATE TRIGGER dependency_admissions_no_update BEFORE UPDATE ON dependency_admissions
BEGIN SELECT RAISE(ABORT, 'admission decisions are append-only'); END;
`,
  },
  {
    version: 5,
    sql: `
-- Symbol index: declarations found by static analysis, per repository.
CREATE TABLE symbols (
  workspace_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  file TEXT NOT NULL,
  line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  signature TEXT NOT NULL,
  exported INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX symbols_repository ON symbols(workspace_id, repository_id);
CREATE INDEX symbols_name ON symbols(workspace_id, name);

CREATE TABLE symbol_index_state (
  workspace_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  revision_key TEXT NOT NULL,
  symbols INTEGER NOT NULL,
  files INTEGER NOT NULL,
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, repository_id)
);

-- Working set of a task: what survives between inferences and across a resume.
CREATE TABLE working_sets (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Who may read an artifact back: it inherits the restrictions of where it came from.
CREATE TABLE artifact_acl (
  digest TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  task_id TEXT,
  repository_id TEXT,
  PRIMARY KEY (digest, workspace_id)
);
`,
  },
  {
    version: 6,
    sql: `
-- Durable runs. The whole run state is one document guarded by a revision: a writer that
-- presents a stale revision is rejected instead of overwriting newer state.
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  -- Only one coordinator drives a run at a time.
  lease_pid INTEGER,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX runs_task ON runs(task_id);
`,
  },
  {
    version: 7,
    sql: `
-- Connections to tools outside HDP. What runs is the approved copy of the manifest kept
-- here, not the file it was read from.
CREATE TABLE connections (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
-- Catalog of tools. Schemas stay here and are read one at a time, on demand.
CREATE TABLE tools (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  side_effects TEXT NOT NULL,
  terms TEXT NOT NULL,
  schema_digest TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  -- Set when the schema cannot be enforced; such a tool is listed but cannot be called.
  unavailable TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX tools_connection ON tools(workspace_id, connection_id);
-- Operations with an effect outside HDP: the intention is written before the call.
CREATE TABLE tool_operations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  task_id TEXT,
  tool_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  external_ref TEXT,
  result_ref TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE TABLE tool_calls (
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  calls INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, task_id)
);
-- A stored result inherits the restriction of the tools it came from.
CREATE TABLE tool_artifacts (
  digest TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  PRIMARY KEY (digest, workspace_id, tool_id)
);
CREATE TABLE snippets (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id, version)
);
CREATE TABLE knowledge_sources (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  indexed_at TEXT,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE knowledge_chunks (
  workspace_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  path TEXT NOT NULL,
  heading TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  text TEXT NOT NULL,
  terms TEXT NOT NULL,
  digest TEXT NOT NULL,
  file_digest TEXT NOT NULL
);
CREATE INDEX knowledge_chunks_source ON knowledge_chunks(workspace_id, source_id, path);
`,
  },
  {
    version: 8,
    sql: `
-- Shared, structured coordination state. Every key has an owner and a version.
CREATE TABLE blackboard (
  workspace_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  version INTEGER NOT NULL,
  owner TEXT NOT NULL,
  written_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, scope, key)
);
-- A change across repositories. Its operations are independent: there is no global commit.
CREATE TABLE change_sets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  lease_pid INTEGER,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX change_sets_workspace ON change_sets(workspace_id, task_id);
CREATE TABLE system_evidence (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  change_set_id TEXT NOT NULL,
  status TEXT NOT NULL,
  composition_digest TEXT NOT NULL,
  body_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX system_evidence_change_set ON system_evidence(change_set_id);
-- The integration checks a person approved. Commands that changed since are not run.
CREATE TABLE integration_profiles (
  workspace_id TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL
);
`,
  },
  {
    version: 9,
    sql: `
-- Plugins a person enabled, pinned to the exact content that was reviewed.
CREATE TABLE extensions (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  dir TEXT NOT NULL,
  integrity TEXT NOT NULL,
  state TEXT NOT NULL,
  trusted INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
`,
  },
  {
    version: 10,
    sql: `
-- Advisories a person accepted on one exact package version, until a date.
CREATE TABLE supply_chain_exceptions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  ecosystem TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  advisories_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX supply_chain_exceptions_lookup ON supply_chain_exceptions(workspace_id, ecosystem, name, version);
-- One change applied to many repositories, in cohorts. Its items are independent.
CREATE TABLE batch_changes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX batch_changes_workspace ON batch_changes(workspace_id);
`,
  },
  {
    version: 11,
    sql: `
-- Memory with namespaces, provenance and a lifecycle. Experiences are records of this table.
CREATE TABLE memory_records (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  category TEXT NOT NULL,
  scope TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  status TEXT NOT NULL,
  state_json TEXT NOT NULL,
  -- For experiences: the run they describe, so that a run is collected once.
  source_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX memory_records_namespace ON memory_records(workspace_id, scope, namespace_id);
CREATE UNIQUE INDEX memory_records_source ON memory_records(workspace_id, source_key) WHERE source_key IS NOT NULL;
-- Which repositories allow what happens in them to be learned from, and how far it may go.
CREATE TABLE learning_permissions (
  workspace_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  share TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, repository_id)
);
-- Versions of skills: candidates, what is active, and what can be gone back to.
CREATE TABLE skill_versions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  status TEXT NOT NULL,
  digest TEXT NOT NULL,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX skill_versions_skill ON skill_versions(workspace_id, skill_id);
CREATE TABLE skill_evaluations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX skill_evaluations_candidate ON skill_evaluations(workspace_id, candidate_id);
-- Tasks created by the learning pipeline: they are charged to its budget, and a replay
-- runs with the exact skill text it is measuring.
CREATE TABLE learning_tasks (
  task_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  skill_override_json TEXT,
  created_at TEXT NOT NULL
);
-- What was true the last time knowledge was refreshed, to tell what changed since.
CREATE TABLE knowledge_facts (
  workspace_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  value TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, fact_id)
);
`,
  },
  {
    version: 12,
    sql: `
-- Experiments on the configuration of the harness, and what each measurement showed.
CREATE TABLE experiments (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  status TEXT NOT NULL,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE experiment_results (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  experiment_id TEXT NOT NULL REFERENCES experiments(id),
  decision TEXT NOT NULL,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX experiment_results_experiment ON experiment_results(experiment_id);
-- Texts of harness.yaml that were in use, so that a promotion can be gone back from.
CREATE TABLE harness_versions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  status TEXT NOT NULL,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Incidents brought in from production: what was observed, apart from what is supposed.
CREATE TABLE incidents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  status TEXT NOT NULL,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, external_id)
);
`,
  },
  {
    version: 13,
    sql: `
-- The journal as a chain: each event carries the hash of the one before it and its own.
ALTER TABLE events ADD COLUMN prev_hash TEXT;
ALTER TABLE events ADD COLUMN hash TEXT;
`,
    // Events written before the chain existed are chained in the order they were recorded.
    apply(db) {
      const rows = db
        .prepare('SELECT * FROM events ORDER BY sequence ASC')
        .all() as unknown as (ChainedEventRow & {
        sequence: number;
      })[];
      if (rows.length === 0) return;
      db.exec('DROP TRIGGER events_no_update');
      const update = db.prepare('UPDATE events SET prev_hash = ?, hash = ? WHERE sequence = ?');
      let previous = GENESIS_HASH;
      for (const row of rows) {
        const hash = eventHash(previous, row);
        update.run(previous, hash, row.sequence);
        previous = hash;
      }
      db.exec(`CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;`);
    },
  },
];

/** The schema version this HDP writes: the last migration. */
export const SCHEMA_VERSION = MIGRATIONS.at(-1)?.version ?? 0;
