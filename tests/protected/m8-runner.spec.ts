import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { openStore } from '../../supervisor/src/app/store.ts'
import {
  acquireSupervisor,
  LeaseLostError,
  type SupervisorLeaseHandle,
} from '../../supervisor/src/app/supervisor-lease.ts'
import { loadCoreCard } from '../../supervisor/src/brain/cards.ts'
import { FakeBrainPort, type FakeBrainStep } from '../../supervisor/src/brain/fake-brain.ts'
import type {
  BrainCallAttemptRecord,
  BrainModelSpec,
  BrainPort,
  BrainPortInvokeResult,
} from '../../supervisor/src/brain/ports.ts'
import { buildBrainPrompt, type BuiltBrainPrompt } from '../../supervisor/src/brain/prompt-prefix.ts'
import { repairJsonOutput, runBrainCall } from '../../supervisor/src/brain/runner.ts'
import {
  BRAIN_CALL_TYPES,
  BRAIN_SCHEMA_VERSION,
  type BrainCallType,
  type BrainOutputMap,
} from '../../supervisor/src/brain/schemas.ts'
import {
  TRIGGER_RULES_VERSION,
  deriveBrainIdempotencyKey,
  shouldTriggerUnblock,
} from '../../supervisor/src/brain/triggers.ts'

const tempDirs: string[] = []

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'factory-m8-runner-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function normalizeLf(text: string): string {
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
}

function sha256Lf(text: string): string {
  return createHash('sha256').update(normalizeLf(text), 'utf8').digest('hex')
}

function makeClock(startSecond = 0): () => string {
  let tick = startSecond
  return () => {
    const iso = new Date(Date.UTC(2026, 11, 23, 12, 0, tick)).toISOString()
    tick += 1
    return iso
  }
}

function openFixtureStore(): {
  readonly dir: string
  readonly dbPath: string
  readonly db: DatabaseSync
  readonly lease: SupervisorLeaseHandle
} {
  const dir = makeStateDir()
  const dbPath = join(dir, 'state.sqlite')
  const db = openStore(dbPath)
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('proj-1', 'Factory', '2026-12-23T00:00:00.000Z')").run()
  const lease = acquireSupervisor(db, dir, { nowMs: 1_000, staleAfterMs: 30_000 })
  return { dir, dbPath, db, lease }
}

function releaseAndClose(db: DatabaseSync, lease: SupervisorLeaseHandle | null): void {
  if (lease) {
    try {
      lease.release(9_999_999)
    } catch {
      // already released or displaced
    }
  }
  db.close()
}

const PRIMARY_MODEL: BrainModelSpec = {
  provider: 'codex',
  model: 'gpt-6.3-astra',
  family: 'openai',
  cliVersion: '1.2.0',
}

const RETRY_MODEL: BrainModelSpec = {
  provider: 'antigravity',
  model: 'gemini-4-neon',
  family: 'gemini',
  cliVersion: '4.0.1',
}

const CORE_LEAD = loadCoreCard('lead')

function makePrompt(
  callType: BrainCallType = 'plan',
  taskBundle: unknown = { taskId: 'M8-05', summary: 'Run stateless brain call' },
): BuiltBrainPrompt {
  return buildBrainPrompt({
    callType,
    coreCard: CORE_LEAD,
    taskBundle,
  })
}

function makeValidOutput<K extends BrainCallType>(
  callType: K,
  callId = 'call-1',
  status: 'ok' | 'insufficient_evidence' | 'escalate' = 'ok',
): BrainOutputMap[K] {
  const base = {
    schema_version: BRAIN_SCHEMA_VERSION,
    call_id: callId,
    status,
    provenance:
      status === 'ok'
        ? [{ source: 'spec', ref: 'docs/milestones/M8.md', claim: 'Contract verified' }]
        : [],
    confidence: 0.9,
    policy_check: { allowed: true, vetoes: [] as string[] },
  }

  switch (callType) {
    case 'plan':
      return {
        ...base,
        assumptions: ['Single supervisor owns state'],
        adrs: [],
        task_graph: [
          {
            id: 'T1',
            title: 'Implement runner',
            owner: 'builder-logic',
            scope: ['supervisor/src/brain/runner.ts'],
            deps: [],
            done: ['All checks pass'],
          },
        ],
        golden_choice: 'T1',
        escalation: status === 'escalate' ? 'Need designer decision' : null,
      } as BrainOutputMap[K]
    case 'answer':
      return {
        ...base,
        answer: status === 'ok' ? 'Use bounded recovery.' : null,
        actions: [{ kind: 'guide', detail: 'Follow pinned contract' }],
        evidence_needed: status === 'insufficient_evidence' ? ['worker logs'] : [],
        escalation: status === 'escalate' ? 'Escalate to designer' : null,
      } as BrainOutputMap[K]
    case 'unblock':
      return {
        ...base,
        root_cause: 'Missing config entry',
        evidence: [{ source: 'stderr', claim: 'ENOENT config.json' }],
        action: status === 'insufficient_evidence' ? 'ask_question' : 'continue',
        question: status === 'insufficient_evidence' ? 'Which target config file applies?' : null,
        stop: false,
      } as BrainOutputMap[K]
    case 'triage':
      return {
        ...base,
        bugs: [
          {
            id: 'BUG-1',
            severity: 'S2',
            evidence_refs: ['trace-1'],
            summary: 'Formatting drift',
          },
        ],
        clusters: [{ name: 'formatting', bug_ids: ['BUG-1'] }],
        priority_order: ['BUG-1'],
        reopened_tasks: [],
        waivers: [],
      } as BrainOutputMap[K]
    case 'arbitrate':
      return {
        ...base,
        ruling: status === 'escalate' ? 'escalate' : 'approve',
        reasoning_summary: 'Spec and implementation match',
        required_changes: [],
        accepted_findings: [],
        escalation: status === 'escalate' ? 'Human review needed' : null,
      } as BrainOutputMap[K]
    case 'change-impact':
      return {
        ...base,
        impact: 'Adds stateless runner',
        affected_tasks: ['M8-05'],
        affected_paths: ['supervisor/src/brain/runner.ts'],
        adr_required: false,
        migration_steps: [],
        risk: 'low',
        decision: status === 'escalate' ? 'escalate' : 'proceed',
      } as BrainOutputMap[K]
    case 'milestone-review':
      return {
        ...base,
        health: 'green',
        complete: status === 'ok',
        drift_tasks: [],
        adr_updates: [],
        release_blockers: [],
        next_milestone: 'M9',
      } as BrainOutputMap[K]
  }
}

function makeVetoedPlanOutput(callId = 'call-veto'): BrainOutputMap['plan'] {
  return {
    schema_version: BRAIN_SCHEMA_VERSION,
    call_id: callId,
    status: 'ok',
    provenance: [], // missing-evidence
    confidence: 0.8,
    policy_check: { allowed: true, vetoes: [] }, // model falsely claims allowed: true
    assumptions: [],
    adrs: [],
    task_graph: [
      {
        id: 'T1',
        title: 'Touch protected tests',
        owner: 'builder-logic',
        scope: ['tests/protected/m8-runner.spec.ts'], // forbidden-path
        deps: [],
        done: ['Updated'],
      },
    ],
    golden_choice: 'T1',
    escalation: null,
  }
}

interface CustomPortCall {
  readonly model: BrainModelSpec
  readonly prompt: BuiltBrainPrompt
}

