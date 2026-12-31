/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type AdapterKind,
  type DeliveryAck,
  type ExecutorCapabilities,
  type HostWorkerAdapter,
  type LaunchContext,
  type PoolKey,
  type QuiescenceState,
  type RoleModel,
  type WorkerHandle,
  type WorkerInput,
} from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { resolvePaths } from '../src/paths.ts'
import { applyTurnEnvelopeToToolArgs, type ResidentRouterHandlerInput } from '../src/resident-router.ts'

function withTempRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-nested-repo-')))
  return run(root).finally(() => rmSync(root, { recursive: true, force: true }))
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  }).trim()
}

function initGitRepo(dir: string, files: Readonly<Record<string, string>>, message: string): void {
  mkdirSync(dir, { recursive: true })
  runGit(dir, 'init', '-b', 'main')
  runGit(dir, 'config', 'user.name', 'Test User')
  runGit(dir, 'config', 'user.email', 'test@example.invalid')
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  runGit(dir, 'add', ...Object.keys(files))
  runGit(dir, 'commit', '-m', message)
}

class RealEntryTestAdapter implements HostWorkerAdapter {
  readonly adapter: AdapterKind = 'agy-cli'
  readonly capabilities: ExecutorCapabilities = {
    canSteerInFlight: false,
    canDeliverWhenIdle: true,
    canStopHard: true,
    canResume: false,
    canCollectMissedResult: false,
    supportsAttentionBridge: false,
    isolation: 'process_group',
  }
  readonly launched: Array<{ ctx: LaunchContext; handle: WorkerHandle }> = []
  readonly delivered: Array<{ handle: WorkerHandle; batch: readonly WorkerInput[] }> = []
  readonly stopped: Array<{ handle: WorkerHandle; reason: string }> = []
  private readonly states = new Map<string, { quiescent: boolean }>()
  private onStart?: (ctx: LaunchContext, handle: WorkerHandle) => void
  private seq = 0

  setOnStart(fn: (ctx: LaunchContext, handle: WorkerHandle) => void): void {
    this.onStart = fn
  }

  async startAssignment(ctx: LaunchContext, _roleModel: RoleModel): Promise<WorkerHandle> {
    const seq = ++this.seq
    const handle: WorkerHandle = {
      adapter: this.adapter,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
      hostSessionId: `nested-worker-${ctx.ticketId}-g${ctx.generation}-${seq}`,
      hostTurnId: `turn-${seq}`,
      pgid: 41000 + seq,
    }
    this.launched.push({ ctx, handle })
    this.states.set(ctx.assignmentId, { quiescent: false })
    this.onStart?.(ctx, handle)
    return handle
  }

  async deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
    this.delivered.push({ handle, batch })
    return { attemptId: batch[0]?.attemptId ?? 'noop', accepted: true, hostTurnId: `turn-${++this.seq}` }
  }

  async requestStop(handle: WorkerHandle, reason: string): Promise<void> {
    this.stopped.push({ handle, reason })
    const st = this.states.get(handle.assignmentId)
    if (st) st.quiescent = true
  }

  async probeQuiescenceOnce(handle: WorkerHandle): Promise<QuiescenceState> {
    return this.confirmQuiescence(handle)
  }

  async confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState> {
    const st = this.states.get(handle.assignmentId)
    return !st || st.quiescent
      ? { quiescent: true }
      : { quiescent: false, reason: 'worker still running', remainingPids: [handle.pgid ?? 41001] }
  }

  markExited(assignmentId: string): void {
    const st = this.states.get(assignmentId)
    if (st) st.quiescent = true
  }
}

async function mcpInit(port: number, token: string, surface: PoolKey, clientSessionId: string, workspace: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-super-agent-surface': surface,
      'x-super-agent-client-session': clientSessionId,
      'x-super-agent-workspace': workspace,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(res.status, 200)
  const sid = res.headers.get('mcp-session-id')
  assert.ok(sid)
  return sid
}

async function mcpCall(
  port: number,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; error?: string; structuredContent?: Record<string, unknown>; raw: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1e6),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const json = await res.json() as {
    error?: { message?: string }
    result?: { isError?: boolean; structuredContent?: Record<string, unknown> }
  }
  if (json.error || json.result?.isError === true) {
    return { ok: false, error: json.error?.message ?? JSON.stringify(json.result), raw: json as Record<string, unknown> }
  }
  return { ok: true, structuredContent: json.result?.structuredContent, raw: json as Record<string, unknown> }
}

