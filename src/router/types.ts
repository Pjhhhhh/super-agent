/** @author Pjh */
import type {
  RouterHostDriver,
  RouterHostModelStatus,
} from '../adapters/agy-router-driver.ts'
import type {
  ChannelContext,
  ControlAction,
  ExecutionPoolKey,
  PoolKey,
  RoleModel,
  TokenUsageSummary,
} from '../contracts.ts'
import type { Domain } from '../domain.ts'
import type { HeartbeatOutboxItem } from '../outbox-relay.ts'
import type { SuperAgentPaths } from '../paths.ts'

export type TurnEnvelope =
  | {
      readonly kind: 'window'
      readonly surface: PoolKey
      readonly clientSessionId: string
      readonly workspace: string
      readonly workspaces: readonly string[]
    }
  | {
      readonly kind: 'external_source'
      readonly sourceScope: string
      readonly workspace: string
    }

export type ResidentRouterModelStatus = RouterHostModelStatus

export interface AppliedRouterOp {
  readonly toolName: string
  readonly opId?: string
  readonly ticketId?: string
  readonly ticketIds?: readonly string[]
  readonly attentionId?: string
  readonly recordedAt: string
}

export interface RouterTurnBinding {
  readonly triggerIds: readonly string[]
  readonly executionId: string
  readonly envelope: TurnEnvelope
  readonly text: string
}

export interface PersistedRouterTriggerDoc {
  readonly triggerId: string
  readonly envelopeKey: string
  readonly envelope: TurnEnvelope
  readonly text: string
  readonly status: string
  readonly fastPathKind?: 'command' | 'control' | 'explain' | 'thread_direct' | 'attention_reply'
  readonly reply?: string
  readonly ticketId?: string
  readonly attentionId?: string
  readonly error?: string
  readonly turnExecutionId?: string
  readonly appliedOps?: readonly AppliedRouterOp[]
  readonly updatedAt: string
}

export interface RouterReconcileSummary {
  readonly requeued: number
  readonly reconciled: number
  readonly needsReconcile: number
}

export interface ResidentRouterContextSnapshot {
  readonly activeTickets: readonly {
    readonly id: string
    readonly title: string
    readonly status: string
    readonly mode: string
    readonly workspace: string
    readonly foregroundRevision: number
    readonly waitReason?: string | null
  }[]
  readonly recentTerminalTickets: readonly {
    readonly id: string
    readonly title: string
    readonly status: string
    readonly workspace: string
    readonly foregroundRevision: number
    readonly summary: string | null
    readonly updatedAt: string
  }[]
  readonly pendingAttentions: readonly {
    readonly id: string
    readonly ticketId: string
    readonly title: string
    readonly kind: string
    readonly prompt: string
    readonly options: readonly string[] | null
    readonly workspace: string
    readonly foregroundRevision: number
    readonly deferred?: boolean
  }[]
}

export interface ResidentRouterTurnRequest {
  readonly surface: PoolKey
  readonly clientSessionId: string
  readonly workspace: string
  readonly workspaces?: readonly string[]
  readonly text: string
  readonly transcriptPath?: string
  readonly triggerId?: string
  readonly requireOutboxAck?: boolean
  readonly softTimeoutMs?: number
}

export interface ResidentRouterTurnResponse {
  readonly status: 'completed' | 'accepted_async'
  readonly route: 'fast_path' | 'resident_router'
  readonly fastPathKind?: 'command' | 'control' | 'explain' | 'thread_direct' | 'attention_reply'
  readonly reply: string
  readonly deliveredOutbox: readonly HeartbeatOutboxItem[]
  readonly ackIds: readonly string[]
  readonly triggerId: string
  readonly ticketId?: string
  readonly attentionId?: string
  readonly routerInvoked: boolean
}

export interface ResidentRouterHandlerInput {
  readonly envelope: TurnEnvelope
  readonly items: readonly {
    readonly triggerId: string
    readonly text: string
    readonly receivedAt: string
  }[]
  readonly snapshot: ResidentRouterContextSnapshot
  readonly routerToken: string
  readonly mcpUrl: string
  readonly routerHost: ExecutionPoolKey
  readonly routerModel: RoleModel
  readonly callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>
  readonly recordTokenUsage: (usage: TokenUsageSummary) => void
}

export type ResidentRouterHandlerResult =
  | string
  | {
      readonly reply: string
      readonly tokenUsage?: TokenUsageSummary | null
      readonly ticketId?: string
      readonly attentionId?: string
    }

export type ResidentRouterHandler = (
  input: ResidentRouterHandlerInput,
) => Promise<ResidentRouterHandlerResult>

