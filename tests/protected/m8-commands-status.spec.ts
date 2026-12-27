import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { applyPendingCommands } from '../../supervisor/src/app/apply-commands.ts'
import { appendCommand } from '../../supervisor/src/app/commands.ts'
import { formatStatus, readStatus } from '../../supervisor/src/app/status.ts'
import { openStore } from '../../supervisor/src/app/store.ts'
import { acquireSupervisor } from '../../supervisor/src/app/supervisor-lease.ts'
import type { BrainCallType, BrainOutputMap } from '../../supervisor/src/brain/schemas.ts'
import { CURRENT_SCHEMA_VERSION } from './helpers/status-shape.ts'

const cli = fileURLToPath(new URL('../../supervisor/src/cli/main.ts', import.meta.url))
const createdAt = '2026-01-01T00:00:00.000Z'
const projectId = 'project-a'
const options = { nowMs: Date.now(), staleAfterMs: 300_000 }

function storeFixture() {
  let dir: string
  let db: DatabaseSync
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'factory-m8-07-'))
    db = openStore(join(dir, 'state.sqlite'))
    db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(projectId, 'Project', createdAt)
    db.prepare("INSERT INTO project_config (project_id, repo_path, base_ref, created_at) VALUES (?, ?, 'main', ?)")
      .run(projectId, dir, createdAt)
    const phase = db.prepare('INSERT INTO phases (project_id, name, ord, status, opened_at) VALUES (?, ?, ?, ?, ?)')
    for (const [i, name] of ['intake', 'development', 'qa', 'devops', 'handover'].entries()) {
      phase.run(projectId, name, i + 1, i === 0 ? 'open' : 'locked', i === 0 ? createdAt : null)
    }
  })
  afterAll(() => {
    db?.close()
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  return () => ({ db, dir })
}

function factory(cwd: string, exit: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 10_000, windowsHide: true })
  if (result.error) throw result.error
  expect(result.status, result.stderr || result.stdout).toBe(exit)
  return result
}

function queue(db: DatabaseSync, kind: string, payload: object, project = projectId, id = randomUUID()) {
  expect(appendCommand(db, { id, projectId: project, kind, payloadJson: JSON.stringify(payload), createdAt })).toBe('created')
  return id
}

function apply(db: DatabaseSync, dir: string) {
  const handle = acquireSupervisor(db, dir, { ...options, nowMs: Date.now() })
  try {
    applyPendingCommands(db, handle)
  } finally {
    handle.release(Date.now())
  }
}

const override = { author: 'Designer', reason: 'Allow the documented exception', scope: ['src/ui'] }
const request = { callType: 'answer', idempotencyKey: 'q1', triggerKind: 'question', bundleJson: '{"question":"Which file?"}' }
const scopes = Array.from({ length: 20 }, (_, i) => `src/${String(i).padStart(2, '0')}`)

function outcome(db: DatabaseSync, id: string) {
  return db.prepare('SELECT outcome, reason FROM command_outcomes WHERE command_id = ?').get(id)
}

function brainRows(db: DatabaseSync) {
  return {
    calls: db.prepare('SELECT * FROM brain_calls ORDER BY call_id').all(),
    attempts: db.prepare('SELECT * FROM brain_call_attempts ORDER BY id').all(),
    overrides: db.prepare('SELECT * FROM brain_overrides ORDER BY id').all(),
  }
}

function snapshotExcept(db: DatabaseSync, excluded: string[]) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  return Object.fromEntries(tables
    .map(row => String(row.name))
    .filter(name => !excluded.includes(name))
    .map(name => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all()]))
}

function checkReplay(db: DatabaseSync, dir: string) {
  const outcomes = db.prepare('SELECT * FROM command_outcomes ORDER BY command_id')
  const original = outcomes.all()
  const brain = brainRows(db)
  apply(db, dir)
  expect(outcomes.all()).toEqual(original)
  expect(brainRows(db)).toEqual(brain)
}

