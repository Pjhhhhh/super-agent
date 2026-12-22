import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { discoverAgySubagentConversationIds, readAgyTranscriptModelEvidence, readAgyTranscriptUsage } from '../src/adapters/agy-transcript.ts'
import { CodexAppServerAdapter } from '../src/adapters/codex-app-server.ts'
import { readCodexRolloutModelEvidence, readCodexRolloutUsage } from '../src/adapters/codex-transcript.ts'
import {
  type AdapterKind,
  type HostWorkerAdapter,
  type PoolKey,
  type TokenUsageSummary,
} from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'
import { loadHostRoutingSettings } from '../src/settings.ts'

const WORKSPACE_ROOT = resolve('/Users/pjh/code/super-agent')
const BENCH_ROOT = join(WORKSPACE_ROOT, '.gemini', 'tmp', 'sa-bench-phase2')
const RESULTS_DIR = join(BENCH_ROOT, 'results')
const TMP_ROOT = join(BENCH_ROOT, 'tmp')

const AGY_MODEL = 'gemini-helium-low'
const CODEX_MODEL = 'gpt-6.2-sol'
const CODEX_EFFORT = 'low'

interface StatsSummary {
  readonly count: number
  readonly min: number
  readonly p50: number
  readonly p95: number
  readonly max: number
  readonly avg: number
}

interface UsageDiff {
  readonly ledgerTotal: number
  readonly rawTotal: number
  readonly diffTokens: number
  readonly diffPct: number
  readonly ledgerInput: number
  readonly ledgerUncached: number
  readonly ledgerCached: number
  readonly ledgerOutput: number
  readonly rawInput: number
  readonly rawUncached: number
  readonly rawCached: number
  readonly rawOutput: number
}

