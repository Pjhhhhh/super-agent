import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { formatOutboxReceipts } from '../src/hooks/coordinator-client.ts'
import { inspectTranscriptUserTail } from '../src/hooks/agy-runtime.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { OutboxRelay, formatCoalescedOutboxText } from '../src/outbox-relay.ts'
import { resolvePaths } from '../src/paths.ts'
import { getTicketMeta } from '../src/subtasks.ts'
import { inspectTranscriptForAnomalies } from '../src/watchdog-anomaly.ts'
import { WorkspaceManager } from '../src/workspace-manager.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { withFeatures } from './test-features.ts'

const HOOK_ENTRY = resolve(import.meta.dirname, '..', 'bin', 'auto-route-hook.mjs')

function withTempRoot<T>(run: (root: string) => Promise<T> | T): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-receipt-hygiene-')))
  return Promise.resolve().then(() => run(root)).finally(() => rmSync(root, { recursive: true, force: true }))
}

test('回执去重标题、补充快捷指引，且 immediate notice 走快速推送与多条汇总优先显示标题', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    const domain = new Domain({ dbPath: join(root, 'd.sqlite'), settings: DEFAULT_HOST_ROUTING_SETTINGS })
    try {
        const [ticket] = domain.submit({
          opId: 'hygiene-1',
          workspace: ws,
          channel: { surface: 'agy-app', clientSessionId: 'win-h1' },
          message: '更新文档与架构图',
          tasks: [{ title: '更新文档与架构图', instructions: 'edit docs', mode: 'write', role: 'worker' }],
        })
        const title = ticket!.title
        const rawPause = `[Watchdog 异常自动暂停] ${title}: 检测到 2 次致命环境错误，已自动暂停并保留现场供核查或恢复。`
        const rendered = formatOutboxReceipts([{ ticketId: ticket!.id, title, text: rawPause }], '', true)
        assert.equal(rendered.split(title).length - 1, 1)
        assert.match(rendered, /恢复/)
        assert.match(rendered, /取消/)
        assert.doesNotMatch(rendered, /\bT-\d+\b/)

        const sentClaims: Array<{ markdown: string }> = []
        let pushedText = ''
        const relay = new OutboxRelay({
          store: domain.store,
          coalesceMs: 20,
          listSessions: () => [],
          notificationsEnabled: false,
          agyAppPushTransport: {
            probeConversationIdle: async () => ({ ok: true, idle: true }),
            sendSyncTrigger: async (_ep, _cid, text) => {
              pushedText = text
              return true
            },
          },
        })
        relay.recordAgyAppEndpoint('agy-app', 'win-h1', { address: 'http://127.0.0.1:49999', csrfToken: 'tok' })
        domain.store.enqueueOutbox({
          id: 'ob-pause-1',
          channel: { source: 'local:agy-app', thread: 'win-h1', address: { surface: 'agy-app', clientSessionId: 'win-h1', workspace: ws } },
          kind: 'notice',
          ticketId: ticket!.id,
          text: rawPause,
        }, true)
        await relay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: 'win-h1' }, ws)
        assert.equal(pushedText, '[后台回执] 同步结果')
        const consumed = relay.consumePushClaim({ surface: 'agy-app', clientSessionId: 'win-h1', normalizedWorkspace: ws })
        assert.equal(consumed.status, 'ok')
        if (consumed.status === 'ok') {
          sentClaims.push({ markdown: consumed.claim.markdown })
          assert.equal(consumed.claim.markdown.split(title).length - 1, 1)
          assert.match(consumed.claim.markdown, /恢复/)
          assert.match(consumed.claim.markdown, /取消/)
          assert.doesNotMatch(consumed.claim.markdown, /\bT-\d+\b/)
        }
        assert.equal(sentClaims.length, 1)

        const coalesced = formatCoalescedOutboxText(
          [
            {
              id: 'c1',
              channel: { source: 'local:agy-app', thread: 'win-h1', address: { surface: 'agy-app', clientSessionId: 'win-h1', workspace: ws } },
              kind: 'notice',
              ticketId: ticket!.id,
              text: '第一条提醒',
              immediate: true,
              status: 'pending',
              createdAt: '2026-12-24T00:00:00.000Z',
              updatedAt: '2026-12-24T00:00:00.000Z',
            },
            {
              id: 'c2',
              channel: { source: 'local:agy-app', thread: 'win-h1', address: { surface: 'agy-app', clientSessionId: 'win-h1', workspace: ws } },
              kind: 'notice',
              ticketId: ticket!.id,
              text: '第二条提醒',
              immediate: true,
              status: 'pending',
              createdAt: '2026-12-24T00:00:01.000Z',
              updatedAt: '2026-12-24T00:00:01.000Z',
            },
          ],
          undefined,
          new Map([[ticket!.id, title]]),
        )
      assert.ok(coalesced.includes(title))
      assert.doesNotMatch(coalesced, /\bT-\d+\b/)
      relay.stop()
    } finally {
      domain.close()
    }
  })
})