// acquireSupervisor and fencedWrite own BEGIN IMMEDIATE. Commit each batch once,
// then share its immutable results across cases without nesting transactions.
describe('M8-07 rejected commands', () => {
  const fixture = storeFixture()
  const invalidScopes: [string, unknown][] = [
    ['omitted', undefined], ['scalar', 'src'], ['non-string item', ['src', 7]],
    ['zero items', []], ['21 items', [...scopes, 'src/20']], ['empty item', ['']],
    ['blank item', ['src', ' \t ']], ['129 characters', ['a'.repeat(129)]],
    ['parent only', ['..']], ['leading parent', ['../src']], ['middle parent', ['src/../file']],
    ['trailing parent', ['src/..']], ['space', ['src/a b']], ['backslash', ['src\\file']],
    ['comma', ['src,a']], ['wildcard', ['src/*']], ['non-ASCII', ['src/ملف']],
    ['embedded newline', ['src\na']], ['NUL', ['src\u0000a']],
  ]
  const overrides = [
    { name: 'absent author', reason: 'missing-author', payload: { author: undefined } },
    { name: 'blank author', reason: 'missing-author', payload: { author: '  ' } },
    { name: 'absent reason', reason: 'missing-reason', payload: { reason: undefined } },
    { name: 'blank reason', reason: 'missing-reason', payload: { reason: '\t' } },
    { name: 'missing call', reason: 'unknown-call-id', payload: { callId: 'missing-call' } },
    { name: 'bad timestamp', reason: 'invalid-expiry', payload: { expiresAt: 'not-a-date' } },
    ...invalidScopes.map(([name, scope]) => ({ name, reason: 'invalid-scope', payload: { scope } })),
  ].map(({ name, reason, payload }) => ({ name, reason, kind: 'brain.override', payload: { ...override, ...payload } }))
  const requests = [
    { name: 'unregistered type', reason: 'unknown-call-type', payload: { callType: 'review' } },
    { name: 'absent type', reason: 'unknown-call-type', payload: { callType: undefined } },
    { name: 'absent key', reason: 'missing-key', payload: { idempotencyKey: undefined } },
    { name: 'blank key', reason: 'missing-key', payload: { idempotencyKey: ' ' } },
    { name: 'absent trigger', reason: 'missing-trigger', payload: { triggerKind: undefined } },
    { name: 'blank trigger', reason: 'missing-trigger', payload: { triggerKind: '\t' } },
    { name: 'missing task', reason: 'unknown-task', payload: { taskId: 'missing-task' } },
    { name: 'absent bundle', reason: 'invalid-bundle', payload: { bundleJson: undefined } },
    { name: 'malformed JSON', reason: 'invalid-bundle', payload: { bundleJson: '{"a":' } },
    { name: 'non-string bundle', reason: 'invalid-bundle', payload: { bundleJson: {} } },
  ].map(({ name, reason, payload }) => ({ name, reason, kind: 'brain.request', payload: { ...request, ...payload } }))

  const invalid = [...overrides, ...requests].map(test => ({ ...test, id: randomUUID() }))
  beforeAll(() => {
    const { db, dir } = fixture()
    for (const { id, kind, payload } of invalid) queue(db, kind, payload, projectId, id)
    apply(db, dir)
  })

  it.each(invalid)('CHK-M8-07-a: $kind rejects $name with $reason', ({ id, reason }) => {
    expect(outcome(fixture().db, id)).toEqual({ outcome: 'rejected', reason })
  })

  it('CHK-M8-07-a: rejected commands have no brain side effects and are never replayed', () => {
    const { db, dir } = fixture()
    expect(brainRows(db)).toEqual({ calls: [], attempts: [], overrides: [] })
    checkReplay(db, dir)
  })
})