function stats(values: readonly number[]): StatsSummary {
  if (values.length === 0) return { count: 0, min: 0, p50: 0, p95: 0, max: 0, avg: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  return {
    count: sorted.length,
    min: Math.round(sorted[0]!),
    p50: Math.round(pick(50)),
    p95: Math.round(pick(95)),
    max: Math.round(sorted[sorted.length - 1]!),
    avg: Math.round(sum / sorted.length),
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function ensureBenchDirs(): void {
  mkdirSync(RESULTS_DIR, { recursive: true })
  mkdirSync(TMP_ROOT, { recursive: true })
  process.env.TMPDIR = TMP_ROOT
  process.env.TMP = TMP_ROOT
  process.env.TEMP = TMP_ROOT
}

function initFixtureRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  writeFileSync(join(repoDir, 'orders_a.csv'), 'color,qty\nred,3\nblue,5\ngreen,2\nred,1\n', 'utf8')
  writeFileSync(join(repoDir, 'orders_b.csv'), 'color,qty\nred,4\nblue,4\nyellow,2\n', 'utf8')
  writeFileSync(join(repoDir, 'README.md'), '# Bench Fixture\n', 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'SA Bench'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'sa-bench@local'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init fixture'], { cwd: repoDir, stdio: 'pipe' })
  return repoDir
}

function writeStrictSettings(settingsPath: string, routerHost: 'agy-cli' | 'codex-cli', maxWorkers: number): void {
  const payload = {
    schemaVersion: 1,
    defaultSurface: routerHost,
    routerHost,
    routing: 'same-surface',
    guardrails: { maxExclusiveExec: Math.max(4, maxWorkers) },
    pools: {
      'agy-cli': {
        maxWorkers,
        adapter: 'agy-cli',
        roles: {
          router: { model: AGY_MODEL },
          worker: { model: AGY_MODEL },
          watchdog: { model: AGY_MODEL },
        },
      },
      'codex-cli': {
        maxWorkers,
        adapter: 'codex-app-server',
        roles: {
          router: { model: CODEX_MODEL, reasoningEffort: CODEX_EFFORT },
          worker: { model: CODEX_MODEL, reasoningEffort: CODEX_EFFORT },
          watchdog: { model: CODEX_MODEL, reasoningEffort: CODEX_EFFORT },
        },
      },
    },
  }
  writeFileSync(settingsPath, JSON.stringify(payload, null, 2), 'utf8')
}

function findAgyTranscriptFiles(homeDir: string): string[] {
  const brainDir = join(homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
  if (!existsSync(brainDir)) return []
  const out: string[] = []
  for (const name of readdirSync(brainDir)) {
    const p = join(brainDir, name, '.system_generated', 'logs', 'transcript.jsonl')
    if (existsSync(p)) out.push(p)
  }
  return out
}

function sumRawUsageForRun(homeDir: string, host: 'agy-cli' | 'codex-cli', sessionIds: readonly string[]): TokenUsageSummary {
  let inputTokens = 0
  let cachedInputTokens = 0
  let cacheWriteInputTokens = 0
  let outputTokens = 0
  let reasoningOutputTokens = 0
  let totalTokens = 0
  for (const sid of [...new Set(sessionIds.filter(Boolean))]) {
    if (host === 'agy-cli') {
      const brainDir = join(homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
      const u = readAgyTranscriptUsage({ brainDir, conversationId: sid, source: 'agy-cli' })
      if (!u) continue
      inputTokens += u.inputTokens
      cachedInputTokens += u.cachedInputTokens
      cacheWriteInputTokens += u.cacheWriteInputTokens
      outputTokens += u.outputTokens
      reasoningOutputTokens += u.reasoningOutputTokens
      totalTokens += u.totalTokens
    } else {
      const u = readCodexRolloutUsage({ threadId: sid, codexHomeDir: process.env.CODEX_HOME })
      if (!u) continue
      inputTokens += u.inputTokens
      cachedInputTokens += u.cachedInputTokens
      cacheWriteInputTokens += u.cacheWriteInputTokens
      outputTokens += u.outputTokens
      reasoningOutputTokens += u.reasoningOutputTokens
      totalTokens += u.totalTokens
    }
  }
  return {
    totalTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    modelContextWindow: null,
    costUsd: null,
    source: host === 'agy-cli' ? 'agy-cli' : 'codex-rollout',
    updatedAt: new Date().toISOString(),
  }
}

function diffUsage(ledger: TokenUsageSummary | null, raw: TokenUsageSummary): UsageDiff {
  const lt = ledger?.totalTokens ?? 0
  const rt = raw.totalTokens
  const diffTokens = lt - rt
  const diffPct = rt > 0 ? Number(((diffTokens / rt) * 100).toFixed(2)) : (lt === 0 ? 0 : 100)
  const li = ledger?.inputTokens ?? 0
  const lc = ledger?.cachedInputTokens ?? 0
  const ri = raw.inputTokens
  const rc = raw.cachedInputTokens
  return {
    ledgerTotal: lt,
    rawTotal: rt,
    diffTokens,
    diffPct,
    ledgerInput: li,
    ledgerUncached: Math.max(0, li - lc),
    ledgerCached: lc,
    ledgerOutput: ledger?.outputTokens ?? 0,
    rawInput: ri,
    rawUncached: Math.max(0, ri - rc),
    rawCached: rc,
    rawOutput: raw.outputTokens,
  }
}

function formatUsageRow(u: TokenUsageSummary | null): Record<string, number | null> {
  if (!u) return { uncachedInput: 0, cachedInput: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: null }
  return {
    uncachedInput: Math.max(0, u.inputTokens - u.cachedInputTokens),
    cachedInput: u.cachedInputTokens,
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    totalTokens: u.totalTokens,
    costUsd: null,
  }
}

function buildCoord(options: {
  readonly runDir: string
  readonly host: 'agy-cli' | 'codex-cli'
  readonly maxWorkers: number
  readonly useMemoryWorkers: boolean
  readonly softTimeoutMs?: number
  readonly hardTimeoutMs?: number
}) {
  const homeDir = join(options.runDir, 'sa-home')
  const repoDir = initFixtureRepo(join(options.runDir, 'repo'))
  mkdirSync(homeDir, { recursive: true })
  const settingsPath = join(homeDir, 'settings.json')
  writeStrictSettings(settingsPath, options.host, options.maxWorkers)
  const settings = loadHostRoutingSettings(settingsPath)
  const paths = resolvePaths({ homeDir })
  mkdirSync(paths.socketDir, { recursive: true })

  let realAgy: AgyCliAdapter | null = null
  let realCodex: CodexAppServerAdapter | null = null
  const adapters: Partial<Record<AdapterKind, HostWorkerAdapter>> = {}

  if (options.useMemoryWorkers) {
    adapters.memory = new InMemoryExecutorAdapter({
      onAfterStart: async () => {
        await sleep(300)
      },
    })
  } else if (options.host === 'agy-cli') {
    realAgy = new AgyCliAdapter({
      paths,
      idleKeepAliveMs: 2_000,
    })
    adapters['agy-cli'] = realAgy
  } else {
    const shortSock = join('/tmp', `sab-${process.pid}-${Date.now().toString(36).slice(-5)}.sock`)
    realCodex = new CodexAppServerAdapter({
      superAgentHome: homeDir,
      codexSocketPath: shortSock,
      codexHome: process.env.CODEX_HOME,
    })
    adapters['codex-app-server'] = realCodex
  }

  const coord = new CoordinatorServer({
    paths,
    settings,
    port: 0,
    adapters,
    watchdogIntervalMs: null,
    notificationsEnabled: false,
    residentRouterSoftTimeoutMs: options.softTimeoutMs ?? 30_000,
    residentRouterHardTimeoutMs: options.hardTimeoutMs ?? 90_000,
  })

  const closeAll = async () => {
    try { realAgy?.close() } catch {}
    try { await realCodex?.close() } catch {}
    await coord.stop().catch(() => {})
  }

  return { coord, adapters, homeDir, repoDir, paths, settings, closeAll, realAgy, realCodex }
}

function assertRouterProof(coord: CoordinatorServer, host: 'agy-cli' | 'codex-cli', label: string): Record<string, unknown> {
  const status = coord.residentRouter.getModelStatus(host)
  const sid = coord.residentRouter.getHostSessionId(host)
  if (!status) throw new Error(`[${label}] Router 缺少 modelStatus`)
  if (status.modelMismatch) throw new Error(`[${label}] Router modelMismatch: ${status.warning}`)
  if (!status.modelConfirmed) throw new Error(`[${label}] Router model_unconfirmed: ${status.warning}`)
  if (host === 'codex-cli') {
    if (status.confirmedModel !== CODEX_MODEL) {
      throw new Error(`[${label}] Codex Router 实际模型 ${status.confirmedModel} != ${CODEX_MODEL}`)
    }
    if (status.reasoningMismatch || !status.reasoningConfirmed || status.confirmedReasoningEffort !== CODEX_EFFORT) {
      throw new Error(`[${label}] Codex Router 推理档位未确认或不一致: ${status.confirmedReasoningEffort}`)
    }
  } else {
    const c = (status.confirmedModel ?? '').toLowerCase()
    if (!c.includes('helium') || !c.includes('low')) {
      throw new Error(`[${label}] AGY Router 实际模型 ${status.confirmedModel} 不匹配 ${AGY_MODEL}`)
    }
  }
  return {
    sessionId: sid,
    requestedModel: status.requestedModel,
    confirmedModel: status.confirmedModel,
    modelConfirmed: status.modelConfirmed,
    modelEvidenceSource: status.modelEvidenceSource,
    requestedReasoningEffort: status.requestedReasoningEffort,
    confirmedReasoningEffort: status.confirmedReasoningEffort,
    reasoningConfirmed: status.reasoningConfirmed,
  }
}

function readHandledTurnCount(coord: CoordinatorServer): number {
  return coord.domain.store.getDoc<{ readonly handledTurnCount?: number }>('resident_router_state', 'self')?.handledTurnCount ?? 0
}

async function waitForTicketStatus(
  coord: CoordinatorServer,
  adapters: Partial<Record<AdapterKind, HostWorkerAdapter>>,
  ticketId: string,
  targets: readonly string[],
  timeoutMs = 180_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await coord.domain.dispatchTick(adapters)
    const status = coord.domain.get(ticketId)?.status ?? 'missing'
    if (targets.includes(status)) return status
    if (status === 'failed' || status === 'cancelled') return status
    await sleep(400)
  }
  return coord.domain.get(ticketId)?.status ?? 'timeout'
}

async function waitForAllTerminal(
  coord: CoordinatorServer,
  adapters: Partial<Record<AdapterKind, HostWorkerAdapter>>,
  ticketIds: readonly string[],
  timeoutMs = 240_000,
): Promise<Record<string, string>> {
  const deadline = Date.now() + timeoutMs
  const out: Record<string, string> = {}
  while (Date.now() < deadline) {
    await coord.domain.dispatchTick(adapters)
    let pending = 0
    for (const id of ticketIds) {
      const st = coord.domain.get(id)?.status ?? 'missing'
      out[id] = st
      if (!['completed', 'failed', 'cancelled', 'paused', 'needs_reconcile'].includes(st)) {
        pending += 1
      }
    }
    if (pending === 0) break
    await sleep(500)
  }
  return out
}

function collectWorkerSessionIds(
  coord: CoordinatorServer,
  homeDir?: string,
  host?: 'agy-cli' | 'codex-cli',
): string[] {
  const ids = new Set<string>()
  const brainDir = homeDir && host === 'agy-cli' ? join(homeDir, 'agy-gemini', 'antigravity-cli', 'brain') : ''
  for (const t of coord.domain.list()) {
    for (const h of coord.domain.store.listWorkerHandlesByTicket(t.id)) {
      if (h.hostSessionId) {
        ids.add(h.hostSessionId)
        if (brainDir) {
          for (const subId of discoverAgySubagentConversationIds(brainDir, h.hostSessionId)) {
            ids.add(subId)
          }
        }
      }
      for (const subId of h.tokenUsage?.subagentSessionIds ?? []) {
        if (subId) ids.add(subId)
      }
    }
  }
  return [...ids]
}

function collectAllRouterSessionIds(
  coord: CoordinatorServer,
  homeDir: string,
  host: 'agy-cli' | 'codex-cli',
  trackedSids: Set<string>,
  workerSids: readonly string[],
): string[] {
  const ids = new Set<string>(trackedSids)
  const cur = coord.residentRouter.getHostSessionId(host)
  if (cur) ids.add(cur)
  if (host === 'agy-cli') {
    const workerSet = new Set(workerSids)
    const brainDir = join(homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
    if (existsSync(brainDir)) {
      for (const name of readdirSync(brainDir)) {
        if (!workerSet.has(name) && existsSync(join(brainDir, name, '.system_generated', 'logs', 'transcript.jsonl'))) {
          ids.add(name)
        }
      }
    }
  }
  return [...ids]
}

async function waitForRouterTriggersDrained(
  coord: CoordinatorServer,
  timeoutMs = 180_000,
): Promise<{
  readonly completedCount: number
  readonly failedCount: number
  readonly timedOutCount: number
  readonly undrainedCount: number
  readonly statuses: Record<string, number>
}> {
  const pendingStates = new Set(['queued', 'in_progress', 'accepted_async', 'pending'])
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const docs = coord.domain.store.listDocs<{ readonly status?: string }>('router_trigger')
    const active = docs.filter(d => pendingStates.has(d.value.status ?? ''))
    if (active.length === 0) break
    await sleep(500)
  }
  const docs = coord.domain.store.listDocs<{ readonly status?: string }>('router_trigger')
  const statuses: Record<string, number> = {}
  let completedCount = 0
  let failedCount = 0
  let timedOutCount = 0
  let undrainedCount = 0
  for (const d of docs) {
    const st = d.value.status ?? 'unknown'
    statuses[st] = (statuses[st] ?? 0) + 1
    if (
      st === 'completed'
      || st === 'completed_router'
      || st === 'completed_fast_path'
      || st === 'replied'
      || st === 'reconciled_after_restart'
    ) completedCount += 1
    else if (st === 'failed' || st === 'failed_router') failedCount += 1
    else if (st === 'timed_out' || st === 'timeout') timedOutCount += 1
    else if (pendingStates.has(st)) undrainedCount += 1
  }
  return { completedCount, failedCount, timedOutCount, undrainedCount, statuses }
}

function collectWorkerProofs(coord: CoordinatorServer, homeDir: string, host: 'agy-cli' | 'codex-cli'): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = []
  for (const t of coord.domain.list()) {
    const view = coord.domain.get(t.id)
    if (!view) continue
    const h = view.assignmentId ? coord.domain.store.getWorkerHandle(view.assignmentId) : null
    let runtimeEv: Record<string, unknown> | null = null
    if (h?.hostSessionId) {
      if (host === 'agy-cli') {
        const brainDir = join(homeDir, 'agy-gemini', 'antigravity-cli', 'brain')
        runtimeEv = readAgyTranscriptModelEvidence({ brainDir, conversationId: h.hostSessionId }) as unknown as Record<string, unknown> | null
      } else {
        runtimeEv = readCodexRolloutModelEvidence({ threadId: h.hostSessionId, codexHomeDir: process.env.CODEX_HOME }) as unknown as Record<string, unknown> | null
      }
    }
    rows.push({
      ticketId: view.id,
      status: view.status,
      requestedModel: view.requestedModel,
      confirmedModel: view.confirmedModel,
      modelConfirmed: view.modelConfirmed,
      modelEvidenceSource: view.modelEvidenceSource,
      requestedReasoningEffort: view.requestedReasoningEffort,
      confirmedReasoningEffort: view.confirmedReasoningEffort,
      reasoningConfirmed: view.reasoningConfirmed,
      ledgerTokens: view.tokenUsage?.totalTokens ?? 0,
      runtimeEv,
    })
  }
  return rows
}

function saveResult(name: string, data: unknown): string {
  const file = join(RESULTS_DIR, `${name}.json`)
  writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
  return file
}

async function runPilot(host: 'agy-cli' | 'codex-cli'): Promise<Record<string, unknown>> {
  const runDir = join(BENCH_ROOT, `pilot-${host}-${Date.now()}`)
  const env = buildCoord({ runDir, host, maxWorkers: 2, useMemoryWorkers: false, softTimeoutMs: 45_000, hardTimeoutMs: 120_000 })
  await env.coord.start()
  const surface: PoolKey = host
  try {
    const t0 = Date.now()
    const chat = await env.coord.residentRouter.handleTurn({
      surface,
      clientSessionId: 'pilot-win',
      workspace: env.repoDir,
      text: '只用一句话回答：CSV 是什么缩写？不要建工单。',
    })
    const chatMs = Date.now() - t0
    const routerProof = assertRouterProof(env.coord, host, `pilot-${host}`)
    const routerSid = env.coord.residentRouter.getHostSessionId(host)

    const [ro] = env.coord.domain.submit({
      opId: `pilot-ro-${host}`,
      workspace: env.repoDir,
      message: '核对两份 CSV 颜色数量',
      channel: { surface, clientSessionId: 'pilot-win' },
      tasks: [{
        title: 'CSV只读统计',
        instructions: '读取 orders_a.csv 和 orders_b.csv，统计各自每个颜色 qty 总和并调用 sa_worker_report 完成报告。不要修改文件。',
        mode: 'live_read',
        role: 'worker',
        targetPool: host,
      }],
    })
    const w0 = Date.now()
    const finalStatus = await waitForTicketStatus(env.coord, env.adapters, ro!.id, ['completed', 'failed', 'needs_reconcile'], 180_000)
    const workerMs = Date.now() - w0
    const workerView = env.coord.domain.get(ro!.id)
    const workerSids = collectWorkerSessionIds(env.coord, env.homeDir, host)
    const routerUsage = env.coord.residentRouter.getTokenUsage()
    const workerProofs = collectWorkerProofs(env.coord, env.homeDir, host)
    await env.closeAll()
    await sleep(300)

    const routerRaw = routerSid ? sumRawUsageForRun(env.homeDir, host, [routerSid]) : sumRawUsageForRun(env.homeDir, host, [])
    const workerRaw = sumRawUsageForRun(env.homeDir, host, workerSids)
    const agyTranscripts = host === 'agy-cli' ? findAgyTranscriptFiles(env.homeDir) : []

    const res = {
      experiment: 'pilot',
      host,
      chatMs,
      chatReply: chat.reply.slice(0, 120),
      workerStatus: finalStatus,
      workerMs,
      routerProof,
      workerProofs,
      routerUsageDiff: diffUsage(routerUsage, routerRaw),
      workerUsageDiff: diffUsage(workerView?.tokenUsage ?? null, workerRaw),
      agyTranscriptCount: agyTranscripts.length,
    }
    saveResult(`pilot-${host}`, res)
    console.log(JSON.stringify(res, null, 2))
    return res
  } catch (error) {
    await env.closeAll()
    throw error
  }
}

async function runExp1(host: 'agy-cli' | 'codex-cli'): Promise<Record<string, unknown>> {
  const runDir = join(BENCH_ROOT, `exp1-${host}-${Date.now()}`)
  const env = buildCoord({ runDir, host, maxWorkers: 2, useMemoryWorkers: false, softTimeoutMs: 45_000, hardTimeoutMs: 120_000 })
  await env.coord.start()
  const surface: PoolKey = host
  const sessionIdsAtStage: string[] = []
  try {
    const tChat = Date.now()
    const chatRes = await env.coord.residentRouter.handleTurn({
      surface,
      clientSessionId: 'e1-win',
      workspace: env.repoDir,
      text: '简短回答：CSV 和 TSV 有什么区别？不要创建工单。',
    })
    const chatMs = Date.now() - tChat
    const chatRouterUsage = env.coord.residentRouter.getTokenUsage()
    const rSid = env.coord.residentRouter.getHostSessionId(host)
    if (rSid) sessionIdsAtStage.push(rSid)
    const routerProof = assertRouterProof(env.coord, host, `exp1-${host}`)

    const [ro] = env.coord.domain.submit({
      opId: `e1-ro-${host}`,
      workspace: env.repoDir,
      message: '只读分析两份 CSV',
      channel: { surface, clientSessionId: 'e1-win' },
      tasks: [{
        title: '只读分析CSV',
        instructions: '读取 orders_a.csv 和 orders_b.csv，统计各自颜色 qty 总计及差异，通过 sa_worker_report 提交结论。不要改文件。',
        mode: 'live_read',
        role: 'worker',
        targetPool: host,
      }],
    })
    const tRo = Date.now()
    const roStatus = await waitForTicketStatus(env.coord, env.adapters, ro!.id, ['completed', 'failed', 'needs_reconcile'], 180_000)
    const roMs = Date.now() - tRo

    const [wr] = env.coord.domain.submit({
      opId: `e1-wr-${host}`,
      workspace: env.repoDir,
      message: '开发汇总脚本并单测提交',
      channel: { surface, clientSessionId: 'e1-win' },
      tasks: [{
        title: '开发CSV汇总脚本',
        instructions: '新建 summarize.mjs（导出 summarize(csvText) 返回按颜色累计的对象与 total）和 summarize.test.mjs（用 node:test 校验），运行 node --test summarize.test.mjs 通过后 git add summarize.mjs summarize.test.mjs && git commit -m "add csv summarizer"，最后通过 sa_worker_report 报告。',
        mode: 'write',
        gitDeliveryMode: 'local_only',
        role: 'worker',
        targetPool: host,
      }],
    })
    const tWr = Date.now()
    const wrStatus = await waitForTicketStatus(env.coord, env.adapters, wr!.id, ['completed', 'failed', 'needs_reconcile'], 240_000)
    const wrMs = Date.now() - tWr

    const [fpTask] = env.coord.domain.submit({
      opId: `e1-fp-${host}`,
      workspace: env.repoDir,
      message: '待控制测试单',
      channel: { surface, clientSessionId: 'e1-fp-win' },
      tasks: [{
        title: '待控制任务',
        instructions: '等待指令',
        mode: 'live_read',
        role: 'worker',
        targetPool: host,
      }],
    })
    const fpLatencies: Record<string, { ms: number; route: string; routerInvoked: boolean }> = {}
    for (const [label, text] of [['pause', '暂停。'], ['resume', '恢复。'], ['cancel', '取消。']] as const) {
      const t0 = Date.now()
      const r = await env.coord.residentRouter.handleTurn({
        surface,
        clientSessionId: 'e1-fp-win',
        workspace: env.repoDir,
        text,
      })
      fpLatencies[label] = { ms: Date.now() - t0, route: r.route, routerInvoked: r.routerInvoked }
    }

    const followT0 = Date.now()
    const followRes = await env.coord.residentRouter.handleTurn({
      surface,
      clientSessionId: 'e1-win',
      workspace: env.repoDir,
      text: `给刚才的 ${ro!.id} 补充说明：输出里再确认一次 yellow 只在 B 文件出现。`,
    })
    const followMs = Date.now() - followT0
    await sleep(300)

    const routerFinalUsage = env.coord.residentRouter.getTokenUsage()
    const workerSids = collectWorkerSessionIds(env.coord, env.homeDir, host)
    const routerSids = collectAllRouterSessionIds(env.coord, env.homeDir, host, new Set(sessionIdsAtStage), workerSids)
    const workerProofs = collectWorkerProofs(env.coord, env.homeDir, host)
    const roView = env.coord.domain.get(ro!.id)
    const wrView = env.coord.domain.get(wr!.id)
    await env.closeAll()
    await sleep(300)

    const routerRaw = sumRawUsageForRun(env.homeDir, host, routerSids)
    const workerRaw = sumRawUsageForRun(env.homeDir, host, workerSids)
    const totalWorkerLedger: TokenUsageSummary = {
      totalTokens: (roView?.tokenUsage?.totalTokens ?? 0) + (wrView?.tokenUsage?.totalTokens ?? 0),
      inputTokens: (roView?.tokenUsage?.inputTokens ?? 0) + (wrView?.tokenUsage?.inputTokens ?? 0),
      cachedInputTokens: (roView?.tokenUsage?.cachedInputTokens ?? 0) + (wrView?.tokenUsage?.cachedInputTokens ?? 0),
      cacheWriteInputTokens: (roView?.tokenUsage?.cacheWriteInputTokens ?? 0) + (wrView?.tokenUsage?.cacheWriteInputTokens ?? 0),
      outputTokens: (roView?.tokenUsage?.outputTokens ?? 0) + (wrView?.tokenUsage?.outputTokens ?? 0),
      reasoningOutputTokens: (roView?.tokenUsage?.reasoningOutputTokens ?? 0) + (wrView?.tokenUsage?.reasoningOutputTokens ?? 0),
      modelContextWindow: null,
      costUsd: null,
      source: host === 'agy-cli' ? 'agy-cli' : 'codex-rollout',
      updatedAt: new Date().toISOString(),
    }

    const res = {
      experiment: 'exp1_single_task_baseline',
      host,
      routerProof,
      chat: { ms: chatMs, replyLen: chatRes.reply.length, usage: formatUsageRow(chatRouterUsage) },
      liveRead: { ticketId: ro!.id, status: roStatus, ms: roMs, usage: formatUsageRow(roView?.tokenUsage ?? null) },
      writeCommit: { ticketId: wr!.id, status: wrStatus, ms: wrMs, usage: formatUsageRow(wrView?.tokenUsage ?? null) },
      followUp: { ms: followMs, route: followRes.route, routerInvoked: followRes.routerInvoked },
      fastPathControls: { ticketId: fpTask!.id, ops: fpLatencies },
      routerUsageDiff: diffUsage(routerFinalUsage, routerRaw),
      workerUsageDiff: diffUsage(totalWorkerLedger, workerRaw),
      workerProofs,
    }
    saveResult(`exp1-${host}`, res)
    console.log(JSON.stringify(res, null, 2))
    return res
  } catch (error) {
    await env.closeAll()
    throw error
  }
}

async function runExp2(host: 'agy-cli' | 'codex-cli'): Promise<Record<string, unknown>> {
  const allTiers = host === 'agy-cli'
    ? [
        { ratePerMin: 1, count: 3 },
        { ratePerMin: 5, count: 5 },
        { ratePerMin: 10, count: 6 },
        { ratePerMin: 20, count: 8 },
        { ratePerMin: 40, count: 10 },
      ]
    : [
        { ratePerMin: 1, count: 2 },
        { ratePerMin: 5, count: 4 },
        { ratePerMin: 10, count: 5 },
        { ratePerMin: 20, count: 6 },
        { ratePerMin: 40, count: 8 },
      ]
  const tierFilterRaw = process.argv.find(a => a.startsWith('--tiers='))?.slice(8) ?? ''
  const tierFilter = tierFilterRaw
    ? new Set(tierFilterRaw.split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0))
    : null
  const tiers = tierFilter ? allTiers.filter(t => tierFilter.has(t.ratePerMin)) : allTiers
  const prompts = [
    '帮我查看当前有哪些任务在运行。',
    'CSV 和 JSON 有什么区别？简短一句话。',
    '帮我创建一个只读任务：统计 orders_a.csv 的行数。',
    '目前各工单进度如何？一句话总结。',
    'YAML 和 JSON 哪个更适合人工编辑？一句即可。',
  ]
  const tierResults: Array<Record<string, unknown>> = []
  for (const tier of tiers) {
    const runDir = join(BENCH_ROOT, `exp2-${host}-${tier.ratePerMin}epm-${Date.now()}`)
    const env = buildCoord({ runDir, host, maxWorkers: 8, useMemoryWorkers: true, softTimeoutMs: 45_000, hardTimeoutMs: 120_000 })
    await env.coord.start()
    const intervalMs = Math.round(60_000 / tier.ratePerMin)
    const latencies: number[] = []
    const queueTimes: number[] = []
    const trackedRouterSids = new Set<string>()
    let errors = 0
    let acceptedAsyncCount = 0
    let routerInvocationsBefore = 0
    try {
      const warm = await env.coord.residentRouter.handleTurn({
        surface: host,
        clientSessionId: 'e2-win',
        workspace: env.repoDir,
        text: '你好，准备就绪只回复“ok”。',
      })
      void warm
      const warmSid = env.coord.residentRouter.getHostSessionId(host)
      if (warmSid) trackedRouterSids.add(warmSid)
      assertRouterProof(env.coord, host, `exp2-${host}-${tier.ratePerMin}epm`)
      const baseRouterUsage = env.coord.residentRouter.getTokenUsage()
      routerInvocationsBefore = readHandledTurnCount(env.coord)
      const startAll = Date.now()
      const promises: Promise<void>[] = []
      for (let i = 0; i < tier.count; i++) {
        const scheduledAt = Date.now()
        const text = prompts[i % prompts.length]!
        const p = env.coord.residentRouter.handleTurn({
          surface: host,
          clientSessionId: 'e2-win',
          workspace: env.repoDir,
          text: `[#${i + 1}] ${text}`,
        }).then(resp => {
          const dt = Date.now() - scheduledAt
          latencies.push(dt)
          queueTimes.push(Math.max(0, dt - 1000))
          if (resp.status === 'accepted_async') acceptedAsyncCount += 1
          if (resp.reply.includes('Router 处理失败：')) errors += 1
          const curSid = env.coord.residentRouter.getHostSessionId(host)
          if (curSid) trackedRouterSids.add(curSid)
        }).catch(() => {
          errors += 1
          latencies.push(Date.now() - scheduledAt)
        })
        promises.push(p)
        if (i < tier.count - 1) await sleep(intervalMs)
      }
      const injectEnd = Date.now()
      await Promise.all(promises)
      const drainSummary = await waitForRouterTriggersDrained(env.coord, 180_000)
      const drainMs = Date.now() - injectEnd
      const totalMs = Date.now() - startAll
      const endRouterUsage = env.coord.residentRouter.getTokenUsage()
      const invocationsAfter = readHandledTurnCount(env.coord)
      const actualBatches = Math.max(1, invocationsAfter - routerInvocationsBefore)
      const deltaTokens = Math.max(0, (endRouterUsage?.totalTokens ?? 0) - (baseRouterUsage?.totalTokens ?? 0))
      const routerSids = collectAllRouterSessionIds(env.coord, env.homeDir, host, trackedRouterSids, [])
      const raw = sumRawUsageForRun(env.homeDir, host, routerSids)
      await env.closeAll()
      const row = {
        ratePerMin: tier.ratePerMin,
        events: tier.count,
        routerBatches: actualBatches,
        avgBatchSize: Number((tier.count / actualBatches).toFixed(2)),
        latencyMs: stats(latencies),
        drainMs,
        totalMs,
        deltaTokens,
        tokensPerEvent: Math.round(deltaTokens / tier.count),
        errors,
        acceptedAsyncCount,
        completedCount: drainSummary.completedCount,
        failedCount: drainSummary.failedCount,
        timedOutCount: drainSummary.timedOutCount,
        undrainedCount: drainSummary.undrainedCount,
        triggerStatuses: drainSummary.statuses,
        asyncTimeouts: acceptedAsyncCount,
        dropped: Math.max(0, tier.count - latencies.length),
        routerUsageDiff: diffUsage(endRouterUsage, raw),
      }
      tierResults.push(row)
      console.log(JSON.stringify(row))
    } catch (error) {
      await env.closeAll()
      throw error
    }
  }
  const suffix = tierFilter ? `-${[...tierFilter].sort((a, b) => a - b).join('_')}epm` : ''
  const res = { experiment: 'exp2_router_stress', host, tiers: tierResults }
  saveResult(`exp2-${host}${suffix}`, res)
  return res
}

async function runExp3(host: 'agy-cli' | 'codex-cli'): Promise<Record<string, unknown>> {
  const sequence: Array<{ kind: 'submit' | 'chat' | 'pause' | 'resume' | 'cancel' | 'status'; text: string }> = [
    { kind: 'submit', text: '创建一个只读任务统计 orders_a.csv 颜色数量。' },
    { kind: 'chat', text: 'CSV 和 TSV 的分隔符分别是什么？一句回答。' },
    { kind: 'status', text: '看一下当前任务状态。' },
    { kind: 'pause', text: '暂停。' },
    { kind: 'resume', text: '恢复。' },
    { kind: 'chat', text: 'JSON 支持注释吗？一句回答。' },
    { kind: 'pause', text: '暂停。' },
    { kind: 'resume', text: '恢复。' },
    { kind: 'status', text: '现在任务状态怎么样？' },
    { kind: 'chat', text: 'UTF-8 是什么？一句回答。' },
    { kind: 'pause', text: '暂停。' },
    { kind: 'cancel', text: '取消。' },
  ]

  const runMode = async (mode: 'A_full_fast_path' | 'B_no_fast_path' | 'C_single_session_serial') => {
    const prev = process.env.SA_DISABLE_FAST_PATH
    if (mode === 'B_no_fast_path') process.env.SA_DISABLE_FAST_PATH = '1'
    else delete process.env.SA_DISABLE_FAST_PATH
    const runDir = join(BENCH_ROOT, `exp3-${host}-${mode}-${Date.now()}`)
    const env = buildCoord({ runDir, host, maxWorkers: 4, useMemoryWorkers: true, softTimeoutMs: 45_000, hardTimeoutMs: 120_000 })
    await env.coord.start()
    try {
      const start = Date.now()
      let fastPathHits = 0
      const stepMs: number[] = []
      const trackedSids = new Set<string>()
      if (mode === 'C_single_session_serial') {
        for (const item of sequence) {
          const t0 = Date.now()
          await env.coord.residentRouter.handleTurn({
            surface: host,
            clientSessionId: 'e3-serial',
            workspace: env.repoDir,
            text: `单会话串行执行：${item.text}`,
          })
          const curSid = env.coord.residentRouter.getHostSessionId(host)
          if (curSid) trackedSids.add(curSid)
          stepMs.push(Date.now() - t0)
        }
      } else {
        for (const item of sequence) {
          const t0 = Date.now()
          const r = await env.coord.residentRouter.handleTurn({
            surface: host,
            clientSessionId: 'e3-win',
            workspace: env.repoDir,
            text: item.text,
          })
          if (r.route === 'fast_path') fastPathHits += 1
          const curSid = env.coord.residentRouter.getHostSessionId(host)
          if (curSid) trackedSids.add(curSid)
          stepMs.push(Date.now() - t0)
        }
      }
      const totalMs = Date.now() - start
      const routerCalls = readHandledTurnCount(env.coord)
      const usage = env.coord.residentRouter.getTokenUsage()
      const proof = assertRouterProof(env.coord, host, `exp3-${host}-${mode}`)
      const routerSids = collectAllRouterSessionIds(env.coord, env.homeDir, host, trackedSids, [])
      const raw = sumRawUsageForRun(env.homeDir, host, routerSids)
      await env.closeAll()
      return {
        mode,
        events: sequence.length,
        routerCalls,
        fastPathHits,
        totalMs,
        stepLatencyMs: stats(stepMs),
        usage: formatUsageRow(usage),
        usageDiff: diffUsage(usage, raw),
        proof,
      }
    } finally {
      if (prev === undefined) delete process.env.SA_DISABLE_FAST_PATH
      else process.env.SA_DISABLE_FAST_PATH = prev
      await env.closeAll().catch(() => {})
    }
  }

  const a = await runMode('A_full_fast_path')
  const b = await runMode('B_no_fast_path')
  const c = await runMode('C_single_session_serial')
  const callsSavedPct = b.routerCalls > 0 ? Number((((b.routerCalls - a.routerCalls) / b.routerCalls) * 100).toFixed(2)) : 0
  const cacheDiffPct = (b.usage.cachedInput ?? 0) > 0
    ? Number(((((b.usage.cachedInput ?? 0) - (a.usage.cachedInput ?? 0)) / (b.usage.cachedInput ?? 1)) * 100).toFixed(2))
    : 0
  const res = {
    experiment: 'exp3_fast_path_ablation',
    host,
    order: ['A_full_fast_path', 'B_no_fast_path', 'C_single_session_serial'],
    results: [a, b, c],
    summary: { callsSavedPct, cacheReadSavedPct: cacheDiffPct },
  }
  saveResult(`exp3-${host}`, res)
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function runExp4(host: 'agy-cli' | 'codex-cli'): Promise<Record<string, unknown>> {
  const levels = host === 'agy-cli' ? [1, 2, 4] : [1, 2]
  const rows: Array<Record<string, unknown>> = []
  for (const level of levels) {
    const runDir = join(BENCH_ROOT, `exp4-${host}-w${level}-${Date.now()}`)
    const env = buildCoord({ runDir, host, maxWorkers: level, useMemoryWorkers: false, softTimeoutMs: 45_000, hardTimeoutMs: 120_000 })
    await env.coord.start()
    try {
      const taskSpecs = Array.from({ length: level }, (_, idx) => (
        idx % 2 === 0
          ? {
              title: `只读分析-${idx + 1}`,
              instructions: `读取 orders_a.csv 并计算总 qty，完成后调用 sa_worker_report 汇报。不要改文件。`,
              mode: 'live_read' as const,
              role: 'worker' as const,
              targetPool: host,
            }
          : {
              title: `写文件-${idx + 1}`,
              instructions: `创建文件 worker_${idx + 1}.txt 写入 "ok-${idx + 1}"，然后 git add worker_${idx + 1}.txt && git commit -m "add worker_${idx + 1}"，最后调用 sa_worker_report 汇报。`,
              mode: 'write' as const,
              gitDeliveryMode: 'local_only' as const,
              role: 'worker' as const,
              targetPool: host,
            }
      ))
      const created = env.coord.domain.submit({
        opId: `e4-${host}-w${level}`,
        workspace: env.repoDir,
        message: `并发 ${level} 项任务`,
        channel: { surface: host, clientSessionId: 'e4-win' },
        tasks: taskSpecs,
      })
      const ids = created.map(t => t.id)
      const wallStart = Date.now()
      await env.coord.domain.dispatchTick(env.adapters)
      const fgLatencies: number[] = []
      const fgReplies: string[] = []
      for (const q of ['后台忙碌时简短回答：1+1 等于几？', '现在还有几个任务在运行？', '简短回答：TCP 是哪一层协议？']) {
        const t0 = Date.now()
        const r = await env.coord.residentRouter.handleTurn({
          surface: host,
          clientSessionId: 'e4-win',
          workspace: env.repoDir,
          text: q,
        })
        fgLatencies.push(Date.now() - t0)
        fgReplies.push(r.reply.slice(0, 60))
      }
      const statuses = await waitForAllTerminal(env.coord, env.adapters, ids, 240_000)
      const wallMs = Date.now() - wallStart
      const routerProof = assertRouterProof(env.coord, host, `exp4-${host}-w${level}`)
      const workerProofs = collectWorkerProofs(env.coord, env.homeDir, host)
      const workerSids = collectWorkerSessionIds(env.coord, env.homeDir, host)
      const routerUsage = env.coord.residentRouter.getTokenUsage()
      const totalWorkerTokens = workerProofs.reduce((acc, w) => acc + Number(w.ledgerTokens ?? 0), 0)
      const approvalStalls = ids.reduce((acc, id) => acc + env.coord.domain.store.listAttentions(id).filter(a => a.status === 'pending').length, 0)
      await env.closeAll()
      const workerRaw = sumRawUsageForRun(env.homeDir, host, workerSids)
      const row = {
        maxWorkers: level,
        taskIds: ids,
        statuses,
        wallMs,
        foregroundLatencyMs: stats(fgLatencies),
        foregroundSampleReplies: fgReplies,
        approvalStalls,
        routerTokens: routerUsage?.totalTokens ?? 0,
        workerLedgerTokens: totalWorkerTokens,
        workerRawTokens: workerRaw.totalTokens,
        routerProof,
        workerProofs,
      }
      rows.push(row)
      console.log(JSON.stringify(row))
    } catch (error) {
      await env.closeAll()
      throw error
    }
  }
  const res = { experiment: 'exp4_worker_concurrency', host, levels: rows }
  saveResult(`exp4-${host}`, res)
  return res
}

async function runExp5(host: 'agy-cli' | 'codex-cli'): Promise<Record<string, unknown>> {
  const milestones = new Set([10, 30, 50, 100])
  const maxTurns = host === 'agy-cli' ? 100 : 30
  const runDir = join(BENCH_ROOT, `exp5-${host}-warm-${Date.now()}`)
  const env = buildCoord({ runDir, host, maxWorkers: 2, useMemoryWorkers: true, softTimeoutMs: 45_000, hardTimeoutMs: 120_000 })
  await env.coord.start()
  const perTurnMs: number[] = []
  const milestoneRows: Array<Record<string, unknown>> = []
  const trackedSids = new Set<string>()
  let prevTotal = 0
  let prevCached = 0
  let prevInput = 0
  let prevOutput = 0
  try {
    for (let i = 1; i <= maxTurns; i++) {
      const t0 = Date.now()
      await env.coord.residentRouter.handleTurn({
        surface: host,
        clientSessionId: 'e5-warm',
        workspace: env.repoDir,
        text: `第 ${i} 条简短提问：只回复 ok-${i}，不要建工单。`,
      })
      const curSid = env.coord.residentRouter.getHostSessionId(host)
      if (curSid) trackedSids.add(curSid)
      const dt = Date.now() - t0
      perTurnMs.push(dt)
      const u = env.coord.residentRouter.getTokenUsage()
      const total = u?.totalTokens ?? 0
      const cached = u?.cachedInputTokens ?? 0
      const input = u?.inputTokens ?? 0
      const output = u?.outputTokens ?? 0
      if (i === 1 || milestones.has(i) || i === maxTurns) {
        milestoneRows.push({
          turn: i,
          turnLatencyMs: dt,
          cumulativeTotal: total,
          cumulativeUncached: Math.max(0, input - cached),
          cumulativeCached: cached,
          cumulativeOutput: output,
          deltaSinceLastMark: {
            total: total - prevTotal,
            input: input - prevInput,
            cached: cached - prevCached,
            output: output - prevOutput,
          },
          recentWindowMs: stats(perTurnMs.slice(-Math.min(10, perTurnMs.length))),
        })
        prevTotal = total
        prevInput = input
        prevCached = cached
        prevOutput = output
      }
    }
    const routerProof = assertRouterProof(env.coord, host, `exp5-${host}-warm`)
    const finalUsage = env.coord.residentRouter.getTokenUsage()
    const routerSids = collectAllRouterSessionIds(env.coord, env.homeDir, host, trackedSids, [])
    const raw = sumRawUsageForRun(env.homeDir, host, routerSids)
    await env.closeAll()

    const freshDir = join(BENCH_ROOT, `exp5-${host}-fresh-${Date.now()}`)
    const freshTurns = 10
    let freshTotalTokens = 0
    let freshTotalMs = 0
    for (let i = 1; i <= freshTurns; i++) {
      const fEnv = buildCoord({ runDir: join(freshDir, `t${i}`), host, maxWorkers: 2, useMemoryWorkers: true, softTimeoutMs: 45_000, hardTimeoutMs: 120_000 })
      await fEnv.coord.start()
      const t0 = Date.now()
      await fEnv.coord.residentRouter.handleTurn({
        surface: host,
        clientSessionId: `e5-fresh-${i}`,
        workspace: fEnv.repoDir,
        text: `第 ${i} 条简短提问：只回复 ok-${i}，不要建工单。`,
      })
      freshTotalMs += Date.now() - t0
      freshTotalTokens += fEnv.coord.residentRouter.getTokenUsage()?.totalTokens ?? 0
      await fEnv.closeAll()
    }

    const recallDir = join(BENCH_ROOT, `exp5-${host}-recall-${Date.now()}`)
    const verboseHistory = Array.from({ length: 20 }, (_, i) => `历史工单 T-${i + 1}：执行读取与校验，输出明细 ${'x'.repeat(180)}`).join('\n')
    const compactSummary = Array.from({ length: 20 }, (_, i) => `T-${i + 1}:completed(ref=ticket:T-${i + 1})`).join('; ')
    const rCompactEnv = buildCoord({ runDir: join(recallDir, 'compact'), host, maxWorkers: 2, useMemoryWorkers: true, softTimeoutMs: 45_000, hardTimeoutMs: 120_000 })
    await rCompactEnv.coord.start()
    const tCompact = Date.now()
    await rCompactEnv.coord.residentRouter.handleTurn({
      surface: host,
      clientSessionId: 'e5-compact',
      workspace: rCompactEnv.repoDir,
      text: `根据紧凑索引回答有多少条历史工单已完成（仅回复数字，不建单）：\n${compactSummary}`,
    })
    const compactMs = Date.now() - tCompact
    const compactUsage = rCompactEnv.coord.residentRouter.getTokenUsage()
    await rCompactEnv.closeAll()

    const rInlineEnv = buildCoord({ runDir: join(recallDir, 'inline'), host, maxWorkers: 2, useMemoryWorkers: true, softTimeoutMs: 45_000, hardTimeoutMs: 120_000 })
    await rInlineEnv.coord.start()
    const tInline = Date.now()
    await rInlineEnv.coord.residentRouter.handleTurn({
      surface: host,
      clientSessionId: 'e5-inline',
      workspace: rInlineEnv.repoDir,
      text: `根据完整历史明细回答有多少条历史工单已完成（仅回复数字，不建单）：\n${verboseHistory}`,
    })
    const inlineMs = Date.now() - tInline
    const inlineUsage = rInlineEnv.coord.residentRouter.getTokenUsage()
    await rInlineEnv.closeAll()

    const res = {
      experiment: 'exp5_long_context_growth',
      host,
      maxTurns,
      warmMilestones: milestoneRows,
      warmLatencyStats: stats(perTurnMs),
      warmUsageDiff: diffUsage(finalUsage, raw),
      routerProof,
      freshControl: {
        turns: freshTurns,
        totalTokens: freshTotalTokens,
        avgTokensPerTurn: Math.round(freshTotalTokens / freshTurns),
        totalMs: freshTotalMs,
        avgMsPerTurn: Math.round(freshTotalMs / freshTurns),
      },
      compactVsInlineControl: {
        compact: { ms: compactMs, usage: formatUsageRow(compactUsage) },
        inline: { ms: inlineMs, usage: formatUsageRow(inlineUsage) },
        tokenSavedPct: (inlineUsage?.totalTokens ?? 0) > 0
          ? Number(((((inlineUsage?.totalTokens ?? 0) - (compactUsage?.totalTokens ?? 0)) / (inlineUsage?.totalTokens ?? 1)) * 100).toFixed(2))
          : 0,
      },
    }
    saveResult(`exp5-${host}`, res)
    console.log(JSON.stringify(res, null, 2))
    return res
  } catch (error) {
    await env.closeAll()
    throw error
  }
}

async function main(): Promise<void> {
  ensureBenchDirs()
  const expArg = process.argv.find(a => a.startsWith('--exp='))?.slice(6) ?? 'pilot'
  const hostArg = process.argv.find(a => a.startsWith('--host='))?.slice(7) ?? 'both'
  const hosts: Array<'agy-cli' | 'codex-cli'> = hostArg === 'agy'
    ? ['agy-cli']
    : (hostArg === 'codex' ? ['codex-cli'] : ['agy-cli', 'codex-cli'])

  const runList = expArg === 'all' ? ['1', '2', '3', '4', '5'] : expArg.split(',').map(s => s.trim())
  for (const exp of runList) {
    for (const host of hosts) {
      console.log(`=== START exp=${exp} host=${host} ===`)
      if (exp === 'pilot') await runPilot(host)
      else if (exp === '1') await runExp1(host)
      else if (exp === '2') await runExp2(host)
      else if (exp === '3') await runExp3(host)
      else if (exp === '4') await runExp4(host)
      else if (exp === '5') await runExp5(host)
      else throw new Error(`未知实验参数: ${exp}`)
      console.log(`=== DONE exp=${exp} host=${host} ===`)
    }
  }
}

main().catch(error => {
  console.error('BENCHMARK_FAILED:', error)
  process.exit(1)
})
