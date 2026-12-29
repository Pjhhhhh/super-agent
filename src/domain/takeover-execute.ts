/** @author Pjh */
import {
  executionPoolSupportsNoWorkspace,
  isNoWorkspace,
  parseExecutionPoolKey,
  resolveEffectiveExecutionPool,
  type ExecutionPoolKey,
  type HostWorkerAdapter,
  type ReasoningEffort,
  type SurfaceKey,
  type TakeoverBatchResult,
  type TakeoverItemResult,
  type TakeoverScope,
  type TicketStatus,
  type WorkerHandle,
} from '../contracts.ts'
import type { TicketIndexRow } from '../store.ts'
import { ticketMatchesWorkspaceScope } from '../nested-workspace.ts'
import { getParentTicketId, getTicketMeta, listChildTicketIds } from '../subtasks.ts'
import { enforceMigrationStopBarrier, finalizeStoppedMigration } from './takeover-barrier.ts'
import type { TakeoverContext, TakeoverMigrationDoc, TakeoverOpDoc } from './takeover-entry.ts'

const TERMINAL_STATUSES = new Set<TicketStatus>(['cancelled', 'completed', 'failed'])

export interface ExecuteTakeoverParams {
  readonly opId: string
  readonly targetSurface: SurfaceKey
  readonly targetPool: ExecutionPoolKey
  readonly targetSessionId: string
  readonly normalizedWorkspace: string | null
  readonly scope: TakeoverScope
  readonly normalizedTicketIds: readonly string[]
  readonly sourcePool?: ExecutionPoolKey
  readonly expectedRevision?: number
  readonly newModel: string | null
  readonly newReasoningEffort: ReasoningEffort | null
  readonly lockNewModel: boolean
  readonly fingerprint: string
  readonly existingCreatedAt?: string
  readonly isCrashResume: boolean
}

