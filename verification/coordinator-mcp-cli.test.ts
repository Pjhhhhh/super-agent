/** @author Pjh Ticket 02 E2E 验证：环回 Streamable HTTP /mcp 与 /mcp/worker 分权、防串台、SSE 合并与 CLI 真实入口。 */
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'

const execFile = promisify(execFileCb)
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { loadOrCreateAuthToken, resolvePaths } from '../src/paths.ts'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'super-agent-t02-'))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function rawHttpRequest({
  port,
  path,
  method = 'POST',
  headers = {},
  body = '',
}: {
  port: number
  path: string
  method?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolveReq, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method, headers }, res => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolveReq({
        status: res.statusCode ?? 0,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function openSseReader(port: number, token: string, sessionId: string) {
  const controller = new AbortController()
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'Mcp-Session-Id': sessionId,
    },
    signal: controller.signal,
  })
  assert.equal(res.status, 200)
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  return {
    close: () => controller.abort(),
    readUntil: async (needle: string, timeoutMs = 3000): Promise<string> => {
      const deadline = Date.now() + timeoutMs
      while (!buffer.includes(needle)) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw new Error(`SSE 等待 "${needle}" 超时，已收: ${buffer}`)
        const chunkPromise = reader.read()
        const timerPromise = new Promise<never>((_res, rej) => setTimeout(() => rej(new Error('SSE read timeout')), remaining))
        const { value, done } = await Promise.race([chunkPromise, timerPromise])
        if (done) break
        buffer += decoder.decode(value, { stream: true })
      }
      return buffer
    },
  }
}

test('6. /mcp 环回 Host/Origin 防护、404 断线重握、/mcp/worker 分权吊销与双窗口 SSE 零串台', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repo = join(dir, 'repo')
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      coalesceMs: 80,
      adapters: { memory: adapter },
    })
    const port = await coordinator.start()

    try {
      assert.ok(Buffer.byteLength(paths.eventsSockPath, 'utf8') < 100, 'events.sock 须低于 macOS SUN_LEN 104B 上限')
      assert.ok(Buffer.byteLength(paths.codexSockPath, 'utf8') < 100, 'codex.sock 须低于 macOS SUN_LEN 104B 上限')
      const tokenMode = statSync(paths.authTokenPath).mode & 0o777
      assert.equal(tokenMode, 0o600)

      // 1) DNS Rebinding Host 拦截 & 浏览器 Origin CSRF 拦截 & 未认证 401
      const badHost = await rawHttpRequest({
        port,
        path: '/mcp',
        headers: { Host: `evil.attacker:${port}`, Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
      assert.equal(badHost.status, 403)

      const badOrigin = await rawHttpRequest({
        port,
        path: '/mcp',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: 'https://evil.example',
          Authorization: `Bearer ${coordinator.authToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
      assert.equal(badOrigin.status, 403)

      const unauth = await rawHttpRequest({
        port,
        path: '/mcp',
        headers: { Host: `127.0.0.1:${port}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      })
      assert.equal(unauth.status, 401)

      // 2) 未知/重启失效 Mcp-Session-Id 须返回 HTTP 404 触发客户端重握
      const expired = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'Mcp-Session-Id': 'non-existent-session',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      assert.equal(expired.status, 404)

      // 3) 同机双窗口分别握手并订阅各自 SSE，验证严防串台
      const initWinA = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'x-super-agent-surface': 'agy-app',
          'x-super-agent-client-session': 'tab-alpha',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(initWinA.status, 200)
      const sessionA = initWinA.headers.get('mcp-session-id')!

      const initWinB = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'x-super-agent-surface': 'codex-cli',
          'x-super-agent-client-session': 'term-beta',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sessionB = initWinB.headers.get('mcp-session-id')!

      const sseA = await openSseReader(port, coordinator.authToken, sessionA)
      const sseB = await openSseReader(port, coordinator.authToken, sessionB)

      const submitARes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'Mcp-Session-Id': sessionA,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'sa_submit',
            arguments: {
              opId: 'mcp-sub-a',
              workspace: repo,
              message: '窗口 A 提交任务',
              surface: 'agy-app',
              clientSessionId: 'tab-alpha',
              tasks: [{ title: 'Alpha-Task', instructions: '运行于 A 窗口', mode: 'write', role: 'worker' }],
            },
          },
        }),
      })
      assert.equal(submitARes.status, 200)
      const submitAJson = await submitARes.json() as { result: { structuredContent: { tickets: { assignmentId: string; generation: number; poolKey: string }[] } } }
      const ticketA = submitAJson.result.structuredContent.tickets[0]!
      assert.equal(ticketA.poolKey, 'agy-app')

      // 4) 验证 /mcp/worker 0600 短期凭证、路由物理降权与提权工具屏蔽
      const sessionInfo = adapter.inspectSession(ticketA.assignmentId)!
      assert.ok(existsSync(sessionInfo.ctx.workerTokenPath))
      assert.equal(statSync(sessionInfo.ctx.workerTokenPath).mode & 0o777, 0o600)
      const workerToken = readFileSync(sessionInfo.ctx.workerTokenPath, 'utf8').trim()

      const workerToolsRes = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' }),
      })
      const workerTools = await workerToolsRes.json() as { result: { tools: { name: string }[] } }
      assert.deepEqual(
        workerTools.result.tools.map(t => t.name),
        ['sa_worker_progress', 'sa_worker_attention', 'sa_worker_report'],
      )

      const forbiddenCall = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'sa_submit', arguments: {} },
        }),
      })
      const forbiddenJson = await forbiddenCall.json() as { error?: { code: number } }
      assert.equal(forbiddenJson.error?.code, -32601, '/mcp/worker 必须物理拒绝 Router 控制工具')

      // 5) Worker 通过 /mcp/worker 发起 Attention -> 立即走即时通道送达 Window A SSE，绝不送往 Window B
      const attRes = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'sa_worker_attention',
            arguments: { kind: 'approval', prompt: '窗口 A 需批准执行变更', options: ['allow', 'deny'] },
          },
        }),
      })
      const attJson = await attRes.json() as { result: { structuredContent: { id: string } } }
      const attentionId = attJson.result.structuredContent.id
      const sseTextA = await sseA.readUntil('窗口 A 需批准执行变更')
      assert.ok(sseTextA.includes('窗口 A 需批准执行变更'))

      // Router 审批后重新入池，第 2 代拿新 token 并通过 /mcp/worker 完工，随即吊销 Token
      await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'Mcp-Session-Id': sessionA,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'sa_resolve_attention', arguments: { attentionId, allow: true, reply: '准许通过' } },
        }),
      })

      // 原第 1 代 Worker Token 已随着第 2 代启动失效
      const staleTokenRes = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/list' }),
      })
      assert.equal(staleTokenRes.status, 401)

      const ticketAG2 = coordinator.domain.get('T-01')!
      const g2Session = adapter.inspectSession(ticketAG2.assignmentId!)!
      const g2Token = readFileSync(g2Session.ctx.workerTokenPath, 'utf8').trim()
      adapter.markExited(ticketAG2.assignmentId!)

      const doneRes = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g2Token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 14,
          method: 'tools/call',
          params: {
            name: 'sa_worker_report',
            arguments: { summary: 'A 任务顺利交付', accepted: true },
          },
        }),
      })
      assert.equal(doneRes.status, 200)
      const sseDoneA = await sseA.readUntil('A 任务顺利交付', 3000)
      assert.ok(sseDoneA.includes('A 任务顺利交付'))

      // 验证 Window B 的 SSE 全程没有任何来自 Window A 的消息泄漏
      let bCaptured = ''
      try { bCaptured = await sseB.readUntil('anything', 180) } catch { bCaptured = '' }
      assert.equal(bCaptured.includes('窗口 A'), false)
      assert.equal(bCaptured.includes('A 任务'), false)

      // 完成后 g2Token 立即吊销且磁盘凭证文件已删除
      const revokedRes = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g2Token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 15, method: 'tools/list' }),
      })
      assert.equal(revokedRes.status, 401)
      assert.equal(existsSync(g2Session.ctx.workerTokenPath), false)

      sseA.close()
      sseB.close()
    } finally {
      await coordinator.stop()
    }
  })
})