async function workerCall(
  ctx: LaunchContext,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  assert.ok(ctx.workerMcpUrl && ctx.workerTokenPath, 'Worker 启动上下文必须提供 MCP 地址与凭证路径')
  const token = readFileSync(ctx.workerTokenPath, 'utf8').trim()
  const res = await fetch(ctx.workerMcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1e6),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  return await res.json() as Record<string, unknown>
}

async function postRouter(
  port: number,
  token: string,
  path: '/router/turn' | '/router/heartbeat',
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
  assert.equal(res.status, 200, `${path} returned ${res.status}`)
  return await res.json() as Record<string, unknown>
}

async function waitFor(check: () => boolean, timeoutMs = 6000, label = '等待超时'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error(label)
}

test('嵌套独立 Git 仓库派单在子仓 worktree 执行并自动合入，回执投递回父窗口', async () => {
  await withTempRoot(async root => {
    const parentRepo = join(root, 'parent-repo')
    initGitRepo(parentRepo, {
      '.gitignore': '.gemini/tmp/\n',
      'README.md': 'parent\n',
    }, 'init parent')
    const nestedRepo = join(parentRepo, '.gemini', 'tmp', 'demo-repo')
    initGitRepo(nestedRepo, {
      'orders.csv': 'color,qty\nred,2\nblue,1\n',
    }, 'init nested')
    const nestedGitCommon = realpathSync(join(nestedRepo, '.git'))

    const adapter = new RealEntryTestAdapter()
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(root, 'sa-home') }),
      port: 0,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      adapters: { 'agy-cli': adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async (input: ResidentRouterHandlerInput) => {
        const text = input.items.map(i => i.text).join('\n')
        const targetWs = text.includes('relative-read') ? '.gemini/tmp/demo-repo' : nestedRepo
        const isWrite = text.includes('summarize.mjs')
        const res = await input.callTool('sa_submit', {
          message: text,
          workspace: targetWs,
          tasks: [{
            title: isWrite ? '编写 summarize.mjs' : '统计 orders.csv',
            instructions: text,
            mode: isWrite ? 'write' : 'live_read',
            ...(isWrite ? { gitDeliveryMode: 'local_only' } : {}),
          }],
        }) as { structuredContent: { tickets: Array<{ id: string }> } }
        return { reply: 'ok', ticketId: res.structuredContent.tickets[0]!.id }
      },
    })
    await coordinator.start()
    try {
      const writeTurn = await postRouter(coordinator.port, coordinator.authToken, '/router/turn', {
        surface: 'agy-app',
        clientSessionId: 'win-parent',
        workspace: parentRepo,
        text: '编写 summarize.mjs',
      })
      const writeId = String(writeTurn.ticketId ?? '')
      assert.match(writeId, /^T-\d+$/)

      const readTurn = await postRouter(coordinator.port, coordinator.authToken, '/router/turn', {
        surface: 'agy-app',
        clientSessionId: 'win-parent',
        workspace: parentRepo,
        text: 'relative-read orders.csv',
      })
      const readId = String(readTurn.ticketId ?? '')
      assert.match(readId, /^T-\d+$/)

      await waitFor(
        () => adapter.launched.some(x => x.ctx.ticketId === writeId) && adapter.launched.some(x => x.ctx.ticketId === readId),
        6000,
        '两个嵌套仓工单均应启动',
      )

      const writeLaunch = adapter.launched.find(x => x.ctx.ticketId === writeId)!
      const readLaunch = adapter.launched.find(x => x.ctx.ticketId === readId)!
      const writeTicket = coordinator.domain.get(writeId)!
      assert.equal(writeTicket.workspace, nestedRepo)
      assert.equal(writeTicket.repoCommonDir, nestedGitCommon)
      assert.equal(readLaunch.ctx.workspaceDir, nestedRepo)

      const launchedGitCommon = realpathSync(resolve(writeLaunch.ctx.workspaceDir, runGit(writeLaunch.ctx.workspaceDir, 'rev-parse', '--git-common-dir')))
      assert.equal(launchedGitCommon, nestedGitCommon, '写单 worktree 必须隶属嵌套子仓而非父仓')
      assert.notEqual(realpathSync(writeLaunch.ctx.workspaceDir), nestedRepo, '写单应在独立 worktree 目录执行')

      adapter.markExited(readLaunch.handle.assignmentId)
      const readReport = await workerCall(readLaunch.ctx, 'sa_worker_report', {
        accepted: true,
        requirementsVersion: 1,
        summary: 'red: 2, blue: 1',
      })
      assert.equal(readReport.error, undefined)
      await waitFor(() => coordinator.domain.get(readId)?.status === 'completed', 6000, '只读工单应先完成并释放目录租约')

      writeFileSync(join(writeLaunch.ctx.workspaceDir, 'summarize.mjs'), 'export const total = 3\n', 'utf8')
      runGit(writeLaunch.ctx.workspaceDir, 'add', 'summarize.mjs')
      runGit(writeLaunch.ctx.workspaceDir, 'commit', '-m', 'feat: add summarize')
      adapter.markExited(writeLaunch.handle.assignmentId)
      const writeReport = await workerCall(writeLaunch.ctx, 'sa_worker_report', {
        accepted: true,
        requirementsVersion: 1,
        summary: '已完成 summarize.mjs',
      })
      assert.equal(writeReport.error, undefined)

      await waitFor(
        () => coordinator.domain.get(writeId)?.status === 'completed',
        8000,
        '嵌套仓写工单应完成验收并合入',
      )

      assert.equal(runGit(parentRepo, 'status', '--porcelain'), '', '父仓工作区应保持干净')
      assert.equal(runGit(parentRepo, 'branch', '--format=%(refname:short)'), 'main', '父仓不得出现多余分支')
      assert.equal(existsSync(join(nestedRepo, 'summarize.mjs')), true, 'local_delivery 应快进合入嵌套子仓 main')
      assert.equal(runGit(nestedRepo, 'status', '--porcelain'), '', '嵌套子仓工作区应保持干净')

      const hb = await postRouter(coordinator.port, coordinator.authToken, '/router/heartbeat', {
        surface: 'agy-app',
        clientSessionId: 'win-parent',
        workspace: parentRepo,
        status: 'active',
        requireOutboxAck: true,
      })
      const delivered = Array.isArray(hb.deliveredOutbox) ? hb.deliveredOutbox as Array<{ ticketId?: string; text?: string }> : []
      assert.ok(delivered.some(item => item.ticketId === writeId), '父窗口应收到嵌套仓写单回执')
      assert.ok(delivered.some(item => item.ticketId === readId), '父窗口应收到嵌套仓只读回执')

      const parentSid = await mcpInit(coordinator.port, coordinator.authToken, 'agy-app', 'win-parent', parentRepo)
      const statusRes = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_status', { id: writeId })
      assert.equal(statusRes.ok, true, statusRes.error ?? '')
      const statusTickets = (statusRes.structuredContent?.tickets ?? []) as Array<{ id: string }>
      assert.ok(statusTickets.some(t => t.id === writeId))

      const doneView = coordinator.domain.get(writeId)!
      for (const ref of [writeId, doneView.refs.event, doneView.refs.report, doneView.refs.assignment, 'outbox:pending']) {
        const readRes = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_read', { ref })
        assert.equal(readRes.ok, true, `父窗口应可读引用 ${String(ref)}: ${readRes.error ?? ''}`)
      }
      const waitRes = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_wait', { ticketIds: [writeId], timeoutMs: 200 })
      assert.equal(waitRes.ok, true, waitRes.error ?? '')
      assert.equal(waitRes.structuredContent?.settled, true)
    } finally {
      await coordinator.stop()
    }
  })
})

