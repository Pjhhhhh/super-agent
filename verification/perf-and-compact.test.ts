/** @author Pjh 协议精简、O(1) 投影、Watchdog 瞬时探活与 Transcript 增量/负缓存回归测试。 */
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgyAppAdapter } from '../src/adapters/agy-app.ts'
import { readAgyTranscriptUsage } from '../src/adapters/agy-transcript.ts'
import { readCodexRolloutUsage, resolveCodexRolloutPath } from '../src/adapters/codex-transcript.ts'
import { DEFAULT_HOST_ROUTING_SETTINGS, type HostRoutingSettings } from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'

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
        coordinator.domain.submit({
          opId: `p2-sub-${i}`,
          workspace: repo,
          message: `task ${i}`,
          channel: { surface: 'agy-app', clientSessionId: `tab-${i}` },
          tasks: [{ title: `T-${i}`, instructions: 'run', mode: 'live_read', role: 'worker' }],
        })
      }
      await coordinator.runDispatchTick()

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

    // 覆盖 step_index=1：input 200->300, cache_read 100->120, output 30->40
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

    // 紧接着创建对应 rollout 文件；在 15s 负缓存 TTL 内应命中负缓存返回 null（证明跳过了 readdirSync 扫描）
    const created = join(sessionsDir, `rollout-2026-12-11-${threadId}.jsonl`)
    writeFileSync(created, JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
    }) + '\n')

    const second = readCodexRolloutUsage({ codexHomeDir: codexHome, threadId })
    assert.equal(second, null, '15s TTL 内应命中负缓存直接返回 null 而不重复递归扫描')
  })
})
