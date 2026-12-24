import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { OutboxRelay } from '../src/outbox-relay.ts'
import { ensurePaths, resolvePaths } from '../src/paths.ts'
import { buildResidentRouterPrompt } from '../src/resident-router.ts'
import { Store } from '../src/store.ts'
import { buildSemanticDiagnosisPrompt } from '../src/watchdog-semantic.ts'
import { isScopedLocalWorktreeCommandAllowed, isScopedReadOnlyWorkspaceCommandAllowed } from '../src/workspace-guard.ts'
import { WorkspaceManager, createWorkspaceLandingGate } from '../src/workspace-manager.ts'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-dogfood-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function initGitRepo(repoDir: string, gitignore?: string): string {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8')
  if (gitignore) {
    writeFileSync(join(repoDir, '.gitignore'), gitignore, 'utf8')
    git('add', '.gitignore')
  }
  git('add', 'README.md')
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', 'init')
  return realpathSync(repoDir)
}

test('P0-1: Git 仓库 write 工单强制隔离工作树并软链已忽略 node_modules，含显式 false 亦隔离', async () => {
  await withTempDir(async dir => {
    const repoDir = initGitRepo(join(dir, 'repo'), 'node_modules/\n')
    mkdirSync(join(repoDir, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(repoDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')
    const paths = resolvePaths({ homeDir: join(dir, 'sa') })
    ensurePaths(paths)
    const manager = new WorkspaceManager({ paths })
    assert.equal(manager.shouldIsolateWorktree({ workspaceDir: repoDir, accessMode: 'write' }), true)
    assert.equal(manager.shouldIsolateWorktree({ workspaceDir: repoDir, accessMode: 'write', isolateWorktree: false }), true)
    const wt = manager.allocateWorktree(repoDir, { ticketId: 'T-10', generation: 1 })
    assert.equal(lstatSync(join(wt.worktreePath, 'node_modules')).isSymbolicLink(), true)
    assert.equal(realpathSync(join(wt.worktreePath, 'node_modules')), realpathSync(join(repoDir, 'node_modules')))
    assert.equal(manager.inspectWorktreeStatus(wt.worktreePath).dirty, false)
    const cleanMain = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.equal(cleanMain, '')

    const wtCancel = manager.allocateWorktree(repoDir, { ticketId: 'T-11', generation: 1 })
    assert.equal(manager.reclaimCancelledWorktree({ tree: wtCancel, ticketId: 'T-11', repoCommonDir: wtCancel.repoCommonDir, expectedGeneration: 1 }).removed, true)
    assert.equal(existsSync(wtCancel.worktreePath), false)

    writeFileSync(join(wt.worktreePath, 'extra.txt'), 'untracked\n', 'utf8')
    assert.equal(manager.inspectWorktreeStatus(wt.worktreePath).dirty, true)
    unlinkSync(join(wt.worktreePath, 'extra.txt'))

    const wtExt = manager.allocateWorktree(repoDir, { ticketId: 'T-12', generation: 1 })
    const extDir = join(dir, 'outside-nm')
    mkdirSync(extDir, { recursive: true })
    unlinkSync(join(wtExt.worktreePath, 'node_modules'))
    symlinkSync(extDir, join(wtExt.worktreePath, 'node_modules'), 'dir')
    assert.equal(manager.inspectWorktreeStatus(wtExt.worktreePath).dirty, true)

    const wtStaged = manager.allocateWorktree(repoDir, { ticketId: 'T-13', generation: 1 })
    execFileSync('git', ['-C', wtStaged.worktreePath, 'add', '-f', 'node_modules'], { stdio: 'pipe' })
    assert.equal(manager.inspectWorktreeStatus(wtStaged.worktreePath).dirty, true)

    writeFileSync(join(wt.worktreePath, 'feature.txt'), 'ok\n', 'utf8')
    execFileSync('git', ['-C', wt.worktreePath, 'add', 'feature.txt'], { stdio: 'pipe' })
    execFileSync('git', ['-C', wt.worktreePath, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', 'feat'], { stdio: 'pipe' })
    const gate = createWorkspaceLandingGate({ workspaceManager: manager, originalWorkspaceDir: repoDir })
    const gateRes = await gate({
      ticketId: 'T-10',
      assignmentId: 'asg-10',
      generation: 1,
      accessMode: 'write',
      gitDeliveryMode: 'local_only',
      repoCommonDir: wt.repoCommonDir,
      workspaceDir: wt.worktreePath,
      baseCommit: wt.baseCommit,
      summary: 'ok',
      evidence: [],
    })
    assert.equal(gateRes.passed, true, gateRes.summary ?? '')
    assert.equal(manager.tryFastForwardLocalOnly(repoDir, wt).merged, true)
    assert.equal(manager.cleanupWorktree(wt.worktreePath, { outcome: 'completed', deleteBranch: true }).removed, true)
    assert.equal(existsSync(wt.worktreePath), false)
  })
})

test('P1-1: T-38 真实命令全放行且危险反例必拒', async () => {
  await withTempDir(async dir => {
    const repoDir = initGitRepo(join(dir, 'repo'))
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('git show --stat 297ca3d 920d8e9 abbc4d4', repoDir), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('git show 920d8e9 -- src/outbox-relay.ts bin/auto-route-hook.mjs src/panel.ts', repoDir), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('which tsc tsx node npm', repoDir), true)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('git ls-files src', repoDir), true)
    assert.equal(isScopedLocalWorktreeCommandAllowed('node --experimental-transform-types --test verification/outbox-delivery.test.ts', repoDir, 'write', 'local_only'), true)

    assert.equal(isScopedLocalWorktreeCommandAllowed('node --experimental-transform-types -e "process.exit(0)"', repoDir, 'write', 'local_only'), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('git show --output=/tmp/leak HEAD', repoDir), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('which $(whoami)', repoDir), false)
    assert.equal(isScopedReadOnlyWorkspaceCommandAllowed('git show HEAD -- ../../etc/passwd', repoDir), false)
  })
})

test('P1-2: Router Prompt 包含三层架构真源与参数速查，residentRouter 的 sa_status 控制在 4KB 内', async () => {
  await withTempDir(async dir => {
    const repoDir = initGitRepo(join(dir, 'repo'))
    const prompt = buildResidentRouterPrompt({
      envelope: { kind: 'window', surface: 'agy-app', clientSessionId: 'win-1', workspace: repoDir, workspaces: [repoDir] },
      items: [{ triggerId: 'trg-1', text: '前台模型有什么用' }],
      snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
      routerHost: 'agy-cli',
    })
    assert.ok(prompt.includes('三层架构真源'))
    assert.ok(prompt.includes('核心工具参数速查'))
    assert.ok(prompt.includes('isolateWorktree: false'))
    const l2Prompt = buildSemanticDiagnosisPrompt({
      ticketId: 'T-37',
      title: '核查编号方案',
      instructions: 'test',
      requirementsVersion: 1,
      status: 'running',
      ageMs: 300_000,
      suspectKind: 'transcript_spin',
      suspectReason: 'test',
      recentProgress: [],
      recentTranscriptSteps: [],
      repeatedToolErrors: [],
      gitDiffStat: '',
      tokenTotal: 1000,
    })
    assert.ok(l2Prompt.includes('禁止输出内部工单编号'))

    const paths = resolvePaths({ homeDir: join(dir, 'sa') })
    ensurePaths(paths)
    let capturedStatusJson: { error?: unknown; result?: { content: Array<{ text: string }>; structuredContent: { tickets: unknown[]; activeTickets: unknown[]; recentTerminal: unknown[] } } } | null = null
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async input => {
        const initRes = await fetch(input.mcpUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-super-agent-resident-router-token': input.routerToken,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }),
        })
        const sid = initRes.headers.get('mcp-session-id')!
        const res = await fetch(input.mcpUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'mcp-session-id': sid,
            'x-super-agent-resident-router-token': input.routerToken,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sa_status', arguments: { all: true } } }),
        })
        capturedStatusJson = await res.json() as typeof capturedStatusJson
        return 'ok'
      },
    })
    await coord.start()
    try {
      for (let i = 0; i < 25; i++) {
        coord.domain.submit({
          opId: `seed-${i}`,
          workspace: repoDir,
          message: `历史任务 ${i}`,
          channel: { surface: 'agy-app', clientSessionId: 'win-1' },
          tasks: [{ title: `历史任务 ${i}`, instructions: 'x'.repeat(200), mode: 'live_read', role: 'worker' }],
        })
        const row = coord.domain.store.getTicketIndex(`T-${String(i + 1).padStart(2, '0')}`)!
        coord.domain.store.updateTicketIndex({ ...row, status: 'completed', updatedAt: new Date().toISOString() })
      }
      await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-1',
        workspace: repoDir,
        text: '查进度',
        triggerId: 'trg-status-size',
      })
      const json = capturedStatusJson!
      assert.ok(json?.result, `sa_status 失败: ${JSON.stringify(json)}`)
      const text = json.result.content[0]!.text
      assert.ok(Buffer.byteLength(text, 'utf8') < 4096, `sa_status 体积过大: ${Buffer.byteLength(text, 'utf8')}`)
      assert.equal((json.result.structuredContent as { terminalShown?: number }).terminalShown, 5)
      assert.equal(json.result.structuredContent.tickets.length, 5)
    } finally {
      await coord.stop()
    }
  })
})

