import assert from 'node:assert/strict'
import { execFile as execFileCb, execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  AUTO_REVIEW_DEADLINE_MS,
  analyzeBlockingFindings,
  autoReviewAttentionId,
  buildAutoReviewBatchKey,
  reviewBatchDocId,
  reviewResultDocId,
  reviewSettlementDocId,
  reviewSnapshotDocId,
  type AutoReviewAttentionMetaDoc,
  type AutoReviewFindingItem,
  type ReviewBatchDoc,
  type ReviewInputSnapshot,
  type ReviewResultDoc,
  type ReviewSettlementDoc,
} from '../src/auto-review.ts'
import { saveTicketMeta } from '../src/subtasks.ts'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type LaunchContext,
  type RoleModel,
  type WorkerHandle,
} from '../src/contracts.ts'
import { isReadOnlyPermissionAllowed } from '../src/adapters/agy-cli.ts'
import { Domain } from '../src/domain.ts'
import { ForgeChannel, type DeliverInput, type DeliverResult } from '../src/forge-channel.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { ensurePaths, resolvePaths, saveAutoRoutePolicyFile } from '../src/paths.ts'
import type { AllocatedWorktree } from '../src/workspace-manager.ts'

const execFile = promisify(execFileCb)
const REPO_ROOT = resolve(import.meta.dirname, '..')
const CLI_SCRIPT = realpathSync(join(REPO_ROOT, 'bin', 'super-agent.mjs'))
const HOOK_SCRIPT = realpathSync(join(REPO_ROOT, 'bin', 'auto-route-hook.mjs'))
const TRUSTED_NODE = realpathSync(process.execPath)

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'super-agent-p1-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeClock(start = Date.parse('2026-12-19T10:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(++ms).toISOString(),
    nowMs: () => ms,
    advanceMs: (delta: number) => { ms += delta },
    setMs: (target: number) => { ms = target },
  }
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function initGitRepo(repoDir: string, files: Record<string, string> = { 'src/app.ts': 'export const value = 1\nexport const label = "init"\n' }): string {
  mkdirSync(repoDir, { recursive: true })
  git(['init', '-b', 'main'], repoDir)
  git(['config', 'user.name', 'P1 Test'], repoDir)
  git(['config', 'user.email', 'p1-test@example.invalid'], repoDir)
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoDir, rel)
    mkdirSync(resolve(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  git(['add', '.'], repoDir)
  git(['commit', '-m', 'chore: init repo'], repoDir)
  return realpathSync(repoDir)
}

function commitFile(worktreePath: string, relPath: string, content: string, message: string): string {
  const full = join(worktreePath, relPath)
  mkdirSync(resolve(full, '..'), { recursive: true })
  writeFileSync(full, content, 'utf8')
  git(['add', relPath], worktreePath)
  git(['commit', '-m', message], worktreePath)
  return git(['rev-parse', 'HEAD'], worktreePath)
}

class RecordingAdapter implements HostWorkerAdapter {
  readonly launches: Array<{ readonly ctx: LaunchContext; readonly roleModel: RoleModel; readonly handle: WorkerHandle }> = []
  readonly adapter: WorkerHandle['adapter']
  private readonly inner: InMemoryExecutorAdapter

  constructor(adapterKind: WorkerHandle['adapter'] = 'memory', capabilities?: Partial<HostWorkerAdapter['capabilities']>) {
    this.adapter = adapterKind
    this.inner = new InMemoryExecutorAdapter(capabilities ? { capabilities } : {})
  }

  get capabilities() { return this.inner.capabilities }
  get spawnCount() { return this.inner.spawnCount }
  get deliverCount() { return this.inner.deliverCount }
  set failNextStartWith429(v: boolean) { this.inner.failNextStartWith429 = v }

  async startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle> {
    const handle = await this.inner.startAssignment(ctx, roleModel)
    const typed: WorkerHandle = { ...handle, adapter: this.adapter }
    this.launches.push({ ctx, roleModel, handle: typed })
    return typed
  }

  deliverInput(handle: WorkerHandle, batch: Parameters<HostWorkerAdapter['deliverInput']>[1]) {
    return this.inner.deliverInput(handle, batch)
  }

  requestStop(handle: WorkerHandle, reason: string) {
    return this.inner.requestStop(handle, reason)
  }

  confirmQuiescence(handle: WorkerHandle) {
    return this.inner.confirmQuiescence(handle)
  }

  markExited(assignmentId: string): void {
    this.inner.markExited(assignmentId)
  }
}

class FakeForge implements Pick<ForgeChannel, 'deliver' | 'reconcileExistingDelivery'> {
  deliverCount = 0
  reconcileCount = 0
  mode: 'ok' | 'crash_after_before_mutation' = 'ok'
  reconcileMode: 'found' | 'not_executed' | 'uncertain' = 'found'
  lastResult: DeliverResult | null = null
  onBeforeReturn?: () => void

  async deliver(input: DeliverInput): Promise<DeliverResult> {
    this.deliverCount++
    await input.beforeMutation?.()
    const result: DeliverResult = {
      status: input.gitDeliveryMode === 'auto_merge_authorized' ? 'merged' : 'pr_created',
      platform: 'github',
      via: 'gh',
      pushed: true,
      prCreated: true,
      prNumber: 101,
      prUrl: 'https://example.invalid/repo/pull/101',
      merged: input.gitDeliveryMode === 'auto_merge_authorized',
      summary: `已创建模拟 PR #101 (${input.expectedCommit?.slice(0, 8) ?? 'head'})`,
      branchName: input.branchName ?? 'feat/mock',
    }
    this.lastResult = result
    if (this.mode === 'crash_after_before_mutation') {
      throw new Error('模拟远端已受理但本地写回执前进程中断')
    }
    this.onBeforeReturn?.()
    return result
  }

  async reconcileExistingDelivery(): Promise<{ readonly found: boolean; readonly result?: DeliverResult; readonly uncertain?: boolean; readonly reason?: string }> {
    this.reconcileCount++
    if (this.reconcileMode === 'found' && this.lastResult) {
      return { found: true, result: this.lastResult }
    }
    if (this.reconcileMode === 'not_executed') {
      return { found: false, uncertain: false, reason: '确认远端未执行推送或建 PR' }
    }
    return { found: false, uncertain: true, reason: '远端托管平台查询超时，无法确认是否已推送或建 PR' }
  }
}

function makeP1Settings(overrides?: {
  maxWorkers?: number
  verification?: HostRoutingSettings['verification']
  agyReviewerModel?: RoleModel | undefined
  codexReviewerModel?: RoleModel | undefined
  agyWorkerModel?: RoleModel
  codexWorkerModel?: RoleModel
  agyAccount?: string
  codexAccount?: string
}): HostRoutingSettings {
  const maxWorkers = overrides?.maxWorkers ?? 6
  const agyRoles = {
    router: { model: 'agy-router' },
    worker: overrides?.agyWorkerModel ?? { model: 'agy-worker-default', provider: 'google', reasoningEffort: 'medium' as const },
    ...(overrides?.agyReviewerModel !== undefined ? { reviewer: overrides.agyReviewerModel } : {}),
    watchdog: { model: 'agy-watchdog' },
  }
  const codexRoles = {
    router: { model: 'codex-router' },
    worker: overrides?.codexWorkerModel ?? { model: 'codex-worker-default', provider: 'openai', reasoningEffort: 'high' as const },
    ...(overrides?.codexReviewerModel !== undefined ? { reviewer: overrides.codexReviewerModel } : {}),
    watchdog: { model: 'codex-watchdog' },
  }
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    ...(overrides?.verification ? { verification: overrides.verification } : {}),
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers, roles: agyRoles },
      'agy-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'],
        maxWorkers,
        ...(overrides?.agyAccount ? { account: overrides.agyAccount } : {}),
        roles: agyRoles,
      },
      'codex-cli': {
        ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'],
        maxWorkers,
        ...(overrides?.codexAccount ? { account: overrides.codexAccount } : {}),
        roles: codexRoles,
      },
    },
  }
}

async function runHook(options: {
  readonly host: 'agy' | 'codex'
  readonly event: string
  readonly homeDir: string
  readonly payload: Record<string, unknown>
}): Promise<Record<string, unknown>> {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env }
  delete cleanEnv.ANTIGRAVITY_LS_ADDRESS
  delete cleanEnv.SA_WORKER_HOST
  delete cleanEnv.SA_ASSIGNMENT_ID
  delete cleanEnv.SA_TICKET_ID
  delete cleanEnv.CODEX_SANDBOX
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      TRUSTED_NODE,
      [HOOK_SCRIPT, '--host', options.host, '--event', options.event, '--home', options.homeDir],
      { env: cleanEnv, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', rejectRun)
    child.on('close', code => {
      if (code !== 0) {
        rejectRun(new Error(`Hook 退出码非 0 (${String(code)}): ${stderr}`))
        return
      }
      const out = stdout.trim()
      resolveRun(out ? JSON.parse(out) as Record<string, unknown> : {})
    })
    child.stdin.end(JSON.stringify(options.payload))
  })
}

async function initMcpSession(
  port: number,
  authToken: string,
  headers: Record<string, string>,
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

async function callRouterMcp(
  port: number,
  authToken: string,
  sessionId: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 100000), method, params }),
  })
  assert.equal(res.status, 200)
  return await res.json() as { result?: Record<string, unknown>; error?: { code: number; message: string } }
}

async function callWorkerMcp(
  port: number,
  workerToken: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${workerToken}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 100000),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  })
  assert.equal(res.status, 200)
  return await res.json() as { result?: Record<string, unknown>; error?: { code: number; message: string } }
}

function readWorkerToken(server: CoordinatorServer, ticketId: string, assignmentId: string, generation: number): string {
  const tokenPath = join(server.paths.workerTokenDir, `${ticketId}-${assignmentId}-g${generation}.token`)
  return readFileSync(tokenPath, 'utf8').trim()
}

function buildValidReviewVerdict(
  batch: ReviewBatchDoc,
  snapshot: ReviewInputSnapshot,
  overrides: {
    verdict?: 'approved' | 'changes_requested' | 'rejected' | 'inconclusive'
    blocking?: readonly AutoReviewFindingItem[]
    nonBlocking?: readonly AutoReviewFindingItem[]
    summary?: string
    tests?: readonly unknown[]
    evidence?: readonly unknown[]
    targetArtifactDigest?: string
  } = {},
) {
  const verdict = overrides.verdict ?? 'approved'
  const blocking = overrides.blocking ?? []
  const nonBlocking = overrides.nonBlocking ?? []
  const tests = overrides.tests ?? (snapshot.testsConfigured
    ? snapshot.tests.map(t => ({
        command: [...t.command],
        cwd: t.cwd,
        exitCode: t.exitCode,
        stdout: t.stdout,
        stderr: t.stderr,
        truncated: t.truncated,
      }))
    : [])
  const evidence = overrides.evidence ?? [
    { anchor: snapshot.files[0] ?? 'src/app.ts', claim: '已核对提交差异', sourceRef: 'git:diff' },
    { anchor: snapshot.files[0] ?? 'src/app.ts', claim: '已核对受管工作树状态', sourceRef: 'workspace:inspection' },
  ]
  return {
    batchId: batch.id,
    verdict,
    targetTicketId: batch.targetTicketId,
    targetRequirementsVersion: batch.requirementsVersion,
    targetArtifactDigest: overrides.targetArtifactDigest ?? batch.targetArtifactDigest,
    tests,
    evidence,
    blocking,
    nonBlocking,
    summary: overrides.summary ?? (verdict === 'approved' ? '独立复核通过' : '发现阻塞问题'),
  }
}

test('P1-1 入口校验、Router 默认派单引导、配置持久化与旧单审兼容', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    ensurePaths(paths)
    const repo = initGitRepo(join(dir, 'repo'))
    const nonGitDir = join(dir, 'plain-dir')
    mkdirSync(nonGitDir, { recursive: true })

    const agyAdapter = new RecordingAdapter('agy-cli')
    const codexAdapter = new RecordingAdapter('codex-app-server')
    const server = new CoordinatorServer({
      paths,
      settings: makeP1Settings(),
      adapters: { 'agy-cli': agyAdapter, 'codex-app-server': codexAdapter },
      port: 0,
      watchdogIntervalMs: null,
    })
    const port = await server.start()

    try {
      saveAutoRoutePolicyFile(paths.autoRoutePolicyPath, {
        version: 2,
        defaultMode: 'passthrough',
        surfaces: { 'agy-app': 'inherit', 'agy-cli': 'auto-route', 'codex-cli': 'auto-route' },
        updatedAt: new Date().toISOString(),
      })
      server.domain.setAutoRoutePolicy({ defaultMode: 'passthrough', resetSurfaces: true })
      server.domain.setAutoRoutePolicy({ surface: 'agy-cli', mode: 'auto-route' })
      server.domain.setAutoRoutePolicy({ surface: 'codex-cli', mode: 'auto-route' })

      const agyAutoHook = await runHook({
        host: 'agy',
        event: 'PreInvocation',
        homeDir,
        payload: { conversationId: 'agy-win-1', invocationNum: 0, workspacePaths: [repo], lastUserInput: '请修复登录逻辑' },
      })
      const agyCtx = String((agyAutoHook.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>)[0]?.systemMessage?.systemMessage ?? '')
      assert.match(agyCtx, /autoReview: true/)
      assert.match(agyCtx, /mode="write"/)
      assert.match(agyCtx, /免审/)
      assert.match(agyCtx, /reviewRequired: true/)

      const codexAutoHook = await runHook({
        host: 'codex',
        event: 'UserPromptSubmit',
        homeDir,
        payload: { session_id: 'codex-win-1', cwd: repo, prompt: '请修复登录逻辑' },
      })
      const codexCtx = String((codexAutoHook.hookSpecificOutput as { additionalContext?: string })?.additionalContext ?? '')
      assert.match(codexCtx, /autoReview: true/)
      assert.match(codexCtx, /mode="write"/)

      server.domain.setAutoRoutePolicy({ defaultMode: 'passthrough', resetSurfaces: true })
      saveAutoRoutePolicyFile(paths.autoRoutePolicyPath, server.domain.getAutoRoutePolicy())
      const passthroughHook = await runHook({
        host: 'codex',
        event: 'UserPromptSubmit',
        homeDir,
        payload: { session_id: 'codex-win-pass', cwd: repo, prompt: '请修复登录逻辑' },
      })
      assert.equal(passthroughHook.hookSpecificOutput, undefined, '直通模式不得注入自动派单指令')

      const mcpSid = await initMcpSession(port, server.authToken, {
        'x-super-agent-surface': 'codex-cli',
        'x-super-agent-session-id': 'win-mcp-1',
        'x-super-agent-workspace': repo,
      })
      const toolsResp = await callRouterMcp(port, server.authToken, mcpSid, 'tools/list')
      const tools = (toolsResp.result?.tools ?? []) as Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
      const submitTool = tools.find(t => t.name === 'sa_submit')
      const spawnTool = tools.find(t => t.name === 'sa_spawn_subtask')
      assert.ok(submitTool && spawnTool)
      assert.match(submitTool.description, /autoReview: true/)
      const taskProps = ((submitTool.inputSchema.properties as Record<string, unknown>).tasks as { items: { properties: Record<string, unknown> } }).items.properties
      assert.ok('autoReview' in taskProps && 'reviewerCount' in taskProps && 'maxReworkRounds' in taskProps)
      const spawnProps = spawnTool.inputSchema.properties as Record<string, unknown>
      assert.ok('autoReview' in spawnProps && 'reviewerCount' in spawnProps && 'maxReworkRounds' in spawnProps)

      const countBeforeInvalid = server.domain.store.listTicketIndices().length
      for (const badTask of [
        { title: '类型强转', instructions: 'x', mode: 'write', role: 'worker', autoReview: 'true' },
        { title: '单独传数量', instructions: 'x', mode: 'write', role: 'worker', reviewerCount: 2 },
        { title: '单独传额度', instructions: 'x', mode: 'write', role: 'worker', maxReworkRounds: 2 },
        { title: '人数越界小', instructions: 'x', mode: 'write', role: 'worker', autoReview: true, reviewerCount: 1 },
        { title: '人数越界大', instructions: 'x', mode: 'write', role: 'worker', autoReview: true, reviewerCount: 5 },
        { title: '人数小数', instructions: 'x', mode: 'write', role: 'worker', autoReview: true, reviewerCount: 2.5 },
        { title: '额度越界0', instructions: 'x', mode: 'write', role: 'worker', autoReview: true, maxReworkRounds: 0 },
        { title: '额度越界4', instructions: 'x', mode: 'write', role: 'worker', autoReview: true, maxReworkRounds: 4 },
        { title: '显式关闭复核冲突', instructions: 'x', mode: 'write', role: 'worker', autoReview: true, reviewRequired: false },
        { title: '显式关闭隔离冲突', instructions: 'x', mode: 'write', role: 'worker', autoReview: true, isolateWorktree: false },
        { title: '只读启用冲突', instructions: 'x', mode: 'live_read', role: 'worker', autoReview: true },
        { title: 'Reviewer 启用冲突', instructions: 'x', mode: 'live_read', role: 'reviewer', autoReview: true },
        { title: '伪造轮次', instructions: 'x', mode: 'write', role: 'worker', autoReview: true, reviewRound: 2 },
        { title: '伪造已用额度', instructions: 'x', mode: 'write', role: 'worker', autoReview: true, reworksUsed: 1 },
        { title: '伪造批次', instructions: 'x', mode: 'write', role: 'worker', autoReview: true, reviewBatchId: 'review-batch:T-01:g1:r1' },
      ]) {
        const res = await callRouterMcp(port, server.authToken, mcpSid, 'tools/call', {
          name: 'sa_submit',
          arguments: {
            opId: `bad-${badTask.title}`,
            workspace: repo,
            message: '非法批',
            tasks: [
              { title: '同批合法单', instructions: '应随非法单整批回滚', mode: 'write', role: 'worker', autoReview: true },
              badTask,
            ],
          },
        })
        assert.ok(res.error, `非法配置 ${badTask.title} 必须被拒绝`)
      }
      assert.equal(server.domain.store.listTicketIndices().length, countBeforeInvalid, '整批校验失败不得落任何单')

      const nonGitRes = await callRouterMcp(port, server.authToken, mcpSid, 'tools/call', {
        name: 'sa_submit',
        arguments: {
          opId: 'bad-non-git',
          workspace: nonGitDir,
          message: '非 Git 目录禁用自动复核',
          tasks: [{ title: '非Git写单', instructions: '改文件', mode: 'write', role: 'worker', autoReview: true }],
        },
      })
      assert.ok(nonGitRes.error, '非 Git 目录必须拒绝 autoReview=true')

      const mcpOk = await callRouterMcp(port, server.authToken, mcpSid, 'tools/call', {
        name: 'sa_submit',
        arguments: {
          opId: 'ok-mcp-auto',
          workspace: repo,
          message: 'MCP 默认自动复核',
          tasks: [{ title: '默认双审单', instructions: '实现功能', mode: 'write', role: 'worker', autoReview: true }],
        },
      })
      assert.equal(mcpOk.error, undefined)
      const tMcp = ((mcpOk.result?.structuredContent as { tickets: Array<Record<string, unknown>> }).tickets[0])!
      assert.equal(tMcp.autoReview, true)
      assert.equal(tMcp.reviewerCount, 2)
      assert.equal(tMcp.maxReworkRounds, 3)
      assert.equal(tMcp.reviewRequired, true)
      assert.equal(tMcp.isolateWorktree, true)

      const mcpReplay = await callRouterMcp(port, server.authToken, mcpSid, 'tools/call', {
        name: 'sa_submit',
        arguments: {
          opId: 'ok-mcp-auto',
          workspace: repo,
          message: 'MCP 默认自动复核',
          tasks: [{ title: '默认双审单', instructions: '实现功能', mode: 'write', role: 'worker', autoReview: true }],
        },
      })
      assert.equal(((mcpReplay.result?.structuredContent as { tickets: Array<{ id: string }> }).tickets[0])!.id, tMcp.id, '相同 opId 防重放')

      const cliSubmitOut = await execFile(TRUSTED_NODE, [
        CLI_SCRIPT, 'submit', '--home', homeDir, '--workspace', repo,
        '--title', 'CLI 4审1返修', '--message', 'CLI 边界值提交', '--mode', 'write', '--role', 'worker',
        '--auto-review', '--reviewer-count', '4', '--max-rework-rounds', '1',
      ], { encoding: 'utf8' })
      const cliSubmitParsed = JSON.parse(cliSubmitOut.stdout) as {
        tickets?: Array<Record<string, unknown>>
        structuredContent?: { tickets?: Array<Record<string, unknown>> }
      }
      const cliTicket = (cliSubmitParsed.structuredContent?.tickets ?? cliSubmitParsed.tickets ?? [])[0]!
      assert.equal(cliTicket.autoReview, true)
      assert.equal(cliTicket.reviewerCount, 4)
      assert.equal(cliTicket.maxReworkRounds, 1)

      const mcpSub = await callRouterMcp(port, server.authToken, mcpSid, 'tools/call', {
        name: 'sa_spawn_subtask',
        arguments: {
          opId: 'sub-auto-ok',
          parentTicketId: String(tMcp.id),
          title: '子工单启用自动复核',
          instructions: '子模块开发',
          mode: 'write',
          role: 'worker',
          autoReview: true,
          reviewerCount: 3,
          maxReworkRounds: 2,
        },
      })
      assert.equal(mcpSub.error, undefined)
      const subView = mcpSub.result?.structuredContent as Record<string, unknown>
      assert.equal(subView.autoReview, true)
      assert.equal(subView.reviewerCount, 3)
      assert.equal(subView.maxReworkRounds, 2)

      const [tOptOut, tLegacySingle, tExtRev] = server.domain.submit({
        opId: 'compat-tickets',
        workspace: repo,
        message: '免审与旧单审兼容',
        channel: { surface: 'codex-cli', clientSessionId: 'win-mcp-1' },
        tasks: [
          { title: '免审开发单', instructions: '直接开发', mode: 'write', role: 'worker', autoReview: false },
          { title: '旧单审开发单', instructions: '沿用单审', mode: 'write', role: 'worker', reviewRequired: true },
          { title: '外部指派复核', instructions: '尝试指向自动复核单', mode: 'live_read', role: 'reviewer', reviewTargetTicketId: String(tMcp.id) },
        ],
      })
      assert.equal(tOptOut!.autoReview, undefined)
      assert.equal(tLegacySingle!.reviewRequired, true)
      assert.equal(tLegacySingle!.autoReview, undefined)
      assert.equal(tExtRev!.role, 'reviewer')
      assert.equal(server.domain.store.listDocs('review_batch').length, 0, '未启用或未报验时自动建单数为 0')

      await server.stop()
      const reopened = new Domain({ dbPath: paths.dbPath, settings: makeP1Settings() })
      try {
        const persistedMcp = reopened.get(String(tMcp.id))!
        assert.equal(persistedMcp.autoReview, true)
        assert.equal(persistedMcp.reviewerCount, 2)
        assert.equal(persistedMcp.maxReworkRounds, 3)
        const persistedCli = reopened.get(String(cliTicket.id))!
        assert.equal(persistedCli.reviewerCount, 4)
        assert.equal(persistedCli.maxReworkRounds, 1)
        const persistedSub = reopened.get(String(subView.id))!
        assert.equal(persistedSub.reviewerCount, 3)
        assert.equal(persistedSub.maxReworkRounds, 2)
        const persistedLegacy = reopened.get(tLegacySingle!.id)!
        assert.equal(persistedLegacy.reviewRequired, true)
        assert.equal(persistedLegacy.autoReview, undefined)
      } finally {
        reopened.close()
      }
    } finally {
      await server.stop().catch(() => {})
    }
  })
})

