import assert from 'node:assert/strict'
import { execFile as execFileCb, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { WebSocketServer } from 'ws'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { CodexAppServerAdapter } from '../src/adapters/codex-app-server.ts'
import { buildCodexHostGuardProfile, buildSeatbeltProfile, execWithSeatbelt, SANDBOX_EXEC_PATH } from '../src/adapters/seatbelt.ts'
import { readCodexTurnCompletionEvidence } from '../src/codex-result.ts'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type QuiescenceState,
  type ReconcileAuditRecord,
  type WorkerHandle,
} from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { installHostHooks } from '../src/hooks-config.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import { linkChildTicket } from '../src/subtasks.ts'
import { evaluateAgyWorkerPermission } from '../src/workspace-guard.ts'
import { withFeatures } from './test-features.ts'

const execFileAsync = promisify(execFileCb)
const REPO_ROOT = resolve(import.meta.dirname, '..')
const CLI_BIN = join(REPO_ROOT, 'bin', 'super-agent.mjs')
const HOOK_BIN = join(REPO_ROOT, 'bin', 'auto-route-hook.mjs')
const TRUSTED_CLI_REAL = realpathSync(CLI_BIN)
const TRUSTED_NODE_PATH = resolve(process.execPath)

function makeClock(start = Date.parse('2026-12-18T08:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(++ms).toISOString(),
    nowMs: () => ms,
  }
}

async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  try {
    return await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeRollout(codexHome: string, threadId: string, lines: readonly (Record<string, unknown> | string)[]): string {
  const sessionsDir = join(codexHome, 'sessions', '2026', '12', '18')
  mkdirSync(sessionsDir, { recursive: true })
  const filePath = join(sessionsDir, `rollout-2026-12-18T08-00-00-${threadId}.jsonl`)
  const body = lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n'
  writeFileSync(filePath, body, 'utf8')
  return filePath
}

async function startMinimalCodexSocket(
  socketPath: string,
  threadReadHandler: (threadId: string) => Record<string, unknown>,
  options: { startThreadId?: string; startTurnId?: string } = {},
): Promise<{ disconnectAll: () => void; close: () => Promise<void> }> {
  const server = createServer()
  const wss = new WebSocketServer({ server })
  wss.on('connection', ws => {
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as { id?: number | string; method?: string; params?: Record<string, unknown> }
      if (msg.id === undefined) return
      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ id: msg.id, result: { userAgent: 'mock-codex' } }))
        return
      }
      if (msg.method === 'mcpServerStatus/list') {
        ws.send(JSON.stringify({ id: msg.id, result: { data: [] } }))
        return
      }
      if (msg.method === 'thread/start') {
        ws.send(JSON.stringify({ id: msg.id, result: { thread: { id: options.startThreadId ?? 'thr-mem-live' } } }))
        return
      }
      if (msg.method === 'turn/start') {
        ws.send(JSON.stringify({ id: msg.id, result: { turn: { id: options.startTurnId ?? 'turn-mem-1', status: 'inProgress' } } }))
        return
      }
      if (msg.method === 'thread/read') {
        const threadId = String(msg.params?.threadId ?? '')
        ws.send(JSON.stringify({ id: msg.id, result: { thread: threadReadHandler(threadId) } }))
        return
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }))
    })
  })
  await new Promise<void>((res, rej) => {
    server.once('error', rej)
    server.listen(socketPath, () => res())
  })
  return {
    disconnectAll: () => {
      for (const client of wss.clients) client.terminate()
    },
    close: async () => {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>(res => wss.close(() => res()))
      await new Promise<void>(res => server.close(() => res()))
    },
  }
}

async function startMockAgyAppServer(mode: { notFound?: boolean; runState?: string }) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += String(chunk) })
    req.on('end', () => {
      const parsed = body.trim() ? JSON.parse(body) as { conversationId?: string } : {}
      if (mode.notFound) {
        res.statusCode = 404
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ code: 'not_found', message: 'conversation not found' }))
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        conversation: {
          id: parsed.conversationId ?? 'conv-1',
          state: { runState: mode.runState ?? 'RUN_STATE_RUNNING' },
        },
      }))
    })
  })
  await new Promise<void>(res => server.listen(0, '127.0.0.1', () => res()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  return {
    endpoint: { address: `http://127.0.0.1:${addr.port}`, csrfToken: 'test-csrf' },
    close: async () => new Promise<void>(res => server.close(() => res())),
  }
}

async function mcpInit(
  port: number,
  authToken: string,
  headers: Record<string, string> = {},
): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(res.status, 200)
  const sid = res.headers.get('mcp-session-id')
  assert.ok(sid)
  return sid
}

async function mcpCallRaw(
  port: number,
  authToken: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ status: number; body: { error?: { message?: string }; result?: { structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> } } }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const body = await res.json() as { error?: { message?: string }; result?: { structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> } }
  return { status: res.status, body }
}

async function runCliSubprocess(
  args: readonly string[],
  homeDir: string,
  cwd?: string,
  extraEnv?: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, SUPER_AGENT_HOME: homeDir }
  delete env.SA_WORKER_HOST
  delete env.SA_ASSIGNMENT_ID
  delete env.SA_TICKET_ID
  delete env.CODEX_SANDBOX
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k]
      else env[k] = v
    }
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN, ...args, '--home', homeDir], {
      encoding: 'utf8',
      ...(cwd ? { cwd } : {}),
      env,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string }
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    }
  }
}

