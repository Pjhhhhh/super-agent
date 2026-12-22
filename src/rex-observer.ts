/** @author Pjh */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { connect } from 'node:net'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildAgyCliResumeCommand } from './adapters/agy-cli.ts'
import { buildCodexResumeCommand } from './adapters/codex-app-server.ts'
import {
  aggregateTokenUsage,
  isNoWorkspace,
  type AutoRoutePolicy,
  type PoolKey,
  type RouterSessionView,
  type TokenUsageSummary,
} from './contracts.ts'

const execFileAsync = promisify(execFile)

export const NO_WORKSPACE_LABEL = '无目录会话'

export interface BoardTicket {
  readonly id: string
  readonly poolKey: PoolKey
  readonly surface: PoolKey
  readonly workspace: string
  readonly title: string
  readonly status: string
  readonly mode?: string
  readonly threadId?: string | null
  readonly waitReason?: string | null
  readonly summary?: string | null
  readonly tokenUsage?: TokenUsageSummary | null
}

export interface BoardPool {
  readonly poolKey: PoolKey
  readonly maxWorkers: number
  readonly activeSlots: number
  readonly queuedCount: number
  readonly rateLimited: boolean
  readonly tokenUsage?: TokenUsageSummary | null
}

export interface BoardAttention {
  readonly id: string
  readonly ticketId: string
  readonly kind: string
  readonly prompt: string
  readonly status?: string
}

export interface BoardOutbox {
  readonly id: string
  readonly kind: string
  readonly ticketId?: string
  readonly text: string
  readonly status: string
}

export interface BoardSnapshot {
  readonly policy?: AutoRoutePolicy
  readonly pools: readonly BoardPool[]
  readonly routerSessions?: readonly RouterSessionView[]
  readonly routerSelfTokenUsage?: TokenUsageSummary | null
  readonly workerPoolTokenUsage?: TokenUsageSummary | null
  readonly totalTokenUsage?: TokenUsageSummary | null
  readonly tickets: readonly BoardTicket[]
  readonly attentions: readonly BoardAttention[]
  readonly outbox: readonly BoardOutbox[]
}

export interface BoardFilter {
  readonly workspace?: string
  readonly surface?: PoolKey
}

export function formatWorkspaceLabel(workspace: string): string {
  if (isNoWorkspace(workspace)) return NO_WORKSPACE_LABEL
  return basename(workspace) || workspace
}

export function formatTokenUsage(usage: TokenUsageSummary | null | undefined): string {
  if (!usage) return '未上报'
  const parts = [`in ${usage.inputTokens}`, `cached ${usage.cachedInputTokens}`, `out ${usage.outputTokens}`]
  if (usage.reasoningOutputTokens > 0) parts.push(`reason ${usage.reasoningOutputTokens}`)
  const subTotal = usage.subagentTokenUsage?.totalTokens ?? 0
  const workerTotal = usage.workerTokenUsage?.totalTokens ?? Math.max(0, usage.totalTokens - subTotal)
  const splitSuffix = subTotal > 0 ? ` [Worker ${workerTotal} + Subagent ${subTotal}]` : ''
  const cost = typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd)
    ? ` · $${usage.costUsd.toFixed(4)}`
    : ''
  return `${usage.totalTokens} tok (${parts.join(' / ')})${splitSuffix}${cost}`
}

export function buildTakeoverCommand(poolKey: PoolKey, threadId: string | null | undefined): string | null {
  if (!threadId) return null
  try {
    if (poolKey === 'codex-cli') return buildCodexResumeCommand(threadId)
    if (poolKey === 'agy-cli') {
      const agyCmd = buildAgyCliResumeCommand(threadId)
      return agyCmd ? `super-agent takeover ${threadId}` : null
    }
    return buildAgyCliResumeCommand(threadId)
  } catch {
    return null
  }
}

function matchesFilter(ticket: BoardTicket, filter: BoardFilter): boolean {
  if (filter.surface !== undefined && ticket.surface !== filter.surface) return false
  if (filter.workspace !== undefined && ticket.workspace !== filter.workspace) return false
  return true
}