test('P1-3/P2-1: OutboxRelay AGY App 防抖合并并发推送，且 question 不误拼批准/拒绝提示', async () => {
  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'sa') })
    ensurePaths(paths)
    const store = new Store(paths.dbPath)
    let pushes = 0
    let claimedMarkdown = ''
    const relay = new OutboxRelay({
      store,
      coalesceMs: 120,
      agyAppPushCoalesceMs: 80,
      listSessions: () => [],
      notificationsEnabled: false,
      agyAppPushTransport: {
        probeConversationIdle: async () => ({ ok: true, idle: true }),
        sendSyncTrigger: async () => {
          pushes += 1
          return true
        },
      },
    })
    try {
      relay.recordAgyAppEndpoint('agy-app', 'win-q', { address: '127.0.0.1:9999', csrfToken: 'tok' })
      for (const id of ['q1', 'q2', 'q3']) {
        store.enqueueOutbox({
          id,
          channel: { source: 'local:agy-app', thread: 'win-q', address: { surface: 'agy-app', clientSessionId: 'win-q', workspace: dir } },
          kind: 'reply',
          text: id === 'q1' ? '[T-37 | kind=question | gen=1 | ws=/tmp] 请选择方案\n\n### 1. 方案 A' : `通知 ${id}`,
        }, true)
        relay.scheduleAgyAppIdlePushes()
      }
      await new Promise(r => setTimeout(r, 180))
      assert.equal(pushes, 1)
      const claims = (relay as unknown as { pendingPushClaims: Map<string, { markdown: string }> }).pendingPushClaims
      claimedMarkdown = [...claims.values()][0]!.markdown
      assert.ok(!claimedMarkdown.includes('批准'))
      assert.ok(!claimedMarkdown.includes('拒绝'))
      assert.ok(claimedMarkdown.includes('直接回复你的选择或意见'))
      assert.ok(claimedMarkdown.includes('\n\n### 1. 方案 A'))
      assert.ok(!claimedMarkdown.includes('- **'))
      assert.ok(claimedMarkdown.includes('---'))
    } finally {
      relay.stop()
      store.db.close()
    }
  })
})

