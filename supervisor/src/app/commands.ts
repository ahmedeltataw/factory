import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

export interface Command {
  readonly id: string
  readonly projectId: string
  readonly kind: string
  readonly payloadJson: string
  readonly createdAt: string
}

export type AppendCommandResult = 'created' | 'duplicate'

export class CommandConflictError extends Error {
  constructor(id: string) {
    super(`command ${id} already exists with different data`)
    this.name = 'CommandConflictError'
  }
}

const wellFormed = z.string().refine((value) => value.isWellFormed(), 'must be well-formed Unicode')
const nonblank = wellFormed.refine(
  (value) => value.trim().length > 0,
  'must not be blank',
)
const exactUtcTimestamp = wellFormed.refine((value) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.toISOString() === value
}, 'must be an exact ISO-8601 UTC timestamp')
const jsonText = wellFormed.refine((value) => {
  try {
    JSON.parse(value)
    return true
  } catch {
    return false
  }
}, 'must be valid JSON text')

const commandSchema = z.object({
  id: nonblank,
  projectId: nonblank,
  kind: nonblank,
  payloadJson: jsonText,
  createdAt: exactUtcTimestamp,
})

interface StoredCommand {
  id: string
  project_id: string
  kind: string
  payload_json: string
  created_at: string
}

/**
 * Append a command record, returning `'created'` for a new ID and `'duplicate'`
 * when the stored row matches the whole input exactly. The caller owns any
 * surrounding transaction; this function never begins, commits or rolls back one.
 */
export function appendCommand(db: DatabaseSync, input: Command): AppendCommandResult {
  const command = commandSchema.parse(input)
  const inserted = db
    .prepare('INSERT OR IGNORE INTO commands (id, project_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(command.id, command.projectId, command.kind, command.payloadJson, command.createdAt)
  if (Number(inserted.changes) > 0) return 'created'

  const row = db
    .prepare('SELECT id, project_id, kind, payload_json, created_at FROM commands WHERE id = ?')
    .get(command.id) as StoredCommand | undefined
  if (row === undefined) throw new Error('command insert was ignored without an existing row')
  if (
    row.id !== command.id ||
    row.project_id !== command.projectId ||
    row.kind !== command.kind ||
    row.payload_json !== command.payloadJson ||
    row.created_at !== command.createdAt
  ) {
    throw new CommandConflictError(command.id)
  }
  return 'duplicate'
}

const BRAIN_SCOPE_ENTRY_PATTERN = /^[a-zA-Z0-9._:/-]+$/
const ISO_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/

export function parseBrainOverrideScope(
  value: unknown,
): { readonly ok: true; readonly scope: readonly string[] } | { readonly ok: false } {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) return { ok: false }
  const normalized: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || /[\r\n\0]/.test(item)) return { ok: false }
    const trimmed = item.trim()
    if (trimmed.length < 1 || trimmed.length > 128) return { ok: false }
    if (!BRAIN_SCOPE_ENTRY_PATTERN.test(trimmed)) return { ok: false }
    if (trimmed.split('/').includes('..')) return { ok: false }
    normalized.push(trimmed)
  }
  return { ok: true, scope: Array.from(new Set(normalized)).sort() }
}

export function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !value.isWellFormed()) return false
  const match = ISO_TIMESTAMP_PATTERN.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false
  if (match[8] !== 'Z') {
    const offHour = Number(match[10])
    const offMin = Number(match[11])
    if (offHour > 23 || offMin > 59) return false
  }
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false
  return Number.isFinite(Date.parse(value))
}