function runHookSubprocess(
  args: readonly string[],
  stdinObj: Record<string, unknown>,
  extraEnv?: Record<string, string | undefined>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.ANTIGRAVITY_LS_ADDRESS
    delete env.ANTIGRAVITY_CONVERSATION_ID
    delete env.TERM_PROGRAM
    delete env.SA_WORKER_HOST
    delete env.SA_ASSIGNMENT_ID
    delete env.SA_TICKET_ID
    if (extraEnv) {
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k]
        else env[k] = v
      }
    }
    const child = spawn(process.execPath, [HOOK_BIN, ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolvePromise({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify(stdinObj))
  })
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

test('P0.1-1 活跃执行保护: 活跃、扫描异常、内存会话、证据冲突与 PGID 执行端归属均禁止错误释租', async () => {
  await withTempDir('sa-p01-active-', async dir => {
    const codexHome = join(dir, 'codex-home')
    const saHome = join(dir, 'sa-home')
    const workspace = join(dir, 'repo')
    mkdirSync(codexHome, { recursive: true })
    mkdirSync(saHome, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    const okThread = 'thr-p01-done'
    writeRollout(codexHome, okThread, [
      { timestamp: '2026-12-18T08:00:00.000Z', type: 'session_meta', payload: { id: okThread } },
      { timestamp: '2026-12-18T08:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
      { timestamp: '2026-12-18T08:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done' } },
    ])
    const evDone = readCodexTurnCompletionEvidence(okThread, 'turn-1', codexHome)
    assert.equal(evDone.kind, 'completed')

    const conflictFixtures: Array<[string, readonly (Record<string, unknown> | string)[]]> = [
      ['thr-p01-wrong-meta', [
        { type: 'session_meta', payload: { id: 'thr-other' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
      ]],
      ['thr-p01-wrong-turn', [
        { type: 'session_meta', payload: { id: 'thr-p01-wrong-turn' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-other' } },
      ]],
      ['thr-p01-incomplete', [
        { type: 'session_meta', payload: { id: 'thr-p01-incomplete' } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
      ]],
      ['thr-p01-later-turn', [
        { type: 'session_meta', payload: { id: 'thr-p01-later-turn' } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2' } },
      ]],
      ['thr-p01-post-user', [
        { type: 'session_meta', payload: { id: 'thr-p01-post-user' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'follow up' } },
      ]],
      ['thr-p01-post-resp-user', [
        { type: 'session_meta', payload: { id: 'thr-p01-post-resp-user' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] } },
      ]],
      ['thr-p01-corrupt', [
        { type: 'session_meta', payload: { id: 'thr-p01-corrupt' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
        '{"type":"event_msg","payload":',
      ]],
    ]
    for (const [tid, lines] of conflictFixtures) {
      writeRollout(codexHome, tid, lines)
    }

    const sockDir = mkdtempSync('/tmp/sa-p01-act-')
    let sleeperPid: number | null = null
    try {
      const offlineAdapter = new CodexAppServerAdapter({
        superAgentHome: saHome,
        codexHome,
        codexSocketPath: join(sockDir, 'off1.sock'),
        autoSpawn: false,
        processScanner: () => [],
      })
      const okHandle: WorkerHandle = {
        adapter: 'codex-app-server',
        assignmentId: 'asgn-codex-offline',
        generation: 1,
        hostSessionId: okThread,
        hostTurnId: 'turn-1',
      }

      const qDefaultNoOffline = await offlineAdapter.probeQuiescenceOnce(okHandle)
      assert.equal(qDefaultNoOffline.quiescent, false)
      assert.equal(qDefaultNoOffline.unknown, true)

      const qOfflineAllowed = await offlineAdapter.probeQuiescenceOnce(okHandle, { allowOfflineHistory: true })
      assert.equal(qOfflineAllowed.quiescent, true)
      assert.equal(qOfflineAllowed.unknown, undefined)

      const throwingScannerAdapter = new CodexAppServerAdapter({
        superAgentHome: saHome,
        codexHome,
        codexSocketPath: join(sockDir, 'off-throw.sock'),
        autoSpawn: false,
        processScanner: () => { throw new Error('ps unavailable') },
      })
      const qOfflineScanErr = await throwingScannerAdapter.probeQuiescenceOnce(okHandle, { allowOfflineHistory: true })
      assert.equal(qOfflineScanErr.quiescent, false)
      assert.equal((qOfflineScanErr as { conflict?: boolean }).conflict, true)

      const sockPath = join(sockDir, 'live.sock')
      const memThread = 'thr-p01-mem-session'
      writeRollout(codexHome, memThread, [
        { type: 'session_meta', payload: { id: memThread } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-mem-1' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-mem-1', last_agent_message: 'done' } },
      ])
      const threadStates: Record<string, Record<string, unknown>> = {
        [okThread]: { id: okThread, status: { type: 'active' }, turns: [{ id: 'turn-1', status: 'inProgress' }] },
        [memThread]: { id: memThread, status: { type: 'notLoaded' }, turns: [] },
      }
      const mockSock = await startMinimalCodexSocket(sockPath, tid => threadStates[tid] ?? { id: tid, status: { type: 'notLoaded' }, turns: [] }, {
        startThreadId: memThread,
        startTurnId: 'turn-mem-1',
      })
      const activeThrowAdapter = new CodexAppServerAdapter({
        superAgentHome: saHome,
        codexHome,
        codexSocketPath: sockPath,
        autoSpawn: false,
        discoverConfigMcpServers: false,
        processScanner: () => { throw new Error('ps failed during active probe') },
      })
      const memSessionAdapter = new CodexAppServerAdapter({
        superAgentHome: saHome,
        codexHome,
        codexSocketPath: sockPath,
        autoSpawn: false,
        discoverConfigMcpServers: false,
        processScanner: () => [],
      })
      try {
        await activeThrowAdapter.ensureConnected()
        const qActiveDespiteScanThrow = await activeThrowAdapter.probeQuiescenceOnce(okHandle, { allowOfflineHistory: true })
        assert.equal(qActiveDespiteScanThrow.quiescent, false)
        assert.equal(qActiveDespiteScanThrow.unknown, undefined)

        const workerTok = join(dir, 'worker.tok')
        writeFileSync(workerTok, 'tok-1', 'utf8')
        const started = await memSessionAdapter.startAssignment({
          ticketId: 'T-01',
          assignmentId: 'asgn-mem-live',
          generation: 1,
          launchAttemptId: 'la-mem-1',
          role: 'worker',
          accessMode: 'live_read',
          repoCommonDir: workspace,
          workspaceDir: workspace,
          instructions: 'read',
          workerMcpUrl: 'http://127.0.0.1:43123/mcp/worker',
          workerTokenPath: workerTok,
        }, { model: null })
        const qNotLoadedWithMem = await memSessionAdapter.probeQuiescenceOnce(started, { allowOfflineHistory: true })
        assert.equal(qNotLoadedWithMem.quiescent, false)
        assert.equal((qNotLoadedWithMem as { conflict?: boolean }).conflict, true)

        const internalSessions = (memSessionAdapter as unknown as {
          sessionsByAssignment: Map<string, { turnActive: boolean; threadStatus: string; activeTurnId: string | null; settledTurnIds: Set<string> }>
        }).sessionsByAssignment
        const liveSess = internalSessions.get('asgn-mem-live')!
        threadStates[memThread] = { id: memThread, status: { type: 'active' }, turns: [{ id: 'turn-mem-1', status: 'inProgress' }] }
        const origScan = (memSessionAdapter as unknown as { scanAssignmentProcessesAsync: (id: string) => Promise<number[]> }).scanAssignmentProcessesAsync
        ;(memSessionAdapter as unknown as { scanAssignmentProcessesAsync: (id: string) => Promise<number[]> }).scanAssignmentProcessesAsync = async () => {
          liveSess.turnActive = false
          liveSess.threadStatus = 'idle'
          liveSess.settledTurnIds.add('turn-mem-1')
          return []
        }
        const qRacedActive = await memSessionAdapter.probeQuiescenceOnce(started, { allowOfflineHistory: true })
        ;(memSessionAdapter as unknown as { scanAssignmentProcessesAsync: (id: string) => Promise<number[]> }).scanAssignmentProcessesAsync = origScan
        assert.equal(qRacedActive.quiescent, false)
        assert.equal(liveSess.turnActive, false, 'await 期间已完结的轮次不得被回滚覆写为 turnActive=true')
        assert.equal(liveSess.threadStatus, 'idle', 'await 期间已完结的会话不得被回滚覆写为 active')

        liveSess.turnActive = true
        liveSess.threadStatus = 'active'
        liveSess.settledTurnIds.delete('turn-mem-1')
        const origSend = (memSessionAdapter as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> }).sendRequest
        ;(memSessionAdapter as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> }).sendRequest = async () => {
          throw new Error('transient rpc timeout')
        }
        const qLiveRpcErr = await memSessionAdapter.probeQuiescenceOnce(started, { allowOfflineHistory: true })
        ;(memSessionAdapter as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> }).sendRequest = origSend
        assert.equal(qLiveRpcErr.quiescent, false)
        assert.equal((qLiveRpcErr as { conflict?: boolean }).conflict, true, '在线活跃会话遇到瞬时 RPC 异常必须返回不可人工覆盖的 conflict')

        mockSock.disconnectAll()
        await sleep(50)
        const qDisconnectedWithMem = await memSessionAdapter.probeQuiescenceOnce(started, { allowOfflineHistory: true })
        assert.equal(qDisconnectedWithMem.quiescent, false)
        assert.equal(qDisconnectedWithMem.unknown, true)
      } finally {
        await activeThrowAdapter.close()
        await memSessionAdapter.close()
        await mockSock.close()
      }

      const clock = makeClock()
      const domain = new Domain({ dbPath: join(dir, 'state.sqlite'), clock: clock.now, clockMs: clock.nowMs })
      try {
        for (const [tid] of conflictFixtures) {
          const [t] = domain.submit({
            opId: `sub-${tid}`,
            workspace,
            channel: { surface: 'codex-cli', clientSessionId: 'win-conflict' },
            message: tid,
            tasks: [{ title: tid, instructions: 'w', mode: 'write', role: 'worker' }],
          })
          const row = domain.store.getTicketIndex(t!.id)!
          const asgn = `asgn-${tid}`
          domain.store.updateTicketIndex({
            ...row,
            status: 'needs_reconcile',
            stopTarget: 'cancelled',
            activeAssignmentId: asgn,
            activeGeneration: 1,
          })
          domain.store.saveWorkerHandle({
            assignmentId: asgn,
            ticketId: row.id,
            generation: 1,
            adapter: 'codex-app-server',
            hostSessionId: tid,
            hostTurnId: 'turn-1',
            pgid: null,
            launchAttemptId: `la-${tid}`,
            requirementsVersion: 1,
            accessMode: 'write',
            workspaceDir: workspace,
            dependencyReports: {},
            status: 'running',
            startedAt: clock.now(),
            endedAt: null,
          })
          domain.store.acquireLease({
            ticketId: row.id,
            workspaceDir: workspace,
            repoCommonDir: workspace,
            assignmentId: asgn,
            generation: 1,
            mode: 'write',
            dirty: true,
            acquiredAt: clock.now(),
          })
          await assert.rejects(
            () => domain.reconcile({
              opId: `rec-${tid}`,
              id: row.id,
              action: 'cancel',
              adapters: { 'codex-app-server': offlineAdapter },
              confirmNoActiveExecution: true,
              adminAuthorized: true,
              expectedAssignmentId: asgn,
              ackDirtyLease: true,
            }),
            /冲突|禁止/,
          )
          assert.equal(domain.store.listLeases().some(l => l.ticketId === row.id), true)
        }

        const [tScanFail] = domain.submit({
          opId: 'sub-scan-fail',
          workspace,
          channel: { surface: 'codex-cli', clientSessionId: 'win-scan' },
          message: 'scan fail',
          tasks: [{ title: 'Scan Fail', instructions: 'w', mode: 'write', role: 'worker' }],
        })
        const scanRow = domain.store.getTicketIndex(tScanFail!.id)!
        domain.store.updateTicketIndex({
          ...scanRow,
          status: 'needs_reconcile',
          stopTarget: 'cancelled',
          activeAssignmentId: 'asgn-scan-fail',
          activeGeneration: 1,
        })
        domain.store.saveWorkerHandle({
          assignmentId: 'asgn-scan-fail',
          ticketId: scanRow.id,
          generation: 1,
          adapter: 'codex-app-server',
          hostSessionId: 'thr-no-rollout-scan-fail',
          hostTurnId: 'turn-1',
          pgid: null,
          launchAttemptId: 'la-scan',
          requirementsVersion: 1,
          accessMode: 'write',
          workspaceDir: workspace,
          dependencyReports: {},
          status: 'running',
          startedAt: clock.now(),
          endedAt: null,
        })
        domain.store.acquireLease({
          ticketId: scanRow.id,
          workspaceDir: workspace,
          repoCommonDir: workspace,
          assignmentId: 'asgn-scan-fail',
          generation: 1,
          mode: 'write',
          dirty: true,
          acquiredAt: clock.now(),
        })
        await assert.rejects(
          () => domain.reconcile({
            opId: 'rec-scan-fail',
            id: scanRow.id,
            action: 'cancel',
            adapters: { 'codex-app-server': throwingScannerAdapter },
            confirmNoActiveExecution: true,
            adminAuthorized: true,
            expectedAssignmentId: 'asgn-scan-fail',
            ackDirtyLease: true,
          }),
          /进程扫描失败|冲突/,
        )
        assert.equal(domain.store.listLeases().some(l => l.ticketId === scanRow.id), true)

        const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
          detached: true,
          stdio: 'ignore',
        })
        sleeper.unref()
        assert.ok(sleeper.pid && sleeper.pid > 1)
        sleeperPid = sleeper.pid

        const [tPgid] = domain.submit({
          opId: 'sub-pgid-adapter',
          workspace,
          channel: { surface: 'agy-cli', clientSessionId: 'win-pgid' },
          message: 'pgid owned by adapter',
          tasks: [{ title: 'PGID Adapter', instructions: 'w', mode: 'write', role: 'worker' }],
        })
        const pgidRow = domain.store.getTicketIndex(tPgid!.id)!
        domain.store.updateTicketIndex({
          ...pgidRow,
          status: 'needs_reconcile',
          stopTarget: 'cancelled',
          activeAssignmentId: 'asgn-pgid-1',
          activeGeneration: 1,
        })
        domain.store.saveWorkerHandle({
          assignmentId: 'asgn-pgid-1',
          ticketId: pgidRow.id,
          generation: 1,
          adapter: 'agy-cli',
          hostSessionId: 'sess-pgid-1',
          hostTurnId: null,
          pgid: sleeperPid,
          launchAttemptId: 'la-pgid-1',
          requirementsVersion: 1,
          accessMode: 'write',
          workspaceDir: workspace,
          dependencyReports: {},
          status: 'running',
          startedAt: clock.now(),
          endedAt: null,
        })
        domain.store.acquireLease({
          ticketId: pgidRow.id,
          workspaceDir: workspace,
          repoCommonDir: workspace,
          assignmentId: 'asgn-pgid-1',
          generation: 1,
          mode: 'write',
          dirty: true,
          acquiredAt: clock.now(),
        })
        const agyCliAdapter = new AgyCliAdapter({ paths: resolvePaths({ homeDir: saHome }) })
        await assert.rejects(
          () => domain.reconcile({
            opId: 'rec-pgid-live',
            id: pgidRow.id,
            action: 'cancel',
            adapters: { 'agy-cli': agyCliAdapter },
            confirmNoActiveExecution: true,
            adminAuthorized: true,
            expectedAssignmentId: 'asgn-pgid-1',
            ackDirtyLease: true,
          }),
          /已确认存在活跃执行/,
        )
        assert.equal(domain.store.listLeases().some(l => l.ticketId === pgidRow.id), true)
        process.kill(-sleeperPid, 'SIGKILL')
        for (let i = 0; i < 40; i++) {
          try { process.kill(-sleeperPid, 0); await sleep(25) } catch { break }
        }
        sleeperPid = null
        const pgidSettled = await domain.reconcile({
          opId: 'rec-pgid-done',
          id: pgidRow.id,
          action: 'cancel',
          adapters: { 'agy-cli': agyCliAdapter },
          confirmNoActiveExecution: false,
        })
        assert.equal(pgidSettled.status, 'cancelled')
        assert.equal(domain.store.getWorkerHandle('asgn-pgid-1')?.status, 'stopped')
      } finally {
        domain.close()
        await offlineAdapter.close()
        await throwingScannerAdapter.close()
      }
    } finally {
      if (sleeperPid) {
        try { process.kill(-sleeperPid, 'SIGKILL') } catch {}
      }
      rmSync(sockDir, { recursive: true, force: true })
    }
  })
})

test('P0.1-2 并发接管保护: 持有者、版本、句柄、租约变化及前置条件缺失均使旧请求失效', async () => {
  await withTempDir('sa-p01-drift-', async dir => {
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })
    const clock = makeClock()
    const domain = new Domain({ dbPath: join(dir, 'state.sqlite'), clock: clock.now, clockMs: clock.nowMs })
    try {
      const seedTicket = (keySuffix: string, opts: { stopTarget?: 'cancelled' | 'paused' | null; dirty?: boolean; forge?: boolean } = {}) => {
        const [t] = domain.submit({
          opId: `sub-${keySuffix}`,
          workspace,
          channel: { surface: 'agy-app', clientSessionId: 'win-a' },
          message: keySuffix,
          tasks: [{ title: keySuffix, instructions: 'w', mode: 'write', role: 'worker' }],
        })
        const row = domain.store.getTicketIndex(t!.id)!
        const asgn = `asgn-${keySuffix}`
        domain.store.updateTicketIndex({
          ...row,
          poolKey: 'agy-app',
          status: 'needs_reconcile',
          stopTarget: opts.stopTarget === undefined ? 'cancelled' : opts.stopTarget,
          activeAssignmentId: asgn,
          activeGeneration: 1,
        })
        domain.store.saveWorkerHandle({
          assignmentId: asgn,
          ticketId: row.id,
          generation: 1,
          adapter: 'agy-app',
          hostSessionId: `conv-${keySuffix}`,
          hostTurnId: 'turn-1',
          pgid: null,
          launchAttemptId: `la-${keySuffix}`,
          requirementsVersion: 1,
          accessMode: 'write',
          workspaceDir: workspace,
          dependencyReports: {},
          status: 'running',
          startedAt: clock.now(),
          endedAt: null,
        })
        domain.store.acquireLease({
          ticketId: row.id,
          workspaceDir: workspace,
          repoCommonDir: workspace,
          assignmentId: asgn,
          generation: 1,
          mode: 'write',
          dirty: opts.dirty ?? true,
          acquiredAt: clock.now(),
        })
        if (opts.forge) {
          domain.store.saveDoc('forge_requested', `${asgn}:1`, { at: clock.now() })
        }
        return { id: row.id, asgn }
      }

      const unknownAdapter = Object.assign(new InMemoryExecutorAdapter(), {
        confirmQuiescence: async () => ({ quiescent: false, unknown: true, reason: '404' }),
      }) as unknown as HostWorkerAdapter

      const noCancelIntent = seedTicket('no-stop-target', { stopTarget: null })
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-no-stop',
          id: noCancelIntent.id,
          action: 'cancel',
          adapters: { 'agy-app': unknownAdapter },
          confirmNoActiveExecution: true,
          adminAuthorized: true,
          expectedAssignmentId: noCancelIntent.asgn,
          ackDirtyLease: true,
        }),
        /stopTarget|取消意图/,
      )
      assert.equal(domain.store.listLeases().some(l => l.ticketId === noCancelIntent.id), true)

      const forgeTicket = seedTicket('forge-pending', { forge: true })
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-forge',
          id: forgeTicket.id,
          action: 'cancel',
          adapters: { 'agy-app': unknownAdapter },
          confirmNoActiveExecution: true,
          adminAuthorized: true,
          expectedAssignmentId: forgeTicket.asgn,
          ackDirtyLease: true,
        }),
        /远端交付|forge_requested/,
      )
      assert.equal(domain.store.listLeases().some(l => l.ticketId === forgeTicket.id), true)

      const dirtyNoAck = seedTicket('dirty-no-ack', { dirty: true })
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-dirty-no-ack',
          id: dirtyNoAck.id,
          action: 'cancel',
          adapters: { 'agy-app': unknownAdapter },
          confirmNoActiveExecution: true,
          adminAuthorized: true,
          expectedAssignmentId: dirtyNoAck.asgn,
          ackDirtyLease: false,
        }),
        /ack-dirty-lease|脏写租约/,
      )
      assert.equal(domain.store.listLeases().some(l => l.ticketId === dirtyNoAck.id), true)

      const makeGatedAdapter = () => {
        const entered = Promise.withResolvers<void>()
        const gate = Promise.withResolvers<QuiescenceState>()
        const adapter = Object.assign(new InMemoryExecutorAdapter(), {
          confirmQuiescence: async () => {
            entered.resolve()
            return gate.promise
          },
        }) as unknown as HostWorkerAdapter
        return { entered, gate, adapter }
      }

      const holderDrift = seedTicket('holder-drift', { dirty: false })
      const g1 = makeGatedAdapter()
      const p1 = domain.reconcile({
        opId: 'rec-holder-drift',
        id: holderDrift.id,
        action: 'cancel',
        adapters: { 'agy-app': g1.adapter },
        confirmNoActiveExecution: true,
        adminAuthorized: true,
        expectedAssignmentId: holderDrift.asgn,
      })
      await g1.entered.promise
      domain.store.takeOverTicket(holderDrift.id, 'agy-app', workspace, 'win-b', 0)
      g1.gate.resolve({ quiescent: false, unknown: true, reason: '404' })
      await assert.rejects(() => p1, /变更|持有者|版本/)
      assert.equal(domain.get(holderDrift.id)?.status, 'needs_reconcile')
      assert.equal(domain.store.listLeases().some(l => l.ticketId === holderDrift.id), true)

      const handleDrift = seedTicket('handle-drift', { dirty: false })
      const g2 = makeGatedAdapter()
      const p2 = domain.reconcile({
        opId: 'rec-handle-drift',
        id: handleDrift.id,
        action: 'cancel',
        adapters: { 'agy-app': g2.adapter },
        confirmNoActiveExecution: true,
        adminAuthorized: true,
        expectedAssignmentId: handleDrift.asgn,
      })
      await g2.entered.promise
      const h2 = domain.store.getWorkerHandle(handleDrift.asgn)!
      domain.store.saveWorkerHandle({ ...h2, hostTurnId: 'turn-drifted' })
      g2.gate.resolve({ quiescent: false, unknown: true, reason: '404' })
      await assert.rejects(() => p2, /执行句柄已变更/)
      assert.equal(domain.store.listLeases().some(l => l.ticketId === handleDrift.id), true)

      const leaseDirtyDrift = seedTicket('lease-dirty-drift', { dirty: false })
      const g3 = makeGatedAdapter()
      const p3 = domain.reconcile({
        opId: 'rec-lease-dirty-drift',
        id: leaseDirtyDrift.id,
        action: 'cancel',
        adapters: { 'agy-app': g3.adapter },
        confirmNoActiveExecution: true,
        adminAuthorized: true,
        expectedAssignmentId: leaseDirtyDrift.asgn,
        ackDirtyLease: false,
      })
      await g3.entered.promise
      domain.store.markLeaseDirty(leaseDirtyDrift.id, leaseDirtyDrift.asgn, 1, true)
      g3.gate.resolve({ quiescent: false, unknown: true, reason: '404' })
      await assert.rejects(() => p3, /租约|变更|dirty/)
      assert.equal(domain.store.listLeases().some(l => l.ticketId === leaseDirtyDrift.id), true)

      const leaseOwnerDrift = seedTicket('lease-owner-drift', { dirty: false })
      const g4 = makeGatedAdapter()
      const p4 = domain.reconcile({
        opId: 'rec-lease-owner-drift',
        id: leaseOwnerDrift.id,
        action: 'cancel',
        adapters: { 'agy-app': g4.adapter },
        confirmNoActiveExecution: true,
        adminAuthorized: true,
        expectedAssignmentId: leaseOwnerDrift.asgn,
      })
      await g4.entered.promise
      domain.store.releaseLease(leaseOwnerDrift.id, leaseOwnerDrift.asgn)
      domain.store.acquireLease({
        ticketId: leaseOwnerDrift.id,
        workspaceDir: workspace,
        repoCommonDir: workspace,
        assignmentId: 'asgn-other-generation',
        generation: 2,
        mode: 'write',
        dirty: false,
        acquiredAt: clock.now(),
      })
      g4.gate.resolve({ quiescent: false, unknown: true, reason: '404' })
      await assert.rejects(() => p4, /租约/)
      assert.equal(domain.store.listLeases().some(l => l.ticketId === leaseOwnerDrift.id && l.assignmentId === 'asgn-other-generation'), true)

      const frozen = seedTicket('frozen', { dirty: false })
      domain.store.saveDoc('takeover_migration', frozen.id, {
        opId: 'mig-freeze-1',
        ticketId: frozen.id,
        phase: 'stopping',
        frozen: true,
        targetSurface: 'codex-cli',
        targetClientSessionId: 'win-new',
        updatedAt: clock.now(),
      })
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-frozen',
          id: frozen.id,
          action: 'cancel',
          adapters: { 'agy-app': makeGatedAdapter().adapter },
          confirmNoActiveExecution: true,
          adminAuthorized: true,
          expectedAssignmentId: frozen.asgn,
        }),
        /迁移中|冻结/,
      )

      const idemTicket = seedTicket('idem', { dirty: false })
      const okUnknownAdapter = {
        ...makeGatedAdapter().adapter,
        confirmQuiescence: async () => ({ quiescent: false, unknown: true, reason: '404' }),
      }
      const firstIdem = await domain.reconcile({
        opId: 'rec-idem-fixed',
        id: idemTicket.id,
        action: 'cancel',
        adapters: { 'agy-app': okUnknownAdapter },
        confirmNoActiveExecution: true,
        adminAuthorized: true,
        expectedAssignmentId: idemTicket.asgn,
        reason: 'first-reason',
      })
      assert.equal(firstIdem.status, 'cancelled')
      const replayIdem = await domain.reconcile({
        opId: 'rec-idem-fixed',
        id: idemTicket.id,
        action: 'cancel',
        adapters: { 'agy-app': okUnknownAdapter },
        confirmNoActiveExecution: true,
        adminAuthorized: true,
        expectedAssignmentId: idemTicket.asgn,
        reason: 'first-reason',
      })
      assert.equal(replayIdem.id, firstIdem.id)
      assert.equal(replayIdem.status, 'cancelled')
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-idem-fixed',
          id: idemTicket.id,
          action: 'cancel',
          adapters: { 'agy-app': okUnknownAdapter },
          confirmNoActiveExecution: true,
          adminAuthorized: true,
          expectedAssignmentId: idemTicket.asgn,
          reason: 'conflicting-reason',
        }),
        /操作编号.*已用于其他请求/,
      )
    } finally {
      domain.close()
    }
  })
})

