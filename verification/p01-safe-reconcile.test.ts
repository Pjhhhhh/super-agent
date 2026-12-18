import assert from 'node:assert/strict'
import { execFile as execFileCb, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { WebSocketServer } from 'ws'
import { AgyAppAdapter } from '../src/adapters/agy-app.ts'
import { CodexAppServerAdapter } from '../src/adapters/codex-app-server.ts'
import { readCodexTurnCompletionEvidence } from '../src/codex-result.ts'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type ReconcileAuditRecord,
  type WorkerHandle,
} from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'

const execFileAsync = promisify(execFileCb)
const REPO_ROOT = resolve(import.meta.dirname, '..')
const CLI_BIN = join(REPO_ROOT, 'bin', 'super-agent.mjs')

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
): Promise<{ close: () => Promise<void> }> {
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
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN, ...args, '--home', homeDir], {
      encoding: 'utf8',
      env: { ...process.env, SUPER_AGENT_HOME: homeDir },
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

test('P0.1-1: Codex 离线 rollout 完结证据核对覆盖离线连接、notLoaded 与各类拒放反例', async () => {
  await withTempDir('sa-p01-codex-', async dir => {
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
      { timestamp: '2026-12-18T08:00:06.000Z', type: 'event_msg', payload: { type: 'token_count', info: {} } },
    ])
    const evDone = readCodexTurnCompletionEvidence(okThread, 'turn-1', codexHome)
    assert.equal(evDone.kind, 'completed')
    assert.equal(evDone.eventType, 'task_complete')

    const abortedThread = 'thr-p01-aborted'
    writeRollout(codexHome, abortedThread, [
      { timestamp: '2026-12-18T08:00:00.000Z', type: 'session_meta', payload: { id: abortedThread } },
      { timestamp: '2026-12-18T08:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-ab' } },
      { timestamp: '2026-12-18T08:00:02.000Z', type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn-ab', reason: 'interrupted' } },
    ])
    const evAborted = readCodexTurnCompletionEvidence(abortedThread, 'turn-ab', codexHome)
    assert.equal(evAborted.kind, 'completed')
    assert.equal(evAborted.eventType, 'turn_aborted')

    const wrongMetaThread = 'thr-p01-wrong-meta'
    writeRollout(codexHome, wrongMetaThread, [
      { type: 'session_meta', payload: { id: 'thr-other' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
    ])
    assert.equal(readCodexTurnCompletionEvidence(wrongMetaThread, 'turn-1', codexHome).kind, 'unknown')

    const wrongTurnThread = 'thr-p01-wrong-turn'
    writeRollout(codexHome, wrongTurnThread, [
      { type: 'session_meta', payload: { id: wrongTurnThread } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-other' } },
    ])
    assert.equal(readCodexTurnCompletionEvidence(wrongTurnThread, 'turn-1', codexHome).kind, 'unknown')

    const incompleteThread = 'thr-p01-incomplete'
    writeRollout(codexHome, incompleteThread, [
      { type: 'session_meta', payload: { id: incompleteThread } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    ])
    assert.equal(readCodexTurnCompletionEvidence(incompleteThread, 'turn-1', codexHome).kind, 'incomplete')

    const laterTurnThread = 'thr-p01-later-turn'
    writeRollout(codexHome, laterTurnThread, [
      { type: 'session_meta', payload: { id: laterTurnThread } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2' } },
    ])
    assert.equal(readCodexTurnCompletionEvidence(laterTurnThread, 'turn-1', codexHome).kind, 'unknown')
    assert.equal(readCodexTurnCompletionEvidence(laterTurnThread, 'turn-2', codexHome).kind, 'completed')

    const postUserThread = 'thr-p01-post-user'
    writeRollout(codexHome, postUserThread, [
      { type: 'session_meta', payload: { id: postUserThread } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'follow up' } },
    ])
    assert.equal(readCodexTurnCompletionEvidence(postUserThread, 'turn-1', codexHome).kind, 'unknown')

    const corruptedThread = 'thr-p01-corrupt'
    writeRollout(codexHome, corruptedThread, [
      { type: 'session_meta', payload: { id: corruptedThread } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
      '{"type":"event_msg","payload":',
    ])
    assert.equal(readCodexTurnCompletionEvidence(corruptedThread, 'turn-1', codexHome).kind, 'unknown')

    assert.equal(readCodexTurnCompletionEvidence('thr-p01-missing', 'turn-1', codexHome).kind, 'unknown')

    const sockDir = mkdtempSync('/tmp/sa-p01-s-')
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
    const qOfflineOk = await offlineAdapter.probeQuiescenceOnce(okHandle)
    assert.equal(qOfflineOk.quiescent, true)
    assert.equal(qOfflineOk.unknown, undefined)

    const qOfflineAborted = await offlineAdapter.probeQuiescenceOnce({
      ...okHandle,
      assignmentId: 'asgn-codex-aborted',
      hostSessionId: abortedThread,
      hostTurnId: 'turn-ab',
    })
    assert.equal(qOfflineAborted.quiescent, true)

    const qOfflineIncomplete = await offlineAdapter.probeQuiescenceOnce({
      ...okHandle,
      assignmentId: 'asgn-codex-inc',
      hostSessionId: incompleteThread,
      hostTurnId: 'turn-1',
    })
    assert.equal(qOfflineIncomplete.quiescent, false)
    assert.equal(qOfflineIncomplete.unknown, true)

    const residualAdapter = new CodexAppServerAdapter({
      superAgentHome: saHome,
      codexHome,
      codexSocketPath: join(sockDir, 'off2.sock'),
      autoSpawn: false,
      processScanner: () => [999991],
    })
    const qResidual = await residualAdapter.probeQuiescenceOnce(okHandle)
    assert.equal(qResidual.quiescent, false)
    assert.equal(qResidual.unknown, undefined)
    assert.deepEqual(qResidual.remainingPids, [999991])

    const sockPath = join(sockDir, 'live.sock')
    const threadStates: Record<string, Record<string, unknown>> = {
      [okThread]: { id: okThread, status: { type: 'notLoaded' }, turns: [] },
      [abortedThread]: { id: abortedThread, status: { type: 'active' }, turns: [{ id: 'turn-ab', status: 'inProgress' }] },
    }
    const mockSock = await startMinimalCodexSocket(sockPath, tid => threadStates[tid] ?? { id: tid, status: { type: 'notLoaded' }, turns: [] })
    const liveAdapter = new CodexAppServerAdapter({
      superAgentHome: saHome,
      codexHome,
      codexSocketPath: sockPath,
      autoSpawn: false,
      processScanner: () => [],
    })
    try {
      await liveAdapter.ensureConnected()
      const qNotLoaded = await liveAdapter.probeQuiescenceOnce(okHandle)
      assert.equal(qNotLoaded.quiescent, true)

      const qLiveActive = await liveAdapter.probeQuiescenceOnce({
        ...okHandle,
        assignmentId: 'asgn-codex-active',
        hostSessionId: abortedThread,
        hostTurnId: 'turn-ab',
      })
      assert.equal(qLiveActive.quiescent, false)
      assert.equal(qLiveActive.unknown, undefined)
    } finally {
      await liveAdapter.close()
      await mockSock.close()
      rmSync(sockDir, { recursive: true, force: true })
    }

    const clock = makeClock()
    const domain = new Domain({ dbPath: join(dir, 'state.sqlite'), clock: clock.now, clockMs: clock.nowMs })
    try {
      const [submitted] = domain.submit({
        opId: 'sub-codex-offline',
        workspace,
        channel: { surface: 'codex-cli', clientSessionId: 'codex-win-1' },
        message: 'check offline codex completion',
        tasks: [{ title: 'Codex historical read', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      const row = domain.store.getTicketIndex(submitted!.id)!
      domain.store.updateTicketIndex({
        ...row,
        status: 'needs_reconcile',
        activeAssignmentId: okHandle.assignmentId,
        activeGeneration: 1,
        waitReason: '旧连接中断',
      })
      domain.store.saveWorkerHandle({
        assignmentId: okHandle.assignmentId,
        ticketId: row.id,
        generation: 1,
        adapter: 'codex-app-server',
        hostSessionId: okThread,
        hostTurnId: 'turn-1',
        pgid: null,
        launchAttemptId: 'la-1',
        requirementsVersion: 1,
        accessMode: 'live_read',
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
        assignmentId: okHandle.assignmentId,
        generation: 1,
        mode: 'live_read',
        dirty: false,
        acquiredAt: clock.now(),
      })

      const cancelled = await domain.reconcile({
        opId: 'rec-codex-offline-ok',
        id: row.id,
        action: 'cancel',
        adapters: { 'codex-app-server': offlineAdapter },
        confirmNoActiveExecution: false,
      })
      assert.equal(cancelled.status, 'cancelled')
      assert.equal(domain.store.listLeases().length, 0)
      const audits = domain.getReconcileAudit(row.id)
      assert.equal(audits.length, 1)
      assert.equal(audits[0]!.mode, 'quiescent_verified')
      assert.equal(audits[0]!.probeState, 'quiescent')
      assert.equal(audits[0]!.confirmNoActiveExecution, false)
    } finally {
      domain.close()
      await offlineAdapter.close()
      await residualAdapter.close()
    }
  })
})

test('P0.1-2: Domain.reconcile 静默三分法严格拦截活跃执行与未知句柄重试，受控核销未知句柄并释放 dirty 写租约', async () => {
  await withTempDir('sa-p01-trichotomy-', async dir => {
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })
    const clock = makeClock()
    const domain = new Domain({ dbPath: join(dir, 'state.sqlite'), clock: clock.now, clockMs: clock.nowMs })
    let sleeperPid: number | null = null
    try {
      const channel = { surface: 'agy-app' as const, clientSessionId: 'win-trich' }
      const [tActive] = domain.submit({
        opId: 'sub-active',
        workspace,
        channel,
        message: 'active write',
        tasks: [{ title: 'Active Write', instructions: 'write', mode: 'write', role: 'worker' }],
      })
      const child = domain.spawnChildTicket({
        opId: 'spawn-child',
        parentTicketId: tActive!.id,
        title: 'Child Task',
        instructions: 'child',
        mode: 'live_read',
      })
      assert.equal(domain.get(child.id)?.status, 'queued')
      const activeRow = domain.store.getTicketIndex(tActive!.id)!
      domain.store.updateTicketIndex({
        ...activeRow,
        status: 'needs_reconcile',
        activeAssignmentId: 'asgn-active',
        activeGeneration: 1,
        waitReason: '陈旧原因-active',
      })
      domain.store.saveWorkerHandle({
        assignmentId: 'asgn-active',
        ticketId: activeRow.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'conv-active',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-active',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: workspace,
        dependencyReports: {},
        status: 'running',
        startedAt: clock.now(),
        endedAt: null,
      })
      domain.store.acquireLease({
        ticketId: activeRow.id,
        workspaceDir: workspace,
        repoCommonDir: workspace,
        assignmentId: 'asgn-active',
        generation: 1,
        mode: 'write',
        dirty: true,
        acquiredAt: clock.now(),
      })

      const activeAdapter = Object.assign(new InMemoryExecutorAdapter(), {
        confirmQuiescence: async () => ({ quiescent: false, reason: '最新探针确认正在执行写操作' }),
      }) as unknown as HostWorkerAdapter

      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-active-cancel',
          id: activeRow.id,
          action: 'cancel',
          adapters: { 'agy-app': activeAdapter },
          confirmNoActiveExecution: true,
        }),
        /已确认存在活跃执行/,
      )
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-active-retry',
          id: activeRow.id,
          action: 'retry',
          adapters: { 'agy-app': activeAdapter },
          confirmNoActiveExecution: true,
        }),
        /已确认存在活跃执行/,
      )
      assert.equal(domain.get(activeRow.id)?.status, 'needs_reconcile')
      assert.equal(domain.get(activeRow.id)?.waitReason, '最新探针确认正在执行写操作')
      assert.equal(domain.store.listLeases().some(l => l.ticketId === activeRow.id), true)
      assert.equal(domain.getReconcileAudit(activeRow.id).length, 0)

      const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        detached: true,
        stdio: 'ignore',
      })
      sleeper.unref()
      assert.ok(sleeper.pid && sleeper.pid > 1)
      sleeperPid = sleeper.pid

      const [tPgid] = domain.submit({
        opId: 'sub-pgid',
        workspace,
        channel: { surface: 'agy-cli', clientSessionId: 'win-pgid' },
        message: 'pgid check',
        tasks: [{ title: 'PGID Write', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      const pgidRow = domain.store.getTicketIndex(tPgid!.id)!
      domain.store.updateTicketIndex({
        ...pgidRow,
        status: 'needs_reconcile',
        activeAssignmentId: 'asgn-pgid',
        activeGeneration: 1,
        waitReason: '陈旧原因-pgid',
      })
      domain.store.saveWorkerHandle({
        assignmentId: 'asgn-pgid',
        ticketId: pgidRow.id,
        generation: 1,
        adapter: 'agy-cli',
        hostSessionId: 'sess-pgid',
        hostTurnId: null,
        pgid: sleeperPid,
        launchAttemptId: 'la-pgid',
        requirementsVersion: 1,
        accessMode: 'live_read',
        workspaceDir: workspace,
        dependencyReports: {},
        status: 'running',
        startedAt: clock.now(),
        endedAt: null,
      })

      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-pgid-alive',
          id: pgidRow.id,
          action: 'cancel',
          adapters: {},
          confirmNoActiveExecution: true,
        }),
        /仍存在活跃进程/,
      )
      assert.match(domain.get(pgidRow.id)?.waitReason ?? '', /仍存在活跃进程/)

      process.kill(-sleeperPid, 'SIGKILL')
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(-sleeperPid, 0)
          await sleep(25)
        } catch {
          break
        }
      }
      sleeperPid = null

      const pgidCancelled = await domain.reconcile({
        opId: 'rec-pgid-dead-cancel',
        id: pgidRow.id,
        action: 'cancel',
        adapters: {},
        confirmNoActiveExecution: true,
        reason: '进程组已退出且执行端缺失，人工核销',
        actor: { surface: 'agy-cli', clientSessionId: 'win-pgid' },
      })
      assert.equal(pgidCancelled.status, 'cancelled')
      const pgidAudit = domain.getReconcileAudit(pgidRow.id)
      assert.equal(pgidAudit.length, 1)
      assert.equal(pgidAudit[0]!.mode, 'manual_unknown_handle')
      assert.equal(pgidAudit[0]!.probeState, 'adapter_missing')
      assert.equal(pgidAudit[0]!.note, '进程组已退出且执行端缺失，人工核销')

      const unknownAdapter = Object.assign(new InMemoryExecutorAdapter(), {
        confirmQuiescence: async () => ({
          quiescent: false,
          unknown: true,
          reason: 'Antigravity 桌面对话查询返回 404，无法确认是否已停止',
        }),
      }) as unknown as HostWorkerAdapter

      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-unk-retry',
          id: activeRow.id,
          action: 'retry',
          adapters: { 'agy-app': unknownAdapter },
          confirmNoActiveExecution: true,
        }),
        /禁止自动重试/,
      )
      assert.equal(domain.get(activeRow.id)?.waitReason, 'Antigravity 桌面对话查询返回 404，无法确认是否已停止')

      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-unk-cancel-unconfirmed',
          id: activeRow.id,
          action: 'cancel',
          adapters: { 'agy-app': unknownAdapter },
          confirmNoActiveExecution: false,
        }),
        /confirmNoActiveExecution: true/,
      )

      domain.store.saveDoc('takeover_migration', activeRow.id, { opId: 'mig-freeze', phase: 'stopping', frozen: true })
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-frozen',
          id: activeRow.id,
          action: 'cancel',
          adapters: { 'agy-app': unknownAdapter },
          confirmNoActiveExecution: true,
        }),
        /冻结期间禁止执行核对操作/,
      )
      domain.store.deleteDoc('takeover_migration', activeRow.id)

      const writeOff = await domain.reconcile({
        opId: 'rec-unk-cancel-confirmed',
        id: activeRow.id,
        action: 'cancel',
        adapters: { 'agy-app': unknownAdapter },
        confirmNoActiveExecution: true,
        reason: '人工确认无残留执行并释放 dirty 写锁',
        actor: channel,
      })
      assert.equal(writeOff.status, 'cancelled')
      assert.equal(domain.get(child.id)?.status, 'cancelled')
      assert.equal(domain.store.listLeases().some(l => l.ticketId === activeRow.id), false)
      assert.equal(domain.store.getWorkerHandle('asgn-active')?.status, 'stopped')

      const audits = domain.getReconcileAudit(activeRow.id)
      assert.equal(audits.length, 1)
      assert.equal(audits[0]!.mode, 'manual_unknown_handle')
      assert.equal(audits[0]!.probeState, 'unknown')
      assert.equal(audits[0]!.leaseMode, 'write')
      assert.equal(audits[0]!.leaseDirty, true)
      assert.equal(audits[0]!.actorSurface, 'agy-app')
      assert.equal(audits[0]!.actorSessionId, 'win-trich')
      assert.equal(audits[0]!.note, '人工确认无残留执行并释放 dirty 写锁')

      const replayed = await domain.reconcile({
        opId: 'rec-unk-cancel-confirmed',
        id: activeRow.id,
        action: 'cancel',
        adapters: { 'agy-app': unknownAdapter },
        confirmNoActiveExecution: true,
        reason: '人工确认无残留执行并释放 dirty 写锁',
        actor: channel,
      })
      assert.equal(replayed.status, 'cancelled')
      assert.equal(domain.getReconcileAudit(activeRow.id).length, 1)

      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-unk-cancel-confirmed',
          id: activeRow.id,
          action: 'cancel',
          adapters: { 'agy-app': unknownAdapter },
          confirmNoActiveExecution: true,
          reason: '不同说明',
        }),
        /已用于其他请求/,
      )

      const [tNoHandle] = domain.submit({
        opId: 'sub-no-handle',
        workspace,
        channel,
        message: 'no handle write',
        tasks: [{ title: 'No Handle Write', instructions: 'w', mode: 'write', role: 'worker' }],
      })
      const noHandleRow = domain.store.getTicketIndex(tNoHandle!.id)!
      domain.store.updateTicketIndex({
        ...noHandleRow,
        status: 'needs_reconcile',
        activeAssignmentId: null,
        activeGeneration: 1,
        waitReason: '陈旧无句柄原因',
      })
      await assert.rejects(
        () => domain.reconcile({
          opId: 'rec-nh-fail',
          id: noHandleRow.id,
          action: 'retry',
          confirmNoActiveExecution: false,
        }),
        /缺少外部句柄/,
      )
      assert.match(domain.get(noHandleRow.id)?.waitReason ?? '', /缺少外部句柄/)
      const retriedNoHandle = await domain.reconcile({
        opId: 'rec-nh-retry',
        id: noHandleRow.id,
        action: 'retry',
        confirmNoActiveExecution: true,
        reason: '核实启动前中断无句柄后重试',
        actor: channel,
      })
      assert.equal(retriedNoHandle.status, 'queued')
      const nhAudits = domain.getReconcileAudit(noHandleRow.id)
      assert.equal(nhAudits.length, 1)
      assert.equal(nhAudits[0]!.mode, 'manual_no_handle')
      assert.equal(nhAudits[0]!.probeState, 'no_handle')
      assert.equal(nhAudits[0]!.action, 'retry')
      assert.equal(nhAudits[0]!.note, '核实启动前中断无句柄后重试')
    } finally {
      if (sleeperPid) {
        try { process.kill(-sleeperPid, 'SIGKILL') } catch {}
      }
      domain.close()
    }
  })
})

