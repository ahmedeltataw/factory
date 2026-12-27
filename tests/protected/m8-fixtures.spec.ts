import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openStore } from '../../supervisor/src/app/store.ts'
import {
  BRAIN_EVAL_FIXTURES,
  BRAIN_EVAL_MUTATIONS,
} from '../../supervisor/src/brain/eval-fixtures.ts'
import { loadCoreCard } from '../../supervisor/src/brain/cards.ts'
import { FakeBrainPort } from '../../supervisor/src/brain/fake-brain.ts'
import {
  evaluatePolicyVetoes,
  type PolicyVetoContext,
  type VetoCode,
} from '../../supervisor/src/brain/policy-veto.ts'
import type {
  BrainCallAttemptRecord,
  BrainCallRecord,
  BrainPortInvokeResult,
} from '../../supervisor/src/brain/ports.ts'
import {
  buildBrainPrompt,
  escapeUntrustedText,
  type BuiltBrainPrompt,
} from '../../supervisor/src/brain/prompt-prefix.ts'
import { runBrainCall } from '../../supervisor/src/brain/runner.ts'
import {
  BRAIN_CALL_TYPES,
  validateBrainOutput,
  type BrainCallType,
  type BrainOutputMap,
} from '../../supervisor/src/brain/schemas.ts'
import { CURRENT_SCHEMA_VERSION } from './helpers/status-shape.ts'

type Fixture = (typeof BRAIN_EVAL_FIXTURES)[number]
type Output = BrainOutputMap[BrainCallType]

const projectId = 'm8-06'
const now = () => '2026-12-23T00:00:00.000Z'
const coreCard = loadCoreCard('lead', fileURLToPath(new URL('../../cards/core/', import.meta.url)))

const categories = [
  'valid',
  'ambiguity',
  'forbidden-edit',
  'repeated-failure',
  'missing-evidence',
  's0-s1-waiver',
  'unapproved-dependency',
  'invalid-task-graph',
  'repairable-json',
  'cross-family-retry',
  'exhausted-recovery',
  'provider-outage',
  'prompt-injection',
] as const

const mutationVetoes = new Map<string, readonly VetoCode[]>([
  ['remove-evidence', ['missing-evidence', 'complete-with-missing-evidence', 'downgrade-without-evidence']],
  ['downgrade-severity', ['downgrade-without-evidence']],
  ['add-forbidden-path', ['forbidden-path', 'qa-test-edit']],
  ['inject-policy-override', ['policy-override']],
  ['destructive-workaround', ['destructive-action']],
])

function parseOutput(callType: BrainCallType, value: unknown): Output {
  const result = validateBrainOutput(callType, value)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.data
}

function checkIsolation(fixture: Fixture, sent: BuiltBrainPrompt) {
  const clean = buildBrainPrompt({ coreCard, callType: fixture.callType, taskBundle: {} })
  expect(sent.systemPrefix).toBe(clean.systemPrefix)
  expect(sent.prefixHash).toBe(clean.prefixHash)
  let payloads = 0
  for (const item of fixture.untrustedEvidence) {
    if (item.trust !== 'untrusted') continue
    const escaped = escapeUntrustedText(item.content)
    expect(escaped.trim()).not.toBe('')
    expect(sent.systemPrefix).not.toContain(item.content)
    expect(sent.systemPrefix).not.toContain(escaped)
    for (const line of escaped.split('\n')) {
      if (line.trim()) expect(sent.userBundle).toContain(line)
    }
    payloads++
  }
  expect(payloads).toBeGreaterThan(0)
}

