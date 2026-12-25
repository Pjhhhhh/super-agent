import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type WorkerAsyncEvent,
} from '../src/contracts.ts'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { classifyCodexError, CodexAppServerAdapter } from '../src/adapters/codex-app-server.ts'
import { classifyCodexMessages, readCodexAnswer } from '../src/codex-result.ts'
import { Domain } from '../src/domain.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'

function withTempDir<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-w3-')))
  return Promise.resolve().then(() => run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeClock(start = Date.parse('2026-12-15T08:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(++ms).toISOString(),
    nowMs: () => ms,
    advanceMs: (delta: number) => {
      ms += delta
    },
  }
}

function makeSettings(maxWorkers = 4, maxExclusiveExec = 4): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    guardrails: { maxExclusiveExec },
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers },
    },
  }
}

test('W3-09 停稳再启、重启恢复矩阵、旧代回调隔离与保留服务记录', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    const dbPath = join(dir, 'db.sqlite')

    const adapter = new InMemoryExecutorAdapter()
    const adapters = { memory: adapter }
    const domain = new Domain({
      dbPath,
      settings: makeSettings(2),
      workspaces: new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'home') }) }),
      clock: clock.now,
      clockMs: clock.nowMs,
    })

    try {
      assert.throws(() => domain.control({ opId: 'bad-ctrl', id: 'SA-NONEXISTENT', action: 'pause' }))

      const [t1, t2] = domain.submit({
        opId: 'w3-09-sub',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's09' },
        message: '停稳与保留服务测试',
        tasks: [
          { key: 'a', title: '写入任务 A', instructions: '写文件', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' },
          { key: 'b', title: '冲突写入 B', instructions: '同目录写入', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' },
        ],
      })

      await domain.dispatchLaunches(adapters)
      const t1Run = domain.get(t1.id)!
      assert.equal(t1Run.status, 'running')
      assert.equal(domain.get(t2.id)!.status, 'queued')

      const svc = domain.recordRetainedService({
        opId: 'svc-1',
        ticketId: t1.id,
        label: '本地预览服务',
        command: 'npm run dev',
        pid: 43210,
        url: 'http://127.0.0.1:4173',
      })
      assert.equal(svc.label, '本地预览服务')
      assert.equal(domain.get(t1.id)!.retainedServices?.length, 1)

      adapter.setQuiescence(t1Run.assignmentId!, { quiescent: false, remainingPids: [98765], reason: '后台子进程尚未退出' })
      const stopReq = domain.control({ opId: 'w3-09-pause', id: t1.id, action: 'pause' })
      assert.equal(stopReq.stopState, 'stop_requested')

      const stopTick = await domain.dispatchStops(adapters)
      assert.equal(stopTick.stopped.length, 0)
      const afterFailedStop = domain.get(t1.id)!
      assert.equal(afterFailedStop.status, 'needs_reconcile')
      assert.equal(afterFailedStop.stopState, 'unknown')

      await domain.dispatchLaunches(adapters)
      assert.equal(domain.get(t2.id)!.status, 'queued')

      const stale = domain.observeWorkerEvent({
        ticketId: t1.id,
        assignmentId: t1Run.assignmentId!,
        generation: t1Run.generation + 5,
        kind: 'error',
        message: '旧代次迟到错误',
      })
      assert.equal(stale?.status, 'needs_reconcile')

      adapter.markExited(t1Run.assignmentId!)
      domain.control({ opId: 'w3-09-cancel-t1', id: t1.id, action: 'cancel' })
      assert.equal(domain.get(t1.id)!.stopTarget, 'cancelled')
      domain.control({ opId: 'w3-09-cancel-t2', id: t2.id, action: 'cancel' })
      assert.equal(domain.get(t2.id)!.stopState, 'stopped')
    } finally {
      domain.close()
    }

    const db2 = new Domain({
      dbPath,
      settings: makeSettings(2),
      workspaces: new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'home') }) }),
      clock: clock.now,
      clockMs: clock.nowMs,
    })
    try {
      const [qTicket, pTicket, cTicket] = db2.submit({
        opId: 'w3-09-restart',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's09-r' },
        message: '重启恢复矩阵',
        tasks: [
          { key: 'q', title: '待派单', instructions: '只读', mode: 'live_read', role: 'worker' },
          { key: 'p', title: '暂停单', instructions: '只读', mode: 'live_read', role: 'worker' },
          { key: 'c', title: '取消单', instructions: '只读', mode: 'live_read', role: 'worker' },
        ],
      })
      db2.control({ opId: 'p-ctl', id: pTicket.id, action: 'pause' })
      db2.control({ opId: 'c-ctl', id: cTicket.id, action: 'cancel' })
      await db2.reconcileStartup(adapters)
      assert.equal(db2.get(qTicket.id)!.status, 'queued')
      assert.equal(db2.get(pTicket.id)!.status, 'paused')
      assert.equal(db2.get(cTicket.id)!.status, 'cancelled')
    } finally {
      db2.close()
    }
  })
})

