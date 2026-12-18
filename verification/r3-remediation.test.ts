import assert from 'node:assert/strict'
import { execFile as execFileCb, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  DEFAULT_HOST_ROUTING_SETTINGS,
  type DeliveryAck,
  type ExecutorCapabilities,
  type HostRoutingSettings,
  type HostWorkerAdapter,
  type InputDeliveryView,
  type LaunchContext,
  type QuiescenceState,
  type RoleModel,
  type WorkerHandle,
  type WorkerInput,
} from '../src/contracts.ts'
import { Domain } from '../src/domain.ts'
import { CoordinatorServer } from '../src/http-mcp.ts'
import { InMemoryExecutorAdapter } from '../src/in-memory-adapter.ts'
import { resolvePaths } from '../src/paths.ts'

const execFileAsync = promisify(execFileCb)
const REPO_ROOT = resolve(import.meta.dirname, '..')
const HOOK_BIN = join(REPO_ROOT, 'bin', 'auto-route-hook.mjs')
const CLI_BIN = join(REPO_ROOT, 'bin', 'super-agent.mjs')
const TRUSTED_CLI_REAL = realpathSync(CLI_BIN)
const TRUSTED_NODE_PATH = resolve(process.execPath)

type StoredInputDelivery = InputDeliveryView & {
  inFlightAttemptId?: string | null
  assignmentId?: string | null
  generation?: number | null
  sentAt?: string | null
}

function makeClock(start = Date.parse('2026-12-18T00:00:00.000Z')) {
  let ms = start
  return {
    now: () => new Date(++ms).toISOString(),
    nowMs: () => ms,
  }
}

function makeMemorySettings(): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    guardrails: { maxExclusiveExec: 4 },
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], adapter: 'memory' as unknown as 'agy-app', maxWorkers: 4 },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], adapter: 'memory' as unknown as 'agy-cli', maxWorkers: 4 },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], adapter: 'memory' as unknown as 'codex-app-server', maxWorkers: 4 },
    },
  }
}

function makeAgyCliSettings(): HostRoutingSettings {
  return {
    ...DEFAULT_HOST_ROUTING_SETTINGS,
    guardrails: { maxExclusiveExec: 4 },
    pools: {
      'agy-app': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-app'], maxWorkers: 4 },
      'agy-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['agy-cli'], maxWorkers: 4 },
      'codex-cli': { ...DEFAULT_HOST_ROUTING_SETTINGS.pools['codex-cli'], maxWorkers: 4 },
    },
  }
}

async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runHookSubprocess(
  args: readonly string[],
  stdinObj: Record<string, unknown>,
  extraEnv?: Record<string, string | undefined>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.ANTIGRAVITY_LS_ADDRESS
    delete env.ANTIGRAVITY_CONVERSATION_ID
    delete env.TERM_PROGRAM
    delete env.SA_WORKER_HOST
    delete env.SA_ASSIGNMENT_ID
    delete env.SA_TICKET_ID
    if (extraEnv) {
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k]
        else env[k] = v
      }
    }
    const child = spawn(process.execPath, [HOOK_BIN, ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolvePromise({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify(stdinObj))
  })
}

async function mcpPost(
  port: number,
  authToken: string,
  path: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify(body),
  })
  return await res.json()
}

