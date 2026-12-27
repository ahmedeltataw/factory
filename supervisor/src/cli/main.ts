#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readStatus, formatStatus, type Status } from '../app/status.ts'

import { DEFAULT_STALE_AFTER_MS } from '../app/supervisor-lease.ts'
import { parseScope } from '../core/scope.ts'
import { PHASES, parseDeps, type PhaseName } from '../core/graph.ts'
import { sanitizeCliDetail, writeCliJson, writeCliStderr, writeCliStdout } from './output.ts'

interface ParsedArgs {
  readonly stateDir: string
  readonly json: boolean
  readonly staleAfterMs: number
  readonly watch: boolean
  readonly intervalMs: number
  readonly count?: number
}

class ArgumentError extends Error {}

function usage(message: string): never {
  throw new ArgumentError(message)
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  if (argv.length === 0 || argv[0] !== 'status') usage('الأمر غير مدعوم؛ الأمر الوحيد هو "status"')
  let stateDir: string | undefined
  let json = false
  let staleAfterMs: number | undefined
  let watch = false
  let intervalMs: number | undefined
  let count: number | undefined

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) usage('وسيطة غير متوقعة')
    if (arg === '--state-dir') {
      if (stateDir !== undefined) usage('الخيار --state-dir مكرر')
      if (i + 1 >= argv.length) usage('القيمة مفقودة للخيار --state-dir')
      stateDir = argv[++i]
      if (stateDir === undefined || stateDir === '' || stateDir.startsWith('-')) usage('قيمة غير صالحة للخيار --state-dir')
    } else if (arg === '--stale-after-ms') {
      if (staleAfterMs !== undefined) usage('الخيار --stale-after-ms مكرر')
      const value = argv[++i]
      if (value === undefined || !/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
        usage('قيمة غير صالحة للخيار --stale-after-ms')
      }
      staleAfterMs = Number(value)
    } else if (arg === '--json') {
      if (json) usage('الخيار --json مكرر')
      json = true
    } else if (arg === '--watch') {
      if (watch) usage('الخيار --watch مكرر')
      watch = true
    } else if (arg === '--interval-ms') {
      if (intervalMs !== undefined) usage('الخيار --interval-ms مكرر')
      const value = argv[++i]
      if (value === undefined || !/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        usage('قيمة غير صالحة للخيار --interval-ms')
      }
      const n = Number(value)
      if (n < 200 || n > 60000) {
        usage('قيمة غير صالحة للخيار --interval-ms')
      }
      intervalMs = n
    } else if (arg === '--count') {
      if (count !== undefined) usage('الخيار --count مكرر')
      const value = argv[++i]
      if (value === undefined || !/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        usage('قيمة غير صالحة للخيار --count')
      }
      const n = Number(value)
      if (n < 1) {
        usage('قيمة غير صالحة للخيار --count')
      }
      count = n
    } else if (arg.startsWith('-')) {
      usage(`الخيار غير معروف: ${arg}`)
    } else {
      usage(`وسيطة غير متوقعة: ${arg}`)
    }
  }
  if (stateDir === undefined) usage('الخيار --state-dir مطلوب')
  if (intervalMs !== undefined && !watch) usage('الخيار --interval-ms يتطلب الخيار --watch')
  if (count !== undefined && !watch) usage('الخيار --count يتطلب الخيار --watch')

  return {
    stateDir,
    json,
    staleAfterMs: staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
    watch,
    intervalMs: intervalMs ?? 2000,
    count,
  }
}