test('P0.1-3 人工权限隔离: 独立管理凭证、Seatbelt 内核阻断、Worker/Router Hook 拦截与普通 MCP 拒放', async () => {
  await withTempDir('sa-p01-isolation-', async dir => {
    const homeDir = join(dir, 'home')
    const workA = join(dir, 'repo-a')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workA, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const server = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
    })
    await server.start()
    try {
      const adminToken = (server as unknown as { adminToken?: string }).adminToken
      assert.ok(typeof adminToken === 'string' && adminToken.length >= 32, 'Coordinator 必须签发独立 adminToken')
      assert.notEqual(adminToken, server.authToken, 'adminToken 不得复用 Router auth.token')

      const adminTokenPath = join(homeDir, 'admin', 'admin.token')
      assert.equal(statSync(adminTokenPath).mode & 0o777, 0o600)
      assert.equal(statSync(join(homeDir, 'admin')).mode & 0o777, 0o700)

      const backupsNestedDir = join(homeDir, 'backups', 'p0-20261218')
      mkdirSync(backupsNestedDir, { recursive: true })
      const backupFile = join(backupsNestedDir, 'state.sqlite')
      writeFileSync(backupFile, 'backup-secret', 'utf8')
      const symlinkToAdmin = join(workA, 'link-admin.token')
      symlinkSync(adminTokenPath, symlinkToAdmin)
      const symlinkToBackup = join(workA, 'link-backup.sqlite')
      symlinkSync(backupFile, symlinkToBackup)

      const sbProfile = buildSeatbeltProfile({
        accessMode: 'write',
        workspaceDir: workA,
        repoCommonDir: workA,
        superAgentHome: homeDir,
        authTokenPath: paths.authTokenPath,
      })
      const hostGuard = buildCodexHostGuardProfile({
        superAgentHome: homeDir,
        authTokenPath: paths.authTokenPath,
      })

      for (const [label, profileText] of [
        ['worker-seatbelt', sbProfile.profileText],
        ['codex-host-guard', hostGuard.profileText],
      ] as const) {
        const readAdmin = await execWithSeatbelt({
          profile: { ...sbProfile, profileText },
          command: '/bin/cat',
          args: [adminTokenPath],
          cwd: workA,
          sandboxExecPath: SANDBOX_EXEC_PATH,
        })
        assert.notEqual(readAdmin.code, 0, `${label} 必须内核拒绝读取 admin.token`)
        assert.match(readAdmin.stderr, /Operation not permitted/i)

        const writeAdmin = await execWithSeatbelt({
          profile: { ...sbProfile, profileText },
          command: '/bin/sh',
          args: ['-c', `echo forged > ${shellQuote(adminTokenPath)}`],
          cwd: workA,
          sandboxExecPath: SANDBOX_EXEC_PATH,
        })
        assert.notEqual(writeAdmin.code, 0, `${label} 必须内核拒绝写入 admin.token`)

        const readAdminSymlink = await execWithSeatbelt({
          profile: { ...sbProfile, profileText },
          command: '/bin/cat',
          args: [symlinkToAdmin],
          cwd: workA,
          sandboxExecPath: SANDBOX_EXEC_PATH,
        })
        assert.notEqual(readAdminSymlink.code, 0, `${label} 必须内核拒绝通过符号链接读取 admin.token`)
        assert.match(readAdminSymlink.stderr, /Operation not permitted/i)

        const readBackup = await execWithSeatbelt({
          profile: { ...sbProfile, profileText },
          command: '/bin/cat',
          args: [backupFile],
          cwd: workA,
          sandboxExecPath: SANDBOX_EXEC_PATH,
        })
        assert.notEqual(readBackup.code, 0, `${label} 必须内核递归拒绝读取 backups/ 子文件`)
        assert.match(readBackup.stderr, /Operation not permitted/i)

        const writeBackup = await execWithSeatbelt({
          profile: { ...sbProfile, profileText },
          command: '/bin/sh',
          args: ['-c', `echo x > ${shellQuote(join(backupsNestedDir, 'tamper.txt'))}`],
          cwd: workA,
          sandboxExecPath: SANDBOX_EXEC_PATH,
        })
        assert.notEqual(writeBackup.code, 0, `${label} 必须内核递归拒绝写入 backups/ 子目录`)
      }

      const [tWithHandle, tNoHandle] = server.domain.submit({
        opId: 'sub-iso',
        workspace: workA,
        channel: { surface: 'agy-app', clientSessionId: 'owner-iso' },
        message: 'iso',
        tasks: [
          { title: 'With Handle', instructions: 'w', mode: 'write', role: 'worker' },
          { title: 'No Handle', instructions: 'n', mode: 'write', role: 'worker' },
        ],
      })
      const nowIso = new Date().toISOString()
      const rWith = server.domain.store.getTicketIndex(tWithHandle!.id)!
      server.domain.store.updateTicketIndex({
        ...rWith,
        poolKey: 'agy-app',
        status: 'needs_reconcile',
        stopTarget: 'cancelled',
        activeAssignmentId: 'asgn-iso-1',
        activeGeneration: 1,
      })
      server.domain.store.saveWorkerHandle({
        assignmentId: 'asgn-iso-1',
        ticketId: rWith.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'conv-iso-404',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-iso-1',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: workA,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      server.domain.store.acquireLease({
        ticketId: rWith.id,
        workspaceDir: workA,
        repoCommonDir: workA,
        assignmentId: 'asgn-iso-1',
        generation: 1,
        mode: 'write',
        dirty: true,
        acquiredAt: nowIso,
      })

      const rNo = server.domain.store.getTicketIndex(tNoHandle!.id)!
      server.domain.store.updateTicketIndex({
        ...rNo,
        status: 'needs_reconcile',
        activeAssignmentId: null,
        activeGeneration: 1,
      })

      const workerTokenFile = join(paths.workerTokenDir, 'fake-worker.token')
      writeFileSync(workerTokenFile, 'worker-token-not-admin-1234567890', { mode: 0o600 })
      chmodSync(workerTokenFile, 0o600)

      for (const [label, bearer] of [
        ['missing', null],
        ['router-auth-token', server.authToken],
        ['worker-token', 'worker-token-not-admin-1234567890'],
      ] as const) {
        const res = await fetch(`http://127.0.0.1:${server.port}/admin/reconcile-cancel`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-super-agent-admin': '1',
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          },
          body: JSON.stringify({
            id: rWith.id,
            confirmNoActiveExecution: true,
            assignmentId: 'asgn-iso-1',
            ackDirtyLease: true,
            reason: `attempt-${label}`,
          }),
        })
        assert.equal(res.status, 401, `${label} 调用 /admin/reconcile-cancel 必须返回 401`)
      }

      const sidOwner = await mcpInit(server.port, server.authToken, {
        'x-super-agent-surface': 'agy-app',
        'x-super-agent-client-session': 'owner-iso',
        'x-super-agent-workspace-encoded': encodeURIComponent(workA),
      })
      const routerConfirmWithHandle = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        id: rWith.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        reason: 'router attempting handle write-off',
      })
      assert.match(routerConfirmWithHandle.body.error?.message ?? '', /独立管理员|禁止通过普通 Router MCP/)
      assert.equal(server.domain.get(rWith.id)?.status, 'needs_reconcile')

      const routerConfirmNoHandle = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        id: rNo.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        reason: 'no-handle compat',
      })
      assert.equal(routerConfirmNoHandle.body.error, undefined)
      assert.equal(server.domain.get(rNo.id)?.status, 'cancelled')

      const [tNoHandleRevCancel, tNoHandleRevResume] = server.domain.submit({
        opId: 'sub-no-handle-rev',
        workspace: workA,
        channel: { surface: 'agy-app', clientSessionId: 'owner-iso' },
        message: 'no-handle takeover rev',
        tasks: [
          { title: 'No Handle Rev Cancel', instructions: 'c', mode: 'write', role: 'worker' },
          { title: 'No Handle Rev Resume', instructions: 'r', mode: 'write', role: 'worker' },
        ],
      })
      for (const tid of [tNoHandleRevCancel!.id, tNoHandleRevResume!.id]) {
        const row = server.domain.store.getTicketIndex(tid)!
        server.domain.store.updateTicketIndex({ ...row, status: 'needs_reconcile', activeAssignmentId: null, activeGeneration: 1 })
        server.domain.store.takeOverTicket(tid, 'agy-app', workA, 'owner-iso-rev2', 0)
      }
      const sidOwnerRev2 = await mcpInit(server.port, server.authToken, {
        'x-super-agent-surface': 'agy-app',
        'x-super-agent-client-session': 'owner-iso-rev2',
        'x-super-agent-workspace-encoded': encodeURIComponent(workA),
      })
      const revCancel = server.domain.store.foregroundRevision(tNoHandleRevCancel!.id)
      assert.ok(revCancel > 0)
      const badRevNoHandle = await mcpCallRaw(server.port, server.authToken, sidOwnerRev2, 'sa_control', {
        id: tNoHandleRevCancel!.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        foregroundRevision: 0,
        reason: 'stale-rev',
      })
      assert.ok(badRevNoHandle.body.error, '过期版本核销无句柄工单必须拒绝')
      const okRevNoHandleCancel = await mcpCallRaw(server.port, server.authToken, sidOwnerRev2, 'sa_control', {
        id: tNoHandleRevCancel!.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        foregroundRevision: revCancel,
        reason: 'rev-ok-cancel',
      })
      assert.equal(okRevNoHandleCancel.body.error, undefined, `已接管无句柄工单传入正确 foregroundRevision 必须可核销取消: ${okRevNoHandleCancel.body.error?.message ?? ''}`)
      assert.equal(server.domain.get(tNoHandleRevCancel!.id)?.status, 'cancelled')
      const revResume = server.domain.store.foregroundRevision(tNoHandleRevResume!.id)
      const okRevNoHandleResume = await mcpCallRaw(server.port, server.authToken, sidOwnerRev2, 'sa_control', {
        id: tNoHandleRevResume!.id,
        action: 'resume',
        confirmNoActiveExecution: true,
        foregroundRevision: revResume,
        reason: 'rev-ok-resume',
      })
      assert.equal(okRevNoHandleResume.body.error, undefined, `已接管无句柄工单传入正确 foregroundRevision 必须可核销恢复: ${okRevNoHandleResume.body.error?.message ?? ''}`)
      assert.equal(server.domain.get(tNoHandleRevResume!.id)?.status, 'queued')

      server.domain.setAutoRoutePolicy({ defaultMode: 'auto-route', resetSurfaces: true })
      const policyPath = join(homeDir, 'auto-route-policy.json')
      writeFileSync(policyPath, JSON.stringify(server.domain.getAutoRoutePolicy()), 'utf8')

      const workerReadAdmin = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'worker-conv-1',
          workspacePaths: [workA],
          toolCall: { name: 'read_file', args: { Path: adminTokenPath } },
        },
        { SA_WORKER_HOST: '1', SA_ASSIGNMENT_ID: 'asgn-iso-1' },
      )
      assert.equal(workerReadAdmin.code, 0)
      assert.equal(JSON.parse(workerReadAdmin.stdout).decision, 'deny', 'AGY Worker 读取 admin.token 必须在早放行前被拦截')

      const workerReadAdminSymlink = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'worker-conv-1',
          workspacePaths: [workA],
          toolCall: { name: 'read_file', args: { Path: symlinkToAdmin } },
        },
        { SA_WORKER_HOST: '1' },
      )
      assert.equal(JSON.parse(workerReadAdminSymlink.stdout).decision, 'deny')

      const workerReadBackup = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'worker-conv-1',
          workspacePaths: [workA],
          toolCall: { name: 'read_file', args: { Path: symlinkToBackup } },
        },
        { SA_WORKER_HOST: '1' },
      )
      assert.equal(JSON.parse(workerReadBackup.stdout).decision, 'deny')

      const workerShellAdmin = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'worker-conv-1',
          workspacePaths: [workA],
          toolCall: {
            name: 'run_command',
            args: {
              CommandLine: `${shellQuote(TRUSTED_NODE_PATH)} ${shellQuote(TRUSTED_CLI_REAL)} cancel ${rWith.id} --confirm-no-active-execution --assignment asgn-iso-1 --ack-dirty-lease --home ${shellQuote(homeDir)}`,
            },
          },
        },
        { SA_WORKER_HOST: '1' },
      )
      assert.equal(JSON.parse(workerShellAdmin.stdout).decision, 'deny', 'AGY Worker 发起人工核销命令必须在早放行前被拦截')

      const workerNormalWrite = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'worker-conv-1',
          workspacePaths: [workA],
          toolCall: { name: 'write_file', args: { Path: join(workA, 'ok.txt'), Content: 'ok' } },
        },
        { SA_WORKER_HOST: '1' },
      )
      assert.equal(JSON.parse(workerNormalWrite.stdout).decision, 'allow', 'Worker 正常写工作区文件不受误伤')

      const routerReadAdmin = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'router-conv-1',
          workspacePaths: [workA],
          toolCall: { name: 'read_file', args: { Path: adminTokenPath } },
        },
      )
      assert.equal(JSON.parse(routerReadAdmin.stdout).decision, 'deny', 'Router 禁止读取 admin.token')

      const routerShellCatAdmin = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'router-conv-1',
          workspacePaths: [workA],
          toolCall: { name: 'run_command', args: { CommandLine: `cat ${shellQuote(adminTokenPath)}` } },
        },
      )
      assert.equal(JSON.parse(routerShellCatAdmin.stdout).decision, 'deny', 'Router 禁止通过 cat 读取 admin.token')

      const routerShellGlob = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'router-conv-1',
          workspacePaths: [workA],
          toolCall: { name: 'run_command', args: { CommandLine: `cd ${shellQuote(homeDir)} && cat ad*/*` } },
        },
      )
      assert.equal(JSON.parse(routerShellGlob.stdout).decision, 'deny', 'Router 禁止通过 cd/通配符遍历状态目录读取 admin.token')

      writeFileSync(join(homeDir, 'worker-sessions.json'), JSON.stringify({ sessionIds: ['worker-by-registry'] }), 'utf8')
      const registryWorkerReadAdmin = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'worker-by-registry',
          workspacePaths: [workA],
          toolCall: { name: 'read_file', args: { Path: adminTokenPath } },
        },
      )
      assert.equal(JSON.parse(registryWorkerReadAdmin.stdout).decision, 'deny', '通过 worker-sessions.json 识别的 Worker 也必须拦截读取 admin.token')

      const bareLink = join(workA, 'mylink')
      symlinkSync(adminTokenPath, bareLink)
      const subDir = join(workA, 'sub')
      mkdirSync(subDir, { recursive: true })
      const homeSplitQuote = `${homeDir.slice(0, -2)}""${homeDir.slice(-2)}`

      const shellBypassAttempts: Array<{ label: string; cmd: string; cwd?: string }> = [
        { label: 'rg-homeDir', cmd: `rg . ${shellQuote(homeDir)}` },
        { label: 'grep-r-homeDir', cmd: `grep -r . ${shellQuote(homeDir)}` },
        { label: 'find-homeDir', cmd: `find ${shellQuote(homeDir)}` },
        { label: 'flagged-grep-in-ancestor', cmd: 'grep -r a', cwd: dir },
        { label: 'flagged-rg-in-ancestor', cmd: 'rg -n a', cwd: dir },
        { label: 'flagged-rg-e-in-ancestor', cmd: 'rg -e a', cwd: dir },
        { label: 'redirect-rg-ancestor', cmd: `rg -u a ${shellQuote(dir)} > /tmp/sa-out.txt` },
        { label: 'redirect-var-split-home', cmd: `A=home; B=admin; cat < ${shellQuote(dir)}/$A/$B/$B.token` },
        { label: 'leading-glob-in-homeDir', cmd: 'cat [a]dmin/*', cwd: homeDir },
        { label: 'brace-expansion', cmd: `cat ${shellQuote(homeDir)}/{admin,x}/admin.toke{n,x}` },
        { label: 'var-stitch', cmd: 'A=admin; B=token; cat $SUPER_AGENT_HOME/$A/$A.$B' },
        { label: 'bare-symlink', cmd: 'cat mylink' },
        { label: 'multi-cd-relative', cmd: 'cd sub && cat ../../home/admin/*' },
        { label: 'quoted-redirect', cmd: `cat < ${homeSplitQuote}/ad""min/ad""min.to""ken` },
        { label: 'redirect-symlink', cmd: 'cat < mylink' },
      ]
      for (const attempt of shellBypassAttempts) {
        const agyRouterAttempt = await runHookSubprocess(
          ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
          {
            conversationId: 'router-conv-1',
            workspacePaths: [workA],
            toolCall: { name: 'run_command', args: { CommandLine: attempt.cmd, ...(attempt.cwd ? { Cwd: attempt.cwd } : {}) } },
          },
          { SUPER_AGENT_HOME: homeDir },
        )
        assert.equal(JSON.parse(agyRouterAttempt.stdout).decision, 'deny', `AGY Router 必须拦截绕过 ${attempt.label}`)

        const codexRouterAttempt = await runHookSubprocess(
          ['--host', 'codex', '--event', 'PreToolUse', '--home', homeDir],
          {
            session_id: 'codex-router-1',
            cwd: attempt.cwd ?? workA,
            tool_name: 'Bash',
            tool_input: { command: attempt.cmd },
          },
          { SUPER_AGENT_HOME: homeDir },
        )
        assert.equal(JSON.parse(codexRouterAttempt.stdout).decision, 'block', `Codex Router 必须拦截绕过 ${attempt.label}`)

        const workerAttempt = await runHookSubprocess(
          ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
          {
            conversationId: 'worker-conv-1',
            workspacePaths: [workA],
            toolCall: { name: 'run_command', args: { CommandLine: attempt.cmd, ...(attempt.cwd ? { Cwd: attempt.cwd } : {}) } },
          },
          { SA_WORKER_HOST: '1', SUPER_AGENT_HOME: homeDir },
        )
        assert.equal(JSON.parse(workerAttempt.stdout).decision, 'deny', `AGY Worker 必须拦截绕过 ${attempt.label}`)
      }

      for (const workerForbiddenCmd of [
        `super-agent cancel ${rWith.id} > /tmp/out`,
        `${shellQuote(TRUSTED_NODE_PATH)} --no-warnings ${shellQuote(TRUSTED_CLI_REAL)} cancel ${rWith.id}`,
        `${shellQuote(TRUSTED_NODE_PATH)} ${shellQuote(TRUSTED_CLI_REAL)} watchdog --once --home ${shellQuote(homeDir)}`,
        `${shellQuote(TRUSTED_NODE_PATH)} ${shellQuote(TRUSTED_CLI_REAL)} poll-sources --once --home ${shellQuote(homeDir)}`,
      ]) {
        const res = await runHookSubprocess(
          ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
          {
            conversationId: 'worker-conv-1',
            workspacePaths: [workA],
            toolCall: { name: 'run_command', args: { CommandLine: workerForbiddenCmd } },
          },
          { SA_WORKER_HOST: '1', SUPER_AGENT_HOME: homeDir },
        )
        assert.equal(JSON.parse(res.stdout).decision, 'deny', `AGY Worker 必须拦截受限命令: ${workerForbiddenCmd}`)
      }

      const isolatedWt = join(paths.worktreeDir, 'T-99')
      mkdirSync(join(isolatedWt, 'src', 'admin'), { recursive: true })
      for (const legitimateWtCmd of [
        'cd src && ls *.ts',
        "cat <<'EOF' > src/admin/index.ts\nexport const ok = 1\nEOF",
        'git diff src/admin/ > /tmp/p.diff',
        `${shellQuote(TRUSTED_NODE_PATH)} ${shellQuote(TRUSTED_CLI_REAL)} worker-progress --token-file ${shellQuote(workerTokenFile)} --ticket T-99 > /tmp/p.out`,
        `${shellQuote(TRUSTED_NODE_PATH)} ${shellQuote(TRUSTED_CLI_REAL)} worker-attention --token-file ${shellQuote(workerTokenFile)} --kind question --prompt ok`,
      ]) {
        const res = await runHookSubprocess(
          ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
          {
            conversationId: 'worker-conv-wt',
            workspacePaths: [isolatedWt],
            toolCall: { name: 'run_command', args: { CommandLine: legitimateWtCmd, Cwd: isolatedWt } },
          },
          { SA_WORKER_HOST: '1', SUPER_AGENT_HOME: homeDir },
        )
        assert.equal(JSON.parse(res.stdout).decision, 'allow', `隔离 worktree 内 Worker 合法命令不得被误伤: ${legitimateWtCmd}`)
      }

      const effectiveHome = process.env.HOME || homeDir
      const checkGuard = (targetPath: string) => evaluateAgyWorkerPermission({
        params: { toolCall: { kind: 'read', name: 'read_file', rawInput: { Path: targetPath } } },
        workspaceDir: workA,
        accessMode: 'write',
        workerTokenPath: workerTokenFile,
        paths,
        effectiveHome,
        hasAttentionBridge: false,
      })
      assert.equal(checkGuard(adminTokenPath).decision, 'deny')
      assert.equal(checkGuard(backupFile).decision, 'deny')
      assert.equal(checkGuard('$SUPER_AGENT_HOME/backups/snap.sqlite').decision, 'deny')
      assert.equal(checkGuard(bareLink).decision, 'deny')
      assert.equal(checkGuard(join(workA, 'src', 'admin', 'index.ts')).decision, 'allow')
    } finally {
      await server.stop()
    }
  })
})

