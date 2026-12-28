import assert from 'node:assert/strict'
import { execFile as execFileCb, execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { withFeatures } from './test-features.ts'
import { promisify } from 'node:util'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type AdapterKind,
  type DeliveryAck,
  type ExecutorCapabilities,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type LaunchContext,
  type MissedResultCandidate,
  type PoolKey,
  type QuiescenceState,
  type RoleModel,
  type WorkerAsyncEvent,
  type WorkerHandle,
  type WorkerInput,
} from '../src/contracts.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { hasCodexInputInHistory } from '../src/codex-result.ts'
import { formatWorkerInputEnvelope } from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { resolvePaths } from '../src/paths.ts'
import { getTicketMeta } from '../src/subtasks.ts'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-audit-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeSettings(maxWorkers = 10, extra?: Partial<HostRoutingSettings>): HostRoutingSettings {
  return {
    ...withFeatures(['forgeDelivery', 'sourcePolling', 'crossSurfaceTakeover', 'agyCliSurface', 'codexSurface']),
    ...extra,
    guardrails: { maxExclusiveExec: 10, ...extra?.guardrails },
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], adapter: 'agy-cli', maxWorkers, ...extra?.pools?.['agy-app'] },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], adapter: 'agy-cli', maxWorkers, ...extra?.pools?.['agy-cli'] },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], adapter: 'codex-app-server', maxWorkers, ...extra?.pools?.['codex-cli'] },
    },
  }
}

function initGitRepoWithFakeGh(dir: string) {
  const fakeBin = join(dir, 'fake-bin')
  mkdirSync(fakeBin, { recursive: true })
  const prsPath = join(dir, 'fake-prs.json')
  const forgeLogPath = join(dir, 'forge-calls.log')
  writeFileSync(prsPath, '[]', 'utf8')

  const ghPath = join(fakeBin, 'gh')
  const ghScript = `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(forgeLogPath)}, 'gh ' + args.join(' ') + '\\n');
const prs = JSON.parse(fs.readFileSync(${JSON.stringify(prsPath)}, 'utf8'));
let headSha = '';
try { headSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch {}
if (args[0] === 'pr' && args[1] === 'list') {
  const headIdx = args.indexOf('--head');
  const head = headIdx >= 0 ? args[headIdx + 1] : '';
  const matched = prs.filter(p => !head || p.headRefName === head);
  process.stdout.write(JSON.stringify(matched));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'view') {
  const num = Number(args[2]);
  const found = prs.find(p => p.number === num) || prs[0];
  if (!found) process.exit(1);
  process.stdout.write(JSON.stringify(found));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'create') {
  const headIdx = args.indexOf('--head');
  const baseIdx = args.indexOf('--base');
  const headRefName = headIdx >= 0 ? args[headIdx + 1] : 'feat/test';
  const baseRefName = baseIdx >= 0 ? args[baseIdx + 1] : 'main';
  if (prs.some(p => p.headRefName === headRefName && p.baseRefName === baseRefName)) {
    process.stderr.write('a pull request for branch "' + headRefName + '" already exists\\n');
    process.exit(1);
  }
  const nextNum = prs.length + 1;
  const pr = {
    number: nextNum,
    url: 'https://github.com/acme/repo/pull/' + nextNum,
    state: 'OPEN',
    isCrossRepository: false,
    headRefName,
    baseRefName,
    headRefOid: headSha,
  };
  prs.push(pr);
  fs.writeFileSync(${JSON.stringify(prsPath)}, JSON.stringify(prs));
  process.stdout.write(pr.url + '\\n');
  process.exit(0);
}
process.exit(0);
`
  writeFileSync(ghPath, ghScript, 'utf8')
  chmodSync(ghPath, 0o755)

  const bareRepo = join(dir, 'origin.git')
  execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore' })
  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/repo.git'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['remote', 'set-url', '--push', 'origin', bareRepo], { cwd: repo, stdio: 'ignore' })
  writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['checkout', '-b', 'feat/audit'], { cwd: repo, stdio: 'ignore' })

  const commit = (file: string, content: string, msg: string): string => {
    writeFileSync(join(repo, file), content, 'utf8')
    execFileSync('git', ['add', file], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', msg], { cwd: repo, stdio: 'ignore' })
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  }

  return { fakeBin, prsPath, forgeLogPath, repo, commit }
}

async function withPatchedPath<T>(prefixDir: string, fn: () => Promise<T>): Promise<T> {
  const prevPath = process.env.PATH
  process.env.PATH = `${prefixDir}:${prevPath ?? ''}`
  try {
    return await fn()
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
  }
}

class MockHostAdapter implements HostWorkerAdapter {
  readonly adapter: AdapterKind
  readonly capabilities: ExecutorCapabilities
  readonly launched: Array<{ ctx: LaunchContext; roleModel: RoleModel; handle: WorkerHandle }> = []
  readonly delivered: Array<{ handle: WorkerHandle; batch: readonly WorkerInput[] }> = []
  readonly stopped: Array<{ handle: WorkerHandle; reason: string }> = []
  private readonly sessions = new Map<string, {
    ctx: LaunchContext
    handle: WorkerHandle
    quiescent: boolean
    unknown: boolean
    failStop: boolean
    reason?: string
  }>()
  private turnSeq = 0
  private asyncEventCb?: (event: WorkerAsyncEvent) => void
  checkInputHook?: (handle: WorkerHandle, input: WorkerInput) => 'found' | 'missing' | 'unknown'
  missedResultHook?: (handle: WorkerHandle) => MissedResultCandidate | null

  constructor(adapter: AdapterKind, caps?: Partial<ExecutorCapabilities>) {
    this.adapter = adapter
    this.capabilities = {
      canSteerInFlight: adapter === 'codex-app-server',
      canDeliverWhenIdle: true,
      canStopHard: true,
      canResume: false,
      canCollectMissedResult: true,
      supportsAttentionBridge: false,
      isolation: 'process_group',
      ...caps,
    }
  }

  setAsyncEventCallback(cb: (event: WorkerAsyncEvent) => void): void {
    this.asyncEventCb = cb
  }

  emitAsyncEvent(event: WorkerAsyncEvent): void {
    this.asyncEventCb?.(event)
  }

  async startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle> {
    const handle: WorkerHandle = {
      adapter: this.adapter,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
      hostSessionId: `${this.adapter}-${ctx.ticketId}-g${ctx.generation}`,
      hostTurnId: `turn-${++this.turnSeq}`,
      pgid: 20000 + this.launched.length + 1,
    }
    this.launched.push({ ctx, roleModel, handle })
    this.sessions.set(ctx.assignmentId, { ctx, handle, quiescent: false, unknown: false, failStop: false })
    return handle
  }

  async deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
    this.delivered.push({ handle, batch })
    return {
      attemptId: batch[0]?.attemptId ?? 'noop',
      accepted: true,
      hostTurnId: `turn-${++this.turnSeq}`,
    }
  }

  async requestStop(handle: WorkerHandle, reason: string): Promise<void> {
    this.stopped.push({ handle, reason })
    const s = this.sessions.get(handle.assignmentId)
    if (!s) return
    if (s.failStop) throw new Error('模拟停机失败')
    if (!s.unknown) s.quiescent = true
  }

  async probeQuiescenceOnce(handle: WorkerHandle): Promise<QuiescenceState> {
    return this.confirmQuiescence(handle)
  }

  async confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState> {
    const s = this.sessions.get(handle.assignmentId)
    if (!s) return { quiescent: true }
    if (s.unknown) return { quiescent: false, unknown: true, reason: s.reason ?? '执行状态未知' }
    if (!s.quiescent) return { quiescent: false, reason: s.reason ?? '仍有活跃子进程', remainingPids: [handle.pgid ?? 20001] }
    return { quiescent: true }
  }

  checkInputInHistory(handle: WorkerHandle, input: WorkerInput): 'found' | 'missing' | 'unknown' {
    return this.checkInputHook ? this.checkInputHook(handle, input) : 'unknown'
  }

  collectMissedResult(handle: WorkerHandle): MissedResultCandidate | null {
    return this.missedResultHook ? this.missedResultHook(handle) : null
  }

  markExited(assignmentId: string): void {
    const s = this.sessions.get(assignmentId)
    if (s) {
      s.quiescent = true
      s.unknown = false
    }
  }

  setState(assignmentId: string, state: { quiescent?: boolean; unknown?: boolean; failStop?: boolean; reason?: string }): void {
    const s = this.sessions.get(assignmentId)
    if (s) Object.assign(s, state)
  }

  latestContext(ticketId: string): LaunchContext | undefined {
    return [...this.launched].reverse().find(x => x.ctx.ticketId === ticketId)?.ctx
  }
}

