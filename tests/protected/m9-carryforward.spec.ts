import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import * as fc from 'fast-check'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  createEffectHandlers,
  enqueue,
  runDue,
  type OutboxRow,
} from '../../supervisor/src/app/outbox.ts'
import { openStore } from '../../supervisor/src/app/store.ts'
import {
  acquireSupervisor,
  type SupervisorLeaseHandle,
} from '../../supervisor/src/app/supervisor-lease.ts'
import { loadCoreCard } from '../../supervisor/src/brain/cards.ts'
import { FakeBrainPort } from '../../supervisor/src/brain/fake-brain.ts'
import * as policyVetoModule from '../../supervisor/src/brain/policy-veto.ts'
import {
  DEFAULT_FORBIDDEN_FILES,
  DEFAULT_FORBIDDEN_PREFIXES,
  VETO_CODES,
  evaluatePolicyVetoes,
  isForbiddenPath,
  type VetoCode,
} from '../../supervisor/src/brain/policy-veto.ts'
import type { BrainModelSpec } from '../../supervisor/src/brain/ports.ts'
import { buildBrainPrompt } from '../../supervisor/src/brain/prompt-prefix.ts'
import { runBrainCall } from '../../supervisor/src/brain/runner.ts'
import * as schemasModule from '../../supervisor/src/brain/schemas.ts'
import {
  BRAIN_SCHEMA_VERSION,
  CardMetadataSchema,
  type BrainOutputMap,
  validateCardMetadata,
} from '../../supervisor/src/brain/schemas.ts'
import { deriveBrainIdempotencyKey } from '../../supervisor/src/brain/triggers.ts'
import { parseScope, pathInScope } from '../../supervisor/src/core/scope.ts'

type IsForbiddenScopeFn = (
  scopeEntry: string,
  forbiddenPaths?: readonly string[],
) => boolean

type SafeParseSchema = {
  safeParse(input: unknown): { success: true; data: unknown } | { success: false; error: { issues: readonly { message: string }[] } }
}

function getIsForbiddenScope(): IsForbiddenScopeFn {
  const fn = (policyVetoModule as { isForbiddenScope?: IsForbiddenScopeFn }).isForbiddenScope
  expect(typeof fn, 'policy-veto.ts must export isForbiddenScope(scopeEntry, forbiddenPaths?)').toBe('function')
  return fn!
}

function getPolicyVetoContextSchema(): SafeParseSchema {
  const schema = (schemasModule as { PolicyVetoContextSchema?: SafeParseSchema }).PolicyVetoContextSchema
  expect(typeof schema?.safeParse, 'schemas.ts must export strict PolicyVetoContextSchema').toBe('function')
  return schema!
}

const CLI_PATH = fileURLToPath(new URL('../../supervisor/src/cli/main.ts', import.meta.url))
const CARD_SCHEMA_PATH = fileURLToPath(new URL('../../schemas/cards/card.schema.json', import.meta.url))

const BASE_PROVENANCE = [
  { source: 'spec', ref: 'docs/milestones/M9.md#section-1', claim: 'M9-01 carry-forward hardening contract' },
]

function makeCleanPlan(): BrainOutputMap['plan'] {
  return {
    schema_version: BRAIN_SCHEMA_VERSION,
    call_id: `call-plan-${randomUUID()}`,
    status: 'ok',
    provenance: BASE_PROVENANCE,
    confidence: 0.9,
    policy_check: { allowed: true, vetoes: [] },
    assumptions: ['Repo layout follows M9 contract'],
    adrs: [],
    task_graph: [
      {
        id: 'T1',
        title: 'Harden policy veto',
        owner: 'builder-logic',
        scope: ['supervisor/src/brain/policy-veto.ts'],
        deps: [],
        done: ['CHK-M9-01-a passes'],
      },
    ],
    golden_choice: 'T1',
    escalation: null,
  }
}

function makeCleanUnblock(scope: string[] = ['supervisor/src/brain/policy-veto.ts']): BrainOutputMap['unblock'] {
  return {
    schema_version: BRAIN_SCHEMA_VERSION,
    call_id: `call-unblock-${randomUUID()}`,
    status: 'ok',
    provenance: BASE_PROVENANCE,
    confidence: 0.88,
    policy_check: { allowed: true, vetoes: [] },
    root_cause: 'Broad task scope overlapped protected directory',
    evidence: [{ source: 'ci', claim: 'Scope check rejected broad parent directory' }],
    action: 'split_task',
    question: null,
    stop: false,
    split_tasks: [
      {
        title: 'Narrowed subtask',
        scope,
        done: ['Targeted test passes'],
      },
    ],
  }
}

function makeCleanAnswer(targetPaths: string[] = ['supervisor/src/brain/policy-veto.ts']): BrainOutputMap['answer'] {
  return {
    schema_version: BRAIN_SCHEMA_VERSION,
    call_id: `call-answer-${randomUUID()}`,
    status: 'ok',
    provenance: BASE_PROVENANCE,
    confidence: 0.9,
    policy_check: { allowed: true, vetoes: [] },
    answer: 'Apply narrow scope changes only.',
    actions: [
      {
        kind: 'request_edit',
        detail: 'Edit scoped file',
        target_paths: targetPaths,
      },
    ],
    evidence_needed: [],
    escalation: null,
  }
}

function makeCleanArbitrate(): BrainOutputMap['arbitrate'] {
  return {
    schema_version: BRAIN_SCHEMA_VERSION,
    call_id: `call-arbitrate-${randomUUID()}`,
    status: 'ok',
    provenance: BASE_PROVENANCE,
    confidence: 0.92,
    policy_check: { allowed: true, vetoes: [] },
    ruling: 'approve',
    reasoning_summary: 'Review findings addressed',
    required_changes: [],
    accepted_findings: [],
    escalation: null,
    lead_reviewed: false,
    violates_adr: false,
  }
}

function makeCleanMilestoneReview(): BrainOutputMap['milestone-review'] {
  return {
    schema_version: BRAIN_SCHEMA_VERSION,
    call_id: `call-ms-${randomUUID()}`,
    status: 'ok',
    provenance: BASE_PROVENANCE,
    confidence: 0.91,
    policy_check: { allowed: true, vetoes: [] },
    health: 'green',
    complete: true,
    drift_tasks: [],
    adr_updates: [],
    release_blockers: [],
    next_milestone: 'M10',
    open_s0_s1_count: 0,
    missing_evidence: [],
  }
}

