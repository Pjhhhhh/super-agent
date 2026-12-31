/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { DEFAULT_HOST_ROUTING_SETTINGS } from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { OutboxRelay } from '../src/outbox-relay.ts'
import { resolvePaths } from '../src/paths.ts'
import { InMemoryExecutorAdapter } from './in-memory-adapter.ts'

const HOOK_ENTRY = resolve(import.meta.dirname, '..', 'bin', 'auto-route-hook.mjs')

function withTempRoot<T>(run: (root: string) => Promise<T> | T): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-receipt-native-')))
  return Promise.resolve().then(() => run(root)).finally(() => rmSync(root, { recursive: true, force: true }))
}

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { stdio: 'pipe' })
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.invalid'], { stdio: 'pipe' })
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User'], { stdio: 'pipe' })
  writeFileSync(join(dir, 'README.md'), 'init\n', 'utf8')
  mkdirSync(join(dir, 'src', 'http'), { recursive: true })
  writeFileSync(join(dir, 'src', 'http', 'panel-data.ts'), 'export const panel = 1\n', 'utf8')
  writeFileSync(join(dir, 'src', 'foo.ts'), 'export const foo = 1\n'.repeat(15), 'utf8')
  execFileSync('git', ['-C', dir, 'add', 'README.md', 'src/http/panel-data.ts', 'src/foo.ts'], { stdio: 'pipe' })
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'pipe' })
  return realpathSync(dir)
}

function runHook(homeDir: string, payload: Record<string, unknown>, surface = 'agy-app'): Promise<Record<string, unknown>> {
  return new Promise((resolveOut, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, SUPER_AGENT_HOME: homeDir }
    delete env.SA_RESIDENT_ROUTER_SELF
    delete env.ANTIGRAVITY_LS_ADDRESS
    delete env.ANTIGRAVITY_CSRF_TOKEN
    delete env.SA_AGY_DAEMON_DIR
    const child = spawn(process.execPath, [HOOK_ENTRY, '--host', 'agy', '--event', 'PreInvocation', '--home', homeDir, '--surface', surface], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += String(d) })
    child.stderr.on('data', d => { stderr += String(d) })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) {
        reject(new Error(`hook exit ${code}: ${stderr || stdout}`))
        return
      }
      try {
        resolveOut(JSON.parse(stdout || '{}') as Record<string, unknown>)
      } catch (err) {
        reject(new Error(`invalid hook json: ${stdout} (${String(err)})`))
      }
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

function extractUserMarkdown(hookOut: Record<string, unknown>): string {
  const steps = Array.isArray(hookOut.injectSteps) ? hookOut.injectSteps : []
  for (const step of steps) {
    if (step && typeof step === 'object') {
      const rec = step as { systemMessage?: { metadata?: { user_markdown?: unknown } } }
      const md = rec.systemMessage?.metadata?.user_markdown
      if (typeof md === 'string') return md
    }
  }
  return ''
}

function writeTranscript(path: string, userTexts: readonly string[]): void {
  mkdirSync(resolve(path, '..'), { recursive: true })
  const rows = userTexts.map((text, idx) => JSON.stringify({
    type: 'USER_INPUT',
    role: 'user',
    step_index: idx,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  }))
  writeFileSync(path, `${rows.join('\n')}\n`, 'utf8')
}

