/** @author Pjh */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  buildCodexResumeCommand,
  CodexAppServerAdapter,
  findAssignmentProcessIds,
  type CodexApprovalBridgeRequest,
  type CodexMcpServerStatus,
} from '../src/adapters/codex-app-server.ts'
import {
  buildCodexHostGuardProfile,
  buildSeatbeltProfile,
  canonicalizeSandboxPath,
  execWithSeatbelt,
  SANDBOX_EXEC_PATH,
} from '../src/adapters/seatbelt.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type LaunchContext, type RoleModel } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { resolvePaths } from '../src/paths.ts'

interface RecordedRpcCall {
  readonly method: string
  readonly params: Record<string, unknown>
}

interface MockCodexServer {
  readonly socketPath: string
  readonly calls: RecordedRpcCall[]
  readonly notificationsReceived: RecordedRpcCall[]
  setMcpServers(servers: readonly CodexMcpServerStatus[]): void
  expireActiveTurnSilently(threadId: string): void
  sendServerRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>
  sendNotification(method: string, params: Record<string, unknown>): void
  disconnect(): void
  close(): Promise<void>
}

async function startMockCodexUnixServer(options: {
  readonly configuredMcpServers?: readonly string[]
  readonly initialMcpStatuses?: readonly CodexMcpServerStatus[]
  readonly respectDisableOverrides?: boolean
  readonly interruptOnlyAcknowledged?: boolean
  readonly rejectSteer?: boolean
} = {}): Promise<MockCodexServer> {
  const dir = mkdtempSync(join('/tmp', 'sa-cm-'))
  const socketPath = join(dir, 'codex.sock')
  assert.ok(Buffer.byteLength(socketPath, 'utf8') < 80, `测试 socket 路径须 < 80 字节: ${socketPath}`)

  const calls: RecordedRpcCall[] = []
  const notificationsReceived: RecordedRpcCall[] = []
  const respectDisableOverrides = options.respectDisableOverrides ?? true
  let activeClient: WebSocket | null = null
  let nextServerReqId = 10_000
  const pendingServerReqs = new Map<number, (result: Record<string, unknown>) => void>()
  let threadSeq = 0
  let turnSeq = 0
  const threadStates = new Map<string, {
    status: 'idle' | 'active'
    activeTurnId: string | null
    turns: { id: string; status: 'inProgress' | 'completed' | 'interrupted' }[]
    disabledServers: Set<string>
  }>()

  let mcpStatuses: CodexMcpServerStatus[] = options.initialMcpStatuses
    ? [...options.initialMcpStatuses]
    : [
      {
        name: 'super-agent-worker',
        runtimeStatus: 'connected',
        tools: { sa_worker_report: { name: 'sa_worker_report' } },
      },
      {
        name: 'github',
        runtimeStatus: 'connected',
        tools: { create_issue: { name: 'create_issue' } },
      },
      {
        name: 'cua-driver',
        runtimeStatus: 'connected',
        tools: { click: { name: 'click' } },
      },
    ]

  const configuredNames = options.configuredMcpServers ?? ['github', 'cua-driver']

  const httpServer: HttpServer = createServer()
  const wss = new WebSocketServer({ server: httpServer })

  wss.on('connection', ws => {
    activeClient = ws
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>

      if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg) && pendingServerReqs.has(msg.id)) {
        const resolver = pendingServerReqs.get(msg.id)!
        pendingServerReqs.delete(msg.id)
        resolver((msg.result ?? msg.error ?? {}) as Record<string, unknown>)
        return
      }

      const method = typeof msg.method === 'string' ? msg.method : ''
      const params = (typeof msg.params === 'object' && msg.params !== null ? msg.params : {}) as Record<string, unknown>

      if (msg.id === undefined) {
        notificationsReceived.push({ method, params })
        return
      }

      calls.push({ method, params })
      const reply = (result: unknown) => {
        ws.send(JSON.stringify({ id: msg.id, result }))
      }

      if (method === 'initialize') {
        reply({
          userAgent: 'super-agent-mock/0.174.0 (Mac OS; arm64)',
          codexHome: dir,
          platformFamily: 'unix',
          platformOs: 'macos',
        })
        return
      }

      if (method === 'config/read') {
        const mcpMap: Record<string, unknown> = {}
        for (const name of configuredNames) mcpMap[name] = { enabled: true }
        reply({ config: { mcp_servers: mcpMap }, origins: {}, layers: null })
        return
      }

      if (method === 'thread/start') {
        const id = `thr_${++threadSeq}_test`
        const disabledServers = new Set<string>()
        const cfg = (typeof params.config === 'object' && params.config !== null ? params.config : {}) as Record<string, unknown>
        if (respectDisableOverrides) {
          for (const [key, val] of Object.entries(cfg)) {
            const match = /^mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\.enabled$/.exec(key)
            const serverName = match?.[1] ?? match?.[2]
            if (serverName && val === false) disabledServers.add(serverName)
          }
        }
        threadStates.set(id, { status: 'idle', activeTurnId: null, turns: [], disabledServers })
        reply({
          thread: { id, status: { type: 'idle' }, turns: [] },
          model: params.model ?? 'default-model',
          modelProvider: params.modelProvider ?? 'default-provider',
        })
        return
      }

      if (method === 'mcpServerStatus/list') {
        const threadId = typeof params.threadId === 'string' ? params.threadId : null
        const disabled = threadId ? threadStates.get(threadId)?.disabledServers ?? new Set<string>() : new Set<string>()
        const effective = mcpStatuses.map(item => {
          if (disabled.has(item.name)) {
            return { ...item, runtimeStatus: 'disabled' as const, tools: {} }
          }
          return item
        })
        const cursor = typeof params.cursor === 'string' ? params.cursor : null
        if (!cursor && effective.length > 1) {
          reply({ data: effective.slice(0, 1), nextCursor: 'page-2' })
        } else if (cursor === 'page-2') {
          reply({ data: effective.slice(1), nextCursor: null })
        } else {
          reply({ data: effective, nextCursor: null })
        }
        return
      }

      if (method === 'turn/start') {
        const threadId = String(params.threadId ?? '')
        const turnId = `turn_${++turnSeq}_test`
        const state = threadStates.get(threadId)
        if (state) {
          state.status = 'active'
          state.activeTurnId = turnId
          state.turns.push({ id: turnId, status: 'inProgress' })
        }
        reply({ turn: { id: turnId, status: 'inProgress' } })
        ws.send(JSON.stringify({
          method: 'turn/started',
          params: { threadId, turn: { id: turnId, status: 'inProgress' } },
        }))
        return
      }

      if (method === 'turn/steer') {
        if (options.rejectSteer) {
          ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'busy' } }))
          return
        }
        const threadId = String(params.threadId ?? '')
        const expectedTurnId = String(params.expectedTurnId ?? '')
        const state = threadStates.get(threadId)
        if (!state || state.activeTurnId !== expectedTurnId) {
          ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'expectedTurnId mismatch' } }))
          return
        }
        reply({ turnId: expectedTurnId })
        return
      }

      if (method === 'turn/interrupt') {
        if (options.interruptOnlyAcknowledged) {
          reply({})
          return
        }
        const threadId = String(params.threadId ?? '')
        const turnId = String(params.turnId ?? '')
        const state = threadStates.get(threadId)
        if (state) {
          state.status = 'idle'
          state.activeTurnId = null
          const target = state.turns.find(t => t.id === turnId)
          if (target) target.status = 'interrupted'
        }
        reply({})
        ws.send(JSON.stringify({
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'interrupted' } },
        }))
        return
      }

      if (method === 'thread/read') {
        const threadId = String(params.threadId ?? '')
        const state = threadStates.get(threadId)
        reply({
          thread: {
            id: threadId,
            status: { type: state?.status ?? 'notLoaded' },
            turns: state?.turns ?? [],
          },
          readState: null,
        })
        return
      }

      ws.send(JSON.stringify({ id: msg.id, error: { code: -32601, message: `unknown method: ${method}` } }))
    })
  })

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(socketPath, () => {
      httpServer.off('error', reject)
      resolve()
    })
  })

  return {
    socketPath,
    calls,
    notificationsReceived,
    setMcpServers(servers) {
      mcpStatuses = [...servers]
    },
    expireActiveTurnSilently(threadId) {
      const state = threadStates.get(threadId)
      if (!state) return
      const active = state.turns.find(t => t.id === state.activeTurnId)
      if (active) active.status = 'completed'
      state.status = 'idle'
      state.activeTurnId = null
    },
    sendServerRequest(method, params) {
      return new Promise((resolve, reject) => {
        if (!activeClient) {
          reject(new Error('无活跃客户端连接'))
          return
        }
        const id = ++nextServerReqId
        pendingServerReqs.set(id, resolve)
        activeClient.send(JSON.stringify({ id, method, params }))
      })
    },
    sendNotification(method, params) {
      if (!activeClient) throw new Error('无活跃客户端连接')
      activeClient.send(JSON.stringify({ method, params }))
      if (method === 'turn/completed') {
        const threadId = String(params.threadId ?? '')
        const state = threadStates.get(threadId)
        const turn = (params.turn ?? {}) as Record<string, unknown>
        if (state) {
          state.status = 'idle'
          state.activeTurnId = null
          const target = state.turns.find(t => t.id === turn.id)
          if (target) target.status = 'completed'
        }
      }
    },
    disconnect() { activeClient?.terminate() },
    async close() {
      await new Promise<void>(resolve => {
        for (const client of wss.clients) client.terminate()
        wss.close(() => httpServer.close(() => resolve()))
      })
      try { unlinkSync(socketPath) } catch {}
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function makeTempFixture(): {
  readonly rootDir: string
  readonly homeDir: string
  readonly workspaceDir: string
  readonly repoCommonDir: string
  readonly outsideDir: string
  readonly authTokenPath: string
  readonly workerTokenPath: string
  readonly otherWorkerTokenPath: string
  cleanup(): void
} {
  const rootDir = mkdtempSync(join('/tmp', 'sa-codex-fix-'))
  const homeDir = join(rootDir, 'home')
  const workspaceDir = join(rootDir, 'workspace')
  const repoCommonDir = join(rootDir, 'repo-common')
  const outsideDir = join(rootDir, 'outside')
  const workerTokensDir = join(homeDir, 'worker-tokens')

  mkdirSync(workerTokensDir, { recursive: true, mode: 0o700 })
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(repoCommonDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })

  const authTokenPath = join(homeDir, 'auth.token')
  const workerTokenPath = join(workerTokensDir, 'T-01-asgn1-g1.token')
  const otherWorkerTokenPath = join(workerTokensDir, 'T-02-asgn2-g1.token')

  writeFileSync(authTokenPath, 'super-secret-coordinator-token\n', { mode: 0o600 })
  chmodSync(authTokenPath, 0o600)
  writeFileSync(workerTokenPath, 'ephemeral-worker-token-self\n', { mode: 0o600 })
  chmodSync(workerTokenPath, 0o600)
  writeFileSync(otherWorkerTokenPath, 'ephemeral-worker-token-other\n', { mode: 0o600 })
  chmodSync(otherWorkerTokenPath, 0o600)
  writeFileSync(join(workspaceDir, 'README.md'), 'hello workspace\n')

  return {
    rootDir,
    homeDir,
    workspaceDir,
    repoCommonDir,
    outsideDir,
    authTokenPath,
    workerTokenPath,
    otherWorkerTokenPath,
    cleanup() {
      rmSync(rootDir, { recursive: true, force: true })
    },
  }
}

test('1. 短路径 Socket 长度护栏 (<80B) 与 codex resume 接管命令安全校验', () => {
  const longPath = `/tmp/${'a'.repeat(80)}/codex.sock`
  assert.throws(
    () => new CodexAppServerAdapter({ codexSocketPath: longPath, autoSpawn: false }),
    /80 字节/,
  )
  assert.equal(buildCodexResumeCommand('0195a0bc-7d89-7abc-9012-34567890abcd'), 'codex resume 0195a0bc-7d89-7abc-9012-34567890abcd')
  assert.throws(() => buildCodexResumeCommand('bad; rm -rf /'), /无效的 Codex threadId/)
  assert.throws(() => buildCodexResumeCommand('   '), /无效的 Codex threadId/)
})

test('2. 真实 /usr/bin/sandbox-exec Seatbelt 内核隔离：阻断 auth.token 与越界写，放行授权目录', async () => {
  assert.equal(SANDBOX_EXEC_PATH, '/usr/bin/sandbox-exec')
  const fix = makeTempFixture()
  try {
    const writeProfile = buildSeatbeltProfile({
      accessMode: 'write',
      workspaceDir: fix.workspaceDir,
      repoCommonDir: fix.repoCommonDir,
      superAgentHome: fix.homeDir,
      authTokenPath: fix.authTokenPath,
      workerTokenPath: fix.workerTokenPath,
    })

    const readAuth = await execWithSeatbelt({
      profile: writeProfile,
      command: '/bin/cat',
      args: [fix.authTokenPath],
    })
    assert.notEqual(readAuth.code, 0, 'write 模式下读取 auth.token 必须被 Seatbelt 内核拒绝')
    assert.match(readAuth.stderr, /Operation not permitted/i)

    const readOtherWorker = await execWithSeatbelt({
      profile: writeProfile,
      command: '/bin/cat',
      args: [fix.otherWorkerTokenPath],
    })
    assert.notEqual(readOtherWorker.code, 0, '读取其他 Assignment 的 worker token 必须被拒绝')

    const readSelfWorker = await execWithSeatbelt({
      profile: writeProfile,
      command: '/bin/cat',
      args: [fix.workerTokenPath],
    })
    assert.equal(readSelfWorker.code, 0, '允许只读本轮次自身的 workerTokenPath')
    assert.equal(readSelfWorker.stdout.trim(), 'ephemeral-worker-token-self')

    const writeSelfWorker = await execWithSeatbelt({
      profile: writeProfile,
      command: '/bin/sh',
      args: ['-c', `echo tampered > "${fix.workerTokenPath}"`],
    })
    assert.notEqual(writeSelfWorker.code, 0, '禁止篡改 workerTokenPath')

    const writeOutside = await execWithSeatbelt({
      profile: writeProfile,
      command: '/bin/sh',
      args: ['-c', `echo escape > "${join(fix.outsideDir, 'escape.txt')}"`],
    })
    assert.notEqual(writeOutside.code, 0, '越界写入未授权目录必须被内核拦截')
    assert.match(writeOutside.stderr, /Operation not permitted/i)

    const wsTarget = join(fix.workspaceDir, 'allowed.txt')
    const writeInside = await execWithSeatbelt({
      profile: writeProfile,
      command: '/bin/sh',
      args: ['-c', `printf 'seatbelt-write-ok' > "${wsTarget}"`],
    })
    assert.equal(writeInside.code, 0, `write 模式写入 workspaceDir 应成功，stderr=${writeInside.stderr}`)
    assert.equal(readFileSync(wsTarget, 'utf8'), 'seatbelt-write-ok')

    const repoCommonTarget = join(fix.repoCommonDir, 'git-meta.txt')
    const writeRepoCommon = await execWithSeatbelt({
      profile: writeProfile,
      command: '/bin/sh',
      args: ['-c', `printf 'repo-common-ok' > "${repoCommonTarget}"`],
    })
    assert.equal(writeRepoCommon.code, 0, 'write 模式应放行必要的 repoCommonDir')
    assert.equal(readFileSync(repoCommonTarget, 'utf8'), 'repo-common-ok')

    const worktreeInsideHome = join(fix.homeDir, 'worktrees', 'ab12cd34', 'T-01-g1')
    mkdirSync(worktreeInsideHome, { recursive: true })
    const worktreeProfile = buildSeatbeltProfile({
      accessMode: 'write',
      workspaceDir: worktreeInsideHome,
      repoCommonDir: fix.repoCommonDir,
      superAgentHome: fix.homeDir,
      authTokenPath: fix.authTokenPath,
      workerTokenPath: fix.workerTokenPath,
    })
    const wtFile = join(worktreeInsideHome, 'wt.txt')
    const wtWrite = await execWithSeatbelt({
      profile: worktreeProfile,
      command: '/bin/sh',
      args: ['-c', `printf 'wt-ok' > "${wtFile}"`],
    })
    assert.equal(wtWrite.code, 0, '$SUPER_AGENT_HOME/worktrees 下隔离工作树在 write 模式应可写')
    assert.equal(readFileSync(wtFile, 'utf8'), 'wt-ok')
    const wtReadAuth = await execWithSeatbelt({
      profile: worktreeProfile,
      command: '/bin/cat',
      args: [fix.authTokenPath],
    })
    assert.notEqual(wtReadAuth.code, 0, 'worktree 在 $SUPER_AGENT_HOME 下时仍必须严禁读取 auth.token')

    for (const roMode of ['live_read', 'exclusive_exec'] as const) {
      const roProfile = buildSeatbeltProfile({
        accessMode: roMode,
        workspaceDir: fix.workspaceDir,
        repoCommonDir: fix.repoCommonDir,
        superAgentHome: fix.homeDir,
        authTokenPath: fix.authTokenPath,
      })
      const roRead = await execWithSeatbelt({
        profile: roProfile,
        command: '/bin/cat',
        args: [join(fix.workspaceDir, 'README.md')],
      })
      assert.equal(roRead.code, 0, `${roMode} 应允许读取 workspaceDir`)
      const roWrite = await execWithSeatbelt({
        profile: roProfile,
        command: '/bin/sh',
        args: ['-c', `echo denied > "${join(fix.workspaceDir, `${roMode}.txt`)}"`],
      })
      assert.notEqual(roWrite.code, 0, `${roMode} 下写入 workspaceDir 必须被内核拦截`)
      const roAuth = await execWithSeatbelt({
        profile: roProfile,
        command: '/bin/cat',
        args: [fix.authTokenPath],
      })
      assert.notEqual(roAuth.code, 0, `${roMode} 下读取 auth.token 必须被内核拦截`)
    }
    const hostGuard = buildCodexHostGuardProfile({
      superAgentHome: fix.homeDir,
      authTokenPath: fix.authTokenPath,
    })
    const hostGuardReadAuth = await execWithSeatbelt({
      profile: {
        accessMode: 'write',
        workspaceDir: fix.workspaceDir,
        repoCommonDir: fix.repoCommonDir,
        superAgentHome: hostGuard.superAgentHome,
        authTokenPath: hostGuard.authTokenPath,
        workerTokenPath: null,
        writableRoots: [],
        profileText: hostGuard.profileText,
      },
      command: '/bin/cat',
      args: [fix.authTokenPath],
    })
    assert.notEqual(hostGuardReadAuth.code, 0, '宿主级 Seatbelt 守卫策略必须拦截受管进程树读取 auth.token')
    assert.match(hostGuardReadAuth.stderr, /Operation not permitted/i)

    const hostGuardWriteTokenDir = await execWithSeatbelt({
      profile: {
        accessMode: 'write',
        workspaceDir: fix.workspaceDir,
        repoCommonDir: fix.repoCommonDir,
        superAgentHome: hostGuard.superAgentHome,
        authTokenPath: hostGuard.authTokenPath,
        workerTokenPath: null,
        writableRoots: [],
        profileText: hostGuard.profileText,
      },
      command: '/bin/sh',
      args: ['-c', `echo bad > "${join(fix.homeDir, 'worker-tokens', 'forged.token')}"`],
    })
    assert.notEqual(hostGuardWriteTokenDir.code, 0, '宿主级 Seatbelt 守卫策略必须禁止写入 worker-tokens 目录')
  } finally {
    fix.cleanup()
  }
})

test('3. 真实短路径 Unix Socket JSON-RPC 全协议流转、MCP 断言拦截、SA_ASSIGNMENT_ID 真实子进程回收', async () => {
  const fix = makeTempFixture()
  const mockServer = await startMockCodexUnixServer({
    configuredMcpServers: ['github', 'cua-driver'],
    respectDisableOverrides: true,
  })

  const bridgedRequests: CodexApprovalBridgeRequest[] = []
  const adapter = new CodexAppServerAdapter({
    codexSocketPath: mockServer.socketPath,
    superAgentHome: fix.homeDir,
    authTokenPath: fix.authTokenPath,
    autoSpawn: false,
    discoverConfigMcpServers: false,
    attentionBridge: async req => {
      bridgedRequests.push(req)
      if (req.method === 'item/tool/requestUserInput') {
        return { allow: true, answers: { q1: ['confirm-option-a'] } }
      }
      return { allow: req.prompt.includes('curl') }
    },
  })

  const roleModel: RoleModel = {
    provider: 'custom-provider',
    model: 'test-model-alias',
    reasoningEffort: 'high',
  }

  const launchCtx: LaunchContext = {
    ticketId: 'T-01',
    assignmentId: `asgn-codex-${process.pid}`,
    requirementsVersion: 1,
    generation: 1,
    launchAttemptId: 'attempt-1',
    role: 'worker',
    accessMode: 'write',
    repoCommonDir: fix.repoCommonDir,
    workspaceDir: fix.workspaceDir,
    instructions: '实现并验证目标模块',
    workerMcpUrl: 'http://127.0.0.1:43123/mcp/worker',
    workerTokenPath: fix.workerTokenPath,
  }

  let taggedChild: ReturnType<typeof spawn> | null = null
  try {
    const handle = await adapter.startAssignment(launchCtx, roleModel)
    assert.equal(handle.adapter, 'codex-app-server')
    assert.equal(handle.assignmentId, launchCtx.assignmentId)
    assert.equal(handle.hostSessionId, 'thr_1_test')
    assert.equal(handle.hostTurnId, 'turn_1_test')
    assert.equal(adapter.getResumeCommand(handle), 'codex resume thr_1_test')

    const initCall = mockServer.calls.find(c => c.method === 'initialize')
    assert.ok(initCall, '必须发送 initialize 握手')
    assert.equal((initCall.params.capabilities as Record<string, unknown>).experimentalApi, true)
    assert.ok(
      mockServer.notificationsReceived.some(n => n.method === 'initialized'),
      'initialize 后必须发送 initialized 通知',
    )

    const threadStart = mockServer.calls.find(c => c.method === 'thread/start')
    assert.ok(threadStart, '必须发送 thread/start')
    assert.match(String(threadStart.params.developerInstructions), /requirementsVersion=1/)
    assert.equal(threadStart.params.model, 'test-model-alias')
    assert.equal(threadStart.params.modelProvider, 'custom-provider')
    assert.equal(threadStart.params.sandbox, 'workspace-write')
    assert.equal(threadStart.params.approvalPolicy, 'never')
    const cfg = threadStart.params.config as Record<string, unknown>
    assert.equal(cfg['mcp_servers.github.enabled'], false)
    assert.equal(cfg['mcp_servers.cua-driver.enabled'], false)
    assert.equal(cfg['mcp_servers.super-agent-worker.enabled'], true)
    assert.equal(cfg['mcp_servers.super-agent-worker.command'], process.execPath)
    assert.equal(cfg['mcp_servers.super-agent-worker.env.SA_WORKER_TOKEN_PATH'], fix.workerTokenPath)
    assert.equal(cfg['shell_environment_policy.set.SA_ASSIGNMENT_ID'], launchCtx.assignmentId)
    assert.equal(cfg['shell_environment_policy.set.SA_WORKER_TOKEN_PATH'], fix.workerTokenPath)
    assert.equal(
      JSON.stringify(threadStart.params).includes('ephemeral-worker-token-self'),
      false,
      '严禁在协议参数中直接明文传递 worker token 内容',
    )
    assert.equal(cfg.default_permissions, 'sa_worker')
    const perm = (cfg.permissions as Record<string, Record<string, unknown>>).sa_worker
    const fsPerms = perm.filesystem as Record<string, string>
    assert.equal(fsPerms[canonicalizeSandboxPath(fix.authTokenPath, 'authTokenPath')], 'none')
    assert.equal(fsPerms[canonicalizeSandboxPath(fix.workspaceDir, 'workspaceDir')], 'write')
    assert.deepEqual(perm.network, { enabled: false })

    const mcpListCalls = mockServer.calls.filter(c => c.method === 'mcpServerStatus/list')
    assert.ok(mcpListCalls.length >= 2, '应分页拉取全部 mcpServerStatus/list 结果并断言')

    const turnStart = mockServer.calls.find(c => c.method === 'turn/start')
    assert.ok(turnStart, '必须发送 turn/start')
    assert.equal(turnStart.params.threadId, handle.hostSessionId)
    assert.equal(turnStart.params.effort, 'high')
    assert.deepEqual(turnStart.params.input, [{ type: 'text', text: launchCtx.instructions, text_elements: [] }])
    assert.equal(turnStart.params.approvalPolicy, 'never')
    assert.equal((turnStart.params.sandboxPolicy as Record<string, unknown>).type, 'workspaceWrite')
    assert.equal((turnStart.params.sandboxPolicy as Record<string, unknown>).excludeTmpdirEnvVar, false)

    const ack = await adapter.deliverInput(handle, [{
      id: 'in-1',
      attemptId: 'att-steer-1',
      kind: 'follow',
      text: '补充边界测试',
      ref: 'event:follow-1',
      requirementsVersion: 2,
    }])
    assert.equal(ack.accepted, true)
    assert.equal(ack.attemptId, 'att-steer-1')
    assert.equal(ack.hostTurnId, 'turn_1_test')
    const steerCall = mockServer.calls.find(c => c.method === 'turn/steer')
    assert.ok(steerCall, '活跃轮次投递输入必须调用 turn/steer')
    assert.equal(steerCall.params.expectedTurnId, 'turn_1_test')
    assert.match(JSON.stringify(steerCall.params.input), /requirementsVersion=2/)

    mockServer.expireActiveTurnSilently(handle.hostSessionId)
    const fallbackAck = await adapter.deliverInput(handle, [{
      id: 'in-2',
      attemptId: 'att-fallback-1',
      kind: 'follow',
      text: '轮次刚结束时的竞态增量输入',
      ref: 'event:follow-2',
      requirementsVersion: 3,
    }])
    assert.equal(fallbackAck.accepted, true, 'turn/steer 因轮次结束被拒时应自动回退 turn/start')
    assert.equal(fallbackAck.attemptId, 'att-fallback-1')
    assert.equal(fallbackAck.hostTurnId, 'turn_2_test')
    const turnStarts = mockServer.calls.filter(c => c.method === 'turn/start')
    assert.equal(turnStarts.length, 2, '回退路径应发起第二次 turn/start')

    const late = await mockServer.sendServerRequest('item/commandExecution/requestApproval', {
      threadId:handle.hostSessionId, turnId:handle.hostTurnId, command:'npm test',
    })
    assert.deepEqual(late, {decision:'decline'})
    assert.equal(bridgedRequests.length, 0)
    const autoAllowResp = await mockServer.sendServerRequest('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId: handle.hostSessionId,
      turnId: fallbackAck.hostTurnId,
      itemId: 'item-cmd-auto',
      startedAtMs: Date.now(),
      environmentId: null,
      command: 'npm test',
      cwd: fix.workspaceDir,
    })
    assert.deepEqual(autoAllowResp, { decision: 'accept' })
    assert.equal(bridgedRequests.length, 0)

    const allowResp = await mockServer.sendServerRequest('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId: handle.hostSessionId,
      turnId: fallbackAck.hostTurnId,
      itemId: 'item-cmd-1',
      startedAtMs: Date.now(),
      environmentId: null,
      command: 'curl https://example.com',
      cwd: fix.workspaceDir,
    })
    assert.deepEqual(allowResp, { decision: 'accept' })

    const denyResp = await mockServer.sendServerRequest('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId: handle.hostSessionId,
      turnId: fallbackAck.hostTurnId,
      itemId: 'item-cmd-2',
      startedAtMs: Date.now(),
      environmentId: null,
      command: 'rm -rf /tmp/forbidden',
      cwd: fix.workspaceDir,
    })
    assert.deepEqual(denyResp, { decision: 'decline' })

    const userInputResp = await mockServer.sendServerRequest('item/tool/requestUserInput', {
      threadId: handle.hostSessionId,
      turnId: fallbackAck.hostTurnId,
      itemId: 'item-ask-1',
      questions: [{ id: 'q1', header: '选择策略', question: '选择构建方案？', isOther: false, isSecret: false, options: null }],
      isBlocking: true,
      autoResolutionMs: null,
    })
    assert.deepEqual(userInputResp, { answers: { q1: { answers: ['confirm-option-a'] } } })
    assert.equal(bridgedRequests.length, 3)

    taggedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      env: { ...process.env, SA_ASSIGNMENT_ID: launchCtx.assignmentId },
      stdio: 'ignore',
    })
    assert.ok(taggedChild.pid && taggedChild.pid > 0)
    await new Promise(resolve => setTimeout(resolve, 250))

    const discoveredPids = findAssignmentProcessIds(launchCtx.assignmentId)
    assert.ok(discoveredPids.includes(taggedChild.pid), `ps eww 应发现带 SA_ASSIGNMENT_ID 的真实子进程 ${taggedChild.pid}`)

    const busyQuiescence = await adapter.confirmQuiescence(handle)
    assert.equal(busyQuiescence.quiescent, false)
    assert.ok(busyQuiescence.remainingPids?.includes(taggedChild.pid))

    await adapter.requestStop(handle, 'user_cancel')
    const interruptCall = mockServer.calls.find(c => c.method === 'turn/interrupt')
    assert.ok(interruptCall, 'requestStop 必须调用 turn/interrupt')
    assert.deepEqual(interruptCall.params, { threadId: handle.hostSessionId, turnId: fallbackAck.hostTurnId })

    const afterStopQuiescence = await adapter.confirmQuiescence(handle)
    assert.equal(afterStopQuiescence.quiescent, true, `停止并清理子进程后应确认静默: ${JSON.stringify(afterStopQuiescence)}`)
    assert.deepEqual(afterStopQuiescence.remainingPids, [])
    assert.equal(findAssignmentProcessIds(launchCtx.assignmentId).length, 0)
  } finally {
    if (taggedChild && taggedChild.exitCode === null) {
      try { taggedChild.kill('SIGKILL') } catch {}
    }
    await adapter.close()
    await mockServer.close()
    fix.cleanup()
  }
})