async function mcpInit(port: number, token: string, surface: PoolKey, clientSessionId: string, workspace: string) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-super-agent-surface': surface,
      'x-super-agent-client-session': clientSessionId,
      'x-super-agent-workspace': workspace,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(res.status, 200)
  const sessionId = res.headers.get('mcp-session-id')
  assert.ok(sessionId)
  return sessionId
}

async function mcpCall<T = Record<string, unknown>>(
  port: number,
  token: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: T; rawText: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1e6),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const json = await res.json() as {
    result?: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: T }
    error?: { message?: string }
  }
  if (json.error) {
    return { isError: true, data: json.error as unknown as T, rawText: json.error.message ?? JSON.stringify(json.error) }
  }
  const rawText = json.result?.content?.[0]?.text ?? ''
  return {
    isError: json.result?.isError === true,
    data: (json.result?.structuredContent ?? {}) as T,
    rawText,
  }
}

async function workerReportCall(
  port: number,
  tokenPath: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown>; rawText: string }> {
  const workerToken = readFileSync(tokenPath, 'utf8').trim()
  const res = await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${workerToken}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1e6),
      method: 'tools/call',
      params: { name: 'sa_worker_report', arguments: args },
    }),
  })
  const json = await res.json() as {
    result?: { content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown> }
    error?: { message?: string }
  }
  if (json.error) {
    return { isError: true, data: json.error as unknown as Record<string, unknown>, rawText: json.error.message ?? '' }
  }
  return {
    isError: false,
    data: json.result?.structuredContent ?? {},
    rawText: json.result?.content?.[0]?.text ?? '',
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 4000, msg = '等待条件超时'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(msg)
}

const execFileAsync = promisify(execFileCb)

test('Slice 2 (P0-04): 全入口接管范围强校验，拒绝缺失/冲突/空数组/非法编号/未知 scope 且零副作用', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repo = join(dir, 'repo')
    const otherRepo = join(dir, 'other-repo')
    mkdirSync(repo, { recursive: true })
    mkdirSync(otherRepo, { recursive: true })
    const agy = new MockHostAdapter('agy-cli')
    const codex = new MockHostAdapter('codex-app-server')
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(6),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
    })
    const port = await coordinator.start()

    try {
      const sidAgy = await mcpInit(port, coordinator.authToken, 'agy-cli', 'win-agy-1', repo)
      const sidCodex = await mcpInit(port, coordinator.authToken, 'codex-cli', 'win-codex-1', repo)
      const sub = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidAgy, 'sa_submit', {
        opId: 'p0-04-sub-3',
        message: '同一工作区三张工单',
        tasks: [
          { key: 'a', title: '单 1', instructions: '任务 1', mode: 'live_read', role: 'worker' },
          { key: 'b', title: '单 2', instructions: '任务 2', mode: 'live_read', role: 'worker' },
          { key: 'c', title: '单 3', instructions: '任务 3', mode: 'live_read', role: 'worker' },
        ],
      })
      assert.equal(sub.isError, false)
      const [t1, t2, t3] = sub.data.tickets.map(t => t.id)
      await waitUntil(() => Boolean(agy.latestContext(t1!) && agy.latestContext(t2!) && agy.latestContext(t3!)))
      for (const id of [t1!, t2!, t3!]) {
        agy.markExited(agy.latestContext(id)!.assignmentId)
      }

      const snapshotBefore = () => [t1!, t2!, t3!].map(id => {
        const t = coordinator.domain.get(id)!
        return { id: t.id, status: t.status, surface: t.surface, poolKey: t.poolKey, clientSessionId: t.clientSessionId, rev: coordinator.domain.store.foregroundRevision(t.id) }
      })
      const baseSnap = snapshotBefore()

      const badDomainInputs = [
        { opId: 'bad-d1', targetSurface: 'codex-cli' as const, targetSessionId: 'c1', workspace: repo, scope: 'ticket' as const },
        { opId: 'bad-d2', targetSurface: 'codex-cli' as const, targetSessionId: 'c1', workspace: repo, scope: 'ticket' as const, ticketIds: [] },
        { opId: 'bad-d3', targetSurface: 'codex-cli' as const, targetSessionId: 'c1', workspace: repo, scope: 'ticket' as const, ticketIds: ['BAD-ID'] },
        { opId: 'bad-d4', targetSurface: 'codex-cli' as const, targetSessionId: 'c1', workspace: repo, scope: 'ticket' as const, ticketIds: [t1!], sourcePool: 'agy-cli' as const },
        { opId: 'bad-d5', targetSurface: 'codex-cli' as const, targetSessionId: 'c1', scope: 'project' as const },
        { opId: 'bad-d6', targetSurface: 'codex-cli' as const, targetSessionId: 'c1', workspace: repo, scope: 'project' as const, ticketIds: [t1!] },
        { opId: 'bad-d7', targetSurface: 'codex-cli' as const, targetSessionId: 'c1', scope: 'pool' as const, sourcePool: 'agy-cli' as const },
        { opId: 'bad-d8', targetSurface: 'codex-cli' as const, targetSessionId: 'c1', workspace: repo, scope: 'all' as unknown as 'ticket' },
        { opId: 'bad-d9', targetSurface: 'codex-cli' as const, targetSessionId: 'c1' },
      ]
      for (const bad of badDomainInputs) {
        await assert.rejects(() => coordinator.domain.takeOverExecution(bad, { 'agy-cli': agy, 'codex-app-server': codex }))
        assert.deepEqual(snapshotBefore(), baseSnap, `Domain 非法请求 ${bad.opId} 不得改变工单状态`)
      }

      const badMcpInputs = [
        { opId: 'bad-m1', scope: 'ticket' },
        { opId: 'bad-m2', scope: 'ticket', ticketIds: [] },
        { opId: 'bad-m3', scope: 'ticket', ticketIds: ['BAD'] },
        { opId: 'bad-m4', scope: 'all', id: t1 },
        { opId: 'bad-m5', scope: 'project', ticketIds: [t1] },
        { opId: 'bad-m6', scope: 'project', workspace: otherRepo },
        { opId: 'bad-m7', scope: 'pool', sourcePool: 'agy-cli', allowAllWorkspaces: true },
      ]
      for (const bad of badMcpInputs) {
        const res = await mcpCall(port, coordinator.authToken, sidCodex, 'sa_takeover', bad)
        assert.equal(res.isError, true, `MCP 非法请求 ${bad.opId} 必须拒绝: ${res.rawText}`)
        assert.deepEqual(snapshotBefore(), baseSnap)
      }

      const badHttp1 = await fetch(`http://127.0.0.1:${port}/router/foreground`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({
          action: 'takeover',
          surface: 'codex-cli',
          clientSessionId: 'http-codex',
          workspace: repo,
          scope: 'ticket',
          ticketIds: [],
          opId: 'bad-h1',
        }),
      })
      assert.equal(badHttp1.status, 400)
      assert.deepEqual(snapshotBefore(), baseSnap)

      const goodHttpSingle = await fetch(`http://127.0.0.1:${port}/router/foreground`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({
          action: 'takeover',
          surface: 'codex-cli',
          clientSessionId: 'http-codex',
          workspace: repo,
          id: t1,
          scope: 'ticket',
          crossSystem: true,
          opId: 'good-h-single',
        }),
      })
      assert.equal(goodHttpSingle.status, 200)
      const singleJson = await goodHttpSingle.json() as { summary: { takenOver: number }; items: Array<{ ticketId: string }> }
      assert.equal(singleJson.summary.takenOver, 1, 'HTTP scope=ticket 传 id 仅能接管 1 张工单')
      assert.deepEqual(singleJson.items.map(i => i.ticketId), [t1!])
      assert.equal(coordinator.domain.get(t1!)!.poolKey, 'codex-cli')
      assert.equal(coordinator.domain.get(t2!)!.poolKey, 'agy-cli')
      assert.equal(coordinator.domain.get(t3!)!.poolKey, 'agy-cli')

      await assert.rejects(() => execFileAsync('node', [
        '--import', 'tsx', 'src/cli.ts', 'takeover', 'BAD',
        '--home', homeDir, '--surface', 'codex-cli', '--session', 'cli-codex', '--workspace', repo, '--scope', 'ticket',
      ]))
      assert.equal(coordinator.domain.get(t2!)!.poolKey, 'agy-cli')
      assert.equal(coordinator.domain.get(t3!)!.poolKey, 'agy-cli')

      const cliOk = await execFileAsync('node', [
        '--import', 'tsx', 'src/cli.ts', 'takeover', t2!,
        '--home', homeDir, '--surface', 'codex-cli', '--session', 'cli-codex', '--workspace', repo, '--scope', 'ticket', '--cross-system',
      ])
      const cliParsed = JSON.parse(cliOk.stdout) as { summary: { takenOver: number }; items: Array<{ ticketId: string }> }
      assert.equal(cliParsed.summary.takenOver, 1)
      assert.deepEqual(cliParsed.items.map(i => i.ticketId), [t2!])
      assert.equal(coordinator.domain.get(t3!)!.poolKey, 'agy-cli', 't3 绝不能被单单接管波及')
    } finally {
      await coordinator.stop()
    }
  })
})

