import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openStore } from '../supervisor/src/app/store.ts'
import { LeaseLostError, type SupervisorLeaseHandle } from '../supervisor/src/app/supervisor-lease.ts'
import { FakeBrainPort } from '../supervisor/src/brain/fake-brain.ts'
import type { BrainCallRequest, BrainModelSpec, BrainPortInvokeResult } from '../supervisor/src/brain/ports.ts'
import { repairJsonOutput, runBrainCall } from '../supervisor/src/brain/runner.ts'
import { deriveBrainIdempotencyKey, shouldTriggerUnblock, TRIGGER_RULES_VERSION } from '../supervisor/src/brain/triggers.ts'

const timestamp = '2026-12-23T00:00:00.000Z'
const primary: BrainModelSpec = { provider: 'local', model: 'primary', family: 'codex', cliVersion: '1.0.0' }
const retry: BrainModelSpec = { provider: 'local', model: 'retry', family: 'gemini', cliVersion: '2.0.0' }
const hash = (text: string) => createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('hex')
const output = (extra: Record<string, unknown> = {}) => ({
  schema_version: 1, call_id: 'model-call', status: 'ok',
  provenance: [{ source: 'test', ref: 'evidence-1', claim: 'observed' }], confidence: 0.9,
  policy_check: { allowed: true, vetoes: [] }, answer: 'Use the recorded evidence.',
  actions: [], evidence_needed: [], escalation: null, ...extra,
})
const valid = (extra: Record<string, unknown> = {}): BrainPortInvokeResult => ({ ok: true, rawOutput: JSON.stringify(output(extra)) })
const unavailable: BrainPortInvokeResult = { ok: false, errorDetail: 'offline' }
const invalid: BrainPortInvokeResult = { ok: true, rawOutput: 'not-json' }

function request(key = randomUUID()): BrainCallRequest<'answer'> {
  return {
    callId: 'call-' + key, projectId: 'project', idempotencyKey: key, callType: 'answer',
    triggerKind: 'builder-question', memoryQueryIds: ['memory-1'], primaryModel: primary, retryModel: retry,
    now: () => timestamp,
    prompt: {
      systemPrefix: 'system', userBundle: 'task', coreHash: hash('core'), stackHash: null, projectHash: null,
      prefixHash: hash('system'), inputHash: hash('system\n---\ntask'),
      cardVersions: { core: '1.0.0', stack: null, project: null },
    },
  }
}

let directory: string
let db: DatabaseSync
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-m8-05-'))
  db = openStore(join(directory, 'state.sqlite'))
  db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run('project', 'project', timestamp)
})
afterEach(() => {
  db.close()
  if (!directory.startsWith(join(tmpdir(), 'factory-m8-05-'))) throw new Error('unexpected cleanup path')
  rmSync(directory, { recursive: true, force: true })
})

function seedPending(input: BrainCallRequest): void {
  db.prepare([
    'INSERT INTO brain_calls (call_id, project_id, idempotency_key, call_type, trigger_kind, trigger_version, status,',
    'input_hash, prefix_hash, card_versions_json, memory_query_ids_json, started_at)',
    "VALUES (?, ?, ?, ?, ?, 1, 'pending', ?, ?, ?, ?, ?)",
  ].join(' ')).run(input.callId!, input.projectId, input.idempotencyKey, input.callType, input.triggerKind,
    input.prompt.inputHash, input.prompt.prefixHash, JSON.stringify(input.prompt.cardVersions),
    JSON.stringify(input.memoryQueryIds), timestamp)
}

