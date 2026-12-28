/** @author Pjh */
import assert from 'node:assert/strict'
import { execFile as execFileCb, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { loadOrCreateAuthToken, resolvePaths } from '../src/paths.ts'
import { withFeatures } from './test-features.ts'

const execFile = promisify(execFileCb)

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
    mkdirSync(repo)
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      coalesceMs: 80,
      allowOrigins: ['http://127.0.0.1:4321'],
      adapters: { memory: adapter },
    })
    const port = await coordinator.start()

    try {
      assert.ok(Buffer.byteLength(paths.eventsSockPath, 'utf8') < 80, 'events.sock 须严格低于 80 字节安全上限')
      assert.ok(Buffer.byteLength(paths.codexSockPath, 'utf8') < 80, 'codex.sock 须严格低于 80 字节安全上限')
      const tokenMode = statSync(paths.authTokenPath).mode & 0o777
      assert.equal(tokenMode, 0o600)

      assert.throws(() => new CoordinatorServer({ paths, allowOrigins: ['https://evil.example'] }))

      const duplicate = new CoordinatorServer({ paths })
      await assert.rejects(() => duplicate.start(), /已在运行/)
      await duplicate.stop()
      assert.equal(existsSync(paths.daemonInfoPath), true)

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

      const localOrigin = await rawHttpRequest({
        port,
        path: '/healthz',
        method: 'GET',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: 'http://127.0.0.1:4321',
        },
      })
      assert.equal(localOrigin.status, 200)

      const unauth = await rawHttpRequest({
        port,
        path: '/mcp',
        headers: { Host: `127.0.0.1:${port}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      })
      assert.equal(unauth.status, 401)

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

      const spoofStatusRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'Mcp-Session-Id': sessionA,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 90,
          method: 'tools/call',
          params: { name: 'sa_status', arguments: { surface: 'codex-cli' } },
        }),
      })
      const spoofStatusJson = await spoofStatusRes.json() as { error?: { message: string } }
      assert.ok(spoofStatusJson.error?.message.includes('禁止伪造切换'))

      const spoofControlRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'Mcp-Session-Id': sessionA,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 91,
          method: 'tools/call',
          params: { name: 'sa_control', arguments: { id: 'T-01', action: 'pause', clientSessionId: 'term-beta' } },
        }),
      })
      const spoofControlJson = await spoofControlRes.json() as { error?: { message: string } }
      assert.ok(spoofControlJson.error?.message.includes('冒用其他窗口标识'))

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
              message: '窗口 A 提交工单',
              surface: 'agy-app',
              clientSessionId: 'tab-alpha',
              tasks: [{ title: 'Alpha-Ticket', instructions: '运行于 A 窗口', mode: 'write', role: 'worker' }],
            },
          },
        }),
      })
      assert.equal(submitARes.status, 200)
      const submitAJson = await submitARes.json() as { result: { structuredContent: { tickets: { assignmentId: string; generation: number; poolKey: string; surface: string }[] } } }
      const ticketA = submitAJson.result.structuredContent.tickets[0]!
      assert.equal(ticketA.surface, 'agy-app')
      assert.equal(ticketA.poolKey, 'agy-cli')

      await coordinator.runDispatchTick()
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
        ['sa_worker_progress', 'sa_worker_attention', 'sa_worker_report', 'sa_worker_handback'],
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

      assert.equal(existsSync(sessionInfo.ctx.workerTokenPath), true)
      const continued = coordinator.domain.get('T-01')!
      assert.equal(continued.assignmentId, ticketA.assignmentId)
      assert.ok(adapter.inspectSession(continued.assignmentId!)?.deliveredInputs.some(x => x.kind === 'attention_reply'))
      adapter.markExited(continued.assignmentId!)

      const doneRes = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 14,
          method: 'tools/call',
          params: {
            name: 'sa_worker_report',
            arguments: { summary: 'A 工单顺利交付', accepted: true },
          },
        }),
      })
      assert.equal(doneRes.status, 200)
      const sseDoneA = await sseA.readUntil('A 工单顺利交付', 3000)
      assert.ok(sseDoneA.includes('A 工单顺利交付'))

      const channelA = {
        source: 'local:agy-app',
        thread: 'tab-alpha',
        address: { surface: 'agy-app', clientSessionId: 'tab-alpha', workspace: repo },
      }
      coordinator.domain.store.enqueueOutbox({
        id: 'coalesce-drop-1',
        channel: channelA,
        kind: 'notice',
        ticketId: 'T-01',
        text: '撤回草稿提示不应送达',
      }, false)
      coordinator.domain.store.enqueueOutbox({
        id: 'coalesce-keep-2',
        channel: channelA,
        kind: 'notice',
        ticketId: 'T-01',
        text: '合并保留进展应当送达',
      }, false)
      coordinator.drainOutbox()
      coordinator.domain.store.outbox.withdraw('coalesce-drop-1')

      const sseCoalesced = await sseA.readUntil('合并保留进展应当送达', 3000)
      assert.equal(sseCoalesced.includes('合并保留进展应当送达'), true)
      assert.equal(sseCoalesced.includes('撤回草稿提示不应送达'), false)
      assert.equal(coordinator.domain.store.outbox.status('coalesce-drop-1'), 'dropped')
      assert.equal(coordinator.domain.store.outbox.status('coalesce-keep-2'), 'sent')

      let bCaptured = ''
      try { bCaptured = await sseB.readUntil('anything', 180) } catch { bCaptured = '' }
      assert.equal(bCaptured.includes('窗口 A'), false)
      assert.equal(bCaptured.includes('A 工单'), false)

      const revokedRes = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 15, method: 'tools/list' }),
      })
      assert.equal(revokedRes.status, 401)
      assert.equal(existsSync(sessionInfo.ctx.workerTokenPath), false)

      coordinator.domain.submit({
        opId: 'token-cleanup-fail',
        workspace: join(dir, 'repo-cleanup'),
        message: '验证失败与中断分支零凭证泄漏',
        channel: { surface: 'agy-cli', clientSessionId: 'cli-clean' },
        tasks: [
          { title: 'Fail-Branch', instructions: '触发 fail 分支', mode: 'live_read', role: 'worker' },
          { title: 'Interrupt-Branch', instructions: '触发 confirmInterrupted 分支', mode: 'live_read', role: 'worker' },
          { title: 'Reconcile-Branch', instructions: '触发 needsReconcile 分支', mode: 'live_read', role: 'worker' },
          { title: 'Follow-Waiting-Branch', instructions: '触发 waiting 后 follow 分支', mode: 'live_read', role: 'worker' },
        ],
      })
      await coordinator.runDispatchTick()
      const failTicket = coordinator.domain.get('T-02')!
      const intTicket = coordinator.domain.get('T-03')!
      const recTicket = coordinator.domain.get('T-04')!
      const waitTicket = coordinator.domain.get('T-05')!
      const failTokenPath = adapter.inspectSession(failTicket.assignmentId!)!.ctx.workerTokenPath
      const intTokenPath = adapter.inspectSession(intTicket.assignmentId!)!.ctx.workerTokenPath
      const recTokenPath = adapter.inspectSession(recTicket.assignmentId!)!.ctx.workerTokenPath
      const waitTokenPath = adapter.inspectSession(waitTicket.assignmentId!)!.ctx.workerTokenPath
      assert.equal(existsSync(failTokenPath), true)
      assert.equal(existsSync(intTokenPath), true)
      assert.equal(existsSync(recTokenPath), true)
      assert.equal(existsSync(waitTokenPath), true)

      coordinator.domain.fail('T-02', '模拟执行失败', failTicket.assignmentId!, failTicket.generation)
      coordinator.domain.confirmInterrupted('T-03', intTicket.assignmentId!, intTicket.generation, '模拟中断')
      coordinator.domain.needsReconcile('T-04', '模拟需核对', recTicket.assignmentId!, recTicket.generation)
      const waitAtt = coordinator.domain.raiseAttention({
        id: 'T-05',
        assignmentId: waitTicket.assignmentId!,
        generation: waitTicket.generation,
        kind: 'question',
        prompt: '等待原问题答复',
      })
      assert.throws(()=>coordinator.domain.follow({ opId: 'follow-on-waiting', id: 'T-05', text: '直接补充新要求继续' }), /Attention/)
      assert.equal(existsSync(failTokenPath), false)
      assert.equal(existsSync(intTokenPath), false)
      assert.equal(existsSync(recTokenPath), false)
      assert.equal(existsSync(waitTokenPath), true)
      assert.equal(coordinator.domain.get('T-05')?.status, 'waiting')
      assert.equal(coordinator.domain.store.getAttention(waitAtt.id)?.status, 'pending')

      coordinator.domain.store.enqueueOutbox({
        id: 'offline-pending-reconnect',
        channel: {
          source: 'local:agy-cli',
          thread: 'late-bind-tab',
          address: { surface: 'agy-cli', clientSessionId: 'late-bind-tab', workspace: repo },
        },
        kind: 'notice',
        ticketId: 'T-05',
        text: '离线积压消息延迟绑定即刻送达',
      }, false)
      const lateInit = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'x-super-agent-workspace': repo,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'initialize', params: {} }),
      })
      assert.equal(lateInit.status, 200)
      const lateSessionId = lateInit.headers.get('mcp-session-id')!
      const lateSse = await openSseReader(port, coordinator.authToken, lateSessionId)
      const lateBindRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'Mcp-Session-Id': lateSessionId,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: { name: 'sa_status', arguments: { surface: 'agy-cli', clientSessionId: 'late-bind-tab' } },
        }),
      })
      assert.equal(lateBindRes.status, 200)
      const lateSseText = await lateSse.readUntil('离线积压消息延迟绑定即刻送达', 3000)
      assert.equal(lateSseText.includes('离线积压消息延迟绑定即刻送达'), true)
      lateSse.close()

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
    assert.ok(plistBody.includes('<key>WorkingDirectory</key>'))
    assert.ok(plistBody.includes('<key>PATH</key>'))
    assert.ok(plistBody.includes('<key>HOME</key>'))

    const { stdout: uninstallOut } = await execFile(cliBin, [
      'install-launchd',
      '--uninstall',
      '--plist-dir',
      plistDir,
      '--no-load',
    ], { encoding: 'utf8' })
    const uninstallJson = JSON.parse(uninstallOut) as {
      daemonPlistPath: string
      watchdogPlistPath: string
      unloaded: boolean
      removed: string[]
    }
    assert.equal(uninstallJson.unloaded, false)
    assert.deepEqual(uninstallJson.removed, [installJson.daemonPlistPath, installJson.watchdogPlistPath])
    assert.equal(existsSync(installJson.daemonPlistPath), false)
    assert.equal(existsSync(installJson.watchdogPlistPath), false)

    const { stdout: uninstallAgainOut } = await execFile(cliBin, [
      'install-launchd',
      '--uninstall',
      '--plist-dir',
      plistDir,
      '--no-load',
    ], { encoding: 'utf8' })
    const uninstallAgainJson = JSON.parse(uninstallAgainOut) as { removed: string[] }
    assert.deepEqual(uninstallAgainJson.removed, [])

    const symlinkBin = join(dir, 'super-agent')
    symlinkSync(cliBin, symlinkBin)
    const { stdout: symlinkHelpOut } = await execFile(symlinkBin, ['--help'], { cwd: dir, encoding: 'utf8' })
    assert.ok(symlinkHelpOut.includes('用法: super-agent'))
    assert.ok(symlinkHelpOut.includes('spawn-subtask'))
    assert.ok(symlinkHelpOut.includes('policy [status] | set'))
    assert.ok(symlinkHelpOut.includes('install-launchd [--uninstall]'))
    assert.ok(symlinkHelpOut.includes('--include-archived'))
    assert.ok(symlinkHelpOut.includes('--once-approval'))
    assert.ok(symlinkHelpOut.includes('--explain'))
    assert.equal(symlinkHelpOut.includes('--reset'), false)

    await assert.rejects(() => execFile(cliBin, ['on', '--reset', '--home', homeDir], { encoding: 'utf8' }))

    const paths = resolvePaths({ homeDir })
    loadOrCreateAuthToken(paths.authTokenPath)
    writeFileSync(paths.daemonInfoPath, JSON.stringify({ pid: 999999, port: 65000 }), { mode: 0o600 })

    const { stdout: offlineStatusOut } = await execFile(cliBin, [
      'status',
      '--home',
      homeDir,
      '--all',
    ], { encoding: 'utf8' })
    const offlineStatus = JSON.parse(offlineStatusOut) as { offline?: boolean; tickets: unknown[] }
    assert.equal(offlineStatus.offline, true)

    await assert.rejects(() => execFile(cliBin, ['daemon', '--port'], { encoding: 'utf8' }))

    const server = new CoordinatorServer({ paths, port: 0, settings: withFeatures(['rexObserver']), adapters: { memory: new InMemoryExecutorAdapter() } })
    await server.start()
    try {
      const repoDir = join(dir, 'cli-repo')
      await assert.rejects(() => execFile(cliBin, [
        'submit',
        '--home',
        homeDir,
        '--workspace',
        repoDir,
        '--message',
        '非法模式测试',
        '--mode',
        'invalid_mode',
      ], { encoding: 'utf8' }))

      await assert.rejects(() => execFile(cliBin, [
        'read',
        '--home',
        homeDir,
        '--limit',
        '0',
        'T-01',
      ], { encoding: 'utf8' }))

      const { stdout: rexDryOut } = await execFile(cliBin, ['rex', '--dry-run', '--home', homeDir], { encoding: 'utf8' })
      assert.equal((JSON.parse(rexDryOut) as { dryRun: boolean }).dryRun, true)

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

      const { stdout: readOut } = await execFile(cliBin, [
        'read',
        '--home',
        homeDir,
        '--limit',
        '5',
        'T-01',
      ], { encoding: 'utf8' })
      const readJson = JSON.parse(readOut) as { ref: string; items: unknown[] }
      assert.equal(readJson.ref, 'ticket:T-01')
      assert.ok(readJson.items.length > 0)

      const { stdout: pauseOut } = await execFile(cliBin, ['pause', '--home', homeDir, 'T-01'], { encoding: 'utf8' })
      const paused = JSON.parse(pauseOut) as { ticket: { status: string } }
      assert.equal(paused.ticket.status, 'paused')
    } finally {
      await server.stop()
    }
  })
})

test('12. router-mcp-bridge stdio 桥接零明文转发 initialize / tools/list / resources/read / sa_status', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, '.local', 'state', 'super-agent')
    const paths = resolvePaths({ homeDir })
    const server = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      watchdogIntervalMs: null,
    })
    await server.start()
    const bridgePath = resolve(process.cwd(), 'bin/router-mcp-bridge.mjs')
    const bridgeEnv: NodeJS.ProcessEnv = { ...process.env, HOME: dir }
    delete bridgeEnv.SUPER_AGENT_HOME
    const bridge = spawn(process.execPath, [bridgePath, '--surface', 'codex-cli'], {
      env: bridgeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const lines: string[] = []
    let stdoutBuf = ''
    bridge.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      let nl = stdoutBuf.indexOf('\n')
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim()
        stdoutBuf = stdoutBuf.slice(nl + 1)
        if (line) lines.push(line)
        nl = stdoutBuf.indexOf('\n')
      }
    })
    const waitReply = async (rpcId: number) => {
      const dl = Date.now() + 3000
      while (Date.now() < dl) {
        const hit = lines.find(line => (JSON.parse(line) as { id?: unknown }).id === rpcId)
        if (hit) return JSON.parse(hit) as { result?: Record<string, unknown>; error?: unknown }
        await new Promise(r => setTimeout(r, 20))
      }
      throw new Error(`router-mcp-bridge 响应超时: id=${rpcId}`)
    }

    try {
      bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`)
      const initReply = await waitReply(1)
      assert.equal(initReply.error, undefined)

      bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`)
      bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`)
      const toolsReply = await waitReply(2)
      const tools = (toolsReply.result?.tools as Array<{ name: string }>) ?? []
      assert.ok(tools.some(t => t.name === 'sa_submit'))
      assert.ok(tools.some(t => t.name === 'sa_open_panel'))

      bridge.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'ui://super-agent/panel.html' },
      })}\n`)
      const resReply = await waitReply(3)
      const contents = (resReply.result?.contents as Array<{ uri: string }>) ?? []
      assert.equal(contents[0]?.uri, 'ui://super-agent/panel.html')

      bridge.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'sa_status', arguments: { all: true } },
      })}\n`)
      const statusReply = await waitReply(4)
      assert.equal(statusReply.error, undefined)
      assert.ok(Array.isArray((statusReply.result?.structuredContent as { pools?: unknown[] })?.pools))
      assert.equal(lines.some(line => line.includes(server.authToken)), false, '桥接响应严禁回显 authToken')

      bridge.stdin.end()
      await new Promise(resolveExit => bridge.once('exit', resolveExit))
    } finally {
      if (bridge.exitCode === null) bridge.kill('SIGTERM')
      await server.stop()
    }
  })
})