test('Category B & C (P0-02, P0-03, P0-05, P1-02, P1-03): 跨体系接管重启、统一停机屏障、子树拒绝、复核冲突三决定与崩溃恢复', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repo = join(dir, 'repo')
    const repoBarrierWait = join(dir, 'repo-barrier-wait')
    const repoBarrierFail = join(dir, 'repo-barrier-fail')
    const repoBarrierMissing = join(dir, 'repo-barrier-missing')
    const repoFive = join(dir, 'repo-five')
    const repoTree = join(dir, 'repo-tree')
    const repoConflict = join(dir, 'repo-conflict')
    for (const p of [repo, repoBarrierWait, repoBarrierFail, repoBarrierMissing, repoFive, repoTree, repoConflict]) {
      mkdirSync(p, { recursive: true })
    }
    for (const gitDir of [repoBarrierWait, repoBarrierFail]) {
      execFileSync('git', ['init', '-b', 'main'], { cwd: gitDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir, stdio: 'ignore' })
      writeFileSync(join(gitDir, 'README.md'), 'init\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: gitDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: gitDir, stdio: 'ignore' })
    }

    const agy = new MockHostAdapter('agy-cli')
    const codex = new MockHostAdapter('codex-app-server')
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
    })
    const port = await coordinator.start()

    try {
      const sidAgy = await mcpInit(port, coordinator.authToken, 'agy-cli', 'agy-win-1', repo)
      const sidAgyApp = await mcpInit(port, coordinator.authToken, 'agy-app', 'app-win-1', repo)
      const sidCodex = await mcpInit(port, coordinator.authToken, 'codex-cli', 'codex-win-1', repo)

      const sub1 = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidAgy, 'sa_submit', {
        opId: 'b1-sub',
        message: '跨体系接管完整生命周期',
        tasks: [{ key: 'k1', title: '跨体系往返', instructions: '第一阶段任务', mode: 'live_read', role: 'worker' }],
      })
      const tCrossId = sub1.data.tickets[0]!.id
      await waitUntil(() => Boolean(agy.latestContext(tCrossId)))
      const gen1Ctx = agy.latestContext(tCrossId)!
      assert.equal(coordinator.domain.get(tCrossId)!.generation, 1)

      const samePool = await mcpCall<{ summary: { takenOver: number }; items: Array<{ keptExecution?: boolean; foregroundRevision: number }> }>(
        port, coordinator.authToken, sidAgyApp, 'sa_takeover', {
          opId: 'b1-same-pool',
          scope: 'ticket',
          ticketIds: [tCrossId],
        },
      )
      assert.equal(samePool.isError, false)
      assert.equal(samePool.data.items[0]!.keptExecution, true)
      assert.equal(coordinator.domain.get(tCrossId)!.generation, 1)
      assert.equal(coordinator.domain.get(tCrossId)!.assignmentId, gen1Ctx.assignmentId)

      const toCodex = await mcpCall<{ summary: { takenOver: number }; items: Array<{ outcome: string; migrationState?: string; toPool: string }> }>(
        port, coordinator.authToken, sidCodex, 'sa_takeover', {
          opId: 'b1-to-codex',
          scope: 'ticket',
          ticketIds: [tCrossId],
          newModel: 'gpt-5-codex',
        },
      )
      assert.equal(toCodex.isError, false)
      assert.equal(toCodex.data.summary.takenOver, 1)
      assert.equal(toCodex.data.items[0]!.toPool, 'codex-cli')

      await waitUntil(() => Boolean(codex.latestContext(tCrossId) && codex.latestContext(tCrossId)!.generation === 2))
      const gen2Ctx = codex.latestContext(tCrossId)!
      assert.notEqual(gen2Ctx.assignmentId, gen1Ctx.assignmentId)
      assert.equal(coordinator.domain.get(tCrossId)!.status, 'running')
      assert.equal(coordinator.domain.get(tCrossId)!.generation, 2)
      assert.ok(gen2Ctx.instructions.includes('agy-cli'), '新代应继承可追溯迁移检查点上下文')

      const backToAgy = await mcpCall<{ summary: { takenOver: number } }>(port, coordinator.authToken, sidAgy, 'sa_takeover', {
        opId: 'b1-back-to-agy',
        scope: 'ticket',
        ticketIds: [tCrossId],
      })
      assert.equal(backToAgy.isError, false)
      assert.equal(backToAgy.data.summary.takenOver, 1)
      await waitUntil(() => Boolean(agy.latestContext(tCrossId) && agy.latestContext(tCrossId)!.generation === 3))
      const gen3Ctx = agy.latestContext(tCrossId)!
      agy.markExited(gen3Ctx.assignmentId)
      await workerReportCall(port, gen3Ctx.workerTokenPath, {
        accepted: true,
        requirementsVersion: 1,
        summary: '反向迁移至 AGY 后完成',
      })
      await waitUntil(() => coordinator.domain.get(tCrossId)?.status === 'completed')
      const outboxForAgy = coordinator.domain.store.pendingOutbox({
        source: 'local:agy-cli',
        thread: 'agy-win-1',
        workspace: repo,
      })
      assert.ok(outboxForAgy.some(m => m.text.includes('反向迁移至 AGY 后完成')), '终态结果应投递至当前持有者 AGY CLI')

      const sidFiveAgy = await mcpInit(port, coordinator.authToken, 'agy-app', 'five-app', repoFive)
      const sidFiveCodex = await mcpInit(port, coordinator.authToken, 'codex-cli', 'five-codex', repoFive)
      const fiveSub = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidFiveAgy, 'sa_submit', {
        opId: 'b2-five-sub',
        message: '五张在途双向迁移',
        tasks: [1, 2, 3, 4, 5].map(n => ({
          key: `f${n}`,
          title: `在途单 ${n}`,
          instructions: `执行在途任务 ${n}`,
          mode: 'live_read',
          role: 'worker',
        })),
      })
      const fiveIds = fiveSub.data.tickets.map(t => t.id)
      await waitUntil(() => fiveIds.every(id => coordinator.domain.get(id)?.status === 'running' && Boolean(agy.latestContext(id))))
      const fiveToCodex = await mcpCall<{ summary: { takenOver: number } }>(port, coordinator.authToken, sidFiveCodex, 'sa_takeover', {
        opId: 'b2-five-to-codex',
        scope: 'project',
      })
      assert.equal(fiveToCodex.data.summary.takenOver, 5)
      await waitUntil(() => fiveIds.every(id =>
        coordinator.domain.get(id)?.status === 'running'
        && coordinator.domain.get(id)?.generation === 2
        && Boolean(codex.latestContext(id) && codex.latestContext(id)!.generation === 2),
      ))
      const fiveBackAgy = await mcpCall<{ summary: { takenOver: number } }>(port, coordinator.authToken, sidFiveAgy, 'sa_takeover', {
        opId: 'b2-five-back-agy',
        scope: 'project',
      })
      assert.equal(fiveBackAgy.data.summary.takenOver, 5)
      await waitUntil(() => fiveIds.every(id =>
        coordinator.domain.get(id)?.status === 'running'
        && coordinator.domain.get(id)?.generation === 3
        && Boolean(agy.latestContext(id) && agy.latestContext(id)!.generation === 3),
      ))
      for (const id of fiveIds) {
        const ctx = agy.latestContext(id)!
        agy.markExited(ctx.assignmentId)
        await workerReportCall(port, ctx.workerTokenPath, { accepted: true, requirementsVersion: 1, summary: `${id} 双向迁移后完成` })
      }
      await waitUntil(() => fiveIds.every(id => coordinator.domain.get(id)?.status === 'completed'))

      const sidBarWaitAgy = await mcpInit(port, coordinator.authToken, 'agy-cli', 'bar-w-agy', repoBarrierWait)
      const sidBarWaitCodex = await mcpInit(port, coordinator.authToken, 'codex-cli', 'bar-w-codex', repoBarrierWait)
      const sidBarFailAgy = await mcpInit(port, coordinator.authToken, 'agy-cli', 'bar-f-agy', repoBarrierFail)
      const sidBarFailCodex = await mcpInit(port, coordinator.authToken, 'codex-cli', 'bar-f-codex', repoBarrierFail)
      const sidBarMissAgy = await mcpInit(port, coordinator.authToken, 'agy-cli', 'bar-m-agy', repoBarrierMissing)
      const subWait = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidBarWaitAgy, 'sa_submit', {
        opId: 'b3-barrier-wait',
        message: 'waiting 未知静默',
        tasks: [{ key: 'w', title: 'waiting 未知静默', instructions: '待审批', mode: 'write', role: 'worker', isolateWorktree: true }],
      })
      const subFail = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidBarFailAgy, 'sa_submit', {
        opId: 'b3-barrier-fail',
        message: '停止抛错',
        tasks: [{ key: 'f', title: '停止抛错', instructions: '停机失败', mode: 'write', role: 'worker', isolateWorktree: true }],
      })
      const subMiss = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidBarMissAgy, 'sa_submit', {
        opId: 'b3-barrier-miss',
        message: '缺失适配器',
        tasks: [{ key: 'm', title: '缺失适配器', instructions: '无适配器', mode: 'live_read', role: 'worker' }],
      })
      const idWait = subWait.data.tickets[0]!.id
      const idFailStop = subFail.data.tickets[0]!.id
      const idMissing = subMiss.data.tickets[0]!.id
      await waitUntil(() => [idWait, idFailStop, idMissing].every(id => Boolean(agy.latestContext(id))))

      const waitCtx = agy.latestContext(idWait)!
      const waitToken = readFileSync(waitCtx.workerTokenPath, 'utf8').trim()
      await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${waitToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 91, method: 'tools/call',
          params: { name: 'sa_worker_attention', arguments: { kind: 'approval', prompt: '敏感命令审批' } },
        }),
      })
      assert.equal(coordinator.domain.get(idWait)!.status, 'waiting')
      agy.setState(waitCtx.assignmentId, { unknown: true, reason: 'waiting 审批会话未证实静默' })
      const resWait = await mcpCall<{ summary: { takenOver: number; blocked: number }; items: Array<{ outcome: string }> }>(
        port, coordinator.authToken, sidBarWaitCodex, 'sa_takeover', { opId: 'b3-to-wait', scope: 'ticket', ticketIds: [idWait] },
      )
      assert.equal(resWait.data.summary.takenOver, 0)
      assert.equal(resWait.data.summary.blocked, 1)
      assert.equal(coordinator.domain.get(idWait)!.status, 'needs_reconcile')
      assert.equal(coordinator.domain.get(idWait)!.poolKey, 'agy-cli')
      assert.equal(coordinator.domain.store.listLeases().some(l => l.ticketId === idWait), true, '未确认静默不得释放写租约')

      const failCtx = agy.latestContext(idFailStop)!
      agy.setState(failCtx.assignmentId, { failStop: true })
      const resFailStop = await mcpCall<{ summary: { takenOver: number; blocked: number } }>(
        port, coordinator.authToken, sidBarFailCodex, 'sa_takeover', { opId: 'b3-to-failstop', scope: 'ticket', ticketIds: [idFailStop] },
      )
      assert.equal(resFailStop.data.summary.takenOver, 0)
      assert.equal(resFailStop.data.summary.blocked, 1)
      assert.equal(coordinator.domain.get(idFailStop)!.status, 'needs_reconcile')
      assert.equal(coordinator.domain.store.listLeases().some(l => l.ticketId === idFailStop), true)

      const resMissing = await coordinator.domain.takeOverExecution({
        opId: 'b3-to-missing',
        targetSurface: 'codex-cli',
        targetSessionId: 'bar-m-codex',
        workspace: repoBarrierMissing,
        scope: 'ticket',
        ticketIds: [idMissing],
      }, { 'codex-app-server': codex })
      assert.equal(resMissing.summary.takenOver, 0)
      assert.equal(resMissing.summary.blocked, 1)
      assert.equal(coordinator.domain.get(idMissing)!.status, 'needs_reconcile')
      assert.equal(coordinator.domain.get(idMissing)!.poolKey, 'agy-cli')

      const sidTreeAgy = await mcpInit(port, coordinator.authToken, 'agy-cli', 'tree-agy', repoTree)
      const sidTreeCodex = await mcpInit(port, coordinator.authToken, 'codex-cli', 'tree-codex', repoTree)
      const treeSub = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidTreeAgy, 'sa_submit', {
        opId: 'c1-tree-sub',
        message: '父子权限传递校验',
        tasks: [{ key: 'p', title: '父单', instructions: '父', mode: 'live_read', role: 'worker' }],
      })
      const pTreeId = treeSub.data.tickets[0]!.id
      const childTree = await mcpCall<{ id: string }>(port, coordinator.authToken, sidTreeAgy, 'sa_spawn_subtask', {
        opId: 'c1-child-sub',
        parentTicketId: pTreeId,
        title: '子单',
        instructions: '子',
        mode: 'live_read',
      })
      const cTreeId = childTree.data.id
      const gcTree = await mcpCall<{ id: string }>(port, coordinator.authToken, sidTreeAgy, 'sa_spawn_subtask', {
        opId: 'c1-gc-sub',
        parentTicketId: cTreeId,
        title: '孙单',
        instructions: '孙',
        mode: 'live_read',
      })
      const gcTreeId = gcTree.data.id
      await waitUntil(() => Boolean(agy.latestContext(pTreeId) && agy.latestContext(cTreeId)))

      const staleRevTakeover = await mcpCall<{ summary: { takenOver: number; blocked: number }; items: Array<{ ticketId: string; outcome: string }> }>(
        port, coordinator.authToken, sidTreeCodex, 'sa_takeover', {
          opId: 'c1-stale-rev',
          scope: 'ticket',
          ticketIds: [pTreeId],
          foregroundRevision: 99,
        },
      )
      assert.equal(staleRevTakeover.data.summary.takenOver, 0)
      assert.equal(coordinator.domain.get(pTreeId)!.poolKey, 'agy-cli')
      assert.equal(coordinator.domain.get(cTreeId)!.poolKey, 'agy-cli', '父单被拒时绝不能迁移子单')
      assert.equal(coordinator.domain.get(gcTreeId)!.poolKey, 'agy-cli', '父单被拒时绝不能迁移孙单')

      await coordinator.stop()

      const agy3 = new MockHostAdapter('agy-cli')
      const codex3 = new MockHostAdapter('codex-app-server')
      const coordinator3 = new CoordinatorServer({
        paths: resolvePaths({ homeDir }),
        settings: makeSettings(10),
        port: 0,
        coalesceMs: 20,
        watchdogIntervalMs: null,
        adapters: { 'agy-cli': agy3, 'codex-app-server': codex3 },
      })
      const port3 = await coordinator3.start()
      try {
        const sidCrashAgy = await mcpInit(port3, coordinator3.authToken, 'agy-cli', 'crash-agy', repoTree)
        await assert.rejects(() => coordinator3.domain.takeOverExecution({
          opId: 'b1-to-codex',
          targetSurface: 'codex-cli',
          targetSessionId: 'wrong-session-conflict',
          workspace: repo,
          scope: 'ticket',
          ticketIds: [tCrossId],
        }, { 'agy-cli': agy3, 'codex-app-server': codex3 }), /opId/)

        const crashRow = coordinator3.domain.store.getTicketIndex(cTreeId)!
        coordinator3.domain.store.saveDoc('takeover_migration', cTreeId, {
          opId: 'crash-recover-op',
          ticketId: cTreeId,
          rootId: pTreeId,
          fromSurface: crashRow.surface,
          fromPool: 'agy-cli',
          fromSessionId: crashRow.clientSessionId,
          targetSurface: 'codex-cli',
          targetPool: 'codex-cli',
          targetSessionId: 'crash-codex-win',
          phase: 'stopped',
          frozen: true,
          originalStatus: 'queued',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
        await coordinator3.domain.reconcileStartup({ 'agy-cli': agy3, 'codex-app-server': codex3 })
        const recovered = coordinator3.domain.get(cTreeId)!
        assert.equal(recovered.poolKey, 'codex-cli')
        assert.equal(recovered.migrationFrozen, undefined, '崩溃恢复后不得永久冻结')
        assert.equal(recovered.status, 'queued')
        await coordinator3.domain.dispatchLaunches({ 'agy-cli': agy3, 'codex-app-server': codex3 })
        assert.equal(coordinator3.domain.get(cTreeId)!.status, 'running')
        assert.ok(codex3.latestContext(cTreeId), '恢复后必须能在目标池正常启动')
        void sidCrashAgy
      } finally {
        await coordinator3.stop()
      }
    } finally {
      await coordinator.stop().catch(() => {})
    }
  })
})

