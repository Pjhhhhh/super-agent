/** @author Pjh */
import assert from 'node:assert/strict'
import { execFile as execFileCb, spawn } from 'node:child_process'
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { AgyAppAdapter } from '../src/adapters/agy-app.ts'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { readAgyTranscriptUsage } from '../src/adapters/agy-transcript.ts'
import { readCodexRolloutUsage, resolveCodexRolloutPath } from '../src/adapters/codex-transcript.ts'
import { buildCodexHostGuardProfile } from '../src/adapters/seatbelt.ts'
import { computeEffectiveTokens, DEFAULT_AUTO_ROUTE_POLICY, DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { OutboxRelay } from '../src/outbox-relay.ts'
import { resolvePaths } from '../src/paths.ts'
import { SourcePoller, type SourcePollComment } from '../src/source-poller.ts'

const execFile = promisify(execFileCb)
const CLI_BIN = resolve(process.cwd(), 'bin/super-agent.mjs')
const HOOK_BIN = resolve(process.cwd(), 'bin/auto-route-hook.mjs')

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'sa-perf-test-'))
  try {
    await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function makeMemorySettings(): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], adapter: 'memory' as unknown as 'agy-app', maxWorkers: 8 },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], adapter: 'memory' as unknown as 'agy-cli', maxWorkers: 8 },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], adapter: 'memory' as unknown as 'codex-app-server', maxWorkers: 8 },
    },
  }
}

test('P1. sa_status/sa_worker_progress/sa_worker_report 省略 instructions 且 sa_read 保留全文，且 host_session_id 索引存在', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo')
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: makeMemorySettings(),
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
    })
    const port = await coordinator.start()
    const uniqueNeedle = 'UNIQUE_INSTRUCTIONS_SENTINEL_998877'
    const longInstructions = `${uniqueNeedle}\n` + '详细验收边界条件。'.repeat(200)

    try {
      const idxRows = coordinator.domain.store.db.prepare("PRAGMA index_list('sa_worker_handle')").all() as Array<{ name?: string }>
      assert.ok(
        idxRows.some(row => row.name === 'sa_worker_handle_host_session'),
        'sa_worker_handle 应建立 sa_worker_handle_host_session 索引',
      )

      const initRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = initRes.headers.get('mcp-session-id')!
      const callRouter = async (id: number, name: string, args: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${coordinator.authToken}`,
            'Mcp-Session-Id': sid,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
        })
        return (await res.json()) as { result: { content: Array<{ text: string }>; structuredContent: any } }
      }

      const sub = await callRouter(2, 'sa_submit', {
        workspace,
        surface: 'codex-cli',
        clientSessionId: 'compact-sess',
        message: '提交测试任务',
        tasks: [{ title: 'T1', instructions: longInstructions, mode: 'live_read', role: 'worker' }],
      })
      const ticketId = sub.result.structuredContent.tickets[0].id as string
      const ticketFull = coordinator.domain.get(ticketId)!
      assert.ok(ticketFull.assignmentId)

      const statusRes = await callRouter(3, 'sa_status', { all: true })
      const statusText = statusRes.result.content[0]!.text
      assert.equal(statusText.includes(uniqueNeedle), false, 'sa_status content[0].text 不应包含工单 instructions 全文')
      assert.equal(
        JSON.stringify(statusRes.result.structuredContent).includes(uniqueNeedle),
        false,
        'sa_status structuredContent 不应包含工单 instructions 全文',
      )
      assert.equal(statusRes.result.structuredContent.tickets[0].instructions, undefined)

      const workerToken = readFileSync(
        coordinator.domain.workerTokenPathFor(ticketId, ticketFull.assignmentId!, ticketFull.generation),
        'utf8',
      ).trim()
      const callWorker = async (id: number, name: string, args: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerToken}` },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
        })
        return (await res.json()) as { result: { content: Array<{ text: string }>; structuredContent: any } }
      }

      const progRes = await callWorker(10, 'sa_worker_progress', { checkpoint: 'step-1' })
      assert.equal(progRes.result.content[0]!.text.includes(uniqueNeedle), false, 'sa_worker_progress 不应回灌 instructions 全文')
      assert.equal(progRes.result.structuredContent.instructions, undefined)

      adapter.markExited(ticketFull.assignmentId!)
      const repRes = await callWorker(11, 'sa_worker_report', { summary: 'done', accepted: true })
      assert.equal(repRes.result.content[0]!.text.includes(uniqueNeedle), false, 'sa_worker_report 不应回灌 instructions 全文')
      assert.equal(repRes.result.structuredContent.status, 'completed')

      const readRes = await callRouter(4, 'sa_read', { ref: `ticket:${ticketId}` })
      assert.equal(
        JSON.stringify(readRes.result.structuredContent).includes(uniqueNeedle),
        true,
        'sa_read 必须保留完整 instructions 读取能力',
      )
    } finally {
      await coordinator.stop()
    }
  })
})

test('P2. Watchdog.inspectOnce 对运行中 agy-app Worker 走 probeQuiescenceOnce 并发探测而不触发 15s 轮询', async () => {
  await withTempDir(async dir => {
    let getConversationCalls = 0
    let convSeq = 0
    const mockLs = createServer((req, res) => {
      if (req.url?.includes('CreateConversation')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ conversation: { id: `conv-p2-${++convSeq}` } }))
        return
      }
      if (req.url?.includes('GetConversation')) {
        getConversationCalls++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ state: { runState: 'RUN_STATE_RUNNING' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({}))
    })
    await new Promise<void>(resolve => mockLs.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLs.address() as { port: number }).port

    const homeDir = join(dir, 'home')
    const repo = join(dir, 'repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(repo, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const agyAdapter = new AgyAppAdapter({
      paths,
      endpoint: { address: `127.0.0.1:${port}`, csrfToken: 'test-csrf' },
      quiescencePollMs: 50,
      quiescenceTimeoutMs: 5_000,
      autoArchive: false,
    })
    const settings: HostRoutingSettings = {
      ...DEFAULT_HOST_ROUTING_SETTINGS,
      pools: {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
        'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], adapter: 'agy-app', maxWorkers: 8 },
      },
    }
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings,
      adapters: { 'agy-app': agyAdapter },
      watchdogIntervalMs: null,
    })
    await coordinator.start()

    try {
      for (let i = 0; i < 3; i++) {
        const [tk] = coordinator.domain.submit({
          opId: `p2-sub-${i}`,
          workspace: repo,
          message: `task ${i}`,
          channel: { surface: 'agy-app', clientSessionId: `tab-${i}` },
          tasks: [{ title: `T-${i}`, instructions: 'run', mode: 'live_read', role: 'worker' }],
        })
        coordinator.domain.start(tk!.id, { hostSessionId: `conv-p2-${i}`, adapter: 'agy-app' })
      }

      const t0 = Date.now()
      const report = await coordinator.watchdog.inspectOnce()
      const elapsedMs = Date.now() - t0
      assert.equal(report.inspectedCount, 3)
      assert.equal(report.reconciled.length, 0)
      assert.equal(getConversationCalls, 3, '3 个运行中 Worker 每轮 inspectOnce 应仅发 3 次 GetConversation')
      assert.ok(elapsedMs < 2000, `inspectOnce 不得阻塞进入 5s/15s confirmQuiescence 轮询 (实际 ${elapsedMs}ms)`)
    } finally {
      await coordinator.stop()
      await new Promise<void>(resolve => mockLs.close(() => resolve()))
    }
  })
})

