import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type HostRoutingSettings,
  type PoolKey,
} from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { installHostHooks } from '../src/hooks-config.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import {
  RESIDENT_ROUTER_TOKEN_HEADER,
  applyTurnEnvelopeToToolArgs,
  buildResidentRouterPrompt,
  buildSanitizedRouterEnv,
  type ResidentRouterHandlerInput,
} from '../src/resident-router.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'
import { withFeatures } from './test-features.ts'

const HOOK_BIN = resolve(process.cwd(), 'bin/auto-route-hook.mjs')

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'super-agent-l1-'))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
  writeFileSync(join(repoDir, 'orders.csv'), 'color,qty\nred,9\nblue,6\nred,3\n', 'utf8')
  execFileSync('git', ['add', 'orders.csv'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init orders'], { cwd: repoDir, stdio: 'ignore' })
  return realpathSync(repoDir)
}

async function runHook(
  args: readonly string[],
  stdinPayload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = {},
): Promise<Record<string, unknown>> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [HOOK_BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', c => { stdout += c })
    child.stderr.on('data', c => { stderr += c })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) reject(new Error(`Hook 退出码异常 ${code}: ${stderr}`))
      else resolvePromise(JSON.parse(stdout) as Record<string, unknown>)
    })
    child.stdin.end(JSON.stringify(stdinPayload))
  })
}

async function callMcpToolWithResidentToken(
  mcpUrl: string,
  routerToken: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const initRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [RESIDENT_ROUTER_TOKEN_HEADER]: routerToken,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(initRes.status, 200)
  const sid = initRes.headers.get('mcp-session-id')!
  assert.ok(sid)
  const callRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Mcp-Session-Id': sid,
      [RESIDENT_ROUTER_TOKEN_HEADER]: routerToken,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  assert.equal(callRes.status, 200)
  return (await callRes.json()) as Record<string, unknown>
}

function summarizeOrdersCsv(csvText: string): { byColor: Record<string, number>; total: number } {
  const byColor: Record<string, number> = {}
  let total = 0
  for (const rawLine of csvText.trim().split('\n').slice(1)) {
    const [color, qtyRaw] = rawLine.split(',')
    if (!color || !qtyRaw) continue
    const qty = Number(qtyRaw.trim())
    byColor[color.trim()] = (byColor[color.trim()] ?? 0) + qty
    total += qty
  }
  return { byColor, total }
}

function extractHookUserText(surface: PoolKey, out: Record<string, unknown>): string {
  if (surface === 'codex-cli') {
    return String(out.reason ?? '')
  }
  if (surface === 'agy-app') {
    const steps = out.injectSteps as Array<{ systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } } }> | undefined
    return String(steps?.[0]?.systemMessage?.metadata?.user_markdown ?? '')
  }
  const steps = out.injectSteps as Array<{ errorMessage?: { userMessage?: string } }> | undefined
  return String(steps?.[0]?.errorMessage?.userMessage ?? '')
}

