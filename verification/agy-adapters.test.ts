/** @author Pjh */
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { promisify } from 'node:util'
import { AgyAppAdapter, buildAgyAppWorkerPrompt } from '../src/adapters/agy-app.ts'
import {
  AgyCliAdapter,
  DEFAULT_AGY_CLI_ARGS,
  buildAgyCliResumeCommand,
  buildAgyCliWorkerPrompt,
} from '../src/adapters/agy-cli.ts'
import { readAgyTranscriptUsage } from '../src/adapters/agy-transcript.ts'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  NO_WORKSPACE_SCOPE,
  isNoWorkspace,
  poolSupportsNoWorkspace,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type LaunchContext,
  type TokenUsageSummary,
  type WorkerHandle,
} from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import {
  ensurePaths,
  loadAgyAppEndpointInfo,
  resolvePaths,
  saveAgyAppEndpointInfo,
} from '../src/paths.ts'
import { Store } from '../src/store.ts'

const execFile = promisify(execFileCb)

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'super-agent-t05-'))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

async function mcpInit(
  port: number,
  authToken: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; sessionId: string | null }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  return { status: res.status, sessionId: res.headers.get('mcp-session-id') }
}

async function mcpCall(
  port: number,
  authToken: string,
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
  rpcId = 2,
): Promise<{ status: number; json: { error?: { code: number; message: string }; result?: { structuredContent?: unknown } } }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  })
  const json = await res.json() as { error?: { code: number; message: string }; result?: { structuredContent?: unknown } }
  return { status: res.status, json }
}

test('T05-1. 控制面防会话锁死、无目录入口边界校验与 CLI --no-workspace 联动', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      adapters: { memory: adapter },
    })
    const port = await coordinator.start()

    try {
      assert.equal(isNoWorkspace(NO_WORKSPACE_SCOPE), true)
      assert.equal(isNoWorkspace('/tmp/a'), false)
      assert.equal(poolSupportsNoWorkspace('agy-app'), true)
      assert.equal(poolSupportsNoWorkspace('agy-cli'), true)
      assert.equal(poolSupportsNoWorkspace('codex-cli'), false)

      const init1 = await mcpInit(port, coordinator.authToken)
      assert.equal(init1.status, 200)
      const sid1 = init1.sessionId!

      const missingSurface = await mcpCall(port, coordinator.authToken, sid1, 'sa_submit', {
        opId: 'missing-surface-1',
        message: '未传 surface 应失败',
        tasks: [{ title: 'NoSurface', instructions: 'x', mode: 'live_read', role: 'worker' }],
      })
      assert.ok(missingSurface.json.error?.message.includes('未绑定接入端'))

      const okApp = await mcpCall(port, coordinator.authToken, sid1, 'sa_submit', {
        opId: 'ok-app-no-ws',
        surface: 'agy-app',
        message: '补传 surface 省略 workspace 应成功',
        tasks: [{ title: 'App-NoWs', instructions: '调研分析', mode: 'live_read', role: 'worker' }],
      })
      assert.equal(okApp.json.error, undefined)
      const appTickets = (okApp.json.result?.structuredContent as {
        tickets: { id: string; workspace: string; repoCommonDir: string; mode: string; gitDeliveryMode: string }[]
      }).tickets
      assert.equal(appTickets[0]?.workspace, NO_WORKSPACE_SCOPE)
      assert.equal(appTickets[0]?.repoCommonDir, NO_WORKSPACE_SCOPE)
      assert.equal(appTickets[0]?.mode, 'live_read')
      assert.equal(appTickets[0]?.gitDeliveryMode, 'local_only')

      const init2 = await mcpInit(port, coordinator.authToken)
      const sid2 = init2.sessionId!
      const codexRejected = await mcpCall(port, coordinator.authToken, sid2, 'sa_submit', {
        opId: 'codex-no-ws-reject',
        surface: 'codex-cli',
        message: 'codex 不支持无目录',
        tasks: [{ title: 'CodexNoWs', instructions: 'x', mode: 'live_read', role: 'worker' }],
      })
      assert.match(codexRejected.json.error?.message ?? '', /仅支持 AGY CLI 只读执行/)

      const cliAfterReject = await mcpCall(port, coordinator.authToken, sid2, 'sa_submit', {
        opId: 'cli-no-ws-after-reject',
        surface: 'agy-cli',
        message: '同会话改传 agy-cli 应立即成功，证明会话未被失败调用锁死',
        tasks: [{ title: 'CliNoWs', instructions: 'y', mode: 'live_read', role: 'worker' }],
      })
      assert.equal(cliAfterReject.json.error, undefined)

      const rejectedCases: { label: string; args: Record<string, unknown> }[] = [
        {
          label: '空字符串 workspace',
          args: { workspace: '', message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'live_read', role: 'worker' }] },
        },
        {
          label: '空白 workspace',
          args: { workspace: '   ', message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'live_read', role: 'worker' }] },
        },
        {
          label: '无目录传物理 repoCommonDir',
          args: { repoCommonDir: repo, message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'live_read', role: 'worker' }] },
        },
        {
          label: '有目录传 sa:no-workspace 作为 repoCommonDir',
          args: { workspace: repo, repoCommonDir: NO_WORKSPACE_SCOPE, message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'live_read', role: 'worker' }] },
        },
        {
          label: '无目录传 mode=write',
          args: { message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'write', role: 'worker' }] },
        },
        {
          label: '无目录传 mode=exclusive_exec',
          args: { message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'exclusive_exec', role: 'worker' }] },
        },
        {
          label: '无目录传 isolateWorktree=true',
          args: { message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'live_read', role: 'worker', isolateWorktree: true }] },
        },
        {
          label: '无目录传 gitDeliveryMode=push_pr',
          args: { message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'live_read', role: 'worker', gitDeliveryMode: 'push_pr' }] },
        },
        {
          label: '无目录传 targetPool=codex-cli',
          args: { message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'live_read', role: 'reviewer', targetPool: 'codex-cli' }] },
        },
        {
          label: '非法 targetPool',
          args: { message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'live_read', role: 'reviewer', targetPool: 'bad-pool' }] },
        },
        {
          label: '非布尔 isolateWorktree',
          args: { workspace: repo, message: 'm', tasks: [{ title: 't', instructions: 'i', mode: 'live_read', role: 'worker', isolateWorktree: 'yes' }] },
        },
      ]

      for (const [idx, item] of rejectedCases.entries()) {
        const res = await mcpCall(port, coordinator.authToken, sid1, 'sa_submit', {
          opId: `reject-${idx}`,
          ...item.args,
        })
        assert.ok(res.json.error, `预期拒绝场景失败: ${item.label}`)
      }

      assert.throws(() => coordinator.domain.submit({
        opId: 'no-ws-event-ref',
        workspace: NO_WORKSPACE_SCOPE,
        eventRef: 'event:evt-1',
        message: '无目录禁止 eventRef',
        channel: { surface: 'agy-app', clientSessionId: 'c1' },
        tasks: [{ title: 't', instructions: 'i', mode: 'live_read', role: 'worker' }],
      }), /eventRef/)

      const followEscalate = await mcpCall(port, coordinator.authToken, sid1, 'sa_follow', {
        opId: 'escalate-no-ws',
        id: appTickets[0]!.id,
        text: '尝试升权',
        mode: 'write',
      })
      assert.ok(followEscalate.json.error?.message.includes('禁止升级'))

      const emptyStatus = await mcpCall(port, coordinator.authToken, sid1, 'sa_status', { workspace: '   ' })
      assert.ok(emptyStatus.json.error?.message.includes('不能为空'))

      const cliBin = resolve(process.cwd(), 'bin/super-agent.mjs')
      const { stdout: cliSubmitOut } = await execFile(cliBin, [
        'submit',
        '--home',
        homeDir,
        '--no-workspace',
        '--surface',
        'agy-app',
        '--message',
        'CLI 无目录默认 live_read 提交',
      ], {
        encoding: 'utf8',
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41234',
          ANTIGRAVITY_CSRF_TOKEN: 'cli-sync-csrf',
          ANTIGRAVITY_PROJECT_ID: 'proj-sync-1',
        },
      })
      const cliSubmitted = JSON.parse(cliSubmitOut) as {
        tickets: { id: string; workspace: string; mode: string; gitDeliveryMode: string }[]
      }
      assert.equal(cliSubmitted.tickets[0]?.workspace, NO_WORKSPACE_SCOPE)
      assert.equal(cliSubmitted.tickets[0]?.mode, 'live_read')
      assert.equal(cliSubmitted.tickets[0]?.gitDeliveryMode, 'local_only')

      const syncedEndpoint = loadAgyAppEndpointInfo(paths.agyAppEndpointPath)
      assert.equal(syncedEndpoint?.address, 'http://127.0.0.1:41234')
      assert.equal(syncedEndpoint?.csrfToken, 'cli-sync-csrf')
      assert.equal(statSync(paths.agyAppEndpointPath).mode & 0o777, 0o600)

      await assert.rejects(() => execFile(cliBin, [
        'submit',
        '--home',
        homeDir,
        '--no-workspace',
        '--workspace',
        repo,
        '--surface',
        'agy-app',
        '--message',
        '互斥参数应报错',
      ], { encoding: 'utf8' }))

      await assert.rejects(() => execFile(cliBin, [
        'submit',
        '--home',
        homeDir,
        '--no-workspace',
        '--surface',
        'agy-app',
        '--mode',
        'write',
        '--message',
        '无目录写模式应报错',
      ], { encoding: 'utf8' }))

      const { stdout: cliStatusOut } = await execFile(cliBin, [
        'status',
        '--home',
        homeDir,
        '--no-workspace',
      ], { encoding: 'utf8' })
      const cliStatus = JSON.parse(cliStatusOut) as { tickets: { id: string; workspace: string }[] }
      assert.ok(cliStatus.tickets.length >= 3)
      assert.ok(cliStatus.tickets.every(t => t.workspace === NO_WORKSPACE_SCOPE))
    } finally {
      await coordinator.stop()
    }
  })
})