test('P3. agy-transcript 增量累加与重复 step_index 覆盖结果精确一致', async () => {
  await withTempDir(async dir => {
    const file = join(dir, 'transcript.jsonl')
    writeFileSync(file, [
      JSON.stringify({ step_index: 0, input_tokens: 100, cache_read_tokens: 50, cache_write_tokens: 10, output_tokens: 20, reasoning_tokens: 5, created_at: '2026-12-11T00:00:01Z' }),
      JSON.stringify({ step_index: 1, input_tokens: 200, cache_read_tokens: 100, cache_write_tokens: 0, output_tokens: 30, reasoning_tokens: 10, created_at: '2026-12-11T00:00:02Z' }),
    ].join('\n') + '\n')

    const u1 = readAgyTranscriptUsage({ transcriptPath: file, source: 'agy-app' })
    assert.ok(u1)
    assert.equal(u1.inputTokens, 450)
    assert.equal(u1.outputTokens, 50)
    assert.equal(u1.totalTokens, 500)

    appendFileSync(file, JSON.stringify({
      step_index: 1,
      input_tokens: 300,
      cache_read_tokens: 120,
      cache_write_tokens: 5,
      output_tokens: 40,
      reasoning_tokens: 15,
      created_at: '2026-12-11T00:00:03Z',
    }) + '\n')

    const u2 = readAgyTranscriptUsage({ transcriptPath: file, source: 'agy-app' })
    assert.ok(u2)
    assert.equal(u2.inputTokens, 150 + 420)
    assert.equal(u2.cachedInputTokens, 170)
    assert.equal(u2.cacheWriteInputTokens, 15)
    assert.equal(u2.outputTokens, 60)
    assert.equal(u2.reasoningOutputTokens, 20)
    assert.equal(u2.totalTokens, 630)
  })
})

test('P4. codex-transcript 缺失会话负缓存生效，避免重复目录扫描', async () => {
  await withTempDir(async dir => {
    const codexHome = join(dir, 'codex-home')
    const sessionsDir = join(codexHome, 'sessions', '2026', '12', '11')
    mkdirSync(sessionsDir, { recursive: true })
    const threadId = `neg-cache-${Date.now()}`

    const first = resolveCodexRolloutPath({ codexHomeDir: codexHome, threadId })
    assert.equal(first, null)

    const created = join(sessionsDir, `rollout-2026-12-11-${threadId}.jsonl`)
    writeFileSync(created, JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
    }) + '\n')

    const second = readCodexRolloutUsage({ codexHomeDir: codexHome, threadId })
    assert.equal(second, null, '15s TTL 内应命中负缓存直接返回 null 而不重复递归扫描')
  })
})

async function runHookInput(args: string[], input: Record<string, unknown>): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [HOOK_BIN, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += String(d) })
    child.stderr.on('data', d => { stderr += String(d) })
    child.on('error', reject)
    child.on('close', code => resolvePromise({ code: code ?? 1, stdout, stderr }))
    child.stdin.end(JSON.stringify(input))
  })
}