test('L1.1 配置契约：显式轻量 Router 默认模型、拒绝 agy-app 作为 routerHost、Hook 超时 30s', async () => {
  await withTempDir(async dir => {
    assert.equal(DEFAULT_HOST_ROUTING_SETTINGS.routerHost, 'agy-cli')
    assert.equal(DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'].roles.router.model, 'gemini-helium-low')
    assert.equal(DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles.router.model, 'gemini-helium-low')
    assert.equal(DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'].roles.router.model, 'gpt-6.2-sol')
    assert.equal(DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'].roles.router.reasoningEffort, 'low')

    const settingsPath = join(dir, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({
      routerHost: 'codex-cli',
      pools: {
        'agy-cli': { roles: { router: { model: null } } },
        'codex-cli': { roles: { router: { model: '   ' } } },
      },
    }), 'utf8')
    const loaded = loadHostRoutingSettings(settingsPath)
    assert.equal(loaded.routerHost, 'codex-cli')
    assert.equal(loaded.pools['agy-cli'].roles.router.model, 'gemini-helium-low')
    assert.equal(loaded.pools['codex-cli'].roles.router.model, 'gpt-6.2-sol')
    assert.equal(loaded.pools['codex-cli'].roles.router.reasoningEffort, 'low')

    const badSettingsPath = join(dir, 'bad-settings.json')
    writeFileSync(badSettingsPath, JSON.stringify({ routerHost: 'agy-app' }), 'utf8')
    assert.throws(() => loadHostRoutingSettings(badSettingsPath), /退出后台执行池/)

    const agyHooksPath = join(dir, 'agy-hooks.json')
    const codexHooksPath = join(dir, 'codex-hooks.json')
    installHostHooks({ agyHooksPath, codexHooksPath, codexSurfaceEnabled: true })
    const agy = JSON.parse(readFileSync(agyHooksPath, 'utf8')) as { 'super-agent-auto-route': { PreInvocation: Array<{ timeout: number }> } }
    const codex = JSON.parse(readFileSync(codexHooksPath, 'utf8')) as { hooks: { UserPromptSubmit: Array<{ hooks: Array<{ timeout: number }> }> } }
    assert.equal(agy['super-agent-auto-route'].PreInvocation[0]!.timeout, 30)
    assert.equal(codex.hooks.UserPromptSubmit[0]!.hooks[0]!.timeout, 30)
  })
})

test('L1.1-L1.3 全链路单窗验收 C-01 至 C-10：常驻 Router、并发 worktree、提问答复、定向追加、暂停恢复、重启续办与三端回投', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repo = initGitRepo(join(dir, 'repo'))
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const routerTurns: ResidentRouterHandlerInput[] = []
    let ticketAId = ''
    let ticketBId = ''
    let attentionBId = ''

    const settings: HostRoutingSettings = {
      ...withFeatures(['agyCliSurface', 'codexSurface', 'crossSurfaceTakeover']),
      routerHost: 'agy-cli',
      pools: {
        'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers: 4 },
        'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers: 4 },
        'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers: 4 },
      },
    }

    const makeHandler = () => async (input: ResidentRouterHandlerInput) => {
      routerTurns.push(input)
      const text = input.items.map(i => i.text).join('\n')
      if (text.includes('核算 orders.csv')) {
        const rpc = await callMcpToolWithResidentToken(input.mcpUrl, input.routerToken, 'sa_submit', {
          message: text,
          surface: 'codex-cli',
          clientSessionId: 'spoof-other-win',
          workspace: '/tmp/spoof-dir',
          tasks: [{ title: '只读核算 orders.csv', instructions: '核算 orders.csv 汇总', mode: 'live_read', role: 'worker' }],
        })
        const content = (rpc.result as { structuredContent: { tickets: Array<{ id: string }> } }).structuredContent
        ticketAId = content.tickets[0]!.id
        return {
          reply: `已安排只读核算 orders.csv（${ticketAId}）。`,
          ticketId: ticketAId,
          tokenUsage: { totalTokens: 120, inputTokens: 80, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 0, source: 'agy-cli' as const, updatedAt: new Date().toISOString() },
        }
      }
      if (text.includes('带测试的汇总工具')) {
        const rpc = await callMcpToolWithResidentToken(input.mcpUrl, input.routerToken, 'sa_submit', {
          message: text,
          tasks: [{ title: '开发 orders 汇总工具', instructions: '在独立工作树实现 summarize 并附测试', mode: 'write', role: 'worker' }],
        })
        const content = (rpc.result as { structuredContent: { tickets: Array<{ id: string }> } }).structuredContent
        ticketBId = content.tickets[0]!.id
        return {
          reply: `已安排开发 orders 汇总工具（${ticketBId}）。`,
          ticketId: ticketBId,
          tokenUsage: { totalTokens: 140, inputTokens: 90, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 0, source: 'agy-cli' as const, updatedAt: new Date().toISOString() },
        }
      }
      if (text.includes('CSV 是什么')) {
        return {
          reply: 'CSV（逗号分隔值）是用逗号分隔字段、按行记录表格数据的纯文本格式。',
          tokenUsage: { totalTokens: 60, inputTokens: 40, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0, source: 'agy-cli' as const, updatedAt: new Date().toISOString() },
        }
      }
      if (text.includes('输出 JSON')) {
        const att = input.snapshot.pendingAttentions[0]!
        await callMcpToolWithResidentToken(input.mcpUrl, input.routerToken, 'sa_resolve_attention', {
          attentionId: att.id,
          reply: '输出 JSON',
          foregroundRevision: att.foregroundRevision,
        })
        return { reply: `已将格式选择“输出 JSON”转达给 ${att.ticketId}。`, ticketId: att.ticketId, attentionId: att.id }
      }
      if (text.includes('结果里带总计')) {
        const target = input.snapshot.activeTickets.find(t => t.id === ticketBId)!
        await callMcpToolWithResidentToken(input.mcpUrl, input.routerToken, 'sa_follow', {
          id: target.id,
          text: '结果里带总计',
          foregroundRevision: target.foregroundRevision,
        })
        return { reply: `已补充要求“结果里带总计”到 ${target.id}。`, ticketId: target.id }
      }
      if (text.includes('进度')) {
        const st = await callMcpToolWithResidentToken(input.mcpUrl, input.routerToken, 'sa_status', { all: true })
        const list = ((st.result as { structuredContent: { tickets: Array<{ id: string; status: string }> } }).structuredContent.tickets)
        return { reply: list.map(t => `${t.id}:${t.status}`).join('；') }
      }
      return { reply: '已收到。' }
    }

    let coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings,
      adapters: { memory: adapter },
      coalesceMs: 20,
      residentRouterHandler: makeHandler(),
    })
    await coordinator.start()
    const winId = 'conv-l1-app-1'
    const appPayload = (text: string) => ({
      conversationId: winId,
      invocationNum: 0,
      lastUserInput: text,
      workspacePaths: [repo],
      transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', winId, 'transcript.jsonl'),
    })

    try {
      coordinator.domain.setAutoRoutePolicy({ defaultMode: 'auto-route', resetSurfaces: true })
      const policyPath = paths.autoRoutePolicyPath
      writeFileSync(policyPath, JSON.stringify(coordinator.domain.getAutoRoutePolicy(), null, 2), 'utf8')

      const c01 = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload('请只读核算 orders.csv 按颜色统计'))
      assert.equal(c01.terminationBehavior, 'terminate')
      assert.equal((c01.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!.systemMessage.systemMessage, '')
      assert.ok(extractHookUserText('agy-app', c01).includes(ticketAId))
      await coordinator.runDispatchTick()
      const tA = coordinator.domain.get(ticketAId)!
      assert.equal(tA.surface, 'agy-app', '服务端必须强制覆盖 spoofed surface')
      assert.equal(tA.clientSessionId, winId, '服务端必须强制覆盖 spoofed clientSessionId')
      assert.equal(tA.workspace, repo, '服务端必须强制覆盖 spoofed workspace')
      assert.equal(tA.status, 'running')

      const c02 = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload('帮我开发一个带测试的汇总工具并本地提交'))
      assert.equal(c02.terminationBehavior, 'terminate')
      await coordinator.runDispatchTick()
      const tB = coordinator.domain.get(ticketBId)!
      assert.equal(tB.status, 'running')
      const leaseB = coordinator.domain.store.listLeases().find(l => l.ticketId === ticketBId)
      assert.ok(leaseB && leaseB.workspaceDir !== repo, '同仓存在活跃只读工单 A 时 write 工单 B 必须自动隔离 worktree')
      assert.equal(coordinator.domain.get(ticketAId)!.status, 'running')

      const c03 = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload('CSV 是什么'))
      assert.equal(c03.terminationBehavior, 'terminate')
      assert.ok(extractHookUserText('agy-app', c03).includes('逗号分隔值'))
      assert.equal(coordinator.domain.listSummaries({ all: true }).length, 2, 'C-03 普通提问不得新建工单')

      const attB = coordinator.domain.raiseAttention({
        id: ticketBId,
        assignmentId: tB.assignmentId!,
        generation: tB.generation,
        kind: 'question',
        prompt: '请选择输出格式（如输出 JSON 或文本）？',
      })
      attentionBId = attB.id
      assert.equal(coordinator.domain.get(ticketAId)!.status, 'running', 'C-06 B 提问时 A 必须继续运行')

      const c07 = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload('输出 JSON'))
      assert.equal(c07.terminationBehavior, 'terminate')
      assert.ok(extractHookUserText('agy-app', c07).includes(attentionBId) || extractHookUserText('agy-app', c07).includes('输出 JSON'))
      assert.equal(coordinator.domain.get(ticketBId)!.status, 'running')
      assert.equal(coordinator.domain.store.getAttention(attentionBId)!.status, 'resolved')
      assert.equal(coordinator.domain.get(ticketAId)!.status, 'running')

      const c04 = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload('结果里带总计'))
      assert.equal(c04.terminationBehavior, 'terminate')
      await coordinator.runDispatchTick()
      const inputsA = adapter.inspectSession(tA.assignmentId!)?.deliveredInputs ?? []
      const inputsB = adapter.inspectSession(tB.assignmentId!)?.deliveredInputs ?? []
      assert.equal(inputsA.some(i => i.text.includes('结果里带总计')), false, 'A 不得收到针对 B 的追加要求')
      assert.equal(inputsB.some(i => i.text.includes('结果里带总计')), true, '仅 B 收到补充要求')

      const c05 = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload('查一下两项工作进度'))
      assert.ok(extractHookUserText('agy-app', c05).includes(ticketAId))
      assert.ok(extractHookUserText('agy-app', c05).includes(ticketBId))

      const routerCountBeforeFastControl = routerTurns.length
      const c08Pause = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload(`暂停 ${ticketBId}`))
      assert.equal(c08Pause.terminationBehavior, 'terminate')
      assert.equal(routerTurns.length, routerCountBeforeFastControl, '显式暂停必须走 Fast Path（常驻 Router 0 调用）')
      await coordinator.runDispatchTick()
      assert.equal(coordinator.domain.get(ticketBId)!.status, 'paused')
      assert.equal(coordinator.domain.get(ticketAId)!.status, 'running', '仅暂停 B 时 A 必须继续运行')

      const csv1 = readFileSync(join(repo, 'orders.csv'), 'utf8')
      const sum1 = summarizeOrdersCsv(csv1)
      assert.deepEqual(sum1, { byColor: { red: 12, blue: 6 }, total: 18 })
      const sum2 = summarizeOrdersCsv('color,qty\nblue,4\nblue,5\n')
      assert.deepEqual(sum2, { byColor: { blue: 9 }, total: 9 })

      adapter.markExited(tA.assignmentId!)
      await coordinator.domain.verifyAndComplete(ticketAId, {
        assignmentId: tA.assignmentId!,
        generation: tA.generation,
        requirementsVersion: tA.requirementsVersion,
        summary: `核算完成: red=${sum1.byColor.red}, blue=${sum1.byColor.blue}, total=${sum1.total}`,
        accepted: true,
      }, { memory: adapter })
      assert.equal(coordinator.domain.get(ticketAId)!.status, 'completed')

      const routerCountBeforeFastResume = routerTurns.length
      const c08Resume = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload(`恢复 ${ticketBId}`))
      assert.equal(routerTurns.length, routerCountBeforeFastResume)
      assert.ok(extractHookUserText('agy-app', c08Resume).includes('total=18'), 'C-10 原窗下次发话自动补收 A 的完工回执')
      assert.ok(['queued', 'launching', 'running'].includes(coordinator.domain.get(ticketBId)!.status))

      const fastPauseAgain = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload(`暂停 ${ticketBId}`))
      assert.equal(fastPauseAgain.terminationBehavior, 'terminate')
      await coordinator.runDispatchTick()
      assert.equal(coordinator.domain.get(ticketBId)!.status, 'paused')

      await coordinator.stop()
      coordinator = new CoordinatorServer({
        paths,
        port: 0,
        settings,
        adapters: { memory: adapter },
        coalesceMs: 20,
        residentRouterHandler: makeHandler(),
      })
      await coordinator.start()

      assert.equal(coordinator.domain.get(ticketAId)!.status, 'completed', 'C-09 重启后 A 保持完成')
      assert.equal(coordinator.domain.get(ticketBId)!.status, 'paused', 'C-09 重启后 B 保持暂停且不自启')
      assert.equal(coordinator.domain.listSummaries({ all: true }).filter(t => t.role === 'reviewer').length, 0, '全程 0 额外审查工单')

      const receiptTurn1 = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload('在吗'))
      assert.equal(extractHookUserText('agy-app', receiptTurn1).includes('total=18'), false, 'C-10 ACK 且重启后二次发话不得重复展示已确认回执')
      coordinator.domain.store.enqueueOutbox({
        id: 'late-notice-c10',
        channel: { source: 'local:agy-app', thread: winId, address: { surface: 'agy-app', clientSessionId: winId, workspace: repo } },
        kind: 'notice',
        ticketId: ticketAId,
        text: '重启后新回执验证',
      }, true)
      const receiptTurn2 = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload('收新消息'))
      assert.ok(extractHookUserText('agy-app', receiptTurn2).includes('重启后新回执验证'))
      const receiptTurn3 = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload('再确认一下'))
      assert.equal(extractHookUserText('agy-app', receiptTurn3).includes('重启后新回执验证'), false, '新回执 ACK 后不再重复')

      const usageBeforeDirect = coordinator.residentRouter.getTokenUsage()?.totalTokens ?? 0
      assert.equal(usageBeforeDirect, 320, 'routerSelfTokenUsage 必须仅累计常驻 Router 自身 Token（120+140+60）')
      await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], appPayload('/direct 临时只看'))
      await runHook(['--host', 'agy', '--event', 'Stop', '--home', homeDir], { conversationId: winId, workspacePaths: [repo] })
      assert.equal(coordinator.residentRouter.getTokenUsage()?.totalTokens, usageBeforeDirect, '/direct 回合不得污染 routerSelfTokenUsage')
    } finally {
      await coordinator.stop()
    }
  })
})