describe('M8-07 Supervisor queue', () => {
  const fixture = storeFixture()

  it('CHK-M8-07-a: double-queued requests are applied once each without creating a brain call', () => {
    const { db, dir } = fixture()
    const taskId = queue(db, 'task.create', { title: 'Answer this question' })
    apply(db, dir)
    expect(outcome(db, taskId)).toEqual({ outcome: 'applied', reason: null })
    const snapshot = () => snapshotExcept(db, ['commands', 'command_outcomes', 'supervisor_lease'])
    const before = snapshot()
    const ids = [queue(db, 'brain.request', request), queue(db, 'brain.request', request)]
    for (const callType of ['plan', 'answer', 'unblock', 'triage', 'arbitrate', 'change-impact', 'milestone-review']) {
      ids.push(queue(db, 'brain.request', { ...request, callType, taskId, idempotencyKey: `key-${callType}` }))
    }
    expect(db.prepare('SELECT command_id FROM command_outcomes').all()).toEqual([{ command_id: taskId }])
    expect(snapshot()).toEqual(before)
    const empty = { calls: [], attempts: [], overrides: [] }
    expect(brainRows(db)).toEqual(empty)
    apply(db, dir)
    expect(snapshot()).toEqual(before)
    expect(brainRows(db)).toEqual(empty)
    checkReplay(db, dir)
    expect(ids.map(id => outcome(db, id))).toEqual(ids.map(() => ({ outcome: 'applied', reason: null })))
  })
})

describe('M8-07 override scope', () => {
  const fixture = storeFixture()

  it('CHK-M8-07-a: accepts 1 and 20 items, 1 and 128 characters, trims, deduplicates and sorts', () => {
    const { db, dir } = fixture()
    const max = 'a'.repeat(128)
    const valid = [
      { scope: ['z'], stored: ['z'] },
      { scope: [max], stored: [max] },
      { scope: [...scopes].reverse(), stored: scopes },
      { scope: [' z-9 ', 'b..c', 'A_1:src/ok.ts', 'z-9', ' b..c '], stored: ['A_1:src/ok.ts', 'b..c', 'z-9'] },
    ]
    const commands = valid.map(({ scope, stored }) => ({ id: queue(db, 'brain.override', { ...override, scope }), stored }))
    expect(brainRows(db).overrides).toEqual([])
    apply(db, dir)
    checkReplay(db, dir)
    expect(brainRows(db).overrides).toHaveLength(commands.length)
    for (const { id, stored } of commands) {
      expect(outcome(db, id)).toEqual({ outcome: 'applied', reason: null })
      const row = db.prepare('SELECT * FROM brain_overrides WHERE created_by_command = ?').get(id)!
      expect(row).toMatchObject({
        project_id: projectId, call_id: null, author: override.author, reason: override.reason,
        expires_at: null, followup_adr: null, created_by_command: id,
      })
      expect(JSON.parse(String(row.scope_json))).toEqual(stored)
    }
  })
})

describe('M8-07 stopped Supervisor', () => {
  const fixture = storeFixture()

  it('CHK-M8-07-a: factory start drains both kinds queued while stopped, once', () => {
    const { db, dir } = fixture()
    const overrideId = queue(db, 'brain.override', override)
    const requestId = queue(db, 'brain.request', request)
    expect(db.prepare('SELECT * FROM supervisor_lease').all()).toEqual([])
    expect(db.prepare('SELECT * FROM command_outcomes').all()).toEqual([])
    expect(brainRows(db)).toEqual({ calls: [], attempts: [], overrides: [] })
    factory(dir, 0, 'start', '--state-dir', dir, '--exit-when-idle')
    expect(db.prepare('SELECT status FROM supervisor_lease').get()).toEqual({ status: 'released' })
    checkReplay(db, dir)
    expect([outcome(db, overrideId), outcome(db, requestId)]).toEqual([
      { outcome: 'applied', reason: null }, { outcome: 'applied', reason: null },
    ])
    expect(brainRows(db)).toEqual({
      calls: [], attempts: [], overrides: [expect.objectContaining({ created_by_command: overrideId })],
    })
  })
})