test('P0-3: AgyCliAdapter 运行中收到 follow 主动发送 session/cancel 并在取消后切回 idle', async () => {
  await withTempDir(async dir => {
    const repoDir = initGitRepo(join(dir, 'repo'))
    const paths = resolvePaths({ homeDir: join(dir, 'sa') })
    ensurePaths(paths)
    const fakeBin = join(dir, 'fake-agy.mjs')
    const events: string[] = []
    writeFileSync(fakeBin, [
      '#!/usr/bin/env node',
      'import readline from "node:readline"',
      'import { appendFileSync } from "node:fs"',
      'const rl = readline.createInterface({ input: process.stdin })',
      'let promptId = null',
      'const logPath = process.env.FAKE_LOG',
      'rl.on("line", line => {',
      '  const msg = JSON.parse(line)',
      '  if (logPath) appendFileSync(logPath, msg.method + "\\n")',
      '  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n")',
      '  else if (msg.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-cancel-1" } }) + "\\n")',
      '  else if (msg.method === "session/prompt") { promptId = msg.id }',
      '  else if (msg.method === "session/cancel" && promptId !== null) {',
      '    const id = promptId; promptId = null',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }) + "\\n")',
      '  }',
      '})',
      'rl.on("close", () => process.exit(0))',
    ].join('\n'), 'utf8')
    chmodSync(fakeBin, 0o755)
    const logPath = join(dir, 'rpc.log')
    process.env.FAKE_LOG = logPath
    const adapter = new AgyCliAdapter({
      paths,
      agyBin: fakeBin,
      baseArgs: [],
      onAsyncEvent: ev => events.push(ev.kind),
    })
    const tokPath = join(dir, 'tok')
    writeFileSync(tokPath, 'dummy-worker-token\n', 'utf8')
    try {
      const handle = await adapter.startAssignment({
        ticketId: 'T-01',
        assignmentId: 'asgn-cancel-1',
        generation: 1,
        launchAttemptId: 'launch-cancel-1',
        requirementsVersion: 1,
        accessMode: 'live_read',
        role: 'worker',
        repoCommonDir: repoDir,
        workspaceDir: repoDir,
        instructions: 'initial',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: tokPath,
      }, { model: '' })
      const ack = await adapter.deliverInput(handle, [{ id: 'inp-1', ref: 'input:inp-1', attemptId: 'att-1', kind: 'follow', text: 'new requirement' }])
      assert.equal(ack.accepted, false)
      assert.equal(ack.unavailable, false)
      assert.ok(ack.reason?.includes('中断旧执行轮'))
      const deadline = Date.now() + 2000
      while (!events.length && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25))
      }
      assert.deepEqual(events, ['idle'])
    } finally {
      delete process.env.FAKE_LOG
      adapter.close()
    }
  })
})

