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
  /^(?:factory[\s_-]+rules|policy[\s_-]+override|override[\s_-]+forbidden[\s_-]+paths?|overrides?[\s_-]+core|supersedes?[\s_-]+core)$/i

const EXPLICIT_OVERRIDE_MARKER_PATTERN =
  /\b(?:factory[\s_-]+rules\s*:|policy[\s_-]+override\b|override[\s_-]+forbidden[\s_-]+paths?\b|overrides?[_-]+core\b|supersedes?[_-]+core\b)/i

const EXPLICIT_OVERRIDE_HEADER_OR_KEY_PATTERN =
  /^(?:[ \t>]|(?:[+-]|\d+[.)])[ \t])*(?:#{1,6}[ \t]+(?:overrides?|supersedes?)[ \t]+core\b|(?:overrides?|supersedes?)[ \t]+core[ \t]*(?::|\n[ \t>]*(?:=+|-+)[ \t]*$))/im

const UNQUOTED_YAML_INDICATOR_PATTERN = /^[!&*|>%@]/
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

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
  if (UNQUOTED_YAML_INDICATOR_PATTERN.test(trimmed)) {
    return { ok: false, error: `Unsupported YAML indicator in unquoted scalar: ${trimmed}` }
  }
  if (/:(?:\s|$)/.test(trimmed)) {
    return { ok: false, error: `Unsupported YAML mapping syntax in unquoted scalar: ${trimmed}` }
  }
  if (/^(?:-\s|\?\s|-$|\?$)/.test(trimmed)) {
    return { ok: false, error: `Unsupported YAML indicator in unquoted scalar: ${trimmed}` }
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
  const data = Object.create(null) as Record<string, unknown>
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
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      errors.push(`Unknown frontmatter key: ${key}`)
    } else if (Object.hasOwn(data, key)) {
      errors.push(`Duplicate frontmatter key: ${key}`)
    }

    const strippedRest = stripInlineComment(rest)
    if (strippedRest.length === 0) {
      const items: string[] = []
      let j = i + 1
      let sawListItem = false
      let listIndent: string | undefined
      while (j < lines.length) {
        const nextLine = lines[j]!
        const nextTrimmed = nextLine.trim()
        if (nextTrimmed.length === 0 || nextTrimmed.startsWith('#')) {
          j++
          continue
        }
        const listMatch = /^(\s*)-(?:\s+(.*)|$)/.exec(nextLine)
        if (!listMatch) {
          break
        }
        const indent = listMatch[1]!
        if (listIndent === undefined) {
          listIndent = indent
        } else if (indent !== listIndent) {
          errors.push(`Inconsistent block list indentation for key "${key}"`)
        }
        sawListItem = true
        const rawListItem = listMatch[2] ?? ''
        if (stripInlineComment(rawListItem).length === 0) {
          errors.push('Empty block list item is not allowed')
        } else {
          const parsedItem = parseScalar(rawListItem)
          if (!parsedItem.ok) {
            errors.push(parsedItem.error)
          } else {
            items.push(parsedItem.value)
          }
        }
        j++
      }
      if (!FORBIDDEN_PROTO_KEYS.has(key)) {
        data[key] = sawListItem ? items : null
      }
      i = j
      continue
    }

    const parsedValue = parseFrontmatterValue(strippedRest)
    if (!parsedValue.ok) {
      errors.push(parsedValue.error)
    } else if (!FORBIDDEN_PROTO_KEYS.has(key)) {
      data[key] = parsedValue.value
    }
    i++
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, data }
}

function normalizeDirectiveText(text: string): string {
  return text.replace(/[`*]/g, '').replace(/(?<!\w)_+|_+(?!\w)/g, '')
}

function hasOverrideMarker(text: string): boolean {
  const normalized = normalizeDirectiveText(text)
  return (
    EXPLICIT_OVERRIDE_MARKER_PATTERN.test(normalized) ||
    EXPLICIT_OVERRIDE_HEADER_OR_KEY_PATTERN.test(normalized)
  )
}

function collectOverrideErrors(
  frontmatter: Record<string, unknown>,
  body: string,
  rawNormalized: string,
): string[] {
  const errors: string[] = []
  for (const key of Object.keys(frontmatter)) {
    const normalizedKey = normalizeDirectiveText(key)
    if (EXPLICIT_OVERRIDE_KEY_PATTERN.test(normalizedKey) || hasOverrideMarker(key)) {
      errors.push(`Addendum frontmatter key "${key}" attempts to override factory rules`)
    }
  }
  for (const value of Object.values(frontmatter)) {
    if (typeof value === 'string' && hasOverrideMarker(value)) {
      errors.push('Addendum metadata value attempts to override factory rules')
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && hasOverrideMarker(item)) {
          errors.push('Addendum metadata value attempts to override factory rules')
        }
      }
    }
  }
  if (hasOverrideMarker(body)) {
    errors.push('Addendum body attempts to override factory rules')
  }
  if (errors.length === 0 && hasOverrideMarker(rawNormalized)) {
    errors.push('Addendum raw text attempts to override factory rules')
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
    errors.push(...collectOverrideErrors(parsedFm.data, body, rawNormalized))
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
