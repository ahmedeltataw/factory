import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { fencedWrite } from '../app/fence.ts'
import { LeaseLostError, type SupervisorLeaseHandle } from '../app/supervisor-lease.ts'
import { evaluatePolicyVetoes, type VetoCode } from './policy-veto.ts'
import type {
  BrainAttemptStage, BrainCallAttemptRecord, BrainCallRecord, BrainCallRequest,
  BrainCallStatus, BrainEscalationReason, BrainModelSpec, BrainPort, BrainPortInvokeResult,
} from './ports.ts'
import { validateBrainOutput, type BrainCallType, type BrainOutputMap } from './schemas.ts'
import { TRIGGER_RULES_VERSION } from './triggers.ts'

export function repairJsonOutput(rawOutput: string): string | null {
  const text = rawOutput.trim().replace(/^```[^\r\n]*\r?\n/, '').replace(/\r?\n```$/, '')
  let depth = 0
  let inString = false
  let escaped = false
  let start = -1
  let objectText: string | null = null
  for (let index = 0; index < text.length; index++) {
    const character = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    else if (character === '{') {
      if (depth === 0) {
        if (objectText !== null) return null
        start = index
      }
      depth++
    } else if (character === '}') {
      if (depth === 0) return null
      depth--
      if (depth === 0) objectText = text.slice(start, index + 1)
    }
  }
  if (inString || depth !== 0 || objectText === null) return null
  let repaired = ''
  inString = false
  escaped = false
  for (let index = 0; index < objectText.length; index++) {
    const character = objectText[index]!
    if (inString) {
      repaired += character
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    if (character === ',' && /^\s*[}\]]/.test(objectText.slice(index + 1))) continue
    repaired += character
  }
  try {
    JSON.parse(repaired)
    return repaired
  } catch {
    return null
  }
}

function hashOutput(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('hex')
}

type StoredCall = Omit<BrainCallRecord, 'status' | 'cardVersions' | 'memoryQueryIds' | 'finalOutput' | 'vetoes' | 'replayed' | 'attempts' | 'endedAt'> & {
  status: BrainCallStatus
  cardVersionsJson: string
  memoryQueryIdsJson: string
  finalOutputJson: string | null
  vetoesJson: string
  endedAt: string | null
}

function readCall(db: DatabaseSync, request: BrainCallRequest): StoredCall | undefined {
  const row = db.prepare([
    'SELECT call_id AS callId, project_id AS projectId, idempotency_key AS idempotencyKey,',
    'call_type AS callType, trigger_kind AS triggerKind, trigger_version AS triggerVersion,',
    'task_id AS taskId, status, escalation_reason AS escalationReason, input_hash AS inputHash,',
    'prefix_hash AS prefixHash, card_versions_json AS cardVersionsJson, memory_query_ids_json AS memoryQueryIdsJson,',
    'final_output_hash AS finalOutputHash, final_output_json AS finalOutputJson, vetoes_json AS vetoesJson,',
    'started_at AS startedAt, ended_at AS endedAt FROM brain_calls WHERE project_id = ? AND idempotency_key = ?',
  ].join(' ')).get(request.projectId, request.idempotencyKey) as StoredCall | undefined
  if (row && (row.callType !== request.callType || row.inputHash !== request.prompt.inputHash)) {
    throw new Error('idempotency-key-conflict')
  }
  return row
}

function readAttempts(db: DatabaseSync, callId: string): BrainCallAttemptRecord[] {
  return db.prepare([
    'SELECT id, call_id AS callId, attempt_no AS attemptNo, stage, provider, model, model_family AS modelFamily,',
    'cli_version AS cliVersion, outcome, raw_output AS rawOutput, output_hash AS outputHash,',
    'error_detail AS errorDetail, started_at AS startedAt, ended_at AS endedAt',
    'FROM brain_call_attempts WHERE call_id = ? ORDER BY attempt_no ASC',
  ].join(' ')).all(callId) as unknown as BrainCallAttemptRecord[]
}

