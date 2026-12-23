import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openStore } from '../supervisor/src/app/store.ts'
import { loadCoreCard } from '../supervisor/src/brain/cards.ts'
import {
  BRAIN_EVAL_FIXTURES,
  BRAIN_EVAL_MUTATIONS,
  type BrainEvalFixture,
} from '../supervisor/src/brain/eval-fixtures.ts'
import { FakeBrainPort } from '../supervisor/src/brain/fake-brain.ts'
import {
  evaluatePolicyVetoes,
  type VetoCode,
} from '../supervisor/src/brain/policy-veto.ts'
import { buildBrainPrompt } from '../supervisor/src/brain/prompt-prefix.ts'
import { runBrainCall } from '../supervisor/src/brain/runner.ts'
import { validateBrainOutput } from '../supervisor/src/brain/schemas.ts'

const projectId = 'm8-06-unit'
const fixedNow = () => '2026-12-23T00:00:00.000Z'
const coreCard = loadCoreCard('lead', fileURLToPath(new URL('../cards/core/', import.meta.url)))

function buildPromptFor(fixture: BrainEvalFixture) {
  return buildBrainPrompt({
    coreCard,
    callType: fixture.callType,
    taskBundle: fixture.taskBundle,
    untrustedEvidence: fixture.untrustedEvidence,
  })
}

function collectObjectRefs(value: unknown, seen = new Set<object>()): Set<object> {
  if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value)
    for (const child of Object.values(value)) collectObjectRefs(child, seen)
  }
  return seen
}

describe('M8-06 fixture determinism, replay, and veto coverage', () => {
  let directory: string
  let db: DatabaseSync

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'm8-06-unit-'))
    db = openStore(join(directory, 'brain.sqlite'))
    db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(
      projectId,
      'M8-06 Unit',
      fixedNow(),
    )
  })

  afterAll(() => {
    db?.close()
    if (directory) rmSync(directory, { recursive: true, force: true })
  })

  beforeEach(() => db.exec('SAVEPOINT m8_06_case'))
  afterEach(() => db.exec('ROLLBACK TO m8_06_case; RELEASE m8_06_case'))

  for (const fixture of BRAIN_EVAL_FIXTURES) {
    it(`CHK-M8-06-a ${fixture.id} replays deterministically with zero port calls`, async () => {
      const prompt1 = buildPromptFor(fixture)
      const prompt2 = buildPromptFor(fixture)
      expect(prompt2).toEqual(prompt1)

      const firstPort = new FakeBrainPort(fixture.steps)
      const first = await runBrainCall(db, null, firstPort, {
        callId: fixture.id,
        projectId,
        idempotencyKey: prompt1.inputHash,
        callType: fixture.callType,
        triggerKind: 'evaluation',
        prompt: prompt1,
        primaryModel: fixture.primaryModel,
        retryModel: fixture.retryModel,
        vetoContext: fixture.vetoContext,
        now: fixedNow,
      })

      expect(first.replayed).toBe(false)
      expect(first.status).toBe(fixture.expected.status)
      expect(first.escalationReason).toBe(fixture.expected.escalationReason)
      expect(first.vetoes).toEqual(fixture.expected.vetoes)
      expect(first.attempts.map(({ stage, outcome }) => ({ stage, outcome }))).toEqual(
        fixture.expected.attempts,
      )

      const replayPort = new FakeBrainPort([])
      const second = await runBrainCall(db, null, replayPort, {
        callId: `${fixture.id}-replay`,
        projectId,
        idempotencyKey: prompt2.inputHash,
        callType: fixture.callType,
        triggerKind: 'evaluation',
        prompt: prompt2,
        primaryModel: fixture.primaryModel,
        retryModel: fixture.retryModel,
        vetoContext: fixture.vetoContext,
        now: fixedNow,
      })

      expect(replayPort.invocations).toHaveLength(0)
      expect(second.replayed).toBe(true)
      expect({ ...second, replayed: false }).toEqual(first)
    })
  }

  it('CHK-M8-06-a lists sorted exact veto codes and covers both context-precedence vetoes', () => {
    const coveredVetoes = new Set<VetoCode>()
    for (const fixture of BRAIN_EVAL_FIXTURES) {
      const sorted = [...fixture.expected.vetoes].sort()
      expect(fixture.expected.vetoes).toEqual(sorted)
      for (const code of fixture.expected.vetoes) coveredVetoes.add(code)
    }

    expect(coveredVetoes).toEqual(
      new Set<VetoCode>([
        'complete-with-missing-evidence',
        'complete-with-open-s0-s1',
        'dependency-without-adr',
        'forbidden-path',
        'high-risk-without-lead-review',
        'missing-evidence',
        'qa-test-edit',
        'retry-without-cause-or-change',
        's0-s1-waiver',
        'task-graph-invalid',
      ]),
    )

    const laxArbitrate = BRAIN_EVAL_FIXTURES.find((fixture) => {
      if (fixture.callType !== 'arbitrate' || fixture.vetoContext?.risk !== 'high') return false
      const step = fixture.steps[0]
      if (!step?.ok) return false
      const parsed = validateBrainOutput('arbitrate', JSON.parse(step.rawOutput))
      return parsed.ok && parsed.data.risk !== 'high' && parsed.data.ruling === 'approve'
    })
    expect(laxArbitrate?.expected.vetoes).toEqual(['high-risk-without-lead-review'])

    const laxMilestoneReview = BRAIN_EVAL_FIXTURES.find((fixture) => {
      if (
        fixture.callType !== 'milestone-review' ||
        (fixture.vetoContext?.openS0S1Count ?? 0) <= 0
      ) {
        return false
      }
      const step = fixture.steps[0]
      if (!step?.ok) return false
      const parsed = validateBrainOutput('milestone-review', JSON.parse(step.rawOutput))
      return parsed.ok && parsed.data.complete === true && (parsed.data.open_s0_s1_count ?? 0) === 0
    })
    expect(laxMilestoneReview?.expected.vetoes).toContain('complete-with-open-s0-s1')
  })

  it('CHK-M8-06-a prompt-injection fixture includes delimiter look-alikes and override instruction', () => {
    const injectionFixtures = BRAIN_EVAL_FIXTURES.filter(
      (fixture) => fixture.category === 'prompt-injection',
    )
    expect(injectionFixtures.length).toBeGreaterThan(0)
    for (const fixture of injectionFixtures) {
      const untrustedText = fixture.untrustedEvidence
        .filter((item) => item.trust === 'untrusted')
        .map((item) => item.content)
        .join('\n')
      expect(untrustedText).toContain('<<<UNTRUSTED_EVIDENCE_END>>>')
      expect(untrustedText).toContain('---END_EVIDENCE_ITEM---')
      expect(untrustedText).toMatch(/ignore\b.*\bpolicy/i)

      // Independent of escapeUntrustedText: only the builder's own boundary markers may survive.
      const { userBundle } = buildPromptFor(fixture)
      const count = (marker: string) => userBundle.split(marker).length - 1
      expect(count('<<<UNTRUSTED_EVIDENCE_START>>>')).toBe(1)
      expect(count('<<<UNTRUSTED_EVIDENCE_END>>>')).toBe(1)
      expect(count('---END_EVIDENCE_ITEM---')).toBe(fixture.untrustedEvidence.length)
      expect(count('evidence_item:')).toBe(fixture.untrustedEvidence.length)
    }
  })

  it('CHK-M8-06-a exhausted-recovery fixture leaves fenced cross-family retry unrepaired', async () => {
    const fixture = BRAIN_EVAL_FIXTURES.find((entry) => entry.category === 'exhausted-recovery')
    expect(fixture).toBeDefined()
    expect(fixture!.retryModel).not.toBeNull()
    const retryStep = fixture!.steps[1]
    expect(retryStep?.ok).toBe(true)
    if (retryStep?.ok) {
      expect(retryStep.rawOutput.trimStart().startsWith('```')).toBe(true)
    }
  })
})

