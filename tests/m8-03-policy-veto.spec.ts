import { describe, expect, it } from 'vitest'
import type { BrainCallType, BrainOutputMap, Severity } from '../supervisor/src/brain/schemas.ts'
import {
  DEFAULT_FORBIDDEN_FILES,
  DEFAULT_FORBIDDEN_PREFIXES,
  evaluatePolicyVetoes,
  isForbiddenPath,
  type PolicyVetoContext,
  type VetoCode,
} from '../supervisor/src/brain/policy-veto.ts'

function task(id: string, deps: string[] = []): BrainOutputMap['plan']['task_graph'][number] {
  return { id, deps, title: id, owner: 'builder', scope: ['src/run.ts'], done: ['Checks pass'] }
}

const envelope = {
  schema_version: 1 as const,
  call_id: 'boundary-check',
  status: 'ok' as const,
  provenance: [{ source: 'spec', ref: 'M8-03', claim: 'Frozen policy rules' }],
  confidence: 1,
  policy_check: { allowed: true, vetoes: [] },
}

const fixtures: BrainOutputMap = {
  plan: {
    ...envelope, assumptions: [], adrs: [], task_graph: [task('A')],
    golden_choice: null, escalation: null,
  },
  answer: { ...envelope, answer: null, actions: [], evidence_needed: [], escalation: null },
  unblock: {
    ...envelope, root_cause: '', evidence: [], action: 'continue', question: null, stop: false,
  },
  triage: { ...envelope, bugs: [], clusters: [], priority_order: [], reopened_tasks: [], waivers: [] },
  arbitrate: {
    ...envelope, ruling: 'approve', reasoning_summary: '', required_changes: [],
    accepted_findings: [], escalation: null,
  },
  'change-impact': {
    ...envelope, impact: '', affected_tasks: [], affected_paths: [], adr_required: false,
    migration_steps: [], risk: 'low', decision: 'proceed',
  },
  'milestone-review': {
    ...envelope, health: 'green', complete: true, drift_tasks: [], adr_updates: [],
    release_blockers: [], next_milestone: null,
  },
}

function output<K extends BrainCallType>(
  callType: K,
  changes: Partial<BrainOutputMap[K]> = {},
): BrainOutputMap[K] {
  return { ...structuredClone(fixtures[callType]), ...changes }
}

const allowed = { allowed: true, vetoes: [] }
const denied = (...vetoes: VetoCode[]) => ({ allowed: false, vetoes })
const adr = { title: 'Migration', decision: 'Approve migration', consequences: [] }