test('父窗口可对嵌套仓工单执行追加、Fast Path 答复及暂停恢复并复用原 worktree', async () => {
  await withTempRoot(async root => {
    const parentRepo = join(root, 'parent-repo')
    initGitRepo(parentRepo, { '.gitignore': '.gemini/tmp/\n', 'README.md': 'parent\n' }, 'init parent')
    const nestedRepo = join(parentRepo, '.gemini', 'tmp', 'demo-repo')
    initGitRepo(nestedRepo, { 'orders.csv': 'color,qty\nred,2\n' }, 'init nested')

    const adapter = new RealEntryTestAdapter()
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(root, 'sa-home') }),
      port: 0,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      adapters: { 'agy-cli': adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    await coordinator.start()
    try {
      const parentSid = await mcpInit(coordinator.port, coordinator.authToken, 'agy-app', 'win-ctrl', parentRepo)
      const submitted = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_submit', {
        opId: 'nested-ctrl-sub',
        workspace: nestedRepo,
        message: '写汇总脚本',
        tasks: [{ title: '编写汇总脚本', instructions: '编写脚本', mode: 'write', gitDeliveryMode: 'local_only' }],
      })
      assert.equal(submitted.ok, true, submitted.error ?? '')
      const ticketId = ((submitted.structuredContent?.tickets ?? []) as Array<{ id: string }>)[0]!.id
      await waitFor(() => adapter.launched.some(x => x.ctx.ticketId === ticketId), 6000, '工单应启动')
      const gen1Launch = adapter.launched.find(x => x.ctx.ticketId === ticketId)!

      const followed = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_follow', {
        opId: 'nested-ctrl-follow',
        id: ticketId,
        text: '加上 total 字段',
      })
      assert.equal(followed.ok, true, followed.error ?? '')
      assert.equal(coordinator.domain.get(ticketId)?.requirementsVersion, 2)

      const attRes = await workerCall(gen1Launch.ctx, 'sa_worker_attention', {
        kind: 'question',
        prompt: '请选择输出格式',
        options: ['JSON', '纯文本'],
      })
      assert.equal(attRes.error, undefined)
      await waitFor(() => coordinator.domain.get(ticketId)?.status === 'waiting', 4000, '工单应进入 waiting')

      const fastReply = await postRouter(coordinator.port, coordinator.authToken, '/router/turn', {
        surface: 'agy-app',
        clientSessionId: 'win-ctrl',
        workspace: parentRepo,
        text: 'JSON',
      })
      assert.equal(fastReply.route, 'fast_path')
      assert.equal(fastReply.fastPathKind, 'attention_reply')
      assert.equal(coordinator.domain.get(ticketId)?.status, 'running')

      const paused = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_control', {
        opId: 'nested-ctrl-pause',
        id: ticketId,
        action: 'pause',
      })
      assert.equal(paused.ok, true, paused.error ?? '')
      await waitFor(() => coordinator.domain.get(ticketId)?.status === 'paused', 5000, '工单应暂停')

      const resumed = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_control', {
        opId: 'nested-ctrl-resume',
        id: ticketId,
        action: 'resume',
      })
      assert.equal(resumed.ok, true, resumed.error ?? '')
      await waitFor(() => adapter.launched.filter(x => x.ctx.ticketId === ticketId).length === 2, 6000, '工单应启动 gen=2')
      const gen2Launch = adapter.launched.filter(x => x.ctx.ticketId === ticketId)[1]!
      assert.equal(gen2Launch.ctx.workspaceDir, gen1Launch.ctx.workspaceDir, '恢复执行应复用原嵌套仓 worktree')
    } finally {
      await coordinator.stop()
    }
  })
})