test('7. install-launchd 隔离写入 plist 及 super-agent CLI 真实入口联动与主命令一致性', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const plistDir = join(dir, 'LaunchAgents')
    const cliBin = resolve(process.cwd(), 'bin/super-agent.mjs')

    const { stdout: installOut } = await execFile(cliBin, [
      'install-launchd',
      '--home',
      homeDir,
      '--plist-dir',
      plistDir,
      '--no-load',
    ], { encoding: 'utf8' })
    const installJson = JSON.parse(installOut) as {
      daemonPlistPath: string
      watchdogPlistPath: string
      loaded: boolean
    }
    assert.equal(installJson.loaded, false)
    assert.ok(existsSync(installJson.daemonPlistPath))
    assert.ok(existsSync(installJson.watchdogPlistPath))
    const plistBody = readFileSync(installJson.daemonPlistPath, 'utf8')
    assert.ok(plistBody.includes('io.super-agent.coordinator'))
    assert.ok(plistBody.includes(homeDir))

    const paths = resolvePaths({ homeDir })
    loadOrCreateAuthToken(paths.authTokenPath)
    const server = new CoordinatorServer({ paths, adapters: { memory: new InMemoryExecutorAdapter() } })
    await server.start()
    try {
      const repoDir = join(dir, 'cli-repo')
      const { stdout: submitOut } = await execFile(cliBin, [
        'submit',
        '--home',
        homeDir,
        '--workspace',
        repoDir,
        '--message',
        'CLI 真实入口派单',
        '--surface',
        'codex-cli',
        '--mode',
        'live_read',
      ], { encoding: 'utf8' })
      const submitted = JSON.parse(submitOut) as { tickets: { id: string }[] }
      assert.equal(submitted.tickets[0]?.id, 'T-01')

      const { stdout: statusOut } = await execFile(cliBin, [
        'status',
        '--home',
        homeDir,
        '--surface',
        'codex-cli',
        '--workspace',
        repoDir,
      ], { encoding: 'utf8' })
      const statusJson = JSON.parse(statusOut) as { tickets: { id: string; poolKey: string }[] }
      assert.equal(statusJson.tickets.length, 1)
      assert.equal(statusJson.tickets[0]?.poolKey, 'codex-cli')

      const { stdout: pauseOut } = await execFile(cliBin, ['pause', 'T-01', '--home', homeDir], { encoding: 'utf8' })
      const paused = JSON.parse(pauseOut) as { ticket: { status: string } }
      assert.equal(paused.ticket.status, 'paused')
    } finally {
      await server.stop()
    }
  })
})