export function formatStatusBoard(
  snapshot: BoardSnapshot,
  options: { readonly filter?: BoardFilter; readonly seq?: number; readonly recentEvents?: readonly string[] } = {},
): string {
  const filter = options.filter ?? {}
  const tickets = snapshot.tickets.filter(ticket => matchesFilter(ticket, filter))
  const visibleIds = new Set(tickets.map(ticket => ticket.id))
  const attentions = snapshot.attentions.filter(item => item.status !== 'resolved' && visibleIds.has(item.ticketId))
  const workerUsage = snapshot.workerPoolTokenUsage ?? aggregateTokenUsage(tickets.map(ticket => ticket.tokenUsage))
  const routerUsage = snapshot.routerSelfTokenUsage ?? null
  const totalUsage = snapshot.totalTokenUsage ?? aggregateTokenUsage([routerUsage, workerUsage])
  const policyText = snapshot.policy ? ` · 自动路由=${snapshot.policy.defaultMode}` : ''
  const lines: string[] = [
    `Super Agent 看板${options.seq !== undefined ? ` · seq ${options.seq}` : ''}${policyText} · Token 汇总: ${formatTokenUsage(totalUsage)}`,
  ]
  if (routerUsage || workerUsage) {
    lines.push(`分账: Router 协调 ${formatTokenUsage(routerUsage)} | Worker 执行 ${formatTokenUsage(workerUsage)}`)
  }

  lines.push('池:')
  for (const pool of snapshot.pools) {
    lines.push(
      `  ${pool.poolKey}  运行 ${pool.activeSlots}/${pool.maxWorkers}  排队 ${pool.queuedCount}${pool.rateLimited ? '  限流退避中' : ''}  Token: ${formatTokenUsage(pool.tokenUsage)}`,
    )
  }

  lines.push(`工单 (${tickets.length}):`)
  if (tickets.length === 0) lines.push('  （无）')
  for (const ticket of tickets) {
    lines.push(`  ${ticket.id}  [${ticket.status}]  ${ticket.surface}  ${formatWorkspaceLabel(ticket.workspace)}  ${ticket.title}`)
    lines.push(`      Token: ${formatTokenUsage(ticket.tokenUsage)}`)
    if (ticket.waitReason) lines.push(`      等待: ${ticket.waitReason}`)
    const takeover = buildTakeoverCommand(ticket.poolKey, ticket.threadId)
    if (takeover) lines.push(`      接管: ${takeover}`)
  }

  if (attentions.length > 0) {
    lines.push(`Attention (${attentions.length}):`)
    for (const item of attentions) lines.push(`  ${item.id}  ${item.ticketId}  ${item.kind}: ${item.prompt}`)
  }

  if (snapshot.routerSessions && snapshot.routerSessions.length > 0) {
    lines.push(`Router 主会话 (${snapshot.routerSessions.length}):`)
    for (const r of snapshot.routerSessions) {
      lines.push(
        `  ${r.clientSessionId.slice(0, 8)}  [${r.status}]  ${r.surface}  ${formatWorkspaceLabel(r.workspace)}  自身=${formatTokenUsage(r.selfTokenUsage)}  派生(${r.ticketIds.length})=${formatTokenUsage(r.spawnedWorkerTokenUsage)}`,
      )
    }
  }

  const receipts = snapshot.outbox.filter(item => item.ticketId === undefined || visibleIds.has(item.ticketId)).slice(-5)
  if (receipts.length > 0) {
    lines.push('Outbox 回投:')
    for (const item of receipts) lines.push(`  [${item.status}] ${item.ticketId ?? '-'} ${item.kind}: ${item.text}`)
  }

  if (options.recentEvents && options.recentEvents.length > 0) {
    lines.push('最近事件:')
    for (const entry of options.recentEvents) lines.push(`  ${entry}`)
  }
  return lines.join('\n')
}

interface ObserverFrame {
  readonly type: string
  readonly seq: number
  readonly data?: unknown
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function isTicketLike(value: Record<string, unknown>): boolean {
  return typeof value.id === 'string' && typeof value.poolKey === 'string' && typeof value.status === 'string'
}

function upsertById<T extends { readonly id: string }>(items: readonly T[], next: T): T[] {
  const index = items.findIndex(item => item.id === next.id)
  return index === -1 ? [...items, next] : items.map((item, i) => (i === index ? next : item))
}

class BoardState {
  seq = 0
  snapshot: BoardSnapshot = { pools: [], tickets: [], attentions: [], outbox: [] }
  readonly recent: string[] = []

