import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { DEFAULT_FORBIDDEN_FILES, DEFAULT_FORBIDDEN_PREFIXES, evaluatePolicyVetoes } from '../supervisor/src/brain/policy-veto.ts'
import { BRAIN_SCHEMA_VERSION, type BrainOutputMap, CardMetadataSchema } from '../supervisor/src/brain/schemas.ts'
import { pathInScope } from '../supervisor/src/core/scope.ts'

function split(scope: string[], targetPaths: string[] = []): BrainOutputMap['unblock'] {
  return {
    schema_version: BRAIN_SCHEMA_VERSION,
    call_id: randomUUID(),
    status: 'ok',
    provenance: [{ source: 'spec', ref: 'M9-01', claim: 'Split the task' }],
    confidence: 1,
    policy_check: { allowed: true, vetoes: [] },
    root_cause: 'Scope too broad',
    evidence: [{ source: 'ci', claim: 'Out-of-scope changes' }],
    action: 'split_task',
    question: null,
    stop: false,
    target_paths: targetPaths,
    split_tasks: [{ title: 'Fix scope', scope, done: ['Scope checks pass'] }],
  }
}

describe('CHK-M9-01-a scope containment', () => {
  it('checks every split scope but keeps point targets literal', () => {
    const safe = split(['tests/unit/'], ['tests', 'tests/**'])
    expect(evaluatePolicyVetoes('unblock', safe).vetoes).toEqual([])
    const broad = split(['tests/unit/', './tests'])
    expect(evaluatePolicyVetoes('unblock', broad).vetoes).toEqual(['forbidden-path'])
  })

  it('keeps accepted scope entries disjoint from concrete default forbidden paths', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...DEFAULT_FORBIDDEN_PREFIXES, ...DEFAULT_FORBIDDEN_FILES),
        fc.array(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 1, maxLength: 5 }),
        (rule, suffix) => {
          const path = rule.endsWith('/') ? rule + suffix.join('/') : rule
          const parts = path.split('/')
          const ancestors = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
          const sibling = parts[0] + '-other'
          for (const entry of ['.', ...ancestors, sibling]) {
            const result = evaluatePolicyVetoes('unblock', split([entry]))
            expect(result.allowed).toBe(entry === sibling)
            if (result.allowed) expect(pathInScope(path, [entry])).toBe(false)
          }
        },
      ),
    )
  })

  it('protects a custom file through any parent glob without blocking sibling directories', () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 1, maxLength: 5 }),
        fc.constantFrom('*', 'file?.ts', '[ab]', '{one,two}'),
        (segments, glob) => {
          const parent = ['src', ...segments].join('/')
          const context = { forbiddenPaths: ['./' + parent.toUpperCase() + '\\locked\\index.ts'] }
          const vetoes = (scope: string) => evaluatePolicyVetoes('unblock', split([scope]), context).vetoes
          expect(vetoes(parent + '/' + glob)).toEqual(['forbidden-path'])
          expect(vetoes(parent + '-other/' + glob)).toEqual([])
        },
      ),
    )
  })
})

describe('CHK-M9-01-c context diagnostics', () => {
  const cli = fileURLToPath(new URL('../supervisor/src/cli/main.ts', import.meta.url))

  it('sanitizes context details and keeps the JSON error code stable', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'm9-01-' + randomUUID() + '-'))
    try {
      writeFileSync(join(cwd, 'split.json'), JSON.stringify(split(['src/'])))
      writeFileSync(join(cwd, 'context.json'), JSON.stringify({
        openS0S1Count: -1,
        ['bad\u202e\u001b\u200bkey']: true,
      }))
      const args = [cli, 'brain', 'validate', '--type', 'unblock', '--file', 'split.json']
      const run = (...flags: string[]) => {
        const result = spawnSync(process.execPath, [...args, ...flags], {
          cwd, encoding: 'utf8', windowsHide: true, timeout: 5_000,
        })
        if (result.error) throw result.error
        return result
      }

      const invalid = run('--json', '--context', 'context.json')
      expect(invalid.status).toBe(1)
      expect(invalid.stderr).toContain('invalid-context')
      expect(invalid.stderr).toContain('openS0S1Count')
      expect(invalid.stderr).not.toMatch(/[\u202e\u001b\u200b]/)
      expect(invalid.stdout).toMatch(/^[^\n]+\n$/)
      expect(JSON.parse(invalid.stdout)).toEqual({ allowed: false, vetoes: [], errors: ['invalid-context'] })

      const missing = run('--context', 'missing.json')
      expect(missing.status).toBe(1)
      expect(missing.stdout).toBe('')
      expect(missing.stderr).toContain('unreadable-context')
      expect(run('--context').status).toBe(2)
      expect(run('--context', 'context.json', '--context', 'context.json').status).toBe(2)
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
    }
  })
})

describe('CHK-M9-01-d Unicode capabilities', () => {
  const schema = JSON.parse(readFileSync(new URL('../schemas/cards/card.schema.json', import.meta.url), 'utf8'))
  const pattern = new RegExp(schema.properties.capabilities.items.pattern, 'u')

  it.each([
    ['𝟞', true], ['𐐀', true], ['½', true], ['Ⅷ', true], ['\u0301', false], ['🧰—', false],
  ] as const)('validates %s consistently across schemas', (value, valid) => {
    const card = {
      card_id: randomUUID(), role: 'builder', layer: 'stack', card_version: '1.0.0',
      capabilities: ['edit', value], forbidden_paths: [],
    }
    expect(pattern.test(value)).toBe(valid)
    expect(CardMetadataSchema.safeParse(card).success).toBe(valid)
  })
})