async function seedCompletedTicketWithOutbox(input: {
  readonly coord: CoordinatorServer
  readonly adapter: InMemoryExecutorAdapter
  readonly workspace: string
  readonly sessionId: string
  readonly title: string
  readonly summary: string
  readonly mode?: 'live_read' | 'write'
  readonly commitFile?: { readonly relPath: string; readonly content: string }
  readonly dirtyMainBeforeComplete?: boolean
}): Promise<{ readonly ticketId: string; readonly worktreePath: string; readonly branchName: string; readonly outboxText: string }> {
  const [ticket] = input.coord.domain.submit({
    opId: `op-${input.sessionId}-${Math.random().toString(36).slice(2, 8)}`,
    workspace: input.workspace,
    channel: { surface: 'agy-app', clientSessionId: input.sessionId },
    message: input.title,
    tasks: [{
      title: input.title,
      instructions: 'execute task',
      mode: input.mode ?? 'write',
      role: 'worker',
      gitDeliveryMode: 'local_only',
    }],
  })
  await input.coord.domain.dispatchTick({ memory: input.adapter })
  const row = input.coord.domain.store.getTicketIndex(ticket!.id)!
  const handle = input.coord.domain.store.getWorkerHandle(row.activeAssignmentId!)!
  const wt = input.coord.domain.store.getDoc<{ worktreePath: string; branchName: string }>('worktree', ticket!.id)
  if (wt && input.commitFile && existsSync(wt.worktreePath)) {
    const target = join(wt.worktreePath, input.commitFile.relPath)
    mkdirSync(resolve(target, '..'), { recursive: true })
    writeFileSync(target, input.commitFile.content, 'utf8')
    execFileSync('git', ['-C', wt.worktreePath, 'add', input.commitFile.relPath], { stdio: 'pipe' })
    execFileSync('git', ['-C', wt.worktreePath, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'feat: commit'], { stdio: 'pipe' })
  }
  if (input.dirtyMainBeforeComplete) {
    writeFileSync(join(input.workspace, 'dirty-main.txt'), 'dirty\n', 'utf8')
  }
  input.coord.domain.recordTokenUsage(handle.assignmentId, handle.generation, {
    totalTokens: 7_400_000,
    inputTokens: 7_300_000,
    cachedInputTokens: 7_000_000,
    cacheWriteInputTokens: 0,
    outputTokens: 100_000,
    reasoningOutputTokens: 0,
    source: 'agy-cli',
    updatedAt: new Date().toISOString(),
  })
  input.adapter.markExited(handle.assignmentId)
  const done = await input.coord.domain.verifyAndComplete(ticket!.id, {
    assignmentId: handle.assignmentId,
    generation: handle.generation,
    requirementsVersion: 1,
    threadId: handle.hostSessionId,
    summary: input.summary,
    accepted: true,
    evidence: [],
  }, { memory: input.adapter })
  assert.equal(done.status, 'completed')
  const reply = input.coord.domain.store.listOutbox().find(
    o => (o.ticketId === ticket!.id || o.ticketId === ticket!.coreId) && o.kind === 'reply',
  )
  assert.ok(reply, '预期生成 reply outbox')
  return {
    ticketId: ticket!.id,
    worktreePath: wt?.worktreePath ?? '',
    branchName: wt?.branchName ?? '',
    outboxText: reply.text,
  }
}