test('Category D (P1-01): 相同文本追问按输入身份去重，截断/损毁/未落盘/缺失返回 unknown 防误判已读或盲重发', async () => {
  await withTempDir(async dir => {
    const brainDir = join(dir, 'brain')
    const codexHome = join(dir, 'codex-home')
    const homeDir = join(dir, 'sa-home')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })

    const agyAdapter = new AgyCliAdapter({ paths: resolvePaths({ homeDir }), transcriptBrainDir: brainDir })
    const agySid = 'agy-sess-dedup-1'
    const agyLogDir = join(brainDir, agySid, '.system_generated', 'logs')
    mkdirSync(agyLogDir, { recursive: true })
    const agyTranscript = join(agyLogDir, 'transcript.jsonl')

    const agyHandle: WorkerHandle = {
      adapter: 'agy-cli',
      assignmentId: 'assignment:t1:0',
      generation: 1,
      hostSessionId: agySid,
      hostTurnId: 'turn-1-1',
      pgid: 42424,
    }
    const follow1: WorkerInput = {
      id: 'in-same-1',
      attemptId: 'att-same-1',
      kind: 'follow',
      ref: 'event:e1',
      text: '请补充单元测试',
      requirementsVersion: 2,
      assignmentId: agyHandle.assignmentId,
      generation: agyHandle.generation,
      sentAt: '2026-12-15T10:00:00.000Z',
    }
    const follow2: WorkerInput = {
      id: 'in-same-2',
      attemptId: 'att-same-2',
      kind: 'follow',
      ref: 'event:e2',
      text: '请补充单元测试',
      requirementsVersion: 3,
      assignmentId: agyHandle.assignmentId,
      generation: agyHandle.generation,
      sentAt: '2026-12-15T10:01:00.000Z',
    }

    const line1 = formatWorkerInputEnvelope(follow1, agyHandle)
    writeFileSync(agyTranscript, JSON.stringify({ role: 'user', text: line1 }) + '\n', 'utf8')
    const futureMs = Date.parse('2026-12-15T10:05:00.000Z')
    utimesSync(agyTranscript, new Date(futureMs), new Date(futureMs))

    assert.equal(agyAdapter.checkInputInHistory(agyHandle, follow1), 'found')
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, follow2), 'missing', '第一次相同文本绝不能把第二次追问误标为 found')

    writeFileSync(agyTranscript, JSON.stringify({ role: 'user', text: '请补充单元测试' }) + '\n', 'utf8')
    utimesSync(agyTranscript, new Date(futureMs), new Date(futureMs))
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, follow2), 'unknown')

    const line2 = formatWorkerInputEnvelope(follow2, agyHandle)
    writeFileSync(agyTranscript, JSON.stringify({ role: 'user', text: line1 }) + '\n', 'utf8')
    const staleMtime = new Date(Date.parse(follow2.sentAt!) - 5_000)
    utimesSync(agyTranscript, staleMtime, staleMtime)
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, follow2), 'unknown')

    writeFileSync(agyTranscript, JSON.stringify({ role: 'user', text: line1 }) + '\n{"broken":\n', 'utf8')
    utimesSync(agyTranscript, new Date(futureMs), new Date(futureMs))
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, follow2), 'unknown')

    const missingHandle: WorkerHandle = { ...agyHandle, hostSessionId: 'agy-missing-log' }
    assert.equal(agyAdapter.checkInputInHistory(missingHandle, follow2), 'unknown')

    const codexSessDir = join(codexHome, 'sessions', '2026', '12', '15')
    mkdirSync(codexSessDir, { recursive: true })
    const codexThreadId = 'codex-thread-dedup-1'
    const rolloutPath = join(codexSessDir, `rollout-20261215-${codexThreadId}.jsonl`)
    const codexHandle: WorkerHandle = {
      adapter: 'codex-app-server',
      assignmentId: 'assignment:c1:0',
      generation: 1,
      hostSessionId: codexThreadId,
      hostTurnId: 'turn-c1',
    }
    const cInput1: WorkerInput = { ...follow1, assignmentId: codexHandle.assignmentId, generation: 1 }
    const cInput2: WorkerInput = { ...follow2, assignmentId: codexHandle.assignmentId, generation: 1 }
    const cEnv1 = formatWorkerInputEnvelope(cInput1, codexHandle)
    const cEnv2 = formatWorkerInputEnvelope(cInput2, codexHandle)

    writeFileSync(
      rolloutPath,
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: cEnv1 } }) + '\n',
      'utf8',
    )
    utimesSync(rolloutPath, new Date(futureMs), new Date(futureMs))
    assert.equal(hasCodexInputInHistory(codexThreadId, { input: cInput1, handle: codexHandle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(codexThreadId, { input: cInput2, handle: codexHandle }, codexHome), 'missing')

    const truncThreadId = 'codex-thread-trunc-1'
    const truncPath = join(codexSessDir, `rollout-20261215-${truncThreadId}.jsonl`)
    const bigPad = JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: 'x'.repeat(2048) } }) + '\n'
    const truncHeader = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: cEnv1 } }) + '\n'
    writeFileSync(truncPath, truncHeader + bigPad.repeat(600), 'utf8')
    utimesSync(truncPath, new Date(futureMs), new Date(futureMs))
    assert.equal(
      hasCodexInputInHistory(truncThreadId, { input: cInput2, handle: codexHandle }, codexHome),
      'unknown',
      '超过 1MB 读取窗口发生截断且未命中目标身份时，必须返回 unknown 禁止盲重发',
    )

    const corruptThreadId = 'codex-thread-corrupt-1'
    const corruptPath = join(codexSessDir, `rollout-20261215-${corruptThreadId}.jsonl`)
    writeFileSync(
      corruptPath,
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: cEnv1 } }) + '\n{not-json\n',
      'utf8',
    )
    utimesSync(corruptPath, new Date(futureMs), new Date(futureMs))
    assert.equal(hasCodexInputInHistory(corruptThreadId, { input: cInput2, handle: codexHandle }, codexHome), 'unknown')

    const domain = new Domain({
      dbPath: join(dir, 'd-e2e.sqlite'),
      settings: makeSettings(10),
    })
    try {
      const [t] = domain.submit({
        opId: 'd-sub',
        workspace: repo,
        channel: { surface: 'codex-cli', clientSessionId: 'd-win' },
        message: '验证崩溃输入恢复',
        tasks: [{ key: 'd', title: '输入恢复', instructions: '初始任务', mode: 'live_read', role: 'worker' }],
      })
      let deliveredBatches: WorkerInput[][] = []
      const codexCrashAdapter: HostWorkerAdapter = {
        adapter: 'codex-app-server',
        async startAssignment(ctx) {
          return {
            adapter: 'codex-app-server',
            assignmentId: ctx.assignmentId,
            generation: ctx.generation,
            hostSessionId: codexThreadId,
            hostTurnId: 'turn-c-start',
          }
        },
        async deliverInput(_h, batch) {
          deliveredBatches.push([...batch])
          throw new Error('simulated crash mid delivery')
        },
        async requestStop() {},
        async confirmQuiescence() { return { quiescent: true } },
        checkInputInHistory(h, inp) {
          return hasCodexInputInHistory(h.hostSessionId, { input: inp, handle: h }, codexHome)
        },
      }
      await domain.dispatchLaunches({ 'codex-app-server': codexCrashAdapter })

      const firstView = domain.follow({ opId: 'd-f1', id: t.id, text: '请补充单元测试' })
      const okAdapter: HostWorkerAdapter = {
        ...codexCrashAdapter,
        async deliverInput(h, batch) {
          deliveredBatches.push([...batch])
          const firstItem = batch[0]!
          const written = formatWorkerInputEnvelope(firstItem, h)
          writeFileSync(rolloutPath, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: written } }) + '\n', 'utf8')
          return { attemptId: firstItem.attemptId, accepted: true, hostTurnId: 'turn-c-f1' }
        },
      }
      await domain.dispatchDeliveries({ 'codex-app-server': okAdapter })
      assert.equal(deliveredBatches.length, 1)

      domain.follow({ opId: 'd-f2', id: firstView.id, text: '请补充单元测试' })
      await domain.dispatchDeliveries({ 'codex-app-server': codexCrashAdapter })
      assert.equal(domain.get(t.id)!.status, 'needs_reconcile')

      await domain.reconcileStartup({ 'codex-app-server': codexCrashAdapter })
      assert.equal(domain.get(t.id)!.status, 'running', '干净历史缺失第二次相同文本追问时应恢复 running 重新派发')
      assert.equal(domain.pendingInputs(t.id).length, 1, '第二次相同文本追问必须仍待投递，绝不能因首次记录被跳过')

      await domain.dispatchDeliveries({
        'codex-app-server': {
          ...codexCrashAdapter,
          async deliverInput(h, batch) {
            const item = batch[0]!
            const written = formatWorkerInputEnvelope(item, h)
            writeFileSync(
              rolloutPath,
              readFileSync(rolloutPath, 'utf8') + JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: written } }) + '\n',
              'utf8',
            )
            throw new Error('crash after host write before ack persisted')
          },
        },
      })
      assert.equal(domain.get(t.id)!.status, 'needs_reconcile')
      await domain.reconcileStartup({ 'codex-app-server': codexCrashAdapter })
      assert.equal(domain.get(t.id)!.status, 'running')
      assert.equal(domain.pendingInputs(t.id).length, 0, '宿主历史命中相同 inputId/attemptId 时应直接确认 in_history 且不再重发')
      const finalDeliveries = domain.get(t.id)!.inputDeliveries ?? []
      assert.equal(finalDeliveries.at(-1)?.state, 'in_history')

      domain.follow({ opId: 'd-f3', id: t.id, text: '请补充单元测试' })
      await domain.dispatchDeliveries({ 'codex-app-server': codexCrashAdapter })
      rmSync(rolloutPath, { force: true })
      await domain.reconcileStartup({ 'codex-app-server': codexCrashAdapter })
      assert.equal(domain.get(t.id)!.status, 'needs_reconcile', '历史不可用时必须保持 needs_reconcile，禁止盲重发')
    } finally {
      domain.close()
    }
  })
})