async function run(argv: readonly string[]): Promise<number> {
  let parsed: ParsedArgs
  try {
    parsed = parseArgs(argv)
  } catch (error) {
    if (error instanceof ArgumentError) {
      writeCliStderr(`خطأ في الوسائط: ${sanitizeCliDetail(error)}\nالاستخدام: factory status --state-dir <مسار الحالة> [--json] [--stale-after-ms <عدد صحيح موجب>] [--watch [--interval-ms <200..60000>] [--count <عدد صحيح موجب>]]`)
      return 2
    }
    writeCliStderr('خطأ في تحليل الوسائط')
    return 2
  }

  const printSnapshot = (): number => {
    let status: Status
    try {
      status = readStatus(parsed.stateDir, { nowMs: Date.now(), staleAfterMs: parsed.staleAfterMs })
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      const label = rawMessage.includes('unsupported schema version')
        ? 'إصدار مخطط قاعدة البيانات غير مدعوم'
        : /unable to open database|cannot open|no such file/i.test(rawMessage)
          ? 'قاعدة البيانات مفقودة أو تعذر فتحها'
          : 'بيانات قاعدة البيانات غير صالحة أو تعذرت قراءتها'
      const message = sanitizeCliDetail(error)
      writeCliStderr(`${label}\nالتفاصيل: ${message}`)
      return 1
    }

    if (parsed.json) writeCliJson(status)
    else writeCliStdout(formatStatus(status))
    return 0
  }

  if (!parsed.watch) {
    return printSnapshot()
  }

  let snapshots = 0
  let interrupted = false
  const onSignal = () => { interrupted = true }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    while (!interrupted) {
      const code = printSnapshot()
      if (code !== 0) return code
      snapshots++
      if (parsed.count !== undefined && snapshots >= parsed.count) {
        break
      }
      await new Promise<void>((resolve) => {
        let check: NodeJS.Timeout | undefined
        const timer = setTimeout(() => {
          if (check !== undefined) clearInterval(check)
          resolve()
        }, parsed.intervalMs)
        check = setInterval(() => {
          if (interrupted) {
            clearTimeout(timer)
            clearInterval(check)
            resolve()
          }
        }, 50)
        check.unref()
      })
    }
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
  }

  return 0
}

async function runGitHub(argv: readonly string[]): Promise<number> {
  const action = argv[1]
  if (action !== 'approve' && action !== 'reject') {
    writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0648\u0633\u0627\u0626\u0637: factory github <approve|reject> --state-dir <path> --event <id>')
    return 2
  }
  const allowed = action === 'approve'
    ? ['--state-dir', '--event', '--command-id']
    : ['--state-dir', '--event', '--reason', '--command-id']
  const values: Record<string, string> = {}
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i]!
    const value = argv[++i]
    if (
      !allowed.includes(key) ||
      values[key] !== undefined ||
      value === undefined ||
      value.startsWith('-') ||
      !value.isWellFormed()
    ) {
      writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0648\u0633\u0627\u0626\u0637: factory github <approve|reject> --state-dir <path> --event <id>')
      return 2
    }
    if (key === '--event' && !/^[0-9]{1,20}$/.test(value)) {
      writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0648\u0633\u0627\u0626\u0637: factory github <approve|reject> --state-dir <path> --event <id>')
      return 2
    }
    if (key === '--state-dir' && !value.trim()) {
      writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0648\u0633\u0627\u0626\u0637: factory github <approve|reject> --state-dir <path> --event <id>')
      return 2
    }
    if (key === '--command-id' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0648\u0633\u0627\u0626\u0637: factory github <approve|reject> --state-dir <path> --event <id>')
      return 2
    }
    values[key] = value
  }
  if (values['--state-dir'] === undefined || values['--event'] === undefined) {
    writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0648\u0633\u0627\u0626\u0637: factory github <approve|reject> --state-dir <path> --event <id>')
    return 2
  }
  try {
    const path = join(values['--state-dir']!, 'state.sqlite')
    if (!existsSync(path)) throw new Error('missing database')
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
      const project = db.prepare('SELECT project_id FROM project_config').get() as { project_id: string } | undefined
      if (!project) throw new Error('missing project')
      const id = values['--command-id'] ?? randomUUID()
      const existing = db.prepare('SELECT created_at FROM commands WHERE id = ?').get(id) as { created_at: string } | undefined
      const { appendCommand } = await import('../app/commands.ts')
      const kind = action === 'approve' ? 'github.approve' : 'github.reject'
      const payload = action === 'approve'
        ? { eventId: values['--event']! }
        : { eventId: values['--event']!, reason: values['--reason'] ?? null }
      const result = appendCommand(db, {
        id,
        projectId: project.project_id,
        kind,
        payloadJson: JSON.stringify(payload),
        createdAt: existing?.created_at ?? new Date().toISOString(),
      })
      writeCliStdout(`${result} ${id}\n\u062a\u0645 \u062a\u0633\u062c\u064a\u0644 \u0627\u0644\u0623\u0645\u0631`)
      return 0
    } finally {
      db.close()
    }
  } catch (error) {
    writeCliStderr(`\u062a\u0639\u0630\u0631 \u062a\u0646\u0641\u064a\u0630 \u0627\u0644\u0623\u0645\u0631: ${sanitizeCliDetail(error)}`)
    return 1
  }
}

