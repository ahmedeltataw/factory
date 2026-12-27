import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createEffectHandlers, enqueue, runDue } from '../supervisor/src/app/outbox.ts'
import { openStore } from '../supervisor/src/app/store.ts'
import { acquireSupervisor } from '../supervisor/src/app/supervisor-lease.ts'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))

async function inspectEvidence(status: string, diff: string | Error, baseSha = 'a'.repeat(40)) {
  const dir = mkdtempSync(join(tmpdir(), 'm9-01-' + randomUUID() + '-'))
  const db = openStore(join(dir, 'state.sqlite'))
  const lease = acquireSupervisor(db, dir, { nowMs: 1, staleAfterMs: 10_000 })
  const git = vi.mocked(execFileSync)
  try {
    const projectId = randomUUID()
    const commandId = randomUUID()
    const taskId = randomUUID()
    const attemptId = randomUUID()
    db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, 'Project', 'now')").run(projectId)
    db.prepare("INSERT INTO commands (id, project_id, kind, payload_json, created_at) VALUES (?, ?, 'task.create', '{}', 'now')")
      .run(commandId, projectId)
    db.prepare("INSERT INTO tasks (id, project_id, created_by_command, title, status, scope_json, created_at, updated_at) VALUES (?, ?, ?, 'Task', 'progress', ?, 'now', 'now')")
      .run(taskId, projectId, commandId, JSON.stringify(['.']))
    db.prepare("INSERT INTO attempts (id, task_id, attempt_no, status, lease_generation) VALUES (?, ?, 1, 'succeeded', ?)")
      .run(attemptId, taskId, lease.generation)
    enqueue(db, lease, {
      kind: 'evidence.commit',
      idempotencyKey: 'evidence.commit:' + attemptId,
      payloadJson: JSON.stringify({ attemptId, worktreePath: dir, baseSha, exitCode: 0 }),
      nowMs: 1,
    })

    git.mockReturnValueOnce(status).mockImplementationOnce(() => {
      if (diff instanceof Error) throw diff
      return diff
    })
    const result = await runDue(db, lease, createEffectHandlers({ db }), 2)
    expect(db.prepare('SELECT 1 FROM evidence').get()).toBeUndefined()
    return {
      result,
      calls: git.mock.calls.length,
      attempt: db.prepare('SELECT status, error_class FROM attempts').get(),
      effect: db.prepare('SELECT status, last_error FROM outbox').get(),
    }
  } finally {
    git.mockReset()
    lease.release(3)
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

describe('CHK-M9-01-b evidence path checks under root scope', () => {
  it.each([
    ['R  src/new.ts\0tests/qa/old.ts\0', 'tests/qa/old.ts'],
    [' R tests/protected/new.ts\0src/old.ts\0', 'tests/protected/new.ts'],
    ['C  src/copied.ts\0LICENSE\0', 'LICENSE'],
    [' C src/copied.ts\0schemas/a b.json\0', 'schemas/a b.json'],
    ['?? src/ok.ts\0 D .factory/removed\0', '.factory/removed'],
  ])('rejects dirty changes involving %s before resolving the base', async (status, path) => {
    const check = await inspectEvidence(status, new Error('unknown revision'), 'missing-base')
    expect(check.calls).toBe(1)
    expect(check.attempt).toEqual({ status: 'failed', error_class: 'scope-violation' })
    expect(check.effect).toEqual({ status: 'done', last_error: 'scope-violation: ' + path })
  })

  it('preserves spaces and newlines in committed names after allowed dirty and committed paths', async () => {
    const path = 'tests/QA/line\nbreak here.ts'
    const check = await inspectEvidence('?? src/new.ts\0', 'src/ok.ts\0' + path + '\0')
    expect(check.calls).toBe(2)
    expect(check.attempt).toEqual({ status: 'failed', error_class: 'scope-violation' })
    expect(check.effect).toEqual({ status: 'done', last_error: 'scope-violation: ' + path })
  })

  it.each(['', ' M src/ok.ts\0'])('retries an unreadable diff without recording evidence (status %s)', async (status) => {
    const check = await inspectEvidence(status, new Error('unreadable diff'))
    expect(check.result).toEqual({ done: 0, failed: 0, retried: 1 })
    expect(check.attempt).toEqual({ status: 'succeeded', error_class: null })
    expect(check.effect).toEqual({ status: 'pending', last_error: 'unreadable diff' })
  })
})