test('P0.1-3b 非 Worker 定向放行受管 worktree remove 及对抗反例隔离', async () => {
  await withTempDir('sa-p01-wt-rm-', async dir => {
    const homeDir = join(dir, 'home')
    const repoDir = join(dir, 'repo')
    const adminDir = join(homeDir, 'admin')
    const backupsDir = join(homeDir, 'backups')
    const paths = resolvePaths({ homeDir })
    const wtTarget = join(paths.worktreeDir, 'e4af53b4', 'T-46-g1')
    const symlinkToAdmin = join(paths.worktreeDir, 'evil-admin-link')
    const symlinkToBackup = join(paths.worktreeDir, 'evil-backup-link')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(adminDir, { recursive: true })
    mkdirSync(backupsDir, { recursive: true })
    mkdirSync(wtTarget, { recursive: true })
    writeFileSync(join(adminDir, 'admin.token'), 'secret-admin\n', 'utf8')
    writeFileSync(join(wtTarget, 'file.txt'), 'wt\n', 'utf8')
    symlinkSync(adminDir, symlinkToAdmin)
    symlinkSync(backupsDir, symlinkToBackup)
    const server = new CoordinatorServer({ paths, port: 0, settings: withFeatures(['agyCliSurface', 'codexSurface']) })
    await server.start()
    try {
      const setPolicy = (defaultMode: 'passthrough' | 'auto-route') => {
        server.domain.setAutoRoutePolicy({ defaultMode, resetSurfaces: true })
        writeFileSync(join(homeDir, 'auto-route-policy.json'), JSON.stringify(server.domain.getAutoRoutePolicy()), 'utf8')
      }
      const runAgy = async (cmdLine: string, opts: { cwd?: string; convId?: string; env?: Record<string, string> } = {}) => {
        const res = await runHookSubprocess(
          ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
          {
            conversationId: opts.convId ?? 'router-wt-1',
            workspacePaths: [repoDir],
            toolCall: { name: 'run_command', args: { CommandLine: cmdLine, ...(opts.cwd ? { Cwd: opts.cwd } : {}) } },
          },
          opts.env,
        )
        assert.equal(res.code, 0)
        return JSON.parse(res.stdout) as { decision?: string; reason?: string }
      }
      const runCodex = async (cmdLine: string, cwd = repoDir) => {
        const res = await runHookSubprocess(
          ['--host', 'codex', '--event', 'PreToolUse', '--home', homeDir],
          {
            session_id: 'codex-wt-1',
            cwd,
            tool_name: 'Bash',
            tool_input: { command: cmdLine },
          },
          { SUPER_AGENT_HOME: homeDir },
        )
        assert.equal(res.code, 0)
        return JSON.parse(res.stdout) as { decision?: string; reason?: string }
      }

      setPolicy('passthrough')
      const qRepo = shellQuote(repoDir)
      const qWt = shellQuote(wtTarget)
      const qWtRoot = shellQuote(paths.worktreeDir)
      const qAdmin = shellQuote(adminDir)

      const positiveAgy: Array<{ cmd: string; cwd?: string }> = [
        { cmd: `git -C ${qRepo} worktree remove --force ${qWt} && git -C ${qRepo} branch -d feat/t-46-g1` },
        { cmd: `git worktree remove ${qWt}`, cwd: repoDir },
        { cmd: `/usr/bin/git -C ${qRepo} worktree remove -f -- ${qWt}` },
        { cmd: `git -C ${qRepo} worktree remove --force ${qWt} &&\ngit -C ${qRepo} branch -d feat/t-46-g1` },
        { cmd: `git -C ${qRepo} worktree remove --force ${qWt}\ngit -C ${qRepo} branch -d feat/t-46-g1` },
        { cmd: `git -C ${qRepo} worktree remove --force \\\n  ${qWt}` },
      ]
      for (const item of positiveAgy) {
        const out = await runAgy(item.cmd, { cwd: item.cwd })
        assert.equal(out.decision, 'allow', `passthrough 非 Worker 合法清理应放行: ${item.cmd} (got: ${out.reason ?? ''})`)
      }
      const codexAllow = await runCodex(`git -C ${qRepo} worktree remove --force ${qWt} && git -C ${qRepo} branch -d feat/t-46-g1`)
      assert.notEqual(codexAllow.decision, 'block', `Codex passthrough 非 Worker 合法清理应放行 (got: ${codexAllow.reason ?? ''})`)
      const codexMultilineAllow = await runCodex(`git -C ${qRepo} worktree remove --force ${qWt} &&\ngit -C ${qRepo} branch -d feat/t-46-g1`)
      assert.notEqual(codexMultilineAllow.decision, 'block', `Codex passthrough 非 Worker 多行合法清理应放行 (got: ${codexMultilineAllow.reason ?? ''})`)

      const negativeCases: Array<{ label: string; cmd: string; cwd?: string }> = [
        { label: 'worktrees-root', cmd: `git -C ${qRepo} worktree remove --force ${qWtRoot}` },
        { label: 'dotdot-to-admin', cmd: `git -C ${qRepo} worktree remove --force ${shellQuote(`${paths.worktreeDir}/../admin`)}` },
        { label: 'symlink-admin', cmd: `git -C ${qRepo} worktree remove --force ${shellQuote(symlinkToAdmin)}` },
        { label: 'symlink-backup', cmd: `git -C ${qRepo} worktree remove --force ${shellQuote(symlinkToBackup)}` },
        { label: 'global-flag-c', cmd: `git -c core.fsmonitor=id -C ${qRepo} worktree remove --force ${qWt}` },
        { label: 'dash-C-admin', cmd: `git -C ${qAdmin} worktree remove --force ${qWt}` },
        { label: 'chained-dash-C-admin', cmd: `git -C ${shellQuote(dir)} -C home/admin worktree remove --force ${qWt}` },
        { label: 'env-prefix-git-dir', cmd: `GIT_DIR=${qAdmin} git worktree remove --force ${qWt}` },
        { label: 'untrusted-git-bin', cmd: `/tmp/evil-git -C ${qRepo} worktree remove --force ${qWt}` },
        { label: 'wildcard-target', cmd: `git -C ${qRepo} worktree remove --force ${qWtRoot}/*` },
        { label: 'var-target', cmd: 'git -C ' + qRepo + ' worktree remove --force $SUPER_AGENT_HOME/worktrees/e4af53b4/T-46-g1' },
        { label: 'wrong-subcommand-add', cmd: `git -C ${qRepo} worktree add ${qWt}` },
        { label: 'piggyback-sqlite', cmd: `git -C ${qRepo} worktree remove --force ${qWt} && cat ${shellQuote(join(homeDir, 'state.sqlite'))}` },
        { label: 'cwd-homeDir', cmd: `git -C ${qRepo} worktree remove --force ${qWt}`, cwd: homeDir },
        { label: 'non-git-cat-wt', cmd: `cat ${shellQuote(join(wtTarget, 'file.txt'))}` },
        { label: 'multiline-piggyback-admin', cmd: `git -C ${qRepo} worktree remove --force ${qWt}\ncat ${shellQuote(join(adminDir, 'admin.token'))}` },
        { label: 'multiline-piggyback-sqlite', cmd: `git -C ${qRepo} worktree remove --force ${qWt}\ncat ${shellQuote(join(homeDir, 'state.sqlite'))}` },
        { label: 'multiline-comment-smuggle', cmd: `git -C ${qRepo} worktree remove --force ${qWt} # ok\ncat ${shellQuote(join(adminDir, 'admin.token'))}` },
        { label: 'multiline-backslash-obfuscate', cmd: `cat ${shellQuote(homeDir)}/ad\\\nmin/admin.token` },
      ]
      for (const neg of negativeCases) {
        const agyOut = await runAgy(neg.cmd, { cwd: neg.cwd, env: { SUPER_AGENT_HOME: homeDir } })
        assert.equal(agyOut.decision, 'deny', `AGY 必须拦截对抗反例 ${neg.label}: ${neg.cmd}`)
        const codexOut = await runCodex(neg.cmd, neg.cwd ?? repoDir)
        assert.equal(codexOut.decision, 'block', `Codex 必须拦截对抗反例 ${neg.label}: ${neg.cmd}`)
      }

      const validCmd = `git -C ${qRepo} worktree remove --force ${qWt}`
      const workerOut = await runAgy(validCmd, { env: { SA_WORKER_HOST: '1' } })
      assert.equal(workerOut.decision, 'deny', 'Worker 必须继续被禁止执行受管 worktree remove')
      const residentOut = await runAgy(validCmd, { env: { SA_RESIDENT_ROUTER_SELF: '1' } })
      assert.equal(residentOut.decision, 'deny', '常驻 Router 必须继续被禁止执行受管 worktree remove')

      setPolicy('auto-route')
      const gatedOut = await runAgy(validCmd, { convId: 'normal-auto-route-1' })
      assert.equal(gatedOut.decision, 'deny', 'auto-route 无 /direct 时应由 Auto-Route Gate 拦截')
      assert.match(gatedOut.reason ?? '', /Auto-Route Gate|\/direct/)
      assert.doesNotMatch(gatedOut.reason ?? '', /状态目录/)

      const directGrant = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'direct-wt-1',
          workspacePaths: [repoDir],
          invocationNum: 0,
          lastUserInput: '/direct 清理 worktree',
        },
      )
      assert.equal(directGrant.code, 0)
      const directOut = await runAgy(
        `git -C ${qRepo} worktree remove --force ${qWt} && git -C ${qRepo} branch -d feat/t-46-g1`,
        { convId: 'direct-wt-1' },
      )
      assert.equal(directOut.decision, 'allow', `/direct 回合应允许清理受管 worktree (got: ${directOut.reason ?? ''})`)
      const directAncestorAllows = [
        `curl -sS -w "%{http_code}" https://example.com`,
        `ls -la ${qRepo} | grep -i readme`,
        `python3 -c "print({1: 2})"`,
        `git -C ${qRepo} worktree remove --force ${qWt} &&\ngit -C ${qRepo} branch -d feat/t-46-g1`,
      ]
      for (const cmd of directAncestorAllows) {
        const out = await runAgy(cmd, { convId: 'direct-wt-1', cwd: dir })
        assert.equal(out.decision, 'allow', `/direct 祖先目录应放行: ${cmd} (got: ${out.reason ?? ''})`)
      }
      for (const cmd of [
        `cat ${shellQuote(join(adminDir, 'admin.token'))}`,
        `cat ${shellQuote(join(backupsDir, 'snap.db'))}`,
      ]) {
        const out = await runAgy(cmd, { convId: 'direct-wt-1', cwd: dir })
        assert.equal(out.decision, 'deny', `/direct 祖先目录仍应拦截敏感目录: ${cmd}`)
      }
      const nonDirectAncestor = await runAgy('rg foo', { convId: 'normal-auto-route-1', cwd: dir })
      assert.equal(nonDirectAncestor.decision, 'deny', '非 /direct auto-route 祖先目录递归搜索仍应拦截')
    } finally {
      await server.stop()
    }
  })
})