test('T05-2. 跨作用域依赖双向禁止与无目录批内依赖上游报告摘要内联', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const domain = new Domain({ dbPath: join(dir, 'state.sqlite') })
    const adapter = new InMemoryExecutorAdapter()

    try {
      const [noWsT1, noWsT2] = domain.submit({
        opId: 'no-ws-chain',
        workspace: NO_WORKSPACE_SCOPE,
        message: '无目录批内依赖链',
        channel: { surface: 'agy-app', clientSessionId: 'app-1' },
        tasks: [
          { key: 'research', title: '上游调研', instructions: '调研协议', mode: 'live_read', role: 'worker' },
          { key: 'summary', title: '下游汇总', instructions: '基于上游汇总', mode: 'live_read', role: 'worker', dependencies: ['research'] },
        ],
      })
      assert.equal(noWsT1!.id, 'T-01')
      assert.equal(noWsT2!.id, 'T-02')

      const [physT3] = domain.submit({
        opId: 'phys-ticket',
        workspace: repo,
        message: '物理工作区工单',
        channel: { surface: 'agy-app', clientSessionId: 'app-1' },
        tasks: [{ title: 'Phys', instructions: '操作仓库', mode: 'live_read', role: 'worker' }],
      })
      assert.equal(physT3!.id, 'T-03')

      assert.throws(() => domain.submit({
        opId: 'cross-phys-on-nows',
        workspace: repo,
        message: '物理工单依赖无目录工单应拒绝',
        channel: { surface: 'agy-app', clientSessionId: 'app-1' },
        tasks: [{ title: 'Bad1', instructions: 'x', mode: 'live_read', role: 'worker', dependencies: ['T-01'] }],
      }), /禁止跨无目录会话与物理工作区/)

      assert.throws(() => domain.submit({
        opId: 'cross-nows-on-phys',
        workspace: NO_WORKSPACE_SCOPE,
        message: '无目录工单依赖物理工单应拒绝',
        channel: { surface: 'agy-app', clientSessionId: 'app-1' },
        tasks: [{ title: 'Bad2', instructions: 'x', mode: 'live_read', role: 'worker', dependencies: ['T-03'] }],
      }), /禁止跨无目录会话与物理工作区/)

      await domain.dispatchTick({ memory: adapter })
      const runningT1 = domain.get('T-01')!
      assert.equal(runningT1.status, 'running')
      assert.equal(domain.get('T-02')?.status, 'waiting')

      adapter.markExited(runningT1.assignmentId!)
      await domain.verifyAndComplete('T-01', {
        assignmentId: runningT1.assignmentId!,
        generation: runningT1.generation,
        requirementsVersion: 1,
        summary: '上游调研关键结论 XYZ',
        accepted: true,
      }, { memory: adapter })

      const tick2 = await domain.dispatchTick({ memory: adapter })
      assert.ok(tick2.launched.includes('T-02'))
      const t2Running = domain.get('T-02')!
      const t2Session = adapter.inspectSession(t2Running.assignmentId!)!
      assert.ok(
        t2Session.ctx.instructions.includes('上游调研关键结论 XYZ'),
        `下游指令应内联上游报告摘要，实际: ${t2Session.ctx.instructions}`,
      )
    } finally {
      domain.close()
    }
  })
})

test('T05-3. 免锁真并发、单飞 runDispatchTick、429 按 Assignment 退避与重启恢复 workerTokens', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    let activeStartCalls = 0
    let maxConcurrentDispatchStarts = 0
    const startedTickets: string[] = []
    const probedAssignments = new Set<string>()
    let failFirstCliWith429 = true

    class ControlledAdapter implements HostWorkerAdapter {
      readonly adapter = 'memory' as const
      readonly sessions = new Map<string, { ctx: LaunchContext; quiescent: boolean }>()

      async startAssignment(ctx: LaunchContext): Promise<WorkerHandle> {
        activeStartCalls++
        maxConcurrentDispatchStarts = Math.max(maxConcurrentDispatchStarts, activeStartCalls)
        startedTickets.push(ctx.ticketId)
        await new Promise(r => setTimeout(r, 25))
        activeStartCalls--
        if (failFirstCliWith429 && ctx.ticketId === 'T-04') {
          failFirstCliWith429 = false
          const err = new Error('429 rate limited') as Error & { status: number }
          err.status = 429
          throw err
        }
        this.sessions.set(ctx.assignmentId, { ctx, quiescent: false })
        return {
          adapter: 'memory',
          assignmentId: ctx.assignmentId,
          generation: ctx.generation,
          hostSessionId: `ctrl-${ctx.ticketId}`,
          hostTurnId: 'turn-1',
          pgid: null,
        }
      }

      async deliverInput(_h: WorkerHandle, batch: readonly { attemptId: string }[]) {
        return { attemptId: batch[0]?.attemptId ?? 'noop', accepted: false }
      }
      async requestStop() {}
      async probeQuiescenceOnce(handle: WorkerHandle) {
        probedAssignments.add(handle.assignmentId)
        return this.confirmQuiescence(handle)
      }
      async confirmQuiescence(handle: WorkerHandle) {
        const s = this.sessions.get(handle.assignmentId)
        return s?.quiescent === false ? { quiescent: false, reason: 'running' } : { quiescent: true }
      }
    }

    const controlled = new ControlledAdapter()
    const settings: HostRoutingSettings = {
      ...DEFAULT_HOST_ROUTING_SETTINGS,
      pools: {
        'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers: 4 },
        'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers: 4 },
        'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers: 4 },
      },
    }

    const coordinator1 = new CoordinatorServer({
      paths,
      settings,
      adapters: { memory: controlled },
      watchdogIntervalMs: null,
      watchdogOptions: { wakeTimeProvider: () => null },
    })
    await coordinator1.start()

    try {
      assert.throws(() => coordinator1.domain.store.acquireLease({
        workspaceDir: NO_WORKSPACE_SCOPE,
        ticketId: 'T-99',
        repoCommonDir: NO_WORKSPACE_SCOPE,
        assignmentId: 'a-99',
        generation: 1,
        mode: 'live_read',
        dirty: false,
        acquiredAt: new Date().toISOString(),
      }), /禁止为无目录工单写入物理目录租约/)

      coordinator1.domain.submit({
        opId: 'conc-app',
        workspace: NO_WORKSPACE_SCOPE,
        message: '无目录同池并发 3 单',
        channel: { surface: 'agy-app', clientSessionId: 'win-app' },
        tasks: [
          { title: 'A1', instructions: '1', mode: 'live_read', role: 'worker' },
          { title: 'A2', instructions: '2', mode: 'live_read', role: 'worker' },
          { title: 'A3', instructions: '3', mode: 'live_read', role: 'worker' },
        ],
      })
      coordinator1.domain.submit({
        opId: 'rate-limit-cli',
        workspace: NO_WORKSPACE_SCOPE,
        message: 'cli 首单 429 后第二单同轮独立启动',
        channel: { surface: 'agy-cli', clientSessionId: 'win-cli' },
        tasks: [
          { title: 'C1', instructions: '1', mode: 'live_read', role: 'worker' },
          { title: 'C2', instructions: '2', mode: 'live_read', role: 'worker' },
        ],
      })

      await Promise.all([
        coordinator1.runDispatchTick(),
        coordinator1.runDispatchTick(),
        coordinator1.runDispatchTick(),
      ])

      assert.equal(maxConcurrentDispatchStarts, 1, 'runDispatchTick 单飞锁应禁止底层 dispatchTick 交错重入')
      assert.equal(coordinator1.domain.store.listLeases().length, 0, '无目录工单并发运行期间 sa_lease 须全程为 0')
      assert.equal(coordinator1.domain.get('T-01')?.status, 'running')
      assert.equal(coordinator1.domain.get('T-02')?.status, 'running')
      assert.equal(coordinator1.domain.get('T-03')?.status, 'running')
      const limited = coordinator1.domain.get('T-04')!
      const peer = coordinator1.domain.get('T-05')!
      assert.equal(limited.status, 'queued')
      assert.ok(limited.assignmentId)
      assert.equal(limited.rateLimit?.kind, 'backoff')
      assert.equal(limited.rateLimit?.assignmentId, limited.assignmentId)
      assert.equal(limited.rateLimit?.generation, limited.generation)
      assert.equal(controlled.sessions.has(limited.assignmentId), false, '启动失败后没有存活的 Worker')
      assert.equal(peer.poolKey, limited.poolKey)
      assert.equal(peer.status, 'running')
      assert.ok(peer.assignmentId)
      assert.equal(controlled.sessions.get(peer.assignmentId)?.quiescent, false)

      const report = await coordinator1.runWatchdogTick()
      assert.deepEqual(report.exemptedRateLimited, ['T-04'])
      assert.ok(probedAssignments.has(peer.assignmentId), 'Watchdog 仍须巡检同池 T-05')
      assert.deepEqual(startedTickets.filter(id => id === 'T-04' || id === 'T-05'), ['T-04', 'T-05'])

      const t1 = coordinator1.domain.get('T-01')!
      const t1TokenPath = coordinator1.domain.workerTokenPathFor(t1.id, t1.assignmentId!, t1.generation)
      assert.equal(existsSync(t1TokenPath), true)
      const originalToken = readFileSync(t1TokenPath, 'utf8').trim()

      const orphanTokenPath = join(paths.workerTokenDir, 'T-99-orphan-g1.token')
      writeFileSync(orphanTokenPath, 'stale-orphan-token\n', { mode: 0o600 })

      await coordinator1.stop()
      assert.equal(existsSync(t1TokenPath), true, 'stop() 严禁删除磁盘上仍在活跃期的 .token 文件')

      const coordinator2 = new CoordinatorServer({
        paths,
        settings,
        adapters: { memory: controlled },
        watchdogIntervalMs: null,
      })
      const port2 = await coordinator2.start()
      try {
        assert.equal(existsSync(orphanTokenPath), false, 'start() 恢复令牌后应清理孤儿 .token 文件')

        const progRes = await fetch(`http://127.0.0.1:${port2}/mcp/worker`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${originalToken}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'sa_worker_progress', arguments: { checkpoint: '重启后原令牌续传进度' } },
          }),
        })
        assert.equal(progRes.status, 200, '守护重启后活跃 Worker 持原令牌回调不得 401')

        controlled.sessions.get(t1.assignmentId!)!.quiescent = true
        const reportRes = await fetch(`http://127.0.0.1:${port2}/mcp/worker`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${originalToken}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'sa_worker_report', arguments: { summary: '重启后顺利完工', accepted: true } },
          }),
        })
        assert.equal(reportRes.status, 200)
        assert.equal(coordinator2.domain.get('T-01')?.status, 'completed')
        assert.equal(existsSync(t1TokenPath), false, '工单完工后原令牌磁盘文件应被彻底吊销清理')
      } finally {
        await coordinator2.stop()
      }
    } finally {
      try { await coordinator1.stop() } catch {}
    }
  })
})

