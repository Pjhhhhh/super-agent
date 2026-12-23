/** @author Pjh */
import { randomUUID } from 'node:crypto'
import type {
  DeliveryAck, ExecutorCapabilities, HostWorkerAdapter, LaunchContext, QuiescenceState, RoleModel, WorkerHandle, WorkerInput,
} from '../src/contracts.ts'

export interface InMemorySession {
  readonly ctx: LaunchContext
  readonly roleModel: RoleModel
  readonly handle: WorkerHandle
  readonly deliveredInputs: WorkerInput[]
  stoppedReason: string | null
  quiescent: boolean
  remainingPids: number[]
}

export interface InMemoryAdapterOptions {
  readonly onAfterStart?: (handle: WorkerHandle, ctx: LaunchContext) => Promise<void> | void
  readonly capabilities?: Partial<ExecutorCapabilities>
}

export class InMemoryExecutorAdapter implements HostWorkerAdapter {
  readonly adapter = 'memory' as const
  readonly capabilities: ExecutorCapabilities
  private readonly sessions = new Map<string, InMemorySession>()
  private nextHostTurnSeq = 0
  private _spawnCount = 0
  private _deliverCount = 0
  failNextStartWith429 = false

  constructor(private readonly options: InMemoryAdapterOptions = {}) {
    this.capabilities = {
      canSteerInFlight: true,
      canDeliverWhenIdle: true,
      canStopHard: true,
      canResume: false,
      canCollectMissedResult: false,
      supportsAttentionBridge: false,
      isolation: 'none',
      canEnforceReadOnly: true,
      ...options.capabilities,
    }
  }

  get spawnCount(): number { return this._spawnCount }
  get deliverCount(): number { return this._deliverCount }

  async startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle> {
    if (this.failNextStartWith429) {
      this.failNextStartWith429 = false
      const err = new Error('upstream rate limited (429)') as Error & { status: number }
      err.status = 429
      throw err
    }
    this._spawnCount++
    const handle: WorkerHandle = {
      adapter: this.adapter,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
      hostSessionId: `mem-${ctx.ticketId}-g${ctx.generation}-${randomUUID().slice(0, 8)}`,
      hostTurnId: `turn-${++this.nextHostTurnSeq}`,
      pgid: 10000 + this._spawnCount,
    }
    this.sessions.set(ctx.assignmentId, {
      ctx,
      roleModel,
      handle,
      deliveredInputs: [],
      stoppedReason: null,
      quiescent: false,
      remainingPids: [handle.pgid ?? 10000],
    })
    await this.options.onAfterStart?.(handle, ctx)
    return handle
  }

  async deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
    this._deliverCount++
    const session = this.sessions.get(handle.assignmentId)
    if (!session || session.stoppedReason !== null) {
      return { attemptId: batch[0]?.attemptId ?? randomUUID(), accepted: false }
    }
    session.deliveredInputs.push(...batch)
    return {
      attemptId: batch[0]?.attemptId ?? randomUUID(),
      accepted: true,
      hostTurnId: `turn-${++this.nextHostTurnSeq}`,
    }
  }

  async requestStop(handle: WorkerHandle, reason: string): Promise<void> {
    const session = this.sessions.get(handle.assignmentId)
    if (!session) return
    session.stoppedReason = reason
    if (session.remainingPids.length === 1 && session.remainingPids[0] === handle.pgid) {
      session.quiescent = true
      session.remainingPids = []
    }
  }

  async confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState> {
    const session = this.sessions.get(handle.assignmentId)
    if (!session) return { quiescent: true }
    if (!session.quiescent) {
      return {
        quiescent: false,
        reason: '执行会话仍在运行或存在残留子进程',
        remainingPids: [...session.remainingPids],
      }
    }
    return { quiescent: true }
  }

  setQuiescence(assignmentId: string, state: QuiescenceState): void {
    const session = this.sessions.get(assignmentId)
    if (!session) return
    session.quiescent = state.quiescent
    const defaultPids = state.quiescent ? [] : [99999]
    session.remainingPids = state.remainingPids ? [...state.remainingPids] : defaultPids
  }

  markExited(assignmentId: string): void {
    this.setQuiescence(assignmentId, { quiescent: true, remainingPids: [] })
  }

  inspectSession(assignmentId: string): InMemorySession | undefined {
    return this.sessions.get(assignmentId)
  }
}