async function runLimitsQuotaBudget(argv: readonly string[]): Promise<number> {
  const [group, action] = argv
  const usage = (): number => { writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0648\u0633\u0627\u0626\u0637: factory limits|quota|budget'); return 2 }
  if (!['limits', 'quota', 'budget'].includes(group ?? '') || !['set', 'clear'].includes(action ?? '') || (group === 'limits' && action !== 'set')) return usage()
  const allowed = group === 'limits' ? ['--state-dir', '--command-id', '--max-parallel', '--clear-parallel']
    : group === 'quota' ? ['--state-dir', '--command-id', '--provider', ...(action === 'set' ? ['--window-ms', '--max-units'] : [])]
      : ['--state-dir', '--command-id', '--level', '--key', ...(action === 'set' ? ['--cap'] : [])]
  const values: Record<string, string> = {}
  let clearParallel = false
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i]!
    if (!allowed.includes(key)) return usage()
    if (key === '--clear-parallel') { if (clearParallel) return usage(); clearParallel = true; continue }
    const value = argv[++i]
    if (values[key] !== undefined || value === undefined || value.startsWith('-') || !value.trim() || !value.isWellFormed()) return usage()
    values[key] = value
  }
  if (!values['--state-dir'] || (values['--command-id'] !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(values['--command-id']))) return usage()
  if (group === 'limits' && (clearParallel === (values['--max-parallel'] !== undefined))) return usage()
  if (group === 'quota' && (!values['--provider'] || (action === 'set' && (!values['--window-ms'] || !values['--max-units'])))) return usage()
  if (group === 'budget' && (!values['--level'] || (action === 'set' && !values['--cap']))) return usage()
  const number = (key: string, minimum: number): number | undefined => {
    const value = values[key]
    if (value === undefined || !/^[0-9]+$/.test(value)) return undefined
    const n = Number(value)
    return Number.isSafeInteger(n) && n >= minimum ? n : undefined
  }
  const maxParallel = number('--max-parallel', 1)
  const windowMs = number('--window-ms', 1000)
  const maxUnits = number('--max-units', 1)
  const cap = number('--cap', 1)
  if ((group === 'limits' && !clearParallel && maxParallel === undefined) || (group === 'quota' && action === 'set' && (windowMs === undefined || maxUnits === undefined)) || (group === 'budget' && action === 'set' && cap === undefined)) return usage()
  const kind = group === 'limits' ? (clearParallel ? 'limits.clear' : 'limits.set') : `${group}.${action}`
  const payload = group === 'limits' ? (clearParallel ? {} : { maxParallel })
    : group === 'quota' ? (action === 'set' ? { provider: values['--provider'], windowMs, maxUnits } : { provider: values['--provider'] })
      : { level: values['--level'], ...(values['--key'] !== undefined ? { key: values['--key'] } : {}), ...(action === 'set' ? { cap } : {}) }
  try {
    const path = join(values['--state-dir']!, 'state.sqlite')
    if (!existsSync(path)) throw new Error('missing database')
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
      const project = db.prepare('SELECT project_id FROM project_config').get() as { project_id: string } | undefined
      if (!project) throw new Error('missing project')
      const id = values['--command-id'] ?? randomUUID()
      const existing = db.prepare('SELECT created_at FROM commands WHERE id = ?').get(id) as { created_at: string } | undefined
      const { appendCommand } = await import('../app/commands.ts')
      const result = appendCommand(db, { id, projectId: project.project_id, kind, payloadJson: JSON.stringify(payload), createdAt: existing?.created_at ?? new Date().toISOString() })
      writeCliStdout(`${result} ${id}\n\u062a\u0645 \u062a\u0633\u062c\u064a\u0644 \u0627\u0644\u0623\u0645\u0631`)
      return 0
    } finally { db.close() }
  } catch (error) {
    writeCliStderr(`\u062a\u0639\u0630\u0631 \u062a\u0646\u0641\u064a\u0630 \u0627\u0644\u0623\u0645\u0631: ${sanitizeCliDetail(error)}`)
    return 1
  }
}

