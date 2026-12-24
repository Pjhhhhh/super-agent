import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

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
