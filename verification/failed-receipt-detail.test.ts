/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type {
  DeliveryAck,
  HostWorkerAdapter,
  LaunchContext,
  QuiescenceState,
  WorkerHandle,
  WorkerInput,
} from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { resolvePaths } from '../src/paths.ts'
import { formatReceiptBody } from '../src/receipt-format.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' }).trim()

function withTempRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-failed-receipt-')))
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
      return {
        adapter: 'agy-cli',
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        hostSessionId: `agy-${ctx.ticketId}`,
        hostTurnId: 'turn-1',
      }
    },
    async deliverInput(_handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
      return { attemptId: batch[0]?.attemptId ?? 'ack', accepted: true }
    },
    async requestStop(): Promise<void> {},
    async confirmQuiescence() { return quiet },
    async probeQuiescenceOnce() { return quiet },
  }
}

async function runRejectedReport(root: string, reportSummary: string) {
  const repo = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  mkdirSync(paths.homeDir, { recursive: true })
  const domain = new Domain({ dbPath: paths.dbPath, workspaces: new WorkspaceManager({ paths }) })
  const adapter = fakeAgyAdapter()
  const title = '编写 summarize.mjs 汇总脚本及测试'
  const [ticket] = domain.submit({
    opId: 'failed-receipt-submit',
    workspace: repo,
    channel: { surface: 'agy-app', clientSessionId: 's-win' },
    message: '编写汇总脚本',
    tasks: [{ title, instructions: '新增 summarize.mjs', mode: 'live_read', role: 'worker' }],
  })
  await domain.dispatchLaunches({ 'agy-cli': adapter })
  const handle = domain.store.getWorkerHandle(domain.get(ticket!.id)!.assignmentId!)!
  const report = {
    assignmentId: handle.assignmentId,
    generation: handle.generation,
    requirementsVersion: 1,
    summary: reportSummary,
    accepted: false,
    evidence: [],
  }
  const prep = domain.prepareVerification(ticket!.id, report)
  const failed = await domain.finishVerification(prep, report, { 'agy-cli': adapter })
  const outbox = domain.store.listOutbox('pending').filter(item => item.ticketId === ticket!.id)
  return { domain, failed, title, outbox }
}

test('失败回执 1：Worker 上报 accepted=false 时原窗口回执同时包含门禁标签与实际报错正文', async () => {
  await withTempRoot(async root => {
    const reason = '当前隔离工作区绑定的仓库与指令指定的目标验收仓库不一致，无法在授权边界内写入并提交目标脚本。\n- 目标目录为独立 Git 仓库'
    const { domain, failed, title, outbox } = await runRejectedReport(root, reason)
    try {
      assert.equal(failed.status, 'failed')
      assert.equal(outbox.length, 1)
      const formatted = formatReceiptBody(outbox[0]!.text, title)
      assert.match(formatted.text, /【验收未通过】/)
      assert.match(formatted.text, /执行方自行报告结果待回修/)
      assert.match(formatted.text, /当前隔离工作区绑定的仓库与指令指定的目标验收仓库不一致/)
      assert.match(formatted.text, /目标目录为独立 Git 仓库/)
    } finally {
      domain.close()
    }
  })
})

test('失败回执 2：reportSummary 为空或与 missing 相同时不重复拼接', async () => {
  await withTempRoot(async root => {
    const { domain, outbox } = await runRejectedReport(root, '执行方自行报告结果待回修')
    try {
      assert.equal(outbox.length, 1)
      const hits = outbox[0]!.text.match(/执行方自行报告结果待回修/g) ?? []
      assert.equal(hits.length, 1)
    } finally {
      domain.close()
    }
  })
})

test('失败回执 3：超长 reportSummary 在原窗口回执中被截断并保留末尾省略号', async () => {
  await withTempRoot(async root => {
    const longReason = '因'.repeat(1600)
    const { domain, outbox } = await runRejectedReport(root, longReason)
    try {
      assert.equal(outbox.length, 1)
      const lines = outbox[0]!.text.split('\n')
      assert.ok(lines.length >= 2)
      const detail = lines.slice(1).join('\n')
      assert.ok(detail.length <= 361, `期望 detail <= 361，实际 ${detail.length}`)
      assert.ok(detail.endsWith('…'))
    } finally {
      domain.close()
    }
  })
})
