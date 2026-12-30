/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { DeliveryAck, HostWorkerAdapter, LaunchContext, QuiescenceState, WorkerHandle, WorkerInput } from '../src/contracts.ts'
import { deriveCompletedDeliveryStage } from '../src/delivery-truth.ts'
import { Domain } from '../src/domain.ts'
import { resolvePaths } from '../src/paths.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' }).trim()

function withTempRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-delivery-truth-')))
  return run(root).finally(() => rmSync(root, { recursive: true, force: true }))
}

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  git(dir, 'config', 'user.name', 'Test User')
  writeFileSync(join(dir, 'README.md'), 'init\n', 'utf8')
  git(dir, 'add', 'README.md')
  git(dir, 'commit', '-m', 'init')
  return realpathSync(dir)
}

function fakeAgyAdapter(): HostWorkerAdapter {
  const quiet: QuiescenceState = { quiescent: true, unknown: false, reason: 'test' }
  return {
    adapter: 'agy-cli',
    capabilities: {
      canSteerInFlight: false,
      canDeliverWhenIdle: true,
      canStopHard: true,
      canResume: false,
      canCollectMissedResult: false,
      supportsAttentionBridge: true,
      isolation: 'process_group',
      canEnforceReadOnly: true,
    },
    async startAssignment(ctx: LaunchContext): Promise<WorkerHandle> {
      return { adapter: 'agy-cli', assignmentId: ctx.assignmentId, generation: ctx.generation, hostSessionId: `agy-${ctx.ticketId}`, hostTurnId: 'turn-1' }
    },
    async deliverInput(_handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
      return { attemptId: batch[0]?.attemptId ?? 'ack', accepted: true }
    },
    async requestStop(): Promise<void> {},
    async confirmQuiescence() { return quiet },
    async probeQuiescenceOnce() { return quiet },
  }
}

/** 从受理到完工验收走完整链路：Worker 在隔离 worktree 提交，`dirtyMain` 时主工作区有未提交改动，快进合入失败。 */
async function completeIsolatedWrite(root: string, summary: (commit: string) => string, dirtyMain: boolean) {
  const repo = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  mkdirSync(paths.homeDir, { recursive: true })
  const domain = new Domain({ dbPath: paths.dbPath, workspaces: new WorkspaceManager({ paths }) })
  const adapter = fakeAgyAdapter()
  const [ticket] = domain.submit({
    opId: 'delivery-truth-write',
    workspace: repo,
    channel: { surface: 'agy-app', clientSessionId: 's1' },
    message: '隔离写入',
    tasks: [{ title: '隔离写', instructions: '新增文件', mode: 'write', role: 'worker', isolateWorktree: true, gitDeliveryMode: 'local_only' }],
  })
  await domain.dispatchLaunches({ 'agy-cli': adapter })
  const handle = domain.store.getWorkerHandle(domain.get(ticket!.id)!.assignmentId!)!
  writeFileSync(join(handle.workspaceDir, 'NEW.txt'), 'hello\n', 'utf8')
  git(handle.workspaceDir, 'add', 'NEW.txt')
  git(handle.workspaceDir, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-m', 'feat: add NEW')
  const commit = git(handle.workspaceDir, 'rev-parse', 'HEAD')
  if (dirtyMain) writeFileSync(join(repo, 'README.md'), 'dirty main\n', 'utf8')
  const report = { assignmentId: handle.assignmentId, generation: handle.generation, requirementsVersion: 1, summary: summary(commit), accepted: true, evidence: [] }
  const prep = domain.prepareVerification(ticket!.id, report, { preflightIsolatedWrite: true })
  const done = await domain.finishVerification(prep, report, { 'agy-cli': adapter })
  return { domain, repo, ticketId: ticket!.id, done, branch: git(handle.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD') }
}

test('交付真相 1：快进失败记为待合入，用户手动合入后同一工单转为已交付', async () => {
  await withTempRoot(async root => {
    const forged = (commit: string) => `已完成修改\n\n> 已快进合入主工作区分支 main (${commit.slice(0, 12)})`
    const { domain, repo, ticketId, done, branch } = await completeIsolatedWrite(root, forged, true)
    try {
      assert.equal(done.status, 'completed')
      assert.equal(done.deliveryStage, 'committed_unmerged', 'Worker 自述“已快进合入”不能把未合入改判为已交付')
      git(repo, 'checkout', '--', 'README.md')
      git(repo, 'merge', '--ff-only', branch)
      assert.equal(domain.get(ticketId)?.deliveryStage, 'delivered', '提交已进入主分支后应以 Git 事实为准')
    } finally {
      domain.close()
    }
  })
})

test('交付真相 2：已快进合入时，Worker 自述“尚未合入”不改变已交付结论', async () => {
  await withTempRoot(async root => {
    const { domain, done } = await completeIsolatedWrite(root, () => '尚未合入主工作区，已保留分支', false)
    try {
      assert.equal(done.status, 'completed')
      assert.equal(done.deliveryStage, 'delivered')
    } finally {
      domain.close()
    }
  })
})

test('交付真相 3：缺少交付记录时只认 Git 事实，不从散文反推', () => {
  // 散文字段来自 Worker 自述或旧版回执，判定函数必须忽略它们。
  const prose = { reportSummary: '已完成\n\n> 已快进合入主工作区分支 main (9aaa36f9e1e2)', ticketSummary: '尚未合入主工作区，已保留分支' }
  const base = { accessMode: 'write', gitDeliveryMode: 'local_only', isolateWorktree: true, latestReportId: 'r1', reportAccepted: true, hasWorktree: false, ...prose } as const
  const inspection = { commit: '9aaa36f9e1e257687ce0698188c3f986619e6f0e', baseCommit: '20a705d138e00952d5bf400cd07306aa0ec6a0ef' }
  assert.equal(deriveCompletedDeliveryStage({ ...base, workspaceInspection: inspection }), 'delivery_unconfirmed')
  assert.equal(deriveCompletedDeliveryStage({ ...base, workspaceInspection: inspection, isAncestorInMain: () => true }), 'delivered')
  assert.equal(deriveCompletedDeliveryStage({ ...base, workspaceInspection: inspection, isAncestorInMain: () => false }), 'delivery_unconfirmed')
  assert.equal(deriveCompletedDeliveryStage({ ...base, workspaceInspection: { commit: inspection.baseCommit, baseCommit: inspection.baseCommit }, isAncestorInMain: () => true }), 'delivery_unconfirmed')
})
