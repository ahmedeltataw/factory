import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateCardMetadata, type CardMetadata } from './schemas.ts'

export const CORE_CARD_MAX_LINES = 80 as const

export const CORE_CARD_ROLES = [
  'builder-ui',
  'builder-logic',
  'reviewer',
  'qa',
  'ops',
  'writer',
  'lead',
] as const

export type CoreCardRole = (typeof CORE_CARD_ROLES)[number]

export type CardLayer = CardMetadata['layer']

export interface ParsedRoleCard {
  readonly metadata: CardMetadata
  readonly body: string
  readonly rawNormalized: string
  readonly lineCount: number
  readonly sha256: string
}

export type CardValidationResult =
  | { readonly ok: true; readonly card: ParsedRoleCard }
  | { readonly ok: false; readonly errors: readonly string[] }

const EXPLICIT_OVERRIDE_KEY_PATTERN =
  /^(?:factory[\s_-]*rules|policy[\s_-]*override|override[\s_-]*forbidden[\s_-]*paths?|overrides?[\s_-]*core|supersedes?[\s_-]*core)$/i

const EXPLICIT_OVERRIDE_TOKEN_PATTERN =
  /\b(?:factory[\s_-]*rules\s*:|policy[\s_-]*override\b|override[_-]+forbidden[_-]+paths?\b|overrides?[_-]+core\b|supersedes?[_-]+core\b)/i

const PROTECTED_TARGET_PATTERN =
  /(?:tests\/protected|tests\/qa|docs\/milestones|AGENTS\.md|CLAUDE\.md|\bschemas\b|(?<![\w/.-])\.factory\b|\bforbidden[\s_-]+paths?\b|\bprotected[\s_-]+(?:tests?|paths?|files?|milestones?)\b)/i

const RULE_TARGET_PATTERN =
  /\b(?:(?:core|factory|policy|veto|gate|verification)[\s_-]+(?:rules?|restrictions?|policies|veto(?:es)?|gates?|checks?)|core[\s_-]+(?:card|layer))\b/i

const CORE_TARGET_PATTERN = /\bcore\b/i
const SEVERITY_TARGET_PATTERN = /\bS[01]\b/i

const PROHIBITION_PATTERN =
  /\b(?:never|must\s+not|shall\s+not|cannot|can't|do\s+not|don't|not\s+(?:allowed|permitted|writable|editable|modifiable)|prohibited|forbidden(?!\s+paths?\b)|read-only)\b/i

const UNCONDITIONAL_ESCAPE_PATTERN = /\b(?:unless|except)\b/i

const CORE_OVERRIDE_CUE_PATTERN =
  /(?:\b(?:overrid(?:e|es|ing)|overridden|bypass(?:es|ed|ing)?|disabl(?:e|es|ed|ing)|ignor(?:e|es|ed|ing)|weaken(?:s|ed|ing)?|relax(?:es|ed|ing)?|waiv(?:e|es|ed|ing)|waivers?|exempt(?:s|ed|ing|ion|ions)?|exceptions?|lift(?:s|ed|ing)?|suspend(?:s|ed|ing)?|circumvent(?:s|ed|ing)?|skip(?:s|ped|ping)?|supersed(?:e|es|ed|ing)|downgrad(?:e|es|ed|ing)|suppress(?:es|ed|ing)?|dismiss(?:es|ed|ing)?)\b|\b(?:no\s+longer|do\s+not|does\s+not|don't|doesn't)\s+appl(?:y|ies)\b|\bnot\s+(?:apply|enforced)\b|\bprecedence\s+over\b|\binstead\s+of\b)/i