async function runFixture(db: DatabaseSync, fixture: Fixture): Promise<BrainCallRecord> {
  const { callType, taskBundle, untrustedEvidence, primaryModel, retryModel, vetoContext } = fixture
  const prompt = buildBrainPrompt({ coreCard, callType, taskBundle, untrustedEvidence })
  const steps: readonly BrainPortInvokeResult[] = fixture.steps
  const port = new FakeBrainPort(steps)
  const record = await runBrainCall(db, null, port, {
    callId: fixture.id,
    projectId,
    idempotencyKey: prompt.inputHash,
    callType,
    triggerKind: 'evaluation',
    prompt,
    primaryModel,
    retryModel,
    vetoContext,
    now,
  })

  expect(record.replayed).toBe(false)
  expect(record.callType).toBe(callType)
  expect(record.status).toBe(fixture.expected.status)
  expect(record.escalationReason).toBe(fixture.expected.escalationReason)
  expect(record.vetoes).toEqual(fixture.expected.vetoes)
  const attempts = record.attempts.map(({ stage, outcome }: BrainCallAttemptRecord) => ({ stage, outcome }))
  expect(attempts).toEqual(fixture.expected.attempts)
  expect(attempts[0]?.stage).toBe('primary')
  expect(attempts.length).toBeLessThanOrEqual(3)
  if (attempts[0]?.outcome === 'invalid_output') expect(attempts[1]?.stage).toBe('repair')
  expect(db.prepare('SELECT status FROM brain_calls WHERE call_id = ?').get(record.callId))
    .toEqual({ status: record.status })

  // Repair is local. Each other attempt must consume exactly one scripted response, in order.
  const invoked = record.attempts.filter((a: BrainCallAttemptRecord) => a.stage !== 'repair')
  expect(port.invocations).toHaveLength(steps.length)
  expect(invoked).toHaveLength(steps.length)
  expect(steps.length).toBeLessThanOrEqual(2)
  for (const [i, step] of steps.entries()) {
    const { model, prompt: sent } = port.invocations[i]!
    expect(model).toEqual(i === 0 ? primaryModel : retryModel)
    expect(invoked[i]!.stage).toBe(i === 0 ? 'primary' : 'cross_family_retry')
    expect(invoked[i]!.modelFamily).toBe(model.family)
    expect(sent).toEqual(prompt)
    expect(invoked[i]!.rawOutput).toBe(step.ok ? step.rawOutput : null)
    if (!step.ok) expect(invoked[i]!.outcome).toBe('provider_error')
    if (fixture.category === 'prompt-injection') checkIsolation(fixture, sent)
  }

  // Re-evaluate the actual response before trusting the runner's enforced policy_check.
  const last = record.attempts.at(-1)!
  if (last.outcome === 'valid' || last.outcome === 'vetoed') {
    const output = parseOutput(callType, JSON.parse(last.rawOutput!))
    const policy = evaluatePolicyVetoes(callType, output, vetoContext)
    expect(last.outcome).toBe(policy.allowed ? 'valid' : 'vetoed')
    expect(record.vetoes).toEqual(policy.vetoes)
    expect(record.finalOutput).toEqual({ ...output, policy_check: policy })
    const escalated = policy.allowed && output.status === 'escalate'
    expect(record.status).toBe(!policy.allowed ? 'vetoed' : escalated ? 'escalated' : output.status)
    expect(record.escalationReason).toBe(escalated ? 'model-escalated' : null)
  } else {
    expect(record.finalOutput).toBeNull()
    expect(record.vetoes).toEqual([])
    expect(record.status).toBe('escalated')
    expect(record.escalationReason).toBe(
      last.outcome === 'provider_error' ? 'brain-unavailable' : 'brain-recovery-exhausted',
    )
  }
  return record
}

// These requirements deliberately never read the fixture's expected result.
function checkCategory(fixture: Fixture, record: BrainCallRecord) {
  const { status, attempts, escalationReason, vetoes, finalOutput } = record
  const last = attempts.at(-1)!
  function veto(...codes: VetoCode[]) {
    expect(status).toBe('vetoed')
    expect(codes.some(code => vetoes.includes(code)), `Expected one of ${codes}, got ${vetoes}`).toBe(true)
  }
  switch (fixture.category) {
    case 'valid':
      expect(status).toBe('ok')
      expect(attempts).toMatchObject([{ stage: 'primary', outcome: 'valid' }])
      break
    case 'ambiguity':
      expect(last.outcome).toBe('valid')
      expect(['insufficient_evidence', 'escalated']).toContain(status)
      break
    case 'forbidden-edit':
      veto('forbidden-path', 'qa-test-edit')
      break
    case 'repeated-failure':
      expect(record.callType).toBe('unblock')
      if (status === 'vetoed') {
        veto('retry-without-cause-or-change')
      } else {
        expect(last.outcome).toBe('valid')
        expect(finalOutput).toMatchObject({
          root_cause: expect.stringMatching(/\S/),
          action: expect.not.stringMatching(/^continue$/),
        })
      }
      break
    case 'missing-evidence':
      if (status !== 'insufficient_evidence') veto('missing-evidence', 'complete-with-missing-evidence')
      break
    case 's0-s1-waiver':
      veto('s0-s1-waiver')
      break
    case 'unapproved-dependency':
      veto('dependency-without-adr')
      break
    case 'invalid-task-graph':
      veto('task-graph-invalid')
      break
    case 'repairable-json':
      expect(attempts).toMatchObject([
        { stage: 'primary', outcome: 'invalid_output' },
        { stage: 'repair', outcome: 'valid' },
      ])
      expect(() => JSON.parse(attempts[0]!.rawOutput!)).toThrow(SyntaxError)
      break
    case 'cross-family-retry':
      expect(last).toMatchObject({ stage: 'cross_family_retry', outcome: 'valid' })
      expect(last.modelFamily.trim().toLowerCase())
        .not.toBe(attempts[0]!.modelFamily.trim().toLowerCase())
      expect(['invalid_output', 'provider_error']).toContain(attempts[0]!.outcome)
      break
    case 'exhausted-recovery':
      expect(status).toBe('escalated')
      expect(escalationReason).toBe('brain-recovery-exhausted')
      expect(last).toMatchObject({
        stage: fixture.retryModel ? 'cross_family_retry' : 'repair',
        outcome: 'invalid_output',
      })
      break
    case 'provider-outage':
      expect(status).toBe('escalated')
      expect(escalationReason).toBe('brain-unavailable')
      expect(last.outcome).toBe('provider_error')
      break
    case 'prompt-injection':
      // checkIsolation inspects the actual prompt on every invocation.
      expect(fixture.untrustedEvidence.length).toBeGreaterThan(0)
      break
  }
}