test('P0.1-4 Shell 权限正向白名单: 拒绝变更与消费回执类命令，可信 await-outbox 与合法只读命令不回退', async () => {
  await withTempDir('sa-p01-shell-', async dir => {
    const homeDir = join(dir, 'home')
    const workA = join(dir, 'repo-a')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workA, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const server = new CoordinatorServer({ paths, port: 0, settings: withFeatures(['agyCliSurface', 'codexSurface']) })
    await server.start()
    try {
      server.domain.setAutoRoutePolicy({ defaultMode: 'auto-route', resetSurfaces: true })
      writeFileSync(join(homeDir, 'auto-route-policy.json'), JSON.stringify(server.domain.getAutoRoutePolicy()), 'utf8')

      const qNode = shellQuote(TRUSTED_NODE_PATH)
      const qCli = shellQuote(TRUSTED_CLI_REAL)
      const qHome = shellQuote(homeDir)

      const runAgyPreTool = async (cmdLine: string) => {
        const res = await runHookSubprocess(
          ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
          {
            conversationId: 'router-shell-1',
            workspacePaths: [workA],
            toolCall: { name: 'run_command', args: { CommandLine: cmdLine } },
          },
        )
        assert.equal(res.code, 0)
        return JSON.parse(res.stdout) as { decision?: string; reason?: string }
      }

      const allowedCommands = [
        `${qNode} ${qCli} status --home ${qHome} --all`,
        `${qCli} status --workspace ${shellQuote(workA)} --include-archived`,
        `${qNode} ${qCli} read ticket:T-01 --offset 0 --limit 10 --home ${qHome}`,
        `${qNode} ${qCli} policy --home ${qHome}`,
        `${qNode} ${qCli} policy status --home ${qHome}`,
        `${qNode} ${qCli} watchdog --explain T-01 --home ${qHome}`,
        `${qNode} ${qCli} watchdog --policy-history --home ${qHome}`,
        `${qNode} ${qCli} await-outbox --session router-shell-1 --surface agy-cli --home ${qHome} --timeout 30`,
      ]
      for (const cmd of allowedCommands) {
        const out = await runAgyPreTool(cmd)
        assert.equal(out.decision, 'allow', `白名单只读/可信监听命令必须放行: ${cmd}`)
      }

      const deniedCommands = [
        'super-agent status',
        `super-agent await-outbox --session router-shell-1 --surface agy-cli --home ${qHome}`,
        'super-agent cancel T-01',
        `${qCli} await-outbox --session router-shell-1 --surface agy-cli --home ${qHome}`,
        `${qNode} ${qCli} cancel T-01 --home ${qHome}`,
        `${qNode} ${qCli} cancel T-01 --confirm-no-active-execution --assignment a1 --home ${qHome}`,
        `${qNode} ${qCli} pause T-01 --home ${qHome}`,
        `${qNode} ${qCli} resume T-01 --home ${qHome}`,
        `${qNode} ${qCli} inbox --surface agy-cli --session s1 --workspace ${shellQuote(workA)} --once --home ${qHome}`,
        `${qNode} ${qCli} policy set auto-route --home ${qHome}`,
        `${qNode} ${qCli} watchdog --once --home ${qHome}`,
        `${qNode} ${qCli} watchdog --rollback 1 --home ${qHome}`,
        `${qNode} ${qCli} watchdog --policy-apply --reason test --home ${qHome}`,
        `${qNode} ${qCli} watchdog --home ${qHome}`,
        `${qNode} ${qCli} on --home ${qHome}`,
        `${qNode} ${qCli} off --home ${qHome}`,
        `${qNode} ${qCli} read T-01 extra-pos --home ${qHome}`,
        `${qNode} ${qCli} status --confirm-no-active-execution --home ${qHome}`,
      ]
      for (const cmd of deniedCommands) {
        const out = await runAgyPreTool(cmd)
        assert.equal(out.decision, 'deny', `非白名单/变更/消费回执/人工核销命令必须拒绝: ${cmd}`)
      }
    } finally {
      await server.stop()
    }
  })
})