function extractAwaitOutboxCommand(text: string): string {
  const match = text.match(/('[^']+'\s+'[^']+super-agent\.mjs'\s+await-outbox\s+--session\s+'(?:[^']|'\\'')*'\s+--surface\s+'[^']+'\s+--home\s+'(?:[^']|'\\'')*')/)
  assert.ok(match, `未能从指令文本中提取完整 await-outbox 命令: ${text}`)
  return match[1]!
}

function readStoredDeliveries(domain: Domain, ticketId: string): StoredInputDelivery[] {
  return domain.store.getDoc<StoredInputDelivery[]>('input_delivery', ticketId) ?? []
}

class ControlledAgyAdapter implements HostWorkerAdapter {
  readonly adapter = 'agy-cli' as const
  readonly capabilities: ExecutorCapabilities = {
    canSteerInFlight: true,
    canDeliverWhenIdle: true,
    canStopHard: true,
    canResume: true,
    canCollectMissedResult: false,
    supportsAttentionBridge: false,
    isolation: 'none',
  }
  readonly launchContexts: LaunchContext[] = []
  readonly sessions = new Map<string, { quiescent: boolean }>()
  deliverCount = 0
  rejectDeliver = false
  readonly turnByGen = new Map<number, string | undefined>()

  async startAssignment(ctx: LaunchContext, _roleModel: RoleModel): Promise<WorkerHandle> {
    this.launchContexts.push(ctx)
    this.sessions.set(ctx.assignmentId, { quiescent: false })
    const configuredTurn = this.turnByGen.has(ctx.generation)
      ? this.turnByGen.get(ctx.generation)
      : `turn-gen-${ctx.generation}`
    return {
      adapter: this.adapter,
      assignmentId: ctx.assignmentId,
      generation: ctx.generation,
      hostSessionId: `agy-${ctx.ticketId}-g${ctx.generation}`,
      ...(configuredTurn !== undefined ? { hostTurnId: configuredTurn } : {}),
    }
  }

  async deliverInput(_handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck> {
    this.deliverCount += 1
    if (this.rejectDeliver) {
      return {
        accepted: false,
        attemptId: batch[0]!.attemptId,
        reason: 'pause_in_progress',
      }
    }
    return {
      accepted: true,
      attemptId: batch[0]!.attemptId,
      hostTurnId: `turn-hot-${this.deliverCount}`,
    }
  }

  async requestStop(handle: WorkerHandle): Promise<void> {
    const s = this.sessions.get(handle.assignmentId)
    if (s) s.quiescent = true
  }

  async confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState> {
    const s = this.sessions.get(handle.assignmentId)
    return { quiescent: s ? s.quiescent : true, remainingPids: [] }
  }

  markExited(assignmentId: string): void {
    const s = this.sessions.get(assignmentId)
    if (s) s.quiescent = true
  }
}

test('R3-C04-1: 运行中追问遇暂停回退 queued，恢复新一代启动附带并完结时输入账本逐段推进且不复用旧 hostTurnId', async () => {
  await withTempDir('sa-r3-c04-1-', async dir => {
    const ws = join(dir, 'repo')
    mkdirSync(ws, { recursive: true })
    const dbPath = join(dir, 'state.sqlite')
    const clock = makeClock()
    const adapter = new ControlledAgyAdapter()
    adapter.rejectDeliver = true
    adapter.turnByGen.set(1, 'turn-gen-1')
    adapter.turnByGen.set(2, 'turn-gen-2')
    const adapters = { 'agy-cli': adapter }
    const domain = new Domain({
      dbPath,
      settings: makeAgyCliSettings(),
      clock: clock.now,
      clockMs: clock.nowMs,
    })
    try {
      const [t1] = domain.submit({
        opId: 'r3-c04-submit-1',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'r3-s1' },
        message: '验证运行中追问遇暂停后新一代启动账本',
        tasks: [{ key: 'k1', title: 'C04 验证工单', instructions: '初始说明', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches(adapters)
      assert.equal(domain.get(t1.id)!.generation, 1)

      const followText = '补充要求：输出包含 R3_C04_SENTINEL 标记'
      domain.follow({ opId: 'r3-c04-follow-1', id: t1.id, text: followText })
      await domain.dispatchDeliveries(adapters)
      assert.equal(adapter.deliverCount, 1)

      const afterFailedHot = readStoredDeliveries(domain, t1.id)
      assert.equal(afterFailedHot.length, 1)
      assert.equal(afterFailedHot[0]!.state, 'queued')
      assert.equal(afterFailedHot[0]!.attempts, 1)
      assert.equal(afterFailedHot[0]!.generation, 1)
      assert.equal(afterFailedHot[0]!.inFlightAttemptId, null)

      domain.control({ opId: 'r3-c04-pause-1', id: t1.id, action: 'pause' })
      await domain.dispatchStops(adapters)
      assert.equal(domain.get(t1.id)!.status, 'paused')

      domain.control({ opId: 'r3-c04-resume-1', id: t1.id, action: 'resume' })
      await domain.dispatchLaunches(adapters)

      const gen2Ctx = adapter.launchContexts.find(c => c.ticketId === t1.id && c.generation === 2)
      assert.ok(gen2Ctx, '恢复后必须启动第 2 代')
      assert.ok(gen2Ctx.instructions.includes(followText), '第 2 代启动指令必须包含追加要求')

      const afterGen2Launch = domain.get(t1.id)!
      assert.equal(afterGen2Launch.status, 'running')
      assert.equal(afterGen2Launch.generation, 2)
      assert.equal(domain.pendingInputs(t1.id).length, 0)

      const gen2Stored = readStoredDeliveries(domain, t1.id)
      assert.equal(gen2Stored.length, 1)
      assert.equal(gen2Stored[0]!.state, 'host_accepted')
      assert.equal(gen2Stored[0]!.generation, 2)
      assert.equal(gen2Stored[0]!.assignmentId, afterGen2Launch.assignmentId)
      assert.equal(gen2Stored[0]!.hostTurnId, 'turn-gen-2')
      assert.equal(gen2Stored[0]!.attempts, 2)
      assert.equal(gen2Stored[0]!.inFlightAttemptId, null)
      assert.ok(typeof gen2Stored[0]!.sentAt === 'string' && gen2Stored[0]!.sentAt.length > 0)
      assert.ok(typeof gen2Stored[0]!.updatedAt === 'string' && gen2Stored[0]!.updatedAt.length > 0)
      assert.equal(afterGen2Launch.inputDeliveries?.[0]!.state, 'host_accepted')
      assert.equal(afterGen2Launch.inputDeliveries?.[0]!.attempts, 2)
      assert.equal(afterGen2Launch.inputDeliveries?.[0]!.hostTurnId, 'turn-gen-2')

      await domain.dispatchDeliveries(adapters)
      assert.equal(adapter.deliverCount, 1, '已随启动附带的输入不得被热投递重复发送')

      adapter.markExited(afterGen2Launch.assignmentId!)
      await domain.complete(t1.id, {
        assignmentId: afterGen2Launch.assignmentId!,
        generation: 2,
        requirementsVersion: afterGen2Launch.requirementsVersion,
        summary: '已完成初始工单与补充要求',
        accepted: true,
        evidence: ['R3_C04_SENTINEL verified'],
      }, adapter)

      const completed = domain.get(t1.id)!
      assert.equal(completed.status, 'completed')
      assert.equal(completed.inputDeliveries?.length, 1)
      assert.equal(completed.inputDeliveries?.[0]!.state, 'in_history')
      assert.equal(completed.inputDeliveries?.[0]!.attempts, 2)
      const doneStored = readStoredDeliveries(domain, t1.id)
      assert.equal(doneStored[0]!.state, 'in_history')
      assert.equal(doneStored[0]!.generation, 2)
      assert.equal(doneStored[0]!.assignmentId, afterGen2Launch.assignmentId)
      assert.equal(doneStored[0]!.attempts, 2)
      assert.equal(doneStored[0]!.inFlightAttemptId, null)

      const [tNoTurn] = domain.submit({
        opId: 'r3-c04-submit-noturn',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'r3-s1b' },
        message: '验证新一代无 hostTurnId 时禁止复用旧代 hostTurnId',
        tasks: [{ key: 'k2', title: 'C04 无 turn 工单', instructions: '初始', mode: 'live_read', role: 'worker' }],
      })
      adapter.turnByGen.set(1, 'turn-old-g1')
      adapter.turnByGen.set(2, undefined)
      await domain.dispatchLaunches(adapters)
      domain.follow({ opId: 'r3-c04-follow-noturn', id: tNoTurn.id, text: '新一代无 turn 补充' })
      const storedBefore = readStoredDeliveries(domain, tNoTurn.id)
      domain.store.saveDoc(
        'input_delivery',
        tNoTurn.id,
        storedBefore.map(item => ({ ...item, hostTurnId: 'turn-old-g1', generation: 1, attempts: 1 })),
      )
      domain.control({ opId: 'r3-c04-pause-noturn', id: tNoTurn.id, action: 'pause' })
      await domain.dispatchStops(adapters)
      domain.control({ opId: 'r3-c04-resume-noturn', id: tNoTurn.id, action: 'resume' })
      await domain.dispatchLaunches(adapters)

      const noTurnView = domain.get(tNoTurn.id)!
      const noTurnStored = readStoredDeliveries(domain, tNoTurn.id)
      assert.equal(noTurnView.generation, 2)
      assert.equal(noTurnStored[0]!.state, 'host_accepted')
      assert.equal(noTurnStored[0]!.generation, 2)
      assert.equal(noTurnStored[0]!.hostTurnId, null, '禁止复用旧代次 hostTurnId')
      assert.equal(noTurnStored[0]!.attempts, 2)
    } finally {
      domain.close()
    }
  })
})

test('R3-C04-2: paused 状态追加输入后恢复至新一代并完成，账本从 queued(0) 推进为 host_accepted(1) 与 in_history(1)', async () => {
  await withTempDir('sa-r3-c04-2-', async dir => {
    const ws = join(dir, 'repo')
    mkdirSync(ws, { recursive: true })
    const dbPath = join(dir, 'state.sqlite')
    const clock = makeClock()
    const adapter = new ControlledAgyAdapter()
    adapter.turnByGen.set(1, 'turn-paused-g1')
    adapter.turnByGen.set(2, 'turn-paused-g2')
    const adapters = { 'agy-cli': adapter }
    const domain = new Domain({
      dbPath,
      settings: makeAgyCliSettings(),
      clock: clock.now,
      clockMs: clock.nowMs,
    })
    try {
      const [t] = domain.submit({
        opId: 'r3-c04-p-submit',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'r3-s2' },
        message: '暂停态追加输入验证',
        tasks: [{ key: 'k1', title: '暂停态追加工单', instructions: '基础说明', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches(adapters)
      domain.control({ opId: 'r3-c04-p-pause', id: t.id, action: 'pause' })
      await domain.dispatchStops(adapters)
      assert.equal(domain.get(t.id)!.status, 'paused')

      const pausedFollow = '暂停期间补充验收条件 PAUSED_FOLLOW_TOKEN'
      domain.follow({ opId: 'r3-c04-p-follow', id: t.id, text: pausedFollow })
      const whilePaused = readStoredDeliveries(domain, t.id)
      assert.equal(whilePaused.length, 1)
      assert.equal(whilePaused[0]!.state, 'queued')
      assert.equal(whilePaused[0]!.attempts, 0)

      domain.control({ opId: 'r3-c04-p-resume', id: t.id, action: 'resume' })
      await domain.dispatchLaunches(adapters)

      const gen2Ctx = adapter.launchContexts.find(c => c.generation === 2)
      assert.ok(gen2Ctx?.instructions.includes(pausedFollow))

      const running = domain.get(t.id)!
      const runningStored = readStoredDeliveries(domain, t.id)
      assert.equal(running.generation, 2)
      assert.equal(runningStored[0]!.state, 'host_accepted')
      assert.equal(runningStored[0]!.attempts, 1)
      assert.equal(runningStored[0]!.generation, 2)
      assert.equal(runningStored[0]!.assignmentId, running.assignmentId)
      assert.equal(runningStored[0]!.hostTurnId, 'turn-paused-g2')
      assert.equal(runningStored[0]!.inFlightAttemptId, null)

      adapter.markExited(running.assignmentId!)
      await domain.complete(t.id, {
        assignmentId: running.assignmentId!,
        generation: 2,
        requirementsVersion: running.requirementsVersion,
        summary: '暂停态追加要求已落实',
        accepted: true,
        evidence: ['PAUSED_FOLLOW_TOKEN done'],
      }, adapter)

      const done = domain.get(t.id)!
      const doneStored = readStoredDeliveries(domain, t.id)
      assert.equal(done.status, 'completed')
      assert.equal(doneStored[0]!.state, 'in_history')
      assert.equal(doneStored[0]!.attempts, 1)
      assert.equal(doneStored[0]!.generation, 2)
    } finally {
      domain.close()
    }
  })
})

test('R3-C04-3: confirmLaunch 保护语义：重复确认、过期代次、停止中、未附带输入与受保护账本记录均不被误推进', async () => {
  await withTempDir('sa-r3-c04-3-', async dir => {
    const ws = join(dir, 'repo')
    mkdirSync(ws, { recursive: true })
    const dbPath = join(dir, 'state.sqlite')
    const clock = makeClock()
    const adapter = new ControlledAgyAdapter()
    const adapters = { 'agy-cli': adapter }
    const domain = new Domain({
      dbPath,
      settings: makeAgyCliSettings(),
      clock: clock.now,
      clockMs: clock.nowMs,
    })
    try {
      const [tDup] = domain.submit({
        opId: 'r3-c04-g-submit-1',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'r3-s3' },
        message: '重复确认与未包含输入验证',
        tasks: [{ key: 'k1', title: '保护验证 A', instructions: '初始 A', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches(adapters)
      domain.control({ opId: 'r3-c04-g-pause-1', id: tDup.id, action: 'pause' })
      await domain.dispatchStops(adapters)
      domain.follow({ opId: 'r3-c04-g-follow-inc', id: tDup.id, text: '已附带输入' })
      domain.control({ opId: 'r3-c04-g-resume-1', id: tDup.id, action: 'resume' })

      const prepared = domain.beginLaunch(tDup.id)!
      assert.ok(prepared)
      domain.follow({ opId: 'r3-c04-g-follow-late', id: tDup.id, text: 'beginLaunch 后到达的未附带输入' })
      const fakeHandle: WorkerHandle = {
        adapter: 'agy-cli',
        assignmentId: prepared.ctx.assignmentId,
        generation: prepared.ctx.generation,
        hostSessionId: 'sess-g2',
        hostTurnId: 'turn-g2',
      }
      assert.equal(
        domain.confirmLaunch({
          ticketId: tDup.id,
          assignmentId: prepared.ctx.assignmentId,
          generation: 1,
          launchAttemptId: prepared.ctx.launchAttemptId,
          handle: fakeHandle,
        }),
        null,
        '过期代次确认必须被拒绝',
      )
      assert.equal(
        domain.confirmLaunch({
          ticketId: tDup.id,
          assignmentId: prepared.ctx.assignmentId,
          generation: prepared.ctx.generation,
          launchAttemptId: 'wrong-launch-attempt',
          handle: fakeHandle,
        }),
        null,
        '错误 launchAttemptId 必须被拒绝',
      )

      const firstConfirm = domain.confirmLaunch({
        ticketId: tDup.id,
        assignmentId: prepared.ctx.assignmentId,
        generation: prepared.ctx.generation,
        launchAttemptId: prepared.ctx.launchAttemptId,
        handle: fakeHandle,
      })
      assert.ok(firstConfirm)

      const secondConfirm = domain.confirmLaunch({
        ticketId: tDup.id,
        assignmentId: prepared.ctx.assignmentId,
        generation: prepared.ctx.generation,
        launchAttemptId: prepared.ctx.launchAttemptId,
        handle: fakeHandle,
      })
      assert.equal(secondConfirm, null, '重复 confirmLaunch 必须返回 null 且不重复计数')

      const dupDeliveries = readStoredDeliveries(domain, tDup.id)
      assert.equal(dupDeliveries.length, 2)
      const incRec = dupDeliveries.find(d => d.textPreview.includes('已附带输入'))!
      const lateRec = dupDeliveries.find(d => d.textPreview.includes('未附带输入'))!
      assert.equal(incRec.state, 'host_accepted')
      assert.equal(incRec.attempts, 1)
      assert.equal(incRec.generation, 2)
      assert.equal(lateRec.state, 'queued', 'beginLaunch 后追加的未附带输入不得误推进')
      assert.equal(lateRec.attempts, 0)

      const [tStop] = domain.submit({
        opId: 'r3-c04-g-submit-stop',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'r3-s3b' },
        message: '启动中途收到暂停意图时不推进输入账本',
        tasks: [{ key: 'k2', title: '保护验证 B', instructions: '初始 B', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches(adapters)
      domain.control({ opId: 'r3-c04-g-pause-stop-1', id: tStop.id, action: 'pause' })
      await domain.dispatchStops(adapters)
      domain.follow({ opId: 'r3-c04-g-follow-stop', id: tStop.id, text: '停止中不得误推进的输入' })
      domain.control({ opId: 'r3-c04-g-resume-stop', id: tStop.id, action: 'resume' })

      const prepStop = domain.beginLaunch(tStop.id)!
      assert.ok(prepStop)
      domain.store.saveDoc('launch_requested', prepStop.ctx.launchAttemptId, true)
      domain.control({ opId: 'r3-c04-g-pause-during-launch', id: tStop.id, action: 'pause' })
      const stopConfirmed = domain.confirmLaunch({
        ticketId: tStop.id,
        assignmentId: prepStop.ctx.assignmentId,
        generation: prepStop.ctx.generation,
        launchAttemptId: prepStop.ctx.launchAttemptId,
        handle: {
          adapter: 'agy-cli',
          assignmentId: prepStop.ctx.assignmentId,
          generation: prepStop.ctx.generation,
          hostSessionId: 'sess-stop',
          hostTurnId: 'turn-stop',
        },
      })
      assert.ok(stopConfirmed)
      const stopView = domain.get(tStop.id)!
      assert.equal(stopView.status, 'pause_requested')
      const stopStored = readStoredDeliveries(domain, tStop.id)
      assert.equal(stopStored[0]!.state, 'queued', '存在 stopTarget 时不得推进 input_delivery')
      assert.equal(stopStored[0]!.attempts, 0)

      const [tGuard] = domain.submit({
        opId: 'r3-c04-g-submit-guard',
        workspace: ws,
        channel: { surface: 'agy-cli', clientSessionId: 'r3-s3c' },
        message: '保护 unknown、在途、历史已确认及更高代次记录',
        tasks: [{ key: 'k3', title: '保护验证 C', instructions: '初始 C', mode: 'live_read', role: 'worker' }],
      })
      await domain.dispatchLaunches(adapters)
      domain.control({ opId: 'r3-c04-g-pause-guard', id: tGuard.id, action: 'pause' })
      await domain.dispatchStops(adapters)

      domain.follow({ opId: 'r3-c04-g-f-unknown', id: tGuard.id, text: 'GUARD_UNKNOWN' })
      domain.follow({ opId: 'r3-c04-g-f-inflight', id: tGuard.id, text: 'GUARD_INFLIGHT' })
      domain.follow({ opId: 'r3-c04-g-f-accepted', id: tGuard.id, text: 'GUARD_ACCEPTED' })
      domain.follow({ opId: 'r3-c04-g-f-history', id: tGuard.id, text: 'GUARD_HISTORY' })
      domain.follow({ opId: 'r3-c04-g-f-future', id: tGuard.id, text: 'GUARD_FUTURE' })
      domain.follow({ opId: 'r3-c04-g-f-valid', id: tGuard.id, text: 'GUARD_VALID' })

      const rawDeliveries = readStoredDeliveries(domain, tGuard.id)
      assert.equal(rawDeliveries.length, 6)
      const patchedDeliveries = rawDeliveries.map(d => {
        if (d.textPreview.includes('GUARD_UNKNOWN')) return { ...d, state: 'unknown' as const, attempts: 2, hostTurnId: 'turn-unk', inFlightAttemptId: 'att-unk' }
        if (d.textPreview.includes('GUARD_INFLIGHT')) return { ...d, state: 'queued' as const, attempts: 1, hostTurnId: 'turn-inf', inFlightAttemptId: 'att-inf' }
        if (d.textPreview.includes('GUARD_ACCEPTED')) return { ...d, state: 'host_accepted' as const, attempts: 2, hostTurnId: 'turn-acc', generation: 1, inFlightAttemptId: null }
        if (d.textPreview.includes('GUARD_HISTORY')) return { ...d, state: 'in_history' as const, attempts: 3, hostTurnId: 'turn-hist', generation: 1, inFlightAttemptId: null }
        if (d.textPreview.includes('GUARD_FUTURE')) return { ...d, state: 'queued' as const, attempts: 4, hostTurnId: 'turn-fut', generation: 99, inFlightAttemptId: null }
        return d
      })
      domain.store.saveDoc('input_delivery', tGuard.id, patchedDeliveries)

      domain.control({ opId: 'r3-c04-g-resume-guard', id: tGuard.id, action: 'resume' })
      const prepGuard = domain.beginLaunch(tGuard.id)!
      assert.ok(prepGuard)
      const guardConfirm = domain.confirmLaunch({
        ticketId: tGuard.id,
        assignmentId: prepGuard.ctx.assignmentId,
        generation: prepGuard.ctx.generation,
        launchAttemptId: prepGuard.ctx.launchAttemptId,
        handle: {
          adapter: 'agy-cli',
          assignmentId: prepGuard.ctx.assignmentId,
          generation: prepGuard.ctx.generation,
          hostSessionId: 'sess-guard',
          hostTurnId: 'turn-guard-g2',
        },
      })
      assert.ok(guardConfirm)

      const afterGuard = readStoredDeliveries(domain, tGuard.id)
      const byTag = (tag: string) => afterGuard.find(d => d.textPreview.includes(tag))!
      assert.equal(byTag('GUARD_UNKNOWN').state, 'unknown')
      assert.equal(byTag('GUARD_UNKNOWN').attempts, 2)
      assert.equal(byTag('GUARD_UNKNOWN').inFlightAttemptId, 'att-unk')
      assert.equal(byTag('GUARD_INFLIGHT').state, 'queued')
      assert.equal(byTag('GUARD_INFLIGHT').attempts, 1)
      assert.equal(byTag('GUARD_INFLIGHT').inFlightAttemptId, 'att-inf')
      assert.equal(byTag('GUARD_ACCEPTED').state, 'host_accepted')
      assert.equal(byTag('GUARD_ACCEPTED').attempts, 2)
      assert.equal(byTag('GUARD_ACCEPTED').generation, 1)
      assert.equal(byTag('GUARD_ACCEPTED').hostTurnId, 'turn-acc')
      assert.equal(byTag('GUARD_HISTORY').state, 'in_history')
      assert.equal(byTag('GUARD_HISTORY').attempts, 3)
      assert.equal(byTag('GUARD_HISTORY').hostTurnId, 'turn-hist')
      assert.equal(byTag('GUARD_FUTURE').state, 'queued')
      assert.equal(byTag('GUARD_FUTURE').attempts, 4)
      assert.equal(byTag('GUARD_FUTURE').generation, 99)
      assert.equal(byTag('GUARD_VALID').state, 'host_accepted')
      assert.equal(byTag('GUARD_VALID').attempts, 1)
      assert.equal(byTag('GUARD_VALID').generation, 2)
      assert.equal(byTag('GUARD_VALID').hostTurnId, 'turn-guard-g2')
      assert.equal(byTag('GUARD_VALID').inFlightAttemptId, null)
    } finally {
      domain.close()
    }
  })
})

test('R3-C10-1: AGY PostToolUse 严格输出空对象，Codex PostToolUse 保持原行为不退化', async () => {
  await withTempDir('sa-r3-c10-1-', async dir => {
    const homeDir = join(dir, 'home')
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    const realWs = realpathSync(ws)
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeMemorySettings(),
      watchdogIntervalMs: null,
    })
    await coord.start()
    try {
      await execFileAsync(process.execPath, [CLI_BIN, 'on', '--home', homeDir])
      const env = { SUPER_AGENT_HOME: homeDir }

      for (const payload of [
        { conversationId: 'c10-post-1', toolCall: { name: 'sa_submit', args: { surface: 'agy-cli' } }, toolResponse: { isError: false }, workspacePaths: [realWs] },
        { conversationId: 'c10-post-1', toolCall: { name: 'mcp__super-agent__sa_submit', args: {} }, toolResponse: { isError: false }, workspacePaths: [realWs] },
        { conversationId: 'c10-post-1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'super-agent', ToolName: 'sa_submit' } }, toolResponse: { isError: false }, workspacePaths: [realWs] },
        { conversationId: 'c10-post-1', toolCall: { name: 'sa_submit', args: {} }, toolResponse: { isError: true }, workspacePaths: [realWs] },
      ]) {
        const res = await runHookSubprocess(['--host', 'agy', '--event', 'PostToolUse', '--home', homeDir], payload, env)
        assert.equal(res.code, 0)
        const parsed = JSON.parse(res.stdout) as Record<string, unknown>
        assert.deepEqual(parsed, {})
        assert.equal('injectSteps' in parsed, false)
        assert.equal('overwriteResult' in parsed, false)
      }

      const codexOk = await runHookSubprocess(
        ['--host', 'codex', '--event', 'PostToolUse', '--home', homeDir],
        {
          session_id: 'c10-codex-1',
          tool_name: 'mcp__super-agent__sa_submit',
          tool_input: { surface: 'codex-cli' },
          tool_response: { isError: false },
          cwd: realWs,
        },
        env,
      )
      assert.equal(codexOk.code, 0)
      const codexOkJson = JSON.parse(codexOk.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } }
      assert.equal(codexOkJson.hookSpecificOutput?.hookEventName, 'PostToolUse')
      assert.ok(codexOkJson.hookSpecificOutput?.additionalContext?.includes('[Super Agent 已派单]'))
      assert.ok(codexOkJson.hookSpecificOutput?.additionalContext?.includes('直接结束本轮归还主会话'))

      const codexErr = await runHookSubprocess(
        ['--host', 'codex', '--event', 'PostToolUse', '--home', homeDir],
        {
          session_id: 'c10-codex-1',
          tool_name: 'mcp__super-agent__sa_submit',
          tool_input: { surface: 'codex-cli' },
          tool_response: { isError: true },
          cwd: realWs,
        },
        env,
      )
      assert.equal(codexErr.code, 0)
      assert.deepEqual(JSON.parse(codexErr.stdout), {})
    } finally {
      await coord.stop()
    }
  })
})

test('R3-C10-2: AGY PreInvocation 注入监听与续挂规则及安全转义，PreToolUse 严格限定可信 CLI 的 await-outbox', async () => {
  await withTempDir('sa-r3-c10-2-', async dir => {
    const homeDir = join(dir, "isolated;home|'r3'>x")
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    const realWs = realpathSync(ws)
    const fakeDir = join(dir, 'fake-bin')
    mkdirSync(fakeDir, { recursive: true })
    const fakeScript = join(fakeDir, 'super-agent.mjs')
    const fakeNode = join(fakeDir, 'node')
    writeFileSync(fakeScript, 'process.exit(0)\n', 'utf8')
    writeFileSync(fakeNode, '#!/bin/sh\nexit 0\n', 'utf8')
    const otherCwd = join(dir, 'other-cwd')
    mkdirSync(join(otherCwd, 'bin'), { recursive: true })
    writeFileSync(join(otherCwd, 'bin', 'super-agent.mjs'), 'process.exit(0)\n', 'utf8')

    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      port: 0,
      adapters: { memory: new InMemoryExecutorAdapter() },
      settings: makeMemorySettings(),
      watchdogIntervalMs: null,
    })
    await coord.start()
    try {
      await execFileAsync(process.execPath, [CLI_BIN, 'on', '--home', homeDir])
      const sessionId = "agy;win|'r3'>1"
      const env = { SUPER_AGENT_HOME: homeDir }

      const preInv = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: sessionId,
          transcriptPath: join(dir, '.gemini', 'antigravity-cli', 'brain', 's', 'transcript.jsonl'),
          invocationNum: 0,
          lastUserInput: '请派发一个后台工单',
          workspacePaths: [realWs],
        },
        env,
      )
      assert.equal(preInv.code, 0)
      const preJson = JSON.parse(preInv.stdout) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> }
      const directive = preJson.injectSteps?.[0]?.systemMessage?.systemMessage ?? ''
      for (const token of [
        'sa_submit',
        'sa_resolve_attention',
        'sa_follow',
        'sa_control(resume)',
        'WaitMsBeforeAsync: 500',
        'await-outbox',
        'foregroundRevision',
      ]) {
        assert.ok(directive.includes(token), `PreInvocation 必须包含 ${token}`)
      }
      const extractedCmd = extractAwaitOutboxCommand(directive)
      assert.ok(extractedCmd.includes(TRUSTED_CLI_REAL))
      assert.ok(extractedCmd.includes("'agy;win|'\\''r3'\\''>1'"))
      assert.ok(extractedCmd.includes("--surface 'agy-cli'"))
      assert.ok(extractedCmd.includes("isolated;home|'\\''r3'\\''>x"))

      const agyAppPre = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        {
          conversationId: 'agy-app-win',
          artifactDirectoryPath: join(dir, '.gemini', 'antigravity', 'brain', 'agy-app-win'),
          invocationNum: 0,
          lastUserInput: '查看当前工作',
          workspacePaths: [realWs],
        },
        env,
      )
      assert.equal(agyAppPre.code, 0)
      const agyAppDir = JSON.parse(agyAppPre.stdout).injectSteps?.[0]?.systemMessage?.systemMessage ?? ''
      assert.ok(agyAppDir.includes("--surface 'agy-app'"), 'antigravity 路径应识别为 agy-app')

      const relHome = '.'
      const relChild = spawn(process.execPath, [HOOK_BIN, '--host', 'agy', '--event', 'PreInvocation', '--home', relHome], {
        cwd: homeDir,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let relOut = ''
      relChild.stdout.setEncoding('utf8')
      relChild.stdout.on('data', chunk => { relOut += chunk })
      relChild.stdin.end(JSON.stringify({
        conversationId: 'rel-home-win',
        transcriptPath: join(dir, '.gemini', 'antigravity-cli', 'brain', 'rel', 'transcript.jsonl'),
        invocationNum: 0,
        lastUserInput: '验证相对 home 归一化',
        workspacePaths: [realWs],
      }))
      const relCode = await new Promise<number | null>(r => relChild.on('close', r))
      assert.equal(relCode, 0)
      const relCmd = extractAwaitOutboxCommand(JSON.parse(relOut).injectSteps?.[0]?.systemMessage?.systemMessage ?? '')
      assert.ok(relCmd.includes(`--home '${realpathSync(homeDir).replaceAll("'", "'\\''")}'`), '相对 --home 必须规范化为绝对路径')

      const checkPreTool = async (
        cmdLine: string,
        opts?: { cwd?: string; workspacePaths?: string[] },
      ) => {
        const res = await runHookSubprocess(
          ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
          {
            conversationId: sessionId,
            transcriptPath: join(dir, '.gemini', 'antigravity-cli', 'brain', 's', 'transcript.jsonl'),
            toolCall: {
              name: 'run_command',
              args: {
                CommandLine: cmdLine,
                ...(opts?.cwd ? { Cwd: opts.cwd } : {}),
              },
            },
            workspacePaths: opts?.workspacePaths ?? [realWs],
          },
          env,
        )
        assert.equal(res.code, 0)
        return JSON.parse(res.stdout) as { decision?: string; reason?: string }
      }

      const quotedNode = `'${TRUSTED_NODE_PATH.replaceAll("'", "'\\''")}'`
      const quotedCli = `'${TRUSTED_CLI_REAL.replaceAll("'", "'\\''")}'`
      const quotedHome = `'${homeDir.replaceAll("'", "'\\''")}'`

      assert.equal((await checkPreTool(extractedCmd)).decision, 'allow', '含特殊字符的 PreInvocation 监听命令必须放行')
      assert.equal(
        (await checkPreTool(extractedCmd, { cwd: otherCwd, workspacePaths: [REPO_ROOT] })).decision,
        'allow',
        '生成的可信绝对监听命令在不同 Cwd 下必须继续放行',
      )
      assert.equal(
        (await checkPreTool(`${quotedNode} ${quotedCli} await-outbox --session 's1' --surface 'agy-cli' --home ${quotedHome} --timeout 10`)).decision,
        'allow',
      )
      assert.equal(
        (await checkPreTool(`${quotedNode} ${quotedCli} await-outbox --session=s1 --surface=agy-cli --no-workspace`, { cwd: otherCwd })).decision,
        'allow',
      )
      assert.equal(
        (await checkPreTool(`SUPER_AGENT_HOME=${quotedHome} ${quotedNode} ${quotedCli} await-outbox --session 's1' --surface 'agy-cli'`)).decision,
        'allow',
      )

      const deniedCwdCases = [
        `${quotedNode} './bin/super-agent.mjs' await-outbox --session 's1'`,
        `${quotedNode} 'bin/super-agent.mjs' await-outbox --session 's1'`,
      ]
      for (const relCmd of deniedCwdCases) {
        assert.equal(
          (await checkPreTool(relCmd, { cwd: otherCwd, workspacePaths: [REPO_ROOT] })).decision,
          'deny',
          `相对脚本路径与实际 Cwd 不一致时必须拒绝: ${relCmd}`,
        )
        assert.equal(
          (await checkPreTool(relCmd, { workspacePaths: [REPO_ROOT] })).decision,
          'deny',
          `主工作区下相对脚本路径也必须拒绝: ${relCmd}`,
        )
      }

      const deniedCases = [
        `node ${quotedCli} await-outbox --session 's1'`,
        `${quotedCli} await-outbox --session 's1'`,
        `'./node' ${quotedCli} await-outbox --session 's1'`,
        `${quotedNode} '${fakeScript}' await-outbox --session 's1'`,
        `'${fakeScript}' await-outbox --session 's1'`,
        `'${fakeNode}' ${quotedCli} await-outbox --session 's1'`,
        `PATH='${fakeDir}' ${quotedNode} ${quotedCli} await-outbox --session 's1'`,
        `NODE_OPTIONS='-r ${fakeScript}' ${quotedNode} ${quotedCli} await-outbox --session 's1'`,
        `UNTRUSTED_ENV=1 ${quotedNode} ${quotedCli} await-outbox --session 's1'`,
        `${quotedNode} ${quotedCli} await-outbox --session=s1&touch '${join(dir, 'pwned')}'`,
        `${quotedNode} ${quotedCli} await-outbox --session=<(echo x)`,
        `${quotedNode} ${quotedCli} await-outbox --session=>(echo x)`,
        `${quotedNode} ${quotedCli} await-outbox --session==(echo x)`,
        `${quotedNode} ${quotedCli} submit --workspace '${realWs}'`,
        `${quotedNode} ${quotedCli} cancel T-01`,
        `${quotedNode} ${quotedCli} on --home ${quotedHome}`,
        `${quotedNode} ${quotedCli} await-outbox --session 's1' --unknown-flag 1`,
        `${quotedNode} ${quotedCli} await-outbox --session`,
        `${quotedNode} ${quotedCli} await-outbox --session=''`,
        `${quotedNode} ${quotedCli} await-outbox --session 's1' && touch '${join(dir, 'pwned')}'`,
        `${quotedNode} ${quotedCli} await-outbox --session 's1' > '${join(dir, 'pwned')}'`,
      ]
      for (const badCmd of deniedCases) {
        assert.equal((await checkPreTool(badCmd)).decision, 'deny', `非法命令必须拒绝: ${badCmd}`)
      }
    } finally {
      await coord.stop()
    }
  })
})

test('R3-C10-3: AGY Stop 单次补挂条件全矩阵与真实 await-outbox 联动唤醒（无提前 ACK、无重复输出）', async () => {
  await withTempDir('sa-r3-c10-3-', async dir => {
    const homeDir = join(dir, 'home')
    const offlineHome = join(dir, 'offline-home')
    const dummyUserHome = join(dir, 'dummy-user-home')
    const ws = join(dir, 'ws')
    mkdirSync(ws, { recursive: true })
    mkdirSync(offlineHome, { recursive: true })
    mkdirSync(dummyUserHome, { recursive: true })
    const realWs = realpathSync(ws)
    const adapter = new InMemoryExecutorAdapter()
    const coord = new CoordinatorServer({
      paths: resolvePaths({ homeDir }),
      port: 0,
      adapters: { memory: adapter },
      settings: makeMemorySettings(),
      watchdogIntervalMs: null,
    })
    await coord.start()
    try {
      await execFileAsync(process.execPath, [CLI_BIN, 'on', '--home', homeDir])
      writeFileSync(
        join(offlineHome, 'auto-route-policy.json'),
        JSON.stringify({ version: 1, defaultMode: 'auto-route', surfaces: { 'agy-app': 'inherit', 'agy-cli': 'inherit', 'codex-cli': 'inherit' } }),
        'utf8',
      )

      const sessionId = 'agy-stop-win'
      const env = { SUPER_AGENT_HOME: homeDir }
      const [ticket] = coord.domain.submit({
        opId: 'r3-c10-submit-1',
        workspace: realWs,
        channel: { surface: 'agy-cli', clientSessionId: sessionId },
        message: '验证 Stop 补挂与真实 await-outbox 唤醒',
        tasks: [{ key: 'k1', title: 'Stop 补挂验证工单', instructions: '只读核查', mode: 'live_read', role: 'worker' }],
      })
      await coord.runDispatchTick()
      assert.equal(coord.domain.get(ticket.id)!.status, 'running')

      const runStop = async (
        payload: Record<string, unknown>,
        opts?: { host?: 'agy' | 'codex'; targetHome?: string; extraEnv?: Record<string, string | undefined> },
      ) => {
        const res = await runHookSubprocess(
          ['--host', opts?.host ?? 'agy', '--event', 'Stop', '--home', opts?.targetHome ?? homeDir],
          opts?.host === 'codex' ? payload : { appDataDir: 'antigravity-cli', ...payload },
          { ...env, ...opts?.extraEnv },
        )
        assert.equal(res.code, 0)
        return JSON.parse(res.stdout) as { decision?: string; reason?: string }
      }

      const posDefault = await runStop({
        conversationId: sessionId,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      })
      assert.equal(posDefault.decision, 'continue')
      assert.ok(posDefault.reason?.includes('WaitMsBeforeAsync: 500'))
      const stopCmd = extractAwaitOutboxCommand(posDefault.reason ?? '')
      assert.ok(stopCmd.includes(`--session '${sessionId}'`))
      assert.ok(stopCmd.includes(`--surface 'agy-cli'`))
      assert.ok(stopCmd.includes(`--home '${homeDir}'`))
      assert.equal(coord.domain.store.getRouterSession('agy-cli', sessionId)?.status, 'idle')

      const posOmittedReason = await runStop({
        conversationId: sessionId,
        workspacePaths: [realWs],
        fullyIdle: true,
      })
      assert.equal(posOmittedReason.decision, 'continue')

      const negPayloads: Array<{ label: string; payload: Record<string, unknown>; extraEnv?: Record<string, string | undefined>; targetHome?: string }> = [
        { label: 'fullyIdle=false', payload: { conversationId: sessionId, workspacePaths: [realWs], fullyIdle: false, continuationActive: false, terminationReason: 'NO_TOOL_CALL' } },
        { label: 'fullyIdle 缺失', payload: { conversationId: sessionId, workspacePaths: [realWs], continuationActive: false, terminationReason: 'NO_TOOL_CALL' } },
        { label: 'continuationActive=true', payload: { conversationId: sessionId, workspacePaths: [realWs], fullyIdle: true, continuationActive: true, terminationReason: 'NO_TOOL_CALL' } },
        { label: 'USER_CANCELED', payload: { conversationId: sessionId, workspacePaths: [realWs], fullyIdle: true, continuationActive: false, terminationReason: 'USER_CANCELED' } },
        { label: 'ERROR', payload: { conversationId: sessionId, workspacePaths: [realWs], fullyIdle: true, continuationActive: false, terminationReason: 'ERROR' } },
        { label: 'MAX_INVOCATIONS', payload: { conversationId: sessionId, workspacePaths: [realWs], fullyIdle: true, continuationActive: false, terminationReason: 'MAX_INVOCATIONS' } },
        { label: '非空 error', payload: { conversationId: sessionId, workspacePaths: [realWs], fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL', error: 'model failed' } },
        { label: 'Worker 会话', payload: { conversationId: sessionId, workspacePaths: [realWs], fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL' }, extraEnv: { SA_WORKER_HOST: '1' } },
        { label: 'Coordinator 离线', payload: { conversationId: sessionId, workspacePaths: [realWs], fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL' }, targetHome: offlineHome },
      ]
      for (const c of negPayloads) {
        const out = await runStop(c.payload, { extraEnv: c.extraEnv, targetHome: c.targetHome })
        assert.equal(out.decision, '', `场景 ${c.label} 必须放行停止`)
      }

      const codexStop = await runStop(
        { session_id: sessionId, cwd: realWs, fullyIdle: true },
        { host: 'codex' },
      )
      assert.deepEqual(codexStop, {}, 'Codex Stop 必须保持空对象')

      const directGrant = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreInvocation', '--home', homeDir],
        { conversationId: sessionId, invocationNum: 0, lastUserInput: '/direct 本地直接说明', workspacePaths: [realWs] },
        env,
      )
      assert.equal(directGrant.code, 0)
      const directStop = await runStop({
        conversationId: sessionId,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
      })
      assert.equal(directStop.decision, '', '/direct 回合 Stop 必须放行停止并撤销直通标记')
      const postDirectWrite = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        { conversationId: sessionId, toolCall: { name: 'write_file', args: { Path: join(realWs, 'x.txt') } }, workspacePaths: [realWs] },
        env,
      )
      assert.equal(JSON.parse(postDirectWrite.stdout).decision, 'deny', '/direct 标记必须在 Stop 后清除')

      await execFileAsync(process.execPath, [CLI_BIN, 'off', '--home', homeDir])
      const policyOffStop = await runStop({
        conversationId: sessionId,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
      })
      assert.equal(policyOffStop.decision, '', '策略关闭时 Stop 必须放行停止')
      await execFileAsync(process.execPath, [CLI_BIN, 'on', '--home', homeDir])

      const runningBeforeAsk = coord.domain.get(ticket.id)!
      const workerToken = readFileSync(
        coord.domain.workerTokenPathFor(ticket.id, runningBeforeAsk.assignmentId!, runningBeforeAsk.generation),
        'utf8',
      ).trim()
      await mcpPost(coord.port, workerToken, '/mcp/worker', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'sa_worker_attention', arguments: { prompt: '请确认继续范围', options: ['继续', '取消'] } },
      })
      const attStop = await runStop({
        conversationId: sessionId,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
      })
      assert.equal(attStop.decision, '', '存在待用户答复 Attention 时 Stop 必须放行停止')

      const attId = coord.domain.store.listPendingAttentions().find(a => a.ticketId === ticket.id)!.id
      coord.domain.resolveAttention({
        opId: 'r3-c10-resolve-att',
        attentionId: attId,
        reply: '继续',
        callerChannel: { surface: 'agy-cli', clientSessionId: sessionId },
      })

      coord.domain.control({ opId: 'r3-c10-pause', id: ticket.id, action: 'pause' })
      await coord.domain.dispatchStops({ memory: adapter })
      assert.equal(coord.domain.get(ticket.id)!.status, 'paused')
      const pausedStop = await runStop({
        conversationId: sessionId,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
      })
      assert.equal(pausedStop.decision, '', '仅存在 paused 静止工单时 Stop 必须放行停止')

      coord.domain.control({ opId: 'r3-c10-resume', id: ticket.id, action: 'resume' })
      await coord.runDispatchTick()
      assert.equal(coord.domain.get(ticket.id)!.status, 'running')

      const stopAfterResume = await runStop({
        conversationId: sessionId,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
      })
      assert.equal(stopAfterResume.decision, 'continue', '恢复后存在在途工单应再次允许单次补挂')
      const liveCmd = extractAwaitOutboxCommand(stopAfterResume.reason ?? '')
      const preCheck = await runHookSubprocess(
        ['--host', 'agy', '--event', 'PreToolUse', '--home', homeDir],
        { conversationId: sessionId, toolCall: { name: 'run_command', args: { CommandLine: liveCmd } }, workspacePaths: [realWs] },
        env,
      )
      assert.equal(JSON.parse(preCheck.stdout).decision, 'allow')

      const awaitProc = execFileAsync(
        '/bin/sh',
        ['-c', `${liveCmd} --timeout 10`],
        {
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            HOME: dummyUserHome,
            SA_DISABLE_NOTIFICATIONS: '1',
          },
          encoding: 'utf8',
        },
      )
      await new Promise(r => setTimeout(r, 350))

      const activeGen2 = coord.domain.get(ticket.id)!
      adapter.markExited(activeGen2.assignmentId!)
      const gen2Token = readFileSync(
        coord.domain.workerTokenPathFor(ticket.id, activeGen2.assignmentId!, activeGen2.generation),
        'utf8',
      ).trim()
      await mcpPost(coord.port, gen2Token, '/mcp/worker', {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'sa_worker_report', arguments: { summary: 'R3 Stop 补挂联动完成', accepted: true } },
      })

      const awaitOut = await awaitProc
      const wakeupLines = awaitOut.stdout.trim().split('\n').filter(line => line.includes('[Super Agent Wakeup]'))
      assert.equal(wakeupLines.length, 1, `监听必须精确唤醒一次且无重复输出: ${awaitOut.stdout}`)
      assert.ok(wakeupLines[0]!.includes(ticket.id) && wakeupLines[0]!.includes('(completed)'))

      const ticketCoreId = coord.domain.store.getTicketIndex(ticket.id)?.coreId
      const pendingOutbox = coord.domain.store.listOutbox('pending').filter(o => o.ticketId === ticket.id || o.ticketId === ticketCoreId)
      assert.ok(pendingOutbox.length >= 1, 'await-outbox 唤醒退出后不得提前 ACK 待收回执')

      const completedStop = await runStop({
        conversationId: sessionId,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
      })
      assert.equal(completedStop.decision, '', '全部工单终态后 Stop 必须放行停止')

      const truncSession = 'agy-stop-trunc'
      const [runningOld] = coord.domain.submit({
        opId: 'r3-c10-trunc-run',
        workspace: realWs,
        channel: { surface: 'agy-cli', clientSessionId: truncSession },
        message: '验证超过 6 张暂停工单后仍能识别更早的在途工单',
        tasks: [{ key: 'k1', title: '更早在途工单', instructions: '运行中', mode: 'live_read', role: 'worker' }],
      })
      await coord.runDispatchTick()
      for (let i = 0; i < 6; i += 1) {
        const [p] = coord.domain.submit({
          opId: `r3-c10-trunc-p-${i}`,
          workspace: realWs,
          channel: { surface: 'agy-cli', clientSessionId: truncSession },
          message: `暂停工单 ${i}`,
          tasks: [{ key: `p${i}`, title: `暂停工单 ${i}`, instructions: '暂停', mode: 'live_read', role: 'worker' }],
        })
        coord.domain.control({ opId: `r3-c10-trunc-pause-${i}`, id: p.id, action: 'pause' })
      }
      const truncStop = await runStop({
        conversationId: truncSession,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
      })
      assert.equal(truncStop.decision, 'continue', '6 张较新暂停工单截断 activeTickets 时不得漏掉更早在途工单')

      const ambigSession = 'agy-stop-ambig'
      const [amb1, amb2] = coord.domain.submit({
        opId: 'r3-c10-ambig-submit',
        workspace: realWs,
        channel: { surface: 'agy-cli', clientSessionId: ambigSession },
        message: '多义事件暂缓后 Stop 补挂验证',
        tasks: [
          { key: 'a1', title: '多义候选一', instructions: '候选一', mode: 'live_read', role: 'worker' },
          { key: 'a2', title: '多义候选二', instructions: '候选二', mode: 'live_read', role: 'worker' },
        ],
      })
      coord.domain.subscribeThread({ opId: 'r3-c10-sub-1', ticketId: amb1.id, thread: 'gh:org/repo#99' })
      coord.domain.subscribeThread({ opId: 'r3-c10-sub-2', ticketId: amb2.id, thread: 'gh:org/repo#99' })
      await coord.runDispatchTick()
      assert.ok(amb1.id && amb2.id)
      coord.domain.ingestEvent({
        opId: 'evt-r3-ambig-1',
        workspace: realWs,
        source: 'github',
        thread: 'gh:org/repo#99',
        text: '请确认这条消息归属哪张工单',
        human: true,
        requireUniqueSubscription: true,
      })
      const ambAtt = coord.domain.store.listPendingAttentions().find(a => a.assignmentId.startsWith('ambiguous-event:'))!
      assert.ok(ambAtt)
      const ambBeforeDefer = await runStop({
        conversationId: ambigSession,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
      })
      assert.equal(ambBeforeDefer.decision, '', '未暂缓的多义 Attention 存在时 Stop 必须放行')

      coord.domain.resolveAttention({
        opId: 'r3-c10-ambig-defer',
        attentionId: ambAtt.id,
        defer: true,
        callerChannel: { surface: 'agy-cli', clientSessionId: ambigSession },
      })
      const ambAfterDefer = await runStop({
        conversationId: ambigSession,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
      })
      assert.equal(ambAfterDefer.decision, 'continue', '当前窗口已暂缓的多义 Attention 不得误抑制 Stop 补挂')

      const wsB = join(dir, 'ws-b')
      mkdirSync(wsB, { recursive: true })
      const realWsB = realpathSync(wsB)
      const [otherWsTicket] = coord.domain.submit({
        opId: 'r3-c10-cross-ws-att',
        workspace: realWsB,
        channel: { surface: 'agy-cli', clientSessionId: truncSession },
        message: '同会话另一目录挂起 Attention',
        tasks: [{ key: 'b1', title: '跨目录工单', instructions: '提问', mode: 'live_read', role: 'worker' }],
      })
      await coord.runDispatchTick()
      const otherView = coord.domain.get(otherWsTicket.id)!
      const otherToken = readFileSync(
        coord.domain.workerTokenPathFor(otherWsTicket.id, otherView.assignmentId!, otherView.generation),
        'utf8',
      ).trim()
      await mcpPost(coord.port, otherToken, '/mcp/worker', {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'sa_worker_attention', arguments: { prompt: '跨目录待确认问题', options: ['确认'] } },
      })
      const crossWsAttStop = await runStop({
        conversationId: truncSession,
        workspacePaths: [realWs],
        fullyIdle: true,
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL',
      })
      assert.equal(crossWsAttStop.decision, '', '同会话另一目录存在未暂缓 Attention 时 Stop 必须放行以避免立即唤醒空转')
      assert.ok(runningOld.id)
    } finally {
      await coord.stop()
    }
  })
})