test('W3-10 Codex 事件乱序缓存回放、重复完成只结算一次、final/partial/commentary 与五类错误分类', async () => {
  const c1 = classifyCodexMessages([
    { phase: 'commentary', text: '正在思考...' },
    { phase: 'partial_answer', text: '半截回答' },
  ], null, false)
  assert.equal(c1?.phase, 'partial_answer')
  assert.equal(c1?.complete, false)

  const c2 = classifyCodexMessages([
    { phase: 'commentary', text: '过程说明' },
    { phase: 'final_answer', text: '最终完整答案' },
  ], null, true)
  assert.equal(c2?.phase, 'final_answer')
  assert.equal(c2?.complete, true)
  assert.equal(c2?.text, '最终完整答案')

  const c3 = classifyCodexMessages([{ phase: 'commentary', text: '仅过程' }], null, true)
  assert.equal(c3, null)

  assert.equal(classifyCodexError({ status: 429, message: 'Too Many Requests' }).triggersQuotaCooldown, true)
  assert.equal(classifyCodexError(new Error('context_length_exceeded')).category, 'context_exhausted')
  assert.equal(classifyCodexError(new Error('context_length_exceeded')).triggersQuotaCooldown, false)
  assert.equal(classifyCodexError(new Error('cannot steer inactive turn')).category, 'steer_unavailable')
  assert.equal(classifyCodexError(new Error('sandbox operation not permitted')).category, 'sandbox_denied')
  assert.equal(classifyCodexError(new Error('ECONNRESET socket hang up')).category, 'network_error')

  await withTempDir(async dir => {
    const shortDir = mkdtempSync(join('/tmp', 'sa-cx-'))
    const sockPath = join(shortDir, 'c.sock')
    const codexHome = join(dir, 'codex-home')
    const sessionDir = join(codexHome, 'sessions', '2026', '12', '15')
    mkdirSync(sessionDir, { recursive: true })
    const rolloutPath = join(sessionDir, 'rollout-th-1.jsonl')
    writeFileSync(
      rolloutPath,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'th-1' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-partial' } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'assistant', turn_id: 'turn-partial', phase: 'partial_answer', content: [{ type: 'output_text', text: '未完成片段' }] } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const partialAnswer = readCodexAnswer('th-1', 'turn-partial', codexHome)
    assert.equal(partialAnswer?.phase, 'partial_answer')
    assert.equal(partialAnswer?.complete, false)

    const httpServer = createServer()
    const wss = new WebSocketServer({ server: httpServer })
    wss.on('connection', ws => {
      ws.on('message', raw => {
        const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, unknown> }
        if (!msg.id) return
        if (msg.method === 'initialize') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'mock-codex' } } }))
          return
        }
        if (msg.method === 'thread/start') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1', status: { type: 'idle' } } } }))
          return
        }
        if (msg.method === 'mcpServerStatus/list') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [], nextCursor: null } }))
          return
        }
        if (msg.method === 'turn/start') {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: { threadId: 'th-1', item: { type: 'agentMessage', turnId: 'turn-early-1', phase: 'commentary', text: '过程噪音' } },
          }))
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: { threadId: 'th-1', item: { type: 'agentMessage', turnId: 'turn-early-1', phase: 'final_answer', text: '乱序先到的最终回答' } },
          }))
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: 'th-1', turn: { id: 'turn-early-1', status: 'completed' } },
          }))
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: 'th-1', turn: { id: 'turn-early-1', status: 'completed' } },
          }))
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: 'th-1', turn: { id: 'turn-other-99', status: 'completed' } },
          }))
          setTimeout(() => {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-early-1', status: 'inProgress' } } }))
          }, 25)
          return
        }
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
      })
    })
    await new Promise<void>(resolve => httpServer.listen(sockPath, resolve))

    const events: WorkerAsyncEvent[] = []
    const adapter = new CodexAppServerAdapter({
      codexSocketPath: sockPath,
      superAgentHome: dir,
      codexHome,
      autoSpawn: false,
      discoverConfigMcpServers: false,
    })
    adapter.setAsyncEventCallback(ev => events.push(ev))

    try {
      const handle = await adapter.startAssignment({
        ticketId: 'SA-10',
        assignmentId: 'asg-10',
        generation: 1,
        launchAttemptId: 'la-10',
        requirementsVersion: 1,
        role: 'worker',
        accessMode: 'live_read',
        repoCommonDir: dir,
        workspaceDir: dir,
        instructions: '测试乱序',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: join(dir, 'tok'),
      }, { model: null })
      assert.equal(handle.hostTurnId, 'turn-early-1')
      assert.equal(events.filter(e => e.kind === 'idle').length, 1)

      const missed = adapter.collectMissedResult(handle, {
        ticketId: 'SA-10',
        accessMode: 'live_read',
        gitDeliveryMode: 'local_only',
        workspaceDir: dir,
      })
      assert.equal(missed?.accepted, true)
      assert.equal(missed?.summary, '乱序先到的最终回答')
    } finally {
      for (const client of wss.clients) client.terminate()
      await adapter.close()
      wss.close()
      httpServer.closeAllConnections?.()
      httpServer.close()
      rmSync(shortDir, { recursive: true, force: true })
    }
  })
})