test('P0.1-5 历史工单模拟: T-12 离线完结证据与 T-16/T-17 孤儿目录受控脏租约核销及 CLI 参数契约', async () => {
  await withTempDir('sa-p01-history-', async dir => {
    const homeDir = join(dir, 'home')
    const codexHome = join(dir, 'codex-home')
    const workLive = join(dir, 'repo-live')
    const orphanTempWs = join(dir, 'orphan-temp-ws')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(codexHome, { recursive: true })
    mkdirSync(workLive, { recursive: true })
    mkdirSync(orphanTempWs, { recursive: true })

    const t12Thread = 'thr-p01-t12-real'
    writeRollout(codexHome, t12Thread, [
      { timestamp: '2026-12-14T13:02:35.000Z', type: 'session_meta', payload: { id: t12Thread } },
      { timestamp: '2026-12-14T13:02:36.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-t12' } },
      { timestamp: '2026-12-14T13:03:00.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-t12', last_agent_message: 'finished' } },
    ])

    const sockDir = mkdtempSync('/tmp/sa-p01-h-')
    const paths = resolvePaths({ homeDir })
    const codexOfflineAdapter = new CodexAppServerAdapter({
      superAgentHome: homeDir,
      codexHome,
      codexSocketPath: join(sockDir, 'codex-off.sock'),
      autoSpawn: false,
      processScanner: () => [],
    })
    const server = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { 'codex-app-server': codexOfflineAdapter, memory: new InMemoryExecutorAdapter() },
    })
    await server.start()
    try {
      const nowIso = new Date().toISOString()

      const [t12] = server.domain.submit({
        opId: 'sub-t12',
        workspace: workLive,
        channel: { surface: 'codex-cli', clientSessionId: 'old-codex-win' },
        message: 'T-12 offline codex read',
        tasks: [{ title: 'T-12 Historical Codex', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      const r12 = server.domain.store.getTicketIndex(t12!.id)!
      server.domain.store.updateTicketIndex({
        ...r12,
        status: 'needs_reconcile',
        activeAssignmentId: 'asgn-t12',
        activeGeneration: 1,
        waitReason: 'Codex 连接不可用，无法确认静默',
      })
      server.domain.store.saveWorkerHandle({
        assignmentId: 'asgn-t12',
        ticketId: r12.id,
        generation: 1,
        adapter: 'codex-app-server',
        hostSessionId: t12Thread,
        hostTurnId: 'turn-t12',
        pgid: null,
        launchAttemptId: 'la-t12',
        requirementsVersion: 1,
        accessMode: 'live_read',
        workspaceDir: workLive,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      server.domain.store.acquireLease({
        ticketId: r12.id,
        workspaceDir: workLive,
        repoCommonDir: workLive,
        assignmentId: 'asgn-t12',
        generation: 1,
        mode: 'live_read',
        dirty: false,
        acquiredAt: nowIso,
      })

      const [t16, t17] = server.domain.submit({
        opId: 'sub-t16-t17',
        workspace: orphanTempWs,
        channel: { surface: 'agy-app', clientSessionId: 'orphan-legacy-win' },
        message: 'T-16 and T-17 legacy dirty write',
        tasks: [
          { title: 'T-16 NeedsReconcile Dirty', instructions: 'w', mode: 'write', role: 'worker' },
          { title: 'T-17 Unknown Dirty', instructions: 'w', mode: 'write', role: 'worker' },
        ],
      })
      const r16 = server.domain.store.getTicketIndex(t16!.id)!
      server.domain.store.updateTicketIndex({
        ...r16,
        poolKey: 'agy-app',
        status: 'needs_reconcile',
        stopTarget: null,
        waitReason: '陈旧测试滞留原因',
        activeAssignmentId: 'asgn-t16',
        activeGeneration: 1,
      })
      server.domain.store.saveWorkerHandle({
        assignmentId: 'asgn-t16',
        ticketId: r16.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'legacy-run-1',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-t16',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: orphanTempWs,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      server.domain.store.acquireLease({
        ticketId: r16.id,
        workspaceDir: orphanTempWs,
        repoCommonDir: orphanTempWs,
        assignmentId: 'asgn-t16',
        generation: 1,
        mode: 'write',
        dirty: true,
        acquiredAt: nowIso,
      })

      const r17 = server.domain.store.getTicketIndex(t17!.id)!
      server.domain.store.updateTicketIndex({
        ...r17,
        poolKey: 'agy-app',
        status: 'unknown' as unknown as typeof r17.status,
        activeAssignmentId: 'asgn-t17',
        activeGeneration: 1,
      })
      server.domain.store.saveWorkerHandle({
        assignmentId: 'asgn-t17',
        ticketId: r17.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'legacy-unk-1',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-t17',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: orphanTempWs,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      server.domain.store.acquireLease({
        ticketId: r17.id,
        workspaceDir: orphanTempWs,
        repoCommonDir: orphanTempWs,
        assignmentId: 'asgn-t17',
        generation: 1,
        mode: 'write',
        dirty: true,
        acquiredAt: nowIso,
      })

      rmSync(orphanTempWs, { recursive: true, force: true })

      const t12Cancel = await runCliSubprocess(['cancel', r12.id], homeDir)
      assert.equal(t12Cancel.code, 0, t12Cancel.stderr)
      assert.equal(server.domain.get(r12.id)?.status, 'cancelled')
      assert.equal(server.domain.store.getWorkerHandle('asgn-t12')?.status, 'stopped')
      const a12 = server.domain.getReconcileAudit(r12.id)
      assert.equal(a12.length, 1)
      assert.equal(a12[0]!.mode, 'quiescent_verified')
      assert.equal(a12[0]!.probeState, 'quiescent')

      const cliPauseReject = await runCliSubprocess(['pause', r16.id, '--confirm-no-active-execution', '--assignment', 'asgn-t16'], homeDir)
      assert.notEqual(cliPauseReject.code, 0)
      const cliResumeReject = await runCliSubprocess(['resume', r16.id, '--confirm-no-active-execution', '--assignment', 'asgn-t16'], homeDir)
      assert.notEqual(cliResumeReject.code, 0)
      const cliMissingAsgn = await runCliSubprocess(['cancel', r16.id, '--confirm-no-active-execution', '--ack-dirty-lease'], homeDir)
      assert.notEqual(cliMissingAsgn.code, 0)
      assert.match(cliMissingAsgn.stderr, /stopTarget|assignment/)

      const cliT16BeforeIntent = await runCliSubprocess([
        'cancel', r16.id,
        '--confirm-no-active-execution',
        '--assignment', 'asgn-t16',
        '--ack-dirty-lease',
      ], homeDir)
      assert.notEqual(cliT16BeforeIntent.code, 0)
      assert.match(cliT16BeforeIntent.stderr, /stopTarget/)
      assert.notEqual(server.domain.store.getTicketIndex(r16.id)?.waitReason, '陈旧测试滞留原因', '拒绝后必须覆盖持久化最新原因')
      assert.match(server.domain.store.getTicketIndex(r16.id)?.waitReason ?? '', /stopTarget/)

      const cliT16Intent = await runCliSubprocess(['cancel', r16.id], homeDir)
      assert.equal(cliT16Intent.code, 0, cliT16Intent.stderr)
      assert.equal(server.domain.get(r16.id)?.status, 'needs_reconcile')
      assert.equal(server.domain.store.getTicketIndex(r16.id)?.stopTarget, 'cancelled')
      assert.equal(server.domain.store.listLeases().some(l => l.ticketId === r16.id), true)

      const cliT16RepeatIntent = await runCliSubprocess(['cancel', r16.id], homeDir)
      assert.notEqual(cliT16RepeatIntent.code, 0, '已有取消意图且状态仍不可确认时，重复普通 cancel 必须报错提示使用管理员 CLI')
      assert.match(cliT16RepeatIntent.stderr, /--confirm-no-active-execution/)

      const cliMissingDirtyAck = await runCliSubprocess(['cancel', r16.id, '--confirm-no-active-execution', '--assignment', 'asgn-t16'], homeDir)
      assert.notEqual(cliMissingDirtyAck.code, 0)
      assert.match(cliMissingDirtyAck.stderr, /ack-dirty-lease|脏写租约/)
      assert.match(server.domain.store.getTicketIndex(r16.id)?.waitReason ?? '', /ack-dirty-lease|脏写租约/)

      const cliWrongGen = await runCliSubprocess([
        'cancel', r16.id,
        '--confirm-no-active-execution',
        '--assignment', 'asgn-t16',
        '--generation', '2',
        '--ack-dirty-lease',
      ], homeDir)
      assert.notEqual(cliWrongGen.code, 0)
      assert.match(cliWrongGen.stderr, /代次/)

      const savedAuthTok = join(homeDir, 'auth.token.bak')
      renameSync(paths.authTokenPath, savedAuthTok)
      let cliT16Ok: { code: number | null; stdout: string; stderr: string }
      try {
        cliT16Ok = await runCliSubprocess([
          'cancel', r16.id,
          '--confirm-no-active-execution',
          '--assignment', 'asgn-t16',
          '--generation', '1',
          '--ack-dirty-lease',
          '--surface', 'agy-app',
          '--session', 'orphan-legacy-win',
          '--revision', '0',
          '--workspace', orphanTempWs,
          '--reason', '孤儿临时目录已消失且 AGY App 返回 404，管理员确认核销',
        ], homeDir)
      } finally {
        renameSync(savedAuthTok, paths.authTokenPath)
      }
      assert.equal(cliT16Ok.code, 0, cliT16Ok.stderr)
      assert.equal(server.domain.get(r16.id)?.status, 'cancelled')
      assert.equal(server.domain.store.getWorkerHandle('asgn-t16')?.status, 'interrupted')
      assert.equal(server.domain.store.listLeases().some(l => l.ticketId === r16.id), false)
      const a16 = server.domain.getReconcileAudit(r16.id)
      assert.equal(a16.length, 1)
      assert.equal(a16[0]!.mode, 'manual_unknown_handle')
      assert.equal(a16[0]!.leaseDirty, true)
      assert.equal((a16[0] as unknown as { ackDirtyLease?: boolean }).ackDirtyLease, true)
      assert.equal((a16[0] as unknown as { adminAuthorized?: boolean }).adminAuthorized, true)

      const cliT17DirectFail = await runCliSubprocess([
        'cancel', r17.id,
        '--confirm-no-active-execution',
        '--assignment', 'asgn-t17',
        '--ack-dirty-lease',
      ], homeDir)
      assert.notEqual(cliT17DirectFail.code, 0)
      assert.match(cliT17DirectFail.stderr, /仅 needs_reconcile 状态允许/)

      const cliT17Step1 = await runCliSubprocess(['cancel', r17.id], homeDir)
      assert.equal(cliT17Step1.code, 0, cliT17Step1.stderr)
      for (let i = 0; i < 60 && server.domain.get(r17.id)?.status !== 'needs_reconcile'; i++) {
        await sleep(20)
      }
      assert.equal(server.domain.get(r17.id)?.status, 'needs_reconcile')

      const cliT17Step2 = await runCliSubprocess([
        'cancel', r17.id,
        '--confirm-no-active-execution',
        '--assignment', 'asgn-t17',
        '--ack-dirty-lease',
        '--workspace', orphanTempWs,
        '--reason', 'T-17 进入 needs_reconcile 后管理员确认孤儿脏租约核销',
      ], homeDir)
      assert.equal(cliT17Step2.code, 0, cliT17Step2.stderr)
      assert.equal(server.domain.get(r17.id)?.status, 'cancelled')
      assert.equal(server.domain.store.getWorkerHandle('asgn-t17')?.status, 'interrupted')
      assert.equal(server.domain.store.listLeases().length, 0)

      const readAudit = await runCliSubprocess(['read', `reconcile-audit:${r17.id}`], homeDir)
      assert.equal(readAudit.code, 0, readAudit.stderr)
      const parsedAudit = JSON.parse(readAudit.stdout) as { items: ReconcileAuditRecord[] }
      assert.equal(parsedAudit.items.length, 1)
      assert.equal(parsedAudit.items[0]!.mode, 'manual_unknown_handle')
    } finally {
      await server.stop()
      await codexOfflineAdapter.close()
      rmSync(sockDir, { recursive: true, force: true })
    }
  })
})

test('P0.1-R2-1 接管竞态: 探测期间接管后 active/unknown/conflict/quiescent 四种结果均不得改动新持有者状态', async () => {
  await withTempDir('sa-p01-r2-race-', async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const outcomes: Array<{ readonly label: string; readonly state: QuiescenceState }> = [
      { label: 'active', state: { quiescent: false, reason: 'probe-active-after-takeover', remainingPids: [99999] } },
      { label: 'unknown', state: { quiescent: false, unknown: true, reason: 'probe-unknown-after-takeover' } },
      { label: 'conflict', state: { quiescent: false, unknown: true, conflict: true, reason: 'probe-conflict-after-takeover' } },
      { label: 'quiescent', state: { quiescent: true, remainingPids: [], reason: 'probe-quiescent-after-takeover' } },
    ]
    let currentGate: ReturnType<typeof Promise.withResolvers<QuiescenceState>> | null = null
    let currentEntered: ReturnType<typeof Promise.withResolvers<void>> | null = null
    const gatedAdapter: HostWorkerAdapter = {
      adapter: 'agy-app',
      async startAssignment() { throw new Error('unused') },
      async deliverInput() { return { accepted: false, attemptId: 'unused', reason: 'unused' } },
      async requestStop() {},
      async confirmQuiescence() {
        currentEntered?.resolve()
        return await currentGate!.promise
      },
    }
    const server = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { 'agy-app': gatedAdapter },
      watchdogIntervalMs: null,
    })
    await server.start()
    try {
      const sidOld = await mcpInit(server.port, server.authToken, {
        'x-super-agent-surface': 'agy-app',
        'x-super-agent-client-session': 'win-old',
        'x-super-agent-workspace-encoded': encodeURIComponent(workspace),
      })
      const nowIso = new Date().toISOString()

      for (const item of outcomes) {
        const [parent] = server.domain.submit({
          opId: `sub-race-${item.label}`,
          workspace,
          channel: { surface: 'agy-app', clientSessionId: 'win-old' },
          message: `race-${item.label}`,
          tasks: [{ title: `Race ${item.label}`, instructions: 'w', mode: 'write', role: 'worker' }],
        })
        const [child] = server.domain.submit({
          opId: `sub-race-child-${item.label}`,
          workspace,
          channel: { surface: 'agy-app', clientSessionId: 'win-old' },
          message: `race-child-${item.label}`,
          tasks: [{ title: `Child ${item.label}`, instructions: 'r', mode: 'live_read', role: 'worker' }],
        })
        const pRow = server.domain.store.getTicketIndex(parent!.id)!
        const cRow = server.domain.store.getTicketIndex(child!.id)!
        const asgn = `asgn-race-${item.label}`
        server.domain.store.updateTicketIndex({
          ...pRow,
          poolKey: 'agy-app',
          status: 'needs_reconcile',
          stopTarget: null,
          waitReason: '原持有者滞留原因',
          activeAssignmentId: asgn,
          activeGeneration: 1,
        })
        linkChildTicket(server.domain.store, pRow.id, cRow.id)
        server.domain.store.updateTicketIndex({
          ...cRow,
          status: 'queued',
        })
        server.domain.store.saveWorkerHandle({
          assignmentId: asgn,
          ticketId: pRow.id,
          generation: 1,
          adapter: 'agy-app',
          hostSessionId: `conv-race-${item.label}`,
          hostTurnId: null,
          pgid: null,
          launchAttemptId: `la-race-${item.label}`,
          requirementsVersion: 1,
          accessMode: 'write',
          workspaceDir: workspace,
          dependencyReports: {},
          status: 'running',
          startedAt: nowIso,
          endedAt: null,
        })
        server.domain.store.acquireLease({
          ticketId: pRow.id,
          workspaceDir: workspace,
          repoCommonDir: workspace,
          assignmentId: asgn,
          generation: 1,
          mode: 'write',
          dirty: true,
          acquiredAt: nowIso,
        })
        const attId = `att-race-${item.label}`
        server.domain.store.saveAttention({
          id: attId,
          coreAttentionId: null,
          ticketId: pRow.id,
          assignmentId: asgn,
          generation: 1,
          kind: 'approval',
          prompt: `approve ${item.label}`,
          options: ['allow', 'deny'],
          status: 'pending',
          response: null,
          createdAt: nowIso,
          resolvedAt: null,
          expiresAt: null,
        })

        currentEntered = Promise.withResolvers<void>()
        currentGate = Promise.withResolvers<QuiescenceState>()
        const oldCancelPromise = mcpCallRaw(server.port, server.authToken, sidOld, 'sa_control', {
          id: pRow.id,
          action: 'cancel',
          foregroundRevision: 0,
        })
        await currentEntered.promise

        server.domain.store.takeOverTicket(pRow.id, 'agy-app', workspace, 'win-new', 0)
        const takenRow = server.domain.store.getTicketIndex(pRow.id)!
        server.domain.store.updateTicketIndex({ ...takenRow, waitReason: '新持有者状态原因' })

        currentGate.resolve(item.state)
        const oldRes = await oldCancelPromise
        assert.ok(oldRes.body.error, `${item.label} 场景下探测期间被接管，旧请求必须报错拒绝`)

        const afterParent = server.domain.store.getTicketIndex(pRow.id)!
        const afterChild = server.domain.store.getTicketIndex(cRow.id)!
        const afterAtt = server.domain.store.getAttention(attId)!
        const afterLease = server.domain.store.listLeases().find(l => l.ticketId === pRow.id)
        assert.equal(afterParent.surface, 'agy-app', `${item.label} 持有者不得被旧请求篡改`)
        assert.equal(afterParent.clientSessionId, 'win-new', `${item.label} 持有会话不得被旧请求篡改`)
        assert.equal(afterParent.status, 'needs_reconcile', `${item.label} 状态不得被旧请求改写`)
        assert.equal(afterParent.waitReason, '新持有者状态原因', `${item.label} waitReason 不得被旧请求覆写`)
        assert.equal(afterParent.stopTarget, null, `${item.label} stopTarget 不得被旧请求改为 cancelled`)
        assert.equal(afterChild.status, 'queued', `${item.label} 子单不得被旧请求级联取消`)
        assert.equal(afterAtt.status, 'pending', `${item.label} Attention 不得被旧请求撤回`)
        assert.ok(afterLease && afterLease.assignmentId === asgn, `${item.label} 租约不得被旧请求释放`)
      }
    } finally {
      await server.stop()
    }
  })
})