describe('M8-07 override CLI', () => {
  const fixture = storeFixture()

  it('CHK-M8-07-a: override CLI queues CSV and optional fields, only the Supervisor writes the audit row', () => {
    const { db, dir } = fixture()
    const { callId } = seedCall(db, 'linked', 1, 'answer', 'vetoed', [['primary', 'vetoed']])
    const expiresAt = '2099-04-15T00:00:00.000Z'
    const before = snapshotExcept(db, ['commands'])
    const result = factory(dir, 0, 'brain', 'override', '--state-dir', dir, '--author', override.author,
      '--reason', override.reason, '--scope', 'ui/z, src/a.ts,ui/z', '--call-id', callId,
      '--expires-at', expiresAt, '--adr', 'ADR-42', '--json')
    expect(JSON.parse(result.stdout)).toBeDefined()
    expect(snapshotExcept(db, ['commands'])).toEqual(before)
    const commands = db.prepare('SELECT id, project_id, kind, payload_json FROM commands').all()
    expect(commands).toHaveLength(1)
    const command = commands[0]!
    expect(command).toMatchObject({ project_id: projectId, kind: 'brain.override' })
    const payload = JSON.parse(String(command.payload_json))
    expect(payload).toMatchObject({ author: override.author, reason: override.reason, callId, expiresAt, followupAdr: 'ADR-42' })
    expect(Array.isArray(payload.scope)).toBe(true)
    expect(new Set(payload.scope.map((item: string) => item.trim()))).toEqual(new Set(['src/a.ts', 'ui/z']))
    apply(db, dir)
    checkReplay(db, dir)
    expect(outcome(db, String(command.id))).toEqual({ outcome: 'applied', reason: null })
    const { calls, overrides } = brainRows(db)
    expect(calls).toMatchObject([{ call_id: callId, status: 'vetoed' }])
    expect(overrides).toMatchObject([{
      project_id: projectId, author: override.author, reason: override.reason, call_id: callId,
      expires_at: expiresAt, followup_adr: 'ADR-42', created_by_command: command.id,
    }])
    expect(JSON.parse(String(overrides[0]!.scope_json))).toEqual(['src/a.ts', 'ui/z'])
  })
})

const unblock: BrainOutputMap['unblock'] = {
  schema_version: 1, call_id: 'unblock-1', status: 'ok', confidence: 0.9,
  provenance: [{ source: 'log', ref: 'build-7', claim: 'The dependency is ready' }],
  policy_check: { allowed: true, vetoes: [] },
  root_cause: 'Build order', evidence: [{ source: 'log', claim: 'Build finished' }],
  action: 'continue', question: null, stop: false,
}
const coreDir = fileURLToPath(new URL('../../cards/core/', import.meta.url))
const promptArgs = ['brain', 'prompt', '--type', 'unblock', '--card', 'lead', '--bundle']
const validateArgs = ['brain', 'validate', '--type', 'unblock', '--file']

function writeJson(dir: string, name: string, data: unknown) {
  const path = join(dir, name)
  writeFileSync(path, JSON.stringify(data))
  return path
}