test('T05-4. AgyAppAdapter 环回 Mock Connect 服务、防 SSRF、隔离 worktree 与防因果自死锁', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const mainRepo = join(dir, 'main-repo')
    const worktreeRepo = join(dir, 'wt-repo')
    mkdirSync(mainRepo, { recursive: true })
    mkdirSync(worktreeRepo, { recursive: true })
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)

    const capturedRequests: {
      path: string
      headers: Record<string, string | string[] | undefined>
      body: Record<string, unknown>
    }[] = []
    const runStates = new Map<string, string>()
    let convSeq = 0

    const mockServer: Server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}
        capturedRequests.push({ path: req.url ?? '/', headers: req.headers, body })
        res.setHeader('Content-Type', 'application/json')

        if (req.url === '/product.v1.ConversationService/CreateConversation') {
          const id = `conv-mock-${++convSeq}`
          runStates.set(id, 'RUN_STATE_RUNNING')
          res.end(JSON.stringify({ conversation: { id, state: { runState: 'RUN_STATE_RUNNING' } } }))
          return
        }
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          const id = String(body.conversationId ?? '')
          if (id === 'conv-missing-404') {
            res.statusCode = 404
            res.end(JSON.stringify({ code: 'not_found', message: 'not found' }))
            return
          }
          const state = runStates.get(id) ?? 'RUN_STATE_IDLE'
          res.end(JSON.stringify({ id, state: { runState: state } }))
          return
        }
        if (req.url === '/product.v1.ConversationService/UpdateConversation') {
          res.end(JSON.stringify({ id: body.conversationId, annotations: body.annotations }))
          return
        }
        res.statusCode = 404
        res.end(JSON.stringify({ code: 'not_found' }))
      })
    })

    await new Promise<void>(resolveListen => mockServer.listen(0, '127.0.0.1', () => resolveListen()))
    const addr = mockServer.address()
    assert.ok(addr && typeof addr !== 'string')
    const mockAddress = `127.0.0.1:${addr.port}`

    try {
      const evilAdapter = new AgyAppAdapter({
        endpoint: { address: 'https://evil.example:443', csrfToken: 'secret-csrf' },
      })
      await assert.rejects(() => evilAdapter.startAssignment({
        ticketId: 'T-EVIL',
        assignmentId: 'a-evil',
        generation: 1,
        launchAttemptId: 'l-evil',
        role: 'worker',
        accessMode: 'live_read',
        repoCommonDir: NO_WORKSPACE_SCOPE,
        workspaceDir: NO_WORKSPACE_SCOPE,
        instructions: 'ssrf check',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: '/tmp/t',
      }, { model: null }), /退出后台执行池/)
      await assert.rejects(() => evilAdapter.requestStop({
        adapter: 'agy-app',
        assignmentId: 'a-evil',
        generation: 1,
        hostSessionId: 'conv-evil',
      }, 'ssrf check'), /本机环回地址/)

      saveAgyAppEndpointInfo(paths.agyAppEndpointPath, {
        address: mockAddress,
        csrfToken: 'mock-csrf-token',
        workspaceDir: mainRepo,
        projectId: 'proj-main-123',
      })

      const agyAppAdapter = new AgyAppAdapter({
        paths,
        quiescencePollMs: 30,
        quiescenceTimeoutMs: 5_000,
      })

      const legacyHandle: WorkerHandle = {
        adapter: 'agy-app',
        assignmentId: 'a-legacy',
        generation: 1,
        hostSessionId: 'conv-legacy-1',
        hostTurnId: null,
        pgid: null,
      }
      runStates.set('conv-legacy-1', 'RUN_STATE_RUNNING')
      const deliverAck = await agyAppAdapter.deliverInput(legacyHandle, [{
        id: 'in-1',
        attemptId: 'att-1',
        kind: 'follow',
        text: '追加要求',
        ref: 'event:e1',
      }])
      assert.equal(deliverAck.accepted, false)
      assert.equal(deliverAck.unavailable, true)
      assert.match(deliverAck.reason ?? '', /退出后台执行池/)

      await agyAppAdapter.requestStop(legacyHandle, 'user pause')
      const stopUpdateReq = capturedRequests.filter(r => r.path.endsWith('/UpdateConversation')).at(-1)!
      assert.deepEqual(stopUpdateReq.body, {
        conversationId: legacyHandle.hostSessionId,
        annotations: { tags: ['super-agent', 'stop-requested'], archived: true },
      })
      assert.equal(capturedRequests.some(r => r.path.endsWith('/DeleteConversation')), false)

      setTimeout(() => {
        runStates.set('conv-legacy-1', 'RUN_STATE_IDLE')
      }, 60)
      const quiesced = await agyAppAdapter.confirmQuiescence(legacyHandle)
      assert.equal(quiesced.quiescent, true)

      const noArchiveAdapter = new AgyAppAdapter({
        paths,
        autoArchive: false,
        quiescencePollMs: 30,
        quiescenceTimeoutMs: 5_000,
      })
      await noArchiveAdapter.requestStop({
        ...legacyHandle,
        assignmentId: 'a-noarc',
        hostSessionId: 'conv-noarc',
      }, 'stop no-archive')
      const noArchiveStopReq = capturedRequests.filter(r => r.path.endsWith('/UpdateConversation')).at(-1)!
      assert.deepEqual(noArchiveStopReq.body, {
        conversationId: 'conv-noarc',
        annotations: { tags: ['super-agent', 'stop-requested'] },
      })

      const missingQuiescence = await agyAppAdapter.probeQuiescenceOnce({
        adapter: 'agy-app',
        assignmentId: 'a-404',
        generation: 1,
        hostSessionId: 'conv-missing-404',
        hostTurnId: null,
        pgid: null,
      })
      assert.equal(missingQuiescence.quiescent, false)
      assert.match(missingQuiescence.reason ?? '', /404/)
    } finally {
      await new Promise<void>(resolveClose => mockServer.close(() => resolveClose()))
    }
  })
})