async function runBrain(argv: readonly string[]): Promise<number> {
  const action = argv[1]
  const brainUsage = (): number => {
    writeCliStderr('خطأ في الوسائط: factory brain <validate|prompt|override>')
    return 2
  }
  if (action !== 'validate' && action !== 'prompt' && action !== 'override') return brainUsage()

  const allowed =
    action === 'validate'
      ? ['--type', '--file', '--context', '--json']
      : action === 'prompt'
        ? ['--type', '--card', '--stack', '--project', '--bundle', '--json']
        : ['--state-dir', '--author', '--reason', '--scope', '--call-id', '--expires-at', '--adr', '--command-id', '--json']

  const values: Record<string, string> = {}
  let json = false
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i]!
    if (!allowed.includes(key)) return brainUsage()
    if (key === '--json') {
      if (json) return brainUsage()
      json = true
      continue
    }
    const value = argv[++i]
    if (values[key] !== undefined || value === undefined || value.startsWith('-') || !value.trim() || !value.isWellFormed()) {
      return brainUsage()
    }
    values[key] = value
  }

  if (action === 'validate') {
    const { BRAIN_CALL_TYPES, PolicyVetoContextSchema, validateBrainOutput } = await import('../brain/schemas.ts')
    const { evaluatePolicyVetoes } = await import('../brain/policy-veto.ts')
    const callType = values['--type']
    const filePath = values['--file']
    if (callType === undefined || filePath === undefined || !(BRAIN_CALL_TYPES as readonly string[]).includes(callType)) {
      return brainUsage()
    }
    const reject = (message: string, errors: readonly string[]): number => {
      writeCliStderr(message)
      if (json) writeCliJson({ allowed: false, vetoes: [], errors })
      return 1
    }
    let raw: string
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch (error) {
      return reject(`تعذرت قراءة الملف: ${sanitizeCliDetail(error)}`, ['unreadable-file'])
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      return reject(`تنسيق JSON غير صالح: ${sanitizeCliDetail(error)}`, ['malformed-json'])
    }
    const typedCall = callType as import('../brain/schemas.ts').BrainCallType
    const validation = validateBrainOutput(typedCall, parsed)
    if (!validation.ok) {
      return reject(`فشل التحقق من مخطط المخرجات: ${validation.errors.map(sanitizeCliDetail).join('; ')}`, validation.errors)
    }
    const contextPath = values['--context']
    let context: import('../brain/policy-veto.ts').PolicyVetoContext | undefined
    if (contextPath !== undefined) {
      let contextRaw: string
      try {
        contextRaw = readFileSync(contextPath, 'utf8')
      } catch (error) {
        return reject(`تعذرت قراءة ملف السياق (unreadable-context): ${sanitizeCliDetail(error)}`, ['unreadable-context'])
      }
      let contextInput: unknown
      try {
        contextInput = JSON.parse(contextRaw)
      } catch (error) {
        return reject(`تنسيق JSON للسياق غير صالح (malformed-context-json): ${sanitizeCliDetail(error)}`, ['malformed-context-json'])
      }
      const result = PolicyVetoContextSchema.safeParse(contextInput)
      if (!result.success) {
        const details = result.error.issues.map((issue) => sanitizeCliDetail(
          [...issue.path, issue.message].join(': '),
        ))
        return reject(`سياق السياسة غير صالح (invalid-context): ${details.join('; ')}`, ['invalid-context'])
      }
      context = result.data
    }
    const veto = evaluatePolicyVetoes(typedCall, validation.data, context)
    if (json) {
      writeCliJson({ allowed: veto.allowed, vetoes: veto.vetoes })
    } else if (veto.allowed) {
      writeCliStdout('صالح: تم اجتياز التحقق من المخطط والسياسة')
    } else {
      writeCliStdout(`مرفوض بالسياسة: ${veto.vetoes.map(sanitizeCliDetail).join(', ')}`)
    }
    return veto.allowed ? 0 : 1
  }

  if (action === 'prompt') {
    const { BRAIN_CALL_TYPES } = await import('../brain/schemas.ts')
    const { CORE_CARD_ROLES, loadCoreCard, validateCard } = await import('../brain/cards.ts')
    const { buildBrainPrompt } = await import('../brain/prompt-prefix.ts')
    const callType = values['--type']
    const cardRole = values['--card']
    if (
      callType === undefined ||
      cardRole === undefined ||
      !(BRAIN_CALL_TYPES as readonly string[]).includes(callType) ||
      !(CORE_CARD_ROLES as readonly string[]).includes(cardRole)
    ) {
      return brainUsage()
    }
    let coreCard: import('../brain/cards.ts').ParsedRoleCard
    try {
      const role = cardRole as import('../brain/cards.ts').CoreCardRole
      coreCard = loadCoreCard(role)
    } catch (error) {
      writeCliStderr(`تعذر تحميل بطاقة الدور: ${sanitizeCliDetail(error)}`)
      return 1
    }

    const loadAddendum = (
      flag: '--stack' | '--project',
      layer: 'stack' | 'project',
    ): { ok: true; card: import('../brain/cards.ts').ParsedRoleCard | null } | { ok: false } => {
      const filePath = values[flag]
      if (filePath === undefined) return { ok: true, card: null }
      let raw: string
      try {
        raw = readFileSync(filePath, 'utf8')
      } catch (error) {
        writeCliStderr(`تعذرت قراءة بطاقة الطبقة: ${sanitizeCliDetail(error)}`)
        return { ok: false }
      }
      const validated = validateCard(raw, layer)
      if (!validated.ok) {
        writeCliStderr(`بطاقة الطبقة غير صالحة: ${validated.errors.map(sanitizeCliDetail).join('; ')}`)
        return { ok: false }
      }
      return { ok: true, card: validated.card }
    }

    const stack = loadAddendum('--stack', 'stack')
    if (!stack.ok) return 1
    const project = loadAddendum('--project', 'project')
    if (!project.ok) return 1

    let taskBundle: unknown = {}
    let untrustedEvidence: import('../brain/prompt-prefix.ts').UntrustedEvidenceItem[] = []
    if (values['--bundle'] !== undefined) {
      let raw: string
      try {
        raw = readFileSync(values['--bundle']!, 'utf8')
      } catch (error) {
        writeCliStderr(`تعذرت قراءة ملف الحزمة: ${sanitizeCliDetail(error)}`)
        return 1
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (error) {
        writeCliStderr(`تنسيق JSON غير صالح في ملف الحزمة: ${sanitizeCliDetail(error)}`)
        return 1
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
        || !Object.hasOwn(parsed, 'taskBundle') || !Object.hasOwn(parsed, 'untrustedEvidence')) {
        writeCliStderr('بنية ملف الحزمة غير صالحة')
        return 1
      }
      const bundleObj = parsed as Record<string, unknown>
      taskBundle = bundleObj.taskBundle
      if (!Array.isArray(bundleObj.untrustedEvidence)) {
        writeCliStderr('بيانات الأدلة غير الموثوقة غير صالحة')
        return 1
      }
      for (const item of bundleObj.untrustedEvidence) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          writeCliStderr('بيانات الأدلة غير الموثوقة غير صالحة')
          return 1
        }
        const rec = item as Record<string, unknown>
        if (
          typeof rec.id !== 'string' ||
          typeof rec.source !== 'string' ||
          (rec.trust !== 'untrusted' && rec.trust !== 'verified') ||
          typeof rec.content !== 'string'
        ) {
          writeCliStderr('بيانات الأدلة غير الموثوقة غير صالحة')
          return 1
        }
        untrustedEvidence.push({ id: rec.id, source: rec.source, trust: rec.trust, content: rec.content })
      }
    }

    let built: ReturnType<typeof buildBrainPrompt>
    try {
      built = buildBrainPrompt({
        callType: callType as import('../brain/schemas.ts').BrainCallType,
        coreCard,
        stackCard: stack.card,
        projectCard: project.card,
        taskBundle,
        untrustedEvidence,
      })
    } catch (error) {
      writeCliStderr(`تعذر بناء الطلب: ${sanitizeCliDetail(error)}`)
      return 1
    }
    if (json) {
      writeCliJson(built)
    } else {
      writeCliStdout(
        [
          `النوع: ${callType}`,
          `البطاقة: ${coreCard.metadata.role} (${coreCard.metadata.card_version})`,
          `بصمة البادئة: ${built.prefixHash}`,
          `بصمة المدخلات: ${built.inputHash}`,
          built.systemPrefix,
          '---',
          built.userBundle,
        ].join('\n'),
      )
    }
    return 0
  }

  // override: queue brain.override command only
  const { appendCommand, isValidIsoTimestamp, parseBrainOverrideScope } = await import('../app/commands.ts')
  if (
    values['--state-dir'] === undefined ||
    values['--author'] === undefined ||
    values['--reason'] === undefined ||
    values['--scope'] === undefined ||
    (values['--command-id'] !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(values['--command-id']))
  ) {
    return brainUsage()
  }
  const parsedScope = parseBrainOverrideScope(values['--scope']!.split(','))
  if (!parsedScope.ok) return brainUsage()
  if (values['--expires-at'] !== undefined && !isValidIsoTimestamp(values['--expires-at'])) return brainUsage()

  const payload = {
    author: values['--author']!.trim(),
    reason: values['--reason']!.trim(),
    scope: parsedScope.scope,
    ...(values['--call-id'] !== undefined ? { callId: values['--call-id']!.trim() } : {}),
    ...(values['--expires-at'] !== undefined ? { expiresAt: values['--expires-at']!.trim() } : {}),
    ...(values['--adr'] !== undefined ? { followupAdr: values['--adr']!.trim() } : {}),
  }

  try {
    const path = join(values['--state-dir']!, 'state.sqlite')
    if (!existsSync(path)) throw new Error('missing database')
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
      const project = db.prepare('SELECT project_id FROM project_config').get() as { project_id: string } | undefined
      if (!project) throw new Error('missing project')
      const id = values['--command-id'] ?? randomUUID()
      const existing = db.prepare('SELECT created_at FROM commands WHERE id = ?').get(id) as { created_at: string } | undefined
      const result = appendCommand(db, {
        id,
        projectId: project.project_id,
        kind: 'brain.override',
        payloadJson: JSON.stringify(payload),
        createdAt: existing?.created_at ?? new Date().toISOString(),
      })
      if (json) {
        writeCliJson({ result, commandId: id, kind: 'brain.override', payload })
      } else {
        writeCliStdout(`${result} ${id}\nتم تسجيل الأمر`)
      }
      return 0
    } finally {
      db.close()
    }
  } catch (error) {
    writeCliStderr(`تعذر تنفيذ الأمر: ${sanitizeCliDetail(error)}`)
    return 1
  }
}