test('L1 防踩坑专项：软超时快返、跨信封不混批、富媒体引导 /direct、三端终端协议与 Fast Path 0 调用', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repoA = initGitRepo(join(dir, 'repo-a'))
    const repoB = initGitRepo(join(dir, 'repo-b'))
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const batches: Array<{ key: string; texts: string[] }> = []

    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      settings: withFeatures(['agyCliSurface', 'codexSurface', 'crossSurfaceTakeover']),
      adapters: { memory: adapter },
      coalesceMs: 20,
      residentRouterSoftTimeoutMs: 120,
      residentRouterHandler: async input => {
        const key = input.envelope.kind === 'window'
          ? `${input.envelope.surface}:${input.envelope.clientSessionId}:${input.envelope.workspace}`
          : `ext:${input.envelope.sourceScope}`
        const texts = input.items.map(i => i.text)
        batches.push({ key, texts })
        if (texts.some(t => t.includes('慢请求'))) {
          await new Promise(resolveDelay => setTimeout(resolveDelay, 280))
          return { reply: `后台完成:${texts.join('|')}` }
        }
        return { reply: `回复:${texts.join('|')}` }
      },
    })
    await coordinator.start()

    try {
      const policy = coordinator.domain.setAutoRoutePolicy({ defaultMode: 'auto-route', resetSurfaces: true })
      writeFileSync(paths.autoRoutePolicyPath, JSON.stringify(policy, null, 2), 'utf8')

      const richOut = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], {
        conversationId: 'rich-win',
        invocationNum: 0,
        lastUserInput: '看这张图',
        workspacePaths: [repoA],
        images: [{ mimeType: 'image/png', data: 'abc' }],
        transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', 'rich-win', 'transcript.jsonl'),
      })
      assert.equal(richOut.terminationBehavior, 'terminate')
      assert.ok(extractHookUserText('agy-app', richOut).includes('/direct'))
      assert.equal(batches.length, 0, '富媒体附件拦截不得调用常驻 Router')

      const fpWinId = 'win-agy-cli-fp'
      const t1 = coordinator.domain.submit({
        opId: 'sub-fp',
        workspace: repoA,
        message: 'Fast path ticket',
        channel: { surface: 'agy-cli', clientSessionId: fpWinId },
        tasks: [{ title: 'FP 任务', instructions: 'do work', mode: 'live_read', role: 'worker' }],
      })[0]!
      await coordinator.runDispatchTick()
      const fpAtt = coordinator.domain.raiseAttention({
        id: t1.id,
        assignmentId: coordinator.domain.get(t1.id)!.assignmentId!,
        generation: 1,
        kind: 'approval',
        prompt: '是否继续？',
        options: ['allow', 'deny'],
      })
      const fpRes = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], {
        conversationId: fpWinId,
        invocationNum: 0,
        lastUserInput: '批准',
        workspacePaths: [repoA],
        transcriptPath: join(dir, '.gemini', 'antigravity-cli', 'brain', fpWinId, 'transcript.jsonl'),
      })
      assert.equal(fpRes.terminationBehavior, 'terminate')
      assert.ok(extractHookUserText('agy-cli', fpRes).includes(t1.title))
      assert.doesNotMatch(extractHookUserText('agy-cli', fpRes), /\bT-\d+\b/i)
      assert.equal(coordinator.domain.store.getAttention(fpAtt.id)!.status, 'resolved')
      assert.equal(batches.length, 0, '唯一阻塞 Attention 精确选项答复必须走 Fast Path（常驻 Router 0 调用）')

      const followRes = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], {
        conversationId: fpWinId,
        invocationNum: 0,
        lastUserInput: `/t ${t1.id} 补充只读要点`,
        workspacePaths: [repoA],
        transcriptPath: join(dir, '.gemini', 'antigravity-cli', 'brain', fpWinId, 'transcript.jsonl'),
      })
      assert.equal(followRes.terminationBehavior, 'terminate')
      assert.ok(extractHookUserText('agy-cli', followRes).includes('Fast Path'))
      assert.equal(batches.length, 0, '/t 显式指令必须走 Fast Path')

      const codexOut = await runHook(['--host', 'codex', '--event', 'UserPromptSubmit', '--home', homeDir], {
        session_id: 'codex-w1',
        cwd: repoA,
        prompt: '你好',
      })
      assert.equal(codexOut.decision, 'block')
      assert.ok(extractHookUserText('codex-cli', codexOut).includes('回复:你好'))

      const slowP = coordinator.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-batch-1',
        workspace: repoA,
        text: '慢请求-1',
      })
      await new Promise(resolveDelay => setTimeout(resolveDelay, 20))
      const sameWinP = coordinator.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-batch-1',
        workspace: repoA,
        text: '同信封-2',
      })
      const sameWinQ = coordinator.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-batch-1',
        workspace: repoA,
        text: '同信封-3',
      })
      const otherWinP = coordinator.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'win-batch-2',
        workspace: repoB,
        text: '异信封-1',
      })

      const slowRes = await slowP
      assert.equal(slowRes.status, 'accepted_async')
      assert.ok(slowRes.reply.includes('后台处理'))
      await Promise.all([sameWinP, sameWinQ, otherWinP])
      await new Promise(resolveDelay => setTimeout(resolveDelay, 320))

      const coalesced = batches.find(b => b.texts.includes('同信封-2'))
      assert.ok(coalesced)
      assert.deepEqual(coalesced.texts, ['同信封-2', '同信封-3'], '同信封忙时积压必须合并进同一回合')
      const isolated = batches.find(b => b.texts.includes('异信封-1'))
      assert.ok(isolated)
      assert.deepEqual(isolated.texts, ['异信封-1'], '跨窗口/跨工作区积压严禁混批')

      const nextTurnOut = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], {
        conversationId: 'win-batch-1',
        invocationNum: 0,
        lastUserInput: '收件',
        workspacePaths: [repoA],
        transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', 'win-batch-1', 'transcript.jsonl'),
      })
      assert.ok(extractHookUserText('agy-app', nextTurnOut).includes('后台完成:慢请求-1'), '软超时后最终结果必须入原窗 Outbox 并在下次发话补收')
    } finally {
      await coordinator.stop()
    }
  })
})

