import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openStore } from '../../supervisor/src/app/store.ts'
import { CURRENT_SCHEMA_VERSION, FUTURE_SCHEMA_VERSION } from './helpers/status-shape.ts'

const ASCII_WHITESPACE = 'char(32, 9, 10, 13, 12, 11)'

const V10_DDL = [
  'CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL)',
  'CREATE INDEX projects_name_idx ON projects(name)',
  `CREATE TABLE commands (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id, ${ASCII_WHITESPACE})) > 0),
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT CHECK (length(trim(project_id, ${ASCII_WHITESPACE})) > 0),
    kind TEXT NOT NULL CHECK (length(trim(kind, ${ASCII_WHITESPACE})) > 0),
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    created_at TEXT NOT NULL
  )`,
  `CREATE TRIGGER commands_no_update BEFORE UPDATE ON commands BEGIN SELECT RAISE(ABORT, 'commands are append-only'); END`,
  `CREATE TRIGGER commands_no_delete BEFORE DELETE ON commands BEGIN SELECT RAISE(ABORT, 'commands are append-only'); END`,
  `CREATE TRIGGER commands_no_replace BEFORE INSERT ON commands WHEN EXISTS (SELECT 1 FROM commands WHERE id = NEW.id) BEGIN SELECT RAISE(IGNORE); END`,
  `CREATE TABLE supervisor_lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner_id TEXT NOT NULL CHECK (length(trim(owner_id, ${ASCII_WHITESPACE})) > 0),
    generation INTEGER NOT NULL CHECK (generation > 0),
    heartbeat_ms INTEGER NOT NULL CHECK (heartbeat_ms >= 0),
    status TEXT NOT NULL CHECK (status IN ('active', 'released'))
  )`,
  `CREATE TABLE project_config (project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id), repo_path TEXT NOT NULL, base_ref TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE command_outcomes (command_id TEXT PRIMARY KEY NOT NULL REFERENCES commands(id), outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'rejected')), reason TEXT, lease_generation INTEGER NOT NULL, applied_at TEXT NOT NULL)`,
  `CREATE TABLE tasks (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    created_by_command TEXT NOT NULL UNIQUE REFERENCES commands(id),
    title TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped', 'done')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    scope_json TEXT NOT NULL DEFAULT '["."]' CHECK (json_valid(scope_json)),
    max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
    timeout_ms INTEGER CHECK (timeout_ms IS NULL OR timeout_ms BETWEEN 1000 AND 86400000),
    attempt_base INTEGER NOT NULL DEFAULT 0 CHECK (attempt_base >= 0),
    not_before_ms INTEGER NOT NULL DEFAULT 0 CHECK (not_before_ms >= 0),
    phase TEXT NOT NULL DEFAULT 'intake' CHECK (phase IN ('intake','development','qa','devops','handover')),
    provider TEXT NOT NULL DEFAULT 'default'
  )`,
  `CREATE TABLE attempts (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    attempt_no INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'interrupted', 'killed')),
    exit_code INTEGER,
    error_class TEXT,
    lease_generation INTEGER NOT NULL,
    started_at TEXT,
    ended_at TEXT,
    deadline_ms INTEGER CHECK (deadline_ms IS NULL OR deadline_ms >= 0),
    UNIQUE(task_id, attempt_no)
  )`,
  `CREATE UNIQUE INDEX attempts_one_live_per_task ON attempts(task_id) WHERE status IN ('pending', 'running')`,
  `CREATE TABLE workers (attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES attempts(id), nonce TEXT NOT NULL UNIQUE, pid INTEGER, state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'exited', 'killed', 'lost')), worktree_path TEXT NOT NULL, heartbeat_ms INTEGER, started_at TEXT, ended_at TEXT)`,
  `CREATE TABLE outbox (id TEXT PRIMARY KEY NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')), tries INTEGER NOT NULL, next_attempt_ms INTEGER NOT NULL, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE evidence (attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES attempts(id), base_sha TEXT NOT NULL, head_sha TEXT NOT NULL, files_json TEXT NOT NULL, stdout_sha256 TEXT NOT NULL, stderr_sha256 TEXT NOT NULL, recorded_at TEXT NOT NULL)`,
  `CREATE TRIGGER command_outcomes_no_update BEFORE UPDATE ON command_outcomes BEGIN SELECT RAISE(ABORT, 'command_outcomes are append-only'); END`,
  `CREATE TRIGGER command_outcomes_no_delete BEFORE DELETE ON command_outcomes BEGIN SELECT RAISE(ABORT, 'command_outcomes are append-only'); END`,
  `CREATE TRIGGER evidence_no_update BEFORE UPDATE ON evidence BEGIN SELECT RAISE(ABORT, 'evidence is immutable'); END`,
  `CREATE TRIGGER evidence_no_delete BEFORE DELETE ON evidence BEGIN SELECT RAISE(ABORT, 'evidence is immutable'); END`,
  `CREATE TABLE phases (project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL CHECK (name IN ('intake','development','qa','devops','handover')), ord INTEGER NOT NULL CHECK (ord BETWEEN 1 AND 5), status TEXT NOT NULL CHECK (status IN ('locked','open','done')), opened_at TEXT, closed_at TEXT, PRIMARY KEY (project_id, name), UNIQUE (project_id, ord), CHECK (ord = CASE name WHEN 'intake' THEN 1 WHEN 'development' THEN 2 WHEN 'qa' THEN 3 WHEN 'devops' THEN 4 WHEN 'handover' THEN 5 END))`,
  `CREATE UNIQUE INDEX phases_one_open ON phases(project_id) WHERE status = 'open'`,
  `CREATE TRIGGER phases_no_delete BEFORE DELETE ON phases BEGIN SELECT RAISE(ABORT, 'phases are permanent'); END`,
  `CREATE TABLE task_deps (task_id TEXT NOT NULL REFERENCES tasks(id), depends_on TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY (task_id, depends_on), CHECK (task_id <> depends_on))`,
  `CREATE TRIGGER task_deps_no_update BEFORE UPDATE ON task_deps BEGIN SELECT RAISE(ABORT, 'task_deps are immutable'); END`,
  `CREATE TRIGGER task_deps_no_delete BEFORE DELETE ON task_deps BEGIN SELECT RAISE(ABORT, 'task_deps are immutable'); END`,
  `CREATE TABLE github_events (event_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id), repo TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('issue.opened','issue.comment')), actor_id INTEGER NOT NULL, actor_login TEXT NOT NULL, issue INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('ignored','pending','approved','rejected')), reason TEXT, title TEXT, scope_json TEXT, basis_json TEXT, text TEXT NOT NULL, text_trust TEXT NOT NULL CHECK (text_trust = 'untrusted'), text_sha256 TEXT NOT NULL, event_at TEXT NOT NULL, received_at TEXT NOT NULL, decided_at TEXT, decided_by_command TEXT REFERENCES commands(id), task_id TEXT REFERENCES tasks(id), PRIMARY KEY (project_id, event_id))`,
  `CREATE TABLE github_cursor (project_id TEXT NOT NULL REFERENCES projects(id), repo TEXT NOT NULL, etag TEXT, next_poll_ms INTEGER NOT NULL, error TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (project_id, repo))`,
  `CREATE TRIGGER github_events_no_delete BEFORE DELETE ON github_events BEGIN SELECT RAISE(ABORT, 'github_events are permanent'); END`,
  `CREATE TRIGGER github_events_immutable BEFORE UPDATE ON github_events BEGIN SELECT RAISE(ABORT, 'github_events is immutable') WHERE OLD.status <> 'pending' OR NEW.status NOT IN ('approved', 'rejected') OR (NEW.status = 'approved' AND NEW.task_id IS NULL) OR NEW.event_id IS NOT OLD.event_id OR NEW.project_id IS NOT OLD.project_id OR NEW.repo IS NOT OLD.repo OR NEW.kind IS NOT OLD.kind OR NEW.actor_id IS NOT OLD.actor_id OR NEW.actor_login IS NOT OLD.actor_login OR NEW.issue IS NOT OLD.issue OR NEW.title IS NOT OLD.title OR NEW.scope_json IS NOT OLD.scope_json OR NEW.basis_json IS NOT OLD.basis_json OR NEW.text IS NOT OLD.text OR NEW.text_trust IS NOT OLD.text_trust OR NEW.text_sha256 IS NOT OLD.text_sha256 OR NEW.event_at IS NOT OLD.event_at OR NEW.received_at IS NOT OLD.received_at; END`,
  `CREATE TRIGGER github_events_pending_check BEFORE INSERT ON github_events WHEN NEW.status = 'pending' AND (NEW.title IS NULL OR length(trim(NEW.title)) = 0 OR NEW.scope_json IS NULL OR length(trim(NEW.scope_json)) = 0) BEGIN SELECT RAISE(ABORT, 'pending github_events must have title and scope_json'); END`,
  `CREATE TABLE project_limits (project_id TEXT PRIMARY KEY REFERENCES projects(id), max_parallel INTEGER NOT NULL CHECK (max_parallel >= 1), updated_at TEXT NOT NULL)`,
  `CREATE TABLE quota_windows (project_id TEXT NOT NULL REFERENCES projects(id), provider TEXT NOT NULL, window_ms INTEGER NOT NULL CHECK (window_ms >= 1000), max_units INTEGER NOT NULL CHECK (max_units >= 1), updated_at TEXT NOT NULL, PRIMARY KEY (project_id, provider))`,
  `CREATE TABLE quota_reservations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id), provider TEXT NOT NULL, units INTEGER NOT NULL CHECK (units = 1), state TEXT NOT NULL CHECK (state IN ('reserved','settled','released')), reserved_at_ms INTEGER NOT NULL, closed_at_ms INTEGER)`,
  `CREATE TRIGGER quota_reservations_state BEFORE UPDATE OF state ON quota_reservations BEGIN SELECT RAISE(ABORT, 'invalid quota reservation state transition') WHERE OLD.state <> 'reserved' OR NEW.state NOT IN ('settled', 'released'); END`,
  `CREATE TRIGGER quota_reservations_no_delete BEFORE DELETE ON quota_reservations BEGIN SELECT RAISE(ABORT, 'quota_reservations are permanent'); END`,
  `CREATE TABLE budget_caps (project_id TEXT NOT NULL REFERENCES projects(id), level TEXT NOT NULL CHECK (level IN ('project','phase','task')), key TEXT NOT NULL, cap_units INTEGER NOT NULL CHECK (cap_units >= 1), updated_at TEXT NOT NULL, PRIMARY KEY (project_id, level, key))`,
  `CREATE INDEX quota_reservations_window ON quota_reservations(project_id, provider, reserved_at_ms)`,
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
  `PRAGMA user_version = 10`,
]