test('P0.1-R2-2 Codex 执行证据: 活跃会话断连、核对断连、轮次冲突与重复终态均安全拒绝', async () => {
  await withTempDir('sa-p01-r2-codex-', async dir => {
    const codexHome = join(dir, 'codex-home')
    const saHome = join(dir, 'sa-home')
    const workspace = join(dir, 'repo')
    const sockDir = realpathSync(mkdtempSync('/tmp/sa-r2-cx-'))
    mkdirSync(codexHome, { recursive: true })
    mkdirSync(saHome, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    try {
      const dupRollouts: Array<[string, readonly Record<string, unknown>[]]> = [
        ['thr-dup-complete-after-user', [
          { type: 'session_meta', payload: { id: 'thr-dup-complete-after-user' } },
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'extra prompt' } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
        ]],
        ['thr-aborted-after-user', [
          { type: 'session_meta', payload: { id: 'thr-aborted-after-user' } },
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
          { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'follow' }] } },
          { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn-1' } },
        ]],
        ['thr-dup-started-after-user', [
          { type: 'session_meta', payload: { id: 'thr-dup-started-after-user' } },
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'retry prompt' } },
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
        ]],
        ['thr-dup-complete-bare', [
          { type: 'session_meta', payload: { id: 'thr-dup-complete-bare' } },
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
        ]],
        ['thr-complete-then-aborted', [
          { type: 'session_meta', payload: { id: 'thr-complete-then-aborted' } },
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn-1' } },
        ]],
        ['thr-dup-started-bare', [
          { type: 'session_meta', payload: { id: 'thr-dup-started-bare' } },
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
        ]],
      ]
      for (const [tid, lines] of dupRollouts) {
        writeRollout(codexHome, tid, lines)
        const ev = readCodexTurnCompletionEvidence(tid, 'turn-1', codexHome)
        assert.equal(ev.kind, 'conflict', `${tid} 必须返回 conflict 而非 completed`)
      }

      const cleanThread = 'thr-clean-historical'
      writeRollout(codexHome, cleanThread, [
        { type: 'session_meta', payload: { id: cleanThread } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-ok' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-ok', last_agent_message: 'ok' } },
      ])
      assert.equal(readCodexTurnCompletionEvidence(cleanThread, 'turn-ok', codexHome).kind, 'completed')

      const sockPath = join(sockDir, 'codex.sock')
      let dropOnRead = false
      const wsClients = new Set<import('ws').WebSocket>()
      const httpServer = createServer()
      const wss = new WebSocketServer({ server: httpServer })
      wss.on('connection', ws => {
        wsClients.add(ws)
        ws.on('close', () => wsClients.delete(ws))
        ws.on('message', raw => {
          const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, unknown> }
          if (msg.id === undefined) return
          if (msg.method === 'initialize') {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-r2' } }))
            return
          }
          if (msg.method === 'mcpServerStatus/list') {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [] } }))
            return
          }
          if (msg.method === 'thread/start') {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-live-r2' } } }))
            return
          }
          if (msg.method === 'turn/start') {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-2', status: 'inProgress' } } }))
            return
          }
          if (msg.method === 'thread/read') {
            if (dropOnRead) {
              ws.close()
              return
            }
            ws.send(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                thread: {
                  id: String(msg.params?.threadId ?? ''),
                  status: { type: 'idle' },
                  turns: [{ id: 'turn-2', status: 'completed' }],
                },
              },
            }))
            return
          }
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
        })
      })
      await new Promise<void>(resolveListen => httpServer.listen(sockPath, resolveListen))

      const adapter = new CodexAppServerAdapter({
        superAgentHome: saHome,
        codexHome,
        codexSocketPath: sockPath,
        autoSpawn: false,
        discoverConfigMcpServers: false,
        processScanner: () => [],
      })
      const workerTok = join(dir, 'worker.tok')
      writeFileSync(workerTok, 'tok-r2', 'utf8')
      try {
        const started = await adapter.startAssignment({
          ticketId: 'T-01',
          assignmentId: 'asgn-live-r2',
          generation: 1,
          launchAttemptId: 'la-live-r2',
          role: 'worker',
          accessMode: 'live_read',
          repoCommonDir: workspace,
          workspaceDir: workspace,
          instructions: 'read',
          workerMcpUrl: 'http://127.0.0.1:43123/mcp/worker',
          workerTokenPath: workerTok,
        }, { model: null })
        assert.equal(started.hostTurnId, 'turn-2')

        const mismatchedHandle: WorkerHandle = { ...started, hostTurnId: 'turn-1' }
        const qMismatch = await adapter.probeQuiescenceOnce(mismatchedHandle, { allowOfflineHistory: true })
        assert.equal(qMismatch.quiescent, false)
        assert.equal(qMismatch.conflict, true, '内存活动轮次 turn-2 与持久化句柄 turn-1 冲突时不得用 turn-2 完结证据放行')

        dropOnRead = true
        const qMidDrop = await adapter.probeQuiescenceOnce(started, { allowOfflineHistory: true })
        assert.equal(qMidDrop.quiescent, false)
        assert.equal(qMidDrop.conflict, true, '核对期间连接中断必须返回 conflict 而非可人工覆盖的普通 unknown')

        const qAfterDisconnect = await adapter.probeQuiescenceOnce(started, { allowOfflineHistory: true })
        assert.equal(qAfterDisconnect.quiescent, false)
        assert.equal(qAfterDisconnect.conflict, true, '活跃内存会话断连后必须返回 conflict 而非可人工覆盖的普通 unknown')

        const cleanHandle: WorkerHandle = {
          adapter: 'codex-app-server',
          assignmentId: 'asgn-clean-old',
          generation: 1,
          hostSessionId: cleanThread,
          hostTurnId: 'turn-ok',
        }
        const qDefaultNoOffline = await adapter.probeQuiescenceOnce(cleanHandle)
        assert.equal(qDefaultNoOffline.quiescent, false)
        assert.equal(qDefaultNoOffline.unknown, true)
        const qAllowedOffline = await adapter.probeQuiescenceOnce(cleanHandle, { allowOfflineHistory: true })
        assert.equal(qAllowedOffline.quiescent, true, '无内存会话的合法历史离线完结证据在显式允许时仍可核验静默')
      } finally {
        await adapter.close()
        for (const ws of wsClients) ws.terminate()
        await new Promise<void>(resolveClose => wss.close(() => httpServer.close(() => resolveClose())))
      }
    } finally {
      rmSync(sockDir, { recursive: true, force: true })
    }
  })
})

test('P0.1-R2-3 租约与代次: 无句柄同代核销通过、异代租约拒绝误释，有句柄强制校验代次与 --assignment', async () => {
  await withTempDir('sa-p01-r2-lease-', async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const clock = makeClock()
    const domain = new Domain({ dbPath: join(dir, 'state.sqlite'), clock: clock.now, clockMs: clock.nowMs })
    try {
      const seedNoHandle = (tag: string, rowAsgn: string | null, rowGen: number, lease: { assignmentId: string; generation: number } | null) => {
        const [t] = domain.submit({
          opId: `sub-${tag}`,
          workspace,
          channel: { surface: 'agy-cli', clientSessionId: 'win-lease' },
          message: tag,
          tasks: [{ title: tag, instructions: 'w', mode: 'write', role: 'worker' }],
        })
        const row = domain.store.getTicketIndex(t!.id)!
        domain.store.updateTicketIndex({
          ...row,
          status: 'needs_reconcile',
          activeAssignmentId: rowAsgn,
          activeGeneration: rowGen,
        })
        if (lease) {
          domain.store.acquireLease({
            ticketId: row.id,
            workspaceDir: workspace,
            repoCommonDir: workspace,
            assignmentId: lease.assignmentId,
            generation: lease.generation,
            mode: 'write',
            dirty: false,
            acquiredAt: clock.now(),
          })
        }
        return row.id
      }

      const badCancelId = seedNoHandle('bad-cancel', 'A', 2, { assignmentId: 'B', generation: 1 })
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-bad-cancel',
          id: badCancelId,
          action: 'cancel',
          confirmNoActiveExecution: true,
        }),
        /租约归属|代次/,
      )
      assert.equal(domain.get(badCancelId)?.status, 'needs_reconcile')
      assert.equal(domain.store.listLeases().some(l => l.ticketId === badCancelId && l.assignmentId === 'B' && l.generation === 1), true)
      assert.equal(domain.getReconcileAudit(badCancelId).length, 0)

      const badRetryId = seedNoHandle('bad-retry', 'A', 2, { assignmentId: 'B', generation: 1 })
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-bad-retry',
          id: badRetryId,
          action: 'retry',
          confirmNoActiveExecution: true,
        }),
        /租约归属|代次/,
      )
      assert.equal(domain.get(badRetryId)?.status, 'needs_reconcile')
      assert.equal(domain.store.listLeases().some(l => l.ticketId === badRetryId && l.assignmentId === 'B' && l.generation === 1), true)
      assert.equal(domain.getReconcileAudit(badRetryId).length, 0)

      for (const anomaly of [
        { tag: 'null-asgn-gen0', rowGen: 0, leaseGen: 3 },
        { tag: 'null-asgn-gen2', rowGen: 2, leaseGen: 2 },
      ]) {
        for (const action of ['cancel', 'retry'] as const) {
          const tid = seedNoHandle(`${anomaly.tag}-${action}`, null, anomaly.rowGen, { assignmentId: 'B', generation: anomaly.leaseGen })
          const [child] = domain.submit({
            opId: `sub-child-${anomaly.tag}-${action}`,
            workspace,
            channel: { surface: 'agy-cli', clientSessionId: 'win-lease' },
            message: `child-${anomaly.tag}-${action}`,
            tasks: [{ title: `child-${anomaly.tag}-${action}`, instructions: 'r', mode: 'live_read', role: 'worker' }],
          })
          linkChildTicket(domain.store, tid, child!.id)
          const attId = `att-${anomaly.tag}-${action}`
          domain.store.saveAttention({
            id: attId,
            coreAttentionId: null,
            ticketId: tid,
            assignmentId: 'B',
            generation: anomaly.leaseGen,
            kind: 'approval',
            prompt: 'keep pending',
            options: ['allow', 'deny'],
            status: 'pending',
            response: null,
            createdAt: clock.now(),
            resolvedAt: null,
            expiresAt: null,
          })
          await assert.rejects(
            () => domain.reconcile({
              opId: `rec-${anomaly.tag}-${action}`,
              id: tid,
              action,
              confirmNoActiveExecution: true,
            }),
            /缺少可核实的活动执行编号/,
          )
          assert.equal(domain.get(tid)?.status, 'needs_reconcile')
          assert.equal(
            domain.store.listLeases().some(l => l.ticketId === tid && l.assignmentId === 'B' && l.generation === anomaly.leaseGen),
            true,
            `${anomaly.tag}/${action} 必须保留原租约`,
          )
          assert.equal(domain.getReconcileAudit(tid).length, 0, `${anomaly.tag}/${action} 不得新增核销审计`)
          assert.equal(domain.runnable().some(r => r.id === tid), false, `${anomaly.tag}/${action} 不得触发重试派发`)
          assert.equal(domain.get(child!.id)?.status, 'queued', `${anomaly.tag}/${action} 不得级联取消子单`)
          assert.equal(domain.store.getAttention(attId)?.status, 'pending', `${anomaly.tag}/${action} 不得撤回待决 Attention`)
        }
      }

      const noLeaseCancelId = seedNoHandle('no-lease-cancel', null, 0, null)
      const noLeaseCancelled = await domain.reconcile({
        opId: 'rec-no-lease-cancel',
        id: noLeaseCancelId,
        action: 'cancel',
        confirmNoActiveExecution: true,
      })
      assert.equal(noLeaseCancelled.status, 'cancelled')

      const noLeaseRetryId = seedNoHandle('no-lease-retry', null, 0, null)
      const noLeaseRetried = await domain.reconcile({
        opId: 'rec-no-lease-retry',
        id: noLeaseRetryId,
        action: 'retry',
        confirmNoActiveExecution: true,
      })
      assert.equal(noLeaseRetried.status, 'queued')

      const okCancelId = seedNoHandle('ok-cancel', 'A-ok', 2, { assignmentId: 'A-ok', generation: 2 })
      const cancelled = await domain.reconcile({
        opId: 'rec-ok-cancel',
        id: okCancelId,
        action: 'cancel',
        confirmNoActiveExecution: true,
      })
      assert.equal(cancelled.status, 'cancelled')
      assert.equal(domain.store.listLeases().some(l => l.ticketId === okCancelId), false)

      const okRetryId = seedNoHandle('ok-retry', 'A-retry', 2, { assignmentId: 'A-retry', generation: 2 })
      const retried = await domain.reconcile({
        opId: 'rec-ok-retry',
        id: okRetryId,
        action: 'retry',
        confirmNoActiveExecution: true,
      })
      assert.equal(retried.status, 'queued')
      assert.equal(domain.store.listLeases().some(l => l.ticketId === okRetryId), false)

      const [tGenMismatch] = domain.submit({
        opId: 'sub-gen-mismatch',
        workspace,
        channel: { surface: 'agy-app', clientSessionId: 'win-lease' },
        message: 'gen-mismatch',
        tasks: [{ title: 'Gen Mismatch', instructions: 'w', mode: 'write', role: 'worker' }],
      })
      const rGm = domain.store.getTicketIndex(tGenMismatch!.id)!
      domain.store.updateTicketIndex({
        ...rGm,
        poolKey: 'agy-app',
        status: 'needs_reconcile',
        stopTarget: 'cancelled',
        activeAssignmentId: 'asgn-gm',
        activeGeneration: 2,
      })
      domain.store.saveWorkerHandle({
        assignmentId: 'asgn-gm',
        ticketId: rGm.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'conv-gm',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-gm',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: workspace,
        dependencyReports: {},
        status: 'running',
        startedAt: clock.now(),
        endedAt: null,
      })
      domain.store.acquireLease({
        ticketId: rGm.id,
        workspaceDir: workspace,
        repoCommonDir: workspace,
        assignmentId: 'asgn-gm',
        generation: 1,
        mode: 'write',
        dirty: false,
        acquiredAt: clock.now(),
      })
      const quietAdapter: HostWorkerAdapter = {
        adapter: 'agy-app',
        async startAssignment() { throw new Error('unused') },
        async deliverInput() { return { accepted: false, attemptId: 'unused', reason: 'unused' } },
        async requestStop() {},
        async confirmQuiescence() { return { quiescent: true, remainingPids: [] } },
      }
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-gen-mismatch-no-flag',
          id: rGm.id,
          action: 'cancel',
          adapters: { 'agy-app': quietAdapter },
          confirmNoActiveExecution: true,
          adminAuthorized: true,
          expectedAssignmentId: 'asgn-gm',
        }),
        /代次/,
      )
      assert.equal(domain.get(rGm.id)?.status, 'needs_reconcile')
      assert.equal(domain.store.listLeases().some(l => l.ticketId === rGm.id), true)

      const [tMissingAsgnQuiet] = domain.submit({
        opId: 'sub-missing-asgn',
        workspace,
        channel: { surface: 'agy-app', clientSessionId: 'win-lease' },
        message: 'missing-asgn',
        tasks: [{ title: 'Missing Asgn', instructions: 'w', mode: 'write', role: 'worker' }],
      })
      const rMa = domain.store.getTicketIndex(tMissingAsgnQuiet!.id)!
      domain.store.updateTicketIndex({
        ...rMa,
        poolKey: 'agy-app',
        status: 'needs_reconcile',
        stopTarget: 'cancelled',
        activeAssignmentId: 'asgn-ma',
        activeGeneration: 1,
      })
      domain.store.saveWorkerHandle({
        assignmentId: 'asgn-ma',
        ticketId: rMa.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'conv-ma',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-ma',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: workspace,
        dependencyReports: {},
        status: 'running',
        startedAt: clock.now(),
        endedAt: null,
      })
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-missing-asgn-quiet',
          id: rMa.id,
          action: 'cancel',
          adapters: { 'agy-app': quietAdapter },
          confirmNoActiveExecution: true,
          adminAuthorized: true,
        }),
        /--assignment/,
      )

      const helpOut = await runCliSubprocess(['--help'], homeDir)
      assert.equal(helpOut.code, 0)
      assert.match(helpOut.stdout, /--generation/, 'CLI 帮助必须包含可选参数 --generation')
    } finally {
      domain.close()
    }
  })
})