test('registerWindowForRouterTurn 捎带回投不截断 >1000 字符的完工报告且 local_only 已合并回执不暴露 worktree 路径', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    assert.equal(execFileSync('git', ['-C', ws, 'init', '-b', 'main'], { encoding: 'utf8' }).length >= 0, true)
    writeFileSync(join(ws, 'README.md'), 'init\n', 'utf8')
    execFileSync('git', ['-C', ws, 'add', 'README.md'])
    execFileSync('git', ['-C', ws, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'])
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const adapter = new InMemoryExecutorAdapter()
    const longReply = `${'完整报告内容段落。'.repeat(130)}TAIL_MARKER_1234`
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: '收到', mode: 'reply' }),
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'long-reply-op',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'win-long' },
        message: '长报告回投测试',
        tasks: [{ title: '长报告回投测试', instructions: 'run', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const row = coord.domain.store.getTicketIndex(ticket!.id)!
      const handle = coord.domain.store.getWorkerHandle(row.activeAssignmentId!)!
      const wt = coord.domain.store.getDoc<{ worktreePath: string; branchName: string }>('worktree', ticket!.id)
      if (wt && existsSync(wt.worktreePath)) {
        writeFileSync(join(wt.worktreePath, 'done.txt'), 'ok\n', 'utf8')
        execFileSync('git', ['-C', wt.worktreePath, 'add', 'done.txt'])
        execFileSync('git', ['-C', wt.worktreePath, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'done'])
      }
      await adapter.requestStop(handle, 'done')
      await coord.domain.verifyAndComplete(ticket!.id, {
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        requirementsVersion: 1,
        threadId: handle.hostSessionId,
        summary: longReply,
        accepted: true,
        evidence: [],
      }, { memory: adapter })
      const turnRes = await fetch(`http://127.0.0.1:${coord.port}/router/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
        body: JSON.stringify({
          surface: 'agy-app',
          clientSessionId: 'win-long',
          workspace: ws,
          text: '顺便查下',
          triggerId: 'trg-long-1',
          requireOutboxAck: true,
        }),
      })
      assert.equal(turnRes.status, 200)
      const body = await turnRes.json() as { deliveredOutbox: Array<{ text: string }> }
      assert.ok(body.deliveredOutbox.length >= 1)
      const joined = body.deliveredOutbox.map(item => item.text).join('\n')
      assert.ok(joined.includes('TAIL_MARKER_1234'), joined)
      assert.doesNotMatch(joined, /worktrees\//)
    } finally {
      await coord.stop()
    }
  })
})

test('Hook: <SKILL> 元数据路径不绕过内联图片守卫，且 [后台回执] 后切 /direct 一次性注入最近回执上下文', async () => {
  await withTempRoot(async root => {
    const home = join(root, 'home')
    const ws = join(root, 'repo')
    mkdirSync(home, { recursive: true })
    mkdirSync(ws, { recursive: true })
    const transcript = join(root, 'transcript.jsonl')
    writeFileSync(transcript, `${JSON.stringify({
      step_index: 1,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>/doc-maintenance check</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<SKILL>The user requested /Users/dev/.gemini/config/skills/doc-maintenance/SKILL.md</SKILL>\n</ADDITIONAL_METADATA>',
    })}\n`, 'utf8')
    const tail = inspectTranscriptUserTail(transcript)
    assert.deepEqual(tail.lastUserMediaPaths, [])

    const paths = resolvePaths({ homeDir: home })
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { memory: new InMemoryExecutorAdapter() },
      watchdogIntervalMs: null,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: '已创建后台任务', mode: 'reply' }),
    })
    await coord.start()
    try {
      const policyPath = join(home, 'auto-route-policy.json')
      writeFileSync(policyPath, JSON.stringify({
        version: 1, defaultMode: 'auto-route', surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
        updatedAt: '2026-12-24T00:00:00.000Z',
      }), 'utf8')
      const invokeHook = async (payload: Record<string, unknown>) => new Promise<{ terminationBehavior?: string; injectSteps?: Array<{ systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } } }> }>((resolveHook, rejectHook) => {
        const child = spawn(process.execPath, [HOOK_ENTRY, '--host', 'agy', '--event', 'PreInvocation', '--home', home, '--surface', 'agy-app'], { stdio: ['pipe', 'pipe', 'pipe'] })
        const chunks: Buffer[] = []
        child.stdout.on('data', (c: Buffer) => chunks.push(c))
        child.on('error', rejectHook)
        child.on('close', () => {
          try { resolveHook(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (err) { rejectHook(err) }
        })
        child.stdin.end(JSON.stringify(payload))
      })

      const richBlocked = await invokeHook({
        conversationId: 'win-mem-1',
        workspacePaths: [ws],
        invocationNum: 0,
        lastUserInput: '/doc-maintenance 看图 data:image/png;base64,iVBORw0KGgo=',
        transcriptPath: transcript,
      })
      assert.equal(richBlocked.terminationBehavior, 'terminate')
      assert.match(richBlocked.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? '', /\/direct/)

      const directTurn = await invokeHook({
        conversationId: 'win-mem-1',
        workspacePaths: [ws],
        invocationNum: 0,
        lastUserInput: '/direct 刚刚说了什么',
        transcriptPath: transcript,
      })
      const ctx1 = directTurn.injectSteps?.[0]?.systemMessage?.systemMessage ?? ''
      assert.match(ctx1, /最近后台回执上下文/)

      const directTurn2 = await invokeHook({
        conversationId: 'win-mem-1',
        workspacePaths: [ws],
        invocationNum: 0,
        lastUserInput: '/direct 再问一次',
        transcriptPath: transcript,
      })
      const ctx2 = directTurn2.injectSteps?.[0]?.systemMessage?.systemMessage ?? ''
      assert.doesNotMatch(ctx2, /最近后台回执上下文/)
    } finally {
      await coord.stop()
    }
  })
})

test('P0: 隔离写单零提交与未提交改动双重拦截，本地提交后快进合入主工作区', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    execFileSync('git', ['-C', ws, 'init', '-b', 'main'], { stdio: 'pipe' })
    writeFileSync(join(ws, 'README.md'), 'init\n', 'utf8')
    execFileSync('git', ['-C', ws, 'add', 'README.md'], { stdio: 'pipe' })
    execFileSync('git', ['-C', ws, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'], { stdio: 'pipe' })
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const adapter = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: '收到', mode: 'reply' }),
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'p0-commit-gate',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'win-p0-gate' },
        message: '更新文档并同步',
        tasks: [{ title: 'Sync Docs Gate Test', instructions: 'edit doc.md', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const row = coord.domain.store.getTicketIndex(ticket!.id)!
      const handle = coord.domain.store.getWorkerHandle(row.activeAssignmentId!)!
      const wt = coord.domain.store.getDoc<{ worktreePath: string; branchName: string; baseCommit: string }>('worktree', ticket!.id)!
      assert.doesNotMatch(wt.branchName, /\bt-\d+\b/i)
      const tokenPath = coord.domain.workerTokenPathFor(row.id, handle.assignmentId, handle.generation)
      const token = readFileSync(tokenPath, 'utf8').trim()
      const callWorkerReport = async (args: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${coord.port}/mcp/worker`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sa_worker_report', arguments: args } }),
        })
        return await res.json() as { error?: { message: string }; result?: unknown }
      }

      const zeroCommitRes = await callWorkerReport({ accepted: true, requirementsVersion: 1, summary: '未改先报' })
      assert.match(zeroCommitRes.error?.message ?? '', /新提交|git commit/)
      assert.equal(coord.domain.get(ticket!.id)?.status, 'running')

      writeFileSync(join(wt.worktreePath, 'doc.md'), 'synced\n', 'utf8')
      const dirtyRes = await callWorkerReport({ accepted: true, requirementsVersion: 1, summary: '改了未提交' })
      assert.match(dirtyRes.error?.message ?? '', /未提交改动/)
      assert.equal(coord.domain.get(ticket!.id)?.status, 'running')

      const gateBlocked = await coord.domain.verifyAndComplete(ticket!.id, {
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        requirementsVersion: 1,
        threadId: handle.hostSessionId,
        summary: '绕过回调直接验收脏工作树',
        accepted: true,
        evidence: [],
      }, { memory: adapter })
      assert.notEqual(gateBlocked.status, 'completed')

      const [ticket2] = coord.domain.submit({
        opId: 'p0-commit-gate-ok',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'win-p0-gate-2' },
        message: '提交后正常交付',
        tasks: [{ title: 'Sync Docs Clean Landing', instructions: 'edit doc2.md', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const row2 = coord.domain.store.getTicketIndex(ticket2!.id)!
      const handle2 = coord.domain.store.getWorkerHandle(row2.activeAssignmentId!)!
      const wt2 = coord.domain.store.getDoc<{ worktreePath: string; branchName: string }>('worktree', ticket2!.id)!
      assert.doesNotMatch(wt2.branchName, /\bt-\d+\b/i)
      writeFileSync(join(wt2.worktreePath, 'doc2.md'), 'landed\n', 'utf8')
      execFileSync('git', ['-C', wt2.worktreePath, 'add', 'doc2.md'], { stdio: 'pipe' })
      execFileSync('git', ['-C', wt2.worktreePath, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'docs: sync'], { stdio: 'pipe' })
      coord.domain.recordTokenUsage(handle2.assignmentId, handle2.generation, {
        totalTokens: 1_200_000,
        inputTokens: 1_100_000,
        cachedInputTokens: 1_000_000,
        cacheWriteInputTokens: 0,
        outputTokens: 100_000,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: new Date().toISOString(),
      })
      adapter.markExited(handle2.assignmentId)
      const done2 = await coord.domain.verifyAndComplete(ticket2!.id, {
        assignmentId: handle2.assignmentId,
        generation: handle2.generation,
        requirementsVersion: 1,
        threadId: handle2.hostSessionId,
        summary: '已完成同步\n- 更新文档',
        accepted: true,
        evidence: [],
      }, { memory: adapter })
      assert.equal(done2.status, 'completed')
      assert.equal(readFileSync(join(ws, 'doc2.md'), 'utf8'), 'landed\n')
      assert.equal(execFileSync('git', ['-C', ws, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '')

      const outbox2 = coord.domain.store.listOutbox().filter(o => (o.ticketId === ticket2!.id || o.ticketId === ticket2!.coreId) && o.kind === 'reply')
      assert.ok(outbox2.length >= 1)
      const rendered2 = formatOutboxReceipts([{ ticketId: ticket2!.id, title: ticket2!.title, text: outbox2[0]!.text }], '', true)
      assert.doesNotMatch(rendered2, /工作区一致性与验收检查通过/)
      assert.doesNotMatch(rendered2, /\/worktrees\//)
      assert.doesNotMatch(rendered2, /\bT-\d+\b/i)
      assert.ok(rendered2.includes('\n\n'), rendered2)
      assert.match(rendered2, /_.*_/)
    } finally {
      await coord.stop()
    }
  })
})

test('P1: 分叉未快进回执不泄露 worktree 物理路径或内部 T- 编号', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    execFileSync('git', ['-C', ws, 'init', '-b', 'main'], { stdio: 'pipe' })
    writeFileSync(join(ws, 'README.md'), 'init\n', 'utf8')
    execFileSync('git', ['-C', ws, 'add', 'README.md'], { stdio: 'pipe' })
    execFileSync('git', ['-C', ws, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'], { stdio: 'pipe' })
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const adapter = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: '收到', mode: 'reply' }),
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'p1-diverged-receipt',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'win-p1-div' },
        message: '更新说明文档',
        tasks: [{ title: '更新说明文档', instructions: 'edit guide.md', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const row = coord.domain.store.getTicketIndex(ticket!.id)!
      const handle = coord.domain.store.getWorkerHandle(row.activeAssignmentId!)!
      const wt = coord.domain.store.getDoc<{ worktreePath: string; branchName: string }>('worktree', ticket!.id)!
      assert.doesNotMatch(wt.branchName, /\bt-\d+\b/i)
      writeFileSync(join(wt.worktreePath, 'guide.md'), 'guide\n', 'utf8')
      execFileSync('git', ['-C', wt.worktreePath, 'add', 'guide.md'], { stdio: 'pipe' })
      execFileSync('git', ['-C', wt.worktreePath, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'docs: guide'], { stdio: 'pipe' })
      writeFileSync(join(ws, 'local-dirty.txt'), 'dirty\n', 'utf8')
      adapter.markExited(handle.assignmentId)
      const done = await coord.domain.verifyAndComplete(ticket!.id, {
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        requirementsVersion: 1,
        threadId: handle.hostSessionId,
        summary: '已完成说明文档更新',
        accepted: true,
        evidence: [],
      }, { memory: adapter })
      assert.equal(done.status, 'completed')
      const reply = coord.domain.store.listOutbox().find(o => (o.ticketId === ticket!.id || o.ticketId === ticket!.coreId) && o.kind === 'reply')!
      const rendered = formatOutboxReceipts([{ ticketId: ticket!.id, title: ticket!.title, text: reply.text }], '', true)
      assert.ok(rendered.includes(wt.branchName))
      assert.doesNotMatch(rendered, /\/worktrees\//)
      assert.doesNotMatch(rendered, /\bT-\d+\b/i)
      assert.doesNotMatch(rendered, /工作区一致性与验收检查通过/)
    } finally {
      await coord.stop()
    }
  })
})

