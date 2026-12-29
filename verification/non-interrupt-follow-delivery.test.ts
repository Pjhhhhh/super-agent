/** @author Pjh */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import type {
  DeliveryAck,
  ExecutorCapabilities,
  HostWorkerAdapter,
  LaunchContext,
  QuiescenceState,
  RoleModel,
  WorkerAsyncEvent,
  WorkerHandle,
  WorkerInput,
} from '../src/contracts.ts'
import { DEFAULT_FEATURE_FLAGS } from '../src/features.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { buildResidentRouterTools } from '../src/http/tool-schemas.ts'
import { ensurePaths, resolvePaths } from '../src/paths.ts'
import { buildResidentRouterPrompt } from '../src/router/helpers.ts'

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(repoDir, 'orders.csv'), 'id,color,amount\n1,red,10\n', 'utf8')
  git('add', 'orders.csv')
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', 'init')
  return realpathSync(repoDir)
}

async function createMcpSession(url: string, token: string): Promise<string> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't333-test', version: '1.0.0' } },
    }),
  })
  assert.equal(resp.status, 200)
  const sid = resp.headers.get('mcp-session-id') ?? ''
  assert.ok(sid, 'missing mcp-session-id')
  return sid
}

async function callMcpJson(
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
  sessionId?: string,
) {
  const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.equal(resp.status, 200)
  return await resp.json() as {
    result?: {
      structuredContent?: Record<string, unknown>
      content?: Array<{ type?: string; text: string }>
    }
    error?: { code?: number; message: string }
  }
}

function firstTicketId(res: { result?: { structuredContent?: Record<string, unknown> } }): string {
  const list = res.result?.structuredContent?.tickets
  assert.ok(Array.isArray(list) && list.length > 0)
  return String((list[0] as Record<string, unknown>).id)
}

function writeFakeAgyScript(scriptPath: string, logPath: string, endTurnFlagPath: string): void {
  writeFileSync(scriptPath, [
    '#!/usr/bin/env node',
    'import readline from "node:readline"',
    'import { appendFileSync, existsSync, unlinkSync } from "node:fs"',
    `const logPath = ${JSON.stringify(logPath)}`,
    `const endTurnFlag = ${JSON.stringify(endTurnFlagPath)}`,
    'const rl = readline.createInterface({ input: process.stdin })',
    'let promptId = null',
    'const record = obj => appendFileSync(logPath, JSON.stringify(obj) + "\\n")',
    'const timer = setInterval(() => {',
    '  if (promptId !== null && existsSync(endTurnFlag)) {',
    '    try { unlinkSync(endTurnFlag) } catch {}',
    '    const id = promptId; promptId = null',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }) + "\\n")',
    '  }',
    '}, 15)',
    'timer.unref()',
    'rl.on("line", line => {',
    '  if (!line.trim()) return',
    '  const msg = JSON.parse(line)',
    '  record({ method: msg.method ?? null, id: msg.id ?? null, promptText: msg.params?.prompt?.[0]?.text ?? null })',
    '  if (msg.method === "initialize") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n")',
    '  } else if (msg.method === "session/new") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-t333-1" } }) + "\\n")',
    '  } else if (msg.method === "session/prompt") {',
    '    promptId = msg.id',
    '  } else if (msg.method === "session/cancel" && promptId !== null) {',
    '    const id = promptId; promptId = null',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }) + "\\n")',
    '  }',
    '})',
    'rl.on("close", () => { clearInterval(timer); process.exit(0) })',
  ].join('\n'), 'utf8')
  chmodSync(scriptPath, 0o755)
}

function readJsonl(filePath: string): Array<{ method: string | null; id: number | null; promptText: string | null }> {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { method: string | null; id: number | null; promptText: string | null })
}

async function waitFor(predicate: () => boolean, timeoutMs: number, message: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(message)
}

const FAKE_CAPS: ExecutorCapabilities = {
  canSteerInFlight: false,
  canDeliverWhenIdle: true,
  canStopHard: true,
  canResume: false,
  canCollectMissedResult: false,
  supportsAttentionBridge: false,
  isolation: 'process_group',
}

