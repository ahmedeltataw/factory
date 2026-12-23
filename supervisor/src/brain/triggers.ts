import { createHash } from 'node:crypto'
import { BRAIN_CALL_TYPES, type BrainCallType } from './schemas.ts'

export const TRIGGER_RULES_VERSION = 1 as const

export interface BrainIdempotencyInput {
  readonly projectId: string
  readonly callType: BrainCallType
  readonly triggerKind: string
  readonly triggerVersion?: number
  readonly targetKey: string
}

export function deriveBrainIdempotencyKey(input: BrainIdempotencyInput): string {
  const triggerVersion = input.triggerVersion === undefined ? TRIGGER_RULES_VERSION : input.triggerVersion
  for (const value of [input.projectId, input.triggerKind, input.targetKey]) {
    if (typeof value !== 'string' || value.trim().length === 0 || value !== value.trim()) {
      throw new Error('invalid-brain-idempotency-input')
    }
  }
  if (!BRAIN_CALL_TYPES.includes(input.callType) || !Number.isSafeInteger(triggerVersion) || triggerVersion < 1) {
    throw new Error('invalid-brain-idempotency-input')
  }
  return createHash('sha256')
    .update(JSON.stringify([input.projectId, input.callType, input.triggerKind, triggerVersion, input.targetKey]))
    .digest('hex')
}

export interface UnblockTriggerInput {
  readonly sameCauseFailures: number
  readonly blockedMs: number
  readonly failureThreshold?: number
  readonly blockedThresholdMs: number
}

export function shouldTriggerUnblock(input: UnblockTriggerInput): boolean {
  const failureThreshold = input.failureThreshold === undefined ? 3 : input.failureThreshold
  if (!Number.isFinite(input.sameCauseFailures) || input.sameCauseFailures < 0
    || !Number.isFinite(input.blockedMs) || input.blockedMs < 0
    || !Number.isSafeInteger(failureThreshold) || failureThreshold < 1
    || !Number.isFinite(input.blockedThresholdMs) || input.blockedThresholdMs <= 0) {
    throw new Error('invalid-unblock-trigger-input')
  }
  return input.sameCauseFailures >= failureThreshold || input.blockedMs >= input.blockedThresholdMs
}