export interface ResidentRouterOptions {
  readonly paths: SuperAgentPaths
  readonly domain: Domain
  readonly routerHost?: ExecutionPoolKey
  readonly routerModel?: RoleModel
  readonly routerModels?: Partial<Record<ExecutionPoolKey, RoleModel>>
  readonly softTimeoutMs?: number
  readonly hardTimeoutMs?: number
  readonly stopGraceMs?: number
  readonly maxSessionTurns?: number
  readonly maxSessionCachedTokens?: number
  readonly handler?: ResidentRouterHandler
  readonly invokeTool?: (name: string, args: Record<string, unknown>, envelope: TurnEnvelope) => Promise<unknown>
  readonly getMcpUrl?: () => string
  readonly registerWindow?: (req: ResidentRouterTurnRequest) => {
    readonly deliveredOutbox: readonly HeartbeatOutboxItem[]
    readonly ackIds: readonly string[]
    readonly snapshot: ResidentRouterContextSnapshot
    readonly isWorker: boolean
  }
  readonly onAfterFastPath?: (info: {
    readonly kind: 'command' | 'control' | 'explain' | 'thread_direct' | 'attention_reply'
    readonly ticketId?: string
  }) => Promise<void> | void
  readonly onTakeover?: (req: {
    readonly opId: string
    readonly ticketId: string
    readonly surface: PoolKey
    readonly clientSessionId: string
    readonly workspace: string
    readonly expectedRevision: number
  }) => Promise<{ readonly outcome: string; readonly foregroundRevision?: number; readonly reason?: string }>
  readonly onControlTicket?: (req: {
    readonly opId: string
    readonly id: string
    readonly action: ControlAction
    readonly surface: PoolKey
    readonly clientSessionId: string
    readonly workspace: string
    readonly expectedRevision?: number
  }) => Promise<{ readonly status: string }>
  readonly onResolveAttention?: (req: {
    readonly opId: string
    readonly attentionId: string
    readonly allow?: boolean
    readonly reply?: string
    readonly callerChannel: ChannelContext
    readonly callerWorkspace: string
    readonly expectedRevision?: number
  }) => Promise<{ readonly id: string }>
  readonly onAsyncReply?: (envelope: TurnEnvelope, triggerId: string, reply: string, ticketId?: string) => void
  readonly onWindowTurnSettled?: (surface: PoolKey, clientSessionId: string) => void
  readonly onExternalEventDecision?: (
    eventRefs: readonly string[],
    decision: { readonly action: string; readonly reason: string; readonly reply: string },
  ) => void
  readonly agyBin?: string
  readonly codexBin?: string
  readonly hostDrivers?: Partial<Record<ExecutionPoolKey, RouterHostDriver>>
}

export interface QueuedTurnItem {
  readonly envelope: TurnEnvelope
  readonly envelopeKey: string
  readonly triggerId: string
  readonly text: string
  readonly receivedAt: string
  readonly snapshot: ResidentRouterContextSnapshot
  readonly resolve: (value: {
    readonly reply: string
    readonly ticketId?: string
    readonly attentionId?: string
  }) => void
  readonly reject: (reason: unknown) => void
  timedOut: boolean
}

export interface PersistedResidentRouterState {
  readonly archivedTokenUsage?: TokenUsageSummary | null
  readonly currentSessionTokenUsage?: TokenUsageSummary | null
  readonly tokenUsage?: TokenUsageSummary | null
  readonly handledTurnCount: number
  readonly hostSessionId?: string | null
  readonly modelStatus?: ResidentRouterModelStatus | null
  readonly hostStates?: Partial<Record<ExecutionPoolKey, {
    readonly hostSessionId?: string | null
    readonly modelStatus?: ResidentRouterModelStatus | null
    readonly currentSessionTokenUsage?: TokenUsageSummary | null
    readonly sessionTurnCount?: number
    readonly sessionCachedTokens?: number
    readonly rotationCount?: number
  }>>
  readonly updatedAt: string
}

export interface LiveRouterHostSlot {
  readonly host: ExecutionPoolKey
  readonly model: RoleModel
  readonly driver: RouterHostDriver
  activeSessionToken: string | null
  activeSessionTokenHash: string | null
  currentSessionTokenUsage: TokenUsageSummary | null
  latestAgyTurnUsage: TokenUsageSummary | null
  sessionTurnCount: number
  sessionCachedTokens: number
  rotationCount: number
  hostSessionId: string | null
  modelStatus: ResidentRouterModelStatus | null
  lastClientSessionId: string | null
}

export interface FastPathMatch {
  readonly kind: 'command' | 'control' | 'explain' | 'thread_direct' | 'attention_reply'
  readonly reply: string
  readonly ticketId?: string
  readonly attentionId?: string
}