test('4. 外部可写 MCP 未禁用时 mcpServerStatus/list 断言必须阻断启动并禁止调用 turn/start', async () => {
  const fix = makeTempFixture()
  const mockServer = await startMockCodexUnixServer({
    configuredMcpServers: ['github'],
    respectDisableOverrides: false,
  })
  const adapter = new CodexAppServerAdapter({
    codexSocketPath: mockServer.socketPath,
    superAgentHome: fix.homeDir,
    authTokenPath: fix.authTokenPath,
    autoSpawn: false,
    discoverConfigMcpServers: false,
  })

  try {
    await assert.rejects(
      () => adapter.startAssignment({
        ticketId: 'T-02',
        assignmentId: 'asgn-mcp-leak',
        generation: 1,
        launchAttemptId: 'att-leak',
        role: 'worker',
        accessMode: 'live_read',
        repoCommonDir: fix.repoCommonDir,
        workspaceDir: fix.workspaceDir,
        instructions: '只读排查',
        workerMcpUrl: 'http://127.0.0.1:43123/mcp/worker',
        workerTokenPath: fix.workerTokenPath,
      }, { model: null }),
      /外部可写 MCP 未禁用.*github/,
    )
    assert.equal(
      mockServer.calls.some(c => c.method === 'turn/start'),
      false,
      '断言失败后绝不能启动 turn/start',
    )
  } finally {
    await adapter.close()
    await mockServer.close()
    fix.cleanup()
  }
})

