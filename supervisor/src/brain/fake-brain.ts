import type { BuiltBrainPrompt } from './prompt-prefix.ts'
import type { BrainModelSpec, BrainPort, BrainPortInvokeResult } from './ports.ts'

export type FakeBrainStep =
  | BrainPortInvokeResult
  | ((model: BrainModelSpec, prompt: BuiltBrainPrompt, callIndex: number) => Promise<BrainPortInvokeResult> | BrainPortInvokeResult)

export interface RecordedBrainInvocation {
  readonly model: BrainModelSpec
  readonly prompt: BuiltBrainPrompt
}

export class FakeBrainPort implements BrainPort {
  readonly invocations: RecordedBrainInvocation[] = []
  private readonly steps: FakeBrainStep[]

  constructor(steps: readonly FakeBrainStep[] = []) {
    this.steps = [...steps]
  }

  enqueue(...steps: FakeBrainStep[]): void {
    this.steps.push(...steps)
  }

  async invoke(model: BrainModelSpec, prompt: BuiltBrainPrompt): Promise<BrainPortInvokeResult> {
    const callIndex = this.invocations.length
    this.invocations.push({ model, prompt })
    const step = this.steps.shift()
    if (step === undefined) return { ok: false, errorDetail: 'fake-brain-steps-exhausted' }
    return typeof step === 'function' ? await step(model, prompt, callIndex) : step
  }
}