import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { formatStatus, readStatus } from '../../supervisor/src/app/status.ts'
import { openStore } from '../../supervisor/src/app/store.ts'
import { appendCommand } from '../../supervisor/src/app/commands.ts'
import { acquireSupervisor } from '../../supervisor/src/app/supervisor-lease.ts'
import { CURRENT_SCHEMA_VERSION, m2MinimalStatusShape } from './helpers/status-shape.ts'

const dirs: string[] = []
function directory(): string { const dir = mkdtempSync(join(tmpdir(), 'factory-status-')); dirs.push(dir); return dir }
function seed(dir: string): void {
  const db = new DatabaseSync(join(dir, 'state.sqlite'))
  try {
    db.exec(`CREATE TABLE commands (id TEXT PRIMARY KEY, payload_json TEXT); INSERT INTO commands VALUES ('c1', 'private-payload'), ('c2', '{}'); CREATE TABLE supervisor_lease (id INTEGER PRIMARY KEY, owner_id TEXT, generation INTEGER, heartbeat_ms INTEGER, status TEXT); PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`)
  } finally { db.close() }
}
function hash(path: string): string { return createHash('sha256').update(readFileSync(path)).digest('hex') }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

it('CHK-M2-04-a/c: reports observations without inventing live state or exposing payloads', () => {
  const dir = directory()
  seed(dir)
  const options = { nowMs: 2000, staleAfterMs: 500 }
  const path = join(dir, 'state.sqlite')
  const before = hash(path)
  expect(readStatus(dir, options)).toEqual(m2MinimalStatusShape({ recordedCommandCount: 2, lease: null }))
  expect(hash(path)).toBe(before)
  const db = new DatabaseSync(path)
  try { db.exec("INSERT INTO supervisor_lease VALUES (1, 'owner', 3, 1800, 'active')") } finally { db.close() }
  const status = readStatus(dir, options)
  expect(status).toEqual(m2MinimalStatusShape({
    recordedCommandCount: 2,
    lease: { ownerId: 'owner', generation: 3, heartbeatMs: 1800, state: 'active', freshness: 'fresh' },
  }))
  expect(JSON.stringify(status)).not.toContain('private-payload')
  const arabic = formatStatus(status)
  expect(arabic).toMatch(/[\u0600-\u06ff]/)
  expect(arabic).toContain('2')
  expect(arabic).toContain('owner')
  expect(arabic).not.toContain('private-payload')
  expect(arabic).not.toMatch(/RUNNING/i)
})

it('CHK-M2-04-a: distinguishes stale, future and released heartbeats', () => {
  const dir = directory()
  seed(dir)
  const db = new DatabaseSync(join(dir, 'state.sqlite'))
  try {
    db.exec("INSERT INTO supervisor_lease VALUES (1, 'owner', 1, 1500, 'active')")
    expect(readStatus(dir, { nowMs: 2000, staleAfterMs: 500 }).lease?.freshness).toBe('stale')
    db.exec("UPDATE supervisor_lease SET heartbeat_ms = 2001")
    expect(readStatus(dir, { nowMs: 2000, staleAfterMs: 500 }).lease?.freshness).toBe('future')
    db.exec("UPDATE supervisor_lease SET status = 'released'")
    expect(readStatus(dir, { nowMs: 2000, staleAfterMs: 500 }).lease?.freshness).toBe('not-applicable')
  } finally { db.close() }
})