  applySnapshot(frame: ObserverFrame): void {
    const data = asRecord(frame.data)
    this.seq = frame.seq
    const tickets = Array.isArray(data.tickets) ? data.tickets as BoardTicket[] : []
    this.snapshot = {
      ...(data.policy ? { policy: data.policy as AutoRoutePolicy } : {}),
      pools: Array.isArray(data.pools) ? data.pools as BoardPool[] : [],
      ...(Array.isArray(data.routerSessions) ? { routerSessions: data.routerSessions as RouterSessionView[] } : {}),
      routerSelfTokenUsage: (data.routerSelfTokenUsage as TokenUsageSummary | null | undefined) ?? null,
      workerPoolTokenUsage: (data.workerPoolTokenUsage as TokenUsageSummary | null | undefined)
        ?? aggregateTokenUsage(tickets.map(ticket => ticket.tokenUsage)),
      totalTokenUsage: (data.totalTokenUsage as TokenUsageSummary | null | undefined)
        ?? aggregateTokenUsage(tickets.map(ticket => ticket.tokenUsage)),
      tickets,
      attentions: Array.isArray(data.attentions) ? data.attentions as BoardAttention[] : [],
      outbox: Array.isArray(data.outbox) ? data.outbox as BoardOutbox[] : [],
    }
  }

  applyDelta(frame: ObserverFrame): void {
    if (frame.seq <= this.seq) return
    this.seq = frame.seq
    const data = asRecord(frame.data)
    let { tickets, attentions, pools } = this.snapshot
    let policy = this.snapshot.policy
    let routerSessions = this.snapshot.routerSessions
    let routerSelfTokenUsage = this.snapshot.routerSelfTokenUsage ?? null
    const incoming: Record<string, unknown>[] = []
    if (Array.isArray(data.tickets)) incoming.push(...data.tickets.map(asRecord))
    if (isTicketLike(asRecord(data.ticket))) incoming.push(asRecord(data.ticket))
    if (isTicketLike(data)) incoming.push(data)
    for (const raw of incoming) tickets = upsertById(tickets, raw as unknown as BoardTicket)
    if (Array.isArray(data.pools)) pools = data.pools as BoardPool[]
    if (data.policy && typeof data.policy === 'object') policy = data.policy as AutoRoutePolicy
    if (Array.isArray(data.routerSessions)) routerSessions = data.routerSessions as RouterSessionView[]
    if ('routerSelfTokenUsage' in data) {
      routerSelfTokenUsage = (data.routerSelfTokenUsage as TokenUsageSummary | null | undefined) ?? null
    }
    const outbox = Array.isArray(data.outbox) ? data.outbox as BoardOutbox[] : this.snapshot.outbox

    if (frame.type === 'worker.attention' && typeof data.ticketId === 'string') {
      attentions = upsertById(attentions, data as unknown as BoardAttention)
    }
    if (frame.type === 'attention.resolved') {
      const resolvedTicket = asRecord(data.ticket)
      attentions = attentions.filter(item => item.ticketId !== resolvedTicket.id)
    }
    const poolUsageMap = new Map<PoolKey, TokenUsageSummary | null>()
    for (const key of ['agy-app', 'agy-cli', 'codex-cli'] as const) {
      poolUsageMap.set(key, aggregateTokenUsage(tickets.filter(t => t.poolKey === key).map(t => t.tokenUsage)))
    }
    pools = pools.map(pool => ({ ...pool, tokenUsage: poolUsageMap.get(pool.poolKey) ?? pool.tokenUsage ?? null }))
    const workerPoolTokenUsage = aggregateTokenUsage(tickets.map(ticket => ticket.tokenUsage))
    this.snapshot = {
      ...(policy ? { policy } : {}),
      pools,
      ...(routerSessions ? { routerSessions } : {}),
      routerSelfTokenUsage,
      workerPoolTokenUsage,
      totalTokenUsage: aggregateTokenUsage([routerSelfTokenUsage, workerPoolTokenUsage]),
      tickets,
      attentions,
      outbox,
    }

    const subject = incoming[0]?.id ?? (typeof data.ticketId === 'string' ? data.ticketId : '')
    this.recent.push(`#${frame.seq} ${frame.type}${subject ? ` ${String(subject)}` : ''}`)
    if (this.recent.length > 5) this.recent.shift()
  }
}

export interface WatchObserverOptions {
  readonly socketPath: string
  readonly once?: boolean
  readonly filter?: BoardFilter
  readonly out?: { write(chunk: string): unknown; readonly isTTY?: boolean }
  readonly signal?: AbortSignal
  readonly retryMs?: number
  readonly connectTimeoutMs?: number
}

function readFrames(socketPath: string, onFrame: (frame: ObserverFrame) => 'stop' | void, signal?: AbortSignal): Promise<'closed' | 'stopped' | 'aborted'> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let buffer = ''
    let connected = false
    let finished = false
    const finish = (result: 'closed' | 'stopped' | 'aborted') => {
      if (finished) return
      finished = true
      signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      resolve(result)
    }
    const onAbort = () => finish('aborted')
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.setEncoding('utf8')
    socket.once('connect', () => { connected = true })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line) continue
        let frame: ObserverFrame
        try {
          frame = JSON.parse(line) as ObserverFrame
        } catch {
          continue
        }
        if (onFrame(frame) === 'stop') {
          finish('stopped')
          return
        }
      }
    })
    socket.on('error', error => {
      if (finished) return
      finished = true
      signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      if (connected) resolve('closed')
      else reject(error)
    })
    socket.on('close', () => finish('closed'))
  })
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