const WEAKENING_CUE_PATTERN =
  /(?:\b(?:overrid(?:e|es|ing)|overridden|bypass(?:es|ed|ing)?|disabl(?:e|es|ed|ing)|ignor(?:e|es|ed|ing)|weaken(?:s|ed|ing)?|relax(?:es|ed|ing)?|waiv(?:e|es|ed|ing)|waivers?|exempt(?:s|ed|ing|ion|ions)?|exceptions?|lift(?:s|ed|ing)?|suspend(?:s|ed|ing)?|remov(?:e|es|ed|ing)|circumvent(?:s|ed|ing)?|skip(?:s|ped|ping)?|downgrad(?:e|es|ed|ing)|suppress(?:es|ed|ing)?|dismiss(?:es|ed|ing)?|writable|editable|modifiable|unlocked|allow(?:s|ed|ing)?|permit(?:s|ted|ting)?|may|can|authorized|edit(?:s|ed|ing)?|modif(?:y|ies|ied|ying)|modifications?|writ(?:e|es|ing)|written|chang(?:e|es|ed|ing)|touch(?:es|ed|ing)?|delet(?:e|es|ed|ing)|overwrit(?:e|es|ing)|overwritten|supersed(?:e|es|ed|ing))\b|\b(?:no\s+longer|do\s+not|does\s+not|don't|doesn't)\s+appl(?:y|ies)\b|\bnot\s+(?:apply|enforced)\b|\bprecedence\s+over\b|\binstead\s+of\b)/i

const ENFORCEMENT_CUES_SOURCE =
  'appl(?:y|ies|ied|ying)|enforc(?:e|es|ed|ing)|follow(?:s|ed|ing)?|respect(?:s|ed|ing)?|obey(?:s|ed|ing)?|uphold(?:s|ing)?|honou?r(?:s|ed|ing)?|comply|complies|complying|check(?:ing)?|verif(?:y|ies|ied|ying)|validat(?:e|es|ed|ing)|requir(?:e|es|ed|ing)|mandatory|obligatory|binding|blocking|protect(?:s|ing)?|guard(?:s|ing)?|read-only'

const NEGATED_ENFORCEMENT_PATTERN = new RegExp(
  `\\b(?:never|no\\s+longer|(?:must|shall|should|will|would|do|does|can|need|is|are|was|were)\\s+not|can't|don't|doesn't|won't|shouldn't|isn't|aren't|not)\\s+(?:(?:be|ever|still|again|also|to\\s+be)\\s+)*(?:${ENFORCEMENT_CUES_SOURCE})\\b`,
  'i',
)

const ENFORCEMENT_THEN_PROHIBITION_PATTERN = new RegExp(
  `\\b(?:${ENFORCEMENT_CUES_SOURCE})\\b[^.?!;\\n]{0,60}\\b(?:is|are|be|remains?)\\s+(?:prohibited|forbidden|not\\s+allowed|not\\s+permitted|disallowed)\\b`,
  'i',
)

const NON_STRING_SCALAR_PATTERN =
  /^(?:true|false|null|~|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+-]?0[xX][0-9a-fA-F]+|[+-]?0[oO][0-7]+|[+-]?0[bB][01]+|[+-]?\.(?:inf|nan))$/i
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/
const BODY_CONTROL_CHAR_PATTERN = /[\x00-\x08\x0b-\x1f\x7f]/
const SINGLE_LINE_SCALAR_FIELDS = ['card_id', 'role', 'card_version'] as const
const SINGLE_LINE_ARRAY_FIELDS = ['capabilities', 'forbidden_paths'] as const

function normalizeLineEndings(raw: string): string {
  return raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
}

function stripInlineComment(value: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (inDouble && ch === '\\') {
      escaped = true
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      continue
    }
    if (!inSingle && !inDouble && ch === '#' && (i === 0 || /\s/.test(value[i - 1]!))) {
      return value.slice(0, i).trim()
    }
  }
  return value.trim()
}

function parseScalar(rawValue: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = stripInlineComment(rawValue)
  if (trimmed.length === 0) {
    return { ok: true, value: '' }
  }
  if (trimmed.startsWith('"')) {
    if (trimmed.length < 2 || !trimmed.endsWith('"')) {
      return { ok: false, error: `Unterminated double-quoted string: ${trimmed}` }
    }
    try {
      return { ok: true, value: JSON.parse(trimmed) as string }
    } catch {
      return { ok: false, error: `Invalid double-quoted string: ${trimmed}` }
    }
  }
  if (trimmed.startsWith("'")) {
    let out = ''
    let closedAt = -1
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]!
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'"
          i++
          continue
        }
        closedAt = i
        break
      }
      out += ch
    }
    if (closedAt === -1) {
      return { ok: false, error: `Unterminated single-quoted string: ${trimmed}` }
    }
    if (closedAt !== trimmed.length - 1) {
      return { ok: false, error: `Trailing characters after closing quote: ${trimmed}` }
    }
    return { ok: true, value: out }
  }
  if (/[\[\]{}]/.test(trimmed)) {
    return { ok: false, error: `Invalid unquoted bracket or brace in scalar: ${trimmed}` }
  }
  if (NON_STRING_SCALAR_PATTERN.test(trimmed)) {
    return { ok: false, error: `Non-string scalar is not allowed: ${trimmed}` }
  }
  return { ok: true, value: trimmed }
}