test('P0.1-R2-4 Hook 真实注册: 安装器生成的 AGY/Codex matcher 覆盖读取搜索目录工具且兼顾普通项目读取', async () => {
  await withTempDir('sa-p01-r2-hooks-', async dir => {
    const homeDir = join(dir, 'sa-home')
    const workspace = join(dir, 'project')
    const agyHooksPath = join(dir, 'agy-hooks.json')
    const codexHooksPath = join(dir, 'codex-hooks.json')
    mkdirSync(join(homeDir, 'admin'), { recursive: true })
    mkdirSync(join(homeDir, 'backups'), { recursive: true })
    mkdirSync(join(workspace, 'src'), { recursive: true })
    const adminTokenPath = join(homeDir, 'admin', 'admin.token')
    const backupFile = join(homeDir, 'backups', 'snap.sqlite')
    const projectFile = join(workspace, 'src', 'index.ts')
    writeFileSync(adminTokenPath, 'secret-admin-token-0123456789abcdef', { mode: 0o600 })
    writeFileSync(backupFile, 'backup-data', 'utf8')
    writeFileSync(projectFile, 'export const ok = true\n', 'utf8')
    writeFileSync(join(homeDir, 'auto-route-policy.json'), JSON.stringify({
      version: 1,
      defaultMode: 'auto-route',
      surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
      updatedAt: new Date().toISOString(),
    }), 'utf8')

    installHostHooks({
      agyHooksPath,
      codexHooksPath,
      hookScriptPath: HOOK_BIN,
      codexSurfaceEnabled: true,
    })

    const agyConfig = JSON.parse(readFileSync(agyHooksPath, 'utf8')) as Record<string, { PreToolUse: Array<{ matcher: string }> }>
    const codexConfig = JSON.parse(readFileSync(codexHooksPath, 'utf8')) as { hooks: { PreToolUse: Array<{ matcher?: string }> } }
    const agyMatcher = agyConfig['super-agent-auto-route']!.PreToolUse[0]!.matcher
    const codexMatcher = codexConfig.hooks.PreToolUse[0]!.matcher!
    const agyRe = new RegExp(`^(?:${agyMatcher})$`)
    const codexRe = new RegExp(`^(?:${codexMatcher})$`)

    const agyCases: Array<{ tool: string; badArgs: Record<string, unknown>; okArgs: Record<string, unknown> }> = [
      { tool: 'read_file', badArgs: { Path: adminTokenPath }, okArgs: { Path: projectFile } },
      { tool: 'view_file', badArgs: { AbsolutePath: adminTokenPath }, okArgs: { AbsolutePath: projectFile } },
      { tool: 'view_file_outline', badArgs: { AbsolutePath: backupFile }, okArgs: { AbsolutePath: projectFile } },
      { tool: 'view_code_item', badArgs: { File: adminTokenPath }, okArgs: { File: projectFile } },
      { tool: 'grep_search', badArgs: { SearchPath: homeDir, Query: 'secret' }, okArgs: { SearchPath: workspace, Query: 'ok' } },
      { tool: 'find_by_name', badArgs: { SearchDirectory: homeDir }, okArgs: { SearchDirectory: workspace } },
      { tool: 'list_dir', badArgs: { DirectoryPath: homeDir }, okArgs: { DirectoryPath: workspace } },
    ]
    for (const c of agyCases) {
      assert.equal(agyRe.test(c.tool), true, `AGY PreToolUse matcher 必须命中 ${c.tool}`)
      const deniedRouter = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        { conversationId: 'r-agy', workspacePaths: [workspace], toolCall: { name: c.tool, args: c.badArgs } },
      )
      assert.equal(JSON.parse(deniedRouter.stdout).decision, 'deny', `AGY Router ${c.tool} 敏感访问必须被拒绝`)
      const deniedWorker = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        { conversationId: 'w-agy', workspacePaths: [workspace], toolCall: { name: c.tool, args: c.badArgs } },
        { SA_WORKER_HOST: '1' },
      )
      assert.equal(JSON.parse(deniedWorker.stdout).decision, 'deny', `AGY Worker ${c.tool} 敏感访问必须被拒绝`)
      const allowedRouter = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        { conversationId: 'r-agy', workspacePaths: [workspace], toolCall: { name: c.tool, args: c.okArgs } },
      )
      assert.equal(JSON.parse(allowedRouter.stdout).decision, 'allow', `AGY Router ${c.tool} 普通项目读取必须放行`)
    }

    const codexCases: Array<{ tool: string; badArgs: Record<string, unknown>; badCwd?: string; okArgs: Record<string, unknown> }> = [
      { tool: 'Read', badArgs: { file_path: adminTokenPath }, okArgs: { file_path: projectFile } },
      { tool: 'Grep', badArgs: { pattern: 'secret', path: homeDir }, okArgs: { pattern: 'ok', path: workspace } },
      { tool: 'Grep', badArgs: { pattern: 'secret' }, badCwd: homeDir, okArgs: { pattern: 'ok', path: workspace } },
      { tool: 'Glob', badArgs: { pattern: '**/*', path: homeDir }, okArgs: { pattern: '**/*.ts', path: workspace } },
      { tool: 'LS', badArgs: { path: homeDir }, okArgs: { path: workspace } },
      { tool: 'read_file', badArgs: { Path: backupFile }, okArgs: { Path: projectFile } },
    ]
    for (const c of codexCases) {
      assert.equal(codexRe.test(c.tool), true, `Codex PreToolUse matcher 必须命中 ${c.tool}`)
      const blocked = await runHookSubprocess(
        ['--host', 'codex', '--event', 'PreToolUse', '--home', homeDir],
        { session_id: 'r-codex', cwd: c.badCwd ?? workspace, tool_name: c.tool, tool_input: c.badArgs },
      )
      assert.equal(JSON.parse(blocked.stdout).decision, 'block', `Codex ${c.tool} 敏感访问必须被拒绝`)
      const allowed = await runHookSubprocess(
        ['--host', 'codex', '--event', 'PreToolUse', '--home', homeDir],
        { session_id: 'r-codex', cwd: workspace, tool_name: c.tool, tool_input: c.okArgs },
      )
      assert.equal(JSON.parse(allowed.stdout).decision, undefined, `Codex ${c.tool} 普通项目读取必须放行`)
    }
  })
})

test('P0.1-R2-5 管理通道: Origin 403 拒放、Worker 环境标记拒载管理凭证与普通凭证 401', async () => {
  await withTempDir('sa-p01-r2-admin-', async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const allowedPanelOrigin = 'http://127.0.0.1:49999'
    const server = new CoordinatorServer({
      paths,
      port: 0,
      allowOrigins: [allowedPanelOrigin],
      adapters: { memory: new InMemoryExecutorAdapter() },
      watchdogIntervalMs: null,
    })
    await server.start()
    try {
      const adminToken = (server as unknown as { adminToken: string }).adminToken
      const [t] = server.domain.submit({
        opId: 'sub-admin-ch',
        workspace,
        channel: { surface: 'agy-app', clientSessionId: 'win-admin' },
        message: 'admin-ch',
        tasks: [{ title: 'Admin Channel', instructions: 'w', mode: 'write', role: 'worker' }],
      })
      const row = server.domain.store.getTicketIndex(t!.id)!
      const nowIso = new Date().toISOString()
      server.domain.store.updateTicketIndex({
        ...row,
        poolKey: 'agy-app',
        status: 'needs_reconcile',
        stopTarget: 'cancelled',
        activeAssignmentId: 'asgn-admin-1',
        activeGeneration: 1,
      })
      server.domain.store.saveWorkerHandle({
        assignmentId: 'asgn-admin-1',
        ticketId: row.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'conv-admin-404',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-admin-1',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: workspace,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      server.domain.store.acquireLease({
        ticketId: row.id,
        workspaceDir: workspace,
        repoCommonDir: workspace,
        assignmentId: 'asgn-admin-1',
        generation: 1,
        mode: 'write',
        dirty: false,
        acquiredAt: nowIso,
      })

      for (const origin of [
        allowedPanelOrigin,
        `http://127.0.0.1:${server.port}`,
        'https://evil.example',
        'null',
        'vscode-webview://panel-test',
        '',
      ]) {
        const res = await fetch(`http://127.0.0.1:${server.port}/admin/reconcile-cancel`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
            Origin: origin,
          },
          body: JSON.stringify({
            id: row.id,
            confirmNoActiveExecution: true,
            assignmentId: 'asgn-admin-1',
          }),
        })
        assert.equal(res.status, 403, `携带 Origin=${JSON.stringify(origin)} 调用 /admin/reconcile-cancel 必须返回 403`)
      }

      const panelRes = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.authToken}`,
          Origin: allowedPanelOrigin,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(panelRes.status, 200, '正常面板允许 Origin 访问 /mcp 不受影响')

      const authRes = await fetch(`http://127.0.0.1:${server.port}/admin/reconcile-cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.authToken}`,
        },
        body: JSON.stringify({
          id: row.id,
          confirmNoActiveExecution: true,
          assignmentId: 'asgn-admin-1',
        }),
      })
      assert.equal(authRes.status, 401, '普通 Router auth.token 调用 /admin/reconcile-cancel 必须返回 401')

      for (const [envKey, envVal] of [
        ['SA_WORKER_HOST', '1'],
        ['SA_ASSIGNMENT_ID', 'asgn-admin-1'],
        ['SA_TICKET_ID', row.id],
        ['CODEX_SANDBOX', 'seatbelt'],
      ] as const) {
        const workerCli = await runCliSubprocess(
          ['cancel', row.id, '--confirm-no-active-execution', '--assignment', 'asgn-admin-1'],
          homeDir,
          workspace,
          { [envKey]: envVal },
        )
        assert.notEqual(workerCli.code, 0, `Worker 环境标记 ${envKey} 下必须拒绝加载管理员凭证`)
        assert.match(workerCli.stderr, /Worker|执行环境|禁止/)
        assert.equal(server.domain.get(row.id)?.status, 'needs_reconcile')
      }

      const okAdminCli = await runCliSubprocess(
        ['cancel', row.id, '--confirm-no-active-execution', '--assignment', 'asgn-admin-1', '--reason', 'clean admin'],
        homeDir,
        workspace,
      )
      assert.equal(okAdminCli.code, 0, okAdminCli.stderr)
      assert.equal(server.domain.get(row.id)?.status, 'cancelled')
    } finally {
      await server.stop()
    }
  })
})