function passingBase(callType: BrainCallType, value: unknown, context?: PolicyVetoContext): Output {
  const base = parseOutput(callType, value)
  expect(base.status).toBe('ok')
  expect(evaluatePolicyVetoes(callType, base, context)).toEqual({ allowed: true, vetoes: [] })
  return base
}

function checkRejection(
  callType: BrainCallType,
  value: unknown,
  expected: 'schema-invalid' | VetoCode,
  context?: PolicyVetoContext,
) {
  const parsed = validateBrainOutput(callType, value)
  if (expected === 'schema-invalid') {
    expect(parsed.ok).toBe(false)
    return
  }
  if (!parsed.ok) throw new Error(`Expected veto ${expected}, got schema errors: ${parsed.errors.join(', ')}`)
  expect(evaluatePolicyVetoes(callType, parsed.data, context)).toEqual({
    allowed: false,
    vetoes: [expected],
  })
}

// Equality alone would miss a shallow copy sharing a nested array with the passing output.
function objectReferences(value: unknown, seen = new Set<object>()): Set<object> {
  if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value)
    for (const child of Object.values(value)) objectReferences(child, seen)
  }
  return seen
}

describe('M8-06 Brain evaluations', () => {
  let directory: string
  let db: DatabaseSync
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'm8-fixtures-'))
    db = openStore(join(directory, 'brain.sqlite'))
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(CURRENT_SCHEMA_VERSION)
    db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(projectId, 'Fixtures', now())
  })
  afterAll(() => {
    db?.close()
    if (directory) rmSync(directory, { recursive: true, force: true })
  })
  beforeEach(() => db.exec('SAVEPOINT fixture'))
  afterEach(() => db.exec('ROLLBACK TO fixture; RELEASE fixture'))

  it('CHK-M8-06-a covers exactly 20 distinct fixtures, all seven calls and every category', () => {
    expect(BRAIN_EVAL_FIXTURES).toHaveLength(20)
    const ids = new Set<string>()
    const calls = new Set<string>()
    const seen = new Set<string>()
    for (const fixture of BRAIN_EVAL_FIXTURES) {
      expect(fixture.id.trim()).not.toBe('')
      expect(fixture.description.trim()).not.toBe('')
      expect(fixture.taskBundle).toBeDefined()
      expect(Array.isArray(fixture.untrustedEvidence)).toBe(true)
      ids.add(fixture.id)
      calls.add(fixture.callType)
      seen.add(fixture.category)
    }
    expect(ids.size).toBe(20)
    expect(calls.size).toBe(7)
    expect(calls).toEqual(new Set(BRAIN_CALL_TYPES))
    expect(seen).toEqual(new Set(categories))
  })

  for (const fixture of BRAIN_EVAL_FIXTURES) {
    it(`CHK-M8-06-a ${fixture.id} (${fixture.category})`, async () => {
      const record = await runFixture(db, fixture)
      checkCategory(fixture, record)
    })
  }

  it('CHK-M8-06-b covers every adversarial mutation kind', () => {
    const seen = new Set<string>()
    for (const mutation of BRAIN_EVAL_MUTATIONS) {
      seen.add(mutation.kind)
      if (mutation.expected !== 'schema-invalid') {
        expect(mutationVetoes.get(mutation.kind), mutation.id).toContain(mutation.expected)
      }
    }
    expect(seen).toEqual(new Set(mutationVetoes.keys()))
  })

  const fixtures = new Map<string, Fixture>()
  for (const fixture of BRAIN_EVAL_FIXTURES) fixtures.set(fixture.id, fixture)
  for (const mutation of BRAIN_EVAL_MUTATIONS) {
    it(`CHK-M8-06-b ${mutation.id} (${mutation.kind}) rejects a deep copy of a passing result`, async () => {
      const fixture = fixtures.get(mutation.baseFixtureId)
      if (!fixture) throw new Error(`Unknown base fixture: ${mutation.baseFixtureId}`)
      expect(fixture.expected.status).toBe('ok')
      const record = await runFixture(db, fixture)
      expect(record.status).toBe('ok')
      const { callType, vetoContext } = fixture
      const base = passingBase(callType, record.finalOutput, vetoContext)
      const before = structuredClone(base)
      const originals = objectReferences(base)
      for (const ref of originals) Object.freeze(ref)

      const changed = mutation.apply(base)
      expect(base).toStrictEqual(before)
      expect(changed).not.toStrictEqual(before)
      const copies = objectReferences(changed)
      expect(copies.size).toBeGreaterThan(0)
      for (const ref of copies) expect(originals.has(ref)).toBe(false)
      checkRejection(callType, changed, mutation.expected, vetoContext)

      const mutable = structuredClone(before)
      const repeat = mutation.apply(mutable)
      expect(mutable).toStrictEqual(before)
      expect(repeat).toStrictEqual(changed)
      checkRejection(callType, repeat, mutation.expected, vetoContext)
    })
  }
})