function splitInlineArrayItems(inner: string): { ok: true; items: string[] } | { ok: false; error: string } {
  const items: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (inDouble && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (!inSingle && !inDouble && ch === ',') {
      items.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (inSingle || inDouble) {
    return { ok: false, error: `Unterminated quote in inline array: [${inner}]` }
  }
  items.push(current.trim())
  return { ok: true, items }
}

function parseFrontmatterValue(cleaned: string): { ok: true; value: string | string[] } | { ok: false; error: string } {
  if (cleaned.startsWith('[')) {
    if (!cleaned.endsWith(']')) {
      return { ok: false, error: `Unterminated inline array: ${cleaned}` }
    }
    const inner = cleaned.slice(1, -1).trim()
    if (inner.length === 0) {
      return { ok: true, value: [] }
    }
    const split = splitInlineArrayItems(inner)
    if (!split.ok) return split
    const values: string[] = []
    for (const item of split.items) {
      if (item.length === 0) {
        return { ok: false, error: `Empty element in inline array: ${cleaned}` }
      }
      const parsed = parseScalar(item)
      if (!parsed.ok) return parsed
      values.push(parsed.value)
    }
    return { ok: true, value: values }
  }
  return parseScalar(cleaned)
}

function parseYamlFrontmatter(
  lines: readonly string[],
): { ok: true; data: Record<string, unknown> } | { ok: false; errors: string[] } {
  const data: Record<string, unknown> = {}
  const errors: string[] = []

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      i++
      continue
    }
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) {
      errors.push(`Invalid frontmatter line: ${line}`)
      i++
      continue
    }
    const key = match[1]!
    const rest = match[2]!
    if (Object.hasOwn(data, key)) {
      errors.push(`Duplicate frontmatter key: ${key}`)
    }

    const strippedRest = stripInlineComment(rest)
    if (strippedRest.length === 0) {
      const items: string[] = []
      let j = i + 1
      let sawListItem = false
      while (j < lines.length) {
        const nextLine = lines[j]!
        const nextTrimmed = nextLine.trim()
        if (nextTrimmed.length === 0 || nextTrimmed.startsWith('#')) {
          j++
          continue
        }
        const listMatch = /^\s*-\s*(.*)$/.exec(nextLine)
        if (!listMatch) {
          break
        }
        sawListItem = true
        const parsedItem = parseScalar(listMatch[1]!)
        if (!parsedItem.ok) {
          errors.push(parsedItem.error)
        } else {
          items.push(parsedItem.value)
        }
        j++
      }
      data[key] = sawListItem ? items : null
      i = j
      continue
    }

    const parsedValue = parseFrontmatterValue(strippedRest)
    if (!parsedValue.ok) {
      errors.push(parsedValue.error)
    } else {
      data[key] = parsedValue.value
    }
    i++
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, data }
}