function storedRecord<K extends BrainCallType>(db: DatabaseSync, row: StoredCall, replayed: boolean): BrainCallRecord<K> {
  if (row.status === 'pending' || row.endedAt === null) throw new Error('brain-call-not-terminal')
  return {
    callId: row.callId, projectId: row.projectId, idempotencyKey: row.idempotencyKey,
    callType: row.callType as K, triggerKind: row.triggerKind, triggerVersion: row.triggerVersion,
    taskId: row.taskId, status: row.status, escalationReason: row.escalationReason,
    inputHash: row.inputHash, prefixHash: row.prefixHash, cardVersions: JSON.parse(row.cardVersionsJson),
    memoryQueryIds: JSON.parse(row.memoryQueryIdsJson), finalOutputHash: row.finalOutputHash,
    finalOutput: row.finalOutputJson === null ? null : JSON.parse(row.finalOutputJson),
    vetoes: JSON.parse(row.vetoesJson), startedAt: row.startedAt, endedAt: row.endedAt,
    replayed, attempts: readAttempts(db, row.callId),
  }
}

function write<T>(db: DatabaseSync, handle: SupervisorLeaseHandle | null, action: () => T): T {
  return handle === null ? action() : fencedWrite(db, handle, action)
}

function ensureCall(db: DatabaseSync, handle: SupervisorLeaseHandle | null, request: BrainCallRequest): StoredCall {
  const existing = readCall(db, request)
  if (existing) return existing
  try {
    write(db, handle, () => {
      if (readCall(db, request)) return
      db.prepare([
        'INSERT INTO brain_calls (call_id, project_id, idempotency_key, call_type, trigger_kind, trigger_version,',
        'task_id, status, input_hash, prefix_hash, card_versions_json, memory_query_ids_json, started_at)',
        "VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)",
      ].join(' ')).run(request.callId ?? randomUUID(), request.projectId, request.idempotencyKey,
        request.callType, request.triggerKind, request.triggerVersion ?? TRIGGER_RULES_VERSION,
        request.taskId ?? null, request.prompt.inputHash, request.prompt.prefixHash,
        JSON.stringify(request.prompt.cardVersions), JSON.stringify(request.memoryQueryIds ?? []),
        (request.now ?? (() => new Date().toISOString()))())
    })
  } catch (error) {
    if (error instanceof LeaseLostError) throw error
    const raced = readCall(db, request)
    if (raced) return raced
    throw error
  }
  return readCall(db, request)!
}