test('5. 与 Domain 集成：codex-cli 池派单、原生审批桥接落盘 sa_attention、静默确权与完工', async () => {
  const fix = makeTempFixture()
  const mockServer = await startMockCodexUnixServer({
    configuredMcpServers: ['github', 'cua-driver'],
    respectDisableOverrides: true,
  })

  const domain = new Domain({
    dbPath: join(fix.homeDir, 'state.sqlite'),
    settings: DEFAULT_HOST_ROUTING_SETTINGS,
    tokenDir: join(fix.homeDir, 'worker-tokens'),
  })

  const adapter = new CodexAppServerAdapter({
    codexSocketPath: mockServer.socketPath,
    superAgentHome: fix.homeDir,
    authTokenPath: fix.authTokenPath,
    autoSpawn: false,
    discoverConfigMcpServers: false,
    attentionBridge: async req => {
      const attention = domain.raiseAttention({
        id: req.ticketId,
        assignmentId: req.assignmentId,
        generation: req.generation,
        kind: req.kind,
        prompt: req.prompt,
        options: req.options,
        dirtyWorktree: false,
      })
      assert.equal(attention.status, 'pending')
      domain.resolveAttention({opId:'native-approval',attentionId:attention.id,native:true,allow:true})
      return { allow: true }
    },
  })

  try {
    const [ticket] = domain.submit({
      opId: 'op-codex-domain-1',
      workspace: fix.workspaceDir,
      repoCommonDir: fix.repoCommonDir,
      message: '在 codex-cli 池执行集成测试',
      channel: { surface: 'codex-cli', clientSessionId: 'codex-term-1' },
      tasks: [{ title: 'Codex 集成', instructions: '运行验证并回报', mode: 'live_read', role: 'worker' }],
    })
    assert.ok(ticket)

    const summary = await domain.dispatchTick({ 'codex-app-server': adapter })
    assert.deepEqual(summary.launched, [ticket.id])
    const running = domain.get(ticket.id)!
    assert.equal(running.status, 'running')
    assert.equal(running.threadId, 'thr_1_test')
    assert.equal(adapter.getResumeCommand({ hostSessionId: running.threadId! }), 'codex resume thr_1_test')

    const approvalResp = await mockServer.sendServerRequest('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId: running.threadId,
      turnId: running.turnId,
      itemId: 'item-domain-1',
      startedAtMs: Date.now(),
      environmentId: null,
      command: 'git status',
      cwd: fix.workspaceDir,
    })
    assert.deepEqual(approvalResp, { decision: 'accept' })

    const persistedAttention = domain.store.listAttentions(ticket.id)[0]
    assert.ok(persistedAttention, '原生审批请求应桥接并持久化到 sa_attention 表')
    assert.equal(persistedAttention.kind, 'approval')
    assert.equal(persistedAttention.status, 'resolved')
    assert.equal(domain.get(ticket.id)?.generation,running.generation)
    assert.match(persistedAttention.prompt, /git status/)

    mockServer.sendNotification('turn/completed', {
      threadId: running.threadId,
      turn: { id: running.turnId, status: 'completed' },
    })

    const completed = await domain.verifyAndComplete(ticket.id, {
      assignmentId: running.assignmentId!,
      generation: running.generation,
      requirementsVersion: running.requirementsVersion,
      turnId: running.turnId,
      summary: 'Codex Worker 已完成验证',
      accepted: true,
    }, { 'codex-app-server': adapter })
    assert.equal(completed.status, 'completed')
  } finally {
    await adapter.close()
    await mockServer.close()
    domain.close()
    fix.cleanup()
  }
})