test('P0.1-3: 历史 unknown 与 needs_reconcile dirty 写单经合法状态流转安全核销、刷新探针原因并支持核销审计隔离查询', async () => {
  await withTempDir('sa-p01-coordinator-', async dir => {
    const homeDir = join(dir, 'home')
    const workA = join(dir, 'repo-a')
    const workB = join(dir, 'repo-b')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workA, { recursive: true })
    mkdirSync(workB, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const agyStub = await startMockAgyAppServer({ notFound: true })
    const agyAppAdapter = new AgyAppAdapter({ endpoint: agyStub.endpoint, quiescenceTimeoutMs: 0 })
    const server = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { 'agy-app': agyAppAdapter },
    })
    await server.start()
    try {
      const channel = { surface: 'agy-app' as const, clientSessionId: 'legacy-win-1' }
      const [tUnk, tNr] = server.domain.submit({
        opId: 'sub-legacy-pair',
        workspace: workA,
        channel,
        message: 'legacy pair',
        tasks: [
          { title: 'Legacy Unknown Write', instructions: 'u', mode: 'write', role: 'worker' },
          { title: 'Legacy NeedsReconcile Dirty Write', instructions: 'n', mode: 'write', role: 'worker' },
        ],
      })
      const nowIso = new Date().toISOString()

      const r1 = server.domain.store.getTicketIndex(tUnk!.id)!
      server.domain.store.updateTicketIndex({
        ...r1,
        poolKey: 'agy-app',
        status: 'unknown' as unknown as typeof r1.status,
        activeAssignmentId: 'legacy-asgn-unk',
        activeGeneration: 1,
      })
      server.domain.store.saveWorkerHandle({
        assignmentId: 'legacy-asgn-unk',
        ticketId: r1.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'legacy-unk-404',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-unk',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: workA,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      server.domain.store.acquireLease({
        ticketId: r1.id,
        workspaceDir: workA,
        repoCommonDir: workA,
        assignmentId: 'legacy-asgn-unk',
        generation: 1,
        mode: 'write',
        dirty: true,
        acquiredAt: nowIso,
      })

      const r2 = server.domain.store.getTicketIndex(tNr!.id)!
      server.domain.store.updateTicketIndex({
        ...r2,
        poolKey: 'agy-app',
        status: 'needs_reconcile',
        stopTarget: 'cancelled',
        waitReason: '陈旧测试等待原因',
        activeAssignmentId: 'legacy-asgn-nr',
        activeGeneration: 1,
      })
      server.domain.store.saveWorkerHandle({
        assignmentId: 'legacy-asgn-nr',
        ticketId: r2.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'legacy-nr-404',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-nr',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: workA,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      server.domain.store.acquireLease({
        ticketId: r2.id,
        workspaceDir: workA,
        repoCommonDir: workA,
        assignmentId: 'legacy-asgn-nr',
        generation: 1,
        mode: 'write',
        dirty: true,
        acquiredAt: nowIso,
      })

      const sidOwner = await mcpInit(server.port, server.authToken, {
        'x-super-agent-surface': 'agy-app',
        'x-super-agent-client-session': 'legacy-win-1',
        'x-super-agent-workspace-encoded': encodeURIComponent(workA),
      })

      const directUnk = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        id: r1.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        reason: '尝试跳过 unknown 状态核销',
      })
      assert.match(directUnk.body.error?.message ?? '', /仅 needs_reconcile 状态允许使用 confirmNoActiveExecution/)
      assert.equal(String(server.domain.get(r1.id)?.status), 'unknown')

      const normalCancelUnk = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        id: r1.id,
        action: 'cancel',
      })
      assert.equal(normalCancelUnk.body.error, undefined)
      for (let i = 0; i < 60 && server.domain.get(r1.id)?.status !== 'needs_reconcile'; i++) {
        await sleep(20)
      }
      assert.equal(server.domain.get(r1.id)?.status, 'needs_reconcile')
      assert.match(server.domain.get(r1.id)?.waitReason ?? '', /404|停止确认未静默/)

      const probeR2WithoutConfirm = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        id: r2.id,
        action: 'cancel',
      })
      assert.match(probeR2WithoutConfirm.body.error?.message ?? '', /confirmNoActiveExecution: true/)
      assert.match(server.domain.get(r2.id)?.waitReason ?? '', /404/)
      assert.notEqual(server.domain.get(r2.id)?.waitReason, '陈旧测试等待原因')

      assert.equal(server.domain.hasInFlightLegacyAgyAppExecutions(), true)

      const confirmR1 = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        opId: 'op-p01-confirm-r1',
        id: r1.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        reason: '核实旧 unknown 单无残留执行',
      })
      assert.equal(confirmR1.body.error, undefined)
      assert.equal(server.domain.get(r1.id)?.status, 'cancelled')

      const confirmR1Replay = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        opId: 'op-p01-confirm-r1',
        id: r1.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        reason: '核实旧 unknown 单无残留执行',
      })
      assert.equal(confirmR1Replay.body.error, undefined)
      assert.equal(server.domain.getReconcileAudit(r1.id).length, 1)

      const confirmR2 = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        id: r2.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        reason: '核实旧 dirty 单无残留执行',
      })
      assert.equal(confirmR2.body.error, undefined)
      assert.equal(server.domain.get(r2.id)?.status, 'cancelled')
      assert.equal(server.domain.store.listLeases().length, 0)
      assert.equal(server.domain.hasInFlightLegacyAgyAppExecutions(), false)

      const readAudit = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_read', {
        ref: `reconcile-audit:${r1.id}`,
      })
      assert.equal(readAudit.body.error, undefined)
      const auditItems = readAudit.body.result?.structuredContent?.items as Array<Record<string, unknown>>
      assert.equal(auditItems.length, 1)
      assert.equal(auditItems[0]!.mode, 'manual_unknown_handle')
      assert.equal(auditItems[0]!.leaseDirty, true)
      assert.equal(auditItems[0]!.note, '核实旧 unknown 单无残留执行')

      const readTicket = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_read', {
        ref: `ticket:${r1.id}`,
      })
      const ticketItems = readTicket.body.result?.structuredContent?.items as Array<Record<string, unknown>>
      assert.equal(ticketItems.some(item => item.kind === 'reconcile_audit'), true)

      const sidOtherWs = await mcpInit(server.port, server.authToken, {
        'x-super-agent-surface': 'agy-app',
        'x-super-agent-client-session': 'legacy-win-1',
        'x-super-agent-workspace-encoded': encodeURIComponent(workB),
      })
      const crossWsRead = await mcpCallRaw(server.port, server.authToken, sidOtherWs, 'sa_read', {
        ref: `reconcile-audit:${r1.id}`,
      })
      assert.match(crossWsRead.body.error?.message ?? '', /找不到当前工作区内的引用/)
    } finally {
      await server.stop()
      await agyStub.close()
    }
  })
})