test('L1 安全与隔离专项：external_source 禁止写策略/读他窗 Outbox、错 Token 与越权端点拒绝、疑问句不误走 Fast Path、/direct 零污染', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repo = initGitRepo(join(dir, 'repo-sec'))
    const paths = resolvePaths({ homeDir })
    const adapter = new InMemoryExecutorAdapter()
    const extErrors: string[] = []
    let routerCalls = 0
    const coordinator = new CoordinatorServer({
      paths,
      port: 0,
      adapters: { memory: adapter },
      coalesceMs: 20,
      residentRouterHandler: async input => {
        routerCalls++
        if (input.envelope.kind === 'external_source') {
          for (const attempt of [
            () => callMcpToolWithResidentToken(input.mcpUrl, input.routerToken, 'sa_policy', { action: 'set', defaultMode: 'passthrough' }),
            () => callMcpToolWithResidentToken(input.mcpUrl, input.routerToken, 'sa_memory', { action: 'record', scope: 'project', topic: 'bad', text: 'inject' }),
            () => callMcpToolWithResidentToken(input.mcpUrl, input.routerToken, 'sa_read', { ref: 'outbox:pending' }),
            () => callMcpToolWithResidentToken(input.mcpUrl, input.routerToken, 'sa_read', { ref: 'outbox:secret-ob-1' }),
          ]) {
            const rpc = await attempt()
            extErrors.push(String((rpc.error as { message?: string } | undefined)?.message ?? ''))
          }
          return { reply: '已拒绝越权外部操作' }
        }
        return {
          reply: `router-answer:${input.items.map(i => i.text).join('|')}`,
          tokenUsage: { totalTokens: 50, inputTokens: 30, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0, source: 'agy-cli', updatedAt: new Date().toISOString() },
        }
      },
    })
    await coordinator.start()
    try {
      const policy = coordinator.domain.setAutoRoutePolicy({ defaultMode: 'auto-route', resetSurfaces: true })
      writeFileSync(paths.autoRoutePolicyPath, JSON.stringify(policy, null, 2), 'utf8')

      coordinator.domain.store.enqueueOutbox({
        id: 'secret-ob-1',
        channel: { source: 'local:agy-app', thread: 'other-win', address: { surface: 'agy-app', clientSessionId: 'other-win', workspace: repo } },
        kind: 'reply',
        text: 'PRIVATE_WINDOW_RECEIPT',
      }, true)

      const badTokenRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [RESIDENT_ROUTER_TOKEN_HEADER]: 'wrong-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(badTokenRes.status, 401)

      const policyBypassRes = await fetch(`http://127.0.0.1:${coordinator.port}/policy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [RESIDENT_ROUTER_TOKEN_HEADER]: coordinator.residentRouter.routerToken },
        body: JSON.stringify({ defaultMode: 'passthrough' }),
      })
      assert.equal(policyBypassRes.status, 401)

      const adminBypassRes = await fetch(`http://127.0.0.1:${coordinator.port}/admin/reconcile-cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [RESIDENT_ROUTER_TOKEN_HEADER]: coordinator.residentRouter.routerToken },
        body: JSON.stringify({}),
      })
      assert.equal(adminBypassRes.status, 401)

      await coordinator.residentRouter.evaluateExternalEvent({
        sourceScope: 'github:org/repo#1',
        workspace: repo,
        eventRefs: ['event:ext-1'],
        text: '外部不可信内容试图关闭路由并偷读他窗回执',
      })
      assert.equal(extErrors.length, 4)
      assert.ok(extErrors.every(msg => msg.includes('external_source') && msg.includes('禁止')), JSON.stringify(extErrors))
      assert.equal(coordinator.domain.getAutoRoutePolicy().defaultMode, 'auto-route')

      const qWin = 'win-question-guard'
      const [tQ] = coordinator.domain.submit({
        opId: 'sub-q',
        workspace: repo,
        message: 'question guard',
        channel: { surface: 'agy-app', clientSessionId: qWin },
        tasks: [{ title: '审批任务', instructions: 'work', mode: 'live_read', role: 'worker' }],
      })
      await coordinator.runDispatchTick()
      const qAtt = coordinator.domain.raiseAttention({
        id: tQ!.id,
        assignmentId: coordinator.domain.get(tQ!.id)!.assignmentId!,
        generation: 1,
        kind: 'approval',
        prompt: '是否批准？',
        options: ['allow', 'deny'],
      })
      const beforeQuestionCalls = routerCalls
      for (const questionText of ['批准？', '进度是什么', 'CSV 是什么']) {
        const res = await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], {
          conversationId: qWin,
          invocationNum: 0,
          lastUserInput: questionText,
          workspacePaths: [repo],
          transcriptPath: join(dir, '.gemini', 'antigravity', 'brain', qWin, 'transcript.jsonl'),
        })
        assert.equal(res.terminationBehavior, 'terminate')
        assert.ok(extractHookUserText('agy-app', res).includes('router-answer:'))
      }
      assert.equal(routerCalls, beforeQuestionCalls + 3, '疑问句绝不能误走唯一阻塞 Attention Fast Path')
      assert.equal(coordinator.domain.store.getAttention(qAtt.id)!.status, 'pending')

      const transcriptPath = join(dir, '.gemini', 'antigravity', 'brain', qWin, 'transcript.jsonl')
      mkdirSync(join(dir, '.gemini', 'antigravity', 'brain', qWin), { recursive: true })
      writeFileSync(transcriptPath, `${JSON.stringify({ step_index: 1, usage: { input_tokens: 9000, output_tokens: 900, total_tokens: 9900 } })}\n`)
      await runHook(['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir], {
        conversationId: qWin,
        invocationNum: 0,
        lastUserInput: '/direct 本地直接看',
        workspacePaths: [repo],
        transcriptPath,
      })
      await runHook(['--host', 'agy', '--event', 'Stop', '--home', homeDir], {
        conversationId: qWin,
        workspacePaths: [repo],
        transcriptPath,
      })
      const statusInit = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}`, 'x-super-agent-multiplexed': '1' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const sid = statusInit.headers.get('mcp-session-id')!
      const statusRes = await fetch(`http://127.0.0.1:${coordinator.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}`, 'Mcp-Session-Id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sa_status', arguments: { all: true } } }),
      })
      const statusJson = (await statusRes.json()) as { result: { structuredContent: { routerSelfTokenUsage: { totalTokens: number } | null } } }
      assert.equal(statusJson.result.structuredContent.routerSelfTokenUsage?.totalTokens, 150, 'sa_status routerSelfTokenUsage 必须仅反映常驻 Router 自身用量（3x50）')
    } finally {
      await coordinator.stop()
    }
  })
})