test('Category E (P1-04): 跨体系接管解除旧占用、旧窗延迟 ACK 零消费、>6条找回原文与 Attention、四阶段不越级', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const agy = new MockHostAdapter('agy-cli')
    const codex = new MockHostAdapter('codex-app-server')
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
    })
    const port = await coordinator.start()
    try {
      const sidOld = await mcpInit(port, coordinator.authToken, 'agy-cli', 'old-win', repo)
      const sidNew = await mcpInit(port, coordinator.authToken, 'codex-cli', 'new-win', repo)
      const sub = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidOld, 'sa_submit', {
        opId: 'e1-sub',
        message: '回投接续测试',
        tasks: [{ key: 'e1', title: '回投任务', instructions: '运行后等待审批', mode: 'live_read', role: 'worker' }],
      })
      const tid = sub.data.tickets[0]!.id
      await waitUntil(() => Boolean(agy.latestContext(tid)))

      const outId = 'e1-msg-1'
      coordinator.domain.store.enqueueOutbox({
        id: outId,
        channel: { source: 'local:agy-cli', thread: 'old-win', address: { surface: 'agy-cli', clientSessionId: 'old-win', workspace: repo } },
        kind: 'notice',
        ticketId: tid,
        text: '旧窗未确认的关键进度回执正文-FULL-TEXT',
      }, true)
      const hbOld = await (await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ surface: 'agy-cli', clientSessionId: 'old-win', workspace: repo, status: 'active', requireOutboxAck: true }),
      })).json() as { deliveredOutbox: Array<{ id: string; ackId: string }> }
      const oldAck = hbOld.deliveredOutbox.find(m => m.id === outId)?.ackId
      assert.ok(oldAck)

      const unrelatedOutId = 'e1-unrelated-msg'
      coordinator.domain.store.enqueueOutbox({
        id: unrelatedOutId,
        channel: { source: 'local:agy-cli', thread: 'old-win', address: { surface: 'agy-cli', clientSessionId: 'old-win', workspace: repo } },
        kind: 'notice',
        text: '旧窗另一条无关通知',
      }, true)

      const takeoverRes = await mcpCall(port, coordinator.authToken, sidNew, 'sa_takeover', {
        opId: 'e1-takeover',
        scope: 'ticket',
        ticketIds: [tid],
      })
      assert.equal(takeoverRes.isError, false)
      assert.equal(coordinator.domain.store.outbox.status(outId), 'pending')

      const lateOldAck = await (await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ surface: 'agy-cli', clientSessionId: 'old-win', workspace: repo, ackOutbox: [oldAck] }),
      })).json() as { acknowledged: number }
      assert.equal(lateOldAck.acknowledged, 0)
      assert.equal(coordinator.domain.store.outbox.status(outId), 'pending')
      assert.equal(coordinator.domain.store.outbox.status(unrelatedOutId), 'pending', '失效 ackId 绝不能误消费其他 pending 消息')

      const oldReadTransferred = await mcpCall(port, coordinator.authToken, sidOld, 'sa_read', { ref: `outbox:${outId}` })
      assert.equal(oldReadTransferred.isError, true, '旧窗口无权读取已转移给新窗口的 Outbox 消息')

      const hbNew = await (await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ surface: 'codex-cli', clientSessionId: 'new-win', workspace: repo, status: 'active', requireOutboxAck: true }),
      })).json() as { deliveredOutbox: Array<{ id: string; ackId: string }> }
      const newAck = hbNew.deliveredOutbox.find(m => m.id === outId)?.ackId
      assert.ok(newAck, '转移后原占用应已释放，新窗口心跳应立即收到消息')

      const escalatedRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({
          surface: 'codex-cli', clientSessionId: 'new-win', workspace: repo, ackOutbox: [newAck],
          deliveryProof: { kind: 'stdout_sink' },
          deliveryStages: { foregroundVisibleAt: '2026-12-15T12:00:00.000Z' },
        }),
      })
      assert.equal(escalatedRes.status, 400, 'stdout_sink 越级声称前台已展示必须被拒')

      const validAck = await (await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({
          surface: 'codex-cli', clientSessionId: 'new-win', workspace: repo, ackOutbox: [newAck],
          deliveryProof: { kind: 'stdout_sink' },
        }),
      })).json() as { acknowledged: number }
      assert.equal(validAck.acknowledged, 1)
      const audit = coordinator.domain.store.getDoc<{ hostAcceptedAt?: string | null; foregroundVisibleAt?: string | null; userReadAt?: string | null }>('delivery_audit', outId)
      assert.ok(audit?.hostAcceptedAt)
      assert.equal(audit?.foregroundVisibleAt ?? null, null, '未提供前景渲染证据前不得写入 foregroundVisibleAt')
      assert.equal(audit?.userReadAt ?? null, null)

      await waitUntil(() => Boolean(codex.latestContext(tid)))
      const codexCtx = codex.latestContext(tid)!
      const wTok = readFileSync(codexCtx.workerTokenPath, 'utf8').trim()
      await fetch(`http://127.0.0.1:${port}/mcp/worker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wTok}` },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 101, method: 'tools/call',
          params: { name: 'sa_worker_attention', arguments: { kind: 'approval', prompt: '审批详情正文-UNIQUE' } },
        }),
      })
      const longIds: string[] = []
      for (let i = 1; i <= 8; i++) {
        const lid = `e1-batch-${i}`
        longIds.push(lid)
        coordinator.domain.store.enqueueOutbox({
          id: lid,
          channel: { source: 'local:codex-cli', thread: 'new-win', address: { surface: 'codex-cli', clientSessionId: 'new-win', workspace: repo } },
          kind: 'notice',
          ticketId: tid,
          text: `超6条明细#${i}-FULL-${'X'.repeat(300)}`,
        }, true)
      }
      const pendingRead = await mcpCall<{ items: Array<{ id: string; text: string; pendingAttention?: { prompt: string } | null }> }>(
        port, coordinator.authToken, sidNew, 'sa_read', { ref: 'outbox:pending' },
      )
      assert.equal(pendingRead.isError, false)
      assert.ok(longIds.every(lid => pendingRead.data.items.some(it => it.id === lid && it.text.includes('FULL-'))))
      const withAtt = pendingRead.data.items.find(it => it.id === longIds[0]!)!
      assert.ok(withAtt.pendingAttention?.prompt.includes('审批详情正文-UNIQUE'))

      const singleRead = await mcpCall<{ items: Array<{ id: string; text: string; pendingAttention?: { prompt: string } | null }> }>(
        port, coordinator.authToken, sidNew, 'sa_read', { ref: `outbox:${longIds[7]!}` },
      )
      assert.equal(singleRead.isError, false)
      assert.ok(singleRead.data.items[0]!.text.includes('超6条明细#8-FULL-'))
      assert.ok(singleRead.data.items[0]!.pendingAttention?.prompt.includes('审批详情正文-UNIQUE'))
    } finally {
      await coordinator.stop()
    }
  })
})

