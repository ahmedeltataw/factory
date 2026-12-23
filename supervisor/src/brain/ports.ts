import type { PolicyVetoContext, VetoCode } from './policy-veto.ts'
import type { BuiltBrainPrompt, CardVersionSummary } from './prompt-prefix.ts'
import type { BrainCallType, BrainOutputMap } from './schemas.ts'

export type BrainCallStatus = 'pending' | 'ok' | 'insufficient_evidence' | 'escalated' | 'vetoed' | 'failed'
export type BrainTerminalStatus = Exclude<BrainCallStatus, 'pending'>
export type BrainEscalationReason = 'brain-recovery-exhausted' | 'brain-unavailable' | 'model-escalated'
export type BrainAttemptStage = 'primary' | 'repair' | 'cross_family_retry'
export type BrainAttemptOutcome = 'valid' | 'invalid_output' | 'provider_error' | 'vetoed'

export interface BrainModelSpec {
  readonly provider: string
  readonly model: string
  readonly family: string
  readonly cliVersion: string
}

export type BrainPortInvokeResult =
  | { readonly ok: true; readonly rawOutput: string }
  | { readonly ok: false; readonly errorDetail: string }

export interface BrainPort {
  invoke(model: BrainModelSpec, prompt: BuiltBrainPrompt): Promise<BrainPortInvokeResult> | BrainPortInvokeResult
}

export interface BrainCallRequest<K extends BrainCallType = BrainCallType> {
  readonly callId?: string
  readonly projectId: string
  readonly idempotencyKey: string
  readonly callType: K
  readonly triggerKind: string
  readonly triggerVersion?: number
  readonly taskId?: string | null
  readonly prompt: BuiltBrainPrompt
  readonly memoryQueryIds?: readonly string[]
  readonly primaryModel: BrainModelSpec
  readonly retryModel?: BrainModelSpec | null
  readonly vetoContext?: PolicyVetoContext
  readonly now?: () => string
}

export interface BrainCallAttemptRecord {
  readonly id: string
  readonly callId: string
  readonly attemptNo: 1 | 2 | 3
  readonly stage: BrainAttemptStage
  readonly provider: string
  readonly model: string
  readonly modelFamily: string
  readonly cliVersion: string
  readonly outcome: BrainAttemptOutcome
  readonly rawOutput: string | null
  readonly outputHash: string | null
  readonly errorDetail: string | null
  readonly startedAt: string
  readonly endedAt: string
}

export interface BrainCallRecord<K extends BrainCallType = BrainCallType> {
  readonly callId: string
  readonly projectId: string
  readonly idempotencyKey: string
  readonly callType: K
  readonly triggerKind: string
  readonly triggerVersion: number
  readonly taskId: string | null
  readonly status: BrainTerminalStatus
  readonly escalationReason: BrainEscalationReason | null
  readonly inputHash: string
  readonly prefixHash: string
  readonly cardVersions: CardVersionSummary
  readonly memoryQueryIds: readonly string[]
  readonly finalOutputHash: string | null
  readonly finalOutput: BrainOutputMap[K] | null
  readonly vetoes: readonly VetoCode[]
  readonly startedAt: string
  readonly endedAt: string
  readonly replayed: boolean
  readonly attempts: readonly BrainCallAttemptRecord[]
}