test('receipt-native-style 1: T-83 脱敏真样本在空闲推送与 /router/turn 顺带补收双入口输出一致的 AGY App 原生排版', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    writeFileSync(join(paths.homeDir, 'auto-route-policy.json'), JSON.stringify({
      version: 1,
      defaultMode: 'passthrough',
      surfaces: { 'agy-app': 'auto-route', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
      updatedAt: new Date().toISOString(),
    }))
    const adapter = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: '已收到。', mode: 'reply' }),
    })
    await coord.start()
    try {
      const title = '修复并优化 Super Agent 插件页面以及完整状态口径对齐面板与执行池筛选体验'
      assert.ok(title.length < 48 || title.length >= 20)
      const workerSummary = [
        '已修复并优化 Super Agent 插件页面，全面对齐 AGY App 核心主线，改动已完成测试。',
        '- 策略门控修正：单端开启 AGY App 自动路由时不再误显为“原生直通”，详见 `src/http/panel-data.ts`。',
        '- 执行池口径修复：关闭 Codex 执行池时不再虚报双池 0/20 槽位，见 [foo.ts](file:///WORKTREE_PLACEHOLDER/src/foo.ts#L5-L12)。',
      ].join('\n')

      // 入口 1：空闲推送 + 真实 bin/auto-route-hook.mjs ([后台回执] 同步结果)
      const sidPush = 'win-t83-push'
      const [ticket1] = coord.domain.submit({
        opId: 't83-push',
        workspace: repo,
        channel: { surface: 'agy-app', clientSessionId: sidPush },
        message: title,
        tasks: [{ title, instructions: 'fix panel', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const row1 = coord.domain.store.getTicketIndex(ticket1!.id)!
      const handle1 = coord.domain.store.getWorkerHandle(row1.activeAssignmentId!)!
      const wt1 = coord.domain.store.getDoc<{ worktreePath: string; branchName: string }>('worktree', ticket1!.id)!
      writeFileSync(join(wt1.worktreePath, 'README.md'), 'updated\n', 'utf8')
      execFileSync('git', ['-C', wt1.worktreePath, 'add', 'README.md'], { stdio: 'pipe' })
      execFileSync('git', ['-C', wt1.worktreePath, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'fix: panel'], { stdio: 'pipe' })
      const commit1 = execFileSync('git', ['-C', wt1.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim().slice(0, 12)
      coord.domain.recordTokenUsage(handle1.assignmentId, handle1.generation, {
        totalTokens: 7_400_000,
        inputTokens: 7_300_000,
        cachedInputTokens: 7_000_000,
        cacheWriteInputTokens: 0,
        outputTokens: 100_000,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: new Date().toISOString(),
      })
      adapter.markExited(handle1.assignmentId)
      const summaryWithWt1 = workerSummary.replace('WORKTREE_PLACEHOLDER', wt1.worktreePath.slice(1))
      await coord.domain.verifyAndComplete(ticket1!.id, {
        assignmentId: handle1.assignmentId,
        generation: handle1.generation,
        requirementsVersion: 1,
        threadId: handle1.hostSessionId,
        summary: summaryWithWt1,
        accepted: true,
        evidence: [],
      }, { memory: adapter })

      // 使用测试传输直接触发真实 pushAgyAppOutboxIfIdle，再验证真实 /router/turn 顺带补收
      const pushOut = await (async () => {
        const customRelay = new OutboxRelay({
          store: coord.domain.store,
          coalesceMs: 0,
          listSessions: () => [],
          notificationsEnabled: false,
          agyAppPushTransport: {
            probeConversationIdle: async () => ({ ok: true, idle: true }),
            sendSyncTrigger: async () => true,
          },
        })
        customRelay.recordAgyAppEndpoint('agy-app', sidPush, { address: 'http://127.0.0.1:49999', csrfToken: 'tok-1' })
        await customRelay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: sidPush }, repo)
        const claimed = customRelay.consumePushClaim({ surface: 'agy-app', clientSessionId: sidPush, normalizedWorkspace: repo })
        customRelay.stop()
        assert.equal(claimed.status, 'ok')
        return claimed.status === 'ok' ? claimed.claim.markdown : ''
      })()

      // 验证真样本核心原生排版特征
      assert.match(pushOut, new RegExp(`\\*\\*${title}\\*\\*（已快进合入 \`main\` · \`${commit1}\`）`))
      assert.equal(pushOut.split(title).length - 1, 1, '完整标题全文只出现 1 次')
      assert.ok(pushOut.includes('\n\n---\n\n### 要点明细\n\n'), pushOut)
      assert.ok(pushOut.includes('1. **策略门控修正**：'), pushOut)
      assert.ok(pushOut.includes('2. **执行池口径修复**：'), pushOut)
      assert.ok(pushOut.includes(`[panel-data.ts](file://${join(repo, 'src/http/panel-data.ts')})`), pushOut)
      assert.ok(pushOut.includes(`[foo.ts](file://${join(repo, 'src/foo.ts')}#L5-L12)`), pushOut)
      assert.doesNotMatch(pushOut, /\/worktrees\//)
      assert.match(pushOut, /_后台回执 · .*有效 Token `.*`.*_/)

      // 入口 2：真实 bin/auto-route-hook.mjs 经 /router/turn 顺带补收
      const sidTurn = 'win-t83-turn'
      const [ticket2] = coord.domain.submit({
        opId: 't83-turn',
        workspace: repo,
        channel: { surface: 'agy-app', clientSessionId: sidTurn },
        message: title,
        tasks: [{ title, instructions: 'fix panel', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const row2 = coord.domain.store.getTicketIndex(ticket2!.id)!
      const handle2 = coord.domain.store.getWorkerHandle(row2.activeAssignmentId!)!
      const wt2 = coord.domain.store.getDoc<{ worktreePath: string; branchName: string }>('worktree', ticket2!.id)!
      writeFileSync(join(wt2.worktreePath, 'README.md'), 'updated-2\n', 'utf8')
      execFileSync('git', ['-C', wt2.worktreePath, 'add', 'README.md'], { stdio: 'pipe' })
      execFileSync('git', ['-C', wt2.worktreePath, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'fix: panel 2'], { stdio: 'pipe' })
      const commit2 = execFileSync('git', ['-C', wt2.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim().slice(0, 12)
      coord.domain.recordTokenUsage(handle2.assignmentId, handle2.generation, {
        totalTokens: 7_400_000,
        inputTokens: 7_300_000,
        cachedInputTokens: 7_000_000,
        cacheWriteInputTokens: 0,
        outputTokens: 100_000,
        reasoningOutputTokens: 0,
        source: 'agy-cli',
        updatedAt: new Date().toISOString(),
      })
      adapter.markExited(handle2.assignmentId)
      const summaryWithWt2 = workerSummary.replace('WORKTREE_PLACEHOLDER', wt2.worktreePath.slice(1))
      await coord.domain.verifyAndComplete(ticket2!.id, {
        assignmentId: handle2.assignmentId,
        generation: handle2.generation,
        requirementsVersion: 1,
        threadId: handle2.hostSessionId,
        summary: summaryWithWt2,
        accepted: true,
        evidence: [],
      }, { memory: adapter })

      const transcriptPath = join(root, 'brain', sidTurn, '.system_generated', 'logs', 'transcript.jsonl')
      writeTranscript(transcriptPath, ['顺带检查一下进度'])
      const hookRes = await runHook(paths.homeDir, {
        conversationId: sidTurn,
        workspacePaths: [repo],
        lastUserInput: '顺带检查一下进度',
        transcriptPath,
      })
      const turnMd = extractUserMarkdown(hookRes)
      assert.ok(turnMd.includes(`**${title}**（已快进合入 \`main\` · \`${commit2}\`）`), turnMd)
      assert.ok(turnMd.includes('\n\n---\n\n### 要点明细\n\n'), turnMd)
      assert.ok(turnMd.includes('1. **策略门控修正**：'), turnMd)
      assert.ok(turnMd.includes(`[panel-data.ts](file://${join(repo, 'src/http/panel-data.ts')})`), turnMd)
      assert.ok(turnMd.includes(`[foo.ts](file://${join(repo, 'src/foo.ts')}#L5-L12)`), turnMd)
      assert.doesNotMatch(turnMd, /\/worktrees\//)
      assert.match(turnMd, /_后台回执 · /)

      // 双出口回执骨架完全一致（归一化不同 commit SHA 后）
      const norm = (s: string) => s.replaceAll(commit1, '<SHA>').replaceAll(commit2, '<SHA>').split('\n\n---\n\n已收到。')[0]!
      assert.equal(norm(turnMd), norm(pushOut))
    } finally {
      await coord.stop()
    }
  })
})

test('receipt-native-style 2: 嵌套子仓下 worktree 文件链接准确映射至 ticketWorkspace 且零 /worktrees/ 残留', async () => {
  await withTempRoot(async root => {
    const parentRepo = initGitRepo(join(root, 'parent'))
    writeFileSync(join(parentRepo, '.gitignore'), '.gemini/\n', 'utf8')
    execFileSync('git', ['-C', parentRepo, 'add', '.gitignore'], { stdio: 'pipe' })
    execFileSync('git', ['-C', parentRepo, 'commit', '-m', 'ignore gemini'], { stdio: 'pipe' })
    const nestedRepo = initGitRepo(join(parentRepo, '.gemini', 'tmp', 'nested-demo'))

    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    writeFileSync(join(paths.homeDir, 'auto-route-policy.json'), JSON.stringify({
      version: 1,
      defaultMode: 'passthrough',
      surfaces: { 'agy-app': 'auto-route', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
      updatedAt: new Date().toISOString(),
    }))
    const adapter = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: '收到。', mode: 'reply' }),
    })
    await coord.start()
    try {
      const sid = 'win-nested-link'
      const [ticket] = coord.domain.submit({
        opId: 'nested-link-op',
        workspace: nestedRepo,
        channel: { surface: 'agy-app', clientSessionId: sid },
        message: '更新嵌套仓 foo.ts',
        tasks: [{ title: '更新嵌套仓 foo.ts', instructions: 'edit src/foo.ts', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const row = coord.domain.store.getTicketIndex(ticket!.id)!
      const handle = coord.domain.store.getWorkerHandle(row.activeAssignmentId!)!
      const wt = coord.domain.store.getDoc<{ worktreePath: string; branchName: string }>('worktree', ticket!.id)!
      writeFileSync(join(wt.worktreePath, 'src', 'foo.ts'), 'export const foo = 2\n'.repeat(15), 'utf8')
      execFileSync('git', ['-C', wt.worktreePath, 'add', 'src/foo.ts'], { stdio: 'pipe' })
      execFileSync('git', ['-C', wt.worktreePath, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'update foo'], { stdio: 'pipe' })
      adapter.markExited(handle.assignmentId)
      await coord.domain.verifyAndComplete(ticket!.id, {
        assignmentId: handle.assignmentId,
        generation: handle.generation,
        requirementsVersion: 1,
        threadId: handle.hostSessionId,
        summary: `已更新 [foo.ts](file://${wt.worktreePath}/src/foo.ts#L5-L12)。`,
        accepted: true,
        evidence: [],
      }, { memory: adapter })

      const customRelay = new OutboxRelay({
        store: coord.domain.store,
        coalesceMs: 0,
        listSessions: () => [],
        notificationsEnabled: false,
        agyAppPushTransport: {
          probeConversationIdle: async () => ({ ok: true, idle: true }),
          sendSyncTrigger: async () => true,
        },
      })
      customRelay.recordAgyAppEndpoint('agy-app', sid, { address: 'http://127.0.0.1:49999', csrfToken: 'tok-n' })
      await customRelay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: sid }, nestedRepo)
      const claimed = customRelay.consumePushClaim({ surface: 'agy-app', clientSessionId: sid, normalizedWorkspace: nestedRepo })
      customRelay.stop()
      assert.equal(claimed.status, 'ok')
      if (claimed.status === 'ok') {
        assert.ok(claimed.claim.markdown.includes(`[foo.ts](file://${join(nestedRepo, 'src/foo.ts')}#L5-L12)`), claimed.claim.markdown)
        assert.doesNotMatch(claimed.claim.markdown, /\/worktrees\//)
      }
    } finally {
      await coord.stop()
    }
  })
})

test('receipt-native-style 3: 四类骨架全覆盖（简短只读/待手动合入置顶/提问审批/验收未通过/多条合并）', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    const adapter = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: '收到。', mode: 'reply' }),
    })
    await coord.start()
    try {
      const claimSession = async (sid: string): Promise<string> => {
        const customRelay = new OutboxRelay({
          store: coord.domain.store,
          coalesceMs: 0,
          listSessions: () => [],
          notificationsEnabled: false,
          agyAppPushTransport: {
            probeConversationIdle: async () => ({ ok: true, idle: true }),
            sendSyncTrigger: async () => true,
          },
        })
        customRelay.recordAgyAppEndpoint('agy-app', sid, { address: 'http://127.0.0.1:49999', csrfToken: 'tok-3' })
        await customRelay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: sid }, repo)
        const claimed = customRelay.consumePushClaim({ surface: 'agy-app', clientSessionId: sid, normalizedWorkspace: repo })
        customRelay.stop()
        assert.equal(claimed.status, 'ok')
        return claimed.status === 'ok' ? claimed.claim.markdown : ''
      }

      // 3a. 简短只读回执：不硬插 --- 和 ### 要点明细
      const sidRo = 'win-short-ro'
      await seedCompletedTicketWithOutbox({
        coord,
        adapter,
        workspace: repo,
        sessionId: sidRo,
        title: '统计 orders.csv',
        summary: '共 6 条记录：red 3 条、blue 2 条、green 1 条。',
        mode: 'live_read',
      })
      const roMd = await claimSession(sidRo)
      assert.doesNotMatch(roMd, /### 要点明细/)
      assert.doesNotMatch(roMd, /\n---\n/)
      assert.match(roMd, /_后台回执 · /)

      // 3b. 未合入写单：> ⚠️ **待手动合入** 置顶在明细列表之前，保留分支胶囊与关键字
      const sidUn = 'win-unmerged'
      const un = await seedCompletedTicketWithOutbox({
        coord,
        adapter,
        workspace: repo,
        sessionId: sidUn,
        title: '新增未合入脚本',
        summary: '已完成脚本编写并本地提交。\n- 脚本模块：新增统计逻辑\n- 测试校验：全部通过',
        mode: 'write',
        commitFile: { relPath: 'unmerged-new.mjs', content: 'export const x = 1\n' },
        dirtyMainBeforeComplete: true,
      })
      const unMd = await claimSession(sidUn)
      const warnIdx = unMd.indexOf('> ⚠️ **待手动合入**')
      const detailIdx = unMd.indexOf('### 要点明细')
      assert.ok(warnIdx > 0 && detailIdx > warnIdx, `待手动合入提示必须置顶在明细之前:\n${unMd}`)
      assert.ok(unMd.includes(`\`${un.branchName}\``), unMd)
      assert.match(unMd, /尚未合入主工作区/)
      rmSync(join(repo, 'dirty-main.txt'), { force: true })

      // 3c. 提问与审批骨架
      const sidQ = 'win-question'
      coord.domain.store.enqueueOutbox({
        id: 'ob-q-1',
        channel: { source: 'local:agy-app', thread: sidQ, address: { workspace: repo } },
        kind: 'notice',
        ticketId: 'T-901',
        text: '[T-901 | kind=question | gen=1 | ws=' + repo + '] 请确认输出 JSON 还是纯文本？',
      }, true)
      const qMd = await claimSession(sidQ)
      assert.match(qMd, /^### 待你确认/m)
      assert.match(qMd, /> \*\*快捷操作\*\*：/)
      assert.match(qMd, /_后台回执_/)

      const sidA = 'win-approval'
      coord.domain.store.enqueueOutbox({
        id: 'ob-a-1',
        channel: { source: 'local:agy-app', thread: sidA, address: { workspace: repo } },
        kind: 'notice',
        ticketId: 'T-902',
        text: '[T-902 | kind=approval | gen=1 | ws=' + repo + '] 请求执行数据库迁移？',
      }, true)
      const aMd = await claimSession(sidA)
      assert.match(aMd, /^### 待你审批/m)
      assert.ok(aMd.includes('`批准。`') && aMd.includes('`拒绝。`'), aMd)

      // 3d. 验收未通过骨架
      const sidFail = 'win-fail'
      coord.domain.store.enqueueOutbox({
        id: 'ob-f-1',
        channel: { source: 'local:agy-app', thread: sidFail, address: { workspace: repo } },
        kind: 'notice',
        ticketId: 'T-903',
        text: '[验收未通过] 「汇总脚本」: 执行方自行报告结果待回修\n目标目录为独立 Git 仓库，不在当前授权边界内。',
      }, true)
      const fMd = await claimSession(sidFail)
      assert.match(fMd, /^### 【验收未通过】/m)
      assert.match(fMd, /\*\*执行方自行报告结果待回修\*\*/)
      assert.ok(fMd.includes('目标目录为独立 Git 仓库'), fMd)

      // 3e. 多条同批回执以 \n\n---\n\n 分隔
      const sidMulti = 'win-multi'
      coord.domain.store.enqueueOutbox({
        id: 'ob-m-1',
        channel: { source: 'local:agy-app', thread: sidMulti, address: { workspace: repo } },
        kind: 'reply',
        text: '第一条简短结果。',
      }, true)
      coord.domain.store.enqueueOutbox({
        id: 'ob-m-2',
        channel: { source: 'local:agy-app', thread: sidMulti, address: { workspace: repo } },
        kind: 'reply',
        text: '第二条简短结果。',
      }, true)
      const mMd = await claimSession(sidMulti)
      assert.ok(mMd.includes('第一条简短结果。') && mMd.includes('第二条简短结果。'), mMd)
      assert.ok(mMd.includes('\n\n---\n\n'), mMd)
    } finally {
      await coord.stop()
    }
  })
})

test('receipt-native-style 4: 对抗反例 A/B — 禁死链、禁越界、禁通配符误升级、代码块与 GFM 表格字节级保真', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const secretFile = join(root, 'secret.ts')
    writeFileSync(secretFile, 'export const secret = true\n', 'utf8')
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    const adapter = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({ reply: '收到。', mode: 'reply' }),
    })
    await coord.start()
    try {
      const sid = 'win-adversarial'
      const fakeWorktree = join(root, 'worktrees', 'abcdef12', 'demo-g1')
      const codeFence = [
        '```ts',
        '- key: value # keep T-36',
        `const p = "${fakeWorktree}/src/foo.ts"`,
        'const r = "src/foo.ts"',
        '```',
      ].join('\n')
      const table = '| 列A | 列B |\n|---|---|\n| src/foo.ts | - 保留 |'
      const summary = [
        '已完成核查并整理结果。',
        `- 不存在文件：[new.ts](file://${fakeWorktree}/src/unmerged-new.ts)`,
        `- 路径穿越：[secret.ts](file://${fakeWorktree}/../secret.ts) 与 [s2](file://${repo}/../secret.ts)`,
        '- 通配符保留：查看 `src/panel/*`',
        '',
        table,
        '',
        codeFence,
      ].join('\n')

      await seedCompletedTicketWithOutbox({
        coord,
        adapter,
        workspace: repo,
        sessionId: sid,
        title: '边界对抗测试',
        summary,
        mode: 'live_read',
      })

      const customRelay = new OutboxRelay({
        store: coord.domain.store,
        coalesceMs: 0,
        listSessions: () => [],
        notificationsEnabled: false,
        agyAppPushTransport: {
          probeConversationIdle: async () => ({ ok: true, idle: true }),
          sendSyncTrigger: async () => true,
        },
      })
      customRelay.recordAgyAppEndpoint('agy-app', sid, { address: 'http://127.0.0.1:49999', csrfToken: 'tok-adv' })
      await customRelay.pushAgyAppOutboxIfIdle({ surface: 'agy-app', clientSessionId: sid }, repo)
      const claimed = customRelay.consumePushClaim({ surface: 'agy-app', clientSessionId: sid, normalizedWorkspace: repo })
      customRelay.stop()
      assert.equal(claimed.status, 'ok')
      if (claimed.status === 'ok') {
        const md = claimed.claim.markdown
        // 反例 A：严禁死链、越界 file:// 与通配符升级
        assert.doesNotMatch(md, /file:\/\/[^\s)]*unmerged-new\.ts/)
        assert.doesNotMatch(md, /file:\/\/[^\s)]*secret\.ts/)
        assert.ok(md.includes('`src/unmerged-new.ts`'), md)
        assert.ok(md.includes('`src/panel/*`'), md)
        assert.doesNotMatch(md, /file:\/\/[^\s)]*panel\/\*/)
        // 散文段不得泄露 worktree 路径
        const outsideCode = md.split(codeFence).join('')
        assert.doesNotMatch(outsideCode, /\/worktrees\//)
        // 反例 B：代码块与 GFM 表格字节级保真
        assert.ok(md.includes(codeFence), `代码块必须字节级保真:\n${md}`)
        assert.ok(md.includes(table), `GFM 表格必须字节级保真:\n${md}`)
      }
    } finally {
      await coord.stop()
    }
  })
})