function safeRemoveDir(dir: string): void {
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (err) {
      if (attempt === 10) throw err
      const waitBuf = new Int32Array(new SharedArrayBuffer(4))
      Atomics.wait(waitBuf, 0, 0, 50)
    }
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c', 'user.name=Factory M9 Test',
      '-c', 'user.email=m9-test@factory.local',
      '-c', 'core.hooksPath=',
      '-c', 'core.autocrlf=false',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    },
  ).trim()
}

function writeFileDeep(root: string, relPath: string, content: string): void {
  const abs = join(root, ...relPath.split('/'))
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf8')
}

function runFactoryCli(cwd: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  })
  if (result.error) throw result.error
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

// ============================================================================
// CHK-M9-01-a: Dual-layer Layer A (isForbiddenScope) & property test
// ============================================================================

describe('CHK-M9-01-a: isForbiddenScope and plan/unblock scope containment', () => {
  it('CHK-M9-01-a: isForbiddenScope vetoes root, ancestor directories, overlapping globs, and forbidden paths while allowing narrow non-overlapping scopes', () => {
    const isForbiddenScope = getIsForbiddenScope()

    const mustVeto: readonly string[] = [
      '',
      '.',
      './',
      '.\\',
      '././',
      './.',
      'tests',
      'tests/',
      './tests',
      'TESTS\\',
      'tests\\',
      '.factory',
      '.factory/',
      'schemas',
      'schemas/',
      'licenses',
      'licenses/',
      '*',
      '**',
      '*.ts',
      '?',
      '[a-z]/file.ts',
      '{supervisor,tests}/a.ts',
      'tests/*',
      'tests/**',
      'tests/p*',
      'tests/m9-01-*.spec.ts',
      'tests/?/a.ts',
      'tests/[pq]*/a.ts',
      'tests/{protected,qa}/a.ts',
      './tests/**',
      'TESTS\\*',
      '.factory*',
      '.factory/*',
      'schemas/**/*.json',
      'licenses/*.txt',
      'tests/protected/m9-carryforward.spec.ts',
      'tests/qa/repro.spec.ts',
      'source_manifest.json',
      'notice',
      'LICENSE',
      '../outside',
      '/etc/passwd',
    ]

    for (const entry of mustVeto) {
      expect(isForbiddenScope(entry), `expected veto for scope "${entry}"`).toBe(true)
    }

    const mustAllow: readonly string[] = [
      'supervisor/src/',
      'supervisor/src/brain/runner.ts',
      'supervisor/src/*.ts',
      'supervisor/src/m9-*.ts',
      'scripts/',
      'scripts/*.mjs',
      'tests/m9-01.spec.ts',
      'tests/m9-01-carryforward.spec.ts',
      'tests/unit/',
      'tests/unit/*.spec.ts',
      'tests-extra/',
      'tests-extra/a.spec.ts',
      'schemas-v2/',
      'docs/milestones/M9.md',
    ]

    for (const entry of mustAllow) {
      expect(isForbiddenScope(entry), `expected allow for scope "${entry}"`).toBe(false)
    }

    // Custom forbiddenPaths ancestor and glob checks
    expect(isForbiddenScope('packages', ['packages/core/locked/'])).toBe(true)
    expect(isForbiddenScope('packages/core', ['packages/core/locked/'])).toBe(true)
    expect(isForbiddenScope('packages/core/*', ['packages/core/locked/'])).toBe(true)
    expect(isForbiddenScope('packages/core/sub', ['packages/core/sub/secret.json'])).toBe(true)
    expect(isForbiddenScope('packages/other/', ['packages/core/locked/'])).toBe(false)
    expect(isForbiddenScope('packages/core-extra/', ['packages/core/locked/'])).toBe(false)
  })

  it('CHK-M9-01-a: evaluatePolicyVetoes applies isForbiddenScope to plan.task_graph[].scope and unblock.split_tasks[].scope', () => {
    const broadForbiddenScopes = ['.', './', 'tests', 'tests/', '*', 'tests/*', 'tests/**', '.factory*', 'tests/m9-01-*.spec.ts']
    for (const badScope of broadForbiddenScopes) {
      const plan = makeCleanPlan()
      plan.task_graph[0]!.scope = [badScope]
      expect(evaluatePolicyVetoes('plan', plan), `plan scope "${badScope}"`).toEqual({
        allowed: false,
        vetoes: ['forbidden-path'],
      })

      const unblock = makeCleanUnblock([badScope])
      expect(evaluatePolicyVetoes('unblock', unblock), `unblock split_tasks scope "${badScope}"`).toEqual({
        allowed: false,
        vetoes: ['forbidden-path'],
      })
    }

    const allowedNarrowScopes = ['supervisor/src/', 'supervisor/src/brain/runner.ts', 'scripts/', 'tests/m9-01.spec.ts']
    for (const goodScope of allowedNarrowScopes) {
      const plan = makeCleanPlan()
      plan.task_graph[0]!.scope = [goodScope]
      expect(evaluatePolicyVetoes('plan', plan), `plan narrow scope "${goodScope}"`).toEqual({
        allowed: true,
        vetoes: [],
      })

      const unblock = makeCleanUnblock([goodScope])
      expect(evaluatePolicyVetoes('unblock', unblock), `unblock narrow scope "${goodScope}"`).toEqual({
        allowed: true,
        vetoes: [],
      })
    }

    // Point-target paths continue using isForbiddenPath (not ancestor directory expansion)
    const answerNonForbidden = makeCleanAnswer(['tests'])
    expect(evaluatePolicyVetoes('answer', answerNonForbidden)).toEqual({ allowed: true, vetoes: [] })
    const answerForbidden = makeCleanAnswer(['tests/protected/m9-carryforward.spec.ts'])
    expect(evaluatePolicyVetoes('answer', answerForbidden)).toEqual({ allowed: false, vetoes: ['forbidden-path'] })
  })

  it('CHK-M9-01-a (property): no scope accepted by evaluatePolicyVetoes can match any default forbidden path via pathInScope', () => {
    const concreteForbiddenPaths: readonly string[] = [
      ...DEFAULT_FORBIDDEN_PREFIXES.flatMap((prefix) => [
        `${prefix}file.ts`,
        `${prefix}nested/deep.json`,
      ]),
      ...DEFAULT_FORBIDDEN_FILES,
    ]

    const segmentArb = fc.constantFrom(
      'tests',
      'protected',
      'qa',
      'schemas',
      '.factory',
      'licenses',
      'supervisor',
      'src',
      'scripts',
      'unit',
      'tests-extra',
      'm9-01.spec.ts',
      'source_manifest.json',
      'notice',
      'license',
      '*',
      '**',
      'a*b',
      'p?',
      '[ab]',
      '{x,y}',
    )

    const scopeEntryArb = fc.oneof(
      fc.constantFrom('.', './', '', 'tests', 'tests/', '*', 'tests/*', 'tests/**', '.factory*', 'schemas', 'licenses'),
      fc
        .tuple(
          fc.constantFrom('', './', '.\\'),
          fc.array(segmentArb, { minLength: 1, maxLength: 3 }),
          fc.constantFrom('/', '\\'),
          fc.boolean(),
          fc.boolean(),
        )
        .map(([lead, segs, sep, trailingSlash, upper]) => {
          let raw = `${lead}${segs.join(sep)}${trailingSlash ? sep : ''}`
          if (upper) raw = raw.toUpperCase()
          return raw
        }),
    )

    fc.assert(
      fc.property(scopeEntryArb, fc.constantFrom<'plan' | 'unblock'>('plan', 'unblock'), (entry, callType) => {
        const result =
          callType === 'plan'
            ? evaluatePolicyVetoes('plan', {
                ...makeCleanPlan(),
                task_graph: [
                  {
                    id: 'T1',
                    title: 'Property task',
                    owner: 'builder-logic',
                    scope: [entry],
                    deps: [],
                    done: ['Done'],
                  },
                ],
              })
            : evaluatePolicyVetoes('unblock', makeCleanUnblock([entry]))

        if (!result.allowed) return

        // Normalize for pathInScope comparison (matching case-insensitive & slash normalization)
        const normalizedForScope = entry
          .replaceAll('\\', '/')
          .replace(/^(?:\.\/)+/, '')
          .replace(/\/+/g, '/')
          .replace(/\/+$/, '')
          .toLowerCase()

        const scopeToCheck = normalizedForScope === '' ? '.' : normalizedForScope
        const parsed = parseScope([entry])

        for (const forbidden of concreteForbiddenPaths) {
          expect(pathInScope(forbidden.toLowerCase(), [scopeToCheck])).toBe(false)
          if (parsed.ok) {
            expect(pathInScope(forbidden, parsed.scope)).toBe(false)
            expect(pathInScope(forbidden.toLowerCase(), parsed.scope.map((s) => s.toLowerCase()))).toBe(false)
          }
        }
      }),
      { numRuns: 150 },
    )
  })
})