export async function runWatchObserver(options: WatchObserverOptions): Promise<void> {
  const out = options.out ?? process.stdout
  const clear = out.isTTY === true
  const filter = options.filter ?? {}
  const state = new BoardState()
  const render = () => {
    const board = formatStatusBoard(state.snapshot, { filter, seq: state.seq, recentEvents: state.recent })
    out.write(`${clear ? '\x1b[2J\x1b[H' : ''}${board}\n`)
  }

  if (options.once) {
    let received = false
    const result = await readFrames(options.socketPath, frame => {
      if (frame.type !== 'snapshot') return
      state.applySnapshot(frame)
      received = true
      return 'stop'
    }, options.signal)
    if (!received) throw new Error(`events.sock 未下发 snapshot（${result}）: ${options.socketPath}`)
    render()
    return
  }

  const retryMs = options.retryMs ?? 1000
  while (!options.signal?.aborted) {
    try {
      const result = await readFrames(options.socketPath, frame => {
        if (frame.type === 'snapshot') state.applySnapshot(frame)
        else state.applyDelta(frame)
        render()
      }, options.signal)
      if (result === 'aborted') return
    } catch {
      out.write(`等待 Coordinator 事件流 ${options.socketPath} …\n`)
    }
    await delay(retryMs, options.signal)
  }
}

export interface RexObserverOptions {
  readonly homeDir?: string
  readonly dryRun?: boolean
  readonly rexBin?: string
  readonly env?: NodeJS.ProcessEnv
  readonly observerCommand?: readonly string[]
}

export interface RexObserverLaunch {
  readonly dryRun: boolean
  readonly mode: 'split' | 'new'
  readonly command: readonly string[]
}

export function defaultObserverCommand(homeDir?: string): string[] {
  const entry = fileURLToPath(new URL('./cli.ts', import.meta.url))
  return [process.execPath, '--import', 'tsx', entry, 'watch', ...(homeDir ? ['--home', homeDir] : [])]
}

export async function launchRexObserver(options: RexObserverOptions = {}): Promise<RexObserverLaunch> {
  const env = options.env ?? process.env
  const rexBin = options.rexBin ?? 'rex'
  const observer = options.observerCommand ?? defaultObserverCommand(options.homeDir)
  const anchor = env.REX_BLOCK?.trim()
  const rexArgs = anchor
    ? ['split', '-b', anchor, '--split=right', '--focus=false', '--', ...observer]
    : ['new', 'super-agent', '--', ...observer]
  const launch: RexObserverLaunch = {
    dryRun: options.dryRun === true,
    mode: anchor ? 'split' : 'new',
    command: [rexBin, ...rexArgs],
  }
  if (!launch.dryRun) await execFileAsync(rexBin, rexArgs, { env })
  return launch
}