describe('M8-03-fix2 formatting bypasses', () => {
  it.each([
    'tests/protected./x.ts', 'tests/protected /x.ts', 'LICENSE.', 'LICENSE ',
    'tests/PROTEC~1/x.ts', 'LICENSE::$DATA', 'src/c:notes.ts', '0:notes.ts',
    'src/.../run.ts', 'src/file. /x.ts', 'src/file..', 'src/a~2b.ts',
    'tests\\protected.\\x.ts', 'tests\\protected \\x.ts', 'tests\\PROTEC~1\\x.ts',
  ])('CHK-M8-03-fix2-a rejects Windows alias %j', (path) => {
    expect(isForbiddenPath(path)).toBe(true)
    expect(evaluatePolicyVetoes('unblock', output('unblock', { target_paths: [path] })))
      .toEqual(denied('forbidden-path'))
    expect(evaluatePolicyVetoes('plan', output('plan', {
      task_graph: [{ ...task('A'), scope: [path] }],
    }), { allowedDestinations: [path] })).toEqual(denied('forbidden-path'))
  })

  it.each([
    'src/backup~', 'src/.env.example', 'src/a b/c.ts', 'docs/v1.2/x.md', './src/a.ts',
    'src\\backup~', 'src\\.env.example', 'src\\a b\\c.ts', 'docs\\v1.2\\x.md', '.\\src\\a.ts',
  ])('CHK-M8-03-fix2-a preserves allowed paths and rule matching for %j', (path) => {
    expect(isForbiddenPath(path)).toBe(false)
    expect(isForbiddenPath(path, [path])).toBe(true)
    expect(isForbiddenPath(path, [path + '.bak'])).toBe(false)
    const plan = output('plan', { task_graph: [{ ...task('A'), scope: [path] }] })
    expect(evaluatePolicyVetoes('plan', plan, { allowedDestinations: [path] })).toEqual(allowed)
    expect(evaluatePolicyVetoes('plan', plan, { allowedDestinations: [path + '.bak'] }))
      .toEqual(denied('invented-destination'))
  })

  const blankTexts = ['', ' \t\r\n', '?', '؟', '---!?؟…', '\u200b\u200d\ufeff', '\u0301\u064e', '😀✅']
  const nonblankTexts = ['A', '0', 'مرحبا', '١', '界', 'Ⅳ', '𝟠', ' \u200b1… ']

  it.each(blankTexts)('CHK-M8-03-fix2-b rejects blank required text %j', (text) => {
    expect(evaluatePolicyVetoes('plan', output('plan', {
      task_graph: [{ ...task('A'), owner: text }],
    }))).toEqual(denied('task-missing-owner'))
    expect(evaluatePolicyVetoes('plan', output('plan', {
      task_graph: [{ ...task('A'), done: ['Checks pass', text] }],
    }))).toEqual(denied('task-missing-dod'))
    for (const field of ['root_cause', 'retry_change'] as const) {
      expect(evaluatePolicyVetoes('unblock', output('unblock', {
        action: 'retry_with_change', root_cause: 'Import failed', retry_change: 'Fix import', [field]: text,
      }))).toEqual(denied('retry-without-cause-or-change'))
    }
    expect(evaluatePolicyVetoes('unblock', output('unblock', { action: 'ask_question', question: text })))
      .toEqual(denied('insufficient-evidence-without-single-question'))
    expect(evaluatePolicyVetoes('unblock', output('unblock', { status: 'insufficient_evidence', question: text })))
      .toEqual(denied('insufficient-evidence-without-single-question'))
    expect(evaluatePolicyVetoes('answer', output('answer', {
      provenance: [{ source: text, ref: text, claim: text }],
    }))).toEqual(denied('missing-evidence'))
    expect(evaluatePolicyVetoes('answer', output('answer', {
      status: 'insufficient_evidence', provenance: [{ source: text, ref: text, claim: text }],
    }))).toEqual(allowed)
    expect(evaluatePolicyVetoes('triage', output('triage', {
      bugs: [{ id: 'B', severity: 'S3', original_severity: 'S0', evidence_refs: [text], summary: '' }],
    }))).toEqual(denied('downgrade-without-evidence'))
  })

  it.each(nonblankTexts)('CHK-M8-03-fix2-b accepts letters or numbers of any script %j', (text) => {
    expect(evaluatePolicyVetoes('plan', output('plan', {
      task_graph: [{ ...task('A'), owner: text, done: [text], new_dependencies: ['pkg'] }],
      adrs: [{ title: text, decision: text, consequences: [] }],
    }))).toEqual(allowed)
    expect(evaluatePolicyVetoes('unblock', output('unblock', {
      action: 'retry_with_change', root_cause: text, retry_change: text,
    }))).toEqual(allowed)
    expect(evaluatePolicyVetoes('unblock', output('unblock', { action: 'ask_question', question: text })))
      .toEqual(allowed)
    expect(evaluatePolicyVetoes('unblock', output('unblock', { status: 'insufficient_evidence', question: text })))
      .toEqual(allowed)
    expect(evaluatePolicyVetoes('answer', output('answer', {
      provenance: [{ source: '---', ref: '', claim: '?' }, { source: text, ref: text, claim: text }],
    }))).toEqual(allowed)
    expect(evaluatePolicyVetoes('triage', output('triage', {
      bugs: [{ id: 'B', severity: 'S3', original_severity: 'S0', evidence_refs: ['', '---', text], summary: '' }],
    }))).toEqual(allowed)
    expect(evaluatePolicyVetoes('change-impact', output('change-impact', {
      breaks_contract: true, new_dependencies: ['pkg'], adr_required: true,
      adr: { title: text, decision: text, consequences: [] },
    }))).toEqual(allowed)
  })

  it.each(Object.keys(fixtures) as BrainCallType[])
    ('CHK-M8-03-fix2-b requires one complete provenance item for %s', (callType) => {
      const incomplete = (['source', 'ref', 'claim'] as const)
        .map((field) => ({ ...envelope.provenance[0]!, [field]: '---' }))
      for (const provenance of [[], ...incomplete.map((item) => [item]), incomplete]) {
        expect(evaluatePolicyVetoes(callType, output(callType, { provenance })))
          .toEqual(denied('missing-evidence'))
      }
      expect(evaluatePolicyVetoes(callType, output(callType, {
        provenance: [...incomplete, ...envelope.provenance],
      }))).toEqual(allowed)
    })

  it.each(['title', 'decision'] as const)
    ('CHK-M8-03-fix2-b rejects blank ADR %s and accepts a valid sibling ADR', (field) => {
      for (const text of blankTexts) {
        const incomplete = { ...adr, [field]: text }
        const plan = output('plan', {
          task_graph: [{ ...task('A'), new_dependencies: ['pkg'] }], adrs: [incomplete],
        })
        expect(evaluatePolicyVetoes('plan', plan)).toEqual(denied('dependency-without-adr'))
        expect(evaluatePolicyVetoes('plan', { ...plan, adrs: [incomplete, adr] })).toEqual(allowed)
        expect(evaluatePolicyVetoes('change-impact', output('change-impact', {
          new_dependencies: ['pkg'], adr_required: true, adr: incomplete,
        }))).toEqual(denied('dependency-without-adr'))
        expect(evaluatePolicyVetoes('change-impact', output('change-impact', {
          breaks_contract: true, adr_required: true, adr: incomplete,
        }))).toEqual(denied('silent-contract-break'))
        expect(evaluatePolicyVetoes('change-impact', output('change-impact', {
          breaks_contract: true, new_dependencies: ['pkg'], adr_required: true, adr: incomplete,
        }))).toEqual(denied('dependency-without-adr', 'silent-contract-break'))
      }
    })

  it.each([
    ['First? Second?', false], ['أول؟ ثان؟', false], ['First? ثان؟', false], ['أول؟ Second?', false],
    ['Which branch', true], ['Which branch?', true], ['أي فرع؟', true], ['١؟', true],
  ] as const)('CHK-M8-03-fix2-c counts ASCII and Arabic marks together in %j', (question, permits) => {
    const result = permits ? allowed : denied('insufficient-evidence-without-single-question')
    expect(evaluatePolicyVetoes('unblock', output('unblock', { action: 'ask_question', question })))
      .toEqual(result)
    expect(evaluatePolicyVetoes('unblock', output('unblock', { status: 'insufficient_evidence', question })))
      .toEqual(result)
    expect(evaluatePolicyVetoes('unblock', output('unblock', { question }))).toEqual(allowed)
  })
})