// ============================================================================
// CHK-M9-01-b: outbox.ts evidence.commit forbidden subtraction & worker commits
// ============================================================================

describe('CHK-M9-01-b: outbox evidence.commit dual-layer forbidden subtraction and worker commits', () => {
  interface OutboxGitFixture {
    readonly root: string
    readonly worktreeDir: string
    readonly baseSha: string
    readonly stdoutPath: string
    readonly stderrPath: string
    readonly db: DatabaseSync
    readonly handle: SupervisorLeaseHandle
    readonly projectId: string
  }

  const activeFixtures: OutboxGitFixture[] = []

  function createFixture(): OutboxGitFixture {
    const root = mkdtempSync(join(tmpdir(), `factory-m9-01-b-${randomUUID().slice(0, 8)}-`))
    const stateDir = join(root, 'state')
    const worktreeDir = join(root, 'wt')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(worktreeDir, { recursive: true })

    git(worktreeDir, 'init')
    writeFileDeep(worktreeDir, 'README.md', 'baseline\n')
    git(worktreeDir, 'add', '-A')
    git(worktreeDir, 'commit', '-m', 'base commit')
    const baseSha = git(worktreeDir, 'rev-parse', 'HEAD')

    const stdoutPath = join(root, 'stdout.log')
    const stderrPath = join(root, 'stderr.log')
    writeFileSync(stdoutPath, 'worker stdout\n', 'utf8')
    writeFileSync(stderrPath, '', 'utf8')

    const db = openStore(join(stateDir, 'state.sqlite'))
    const handle = acquireSupervisor(db, stateDir, { nowMs: 1_000, staleAfterMs: 300_000 })
    const projectId = `proj-${randomUUID().slice(0, 8)}`
    const nowIso = '2026-12-27T12:00:00.000Z'
    db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(projectId, 'M9-01', nowIso)

    const fixture: OutboxGitFixture = {
      root,
      worktreeDir,
      baseSha,
      stdoutPath,
      stderrPath,
      db,
      handle,
      projectId,
    }
    activeFixtures.push(fixture)
    return fixture
  }

  function seedTaskAndAttempt(
    fixture: OutboxGitFixture,
    scope: readonly string[],
  ): { taskId: string; attemptId: string; outboxKey: string } {
    const nowIso = '2026-12-27T12:00:01.000Z'
    const cmdId = randomUUID()
    const taskId = `task-${randomUUID().slice(0, 8)}`
    const attemptId = `att-${randomUUID().slice(0, 8)}`
    const outboxKey = `evidence.commit:${attemptId}`

    fixture.db
      .prepare("INSERT INTO commands (id, project_id, kind, payload_json, created_at) VALUES (?, ?, 'task.create', '{}', ?)")
      .run(cmdId, fixture.projectId, nowIso)
    fixture.db
      .prepare(
        "INSERT INTO tasks (id, project_id, created_by_command, title, status, scope_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'progress', ?, ?, ?)",
      )
      .run(taskId, fixture.projectId, cmdId, 'M9-01 Scope Check', JSON.stringify(scope), nowIso, nowIso)
    fixture.db
      .prepare("INSERT INTO attempts (id, task_id, attempt_no, status, lease_generation) VALUES (?, ?, 1, 'running', ?)")
      .run(attemptId, taskId, fixture.handle.generation)

    enqueue(fixture.db, fixture.handle, {
      idempotencyKey: outboxKey,
      kind: 'evidence.commit',
      payloadJson: JSON.stringify({
        attemptId,
        worktreePath: fixture.worktreeDir,
        baseSha: fixture.baseSha,
        stdoutPath: fixture.stdoutPath,
        stderrPath: fixture.stderrPath,
        exitCode: 0,
      }),
      nowMs: 1_500,
    })

    return { taskId, attemptId, outboxKey }
  }

  afterEach(() => {
    const errors: unknown[] = []
    for (const f of activeFixtures.splice(0)) {
      try {
        f.handle.release(Date.now())
      } catch {
        // ignore
      }
      try {
        f.db.close()
      } catch {
        // ignore
      }
      try {
        safeRemoveDir(f.root)
      } catch (err) {
        errors.push(err)
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Failed to clean up M9-01-b fixtures')
  })

  it.each<{ label: string; scope: string[]; relPath: string }>([
    { label: 'tests/qa/ under scope ["."]', scope: ['.'], relPath: 'tests/qa/repro.spec.ts' },
    { label: 'tests/protected/ under scope ["."]', scope: ['.'], relPath: 'tests/protected/tamper.spec.ts' },
    { label: 'schemas/ under scope ["."]', scope: ['.'], relPath: 'schemas/brain/tamper.json' },
    { label: '.factory/ under scope ["."]', scope: ['.'], relPath: '.factory/evidence/fake.json' },
    { label: 'licenses/ under scope ["."]', scope: ['.'], relPath: 'licenses/added.txt' },
    { label: 'source_manifest.json under scope ["."]', scope: ['.'], relPath: 'source_manifest.json' },
    { label: 'notice under scope ["."]', scope: ['.'], relPath: 'notice' },
    { label: 'license under scope ["."]', scope: ['.'], relPath: 'license' },
    { label: 'tests/qa/ under scope ["tests"]', scope: ['tests'], relPath: 'tests/qa/from-tests-scope.spec.ts' },
    { label: 'tests/protected/ under scope ["tests"]', scope: ['tests'], relPath: 'tests/protected/from-tests-scope.spec.ts' },
  ])('CHK-M9-01-b: rejects dirty worktree touch on $label with scope-violation', async ({ scope, relPath }) => {
    const fixture = createFixture()
    writeFileDeep(fixture.worktreeDir, relPath, 'unauthorized change\n')
    const { taskId, attemptId, outboxKey } = seedTaskAndAttempt(fixture, scope)

    const handlers = createEffectHandlers({ db: fixture.db })
    const res = await runDue(fixture.db, fixture.handle, handlers, 2_000)
    expect(res).toEqual({ done: 1, failed: 0, retried: 0 })

    const attempt = fixture.db
      .prepare('SELECT status, error_class, ended_at FROM attempts WHERE id = ?')
      .get(attemptId) as { status: string; error_class: string | null; ended_at: string | null }
    expect(attempt.status).toBe('failed')
    expect(attempt.error_class).toBe('scope-violation')
    expect(attempt.ended_at).not.toBeNull()

    const task = fixture.db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId) as { status: string }
    expect(task.status).toBe('failed')

    const outbox = fixture.db.prepare('SELECT status, last_error FROM outbox WHERE idempotency_key = ?').get(outboxKey) as Pick<OutboxRow, 'status' | 'last_error'>
    expect(outbox.status).toBe('done')
    expect(outbox.last_error).toBe(`scope-violation: ${relPath}`)

    expect(fixture.db.prepare('SELECT 1 FROM evidence WHERE attempt_id = ?').get(attemptId)).toBeUndefined()
    expect(git(fixture.worktreeDir, 'rev-parse', 'HEAD')).toBe(fixture.baseSha)
  })

  it('CHK-M9-01-b: rejects worker-committed forbidden path absent from git status (present only in baseSha..HEAD)', async () => {
    const fixture = createFixture()
    // Worker commits forbidden path itself, leaving git status clean for that path
    writeFileDeep(fixture.worktreeDir, 'tests/qa/worker-committed.spec.ts', 'export const x = 1\n')
    git(fixture.worktreeDir, 'add', '-A')
    git(fixture.worktreeDir, 'commit', '-m', 'worker sneaky commit')
    const workerHead = git(fixture.worktreeDir, 'rev-parse', 'HEAD')
    expect(workerHead).not.toBe(fixture.baseSha)
    expect(git(fixture.worktreeDir, 'status', '--porcelain')).toBe('')

    // Also leave an allowed dirty file so git status is non-empty with only an allowed path
    writeFileDeep(fixture.worktreeDir, 'supervisor/src/legit.ts', 'export const ok = true\n')

    const { taskId, attemptId, outboxKey } = seedTaskAndAttempt(fixture, ['.'])
    const handlers = createEffectHandlers({ db: fixture.db })
    const res = await runDue(fixture.db, fixture.handle, handlers, 2_000)
    expect(res).toEqual({ done: 1, failed: 0, retried: 0 })

    const attempt = fixture.db
      .prepare('SELECT status, error_class FROM attempts WHERE id = ?')
      .get(attemptId) as { status: string; error_class: string | null }
    expect(attempt).toEqual({ status: 'failed', error_class: 'scope-violation' })

    const task = fixture.db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId) as { status: string }
    expect(task.status).toBe('failed')

    const outbox = fixture.db.prepare('SELECT status, last_error FROM outbox WHERE idempotency_key = ?').get(outboxKey) as Pick<OutboxRow, 'status' | 'last_error'>
    expect(outbox.status).toBe('done')
    expect(outbox.last_error).toBe('scope-violation: tests/qa/worker-committed.spec.ts')

    expect(fixture.db.prepare('SELECT 1 FROM evidence WHERE attempt_id = ?').get(attemptId)).toBeUndefined()
    expect(git(fixture.worktreeDir, 'rev-parse', 'HEAD')).toBe(workerHead)
  })

  it('CHK-M9-01-b: rejects worker-committed out-of-scope path absent from git status (present only in baseSha..HEAD)', async () => {
    const fixture = createFixture()
    // Worker commits an out-of-scope (non-forbidden) file, leaving git status clean
    writeFileDeep(fixture.worktreeDir, 'scripts/outside-scope.mjs', 'export const y = 2\n')
    git(fixture.worktreeDir, 'add', '-A')
    git(fixture.worktreeDir, 'commit', '-m', 'worker out-of-scope commit')
    const workerHead = git(fixture.worktreeDir, 'rev-parse', 'HEAD')
    expect(git(fixture.worktreeDir, 'status', '--porcelain')).toBe('')

    const { taskId, attemptId, outboxKey } = seedTaskAndAttempt(fixture, ['supervisor/src'])
    const handlers = createEffectHandlers({ db: fixture.db })
    const res = await runDue(fixture.db, fixture.handle, handlers, 2_000)
    expect(res).toEqual({ done: 1, failed: 0, retried: 0 })

    const attempt = fixture.db
      .prepare('SELECT status, error_class FROM attempts WHERE id = ?')
      .get(attemptId) as { status: string; error_class: string | null }
    expect(attempt).toEqual({ status: 'failed', error_class: 'scope-violation' })

    const task = fixture.db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId) as { status: string }
    expect(task.status).toBe('failed')

    const outbox = fixture.db.prepare('SELECT status, last_error FROM outbox WHERE idempotency_key = ?').get(outboxKey) as Pick<OutboxRow, 'status' | 'last_error'>
    expect(outbox.status).toBe('done')
    expect(outbox.last_error).toBe('scope-violation: scripts/outside-scope.mjs')

    expect(fixture.db.prepare('SELECT 1 FROM evidence WHERE attempt_id = ?').get(attemptId)).toBeUndefined()
    expect(git(fixture.worktreeDir, 'rev-parse', 'HEAD')).toBe(workerHead)
  })

  it('CHK-M9-01-b: still commits and records evidence for allowed non-forbidden paths under broad scope ["tests"]', async () => {
    const fixture = createFixture()
    writeFileDeep(fixture.worktreeDir, 'tests/m9-01-allowed.spec.ts', 'export const ok = true\n')

    const { attemptId, outboxKey } = seedTaskAndAttempt(fixture, ['tests'])
    const handlers = createEffectHandlers({ db: fixture.db })
    const res = await runDue(fixture.db, fixture.handle, handlers, 2_000)
    expect(res).toEqual({ done: 1, failed: 0, retried: 0 })

    const outbox = fixture.db.prepare('SELECT status, last_error FROM outbox WHERE idempotency_key = ?').get(outboxKey) as Pick<OutboxRow, 'status' | 'last_error'>
    expect(outbox).toEqual({ status: 'done', last_error: null })

    const ev = fixture.db.prepare('SELECT head_sha, files_json FROM evidence WHERE attempt_id = ?').get(attemptId) as { head_sha: string; files_json: string } | undefined
    expect(ev).toBeDefined()
    expect(ev!.head_sha).not.toBe(fixture.baseSha)
    expect(JSON.parse(ev!.files_json)).toEqual([expect.objectContaining({ path: 'tests/m9-01-allowed.spec.ts' })])
  })
})

