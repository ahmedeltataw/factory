import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openStore } from '../supervisor/src/app/store.ts'

const directories: string[] = []
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'factory-m8-01-'))
  directories.push(directory)
  return join(directory, 'state.sqlite')
}

afterEach(() => vi.restoreAllMocks())
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true })
})

const call = {
  call_id: 'call', project_id: 'p', idempotency_key: 'key', call_type: 'plan',
  trigger_kind: 'manual', trigger_version: 1, task_id: null, status: 'pending',
  input_hash: 'input', prefix_hash: 'prefix', card_versions_json: '{}',
  memory_query_ids_json: '[]', started_at: '2026-11-19T00:00:00.000Z',
}
const attempt = {
  id: 'attempt', call_id: 'call', attempt_no: 1, stage: 'primary', provider: 'provider',
  model: 'model', model_family: 'family', cli_version: '1', outcome: 'valid',
  started_at: '2026-11-19T00:00:00.000Z', ended_at: '2026-11-19T00:00:01.000Z',
}
const override = {
  id: 'override', project_id: 'p', call_id: null, author: 'designer', reason: 'approved',
  scope_json: '["src"]', created_by_command: 'c1', created_at: '2026-11-19T00:00:00.000Z',
}
function insert(
  db: DatabaseSync, table: string, values: Record<string, SQLInputValue>,
  mode: 'INSERT' | 'INSERT OR REPLACE' = 'INSERT',
): void {
  const columns = Object.keys(values)
  db.prepare(`${mode} INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...Object.values(values))
}

describe('M8-01 brain audit constraints', () => {
  let db: DatabaseSync
  beforeAll(() => {
    db = openStore(databasePath())
    db.exec(`
      PRAGMA recursive_triggers = OFF;
      INSERT INTO projects VALUES ('p', 'Project', 'now'), ('other', 'Other', 'now');
      INSERT INTO commands VALUES ('c1', 'p', 'task.create', '{}', 'now'), ('c2', 'p', 'task.create', '{}', 'now');
      INSERT INTO tasks (id, project_id, created_by_command, title, status, created_at, updated_at)
        VALUES ('t1', 'p', 'c1', 'First', 'ready', 'now', 'now'), ('t2', 'p', 'c2', 'Second', 'ready', 'now', 'now');
    `)
  })
  beforeEach(() => db.exec('SAVEPOINT schema_test'))
  afterEach(() => db.exec('ROLLBACK TO schema_test; RELEASE schema_test'))
  afterAll(() => db.close())

  it('creates the exact columns, nullable defaults, foreign keys, and lookup index', () => {
    const columns = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)
    expect(columns('brain_calls')).toEqual([
      'call_id', 'project_id', 'idempotency_key', 'call_type', 'trigger_kind', 'trigger_version',
      'task_id', 'status', 'escalation_reason', 'input_hash', 'prefix_hash', 'card_versions_json',
      'memory_query_ids_json', 'final_output_hash', 'final_output_json', 'vetoes_json', 'started_at', 'ended_at',
    ])
    expect(columns('brain_call_attempts')).toEqual([
      'id', 'call_id', 'attempt_no', 'stage', 'provider', 'model', 'model_family', 'cli_version',
      'outcome', 'raw_output', 'output_hash', 'error_detail', 'started_at', 'ended_at',
    ])
    expect(columns('brain_overrides')).toEqual([
      'id', 'project_id', 'call_id', 'author', 'reason', 'scope_json', 'expires_at',
      'followup_adr', 'created_by_command', 'created_at',
    ])
    const foreignKeys = (table: string) => db.prepare(`PRAGMA foreign_key_list(${table})`).all()
      .map(row => `${row.from}:${row.table}.${row.to}`).sort()
    expect(foreignKeys('brain_calls')).toEqual(['project_id:projects.id', 'task_id:tasks.id'])
    expect(foreignKeys('brain_call_attempts')).toEqual(['call_id:brain_calls.call_id'])
    expect(foreignKeys('brain_overrides')).toEqual([
      'call_id:brain_calls.call_id', 'created_by_command:commands.id', 'project_id:projects.id',
    ])
    expect(db.prepare('PRAGMA index_info(brain_calls_project_type)').all().map(row => row.name))
      .toEqual(['project_id', 'call_type', 'started_at'])
    const { trigger_version: _version, ...unversioned } = call
    expect(() => insert(db, 'brain_calls', unversioned)).toThrow(/NOT NULL constraint failed: brain_calls.trigger_version/)
    expect(db.prepare('SELECT * FROM brain_calls').all()).toEqual([])
    insert(db, 'brain_calls', call)
    expect(db.prepare('SELECT trigger_version FROM brain_calls').get()).toEqual({ trigger_version: call.trigger_version })
    insert(db, 'brain_call_attempts', attempt)
    insert(db, 'brain_overrides', override)
    expect(db.prepare('SELECT task_id, escalation_reason, final_output_hash, final_output_json, vetoes_json, ended_at FROM brain_calls').get())
      .toEqual({ task_id: null, escalation_reason: null, final_output_hash: null, final_output_json: null, vetoes_json: '[]', ended_at: null })
    expect(db.prepare('SELECT raw_output, output_hash, error_detail FROM brain_call_attempts').get())
      .toEqual({ raw_output: null, output_hash: null, error_detail: null })
    expect(db.prepare('SELECT call_id, expires_at, followup_adr FROM brain_overrides').get())
      .toEqual({ call_id: null, expires_at: null, followup_adr: null })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('accepts all enum values and inclusive version/attempt boundaries', () => {
    for (const [i, callType] of ['plan', 'answer', 'unblock', 'triage', 'arbitrate', 'change-impact', 'milestone-review'].entries()) {
      insert(db, 'brain_calls', { ...call, call_id: `type-${i}`, idempotency_key: `type-${i}`, call_type: callType, trigger_version: i + 1 })
    }
    for (const status of ['pending', 'ok', 'insufficient_evidence', 'escalated', 'vetoed', 'failed']) {
      insert(db, 'brain_calls', { ...call, call_id: status, idempotency_key: status, status })
    }
    for (const [i, stage] of ['primary', 'repair', 'cross_family_retry'].entries()) {
      insert(db, 'brain_call_attempts', { ...attempt, id: stage, call_id: 'pending', attempt_no: i + 1, stage })
    }
    for (const outcome of ['valid', 'invalid_output', 'provider_error', 'vetoed']) {
      const id = `outcome-${outcome}`
      insert(db, 'brain_calls', { ...call, call_id: id, idempotency_key: id })
      insert(db, 'brain_call_attempts', { ...attempt, id: outcome, call_id: id, outcome })
    }
    for (const escalationReason of ['brain-recovery-exhausted', 'brain-unavailable', 'model-escalated']) {
      insert(db, 'brain_calls', { ...call, call_id: escalationReason, idempotency_key: escalationReason, escalation_reason: escalationReason })
    }
  })

  it.each([
    ['call_type', 'admit'], ['call_type', 'unknown'], ['call_type', 'PLAN'],
    ['status', 'running'], ['status', 'unknown'], ['status', ''],
    ['trigger_version', 0], ['trigger_version', -1], ['trigger_version', 1.5],
    ['trigger_version', '1.5'], ['trigger_version', 'invalid'],
    ['escalation_reason', 'unknown'],
  ])('rejects invalid brain_calls.%s = %s', (column, value) => {
    expect(() => insert(db, 'brain_calls', { ...call, [column]: value })).toThrow(/CHECK constraint failed/)
  })

  it.each([
    ['stage', 'fallback'], ['stage', 'PRIMARY'], ['outcome', 'failed'], ['outcome', ''],
    ['attempt_no', 0], ['attempt_no', -1], ['attempt_no', 4], ['attempt_no', 1.5],
    ['attempt_no', '1.5'], ['attempt_no', 'invalid'],
  ])('rejects invalid brain_call_attempts.%s = %s', (column, value) => {
    insert(db, 'brain_calls', call)
    expect(() => insert(db, 'brain_call_attempts', { ...attempt, [column]: value })).toThrow(/CHECK constraint failed/)
  })

  it("applies INTEGER affinity to text '1' before evaluating the CHECK constraints", () => {
    insert(db, 'brain_calls', { ...call, trigger_version: '1' })
    insert(db, 'brain_call_attempts', { ...attempt, attempt_no: '1' })
    expect(db.prepare('SELECT trigger_version, typeof(trigger_version) AS storage FROM brain_calls').get())
      .toEqual({ trigger_version: 1, storage: 'integer' })
    expect(db.prepare('SELECT attempt_no, typeof(attempt_no) AS storage FROM brain_call_attempts').get())
      .toEqual({ attempt_no: 1, storage: 'integer' })
  })

  it('enforces every required value and foreign-key reference', () => {
    insert(db, 'brain_calls', call)
    for (const [table, values, required] of [
      ['brain_calls', { ...call, call_id: 'new', idempotency_key: 'new', vetoes_json: '[]' }, [
        'call_id', 'project_id', 'idempotency_key', 'call_type', 'trigger_kind', 'trigger_version', 'status',
        'input_hash', 'prefix_hash', 'card_versions_json', 'memory_query_ids_json', 'vetoes_json', 'started_at',
      ]],
      ['brain_call_attempts', attempt, [
        'id', 'call_id', 'attempt_no', 'stage', 'provider', 'model', 'model_family', 'cli_version', 'outcome', 'started_at', 'ended_at',
      ]],
      ['brain_overrides', override, ['id', 'project_id', 'author', 'reason', 'scope_json', 'created_by_command', 'created_at']],
    ] as const) {
      for (const name of required) {
        expect(() => insert(db, table, { ...values, [name]: null }), `${table}.${name}`)
          .toThrow(`NOT NULL constraint failed: ${table}.${name}`)
      }
    }
    for (const values of [{ project_id: 'missing' }, { task_id: 'missing' }]) {
      expect(() => insert(db, 'brain_calls', { ...call, call_id: 'new', idempotency_key: 'new', ...values }))
        .toThrow(/FOREIGN KEY constraint failed/)
    }
    expect(() => insert(db, 'brain_call_attempts', { ...attempt, call_id: 'missing' })).toThrow(/FOREIGN KEY constraint failed/)
    for (const values of [{ project_id: 'missing' }, { call_id: 'missing' }, { created_by_command: 'missing' }]) {
      expect(() => insert(db, 'brain_overrides', { ...override, ...values })).toThrow(/FOREIGN KEY constraint failed/)
    }
  })

  it('enforces primary/composite uniqueness while keeping projects and calls independent', () => {
    insert(db, 'brain_calls', call)
    expect(() => insert(db, 'brain_calls', { ...call, idempotency_key: 'different' })).toThrow(/UNIQUE constraint failed/)
    expect(() => insert(db, 'brain_calls', { ...call, call_id: 'duplicate' })).toThrow(/UNIQUE constraint failed/)
    insert(db, 'brain_calls', { ...call, call_id: 'other', project_id: 'other' })
    insert(db, 'brain_call_attempts', attempt)
    expect(() => insert(db, 'brain_call_attempts', { ...attempt, attempt_no: 2 })).toThrow(/UNIQUE constraint failed/)
    expect(() => insert(db, 'brain_call_attempts', { ...attempt, id: 'duplicate' })).toThrow(/UNIQUE constraint failed/)
    insert(db, 'brain_call_attempts', { ...attempt, id: 'other', call_id: 'other' })
    insert(db, 'brain_overrides', override)
    expect(() => insert(db, 'brain_overrides', override)).toThrow(/UNIQUE constraint failed/)
    insert(db, 'brain_overrides', { ...override, id: 'other', call_id: 'other', expires_at: 'later', followup_adr: 'ADR-1' })
  })

  it.each([
    ['brain_calls', { ...call, status: 'ok' }, { ...call, call_id: 'forged', idempotency_key: 'forged' }],
    ['brain_call_attempts', attempt, { ...attempt, id: 'forged', attempt_no: 2 }],
    ['brain_overrides', override, { ...override, id: 'forged', reason: 'changed' }],
  ] as const)('blocks hidden-rowid replacement on %s with recursive triggers off', (table, original, replacement) => {
    expect(db.prepare('PRAGMA recursive_triggers').get()).toEqual({ recursive_triggers: 0 })
    if (table === 'brain_call_attempts') insert(db, 'brain_calls', call)
    insert(db, table, original)
    const rows = db.prepare(`SELECT * FROM ${table}`)
    const before = rows.all()
    expect(before).toHaveLength(1)
    expect(() => insert(db, table, { rowid: 1, ...replacement }, 'INSERT OR REPLACE'))
      .toThrow(/no column named rowid/)
    expect(rows.all()).toEqual(before)
  })

  it.each([
    ['brain_calls', 'call_id', { ...call, status: 'ok' }, { ...call, idempotency_key: 'new' }],
    ['brain_calls', 'project_id, idempotency_key', { ...call, status: 'ok' }, { ...call, call_id: 'new' }],
    ['brain_call_attempts', 'id', attempt, { ...attempt, attempt_no: 2 }],
    ['brain_call_attempts', 'call_id, attempt_no', attempt, { ...attempt, id: 'new' }],
    ['brain_overrides', 'id', override, { ...override, reason: 'changed' }],
  ] as const)('blocks INSERT OR REPLACE on %s (%s) with recursive triggers off', (table, _key, original, replacement) => {
    if (table === 'brain_call_attempts') insert(db, 'brain_calls', call)
    insert(db, table, original)
    const rows = db.prepare(`SELECT * FROM ${table}`)
    const before = rows.all()
    expect(() => insert(db, table, replacement, 'INSERT OR REPLACE'))
      .toThrow(`UNIQUE constraint failed: ${table} are permanent`)
    expect(rows.all()).toEqual(before)
  })

  it.each([
    ['call_id', 'different'], ['project_id', 'other'], ['idempotency_key', 'different'],
    ['call_type', 'answer'], ['trigger_kind', 'other'], ['trigger_version', 2],
    ['task_id', 't2'], ['input_hash', 'different'], ['prefix_hash', 'different'],
    ['card_versions_json', '{"lead":"2"}'], ['memory_query_ids_json', '["m1"]'], ['started_at', 'later'],
  ])('rejects changes to immutable %s during an otherwise valid transition', (column, value) => {
    insert(db, 'brain_calls', { ...call, task_id: 't1' })
    const before = db.prepare('SELECT * FROM brain_calls').get()
    expect(() => db.prepare(`UPDATE brain_calls SET status = 'ok', ${column} = ? WHERE call_id = 'call'`).run(value))
      .toThrow('brain_calls inputs and terminal outcomes are immutable')
    expect(db.prepare('SELECT * FROM brain_calls').get()).toEqual(before)
  })

  it.each([[null, 't1'], ['t1', null]] as const)('rejects task_id changes from %s to %s', (from, to) => {
    insert(db, 'brain_calls', { ...call, task_id: from })
    expect(() => db.prepare("UPDATE brain_calls SET status = 'ok', task_id = ?").run(to))
      .toThrow('brain_calls inputs and terminal outcomes are immutable')
  })

  it('rejects every pending-to-pending update and invalid terminal status', () => {
    insert(db, 'brain_calls', call)
    for (const assignment of ["status = 'pending'", "ended_at = 'later'", "final_output_hash = 'hash'", "status = 'pending', task_id = NULL"]) {
      expect(() => db.exec(`UPDATE brain_calls SET ${assignment}`)).toThrow('brain_calls inputs and terminal outcomes are immutable')
    }
    expect(() => db.exec("UPDATE brain_calls SET status = 'unknown'")).toThrow(/CHECK constraint failed/)
  })

  it.each(['ok', 'insufficient_evidence', 'escalated', 'vetoed', 'failed'])('allows one terminal transition to %s and freezes the result', status => {
    for (const [i, taskId] of [null, 't1'].entries()) {
      const id = `call-${i}`
      insert(db, 'brain_calls', { ...call, call_id: id, idempotency_key: id, task_id: taskId })
      db.prepare(`UPDATE brain_calls SET status = ?, escalation_reason = 'model-escalated',
        final_output_hash = 'hash', final_output_json = '{}', vetoes_json = '["policy"]', ended_at = 'later'
        WHERE call_id = ?`).run(status, id)
      expect(db.prepare('SELECT status, task_id, escalation_reason, final_output_hash, final_output_json, vetoes_json, ended_at FROM brain_calls WHERE call_id = ?').get(id))
        .toEqual({ status, task_id: taskId, escalation_reason: 'model-escalated', final_output_hash: 'hash', final_output_json: '{}', vetoes_json: '["policy"]', ended_at: 'later' })
      for (const assignment of ["status = 'pending'", "status = 'ok'", "ended_at = NULL", "final_output_hash = 'other'", "escalation_reason = NULL"]) {
        expect(() => db.prepare(`UPDATE brain_calls SET ${assignment} WHERE call_id = ?`).run(id))
          .toThrow('brain_calls inputs and terminal outcomes are immutable')
      }
    }
  })

  it('forbids deletes and any update to attempts/overrides without losing audit data', () => {
    insert(db, 'brain_calls', call)
    insert(db, 'brain_call_attempts', attempt)
    insert(db, 'brain_overrides', { ...override, call_id: 'call' })
    for (const table of ['brain_calls', 'brain_call_attempts', 'brain_overrides']) {
      const before = db.prepare(`SELECT * FROM ${table}`).all()
      expect(() => db.exec(`DELETE FROM ${table}`)).toThrow(`${table} are permanent`)
      if (table !== 'brain_calls') {
        for (const { name } of db.prepare(`PRAGMA table_info(${table})`).all()) {
          expect(() => db.exec(`UPDATE ${table} SET ${name} = ${name}`)).toThrow(`${table} are immutable`)
        }
      }
      expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(before)
    }
  })

  it('keeps earlier audit guards and live-attempt uniqueness enforced on a fresh v10 store', () => {
    db.exec(`
      INSERT INTO command_outcomes VALUES ('c1', 'applied', NULL, 1, 'now');
      INSERT INTO attempts (id, task_id, attempt_no, status, lease_generation)
        VALUES ('worker', 't1', 1, 'running', 1);
      INSERT INTO evidence VALUES ('worker', 'base', 'head', '[]', 'stdout', 'stderr', 'now');
      INSERT INTO task_deps VALUES ('t2', 't1');
    `)
    expect(() => db.exec("INSERT INTO attempts (id, task_id, attempt_no, status, lease_generation) VALUES ('duplicate', 't1', 2, 'pending', 1)"))
      .toThrow(/UNIQUE constraint failed/)
    for (const [table, assignment, error] of [
      ['command_outcomes', "outcome = 'rejected'", 'command_outcomes are append-only'],
      ['evidence', "head_sha = 'changed'", 'evidence is immutable'],
      ['task_deps', "depends_on = 't1'", 'task_deps are immutable'],
    ]) {
      expect(() => db.exec(`UPDATE ${table} SET ${assignment}`)).toThrow(error)
      expect(() => db.exec(`DELETE FROM ${table}`)).toThrow(error)
    }
    expect(db.prepare('PRAGMA index_info(projects_name_idx)').all().map(row => row.name)).toEqual(['name'])
  })
})

describe('M8-01 transactional store opening', () => {
  it('enables storage settings and reopens a completed v10 database unchanged', () => {
    const path = databasePath()
    for (let pass = 0; pass < 2; pass++) {
      const db = openStore(path)
      try {
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 10 })
        expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
        expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 })
        expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
      } finally { db.close() }
    }
  })

  it('rolls back migration 10 even when a failure happens after its tables are created', () => {
    const path = databasePath()
    const old = new DatabaseSync(path)
    old.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT); INSERT INTO projects VALUES ('p', 'preserved'); PRAGMA user_version = 9")
    const before = old.prepare('SELECT * FROM sqlite_master').all()
    old.close()
    const exec = DatabaseSync.prototype.exec
    const close = DatabaseSync.prototype.close
    const transactionsAtClose: boolean[] = []
    const failure = new Error('migration failed')
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('PRAGMA user_version = 10')) throw failure
      return exec.call(this, sql)
    })
    vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      transactionsAtClose.push(this.isTransaction)
      return close.call(this)
    })
    expect(() => openStore(path)).toThrow(failure)
    expect(transactionsAtClose).toEqual([false])
    vi.restoreAllMocks()
    const db = new DatabaseSync(path)
    try {
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
      expect(db.prepare('SELECT * FROM sqlite_master').all()).toEqual(before)
      expect(db.prepare('SELECT * FROM projects').all()).toEqual([{ id: 'p', name: 'preserved' }])
    } finally { db.close() }
  })

  it('refuses v11 before WAL changes and rechecks the version after acquiring the transaction', () => {
    const path = databasePath()
    const future = new DatabaseSync(path)
    future.exec("CREATE TABLE future_data (value TEXT); INSERT INTO future_data VALUES ('preserved'); PRAGMA user_version = 11")
    future.close()
    const before = readFileSync(path)
    expect(() => openStore(path)).toThrow('store: unsupported schema version 11')
    expect(readFileSync(path)).toEqual(before)

    const exec = DatabaseSync.prototype.exec
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'BEGIN IMMEDIATE') exec.call(this, 'PRAGMA user_version = 11')
      return exec.call(this, sql)
    })
    expect(() => openStore(databasePath())).toThrow('store: unsupported schema version 11')
  })

  it('refuses non-WAL stores', () => {
    expect(() => openStore(':memory:')).toThrow('store: WAL journal mode is required')
  })

  it.each([null, new Error('ordinary failure'), Object.assign(new Error('busy'), { errcode: 5 })])('preserves non-I/O failure %s without retrying', failure => {
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(() => { throw failure })
    let caught: unknown = Symbol('not thrown')
    try { openStore(databasePath()) } catch (error) { caught = error }
    expect(caught).toBe(failure)
    expect(exec).toHaveBeenCalledTimes(1)
  })

  it('preserves a migration failure if rollback and connection cleanup also fail', () => {
    const exec = DatabaseSync.prototype.exec
    const close = DatabaseSync.prototype.close
    const failure = new Error('original failure')
    const failureClose = new Error('close failure')
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'COMMIT') {
        exec.call(this, 'ROLLBACK')
        throw failure
      }
      return exec.call(this, sql)
    })
    vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      close.call(this)
      throw failureClose
    })
    expect(() => openStore(databasePath())).toThrow(failure)
  })
})