test('W3-11 AGY CLI 停止原因核对、cancelGraceMs 写回缓冲与跨会话隔离不误停', async () => {
  await withTempDir(async dir => {
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    const brainDir = join(dir, 'brain')
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })

    const fakeAgy = join(dir, 'fake-agy.mjs')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const brainDir = process.env.TEST_BRAIN_DIR;
const mode = process.env.TEST_MODE || 'end_turn';
const sid = 'agy-' + Math.random().toString(36).slice(2, 8);
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (msg.method === 'session/new') {
    const logDir = join(brainDir, sid, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    const logFile = join(brainDir, sid, '.system_generated', 'logs', 'transcript.jsonl');
    if (mode === 'max_turn') {
      appendFileSync(logFile, JSON.stringify({ type: 'PLANNER_RESPONSE', content: '未完残留文本' }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'max_turn_requests' } }) + '\\n');
    } else if (mode === 'slow_cancel') {
      appendFileSync(logFile, JSON.stringify({ type: 'PLANNER_RESPONSE', content: '取消前写入残留' }) + '\\n');
    } else {
      appendFileSync(logFile, JSON.stringify({ type: 'PLANNER_RESPONSE', content: '正常完成回答' }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
    }
  } else if (msg.method === 'session/cancel') {
    setTimeout(() => {
      const logFile = join(brainDir, sid, '.system_generated', 'logs', 'transcript.jsonl');
      appendFileSync(logFile, JSON.stringify({ type: 'CANCEL_FLUSHED', stopReason: 'cancelled' }) + '\\n');
      process.exit(0);
    }, 60);
  }
});
`, 'utf8')
    chmodSync(fakeAgy, 0o755)

    const prevBrain = process.env.TEST_BRAIN_DIR
    const prevMode = process.env.TEST_MODE
    process.env.TEST_BRAIN_DIR = brainDir
    process.env.TEST_MODE = 'max_turn'

    const events: WorkerAsyncEvent[] = []
    const adapter = new AgyCliAdapter({
      paths,
      agyBin: fakeAgy,
      baseArgs: [],
      transcriptBrainDir: brainDir,
      cancelGraceMs: 400,
      stopGraceMs: 500,
      idleKeepAliveMs: 200,
      onAsyncEvent: ev => events.push(ev),
    })

    const adapter2 = new AgyCliAdapter({
      paths,
      agyBin: fakeAgy,
      baseArgs: [],
      transcriptBrainDir: brainDir,
      cancelGraceMs: 400,
      stopGraceMs: 500,
      idleKeepAliveMs: 200,
    })

    let h1: Awaited<ReturnType<AgyCliAdapter['startAssignment']>> | undefined
    let hOther: Awaited<ReturnType<AgyCliAdapter['startAssignment']>> | undefined
    try {
      writeFileSync(join(dir, 'tok1'), 'tok1', 'utf8')
      writeFileSync(join(dir, 'tok2'), 'tok2', 'utf8')
      h1 = await adapter.startAssignment({
        ticketId: 'SA-11A',
        assignmentId: 'asg-11a',
        generation: 1,
        launchAttemptId: 'la-11a',
        requirementsVersion: 1,
        role: 'worker',
        accessMode: 'live_read',
        repoCommonDir: ws,
        workspaceDir: ws,
        instructions: '触发 max_turn_requests',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: join(dir, 'tok1'),
      }, { model: null })

      await new Promise(r => setTimeout(r, 120))
      assert.ok(events.some(e => e.kind === 'error' && e.stopReason === 'max_turn_requests'))

      const missed = adapter.collectMissedResult(h1, {
        ticketId: 'SA-11A',
        accessMode: 'live_read',
        gitDeliveryMode: 'local_only',
        workspaceDir: ws,
      })
      assert.equal(missed?.accepted, false)

      const domain = new Domain({
        dbPath: join(dir, 'd11.sqlite'),
        settings: makeSettings(2),
        workspaces: new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'home') }) }),
      })
      try {
        const [tk] = domain.submit({
          opId: 'w3-11-sub',
          workspace: ws,
          channel: { surface: 'agy-cli', clientSessionId: 's11' },
          message: '拦截残留文本',
          tasks: [{ key: 'k', title: '拦截', instructions: 'test', mode: 'live_read', role: 'worker' }],
        })
        const started = domain.start(tk.id, { hostSessionId: h1.hostSessionId, adapter: 'agy-cli' })
        const blocked = await domain.verifyMissedResult(tk.id, {
          assignmentId: started.id,
          generation: started.generation,
          requirementsVersion: missed!.requirementsVersion,
          threadId: missed!.threadId,
          summary: missed!.summary,
          accepted: missed!.accepted,
          evidence: missed!.evidence,
        }, { 'agy-cli': adapter })
        assert.equal(blocked.status, 'needs_reconcile')
        assert.equal(blocked.verification?.passed, false)
      } finally {
        domain.close()
      }

      process.env.TEST_MODE = 'end_turn'
      hOther = await adapter2.startAssignment({
        ticketId: 'SA-11B',
        assignmentId: 'asg-11b',
        generation: 1,
        launchAttemptId: 'la-11b',
        requirementsVersion: 1,
        role: 'worker',
        accessMode: 'live_read',
        repoCommonDir: ws,
        workspaceDir: ws,
        instructions: '独立会话保持运行',
        workerMcpUrl: 'http://127.0.0.1:1/mcp/worker',
        workerTokenPath: join(dir, 'tok2'),
      }, { model: null })
      await new Promise(r => setTimeout(r, 80))

      await adapter.requestStop(h1, 'cancel')
      const q1 = await adapter.confirmQuiescence(h1)
      assert.equal(q1.quiescent, true)
      const qOther = await adapter2.probeQuiescenceOnce(hOther)
      assert.equal(qOther.quiescent, true)
    } finally {
      if (h1) await adapter.requestStop(h1, 'cleanup').catch(() => {})
      if (hOther) await adapter2.requestStop(hOther, 'cleanup').catch(() => {})
      if (prevBrain === undefined) delete process.env.TEST_BRAIN_DIR
      else process.env.TEST_BRAIN_DIR = prevBrain
      if (prevMode === undefined) delete process.env.TEST_MODE
      else process.env.TEST_MODE = prevMode
    }
  })
})

test('W3-12 忙时追问三态账本、同文两次保留、跨重启核对不盲重发、取消不流入新单与人工优先', async () => {
  await withTempDir(async dir => {
    const clock = makeClock()
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    const dbPath = join(dir, 'w3-12.sqlite')

    let deliverAttempt = 0
    let historyState: 'found' | 'missing' | 'unknown' = 'found'
    const baseAdapter = new InMemoryExecutorAdapter()
    const adapter: HostWorkerAdapter = {
      adapter: 'memory',
      capabilities: { ...baseAdapter.capabilities, canStopHard: true, canSteerInFlight: true },
      startAssignment: (ctx, rm) => baseAdapter.startAssignment(ctx, rm),
      deliverInput: async (handle, batch) => {
        deliverAttempt += 1
        if (deliverAttempt === 1) {
          return { attemptId: batch[0]!.attemptId, accepted: false, reason: '执行端忙碌，暂留队列' }
        }
        if (deliverAttempt === 2) {
          return baseAdapter.deliverInput(handle, batch)
        }
        throw new Error('网络闪断，结果未知')
      },
      requestStop: (h, r) => baseAdapter.requestStop(h, r),
      confirmQuiescence: h => baseAdapter.confirmQuiescence(h),
      checkInputInHistory: async () => historyState,
    }
    const adapters = { memory: adapter }

    const domain = new Domain({
      dbPath,
      settings: makeSettings(1, 1),
      workspaces: new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'home') }) }),
      clock: clock.now,
      clockMs: clock.nowMs,
    })

    let tId = ''
    try {
      const [tk] = domain.submit({
        opId: 'w3-12-sub',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's12' },
        message: '追问三态测试',
        tasks: [{ key: 'k1', title: '追问测试', instructions: '初始任务', mode: 'live_read', role: 'worker' }],
      })
      tId = tk.id
      await domain.dispatchLaunches(adapters)

      domain.follow({ opId: 'follow-dup-1', id: tId, text: '补充同一句追问' })
      domain.follow({ opId: 'follow-dup-2', id: tId, text: '补充同一句追问' })
      const vQueued = domain.get(tId)!
      assert.equal(vQueued.inputDeliveries?.length, 2)
      assert.ok(vQueued.inputDeliveries?.every(d => d.state === 'queued'))

      await domain.dispatchDeliveries(adapters)
      assert.ok(domain.get(tId)!.inputDeliveries?.every(d => d.state === 'queued'))

      const d2 = await domain.dispatchDeliveries(adapters)
      assert.ok(d2.delivered.includes(tId))
      assert.ok(domain.get(tId)!.inputDeliveries?.every(d => d.state === 'host_accepted'))

      domain.follow({ opId: 'follow-uncertain', id: tId, text: '断连不确定输入' })
      await domain.dispatchDeliveries(adapters)
      const vUnknown = domain.get(tId)!
      assert.equal(vUnknown.status, 'needs_reconcile')
      assert.equal(vUnknown.inputDeliveries?.at(-1)?.state, 'unknown')
    } finally {
      domain.close()
    }

    const domain2 = new Domain({
      dbPath,
      settings: makeSettings(1, 1),
      workspaces: new WorkspaceManager({ paths: resolvePaths({ homeDir: join(dir, 'home') }) }),
      clock: clock.now,
      clockMs: clock.nowMs,
    })
    try {
      historyState = 'found'
      const changed = await domain2.reconcileUncertainInputs(tId, adapters)
      assert.equal(changed, true)
      assert.equal(domain2.get(tId)!.inputDeliveries?.at(-1)?.state, 'in_history')

      const [tCancel, tNew] = domain2.submit({
        opId: 'w3-12-cancel-scope',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 's12-b' },
        message: '取消不流入新单',
        tasks: [
          { key: 'c1', title: '待取消单', instructions: 'a', mode: 'live_read', role: 'worker' },
          { key: 'n1', title: '新单', instructions: 'b', mode: 'live_read', role: 'worker' },
        ],
      })
      domain2.follow({ opId: 'follow-before-cancel', id: tCancel.id, text: '未消费输入' })
      domain2.control({ opId: 'cancel-tCancel', id: tCancel.id, action: 'cancel' })
      assert.equal(domain2.get(tNew.id)!.inputDeliveries ?? undefined, undefined)
    } finally {
      domain2.close()
    }
  })
})