test('P2: 按工单标题 Fast Path 零模型恢复并保留前代中断原因与内联 Worker 参数速查', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    execFileSync('git', ['-C', ws, 'init', '-b', 'main'], { stdio: 'pipe' })
    writeFileSync(join(ws, 'README.md'), 'init\n', 'utf8')
    execFileSync('git', ['-C', ws, 'add', 'README.md'], { stdio: 'pipe' })
    execFileSync('git', ['-C', ws, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'], { stdio: 'pipe' })
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const capturedInstructions: string[] = []
    const adapter = new InMemoryExecutorAdapter()
    const origStart = adapter.startAssignment.bind(adapter)
    adapter.startAssignment = async (ctx, roleModel) => {
      capturedInstructions.push(ctx.instructions)
      return origStart(ctx, roleModel)
    }
    let routerLlmCalls = 0
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => {
        routerLlmCalls += 1
        return { reply: 'llm-fallback', mode: 'reply' }
      },
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'p2-title-fastpath',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'win-p2-fp' },
        message: '更新架构图与核心文档',
        tasks: [{ title: '更新架构图与核心文档', instructions: 'sync docs', mode: 'live_read', role: 'worker' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const running = coord.domain.get(ticket!.id)!
      coord.domain.tripAnomalyPause(running.id, running.assignmentId!, running.generation, {
        kind: 'fatal_env_error',
        reason: '模拟中断原因',
        fingerprint: 'fp-sim',
      })
      await coord.domain.dispatchStops({ memory: adapter })
      assert.equal(coord.domain.get(ticket!.id)?.status, 'paused')

      const wrongTitle = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-p2-fp',
        workspace: ws,
        text: '恢复 不存在的别的任务',
      })
      assert.equal(wrongTitle.route, 'resident_router')
      assert.equal(coord.domain.get(ticket!.id)?.status, 'paused')

      const callsBefore = routerLlmCalls
      const exactTitle = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-p2-fp',
        workspace: ws,
        text: '恢复 更新架构图与核心文档 任务',
      })
      assert.equal(exactTitle.route, 'fast_path')
      assert.equal(routerLlmCalls, callsBefore)
      await coord.domain.dispatchTick({ memory: adapter })
      assert.equal(coord.domain.get(ticket!.id)?.generation, 2)
      assert.equal(coord.domain.get(ticket!.id)?.status, 'running')
      const gen2Prompt = capturedInstructions[capturedInstructions.length - 1] ?? ''
      assert.match(gen2Prompt, /上一代中断\/失败原因:/)
      assert.match(gen2Prompt, /模拟中断原因/)
    } finally {
      await coord.stop()
    }
  })
})

