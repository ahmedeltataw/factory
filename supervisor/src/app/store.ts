import { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 10
const ASCII_WHITESPACE = 'char(32, 9, 10, 13, 12, 11)'
const MIGRATIONS: Readonly<Record<number, string | readonly string[]>> = {
  1: 'CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL)',
  2: 'CREATE INDEX projects_name_idx ON projects(name)',
  3: `
    CREATE TABLE commands (
      id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id, ${ASCII_WHITESPACE})) > 0),
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT CHECK (length(trim(project_id, ${ASCII_WHITESPACE})) > 0),
      kind TEXT NOT NULL CHECK (length(trim(kind, ${ASCII_WHITESPACE})) > 0),
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      created_at TEXT NOT NULL
    );
    CREATE TRIGGER commands_no_update BEFORE UPDATE ON commands
    BEGIN SELECT RAISE(ABORT, 'commands are append-only'); END;
    CREATE TRIGGER commands_no_delete BEFORE DELETE ON commands
    BEGIN SELECT RAISE(ABORT, 'commands are append-only'); END;
    CREATE TRIGGER commands_no_replace BEFORE INSERT ON commands
    WHEN EXISTS (SELECT 1 FROM commands WHERE id = NEW.id)
    BEGIN SELECT RAISE(IGNORE); END;
  `,
  4: `
    CREATE TABLE supervisor_lease (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      owner_id TEXT NOT NULL CHECK (length(trim(owner_id, ${ASCII_WHITESPACE})) > 0),
      generation INTEGER NOT NULL CHECK (generation > 0),
      heartbeat_ms INTEGER NOT NULL CHECK (heartbeat_ms >= 0),
      status TEXT NOT NULL CHECK (status IN ('active', 'released'))
    )
  `,
  5: [
    `CREATE TABLE project_config (project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id), repo_path TEXT NOT NULL, base_ref TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE command_outcomes (command_id TEXT PRIMARY KEY NOT NULL REFERENCES commands(id), outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'rejected')), reason TEXT, lease_generation INTEGER NOT NULL, applied_at TEXT NOT NULL)`,
    `CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id), created_by_command TEXT NOT NULL UNIQUE REFERENCES commands(id), title TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped', 'done')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE attempts (id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id), attempt_no INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'interrupted', 'killed')), exit_code INTEGER, error_class TEXT, lease_generation INTEGER NOT NULL, started_at TEXT, ended_at TEXT, UNIQUE(task_id, attempt_no))`,
    `CREATE UNIQUE INDEX attempts_one_live_per_task ON attempts(task_id) WHERE status IN ('pending', 'running')`,
    `CREATE TABLE workers (attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES attempts(id), nonce TEXT NOT NULL UNIQUE, pid INTEGER, state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'exited', 'killed', 'lost')), worktree_path TEXT NOT NULL, heartbeat_ms INTEGER, started_at TEXT, ended_at TEXT)`,
    `CREATE TABLE outbox (id TEXT PRIMARY KEY NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')), tries INTEGER NOT NULL, next_attempt_ms INTEGER NOT NULL, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE evidence (attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES attempts(id), base_sha TEXT NOT NULL, head_sha TEXT NOT NULL, files_json TEXT NOT NULL, stdout_sha256 TEXT NOT NULL, stderr_sha256 TEXT NOT NULL, recorded_at TEXT NOT NULL)`,
    `CREATE TRIGGER command_outcomes_no_update BEFORE UPDATE ON command_outcomes BEGIN SELECT RAISE(ABORT, 'command_outcomes are append-only'); END`,
    `CREATE TRIGGER command_outcomes_no_delete BEFORE DELETE ON command_outcomes BEGIN SELECT RAISE(ABORT, 'command_outcomes are append-only'); END`,
    `CREATE TRIGGER evidence_no_update BEFORE UPDATE ON evidence BEGIN SELECT RAISE(ABORT, 'evidence is immutable'); END`,
    `CREATE TRIGGER evidence_no_delete BEFORE DELETE ON evidence BEGIN SELECT RAISE(ABORT, 'evidence is immutable'); END`,
  ],
  6: [
    `ALTER TABLE tasks ADD COLUMN scope_json TEXT NOT NULL DEFAULT '["."]' CHECK (json_valid(scope_json))`,
    `ALTER TABLE tasks ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10)`,
    `ALTER TABLE tasks ADD COLUMN timeout_ms INTEGER CHECK (timeout_ms IS NULL OR timeout_ms BETWEEN 1000 AND 86400000)`,
    `ALTER TABLE tasks ADD COLUMN attempt_base INTEGER NOT NULL DEFAULT 0 CHECK (attempt_base >= 0)`,
    `ALTER TABLE tasks ADD COLUMN not_before_ms INTEGER NOT NULL DEFAULT 0 CHECK (not_before_ms >= 0)`,
    `ALTER TABLE attempts ADD COLUMN deadline_ms INTEGER CHECK (deadline_ms IS NULL OR deadline_ms >= 0)`,
  ],
  7: [
    `CREATE TABLE phases (project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL CHECK (name IN ('intake','development','qa','devops','handover')), ord INTEGER NOT NULL CHECK (ord BETWEEN 1 AND 5), status TEXT NOT NULL CHECK (status IN ('locked','open','done')), opened_at TEXT, closed_at TEXT, PRIMARY KEY (project_id, name), UNIQUE (project_id, ord), CHECK (ord = CASE name WHEN 'intake' THEN 1 WHEN 'development' THEN 2 WHEN 'qa' THEN 3 WHEN 'devops' THEN 4 WHEN 'handover' THEN 5 END))`,
    `CREATE UNIQUE INDEX phases_one_open ON phases(project_id) WHERE status = 'open'`,
    `CREATE TRIGGER phases_no_delete BEFORE DELETE ON phases BEGIN SELECT RAISE(ABORT, 'phases are permanent'); END`,
    `ALTER TABLE tasks ADD COLUMN phase TEXT NOT NULL DEFAULT 'intake' CHECK (phase IN ('intake','development','qa','devops','handover'))`,
    `CREATE TABLE task_deps (task_id TEXT NOT NULL REFERENCES tasks(id), depends_on TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY (task_id, depends_on), CHECK (task_id <> depends_on))`,
    `CREATE TRIGGER task_deps_no_update BEFORE UPDATE ON task_deps BEGIN SELECT RAISE(ABORT, 'task_deps are immutable'); END`,
    `CREATE TRIGGER task_deps_no_delete BEFORE DELETE ON task_deps BEGIN SELECT RAISE(ABORT, 'task_deps are immutable'); END`,
    `INSERT INTO phases (project_id, name, ord, status, opened_at) SELECT projects.id, phase.name, phase.ord, CASE WHEN phase.ord = 1 THEN 'open' ELSE 'locked' END, CASE WHEN phase.ord = 1 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END FROM projects CROSS JOIN (SELECT 'intake' AS name, 1 AS ord UNION ALL SELECT 'development', 2 UNION ALL SELECT 'qa', 3 UNION ALL SELECT 'devops', 4 UNION ALL SELECT 'handover', 5) AS phase`,
  ],
  8: [
    `CREATE TABLE github_events (event_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id), repo TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('issue.opened','issue.comment')), actor_id INTEGER NOT NULL, actor_login TEXT NOT NULL, issue INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('ignored','pending','approved','rejected')), reason TEXT, title TEXT, scope_json TEXT, basis_json TEXT, text TEXT NOT NULL, text_trust TEXT NOT NULL CHECK (text_trust = 'untrusted'), text_sha256 TEXT NOT NULL, event_at TEXT NOT NULL, received_at TEXT NOT NULL, decided_at TEXT, decided_by_command TEXT REFERENCES commands(id), task_id TEXT REFERENCES tasks(id), PRIMARY KEY (project_id, event_id))`,
    `CREATE TABLE github_cursor (project_id TEXT NOT NULL REFERENCES projects(id), repo TEXT NOT NULL, etag TEXT, next_poll_ms INTEGER NOT NULL, error TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (project_id, repo))`,
    `CREATE TRIGGER github_events_no_delete BEFORE DELETE ON github_events BEGIN SELECT RAISE(ABORT, 'github_events are permanent'); END`,
    `CREATE TRIGGER github_events_immutable BEFORE UPDATE ON github_events BEGIN SELECT RAISE(ABORT, 'github_events is immutable') WHERE OLD.status <> 'pending' OR NEW.status NOT IN ('approved', 'rejected') OR (NEW.status = 'approved' AND NEW.task_id IS NULL) OR NEW.event_id IS NOT OLD.event_id OR NEW.project_id IS NOT OLD.project_id OR NEW.repo IS NOT OLD.repo OR NEW.kind IS NOT OLD.kind OR NEW.actor_id IS NOT OLD.actor_id OR NEW.actor_login IS NOT OLD.actor_login OR NEW.issue IS NOT OLD.issue OR NEW.title IS NOT OLD.title OR NEW.scope_json IS NOT OLD.scope_json OR NEW.basis_json IS NOT OLD.basis_json OR NEW.text IS NOT OLD.text OR NEW.text_trust IS NOT OLD.text_trust OR NEW.text_sha256 IS NOT OLD.text_sha256 OR NEW.event_at IS NOT OLD.event_at OR NEW.received_at IS NOT OLD.received_at; END`,
    `CREATE TRIGGER github_events_pending_check BEFORE INSERT ON github_events WHEN NEW.status = 'pending' AND (NEW.title IS NULL OR length(trim(NEW.title)) = 0 OR NEW.scope_json IS NULL OR length(trim(NEW.scope_json)) = 0) BEGIN SELECT RAISE(ABORT, 'pending github_events must have title and scope_json'); END`,
  ],
  9: [
    `CREATE TABLE project_limits (project_id TEXT PRIMARY KEY REFERENCES projects(id), max_parallel INTEGER NOT NULL CHECK (max_parallel >= 1), updated_at TEXT NOT NULL)`,
    `CREATE TABLE quota_windows (project_id TEXT NOT NULL REFERENCES projects(id), provider TEXT NOT NULL, window_ms INTEGER NOT NULL CHECK (window_ms >= 1000), max_units INTEGER NOT NULL CHECK (max_units >= 1), updated_at TEXT NOT NULL, PRIMARY KEY (project_id, provider))`,
    `CREATE TABLE quota_reservations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id), provider TEXT NOT NULL, units INTEGER NOT NULL CHECK (units = 1), state TEXT NOT NULL CHECK (state IN ('reserved','settled','released')), reserved_at_ms INTEGER NOT NULL, closed_at_ms INTEGER)`,
    `CREATE TRIGGER quota_reservations_state BEFORE UPDATE OF state ON quota_reservations BEGIN SELECT RAISE(ABORT, 'invalid quota reservation state transition') WHERE OLD.state <> 'reserved' OR NEW.state NOT IN ('settled', 'released'); END`,
    `CREATE TRIGGER quota_reservations_no_delete BEFORE DELETE ON quota_reservations BEGIN SELECT RAISE(ABORT, 'quota_reservations are permanent'); END`,
    `CREATE TABLE budget_caps (project_id TEXT NOT NULL REFERENCES projects(id), level TEXT NOT NULL CHECK (level IN ('project','phase','task')), key TEXT NOT NULL, cap_units INTEGER NOT NULL CHECK (cap_units >= 1), updated_at TEXT NOT NULL, PRIMARY KEY (project_id, level, key))`,
    `ALTER TABLE tasks ADD COLUMN provider TEXT NOT NULL DEFAULT 'default'`,
    `CREATE INDEX quota_reservations_window ON quota_reservations(project_id, provider, reserved_at_ms)`,
  ],
  10: [
    `CREATE TABLE brain_calls (
      call_id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id),
      idempotency_key TEXT NOT NULL,
      call_type TEXT NOT NULL CHECK (call_type IN ('plan','answer','unblock','triage','arbitrate','change-impact','milestone-review')),
      trigger_kind TEXT NOT NULL,
      trigger_version INTEGER NOT NULL CHECK (typeof(trigger_version) = 'integer' AND trigger_version >= 1),
      task_id TEXT REFERENCES tasks(id),
      status TEXT NOT NULL CHECK (status IN ('pending','ok','insufficient_evidence','escalated','vetoed','failed')),
      escalation_reason TEXT CHECK (escalation_reason IN ('brain-recovery-exhausted','brain-unavailable','model-escalated')),
      input_hash TEXT NOT NULL,
      prefix_hash TEXT NOT NULL,
      card_versions_json TEXT NOT NULL,
      memory_query_ids_json TEXT NOT NULL,
      final_output_hash TEXT,
      final_output_json TEXT,
      vetoes_json TEXT NOT NULL DEFAULT '[]',
      started_at TEXT NOT NULL,
      ended_at TEXT,
      UNIQUE (project_id, idempotency_key)
    ) WITHOUT ROWID`,
    `CREATE INDEX brain_calls_project_type ON brain_calls(project_id, call_type, started_at)`,
    `CREATE TRIGGER brain_calls_no_replace BEFORE INSERT ON brain_calls
      WHEN EXISTS (
        SELECT 1 FROM brain_calls
        WHERE call_id = NEW.call_id
           OR (project_id = NEW.project_id AND idempotency_key = NEW.idempotency_key)
      )
      BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: brain_calls are permanent'); END`,
    `CREATE TRIGGER brain_calls_no_delete BEFORE DELETE ON brain_calls BEGIN SELECT RAISE(ABORT, 'brain_calls are permanent'); END`,
    `CREATE TRIGGER brain_calls_terminal_immutable BEFORE UPDATE ON brain_calls
      BEGIN SELECT RAISE(ABORT, 'brain_calls inputs and terminal outcomes are immutable')
      WHERE OLD.status <> 'pending' OR NEW.status = 'pending'
        OR NEW.call_id IS NOT OLD.call_id
        OR NEW.project_id IS NOT OLD.project_id
        OR NEW.idempotency_key IS NOT OLD.idempotency_key
        OR NEW.call_type IS NOT OLD.call_type
        OR NEW.trigger_kind IS NOT OLD.trigger_kind
        OR NEW.trigger_version IS NOT OLD.trigger_version
        OR NEW.task_id IS NOT OLD.task_id
        OR NEW.input_hash IS NOT OLD.input_hash
        OR NEW.prefix_hash IS NOT OLD.prefix_hash
        OR NEW.card_versions_json IS NOT OLD.card_versions_json
        OR NEW.memory_query_ids_json IS NOT OLD.memory_query_ids_json
        OR NEW.started_at IS NOT OLD.started_at;
      END`,
    `CREATE TABLE brain_call_attempts (
      id TEXT PRIMARY KEY NOT NULL,
      call_id TEXT NOT NULL REFERENCES brain_calls(call_id),
      attempt_no INTEGER NOT NULL CHECK (typeof(attempt_no) = 'integer' AND attempt_no >= 1 AND attempt_no <= 3),
      stage TEXT NOT NULL CHECK (stage IN ('primary','repair','cross_family_retry')),
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      model_family TEXT NOT NULL,
      cli_version TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('valid','invalid_output','provider_error','vetoed')),
      raw_output TEXT,
      output_hash TEXT,
      error_detail TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      UNIQUE (call_id, attempt_no)
    ) WITHOUT ROWID`,
    `CREATE TRIGGER brain_call_attempts_no_replace BEFORE INSERT ON brain_call_attempts
      WHEN EXISTS (
        SELECT 1 FROM brain_call_attempts
        WHERE id = NEW.id
           OR (call_id = NEW.call_id AND attempt_no = NEW.attempt_no)
      )
      BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: brain_call_attempts are permanent'); END`,
    `CREATE TRIGGER brain_call_attempts_no_delete BEFORE DELETE ON brain_call_attempts BEGIN SELECT RAISE(ABORT, 'brain_call_attempts are permanent'); END`,
    `CREATE TRIGGER brain_call_attempts_immutable BEFORE UPDATE ON brain_call_attempts BEGIN SELECT RAISE(ABORT, 'brain_call_attempts are immutable'); END`,
    `CREATE TABLE brain_overrides (
      id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id),
      call_id TEXT REFERENCES brain_calls(call_id),
      author TEXT NOT NULL,
      reason TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      expires_at TEXT,
      followup_adr TEXT,
      created_by_command TEXT NOT NULL REFERENCES commands(id),
      created_at TEXT NOT NULL
    ) WITHOUT ROWID`,
    `CREATE TRIGGER brain_overrides_no_replace BEFORE INSERT ON brain_overrides
      WHEN EXISTS (SELECT 1 FROM brain_overrides WHERE id = NEW.id)
      BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: brain_overrides are permanent'); END`,
    `CREATE TRIGGER brain_overrides_no_delete BEFORE DELETE ON brain_overrides BEGIN SELECT RAISE(ABORT, 'brain_overrides are permanent'); END`,
    `CREATE TRIGGER brain_overrides_immutable BEFORE UPDATE ON brain_overrides BEGIN SELECT RAISE(ABORT, 'brain_overrides are immutable'); END`,
  ],
}

function version(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  return Number(row?.user_version)
}

function migrate(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const current = version(db)
    if (current > SCHEMA_VERSION) throw new Error(`store: unsupported schema version ${current}`)
    for (let next = current + 1; next <= SCHEMA_VERSION; next++) {
      const sql = MIGRATIONS[next]
      if (sql === undefined) throw new Error(`store: missing migration ${next}`)
      if (typeof sql === 'string') db.exec(sql)
      else for (const statement of sql) db.exec(statement)
      db.exec(`PRAGMA user_version = ${next}`)
    }
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* the failed migration may already have ended the transaction */ }
    throw error
  }
}

/** Open and migrate the storage database; the caller owns and closes the connection. */
export function openStore(path: string): DatabaseSync {
  for (let attempt = 1; ; attempt++) {
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(path)
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA busy_timeout = 5000')
      const current = version(db)
      if (current > SCHEMA_VERSION) throw new Error(`store: unsupported schema version ${current}`)
      const journal = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: string } | undefined
      if (journal?.journal_mode !== 'wal') throw new Error('store: WAL journal mode is required')
      migrate(db)
      return db
    } catch (error) {
      try { db?.close() } catch { /* Preserve the original opening error. */ }
      if ((((error as { errcode?: number } | null)?.errcode ?? 0) & 0xff) !== 10 || attempt === 5) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
    }
  }
}