test('P1-2 预审门禁、跨池模型隔离、盲审只读工作树校验与多父并发复核排队', async () => {
  await withTempDir(async dir => {
    const repo = initGitRepo(join(dir, 'repo-main'), {
      'src/app.ts': 'export const a = 1\n',
      'packages/sub/mod.ts': 'export const sub = 1\n',
    })
    const otherRepo = initGitRepo(join(dir, 'repo-other'))

    const home1 = join(dir, 'home-gate-and-models')
    const paths1 = resolvePaths({ homeDir: home1 })
    const agy1 = new RecordingAdapter('agy-cli')
    const codex1 = new RecordingAdapter('codex-app-server')
    const forge1 = new FakeForge()
    const server1 = new CoordinatorServer({
      paths: paths1,
      settings: makeP1Settings({
        maxWorkers: 1,
        verification: { [otherRepo]: [['node', '-e', 'process.exit(1)']] },
        agyReviewerModel: { model: 'agy-reviewer-spec', provider: 'google', reasoningEffort: 'xhigh' },
        codexReviewerModel: undefined,
        codexWorkerModel: { model: 'codex-worker-fallback', provider: 'openai', reasoningEffort: 'high' },
        agyAccount: 'acct-agy-pool',
        codexAccount: 'acct-codex-pool',
      }),
      adapters: { 'agy-cli': agy1, 'codex-app-server': codex1 },
      forge: forge1,
      port: 0,
      watchdogIntervalMs: null,
    })
    const port1 = await server1.start()
    try {
      const [dev] = server1.domain.submit({
        opId: 'dev-no-tests-parent-locked',
        workspace: repo,
        message: '实现业务功能并启用自动双审',
        channel: { surface: 'agy-cli', clientSessionId: 'win-p1-2' },
        tasks: [{
          title: '核心开发单',
          instructions: '修改 src/app.ts 实现新逻辑',
          mode: 'write',
          role: 'worker',
          gitDeliveryMode: 'push_pr',
          autoReview: true,
          model: 'parent-locked-model',
          provider: 'parent-provider',
          reasoningEffort: 'low',
          modelLocked: true,
          account: 'parent-special-acct',
        }],
      })
      await server1.runDispatchTick()
      const devRun = server1.domain.get(dev!.id)!
      assert.equal(devRun.status, 'running')
      const devLaunch = agy1.launches.find(l => l.ctx.ticketId === dev!.id)!
      assert.match(devLaunch.ctx.instructions, /自动复核提交规范/)
      const tree = server1.domain.store.getDoc<AllocatedWorktree>('worktree', dev!.id)!
      assert.ok(tree && tree.baseCommit)

      git(['config', 'status.showUntrackedFiles', 'no'], tree.worktreePath)
      writeFileSync(join(tree.worktreePath, 'hidden-untracked.tmp'), 'dirty', 'utf8')
      agy1.markExited(devRun.assignmentId!)
      const dirtyRes = await server1.domain.verifyAndComplete(dev!.id, {
        assignmentId: devRun.assignmentId!,
        generation: devRun.generation,
        requirementsVersion: 1,
        summary: '未提交且有被隐藏的未跟踪文件',
        accepted: true,
      }, { 'agy-cli': agy1, 'codex-app-server': codex1 })
      assert.equal(dirtyRes.status, 'queued', '脏树按本地门禁失败重试，不得进入复核')
      assert.equal(server1.domain.store.listDocs('review_batch').length, 0)
      assert.equal(forge1.deliverCount, 0, '预审严禁执行远端操作')
      assert.equal(server1.domain.get(dev!.id)?.reworksUsed, 0, '门禁失败不扣复核返修额度')

      rmSync(join(tree.worktreePath, 'hidden-untracked.tmp'), { force: true })
      await server1.runDispatchTick()
      const devGen2 = server1.domain.get(dev!.id)!
      agy1.markExited(devGen2.assignmentId!)
      const noCommitRes = await server1.domain.verifyAndComplete(dev!.id, {
        assignmentId: devGen2.assignmentId!,
        generation: devGen2.generation,
        requirementsVersion: 1,
        summary: '无新提交直接报验',
        accepted: true,
      }, { 'agy-cli': agy1, 'codex-app-server': codex1 })
      assert.equal(noCommitRes.status, 'failed', '无新提交必须被本地预审拦截（超出默认门禁重试次数进入 failed）')
      assert.equal(server1.domain.store.listDocs('review_batch').length, 0)

      server1.domain.control({ opId: 'resume-after-nocommit', id: dev!.id, action: 'resume' })
      git(['commit', '--allow-empty', '-m', 'chore: empty'], tree.worktreePath)
      await server1.runDispatchTick()
      const devGen3 = server1.domain.get(dev!.id)!
      agy1.markExited(devGen3.assignmentId!)
      const emptyDiffRes = await server1.domain.verifyAndComplete(dev!.id, {
        assignmentId: devGen3.assignmentId!,
        generation: devGen3.generation,
        requirementsVersion: 1,
        summary: '空提交无实际差异',
        accepted: true,
      }, { 'agy-cli': agy1, 'codex-app-server': codex1 })
      assert.equal(emptyDiffRes.status, 'failed', '空差异提交不得进入复核')
      assert.equal(server1.domain.store.listDocs('review_batch').length, 0)
      assert.equal(forge1.deliverCount, 0)

      server1.domain.control({ opId: 'resume-after-empty', id: dev!.id, action: 'resume' })
      await server1.runDispatchTick()
      const devGen4 = server1.domain.get(dev!.id)!
      const verifiedCommit = commitFile(tree.worktreePath, 'src/app.ts', 'export const a = 42\n', 'feat: update a to 42')
      agy1.markExited(devGen4.assignmentId!)
      const parked = await server1.domain.verifyAndComplete(dev!.id, {
        assignmentId: devGen4.assignmentId!,
        generation: devGen4.generation,
        requirementsVersion: 1,
        summary: 'SECRET-DEV-SUMMARY-MUST-NOT-LEAK-TO-REVIEWER',
        accepted: true,
      }, { 'agy-cli': agy1, 'codex-app-server': codex1 })
      assert.equal(parked.status, 'verifying')
      assert.equal(parked.deliveryStage, 'pending_review')
      assert.equal(parked.holdsSlot, false, '进入 pending_review 必须释放开发执行槽以防 maxWorkers=1 死锁')
      assert.equal(forge1.deliverCount, 0)

      const batchKey = buildAutoReviewBatchKey(dev!.id, devGen4.generation, 1)
      const batchId = reviewBatchDocId(batchKey)
      const batch = server1.domain.store.getDoc<ReviewBatchDoc>('review_batch', batchId)!
      assert.ok(batch)
      assert.deepEqual(batch.poolAllocations, ['agy-cli', 'codex-cli'], '两池均可用时应按 [父池, 另一池] 轮流分配')
      assert.equal(batch.requiredReviewerTicketIds.length, 2)
      assert.equal(batch.verifiedCommit, verifiedCommit)

      const snapshot = server1.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', batch.snapshotId)!
      assert.equal(snapshot.testsConfigured, false, '仅其他仓库配置命令时当前项目仍为 testsConfigured=false')
      assert.deepEqual(snapshot.tests, [])

      await Promise.all([server1.runDispatchTick(), server1.runDispatchTick()])
      const r0 = server1.domain.get(batch.requiredReviewerTicketIds[0]!)!
      const r1 = server1.domain.get(batch.requiredReviewerTicketIds[1]!)!
      assert.equal(r0.status, 'running', 'maxWorkers=1 单槽位可顺利推进')
      assert.equal(r1.status, 'running')
      assert.equal(r0.poolKey, 'agy-cli')
      assert.equal(r1.poolKey, 'codex-cli')

      const r0Launch = agy1.launches.find(l => l.ctx.ticketId === r0.id)!
      const r1Launch = codex1.launches.find(l => l.ctx.ticketId === r1.id)!
      assert.equal(r0Launch.roleModel.model, 'agy-reviewer-spec', '同池 Reviewer 必须使用目标池 roles.reviewer，不得继承父单锁定模型')
      assert.equal(r0Launch.roleModel.reasoningEffort, 'xhigh')
      assert.equal(r0.account, 'acct-agy-pool', '同池 Reviewer 必须使用目标池账号，不得继承父单账号')
      assert.equal(r1Launch.roleModel.model, 'codex-worker-fallback', '跨池 roles.reviewer 缺省时必须回退目标池 roles.worker')
      assert.equal(r1.account, 'acct-codex-pool')
      assert.equal(r0Launch.ctx.workspaceDir, tree.worktreePath)
      assert.equal(r0Launch.ctx.accessMode, 'live_read')
      assert.equal(r0Launch.ctx.instructions.includes('SECRET-DEV-SUMMARY-MUST-NOT-LEAK-TO-REVIEWER'), false, '盲审载荷严禁泄露开发摘要')
      assert.equal(r1Launch.ctx.instructions.includes('SECRET-DEV-SUMMARY-MUST-NOT-LEAK-TO-REVIEWER'), false)

      const r0Token = readWorkerToken(server1, r0.id, r0.assignmentId!, r0.generation)
      const listToolsRes = await fetch(`http://127.0.0.1:${port1}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r0Token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1001, method: 'tools/list' }),
      })
      const listToolsJson = await listToolsRes.json() as { result?: { tools?: { name: string }[] } }
      assert.ok(listToolsJson.result?.tools?.some(t => t.name === 'sa_worker_read_snapshot'))
      const okSnapRes = await callWorkerMcp(port1, r0Token, 'sa_worker_read_snapshot', {
        ref: batch.snapshotId,
        offset: 0,
        limit: 1,
      })
      assert.equal(okSnapRes.error, undefined)
      for (const forbiddenRef of [`ticket:${dev!.id}`, `review-batch:${batchKey}`, `report:fake`]) {
        const deniedRes = await callWorkerMcp(port1, r0Token, 'sa_worker_read_snapshot', { ref: forbiddenRef })
        assert.ok(deniedRes.error, `盲审 Worker MCP 读取接口必须拒绝 ${forbiddenRef}`)
      }
      assert.equal(
        isReadOnlyPermissionAllowed({ toolCall: { kind: 'other', name: 'sa_worker_read_snapshot', title: 'super-agent-worker/sa_worker_read_snapshot' } }),
        true,
      )
      assert.equal(
        isReadOnlyPermissionAllowed({ toolCall: { kind: 'edit', name: 'write_file', title: 'write_file' } }),
        false,
      )

      assert.throws(() => server1.domain.spawnChildTicket({
        opId: 'normal-child-escape-verifying',
        parentTicketId: dev!.id,
        title: '普通子单越界',
        instructions: '试图读取父目录外工作树',
        mode: 'live_read',
        role: 'reviewer',
        workspace: tree.worktreePath,
      }), /不允许派生子工单/)

      agy1.markExited(r0.assignmentId!)
      codex1.markExited(r1.assignmentId!)
      const r0Rep = await callWorkerMcp(port1, r0Token, 'sa_worker_report', {
        summary: '只读核验通过',
        accepted: true,
        requirementsVersion: 1,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot),
      })
      assert.equal(r0Rep.error, undefined)
      assert.equal(server1.domain.get(dev!.id)?.status, 'verifying', '首票不得提前交付')
      assert.equal(forge1.deliverCount, 0)

      const r1Token = readWorkerToken(server1, r1.id, r1.assignmentId!, r1.generation)
      const r1Rep = await callWorkerMcp(port1, r1Token, 'sa_worker_report', {
        summary: '跨池核验通过',
        accepted: true,
        requirementsVersion: 1,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot),
      })
      assert.equal(r1Rep.error, undefined)
      await server1.runDispatchTick()
      const finalDev = server1.domain.get(dev!.id)!
      assert.equal(finalDev.status, 'completed')
      assert.equal(forge1.deliverCount, 1, '双审全过后仅执行一次远端交付')
      const outboxText = server1.domain.store.listOutbox('pending').map(o => o.text).join('\n')
      assert.match(outboxText, /未配置验收命令，未运行项目测试/)
    } finally {
      await server1.stop()
    }

    const home2 = join(dir, 'home-single-pool-and-subdir-cmd')
    const paths2 = resolvePaths({ homeDir: home2 })
    const agyOnly = new RecordingAdapter('agy-cli')
    const repoSub = initGitRepo(join(dir, 'repo-sub-cmd'), {
      'src/app.ts': 'export const a = 1\n',
      'packages/sub/mod.ts': 'export const sub = 1\n',
    })
    const subDir = join(repoSub, 'packages', 'sub')
    const server2 = new CoordinatorServer({
      paths: paths2,
      settings: makeP1Settings({
        maxWorkers: 4,
        verification: {
          [repoSub]: [['node', '-e', 'console.log("root-ok")']],
          [subDir]: [['node', '-e', 'console.log("sub-ok")']],
        },
        agyReviewerModel: { model: 'agy-single-pool-rev', provider: 'google', reasoningEffort: 'high' },
      }),
      adapters: { 'agy-cli': agyOnly },
      port: 0,
      watchdogIntervalMs: null,
    })
    await server2.start()
    try {
      const [subDev] = server2.domain.submit({
        opId: 'sub-dir-multi-cmd',
        workspace: subDir,
        message: '子目录命中多条验收命令且仅单池可用',
        channel: { surface: 'agy-cli', clientSessionId: 'win-sub' },
        tasks: [{ title: '子目录开发', instructions: '改 mod.ts', mode: 'write', role: 'worker', autoReview: true }],
      })
      await server2.runDispatchTick()
      const subRun = server2.domain.get(subDev!.id)!
      const subTree = server2.domain.store.getDoc<AllocatedWorktree>('worktree', subDev!.id)!
      commitFile(subTree.worktreePath, 'packages/sub/mod.ts', 'export const sub = 99\n', 'feat: update sub')
      agyOnly.markExited(subRun.assignmentId!)
      await server2.domain.verifyAndComplete(subDev!.id, {
        assignmentId: subRun.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '子目录改动完成',
        accepted: true,
      }, { 'agy-cli': agyOnly })
      const bKey = buildAutoReviewBatchKey(subDev!.id, 1, 1)
      const b = server2.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(bKey))!
      assert.deepEqual(b.poolAllocations, ['agy-cli', 'agy-cli'], '仅一池可用时应在该池建足独立实例')
      const snap = server2.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', b.snapshotId)!
      assert.equal(snap.testsConfigured, true)
      assert.equal(snap.tests.length, 2, '子目录应命中仓库根+子目录两条验收命令')

      const swapBackup = `${subTree.worktreePath}-swapped`
      renameSync(subTree.worktreePath, swapBackup)
      symlinkSync(swapBackup, subTree.worktreePath)
      await server2.runDispatchTick()
      const bAfterSwap = server2.domain.store.getDoc<ReviewBatchDoc>('review_batch', b.id)!
      assert.equal(bAfterSwap.status, 'settled', '符号链接替换工作树必须在启动前被拦截并停驻')
      const attMeta = server2.domain.store.getDoc<AutoReviewAttentionMetaDoc>('auto_review_attention_meta', autoReviewAttentionId(bKey))
      assert.equal(attMeta?.reasonCode, 'worktree_invalid')
      rmSync(subTree.worktreePath, { force: true })
      renameSync(swapBackup, subTree.worktreePath)
    } finally {
      await server2.stop()
    }

    const home3 = join(dir, 'home-multi-parent-queue')
    const paths3 = resolvePaths({ homeDir: home3 })
    const clock3 = makeClock()
    const agy3 = new RecordingAdapter('agy-cli')
    const codex3 = new RecordingAdapter('codex-app-server')
    const server3 = new CoordinatorServer({
      paths: paths3,
      settings: makeP1Settings({ maxWorkers: 6 }),
      adapters: { 'agy-cli': agy3, 'codex-app-server': codex3 },
      clock: clock3.now,
      clockMs: clock3.nowMs,
      port: 0,
      watchdogIntervalMs: null,
    })
    await server3.start()
    try {
      const repoA = initGitRepo(join(dir, 'repo-multi-a'))
      const repoB = initGitRepo(join(dir, 'repo-multi-b'))
      const [tA] = server3.domain.submit({
        opId: 'multi-a',
        workspace: repoA,
        message: '父单 A',
        channel: { surface: 'agy-cli', clientSessionId: 'win-m' },
        tasks: [{ title: '父单 A', instructions: '开发 A', mode: 'write', role: 'worker', autoReview: true }],
      })
      const [tB] = server3.domain.submit({
        opId: 'multi-b',
        workspace: repoB,
        message: '父单 B',
        channel: { surface: 'codex-cli', clientSessionId: 'win-m2' },
        tasks: [{ title: '父单 B', instructions: '开发 B', mode: 'write', role: 'worker', autoReview: true }],
      })
      await server3.runDispatchTick()
      const aRun = server3.domain.get(tA!.id)!
      const bRun = server3.domain.get(tB!.id)!
      const treeA = server3.domain.store.getDoc<AllocatedWorktree>('worktree', tA!.id)!
      const treeB = server3.domain.store.getDoc<AllocatedWorktree>('worktree', tB!.id)!
      commitFile(treeA.worktreePath, 'src/app.ts', 'export const value = 10\n', 'feat: A')
      commitFile(treeB.worktreePath, 'src/app.ts', 'export const value = 20\n', 'feat: B')

      const [tW] = server3.domain.submit({
        opId: 'multi-w-exclusive',
        workspace: paths3.worktreeDir,
        message: '公共父目录排他工单 W 早于两批 Reviewer 排队',
        channel: { surface: 'agy-cli', clientSessionId: 'win-w' },
        tasks: [{ title: '公共父目录排他检查 W', instructions: '独占检查', mode: 'exclusive_exec', role: 'worker' }],
      })
      assert.equal(server3.domain.get(tW!.id)?.status, 'queued')

      agy3.markExited(aRun.assignmentId!)
      codex3.markExited(bRun.assignmentId!)
      await server3.domain.verifyAndComplete(tA!.id, {
        assignmentId: aRun.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: 'A 完成',
        accepted: true,
      }, { 'agy-cli': agy3, 'codex-app-server': codex3 })
      await server3.domain.verifyAndComplete(tB!.id, {
        assignmentId: bRun.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: 'B 完成',
        accepted: true,
      }, { 'agy-cli': agy3, 'codex-app-server': codex3 })

      const batchA = server3.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(buildAutoReviewBatchKey(tA!.id, 1, 1)))!
      const batchB = server3.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(buildAutoReviewBatchKey(tB!.id, 1, 1)))!
      const snapA = server3.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', batchA.snapshotId)!
      const snapB = server3.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', batchB.snapshotId)!

      await server3.runDispatchTick()
      for (const rid of [...batchA.requiredReviewerTicketIds, ...batchB.requiredReviewerTicketIds]) {
        assert.equal(server3.domain.get(rid)?.status, 'running', `公共父目录早排队 W 不得阻塞多父复核席位 ${rid}`)
      }
      assert.equal(agy3.launches.filter(l => l.ctx.ticketId === tW!.id).length, 0, 'A/B 任一保护有效时 W 启动次数必须为 0')

      for (const rid of batchA.requiredReviewerTicketIds) {
        const rv = server3.domain.get(rid)!
        const ad = rv.poolKey === 'agy-cli' ? agy3 : codex3
        ad.markExited(rv.assignmentId!)
        await server3.domain.verifyAndComplete(rid, {
          assignmentId: rv.assignmentId!,
          generation: rv.generation,
          requirementsVersion: 1,
          summary: 'A 审通过',
          accepted: true,
          reviewVerdict: buildValidReviewVerdict(batchA, snapA),
        }, { 'agy-cli': agy3, 'codex-app-server': codex3 })
      }
      await server3.runDispatchTick()
      assert.equal(server3.domain.get(tA!.id)?.status, 'completed')
      assert.equal(agy3.launches.filter(l => l.ctx.ticketId === tW!.id).length, 0, 'B 保护仍有效时 W 启动次数仍必须为 0')

      for (const rid of batchB.requiredReviewerTicketIds) {
        const rv = server3.domain.get(rid)!
        const ad = rv.poolKey === 'agy-cli' ? agy3 : codex3
        ad.markExited(rv.assignmentId!)
        await server3.domain.verifyAndComplete(rid, {
          assignmentId: rv.assignmentId!,
          generation: rv.generation,
          requirementsVersion: 1,
          summary: 'B 审通过',
          accepted: true,
          reviewVerdict: buildValidReviewVerdict(batchB, snapB),
        }, { 'agy-cli': agy3, 'codex-app-server': codex3 })
      }
      await server3.runDispatchTick()
      assert.equal(server3.domain.get(tB!.id)?.status, 'completed')
      assert.equal(agy3.launches.filter(l => l.ctx.ticketId === tW!.id).length, 1, '全部保护解除后 W 必须且仅启动一次')
    } finally {
      await server3.stop()
    }
  })
})

test('P1-3 收票顺序、合并返修、must_preserve 与跨轮拉锯冲突、异常、拒绝及等时到期竞争', async () => {
  await withTempDir(async dir => {
    const runScenario = async (name: string, fn: (ctx: {
      server: CoordinatorServer
      port: number
      agy: RecordingAdapter
      codex: RecordingAdapter
      clock: ReturnType<typeof makeClock>
      devId: string
      tree: AllocatedWorktree
      batch: ReviewBatchDoc
      snapshot: ReviewInputSnapshot
    }) => Promise<void>) => {
      const repo = initGitRepo(join(dir, `repo-adjudicate-${name}`), {
        'src/app.ts': 'export const a = 1\nexport const b = 2\nexport const c = 3\n',
      })
      const home = join(dir, `home-${name}`)
      const paths = resolvePaths({ homeDir: home })
      const clock = makeClock()
      const agy = new RecordingAdapter('agy-cli')
      const codex = new RecordingAdapter('codex-app-server')
      const server = new CoordinatorServer({
        paths,
        settings: makeP1Settings({ maxWorkers: 4 }),
        adapters: { 'agy-cli': agy, 'codex-app-server': codex },
        clock: clock.now,
        clockMs: clock.nowMs,
        port: 0,
        watchdogIntervalMs: null,
      })
      const port = await server.start()
      try {
        const [dev] = server.domain.submit({
          opId: `op-${name}`,
          workspace: repo,
          message: `场景 ${name}`,
          channel: { surface: 'agy-cli', clientSessionId: `win-${name}` },
          tasks: [{ title: `开发 ${name}`, instructions: '修改 src/app.ts 并补测试', mode: 'write', role: 'worker', autoReview: true }],
        })
        await server.runDispatchTick()
        const run = server.domain.get(dev!.id)!
        const tree = server.domain.store.getDoc<AllocatedWorktree>('worktree', dev!.id)!
        commitFile(tree.worktreePath, 'src/app.ts', 'export const a = 10\nexport const b = 20\nexport const c = 3\n', `feat: ${name}`)
        agy.markExited(run.assignmentId!)
        await server.domain.verifyAndComplete(dev!.id, {
          assignmentId: run.assignmentId!,
          generation: 1,
          requirementsVersion: 1,
          summary: `${name} 初稿完成`,
          accepted: true,
        }, { 'agy-cli': agy, 'codex-app-server': codex })
        await server.runDispatchTick()
        const bKey = buildAutoReviewBatchKey(dev!.id, 1, 1)
        const batch = server.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(bKey))!
        const snapshot = server.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', batch.snapshotId)!
        await fn({ server, port, agy, codex, clock, devId: dev!.id, tree, batch, snapshot })
      } finally {
        await server.stop()
      }
    }

    await runScenario('merge-same-location', async ({ server, agy, codex, devId, batch, snapshot }) => {
      const r1 = server.domain.get(batch.requiredReviewerTicketIds[1]!)!
      const r0 = server.domain.get(batch.requiredReviewerTicketIds[0]!)!
      codex.markExited(r1.assignmentId!)
      await server.domain.verifyAndComplete(r1.id, {
        assignmentId: r1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '席位 2 先提交修改建议',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot, {
          verdict: 'changes_requested',
          blocking: [
            { anchor: 'src/app.ts:1-1', side: 'new', action: 'modify', instruction: '将 a 改为 100 并加校验', desiredValue: 'export const a = 100', sourceRef: 'git:file:src/app.ts' },
            { anchor: 'tests/app.test.ts', action: 'add', instruction: '补充单元测试文件覆盖 a', sourceRef: 'req:goal' },
          ],
        }),
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      assert.equal(server.domain.get(devId)?.status, 'verifying', '仅收到第一票时不得裁决')

      agy.markExited(r0.assignmentId!)
      await server.domain.verifyAndComplete(r0.id, {
        assignmentId: r0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '席位 1 同位置给出不同修复文本和期望值',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot, {
          verdict: 'changes_requested',
          blocking: [
            { anchor: 'src/app.ts:1-1', side: 'new', action: 'modify', instruction: '将 a 设为 200 并记录边界', desiredValue: 'export const a = 200', sourceRef: 'git:file:src/app.ts' },
          ],
        }),
      }, { 'agy-cli': agy, 'codex-app-server': codex })

      const settlement = server.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(batch.batchKey))!
      assert.equal(settlement.actionType, 'rework', '同位置不同修改建议与 desiredValue 必须合并进入一次返修而非冲突')
      assert.equal(settlement.status, 'done')
      assert.match(settlement.remediationNote ?? '', /将 a 改为 100 并加校验/)
      assert.match(settlement.remediationNote ?? '', /将 a 设为 200 并记录边界/)
      assert.match(settlement.remediationNote ?? '', /tests\/app\.test\.ts/)
      assert.equal(server.domain.store.listPendingAttentions().length, 0)
      assert.equal(server.domain.get(devId)?.status, 'queued')
      assert.equal(server.domain.get(devId)?.reworksUsed, 1)
    })

    await runScenario('must-preserve-conflict', async ({ server, agy, codex, devId, batch, snapshot }) => {
      const r0 = server.domain.get(batch.requiredReviewerTicketIds[0]!)!
      const r1 = server.domain.get(batch.requiredReviewerTicketIds[1]!)!
      agy.markExited(r0.assignmentId!)
      codex.markExited(r1.assignmentId!)
      await server.domain.verifyAndComplete(r0.id, {
        assignmentId: r0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '必须保留第 1 行',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot, {
          verdict: 'changes_requested',
          blocking: [
            { anchor: 'src/app.ts:1-1', side: 'new', action: 'must_preserve', instruction: '必须保留 export const a = 10', sourceRef: 'git:file:src/app.ts' },
          ],
        }),
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await server.domain.verifyAndComplete(r1.id, {
        assignmentId: r1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '删除第 1 行',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot, {
          verdict: 'changes_requested',
          blocking: [
            { anchor: 'src/app.ts:1-1', side: 'new', action: 'delete', instruction: '删除 a 导出', sourceRef: 'git:file:src/app.ts' },
          ],
        }),
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      const settlement = server.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(batch.batchKey))!
      assert.equal(settlement.actionType, 'attention')
      assert.equal(settlement.reasonCode, 'conflict')
      assert.equal(server.domain.get(devId)?.reworksUsed, 0, '冲突停驻不得返修')
      assert.equal(server.domain.store.listAttentions(devId).filter(a => a.status === 'pending').length, 1)
    })

    await runScenario('cross-round-oscillation', async ({ server, agy, codex, devId, tree, batch, snapshot }) => {
      const r0 = server.domain.get(batch.requiredReviewerTicketIds[0]!)!
      const r1 = server.domain.get(batch.requiredReviewerTicketIds[1]!)!
      agy.markExited(r0.assignmentId!)
      codex.markExited(r1.assignmentId!)
      await server.domain.verifyAndComplete(r0.id, {
        assignmentId: r0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '第 1 轮通过',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot),
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await server.domain.verifyAndComplete(r1.id, {
        assignmentId: r1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '第 1 轮要求修改第 2 行',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot, {
          verdict: 'changes_requested',
          blocking: [
            { anchor: 'src/app.ts:2-2', side: 'new', action: 'modify', instruction: '把 b 改为 25', desiredValue: 'export const b = 25', sourceRef: 'git:file:src/app.ts' },
          ],
        }),
      }, { 'agy-cli': agy, 'codex-app-server': codex })

      await server.runDispatchTick()
      const gen2 = server.domain.get(devId)!
      assert.equal(gen2.generation, 2)
      commitFile(tree.worktreePath, 'src/app.ts', 'export const a = 10\nexport const b = 25\nexport const c = 3\n', 'fix: round 1 rework')
      agy.markExited(gen2.assignmentId!)
      await server.domain.verifyAndComplete(devId, {
        assignmentId: gen2.assignmentId!,
        generation: 2,
        requirementsVersion: 1,
        summary: '第 2 代提交',
        accepted: true,
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await server.runDispatchTick()

      const b2Key = buildAutoReviewBatchKey(devId, 2, 2)
      const b2 = server.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(b2Key))!
      const snap2 = server.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', b2.snapshotId)!
      const r20 = server.domain.get(b2.requiredReviewerTicketIds[0]!)!
      const r21 = server.domain.get(b2.requiredReviewerTicketIds[1]!)!
      agy.markExited(r20.assignmentId!)
      codex.markExited(r21.assignmentId!)
      await server.domain.verifyAndComplete(r20.id, {
        assignmentId: r20.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '第 2 轮要求反向删除第 2 行',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(b2, snap2, {
          verdict: 'changes_requested',
          blocking: [
            { anchor: 'src/app.ts:2-2', side: 'new', action: 'delete', instruction: '删除 b 导出', sourceRef: 'git:file:src/app.ts' },
          ],
        }),
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await server.domain.verifyAndComplete(r21.id, {
        assignmentId: r21.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '第 2 轮通过',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(b2, snap2),
      }, { 'agy-cli': agy, 'codex-app-server': codex })

      const s2 = server.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(b2Key))!
      assert.equal(s2.actionType, 'attention')
      assert.equal(s2.reasonCode, 'conflict', '相邻轮次反向动作必须判拉锯冲突并转人工')
      assert.equal(server.domain.get(devId)?.reworksUsed, 1, '冲突停驻不再增加返修计数')
    })

    await runScenario('rejected-immediate', async ({ server, agy, codex, devId, batch, snapshot }) => {
      const r0 = server.domain.get(batch.requiredReviewerTicketIds[0]!)!
      const r1 = server.domain.get(batch.requiredReviewerTicketIds[1]!)!
      agy.markExited(r0.assignmentId!)
      await server.domain.verifyAndComplete(r0.id, {
        assignmentId: r0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '方向否决',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot, { verdict: 'rejected', summary: '整体方案方向错误' }),
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      const s = server.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(batch.batchKey))!
      assert.equal(s.actionType, 'attention')
      assert.equal(s.reasonCode, 'rejected', '任一 rejected 立即转 Attention 无需等齐第二票')
      assert.equal(server.domain.get(r1.id)?.status, 'cancelled', '其余 Reviewer 应被安全停止')
      assert.equal(server.domain.store.listAttentions(devId).filter(a => a.status === 'pending').length, 1)
    })

    await runScenario('deadline-exact-tie', async ({ server, agy, codex, clock, devId, batch, snapshot }) => {
      const r0 = server.domain.get(batch.requiredReviewerTicketIds[0]!)!
      const r1 = server.domain.get(batch.requiredReviewerTicketIds[1]!)!
      clock.setMs(Date.parse(batch.deadlineAt))
      agy.markExited(r0.assignmentId!)
      codex.markExited(r1.assignmentId!)
      await server.domain.verifyAndComplete(r0.id, {
        assignmentId: r0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '卡在 deadlineAt 等时点到达的票',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot),
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      const s = server.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(batch.batchKey))!
      assert.equal(s.actionType, 'attention')
      assert.equal(s.reasonCode, 'timeout', 'now >= deadlineAt 时超时优先，不接纳迟到票')
      const res0 = server.domain.store.getDoc<ReviewResultDoc>('review_result', reviewResultDocId(batch.batchKey, r0.id, r0.assignmentId!))!
      assert.equal(res0.stale, true)
      assert.equal(server.domain.get(devId)?.reworksUsed, 0)
    })

    await runScenario('abnormal-exit-and-missing-evidence', async ({ server, agy, codex, devId, batch, snapshot }) => {
      const r0 = server.domain.get(batch.requiredReviewerTicketIds[0]!)!
      agy.markExited(r0.assignmentId!)
      await server.domain.verifyAndComplete(r0.id, {
        assignmentId: r0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '所有测试通过',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(batch, snapshot, {
          evidence: [{ anchor: 'src/app.ts', claim: '只看了一眼', sourceRef: 'git:diff' }],
        }),
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      const s = server.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(batch.batchKey))!
      assert.equal(s.actionType, 'attention')
      assert.equal(s.reasonCode, 'missing_evidence', '缺少 workspace:inspection 必须按 missing_evidence 停驻')
      assert.equal(server.domain.get(devId)?.reworksUsed, 0)
    })
  })
})

test('P1-4 自动返修四轮上限与第4轮通过交付、暂停接管取消改向与 Attention 审批', async () => {
  await withTempDir(async dir => {
    const runFourRounds = async (approveOnRound4: boolean) => {
      const repo = initGitRepo(join(dir, approveOnRound4 ? 'repo-4r-pass' : 'repo-4r-exhaust'), {
        'src/app.ts': 'export const count = 0\n',
      })
      const home = join(dir, approveOnRound4 ? 'home-4r-pass' : 'home-4r-exhaust')
      const paths = resolvePaths({ homeDir: home })
      const clock = makeClock()
      const agy = new RecordingAdapter('agy-cli')
      const codex = new RecordingAdapter('codex-app-server')
      const server = new CoordinatorServer({
        paths,
        settings: makeP1Settings({ maxWorkers: 6 }),
        adapters: { 'agy-cli': agy, 'codex-app-server': codex },
        clock: clock.now,
        clockMs: clock.nowMs,
        port: 0,
        watchdogIntervalMs: null,
      })
      await server.start()
      try {
        const [dev] = server.domain.submit({
          opId: 'four-round-dev',
          workspace: repo,
          message: '测试 4 轮上限',
          channel: { surface: 'agy-cli', clientSessionId: 'win-4r' },
          tasks: [{ title: '四轮开发单', instructions: '迭代更新 count', mode: 'write', role: 'worker', autoReview: true }],
        })
        let initialBaseCommit = ''
        let initialWorktreePath = ''
        let initialBranch = ''
        for (let round = 1; round <= 4; round++) {
          await server.runDispatchTick()
          const cur = server.domain.get(dev!.id)!
          assert.equal(cur.status, 'running')
          assert.equal(cur.generation, round, `第 ${round} 轮派发代次必须精确增一`)
          const tree = server.domain.store.getDoc<AllocatedWorktree>('worktree', dev!.id)!
          if (round === 1) {
            initialBaseCommit = tree.baseCommit!
            initialWorktreePath = tree.worktreePath
            initialBranch = tree.branchName
          } else {
            assert.equal(tree.baseCommit, initialBaseCommit, '返修必须保留初始不可变 baseCommit')
            assert.equal(tree.worktreePath, initialWorktreePath, '返修必须复用同一受管工作树')
            assert.equal(tree.branchName, initialBranch, '返修必须复用同一分支')
          }
          commitFile(tree.worktreePath, 'src/app.ts', `export const count = ${round}\n`, `feat: round ${round}`)
          agy.markExited(cur.assignmentId!)
          await server.domain.verifyAndComplete(dev!.id, {
            assignmentId: cur.assignmentId!,
            generation: cur.generation,
            requirementsVersion: 1,
            summary: `第 ${round} 轮实现`,
            accepted: true,
          }, { 'agy-cli': agy, 'codex-app-server': codex })
          await server.runDispatchTick()
          const bKey = buildAutoReviewBatchKey(dev!.id, cur.generation, round)
          const batch = server.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(bKey))!
          const snap = server.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', batch.snapshotId)!
          const r0 = server.domain.get(batch.requiredReviewerTicketIds[0]!)!
          const r1 = server.domain.get(batch.requiredReviewerTicketIds[1]!)!
          agy.markExited(r0.assignmentId!)
          codex.markExited(r1.assignmentId!)
          await server.domain.verifyAndComplete(r0.id, {
            assignmentId: r0.assignmentId!,
            generation: 1,
            requirementsVersion: 1,
            summary: `第 ${round} 轮 R0 通过`,
            accepted: true,
            reviewVerdict: buildValidReviewVerdict(batch, snap),
          }, { 'agy-cli': agy, 'codex-app-server': codex })
          const r1Pass = approveOnRound4 && round === 4
          await server.domain.verifyAndComplete(r1.id, {
            assignmentId: r1.assignmentId!,
            generation: 1,
            requirementsVersion: 1,
            summary: r1Pass ? '第 4 轮 R1 通过' : `第 ${round} 轮 R1 阻塞`,
            accepted: true,
            reviewVerdict: buildValidReviewVerdict(batch, snap, r1Pass
              ? { verdict: 'approved' }
              : {
                  verdict: 'changes_requested',
                  blocking: [{
                    anchor: 'src/app.ts:1-1',
                    side: 'new',
                    action: 'modify',
                    instruction: `第 ${round} 轮要求将 count 调大`,
                    sourceRef: 'git:file:src/app.ts',
                  }],
                }),
          }, { 'agy-cli': agy, 'codex-app-server': codex })
        }
        const batches = server.domain.store.listDocs<ReviewBatchDoc>('review_batch')
        const reviewerTickets = server.domain.store.listTicketIndices().filter(t => t.role === 'reviewer')
        const settlements = server.domain.store.listDocs<ReviewSettlementDoc>('review_settlement').map(d => d.value)
        const reworkCount = settlements.filter(s => s.actionType === 'rework').length
        const deliverCount = settlements.filter(s => s.actionType === 'deliver').length
        assert.equal(batches.length, 4, '共审查 4 次')
        assert.equal(reviewerTickets.length, 8, '共创建 8 张 Reviewer 工单')
        assert.equal(reworkCount, 3, '最多自动返修 3 次')
        const finalDev = server.domain.get(dev!.id)!
        if (approveOnRound4) {
          assert.equal(deliverCount, 1, '第 4 轮全过时仍正常交付一次')
          assert.equal(finalDev.status, 'completed')
        } else {
          assert.equal(deliverCount, 0, '第 4 轮仍有阻塞时 0 次交付')
          assert.equal(finalDev.status, 'paused')
          const attId = autoReviewAttentionId(buildAutoReviewBatchKey(dev!.id, 4, 4))
          const attMeta = server.domain.store.getDoc<AutoReviewAttentionMetaDoc>('auto_review_attention_meta', attId)!
          assert.equal(attMeta.reasonCode, 'round_exhausted')
          assert.equal(attMeta.reworksUsed, 3)

          const keptPausedRes = server.domain.control({ opId: 'resume-while-att-pending', id: dev!.id, action: 'resume' })
          assert.equal(keptPausedRes.status, 'paused', 'settled + attention 待决时 resume 应保持等待人工决议且不恢复开发执行')
          assert.equal(server.domain.store.getAttention(attId)?.status, 'pending')
          assert.throws(() => server.domain.resolveAttention({
            opId: 'bad-approve-no-reply',
            attentionId: attId,
            allow: true,
            callerChannel: { surface: 'agy-cli', clientSessionId: 'win-4r' },
          }), /必须提供用户补充的有效要求/)

          server.domain.resolveAttention({
            opId: 'defer-att',
            attentionId: attId,
            defer: true,
            callerChannel: { surface: 'agy-cli', clientSessionId: 'win-4r' },
          })
          assert.equal(server.domain.store.getAttention(attId)?.status, 'pending')

          assert.throws(() => server.domain.resolveAttention({
            opId: 'wrong-window',
            attentionId: attId,
            allow: false,
            callerChannel: { surface: 'codex-cli', clientSessionId: 'other-win' },
          }), /无权在非当前持有窗口/)

          server.domain.resolveAttention({
            opId: 'approve-with-reply',
            attentionId: attId,
            allow: true,
            reply: '按最新边界改用 count = 999',
            callerChannel: { surface: 'agy-cli', clientSessionId: 'win-4r' },
          })
          assert.equal(server.domain.get(dev!.id)?.status, 'queued')
          assert.equal(server.domain.get(dev!.id)?.reworksUsed, 3, '批准 Attention 继续不得自动重置返修额度')
          assert.throws(() => server.domain.resolveAttention({
            opId: 'dup-approve',
            attentionId: attId,
            allow: true,
            reply: '重复回复',
            callerChannel: { surface: 'agy-cli', clientSessionId: 'win-4r' },
          }), /无法重复处理/)
        }
      } finally {
        await server.stop()
      }
    }

    await runFourRounds(false)
    await runFourRounds(true)

    const repoCtrl = initGitRepo(join(dir, 'repo-ctrl'), {
      'src/app.ts': 'export const count = 0\n',
    })
    const homeCtrl = join(dir, 'home-ctrl-follow-pause')
    const pathsCtrl = resolvePaths({ homeDir: homeCtrl })
    const clockCtrl = makeClock()
    const agyC = new RecordingAdapter('agy-cli')
    const codexC = new RecordingAdapter('codex-app-server')
    const serverC = new CoordinatorServer({
      paths: pathsCtrl,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyC, 'codex-app-server': codexC },
      clock: clockCtrl.now,
      clockMs: clockCtrl.nowMs,
      port: 0,
      watchdogIntervalMs: null,
    })
    await serverC.start()
    try {
      const [devC] = serverC.domain.submit({
        opId: 'ctrl-dev',
        workspace: repoCtrl,
        message: '控制与改向测试',
        channel: { surface: 'agy-cli', clientSessionId: 'win-ctrl' },
        tasks: [{ title: '控制开发单', instructions: '初版需求', mode: 'write', role: 'worker', autoReview: true, maxReworkRounds: 1 }],
      })
      await serverC.runDispatchTick()
      const c1 = serverC.domain.get(devC!.id)!
      const treeC = serverC.domain.store.getDoc<AllocatedWorktree>('worktree', devC!.id)!
      commitFile(treeC.worktreePath, 'src/app.ts', 'export const count = 11\n', 'feat: c1')
      agyC.markExited(c1.assignmentId!)
      await serverC.domain.verifyAndComplete(devC!.id, {
        assignmentId: c1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: 'c1 完成',
        accepted: true,
      }, { 'agy-cli': agyC, 'codex-app-server': codexC })
      await serverC.runDispatchTick()

      const bKey1 = buildAutoReviewBatchKey(devC!.id, 1, 1)
      const batch1 = serverC.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(bKey1))!
      const origDeadline = batch1.deadlineAt

      serverC.domain.control({ opId: 'pause-during-review', id: devC!.id, action: 'pause' })
      await serverC.runDispatchTick()
      assert.equal(serverC.domain.get(devC!.id)?.status, 'paused')
      assert.equal(serverC.domain.store.getDoc<ReviewBatchDoc>('review_batch', batch1.id)?.deadlineAt, origDeadline, '暂停必须保留原截止时间')

      serverC.domain.control({ opId: 'resume-during-review', id: devC!.id, action: 'resume' })
      assert.equal(serverC.domain.get(devC!.id)?.status, 'verifying')

      serverC.domain.follow({ opId: 'follow-v2', id: devC!.id, text: '需求改向：改输出 777' })
      await serverC.runDispatchTick()
      const b1AfterFollow = serverC.domain.store.getDoc<ReviewBatchDoc>('review_batch', batch1.id)!
      assert.equal(b1AfterFollow.status, 'settled', '新 follow 必须同事务冻结并作废旧批次')
      const devAfterFollow = serverC.domain.get(devC!.id)!
      assert.equal(devAfterFollow.requirementsVersion, 2)
      assert.equal(devAfterFollow.reworksUsed, 0, '新需求版本从初审开始')

      serverC.domain.control({ opId: 'cancel-ctrl', id: devC!.id, action: 'cancel' })
      await serverC.runDispatchTick()
      assert.equal(serverC.domain.get(devC!.id)?.status, 'cancelled')
      assert.throws(() => serverC.domain.control({ opId: 'no-resurrect', id: devC!.id, action: 'resume' }), /无法继续/)
    } finally {
      await serverC.stop()
    }
  })
})

test('P1-5 崩溃恢复与幂等远端交付闭环', async () => {
  await withTempDir(async dir => {
    const repo1 = initGitRepo(join(dir, 'repo-crash-p1-1'), { 'src/app.ts': 'export const ok = false\n' })
    const repo2 = initGitRepo(join(dir, 'repo-crash-p1-2'), { 'src/app.ts': 'export const ok = false\n' })
    const repo3 = initGitRepo(join(dir, 'repo-crash-p1-3'), { 'src/app.ts': 'export const ok = false\n' })

    const homeCrash1 = join(dir, 'home-crash-reenter-batch')
    const paths1 = resolvePaths({ homeDir: homeCrash1 })
    const clock1 = makeClock()
    const agy1 = new RecordingAdapter('agy-cli')
    const codex1 = new RecordingAdapter('codex-app-server')
    const s1 = new CoordinatorServer({
      paths: paths1,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agy1, 'codex-app-server': codex1 },
      clock: clock1.now,
      clockMs: clock1.nowMs,
      port: 0,
      watchdogIntervalMs: null,
    })
    await s1.start()
    let dev1Id = ''
    try {
      const [d1] = s1.domain.submit({
        opId: 'crash-batch-reenter',
        workspace: repo1,
        message: '中断在 verifying 建批前',
        channel: { surface: 'agy-cli', clientSessionId: 'win-c1' },
        tasks: [{ title: '崩溃重入建批', instructions: '改 ok=true', mode: 'write', role: 'worker', autoReview: true }],
      })
      dev1Id = d1!.id
      await s1.runDispatchTick()
      const r1 = s1.domain.get(dev1Id)!
      const tree1 = s1.domain.store.getDoc<AllocatedWorktree>('worktree', dev1Id)!
      commitFile(tree1.worktreePath, 'src/app.ts', 'export const ok = true\n', 'feat: ok true')
      agy1.markExited(r1.assignmentId!)
      const prep = s1.domain.prepareVerification(dev1Id, {
        assignmentId: r1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '崩溃前已持久化 candidate_report',
        accepted: true,
      })
      assert.equal(prep.proceed, true)
      assert.equal(s1.domain.store.listDocs('review_batch').length, 0)
    } finally {
      await s1.stop()
    }
    const s1Restart = new CoordinatorServer({
      paths: paths1,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agy1, 'codex-app-server': codex1 },
      clock: clock1.now,
      clockMs: clock1.nowMs,
      port: 0,
      watchdogIntervalMs: null,
    })
    await s1Restart.start()
    try {
      const batches = s1Restart.domain.store.listDocs<ReviewBatchDoc>('review_batch')
      assert.equal(batches.length, 1, '重启恢复应从持久化 candidate_report 重入建批')
      assert.equal(batches[0]!.value.requiredReviewerTicketIds.length, 2)
    } finally {
      await s1Restart.stop()
    }

    const homeCrash2 = join(dir, 'home-crash-remote-reuse')
    const paths2 = resolvePaths({ homeDir: homeCrash2 })
    const clock2 = makeClock()
    const agy2 = new RecordingAdapter('agy-cli')
    const codex2 = new RecordingAdapter('codex-app-server')
    const forge2 = new FakeForge()
    forge2.mode = 'crash_after_before_mutation'
    forge2.reconcileMode = 'found'
    const s2 = new CoordinatorServer({
      paths: paths2,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agy2, 'codex-app-server': codex2 },
      forge: forge2,
      clock: clock2.now,
      clockMs: clock2.nowMs,
      port: 0,
      watchdogIntervalMs: null,
    })
    await s2.start()
    let dev2Id = ''
    let b2Key = ''
    try {
      const [d2] = s2.domain.submit({
        opId: 'crash-remote-reuse',
        workspace: repo2,
        message: '远端交付写回执前崩溃并复用',
        channel: { surface: 'agy-cli', clientSessionId: 'win-c2' },
        tasks: [{ title: '幂等远端交付', instructions: '改 ok=true', mode: 'write', role: 'worker', gitDeliveryMode: 'push_pr', autoReview: true }],
      })
      dev2Id = d2!.id
      await s2.runDispatchTick()
      const r2 = s2.domain.get(dev2Id)!
      const tree2 = s2.domain.store.getDoc<AllocatedWorktree>('worktree', dev2Id)!
      commitFile(tree2.worktreePath, 'src/app.ts', 'export const ok = true\n', 'feat: remote reuse')
      agy2.markExited(r2.assignmentId!)
      await s2.domain.verifyAndComplete(dev2Id, {
        assignmentId: r2.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '准备远端交付',
        accepted: true,
      }, { 'agy-cli': agy2, 'codex-app-server': codex2 })
      await s2.runDispatchTick()
      b2Key = buildAutoReviewBatchKey(dev2Id, 1, 1)
      const b2 = s2.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(b2Key))!
      const snap2 = s2.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', b2.snapshotId)!
      const rev0 = s2.domain.get(b2.requiredReviewerTicketIds[0]!)!
      const rev1 = s2.domain.get(b2.requiredReviewerTicketIds[1]!)!
      agy2.markExited(rev0.assignmentId!)
      codex2.markExited(rev1.assignmentId!)
      await s2.domain.verifyAndComplete(rev0.id, {
        assignmentId: rev0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '通过 0',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(b2, snap2),
      }, { 'agy-cli': agy2, 'codex-app-server': codex2 })
      await s2.domain.verifyAndComplete(rev1.id, {
        assignmentId: rev1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '通过 1',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(b2, snap2),
      }, { 'agy-cli': agy2, 'codex-app-server': codex2 })
      assert.equal(forge2.deliverCount, 1)

      const settlement = s2.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(b2Key))!
      assert.ok(settlement.remoteIntent)
      s2.domain.store.saveDoc('review_settlement', settlement.id, {
        ...settlement,
        status: 'in_flight',
        completedAt: null,
        attentionId: null,
        blockedReason: null,
      })
      const p2 = s2.domain.store.getTicketIndex(dev2Id)!
      s2.domain.store.updateTicketIndex({ ...p2, status: 'verifying', waitReason: '模拟崩溃中断于远端交付 in_flight' })
    } finally {
      await s2.stop()
    }

    forge2.mode = 'ok'
    forge2.reconcileMode = 'found'
    const s2Restart = new CoordinatorServer({
      paths: paths2,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agy2, 'codex-app-server': codex2 },
      forge: forge2,
      clock: clock2.now,
      clockMs: clock2.nowMs,
      port: 0,
      watchdogIntervalMs: null,
    })
    await s2Restart.start()
    try {
      assert.equal(forge2.reconcileCount, 1, '重启遇 in_flight 远端交付必须先查询实况')
      assert.equal(forge2.deliverCount, 1, '实况确认已存在时必须复用，严禁重复推送或重复建 PR')
      assert.equal(s2Restart.domain.get(dev2Id)?.status, 'completed')
      const replyOutboxes = s2Restart.domain.store.listOutbox('pending').filter(o => o.kind === 'reply')
      assert.equal(replyOutboxes.length, 1, '完成后仅入队单一结果 Outbox')

      await s2Restart.domain.reconcileStartup({ 'agy-cli': agy2, 'codex-app-server': codex2 })
      assert.equal(s2Restart.domain.store.listOutbox('pending').filter(o => o.kind === 'reply').length, 1, '已完成跳过，不得重复入队')
    } finally {
      await s2Restart.stop()
    }

    const homeCrash3 = join(dir, 'home-crash-remote-unknown')
    const paths3 = resolvePaths({ homeDir: homeCrash3 })
    const agy3 = new RecordingAdapter('agy-cli')
    const codex3 = new RecordingAdapter('codex-app-server')
    const forge3 = new FakeForge()
    forge3.mode = 'crash_after_before_mutation'
    forge3.reconcileMode = 'uncertain'
    const s3 = new CoordinatorServer({
      paths: paths3,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agy3, 'codex-app-server': codex3 },
      forge: forge3,
      port: 0,
      watchdogIntervalMs: null,
    })
    await s3.start()
    let dev3Id = ''
    let tree3Path = ''
    try {
      const [d3] = s3.domain.submit({
        opId: 'crash-remote-unknown',
        workspace: repo3,
        message: '远端交付结果未知',
        channel: { surface: 'agy-cli', clientSessionId: 'win-c3' },
        tasks: [{ title: '未知远端停驻', instructions: '改 ok=true', mode: 'write', role: 'worker', gitDeliveryMode: 'push_pr', autoReview: true }],
      })
      dev3Id = d3!.id
      await s3.runDispatchTick()
      const r3 = s3.domain.get(dev3Id)!
      const tree3 = s3.domain.store.getDoc<AllocatedWorktree>('worktree', dev3Id)!
      tree3Path = tree3.worktreePath
      commitFile(tree3.worktreePath, 'src/app.ts', 'export const ok = true\n', 'feat: remote unknown')
      agy3.markExited(r3.assignmentId!)
      await s3.domain.verifyAndComplete(dev3Id, {
        assignmentId: r3.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '准备远端交付',
        accepted: true,
      }, { 'agy-cli': agy3, 'codex-app-server': codex3 })
      await s3.runDispatchTick()
      const b3Key = buildAutoReviewBatchKey(dev3Id, 1, 1)
      const b3 = s3.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(b3Key))!
      const snap3 = s3.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', b3.snapshotId)!
      const rev0 = s3.domain.get(b3.requiredReviewerTicketIds[0]!)!
      const rev1 = s3.domain.get(b3.requiredReviewerTicketIds[1]!)!
      agy3.markExited(rev0.assignmentId!)
      codex3.markExited(rev1.assignmentId!)
      await s3.domain.verifyAndComplete(rev0.id, {
        assignmentId: rev0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '通过 0',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(b3, snap3),
      }, { 'agy-cli': agy3, 'codex-app-server': codex3 })
      await s3.domain.verifyAndComplete(rev1.id, {
        assignmentId: rev1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '通过 1',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(b3, snap3),
      }, { 'agy-cli': agy3, 'codex-app-server': codex3 })
      assert.equal(forge3.deliverCount, 1)
      assert.equal(s3.domain.get(dev3Id)?.status, 'paused')
      assert.equal(s3.domain.store.listDocs('review_settlement').length, 1, '外部结果未知不得新增第二个裁决')
      const attId = autoReviewAttentionId(b3Key)
      const attMeta = s3.domain.store.getDoc<AutoReviewAttentionMetaDoc>('auto_review_attention_meta', attId)!
      assert.equal(attMeta.reasonCode, 'delivery_unknown')
      assert.equal(existsSync(tree3Path), true, '失败/未知现场工作树必须保留不得回收')
      assert.throws(() => s3.domain.resolveAttention({
        opId: 'skip-external-reconcile',
        attentionId: attId,
        allow: true,
        reply: '直接跳过外部核对继续',
        callerChannel: { surface: 'agy-cli', clientSessionId: 'win-c3' },
      }), /禁止跳过外部核对/)
      assert.throws(() => s3.domain.follow({
        opId: 'follow-during-delivery-unknown',
        id: dev3Id,
        text: '绕过 delivery_unknown 重置额度',
      }), /delivery_unknown|远端交付/)
      const takeoverBlocked = await s3.domain.takeOverExecution({
        opId: 'takeover-during-delivery-unknown',
        targetSurface: 'codex-cli',
        targetSessionId: 'win-c3-new',
        workspace: repo3,
        scope: 'ticket',
        ticketIds: [dev3Id],
      }, { 'agy-cli': agy3, 'codex-app-server': codex3 })
      assert.equal(takeoverBlocked.items[0]?.outcome, 'blocked')
      assert.match(takeoverBlocked.items[0]?.reason ?? '', /delivery_unknown|远端交付/)
    } finally {
      await s3.stop()
    }
  })
})

test('P1-6 P0/P1 安全与生命周期回归：needsReconcile、重放防覆盖、分页批准、跨池接管、取消保护与可信证据校验', async () => {
  await withTempDir(async dir => {
    const repo = initGitRepo(join(dir, 'repo-p1-6'), {
      'src/app.ts': 'export const a = 1\nexport const b = 2\nexport const c = 3\nexport const d = 4\nexport const e = 5\nexport const f = 6\nexport const g = 7\n',
      'src/中文 文件.ts': 'export const title = "旧值"\nexport const count = 1\n',
    })
    const home = join(dir, 'home-p1-6')
    const paths = resolvePaths({ homeDir: home })
    const agy = new RecordingAdapter('agy-cli')
    const codex = new RecordingAdapter('codex-app-server')
    const server = new CoordinatorServer({
      paths,
      settings: makeP1Settings({ maxWorkers: 6 }),
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
      port: 0,
      watchdogIntervalMs: null,
    })
    const port = await server.start()
    try {
      assert.throws(() => server.domain.submit({
        opId: 'direct-forbidden-field',
        workspace: repo,
        message: '伪造内部字段',
        channel: { surface: 'agy-cli', clientSessionId: 'win-p1-6' },
        tasks: [{
          title: '伪造字段',
          instructions: '改代码',
          mode: 'write',
          role: 'worker',
          autoReview: true,
          ...({ reviewRound: 2 } as Record<string, unknown>),
        }],
      }), /禁止外部传入内部复核字段 reviewRound/)

      const [tRun] = server.domain.submit({
        opId: 'running-parent-check',
        workspace: repo,
        message: '正常开发工单',
        channel: { surface: 'agy-cli', clientSessionId: 'win-p1-6' },
        tasks: [{ title: '正常写单', instructions: '修改 src/app.ts', mode: 'write', role: 'worker', autoReview: true }],
      })
      assert.throws(() => saveTicketMeta(server.domain.store, tRun!.id, {
        autoReview: false,
        reviewerCount: 3,
      }), /未启用 autoReview 时禁止单独指定/)
      assert.throws(() => server.domain.spawnChildTicket({
        opId: 'spawn-forbidden-direct',
        parentTicketId: tRun!.id,
        title: '非法内部字段',
        instructions: '读代码',
        mode: 'live_read',
        role: 'worker',
        ...({ reworksUsed: 1 } as Record<string, unknown>),
      }), /禁止外部传入内部复核字段 reworksUsed/)

      await server.runDispatchTick()
      const runningDev = server.domain.get(tRun!.id)!
      const wt = server.domain.store.getDoc<AllocatedWorktree>('worktree', tRun!.id)!
      assert.throws(() => server.domain.spawnChildTicket({
        opId: 'spawn-escape-running',
        parentTicketId: tRun!.id,
        title: '普通子单越界工作树',
        instructions: '读取父目录外工作树',
        mode: 'live_read',
        role: 'reviewer',
        workspace: wt.worktreePath,
      }), /必须位于父工单目录/)

      const bigLines = Array.from({ length: 650 }, (_, idx) => `export const line_${idx} = "${'x'.repeat(42)}"`).join('\n') + '\n'
      commitFile(wt.worktreePath, 'src/big.ts', bigLines, 'feat: large diff for pagination')
      commitFile(wt.worktreePath, 'src/中文 文件.ts', 'export const title = "新值"\nexport const count = 2\n', 'feat: cjk space path')
      agy.markExited(runningDev.assignmentId!)
      await server.domain.verifyAndComplete(tRun!.id, {
        assignmentId: runningDev.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '完成大 diff 与中文路径提交',
        accepted: true,
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await server.runDispatchTick()

      const bKey = buildAutoReviewBatchKey(tRun!.id, 1, 1)
      const batch = server.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(bKey))!
      const snap = server.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', batch.snapshotId)!
      assert.equal(snap.diffTruncated, true)
      assert.ok(snap.diffPages.length >= 2)
      assert.ok(snap.diffHunks['src/中文 文件.ts']?.length, 'core.quotepath=false 必须正确解析含中文与空格路径的 diffHunks')

      const r0 = server.domain.get(batch.requiredReviewerTicketIds[0]!)!
      const r1 = server.domain.get(batch.requiredReviewerTicketIds[1]!)!

      const seatTakeover = await server.domain.takeOverExecution({
        opId: 'takeover-internal-seat',
        targetSurface: 'codex-cli',
        targetSessionId: 'win-p1-6-new',
        workspace: wt.worktreePath,
        scope: 'ticket',
        ticketIds: [r0.id],
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      assert.equal(seatTakeover.items[0]?.outcome, 'blocked')
      assert.match(seatTakeover.items[0]?.reason ?? '', /受批次分池绑定约束/)

      const parentTakeover = await server.domain.takeOverExecution({
        opId: 'takeover-parent-verifying',
        targetSurface: 'codex-cli',
        targetSessionId: 'win-p1-6-codex',
        workspace: repo,
        scope: 'ticket',
        ticketIds: [tRun!.id],
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      assert.equal(parentTakeover.items[0]?.outcome, 'taken_over')
      assert.equal(parentTakeover.items[0]?.migrationState, 'preserved_state')
      assert.equal(server.domain.get(tRun!.id)?.status, 'verifying')
      assert.equal(server.domain.get(r0.id)?.status, 'running')
      assert.equal(server.domain.get(r1.id)?.status, 'running')
      assert.equal(server.domain.store.listAttentions(r0.id).length, 0, '跨池接管父单不得触发内部席位 explicit_review_conflict')
      assert.equal(server.domain.store.listAttentions(r1.id).length, 0)

      const dupFollow = server.domain.follow({
        opId: 'dup-follow-no-reset',
        id: tRun!.id,
        text: '修改 src/app.ts',
      })
      assert.equal(dupFollow.requirementsVersion, 1, '重复输入不得升版或作废当前批次')
      assert.equal(server.domain.store.getDoc<ReviewBatchDoc>('review_batch', batch.id)?.status, 'collecting')

      const sidOwner = await initMcpSession(port, server.authToken, {
        'x-sa-surface': 'codex-cli',
        'x-sa-session-id': 'win-p1-6-codex',
        'x-sa-workspace': repo,
      })
      for (const ref of [batch.snapshotId, batch.id]) {
        const readRes = await callRouterMcp(port, server.authToken, sidOwner, 'tools/call', {
          name: 'sa_read',
          arguments: { ref },
        })
        assert.equal(readRes.error, undefined, `Router 必须能通过 sa_read 读取 ${ref}`)
      }

      const r0Token = readWorkerToken(server, r0.id, r0.assignmentId!, r0.generation)
      const badTypeRep = await callWorkerMcp(port, r0Token, 'sa_worker_report', {
        summary: '非法类型',
        accepted: true,
        requirementsVersion: 1,
        reviewVerdict: { ...buildValidReviewVerdict(batch, snap), batchId: 12345 },
      })
      assert.ok(badTypeRep.error, 'http-mcp 不得静默丢弃非法类型 batchId')

      agy.markExited(r0.assignmentId!)
      const badAnchorRep = await callWorkerMcp(port, r0Token, 'sa_worker_report', {
        summary: '越界证据锚点',
        accepted: true,
        requirementsVersion: 1,
        reviewVerdict: buildValidReviewVerdict(batch, snap, {
          evidence: [
            { anchor: '../../etc/passwd', claim: '越界路径', sourceRef: 'git:diff' },
            { anchor: 'src/big.ts', claim: '检查工作树', sourceRef: 'workspace:inspection' },
          ],
        }),
      })
      assert.equal(badAnchorRep.error, undefined)
      const afterBadAnchor = server.domain.store.getDoc<ReviewBatchDoc>('review_batch', batch.id)!
      assert.equal(afterBadAnchor.status, 'settled')
      const attAfterBadAnchor = server.domain.store.getDoc<AutoReviewAttentionMetaDoc>('auto_review_attention_meta', autoReviewAttentionId(bKey))!
      assert.equal(attAfterBadAnchor.reasonCode, 'missing_evidence')

      assert.throws(() => server.domain.resolveAttention({
        opId: 'old-window-reject-attempt',
        attentionId: attAfterBadAnchor.attentionId,
        allow: false,
        reply: '旧窗口试图操作',
        callerChannel: { surface: 'agy-cli', clientSessionId: 'win-p1-6' },
        expectedRevision: 0,
      }), /无权在非当前持有窗口/)

      const rejectedView = server.domain.resolveAttention({
        opId: 'new-window-reject',
        attentionId: attAfterBadAnchor.attentionId,
        allow: false,
        reply: '拒绝继续，保持暂停',
        callerChannel: { surface: 'codex-cli', clientSessionId: 'win-p1-6-codex' },
        expectedRevision: 1,
      })
      assert.equal(rejectedView.status, 'paused')
      assert.throws(() => server.domain.control({
        opId: 'resume-after-allow-false',
        id: tRun!.id,
        action: 'resume',
      }), /已结束或已拒绝|拒绝继续/)

      const lateR1Res = server.domain.prepareVerification(r1.id, {
        assignmentId: r1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '已裁决批次的迟到票',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(batch, snap),
      })
      assert.equal(lateR1Res.proceed, false)
      const staleR1Doc = server.domain.store.getDoc<ReviewResultDoc>('review_result', reviewResultDocId(bKey, r1.id, r1.assignmentId!))
      assert.equal(staleR1Doc?.stale, true, '迟到票必须登记 stale=true 的 review_result')

      const followedAfterReject = server.domain.follow({
        opId: 'follow-after-reject-v2',
        id: tRun!.id,
        text: '按新方案调整 src/big.ts 并继续',
      })
      assert.equal(followedAfterReject.status, 'queued')
      assert.equal(followedAfterReject.requirementsVersion, 2)
      await server.runDispatchTick()
      const gen2Dev = server.domain.get(tRun!.id)!
      assert.equal(gen2Dev.poolKey, 'codex-cli', '跨池接管后的后续开发代次应在接管目标池执行')
      commitFile(wt.worktreePath, 'src/big.ts', bigLines + 'export const v2 = true\n', 'feat: v2 big diff')
      codex.markExited(gen2Dev.assignmentId!)
      await server.domain.verifyAndComplete(tRun!.id, {
        assignmentId: gen2Dev.assignmentId!,
        generation: gen2Dev.generation,
        requirementsVersion: 2,
        summary: '完成 v2 大 diff 提交',
        accepted: true,
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await server.runDispatchTick()

      const b2Key = buildAutoReviewBatchKey(tRun!.id, gen2Dev.generation, 1)
      const b2 = server.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(b2Key))!
      assert.deepEqual(b2.poolAllocations, ['codex-cli', 'agy-cli'], '父池为 codex-cli 时应按 [codex-cli, agy-cli] 轮流分配')
      const snap2 = server.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', b2.snapshotId)!
      assert.equal(snap2.diffTruncated, true)
      const s2r0 = server.domain.get(b2.requiredReviewerTicketIds[0]!)!
      const s2r1 = server.domain.get(b2.requiredReviewerTicketIds[1]!)!
      const s2r0Token = readWorkerToken(server, s2r0.id, s2r0.assignmentId!, s2r0.generation)
      const s2r1Token = readWorkerToken(server, s2r1.id, s2r1.assignmentId!, s2r1.generation)

      for (let p = 1; p < snap2.diffPages.length; p++) {
        const pageRes0 = await callWorkerMcp(port, s2r0Token, 'sa_worker_read_snapshot', {
          ref: b2.snapshotId,
          offset: p,
          limit: 1,
        })
        assert.equal(pageRes0.error, undefined)
        const pageRes1 = await callWorkerMcp(port, s2r1Token, 'sa_worker_read_snapshot', {
          ref: b2.snapshotId,
          offset: p,
          limit: 1,
        })
        assert.equal(pageRes1.error, undefined)
      }
      codex.markExited(s2r0.assignmentId!)
      agy.markExited(s2r1.assignmentId!)
      const okV2R0 = buildValidReviewVerdict(b2, snap2, { summary: '读全分页后批准 0' })
      const repV2R0 = await callWorkerMcp(port, s2r0Token, 'sa_worker_report', {
        summary: '读全分页后批准 0',
        accepted: true,
        requirementsVersion: 1,
        reviewVerdict: okV2R0,
      })
      assert.equal(repV2R0.error, undefined)

      const dupSameR0 = server.domain.prepareVerification(s2r0.id, {
        assignmentId: s2r0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '读全分页后批准 0',
        accepted: true,
        reviewVerdict: okV2R0,
      })
      assert.equal(dupSameR0.proceed, false, '完全相同的重复回报应幂等返回')

      assert.throws(() => server.domain.prepareVerification(s2r0.id, {
        assignmentId: s2r0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '试图改口为拒绝',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(b2, snap2, { verdict: 'rejected', summary: '试图改口为拒绝' }),
      }), /禁止用不同内容覆盖/)

      const repV2R1 = await callWorkerMcp(port, s2r1Token, 'sa_worker_report', {
        summary: '读全分页后批准 1',
        accepted: true,
        requirementsVersion: 1,
        reviewVerdict: buildValidReviewVerdict(b2, snap2, { summary: '读全分页后批准 1' }),
      })
      assert.equal(repV2R1.error, undefined)
      assert.equal(server.domain.get(tRun!.id)?.status, 'completed', '读完全部分页后超长 diff 必须可以自动批准并完成')
      const res0Ref = reviewResultDocId(b2Key, s2r0.id, s2r0.assignmentId!)
      const set2Ref = reviewSettlementDocId(b2Key)
      for (const ref of [res0Ref, set2Ref]) {
        const readRes = await callRouterMcp(port, server.authToken, sidOwner, 'tools/call', {
          name: 'sa_read',
          arguments: { ref },
        })
        assert.equal(readRes.error, undefined, `Router 必须能通过 sa_read 读取 ${ref}`)
      }
    } finally {
      await server.stop()
    }
  })
})

test('P1-7 补齐第 7 节边界：needsReconcile、取消保护、未读全分页禁批、伪造测试、无只读隔离拒启、限流原池排队与跨轮 old 映射', async () => {
  await withTempDir(async dir => {
    const repo = initGitRepo(join(dir, 'repo-p1-7'), {
      'src/app.ts': 'export const a = 1\nexport const b = 2\nexport const c = 3\nexport const d = 4\nexport const e = 5\nexport const f = 6\n',
    })
    const home1 = join(dir, 'home-p1-7-a')
    const paths1 = resolvePaths({ homeDir: home1 })
    const agy1 = new RecordingAdapter('agy-cli')
    const codex1 = new RecordingAdapter('codex-app-server')
    const s1 = new CoordinatorServer({
      paths: paths1,
      settings: makeP1Settings({
        maxWorkers: 4,
        verification: { [repo]: [[process.execPath, '-e', 'console.log("REAL-PASS-STDOUT")']] },
      }),
      adapters: { 'agy-cli': agy1, 'codex-app-server': codex1 },
      port: 0,
      watchdogIntervalMs: null,
    })
    const port1 = await s1.start()
    try {
      const [d1] = s1.domain.submit({
        opId: 'p1-7-reconcile-and-forged',
        workspace: repo,
        message: '验证 Reviewer needsReconcile 与伪造测试拦截',
        channel: { surface: 'agy-cli', clientSessionId: 'win-p1-7' },
        tasks: [{ title: '伪造测试与静默保护', instructions: '改 src/app.ts', mode: 'write', role: 'worker', autoReview: true }],
      })
      await s1.runDispatchTick()
      const r1 = s1.domain.get(d1!.id)!
      const wt1 = s1.domain.store.getDoc<AllocatedWorktree>('worktree', d1!.id)!
      commitFile(wt1.worktreePath, 'src/app.ts', 'export const a = 10\nexport const b = 2\nexport const c = 3\nexport const d = 4\nexport const e = 5\nexport const f = 6\n', 'feat: update a')
      agy1.markExited(r1.assignmentId!)
      await s1.domain.verifyAndComplete(d1!.id, {
        assignmentId: r1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交修改',
        accepted: true,
      }, { 'agy-cli': agy1, 'codex-app-server': codex1 })

      codex1.failNextStartWith429 = true
      await s1.runDispatchTick()
      const b1Key = buildAutoReviewBatchKey(d1!.id, 1, 1)
      const b1 = s1.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(b1Key))!
      const rev0 = s1.domain.get(b1.requiredReviewerTicketIds[0]!)!
      const rev1 = s1.domain.get(b1.requiredReviewerTicketIds[1]!)!
      assert.equal(rev0.status, 'running')
      assert.equal(rev1.status, 'queued', '429 限流席位应保持在原池排队，不减票不换池')
      assert.equal(rev1.poolKey, 'codex-cli')

      agy1.markExited(rev0.assignmentId!)
      const forgedTestRes = await callWorkerMcp(port1, readWorkerToken(s1, rev0.id, rev0.assignmentId!, rev0.generation), 'sa_worker_report', {
        summary: '试图伪造测试输出',
        accepted: true,
        requirementsVersion: 1,
        reviewVerdict: buildValidReviewVerdict(b1, s1.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', b1.snapshotId)!, {
          tests: [{
            command: [process.execPath, '-e', 'console.log("REAL-PASS-STDOUT")'],
            cwd: wt1.worktreePath,
            exitCode: 0,
            stdout: 'FORGED-FAKE-STDOUT\n',
            stderr: '',
            truncated: false,
          }],
        }),
      })
      assert.equal(forgedTestRes.error, undefined)
      const forgedAtt = s1.domain.store.getDoc<AutoReviewAttentionMetaDoc>('auto_review_attention_meta', autoReviewAttentionId(b1Key))!
      assert.equal(forgedAtt.reasonCode, 'missing_evidence')
      assert.match(forgedAtt.reason, /疑似伪造|不匹配/)

      const [d2] = s1.domain.submit({
        opId: 'p1-7-needs-reconcile-reviewer',
        workspace: repo,
        message: '验证 Reviewer needsReconcile 不再误抛',
        channel: { surface: 'agy-cli', clientSessionId: 'win-p1-7' },
        tasks: [{ title: 'Reviewer 未知状态核对', instructions: '改 src/app.ts', mode: 'write', role: 'worker', autoReview: true }],
      })
      await s1.runDispatchTick()
      const r2 = s1.domain.get(d2!.id)!
      const wt2 = s1.domain.store.getDoc<AllocatedWorktree>('worktree', d2!.id)!
      commitFile(wt2.worktreePath, 'src/app.ts', 'export const a = 20\nexport const b = 2\n', 'feat: d2')
      agy1.markExited(r2.assignmentId!)
      await s1.domain.verifyAndComplete(d2!.id, {
        assignmentId: r2.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交 d2',
        accepted: true,
      }, { 'agy-cli': agy1, 'codex-app-server': codex1 })
      await s1.runDispatchTick()
      const b2Key = buildAutoReviewBatchKey(d2!.id, 1, 1)
      const b2 = s1.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(b2Key))!
      const b2r0 = s1.domain.get(b2.requiredReviewerTicketIds[0]!)!
      const nrView = s1.domain.needsReconcile(b2r0.id, '模拟进程探测未知', b2r0.assignmentId!, b2r0.generation)
      assert.equal(nrView.status, 'needs_reconcile', 'Reviewer 进入 needs_reconcile 绝不能误抛异常')
      await s1.domain.processAutoReviewWork({ 'agy-cli': agy1, 'codex-app-server': codex1 })
      assert.equal(s1.domain.get(d2!.id)?.status, 'paused')

      const [d3] = s1.domain.submit({
        opId: 'p1-7-cancel-preserves-active-readers',
        workspace: repo,
        message: '取消时保护未静默读者工作树',
        channel: { surface: 'agy-cli', clientSessionId: 'win-p1-7' },
        tasks: [{ title: '取消保护现场', instructions: '改 src/app.ts', mode: 'write', role: 'worker', autoReview: true }],
      })
      await s1.runDispatchTick()
      const r3 = s1.domain.get(d3!.id)!
      const wt3 = s1.domain.store.getDoc<AllocatedWorktree>('worktree', d3!.id)!
      commitFile(wt3.worktreePath, 'src/app.ts', 'export const a = 30\nexport const b = 2\n', 'feat: d3')
      agy1.markExited(r3.assignmentId!)
      await s1.domain.verifyAndComplete(d3!.id, {
        assignmentId: r3.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交 d3',
        accepted: true,
      }, { 'agy-cli': agy1, 'codex-app-server': codex1 })
      await s1.runDispatchTick()
      s1.domain.control({ opId: 'cancel-d3-mid-review', id: d3!.id, action: 'cancel' })
      assert.equal(s1.domain.get(d3!.id)?.status, 'cancelled')
      assert.ok(s1.domain.store.getDoc('auto_review_protection', d3!.id), '读者尚未静默前必须保留 auto_review_protection')
      assert.equal(existsSync(wt3.worktreePath), true, '进入复核现场的取消工单禁止自动回收工作树')
      assert.equal(s1.domain.store.getDoc('ticket_review', d3!.id), undefined, '父单取消作废批次时不得误写 inconclusive ticket_review')
    } finally {
      await s1.stop()
    }

    const repo2 = initGitRepo(join(dir, 'repo-p1-7-ro'))
    const home2 = join(dir, 'home-p1-7-ro')
    const paths2 = resolvePaths({ homeDir: home2 })
    const agyNoRo = new RecordingAdapter('agy-cli', { canEnforceReadOnly: false })
    const codexOnly = new RecordingAdapter('codex-app-server')
    const memFallback = new RecordingAdapter('memory')
    const s2 = new CoordinatorServer({
      paths: paths2,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'codex-app-server': codexOnly, memory: memFallback },
      port: 0,
      watchdogIntervalMs: null,
    })
    await s2.start()
    try {
      const [dSingle] = s2.domain.submit({
        opId: 'single-pool-no-memory-leak',
        workspace: repo2,
        message: '仅注册 codex-app-server + memory 时不得误判 agy-cli 可用',
        channel: { surface: 'codex-cli', clientSessionId: 'win-s2' },
        tasks: [{ title: '单池不借用 memory', instructions: '改代码', mode: 'write', role: 'worker', autoReview: true }],
      })
      await s2.runDispatchTick()
      const rs = s2.domain.get(dSingle!.id)!
      const wts = s2.domain.store.getDoc<AllocatedWorktree>('worktree', dSingle!.id)!
      commitFile(wts.worktreePath, 'src/app.ts', 'export const single = true\n', 'feat: single')
      codexOnly.markExited(rs.assignmentId!)
      await s2.domain.verifyAndComplete(dSingle!.id, {
        assignmentId: rs.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交单池测试',
        accepted: true,
      }, { 'codex-app-server': codexOnly, memory: memFallback })
      const bSingle = s2.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(buildAutoReviewBatchKey(dSingle!.id, 1, 1)))!
      assert.deepEqual(bSingle.poolAllocations, ['codex-cli', 'codex-cli'], '存在命名适配器时不得用 memory 冒充缺席池')
    } finally {
      await s2.stop()
    }

    const repo3 = initGitRepo(join(dir, 'repo-p1-7-noro'))
    const home3 = join(dir, 'home-p1-7-noro')
    const paths3 = resolvePaths({ homeDir: home3 })
    const s3 = new CoordinatorServer({
      paths: paths3,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyNoRo },
      port: 0,
      watchdogIntervalMs: null,
    })
    await s3.start()
    try {
      const [dNoRo] = s3.domain.submit({
        opId: 'no-ro-enforcement',
        workspace: repo3,
        message: '宿主无法强制只读时拒启 Reviewer',
        channel: { surface: 'agy-cli', clientSessionId: 'win-s3' },
        tasks: [{ title: '无只读隔离拒启', instructions: '改代码', mode: 'write', role: 'worker', autoReview: true }],
      })
      await s3.runDispatchTick()
      const rn = s3.domain.get(dNoRo!.id)!
      const wtn = s3.domain.store.getDoc<AllocatedWorktree>('worktree', dNoRo!.id)!
      commitFile(wtn.worktreePath, 'src/app.ts', 'export const noRo = true\n', 'feat: noRo')
      agyNoRo.markExited(rn.assignmentId!)
      await s3.domain.verifyAndComplete(dNoRo!.id, {
        assignmentId: rn.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交无只读隔离测试',
        accepted: true,
      }, { 'agy-cli': agyNoRo })
      await s3.runDispatchTick()
      await s3.domain.processAutoReviewWork({ 'agy-cli': agyNoRo })
      const bNoRoKey = buildAutoReviewBatchKey(dNoRo!.id, 1, 1)
      const attNoRo = s3.domain.store.getDoc<AutoReviewAttentionMetaDoc>('auto_review_attention_meta', autoReviewAttentionId(bNoRoKey))
      assert.equal(attNoRo?.reasonCode, 'worktree_invalid', '宿主无法强制只读时必须拒绝启动并停驻 worktree_invalid')
    } finally {
      await s3.stop()
    }

    const transitive = analyzeBlockingFindings({
      currentFindings: [
        { reviewerTicketId: 'T-02', finding: { anchor: 'src/app.ts:1-3', side: 'new', action: 'modify', instruction: '意见 A', sourceRef: 'git:diff' } },
        { reviewerTicketId: 'T-03', finding: { anchor: 'src/app.ts:5-7', side: 'new', action: 'modify', instruction: '意见 C', sourceRef: 'git:diff' } },
        { reviewerTicketId: 'T-02', finding: { anchor: 'src/app.ts:3-5', side: 'new', action: 'modify', instruction: '意见 B', sourceRef: 'git:diff' } },
      ],
      snapshot: {
        batchKey: 'T-01:g1:r1',
        userGoal: 'goal',
        followRequirements: [],
        targetTicketId: 'T-01',
        targetGeneration: 1,
        requirementsVersion: 1,
        targetArtifactDigest: 'abc',
        baseCommit: '000',
        verifiedCommit: 'abc',
        files: ['src/app.ts'],
        unifiedDiff: '',
        diffTotalLength: 0,
        diffTruncated: false,
        diffPages: [''],
        workspaceInspection: { workspaceDir: repo, repoCommonDir: repo, branchName: 'main', baseCommit: '000', verifiedCommit: 'abc', dirty: false, dev: '1', ino: '1' },
        testsConfigured: false,
        expectedVerifyCommands: [],
        tests: [],
        sourceRefs: ['git:diff'],
        oldFileLineCounts: { 'src/app.ts': 7 },
        newFileLineCounts: { 'src/app.ts': 7 },
        diffHunks: {},
      },
      worktreePath: repo,
    })
    assert.equal(transitive.conflict, false)
    assert.equal(transitive.groups.length, 1, '三区间链式重叠 (1-3, 5-7, 3-5) 必须通过传递闭包合并为 1 组')
    assert.equal(transitive.groups[0]?.items.length, 3)

    const repoForge = initGitRepo(join(dir, 'repo-p1-7-forge'))
    const homeForge = join(dir, 'home-p1-7-forge')
    const pathsForge = resolvePaths({ homeDir: homeForge })
    const agyF = new RecordingAdapter('agy-cli')
    const codexF = new RecordingAdapter('codex-app-server')
    const forgeNotExec = new FakeForge()
    forgeNotExec.mode = 'crash_after_before_mutation'
    forgeNotExec.reconcileMode = 'not_executed'
    const sF = new CoordinatorServer({
      paths: pathsForge,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyF, 'codex-app-server': codexF },
      forge: forgeNotExec,
      port: 0,
      watchdogIntervalMs: null,
    })
    await sF.start()
    let devFId = ''
    try {
      const [dF] = sF.domain.submit({
        opId: 'forge-not-executed',
        workspace: repoForge,
        message: '远端确认未执行后重试一次',
        channel: { surface: 'agy-cli', clientSessionId: 'win-sf' },
        tasks: [{ title: '未执行重试', instructions: '改代码', mode: 'write', role: 'worker', gitDeliveryMode: 'push_pr', autoReview: true }],
      })
      devFId = dF!.id
      await sF.runDispatchTick()
      const rf = sF.domain.get(devFId)!
      const wtf = sF.domain.store.getDoc<AllocatedWorktree>('worktree', devFId)!
      commitFile(wtf.worktreePath, 'src/app.ts', 'export const retryOnce = true\n', 'feat: retryOnce')
      agyF.markExited(rf.assignmentId!)
      await sF.domain.verifyAndComplete(devFId, {
        assignmentId: rf.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交远端重试测试',
        accepted: true,
      }, { 'agy-cli': agyF, 'codex-app-server': codexF })
      await sF.runDispatchTick()
      const bfKey = buildAutoReviewBatchKey(devFId, 1, 1)
      const bf = sF.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(bfKey))!
      const snapF = sF.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', bf.snapshotId)!
      const fr0 = sF.domain.get(bf.requiredReviewerTicketIds[0]!)!
      const fr1 = sF.domain.get(bf.requiredReviewerTicketIds[1]!)!
      agyF.markExited(fr0.assignmentId!)
      codexF.markExited(fr1.assignmentId!)
      await sF.domain.verifyAndComplete(fr0.id, {
        assignmentId: fr0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '通过 0',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(bf, snapF),
      }, { 'agy-cli': agyF, 'codex-app-server': codexF })
      await sF.domain.verifyAndComplete(fr1.id, {
        assignmentId: fr1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '通过 1',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(bf, snapF),
      }, { 'agy-cli': agyF, 'codex-app-server': codexF })
      assert.equal(forgeNotExec.deliverCount, 1)
      const sfDoc = sF.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(bfKey))!
      sF.domain.store.saveDoc('review_settlement', sfDoc.id, { ...sfDoc, status: 'in_flight', completedAt: null, attentionId: null, blockedReason: null })
      const pf = sF.domain.store.getTicketIndex(devFId)!
      sF.domain.store.updateTicketIndex({ ...pf, status: 'verifying', waitReason: '模拟崩溃中断于远端交付前' })
    } finally {
      await sF.stop()
    }
    forgeNotExec.mode = 'ok'
    forgeNotExec.reconcileMode = 'not_executed'
    const sFRestart = new CoordinatorServer({
      paths: pathsForge,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyF, 'codex-app-server': codexF },
      forge: forgeNotExec,
      port: 0,
      watchdogIntervalMs: null,
    })
    await sFRestart.start()
    try {
      assert.equal(forgeNotExec.reconcileCount, 1)
      assert.equal(forgeNotExec.deliverCount, 2, '实况确认远端未执行时才允许安全重试一次')
      assert.equal(sFRestart.domain.get(devFId)?.status, 'completed')
    } finally {
      await sFRestart.stop()
    }

    const repoTrunc = initGitRepo(join(dir, 'repo-p1-7-trunc'))
    const homeTrunc = join(dir, 'home-p1-7-trunc')
    const pathsTrunc = resolvePaths({ homeDir: homeTrunc })
    const agyT = new RecordingAdapter('agy-cli')
    const codexT = new RecordingAdapter('codex-app-server')
    const sT = new CoordinatorServer({
      paths: pathsTrunc,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyT, 'codex-app-server': codexT },
      port: 0,
      watchdogIntervalMs: null,
    })
    const portT = await sT.start()
    try {
      const [dT] = sT.domain.submit({
        opId: 'trunc-unread-reject',
        workspace: repoTrunc,
        message: '未读全分页禁止自动批准',
        channel: { surface: 'agy-cli', clientSessionId: 'win-trunc' },
        tasks: [{ title: '未读全分页禁批', instructions: '写大文件', mode: 'write', role: 'worker', autoReview: true }],
      })
      await sT.runDispatchTick()
      const rt = sT.domain.get(dT!.id)!
      const wtt = sT.domain.store.getDoc<AllocatedWorktree>('worktree', dT!.id)!
      const hugeBody = Array.from({ length: 650 }, (_, idx) => `export const k_${idx} = "${'y'.repeat(42)}"`).join('\n') + '\n'
      commitFile(wtt.worktreePath, 'src/huge.ts', hugeBody, 'feat: huge diff')
      agyT.markExited(rt.assignmentId!)
      await sT.domain.verifyAndComplete(dT!.id, {
        assignmentId: rt.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '完成大 diff',
        accepted: true,
      }, { 'agy-cli': agyT, 'codex-app-server': codexT })
      await sT.runDispatchTick()
      const btKey = buildAutoReviewBatchKey(dT!.id, 1, 1)
      const bt = sT.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(btKey))!
      const snapT = sT.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', bt.snapshotId)!
      assert.equal(snapT.diffTruncated, true)
      const tr0 = sT.domain.get(bt.requiredReviewerTicketIds[0]!)!
      agyT.markExited(tr0.assignmentId!)
      const unreadRep = await callWorkerMcp(portT, readWorkerToken(sT, tr0.id, tr0.assignmentId!, tr0.generation), 'sa_worker_report', {
        summary: '未读第二页直接批准',
        accepted: true,
        requirementsVersion: 1,
        reviewVerdict: buildValidReviewVerdict(bt, snapT),
      })
      assert.equal(unreadRep.error, undefined)
      const unreadAtt = sT.domain.store.getDoc<AutoReviewAttentionMetaDoc>('auto_review_attention_meta', autoReviewAttentionId(btKey))!
      assert.equal(unreadAtt.reasonCode, 'missing_evidence')
      assert.match(unreadAtt.reason, /尚未读完全部分页/)
    } finally {
      await sT.stop()
    }
  })
})

test('P1-8 二审补修全量回归：全子态暂停恢复、全员停止、断裂账本、伪造证据锚点、显式只读门禁、换代句柄回收与真实 ForgeChannel 分步恢复', async () => {
  await withTempDir(async dir => {
    const repoEv = initGitRepo(join(dir, 'repo-p1-8-ev'), {
      'src/app.ts': 'export const ok = 1\nexport const val = 2\n',
    })
    const homeEv = join(dir, 'home-p1-8-ev')
    const agyEv = new RecordingAdapter('agy-cli')
    const codexEv = new RecordingAdapter('codex-app-server')
    const sEv = new CoordinatorServer({
      paths: resolvePaths({ homeDir: homeEv }),
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyEv, 'codex-app-server': codexEv },
      port: 0,
      watchdogIntervalMs: null,
    })
    const portEv = await sEv.start()
    try {
      const [dEv] = sEv.domain.submit({
        opId: 'p1-8-evidence-mismatch',
        workspace: repoEv,
        message: '伪造证据锚点拒绝',
        channel: { surface: 'agy-cli', clientSessionId: 'win-ev' },
        tasks: [{ title: '伪造证据锚点', instructions: '修改 src/app.ts', mode: 'write', role: 'worker', autoReview: true }],
      })
      await sEv.runDispatchTick()
      const rEv = sEv.domain.get(dEv!.id)!
      const wtEv = sEv.domain.store.getDoc<AllocatedWorktree>('worktree', dEv!.id)!
      commitFile(wtEv.worktreePath, 'src/app.ts', 'export const ok = 2\nexport const val = 2\n', 'feat: update app')
      agyEv.markExited(rEv.assignmentId!)
      await sEv.domain.verifyAndComplete(dEv!.id, {
        assignmentId: rEv.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交修改',
        accepted: true,
      }, { 'agy-cli': agyEv, 'codex-app-server': codexEv })
      await sEv.runDispatchTick()
      const bEvKey = buildAutoReviewBatchKey(dEv!.id, 1, 1)
      const bEv = sEv.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(bEvKey))!
      const snapEv = sEv.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', bEv.snapshotId)!
      const evR0 = sEv.domain.get(bEv.requiredReviewerTicketIds[0]!)!
      agyEv.markExited(evR0.assignmentId!)
      const badEvRep = await callWorkerMcp(portEv, readWorkerToken(sEv, evR0.id, evR0.assignmentId!, evR0.generation), 'sa_worker_report', {
        summary: '试图引用不存在行号',
        accepted: true,
        requirementsVersion: 1,
        reviewVerdict: buildValidReviewVerdict(bEv, snapEv, {
          evidence: [
            { anchor: 'missing.ts:900-901', side: 'new', claim: '不存在的文件行号', sourceRef: 'git:file:src/app.ts' },
            { anchor: 'src/app.ts', claim: '检查工作树', sourceRef: 'workspace:inspection' },
          ],
        }),
      })
      assert.equal(badEvRep.error, undefined)
      const bEvAfter = sEv.domain.store.getDoc<ReviewBatchDoc>('review_batch', bEv.id)!
      assert.equal(Object.keys(bEvAfter.validResultsByReviewer).length, 0, '伪造锚点不得计入有效票')
      const attEv = sEv.domain.store.getDoc<AutoReviewAttentionMetaDoc>('auto_review_attention_meta', autoReviewAttentionId(bEvKey))!
      assert.equal(attEv.reasonCode, 'missing_evidence')
      assert.match(attEv.reason, /不匹配|不存在|超出/)

      const pausedWhileAtt = sEv.domain.control({ opId: 'pause-preserve-att', id: dEv!.id, action: 'pause' })
      assert.equal(pausedWhileAtt.status, 'paused')
      assert.equal(sEv.domain.store.getAttention(attEv.attentionId)?.status, 'pending', 'pause 不得销毁未决 auto-review-attention')
      const resumedAtt = sEv.domain.control({ opId: 'resume-keep-att', id: dEv!.id, action: 'resume' })
      assert.equal(resumedAtt.status, 'paused')
      assert.equal(sEv.domain.store.getAttention(attEv.attentionId)?.status, 'pending')

      const oldDevHandleBefore = sEv.domain.store.getWorkerHandle(rEv.assignmentId!)!
      const oldDevTokenPath = join(sEv.paths.workerTokenDir, `${dEv!.id}-${oldDevHandleBefore.assignmentId}-g${oldDevHandleBefore.generation}.token`)
      const approved = sEv.domain.resolveAttention({
        opId: 'approve-with-reply-p1-8',
        attentionId: attEv.attentionId,
        allow: true,
        reply: '按新要求补充测试并重新提交',
        callerChannel: { surface: 'agy-cli', clientSessionId: 'win-ev' },
        expectedRevision: sEv.domain.store.foregroundRevision(dEv!.id),
      })
      assert.equal(approved.status, 'queued')
      const oldDevHandleAfter = sEv.domain.store.getWorkerHandle(oldDevHandleBefore.assignmentId)!
      assert.equal(oldDevHandleAfter.status, 'stopped')
      assert.ok(oldDevHandleAfter.endedAt)
      assert.equal(existsSync(oldDevTokenPath), false, 'resolveAttention(allow=true) 换代后必须回收旧代 Worker Token')
    } finally {
      await sEv.stop()
    }

    const repoRo = initGitRepo(join(dir, 'repo-p1-8-ro'))
    const roUnknownAdapter: HostWorkerAdapter = {
      adapter: 'agy-cli',
      capabilities: {
        canSteerInFlight: false,
        canDeliverWhenIdle: true,
        canStopHard: true,
        canResume: true,
        canCollectMissedResult: true,
        supportsAttentionBridge: true,
        isolation: 'process_group',
      },
      startAssignment: async () => { throw new Error('不应启动未显式声明 canEnforceReadOnly 的适配器') },
      deliverInput: async () => ({ accepted: false, attemptId: 'none' }),
      requestStop: async () => {},
      confirmQuiescence: async () => ({ quiescent: true, unknown: false }),
    }
    const devAgyRo = new RecordingAdapter('agy-cli')
    const sRo = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home-p1-8-ro') }),
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': devAgyRo },
      port: 0,
      watchdogIntervalMs: null,
    })
    await sRo.start()
    try {
      const [dRo] = sRo.domain.submit({
        opId: 'p1-8-undefined-ro',
        workspace: repoRo,
        message: '未显式声明 canEnforceReadOnly 拒启',
        channel: { surface: 'agy-cli', clientSessionId: 'win-ro' },
        tasks: [{ title: '缺只读声明拒启', instructions: '改代码', mode: 'write', role: 'worker', autoReview: true }],
      })
      await sRo.runDispatchTick()
      const rRo = sRo.domain.get(dRo!.id)!
      const wtRo = sRo.domain.store.getDoc<AllocatedWorktree>('worktree', dRo!.id)!
      commitFile(wtRo.worktreePath, 'src/app.ts', 'export const roCheck = true\n', 'feat: ro check')
      devAgyRo.markExited(rRo.assignmentId!)
      await sRo.domain.verifyAndComplete(dRo!.id, {
        assignmentId: rRo.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交',
        accepted: true,
      }, { 'agy-cli': devAgyRo })
      await sRo.domain.dispatchLaunches({ 'agy-cli': roUnknownAdapter })
      await sRo.domain.processAutoReviewWork({ 'agy-cli': roUnknownAdapter })
      const attRo = sRo.domain.store.getDoc<AutoReviewAttentionMetaDoc>('auto_review_attention_meta', autoReviewAttentionId(buildAutoReviewBatchKey(dRo!.id, 1, 1)))
      assert.equal(attRo?.reasonCode, 'worktree_invalid', 'canEnforceReadOnly 为 undefined 时即使 isolation=process_group 也必须拒绝启动')
    } finally {
      await sRo.stop()
    }

    const repoStop = initGitRepo(join(dir, 'repo-p1-8-stop'))
    const stopCalls: string[] = []
    let releaseStuck = false
    const makeStopTrackingAdapter = (kind: WorkerHandle['adapter'], stickFirst: boolean): HostWorkerAdapter => {
      const inner = new RecordingAdapter(kind)
      return {
        adapter: kind,
        capabilities: inner.capabilities,
        startAssignment: (ctx, rm) => inner.startAssignment(ctx, rm),
        deliverInput: (h, b) => inner.deliverInput(h, b),
        requestStop: async (h, r) => {
          stopCalls.push(h.assignmentId)
          await inner.requestStop(h, r)
        },
        confirmQuiescence: async h => {
          if (stickFirst && !releaseStuck) return { quiescent: false, unknown: true, reason: '模拟首个 Reviewer 停机超时' }
          return { quiescent: true, unknown: false }
        },
      }
    }
    const agyStop = makeStopTrackingAdapter('agy-cli', true)
    const codexStop = makeStopTrackingAdapter('codex-app-server', false)
    const sStop = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home-p1-8-stop') }),
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyStop, 'codex-app-server': codexStop },
      port: 0,
      watchdogIntervalMs: null,
    })
    await sStop.start()
    try {
      const [dStop] = sStop.domain.submit({
        opId: 'p1-8-stop-all-reviewers',
        workspace: repoStop,
        message: '验证全员停止不早退',
        channel: { surface: 'agy-cli', clientSessionId: 'win-stop' },
        tasks: [{ title: '全员停止核验', instructions: '改代码', mode: 'write', role: 'worker', autoReview: true }],
      })
      releaseStuck = true
      await sStop.runDispatchTick()
      const rStop = sStop.domain.get(dStop!.id)!
      const wtStop = sStop.domain.store.getDoc<AllocatedWorktree>('worktree', dStop!.id)!
      commitFile(wtStop.worktreePath, 'src/app.ts', 'export const stopAll = true\n', 'feat: stopAll')
      await sStop.domain.verifyAndComplete(dStop!.id, {
        assignmentId: rStop.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交',
        accepted: true,
      }, { 'agy-cli': agyStop, 'codex-app-server': codexStop })
      await sStop.runDispatchTick()
      const bStopKey = buildAutoReviewBatchKey(dStop!.id, 1, 1)
      const bStop = sStop.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(bStopKey))!
      const snapStop = sStop.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', bStop.snapshotId)!
      const sr0 = sStop.domain.get(bStop.requiredReviewerTicketIds[0]!)!
      const sr1 = sStop.domain.get(bStop.requiredReviewerTicketIds[1]!)!
      releaseStuck = false
      stopCalls.length = 0
      sStop.domain.recordAutoReviewInvalidEvent(bStop.id, sr0.id, 'rejected', '触发人工收尾并停止全员')
      await sStop.domain.processAutoReviewWork({ 'agy-cli': agyStop, 'codex-app-server': codexStop })
      assert.ok(stopCalls.includes(sr0.assignmentId!), '必须请求停止首个 Reviewer')
      assert.ok(stopCalls.includes(sr1.assignmentId!), '首个未静默时不得早退，必须继续请求停止其余 Reviewer')
      const setInFlight = sStop.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(bStopKey))!
      assert.equal(setInFlight.status, 'in_flight', '仍有未确认静默 Reviewer 时禁止将收尾标为 done')
      assert.ok((setInFlight.unstoppedReviewerIds?.length ?? 0) > 0)
      releaseStuck = true
      await sStop.domain.processAutoReviewWork({ 'agy-cli': agyStop, 'codex-app-server': codexStop })
      const setDone = sStop.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(bStopKey))!
      assert.equal(setDone.status, 'done')
      assert.equal(setDone.unstoppedReviewerIds?.length ?? 0, 0)
      assert.ok(snapStop.verifiedCommit)
    } finally {
      await sStop.stop()
    }

    const repoFrac = initGitRepo(join(dir, 'repo-p1-8-frac'))
    const agyFrac = new RecordingAdapter('agy-cli')
    const codexFrac = new RecordingAdapter('codex-app-server')
    const clockFrac = makeClock()
    const sFrac = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home-p1-8-frac') }),
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyFrac, 'codex-app-server': codexFrac },
      clock: clockFrac.now,
      clockMs: clockFrac.nowMs,
      port: 0,
      watchdogIntervalMs: null,
    })
    await sFrac.start()
    try {
      const [dFrac] = sFrac.domain.submit({
        opId: 'p1-8-fractured-ledger',
        workspace: repoFrac,
        message: '验证断裂账本脱困',
        channel: { surface: 'agy-cli', clientSessionId: 'win-frac' },
        tasks: [{ title: '断裂账本', instructions: '改代码', mode: 'write', role: 'worker', autoReview: true }],
      })
      await sFrac.runDispatchTick()
      const rFrac = sFrac.domain.get(dFrac!.id)!
      const wtFrac = sFrac.domain.store.getDoc<AllocatedWorktree>('worktree', dFrac!.id)!
      commitFile(wtFrac.worktreePath, 'src/app.ts', 'export const frac = true\n', 'feat: frac')
      agyFrac.markExited(rFrac.assignmentId!)
      await sFrac.domain.verifyAndComplete(dFrac!.id, {
        assignmentId: rFrac.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交',
        accepted: true,
      }, { 'agy-cli': agyFrac, 'codex-app-server': codexFrac })
      const bFracKey = buildAutoReviewBatchKey(dFrac!.id, 1, 1)
      const bFracId = reviewBatchDocId(bFracKey)
      const bFrac = sFrac.domain.store.getDoc<ReviewBatchDoc>('review_batch', bFracId)!
      sFrac.domain.store.deleteDoc('review_snapshot', bFrac.snapshotId)
      assert.equal(sFrac.domain.nextAutoReviewDeadlineMs(), null, '断裂批次不得继续触发 nextAutoReviewDeadlineMs 循环唤醒')
      await sFrac.domain.reconcileStartup({ 'agy-cli': agyFrac, 'codex-app-server': codexFrac })
      assert.equal(sFrac.domain.get(dFrac!.id)?.status, 'paused')
      assert.ok(sFrac.domain.store.getAttention(autoReviewAttentionId(bFracKey)))
    } finally {
      await sFrac.stop()
    }

    const repoStep = initGitRepo(join(dir, 'repo-p1-8-forge-step'))
    const bareRemote = join(dir, 'remote-p1-8.bare')
    git(['init', '--bare', '-b', 'main', bareRemote], dir)
    git(['remote', 'add', 'origin', 'https://github.com/test-org/test-repo.git'], repoStep)

    const countsFile = join(dir, 'forge-counts.json')
    const prsFile = join(dir, 'forge-prs.json')
    writeFileSync(countsFile, JSON.stringify({ push: 0, create: 0, merge: 0 }), 'utf8')
    writeFileSync(prsFile, JSON.stringify([]), 'utf8')
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    const shimsDir = join(dir, 'shims')
    mkdirSync(shimsDir, { recursive: true })
    writeFileSync(join(shimsDir, 'package.json'), '{"private":true,"type":"module"}\n', 'utf8')
    const gitShim = join(shimsDir, 'git-shim')
    writeFileSync(gitShim, [
      '#!/usr/bin/env node',
      "import { execFileSync } from 'node:child_process'",
      "import { readFileSync, writeFileSync } from 'node:fs'",
      `const REAL_GIT = ${JSON.stringify(realGit)}`,
      `const BARE = ${JSON.stringify(bareRemote)}`,
      `const COUNTS = ${JSON.stringify(countsFile)}`,
      'const args = process.argv.slice(2)',
      "if (args[0] === 'push') {",
      "  const c = JSON.parse(readFileSync(COUNTS, 'utf8')); c.push++; writeFileSync(COUNTS, JSON.stringify(c))",
      "  const rewritten = args.map(a => a === 'origin' ? BARE : a)",
      "  const out = execFileSync(REAL_GIT, rewritten, { encoding: 'utf8' })",
      '  process.stdout.write(out)',
      "  if (process.env.SA_TEST_CRASH_AFTER_PUSH === '1') { process.stderr.write('simulated crash after push\\n'); process.exit(42) }",
      '  process.exit(0)',
      '}',
      "if (args[0] === 'ls-remote') {",
      "  const rewritten = args.map(a => a === 'origin' ? BARE : a)",
      "  const out = execFileSync(REAL_GIT, rewritten, { encoding: 'utf8' })",
      '  process.stdout.write(out)',
      '  process.exit(0)',
      '}',
      "const out = execFileSync(REAL_GIT, args, { encoding: 'utf8' })",
      'process.stdout.write(out)',
      '',
    ].join('\n'), 'utf8')
    chmodSync(gitShim, 0o755)

    const ghShim = join(shimsDir, 'gh-shim')
    writeFileSync(ghShim, [
      '#!/usr/bin/env node',
      "import { readFileSync, writeFileSync } from 'node:fs'",
      `const COUNTS = ${JSON.stringify(countsFile)}`,
      `const PRS = ${JSON.stringify(prsFile)}`,
      'const args = process.argv.slice(2)',
      "const readPrs = () => JSON.parse(readFileSync(PRS, 'utf8'))",
      "const savePrs = list => writeFileSync(PRS, JSON.stringify(list))",
      "const bump = k => { const c = JSON.parse(readFileSync(COUNTS, 'utf8')); c[k]++; writeFileSync(COUNTS, JSON.stringify(c)) }",
      "if (args[0] === 'pr' && args[1] === 'list') {",
      '  process.stdout.write(JSON.stringify(readPrs()))',
      '  process.exit(0)',
      '}',
      "if (args[0] === 'pr' && args[1] === 'view') {",
      '  const num = Number(args[2])',
      '  const pr = readPrs().find(p => p.number === num)',
      "  if (!pr) { process.stderr.write('not found\\n'); process.exit(1) }",
      '  process.stdout.write(JSON.stringify(pr))',
      '  process.exit(0)',
      '}',
      "if (args[0] === 'pr' && args[1] === 'create') {",
      "  bump('create')",
      "  const head = args[args.indexOf('--head') + 1]",
      "  const base = args[args.indexOf('--base') + 1]",
      '  const list = readPrs()',
      '  const num = list.length + 1',
      "  const url = 'https://github.com/test-org/test-repo/pull/' + num",
      "  const headSha = process.env.SA_TEST_HEAD_SHA || ''",
      "  list.push({ number: num, url, baseRefName: base, headRefName: head, headRefOid: headSha, isCrossRepository: false, state: 'OPEN' })",
      '  savePrs(list)',
      '  process.stdout.write(url + "\\n")',
      "  if (process.env.SA_TEST_CRASH_AFTER_CREATE === '1') { process.stderr.write('simulated crash after create\\n'); process.exit(43) }",
      '  process.exit(0)',
      '}',
      "if (args[0] === 'pr' && args[1] === 'merge') {",
      "  bump('merge')",
      '  const num = Number(args[2])',
      '  const list = readPrs()',
      '  const pr = list.find(p => p.number === num)',
      "  if (!pr) { process.stderr.write('not found\\n'); process.exit(1) }",
      "  pr.state = 'MERGED'",
      '  savePrs(list)',
      '  process.stdout.write("merged\\n")',
      '  process.exit(0)',
      '}',
      "process.stderr.write('unexpected gh args: ' + args.join(' ') + '\\n')",
      'process.exit(2)',
      '',
    ].join('\n'), 'utf8')
    chmodSync(ghShim, 0o755)

    const homeForge1 = join(dir, 'home-p1-8-forge-1')
    const pathsF1 = resolvePaths({ homeDir: homeForge1 })
    const agyF1 = new RecordingAdapter('agy-cli')
    const codexF1 = new RecordingAdapter('codex-app-server')
    const realForgeEnv: NodeJS.ProcessEnv = { ...process.env, SA_TEST_CRASH_AFTER_PUSH: '1', SA_TEST_CRASH_AFTER_CREATE: '0' }
    const forge1 = new ForgeChannel({
      gitBin: gitShim,
      ghBin: ghShim,
      env: realForgeEnv,
      autoMergePolicy: { allowedRepoCommonDirs: [join(repoStep, '.git')] },
    })
    const sf1 = new CoordinatorServer({
      paths: pathsF1,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyF1, 'codex-app-server': codexF1 },
      forge: forge1,
      port: 0,
      watchdogIntervalMs: null,
    })
    await sf1.start()
    let devStepId = ''
    let headStepSha = ''
    try {
      const [dStep] = sf1.domain.submit({
        opId: 'p1-8-real-forge-push-breakpoint',
        workspace: repoStep,
        message: '真实 ForgeChannel push 后断电恢复',
        channel: { surface: 'agy-cli', clientSessionId: 'win-fs1' },
        tasks: [{ title: 'push 断点恢复', instructions: '改代码', mode: 'write', role: 'worker', gitDeliveryMode: 'auto_merge_authorized', autoReview: true }],
      })
      devStepId = dStep!.id
      await sf1.runDispatchTick()
      const rs = sf1.domain.get(devStepId)!
      const wts = sf1.domain.store.getDoc<AllocatedWorktree>('worktree', devStepId)!
      headStepSha = commitFile(wts.worktreePath, 'src/app.ts', 'export const realForge = 1\n', 'feat: real forge')
      realForgeEnv.SA_TEST_HEAD_SHA = headStepSha
      agyF1.markExited(rs.assignmentId!)
      await sf1.domain.verifyAndComplete(devStepId, {
        assignmentId: rs.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交真实 ForgeChannel 断点测试',
        accepted: true,
      }, { 'agy-cli': agyF1, 'codex-app-server': codexF1 })
      await sf1.runDispatchTick()
      const bF1Key = buildAutoReviewBatchKey(devStepId, 1, 1)
      const bF1 = sf1.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(bF1Key))!
      const snapF1 = sf1.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', bF1.snapshotId)!
      const r0 = sf1.domain.get(bF1.requiredReviewerTicketIds[0]!)!
      const r1 = sf1.domain.get(bF1.requiredReviewerTicketIds[1]!)!
      agyF1.markExited(r0.assignmentId!)
      codexF1.markExited(r1.assignmentId!)
      await sf1.domain.verifyAndComplete(r0.id, {
        assignmentId: r0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '通过 0',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(bF1, snapF1),
      }, { 'agy-cli': agyF1, 'codex-app-server': codexF1 })
      await sf1.domain.verifyAndComplete(r1.id, {
        assignmentId: r1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '通过 1',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(bF1, snapF1),
      }, { 'agy-cli': agyF1, 'codex-app-server': codexF1 })
      const countsAfterPush = JSON.parse(readFileSync(countsFile, 'utf8')) as { push: number; create: number; merge: number }
      assert.deepEqual(countsAfterPush, { push: 1, create: 0, merge: 0 })
      const setF1 = sf1.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(bF1Key))!
      sf1.domain.store.saveDoc('review_settlement', setF1.id, { ...setF1, status: 'in_flight', completedAt: null, attentionId: null, blockedReason: null })
      const pF1 = sf1.domain.store.getTicketIndex(devStepId)!
      sf1.domain.store.updateTicketIndex({ ...pF1, status: 'verifying' })
    } finally {
      await sf1.stop()
    }

    const forge2 = new ForgeChannel({
      gitBin: gitShim,
      ghBin: ghShim,
      env: { ...process.env, SA_TEST_CRASH_AFTER_PUSH: '0', SA_TEST_CRASH_AFTER_CREATE: '1', SA_TEST_HEAD_SHA: headStepSha },
      autoMergePolicy: { allowedRepoCommonDirs: [join(repoStep, '.git')] },
    })
    const sf2 = new CoordinatorServer({
      paths: pathsF1,
      settings: makeP1Settings({
        maxWorkers: 4,
        verification: { [repoStep]: [[process.execPath, '-e', 'process.exit(99)']] },
      }),
      adapters: { 'agy-cli': agyF1, 'codex-app-server': codexF1 },
      forge: forge2,
      port: 0,
      watchdogIntervalMs: null,
    })
    await sf2.start()
    try {
      const countsAfterCreateCrash = JSON.parse(readFileSync(countsFile, 'utf8')) as { push: number; create: number; merge: number }
      assert.deepEqual(countsAfterCreateCrash, { push: 1, create: 1, merge: 0 }, 'push 断点恢复即使当前验收配置变更也必须跳过重推并只建 1 次 PR')
      const bF1Key = buildAutoReviewBatchKey(devStepId, 1, 1)
      const setF2 = sf2.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(bF1Key))!
      sf2.domain.store.saveDoc('review_settlement', setF2.id, { ...setF2, status: 'in_flight', completedAt: null, attentionId: null, blockedReason: null })
      const pF2 = sf2.domain.store.getTicketIndex(devStepId)!
      sf2.domain.store.updateTicketIndex({ ...pF2, status: 'verifying' })
    } finally {
      await sf2.stop()
    }

    const forge3 = new ForgeChannel({
      gitBin: gitShim,
      ghBin: ghShim,
      env: { ...process.env, SA_TEST_CRASH_AFTER_PUSH: '0', SA_TEST_CRASH_AFTER_CREATE: '0', SA_TEST_HEAD_SHA: headStepSha },
      autoMergePolicy: { allowedRepoCommonDirs: [join(repoStep, '.git')] },
    })
    const sf3 = new CoordinatorServer({
      paths: pathsF1,
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyF1, 'codex-app-server': codexF1 },
      forge: forge3,
      port: 0,
      watchdogIntervalMs: null,
    })
    await sf3.start()
    try {
      const countsFinal = JSON.parse(readFileSync(countsFile, 'utf8')) as { push: number; create: number; merge: number }
      assert.deepEqual(countsFinal, { push: 1, create: 1, merge: 1 }, 'create_pr 断点恢复必须零重推零重建 PR，仅合并 1 次')
      assert.equal(sf3.domain.get(devStepId)?.status, 'completed')
    } finally {
      await sf3.stop()
    }

    const repoPendingGate = initGitRepo(join(dir, 'repo-p1-8-pending-gate'))
    const agyPg = new RecordingAdapter('agy-cli')
    const codexPg = new RecordingAdapter('codex-app-server')
    const fakeForgePg = new FakeForge()
    const sPg = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home-p1-8-pending-gate') }),
      settings: makeP1Settings({ maxWorkers: 4 }),
      adapters: { 'agy-cli': agyPg, 'codex-app-server': codexPg },
      forge: fakeForgePg,
      port: 0,
      watchdogIntervalMs: null,
    })
    await sPg.start()
    try {
      const [dPg] = sPg.domain.submit({
        opId: 'p1-8-deliver-paused-after-remote',
        workspace: repoPendingGate,
        message: '验证远端成功后本地暂停恢复零重复推送',
        channel: { surface: 'agy-cli', clientSessionId: 'win-pg' },
        tasks: [{ title: '交付收尾暂停恢复', instructions: '改代码', mode: 'write', role: 'worker', gitDeliveryMode: 'push_pr', autoReview: true }],
      })
      await sPg.runDispatchTick()
      const rPg = sPg.domain.get(dPg!.id)!
      const wtPg = sPg.domain.store.getDoc<AllocatedWorktree>('worktree', dPg!.id)!
      commitFile(wtPg.worktreePath, 'src/app.ts', 'export const pg = true\n', 'feat: pg')
      agyPg.markExited(rPg.assignmentId!)
      await sPg.domain.verifyAndComplete(dPg!.id, {
        assignmentId: rPg.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '提交',
        accepted: true,
      }, { 'agy-cli': agyPg, 'codex-app-server': codexPg })
      await sPg.runDispatchTick()
      const bPgKey = buildAutoReviewBatchKey(dPg!.id, 1, 1)
      const bPg = sPg.domain.store.getDoc<ReviewBatchDoc>('review_batch', reviewBatchDocId(bPgKey))!
      const snapPg = sPg.domain.store.getDoc<ReviewInputSnapshot>('review_snapshot', bPg.snapshotId)!
      const pgr0 = sPg.domain.get(bPg.requiredReviewerTicketIds[0]!)!
      const pgr1 = sPg.domain.get(bPg.requiredReviewerTicketIds[1]!)!
      agyPg.markExited(pgr0.assignmentId!)
      codexPg.markExited(pgr1.assignmentId!)
      await sPg.domain.verifyAndComplete(pgr0.id, {
        assignmentId: pgr0.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '通过 0',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(bPg, snapPg),
      }, { 'agy-cli': agyPg, 'codex-app-server': codexPg })
      fakeForgePg.onBeforeReturn = () => {
        sPg.domain.control({ opId: 'pause-right-after-remote-ok', id: dPg!.id, action: 'pause' })
      }
      await sPg.domain.verifyAndComplete(pgr1.id, {
        assignmentId: pgr1.assignmentId!,
        generation: 1,
        requirementsVersion: 1,
        summary: '通过 1',
        accepted: true,
        reviewVerdict: buildValidReviewVerdict(bPg, snapPg),
      }, { 'agy-cli': agyPg, 'codex-app-server': codexPg })
      assert.equal(fakeForgePg.deliverCount, 1)
      assert.equal(sPg.domain.get(dPg!.id)?.status, 'paused', '远端返回前暂停必须停留在 paused，不得强行完成')
      const setPg = sPg.domain.store.getDoc<ReviewSettlementDoc>('review_settlement', reviewSettlementDocId(bPgKey))!
      assert.equal(setPg.status, 'in_flight')
      assert.equal(setPg.pendingFinalGate?.passed, true, '暂停时必须保留已返回的远端验收结果 pendingFinalGate')
      assert.ok(setPg.remoteIntent?.receipt)
      const resumedPg = sPg.domain.control({ opId: 'resume-deliver-pending-gate', id: dPg!.id, action: 'resume' })
      assert.equal(resumedPg.status, 'verifying')
      await sPg.domain.processAutoReviewWork({ 'agy-cli': agyPg, 'codex-app-server': codexPg })
      assert.equal(sPg.domain.get(dPg!.id)?.status, 'completed')
      assert.equal(fakeForgePg.deliverCount, 1, '恢复 pendingFinalGate 交付裁决严禁重复推送或重复建 PR')
    } finally {
      await sPg.stop()
    }
  })
})