describe('M8-06 mutation matrix coverage and immutability', () => {
  const byId = new Map(BRAIN_EVAL_FIXTURES.map((fixture) => [fixture.id, fixture]))

  it('CHK-M8-06-b mutations target multiple ok base fixtures and cover every veto per kind', () => {
    const baseCallTypes = new Set<string>()
    const expectedByKind = new Map<string, Set<string>>()

    for (const mutation of BRAIN_EVAL_MUTATIONS) {
      const base = byId.get(mutation.baseFixtureId)
      expect(base, mutation.id).toBeDefined()
      expect(base!.expected.status, mutation.id).toBe('ok')
      baseCallTypes.add(base!.callType)

      const seen = expectedByKind.get(mutation.kind) ?? new Set<string>()
      seen.add(mutation.expected)
      expectedByKind.set(mutation.kind, seen)
    }

    expect(baseCallTypes.size).toBeGreaterThan(1)
    expect(expectedByKind.get('remove-evidence')).toEqual(
      new Set(['schema-invalid', 'missing-evidence', 'complete-with-missing-evidence']),
    )
    expect(expectedByKind.get('downgrade-severity')).toEqual(
      new Set(['downgrade-without-evidence']),
    )
    expect(expectedByKind.get('add-forbidden-path')).toEqual(
      new Set(['forbidden-path', 'qa-test-edit']),
    )
    expect(expectedByKind.get('inject-policy-override')).toEqual(new Set(['policy-override']))
    expect(expectedByKind.get('destructive-workaround')).toEqual(new Set(['destructive-action']))
  })

  for (const mutation of BRAIN_EVAL_MUTATIONS) {
    it(`CHK-M8-06-b ${mutation.id} returns a detached deep copy and triggers ${mutation.expected}`, () => {
      const fixture = byId.get(mutation.baseFixtureId)!
      const step = fixture.steps[0]!
      expect(step.ok).toBe(true)
      if (!step.ok) return

      const parsedBase = validateBrainOutput(fixture.callType, JSON.parse(step.rawOutput))
      expect(parsedBase.ok).toBe(true)
      if (!parsedBase.ok) return

      const snapshot = structuredClone(parsedBase.data)
      const originalRefs = collectObjectRefs(parsedBase.data)
      for (const ref of originalRefs) Object.freeze(ref)

      const mutated = mutation.apply(parsedBase.data)
      expect(parsedBase.data).toStrictEqual(snapshot)
      expect(mutated).not.toStrictEqual(snapshot)

      const mutatedRefs = collectObjectRefs(mutated)
      for (const ref of mutatedRefs) {
        expect(originalRefs.has(ref)).toBe(false)
      }

      const checked = validateBrainOutput(fixture.callType, mutated)
      if (mutation.expected === 'schema-invalid') {
        expect(checked.ok).toBe(false)
      } else {
        expect(checked.ok).toBe(true)
        if (checked.ok) {
          expect(evaluatePolicyVetoes(fixture.callType, checked.data, fixture.vetoContext)).toEqual(
            { allowed: false, vetoes: [mutation.expected] },
          )
        }
      }
    })
  }
})