export async function executeTakeover(
  ctx: TakeoverContext,
  params: ExecuteTakeoverParams,
  adapters: Partial<Record<WorkerHandle['adapter'], HostWorkerAdapter>>,
): Promise<TakeoverBatchResult> {
  const roots: TicketIndexRow[] = []
  if (params.scope === 'ticket') {
    for (const id of params.normalizedTicketIds) {
      roots.push(ctx.requireTicket(id))
    }
  } else if (params.scope === 'pool') {
    const sourcePool = parseExecutionPoolKey(params.sourcePool, 'sourcePool')
    for (const row of ctx.store.listTicketIndices()) {
      if (resolveEffectiveExecutionPool(row.poolKey) !== sourcePool) continue
      if (params.normalizedWorkspace && !ticketMatchesWorkspaceScope(ctx.store, row, params.normalizedWorkspace)) continue
      roots.push(row)
    }
  } else {
    for (const row of ctx.store.listTicketIndices()) {
      if (!ticketMatchesWorkspaceScope(ctx.store, row, params.normalizedWorkspace!)) continue
      roots.push(row)
    }
  }

  const explicitRootIds = new Set(roots.map(r => r.id))
  const topRoots = roots.filter(root => {
    let cursor = getParentTicketId(ctx.store, root.id)
    const guard = new Set<string>()
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor)
      if (explicitRootIds.has(cursor)) return false
      cursor = getParentTicketId(ctx.store, cursor)
    }
    return true
  })

  const orderedTrees: { rootId: string; nodeIds: string[] }[] = []
  const globalSeen = new Set<string>()
  for (const root of topRoots) {
    const nodeIds: string[] = []
    const visit = (id: string) => {
      if (globalSeen.has(id)) return
      globalSeen.add(id)
      nodeIds.push(id)
      for (const childId of listChildTicketIds(ctx.store, id)) {
        visit(childId)
      }
    }
    visit(root.id)
    if (nodeIds.length > 0) orderedTrees.push({ rootId: root.id, nodeIds })
  }

  type NodePlan =
    | { readonly kind: 'done'; readonly ticketId: string; readonly item: TakeoverItemResult }
    | { readonly kind: 'same_pool'; readonly ticketId: string; readonly row: TicketIndexRow; readonly originSurface: SurfaceKey; readonly fromPool: ExecutionPoolKey }
    | { readonly kind: 'migrate'; readonly ticketId: string; readonly rootId: string; readonly row: TicketIndexRow; readonly originSurface: SurfaceKey; readonly fromPool: ExecutionPoolKey }

  const nodePlans: NodePlan[] = []
  for (const tree of orderedTrees) {
    const blockedSubtree = new Set<string>()
    for (const ticketId of tree.nodeIds) {
      const row = ctx.requireTicket(ticketId)
      const meta = getTicketMeta(ctx.store, row.id)
      const originSurface = meta.originSurface ?? row.surface
      const fromSurface = row.surface
      const fromPool = resolveEffectiveExecutionPool(row.poolKey)
      const revNow = ctx.store.foregroundRevision(row.id)

      if (TERMINAL_STATUSES.has(row.status)) {
        nodePlans.push({
          kind: 'done',
          ticketId: row.id,
          item: {
            ticketId: row.id,
            outcome: 'skipped',
            migrationState: 'skipped',
            reason: `工单已处于终态 (${row.status})，保留既有成果`,
            originSurface,
            fromSurface,
            toSurface: fromSurface,
            fromPool,
            toPool: fromPool,
            foregroundRevision: revNow,
            movedOutboxCount: 0,
            movedOutboxIds: [],
          },
        })
        continue
      }

      const parentId = getParentTicketId(ctx.store, row.id)
      if (parentId && blockedSubtree.has(parentId)) {
        blockedSubtree.add(row.id)
        nodePlans.push({
          kind: 'done',
          ticketId: row.id,
          item: {
            ticketId: row.id,
            outcome: 'blocked',
            reason: `父工单 ${parentId} 未通过接管资格校验，禁止迁移子工单`,
            originSurface,
            fromSurface,
            toSurface: fromSurface,
            fromPool,
            toPool: fromPool,
            foregroundRevision: revNow,
            movedOutboxCount: 0,
            movedOutboxIds: [],
          },
        })
        continue
      }

      const existingMig = ctx.store.getDoc<TakeoverMigrationDoc>('takeover_migration', row.id)
      let blockReason: string | null = null
      if (existingMig && existingMig.opId !== params.opId) {
        blockReason = `工单 ${row.id} 正在执行其他迁移操作 (${existingMig.opId})，请稍后重试`
      } else if (params.normalizedWorkspace && !ticketMatchesWorkspaceScope(ctx.store, row, params.normalizedWorkspace)) {
        blockReason = '工单工作区与接管目录不匹配'
      } else if (isNoWorkspace(row.workspaceDir) && !executionPoolSupportsNoWorkspace(params.targetPool)) {
        blockReason = `目标执行池 ${params.targetPool} 不支持无目录工单`
      } else if (
        !params.isCrashResume
        && params.expectedRevision !== undefined
        && explicitRootIds.has(row.id)
        && revNow !== params.expectedRevision
      ) {
        blockReason = '前台版本已变化，请刷新后重试'
      } else if (!ctx.policy.revalidate(ctx.coreTicket(row).mandate)) {
        blockReason = `工单 ${row.id} 的授权已失效，禁止接管`
      }

      if (blockReason) {
        blockedSubtree.add(row.id)
        nodePlans.push({
          kind: 'done',
          ticketId: row.id,
          item: {
            ticketId: row.id,
            outcome: 'blocked',
            reason: blockReason,
            originSurface,
            fromSurface,
            toSurface: fromSurface,
            fromPool,
            toPool: fromPool,
            foregroundRevision: revNow,
            movedOutboxCount: 0,
            movedOutboxIds: [],
          },
        })
        continue
      }

      if (fromPool === params.targetPool) {
        nodePlans.push({ kind: 'same_pool', ticketId: row.id, row, originSurface, fromPool })
      } else {
        nodePlans.push({
          kind: 'migrate',
          ticketId: row.id,
          rootId: tree.rootId,
          row,
          originSurface,
          fromPool,
        })
      }
    }
  }

  const priorOp = params.isCrashResume ? ctx.store.getDoc<TakeoverOpDoc>('takeover_op', params.opId) : undefined
  const priorResolved = priorOp?.resolvedItems ?? {}
  const orderedNodeIds = orderedTrees.flatMap(tree => tree.nodeIds)
  const resultById = new Map<string, TakeoverItemResult>()
  const migrationsToRun: TakeoverMigrationDoc[] = []
  ctx.store.atomic(() => {
    const at = ctx.now()
    ctx.store.saveDoc('takeover_op', params.opId, {
      opId: params.opId,
      fingerprint: params.fingerprint,
      status: 'in_progress',
      targetSurface: params.targetSurface,
      targetPool: params.targetPool,
      targetSessionId: params.targetSessionId,
      orderedNodeIds,
      resolvedItems: priorResolved,
      createdAt: params.existingCreatedAt ?? at,
      updatedAt: at,
    } satisfies TakeoverOpDoc)

    for (const plan of nodePlans) {
      const alreadyResolved = priorResolved[plan.ticketId]
      if (params.isCrashResume && alreadyResolved && !ctx.store.getDoc('takeover_migration', plan.ticketId)) {
        resultById.set(plan.ticketId, alreadyResolved)
        continue
      }
      if (plan.kind === 'done') {
        resultById.set(plan.ticketId, plan.item)
        continue
      }
      const fresh = ctx.requireTicket(plan.ticketId)
      const revNow = ctx.store.foregroundRevision(fresh.id)
      if (
        !params.isCrashResume
        && params.expectedRevision !== undefined
        && explicitRootIds.has(fresh.id)
        && revNow !== params.expectedRevision
      ) {
        throw new Error(`前台版本在接管冻结期间发生变化 (${fresh.id})`)
      }
      const existingMig = ctx.store.getDoc<TakeoverMigrationDoc>('takeover_migration', fresh.id)
      if (existingMig && existingMig.opId !== params.opId) {
        throw new Error(`工单 ${fresh.id} 存在并发迁移 (${existingMig.opId})`)
      }

      if (plan.kind === 'same_pool') {
        if (params.isCrashResume && fresh.surface === params.targetSurface && fresh.clientSessionId === params.targetSessionId) {
          resultById.set(fresh.id, {
            ticketId: fresh.id,
            outcome: 'taken_over',
            migrationState: 'kept_execution',
            reason: '同执行池接管，仅转移前台持有者并保留健康执行',
            originSurface: plan.originSurface,
            fromSurface: fresh.surface,
            toSurface: params.targetSurface,
            fromPool: plan.fromPool,
            toPool: params.targetPool,
            foregroundRevision: revNow,
            movedOutboxCount: 0,
            movedOutboxIds: [],
            keptExecution: true,
          })
          continue
        }
        const moved = ctx.store.transferTicketForeground({
          ticketId: fresh.id,
          targetSurface: params.targetSurface,
          targetPool: params.targetPool,
          targetSessionId: params.targetSessionId,
          allowCrossSurface: true,
        })
        resultById.set(fresh.id, {
          ticketId: fresh.id,
          outcome: 'taken_over',
          migrationState: 'kept_execution',
          reason: '同执行池接管，仅转移前台持有者并保留健康执行',
          originSurface: plan.originSurface,
          fromSurface: fresh.surface,
          toSurface: params.targetSurface,
          fromPool: plan.fromPool,
          toPool: params.targetPool,
          foregroundRevision: moved.revision,
          movedOutboxCount: moved.moved.length,
          movedOutboxIds: moved.moved,
          keptExecution: true,
        })
        continue
      }

      const migDoc: TakeoverMigrationDoc = existingMig ?? {
        opId: params.opId,
        ticketId: fresh.id,
        rootId: plan.rootId,
        fromSurface: fresh.surface,
        fromPool: plan.fromPool,
        fromSessionId: fresh.clientSessionId,
        targetSurface: params.targetSurface,
        targetPool: params.targetPool,
        targetSessionId: params.targetSessionId,
        phase: 'stopping',
        frozen: true,
        originalStatus: fresh.status,
        newModel: params.newModel,
        newReasoningEffort: params.newReasoningEffort,
        lockNewModel: params.lockNewModel,
        startedAt: at,
        updatedAt: at,
      }
      ctx.store.saveDoc('takeover_migration', fresh.id, migDoc)
      migrationsToRun.push(migDoc)
    }
  })

  const failedBarrierIds = new Set<string>()
  const hasFailedAncestor = (ticketId: string): string | null => {
    let cursor = getParentTicketId(ctx.store, ticketId)
    const guard = new Set<string>()
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor)
      if (failedBarrierIds.has(cursor)) return cursor
      cursor = getParentTicketId(ctx.store, cursor)
    }
    return null
  }
  try {
    for (const mig of migrationsToRun) {
      const currentMig = ctx.store.getDoc<TakeoverMigrationDoc>('takeover_migration', mig.ticketId)
      if (!currentMig) continue
      const failedParent = hasFailedAncestor(currentMig.ticketId)
      if (failedParent) {
        ctx.store.deleteDoc('takeover_migration', currentMig.ticketId)
        const latestRow = ctx.requireTicket(currentMig.ticketId)
        const meta = getTicketMeta(ctx.store, latestRow.id)
        const blockedItem: TakeoverItemResult = {
          ticketId: latestRow.id,
          outcome: 'blocked',
          reason: `父工单 ${failedParent} 运行时停机屏障未通过，级联中止子工单迁移`,
          originSurface: meta.originSurface ?? latestRow.surface,
          fromSurface: latestRow.surface,
          toSurface: latestRow.surface,
          fromPool: currentMig.fromPool,
          toPool: currentMig.fromPool,
          foregroundRevision: ctx.store.foregroundRevision(latestRow.id),
          movedOutboxCount: 0,
          movedOutboxIds: [],
        }
        resultById.set(latestRow.id, blockedItem)
        ctx.recordTakeoverItem(params.opId, latestRow.id, blockedItem)
        failedBarrierIds.add(latestRow.id)
        continue
      }
      if (currentMig.phase === 'stopped') {
        const finalized = finalizeStoppedMigration(ctx, currentMig.ticketId, currentMig, {
          hadActiveRun: currentMig.originalStatus === 'running' || currentMig.originalStatus === 'waiting',
          preservedVerifying: false,
        })
        resultById.set(currentMig.ticketId, finalized)
        ctx.recordTakeoverItem(params.opId, currentMig.ticketId, finalized)
        continue
      }

      const barrier = await enforceMigrationStopBarrier(
        ctx,
        currentMig.ticketId,
        adapters,
        'takeover_migration',
      )
      if (!barrier.stopped) {
        failedBarrierIds.add(currentMig.ticketId)
        const latestRow = ctx.requireTicket(currentMig.ticketId)
        const meta = getTicketMeta(ctx.store, latestRow.id)
        const originSurface = meta.originSurface ?? latestRow.surface
        const revNow = ctx.store.foregroundRevision(latestRow.id)
        const blockedItem: TakeoverItemResult = {
          ticketId: latestRow.id,
          outcome: 'blocked',
          migrationState: 'needs_reconcile',
          reason: barrier.failureReason,
          originSurface,
          fromSurface: latestRow.surface,
          toSurface: latestRow.surface,
          fromPool: currentMig.fromPool,
          toPool: currentMig.fromPool,
          foregroundRevision: revNow,
          movedOutboxCount: 0,
          movedOutboxIds: [],
        }
        resultById.set(latestRow.id, blockedItem)
        ctx.recordTakeoverItem(params.opId, latestRow.id, blockedItem)
        continue
      }

      const updatedMig = ctx.store.getDoc<TakeoverMigrationDoc>('takeover_migration', currentMig.ticketId) ?? currentMig
      const finalized = finalizeStoppedMigration(ctx, currentMig.ticketId, updatedMig, {
        hadActiveRun: barrier.hadActiveRun,
        preservedVerifying: barrier.preservedVerifying,
        handle: barrier.handle,
      })
      resultById.set(currentMig.ticketId, finalized)
      ctx.recordTakeoverItem(params.opId, currentMig.ticketId, finalized)
    }
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error)
    ctx.store.atomic(() => {
      for (const entry of ctx.store.listDocs<TakeoverMigrationDoc>('takeover_migration')) {
        if (entry.value.opId === params.opId && entry.value.phase === 'stopping') {
          ctx.store.deleteDoc('takeover_migration', entry.id)
        }
      }
      const opDoc = ctx.store.getDoc<TakeoverOpDoc>('takeover_op', params.opId)
      ctx.store.saveDoc('takeover_op', params.opId, {
        opId: params.opId,
        fingerprint: params.fingerprint,
        status: 'failed',
        targetSurface: params.targetSurface,
        targetPool: params.targetPool,
        targetSessionId: params.targetSessionId,
        ...(opDoc?.orderedNodeIds ? { orderedNodeIds: opDoc.orderedNodeIds } : {}),
        ...(opDoc?.resolvedItems ? { resolvedItems: opDoc.resolvedItems } : {}),
        error: errMsg,
        createdAt: params.existingCreatedAt ?? ctx.now(),
        updatedAt: ctx.now(),
      } satisfies TakeoverOpDoc)
    })
    throw error
  }

  const items = orderedTrees.flatMap(tree =>
    tree.nodeIds
      .map(id => resultById.get(id))
      .filter((item): item is TakeoverItemResult => item !== undefined),
  )

  const batchResult: TakeoverBatchResult = {
    opId: params.opId,
    targetSurface: params.targetSurface,
    targetPool: params.targetPool,
    targetSessionId: params.targetSessionId,
    items,
    summary: {
      takenOver: items.filter(i => i.outcome === 'taken_over').length,
      blocked: items.filter(i => i.outcome === 'blocked').length,
      skipped: items.filter(i => i.outcome === 'skipped').length,
    },
  }
  ctx.store.saveDoc('takeover_op', params.opId, {
    opId: params.opId,
    fingerprint: params.fingerprint,
    status: 'completed',
    targetSurface: params.targetSurface,
    targetPool: params.targetPool,
    targetSessionId: params.targetSessionId,
    orderedNodeIds,
    resolvedItems: Object.fromEntries(resultById),
    result: batchResult,
    createdAt: params.existingCreatedAt ?? ctx.now(),
    updatedAt: ctx.now(),
  } satisfies TakeoverOpDoc)
  return batchResult
}
