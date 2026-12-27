import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openStore } from '../supervisor/src/app/store.ts'
import {
  sanitizeCliDetail, sanitizeCliText, stringifyCliJson, writeCliJson, writeCliStderr, writeCliStdout,
} from '../supervisor/src/cli/output.ts'
import { sanitizeLine } from '../supervisor/src/sources/github/event.ts'

const cli = fileURLToPath(new URL('../supervisor/src/cli/main.ts', import.meta.url))
const marks = '\u061c\u200e\u200f'
const hostile = 'bad\u001b[31m' + marks + '\nnext'
const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/

it('normalizes CRLF and broken UTF-16 without joining text around controls', () => {
  expect(sanitizeCliText('أ\tب\r\n\ud800\r!\nEND_\u202eEVIDENCE_ITEM')).toBe('أ\tب\n\ufffd\ufffd!\nEND_\ufffdEVIDENCE_ITEM')
  const forbidden = '\0\b\v\u001b\u001f\u007f\u0080\u009f' + marks + '\u202a\u202e\u2066\u2069'
  expect(sanitizeCliText(forbidden)).toBe('\ufffd'.repeat(forbidden.length))
  expect(sanitizeCliText('\u200b\u200c\u200d\ufeff')).toBe('\u200b\u200c\u200d\ufeff')
})

it('flattens error messages and non-Error values through the same single-line policy', () => {
  expect(sanitizeCliDetail(new Error(hostile))).toBe('bad[31mnext')
  expect(sanitizeCliDetail(hostile)).toBe('bad[31mnext')
  expect(sanitizeCliDetail(42)).toBe('42')
  expect(sanitizeCliDetail('😀'.repeat(201))).toBe('😀'.repeat(200))
})

it('escapes controls in JSON keys and values without changing parsed data', () => {
  const value = { [marks]: [hostile, '\u007f\u0080\u009f\u202a\u202e\u2066\u2069', '\\u061c', '\ud800'] }
  const encoded = stringifyCliJson(value)
  expect(encoded).toContain('"\\u061c\\u200e\\u200f"')
  expect(encoded).toContain('\\u007f\\u0080\\u009f\\u202a\\u202e\\u2066\\u2069')
  expect(encoded).not.toMatch(controls)
  expect(JSON.parse(encoded)).toEqual(value)
})

it.each([undefined, () => {}, Symbol('x')])('encodes an unsupported top-level value as null (%s)', (value) => {
  expect(stringifyCliJson(value)).toBe('null')
})

it('writes a complete JSON line for undefined', () => {
  let output = ''
  const stream = { write(chunk: string | Uint8Array) { output += chunk; return true } }
  writeCliJson(undefined, stream)
  expect(output).toBe('null\n')
})

it('terminates each write with LF and preserves intentional line breaks', () => {
  let output = ''
  const stream = { write(chunk: string | Uint8Array) { output += chunk; return true } }
  writeCliStdout('a\u061c', stream)
  writeCliStderr('b\u200e\r\n', stream)
  writeCliStdout('c\n\n', stream)
  writeCliStderr('', stream)
  writeCliJson(marks, stream)
  expect(output).toBe('a\ufffd\nb\ufffd\nc\n\n\n"\\u061c\\u200e\\u200f"\n')
})

it('strips direction marks and zero-width characters from single lines', () => {
  expect(sanitizeLine('أ' + marks + '\u200b\u200c\u200d\ufeffب')).toBe('أب')
})

it('keeps direct stream writes out of the CLI entry point', () => {
  const source = readFileSync(cli, 'utf8')
  expect(source.match(/process\s*\.\s*std(?:out|err)\s*\.\s*write\b/g) ?? []).toEqual([])
})