test('P5. 显式开启 auto-route、目录自动继承、schedule 拦截、PostToolUse 派单停轮与 await-outbox 响应式唤醒', async () => {
  assert.equal(DEFAULT_AUTO_ROUTE_POLICY.defaultMode, 'passthrough')

  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-wakeup')
    mkdirSync(workspace, { recursive: true })
    const realWorkspace = realpathSync(workspace)
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: makeMemorySettings(),
      adapters: { memory: adapter },
      coalesceMs: 30,
      residentRouterHandler: async () => ({ reply: '已收到' }),
    })
    await coordinator.start()

    try {
      const initRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'x-super-agent-workspace': workspace,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = initRes.headers.get('mcp-session-id')!

      const submitOmitted = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'Mcp-Session-Id': sid,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'sa_submit',
            arguments: {
              opId: 'p5-omit-ws',
              surface: 'agy-app',
              clientSessionId: 'conv-p5-1',
              message: '省略 workspace 测试',
              tasks: [{ title: 't1', instructions: 'run', mode: 'write', role: 'worker' }],
            },
          },
        }),
      })
      const submitJson = (await submitOmitted.json()) as { result: { structuredContent: any } }
      const sc = submitJson.result.structuredContent
      assert.equal(sc.workspace, realWorkspace)
      assert.equal(sc.tickets[0].workspace, realWorkspace)
      assert.ok(String(sc.notice).includes('t1'))
      assert.equal(String(sc.notice).includes(realWorkspace), false)
      const ticketId = sc.tickets[0].id as string
      assert.equal(String(sc.notice).includes(ticketId), false)

      await execFile(CLI_BIN, ['on', '--home', homeDir])
      const denySchedule = await runHookInput(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'conv-p5-1',
          toolCall: { name: 'schedule', args: { DurationSeconds: 10, Prompt: 'poll' } },
          workspacePaths: [workspace],
        },
      )
      assert.equal(denySchedule.code, 0)
      const denyJson = JSON.parse(denySchedule.stdout)
      assert.equal(denyJson.decision, 'deny')
      assert.ok(String(denyJson.reason).includes('schedule'))

      const trustedNodeQuoted = `'${resolve(process.execPath).replaceAll("'", "'\\''")}'`
      const trustedCliQuoted = `'${realpathSync(CLI_BIN).replaceAll("'", "'\\''")}'`
      const allowAwait = await runHookInput(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'conv-p5-1',
          toolCall: { name: 'run_command', args: { CommandLine: `${trustedNodeQuoted} ${trustedCliQuoted} await-outbox --session conv-p5-1 --surface agy-app --home '${homeDir.replaceAll("'", "'\\''")}'` } },
          workspacePaths: [workspace],
        },
      )
      assert.equal(allowAwait.code, 0)
      assert.equal(JSON.parse(allowAwait.stdout).decision, 'allow')

      const postAgy = await runHookInput(
        ['--host', 'agy', '--event', 'PostToolUse', '--home', homeDir],
        {
          conversationId: 'conv-p5-1',
          toolCall: { name: 'sa_submit', args: { surface: 'agy-app' } },
          toolResponse: { isError: false },
          workspacePaths: [workspace],
        },
      )
      assert.equal(postAgy.code, 0)
      const postAgyJson = JSON.parse(postAgy.stdout) as Record<string, unknown>
      assert.deepEqual(postAgyJson, {})
      assert.equal('injectSteps' in postAgyJson, false)
      assert.equal('overwriteResult' in postAgyJson, false)

      const preAgy = await runHookInput(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'conv-p5-1',
          invocationNum: 0,
          lastUserInput: '请继续后台任务',
          workspacePaths: [workspace],
        },
      )
      assert.equal(preAgy.code, 0)
      const preAgyJson = JSON.parse(preAgy.stdout) as { terminationBehavior?: string; errorMessage?: unknown; injectSteps?: Array<{ errorMessage?: { userMessage?: string }; systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } } }> }
      assert.equal(preAgyJson.terminationBehavior, 'terminate')
      assert.equal(preAgyJson.errorMessage, undefined)
      assert.ok(typeof (preAgyJson.injectSteps?.[0]?.errorMessage?.userMessage ?? preAgyJson.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown) === 'string')

      const postCodex = await runHookInput(
        ['--host', 'codex', '--event', 'PostToolUse', '--home', homeDir],
        {
          session_id: 'codex-p5-1',
          tool_name: 'mcp__super-agent__sa_submit',
          tool_input: { surface: 'codex-cli' },
          tool_response: { isError: false },
          cwd: workspace,
        },
      )
      assert.equal(postCodex.code, 0)
      assert.deepEqual(JSON.parse(postCodex.stdout), {})

      const awaitProc = execFile(
        CLI_BIN,
        ['await-outbox', '--session', 'conv-p5-1', '--surface', 'agy-app', '--home', homeDir, '--timeout', '10'],
        { encoding: 'utf8' },
      )
      await coordinator.runDispatchTick()
      const ticketAfterSpawn = coordinator.domain.get(ticketId)!
      adapter.markExited(ticketAfterSpawn.assignmentId!)
      const workerToken = readFileSync(
        coordinator.domain.workerTokenPathFor(ticketId, ticketAfterSpawn.assignmentId!, ticketAfterSpawn.generation),
        'utf8',
      ).trim()
      await fetch(`http://127.0.0.1:${coordinator.port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'sa_worker_report', arguments: { summary: 'p5 done', accepted: true } },
        }),
      })
      const { stdout: wakeupOut } = await awaitProc
      assert.ok(wakeupOut.includes('[Super Agent Wakeup]') && wakeupOut.includes(ticketId) && wakeupOut.includes('completed'))
    } finally {
      await coordinator.stop()
    }
  })
})

test('P6. 外部注入无显式 onTokenUsage 的 AgyCliAdapter 自动绑定回调并采集 transcript Token', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-agy-usage')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })

    const fakeSessionId = 'fake-agy-usage-sess-1'
    const fakeLogsDir = join(dir, '.gemini', 'antigravity-cli', 'brain', fakeSessionId, '.system_generated', 'logs')
    mkdirSync(fakeLogsDir, { recursive: true })
    const fakeScript = join(dir, 'fake-agy.mjs')
    writeFileSync(fakeScript, `
      import { writeFileSync } from 'node:fs'
      import readline from 'node:readline'
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
      rl.on('line', line => {
        const msg = JSON.parse(line)
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
        } else if (msg.method === 'session/new') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: '${fakeSessionId}' } }) + '\\n')
        } else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
        } else if (msg.method === 'session/prompt') {
          writeFileSync('${join(fakeLogsDir, 'transcript.jsonl')}', JSON.stringify({
            step_index: 1,
            input_tokens: 1200,
            cache_read_tokens: 300,
            output_tokens: 80,
            created_at: '2026-12-12T00:00:01Z',
          }) + '\\n')
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
          setTimeout(() => process.exit(0), 20)
        }
      })
    `)

    const agyCliAdapter = new AgyCliAdapter({
      paths,
      agyBin: process.execPath,
      baseArgs: [fakeScript],
      homeEnvDir: dir,
    })
    assert.equal(agyCliAdapter.hasExplicitTokenUsageCallback(), false)

    const settings: HostRoutingSettings = {
      ...DEFAULT_HOST_ROUTING_SETTINGS,
      pools: {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
        'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], adapter: 'agy-cli', maxWorkers: 4 },
      },
    }
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings,
      adapters: { 'agy-cli': agyCliAdapter },
      coalesceMs: 30,
    })
    await coordinator.start()
    try {
      assert.equal(agyCliAdapter.hasExplicitTokenUsageCallback(), true, 'CoordinatorServer 必须自动绑定 onTokenUsage')
      const submitted = coordinator.domain.submit({
        opId: 'p6-sub-1',
        workspace,
        message: '验证 AgyCliAdapter 自动 Token 采集',
        channel: { surface: 'agy-cli', clientSessionId: 'p6-router-1' },
        tasks: [{ title: 'P6 Task', instructions: 'run', mode: 'write', role: 'worker' }],
      })
      const ticketId = submitted[0]!.id
      await coordinator.runDispatchTick()

      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        const cur = coordinator.domain.get(ticketId)
        if (cur?.tokenUsage && cur.tokenUsage.totalTokens > 0) break
        await new Promise(r => setTimeout(r, 40))
      }
      const finalTicket = coordinator.domain.get(ticketId)!
      assert.ok(finalTicket.tokenUsage, 'ticket.tokenUsage 不得为 null')
      assert.equal(finalTicket.tokenUsage.inputTokens, 1500)
      assert.equal(finalTicket.tokenUsage.outputTokens, 80)
      assert.equal(finalTicket.tokenUsage.totalTokens, 1580)
    } finally {
      await coordinator.stop()
    }
  })
})

test('P7. 事件驱动与 Thread 订阅直通：Fast Path 绕过 Router、sa_subscribe、Slow Path 与 Hook /t 直通', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-threads')
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: makeMemorySettings(),
      adapters: { memory: adapter },
      coalesceMs: 30,
      residentRouterHandler: async () => ({ reply: '已收到' }),
    })
    await coordinator.start()

    try {
      const initRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'x-super-agent-workspace': workspace,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = initRes.headers.get('mcp-session-id')!

      const callRouter = async (id: number, name: string, args: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${coordinator.authToken}`,
            'Mcp-Session-Id': sid,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
        })
        return (await res.json()) as { result: { structuredContent: any } }
      }

      await fetch(`http://127.0.0.1:${coordinator.port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ surface: 'codex-cli', clientSessionId: 'p7-router', workspace, status: 'active' }),
      })

      const subRes = await callRouter(2, 'sa_submit', {
        opId: 'p7-sub-1',
        surface: 'codex-cli',
        clientSessionId: 'p7-router',
        threads: ['github:demo/repo#42'],
        message: '处理 PR #42',
        tasks: [{ title: 'PR #42', instructions: 'fix PR', mode: 'live_read', role: 'worker' }],
      })
      const ticketId = subRes.result.structuredContent.tickets[0].id as string
      await coordinator.runDispatchTick()
      const runningTicket = coordinator.domain.get(ticketId)!
      assert.ok(runningTicket.assignmentId)

      const fastEvtRes = await fetch(`http://127.0.0.1:${coordinator.port}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({
          opId: 'p7-evt-fast',
          source: 'github',
          thread: 'github:demo/repo#42',
          workspace,
          text: 'CI 报错：请顺便修掉 lint',
          human: true,
        }),
      })
      const fastEvt = (await fastEvtRes.json()) as { route: string; fanoutTicketIds: string[] }
      assert.equal(fastEvt.route, 'fast_path_direct')
      assert.deepEqual(fastEvt.fanoutTicketIds, [ticketId])
      const delivered = adapter.inspectSession(runningTicket.assignmentId!)?.deliveredInputs ?? []
      assert.ok(delivered.some(d => d.text.includes('CI 报错：请顺便修掉 lint')), 'Fast Path 必须直通给在跑 Worker')

      const { stdout: cliEvtOut } = await execFile(
        CLI_BIN,
        ['event', '--home', homeDir, '--source', 'github', '--thread', 'github:demo/repo#42', '--workspace', workspace, '--text', 'CLI 直通补充'],
        { encoding: 'utf8' },
      )
      assert.equal(JSON.parse(cliEvtOut).route, 'fast_path_direct')
      assert.ok((adapter.inspectSession(runningTicket.assignmentId!)?.deliveredInputs ?? []).some(d => d.text.includes('CLI 直通补充')))

      const dynSub = await callRouter(3, 'sa_subscribe', {
        opId: 'p7-dyn-sub',
        action: 'subscribe',
        ticketId,
        thread: 'topic:auth-fix',
        contextOnly: true,
      })
      assert.equal(dynSub.result.structuredContent.threadKey, 'topic:auth-fix')

      const dynUnsub = await callRouter(4, 'sa_subscribe', {
        opId: 'p7-dyn-unsub',
        action: 'unsubscribe',
        ticketId,
        thread: 'topic:auth-fix',
      })
      assert.equal(dynUnsub.result.structuredContent.unsubscribed, true)

      const slowEvtRes = await fetch(`http://127.0.0.1:${coordinator.port}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({
          opId: 'p7-evt-slow',
          source: 'github',
          thread: 'github:demo/repo#999',
          workspace,
          text: '全新未订阅 Issue #999',
          human: true,
        }),
      })
      const slowEvt = (await slowEvtRes.json()) as { route: string; fanoutTicketIds: string[] }
      assert.equal(slowEvt.route, 'slow_path_router')
      assert.deepEqual(slowEvt.fanoutTicketIds, [])
      const outbox = coordinator.domain.store.listRecentOutbox(20)
      assert.ok(outbox.some(item => item.text.includes('[新事件待评估]') && item.text.includes('github:demo/repo#999')))

      const hookFast = await runHookInput(
        ['--host', 'codex', '--event', 'UserPromptSubmit', '--home', homeDir],
        {
          session_id: 'p7-router',
          prompt: `/t ${ticketId} 请加一段单元测试`,
          cwd: workspace,
        },
      )
      assert.equal(hookFast.code, 0)
      const ctx = JSON.parse(hookFast.stdout).reason ?? ''
      assert.ok(ctx.includes('Fast Path') && ctx.includes(ticketId))
      assert.ok((adapter.inspectSession(runningTicket.assignmentId!)?.deliveredInputs ?? []).some(d => d.text.includes('请加一段单元测试')))

      const curLive = coordinator.domain.get(ticketId)!
      adapter.markExited(curLive.assignmentId!)
      await coordinator.domain.complete(ticketId, {
        assignmentId: curLive.assignmentId!,
        generation: curLive.generation,
        requirementsVersion: curLive.requirementsVersion,
        accepted: true,
        summary: '只读示例完成，释放工作区以便写入测试',
      }, adapter)

      const writeSubRes = await callRouter(5, 'sa_submit', {
        opId: 'p7-sub-write',
        workspace,
        surface: 'codex-cli',
        clientSessionId: 'p7-router',
        threads: ['github:demo/repo#43'],
        message: '处理写入 PR #43',
        tasks: [{ title: 'PR #43 Write', instructions: 'modify PR #43', mode: 'write', role: 'worker' }],
      })
      const writeTicketId = writeSubRes.result.structuredContent.tickets[0].id as string
      await coordinator.runDispatchTick()
      const writeRunning = coordinator.domain.get(writeTicketId)!
      assert.equal(writeRunning.status, 'running')
      assert.ok(writeRunning.assignmentId)

      const writeExtRes = await fetch(`http://127.0.0.1:${coordinator.port}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({
          opId: 'p7-write-ext-1',
          source: 'github',
          thread: 'github:demo/repo#43',
          workspace,
          text: '外部评论请求改写函数签名',
          human: true,
        }),
      })
      const writeExtJson = (await writeExtRes.json()) as { route: string; fanoutTicketIds: string[] }
      assert.equal(writeExtJson.route, 'fast_path_direct')
      assert.deepEqual(writeExtJson.fanoutTicketIds, [writeTicketId])
      const { stdout: cliWriteOut } = await execFile(
        CLI_BIN,
        ['event', '--home', homeDir, '--source', 'github', '--thread', 'github:demo/repo#43', '--workspace', workspace, '--text', 'CLI 第二条写入外部评论'],
        { encoding: 'utf8' },
      )
      assert.equal(JSON.parse(cliWriteOut).route, 'fast_path_direct')
      assert.equal(
        (adapter.inspectSession(writeRunning.assignmentId!)?.deliveredInputs ?? []).some(d => d.text.includes('外部评论请求改写函数签名')),
        false,
        '未审批外部事件绝不能直通写单 Worker',
      )
      const writePendingAtts = coordinator.domain.store.listAttentions(writeTicketId)
        .filter(a => a.status === 'pending' && a.assignmentId.startsWith('event-approval:'))
      assert.equal(writePendingAtts.length, 2)
      const writeAtt1 = writePendingAtts[0]!
      const writeAtt2 = writePendingAtts[1]!

      const approveWrite1 = await callRouter(6, 'sa_resolve_attention', {
        opId: 'p7-write-allow-1',
        surface: 'codex-cli',
        clientSessionId: 'p7-router',
        attentionId: writeAtt1.id,
        allow: true,
        foregroundRevision: coordinator.domain.store.foregroundRevision(writeTicketId),
      })
      assert.ok(['pause_requested', 'queued', 'launching', 'running'].includes(approveWrite1.result.structuredContent.ticket.status))
      await coordinator.runDispatchTick()
      await coordinator.runDispatchTick()
      const writeGen2 = coordinator.domain.get(writeTicketId)!
      assert.equal(writeGen2.status, 'running')
      assert.ok(adapter.inspectSession(writeGen2.assignmentId!)?.ctx.instructions.includes('外部评论请求改写函数签名'))
      assert.equal(adapter.inspectSession(writeGen2.assignmentId!)?.ctx.instructions.includes('CLI 第二条写入外部评论'), false)

      await callRouter(7, 'sa_resolve_attention', {
        opId: 'p7-write-allow-2',
        surface: 'codex-cli',
        clientSessionId: 'p7-router',
        attentionId: writeAtt2.id,
        allow: true,
        foregroundRevision: coordinator.domain.store.foregroundRevision(writeTicketId),
      })
      await coordinator.runDispatchTick()
      assert.ok(
        (adapter.inspectSession(writeGen2.assignmentId!)?.deliveredInputs ?? []).some(d => d.text.includes('CLI 第二条写入外部评论')),
        '运行中批准的第二条外部事件必须送达写单 Worker',
      )

      const writeDynSub = await callRouter(8, 'sa_subscribe', {
        opId: 'p7-write-dyn-sub',
        surface: 'codex-cli',
        clientSessionId: 'p7-router',
        action: 'subscribe',
        ticketId: writeTicketId,
        thread: 'topic:write-ctx',
        contextOnly: true,
      })
      assert.equal(writeDynSub.result.structuredContent.threadKey, 'topic:write-ctx')
      const writeDynUnsub = await callRouter(9, 'sa_subscribe', {
        opId: 'p7-write-dyn-unsub',
        surface: 'codex-cli',
        clientSessionId: 'p7-router',
        action: 'unsubscribe',
        ticketId: writeTicketId,
        thread: 'topic:write-ctx',
      })
      assert.equal(writeDynUnsub.result.structuredContent.unsubscribed, true)

      const hookWrite = await runHookInput(
        ['--host', 'codex', '--event', 'UserPromptSubmit', '--home', homeDir],
        {
          session_id: 'p7-router',
          prompt: `/t ${writeTicketId} 本地补充要求：补充类型检查`,
          cwd: workspace,
        },
      )
      assert.equal(hookWrite.code, 0)
      await coordinator.runDispatchTick()
      assert.ok((adapter.inspectSession(writeGen2.assignmentId!)?.deliveredInputs ?? []).some(d => d.text.includes('本地补充要求：补充类型检查')))
    } finally {
      await coordinator.stop()
    }
  })
})