it('CHK-M2-04-b: does not create missing DBs and rejects incompatible and malformed data', () => {
  const dir = directory()
  const path = join(dir, 'state.sqlite')
  expect(() => readStatus(dir, { nowMs: 2000, staleAfterMs: 500 })).toThrow()
  expect(existsSync(path)).toBe(false)
  seed(dir)
  const db = new DatabaseSync(path)
  db.exec('PRAGMA user_version = 999')
  db.close()
  const before = hash(path)
  expect(() => readStatus(dir, { nowMs: 2000, staleAfterMs: 500 })).toThrow()
  expect(() => readStatus(dir, { nowMs: -1, staleAfterMs: 500 })).toThrow()
  expect(() => readStatus(dir, { nowMs: 2000, staleAfterMs: 0 })).toThrow()
  expect(hash(path)).toBe(before)
  const malformed = new DatabaseSync(path)
  try { malformed.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}; INSERT INTO supervisor_lease VALUES (1, '', 0, -1, 'unknown')`) } finally { malformed.close() }
  const malformedHash = hash(path)
  expect(() => readStatus(dir, { nowMs: 2000, staleAfterMs: 500 })).toThrow()
  expect(hash(path)).toBe(malformedHash)
})

it('CHK-M2-04-a: reads the real migrated store while a supervisor owns it', () => {
  const dir = directory()
  const db = openStore(join(dir, 'state.sqlite'))
  try {
    db.prepare("INSERT INTO projects VALUES ('p', 'Project', '2026-01-01T00:00:00.000Z')").run()
    appendCommand(db, { id: 'c', projectId: 'p', kind: 'create', payloadJson: '{"private":"hidden"}', createdAt: '2026-01-01T00:00:00.000Z' })
    const handle = acquireSupervisor(db, dir, { nowMs: 1000, staleAfterMs: 1000 })
    try {
      const status = readStatus(dir, { nowMs: 1200, staleAfterMs: 1000 })
      expect(status).toMatchObject({ schemaVersion: CURRENT_SCHEMA_VERSION, recordedCommandCount: 1, lease: { ownerId: handle.ownerId, generation: handle.generation, state: 'active', freshness: 'fresh' } })
      expect(JSON.stringify(status)).not.toContain('hidden')
    } finally { handle.release(1200) }
    expect(readStatus(dir, { nowMs: 1200, staleAfterMs: 1000 }).lease?.state).toBe('released')
  } finally { db.close() }
})

it('CHK-M2-04-a: reports a consistent read snapshot during concurrent changes', () => {
  const dir = directory()
  seed(dir)
  const path = join(dir, 'state.sqlite')
  const writer = new DatabaseSync(path)
  writer.exec('PRAGMA journal_mode = WAL')
  const original = DatabaseSync.prototype.prepare
  let changed = false
  const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
    if (!changed && sql.includes('FROM supervisor_lease')) {
      changed = true
      writer.exec("BEGIN; INSERT INTO commands VALUES ('c3', '{}'); INSERT INTO supervisor_lease VALUES (1, 'later-owner', 1, 1000, 'active'); COMMIT")
    }
    return original.call(this, sql)
  })
  try {
    const status = readStatus(dir, { nowMs: 1200, staleAfterMs: 1000 })
    expect(changed).toBe(true)
    expect(status).toMatchObject({ recordedCommandCount: 2, lease: null })
  } finally { spy.mockRestore(); writer.close() }
  expect(readStatus(dir, { nowMs: 1200, staleAfterMs: 1000 })).toMatchObject({ recordedCommandCount: 3, lease: { ownerId: 'later-owner' } })
})

it('CHK-M2-04-b: rejects a non-singleton or incorrectly keyed lease table', () => {
  const dir = directory()
  seed(dir)
  const db = new DatabaseSync(join(dir, 'state.sqlite'))
  try {
    db.exec("INSERT INTO supervisor_lease VALUES (2, 'owner', 1, 10, 'active')")
    expect(() => readStatus(dir, { nowMs: 20, staleAfterMs: 10 })).toThrow()
    db.exec("INSERT INTO supervisor_lease VALUES (1, 'other', 2, 10, 'active')")
    expect(() => readStatus(dir, { nowMs: 20, staleAfterMs: 10 })).toThrow()
  } finally { db.close() }
})

it('CHK-M2-04-b: rejects missing or blank state directories before opening files', () => {
  expect(() => readStatus('', { nowMs: 20, staleAfterMs: 10 })).toThrow(/stateDir/i)
  expect(() => readStatus('  ', { nowMs: 20, staleAfterMs: 10 })).toThrow(/stateDir/i)
})