describe('CLI output', () => {
  let cwd: string
  beforeEach(() => {
    // Leave room for the offending filename within the 200-code-point error detail.
    cwd = mkdtempSync(join(tmpdir(), 'cli-' + randomUUID().slice(0, 8) + '-'))
  })
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  })

  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 5000 })
    if (result.error) throw result.error
    return result
  }

  it.each(['--', ''])('keeps an invalid status argument on the first usage line (prefix "%s")', (prefix) => {
    const result = run('status', prefix + hostile)
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).not.toMatch(controls)
    expect(result.stderr.split('\n')).toEqual([
      expect.stringContaining(prefix + 'bad[31mnext'),
      expect.stringContaining('الاستخدام: factory status'),
      '',
    ])
  })

  it('keeps a missing state directory diagnostic to the label and one detail line', () => {
    const result = run('status', '--state-dir', hostile, '--json')
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).not.toMatch(controls)
    expect(result.stderr).toMatch(/^[^\n]+\nالتفاصيل: [^\n]+\n$/)
  })

  it('classifies a missing database even when the state directory exceeds 210 characters', () => {
    const stateDir = join(cwd, 'missing').padEnd(220, 'x')
    const result = run('status', '--state-dir', stateDir)
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toMatch(/^قاعدة البيانات مفقودة أو تعذر فتحها\nالتفاصيل: [^\n]{1,200}\n$/u)
  })

  it('scrubs the filesystem error when init cannot stat a repository', () => {
    const result = run('init', '--state-dir', hostile, '--repo', hostile)
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).not.toMatch(controls)
    expect(result.stderr).toMatch(/^تعذر تنفيذ الأمر: [^\n]*bad\[31mnext[^\n]*\n$/)
  })

  function seedInvalidBudgetLevel(level: string) {
    const db = openStore(join(cwd, 'state.sqlite'))
    try {
      const project = randomUUID()
      const now = new Date().toISOString()
      db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(project, 'Test', now)
      // Simulate a corrupted row in this disposable database.
      db.exec('PRAGMA ignore_check_constraints = ON')
      db.prepare("INSERT INTO budget_caps (project_id, level, key, cap_units, updated_at) VALUES (?, ?, '', 1, ?)")
        .run(project, level, now)
    } finally {
      db.close()
    }
  }

  it('prevents a corrupt database value from injecting a second status detail', () => {
    seedInvalidBudgetLevel(hostile)
    const result = run('status', '--state-dir', cwd)
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('بيانات قاعدة البيانات غير صالحة أو تعذرت قراءتها\nالتفاصيل: status: invalid budget level bad[31mnext\n')
  })

  it.each([
    ['unable to open database file', 'قاعدة البيانات مفقودة أو تعذر فتحها'],
    ['unsupported schema version', 'إصدار مخطط قاعدة البيانات غير مدعوم'],
  ])('classifies "%s" beyond the displayed detail limit', (reason, label) => {
    // SQLite may omit the path from open errors. Force the reason past the limit on every host.
    seedInvalidBudgetLevel(hostile + 'x'.repeat(220) + reason)
    const result = run('status', '--state-dir', cwd)
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    const detail = 'status: invalid budget level bad[31mnext'.padEnd(200, 'x')
    expect(result.stderr).toBe(label + '\nالتفاصيل: ' + detail + '\n')
  })

  it('replaces controls in status text and preserves the stored value in JSON', () => {
    const prefix = randomUUID()
    const owner = prefix + marks + '\u007f\u009b'
    const db = openStore(join(cwd, 'state.sqlite'))
    try {
      db.prepare("INSERT INTO supervisor_lease (id, owner_id, generation, heartbeat_ms, status) VALUES (1, ?, 1, ?, 'active')")
        .run(owner, Date.now())
    } finally {
      db.close()
    }
    const json = run('status', '--state-dir', cwd, '--json')
    expect(json.status, json.stderr).toBe(0)
    expect(json.stdout).not.toMatch(controls)
    expect(JSON.parse(json.stdout).lease.ownerId).toBe(owner)
    const text = run('status', '--state-dir', cwd)
    expect(text.status, text.stderr).toBe(0)
    expect(text.stdout).not.toMatch(controls)
    expect(text.stdout).toContain(prefix + '\ufffd'.repeat(5))
  })
})