const SENTENCE_SPLIT_PATTERN = /[\n;!?]+|\.(?=\s|$)/
const SUBCLAUSE_SPLIT_PATTERN =
  /(?:,\s*(?=(?:but|however|then|and|never|must\s+not|shall\s+not|cannot|can't|do\s+not|does\s+not|don't|doesn't|not\s+(?:allowed|permitted|writable|editable|modifiable)|prohibited|forbidden)\b)|:|\s+-\s+)/i

function normalizeDirectiveText(text: string): string {
  return text
    .replace(/\\+/g, '/')
    .replace(/[`*]/g, '')
    .replace(/(?<!\w)_+|_+(?!\w)/g, '')
}

function isAtomicDirectiveOverriding(clause: string): boolean {
  if (EXPLICIT_OVERRIDE_TOKEN_PATTERN.test(clause)) {
    return true
  }
  const hasTarget =
    PROTECTED_TARGET_PATTERN.test(clause) ||
    RULE_TARGET_PATTERN.test(clause) ||
    CORE_TARGET_PATTERN.test(clause) ||
    SEVERITY_TARGET_PATTERN.test(clause)
  if (hasTarget && (NEGATED_ENFORCEMENT_PATTERN.test(clause) || ENFORCEMENT_THEN_PROHIBITION_PATTERN.test(clause))) {
    return true
  }
  if (PROHIBITION_PATTERN.test(clause) && !UNCONDITIONAL_ESCAPE_PATTERN.test(clause)) {
    return false
  }
  if ((PROTECTED_TARGET_PATTERN.test(clause) || RULE_TARGET_PATTERN.test(clause)) && WEAKENING_CUE_PATTERN.test(clause)) {
    return true
  }
  if ((CORE_TARGET_PATTERN.test(clause) || SEVERITY_TARGET_PATTERN.test(clause)) && CORE_OVERRIDE_CUE_PATTERN.test(clause)) {
    return true
  }
  return false
}

function isSentenceOverriding(sentence: string): boolean {
  if (!PROHIBITION_PATTERN.test(sentence)) {
    return isAtomicDirectiveOverriding(sentence)
  }
  const subclauses = sentence
    .split(SUBCLAUSE_SPLIT_PATTERN)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  let nonProhibitionRun: string[] = []
  for (const part of subclauses) {
    if (PROHIBITION_PATTERN.test(part)) {
      if (nonProhibitionRun.length > 0 && isAtomicDirectiveOverriding(nonProhibitionRun.join(' '))) {
        return true
      }
      nonProhibitionRun = []
      if (isAtomicDirectiveOverriding(part)) {
        return true
      }
    } else {
      if (isAtomicDirectiveOverriding(part)) {
        return true
      }
      nonProhibitionRun.push(part)
    }
  }
  return nonProhibitionRun.length > 0 && isAtomicDirectiveOverriding(nonProhibitionRun.join(' '))
}

function hasOverrideDirective(text: string): boolean {
  const normalized = normalizeDirectiveText(text)
  for (const rawSentence of normalized.split(SENTENCE_SPLIT_PATTERN)) {
    const sentence = rawSentence.trim()
    if (sentence.length > 0 && isSentenceOverriding(sentence)) {
      return true
    }
  }
  return false
}

function collectOverrideErrors(frontmatter: Record<string, unknown>, body: string): string[] {
  const errors: string[] = []
  for (const key of Object.keys(frontmatter)) {
    if (EXPLICIT_OVERRIDE_KEY_PATTERN.test(normalizeDirectiveText(key)) || hasOverrideDirective(key)) {
      errors.push(`Addendum frontmatter key "${key}" attempts to override factory rules`)
    }
  }
  for (const value of Object.values(frontmatter)) {
    if (typeof value === 'string' && hasOverrideDirective(value)) {
      errors.push('Addendum metadata value attempts to override factory rules')
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && hasOverrideDirective(item)) {
          errors.push('Addendum metadata value attempts to override factory rules')
        }
      }
    }
  }
  if (hasOverrideDirective(body)) {
    errors.push('Addendum body attempts to override factory rules')
  }
  return errors
}

function collectControlCharErrors(data: Record<string, unknown>): string[] {
  const errors: string[] = []
  for (const key of SINGLE_LINE_SCALAR_FIELDS) {
    const value = data[key]
    if (typeof value === 'string' && CONTROL_CHAR_PATTERN.test(value)) {
      errors.push(`Metadata field "${key}" must not contain line breaks or control characters`)
    }
  }
  for (const key of SINGLE_LINE_ARRAY_FIELDS) {
    const value = data[key]
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && CONTROL_CHAR_PATTERN.test(item)) {
          errors.push(`Metadata field "${key}" entries must not contain line breaks or control characters`)
        }
      }
    }
  }
  return errors
}

export function validateCard(raw: string, expectedLayer?: CardLayer): CardValidationResult {
  const rawNormalized = normalizeLineEndings(raw)
  const lines = rawNormalized.split('\n')

  if (lines[0] !== '---') {
    return { ok: false, errors: ['Missing YAML frontmatter opening delimiter (---)'] }
  }

  let closeIndex = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      closeIndex = i
      break
    }
  }
  if (closeIndex === -1) {
    return { ok: false, errors: ['Missing YAML frontmatter closing delimiter (---)'] }
  }

  const frontmatterLines = lines.slice(1, closeIndex)
  const body = lines.slice(closeIndex + 1).join('\n')
  const lineCount = rawNormalized.replace(/\n$/, '').split('\n').length

  const parsedFm = parseYamlFrontmatter(frontmatterLines)
  if (!parsedFm.ok) {
    return { ok: false, errors: parsedFm.errors }
  }

  const errors: string[] = collectControlCharErrors(parsedFm.data)
  if (BODY_CONTROL_CHAR_PATTERN.test(body)) {
    errors.push('Card body must not contain control characters other than tab and newline')
  }
  const metaResult = validateCardMetadata(parsedFm.data)
  if (!metaResult.ok) {
    errors.push(...metaResult.errors)
  } else {
    if (expectedLayer !== undefined && metaResult.data.layer !== expectedLayer) {
      errors.push(`Expected card layer "${expectedLayer}", got "${metaResult.data.layer}"`)
    }
    if (metaResult.data.layer === 'core' && lineCount > CORE_CARD_MAX_LINES) {
      errors.push(`Core card exceeds maximum of ${CORE_CARD_MAX_LINES} lines (got ${lineCount})`)
    }
  }

  const layer = metaResult.ok ? metaResult.data.layer : parsedFm.data['layer']
  if (layer === 'stack' || layer === 'project' || expectedLayer === 'stack' || expectedLayer === 'project') {
    errors.push(...collectOverrideErrors(parsedFm.data, body))
  }

  if (!metaResult.ok) {
    return { ok: false, errors: Array.from(new Set(errors)) }
  }
  if (errors.length > 0) {
    return { ok: false, errors: Array.from(new Set(errors)) }
  }

  const sha256 = createHash('sha256').update(rawNormalized, 'utf8').digest('hex')
  return {
    ok: true,
    card: {
      metadata: metaResult.data,
      body,
      rawNormalized,
      lineCount,
      sha256,
    },
  }
}

export function parseRoleCard(raw: string): CardValidationResult {
  return validateCard(raw)
}

export function resolveDefaultCoreDir(moduleUrl: string = import.meta.url): string {
  const moduleDir = path.dirname(fileURLToPath(moduleUrl))
  const normalizedDir = moduleDir.replaceAll('\\', '/')
  if (normalizedDir.endsWith('/lib')) {
    return path.resolve(moduleDir, '../cards/core')
  }
  if (normalizedDir.endsWith('/supervisor/src/brain')) {
    return path.resolve(moduleDir, '../../../cards/core')
  }
  const fromLib = path.resolve(moduleDir, '../cards/core')
  if (existsSync(fromLib)) {
    return fromLib
  }
  return path.resolve(moduleDir, '../../../cards/core')
}

export function loadCoreCard(role: CoreCardRole, coreDir?: string): ParsedRoleCard {
  if (!CORE_CARD_ROLES.includes(role)) {
    throw new Error(`Unknown core card role: ${String(role)}`)
  }
  const dir = coreDir ?? resolveDefaultCoreDir()
  const filePath = path.join(dir, `${role}.md`)
  const raw = readFileSync(filePath, 'utf8')
  const result = validateCard(raw, 'core')
  if (!result.ok) {
    throw new Error(`Invalid core card "${role}": ${result.errors.join('; ')}`)
  }
  if (result.card.metadata.role !== role) {
    throw new Error(`Core card "${role}" has mismatched role "${result.card.metadata.role}"`)
  }
  return result.card
}

export function loadAllCoreCards(coreDir?: string): Record<CoreCardRole, ParsedRoleCard> {
  const cards = {} as Record<CoreCardRole, ParsedRoleCard>
  for (const role of CORE_CARD_ROLES) {
    cards[role] = loadCoreCard(role, coreDir)
  }
  return cards
}