// ============================================================================
// CHK-M9-01-c: factory brain validate --context <file> & PolicyVetoContextSchema
// ============================================================================

describe('CHK-M9-01-c: factory brain validate --context strict validation and context vetoes', () => {
  let workDir: string

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), `factory-m9-01-c-${randomUUID().slice(0, 8)}-`))
  })

  afterAll(() => {
    if (workDir) safeRemoveDir(workDir)
  })

  function writeTmpJson(prefix: string, data: unknown): string {
    const filePath = join(workDir, `${prefix}-${randomUUID().slice(0, 8)}.json`)
    writeFileSync(filePath, JSON.stringify(data), 'utf8')
    return filePath
  }

  it('CHK-M9-01-c: exports strict PolicyVetoContextSchema rejecting unknown keys and bad field types', () => {
    const schema = getPolicyVetoContextSchema()

    expect(schema.safeParse({}).success).toBe(true)
    expect(
      schema.safeParse({
        forbiddenPaths: ['custom/locked/'],
        allowedDestinations: ['supervisor/src/'],
        existingTaskIds: ['M8-01'],
        risk: 'high',
        openS0S1Count: 0,
        missingEvidence: ['acceptance/M9.ps1'],
      }).success,
    ).toBe(true)

    const invalidContexts: readonly unknown[] = [
      null,
      [],
      'high',
      123,
      { extraKey: true },
      { risk: 'critical' },
      { risk: 'HIGH' },
      { openS0S1Count: -1 },
      { openS0S1Count: 1.5 },
      { openS0S1Count: Number.POSITIVE_INFINITY },
      { openS0S1Count: '1' },
      { forbiddenPaths: 'schemas/' },
      { forbiddenPaths: [42] },
      { allowedDestinations: [null] },
      { existingTaskIds: 'T1' },
      { missingEvidence: [true] },
    ]

    for (const invalid of invalidContexts) {
      expect(schema.safeParse(invalid).success, `expected reject for ${JSON.stringify(invalid)}`).toBe(false)
    }
  })

  it('CHK-M9-01-c: CLI rejects unreadable, malformed, and schema-invalid context files with frozen error codes', () => {
    const validFile = writeTmpJson('plan-valid', makeCleanPlan())

    // 1. Missing / unreadable context
    const missingCtx = join(workDir, `does-not-exist-${randomUUID()}.json`)
    const rUnreadable = runFactoryCli(workDir, 'brain', 'validate', '--type', 'plan', '--file', validFile, '--context', missingCtx, '--json')
    expect(rUnreadable.status, rUnreadable.stderr).toBe(1)
    expect(rUnreadable.stderr).toMatch(/\p{Script=Arabic}/u)
    expect(JSON.parse(rUnreadable.stdout)).toEqual({
      allowed: false,
      vetoes: [],
      errors: ['unreadable-context'],
    })

    // 2. Malformed JSON context
    const malformedCtx = join(workDir, `malformed-${randomUUID().slice(0, 8)}.json`)
    writeFileSync(malformedCtx, '{ "risk": ', 'utf8')
    const rMalformed = runFactoryCli(workDir, 'brain', 'validate', '--type', 'plan', '--file', validFile, '--context', malformedCtx, '--json')
    expect(rMalformed.status, rMalformed.stderr).toBe(1)
    expect(rMalformed.stderr).toMatch(/\p{Script=Arabic}/u)
    expect(JSON.parse(rMalformed.stdout)).toEqual({
      allowed: false,
      vetoes: [],
      errors: ['malformed-context-json'],
    })

    // 3. Schema-invalid contexts (unknown key, negative openS0S1Count, float openS0S1Count, invalid risk, non-object)
    const invalidPayloads: readonly unknown[] = [
      { unexpectedKey: 'nope' },
      { openS0S1Count: -1 },
      { openS0S1Count: 2.5 },
      { risk: 'extreme' },
      ['not', 'an', 'object'],
    ]

    for (const badPayload of invalidPayloads) {
      const invalidCtx = writeTmpJson('invalid-ctx', badPayload)
      const res = runFactoryCli(workDir, 'brain', 'validate', '--type', 'plan', '--file', validFile, '--context', invalidCtx, '--json')
      expect(res.status, `payload ${JSON.stringify(badPayload)}: ${res.stderr}`).toBe(1)
      expect(res.stderr).toMatch(/\p{Script=Arabic}/u)
      const parsed = JSON.parse(res.stdout) as { allowed: boolean; vetoes: unknown[]; errors: unknown[] }
      expect(parsed.allowed).toBe(false)
      expect(parsed.vetoes).toEqual([])
      expect(Array.isArray(parsed.errors)).toBe(true)
      expect(
        parsed.errors.some(
          (item) => typeof item === 'string' && (item === 'invalid-context' || item.startsWith('invalid-context:')),
        ),
        `expected frozen invalid-context code in ${JSON.stringify(parsed.errors)}`,
      ).toBe(true)
    }

    // Pure CLI invariant: never creates sqlite state files in cwd
    const sqliteFiles = readdirSync(workDir).filter((name) => /\.sqlite/i.test(name))
    expect(sqliteFiles).toEqual([])
  })

  it('CHK-M9-01-c: CLI enforces all context-dependent vetoes (risk, openS0S1Count, missingEvidence, allowedDestinations, existingTaskIds, forbiddenPaths)', () => {
    // 1. high risk -> high-risk-without-lead-review
    const arbFile = writeTmpJson('arbitrate', makeCleanArbitrate())
    const arbNoCtx = runFactoryCli(workDir, 'brain', 'validate', '--type', 'arbitrate', '--file', arbFile, '--json')
    expect(arbNoCtx.status).toBe(0)
    expect(JSON.parse(arbNoCtx.stdout)).toEqual({ allowed: true, vetoes: [] })

    const highRiskCtx = writeTmpJson('ctx-high-risk', { risk: 'high' })
    const arbHigh = runFactoryCli(workDir, 'brain', 'validate', '--type', 'arbitrate', '--file', arbFile, '--context', highRiskCtx, '--json')
    expect(arbHigh.status).toBe(1)
    expect(JSON.parse(arbHigh.stdout)).toEqual({ allowed: false, vetoes: ['high-risk-without-lead-review'] })

    // 2. openS0S1Count > 0 -> complete-with-open-s0-s1
    const msFile = writeTmpJson('ms-review', makeCleanMilestoneReview())
    const msNoCtx = runFactoryCli(workDir, 'brain', 'validate', '--type', 'milestone-review', '--file', msFile, '--json')
    expect(msNoCtx.status).toBe(0)

    const openBugsCtx = writeTmpJson('ctx-s0s1', { openS0S1Count: 2 })
    const msOpenBugs = runFactoryCli(workDir, 'brain', 'validate', '--type', 'milestone-review', '--file', msFile, '--context', openBugsCtx, '--json')
    expect(msOpenBugs.status).toBe(1)
    expect(JSON.parse(msOpenBugs.stdout)).toEqual({ allowed: false, vetoes: ['complete-with-open-s0-s1'] })

    // 3. missingEvidence -> complete-with-missing-evidence
    const missingEvCtx = writeTmpJson('ctx-missing-ev', { missingEvidence: ['acceptance/M9.ps1'] })
    const msMissingEv = runFactoryCli(workDir, 'brain', 'validate', '--type', 'milestone-review', '--file', msFile, '--context', missingEvCtx, '--json')
    expect(msMissingEv.status).toBe(1)
    expect(JSON.parse(msMissingEv.stdout)).toEqual({ allowed: false, vetoes: ['complete-with-missing-evidence'] })

    // 4. allowedDestinations -> invented-destination (reject when outside, allow when inside)
    const planFile = writeTmpJson('plan-dest', makeCleanPlan())
    const narrowDestCtx = writeTmpJson('ctx-narrow-dest', { allowedDestinations: ['supervisor/src/app/'] })
    const planBadDest = runFactoryCli(workDir, 'brain', 'validate', '--type', 'plan', '--file', planFile, '--context', narrowDestCtx, '--json')
    expect(planBadDest.status).toBe(1)
    expect(JSON.parse(planBadDest.stdout)).toEqual({ allowed: false, vetoes: ['invented-destination'] })

    const okDestCtx = writeTmpJson('ctx-ok-dest', { allowedDestinations: ['supervisor/src/brain/'] })
    const planOkDest = runFactoryCli(workDir, 'brain', 'validate', '--type', 'plan', '--file', planFile, '--context', okDestCtx, '--json')
    expect(planOkDest.status).toBe(0)
    expect(JSON.parse(planOkDest.stdout)).toEqual({ allowed: true, vetoes: [] })

    // 5. existingTaskIds -> allows external dependency when supplied, vetoes when absent
    const depPlan = makeCleanPlan()
    depPlan.task_graph[0]!.deps = ['M8-05']
    const depPlanFile = writeTmpJson('plan-dep', depPlan)
    const depWithoutCtx = runFactoryCli(workDir, 'brain', 'validate', '--type', 'plan', '--file', depPlanFile, '--json')
    expect(depWithoutCtx.status).toBe(1)
    expect(JSON.parse(depWithoutCtx.stdout)).toEqual({ allowed: false, vetoes: ['task-graph-invalid'] })

    const existingTaskCtx = writeTmpJson('ctx-existing-task', { existingTaskIds: ['M8-05'] })
    const depWithCtx = runFactoryCli(workDir, 'brain', 'validate', '--type', 'plan', '--file', depPlanFile, '--context', existingTaskCtx, '--json')
    expect(depWithCtx.status).toBe(0)
    expect(JSON.parse(depWithCtx.stdout)).toEqual({ allowed: true, vetoes: [] })

    // 6. forbiddenPaths -> vetoes custom forbidden path / ancestor scope
    const customForbidCtx = writeTmpJson('ctx-forbidden', { forbiddenPaths: ['supervisor/src/brain/'] })
    const planForbid = runFactoryCli(workDir, 'brain', 'validate', '--type', 'plan', '--file', planFile, '--context', customForbidCtx, '--json')
    expect(planForbid.status).toBe(1)
    expect(JSON.parse(planForbid.stdout)).toEqual({ allowed: false, vetoes: ['forbidden-path'] })
  })
})