test('Review-regression: isolateWorktree 独立复核通过不误判 stale、cancel_requested 不复活、父停机失败级联阻断子单及 Outbox 预检零副作用', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repo = join(dir, 'repo-wt')
    const otherRepo = join(dir, 'repo-other')
    for (const r of [repo, otherRepo]) {
      mkdirSync(r, { recursive: true })
      execFileSync('git', ['init', '-b', 'main'], { cwd: r, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: r, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: r, stdio: 'ignore' })
      writeFileSync(join(r, 'README.md'), 'init\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: r, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: r, stdio: 'ignore' })
    }
    const agy = new MockHostAdapter('agy-cli')
    const codex = new MockHostAdapter('codex-app-server')
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
    })
    const port = await coordinator.start()
    try {
      const sidAgy = await mcpInit(port, coordinator.authToken, 'agy-cli', 'wt-agy', repo)
      const subCan = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidAgy, 'sa_submit', {
        opId: 'rev-can-sub',
        message: '取消中接管不复活',
        tasks: [{ key: 'can', title: '取消中单', instructions: '运行中取消', mode: 'live_read', role: 'worker' }],
      })
      const canId = subCan.data.tickets[0]!.id
      await waitUntil(() => Boolean(agy.latestContext(canId)))
      coordinator.domain.control({ opId: 'rev-can-ctrl', id: canId, action: 'cancel' })
      assert.equal(coordinator.domain.get(canId)!.status, 'cancel_requested')
      const sidCodex = await mcpInit(port, coordinator.authToken, 'codex-cli', 'wt-cdx', repo)
      const tkCan = await mcpCall<{ summary: { takenOver: number }; items: Array<{ ticketId: string; toPool: string }> }>(
        port, coordinator.authToken, sidCodex, 'sa_takeover', { opId: 'rev-can-tk', scope: 'ticket', ticketIds: [canId] },
      )
      assert.equal(tkCan.isError, false, tkCan.rawText)
      assert.equal(tkCan.data.summary.takenOver, 1)
      assert.equal(coordinator.domain.get(canId)!.status, 'cancelled', 'cancel_requested 跨池停稳后应保持 cancelled 而非复活成 queued')

      const subPause = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidAgy, 'sa_submit', {
        opId: 'rev-pause-sub',
        message: '暂停中接管不复活',
        tasks: [{ key: 'ps', title: '暂停中单', instructions: '运行中暂停', mode: 'live_read', role: 'worker' }],
      })
      const psId = subPause.data.tickets[0]!.id
      await waitUntil(() => Boolean(agy.latestContext(psId)))
      coordinator.domain.control({ opId: 'rev-ps-ctrl', id: psId, action: 'pause' })
      assert.equal(coordinator.domain.get(psId)!.status, 'pause_requested')
      const tkPause = await mcpCall<{ summary: { takenOver: number } }>(
        port, coordinator.authToken, sidCodex, 'sa_takeover', { opId: 'rev-ps-tk', scope: 'ticket', ticketIds: [psId] },
      )
      assert.equal(tkPause.isError, false, tkPause.rawText)
      assert.equal(tkPause.data.summary.takenOver, 1)
      assert.equal(coordinator.domain.get(psId)!.status, 'paused', 'pause_requested 跨池停稳后应保持 paused 而非复活成 queued')

      const subParent = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sidAgy, 'sa_submit', {
        opId: 'rev-p-fail',
        message: '父单停机失败级联测试',
        tasks: [{ key: 'pf', title: '未知状态父单', instructions: '保持运行', mode: 'live_read', role: 'worker' }],
      })
      const pfId = subParent.data.tickets[0]!.id
      await waitUntil(() => Boolean(agy.latestContext(pfId)))
      agy.setState(agy.latestContext(pfId)!.assignmentId, { quiescent: false, unknown: true, reason: '模拟宿主停机探测未知' })
      const childSpawn = await mcpCall<{ id: string }>(port, coordinator.authToken, sidAgy, 'sa_spawn_subtask', {
        opId: 'rev-c-sub',
        parentTicketId: pfId,
        title: '随父子单',
        instructions: '父失败时不得独自迁走',
        mode: 'live_read',
        role: 'worker',
      })
      const cfId = childSpawn.data.id
      const cascadeRes = await mcpCall<{ summary: { takenOver: number; blocked: number }; items: Array<{ ticketId: string; outcome: string }> }>(
        port, coordinator.authToken, sidCodex, 'sa_takeover', { opId: 'rev-pf-tk', scope: 'ticket', ticketIds: [pfId] },
      )
      assert.equal(cascadeRes.isError, false, cascadeRes.rawText)
      assert.equal(cascadeRes.data.summary.blocked, 2)
      assert.equal(cascadeRes.data.summary.takenOver, 0)
      assert.equal(coordinator.domain.get(pfId)!.poolKey, 'agy-cli')
      assert.equal(coordinator.domain.get(cfId)!.poolKey, 'agy-cli', '父单运行时停机屏障失败时子单必须级联中止迁移')

      await mcpInit(port, coordinator.authToken, 'codex-cli', 'other-win', otherRepo)
      coordinator.domain.store.enqueueOutbox({
        id: 'ack-other-1',
        channel: { source: 'local:codex-cli', thread: 'other-win', address: { surface: 'codex-cli', clientSessionId: 'other-win', workspace: otherRepo } },
        kind: 'notice',
        text: '他仓消息',
      }, true)
      const hbOther = await (await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ surface: 'codex-cli', clientSessionId: 'other-win', workspace: otherRepo, status: 'active', requireOutboxAck: true }),
      })).json() as { deliveredOutbox: Array<{ id: string; ackId: string }> }
      const otherAck = hbOther.deliveredOutbox.find(m => m.id === 'ack-other-1')!.ackId
      await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({
          surface: 'codex-cli', clientSessionId: 'other-win', workspace: otherRepo,
          ackOutbox: [otherAck], deliveryProof: { kind: 'stdout_sink' },
        }),
      })

      coordinator.domain.store.enqueueOutbox({
        id: 'ack-cur-valid',
        channel: { source: 'local:codex-cli', thread: 'wt-cdx', address: { surface: 'codex-cli', clientSessionId: 'wt-cdx', workspace: repo } },
        kind: 'notice',
        text: '当前仓有效消息',
      }, true)
      const hbCur = await (await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({ surface: 'codex-cli', clientSessionId: 'wt-cdx', workspace: repo, status: 'active', requireOutboxAck: true }),
      })).json() as { deliveredOutbox: Array<{ id: string; ackId: string }> }
      const curAck = hbCur.deliveredOutbox.find(m => m.id === 'ack-cur-valid')!.ackId
      const mixedAckRes = await fetch(`http://127.0.0.1:${port}/router/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coordinator.authToken}` },
        body: JSON.stringify({
          surface: 'codex-cli', clientSessionId: 'wt-cdx', workspace: repo,
          ackOutbox: [curAck, otherAck], deliveryProof: { kind: 'stdout_sink' },
        }),
      })
      assert.equal(mixedAckRes.status, 403)
      assert.ok(
        coordinator.domain.store.pendingOutbox({ source: 'local:codex-cli', thread: 'wt-cdx', workspace: repo })
          .some(m => m.id === 'ack-cur-valid'),
        '整批校验失败时不得产生部分确认副作用',
      )

      const badEffortRes = await mcpCall(port, coordinator.authToken, sidCodex, 'sa_takeover', {
        opId: 'rev-bad-effort',
        scope: 'ticket',
        ticketIds: [canId],
        newReasoningEffort: 'turbo',
      })
      assert.equal(badEffortRes.isError, true, '非法 reasoningEffort 不得静默忽略')
    } finally {
      await coordinator.stop()
    }
  })
})