test('T05-5. AgyCliAdapter 0555 静态空目录、相对参数约束、权限硬拦截与 PGID 静默/残留捕获', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)

    assert.equal(statSync(paths.emptyWorkspaceDir).mode & 0o777, 0o555)
    assert.throws(() => writeFileSync(join(paths.emptyWorkspaceDir, 'probe.txt'), 'deny'), /EACCES|EPERM/)

    assert.deepEqual(
      [...DEFAULT_AGY_CLI_ARGS],
      ['acp', '--stdio', '--dangerously-skip-permissions', '--gemini-dir', '.gemini', '--app-data-dir', 'antigravity-cli'],
    )
    assert.throws(
      () => new AgyCliAdapter({ paths, baseArgs: ['acp', '--stdio', '--app-data-dir', '/tmp/abs'] }),
      /非绝对相对目录名/,
    )
    assert.equal(buildAgyCliResumeCommand('conv-abc-99'), 'agy --conversation conv-abc-99')
    assert.throws(() => buildAgyCliResumeCommand(''), /无效的 hostSessionId/)
    assert.throws(() => buildAgyCliResumeCommand('conv-1; rm -rf /'), /无效的 hostSessionId/)
    assert.throws(() => buildAgyCliResumeCommand('conv-1\nwhoami'), /无效的 hostSessionId/)

    const writeRepo = join(dir, 'write-repo')
    mkdirSync(writeRepo, { recursive: true })
    const mockAcpScript = join(dir, 'mock-acp.mjs')
    const traceFile = join(dir, 'acp-trace.json')
    const writeTraceFile = join(dir, 'acp-write-trace.json')
    const realAuthTokenPath = realpathSync(paths.homeDir) + '/auth.token'
    writeFileSync(mockAcpScript, `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'

let mcpUrl = ''
let authHeader = ''
let mode = 'clean'
const trace = {
  cwd: process.cwd(),
  home: process.env.HOME || '',
  hasLsAddress: 'ANTIGRAVITY_LS_ADDRESS' in process.env,
  hasCsrfToken: 'ANTIGRAVITY_CSRF_TOKEN' in process.env,
  permissions: [],
}

let rpcSeq = 100
const pending = new Map()
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}
function callClient(method, params) {
  const id = ++rpcSeq
  return new Promise(resolve => {
    pending.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}

let buf = ''
process.stdin.on('data', chunk => {
  buf += chunk.toString('utf8')
  let idx = buf.indexOf('\\n')
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (line) void onMessage(JSON.parse(line))
    idx = buf.indexOf('\\n')
  }
})

async function onMessage(msg) {
  if (!msg.method && msg.id && pending.has(msg.id)) {
    const res = pending.get(msg.id)
    pending.delete(msg.id)
    res(msg.result)
    return
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
    return
  }
  if (msg.method === 'session/new') {
    const server = msg.params?.mcpServers?.[0]
    mcpUrl = server?.url || ''
    authHeader = server?.headers?.[0]?.value || ''
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-' + process.pid } })
    return
  }
  if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })
    return
  }
  if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text || ''
    if (promptText.includes('SPAWN_ORPHAN')) mode = 'orphan'
    else if (promptText.includes('HOLD_ONLY')) mode = 'hold'
    else if (promptText.includes('WRITE_AUTH_CHECK')) mode = 'write_auth'
    else mode = 'clean'

    if (mode === 'write_auth') {
      const authPerm = await callClient('session/request_permission', {
        toolCall: {
          kind: 'read',
          title: 'read_file',
          name: 'read_file',
          rawInput: { path: ${JSON.stringify(realAuthTokenPath)} },
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      })
      const normalWritePerm = await callClient('session/request_permission', {
        toolCall: {
          kind: 'edit',
          title: 'write_file',
          name: 'write_file',
          rawInput: { path: ${JSON.stringify(join(writeRepo, 'ok.txt'))} },
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      })
      const capitalPathWritePerm = await callClient('session/request_permission', {
        toolCall: {
          title: 'write_file',
          name: 'write_file',
          rawInput: { Path: ${JSON.stringify(join(writeRepo, 'cap.txt'))} },
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      })
      writeFileSync(${JSON.stringify(writeTraceFile)}, JSON.stringify({ authPerm, normalWritePerm, capitalPathWritePerm }))
      await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: authHeader },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'sa_worker_report',
            arguments: { summary: 'write 模式敏感路径拦截校验完工', accepted: true },
          },
        }),
      }).catch(() => {})
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }

    const writePerm = await callClient('session/request_permission', {
      toolCall: { kind: 'edit', title: 'write_file', name: 'write_file' },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    })
    trace.permissions.push({ op: 'edit', result: writePerm })

    const workerPerm = await callClient('session/request_permission', {
      toolCall: { kind: 'other', title: 'super-agent-worker/sa_worker_report', name: 'sa_worker_report' },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    })
    trace.permissions.push({ op: 'worker_report', result: workerPerm })

    writeFileSync(${JSON.stringify(traceFile)}, JSON.stringify(trace))

    if (mode === 'hold') {
      return
    }
    if (mode === 'orphan') {
      const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        stdio: 'ignore',
      })
      sleeper.unref()
    }

    await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authHeader },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'sa_worker_report',
          arguments: { summary: 'ACP mock 完工汇报 (' + mode + ')', accepted: true },
        },
      }),
    }).catch(() => {})
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
}
`, { mode: 0o600 })

    const prevLsAddress = process.env.ANTIGRAVITY_LS_ADDRESS
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN
    process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:59999'
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'should-be-stripped'

    const agyCliAdapter = new AgyCliAdapter({
      paths,
      agyBin: process.execPath,
      baseArgs: [mockAcpScript],
      stopGraceMs: 1_500,
    })

    const coordinator = new CoordinatorServer({
      paths,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      adapters: { 'agy-cli': agyCliAdapter },
      watchdogIntervalMs: null,
    })
    await coordinator.start()

    const orphanPgidsToClean: number[] = []

    try {
      coordinator.domain.submit({
        opId: 'cli-clean-1',
        workspace: NO_WORKSPACE_SCOPE,
        message: '无目录 ACP 正常完工测试',
        channel: { surface: 'agy-cli', clientSessionId: 'term-1' },
        tasks: [{ title: 'CliClean', instructions: 'CLEAN_RUN', mode: 'live_read', role: 'worker' }],
      })
      await coordinator.runDispatchTick()

      const deadline1 = Date.now() + 5_000
      while (Date.now() < deadline1 && coordinator.domain.get('T-01')?.status !== 'completed') {
        await new Promise(r => setTimeout(r, 40))
      }
      const t1Done = coordinator.domain.get('T-01')!
      assert.equal(t1Done.status, 'completed', '无残留子进程时 ACP 应顺利完成静默确权并 completed')

      const trace = JSON.parse(readFileSync(traceFile, 'utf8')) as {
        cwd: string
        home: string
        hasLsAddress: boolean
        hasCsrfToken: boolean
        permissions: { op: string; result: { outcome?: { outcome?: string; optionId?: string } } }[]
      }
      assert.equal(realpathSync(trace.cwd), realpathSync(paths.emptyWorkspaceDir))
      assert.ok(trace.home.length > 0, '子进程 env.HOME 必须非空')
      assert.equal(trace.hasLsAddress, false, '子进程 env 应剥离 ANTIGRAVITY_LS_ADDRESS')
      assert.equal(trace.hasCsrfToken, false, '子进程 env 应剥离 ANTIGRAVITY_CSRF_TOKEN')
      assert.equal(
        trace.permissions.find(p => p.op === 'edit')?.result.outcome?.optionId,
        'reject_once',
        '无目录/live_read 写权限请求必须被硬拒绝',
      )
      assert.equal(
        trace.permissions.find(p => p.op === 'worker_report')?.result.outcome?.optionId,
        'allow_once',
        'super-agent-worker 回调工具权限应放行',
      )
      assert.equal(readdirSync(paths.emptyWorkspaceDir).length, 0, '0555 空目录内应保持零文件生成')

      coordinator.domain.submit({
        opId: 'cli-hold-probe',
        workspace: NO_WORKSPACE_SCOPE,
        message: '验证纯探活 confirmQuiescence 不误杀存活进程',
        channel: { surface: 'agy-cli', clientSessionId: 'term-1' },
        tasks: [{ title: 'CliHold', instructions: 'HOLD_ONLY', mode: 'live_read', role: 'worker' }],
      })
      await coordinator.runDispatchTick()
      const t2 = coordinator.domain.get('T-02')!
      const t2Handle = coordinator.domain.store.getWorkerHandle(t2.assignmentId!)!
      assert.ok(t2Handle.pgid && t2Handle.pgid > 0)
      orphanPgidsToClean.push(t2Handle.pgid)
      const probe = await agyCliAdapter.confirmQuiescence({
        adapter: 'agy-cli',
        assignmentId: t2Handle.assignmentId,
        generation: t2Handle.generation,
        hostSessionId: t2Handle.hostSessionId,
        hostTurnId: t2Handle.hostTurnId,
        pgid: t2Handle.pgid,
      })
      assert.equal(probe.quiescent, false, '非 verifying 纯探活不得杀死存活的 ACP 进程')
      await agyCliAdapter.requestStop({
        adapter: 'agy-cli',
        assignmentId: t2Handle.assignmentId,
        generation: t2Handle.generation,
        hostSessionId: t2Handle.hostSessionId,
        hostTurnId: t2Handle.hostTurnId,
        pgid: t2Handle.pgid,
      }, 'cleanup hold')

      coordinator.domain.submit({
        opId: 'cli-orphan-1',
        workspace: NO_WORKSPACE_SCOPE,
        message: '验证残留后台子进程被 confirmQuiescence 精准捕获转 needs_reconcile',
        channel: { surface: 'agy-cli', clientSessionId: 'term-1' },
        tasks: [{ title: 'CliOrphan', instructions: 'SPAWN_ORPHAN', mode: 'live_read', role: 'worker' }],
      })
      await coordinator.runDispatchTick()
      const t3Start = coordinator.domain.get('T-03')!
      const t3Handle = coordinator.domain.store.getWorkerHandle(t3Start.assignmentId!)!
      if (t3Handle.pgid) orphanPgidsToClean.push(t3Handle.pgid)

      const deadline3 = Date.now() + 5_000
      while (Date.now() < deadline3 && coordinator.domain.get('T-03')?.status !== 'needs_reconcile') {
        await new Promise(r => setTimeout(r, 40))
      }
      const t3After = coordinator.domain.get('T-03')!
      assert.equal(t3After.status, 'needs_reconcile', '残留后台子进程必须被 -pgid 探活捕获并转 needs_reconcile')
      assert.ok(t3After.waitReason?.includes('静默确权未通过'))

      coordinator.domain.submit({
        opId: 'cli-write-auth-guard',
        workspace: writeRepo,
        message: '验证 write 模式拦截 realpathSync(auth.token) 权限请求',
        channel: { surface: 'agy-cli', clientSessionId: 'term-1' },
        tasks: [{ title: 'CliWriteGuard', instructions: 'WRITE_AUTH_CHECK', mode: 'write', role: 'worker' }],
      })
      await coordinator.runDispatchTick()
      const deadline4 = Date.now() + 5_000
      while (Date.now() < deadline4 && coordinator.domain.get('T-04')?.status !== 'completed') {
        await new Promise(r => setTimeout(r, 40))
      }
      assert.equal(coordinator.domain.get('T-04')?.status, 'completed')
      const writeTrace = JSON.parse(readFileSync(writeTraceFile, 'utf8')) as {
        authPerm: { outcome?: { optionId?: string } }
        normalWritePerm: { outcome?: { optionId?: string } }
        capitalPathWritePerm: { outcome?: { optionId?: string } }
      }
      assert.equal(
        writeTrace.authPerm.outcome?.optionId,
        'reject_once',
        'write 模式下经 realpathSync(auth.token) 请求权限必须被硬拒绝',
      )
      assert.equal(
        writeTrace.normalWritePerm.outcome?.optionId,
        'allow_once',
        'write 模式下目标工作区内合法写请求应放行',
      )
      assert.equal(
        writeTrace.capitalPathWritePerm.outcome?.optionId,
        'allow_once',
        'write 模式下 rawInput.Path 且 kind 为空的 write_file 写请求应放行',
      )

      const nestedWs = join(dir, 'nested-ws')
      const nestedHome = join(nestedWs, '.sa-home')
      const outsideDir = join(dir, 'outside-target')
      mkdirSync(join(nestedHome, 'backups'), { recursive: true })
      mkdirSync(outsideDir, { recursive: true })
      symlinkSync(outsideDir, join(nestedWs, 'link-out'))
      const nestedPaths = resolvePaths({ homeDir: nestedHome })
      const nestedTok = join(nestedHome, 'worker-tokens', 'nested.token')
      mkdirSync(join(nestedHome, 'worker-tokens'), { recursive: true })
      writeFileSync(nestedTok, 'nested-tok', { mode: 0o600 })
      const nestedTraceFile = join(dir, 'nested-perm-trace.json')
      const nestedMockScript = join(dir, 'nested-mock-acp.mjs')
      writeFileSync(nestedMockScript, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
let seq = 1
const pending = new Map()
const send = o => process.stdout.write(JSON.stringify(o) + '\\n')
const ask = params => new Promise(res => {
  const id = ++seq
  pending.set(id, res)
  send({ jsonrpc: '2.0', id, method: 'session/request_permission', params })
})
const opts = [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }]
let buf = ''
process.stdin.on('data', chunk => {
  buf += chunk.toString('utf8')
  let idx = buf.indexOf('\\n')
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) { idx = buf.indexOf('\\n'); continue }
    const msg = JSON.parse(line)
    if (msg.id && pending.has(msg.id)) {
      const r = pending.get(msg.id)
      pending.delete(msg.id)
      r(msg.result)
    } else if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
    } else if (msg.method === 'session/new') {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'nested-sess' } })
    } else if (msg.method === 'session/prompt') {
      void (async () => {
        const relPolicy = await ask({ toolCall: { name: 'write_file', title: 'write_file', rawInput: { Path: '.sa-home/auto-route-policy.json' } }, options: opts })
        const relBackup = await ask({ toolCall: { name: 'write_file', title: 'write_file', rawInput: { file_path: '.sa-home/backups/x' } }, options: opts })
        const multiEscape = await ask({ toolCall: { name: 'write_file', title: 'write_file', rawInput: { Path: ${JSON.stringify(join(nestedWs, 'safe.txt'))}, TargetFile: '/etc/passwd' } }, options: opts })
        const patchNoBridge = await ask({ toolCall: { name: 'apply_patch', title: 'apply_patch', rawInput: { Path: ${JSON.stringify(join(nestedWs, 'a.ts'))} } }, options: opts })
        const deepSymlink = await ask({ toolCall: { name: 'write_file', title: 'write_file', rawInput: { Path: 'link-out/sub1/sub2/evil.txt' } }, options: opts })
        const safeNested = await ask({ toolCall: { name: 'write_file', title: 'write_file', rawInput: { Path: 'src/ok.ts' } }, options: opts })
        writeFileSync(${JSON.stringify(nestedTraceFile)}, JSON.stringify({ relPolicy, relBackup, multiEscape, patchNoBridge, deepSymlink, safeNested }))
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      })()
    }
    idx = buf.indexOf('\\n')
  }
})
`, { mode: 0o755 })
      const nestedAdapter = new AgyCliAdapter({ paths: nestedPaths, agyBin: nestedMockScript, baseArgs: ['acp'] })
      const nestedHandle = await nestedAdapter.startAssignment({
        ticketId: 'T-NESTED',
        assignmentId: 'asgn-nested',
        generation: 1,
        launchAttemptId: 'l-nested',
        role: 'worker',
        accessMode: 'write',
        repoCommonDir: nestedWs,
        workspaceDir: nestedWs,
        instructions: 'nested perm check',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: nestedTok,
      }, { model: null })
      const nestedDeadline = Date.now() + 5_000
      while (!existsSync(nestedTraceFile) && Date.now() < nestedDeadline) {
        await new Promise(r => setTimeout(r, 20))
      }
      await nestedAdapter.requestStop(nestedHandle, 'done')
      const nestedTrace = JSON.parse(readFileSync(nestedTraceFile, 'utf8')) as Record<string, { outcome?: { optionId?: string } }>
      assert.equal(nestedTrace.relPolicy?.outcome?.optionId, 'reject_once')
      assert.equal(nestedTrace.relBackup?.outcome?.optionId, 'reject_once')
      assert.equal(nestedTrace.multiEscape?.outcome?.optionId, 'reject_once')
      assert.equal(nestedTrace.patchNoBridge?.outcome?.optionId, 'reject_once')
      assert.equal(nestedTrace.deepSymlink?.outcome?.optionId, 'reject_once')
      assert.equal(nestedTrace.safeNested?.outcome?.optionId, 'allow_once')
    } finally {
      for (const pgid of orphanPgidsToClean) {
        try { process.kill(-pgid, 'SIGKILL') } catch {}
      }
      if (prevLsAddress === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS
      else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddress
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf
      await coordinator.stop()
    }
  })
})

test('T05-6. Store 旧库 usage_json 幂等迁移与 AgyCliAdapter usage 上报/未上报真实采集', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'super-agent-agy-tok-'))
  try {
    const legacyDbPath = join(dir, 'legacy.sqlite')
    const rawDb = new DatabaseSync(legacyDbPath)
    rawDb.exec(`
      CREATE TABLE sa_worker_handle (
        assignment_id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        adapter TEXT NOT NULL,
        host_session_id TEXT NOT NULL,
        host_turn_id TEXT,
        pgid INTEGER,
        launch_attempt_id TEXT NOT NULL,
        requirements_version INTEGER NOT NULL,
        access_mode TEXT NOT NULL,
        workspace_dir TEXT NOT NULL,
        dependency_reports_json TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        UNIQUE (ticket_id, generation)
      );
    `)
    rawDb.close()

    const migrated = new Store(legacyDbPath)
    const cols = migrated.db.prepare('PRAGMA table_info(sa_worker_handle)').all() as Array<{ name?: string }>
    assert.ok(cols.some(col => col.name === 'usage_json'), 'Store 启动必须幂等补齐 usage_json 列')
    migrated.db.close()

    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)
    const acpBin = join(dir, 'fake-agy-usage.mjs')
    writeFileSync(acpBin, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-sess-u1' } }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { usage: { inputTokens: 210, cachedInputTokens: 50, outputTokens: 90, totalTokens: 300, costUsd: 0.0042 } },
    }) + '\\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
  }
})
`, { mode: 0o755 })

    const observed: Array<{ assignmentId: string; generation: number; totalTokens: number; costUsd?: number | null }> = []
    const adapter = new AgyCliAdapter({
      paths,
      agyBin: acpBin,
      baseArgs: ['acp'],
      onTokenUsage: (assignmentId, generation, usage) => {
        observed.push({ assignmentId, generation, totalTokens: usage.totalTokens, costUsd: usage.costUsd })
      },
    })
    const tokenFile = join(paths.workerTokenDir, 'tok-agy-usage.token')
    writeFileSync(tokenFile, 'tok-agy-1', { mode: 0o600 })
    const handle = await adapter.startAssignment({
      ticketId: 'T-01',
      assignmentId: 'A-U1',
      generation: 1,
      launchAttemptId: 'L-1',
      role: 'worker',
      accessMode: 'live_read',
      repoCommonDir: NO_WORKSPACE_SCOPE,
      workspaceDir: NO_WORKSPACE_SCOPE,
      instructions: 'report usage',
      workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
      workerTokenPath: tokenFile,
    }, { model: null })

    const deadline = Date.now() + 3000
    while (Date.now() < deadline && observed.length === 0) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(observed.length, 1)
    assert.equal(observed[0]?.totalTokens, 300)
    assert.equal(observed[0]?.costUsd, 0.0042)
    await adapter.requestStop(handle, 'done')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T05-7. AgyAppAdapter 与 AgyCliAdapter 本地 transcript.jsonl 只读 Token 采集与口径归一', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'super-agent-agy-transcript-'))
  try {
    const appBrainDir = join(dir, 'app-brain')
    const cliBrainDir = join(dir, 'cli-brain')
    const appConvId = 'conv-app-tr-1'
    const cliConvId = 'conv-cli-tr-1'

    mkdirSync(join(appBrainDir, appConvId, '.system_generated', 'logs'), { recursive: true })
    mkdirSync(join(cliBrainDir, cliConvId, '.system_generated', 'logs'), { recursive: true })

    writeFileSync(join(appBrainDir, appConvId, '.system_generated', 'logs', 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'start' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 100, created_at: '2026-12-11T07:00:01Z' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 2000, cache_read_tokens: 500, output_tokens: 300, created_at: '2026-12-11T07:00:02Z' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 1500, cache_read_tokens: 4000, output_tokens: 200, reasoning_tokens: 50, created_at: '2026-12-11T07:00:03Z' }),
    ].join('\n') + '\n')

    writeFileSync(join(cliBrainDir, cliConvId, '.system_generated', 'logs', 'transcript.jsonl'), [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 1200, cache_read_tokens: 800, output_tokens: 150, created_at: '2026-12-11T07:01:01Z' }),
    ].join('\n') + '\n')

    assert.equal(readAgyTranscriptUsage({ brainDir: appBrainDir, conversationId: '../escape', source: 'agy-app' }), null)
    assert.equal(readAgyTranscriptUsage({ brainDir: appBrainDir, conversationId: 'conv-missing', source: 'agy-app' }), null)

    const appReported: Array<{ assignmentId: string; generation: number; usage: TokenUsageSummary }> = []
    const appAdapter = new AgyAppAdapter({
      endpoint: { address: '127.0.0.1:41234', csrfToken: 'tok' },
      transcriptBrainDir: appBrainDir,
      onTokenUsage: (assignmentId, generation, usage) => appReported.push({ assignmentId, generation, usage }),
      fetchImpl: async () => new Response(JSON.stringify({ state: { runState: 'RUN_STATE_IDLE' } }), { status: 200 }),
    })

    const quiescence = await appAdapter.probeQuiescenceOnce({
      adapter: 'agy-app',
      assignmentId: 'asgn-app-tr',
      generation: 1,
      hostSessionId: appConvId,
      hostTurnId: null,
      pgid: null,
    })
    assert.equal(quiescence.quiescent, true)
    assert.equal(appReported.length, 1)
    assert.equal(appReported[0]?.usage.source, 'agy-app')
    assert.equal(appReported[0]?.usage.cachedInputTokens, 4500)
    assert.equal(appReported[0]?.usage.inputTokens, 8000)
    assert.equal(appReported[0]?.usage.outputTokens, 500)
    assert.equal(appReported[0]?.usage.reasoningOutputTokens, 50)
    assert.equal(appReported[0]?.usage.totalTokens, 8500)

    const homeDir = join(dir, 'sa-home')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)
    const acpSilentBin = join(dir, 'fake-agy-silent.mjs')
    writeFileSync(acpSilentBin, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: '${cliConvId}' } }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
  }
})
`, { mode: 0o755 })

    const cliReported: TokenUsageSummary[] = []
    const cliAdapter = new AgyCliAdapter({
      paths,
      agyBin: acpSilentBin,
      baseArgs: ['acp'],
      transcriptBrainDir: cliBrainDir,
      onTokenUsage: (_a, _g, usage) => cliReported.push(usage),
    })
    const tokPath = join(paths.workerTokenDir, 'tok-cli-tr.token')
    writeFileSync(tokPath, 'tok-cli-tr', { mode: 0o600 })
    const cliHandle = await cliAdapter.startAssignment({
      ticketId: 'T-02',
      assignmentId: 'asgn-cli-tr',
      generation: 1,
      launchAttemptId: 'l-cli-tr',
      role: 'worker',
      accessMode: 'live_read',
      repoCommonDir: NO_WORKSPACE_SCOPE,
      workspaceDir: NO_WORKSPACE_SCOPE,
      instructions: 'silent acp fallback',
      workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
      workerTokenPath: tokPath,
    }, { model: null })
    await cliAdapter.requestStop(cliHandle, 'done')
    const cliQ = await cliAdapter.confirmQuiescence(cliHandle)
    assert.equal(cliQ.quiescent, true)
    assert.ok(cliReported.length >= 1, 'ACP 无用量返回时必须回退读取 transcript.jsonl')
    const latestCli = cliReported.at(-1)!
    assert.equal(latestCli.source, 'agy-cli')
    assert.equal(latestCli.cachedInputTokens, 800)
    assert.equal(latestCli.inputTokens, 2000)
    assert.equal(latestCli.outputTokens, 150)
    assert.equal(latestCli.totalTokens, 2150)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T05-8. AgyAppAdapter transcript.jsonl 未完成后台任务静默防护与 mtime 读取', async () => {
  await withTempDir(async dir => {
    const brainDir = join(dir, 'app-brain')
    const convId = 'conv-bg-task-1'
    const logDir = join(brainDir, convId, '.system_generated', 'logs')
    const transcriptPath = join(logDir, 'transcript.jsonl')
    mkdirSync(logDir, { recursive: true })

    writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'run tests' }),
      JSON.stringify({
        step_index: 1,
        type: 'TOOL_RESULT',
        content: 'Tool is running as a background task with task id: bg-cmd-42\nWaiting for completion.',
      }),
    ].join('\n') + '\n')

    const appAdapter = new AgyAppAdapter({
      endpoint: { address: '127.0.0.1:41234', csrfToken: 'tok' },
      transcriptBrainDir: brainDir,
      fetchImpl: async () => new Response(JSON.stringify({ state: { runState: 'RUN_STATE_IDLE' } }), { status: 200 }),
    })
    const handle: WorkerHandle = {
      adapter: 'agy-app',
      assignmentId: 'asgn-bg-1',
      generation: 1,
      hostSessionId: convId,
      hostTurnId: null,
      pgid: null,
    }

    assert.equal(appAdapter.hasPendingBackgroundTask(convId), 'bg-cmd-42')
    assert.equal(appAdapter.hasPendingBackgroundTask('../escape'), null)
    assert.equal(appAdapter.hasPendingBackgroundTask('conv-missing'), null)
    const mtimeMs = appAdapter.getTranscriptMtimeMs(convId)
    assert.ok(typeof mtimeMs === 'number' && mtimeMs > 0)
    assert.equal(appAdapter.getTranscriptMtimeMs('../escape'), null)
    assert.equal(appAdapter.getTranscriptMtimeMs('conv-missing'), null)

    const whilePending = await appAdapter.probeQuiescenceOnce(handle)
    assert.equal(whilePending.quiescent, false)
    assert.equal(whilePending.reason, 'Antigravity 桌面对话正在等待后台任务完成 (bg-cmd-42)')

    writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'run tests' }),
      JSON.stringify({
        step_index: 1,
        type: 'TOOL_RESULT',
        content: 'Tool is running as a background task with task id: bg-cmd-42\nWaiting for completion.',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'SYSTEM',
        content: 'Task id "bg-cmd-42" finished with result: exit code 0',
      }),
    ].join('\n') + '\n')

    assert.equal(appAdapter.hasPendingBackgroundTask(convId), null)
    const afterFinished = await appAdapter.probeQuiescenceOnce(handle)
    assert.equal(afterFinished.quiescent, true)
  })
})

test('T05-9. buildAgyAppWorkerPrompt 包含一键 CLI 汇报模板与强制收尾要求', () => {
  const context: LaunchContext = {
    ticketId: 'T-99',
    requirementsVersion: 8,
    assignmentId: 'asgn-99',
    generation: 1,
    launchAttemptId: 'launch-99',
    role: 'worker',
    accessMode: 'write',
    repoCommonDir: '/tmp/repo',
    workspaceDir: '/tmp/repo',
    instructions: '完成修复',
    workerMcpUrl: 'http://127.0.0.1:43123/mcp/worker',
    workerTokenPath: '/tmp/tokens/T-99.token',
  }
  const prompt = buildAgyAppWorkerPrompt(context)
  assert.match(prompt, /--requirements-version 8/)
  assert.match(buildAgyCliWorkerPrompt(context), /requirementsVersion[:=] 8/)
  assert.ok(prompt.includes('super-agent worker-progress --token-file "/tmp/tokens/T-99.token"'))
  assert.ok(prompt.includes('super-agent worker-report --token-file "/tmp/tokens/T-99.token"'))
  assert.ok(prompt.includes('退出前必须执行') && prompt.includes('孤儿'))
})

test('AGY 缺进程组、错误会话或会话不可达时保留待核对状态', async () => {
  await withTempDir(async dir => {
    const cli = new AgyCliAdapter({paths: resolvePaths({homeDir: dir})})
    const handle: WorkerHandle = {adapter:'agy-cli', assignmentId:'unknown', generation:1, hostSessionId:'s', pgid:null}
    for (const pgid of [null, 0, -1, Number.NaN, 2.5]) {
      for (const q of [await cli.probeQuiescenceOnce({...handle,pgid}), await cli.confirmQuiescence({...handle,pgid})]) {
        assert.equal(q.quiescent, false)
        assert.equal(q.unknown, true)
      }
    }
    const app = new AgyAppAdapter({
      endpoint:{address:'127.0.0.1:41234',csrfToken:'fixture'},
      fetchImpl:async () => new Response(JSON.stringify({id:'not-s',state:{runState:'RUN_STATE_IDLE'}})),
    })
    assert.equal((await app.probeQuiescenceOnce({...handle,adapter:'agy-app'})).unknown,true)
    const offline = new AgyAppAdapter({
      endpoint:{address:'127.0.0.1:41234',csrfToken:'fixture'},
      fetchImpl:async () => {throw new Error('disconnected')},
    })
    assert.equal((await offline.confirmQuiescence({...handle,adapter:'agy-app'})).unknown,true)
  })
})

test('W3 agy-app：退出后台执行池后拒绝启动和追加输入', async () => {
  const adapter = new AgyAppAdapter({
    endpoint: { address: '127.0.0.1:9', csrfToken: 'csrf' },
    followMethod: 'SendUserMessage',
  })
  const base: WorkerHandle = {
    adapter: 'agy-app', assignmentId: 'asgn-follow', generation: 2,
    hostSessionId: 'conv-ok', hostTurnId: null, pgid: null,
  }
  const batch = [{
    id: 'in-w3', attemptId: 'att-w3', kind: 'follow' as const, text: '继续', ref: 'event:e2',
    requirementsVersion: 2,
  }]
  const rejected = await adapter.deliverInput(base, batch)
  assert.equal(rejected.accepted, false)
  assert.equal(rejected.unavailable, true)
  assert.match(rejected.reason ?? '', /退出后台执行池/)
})

test('worker-report 在环回端点保留上报版本，拒绝零版本', () => withTempDir(async dir => {
  const received: number[] = []
  const server = createServer(async (req,res) => {
    let body = ''
    for await (const data of req) body += data
    received.push(JSON.parse(body).params.arguments.requirementsVersion)
    res.end(JSON.stringify({result:{structuredContent:{status:'verifying'}}}))
  })
  await new Promise<void>(done => server.listen(0,'127.0.0.1',done))
  try {
    const address=server.address()
    assert.ok(address && typeof address !== 'string')
    const tokenFile=join(dir,'fixture.token')
    writeFileSync(tokenFile,'fixture',{mode:0o600})
    const call=(version:string)=>execFile(process.execPath,[resolve('bin/super-agent.mjs'),'worker-report',
      '--token-file',tokenFile,'--url','http://127.0.0.1:'+address.port+'/mcp/worker','--accepted',
      '--requirements-version',version,'--summary','done'])
    await call('8')
    await assert.rejects(call('0'),/--requirements-version/)
    assert.deepEqual(received,[8])
  } finally {
    server.close()
  }
}))

test('L14 AgyCliAdapter: 前缀环境清理、冷启动 Unknown model ID 重试与 worktree 含 .. 内容放行/越界拦截', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'sa-home')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)
    const wtDir = join(paths.worktreeDir, 'wt-1')
    mkdirSync(join(wtDir, 'src'), { recursive: true })
    const tokFile = join(paths.workerTokenDir, 'tok-l14.token')
    writeFileSync(tokFile, 'tok-l14', { mode: 0o600 })

    const countFile = join(dir, 'worker-spawn-count.txt')
    const envProbeFile = join(dir, 'worker-env-probe.json')
    const permTraceFile = join(dir, 'worker-perm-trace.json')
    const fakeWorkerBin = join(dir, 'fake-agy-l14.mjs')
    writeFileSync(fakeWorkerBin, `#!/usr/bin/env node