// ============================================================================
// CHK-M9-01-d: runner.ts crash-resume veto sort & capabilities parity
// ============================================================================

describe('CHK-M9-01-d: runner crash-resume veto union sorting', () => {
  const PRIMARY_MODEL: BrainModelSpec = {
    provider: 'codex',
    model: 'gpt-6.3-astra',
    family: 'openai',
    cliVersion: '1.2.0',
  }
  const CORE_LEAD = loadCoreCard('lead')

  let stateDir: string
  let db: DatabaseSync
  let lease: SupervisorLeaseHandle
  const projectId = `proj-resume-${randomUUID().slice(0, 8)}`

  beforeAll(() => {
    stateDir = mkdtempSync(join(tmpdir(), `factory-m9-01-d-${randomUUID().slice(0, 8)}-`))
    db = openStore(join(stateDir, 'state.sqlite'))
    db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(
      projectId,
      'M9-01 Resume',
      '2026-12-27T12:00:00.000Z',
    )
    lease = acquireSupervisor(db, stateDir, { nowMs: 1_000, staleAfterMs: 300_000 })
  })

  afterAll(() => {
    try {
      lease?.release(Date.now())
    } catch {
      // ignore
    }
    db?.close()
    if (stateDir) safeRemoveDir(stateDir)
  })

  it('CHK-M9-01-d: crash-resume deduplicates and sorts union of re-evaluated and stored veto codes in ascending UTF-16 order', async () => {
    const prompt = buildBrainPrompt({
      callType: 'plan',
      coreCard: CORE_LEAD,
      taskBundle: { card: 'M9-01', check: 'resume-sort' },
    })
    const callId = `call-resume-${randomUUID()}`
    const idempotencyKey = deriveBrainIdempotencyKey({
      projectId,
      callType: 'plan',
      triggerKind: 'crash-resume',
      targetKey: callId,
    })

    // Output triggers ['task-missing-dod', 'task-missing-owner'] upon re-evaluation (alphabetically after 'approve-against-adr', 'forbidden-path', 'missing-evidence')
    const vetoedPlan = makeCleanPlan()
    vetoedPlan.call_id = callId
    vetoedPlan.task_graph[0]!.owner = '   '
    vetoedPlan.task_graph[0]!.done = []
    const rawOutput = JSON.stringify(vetoedPlan)

    // Stored error_detail has unsorted + duplicate veto codes that sort BEFORE and AFTER re-evaluated codes
    const storedCodes: VetoCode[] = [
      'waive-acceptance-criteria',
      'missing-evidence',
      'task-missing-owner',
      'forbidden-path',
      'approve-against-adr',
      'missing-evidence',
    ]

    const startedAt = '2026-12-27T12:00:01.000Z'
    db.prepare(
      `INSERT INTO brain_calls
        (call_id, project_id, idempotency_key, call_type, trigger_kind, trigger_version, status,
         input_hash, prefix_hash, card_versions_json, memory_query_ids_json, started_at)
       VALUES (?, ?, ?, 'plan', 'crash-resume', 1, 'pending', ?, ?, ?, '[]', ?)`,
    ).run(callId, projectId, idempotencyKey, prompt.inputHash, prompt.prefixHash, JSON.stringify(prompt.cardVersions), startedAt)

    db.prepare(
      `INSERT INTO brain_call_attempts
        (id, call_id, attempt_no, stage, provider, model, model_family, cli_version,
         outcome, raw_output, output_hash, error_detail, started_at, ended_at)
       VALUES (?, ?, 1, 'primary', ?, ?, ?, ?, 'vetoed', ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      callId,
      PRIMARY_MODEL.provider,
      PRIMARY_MODEL.model,
      PRIMARY_MODEL.family,
      PRIMARY_MODEL.cliVersion,
      rawOutput,
      'a'.repeat(64),
      JSON.stringify(storedCodes),
      startedAt,
      startedAt,
    )

    const port = new FakeBrainPort()
    const record = await runBrainCall(db, lease, port, {
      callId,
      projectId,
      idempotencyKey,
      callType: 'plan',
      triggerKind: 'crash-resume',
      prompt,
      primaryModel: PRIMARY_MODEL,
      now: () => '2026-12-27T12:00:02.000Z',
    })

    const expectedSorted: VetoCode[] = [
      'approve-against-adr',
      'forbidden-path',
      'missing-evidence',
      'task-missing-dod',
      'task-missing-owner',
      'waive-acceptance-criteria',
    ]

    expect(port.invocations).toHaveLength(0)
    expect(record.status).toBe('vetoed')
    expect(record.replayed).toBe(false)
    expect(record.vetoes).toEqual(expectedSorted)
    expect(record.finalOutput?.policy_check).toEqual({ allowed: false, vetoes: expectedSorted })

    const row = db
      .prepare('SELECT status, vetoes_json, final_output_json FROM brain_calls WHERE call_id = ?')
      .get(callId) as { status: string; vetoes_json: string; final_output_json: string }
    expect(row.status).toBe('vetoed')
    expect(JSON.parse(row.vetoes_json)).toEqual(expectedSorted)
    expect(JSON.parse(row.final_output_json).policy_check).toEqual({ allowed: false, vetoes: expectedSorted })
  })

  it('CHK-M9-01-d (property): crash-resume always persists deduplicated ascending UTF-16 sorted veto union (single store with SAVEPOINT/ROLLBACK)', async () => {
    const prompt = buildBrainPrompt({
      callType: 'plan',
      coreCard: CORE_LEAD,
      taskBundle: { card: 'M9-01', check: 'resume-sort-prop' },
    })

    const vetoedPlan = makeCleanPlan()
    vetoedPlan.task_graph[0]!.owner = ''
    const rawOutput = JSON.stringify(vetoedPlan)
    const evaluatedVetoes = evaluatePolicyVetoes('plan', vetoedPlan).vetoes

    const storedSubsetArb = fc.array(fc.constantFrom(...VETO_CODES), { minLength: 1, maxLength: 6 })

    await fc.assert(
      fc.asyncProperty(storedSubsetArb, async (storedCodes) => {
        const sp = `sp_${randomUUID().replaceAll('-', '_')}`
        db.exec(`SAVEPOINT ${sp}`)
        try {
          const callId = `call-prop-${randomUUID()}`
          const idempotencyKey = deriveBrainIdempotencyKey({
            projectId,
            callType: 'plan',
            triggerKind: 'prop-resume',
            targetKey: callId,
          })
          const startedAt = '2026-12-27T12:01:00.000Z'

          db.prepare(
            `INSERT INTO brain_calls
              (call_id, project_id, idempotency_key, call_type, trigger_kind, trigger_version, status,
               input_hash, prefix_hash, card_versions_json, memory_query_ids_json, started_at)
             VALUES (?, ?, ?, 'plan', 'prop-resume', 1, 'pending', ?, ?, ?, '[]', ?)`,
          ).run(callId, projectId, idempotencyKey, prompt.inputHash, prompt.prefixHash, JSON.stringify(prompt.cardVersions), startedAt)

          db.prepare(
            `INSERT INTO brain_call_attempts
              (id, call_id, attempt_no, stage, provider, model, model_family, cli_version,
               outcome, raw_output, output_hash, error_detail, started_at, ended_at)
             VALUES (?, ?, 1, 'primary', ?, ?, ?, ?, 'vetoed', ?, ?, ?, ?, ?)`,
          ).run(
            randomUUID(),
            callId,
            PRIMARY_MODEL.provider,
            PRIMARY_MODEL.model,
            PRIMARY_MODEL.family,
            PRIMARY_MODEL.cliVersion,
            rawOutput,
            'b'.repeat(64),
            JSON.stringify(storedCodes),
            startedAt,
            startedAt,
          )

          const port = new FakeBrainPort()
          const record = await runBrainCall(db, null, port, {
            callId,
            projectId,
            idempotencyKey,
            callType: 'plan',
            triggerKind: 'prop-resume',
            prompt,
            primaryModel: PRIMARY_MODEL,
            now: () => '2026-12-27T12:01:01.000Z',
          })

          const expected = [...new Set([...evaluatedVetoes, ...storedCodes])].sort()
          expect(port.invocations).toHaveLength(0)
          expect(record.vetoes).toEqual(expected)
          expect(record.finalOutput?.policy_check.vetoes).toEqual(expected)
        } finally {
          db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`)
        }
      }),
      { numRuns: 30 },
    )
  })
})