function persistAttempt(db: DatabaseSync, handle: SupervisorLeaseHandle | null, attempt: BrainCallAttemptRecord): void {
  const exists = () => readAttempts(db, attempt.callId).some((stored) => stored.attemptNo === attempt.attemptNo)
  try {
    write(db, handle, () => {
      if (exists()) return
      const row = db.prepare('SELECT status FROM brain_calls WHERE call_id = ?').get(attempt.callId)
      if (row?.status !== 'pending') return
      db.prepare([
        'INSERT INTO brain_call_attempts (id, call_id, attempt_no, stage, provider, model, model_family, cli_version,',
        'outcome, raw_output, output_hash, error_detail, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ].join(' ')).run(attempt.id, attempt.callId, attempt.attemptNo, attempt.stage, attempt.provider,
        attempt.model, attempt.modelFamily, attempt.cliVersion, attempt.outcome, attempt.rawOutput,
        attempt.outputHash, attempt.errorDetail, attempt.startedAt, attempt.endedAt)
    })
  } catch (error) {
    if (error instanceof LeaseLostError || !exists()) throw error
  }
}

type EvaluatedOutput = { output: BrainOutputMap[BrainCallType]; vetoes: readonly VetoCode[] }

function evaluateOutput(request: BrainCallRequest, rawOutput: string | null): EvaluatedOutput | null {
  if (rawOutput === null) return null
  let parsed: unknown
  try { parsed = JSON.parse(rawOutput) } catch { return null }
  const result = validateBrainOutput(request.callType, parsed)
  if (!result.ok) return null
  const veto = evaluatePolicyVetoes(request.callType, result.data, request.vetoContext)
  return { output: { ...result.data, policy_check: { allowed: veto.allowed, vetoes: [...veto.vetoes] } }, vetoes: veto.vetoes }
}

function finalize<K extends BrainCallType>(
  db: DatabaseSync, handle: SupervisorLeaseHandle | null, request: BrainCallRequest<K>,
  evaluated: EvaluatedOutput | null, reason: BrainEscalationReason | null,
): BrainCallRecord<K> {
  const output = evaluated?.output ?? null
  const vetoes = evaluated?.vetoes ?? []
  const status = vetoes.length > 0 ? 'vetoed' : output === null || output.status === 'escalate' ? 'escalated' : output.status
  const escalationReason = vetoes.length > 0 ? null : output?.status === 'escalate' ? 'model-escalated' : reason
  const outputJson = output === null ? null : JSON.stringify(output)
  write(db, handle, () => {
    db.prepare([
      'UPDATE brain_calls SET status = ?, escalation_reason = ?, final_output_json = ?, final_output_hash = ?,',
      "vetoes_json = ?, ended_at = ? WHERE project_id = ? AND idempotency_key = ? AND status = 'pending'",
    ].join(' ')).run(status, escalationReason, outputJson, outputJson === null ? null : hashOutput(outputJson),
      JSON.stringify(vetoes), (request.now ?? (() => new Date().toISOString()))(), request.projectId, request.idempotencyKey)
  })
  return storedRecord<K>(db, readCall(db, request)!, false)
}

export async function runBrainCall<K extends BrainCallType>(
  db: DatabaseSync,
  leaseHandle: SupervisorLeaseHandle | null,
  port: BrainPort,
  request: BrainCallRequest<K>,
): Promise<BrainCallRecord<K>> {
  if (request.retryModel != null
    && request.retryModel.family.trim().toLowerCase() === request.primaryModel.family.trim().toLowerCase()) {
    throw new Error('same-family-retry-forbidden')
  }
  const call = ensureCall(db, leaseHandle, request)
  if (call.status !== 'pending') return storedRecord<K>(db, call, true)
  const now = request.now ?? (() => new Date().toISOString())
  for (;;) {
    const current = readCall(db, request)!
    if (current.status !== 'pending') return storedRecord<K>(db, current, false)
    const attempts = readAttempts(db, call.callId)
    for (const attempt of attempts) {
      const evaluated = evaluateOutput(request, attempt.rawOutput)
      if (evaluated !== null) return finalize(db, leaseHandle, request, evaluated, null)
    }
    const last = attempts.at(-1)
    if (last && (last.stage === 'cross_family_retry' || attempts.length >= 3 || last.attemptNo >= 3)) {
      return finalize(db, leaseHandle, request, null,
        last.outcome === 'provider_error' ? 'brain-unavailable' : 'brain-recovery-exhausted')
    }
    let stage: BrainAttemptStage
    let model: BrainModelSpec
    if (last === undefined) {
      stage = 'primary'
      model = request.primaryModel
    } else if (attempts.length === 1 && last.stage === 'primary' && last.outcome === 'invalid_output') {
      stage = 'repair'
      model = { provider: last.provider, model: last.model, family: last.modelFamily, cliVersion: last.cliVersion }
    } else if (request.retryModel != null) {
      stage = 'cross_family_retry'
      model = request.retryModel
    } else {
      return finalize(db, leaseHandle, request, null,
        last.outcome === 'provider_error' ? 'brain-unavailable' : 'brain-recovery-exhausted')
    }
    const startedAt = now()
    let rawOutput: string | null = null
    let errorDetail: string | null = null
    let providerError = false
    if (stage === 'repair') {
      rawOutput = repairJsonOutput(last!.rawOutput ?? '')
    } else {
      let result: BrainPortInvokeResult
      try {
        result = await port.invoke(model, request.prompt)
      } catch (error) {
        if (error instanceof LeaseLostError) throw error
        result = { ok: false, errorDetail: error instanceof Error ? error.message : String(error) }
      }
      if (result.ok) rawOutput = result.rawOutput
      else {
        providerError = true
        errorDetail = result.errorDetail.slice(0, 2000)
      }
    }
    const evaluated = evaluateOutput(request, rawOutput)
    persistAttempt(db, leaseHandle, {
      id: randomUUID(), callId: call.callId, attemptNo: ((last?.attemptNo ?? 0) + 1) as 1 | 2 | 3,
      stage, provider: model.provider, model: model.model, modelFamily: model.family, cliVersion: model.cliVersion,
      outcome: providerError ? 'provider_error' : evaluated === null ? 'invalid_output' : evaluated.vetoes.length > 0 ? 'vetoed' : 'valid',
      rawOutput, outputHash: rawOutput === null ? null : hashOutput(rawOutput), errorDetail,
      startedAt, endedAt: now(),
    })
  }
}