test('interrupt=false 在当前轮 end_turn 空闲后立即无损投递，不被 15s 退避卡住且不发 session/cancel', async () => {
  const root = makeTempDir('sa-t333-idle-')
  const repoDir = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  ensurePaths(paths)
  const fakeBin = join(root, 'fake-agy.mjs')
  const logPath = join(root, 'rpc.jsonl')
  const endTurnFlag = join(root, 'end-turn.flag')
  writeFakeAgyScript(fakeBin, logPath, endTurnFlag)

  const adapter = new AgyCliAdapter({
    paths,
    agyBin: fakeBin,
    baseArgs: [],
    idleKeepAliveMs: 30_000,
    useSeatbelt: false,
    seatbeltFeatureEnabled: false,
  })
  const coord = new CoordinatorServer({ paths, port: 0, adapters: { 'agy-cli': adapter } })
  const port = await coord.start()
  try {
    const mcpUrl = `http://127.0.0.1:${port}/mcp`
    const sid = await createMcpSession(mcpUrl, coord.authToken)
    const submitted = await callMcpJson(mcpUrl, coord.authToken, 'sa_submit', {
      workspace: repoDir,
      surface: 'agy-app',
      clientSessionId: 'win-t333-idle',
      message: '写汇总脚本 summarize.mjs',
      tasks: [{ title: '编写 summarize.mjs', instructions: '创建 summarize.mjs', mode: 'live_read', role: 'worker' }],
    }, sid)
    const ticketId = firstTicketId(submitted)
    await coord.supervisor.runDispatchTick()
    await waitFor(
      () => readJsonl(logPath).filter(entry => entry.method === 'session/prompt').length === 1,
      2_000,
      '首轮 session/prompt 未发出',
    )

    const followRes = await callMcpJson(mcpUrl, coord.authToken, 'sa_follow', {
      id: ticketId,
      surface: 'agy-app',
      clientSessionId: 'win-t333-idle',
      text: '补充 averageAmount 字段',
      interrupt: false,
    }, sid)
    assert.equal(followRes.error, undefined)

    // Wait so pre-idle dispatchDeliveries runs and arms deferredInputUntilMs (15s backoff).
    await new Promise(resolve => setTimeout(resolve, 120))
    const preIdleEntries = readJsonl(logPath)
    assert.equal(
      preIdleEntries.some(entry => entry.method === 'session/cancel'),
      false,
      'interrupt=false 严禁发送 session/cancel',
    )

    // Now finish Turn 1 cleanly; Turn 2 must arrive well before the 15s backoff window.
    const tIdle = Date.now()
    writeFileSync(endTurnFlag, '1', 'utf8')
    await waitFor(
      () => readJsonl(logPath).filter(entry => entry.method === 'session/prompt').length === 2,
      1_500,
      'end_turn 空闲后 1.5s 内未立即投递 interrupt=false 追加要求（疑被 deferredInputUntilMs 15s 退避卡住）',
    )
    const elapsedMs = Date.now() - tIdle
    assert.ok(elapsedMs < 1_500, `投递耗时过长: ${elapsedMs}ms`)
    const entries = readJsonl(logPath)
    assert.equal(entries.some(entry => entry.method === 'session/cancel'), false, '全程严禁发送 session/cancel')
    const secondPrompt = entries.filter(entry => entry.method === 'session/prompt')[1]!
    assert.ok(secondPrompt.promptText?.includes('requirementsVersion=2'), '第二轮应携带 requirementsVersion=2')
    assert.ok(secondPrompt.promptText?.includes('补充 averageAmount 字段'), '第二轮应携带追加要求正文')
  } finally {
    adapter.close()
    await coord.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('idle 在前一次 probeQuiescenceOnce 未完成时到达，仍须在完成后立即重试投递不漏单', async () => {
  const root = makeTempDir('sa-t333-race-')
  const repoDir = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  ensurePaths(paths)

  let emitAsync: ((ev: WorkerAsyncEvent) => void) | undefined
  let deliveryCalls = 0
  let probeStartedResolve!: () => void
  const probeStarted = new Promise<void>(resolve => { probeStartedResolve = resolve })
  let releaseProbe!: () => void
  const probeGate = new Promise<void>(resolve => { releaseProbe = resolve })
  let activeCtx: LaunchContext | undefined

  const racingAdapter: HostWorkerAdapter = {
    adapter: 'agy-cli',
    capabilities: FAKE_CAPS,
    setAsyncEventCallback(cb) { emitAsync = cb },
    async startAssignment(ctx: LaunchContext, _roleModel: RoleModel): Promise<WorkerHandle> {
      activeCtx = ctx
      return {
        adapter: 'agy-cli',
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        hostSessionId: `sess-race-${ctx.generation}`,
        hostTurnId: 'turn-1-1',
      }
    },
    async deliverInput(_handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
      deliveryCalls += 1
      const attemptId = batch[0]?.attemptId ?? 'noop'
      if (deliveryCalls === 1) {
        return { attemptId, accepted: false, unavailable: false, reason: '执行轮仍在运行' }
      }
      return { attemptId, accepted: true, hostTurnId: 'turn-1-2' }
    },
    async requestStop(): Promise<void> {},
    async confirmQuiescence(): Promise<QuiescenceState> {
      return { quiescent: true, unknown: false, reason: 'done' }
    },
    async probeQuiescenceOnce(): Promise<QuiescenceState> {
      probeStartedResolve()
      await probeGate
      return { quiescent: false, unknown: false, reason: 'still-running' }
    },
  }

  const coord = new CoordinatorServer({ paths, port: 0, adapters: { 'agy-cli': racingAdapter } })
  const port = await coord.start()
  try {
    const mcpUrl = `http://127.0.0.1:${port}/mcp`
    const sid = await createMcpSession(mcpUrl, coord.authToken)
    const submitted = await callMcpJson(mcpUrl, coord.authToken, 'sa_submit', {
      workspace: repoDir,
      surface: 'agy-app',
      clientSessionId: 'win-t333-race',
      message: '竞态验证',
      tasks: [{ title: '竞态测试任务', instructions: '运行', mode: 'live_read', role: 'worker' }],
    }, sid)
    const ticketId = firstTicketId(submitted)
    await coord.supervisor.runDispatchTick()
    assert.ok(activeCtx)
    const launchedCtx = activeCtx

    const followRes = await callMcpJson(mcpUrl, coord.authToken, 'sa_follow', {
      id: ticketId,
      surface: 'agy-app',
      clientSessionId: 'win-t333-race',
      text: '轮末无损追加',
      interrupt: false,
    }, sid)
    assert.equal(followRes.error, undefined)

    await probeStarted
    assert.equal(deliveryCalls, 1)
    assert.ok(emitAsync, 'CoordinatorServer 应绑定 async event callback')
    emitAsync({
      ticketId,
      assignmentId: launchedCtx.assignmentId,
      generation: launchedCtx.generation,
      kind: 'idle',
      message: 'turn ended',
      stopReason: 'end_turn',
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    releaseProbe()

    await waitFor(
      () => deliveryCalls === 2 && coord.domain.pendingInputs(ticketId).length === 0,
      1_500,
      `竞态下 idle 完成后未立即重试 deliverInput（calls=${deliveryCalls}, pending=${coord.domain.pendingInputs(ticketId).length}）`,
    )
    assert.equal(deliveryCalls, 2)
    assert.equal(coord.domain.pendingInputs(ticketId).length, 0)
  } finally {
    releaseProbe()
    await coord.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('stale v1 sa_worker_report 返回让轮指引且不提交/不结单；未投递 v2 亦拒绝；投递后 v2 可正常完工', async () => {
  const root = makeTempDir('sa-t333-stale-')
  const repoDir = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  ensurePaths(paths)
  const launches: LaunchContext[] = []
  let acceptDeliveries = false

  const writeAdapter: HostWorkerAdapter = {
    adapter: 'agy-cli',
    capabilities: FAKE_CAPS,
    async startAssignment(ctx: LaunchContext, _roleModel: RoleModel): Promise<WorkerHandle> {
      launches.push(ctx)
      return {
        adapter: 'agy-cli',
        assignmentId: ctx.assignmentId,
        generation: ctx.generation,
        hostSessionId: `sess-stale-${ctx.generation}`,
        hostTurnId: 'turn-1-1',
      }
    },
    async deliverInput(_handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
      const attemptId = batch[0]?.attemptId ?? 'noop'
      if (!acceptDeliveries) {
        return { attemptId, accepted: false, unavailable: false, reason: '等待当前轮空闲' }
      }
      return { attemptId, accepted: true, hostTurnId: 'turn-1-2' }
    },
    async requestStop(): Promise<void> {},
    async confirmQuiescence(): Promise<QuiescenceState> {
      return { quiescent: true, unknown: false, reason: 'quiescent' }
    },
    async probeQuiescenceOnce(): Promise<QuiescenceState> {
      return { quiescent: false, unknown: false, reason: 'running' }
    },
  }

  const coord = new CoordinatorServer({ paths, port: 0, adapters: { 'agy-cli': writeAdapter } })
  const port = await coord.start()
  try {
    const mcpUrl = `http://127.0.0.1:${port}/mcp`
    const workerUrl = `http://127.0.0.1:${port}/mcp/worker`
    const sid = await createMcpSession(mcpUrl, coord.authToken)
    const submitted = await callMcpJson(mcpUrl, coord.authToken, 'sa_submit', {
      workspace: repoDir,
      surface: 'agy-app',
      clientSessionId: 'win-t333-stale',
      message: '写 summarize.mjs',
      tasks: [{ title: '编写 summarize.mjs', instructions: '创建并提交 summarize.mjs', mode: 'write', role: 'worker', gitDeliveryMode: 'local_only' }],
    }, sid)
    const ticketId = firstTicketId(submitted)
    await coord.supervisor.runDispatchTick()
    assert.equal(launches.length, 1)
    const launch = launches[0]!
    const workerToken = readFileSync(launch.workerTokenPath, 'utf8').trim()
    writeFileSync(join(launch.workspaceDir, 'summarize.mjs'), 'export const v = 1\n', 'utf8')
    const headBefore = execFileSync('git', ['-C', launch.workspaceDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

    await callMcpJson(mcpUrl, coord.authToken, 'sa_follow', {
      id: ticketId,
      surface: 'agy-app',
      clientSessionId: 'win-t333-stale',
      text: '补充 averageAmount 字段',
      interrupt: false,
    }, sid)

    const staleV1 = await callMcpJson(workerUrl, workerToken, 'sa_worker_report', {
      requirementsVersion: 1,
      accepted: true,
      summary: 'v1 已完成',
    })
    assert.equal(staleV1.error, undefined)
    assert.equal(staleV1.result?.structuredContent?.status, 'running')
    assert.equal(staleV1.result?.structuredContent?.requirementsVersion, 2)
    const staleV1Text = JSON.parse(staleV1.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
    assert.equal(staleV1Text.staleReport, true, '过期 v1 回报 textPayload 须标记 staleReport: true')
    assert.equal(typeof staleV1Text.nextAction, 'string')
    assert.ok(String(staleV1Text.nextAction).includes('结束当前轮'), 'nextAction 须指示 Worker 立即结束当前轮')
    assert.equal(
      execFileSync('git', ['-C', launch.workspaceDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      headBefore,
      'stale v1 回报不得触发提交',
    )

    // Adversarial negative case: guessing v2 before v2 is actually delivered must STILL be rejected.
    const prematureV2 = await callMcpJson(workerUrl, workerToken, 'sa_worker_report', {
      requirementsVersion: 2,
      accepted: true,
      summary: '抢跑提交 v2',
    })
    assert.equal(prematureV2.error, undefined)
    assert.equal(prematureV2.result?.structuredContent?.status, 'running')
    const prematureV2Text = JSON.parse(prematureV2.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
    assert.equal(prematureV2Text.staleReport, true, '未投递 v2 前抢跑回报亦须标记 staleReport: true')

    // Deliver v2 (clearing backoff on idle), commit clean worktree, then report v2 -> completes cleanly.
    acceptDeliveries = true
    const delivered = await coord.domain.dispatchDeliveries(
      { 'agy-cli': writeAdapter },
      { clearDeferKey: `${launch.assignmentId}:${launch.generation}` },
    )
    assert.ok(delivered.delivered.includes(ticketId))
    writeFileSync(join(launch.workspaceDir, 'summarize.mjs'), 'export const averageAmount = 17.5\n', 'utf8')
    execFileSync('git', ['-C', launch.workspaceDir, 'add', 'summarize.mjs'], { stdio: 'pipe' })
    execFileSync('git', ['-C', launch.workspaceDir, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'feat: summarize v2'], { stdio: 'pipe' })

    const okV2 = await callMcpJson(workerUrl, workerToken, 'sa_worker_report', {
      requirementsVersion: 2,
      accepted: true,
      summary: 'v2 已完成并提交',
    })
    assert.equal(okV2.error, undefined)
    assert.equal(okV2.result?.structuredContent?.status, 'completed')
    const okV2Text = JSON.parse(okV2.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
    assert.equal(okV2Text.staleReport, undefined)
  } finally {
    await coord.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('反例与引导：interrupt=true/省略仍立即发 session/cancel；Router 提示与紧凑 schema 明确区分增量追加与纠偏', async () => {
  const root = makeTempDir('sa-t333-neg-')
  const repoDir = initGitRepo(join(root, 'repo'))
  const paths = resolvePaths({ homeDir: join(root, 'home') })
  ensurePaths(paths)
  const fakeBin = join(root, 'fake-agy.mjs')
  const logPath = join(root, 'rpc.jsonl')
  const endTurnFlag = join(root, 'end-turn.flag')
  writeFakeAgyScript(fakeBin, logPath, endTurnFlag)

  const adapter = new AgyCliAdapter({
    paths,
    agyBin: fakeBin,
    baseArgs: [],
    idleKeepAliveMs: 30_000,
    useSeatbelt: false,
    seatbeltFeatureEnabled: false,
  })
  const coord = new CoordinatorServer({ paths, port: 0, adapters: { 'agy-cli': adapter } })
  const port = await coord.start()
  try {
    const mcpUrl = `http://127.0.0.1:${port}/mcp`
    const sid = await createMcpSession(mcpUrl, coord.authToken)
    const submitted = await callMcpJson(mcpUrl, coord.authToken, 'sa_submit', {
      workspace: repoDir,
      surface: 'agy-app',
      clientSessionId: 'win-t333-neg',
      message: '写 JSON 脚本',
      tasks: [{ title: '编写脚本', instructions: '写脚本', mode: 'live_read', role: 'worker' }],
    }, sid)
    const ticketId = firstTicketId(submitted)
    await coord.supervisor.runDispatchTick()
    await waitFor(() => readJsonl(logPath).some(e => e.method === 'session/prompt'), 2_000, '首轮 prompt 未发出')

    // Omitted interrupt must still default to interrupting via session/cancel.
    const followUrgent = await callMcpJson(mcpUrl, coord.authToken, 'sa_follow', {
      id: ticketId,
      surface: 'agy-app',
      clientSessionId: 'win-t333-neg',
      text: '改方向：不要写 JSON，改成 SQLite',
    }, sid)
    assert.equal(followUrgent.error, undefined)
    await waitFor(() => readJsonl(logPath).some(e => e.method === 'session/cancel'), 1_500, '省略 interrupt（默认 true）仍应发送 session/cancel')

    const routerPrompt = buildResidentRouterPrompt({
      envelope: { kind: 'window', surface: 'agy-app', clientSessionId: 'win-guide', workspace: repoDir, workspaces: [repoDir] },
      items: [{ triggerId: 'trg-1', text: '补充字段' }],
      snapshot: { activeTickets: [], recentTerminalTickets: [], pendingAttentions: [] },
      features: DEFAULT_FEATURE_FLAGS,
    })
    assert.ok(routerPrompt.includes('sa_follow({id, text, mode?, interrupt?:boolean})'))
    assert.ok(routerPrompt.includes('附加检查'))
    assert.ok(routerPrompt.includes('interrupt: false'))
    assert.ok(routerPrompt.includes('保活前缀缓存'))
    assert.ok(routerPrompt.includes('interrupt: true'))

    const followTool = buildResidentRouterTools(DEFAULT_FEATURE_FLAGS).find(tool => tool.name === 'sa_follow')
    assert.ok(followTool)
    const interruptProp = (followTool.inputSchema.properties as Record<string, { description?: string }>).interrupt
    assert.ok(interruptProp?.description?.includes('附加检查'))
    assert.ok(interruptProp?.description?.includes('false'))
    assert.ok(interruptProp?.description?.includes('true'))
  } finally {
    adapter.close()
    await coord.stop()
    rmSync(root, { recursive: true, force: true })
  }
})