test('P0.1-4: MCP 与真实 CLI 子进程严格校验人工确认参数、权限边界与活跃执行拒绝', async () => {
  await withTempDir('sa-p01-cli-mcp-', async dir => {
    const homeDir = join(dir, 'home')
    const workA = join(dir, 'repo-a')
    const workB = join(dir, 'repo-b')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workA, { recursive: true })
    mkdirSync(workB, { recursive: true })
    const paths = resolvePaths({ homeDir })

    const activeMode = { notFound: false, runState: 'RUN_STATE_RUNNING' }
    const agyStub = await startMockAgyAppServer(activeMode)
    const agyAppAdapter = new AgyAppAdapter({ endpoint: agyStub.endpoint, quiescenceTimeoutMs: 0 })
    const settings: HostRoutingSettings = {
      ...DEFAULT_HOST_ROUTING_SETTINGS,
      pools: {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
        'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers: 2 },
      },
    }
    const server = new CoordinatorServer({
      paths,
      port: 0,
      settings,
      adapters: { 'agy-app': agyAppAdapter },
    })
    await server.start()
    try {
      const ownerChannel = { surface: 'agy-app' as const, clientSessionId: 'owner-win' }
      const [ticket] = server.domain.submit({
        opId: 'sub-cli-bound',
        workspace: workA,
        channel: ownerChannel,
        message: 'controlled write-off',
        tasks: [{ title: 'Controlled Write-Off', instructions: 'w', mode: 'write', role: 'worker' }],
      })
      const child = server.domain.spawnChildTicket({
        opId: 'spawn-cli-child',
        parentTicketId: ticket!.id,
        title: 'Protected Child',
        instructions: 'c',
        mode: 'live_read',
      })
      const row = server.domain.store.getTicketIndex(ticket!.id)!
      const nowIso = new Date().toISOString()
      server.domain.store.updateTicketIndex({
        ...row,
        poolKey: 'agy-app',
        status: 'needs_reconcile',
        activeAssignmentId: 'asgn-cli-1',
        activeGeneration: 1,
        waitReason: '旧原因',
      })
      server.domain.store.saveWorkerHandle({
        assignmentId: 'asgn-cli-1',
        ticketId: row.id,
        generation: 1,
        adapter: 'agy-app',
        hostSessionId: 'conv-cli-1',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-cli-1',
        requirementsVersion: 1,
        accessMode: 'write',
        workspaceDir: workA,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      server.domain.store.acquireLease({
        ticketId: row.id,
        workspaceDir: workA,
        repoCommonDir: workA,
        assignmentId: 'asgn-cli-1',
        generation: 1,
        mode: 'write',
        dirty: true,
        acquiredAt: nowIso,
      })

      const sidOwner = await mcpInit(server.port, server.authToken, {
        'x-super-agent-surface': 'agy-app',
        'x-super-agent-client-session': 'owner-win',
        'x-super-agent-workspace-encoded': encodeURIComponent(workA),
      })

      const activeDenied = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        id: row.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        reason: '误判为无活跃执行',
      })
      assert.match(activeDenied.body.error?.message ?? '', /已确认存在活跃执行/)
      assert.equal(server.domain.store.getTicketIndex(row.id)?.stopTarget, null)
      assert.equal(server.domain.get(child.id)?.status, 'queued')
      assert.match(server.domain.get(row.id)?.waitReason ?? '', /仍在运行/)

      activeMode.notFound = true

      const sidUnbound = await mcpInit(server.port, server.authToken)
      const errUnbound = await mcpCallRaw(server.port, server.authToken, sidUnbound, 'sa_control', {
        id: row.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        surface: 'agy-app',
        clientSessionId: 'owner-win',
      })
      assert.match(errUnbound.body.error?.message ?? '', /拒绝未绑定或仅 surface 会话/)

      const sidSurfaceOnly = await mcpInit(server.port, server.authToken, {
        'x-super-agent-surface': 'agy-app',
      })
      const errSurfaceOnly = await mcpCallRaw(server.port, server.authToken, sidSurfaceOnly, 'sa_control', {
        id: row.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
      })
      assert.match(errSurfaceOnly.body.error?.message ?? '', /拒绝未绑定或仅 surface 会话/)

      const sidMux = await mcpInit(server.port, server.authToken, {
        'x-super-agent-surface': 'agy-app',
        'x-super-agent-multiplexed': '1',
      })
      const errMuxNoClient = await mcpCallRaw(server.port, server.authToken, sidMux, 'sa_control', {
        id: row.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
      })
      assert.match(errMuxNoClient.body.error?.message ?? '', /禁止使用合成会话 ID/)

      const sidOtherWin = await mcpInit(server.port, server.authToken, {
        'x-super-agent-surface': 'agy-app',
        'x-super-agent-client-session': 'other-win',
        'x-super-agent-workspace-encoded': encodeURIComponent(workA),
      })
      const errOtherWin = await mcpCallRaw(server.port, server.authToken, sidOtherWin, 'sa_control', {
        id: row.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
      })
      assert.match(errOtherWin.body.error?.message ?? '', /当前前台不持有该工单/)

      const errBadRev = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        id: row.id,
        action: 'cancel',
        confirmNoActiveExecution: true,
        foregroundRevision: 99,
      })
      assert.match(errBadRev.body.error?.message ?? '', /前台版本已变化/)

      const errPause = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        id: row.id,
        action: 'pause',
        confirmNoActiveExecution: true,
      })
      assert.match(errPause.body.error?.message ?? '', /pause 不支持 confirmNoActiveExecution/)

      const errReasonOnly = await mcpCallRaw(server.port, server.authToken, sidOwner, 'sa_control', {
        id: row.id,
        action: 'cancel',
        reason: 'missing confirm flag',
      })
      assert.match(errReasonOnly.body.error?.message ?? '', /reason 仅可配合 confirmNoActiveExecution: true 使用/)

      const fgRes = await fetch(`http://127.0.0.1:${server.port}/router/foreground`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${server.authToken}`,
        },
        body: JSON.stringify({
          id: row.id,
          action: 'cancel',
          surface: 'agy-app',
          clientSessionId: 'owner-win',
          workspace: workA,
          foregroundRevision: 0,
          confirmNoActiveExecution: true,
        }),
      })
      assert.equal(fgRes.status, 400)
      const fgBody = await fgRes.json() as { error?: string }
      assert.match(fgBody.error ?? '', /人工核销请通过 sa_control 或 CLI 执行/)

      const cliPause = await runCliSubprocess(['pause', row.id, '--confirm-no-active-execution', '--surface', 'agy-app', '--session', 'owner-win'], homeDir)
      assert.notEqual(cliPause.code, 0)
      assert.match(cliPause.stderr, /pause 不支持 --confirm-no-active-execution/)

      const cliReasonOnly = await runCliSubprocess(['cancel', row.id, '--reason', 'orphan'], homeDir)
      assert.notEqual(cliReasonOnly.code, 0)
      assert.match(cliReasonOnly.stderr, /--reason 仅可配合 --confirm-no-active-execution 使用/)

      const cliNoIdentity = await runCliSubprocess(['cancel', row.id, '--confirm-no-active-execution'], homeDir)
      assert.notEqual(cliNoIdentity.code, 0)
      assert.match(cliNoIdentity.stderr, /必须提供 --surface 与 --session/)

      const cliWrongHolder = await runCliSubprocess([
        'cancel', row.id, '--confirm-no-active-execution',
        '--surface', 'agy-app', '--session', 'intruder-win',
      ], homeDir)
      assert.notEqual(cliWrongHolder.code, 0)
      assert.match(cliWrongHolder.stderr, /当前前台不持有该工单/)

      const cliWrongWs = await runCliSubprocess([
        'cancel', row.id, '--confirm-no-active-execution',
        '--surface', 'agy-app', '--session', 'owner-win', '--workspace', workB,
      ], homeDir)
      assert.notEqual(cliWrongWs.code, 0)
      assert.match(cliWrongWs.stderr, /目标不属于当前工作区/)

      const cliResumeUnknown = await runCliSubprocess([
        'resume', row.id, '--confirm-no-active-execution',
        '--surface', 'agy-app', '--session', 'owner-win', '--workspace', workA,
      ], homeDir)
      assert.notEqual(cliResumeUnknown.code, 0)
      assert.match(cliResumeUnknown.stderr, /禁止自动重试/)

      const cliOk = await runCliSubprocess([
        'cancel', row.id, '--confirm-no-active-execution',
        '--surface', 'agy-app', '--session', 'owner-win', '--revision', '0',
        '--workspace', workA, '--reason', 'CLI 核实 404 且无残留进程',
      ], homeDir)
      assert.equal(cliOk.code, 0, cliOk.stderr)
      const parsedOut = JSON.parse(cliOk.stdout) as { ticket?: { status?: string } }
      assert.equal(parsedOut.ticket?.status, 'cancelled')
      assert.equal(server.domain.get(child.id)?.status, 'cancelled')
      assert.equal(server.domain.store.listLeases().length, 0)

      const cliRead = await runCliSubprocess(['read', `reconcile-audit:${row.id}`], homeDir)
      assert.equal(cliRead.code, 0, cliRead.stderr)
      const auditPage = JSON.parse(cliRead.stdout) as { items: ReconcileAuditRecord[] }
      assert.equal(auditPage.items.length, 1)
      assert.equal(auditPage.items[0]!.mode, 'manual_unknown_handle')
      assert.equal(auditPage.items[0]!.actorSurface, 'agy-app')
      assert.equal(auditPage.items[0]!.actorSessionId, 'owner-win')
      assert.equal(auditPage.items[0]!.note, 'CLI 核实 404 且无残留进程')

      const [tStopErr] = server.domain.submit({
        opId: 'sub-stop-err',
        workspace: workA,
        channel: ownerChannel,
        message: 'stop err',
        tasks: [{ title: 'Stop Err', instructions: 's', mode: 'live_read', role: 'worker' }],
      })
      const stopRow = server.domain.store.getTicketIndex(tStopErr!.id)!
      server.domain.store.updateTicketIndex({
        ...stopRow,
        status: 'needs_reconcile',
        stopTarget: 'cancelled',
        activeAssignmentId: 'asgn-stop-err',
        activeGeneration: 1,
        waitReason: '陈旧停止原因',
      })
      server.domain.store.saveWorkerHandle({
        assignmentId: 'asgn-stop-err',
        ticketId: stopRow.id,
        generation: 1,
        adapter: 'agy-cli',
        hostSessionId: 'sess-stop-err',
        hostTurnId: null,
        pgid: null,
        launchAttemptId: 'la-stop-err',
        requirementsVersion: 1,
        accessMode: 'live_read',
        workspaceDir: workA,
        dependencyReports: {},
        status: 'running',
        startedAt: nowIso,
        endedAt: null,
      })
      const stopSummary = await server.domain.dispatchStops({})
      assert.equal(stopSummary.errors.some(e => e.ticketId === stopRow.id), true)
      assert.match(server.domain.get(stopRow.id)?.waitReason ?? '', /停止时无法连接执行端/)
    } finally {
      await server.stop()
      await agyStub.close()
    }
  })
})