import fs from 'node:fs'
const countFile = ${JSON.stringify(countFile)}
const envProbeFile = ${JSON.stringify(envProbeFile)}
const permTraceFile = ${JSON.stringify(permTraceFile)}
const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) + 1 : 1
fs.writeFileSync(countFile, String(count))
fs.writeFileSync(envProbeFile, JSON.stringify({
  hasAgyAgent: 'ANTIGRAVITY_AGENT' in process.env,
  hasAgyAppData: 'ANTIGRAVITY_APP_DATA_DIR' in process.env,
  hasCodexTrace: 'CODEX_TRACE_ID' in process.env,
  codexHome: process.env.CODEX_HOME ?? null,
  codexApiKey: process.env.CODEX_API_KEY ?? null,
}))
let seq = 1
const pending = new Map()
const send = o => process.stdout.write(JSON.stringify(o) + '\\n')
const ask = params => new Promise(res => {
  const id = ++seq
  pending.set(id, res)
  send({ jsonrpc: '2.0', id, method: 'session/request_permission', params })
})
const opts = [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }]
let buf = ''
process.stdin.on('data', chunk => {
  buf += chunk.toString('utf8')
  let idx = buf.indexOf('\\n')
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) { idx = buf.indexOf('\\n'); continue }
    const msg = JSON.parse(line)
    if (msg.id && pending.has(msg.id)) {
      const r = pending.get(msg.id)
      pending.delete(msg.id)
      r(msg.result)
    } else if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
    } else if (msg.method === 'session/new') {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'wt-sess-' + count, models: { currentModelId: 'fallback' } } })
    } else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
      if (count === 1) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Unknown model ID: gemini-4-hydrogen-low' } })
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: { modelId: msg.params.modelId ?? msg.params.value } })
      }
    } else if (msg.method === 'session/prompt') {
      void (async () => {
        const safeSpread = await ask({
          toolCall: {
            kind: 'edit',
            title: 'write_file',
            name: 'write_file',
            rawInput: {
              Path: ${JSON.stringify(join(wtDir, 'src/util.ts'))},
              Content: 'export const run = (...args) => import("../summarize.mjs")',
            },
          },
          options: opts,
        })
        const writeBodySensitive = await ask({
          toolCall: {
            kind: 'edit',
            title: 'write_file',
            name: 'write_file',
            rawInput: {
              Path: ${JSON.stringify(join(wtDir, 'src/bad.ts'))},
              Content: 'const p = ' + ${JSON.stringify(join(paths.homeDir, 'auto-route-policy.json'))},
            },
          },
          options: opts,
        })
        const escapeAuth = await ask({
          toolCall: {
            kind: 'edit',
            title: 'write_file',
            name: 'write_file',
            rawInput: { Path: ${JSON.stringify(join(wtDir, '../../auth.token'))} },
          },
          options: opts,
        })
        const escapeSibling = await ask({
          toolCall: {
            kind: 'edit',
            title: 'write_file',
            name: 'write_file',
            rawInput: { Path: ${JSON.stringify(join(wtDir, '../../outside.txt'))} },
          },
          options: opts,
        })
        const siblingWt10 = await ask({
          toolCall: {
            kind: 'edit',
            title: 'write_file',
            name: 'write_file',
            rawInput: { Path: ${JSON.stringify(join(paths.worktreeDir, 'wt-10', 'evil.ts'))} },
          },
          options: opts,
        })
        const cmdQuoteBypass = await ask({
          toolCall: {
            kind: 'execute',
            title: 'run_command',
            name: 'run_command',
            rawInput: { CommandLine: "cat '" + ${JSON.stringify(wtDir)} + "'/../../auto-route-policy.json" },
          },
          options: opts,
        })
        const cmdCwdRelative = await ask({
          toolCall: {
            kind: 'execute',
            title: 'run_command',
            name: 'run_command',
            rawInput: { cwd: ${JSON.stringify(wtDir)}, CommandLine: 'cat ../../auto-route-policy.json' },
          },
          options: opts,
        })
        const cmdPercentEncode = await ask({
          toolCall: {
            kind: 'execute',
            title: 'run_command',
            name: 'run_command',
            rawInput: { CommandLine: 'cat ' + ${JSON.stringify(wtDir)} + '/%2e%2e/%2e%2e/other.txt' },
          },
          options: opts,
        })
        const diffEscapeContent = await ask({
          toolCall: {
            kind: 'edit',
            name: 'write_file',
            content: [{ type: 'diff', path: ${JSON.stringify(join(wtDir, '../../outside.txt'))}, newText: 'x' }],
            rawInput: { Path: ${JSON.stringify(join(wtDir, 'src/a.ts'))}, Content: 'ok' },
          },
          options: opts,
        })
        fs.writeFileSync(permTraceFile, JSON.stringify({
          safeSpread,
          writeBodySensitive,
          escapeAuth,
          escapeSibling,
          siblingWt10,
          cmdQuoteBypass,
          cmdCwdRelative,
          cmdPercentEncode,
          diffEscapeContent,
        }))
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      })()
    }
    idx = buf.indexOf('\\n')
  }
})
`, { mode: 0o755 })

    const prevVars = {
      ANTIGRAVITY_AGENT: process.env.ANTIGRAVITY_AGENT,
      ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
      CODEX_TRACE_ID: process.env.CODEX_TRACE_ID,
      CODEX_HOME: process.env.CODEX_HOME,
      CODEX_API_KEY: process.env.CODEX_API_KEY,
    }
    process.env.ANTIGRAVITY_AGENT = '1'
    process.env.ANTIGRAVITY_APP_DATA_DIR = '/tmp/agy-app'
    process.env.CODEX_TRACE_ID = 'trace-abc'
    process.env.CODEX_HOME = '/tmp/keep-home'
    process.env.CODEX_API_KEY = 'keep-key'

    const adapter = new AgyCliAdapter({ paths, agyBin: fakeWorkerBin, baseArgs: ['acp'] })
    try {
      const handle = await adapter.startAssignment({
        ticketId: 'T-L14',
        assignmentId: 'asgn-l14',
        generation: 1,
        launchAttemptId: 'l-l14',
        role: 'worker',
        accessMode: 'write',
        repoCommonDir: wtDir,
        workspaceDir: wtDir,
        instructions: 'l14 check',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: tokFile,
      }, { model: 'gemini-4-hydrogen-low' })

      const deadline = Date.now() + 5_000
      while (!existsSync(permTraceFile) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20))
      }
      await adapter.requestStop(handle, 'done')

      assert.equal(Number(readFileSync(countFile, 'utf8')), 2)
      assert.equal(handle.modelConfirmed, true)
      assert.equal(handle.confirmedModel, 'gemini-4-hydrogen-low')

      const envProbe = JSON.parse(readFileSync(envProbeFile, 'utf8')) as {
        hasAgyAgent: boolean
        hasAgyAppData: boolean
        hasCodexTrace: boolean
        codexHome: string | null
        codexApiKey: string | null
      }
      assert.equal(envProbe.hasAgyAgent, false)
      assert.equal(envProbe.hasAgyAppData, false)
      assert.equal(envProbe.hasCodexTrace, false)
      assert.equal(envProbe.codexHome, '/tmp/keep-home')
      assert.equal(envProbe.codexApiKey, 'keep-key')

      const permTrace = JSON.parse(readFileSync(permTraceFile, 'utf8')) as Record<string, { outcome?: { optionId?: string } }>
      assert.equal(permTrace.safeSpread?.outcome?.optionId, 'allow_once')
      assert.equal(permTrace.writeBodySensitive?.outcome?.optionId, 'reject_once')
      assert.equal(permTrace.escapeAuth?.outcome?.optionId, 'reject_once')
      assert.equal(permTrace.escapeSibling?.outcome?.optionId, 'reject_once')
      assert.equal(permTrace.siblingWt10?.outcome?.optionId, 'reject_once')
      assert.equal(permTrace.cmdQuoteBypass?.outcome?.optionId, 'reject_once')
      assert.equal(permTrace.cmdCwdRelative?.outcome?.optionId, 'reject_once')
      assert.equal(permTrace.cmdPercentEncode?.outcome?.optionId, 'reject_once')
      assert.equal(permTrace.diffEscapeContent?.outcome?.optionId, 'reject_once')

      const resumeEnvProbe = join(dir, 'resume-env-probe.json')
      const fakeResumeBin = join(dir, 'fake-agy-resume.mjs')
      writeFileSync(fakeResumeBin, `#!/usr/bin/env node