test('P0-Codex: Codex 隔离写单由 Coordinator 安全校验提交，空改动与敏感文件必拒', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    execFileSync('git', ['-C', ws, 'init', '-b', 'main'], { stdio: 'pipe' })
    writeFileSync(join(ws, 'README.md'), 'init\n', 'utf8')
    execFileSync('git', ['-C', ws, 'add', 'README.md'], { stdio: 'pipe' })
    execFileSync('git', ['-C', ws, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'], { stdio: 'pipe' })
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const capturedInstructions: string[] = []
    const capturedByTicket = new Map<string, string[]>()
    const inner = new InMemoryExecutorAdapter()
    const origInnerStart = inner.startAssignment.bind(inner)
    inner.startAssignment = async (ctx, roleModel) => {
      const list = capturedByTicket.get(ctx.ticketId) ?? []
      list.push(ctx.instructions)
      capturedByTicket.set(ctx.ticketId, list)
      return origInnerStart(ctx, roleModel)
    }
    const codexAdapter = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      adapter: 'codex-app-server' as const,
      async startAssignment(ctx: Parameters<typeof inner.startAssignment>[0], roleModel: Parameters<typeof inner.startAssignment>[1]) {
        capturedInstructions.push(ctx.instructions)
        const handle = await origInnerStart(ctx, roleModel)
        const list = capturedByTicket.get(ctx.ticketId) ?? []
        list.push(ctx.instructions)
        capturedByTicket.set(ctx.ticketId, list)
        return { ...handle, adapter: 'codex-app-server' as const }
      },
      deliverInput: inner.deliverInput.bind(inner),
      requestStop: inner.requestStop.bind(inner),
      confirmQuiescence: inner.confirmQuiescence.bind(inner),
    })
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { 'codex-app-server': codexAdapter, memory: inner },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: '收到', mode: 'reply' }),
    })
    await coord.start()
    try {
      const [ticket] = coord.domain.submit({
        opId: 'p0-codex-commit',
        workspace: ws,
        channel: { surface: 'codex-cli', clientSessionId: 'win-p0-codex' },
        message: 'Codex 更新文档',
        tasks: [{ title: 'Codex Sync Doc', instructions: 'edit codex-doc.md', mode: 'write', role: 'worker', targetPool: 'codex-cli', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ 'codex-app-server': codexAdapter, memory: inner })
      assert.match(capturedInstructions[0] ?? '', /请勿自行执行 git add/)
      const row = coord.domain.store.getTicketIndex(ticket!.id)!
      const handle = coord.domain.store.getWorkerHandle(row.activeAssignmentId!)!
      const wt = coord.domain.store.getDoc<{ worktreePath: string; branchName: string; baseCommit: string }>('worktree', ticket!.id)!
      const token = readFileSync(coord.domain.workerTokenPathFor(row.id, handle.assignmentId, handle.generation), 'utf8').trim()
      const callWorkerReport = async (args: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${coord.port}/mcp/worker`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sa_worker_report', arguments: args } }),
        })
        return await res.json() as { error?: { message: string }; result?: unknown }
      }

      const emptyRes = await callWorkerReport({ accepted: true, requirementsVersion: 1, summary: '空报' })
      assert.match(emptyRes.error?.message ?? '', /新改动/)
      assert.equal(coord.domain.get(ticket!.id)?.status, 'running')

      writeFileSync(join(wt.worktreePath, 'credentials.json'), '{"secret":1}\n', 'utf8')
      const secretRes = await callWorkerReport({ accepted: true, requirementsVersion: 1, summary: '含密钥' })
      assert.match(secretRes.error?.message ?? '', /受保护或临时路径/)
      assert.equal(coord.domain.get(ticket!.id)?.status, 'running')
      rmSync(join(wt.worktreePath, 'credentials.json'), { force: true })

      writeFileSync(join(wt.worktreePath, 'codex-doc.md'), 'codex-landed\n', 'utf8')
      writeFileSync(join(wt.worktreePath, '.DS_Store'), 'junk', 'utf8')
      inner.markExited(handle.assignmentId)
      const okRes = await callWorkerReport({ accepted: true, requirementsVersion: 1, summary: 'Codex 完成文档同步' })
      assert.equal(okRes.error, undefined)
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && coord.domain.get(ticket!.id)?.status === 'verifying') {
        await new Promise(r => setTimeout(r, 25))
      }
      assert.equal(coord.domain.get(ticket!.id)?.status, 'completed')
      assert.equal(readFileSync(join(ws, 'codex-doc.md'), 'utf8'), 'codex-landed\n')
      assert.equal(existsSync(join(ws, '.DS_Store')), false)
      assert.equal(execFileSync('git', ['-C', ws, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '')
    } finally {
      await coord.stop()
    }
  })
})

test('P0-1/P2-2: 回执保留 GFM 表格结构、清洗裸 worktree 路径且长标题去重不重复', () => {
  const longTitle = '排查并修复并发工作树回收策略以及长标题回执截断去重异常导致的用户重复阅读体验问题并补充完整的真机双宿主验收'
  assert.ok(longTitle.length > 48)
  const md = [
    `「${longTitle}」`,
    '',
    '| 列A | 列B |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    '参考路径 /Users/demo/.local/state/super-agent/worktrees/8710b5c5/T-49-g1（分支 feat/demo）',
  ].join('\n')
  const rendered = formatOutboxReceipts([{ title: longTitle, text: md }], '', true)
  assert.ok(rendered.includes('| 列A | 列B |\n|---|---|\n| 1 | 2 |'), rendered)
  assert.doesNotMatch(rendered, /\/worktrees\/[0-9a-f]{8}\//i)
  const prefix = longTitle.slice(0, 20)
  const occurrences = rendered.split(prefix).length - 1
  assert.equal(occurrences, 1, rendered)
})

test('P0-2/P1-4/P2-1: Codex 漏报补收不代提交、脏主仓写单失败保锁、retry 持久化交接与 failed 标题直通', async () => {
  await withTempRoot(async root => {
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    execFileSync('git', ['-C', ws, 'init', '-b', 'main'], { stdio: 'pipe' })
    writeFileSync(join(ws, 'README.md'), 'init\n', 'utf8')
    execFileSync('git', ['-C', ws, 'add', 'README.md'], { stdio: 'pipe' })
    execFileSync('git', ['-C', ws, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'], { stdio: 'pipe' })
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const capturedInstructions: string[] = []
    const capturedByTicket = new Map<string, string[]>()
    const inner = new InMemoryExecutorAdapter()
    const origInnerStart = inner.startAssignment.bind(inner)
    inner.startAssignment = async (ctx, roleModel) => {
      const list = capturedByTicket.get(ctx.ticketId) ?? []
      list.push(ctx.instructions)
      capturedByTicket.set(ctx.ticketId, list)
      return origInnerStart(ctx, roleModel)
    }
    const codexAdapter = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      adapter: 'codex-app-server' as const,
      async startAssignment(ctx: Parameters<typeof inner.startAssignment>[0], roleModel: Parameters<typeof inner.startAssignment>[1]) {
        capturedInstructions.push(ctx.instructions)
        const handle = await origInnerStart(ctx, roleModel)
        const list = capturedByTicket.get(ctx.ticketId) ?? []
        list.push(ctx.instructions)
        capturedByTicket.set(ctx.ticketId, list)
        return { ...handle, adapter: 'codex-app-server' as const }
      },
      deliverInput: inner.deliverInput.bind(inner),
      requestStop: inner.requestStop.bind(inner),
      confirmQuiescence: inner.confirmQuiescence.bind(inner),
    })
    let routerLlmCalls = 0
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { 'codex-app-server': codexAdapter, memory: inner },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => {
        routerLlmCalls += 1
        return { reply: 'llm', mode: 'reply' }
      },
    })
    await coord.start()
    try {
      const [missedTk] = coord.domain.submit({
        opId: 'p02-codex-missed',
        workspace: ws,
        channel: { surface: 'codex-cli', clientSessionId: 'win-p02-missed' },
        message: '漏报补收禁止代提交',
        tasks: [{ title: 'Codex 漏报单', instructions: 'edit half.txt', mode: 'write', role: 'worker', targetPool: 'codex-cli', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ 'codex-app-server': codexAdapter, memory: inner })
      const mRow = coord.domain.store.getTicketIndex(missedTk!.id)!
      const mHandle = coord.domain.store.getWorkerHandle(mRow.activeAssignmentId!)!
      const mWt = coord.domain.store.getDoc<{ worktreePath: string }>('worktree', missedTk!.id)!
      writeFileSync(join(mWt.worktreePath, 'half.txt'), 'wip\n', 'utf8')
      const afterMissed = await coord.domain.verifyMissedResult(missedTk!.id, {
        assignmentId: mHandle.assignmentId,
        generation: mHandle.generation,
        requirementsVersion: 1,
        threadId: mHandle.hostSessionId,
        summary: '已完成部分修改',
        accepted: true,
      }, { 'codex-app-server': codexAdapter, memory: inner })
      assert.notEqual(afterMissed.status, 'completed')
      assert.equal(existsSync(join(ws, 'half.txt')), false)

      const wsMain = join(root, 'repo-main')
      mkdirSync(wsMain, { recursive: true })
      execFileSync('git', ['-C', wsMain, 'init', '-b', 'main'], { stdio: 'pipe' })
      writeFileSync(join(wsMain, 'README.md'), 'init\n', 'utf8')
      execFileSync('git', ['-C', wsMain, 'add', 'README.md'], { stdio: 'pipe' })
      execFileSync('git', ['-C', wsMain, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'], { stdio: 'pipe' })
      const [dirtyMainTk] = coord.domain.submit({
        opId: 'p02-dirty-main',
        workspace: wsMain,
        channel: { surface: 'agy-app', clientSessionId: 'win-p02-dirty' },
        message: '主仓脏改保锁',
        tasks: [{ title: '主仓写单', instructions: 'edit main', mode: 'write', role: 'worker', isolateWorktree: false, gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ 'codex-app-server': codexAdapter, memory: inner })
      const dRow = coord.domain.store.getTicketIndex(dirtyMainTk!.id)!
      const dHandle = coord.domain.store.getWorkerHandle(dRow.activeAssignmentId!)!
      writeFileSync(join(dHandle.workspaceDir, 'dirty.txt'), 'dirty\n', 'utf8')
      inner.markExited(dHandle.assignmentId)
      const afterReject = await coord.domain.verifyAndComplete(dirtyMainTk!.id, {
        assignmentId: dHandle.assignmentId,
        generation: dHandle.generation,
        requirementsVersion: 1,
        threadId: dHandle.hostSessionId,
        summary: '遇到阻碍待人工处理',
        accepted: false,
      }, { 'codex-app-server': codexAdapter, memory: inner })
      assert.equal(afterReject.status, 'needs_reconcile')
      assert.ok(coord.domain.store.listLeases().some(l => l.ticketId === dirtyMainTk!.id))

      await coord.domain.reconcile({ opId: 'p14-retry', id: dirtyMainTk!.id, action: 'retry', adapters: { 'codex-app-server': codexAdapter, memory: inner } })
      const meta = getTicketMeta(coord.domain.store, dirtyMainTk!.id)
      assert.ok((meta.budgetBaseGeneration ?? 0) >= 1)
      assert.ok(meta.lastStopReason?.includes('阻碍'))
      await coord.domain.dispatchTick({ 'codex-app-server': codexAdapter, memory: inner })
      const dirtyInsts = capturedByTicket.get(dirtyMainTk!.id) ?? []
      const lastInst = dirtyInsts[dirtyInsts.length - 1] ?? ''
      assert.match(lastInst, /上一代中断\/失败原因:/)

      const [failTk] = coord.domain.submit({
        opId: 'p21-fail-fp',
        workspace: ws,
        channel: { surface: 'agy-app', clientSessionId: 'win-p21-fail' },
        message: '失败恢复直通测试',
        tasks: [{ title: '失败直通测试', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      await coord.domain.dispatchTick({ 'codex-app-server': codexAdapter, memory: inner })
      const fRow = coord.domain.store.getTicketIndex(failTk!.id)!
      coord.domain.fail(failTk!.id, '模拟失败', fRow.activeAssignmentId!, fRow.activeGeneration, { confirmedQuiescent: true })
      assert.equal(coord.domain.get(failTk!.id)?.status, 'failed')
      const launchEffects = coord.domain.store.db.prepare("SELECT COUNT(*) AS cnt FROM sa_engine_effect WHERE ticket_id = ? AND kind = 'launch'").get(fRow.coreId) as { cnt: number }
      assert.equal(launchEffects.cnt, 0)
      const callsBefore = routerLlmCalls
      const resumed = await coord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-p21-fail',
        workspace: ws,
        text: '恢复 失败直通测试 任务',
      })
      assert.equal(resumed.route, 'fast_path')
      assert.equal(routerLlmCalls, callsBefore)
    } finally {
      await coord.stop()
    }
  })
})

test('P0-3/P1-1/P1-2/P1-3: .DS_Store 过滤、悬空工作树清理、分页读免误杀与 passthrough 拉取回执', async () => {
  await withTempRoot(async root => {
    const repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { env: gitEnv, stdio: 'pipe' })
    writeFileSync(join(repo, 'a.txt'), 'init\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', 'a.txt'], { env: gitEnv, stdio: 'pipe' })
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'init'], { env: gitEnv, stdio: 'pipe' })
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    const wm = new WorkspaceManager({ paths })
    const wt = wm.allocateWorktree(repo, { ticketId: 'T-01', generation: 1, title: 'ds-store-test' })
    writeFileSync(join(wt.worktreePath, 'ok.txt'), 'ok\n', 'utf8')
    writeFileSync(join(wt.worktreePath, '.DS_Store'), 'junk', 'utf8')
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    try {
      const committed = wm.commitIsolatedWorktreeChanges(wt, 'ds-store-test')
      assert.equal(committed.committed, true)
      assert.equal(wm.inspectWorktreeStatus(wt.worktreePath).dirty, false)
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal
    }

    const danglingParent = join(paths.worktreeDir, 'deadbeef')
    const danglingWt = join(danglingParent, 'T-99-g1')
    mkdirSync(danglingWt, { recursive: true })
    writeFileSync(join(danglingWt, '.git'), 'gitdir: /nonexistent/temp/repo/.git/worktrees/T-99-g1\n', 'utf8')
    const trashRoot = join(root, 'trash')
    const pruneFn = (wm as unknown as { pruneDanglingWorktrees?: (ids: ReadonlySet<string>, tr?: string) => { movedToTrash: string[]; removedEmptyHashes: string[] } }).pruneDanglingWorktrees
    assert.equal(typeof pruneFn, 'function')
    const pruned = pruneFn!.call(wm, new Set<string>(), trashRoot)
    assert.equal(existsSync(danglingWt), false)
    assert.equal(existsSync(danglingParent), false)
    assert.equal(existsSync(wt.worktreePath), true)
    assert.ok(pruned.movedToTrash.length >= 1)

    const tPaged = join(root, 'paged.jsonl')
    writeFileSync(tPaged, [0, 46080, 92160, 138240].map(off => JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'read_file', args: { Path: '/repo/big.svg', StartLine: 1, EndLine: 200, ByteOffset: off } }],
    })).join('\n'), 'utf8')
    assert.ok(inspectTranscriptForAnomalies(tPaged).maxRepeatedReadSig < 4)

    const tEdited = join(root, 'edited.jsonl')
    writeFileSync(tEdited, [
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts', StartLine: 1, EndLine: 50 } }] },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts', StartLine: 1, EndLine: 50 } }] },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: '/repo/a.ts' } }] },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts', StartLine: 1, EndLine: 50 } }] },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts', StartLine: 1, EndLine: 50 } }] },
    ].map(r => JSON.stringify(r)).join('\n'), 'utf8')
    assert.ok(inspectTranscriptForAnomalies(tEdited).maxRepeatedReadSig < 4)

    const tLoop = join(root, 'loop.jsonl')
    writeFileSync(tLoop, [1, 2, 3, 4].map(() => JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts', StartLine: 1, EndLine: 50 } }],
    })).join('\n'), 'utf8')
    assert.equal(inspectTranscriptForAnomalies(tLoop).maxRepeatedReadSig, 4)

    const hookPaths = resolvePaths({ homeDir: join(root, 'hook-home') })
    const coord = new CoordinatorServer({
      paths: hookPaths,
      settings: withFeatures(['codexSurface']),
      adapters: { memory: new InMemoryExecutorAdapter() },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: 'ok', mode: 'reply' }),
    })
    await coord.start()
    try {
      const invokeCodexHook = (payload: Record<string, unknown>) => new Promise<string>((res, rej) => {
        const child = spawn(process.execPath, [HOOK_ENTRY, '--host', 'codex', '--event', 'UserPromptSubmit', '--home', hookPaths.homeDir], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let out = ''
        child.stdout.on('data', d => { out += String(d) })
        child.on('error', rej)
        child.on('close', () => res(out.trim()))
        child.stdin.end(JSON.stringify(payload))
      })
      const emptyOut = await invokeCodexHook({ session_id: 'pass-s1', cwd: repo, prompt: '你好' })
      assert.equal(emptyOut, '{}')
      assert.equal(coord.domain.store.getRouterSession('codex-cli', 'pass-s1'), undefined)

      coord.domain.store.enqueueOutbox({
        id: 'ob-pass-drain',
        channel: { source: 'local:codex-cli', thread: 'pass-s1', address: { surface: 'codex-cli', clientSessionId: 'pass-s1', workspace: repo } },
        kind: 'reply',
        text: '后台任务已完成交付',
      }, true)
      const drainedOut = await invokeCodexHook({ session_id: 'pass-s1', cwd: repo, prompt: '继续' })
      assert.match(drainedOut, /后台任务已完成交付/)
      assert.equal(coord.domain.store.getOutboxById('ob-pass-drain')?.status, 'sent')
      assert.equal(coord.domain.store.getRouterSession('codex-cli', 'pass-s1'), undefined)
    } finally {
      await coord.stop()
    }
  })
})