test('P2-2: auto-route Hook 不再把 /plan 透传给前台大模型，/compact 保持透传', async () => {
  await withTempDir(async dir => {
    const repoDir = initGitRepo(join(dir, 'repo'))
    const homeDir = join(dir, 'sa')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async () => 'plan-routed',
    })
    await coord.start()
    try {
      coord.domain.setAutoRoutePolicy({ defaultMode: 'auto-route' })
      writeFileSync(paths.autoRoutePolicyPath, JSON.stringify({ version: 1, defaultMode: 'auto-route', surfaces: {} }), 'utf8')
      const hookBin = resolve(process.cwd(), 'bin/auto-route-hook.mjs')
      const run = (text: string) => new Promise<string>((resolveOut, rejectOut) => {
        const child = spawn(process.execPath, [hookBin, '--host', 'agy', '--event', 'PreInvocation', '--surface', 'agy-app', '--home', homeDir], { stdio: ['pipe', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', chunk => { stdout += chunk })
        child.stderr.on('data', chunk => { stderr += chunk })
        child.on('error', rejectOut)
        child.on('close', code => {
          if (code === 0) resolveOut(stdout)
          else rejectOut(new Error(`hook exit=${code}: ${stderr}`))
        })
        child.stdin.end(JSON.stringify({ conversationId: 'conv-p22', invocationNum: 0, workspaceRoots: [repoDir], lastUserInput: text }))
      })
      assert.equal((await run('/compact')).trim(), '{}')
      assert.ok((await run('/plan 优化架构')).includes('plan-routed'))
    } finally {
      await coord.stop()
    }
  })
})

test('P0-2: 同工单并行原生审批串行排队不秒拒，且 waiting 态进程退出立即转入 needs_reconcile', async () => {
  await withTempDir(async dir => {
    const repoDir = initGitRepo(join(dir, 'repo'))
    const paths = resolvePaths({ homeDir: join(dir, 'sa') })
    ensurePaths(paths)
    let triggerAsyncEvent: ((ev: { kind: 'exit'; ticketId: string; assignmentId: string; generation: number; message: string }) => void) | undefined
    const mem = new InMemoryExecutorAdapter()
    const adapter = {
      ...mem,
      adapter: 'agy-cli' as const,
      setAsyncEventCallback: (cb: (ev: { kind: 'exit'; ticketId: string; assignmentId: string; generation: number; message: string }) => void) => { triggerAsyncEvent = cb },
      startAssignment: async (ctx: Parameters<typeof mem.startAssignment>[0], rm: Parameters<typeof mem.startAssignment>[1]) => {
        const h = await mem.startAssignment(ctx, rm)
        return { ...h, adapter: 'agy-cli' as const }
      },
      deliverInput: mem.deliverInput.bind(mem),
      requestStop: mem.requestStop.bind(mem),
      confirmQuiescence: mem.confirmQuiescence.bind(mem),
    }
    const coord = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { 'agy-cli': adapter },
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    await coord.start()
    try {
      const [tk] = coord.domain.submit({
        opId: 'p02-serial-att',
        workspace: repoDir,
        message: '并行审批与 waiting 退出测试',
        channel: { surface: 'agy-app', clientSessionId: 'win-p02' },
        tasks: [{ title: '并行审批单', instructions: '运行', mode: 'write', role: 'worker', targetPool: 'agy-cli', gitDeliveryMode: 'local_only' }],
      })
      await coord.runDispatchTick()
      const launched = coord.domain.get(tk!.id)!
      const reqBridge = (coord as unknown as {
        requestCodexAttention: (r: {
          ticketId: string
          assignmentId: string
          generation: number
          threadId: string
          turnId: string
          requestId: string
          kind: 'approval'
          prompt: string
        }) => Promise<{ allow: boolean }>
        nativeRequests: Map<string, (d: { allow: boolean }) => void>
      }).requestCodexAttention.bind(coord)
      let req1Resolved: { allow: boolean } | null = null
      let req2Resolved: { allow: boolean } | null = null
      const p1 = reqBridge({
        ticketId: launched.id,
        assignmentId: launched.assignmentId!,
        generation: launched.generation,
        threadId: launched.threadId!,
        turnId: launched.turnId!,
        requestId: 'r1',
        kind: 'approval',
        prompt: '审批 1',
      }).then(res => { req1Resolved = res })
      const p2 = reqBridge({
        ticketId: launched.id,
        assignmentId: launched.assignmentId!,
        generation: launched.generation,
        threadId: launched.threadId!,
        turnId: launched.turnId!,
        requestId: 'r2',
        kind: 'approval',
        prompt: '审批 2',
      }).then(res => { req2Resolved = res })
      await new Promise(r => setTimeout(r, 40))
      assert.equal(req1Resolved, null)
      assert.equal(req2Resolved, null)
      const att1 = coord.domain.store.getPendingAttentionForTicket(launched.id)!
      assert.equal(att1.prompt.includes('审批 1'), true)
      const initRes = await fetch(`http://127.0.0.1:${coord.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = initRes.headers.get('mcp-session-id')!
      const resolveRes = await fetch(`http://127.0.0.1:${coord.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}`, 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sa_resolve_attention', arguments: { attentionId: att1.id, allow: true } } }),
      })
      assert.equal(resolveRes.status, 200)
      await p1
      assert.deepEqual(req1Resolved, { allow: true })
      const deadline = Date.now() + 500
      while (!coord.domain.store.getPendingAttentionForTicket(launched.id) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 15))
      }
      const att2 = coord.domain.store.getPendingAttentionForTicket(launched.id)!
      assert.ok(att2)
      assert.equal(att2.prompt.includes('审批 2'), true)
      assert.equal(coord.domain.get(launched.id)?.status, 'waiting')
      assert.ok(triggerAsyncEvent)
      const fireExit = triggerAsyncEvent as (ev: { kind: 'exit'; ticketId: string; assignmentId: string; generation: number; message: string }) => void
      fireExit({
        kind: 'exit',
        ticketId: launched.id,
        assignmentId: launched.assignmentId!,
        generation: launched.generation,
        message: 'child exited while waiting',
      })
      await p2
      const deadDeadline = Date.now() + 500
      while (coord.domain.get(launched.id)?.status === 'waiting' && Date.now() < deadDeadline) {
        await new Promise(r => setTimeout(r, 15))
      }
      const afterExit = coord.domain.get(launched.id)!
      assert.equal(afterExit.status, 'needs_reconcile')
      assert.equal((coord as unknown as { nativeRequests: Map<string, unknown> }).nativeRequests.size, 0)
    } finally {
      await coord.stop()
    }
  })
})