test('P8. AgyAppAdapter.hasPendingBackgroundTask 结构化过滤源码正则字面量并准确识别合法后台任务', async () => {
  await withTempDir(async dir => {
    const brainDir = join(dir, 'brain')
    const convId = 'conv-p8-1'
    const logsDir = join(brainDir, convId, '.system_generated', 'logs')
    mkdirSync(logsDir, { recursive: true })

    const transcriptPath = join(logsDir, 'transcript.jsonl')
    writeFileSync(transcriptPath, [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: 'const BACKGROUND_TASK_START_PATTERN = /Tool is running as a background task with task id: ([^\\s\\\\"]+)/',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        content: 'Read file: const re = /Tool is running as a background task with task id: (([^/',
      }),
    ].join('\n') + '\n')

    const adapter = new AgyAppAdapter({
      transcriptBrainDir: brainDir,
      fetchImpl: async () => new Response(JSON.stringify({ state: { runState: 'RUN_STATE_IDLE' } }), { status: 200 }),
      endpoint: { address: 'http://127.0.0.1:59999', csrfToken: 'test-csrf' },
    })

    assert.equal(adapter.hasPendingBackgroundTask(convId), null, '不得误匹配正则字面量源码')
    const q1 = await adapter.probeQuiescenceOnce({
      adapter: 'agy-app',
      assignmentId: 'a-p8-1',
      generation: 1,
      hostSessionId: convId,
    })
    assert.equal(q1.quiescent, true)

    appendFileSync(transcriptPath, JSON.stringify({
      step_index: 3,
      source: 'SYSTEM',
      type: 'GENERIC',
      content: 'Tool is running as a background task with task id: bg-task-123456',
    }) + '\n')
    assert.equal(adapter.hasPendingBackgroundTask(convId), 'bg-task-123456')
    const q2 = await adapter.probeQuiescenceOnce({
      adapter: 'agy-app',
      assignmentId: 'a-p8-1',
      generation: 1,
      hostSessionId: convId,
    })
    assert.equal(q2.quiescent, false)

    appendFileSync(transcriptPath, JSON.stringify({
      step_index: 4,
      source: 'SYSTEM',
      type: 'GENERIC',
      content: 'Task id "bg-task-123456" finished with result: ok',
    }) + '\n')
    assert.equal(adapter.hasPendingBackgroundTask(convId), null)
  })
})