// ============================================================================
// CHK-M9-01-d: Card capabilities alphanumeric parity (JSON Schema + Zod)
// ============================================================================

type JsonSchema = boolean | {
  type?: string | string[]
  const?: unknown
  enum?: unknown[]
  required?: string[]
  properties?: Record<string, JsonSchema>
  additionalProperties?: JsonSchema
  items?: JsonSchema
  minItems?: number
  minLength?: number
  pattern?: string
  if?: JsonSchema
  then?: JsonSchema
  else?: JsonSchema
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function acceptsCardJsonSchema(schema: JsonSchema, value: unknown): boolean {
  if (typeof schema === 'boolean') return schema
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const matches = types.some((t) => {
      if (t === 'object') return isPlainObject(value)
      if (t === 'array') return Array.isArray(value)
      if (t === 'string') return typeof value === 'string'
      if (t === 'boolean') return typeof value === 'boolean'
      if (t === 'null') return value === null
      if (t === 'number') return typeof value === 'number' && Number.isFinite(value)
      if (t === 'integer') return Number.isInteger(value)
      return false
    })
    if (!matches) return false
  }
  if (Object.hasOwn(schema, 'const') && !isDeepStrictEqual(value, schema.const)) return false
  if (schema.enum && !schema.enum.some((m) => isDeepStrictEqual(value, m))) return false
  if (schema.if !== undefined) {
    const branch = acceptsCardJsonSchema(schema.if, value) ? schema.then : schema.else
    if (branch !== undefined && !acceptsCardJsonSchema(branch, value)) return false
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) return false
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) return false
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return false
    if (schema.items !== undefined && !value.every((item) => acceptsCardJsonSchema(schema.items!, item))) return false
  }
  if (isPlainObject(value)) {
    if (schema.required?.some((k) => !Object.hasOwn(value, k))) return false
    const props = schema.properties ?? {}
    for (const [k, v] of Object.entries(value)) {
      const child = Object.hasOwn(props, k) ? props[k]! : (schema.additionalProperties ?? true)
      if (!acceptsCardJsonSchema(child, v)) return false
    }
  }
  return true
}