test('receipt-native-style 5: 完工入账的 ticket.summary 与 Router replyText 均零 /worktrees/ 泄露', async () => {
  await withTempRoot(async root => {
    const repo = initGitRepo(join(root, 'repo'))
    const paths = resolvePaths({ homeDir: join(root, 'home') })
    mkdirSync(paths.homeDir, { recursive: true })
    writeFileSync(join(paths.homeDir, 'auto-route-policy.json'), JSON.stringify({
      version: 1,
      defaultMode: 'passthrough',
      surfaces: { 'agy-app': 'auto-route', 'agy-cli': 'inherit', 'codex-cli': 'inherit' },
      updatedAt: new Date().toISOString(),
    }))
    const adapter = new InMemoryExecutorAdapter()
    let leakedSummarySeenByRouter = ''
    const coord = new CoordinatorServer({
      paths,
      settings: { ...DEFAULT_HOST_ROUTING_SETTINGS, diagnoseStalls: false },
      adapters: { memory: adapter },
      watchdogIntervalMs: null,
      coalesceMs: 10,
      notificationsEnabled: false,
      residentRouterHandler: async () => ({
        reply: `状态复述：${leakedSummarySeenByRouter}`,
        mode: 'reply',
      }),
    })
    await coord.start()
    try {
      // 正向：已快进合入时，ticket.summary（sa_status 视图）与 replyText 均映射至主工作区且零 /worktrees/
      const sidOk = 'win-summary-ok'
      const [tOk] = coord.domain.submit({
        opId: 'sum-ok',
        workspace: repo,
        channel: { surface: 'agy-app', clientSessionId: sidOk },
        message: '更新 foo.ts',
        tasks: [{ title: '更新 foo.ts', instructions: 'edit src/foo.ts', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const rowOk = coord.domain.store.getTicketIndex(tOk!.id)!
      const hOk = coord.domain.store.getWorkerHandle(rowOk.activeAssignmentId!)!
      const wtOk = coord.domain.store.getDoc<{ worktreePath: string }>('worktree', tOk!.id)!
      writeFileSync(join(wtOk.worktreePath, 'src', 'foo.ts'), 'export const foo = 3\n'.repeat(15), 'utf8')
      execFileSync('git', ['-C', wtOk.worktreePath, 'add', 'src/foo.ts'], { stdio: 'pipe' })
      execFileSync('git', ['-C', wtOk.worktreePath, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'update foo'], { stdio: 'pipe' })
      adapter.markExited(hOk.assignmentId)
      const doneOk = await coord.domain.verifyAndComplete(tOk!.id, {
        assignmentId: hOk.assignmentId,
        generation: hOk.generation,
        requirementsVersion: 1,
        threadId: hOk.hostSessionId,
        summary: `已完成 [foo.ts](file://${wtOk.worktreePath}/src/foo.ts#L5-L12)。`,
        accepted: true,
        evidence: [],
      }, { memory: adapter })
      assert.equal(doneOk.status, 'completed')
      assert.ok(doneOk.summary?.includes(`[foo.ts](file://${join(repo, 'src/foo.ts')}#L5-L12)`), `ticket.summary 未映射至主工作区: ${doneOk.summary}`)
      assert.doesNotMatch(doneOk.summary ?? '', /\/worktrees\//)

      // 模拟 Router 即使在 replyText 里吐出原始 worktree 链接，Hook 兜底仍能重写至主工作区
      leakedSummarySeenByRouter = `已完成 [foo.ts](file://${wtOk.worktreePath}/src/foo.ts#L5-L12)。`
      const tpOk = join(root, 'brain', sidOk, '.system_generated', 'logs', 'transcript.jsonl')
      writeTranscript(tpOk, ['查看状态'])
      const hookOk = await runHook(paths.homeDir, {
        conversationId: sidOk,
        workspacePaths: [repo],
        lastUserInput: '查看状态',
        transcriptPath: tpOk,
      })
      const mdOk = extractUserMarkdown(hookOk)
      assert.ok(mdOk.includes(`[foo.ts](file://${join(repo, 'src/foo.ts')}#L5-L12)`), mdOk)
      assert.doesNotMatch(mdOk, /\/worktrees\//)

      // 反例：未合入分支的新建文件，ticket.summary 与 replyText 均安全降级为代码胶囊且零 /worktrees/
      const sidUn = 'win-summary-unmerged'
      const [tUn] = coord.domain.submit({
        opId: 'sum-un',
        workspace: repo,
        channel: { surface: 'agy-app', clientSessionId: sidUn },
        message: '新增 unmerged.ts',
        tasks: [{ title: '新增 unmerged.ts', instructions: 'add src/unmerged.ts', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
      })
      await coord.domain.dispatchTick({ memory: adapter })
      const rowUn = coord.domain.store.getTicketIndex(tUn!.id)!
      const hUn = coord.domain.store.getWorkerHandle(rowUn.activeAssignmentId!)!
      const wtUn = coord.domain.store.getDoc<{ worktreePath: string }>('worktree', tUn!.id)!
      writeFileSync(join(wtUn.worktreePath, 'src', 'unmerged.ts'), 'export const u = 1\n', 'utf8')
      execFileSync('git', ['-C', wtUn.worktreePath, 'add', 'src/unmerged.ts'], { stdio: 'pipe' })
      execFileSync('git', ['-C', wtUn.worktreePath, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'add unmerged'], { stdio: 'pipe' })
      writeFileSync(join(repo, 'dirty-hold.txt'), 'dirty\n', 'utf8')
      adapter.markExited(hUn.assignmentId)
      const doneUn = await coord.domain.verifyAndComplete(tUn!.id, {
        assignmentId: hUn.assignmentId,
        generation: hUn.generation,
        requirementsVersion: 1,
        threadId: hUn.hostSessionId,
        summary: `已新增 [unmerged.ts](file://${wtUn.worktreePath}/src/unmerged.ts#L1)。`,
        accepted: true,
        evidence: [],
      }, { memory: adapter })
      assert.equal(doneUn.status, 'completed')
      assert.ok(doneUn.summary?.includes('`src/unmerged.ts#L1`'), `未合入文件应降级为代码胶囊: ${doneUn.summary}`)
      assert.doesNotMatch(doneUn.summary ?? '', /file:\/\/[^\s)]*unmerged\.ts/)
      assert.doesNotMatch(doneUn.summary ?? '', /\/worktrees\//)

      leakedSummarySeenByRouter = `已新增 [unmerged.ts](file://${wtUn.worktreePath}/src/unmerged.ts#L1)。`
      const tpUn = join(root, 'brain', sidUn, '.system_generated', 'logs', 'transcript.jsonl')
      writeTranscript(tpUn, ['查看未合入状态'])
      const hookUn = await runHook(paths.homeDir, {
        conversationId: sidUn,
        workspacePaths: [repo],
        lastUserInput: '查看未合入状态',
        transcriptPath: tpUn,
      })
      const mdUn = extractUserMarkdown(hookUn)
      assert.ok(mdUn.includes('`src/unmerged.ts#L1`'), mdUn)
      assert.doesNotMatch(mdUn, /file:\/\/[^\s)]*unmerged\.ts/)
      assert.doesNotMatch(mdUn, /\/worktrees\//)
    } finally {
      await coord.stop()
    }
  })
})