test('P9. AgyCliAdapter Warm Keep-Alive 复用同一进程热投递第 2 轮并在 stop() 后零残留', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-warm')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })

    const fakeScript = join(dir, 'warm-agy.mjs')
    const promptLogPath = join(dir, 'prompts.jsonl')
    writeFileSync(fakeScript, `
      import { appendFileSync } from 'node:fs'
      import readline from 'node:readline'
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
      rl.on('line', line => {
        const msg = JSON.parse(line)
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
        } else if (msg.method === 'session/new') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'warm-sess-1' } }) + '\\n')
        } else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
        } else if (msg.method === 'session/prompt') {
          appendFileSync('${promptLogPath}', JSON.stringify({ pid: process.pid, text: msg.params.prompt[0].text }) + '\\n')
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
        }
      })
      rl.on('close', () => process.exit(0))
    `)

    const adapter = new AgyCliAdapter({
      paths,
      agyBin: process.execPath,
      baseArgs: [fakeScript],
      homeEnvDir: dir,
      idleKeepAliveMs: 2000,
    })
    const settings: HostRoutingSettings = {
      ...DEFAULT_HOST_ROUTING_SETTINGS,
      pools: {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
        'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], adapter: 'agy-cli', maxWorkers: 4 },
      },
    }
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings,
      adapters: { 'agy-cli': adapter },
      coalesceMs: 20,
    })
    await coordinator.start()

    try {
      const sub = coordinator.domain.submit({
        opId: 'p9-sub-1',
        workspace,
        threads: ['topic:warm-keepalive'],
        message: '启动热会话',
        channel: { surface: 'agy-cli', clientSessionId: 'p9-router' },
        tasks: [{ title: 'Warm Task', instructions: 'first-turn', mode: 'write', role: 'worker' }],
      })
      const ticketId = sub[0]!.id
      await coordinator.runDispatchTick()
      const handleBefore = coordinator.domain.get(ticketId)!

      await new Promise(r => setTimeout(r, 120))

      const evtRes = await fetch(`http://127.0.0.1:${coordinator.port}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({
          opId: 'p9-evt-2',
          source: 'local',
          thread: 'topic:warm-keepalive',
          workspace,
          text: 'second-turn-hot-deliver',
          human: true,
        }),
      })
      assert.equal((await evtRes.json()).route, 'fast_path_direct')
      await new Promise(r => setTimeout(r, 150))

      const prompts = readFileSync(promptLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
      assert.equal(prompts.length, 2, '同一热进程应先后处理两轮 session/prompt')
      assert.equal(prompts[0].pid, prompts[1].pid, '两轮必须复用同一子进程 PID')
      assert.ok(prompts[1].text.includes('second-turn-hot-deliver'))
      assert.equal(coordinator.domain.get(ticketId)!.generation, handleBefore.generation, '热投递不应触发冷重启升代')
    } finally {
      await coordinator.stop()
    }
  })
})

test('P10. OutboxRelay 批次合并、Heartbeat 去重、Session Rollover 工作集注入与有效非缓存 Token 口径', async () => {
  const eff = computeEffectiveTokens({
    totalTokens: 1000,
    inputTokens: 900,
    cachedInputTokens: 720,
    cacheWriteInputTokens: 0,
    outputTokens: 100,
    reasoningOutputTokens: 0,
    source: 'agy-cli',
    updatedAt: '2026-12-13T00:00:00Z',
  })!
  assert.equal(eff.uncachedInputTokens, 180)
  assert.equal(eff.cacheHitRate, 80)

  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const workspace = join(dir, 'repo-rollover')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: makeMemorySettings(),
      adapters: { memory: adapter },
      coalesceMs: 40,
      residentRouterHandler: async () => ({ reply: '已收到' }),
    })
    await coordinator.start()

    try {
      const sub = coordinator.domain.submit({
        opId: 'p10-sub-1',
        workspace,
        message: '旧窗口任务',
        channel: { surface: 'agy-app', clientSessionId: 'sess-old' },
        tasks: [
          { title: 'Old-A', instructions: 'do A', mode: 'live_read', role: 'worker' },
          { title: 'Old-B', instructions: 'do B', mode: 'live_read', role: 'worker' },
        ],
      })
      assert.equal(sub.length, 2)

      await execFile(CLI_BIN, ['on', '--home', homeDir])
      const hookRes = await runHookInput(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'sess-new',
          invocationNum: 0,
          lastUserInput: '继续刚才的工作',
          workspacePaths: [workspace],
          transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', 'sess-new', 'transcript.jsonl'),
        },
      )
      assert.equal(hookRes.code, 0)
      const hookJson = JSON.parse(hookRes.stdout) as { terminationBehavior?: string; injectSteps?: Array<{ systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } } }> }
      assert.equal(hookJson.terminationBehavior, 'terminate')
      assert.equal(hookJson.injectSteps?.[0]?.systemMessage?.systemMessage, '')
      assert.ok(typeof hookJson.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown === 'string')

      const sentPayloads: string[] = []
      const fakeSse = {
        writableEnded: false,
        destroyed: false,
        write(chunk: string, done: () => void) { sentPayloads.push(chunk); done(); return true },
        destroy() {},
      } as any
      const relay = new OutboxRelay({
        store: coordinator.domain.store,
        coalesceMs: 30,
        listSessions: () => [{ defaultWorkspace: workspace, channel: { surface: 'agy-app', clientSessionId: 'sess-relay' }, sseClients: new Set([fakeSse]) }],
        notificationsEnabled: false,
      })
      coordinator.domain.store.enqueueOutbox({
        id: 'ob-1',
        channel: { source: 'local:agy-app', thread: 'sess-relay', address: { surface: 'agy-app', clientSessionId: 'sess-relay', workspace } },
        kind: 'reply',
        ticketId: 'T-01',
        text: '完成 A',
      }, false)
      coordinator.domain.store.enqueueOutbox({
        id: 'ob-2',
        channel: { source: 'local:agy-app', thread: 'sess-relay', address: { surface: 'agy-app', clientSessionId: 'sess-relay', workspace } },
        kind: 'reply',
        ticketId: 'T-02',
        text: '完成 B',
      }, false)
      relay.drainOutbox()
      await new Promise(r => setTimeout(r, 70))
      relay.stop()
      assert.equal(sentPayloads.length, 1, '同窗口 2 条回执应合并为 1 帧 SSE')
      assert.ok(sentPayloads[0]!.includes('[批次汇总 2 条回执]') && sentPayloads[0]!.includes('完成 A') && sentPayloads[0]!.includes('完成 B'))
      assert.equal(relay.consumeForHeartbeat('agy-app', 'sess-relay', new Map(), workspace, 'explicit').length, 0)
    } finally {
      await coordinator.stop()
    }
  })
})

test('P11: /direct 单回合直通免检在 PreToolUse 放行并在 Stop 或下轮普通发话自动撤销', async () => {
    await withTempDir(async dir => {
      const homeDir = join(dir, 'home')
      const workspace = join(dir, 'repo-direct')
      mkdirSync(homeDir, { recursive: true })
      mkdirSync(workspace, { recursive: true })
      const paths = resolvePaths({ homeDir })
      const coordinator = new CoordinatorServer({
        paths,
        port: 0,
        settings: makeMemorySettings(),
        adapters: { memory: new InMemoryExecutorAdapter() },
        residentRouterHandler: async () => ({ reply: '已收到' }),
      })
      await coordinator.start()

      try {
        await execFile(CLI_BIN, ['on', '--home', homeDir])
        const agyDirect = await runHookInput(
          ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
          {
            conversationId: 'sess-direct-agy',
            invocationNum: 0,
            lastUserInput: '/direct 直接修改 README.md',
            workspacePaths: [workspace],
          },
        )
        assert.equal(agyDirect.code, 0)
        const agyContext = JSON.parse(agyDirect.stdout).injectSteps?.[0]?.systemMessage?.systemMessage ?? ''
        assert.ok(agyContext.includes('[Super Agent Direct Turn]'))

        const writeAllowed = await runHookInput(
          ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
          {
            conversationId: 'sess-direct-agy',
            workspacePaths: [workspace],
            toolCall: { name: 'write_file', args: { Path: join(workspace, 'README.md'), Content: 'ok' } },
          },
        )
        assert.equal(writeAllowed.code, 0)
        assert.equal(JSON.parse(writeAllowed.stdout).decision, 'allow')

        const shellAllowed = await runHookInput(
          ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
          {
            conversationId: 'sess-direct-agy',
            workspacePaths: [workspace],
            toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
          },
        )
        assert.equal(shellAllowed.code, 0)
        assert.equal(JSON.parse(shellAllowed.stdout).decision, 'allow')

        const stopRes = await runHookInput(
          ['--host', 'agy', '--event', 'Stop', '--home', homeDir],
          { conversationId: 'sess-direct-agy', workspacePaths: [workspace] },
        )
        assert.equal(stopRes.code, 0)

        const writeDeniedAfterStop = await runHookInput(
          ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
          {
            conversationId: 'sess-direct-agy',
            workspacePaths: [workspace],
            toolCall: { name: 'write_file', args: { Path: join(workspace, 'README.md'), Content: 'blocked' } },
          },
        )
        assert.equal(JSON.parse(writeDeniedAfterStop.stdout).decision, 'deny')

        const codexDirect = await runHookInput(
          ['--host', 'codex', '--event', 'UserPromptSubmit', '--home', homeDir],
          { session_id: 'sess-direct-codex', cwd: workspace, prompt: '/direct 跑一次构建' },
        )
        assert.equal(codexDirect.code, 0)
        assert.ok(JSON.parse(codexDirect.stdout).hookSpecificOutput?.additionalContext?.includes('[Super Agent Direct Turn]'))

        const codexShellAllowed = await runHookInput(
          ['--host', 'codex', '--event', 'PreToolUse', '--home', homeDir],
          { session_id: 'sess-direct-codex', cwd: workspace, tool_name: 'Bash', tool_input: { command: 'npm run build' } },
        )
        assert.equal(JSON.parse(codexShellAllowed.stdout).decision, undefined)

        await runHookInput(
          ['--host', 'codex', '--event', 'UserPromptSubmit', '--home', homeDir],
          { session_id: 'sess-direct-codex', cwd: workspace, prompt: '继续重构模块' },
        )
        const codexShellDenied = await runHookInput(
          ['--host', 'codex', '--event', 'PreToolUse', '--home', homeDir],
          { session_id: 'sess-direct-codex', cwd: workspace, tool_name: 'Bash', tool_input: { command: 'npm run build' } },
        )
        assert.equal(JSON.parse(codexShellDenied.stdout).decision, 'block')

        const guard = buildCodexHostGuardProfile({ superAgentHome: homeDir })
        assert.ok(guard.profileText.includes(`(deny file-write* (subpath "${realpathSync(homeDir)}/direct-turns"))`))
      } finally {
        await coordinator.stop()
      }
    })
  })

  test('P12: 14 天热点视图归档折叠隐藏超期终态工单，保留活跃工单与直读能力', async () => {
    await withTempDir(async dir => {
      const homeDir = join(dir, 'home')
      const workspace = join(dir, 'repo-retention')
      mkdirSync(homeDir, { recursive: true })
      mkdirSync(workspace, { recursive: true })
      const paths = resolvePaths({ homeDir })
      let nowMs = Date.parse('2026-12-01T00:00:00.000Z')
      const settings: HostRoutingSettings = {
        ...makeMemorySettings(),
        archiveRetentionDays: 14,
      }
      const domain = new Domain({
        dbPath: paths.dbPath,
        settings,
        clockMs: () => nowMs,
        clock: () => new Date(nowMs).toISOString(),
      })

      try {
        const tickets = domain.submit({
          opId: 'p12-sub',
          workspace,
          message: '归档边界测试',
          channel: { surface: 'agy-app', clientSessionId: 'sess-p12' },
          tasks: [
            { title: 'Done-1', instructions: 'a', mode: 'live_read', role: 'worker' },
            { title: 'Done-2', instructions: 'b', mode: 'live_read', role: 'worker' },
            { title: 'Active-3', instructions: 'c', mode: 'live_read', role: 'worker' },
          ],
        })
        assert.equal(tickets.length, 3)
        domain.control({ opId: 'p12-c1', id: tickets[0]!.id, action: 'cancel' })
        domain.control({ opId: 'p12-c2', id: tickets[1]!.id, action: 'cancel' })

        nowMs += 13 * 86_400_000
        assert.equal(domain.list({ workspace }).length, 3)
        assert.equal(domain.listSummaries({ workspace }).length, 3)
        assert.equal(domain.countArchived({ workspace }), 0)

        nowMs += 2 * 86_400_000
        const activeList = domain.list({ workspace })
        assert.equal(activeList.length, 1)
        assert.equal(activeList[0]!.id, tickets[2]!.id)
        assert.equal(domain.listSummaries({ workspace }).length, 1)
        assert.equal(domain.countArchived({ workspace }), 2)

        assert.equal(domain.list({ workspace, includeArchived: true }).length, 3)
        assert.equal(domain.get(tickets[0]!.id)?.status, 'cancelled')
        assert.ok(domain.read(`ticket:${tickets[0]!.id}`))
      } finally {
        domain.close()
      }
    })
  })

  test('P13: SourcePoller 支持首次基线建档、GitHub/Gitea Fast/Slow Path、去重与 CLI poll-sources --once', async () => {
    await withTempDir(async dir => {
      const homeDir = join(dir, 'home')
      const workspace = join(dir, 'repo-poller')
      mkdirSync(homeDir, { recursive: true })
      mkdirSync(workspace, { recursive: true })
      const paths = resolvePaths({ homeDir })
      const settingsPath = join(dir, 'settings.json')
      const settings: HostRoutingSettings = {
        ...makeMemorySettings(),
        sources: {
          enabled: true,
          intervalMs: 60_000,
          targets: [
            { kind: 'github', repo: 'acme/app', workspace, allowedAuthors:['reviewer'] },
            { kind: 'gitea', repo: 'team/core', workspace, allowedAuthors:['bob'], baseUrl: 'http://127.0.0.1:3000' },
          ],
        },
      }
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2))

      let githubComments: SourcePollComment[] = [
        {
          id: 'gh-100',
          issueNumber: 42,
          thread: 'github:acme/app#42',
          body: 'historical comment',
          author: 'alice',
          createdAt: '2026-12-10T00:00:00.000Z',
        },
      ]
      let giteaComments: SourcePollComment[] = []

      const coordinator = new CoordinatorServer({
        paths,
        port: 0,
        settings,
        adapters: { memory: new InMemoryExecutorAdapter() },
        sourcePollFetcher: async target => (target.kind === 'github' ? githubComments : giteaComments),
      })
      await coordinator.start()

      try {
        const [ticket] = coordinator.domain.submit({
          opId: 'p13-sub',
          workspace,
          message: 'PR 跟进工单',
          channel: { surface: 'agy-app', clientSessionId: 'sess-p13' },
          tasks: [{ title: 'PR-42', instructions: 'handle PR 42', mode: 'live_read', role: 'worker' }],
        })
        coordinator.domain.subscribeThread({
          opId: 'p13-bind',
          ticketId: ticket!.id,
          thread: 'github:acme/app#42',
        })

        const pollEndpoint = `http://127.0.0.1:${coordinator.port}/sources/poll`
        const headers = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
        }

        const firstRes = await fetch(pollEndpoint, { method: 'POST', headers, body: '{}' })
        assert.equal(firstRes.status, 200)
        const firstBody = await firstRes.json() as { totalIngested: number; targets: Array<{ kind: string; seededBaseline: boolean }> }
        assert.equal(firstBody.totalIngested, 0)
        assert.ok(firstBody.targets.every(t => t.seededBaseline))

        githubComments = [
          ...githubComments,
          {
            id: 'gh-101',
            issueNumber: 42,
            thread: 'github:acme/app#42',
            body: '请补一个单测',
            author: 'reviewer',
            createdAt: '2026-12-10T00:05:00.000Z',
          },
        ]
        giteaComments = [
          {
            id: 'gt-201',
            issueNumber: 7,
            thread: 'gitea:team/core#7',
            body: '新 Issue 需要分派',
            author: 'bob',
            createdAt: '2026-12-10T00:06:00.000Z',
          },
        ]

        const secondRes = await fetch(pollEndpoint, { method: 'POST', headers, body: '{}' })
        assert.equal(secondRes.status, 200)
        const secondBody = await secondRes.json() as {
          totalIngested: number
          targets: Array<{ kind: string; ingested: number; fastPath: number; slowPath: number }>
        }
        assert.equal(secondBody.totalIngested, 2)
        const ghReport = secondBody.targets.find(t => t.kind === 'github')!
        const gtReport = secondBody.targets.find(t => t.kind === 'gitea')!
        assert.equal(ghReport.fastPath, 1)
        assert.equal(gtReport.slowPath, 1)

        const thirdRes = await fetch(pollEndpoint, { method: 'POST', headers, body: '{}' })
        const thirdBody = await thirdRes.json() as { totalIngested: number }
        assert.equal(thirdBody.totalIngested, 0)

        const offlineHome = join(dir, 'offline-home')
        mkdirSync(offlineHome, { recursive: true })
        const offlineSettingsPath = join(dir, 'offline-settings.json')
        writeFileSync(offlineSettingsPath, JSON.stringify({ ...makeMemorySettings(), sources: { enabled: false, targets: [] } }))
        const { stdout } = await execFile(process.execPath, [
          CLI_BIN,
          'poll-sources',
          '--once',
          '--home',
          offlineHome,
          '--settings',
          offlineSettingsPath,
        ], { timeout: 10_000 })
        const cliReport = JSON.parse(stdout) as { offline: boolean; totalIngested: number; targets: unknown[] }
        assert.equal(cliReport.offline, true)
        assert.equal(cliReport.totalIngested, 0)
        assert.equal(cliReport.targets.length, 0)
      } finally {
        await coordinator.stop()
      }
    })
  })