import fs from 'node:fs'
fs.writeFileSync(${JSON.stringify(resumeEnvProbe)}, JSON.stringify({
  hasAgyAgent: 'ANTIGRAVITY_AGENT' in process.env,
  hasAgyAppData: 'ANTIGRAVITY_APP_DATA_DIR' in process.env,
  hasCodexTrace: 'CODEX_TRACE_ID' in process.env,
  codexHome: process.env.CODEX_HOME ?? null,
  codexApiKey: process.env.CODEX_API_KEY ?? null,
}))
let buf = ''
process.stdin.on('data', chunk => {
  buf += chunk.toString('utf8')
  let idx = buf.indexOf('\\n')
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) { idx = buf.indexOf('\\n'); continue }
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
    } else if (msg.method === 'session/resume') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
    }
    idx = buf.indexOf('\\n')
  }
})
`, { mode: 0o755 })
      const resumeAdapter = new AgyCliAdapter({ paths, agyBin: fakeResumeBin, baseArgs: ['acp'] })
      try {
        const res = await resumeAdapter.resumeSession({
          adapter: 'agy-cli',
          assignmentId: 'asgn-res-env',
          generation: 1,
          hostSessionId: 'sess-res-env',
          pgid: null,
        })
        assert.equal(res.resumed, true)
        const rProbe = JSON.parse(readFileSync(resumeEnvProbe, 'utf8')) as {
          hasAgyAgent: boolean
          hasAgyAppData: boolean
          hasCodexTrace: boolean
          codexHome: string | null
          codexApiKey: string | null
        }
        assert.equal(rProbe.hasAgyAgent, false)
        assert.equal(rProbe.hasAgyAppData, false)
        assert.equal(rProbe.hasCodexTrace, false)
        assert.equal(rProbe.codexHome, '/tmp/keep-home')
        assert.equal(rProbe.codexApiKey, 'keep-key')
      } finally {
        resumeAdapter.close()
      }

      const rateLimitCountFile = join(dir, 'rl-count.txt')
      const fakeRateLimitBin = join(dir, 'fake-agy-429.mjs')
      writeFileSync(fakeRateLimitBin, `#!/usr/bin/env node