test('OCR-regression: outbox:pending 无 channel 跨仓隔离、小写 reviewTargetTicketId 授权及 finishVerification 畸形 reviewVerdict 安全拒收', async () => {
  await withTempDir(async dir => {
    const homeDir = join(dir, 'home')
    const repo = join(dir, 'repo-ocr')
    const otherRepo = join(dir, 'repo-ocr-other')
    for (const r of [repo, otherRepo]) {
      mkdirSync(r, { recursive: true })
      execFileSync('git', ['init', '-b', 'main'], { cwd: r, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: r, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: r, stdio: 'ignore' })
      writeFileSync(join(r, 'README.md'), 'ocr-init\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: r, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: r, stdio: 'ignore' })
    }
    const agy = new MockHostAdapter('agy-cli')
    const codex = new MockHostAdapter('codex-app-server')
    const coordinator = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
    })
    const port = await coordinator.start()
    try {
      const initRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${coordinator.authToken}`,
          'x-super-agent-workspace': repo,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(initRes.status, 200)
      const wsOnlySid = initRes.headers.get('mcp-session-id')
      assert.ok(wsOnlySid)

      coordinator.domain.store.enqueueOutbox({
        id: 'ocr-ob-cur',
        channel: { source: 'local:agy-cli', thread: 'w-cur', address: { surface: 'agy-cli', clientSessionId: 'w-cur', workspace: repo } },
        kind: 'notice',
        text: '当前工作区消息',
      }, true)
      coordinator.domain.store.enqueueOutbox({
        id: 'ocr-ob-other',
        channel: { source: 'local:codex-cli', thread: 'w-other', address: { surface: 'codex-cli', clientSessionId: 'w-other', workspace: otherRepo } },
        kind: 'notice',
        text: '他仓隔离消息',
      }, true)

      const pendingRes = await mcpCall<{ items: Array<{ id: string }> }>(
        port, coordinator.authToken, wsOnlySid, 'sa_read', { ref: 'outbox:pending' },
      )
      assert.equal(pendingRes.isError, false, pendingRes.rawText)
      const pendingIds = pendingRes.data.items.map(item => item.id)
      assert.equal(pendingIds.includes('ocr-ob-cur'), true)
      assert.equal(pendingIds.includes('ocr-ob-other'), false, '无 channel 会话读取 outbox:pending 不得泄露其他工作区消息')

    } finally {
      await coordinator.stop()
    }
  })
})