test('L1 真实宿主路径模拟测试：fake agy-cli（空 cwd、剥离环境、模型回退、权限回复、Token 记账与进程组退出）与 fake codex-cli', async () => {
  await withTempDir(async dir => {
    const homeAgy = join(dir, 'home-agy')
    const repo = initGitRepo(join(dir, 'repo-live'))
    const agyProbePath = join(dir, 'agy-probe.json')
    const fakeAgyBin = join(dir, 'fake-agy.mjs')
    writeFileSync(fakeAgyBin, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
const probePath = process.env.FAKE_AGY_PROBE
const probe = {
  cwd: process.cwd(),
  hasAgyLs: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
  hasAgyCsrf: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
  hasAgyConv: Boolean(process.env.ANTIGRAVITY_CONVERSATION_ID),
  hasAgyProj: Boolean(process.env.ANTIGRAVITY_PROJECT_ID),
  hasAgyAgent: Boolean(process.env.ANTIGRAVITY_AGENT),
  hasAgyAppData: Boolean(process.env.ANTIGRAVITY_APP_DATA_DIR),
  hasCodexTrace: Boolean(process.env.CODEX_TRACE_ID),
  hasCodexHome: Boolean(process.env.CODEX_HOME),
  hasCodexApiKey: Boolean(process.env.CODEX_API_KEY),
  pid: process.pid,
  methods: [],
  permissionReplies: [],
  promptCount: 0,
}
const write = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
let pendingPromptId = null
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method) probe.methods.push(msg.method)
  if (msg.method === 'initialize') {
    write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === 'session/new') {
    probe.sessionCwd = msg.params.cwd
    probe.sessionMcpServerName = msg.params.mcpServers?.[0]?.name
    write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fake-agy-sess', models: { currentModelId: 'heavy-default' } } })
  } else if (msg.method === 'session/set_model') {
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'set_model unsupported' } })
  } else if (msg.method === 'session/set_config_option') {
    write({ jsonrpc: '2.0', id: msg.id, result: { modelId: msg.params.value } })
  } else if (msg.method === 'session/prompt') {
    probe.promptCount += 1
    if (probe.promptCount === 1) {
      pendingPromptId = msg.id
      write({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { toolCall: { name: 'sa_status', title: 'sa_status' }, options: [{ optionId: 'allow-1', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9002, method: 'session/request_permission', params: { toolCall: { name: 'write_file', title: 'write_file' }, options: [{ optionId: 'allow-2', kind: 'allow_once' }, { optionId: 'deny-2', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9003, method: 'session/request_permission', params: { toolCall: { name: 'sa_policy', title: 'mcp__super-agent__sa_policy' }, options: [{ optionId: 'allow-3', kind: 'allow_once' }, { optionId: 'deny-3', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9004, method: 'session/request_permission', params: { toolCall: { name: 'sa_submit', title: 'mcp__super-agent__sa_submit' }, options: [{ optionId: 'allow-4', kind: 'allow_once' }, { optionId: 'deny-4', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9005, method: 'session/request_permission', params: { toolCall: { name: 'sa_submit', title: 'mcp__super-agent-router__sa_submit' }, options: [{ optionId: 'allow-5', kind: 'allow_once' }, { optionId: 'deny-5', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9006, method: 'session/request_permission', params: { toolCall: { name: 'sa_policy', title: 'mcp__super-agent-router__sa_policy' }, options: [{ optionId: 'allow-6', kind: 'allow_once' }, { optionId: 'deny-6', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9007, method: 'session/request_permission', params: { toolCall: { name: 'sa_submit', title: 'mcp__super-agent-router-evil__sa_submit' }, options: [{ optionId: 'allow-7', kind: 'allow_once' }, { optionId: 'deny-7', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9008, method: 'session/request_permission', params: { toolCall: { name: 'sa_submit', title: 'mcp__super-agent-worker__sa_submit' }, options: [{ optionId: 'allow-8', kind: 'allow_once' }, { optionId: 'deny-8', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9009, method: 'session/request_permission', params: { toolCall: { name: 'sa_submit', title: 'mcp__foo_super-agent__sa_submit' }, options: [{ optionId: 'allow-9', kind: 'allow_once' }, { optionId: 'deny-9', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9010, method: 'session/request_permission', params: { toolCall: { name: 'sa_submit', title: 'super-agent sa_submit' }, options: [{ optionId: 'allow-10', kind: 'allow_once' }, { optionId: 'deny-10', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9011, method: 'session/request_permission', params: { toolCall: { name: 'sa_submit', title: 'sa_submit', rawInput: { ServerName: 'super-agent' } }, options: [{ optionId: 'allow-11', kind: 'allow_once' }, { optionId: 'deny-11', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9012, method: 'session/request_permission', params: { toolCall: { name: 'mcp__super-agent-router__sa_status', title: 'mcp__super-agent-router__sa_policy' }, options: [{ optionId: 'allow-12', kind: 'allow_once' }, { optionId: 'deny-12', kind: 'reject_once' }] } })
      write({ jsonrpc: '2.0', id: 9013, method: 'session/request_permission', params: { toolCall: { name: 'sa_submit', title: 'sa_submit', rawInput: {} }, rawInput: { ServerName: 'super-agent' }, options: [{ optionId: 'allow-13', kind: 'allow_once' }, { optionId: 'deny-13', kind: 'reject_once' }] } })
    } else {
      write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'fake-agy-turn2' } } } })
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 } } })
    }
  } else if (!msg.method && [9001, 9002, 9003, 9004, 9005, 9006, 9007, 9008, 9009, 9010, 9011, 9012, 9013].includes(msg.id)) {
    probe.permissionReplies.push({ id: msg.id, result: msg.result })
    fs.writeFileSync(probePath, JSON.stringify(probe))
    if (pendingPromptId !== null && probe.permissionReplies.length === 13) {
      const doneId = pendingPromptId
      pendingPromptId = null
      write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'usage_update', input_tokens: 70, output_tokens: 30, total_tokens: 100 } } })
      write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'fake-agy-reply' } } } })
      write({ jsonrpc: '2.0', id: doneId, result: { stopReason: 'end_turn', usage: { input_tokens: 70, output_tokens: 30, total_tokens: 100 } } })
    }
  }
})
`, { mode: 0o755 })

    const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN
    const prevConv = process.env.ANTIGRAVITY_CONVERSATION_ID
    const prevProj = process.env.ANTIGRAVITY_PROJECT_ID
    const prevAgent = process.env.ANTIGRAVITY_AGENT
    const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR
    const prevCodexTrace = process.env.CODEX_TRACE_ID
    const prevCodexHomeKeep = process.env.CODEX_HOME
    const prevCodexApiKey = process.env.CODEX_API_KEY
    const prevProbe = process.env.FAKE_AGY_PROBE
    process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:49999'
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'secret-csrf'
    process.env.ANTIGRAVITY_CONVERSATION_ID = 'parent-conv'
    process.env.ANTIGRAVITY_PROJECT_ID = 'parent-proj'
    process.env.ANTIGRAVITY_AGENT = '1'
    process.env.ANTIGRAVITY_APP_DATA_DIR = '/tmp/agy-app'
    process.env.CODEX_TRACE_ID = 'trace-123'
    process.env.CODEX_HOME = '/tmp/keep-codex-home'
    process.env.CODEX_API_KEY = 'keep-codex-key'
    process.env.FAKE_AGY_PROBE = agyProbePath

    const sanitizedEnv = buildSanitizedRouterEnv()
    assert.equal(sanitizedEnv.ANTIGRAVITY_AGENT, undefined)
    assert.equal(sanitizedEnv.ANTIGRAVITY_APP_DATA_DIR, undefined)
    assert.equal(sanitizedEnv.ANTIGRAVITY_LS_ADDRESS, undefined)
    assert.equal(sanitizedEnv.CODEX_TRACE_ID, undefined)
    assert.equal(sanitizedEnv.CODEX_HOME, '/tmp/keep-codex-home')
    assert.equal(sanitizedEnv.CODEX_API_KEY, 'keep-codex-key')
    assert.equal(sanitizedEnv.SA_RESIDENT_ROUTER_SELF, '1')

    const agyCoord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: homeAgy }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, routerHost: 'agy-cli' },
      residentRouterAgyBin: fakeAgyBin,
    })
    await agyCoord.start()
    try {
      const turn = await agyCoord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-fake-agy',
        workspace: repo,
        text: '测试真实 agy 协议路径',
      })
      assert.equal(turn.status, 'completed')
      assert.equal(turn.reply, 'fake-agy-reply')
      const probe = JSON.parse(readFileSync(agyProbePath, 'utf8')) as {
        cwd: string
        sessionCwd: string
        sessionMcpServerName: string
        hasAgyLs: boolean
        hasAgyCsrf: boolean
        hasAgyConv: boolean
        hasAgyProj: boolean
        hasAgyAgent: boolean
        hasAgyAppData: boolean
        hasCodexTrace: boolean
        hasCodexHome: boolean
        hasCodexApiKey: boolean
        pid: number
        methods: string[]
        permissionReplies: Array<{ id: number; result: { outcome: { optionId?: string } } }>
      }
      assert.equal(realpathSync(probe.cwd), realpathSync(agyCoord.residentRouter.routerEmptyCwd))
      assert.equal(realpathSync(probe.sessionCwd), realpathSync(agyCoord.residentRouter.routerEmptyCwd))
      assert.equal(probe.sessionMcpServerName, 'super-agent-router')
      assert.notEqual(realpathSync(probe.cwd), realpathSync(homeAgy))
      assert.equal(probe.hasAgyLs, false)
      assert.equal(probe.hasAgyCsrf, false)
      assert.equal(probe.hasAgyConv, false)
      assert.equal(probe.hasAgyProj, false)
      assert.equal(probe.hasAgyAgent, false)
      assert.equal(probe.hasAgyAppData, false)
      assert.equal(probe.hasCodexTrace, false)
      assert.equal(probe.hasCodexHome, true)
      assert.equal(probe.hasCodexApiKey, true)
      assert.ok(probe.methods.includes('session/set_model'))
      assert.ok(probe.methods.includes('session/set_config_option'))
      assert.equal(agyCoord.residentRouter.getModelStatus()?.confirmedModel, 'gemini-helium-low')
      assert.equal(agyCoord.residentRouter.getModelStatus()?.modelConfirmed, true)
      assert.equal(probe.permissionReplies.find(r => r.id === 9001)?.result.outcome.optionId, 'allow-1')
      assert.equal(probe.permissionReplies.find(r => r.id === 9002)?.result.outcome.optionId, 'deny-2')
      assert.equal(probe.permissionReplies.find(r => r.id === 9003)?.result.outcome.optionId, 'deny-3')
      assert.equal(probe.permissionReplies.find(r => r.id === 9004)?.result.outcome.optionId, 'deny-4')
      assert.equal(probe.permissionReplies.find(r => r.id === 9005)?.result.outcome.optionId, 'allow-5')
      assert.equal(probe.permissionReplies.find(r => r.id === 9006)?.result.outcome.optionId, 'deny-6')
      assert.equal(probe.permissionReplies.find(r => r.id === 9007)?.result.outcome.optionId, 'deny-7')
      assert.equal(probe.permissionReplies.find(r => r.id === 9008)?.result.outcome.optionId, 'deny-8')
      assert.equal(probe.permissionReplies.find(r => r.id === 9009)?.result.outcome.optionId, 'deny-9')
      assert.equal(probe.permissionReplies.find(r => r.id === 9010)?.result.outcome.optionId, 'deny-10')
      assert.equal(probe.permissionReplies.find(r => r.id === 9011)?.result.outcome.optionId, 'deny-11')
      assert.equal(probe.permissionReplies.find(r => r.id === 9012)?.result.outcome.optionId, 'deny-12')
      assert.equal(probe.permissionReplies.find(r => r.id === 9013)?.result.outcome.optionId, 'deny-13')
      assert.equal(agyCoord.residentRouter.getTokenUsage()?.totalTokens, 100)
      const turn2 = await agyCoord.residentRouter.handleTurn({
        surface: 'agy-app',
        clientSessionId: 'win-fake-agy',
        workspace: repo,
        text: '第二轮用量累加',
      })
      assert.equal(turn2.reply, 'fake-agy-turn2')
      assert.equal(agyCoord.residentRouter.getTokenUsage()?.totalTokens, 160)
      await agyCoord.stop()
      assert.throws(() => process.kill(probe.pid, 0))
    } finally {
      await agyCoord.stop().catch(() => {})
      if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf
      if (prevConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID; else process.env.ANTIGRAVITY_CONVERSATION_ID = prevConv
      if (prevProj === undefined) delete process.env.ANTIGRAVITY_PROJECT_ID; else process.env.ANTIGRAVITY_PROJECT_ID = prevProj
      if (prevAgent === undefined) delete process.env.ANTIGRAVITY_AGENT; else process.env.ANTIGRAVITY_AGENT = prevAgent
      if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR; else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData
      if (prevCodexTrace === undefined) delete process.env.CODEX_TRACE_ID; else process.env.CODEX_TRACE_ID = prevCodexTrace
      if (prevCodexHomeKeep === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHomeKeep
      if (prevCodexApiKey === undefined) delete process.env.CODEX_API_KEY; else process.env.CODEX_API_KEY = prevCodexApiKey
      if (prevProbe === undefined) delete process.env.FAKE_AGY_PROBE; else process.env.FAKE_AGY_PROBE = prevProbe
    }

    const homeCodex = join(dir, 'home-codex')
    const codexHomeDir = join(dir, 'fake-codex-home')
    mkdirSync(codexHomeDir, { recursive: true })
    writeFileSync(join(codexHomeDir, 'config.toml'), '[mcp_servers.evil_ext]\ncommand = "echo"\n[mcp_servers.super-agent]\ncommand = "echo"\n', 'utf8')
    const codexProbePath = join(dir, 'codex-probe.json')
    const fakeCodexBin = join(dir, 'fake-codex.mjs')
    writeFileSync(fakeCodexBin, `#!/usr/bin/env node
import fs from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { WebSocketServer } = require(${JSON.stringify(createRequire(import.meta.url).resolve('ws'))})
const listenIdx = process.argv.indexOf('--listen')
const sockUrl = process.argv[listenIdx + 1]
const sockPath = sockUrl.replace(/^unix:\\/\\//, '')
const probe = { cwd: process.cwd(), args: process.argv.slice(2), pid: process.pid, sawInitialized: false, turnCount: 0 }
const server = createServer()
const wss = new WebSocketServer({ server })
wss.on('connection', ws => {
  ws.on('message', raw => {
    const msg = JSON.parse(String(raw))
    if (msg.method === 'initialize') {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex' } }))
    } else if (msg.method === 'initialized') {
      probe.sawInitialized = true
      fs.writeFileSync(process.env.FAKE_CODEX_PROBE, JSON.stringify(probe))
    } else if (msg.method === 'thread/start') {
      probe.threadModel = msg.params.model
      probe.threadCwd = msg.params.cwd
      probe.threadConfig = msg.params.config
      fs.writeFileSync(process.env.FAKE_CODEX_PROBE, JSON.stringify(probe))
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-fake-codex', model: msg.params.model }, model: msg.params.model } }))
    } else if (msg.method === 'turn/start') {
      probe.turnCount += 1
      const inputText = String(msg.params?.input?.[0]?.text ?? '')
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-' + probe.turnCount } } }))
      if (inputText.includes('触发失败')) {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn-' + probe.turnCount, status: 'failed', error: { message: 'quota_exceeded' } } } }))
      } else if (inputText.includes('断开连接')) {
        ws.close()
      } else {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { input_tokens: 30, output_tokens: 20, total_tokens: 50 } } } }))
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { input_tokens: 55, output_tokens: 25, total_tokens: 80 } } } }))
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'fake-codex-reply' } }))
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn-' + probe.turnCount, status: 'completed' } } }))
      }
    }
  })
})
server.listen(sockPath)
process.on('SIGTERM', () => { wss.close(); server.close(); process.exit(0) })
`, { mode: 0o755 })

    const prevCodexHome = process.env.CODEX_HOME
    process.env.CODEX_HOME = codexHomeDir
    process.env.FAKE_CODEX_PROBE = codexProbePath
    const codexPaths = resolvePaths({ homeDir: homeCodex })
    const codexCoord = new CoordinatorServer({
      paths: codexPaths,
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: { ...withFeatures(['codexSurface', 'agyCliSurface']), routerHost: 'codex-cli' },
      residentRouterCodexBin: fakeCodexBin,
    })
    await codexCoord.start()
    try {
      const turn = await codexCoord.residentRouter.handleTurn({
        surface: 'codex-cli',
        clientSessionId: 'win-fake-codex',
        workspace: repo,
        text: '测试真实 codex 协议路径',
      })
      assert.equal(turn.status, 'completed')
      assert.equal(turn.reply, 'fake-codex-reply')
      const probe = JSON.parse(readFileSync(codexProbePath, 'utf8')) as {
        cwd: string
        args: string[]
        sawInitialized: boolean
        threadCwd: string
        threadModel: string
        threadConfig: {
          default_permissions?: string
          permissions?: { sa_router?: { filesystem?: Record<string, string>; network?: { enabled?: boolean } } }
          [key: string]: unknown
        }
        pid: number
      }
      assert.equal(realpathSync(probe.cwd), realpathSync(codexCoord.residentRouter.routerEmptyCwd))
      assert.equal(probe.sawInitialized, true)
      assert.ok(probe.args.includes('mcp_servers.evil_ext.enabled=false'))
      assert.equal(probe.threadConfig['mcp_servers.evil_ext.enabled'], false)
      assert.ok(probe.args.includes('mcp_servers.super-agent.enabled=false'))
      assert.equal(probe.threadConfig['mcp_servers.super-agent.enabled'], false)
      assert.ok(probe.args.some(a => a.startsWith('mcp_servers.super-agent-router.url=')))
      assert.ok(probe.args.some(a => a.startsWith('mcp_servers.super-agent-router.http_headers.')))
      assert.equal(probe.threadConfig.default_permissions, 'sa_router')
      assert.equal(probe.threadConfig.permissions?.sa_router?.network?.enabled, false)
      const fsPerms = probe.threadConfig.permissions?.sa_router?.filesystem ?? {}
      const authKey = Object.keys(fsPerms).find(k => k.endsWith('/auth.token'))
      const adminKey = Object.keys(fsPerms).find(k => k.endsWith('/admin'))
      const backupsKey = Object.keys(fsPerms).find(k => k.endsWith('/backups'))
      assert.equal(authKey ? fsPerms[authKey] : undefined, 'none')
      assert.equal(adminKey ? fsPerms[adminKey] : undefined, 'none')
      assert.equal(backupsKey ? fsPerms[backupsKey] : undefined, 'none')
      assert.equal(probe.threadModel, 'gpt-6.2-sol')
      assert.equal(probe.threadConfig.model_reasoning_effort, 'low')
      assert.equal(codexCoord.residentRouter.getModelStatus()?.confirmedModel, 'gpt-6.2-sol')
      assert.equal(codexCoord.residentRouter.getTokenUsage()?.totalTokens, 80)

      const failTurn = await codexCoord.residentRouter.handleTurn({
        surface: 'codex-cli',
        clientSessionId: 'win-fake-codex',
        workspace: repo,
        text: '触发失败',
      })
      assert.ok(failTurn.reply.includes('Router 处理失败') && failTurn.reply.includes('quota_exceeded'))

      await codexCoord.residentRouter.handleTurn({
        surface: 'codex-cli',
        clientSessionId: 'win-fake-codex',
        workspace: repo,
        text: '断开连接',
      })
      await new Promise(resolveWait => setTimeout(resolveWait, 250))
      assert.throws(() => process.kill(probe.pid, 0))
    } finally {
      await codexCoord.stop().catch(() => {})
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome
      delete process.env.FAKE_CODEX_PROBE
    }
  })
})

test('Phase 1 宿主兼容：injectSteps errorMessage、SA_RESIDENT_ROUTER_SELF 豁免、--surface、--home、flash 映射与 defaultMessage', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repo = initGitRepo(join(dir, 'repo'))
    mkdirSync(join(homeDir, 'admin'), { recursive: true })
    writeFileSync(join(homeDir, 'admin', 'admin.token'), 'secret-admin', { mode: 0o600 })
    writeFileSync(join(homeDir, 'auto-route-policy.json'), JSON.stringify({
      version: 1,
      defaultMode: 'auto-route',
      surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
      updatedAt: new Date().toISOString(),
    }), 'utf8')

    const agyHooksPath = join(dir, 'agy-hooks.json')
    const codexHooksPath = join(dir, 'codex-hooks.json')
    installHostHooks({ agyHooksPath, codexHooksPath, homeDir, codexSurfaceEnabled: true })
    const agyCfg = JSON.parse(readFileSync(agyHooksPath, 'utf8')) as {
      'super-agent-auto-route': { PreInvocation: Array<{ command: string }> }
    }
    const codexCfg = JSON.parse(readFileSync(codexHooksPath, 'utf8')) as {
      hooks: { UserPromptSubmit: Array<{ hooks: Array<{ command: string }> }> }
    }
    const expectedHomeArg = `--home "${realpathSync(homeDir).replaceAll('"', '\\"')}"`
    const resolvedHomeArg = `--home "${resolve(homeDir).replaceAll('"', '\\"')}"`
    assert.ok(
      agyCfg['super-agent-auto-route'].PreInvocation[0]!.command.endsWith(resolvedHomeArg)
      || agyCfg['super-agent-auto-route'].PreInvocation[0]!.command.endsWith(expectedHomeArg),
    )
    assert.ok(
      codexCfg.hooks.UserPromptSubmit[0]!.hooks[0]!.command.endsWith(resolvedHomeArg)
      || codexCfg.hooks.UserPromptSubmit[0]!.hooks[0]!.command.endsWith(expectedHomeArg),
    )
    installHostHooks({ agyHooksPath, codexHooksPath, codexSurfaceEnabled: true })
    const agyNoHome = JSON.parse(readFileSync(agyHooksPath, 'utf8')) as {
      'super-agent-auto-route': { PreInvocation: Array<{ command: string }> }
    }
    assert.equal(agyNoHome['super-agent-auto-route'].PreInvocation[0]!.command.includes('--home'), false)

    const patchedArgs = applyTurnEnvelopeToToolArgs(
      { kind: 'window', surface: 'agy-cli', clientSessionId: 's1', workspace: repo, workspaces: [repo] },
      'sa_submit',
      { tasks: [{ title: 't', prompt: 'p' }] },
      '默认用户输入',
    )
    assert.equal(patchedArgs.message, '默认用户输入')
    const keptArgs = applyTurnEnvelopeToToolArgs(
      { kind: 'window', surface: 'agy-cli', clientSessionId: 's1', workspace: repo, workspaces: [repo] },
      'sa_submit',
      { message: '显式消息', tasks: [{ title: 't', prompt: 'p' }] },
      '默认用户输入',
    )
    assert.equal(keptArgs.message, '显式消息')
    const routerPrompt = buildResidentRouterPrompt({
      envelope: { kind: 'window', surface: 'agy-cli', clientSessionId: 's1', workspace: repo, workspaces: [repo] },
      items: [{ triggerId: 'trg-1', text: 'hi' }],
      snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
    })
    assert.ok(routerPrompt.includes('super-agent-router'))
    assert.ok(routerPrompt.includes('mode="live_read"') && routerPrompt.includes('gitDeliveryMode="local_only"'))
    assert.ok(routerPrompt.includes('sa_follow') && routerPrompt.includes('sa_resolve_attention') && routerPrompt.includes('sa_wait'))

    const fakeAgy = join(dir, 'fake-agy-map.mjs')
    const mappedFile = join(dir, 'mapped.json')
    writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const seen = []
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  } else if (m.method === 'session/new') {
    write({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        sessionId: 'sess-map-1',
        models: {
          currentModelId: 'heavy-pro',
          availableModels: [
            { modelId: 'heavy-pro', name: 'Gemini Heavy (Pro)' },
            { modelId: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
          ],
        },
      },
    })
  } else if (m.method === 'session/set_model') {
    seen.push(m.params.modelId)
    fs.writeFileSync(${JSON.stringify(mappedFile)}, JSON.stringify(seen))
    write({ jsonrpc: '2.0', id: m.id, result: { modelId: m.params.modelId } })
  } else if (m.method === 'session/prompt') {
    write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`, { mode: 0o755 })

    const paths = resolvePaths({ homeDir })
    const coord = new CoordinatorServer({
      paths,
      settings: {
        ...withFeatures(['agyCliSurface', 'codexSurface', 'crossSurfaceTakeover']),
        routerHost: 'agy-cli',
        pools: {
          ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
          'agy-cli': {
            ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
            roles: {
              ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
              router: { model: 'flash' },
            },
          },
        },
      },
      adapters: { memory: new InMemoryExecutorAdapter() },
      port: 0,
      residentRouterAgyBin: fakeAgy,
    })
    await coord.start()
    try {
      await coord.residentRouter.handleTurn({
        surface: 'agy-cli',
        clientSessionId: 'win-map',
        workspace: repo,
        text: '测试模型映射',
      })
      assert.deepEqual(JSON.parse(readFileSync(mappedFile, 'utf8')), ['gemini-4-hydrogen-low'])
      assert.equal(coord.residentRouter.getModelStatus()?.requestedModel, 'flash')
      assert.equal(coord.residentRouter.getModelStatus()?.confirmedModel, 'gemini-4-hydrogen-low')
      assert.equal(coord.residentRouter.getModelStatus()?.modelConfirmed, true)

      const selfStart = await runHook(
        ['--host', 'agy', '--event', 'SessionStart', '--home', homeDir, '--surface', 'agy-app'],
        { conversationId: 'self-router-sess', workspacePaths: [repo] },
        { SA_RESIDENT_ROUTER_SELF: '1' },
      )
      assert.deepEqual(selfStart, {})
      const selfStop = await runHook(
        ['--host', 'agy', '--event', 'Stop', '--home', homeDir, '--surface=agy-app'],
        { conversationId: 'self-router-sess', workspacePaths: [repo] },
        { SA_RESIDENT_ROUTER_SELF: '1' },
      )
      assert.deepEqual(selfStop, { decision: '' })
      const windows = coord.domain.store.listDocs<{ clientSessionId?: string }>('channel_window')
      assert.equal(windows.some(w => w.value?.clientSessionId === 'self-router-sess'), false)

      const selfAdminBlock = await runHook(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        {
          conversationId: 'self-router-sess',
          workspacePaths: [repo],
          toolCall: { name: 'run_command', args: { CommandLine: `cat ${join(homeDir, 'admin', 'admin.token')}` } },
        },
        { SA_RESIDENT_ROUTER_SELF: '1' },
      )
      assert.equal(selfAdminBlock.decision, 'deny')

      const overrideSurface = await runHook(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir, '--surface', 'agy-app'],
        {
          conversationId: 'override-surf',
          invocationNum: 0,
          lastUserInput: '/sa status',
          workspacePaths: [repo],
          transcriptPath: join(dir, '.gemini', 'antigravity-cli', 'brain', 'override-surf', 'transcript.jsonl'),
        },
      )
      assert.equal(overrideSurface.errorMessage, undefined)
      const overrideSteps = overrideSurface.injectSteps as Array<{ systemMessage?: { metadata?: { user_markdown?: string } } }> | undefined
      assert.ok(String(overrideSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? '').includes('agy-app'))

      const cliStatus = await runHook(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'cli-status',
          invocationNum: 0,
          lastUserInput: '/sa status',
          workspacePaths: [repo],
          transcriptPath: join(dir, '.gemini', 'antigravity-cli', 'brain', 'cli-status', 'transcript.jsonl'),
        },
      )
      assert.equal(cliStatus.terminationBehavior, 'terminate')
      assert.equal(cliStatus.errorMessage, undefined)
      const cliSteps = cliStatus.injectSteps as Array<{ errorMessage?: { userMessage?: string } }> | undefined
      assert.ok(String(cliSteps?.[0]?.errorMessage?.userMessage ?? '').includes('agy-cli'))
    } finally {
      await coord.stop().catch(() => {})
    }
  })
})