interface SeedAttempt {
  stage: 'primary' | 'repair' | 'cross_family_retry'
  outcome: 'invalid_output' | 'provider_error' | 'valid' | 'vetoed'
  raw?: string
  errorDetail?: string
  modelFamily?: string
}
function seedAttempts(input: BrainCallRequest, attempts: readonly SeedAttempt[]): void {
  attempts.forEach((attempt, index) => {
    const model = attempt.stage === 'cross_family_retry' ? retry : primary
    const raw = attempt.raw ?? null
    db.prepare([
      'INSERT INTO brain_call_attempts (id, call_id, attempt_no, stage, provider, model, model_family, cli_version,',
      'outcome, raw_output, output_hash, error_detail, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ].join(' ')).run(randomUUID(), input.callId!, index + 1, attempt.stage, model.provider, model.model,
      attempt.modelFamily ?? model.family, model.cliVersion, attempt.outcome, raw, raw === null ? null : hash(raw), attempt.errorDetail ?? null, timestamp, timestamp)
  })
}

const handle = { ownerId: 'owner', generation: 1 } as SupervisorLeaseHandle
function seedLease(): void {
  db.prepare("INSERT INTO supervisor_lease VALUES (1, 'owner', 1, 0, 'active')").run()
}

describe('M8-05 stateless Brain runner', () => {

  it.each([null, undefined, 7, 'result', [], {}, { ok: true, rawOutput: null },
    { ok: true, rawOutput: 1 }, { ok: true }, { ok: false, errorDetail: null },
    { ok: false, errorDetail: 1 }, { ok: false }, { ok: 'true', rawOutput: '{}' },
  ])('CHK-M8-05-c records malformed provider result %j as a bounded provider error', async (malformed) => {
    const port = { invoke: () => malformed as unknown as BrainPortInvokeResult }
    const result = await runBrainCall(db, null, port, { ...request(), retryModel: null })
    expect(result).toMatchObject({ status: 'escalated', escalationReason: 'brain-unavailable' })
    expect(result.attempts).toHaveLength(1)
    expect(result.attempts[0]).toMatchObject({ outcome: 'provider_error', rawOutput: null, outputHash: null })
    expect(result.attempts[0]!.errorDetail!.trim().length).toBeGreaterThan(0)
    expect(result.attempts[0]!.errorDetail!.length).toBeLessThanOrEqual(2000)
  })

  it.each(['', '   ', { toString() { throw new Error('cannot stringify') } }])('CHK-M8-05-c bounds even unprintable or empty thrown values %j', async (thrown) => {
    const result = await runBrainCall(db, null, { invoke() { throw thrown } }, { ...request(), retryModel: null })
    expect(result).toMatchObject({ status: 'escalated', escalationReason: 'brain-unavailable' })
    expect(result.attempts[0]).toMatchObject({ outcome: 'provider_error', rawOutput: null })
    expect(result.attempts[0]!.errorDetail!.trim().length).toBeGreaterThan(0)
    expect(result.attempts[0]!.errorDetail!.length).toBeLessThanOrEqual(2000)
  })

  it.each(['', '   ', 'x'.repeat(5000)])('CHK-M8-05-c normalizes bounded nonempty provider error details of length %i', async (errorDetail) => {
    const result = await runBrainCall(db, null, new FakeBrainPort([{ ok: false, errorDetail }]), { ...request(), retryModel: null })
    expect(result.attempts[0]?.outcome).toBe('provider_error')
    expect(result.attempts[0]!.errorDetail!.trim().length).toBeGreaterThan(0)
    expect(result.attempts[0]!.errorDetail!.length).toBeLessThanOrEqual(2000)
  })


  it('CHK-M8-05-d rejects a stale handle on a pending row before any provider call', async () => {
    seedLease()
    const input = request()
    seedPending(input)
    const port = new FakeBrainPort([valid()])
    await expect(runBrainCall(db, { ownerId: handle.ownerId, generation: 2 } as SupervisorLeaseHandle, port, input)).rejects.toBeInstanceOf(LeaseLostError)
    expect(port.invocations).toHaveLength(0)
    expect(db.prepare('SELECT status FROM brain_calls').get()?.status).toBe('pending')
    expect(db.prepare('SELECT count(*) AS count FROM brain_call_attempts').get()?.count).toBe(0)
    expect(db.isTransaction).toBe(false)
  })

  it('CHK-M8-05-d fences the retry when the lease is lost after repair', async () => {
    seedLease()
    db.exec("CREATE TRIGGER lose_after_repair AFTER INSERT ON brain_call_attempts WHEN NEW.stage = 'repair' BEGIN UPDATE supervisor_lease SET generation = 2; END")
    const port = new FakeBrainPort([invalid, valid()])
    await expect(runBrainCall(db, handle, port, request())).rejects.toBeInstanceOf(LeaseLostError)
    expect(port.invocations).toHaveLength(1)
    expect(db.prepare('SELECT stage FROM brain_call_attempts ORDER BY attempt_no').all().map((row) => row.stage)).toEqual(['primary', 'repair'])
    expect(db.prepare('SELECT status FROM brain_calls').get()?.status).toBe('pending')
    expect(db.isTransaction).toBe(false)
  })

  it('CHK-M8-05-d leaves the row pending when the lease is lost before finalize', async () => {
    seedLease()
    db.exec("CREATE TRIGGER lose_before_finalize AFTER INSERT ON brain_call_attempts WHEN NEW.outcome = 'valid' BEGIN UPDATE supervisor_lease SET generation = 2; END")
    const port = new FakeBrainPort([valid()])
    const input = request()
    await expect(runBrainCall(db, handle, port, input)).rejects.toBeInstanceOf(LeaseLostError)
    expect(port.invocations).toHaveLength(1)
    expect(db.prepare('SELECT status, final_output_json, ended_at FROM brain_calls').get()).toMatchObject({
      status: 'pending', final_output_json: null, ended_at: null,
    })
    expect(db.prepare('SELECT outcome FROM brain_call_attempts').get()?.outcome).toBe('valid')
    expect(db.isTransaction).toBe(false)
  })

  it('CHK-M8-05-d discards a slow attempt 2 after a competing caller finalizes', async () => {
    const input = request()
    seedPending(input)
    seedAttempts(input, [{ stage: 'primary', outcome: 'provider_error' }])
    let resolve!: (value: BrainPortInvokeResult) => void
    const port = new FakeBrainPort([() => new Promise((done) => { resolve = done })])
    const slow = runBrainCall(db, null, port, input)
    expect(port.invocations).toHaveLength(1)
    const winner = await runBrainCall(db, null, new FakeBrainPort([valid({ answer: 'winner' })]), input)
    expect(winner.attempts).toHaveLength(2)
    const attemptsBefore = db.prepare('SELECT * FROM brain_call_attempts ORDER BY attempt_no').all()
    const callsBefore = db.prepare('SELECT * FROM brain_calls').all()
    resolve(valid({ answer: 'loser' }))
    expect(await slow).toEqual(winner)
    expect(db.prepare('SELECT * FROM brain_call_attempts ORDER BY attempt_no').all()).toEqual(attemptsBefore)
    expect(db.prepare('SELECT * FROM brain_calls').all()).toEqual(callsBefore)
  })

  it('CHK-M8-05-e retains the stored callId when resuming with a different requested ID', async () => {
    const input = request()
    seedPending(input)
    seedAttempts(input, [{ stage: 'primary', outcome: 'provider_error' }])
    const result = await runBrainCall(db, null, new FakeBrainPort([valid()]), { ...input, callId: 'different-call' })
    expect(result.callId).toBe(input.callId)
    expect(result.attempts.every((attempt) => attempt.callId === input.callId)).toBe(true)
    expect(db.prepare('SELECT count(*) AS count FROM brain_calls').get()?.count).toBe(1)
    expect(result.attempts[1]).toMatchObject({
      stage: 'cross_family_retry', provider: retry.provider, model: retry.model, modelFamily: retry.family, cliVersion: retry.cliVersion,
    })
  })


  it.each(['primary', 'repair'] as const)('CHK-M8-05-b rejects retry matching stored %s family despite swapped request families', async (stage) => {
    const input = request()
    seedPending(input)
    seedAttempts(input, stage === 'primary'
      ? [{ stage: 'primary', outcome: 'invalid_output', raw: 'bad' }]
      : [{ stage: 'primary', outcome: 'invalid_output', raw: 'bad', modelFamily: 'other' }, { stage: 'repair', outcome: 'invalid_output' }])
    const before = db.prepare('SELECT * FROM brain_call_attempts ORDER BY attempt_no').all()
    const callBefore = db.prepare('SELECT * FROM brain_calls').all()
    const port = new FakeBrainPort([valid()])
    await expect(runBrainCall(db, null, port, {
      ...input, primaryModel: retry, retryModel: { ...primary, family: ' CODEX ' },
    })).rejects.toThrow('same-family-retry-forbidden')
    expect(port.invocations).toHaveLength(0)
    expect(db.prepare('SELECT * FROM brain_call_attempts ORDER BY attempt_no').all()).toEqual(before)
    expect(db.prepare('SELECT * FROM brain_calls').all()).toEqual(callBefore)
  })

  it.each(['primaryModel', 'retryModel'] as const)('CHK-M8-05-b rejects blank %s family before writes', async (field) => {
    const input = request()
    const port = new FakeBrainPort([valid()])
    await expect(runBrainCall(db, null, port, { ...input, [field]: { ...primary, family: '  ' } })).rejects.toThrow('same-family-retry-forbidden')
    expect(port.invocations).toHaveLength(0)
    expect(db.prepare('SELECT count(*) AS count FROM brain_calls').get()?.count).toBe(0)
  })

  it('CHK-M8-05-a replays terminal calls even with invalid current retry families', async () => {
    const input = request()
    const port = new FakeBrainPort([valid()])
    const initial = await runBrainCall(db, null, port, input)
    const replay = await runBrainCall(db, null, port, {
      ...input, primaryModel: { ...primary, family: '' }, retryModel: { ...retry, family: '' },
    })
    expect(replay).toEqual({ ...initial, replayed: true })
    expect(port.invocations).toHaveLength(1)
  })


  it('CHK-M8-05-c retains persisted vetoes after a crash and a laxer resume context', async () => {
    const input = { ...request(), vetoContext: { forbiddenPaths: ['src/private.ts'] } }
    const port = new FakeBrainPort([valid({ actions: [{ kind: 'request_edit', detail: 'edit', target_paths: ['src/private.ts'] }] })])
    db.exec("CREATE TRIGGER simulated_crash BEFORE UPDATE ON brain_calls BEGIN SELECT RAISE(ABORT, 'simulated-crash'); END")
    await expect(runBrainCall(db, null, port, input)).rejects.toThrow('simulated-crash')
    expect(db.prepare('SELECT status FROM brain_calls').get()?.status).toBe('pending')
    expect(db.prepare('SELECT outcome, error_detail FROM brain_call_attempts').get()).toMatchObject({
      outcome: 'vetoed', error_detail: JSON.stringify(['forbidden-path']),
    })
    db.exec('DROP TRIGGER simulated_crash')
    const result = await runBrainCall(db, null, port, { ...input, vetoContext: {} })
    expect(result).toMatchObject({ status: 'vetoed', vetoes: ['forbidden-path'] })
    expect(result.finalOutput?.policy_check).toEqual({ allowed: false, vetoes: ['forbidden-path'] })
    expect(port.invocations).toHaveLength(1)
  })

  it('CHK-M8-05-c unions re-evaluated and stored vetoes sorted without duplicates', async () => {
    const input = request()
    seedPending(input)
    seedAttempts(input, [{ stage: 'primary', outcome: 'vetoed',
      raw: JSON.stringify(output({ provenance: [], actions: [{ kind: 'waive_criterion', detail: 'skip' }] })),
      errorDetail: JSON.stringify(['waive-acceptance-criteria', 'forbidden-path', 'forbidden-path']),
    }])
    const port = new FakeBrainPort()
    const result = await runBrainCall(db, null, port, input)
    const vetoes = ['forbidden-path', 'missing-evidence', 'waive-acceptance-criteria']
    expect(result).toMatchObject({ status: 'vetoed', vetoes })
    expect(result.finalOutput?.policy_check).toEqual({ allowed: false, vetoes })
    expect(port.invocations).toHaveLength(0)
  })

  it.each([undefined, 'not-json', '{}', '[]'])('CHK-M8-05-c re-evaluates vetoes with unreadable or absent stored codes %j', async (errorDetail) => {
    const input = request()
    seedPending(input)
    seedAttempts(input, [{ stage: 'primary', outcome: 'vetoed', errorDetail,
      raw: JSON.stringify(output({ actions: [{ kind: 'waive_criterion', detail: 'skip' }] })),
    }])
    const result = await runBrainCall(db, null, new FakeBrainPort(), input)
    expect(result).toMatchObject({ status: 'vetoed', vetoes: ['waive-acceptance-criteria'] })
  })

  it.each([
    [JSON.stringify(output()), undefined], [JSON.stringify(output()), 'not-json'],
    ['not-json', JSON.stringify(['forbidden-path'])],
  ])('CHK-M8-05-c fails closed when a stored veto cannot be recovered %j %j', async (raw, errorDetail) => {
    const input = request()
    seedPending(input)
    seedAttempts(input, [{ stage: 'primary', outcome: 'vetoed', raw, errorDetail }])
    const port = new FakeBrainPort([valid()])
    const result = await runBrainCall(db, null, port, input)
    expect(result).toMatchObject({ status: 'escalated', escalationReason: 'brain-recovery-exhausted', finalOutput: null, finalOutputHash: null })
    expect(port.invocations).toHaveLength(0)
  })

  it('CHK-M8-05-a persists complete metadata and replays without invoking the provider', async () => {
    const input = request()
    const raw = JSON.stringify(output(), null, 2).replaceAll('\n', '\r\n')
    const port = new FakeBrainPort([(_model, prompt) => {
      expect(db.isTransaction).toBe(false)
      expect(prompt).toBe(input.prompt)
      return { ok: true, rawOutput: raw }
    }])
    const result = await runBrainCall(db, null, port, input)
    expect(result).toMatchObject({
      callId: input.callId, status: 'ok', replayed: false, inputHash: input.prompt.inputHash,
      prefixHash: input.prompt.prefixHash, cardVersions: input.prompt.cardVersions,
      memoryQueryIds: ['memory-1'], triggerVersion: 1, taskId: null, vetoes: [],
      startedAt: timestamp, endedAt: timestamp, escalationReason: null,
    })
    expect(result.attempts).toHaveLength(1)
    expect(result.attempts[0]).toMatchObject({
      provider: primary.provider, model: primary.model, modelFamily: primary.family, cliVersion: primary.cliVersion,
      outcome: 'valid', rawOutput: raw, outputHash: hash(raw), stage: 'primary', attemptNo: 1,
    })
    expect(result.finalOutputHash).toBe(hash(JSON.stringify(result.finalOutput)))
    expect(result.finalOutput?.call_id).toBe('model-call')
    db.close()
    db = openStore(join(directory, 'state.sqlite'))
    const replay = await runBrainCall(db, null, port, input)
    expect(replay).toEqual({ ...result, replayed: true })
    expect(port.invocations).toHaveLength(1)
  })

  it('CHK-M8-05-a rejects input and call-type conflicts on a replay key', async () => {
    const input = request()
    const port = new FakeBrainPort([valid()])
    await runBrainCall(db, null, port, input)
    await expect(runBrainCall(db, null, port, {
      ...input, prompt: { ...input.prompt, inputHash: hash('different') },
    })).rejects.toThrow('idempotency-key-conflict')
    await expect(runBrainCall(db, null, port, { ...input, callType: 'unblock' })).rejects.toThrow('idempotency-key-conflict')
    expect(port.invocations).toHaveLength(1)
  })

  it.each(['fenced', 'trailing', 'prose'])('CHK-M8-05-b repairs %s primary output without a second invocation', async (kind) => {
    const json = JSON.stringify(output())
    const raw = kind === 'fenced' ? '```json\n' + json + '\n```'
      : kind === 'trailing' ? json.slice(0, -1) + ',}' : 'Result:\n' + json
    const port = new FakeBrainPort([{ ok: true, rawOutput: raw }])
    const result = await runBrainCall(db, null, port, request())
    expect(result.status).toBe('ok')
    expect(result.attempts.map((attempt) => [attempt.stage, attempt.outcome])).toEqual([
      ['primary', 'invalid_output'], ['repair', 'valid'],
    ])
    expect(result.attempts[0]).toMatchObject({ outcome: 'invalid_output', rawOutput: raw, outputHash: hash(raw) })
    expect(port.invocations).toHaveLength(1)
  })

  it('CHK-M8-05-b retries cross-family once and never repairs the retry', async () => {
    const successPort = new FakeBrainPort([invalid, valid()])
    const success = await runBrainCall(db, null, successPort, request())
    expect(success.status).toBe('ok')
    expect(success.attempts.map((attempt) => attempt.stage)).toEqual(['primary', 'repair', 'cross_family_retry'])
    expect(successPort.invocations.map((invocation) => invocation.model)).toEqual([primary, retry])
    const port = new FakeBrainPort([invalid, { ok: true, rawOutput: '```json\n' + JSON.stringify(output()) + '\n```' }])
    const result = await runBrainCall(db, null, port, request())
    expect(result).toMatchObject({ status: 'escalated', escalationReason: 'brain-recovery-exhausted', finalOutput: null, finalOutputHash: null })
    expect(result.attempts).toHaveLength(3)
    expect(port.invocations).toHaveLength(2)
  })

  it('CHK-M8-05-b refuses normalized same-family retries before any writes', async () => {
    const input = { ...request(), retryModel: { ...retry, family: ' CODEX ' } }
    const port = new FakeBrainPort([valid()])
    await expect(runBrainCall(db, null, port, input)).rejects.toThrow('same-family-retry-forbidden')
    expect(port.invocations).toHaveLength(0)
    expect(db.prepare('SELECT count(*) AS count FROM brain_calls').get()?.count).toBe(0)
  })

  it('CHK-M8-05-b exhausts invalid primary output without a retry model', async () => {
    const port = new FakeBrainPort([{ ok: true, rawOutput: '{}' }])
    const result = await runBrainCall(db, null, port, { ...request(), retryModel: null })
    expect(result).toMatchObject({ status: 'escalated', escalationReason: 'brain-recovery-exhausted', finalOutput: null })
    expect(result.attempts.map((attempt) => attempt.outcome)).toEqual(['invalid_output', 'invalid_output'])
    expect(port.invocations).toHaveLength(1)
  })

  it.each(['ok', 'insufficient_evidence', 'escalate'] as const)('CHK-M8-05-c finalizes model status %s with enforced policy', async (status) => {
    const port = new FakeBrainPort([valid({ status, policy_check: { allowed: false, vetoes: ['invented'] } })])
    const result = await runBrainCall(db, null, port, request())
    expect(result.status).toBe(status === 'escalate' ? 'escalated' : status)
    expect(result.escalationReason).toBe(status === 'escalate' ? 'model-escalated' : null)
    expect(result.finalOutput?.policy_check).toEqual({ allowed: true, vetoes: [] })
    expect(result.finalOutputHash).toBe(hash(JSON.stringify(result.finalOutput)))
  })

  it('CHK-M8-05-c persists exact deterministic vetoes even when the model claims allowed', async () => {
    const port = new FakeBrainPort([valid({ actions: [{ kind: 'waive_criterion', detail: 'skip it' }] })])
    const result = await runBrainCall(db, null, port, request())
    expect(result).toMatchObject({ status: 'vetoed', escalationReason: null, vetoes: ['waive-acceptance-criteria'] })
    expect(result.finalOutput?.policy_check).toEqual({ allowed: false, vetoes: ['waive-acceptance-criteria'] })
    expect(result.attempts[0]).toMatchObject({ outcome: 'vetoed', outputHash: hash(JSON.stringify(output({ actions: [{ kind: 'waive_criterion', detail: 'skip it' }] }))) })
    expect(result.finalOutputHash).toBe(hash(JSON.stringify(result.finalOutput)))
  })

  it.each([false, true])('CHK-M8-05-c degrades on provider outage with retry=%s', async (hasRetry) => {
    const port = new FakeBrainPort([unavailable, unavailable])
    const result = await runBrainCall(db, null, port, { ...request(), retryModel: hasRetry ? retry : null })
    expect(result).toMatchObject({ status: 'escalated', escalationReason: 'brain-unavailable', finalOutput: null, finalOutputHash: null })
    expect(result.attempts).toHaveLength(hasRetry ? 2 : 1)
    expect(result.attempts.every((attempt) => attempt.outcome === 'provider_error' && attempt.errorDetail === 'offline')).toBe(true)
  })

  it('CHK-M8-05-c handles throws and rejected promises with bounded errors', async () => {
    const port = new FakeBrainPort([
      () => { throw new Error('x'.repeat(5000)) },
      async () => { throw 'rejected' },
    ])
    const result = await runBrainCall(db, null, port, request())
    expect(result.escalationReason).toBe('brain-unavailable')
    expect(result.attempts[0]?.errorDetail).toHaveLength(2000)
    expect(result.attempts[1]?.errorDetail).toBe('rejected')
    const syncResult = await runBrainCall(db, null, { invoke() { throw new Error('sync') } }, { ...request(), retryModel: null })
    expect(syncResult.attempts[0]).toMatchObject({ outcome: 'provider_error', errorDetail: 'sync', rawOutput: null, outputHash: null })
  })

  it('CHK-M8-05-d rejects stale leases before inserting a call', async () => {
    seedLease()
    const port = new FakeBrainPort([valid()])
    await expect(runBrainCall(db, { ownerId: handle.ownerId, generation: 2 } as SupervisorLeaseHandle, port, request())).rejects.toBeInstanceOf(LeaseLostError)
    expect(port.invocations).toHaveLength(0)
    expect(db.prepare('SELECT count(*) AS count FROM brain_calls').get()?.count).toBe(0)
  })

  it('CHK-M8-05-d does not hold a transaction across invoke and fences attempts after lease loss', async () => {
    seedLease()
    const input = request()
    const port = new FakeBrainPort([() => {
      expect(db.isTransaction).toBe(false)
      db.prepare('UPDATE supervisor_lease SET generation = 2').run()
      return valid()
    }])
    await expect(runBrainCall(db, handle, port, input)).rejects.toBeInstanceOf(LeaseLostError)
    expect(db.prepare('SELECT status FROM brain_calls').get()?.status).toBe('pending')
    expect(db.prepare('SELECT count(*) AS count FROM brain_call_attempts').get()?.count).toBe(0)
    expect(db.isTransaction).toBe(false)
  })

  it('CHK-M8-05-d propagates a lease error thrown by the port', async () => {
    const port = new FakeBrainPort([() => { throw new LeaseLostError() }])
    await expect(runBrainCall(db, null, port, request())).rejects.toBeInstanceOf(LeaseLostError)
    expect(db.prepare('SELECT count(*) AS count FROM brain_call_attempts').get()?.count).toBe(0)
  })

  it('CHK-M8-05-d leaves caller SAVEPOINT ownership untouched when the handle is null', async () => {
    db.exec('SAVEPOINT caller')
    const result = await runBrainCall(db, null, new FakeBrainPort([valid()]), request())
    expect(result.status).toBe('ok')
    expect(db.isTransaction).toBe(true)
    db.exec('ROLLBACK TO caller; RELEASE caller')
    expect(db.prepare('SELECT count(*) AS count FROM brain_calls').get()?.count).toBe(0)
  })

  it('CHK-M8-05-d coalesces overlapping invocations without duplicate attempts', async () => {
    const input = request()
    let resolve!: (value: BrainPortInvokeResult) => void
    const slow = new FakeBrainPort([() => new Promise((done) => { resolve = done })])
    const first = runBrainCall(db, null, slow, input)
    const second = await runBrainCall(db, null, new FakeBrainPort([valid({ answer: 'winner' })]), input)
    resolve(valid({ answer: 'loser' }))
    const result = await first
    expect(result).toEqual(second)
    expect(result.finalOutput?.answer).toBe('winner')
    expect(db.prepare('SELECT count(*) AS count FROM brain_calls').get()?.count).toBe(1)
    expect(result.attempts).toHaveLength(1)
  })

  it('CHK-M8-05-e replays an attempt saved before a failed finalization, without another provider call', async () => {
    seedLease()
    db.exec("CREATE TRIGGER simulated_crash BEFORE UPDATE ON brain_calls BEGIN SELECT RAISE(ABORT, 'simulated-crash'); END")
    const input = request()
    const port = new FakeBrainPort([valid()])
    await expect(runBrainCall(db, handle, port, input)).rejects.toThrow('simulated-crash')
    expect(db.prepare('SELECT status FROM brain_calls').get()?.status).toBe('pending')
    expect(db.prepare('SELECT count(*) AS count FROM brain_call_attempts').get()?.count).toBe(1)
    db.exec('DROP TRIGGER simulated_crash')
    const result = await runBrainCall(db, handle, port, input)
    expect(result).toMatchObject({ status: 'ok', replayed: false })
    expect(port.invocations).toHaveLength(1)
  })

  const badPrimary: SeedAttempt = { stage: 'primary', outcome: 'invalid_output', raw: 'bad' }
  const badRepair: SeedAttempt = { stage: 'repair', outcome: 'invalid_output' }
  const outage: SeedAttempt = { stage: 'primary', outcome: 'provider_error' }
  const recoveryCases: [string, SeedAttempt[], BrainPortInvokeResult[], string, string | null, number, number][] = [
    ['zero', [], [valid()], 'ok', null, 1, 1],
    ['one invalid', [badPrimary], [valid()], 'ok', null, 1, 3],
    ['one repairable', [{ ...badPrimary, raw: String.fromCharCode(96).repeat(3) + 'json\n' + JSON.stringify(output()) + '\n' + String.fromCharCode(96).repeat(3) }], [], 'ok', null, 0, 2],
    ['one outage', [outage], [valid()], 'ok', null, 1, 2],
    ['two repair failures', [badPrimary, badRepair], [valid()], 'ok', null, 1, 3],
    ['two with failed retry', [outage, { stage: 'cross_family_retry', outcome: 'invalid_output', raw: 'bad' }], [], 'escalated', 'brain-recovery-exhausted', 0, 2],
    ['two with unavailable retry', [outage, { stage: 'cross_family_retry', outcome: 'provider_error' }], [], 'escalated', 'brain-unavailable', 0, 2],
    ['three invalid', [badPrimary, badRepair, { stage: 'cross_family_retry', outcome: 'invalid_output', raw: 'bad' }], [], 'escalated', 'brain-recovery-exhausted', 0, 3],
    ['three unavailable', [badPrimary, badRepair, { stage: 'cross_family_retry', outcome: 'provider_error' }], [], 'escalated', 'brain-unavailable', 0, 3],
    ['valid primary', [{ stage: 'primary', outcome: 'valid', raw: JSON.stringify(output()) }], [], 'ok', null, 0, 1],
    ['valid repair', [badPrimary, { stage: 'repair', outcome: 'valid', raw: JSON.stringify(output()) }], [], 'ok', null, 0, 2],
    ['valid retry', [outage, { stage: 'cross_family_retry', outcome: 'valid', raw: JSON.stringify(output()) }], [], 'ok', null, 0, 2],
    ['valid raw marked invalid', [{ ...badPrimary, raw: JSON.stringify(output()) }], [], 'ok', null, 0, 1],
    ['vetoed', [{ stage: 'primary', outcome: 'vetoed', raw: JSON.stringify(output({ actions: [{ kind: 'waive_criterion', detail: 'skip' }] })) }], [], 'vetoed', null, 0, 1],
  ]
  it.each(recoveryCases)('CHK-M8-05-e recovers pending call with %s', async (_label, attempts, steps, status, reason, calls, count) => {
    const input = request()
    seedPending(input)
    seedAttempts(input, attempts)
    const port = new FakeBrainPort(steps)
    const result = await runBrainCall(db, null, port, input)
    expect(result).toMatchObject({ callId: input.callId, status, escalationReason: reason, replayed: false })
    expect(result.attempts).toHaveLength(count)
    expect(port.invocations).toHaveLength(calls)
    expect(db.prepare('SELECT count(*) AS count FROM brain_calls').get()?.count).toBe(1)
    expect((await runBrainCall(db, null, port, input)).replayed).toBe(true)
    expect(port.invocations).toHaveLength(calls)
  })

  it.each([false, true])('CHK-M8-05-e finalizes existing failures without a retry model after repair=%s', async (repaired) => {
    const input = { ...request(), retryModel: undefined }
    seedPending(input)
    seedAttempts(input, repaired ? [badPrimary, badRepair] : [outage])
    const port = new FakeBrainPort()
    const result = await runBrainCall(db, null, port, input)
    expect(result.escalationReason).toBe(repaired ? 'brain-recovery-exhausted' : 'brain-unavailable')
    expect(port.invocations).toHaveLength(0)
  })

  it('CHK-M8-05-d property: random failure sequences remain bounded and idempotent', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom('valid', 'invalid', 'offline', 'repairable', 'veto', 'throw'), { maxLength: 6 }),
      fc.boolean(), fc.integer({ min: 1, max: 4 }),
      async (events, hasRetry, repetitions) => {
        const input = { ...request(), retryModel: hasRetry ? retry : null }
        const port = new FakeBrainPort(events.map((event) => {
          if (event === 'throw') return () => { throw new Error('property-outage') }
          if (event === 'offline') return unavailable
          if (event === 'invalid') return invalid
          if (event === 'repairable') return { ok: true as const, rawOutput: JSON.stringify(output()).slice(0, -1) + ',}' }
          return valid(event === 'veto' ? { actions: [{ kind: 'waive_criterion', detail: 'skip' }] } : {})
        }))
        const initial = await runBrainCall(db, null, port, input)
        const invocationCount = port.invocations.length
        expect(initial.attempts.length).toBeGreaterThanOrEqual(1)
        expect(initial.attempts.length).toBeLessThanOrEqual(3)
        expect(invocationCount).toBeLessThanOrEqual(2)
        for (let repetition = 0; repetition < repetitions; repetition++) {
          expect(await runBrainCall(db, null, port, input)).toEqual({ ...initial, replayed: true })
        }
        expect(port.invocations).toHaveLength(invocationCount)
        expect(db.prepare('SELECT count(*) AS count FROM brain_calls WHERE idempotency_key = ?').get(input.idempotencyKey)?.count).toBe(1)
        expect(db.prepare('SELECT count(*) AS count FROM brain_call_attempts WHERE call_id = ?').get(initial.callId)?.count).toBe(initial.attempts.length)
        for (const attempt of initial.attempts) {
          if (attempt.outcome === 'valid' || attempt.outcome === 'vetoed') {
            expect(attempt.rawOutput).not.toBeNull()
            expect(attempt.outputHash).toBe(hash(attempt.rawOutput!))
          }
        }
        if (initial.status !== 'escalated') {
          expect(initial.finalOutput).not.toBeNull()
          expect(initial.finalOutputHash).toBe(hash(JSON.stringify(initial.finalOutput)))
        }
      },
    ), { numRuns: 100 })
  }, 30_000)
})