async function runTaskOrInit(argv: readonly string[]): Promise<number> {
  if (argv[0] === 'brain') return await runBrain(argv)
  if (argv[0] === 'github') return await runGitHub(argv)
  if (['limits', 'quota', 'budget'].includes(argv[0] ?? '')) return await runLimitsQuotaBudget(argv)
  const isInit = argv[0] === 'init'
  const action = argv[1]
  const isPhase = argv[0] === 'phase' && action === 'advance'
  const start = isInit ? 1 : 2
  if (!isInit && !isPhase && (argv[0] !== 'task' || (action !== 'create' && action !== 'kill' && action !== 'retry'))) return await run(argv)
  const allowed = isInit ? ['--state-dir', '--repo'] : isPhase ? ['--state-dir', '--phase', '--command-id'] : ['--state-dir', action === 'create' ? '--title' : '--task', '--command-id', ...(action === 'create' ? ['--scope', '--max-attempts', '--timeout-ms', '--phase', '--after', '--provider'] : [])]
  const values: Record<string, string> = {}
  const scopes: string[] = []
  const after: string[] = []
  for (let i = start; i < argv.length; i++) {
    const key = argv[i]!
    const value = argv[++i]
    if (!allowed.includes(key) || (key !== '--scope' && key !== '--after' && values[key] !== undefined) || value === undefined || (key !== '--scope' && value.startsWith('-')) || !value.trim() || !value.isWellFormed()) {
      writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0648\u0633\u0627\u0626\u0637: factory --state-dir <path>')
      return 2
    }
    if (key === '--scope') scopes.push(value)
    else if (key === '--after') after.push(value)
    else values[key] = value
  }
  const required = isInit ? ['--state-dir', '--repo'] : ['--state-dir', isPhase ? '--phase' : action === 'create' ? '--title' : '--task']
  if (required.some((key) => values[key] === undefined) || (values['--command-id'] !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(values['--command-id']))) {
    writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0648\u0633\u0627\u0626\u0637: factory --state-dir <path>')
    return 2
  }
  const deps = parseDeps(after)
  const phase = values['--phase']
  const scope = parseScope(scopes.length ? scopes : ['.'])
  const integerOption = (key: string, fallback: number | null, min: number, max: number): number | null | undefined => {
    const value = values[key]
    if (value === undefined) return fallback
    const n = Number(value)
    return /^[0-9]+$/.test(value) && Number.isSafeInteger(n) && n >= min && n <= max ? n : undefined
  }
  const maxAttempts = integerOption('--max-attempts', 3, 1, 10)
  const timeoutMs = integerOption('--timeout-ms', null, 1000, 86400000)
  if (!scope.ok || !deps.ok || (phase !== undefined && !PHASES.includes(phase as PhaseName)) || maxAttempts === undefined || timeoutMs === undefined) {
    writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0648\u0633\u0627\u0626\u0637: factory --state-dir <path>')
    return 2
  }
  try {
    if (isInit) {
      const { init } = await import('../app/init.ts')
      init(values['--state-dir']!, values['--repo']!)
      writeCliStdout('\u062a\u0645 \u0627\u0644\u062a\u0647\u064a\u0626\u0629')
    } else {
      const path = join(values['--state-dir']!, 'state.sqlite')
      if (!existsSync(path)) throw new Error('missing database')
      const db = new DatabaseSync(path)
      try {
        db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
        const project = db.prepare('SELECT project_id FROM project_config').get() as { project_id: string } | undefined
        if (!project) throw new Error('missing project')
        const id = values['--command-id'] ?? randomUUID()
        const existing = db.prepare('SELECT created_at FROM commands WHERE id = ?').get(id) as { created_at: string } | undefined
        const { appendCommand } = await import('../app/commands.ts')
        const result = appendCommand(db, { id, projectId: project.project_id, kind: isPhase ? 'phase.advance' : `task.${action}`, payloadJson: JSON.stringify(isPhase ? { phase } : action === 'create' ? { title: values['--title'], scope: scope.scope, maxAttempts, timeoutMs, phase: phase ?? null, deps: deps.deps, ...(values['--provider'] !== undefined ? { provider: values['--provider'] } : {}) } : { taskId: values['--task'] }), createdAt: existing?.created_at ?? new Date().toISOString() })
        writeCliStdout(`${result} ${id}\n\u062a\u0645 \u062a\u0633\u062c\u064a\u0644 \u0627\u0644\u0623\u0645\u0631`)
      } finally { db.close() }
    }
    return 0
  } catch (error) {
    writeCliStderr(`\u062a\u0639\u0630\u0631 \u062a\u0646\u0641\u064a\u0630 \u0627\u0644\u0623\u0645\u0631: ${sanitizeCliDetail(error)}`)
    return 1
  }
}