const V10_TABLES = [
  'projects',
  'project_config',
  'commands',
  'command_outcomes',
  'supervisor_lease',
  'phases',
  'tasks',
  'task_deps',
  'attempts',
  'workers',
  'outbox',
  'evidence',
  'github_events',
  'github_cursor',
  'project_limits',
  'quota_windows',
  'quota_reservations',
  'budget_caps',
  'brain_calls',
  'brain_call_attempts',
  'brain_overrides',
] as const

const V11_TABLES = [
  'attempt_targets',
  'muse_cursor',
  'muse_messages',
  'qa_runs',
  'review_debts',
] as const

const V11_INDEXES = [
  'muse_messages_card_sha_seq',
  'qa_runs_one_active',
  'review_debts_one_open',
] as const

const SHA40_A = '0123456789abcdef0123456789abcdef01234567'
const SHA40_B = 'fedcba9876543210fedcba9876543210fedcba98'
const SHA64_A = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const SHA64_B = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'

const directories: string[] = []
function tempDir(prefix = 'factory-m9-schema-'): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}${randomUUID()}-`))
  directories.push(dir)
  return dir
}
function databasePath(): string {
  return join(tempDir(), 'state.sqlite')
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function seedV10Database(path: string, workDir: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA foreign_keys = ON')
    for (const sql of V10_DDL) db.exec(sql)
    const nonce1 = randomUUID()
    const nonce2 = randomUUID()
    db.prepare(`
      INSERT INTO projects (id, name, created_at) VALUES ('p1', 'Project One', '2026-12-20T00:00:00.000Z')
    `).run()
    db.prepare(`
      INSERT INTO project_config (project_id, repo_path, base_ref, created_at) VALUES ('p1', ?, 'main', '2026-12-20T00:00:00.000Z')
    `).run(workDir)
    db.exec(`
      INSERT INTO supervisor_lease (id, owner_id, generation, heartbeat_ms, status)
      VALUES (1, 'owner-${nonce1}', 2, 1000, 'released');
      INSERT INTO commands (id, project_id, kind, payload_json, created_at)
      VALUES
        ('c1', 'p1', 'task.create', '{"title":"M9-01 test"}', '2026-12-20T00:00:00.000Z'),
        ('c2', 'p1', 'task.create', '{"title":"M9-02 test"}', '2026-12-20T00:01:00.000Z'),
        ('c3', 'p1', 'brain.override', '{}', '2026-12-20T00:02:00.000Z');
      INSERT INTO command_outcomes (command_id, outcome, reason, lease_generation, applied_at)
      VALUES
        ('c1', 'applied', NULL, 1, '2026-12-20T00:00:01.000Z'),
        ('c2', 'applied', NULL, 1, '2026-12-20T00:01:01.000Z');
      INSERT INTO phases (project_id, name, ord, status, opened_at, closed_at)
      VALUES
        ('p1', 'intake', 1, 'done', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:10.000Z'),
        ('p1', 'development', 2, 'open', '2026-12-20T00:00:10.000Z', NULL),
        ('p1', 'qa', 3, 'locked', NULL, NULL),
        ('p1', 'devops', 4, 'locked', NULL, NULL),
        ('p1', 'handover', 5, 'locked', NULL, NULL);
      INSERT INTO tasks (id, project_id, created_by_command, title, status, created_at, updated_at, scope_json, max_attempts, timeout_ms, attempt_base, not_before_ms, phase, provider)
      VALUES
        ('t1', 'p1', 'c1', 'M9-01 test', 'progress', '2026-12-20T00:00:01.000Z', '2026-12-20T00:00:01.000Z', '["supervisor/src/"]', 3, 60000, 0, 0, 'development', 'default'),
        ('t2', 'p1', 'c2', 'M9-02 test', 'waiting', '2026-12-20T00:01:01.000Z', '2026-12-20T00:01:01.000Z', '["supervisor/src/app/store.ts"]', 3, NULL, 0, 0, 'development', 'claude');
      INSERT INTO task_deps (task_id, depends_on) VALUES ('t2', 't1');
      INSERT INTO attempts (id, task_id, attempt_no, status, exit_code, error_class, lease_generation, started_at, ended_at, deadline_ms)
      VALUES
        ('a1', 't1', 1, 'succeeded', 0, NULL, 1, '2026-12-20T00:00:02.000Z', '2026-12-20T00:00:05.000Z', NULL),
        ('a2', 't2', 1, 'running', NULL, NULL, 2, '2026-12-20T00:01:02.000Z', NULL, 120000);
    `)
    db.prepare(`
      INSERT INTO workers (attempt_id, nonce, pid, state, worktree_path, heartbeat_ms, started_at, ended_at)
      VALUES
        ('a1', ?, 1111, 'exited', ?, 500, '2026-12-20T00:00:02.000Z', '2026-12-20T00:00:05.000Z'),
        ('a2', ?, 2222, 'running', ?, 900, '2026-12-20T00:01:02.000Z', NULL)
    `).run(nonce1, join(workDir, 'wt-1'), nonce2, join(workDir, 'wt-2'))
    db.exec(`
      INSERT INTO outbox (id, idempotency_key, kind, payload_json, status, tries, next_attempt_ms, last_error, created_at, updated_at)
      VALUES ('o1', 'idem-o1', 'evidence.commit', '{}', 'done', 1, 0, NULL, '2026-12-20T00:00:05.000Z', '2026-12-20T00:00:06.000Z');
      INSERT INTO evidence (attempt_id, base_sha, head_sha, files_json, stdout_sha256, stderr_sha256, recorded_at)
      VALUES ('a1', '${SHA40_A}', '${SHA40_B}', '[]', '${SHA64_A}', '${SHA64_B}', '2026-12-20T00:00:05.000Z');
      INSERT INTO github_events (event_id, project_id, repo, kind, actor_id, actor_login, issue, status, reason, title, scope_json, basis_json, text, text_trust, text_sha256, event_at, received_at, decided_at, decided_by_command, task_id)
      VALUES ('ev1', 'p1', 'owner/repo', 'issue.opened', 42, 'octocat', 10, 'pending', NULL, 'Issue title', '["src"]', '{}', 'Body', 'untrusted', '${SHA64_A}', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:01.000Z', NULL, NULL, NULL);
      INSERT INTO github_cursor (project_id, repo, etag, next_poll_ms, error, updated_at)
      VALUES ('p1', 'owner/repo', 'etag-1', 5000, NULL, '2026-12-20T00:00:01.000Z');
      INSERT INTO project_limits (project_id, max_parallel, updated_at) VALUES ('p1', 2, '2026-12-20T00:00:00.000Z');
      INSERT INTO quota_windows (project_id, provider, window_ms, max_units, updated_at) VALUES ('p1', 'default', 60000, 10, '2026-12-20T00:00:00.000Z');
      INSERT INTO quota_reservations (id, project_id, attempt_id, provider, units, state, reserved_at_ms, closed_at_ms)
      VALUES
        ('qr1', 'p1', 'a1', 'default', 1, 'settled', 100, 200),
        ('qr2', 'p1', 'a2', 'claude', 1, 'reserved', 300, NULL);
      INSERT INTO budget_caps (project_id, level, key, cap_units, updated_at) VALUES ('p1', 'project', '', 100, '2026-12-20T00:00:00.000Z');
      INSERT INTO brain_calls (call_id, project_id, idempotency_key, call_type, trigger_kind, trigger_version, task_id, status, escalation_reason, input_hash, prefix_hash, card_versions_json, memory_query_ids_json, final_output_hash, final_output_json, vetoes_json, started_at, ended_at)
      VALUES ('bc1', 'p1', 'idem-bc1', 'plan', 'manual', 1, 't1', 'ok', NULL, 'in1', 'pre1', '{"lead":"1.0.0"}', '[]', 'out1', '{"status":"ok"}', '[]', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:02.000Z');
      INSERT INTO brain_call_attempts (id, call_id, attempt_no, stage, provider, model, model_family, cli_version, outcome, raw_output, output_hash, error_detail, started_at, ended_at)
      VALUES ('bca1', 'bc1', 1, 'primary', 'codex', 'gpt-6.1-sol', 'codex', '1.0.0', 'valid', '{}', 'out1', NULL, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:02.000Z');
      INSERT INTO brain_overrides (id, project_id, call_id, author, reason, scope_json, expires_at, followup_adr, created_by_command, created_at)
      VALUES ('bo1', 'p1', 'bc1', 'owner', 'seeded override', '["supervisor/src/"]', NULL, NULL, 'c3', '2026-12-20T00:02:00.000Z');
    `)
  } finally {
    db.close()
  }
}

function seedParentEntities(db: DatabaseSync): void {
  const nonce = randomUUID()
  db.exec(`
    INSERT INTO projects (id, name, created_at) VALUES
      ('p1', 'Project One', '2026-12-27T00:00:00.000Z'),
      ('p2', 'Project Two', '2026-12-27T00:00:00.000Z');
    INSERT INTO commands (id, project_id, kind, payload_json, created_at) VALUES
      ('c1', 'p1', 'task.create', '{}', '2026-12-27T00:00:00.000Z'),
      ('c2', 'p1', 'task.create', '{}', '2026-12-27T00:00:00.000Z'),
      ('c3', 'p2', 'task.create', '{}', '2026-12-27T00:00:00.000Z');
    INSERT INTO tasks (id, project_id, created_by_command, title, status, created_at, updated_at, provider) VALUES
      ('t1', 'p1', 'c1', 'M9-02 Card', 'ready', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z', 'default'),
      ('t2', 'p1', 'c2', 'M9-03 Card', 'ready', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z', 'default'),
      ('t3', 'p2', 'c3', 'M9-04 Card', 'ready', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z', 'default');
    INSERT INTO attempts (id, task_id, attempt_no, status, lease_generation, started_at, ended_at) VALUES
      ('att-1', 't1', 1, 'succeeded', 1, '2026-12-27T00:00:01.000Z', '2026-12-27T00:00:02.000Z'),
      ('att-2', 't1', 2, 'running', 1, '2026-12-27T00:00:03.000Z', NULL),
      ('att-3', 't2', 1, 'pending', 1, '2026-12-27T00:00:04.000Z', NULL);
    INSERT INTO brain_calls (
      call_id, project_id, idempotency_key, call_type, trigger_kind, trigger_version,
      task_id, status, escalation_reason, input_hash, prefix_hash,
      card_versions_json, memory_query_ids_json, final_output_hash, final_output_json,
      vetoes_json, started_at, ended_at
    ) VALUES
      ('bc-1', 'p1', 'idem-${nonce}-1', 'triage', 'qa-findings', 1, 't1', 'ok', NULL, 'ih1', 'ph1', '{}', '[]', 'oh1', '{}', '[]', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:05.000Z'),
      ('bc-2', 'p1', 'idem-${nonce}-2', 'triage', 'qa-findings', 1, 't2', 'ok', NULL, 'ih2', 'ph2', '{}', '[]', 'oh2', '{}', '[]', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:05.000Z');
  `)
}

function assertWithoutRowid(db: DatabaseSync, table: string): void {
  expect(() => db.prepare(`SELECT rowid FROM ${table}`).all(), `${table} must be WITHOUT ROWID`).toThrow()
}

describe('M9-02 Schema v11 protected contract', () => {
  it('CHK-M9-02-a: fresh DB and v10 -> v11 upgrade create the five WITHOUT ROWID tables, preserve all v10 rows, roll back on failure, and refuse user_version > 11 unmodified', () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(11)

    // 1. Fresh DB
    const fresh = openStore(databasePath())
    try {
      expect(fresh.prepare('PRAGMA user_version').get()).toEqual({ user_version: CURRENT_SCHEMA_VERSION })
      const createdTables = (
        fresh
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('attempt_targets','muse_cursor','muse_messages','qa_runs','review_debts') ORDER BY name")
          .all() as Array<{ name: string }>
      ).map(r => r.name)
      expect(createdTables).toEqual([...V11_TABLES])

      const createdIndexes = (
        fresh
          .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('qa_runs_one_active','muse_messages_card_sha_seq','review_debts_one_open') ORDER BY name")
          .all() as Array<{ name: string }>
      ).map(r => r.name)
      expect(createdIndexes).toEqual([...V11_INDEXES])

      for (const table of V11_TABLES) {
        assertWithoutRowid(fresh, table)
      }
    } finally {
      fresh.close()
    }

    // 2. Real v10 -> v11 upgrade preserving all v10 rows & constraints (idempotent across two opens)
    const upgradeDir = tempDir('factory-m9-upgrade-')
    const upgradePath = join(upgradeDir, 'state.sqlite')
    seedV10Database(upgradePath, upgradeDir)

    const beforeDb = new DatabaseSync(upgradePath)
    const beforeRows = Object.fromEntries(V10_TABLES.map(name => [name, beforeDb.prepare(`SELECT * FROM ${name}`).all()]))
    beforeDb.close()

    for (let pass = 0; pass < 2; pass++) {
      const db = openStore(upgradePath)
      try {
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: CURRENT_SCHEMA_VERSION })
        for (const name of V10_TABLES) {
          expect(db.prepare(`SELECT * FROM ${name}`).all(), `table ${name} rows preserved on pass ${pass}`).toEqual(beforeRows[name])
        }
        for (const table of V11_TABLES) {
          assertWithoutRowid(db, table)
          expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
        }
        const indexes = (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('qa_runs_one_active','muse_messages_card_sha_seq','review_debts_one_open') ORDER BY name")
            .all() as Array<{ name: string }>
        ).map(r => r.name)
        expect(indexes).toEqual([...V11_INDEXES])

        // Earlier constraints and triggers remain enforced after v11 migration
        expect(() => db.exec("UPDATE commands SET kind='x' WHERE id='c1'")).toThrow()
        expect(() => db.exec("DELETE FROM commands WHERE id='c1'")).toThrow()
        expect(() => db.exec("UPDATE evidence SET head_sha='x' WHERE attempt_id='a1'")).toThrow()
        expect(() => db.exec("INSERT INTO attempts (id,task_id,attempt_no,status,lease_generation) VALUES ('a-dup-live','t2',2,'pending',2)")).toThrow()
        expect(() => db.exec("UPDATE quota_reservations SET state='pending' WHERE id='qr2'")).toThrow()
        expect(() => db.exec("DELETE FROM brain_calls WHERE call_id='bc1'")).toThrow()
        expect(() => db.exec("UPDATE brain_call_attempts SET outcome='valid' WHERE id='bca1'")).toThrow()
        expect(() => db.exec("UPDATE brain_overrides SET reason='changed' WHERE id='bo1'")).toThrow()
      } finally {
        db.close()
      }
    }

    // 3. Migration-11 failure rolls back leaving v10 intact
    const rollbackDir = tempDir('factory-m9-rollback-')
    const rollbackPath = join(rollbackDir, 'state.sqlite')
    seedV10Database(rollbackPath, rollbackDir)
    const preRollbackDb = new DatabaseSync(rollbackPath)
    const preRollbackRows = Object.fromEntries(V10_TABLES.map(name => [name, preRollbackDb.prepare(`SELECT * FROM ${name}`).all()]))
    preRollbackDb.close()

    const originalExec = DatabaseSync.prototype.exec
    const originalPrepare = DatabaseSync.prototype.prepare
    let statements = 0
    let injected = false
    DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
      const currentVersion = this.isTransaction
        ? (originalPrepare.call(this, 'PRAGMA user_version').get() as { user_version: number }).user_version
        : 0
      if (!injected && currentVersion === 10 && !/^\s*(?:BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/i.test(sql)) {
        if (statements === 1) {
          injected = true
          throw new Error('injected migration-11 failure')
        }
        const result = originalExec.call(this, sql)
        statements++
        return result
      }
      return originalExec.call(this, sql)
    }

    let failedOpen: DatabaseSync | undefined
    try {
      expect(() => { failedOpen = openStore(rollbackPath) }).toThrow('injected migration-11 failure')
    } finally {
      failedOpen?.close()
      DatabaseSync.prototype.exec = originalExec
    }
    expect(injected).toBe(true)
    expect(statements).toBe(1)

    const verifyRollback = new DatabaseSync(rollbackPath)
    try {
      expect(verifyRollback.prepare('PRAGMA user_version').get()).toEqual({ user_version: 10 })
      expect(
        verifyRollback
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('attempt_targets','muse_cursor','muse_messages','qa_runs','review_debts')")
          .all(),
      ).toEqual([])
      expect(
        verifyRollback
          .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('qa_runs_one_active','muse_messages_card_sha_seq','review_debts_one_open')")
          .all(),
      ).toEqual([])
      for (const name of V10_TABLES) {
        expect(verifyRollback.prepare(`SELECT * FROM ${name}`).all()).toEqual(preRollbackRows[name])
      }
    } finally {
      verifyRollback.close()
    }

    // 4. Future schema version (> 11) refused without modifying bytes
    const futurePath = databasePath()
    const futureDb = new DatabaseSync(futurePath)
    try {
      futureDb.exec(`CREATE TABLE future_data (value TEXT); INSERT INTO future_data VALUES ('preserved'); PRAGMA user_version = ${FUTURE_SCHEMA_VERSION}`)
    } finally {
      futureDb.close()
    }
    const fileHash = () => createHash('sha256').update(readFileSync(futurePath)).digest('hex')
    const beforeHash = fileHash()
    let futureOpen: DatabaseSync | undefined
    try {
      expect(() => { futureOpen = openStore(futurePath) }).toThrow(`unsupported schema version ${FUTURE_SCHEMA_VERSION}`)
    } finally {
      futureOpen?.close()
    }
    expect(fileHash()).toBe(beforeHash)
    const probeFuture = new DatabaseSync(futurePath)
    try {
      expect(probeFuture.prepare('PRAGMA user_version').get()).toEqual({ user_version: FUTURE_SCHEMA_VERSION })
      expect(probeFuture.prepare('SELECT * FROM future_data').all()).toEqual([{ value: 'preserved' }])
    } finally {
      probeFuture.close()
    }
  })

  it('CHK-M9-02-b: enforces 40-hex SHAs, attempt discriminators, partial unique indexes, monotonic seq, risk/family/status checks, and FK constraints across all 5 tables', () => {
    const db = openStore(databasePath())
    try {
      seedParentEntities(db)

      const insertQa = db.prepare(`
        INSERT INTO qa_runs (
          id, project_id, card_id, attempt, task_id, head_sha, status,
          slice_count, findings_count, findings_json, triage_call_id, repro_paths_json,
          error_detail, started_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)

      const badShas = [
        '',
        'a'.repeat(39),
        'a'.repeat(41),
        'A'.repeat(40),
        '0123456789ABCDEF0123456789ABCDEF01234567',
        'g'.repeat(40),
        `z${'0'.repeat(39)}`,
      ]

      // qa_runs constraints
      for (const badSha of badShas) {
        expect(() => insertQa.run(`qa-bad-sha-${randomUUID()}`, 'p1', 'M9-02', 1, 't1', badSha, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:00.000Z', null)).toThrow()
      }
      expect(() => insertQa.run('qa-att-0', 'p1', 'M9-02', 0, 't1', SHA40_A, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:00.000Z', null)).toThrow()
      expect(() => insertQa.run('qa-att-neg', 'p1', 'M9-02', -1, 't1', SHA40_A, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:00.000Z', null)).toThrow()
      expect(() => insertQa.run('qa-bad-status', 'p1', 'M9-02', 1, 't1', SHA40_A, 'pending', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:00.000Z', null)).toThrow()
      expect(() => insertQa.run('qa-bad-slice', 'p1', 'M9-02', 1, 't1', SHA40_A, 'queued', -1, 0, '[]', null, '[]', null, '2026-12-27T00:00:00.000Z', null)).toThrow()
      expect(() => insertQa.run('qa-bad-findings', 'p1', 'M9-02', 1, 't1', SHA40_A, 'queued', 0, -1, '[]', null, '[]', null, '2026-12-27T00:00:00.000Z', null)).toThrow()
      expect(() => insertQa.run('qa-bad-proj', 'missing-proj', 'M9-02', 1, null, SHA40_A, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:00.000Z', null)).toThrow()
      expect(() => insertQa.run('qa-bad-task', 'p1', 'M9-02', 1, 'missing-task', SHA40_A, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:00.000Z', null)).toThrow()
      expect(() => insertQa.run('qa-bad-call', 'p1', 'M9-02', 1, 't1', SHA40_A, 'queued', 0, 0, '[]', 'missing-call', '[]', null, '2026-12-27T00:00:00.000Z', null)).toThrow()

      // qa_runs partial unique index qa_runs_one_active + attempt+1 after terminal failed/findings
      insertQa.run('qa-1', 'p1', 'M9-02', 1, 't1', SHA40_A, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:00.000Z', null)
      // Second active ('queued' or 'running') for same (p1, M9-02, SHA40_A) rejected even at attempt=2
      expect(() => insertQa.run('qa-2-queued', 'p1', 'M9-02', 2, 't1', SHA40_A, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:01.000Z', null)).toThrow()
      expect(() => insertQa.run('qa-2-running', 'p1', 'M9-02', 2, 't1', SHA40_A, 'running', 1, 0, '[]', null, '[]', null, '2026-12-27T00:00:01.000Z', null)).toThrow()
      // Different SHA or card or project can have its own active run
      insertQa.run('qa-other-sha', 'p1', 'M9-02', 1, null, SHA40_B, 'running', 1, 0, '[]', null, '[]', null, '2026-12-27T00:00:01.000Z', null)
      insertQa.run('qa-other-proj', 'p2', 'M9-02', 1, 't3', SHA40_A, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:01.000Z', null)

      // Transition qa-1 queued -> running -> failed, then attempt 2 allowed
      db.exec("UPDATE qa_runs SET status = 'running', slice_count = 2 WHERE id = 'qa-1'")
      expect(() => insertQa.run('qa-2-while-running', 'p1', 'M9-02', 2, 't1', SHA40_A, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:02.000Z', null)).toThrow()
      db.exec("UPDATE qa_runs SET status = 'failed', error_detail = 'timeout', ended_at = '2026-12-27T00:00:03.000Z' WHERE id = 'qa-1'")

      // Duplicate (project_id, card_id, head_sha, attempt=1) rejected even with new id & terminal status
      expect(() => insertQa.run('qa-dup-attempt', 'p1', 'M9-02', 1, 't1', SHA40_A, 'clean', 2, 0, '[]', null, '[]', null, '2026-12-27T00:00:04.000Z', '2026-12-27T00:00:05.000Z')).toThrow()

      // attempt 2 queued -> running -> findings, then attempt 3 queued -> running -> clean
      insertQa.run('qa-2', 'p1', 'M9-02', 2, 't1', SHA40_A, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:04.000Z', null)
      db.exec("UPDATE qa_runs SET status = 'running', slice_count = 3 WHERE id = 'qa-2'")
      db.exec("UPDATE qa_runs SET status = 'findings', findings_count = 1, findings_json = '[{\"id\":\"b1\"}]', triage_call_id = 'bc-1', repro_paths_json = '[\"tests/qa/r.spec.ts\"]', ended_at = '2026-12-27T00:00:05.000Z' WHERE id = 'qa-2'")
      insertQa.run('qa-3', 'p1', 'M9-02', 3, 't1', SHA40_A, 'queued', 0, 0, '[]', null, '[]', null, '2026-12-27T00:00:06.000Z', null)
      db.exec("UPDATE qa_runs SET status = 'running', slice_count = 3 WHERE id = 'qa-3'")
      db.exec("UPDATE qa_runs SET status = 'clean', ended_at = '2026-12-27T00:00:07.000Z' WHERE id = 'qa-3'")

      // muse_messages constraints
      const insertMsg = db.prepare(`
        INSERT INTO muse_messages (
          bus_id, seq, project_id, sender_id, card_id, head_sha, verdict, reject_reason, received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)

      insertMsg.run('bus-1', 1, 'p1', '12345', 'M9-02', SHA40_A, 'approved', null, '2026-12-27T00:01:00.000Z')
      insertMsg.run('bus-2', 2, 'p1', '12345', 'M9-02', SHA40_A, 'changes_requested', null, '2026-12-27T00:01:01.000Z')
      insertMsg.run('bus-3', 3, 'p1', '12345', null, null, 'comment', null, '2026-12-27T00:01:02.000Z')
      insertMsg.run('bus-4', 4, 'p1', 'unknown', null, null, 'invalid', 'unauthorized-sender', '2026-12-27T00:01:03.000Z')
      insertMsg.run('bus-5', 5, 'p1', '12345', 'M9-02', SHA40_B, 'invalid', 'sha-mismatch', '2026-12-27T00:01:04.000Z')

      for (const reason of ['missing-tag', 'malformed-payload', 'unknown-card'] as const) {
        insertMsg.run(`bus-${reason}`, reason === 'missing-tag' ? 6 : reason === 'malformed-payload' ? 7 : 8, 'p1', '12345', null, null, 'invalid', reason, '2026-12-27T00:01:05.000Z')
      }

      // Bad seq, duplicate seq, bad FK, bad verdict, bad reject_reason, bad head_sha, cross-column CHECK failures
      expect(() => insertMsg.run('bus-seq-0', 0, 'p1', '12345', null, null, 'comment', null, 'now')).toThrow()
      expect(() => insertMsg.run('bus-seq-neg', -1, 'p1', '12345', null, null, 'comment', null, 'now')).toThrow()
      expect(() => insertMsg.run('bus-seq-dup', 1, 'p1', '12345', null, null, 'comment', null, 'now')).toThrow()
      expect(() => insertMsg.run('bus-bad-proj', 99, 'missing-proj', '12345', null, null, 'comment', null, 'now')).toThrow()
      expect(() => insertMsg.run('bus-bad-verdict', 99, 'p1', '12345', null, null, 'rejected', null, 'now')).toThrow()
      expect(() => insertMsg.run('bus-bad-reason', 99, 'p1', '12345', null, null, 'invalid', 'bad-reason', 'now')).toThrow()
      for (const badSha of badShas) {
        expect(() => insertMsg.run(`bus-bad-sha-${randomUUID()}`, 100, 'p1', '12345', 'M9-02', badSha, 'approved', null, 'now')).toThrow()
        expect(() => insertMsg.run(`bus-inv-sha-${randomUUID()}`, 100, 'p1', '12345', 'M9-02', badSha, 'invalid', 'sha-mismatch', 'now')).toThrow()
      }
      expect(() => insertMsg.run('bus-app-nocard', 99, 'p1', '12345', null, SHA40_A, 'approved', null, 'now')).toThrow()
      expect(() => insertMsg.run('bus-app-nosha', 99, 'p1', '12345', 'M9-02', null, 'approved', null, 'now')).toThrow()
      expect(() => insertMsg.run('bus-app-reason', 99, 'p1', '12345', 'M9-02', SHA40_A, 'approved', 'unknown-card', 'now')).toThrow()
      expect(() => insertMsg.run('bus-chg-nosha', 99, 'p1', '12345', 'M9-02', null, 'changes_requested', null, 'now')).toThrow()
      expect(() => insertMsg.run('bus-cmt-card', 99, 'p1', '12345', 'M9-02', null, 'comment', null, 'now')).toThrow()
      expect(() => insertMsg.run('bus-cmt-sha', 99, 'p1', '12345', null, SHA40_A, 'comment', null, 'now')).toThrow()
      expect(() => insertMsg.run('bus-cmt-reason', 99, 'p1', '12345', null, null, 'comment', 'missing-tag', 'now')).toThrow()
      expect(() => insertMsg.run('bus-inv-noreason', 99, 'p1', '12345', null, null, 'invalid', null, 'now')).toThrow()

      // muse_cursor constraints
      const insertCursor = db.prepare(`
        INSERT INTO muse_cursor (bus_path, byte_offset, file_size, first_line_sha256, last_bus_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      expect(() => insertCursor.run('/bus/bad1.jsonl', -1, 0, null, null, 'now')).toThrow()
      expect(() => insertCursor.run('/bus/bad2.jsonl', 10, 9, null, null, 'now')).toThrow()
      for (const badHash of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64)]) {
        expect(() => insertCursor.run(`/bus/badhash-${randomUUID()}.jsonl`, 0, 0, badHash, null, 'now')).toThrow()
      }
      insertCursor.run('/bus/ok-null.jsonl', 0, 0, null, null, '2026-12-27T00:00:00.000Z')
      insertCursor.run('/bus/ok-hash.jsonl', 128, 256, SHA64_A, 'bus-1', '2026-12-27T00:00:00.000Z')

      // review_debts constraints & review_debts_one_open partial unique index
      const insertDebt = db.prepare(`
        INSERT INTO review_debts (
          id, project_id, card_id, attempt, head_sha, risk, reason, status, resolved_by_bus_id, opened_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      expect(() => insertDebt.run('rd-bad-att', 'p1', 'M9-02', 0, SHA40_A, 'low', 'muse-timeout', 'open', null, 'now', null)).toThrow()
      expect(() => insertDebt.run('rd-high-risk', 'p1', 'M9-02', 1, SHA40_A, 'high', 'muse-timeout', 'open', null, 'now', null)).toThrow()
      expect(() => insertDebt.run('rd-bad-reason', 'p1', 'M9-02', 1, SHA40_A, 'low', 'other', 'open', null, 'now', null)).toThrow()
      expect(() => insertDebt.run('rd-bad-status', 'p1', 'M9-02', 1, SHA40_A, 'low', 'muse-timeout', 'closed', null, 'now', null)).toThrow()
      expect(() => insertDebt.run('rd-bad-proj', 'missing-proj', 'M9-02', 1, SHA40_A, 'low', 'muse-timeout', 'open', null, 'now', null)).toThrow()
      for (const badSha of badShas) {
        expect(() => insertDebt.run(`rd-bad-sha-${randomUUID()}`, 'p1', 'M9-02', 1, badSha, 'low', 'muse-timeout', 'open', null, 'now', null)).toThrow()
      }
      // Cross-column open/resolved checks
      expect(() => insertDebt.run('rd-open-bus', 'p1', 'M9-02', 1, SHA40_A, 'low', 'muse-timeout', 'open', 'bus-1', 'now', null)).toThrow()
      expect(() => insertDebt.run('rd-open-at', 'p1', 'M9-02', 1, SHA40_A, 'low', 'muse-timeout', 'open', null, 'now', 'now')).toThrow()
      expect(() => insertDebt.run('rd-res-nobus', 'p1', 'M9-02', 1, SHA40_A, 'low', 'muse-timeout', 'resolved', null, 'now', 'now')).toThrow()
      expect(() => insertDebt.run('rd-res-noat', 'p1', 'M9-02', 1, SHA40_A, 'low', 'muse-timeout', 'resolved', 'bus-1', 'now', null)).toThrow()
      expect(() => insertDebt.run('rd-res-badbus', 'p1', 'M9-02', 1, SHA40_A, 'low', 'muse-timeout', 'resolved', 'missing-bus', 'now', 'now')).toThrow()

      insertDebt.run('rd-1', 'p1', 'M9-02', 1, SHA40_A, 'medium', 'muse-timeout', 'open', null, '2026-12-27T00:02:00.000Z', null)
      // Second open debt for same (p1, M9-02, SHA40_A) rejected even at attempt=2
      expect(() => insertDebt.run('rd-2-open', 'p1', 'M9-02', 2, SHA40_A, 'medium', 'muse-unavailable', 'open', null, '2026-12-27T00:02:01.000Z', null)).toThrow()
      // Other SHA or card allowed
      insertDebt.run('rd-other-sha', 'p1', 'M9-02', 1, SHA40_B, 'low', 'muse-unavailable', 'open', null, '2026-12-27T00:02:01.000Z', null)
      // Resolving rd-1 allows opening attempt=2 for same (p1, M9-02, SHA40_A)
      db.exec("UPDATE review_debts SET status = 'resolved', resolved_by_bus_id = 'bus-1', resolved_at = '2026-12-27T00:02:05.000Z' WHERE id = 'rd-1'")
      expect(() => insertDebt.run('rd-dup-att', 'p1', 'M9-02', 1, SHA40_A, 'medium', 'muse-timeout', 'open', null, '2026-12-27T00:02:06.000Z', null)).toThrow()
      insertDebt.run('rd-2', 'p1', 'M9-02', 2, SHA40_A, 'low', 'muse-unavailable', 'open', null, '2026-12-27T00:02:06.000Z', null)

      // attempt_targets constraints
      const insertTarget = db.prepare(`
        INSERT INTO attempt_targets (attempt_id, account_id, model_family, model, cli_version, selected_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      expect(() => insertTarget.run('missing-att', 'codex-1', 'codex', 'gpt-6.1-sol', '1.0.0', 'now')).toThrow()
      for (const badFamily of ['anthropic', 'openai', 'gpt', 'agy', '']) {
        expect(() => insertTarget.run('att-1', 'acc-1', badFamily, 'model-x', '1.0.0', 'now')).toThrow()
      }
      insertTarget.run('att-1', 'codex-1', 'codex', 'gpt-6.1-sol', '1.0.0', '2026-12-27T00:00:01.000Z')
      insertTarget.run('att-2', 'antigravity-agy-1', 'gemini', 'gemini-4-hydrogen', '1.6.3', '2026-12-27T00:00:03.000Z')
      insertTarget.run('att-3', 'opencode-1', 'opencode', 'oc-model', '0.5.0', '2026-12-27T00:00:04.000Z')
      // claude family also valid
      db.exec("INSERT INTO attempts (id, task_id, attempt_no, status, lease_generation) VALUES ('att-4', 't3', 1, 'succeeded', 1)")
      insertTarget.run('att-4', 'claude-1', 'claude', 'claude-sonnet-5-6', '2.0.0', '2026-12-27T00:00:05.000Z')
    } finally {
      db.close()
    }
  })

  it('CHK-M9-02-c: DELETE and INSERT OR REPLACE fail on all 5 tables, triggers enforce immutability, state guards, and muse_cursor monotonicity', () => {
    const db = openStore(databasePath())
    try {
      seedParentEntities(db)

      db.exec(`
        INSERT INTO qa_runs (id, project_id, card_id, attempt, task_id, head_sha, status, slice_count, findings_count, findings_json, triage_call_id, repro_paths_json, error_detail, started_at, ended_at)
        VALUES
          ('qa-q', 'p1', 'M9-02', 1, 't1', '${SHA40_A}', 'queued', 0, 0, '[]', NULL, '[]', NULL, '2026-12-27T00:00:00.000Z', NULL),
          ('qa-clean', 'p1', 'M9-03', 1, 't2', '${SHA40_A}', 'clean', 2, 0, '[]', NULL, '[]', NULL, '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:05.000Z'),
          ('qa-find', 'p1', 'M9-04', 1, NULL, '${SHA40_A}', 'findings', 2, 1, '[{"id":"1"}]', 'bc-1', '[]', NULL, '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:05.000Z'),
          ('qa-fail', 'p1', 'M9-05', 1, 't1', '${SHA40_A}', 'failed', 1, 0, '[]', NULL, '[]', 'err', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:05.000Z');
        INSERT INTO muse_messages (bus_id, seq, project_id, sender_id, card_id, head_sha, verdict, reject_reason, received_at)
        VALUES ('bus-1', 1, 'p1', '12345', 'M9-02', '${SHA40_A}', 'approved', NULL, '2026-12-27T00:00:00.000Z');
        INSERT INTO muse_cursor (bus_path, byte_offset, file_size, first_line_sha256, last_bus_id, updated_at)
        VALUES ('/state/tg-bus.jsonl', 100, 200, '${SHA64_A}', 'bus-1', '2026-12-27T00:00:00.000Z');
        INSERT INTO review_debts (id, project_id, card_id, attempt, head_sha, risk, reason, status, resolved_by_bus_id, opened_at, resolved_at)
        VALUES ('rd-1', 'p1', 'M9-02', 1, '${SHA40_A}', 'low', 'muse-timeout', 'open', NULL, '2026-12-27T00:00:00.000Z', NULL);
        INSERT INTO attempt_targets (attempt_id, account_id, model_family, model, cli_version, selected_at)
        VALUES ('att-1', 'codex-1', 'codex', 'gpt-6.1-sol', '1.0.0', '2026-12-27T00:00:00.000Z');
      `)

      // 1. DELETE rejected on all 5 tables
      expect(() => db.exec("DELETE FROM qa_runs WHERE id = 'qa-q'")).toThrow()
      expect(() => db.exec("DELETE FROM muse_messages WHERE bus_id = 'bus-1'")).toThrow()
      expect(() => db.exec("DELETE FROM muse_cursor WHERE bus_path = '/state/tg-bus.jsonl'")).toThrow()
      expect(() => db.exec("DELETE FROM review_debts WHERE id = 'rd-1'")).toThrow()
      expect(() => db.exec("DELETE FROM attempt_targets WHERE attempt_id = 'att-1'")).toThrow()

      // 2. INSERT OR REPLACE rejected on all 5 tables (PK, UNIQUE, and partial unique conflicts) and preserves rows
      const snapBefore = {
        qa: db.prepare('SELECT * FROM qa_runs ORDER BY id').all(),
        msg: db.prepare('SELECT * FROM muse_messages ORDER BY bus_id').all(),
        cur: db.prepare('SELECT * FROM muse_cursor ORDER BY bus_path').all(),
        debt: db.prepare('SELECT * FROM review_debts ORDER BY id').all(),
        tgt: db.prepare('SELECT * FROM attempt_targets ORDER BY attempt_id').all(),
      }

      // qa_runs REPLACE collisions: id, unique tuple, and qa_runs_one_active
      expect(() => db.exec(`INSERT OR REPLACE INTO qa_runs (id, project_id, card_id, attempt, task_id, head_sha, status, slice_count, findings_count, started_at) VALUES ('qa-clean', 'p1', 'M9-99', 9, 't1', '${SHA40_B}', 'queued', 0, 0, 'now')`)).toThrow()
      expect(() => db.exec(`INSERT OR REPLACE INTO qa_runs (id, project_id, card_id, attempt, task_id, head_sha, status, slice_count, findings_count, started_at) VALUES ('qa-new-id', 'p1', 'M9-03', 1, 't1', '${SHA40_A}', 'queued', 0, 0, 'now')`)).toThrow()
      expect(() => db.exec(`INSERT OR REPLACE INTO qa_runs (id, project_id, card_id, attempt, task_id, head_sha, status, slice_count, findings_count, started_at) VALUES ('qa-new-active', 'p1', 'M9-02', 2, 't1', '${SHA40_A}', 'queued', 0, 0, 'now')`)).toThrow()

      // muse_messages REPLACE collisions: bus_id and seq
      expect(() => db.exec(`INSERT OR REPLACE INTO muse_messages (bus_id, seq, project_id, sender_id, card_id, head_sha, verdict, reject_reason, received_at) VALUES ('bus-1', 2, 'p1', '999', 'M9-02', '${SHA40_B}', 'changes_requested', NULL, 'now')`)).toThrow()
      expect(() => db.exec(`INSERT OR REPLACE INTO muse_messages (bus_id, seq, project_id, sender_id, card_id, head_sha, verdict, reject_reason, received_at) VALUES ('bus-new', 1, 'p1', '999', NULL, NULL, 'comment', NULL, 'now')`)).toThrow()

      // muse_cursor REPLACE collision: bus_path
      expect(() => db.exec(`INSERT OR REPLACE INTO muse_cursor (bus_path, byte_offset, file_size, first_line_sha256, last_bus_id, updated_at) VALUES ('/state/tg-bus.jsonl', 0, 0, NULL, NULL, 'now')`)).toThrow()

      // review_debts REPLACE collisions: id, unique tuple, and review_debts_one_open
      expect(() => db.exec(`INSERT OR REPLACE INTO review_debts (id, project_id, card_id, attempt, head_sha, risk, reason, status, resolved_by_bus_id, opened_at, resolved_at) VALUES ('rd-1', 'p1', 'M9-99', 9, '${SHA40_B}', 'medium', 'muse-unavailable', 'open', NULL, 'now', NULL)`)).toThrow()
      expect(() => db.exec(`INSERT OR REPLACE INTO review_debts (id, project_id, card_id, attempt, head_sha, risk, reason, status, resolved_by_bus_id, opened_at, resolved_at) VALUES ('rd-new-id', 'p1', 'M9-02', 1, '${SHA40_A}', 'medium', 'muse-unavailable', 'open', NULL, 'now', NULL)`)).toThrow()
      expect(() => db.exec(`INSERT OR REPLACE INTO review_debts (id, project_id, card_id, attempt, head_sha, risk, reason, status, resolved_by_bus_id, opened_at, resolved_at) VALUES ('rd-new-open', 'p1', 'M9-02', 2, '${SHA40_A}', 'medium', 'muse-unavailable', 'open', NULL, 'now', NULL)`)).toThrow()

      // attempt_targets REPLACE collision: attempt_id
      expect(() => db.exec("INSERT OR REPLACE INTO attempt_targets (attempt_id, account_id, model_family, model, cli_version, selected_at) VALUES ('att-1', 'gemini-1', 'gemini', 'gemini-4-hydrogen', '2.0.0', 'now')")).toThrow()

      expect(db.prepare('SELECT * FROM qa_runs ORDER BY id').all()).toEqual(snapBefore.qa)
      expect(db.prepare('SELECT * FROM muse_messages ORDER BY bus_id').all()).toEqual(snapBefore.msg)
      expect(db.prepare('SELECT * FROM muse_cursor ORDER BY bus_path').all()).toEqual(snapBefore.cur)
      expect(db.prepare('SELECT * FROM review_debts ORDER BY id').all()).toEqual(snapBefore.debt)
      expect(db.prepare('SELECT * FROM attempt_targets ORDER BY attempt_id').all()).toEqual(snapBefore.tgt)

      // 3. attempt_targets and muse_messages are strictly append-only (no UPDATE)
      expect(() => db.exec("UPDATE attempt_targets SET model = 'other' WHERE attempt_id = 'att-1'")).toThrow()
      expect(() => db.exec("UPDATE attempt_targets SET account_id = 'other' WHERE attempt_id = 'att-1'")).toThrow()
      expect(() => db.exec("UPDATE attempt_targets SET cli_version = '2.0.0' WHERE attempt_id = 'att-1'")).toThrow()
      expect(() => db.exec("UPDATE muse_messages SET verdict = 'changes_requested' WHERE bus_id = 'bus-1'")).toThrow()
      expect(() => db.exec("UPDATE muse_messages SET seq = 99 WHERE bus_id = 'bus-1'")).toThrow()
      expect(() => db.exec("UPDATE muse_messages SET sender_id = '999' WHERE bus_id = 'bus-1'")).toThrow()

      // 4. qa_runs state_guard: identity columns immutable, running -> queued forbidden, terminal rows immutable
      expect(() => db.exec("UPDATE qa_runs SET id = 'qa-renamed', status = 'running' WHERE id = 'qa-q'")).toThrow()
      expect(() => db.exec("UPDATE qa_runs SET project_id = 'p2', status = 'running' WHERE id = 'qa-q'")).toThrow()
      expect(() => db.exec("UPDATE qa_runs SET card_id = 'M9-99', status = 'running' WHERE id = 'qa-q'")).toThrow()
      expect(() => db.exec("UPDATE qa_runs SET attempt = 2, status = 'running' WHERE id = 'qa-q'")).toThrow()
      expect(() => db.exec("UPDATE qa_runs SET task_id = 't2', status = 'running' WHERE id = 'qa-q'")).toThrow()
      expect(() => db.exec("UPDATE qa_runs SET task_id = NULL, status = 'running' WHERE id = 'qa-q'")).toThrow()
      expect(() => db.exec(`UPDATE qa_runs SET head_sha = '${SHA40_B}', status = 'running' WHERE id = 'qa-q'`)).toThrow()
      expect(() => db.exec("UPDATE qa_runs SET started_at = '2026-12-28T00:00:00.000Z', status = 'running' WHERE id = 'qa-q'")).toThrow()

      // Valid transition queued -> running, then running -> queued rejected
      db.exec("UPDATE qa_runs SET status = 'running', slice_count = 3 WHERE id = 'qa-q'")
      expect(() => db.exec("UPDATE qa_runs SET status = 'queued' WHERE id = 'qa-q'")).toThrow()

      // Terminal rows ('clean', 'findings', 'failed') cannot be updated at all
      for (const termId of ['qa-clean', 'qa-find', 'qa-fail']) {
        expect(() => db.exec(`UPDATE qa_runs SET status = 'running' WHERE id = '${termId}'`)).toThrow()
        expect(() => db.exec(`UPDATE qa_runs SET ended_at = '2026-12-28T00:00:00.000Z' WHERE id = '${termId}'`)).toThrow()
        expect(() => db.exec(`UPDATE qa_runs SET error_detail = 'edited' WHERE id = '${termId}'`)).toThrow()
        expect(() => db.exec(`UPDATE qa_runs SET findings_count = 5 WHERE id = '${termId}'`)).toThrow()
        expect(() => db.exec(`UPDATE qa_runs SET triage_call_id = 'bc-2' WHERE id = '${termId}'`)).toThrow()
      }

      // 5. review_debts transition_guard: identity/metadata immutable, resolved -> open forbidden
      expect(() => db.exec("UPDATE review_debts SET id = 'rd-new', status = 'resolved', resolved_by_bus_id = 'bus-1', resolved_at = 'now' WHERE id = 'rd-1'")).toThrow()
      expect(() => db.exec("UPDATE review_debts SET project_id = 'p2', status = 'resolved', resolved_by_bus_id = 'bus-1', resolved_at = 'now' WHERE id = 'rd-1'")).toThrow()
      expect(() => db.exec("UPDATE review_debts SET card_id = 'M9-99', status = 'resolved', resolved_by_bus_id = 'bus-1', resolved_at = 'now' WHERE id = 'rd-1'")).toThrow()
      expect(() => db.exec("UPDATE review_debts SET attempt = 2, status = 'resolved', resolved_by_bus_id = 'bus-1', resolved_at = 'now' WHERE id = 'rd-1'")).toThrow()
      expect(() => db.exec(`UPDATE review_debts SET head_sha = '${SHA40_B}', status = 'resolved', resolved_by_bus_id = 'bus-1', resolved_at = 'now' WHERE id = 'rd-1'`)).toThrow()
      expect(() => db.exec("UPDATE review_debts SET risk = 'medium', status = 'resolved', resolved_by_bus_id = 'bus-1', resolved_at = 'now' WHERE id = 'rd-1'")).toThrow()
      expect(() => db.exec("UPDATE review_debts SET reason = 'muse-unavailable', status = 'resolved', resolved_by_bus_id = 'bus-1', resolved_at = 'now' WHERE id = 'rd-1'")).toThrow()
      expect(() => db.exec("UPDATE review_debts SET opened_at = '2026-12-28T00:00:00.000Z', status = 'resolved', resolved_by_bus_id = 'bus-1', resolved_at = 'now' WHERE id = 'rd-1'")).toThrow()

      db.exec("UPDATE review_debts SET status = 'resolved', resolved_by_bus_id = 'bus-1', resolved_at = '2026-12-27T00:05:00.000Z' WHERE id = 'rd-1'")
      expect(() => db.exec("UPDATE review_debts SET status = 'open', resolved_by_bus_id = NULL, resolved_at = NULL WHERE id = 'rd-1'")).toThrow()

      // 6. muse_cursor monotonic_guard
      expect(() => db.exec("UPDATE muse_cursor SET bus_path = '/state/other.jsonl', byte_offset = 150 WHERE bus_path = '/state/tg-bus.jsonl'")).toThrow()
      // Monotonic advance succeeds
      db.exec("UPDATE muse_cursor SET byte_offset = 150, file_size = 250, updated_at = '2026-12-27T00:01:00.000Z' WHERE bus_path = '/state/tg-bus.jsonl'")
      // Regression to non-zero fails even when file shrunk or first_line_sha256 changed
      expect(() => db.exec("UPDATE muse_cursor SET byte_offset = 50, file_size = 50 WHERE bus_path = '/state/tg-bus.jsonl'")).toThrow()
      expect(() => db.exec(`UPDATE muse_cursor SET byte_offset = 50, file_size = 300, first_line_sha256 = '${SHA64_B}' WHERE bus_path = '/state/tg-bus.jsonl'`)).toThrow()
      // Reset to 0 without truncation or first_line_sha256 change fails
      expect(() => db.exec("UPDATE muse_cursor SET byte_offset = 0, file_size = 150 WHERE bus_path = '/state/tg-bus.jsonl'")).toThrow()
      expect(() => db.exec("UPDATE muse_cursor SET byte_offset = 0, file_size = 250 WHERE bus_path = '/state/tg-bus.jsonl'")).toThrow()
      // Reset to 0 on verified truncation (file_size < OLD.byte_offset) succeeds
      db.exec("UPDATE muse_cursor SET byte_offset = 0, file_size = 40, updated_at = '2026-12-27T00:02:00.000Z' WHERE bus_path = '/state/tg-bus.jsonl'")
      db.exec("UPDATE muse_cursor SET byte_offset = 120, file_size = 200, updated_at = '2026-12-27T00:03:00.000Z' WHERE bus_path = '/state/tg-bus.jsonl'")
      // Reset to 0 on verified replacement (first_line_sha256 changed, even with larger file_size) succeeds
      db.exec(`UPDATE muse_cursor SET byte_offset = 0, file_size = 500, first_line_sha256 = '${SHA64_B}', updated_at = '2026-12-27T00:04:00.000Z' WHERE bus_path = '/state/tg-bus.jsonl'`)
    } finally {
      db.close()
    }
  })

  it('CHK-M9-02-b/c property: head_sha validation, muse_cursor monotonicity, and partial unique invariants hold across arbitrary inputs', () => {
    const db = openStore(databasePath())
    try {
      seedParentEntities(db)

      const hexChar = fc.constantFrom(...'0123456789abcdef'.split(''))
      const validSha40Arb = fc.string({ unit: hexChar, minLength: 40, maxLength: 40 })
      const validSha64Arb = fc.string({ unit: hexChar, minLength: 64, maxLength: 64 })
      const candidateSha40Arb = fc.oneof(
        validSha40Arb,
        validSha40Arb.map(s => s.toUpperCase()),
        fc.string({ unit: hexChar, minLength: 0, maxLength: 39 }),
        fc.string({ unit: hexChar, minLength: 41, maxLength: 45 }),
        fc.string({ minLength: 38, maxLength: 42 }),
      )

      const insertQa = db.prepare(`
        INSERT INTO qa_runs (id, project_id, card_id, attempt, task_id, head_sha, status, slice_count, findings_count, started_at)
        VALUES (?, 'p1', 'M9-PROP', 1, 't1', ?, 'queued', 0, 0, '2026-12-27T00:00:00.000Z')
      `)
      const insertDebt = db.prepare(`
        INSERT INTO review_debts (id, project_id, card_id, attempt, head_sha, risk, reason, status, opened_at)
        VALUES (?, 'p1', 'M9-PROP', 1, ?, 'low', 'muse-timeout', 'open', '2026-12-27T00:00:00.000Z')
      `)

      // Property 1: 40-hex lowercase head_sha enforcement
      fc.assert(
        fc.property(candidateSha40Arb, (sha) => {
          db.exec('SAVEPOINT prop_sha')
          try {
            const expectedValid = /^[0-9a-f]{40}$/.test(sha)
            let qaAccepted = false
            try {
              insertQa.run(`qa-${randomUUID()}`, sha)
              qaAccepted = true
            } catch {
              qaAccepted = false
            }
            expect(qaAccepted).toBe(expectedValid)

            let debtAccepted = false
            try {
              insertDebt.run(`rd-${randomUUID()}`, sha)
              debtAccepted = true
            } catch {
              debtAccepted = false
            }
            expect(debtAccepted).toBe(expectedValid)
          } finally {
            db.exec('ROLLBACK TO prop_sha')
            db.exec('RELEASE prop_sha')
          }
        }),
        { numRuns: 50 },
      )

      // Property 2: muse_cursor_monotonic_guard exact transition relation
      const insertCursor = db.prepare(`
        INSERT INTO muse_cursor (bus_path, byte_offset, file_size, first_line_sha256, last_bus_id, updated_at)
        VALUES (?, ?, ?, ?, NULL, '2026-12-27T00:00:00.000Z')
      `)
      const updateCursor = db.prepare(`
        UPDATE muse_cursor
        SET byte_offset = ?, file_size = ?, first_line_sha256 = ?, updated_at = '2026-12-27T00:01:00.000Z'
        WHERE bus_path = ?
      `)
      const sha64OptArb = fc.option(fc.oneof(fc.constant(SHA64_A), fc.constant(SHA64_B), validSha64Arb), { nil: null })

      fc.assert(
        fc.property(
          fc.integer({ min: 0, max: 500 }),
          fc.integer({ min: 0, max: 500 }),
          sha64OptArb,
          fc.integer({ min: -5, max: 600 }),
          fc.integer({ min: -5, max: 600 }),
          sha64OptArb,
          (oldOffset, extraSize, oldHash, newOffset, newSize, newHash) => {
            db.exec('SAVEPOINT prop_cursor')
            try {
              const path = `/bus/${randomUUID()}.jsonl`
              const oldSize = oldOffset + extraSize
              insertCursor.run(path, oldOffset, oldSize, oldHash)

              const domainValid = newOffset >= 0 && newSize >= newOffset
              const monotonicValid =
                newOffset >= oldOffset ||
                (newOffset === 0 && (newSize < oldOffset || newHash !== oldHash))
              const expectedAllowed = domainValid && monotonicValid

              let actualAllowed = false
              try {
                updateCursor.run(newOffset, newSize, newHash, path)
                actualAllowed = true
              } catch {
                actualAllowed = false
              }
              expect(actualAllowed).toBe(expectedAllowed)
            } finally {
              db.exec('ROLLBACK TO prop_cursor')
              db.exec('RELEASE prop_cursor')
            }
          },
        ),
        { numRuns: 60 },
      )

      // Property 3: qa_runs_one_active and review_debts_one_open partial unique invariants
      const insertQaStep = db.prepare(`
        INSERT INTO qa_runs (id, project_id, card_id, attempt, task_id, head_sha, status, slice_count, findings_count, started_at, ended_at)
        VALUES (?, 'p1', ?, ?, 't1', ?, ?, 1, 0, '2026-12-27T00:00:00.000Z', ?)
      `)
      const updateQaStep = db.prepare(`
        UPDATE qa_runs SET status = ?, ended_at = ? WHERE id = ?
      `)
      const insertMsgProp = db.prepare(`
        INSERT INTO muse_messages (bus_id, seq, project_id, sender_id, card_id, head_sha, verdict, reject_reason, received_at)
        VALUES (?, ?, 'p1', '12345', ?, ?, 'approved', NULL, '2026-12-27T00:00:00.000Z')
      `)
      const insertDebtStep = db.prepare(`
        INSERT INTO review_debts (id, project_id, card_id, attempt, head_sha, risk, reason, status, resolved_by_bus_id, opened_at, resolved_at)
        VALUES (?, 'p1', ?, ?, ?, 'low', 'muse-timeout', ?, ?, '2026-12-27T00:00:00.000Z', ?)
      `)
      const updateDebtStep = db.prepare(`
        UPDATE review_debts SET status = ?, resolved_by_bus_id = ?, resolved_at = ? WHERE id = ?
      `)

      const qaOpArb = fc.oneof(
        fc.record({
          kind: fc.constant('insert_qa' as const),
          status: fc.constantFrom('queued', 'running', 'clean', 'findings', 'failed'),
        }),
        fc.record({
          kind: fc.constant('transition_qa' as const),
          status: fc.constantFrom('queued', 'running', 'clean', 'findings', 'failed'),
        }),
      )
      const debtOpArb = fc.oneof(
        fc.record({
          kind: fc.constant('insert_debt' as const),
          status: fc.constantFrom('open', 'resolved'),
        }),
        fc.record({
          kind: fc.constant('transition_debt' as const),
          status: fc.constantFrom('open', 'resolved'),
        }),
      )

      fc.assert(
        fc.property(
          validSha40Arb,
          fc.array(qaOpArb, { minLength: 1, maxLength: 10 }),
          fc.array(debtOpArb, { minLength: 1, maxLength: 10 }),
          (sha, qaOps, debtOps) => {
            db.exec('SAVEPOINT prop_partial')
            try {
              const cardId = `M9-P-${randomUUID().slice(0, 8)}`
              const busId = `bus-${randomUUID()}`
              insertMsgProp.run(busId, 1, cardId, sha)

              let qaActive = false
              let qaAttempt = 1
              let lastQaId: string | null = null
              let lastQaStatus: string | null = null

              for (const op of qaOps) {
                if (op.kind === 'insert_qa') {
                  const isActive = op.status === 'queued' || op.status === 'running'
                  const expectedOk = !(qaActive && isActive)
                  const id = `qa-${randomUUID()}`
                  let ok = false
                  try {
                    insertQaStep.run(id, cardId, qaAttempt, sha, op.status, isActive ? null : '2026-12-27T00:01:00.000Z')
                    ok = true
                  } catch {
                    ok = false
                  }
                  expect(ok).toBe(expectedOk)
                  if (ok) {
                    qaAttempt++
                    lastQaId = id
                    lastQaStatus = op.status
                    if (isActive) qaActive = true
                  }
                } else if (lastQaId !== null && lastQaStatus !== null && op.status !== lastQaStatus) {
                  const wasTerminal = lastQaStatus === 'clean' || lastQaStatus === 'findings' || lastQaStatus === 'failed'
                  const isRegression = lastQaStatus === 'running' && op.status === 'queued'
                  const expectedOk = !wasTerminal && !isRegression
                  const willBeActive = op.status === 'queued' || op.status === 'running'
                  let ok = false
                  try {
                    updateQaStep.run(op.status, willBeActive ? null : '2026-12-27T00:01:00.000Z', lastQaId)
                    ok = true
                  } catch {
                    ok = false
                  }
                  expect(ok).toBe(expectedOk)
                  if (ok) {
                    lastQaStatus = op.status
                    qaActive = willBeActive
                  }
                }

                const activeCount = (
                  db
                    .prepare("SELECT COUNT(*) AS c FROM qa_runs WHERE project_id = 'p1' AND card_id = ? AND head_sha = ? AND status IN ('queued','running')")
                    .get(cardId, sha) as { c: number }
                ).c
                expect(activeCount).toBe(qaActive ? 1 : 0)
              }

              let debtOpen = false
              let debtAttempt = 1
              let lastDebtId: string | null = null
              let lastDebtStatus: string | null = null

              for (const op of debtOps) {
                if (op.kind === 'insert_debt') {
                  const isOpen = op.status === 'open'
                  const expectedOk = !(debtOpen && isOpen)
                  const id = `rd-${randomUUID()}`
                  let ok = false
                  try {
                    insertDebtStep.run(
                      id,
                      cardId,
                      debtAttempt,
                      sha,
                      op.status,
                      isOpen ? null : busId,
                      isOpen ? null : '2026-12-27T00:01:00.000Z',
                    )
                    ok = true
                  } catch {
                    ok = false
                  }
                  expect(ok).toBe(expectedOk)
                  if (ok) {
                    debtAttempt++
                    lastDebtId = id
                    lastDebtStatus = op.status
                    if (isOpen) debtOpen = true
                  }
                } else if (lastDebtId !== null && lastDebtStatus !== null && op.status !== lastDebtStatus) {
                  const isRegression = lastDebtStatus === 'resolved' && op.status === 'open'
                  const expectedOk = !isRegression
                  const willBeOpen = op.status === 'open'
                  let ok = false
                  try {
                    updateDebtStep.run(
                      op.status,
                      willBeOpen ? null : busId,
                      willBeOpen ? null : '2026-12-27T00:01:00.000Z',
                      lastDebtId,
                    )
                    ok = true
                  } catch {
                    ok = false
                  }
                  expect(ok).toBe(expectedOk)
                  if (ok) {
                    lastDebtStatus = op.status
                    debtOpen = willBeOpen
                  }
                }

                const openCount = (
                  db
                    .prepare("SELECT COUNT(*) AS c FROM review_debts WHERE project_id = 'p1' AND card_id = ? AND head_sha = ? AND status = 'open'")
                    .get(cardId, sha) as { c: number }
                ).c
                expect(openCount).toBe(debtOpen ? 1 : 0)
              }
            } finally {
              db.exec('ROLLBACK TO prop_partial')
              db.exec('RELEASE prop_partial')
            }
          },
        ),
        { numRuns: 40 },
      )
    } finally {
      db.close()
    }
  })
})