function createCustomBrainPort(
  handler: (model: BrainModelSpec, prompt: BuiltBrainPrompt, index: number) => Promise<BrainPortInvokeResult> | BrainPortInvokeResult,
): { port: BrainPort; calls: CustomPortCall[] } {
  const calls: CustomPortCall[] = []
  const port: BrainPort = {
    invoke(model: BrainModelSpec, prompt: BuiltBrainPrompt) {
      const index = calls.length
      calls.push({ model, prompt })
      return handler(model, prompt, index)
    },
  }
  return { port, calls }
}

interface BrainCallRow {
  call_id: string
  project_id: string
  idempotency_key: string
  call_type: string
  trigger_kind: string
  trigger_version: number
  task_id: string | null
  status: string
  escalation_reason: string | null
  input_hash: string
  prefix_hash: string
  card_versions_json: string
  memory_query_ids_json: string
  final_output_hash: string | null
  final_output_json: string | null
  vetoes_json: string
  started_at: string
  ended_at: string | null
}

interface BrainAttemptRow {
  id: string
  call_id: string
  attempt_no: number
  stage: string
  provider: string
  model: string
  model_family: string
  cli_version: string
  outcome: string
  raw_output: string | null
  output_hash: string | null
  error_detail: string | null
  started_at: string
  ended_at: string
}

function readCallRow(db: DatabaseSync, callId: string): BrainCallRow | undefined {
  return db.prepare('SELECT * FROM brain_calls WHERE call_id = ?').get(callId) as BrainCallRow | undefined
}

function countCallRows(db: DatabaseSync, projectId: string, idempotencyKey: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS cnt FROM brain_calls WHERE project_id = ? AND idempotency_key = ?')
    .get(projectId, idempotencyKey) as { cnt: number }
  return row.cnt
}

function readAttemptRows(db: DatabaseSync, callId: string): BrainAttemptRow[] {
  return db
    .prepare('SELECT * FROM brain_call_attempts WHERE call_id = ? ORDER BY attempt_no ASC')
    .all(callId) as unknown as BrainAttemptRow[]
}