describe('M8-05 deterministic repair and triggers', () => {
  it.each([
    '5" layout: {"a": 1} or 7" layout: {"b": 2}',
    '[{"a": 1}]', '[{"a": 1,}]', 'prefix [{"a": 1}]', JSON.stringify('{"a": 1}'),
    '5', 'true', 'null', '[]', '"text"',
  ])('CHK-M8-05-b rejects non-object JSON and ambiguous top-level text %j', (raw) => {
    expect(repairJsonOutput(raw)).toBeNull()
  })

  it('CHK-M8-05-b ignores prose quotes while preserving the entire real object', () => {
    const raw = 'Note: "\n{"a": 1, "msg": "example {}"}\n"'
    expect(repairJsonOutput(raw)).toBe('{"a": 1, "msg": "example {}"}')
  })

  it.each([
    ['repair', [{ ok: true, rawOutput: 'bad' }]],
    ['primary outage', [unavailable]],
  ] as [string, BrainPortInvokeResult[]][])('CHK-M8-05-b refuses the retry when a concurrent caller stored its family first (%s)', async (_label, rivalSteps) => {
    const input = request()
    let calls = 0
    // The rival uses the swapped families and dies before its own retry, while this caller still awaits its primary.
    const port = { async invoke() {
      calls++
      let step = 0
      await expect(runBrainCall(db, null, { invoke() {
        const result = rivalSteps[step++]
        if (result === undefined) throw new LeaseLostError('rival stopped')
        return result
      } }, { ...input, primaryModel: { ...retry, family: ' GEMINI ' }, retryModel: primary })).rejects.toBeInstanceOf(LeaseLostError)
      return invalid
    } }
    await expect(runBrainCall(db, null, port, input)).rejects.toThrow('same-family-retry-forbidden')
    expect(calls).toBe(1)
    expect(db.prepare('SELECT status FROM brain_calls').get()?.status).toBe('pending')
    expect(db.prepare('SELECT DISTINCT model_family AS family FROM brain_call_attempts').all()).toEqual([{ family: ' GEMINI ' }])
  })

  it('CHK-M8-05-a uses the real clock and an empty memory list when the caller gives neither', async () => {
    const { now: _now, memoryQueryIds: _ids, ...input } = request()
    const before = new Date().toISOString()
    const result = await runBrainCall(db, null, new FakeBrainPort([valid()]), input)
    const after = new Date().toISOString()
    expect(result.memoryQueryIds).toEqual([])
    for (const stamp of [result.startedAt, result.endedAt, result.attempts[0]!.startedAt, result.attempts[0]!.endedAt]) {
      expect(stamp >= before && stamp <= after, stamp).toBe(true)
    }
  })

  it.each([null, 7, {}, { ok: 'true', rawOutput: '{}' }, { ok: false }, { ok: false, errorDetail: 1 }, { ok: 1, errorDetail: 'x' }])(
    'CHK-M8-05-c names a malformed provider result %j', async (malformed) => {
      const port = { invoke: () => malformed as unknown as BrainPortInvokeResult }
      const result = await runBrainCall(db, null, port, { ...request(), retryModel: null })
      expect(result.attempts[0]!.errorDetail).toBe('invalid-brain-port-result')
    })

  it.each([
    ['[note] {"a": 1}', '{"a": 1}'],
    ['see [1], [2]: {"a": [1, 2,],}', '{"a": [1, 2]}'],
    ['stray ] then {"a": 1}', '{"a": 1}'],
    ['{"a": "q\\" }", "b": 1,}', '{"a": "q\\" }", "b": 1}'],
    ['{"a": "x\\\\", "b": ",}",}', '{"a": "x\\\\", "b": ",}"}'],
  ])('CHK-M8-05-b finds the object after brackets and across escapes in %j', (raw, expected) => {
    expect(repairJsonOutput(raw)).toBe(expected)
  })

  it('CHK-M8-05-a hashes output with every line-ending form normalized', async () => {
    const rawOutput = 'a\rb\r\nc'
    const result = await runBrainCall(db, null, new FakeBrainPort([{ ok: true, rawOutput }]), { ...request(), retryModel: null })
    expect(result.attempts[0]!.outputHash).toBe(createHash('sha256').update('a\nb\nc').digest('hex'))
  })

  it('CHK-M8-05-d rejects null rather than applying defaults', () => {
    expect(() => deriveBrainIdempotencyKey({
      projectId: 'project', callType: 'answer', triggerKind: 'question', targetKey: 'task', triggerVersion: null,
    } as unknown as Parameters<typeof deriveBrainIdempotencyKey>[0])).toThrow('invalid-brain-idempotency-input')
    expect(() => shouldTriggerUnblock({
      sameCauseFailures: 0, blockedMs: 0, blockedThresholdMs: 100, failureThreshold: null,
    } as unknown as Parameters<typeof shouldTriggerUnblock>[0])).toThrow('invalid-unblock-trigger-input')
  })

  it('CHK-M8-05-b preserves escaped strings, braces and string commas while repairing structure', () => {
    const data = { text: 'braces { }, "quote", \\', nested: [1, { text: ',}' }] }
    const raw = 'preface ' + JSON.stringify(data).replace(']}', ',],}') + ' suffix'
    expect(JSON.parse(repairJsonOutput(raw)!)).toEqual(data)
    expect(repairJsonOutput('{}')).toBe('{}')
  })

  it.each(['', 'nothing', '{} {}', '{', '}', '{"text":"unterminated}', '{"value": NaN}', '{"a":1,,}', '"{}"'])('CHK-M8-05-b rejects ambiguous or unrecoverable JSON %j', (raw) => {
    expect(repairJsonOutput(raw)).toBeNull()
  })

  it('CHK-M8-05-d derives a versioned project-scoped deterministic key', () => {
    const input = { projectId: 'project', callType: 'unblock' as const, triggerKind: 'failure', targetKey: 'task' }
    const key = deriveBrainIdempotencyKey(input)
    expect(TRIGGER_RULES_VERSION).toBe(1)
    expect(key).toMatch(/^[a-f0-9]{64}$/)
    expect(key).toBe(hash(JSON.stringify(['project', 'unblock', 'failure', 1, 'task'])))
    expect(deriveBrainIdempotencyKey({ ...input, triggerVersion: 1 })).toBe(key)
    for (const change of [{ projectId: 'other' }, { callType: 'answer' as const }, { triggerKind: 'other' }, { triggerVersion: 2 }, { targetKey: 'other' }]) {
      expect(deriveBrainIdempotencyKey({ ...input, ...change })).not.toBe(key)
    }
  })

  it.each([{ projectId: '' }, { projectId: ' p ' }, { triggerKind: ' ' }, { targetKey: '' }, { triggerVersion: 0 }, { triggerVersion: 1.5 }, { triggerVersion: Infinity }, { triggerVersion: Number.MAX_SAFE_INTEGER + 1 }, { callType: 'unknown' }])('CHK-M8-05-d rejects invalid idempotency components %j', (change) => {
    expect(() => deriveBrainIdempotencyKey({ projectId: 'p', callType: 'unblock', triggerKind: 'failure', targetKey: 'task', ...change } as Parameters<typeof deriveBrainIdempotencyKey>[0])).toThrow()
  })

  it('CHK-M8-05-d triggers at either inclusive threshold and supports overrides', () => {
    const input = { sameCauseFailures: 2, blockedMs: 99, blockedThresholdMs: 100 }
    expect(shouldTriggerUnblock(input)).toBe(false)
    expect(shouldTriggerUnblock({ ...input, sameCauseFailures: 3 })).toBe(true)
    expect(shouldTriggerUnblock({ ...input, blockedMs: 100 })).toBe(true)
    expect(shouldTriggerUnblock({ ...input, failureThreshold: 2 })).toBe(true)
    expect(shouldTriggerUnblock({ ...input, sameCauseFailures: 0, blockedMs: 0 })).toBe(false)
  })

  it.each([{ sameCauseFailures: -1 }, { sameCauseFailures: Infinity }, { blockedMs: -1 }, { blockedMs: NaN }, { failureThreshold: 0 }, { failureThreshold: 1.5 }, { failureThreshold: Number.MAX_SAFE_INTEGER + 1 }, { blockedThresholdMs: 0 }, { blockedThresholdMs: -1 }, { blockedThresholdMs: Infinity }])('CHK-M8-05-d rejects invalid unblock thresholds %j', (change) => {
    expect(() => shouldTriggerUnblock({ sameCauseFailures: 0, blockedMs: 0, blockedThresholdMs: 100, ...change })).toThrow()
  })
})