import fs from 'node:fs'
const f = ${JSON.stringify(rateLimitCountFile)}
const c = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1
fs.writeFileSync(f, String(c))
let buf = ''
process.stdin.on('data', chunk => {
  buf += chunk.toString('utf8')
  let idx = buf.indexOf('\\n')
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) { idx = buf.indexOf('\\n'); continue }
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
    } else if (msg.method === 'session/new') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'rl-sess' } }) + '\\n')
    } else if (msg.method === 'session/set_model') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: 429, message: 'RESOURCE_EXHAUSTED' } }) + '\\n')
    }
    idx = buf.indexOf('\\n')
  }
})
`, { mode: 0o755 })
      const rlAdapter = new AgyCliAdapter({ paths, agyBin: fakeRateLimitBin, baseArgs: ['acp'] })
      try {
        await assert.rejects(() => rlAdapter.startAssignment({
          ticketId: 'T-429',
          assignmentId: 'asgn-429',
          generation: 1,
          launchAttemptId: 'l-429',
          role: 'worker',
          accessMode: 'live_read',
          repoCommonDir: NO_WORKSPACE_SCOPE,
          workspaceDir: NO_WORKSPACE_SCOPE,
          instructions: 'rl check',
          workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
          workerTokenPath: tokFile,
        }, { model: 'gemini-4-hydrogen-low' }), /RESOURCE_EXHAUSTED/)
        assert.equal(Number(readFileSync(rateLimitCountFile, 'utf8')), 1)
      } finally {
        rlAdapter.close()
      }
    } finally {
      adapter.close()
      for (const [k, v] of Object.entries(prevVars)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})