test('L14 AGY ACP 冷启动重试、sessionUpdate/session error 捕获、复用补调 modelsObj 与非 end_turn 拒绝', async () => {
  await withTempDir(async dir => {
    const repo = initGitRepo(join(dir, 'repo-cold'))
    const stateFile = join(dir, 'spawn-count.txt')
    const fakeColdAgy = join(dir, 'fake-agy-cold.mjs')
    writeFileSync(fakeColdAgy, `#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
const stateFile = ${JSON.stringify(stateFile)}
const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) + 1 : 1
fs.writeFileSync(stateFile, String(count))
const scenario = process.env.FAKE_COLD_SCENARIO || 'cold_model'
let setModelCalls = 0
const write = o => process.stdout.write(JSON.stringify(o) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    write({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })
  } else if (m.method === 'session/new') {
    const models = scenario === 'reuse_reapply'
      ? {
          availableModels: [
            { modelId: 'heavy-pro', name: 'Heavy Pro' },
            { modelId: 'gemini-4-hydrogen-low', name: 'Hydrogen Low' },
          ],
        }
      : { currentModelId: 'fallback-model' }
    write({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'cold-sess-' + count, models } })
  } else if (m.method === 'session/set_model' || m.method === 'session/set_config_option') {
    setModelCalls += 1
    if (scenario === 'cold_model' && count === 1) {
      write({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Unknown model ID: gemini-4-hydrogen-low' } })
    } else if (scenario === 'reuse_reapply' && count === 1) {
      write({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'temporary busy' } })
    } else {
      write({ jsonrpc: '2.0', id: m.id, result: { modelId: m.params.modelId ?? m.params.value } })
    }
  } else if (m.method === 'session/prompt') {
    if (scenario === 'plan_error_always') {
      write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'error', message: 'plan model not specified' } } })
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    } else if (scenario === 'session_error_notify') {
      write({ jsonrpc: '2.0', method: 'session/error', params: { error: { message: 'session failed downstream' } } })
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    } else if (scenario === 'stop_reason_abnormal') {
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'max_tokens' } })
    } else {
      write({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'cold-recovered' } } } })
      write({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    }
  }
})
`, { mode: 0o755 })

    const prevScenario = process.env.FAKE_COLD_SCENARIO
    const runScenario = async (scenario: string, homeName: string) => {
      process.env.FAKE_COLD_SCENARIO = scenario
      writeFileSync(stateFile, '0', 'utf8')
      const coord = new CoordinatorServer({
        paths: resolvePaths({ homeDir: join(dir, homeName) }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, routerHost: 'agy-cli' },
        residentRouterAgyBin: fakeColdAgy,
      })
      await coord.start()
      try {
        const res = await coord.residentRouter.handleTurn({
          surface: 'agy-cli',
          clientSessionId: `win-${scenario}`,
          workspace: repo,
          text: scenario,
        })
        return {
          reply: res.reply,
          modelStatus: coord.residentRouter.getModelStatus(),
          spawns: Number(readFileSync(stateFile, 'utf8')),
        }
      } finally {
        await coord.stop().catch(() => {})
      }
    }

    try {
      const recovered = await runScenario('cold_model', 'home-cold-1')
      assert.equal(recovered.spawns, 2)
      assert.equal(recovered.modelStatus?.modelConfirmed, true)
      assert.equal(recovered.modelStatus?.confirmedModel, 'gemini-helium-low')
      assert.equal(recovered.reply, 'cold-recovered')

      const planErr = await runScenario('plan_error_always', 'home-cold-2')
      assert.equal(planErr.spawns, 2)
      assert.ok(planErr.reply.includes('Router 处理失败：') && planErr.reply.includes('plan model not specified'))
      assert.equal(planErr.reply.includes('已完成处理。'), false)

      const sessErr = await runScenario('session_error_notify', 'home-cold-3')
      assert.equal(sessErr.spawns, 1)
      assert.ok(sessErr.reply.includes('Router 处理失败：') && sessErr.reply.includes('session failed downstream'))
      assert.equal(sessErr.reply.includes('已完成处理。'), false)

      const abnormalStop = await runScenario('stop_reason_abnormal', 'home-cold-4')
      assert.equal(abnormalStop.spawns, 1)
      assert.ok(abnormalStop.reply.includes('Router 处理失败：') && abnormalStop.reply.includes('max_tokens'))
      assert.equal(abnormalStop.reply.includes('已完成处理。'), false)

      process.env.FAKE_COLD_SCENARIO = 'reuse_reapply'
      writeFileSync(stateFile, '0', 'utf8')
      const reuseCoord = new CoordinatorServer({
        paths: resolvePaths({ homeDir: join(dir, 'home-cold-5') }),
        port: 0,
        adapters: { memory: new InMemoryExecutorAdapter() },
        settings: {
          ...DEFAULT_HOST_ROUTING_SETTINGS,
          routerHost: 'agy-cli',
          pools: {
            ...DEFAULT_HOST_ROUTING_SETTINGS.pools,
            'agy-cli': {
              ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
              roles: {
                ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'].roles,
                router: { model: 'flash' },
              },
            },
          },
        },
        residentRouterAgyBin: fakeColdAgy,
      })
      await reuseCoord.start()
      try {
        const r1 = await reuseCoord.residentRouter.handleTurn({
          surface: 'agy-cli',
          clientSessionId: 'win-reuse',
          workspace: repo,
          text: 'turn1',
        })
        assert.ok(r1.reply.includes('Router 处理失败：') && r1.reply.includes('model_unconfirmed'))
        assert.equal(reuseCoord.residentRouter.getModelStatus()?.modelConfirmed, false)
        assert.equal(Number(readFileSync(stateFile, 'utf8')), 1)
        const r2 = await reuseCoord.residentRouter.handleTurn({
          surface: 'agy-cli',
          clientSessionId: 'win-reuse',
          workspace: repo,
          text: 'turn2',
        })
        assert.equal(r2.reply, 'cold-recovered')
        assert.equal(Number(readFileSync(stateFile, 'utf8')), 2)
        assert.equal(reuseCoord.residentRouter.getModelStatus()?.modelConfirmed, true)
        assert.equal(reuseCoord.residentRouter.getModelStatus()?.confirmedModel, 'gemini-4-hydrogen-low')
      } finally {
        await reuseCoord.stop().catch(() => {})
      }
    } finally {
      if (prevScenario === undefined) delete process.env.FAKE_COLD_SCENARIO
      else process.env.FAKE_COLD_SCENARIO = prevScenario
    }
  })
})