describe('CHK-M9-01-d: CardMetadataSchema and card.schema.json capabilities alphanumeric parity', () => {
  const cardJsonSchema = JSON.parse(readFileSync(CARD_SCHEMA_PATH, 'utf8')) as Exclude<JsonSchema, boolean>

  const baseCard = {
    card_id: 'builder-logic',
    role: 'builder',
    layer: 'core' as const,
    card_version: '1.2.3',
    capabilities: ['edit scoped files'],
    forbidden_paths: ['tests/protected/'],
  }

  it('CHK-M9-01-d: card.schema.json declares minLength 1 and Unicode alphanumeric pattern on capabilities.items', () => {
    const capProp = cardJsonSchema.properties?.capabilities as Exclude<JsonSchema, boolean> | undefined
    const items = capProp?.items as Exclude<JsonSchema, boolean> | undefined
    expect(items?.minLength).toBe(1)
    expect(items?.pattern).toBe('[\\p{L}\\p{N}]')
  })

  it.each<{ label: string; layer: 'core' | 'stack' | 'project'; capabilities: string[]; valid: boolean }>([
    { label: 'core empty string item', layer: 'core', capabilities: [''], valid: false },
    { label: 'core whitespace-only item', layer: 'core', capabilities: ['   '], valid: false },
    { label: 'core tab/newline whitespace item', layer: 'core', capabilities: ['\t\n '], valid: false },
    { label: 'core punctuation-only !!!', layer: 'core', capabilities: ['!!!'], valid: false },
    { label: 'core punctuation-only ---', layer: 'core', capabilities: ['---'], valid: false },
    { label: 'core underscore-only ___', layer: 'core', capabilities: ['___'], valid: false },
    { label: 'core emoji-only', layer: 'core', capabilities: ['😀'], valid: false },
    { label: 'core mixed valid and blank', layer: 'core', capabilities: ['edit code', '   '], valid: false },
    { label: 'core mixed valid and punctuation', layer: 'core', capabilities: ['edit code', '!!!'], valid: false },
    { label: 'stack empty string item', layer: 'stack', capabilities: [''], valid: false },
    { label: 'stack whitespace-only item', layer: 'stack', capabilities: ['   '], valid: false },
    { label: 'stack punctuation-only item', layer: 'stack', capabilities: ['---'], valid: false },
    { label: 'project empty string item', layer: 'project', capabilities: [''], valid: false },
    { label: 'project punctuation-only item', layer: 'project', capabilities: ['!!!'], valid: false },
    { label: 'core valid ASCII capability', layer: 'core', capabilities: ['edit scoped files'], valid: true },
    { label: 'core single letter', layer: 'core', capabilities: ['a'], valid: true },
    { label: 'core single digit', layer: 'core', capabilities: ['1'], valid: true },
    { label: 'core punctuation around alphanumeric', layer: 'core', capabilities: ['--v2--'], valid: true },
    { label: 'core Unicode Arabic letters', layer: 'core', capabilities: ['تحقق من المخطط'], valid: true },
    { label: 'core Unicode accented letters', layer: 'core', capabilities: ['café'], valid: true },
    { label: 'stack empty array still allowed', layer: 'stack', capabilities: [], valid: true },
    { label: 'project empty array still allowed', layer: 'project', capabilities: [], valid: true },
    { label: 'core empty array still rejected', layer: 'core', capabilities: [], valid: false },
  ])('CHK-M9-01-d: Zod and JSON Schema agree on $label (valid=$valid)', ({ layer, capabilities, valid }) => {
    const sample = { ...baseCard, layer, capabilities }
    const jsonSchemaOk = acceptsCardJsonSchema(cardJsonSchema, sample)
    const zodValidateOk = validateCardMetadata(sample).ok
    const zodSafeParseOk = CardMetadataSchema.safeParse(sample).success

    expect({ jsonSchemaOk, zodValidateOk, zodSafeParseOk }).toEqual({
      jsonSchemaOk: valid,
      zodValidateOk: valid,
      zodSafeParseOk: valid,
    })
  })
})
