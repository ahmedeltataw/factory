// Keep the protected contract independent of the supervisor's version and keys.
export const CURRENT_SCHEMA_VERSION = 10 as const
export const CURRENT_ARABIC_SCHEMA_LINE = `إصدار المخطط: ${CURRENT_SCHEMA_VERSION}`
export const FUTURE_SCHEMA_VERSION = CURRENT_SCHEMA_VERSION + 1

export const STATUS_TOP_LEVEL_KEYS = [
  'brain', 'budget', 'commands', 'dispatch', 'github', 'lease', 'limits',
  'outbox', 'phases', 'quota', 'recordedCommandCount', 'schemaVersion', 'tasks',
] as const

export function sortedStatusTopLevelKeys() {
  return STATUS_TOP_LEVEL_KEYS.slice().sort()
}

type StatusFacts = { recordedCommandCount: number; lease: unknown }

function statusDefaults() {
  return {
    phases: [],
    schemaVersion: CURRENT_SCHEMA_VERSION,
    github: null,
    limits: null,
    quota: null,
    budget: null,
    dispatch: 'open' as const,
  }
}

// The raw M2 fixture has only commands and supervisor_lease tables.
export function m2MinimalStatusShape(overrides: StatusFacts) {
  return { ...statusDefaults(), ...overrides }
}

type MigratedStatusFacts = StatusFacts & {
  commands: unknown
  tasks: readonly unknown[]
  outbox: unknown
}

export function fullMigratedStatusShape<T extends MigratedStatusFacts>(overrides: T) {
  const defaults = { ...statusDefaults(), brain: null }
  // A populated override replaces a null default. Intersecting the two would infer never.
  const status: Omit<typeof defaults, keyof T> & T = { ...defaults, ...overrides }
  return status
}