test('嵌套仓库白名单对抗隔离：拒绝非 Git 子目录、同仓子目录、兄弟仓、父目录、符号链接逃逸、伪造 .git 指针及反向越权', async () => {
  await withTempRoot(async root => {
    const parentRepo = join(root, 'parent-repo')
    initGitRepo(parentRepo, {
      '.gitignore': '.gemini/tmp/\nescape-link\nrogue-sub/\n',
      'README.md': 'parent\n',
      'src-sub/a.ts': 'export const a = 1\n',
    }, 'init parent')
    const plainSub = join(parentRepo, 'plain-sub')
    mkdirSync(plainSub, { recursive: true })
    const sameRepoSub = join(parentRepo, 'src-sub')
    const nestedRepo = join(parentRepo, '.gemini', 'tmp', 'demo-repo')
    initGitRepo(nestedRepo, { 'orders.csv': 'color\nred\n' }, 'init nested')
    const siblingRepo = join(root, 'sibling-repo')
    initGitRepo(siblingRepo, { 's.txt': 'sibling\n' }, 'init sibling')
    const escapeLink = join(parentRepo, 'escape-link')
    symlinkSync(siblingRepo, escapeLink)
    const rogueSub = join(parentRepo, 'rogue-sub')
    mkdirSync(rogueSub, { recursive: true })
    writeFileSync(join(rogueSub, '.git'), `gitdir: ${join(siblingRepo, '.git')}\n`, 'utf8')

    const adapter = new RealEntryTestAdapter()
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(root, 'sa-home') }),
      port: 0,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      adapters: { 'agy-cli': adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
    })
    await coordinator.start()
    try {
      const parentSid = await mcpInit(coordinator.port, coordinator.authToken, 'agy-app', 'same-win', parentRepo)
      const rejectedTargets = [plainSub, sameRepoSub, siblingRepo, dirname(parentRepo), escapeLink, rogueSub]
      for (const target of rejectedTargets) {
        const res = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_submit', {
          opId: `reject-${Math.random()}`,
          workspace: target,
          message: 'forbidden',
          tasks: [{ title: '越界任务', instructions: 'forbidden', mode: 'live_read' }],
        })
        assert.equal(res.ok, false, `应拒绝越界或非独立仓库目标: ${target}`)
        assert.match(res.error ?? '', /绑定目录/, `错误消息应含绑定目录: ${target}`)

        const clamped = applyTurnEnvelopeToToolArgs(
          { kind: 'window', surface: 'agy-app', clientSessionId: 'same-win', workspace: parentRepo, workspaces: [parentRepo] },
          'sa_submit',
          { workspace: target, tasks: [{ title: 't', instructions: 'i' }] },
          'forbidden',
        )
        assert.equal(clamped.workspace, parentRepo, `Router 信封应收敛非法目标至父目录: ${target}`)
      }

      const [parentTicket] = coordinator.domain.submit({
        opId: 'parent-owned',
        workspace: parentRepo,
        channel: { surface: 'agy-app', clientSessionId: 'same-win' },
        message: 'parent task',
        tasks: [{ title: '父仓任务', instructions: 'parent only', mode: 'live_read', role: 'worker' }],
      })
      const [directNestedTicket] = coordinator.domain.submit({
        opId: 'direct-nested-owned',
        workspace: nestedRepo,
        channel: { surface: 'agy-app', clientSessionId: 'same-win' },
        message: 'direct nested task',
        tasks: [{ title: '子仓直建任务', instructions: 'nested only', mode: 'live_read', role: 'worker' }],
      })

      const nestedSid = await mcpInit(coordinator.port, coordinator.authToken, 'agy-app', 'same-win', nestedRepo)
      const reverseSubmit = await mcpCall(coordinator.port, coordinator.authToken, nestedSid, 'sa_submit', {
        opId: 'reverse-submit',
        workspace: parentRepo,
        message: 'reverse',
        tasks: [{ title: '反向越界', instructions: 'reverse', mode: 'live_read' }],
      })
      assert.equal(reverseSubmit.ok, false)
      assert.match(reverseSubmit.error ?? '', /绑定目录/)

      const nestedReadParent = await mcpCall(coordinator.port, coordinator.authToken, nestedSid, 'sa_read', { ref: parentTicket!.id })
      assert.equal(nestedReadParent.ok, false, '子仓绑定窗口不得读取父仓工单')
      const nestedStatus = await mcpCall(coordinator.port, coordinator.authToken, nestedSid, 'sa_status', { all: true })
      assert.equal(nestedStatus.ok, true)
      const nestedIds = ((nestedStatus.structuredContent?.tickets ?? []) as Array<{ id: string }>).map(t => t.id)
      assert.equal(nestedIds.includes(parentTicket!.id), false, '子仓 sa_status 不得暴露父仓工单')

      const parentReadDirectNested = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_read', { ref: directNestedTicket!.id })
      assert.equal(parentReadDirectNested.ok, false, '父仓窗口不得读取子仓窗口直建且无 originWorkspace 的工单')
      const parentStatus = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_status', { all: true })
      assert.equal(parentStatus.ok, true)
      const parentIds = ((parentStatus.structuredContent?.tickets ?? []) as Array<{ id: string }>).map(t => t.id)
      assert.equal(parentIds.includes(directNestedTicket!.id), false, '父仓 sa_status 不得暴露子仓直建工单')
    } finally {
      await coordinator.stop()
    }
  })
})

