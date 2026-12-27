import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import fc from 'fast-check'
import { afterEach, expect, it } from 'vitest'
import { openStore } from '../supervisor/src/app/store.ts'

const directories: string[] = []
function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'factory-m9-02-'))
  directories.push(directory)
  return join(directory, randomUUID() + '.sqlite')
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('CHK-M9-02-a: rolls back a trigger name collision and retries the v10 upgrade without losing data', () => {
  const path = databasePath()
  const projectId = randomUUID()
  const fixture = new DatabaseSync(path)
  try {
    fixture.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TRIGGER attempt_targets_immutable BEFORE UPDATE ON projects BEGIN SELECT 1; END;
      PRAGMA user_version = 10`)
    fixture.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(projectId, 'existing', 'before')
  } finally {
    fixture.close()
  }

  expect(() => openStore(path).close()).toThrow(/already exists/)
  const rolledBack = new DatabaseSync(path)
  try {
    expect(rolledBack.prepare('PRAGMA user_version').get()).toEqual({ user_version: 10 })
    expect(rolledBack.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all())
      .toEqual([{ name: 'attempt_targets_immutable' }, { name: 'projects' }])
    rolledBack.exec('DROP TRIGGER attempt_targets_immutable')
  } finally {
    rolledBack.close()
  }

  const upgraded = openStore(path)
  try {
    expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: 11 })
    expect(upgraded.prepare('SELECT * FROM projects').all()).toEqual([{ id: projectId, name: 'existing', created_at: 'before' }])
  } finally {
    upgraded.close()
  }
})

function withProject(check: (db: DatabaseSync, project: string) => void): void {
  const db = openStore(databasePath())
  try {
    db.exec('PRAGMA recursive_triggers = OFF')
    const project = randomUUID()
    db.prepare("INSERT INTO projects VALUES (?, 'project', 'now')").run(project)
    check(db, project)
  } finally {
    db.close()
  }
}

it('CHK-M9-02-b/c: assigns only the next global message sequence, even across projects and failed replacements', () => {
  withProject((db, project) => {
    const other = randomUUID()
    db.prepare("INSERT INTO projects VALUES (?, 'other', 'now')").run(other)
    const insert = db.prepare(`INSERT OR REPLACE INTO muse_messages
      (bus_id, seq, project_id, sender_id, verdict, received_at) VALUES (?, ?, ?, 'unknown', 'comment', 'now')`)
    fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 1000 }), { minLength: 1, maxLength: 8 }), (gaps) => {
      db.exec('SAVEPOINT sequence_sample')
      try {
        const expected: { bus_id: string; seq: number; project_id: string }[] = []
        for (const [index, gap] of gaps.entries()) {
          const seq = index + 1
          const owner = index % 2 === 0 ? project : other
          const bus = randomUUID()
          expect(() => insert.run(bus, seq + gap, owner)).toThrow()
          const first = expected[0]
          if (first) {
            expect(() => insert.run(bus, seq - 1, owner)).toThrow()
            expect(() => insert.run(first.bus_id, seq, owner)).toThrow()
          }
          insert.run(bus, seq, owner)
          expected.push({ bus_id: bus, seq, project_id: owner })
        }
        expect(db.prepare('SELECT bus_id, seq, project_id FROM muse_messages ORDER BY seq').all()).toEqual(expected)
      } finally {
        db.exec('ROLLBACK TO sequence_sample; RELEASE sequence_sample')
      }
    }))
  })
})

it('CHK-M9-02-b: validates verdict fields at an admissible sequence and rejects noncanonical digests', () => {
  withProject((db, project) => {
    const message = db.prepare(`INSERT INTO muse_messages
      (bus_id, seq, project_id, sender_id, card_id, head_sha, verdict, reject_reason, received_at)
      VALUES (?, 1, ?, 'unknown', ?, ?, ?, ?, 'now')`)
    const bus = randomUUID()
    const card = randomUUID()
    const sha = 'a'.repeat(40)
    const submit = (verdict: string, id: string | null, head: string | null, reason: string | null) =>
      message.run(bus, project, id, head, verdict, reason)
    for (const verdict of ['approved', 'changes_requested']) {
      expect(() => submit(verdict, null, sha, null)).toThrow()
      expect(() => submit(verdict, card, null, null)).toThrow()
      expect(() => submit(verdict, card, sha, 'missing-tag')).toThrow()
      expect(() => submit(verdict, card, sha + '\0tail', null)).toThrow()
    }
    expect(() => submit('comment', card, null, null)).toThrow()
    expect(() => submit('comment', null, sha, null)).toThrow()
    expect(() => submit('comment', null, null, 'missing-tag')).toThrow()
    expect(() => submit('invalid', null, null, null)).toThrow()
    expect(() => submit('invalid', null, null, 'other')).toThrow()
    expect(() => submit('invalid', card, sha.toUpperCase(), 'sha-mismatch')).toThrow()
    expect(() => submit('rejected', card, sha, null)).toThrow()
    submit('invalid', card, sha, 'sha-mismatch')
  })
})

it('CHK-M9-02-b/c: separate attempt and active keys survive REPLACE with recursive triggers off', () => {
  withProject((db, project) => {
    const sha = 'f'.repeat(40)
    const card = randomUUID()
    const bus = randomUUID()
    db.prepare(`INSERT INTO muse_messages (bus_id, seq, project_id, sender_id, card_id, head_sha, verdict, received_at)
      VALUES (?, 1, ?, '123', ?, ?, 'approved', 'now')`).run(bus, project, card, sha)
    const run = db.prepare(`INSERT OR REPLACE INTO qa_runs
      (id, project_id, card_id, attempt, head_sha, status, slice_count, findings_count, started_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'now')`)
    const debt = db.prepare(`INSERT OR REPLACE INTO review_debts
      (id, project_id, card_id, attempt, head_sha, risk, reason, status, opened_at)
      VALUES (?, ?, ?, ?, ?, 'low', 'muse-timeout', 'open', 'now')`)
    for (const invalid of [1.5, 'not-an-integer']) {
      expect(() => run.run(randomUUID(), project, card, invalid, sha, 'queued')).toThrow()
      expect(() => debt.run(randomUUID(), project, card, invalid, sha)).toThrow()
    }
    const firstRun = randomUUID()
    const firstDebt = randomUUID()
    run.run(firstRun, project, card, 1, sha, 'queued')
    debt.run(firstDebt, project, card, 1, sha)
    expect(() => run.run(randomUUID(), project, card, 2, sha, 'running')).toThrow()
    expect(() => debt.run(randomUUID(), project, card, 2, sha)).toThrow()
    db.exec("UPDATE qa_runs SET status = 'findings'")
    db.prepare("UPDATE review_debts SET status = 'resolved', resolved_by_bus_id = ?, resolved_at = 'later'").run(bus)
    expect(() => run.run(randomUUID(), project, card, 1, sha, 'failed')).toThrow()
    expect(() => debt.run(randomUUID(), project, card, 1, sha)).toThrow()
    run.run(randomUUID(), project, card, 2, sha, 'running')
    debt.run(randomUUID(), project, card, 2, sha)
    expect(db.prepare('SELECT id, status, findings_json, repro_paths_json FROM qa_runs WHERE attempt = 1').get())
      .toEqual({ id: firstRun, status: 'findings', findings_json: '[]', repro_paths_json: '[]' })
    expect(db.prepare('SELECT id, resolved_by_bus_id FROM review_debts WHERE attempt = 1').get())
      .toEqual({ id: firstDebt, resolved_by_bus_id: bus })
  })
})

it('CHK-M9-02-c: locks the resolving message and timestamp once a review debt is resolved', () => {
  withProject((db, project) => {
    const card = randomUUID()
    const sha = 'a'.repeat(40)
    const original = randomUUID()
    const other = randomUUID()
    const message = db.prepare(`INSERT INTO muse_messages
      (bus_id, seq, project_id, sender_id, card_id, head_sha, verdict, received_at)
      VALUES (?, ?, ?, '123', ?, ?, 'approved', 'now')`)
    message.run(original, 1, project, card, sha)
    message.run(other, 2, project, card, sha)
    db.prepare(`INSERT INTO review_debts
      (id, project_id, card_id, attempt, head_sha, risk, reason, status, opened_at, resolved_by_bus_id, resolved_at)
      VALUES (?, ?, ?, 1, ?, 'low', 'muse-timeout', 'resolved', 'before', ?, 'now')`)
      .run(randomUUID(), project, card, sha, original)

    expect(() => db.prepare('UPDATE review_debts SET resolved_by_bus_id = ?').run(other)).toThrow()
    expect(() => db.exec("UPDATE review_debts SET resolved_at = 'later'")).toThrow()
    expect(db.prepare('SELECT status, resolved_by_bus_id, resolved_at FROM review_debts').get())
      .toEqual({ status: 'resolved', resolved_by_bus_id: original, resolved_at: 'now' })
  })
})

it('CHK-M9-02-c: cursor reset requires truncation below the consumed offset or a null-safe hash change', () => {
  withProject((db) => {
    const path = randomUUID()
    const hash = 'c'.repeat(64)
    db.prepare("INSERT INTO muse_cursor (bus_path, byte_offset, file_size, updated_at) VALUES (?, 10, 20, 'now')").run(path)
    const advance = db.prepare('UPDATE muse_cursor SET byte_offset = ?, file_size = ?, first_line_sha256 = ?')
    expect(() => advance.run(0, 10, null)).toThrow()
    expect(() => advance.run(1, 9, hash)).toThrow()
    advance.run(0, 20, hash)
    advance.run(10, 20, hash)
    expect(() => advance.run(0, 10, hash)).toThrow()
    advance.run(0, 20, null)
    advance.run(10, 20, null)
    advance.run(0, 9, null)
    expect(db.prepare('SELECT byte_offset, file_size, first_line_sha256 FROM muse_cursor').get())
      .toEqual({ byte_offset: 0, file_size: 9, first_line_sha256: null })
  })
})
