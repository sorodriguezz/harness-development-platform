// Incremental migrations. Only tables backing a capability that MVP 1 exercises exist here
// (spec §4.3: do not create every logical table up front).

export const MIGRATIONS: readonly { version: number; sql: string }[] = [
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
];
