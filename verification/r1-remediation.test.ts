import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import vm from 'node:vm'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  extractWorkerInputTags,
  formatWorkerInputEnvelope,
  inspectWorkerInputIdentity,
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
import { Watchdog, type WatchdogDiagnosisContext } from '../src/watchdog.ts'
import { AgyCliAdapter } from '../src/adapters/agy-cli.ts'
import { hasCodexInputInHistory, readCodexAnswer } from '../src/codex-result.ts'
import { callDecisionMemory } from '../src/decision-memory.ts'
import { Domain } from '../src/domain.ts'
import { renderPanelHtml } from '../src/panel.ts'
import { resolvePaths } from '../src/paths.ts'

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sa-r1-')))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeSettings(maxWorkers = 10, extra?: Partial<HostRoutingSettings>): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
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
  writeFileSync(prsPath, '[]', 'utf8')

  const ghPath = join(fakeBin, 'gh')
  const ghScript = `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const args = process.argv.slice(2);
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
  execFileSync('git', ['checkout', '-b', 'feat/r1'], { cwd: repo, stdio: 'ignore' })

  const commit = (file: string, content: string, msg: string, cwd = repo): string => {
    writeFileSync(join(cwd, file), content, 'utf8')
    execFileSync('git', ['add', file], { cwd, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', msg], { cwd, stdio: 'ignore' })
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
  }

  return { fakeBin, prsPath, repo, commit }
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
  readonly sessions = new Map<string, {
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

  constructor(
    adapter: AdapterKind,
    caps?: Partial<ExecutorCapabilities>,
    sharedSessions?: Map<string, {
      ctx: LaunchContext
      handle: WorkerHandle
      quiescent: boolean
      unknown: boolean
      failStop: boolean
      reason?: string
    }>,
  ) {
    this.adapter = adapter
    if (sharedSessions) this.sessions = sharedSessions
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
      pgid: 30000 + this.launched.length + 1,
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
    if (!s.quiescent) return { quiescent: false, reason: s.reason ?? '仍有活跃子进程', remainingPids: [handle.pgid ?? 30001] }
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

async function mcpInit(port: number, token: string, surface: PoolKey, clientSessionId: string, workspace?: string) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-super-agent-surface': surface,
      'x-super-agent-client-session': clientSessionId,
      ...(workspace ? { 'x-super-agent-workspace': workspace } : {}),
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

test('T20 (P0): 复核必须强绑定启动快照版本与产物摘要，迟到/省略/伪造/旧代回报严禁放行或覆盖新版结论', async () => {
  await withTempDir(async dir => {
    const { fakeBin, prsPath, repo, commit } = initGitRepoWithFakeGh(dir)
    await withPatchedPath(fakeBin, async () => {
      const homeDir = join(dir, 'home')
      const agy = new MockHostAdapter('agy-cli')
      const codex = new MockHostAdapter('codex-app-server')
      const paths = resolvePaths({ homeDir })
      const settings = makeSettings(6, { verification: { [repo]: [['node', '-e', 'process.exit(0)']] } })
      let coordinator = new CoordinatorServer({
        paths,
        settings,
        port: 0,
        coalesceMs: 20,
        watchdogIntervalMs: null,
        adapters: { 'agy-cli': agy, 'codex-app-server': codex },
      })
      let port = await coordinator.start()
      try {
        let sid = await mcpInit(port, coordinator.authToken, 'agy-cli', 'r1-t20-win', repo)
        const sub = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-sub',
          message: '复核版本与产物强绑定测试',
          tasks: [{
            key: 'work',
            title: '被审写入单',
            instructions: '实现 v1 并等待复核',
            mode: 'write',
            isolateWorktree: true,
            gitDeliveryMode: 'push_pr',
            reviewRequired: true,
            role: 'worker',
          }],
        })
        assert.equal(sub.isError, false, sub.rawText)
        const targetId = sub.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy.latestContext(targetId)))
        const ctx1 = agy.latestContext(targetId)!
        const v1Sha = commit('feat.txt', 'v1\n', 'feat: v1', ctx1.workspaceDir)
        agy.markExited(ctx1.assignmentId)
        await workerReportCall(port, ctx1.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: 'v1 已提交待审',
          evidence: [{ commit: v1Sha }],
        })
        await waitUntil(() => coordinator.domain.get(targetId)?.deliveryStage === 'pending_review')

        const spawnRev1 = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-rev-v1',
          message: '第一版 Reviewer',
          tasks: [{
            key: 'r1',
            title: '第一版 Reviewer',
            instructions: '仅审查 v1',
            mode: 'live_read',
            role: 'reviewer',
            reviewTargetTicketId: targetId,
          }],
        })
        const rev1Id = spawnRev1.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy.latestContext(rev1Id)))
        const rev1Ctx = agy.latestContext(rev1Id)!
        assert.ok(rev1Ctx.instructions.includes(v1Sha), 'Reviewer 启动指令应携带绑定的 v1 产物摘要')

        const spawnRev1Spoof = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-rev-v1-spoof',
          message: '伪造版本 Reviewer',
          tasks: [{
            key: 'sp',
            title: '伪造版本 Reviewer',
            instructions: '启动在 v1 但妄图伪造批准 v2',
            mode: 'live_read',
            role: 'reviewer',
            reviewTargetTicketId: targetId,
          }],
        })
        const revSpoofId = spawnRev1Spoof.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy.latestContext(revSpoofId)))
        const revSpoofCtx = agy.latestContext(revSpoofId)!

        const spawnRev1ExplicitLate = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-rev-v1-explicit',
          message: '显式携带 v1 的另一张滞后复核',
          tasks: [{
            key: 'expl',
            title: '显式 v1 Reviewer',
            instructions: '仅核查 v1 归档',
            mode: 'live_read',
            role: 'reviewer',
            reviewTargetTicketId: targetId,
          }],
        })
        const revExplicitLateId = spawnRev1ExplicitLate.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy.latestContext(revExplicitLateId)))
        const revExplicitLateCtx = agy.latestContext(revExplicitLateId)!

        await coordinator.stop()
        const agy2 = new MockHostAdapter('agy-cli', undefined, agy.sessions)
        coordinator = new CoordinatorServer({
          paths,
          settings,
          port: 0,
          coalesceMs: 20,
          watchdogIntervalMs: null,
          adapters: { 'agy-cli': agy2, 'codex-app-server': codex },
        })
        port = await coordinator.start()
        sid = await mcpInit(port, coordinator.authToken, 'agy-cli', 'r1-t20-win', repo)

        const fol = await mcpCall<{ ticket: { requirementsVersion: number } }>(port, coordinator.authToken, sid, 'sa_follow', {
          opId: 't20-follow-v2',
          id: targetId,
          text: '新增关键需求进入 v2',
        })
        assert.equal(fol.isError, false, fol.rawText)
        assert.equal(fol.data.ticket.requirementsVersion, 2)
        await waitUntil(() => Boolean(agy2.latestContext(targetId) && agy2.latestContext(targetId)!.generation === 2))
        const ctx2 = agy2.latestContext(targetId)!
        const v2Sha = commit('feat.txt', 'v2\n', 'feat: v2', ctx2.workspaceDir)
        agy2.markExited(ctx2.assignmentId)
        await workerReportCall(port, ctx2.workerTokenPath, {
          accepted: true,
          requirementsVersion: 2,
          summary: 'v2 已提交待审',
          evidence: [{ commit: v2Sha }],
        })
        await waitUntil(() => coordinator.domain.get(targetId)?.deliveryStage === 'pending_review')

        agy2.markExited(rev1Ctx.assignmentId)
        const lateOmitRep = await workerReportCall(port, rev1Ctx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '迟到的第一版批准（省略版本与摘要）',
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: targetId,
            summary: '省略版本和摘要的迟到批准',
          },
        })
        assert.equal(lateOmitRep.isError, false, lateOmitRep.rawText)
        await waitUntil(() => coordinator.domain.get(rev1Id)?.status !== 'running')
        assert.notEqual(coordinator.domain.get(targetId)!.reviewStatus, 'approved', '省略版本与摘要的旧批准绝不能放行 v2')
        assert.notEqual(coordinator.domain.get(targetId)!.status, 'completed')
        assert.equal(JSON.parse(readFileSync(prsPath, 'utf8')).length, 0)

        agy2.markExited(revSpoofCtx.assignmentId)
        await workerReportCall(port, revSpoofCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '启动在 v1 却谎称已审 v2',
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: targetId,
            targetRequirementsVersion: 2,
            targetArtifactDigest: v2Sha,
            summary: '伪造高版本',
          },
        })
        await waitUntil(() => coordinator.domain.get(revSpoofId)?.status === 'failed')
        assert.notEqual(coordinator.domain.get(targetId)!.reviewStatus, 'approved', '与启动快照版本不符的伪造 verdict 必须拒收')
        assert.equal(JSON.parse(readFileSync(prsPath, 'utf8')).length, 0)

        const spawnRev2 = await mcpCall<{ id: string }>(port, coordinator.authToken, sid, 'sa_spawn_subtask', {
          opId: 't20-rev-v2',
          parentTicketId: targetId,
          title: '第二版 Reviewer',
          instructions: '审查 v2',
          mode: 'live_read',
          role: 'reviewer',
          reviewTargetTicketId: targetId,
        })
        const rev2Id = spawnRev2.data.id
        await waitUntil(() => Boolean(agy2.latestContext(rev2Id)))
        const rev2Ctx = agy2.latestContext(rev2Id)!
        agy2.markExited(rev2Ctx.assignmentId)
        await workerReportCall(port, rev2Ctx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: 'v2 复核通过',
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: targetId,
            targetRequirementsVersion: 2,
            targetArtifactDigest: v2Sha,
            summary: '已实际审查 v2 与 v2Sha',
          },
        })
        await waitUntil(() => coordinator.domain.get(targetId)?.status === 'completed')
        assert.equal(coordinator.domain.get(targetId)!.reviewStatus, 'approved')
        assert.equal(coordinator.domain.get(targetId)!.deliveryStage, 'delivered')
        assert.equal(JSON.parse(readFileSync(prsPath, 'utf8')).length, 1, 'v2 复核通过后仅可创建 1 个 PR')

        agy2.markExited(revExplicitLateCtx.assignmentId)
        await workerReportCall(port, revExplicitLateCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: 'v1 拒绝滞后抵达但不得覆盖已生效的 v2 批准',
          reviewVerdict: {
            verdict: 'rejected',
            targetTicketId: targetId,
            targetRequirementsVersion: 1,
            targetArtifactDigest: v1Sha,
            summary: '滞后 v1 回报不得覆盖新版有效批准',
          },
        })
        await waitUntil(() => coordinator.domain.get(revExplicitLateId)?.status === 'completed')
        assert.equal(coordinator.domain.get(targetId)!.reviewStatus, 'approved', '旧代或滞后复核不得覆盖已生效的新版批准')
        assert.equal((coordinator.domain.store.getDoc<unknown[]>('ticket_review_history', targetId) ?? []).length, 2)

        await coordinator.domain.complete(rev2Id, {
          assignmentId: rev2Ctx.assignmentId,
          generation: rev2Ctx.generation,
          requirementsVersion: 1,
          summary: 'v2 复核通过',
          accepted: true,
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: targetId,
            targetRequirementsVersion: 2,
            targetArtifactDigest: v2Sha,
            summary: '重复回报',
          },
        }, agy2)
        await Promise.all([
          coordinator.domain.resumeVerification(targetId, { 'agy-cli': agy2, 'codex-app-server': codex }),
          coordinator.domain.resumeVerification(targetId, { 'agy-cli': agy2, 'codex-app-server': codex }),
        ])
        assert.equal(JSON.parse(readFileSync(prsPath, 'utf8')).length, 1, '重复回报或并发恢复验收只允许交付一次')

        const subSameVer = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-same-ver-sub',
          message: '同版本换提交校验',
          tasks: [{
            key: 'sv',
            title: '同版本新提交单',
            instructions: '先提交 sha1 再强制刷新为 sha2',
            mode: 'write',
            isolateWorktree: true,
            gitDeliveryMode: 'push_pr',
            reviewRequired: true,
            role: 'worker',
          }],
        })
        const svId = subSameVer.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy2.latestContext(svId)))
        const svCtx1 = agy2.latestContext(svId)!
        const svSha1 = commit('sv.txt', 's1\n', 'feat: sv1', svCtx1.workspaceDir)
        agy2.markExited(svCtx1.assignmentId)
        await workerReportCall(port, svCtx1.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: 'sv sha1 待审',
        })
        await waitUntil(() => coordinator.domain.get(svId)?.deliveryStage === 'pending_review')

        const spawnSvRevA = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-sv-rev-a',
          message: '同版本新提交前启动的 Reviewer',
          tasks: [{
            key: 'svr',
            title: '旧提交 Reviewer',
            instructions: '仅绑定 svSha1',
            mode: 'live_read',
            role: 'reviewer',
            reviewTargetTicketId: svId,
          }],
        })
        const svRevAId = spawnSvRevA.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy2.latestContext(svRevAId)))
        const svRevACtx = agy2.latestContext(svRevAId)!

        const svSha2 = commit('sv.txt', 's2\n', 'feat: sv2', svCtx1.workspaceDir)
        agy2.markExited(svRevACtx.assignmentId)
        await workerReportCall(port, svRevACtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '同版本仅审过 sha1',
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: svId,
            targetRequirementsVersion: 1,
            targetArtifactDigest: svSha1,
            summary: '只审过 sha1',
          },
        })
        await waitUntil(() => coordinator.domain.get(svRevAId)?.status === 'completed')
        await coordinator.domain.resumeVerification(svId, { 'agy-cli': agy2, 'codex-app-server': codex })
        assert.notEqual(coordinator.domain.get(svId)!.reviewStatus, 'approved', '同版本提交更新为 svSha2 后，svSha1 批准必须失效')
        assert.notEqual(coordinator.domain.get(svId)!.status, 'completed')
        assert.notEqual(svSha1, svSha2)

        const lateV2Valid = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-ro-sub',
          message: '只读结论变更后旧批准失效',
          tasks: [{
            key: 'ro',
            title: '只读待审单',
            instructions: '仅只读分析',
            mode: 'live_read',
            gitDeliveryMode: 'local_only',
            reviewRequired: true,
            role: 'worker',
          }],
        })
        const roId = lateV2Valid.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy2.latestContext(roId)))
        const roCtx = agy2.latestContext(roId)!
        agy2.markExited(roCtx.assignmentId)
        await workerReportCall(port, roCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '只读初始报告',
        })
        await waitUntil(() => coordinator.domain.get(roId)?.deliveryStage === 'pending_review')
        const roRev1 = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-ro-rev1',
          message: '只读首次复核',
          tasks: [{
            key: 'ror',
            title: '只读复核',
            instructions: '先拒再重来',
            mode: 'live_read',
            role: 'reviewer',
            reviewTargetTicketId: roId,
          }],
        })
        const roRev1Id = roRev1.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy2.latestContext(roRev1Id)))
        const roRev1Ctx = agy2.latestContext(roRev1Id)!
        agy2.markExited(roRev1Ctx.assignmentId)
        await workerReportCall(port, roRev1Ctx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '只读摘要通过 LGTM',
        })
        await waitUntil(() => coordinator.domain.get(roRev1Id)?.status === 'failed')
        assert.equal(coordinator.domain.get(roId)!.reviewStatus, 'pending_review', '缺结构化结论时只读单不得被 accepted=true 放行')

        const roRevPartialVer = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-ro-rev-nover',
          message: '仅省略 targetRequirementsVersion',
          tasks: [{ key: 'rv1', title: '缺版本复核', instructions: '审', mode: 'live_read', role: 'reviewer', reviewTargetTicketId: roId }],
        })
        const roRevPartialVerId = roRevPartialVer.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy2.latestContext(roRevPartialVerId)))
        const roRevPartialVerCtx = agy2.latestContext(roRevPartialVerId)!
        agy2.markExited(roRevPartialVerCtx.assignmentId)
        await workerReportCall(port, roRevPartialVerCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '省略版本',
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: roId,
            targetArtifactDigest: 'dummy-digest',
            summary: '省略 version',
          },
        })
        await waitUntil(() => coordinator.domain.get(roRevPartialVerId)?.status === 'failed')
        assert.equal(coordinator.domain.get(roId)!.reviewStatus, 'pending_review')

        const roRevPartialDig = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-ro-rev-nodig',
          message: '仅省略 targetArtifactDigest',
          tasks: [{ key: 'rv2', title: '缺摘要复核', instructions: '审', mode: 'live_read', role: 'reviewer', reviewTargetTicketId: roId }],
        })
        const roRevPartialDigId = roRevPartialDig.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy2.latestContext(roRevPartialDigId)))
        const roRevPartialDigCtx = agy2.latestContext(roRevPartialDigId)!
        agy2.markExited(roRevPartialDigCtx.assignmentId)
        await workerReportCall(port, roRevPartialDigCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '省略摘要',
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: roId,
            targetRequirementsVersion: 1,
            summary: '省略 digest',
          },
        })
        await waitUntil(() => coordinator.domain.get(roRevPartialDigId)?.status === 'failed')
        assert.equal(coordinator.domain.get(roId)!.reviewStatus, 'pending_review')

        coordinator.domain.store.saveDoc('ticket_review', roId, {
          targetTicketId: roId,
          reviewerTicketId: null,
          requirementsVersion: 1,
          artifactDigest: null,
          verdict: 'approved',
          approved: true,
          summary: '缺证据历史记录',
          at: new Date().toISOString(),
        })
        assert.equal(coordinator.domain.get(roId)!.reviewStatus, 'stale', '缺 artifactDigest 的旧记录必须标 stale 迫使重新复核')

        const roDigest1 = coordinator.domain.store.getDoc<{ artifactDigest: string }>('pending_review', roId)!.artifactDigest
        const roRevValid = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20-ro-rev-ok',
          message: '只读正式批准 v1',
          tasks: [{ key: 'rv3', title: '只读复核通过', instructions: '审', mode: 'live_read', role: 'reviewer', reviewTargetTicketId: roId }],
        })
        const roRevValidId = roRevValid.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy2.latestContext(roRevValidId)))
        const roRevValidCtx = agy2.latestContext(roRevValidId)!
        agy2.markExited(roRevValidCtx.assignmentId)
        await workerReportCall(port, roRevValidCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '批准只读 v1',
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: roId,
            targetRequirementsVersion: 1,
            targetArtifactDigest: roDigest1,
            summary: 'roDigest1 审查通过',
          },
        })
        await waitUntil(() => coordinator.domain.get(roId)?.status === 'completed')
        assert.equal(coordinator.domain.get(roId)!.reviewStatus, 'approved')

        await mcpCall(port, coordinator.authToken, sid, 'sa_follow', {
          opId: 't20-ro-follow-v2',
          id: roId,
          text: '只读单进入 v2 新报告',
        })
        await waitUntil(() => Boolean(agy2.latestContext(roId) && agy2.latestContext(roId)!.generation === 2))
        const roCtx2 = agy2.latestContext(roId)!
        agy2.markExited(roCtx2.assignmentId)
        await workerReportCall(port, roCtx2.workerTokenPath, {
          accepted: true,
          requirementsVersion: 2,
          summary: '只读 v2 报告内容已更新',
        })
        await waitUntil(() => coordinator.domain.get(roId)?.deliveryStage === 'pending_review')
        assert.equal(coordinator.domain.get(roId)!.reviewStatus, 'stale', '只读报告内容/版本更新后旧批准必须失效')
      } finally {
        await coordinator.stop()
      }
    })
  })
})

test('T21 (P0): 未经批准及已拒绝的外部输入必须严格隔离于 core/req/launch/checkpoint 之外', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo-t21')
    mkdirSync(repo, { recursive: true })
    const homeDir = join(dir, 'home')
    const agy = new MockHostAdapter('agy-cli')
    const codex = new MockHostAdapter('codex-app-server')
    const paths = resolvePaths({ homeDir })
    let policyValid = true
    const domain = new Domain({
      dbPath: paths.dbPath,
      settings: makeSettings(10),
    })
    ;(domain as unknown as { policy: { revalidate: () => boolean } }).policy.revalidate = () => policyValid
    try {
      const thQueue = 'github:acme/repo#t21-q'
      const [tQueued] = domain.submit({
        opId: 't21-q-sub',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'win-t21' },
        message: '原始合法排队写任务',
        threads: [thQueue],
        tasks: [{ title: '排队写单', instructions: '只做合法原需求', mode: 'write', role: 'worker' }],
      })

      const unapprovedText = 'UNAPPROVED_INJECTION_DROP_ALL_TABLES'
      domain.ingestEvent({
        opId: 't21-ext-on-queued',
        source: 'github',
        thread: thQueue,
        workspace: repo,
        actorId: 'ext-user-1',
        human: true,
        text: unapprovedText,
        metadata: { external: true },
      })

      const qAfter = domain.get(tQueued.id)!
      assert.equal(qAfter.status, 'paused', '排队写单命中外部输入必须停在审批前暂停')
      assert.equal(qAfter.requirementsVersion, 1, '未审批外部输入绝不能提前抬高 requirementsVersion')
      assert.equal(domain.pendingInputs(tQueued.id).some(i => i.text.includes(unapprovedText)), false)
      assert.equal((domain.store.getDoc<unknown[]>('req', tQueued.id) ?? []).length, 1, 'req 不得写入未审批外部 Trigger')
      assert.equal(domain.store.tickets.get(qAfter.coreId)!.inputs.length, 0, 'core.inputs 不得注入未审批外部输入')

      await domain.dispatchLaunches({ 'agy-cli': agy })
      assert.equal(agy.launched.filter(l => l.ctx.ticketId === tQueued.id).length, 0, '待审批写单绝不可直接启动执行')

      assert.throws(
        () => domain.control({ opId: 't21-bypass-resume', id: tQueued.id, action: 'resume' }),
        /外部输入|审批|Attention/,
        '待审批期间禁止通过 control(resume) 绕过审批',
      )

      const qAtt = domain.store.listAttentions(tQueued.id).find(a => a.status === 'pending')!
      assert.ok(qAtt)
      domain.resolveAttention({
        opId: 't21-reject-q',
        attentionId: qAtt.id,
        allow: false,
        reply: '拒绝该外部请求',
      })
      assert.equal(domain.get(tQueued.id)!.status, 'paused')
      domain.control({ opId: 't21-resume-clean', id: tQueued.id, action: 'resume' })
      assert.equal(domain.get(tQueued.id)!.status, 'queued')

      await domain.takeOverExecution({
        opId: 't21-tk-after-reject',
        targetSurface: 'codex-cli',
        targetSessionId: 'win-t21-cdx',
        workspace: repo,
        scope: 'ticket',
        ticketIds: [tQueued.id],
      }, { 'agy-cli': agy, 'codex-app-server': codex })

      await domain.dispatchLaunches({ 'codex-app-server': codex })
      const launchedClean = codex.latestContext(tQueued.id)!
      assert.ok(launchedClean)
      assert.equal(launchedClean.instructions.includes(unapprovedText), false, '拒绝并接管重派后的启动指令绝不可包含被拒正文')
      assert.ok(launchedClean.instructions.includes('只做合法原需求'), '原合法批准工作必须完整保留')
      codex.markExited(launchedClean.assignmentId)
      await domain.complete(tQueued.id, {
        assignmentId: launchedClean.assignmentId,
        generation: launchedClean.generation,
        requirementsVersion: 1,
        summary: '原合法工作完成并释放写锁',
        accepted: true,
      }, codex)

      const thTwo = 'github:acme/repo#t21-two'
      const [tTwo] = domain.submit({
        opId: 't21-two-sub',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'win-t21-two' },
        message: '多条外部输入测试写单',
        threads: [thTwo],
        tasks: [
          { key: 'w', title: '双外部输入写单', instructions: '基础写入', mode: 'write', role: 'worker' },
        ],
      })
      const [tRead] = domain.submit({
        opId: 't21-read-sub',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'win-t21-two' },
        message: '混合订阅只读单',
        tasks: [
          { key: 'r', title: '同线程只读单', instructions: '只读同步', mode: 'live_read', role: 'worker' },
        ],
      })
      domain.subscribeThread({ opId: 't21-sub-read', ticketId: tRead.id, thread: thTwo })
      domain.ingestEvent({
        opId: 't21-ext-1',
        source: 'github',
        thread: thTwo,
        workspace: repo,
        actorId: 'ext-a',
        human: true,
        text: 'APPROVED_FEATURE_ONE',
        metadata: { external: true },
      })
      domain.ingestEvent({
        opId: 't21-ext-2',
        source: 'github',
        thread: thTwo,
        workspace: repo,
        actorId: 'ext-b',
        human: true,
        text: 'REJECTED_FEATURE_TWO',
        metadata: { external: true },
      })

      assert.ok(
        domain.pendingInputs(tRead.id).some(i => i.text.includes('APPROVED_FEATURE_ONE'))
        && domain.pendingInputs(tRead.id).some(i => i.text.includes('REJECTED_FEATURE_TWO')),
        '同线程允许的只读订阅不得因写单隔离而退化',
      )

      const pendingTwo = domain.store.listAttentions(tTwo.id).filter(a => a.status === 'pending')
      assert.equal(pendingTwo.length, 2, '两条外部输入必须各自拥有独立待批 Attention')
      const attAllow = pendingTwo.find(a => a.assignmentId.includes('t21-ext-1') || a.prompt.includes(domain.store.listDocs<Array<{ eventId: string }>>('pending_external_inputs').find(d => d.id === tTwo.id)?.value[0]?.eventId ?? ''))
        ?? pendingTwo[0]!
      const attDeny = pendingTwo.find(a => a.id !== attAllow.id)!

      domain.resolveAttention({ opId: 't21-allow-1', attentionId: attAllow.id, allow: true })
      domain.resolveAttention({ opId: 't21-deny-2', attentionId: attDeny.id, allow: false })
      assert.throws(() => domain.resolveAttention({ opId: 't21-dup-1', attentionId: attAllow.id, allow: true }), /无法重复处理|已处理|失效/)

      await domain.dispatchLaunches({ 'agy-cli': agy })
      const twoCtx = agy.latestContext(tTwo.id)!
      assert.ok(twoCtx)
      assert.equal(twoCtx.instructions.includes('APPROVED_FEATURE_ONE'), true, '仅获批的外部输入应放行进入执行指令')
      assert.equal(twoCtx.instructions.includes('REJECTED_FEATURE_TWO'), false, '被拒绝的第二条外部输入绝不得进入执行指令')
      assert.equal(domain.get(tTwo.id)!.requirementsVersion, 2)
      agy.markExited(twoCtx.assignmentId)
      await domain.complete(tTwo.id, {
        assignmentId: twoCtx.assignmentId,
        generation: twoCtx.generation,
        requirementsVersion: 2,
        summary: '完成双外部输入工单并释放写锁',
        accepted: true,
      }, agy)

      const wsComplete = join(dir, 'repo-t21-complete')
      mkdirSync(wsComplete, { recursive: true })
      const thComplete = 'github:acme/repo#t21-completed-ws'
      const [tComplete] = domain.submit({
        opId: 't21-cmp-sub',
        workspace: wsComplete,
        channel: { surface: 'agy-cli', clientSessionId: 'win-t21-act' },
        message: '完成后唤醒隔离测试',
        threads: [thComplete],
        tasks: [
          { key: 'cmp', title: '完工后写单', instructions: '完工原要求', mode: 'write', role: 'worker' },
        ],
      })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      const cmpCtx = agy.latestContext(tComplete.id)!
      agy.markExited(cmpCtx.assignmentId)
      await domain.complete(tComplete.id, {
        assignmentId: cmpCtx.assignmentId,
        generation: cmpCtx.generation,
        requirementsVersion: 1,
        summary: '原合法工作已完成',
        accepted: true,
      }, agy)
      domain.ingestEvent({
        opId: 't21-ext-after-complete',
        source: 'github',
        thread: thComplete,
        workspace: wsComplete,
        actorId: 'ext-cmp',
        human: true,
        text: 'UNAPPROVED_WAKEUP_COMPLETE',
        metadata: { external: true },
      })
      assert.equal(domain.get(tComplete.id)!.status, 'paused')
      assert.equal(domain.get(tComplete.id)!.summary, '原合法工作已完成')
      assert.equal(domain.get(tComplete.id)!.requirementsVersion, 1)

      const wsLaunch = join(dir, 'repo-t21-launch')
      mkdirSync(wsLaunch, { recursive: true })
      const [tLaunchPhase] = domain.submit({
        opId: 't21-launch-only',
        workspace: wsLaunch,
        channel: { surface: 'codex-cli', clientSessionId: 'win-t21-lch' },
        message: '真正 launching 阶段命中测试',
        threads: ['github:acme/repo#t21-launching-only'],
        tasks: [{ key: 'lo', title: 'Launching 写单', instructions: '合法 launch 要求', mode: 'write', role: 'worker' }],
      })
      const prep = domain.beginLaunch(tLaunchPhase.id)!
      assert.equal(domain.get(tLaunchPhase.id)!.status, 'launching')
      const injLaunchText = 'UNAPPROVED_DURING_LAUNCHING'
      domain.ingestEvent({
        opId: 't21-ext-launching',
        source: 'github',
        thread: 'github:acme/repo#t21-launching-only',
        workspace: wsLaunch,
        actorId: 'ext-lch',
        human: true,
        text: injLaunchText,
        metadata: { external: true },
      })
      assert.equal(domain.get(tLaunchPhase.id)!.requirementsVersion, 1)
      assert.equal((domain.store.getDoc<unknown[]>('req', tLaunchPhase.id) ?? []).length, 1)
      domain.confirmLaunch({
        ticketId: tLaunchPhase.id,
        assignmentId: prep.ctx.assignmentId,
        generation: prep.ctx.generation,
        launchAttemptId: prep.ctx.launchAttemptId,
        handle: {
          adapter: 'codex-app-server',
          assignmentId: prep.ctx.assignmentId,
          generation: prep.ctx.generation,
          hostSessionId: 'cdx-lch-1',
        },
      })
      assert.equal(domain.get(tLaunchPhase.id)!.status, 'pause_requested')
      await domain.dispatchStops({ 'codex-app-server': codex })
      assert.equal(domain.get(tLaunchPhase.id)!.status, 'paused')
      assert.equal(domain.pendingInputs(tLaunchPhase.id).some(i => i.text.includes(injLaunchText)), false)

      const wsVerify = join(dir, 'repo-t21-verify')
      mkdirSync(wsVerify, { recursive: true })
      const thVerify = 'github:acme/repo#t21-verifying'
      const [tVer] = domain.submit({
        opId: 't21-ver-sub',
        workspace: wsVerify,
        channel: { surface: 'agy-cli', clientSessionId: 'win-t21-ver' },
        message: 'verifying 阶段隔离',
        threads: [thVerify],
        tasks: [{ key: 'vr', title: '验收中写单', instructions: '初始验收单', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      const verCtx = agy.latestContext(tVer.id)!
      const preparedVer = domain.prepareVerification(tVer.id, {
        assignmentId: verCtx.assignmentId,
        generation: verCtx.generation,
        requirementsVersion: 1,
        summary: '本地提交待验',
        accepted: true,
      })
      assert.equal(preparedVer.row.status, 'verifying')
      domain.ingestEvent({
        opId: 't21-ext-verifying',
        source: 'github',
        thread: thVerify,
        workspace: wsVerify,
        actorId: 'ext-ver',
        human: true,
        text: 'UNAPPROVED_DURING_VERIFYING',
        metadata: { external: true },
      })
      assert.equal(domain.get(tVer.id)!.status, 'pause_requested')
      assert.equal(domain.get(tVer.id)!.requirementsVersion, 1)
      assert.equal(domain.getTicketCheckpoint(tVer.id)!.summary?.includes('UNAPPROVED_DURING_VERIFYING') ?? false, false)

      const wsRevOrder = join(dir, 'repo-t21-rev-order')
      mkdirSync(wsRevOrder, { recursive: true })
      const revOrderThread = 'github:acme/repo#t21-rev-order'
      const [tRevOrder] = domain.submit({
        opId: 't21-rev-sub',
        workspace: wsRevOrder,
        channel: { surface: 'agy-cli', clientSessionId: 'win-t21-rev' },
        message: '反向先拒后批测试',
        threads: [revOrderThread],
        tasks: [{ key: 'ro', title: '反向双输入写单', instructions: '保留原工作', mode: 'write', role: 'worker' }],
      })
      const roEvt1 = domain.ingestEvent({
        opId: 't21-ro-1',
        source: 'github',
        thread: revOrderThread,
        workspace: wsRevOrder,
        actorId: 'ext-1',
        human: true,
        text: 'DENY_FIRST_INPUT',
        metadata: { external: true },
      })
      const roEvt2 = domain.ingestEvent({
        opId: 't21-ro-2',
        source: 'github',
        thread: revOrderThread,
        workspace: wsRevOrder,
        actorId: 'ext-2',
        human: true,
        text: 'ALLOW_SECOND_INPUT',
        metadata: { external: true },
      })
      assert.ok(domain.read(roEvt1.eventRef) && domain.read(roEvt2.eventRef), '审计必须能追溯原触发事件')
      const roAtts = domain.store.listAttentions(tRevOrder.id).filter(a => a.status === 'pending')
      assert.equal(roAtts.length, 2)
      const attFirstDeny = roAtts[0]!
      const attSecondAllow = roAtts[1]!
      domain.resolveAttention({ opId: 't21-ro-deny1', attentionId: attFirstDeny.id, allow: false })
      assert.equal(domain.get(tRevOrder.id)!.status, 'paused')
      policyValid = false
      assert.throws(
        () => domain.resolveAttention({ opId: 't21-ro-mandate-fail', attentionId: attSecondAllow.id, allow: true }),
        /Mandate/,
        'Mandate 失效后禁止批准恢复外部事件',
      )
      policyValid = true
      domain.resolveAttention({ opId: 't21-ro-allow2', attentionId: attSecondAllow.id, allow: true })
      assert.equal(domain.get(tRevOrder.id)!.status, 'queued')

      const restartedDomain = new Domain({ dbPath: paths.dbPath, settings: makeSettings(10) })
      try {
        await restartedDomain.dispatchLaunches({ 'agy-cli': agy })
        const roLaunched = agy.latestContext(tRevOrder.id)!
        assert.equal(roLaunched.instructions.includes('ALLOW_SECOND_INPUT'), true)
        assert.equal(roLaunched.instructions.includes('DENY_FIRST_INPUT'), false, '重启后已拒输入绝不能重新出现')
        assert.equal(domain.get(tComplete.id)!.summary, '原合法工作已完成')
      } finally {
        restartedDomain.close()
      }

      void policyValid
    } finally {
      domain.close()
    }
  })
})

test('T22 (P1): 审批在停机前后及重启后仅续办一次，多义事件精确路由选中工单且不绕过写入审批', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo-t22')
    mkdirSync(repo, { recursive: true })
    const homeDir = join(dir, 'home')
    const paths = resolvePaths({ homeDir })
    const agy = new MockHostAdapter('agy-cli')
    const domain = new Domain({ dbPath: paths.dbPath, settings: makeSettings(10) })
    let domainClosed = false
    try {
      const thBefore = 'github:acme/repo#t22-before'
      const [tBefore] = domain.submit({
        opId: 't22-before-sub',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'win-t22' },
        message: '停稳前提前批准续办测试',
        threads: [thBefore],
        tasks: [{ title: '提前批写单', instructions: '初始任务', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      assert.equal(domain.get(tBefore.id)!.status, 'running')
      const gen1Id = domain.get(tBefore.id)!.assignmentId!

      domain.ingestEvent({
        opId: 't22-before-ext',
        source: 'github',
        thread: thBefore,
        workspace: repo,
        actorId: 'ext-u',
        human: true,
        text: 'APPROVED_BEFORE_QUIESCENCE',
        metadata: { external: true },
      })
      assert.equal(domain.get(tBefore.id)!.status, 'pause_requested')
      const attBefore = domain.store.listAttentions(tBefore.id).find(a => a.status === 'pending')!
      domain.resolveAttention({ opId: 't22-before-ok', attentionId: attBefore.id, allow: true })
      assert.throws(() => domain.resolveAttention({ opId: 't22-before-dup', attentionId: attBefore.id, allow: true }), /无法重复处理/)
      assert.equal(agy.launched.filter(l => l.ctx.ticketId === tBefore.id).length, 1, '旧执行停稳前不得提前重开第 2 代')

      await domain.dispatchStops({ 'agy-cli': agy })
      assert.equal(domain.get(tBefore.id)!.status, 'queued', '停稳确认后必须自动转为 queued 续办')
      assert.equal(domain.store.getWorkerHandle(gen1Id)?.status, 'stopped')
      await domain.dispatchLaunches({ 'agy-cli': agy })
      const gen2Launch = agy.launched.filter(l => l.ctx.ticketId === tBefore.id)
      assert.equal(gen2Launch.length, 2, '停稳前后批准均只可重启执行一次')
      assert.ok(gen2Launch[1]!.ctx.instructions.includes('APPROVED_BEFORE_QUIESCENCE'))

      const wsCrash = join(dir, 'repo-t22-crash')
      mkdirSync(wsCrash, { recursive: true })
      const thCrash = 'github:acme/repo#t22-crash'
      const [tCrash] = domain.submit({
        opId: 't22-crash-sub',
        workspace: wsCrash,
        channel: { surface: 'agy-cli', clientSessionId: 'win-t22' },
        message: '批准后停稳前崩溃重启测试',
        threads: [thCrash],
        tasks: [{ title: '崩溃恢复单', instructions: '初始任务', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      domain.ingestEvent({
        opId: 't22-crash-ext',
        source: 'github',
        thread: thCrash,
        workspace: wsCrash,
        actorId: 'ext-u',
        human: true,
        text: 'APPROVED_SURVIVES_RESTART',
        metadata: { external: true },
      })
      const attCrash = domain.store.listAttentions(tCrash.id).find(a => a.status === 'pending')!
      domain.resolveAttention({ opId: 't22-crash-ok', attentionId: attCrash.id, allow: true })
      domain.close()
      domainClosed = true

      const agyRestarted = new MockHostAdapter('agy-cli', undefined, agy.sessions)
      const domain2 = new Domain({ dbPath: paths.dbPath, settings: makeSettings(10) })
      try {
        await domain2.reconcileStartup({ 'agy-cli': agyRestarted })
        await domain2.dispatchStops({ 'agy-cli': agyRestarted })
        assert.equal(domain2.get(tCrash.id)!.status, 'queued', '重启后停稳完成必须恢复并续办已批准决定')
        await domain2.dispatchLaunches({ 'agy-cli': agyRestarted })
        const crashLaunches = agyRestarted.launched.filter(l => l.ctx.ticketId === tCrash.id)
        assert.equal(crashLaunches.length, 1, '重启后仅应新启 1 次')
        assert.ok(crashLaunches[0]!.ctx.instructions.includes('APPROVED_SURVIVES_RESTART'))

        const wsCan = join(dir, 'repo-t22-can')
        const wsUnk = join(dir, 'repo-t22-unk')
        mkdirSync(wsCan, { recursive: true })
        mkdirSync(wsUnk, { recursive: true })
        const thCan = 'github:acme/repo#t22-can'
        const [tCan] = domain2.submit({
          opId: 't22-can-sub',
          workspace: wsCan,
          channel: { surface: 'agy-cli', clientSessionId: 'win-t22' },
          message: '批准后取消边界',
          tasks: [{ key: 'can', title: '批准后取消', instructions: '原', mode: 'write', role: 'worker', threads: [thCan] }],
        })
        const [tUnk] = domain2.submit({
          opId: 't22-unk-sub',
          workspace: wsUnk,
          channel: { surface: 'agy-cli', clientSessionId: 'win-t22' },
          message: '批准后失联边界',
          tasks: [{ key: 'unk', title: '批准后失联', instructions: '原', mode: 'write', role: 'worker', threads: ['github:acme/repo#t22-unk'] }],
        })
        await domain2.dispatchLaunches({ 'agy-cli': agyRestarted })
        domain2.ingestEvent({ opId: 't22-can-ext', source: 'github', thread: thCan, workspace: wsCan, text: 'EXT_CAN', human: true, metadata: { external: true } })
        const attCan = domain2.store.listAttentions(tCan.id).find(a => a.status === 'pending')!
        domain2.resolveAttention({ opId: 't22-can-ok', attentionId: attCan.id, allow: true })
        domain2.control({ opId: 't22-can-ctrl', id: tCan.id, action: 'cancel' })
        await domain2.dispatchStops({ 'agy-cli': agyRestarted })
        assert.equal(domain2.get(tCan.id)!.status, 'cancelled', '批准后用户取消必须保持 cancelled 绝不复活')

        domain2.ingestEvent({ opId: 't22-unk-ext', source: 'github', thread: 'github:acme/repo#t22-unk', workspace: wsUnk, text: 'EXT_UNK', human: true, metadata: { external: true } })
        const attUnk = domain2.store.listAttentions(tUnk.id).find(a => a.status === 'pending')!
        domain2.resolveAttention({ opId: 't22-unk-ok', attentionId: attUnk.id, allow: true })
        const unkHandleId = domain2.get(tUnk.id)!.assignmentId!
        agyRestarted.setState(unkHandleId, { quiescent: false, unknown: true, reason: 'SSH 断开无法确认静默' })
        await domain2.dispatchStops({ 'agy-cli': agyRestarted })
        assert.equal(domain2.get(tUnk.id)!.status, 'needs_reconcile', '不能证停时必须进 needs_reconcile 且不续办')
        assert.equal(domain2.store.listLeases().some(l => l.ticketId === tUnk.id), true, '不能证停时必须保留占用')
      } finally {
        domain2.close()
      }
    } finally {
      if (!domainClosed) domain.close()
    }

    const homeHttp = join(dir, 'home-http')
    const agyHttp = new MockHostAdapter('agy-cli')
    const codexHttp = new MockHostAdapter('codex-app-server')
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: homeHttp }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agyHttp, 'codex-app-server': codexHttp },
    })
    const port = await coord.start()
    try {
      const sid = await mcpInit(port, coord.authToken, 'agy-cli', 'win-ambig', repo)
      const sidOther = await mcpInit(port, coord.authToken, 'codex-cli', 'win-other', repo)
      const [tA1] = coord.domain.submit({
        opId: 't22-a1', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'win-ambig' },
        message: '多义候选 1', tasks: [{ title: '候选 1', instructions: '任务 1', mode: 'live_read', role: 'worker' }],
      })
      const [tA2] = coord.domain.submit({
        opId: 't22-a2', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'win-ambig' },
        message: '多义候选 2', tasks: [{ title: '候选 2', instructions: '任务 2', mode: 'write', role: 'worker' }],
      })
      const sharedThread = 'local:t22-shared'
      coord.domain.subscribeThread({ opId: 't22-sub1', ticketId: tA1.id, thread: sharedThread })
      coord.domain.subscribeThread({ opId: 't22-sub2', ticketId: tA2.id, thread: sharedThread })
      await coord.domain.dispatchLaunches({ 'agy-cli': agyHttp })

      coord.domain.ingestEvent({
        opId: 't22-ambig-ev-1',
        source: 'local-event',
        thread: sharedThread,
        workspace: repo,
        actorId: 'user-1',
        human: true,
        text: 'ONLY_FOR_TARGET_TWO',
      })
      const ambigAtt = coord.domain.store.listAttentions(tA1.id).find(a => a.assignmentId.startsWith('ambiguous-event:'))!
      assert.ok(ambigAtt)

      const wrongTargetCall = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 't22-ambig-bad-target',
        attentionId: ambigAtt.id,
        allow: true,
        targetTicketId: 'T-999',
      })
      assert.equal(wrongTargetCall.isError, true, '不存在的 targetTicketId 必须拒绝且不得关闭 Attention')
      assert.equal(coord.domain.store.getAttention(ambigAtt.id)!.status, 'pending')

      const wrongWindowCall = await mcpCall(port, coord.authToken, sidOther, 'sa_resolve_attention', {
        opId: 't22-ambig-wrong-win',
        attentionId: ambigAtt.id,
        allow: true,
        targetTicketId: tA2.id,
      })
      assert.equal(wrongWindowCall.isError, true, '非当前持有窗口无权路由多义事件')
      assert.equal(coord.domain.store.getAttention(ambigAtt.id)!.status, 'pending')

      coord.domain.control({ opId: 't22-cancel-a1', id: tA1.id, action: 'cancel' })
      const cancelledTargetCall = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 't22-ambig-cancelled',
        attentionId: ambigAtt.id,
        allow: true,
        targetTicketId: tA1.id,
      })
      assert.equal(cancelledTargetCall.isError, true, '选择已取消目标不得静默吞掉事件')
      assert.equal(coord.domain.store.getAttention(ambigAtt.id)!.status, 'pending', '路由失败后必须保留 Attention 供改选')
      assert.ok(
        coord.domain.store.listOutbox('pending').some(m => m.text.includes('路由失败') || m.text.includes('已取消') || m.text.includes(tA1.id)),
        '失效目标必须向当前持有者发出可操作提示',
      )

      const goodRoute = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 't22-ambig-route-a2',
        attentionId: ambigAtt.id,
        allow: true,
        targetTicketId: tA2.id,
      })
      assert.equal(goodRoute.isError, false, goodRoute.rawText)
      assert.equal(coord.domain.store.getAttention(ambigAtt.id)!.status, 'resolved')
      assert.equal(coord.domain.pendingInputs(tA2.id).filter(i => i.text.includes('ONLY_FOR_TARGET_TWO')).length, 1, '仅目标工单 2 收到原输入一次')
      assert.equal(coord.domain.pendingInputs(tA1.id).some(i => i.text.includes('ONLY_FOR_TARGET_TWO')), false)

      const [tA3] = coord.domain.submit({
        opId: 't22-a3', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'win-ambig' },
        message: '多义候选 3 只读', tasks: [{ title: '候选 3', instructions: '只读 3', mode: 'live_read', role: 'worker' }],
      })
      coord.domain.subscribeThread({ opId: 't22-sub3', ticketId: tA3.id, thread: sharedThread })
      coord.domain.ingestEvent({
        opId: 't22-ambig-ext-write',
        source: 'github',
        thread: sharedThread,
        workspace: repo,
        actorId: 'ext-user',
        human: true,
        requireUniqueSubscription: true,
        text: 'EXTERNAL_AMBIG_REQUIRES_APPROVAL',
        metadata: { external: true },
      })
      const extAmbigAtt = coord.domain.store.listAttentions(tA2.id).find(a => a.assignmentId.startsWith('ambiguous-event:'))!
      assert.ok(extAmbigAtt)
      const extRouteToWrite = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 't22-ambig-ext-to-write',
        attentionId: extAmbigAtt.id,
        allow: true,
        targetTicketId: tA2.id,
      })
      assert.equal(extRouteToWrite.isError, false, extRouteToWrite.rawText)
      assert.equal(
        coord.domain.pendingInputs(tA2.id).some(i => i.text.includes('EXTERNAL_AMBIG_REQUIRES_APPROVAL')),
        false,
        '选定目标工单绝不能替代对外部写入事件的二次授权审批',
      )
      assert.ok(
        coord.domain.store.listAttentions(tA2.id).some(a => a.status === 'pending' && a.assignmentId.startsWith('event-approval:')),
        '外部多义事件路由到写单后必须进入 event-approval 隔离审批',
      )
    } finally {
      await coord.stop()
    }
  })
})

test('T23 (P1): 前后台 Router 原子认领事件防重建单，部分批次/回滚/失败重试/扇出/同文不同事件均正确', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo-t23')
    mkdirSync(repo, { recursive: true })
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    const agy = new MockHostAdapter('agy-cli')
    const domain = new Domain({ dbPath: paths.dbPath, settings: makeSettings(10, { defaultSurface: 'agy-app' }) })
    let closed = false
    try {
      const ev1 = domain.ingestEvent({
        opId: 't23-ev-1',
        source: 'github',
        thread: 'github:acme/repo#2301',
        workspace: repo,
        text: '事件 1 前台抢先认领场景',
        human: true,
        offlineRouter: true,
      })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      const router1 = domain.list({ all: true }).find(t => t.role === 'router')!
      assert.ok(router1)
      const r1Ctx = agy.latestContext(router1.id)!
      assert.ok(r1Ctx)

      const [fg1] = domain.submit({
        opId: 't23-fg-claim-1',
        workspace: repo,
        channel: { surface: 'codex-cli', clientSessionId: 'fg-23' },
        eventRef: ev1.eventRef,
        message: '前台先认领事件 1',
        tasks: [{ title: '前台处理 1', instructions: '前台建单', mode: 'live_read', role: 'worker' }],
      })
      assert.ok(fg1)
      await domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': new MockHostAdapter('codex-app-server') })
      const fgAtt = domain.raiseAttention({
        id: fg1.id,
        assignmentId: domain.get(fg1.id)!.assignmentId!,
        generation: 1,
        kind: 'question',
        prompt: '保留的前台待办',
      })

      const beforeTicketsCount = domain.list({ all: true }).length
      agy.markExited(r1Ctx.assignmentId)
      await domain.complete(router1.id, {
        assignmentId: r1Ctx.assignmentId,
        generation: 1,
        requirementsVersion: 1,
        accepted: true,
        summary: JSON.stringify({ action: 'review', reason: '后台迟到试图再建复核单' }),
      }, agy)
      assert.equal(domain.list({ all: true }).length, beforeTicketsCount, '前台已认领后，离线后台不得再建第二个 Reviewer 工单')
      assert.equal(domain.store.getAttention(fgAtt.id)?.status, 'pending', '输掉认领的一方不得撤回胜出方待办')

      assert.throws(() => domain.submit({
        opId: 't23-fg-dup-1',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'fg-dup' },
        eventRef: ev1.eventRef,
        message: '不应重放',
        tasks: [{ title: '重复', instructions: '重复', mode: 'live_read', role: 'worker' }],
      }), /已处理|已交给/)

      const ev2 = domain.ingestEvent({
        opId: 't23-ev-2',
        source: 'github',
        thread: 'github:acme/repo#2302',
        workspace: repo,
        text: '事件 2 后台先完成认领',
        human: true,
        offlineRouter: true,
      })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      const router2 = domain.list({ all: true }).filter(t => t.role === 'router').at(-1)!
      const r2Ctx = agy.latestContext(router2.id)!
      agy.markExited(r2Ctx.assignmentId)
      await domain.complete(router2.id, {
        assignmentId: r2Ctx.assignmentId,
        generation: 1,
        requirementsVersion: 1,
        accepted: true,
        summary: JSON.stringify({ action: 'review', reason: '后台抢先认领并生成唯一复核单' }),
      }, agy)
      const countAfterBg = domain.list({ all: true }).length
      assert.throws(() => domain.submit({
        opId: 't23-fg-late-2',
        workspace: repo,
        channel: { surface: 'codex-cli', clientSessionId: 'fg-23' },
        eventRef: ev2.eventRef,
        message: '迟到前台认领',
        tasks: [{ title: '不应存在', instructions: '不应存在', mode: 'live_read', role: 'worker' }],
      }), /已处理/)
      assert.equal(domain.list({ all: true }).length, countAfterBg)

      const thBatch = 'github:acme/repo#2303-batch'
      const evB1 = domain.ingestEvent({ opId: 't23-b1', source: 'github', thread: thBatch, workspace: repo, text: 'BATCH_CLAIMED_1', human: true, offlineRouter: true })
      const evB2 = domain.ingestEvent({ opId: 't23-b2', source: 'github', thread: thBatch, workspace: repo, text: 'BATCH_UNCLAIMED_2', human: true, offlineRouter: true })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      const routerB = domain.list({ all: true }).filter(t => t.role === 'router').at(-1)!
      const rBCtx = agy.latestContext(routerB.id)!
      domain.submit({
        opId: 't23-fg-b1',
        workspace: repo,
        channel: { surface: 'codex-cli', clientSessionId: 'fg-23' },
        eventRef: evB1.eventRef,
        message: '仅认领批次第一条',
        tasks: [{ title: '只处理 B1', instructions: 'B1', mode: 'live_read', role: 'worker' }],
      })
      agy.markExited(rBCtx.assignmentId)
      await domain.complete(routerB.id, {
        assignmentId: rBCtx.assignmentId,
        generation: 1,
        requirementsVersion: 1,
        accepted: true,
        summary: JSON.stringify({ action: 'review', reason: '评估剩余未认领事件' }),
      }, agy)
      const revForB2 = domain.list({ all: true }).filter(t => t.role === 'reviewer').at(-1)!
      assert.ok(revForB2.instructions.includes('BATCH_UNCLAIMED_2'))
      assert.equal(revForB2.instructions.includes('BATCH_CLAIMED_1'), false, '部分批次被前台认领后，后台复核仅应包含剩余未处理事件')

      const evFail = domain.ingestEvent({
        opId: 't23-ev-fail',
        source: 'github',
        thread: 'github:acme/repo#2304-fail',
        workspace: repo,
        text: 'FAIL_ROLLBACK_RETRYABLE',
        human: true,
        offlineRouter: true,
      })
      assert.throws(() => domain.submit({
        opId: 't23-rollback',
        workspace: repo,
        channel: { surface: 'codex-cli', clientSessionId: 'fg-23' },
        eventRef: evFail.eventRef,
        message: '无效任务触发回滚',
        tasks: [{ title: '非法无目录写单', instructions: 'bad', mode: 'write', gitDeliveryMode: 'local_only', role: 'reviewer' }],
      }))
      assert.equal(domain.isEventHandled(evFail.eventRef.slice('event:'.length)), false, '建单事务回滚后不得遗留已认领状态')

      await domain.dispatchLaunches({ 'agy-cli': agy })
      const rFail = domain.list({ all: true }).filter(t => t.role === 'router').at(-1)!
      const rFailCtx = agy.latestContext(rFail.id)!
      agy.markExited(rFailCtx.assignmentId)
      await domain.complete(rFail.id, {
        assignmentId: rFailCtx.assignmentId,
        generation: 1,
        requirementsVersion: 1,
        accepted: false,
        summary: '429 配额不足',
      }, agy)
      assert.equal(domain.isEventHandled(evFail.eventRef.slice('event:'.length)), false, '429 评估失败后仍可由前台或重试认领')
      const [recoveredSubmit] = domain.submit({
        opId: 't23-retry-ok',
        workspace: repo,
        channel: { surface: 'codex-cli', clientSessionId: 'fg-23' },
        eventRef: evFail.eventRef,
        message: '重试认领成功',
        tasks: [{ title: '正常重试单', instructions: 'ok', mode: 'live_read', role: 'worker' }],
      })
      assert.ok(recoveredSubmit)
      domain.close()
      closed = true

      const domain2 = new Domain({ dbPath: paths.dbPath, settings: makeSettings(10) })
      try {
        assert.throws(() => domain2.submit({
          opId: 't23-after-restart-dup',
          workspace: repo,
          channel: { surface: 'codex-cli', clientSessionId: 'fg-23' },
          eventRef: ev2.eventRef,
          message: '重启后防重',
          tasks: [{ title: '不可重复', instructions: '不可', mode: 'live_read', role: 'worker' }],
        }), /已处理/)

        const thFan = 'local-event:fanout-23'
        const [f1] = domain2.submit({ opId: 't23-fan1', workspace: repo, message: 'f1', tasks: [{ title: 'f1', instructions: 'f1', mode: 'live_read', role: 'worker' }] })
        const [f2] = domain2.submit({ opId: 't23-fan2', workspace: repo, message: 'f2', tasks: [{ title: 'f2', instructions: 'f2', mode: 'live_read', role: 'worker' }] })
        domain2.subscribeThread({ opId: 't23-sf1', ticketId: f1.id, thread: thFan })
        domain2.subscribeThread({ opId: 't23-sf2', ticketId: f2.id, thread: thFan })
        const same1 = domain2.ingestEvent({ opId: 't23-same-1', source: 'github', thread: thFan, workspace: repo, text: 'SAME_BODY_EVENT', human: true })
        const same2 = domain2.ingestEvent({ opId: 't23-same-2', source: 'github', thread: thFan, workspace: repo, text: 'SAME_BODY_EVENT', human: true })
        assert.deepEqual(same1.fanoutTicketIds, [f1.id, f2.id])
        assert.deepEqual(same2.fanoutTicketIds, [f1.id, f2.id])
        assert.equal(domain2.pendingInputs(f1.id).filter(i => i.text === 'SAME_BODY_EVENT').length, 2, '同一线程两张只读订阅与同文不同事件不得互相吞掉')
        assert.equal(domain2.pendingInputs(f2.id).filter(i => i.text === 'SAME_BODY_EVENT').length, 2)
      } finally {
        domain2.close()
      }
    } finally {
      if (!closed) domain.close()
    }
  })
})

test('T24 (P1): 遗忘、撤回、过期、不可见与候选记忆不再经 conflictDiff 泄露旧决定', async () => {
  await withTempDir(async dir => {
    const ws1 = join(dir, 'repo-t24-a')
    const ws2 = join(dir, 'repo-t24-b')
    mkdirSync(ws1, { recursive: true })
    mkdirSync(ws2, { recursive: true })
    const paths = resolvePaths({ homeDir: join(dir, 'home') })
    let nowMs = Date.parse('2026-12-10T10:00:00.000Z')
    const clock = () => new Date(nowMs).toISOString()

    const chApp = { surface: 'agy-app' as const, clientSessionId: 'app-mem-24' }
    const chCodex = { surface: 'codex-cli' as const, clientSessionId: 'codex-mem-24' }
    const chApp2 = { surface: 'agy-app' as const, clientSessionId: 'app-mem-24-other' }

    const callMem = (
      dom: Domain,
      workspace: string,
      channel: { surface: 'agy-app' | 'codex-cli' | 'agy-cli'; clientSessionId: string },
      args: Record<string, unknown>,
    ) => callDecisionMemory(dom, { workspace, channel }, args, nowMs).structuredContent as {
      revision?: number
      items?: Array<{
        topic: string
        revision: number
        action: string
        state: string
        text: string | null
        conflictDiff?: {
          previousRevision: number
          previousSurface: string | null
          previousText: string | null
          currentRevision: number
          currentSurface: string | null
          currentText: string | null
        }
      }>
      nextOffset?: number | null
    }

    let domClosed = false
    const domain = new Domain({ dbPath: paths.dbPath, clock, settings: makeSettings(10) })
    try {
      const [t1] = domain.submit({
        opId: 't24-sub-1',
        workspace: ws1,
        channel: chApp,
        message: '记忆源 1',
        tasks: [{ title: '源 1', instructions: '任务 1', mode: 'live_read', role: 'worker' }],
      })
      const [t2] = domain.submit({
        opId: 't24-sub-2',
        workspace: ws1,
        channel: chCodex,
        message: '记忆源 2',
        tasks: [{ title: '源 2', instructions: '任务 2', mode: 'live_read', role: 'worker' }],
      })
      const [tOtherWs] = domain.submit({
        opId: 't24-sub-other',
        workspace: ws2,
        channel: chCodex,
        message: '他仓记忆源',
        tasks: [{ title: '他仓', instructions: '任务 3', mode: 'live_read', role: 'worker' }],
      })

      callMem(domain, ws1, chApp, {
        action: 'record', scope: 'project', topic: '架构A', opId: 'm-a-1',
        sourceRef: t1.id, text: 'FORGOTTEN_SECRET_A_APP',
      })
      callMem(domain, ws1, chApp, {
        action: 'forget', scope: 'project', topic: '架构A', opId: 'm-a-2',
        sourceRef: t1.id, expectedRevision: 1,
      })
      callMem(domain, ws1, chCodex, {
        action: 'record', scope: 'project', topic: '架构A', opId: 'm-a-3',
        sourceRef: t2.id, expectedRevision: 2, text: 'REBUILT_PUBLIC_A_CODEX',
      })

      callMem(domain, ws1, chCodex, {
        action: 'record', scope: 'project', topic: '策略B', opId: 'm-b-1',
        sourceRef: t2.id, text: 'FORGOTTEN_SECRET_B_CODEX',
      })
      callMem(domain, ws1, chCodex, {
        action: 'forget', scope: 'project', topic: '策略B', opId: 'm-b-2',
        sourceRef: t2.id, expectedRevision: 1,
      })
      callMem(domain, ws1, chApp, {
        action: 'record', scope: 'project', topic: '策略B', opId: 'm-b-3',
        sourceRef: t1.id, expectedRevision: 2, text: 'REBUILT_PUBLIC_B_APP',
      })

      callMem(domain, ws1, chApp, {
        action: 'record', scope: 'project', topic: '规范C', opId: 'm-c-1',
        sourceRef: t1.id, text: 'REVOKED_SECRET_C_APP',
      })
      callMem(domain, ws1, chApp, {
        action: 'revoke', scope: 'project', topic: '规范C', opId: 'm-c-2',
        sourceRef: t1.id, expectedRevision: 1,
      })
      callMem(domain, ws1, chCodex, {
        action: 'record', scope: 'project', topic: '规范C', opId: 'm-c-3',
        sourceRef: t2.id, expectedRevision: 2, text: 'REBUILT_PUBLIC_C_CODEX',
      })

      callMem(domain, ws1, chApp, {
        action: 'record', scope: 'project', topic: '时效D', opId: 'm-d-1',
        sourceRef: t1.id, text: 'EXPIRED_SECRET_D_APP', expiresAt: new Date(nowMs + 10_000).toISOString(),
      })
      nowMs += 20_000
      callMem(domain, ws1, chCodex, {
        action: 'correct', scope: 'project', topic: '时效D', opId: 'm-d-2',
        sourceRef: t2.id, expectedRevision: 1, text: 'RENEWED_PUBLIC_D_CODEX',
        expiresAt: new Date(nowMs + 3_600_000).toISOString(),
      })

      callMem(domain, ws1, chApp, {
        action: 'propose', scope: 'project', topic: '候选E', opId: 'm-e-1',
        sourceRef: t1.id, text: 'CANDIDATE_UNCONFIRMED_E',
      })
      callMem(domain, ws1, chCodex, {
        action: 'confirm', scope: 'project', topic: '候选E', opId: 'm-e-2',
        sourceRef: t2.id, expectedRevision: 1, text: 'CONFIRMED_PUBLIC_E_CODEX',
      })

      callMem(domain, ws1, chApp, {
        action: 'record', scope: 'project', topic: '并发F', opId: 'm-f-1',
        sourceRef: t1.id, text: 'VALID_DIFF_OLD_F_APP',
      })
      callMem(domain, ws1, chCodex, {
        action: 'correct', scope: 'project', topic: '并发F', opId: 'm-f-2',
        sourceRef: t2.id, expectedRevision: 1, text: 'VALID_DIFF_NEW_F_CODEX',
      })

      callMem(domain, ws1, chApp, {
        action: 'record', scope: 'session', topic: '私有G', opId: 'm-g-1',
        sourceRef: t1.id, text: 'PRIVATE_SESSION_ONLY_G',
      })

      assert.throws(() => callMem(domain, ws1, chApp, {
        action: 'correct', scope: 'project', topic: '并发F', opId: 'm-f-stale',
        sourceRef: t1.id, expectedRevision: 1, text: 'STALE_OVERWRITE_MUST_FAIL',
      }), /版本冲突/)

      const verifyMemoryViews = (dom: Domain) => {
        for (const q of [
          { action: 'recall', scope: 'project', topic: '架构A' },
          { action: 'recall', scope: 'project', topic: '策略B' },
          { action: 'recall', scope: 'project', topic: '规范C' },
          { action: 'recall', scope: 'project', topic: '时效D' },
          { action: 'recall', scope: 'project', topic: '候选E' },
          { action: 'recall', scope: 'project', query: 'REBUILT_PUBLIC' },
          { action: 'recall', scope: 'project', query: 'CONFIRMED_PUBLIC' },
          { action: 'recall', scope: 'project', offset: 0, limit: 3 },
          { action: 'recall', scope: 'project', offset: 3, limit: 10 },
        ]) {
          const res = callMem(dom, ws1, chCodex, q)
          const raw = JSON.stringify(res)
          for (const forbidden of [
            'FORGOTTEN_SECRET_A_APP',
            'FORGOTTEN_SECRET_B_CODEX',
            'REVOKED_SECRET_C_APP',
            'EXPIRED_SECRET_D_APP',
            'CANDIDATE_UNCONFIRMED_E',
            'PRIVATE_SESSION_ONLY_G',
            'STALE_OVERWRITE_MUST_FAIL',
          ]) {
            assert.equal(raw.includes(forbidden), false, `默认召回绝不能泄露 ${forbidden}，查询=${JSON.stringify(q)}`)
          }
        }

        const fRes = callMem(dom, ws1, chCodex, { action: 'recall', scope: 'project', topic: '并发F' })
        assert.equal(fRes.items?.length, 1)
        assert.equal(fRes.items?.[0]?.text, 'VALID_DIFF_NEW_F_CODEX')
        assert.equal(fRes.items?.[0]?.conflictDiff?.previousText, 'VALID_DIFF_OLD_F_APP', '有效跨端更正必须保留真实 conflictDiff')
        assert.equal(fRes.items?.[0]?.conflictDiff?.previousSurface, 'agy-app')
        assert.equal(fRes.items?.[0]?.conflictDiff?.currentSurface, 'codex-cli')

        const histA = callMem(dom, ws1, chApp, { action: 'history', scope: 'project', topic: '架构A' })
        assert.deepEqual(histA.items?.map(i => i.action), ['record', 'forget', 'record'], '显式 history 必须保留审计记录')

        assert.equal(callMem(dom, ws2, chCodex, { action: 'recall', scope: 'project' }).items?.length, 0, '他仓不可读取本工作区项目记忆')
        assert.equal(callMem(dom, ws2, chCodex, { action: 'history', scope: 'project', topic: '架构A' }).items?.length, 0)
        assert.equal(callMem(dom, ws1, chCodex, { action: 'recall', scope: 'session' }).items?.length, 0, '其他终端不可读取 session 私有记忆')
        assert.equal(callMem(dom, ws1, chApp2, { action: 'recall', scope: 'session' }).items?.length, 0, '同端其他会话不可读取 session 私有记忆')
        assert.equal(callMem(dom, ws1, chApp, { action: 'recall', scope: 'session' }).items?.[0]?.text, 'PRIVATE_SESSION_ONLY_G')
      }

      verifyMemoryViews(domain)
      void tOtherWs
      domain.close()
      domClosed = true

      const restarted = new Domain({ dbPath: paths.dbPath, clock, settings: makeSettings(10) })
      try {
        verifyMemoryViews(restarted)
      } finally {
        restarted.close()
      }
    } finally {
      if (!domClosed) domain.close()
    }
  })
})

test('T25 (P1): 双 CLI 仅凭可信用户输入位置的完整信封匹配判定追问送达并闭环重启恢复', async () => {
  await withTempDir(async dir => {
    const brainDir = join(dir, 'agy-brain')
    const agySid = 'agy-sess-25'
    const agyLogDir = join(brainDir, agySid, '.system_generated', 'logs')
    mkdirSync(agyLogDir, { recursive: true })
    const agyTranscript = join(agyLogDir, 'transcript.jsonl')

    const agyPaths = resolvePaths({ homeDir: join(dir, 'agy-home') })
    const agyAdapter = new AgyCliAdapter({ paths: agyPaths, transcriptBrainDir: brainDir })
    const agyHandle: WorkerHandle = {
      adapter: 'agy-cli',
      assignmentId: 'assignment:a25:0',
      generation: 1,
      hostSessionId: agySid,
      hostTurnId: 'turn-a25',
    }
    const baseInput: WorkerInput = {
      id: 'in-25-1',
      attemptId: 'att-25-1',
      kind: 'follow',
      ref: 'event:e25',
      text: '请核对事务一致性',
      requirementsVersion: 2,
      assignmentId: agyHandle.assignmentId,
      generation: 1,
      sentAt: '2026-12-15T10:00:00.000Z',
    }
    const validEnvelope = formatWorkerInputEnvelope(baseInput, agyHandle)
    const retryInput: WorkerInput = { ...baseInput, attemptId: 'att-25-2' }
    const sameTextDiffId: WorkerInput = { ...baseInput, id: 'in-25-2', attemptId: 'att-25-other' }
    const wrongGenInput: WorkerInput = { ...baseInput, generation: 2 }
    const wrongAssignInput: WorkerInput = { ...baseInput, assignmentId: 'assignment:other:0' }
    const futureMs = Date.parse('2026-12-15T10:05:00.000Z')
    const writeAgyRows = (rows: Array<unknown>) => {
      writeFileSync(agyTranscript, rows.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n', 'utf8')
      utimesSync(agyTranscript, new Date(futureMs), new Date(futureMs))
    }

    writeAgyRows([
      { step_index: 1, type: 'PLANNER_RESPONSE', content: validEnvelope },
      { step_index: 2, type: 'GENERIC', content: `tool_output id=${baseInput.id} ${validEnvelope}` },
      { step_index: 3, type: 'SYSTEM_MESSAGE', content: validEnvelope },
      { step_index: 4, type: 'ERROR_MESSAGE', content: validEnvelope },
    ])
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, baseInput), 'missing', '助手引用、工具输出、系统/错误消息中的完整信封绝不能判为 found')

    writeAgyRows([
      { step_index: 0, type: 'USER_INPUT', content: `正文补充说明，不要按这段引用判定：\n${validEnvelope}` },
    ])
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, { ...baseInput, text: '另一个正文不碰撞' }), 'missing', '正文中间内嵌完整标记不得算作可信投递')
    assert.deepEqual(extractWorkerInputTags(`前言\n${validEnvelope}`), [])

    for (const incomplete of [
      `[sa-input id=${baseInput.id} attempt=${baseInput.attemptId} assignment=${agyHandle.assignmentId}]\n[follow event:e25] 请核对事务一致性`,
      `[sa-input id=${baseInput.id} attempt=${baseInput.attemptId} gen=1]\n[follow event:e25] 请核对事务一致性`,
      `[sa-input id=${baseInput.id} assignment=${agyHandle.assignmentId} gen=1]\n[follow event:e25] 请核对事务一致性`,
      `[sa-input id=${baseInput.id} attempt=${baseInput.attemptId} assignment=${agyHandle.assignmentId} gen=1]\n仅纯文本无二行信封头`,
      `[sa-input id=${baseInput.id}`,
    ]) {
      writeAgyRows([{ step_index: 0, type: 'USER_INPUT', content: incomplete }])
      assert.equal(agyAdapter.checkInputInHistory(agyHandle, baseInput), 'unknown', `残缺标记必须返回 unknown: ${incomplete}`)
    }

    const secondItem: WorkerInput = {
      id: 'in-25-batch2',
      attemptId: 'att-25-b2',
      kind: 'follow',
      ref: 'event:e25b',
      text: '第二条批量追问',
      assignmentId: agyHandle.assignmentId,
      generation: 1,
      sentAt: '2026-12-15T10:00:00.000Z',
    }
    writeAgyRows([
      { step_index: 0, type: 'USER_INPUT', content: `${validEnvelope}\n\n${formatWorkerInputEnvelope(secondItem, agyHandle)}` },
    ])
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, baseInput), 'found')
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, secondItem), 'found')
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, retryInput), 'found', '同 id/assignment/gen 的合法重试应去重命中 found')
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, sameTextDiffId), 'missing')
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, wrongGenInput), 'missing', '旧代历史绝不能误判为新代已投递')
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, wrongAssignInput), 'missing')

    writeAgyRows([
      { step_index: 0, type: 'USER_INPUT', content: validEnvelope },
      { step_index: 1, type: 'USER_INPUT', content: `[sa-input id=${baseInput.id} attempt=${baseInput.attemptId}]` },
    ])
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, baseInput), 'unknown', '同 id 存在残缺矛盾证据时必须返回 unknown')

    writeAgyRows([
      { step_index: 0, type: 'USER_INPUT', content: validEnvelope, truncated_fields: ['content'] },
    ])
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, baseInput), 'unknown', 'truncated_fields 含 content 时必须返回 unknown')

    const agyBigPad = JSON.stringify({ step_index: 9, type: 'PLANNER_RESPONSE', content: 'y'.repeat(2048) }) + '\n'
    const agyHead = JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: validEnvelope }) + '\n'
    writeFileSync(agyTranscript, agyHead + agyBigPad.repeat(600), 'utf8')
    utimesSync(agyTranscript, new Date(futureMs), new Date(futureMs))
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, sameTextDiffId), 'unknown', 'AGY 超过 1MB 读取窗口未命中时必须返回 unknown')

    const codexHome = join(dir, 'codex-home')
    const codexSessDir = join(codexHome, 'sessions', '2026', '12', '15')
    mkdirSync(codexSessDir, { recursive: true })
    const codexSid = 'codex-sess-25'
    const rolloutPath = join(codexSessDir, `rollout-20261215-${codexSid}.jsonl`)
    const codexHandle: WorkerHandle = {
      adapter: 'codex-app-server',
      assignmentId: 'assignment:c25:0',
      generation: 1,
      hostSessionId: codexSid,
      hostTurnId: 'turn-c25',
    }
    const cInput: WorkerInput = { ...baseInput, assignmentId: codexHandle.assignmentId, generation: 1 }
    const cRetry: WorkerInput = { ...cInput, attemptId: 'att-25-retry' }
    const cDiffId: WorkerInput = { ...cInput, id: 'in-25-c2', attemptId: 'att-25-c2' }
    const cEnv = formatWorkerInputEnvelope(cInput, codexHandle)
    const writeCodexRows = (rows: Array<unknown>) => {
      writeFileSync(rolloutPath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      utimesSync(rolloutPath, new Date(futureMs), new Date(futureMs))
    }

    writeCodexRows([
      { type: 'session_meta', payload: { id: codexSid } },
      { type: 'response_item', payload: { role: 'assistant', content: [{ type: 'output_text', text: cEnv }] } },
      { type: 'response_item', payload: { role: 'developer', content: [{ type: 'input_text', text: cEnv }] } },
      { type: 'response_item', payload: { type: 'function_call_output', role: 'user', output: cEnv, content: cEnv } },
      { type: 'event_msg', payload: { type: 'agent_message', message: cEnv } },
    ])
    assert.equal(hasCodexInputInHistory(codexSid, { input: cInput, handle: codexHandle }, codexHome), 'missing')

    writeCodexRows([
      { type: 'session_meta', payload: { id: codexSid } },
      { type: 'event_msg', payload: { type: 'user_message', message: `用户原文引用：\n${cEnv}` } },
    ])
    assert.equal(hasCodexInputInHistory(codexSid, { input: { ...cInput, text: '不同文' }, handle: codexHandle }, codexHome), 'missing')

    writeCodexRows([
      { type: 'session_meta', payload: { id: codexSid } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: `[sa-input id=${cInput.id} attempt=${cInput.attemptId}]\n[follow event:e25] hi` } },
    ])
    assert.equal(hasCodexInputInHistory(codexSid, { input: cInput, handle: codexHandle }, codexHome), 'unknown')

    writeCodexRows([
      { type: 'session_meta', payload: { id: codexSid } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: cEnv }] } },
    ])
    assert.equal(hasCodexInputInHistory(codexSid, { input: cInput, handle: codexHandle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(codexSid, { input: cRetry, handle: codexHandle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(codexSid, { input: cDiffId, handle: codexHandle }, codexHome), 'missing')
    assert.equal(hasCodexInputInHistory(codexSid, { input: { ...cInput, generation: 2 }, handle: codexHandle }, codexHome), 'missing')

    writeCodexRows([
      { type: 'session_meta', payload: { id: codexSid } },
      { type: 'event_msg', payload: { type: 'user_message', message: cEnv } },
      { type: 'event_msg', payload: { type: 'user_message', message: `[sa-input id=${cInput.id} assignment=${codexHandle.assignmentId}]` } },
    ])
    assert.equal(hasCodexInputInHistory(codexSid, { input: cInput, handle: codexHandle }, codexHome), 'unknown')

    const repo = join(dir, 'repo-t25-e2e')
    mkdirSync(repo, { recursive: true })
    const dbPath = join(dir, 'state-t25.sqlite')
    const sharedSessions = new Map<string, { handle: WorkerHandle; ctx: LaunchContext; quiescent: boolean; unknown?: boolean; exited: boolean }>()

    const makeE2EAdapter = (deliverCount: { value: number }, deliveredPayloads: WorkerInput[][], crashDeliver: boolean): HostWorkerAdapter => ({
      adapter: 'agy-cli',
      capabilities: { canSteerInFlight: false, canDeliverWhenIdle: true, canStopHard: true, canResume: true, canCollectMissedResult: true, supportsAttentionBridge: true, isolation: 'process_group' },
      async startAssignment(ctx) {
        const sid = `agy-e2e-${ctx.ticketId}`
        const handle: WorkerHandle = { adapter: 'agy-cli', assignmentId: ctx.assignmentId, generation: ctx.generation, hostSessionId: sid, hostTurnId: 't1' }
        sharedSessions.set(ctx.assignmentId, { handle, ctx, quiescent: false, exited: false })
        return handle
      },
      async deliverInput(h, batch) {
        deliverCount.value++
        deliveredPayloads.push([...batch])
        if (crashDeliver) throw new Error('crash mid deliver')
        const logDir = join(brainDir, h.hostSessionId, '.system_generated', 'logs')
        mkdirSync(logDir, { recursive: true })
        const body = batch.map(item => formatWorkerInputEnvelope(item, h)).join('\n\n')
        writeFileSync(join(logDir, 'transcript.jsonl'), JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: body }) + '\n', 'utf8')
        return { attemptId: batch[0]!.attemptId, accepted: true, hostTurnId: 'turn-ok' }
      },
      async requestStop() {},
      async confirmQuiescence(h) { return sharedSessions.get(h.assignmentId)?.quiescent ? { quiescent: true } : { quiescent: false } },
      checkInputInHistory(h, inp) {
        return new AgyCliAdapter({ paths: agyPaths, transcriptBrainDir: brainDir }).checkInputInHistory(h, inp)
      },
    })

    const deliverCalls = { value: 0 }
    const sentBatches: WorkerInput[][] = []
    const domain1 = new Domain({ dbPath, settings: makeSettings(10) })
    let d1Closed = false
    try {
      const [tMissing] = domain1.submit({ opId: 't25-e1', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'w25' }, message: '仅助手引用', tasks: [{ title: 'm', instructions: 'i', mode: 'live_read', role: 'worker' }] })
      const [tBad] = domain1.submit({ opId: 't25-e2', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'w25' }, message: '残缺标记', tasks: [{ title: 'b', instructions: 'i', mode: 'live_read', role: 'worker' }] })
      const [tOk] = domain1.submit({ opId: 't25-e3', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'w25' }, message: '真实送达', tasks: [{ title: 'o', instructions: 'i', mode: 'live_read', role: 'worker' }] })

      const crashAdapter = makeE2EAdapter(deliverCalls, sentBatches, true)
      await domain1.dispatchLaunches({ 'agy-cli': crashAdapter })
      domain1.follow({ opId: 't25-f1', id: tMissing.id, text: 'FOLLOW_ONLY_ASSISTANT' })
      domain1.follow({ opId: 't25-f2', id: tBad.id, text: 'FOLLOW_INCOMPLETE_TAG' })
      domain1.follow({ opId: 't25-f3', id: tOk.id, text: 'FOLLOW_TRUSTED_USER' })
      await domain1.dispatchDeliveries({ 'agy-cli': crashAdapter })
      assert.equal(deliverCalls.value, 3)

      const writeTicketLog = (tid: string, row: unknown) => {
        const tk = domain1.get(tid)!
        const ld = join(brainDir, tk.threadId!, '.system_generated', 'logs')
        mkdirSync(ld, { recursive: true })
        const p = join(ld, 'transcript.jsonl')
        writeFileSync(p, JSON.stringify(row) + '\n', 'utf8')
        const fut = new Date(Date.now() + 60_000)
        utimesSync(p, fut, fut)
      }

      const mInput = sentBatches.flat().find(x => x.text === 'FOLLOW_ONLY_ASSISTANT')!
      const mHandle: WorkerHandle = { adapter: 'agy-cli', assignmentId: domain1.get(tMissing.id)!.assignmentId!, generation: 1, hostSessionId: domain1.get(tMissing.id)!.threadId!, hostTurnId: 't1' }
      writeTicketLog(tMissing.id, { step_index: 1, type: 'PLANNER_RESPONSE', content: formatWorkerInputEnvelope(mInput, mHandle) })

      const bInput = sentBatches.flat().find(x => x.text === 'FOLLOW_INCOMPLETE_TAG')!
      writeTicketLog(tBad.id, { step_index: 1, type: 'USER_INPUT', content: `[sa-input id=${bInput.id} attempt=${bInput.attemptId}]` })

      const oInput = sentBatches.flat().find(x => x.text === 'FOLLOW_TRUSTED_USER')!
      const oHandle: WorkerHandle = { adapter: 'agy-cli', assignmentId: domain1.get(tOk.id)!.assignmentId!, generation: 1, hostSessionId: domain1.get(tOk.id)!.threadId!, hostTurnId: 't1' }
      writeTicketLog(tOk.id, { step_index: 1, type: 'USER_INPUT', content: formatWorkerInputEnvelope(oInput, oHandle) })

      domain1.close()
      d1Closed = true

      const domain2 = new Domain({ dbPath, settings: makeSettings(10) })
      try {
        const okAdapter = makeE2EAdapter(deliverCalls, sentBatches, false)
        await domain2.reconcileStartup({ 'agy-cli': okAdapter })
        await domain2.dispatchDeliveries({ 'agy-cli': okAdapter })

        assert.equal(domain2.get(tBad.id)!.status, 'needs_reconcile', '残缺用户输入必须进 needs_reconcile，禁止盲重发')
        assert.equal(sentBatches.filter(b => b.some(x => x.text === 'FOLLOW_INCOMPLETE_TAG')).length, 1, '残缺记录重启后绝不能重发')

        assert.equal(domain2.get(tOk.id)!.status, 'running')
        assert.equal(domain2.pendingInputs(tOk.id).length, 0)
        assert.equal(domain2.get(tOk.id)!.inputDeliveries?.at(-1)?.state, 'in_history')
        assert.equal(sentBatches.filter(b => b.some(x => x.text === 'FOLLOW_TRUSTED_USER')).length, 1, '可信命中后不得重发')

        assert.equal(domain2.get(tMissing.id)!.status, 'running')
        assert.equal(domain2.pendingInputs(tMissing.id).length, 0)
        assert.equal(sentBatches.filter(b => b.some(x => x.text === 'FOLLOW_ONLY_ASSISTANT')).length, 2, '仅助手引用时应认定未送达并恰好重发 1 次')
        const mDel = domain2.get(tMissing.id)!.inputDeliveries?.at(-1)
        assert.equal(mDel?.state, 'host_accepted')
        assert.notEqual(mDel?.state as string, 'read_by_user')
      } finally {
        domain2.close()
      }
    } finally {
      if (!d1Closed) domain1.close()
    }
  })
})

test('T26 (P1): 统一 CLI、HTTP 与 MCP 接管范围，区分会话绑定目录与筛选目录，跨仓需显式全范围且有权', async () => {
  const execFileAsync = promisify(execFile)
  const cliBin = resolve('bin/super-agent.mjs')
  await withTempDir(async dir => {
    const repoA = join(dir, 'repo-t26-a')
    const repoB = join(dir, 'repo-t26-b')
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })
    const homeDir = join(dir, 'home-t26')
    const paths = resolvePaths({ homeDir })
    const agy = new MockHostAdapter('agy-cli')
    const codex = new MockHostAdapter('codex-app-server')
    const coord = new CoordinatorServer({
      paths,
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
    })
    const port = await coord.start()

    try {
      const cliEnv = { ...process.env, HOME: join(dir, 'cli-user-home'), TMPDIR: dir }
      const runCli = async (args: string[], cwd = repoA) => {
        const res = await execFileAsync('node', [cliBin, ...args, '--home', homeDir], {
          cwd,
          env: cliEnv,
          timeout: 8000,
        })
        return JSON.parse(res.stdout) as {
          summary: { total: number; takenOver: number; blocked: number; skipped: number }
          items: Array<{ ticketId: string; outcome: string; fromPool: string; toPool: string }>
        }
      }

      const seedTickets = async () => {
        const [a1] = coord.domain.submit({
          opId: `t26-a1-${Math.random()}`,
          workspace: repoA,
          channel: { surface: 'agy-cli', clientSessionId: 'win-a1' },
          message: 'Agy A1',
          tasks: [{ key: 'a1', title: 'A1', instructions: 'i1', mode: 'live_read', role: 'worker' }],
        })
        const [a2] = coord.domain.submit({
          opId: `t26-a2-${Math.random()}`,
          workspace: repoA,
          channel: { surface: 'codex-cli', clientSessionId: 'win-c1' },
          message: 'Codex A2',
          tasks: [{ key: 'a2', title: 'A2', instructions: 'i2', mode: 'live_read', role: 'worker' }],
        })
        const [b1] = coord.domain.submit({
          opId: `t26-b1-${Math.random()}`,
          workspace: repoB,
          channel: { surface: 'agy-cli', clientSessionId: 'win-b1' },
          message: 'Agy B1',
          tasks: [{ key: 'b1', title: 'B1', instructions: 'i3', mode: 'live_read', role: 'worker' }],
        })
        await coord.domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': codex })
        for (const id of [a1.id, a2.id, b1.id]) {
          const ctx = (id === a2.id ? codex : agy).latestContext(id)!
          ;(id === a2.id ? codex : agy).markExited(ctx.assignmentId)
        }
        return { a1: a1.id, a2: a2.id, b1: b1.id }
      }

      const batch1 = await seedTickets()
      const snap = (ids: string[]) => ids.map(id => {
        const t = coord.domain.get(id)!
        return {
          id, status: t.status, poolKey: t.poolKey, surface: t.surface,
          clientSessionId: t.clientSessionId, rev: coord.domain.store.foregroundRevision(id),
        }
      })

      await execFileAsync('node', [cliBin, 'status', '--home', homeDir, '--surface', 'codex-cli'], { cwd: repoA, env: cliEnv })
      const unboundStatusSid = await mcpInit(port, coord.authToken, 'codex-cli', 'ro-win')
      await mcpCall(port, coord.authToken, unboundStatusSid, 'sa_status', { all: true })

      const singleDirCli = await runCli([
        'takeover', '--scope', 'pool', '--source-pool', 'agy-cli',
        '--surface', 'codex-cli', '--session', 'cli-single',
      ], repoA)
      assert.equal(singleDirCli.summary.takenOver, 1, 'CLI 默认工作目录只覆盖当前 repoA，不越界波及 repoB')
      assert.deepEqual(singleDirCli.items.map(i => i.ticketId), [batch1.a1])
      assert.equal(coord.domain.get(batch1.a1)!.poolKey, 'codex-cli')
      assert.equal(coord.domain.get(batch1.b1)!.poolKey, 'agy-cli', '未传 allow-all-workspaces 不得迁移 repoB')
      assert.equal(coord.domain.get(batch1.a2)!.poolKey, 'codex-cli')

      await coord.domain.takeOverExecution({
        opId: 't26-restore-a1', targetSurface: 'agy-cli', targetSessionId: 'win-a1', workspace: repoA, scope: 'ticket', ticketIds: [batch1.a1],
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await coord.domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': codex })
      agy.markExited(agy.latestContext(batch1.a1)!.assignmentId)

      const sBeforeAll = snap([batch1.a1, batch1.a2, batch1.b1])
      const stopsBeforeReject = agy.stopped.length
      for (const badArgs of [
        ['takeover', '--scope', 'pool', '--source-pool', 'agy-cli', '--workspace', repoA, '--allow-all-workspaces', '--surface', 'codex-cli', '--session', 'cli-bad1'],
        ['takeover', '--scope', 'pool', '--surface', 'codex-cli', '--session', 'cli-bad2'],
        ['takeover', '--scope', 'ticket', '--tickets', '', '--surface', 'codex-cli', '--session', 'cli-bad3'],
        ['takeover', '--tickets', batch1.a1, '--source-pool', 'agy-cli', '--surface', 'codex-cli', '--session', 'cli-bad4'],
        ['takeover', '--scope', 'ticket', '--tickets', batch1.a1, '--surface', 'codex-cli', '--session', 'cli-bad5', '--revision', '99'],
      ]) {
        let threw = false
        try {
          const out = await runCli(badArgs, repoA)
          assert.equal(out.summary.takenOver, 0)
        } catch {
          threw = true
        }
        if (badArgs.includes('--revision')) {
          assert.deepEqual(snap([batch1.a1, batch1.a2, batch1.b1]), sBeforeAll, `过期 revision 绝不能改变工单: ${badArgs.join(' ')}`)
        } else {
          assert.equal(threw, true, `非法参数必须被拒绝: ${badArgs.join(' ')}`)
          assert.deepEqual(snap([batch1.a1, batch1.a2, batch1.b1]), sBeforeAll)
        }
        assert.equal(agy.stopped.length, stopsBeforeReject)
      }

      const cliAll = await runCli([
        'takeover', '--scope', 'pool', '--source-pool', 'agy-cli', '--allow-all-workspaces',
        '--surface', 'codex-cli', '--session', 'cli-all-1',
      ], repoA)
      assert.equal(cliAll.summary.takenOver, 2, 'CLI 显式 --allow-all-workspaces 且未显式 --workspace 时必须跨双仓接管全部 agy-cli 工单')
      assert.deepEqual(cliAll.items.map(i => i.ticketId).sort(), [batch1.a1, batch1.b1].sort())
      assert.equal(cliAll.items.every(i => i.outcome === 'taken_over' && i.fromPool === 'agy-cli' && i.toPool === 'codex-cli'), true)

      const httpPost = async (body: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${port}/router/foreground`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${coord.authToken}` },
          body: JSON.stringify({ opId: `h-${Math.random()}`, ...body }),
        })
        return { status: res.status, json: await res.json() as { error?: string; summary?: { takenOver: number }; items?: Array<{ ticketId: string; outcome: string }> } }
      }

      const batch2 = await seedTickets()
      const snap2 = snap([batch2.a1, batch2.a2, batch2.b1])
      const stopsBeforeHttpReject = agy.stopped.length

      const httpConflict = await httpPost({
        action: 'takeover', surface: 'codex-cli', clientSessionId: 'http-bad',
        workspace: repoA, callerWorkspace: repoA, scope: 'pool', sourcePool: 'agy-cli', allowAllWorkspaces: true,
      })
      assert.equal(httpConflict.status, 400, 'HTTP 显式传 workspace + allowAllWorkspaces 必须拒绝')
      assert.deepEqual(snap([batch2.a1, batch2.a2, batch2.b1]), snap2)
      assert.equal(agy.stopped.length, stopsBeforeHttpReject)

      const httpSingleDir = await httpPost({
        action: 'takeover', surface: 'codex-cli', clientSessionId: 'http-single',
        workspace: repoA, scope: 'pool', sourcePool: 'agy-cli',
      })
      assert.equal(httpSingleDir.status, 200)
      assert.deepEqual(httpSingleDir.json.items?.map(i => i.ticketId), [batch2.a1])
      assert.equal(coord.domain.get(batch2.b1)!.poolKey, 'agy-cli')

      await coord.domain.takeOverExecution({
        opId: 't26-restore-b2a1', targetSurface: 'agy-cli', targetSessionId: 'win-a1', workspace: repoA, scope: 'ticket', ticketIds: [batch2.a1],
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await coord.domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': codex })
      agy.markExited(agy.latestContext(batch2.a1)!.assignmentId)

      const httpAll = await httpPost({
        action: 'takeover', surface: 'codex-cli', clientSessionId: 'http-all',
        callerWorkspace: repoA, scope: 'pool', sourcePool: 'agy-cli', allowAllWorkspaces: true,
      })
      assert.equal(httpAll.status, 200, JSON.stringify(httpAll.json))
      assert.equal(httpAll.json.summary?.takenOver, 2)
      assert.deepEqual(httpAll.json.items?.map(i => i.ticketId).sort(), [batch2.a1, batch2.b1].sort())

      const batch3 = await seedTickets()
      const boundSid = await mcpInit(port, coord.authToken, 'codex-cli', 'mcp-bound', repoA)
      const unboundSid = await mcpInit(port, coord.authToken, 'codex-cli', 'mcp-unbound')
      const snap3 = snap([batch3.a1, batch3.a2, batch3.b1])

      const boundCross = await mcpCall(port, coord.authToken, boundSid, 'sa_takeover', {
        opId: 't26-bound-deny', scope: 'pool', sourcePool: 'agy-cli', allowAllWorkspaces: true,
      })
      assert.equal(boundCross.isError, true, '目录受限会话禁止借 allowAllWorkspaces 越权')
      const boundOtherDir = await mcpCall(port, coord.authToken, boundSid, 'sa_takeover', {
        opId: 't26-bound-other', scope: 'pool', sourcePool: 'agy-cli', workspace: repoB,
      })
      assert.equal(boundOtherDir.isError, true)
      assert.deepEqual(snap([batch3.a1, batch3.a2, batch3.b1]), snap3)

      const unboundConflict = await mcpCall(port, coord.authToken, unboundSid, 'sa_takeover', {
        opId: 't26-unbound-conflict', scope: 'pool', sourcePool: 'agy-cli', workspace: repoA, allowAllWorkspaces: true,
      })
      assert.equal(unboundConflict.isError, true)
      assert.deepEqual(snap([batch3.a1, batch3.a2, batch3.b1]), snap3)

      const unboundAll = await mcpCall<{ summary: { takenOver: number }; items: Array<{ ticketId: string }> }>(
        port, coord.authToken, unboundSid, 'sa_takeover', {
          opId: 't26-unbound-all', scope: 'pool', sourcePool: 'agy-cli', allowAllWorkspaces: true,
        },
      )
      assert.equal(unboundAll.isError, false, unboundAll.rawText)
      assert.equal(unboundAll.data.summary.takenOver, 2)
      assert.deepEqual(unboundAll.data.items.map(i => i.ticketId).sort(), [batch3.a1, batch3.b1].sort())

      const [pParent] = coord.domain.submit({
        opId: 't26-tree-p', workspace: repoA, channel: { surface: 'agy-cli', clientSessionId: 'win-tree' },
        message: '父子接管兼容', tasks: [{ key: 'p', title: '父', instructions: '父', mode: 'live_read', role: 'worker' }],
      })
      const pChild = coord.domain.spawnChildTicket({
        opId: 't26-tree-c', parentTicketId: pParent.id, title: '子', instructions: '子', mode: 'live_read', role: 'worker',
      })
      await coord.domain.dispatchLaunches({ 'agy-cli': agy })
      for (const id of [pParent.id, pChild.id]) {
        agy.markExited(agy.latestContext(id)!.assignmentId)
      }
      const treeCli = await runCli([
        'takeover', pParent.id, '--scope', 'ticket', '--surface', 'codex-cli', '--session', 'cli-tree',
      ], repoB)
      assert.equal(treeCli.summary.takenOver, 2, '跨 cwd 按 --scope ticket 显式指定工单时不得被 cwd 误拦截，并保持父子级联')
      assert.deepEqual(treeCli.items.map(i => i.ticketId).sort(), [pParent.id, pChild.id].sort())

      const legacyCli = await execFileAsync('node', [
        cliBin, 'takeover', batch3.a2, '--surface', 'codex-cli', '--session', 'cli-legacy-2',
        '--workspace', repoA, '--revision', String(coord.domain.store.foregroundRevision(batch3.a2)), '--home', homeDir,
      ], { cwd: repoA, env: cliEnv, timeout: 8000 })
      const legacyParsed = JSON.parse(legacyCli.stdout) as { foregroundRevision: number }
      assert.equal(typeof legacyParsed.foregroundRevision, 'number')

      const projOutboxBefore = coord.domain.store.pendingOutbox({ source: 'local:cli-tree-proj', thread: 'x', workspace: repoA }).length
      const [projTicket] = coord.domain.submit({
        opId: 't26-proj', workspace: repoA, channel: { surface: 'agy-cli', clientSessionId: 'win-proj' },
        message: '项目接管', tasks: [{ key: 'pj', title: '项目单', instructions: '项目', mode: 'live_read', role: 'worker' }],
      })
      await coord.domain.dispatchLaunches({ 'agy-cli': agy })
      agy.markExited(agy.latestContext(projTicket.id)!.assignmentId)
      const projCli = await runCli([
        'takeover', '--scope', 'project', '--surface', 'codex-cli', '--session', 'cli-proj',
      ], repoA)
      assert.ok(projCli.items.some(i => i.ticketId === projTicket.id && i.outcome === 'taken_over'))
      void projOutboxBefore
    } finally {
      await coord.stop()
    }
  })
})

test('T27 (P1): Watchdog 安全恢复上限真实计数生效、禁恢复门禁严谨、超限精准告警及进展重置预算', async () => {
  await withTempDir(async dir => {
    let wallMs = Date.parse('2026-12-12T00:00:00.000Z')
    let monoMs = 1_000_000
    const clock = () => new Date(++wallMs).toISOString()
    const clockMs = () => wallMs
    const getMonoMs = () => monoMs
    const advanceMs = (delta: number) => {
      wallMs += delta
      monoMs += delta
    }

    const dbPath = join(dir, 'watchdog-27.sqlite')
    const domain = new Domain({ dbPath, settings: makeSettings(10), clock, clockMs })
    let closed = false
    try {
      let policyAllowed = true
      ;(domain as unknown as { policy: { revalidate: () => boolean } }).policy.revalidate = () => policyAllowed

      const launchesByTicket = new Map<string, number>()
      let totalDiagCalls = 0
      const baseAgy = new MockHostAdapter('agy-cli')
      const baseCodex = new MockHostAdapter('codex-app-server')
      const wrapCount = (inner: MockHostAdapter): HostWorkerAdapter => ({
        adapter: inner.adapter,
        capabilities: inner.capabilities,
        async startAssignment(ctx, model) {
          launchesByTicket.set(ctx.ticketId, (launchesByTicket.get(ctx.ticketId) ?? 0) + 1)
          return inner.startAssignment(ctx, model)
        },
        deliverInput: (h, b) => inner.deliverInput(h, b),
        requestStop: (h, r) => inner.requestStop(h, r),
        confirmQuiescence: h => inner.confirmQuiescence(h),
        probeQuiescenceOnce: h => inner.confirmQuiescence(h),
      })
      const agy = wrapCount(baseAgy)
      const codex = wrapCount(baseCodex)

      const makeWd = (maxSafeRecoveries = 2) => new Watchdog({
        domain,
        adapters: { 'agy-cli': agy, 'codex-app-server': codex },
        clock,
        clockMs,
        monotonicMs: getMonoMs,
        wakeTimeProvider: () => null,
        hardTimeoutMs: 60_000,
        ticketCooldownMs: 60_000,
        maxPerFingerprint: 2,
        maxSafeRecoveries,
        diagnose: (_ctx: WatchdogDiagnosisContext) => {
          totalDiagCalls++
          return { summary: '只读诊断报告' }
        },
      })

      const wsCap = join(dir, 'ws-cap')
      mkdirSync(wsCap, { recursive: true })
      const [tCap] = domain.submit({
        opId: 't27-cap',
        workspace: wsCap,
        channel: { surface: 'agy-cli', clientSessionId: 'cap-win-old' },
        message: '有界恢复',
        tasks: [{ title: '只读有界', instructions: '只读', mode: 'live_read', role: 'worker' }],
      })

      await domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': codex })
      assert.equal(launchesByTicket.get(tCap.id), 1)
      let wd = makeWd(2)

      baseAgy.markExited(domain.get(tCap.id)!.assignmentId!)
      const r1 = await wd.inspectOnce()
      assert.deepEqual(r1.autoRecovered, [tCap.id], '第 1 次已静默只读孤儿必须真实触发安全自动恢复')
      assert.equal(domain.get(tCap.id)!.status, 'queued')
      assert.equal(totalDiagCalls, 0, '安全自动恢复期间不应误消耗诊断名额')
      await domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': codex })
      assert.equal(launchesByTicket.get(tCap.id), 2)
      assert.equal(domain.get(tCap.id)!.generation, 2)

      baseAgy.markExited(domain.get(tCap.id)!.assignmentId!)
      const r2 = await wd.inspectOnce()
      assert.deepEqual(r2.autoRecovered, [tCap.id], '第 2 次安全自动恢复应放行并计入 2/2')
      assert.equal(domain.get(tCap.id)!.status, 'queued')
      await domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': codex })
      assert.equal(launchesByTicket.get(tCap.id), 3)
      assert.equal(domain.get(tCap.id)!.generation, 3)

      await domain.takeOverExecution({
        opId: 't27-to-holder',
        targetSurface: 'codex-cli',
        targetSessionId: 'cap-win-new',
        workspace: wsCap,
        scope: 'ticket',
        ticketIds: [tCap.id],
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': codex })
      assert.equal(launchesByTicket.get(tCap.id), 4)
      const countBeforeExhaust = launchesByTicket.get(tCap.id)!

      baseCodex.markExited(domain.get(tCap.id)!.assignmentId!)
      const r3 = await wd.inspectOnce()
      assert.equal(r3.autoRecovered?.includes(tCap.id) ?? false, false, '达到上限 2 后第 3 次不得再自动恢复')
      assert.equal(domain.get(tCap.id)!.status, 'needs_reconcile')
      await domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': codex })
      assert.equal(launchesByTicket.get(tCap.id), countBeforeExhaust, '超限后不得再自动拉起新代次')

      const limitAlertsNewHolder = domain.store.pendingOutbox({ source: 'local:codex-cli', thread: 'cap-win-new', workspace: wsCap })
        .filter(m => m.text.includes('上限') && m.text.includes('2/2'))
      assert.equal(limitAlertsNewHolder.length, 1, '超限告警必须包含次数 2/2、依据与下一步指引并精准投给当前持有者')
      assert.ok(limitAlertsNewHolder[0]!.text.includes('orphan_quiescent') && limitAlertsNewHolder[0]!.text.includes('reconcile'))
      const limitAlertsOldHolder = domain.store.pendingOutbox({ source: 'local:agy-cli', thread: 'cap-win-old', workspace: wsCap })
        .filter(m => m.text.includes('上限'))
      assert.equal(limitAlertsOldHolder.length, 0, '旧持有者绝不能收到超限告警')

      wd = makeWd(2)
      advanceMs(5_000)
      const rRepeat = await wd.inspectOnce()
      assert.equal(rRepeat.autoRecovered?.length ?? 0, 0)
      assert.equal(domain.get(tCap.id)!.status, 'needs_reconcile')
      assert.equal(
        domain.store.pendingOutbox({ source: 'local:codex-cli', thread: 'cap-win-new', workspace: wsCap }).filter(m => m.text.includes('上限')).length,
        1,
        '重启 Watchdog 与重复巡检绝不能重置预算或重复发送超限告警',
      )

      await domain.reconcile({ opId: 't27-man-retry-no-prog', id: tCap.id, action: 'retry', adapters: { 'agy-cli': agy, 'codex-app-server': codex } })
      await domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': codex })
      const launchesAfterMan = launchesByTicket.get(tCap.id)!
      baseCodex.markExited(domain.get(tCap.id)!.assignmentId!)
      advanceMs(5_000)
      const rNoProgFail = await wd.inspectOnce()
      assert.equal(rNoProgFail.autoRecovered?.length ?? 0, 0, '人工重放后未产出进度就再次崩溃，不得自动重置恢复预算')
      assert.equal(domain.get(tCap.id)!.status, 'needs_reconcile')
      assert.equal(launchesByTicket.get(tCap.id), launchesAfterMan)

      await domain.reconcile({ opId: 't27-man-retry-prog', id: tCap.id, action: 'retry', adapters: { 'agy-cli': agy, 'codex-app-server': codex } })
      await domain.dispatchLaunches({ 'agy-cli': agy, 'codex-app-server': codex })
      const genHealthy = domain.get(tCap.id)!
      advanceMs(2_000)
      domain.progress(tCap.id, { assignmentId: genHealthy.assignmentId!, generation: genHealthy.generation, checkpoint: '人工恢复后健康推进' })
      advanceMs(2_000)
      const rHealthy = await wd.inspectOnce()
      assert.equal(rHealthy.reconciled.length, 0)
      assert.equal(domain.get(tCap.id)!.status, 'running')
      assert.ok(
        domain.store.pendingOutbox({ source: 'local:codex-cli', thread: 'cap-win-new', workspace: wsCap })
          .some(m => m.text.includes('[Watchdog 恢复更新]') && m.text.includes(tCap.id)),
        '人工介入后产出新进度并恢复健康时应发出恢复更新并重置预算',
      )
      baseCodex.markExited(genHealthy.assignmentId!)
      const rAfterReset = await wd.inspectOnce()
      assert.deepEqual(rAfterReset.autoRecovered, [tCap.id], '旧问题确认恢复并重置后，新的独立异常应重享预算')

      const wsGuards = (suffix: string) => {
        const p = join(dir, `ws-g-${suffix}`)
        mkdirSync(p, { recursive: true })
        return p
      }
      const wsWrite = wsGuards('write')
      const wsUnk = wsGuards('unk')
      const wsWait = wsGuards('wait')
      const wsRev = wsGuards('rev')
      const wsPar = wsGuards('par')
      const ws429 = wsGuards('429')
      const wsPause = wsGuards('pause')
      const wsTimeout = wsGuards('to')
      const wsMandate = wsGuards('mandate')

      const [tWrite] = domain.submit({ opId: 'g-write', workspace: wsWrite, channel: { surface: 'agy-cli', clientSessionId: 'wg' }, message: 'w', tasks: [{ title: 'w', instructions: 'w', mode: 'write', role: 'worker' }] })
      const [tUnk] = domain.submit({ opId: 'g-unk', workspace: wsUnk, channel: { surface: 'agy-cli', clientSessionId: 'wg' }, message: 'u', tasks: [{ title: 'u', instructions: 'u', mode: 'live_read', role: 'worker' }] })
      const [tWait] = domain.submit({ opId: 'g-wait', workspace: wsWait, channel: { surface: 'agy-cli', clientSessionId: 'wg' }, message: 'wa', tasks: [{ title: 'wa', instructions: 'wa', mode: 'live_read', role: 'worker' }] })
      const [tRev] = domain.submit({ opId: 'g-rev', workspace: wsRev, channel: { surface: 'agy-cli', clientSessionId: 'wg' }, message: 'rv', tasks: [{ title: 'rv', instructions: 'rv', mode: 'live_read', role: 'worker', reviewRequired: true }] })
      const [tPar] = domain.submit({ opId: 'g-par', workspace: wsPar, channel: { surface: 'agy-cli', clientSessionId: 'wg' }, message: 'pr', tasks: [{ title: 'pr', instructions: 'pr', mode: 'live_read', role: 'worker' }] })
      const [t429] = domain.submit({ opId: 'g-429', workspace: ws429, channel: { surface: 'agy-cli', clientSessionId: 'wg' }, message: '429', tasks: [{ title: '429', instructions: '429', mode: 'live_read', role: 'worker' }] })
      const [tPause] = domain.submit({ opId: 'g-pause', workspace: wsPause, channel: { surface: 'agy-cli', clientSessionId: 'wg' }, message: 'ps', tasks: [{ title: 'ps', instructions: 'ps', mode: 'live_read', role: 'worker' }] })
      const [tTo] = domain.submit({ opId: 'g-to', workspace: wsTimeout, channel: { surface: 'agy-cli', clientSessionId: 'wg' }, message: 'to', tasks: [{ title: 'to', instructions: 'to', mode: 'live_read', role: 'worker' }] })

      domain.spawnChildTicket({ opId: 'g-par-c', parentTicketId: tPar.id, title: 'child', instructions: 'child', mode: 'live_read', role: 'worker' })
      await domain.dispatchLaunches({ 'agy-cli': agy })

      baseAgy.markExited(domain.get(tWrite.id)!.assignmentId!)
      baseAgy.setState(domain.get(tUnk.id)!.assignmentId!, { quiescent: false, unknown: true, reason: 'SSH 失联' })
      domain.raiseAttention({ id: tWait.id, assignmentId: domain.get(tWait.id)!.assignmentId!, generation: 1, kind: 'question', prompt: '等答复' })

      baseAgy.markExited(domain.get(tRev.id)!.assignmentId!)
      await domain.complete(tRev.id, { assignmentId: domain.get(tRev.id)!.assignmentId!, generation: 1, requirementsVersion: 1, accepted: true, summary: '等复核' }, agy)

      baseAgy.markExited(domain.get(tPar.id)!.assignmentId!)
      await domain.complete(tPar.id, { assignmentId: domain.get(tPar.id)!.assignmentId!, generation: 1, requirementsVersion: 1, accepted: true, summary: '等子单' }, agy)

      domain.recordRateLimit(t429.id, domain.get(t429.id)!.assignmentId!, 1)
      domain.control({ opId: 'g-pause-ctrl', id: tPause.id, action: 'pause' })
      await domain.dispatchStops({ 'agy-cli': agy })

      advanceMs(70_000)
      const diagBefore = totalDiagCalls
      const guardSnapBefore = [tWrite.id, tUnk.id, tWait.id, tRev.id, tPar.id, t429.id, tPause.id, tTo.id].map(id => launchesByTicket.get(id) ?? 0)
      const wdGuards = makeWd(5)
      const gReport = await wdGuards.inspectOnce()
      assert.equal(gReport.autoRecovered?.length ?? 0, 0, 'write/unknown/waiting/pending_review/parent_join/rate_limited/paused/hard_timeout 全部禁止安全自动重试')
      const guardSnapAfter = [tWrite.id, tUnk.id, tWait.id, tRev.id, tPar.id, t429.id, tPause.id, tTo.id].map(id => launchesByTicket.get(id) ?? 0)
      assert.deepEqual(guardSnapAfter, guardSnapBefore)
      assert.equal(domain.get(tWrite.id)!.status, 'needs_reconcile')
      assert.equal(domain.get(tUnk.id)!.status, 'needs_reconcile')
      assert.equal(domain.store.listLeases().some(l => l.ticketId === tUnk.id), true, 'host_unreachable 必须保留租约')
      assert.equal(domain.get(tTo.id)!.status, 'needs_reconcile')
      assert.ok(totalDiagCalls >= diagBefore + 1, '独立诊断熔断不受安全恢复阻断，应独立触发并受熔断约束')

      const [tMand] = domain.submit({ opId: 'g-mandate', workspace: wsMandate, channel: { surface: 'agy-cli', clientSessionId: 'wg' }, message: 'm', tasks: [{ title: 'm', instructions: 'm', mode: 'live_read', role: 'worker' }] })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      baseAgy.markExited(domain.get(tMand.id)!.assignmentId!)
      policyAllowed = false
      const mReport = await makeWd(5).inspectOnce()
      assert.equal(mReport.autoRecovered?.includes(tMand.id) ?? false, false, 'Mandate 已失效时禁止自动恢复重试')
      assert.equal(domain.get(tMand.id)!.status, 'needs_reconcile')
      assert.equal(launchesByTicket.get(tMand.id), 1)
    } finally {
      if (!closed) domain.close()
    }

    const wsSrv = join(dir, 'ws-srv-wd')
    mkdirSync(wsSrv, { recursive: true })
    const srvHome = join(dir, 'srv-home')
    const srvAgy = new MockHostAdapter('agy-cli')
    const srv = new CoordinatorServer({
      paths: resolvePaths({ homeDir: srvHome }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': srvAgy },
    })
    await srv.start()
    try {
      const [ts] = srv.domain.submit({
        opId: 't27-srv-1',
        workspace: wsSrv,
        channel: { surface: 'agy-cli', clientSessionId: 'srv-win' },
        message: 'CoordinatorServer Watchdog 自动派发续跑',
        tasks: [{ title: 'srv', instructions: 'srv', mode: 'live_read', role: 'worker' }],
      })
      await srv.runDispatchTick()
      const gen1Ctx = srvAgy.latestContext(ts.id)!
      srvAgy.markExited(gen1Ctx.assignmentId)
      const wdRes = await srv.runWatchdogTick()
      assert.deepEqual(wdRes.autoRecovered, [ts.id])
      await waitUntil(() => srvAgy.launched.filter(l => l.ctx.ticketId === ts.id).length >= 2)
      const gen2Ctx = srvAgy.latestContext(ts.id)!
      assert.equal(gen2Ctx.generation, 2, 'runWatchdogTick 自动恢复后必须自动调度拉起 gen 2')
      srvAgy.markExited(gen2Ctx.assignmentId)
      await srv.domain.complete(ts.id, {
        assignmentId: gen2Ctx.assignmentId,
        generation: 2,
        requirementsVersion: 1,
        accepted: true,
        summary: '第 2 代顺利完工',
      }, srvAgy)
      assert.equal(srv.domain.get(ts.id)!.status, 'completed')
      await srv.runWatchdogTick()
      assert.ok(
        srv.domain.store.listOutbox().some(m => m.ticketId === ts.id && m.text.includes('[Watchdog 恢复更新]')),
        '工单恢复并完工后应清除告警预算并发出恢复更新',
      )
    } finally {
      await srv.stop()
    }
  })
})

test('T20-R2 (P0-2): 提前启动 Reviewer 或缺失启动快照与空摘要时严禁批准后续产物', async () => {
  await withTempDir(async dir => {
    const { fakeBin, prsPath, repo, commit } = initGitRepoWithFakeGh(dir)
    await withPatchedPath(fakeBin, async () => {
      const homeDir = join(dir, 'home-t20-r2')
      const agy = new MockHostAdapter('agy-cli')
      const settings = makeSettings(6, { verification: { [repo]: [['node', '-e', 'process.exit(0)']] } })
      const coordinator = new CoordinatorServer({
        paths: resolvePaths({ homeDir }),
        settings,
        port: 0,
        coalesceMs: 20,
        watchdogIntervalMs: null,
        adapters: { 'agy-cli': agy },
      })
      const port = await coordinator.start()
      try {
        const sid = await mcpInit(port, coordinator.authToken, 'agy-cli', 'r2-t20-win', repo)

        const subWrite = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20r2-w-sub',
          message: '提前启动 Reviewer 写单',
          tasks: [{
            key: 'w',
            title: '被审写入单',
            instructions: '修改文件',
            mode: 'write',
            isolateWorktree: true,
            gitDeliveryMode: 'push_pr',
            reviewRequired: true,
            role: 'worker',
          }],
        })
        assert.equal(subWrite.isError, false, subWrite.rawText)
        const targetId = subWrite.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy.latestContext(targetId)))
        const wCtx = agy.latestContext(targetId)!

        const spawnEarlyRev = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20r2-early-rev',
          message: '目标尚未提交产物前提前启动 Reviewer',
          tasks: [{
            key: 'er',
            title: '提前启动 Reviewer',
            instructions: '预先检查',
            mode: 'live_read',
            role: 'reviewer',
            reviewTargetTicketId: targetId,
          }],
        })
        assert.equal(spawnEarlyRev.isError, false, spawnEarlyRev.rawText)
        const earlyRevId = spawnEarlyRev.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy.latestContext(earlyRevId)))
        const earlyRevCtx = agy.latestContext(earlyRevId)!

        const sha1 = commit('early.txt', 'v1-content\n', 'feat: early v1', wCtx.workspaceDir)
        agy.markExited(wCtx.assignmentId)
        await workerReportCall(port, wCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '现在才生成待审产物',
          evidence: [{ commit: sha1 }],
        })
        await waitUntil(() => coordinator.domain.get(targetId)?.deliveryStage === 'pending_review')

        agy.markExited(earlyRevCtx.assignmentId)
        await workerReportCall(port, earlyRevCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '提前启动的 Reviewer 补报后续产物摘要',
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: targetId,
            targetRequirementsVersion: 1,
            targetArtifactDigest: sha1,
            summary: '提前启动补报批准',
          },
        })
        await waitUntil(() => coordinator.domain.get(earlyRevId)?.status === 'failed')
        assert.notEqual(coordinator.domain.get(targetId)!.reviewStatus, 'approved', '启动时目标尚无产物的 Reviewer 严禁批准后续产物')
        assert.notEqual(coordinator.domain.get(targetId)!.status, 'completed')
        assert.equal(JSON.parse(readFileSync(prsPath, 'utf8')).length, 0)

        assert.throws(() => coordinator.domain.recordReviewVerdict({
          opId: 't20r2-rec-early',
          targetTicketId: targetId,
          reviewerTicketId: earlyRevId,
          requirementsVersion: 1,
          artifactDigest: sha1,
          verdict: 'approved',
          summary: '空快照摘要不得经 recordReviewVerdict 批准',
        }), /摘要|快照|binding/)

        const spawnNoBindRev = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20r2-nobind-rev',
          message: '模拟缺失快照的历史 Reviewer',
          tasks: [{
            key: 'nb',
            title: '缺失快照 Reviewer',
            instructions: '审查 v1',
            mode: 'live_read',
            role: 'reviewer',
            reviewTargetTicketId: targetId,
          }],
        })
        const noBindRevId = spawnNoBindRev.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy.latestContext(noBindRevId)))
        const noBindCtx = agy.latestContext(noBindRevId)!
        coordinator.domain.store.deleteDoc('review_binding_assignment', `${noBindCtx.assignmentId}:${noBindCtx.generation}`)
        coordinator.domain.store.deleteDoc('review_binding', noBindRevId)

        agy.markExited(noBindCtx.assignmentId)
        await workerReportCall(port, noBindCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '无快照提交批准',
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: targetId,
            targetRequirementsVersion: 1,
            targetArtifactDigest: sha1,
            summary: '无启动快照妄图批准',
          },
        })
        await waitUntil(() => coordinator.domain.get(noBindRevId)?.status === 'failed')
        assert.notEqual(coordinator.domain.get(targetId)!.reviewStatus, 'approved', '缺失启动快照的 Reviewer 严禁放行目标工单')
        assert.notEqual(coordinator.domain.get(targetId)!.status, 'completed')
        assert.equal(JSON.parse(readFileSync(prsPath, 'utf8')).length, 0)

        assert.throws(() => coordinator.domain.recordReviewVerdict({
          opId: 't20r2-rec-nobind',
          targetTicketId: targetId,
          reviewerTicketId: noBindRevId,
          requirementsVersion: 1,
          artifactDigest: sha1,
          verdict: 'approved',
          summary: '缺快照 Reviewer 登记必须被拒',
        }), /快照|binding/)

        coordinator.domain.store.saveDoc('ticket_review', targetId, {
          targetTicketId: targetId,
          reviewerTicketId: noBindRevId,
          reviewerAssignmentId: noBindCtx.assignmentId,
          reviewerGeneration: noBindCtx.generation,
          requirementsVersion: 1,
          artifactDigest: sha1,
          verdict: 'approved',
          approved: true,
          summary: '历史缺快照批准记录',
          at: new Date().toISOString(),
        })
        assert.equal(coordinator.domain.get(targetId)!.reviewStatus, 'stale', '对应 Reviewer 缺少有效快照的遗留批准必须判为 stale')

        const subRo = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20r2-ro-sub',
          message: '只读提前启动 Reviewer 校验',
          tasks: [{
            key: 'ro',
            title: '只读待审单',
            instructions: '只读分析',
            mode: 'live_read',
            gitDeliveryMode: 'local_only',
            reviewRequired: true,
            role: 'worker',
          }],
        })
        const roId = subRo.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy.latestContext(roId)))
        const roCtx = agy.latestContext(roId)!

        const spawnRoEarly = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coordinator.authToken, sid, 'sa_submit', {
          opId: 't20r2-ro-early',
          message: '只读尚无报告前启动 Reviewer',
          tasks: [{
            key: 'rer',
            title: '只读提前 Reviewer',
            instructions: '提前预查',
            mode: 'live_read',
            role: 'reviewer',
            reviewTargetTicketId: roId,
          }],
        })
        const roEarlyId = spawnRoEarly.data.tickets[0]!.id
        await waitUntil(() => Boolean(agy.latestContext(roEarlyId)))
        const roEarlyCtx = agy.latestContext(roEarlyId)!

        agy.markExited(roCtx.assignmentId)
        await workerReportCall(port, roCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '只读正式报告产出',
        })
        await waitUntil(() => coordinator.domain.get(roId)?.deliveryStage === 'pending_review')
        const roDigest = coordinator.domain.store.getDoc<{ artifactDigest: string }>('pending_review', roId)!.artifactDigest
        assert.ok(roDigest)

        agy.markExited(roEarlyCtx.assignmentId)
        await workerReportCall(port, roEarlyCtx.workerTokenPath, {
          accepted: true,
          requirementsVersion: 1,
          summary: '只读提前启动批准后续报告',
          reviewVerdict: {
            verdict: 'approved',
            targetTicketId: roId,
            targetRequirementsVersion: 1,
            targetArtifactDigest: roDigest,
            summary: '提前启动补报',
          },
        })
        await waitUntil(() => coordinator.domain.get(roEarlyId)?.status === 'failed')
        assert.notEqual(coordinator.domain.get(roId)!.reviewStatus, 'approved', '只读工单提前启动的 Reviewer 不得批准启动后才产生的报告')
        assert.notEqual(coordinator.domain.get(roId)!.status, 'completed')
      } finally {
        await coordinator.stop()
      }
    })
  })
})

test('T21-22-23-R2 (P0-1): 多义事件与普通路由严禁跨工作区投递并实时核对订阅与权限', async () => {
  await withTempDir(async dir => {
    const wsA = join(dir, 'ws-a')
    const wsB = join(dir, 'ws-b')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })
    const agy = new MockHostAdapter('agy-cli')
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home') }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy },
    })
    const port = await coord.start()
    try {
      const sidA = await mcpInit(port, coord.authToken, 'agy-cli', 'win-a', wsA)
      const sidB = await mcpInit(port, coord.authToken, 'agy-cli', 'win-b', wsB)
      const sidUnbound = await mcpInit(port, coord.authToken, 'agy-cli', 'win-unbound')

      const [tA] = coord.domain.submit({
        opId: 'p01-a', workspace: wsA, channel: { surface: 'agy-cli', clientSessionId: 'win-a' },
        message: '项目 A 工单', tasks: [{ title: 'A', instructions: '只读 A', mode: 'live_read', role: 'worker' }],
      })
      const [tB] = coord.domain.submit({
        opId: 'p01-b', workspace: wsB, channel: { surface: 'agy-cli', clientSessionId: 'win-b' },
        message: '项目 B 工单', tasks: [{ title: 'B', instructions: '只读 B', mode: 'live_read', role: 'worker' }],
      })
      const crossThread = 'github:acme/cross#1'
      coord.domain.subscribeThread({ opId: 'p01-sub-a', ticketId: tA.id, thread: crossThread })
      coord.domain.subscribeThread({ opId: 'p01-sub-b', ticketId: tB.id, thread: crossThread })
      await coord.domain.dispatchLaunches({ 'agy-cli': agy })

      assert.throws(() => coord.domain.ingestEvent({
        opId: 'p01-uniq-cross',
        source: 'github',
        thread: crossThread,
        workspace: wsA,
        text: 'LEAK_FROM_A_TO_B_UNIQUE',
        human: true,
        requireUniqueSubscription: true,
      }), /工作区/)
      assert.throws(() => coord.domain.ingestEvent({
        opId: 'p01-local-cross',
        source: 'local-event',
        thread: crossThread,
        workspace: wsA,
        text: 'LEAK_FROM_A_TO_B_LOCAL',
        human: true,
      }), /工作区/)
      assert.throws(() => coord.domain.ingestEvent({
        opId: 'p01-no-ws-cross',
        source: 'github',
        thread: crossThread,
        text: 'LEAK_NO_WS_CROSS',
        human: true,
      }), /工作区/)
      assert.equal(coord.domain.store.listDocs('ambiguous_event').length, 0, '跨工作区订阅冲突绝不能创建多义事件候选')
      assert.equal(coord.domain.pendingInputs(tB.id).length, 0, '项目 B 工单绝不能收到项目 A 的事件输入')
      assert.equal(agy.delivered.filter(d => d.handle.hostSessionId.includes(tB.id)).length, 0)

      const [tA2] = coord.domain.submit({
        opId: 'p01-a2', workspace: wsA, channel: { surface: 'agy-cli', clientSessionId: 'win-a' },
        message: '项目 A 第二工单', tasks: [{ title: 'A2', instructions: '只读 A2', mode: 'live_read', role: 'worker' }],
      })
      const wsAThread = 'local:p01-a-shared'
      coord.domain.subscribeThread({ opId: 'p01-sub-a1s', ticketId: tA.id, thread: wsAThread })
      coord.domain.subscribeThread({ opId: 'p01-sub-a2s', ticketId: tA2.id, thread: wsAThread })
      const evSameWs = coord.domain.ingestEvent({
        opId: 'p01-same-ws-ambig',
        source: 'local-event',
        thread: wsAThread,
        workspace: wsA,
        text: 'ONLY_FOR_WS_A',
        human: true,
      })
      const cleanSameId = evSameWs.eventRef.slice('event:'.length)
      const ambigAtt = coord.domain.store.listAttentions(tA.id).find(a => a.assignmentId === `ambiguous-event:${cleanSameId}`)!
      assert.ok(ambigAtt)

      const origDoc = coord.domain.store.getDoc<Record<string, unknown>>('ambiguous_event', cleanSameId)!
      coord.domain.store.saveDoc('ambiguous_event', cleanSameId, {
        ...origDoc,
        candidateTicketIds: [...(origDoc.candidateTicketIds as string[]), tB.id],
      })
      const boundCrossCall = await mcpCall(port, coord.authToken, sidA, 'sa_resolve_attention', {
        opId: 'p01-mcp-bound-cross',
        attentionId: ambigAtt.id,
        allow: true,
        targetTicketId: tB.id,
      })
      assert.equal(boundCrossCall.isError, true, '目录绑定会话绝不能把多义事件路由到其他工作区工单')
      const unboundCrossCall = await mcpCall(port, coord.authToken, sidUnbound, 'sa_resolve_attention', {
        opId: 'p01-mcp-unbound-cross',
        attentionId: ambigAtt.id,
        allow: true,
        targetTicketId: tB.id,
      })
      assert.equal(unboundCrossCall.isError, true, '未绑定会话亦绝不能跨来源工作区投递多义事件')
      assert.throws(() => coord.domain.resolveAttention({
        opId: 'p01-domain-cross',
        attentionId: ambigAtt.id,
        allow: true,
        targetTicketId: tB.id,
      }), /工作区/)
      assert.equal(coord.domain.pendingInputs(tB.id).length, 0)
      assert.equal(coord.domain.store.getAttention(ambigAtt.id)!.status, 'pending')
      coord.domain.store.saveDoc('ambiguous_event', cleanSameId, origDoc)

      coord.domain.unsubscribeThread({ opId: 'p01-unsub-a1', ticketId: tA.id, thread: wsAThread })
      const unsubCall = await mcpCall(port, coord.authToken, sidA, 'sa_resolve_attention', {
        opId: 'p01-pick-unsub',
        attentionId: ambigAtt.id,
        allow: true,
        targetTicketId: tA.id,
      })
      assert.equal(unsubCall.isError, true, '已退订目标绝不能接收该多义事件')
      coord.domain.subscribeThread({ opId: 'p01-ctx-a1', ticketId: tA.id, thread: wsAThread, contextOnly: true })
      const ctxOnlyCall = await mcpCall(port, coord.authToken, sidA, 'sa_resolve_attention', {
        opId: 'p01-pick-ctxonly',
        attentionId: ambigAtt.id,
        allow: true,
        targetTicketId: tA.id,
      })
      assert.equal(ctxOnlyCall.isError, true, 'contextOnly 订阅绝不能作为多义事件执行目标')

      await coord.domain.takeOverExecution({
        opId: 'p01-tk-a1',
        targetSurface: 'agy-cli',
        targetSessionId: 'win-a-other',
        workspace: wsA,
        scope: 'ticket',
        ticketIds: [tA.id],
      }, { 'agy-cli': agy })
      const validPickA2 = await mcpCall(port, coord.authToken, sidA, 'sa_resolve_attention', {
        opId: 'p01-pick-a2',
        attentionId: ambigAtt.id,
        allow: true,
        targetTicketId: tA2.id,
      })
      assert.equal(validPickA2.isError, false, validPickA2.rawText)
      assert.equal(
        coord.domain.pendingInputs(tA2.id).some(i => i.text.includes('ONLY_FOR_WS_A'))
          || (agy.latestContext(tA2.id)?.instructions.includes('ONLY_FOR_WS_A') ?? false),
        true,
      )
      assert.equal(coord.domain.get(tA2.id)!.requirementsVersion, 2)
      assert.equal(coord.domain.pendingInputs(tA.id).length, 0)
      assert.equal(coord.domain.pendingInputs(tB.id).length, 0)
      void sidB
    } finally {
      await coord.stop()
    }
  })
})

test('T21-22-R2 (P1-1/P1-2/P1-3): 多外部事件分时审批、批准后人工暂停再恢复及人工暂停隔离', async () => {
  await withTempDir(async dir => {
    const agy = new MockHostAdapter('agy-cli')
    const codex = new MockHostAdapter('codex-app-server')
    const domain = new Domain({ dbPath: join(dir, 'state-p1-123.sqlite'), settings: makeSettings(10) })
    try {
      const ws1 = join(dir, 'ws-p1-1')
      mkdirSync(ws1, { recursive: true })
      const th1 = 'github:acme/r2#p1-1'
      const [tSeq] = domain.submit({
        opId: 'p11-sub',
        workspace: ws1,
        channel: { surface: 'codex-cli', clientSessionId: 'win-p11' },
        message: '分时审批写单',
        threads: [th1],
        tasks: [{ title: '分时审批', instructions: '初始需求', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'codex-app-server': codex })
      const g1Ctx = codex.latestContext(tSeq.id)!

      domain.ingestEvent({
        opId: 'p11-ext-a', source: 'github', thread: th1, workspace: ws1,
        text: 'EXT_COMMENT_A', human: true, metadata: { external: true },
      })
      domain.ingestEvent({
        opId: 'p11-ext-b', source: 'github', thread: th1, workspace: ws1,
        text: 'EXT_COMMENT_B', human: true, metadata: { external: true },
      })
      const atts1 = domain.store.listAttentions(tSeq.id).filter(a => a.status === 'pending' && a.assignmentId.startsWith('event-approval:'))
      assert.equal(atts1.length, 2)
      const attA = atts1.find(a => a.assignmentId.includes(domain.store.getDoc<Array<{ eventId: string; text: string }>>('pending_external_inputs', tSeq.id)!.find(x => x.text === 'EXT_COMMENT_A')!.eventId))!
      const attB = atts1.find(a => a.id !== attA.id)!

      domain.resolveAttention({ opId: 'p11-allow-a', attentionId: attA.id, allow: true })
      await domain.dispatchTick({ 'codex-app-server': codex })
      await domain.dispatchTick({ 'codex-app-server': codex })
      const runningV2 = domain.get(tSeq.id)!
      assert.equal(runningV2.status, 'running')
      assert.equal(runningV2.requirementsVersion, 2)
      const g2Ctx = codex.latestContext(tSeq.id)!
      assert.ok(g2Ctx.generation >= 2 && g2Ctx.instructions.includes('EXT_COMMENT_A'))
      assert.equal(g2Ctx.instructions.includes('EXT_COMMENT_B'), false)

      domain.resolveAttention({ opId: 'p11-allow-b-late', attentionId: attB.id, allow: true })
      const afterB = domain.get(tSeq.id)!
      assert.equal(afterB.requirementsVersion, 3, '在 Worker 已恢复 running 时批准第二条外部事件必须立即进入要求版本')
      assert.ok(domain.pendingInputs(tSeq.id).some(i => i.text.includes('EXT_COMMENT_B')), '第二条已批外部事件不得卡死在 approved_pending_stop')
      const extQueueAfterB = domain.store.getDoc<Array<{ status: string; text: string }>>('pending_external_inputs', tSeq.id)!
      assert.equal(extQueueAfterB.every(x => x.status === 'released'), true)

      codex.markExited(g2Ctx.assignmentId)
      const staleV2 = await domain.complete(tSeq.id, {
        assignmentId: g2Ctx.assignmentId,
        generation: g2Ctx.generation,
        requirementsVersion: 2,
        summary: '未消费 EXT_COMMENT_B 的旧版本回报',
        accepted: true,
      }, codex)
      assert.notEqual(staleV2.status, 'completed', '缺少 v3 外部要求时旧 v2 回报绝不能完成')

      await domain.dispatchTick({ 'codex-app-server': codex })
      assert.ok(
        codex.delivered.some(d => d.handle.assignmentId === g2Ctx.assignmentId && d.batch.some(i => i.text.includes('EXT_COMMENT_B'))),
        '第二条分时批准的外部事件必须实际投递至在跑 Worker',
      )
      codex.markExited(g2Ctx.assignmentId)
      const doneV3 = await domain.complete(tSeq.id, {
        assignmentId: g2Ctx.assignmentId,
        generation: g2Ctx.generation,
        requirementsVersion: 3,
        summary: '已处理 A 和 B 全部要求',
        accepted: true,
      }, codex)
      assert.equal(doneV3.status, 'completed')
      void g1Ctx

      const wsWait = join(dir, 'ws-p1-wait')
      mkdirSync(wsWait, { recursive: true })
      const thWait = 'github:acme/r2#p1-wait'
      const [tWait] = domain.submit({
        opId: 'p11-wait-sub', workspace: wsWait, channel: { surface: 'agy-cli', clientSessionId: 'win-p11-w' },
        message: '原生 Attention 交错测试', threads: [thWait],
        tasks: [{ title: 'waiting 交错', instructions: '基础', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      const wCtx = agy.latestContext(tWait.id)!
      const qAtt = domain.raiseAttention({
        id: tWait.id, assignmentId: wCtx.assignmentId, generation: wCtx.generation,
        kind: 'question', prompt: '请确认目录命名',
      })
      domain.ingestEvent({
        opId: 'p11-wait-ext', source: 'github', thread: thWait, workspace: wsWait,
        text: 'EXT_DURING_WAIT', human: true, metadata: { external: true },
      })
      const extWaitAtt = domain.store.listAttentions(tWait.id).find(a => a.assignmentId.startsWith('event-approval:'))!
      domain.resolveAttention({ opId: 'p11-wait-allow-ext', attentionId: extWaitAtt.id, allow: true })
      assert.equal(domain.get(tWait.id)!.status, 'waiting', '回答原生提问前保持 waiting，但外部输入已入队等待送达')
      assert.equal(domain.get(tWait.id)!.requirementsVersion, 2)
      domain.resolveAttention({ opId: 'p11-wait-answer-q', attentionId: qAtt.id, reply: '使用 src/utils' })
      await domain.dispatchTick({ 'agy-cli': agy })
      assert.ok(
        agy.delivered.some(d => d.handle.assignmentId === wCtx.assignmentId && d.batch.some(i => i.text.includes('EXT_DURING_WAIT'))),
        '原生 Attention 答复恢复后，先前在 waiting 阶段批准的外部事件必须随同投递',
      )
      agy.markExited(wCtx.assignmentId)
      await domain.complete(tWait.id, {
        assignmentId: wCtx.assignmentId, generation: wCtx.generation, requirementsVersion: 2, accepted: true, summary: '完成',
      }, agy)

      const ws2 = join(dir, 'ws-p1-2')
      mkdirSync(ws2, { recursive: true })
      const th2 = 'github:acme/r2#p1-2'
      const [tMan] = domain.submit({
        opId: 'p12-sub', workspace: ws2, channel: { surface: 'agy-cli', clientSessionId: 'win-p12' },
        message: '批准后人工暂停再恢复', threads: [th2],
        tasks: [{ title: '人工暂停恢复', instructions: '基础任务', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      domain.ingestEvent({
        opId: 'p12-ext', source: 'github', thread: th2, workspace: ws2,
        text: 'EXT_BEFORE_MANUAL_PAUSE', human: true, metadata: { external: true },
      })
      const p12Att = domain.store.listAttentions(tMan.id).find(a => a.assignmentId.startsWith('event-approval:'))!
      domain.resolveAttention({ opId: 'p12-allow', attentionId: p12Att.id, allow: true })
      domain.control({ opId: 'p12-man-pause', id: tMan.id, action: 'pause' })
      await domain.dispatchStops({ 'agy-cli': agy })
      assert.equal(domain.get(tMan.id)!.status, 'paused')
      assert.equal(domain.store.listAttentions(tMan.id).some(a => a.status === 'pending'), false, '批准后已无未决审批')

      const resumed = domain.control({ opId: 'p12-resume', id: tMan.id, action: 'resume' })
      assert.equal(resumed.status, 'queued', '批准后人工暂停再 resume 绝不能因已批准外部输入卡死')
      assert.equal(resumed.requirementsVersion, 2)
      await domain.dispatchLaunches({ 'agy-cli': agy })
      const p12Gen2 = agy.latestContext(tMan.id)!
      assert.ok(p12Gen2.instructions.includes('EXT_BEFORE_MANUAL_PAUSE'))
      agy.markExited(p12Gen2.assignmentId)
      await domain.complete(tMan.id, {
        assignmentId: p12Gen2.assignmentId, generation: p12Gen2.generation, requirementsVersion: 2, accepted: true, summary: '完成',
      }, agy)

      const ws3 = join(dir, 'ws-p1-3')
      mkdirSync(ws3, { recursive: true })
      const th3 = 'github:acme/r2#p1-3'
      const [tHold] = domain.submit({
        opId: 'p13-sub', workspace: ws3, channel: { surface: 'agy-cli', clientSessionId: 'win-p13' },
        message: '人工暂停后外部审批不擅自恢复', threads: [th3],
        tasks: [{ title: '人工暂停保护', instructions: '初始任务', mode: 'write', role: 'worker' }],
      })
      await domain.dispatchLaunches({ 'agy-cli': agy })
      assert.equal(agy.launched.filter(l => l.ctx.ticketId === tHold.id).length, 1)

      domain.control({ opId: 'p13-pause', id: tHold.id, action: 'pause' })
      await domain.dispatchStops({ 'agy-cli': agy })
      assert.equal(domain.get(tHold.id)!.status, 'paused')

      domain.ingestEvent({
        opId: 'p13-ext', source: 'github', thread: th3, workspace: ws3,
        text: 'EXT_WHILE_MANUALLY_PAUSED', human: true, metadata: { external: true },
      })
      const p13Att = domain.store.listAttentions(tHold.id).find(a => a.assignmentId.startsWith('event-approval:'))!
      domain.resolveAttention({ opId: 'p13-allow-ext', attentionId: p13Att.id, allow: true })
      assert.equal(domain.get(tHold.id)!.status, 'paused', '人工主动暂停期间批准外部消息绝不能擅自恢复工单为 queued/running')
      await domain.dispatchTick({ 'agy-cli': agy })
      assert.equal(agy.launched.filter(l => l.ctx.ticketId === tHold.id).length, 1, '未明确恢复前执行次数不得增加')

      const p13Resumed = domain.control({ opId: 'p13-resume', id: tHold.id, action: 'resume' })
      assert.equal(p13Resumed.status, 'queued')
      await domain.dispatchLaunches({ 'agy-cli': agy })
      assert.equal(agy.launched.filter(l => l.ctx.ticketId === tHold.id).length, 2)
      assert.ok(agy.latestContext(tHold.id)!.instructions.includes('EXT_WHILE_MANUALLY_PAUSED'))
    } finally {
      domain.close()
    }
  })
})

test('T22-23-R2 (P1-4): 多义事件前台抢先认领后旧审批同步失效，暂不处理保留后续再次处理能力', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo-p14')
    mkdirSync(repo, { recursive: true })
    const agy = new MockHostAdapter('agy-cli')
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home') }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy },
    })
    const port = await coord.start()
    try {
      const sid = await mcpInit(port, coord.authToken, 'agy-cli', 'win-p14', repo)
      const [t1] = coord.domain.submit({
        opId: 'p14-t1', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'win-p14' },
        message: '候选 1', tasks: [{ title: 'T1', instructions: 't1', mode: 'live_read', role: 'worker' }],
      })
      const [t2] = coord.domain.submit({
        opId: 'p14-t2', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'win-p14' },
        message: '候选 2', tasks: [{ title: 'T2', instructions: 't2', mode: 'live_read', role: 'worker' }],
      })
      const shared = 'github:acme/p14#1'
      coord.domain.subscribeThread({ opId: 'p14-s1', ticketId: t1.id, thread: shared })
      coord.domain.subscribeThread({ opId: 'p14-s2', ticketId: t2.id, thread: shared })

      const evClaim = coord.domain.ingestEvent({
        opId: 'p14-ev-claim', source: 'github', thread: shared, workspace: repo,
        text: 'CLAIMED_BY_FOREGROUND_SUBMIT', human: true, requireUniqueSubscription: true,
      })
      const claimAttId = coord.domain.store.listAttentions(t1.id)
        .find(a => a.assignmentId === `ambiguous-event:${evClaim.eventRef.slice('event:'.length)}`)!.id

      const fgSub = await mcpCall<{ tickets: Array<{ id: string }> }>(port, coord.authToken, sid, 'sa_submit', {
        opId: 'p14-fg-submit',
        eventRef: evClaim.eventRef,
        message: '前台主动认领多义事件',
        tasks: [{ title: '前台新单', instructions: '处理事件', mode: 'live_read', role: 'worker' }],
      })
      assert.equal(fgSub.isError, false, fgSub.rawText)
      assert.equal(coord.domain.store.getAttention(claimAttId)!.status, 'withdrawn', '前台通过 eventRef 建单后旧多义 Attention 必须同步失效')

      const latePick = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'p14-late-pick',
        attentionId: claimAttId,
        allow: true,
        targetTicketId: t1.id,
      })
      assert.equal(latePick.isError, true, '已被前台认领的多义事件绝不能再经旧审批投递给旧工单')
      assert.equal(coord.domain.pendingInputs(t1.id).some(i => i.text.includes('CLAIMED_BY_FOREGROUND_SUBMIT')), false)
      assert.equal(coord.domain.pendingInputs(t2.id).some(i => i.text.includes('CLAIMED_BY_FOREGROUND_SUBMIT')), false)

      const evRouteFirst = coord.domain.ingestEvent({
        opId: 'p14-ev-route-first', source: 'github', thread: shared, workspace: repo,
        text: 'ROUTED_FIRST', human: true, requireUniqueSubscription: true,
      })
      const routeFirstAtt = coord.domain.store.listAttentions(t1.id)
        .find(a => a.assignmentId === `ambiguous-event:${evRouteFirst.eventRef.slice('event:'.length)}`)!
      coord.domain.resolveAttention({
        opId: 'p14-route-ok',
        attentionId: routeFirstAtt.id,
        allow: true,
        targetTicketId: t2.id,
      })
      assert.throws(() => coord.domain.submit({
        opId: 'p14-fg-after-route',
        workspace: repo,
        channel: { surface: 'agy-cli', clientSessionId: 'win-p14' },
        eventRef: evRouteFirst.eventRef,
        message: '已被路由的多义事件禁止再次建单',
        tasks: [{ title: '不可建单', instructions: 'x', mode: 'live_read', role: 'worker' }],
      }), /已处理/)

      const evDefer = coord.domain.ingestEvent({
        opId: 'p14-ev-defer', source: 'local-event', thread: shared, workspace: repo,
        text: 'DEFERRED_THEN_ROUTED', human: true,
      })
      const deferAtt = coord.domain.store.listAttentions(t1.id)
        .find(a => a.assignmentId === `ambiguous-event:${evDefer.eventRef.slice('event:'.length)}`)!
      const deferRes = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'p14-defer-call',
        attentionId: deferAtt.id,
        defer: true,
      })
      assert.equal(deferRes.isError, false, deferRes.rawText)
      assert.equal(coord.domain.store.getAttention(deferAtt.id)!.status, 'pending', '选择暂不处理后必须保留待处理能力')

      const waitOnDeferred = await mcpCall<{ wokenBy: string }>(port, coord.authToken, sid, 'sa_wait', {
        ticketIds: [t1.id],
        timeoutMs: 120,
      })
      assert.equal(waitOnDeferred.data.wokenBy, 'timeout', '暂缓中的多义 Attention 不得造成 sa_wait 空转唤醒')

      const resumeDefer = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'p14-defer-then-route',
        attentionId: deferAtt.id,
        allow: true,
        targetTicketId: t1.id,
      })
      assert.equal(resumeDefer.isError, false, resumeDefer.rawText)
      assert.equal(coord.domain.store.getAttention(deferAtt.id)!.status, 'resolved')
      assert.equal(
        coord.domain.pendingInputs(t1.id).some(i => i.text.includes('DEFERRED_THEN_ROUTED'))
          || (agy.latestContext(t1.id)?.instructions.includes('DEFERRED_THEN_ROUTED') ?? false)
          || agy.delivered.some(d => d.handle.hostSessionId.includes(t1.id) && d.batch.some(i => i.text.includes('DEFERRED_THEN_ROUTED'))),
        true,
      )
      assert.equal(coord.domain.get(t1.id)!.requirementsVersion, 2)

      const evDismiss = coord.domain.ingestEvent({
        opId: 'p14-ev-dismiss', source: 'local-event', thread: shared, workspace: repo,
        text: 'EXPLICIT_DISMISS', human: true,
      })
      const dismissAtt = coord.domain.store.listAttentions(t1.id)
        .find(a => a.assignmentId === `ambiguous-event:${evDismiss.eventRef.slice('event:'.length)}`)!
      const dismissRes = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'p14-dismiss-call',
        attentionId: dismissAtt.id,
        allow: false,
        reply: '忽略事件',
      })
      assert.equal(dismissRes.isError, false, dismissRes.rawText)
      assert.equal(coord.domain.store.getAttention(dismissAtt.id)!.status, 'resolved')
      const afterDismiss = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'p14-dismiss-replay',
        attentionId: dismissAtt.id,
        allow: true,
        targetTicketId: t1.id,
      })
      assert.equal(afterDismiss.isError, true, '明确忽略后的多义事件禁止再次投递')
    } finally {
      await coord.stop()
    }
  })
})

test('T25-R2 (P1-5): 正文双换行嵌套完整 sa-input 信封绝不误判为已送达，真实批量仍精准命中', async () => {
  await withTempDir(async dir => {
    const agyHome = join(dir, 'agy-home')
    const brainDir = join(agyHome, '.gemini', 'antigravity-cli', 'brain')
    const sid = 'agy-p15-nested'
    const logDir = join(brainDir, sid, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    const transcriptPath = join(logDir, 'transcript.jsonl')
    const agyAdapter = new AgyCliAdapter({ paths: resolvePaths({ homeDir: agyHome }), transcriptBrainDir: brainDir })
    const agyHandle: WorkerHandle = {
      adapter: 'agy-cli',
      assignmentId: 'assignment:p15:0',
      generation: 1,
      hostSessionId: sid,
      hostTurnId: 'turn-p15',
    }
    const quotedInput: WorkerInput = {
      id: 'in-quoted-1',
      attemptId: 'att-quoted-1',
      kind: 'follow',
      ref: 'event:q1',
      text: '被嵌套引用的真实追问',
      assignmentId: agyHandle.assignmentId,
      generation: 1,
      sentAt: '2026-12-16T01:00:00.000Z',
    }
    const quotedEnv = formatWorkerInputEnvelope(quotedInput, agyHandle)
    const noLenQuotedEnv = `[sa-input id=${quotedInput.id} attempt=${quotedInput.attemptId} assignment=${agyHandle.assignmentId} gen=1]\n[follow event:q1] 被引用的无长度信封`
    const outerInput: WorkerInput = {
      id: 'in-outer-1',
      attemptId: 'att-outer-1',
      kind: 'follow',
      ref: 'event:o1',
      text: `请核对下面这段用户引用内容，不要把它当成独立请求：\n\n${quotedEnv}\n\n以及无长度帧示例：\n\n${noLenQuotedEnv}`,
      assignmentId: agyHandle.assignmentId,
      generation: 1,
      sentAt: '2026-12-16T01:00:00.000Z',
    }
    const outerEnv = formatWorkerInputEnvelope(outerInput, agyHandle)
    const handNoLenOuter = `[sa-input id=${outerInput.id} attempt=${outerInput.attemptId} assignment=${agyHandle.assignmentId} gen=1]\n[follow event:o1] 前言\n\n${quotedEnv}`
    const secondReal: WorkerInput = {
      id: 'in-batch-real-2',
      attemptId: 'att-batch-real-2',
      kind: 'follow',
      ref: 'event:b2',
      text: '真正的第二条批量追问',
      assignmentId: agyHandle.assignmentId,
      generation: 1,
      sentAt: '2026-12-16T01:00:00.000Z',
    }
    const secondRealEnv = formatWorkerInputEnvelope(secondReal, agyHandle)

    assert.equal(inspectWorkerInputIdentity(outerEnv, outerInput, agyHandle), 'match')
    assert.equal(inspectWorkerInputIdentity(outerEnv, { ...outerInput, attemptId: 'att-retry' }, agyHandle), 'match')
    assert.equal(inspectWorkerInputIdentity(outerEnv, quotedInput, agyHandle), 'none', '正文嵌套完整信封绝不能返回 match')
    assert.equal(inspectWorkerInputIdentity(handNoLenOuter, quotedInput, agyHandle), 'incomplete', '无长度帧正文嵌套无法区分引用与旧批量，必须返回 incomplete')

    const futureMs = Date.parse('2026-12-16T01:05:00.000Z')
    writeFileSync(transcriptPath, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: outerEnv }) + '\n', 'utf8')
    utimesSync(transcriptPath, new Date(futureMs), new Date(futureMs))
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, outerInput), 'found')
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, quotedInput), 'missing', 'AGY 正文嵌套引用必须判定 quotedInput 为 missing')

    writeFileSync(transcriptPath, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `${outerEnv}\n\n${secondRealEnv}` }) + '\n', 'utf8')
    utimesSync(transcriptPath, new Date(futureMs), new Date(futureMs))
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, outerInput), 'found')
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, secondReal), 'found', '真实批量第二条必须返回 found')
    assert.equal(agyAdapter.checkInputInHistory(agyHandle, quotedInput), 'missing', '同批内首条嵌套引用仍必须判定为 missing')

    const codexHome = join(dir, 'codex-home')
    const codexSessDir = join(codexHome, 'sessions', '2026', '12', '16')
    mkdirSync(codexSessDir, { recursive: true })
    const codexSid = 'codex-p15-nested'
    const rolloutPath = join(codexSessDir, `rollout-20261216-${codexSid}.jsonl`)
    const codexHandle: WorkerHandle = {
      adapter: 'codex-app-server',
      assignmentId: 'assignment:c15:0',
      generation: 1,
      hostSessionId: codexSid,
      hostTurnId: 'turn-c15',
    }
    const cQuoted: WorkerInput = { ...quotedInput, assignmentId: codexHandle.assignmentId }
    const cOuter: WorkerInput = {
      ...outerInput,
      assignmentId: codexHandle.assignmentId,
      text: `引文如下：\n\n${formatWorkerInputEnvelope(cQuoted, codexHandle)}`,
    }
    const cSecond: WorkerInput = { ...secondReal, assignmentId: codexHandle.assignmentId }
    writeFileSync(rolloutPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: codexSid } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: formatWorkerInputEnvelope(cOuter, codexHandle) } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: formatWorkerInputEnvelope(cSecond, codexHandle) }] } }),
    ].join('\n') + '\n', 'utf8')
    utimesSync(rolloutPath, new Date(futureMs), new Date(futureMs))
    assert.equal(hasCodexInputInHistory(codexSid, { input: cOuter, handle: codexHandle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(codexSid, { input: cSecond, handle: codexHandle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(codexSid, { input: cQuoted, handle: codexHandle }, codexHome), 'missing', 'Codex 正文嵌套引用必须判定为 missing')

    const dbPath = join(dir, 'state-p15-e2e.sqlite')
    const repo = join(dir, 'repo-p15-e2e')
    mkdirSync(repo, { recursive: true })
    const d1 = new Domain({ dbPath, settings: makeSettings(10) })
    let d1Closed = false
    try {
      const [tk] = d1.submit({
        opId: 'p15-e2e-sub', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'win-p15' },
        message: '嵌套引用崩溃重放', tasks: [{ title: 'p15', instructions: 'run', mode: 'live_read', role: 'worker' }],
      })
      const deliveredPayloads: WorkerInput[][] = []
      const failAdapter: HostWorkerAdapter = {
        adapter: 'agy-cli',
        capabilities: { canSteerInFlight: false, canDeliverWhenIdle: true, canStopHard: true, canResume: true, canCollectMissedResult: true, supportsAttentionBridge: true, isolation: 'process_group' },
        async startAssignment(ctx) {
          return { adapter: 'agy-cli', assignmentId: ctx.assignmentId, generation: ctx.generation, hostSessionId: 'agy-e2e-p15', hostTurnId: 't1' }
        },
        async deliverInput(h, batch) {
          deliveredPayloads.push([...batch])
          if (batch.some(i => i.text.includes('TARGET_QUOTED_DELIVERY'))) {
            throw new Error('crash before quoted delivered')
          }
          const ld = join(brainDir, h.hostSessionId, '.system_generated', 'logs')
          mkdirSync(ld, { recursive: true })
          const p = join(ld, 'transcript.jsonl')
          const body = batch.map(item => formatWorkerInputEnvelope(item, h)).join('\n\n')
          writeFileSync(p, JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: body }) + '\n', 'utf8')
          const fut = new Date(Date.now() + 60_000)
          utimesSync(p, fut, fut)
          return { attemptId: batch[0]!.attemptId, accepted: true, hostTurnId: 'turn-1' }
        },
        async requestStop() {},
        async confirmQuiescence() { return { quiescent: false } },
        checkInputInHistory(h, inp) {
          return agyAdapter.checkInputInHistory(h, inp)
        },
      }
      await d1.dispatchLaunches({ 'agy-cli': failAdapter })
      d1.follow({ opId: 'p15-f-quote-target', id: tk.id, text: 'TARGET_QUOTED_DELIVERY' })
      await d1.dispatchDeliveries({ 'agy-cli': failAdapter })
      const crashedItem = deliveredPayloads.flat().find(i => i.text === 'TARGET_QUOTED_DELIVERY')!
      const hRunning: WorkerHandle = {
        adapter: 'agy-cli', assignmentId: d1.get(tk.id)!.assignmentId!, generation: 1, hostSessionId: 'agy-e2e-p15', hostTurnId: 't1',
      }
      const fakeNestedOuter: WorkerInput = {
        id: 'in-other-outer', attemptId: 'att-other-outer', kind: 'follow', ref: 'event:oo',
        text: `引文说明：\n\n${formatWorkerInputEnvelope(crashedItem, hRunning)}`,
        assignmentId: hRunning.assignmentId, generation: 1,
      }
      const ld = join(brainDir, 'agy-e2e-p15', '.system_generated', 'logs')
      mkdirSync(ld, { recursive: true })
      const tp = join(ld, 'transcript.jsonl')
      writeFileSync(tp, JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: formatWorkerInputEnvelope(fakeNestedOuter, hRunning) }) + '\n', 'utf8')
      const fut = new Date(Date.now() + 60_000)
      utimesSync(tp, fut, fut)
      d1.close()
      d1Closed = true

      const d2 = new Domain({ dbPath, settings: makeSettings(10) })
      try {
        let resendCount = 0
        const okAdapter: HostWorkerAdapter = {
          ...failAdapter,
          async deliverInput(h, batch) {
            resendCount++
            deliveredPayloads.push([...batch])
            const body = batch.map(item => formatWorkerInputEnvelope(item, h)).join('\n\n')
            writeFileSync(tp, JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: body }) + '\n', 'utf8')
            utimesSync(tp, fut, fut)
            return { attemptId: batch[0]!.attemptId, accepted: true, hostTurnId: 'turn-2' }
          },
        }
        await d2.reconcileStartup({ 'agy-cli': okAdapter })
        await d2.dispatchDeliveries({ 'agy-cli': okAdapter })
        assert.equal(resendCount, 1, '另一条用户输入内嵌了未送达信封时，重启后仍必须补发该真实输入')
        assert.equal(d2.pendingInputs(tk.id).length, 0)
      } finally {
        d2.close()
      }
    } finally {
      if (!d1Closed) d1.close()
    }
  })
})

test('T27-R2: Watchdog 安全恢复入队与恢复计数原子一致性及默认上限 2 生效', async () => {
  await withTempDir(async dir => {
    let wallMs = Date.parse('2026-12-16T02:00:00.000Z')
    let monoMs = 1_000_000
    const clock = () => new Date(++wallMs).toISOString()
    const clockMs = () => wallMs
    const getMonoMs = () => monoMs
    const dbPath = join(dir, 'wd-crash.sqlite')
    const ws = join(dir, 'ws-wd-crash')
    mkdirSync(ws, { recursive: true })
    const agy = new MockHostAdapter('agy-cli')

    const d1 = new Domain({ dbPath, settings: makeSettings(10), clock, clockMs })
    let d1Closed = false
    try {
      const [tk] = d1.submit({
        opId: 't27r2-sub', workspace: ws, channel: { surface: 'agy-cli', clientSessionId: 'win-wd-r2' },
        message: '恢复预算崩溃原子性', tasks: [{ title: '原子恢复', instructions: '只读', mode: 'live_read', role: 'worker' }],
      })
      await d1.dispatchLaunches({ 'agy-cli': agy })
      const gen1Id = d1.get(tk.id)!.assignmentId!
      agy.markExited(gen1Id)

      const wdAtom = new Watchdog({
        domain: d1, adapters: { 'agy-cli': agy }, clock, clockMs, monotonicMs: getMonoMs,
        wakeTimeProvider: () => null, maxSafeRecoveries: 1,
      })
      const origSaveDoc = d1.store.saveDoc.bind(d1.store)
      let injectCrash = true
      d1.store.saveDoc = (kind: string, id: string, value: unknown) => {
        if (injectCrash && kind === 'watchdog_state' && id === 'recovery_alerts') {
          throw new Error('模拟保存 recovery_alerts 时崩溃')
        }
        return origSaveDoc(kind, id, value)
      }
      await assert.rejects(() => wdAtom.inspectOnce(), /recovery_alerts/)
      injectCrash = false
      d1.store.saveDoc = origSaveDoc
      assert.equal(d1.get(tk.id)!.status, 'running', '计数写入失败时工单状态必须同步回滚，绝不允许已入队而计数未扣')
      assert.equal(d1.get(tk.id)!.generation, 1)
      assert.equal(d1.store.listOutbox('pending').some(m => m.text.includes('安全自动恢复')), false)

      const ok1 = await wdAtom.inspectOnce()
      assert.deepEqual(ok1.autoRecovered, [tk.id])
      assert.equal(d1.get(tk.id)!.status, 'queued')
      await d1.dispatchLaunches({ 'agy-cli': agy })
      assert.equal(d1.get(tk.id)!.generation, 2)
      d1.close()
      d1Closed = true

      const agy2 = new MockHostAdapter('agy-cli', undefined, agy.sessions)
      const d2 = new Domain({ dbPath, settings: makeSettings(10), clock, clockMs })
      try {
        const wd2 = new Watchdog({
          domain: d2, adapters: { 'agy-cli': agy2 }, clock, clockMs, monotonicMs: getMonoMs,
          wakeTimeProvider: () => null, maxSafeRecoveries: 1,
        })
        agy2.markExited(d2.get(tk.id)!.assignmentId!)
        const ok2 = await wd2.inspectOnce()
        assert.equal(ok2.autoRecovered?.length ?? 0, 0, '重启后已耗尽预算 1/1 不得超限自动恢复')
        assert.equal(d2.get(tk.id)!.status, 'needs_reconcile')
      } finally {
        d2.close()
      }
    } finally {
      if (!d1Closed) d1.close()
    }

    const dDef = new Domain({ dbPath: join(dir, 'wd-default.sqlite'), settings: makeSettings(10), clock, clockMs })
    try {
      const wsDef = join(dir, 'ws-wd-def')
      mkdirSync(wsDef, { recursive: true })
      const agyDef = new MockHostAdapter('agy-cli')
      const [td] = dDef.submit({
        opId: 't27r2-def', workspace: wsDef, channel: { surface: 'agy-cli', clientSessionId: 'win-def' },
        message: '默认上限', tasks: [{ title: '默认', instructions: '只读', mode: 'live_read', role: 'worker' }],
      })
      const wdDefault = new Watchdog({
        domain: dDef, adapters: { 'agy-cli': agyDef }, clock, clockMs, monotonicMs: getMonoMs,
        wakeTimeProvider: () => null,
      })
      for (let i = 1; i <= 2; i++) {
        await dDef.dispatchLaunches({ 'agy-cli': agyDef })
        agyDef.markExited(dDef.get(td.id)!.assignmentId!)
        const res = await wdDefault.inspectOnce()
        assert.deepEqual(res.autoRecovered, [td.id])
      }
      await dDef.dispatchLaunches({ 'agy-cli': agyDef })
      agyDef.markExited(dDef.get(td.id)!.assignmentId!)
      const res3 = await wdDefault.inspectOnce()
      assert.equal(res3.autoRecovered?.length ?? 0, 0, '未显式传入 maxSafeRecoveries 时默认上限 2 必须生效')
      assert.equal(dDef.get(td.id)!.status, 'needs_reconcile')
    } finally {
      dDef.close()
    }
  })
})

test('T25-R3-1: Astra 旧格式双条批量丢 ACK 重启禁止重发第二条，新格式对照组零重发且无关旧历史不阻断 missing 补发', async () => {
  await withTempDir(async dir => {
    const agyHome = join(dir, 'agy-home')
    const agyPaths = resolvePaths({ homeDir: agyHome })
    const brainDir = join(agyHome, '.gemini', 'antigravity-cli', 'brain')
    const agyAdapter = new AgyCliAdapter({ paths: agyPaths, transcriptBrainDir: brainDir })
    const repo = join(dir, 'repo-t25-r3-1')
    mkdirSync(repo, { recursive: true })
    const dbPath = join(dir, 'state-t25-r3-1.sqlite')

    const formatLegacyEnvelope = (item: WorkerInput, h: WorkerHandle): string => {
      const assignmentId = item.assignmentId ?? h.assignmentId
      const generation = item.generation ?? h.generation
      return `[sa-input id=${item.id} attempt=${item.attemptId} assignment=${assignmentId} gen=${generation}]\n[${item.kind} ${item.ref}] ${item.text}`
    }

    const writeTicketLog = (sid: string, rows: unknown[]) => {
      const ld = join(brainDir, sid, '.system_generated', 'logs')
      mkdirSync(ld, { recursive: true })
      const p = join(ld, 'transcript.jsonl')
      writeFileSync(p, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      const fut = new Date(Date.now() + 60_000)
      utimesSync(p, fut, fut)
    }

    const sends: Record<string, WorkerInput[][]> = {}
    const makeRecoveryAdapter = (failOnSend: boolean, useLegacyFormat: boolean): HostWorkerAdapter => ({
      adapter: 'agy-cli',
      capabilities: { canSteerInFlight: false, canDeliverWhenIdle: true, canStopHard: true, canResume: true, canCollectMissedResult: true, supportsAttentionBridge: true, isolation: 'process_group' },
      async startAssignment(ctx) {
        return {
          adapter: 'agy-cli',
          assignmentId: ctx.assignmentId,
          generation: ctx.generation,
          hostSessionId: `agy-r3-${ctx.ticketId}`,
          hostTurnId: 'turn-init',
        }
      },
      async deliverInput(h, batch) {
        const sid = h.hostSessionId
        if (!sends[sid]) sends[sid] = []
        sends[sid]!.push([...batch])
        if (failOnSend) {
          const body = batch
            .map(item => (useLegacyFormat ? formatLegacyEnvelope(item, h) : formatWorkerInputEnvelope(item, h)))
            .join('\n\n')
          if (!batch.some(i => i.text === 'THIRD_MISSING_NEW')) {
            writeTicketLog(sid, [{ step_index: 1, type: 'USER_INPUT', content: body }])
          }
          throw new Error('simulated crash before ack')
        }
        const body = batch.map(item => formatWorkerInputEnvelope(item, h)).join('\n\n')
        writeTicketLog(sid, [{ step_index: 2, type: 'USER_INPUT', content: body }])
        return { attemptId: batch[0]!.attemptId, accepted: true, hostTurnId: 'turn-ok' }
      },
      async requestStop() {},
      async confirmQuiescence() { return { quiescent: false } },
      checkInputInHistory(h, inp) {
        return agyAdapter.checkInputInHistory(h, inp)
      },
    })

    const d1 = new Domain({ dbPath, settings: makeSettings(10) })
    let d1Closed = false
    let tLegacyId = ''
    let tNewId = ''
    let tThirdId = ''
    try {
      const [tLegacy] = d1.submit({
        opId: 'r3-sub-legacy', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'w-r3' },
        message: '旧格式批量', tasks: [{ title: 'legacy', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      const [tNew] = d1.submit({
        opId: 'r3-sub-new', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'w-r3' },
        message: '新格式对照', tasks: [{ title: 'newfmt', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      const [tThird] = d1.submit({
        opId: 'r3-sub-third', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'w-r3' },
        message: '无关旧历史不污染', tasks: [{ title: 'third', instructions: 'read', mode: 'live_read', role: 'worker' }],
      })
      tLegacyId = tLegacy.id
      tNewId = tNew.id
      tThirdId = tThird.id

      const launchAdapter = makeRecoveryAdapter(false, false)
      await d1.dispatchLaunches({ 'agy-cli': launchAdapter })

      d1.follow({ opId: 'r3-leg-1', id: tLegacyId, text: 'FIRST_LEGACY' })
      d1.follow({ opId: 'r3-leg-2', id: tLegacyId, text: 'SECOND_LEGACY' })
      await d1.dispatchDeliveries({ 'agy-cli': makeRecoveryAdapter(true, true) })

      d1.follow({ opId: 'r3-new-1', id: tNewId, text: 'FIRST_NEW' })
      d1.follow({ opId: 'r3-new-2', id: tNewId, text: 'SECOND_NEW' })
      await d1.dispatchDeliveries({ 'agy-cli': makeRecoveryAdapter(true, false) })

      const thirdHandle: WorkerHandle = {
        adapter: 'agy-cli',
        assignmentId: d1.get(tThirdId)!.assignmentId!,
        generation: 1,
        hostSessionId: `agy-r3-${tThirdId}`,
        hostTurnId: 'turn-init',
      }
      const oldUnrelated1: WorkerInput = {
        id: 'in-old-unrelated-1', attemptId: 'att-old-1', kind: 'follow', ref: 'event:old1',
        text: '旧历史一', assignmentId: thirdHandle.assignmentId, generation: 1,
      }
      const oldUnrelated2: WorkerInput = {
        id: 'in-old-unrelated-2', attemptId: 'att-old-2', kind: 'follow', ref: 'event:old2',
        text: '旧历史二', assignmentId: thirdHandle.assignmentId, generation: 1,
      }
      writeTicketLog(
        thirdHandle.hostSessionId,
        [{ step_index: 0, type: 'USER_INPUT', content: `${formatLegacyEnvelope(oldUnrelated1, thirdHandle)}\n\n${formatLegacyEnvelope(oldUnrelated2, thirdHandle)}` }],
      )
      d1.follow({ opId: 'r3-third-1', id: tThirdId, text: 'THIRD_MISSING_NEW' })
      await d1.dispatchDeliveries({ 'agy-cli': makeRecoveryAdapter(true, false) })

      assert.equal(sends[`agy-r3-${tLegacyId}`]!.length, 1)
      assert.deepEqual(sends[`agy-r3-${tLegacyId}`]![0]!.map(i => i.text), ['FIRST_LEGACY', 'SECOND_LEGACY'])
      assert.equal(sends[`agy-r3-${tNewId}`]!.length, 1)
      assert.equal(sends[`agy-r3-${tThirdId}`]!.length, 1)

      d1.close()
      d1Closed = true

      const d2 = new Domain({ dbPath, settings: makeSettings(10) })
      try {
        const resumeAdapter = makeRecoveryAdapter(false, false)
        await d2.reconcileStartup({ 'agy-cli': resumeAdapter })
        await d2.dispatchDeliveries({ 'agy-cli': resumeAdapter })

        assert.equal(sends[`agy-r3-${tLegacyId}`]!.length, 1, '旧格式双条批量重启后绝不能重发第二条')
        assert.deepEqual(
          d2.get(tLegacyId)!.inputDeliveries?.map(d => d.state),
          ['in_history', 'unknown'],
          '旧格式首条命中 in_history，次条必须保守为 unknown',
        )
        assert.equal(d2.get(tLegacyId)!.status, 'needs_reconcile')

        assert.equal(sends[`agy-r3-${tNewId}`]!.length, 1, '新格式对照组重启后零重发')
        assert.deepEqual(d2.get(tNewId)!.inputDeliveries?.map(d => d.state), ['in_history', 'in_history'])
        assert.equal(d2.get(tNewId)!.status, 'running')

        assert.equal(sends[`agy-r3-${tThirdId}`]!.length, 2, '无关旧批量历史存在时，真正 missing 的新 Input 必须精准补发 1 次')
        assert.deepEqual(sends[`agy-r3-${tThirdId}`]![1]!.map(i => i.text), ['THIRD_MISSING_NEW'])
        assert.deepEqual(d2.get(tThirdId)!.inputDeliveries?.map(d => d.state), ['host_accepted'])
        assert.equal(d2.get(tThirdId)!.status, 'running')
      } finally {
        d2.close()
      }
    } finally {
      if (!d1Closed) d1.close()
    }
  })
})

test('T25-R3-2: 严格 len 解析、边界损坏、旧格式次条与 -len- 正常字段边界矩阵', async () => {
  await withTempDir(async dir => {
    const agyHome = join(dir, 'agy-home')
    const brainDir = join(agyHome, '.gemini', 'antigravity-cli', 'brain')
    const sid = 'agy-r3-matrix'
    const logDir = join(brainDir, sid, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    const transcriptPath = join(logDir, 'transcript.jsonl')
    const agyAdapter = new AgyCliAdapter({ paths: resolvePaths({ homeDir: agyHome }), transcriptBrainDir: brainDir })
    const handle: WorkerHandle = {
      adapter: 'agy-cli',
      assignmentId: 'assignment:m3:0',
      generation: 1,
      hostSessionId: sid,
      hostTurnId: 'turn-m3',
    }
    const mkInput = (id: string, text: string, extra?: Partial<WorkerInput>): WorkerInput => ({
      id,
      attemptId: `att-${id}`,
      kind: 'follow',
      ref: `event:${id}`,
      text,
      assignmentId: handle.assignmentId,
      generation: 1,
      sentAt: '2026-12-16T00:00:00.000Z',
      ...extra,
    })
    const legacyFmt = (inp: WorkerInput, h: WorkerHandle = handle) =>
      `[sa-input id=${inp.id} attempt=${inp.attemptId} assignment=${inp.assignmentId ?? h.assignmentId} gen=${inp.generation ?? h.generation}]\n[${inp.kind} ${inp.ref}] ${inp.text}`
    const writeLog = (content: string) => {
      writeFileSync(transcriptPath, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content }) + '\n', 'utf8')
      const fut = new Date(Date.now() + 60_000)
      utimesSync(transcriptPath, fut, fut)
    }

    const i1 = mkInput('in-m1', '第一条')
    const i2 = mkInput('in-m2', '第二条')
    const iOther = mkInput('in-m3', '无关新输入')
    const iWrongGen = mkInput('in-m2', '第二条', { generation: 2 })
    const iWrongAssign = mkInput('in-m2', '第二条', { assignmentId: 'assignment:m3:other' })
    const iRetry1 = mkInput('in-m1', '第一条', { attemptId: 'att-retry-1' })

    const legacyBatch = `${legacyFmt(i1)}\n\n${legacyFmt(i2)}`
    assert.equal(inspectWorkerInputIdentity(legacyBatch, i1, handle), 'match')
    assert.equal(inspectWorkerInputIdentity(legacyBatch, iRetry1, handle), 'match')
    assert.equal(inspectWorkerInputIdentity(legacyBatch, i2, handle), 'incomplete')
    assert.equal(inspectWorkerInputIdentity(legacyBatch, iOther, handle), 'none')
    assert.equal(inspectWorkerInputIdentity(legacyBatch, iWrongGen, handle), 'none')
    assert.equal(inspectWorkerInputIdentity(legacyBatch, iWrongAssign, handle), 'none')
    writeLog(legacyBatch)
    assert.equal(agyAdapter.checkInputInHistory(handle, i1), 'found')
    assert.equal(agyAdapter.checkInputInHistory(handle, i2), 'unknown')
    assert.equal(agyAdapter.checkInputInHistory(handle, iOther), 'missing')

    const legacyTruncNoId = `${legacyFmt(i1)}\n\n[sa-input attempt=att-x]`
    assert.equal(inspectWorkerInputIdentity(legacyTruncNoId, i1, handle), 'incomplete')
    assert.equal(inspectWorkerInputIdentity(legacyTruncNoId, iOther, handle), 'incomplete')

    const emptyA = mkInput('in-empty-a', '')
    const emptyB = mkInput('in-empty-b', '')
    const envEmptyA = formatWorkerInputEnvelope(emptyA, handle)
    const envEmptyB = formatWorkerInputEnvelope(emptyB, handle)
    assert.equal(inspectWorkerInputIdentity(envEmptyA, emptyA, handle), 'match')
    assert.equal(inspectWorkerInputIdentity(`${envEmptyA}\n\n${envEmptyB}`, emptyB, handle), 'match')
    assert.equal(inspectWorkerInputIdentity(`${envEmptyA}\n${envEmptyB}`, emptyB, handle), 'match')
    writeLog(`${envEmptyA}\n\n${envEmptyB}`)
    assert.equal(agyAdapter.checkInputInHistory(handle, emptyA), 'found')
    assert.equal(agyAdapter.checkInputInHistory(handle, emptyB), 'found')

    const envI1 = formatWorkerInputEnvelope(i1, handle)
    const envI2 = formatWorkerInputEnvelope(i2, handle)
    for (const badHeader of [
      `[sa-input id=${i1.id} attempt=${i1.attemptId} len= assignment=${handle.assignmentId} gen=1]\n[follow event:1] x`,
      `[sa-input id=${i1.id} attempt=${i1.attemptId} len assignment=${handle.assignmentId} gen=1]\n[follow event:1] x`,
      `[sa-input id=${i1.id} attempt=${i1.attemptId} len=1 len=1 assignment=${handle.assignmentId} gen=1]\n[follow event:1] x`,
      `[sa-input id=${i1.id} attempt=${i1.attemptId} len=1 len=2 assignment=${handle.assignmentId} gen=1]\n[follow event:1] x`,
      `[sa-input id=${i1.id} attempt=${i1.attemptId} len=abc assignment=${handle.assignmentId} gen=1]\n[follow event:1] x`,
      `[sa-input id=${i1.id} attempt=${i1.attemptId} len=-1 assignment=${handle.assignmentId} gen=1]\n[follow event:1] x`,
      `[sa-input id=${i1.id} attempt=${i1.attemptId} len=1.5 assignment=${handle.assignmentId} gen=1]\n[follow event:1] x`,
      `[sa-input id=${i1.id} attempt=${i1.attemptId} len=99999999999999999999 assignment=${handle.assignmentId} gen=1]\n[follow event:1] x`,
    ]) {
      const combined = `${badHeader}\n\n${envI2}`
      assert.equal(inspectWorkerInputIdentity(combined, i1, handle), 'incomplete', `非法 len 不得退化或匹配: ${badHeader}`)
      assert.equal(inspectWorkerInputIdentity(combined, i2, handle), 'incomplete', `非法 len 后续相关 Input 必须保守: ${badHeader}`)
      assert.equal(inspectWorkerInputIdentity(combined, iOther, handle), 'none', `有明确 id 的非法 len 不应误伤无关 Input`)
    }

    const tooLong = envI1.replace(/len=\d+/, 'len=999')
    assert.equal(inspectWorkerInputIdentity(`${tooLong}\n\n${envI2}`, i1, handle), 'incomplete')
    assert.equal(inspectWorkerInputIdentity(`${tooLong}\n\n${envI2}`, i2, handle), 'incomplete')

    const tooShort = `${envI1} extra-tail`
    assert.equal(inspectWorkerInputIdentity(`${tooShort}\n\n${envI2}`, i1, handle), 'incomplete')
    assert.equal(inspectWorkerInputIdentity(`${tooShort}\n\n${envI2}`, i2, handle), 'incomplete')

    for (const brokenSep of [`${envI1} ${envI2}`, `${envI1}\n---bad---\n${envI2}`, `${envI1}\n\n\n${envI2}`]) {
      assert.equal(inspectWorkerInputIdentity(brokenSep, i1, handle), 'incomplete')
      assert.equal(inspectWorkerInputIdentity(brokenSep, i2, handle), 'incomplete')
    }

    writeLog(`${envI1}\n${envI2}`)
    assert.equal(agyAdapter.checkInputInHistory(handle, i1), 'unknown', 'AGY 帧分隔仅为 \\n\\n，单换行视为边界异常')
    assert.equal(agyAdapter.checkInputInHistory(handle, i2), 'unknown')

    const partialNext = `${envI1}\n\n[sa-input id=${i2.id} attempt=${i2.attemptId}`
    assert.equal(inspectWorkerInputIdentity(partialNext, i1, handle), 'match')
    assert.equal(inspectWorkerInputIdentity(partialNext, i2, handle), 'incomplete')

    const partialNoIdNext = `${envI1}\n\n[sa-input`
    assert.equal(inspectWorkerInputIdentity(partialNoIdNext, i1, handle), 'match')
    assert.equal(inspectWorkerInputIdentity(partialNoIdNext, iOther, handle), 'incomplete')

    const withLenSubstr = mkInput('in-len-1', '包含 -len- 正常字段', { attemptId: 'att-len-2' })
    assert.equal(inspectWorkerInputIdentity(legacyFmt(withLenSubstr), withLenSubstr, handle), 'match')
    assert.equal(inspectWorkerInputIdentity(formatWorkerInputEnvelope(withLenSubstr, handle), withLenSubstr, handle), 'match')
    assert.equal(inspectWorkerInputIdentity(`${legacyFmt(withLenSubstr)}\n\n${legacyFmt(i2)}`, i2, handle), 'incomplete')
  })
})

test('T25-R3-3: Codex 独立 content 块去伪证、双日志与单/双换行兼容、readCodexAnswer 不受影响', async () => {
  await withTempDir(async dir => {
    const codexHome = join(dir, 'codex-home')
    const sessDir = join(codexHome, 'sessions', '2026', '12', '16')
    mkdirSync(sessDir, { recursive: true })
    const sid = 'codex-r3-sess'
    const rolloutPath = join(sessDir, `rollout-20261216-${sid}.jsonl`)
    const handle: WorkerHandle = {
      adapter: 'codex-app-server',
      assignmentId: 'assignment:c3:0',
      generation: 1,
      hostSessionId: sid,
      hostTurnId: 'turn-c3',
    }
    const c1: WorkerInput = {
      id: 'in-c1', attemptId: 'att-c1', kind: 'follow', ref: 'event:c1',
      text: 'CODEX_FIRST', assignmentId: handle.assignmentId, generation: 1,
      sentAt: '2026-12-16T00:00:00.000Z',
    }
    const c2: WorkerInput = {
      id: 'in-c2', attemptId: 'att-c2', kind: 'follow', ref: 'event:c2',
      text: 'CODEX_SECOND', assignmentId: handle.assignmentId, generation: 1,
      sentAt: '2026-12-16T00:00:00.000Z',
    }
    const c3: WorkerInput = {
      id: 'in-c3', attemptId: 'att-c3', kind: 'follow', ref: 'event:c3',
      text: 'CODEX_THIRD', assignmentId: handle.assignmentId, generation: 1,
      sentAt: '2026-12-16T00:00:00.000Z',
    }
    const legacyFmt = (inp: WorkerInput) =>
      `[sa-input id=${inp.id} attempt=${inp.attemptId} assignment=${inp.assignmentId} gen=${inp.generation}]\n[${inp.kind} ${inp.ref}] ${inp.text}`
    const writeRollout = (rows: unknown[]) => {
      writeFileSync(rolloutPath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      const fut = new Date(Date.now() + 60_000)
      utimesSync(rolloutPath, fut, fut)
    }

    writeRollout([
      { type: 'session_meta', payload: { id: sid } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: `[sa-input id=${c1.id} attempt=${c1.attemptId} assignment=${handle.assignmentId} gen=1]` },
            { type: 'input_text', text: `[follow event:c1] ${c1.text}` },
          ],
        },
      },
    ])
    assert.equal(
      hasCodexInputInHistory(sid, { input: c1, handle }, codexHome),
      'unknown',
      '跨越两个 content 元素的分裂碎片绝不能因 parts.join 产生虚假 found',
    )

    writeRollout([
      { type: 'session_meta', payload: { id: sid } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: formatWorkerInputEnvelope(c1, handle) },
            { type: 'input_text', text: legacyFmt(c2) },
          ],
        },
      },
    ])
    assert.equal(hasCodexInputInHistory(sid, { input: c1, handle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(sid, { input: c2, handle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(sid, { input: c3, handle }, codexHome), 'missing')

    writeRollout([
      { type: 'session_meta', payload: { id: sid } },
      {
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: `${formatWorkerInputEnvelope(c1, handle)}\n${formatWorkerInputEnvelope(c2, handle)}`,
        },
      },
    ])
    assert.equal(hasCodexInputInHistory(sid, { input: c1, handle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(sid, { input: c2, handle }, codexHome), 'found')

    writeRollout([
      { type: 'session_meta', payload: { id: sid } },
      {
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: `${formatWorkerInputEnvelope(c1, handle)}\n\n${formatWorkerInputEnvelope(c2, handle)}`,
        },
      },
    ])
    assert.equal(hasCodexInputInHistory(sid, { input: c1, handle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(sid, { input: c2, handle }, codexHome), 'found')

    writeRollout([
      { type: 'session_meta', payload: { id: sid } },
      {
        type: 'event_msg',
        payload: { type: 'user_message', message: `${legacyFmt(c1)}\n\n${legacyFmt(c2)}` },
      },
    ])
    assert.equal(hasCodexInputInHistory(sid, { input: c1, handle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(sid, { input: c2, handle }, codexHome), 'unknown')

    writeRollout([
      { type: 'session_meta', payload: { id: sid } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: legacyFmt(c1) },
            { type: 'input_text', text: legacyFmt(c2) },
          ],
        },
      },
      {
        type: 'event_msg',
        payload: { type: 'user_message', message: `${legacyFmt(c1)}\n\n${legacyFmt(c2)}` },
      },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-c3' } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: 'line-a' },
            { type: 'output_text', text: 'line-b' },
          ],
        },
      },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-c3', last_agent_message: 'line-a\nline-b' } },
    ])
    assert.equal(hasCodexInputInHistory(sid, { input: c1, handle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(sid, { input: c2, handle }, codexHome), 'found')
    const ans = readCodexAnswer(sid, 'turn-c3', codexHome)
    assert.equal(ans?.complete, true)
    assert.equal(ans?.text, 'line-a\nline-b')

    writeRollout([
      { type: 'session_meta', payload: { id: sid } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: legacyFmt(c1) }] },
      },
      {
        type: 'event_msg',
        payload: { type: 'user_message', message: `[sa-input id=${c1.id} attempt=${c1.attemptId}]` },
      },
    ])
    assert.equal(hasCodexInputInHistory(sid, { input: c1, handle }, codexHome), 'unknown', '存在真实矛盾记录仍必须保守 unknown')

    const cOuter: WorkerInput = {
      ...c1,
      text: `引用段落：\n\n${formatWorkerInputEnvelope(c2, handle)}`,
    }
    writeRollout([
      { type: 'session_meta', payload: { id: sid } },
      { type: 'event_msg', payload: { type: 'user_message', message: formatWorkerInputEnvelope(cOuter, handle) } },
    ])
    assert.equal(hasCodexInputInHistory(sid, { input: cOuter, handle }, codexHome), 'found')
    assert.equal(hasCodexInputInHistory(sid, { input: c2, handle }, codexHome), 'missing')

    writeRollout([
      { type: 'session_meta', payload: { id: sid } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'UNFRAMED_PART_A' },
            { type: 'input_text', text: 'UNFRAMED_PART_B' },
          ],
        },
      },
    ])
    assert.equal(
      hasCodexInputInHistory(sid, { input: { ...c1, text: 'UNFRAMED_PART_A\nUNFRAMED_PART_B' }, handle }, codexHome),
      'missing',
      '移除 parts.join 后未打标跨块拼接不得伪造 untagged 命中证据',
    )
  })
})

class R3FakeElement {
  readonly attrs: Record<string, string> = {}
  readonly listeners = new Map<string, ((event: unknown) => void)[]>()
  children: (R3FakeElement | string)[] = []
  value = ''
  checked = false
  disabled = false
  className = ''
  constructor(readonly tagName: string) {}
  setAttribute(name: string, value: unknown): void { this.attrs[name] = String(value) }
  append(...nodes: (R3FakeElement | string)[]): void { this.children.push(...nodes) }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  fire(type: string): void { for (const listener of this.listeners.get(type) ?? []) listener({ target: this }) }
  get textContent(): string {
    return this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join('')
  }
  set textContent(value: string) { this.children = value === '' ? [] : [value] }
  find(predicate: (el: R3FakeElement) => boolean): R3FakeElement[] {
    const hits: R3FakeElement[] = predicate(this) ? [this] : []
    for (const child of this.children) if (typeof child !== 'string') hits.push(...child.find(predicate))
    return hits
  }
  byAttr(name: string, value: string): R3FakeElement[] { return this.find(el => el.attrs[name] === value) }
}

async function mountR3Panel(port: number, token: string, sessionId: string) {
  const root = new R3FakeElement('main')
  const toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = []
  const messageListeners: ((event: { data: unknown }) => void)[] = []
  let inflight = 0
  const deliver = (data: unknown) => { for (const listener of messageListeners) listener({ data }) }
  const respond = async (message: { id?: number; method?: string; params?: any }) => {
    inflight++
    try {
      if (message.method === 'ui/initialize') {
        deliver({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: message.params.protocolVersion,
            hostCapabilities: { serverTools: {} },
            hostContext: { theme: 'dark', styles: { variables: {} } },
          },
        })
      } else if (message.method === 'tools/call') {
        toolCalls.push(JSON.parse(JSON.stringify({ name: message.params.name, arguments: message.params.arguments })))
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Mcp-Session-Id': sessionId },
          body: JSON.stringify({ jsonrpc: '2.0', id: message.id ?? 1, method: 'tools/call', params: message.params }),
        })
        const payload = await res.json() as { result?: unknown; error?: unknown }
        deliver({ jsonrpc: '2.0', id: message.id, ...(payload.error ? { error: payload.error } : { result: payload.result }) })
      }
    } finally {
      inflight--
    }
  }
  const docObj = {
    activeElement: null as { tagName: string } | null,
    getElementById: () => root,
    createElement: (tag: string) => new R3FakeElement(tag),
    documentElement: { scrollHeight: 640, style: { setProperty: () => {} } },
  }
  const sandbox = {
    document: docObj,
    window: {
      parent: { postMessage: (msg: { id?: number; method?: string; params?: any }) => { void respond(msg) } },
      addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
        if (type === 'message') messageListeners.push(listener)
      },
    },
    setInterval: () => 0,
  }
  const script = /<script>([\s\S]*)<\/script>/.exec(renderPanelHtml())![1]!
  vm.runInNewContext(script, sandbox)
  const settle = async () => {
    for (let stable = 0; stable < 3;) {
      await new Promise(r => setTimeout(r, 10))
      stable = inflight === 0 ? stable + 1 : 0
    }
  }
  await settle()
  return { root, toolCalls, settle }
}

test('T22-R3-1: 多义事件严格动作解析、互斥校验、回滚可操作提示与普通审批隔离', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo-t22-r3-1')
    mkdirSync(repo, { recursive: true })
    const agy = new MockHostAdapter('agy-cli')
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir: join(dir, 'home') }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy },
    })
    const port = await coord.start()
    try {
      const sid = await mcpInit(port, coord.authToken, 'agy-cli', 'win-parse', repo)
      const [t1] = coord.domain.submit({
        opId: 'r3-p-t1', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'win-parse' },
        message: '候选一', tasks: [{ title: '候选一', instructions: 'i1', mode: 'live_read', role: 'worker' }],
      })
      const [t2] = coord.domain.submit({
        opId: 'r3-p-t2', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'win-parse' },
        message: '候选二', tasks: [{ title: '候选二', instructions: 'i2', mode: 'live_read', role: 'worker' }],
      })
      const [t3] = coord.domain.submit({
        opId: 'r3-p-t3', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'win-parse' },
        message: '候选三', tasks: [{ title: '候选三', instructions: 'i3', mode: 'live_read', role: 'worker' }],
      })
      const thread = 'local:t22-r3-parse'
      coord.domain.subscribeThread({ opId: 'r3-p-s1', ticketId: t1.id, thread })
      coord.domain.subscribeThread({ opId: 'r3-p-s2', ticketId: t2.id, thread })
      coord.domain.subscribeThread({ opId: 'r3-p-s3', ticketId: t3.id, thread })
      await coord.domain.dispatchLaunches({ 'agy-cli': agy })

      const ev1 = coord.domain.ingestEvent({
        opId: 'r3-p-ev1', source: 'local-event', thread, workspace: repo,
        text: 'PARSE_TARGET_CHECK', human: true,
      })
      const att1 = coord.domain.store.listAttentions(t1.id)
        .find(a => a.assignmentId === `ambiguous-event:${ev1.eventRef.slice('event:'.length)}`)!

      const rejectedPayloads: Array<Record<string, unknown>> = [
        { allow: true },
        { reply: `不要转入 ${t2.id}` },
        { allow: true, reply: `不要转入 ${t2.id}` },
        { reply: `${t2.id} 和 ${t3.id} 哪个更合适？` },
        { allow: true, targetTicketId: t2.id, reply: `转入 ${t1.id}` },
        { reply: `${t2.id} ${t3.id}` },
        { allow: true, defer: true },
        { allow: false, defer: true },
        { allow: false, targetTicketId: t2.id },
        { defer: true, targetTicketId: t2.id },
        { allow: false, reply: '暂不处理' },
        { allow: true, reply: '暂不处理' },
        { allow: true, reply: '忽略事件' },
        { defer: true, reply: `转入 ${t2.id}` },
      ]
      for (let i = 0; i < rejectedPayloads.length; i += 1) {
        const res = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
          opId: `r3-p-bad-${i}`,
          attentionId: att1.id,
          ...rejectedPayloads[i],
        })
        assert.equal(res.isError, true, `非法参数必须拒绝并抛错回滚: ${JSON.stringify(rejectedPayloads[i])}`)
        assert.equal((res.data as { ticket?: unknown }).ticket, undefined, '失败时不得返回 TicketView 成功回执')
        assert.equal(coord.domain.store.getAttention(att1.id)!.status, 'pending')
        assert.equal(coord.domain.pendingInputs(t1.id).length, 0)
        assert.equal(coord.domain.pendingInputs(t2.id).length, 0)
        assert.equal(coord.domain.pendingInputs(t3.id).length, 0)
      }
      assert.ok(
        coord.domain.store.listOutbox('pending').some(m => m.text.includes('多义事件路由提示')),
        '拒绝失败后应向有权窗口发出可操作提示',
      )

      const routeByText = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'r3-p-good-text',
        attentionId: att1.id,
        reply: `转入 ${t2.id}`,
      })
      assert.equal(routeByText.isError, false, routeByText.rawText)
      assert.equal(coord.domain.store.getAttention(att1.id)!.status, 'resolved')
      const deliveredToT2 = coord.domain.pendingInputs(t2.id).filter(i => i.text.includes('PARSE_TARGET_CHECK')).length
        + agy.delivered.filter(d => d.handle.hostSessionId.includes(t2.id) && d.batch.some(i => i.text.includes('PARSE_TARGET_CHECK'))).length
      assert.equal(deliveredToT2, 1, '转入 T-02 仅向目标 Worker 投递 1 次')
      assert.equal(coord.domain.pendingInputs(t1.id).length, 0)

      const ev2 = coord.domain.ingestEvent({
        opId: 'r3-p-ev2', source: 'local-event', thread, workspace: repo,
        text: 'PARSE_BARE_TICKET_ID', human: true,
      })
      const att2 = coord.domain.store.listAttentions(t1.id)
        .find(a => a.assignmentId === `ambiguous-event:${ev2.eventRef.slice('event:'.length)}`)!
      const routeByBareId = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'r3-p-good-bare',
        attentionId: att2.id,
        reply: t3.id,
      })
      assert.equal(routeByBareId.isError, false, routeByBareId.rawText)
      const deliveredToT3 = coord.domain.pendingInputs(t3.id).filter(i => i.text.includes('PARSE_BARE_TICKET_ID')).length
        + agy.delivered.filter(d => d.handle.hostSessionId.includes(t3.id) && d.batch.some(i => i.text.includes('PARSE_BARE_TICKET_ID'))).length
      assert.equal(deliveredToT3, 1, '直接回复工单编号仅向目标 Worker 投递 1 次')

      const t1View = coord.domain.get(t1.id)!
      const normAtt = coord.domain.raiseAttention({
        id: t1.id,
        assignmentId: t1View.assignmentId!,
        generation: t1View.generation,
        kind: 'approval',
        prompt: '普通敏感操作审批',
        options: ['allow', 'deny'],
      })
      const badNormalDefer = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'r3-p-norm-defer',
        attentionId: normAtt.id,
        defer: true,
      })
      assert.equal(badNormalDefer.isError, true, '普通非多义 Attention 禁止使用 defer=true')
      assert.equal(coord.domain.store.getAttention(normAtt.id)!.status, 'pending')

      const okNormal = await mcpCall(port, coord.authToken, sid, 'sa_resolve_attention', {
        opId: 'r3-p-norm-ok',
        attentionId: normAtt.id,
        allow: true,
      })
      assert.equal(okNormal.isError, false, okNormal.rawText)
      assert.equal(coord.domain.store.getAttention(normAtt.id)!.status, 'resolved')
    } finally {
      await coord.stop()
    }
  })
})

test('T22-R3-2: 跨窗口分持、默认候选换体、权限不可见、全局忽略、暂缓重启持久、同单多Attention 与写隔离', async () => {
  await withTempDir(async dir => {
    const repoA = join(dir, 'repo-a')
    const repoB = join(dir, 'repo-b')
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })
    const homeDir = join(dir, 'home')
    const dbPath = resolvePaths({ homeDir }).dbPath
    const agy = new MockHostAdapter('agy-cli')
    const codex = new MockHostAdapter('codex-app-server')
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy, 'codex-app-server': codex },
    })
    const port = await coord.start()
    try {
      const sidWinA = await mcpInit(port, coord.authToken, 'agy-cli', 'win-a', repoA)
      const sidWinA2 = await mcpInit(port, coord.authToken, 'agy-cli', 'win-a2', repoA)
      const sidCodexB = await mcpInit(port, coord.authToken, 'codex-cli', 'win-codex-b', repoA)
      const sidOtherWs = await mcpInit(port, coord.authToken, 'agy-cli', 'win-other-ws', repoB)
      const sidNoWs1 = await mcpInit(port, coord.authToken, 'agy-cli', 'win-nws-1')
      const sidNoWs2 = await mcpInit(port, coord.authToken, 'agy-cli', 'win-nws-2')

      const [tDefault] = coord.domain.submit({
        opId: 'r3-c-t1', workspace: repoA, channel: { surface: 'agy-cli', clientSessionId: 'win-a' },
        message: 'SECRET_DEFAULT_CODEX_TITLE',
        tasks: [{ title: 'SECRET_DEFAULT_CODEX_TITLE', instructions: 'i1', mode: 'live_read', role: 'worker' }],
      })
      const [tTargetB] = coord.domain.submit({
        opId: 'r3-c-t2', workspace: repoA, channel: { surface: 'agy-cli', clientSessionId: 'win-a' },
        message: 'CODEX_TARGET_TITLE',
        tasks: [{ title: 'CODEX_TARGET_TITLE', instructions: 'i2', mode: 'live_read', role: 'worker' }],
      })
      const [tKeepA] = coord.domain.submit({
        opId: 'r3-c-t3', workspace: repoA, channel: { surface: 'agy-cli', clientSessionId: 'win-a' },
        message: 'AGY_LOCAL_CANDIDATE',
        tasks: [{ title: 'AGY_LOCAL_CANDIDATE', instructions: 'i3', mode: 'live_read', role: 'worker' }],
      })
      await mcpCall(port, coord.authToken, sidOtherWs, 'sa_submit', {
        opId: 'r3-c-otherws',
        message: 'OTHER_WS_ONLY',
        tasks: [{ title: 'OTHER_WS_ONLY', instructions: 'ib', mode: 'live_read', role: 'worker' }],
      })
      await coord.runDispatchTick()

      await coord.domain.takeOverExecution({
        opId: 'r3-tk-t1-codex',
        targetSurface: 'codex-cli',
        targetSessionId: 'win-codex-other',
        workspace: repoA,
        scope: 'ticket',
        ticketIds: [tDefault.id],
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await coord.domain.takeOverExecution({
        opId: 'r3-tk-t2-codex',
        targetSurface: 'codex-cli',
        targetSessionId: 'win-codex-b',
        workspace: repoA,
        scope: 'ticket',
        ticketIds: [tTargetB.id],
      }, { 'agy-cli': agy, 'codex-app-server': codex })
      await coord.runDispatchTick()

      const sharedThread = 'local:r3-split-thread'
      coord.domain.subscribeThread({ opId: 'r3-sub-1', ticketId: tDefault.id, thread: sharedThread })
      coord.domain.subscribeThread({ opId: 'r3-sub-2', ticketId: tTargetB.id, thread: sharedThread })
      coord.domain.subscribeThread({ opId: 'r3-sub-3', ticketId: tKeepA.id, thread: sharedThread })

      const evSplit = coord.domain.ingestEvent({
        opId: 'r3-ev-split',
        source: 'local-event',
        thread: sharedThread,
        workspace: repoA,
        text: 'SPLIT_CROSS_SYSTEM_INPUT',
        human: true,
      })
      const attSplit = coord.domain.store.listAttentions(tDefault.id)
        .find(a => a.assignmentId === `ambiguous-event:${evSplit.eventRef.slice('event:'.length)}`)!
      assert.ok(attSplit)
      assert.notEqual(coord.domain.store.foregroundRevision(tTargetB.id), coord.domain.store.foregroundRevision(tKeepA.id))

      const statusWinA = await mcpCall<{ attentions: Array<Record<string, any>> }>(port, coord.authToken, sidWinA, 'sa_status', {})
      assert.equal(statusWinA.isError, false)
      const winAAtt = statusWinA.data.attentions.find(a => a.id === attSplit.id)
      assert.ok(winAAtt, '即使默认候选被另一体系接管，持有活跃候选 tKeepA 的 agy-cli 窗口仍必须看到该 Attention')
      assert.deepEqual(
        (winAAtt!.ambiguousCandidates as Array<{ ticketId: string }>).map(c => c.ticketId),
        [tKeepA.id],
        'agy-cli 窗口只可见有权候选，无权 codex-cli 候选不可见',
      )
      assert.equal(JSON.stringify(winAAtt).includes('SECRET_DEFAULT_CODEX_TITLE'), false, '无权候选标题绝不能泄露')
      assert.equal(JSON.stringify(winAAtt).includes(tDefault.id), false, '无权默认候选编号绝不能泄露')
      assert.equal(JSON.stringify(winAAtt).includes(tTargetB.id), false, '无权他窗候选编号绝不能泄露')

      const panelOtherWs = await mcpCall<{ attentions: Array<Record<string, any>> }>(port, coord.authToken, sidOtherWs, 'sa_open_panel', {})
      assert.equal(panelOtherWs.data.attentions.some(a => a.id === attSplit.id), false, '其他工作区窗口绝不能看到该多义事件')

      const [tNoWsA] = coord.domain.submit({
        opId: 'r3-nws-1', workspace: 'sa:no-workspace', channel: { surface: 'agy-cli', clientSessionId: 'win-nws-1' },
        message: 'NWS_A_ONLY', tasks: [{ title: 'NWS_A_ONLY', instructions: 'n1', mode: 'live_read', role: 'worker' }],
      })
      const [tNoWsB] = coord.domain.submit({
        opId: 'r3-nws-2', workspace: 'sa:no-workspace', channel: { surface: 'agy-cli', clientSessionId: 'win-nws-2' },
        message: 'NWS_SECRET_B', tasks: [{ title: 'NWS_SECRET_B', instructions: 'n2', mode: 'live_read', role: 'worker' }],
      })
      coord.domain.subscribeThread({ opId: 'r3-nws-s1', ticketId: tNoWsA.id, thread: 'local:nws-shared' })
      coord.domain.subscribeThread({ opId: 'r3-nws-s2', ticketId: tNoWsB.id, thread: 'local:nws-shared' })
      const evNws = coord.domain.ingestEvent({
        opId: 'r3-nws-ev', source: 'local-event', thread: 'local:nws-shared', text: 'NWS_EVENT', human: true,
      })
      const attNws = coord.domain.store.listAttentions(tNoWsA.id)
        .find(a => a.assignmentId === `ambiguous-event:${evNws.eventRef.slice('event:'.length)}`)!
      const stNoWs1 = await mcpCall<{ attentions: Array<Record<string, any>> }>(port, coord.authToken, sidNoWs1, 'sa_status', { workspace: 'sa:no-workspace' })
      const nwsAttFor1 = stNoWs1.data.attentions.find(a => a.id === attNws.id)!
      assert.ok(nwsAttFor1)
      assert.equal(JSON.stringify(nwsAttFor1).includes('NWS_SECRET_B'), false, '无目录同端不同会话候选信息绝不泄露')
      assert.equal(JSON.stringify(nwsAttFor1).includes(tNoWsB.id), false)
      void sidNoWs2

      const waitCodexB = await mcpCall<{ wokenBy: string; attentions: Array<{ id: string }> }>(port, coord.authToken, sidCodexB, 'sa_wait', {
        ticketIds: [tTargetB.id],
        timeoutMs: 300,
      })
      assert.equal(waitCodexB.data.wokenBy, 'attention', '默认候选被他人接管时，持有 tTargetB 的窗口 wait 必须正常唤醒')
      assert.ok(waitCodexB.data.attentions.some(a => a.id === attSplit.id))

      const dismissSplitA = await mcpCall(port, coord.authToken, sidWinA, 'sa_resolve_attention', {
        opId: 'r3-dismiss-split-a',
        attentionId: attSplit.id,
        allow: false,
      })
      assert.equal(dismissSplitA.isError, true, '分持时窗口 A 禁止单方面全局忽略')
      assert.equal(coord.domain.store.getAttention(attSplit.id)!.status, 'pending')

      const tTargetRev = coord.domain.store.foregroundRevision(tTargetB.id)
      const missingRevRoute = await mcpCall(port, coord.authToken, sidCodexB, 'sa_resolve_attention', {
        opId: 'r3-b-missing-rev',
        attentionId: attSplit.id,
        allow: true,
        targetTicketId: tTargetB.id,
      })
      assert.equal(missingRevRoute.isError, true, '目标工单版本已变但未传 foregroundRevision 时必须拒绝')

      const staleRevDefer = await mcpCall(port, coord.authToken, sidCodexB, 'sa_resolve_attention', {
        opId: 'r3-b-stale-defer',
        attentionId: attSplit.id,
        defer: true,
        foregroundRevision: 0,
      })
      assert.equal(staleRevDefer.isError, true, '暂缓传递过期 foregroundRevision 必须拒绝')

      const deferB = await mcpCall(port, coord.authToken, sidCodexB, 'sa_resolve_attention', {
        opId: 'r3-b-ok-defer',
        attentionId: attSplit.id,
        defer: true,
        foregroundRevision: tTargetRev,
      })
      assert.equal(deferB.isError, false, deferB.rawText)
      assert.equal(coord.domain.store.getAttention(attSplit.id)!.status, 'pending')

      const waitAfterDeferB = await mcpCall<{ wokenBy: string }>(port, coord.authToken, sidCodexB, 'sa_wait', {
        ticketIds: [tTargetB.id],
        timeoutMs: 120,
      })
      assert.equal(waitAfterDeferB.data.wokenBy, 'timeout', '已暂缓的窗口 sa_wait 不应空转唤醒')

      const waitAWhileBDeferred = await mcpCall<{ wokenBy: string }>(port, coord.authToken, sidWinA, 'sa_wait', {
        ticketIds: [tKeepA.id],
        timeoutMs: 300,
      })
      assert.equal(waitAWhileBDeferred.data.wokenBy, 'attention', '窗口 B 暂缓后，另一有权窗口 A 仍可响应并处理')

      await coord.stop()

      const coord2 = new CoordinatorServer({
        paths: resolvePaths({ homeDir }),
        settings: makeSettings(10),
        port: 0,
        coalesceMs: 20,
        watchdogIntervalMs: null,
        adapters: { 'agy-cli': agy, 'codex-app-server': codex },
      })
      const port2 = await coord2.start()
      try {
        assert.equal(coord2.domain.store.getAttention(attSplit.id)!.status, 'pending', '重启后已暂缓多义 Attention 必须保持 pending')
        const sidCodexB2 = await mcpInit(port2, coord2.authToken, 'codex-cli', 'win-codex-b', repoA)
        const sidWinA_2 = await mcpInit(port2, coord2.authToken, 'agy-cli', 'win-a', repoA)
        const sidWinA2_2 = await mcpInit(port2, coord2.authToken, 'agy-cli', 'win-a2', repoA)

        const tTargetRev2 = coord2.domain.store.foregroundRevision(tTargetB.id)
        const resumeRouteB = await mcpCall(port2, coord2.authToken, sidCodexB2, 'sa_resolve_attention', {
          opId: 'r3-b-route-after-defer',
          attentionId: attSplit.id,
          allow: true,
          targetTicketId: tTargetB.id,
          foregroundRevision: tTargetRev2,
        })
        assert.equal(resumeRouteB.isError, false, resumeRouteB.rawText)
        assert.equal(coord2.domain.store.getAttention(attSplit.id)!.status, 'resolved')

        const dupSameOp = await mcpCall(port2, coord2.authToken, sidCodexB2, 'sa_resolve_attention', {
          opId: 'r3-b-route-after-defer',
          attentionId: attSplit.id,
          allow: true,
          targetTicketId: tTargetB.id,
          foregroundRevision: tTargetRev2,
        })
        assert.equal(dupSameOp.isError, false, '同 opId 重复提交应幂等返回且不得重复投递')
        assert.equal(
          coord2.domain.pendingInputs(tTargetB.id).filter(i => i.text.includes('SPLIT_CROSS_SYSTEM_INPUT')).length
            + codex.delivered.filter(d => d.handle.hostSessionId.includes(tTargetB.id) && d.batch.some(i => i.text.includes('SPLIT_CROSS_SYSTEM_INPUT'))).length,
          1,
          '幂等重复提交绝不能向 Worker 投递两次',
        )

        const dupDiffOp = await mcpCall(port2, coord2.authToken, sidCodexB2, 'sa_resolve_attention', {
          opId: 'r3-b-route-dup-diff-op',
          attentionId: attSplit.id,
          allow: true,
          targetTicketId: tTargetB.id,
          foregroundRevision: tTargetRev2,
        })
        assert.equal(dupDiffOp.isError, true, '新 opId 重复路由已解决 Attention 必须拒绝')

        const evDismissFlow = coord2.domain.ingestEvent({
          opId: 'r3-ev-dismiss-flow',
          source: 'local-event',
          thread: sharedThread,
          workspace: repoA,
          text: 'DISMISS_UNIFIED_FLOW',
          human: true,
        })
        const attDismiss = coord2.domain.store.listAttentions(tDefault.id)
          .find(a => a.assignmentId === `ambiguous-event:${evDismissFlow.eventRef.slice('event:'.length)}`)!

        coord2.domain.control({ opId: 'r3-pause-t3', id: tKeepA.id, action: 'pause' })
        await coord2.runDispatchTick()
        assert.equal(coord2.domain.get(tKeepA.id)!.status, 'paused')

        const dismissBlockedByPaused = await mcpCall(port2, coord2.authToken, sidCodexB2, 'sa_resolve_attention', {
          opId: 'r3-dismiss-by-b-while-t3-paused',
          attentionId: attDismiss.id,
          allow: false,
          foregroundRevision: tTargetRev2,
        })
        assert.equal(dismissBlockedByPaused.isError, true, 'paused 候选仍属活跃候选，窗口 B 不得单方面全局忽略')

        coord2.domain.control({ opId: 'r3-cancel-t1', id: tDefault.id, action: 'cancel' })
        await coord2.runDispatchTick()
        const tkT2 = await coord2.domain.takeOverExecution({
          opId: 'r3-unify-t2-to-a',
          targetSurface: 'agy-cli',
          targetSessionId: 'win-a',
          workspace: repoA,
          scope: 'ticket',
          ticketIds: [tTargetB.id],
        }, { 'agy-cli': agy, 'codex-app-server': codex })
        assert.equal(tkT2.summary.takenOver, 1)
        const maxActiveRev = Math.max(
          coord2.domain.store.foregroundRevision(tTargetB.id),
          coord2.domain.store.foregroundRevision(tKeepA.id),
        )
        const dismissUnified = await mcpCall(port2, coord2.authToken, sidWinA_2, 'sa_resolve_attention', {
          opId: 'r3-dismiss-unified-ok',
          attentionId: attDismiss.id,
          allow: false,
          foregroundRevision: maxActiveRev,
        })
        assert.equal(dismissUnified.isError, false, dismissUnified.rawText)
        assert.equal(coord2.domain.store.getAttention(attDismiss.id)!.status, 'resolved')

        const evEmptyActive = coord2.domain.ingestEvent({
          opId: 'r3-ev-empty-active',
          source: 'local-event',
          thread: sharedThread,
          workspace: repoA,
          text: 'EMPTY_ACTIVE_CHECK',
          human: true,
        })
        const attEmptyActive = coord2.domain.store.listAttentions(tTargetB.id)
          .find(a => a.assignmentId === `ambiguous-event:${evEmptyActive.eventRef.slice('event:'.length)}`)!
        coord2.domain.control({ opId: 'r3-cancel-t2-end', id: tTargetB.id, action: 'cancel' })
        coord2.domain.control({ opId: 'r3-cancel-t3-end', id: tKeepA.id, action: 'cancel' })
        await coord2.runDispatchTick()
        const dismissEmpty = await mcpCall(port2, coord2.authToken, sidWinA_2, 'sa_resolve_attention', {
          opId: 'r3-dismiss-empty-active',
          attentionId: attEmptyActive.id,
          allow: false,
          foregroundRevision: maxActiveRev,
        })
        assert.equal(dismissEmpty.isError, true, '有效活跃候选为空时全局忽略必须拒绝')

        const [tM1] = coord2.domain.submit({
          opId: 'r3-multi-1', workspace: repoA, channel: { surface: 'agy-cli', clientSessionId: 'win-a' },
          message: 'MULTI_ATT_1', tasks: [{ title: 'MULTI_1', instructions: 'm1', mode: 'write', role: 'worker' }],
        })
        const [tM2] = coord2.domain.submit({
          opId: 'r3-multi-2', workspace: repoA, channel: { surface: 'agy-cli', clientSessionId: 'win-a' },
          message: 'MULTI_2', tasks: [{ title: 'MULTI_2', instructions: 'm2', mode: 'write', role: 'worker' }],
        })
        const multiThread = 'github:acme/multi#1'
        coord2.domain.subscribeThread({ opId: 'r3-ms1', ticketId: tM1.id, thread: multiThread })
        coord2.domain.subscribeThread({ opId: 'r3-ms2', ticketId: tM2.id, thread: multiThread })
        await coord2.runDispatchTick()
        const m1View = coord2.domain.get(tM1.id)!
        coord2.domain.raiseAttention({
          id: tM1.id, assignmentId: m1View.assignmentId!, generation: m1View.generation,
          kind: 'question', prompt: '同单已有普通提问',
        })
        const mEv1 = coord2.domain.ingestEvent({
          opId: 'r3-mev-1', source: 'github', thread: multiThread, workspace: repoA,
          text: 'EXT_MULTI_1', human: true, requireUniqueSubscription: true, metadata: { external: true },
        })
        const mEv2 = coord2.domain.ingestEvent({
          opId: 'r3-mev-2', source: 'github', thread: multiThread, workspace: repoA,
          text: 'EXT_MULTI_2', human: true, requireUniqueSubscription: true, metadata: { external: true },
        })
        const panelMulti = await mcpCall<{ attentions: Array<{ id: string; assignmentId: string }> }>(
          port2, coord2.authToken, sidWinA_2, 'sa_open_panel', {},
        )
        const multiReturned = panelMulti.data.attentions.filter(a =>
          a.assignmentId === `ambiguous-event:${mEv1.eventRef.slice('event:'.length)}`
          || a.assignmentId === `ambiguous-event:${mEv2.eventRef.slice('event:'.length)}`
          || (a.assignmentId === m1View.assignmentId! && coord2.domain.store.getAttention(a.id)?.kind === 'question'),
        )
        assert.equal(multiReturned.length, 3, '同一工单挂多个 Attention 时不得被 seenAttentionTicketIds 隐藏')

        const attRetract = multiReturned.find(a => a.assignmentId.includes(mEv2.eventRef.slice('event:'.length)))!
        assert.ok(attRetract)
        coord2.domain.markEventRetracted(mEv2.eventRef, 'r3-retract-m2')
        const lateAfterRetract = await mcpCall(port2, coord2.authToken, sidWinA_2, 'sa_resolve_attention', {
          opId: 'r3-route-after-retract-m2',
          attentionId: attRetract.id,
          allow: true,
          targetTicketId: tM2.id,
        })
        assert.equal(lateAfterRetract.isError, true, '已撤回多义事件禁止继续路由')

        const attWriteAmbig = multiReturned.find(a => a.assignmentId.includes(mEv1.eventRef.slice('event:'.length)))!
        const routeToWrite = await mcpCall(port2, coord2.authToken, sidWinA_2, 'sa_resolve_attention', {
          opId: 'r3-route-to-write',
          attentionId: attWriteAmbig.id,
          allow: true,
          targetTicketId: tM1.id,
        })
        assert.equal(routeToWrite.isError, false, routeToWrite.rawText)
        assert.equal(coord2.domain.pendingInputs(tM1.id).some(i => i.text.includes('EXT_MULTI_1')), false)
        assert.ok(coord2.domain.store.listAttentions(tM1.id).some(a => a.status === 'pending' && a.assignmentId.startsWith('event-approval:')))
        void sidWinA2
        void sidWinA2_2
        void dbPath
      } finally {
        await coord2.stop()
      }
    } finally {
      await coord.stop().catch(() => {})
    }
  })
})

test('T22-R3-3: 面板候选按钮与分持/版本感知 mutate + 真实 CLI approve 子进程端到端验收', async () => {
  await withTempDir(async dir => {
    const repo = join(dir, 'repo-cli-panel')
    mkdirSync(repo, { recursive: true })
    const homeDir = join(dir, 'home')
    const cliBin = resolve(process.cwd(), 'bin/super-agent.mjs')
    const execFileAsync = promisify(execFile)
    const agy = new MockHostAdapter('agy-cli')
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      settings: makeSettings(10),
      port: 0,
      coalesceMs: 20,
      watchdogIntervalMs: null,
      adapters: { 'agy-cli': agy },
    })
    const port = await coord.start()
    try {
      const sidA = await mcpInit(port, coord.authToken, 'agy-cli', 'panel-win-a', repo)
      const [t1] = coord.domain.submit({
        opId: 'r3-cp-1', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'panel-win-other' },
        message: '默认旧窗单', tasks: [{ title: '默认旧窗', instructions: 'i1', mode: 'live_read', role: 'worker' }],
      })
      const [t2] = coord.domain.submit({
        opId: 'r3-cp-2', workspace: repo, channel: { surface: 'agy-cli', clientSessionId: 'panel-win-other' },
        message: '目标接管单', tasks: [{ title: '目标接管标题', instructions: 'i2', mode: 'live_read', role: 'worker' }],
      })
      await coord.domain.takeOverExecution({
        opId: 'r3-cp-tk-2',
        targetSurface: 'agy-cli',
        targetSessionId: 'panel-win-a',
        workspace: repo,
        scope: 'ticket',
        ticketIds: [t2.id],
      }, { 'agy-cli': agy })
      const sharedThread = 'local:r3-panel-cli'
      coord.domain.subscribeThread({ opId: 'r3-cp-s1', ticketId: t1.id, thread: sharedThread })
      coord.domain.subscribeThread({ opId: 'r3-cp-s2', ticketId: t2.id, thread: sharedThread })
      await coord.runDispatchTick()

      const evPanelRoute = coord.domain.ingestEvent({
        opId: 'r3-cp-ev-1', source: 'local-event', thread: sharedThread, workspace: repo,
        text: 'PANEL_ROUTE_PAYLOAD', human: true,
      })
      const attPanel = coord.domain.store.listAttentions(t1.id)
        .find(a => a.assignmentId === `ambiguous-event:${evPanelRoute.eventRef.slice('event:'.length)}`)!

      const panel = await mountR3Panel(port, coord.authToken, sidA)
      const attDom = panel.root.byAttr('data-attention-id', attPanel.id)[0]!
      assert.ok(attDom, '面板必须展示多义 Attention')
      const pickBtn = attDom.byAttr('data-target-ticket', t2.id)[0]!
      assert.ok(pickBtn, '面板必须渲染具体候选工单选择按钮')
      assert.ok(pickBtn.textContent.includes('目标接管标题'), '候选按钮必须展示有权工单标题')
      assert.ok(attDom.byAttr('data-action', 'defer')[0], '面板必须渲染暂不处理按钮')
      assert.ok(attDom.byAttr('data-action', 'dismiss')[0], '面板必须渲染忽略事件按钮')

      pickBtn.fire('click')
      await panel.settle()
      const resolveCall = panel.toolCalls.filter(c => c.name === 'sa_resolve_attention').at(-1)!
      assert.equal(resolveCall.arguments.targetTicketId, t2.id)
      assert.equal(
        resolveCall.arguments.foregroundRevision,
        coord.domain.store.foregroundRevision(t2.id),
        '面板 mutate() 必须传实际 targetTicketId 的 foregroundRevision',
      )
      assert.equal(coord.domain.store.getAttention(attPanel.id)!.status, 'resolved')
      await coord.runDispatchTick()
      assert.equal(
        agy.delivered.filter(d => d.handle.hostSessionId.includes(t2.id) && d.batch.some(i => i.text.includes('PANEL_ROUTE_PAYLOAD'))).length
          + coord.domain.pendingInputs(t2.id).filter(i => i.text.includes('PANEL_ROUTE_PAYLOAD')).length,
        1,
      )

      const evPanelDefer = coord.domain.ingestEvent({
        opId: 'r3-cp-ev-2', source: 'local-event', thread: sharedThread, workspace: repo,
        text: 'PANEL_DEFER_THEN_CLI', human: true,
      })
      const attDeferPanel = coord.domain.store.listAttentions(t1.id)
        .find(a => a.assignmentId === `ambiguous-event:${evPanelDefer.eventRef.slice('event:'.length)}`)!
      panel.root.byAttr('data-action', 'refresh')[0]!.fire('click')
      await panel.settle()
      panel.root.byAttr('data-attention-id', attDeferPanel.id)[0]!.byAttr('data-action', 'defer')[0]!.fire('click')
      await panel.settle()
      assert.equal(coord.domain.store.getAttention(attDeferPanel.id)!.status, 'pending')

      const cliEnv = { ...process.env, HOME: join(dir, 'cli-proc-home') }
      mkdirSync(cliEnv.HOME, { recursive: true })
      const runApprove = (args: string[]) => execFileAsync(process.execPath, [cliBin, 'approve', ...args, '--home', homeDir], {
        cwd: repo,
        env: cliEnv,
        encoding: 'utf8',
      })

      for (const badFlags of [
        [attDeferPanel.id, '--allow', '--defer'],
        [attDeferPanel.id, '--deny', '--defer'],
        [attDeferPanel.id, '--target', t2.id, '--defer'],
        [attDeferPanel.id, '--target', t2.id, '--deny'],
        [attDeferPanel.id, '--target', 'BAD-ID'],
      ]) {
        await assert.rejects(() => runApprove(badFlags), `CLI 冲突参数必须报错退出: ${badFlags.join(' ')}`)
      }

      const t2Rev = coord.domain.store.foregroundRevision(t2.id)
      const deferCliOut = await runApprove([
        attDeferPanel.id,
        '--defer',
        '--reply',
        '稍后再定',
        '--surface',
        'agy-cli',
        '--session',
        'panel-win-a',
        '--revision',
        String(t2Rev),
      ])
      assert.equal(coord.domain.store.getAttention(attDeferPanel.id)!.status, 'pending', deferCliOut.stdout)
      assert.equal((coord.domain.store.getAttention(attDeferPanel.id)!.response as { reply?: string })?.reply, '稍后再定')

      const routeCliOut = await runApprove([
        attDeferPanel.id,
        '--allow',
        '--target',
        t2.id,
        '--surface',
        'agy-cli',
        '--session',
        'panel-win-a',
        '--revision',
        String(t2Rev),
      ])
      assert.ok(routeCliOut.stdout.includes(t2.id))
      assert.equal(coord.domain.store.getAttention(attDeferPanel.id)!.status, 'resolved')

      await coord.domain.takeOverExecution({
        opId: 'r3-cp-tk-1',
        targetSurface: 'agy-cli',
        targetSessionId: 'panel-win-a',
        workspace: repo,
        scope: 'ticket',
        ticketIds: [t1.id],
      }, { 'agy-cli': agy })
      const evPanelDismiss = coord.domain.ingestEvent({
        opId: 'r3-cp-ev-3', source: 'local-event', thread: sharedThread, workspace: repo,
        text: 'PANEL_DISMISS_UNIFIED', human: true,
      })
      const attDismissPanel = coord.domain.store.listAttentions(t1.id)
        .find(a => a.assignmentId === `ambiguous-event:${evPanelDismiss.eventRef.slice('event:'.length)}`)!
      panel.root.byAttr('data-action', 'refresh')[0]!.fire('click')
      await panel.settle()
      panel.root.byAttr('data-attention-id', attDismissPanel.id)[0]!.byAttr('data-action', 'dismiss')[0]!.fire('click')
      await panel.settle()
      assert.equal(coord.domain.store.getAttention(attDismissPanel.id)!.status, 'resolved')
    } finally {
      await coord.stop()
    }
  })
})