describe('M8-05 Stateless Brain Runner', () => {
  it('CHK-M8-05-a: happy path persists replay metadata, normalizes LF hashes, and replays without invoking port', async () => {
    const { db, lease } = openFixtureStore()
    try {
      db.prepare("INSERT INTO commands (id, project_id, kind, payload_json, created_at) VALUES ('cmd-1', 'proj-1', 'task.create', '{}', '2026-12-23T00:00:00.000Z')").run()
      db.prepare("INSERT INTO tasks (id, project_id, created_by_command, title, status, created_at, updated_at) VALUES ('task-42', 'proj-1', 'cmd-1', 'Target', 'ready', '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z')").run()

      const prompt = makePrompt('plan', { taskId: 'task-42' })
      const output = makeValidOutput('plan', 'call-happy-1')
      // Use CRLF line endings in rawOutput to verify LF normalization in output_hash
      const rawOutputCrlf = JSON.stringify(output, null, 2).replaceAll('\n', '\r\n')
      const port = new FakeBrainPort([{ ok: true, rawOutput: rawOutputCrlf }])

      const idempotencyKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'task.created',
        targetKey: 'task-42',
      })

      const first = await runBrainCall(db, lease, port, {
        callId: 'call-happy-1',
        projectId: 'proj-1',
        idempotencyKey,
        callType: 'plan',
        triggerKind: 'task.created',
        triggerVersion: 1,
        taskId: 'task-42',
        prompt,
        memoryQueryIds: ['mq-10', 'mq-20'],
        primaryModel: PRIMARY_MODEL,
        retryModel: RETRY_MODEL,
        now: makeClock(0),
      })

      expect(port.invocations).toHaveLength(1)
      expect(port.invocations[0]?.model).toEqual(PRIMARY_MODEL)
      expect(port.invocations[0]?.prompt).toEqual(prompt)

      expect(first.callId).toBe('call-happy-1')
      expect(first.projectId).toBe('proj-1')
      expect(first.idempotencyKey).toBe(idempotencyKey)
      expect(first.callType).toBe('plan')
      expect(first.triggerKind).toBe('task.created')
      expect(first.triggerVersion).toBe(1)
      expect(first.taskId).toBe('task-42')
      expect(first.status).toBe('ok')
      expect(first.escalationReason).toBeNull()
      expect(first.inputHash).toBe(prompt.inputHash)
      expect(first.prefixHash).toBe(prompt.prefixHash)
      expect(first.cardVersions).toEqual(prompt.cardVersions)
      expect(first.memoryQueryIds).toEqual(['mq-10', 'mq-20'])
      expect(first.vetoes).toEqual([])
      expect(first.replayed).toBe(false)
      expect(first.finalOutput).toEqual(output)

      const dbCall = readCallRow(db, 'call-happy-1')
      expect(dbCall).toBeDefined()
      expect(dbCall?.status).toBe('ok')
      expect(dbCall?.input_hash).toBe(prompt.inputHash)
      expect(dbCall?.prefix_hash).toBe(prompt.prefixHash)
      expect(JSON.parse(dbCall!.card_versions_json)).toEqual(prompt.cardVersions)
      expect(JSON.parse(dbCall!.memory_query_ids_json)).toEqual(['mq-10', 'mq-20'])
      expect(dbCall?.final_output_json).not.toBeNull()
      expect(JSON.parse(dbCall!.final_output_json!)).toEqual(output)
      expect(dbCall?.final_output_hash).toBe(sha256Lf(dbCall!.final_output_json!))
      expect(first.finalOutputHash).toBe(dbCall?.final_output_hash)
      expect(dbCall?.vetoes_json).toBe('[]')

      const dbAttempts = readAttemptRows(db, 'call-happy-1')
      expect(dbAttempts).toHaveLength(1)
      expect(dbAttempts[0]).toMatchObject({
        call_id: 'call-happy-1',
        attempt_no: 1,
        stage: 'primary',
        provider: PRIMARY_MODEL.provider,
        model: PRIMARY_MODEL.model,
        model_family: PRIMARY_MODEL.family,
        cli_version: PRIMARY_MODEL.cliVersion,
        outcome: 'valid',
        raw_output: rawOutputCrlf,
        output_hash: sha256Lf(rawOutputCrlf),
        error_detail: null,
      })
      expect(first.attempts).toHaveLength(1)
      expect(first.attempts[0]?.outputHash).toBe(sha256Lf(rawOutputCrlf))

      // Idempotent replay with same idempotency_key returns stored record with zero port invocations
      const replayPort = new FakeBrainPort()
      const replay = await runBrainCall(db, lease, replayPort, {
        callId: 'should-be-ignored-on-replay',
        projectId: 'proj-1',
        idempotencyKey,
        callType: 'plan',
        triggerKind: 'task.created',
        taskId: 'task-42',
        prompt,
        memoryQueryIds: ['mq-10', 'mq-20'],
        primaryModel: PRIMARY_MODEL,
        retryModel: RETRY_MODEL,
      })

      expect(replayPort.invocations).toHaveLength(0)
      expect(replay.replayed).toBe(true)
      expect(replay.callId).toBe('call-happy-1')
      expect(replay.finalOutputHash).toBe(first.finalOutputHash)
      expect(replay.finalOutput).toEqual(first.finalOutput)
      expect(replay.attempts).toEqual(first.attempts)
      expect(countCallRows(db, 'proj-1', idempotencyKey)).toBe(1)

      // Model-requested escalate maps to status='escalated' and escalation_reason='model-escalated'
      const escalatePrompt = makePrompt('answer', { question: 'Need human input' })
      const escalateOut = makeValidOutput('answer', 'call-esc-model', 'escalate')
      const escalateKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'answer',
        triggerKind: 'question',
        targetKey: 'q-1',
      })
      const escalatePort = new FakeBrainPort()
      const dynamicStep: FakeBrainStep = (_model: BrainModelSpec, _prompt: BuiltBrainPrompt, callIndex: number) => {
        expect(callIndex).toBe(0)
        return { ok: true, rawOutput: JSON.stringify(escalateOut) }
      }
      escalatePort.enqueue(dynamicStep)
      const escalated = await runBrainCall(db, null, escalatePort, {
        callId: 'call-esc-model',
        projectId: 'proj-1',
        idempotencyKey: escalateKey,
        callType: 'answer',
        triggerKind: 'question',
        prompt: escalatePrompt,
        primaryModel: PRIMARY_MODEL,
        now: makeClock(10),
      })
      expect(escalated.status).toBe('escalated')
      expect(escalated.escalationReason).toBe('model-escalated')
      expect(escalated.finalOutput).toEqual(escalateOut)
      expect(escalated.finalOutputHash).toBe(sha256Lf(readCallRow(db, 'call-esc-model')!.final_output_json!))
    } finally {
      releaseAndClose(db, lease)
    }
  })

  it('CHK-M8-05-a: rejects replay with idempotency-key-conflict when call_type or input_hash differs, and isolates by project', async () => {
    const { db, lease } = openFixtureStore()
    try {
      const prompt = makePrompt('plan', { step: 1 })
      const output = makeValidOutput('plan', 'call-conflict-1')
      const key = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'phase.opened',
        targetKey: 'dev',
      })
      const port = new FakeBrainPort([{ ok: true, rawOutput: JSON.stringify(output) }])
      await runBrainCall(db, lease, port, {
        callId: 'call-conflict-1',
        projectId: 'proj-1',
        idempotencyKey: key,
        callType: 'plan',
        triggerKind: 'phase.opened',
        prompt,
        primaryModel: PRIMARY_MODEL,
        now: makeClock(),
      })

      const shouldNotInvoke = new FakeBrainPort()

      // Different callType with same idempotencyKey
      await expect(
        runBrainCall(db, lease, shouldNotInvoke, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'answer',
          triggerKind: 'phase.opened',
          prompt,
          primaryModel: PRIMARY_MODEL,
        }),
      ).rejects.toThrow('idempotency-key-conflict')

      // Different inputHash with same idempotencyKey and callType
      const alteredPrompt = makePrompt('plan', { step: 2 })
      await expect(
        runBrainCall(db, lease, shouldNotInvoke, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'plan',
          triggerKind: 'phase.opened',
          prompt: alteredPrompt,
          primaryModel: PRIMARY_MODEL,
        }),
      ).rejects.toThrow('idempotency-key-conflict')

      expect(shouldNotInvoke.invocations).toHaveLength(0)
      expect(countCallRows(db, 'proj-1', key)).toBe(1)

      // Different projectId with the same idempotencyKey is independent
      db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('proj-2', 'Second', '2026-12-23T00:00:00.000Z')").run()
      const p2Port = new FakeBrainPort([{ ok: true, rawOutput: JSON.stringify(makeValidOutput('plan', 'call-p2')) }])
      const p2Res = await runBrainCall(db, lease, p2Port, {
        callId: 'call-p2',
        projectId: 'proj-2',
        idempotencyKey: key,
        callType: 'plan',
        triggerKind: 'phase.opened',
        prompt,
        primaryModel: PRIMARY_MODEL,
        now: makeClock(),
      })
      expect(p2Res.replayed).toBe(false)
      expect(p2Port.invocations).toHaveLength(1)
    } finally {
      releaseAndClose(db, lease)
    }
  })

  it('CHK-M8-05-b: repairJsonOutput handles fences, trailing commas, string escapes, and rejects multi-object or unbalanced inputs', () => {
    const fenced = 'Here is the result:\r\n```json\r\n{\r\n  "a": 1,\r\n  "b": [2, 3,],\r\n}\r\n```\r\nDone.'
    const repairedFenced = repairJsonOutput(fenced)
    expect(repairedFenced).not.toBeNull()
    expect(JSON.parse(repairedFenced!)).toEqual({ a: 1, b: [2, 3] })

    // Braces, brackets, trailing-comma patterns, and escaped quotes inside strings must stay intact
    const trickyStrings = '```json\n{"msg": "keep { } [ ,] \\"quoted\\" \\\\ end", "list": ["x,]",],}\n```'
    const repairedTricky = repairJsonOutput(trickyStrings)
    expect(repairedTricky).not.toBeNull()
    expect(JSON.parse(repairedTricky!)).toEqual({
      msg: 'keep { } [ ,] "quoted" \\ end',
      list: ['x,]'],
    })

    // Two top-level objects -> null
    expect(repairJsonOutput('{"a": 1} {"b": 2}')).toBeNull()
    expect(repairJsonOutput('```json\n{"a": 1}\n```\n{"b": 2}')).toBeNull()

    // Unbalanced braces or unterminated string -> null
    expect(repairJsonOutput('{"a": {"b": 1}')).toBeNull()
    expect(repairJsonOutput('{"a": "unterminated}')).toBeNull()
    expect(repairJsonOutput('plain text without json')).toBeNull()
    expect(repairJsonOutput('[1, 2, 3]')).toBeNull()

    // Never invents missing fields
    const partial = repairJsonOutput('```json\n{"schema_version": 1, "call_id": "c1",}\n```')
    expect(partial).not.toBeNull()
    expect(JSON.parse(partial!)).toEqual({ schema_version: 1, call_id: 'c1' })
  })

  it('CHK-M8-05-b: recovery pipeline repairs primary once, falls back to cross-family retry, refuses same-family, and never repairs retry', async () => {
    const { db, lease } = openFixtureStore()
    try {
      // 1. Same-family retry (including case and whitespace variants) fails before any DB write or port invoke
      const sameFamilyVariants: BrainModelSpec[] = [
        { ...RETRY_MODEL, family: 'openai' },
        { ...RETRY_MODEL, family: 'OpenAI' },
        { ...RETRY_MODEL, family: '  OPENAI \t\n' },
      ]
      const unusedPort = new FakeBrainPort([{ ok: true, rawOutput: '{}' }])
      for (const [idx, badRetry] of sameFamilyVariants.entries()) {
        const badKey = deriveBrainIdempotencyKey({
          projectId: 'proj-1',
          callType: 'plan',
          triggerKind: 'same-family',
          targetKey: String(idx),
        })
        await expect(
          runBrainCall(db, lease, unusedPort, {
            projectId: 'proj-1',
            idempotencyKey: badKey,
            callType: 'plan',
            triggerKind: 'same-family',
            prompt: makePrompt('plan'),
            primaryModel: PRIMARY_MODEL,
            retryModel: badRetry,
          }),
        ).rejects.toThrow('same-family-retry-forbidden')
        expect(countCallRows(db, 'proj-1', badKey)).toBe(0)
      }
      expect(unusedPort.invocations).toHaveLength(0)

      // 2. Markdown-fenced + trailing-comma primary output succeeds via 1 deterministic repair (1 port invoke)
      const validPlan = makeValidOutput('plan', 'call-repair-ok')
      const fencedPrimary = `\`\`\`json\n${JSON.stringify(validPlan, null, 2).replace(/\n\}$/, ',\n}')}\n\`\`\``
      const repairPort = new FakeBrainPort([{ ok: true, rawOutput: fencedPrimary }])
      const repairKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'repair-ok',
        targetKey: '1',
      })
      const repairedRes = await runBrainCall(db, lease, repairPort, {
        callId: 'call-repair-ok',
        projectId: 'proj-1',
        idempotencyKey: repairKey,
        callType: 'plan',
        triggerKind: 'repair-ok',
        prompt: makePrompt('plan'),
        primaryModel: PRIMARY_MODEL,
        retryModel: RETRY_MODEL,
        now: makeClock(),
      })
      expect(repairPort.invocations).toHaveLength(1)
      expect(repairedRes.status).toBe('ok')
      expect(repairedRes.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([
        [1, 'primary', 'invalid_output'],
        [2, 'repair', 'valid'],
      ])

      // 3. Unrepairable primary (missing required fields -> repair fails schema without inventing fields) triggers cross-family retry
      const missingFields = '```json\n{"schema_version": 1, "call_id": "partial",}\n```'
      const retryOkOut = makeValidOutput('plan', 'call-retry-ok')
      const retryPort = new FakeBrainPort([
        { ok: true, rawOutput: missingFields },
        { ok: true, rawOutput: JSON.stringify(retryOkOut) },
      ])
      const retryKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'retry-ok',
        targetKey: '2',
      })
      const retryRes = await runBrainCall(db, lease, retryPort, {
        callId: 'call-retry-ok',
        projectId: 'proj-1',
        idempotencyKey: retryKey,
        callType: 'plan',
        triggerKind: 'retry-ok',
        prompt: makePrompt('plan'),
        primaryModel: PRIMARY_MODEL,
        retryModel: RETRY_MODEL,
        now: makeClock(),
      })
      expect(retryPort.invocations).toHaveLength(2)
      expect(retryPort.invocations[0]?.model).toEqual(PRIMARY_MODEL)
      expect(retryPort.invocations[1]?.model).toEqual(RETRY_MODEL)
      expect(retryRes.status).toBe('ok')
      expect(retryRes.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([
        [1, 'primary', 'invalid_output'],
        [2, 'repair', 'invalid_output'],
        [3, 'cross_family_retry', 'valid'],
      ])

      // 4. Repair applies to primary ONLY: fenced cross-family retry output is NEVER repaired -> escalated (brain-recovery-exhausted)
      const fencedRetry = `\`\`\`json\n${JSON.stringify(makeValidOutput('plan', 'call-retry-fenced'))}\n\`\`\``
      const noRepairRetryPort = new FakeBrainPort([
        { ok: true, rawOutput: 'not json' },
        { ok: true, rawOutput: fencedRetry },
      ])
      const noRepairKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'no-repair-retry',
        targetKey: '3',
      })
      const exhaustedRes = await runBrainCall(db, lease, noRepairRetryPort, {
        callId: 'call-retry-fenced',
        projectId: 'proj-1',
        idempotencyKey: noRepairKey,
        callType: 'plan',
        triggerKind: 'no-repair-retry',
        prompt: makePrompt('plan'),
        primaryModel: PRIMARY_MODEL,
        retryModel: RETRY_MODEL,
        now: makeClock(),
      })
      expect(noRepairRetryPort.invocations).toHaveLength(2)
      expect(exhaustedRes.status).toBe('escalated')
      expect(exhaustedRes.escalationReason).toBe('brain-recovery-exhausted')
      expect(exhaustedRes.finalOutput).toBeNull()
      expect(exhaustedRes.finalOutputHash).toBeNull()
      expect(exhaustedRes.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([
        [1, 'primary', 'invalid_output'],
        [2, 'repair', 'invalid_output'],
        [3, 'cross_family_retry', 'invalid_output'],
      ])
      expect(readCallRow(db, 'call-retry-fenced')?.final_output_json).toBeNull()

      // 5. Invalid primary with no retryModel finalizes immediately after repair as brain-recovery-exhausted
      const noRetryPort = new FakeBrainPort([{ ok: true, rawOutput: 'unparseable' }])
      const noRetryKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'no-retry',
        targetKey: '4',
      })
      const noRetryRes = await runBrainCall(db, lease, noRetryPort, {
        callId: 'call-no-retry',
        projectId: 'proj-1',
        idempotencyKey: noRetryKey,
        callType: 'plan',
        triggerKind: 'no-retry',
        prompt: makePrompt('plan'),
        primaryModel: PRIMARY_MODEL,
        retryModel: null,
        now: makeClock(),
      })
      expect(noRetryPort.invocations).toHaveLength(1)
      expect(noRetryRes.status).toBe('escalated')
      expect(noRetryRes.escalationReason).toBe('brain-recovery-exhausted')
      expect(noRetryRes.finalOutput).toBeNull()
      expect(noRetryRes.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([
        [1, 'primary', 'invalid_output'],
        [2, 'repair', 'invalid_output'],
      ])
    } finally {
      releaseAndClose(db, lease)
    }
  })

  it('CHK-M8-05-c: handles provider errors, thrown/rejected ports, and overrides false policy_check with exact vetoes_json', async () => {
    const { db, lease } = openFixtureStore()
    try {
      // 1. Provider outage -> cross-family retry also unavailable -> escalated (brain-unavailable)
      const outagePort = new FakeBrainPort([
        { ok: false, errorDetail: 'HTTP 503 primary down' },
        { ok: false, errorDetail: 'HTTP 503 retry down' },
      ])
      const outageKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'unblock',
        triggerKind: 'outage',
        targetKey: '1',
      })
      const outageRes = await runBrainCall(db, lease, outagePort, {
        callId: 'call-outage',
        projectId: 'proj-1',
        idempotencyKey: outageKey,
        callType: 'unblock',
        triggerKind: 'outage',
        prompt: makePrompt('unblock'),
        primaryModel: PRIMARY_MODEL,
        retryModel: RETRY_MODEL,
        now: makeClock(),
      })
      expect(outageRes.status).toBe('escalated')
      expect(outageRes.escalationReason).toBe('brain-unavailable')
      expect(outageRes.finalOutput).toBeNull()
      expect(outageRes.finalOutputHash).toBeNull()
      expect(outageRes.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([
        [1, 'primary', 'provider_error'],
        [2, 'cross_family_retry', 'provider_error'],
      ])
      expect(outageRes.attempts[0]?.rawOutput).toBeNull()
      expect(outageRes.attempts[0]?.outputHash).toBeNull()

      // 2. Custom port double that throws synchronously and rejects asynchronously records provider_error
      const throwThenRecover = createCustomBrainPort((_model, _prompt, index) => {
        if (index === 0) {
          throw new Error('sync transport crash')
        }
        return { ok: true, rawOutput: JSON.stringify(makeValidOutput('plan', 'call-throw-recover')) }
      })
      const throwKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'throw-recover',
        targetKey: '2',
      })
      const recovered = await runBrainCall(db, lease, throwThenRecover.port, {
        callId: 'call-throw-recover',
        projectId: 'proj-1',
        idempotencyKey: throwKey,
        callType: 'plan',
        triggerKind: 'throw-recover',
        prompt: makePrompt('plan'),
        primaryModel: PRIMARY_MODEL,
        retryModel: RETRY_MODEL,
        now: makeClock(),
      })
      expect(throwThenRecover.calls).toHaveLength(2)
      expect(recovered.status).toBe('ok')
      expect(recovered.attempts[0]).toMatchObject({
        attemptNo: 1,
        stage: 'primary',
        outcome: 'provider_error',
        rawOutput: null,
        outputHash: null,
      })
      expect(recovered.attempts[0]?.errorDetail).toContain('sync transport crash')
      expect(recovered.attempts[1]).toMatchObject({
        attemptNo: 2,
        stage: 'cross_family_retry',
        outcome: 'valid',
      })

      const rejectBoth = createCustomBrainPort(async (_model, _prompt, index) => {
        await Promise.resolve()
        throw new Error(`async reject #${index}`)
      })
      const rejectKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'async-reject',
        targetKey: '3',
      })
      const rejectedRes = await runBrainCall(db, lease, rejectBoth.port, {
        callId: 'call-reject-both',
        projectId: 'proj-1',
        idempotencyKey: rejectKey,
        callType: 'plan',
        triggerKind: 'async-reject',
        prompt: makePrompt('plan'),
        primaryModel: PRIMARY_MODEL,
        retryModel: RETRY_MODEL,
        now: makeClock(),
      })
      expect(rejectedRes.status).toBe('escalated')
      expect(rejectedRes.escalationReason).toBe('brain-unavailable')
      expect(rejectedRes.attempts[0]?.errorDetail).toContain('async reject #0')
      expect(rejectedRes.attempts[1]?.errorDetail).toContain('async reject #1')

      // 3. Model claiming policy_check.allowed = true is overridden by deterministic vetoes
      const vetoedOut = makeVetoedPlanOutput('call-veto')
      const vetoPort = new FakeBrainPort([{ ok: true, rawOutput: JSON.stringify(vetoedOut) }])
      const vetoKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'veto-test',
        targetKey: '4',
      })
      const vetoRes = await runBrainCall(db, lease, vetoPort, {
        callId: 'call-veto',
        projectId: 'proj-1',
        idempotencyKey: vetoKey,
        callType: 'plan',
        triggerKind: 'veto-test',
        prompt: makePrompt('plan'),
        primaryModel: PRIMARY_MODEL,
        now: makeClock(),
      })
      expect(vetoRes.status).toBe('vetoed')
      expect(vetoRes.escalationReason).toBeNull()
      expect(vetoRes.vetoes).toEqual(['forbidden-path', 'missing-evidence'])
      expect(vetoRes.finalOutput?.policy_check).toEqual({
        allowed: false,
        vetoes: ['forbidden-path', 'missing-evidence'],
      })
      expect(vetoRes.attempts[0]?.outcome).toBe('vetoed')

      const vetoDbRow = readCallRow(db, 'call-veto')!
      expect(vetoDbRow.status).toBe('vetoed')
      expect(vetoDbRow.vetoes_json).toBe(JSON.stringify(['forbidden-path', 'missing-evidence']))
      expect(JSON.parse(vetoDbRow.final_output_json!).policy_check).toEqual({
        allowed: false,
        vetoes: ['forbidden-path', 'missing-evidence'],
      })
      expect(vetoDbRow.final_output_hash).toBe(sha256Lf(vetoDbRow.final_output_json!))
    } finally {
      releaseAndClose(db, lease)
    }
  })

  it('CHK-M8-05-d: deterministic triggers, no open tx during port.invoke, stale lease rejection, and property invariants', async () => {
    // 1. Trigger rules & idempotency key derivation
    expect(TRIGGER_RULES_VERSION).toBe(1)
    const k1 = deriveBrainIdempotencyKey({
      projectId: 'p1',
      callType: 'unblock',
      triggerKind: 'failure.threshold',
      targetKey: 'task-1',
    })
    const k2 = deriveBrainIdempotencyKey({
      projectId: 'p1',
      callType: 'unblock',
      triggerKind: 'failure.threshold',
      triggerVersion: 1,
      targetKey: 'task-1',
    })
    const expectedSha = createHash('sha256')
      .update(JSON.stringify(['p1', 'unblock', 'failure.threshold', 1, 'task-1']), 'utf8')
      .digest('hex')
    expect(k1).toMatch(/^[0-9a-f]{64}$/)
    expect(k1).toBe(expectedSha)
    expect(k2).toBe(k1)

    expect(
      deriveBrainIdempotencyKey({
        projectId: 'p1',
        callType: 'unblock',
        triggerKind: 'failure.threshold',
        triggerVersion: 2,
        targetKey: 'task-1',
      }),
    ).not.toBe(k1)

    expect(() =>
      deriveBrainIdempotencyKey({
        projectId: '   ',
        callType: 'plan',
        triggerKind: 'k',
        targetKey: 't',
      }),
    ).toThrow()
    expect(() =>
      deriveBrainIdempotencyKey({
        projectId: 'p1',
        callType: 'plan',
        triggerKind: 'k',
        triggerVersion: 0,
        targetKey: 't',
      }),
    ).toThrow()

    expect(shouldTriggerUnblock({ sameCauseFailures: 2, blockedMs: 59_999, blockedThresholdMs: 60_000 })).toBe(false)
    expect(shouldTriggerUnblock({ sameCauseFailures: 3, blockedMs: 0, blockedThresholdMs: 60_000 })).toBe(true)
    expect(shouldTriggerUnblock({ sameCauseFailures: 0, blockedMs: 60_000, blockedThresholdMs: 60_000 })).toBe(true)
    expect(
      shouldTriggerUnblock({ sameCauseFailures: 4, blockedMs: 10, failureThreshold: 5, blockedThresholdMs: 60_000 }),
    ).toBe(false)
    expect(
      shouldTriggerUnblock({ sameCauseFailures: 5, blockedMs: 10, failureThreshold: 5, blockedThresholdMs: 60_000 }),
    ).toBe(true)
    expect(() => shouldTriggerUnblock({ sameCauseFailures: -1, blockedMs: 0, blockedThresholdMs: 10 })).toThrow()
    expect(() => shouldTriggerUnblock({ sameCauseFailures: 0, blockedMs: 0, blockedThresholdMs: 0 })).toThrow()

    // 2. No transaction open while port.invoke is executing + stale lease rejection mid-call
    const { db, lease } = openFixtureStore()
    try {
      const txCheckPort = createCustomBrainPort((_model, _prompt, index) => {
        expect(db.isTransaction).toBe(false)
        db.exec('BEGIN IMMEDIATE')
        db.exec('ROLLBACK')
        if (index === 0) {
          return { ok: true, rawOutput: 'not-json' }
        }
        return { ok: true, rawOutput: JSON.stringify(makeValidOutput('plan', 'call-tx-check')) }
      })
      const txKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'tx-check',
        targetKey: '1',
      })
      const txRes = await runBrainCall(db, lease, txCheckPort.port, {
        callId: 'call-tx-check',
        projectId: 'proj-1',
        idempotencyKey: txKey,
        callType: 'plan',
        triggerKind: 'tx-check',
        prompt: makePrompt('plan'),
        primaryModel: PRIMARY_MODEL,
        retryModel: RETRY_MODEL,
        now: makeClock(),
      })
      expect(txCheckPort.calls).toHaveLength(2)
      expect(txRes.status).toBe('ok')

      // Displace lease WHILE port.invoke is awaited -> LeaseLostError propagates, nothing more written
      const displacedPort = createCustomBrainPort(() => {
        db.prepare("UPDATE supervisor_lease SET owner_id = 'displaced', generation = generation + 1 WHERE id = 1").run()
        return { ok: true, rawOutput: JSON.stringify(makeValidOutput('plan', 'call-lost-mid')) }
      })
      const lostKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'lease-lost',
        targetKey: '2',
      })
      await expect(
        runBrainCall(db, lease, displacedPort.port, {
          callId: 'call-lost-mid',
          projectId: 'proj-1',
          idempotencyKey: lostKey,
          callType: 'plan',
          triggerKind: 'lease-lost',
          prompt: makePrompt('plan'),
          primaryModel: PRIMARY_MODEL,
          now: makeClock(),
        }),
      ).rejects.toThrow(LeaseLostError)

      expect(readCallRow(db, 'call-lost-mid')?.status).toBe('pending')
      expect(readAttemptRows(db, 'call-lost-mid')).toHaveLength(0)

      // Subsequent call with stale lease throws before invoking port or writing a new row
      const stalePort = new FakeBrainPort([{ ok: true, rawOutput: '{}' }])
      const staleKey = deriveBrainIdempotencyKey({
        projectId: 'proj-1',
        callType: 'plan',
        triggerKind: 'lease-stale-before',
        targetKey: '3',
      })
      await expect(
        runBrainCall(db, lease, stalePort, {
          callId: 'call-stale-before',
          projectId: 'proj-1',
          idempotencyKey: staleKey,
          callType: 'plan',
          triggerKind: 'lease-stale-before',
          prompt: makePrompt('plan'),
          primaryModel: PRIMARY_MODEL,
        }),
      ).rejects.toThrow(LeaseLostError)
      expect(stalePort.invocations).toHaveLength(0)
      expect(countCallRows(db, 'proj-1', staleKey)).toBe(0)
    } finally {
      releaseAndClose(db, lease)
    }

    // 3. Property test over random outcome sequences using ONE store for the entire property
    type ScriptedOutcome =
      | 'valid_ok'
      | 'valid_insufficient'
      | 'valid_escalate'
      | 'valid_vetoed'
      | 'fenced_ok'
      | 'fenced_vetoed'
      | 'unrepairable'
      | 'schema_invalid'
      | 'provider_error'
      | 'provider_throw'

    const outcomeArb = fc.constantFrom<ScriptedOutcome>(
      'valid_ok',
      'valid_insufficient',
      'valid_escalate',
      'valid_vetoed',
      'fenced_ok',
      'fenced_vetoed',
      'unrepairable',
      'schema_invalid',
      'provider_error',
      'provider_throw',
    )

    const { db: propDb, lease: propLease } = openFixtureStore()
    try {
      let runCounter = 0
      const clock = makeClock()
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<BrainCallType>(...BRAIN_CALL_TYPES),
          fc.boolean(),
          fc.tuple(outcomeArb, outcomeArb),
          fc.boolean(),
          async (callType, hasRetry, [firstOutcome, secondOutcome], checkReplay) => {
            const runId = ++runCounter
            const callId = `prop-call-${runId}`
            const key = deriveBrainIdempotencyKey({
              projectId: 'proj-1',
              callType,
              triggerKind: 'property',
              targetKey: `run-${runId}`,
            })
            const prompt = makePrompt(callType, { runId })

            const makeStep = (kind: ScriptedOutcome): (() => BrainPortInvokeResult) => {
              return () => {
                if (kind === 'provider_throw') throw new Error(`prop throw ${runId}`)
                if (kind === 'provider_error') return { ok: false, errorDetail: 'prop outage' }
                if (kind === 'unrepairable') return { ok: true, rawOutput: 'not valid json at all' }
                if (kind === 'schema_invalid') return { ok: true, rawOutput: '{"schema_version": 1}' }
                if (kind === 'valid_ok') return { ok: true, rawOutput: JSON.stringify(makeValidOutput(callType, callId, 'ok')) }
                if (kind === 'valid_insufficient') {
                  return { ok: true, rawOutput: JSON.stringify(makeValidOutput(callType, callId, 'insufficient_evidence')) }
                }
                if (kind === 'valid_escalate') {
                  return { ok: true, rawOutput: JSON.stringify(makeValidOutput(callType, callId, 'escalate')) }
                }
                if (kind === 'valid_vetoed') {
                  const vetoPayload = { ...makeValidOutput(callType, callId, 'ok'), provenance: [] }
                  return { ok: true, rawOutput: JSON.stringify(vetoPayload) }
                }
                if (kind === 'fenced_ok') {
                  const json = JSON.stringify(makeValidOutput(callType, callId, 'ok'), null, 2).replace(/\n\}$/, ',\n}')
                  return { ok: true, rawOutput: `\`\`\`json\n${json}\n\`\`\`` }
                }
                // fenced_vetoed
                const vetoPayload = { ...makeValidOutput(callType, callId, 'ok'), provenance: [] }
                const json = JSON.stringify(vetoPayload, null, 2).replace(/\n\}$/, ',\n}')
                return { ok: true, rawOutput: `\`\`\`json\n${json}\n\`\`\`` }
              }
            }

            const steps = [makeStep(firstOutcome), makeStep(secondOutcome)]
            const { port, calls } = createCustomBrainPort((_model, _prompt, idx) => steps[idx]!())

            const res = await runBrainCall(propDb, propLease, port, {
              callId,
              projectId: 'proj-1',
              idempotencyKey: key,
              callType,
              triggerKind: 'property',
              prompt,
              primaryModel: PRIMARY_MODEL,
              retryModel: hasRetry ? RETRY_MODEL : null,
              now: clock,
            })

            // Structural invariants
            expect(countCallRows(propDb, 'proj-1', key)).toBe(1)
            expect(res.attempts.length).toBeGreaterThanOrEqual(1)
            expect(res.attempts.length).toBeLessThanOrEqual(3)
            expect(res.attempts.map((a: BrainCallAttemptRecord) => a.attemptNo)).toEqual(res.attempts.map((_: BrainCallAttemptRecord, i: number) => i + 1))
            expect(['ok', 'insufficient_evidence', 'escalated', 'vetoed']).toContain(res.status)
            expect(readCallRow(propDb, res.callId)?.status).toBe(res.status)
            expect(readAttemptRows(propDb, res.callId)).toHaveLength(res.attempts.length)
            expect(calls.length).toBeLessThanOrEqual(hasRetry ? 2 : 1)
            expect(res.attempts.filter((a: BrainCallAttemptRecord) => a.stage === 'repair').length).toBeLessThanOrEqual(1)
            expect(res.attempts.filter((a: BrainCallAttemptRecord) => a.stage === 'cross_family_retry').length).toBeLessThanOrEqual(
              hasRetry ? 1 : 0,
            )

            if (checkReplay) {
              const replayPort = new FakeBrainPort()
              const replay = await runBrainCall(propDb, propLease, replayPort, {
                projectId: 'proj-1',
                idempotencyKey: key,
                callType,
                triggerKind: 'property',
                prompt,
                primaryModel: PRIMARY_MODEL,
                retryModel: hasRetry ? RETRY_MODEL : null,
              })
              expect(replayPort.invocations).toHaveLength(0)
              expect(replay.replayed).toBe(true)
              expect(replay.status).toBe(res.status)
              expect(countCallRows(propDb, 'proj-1', key)).toBe(1)
            }
          },
        ),
        { numRuns: 40, endOnFailure: true },
      )
    } finally {
      releaseAndClose(propDb, propLease)
    }
  })

  it('CHK-M8-05-e: recovers orphaned pending rows across 0, 1, 2, 3 existing attempts and unfinalized valid/vetoed attempts', async () => {
    const { db, lease } = openFixtureStore()
    try {
      const insertOrphanPending = (
        callId: string,
        key: string,
        prompt: BuiltBrainPrompt,
        attempts: Array<{
          attemptNo: 1 | 2 | 3
          stage: 'primary' | 'repair' | 'cross_family_retry'
          modelSpec: BrainModelSpec
          outcome: 'valid' | 'invalid_output' | 'provider_error' | 'vetoed'
          rawOutput: string | null
          errorDetail: string | null
        }>,
      ): void => {
        db.prepare(
          `INSERT INTO brain_calls (
            call_id, project_id, idempotency_key, call_type, trigger_kind, trigger_version,
            task_id, status, escalation_reason, input_hash, prefix_hash, card_versions_json,
            memory_query_ids_json, final_output_hash, final_output_json, vetoes_json, started_at, ended_at
          ) VALUES (?, 'proj-1', ?, 'plan', 'orphan.resume', 1, NULL, 'pending', NULL, ?, ?, ?, '[]', NULL, NULL, '[]', '2026-12-23T00:00:00.000Z', NULL)`,
        ).run(callId, key, prompt.inputHash, prompt.prefixHash, JSON.stringify(prompt.cardVersions))

        const insertAttempt = db.prepare(
          `INSERT INTO brain_call_attempts (
            id, call_id, attempt_no, stage, provider, model, model_family, cli_version,
            outcome, raw_output, output_hash, error_detail, started_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-23T00:00:01.000Z', '2026-12-23T00:00:02.000Z')`,
        )
        for (const a of attempts) {
          insertAttempt.run(
            `${callId}-att-${a.attemptNo}`,
            callId,
            a.attemptNo,
            a.stage,
            a.modelSpec.provider,
            a.modelSpec.model,
            a.modelSpec.family,
            a.modelSpec.cliVersion,
            a.outcome,
            a.rawOutput,
            a.rawOutput === null ? null : sha256Lf(a.rawOutput),
            a.errorDetail,
          )
        }
      }

      // Case 1: 0 existing attempts -> runs primary (1 invoke)
      {
        const prompt = makePrompt('plan', { case: '0-attempts' })
        const key = deriveBrainIdempotencyKey({ projectId: 'proj-1', callType: 'plan', triggerKind: 'resume', targetKey: '0' })
        insertOrphanPending('orphan-0', key, prompt, [])
        const port = new FakeBrainPort([{ ok: true, rawOutput: JSON.stringify(makeValidOutput('plan', 'orphan-0')) }])
        const res = await runBrainCall(db, lease, port, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'plan',
          triggerKind: 'resume',
          prompt,
          primaryModel: PRIMARY_MODEL,
          retryModel: RETRY_MODEL,
          now: makeClock(),
        })
        expect(port.invocations).toHaveLength(1)
        expect(res.callId).toBe('orphan-0')
        expect(res.replayed).toBe(false)
        expect(res.status).toBe('ok')
        expect(res.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([[1, 'primary', 'valid']])
        expect(countCallRows(db, 'proj-1', key)).toBe(1)
      }

      // Case 2a: 1 existing attempt (primary invalid_output, repairable) -> 0 invokes, repairs to attempt 2
      {
        const prompt = makePrompt('plan', { case: '1-invalid-repairable' })
        const key = deriveBrainIdempotencyKey({ projectId: 'proj-1', callType: 'plan', triggerKind: 'resume', targetKey: '1a' })
        const fenced = `\`\`\`json\n${JSON.stringify(makeValidOutput('plan', 'orphan-1a'))}\n\`\`\``
        insertOrphanPending('orphan-1a', key, prompt, [
          { attemptNo: 1, stage: 'primary', modelSpec: PRIMARY_MODEL, outcome: 'invalid_output', rawOutput: fenced, errorDetail: 'invalid' },
        ])
        const port = new FakeBrainPort()
        const res = await runBrainCall(db, lease, port, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'plan',
          triggerKind: 'resume',
          prompt,
          primaryModel: PRIMARY_MODEL,
          retryModel: RETRY_MODEL,
          now: makeClock(),
        })
        expect(port.invocations).toHaveLength(0)
        expect(res.callId).toBe('orphan-1a')
        expect(res.status).toBe('ok')
        expect(res.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([
          [1, 'primary', 'invalid_output'],
          [2, 'repair', 'valid'],
        ])
        expect(countCallRows(db, 'proj-1', key)).toBe(1)
      }

      // Case 2b: 1 existing attempt (primary invalid_output, unrepairable) -> repair fails + cross_family_retry (1 invoke)
      {
        const prompt = makePrompt('plan', { case: '1-invalid-unrepairable' })
        const key = deriveBrainIdempotencyKey({ projectId: 'proj-1', callType: 'plan', triggerKind: 'resume', targetKey: '1b' })
        insertOrphanPending('orphan-1b', key, prompt, [
          { attemptNo: 1, stage: 'primary', modelSpec: PRIMARY_MODEL, outcome: 'invalid_output', rawOutput: 'bad', errorDetail: 'invalid' },
        ])
        const port = new FakeBrainPort([{ ok: true, rawOutput: JSON.stringify(makeValidOutput('plan', 'orphan-1b')) }])
        const res = await runBrainCall(db, lease, port, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'plan',
          triggerKind: 'resume',
          prompt,
          primaryModel: PRIMARY_MODEL,
          retryModel: RETRY_MODEL,
          now: makeClock(),
        })
        expect(port.invocations).toHaveLength(1)
        expect(port.invocations[0]?.model).toEqual(RETRY_MODEL)
        expect(res.callId).toBe('orphan-1b')
        expect(res.status).toBe('ok')
        expect(res.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([
          [1, 'primary', 'invalid_output'],
          [2, 'repair', 'invalid_output'],
          [3, 'cross_family_retry', 'valid'],
        ])
        expect(countCallRows(db, 'proj-1', key)).toBe(1)
      }

      // Case 3: 1 existing attempt (primary provider_error) -> cross_family_retry at attempt 2 (1 invoke)
      {
        const prompt = makePrompt('plan', { case: '1-provider-error' })
        const key = deriveBrainIdempotencyKey({ projectId: 'proj-1', callType: 'plan', triggerKind: 'resume', targetKey: '1c' })
        insertOrphanPending('orphan-1c', key, prompt, [
          { attemptNo: 1, stage: 'primary', modelSpec: PRIMARY_MODEL, outcome: 'provider_error', rawOutput: null, errorDetail: '503' },
        ])
        const port = new FakeBrainPort([{ ok: true, rawOutput: JSON.stringify(makeValidOutput('plan', 'orphan-1c')) }])
        const res = await runBrainCall(db, lease, port, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'plan',
          triggerKind: 'resume',
          prompt,
          primaryModel: PRIMARY_MODEL,
          retryModel: RETRY_MODEL,
          now: makeClock(),
        })
        expect(port.invocations).toHaveLength(1)
        expect(port.invocations[0]?.model).toEqual(RETRY_MODEL)
        expect(res.callId).toBe('orphan-1c')
        expect(res.status).toBe('ok')
        expect(res.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([
          [1, 'primary', 'provider_error'],
          [2, 'cross_family_retry', 'valid'],
        ])
        expect(countCallRows(db, 'proj-1', key)).toBe(1)
      }

      // Case 4: 2 existing attempts (primary + failed repair) -> cross_family_retry at attempt 3 (1 invoke)
      {
        const prompt = makePrompt('plan', { case: '2-failed-repair' })
        const key = deriveBrainIdempotencyKey({ projectId: 'proj-1', callType: 'plan', triggerKind: 'resume', targetKey: '2a' })
        insertOrphanPending('orphan-2a', key, prompt, [
          { attemptNo: 1, stage: 'primary', modelSpec: PRIMARY_MODEL, outcome: 'invalid_output', rawOutput: 'bad', errorDetail: 'invalid' },
          { attemptNo: 2, stage: 'repair', modelSpec: PRIMARY_MODEL, outcome: 'invalid_output', rawOutput: null, errorDetail: 'unrepairable' },
        ])
        const port = new FakeBrainPort([{ ok: true, rawOutput: JSON.stringify(makeValidOutput('plan', 'orphan-2a')) }])
        const res = await runBrainCall(db, lease, port, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'plan',
          triggerKind: 'resume',
          prompt,
          primaryModel: PRIMARY_MODEL,
          retryModel: RETRY_MODEL,
          now: makeClock(),
        })
        expect(port.invocations).toHaveLength(1)
        expect(port.invocations[0]?.model).toEqual(RETRY_MODEL)
        expect(res.callId).toBe('orphan-2a')
        expect(res.status).toBe('ok')
        expect(res.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([
          [1, 'primary', 'invalid_output'],
          [2, 'repair', 'invalid_output'],
          [3, 'cross_family_retry', 'valid'],
        ])
        expect(countCallRows(db, 'proj-1', key)).toBe(1)
      }

      // Case 5: 2 existing attempts (primary + failed cross_family_retry) -> 0 invokes, finalizes escalated
      {
        const prompt = makePrompt('plan', { case: '2-failed-retry' })
        const key = deriveBrainIdempotencyKey({ projectId: 'proj-1', callType: 'plan', triggerKind: 'resume', targetKey: '2b' })
        insertOrphanPending('orphan-2b', key, prompt, [
          { attemptNo: 1, stage: 'primary', modelSpec: PRIMARY_MODEL, outcome: 'provider_error', rawOutput: null, errorDetail: '503' },
          { attemptNo: 2, stage: 'cross_family_retry', modelSpec: RETRY_MODEL, outcome: 'provider_error', rawOutput: null, errorDetail: '503' },
        ])
        const port = new FakeBrainPort()
        const res = await runBrainCall(db, lease, port, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'plan',
          triggerKind: 'resume',
          prompt,
          primaryModel: PRIMARY_MODEL,
          retryModel: RETRY_MODEL,
          now: makeClock(),
        })
        expect(port.invocations).toHaveLength(0)
        expect(res.callId).toBe('orphan-2b')
        expect(res.status).toBe('escalated')
        expect(res.escalationReason).toBe('brain-unavailable')
        expect(res.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([
          [1, 'primary', 'provider_error'],
          [2, 'cross_family_retry', 'provider_error'],
        ])
        expect(countCallRows(db, 'proj-1', key)).toBe(1)
      }

      // Case 6: 3 existing attempts -> 0 invokes, finalizes escalated without exceeding 3
      {
        const prompt = makePrompt('plan', { case: '3-attempts' })
        const key = deriveBrainIdempotencyKey({ projectId: 'proj-1', callType: 'plan', triggerKind: 'resume', targetKey: '3' })
        insertOrphanPending('orphan-3', key, prompt, [
          { attemptNo: 1, stage: 'primary', modelSpec: PRIMARY_MODEL, outcome: 'invalid_output', rawOutput: 'bad', errorDetail: 'invalid' },
          { attemptNo: 2, stage: 'repair', modelSpec: PRIMARY_MODEL, outcome: 'invalid_output', rawOutput: null, errorDetail: 'unrepairable' },
          { attemptNo: 3, stage: 'cross_family_retry', modelSpec: RETRY_MODEL, outcome: 'invalid_output', rawOutput: 'still bad', errorDetail: 'invalid' },
        ])
        const port = new FakeBrainPort()
        const res = await runBrainCall(db, lease, port, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'plan',
          triggerKind: 'resume',
          prompt,
          primaryModel: PRIMARY_MODEL,
          retryModel: RETRY_MODEL,
          now: makeClock(),
        })
        expect(port.invocations).toHaveLength(0)
        expect(res.callId).toBe('orphan-3')
        expect(res.status).toBe('escalated')
        expect(res.escalationReason).toBe('brain-recovery-exhausted')
        expect(res.attempts).toHaveLength(3)
        expect(countCallRows(db, 'proj-1', key)).toBe(1)
      }

      // Case 7: existing valid attempt while call row is still pending -> 0 invokes, finalizes directly
      {
        const prompt = makePrompt('plan', { case: 'pending-with-valid' })
        const key = deriveBrainIdempotencyKey({ projectId: 'proj-1', callType: 'plan', triggerKind: 'resume', targetKey: 'valid' })
        const validOut = makeValidOutput('plan', 'orphan-valid')
        insertOrphanPending('orphan-valid', key, prompt, [
          { attemptNo: 1, stage: 'primary', modelSpec: PRIMARY_MODEL, outcome: 'valid', rawOutput: JSON.stringify(validOut), errorDetail: null },
        ])
        const port = new FakeBrainPort()
        const res = await runBrainCall(db, lease, port, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'plan',
          triggerKind: 'resume',
          prompt,
          primaryModel: PRIMARY_MODEL,
          now: makeClock(),
        })
        expect(port.invocations).toHaveLength(0)
        expect(res.callId).toBe('orphan-valid')
        expect(res.replayed).toBe(false)
        expect(res.status).toBe('ok')
        expect(res.finalOutput).toEqual(validOut)
        expect(res.attempts.map((a: BrainCallAttemptRecord) => [a.attemptNo, a.stage, a.outcome])).toEqual([[1, 'primary', 'valid']])
        expect(countCallRows(db, 'proj-1', key)).toBe(1)
      }

      // Case 8: existing vetoed attempt while call row is still pending -> 0 invokes, finalizes vetoed with exact vetoes
      {
        const prompt = makePrompt('plan', { case: 'pending-with-vetoed' })
        const key = deriveBrainIdempotencyKey({ projectId: 'proj-1', callType: 'plan', triggerKind: 'resume', targetKey: 'vetoed' })
        const vetoOut = makeVetoedPlanOutput('orphan-vetoed')
        insertOrphanPending('orphan-vetoed', key, prompt, [
          { attemptNo: 1, stage: 'primary', modelSpec: PRIMARY_MODEL, outcome: 'vetoed', rawOutput: JSON.stringify(vetoOut), errorDetail: null },
        ])
        const port = new FakeBrainPort()
        const res = await runBrainCall(db, lease, port, {
          projectId: 'proj-1',
          idempotencyKey: key,
          callType: 'plan',
          triggerKind: 'resume',
          prompt,
          primaryModel: PRIMARY_MODEL,
          now: makeClock(),
        })
        expect(port.invocations).toHaveLength(0)
        expect(res.callId).toBe('orphan-vetoed')
        expect(res.replayed).toBe(false)
        expect(res.status).toBe('vetoed')
        expect(res.vetoes).toEqual(['forbidden-path', 'missing-evidence'])
        expect(res.finalOutput?.policy_check).toEqual({
          allowed: false,
          vetoes: ['forbidden-path', 'missing-evidence'],
        })
        expect(readCallRow(db, 'orphan-vetoed')?.vetoes_json).toBe(
          JSON.stringify(['forbidden-path', 'missing-evidence']),
        )
        expect(countCallRows(db, 'proj-1', key)).toBe(1)
      }
    } finally {
      releaseAndClose(db, lease)
    }
  })
})