async function runStart(argv: readonly string[]): Promise<number> {
  const values: Record<string, string> = {}
  let idle = false
  for (let i = 1; i < argv.length; i++) {
    const key = argv[i]!
    if (key === '--exit-when-idle') { if (idle) return startUsage(); idle = true; continue }
    if (!['--state-dir', '--takeover', '--stale-after-ms', '--heartbeat-ms'].includes(key) || values[key] !== undefined) return startUsage()
    const value = argv[++i]
    if (!value || value.startsWith('-')) return startUsage()
    values[key] = value
  }
  if (!values['--state-dir']) return startUsage()
  const numberOption = (key: string, fallback: number): number | undefined => {
    const value = values[key]
    if (value === undefined) return fallback
    const n = Number(value)
    return /^[0-9]+$/.test(value) && Number.isSafeInteger(n) && n > 0 ? n : undefined
  }
  const staleAfterMs = numberOption('--stale-after-ms', DEFAULT_STALE_AFTER_MS)
  const heartbeatMs = numberOption('--heartbeat-ms', 1000)
  if (!staleAfterMs || !heartbeatMs) return startUsage()
  let takeover: { ownerId: string; generation: number; heartbeatMs: number } | undefined
  if (values['--takeover']) {
    const parts = values['--takeover'].split(':')
    if (parts.length !== 3 || !parts[0] || !/^[0-9]+$/.test(parts[1]!) || !/^[0-9]+$/.test(parts[2]!)) return startUsage()
    takeover = { ownerId: parts[0], generation: Number(parts[1]), heartbeatMs: Number(parts[2]) }
    if (!Number.isSafeInteger(takeover.generation) || takeover.generation < 1 || !Number.isSafeInteger(takeover.heartbeatMs)) return startUsage()
  }
  let fault: import('../app/faults.ts').FaultName | undefined
  try { fault = (await import('../app/faults.ts')).parseFault(process.env.FACTORY_FAULT) } catch { return startUsage() }
  try {
    const stateDir = values['--state-dir']!
    if (!existsSync(join(stateDir, 'state.sqlite'))) throw new Error('missing database')
    const policyPath = join(stateDir, 'github-policy.json')
    let github: import('../app/supervisor-loop.ts').LoopDeps['github']
    if (existsSync(policyPath)) {
      const token = process.env.FACTORY_GITHUB_TOKEN
      if (!token) { writeCliStderr('\u0645\u062a\u063a\u064a\u0631 FACTORY_GITHUB_TOKEN \u0645\u0637\u0644\u0648\u0628'); return 1 }
      let policyInput: unknown
      try { policyInput = JSON.parse(readFileSync(policyPath, 'utf8')) } catch {
        writeCliStderr('\u062a\u0639\u0630\u0631\u062a \u0642\u0631\u0627\u0621\u0629 \u0633\u064a\u0627\u0633\u0629 GitHub'); return 1
      }
      const { parsePolicy } = await import('../sources/github/gate.ts')
      const parsed = parsePolicy(policyInput)
      if (!parsed.ok) { writeCliStderr(`\u0633\u064a\u0627\u0633\u0629 GitHub \u063a\u064a\u0631 \u0635\u0627\u0644\u062d\u0629: ${sanitizeCliDetail(parsed.reason)}`); return 1 }
      try {
        const { createGitHubClient } = await import('../sources/github/client.ts')
        github = { port: createGitHubClient({ token, apiUrl: process.env.FACTORY_GITHUB_API_URL }), policyPath }
      } catch { writeCliStderr('\u0639\u0646\u0648\u0627\u0646 GitHub \u063a\u064a\u0631 \u0635\u0627\u0644\u062d'); return 1 }
    }
    const { openStore } = await import('../app/store.ts')
    const { acquireSupervisor } = await import('../app/supervisor-lease.ts')
    const { runTick } = await import('../app/supervisor-loop.ts')
    const { readCompletion, reconcileWorkers } = await import('../app/recovery.ts')
    const { spawnWorker, killTree } = await import('../app/process-tree.ts')
    const db = openStore(join(stateDir, 'state.sqlite'))
    try {
      const handle = acquireSupervisor(db, stateDir, { nowMs: Date.now(), staleAfterMs, takeover })
      try {
        await reconcileWorkers(db, handle, { killTree, stateDir, staleAfterMs }, Date.now())
        const deps: import('../app/supervisor-loop.ts').LoopDeps = { spawnWorker, killTree, stateDir, staleAfterMs, readResult: readCompletion, isAlive: (pid) => { try { process.kill(pid, 0); return true } catch { return false } }, github }
        while (true) {
          try {
            const result = await runTick(db, handle, deps, Date.now(), { fault })
            if (idle && result.idle) break
          } catch (error) {
            if (typeof error !== 'object' || error === null || !('errcode' in error) || (error.errcode !== 5 && error.errcode !== 6)) throw error
            writeCliStderr('\u0642\u0627\u0639\u062f\u0629 \u0627\u0644\u0628\u064a\u0627\u0646\u0627\u062a \u0645\u0634\u063a\u0648\u0644\u0629\u061b \u0633\u062a\u062a\u0645 \u0625\u0639\u0627\u062f\u0629 \u0627\u0644\u0645\u062d\u0627\u0648\u0644\u0629')
          }
          await new Promise((resolve) => setTimeout(resolve, heartbeatMs))
        }
      } finally { handle.release(Date.now()) }
    } finally { db.close() }
    writeCliStdout('\u0627\u0643\u062a\u0645\u0644 \u062a\u0634\u063a\u064a\u0644 \u0627\u0644\u0645\u0634\u0631\u0641')
    return 0
  } catch (error) {
    writeCliStderr(`\u062a\u0639\u0630\u0631 \u062a\u0634\u063a\u064a\u0644 \u0627\u0644\u0645\u0634\u0631\u0641: ${sanitizeCliDetail(error)}`)
    return 1
  }
}
function startUsage(): number { writeCliStderr('\u062e\u0637\u0623 \u0641\u064a \u0648\u0633\u0627\u0626\u0637 \u0627\u0644\u062a\u0634\u063a\u064a\u0644'); return 2 }

process.exitCode = process.argv[2] === 'start' ? await runStart(process.argv.slice(2)) : await runTaskOrInit(process.argv.slice(2))
