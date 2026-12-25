/** @author Pjh */
import { existsSync } from 'node:fs'
import type { LandingGateCheck, LandingGateContext, LandingGateResult } from './contracts.ts'
import type { ForgeChannel, ForgeStepRecord } from './forge-channel.ts'
import type { Store, TicketIndexRow } from './store.ts'

export interface ForgeDeliveryRunInput {
  readonly ctx: LandingGateContext
  readonly deliveryKey: string
  readonly remote: boolean
  readonly store: Store
  readonly forge: Pick<ForgeChannel, 'deliver' | 'reconcileExistingDelivery'>
  readonly inspectRepoCommonDir: (workspaceDir: string) => string
  readonly current: () => TicketIndexRow
  readonly verify: LandingGateCheck
}

export async function runForgeDeliveryWithReconcile(input: ForgeDeliveryRunInput): Promise<LandingGateResult> {
  const { ctx, deliveryKey, remote, store, forge, inspectRepoCommonDir, current, verify } = input
  const existingRequested = store.getDoc<{ commit?: string; ticketId?: string; verificationEvidence?: unknown[] }>('forge_requested', deliveryKey)
  const existingResult = store.getDoc<{
    pushed?: boolean
    prCreated?: boolean
    prNumber?: number
    merged?: boolean
    verifiedCommit?: string
    summary?: string
  }>('forge_result', deliveryKey)
  const existingSteps = store.getDoc<ForgeStepRecord[]>('forge_steps', deliveryKey) ?? []

  if (
    remote
    && existingResult
    && existingResult.pushed
    && existingResult.prCreated
    && existingResult.prNumber
    && (ctx.gitDeliveryMode !== 'auto_merge_authorized' || existingResult.merged)
  ) {
    return {
      passed: true,
      verifiedCommit: existingResult.verifiedCommit ?? existingRequested?.commit,
      summary: existingResult.summary,
      evidence: [...(existingRequested?.verificationEvidence ?? []), existingResult],
    }
  }

  const nextSteps = [...existingSteps]
  const upsertStep = (rec: ForgeStepRecord) => {
    const idx = nextSteps.findIndex(s => s.step === rec.step && s.targetCommit === rec.targetCommit)
    if (idx >= 0) nextSteps[idx] = rec
    else nextSteps.push(rec)
    store.saveDoc('forge_steps', deliveryKey, nextSteps)
  }

  const resumeFromRemoteEvidence = Boolean(remote && (existingRequested || existingSteps.length > 0))
  let checked: LandingGateResult
  if (resumeFromRemoteEvidence) {
    const frozenCommit = existingRequested?.commit ?? existingSteps[0]?.targetCommit
    const ticketForCheck = current()
    if (ctx.accessMode !== 'write') return { passed: false, summary: '远端交付需要写入授权' }
    if (!frozenCommit) return { passed: false, needsReconcile: true, summary: '既有远端交付记录缺少验收提交，请核对', missing: ['缺少验收提交'] }
    checked = {
      passed: true,
      verifiedCommit: frozenCommit,
      evidence: existingRequested?.verificationEvidence ?? [],
    }
    try {
      const reconciled = await forge.reconcileExistingDelivery({
        workspaceDir: ctx.workspaceDir,
        gitDeliveryMode: ctx.gitDeliveryMode,
        expectedCommit: frozenCommit,
        ...(existingSteps.length > 0 ? { steps: existingSteps } : {}),
      })
      if (reconciled.found && reconciled.result) {
        store.saveDoc('forge_result', deliveryKey, reconciled.result)
        return { passed: true, verifiedCommit: frozenCommit, summary: reconciled.result.summary, evidence: [...(checked.evidence ?? []), reconciled.result] }
      }
      if (reconciled.uncertain !== false) {
        const reason = reconciled.reason ?? '远端交付状态未确认，需人工核对后决定'
        return { passed: false, needsReconcile: true, summary: reason, missing: [reason] }
      }
      if (reconciled.stage === 'pushed' || reconciled.stage === 'pr_created') {
        const repoCommonDir = inspectRepoCommonDir(ctx.workspaceDir)
        upsertStep({
          step: 'push',
          status: 'done',
          repoCommonDir,
          branchName: reconciled.branchName ?? '',
          baseBranch: reconciled.baseBranch ?? '',
          targetCommit: frozenCommit,
          opId: deliveryKey,
          gitDeliveryMode: ctx.gitDeliveryMode,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        })
      }
      if (reconciled.stage === 'pr_created' && reconciled.prNumber !== undefined) {
        const repoCommonDir = inspectRepoCommonDir(ctx.workspaceDir)
        upsertStep({
          step: 'create_pr',
          status: 'done',
          repoCommonDir,
          branchName: reconciled.branchName ?? '',
          baseBranch: reconciled.baseBranch ?? '',
          targetCommit: frozenCommit,
          opId: deliveryKey,
          gitDeliveryMode: ctx.gitDeliveryMode,
          prNumber: reconciled.prNumber,
          ...(reconciled.prUrl ? { prUrl: reconciled.prUrl } : {}),
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        })
      }
      const result = await forge.deliver({
        workspaceDir: ctx.workspaceDir,
        title: ticketForCheck.title,
        gitDeliveryMode: ctx.gitDeliveryMode,
        body: ctx.summary,
        expectedCommit: frozenCommit,
        opId: deliveryKey,
        initialStepState: nextSteps,
        onStepStart: upsertStep,
        onStepDone: upsertStep,
        beforeMutation: () => {
          current()
          store.saveDoc('forge_requested', deliveryKey, {
            commit: frozenCommit,
            ticketId: ticketForCheck.id,
            verificationEvidence: checked.evidence ?? [],
          })
        },
      })
      store.saveDoc('forge_result', deliveryKey, result)
      if (!result.pushed || !result.prCreated || !result.prNumber
        || (ctx.gitDeliveryMode === 'auto_merge_authorized' && !result.merged)) {
        return { passed: false, needsReconcile: true, summary: '远端交付结果不完整，请核对', missing: ['远端交付结果不完整'] }
      }
      return { passed: true, verifiedCommit: frozenCommit, summary: result.summary, evidence: [...(checked.evidence ?? []), result] }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { passed: false, needsReconcile: true, summary: msg, missing: [msg] }
    }
  }

  checked = await verify(ctx)
  if (!checked.passed || !remote) return checked
  const combinedEvidence = [...ctx.evidence, ...(checked.evidence ?? [])]
  if (ctx.accessMode !== 'write' || !combinedEvidence.length) return { passed: false, summary: '远端交付需要写入授权和验收证据' }
  if (!checked.verifiedCommit) return { passed: false, summary: '缺少验收提交' }
  const ticket = current()
  try {
    const result = await forge.deliver({
      workspaceDir: ctx.workspaceDir,
      title: ticket.title,
      gitDeliveryMode: ctx.gitDeliveryMode,
      body: ctx.summary,
      expectedCommit: checked.verifiedCommit,
      opId: deliveryKey,
      initialStepState: nextSteps,
      onStepStart: upsertStep,
      onStepDone: upsertStep,
      beforeMutation: () => {
        current()
        store.saveDoc('forge_requested', deliveryKey, {
          commit: checked.verifiedCommit,
          ticketId: ticket.id,
          verificationEvidence: checked.evidence ?? [],
        })
      },
    })
    store.saveDoc('forge_result', deliveryKey, result)
    if (!result.pushed || !result.prCreated || !result.prNumber
      || (ctx.gitDeliveryMode === 'auto_merge_authorized' && !result.merged)) {
      return { passed: false, needsReconcile: true, summary: '远端交付结果不完整，请核对', missing: ['远端交付结果不完整'] }
    }
    return { passed: true, verifiedCommit: checked.verifiedCommit, summary: result.summary, evidence: [...(checked.evidence ?? []), result] }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (store.getDoc('forge_requested', deliveryKey)) {
      return { passed: false, needsReconcile: true, summary: msg, missing: [msg] }
    }
    return { passed: false, summary: msg }
  }
}

export function clearMissingWorktreeDocs(store: Store, listCompletedOrEnded: () => readonly TicketIndexRow[]): void {
  for (const row of listCompletedOrEnded()) {
    const tree = store.getDoc<{ worktreePath?: string }>('worktree', row.id)
    if (tree?.worktreePath && !existsSync(tree.worktreePath)) {
      store.deleteDoc('worktree', row.id)
    }
  }
}