function stateFiles(dir: string) {
  // Include the WAL since committed changes need not have reached state.sqlite.
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(name => /\.(?:sqlite3?|db)(?:-wal|-journal)?$/i.test(name))
    .sort()
    .map(name => [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')])
}

describe('M8-07 pure CLI', () => {
  const fixture = storeFixture()
  let empty: string
  let before: ReturnType<typeof stateFiles>
  beforeAll(() => {
    const { dir } = fixture()
    empty = join(dir, 'without-state')
    mkdirSync(empty)
    // Use the actual M8-04 cards even when the CLI resolves them relative to a temporary cwd.
    if (existsSync(coreDir)) {
      for (const cwd of [dir, empty]) cpSync(coreDir, join(cwd, 'cards', 'core'), { recursive: true })
    }
  })
  beforeEach(() => {
    const { db, dir } = fixture()
    db.exec('SAVEPOINT pure_cli')
    before = stateFiles(dir)
  })
  afterEach(() => {
    const { db, dir } = fixture()
    db.exec('ROLLBACK TO pure_cli; RELEASE pure_cli')
    expect(stateFiles(empty)).toEqual([])
    expect(stateFiles(dir)).toEqual(before)
  })

  it('CHK-M8-07-b: validate accepts a valid unblock without creating or changing state', () => {
    for (const cwd of [empty, fixture().dir]) {
      const file = writeJson(cwd, 'allowed.json', unblock)
      const result = factory(cwd, 0, ...validateArgs, file, '--json')
      expect(JSON.parse(result.stdout)).toMatchObject({ allowed: true, vetoes: [] })
    }
  })

  it.each([
    { name: 'S0 waiver', fields: { waived_severities: ['S0'] }, vetoes: ['s0-s1-waiver'] },
    { name: 'protected path', fields: { target_paths: ['.\\Tests\\Protected\\case.ts'] }, vetoes: ['forbidden-path'] },
    {
      name: 'multiple violations despite model approval',
      fields: { provenance: [], waived_severities: ['S0', 'S1'], target_paths: ['schemas/a', 'LICENSE'], destructive: true },
      vetoes: ['destructive-action', 'forbidden-path', 'missing-evidence', 's0-s1-waiver'],
    },
  ])('CHK-M8-07-b: validate rejects $name with exact sorted JSON vetoes', ({ fields, vetoes }) => {
    const { dir } = fixture()
    const file = writeJson(dir, 'veto.json', { ...unblock, ...fields })
    const result = factory(dir, 1, ...validateArgs, file, '--json')
    const json = JSON.parse(result.stdout)
    expect(json.allowed).toBe(false)
    expect(json.vetoes).toEqual(vetoes)
  })

  it('CHK-M8-07-b: validate rejects well-formed JSON that violates the selected schema', () => {
    const { dir } = fixture()
    const file = writeJson(dir, 'wrong-schema.json', { ...unblock, confidence: 1.01 })
    const result = factory(dir, 1, ...validateArgs, file)
    expect(result.stderr + result.stdout).toMatch(/\p{Script=Arabic}/u)
  })

  it.each([
    { command: 'validate', args: validateArgs, missing: true },
    { command: 'validate', args: validateArgs, missing: false },
    { command: 'prompt', args: promptArgs, missing: true },
    { command: 'prompt', args: promptArgs, missing: false },
  ])('CHK-M8-07-b: $command gives an Arabic file diagnostic (missing=$missing, otherwise bad JSON)', ({ args, missing }) => {
    const cwd = missing ? empty : fixture().dir
    const file = join(cwd, missing ? 'missing.json' : 'broken.json')
    if (!missing) writeFileSync(file, '{')
    const result = factory(cwd, 1, ...args, file)
    expect(result.stderr + result.stdout).toMatch(/\p{Script=Arabic}/u)
  })

  it('CHK-M8-07-b: two tasks share the exact lead prefix and SHA-256 but have distinct input hashes', () => {
    const render = (cwd: string, taskId: string) => {
      const bundle = writeJson(cwd, 'bundle.json', { taskBundle: { taskId, title: `Repair ${taskId}` }, untrustedEvidence: [] })
      const result = factory(cwd, 0, ...promptArgs, bundle, '--json')
      return JSON.parse(result.stdout)
    }
    const first = render(empty, 'task-alpha-451')
    const second = render(fixture().dir, 'task-beta-987')
    expect(existsSync(join(coreDir, 'lead.md'))).toBe(true)
    expect(first.systemPrefix).toEqual(expect.any(String))
    expect(first.systemPrefix.trim().length).toBeGreaterThan(0)
    expect(first.systemPrefix).not.toMatch(/\r|task-alpha-451|task-beta-987/)
    expect(second.systemPrefix).toBe(first.systemPrefix)
    expect(first.prefixHash).toBe(createHash('sha256').update(first.systemPrefix).digest('hex'))
    expect(second.prefixHash).toBe(first.prefixHash)
    expect(first.inputHash).toMatch(/^[a-f0-9]{64}$/)
    expect(second.inputHash).toMatch(/^[a-f0-9]{64}$/)
    expect(second.inputHash).not.toBe(first.inputHash)
  })
})

type CallStatus = 'pending' | 'ok' | 'insufficient_evidence' | 'escalated' | 'vetoed' | 'failed'
type Attempt = ['primary' | 'repair' | 'cross_family_retry', 'valid' | 'invalid_output' | 'provider_error' | 'vetoed']

function seedCall(
  db: DatabaseSync, callId: string, second: number, callType: BrainCallType, status: CallStatus,
  attempts: Attempt[], escalationReason: string | null = null, project = projectId,
) {
  const startedAt = new Date(Date.parse(createdAt) + second * 1000).toISOString()
  const endedAt = status === 'pending' ? null : new Date(Date.parse(startedAt) + 500).toISOString()
  db.prepare(`INSERT INTO brain_calls
    (call_id, project_id, idempotency_key, call_type, trigger_kind, trigger_version, status,
     escalation_reason, input_hash, prefix_hash, card_versions_json, memory_query_ids_json, started_at, ended_at)
    VALUES (?, ?, ?, ?, 'manual', 1, ?, ?, ?, ?, '{}', '[]', ?, ?)`)
    .run(callId, project, `key-${callId}`, callType, status, escalationReason, 'a'.repeat(64), 'b'.repeat(64), startedAt, endedAt)
  const insert = db.prepare(`INSERT INTO brain_call_attempts
    (id, call_id, attempt_no, stage, provider, model, model_family, cli_version, outcome, raw_output, started_at, ended_at)
    VALUES (?, ?, ?, ?, 'fake', 'test', ?, '1', ?, 'private-model-output', ?, ?)`)
  for (const [i, [stage, result]] of attempts.entries()) {
    insert.run(`${callId}-${i}`, callId, i + 1, stage, stage === 'cross_family_retry' ? 'other' : 'first',
      result, startedAt, endedAt ?? startedAt)
  }
  return { callId, projectId: project, callType, status, escalationReason, startedAt, endedAt, attempts: attempts.length }
}

// Seed status independently of command handling so a missing handler cannot mask a status defect.
function seedOverride(db: DatabaseSync, project = projectId, expiresAt: string | null = null) {
  const id = queue(db, 'brain.override', { ...override, expiresAt: expiresAt ?? undefined }, project)
  db.prepare("INSERT INTO command_outcomes (command_id, outcome, lease_generation, applied_at) VALUES (?, 'applied', 1, ?)")
    .run(id, createdAt)
  db.prepare(`INSERT INTO brain_overrides (id, project_id, author, reason, scope_json, expires_at, created_by_command, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), project, override.author, override.reason, JSON.stringify(override.scope), expiresAt, id, createdAt)
}

const zeroCounts = {
  totalCalls: 0,
  byStatus: { pending: 0, ok: 0, insufficient_evidence: 0, escalated: 0, vetoed: 0, failed: 0 },
  byType: { plan: 0, answer: 0, unblock: 0, triage: 0, arbitrate: 0, 'change-impact': 0, 'milestone-review': 0 },
  invalidOutputCount: 0, invalidOutputRate: 0, repairSuccessCount: 0, crossFamilyRetryCount: 0,
  vetoedCount: 0, escalatedCount: 0, overrideCount: 0, recent: [],
}

function expectStatus(dir: string, brain: object | null) {
  const status = readStatus(dir, options)
  const result = factory(dir, 0, 'status', '--state-dir', dir, '--json')
  const json = JSON.parse(result.stdout)
  expect(json).toEqual(status)
  expect(json.schemaVersion).toBe(CURRENT_SCHEMA_VERSION)
  expect(json.brain).toEqual(brain)
  expect(result.stdout).not.toContain('private-model-output')
}

describe('M8-07 empty status', () => {
  const fixture = storeFixture()

  it('CHK-M8-07-c: empty schema v10 exposes brain as null', () => {
    expectStatus(fixture().dir, null)
  })
})

describe('M8-07 override-only status', () => {
  const fixture = storeFixture()

  it('CHK-M8-07-c: an override alone exposes every zero-filled key and a zero rate', () => {
    const { db, dir } = fixture()
    seedOverride(db)
    expectStatus(dir, { ...zeroCounts, overrideCount: 1 })
  })
})

describe('M8-07 call-only status', () => {
  const fixture = storeFixture()

  it('CHK-M8-07-c: a pending call without attempts, overrides or an end time is still recent', () => {
    const { db, dir } = fixture()
    const call = seedCall(db, 'waiting', 1, 'change-impact', 'pending', [])
    expectStatus(dir, {
      ...zeroCounts, totalCalls: 1, byStatus: { ...zeroCounts.byStatus, pending: 1 },
      byType: { ...zeroCounts.byType, 'change-impact': 1 }, recent: [call],
    })
  })
})

function populateHistory(db: DatabaseSync) {
  const other = 'project-b'
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, 'Second project', ?)").run(other, createdAt)
  for (let i = 0; i < 4; i++) seedOverride(db)
  seedOverride(db, other, '2026-01-02T00:00:00.000Z')

  // The two omitted calls still contribute a successful repair and a failed cross-family retry.
  seedCall(db, 'z-oldest', 0, 'plan', 'ok', [['primary', 'invalid_output'], ['repair', 'valid']], null, other)
  seedCall(db, 'a-edge', 1, 'plan', 'escalated',
    [['primary', 'provider_error'], ['cross_family_retry', 'provider_error']], 'brain-unavailable')
  const edge = seedCall(db, 'b-edge', 1, 'triage', 'ok', [['primary', 'valid']], null, other)
  const question = seedCall(db, 'question', 2, 'answer', 'insufficient_evidence', [['primary', 'valid']])
  const exhausted = seedCall(db, 'exhausted', 3, 'unblock', 'escalated',
    [['primary', 'invalid_output'], ['repair', 'invalid_output'], ['cross_family_retry', 'invalid_output']],
    'brain-recovery-exhausted')
  const veto = seedCall(db, 'veto', 4, 'arbitrate', 'vetoed', [['primary', 'invalid_output'], ['repair', 'vetoed']])
  const model = seedCall(db, 'model', 5, 'milestone-review', 'escalated', [['primary', 'valid']], 'model-escalated')
  const retry = seedCall(db, 'retry', 6, 'change-impact', 'ok',
    [['primary', 'provider_error'], ['cross_family_retry', 'valid']], null, other)
  const failed = seedCall(db, 'failed', 7, 'triage', 'failed', [])
  // Insert the second tie in the opposite order so neither rowid direction suffices.
  const high = seedCall(db, 'z-tie', 8, 'plan', 'escalated',
    [['primary', 'invalid_output'], ['repair', 'invalid_output']], 'brain-recovery-exhausted')
  const low = seedCall(db, 'a-tie', 8, 'answer', 'insufficient_evidence', [['primary', 'valid']])
  // A crash between writing the attempt and finalizing the call must not inflate vetoedCount.
  const pending = seedCall(db, 'newest', 9, 'unblock', 'pending', [['primary', 'vetoed']], null, other)
  return [pending, high, low, failed, retry, model, veto, exhausted, question, edge]
}

describe('M8-07 database-wide status', () => {
  const fixture = storeFixture()
  let recent: ReturnType<typeof populateHistory>
  beforeAll(() => { recent = populateHistory(fixture().db) })

  it('CHK-M8-07-c: exact database-wide counts and unrounded attempt rate, newest ten by time then ID descending', () => {
    expectStatus(fixture().dir, {
      totalCalls: 12,
      byStatus: { pending: 1, ok: 3, insufficient_evidence: 2, escalated: 4, vetoed: 1, failed: 1 },
      byType: { plan: 3, answer: 2, unblock: 2, triage: 2, arbitrate: 1, 'change-impact': 1, 'milestone-review': 1 },
      invalidOutputCount: 7, invalidOutputRate: 7 / 18, repairSuccessCount: 2, crossFamilyRetryCount: 3,
      vetoedCount: 1, escalatedCount: 4, overrideCount: 5, recent,
    })
  })

  it('CHK-M8-07-c: Arabic status reports measured brain facts without private output or forecasts', () => {
    const { dir } = fixture()
    const status = readStatus(dir, options)
    const text = factory(dir, 0, 'status', '--state-dir', dir).stdout.trimEnd()
    expect(text).toBe(formatStatus(status))
    const otherLines = new Set(formatStatus({ ...status, brain: null } as typeof status).split('\n'))
    const facts = text.split('\n').filter(line => !otherLines.has(line)).join('\n')
    expect(facts).toMatch(/\p{Script=Arabic}/u)
    // Match complete numbers, excluding fragments of timestamps and decimal rates.
    const numbers: string[] = facts.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '').match(/\d+(?:\.\d+)?/g) ?? []
    expect(numbers).toEqual(expect.arrayContaining(['12', '7', '2', '3', '1', '4', '5']))
    const exactRate = numbers.includes(String(7 / 18)) || numbers.includes(String(7 / 18 * 100)) || /\b7\s*\/\s*18\b/.test(facts)
    expect(exactRate, facts).toBe(true)
    expect(facts).not.toMatch(/متبق|تقدير|متوقع|توقع|رموز|توكن|tokens?|forecast|private-model-output/i)
  })
})