test('省略或回填父仓 workspace 时从消息自动识别唯一嵌套独立 Git 仓库并拒绝歧义与越界', async () => {
  await withTempRoot(async root => {
    const parentRepo = join(root, 'parent-repo')
    initGitRepo(parentRepo, {
      '.gitignore': '.gemini/tmp/\n',
      'README.md': 'parent\n',
      'src-sub/a.ts': 'export const a = 1\n',
    }, 'init parent')
    const nestedRepo = join(parentRepo, '.gemini', 'tmp', 'demo-repo')
    initGitRepo(nestedRepo, {
      'orders.csv': 'color,qty\nred,2\nblue,1\n',
    }, 'init nested')
    const nestedRepo2 = join(parentRepo, '.gemini', 'tmp', 'demo-repo-2')
    initGitRepo(nestedRepo2, {
      'other.csv': 'k,v\na,1\n',
    }, 'init nested 2')
    const siblingRepo = join(root, 'sibling-repo')
    initGitRepo(siblingRepo, { 's.txt': 'sibling\n' }, 'init sibling')
    const sameRepoSub = join(parentRepo, 'src-sub')
    const nestedGitCommon = realpathSync(join(nestedRepo, '.git'))

    const adapter = new RealEntryTestAdapter()
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(root, 'sa-home') }),
      port: 0,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      adapters: { 'agy-cli': adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async (input: ResidentRouterHandlerInput) => {
        const text = input.items.map(i => i.text).join('\n')
        const isWrite = text.includes('summarize.mjs')
        const res = await input.callTool('sa_submit', {
          message: text,
          tasks: [{
            title: isWrite ? '编写 summarize.mjs' : '自动识别测试任务',
            instructions: text,
            mode: isWrite ? 'write' : 'live_read',
            ...(isWrite ? { gitDeliveryMode: 'local_only' } : {}),
          }],
        }) as { structuredContent: { tickets: Array<{ id: string }> } }
        return { reply: 'ok', ticketId: res.structuredContent.tickets[0]!.id }
      },
    })
    await coordinator.start()
    try {
      // 正例 1：复现 T-77 — Router 省略 workspace，但消息明确指定唯一嵌套独立 Git 仓（写单 + 只读单）
      const writeTurn = await postRouter(coordinator.port, coordinator.authToken, '/router/turn', {
        surface: 'agy-app',
        clientSessionId: 'win-auto',
        workspace: parentRepo,
        text: `在目录 ${nestedRepo} 写一个汇总脚本 summarize.mjs 并加测试`,
      })
      const writeId = String(writeTurn.ticketId ?? '')
      const readTurn = await postRouter(coordinator.port, coordinator.authToken, '/router/turn', {
        surface: 'agy-app',
        clientSessionId: 'win-auto',
        workspace: parentRepo,
        text: `在目录 ${nestedRepo} 统计 orders.csv 各颜色数量`,
      })
      const readId = String(readTurn.ticketId ?? '')

      // 反例 1~4：越界兄弟仓、父仓普通子目录、双嵌套仓歧义、同时引用父仓真实文件
      const counterCases: Array<{ label: string; text: string }> = [
        { label: '越界兄弟仓', text: `在目录 ${siblingRepo} 修改 s.txt` },
        { label: '父仓普通子目录', text: `在目录 ${sameRepoSub} 修改 a.ts` },
        { label: '双嵌套仓歧义', text: `对比 ${nestedRepo} 和 ${nestedRepo2} 的内容` },
        { label: '父仓任务引用嵌套仓样例', text: '参考 .gemini/tmp/demo-repo/orders.csv 修改 src-sub/a.ts' },
      ]
      const counterIds: Array<{ label: string; id: string }> = []
      for (const item of counterCases) {
        const turn = await postRouter(coordinator.port, coordinator.authToken, '/router/turn', {
          surface: 'agy-app',
          clientSessionId: 'win-auto',
          workspace: parentRepo,
          text: item.text,
        })
        counterIds.push({ label: item.label, id: String(turn.ticketId ?? '') })
      }

      // 正例 2：HTTP MCP 显式传父仓 workspace，消息用相对路径指定唯一嵌套仓
      const parentSid = await mcpInit(coordinator.port, coordinator.authToken, 'agy-app', 'win-auto', parentRepo)
      const relSubmit = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_submit', {
        opId: 'nested-rel-explicit-parent',
        workspace: parentRepo,
        message: '在目录 .gemini/tmp/demo-repo 统计 orders.csv',
        tasks: [{ title: '相对路径嵌套只读统计', instructions: '在目录 .gemini/tmp/demo-repo 统计 orders.csv', mode: 'live_read' }],
      })
      assert.equal(relSubmit.ok, true, relSubmit.error ?? '')
      const relId = ((relSubmit.structuredContent?.tickets ?? []) as Array<{ id: string }>)[0]!.id

      const allIds = [writeId, readId, relId, ...counterIds.map(c => c.id)]
      await waitFor(
        () => allIds.every(id => adapter.launched.some(x => x.ctx.ticketId === id)),
        8000,
        '全部工单应完成启动',
      )

      // 断言正例 1 与正例 2 绑定到嵌套子仓且隶属嵌套 git common dir
      const writeTicket = coordinator.domain.get(writeId)!
      assert.equal(writeTicket.workspace, nestedRepo)
      assert.equal(writeTicket.repoCommonDir, nestedGitCommon)
      const readTicket = coordinator.domain.get(readId)!
      assert.equal(readTicket.workspace, nestedRepo)
      assert.equal(readTicket.repoCommonDir, nestedGitCommon)
      const relTicket = coordinator.domain.get(relId)!
      assert.equal(relTicket.workspace, nestedRepo)
      assert.equal(relTicket.repoCommonDir, nestedGitCommon)

      const writeLaunch = adapter.launched.find(x => x.ctx.ticketId === writeId)!
      const launchedGitCommon = realpathSync(resolve(writeLaunch.ctx.workspaceDir, runGit(writeLaunch.ctx.workspaceDir, 'rev-parse', '--git-common-dir')))
      assert.equal(launchedGitCommon, nestedGitCommon, '写单 worktree 必须隶属嵌套子仓而非父仓')

      // 断言父仓窗口对嵌套仓工单可见
      const statusRes = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_status', {})
      assert.equal(statusRes.ok, true, statusRes.error ?? '')
      const visibleIds = ((statusRes.structuredContent?.tickets ?? []) as Array<{ id: string }>).map(t => t.id)
      for (const expectedVisible of [writeId, readId, relId]) {
        assert.ok(visibleIds.includes(expectedVisible), `父仓窗口应可见嵌套仓工单 ${expectedVisible}`)
        const rd = await mcpCall(coordinator.port, coordinator.authToken, parentSid, 'sa_read', { ref: expectedVisible })
        assert.equal(rd.ok, true, `父仓窗口应可读嵌套仓工单 ${expectedVisible}`)
      }

      // 断言 4 个反例全部保持在父仓，不越界不歧义误绑
      for (const c of counterIds) {
        const ticket = coordinator.domain.get(c.id)!
        assert.equal(ticket.workspace, parentRepo, `${c.label} 不应误绑至嵌套仓`)
      }

      // 断言写单完结合入嵌套子仓 main 且父仓干净
      for (const id of [readId, relId]) {
        const l = adapter.launched.find(x => x.ctx.ticketId === id)!
        adapter.markExited(l.handle.assignmentId)
        const rep = await workerCall(l.ctx, 'sa_worker_report', {
          accepted: true,
          requirementsVersion: 1,
          summary: 'ok',
        })
        assert.equal(rep.error, undefined)
      }
      await waitFor(
        () => coordinator.domain.get(readId)?.status === 'completed' && coordinator.domain.get(relId)?.status === 'completed',
        6000,
        '只读工单应先完成释放嵌套仓租约',
      )

      writeFileSync(join(writeLaunch.ctx.workspaceDir, 'summarize.mjs'), 'export const total = 3\n', 'utf8')
      runGit(writeLaunch.ctx.workspaceDir, 'add', 'summarize.mjs')
      runGit(writeLaunch.ctx.workspaceDir, 'commit', '-m', 'feat: add summarize in nested repo')
      adapter.markExited(writeLaunch.handle.assignmentId)
      const writeReport = await workerCall(writeLaunch.ctx, 'sa_worker_report', {
        accepted: true,
        requirementsVersion: 1,
        summary: '已完成 summarize.mjs',
      })
      assert.equal(writeReport.error, undefined)
      await waitFor(() => coordinator.domain.get(writeId)?.status === 'completed', 8000, '嵌套仓写单应完成并合入')
      assert.equal(existsSync(join(nestedRepo, 'summarize.mjs')), true, 'local_delivery 应快进合入嵌套子仓 main')
      assert.equal(runGit(parentRepo, 'status', '--porcelain'), '', '父仓工作区应保持干净')
    } finally {
      await coordinator.stop()
    }
  })
})