test('6. 真实 codex app-server 短路径 Unix Socket 托管握手与外部 MCP/插件禁用', async () => {
  const dir = mkdtempSync(join('/tmp', 'sa-rc-'))
  const codexHome = join(dir, 'codex-home')
  const saHome = join(dir, 'sa-home')
  const sockPath = join(dir, 'codex.sock')
  mkdirSync(codexHome, { recursive: true, mode: 0o700 })
  mkdirSync(saHome, { recursive: true, mode: 0o700 })
  writeFileSync(join(saHome, 'auth.token'), 'host-guard-secret-token\n', { mode: 0o600 })
  writeFileSync(
    join(codexHome, 'config.toml'),
    '[mcp_servers.fake_writable]\ncommand = "/usr/bin/false"\n',
    { mode: 0o600 },
  )

  const adapter = new CodexAppServerAdapter({
    codexSocketPath: sockPath,
    superAgentHome: saHome,
    codexHome,
    autoSpawn: true,
  })
  try {
    await adapter.ensureConnected()
    assert.ok(adapter.serverInfo, '应收到真实 codex app-server 的 initialize 响应')
    assert.equal(adapter.serverInfo.platformFamily, 'unix')
    assert.equal(adapter.serverInfo.platformOs, 'macos')
    await adapter.assertExternalWritableMcpDisabled()
    const statuses = await adapter.listMcpServerStatuses()
    const fake = statuses.find(item => item.name === 'fake_writable')
    assert.ok(!fake || Object.keys(fake.tools).length === 0, 'fake_writable 外部 MCP 必须已被禁用')
    assert.equal(statuses.some(item => item.name === 'cua_repl'), false, '受管实例必须禁用插件注入的 cua_repl')
  } finally {
    await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('7. Codex Token 用量通知持久化、worker-mcp-bridge stdio 转发及异步静默防死锁', async () => {
  const dir = mkdtempSync(join('/tmp', 'sa-codex-tok-'))
  const homeDir = join(dir, 'sa-home')
  const workspaceDir = join(dir, 'repo')
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  mkdirSync(workspaceDir, { recursive: true })
  const paths = resolvePaths({ homeDir })
  const mockServer = await startMockCodexUnixServer({
    initialMcpStatuses: [{ name: 'super-agent-worker', runtimeStatus: 'connected', tools: {} }],
  })
  let onUsage: (assignmentId: string, generation: number, usage: NonNullable<import('../src/contracts.ts').TokenUsageSummary>) => void = () => {}
  const codexAdapter = new CodexAppServerAdapter({
    codexSocketPath: mockServer.socketPath,
    superAgentHome: homeDir,
    autoSpawn: false,
    discoverConfigMcpServers: false,
    quiescencePollMs: 25,
    quiescenceTimeoutMs: 70,
    onTokenUsage: (assignmentId, generation, usage) => onUsage(assignmentId, generation, usage),
  })
  const coordinator = new CoordinatorServer({
    paths,
    adapters: { 'codex-app-server': codexAdapter },
    settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, defaultSurface: 'codex-cli' },
    coalesceMs: 30,
  })
  onUsage = (assignmentId, generation, usage) => {
    coordinator.domain.recordTokenUsage(assignmentId, generation, usage)
  }
  await coordinator.start()

  try {
    const [ticket] = coordinator.domain.submit({
      opId: 'op-codex-tok-1',
      workspace: workspaceDir,
      message: '验证 Codex Token 用量与 stdio 桥接',
      channel: { surface: 'codex-cli', clientSessionId: 'cli-tok' },
      tasks: [{ title: 'Codex Token', instructions: '读取第一行并上报', mode: 'live_read', role: 'worker' }],
    })
    await coordinator.runDispatchTick()
    const running = coordinator.domain.get(ticket!.id)!
    assert.equal(running.status, 'running')

    mockServer.sendNotification('thread/tokenUsage/updated', {
      threadId: running.threadId,
      turnId: running.turnId,
      tokenUsage: {
        total: {
          totalTokens: 1500,
          inputTokens: 1000,
          cachedInputTokens: 400,
          cacheWriteInputTokens: 0,
          outputTokens: 500,
          reasoningOutputTokens: 120,
        },
        last: {
          totalTokens: 1500,
          inputTokens: 1000,
          cachedInputTokens: 400,
          cacheWriteInputTokens: 0,
          outputTokens: 500,
          reasoningOutputTokens: 120,
        },
        modelContextWindow: 258400,
      },
    })

    const waitDeadline = Date.now() + 2000
    while (Date.now() < waitDeadline && !coordinator.domain.get(ticket!.id)?.tokenUsage) {
      await new Promise(r => setTimeout(r, 20))
    }
    const withUsage = coordinator.domain.get(ticket!.id)!
    assert.equal(withUsage.tokenUsage?.totalTokens, 1500)
    assert.equal(withUsage.tokenUsage?.cachedInputTokens, 400)
    assert.equal(withUsage.tokenUsage?.reasoningOutputTokens, 120)
    assert.equal(withUsage.tokenUsage?.modelContextWindow, 258400)
    assert.equal(withUsage.tokenUsage?.source, 'codex-app-server')

    const bridgePath = resolve(process.cwd(), 'bin/worker-mcp-bridge.mjs')
    const tokenPath = coordinator.domain.workerTokenPathFor(ticket!.id, running.assignmentId!, running.generation)
    const bridge = spawn(process.execPath, [bridgePath], {
      env: {
        ...process.env,
        SA_WORKER_MCP_URL: coordinator.workerMcpUrl,
        SA_WORKER_TOKEN_PATH: tokenPath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const bridgeLines: string[] = []
    let stdoutBuf = ''
    bridge.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      let nl = stdoutBuf.indexOf('\n')
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim()
        stdoutBuf = stdoutBuf.slice(nl + 1)
        if (line) bridgeLines.push(line)
        nl = stdoutBuf.indexOf('\n')
      }
    })
    const waitBridgeReply = async (rpcId: number) => {
      const dl = Date.now() + 3000
      while (Date.now() < dl) {
        const found = bridgeLines.find(line => JSON.parse(line).id === rpcId)
        if (found) return JSON.parse(found) as { result?: { structuredContent?: Record<string, unknown> }; error?: unknown }
        await new Promise(r => setTimeout(r, 20))
      }
      throw new Error(`bridge 响应超时: id=${rpcId}`)
    }

    bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`)
    await waitBridgeReply(1)
    bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`)

    bridge.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'sa_worker_report',
        arguments: { summary: '经 stdio 桥接成功上报', accepted: true },
      },
    })}\n`)
    const reportReply = await waitBridgeReply(2)
    assert.equal(reportReply.error, undefined)
    assert.equal(reportReply.result?.structuredContent?.status, 'verifying')

    await new Promise(resolve => setTimeout(resolve, 260))
    mockServer.sendNotification('turn/completed', {
      threadId: running.threadId,
      turn: { id: running.turnId, status: 'completed' },
    })
    await coordinator.waitForPendingVerifications()
    await coordinator.runWatchdogTick()
    await coordinator.waitForPendingVerifications()
    const completed = coordinator.domain.get(ticket!.id)!
    assert.equal(completed.status, 'completed')
    assert.equal(completed.tokenUsage?.totalTokens, 1500)

    bridge.stdin.end()
    await new Promise(resolveExit => bridge.once('exit', resolveExit))

    const [next] = coordinator.domain.submit({opId:'no-report',workspace:workspaceDir,
      channel:{surface:'codex-cli',clientSessionId:'cli-tok'},message:'missing callback',
      tasks:[{title:'read',instructions:'review',mode:'live_read',role:'worker',gitDeliveryMode:'local_only'}]})
    await coordinator.runDispatchTick()
    const missing=coordinator.domain.get(next!.id)!
    const fixtureHome = join(dir,'rollouts')
    mkdirSync(join(fixtureHome,'sessions'),{recursive:true})
    writeFileSync(join(fixtureHome,'sessions','rollout-mock-'+missing.threadId+'.jsonl'),[
      JSON.stringify({type:'session_meta',payload:{id:missing.threadId}}),
      JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:missing.turnId,last_agent_message:'recovered'}}),
    ].join('\n'))
    const savedHome=process.env.CODEX_HOME
    try {
      process.env.CODEX_HOME=fixtureHome
      await coordinator.runWatchdogTick()
      assert.equal(coordinator.domain.get(missing.id)?.status,'running','活跃执行不能提前放行')
      mockServer.sendNotification('turn/completed',{threadId:missing.threadId,turn:{id:missing.turnId,status:'completed'}})
      await coordinator.runWatchdogTick()
      await coordinator.runWatchdogTick()
      await coordinator.waitForPendingVerifications()
      assert.equal(coordinator.domain.get(missing.id)?.status,'completed')
      assert.equal(coordinator.domain.get(missing.id)?.summary,'recovered')
      assert.equal(coordinator.domain.store.listOutbox().filter(m=>m.text==='recovered').length,1)
      assert.equal(coordinator.domain.store.listLeases().length,0)
    } finally {
      if (savedHome === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME=savedHome
    }
  } finally {
    await codexAdapter.close()
    await coordinator.stop()
    await mockServer.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('8. 仅对已配置 mcp_servers 下发禁用覆盖，不为运行时插件 MCP 生成无效 transport 覆盖', async () => {
  const fix = makeTempFixture()
  const mockServer = await startMockCodexUnixServer({
    configuredMcpServers: ['github'],
    initialMcpStatuses: [
      {
        name: 'github',
        runtimeStatus: 'connected',
        tools: { create_issue: { name: 'create_issue' } },
      },
      {
        name: 'codex_app',
        runtimeStatus: 'notStarted',
        tools: {},
      },
    ],
    respectDisableOverrides: true,
  })
  const adapter = new CodexAppServerAdapter({
    codexSocketPath: mockServer.socketPath,
    superAgentHome: fix.homeDir,
    authTokenPath: fix.authTokenPath,
    autoSpawn: false,
    discoverConfigMcpServers: false,
  })

  try {
    await adapter.startAssignment({
      ticketId: 'T-08',
      assignmentId: 'asgn-plugin-mcp-override',
      generation: 1,
      launchAttemptId: 'att-plugin-mcp',
      role: 'worker',
      accessMode: 'live_read',
      repoCommonDir: fix.repoCommonDir,
      workspaceDir: fix.workspaceDir,
      instructions: '验证运行时插件 MCP 不触发无效覆盖',
      workerMcpUrl: 'http://127.0.0.1:43123/mcp/worker',
      workerTokenPath: fix.workerTokenPath,
    }, { model: null })

    const threadStart = mockServer.calls.find(c => c.method === 'thread/start')
    assert.ok(threadStart, '必须发送 thread/start')
    const cfg = threadStart.params.config as Record<string, unknown>
    assert.equal(cfg['mcp_servers.github.enabled'], false)
    assert.equal(cfg['mcp_servers.codex_app.enabled'], undefined)
  } finally {
    await adapter.close()
    await mockServer.close()
    fix.cleanup()
  }
})

test('9. 支持 mcpServer/elicitation/request 协议并自动放行受权 super-agent-worker 回调面', async () => {
  const fix = makeTempFixture()
  const mockServer = await startMockCodexUnixServer({
    configuredMcpServers: [],
    initialMcpStatuses: [{ name: 'super-agent-worker', runtimeStatus: 'connected', tools: {} }],
  })
  const adapter = new CodexAppServerAdapter({
    codexSocketPath: mockServer.socketPath,
    superAgentHome: fix.homeDir,
    authTokenPath: fix.authTokenPath,
    autoSpawn: false,
    discoverConfigMcpServers: false,
  })

  try {
    const handle = await adapter.startAssignment({
      ticketId: 'T-09',
      assignmentId: 'asgn-mcp-elicitation',
      generation: 1,
      launchAttemptId: 'att-mcp-elicitation',
      role: 'worker',
      accessMode: 'live_read',
      repoCommonDir: fix.repoCommonDir,
      workspaceDir: fix.workspaceDir,
      instructions: '验证 Worker MCP 回调面自主上报不被阻塞',
      workerMcpUrl: 'http://127.0.0.1:43123/mcp/worker',
      workerTokenPath: fix.workerTokenPath,
    }, { model: null })

    const allowedResp = await mockServer.sendServerRequest('mcpServer/elicitation/request', {
      threadId: handle.hostSessionId,
      turnId: handle.hostTurnId,
      serverName: 'super-agent-worker',
      environmentId: null,
      mode: 'form',
      _meta: { codex_approval_kind: 'mcp_tool_call' },
      message: 'Allow super-agent-worker?',
      requestedSchema: { type: 'object', properties: {} },
    })
    assert.deepEqual(allowedResp, { action: 'accept', content: {}, _meta: null })

    const externalResp = await mockServer.sendServerRequest('mcpServer/elicitation/request', {
      threadId: handle.hostSessionId,
      turnId: handle.hostTurnId,
      serverName: 'external-untrusted',
      environmentId: null,
      mode: 'form',
      _meta: { codex_approval_kind: 'mcp_tool_call' },
      message: 'Allow external-untrusted?',
      requestedSchema: { type: 'object', properties: {} },
    })
    assert.deepEqual(externalResp, { action: 'decline', content: null, _meta: null })
  } finally {
    await adapter.close()
    await mockServer.close()
    fix.cleanup()
  }
})

test('Codex 缺少连接或丢失线程时不能确认静默', async () => {
  const fix = makeTempFixture()
  const mock = await startMockCodexUnixServer()
  const adapter = new CodexAppServerAdapter({
    codexSocketPath:mock.socketPath, superAgentHome:fix.homeDir, autoSpawn:false, processScanner:()=>[],
  })
  const handle = {adapter:'codex-app-server' as const, assignmentId:'a', generation:1, hostSessionId:'missing', hostTurnId:'t'}
  try {
    const lost = await adapter.probeQuiescenceOnce(handle)
    assert.equal(lost.quiescent, false)
    assert.equal(lost.unknown, true)
    await adapter.ensureConnected()
    const missing=await adapter.confirmQuiescence(handle)
    assert.equal(missing.quiescent,false)
    assert.equal(missing.unknown,true)
  } finally {
    await adapter.close()
    await mock.close()
    fix.cleanup()
  }
})

test('Codex 拒绝追加且旧轮仍在执行时不另启一轮，中断请求的确认不等于静默', async () => {
  const fix = makeTempFixture()
  const mock = await startMockCodexUnixServer({interruptOnlyAcknowledged:true, rejectSteer:true})
  const ready = Promise.withResolvers<CodexApprovalBridgeRequest>()
  const selection = Promise.withResolvers<{allow:boolean}>()
  const adapter = new CodexAppServerAdapter({
    codexSocketPath:mock.socketPath, superAgentHome:fix.homeDir, autoSpawn:false,
    processScanner:()=>[], discoverConfigMcpServers:false,
    attentionBridge: request => {
      ready.resolve(request)
      return selection.promise
    },
  })
  try {
    const handle = await adapter.startAssignment({
      ticketId:'T-15', assignmentId:'turn-test', generation:1, launchAttemptId:'t',
      role:'worker',accessMode:'live_read',workspaceDir:fix.workspaceDir,repoCommonDir:fix.repoCommonDir,
      workerMcpUrl:'http://127.0.0.1:43123/mcp/worker',workerTokenPath:fix.workerTokenPath,instructions:'inspect',
    },{model:null})
    const ack = await adapter.deliverInput(handle, [{
      id:'i', attemptId:'a', kind:'follow', text:'new', ref:'event:1', requirementsVersion:2,
    }])
    assert.equal(ack.accepted,false)
    assert.equal(mock.calls.filter(call => call.method === 'turn/start').length,1)
    const response = mock.sendServerRequest('item/commandExecution/requestApproval', {
      threadId:handle.hostSessionId,turnId:handle.hostTurnId,command:'git status',
    })
    const request = await ready.promise
    assert.equal(request.signal?.aborted,false)
    await adapter.requestStop(handle,'cancel')
    assert.equal(request.signal?.aborted,true)
    selection.resolve({allow:true})
    assert.deepEqual(await response,{decision:'cancel'})
    assert.equal((await adapter.probeQuiescenceOnce(handle)).quiescent,false)
    mock.expireActiveTurnSilently(handle.hostSessionId)
    assert.equal((await adapter.confirmQuiescence(handle)).quiescent,true)
  } finally {
    selection.resolve({allow:false})
    await adapter.close()
    await mock.close()
    fix.cleanup()
  }
})

test('Codex 断线撤回尚未回答的原生请求，迟答不再生效', {timeout:3000}, async () => {
  const fix = makeTempFixture()
  const mock = await startMockCodexUnixServer()
  const ready = Promise.withResolvers<AbortSignal>()
  const answer = Promise.withResolvers<{ allow: boolean }>()
  const adapter = new CodexAppServerAdapter({
    codexSocketPath: mock.socketPath,
    superAgentHome: fix.homeDir,
    autoSpawn: false,
    processScanner: () => [],
    discoverConfigMcpServers: false,
    attentionBridge: request => {
      if (request.signal) ready.resolve(request.signal)
      return answer.promise
    },
  })
  try {
    const handle = await adapter.startAssignment({
      ticketId: 'T-16', assignmentId: 'disconnect-test', generation: 1, launchAttemptId: 't',
      role: 'worker', accessMode: 'live_read', workspaceDir: fix.workspaceDir, repoCommonDir: fix.repoCommonDir,
      workerMcpUrl: 'http://127.0.0.1:43123/mcp/worker', workerTokenPath: fix.workerTokenPath, instructions: 'inspect',
    }, { model: null })
    let answered = false
    void mock.sendServerRequest('item/commandExecution/requestApproval', {
      threadId: handle.hostSessionId, turnId: handle.hostTurnId, command: 'git status',
    }).then(() => { answered = true })
    const signal = await ready.promise
    assert.equal(signal.aborted, false)
    const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    mock.disconnect()
    await aborted
    assert.equal((await adapter.probeQuiescenceOnce(handle)).unknown, true)
    await adapter.ensureConnected()
    answer.resolve({ allow: true })
    assert.equal((await adapter.probeQuiescenceOnce(handle)).quiescent, false)
    assert.equal(answered, false)
  } finally {
    answer.resolve({ allow: false })
    await adapter.close()
    await mock.close()
    fix.cleanup()
  }
})

test('Coordinator 经原生 Codex 请求和 sa_resolve_attention 转答批准与拒绝，断线后旧请求过期', {timeout: 6000}, async () => {
  const fix = makeTempFixture()
  const mock = await startMockCodexUnixServer()
  const adapter = new CodexAppServerAdapter({
    codexSocketPath: mock.socketPath,
    superAgentHome: fix.homeDir,
    autoSpawn: false,
    processScanner: () => [],
    discoverConfigMcpServers: false,
  })
  const paths = resolvePaths({ homeDir: fix.homeDir })
  const coordinator = new CoordinatorServer({
    paths, adapters: { 'codex-app-server': adapter }, port: 0, watchdogIntervalMs: null,
    settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, defaultSurface: 'codex-cli' },
  })
  const channel = { surface: 'codex-cli' as const, clientSessionId: 'native-approval' }
  try {
    const port = await coordinator.start()
    const {domain} = coordinator
    const [ticket] = domain.submit({
      opId: 'native-submit', workspace: fix.workspaceDir, message: 'request approval', channel,
      tasks: [{title: 'native', instructions: 'read', mode: 'live_read', role: 'worker'}],
    })
    await coordinator.runDispatchTick()
    const first = domain.get(ticket!.id)!
    assert.equal(first.status, 'running')
    assert.equal(adapter.hasExplicitAttentionBridge(), true)
    const post = (method: string, params: Record<string, unknown>, sid?: string) => fetch(
      'http://127.0.0.1:' + port + '/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + coordinator.authToken,
          ...(sid ? {'Mcp-Session-Id': sid} : {}) },
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
      },
    )
    const session = (await post('initialize', {})).headers.get('mcp-session-id')!
    const resolveAttention = async (attentionId: string, allow: boolean) => {
      const response = await post('tools/call', {
        name: 'sa_resolve_attention',
        arguments: { ...channel, workspace: fix.workspaceDir, attentionId, allow, opId: 'decision-' + attentionId },
      }, session)
      return await response.json() as {error?: {message:string}}
    }
    const request = () => mock.sendServerRequest('item/commandExecution/requestApproval', {
      threadId: first.threadId, turnId: first.turnId, itemId: 'cmd', command: 'git status',
    })
    const pending = async () => {
      for (let i=0; i<100; i++) {
        const attention=domain.store.getPendingAttentionForTicket(first.id)
        if (attention) return attention
        await new Promise(done=>setTimeout(done,10))
      }
      assert.fail('未收到原生请求对应的 Attention')
    }
    for (const allow of [true, false]) {
      const response = request()
      const attention = await pending()
      assert.equal(attention.assignmentId,first.assignmentId)
      assert.equal(domain.get(first.id)?.status,'waiting')
      assert.equal((await resolveAttention(attention.id,allow)).error, undefined)
      assert.deepEqual(await response,{decision: allow ? 'accept' : 'decline'})
      assert.equal(domain.get(first.id)?.generation,first.generation)
      assert.equal(domain.get(first.id)?.status,'running')
      assert.equal(domain.pendingInputs(first.id).length,0)
    }
    void request()
    const stale = await pending()
    mock.disconnect()
    for (let i=0; i<100 && domain.store.getAttention(stale.id)?.status === 'pending'; i++) {
      await new Promise(done=>setTimeout(done,10))
    }
    assert.equal(domain.store.getAttention(stale.id)?.status,'expired')
    assert.ok((await resolveAttention(stale.id,true)).error)
    assert.equal(mock.calls.filter(x=>x.method==='turn/start').length,1)
  } finally {
    await coordinator.stop()
    await adapter.close()
    await mock.close()
    fix.cleanup()
  }
})