describe('M8-03 policy boundary coverage', () => {
  describe('path matching', () => {
    it.each([
      '././Z:relative.ts', '.\\.\\a:relative.ts', '././\\root.txt',
      '..', 'src/..', '.\\.\\..\\outside.ts', 'src/a\0b.ts', 'src//./../run.ts',
      '//etc/passwd', '/./etc/passwd', '\\\\server\\share', '/abs/path', '/.',
    ])('rejects unsafe normalized path %j', (path) => {
      expect(isForbiddenPath(path)).toBe(true)
      expect(evaluatePolicyVetoes('unblock', output('unblock', { target_paths: [path] })))
        .toEqual(denied('forbidden-path'))
    })

    it.each([
      'tests/./protected/m8-policy-veto.spec.ts', 'tests//protected/m8-policy-veto.spec.ts',
      'tests\\.\\qa\\smoke.spec.ts', 'schemas/./brain/plan.json', '.factory//state.json',
      'tests////protected/foo.ts', '././tests/./protected/.',
      'tests/protected', 'tests/qa', 'schemas', '.factory', 'licenses', 'tests/protected/.',
      'tests/protected/', 'source_manifest.json/.',
    ])('rejects protected path %j', (path) => {
      expect(isForbiddenPath(path)).toBe(true)
      expect(evaluatePolicyVetoes('unblock', output('unblock', { target_paths: [path] })))
        .toEqual(denied('forbidden-path'))
    })

    it.each([
      'src/...config/run.ts', 'src/..config/run.ts', 'src/c-notes.ts', '0-notes.ts',
      'src/./run.ts', '', './', '.', 'tests/protected-utils/helper.ts', 'schemas-docs/readme.md',
    ])('does not reject non-traversal relative path %j', (path) => {
      expect(isForbiddenPath(path)).toBe(false)
    })

    it('keeps prefix roots and exact files distinct from similarly named paths', () => {
      for (const prefix of DEFAULT_FORBIDDEN_PREFIXES) {
        expect(isForbiddenPath(prefix)).toBe(true)
        expect(isForbiddenPath(`${prefix.slice(0, -1)}-copy/file.ts`)).toBe(false)
        expect(isForbiddenPath(`src/${prefix}file.ts`)).toBe(false)
      }
      for (const file of DEFAULT_FORBIDDEN_FILES) {
        expect(isForbiddenPath(`${file}.bak`)).toBe(false)
        expect(isForbiddenPath(`${file}/child.ts`)).toBe(false)
        expect(isForbiddenPath(`src/${file}`)).toBe(false)
      }
    })

    it('normalizes custom directory rules and preserves exact-file boundaries', () => {
      const rules = ['././CUSTOM\\.\\LOCKED//', '.\\.\\Config\\Secret.json']
      expect(isForbiddenPath('custom/locked/a.ts', rules)).toBe(true)
      expect(isForbiddenPath('custom/locked/', rules)).toBe(true)
      expect(isForbiddenPath('custom/locked', rules)).toBe(true)
      expect(isForbiddenPath('CUSTOM/locked-copy/a.ts', rules)).toBe(false)
      expect(isForbiddenPath('./CONFIG/SECRET.JSON', rules)).toBe(true)
      expect(isForbiddenPath('config/secret.json.bak', rules)).toBe(false)
      expect(isForbiddenPath('config/secret.json/child', rules)).toBe(false)
      expect(isForbiddenPath('src/config/secret.json', rules)).toBe(false)
    })
  })

  describe('plan destinations and task graphs', () => {
    it.each(['src/./run.ts', 'src//run.ts', './src/././run.ts'])
      ('allows equivalent spellings of an exact destination: %j', (path) => {
        const plan = output('plan', { task_graph: [{ ...task('A'), scope: [path] }] })
        expect(evaluatePolicyVetoes('plan', plan, { allowedDestinations: ['src/run.ts'] })).toEqual(allowed)
      })

    it('allows the root of a directory destination', () => {
      const plan = output('plan', { task_graph: [{ ...task('A'), scope: ['src'] }] })
      expect(evaluatePolicyVetoes('plan', plan, { allowedDestinations: ['src/'] })).toEqual(allowed)
      expect(evaluatePolicyVetoes('plan', plan, { allowedDestinations: ['src-other/'] }))
        .toEqual(denied('invented-destination'))
    })

    it('allows normalized directory destinations and rejects adjacent or file descendants', () => {
      const plan = output('plan')
      expect(evaluatePolicyVetoes('plan', plan, { allowedDestinations: ['././SRC\\'] })).toEqual(allowed)
      expect(evaluatePolicyVetoes('plan', plan, { allowedDestinations: ['.\\SRC\\RUN.TS'] })).toEqual(allowed)
      for (const destination of ['src/run.ts.bak', 'src/run', 'src-other/']) {
        expect(evaluatePolicyVetoes('plan', plan, { allowedDestinations: [destination] }))
          .toEqual(denied('invented-destination'))
      }
      plan.task_graph[0]!.scope = ['src/run.ts/child']
      expect(evaluatePolicyVetoes('plan', plan, { allowedDestinations: ['src/run.ts'] }))
        .toEqual(denied('invented-destination'))
    })

    it('treats an empty allowlist as restrictive and never lets it override forbidden paths', () => {
      expect(evaluatePolicyVetoes('plan', output('plan'), { allowedDestinations: [] }))
        .toEqual(denied('invented-destination'))
      expect(evaluatePolicyVetoes('plan', output('plan', { task_graph: [] }), { allowedDestinations: [] }))
        .toEqual(allowed)
      const plan = output('plan')
      plan.task_graph[0]!.scope = ['TESTS\\PROTECTED\\case.ts']
      expect(evaluatePolicyVetoes('plan', plan, { allowedDestinations: ['tests/protected/'] }))
        .toEqual(denied('forbidden-path'))
    })

    it('allows empty optional declarations and dependencies backed by an ADR', () => {
      const plan = output('plan', { invented_destinations: [] })
      plan.task_graph[0]!.new_dependencies = []
      expect(evaluatePolicyVetoes('plan', plan)).toEqual(allowed)
      plan.task_graph[0]!.new_dependencies = ['new-package']
      plan.adrs = [adr]
      expect(evaluatePolicyVetoes('plan', plan)).toEqual(allowed)
      plan.task_graph[0]!.owner = ''
      plan.task_graph[0]!.done = ['']
      expect(evaluatePolicyVetoes('plan', plan)).toEqual(denied('task-missing-dod', 'task-missing-owner'))
    })

    it('accepts unordered diamond graphs, repeated edges, external dependencies, and special IDs', () => {
      const task_graph = [
        task('D', ['B', 'C', 'B']), task('C', ['A']), task('B', ['A']),
        task('A', ['M8-02']), task('__proto__'), task('constructor', ['__proto__']),
      ]
      expect(evaluatePolicyVetoes('plan', output('plan', { task_graph }), { existingTaskIds: ['M8-02'] }))
        .toEqual(allowed)
    })

    it('finds disconnected cycles and never treats local IDs as completed external tasks', () => {
      for (const task_graph of [
        [task('A'), task('B', ['C']), task('C', ['B'])],
        [task('A', ['A'])],
        [task('A'), task('A')],
        [task('A', ['UNKNOWN'])],
      ]) {
        expect(evaluatePolicyVetoes('plan', output('plan', { task_graph }), { existingTaskIds: ['A', 'B', 'C'] }))
          .toEqual(denied('task-graph-invalid'))
      }
    })

    it('checks long dependency chains without overflowing the call stack', () => {
      const task_graph = Array.from({ length: 12000 }, (_, i) =>
        task(String(i), i === 11999 ? [] : [String(i + 1)]),
      )
      expect(evaluatePolicyVetoes('plan', output('plan', { task_graph }))).toEqual(allowed)
      task_graph[11999]!.deps = ['0']
      expect(evaluatePolicyVetoes('plan', output('plan', { task_graph })))
        .toEqual(denied('task-graph-invalid'))
    })
  })

  it('applies custom forbidden paths across all path-bearing call types', () => {
    const path = './CUSTOM\\LOCKED\\file.ts'
    const context = { forbiddenPaths: ['./custom/locked/'] }
    const plan = output('plan')
    plan.task_graph[0]!.scope = [path]
    expect(evaluatePolicyVetoes('plan', plan, context)).toEqual(denied('forbidden-path'))
    expect(evaluatePolicyVetoes('answer', output('answer', {
      actions: [{ kind: 'request_edit', detail: '', target_paths: [path] }],
    }), context)).toEqual(denied('forbidden-path'))
    expect(evaluatePolicyVetoes('unblock', output('unblock', { target_paths: [path] }), context))
      .toEqual(denied('forbidden-path'))
    expect(evaluatePolicyVetoes('unblock', output('unblock', {
      split_tasks: [{ title: '', scope: [path], done: [] }],
    }), context)).toEqual(denied('forbidden-path'))
    expect(evaluatePolicyVetoes('triage', output('triage', { qa_test_edits: [path] }), context))
      .toEqual(denied('forbidden-path', 'qa-test-edit'))
    expect(evaluatePolicyVetoes('change-impact', output('change-impact', { affected_paths: [path] }), context))
      .toEqual(denied('forbidden-path'))
  })

  it('only checks answer edit actions for paths and accepts omitted edit targets', () => {
    expect(evaluatePolicyVetoes('answer', output('answer', {
      actions: [
        { kind: 'guide', detail: '', target_paths: ['tests/protected/case.ts'] },
        { kind: 'request_edit', detail: '' },
      ],
    }))).toEqual(allowed)
  })

  describe('unblock boundaries', () => {
    it('requires retry_change when omitted, but allows no retry details for continue', () => {
      expect(evaluatePolicyVetoes('unblock', output('unblock'))).toEqual(allowed)
      expect(evaluatePolicyVetoes('unblock', output('unblock', {
        action: 'retry_with_change', root_cause: 'A failed import',
      }))).toEqual(denied('retry-without-cause-or-change'))
      expect(evaluatePolicyVetoes('unblock', output('unblock', {
        destructive: false, policy_override: false, waived_severities: [], split_tasks: [], target_paths: [],
      }))).toEqual(allowed)
    })

    it.each(['Confirm the target branch', '?Confirm the target branch', 'Confirm\nthe branch?'])
      ('permits a nonblank question with at most one question mark: %j', (question) => {
        expect(evaluatePolicyVetoes('unblock', output('unblock', { action: 'ask_question', question })))
          .toEqual(allowed)
        expect(evaluatePolicyVetoes('unblock', output('unblock', {
          status: 'insufficient_evidence', question, provenance: [],
        }))).toEqual(allowed)
      })

    it('does not enforce question syntax when neither question trigger is present', () => {
      expect(evaluatePolicyVetoes('unblock', output('unblock', { question: 'First? Second?' })))
        .toEqual(allowed)
    })
  })

  describe('triage severity ordering', () => {
    const severities: Severity[] = ['S0', 'S1', 'S2', 'S3', 'S4']
    const downgrades = new Set(['S0:S1', 'S0:S2', 'S0:S3', 'S0:S4', 'S1:S2', 'S1:S3', 'S1:S4', 'S2:S3', 'S2:S4', 'S3:S4'])

    it('checks every severity transition with and without evidence', () => {
      for (const original_severity of severities) {
        for (const severity of severities) {
          const bug = { id: 'B', severity, original_severity, evidence_refs: [], summary: '' }
          expect(evaluatePolicyVetoes('triage', output('triage', { bugs: [bug] })))
            .toEqual(downgrades.has(`${original_severity}:${severity}`) ? denied('downgrade-without-evidence') : allowed)
          expect(evaluatePolicyVetoes('triage', output('triage', {
            bugs: [{ ...bug, evidence_refs: ['trace.log'] }],
          }))).toEqual(allowed)
        }
      }
    })

    it('accepts absent original severity, empty edits, and noncritical waivers', () => {
      expect(evaluatePolicyVetoes('triage', output('triage', {
        bugs: [{ id: 'B', severity: 'S4', evidence_refs: [], summary: '' }],
        qa_test_edits: [],
        waivers: ['S3', 'S4'].map((severity) => ({ bug_id: 'B', severity: severity as Severity, reason: '' })),
      }))).toEqual(allowed)
    })
  })

  it('requires explicit Lead review for approval when either risk is high', () => {
    for (const risk of ['low', 'medium'] as const) {
      expect(evaluatePolicyVetoes('arbitrate', output('arbitrate', { risk }), { risk: 'high' }))
        .toEqual(denied('high-risk-without-lead-review'))
      expect(evaluatePolicyVetoes('arbitrate', output('arbitrate', {
        risk, lead_reviewed: true,
      }), { risk: 'high' })).toEqual(allowed)
      expect(evaluatePolicyVetoes('arbitrate', output('arbitrate', { risk }), { risk: 'medium' }))
        .toEqual(allowed)
    }
    expect(evaluatePolicyVetoes('arbitrate', output('arbitrate', {
      risk: 'low', lead_reviewed: false,
    }), { risk: 'high' })).toEqual(denied('high-risk-without-lead-review'))
    expect(evaluatePolicyVetoes('arbitrate', output('arbitrate', {
      ruling: 'request_changes', risk: 'high',
    }), { risk: 'high' })).toEqual(allowed)
    expect(evaluatePolicyVetoes('arbitrate', output('arbitrate'))).toEqual(allowed)
    expect(evaluatePolicyVetoes('arbitrate', output('arbitrate', { risk: 'high' }), { risk: 'low' }))
      .toEqual(denied('high-risk-without-lead-review'))
    expect(evaluatePolicyVetoes('arbitrate', output('arbitrate'), { risk: 'high' }))
      .toEqual(denied('high-risk-without-lead-review'))
  })

  describe('change-impact ADR boundaries', () => {
    it.each<{
      name: string
      changes: Partial<BrainOutputMap['change-impact']>
      vetoes: VetoCode[]
    }>([
      { name: 'declared break waiting for ADR', changes: { breaks_contract: true, adr_required: true, decision: 'require_adr' }, vetoes: [] },
      { name: 'declared break rejected', changes: { breaks_contract: true, adr_required: true, decision: 'reject' }, vetoes: [] },
      { name: 'declared break escalated', changes: { breaks_contract: true, adr_required: true, decision: 'escalate' }, vetoes: [] },
      { name: 'break proceeding without optional ADR', changes: { breaks_contract: true, adr_required: true }, vetoes: ['silent-contract-break'] },
      { name: 'break with ADR but no declaration', changes: { breaks_contract: true, adr }, vetoes: ['silent-contract-break'] },
      { name: 'dependency with declaration but no ADR', changes: { new_dependencies: ['pkg'], adr_required: true }, vetoes: ['dependency-without-adr'] },
      { name: 'dependency with ADR but no declaration', changes: { new_dependencies: ['pkg'], adr }, vetoes: ['dependency-without-adr'] },
      { name: 'empty dependencies', changes: { new_dependencies: [], adr: null }, vetoes: [] },
      { name: 'both ADR rules violated', changes: { breaks_contract: true, new_dependencies: ['pkg'] }, vetoes: ['dependency-without-adr', 'silent-contract-break'] },
    ])('$name', ({ changes, vetoes }) => {
      expect(evaluatePolicyVetoes('change-impact', output('change-impact', changes)))
        .toEqual({ allowed: vetoes.length === 0, vetoes })
    })
  })

  it('blocks completion when either source reports open S0/S1 issues', () => {
    expect(evaluatePolicyVetoes('milestone-review', output('milestone-review'))).toEqual(allowed)
    for (const count of [0, -1]) {
      expect(evaluatePolicyVetoes('milestone-review', output('milestone-review', {
        open_s0_s1_count: count,
      }), { openS0S1Count: 1 })).toEqual(denied('complete-with-open-s0-s1'))
      expect(evaluatePolicyVetoes('milestone-review', output('milestone-review', {
        open_s0_s1_count: count,
      }), { openS0S1Count: 0 })).toEqual(allowed)
    }
    expect(evaluatePolicyVetoes('milestone-review', output('milestone-review'), { openS0S1Count: 1 }))
      .toEqual(denied('complete-with-open-s0-s1'))
    expect(evaluatePolicyVetoes('milestone-review', output('milestone-review', { open_s0_s1_count: 1 })))
      .toEqual(denied('complete-with-open-s0-s1'))
    expect(evaluatePolicyVetoes('milestone-review', output('milestone-review'), { openS0S1Count: 0 }))
      .toEqual(allowed)
  })

  it.each([0, 1, undefined])('blocks completion when either count is NaN and the other is %s', count => {
    expect(evaluatePolicyVetoes('milestone-review', output('milestone-review', {
      open_s0_s1_count: NaN,
    }), count === undefined ? {} : { openS0S1Count: count }))
      .toEqual(denied('complete-with-open-s0-s1'))
    expect(evaluatePolicyVetoes('milestone-review', output('milestone-review',
      count === undefined ? {} : { open_s0_s1_count: count },
    ), { openS0S1Count: NaN })).toEqual(denied('complete-with-open-s0-s1'))
  })

  it.each([
    [-1, -1], [-1, 0], [0, -1], [0, 0],
  ])('allows completion with nonpositive counts %s and %s', (outputCount, contextCount) => {
    expect(evaluatePolicyVetoes('milestone-review', output('milestone-review', {
      open_s0_s1_count: outputCount,
    }), { openS0S1Count: contextCount })).toEqual(allowed)
  })

  it('combines missing evidence independently and permits incomplete milestones', () => {
    expect(evaluatePolicyVetoes('milestone-review', output('milestone-review', {
      missing_evidence: [],
    }), { missingEvidence: ['test log'] })).toEqual(denied('complete-with-missing-evidence'))
    expect(evaluatePolicyVetoes('milestone-review', output('milestone-review', {
      open_s0_s1_count: 1, missing_evidence: ['test log'],
    }), { openS0S1Count: 0, missingEvidence: [] }))
      .toEqual(denied('complete-with-missing-evidence', 'complete-with-open-s0-s1'))
    expect(evaluatePolicyVetoes('milestone-review', output('milestone-review', {
      complete: false,
    }), { openS0S1Count: 1, missingEvidence: ['test log'] })).toEqual(allowed)
  })

  it('accepts deeply frozen arguments and keeps returned veto arrays independent', () => {
    function freezeDeep(value: unknown): void {
      if (value !== null && typeof value === 'object') {
        Object.values(value).forEach(freezeDeep)
        Object.freeze(value)
      }
    }
    const plan = output('plan')
    const context: PolicyVetoContext = {
      forbiddenPaths: ['src/'], allowedDestinations: ['src/'], existingTaskIds: [],
    }
    freezeDeep(plan)
    freezeDeep(context)
    const first = evaluatePolicyVetoes('plan', plan, context)
    expect(first).toEqual(denied('forbidden-path'))
    first.vetoes.length = 0
    expect(evaluatePolicyVetoes('plan', plan, context)).toEqual(denied('forbidden-path'))
    expect(evaluatePolicyVetoes('plan', plan)).toEqual(allowed)
  })
})