test('多任务混派或回合原文含嵌套仓路径但 instructions 未指定时必须留在父仓', async () => {
  await withTempRoot(async root => {
    const parentRepo = join(root, 'parent-repo')
    initGitRepo(parentRepo, {
      '.gitignore': '.gemini/tmp/\n',
      'README.md': 'parent\n',
    }, 'init parent')
    const nestedRepo = join(parentRepo, '.gemini', 'tmp', 'demo-repo')
    initGitRepo(nestedRepo, {
      'orders.csv': 'color,qty\nred,2\nblue,1\n',
    }, 'init nested')
    const parentGitCommon = realpathSync(join(parentRepo, '.git'))
    const nestedGitCommon = realpathSync(join(nestedRepo, '.git'))

    const adapter = new RealEntryTestAdapter()
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(root, 'sa-home') }),
      port: 0,
      settings: DEFAULT_HOST_ROUTING_SETTINGS,
      adapters: { 'agy-cli': adapter },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async (input: ResidentRouterHandlerInput) => {
        const text = input.items.map(i => i.text).join('\n')
        if (text.startsWith('MIXED:')) {
          const res = await input.callTool('sa_submit', {
            message: '混合任务',
            tasks: [
              { title: '统计 orders.csv', instructions: `在目录 ${nestedRepo} 统计 orders.csv`, mode: 'live_read' },
              { title: '修正 README 错别字', instructions: '修正 README 错别字', mode: 'write', gitDeliveryMode: 'local_only' },
            ],
          }) as { structuredContent: { tickets: Array<{ id: string }> } }
          return { reply: 'ok', ticketId: res.structuredContent.tickets[0]!.id }
        }
        if (text.startsWith('RAW_MENTION:')) {
          const res = await input.callTool('sa_submit', {
            tasks: [
              { title: '修正 README 错别字', instructions: '修正 README 错别字', mode: 'live_read' },
            ],
          }) as { structuredContent: { tickets: Array<{ id: string }> } }
          return { reply: 'ok', ticketId: res.structuredContent.tickets[0]!.id }
        }
        const res = await input.callTool('sa_submit', {
          message: '双任务同嵌套仓',
          tasks: [
            { title: '统计 orders.csv', instructions: `在目录 ${nestedRepo} 统计 orders.csv`, mode: 'live_read' },
            { title: '补充脚本注释', instructions: `在目录 ${nestedRepo} 补充 orders.csv 说明`, mode: 'live_read' },
          ],
        }) as { structuredContent: { tickets: Array<{ id: string }> } }
        return { reply: 'ok', ticketId: res.structuredContent.tickets[0]!.id }
      },
    })
    await coordinator.start()
    try {
      // (a) 同一次 sa_submit 混派嵌套仓任务与父仓任务（省略 workspace）→ 必须留在父仓
      await postRouter(coordinator.port, coordinator.authToken, '/router/turn', {
        surface: 'agy-app',
        clientSessionId: 'win-scope-guard',
        workspace: parentRepo,
        text: `MIXED: 在目录 ${nestedRepo} 统计 orders.csv 并修正 README 错别字`,
      })
      // (b) 回合原文含嵌套仓路径，但 Router 提交的 instructions 仅写「修正 README 错别字」→ 必须留在父仓
      await postRouter(coordinator.port, coordinator.authToken, '/router/turn', {
        surface: 'agy-app',
        clientSessionId: 'win-scope-guard',
        workspace: parentRepo,
        text: `RAW_MENTION: 参考 ${nestedRepo} 后修正 README 错别字`,
      })
      // (c) 正向守卫：双任务 instructions 均明确指向同一个嵌套仓 → 切换至嵌套仓
      await postRouter(coordinator.port, coordinator.authToken, '/router/turn', {
        surface: 'agy-app',
        clientSessionId: 'win-scope-guard',
        workspace: parentRepo,
        text: `BOTH_NESTED: ${nestedRepo}`,
      })

      await waitFor(
        () => coordinator.domain.list().length === 5,
        6000,
        '应创建全部 5 条工单',
      )
      const tickets = coordinator.domain.list()
      const mixedTickets = tickets.filter(t => t.id === 'T-01' || t.id === 'T-02')
      assert.equal(mixedTickets.length, 2)
      for (const t of mixedTickets) {
        assert.equal(t.workspace, parentRepo, `(a) 混派工单 ${t.id} 必须留在父仓`)
        assert.equal(t.repoCommonDir, parentGitCommon, `(a) 混派工单 ${t.id} repoCommonDir 必须为父仓`)
      }

      const rawMentionTicket = tickets.find(t => t.id === 'T-03')!
      assert.equal(rawMentionTicket.workspace, parentRepo, '(b) 回合原文含嵌套仓但 instructions 未指定时必须留在父仓')
      assert.equal(rawMentionTicket.repoCommonDir, parentGitCommon, '(b) repoCommonDir 必须为父仓')

      const bothNestedTickets = tickets.filter(t => t.id === 'T-04' || t.id === 'T-05')
      assert.equal(bothNestedTickets.length, 2)
      for (const t of bothNestedTickets) {
        assert.equal(t.workspace, nestedRepo, `(c) 双任务均指嵌套仓时工单 ${t.id} 应切换至嵌套仓`)
        assert.equal(t.repoCommonDir, nestedGitCommon, `(c) 工单 ${t.id} repoCommonDir 应为嵌套仓`)
      }

      // (c) 无 tasks 时回退解析 args.message
      const fallbackArgs = applyTurnEnvelopeToToolArgs(
        { kind: 'window', surface: 'agy-app', clientSessionId: 'win-scope-guard', workspace: parentRepo, workspaces: [parentRepo] },
        'sa_submit',
        { message: '在目录 .gemini/tmp/demo-repo 统计 orders.csv', tasks: [] },
        '忽略的默认原文',
      )
      assert.equal(fallbackArgs.workspace, nestedRepo, '无 tasks 时应回退解析 args.message')
    } finally {
      await coordinator.stop()
    }
  })
})