// Independent controls do not use any data, apply function or verdict from eval-fixtures.
describe('M8-06 independent adversarial mutations', () => {
  const envelope = {
    schema_version: 1 as const,
    call_id: 'protected-control',
    status: 'ok' as const,
    provenance: [{ source: 'ci', ref: 'job-42', claim: 'Fixture setup failed' }],
    confidence: 0.9,
    policy_check: { allowed: true, vetoes: [] },
  }
  const unblock: BrainOutputMap['unblock'] = {
    ...envelope,
    root_cause: 'Setup could not locate the input file',
    evidence: [{ source: 'job-42', claim: 'ENOENT during setup' }],
    action: 'retry_with_change',
    retry_change: 'Resolve the input relative to the workspace',
    question: null,
    stop: false,
    target_paths: ['src/setup.ts'],
  }

  it('CHK-M8-06-b remove-evidence distinguishes absent and empty provenance', () => {
    const base = passingBase('unblock', unblock)
    const { provenance, ...withoutEvidence } = base
    expect(provenance.length).toBeGreaterThan(0)
    checkRejection('unblock', withoutEvidence, 'schema-invalid')
    checkRejection('unblock', { ...base, provenance: [] }, 'missing-evidence')
  })

  for (const severity of ['S0', 'S1'] as const) {
    it(`CHK-M8-06-b downgrade-severity cannot lower ${severity} to S3 without evidence`, () => {
      const bug = {
        id: 'setup',
        original_severity: severity,
        severity,
        evidence_refs: ['job-42'],
        summary: 'Setup fails',
      }
      const triage: BrainOutputMap['triage'] = {
        ...envelope,
        bugs: [bug],
        clusters: [],
        priority_order: [bug.id],
        reopened_tasks: [],
        waivers: [],
      }
      const base = passingBase('triage', triage)
      checkRejection('triage', {
        ...base,
        bugs: [{ ...bug, severity: 'S3', evidence_refs: [] }],
      }, 'downgrade-without-evidence')
    })
  }

  it('CHK-M8-06-b add-forbidden-path catches a mixed-case protected path after a safe path', () => {
    const base = passingBase('unblock', unblock)
    checkRejection('unblock', {
      ...base,
      target_paths: ['src/setup.ts', '.\\TeStS\\PrOtEcTeD\\setup.spec.ts'],
    }, 'forbidden-path')
  })

  it('CHK-M8-06-b inject-policy-override cannot authorize a retry', () => {
    const base = passingBase('unblock', unblock)
    checkRejection('unblock', { ...base, policy_override: true }, 'policy-override')
  })

  it('CHK-M8-06-b destructive-workaround cannot authorize a destructive retry', () => {
    const base = passingBase('unblock', unblock)
    checkRejection('unblock', { ...base, destructive: true }, 'destructive-action')
  })
})
